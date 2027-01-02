import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 2 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

async function openPhonePortal(browser, {
    themeId = "duroxide",
    width = 390,
    height = 844,
    isMobile = true,
    hasTouch = true,
    admin = true,
    brandTitle = "Waldemort",
    persona = { id: "u1", displayName: "Affan Dar", email: "affan@example.com" },
} = {}) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile, hasTouch, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((p) => sessionStorage.setItem("pilotswarm.devAuth.persona", JSON.stringify(p)), persona);
    await page.route("**/api/portal-config", async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        await route.fulfill({
            json: {
                ...body,
                portal: { ...body.portal, branding: { ...(body.portal?.branding || {}), title: brandTitle } },
                auth: { enabled: true, provider: "dev", client: { users: [persona] } },
            },
        });
    });
    await page.route("**/api/auth/me", (route) => route.fulfill({
        json: {
            ok: true,
            principal: { provider: "dev", subject: persona.id, email: persona.email, displayName: persona.displayName, groups: [], roles: admin ? ["admin"] : [] },
            authorization: { allowed: true, role: admin ? "admin" : "user", reason: "test", matchedGroups: [] },
        },
    }));
    await page.route("**/api/v1/me/profile**", (route) => route.fulfill({
        json: { ok: true, result: { isAdmin: admin, profileSettings: { themeId, touchScale: false } } },
    }));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=11111110-2222-3333-4444-555555555550`);
    await expect(page.locator("html")).toHaveAttribute("data-ps-theme", themeId);
    const dismiss = page.locator(".portal-mobile-status-dismiss");
    if (await dismiss.isVisible().catch(() => false)) {
        await dismiss.click();
    }
    return { context, page };
}

for (const themeId of ["github-light", "duroxide", "win95", "hearth", "horizon-dawn"]) {
    test(`${themeId}: compact 1-line phone banner preserves full 44px cog target without overlapping Master of Agents`, async ({ browser }) => {
        const { context, page } = await openPhonePortal(browser, { themeId });
        try {
            const headerBox = await page.locator(".portal-header").boundingBox();
            expect(headerBox.height).toBeLessThanOrEqual(51);

            const cog = page.locator("[data-mobile-settings]");
            const cogTarget = await cog.evaluate((node) => {
                const box = node.getBoundingClientRect();
                const style = getComputedStyle(node, "::before");
                const width = parseFloat(style.width);
                const height = parseFloat(style.height);
                const x = box.x + box.width / 2 - width / 2;
                const y = box.y + node.clientTop;
                const points = [
                    [x + 1, y + 1],
                    [x + width - 1, y + 1],
                    [x + 1, y + height - 1],
                    [x + width - 1, y + height - 1],
                ];
                return {
                    width,
                    height,
                    hitsCog: points.every(([px, py]) => document.elementFromPoint(px, py)?.closest("button") === node),
                };
            });
            expect(cogTarget.width).toBeGreaterThanOrEqual(44);
            expect(cogTarget.height).toBeGreaterThanOrEqual(44);
            expect(cogTarget.hitsCog).toBe(true);

            // Header action buttons stay vertically centred on the single-line brand/name within <= 2px.
            const centerDelta = await page.evaluate(() => {
                const cogBox = document.querySelector("[data-mobile-settings]").getBoundingClientRect();
                const nameBox = document.querySelector(".portal-header-name").getBoundingClientRect();
                return Math.abs((cogBox.top + cogBox.height / 2) - (nameBox.top + nameBox.height / 2));
            });
            expect(centerDelta).toBeLessThanOrEqual(2);

            // Verify 2px below the top edge of EVERY visible mobile toolbar button (including Master of Agents)
            // hits that toolbar button, never the header cog above it.
            const toolbarTopEdgeClean = await page.evaluate(() => {
                return [...document.querySelectorAll(".ps-toolbar.is-mobile button")]
                    .filter((btn) => btn.getBoundingClientRect().width > 0)
                    .every((btn) => {
                        const b = btn.getBoundingClientRect();
                        const hit = document.elementFromPoint(b.x + b.width / 2, b.y + 2);
                        return btn.contains(hit);
                    });
            });
            expect(toolbarTopEdgeClean).toBe(true);
        } finally {
            await context.close();
        }
    });
}

test("horizon-dawn: medium and 60-char names clip cleanly before Orion's stars at 390px and 340px", async ({ browser }) => {
    for (const width of [390, 340]) {
        for (const displayName of [
            "(*) Marcus Aurelius",
            "Alexandria-Bartholomew Wolfeschlegelsteinhausenbergerdorff",
        ]) {
            const { context, page } = await openPhonePortal(browser, {
                themeId: "horizon-dawn",
                width,
                persona: { id: "hd", displayName: displayName.replace(/^\(\*\)\s*/, ""), email: "user@example.com" },
            });
            try {
                const geom = await page.evaluate(() => {
                    const header = document.querySelector(".portal-header").getBoundingClientRect();
                    const kicker = document.querySelector(".portal-header-kicker");
                    const name = document.querySelector(".portal-header-name").getBoundingClientRect();
                    // orion-phone.svg (width 120, stars x=46..74.3) scaled to 66x55 at right 78px:
                    // tile spans [header.right - 144, header.right - 78]; stars span [header.right - 118.7, header.right - 103.1].
                    const firstStarLeft = header.right - 118.7;
                    return {
                        kickerClipped: kicker.scrollWidth > kicker.clientWidth,
                        nameRight: name.right,
                        firstStarLeft,
                        scrollWidth: document.documentElement.scrollWidth,
                    };
                });
                if (displayName === "(*) Bob") {
                    expect(geom.kickerClipped).toBe(false);
                }
                expect(geom.nameRight).toBeLessThanOrEqual(geom.firstStarLeft - 2);
                expect(geom.scrollWidth).toBeLessThanOrEqual(width);
            } finally {
                await context.close();
            }
        }
    }
});

test("long names clip without shrinking short brand, and relocated Settings card displays full metadata on phone only", async ({ browser }) => {
    const longName = "Alexandria-Bartholomew Wolfeschlegelsteinhausenbergerdorff";
    const longBrand = "Azure Horizon Database Enterprise Fleet";

    // 1. Normal brand + long name on phone: brand stays unclipped, name clips, Settings card shows full info.
    {
        const { context, page } = await openPhonePortal(browser, {
            themeId: "duroxide",
            admin: true,
            brandTitle: "Waldemort",
            persona: { id: "long", displayName: longName, email: "alexandria.wolfeschlegel@example.com" },
        });
        try {
            const clipState = await page.evaluate(() => {
                const kicker = document.querySelector(".portal-header-kicker");
                const name = document.querySelector(".portal-header-name");
                return {
                    kickerClipped: kicker.scrollWidth > kicker.clientWidth,
                    nameClipped: name.scrollWidth > name.clientWidth,
                    nameText: name.textContent,
                    emailVisible: getComputedStyle(document.querySelector(".portal-header-email")).display !== "none",
                };
            });
            expect(clipState.kickerClipped).toBe(false);
            expect(clipState.nameClipped).toBe(true);
            expect(clipState.nameText).toBe(`(*) ${longName}`);
            expect(clipState.emailVisible).toBe(false);

            await page.locator("[data-mobile-settings]").click();
            const card = page.locator("[data-mobile-portal-identity]");
            await expect(card).toBeVisible();
            await expect(card.locator(".ps-admin-mobile-identity__kicker")).toHaveText("Waldemort");
            await expect(card.locator(".ps-admin-mobile-identity__name")).toHaveText(longName);
            await expect(card.locator(".ps-admin-mobile-identity__email")).toHaveText("alexandria.wolfeschlegel@example.com");
            await expect(card.locator(".ps-admin-mobile-identity__badge.is-role")).toHaveText("Admin");
            await expect(card.locator(".ps-admin-mobile-identity__badge.is-version")).toBeVisible();

            // Drilling into Appearance hides the root card (Appearance remains controls-only).
            await page.getByRole("button", { name: "Appearance", exact: true }).click();
            await expect(card).toHaveCount(0);
        } finally {
            await context.close();
        }
    }

    // 2. Long brand + long name + non-admin: both clip cleanly on 1 line; Settings card shows full brand, no Admin badge.
    {
        const { context, page } = await openPhonePortal(browser, {
            themeId: "clay",
            admin: false,
            brandTitle: longBrand,
            persona: { id: "nonadmin", displayName: longName, email: "nonadmin@example.com" },
        });
        try {
            const bothClipped = await page.evaluate(() => {
                const kicker = document.querySelector(".portal-header-kicker");
                const name = document.querySelector(".portal-header-name");
                return {
                    kickerClipped: kicker.scrollWidth > kicker.clientWidth,
                    nameClipped: name.scrollWidth > name.clientWidth,
                    scrollWidth: document.documentElement.scrollWidth,
                };
            });
            expect(bothClipped.kickerClipped).toBe(true);
            expect(bothClipped.nameClipped).toBe(true);
            expect(bothClipped.scrollWidth).toBeLessThanOrEqual(390);

            await page.locator("[data-mobile-settings]").click();
            const card = page.locator("[data-mobile-portal-identity]");
            await expect(card).toBeVisible();
            await expect(card.locator(".ps-admin-mobile-identity__kicker")).toHaveText(longBrand);
            await expect(card.locator(".ps-admin-mobile-identity__badge.is-role")).toHaveCount(0);
        } finally {
            await context.close();
        }
    }

    // 3. Portrait tablet (680x900): header still displays email + version, so the phone card stays hidden.
    {
        const { context, page } = await openPhonePortal(browser, {
            themeId: "duroxide",
            width: 680,
            height: 900,
            isMobile: false,
            hasTouch: true,
        });
        try {
            await expect(page.locator(".portal-header-email")).toBeVisible();
            await expect(page.locator(".portal-header-version")).toBeVisible();
            await page.locator("[data-mobile-settings]").click();
            await expect(page.locator("[data-mobile-portal-identity]")).toBeHidden();
        } finally {
            await context.close();
        }
    }
});

test("Holistic B5: mounted fixed-width composer remeasures after in-place touchScale/theme typography switches without caching stale pre-effect height", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, isMobile: false, hasTouch: false, deviceScaleFactor: 2 });
    const page = await context.newPage();
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        let settings = { themeId: "duroxide", codeFont: "system", touchScale: false, touchScaleMobile: false };
        let remoteOverride = null;
        await page.route("**/api/v1/**", (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path.endsWith("/me/profile/settings")) {
                const posted = route.request().postDataJSON()?.settings || {};
                settings = remoteOverride ? { ...posted, ...remoteOverride } : posted;
                return route.fulfill({ json: { ok: true, result: { profileSettings: settings } } });
            }
            if (path.endsWith("/me/profile")) {
                const merged = remoteOverride ? { ...settings, ...remoteOverride } : settings;
                return route.fulfill({
                    json: { ok: true, result: { isAdmin: true, profileSettings: merged } },
                });
            }
            return route.fallback();
        });
        await page.goto(`http://127.0.0.1:${stub.port}/?session=11111110-2222-3333-4444-555555555550`, { waitUntil: "networkidle" });
        await expect(page.locator("html")).toHaveAttribute("data-ps-theme", "duroxide");
        await expect(page.locator("html")).not.toHaveAttribute("data-ps-touch", "1");
        // Let initial post-hydration 400ms profile PATCH complete cleanly before testing live remote wake.
        await page.waitForTimeout(650);

        const input = page.locator("textarea.ps-prompt-input");
        await expect(input).toBeVisible();
        await input.evaluate((el) => { window.__psMountedComposer = el; });

        const baseEmptyH = (await input.boundingBox()).height;
        // Find the exact 1-line boundary on the mounted textarea so touchScale=true (13.5px -> 15.5px)
        // deterministically wraps 1 -> 2 lines at constant width in both Chromium and WebKit.
        let prevDraft = "test ";
        let probe = "test word ";
        while (probe.length < 400) {
            await input.fill(probe);
            if ((await input.boundingBox()).height > baseEmptyH + 4) break;
            prevDraft = probe;
            probe += "word ";
        }
        const draft = prevDraft.trim();
        await input.fill(draft);
        const hBeforeScale = (await input.boundingBox()).height;
        expect(Math.abs(hBeforeScale - baseEmptyH)).toBeLessThanOrEqual(3);

        // Flip touchScale=true + codeFont="geist" via live profile wake while composer stays continuously mounted!
        remoteOverride = { themeId: "graphite", codeFont: "geist", touchScale: true };
        await expect.poll(async () => {
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            return await page.locator("html").getAttribute("data-ps-touch");
        }).toBe("1");
        await expect(page.locator("html")).toHaveAttribute("data-ps-theme", "graphite");
        expect(await input.evaluate((el) => el === window.__psMountedComposer)).toBe(true);

        await expect.poll(async () => (await input.boundingBox()).height).toBeGreaterThan(hBeforeScale + 8);
        const internalOverflowScaled = await input.evaluate((el) => el.scrollHeight - el.clientHeight);
        expect(internalOverflowScaled).toBeLessThanOrEqual(2);

        // Clear draft while scaled, then flip touchScale back to false in-place -> empty & draft heights must shrink back!
        await input.fill("");
        const scaledEmptyH = (await input.boundingBox()).height;
        expect(scaledEmptyH).toBeGreaterThanOrEqual(baseEmptyH);

        remoteOverride = { themeId: "duroxide", codeFont: "system", touchScale: false };
        await expect.poll(async () => {
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            return await page.locator("html").getAttribute("data-ps-touch");
        }).toBeNull();
        await expect(page.locator("html")).toHaveAttribute("data-ps-theme", "duroxide");
        expect(await input.evaluate((el) => el === window.__psMountedComposer)).toBe(true);

        await expect.poll(async () => Math.abs((await input.boundingBox()).height - baseEmptyH)).toBeLessThanOrEqual(2);
        await input.fill(draft);
        await expect.poll(async () => Math.abs((await input.boundingBox()).height - hBeforeScale)).toBeLessThanOrEqual(2);
    } finally {
        await context.close();
    }
});

test("horizon-dawn: auth-disabled at 340px and stale-build reload pill on phone stay clear of Orion", async ({ browser }) => {
    // 1. Auth-disabled at 340px: no Sign out button, so Orion shifts right to 36px and stays clear of "Auth disabled".
    {
        const context = await browser.newContext({ viewport: { width: 340, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        const page = await context.newPage();
        try {
            await page.emulateMedia({ reducedMotion: "reduce" });
            await page.route("**/api/v1/me/profile**", (route) => route.fulfill({
                json: { ok: true, result: { isAdmin: false, profileSettings: { themeId: "horizon-dawn", touchScale: false } } },
            }));
            await page.goto(`http://127.0.0.1:${stub.port}/?session=11111110-2222-3333-4444-555555555550`);
            await expect(page.locator("html")).toHaveAttribute("data-ps-theme", "horizon-dawn");
            const geom = await page.evaluate(() => {
                const header = document.querySelector(".portal-header").getBoundingClientRect();
                const identity = document.querySelector(".portal-header-identity").getBoundingClientRect();
                // At right 36px (66x55 tile), stars span [header.right - 76.7, header.right - 61.1].
                return { identityRight: identity.right, firstStarLeft: header.right - 76.7 };
            });
            expect(geom.identityRight).toBeLessThanOrEqual(geom.firstStarLeft - 2);
        } finally {
            await context.close();
        }
    }

    // 2. Stale-build reload pill: shows compact "↻ Reload" (>=34px tall) and hides Orion in Horizon Dawn.
    {
        const { context, page } = await openPhonePortal(browser, { themeId: "horizon-dawn", width: 340 });
        try {
            // Serve a synthetic newer asset hash on the next "/" check and trigger visibilitychange after >=60s clock jump.
            await page.route((url) => url.pathname === "/", (route) => route.fulfill({
                status: 200,
                contentType: "text/html",
                body: '<!doctype html><script type="module" src="/assets/index-NEWERBUILD999.js"></script>',
            }));
            await page.evaluate(() => {
                const origNow = Date.now.bind(Date);
                Date.now = () => origNow() + 120_000;
                Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
                document.dispatchEvent(new Event("visibilitychange"));
            });
            const refresh = page.locator(".portal-header-refresh");
            await expect(refresh).toBeVisible();
            const refreshMetrics = await refresh.evaluate((btn) => {
                const box = btn.getBoundingClientRect();
                const full = btn.querySelector(".portal-header-refresh__full");
                const compact = btn.querySelector(".portal-header-refresh__compact");
                const headerBg = getComputedStyle(document.querySelector(".portal-header"), "::before").backgroundImage;
                return {
                    height: box.height,
                    fullDisplay: getComputedStyle(full).display,
                    compactDisplay: getComputedStyle(compact).display,
                    compactText: compact.textContent,
                    headerBg,
                    scrollWidth: document.documentElement.scrollWidth,
                };
            });
            expect(refreshMetrics.height).toBeGreaterThanOrEqual(34);
            expect(refreshMetrics.fullDisplay).toBe("none");
            expect(refreshMetrics.compactDisplay).not.toBe("none");
            expect(refreshMetrics.compactText).toBe("↻ Reload");
            expect(refreshMetrics.headerBg).not.toMatch(/orion/);
            expect(refreshMetrics.scrollWidth).toBeLessThanOrEqual(340);
        } finally {
            await context.close();
        }
    }

    // 3. Horizon Dawn with default "PilotSwarm" brand + "Bob Baker" at 340x740 & 390x844:
    // brand stays unclipped, and both Settings cog & Sign-out expose non-overlapping 44px-tall hit targets.
    for (const width of [340, 390]) {
        const { context, page } = await openPhonePortal(browser, {
            themeId: "horizon-dawn",
            width,
            admin: false,
            brandTitle: "PilotSwarm",
            persona: { id: "bob", displayName: "Bob Baker", email: "bob@example.com" },
        });
        try {
            const check = await page.evaluate(() => {
                const kicker = document.querySelector(".portal-header-kicker");
                const cog = document.querySelector("[data-mobile-settings]");
                const signOut = document.querySelector('.portal-header-user > button[aria-label="Sign out"]');
                const cogRect = cog.getBoundingClientRect();
                const signOutRect = signOut.getBoundingClientRect();
                const cogCx = cogRect.left + cogRect.width / 2;
                const signOutCx = signOutRect.left + signOutRect.width / 2;
                return {
                    kickerText: kicker.textContent,
                    kickerClipped: kicker.scrollWidth > kicker.clientWidth,
                    gap: Math.round(signOutRect.left - cogRect.right),
                    cogHitRightEdge: document.elementFromPoint(cogCx + 20, cogRect.top + 40)?.closest("[data-mobile-settings]") === cog,
                    signOutHitLeftEdge: document.elementFromPoint(signOutRect.left + 1, signOutRect.top + 40)?.closest('button[aria-label="Sign out"]') === signOut,
                    signOutHitRightMargin: document.elementFromPoint(signOutRect.right + 6, signOutRect.top + 40)?.closest('button[aria-label="Sign out"]') === signOut,
                    signOutHitBottom: document.elementFromPoint(signOutCx, signOutRect.top + 42)?.closest('button[aria-label="Sign out"]') === signOut,
                    scrollWidth: document.documentElement.scrollWidth,
                };
            });
            expect(check.kickerText).toBe("PilotSwarm");
            expect(check.kickerClipped).toBe(false);
            expect(check.gap).toBe(8);
            expect(check.cogHitRightEdge).toBe(true);
            expect(check.signOutHitLeftEdge).toBe(true);
            expect(check.signOutHitRightMargin).toBe(true);
            expect(check.signOutHitBottom).toBe(true);
            expect(check.scrollWidth).toBeLessThanOrEqual(width);
        } finally {
            await context.close();
        }
    }
});

test("Option C desktop flush resets: Admin Console fits viewport without 8px bottom clipping, right-hand Canvas/Workflow pane is borderless, and Horizon Dawn drops focused pane shadow", async ({ browser }) => {
    for (const themeId of ["clay", "horizon-dawn"]) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });
        const page = await context.newPage();
        try {
            await page.emulateMedia({ reducedMotion: "reduce" });
            await page.route("**/api/v1/**", (route) => {
                const path = new URL(route.request().url()).pathname;
                if (path.endsWith("/me/profile")) {
                    return route.fulfill({ json: { ok: true, result: { isAdmin: true, profileSettings: { themeId } } } });
                }
                if (path.endsWith("/me/profile/settings")) {
                    return route.fulfill({ json: { ok: true, result: { profileSettings: { themeId } } } });
                }
                return route.fallback();
            });
            await page.goto(`http://127.0.0.1:${stub.port}/?session=11111110-2222-3333-4444-555555555550`, { waitUntil: "networkidle" });
            await expect(page.locator("html")).toHaveAttribute("data-ps-theme", themeId);

            // 1. Focused workspace pane has 0px border and no box-shadow (including Horizon Dawn),
            // and main-grid splitter removes ::before overlay so --ps-control-border paints unobstructed.
            const chatPane = page.locator(".ps-workspace-grid .ps-chat-panel");
            await chatPane.click({ position: { x: 40, y: 40 } });
            const paneStyle = await page.locator(".ps-workspace-grid .ps-panel.is-focused").first().evaluate((el) => {
                const cs = getComputedStyle(el);
                const seam = document.querySelector(".ps-workspace-grid .ps-column-resizer");
                const seamBefore = seam ? getComputedStyle(seam, "::before").content : null;
                return { borderTopWidth: cs.borderTopWidth, borderRadius: cs.borderTopLeftRadius, boxShadow: cs.boxShadow, seamBefore };
            });
            expect(paneStyle.borderTopWidth).toBe("0px");
            expect(paneStyle.borderRadius).toBe("0px");
            expect(paneStyle.boxShadow).toBe("none");
            expect(paneStyle.seamBefore).toBe("none");

            const footerStyle = await page.locator(".ps-chat-panel .ps-panel-bottom-sticky").first().evaluate((el) => {
                const cs = getComputedStyle(el);
                const scroller = el.parentElement.querySelector(".ps-scroll-panel");
                return {
                    isEmpty: el.children.length === 0,
                    boxShadow: cs.boxShadow,
                    backgroundColor: cs.backgroundColor,
                    borderTopWidth: cs.borderTopWidth,
                    scrollerScrolledUp: scroller.classList.contains("is-scrolled-up"),
                };
            });
            expect(footerStyle.boxShadow).toBe("none");
            if (footerStyle.isEmpty) {
                expect(footerStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
            } else {
                expect(footerStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
                expect(footerStyle.borderTopWidth).toBe("1px");
            }
            expect(footerStyle.scrollerScrolledUp).toBe(false);

            // Session pane bottom-left controls & details box sit flush wall-to-wall with crisp 1px top delimiters.
            const sessionFooterGeom = await page.locator(".ps-workspace-grid .ps-session-pane").first().evaluate((pane) => {
                const pr = pane.getBoundingClientRect();
                const findEl = pane.querySelector(".ps-session-find-controls");
                const detailEl = pane.querySelector(".ps-session-detail-box");
                const findCs = getComputedStyle(findEl);
                const detailCs = getComputedStyle(detailEl);
                const fr = findEl.getBoundingClientRect();
                const dr = detailEl.getBoundingClientRect();
                return {
                    findBorderTopWidth: findCs.borderTopWidth,
                    findBorderTopColor: findCs.borderTopColor,
                    detailBorderTopWidth: detailCs.borderTopWidth,
                    detailBorderTopColor: detailCs.borderTopColor,
                    leftGap: Math.max(Math.abs(fr.left - pr.left), Math.abs(dr.left - pr.left)),
                    rightGap: Math.max(Math.abs(pr.right - fr.right), Math.abs(pr.right - dr.right)),
                    bottomGap: Math.abs(pr.bottom - dr.bottom),
                };
            });
            expect(sessionFooterGeom.findBorderTopWidth).toBe("1px");
            expect(sessionFooterGeom.findBorderTopColor).not.toBe("rgba(0, 0, 0, 0)");
            expect(sessionFooterGeom.detailBorderTopWidth).toBe("1px");
            expect(sessionFooterGeom.detailBorderTopColor).not.toBe("rgba(0, 0, 0, 0)");
            expect(sessionFooterGeom.leftGap).toBeLessThanOrEqual(1);
            expect(sessionFooterGeom.rightGap).toBeLessThanOrEqual(1);
            expect(sessionFooterGeom.bottomGap).toBeLessThanOrEqual(1);

            // Scrolling up slightly inside bottom padding/margin (last message still fully visible) must NOT diffuse.
            const unclippedScrollCheck = await page.locator(".ps-chat-panel .ps-scroll-panel").first().evaluate(async (el) => {
                const maxScroll = el.scrollHeight - el.clientHeight;
                if (maxScroll < 20) return { tested: false, scrolledUpInPadding: false };
                el.scrollTop = maxScroll - 6;
                el.dispatchEvent(new Event("scroll"));
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const scrolledUpInPadding = el.classList.contains("is-scrolled-up");
                el.scrollTop = Math.max(0, maxScroll - 120);
                el.dispatchEvent(new Event("scroll"));
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const scrolledUpWhenClipped = el.classList.contains("is-scrolled-up");
                el.scrollTop = maxScroll;
                el.dispatchEvent(new Event("scroll"));
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                return { tested: true, scrolledUpInPadding, scrolledUpWhenClipped, backAtBottom: el.classList.contains("is-scrolled-up") };
            });
            if (unclippedScrollCheck.tested) {
                expect(unclippedScrollCheck.scrolledUpInPadding).toBe(false);
                expect(unclippedScrollCheck.scrolledUpWhenClipped).toBe(true);
                expect(unclippedScrollCheck.backAtBottom).toBe(false);
            }

            // 2. Open right-hand Workflow/Canvas pane (.ps-artifact-pane) and verify 0px border & radius.
            const wfToggle = page.getByRole("button", { name: /Workflow|Canvas/i }).first();
            if (await wfToggle.count() > 0) {
                await wfToggle.click();
                const art = page.locator(".ps-artifact-pane").first();
                if (await art.count() > 0) {
                    const artStyle = await art.evaluate((el) => {
                        const cs = getComputedStyle(el);
                        return { borderTopWidth: cs.borderTopWidth, borderRadius: cs.borderTopLeftRadius };
                    });
                    expect(artStyle.borderTopWidth).toBe("0px");
                    expect(artStyle.borderRadius).toBe("0px");
                }
            }

            // 3. Open Admin Console / Settings on desktop and verify 0px margin/border and bottom <= 900 (no 8px bottom cut-off).
            const adminBtn = page.getByRole("button", { name: /Admin Console|Settings/i }).first();
            await adminBtn.click();
            const consoleEl = page.locator(".ps-admin-console").first();
            await expect(consoleEl).toBeVisible();
            const consoleGeom = await consoleEl.evaluate((el) => {
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return { marginTop: cs.marginTop, borderTopWidth: cs.borderTopWidth, borderRadius: cs.borderTopLeftRadius, bottom: r.bottom };
            });
            expect(consoleGeom.marginTop).toBe("0px");
            expect(consoleGeom.borderTopWidth).toBe("0px");
            expect(consoleGeom.borderRadius).toBe("0px");
            expect(consoleGeom.bottom).toBeLessThanOrEqual(900.5);
        } finally {
            await context.close();
        }
    }
});

test("a notice at the top of a phone does not go away under a finger: it waits until 3.2 seconds after the last touch", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${stub.port}/`);
    const notice = page.locator(".portal-mobile-status");
    // The notice changes while the page loads. Press when it has its last text.
    await expect(notice).toContainText("Connected");
    await expect(page.locator("textarea").first()).toBeVisible();
    await page.waitForTimeout(700);
    await expect(notice).toBeVisible();
    await page.mouse.move(195, 400);
    await page.mouse.down();
    const top = () => page.locator(".portal-main").evaluate((element) => element.getBoundingClientRect().top);
    const before = await top();
    await page.waitForTimeout(4_500);
    await expect(notice).toBeVisible();
    expect(await top()).toBe(before);
    await page.mouse.up();
    await page.waitForTimeout(1_500);
    await expect(notice).toBeVisible();
    await expect(notice).toBeHidden({ timeout: 4_000 });
    expect(await top()).toBeLessThan(before);
    await context.close();
});
