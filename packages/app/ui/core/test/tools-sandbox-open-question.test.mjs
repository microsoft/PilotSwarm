/**
 * What the portal shows and does about sandboxes is about the question that is open now: a late answer changes nothing else, a
 * default that is gone is not replaced by the Worker, and a confirmation acts on what the person saw.
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PilotSwarmUiController, appReducer, createInitialState, createStore, selectAdminConsole, selectSandboxTab } from "../src/index.js";
import * as sandboxAdmin from "../src/tools-sandbox-admin.js";
import { AdminToolsSandboxesPane } from "../../react/src/tools-sandbox-admin.js";
import { SandboxTabPanel } from "../../react/src/tools-sandbox-picker.js";

const WORKER = { kind: "null" };
const LINUX = { profileId: "linux", revision: "r1", label: "Linux", modes: ["dedicated", "shared"], available: true };
const box = (id, extra = {}) => ({ sandboxId: id, name: id, lifetime: "shared", profileId: "linux", profileRevision: "r1", state: "stopped", version: 1, boundSessionCount: 0, ...extra });
const model = { qualifiedName: "openai:gpt-5", providerId: "openai", modelName: "gpt-5" };
const down = () => Object.assign(new Error("Not reachable."), { code: "WORKSPACE_UNAVAILABLE", retryable: true });
const turns = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** Answers that the test gives when it wants: `ask` is the call, `answers[key]` its open promises in order. */
function byHand() {
    const answers = {};
    return { answers, ask: (key) => new Promise((resolve, reject) => { (answers[key] ??= []).push({ resolve, reject }); }) };
}

function setup({ sandboxes = [box("cart"), box("search")], defaults = {}, isAdmin = false, ...transportParts } = {}) {
    const calls = [];
    const profile = { provider: "entra", subject: "alice", displayName: "Alice", isAdmin };
    const { user = null, deployment = WORKER } = defaults;
    const transport = {
        listSessions: async () => [], getSession: async () => null, subscribeSession: () => () => {},
        listModels: async () => [model], getDefaultModel: () => model.qualifiedName,
        getModelsByProvider: () => [{ providerId: "openai", type: "openai", models: [model] }],
        listCreatableAgents: async () => [{ name: "builder", title: "Builder" }], listCreatableWorkflows: async () => [],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        getCurrentUserProfile: async () => profile,
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: true, hasAdminContributions: false }),
        createSession: async (options) => { calls.push(["createSession", options]); return { sessionId: "new-1", title: "New", status: "idle" }; },
        listToolsSandboxProfiles: async () => { calls.push(["profiles"]); return { enabled: true, profiles: [LINUX], defaults: { deployment, user, effective: user ?? deployment } }; },
        listToolsSandboxes: async () => ({ sandboxes }),
        getToolsSandbox: async (id) => ({ ...box(id), members: [] }),
        ...transportParts,
    };
    const store = createStore(appReducer, appReducer(createInitialState({ mode: "web" }), { type: "admin/profile/loaded", profile }));
    const controller = new PilotSwarmUiController({ store, transport });
    return {
        calls, controller, transport,
        modal: () => store.getState().ui.modal,
        admin: () => store.getState().admin.sandboxes,
        tab: () => selectSandboxTab(store.getState()),
        tabHtml: () => renderToStaticMarkup(React.createElement(SandboxTabPanel, { controller, view: selectSandboxTab(store.getState()) })),
        settingsHtml: () => renderToStaticMarkup(React.createElement(AdminToolsSandboxesPane, { controller, view: selectAdminConsole(store.getState()) })),
        select: (id) => controller.selectSandboxTabChoice(`shared:${id}`),
    };
}
async function newSession(ui) {
    await ui.controller.openModelPicker();
    await ui.controller.confirmModal();
    await turns();
}

// ── A default that is gone ──

for (const [name, defaults, sandboxes, words] of [
    ["a deleted Shared sandbox", { user: { kind: "shared", sandboxId: "build-box" } }, [], "Your default sandbox"],
    ["a Shared sandbox that is being deleted", { user: { kind: "shared", sandboxId: "build-box" } }, [box("build-box", { state: "deleting" })], "Your default sandbox"],
    ["a profile that the operator removed", { deployment: { kind: "dedicated", profileId: "old" } }, [], "The default sandbox"],
]) {
    test(`the default is ${name}: nothing is selected, and nothing starts until the person chooses`, async () => {
        const ui = setup({ defaults, sandboxes });
        await newSession(ui);
        assert.deepEqual([ui.tab().details, ui.tab().line.warn, ui.tab().line.name], [null, true, `Please choose. ${words} no longer exists.`]);
        assert.match(ui.tabHtml(), new RegExp(`${words} no longer exists\\. Choose one from the list\\.`));
        assert.doesNotMatch(ui.tabHtml(), /aria-checked="true"/);
        assert.equal(ui.tab().isShown, false);
        await ui.controller.confirmModal();
        assert.equal(ui.tab().isShown, true, "Create Session opens the tab");
        assert.equal(ui.calls.some(([op]) => op === "createSession"), false);

        ui.controller.moveModalSelection(1);
        assert.equal(ui.tab().details.label, "Worker", "the first arrow key goes to the first row");
        await ui.controller.confirmModal();
        assert.deepEqual(ui.calls.find(([op]) => op === "createSession")[1].toolsSandbox, WORKER);
    });
}

test("the default is gone and only the Worker is left: the person is asked all the same", async () => {
    const ui = setup({ defaults: { user: { kind: "shared", sandboxId: "build-box" } }, sandboxes: [] });
    ui.transport.listToolsSandboxProfiles = async () => ({ enabled: true, profiles: [], defaults: { deployment: WORKER, user: { kind: "shared", sandboxId: "build-box" }, effective: { kind: "shared", sandboxId: "build-box" } } });
    await newSession(ui);
    assert.deepEqual([ui.tab().choices.map(({ label }) => label), ui.tab().block], [["Worker"], "Choose a sandbox first."]);
});

test("a missing default with no agent catalog still gives the person a choice after a refused create", async () => {
    const ui = setup({
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: false }),
        listCreatableAgents: async () => [],
        createSession: async () => { throw Object.assign(new Error("Your default sandbox no longer exists."), { code: "SANDBOX_DELETED" }); },
    });
    await newSession(ui);
    assert.equal(ui.modal()?.type, "sessionAgentPicker");
    assert.equal(ui.modal().error.code, "SANDBOX_DELETED");
    assert.deepEqual([ui.tab().isShown, ui.tab().details, ui.tab().missing], [true, null, "The default sandbox is not available."]);
    assert.equal(ui.modal().sessionOptions.toolsSandbox, undefined);
});

test("without a provider Settings offers a way out only for an enabled, non-Worker default", async () => {
    const old = { kind: "dedicated", profileId: "old" };
    for (const [enabled, effective, visible] of [[true, old, true], [true, WORKER, false], [false, old, false]]) {
        const ui = setup({ sandboxes: [],
            getToolsSandboxCapabilities: () => ({ hasManagedProviders: false }),
            listToolsSandboxProfiles: async () => ({ enabled, profiles: [], defaults: { deployment: WORKER, user: old, effective } }),
        });
        await ui.controller.refreshAdminToolsSandboxes();
        const view = selectAdminConsole(ui.controller.getState());
        assert.equal(view.settingsTree.some(row => row.id === "sandboxes"), visible);
    }
});

test("Settings shows a default that is gone, so that the person can clear it", async () => {
    const ui = setup({ defaults: { user: { kind: "shared", sandboxId: "build-box" }, deployment: { kind: "dedicated", profileId: "old" } }, isAdmin: true });
    ui.controller.setAdminSection("sandboxes");
    await ui.controller.refreshAdminToolsSandboxes();
    assert.match(ui.settingsHtml(), /<option value="shared:build-box" selected="">No longer exists · Shared<\/option>/);
    assert.match(ui.settingsHtml(), /<option value="dedicated:old" selected="">No longer exists · old<\/option>/);

    const good = setup({ defaults: { user: { kind: "shared", sandboxId: "cart" } }, isAdmin: true });
    good.controller.setAdminSection("sandboxes");
    await good.controller.refreshAdminToolsSandboxes();
    assert.doesNotMatch(good.settingsHtml(), /No longer exists/);
});

// ── Late answers in the tab ──

test("a late answer about another sandbox leaves the error and Retry of the selected one", async () => {
    const { ask, answers } = byHand();
    const ui = setup({ getToolsSandbox: ask });
    await newSession(ui);
    void ui.select("cart");
    void ui.select("search");
    answers.search[0].reject(down());
    await turns();
    answers.cart[0].resolve({ ...box("cart"), members: [] });
    await turns();
    assert.equal(ui.tab().details.shared.error?.code, "WORKSPACE_UNAVAILABLE");
    assert.match(ui.tabHtml(), /Retry/);
    const again = ui.select("cart");
    assert.deepEqual([ui.tab().details.shared, answers.cart.length], [{ error: null, summary: null }, 2]);
    answers.cart[1].resolve({ ...box("cart"), members: [] });
    await again;
    assert.equal(ui.tab().details.shared.summary.loaded, true);
});

test("closing and reopening the dialog discards a late answer about the same sandbox", async () => {
    const { ask, answers } = byHand();
    const ui = setup({ getToolsSandbox: ask });
    await newSession(ui);
    const old = ui.select("cart");
    ui.controller.closeModal();
    await newSession(ui);
    const current = ui.select("cart");
    answers.cart[1].resolve({ ...box("cart"), members: [{ sessionId: "s1", membershipState: "active", activeCallCount: 2 }] });
    await current;
    answers.cart[0].resolve({ ...box("cart"), members: [] });
    await old;
    assert.equal(ui.tab().details.shared.summary.activeCallCount, 2);
});

test("a late error about another sandbox does not hide the details of the selected one", async () => {
    const { ask, answers } = byHand();
    const ui = setup({ getToolsSandbox: ask });
    await newSession(ui);
    void ui.select("cart");
    void ui.select("search");
    answers.search[0].resolve({ ...box("search"), members: [] });
    await turns();
    answers.cart[0].reject(down());
    await turns();
    assert.deepEqual([ui.tab().details.shared.error, ui.tab().details.shared.summary.loaded], [null, true]);
});

test("a late list changes nothing after Escape, after another dialog, or after a second question", async () => {
    for (const then of ["closeModal", "another dialog", "again"]) {
        const { ask, answers } = byHand();
        const ui = setup({ listToolsSandboxProfiles: async () => { throw down(); } });
        await newSession(ui);
        assert.equal(ui.tab().status, "error");
        ui.transport.listToolsSandboxProfiles = () => ask("profiles");
        void ui.controller.retrySandboxTab();
        await turns();
        if (then === "closeModal") ui.controller.closeModal();
        else if (then === "another dialog") ui.controller.dispatch({ type: "ui/modal", modal: { type: "help" } });
        else {
            void ui.controller.retrySandboxTab();
            await turns();
        }
        const before = ui.modal();
        answers.profiles[0].resolve({ enabled: true, profiles: [LINUX], defaults: { deployment: WORKER, user: null, effective: WORKER } });
        await turns();
        assert.equal(ui.modal(), before, then);
        if (then !== "again") continue;
        answers.profiles[1].resolve({ enabled: true, profiles: [LINUX], defaults: { deployment: WORKER, user: null, effective: WORKER } });
        await turns();
        assert.equal(ui.tab().status, "ready");
    }
});

// ── Late answers in Settings ──

test("another sandbox is inspected and its read fails: the details and buttons of the first one are gone", async () => {
    const ui = setup();
    ui.controller.setAdminSection("sandboxes");
    await ui.controller.refreshAdminToolsSandboxes();
    await ui.controller.inspectAdminToolsSandbox("cart");
    assert.match(ui.settingsHtml(), /aria-label="Sandbox details".*Delete cart/s);
    ui.transport.getToolsSandbox = async () => { throw down(); };
    await ui.controller.inspectAdminToolsSandbox("search");
    assert.deepEqual([ui.admin().selectedSandboxId, ui.admin().detail, ui.admin().detailError?.code], ["search", null, "WORKSPACE_UNAVAILABLE"]);
});

test("a refresh that removes the inspected sandbox closes its pending question", async () => {
    const { ask, answers } = byHand();
    const ui = setup({ getToolsSandbox: ask });
    await ui.controller.refreshAdminToolsSandboxes();
    const read = ui.controller.inspectAdminToolsSandbox("cart");
    ui.transport.listToolsSandboxes = async () => ({ sandboxes: [] });
    await ui.controller.refreshAdminToolsSandboxes();
    assert.deepEqual([ui.admin().selectedSandboxId, ui.admin().detailLoading], [null, false]);
    answers.cart[0].resolve({ ...box("cart"), members: [] });
    await read;
    assert.equal(ui.admin().detail, null);
});

test("two reads of one sandbox: the first one, answered last, does not bring old details back", async () => {
    const { ask, answers } = byHand();
    const ui = setup({ getToolsSandbox: ask });
    void ui.controller.inspectAdminToolsSandbox("cart");
    void ui.controller.inspectAdminToolsSandbox("cart");
    answers.cart[1].resolve({ ...box("cart", { version: 8 }), members: [] });
    await turns();
    answers.cart[0].resolve({ ...box("cart", { version: 7 }), members: [] });
    await turns();
    assert.equal(ui.admin().detail.version, 8);
});

test("\"Show deleted\" on and off again: the late list with the deleted ones does not come back", async () => {
    const { ask, answers } = byHand();
    const ui = setup({ listToolsSandboxes: ({ includeDeleted }) => ask(includeDeleted) });
    sandboxAdmin.setAdminToolsSandboxIncludeDeleted(ui.controller, true);
    sandboxAdmin.setAdminToolsSandboxIncludeDeleted(ui.controller, false);
    answers.false[0].resolve({ sandboxes: [box("cart")] });
    await turns();
    answers.true[0].resolve({ sandboxes: [box("cart"), box("old", { state: "deleted" })] });
    await turns();
    assert.deepEqual([ui.admin().includeDeleted, ui.admin().loading, ui.admin().list.map((row) => row.sandboxId)], [false, false, ["cart"]]);
});

test("a default is set while the list loads: the late list does not bring the old default back", async () => {
    const { ask, answers } = byHand();
    const CART = { kind: "shared", sandboxId: "cart" };
    const profiles = (user) => ({ enabled: true, profiles: [LINUX], defaults: { deployment: WORKER, user, effective: user ?? WORKER } });
    const ui = setup({ listToolsSandboxProfiles: () => ask("profiles"), setToolsSandboxDefault: async () => profiles(CART).defaults });
    void ui.controller.refreshAdminToolsSandboxes();
    void sandboxAdmin.setAdminToolsSandboxDefault(ui.controller, "user", CART);
    await turns();
    answers.profiles[0].resolve(profiles(null));
    await turns();
    assert.deepEqual(ui.admin().defaults.user, CART);
    answers.profiles[1].resolve(profiles(CART));
    await turns();
    assert.deepEqual([ui.admin().defaults.user, ui.admin().loading], [CART, false]);
});

// ── A confirmation acts on what the person saw ──

/** build-box had one session when the person asked, and has a second one since. */
function changingBox(kind) {
    const sent = [];
    const now = { version: 7, sessions: ["cart"] };
    const act = async (input) => {
        sent.push([input.version, Boolean(input.dryRun)]);
        if (input.version !== now.version) throw Object.assign(new Error(`Expected sandbox version ${input.version}, current version is ${now.version}.`), { code: "VERSION_CONFLICT", retryable: false });
        return { version: now.version, affectedSessions: now.sessions.map((sessionId) => ({ sessionId, membershipState: "active" })) };
    };
    const row = () => box("build-box", { version: now.version, boundSessionCount: now.sessions.length });
    const ui = setup({
        isAdmin: true, retireToolsSandbox: act, deleteToolsSandbox: act, detachToolsSandboxSession: act,
        listToolsSandboxes: async () => ({ sandboxes: [row()] }), getToolsSandbox: async () => ({ ...row(), members: [] }),
    });
    return { ui, sent, now, asked: { kind, sandboxId: "build-box", name: "build-box", version: 7, sessionId: "cart" } };
}

for (const kind of ["retire", "delete", "detach"]) {
    test(`${kind}: the sandbox changed after the question, so nothing happens and the person is asked again`, async () => {
        const { ui, sent, now, asked } = changingBox(kind);
        const { action } = await sandboxAdmin.askToolsSandboxAction(ui.controller, asked);
        Object.assign(now, { version: 8, sessions: ["cart", "search"] });
        // Settings reads the new version while the question is open.
        await ui.controller.refreshAdminToolsSandboxes();

        const first = await sandboxAdmin.confirmToolsSandboxAction(ui.controller, action);
        assert.equal(first.ok, false);
        assert.match(first.error.message, /This sandbox changed\. Nothing was done\./);
        assert.equal(first.action.version, 8);
        if (kind === "retire") assert.deepEqual(first.action.affectedSessions.map((one) => one.sessionId), ["cart", "search"]);
        assert.deepEqual(sent.filter(([, dryRun]) => !dryRun), [[7, false]]);

        assert.equal((await sandboxAdmin.confirmToolsSandboxAction(ui.controller, first.action)).ok, true);
        assert.deepEqual(sent.filter(([, dryRun]) => !dryRun), [[7, false], [8, false]]);
    });
}

test("New sandbox: a folder without its root is an error, not the default folders", () => {
    assert.match(sandboxAdmin.toolsSandboxFormWorkspace(" ", "cart").error.message, /Enter the workspace root/);
    assert.deepEqual(sandboxAdmin.toolsSandboxFormWorkspace("", " "), { workspace: null });
    assert.deepEqual(sandboxAdmin.toolsSandboxFormWorkspace(" git ", ""), { workspace: { root: "git" } });
    assert.deepEqual(sandboxAdmin.toolsSandboxFormWorkspace("git", "cart"), { workspace: { root: "git", folder: "cart" } });
});

// ── The flag is off ──

test("off: New session asks no provider, also for an administrator whose provider does not answer", async () => {
    const ui = setup({ isAdmin: true, getToolsSandboxDefaults: async () => ({ enabled: false, deployment: WORKER, user: null, effective: WORKER }) });
    ui.transport.listToolsSandboxProfiles = async () => { ui.calls.push(["profiles"]); throw down(); };
    await newSession(ui);
    assert.deepEqual([ui.modal()?.type, ui.tab()], ["sessionAgentPicker", null]);
    assert.deepEqual(ui.calls, []);
});
