/** The tab "Sandbox" of the create-session dialog: who gets it, what the line says, and that the session gets exactly that. */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PilotSwarmUiController, appReducer, createInitialState, createStore, formatToolsSandboxWorkspace, selectSandboxTab } from "../src/index.js";
import { ModalLayer } from "../../react/src/web-app.js";

const WORKER = { kind: "null" };
const LINUX = { kind: "dedicated", profileId: "linux" };
const TYPE = { profileId: "linux", revision: "r1", label: "Linux sandbox", accessSummary: "A container of its own", modes: ["dedicated", "shared"], available: true, supportsBackground: true,
    programs: ["git", "node"], idleTimeoutSeconds: 3_600, whenToChoose: "For builds and tests.", whatToExpect: ["The first command takes about 5 seconds.", "Your folders stay."] };
const BOX = { sandboxId: "box", name: "team-box", profileId: "linux", state: "running", boundSessionCount: 2 };
const model = { qualifiedName: "openai:gpt-5", providerId: "openai", modelName: "gpt-5" };
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const refusal = (code, message = "Refused.") => Object.assign(new Error(message), { code });

function setup({ user = null, deployment = WORKER, types = [TYPE], boxes = [BOX], enabled = true, ...parts } = {}) {
    const created = [];
    const server = { user, deployment, types, boxes, enabled, refuse: null, reads: 0 };
    const create = (kind) => async (...args) => {
        created.push([kind, args.at(-1).toolsSandbox]);
        if (server.refuse) throw server.refuse;
        return { sessionId: "new-1", title: "New", status: "idle" };
    };
    const transport = {
        listSessions: async () => [], getSession: async () => null, subscribeSession: () => () => {},
        listModels: async () => [model], getDefaultModel: () => model.qualifiedName,
        listCreatableAgents: async () => [{ name: "builder", title: "Builder" }, { name: "tester", title: "Tester" }], listCreatableWorkflows: async () => [],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: true, hasAdminContributions: false }),
        createSession: create("generic"), createSessionForAgent: create("agent"),
        getToolsSandboxDefaults: async () => ({ enabled: server.enabled }),
        listToolsSandboxProfiles: async () => { server.reads += 1; return { enabled: server.enabled, profiles: server.types, defaults: { deployment: server.deployment, user: server.user, effective: server.user ?? server.deployment } }; },
        listToolsSandboxes: async () => ({ sandboxes: server.boxes }),
        getToolsSandbox: async () => ({ ...BOX, members: [] }),
        ...parts,
    };
    const store = createStore(appReducer, createInitialState({ mode: "web" }));
    const controller = new PilotSwarmUiController({ store, transport });
    return { server, created, controller, transport, store, modal: () => store.getState().ui.modal, tab: () => selectSandboxTab(store.getState()),
        html: () => renderToStaticMarkup(React.createElement(ModalLayer, { controller })) };
}
async function open(ui) {
    await ui.controller.openModelPicker();
    await ui.controller.confirmModal();
    await settle();
}

test("the line and the marks say where the selection comes from", async () => {
    for (const [defaults, name, mark] of [
        [{}, "Worker", "default"], [{ user: WORKER, deployment: LINUX }, "Worker", "your default"],
        [{ deployment: LINUX }, "Linux sandbox", "cluster default"], [{ user: { kind: "shared", sandboxId: "box" } }, "team-box", "your default"],
    ]) {
        const ui = setup(defaults);
        await open(ui);
        assert.deepEqual(ui.tab().line, { name, mark, warn: false, action: "Change" });
        assert.deepEqual(ui.tab().choices.filter((choice) => choice.mark).map((choice) => [choice.label, choice.mark]), [[name, mark]]);
        const other = ui.tab().choices.find((choice) => !choice.mark);
        await ui.controller.selectSandboxTabChoice(other.id);
        assert.deepEqual([ui.tab().line.name, ui.tab().line.mark], [other.label, "your choice"]);
    }
});

test("what the line shows is what the session gets, also when nobody touched it, and also if the default changes meanwhile", async () => {
    const ui = setup({ deployment: LINUX });
    await open(ui);
    ui.server.deployment = WORKER;
    await ui.controller.confirmModal();
    assert.deepEqual(ui.created, [["generic", LINUX]]);
});

test("the dialog does not wait for the list, and before it is there the server takes the default", async () => {
    let answer;
    const ui = setup({ listToolsSandboxProfiles: () => new Promise((resolve) => { answer = resolve; }) });
    await open(ui);
    assert.equal(ui.modal().type, "sessionAgentPicker");
    assert.deepEqual([ui.tab().status, ui.tab().line.name], ["loading", "Your default"]);
    answer({ enabled: true, profiles: [TYPE], defaults: { deployment: LINUX, user: null, effective: LINUX } });
    await settle();
    assert.equal(ui.tab().line.name, "Linux sandbox");

    const early = setup({ listToolsSandboxProfiles: () => new Promise(() => {}) });
    await open(early);
    await early.controller.confirmModal();
    assert.deepEqual(early.created, [["generic", undefined]]);
});

test("the agent, the search and the order stay when the list comes late", async () => {
    let answer;
    const ui = setup({ listToolsSandboxProfiles: () => new Promise((resolve) => { answer = resolve; }) });
    await open(ui);
    ui.controller.setAgentPickerQuery("test");
    const before = ui.modal();
    answer({ enabled: true, profiles: [TYPE], defaults: { deployment: LINUX, user: null, effective: LINUX } });
    await settle();
    const { sandbox: _old, ...agents } = before;
    const { sandbox: _new, ...agentsNow } = ui.modal();
    assert.deepEqual(agentsNow, agents);
});

test("a refusal about the sandbox opens the tab with the reason, the agent and the sandbox stay, and the list is new", async () => {
    const ui = setup();
    await open(ui);
    await ui.controller.selectSandboxTabChoice("shared:box");
    ui.store.dispatch({ type: "ui/modalSelection", index: ui.modal().items.findIndex((item) => item.agentName === "tester") });
    ui.server.refuse = refusal("SANDBOX_BUSY", "It is stopping.");
    await ui.controller.confirmModal();
    assert.deepEqual([ui.tab().isShown, ui.tab().details.label, ui.modal().items[ui.modal().selectedIndex].agentName, ui.modal().error.message], [true, "team-box", "tester", "It is stopping."]);
    assert.match(ui.html(), /role="alert".*It is stopping\..*role="tabpanel"/s);

    // It is gone now: the next refusal reads that, and nothing is selected.
    Object.assign(ui.server, { refuse: refusal("SANDBOX_DELETED"), boxes: [] });
    await ui.controller.confirmModal();
    assert.deepEqual([ui.tab().details, ui.tab().line.name], [null, "Please choose. The sandbox that you chose no longer exists."]);

    // Another choice takes the old reason away.
    await ui.controller.selectSandboxTabChoice("dedicated:linux");
    assert.equal(ui.modal().error, null);
    ui.server.refuse = null;
    await ui.controller.confirmModal();
    assert.deepEqual(ui.created.at(-1), ["agent", LINUX]);
    assert.equal(ui.modal(), null);
});

test("a choice made while the list is read again after a refusal stays", async () => {
    const ui = setup();
    await open(ui);
    await ui.controller.selectSandboxTabChoice("shared:box");
    ui.server.refuse = refusal("SANDBOX_BUSY");
    let answer;
    ui.transport.listToolsSandboxProfiles = () => new Promise((resolve) => { answer = resolve; });
    const refused = ui.controller.confirmModal();
    await settle();
    await ui.controller.selectSandboxTabChoice("dedicated:linux");
    answer({ enabled: true, profiles: [TYPE], defaults: { deployment: WORKER, user: null, effective: WORKER } });
    await refused;
    assert.equal(ui.tab().details.label, "Linux sandbox");
});

test("a refusal about something else comes back to the first tab", async () => {
    const ui = setup();
    await open(ui);
    ui.controller.showSessionDialogTab("sandbox");
    ui.server.refuse = refusal("RATE_LIMITED", "Too many requests.");
    await ui.controller.confirmModal();
    assert.deepEqual([ui.tab().isShown, ui.modal().error.message, ui.server.reads], [false, "Too many requests.", 1]);
});

test("a refused default selects nothing, although the list still has it", async () => {
    const ui = setup({ deployment: LINUX, listToolsSandboxProfiles: () => new Promise(() => {}) });
    await open(ui);
    ui.server.refuse = refusal("PROFILE_UNAVAILABLE");
    ui.transport.listToolsSandboxProfiles = async () => ({ enabled: true, profiles: [TYPE], defaults: { deployment: LINUX, user: null, effective: LINUX } });
    await ui.controller.confirmModal();
    assert.deepEqual([ui.tab().isShown, ui.tab().details, ui.tab().missing], [true, null, "The default sandbox is not available."]);
});

test("a refused default, and the list fails: Retry and Back still ask for a choice, also when the last provider is gone", async () => {
    for (const again of ["retry", "back"]) {
        const ui = setup({ deployment: LINUX, listToolsSandboxProfiles: () => new Promise(() => {}) });
        await open(ui);
        ui.server.refuse = refusal("PROFILE_UNAVAILABLE");
        ui.transport.listToolsSandboxProfiles = async () => { throw refusal("PROVIDER_UNAVAILABLE"); };
        await ui.controller.confirmModal();
        assert.equal(ui.tab().status, "error");
        ui.transport.getToolsSandboxCapabilities = () => ({ hasManagedProviders: false, hasAdminContributions: false });
        ui.transport.listToolsSandboxProfiles = async () => ({ enabled: true, profiles: [TYPE], defaults: { deployment: LINUX, user: null, effective: LINUX } });
        if (again === "retry") await ui.controller.retrySandboxTab();
        else { ui.controller.backInSessionDialog(); await ui.controller.confirmModal(); }
        assert.deepEqual([ui.tab().status, ui.tab().details, ui.tab().missing], ["ready", null, "The default sandbox is not available."]);
    }
});

test("the keys: on the tab Sandbox up and down select a sandbox, on the tab Agent an agent", async () => {
    const ui = setup();
    await open(ui);
    ui.controller.moveModalSelection(1);
    assert.deepEqual([ui.modal().selectedIndex, ui.tab().details.label], [1, "Worker"]);
    ui.controller.showSessionDialogTab("sandbox");
    ui.controller.moveModalSelection(1);
    assert.deepEqual([ui.modal().selectedIndex, ui.tab().details.label], [1, "Linux sandbox"]);
    ui.controller.moveModalSelection(-2);
    assert.equal(ui.tab().details.label, "team-box", "it goes round");
    await ui.controller.confirmModal();
    assert.deepEqual(ui.created, [["agent", { kind: "shared", sandboxId: "box" }]]);

    // Also when the search for an agent finds nothing.
    await open(ui);
    ui.controller.setAgentPickerQuery("no such agent");
    ui.controller.showSessionDialogTab("sandbox");
    ui.controller.moveModalSelection(1);
    assert.equal(ui.tab().details.label, "Linux sandbox");
});

test("the details: the texts of the provider, and what PilotSwarm knows", async () => {
    const ui = setup({ types: [TYPE, { ...TYPE, profileId: "plain", label: "Plain", whenToChoose: undefined, whatToExpect: undefined, idleTimeoutSeconds: null, supportsBackground: false, programs: [] }] });
    await open(ui);
    const { life, whenToChoose, whatToExpect, byProvider } = ui.tab().details;
    assert.deepEqual([life, byProvider, whatToExpect.length], ["Commands run on the Worker itself.", false, 3]);
    assert.match(whenToChoose, /^For questions, chats and quick work/);

    await ui.controller.selectSandboxTabChoice("dedicated:linux");
    const linux = ui.tab().details;
    assert.deepEqual([linux.byProvider, linux.whenToChoose, linux.whatToExpect], [true, TYPE.whenToChoose, TYPE.whatToExpect]);
    assert.deepEqual(linux.facts, [["Isolation", "A container of its own"], ["Stops", "After 1 hour without work. The next command starts it again"], ["Background commands", "Yes"], ["Programs", "git, node"]]);
    await ui.controller.selectSandboxTabChoice("dedicated:plain");
    ui.controller.showSessionDialogTab("sandbox");
    const plain = ui.html();
    assert.doesNotMatch(plain, /Choose it|What to expect/);
    assert.match(plain, /Only this session uses it\. It ends with the session\..*Only when you stop it/s);
});

test("with the flag off, the dialog is the same as without any sandbox provider", async () => {
    const off = setup({ enabled: false });
    const none = setup({ getToolsSandboxCapabilities: () => ({ hasManagedProviders: false }) });
    for (const ui of [off, none]) await open(ui);
    const { back: _a, ...first } = off.modal();
    const { back: _b, ...second } = none.modal();
    assert.deepEqual(first, second);
    assert.equal(off.html(), none.html());
    assert.doesNotMatch(off.html(), /[sS]andbox|tablist/);
    assert.match(off.html(), /Select agent for new session/);
    assert.equal(off.server.reads, 0, "no provider is asked");
});

test("without agents, the dialog opens at once for a person who has sandboxes, and never for another one", async () => {
    const never = () => new Promise(() => {});
    const agentless = { listCreatableAgents: async () => [] };
    const on = setup({ ...agentless, listToolsSandboxProfiles: never });
    await open(on);
    assert.deepEqual([on.modal().items.map((item) => item.title), on.tab().status, on.created], [["Generic Session"], "loading", []]);

    const off = setup({ ...agentless, enabled: false });
    await open(off);
    assert.deepEqual([off.modal(), off.created], [null, [["generic", undefined]]]);
    // Now it is known to be off: no question about a sandbox can hold the session back.
    off.transport.getToolsSandboxDefaults = never;
    await off.controller.openModelPicker();
    void off.controller.confirmModal();
    await settle();
    assert.equal(off.created.length, 2);
});

test("two quick clicks on Next: the first one does not count, so no session starts without the choice", async () => {
    const answers = [];
    const ui = setup({ deployment: LINUX, listCreatableAgents: async () => [], getToolsSandboxDefaults: () => new Promise((resolve) => { answers.push(resolve); }) });
    await ui.controller.openModelPicker();
    void ui.controller.confirmModal();
    void ui.controller.confirmModal();
    await settle();
    for (const answer of answers) {
        answer({ enabled: true });
        await settle();
        assert.deepEqual(ui.created, []);
    }
    assert.deepEqual([answers.length, ui.tab().line.name], [2, "Linux sandbox"]);
});

test("the flag was turned off meanwhile: the line and the tab say it, and the person chooses the Worker or cancels", async () => {
    for (const again of [false, true]) {
        const ui = setup({ deployment: LINUX });
        await open(ui);
        let answer;
        Object.assign(ui.server, { enabled: false, refuse: refusal("FEATURE_DISABLED", "Tool sandboxes are off.") });
        ui.transport.getToolsSandboxDefaults = () => new Promise((resolve) => { answer = resolve; });
        const refused = ui.controller.confirmModal();
        await settle();
        if (again) await ui.controller.selectSandboxTabChoice("shared:box");
        answer({ enabled: false });
        await refused;
        assert.deepEqual([ui.tab().isShown, ui.tab().choices.map((choice) => choice.label), ui.tab().details], [true, ["Worker"], null]);
        assert.deepEqual([ui.tab().line.name, ui.tab().line.warn], ["Please choose. Sandboxes are off for you now.", true]);
        assert.match(ui.html(), /Sandboxes are off for you now\. Choose the Worker, or cancel\./);
        ui.server.refuse = null;
        await ui.controller.confirmModal();
        assert.equal(ui.created.length, 1, "nothing starts before the choice");
        await ui.controller.selectSandboxTabChoice("worker");
        await ui.controller.confirmModal();
        assert.deepEqual(ui.created[1], ["generic", WORKER]);
    }
});

test("after a refusal about something else, the dialog reads what it had not finished reading", async () => {
    const list = { enabled: true, profiles: [TYPE], defaults: { deployment: LINUX, user: null, effective: LINUX } };
    let answer;
    let refuse;
    const ui = setup({ listToolsSandboxProfiles: () => new Promise((resolve) => { answer = resolve; }), createSession: () => new Promise((_resolve, reject) => { refuse = reject; }) });
    await open(ui);
    let creating = ui.controller.confirmModal();
    answer(list);
    await settle();
    ui.transport.listToolsSandboxProfiles = async () => list;
    refuse(refusal("BUDGET", "No budget."));
    await creating;
    assert.deepEqual([ui.modal().error.message, ui.tab().line.name], ["No budget.", "Linux sandbox"]);

    // The details of a Shared sandbox came while the dialog was closed.
    ui.transport.getToolsSandbox = () => new Promise((resolve) => { answer = resolve; });
    void ui.controller.selectSandboxTabChoice("shared:box");
    creating = ui.controller.confirmModal();
    answer({ ...BOX, members: [] });
    await settle();
    ui.transport.getToolsSandbox = async () => ({ ...BOX, members: [] });
    refuse(refusal("BUDGET", "No budget."));
    await creating;
    assert.equal(ui.tab().details.shared.summary.name, "team-box");
});

test("the sandbox's home says which one folder it can write", () => {
    const { folders } = formatToolsSandboxWorkspace({ folders: [
        { name: "home", readOnly: true, writableSubfolder: ".sandbox/aks" }, { name: "docs", readOnly: true }, { name: "work", readOnly: false },
    ] });
    assert.deepEqual(folders.map((folder) => folder.accessLabel), ["read-only, except .sandbox/aks", "read-only", "read-write"]);
});

test("an identity that takes no sandbox gets the Worker: the default does not apply, and a chosen sandbox blocks Create", async () => {
    const identities = [{ id: "cluster", label: "As Cluster", default: true }, { id: "me", label: "As Me", default: false, sandbox: false }];
    const start = async () => {
        const ui = setup({ user: LINUX, listBindableIdentities: async () => ({ identities }) });
        await open(ui);
        const identity = (selectedId) => ui.store.dispatch({ type: "ui/modal", modal: { ...ui.modal(), identity: { ...ui.modal().identity, selectedId } } });
        return { ...ui, identity };
    };
    const untouched = await start();
    assert.equal(untouched.tab().line.name, "Linux sandbox");
    untouched.identity("me");
    assert.deepEqual([untouched.tab().line.name, untouched.tab().line.mark, untouched.tab().block], ["Worker", "default", null]);
    await untouched.controller.confirmModal();
    assert.deepEqual(untouched.created, [["generic", WORKER]]);

    const chosen = await start();
    await chosen.controller.selectSandboxTabChoice("dedicated:linux");
    chosen.identity("me");
    assert.match(chosen.tab().block, /cannot use a sandbox/);
    await chosen.controller.confirmModal();
    assert.deepEqual(chosen.created, []);
    chosen.identity("cluster");
    await chosen.controller.confirmModal();
    assert.deepEqual(chosen.created, [["generic", LINUX]]);
});
