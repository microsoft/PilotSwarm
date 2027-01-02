// While the network is down, a waiting prompt is tried again after 1 s, 2 s,
// 4 s, ... and not about 100 times a second (issue #645). When the browser is
// online again the prompt goes out at once, and the server gets it once.
// The browser's own offline switch is used, so no route may answer a send there.
// A prompt that the server refuses for good is tried once and says why.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const SID_A = "11111110-2222-3333-4444-555555555550";
const SID_B = "11111111-2222-3333-4444-555555555551";
const isSend = (url) => /\/sessions\/[^/]+\/messages$/.test(new URL(url, "http://stub").pathname);
const PROFILE = { themeId: "terminal-green", moa: { version: 2, aspectRatio: 2, composerMode: "per-chat",
    tree: { id: "split", type: "split", direction: "row", ratio: 50,
        first: { id: "pa", type: "chat", sessionId: SID_A }, second: { id: "pb", type: "chat", sessionId: SID_B } } } };

let stub;
const received = [];
test.beforeAll(async () => {
    stub = await startStubServer(0, { sessionCount: 2 });
    stub.server.on("request", (request) => { if (request.method === "POST" && isSend(request.url)) received.push(request.url); });
});
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

for (const place of ["the main chat", "a Master of Agents pane"]) {
    test(`offline, a prompt in ${place} is tried a few times; online again, it arrives once`, async ({ page, context }) => {
        received.length = 0;
        const tries = [];
        page.on("request", (request) => { if (isSend(request.url())) tries.push(Date.now()); });
        await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: PROFILE } } }));
        await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
        let view = page;
        if (place !== "the main chat") {
            await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
            view = page.locator('[data-moa-panel="pb"]');
            await view.click();
        }
        const composer = view.getByTestId("composer-input");
        await expect(composer).toBeVisible();
        // The session is loaded before the network goes away.
        await page.waitForLoadState("networkidle");

        await context.setOffline(true);
        await composer.fill("check the build");
        await composer.press("Enter");
        await expect.poll(() => tries.length).toBeGreaterThan(0);
        // Tries at 0, 1, 3 and 7 s; the next one is due at 15 s.
        await page.waitForTimeout(8_500);
        expect(tries.length).toBeGreaterThanOrEqual(3);
        expect(tries.length).toBeLessThanOrEqual(4);
        expect(received).toEqual([]);

        await context.setOffline(false);
        await expect.poll(() => received.length, { timeout: 2_000 }).toBe(1);
        await page.waitForTimeout(1_500);
        expect(received).toHaveLength(1);
        expect(received[0]).toContain(place === "the main chat" ? SID_A : SID_B);
    });
}

test("a prompt that the server refuses for good is tried once, shows the reason, and blocks no other prompt", async ({ page }) => {
    const reason = "Session 11111110 is a terminal orchestration instance (Completed) and cannot accept new messages.";
    const sends = [];
    await page.route("**/sessions/*/messages", (route) => {
        const { prompt } = route.request().postDataJSON();
        sends.push(prompt);
        return prompt === "refused"
            ? route.fulfill({ status: 409, json: { ok: false, error: { code: "INTERNAL_ERROR", message: reason } } })
            : route.fulfill({ json: { ok: true, result: { queued: true } } });
    });
    const composer = page.getByTestId("composer-input");
    const send = async (text) => { await composer.fill(text); await composer.press("Enter"); };
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect(composer).toBeVisible();
    await page.waitForLoadState("networkidle");

    await send("refused");
    await expect(page.getByTestId("queued-notice")).toHaveText(reason);
    // The prompt is still there after the 6 seconds of a rejected one.
    await page.waitForTimeout(6_500);
    const bubble = page.getByTestId("queued-item");
    await expect(bubble).toHaveCount(1);
    await expect(bubble).toContainText("refused");
    await expect(bubble).toContainText("Not delivered");
    await send("next");
    await expect.poll(() => sends).toEqual(["refused", "next"]);
    await page.getByTestId("dismiss-undelivered").click();
    await expect(page.getByTestId("queued-notice")).toHaveCount(0);

    await send("refused");
    await expect(page.getByTestId("queued-notice")).toHaveText(reason);
    await page.reload();
    await expect(composer).toBeVisible();
    await page.waitForTimeout(2_000);
    expect(sends).toEqual(["refused", "next", "refused"]);
});

// The bubble of a refused prompt stands at the end of the transcript. It has to be readable, and its button usable.
for (const place of ["on a phone", "in a Master of Agents pane"]) {
    test(`${place}, a refused prompt shows the server's reason in its bubble, and Dismiss removes it`, async ({ page }) => {
        const reason = "This session was detached from its sandbox and cannot run commands or return to Worker.";
        const sends = [];
        await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: PROFILE } } }));
        await page.route("**/sessions/*/messages", (route) => {
            sends.push(route.request().postDataJSON().prompt);
            return route.fulfill({ status: 409, json: { ok: false, error: { code: "SANDBOX_DETACHED", message: reason, retryable: false } } });
        });
        if (place === "on a phone") await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
        let view = page;
        if (place !== "on a phone") {
            await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
            view = page.locator('[data-moa-panel="pb"]');
            await view.click();
        }
        const composer = view.getByTestId("composer-input");
        await expect(composer).toBeVisible();
        await page.waitForLoadState("networkidle");
        await composer.fill("check the build");
        await composer.press("Enter");
        const bubble = view.getByTestId("queued-item");
        await expect(bubble.getByTestId("queued-notice")).toHaveText(reason);
        await expect(bubble).toContainText("check the build");
        await expect(bubble).toContainText("Not delivered");
        await expect(bubble.getByTestId("queued-notice")).toBeInViewport({ ratio: 1 });
        await expect(bubble.getByTestId("dismiss-undelivered")).toBeInViewport({ ratio: 1 });
        // Longer than a notice at the top of a phone stays.
        await page.waitForTimeout(4_000);
        await expect(bubble.getByTestId("queued-notice")).toHaveText(reason);
        await bubble.getByTestId("dismiss-undelivered").click();
        await expect(bubble).toHaveCount(0);
        expect(sends).toEqual(["check the build"]);
    });
}

test("a prompt that waits goes on with its tries after the user leaves Master of Agents", async ({ page }) => {
    const sends = [];
    let down = true;
    await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: PROFILE } } }));
    await page.route("**/sessions/*/messages", (route) => {
        sends.push(route.request().postDataJSON().options.clientMessageIds);
        return down ? route.abort("failed") : route.fulfill({ json: { ok: true, result: { queued: true } } });
    });
    // The main chat shows another session than the pane.
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
    const pane = page.locator('[data-moa-panel="pb"]');
    await pane.click();
    await expect(pane.getByTestId("composer-input")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await pane.getByTestId("composer-input").fill("check the build");
    await pane.getByTestId("composer-input").press("Enter");
    await expect.poll(() => sends.length).toBe(1);
    await page.getByRole("button", { name: "Sessions — session list, chat and panels", exact: true }).click();
    await expect(pane).toBeHidden();
    // Tries at 0, 1 and 3 s.
    await expect.poll(() => sends.length, { timeout: 5_000 }).toBe(3);
    down = false;
    await expect.poll(() => sends.length, { timeout: 6_000 }).toBe(4);
    await page.waitForTimeout(2_000);
    expect(sends).toEqual(Array(4).fill(sends[0]));
});

// The reload of a hidden pane fails while one prompt is under way. An image of
// the next prompt still uploads when the pane is hidden again.
for (const again of [false, true]) {
    test(`a prompt whose image ends its upload in a hidden pane that could not load is tried again${again ? ", also after a second Enter" : ""}`, async ({ page }) => {
        const chat = (id, sessionId) => ({ id, type: "chat", sessionId });
        const profile = { themeId: "terminal-green", moa: { version: 3, composerMode: "shared", activeDashboardId: "alpha", dashboards: [
            { id: "alpha", name: "Alpha", focusedPanelId: "pb", tree: { id: "split", type: "split", direction: "row", ratio: 50, first: chat("pa", SID_A), second: chat("pb", SID_B) } },
            { id: "beta", name: "Beta", tree: chat("pc", SID_B) },
        ] } };
        const sends = [];
        const gate = () => { let open; const passed = new Promise((resolve) => { open = resolve; }); return { open, passed }; };
        const load = gate(), first = gate(), upload = gate();
        let reloads = 0, uploads = 0, hold = false;
        await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: profile } } }));
        await page.route(`**/api/v1/sessions/${SID_A}`, async (route) => {
            if (!hold) return route.fallback();
            reloads += 1;
            await load.passed;
            return route.fulfill({ status: 503, json: { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "try later" } } });
        });
        await page.route(`**/api/v1/sessions/${SID_A}/artifacts/**`, async (route) => {
            if (route.request().method() !== "PUT") return route.fallback();
            uploads += 1;
            await upload.passed;
            return route.fulfill({ json: { ok: true, result: { filename: "a.png" } } });
        });
        await page.route("**/sessions/*/messages", async (route) => {
            const { prompt, options } = route.request().postDataJSON();
            sends.push([prompt, options.clientMessageIds]);
            if (prompt === "first") await first.passed;
            else if (sends.length === 2) return route.abort("failed");
            return route.fulfill({ json: { ok: true, result: { queued: true } } });
        });
        const open = (dashboard) => page.getByRole("tab", { name: dashboard, exact: true }).click();
        const composer = page.locator(".ps-moa-composer-strip textarea");
        try {
            await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_B}`);
            await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
            await expect(composer).toBeVisible();
            await page.waitForLoadState("networkidle");
            await open("Beta");
            hold = true;
            await open("Alpha");
            await expect.poll(() => reloads).toBeGreaterThan(0);
            await page.locator('[data-dashboard-view-id="alpha"] [data-moa-panel="pa"]').click();
            await composer.fill("first");
            await composer.press("Enter");
            await expect.poll(() => sends.length).toBe(1);
            load.open();
            await page.waitForTimeout(500);
            await composer.fill("with an image");
            await composer.evaluate((el) => {
                const clipboardData = new DataTransfer();
                clipboardData.items.add(new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
                el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
            });
            await expect(page.locator(".ps-moa-composer-strip .ps-prompt-attachments img")).toBeVisible();
            await composer.press("Enter");
            await expect.poll(() => uploads).toBe(1);
            if (again) await composer.press("Enter");
            await open("Beta");
            first.open();
            await page.waitForTimeout(500);
            upload.open();
            await expect.poll(() => sends.length).toBe(3);
            expect(sends.map(([prompt]) => prompt)).toEqual(["first", "with an image", "with an image"]);
            expect(sends[2]).toEqual(sends[1]);
            expect(uploads).toBe(1);
        } finally { for (const g of [load, first, upload]) g.open(); }
    });
}

// Master of Agents keeps a pane of a hidden dashboard. When the user comes back,
// the pane takes prompts at once, while it loads again.
for (const [name, { whileSending = false, image = false, sameText = false, refused = false } = {}] of [
    ["left twice while its send is under way", { whileSending: true }],
    ["left before it has loaded again"],
    ["left before it has loaded again (the next try is refused for good)", { refused: true }],
    ["loaded again after a failed send"],
    ["loaded again with an older message of the same text", { sameText: true }],
    ["closed while an image of the prompt uploads", { image: true }],
]) {
    test(`a prompt of a pane that is ${name} is tried again`, async ({ page }) => {
        const chat = (id, sessionId) => ({ id, type: "chat", sessionId });
        const profile = { themeId: "terminal-green", moa: { version: 3, composerMode: "shared", activeDashboardId: "alpha", dashboards: [
            { id: "alpha", name: "Alpha", focusedPanelId: "pb", tree: { id: "split", type: "split", direction: "row", ratio: 50, first: chat("pa", SID_A), second: chat("pb", SID_B) } },
            { id: "beta", name: "Beta", tree: chat("pc", refused ? SID_A : SID_B) },
        ] } };
        const sends = [];
        let failSend, reloads = 0, holdReload = false, releaseReload;
        const reloadHeld = new Promise((resolve) => { releaseReload = resolve; });
        await page.route("**/me/profile", (route) => route.fulfill({ json: { ok: true, result: { isAdmin: false, profileSettings: profile } } }));
        await page.route(`**/api/v1/sessions/${SID_A}`, async (route) => {
            if (holdReload) { reloads += 1; await reloadHeld; }
            return route.fallback();
        });
        const event = (seq, eventType, content) => ({ sessionId: SID_A, seq, eventType, createdAt: new Date().toISOString(), data: { content } });
        if (sameText) await page.route(`**/api/v1/management/sessions/${SID_A}/events?*`, async (route) => {
            if (!holdReload) return route.fulfill({ json: { ok: true, result: [event(1, "assistant.message", "hello")] } });
            await reloadHeld;
            // Another client sent it, without message ids, while the pane was hidden.
            return route.fulfill({ json: { ok: true, result: [event(2, "user.message", "check the build")] } });
        });
        await page.route("**/sessions/*/messages", async (route) => {
            sends.push(route.request().postDataJSON().options.clientMessageIds);
            if (sends.length > 1 && refused) return route.fulfill({ status: 413, json: { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "Too large" } } });
            if (sends.length > 1) return route.fulfill({ json: { ok: true, result: { queued: true } } });
            if (whileSending) await new Promise((resolve) => { failSend = resolve; });
            return route.abort("failed");
        });
        const open = (dashboard) => page.getByRole("tab", { name: dashboard, exact: true }).click();
        const focus = (panel) => page.locator(`[data-dashboard-view-id="alpha"] [data-moa-panel="${panel}"]`).click();
        const composer = page.locator(".ps-moa-composer-strip textarea");
        let endUpload;
        await page.route(`**/api/v1/sessions/${SID_A}/artifacts/**`, async (route) => {
            if (route.request().method() !== "PUT") return route.fallback();
            await new Promise((resolve) => { endUpload = resolve; });
            return route.fulfill({ json: { ok: true, result: { filename: "a.png" } } });
        });
        const send = async () => {
            await focus("pa");
            await composer.fill("check the build");
            if (image) {
                await composer.evaluate((el) => {
                    const clipboardData = new DataTransfer();
                    clipboardData.items.add(new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
                    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
                });
                await expect(page.locator(".ps-moa-composer-strip .ps-prompt-attachments img")).toBeVisible();
            }
            await composer.press("Enter");
            if (image) return expect.poll(() => typeof endUpload).toBe("function");
            await expect.poll(() => sends.length).toBe(1);
            // Another pane has the focus, so this one does not take the prompt back.
            await focus("pb");
        };
        const comeBack = async () => {
            await open("Beta");
            holdReload = true;
            await open("Alpha");
            await expect.poll(() => reloads).toBeGreaterThan(0);
        };
        try {
            await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_B}`);
            await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
            await expect(composer).toBeVisible();
            await page.waitForLoadState("networkidle");
            if (whileSending) { await send(); await comeBack(); await focus("pb"); await open("Beta"); failSend(); }
            else {
                await comeBack();
                await send();
                if (image) {
                    await page.getByRole("button", { name: "Clear MoA layout", exact: true }).click();
                    await page.getByRole("button", { name: "Confirm clear layout", exact: true }).click();
                    await expect(page.locator('[data-moa-panel="pa"]')).toHaveCount(0);
                    endUpload();
                } else if (name.startsWith("left")) await open("Beta");
                else releaseReload();
            }
            await expect.poll(() => sends.length).toBe(2);
            expect(sends[1]).toEqual(sends[0]);
            if (!refused) return;
            // The hidden pane ends its load now. Its old copy of the prompt must not come back.
            await page.waitForTimeout(300);
            releaseReload();
            await page.waitForTimeout(2_000);
            expect(sends).toHaveLength(2);
            await expect(page.getByTestId("queued-notice").filter({ visible: true }).first()).toHaveText("Too large");
        } finally { releaseReload(); }
    });
}
