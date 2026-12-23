// A phone may drop and reload the portal's tab while a sent prompt waits for
// its turn. The server shows a prompt only when its turn starts, so the
// reloaded page must show it from the tab's own storage, and must not send it
// again.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const SID_A = "11111110-2222-3333-4444-555555555550";
const SID_B = "11111111-2222-3333-4444-555555555551";
const PROMPT = "sent just before the reload";
let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 2 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

/** Accepts sends, serves recorded events over HTTP, and pushes nothing. */
async function fakePortal(page, { profile = null } = {}) {
    const events = { [SID_A]: [], [SID_B]: [] };
    const sends = [];
    const sockets = [];
    const subscriptions = [];
    await page.routeWebSocket("**/api/v1/ws", (ws) => {
        sockets.push(ws);
        ws.onMessage((raw) => {
            const message = JSON.parse(raw);
            if (message.type === "subscribeSession") subscriptions.push(message.sessionId);
        });
    });
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const answer = (result) => route.fulfill({ json: { ok: true, result } });
        if (profile && url.pathname.endsWith("/me/profile/settings")) return answer({ profileSettings: request.postDataJSON().settings });
        if (profile && url.pathname.endsWith("/me/profile")) return answer({ isAdmin: false, profileSettings: profile });
        const send = /\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
        if (send) {
            sends.push({ sessionId: send[1], ...request.postDataJSON() });
            return answer({ queued: true });
        }
        const read = /\/management\/sessions\/([^/]+)\/events$/.exec(url.pathname);
        if (read && events[read[1]]) {
            const after = Number(url.searchParams.get("afterSeq") || 0);
            return answer(events[read[1]].filter((event) => event.seq > after));
        }
        return route.fallback();
    });
    return {
        sends,
        subscribed: (sessionId) => subscriptions.includes(sessionId),
        recordReceipt() {
            const { sessionId, prompt, options } = sends[0];
            events[sessionId].push({ sessionId, seq: 100, eventType: "user.message", createdAt: new Date().toISOString(),
                data: { content: prompt, clientMessageIds: options.clientMessageIds } });
        },
        dropSockets() { for (const ws of sockets.splice(0)) ws.close(); },
    };
}

const queuedLine = (page) => page.locator(".ps-panel-bottom-sticky", { hasText: "queued prompts" });
const keptPrompts = (page) => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("pilotswarm.sent-prompt:")).length);

async function sendFrom(page, portal, sessionId) {
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
    await expect.poll(() => portal.subscribed(sessionId)).toBe(true);
    await page.getByTestId("composer-input").fill(PROMPT);
    await page.getByTestId("composer-input").press("Enter");
    await expect(queuedLine(page)).toHaveCount(1);
    expect(await keptPrompts(page)).toBe(1);
}

test("a waiting prompt is on screen after a reload, is not sent again, and joins the chat with its receipt", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const portal = await fakePortal(page);
    await sendFrom(page, portal, SID_A);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect(queuedLine(page)).toHaveCount(1);
    await expect(queuedLine(page)).toContainText(PROMPT);
    portal.recordReceipt();
    portal.dropSockets();
    await expect(queuedLine(page)).toHaveCount(0);
    await expect(page.getByText(PROMPT)).toHaveCount(1);
    expect(portal.sends).toHaveLength(1);
    expect(await keptPrompts(page)).toBe(0);
});

test("a session open only in a MoA panel shows its waiting prompt after a reload", async ({ page }) => {
    const profile = { themeId: "terminal-green", moa: { version: 2, aspectRatio: 2, composerMode: "shared",
        tree: { id: "split", type: "split", direction: "row", ratio: 50,
            first: { id: "pa", type: "chat", sessionId: SID_A }, second: { id: "pb", type: "chat", sessionId: SID_B } } } };
    const portal = await fakePortal(page, { profile });
    await sendFrom(page, portal, SID_B);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);
    await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
    const panel = page.locator('[data-moa-panel="pb"]');
    await expect(panel).toContainText(PROMPT);
    expect(await keptPrompts(page)).toBe(1);
    expect(portal.sends).toHaveLength(1);
});
