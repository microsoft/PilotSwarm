// A phone held sideways shows the canvas full screen, and the canvas
// controls fold into one small button in the corner.
//
// WHY THIS EXISTS: in landscape the canvas fills the screen edge to edge, and
// the open control strip sat on top of the page's own top bar, hiding its
// buttons (a code browser's comment and theme buttons, for example).
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";
import fs from "node:fs";
import { DIALOG_SIZES, dialogFontShift, dialogReach, expectDialogContract, expectPhoneFontShift } from "./dialog-reach.mjs";

const browserName = process.env.PS_TEST_BROWSER || "chromium";
test.use({ browserName, hasTouch: true, isMobile: true });
const sessionId = "11111110-2222-3333-4444-555555555550";
let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

const PAGE = `<!doctype html><html><body style="margin:0;background:#123"><h1 style="color:#fff">Canvas</h1></body></html>`;

// Open the phone canvas once the deep-linked session is showing, and wait for
// its page: a canvas toggled while the session is still arriving can be put
// back by the session change, and its strip appears only once the canvas is
// known.
async function openCanvas(page) {
    const sessionLoaded = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith(`/api/v1/sessions/${sessionId}`));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
    await sessionLoaded;
    const toggle = page.locator('.ps-toolbar.is-mobile button[aria-label*="anvas"]').first();
    await expect(toggle).toBeEnabled();
    await toggle.click();
    const layer = page.locator(".ps-mobile-canvas-layer");
    await expect(layer).toHaveCount(1);
    await expect(layer).not.toHaveClass(/is-hidden/);
    await expect(page.frameLocator(".ps-mobile-canvas-layer iframe.ps-html-preview-frame:not(.is-staging)").locator("h1")).toHaveText("Canvas", { timeout: 15_000 });
    return layer;
}

test("landscape full screen: the controls fold into one button, open on a tap, and fold again", async ({ page }) => {
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/events-before") && url.search.includes("session.canvas_updated")) {
            return route.fulfill({ json: { ok: true, result: [{ seq: 1, eventType: "session.canvas_updated", data: { slot: 1, rev: 1, sizeBytes: PAGE.length, name: "landscape" } }] } });
        }
        if (url.pathname.includes("/artifacts/") && url.pathname.includes("canvas.html")) return route.fulfill({ contentType: "text/html", body: PAGE });
        return route.fallback();
    });
    await page.setViewportSize({ width: 844, height: 390 });
    const layer = await openCanvas(page);
    await expect(layer).toHaveClass(/is-maximized/);

    const handle = layer.getByRole("button", { name: "Canvas controls" });
    const restore = layer.getByRole("button", { name: "Restore canvas" });
    // Folded: one small button in the top-right corner, nothing else.
    await expect(handle).toBeVisible();
    await expect(restore).toHaveCount(0);
    const box = await handle.boundingBox();
    expect(box.width).toBeLessThanOrEqual(44);
    expect(box.x + box.width).toBeGreaterThan(844 - 60);
    expect(box.y).toBeLessThan(20);

    // A tap opens the controls; they fold again after a few seconds.
    await handle.tap();
    await expect(restore).toBeVisible();
    await expect(handle).toHaveCount(0);
    await expect(restore).toHaveCount(0, { timeout: 7_000 });
    await expect(handle).toBeVisible();

    // Opened again, Restore still works: back to the inset canvas.
    await handle.tap();
    await restore.tap();
    await expect(layer).not.toHaveClass(/is-maximized/);
});

test("portrait full screen keeps the open strip", async ({ page }) => {
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/events-before") && url.search.includes("session.canvas_updated")) {
            return route.fulfill({ json: { ok: true, result: [{ seq: 1, eventType: "session.canvas_updated", data: { slot: 1, rev: 1, sizeBytes: PAGE.length, name: "portrait" } }] } });
        }
        if (url.pathname.includes("/artifacts/") && url.pathname.includes("canvas.html")) return route.fulfill({ contentType: "text/html", body: PAGE });
        return route.fallback();
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const layer = await openCanvas(page);
    const maximize = layer.getByRole("button", { name: "Maximize canvas" });
    await expect(maximize).toBeVisible();
    await maximize.tap();
    await expect(layer).toHaveClass(/is-maximized/);
    await expect(layer.getByRole("button", { name: "Restore canvas" })).toBeVisible();
    await expect(layer.getByRole("button", { name: "Canvas controls" })).toHaveCount(0);
});

/** The portal with a drawn canvas, its Share canvas dialog open. */
async function openShare(page) {
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/events-before") && url.search.includes("session.canvas_updated")) {
            return route.fulfill({ json: { ok: true, result: [{ seq: 1, eventType: "session.canvas_updated", data: { slot: 1, rev: 1, sizeBytes: PAGE.length, name: "share" } }] } });
        }
        if (url.pathname.includes("/artifacts/") && url.pathname.includes("canvas.html")) return route.fulfill({ contentType: "text/html", body: PAGE });
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
    const share = page.getByRole("button", { name: "Share canvas", exact: true }).filter({ visible: true });
    await expect.poll(async () => {
        if (await share.count()) return true;
        const toggle = page.locator('button[aria-label*="anvas"]').filter({ visible: true }).filter({ hasNot: page.locator("[aria-label='Share canvas']") });
        if (await toggle.count()) await toggle.first().click().catch(() => {});
        const controls = page.getByRole("button", { name: "Canvas controls" }).filter({ visible: true });
        if (await controls.count()) await controls.first().click().catch(() => {});
        return (await share.count()) > 0;
    }, { timeout: 15_000 }).toBe(true);
    await share.first().click();
    const dialog = page.locator(".ps-canvas-share-dialog");
    await expect(dialog).toBeVisible();
    return dialog;
}

// Review D6, D9: Share canvas is a pinned frame with one scrolling body (its tab panels), on both of its tabs, each with
// its own enabled action in reach (Copy; Create link). Ruling 2026-11-30 01:07Z: on a phone its text is 1 px smaller;
// fields keep 16 px.
for (const [sizeName, size, touch] of DIALOG_SIZES) {
    test(`dialog Share canvas at ${sizeName}: a pinned frame, one scrolling body, each tab's action reachable; text 1 px smaller on a phone`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        const dialog = await openShare(page);
        const parts = { head: ":scope > .ps-canvas-share-title", title: ".ps-canvas-share-title-text",
            close: ":scope > .ps-canvas-share-title > button", body: ":scope > .ps-canvas-share-panels" };
        for (const [tab, action, label] of [["Session access", ".ps-canvas-share-panel.is-active .ps-link-row button", "Copy"],
            ["Anyone with link", ".ps-canvas-share-panel.is-active .ps-canvas-share-actions button", "Create link"]]) {
            const button = dialog.getByRole("tab", { name: tab, exact: true });
            await expect(button).toHaveCount(1);
            await button.click();
            await expect(button).toHaveAttribute("aria-selected", "true");
            if (tab === "Session access" && touch) {
                // Review D8: its access-policy select (0.82rem, about 11 px before) keeps the 16 px field floor.
                const select = dialog.locator("select.ps-canvas-slot-select");
                await expect(select).toHaveCount(1);
                expect.soft(await select.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
            }
            if (sizeName !== "320x640") {
                const shift = await dialogFontShift(dialog);
                const font = `Share canvas · ${tab}`;
                // PS_DIALOG_AUDIT records the numbers too; it never stands in for the assertions.
                if (process.env.PS_DIALOG_AUDIT) fs.appendFileSync(process.env.PS_DIALOG_AUDIT, `${JSON.stringify({ font, size: sizeName, parts: shift })}\n`);
                expectPhoneFontShift(expect, `${font}|${sizeName}`, shift, { phone: touch });
            }
            const reach = await dialogReach(dialog, { ...parts, action });
            if (process.env.PS_DIALOG_AUDIT) fs.appendFileSync(process.env.PS_DIALOG_AUDIT, `${JSON.stringify({ dialog: `Share canvas · ${tab}`, size: sizeName, ...reach })}\n`);
            expect.soft(reach.action).toBe(label);
            expectDialogContract(expect, `Share canvas · ${tab}`, reach, { touch });
        }
        await context.close();
    });
}

// Review D8 (round 6): a touch tablet (768 x 1024) keeps its text sizes, but its fields are 16 px or more.
test("dialog Share canvas on a touch tablet (768x1024): its access select is 16 px or more; its text keeps its size", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const dialog = await openShare(page);
    const select = dialog.locator("select.ps-canvas-slot-select");
    await expect(select).toHaveCount(1);
    expect(await select.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    const sub = await dialog.locator(".ps-canvas-share-sub").first().evaluate((element) => ({ px: parseFloat(getComputedStyle(element).fontSize),
        rem: parseFloat(getComputedStyle(document.documentElement).fontSize) }));
    expect(sub.px, "tablet text keeps its size (0.84rem)").toBeCloseTo(0.84 * sub.rem, 2);
    await context.close();
});
