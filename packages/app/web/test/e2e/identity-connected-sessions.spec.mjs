import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });
let stub, base;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); base = `http://127.0.0.1:${stub.port}`; });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "wait" }); });
test.afterAll(async () => { await new Promise(resolve => stub.server.close(resolve)); });

const first = "11111110-2222-3333-4444-555555555550";
const second = "99999999-2222-3333-4444-555555555555";
const rows = [
    { sessionId: first, sessionTitle: "Work items", resource: "work", resourceDisplayName: "Work API" },
    { sessionId: second, sessionTitle: "Other tree", resource: "other", resourceDisplayName: "Other API" },
].map(row => ({ ...row, lastApprovedAtUtc: "2026-12-01T10:00:00Z", accessTokenExpiresAtUtc: "2099-12-01T11:00:00Z" }));

async function fixture(page) {
    const state = { rows, held: [], hold: false, revokes: [], reads: 0 };
    await page.clock.install();
    await page.routeWebSocket("**/api/v1/ws", socket => { socket.onMessage(() => {}); });
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (url.origin !== base) return route.abort("blockedbyclient");
        const answer = result => route.fulfill({ json: { ok: true, result } });
        if (path === "/api/v1/bootstrap") return route.fulfill({ json: {
            ok: true, workflows: { schema: 1, enabled: true }, identitySessions: "available",
            auth: { principal: { provider: "dev", subject: "alice" }, authorization: { allowed: true, role: "user" } },
        } });
        if (path === "/api/v1/identities/bindable") return answer({ identities: [
            { id: "default", label: "Default", default: true }, { id: "personal", label: "Personal", default: false },
        ] });
        if (path === "/api/v1/identity-sessions/tokens") {
            state.reads++;
            const snapshot = structuredClone(state.rows);
            if (state.hold) {
                const gate = Promise.withResolvers();
                state.held.push(gate);
                await gate.promise;
            }
            return answer({ rows: snapshot });
        }
        if (path === `/api/v1/sessions/${first}/identity-token/revoke`) {
            state.revokes.push({ path, body: request.postDataJSON() });
            state.rows = state.rows.filter(row => row.sessionId !== first);
            return answer({ revoked: true, state: "revoking", sessionId: first, resource: null, audit: "recorded" });
        }
        if (path === "/api/v1/identity-sessions/tokens/revoke-status") return answer({ state: "revoked" });
        if (path === "/api/v1/identity-sessions/tokens/revoke-all") {
            state.revokes.push({ path, body: request.postDataJSON() });
            state.rows = [];
            return answer({ revoked: true, state: "revoking", sessionId: null, resource: null, audit: "recorded" });
        }
        return route.continue();
    });
    await page.goto(`${base}/?session=${first}`);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Connected sessions", exact: true }).click();
    const pane = page.getByRole("region", { name: "Connected sessions", exact: true });
    await expect(pane).toContainText("Work items");
    await expect(pane).toContainText("Other tree");
    return { state, pane };
}

for (const all of [false, true]) test(`late connected-session list cannot undo ${all ? "revoke all" : "one tree's revoke"}`, async ({ page }) => {
    const { state, pane } = await fixture(page);
    try {
        state.hold = true;
        await page.clock.fastForward(30_000);
        await expect.poll(() => state.held.length).toBeGreaterThan(0);
        page.once("dialog", dialog => dialog.accept());
        await pane.getByRole("button", { name: all ? "Revoke all" : "Revoke Work items", exact: true }).click();
        await expect.poll(() => state.revokes.length).toBe(1);
        await expect(pane).not.toContainText("Work items");
        await page.clock.fastForward(1_000);
        await expect(pane.getByRole("status")).toHaveText("Revoked");
        const responses = [];
        for (let index = 0; index < state.held.length; index++) responses.push(page.waitForResponse(response => {
            return new URL(response.url()).pathname === "/api/v1/identity-sessions/tokens";
        }));
        state.hold = false;
        for (const held of state.held) held.resolve();
        for (const response of await Promise.all(responses)) await response.finished();
        await page.clock.runFor(50);
        await expect(pane).not.toContainText("Work items");
        if (all) await expect(pane).toContainText("You have no connected sessions.");
        else await expect(pane).toContainText("Other tree");
        expect(state.revokes[0]).toEqual({
            path: all ? "/api/v1/identity-sessions/tokens/revoke-all" : `/api/v1/sessions/${first}/identity-token/revoke`,
            body: {},
        });
    } finally {
        state.hold = false;
        for (const held of state.held) held.resolve();
    }
});
