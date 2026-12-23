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

/**
 * Accepts sends, serves recorded events over HTTP, and pushes nothing. After
 * `holdPanelReads`, session B's reads of new events wait, except the one that
 * follows a read of its receipt: only the main controller does that here.
 */
async function fakePortal(page, { profile = null } = {}) {
    const events = { [SID_A]: [], [SID_B]: [] };
    const sends = [];
    const sockets = [];
    const subscriptions = [];
    const waiting = [];
    let holding = false, answerNext = false;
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
        const receipts = /\/management\/sessions\/([^/]+)\/events-before$/.exec(url.pathname);
        if (receipts && events[receipts[1]]) {
            const types = JSON.parse(url.searchParams.get("eventTypes") || "null");
            const rows = events[receipts[1]].filter((event) => !types || types.includes(event.eventType));
            if (receipts[1] === SID_B && rows.length > 0) answerNext = true;
            return answer(rows);
        }
        const read = /\/management\/sessions\/([^/]+)\/events$/.exec(url.pathname);
        if (read && events[read[1]]) {
            const after = Number(url.searchParams.get("afterSeq") || 0);
            if (holding && read[1] === SID_B && !answerNext) await new Promise((resolve) => { waiting.push(resolve); });
            if (read[1] === SID_B) answerNext = false;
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
        holdPanelReads() { holding = true; },
        releasePanelReads() { holding = false; for (const resolve of waiting.splice(0)) resolve(); },
        dropSockets() { for (const ws of sockets.splice(0)) ws.close(); },
    };
}

const queuedLine = (page) => page.locator(".ps-panel-bottom-sticky", { hasText: "queued prompts" });
const keptPhases = (page) => page.evaluate(() => Object.keys(sessionStorage)
    .filter((key) => key.startsWith("pilotswarm.sent-prompt:")).map((key) => JSON.parse(sessionStorage.getItem(key)).phase));
const keptPrompts = async (page) => (await keptPhases(page)).length;

async function sendFrom(page, portal, sessionId) {
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
    await expect.poll(() => portal.subscribed(sessionId)).toBe(true);
    await page.getByTestId("composer-input").fill(PROMPT);
    await page.getByTestId("composer-input").press("Enter");
    await expect(queuedLine(page)).toHaveCount(1);
    // Leave only after the send was answered: a send without an answer may go out again.
    await expect.poll(() => keptPhases(page)).toEqual(["queued"]);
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

test("a session open only in a MoA panel shows its waiting prompt after a reload, until the panel's transcript has it", async ({ page }) => {
    const profile = { themeId: "terminal-green", moa: { version: 2, aspectRatio: 2, composerMode: "shared",
        tree: { id: "split", type: "split", direction: "row", ratio: 50,
            first: { id: "pa", type: "chat", sessionId: SID_A }, second: { id: "pb", type: "chat", sessionId: SID_B } } } };
    const portal = await fakePortal(page, { profile });
    await sendFrom(page, portal, SID_B);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);
    await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
    const panel = page.locator('[data-moa-panel="pb"]');
    const status = panel.locator('[aria-label="Session status"]');
    await expect(panel).toContainText(PROMPT);
    await expect(status).toContainText("queued");
    expect(await keptPrompts(page)).toBe(1);

    // The main controller reads the receipt first, 10 s after the reload. The
    // panel keeps the prompt until its own transcript has it.
    portal.holdPanelReads();
    portal.recordReceipt();
    await expect.poll(() => keptPrompts(page), { timeout: 15_000 }).toBe(0);
    await expect(panel).toContainText(PROMPT);
    await expect(status).toContainText("queued");
    portal.releasePanelReads();
    await expect(status).not.toContainText("queued");
    await expect(panel.getByText(PROMPT)).toHaveCount(1);
    expect(portal.sends).toHaveLength(1);
});
