/**
 * Identity sessions — "Connected sessions" in Settings.
 *
 * The owner sees each session tree that holds their token: approval time,
 * token expiry and last use, shown in the viewer's own time zone. Revoke drops one tree,
 * Revoke all drops every tree. The view never holds a token.
 *
 * Run: node --test test/identity-connected-sessions.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController, appReducer, createInitialState, createStore, selectAdminConsole, connectedSessionsView, CONNECTED_SESSIONS_TEXT } from "../src/index.js";
import { formatLocalTime } from "../src/formatting.js";

const ALICE = { provider: "entra", subject: "oid-alice", displayName: "Alice" };
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);
const ROW = {
    resource: "example-api", sessionId: "11111111-2222-3333-4444-555555555555", sessionShortId: "11111111", sessionTitle: "Work items",
    resourceDisplayName: "Example API", lastApprovedAtUtc: new Date(NOW - 600_000).toISOString(),
    accessTokenExpiresAtUtc: new Date(NOW + 3_000_000).toISOString(), accessTokenRemainingSeconds: 3000,
    lastServedAtUtc: new Date(NOW - 60_000).toISOString(), consentExpiresAtUtc: null, consentRemainingSeconds: null,
    credentialBrowser: { displayName: "Acme Sign-in", revokeUrl: "https://example.invalid/account/security" },
    revocationScope: "session-tree", envelope: "must-not-survive",
};

const BOUND = [{ id: "id-base", label: "Base identity", default: true }, { id: "id-personal", label: "Personal sign-in", default: false }];

function makeController({ capability = "available", identities = BOUND, principal = ALICE, rows = [ROW], audit = "recorded", revokingPolls = 1 } = {}) {
    const calls = { list: 0, revoke: [], revokeAll: 0, status: 0 };
    let polls = 0;
    let current = rows.map((r) => ({ ...r }));
    const transport = {
        listSessions: async () => [],
        getSession: async () => null,
        subscribeSession: () => () => {},
        getSessionEvents: async () => [],
        getIdentitySessionsCapability: () => capability,
        listBindableIdentities: async () => ({ identities: identities.map((i) => ({ ...i })) }),
        listIdentityTokens: async () => { calls.list += 1; return { rows: current.map((r) => ({ ...r })) }; },
        revokeIdentityToken: async (sessionId, resource) => {
            calls.revoke.push({ sessionId, resource });
            current = current.filter((r) => r.sessionId !== sessionId);
            polls = 0;
            return { revoked: true, state: "revoking", sessionId, resource: null, audit };
        },
        revokeAllIdentityTokens: async () => { calls.revokeAll += 1; current = []; polls = 0; return { revoked: true, state: "revoking", sessionId: null, resource: null, audit }; },
        getIdentityTokenRevokeStatus: async () => { calls.status += 1; polls += 1; return { state: polls > revokingPolls ? "revoked" : "revoking" }; },
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    if (principal) store.dispatch({ type: "auth/context", principal, authorization: { role: "user" } });
    const controller = new PilotSwarmUiController({ store, transport });
    controller._connectedSessionsRevokePollMs = 0;
    return { controller, store, calls };
}

test("CS-01 the Settings tree offers Connected sessions only when the identity list has a non-default identity and someone is signed in", async () => {
    const on = makeController({ capability: "unavailable" });
    await on.controller.openAdminConsole();
    assert.ok(selectAdminConsole(on.store.getState()).settingsTree.some((row) => row.id === "connected" && row.label === "Connected sessions"),
        "the identity list decides, not the old capability signal");
    for (const opts of [{ identities: [BOUND[0]] }, { principal: null }]) {
        const off = makeController(opts);
        await off.controller.openAdminConsole();
        assert.ok(!selectAdminConsole(off.store.getState()).settingsTree.some((row) => row.id === "connected"), JSON.stringify(opts));
    }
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

test("CS-03 the view shows times in the viewer's time zone, remaining minutes, and the plain revoke note", () => {
    const [row] = connectedSessionsView([ROW], NOW, { timeZone: "UTC" });
    assert.equal(row.title, "Work items");
    assert.equal(row.shortId, "11111111");
    assert.equal(row.service, "Example API", "the resource's display name");
    assert.equal(connectedSessionsView([{ ...ROW, resourceDisplayName: null }], NOW)[0].service, "example-api", "else the resource key");
    assert.equal(row.lastApprovedAt, "2026-12-03 16:50:00 UTC");
    assert.equal(row.lastServedAt, "2026-12-03 16:59:00 UTC");
    assert.equal(row.expires, "2026-12-03 17:50:00 UTC (in 50 min)");
    assert.equal(connectedSessionsView([ROW], NOW, { timeZone: "Asia/Tokyo" })[0].lastApprovedAt, "2026-12-04 01:50:00 GMT+9");
    assert.equal(connectedSessionsView([ROW], NOW)[0].lastApprovedAt, formatLocalTime(ROW.lastApprovedAtUtc), "by default, the viewer's own zone");
    assert.equal(row.credentialProviderDisplayName, "Acme Sign-in");
    assert.equal(row.credentialProviderRevokeUrl, "https://example.invalid/account/security");
    assert.equal(connectedSessionsView([{ ...ROW, lastServedAtUtc: null }], NOW)[0].lastServedAt, "Not used yet");
    assert.equal(CONNECTED_SESSIONS_TEXT.title, "Connected sessions");
    assert.equal(CONNECTED_SESSIONS_TEXT.empty, "You have no connected sessions.");
    assert.match(CONNECTED_SESSIONS_TEXT.note, /credential provider|provider/i);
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

test("CS-05 revoke shows Revoking… until the server's sweep finishes, then Revoked; nothing promises to recall a sent token", async () => {
    const seen = [];
    const { controller, store, calls } = makeController({ revokingPolls: 2 });
    store.subscribe?.(() => { const s = store.getState().admin.connectedSessions?.revoke?.state; if (s && seen.at(-1) !== s) seen.push(s); });
    await controller.openAdminConsole();
    await controller.refreshConnectedSessions();
    await controller.revokeAllConnectedSessions();
    const state = store.getState().admin.connectedSessions;
    assert.equal(state.revoke.state, "revoked");
    assert.ok(calls.status >= 3);
    if (store.subscribe) assert.deepEqual(seen, ["revoking", "revoked"]);
    assert.equal(CONNECTED_SESSIONS_TEXT.revoking, "Revoking…");
    assert.equal(CONNECTED_SESSIONS_TEXT.revoked, "Revoked");
    const all = JSON.stringify(CONNECTED_SESSIONS_TEXT);
    assert.doesNotMatch(all, /\brecall(s|ed)? (the|your|any) token|pulls? back/i);
    assert.doesNotMatch(CONNECTED_SESSIONS_TEXT.note, /Microsoft|Entra/);
});

test("CS-06 a failed audit write is shown to the owner; no audit id is shown as proof", async () => {
    const { controller, store } = makeController({ audit: "failed" });
    await controller.openAdminConsole();
    await controller.refreshConnectedSessions();
    await controller.revokeConnectedSession(ROW.sessionId);
    const state = store.getState().admin.connectedSessions;
    assert.equal(state.revoke.auditFailed, true);
    assert.match(CONNECTED_SESSIONS_TEXT.auditFailed, /audit record could not be written/i);
    assert.doesNotMatch(JSON.stringify(state), /auditEventId/);
});

test("CS-07 the view links an emergency help page; the page lists the Entra steps and the limit", async () => {
    const { readFile } = await import("node:fs/promises");
    assert.equal(CONNECTED_SESSIONS_TEXT.emergencyHelp, "Emergency? Open provider account controls");
    const page = await readFile(new URL("../../../../../docs/identity-sessions-emergency-revocation.md", import.meta.url), "utf8");
    assert.match(page, /Sign out everywhere/);
    assert.match(page, /https:\/\/myaccount\.microsoft\.com/);
    assert.match(page, /Connect-MgGraph -Scopes User\.RevokeSessions\.All/);
    assert.match(page, /Revoke-MgUserSignInSession -UserId me/);
    assert.match(page, /https:\/\/myapps\.microsoft\.com/);
    assert.match(page, /until (they|it) expires?/);
    assert.match(page, /Continuous Access Evaluation/);
    assert.match(page, /Entra admin/);
});
