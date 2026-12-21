// Issue #567: Playwright phone E2E regression tests covering all four mobile
// visual-viewport states, .portal-mobile-status folding under body.ps-kb-takeover,
// pre-paint takeover timing, focusout scroll reset, focused composer caret resync,
// IME compositionend replay, and desktop resize isolation.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({
    browserName: process.env.PS_TEST_BROWSER || "chromium",
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
});

let stub;
let base;

test.beforeAll(async () => {
    stub = await startStubServer(0, { sessionCount: 6 });
    base = `http://127.0.0.1:${stub.port}`;
});

test.afterAll(async () => {
    if (stub?.server) await new Promise((resolve) => stub.server.close(resolve));
});

async function openPhone(page, { width = 393, height = 852 } = {}) {
    await page.addInitScript(({ initWidth, initHeight }) => {
        const vv = new EventTarget();
        Object.assign(vv, {
            width: initWidth,
            height: initHeight,
            offsetTop: 0,
            offsetLeft: 0,
            pageTop: 0,
            pageLeft: 0,
            scale: 1,
        });
        Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });

        let fakeBodyTop = null;
        const origBodyRect = HTMLElement.prototype.getBoundingClientRect;
        HTMLElement.prototype.getBoundingClientRect = function patchedRect() {
            const rect = origBodyRect.call(this);
            if (this === document.body && fakeBodyTop !== null) {
                return new DOMRect(rect.x, fakeBodyTop, rect.width, rect.height);
            }
            return rect;
        };

        let fakeScrollY = null;
        const scrollToCalls = [];
        const origScrollTo = window.scrollTo.bind(window);
        window.scrollTo = (...args) => {
            scrollToCalls.push(args);
            const y = typeof args[0] === "object" && args[0] !== null ? (args[0].top ?? 0) : (args[1] ?? 0);
            if (fakeScrollY !== null) fakeScrollY = y;
            try { origScrollTo(...args); } catch { /* noop */ }
        };
        Object.defineProperty(window, "scrollY", {
            configurable: true,
            get() { return fakeScrollY !== null ? fakeScrollY : 0; },
        });
        Object.defineProperty(window, "pageYOffset", {
            configurable: true,
            get() { return fakeScrollY !== null ? fakeScrollY : 0; },
        });

        const selectionCalls = [];
        const origSetSelectionRange = HTMLTextAreaElement.prototype.setSelectionRange;
        HTMLTextAreaElement.prototype.setSelectionRange = function patchedSetSelectionRange(start, end, dir) {
            if (this.classList?.contains("ps-prompt-input")) {
                selectionCalls.push({ start, end, dir: dir ?? "none", value: this.value });
            }
            return origSetSelectionRange.call(this, start, end, dir);
        };

        window.__vvTest = {
            vv,
            scrollToCalls,
            selectionCalls,
            clearSelectionCalls() { selectionCalls.length = 0; },
            setFakeScrollY(y) { fakeScrollY = y; },
            setViewport(patch) {
                if ("bodyTop" in patch) {
                    fakeBodyTop = patch.bodyTop;
                    delete patch.bodyTop;
                }
                Object.assign(vv, patch);
                vv.dispatchEvent(new Event("resize"));
                vv.dispatchEvent(new Event("scroll"));
            },
        };
    }, { initWidth: width, initHeight: height });
    await page.goto(base);
    await expect(page.locator(".ps-prompt-input").first()).toBeVisible();
}

async function readRootVars(page) {
    return page.evaluate(() => {
        const rs = document.documentElement.style;
        const shell = document.querySelector(".portal-app-shell");
        const box = shell.getBoundingClientRect();
        return {
            rootHeight: rs.getPropertyValue("--ps-app-height").trim(),
            rootTop: rs.getPropertyValue("--ps-app-top").trim(),
            shellHeight: Math.round(box.height),
            shellTop: Math.round(box.top),
        };
    });
}

test("state 1: standard iOS Safari shrink + pan applies ps-kb-takeover before first paint, folds .portal-mobile-status, and restores on dismiss", async ({ page }) => {
    await openPhone(page);

    // Trigger a visible .portal-mobile-status row via Copy link -> status notice.
    await page.getByRole("button", { name: "Sessions", exact: true }).filter({ visible: true }).first().click();
    await expect(page.locator(".ps-mobile-session-slideover.is-open")).toBeVisible();
    await page.waitForTimeout(250);
    await page.getByRole("button", { name: /^Copy link/ }).filter({ visible: true }).first().click();
    await expect(page.locator(".ps-link-modal")).toBeVisible();
    await page.locator(".ps-link-modal > .ps-share-modal-head > .ps-modal-close").click();
    await expect(page.locator(".ps-link-modal")).toHaveCount(0);
    await page.locator(".ps-mobile-session-backdrop").click({ position: { x: 375, y: 400 } });
    await expect(page.locator(".portal-mobile-status")).toBeVisible();

    const input = page.locator(".ps-mobile-chat-pane .ps-prompt-input");
    await input.focus();

    // Behavioral check for synchronous useLayoutEffect: body.ps-kb-takeover and
    // --ps-app-top/--ps-app-height must already be applied before the first paint.
    const beforePaint = await page.evaluate(() => new Promise((resolve) => {
        window.__vvTest.setViewport({ height: 460, offsetTop: 150, pageTop: 150, scale: 1 });
        requestAnimationFrame(() => resolve({
            hasTakeover: document.body.classList.contains("ps-kb-takeover"),
            rootHeight: document.documentElement.style.getPropertyValue("--ps-app-height").trim(),
            rootTop: document.documentElement.style.getPropertyValue("--ps-app-top").trim(),
            statusDisplay: getComputedStyle(document.querySelector(".portal-mobile-status")).display,
        }));
    }));
    expect(beforePaint).toEqual({
        hasTakeover: true,
        rootHeight: "460px",
        rootTop: "150px",
        statusDisplay: "none",
    });

    await expect(page.locator(".portal-header")).toBeHidden();
    await expect(page.locator(".ps-toolbar.is-mobile")).toBeHidden();
    await expect(page.locator(".portal-mobile-status")).toBeHidden();
    await expect.poll(() => readRootVars(page)).toEqual({
        rootHeight: "460px",
        rootTop: "150px",
        shellHeight: 460,
        shellTop: 150,
    });

    // Dismiss keyboard: status row and top chrome come back cleanly.
    await page.evaluate(() => window.__vvTest.setViewport({ height: 852, offsetTop: 0, pageTop: 0, scale: 1 }));
    await expect(page.locator("body")).not.toHaveClass(/ps-kb-takeover/);
    await expect(page.locator(".portal-mobile-status")).toBeVisible();
    await expect.poll(() => readRootVars(page)).toEqual({
        rootHeight: "852px",
        rootTop: "0px",
        shellHeight: 852,
        shellTop: 0,
    });
});

test("state 2: iOS 26 pan desync (WebKit Bug 311821) reconciles pageTop and -bodyTop so header is unclipped and bottom has no gap", async ({ page }) => {
    await openPhone(page);
    const input = page.locator(".ps-mobile-chat-pane .ps-prompt-input");
    await input.focus();

    // Case 2a: pageTop reports true pan (368) while offsetTop under-reports (192).
    await page.evaluate(() => window.__vvTest.setViewport({
        height: 484,
        offsetTop: 192,
        pageTop: 368,
        bodyTop: 0,
        scale: 1,
    }));
    await expect(page.locator("body")).toHaveClass(/ps-kb-takeover/);
    await expect.poll(() => readRootVars(page)).toEqual({
        rootHeight: "484px",
        rootTop: "368px",
        shellHeight: 484,
        shellTop: 368,
    });

    const geometry = await page.evaluate(() => {
        const header = document.querySelector(".ps-chat-panel > .ps-panel-header").getBoundingClientRect();
        const chat = document.querySelector(".ps-chat-panel").getBoundingClientRect();
        return {
            headerTop: Math.round(header.top),
            chatBottom: Math.round(chat.bottom),
        };
    });
    expect(geometry.headerTop).toBeGreaterThanOrEqual(368);
    expect(geometry.chatBottom).toBeGreaterThanOrEqual(844);
    expect(geometry.chatBottom).toBeLessThanOrEqual(854);

    // Case 2b: both offsetTop and pageTop under-report (192), but -body.getBoundingClientRect().top reports 368.
    await page.evaluate(() => window.__vvTest.setViewport({
        height: 484,
        offsetTop: 192,
        pageTop: 192,
        bodyTop: -368,
        scale: 1,
    }));
    await expect.poll(() => readRootVars(page)).toEqual({
        rootHeight: "484px",
        rootTop: "368px",
        shellHeight: 484,
        shellTop: 368,
    });
});

test("state 3: Safari 27.3 interactive-widget=resizes-content (WebKit Bug 332686) zeros stale offsetTop", async ({ page }) => {
    await openPhone(page);
    const input = page.locator(".ps-mobile-chat-pane .ps-prompt-input");
    await input.focus();

    // Browser shrinks layout viewport (window.innerHeight) to 376 while reporting stale offsetTop 98.
    await page.setViewportSize({ width: 393, height: 376 });
    await page.evaluate(() => window.__vvTest.setViewport({
        height: 376,
        offsetTop: 98,
        pageTop: 98,
        bodyTop: 0,
        scale: 1,
    }));

    await expect(page.locator("body")).toHaveClass(/ps-kb-takeover/);
    await expect.poll(() => readRootVars(page)).toEqual({
        rootHeight: "376px",
        rootTop: "0px",
        shellHeight: 376,
        shellTop: 0,
    });

    const composerBox = await input.boundingBox();
    expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(376);
});

test("state 4: Dynamic Island post-keyboard residual drift (WebKit Bug 300523) restores innerHeight and resets scrollY on focusout", async ({ page }) => {
    await openPhone(page);
    const input = page.locator(".ps-mobile-chat-pane .ps-prompt-input");
    await input.focus();
    await page.evaluate(() => {
        window.__vvTest.setFakeScrollY(24);
        window.__vvTest.setViewport({ height: 484, offsetTop: 150, pageTop: 174, scale: 1 });
    });
    await expect(page.locator("body")).toHaveClass(/ps-kb-takeover/);

    // Keyboard dismisses with focusout, leaving 56px height drift and stale scrollY=24.
    await input.evaluate((el) => el.blur());
    await page.evaluate(() => window.__vvTest.setViewport({
        height: 796,
        offsetTop: 24,
        pageTop: 48,
        scale: 1,
    }));

    await expect(page.locator("body")).not.toHaveClass(/ps-kb-takeover/);
    await expect.poll(() => readRootVars(page), { timeout: 2000 }).toEqual({
        rootHeight: "852px",
        rootTop: "0px",
        shellHeight: 852,
        shellTop: 0,
    });
    await expect.poll(async () => page.evaluate(() => window.__vvTest.scrollToCalls.some(
        (args) => (args[0] === 0 && args[1] === 0) || (args[0]?.top === 0 && args[0]?.left === 0),
    )), { timeout: 2000 }).toBe(true);
});

test("focused composer caret resync preserves selection, replays after compositionend, and stays off on desktop resize", async ({ page, browser }) => {
    await openPhone(page);
    const input = page.locator(".ps-mobile-chat-pane .ps-prompt-input");
    await input.focus();
    await input.fill("hello mobile caret");
    await input.evaluate((el) => {
        el.setSelectionRange(6, 12, "backward");
        window.__vvTest.clearSelectionCalls();
    });

    await page.evaluate(() => window.__vvTest.setViewport({
        height: 484,
        offsetTop: 192,
        pageTop: 368,
        scale: 1,
    }));

    await expect(page.locator("body")).toHaveClass(/ps-kb-takeover/);
    await expect.poll(async () => page.evaluate(() => window.__vvTest.selectionCalls.length), { timeout: 2000 }).toBeGreaterThanOrEqual(2);

    const state = await input.evaluate((el) => ({
        focused: document.activeElement === el,
        value: el.value,
        start: el.selectionStart,
        end: el.selectionEnd,
        dir: el.selectionDirection,
    }));
    expect(state).toEqual({
        focused: true,
        value: "hello mobile caret",
        start: 6,
        end: 12,
        dir: "backward",
    });

    // Active IME composition skips setSelectionRange and replays once compositionend fires.
    await input.evaluate((el) => {
        window.__vvTest.clearSelectionCalls();
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ni" }));
    });
    await page.evaluate(() => window.__vvTest.setViewport({
        height: 450,
        offsetTop: 192,
        pageTop: 402,
        scale: 1,
    }));
    await page.waitForTimeout(180);
    expect(await page.evaluate(() => window.__vvTest.selectionCalls.length)).toBe(0);
    await input.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ni" }));
    });
    await expect.poll(async () => page.evaluate(() => window.__vvTest.selectionCalls.length), { timeout: 1000 }).toBeGreaterThanOrEqual(2);

    // Desktop viewport resize must NOT invoke composer caret resync.
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });
    const desktopPage = await desktopCtx.newPage();
    try {
        await openPhone(desktopPage, { width: 1440, height: 900 });
        const desktopInput = desktopPage.locator(".ps-prompt-input").first();
        await desktopInput.focus();
        await desktopInput.fill("desktop resize check");
        await desktopPage.evaluate(() => window.__vvTest.clearSelectionCalls());
        await desktopPage.setViewportSize({ width: 1440, height: 720 });
        await desktopPage.evaluate(() => window.__vvTest.setViewport({ width: 1440, height: 720, offsetTop: 0, pageTop: 0, scale: 1 }));
        await desktopPage.waitForTimeout(200);
        expect(await desktopPage.evaluate(() => window.__vvTest.selectionCalls.length)).toBe(0);
    } finally {
        await desktopCtx.close();
    }
});

test("Safari 27.3 resizes-visual: served index.html omits interactive-widget=resizes-content and --ps-app-top tracks full pan when innerHeight dips below clientHeight", async ({ page }) => {
    await openPhone(page);

    const html = await (await fetch(base)).text();
    expect(html).not.toMatch(/interactive-widget\s*=\s*resizes-content/i);
    const viewportMeta = await page.locator('meta[name="viewport"]').getAttribute("content");
    expect(viewportMeta).toContain("viewport-fit=cover");
    expect(viewportMeta).not.toMatch(/interactive-widget\s*=\s*resizes-content/i);

    const input = page.locator(".ps-mobile-chat-pane .ps-prompt-input");
    await input.focus();

    // Simulate iOS Safari resizes-visual where window.innerHeight dips to 611
    // while document.documentElement.clientHeight stays at the layout height 852.
    await page.evaluate(() => {
        Object.defineProperty(window, "innerHeight", { configurable: true, get: () => 611 });
        window.__vvTest.setViewport({
            height: 429,
            offsetTop: 423,
            pageTop: 423,
            bodyTop: 0,
            scale: 1,
        });
    });

    await expect(page.locator("body")).toHaveClass(/ps-kb-takeover/);
    await expect.poll(() => readRootVars(page)).toEqual({
        rootHeight: "429px",
        rootTop: "423px",
        shellHeight: 429,
        shellTop: 423,
    });

    const geometry = await page.evaluate(() => {
        const header = document.querySelector(".ps-chat-panel > .ps-panel-header").getBoundingClientRect();
        const chat = document.querySelector(".ps-chat-panel").getBoundingClientRect();
        return {
            clientHeight: document.documentElement.clientHeight,
            innerHeight: window.innerHeight,
            headerTop: Math.round(header.top),
            chatBottom: Math.round(chat.bottom),
        };
    });
    expect(geometry.clientHeight).toBe(852);
    expect(geometry.innerHeight).toBe(611);
    expect(geometry.headerTop).toBeGreaterThanOrEqual(423);
    expect(geometry.chatBottom).toBeGreaterThanOrEqual(844);
    expect(geometry.chatBottom).toBeLessThanOrEqual(854);
});
