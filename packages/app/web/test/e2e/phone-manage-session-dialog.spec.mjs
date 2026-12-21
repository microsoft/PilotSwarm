// Issue #529: on a phone with the two-line "Next turn will use ..." notice
// showing, Manage session (and Link copied, which shares .ps-share-overlay)
// must mount on document.body outside .ps-mobile-session-slideover and any
// overflow:hidden clipping ancestor, keep its head (title + Close) inside the
// visible viewport and as the top hit target at its own position, follow iOS
// visualViewport pan/shrink, and close when Close is pressed.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });

const PHONE_SIZES = [
    ["320x640", { width: 320, height: 640 }],
    ["390x664", { width: 390, height: 664 }],
    ["390x844", { width: 390, height: 844 }],
];

let stub;
let base;

test.beforeAll(async () => {
    stub = await startStubServer(0, { admin: true, sessionCount: 6 });
    base = `http://127.0.0.1:${stub.port}`;
});

test.afterAll(async () => {
    if (stub?.server) await new Promise((resolve) => stub.server.close(resolve));
});

async function setupPhonePage(browser, viewport, { mockVisualViewport = false } = {}) {
    const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    if (mockVisualViewport) {
        await page.addInitScript(({ width, height }) => {
            const vv = new EventTarget();
            Object.assign(vv, { width, height, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
            Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
            window.__moveVisualViewport = (nextHeight, nextTop) => {
                vv.height = nextHeight;
                vv.offsetTop = nextTop;
                vv.pageTop = nextTop;
                vv.dispatchEvent(new Event("resize"));
                vv.dispatchEvent(new Event("scroll"));
            };
        }, viewport);
    }
    await page.route("**/api/v1/bootstrap", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.result = {
            ...json.result,
            auth: {
                principal: { provider: "none", subject: "test", email: "test@example.com" },
                authorization: { role: "admin", allowed: true },
            },
        };
        return route.fulfill({ response, json });
    });
    await page.route("**/api/v1/providers", (route) => route.fulfill({
        json: {
            ok: true,
            result: {
                providers: [{
                    name: "azure-openai",
                    providerId: "azure-openai",
                    providerType: "azure-openai",
                    class: "shared",
                    usableByMe: true,
                    isClusterDefault: true,
                    status: "active",
                }],
            },
        },
    }));
    await page.route("**/api/v1/models", (route) => route.fulfill({
        json: {
            ok: true,
            result: [{
                qualifiedName: "azure-openai:gpt-5.4-preview-2026-11-01-extended-context",
                providerId: "azure-openai",
                modelName: "gpt-5.4-preview-2026-11-01-extended-context",
                description: "Long name to wrap mobile notice onto two lines",
            }],
        },
    }));
    await page.route("**/api/v1/management/sessions/*/model", (route) => route.fulfill({
        json: { ok: true, result: { ok: true } },
    }));
    await page.route(/\/api\/v1\/management\/users(\?|$)/, (route) => route.fulfill({
        json: { ok: true, result: [{ provider: "none", subject: "alice", email: "alice@example.com", displayName: "Alice Example" }] },
    }));
    await page.route("**/api/v1/sessions/*/access", (route) => route.fulfill({
        json: {
            ok: true,
            result: {
                canRead: true,
                canWrite: true,
                canManage: true,
                relation: "owner",
                owner: { provider: "none", subject: "test" },
            },
        },
    }));

    await page.goto(base);
    await page.getByRole("button", { name: "Theme", exact: true }).first().waitFor({ state: "attached" });
    await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
    await expect(page.locator(".ps-mobile-session-slideover")).toHaveClass(/is-open/);
    await page.waitForTimeout(250);

    // Trigger the genuine two-line "Next turn will use ..." notice via Switch model.
    await page.getByRole("button", { name: /^Manage session/ }).filter({ visible: true }).first().click();
    await expect(page.locator(".ps-share-modal")).toBeVisible();
    await page.locator(".ps-share-modal").getByRole("button", { name: /Switch model/ }).click();
    await expect(page.locator(".ps-modal")).toBeVisible();
    await page.locator(".ps-modal .ps-modal-list-button").first().click();
    const confirm = page.locator(".ps-modal .is-primary");
    if (await confirm.isVisible().catch(() => false)) await confirm.click();
    await expect(page.locator(".portal-mobile-status-text")).toContainText("Next turn will use azure-openai:gpt-5.4-preview-2026-11-01-extended-context");
    const noticeBox = await page.locator(".portal-mobile-status").boundingBox();
    expect(noticeBox.height, "the next-turn notice wraps to at least two lines on a phone").toBeGreaterThanOrEqual(40);
    await page.waitForTimeout(100);
    if (await page.locator(".ps-share-modal").isVisible().catch(() => false)) {
        await page.locator(".ps-share-modal > .ps-share-modal-head > .ps-modal-close").click();
        await expect(page.locator(".ps-share-modal")).toHaveCount(0);
    }
    return { context, page };
}

async function inspectHeadAndAncestors(page, modalSelector, visibleTop = 0, visibleBottom = null) {
    return page.evaluate(({ sel, minY, maxY }) => {
        const bottomLimit = maxY ?? window.innerHeight;
        const overlay = document.querySelector(".ps-share-overlay");
        const modal = document.querySelector(sel);
        const head = modal?.querySelector(":scope > .ps-share-modal-head");
        const title = head?.querySelector(":scope > span");
        const close = head?.querySelector(":scope > .ps-modal-close");
        const hitInfo = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const inVisible = r.top >= minY - 0.5 && r.bottom <= bottomLimit + 0.5 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5;
            const hit = y >= 0 && y <= window.innerHeight && x >= 0 && x <= window.innerWidth
                ? document.elementFromPoint(x, y)
                : null;
            return {
                top: Math.round(r.top),
                bottom: Math.round(r.bottom),
                inVisible,
                topElement: Boolean(hit && (hit === el || el.contains(hit))),
                hitTag: hit ? `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")}` : null,
            };
        };
        const trappingAncestors = [];
        let cur = overlay?.parentElement;
        while (cur && cur !== document.body && cur !== document.documentElement) {
            const cs = getComputedStyle(cur);
            const clips = /hidden|clip|auto|scroll/.test(cs.overflowX) || /hidden|clip|auto|scroll/.test(cs.overflowY);
            const stacks = cs.zIndex !== "auto" || cs.transform !== "none";
            if (clips || stacks) {
                trappingAncestors.push({
                    el: `${cur.tagName.toLowerCase()}.${[...cur.classList].join(".")}`,
                    overflow: `${cs.overflowX}/${cs.overflowY}`,
                    position: cs.position,
                    zIndex: cs.zIndex,
                });
            }
            cur = cur.parentElement;
        }
        return {
            parentTag: overlay?.parentElement?.tagName.toLowerCase() || null,
            trappingAncestors,
            head: hitInfo(head),
            title: hitInfo(title),
            close: hitInfo(close),
        };
    }, { sel: modalSelector, minY: visibleTop, maxY: visibleBottom });
}

for (const [sizeName, size] of PHONE_SIZES) {
    test(`Manage session at ${sizeName} with next-turn notice: escapes slide-over clipping, head is top element, Close works`, async ({ browser }) => {
        const { context, page } = await setupPhonePage(browser, size);
        try {
            if (!(await page.locator(".ps-mobile-session-slideover.is-open").count())) {
                await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
                await expect(page.locator(".ps-mobile-session-slideover")).toHaveClass(/is-open/);
            }
            await page.getByRole("button", { name: /^Manage session/ }).filter({ visible: true }).first().click();
            const modal = page.locator(".ps-share-modal");
            await expect(modal).toBeVisible();

            // Prove stacking order in Chromium too: even when a z-index:70 sibling overlay
            // sits above the z-index:31 slide-over (e.g. a maximized mobile layer or root
            // modal), Manage session must stay on top at its title and Close coordinates.
            await page.evaluate(() => {
                const probe = document.createElement("div");
                probe.className = "ps-e2e-z70-probe";
                probe.style.cssText = "position:fixed;inset:0;z-index:70;background:transparent;";
                document.querySelector(".ps-workspace")?.appendChild(probe);
            });

            const check = await inspectHeadAndAncestors(page, ".ps-share-modal");
            expect(check.parentTag, "overlay mounts directly on document.body").toBe("body");
            expect(check.trappingAncestors, "no overflow:hidden or z-index pane ancestor wraps .ps-share-overlay").toEqual([]);
            expect(check.head.inVisible, `head inside viewport: ${JSON.stringify(check.head)}`).toBe(true);
            expect(check.title.inVisible, `title inside viewport: ${JSON.stringify(check.title)}`).toBe(true);
            expect(check.title.topElement, `title is top element: ${JSON.stringify(check.title)}`).toBe(true);
            expect(check.close.inVisible, `Close inside viewport: ${JSON.stringify(check.close)}`).toBe(true);
            expect(check.close.topElement, `Close is top element: ${JSON.stringify(check.close)}`).toBe(true);

            // Real click (not force) on Close must close the dialog.
            await modal.locator(":scope > .ps-share-modal-head > .ps-modal-close").click();
            await expect(modal).toHaveCount(0);
        } finally {
            await context.close();
        }
    });
}

test("Manage session at 390x844 follows iOS visualViewport shrink and pan so head stays visible and clickable", async ({ browser }) => {
    const { context, page } = await setupPhonePage(browser, { width: 390, height: 844 }, { mockVisualViewport: true });
    try {
        if (!(await page.locator(".ps-mobile-session-slideover.is-open").count())) {
            await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
            await expect(page.locator(".ps-mobile-session-slideover")).toHaveClass(/is-open/);
        }
        await page.getByRole("button", { name: /^Manage session/ }).filter({ visible: true }).first().click();
        const modal = page.locator(".ps-share-modal");
        await expect(modal).toBeVisible();

        // Simulate iOS Safari shrinking and panning the visual viewport (460px tall at offsetTop 220px).
        await page.evaluate(() => window.__moveVisualViewport(460, 220));
        await page.waitForTimeout(100);

        const check = await inspectHeadAndAncestors(page, ".ps-share-modal", 220, 680);
        expect(check.head.inVisible, `head stays inside panned visualViewport [220, 680]: ${JSON.stringify(check.head)}`).toBe(true);
        expect(check.title.inVisible, `title stays inside panned visualViewport: ${JSON.stringify(check.title)}`).toBe(true);
        expect(check.title.topElement, `title is top element under pan: ${JSON.stringify(check.title)}`).toBe(true);
        expect(check.close.inVisible, `Close stays inside panned visualViewport: ${JSON.stringify(check.close)}`).toBe(true);
        expect(check.close.topElement, `Close is top element under pan: ${JSON.stringify(check.close)}`).toBe(true);

        await modal.locator(":scope > .ps-share-modal-head > .ps-modal-close").click();
        await expect(modal).toHaveCount(0);
    } finally {
        await context.close();
    }
});

for (const [sizeName, size] of [["320x640", { width: 320, height: 640 }], ["390x844", { width: 390, height: 844 }]]) {
    test(`Link copied (shared .ps-share-overlay) at ${sizeName} with next-turn notice: escapes slide-over clipping and Close works`, async ({ browser }) => {
        const { context, page } = await setupPhonePage(browser, size);
        try {
            if (!(await page.locator(".ps-mobile-session-slideover.is-open").count())) {
                await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
                await expect(page.locator(".ps-mobile-session-slideover")).toHaveClass(/is-open/);
            }
            await page.getByRole("button", { name: /^Copy link — copy a direct link/ }).filter({ visible: true }).first().click();
            const modal = page.locator(".ps-link-modal");
            await expect(modal).toBeVisible();

            const check = await inspectHeadAndAncestors(page, ".ps-link-modal");
            expect(check.parentTag, "Link copied overlay mounts directly on document.body").toBe("body");
            expect(check.trappingAncestors, "no overflow:hidden or z-index pane ancestor wraps Link copied").toEqual([]);
            expect(check.title.inVisible, `Link copied title inside viewport: ${JSON.stringify(check.title)}`).toBe(true);
            expect(check.title.topElement, `Link copied title is top element: ${JSON.stringify(check.title)}`).toBe(true);
            expect(check.close.inVisible, `Link copied Close inside viewport: ${JSON.stringify(check.close)}`).toBe(true);
            expect(check.close.topElement, `Link copied Close is top element: ${JSON.stringify(check.close)}`).toBe(true);

            await modal.locator(":scope > .ps-share-modal-head > .ps-modal-close").click();
            await expect(modal).toHaveCount(0);
        } finally {
            await context.close();
        }
    });
}
