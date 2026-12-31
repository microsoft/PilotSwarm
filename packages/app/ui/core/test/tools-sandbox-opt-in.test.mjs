/**
 * "Tool sandboxes" (feature flag sessions.tools_sandbox) in the shared UI: a person who did not turn it on
 * sees no tab "Sandbox" and no "My sandboxes", and the flag has a row only when the server has a sandbox provider.
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PilotSwarmUiController, appReducer, createInitialState, createStore, selectAdminConsole } from "../src/index.js";
import { FeatureFlagsPanel } from "../../react/src/feature-flags-panel.js";
import { AdminToolsSandboxesPane } from "../../react/src/tools-sandbox-admin.js";

const FLAG = "sessions.tools_sandbox";
const WORKER = { kind: "null" };
const PROFILE = { profileId: "p1", revision: "r1", label: "Node 24", modes: ["dedicated", "shared"], available: true };
const BOX = { sandboxId: "box-1", name: "build-box", lifetime: "shared", profileId: "p1", profileRevision: "r1", state: "stopped", version: 1, boundSessionCount: 0 };
const model = { qualifiedName: "openai:gpt-5", providerId: "openai", modelName: "gpt-5" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A server as the portal sees it. `server.enabled` is the person's flag; "older": a server that knows no flag and sends no field. */
function setup({ enabled = false, sandboxes = [], isAdmin = false, provider = true } = {}) {
    const server = { enabled, sandboxes, revision: 1 };
    const created = [];
    const profile = { provider: "entra", subject: "alice", displayName: "Alice", isAdmin };
    const flags = () => ({ flags: [{
        featureKey: FLAG, displayName: "Tool sandboxes", description: "Choose a sandbox.", revision: String(server.revision),
        defaultEnabled: false, defaultAllowUserOverride: true, cluster: null, user: null, effective: server.enabled === true,
        source: "default", supported: true,
    }] });
    const transport = {
        listSessions: async () => [], getSession: async () => null, subscribeSession: () => () => {},
        listModels: async () => [model], getDefaultModel: () => model.qualifiedName,
        getModelsByProvider: () => [{ providerId: "openai", type: "openai", models: [model] }],
        listCreatableAgents: async () => [{ name: "builder", title: "Builder" }], listCreatableWorkflows: async () => [],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        getCurrentUserProfile: async () => profile,
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: provider, hasAdminContributions: false }),
        createSession: async (options) => { created.push(options); return { sessionId: "new-1", title: "New", status: "idle" }; },
        listToolsSandboxProfiles: async () => ({
            ...(server.enabled === "older" ? {} : { enabled: server.enabled }),
            // An older server knows no flag and sends its profiles. An administrator always gets them.
            profiles: server.enabled === false && !isAdmin ? [] : [PROFILE],
            defaults: { deployment: WORKER, user: null, effective: WORKER },
        }),
        listToolsSandboxes: async () => ({ sandboxes: server.sandboxes }),
        getMyFeatureFlags: async () => flags(),
        setMyFeatureFlag: async (input) => {
            server.enabled = input.enabled;
            server.revision += 1;
            return { featureKey: FLAG, scope: "user", revision: String(server.revision), setting: { enabled: input.enabled } };
        },
    };
    const store = createStore(appReducer, appReducer(createInitialState({ mode: "web" }), { type: "admin/profile/loaded", profile }));
    const controller = new PilotSwarmUiController({ store, transport });
    return {
        server, created, controller, transport,
        modal: () => store.getState().ui.modal,
        admin: () => store.getState().admin,
        view: () => selectAdminConsole(store.getState()),
        navigation: () => selectAdminConsole(store.getState()).settingsTree.map((row) => row.id),
    };
}
async function pickModel(ui) {
    await ui.controller.openModelPicker();
    await ui.controller.confirmModal();
    for (let i = 0; i < 5; i += 1) await tick();
}

for (const [name, enabled] of [["is off", false], ["is not in the answer of an older server", "older"]]) {
    test(`no tab while the flag ${name}, also when the person has sandboxes, and the server chooses`, async () => {
        const ui = setup({ enabled, sandboxes: [BOX] });
        const answer = await ui.transport.listToolsSandboxProfiles();
        assert.deepEqual([Object.hasOwn(answer, "enabled"), answer.profiles.length], enabled === "older" ? [false, 1] : [true, 0]);
        await pickModel(ui);
        assert.deepEqual([ui.modal()?.type, ui.modal()?.sandbox], ["sessionAgentPicker", undefined]);
        await ui.controller.confirmModal();
        assert.equal(ui.created.length, 1);
        assert.equal(Object.hasOwn(ui.created[0], "toolsSandbox"), false);
    });
}

test("an administrator whose flag is off gets the profiles, but no tab", async () => {
    const ui = setup({ isAdmin: true, sandboxes: [BOX] });
    await pickModel(ui);
    assert.deepEqual([ui.modal()?.type, ui.modal()?.sandbox], ["sessionAgentPicker", undefined]);
});

test("while the flag is off, a sandbox list that fails does not bring the tab back", async () => {
    const ui = setup();
    ui.transport.listToolsSandboxes = async () => { throw Object.assign(new Error("down"), { code: "PROVIDER_UNAVAILABLE" }); };
    await pickModel(ui);
    assert.deepEqual([ui.modal()?.type, ui.modal()?.sandbox], ["sessionAgentPicker", undefined]);
});

const profileListFails = async () => { throw Object.assign(new Error("down"), { code: "PROVIDER_UNAVAILABLE", retryable: true }); };

test("a profile list that fails shows no tab when the flag was off at the last answer", async () => {
    const ui = setup();
    await pickModel(ui);
    ui.controller.closeModal();
    ui.transport.listToolsSandboxProfiles = profileListFails;
    await pickModel(ui);
    assert.deepEqual([ui.modal()?.type, ui.modal()?.sandbox], ["sessionAgentPicker", undefined]);
});

test("a profile list that fails shows its error when the flag was on, or is not known yet", async () => {
    for (const known of [true, false]) {
        const ui = setup({ enabled: true });
        if (known) {
            await pickModel(ui);
            ui.controller.closeModal();
        }
        assert.equal(ui.admin().sandboxes.enabled, known ? true : null);
        ui.transport.listToolsSandboxProfiles = profileListFails;
        await pickModel(ui);
        assert.deepEqual([ui.modal().sandbox.status, ui.modal().sandbox.error.code], ["error", "PROVIDER_UNAVAILABLE"]);
    }
});

test("the tab appears for the next session after the person turned the flag on, without a reload", async () => {
    const ui = setup();
    await pickModel(ui);
    assert.deepEqual([ui.modal()?.type, ui.modal()?.sandbox], ["sessionAgentPicker", undefined]);
    ui.controller.closeModal();

    await ui.controller.refreshFeatureFlags();
    await ui.controller.saveFeatureFlag(FLAG, { enabled: true });
    await tick();
    assert.equal(ui.admin().sandboxes.enabled, true);
    await pickModel(ui);
    assert.deepEqual(ui.modal().sandbox.choices.map((choice) => choice.kind), ["null", "dedicated"]);
});

test("the person turned the flag off in another tab: only the Worker is left, and the next try waits for the choice", async () => {
    for (const isAdmin of [false, true]) {
        const ui = setup({ enabled: true, isAdmin });
        await pickModel(ui);
        await ui.controller.selectSandboxTabChoice("dedicated:p1");
        ui.server.enabled = false;
        const create = ui.transport.createSession;
        ui.transport.createSession = async (options) => {
            assert.deepEqual(options.toolsSandbox, { kind: "dedicated", profileId: "p1" });
            throw Object.assign(new Error("Tool sandboxes are off."), { code: "FEATURE_DISABLED" });
        };
        await ui.controller.confirmModal();
        assert.deepEqual([ui.modal().sandbox.choices.map(({ label }) => label), ui.modal().sandbox.selectedId, ui.modal().error.code], [["Worker"], null, "FEATURE_DISABLED"]);
        ui.transport.createSession = create;
        await ui.controller.confirmModal();
        assert.equal(ui.created.length, 0);
        await ui.controller.selectSandboxTabChoice("worker");
        await ui.controller.confirmModal();
        assert.deepEqual(ui.created[0].toolsSandbox, { kind: "null" });
    }
});

test("a saved flag counts at once, also when the refresh after it fails", async () => {
    for (const [before, after] of [[true, false], [false, true]]) {
        const ui = setup({ enabled: before });
        await ui.controller.refreshAdminToolsSandboxes();
        await ui.controller.refreshFeatureFlags();
        assert.equal(ui.admin().sandboxes.enabled, before);
        ui.transport.listToolsSandboxProfiles = profileListFails;
        await ui.controller.saveFeatureFlag(FLAG, { enabled: after });
        await tick();
        assert.equal(ui.admin().sandboxes.enabled, after);
        await pickModel(ui);
        assert.equal(ui.modal().sandbox?.status, after ? "error" : undefined);
    }
});

test("\"My sandboxes\": hidden while the flag is off, shown while a sandbox that is not deleted remains", async () => {
    const without = setup();
    await without.controller.openAdminConsole();
    await tick();
    assert.equal(without.navigation().includes("mySandboxes"), false);

    const deletedOnly = setup({ sandboxes: [{ ...BOX, state: "deleted" }] });
    await deletedOnly.controller.openAdminConsole();
    await tick();
    assert.equal(deletedOnly.navigation().includes("mySandboxes"), false);

    const still = setup({ sandboxes: [BOX] });
    await still.controller.openAdminConsole();
    await tick();
    assert.equal(still.navigation().includes("mySandboxes"), true);

    const on = setup({ enabled: true });
    await on.controller.openAdminConsole();
    await tick();
    assert.equal(on.navigation().includes("mySandboxes"), true);

    // The page of an administrator holds the deployment default.
    const operator = setup({ isAdmin: true });
    await operator.controller.openAdminConsole();
    await tick();
    assert.equal(operator.navigation().includes("mySandboxes"), true);
});

test("the page says that the flag is off and offers no new sandbox and no personal default", async () => {
    const ui = setup({ sandboxes: [BOX], isAdmin: true });
    ui.controller.setAdminSection("sandboxes");
    await ui.controller.refreshAdminToolsSandboxes();
    for (const mobile of [false, true]) {
        const html = renderToStaticMarkup(React.createElement(AdminToolsSandboxesPane, { controller: ui.controller, view: ui.view(), mobile }));
        assert.match(html, /Tool sandboxes are off for you/);
        assert.match(html, /build-box/);
        assert.match(html, /aria-label="Deployment default sandbox".*value="dedicated:p1"/s);
        assert.doesNotMatch(html, /New sandbox|My default/);
    }
});

test("before the server said whether the flag is on, the page offers no new sandbox and does not say that it is off", async () => {
    const page = (ui) => renderToStaticMarkup(React.createElement(AdminToolsSandboxesPane, { controller: ui.controller, view: ui.view(), mobile: false }));
    const ui = setup({ enabled: true, isAdmin: true });
    ui.controller.setAdminSection("sandboxes");
    assert.equal(ui.admin().sandboxes.enabled, null);
    assert.doesNotMatch(page(ui), /New sandbox|My default|off for you/);
    await ui.controller.refreshAdminToolsSandboxes();
    assert.match(page(ui), /New sandbox.*My default/s);
    assert.doesNotMatch(page(ui), /off for you/);
});

test("the flag has a row only when the server has a sandbox provider, on desktop and phone", async () => {
    const ui = setup();
    await ui.controller.refreshFeatureFlags();
    for (const mobile of [false, true]) {
        const html = (hasSandboxProvider) => renderToStaticMarkup(React.createElement(FeatureFlagsPanel, {
            controller: ui.controller, features: ui.admin().features, isAdmin: false, mobile, hasSandboxProvider }));
        assert.match(html(true), /Tool sandboxes/);
        assert.doesNotMatch(html(false), /Tool sandboxes/);
    }
});
