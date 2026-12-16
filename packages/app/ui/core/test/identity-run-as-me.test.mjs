/**
 * The Identity picker in the new-session flow.
 *
 * The agent picker lists every identity the server returns (listBindableIdentities), the default first and
 * preselected on every open, and every create sends the selected identityId. Non-default identities follow the
 * row's Run as me rules; a list that cannot be read blocks the create. Identity sessions wear a badge, refuse
 * sharing locally, and identity refusal codes reach the status line as plain text (the code kept for diagnostics).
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

// Labels and ids are made up: the portal shows what the server returns. The default is not first on purpose.
const IDS = [
    { id: "id-personal", label: "Personal sign-in", default: false },
    { id: "id-base", label: "Base identity", default: true },
    { id: "id-team", label: "Team robot", default: false, available: false, unavailableReason: "Team robot is not set up" },
];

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
        listBindableIdentities: async () => ({ identities: IDS.map((i) => ({ ...i })) }),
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

const setIdentity = (controller, id) => {
    assert.equal(typeof controller.setSessionIdentity, "function", "controller.setSessionIdentity exists");
    controller.setSessionIdentity(id);
};
const picker = (store) => selectSessionAgentPickerModal(store.getState());
const genericIndex = (store) => store.getState().ui.modal.items.findIndex((i) => i.kind === "generic");
const agentIndex = (store) => store.getState().ui.modal.items.findIndex((i) => i.kind === "agent" || (i.agentName && i.kind !== "generic" && i.kind !== "section"));
const select = (store, index) => store.dispatch({ type: "ui/modalSelection", index });
const text = (lines) => lines.map((line) => (Array.isArray(line) ? line.map((r) => r.text).join("") : String(line?.text ?? ""))).join("\n");

test("R01 the picker lists every identity the server returns, with its label, the default first and selected", async () => {
    const { controller, store } = makeController();
    await controller.openSessionAgentPicker({});
    const view = picker(store);
    assert.equal(view.runAsMe, undefined, "the Run as me checkbox is gone");
    assert.equal(view.identity?.label, "Identity");
    assert.deepEqual(view.identity.options.map((o) => o.id), ["id-base", "id-personal", "id-team"], "the default first, then the server's order");
    assert.deepEqual(view.identity.options.map((o) => o.label), ["Base identity", "Personal sign-in", "Team robot"], "labels as given");
    assert.equal(view.identity.selectedId, "id-base", "the default is preselected");
    assert.equal(view.identity.options[0].default, true);
    assert.equal(view.identity.error, null);
    const team = view.identity.options.find((o) => o.id === "id-team");
    assert.equal(team.enabled, false, "an unavailable identity is shown disabled");
    assert.equal(team.reason, "Team robot is not set up");
    assert.equal(view.identity.options.find((o) => o.id === "id-personal").enabled, true);

    setIdentity(controller, "id-personal");
    assert.equal(picker(store).identity.selectedId, "id-personal");
    controller.closeModal();
    await controller.openSessionAgentPicker({});
    assert.equal(picker(store).identity.selectedId, "id-base", "every open starts on the default");
});

test("R02 the identity list fails: the picker shows the error, Enter creates nothing, and no identity is assumed", async () => {
    for (const listBindableIdentities of [
        async () => { throw new Error("identities offline"); },
        async () => ({ nope: true }),
    ]) {
        const { controller, store, calls } = makeController({ listBindableIdentities });
        await controller.openSessionAgentPicker({});
        const view = picker(store);
        assert.equal(view.identity.selectedId, null, "no fallback identity");
        assert.deepEqual(view.identity.options, []);
        assert.ok(view.identity.error, "the error is shown in the picker");
        select(store, genericIndex(store));
        await controller.confirmModal();
        select(store, agentIndex(store));
        await controller.confirmModal();
        assert.equal(calls.createSession.length + calls.createSessionForAgent.length + calls.createSessionForWorkflow.length, 0, "zero create calls");
        assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker", "the picker stays open");
        assert.match(store.getState().ui.statusText, /The session was not created\./);
    }
    const failing = makeController({ listBindableIdentities: async () => { throw new Error("identities offline"); } });
    await failing.controller.openSessionAgentPicker({});
    assert.match(picker(failing.store).identity.error, /identities offline/);
});

test("R03 a Generic create sends the selected identityId, the default included, and never identityMode", async () => {
    const def = makeController();
    await def.controller.openSessionAgentPicker({ model: "m1" });
    select(def.store, genericIndex(def.store));
    await def.controller.confirmModal();
    assert.equal(def.calls.createSession.length, 1);
    assert.equal(def.calls.createSession[0].identityId, "id-base", "the default is sent too");
    assert.equal(def.calls.createSession[0].identityMode, undefined);

    const chosen = makeController();
    await chosen.controller.openSessionAgentPicker({ model: "m1" });
    select(chosen.store, genericIndex(chosen.store));
    setIdentity(chosen.controller, "id-team");
    assert.equal(picker(chosen.store).identity.selectedId, "id-base", "an unavailable identity cannot be chosen");
    setIdentity(chosen.controller, "id-personal");
    await chosen.controller.confirmModal();
    assert.equal(chosen.calls.createSession.length, 1);
    assert.equal(chosen.calls.createSession[0].identityId, "id-personal");
    assert.equal(chosen.calls.createSession[0].identityMode, undefined);
    assert.equal(chosen.calls.createSession[0].model, "m1");
    const created = chosen.store.getState().sessions.byId.s1;
    assert.equal(created?.identityId, "id-personal", "the new row carries its identity before the next refresh");
});

const AGENT_ROWS = [
    { name: "alpha", title: "Alpha", runAsMe: { eligible: false, reason: "Off as you: create_work_pod (uses the cluster identity)" } },
    { name: "reader", title: "Reader", runAsMe: { eligible: true, reason: null } },
    { name: "legacy", title: "Legacy" },
];
const indexOf = (store, name) => store.getState().ui.modal.items.findIndex((i) => i.agentName === name || i.name === name);

test("R04 non-default identities follow the row: off with the row's reason; the default is always selectable", async () => {
    const { controller, store, calls } = makeController({
        listCreatableAgents: async () => AGENT_ROWS,
        listCreatableWorkflows: async () => [{ ref: "pkg/wf", name: "wf", title: "WF", packageName: "pkg" }],
    });
    await controller.openSessionAgentPicker({});
    select(store, indexOf(store, "reader"));
    const personal = () => picker(store).identity.options.find((o) => o.id === "id-personal");
    const base = () => picker(store).identity.options.find((o) => o.id === "id-base");
    assert.equal(personal().enabled, true, "an eligible agent can use a non-default identity");
    setIdentity(controller, "id-personal");
    assert.equal(picker(store).identity.selectedId, "id-personal");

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
        assert.equal(personal().enabled, false);
        assert.equal(personal().reason, reason);
        assert.equal(base().enabled, true, "the default stays selectable");
        assert.equal(picker(store).identity.selectedId, "id-base", "a chosen non-default identity returns to the default on the way");
        setIdentity(controller, "id-personal");
        assert.equal(picker(store).identity.selectedId, "id-base", "cannot be chosen");
    }

    select(store, genericIndex(store));
    assert.equal(personal().enabled, true, "enabled on Generic");
    select(store, indexOf(store, "reader"));
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(calls.createSessionForAgent.length, 1);
    assert.equal(calls.createSessionForAgent[0].agentName, "reader");
    assert.equal(calls.createSessionForAgent[0].options.identityId, "id-personal", "an eligible agent is created with the chosen identity");
    assert.equal(calls.createSessionForAgent[0].options.identityMode, undefined);

    await controller.openSessionAgentPicker({});
    select(store, indexOf(store, "alpha"));
    await controller.confirmModal();
    assert.equal(calls.createSessionForAgent[1].options.identityId, "id-base", "an ineligible agent is created with the default identity");

    await controller.openSessionAgentPicker({});
    select(store, store.getState().ui.modal.items.findIndex((i) => i.kind === "workflow"));
    await controller.confirmModal();
    assert.equal(calls.createSessionForWorkflow.length, 1);
    assert.equal(calls.createSessionForWorkflow[0].options.identityId, "id-base", "a Workflow is created with the default identity");
});

test("R04b an ordinary signed-in user (not an admin) is offered a non-default identity, and can create with it", async () => {
    const { controller, store, calls } = makeController({ listCreatableAgents: async () => AGENT_ROWS });
    assert.equal(store.getState().auth.authorization?.role, "user");
    await controller.openSessionAgentPicker({});
    select(store, indexOf(store, "reader"));
    const personal = picker(store).identity.options.find((o) => o.id === "id-personal");
    assert.equal(personal?.enabled, true);
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(calls.createSessionForAgent[0].options.identityId, "id-personal");
});

test("R04c the keyboard moves between the identities a row may use", async () => {
    const { controller, store } = makeController({ listCreatableAgents: async () => AGENT_ROWS });
    await controller.openSessionAgentPicker({});
    select(store, genericIndex(store));
    assert.equal(typeof controller.cycleSessionIdentity, "function");
    controller.cycleSessionIdentity(1);
    assert.equal(picker(store).identity.selectedId, "id-personal");
    controller.cycleSessionIdentity(1);
    assert.equal(picker(store).identity.selectedId, "id-base", "an unavailable identity is skipped, and it wraps");
    controller.cycleSessionIdentity(-1);
    assert.equal(picker(store).identity.selectedId, "id-personal");
    select(store, indexOf(store, "alpha"));
    controller.cycleSessionIdentity(1);
    assert.equal(picker(store).identity.selectedId, "id-base", "an ineligible row stays on the default");
    assert.match(JSON.stringify(ui.selectStatusBar(store.getState())), /alt\+←\/→ identity/, "the footer names the keys");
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
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(store.getState().ui.statusText, "Run as me is unavailable on this deployment. The session was not created.");
    assert.equal(store.getState().ui.statusCode, "IDENTITY_SESSIONS_DISABLED");
});

test("R06 Agent Details shows the Identity line after Reasoning, and the yellow beta block only for a non-default identity", async () => {
    const { controller, store } = makeController();
    await controller.openSessionAgentPicker({ model: "m1", reasoningEffort: "high" });
    select(store, genericIndex(store));
    let details = text(picker(store).detailsLines);
    assert.match(details, /Reasoning: high\nIdentity: Base identity\n/);
    assert.doesNotMatch(details, /Run as me is in beta/);

    setIdentity(controller, "id-personal");
    const lines = picker(store).detailsLines;
    details = text(lines);
    assert.match(details, /Reasoning: high\nIdentity: Personal sign-in \(private, no sharing\)/);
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
    assert.ok(details.indexOf("Identity: Personal sign-in") < details.indexOf("Run as me is in beta."), "the block sits below the Identity line");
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

test("R09 a session shows its bound identity read-only: the label from the last identity list, else the raw id", async () => {
    const { controller, store } = makeController({
        sessions: [
            { sessionId: "idp", title: "Mine", status: "idle", owner: ALICE, identityMode: "user", identityId: "id-personal" },
            { sessionId: "idu", title: "Other", status: "idle", owner: ALICE, identityMode: "user", identityId: "id-unknown-7" },
            { sessionId: "idb", title: "Base", status: "idle", owner: ALICE, identityMode: "managed", identityId: "id-base" },
        ],
    });
    await controller.refreshSessions();
    await controller.refreshBindableIdentities();
    assert.equal(ui.sessionIdentityLabel(store.getState(), store.getState().sessions.byId.idp), "Personal sign-in");
    assert.equal(ui.sessionIdentityLabel(store.getState(), store.getState().sessions.byId.idu), "id-unknown-7", "an id the list does not name reads raw");
    const badge = (row) => (row?.titleRuns || row?.runs || []).find((r) => r?.role === "identityBadge") || null;
    const rows = new Map(selectSessionRows(store.getState()).map((r) => [r.sessionId, r]));
    assert.equal(badge(rows.get("idp"))?.text.trim(), "Personal sign-in");
    assert.equal(badge(rows.get("idu"))?.text.trim(), "id-unknown-7");
    assert.equal(badge(rows.get("idb")), null, "the default identity wears no badge");

    for (const [sessionId, label] of [["idp", "Personal sign-in"], ["idb", "Base identity"]]) {
        store.dispatch({ type: "sessions/selected", sessionId });
        store.dispatch({ type: "sessionStats/loaded", sessionId, summary: {} });
        store.dispatch({ type: "ui/inspectorTab", inspectorTab: "stats" });
        const lines = text(ui.selectInspector(store.getState(), { width: 80 }).lines);
        assert.match(lines, new RegExp(`Identity +${label}`), `the Inspector names the identity of ${sessionId}`);
    }
    assert.equal(typeof controller.setSessionIdentityBinding, "undefined", "the binding has no edit control");
});

test("R10 the As you tab follows a non-default binding, not the old user mode alone", async () => {
    const { controller, store } = makeController({
        listIdentityToolCalls: async () => ({ rows: [] }),
        sessions: [
            { sessionId: "nd", title: "Bound", status: "idle", owner: ALICE, identityId: "id-personal" },
            { sessionId: "df", title: "Default", status: "idle", owner: ALICE, identityId: "id-base" },
            { sessionId: "lm", title: "Legacy", status: "idle", owner: ALICE, identityId: "@legacy-managed" },
        ],
    });
    await controller.refreshSessions();
    await controller.refreshBindableIdentities();
    const state = store.getState();
    const defaultId = ui.defaultBindableIdentityId(state);
    assert.equal(defaultId, "id-base");
    const visible = (id) => ui.identityToolCallsTabVisible(state.sessions.byId[id], controller.transport, defaultId);
    assert.equal(visible("nd"), true, "bound to a non-default identity");
    assert.equal(visible("df"), false, "bound to the default identity");
    assert.equal(visible("lm"), false, "a legacy managed row");
    assert.equal(ui.identityToolCallsTabVisible({ identityMode: "user" }, controller.transport, defaultId), true, "user mode still counts");
});
