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
    { id: "id-personal", label: "Personal sign-in", default: false, description: "Tools use your own sign-in." },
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

test("generic-only deployments still choose an identity and wait for discovery before creating", async () => {
    const pending = Promise.withResolvers();
    const { controller, store, calls } = makeController({
        listCreatableAgents: async () => [],
        listBindableIdentities: () => pending.promise,
    });
    const opening = controller.openSessionAgentPicker({ model: "m1" });
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker");
        assert.equal(picker(store).identity.status, "loading");
        await controller.confirmModal();
        assert.equal(calls.createSession.length, 0);
    } finally {
        pending.resolve({ identities: IDS.map(row => ({ ...row })) });
        await opening;
    }
    assert.equal(picker(store).identity.selectedId, "id-base");
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(calls.createSession.length, 1);
    assert.equal(calls.createSession[0].identityId, "id-personal");
});

test("generic-only deployments do not create after identity discovery fails or when generic creation is disabled", async () => {
    const failed = makeController({
        listCreatableAgents: async () => [],
        listBindableIdentities: async () => { throw new Error("identity discovery failed"); },
    });
    await failed.controller.openSessionAgentPicker({});
    assert.equal(failed.store.getState().ui.modal?.type, "sessionAgentPicker");
    assert.match(picker(failed.store).identity.error, /identity discovery failed/);
    await failed.controller.confirmModal();
    assert.equal(failed.calls.createSession.length, 0);

    const disabled = makeController({
        listCreatableAgents: async () => [],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: false } }),
    });
    await disabled.controller.openSessionAgentPicker({});
    assert.equal(disabled.calls.createSession.length, 0);
    assert.equal(disabled.store.getState().ui.modal, null);
});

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
    { name: "alpha", title: "Alpha", runAsMe: { eligible: false, reason: "Off for this identity: create_work_pod (uses the deployment's own credentials)" } },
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
        [indexOf(store, "alpha"), "Off for this identity: create_work_pod (uses the deployment's own credentials)"],
        [indexOf(store, "legacy"), "Not available with this identity on this deployment"],
        [wfIndex, "Workflows cannot use this identity"],
    ];
    for (const [index, reason] of cases) {
        assert.ok(index >= 0);
        select(store, index);
        assert.equal(personal().enabled, false);
        assert.equal(personal().reason, reason);
        assert.equal(base().enabled, true, "the default stays selectable");
        const view = picker(store).identity;
        assert.equal(view.selectedId, "id-personal", "the person's choice is never replaced");
        const row = store.getState().ui.modal.items[index];
        assert.ok(view.conflict.startsWith(`${row.title} cannot run with ${personal().label}.`), view.conflict);
        assert.ok(view.conflict.includes(reason.replace("Off for this identity: ", "")), "the message names the cause");
        assert.equal(view.canCreate, false);
        await controller.confirmModal();
        assert.equal(calls.createSessionForAgent.length + calls.createSessionForWorkflow.length, 0, "nothing is created");
        assert.ok(picker(store), "the picker stays open");
        setIdentity(controller, "id-base");
        assert.equal(picker(store).identity.conflict, null);
        setIdentity(controller, "id-personal");
        assert.equal(picker(store).identity.selectedId, "id-base", "an identity the row cannot use cannot be chosen");
        select(store, indexOf(store, "reader"));
        setIdentity(controller, "id-personal");
    }

    const folder = store.getState().ui.modal.items.findIndex((i) => i.kind === "section");
    if (folder >= 0) {
        select(store, folder);
        assert.equal(picker(store).identity.selectedId, "id-personal");
        assert.equal(picker(store).identity.conflict, null, "a folder row has no identity rules");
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

test("R04w W3: a Workflow row follows its server answer like an agent row; with no answer it stays off", async () => {
    const { controller, store, calls } = makeController({
        listCreatableAgents: async () => AGENT_ROWS,
        listCreatableWorkflows: async () => [
            { ref: "pkg/wf", name: "wf", title: "WF", packageName: "pkg", runAsMe: { eligible: true, reason: null } },
            { ref: "pkg/off", name: "off", title: "Off", packageName: "pkg", runAsMe: { eligible: false, reason: "This deployment does not run Workflows with this identity" } },
            { ref: "pkg/old", name: "old", title: "Old", packageName: "pkg" },
        ],
    });
    await controller.openSessionAgentPicker({});
    const items = () => store.getState().ui.modal.items;
    const rowOf = (ref) => items().findIndex((i) => i.kind === "workflow" && (i.ref === ref || i.workflow?.ref === ref || i.id === ref || i.value === ref));
    const personal = () => picker(store).identity.options.find((o) => o.id === "id-personal");
    for (const [ref, reason] of [["pkg/off", "This deployment does not run Workflows with this identity"], ["pkg/old", "Workflows cannot use this identity"]]) {
        assert.ok(rowOf(ref) >= 0, `the picker lists ${ref}`);
        select(store, rowOf(ref));
        assert.equal(personal().enabled, false, ref);
        assert.equal(personal().reason, reason, ref);
    }
    select(store, rowOf("pkg/wf"));
    assert.equal(personal().enabled, true, "an eligible Workflow can use a non-default identity");
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(calls.createSessionForWorkflow.length, 1);
    assert.equal(calls.createSessionForWorkflow[0].ref, "pkg/wf");
    assert.equal(calls.createSessionForWorkflow[0].options.identityId, "id-personal", "created with the chosen identity");
    assert.equal(calls.createSessionForWorkflow[0].options.identityMode, undefined);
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

test("R04d an eligible agent offers only the default when the server lists only the default (signed out, or none on this deployment)", async () => {
    const DEFAULT_ONLY = async () => ({ identities: [{ id: "id-base", label: "Base identity", default: true }] });
    for (const [label, opts] of [["deployment without it", { capability: "unavailable" }], ["signed out", { principal: null }], ["list only", {}]]) {
        const { controller, store, calls } = makeController({ listCreatableAgents: async () => AGENT_ROWS, listBindableIdentities: DEFAULT_ONLY, ...opts });
        await controller.openSessionAgentPicker({});
        select(store, indexOf(store, "reader"));
        assert.deepEqual(picker(store).identity.options.map((o) => o.id), ["id-base"], label);
        // An identity the server did not list cannot be chosen.
        setIdentity(controller, "id-personal");
        assert.equal(picker(store).identity.selectedId, "id-base", label);
        await controller.confirmModal();
        assert.equal(calls.createSessionForAgent.at(-1)?.options.identityId, "id-base", label);
    }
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
    assert.equal(picker(store).identity.selectedId, "id-base", "the keys leave an identity the row cannot use");
    assert.match(JSON.stringify(ui.selectStatusBar(store.getState())), /alt\+←\/→ identity/, "the footer names the keys");
});

test("R05 identity refusal codes map to plain status text; the code is kept for diagnostics", async () => {
    const err = (status, code) => Object.assign(new Error(`server says ${code}`), { status, code });
    assert.equal(identityRefusalText(err(403, "IDENTITY_SESSIONS_DISABLED")), "This identity is unavailable on this deployment. The session was not created.");
    assert.equal(identityRefusalText(err(403, "IDENTITY_SESSION_DENIED")), "This action is not allowed for the signed-in owner.");
    assert.equal(identityRefusalText(err(400, "IDENTITY_SESSION_DENIED")), "Sessions with this identity cannot use this create option. The session was not created.");
    const notEligible = Object.assign(new Error("This identity is not available for alpha. Off for this identity: create_work_pod (uses the deployment's own credentials)"),
        { status: 400, code: "IDENTITY_SESSION_DENIED" });
    assert.equal(identityRefusalText(notEligible), "This identity is not available for alpha. Off for this identity: create_work_pod (uses the deployment's own credentials). The session was not created.");
    assert.equal(identityRefusalText(err(403, "IDENTITY_FACTS_DISABLED")), "The fact store is off in this session.");
    assert.equal(identityRefusalText(err(500, "INTERNAL")), null);
    assert.equal(identityRefusalText(null), null);

    const { controller, store } = makeController({
        createSession: async () => { throw err(403, "IDENTITY_SESSIONS_DISABLED"); },
    });
    await controller.openSessionAgentPicker({});
    select(store, genericIndex(store));
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(store.getState().ui.statusText, "This identity is unavailable on this deployment. The session was not created.");
    assert.equal(store.getState().ui.statusCode, "IDENTITY_SESSIONS_DISABLED");
});

test("R06 Agent Details shows the Identity line after Reasoning, and below it only the notice the deployment registered", async () => {
    const notice = ["Try-out identity.", "- Some tools are off."];
    const { controller, store } = makeController({
        listBindableIdentities: async () => ({ identities: IDS.map((row) => (row.id === "id-personal" ? { ...row, notice } : row)) }),
    });
    await controller.openSessionAgentPicker({ model: "m1", reasoningEffort: "high" });
    select(store, genericIndex(store));
    let details = text(picker(store).detailsLines);
    assert.match(details, /Reasoning: high\nIdentity: Base identity\n/);
    assert.ok(!details.includes(notice[0]), "another identity's notice is not shown");

    setIdentity(controller, "id-personal");
    const lines = picker(store).detailsLines;
    details = text(lines);
    assert.match(details, /Reasoning: high\nIdentity: Personal sign-in\nTry-out identity\.\n- Some tools are off\.\n/);
    for (const line of notice) assert.equal(lines.find((l) => Array.isArray(l) && l.map((r) => r.text).join("") === line)?.[0].color, "yellow", line);

    const plain = makeController();
    await plain.controller.openSessionAgentPicker({ model: "m1", reasoningEffort: "high" });
    select(plain.store, genericIndex(plain.store));
    setIdentity(plain.controller, "id-personal");
    assert.match(text(picker(plain.store).detailsLines), /Identity: Personal sign-in\n\n/, "no notice registered: PilotSwarm adds none");
});

test("R07 identity sessions wear a badge in the list and the header, kept after rename", () => {
    let state = createInitialState({ mode: "remote" });
    state = appReducer(state, { type: "auth/context", principal: ALICE, authorization: { role: "user" } });
    state = appReducer(state, { type: "sessions/loaded", sessions: [
        { sessionId: "ida", title: "Mine", status: "idle", owner: ALICE, identityMode: "user" },
        { sessionId: "m1", title: "Managed", status: "idle", owner: ALICE, identityMode: "default" },
    ] });
    const badge = (row) => (row?.titleRuns || row?.runs || []).find((r) => r?.role === "identityBadge") || null;
    const rows = new Map(selectSessionRows(state).map((r) => [r.sessionId, r]));
    assert.equal(badge(rows.get("ida"))?.text.trim(), "Not default");
    assert.equal(badge(rows.get("m1")), null);

    state = appReducer(state, { type: "sessions/selected", sessionId: "ida" });
    assert.equal(selectChatPaneChrome(state).title.find((r) => r?.role === "identityBadge")?.text.trim(), "Not default");

    state = appReducer(state, { type: "sessions/merged", session: { sessionId: "ida", title: "Renamed" } });
    const renamed = selectSessionRows(state).find((r) => r.sessionId === "ida");
    assert.equal(badge(renamed)?.text.trim(), "Not default", "kept after rename");

    state = appReducer(state, { type: "sessions/selected", sessionId: "m1" });
    assert.equal(selectChatPaneChrome(state).title.find((r) => r?.role === "identityBadge"), undefined);
});

test("R08 sharing commands refuse an identity session locally with the server's reason", async () => {
    const reason = "Sharing is off for chats that run as you.";
    const { controller, store, calls } = makeController({
        sessions: [{ sessionId: "ida", title: "Mine", status: "idle", owner: ALICE, identityMode: "user",
            sharing: { allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason } }],
    });
    await controller.refreshSessions();
    store.dispatch({ type: "sessions/selected", sessionId: "ida" });
    for (const command of [UI_COMMANDS.CYCLE_SESSION_VISIBILITY, UI_COMMANDS.OPEN_SHARE_SESSION]) {
        store.dispatch({ type: "ui/status", text: "" });
        await controller.handleCommand(command);
        assert.equal(store.getState().ui.statusText, reason, command);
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
            { sessionId: "nd", title: "Bound", status: "idle", owner: ALICE, identityId: "id-personal", identityMode: "user" },
            { sessionId: "rb", title: "Robot", status: "idle", owner: ALICE, identityId: "id-team", identityMode: "default" },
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
    assert.equal(visible("nd"), true, "uses its owner's sign-in");
    assert.equal(visible("rb"), false, "another non-default identity makes no sign-in calls");
    assert.equal(visible("df"), false, "bound to the default identity");
    assert.equal(visible("lm"), false, "a legacy managed row");
    assert.equal(ui.identityToolCallsTabVisible({ identityMode: "user" }, controller.transport, defaultId), true, "user mode still counts");
});

const settle = async (check) => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(check(), "settled");
};

test("R11 while the list loads the picker says so, Create is off, and Enter creates nothing", async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const { controller, store, calls } = makeController({ listBindableIdentities: () => pending });
    const opening = controller.openSessionAgentPicker({});
    await settle(() => store.getState().ui.modal?.type === "sessionAgentPicker");
    let view = picker(store).identity;
    assert.equal(view.status, "loading");
    assert.equal(view.message, "Loading identities…");
    assert.deepEqual(view.options, []);
    assert.equal(view.canCreate, false);
    select(store, genericIndex(store));
    await controller.confirmModal();
    assert.equal(calls.createSession.length + calls.createSessionForAgent.length, 0);
    assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker");
    release({ identities: IDS.map((i) => ({ ...i })) });
    await opening;
    view = picker(store).identity;
    assert.equal(view.status, "ready");
    assert.equal(view.message, null);
    assert.equal(view.selectedId, "id-base");
    assert.equal(view.canCreate, true);
});

test("R12 a failed list says 'Could not load identities.' with Retry; Retry that fails creates nothing, Retry that works creates with the chosen id", async () => {
    let failing = true;
    let reads = 0;
    const { controller, store, calls } = makeController({
        listBindableIdentities: async () => { reads += 1; if (failing) throw new Error("identities offline"); return { identities: IDS.map((i) => ({ ...i })) }; },
    });
    await controller.openSessionAgentPicker({});
    let view = picker(store).identity;
    assert.equal(view.status, "error");
    assert.equal(view.message, "Could not load identities.");
    assert.equal(view.canRetry, true);
    assert.equal(view.canCreate, false);
    assert.equal(typeof controller.retrySessionIdentities, "function");
    await controller.retrySessionIdentities();
    assert.equal(reads, 2, "Retry reads the list again");
    assert.equal(picker(store).identity.status, "error");
    select(store, genericIndex(store));
    await controller.confirmModal();
    assert.equal(calls.createSession.length, 0, "no create while the list fails");

    failing = false;
    await controller.retrySessionIdentities();
    view = picker(store).identity;
    assert.equal(view.status, "ready");
    assert.equal(view.selectedId, "id-base");
    assert.equal(view.canCreate, true);
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(calls.createSession.length, 1);
    assert.equal(calls.createSession[0].identityId, "id-personal");
});

test("R13 an empty list says 'No identities are available.', Create is off, and Enter creates nothing", async () => {
    const { controller, store, calls } = makeController({ listBindableIdentities: async () => ({ identities: [] }) });
    await controller.openSessionAgentPicker({});
    const view = picker(store).identity;
    assert.equal(view.status, "ready");
    assert.equal(view.message, "No identities are available.");
    assert.equal(view.canCreate, false);
    assert.equal(view.selectedId, null);
    select(store, genericIndex(store));
    await controller.confirmModal();
    assert.equal(calls.createSession.length, 0);
});

test("R14 a single identity is a read-only row, preselected, and Create works", async () => {
    const { controller, store, calls } = makeController({
        listBindableIdentities: async () => ({ identities: [{ id: "id-only", label: "Only identity", default: true }] }),
    });
    await controller.openSessionAgentPicker({});
    const view = picker(store).identity;
    assert.equal(view.readOnly, true);
    assert.equal(view.selectedId, "id-only");
    assert.deepEqual(view.options.map((o) => o.label), ["Only identity"]);
    assert.equal(view.canCreate, true);
    select(store, genericIndex(store));
    await controller.confirmModal();
    assert.equal(calls.createSession[0].identityId, "id-only");
});

test("R15 each identity carries the API's description as its helper line, and none when the API gives none", async () => {
    const { controller, store } = makeController();
    await controller.openSessionAgentPicker({});
    const byId = Object.fromEntries(picker(store).identity.options.map((o) => [o.id, o]));
    assert.equal(byId["id-personal"].description, "Tools use your own sign-in.");
    assert.equal(byId["id-base"].description, null, "no helper line without a description");
    assert.equal(byId["id-team"].description, null);
    assert.equal(byId["id-team"].reason, "Team robot is not set up", "an unavailable row keeps the API's reason");
});

test("R16 an owner-bound identity is never disabled for missing consent, and choosing it requests no token", async () => {
    const tokenCalls = [];
    const spy = (name) => async () => { tokenCalls.push(name); return { rows: [], requests: [] }; };
    const { controller, store, calls } = makeController({
        listIdentityTokens: spy("listIdentityTokens"),
        acquireIdentityToken: spy("acquireIdentityToken"),
        submitIdentityToken: spy("submitIdentityToken"),
        denyIdentityToken: spy("denyIdentityToken"),
    });
    await controller.openSessionAgentPicker({});
    select(store, genericIndex(store));
    assert.equal(picker(store).identity.options.find((o) => o.id === "id-personal").enabled, true, "no consent yet, still selectable");
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    assert.equal(calls.createSession[0].identityId, "id-personal");
    assert.deepEqual(tokenCalls.filter((n) => n !== "listIdentityTokens"), [], "no token is requested on bind");
    assert.equal(Object.keys(calls.createSession[0]).some((k) => /token/i.test(k)), false);
});

test("R17 a created session shows its bound identity read-only, preferring the view's identityLabel", async () => {
    const { controller, store } = makeController({
        createSession: async () => ({ sessionId: "c1", title: "Session", status: "idle", identityId: "id-zz", identityLabel: "Label from the view", identityImmutable: true, identityMode: "user" }),
    });
    await controller.openSessionAgentPicker({});
    select(store, genericIndex(store));
    setIdentity(controller, "id-personal");
    await controller.confirmModal();
    const session = store.getState().sessions.byId.c1;
    assert.equal(ui.sessionIdentityLabel(store.getState(), session), "Label from the view");
    store.dispatch({ type: "sessions/selected", sessionId: "c1" });
    assert.equal(selectChatPaneChrome(store.getState()).title.find((r) => r?.role === "identityBadge")?.text.trim(), "Label from the view");
    store.dispatch({ type: "sessionStats/loaded", sessionId: "c1", summary: {} });
    store.dispatch({ type: "ui/inspectorTab", inspectorTab: "stats" });
    assert.match(text(ui.selectInspector(store.getState(), { width: 80 }).lines), /Identity +Label from the view/);
});

test("R20 the picker applies each identity's own limits; an identity the row does not name has none", () => {
    const options = [["base", true], ["robot", false], ["mine", false], ["other", false]].map(([id, isDefault]) => ({ id, label: id, default: isDefault, available: true }));
    const enabled = (item) => ui.identityOptionsForSelection({ options }, item).filter((row) => row.enabled).map((row) => row.id);
    const off = { eligible: false, reason: "Not here" };
    assert.deepEqual(enabled({ kind: "agent", runAsMe: { ...off, identities: { mine: { eligible: true, reason: null }, other: off } } }), ["base", "robot", "mine"]);
    assert.deepEqual(enabled({ kind: "workflow", runAsMe: { eligible: true, reason: null, identities: {} } }), ["base", "robot", "mine", "other"]);
    assert.deepEqual(enabled({ kind: "agent", runAsMe: off }), ["base"], "an older server's one answer covers them all");
    assert.deepEqual(enabled({ kind: "agent", runAsMe: { ...off, identities: { base: off } } }), ["robot", "mine", "other"], "a default with limits follows them too");
    const transport = { listIdentityToolCalls: async () => [] };
    assert.equal(ui.identityToolCallsTabVisible({ identityMode: "default", identityId: "robot" }, transport, "base"), false, "an ordinary identity makes no sign-in calls");
    assert.equal(ui.identityToolCallsTabVisible({ identityMode: "user", identityId: "mine" }, transport, "base"), true);
});
