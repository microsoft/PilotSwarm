/**
 * Identity sessions — "Connected sessions" in Settings.
 *
 * The owner sees each session tree that holds their token: approval time,
 * token expiry and last use, shown in Eastern time. Revoke drops one tree,
 * Revoke all drops every tree. The view never holds a token.
 *
 * Run: node --test test/identity-connected-sessions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController, appReducer, createInitialState, createStore, selectAdminConsole, connectedSessionsView, CONNECTED_SESSIONS_TEXT } from "../src/index.js";

const ALICE = { provider: "entra", subject: "oid-alice", displayName: "Alice" };
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);
const ROW = {
    resource: "ado", sessionId: "11111111-2222-3333-4444-555555555555", sessionShortId: "11111111", sessionTitle: "Work items",
    resourceOrganization: null, approvedAtUtc: new Date(NOW - 600_000).toISOString(),
    accessTokenExpiresAtUtc: new Date(NOW + 3_000_000).toISOString(), accessTokenRemainingSeconds: 3000,
    lastUseAtUtc: new Date(NOW - 60_000).toISOString(), consentExpiresAtUtc: null, consentRemainingSeconds: null,
    revocationScope: "session-tree", envelope: "must-not-survive",
};

function makeController({ capability = "available", rows = [ROW] } = {}) {
    const calls = { list: 0, revoke: [], revokeAll: 0 };
    let current = rows.map((r) => ({ ...r }));
    const transport = {
        listSessions: async () => [],
        getSession: async () => null,
        subscribeSession: () => () => {},
        getSessionEvents: async () => [],
        getIdentitySessionsCapability: () => capability,
        listIdentityTokens: async () => { calls.list += 1; return { rows: current.map((r) => ({ ...r })) }; },
        revokeIdentityToken: async (sessionId, resource) => {
            calls.revoke.push({ sessionId, resource });
            current = current.filter((r) => r.sessionId !== sessionId);
            return { revoked: true, revokedRows: 1, sessionId, resource: null };
        },
        revokeAllIdentityTokens: async () => { calls.revokeAll += 1; current = []; return { revoked: true, revokedRows: 1 }; },
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, calls };
}

test("CS-01 the Settings tree offers Connected sessions only where Run as me is available", async () => {
    const on = makeController();
    await on.controller.openAdminConsole();
    assert.ok(selectAdminConsole(on.store.getState()).settingsTree.some((row) => row.id === "connected" && row.label === "Connected sessions"));
    const off = makeController({ capability: "unavailable" });
    await off.controller.openAdminConsole();
    assert.ok(!selectAdminConsole(off.store.getState()).settingsTree.some((row) => row.id === "connected"));
});

test("CS-02 opening the section lists the owner's rows; the state keeps no token material", async () => {
    const { controller, store, calls } = makeController();
    await controller.openAdminConsole();
    await controller.setAdminSection("connected");
    await controller.refreshConnectedSessions();
    assert.ok(calls.list >= 1);
    const state = store.getState().admin.connectedSessions;
    assert.equal(state.rows.length, 1);
    assert.equal(state.rows[0].sessionId, ROW.sessionId);
    assert.doesNotMatch(JSON.stringify(state), /envelope|must-not-survive/);
});

test("CS-03 the view shows Eastern times, remaining minutes, and the plain revoke note", () => {
    const [row] = connectedSessionsView([ROW], NOW);
    assert.equal(row.title, "Work items");
    assert.equal(row.shortId, "11111111");
    assert.equal(row.service, "Azure DevOps");
    assert.equal(row.approvedAt, "Dec 3, 11:50 AM EST");
    assert.equal(row.lastUsedAt, "Dec 3, 11:59 AM EST");
    assert.equal(row.expires, "Dec 3, 12:50 PM EST (in 50 min)");
    assert.equal(connectedSessionsView([{ ...ROW, lastUseAtUtc: null }], NOW)[0].lastUsedAt, "Not used yet");
    assert.equal(CONNECTED_SESSIONS_TEXT.title, "Connected sessions");
    assert.equal(CONNECTED_SESSIONS_TEXT.empty, "You have no connected sessions.");
    assert.match(CONNECTED_SESSIONS_TEXT.note, /does not remove app consent in Entra/);
});

test("CS-04 Revoke drops one session tree and removes its row; Revoke all empties the list", async () => {
    const two = [ROW, { ...ROW, sessionId: "99999999-0000-0000-0000-000000000000", sessionShortId: "99999999", sessionTitle: "Other" }];
    const { controller, store, calls } = makeController({ rows: two });
    await controller.openAdminConsole();
    await controller.refreshConnectedSessions();
    await controller.revokeConnectedSession(ROW.sessionId);
    assert.deepEqual(calls.revoke, [{ sessionId: ROW.sessionId, resource: undefined }]);
    assert.deepEqual(store.getState().admin.connectedSessions.rows.map((r) => r.sessionId), ["99999999-0000-0000-0000-000000000000"]);
    await controller.revokeAllConnectedSessions();
    assert.equal(calls.revokeAll, 1);
    assert.deepEqual(store.getState().admin.connectedSessions.rows, []);
});
