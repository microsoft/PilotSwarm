/**
 * "Run as me (beta)" in the new-session flow.
 *
 * The agent picker carries a checkbox that resets off on every open, is enabled
 * only when the deployment reports the capability and an owner is signed in,
 * and makes a Generic create send identityMode:"user". Identity sessions wear a
 * "Run as me" badge, refuse sharing locally, and identity refusal codes reach
 * the status line as plain text (the code kept for diagnostics).
 *
 * Run: node --test test/identity-run-as-me.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as ui from "../src/index.js";

const {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
    selectChatPaneChrome,
    selectSessionAgentPickerModal,
    selectSessionRows,
    UI_COMMANDS,
} = ui;
// Absent before the change, so the tests that use it fail by assertion.
const identityRefusalText = (...args) => {
    assert.equal(typeof ui.identityRefusalText, "function", "identityRefusalText is exported");
    return ui.identityRefusalText(...args);
};

const ALICE = { provider: "dev", subject: "alice", displayName: "Alice" };

function makeController({ capability = "available", noCapability = false, principal = ALICE, sessions: seed = [], ...overrides } = {}) {
    const sessions = [...seed];
    const calls = { createSession: [], createSessionForAgent: [], createSessionForWorkflow: [], setSessionVisibility: [], getSessionAccess: [], listSessionShares: [] };
    const transport = {
        listSessions: async () => sessions,
        getSession: async (id) => sessions.find((s) => s.sessionId === id) || null,
        subscribeSession: () => () => {},
        createSession: async (options = {}) => {
            calls.createSession.push(options);
            const session = { sessionId: `s${calls.createSession.length}`, title: "Session", status: "idle" };
            sessions.push(session);
            return session;
        },
        createSessionForAgent: async (agentName, options = {}) => {
            calls.createSessionForAgent.push({ agentName, options });
            return { sessionId: "a1", agentId: agentName, status: "idle" };
        },
        createSessionForWorkflow: async (ref, options = {}) => {
            calls.createSessionForWorkflow.push({ ref, options });
            return { sessionId: "w1", status: "idle" };
        },
        listCreatableAgents: async () => [{ name: "alpha", title: "Alpha" }],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        getIdentitySessionsCapability: () => capability,
        getSessionAccess: async (id) => { calls.getSessionAccess.push(id); return { isSystem: false, visibility: "private" }; },
        getSessionEvents: async () => [],
        listSessionShares: async (id) => { calls.listSessionShares.push(id); return []; },
        setSessionVisibility: async (id, v) => { calls.setSessionVisibility.push([id, v]); },
        ...overrides,
    };
    if (noCapability) delete transport.getIdentitySessionsCapability;
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    if (principal) store.dispatch({ type: "auth/context", principal, authorization: { role: "user" } });
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, calls };
}

const setRunAsMe = (controller, on) => {
    assert.equal(typeof controller.setRunAsMe, "function", "controller.setRunAsMe exists");
    controller.setRunAsMe(on);
};
const picker = (store) => selectSessionAgentPickerModal(store.getState());
const genericIndex = (store) => store.getState().ui.modal.items.findIndex((i) => i.kind === "generic");
const agentIndex = (store) => store.getState().ui.modal.items.findIndex((i) => i.kind === "agent" || (i.agentName && i.kind !== "generic" && i.kind !== "section"));
const select = (store, index) => store.dispatch({ type: "ui/modalSelection", index });
const text = (lines) => lines.map((line) => (Array.isArray(line) ? line.map((r) => r.text).join("") : String(line?.text ?? ""))).join("\n");

test("R01 the picker opens with Run as me off, and resets off on every open", async () => {
    const { controller, store } = makeController();
    await controller.openSessionAgentPicker({});
    const view = picker(store);
    assert.equal(view.runAsMe?.label, "Run as me (beta)");
    assert.equal(view.runAsMe.tooltip, "Use your sign-in for tools in this session. You cannot change this later.");
    assert.equal(view.runAsMe.checked, false);
    assert.equal(view.runAsMe.enabled, true);
    assert.equal(view.runAsMe.reason, null);

    setRunAsMe(controller, true);
    assert.equal(picker(store).runAsMe.checked, true);
    controller.closeModal();
    await controller.openSessionAgentPicker({});
    assert.equal(picker(store).runAsMe.checked, false, "resets off each time the flow opens");
});

test("R02 the checkbox is disabled with one short reason, and cannot be turned on", async () => {
    const cases = [
        [{ capability: "unavailable" }, "Unavailable on this deployment"],
        [{ capability: "available", principal: null }, "Sign in first"],
        [{ noCapability: true }, "Availability unknown"],
        [{ capability: null }, "Availability unknown"],
    ];
    for (const [opts, reason] of cases) {
        const { controller, store } = makeController(opts);
        await controller.openSessionAgentPicker({});
        assert.equal(picker(store).runAsMe?.enabled, false, reason);
        assert.equal(picker(store).runAsMe.reason, reason);
        setRunAsMe(controller, true);
        assert.equal(picker(store).runAsMe.checked, false, `${reason}: stays off`);
    }
});

test("R03 a Generic create sends identityMode:'user' only when the box is on", async () => {
    const off = makeController();
    await off.controller.openSessionAgentPicker({ model: "m1" });
    select(off.store, genericIndex(off.store));
    await off.controller.confirmModal();
    assert.equal(off.calls.createSession.length, 1);
    assert.equal(off.calls.createSession[0].identityMode, undefined);

    const on = makeController();
    await on.controller.openSessionAgentPicker({ model: "m1" });
    select(on.store, genericIndex(on.store));
    setRunAsMe(on.controller, true);
    await on.controller.confirmModal();
    assert.equal(on.calls.createSession.length, 1);
    assert.equal(on.calls.createSession[0].identityMode, "user");
    assert.equal(on.calls.createSession[0].model, "m1");
    const created = on.store.getState().sessions.byId.s1;
    assert.equal(created?.identityMode, "user", "the new row wears the badge before the next refresh");
});

const AGENT_ROWS = [
    { name: "alpha", title: "Alpha", runAsMe: { eligible: false, reason: "Off as you: create_work_pod (uses the cluster identity)" } },
    { name: "reader", title: "Reader", runAsMe: { eligible: true, reason: null } },
    { name: "legacy", title: "Legacy" },
];
const indexOf = (store, name) => store.getState().ui.modal.items.findIndex((i) => i.agentName === name || i.name === name);

test("R04 a named agent's box follows its row: enabled when it can run as you, else off with the row's reason; Workflows stay off", async () => {
    const { controller, store, calls } = makeController({
        listCreatableAgents: async () => AGENT_ROWS,
        listCreatableWorkflows: async () => [{ ref: "pkg/wf", name: "wf", title: "WF", packageName: "pkg" }],
    });
    await controller.openSessionAgentPicker({});
    select(store, indexOf(store, "reader"));
    assert.equal(picker(store).runAsMe.enabled, true, "an eligible agent can run as you");
    setRunAsMe(controller, true);
    assert.equal(picker(store).runAsMe.checked, true);

    const wfIndex = store.getState().ui.modal.items.findIndex((i) => i.kind === "workflow");
    assert.ok(wfIndex >= 0, "the picker lists the Workflow");
    const cases = [
        [indexOf(store, "alpha"), "Off as you: create_work_pod (uses the cluster identity)"],
        [indexOf(store, "legacy"), "Not available as you on this deployment"],
        [wfIndex, "Workflows cannot run as you"],
    ];
    for (const [index, reason] of cases) {
        assert.ok(index >= 0);
        select(store, index);
        const view = picker(store);
        assert.equal(view.runAsMe.enabled, false);
        assert.equal(view.runAsMe.checked, false, "shown off, and a checked box is cleared on the way");
        assert.equal(view.runAsMe.reason, reason);
        setRunAsMe(controller, true);
        assert.equal(picker(store).runAsMe.checked, false, "cannot be turned on");
    }

    select(store, genericIndex(store));
    assert.equal(picker(store).runAsMe.enabled, true, "enabled on Generic");
    select(store, indexOf(store, "reader"));
    setRunAsMe(controller, true);
    await controller.confirmModal();
    assert.equal(calls.createSessionForAgent.length, 1);
    assert.equal(calls.createSessionForAgent[0].agentName, "reader");
    assert.equal(calls.createSessionForAgent[0].options.identityMode, "user", "an eligible agent is created as you");

    await controller.openSessionAgentPicker({});
    select(store, indexOf(store, "alpha"));
    await controller.confirmModal();
    assert.equal(calls.createSessionForAgent[1].options.identityMode, undefined, "an ineligible agent is created as a managed session");
});

test("R04b an eligible agent's box is still off when the deployment or the sign-in does not allow Run as me", async () => {
    for (const [opts, reason] of [[{ capability: "unavailable" }, "Unavailable on this deployment"], [{ principal: null }, "Sign in first"]]) {
        const { controller, store } = makeController({ listCreatableAgents: async () => AGENT_ROWS, ...opts });
        await controller.openSessionAgentPicker({});
        select(store, indexOf(store, "reader"));
        assert.equal(picker(store).runAsMe.enabled, false);
        assert.equal(picker(store).runAsMe.reason, reason);
    }
});

test("R05 identity refusal codes map to plain status text; the code is kept for diagnostics", async () => {
    const err = (status, code) => Object.assign(new Error(`server says ${code}`), { status, code });
    assert.equal(identityRefusalText(err(403, "IDENTITY_SESSIONS_DISABLED")), "Run as me is unavailable on this deployment. The session was not created.");
    assert.equal(identityRefusalText(err(403, "IDENTITY_SESSION_DENIED")), "This action is not allowed for the signed-in owner.");
    assert.equal(identityRefusalText(err(400, "IDENTITY_SESSION_DENIED")), "Run as me sessions cannot use this create option. The session was not created.");
    const notEligible = Object.assign(new Error("Run as me is not available for alpha. Off as you: create_work_pod (uses the cluster identity)"),
        { status: 400, code: "IDENTITY_SESSION_DENIED" });
    assert.equal(identityRefusalText(notEligible), "Run as me is not available for alpha. Off as you: create_work_pod (uses the cluster identity). The session was not created.");
    assert.equal(identityRefusalText(err(403, "IDENTITY_FACTS_DISABLED")), "The fact store is off in this Run as me session.");
    assert.equal(identityRefusalText(err(500, "INTERNAL")), null);
    assert.equal(identityRefusalText(null), null);

    const { controller, store } = makeController({
        createSession: async () => { throw err(403, "IDENTITY_SESSIONS_DISABLED"); },
    });
    await controller.openSessionAgentPicker({});
    select(store, genericIndex(store));
    setRunAsMe(controller, true);
    await controller.confirmModal();
    assert.equal(store.getState().ui.statusText, "Run as me is unavailable on this deployment. The session was not created.");
    assert.equal(store.getState().ui.statusCode, "IDENTITY_SESSIONS_DISABLED");
});

test("R06 Agent Details shows the Identity line after Reasoning, and the yellow beta block only when on", async () => {
    const { controller, store } = makeController();
    await controller.openSessionAgentPicker({ model: "m1", reasoningEffort: "high" });
    select(store, genericIndex(store));
    let details = text(picker(store).detailsLines);
    assert.match(details, /Reasoning: high\nIdentity: managed identity/);
    assert.doesNotMatch(details, /Run as me is in beta/);

    setRunAsMe(controller, true);
    const lines = picker(store).detailsLines;
    details = text(lines);
    assert.match(details, /Reasoning: high\nIdentity: Run as me \(private, no sharing\)/);
    const beta = [
        "Run as me is in beta.",
        "- Many tools are off: facts, sharing, credential and cluster tools.",
        "- Tools stop when your sign-in expires.",
        "- Not for long or fully autonomous work. Use a managed identity session for that.",
    ];
    for (const line of beta) {
        const row = lines.find((l) => Array.isArray(l) && l.map((r) => r.text).join("") === line);
        assert.ok(row, `disclaimer line: ${line}`);
        assert.equal(row[0].color, "yellow");
    }
    assert.ok(details.indexOf("Identity: Run as me") < details.indexOf("Run as me is in beta."), "the block sits below the Identity line");
});

test("R07 identity sessions wear a 'Run as me' badge in the list and the header, kept after rename", () => {
    let state = createInitialState({ mode: "remote" });
    state = appReducer(state, { type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    state = appReducer(state, { type: "sessions/loaded", sessions: [
        { sessionId: "ida", title: "Mine", status: "idle", owner: ALICE, identityMode: "user" },
        { sessionId: "m1", title: "Managed", status: "idle", owner: ALICE, identityMode: "managed" },
    ] });
    const badge = (row) => (row?.titleRuns || row?.runs || []).find((r) => r?.role === "identityBadge") || null;
    const rows = new Map(selectSessionRows(state).map((r) => [r.sessionId, r]));
    assert.equal(badge(rows.get("ida"))?.text.trim(), "Run as me");
    assert.equal(badge(rows.get("m1")), null);

    state = appReducer(state, { type: "sessions/selected", sessionId: "ida" });
    assert.equal(selectChatPaneChrome(state).title.find((r) => r?.role === "identityBadge")?.text.trim(), "Run as me");

    state = appReducer(state, { type: "sessions/merged", session: { sessionId: "ida", title: "Renamed" } });
    const renamed = selectSessionRows(state).find((r) => r.sessionId === "ida");
    assert.equal(badge(renamed)?.text.trim(), "Run as me", "kept after rename");

    state = appReducer(state, { type: "sessions/selected", sessionId: "m1" });
    assert.equal(selectChatPaneChrome(state).title.find((r) => r?.role === "identityBadge"), undefined);
});

test("R08 sharing commands refuse an identity session locally with plain text", async () => {
    const { controller, store, calls } = makeController({
        sessions: [{ sessionId: "ida", title: "Mine", status: "idle", owner: ALICE, identityMode: "user" }],
    });
    await controller.refreshSessions();
    store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    for (const command of [UI_COMMANDS.CYCLE_SESSION_VISIBILITY, UI_COMMANDS.OPEN_SHARE_SESSION]) {
        store.dispatch({ type: "ui/status", text: "" });
        await controller.handleCommand(command);
        assert.equal(store.getState().ui.statusText, "This session cannot be shared.", command);
    }
    assert.equal(calls.setSessionVisibility.length + calls.listSessionShares.length, 0);
    assert.notEqual(store.getState().ui.modal?.type, "shareSession");
});
