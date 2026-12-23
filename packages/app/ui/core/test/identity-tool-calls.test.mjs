/**
 * Run-as-me — the "As you" Inspector tab (M5-02).
 *
 * In a Run as me session the owner sees each call made as them in that session's tree: when it started and
 * ended, the tool, the target host, the resource, the outcome and the Workflow step. The view keeps only those
 * fields, whatever the server row carries. The tab is offered only for an identity session, and only when the
 * transport can read the calls.
 *
 * Run: node --test test/identity-tool-calls.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    PilotSwarmUiController, appReducer, createInitialState, createStore, INSPECTOR_TABS,
    IDENTITY_TOOL_CALLS_TAB, IDENTITY_TOOL_CALLS_TAB_LABEL, identityToolCallsTabVisible, inspectorTabsForSession, pickIdentityToolCallRow,
} from "../src/index.js";
import { IDENTITY_TOOL_CALLS_TEXT, identityToolCallsView } from "../src/identity-tool-calls.js";
import { formatLocalTime } from "../src/formatting.js";

const ALICE = { provider: "entra", subject: "oid-alice", displayName: "Alice" };
const PICKED_KEYS = ["endedAt", "host", "outcome", "resource", "startedAt", "step", "tool"];
const VIEW_KEYS = ["ended", "host", "outcome", "resource", "started", "step", "tool"];
const ROW = {
    startedAt: "2026-12-03T17:00:00.000Z", endedAt: "2026-12-03T17:00:02.000Z", tool: "example_rest", host: "api.example.test",
    resource: "example-api", outcome: "ok", step: 3,
    // Never kept, even if a server sent them.
    callId: "call-canary", owner: { provider: "entra", subject: "oid-canary" }, baseUrl: "https://api.example.test/canary-path?q=canary",
    sessionId: "session-canary", runId: "run-canary", token: "token-canary",
};

function makeController({ withList = true, rows = [ROW], fails = null } = {}) {
    const asked = [];
    const transport = {
        listSessions: async () => [],
        getSession: async () => null,
        subscribeSession: () => () => {},
        getSessionEvents: async () => [],
        ...(withList ? {
            listIdentityToolCalls: async (sessionId) => {
                asked.push(sessionId);
                if (fails) throw fails;
                return { calls: rows.map((r) => ({ ...r })) };
            },
        } : {}),
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    store.dispatch({ type: "sessions/loaded", sessions: [
        { sessionId: "ida", title: "Mine", status: "idle", owner: ALICE, identityMode: "user" },
        { sessionId: "m1", title: "Managed", status: "idle", owner: ALICE, identityMode: "default" },
    ] });
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, transport, asked };
}

test("AY-01 a stored row keeps only the times, tool, host, resource, outcome and step", () => {
    const picked = pickIdentityToolCallRow(ROW);
    assert.deepEqual(Object.keys(picked).sort(), PICKED_KEYS);
    assert.deepEqual(picked, {
        startedAt: ROW.startedAt, endedAt: ROW.endedAt, tool: "example_rest", host: "api.example.test",
        resource: "example-api", outcome: "ok", step: 3,
    });
    assert.ok(!JSON.stringify(picked).includes("canary"));
    assert.deepEqual(Object.keys(pickIdentityToolCallRow(null)).sort(), PICKED_KEYS);
});

test("AY-02 the view shows display fields only: times, tool, host, resource, outcome and step", () => {
    const [row] = identityToolCallsView([ROW]);
    assert.deepEqual(Object.keys(row).sort(), VIEW_KEYS);
    assert.equal(row.tool, "example_rest");
    assert.equal(row.host, "api.example.test");
    assert.equal(row.resource, "example-api");
    assert.equal(row.outcome, "ok");
    assert.equal(row.step, "3");
    assert.ok(row.started && row.started !== ROW.startedAt, "a display time");
    assert.ok(row.ended);
    assert.ok(!JSON.stringify(row).includes("canary"));
    // Times are shown in the viewer's own time zone, never a fixed one.
    assert.equal(row.started, formatLocalTime(ROW.startedAt));
    const [utc] = identityToolCallsView([ROW], { timeZone: "UTC" });
    assert.equal(utc.started, "2026-12-03 17:00:00 UTC");
    assert.equal(utc.ended, "2026-12-03 17:00:02 UTC");
    assert.equal(identityToolCallsView([ROW], { timeZone: "Asia/Tokyo" })[0].started, "2026-12-04 02:00:00 GMT+9");
    // A call still running, a call with no host and a chat call (no step).
    const [running] = identityToolCallsView([{ ...ROW, endedAt: null, host: null, step: null, outcome: "attempt" }]);
    assert.deepEqual(Object.keys(running).sort(), VIEW_KEYS);
    assert.equal(running.ended, IDENTITY_TOOL_CALLS_TEXT.running);
    assert.equal(running.host, IDENTITY_TOOL_CALLS_TEXT.noHost);
    assert.equal(running.step, "");
    assert.deepEqual(identityToolCallsView(null), []);
    assert.deepEqual(identityToolCallsView("x"), []);
});

test("AY-03 the pane's text", () => {
    assert.equal(IDENTITY_TOOL_CALLS_TAB_LABEL, "Your sign-in");
    assert.equal(IDENTITY_TOOL_CALLS_TEXT.empty,
        "No calls made with your sign-in in this session yet. If this deployment does not record them (PILOTSWARM_IDENTITY_TOOL_AUDIT off), this list stays empty.");
    assert.ok(!INSPECTOR_TABS.includes(IDENTITY_TOOL_CALLS_TAB), "not a tab of every session");
});

test("AY-04 the tab is offered only for a Run as me session, and only when the transport reads the calls", () => {
    const transport = { listIdentityToolCalls: async () => ({ calls: [] }) };
    assert.equal(identityToolCallsTabVisible({ identityMode: "user" }, transport), true);
    for (const session of [{ identityMode: "default" }, { identityMode: null }, { identityMode: "USER" }, {}, null, undefined, { identityMode: "user", isGroup: true }]) {
        assert.equal(identityToolCallsTabVisible(session, transport), false, JSON.stringify(session));
    }
    for (const t of [{}, null, undefined, { listIdentityToolCalls: "yes" }]) {
        assert.equal(identityToolCallsTabVisible({ identityMode: "user" }, t), false);
    }
    assert.deepEqual(inspectorTabsForSession(INSPECTOR_TABS, { identityMode: "user" }, transport), [...INSPECTOR_TABS, IDENTITY_TOOL_CALLS_TAB]);
    assert.deepEqual(inspectorTabsForSession(INSPECTOR_TABS, { identityMode: "default" }, transport), [...INSPECTOR_TABS]);
    assert.deepEqual(inspectorTabsForSession(INSPECTOR_TABS, { identityMode: "user" }, {}), [...INSPECTOR_TABS]);
});

test("AY-05 the controller loads the active identity session's calls into state, display fields only", async () => {
    const { controller, store, asked } = makeController();
    store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    await controller.selectInspectorTab(IDENTITY_TOOL_CALLS_TAB);
    assert.equal(store.getState().ui.inspectorTab, IDENTITY_TOOL_CALLS_TAB);
    assert.deepEqual(asked, ["ida"]);
    const slice = store.getState().identityToolCalls.bySessionId.ida;
    assert.equal(slice.loading, false);
    assert.equal(slice.error, null);
    assert.deepEqual(slice.rows.map((r) => Object.keys(r).sort()), [PICKED_KEYS]);
    assert.ok(!JSON.stringify(store.getState().identityToolCalls).includes("canary"));
    await controller.refreshIdentityToolCalls("ida");
    assert.deepEqual(asked, ["ida", "ida"]);
});

test("AY-06 a managed session neither offers the tab nor reads the calls; a failure shows plain text", async () => {
    const { controller, store, asked } = makeController();
    store.dispatch({ type: "sessions/selected", sessionId: "m1" });
    const before = store.getState().ui.inspectorTab;
    await controller.selectInspectorTab(IDENTITY_TOOL_CALLS_TAB);
    assert.equal(store.getState().ui.inspectorTab, before);
    await controller.refreshIdentityToolCalls("m1");
    assert.deepEqual(asked, []);

    const none = makeController({ withList: false });
    none.store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    await none.controller.selectInspectorTab(IDENTITY_TOOL_CALLS_TAB);
    assert.notEqual(none.store.getState().ui.inspectorTab, IDENTITY_TOOL_CALLS_TAB);

    const failing = makeController({ fails: Object.assign(new Error("db-canary.internal refused"), { code: "INTERNAL_ERROR" }) });
    failing.store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    await failing.controller.refreshIdentityToolCalls("ida");
    const slice = failing.store.getState().identityToolCalls.bySessionId.ida;
    assert.equal(slice.loading, false);
    assert.equal(slice.error, IDENTITY_TOOL_CALLS_TEXT.loadFailed);
    assert.ok(!JSON.stringify(failing.store.getState().identityToolCalls).includes("canary"));
});
