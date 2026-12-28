// A pane that the person opens while the sessions still load stays open when they come (desktop).
//
// Selector: npx playwright test test/e2e/desktop-pane-while-loading.spec.mjs (from packages/app/web, after build).
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const now = Date.now();
const AGENT = { sessionId: "11111110-2222-3333-4444-555555555562", title: "Release triage agent", status: "idle", model: "test:test-model",
    createdAt: now - 60_000, updatedAt: now - 60_000 };

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

test("a pane opened before the first session stays open when the session comes", async ({ page }) => {
    let sendSessions;
    const mayAnswer = new Promise((resolve) => { sendSessions = resolve; });
    await page.route("**/api/v1/**", async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const answer = (result) => route.fulfill({ json: { ok: true, result } });
        const isList = pathname.endsWith("/sessions") && route.request().method() === "GET";
        const isOne = pathname.endsWith(`/sessions/${AGENT.sessionId}`);
        if (isList || isOne) await mayAnswer;
        if (isOne) return answer({ ...AGENT, events: [], messages: [] });
        if (isList) return answer({ sessions: [AGENT], hasMore: false, nextCursor: null });
        if (pathname.includes("/events")) return answer([]);
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${AGENT.sessionId}`);
    await page.getByRole("button", { name: "Show canvas" }).click();
    await expect(page.locator(".ps-side-pane-tab").first()).toBeVisible();
    sendSessions();
    await expect(page.getByRole("button", { name: /Release triage agent/ }).first()).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator(".ps-side-pane-tab").first()).toBeVisible();
});
