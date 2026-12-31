// A phone's toolbar works while the sessions still load: a tap is not lost, and what it opened stays.
//
// Selector: npx playwright test test/e2e/phone-toolbar-while-loading.spec.mjs (from packages/app/web, after build).
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const now = Date.now();
const AGENT = { sessionId: "11111110-2222-3333-4444-555555555561", title: "Release triage agent", status: "idle", model: "test:test-model",
    createdAt: now - 60_000, updatedAt: now - 60_000 };
// It failed, so the Workflow button gets its dot when the sessions have come.
const WORKFLOW = { sessionId: "77777777-2222-3333-4444-555555555561", title: "Workflow: nightly-report", status: "failed", sessionKind: "workflow",
    parentSessionId: AGENT.sessionId, createdAt: now - 30_000, updatedAt: now - 20_000 };

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

/** Opens the agent's session on a phone. Its data waits for the returned `sendSessions`. */
async function openBeforeSessions(page) {
    let sendSessions;
    const mayAnswer = new Promise((resolve) => { sendSessions = resolve; });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/api/v1/**", async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const answer = (result) => route.fulfill({ json: { ok: true, result } });
        const one = [AGENT, WORKFLOW].find(({ sessionId }) => pathname.endsWith(`/sessions/${sessionId}`));
        if (one || pathname.endsWith("/sessions")) await mayAnswer;
        if (one) return answer({ ...one, events: [], messages: [] });
        if (pathname.endsWith("/sessions") && route.request().method() === "GET") return answer({ sessions: [AGENT, WORKFLOW], hasMore: false, nextCursor: null });
        if (pathname.includes("/events")) return answer([]);
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT.sessionId}`);
    return sendSessions;
}
const workflowButton = (page, name) => page.getByRole("button", { name, exact: true });

test("a tap counts when the button gets its dot between the press and the release", async ({ page }) => {
    const sendSessions = await openBeforeSessions(page);
    await workflowButton(page, "Workflow").hover();
    await page.mouse.down();
    sendSessions();
    await expect(workflowButton(page, "Workflow — needs attention")).toBeVisible();
    await page.mouse.up();
    await expect(workflowButton(page, "Hide the Workflow tab")).toBeVisible();
});

test("a pane opened before the first session stays open when the session comes", async ({ page }) => {
    const sendSessions = await openBeforeSessions(page);
    await workflowButton(page, "Workflow").click();
    await expect(workflowButton(page, "Hide the Workflow tab")).toBeVisible();
    sendSessions();
    // The session's own Workflow shows in the pane.
    await expect(page.locator(".ps-wf-tab").filter({ visible: true })).toContainText("nightly-report");
});
