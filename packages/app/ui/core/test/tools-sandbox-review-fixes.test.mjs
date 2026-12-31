/**
 * RED/GREEN regression tests for every finding in the Unit 6b Opus review
 * (B1, B2, M1-M11, m2, m6, m8, m9, m13).
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
    computeToolsSandboxWorkspaceRevision,
    validateToolsSandboxWorkspace,
} from "pilotswarm-sdk";

import {
    PilotSwarmUiController,
    appReducer,
    buildSharedSandboxPreJoinSummary,
    createInitialState,
    createStore,
    extractContributionRows,
    selectAdminConsole,
    selectAdminSandboxes,
    selectChatPaneChrome,
    selectSessionToolsSandbox,
    selectSandboxTab,
} from "../src/index.js";
import {
    AdminToolsSandboxesPane,
    SandboxTabPanel,
} from "../../react/src/index.js";

const CONTRACT_FOLDERS = [
    {
        name: "work",
        sourceRef: "src-work-cart",
        checkoutRef: "chk-cart-01",
        readOnly: false,
        required: true,
    },
    {
        name: "git-objects-cart",
        sourceRef: "src-git-objects-cart",
        checkoutRef: null,
        readOnly: true,
        required: true,
    },
];

const CONTRACT_WORKSPACE = validateToolsSandboxWorkspace({
    workspaceRef: "ws-box-42",
    revision: computeToolsSandboxWorkspaceRevision({ folders: CONTRACT_FOLDERS }),
    folders: CONTRACT_FOLDERS,
    workingDirectory: { folder: "work", relativePath: "cart" },
});

const CONTRACT_WORKSPACE_NULL_DIR = validateToolsSandboxWorkspace({
    workspaceRef: "ws-box-43",
    revision: computeToolsSandboxWorkspaceRevision({ folders: CONTRACT_FOLDERS }),
    folders: CONTRACT_FOLDERS,
    workingDirectory: null,
});

const PROFILE_NODE24 = {
    profileId: "p17",
    revision: "rev-1",
    label: "Build West · Node 24",
    accessSummary: "Authorized workspace folders",
    modes: ["dedicated", "shared"],
    available: true,
    programs: ["node", "git"],
    supportsBackground: true,
};

const SANDBOX_SUMMARY = {
    sandboxId: "box-42",
    name: "build-box",
    lifetime: "shared",
    profileId: "p17",
    profileRevision: "rev-1",
    state: "stopped",
    version: 3,
    workspaceRef: "ws-box-42",
    workspaceRevision: CONTRACT_WORKSPACE.revision,
    boundSessionCount: 2,
    pendingCleanupCount: 0,
    retiredAt: null,
    createdAt: "2026-12-16T08:00:00.000Z",
    updatedAt: "2026-12-16T08:10:00.000Z",
    owner: { by: "a person", name: "Ana" },
};

const SANDBOX_DETAIL = {
    ...SANDBOX_SUMMARY,
    profile: PROFILE_NODE24,
    workspace: CONTRACT_WORKSPACE,
    members: [
        { sessionId: "bbbb0000-0000-4000-8000-000000000001", lifetimeId: "life-1", membershipState: "active", activeCallCount: 1, hasWriterLease: true },
        { sessionId: "bbbb0000-0000-4000-8000-000000000002", lifetimeId: "life-2", membershipState: "active", activeCallCount: 0, hasWriterLease: false },
    ],
    boundSessionIds: [
        "bbbb0000-0000-4000-8000-000000000001",
        "bbbb0000-0000-4000-8000-000000000002",
    ],
    pendingCleanup: { count: 0, scopes: [] },
};

function makeController(overrides = {}) {
    const calls = [];
    const sessions = Array.isArray(overrides.sessions) ? [...overrides.sessions] : [];
    const model = { qualifiedName: "openai:gpt-5", providerId: "openai", modelName: "gpt-5" };
    const transport = {
        listSessions: async () => sessions,
        getSession: async (id) => sessions.find((s) => s.sessionId === id) || null,
        subscribeSession: () => () => {},
        listModels: async () => [model],
        getDefaultModel: () => "openai:gpt-5",
        getModelsByProvider: () => [{ providerId: "openai", type: "openai", models: [model] }],
        listCreatableAgents: async () => [{ name: "builder", title: "Builder", description: "Builds code" }],
        listCreatableWorkflows: async () => [],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        getCurrentUserProfile: async () => ({ provider: "entra", subject: "ana-1", displayName: "Ana", isAdmin: overrides._isAdmin === true }),
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: true, hasAdminContributions: false }),
        createSession: async (opts = {}) => {
            calls.push(["createSession", opts]);
            return { sessionId: "new-1", title: "New", status: "idle" };
        },
        createSessionForAgent: async (agentName, opts = {}) => {
            calls.push(["createSessionForAgent", agentName, opts]);
            return { sessionId: "new-a1", agentId: agentName, title: agentName, status: "idle" };
        },
        listToolsSandboxProfiles: async (opts = {}) => {
            calls.push(["listToolsSandboxProfiles", opts]);
            return {
                enabled: true,
                profiles: [PROFILE_NODE24],
                defaults: { deployment: { kind: "null" }, user: null, effective: { kind: "null" } },
            };
        },
        listToolsSandboxes: async (opts = {}) => {
            calls.push(["listToolsSandboxes", opts]);
            return { sandboxes: [SANDBOX_SUMMARY] };
        },
        getToolsSandbox: async (id) => {
            calls.push(["getToolsSandbox", id]);
            return SANDBOX_DETAIL;
        },
        getToolsSandboxDefaults: async () => {
            calls.push(["getToolsSandboxDefaults"]);
            return { deployment: { kind: "null" }, user: null, effective: { kind: "null" } };
        },
        listAdminContributions: async () => {
            calls.push(["listAdminContributions"]);
            return { contributions: [] };
        },
        ...overrides,
    };
    delete transport.sessions;
    const isAdmin = overrides._isAdmin === true;
    delete transport._isAdmin;
    const viewer = overrides._viewer || { provider: "entra", subject: "ana-1", displayName: "Ana" };
    delete transport._viewer;
    let initial = createInitialState({ mode: "web" });
    initial = appReducer(initial, {
        type: "auth/context",
        auth: { principal: viewer, authorization: { allowed: true, role: isAdmin ? "admin" : "user" } },
    });
    initial = appReducer(initial, {
        type: "admin/profile/loaded",
        profile: { ...viewer, isAdmin },
    });
    if (sessions.length > 0) {
        initial = appReducer(initial, { type: "sessions/loaded", sessions });
    }
    const store = createStore(appReducer, initial);
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, calls };
}

/** New session, as far as the last dialog, with the list of sandboxes in it. */
async function openDialog(controller) {
    await controller.openModelPicker();
    await controller.confirmModal();
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ── B1: Contract workspace shape renders without crashing and preserves readOnly ──

test("B1: the tab Sandbox and AdminToolsSandboxesPane render SDK contract workspace without throwing", async () => {
    const summary = buildSharedSandboxPreJoinSummary(SANDBOX_SUMMARY, SANDBOX_DETAIL);
    assert.equal(summary.loaded, true);
    assert.equal(summary.checkout, "work/cart");
    assert.deepEqual(
        summary.folders.map((f) => [f.name, f.readOnly, f.accessLabel]),
        [["work", false, "read-write"], ["git-objects-cart", true, "read-only"]],
    );

    const nullDirSummary = buildSharedSandboxPreJoinSummary(SANDBOX_SUMMARY, {
        ...SANDBOX_DETAIL,
        workspace: CONTRACT_WORKSPACE_NULL_DIR,
    });
    assert.equal(nullDirSummary.checkout, "work");
    assert.equal(nullDirSummary.folders[1].accessLabel, "read-only");

    const { controller, store } = makeController({
        sessions: [
            { sessionId: "bbbb0000-0000-4000-8000-000000000001", title: "Fix totals", status: "idle", createdAt: 1, updatedAt: 2 },
            { sessionId: "bbbb0000-0000-4000-8000-000000000002", title: "Review totals", status: "idle", createdAt: 1, updatedAt: 3 },
        ],
    });
    await openDialog(controller);
    await controller.selectSandboxTabChoice("shared:box-42");
    const pickerHtml = renderToStaticMarkup(React.createElement(SandboxTabPanel, { controller, view: selectSandboxTab(store.getState()) }));
    assert.match(pickerHtml, /work\/cart/);
    assert.match(pickerHtml, /read-only/);
    assert.doesNotMatch(pickerHtml, /\[object Object\]/);
    // M4: the members have their titles
    assert.match(pickerHtml, /Fix totals/);
    assert.match(pickerHtml, /Review totals/);
    // m2: radiogroup / radio roles
    assert.match(pickerHtml, /role="radiogroup"/);
    assert.match(pickerHtml, /role="radio"/);

    // Inspect in Admin must also render contract workspace without throwing
    controller.setAdminSection("sandboxes");
    await controller.refreshAdminToolsSandboxes();
    await controller.inspectAdminToolsSandbox("box-42");
    const adminView = selectAdminConsole(store.getState());
    const adminHtml = renderToStaticMarkup(React.createElement(AdminToolsSandboxesPane, { controller, view: adminView }));
    assert.match(adminHtml, /work\/cart/);
    assert.match(adminHtml, /Fix totals/);
    assert.match(adminHtml, /Review totals/);
    // M7: no Version row, no duplicated "rev rev-1", no opaque ws-box-42 in main table
    assert.doesNotMatch(adminHtml, />Version</);
    assert.doesNotMatch(adminHtml, /rev rev-1/);
});

// ── B2: No managed provider => zero extra requests; PORTAL_AUTH_REQUIRED skips; transient error never blocks Worker ──

test("B2: no managed provider registered: no tab and zero extra requests", async () => {
    const { controller, store, calls } = makeController({
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: false, hasAdminContributions: false }),
    });
    await openDialog(controller);

    assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker");
    assert.equal(selectSandboxTab(store.getState()), null);
    assert.equal(calls.some(([op]) => op === "listToolsSandboxProfiles" || op === "listToolsSandboxes"), false);
});

test("B2: PORTAL_AUTH_REQUIRED (auth disabled) gives no tab, so Worker session creation works", async () => {
    const { controller, store, calls } = makeController({
        listToolsSandboxProfiles: async () => {
            calls.push(["listToolsSandboxProfiles"]);
            throw Object.assign(new Error("An authenticated principal is required."), { code: "PORTAL_AUTH_REQUIRED" });
        },
    });
    await openDialog(controller);

    assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker");
    assert.equal(selectSandboxTab(store.getState()), null);
    await controller.confirmModal();
    const createCall = calls.find(([op]) => op === "createSession");
    assert.ok(createCall);
    assert.equal(createCall[1].toolsSandbox, undefined);
});

test("B2: a list that cannot be read does not stop the person: the session gets the default of the server", async () => {
    const { controller, store, calls } = makeController({
        listToolsSandboxProfiles: async () => {
            throw Object.assign(new Error("Provider unreachable."), { code: "PROVIDER_UNAVAILABLE", retryable: true });
        },
    });
    await openDialog(controller);
    const view = selectSandboxTab(store.getState());
    assert.deepEqual([view.status, view.error.code, view.line.warn, view.block], ["error", "PROVIDER_UNAVAILABLE", true, null]);
    assert.match(renderToStaticMarkup(React.createElement(SandboxTabPanel, { controller, view })), /cannot be read.*Provider unreachable.*Retry.*It gets your default sandbox/s);
    await controller.confirmModal();
    assert.equal(Object.hasOwn(calls.find(([op]) => op.startsWith("createSession")).at(-1), "toolsSandbox"), false);
});

// ── M1 & M9: Worker session hides Sandbox row; non-owner viewer never sees another person's sandbox name ──

test("M1 & M9: Worker hides Sandbox row, Dedicated uses profile label, and read-only non-owner never sees sandboxName", async () => {
    const anaOwner = { provider: "entra", subject: "ana-1", displayName: "Ana" };
    const benViewer = { provider: "entra", subject: "ben-2", displayName: "Ben" };
    const sharedSession = {
        sessionId: "s-shared",
        title: "Fix totals",
        status: "idle",
        model: "openai:gpt-5",
        owner: anaOwner,
        createdAt: 1,
        updatedAt: 2,
        toolsSandbox: {
            selection: { kind: "shared", sandboxId: "box-42" },
            kind: "shared",
            sandboxId: "box-42",
            sandboxName: "build-box",
            providerId: "proc",
            profileId: "p17",
            profileRevision: "rev-1",
            computeState: "running",
            membershipState: "active",
           
        },
    };
    const dedicatedSession = {
        sessionId: "s-ded",
        title: "Build",
        status: "idle",
        model: "openai:gpt-5",
        owner: anaOwner,
        createdAt: 1,
        updatedAt: 3,
        toolsSandbox: {
            selection: { kind: "dedicated", profileId: "p17" },
            kind: "dedicated",
            sandboxId: "ded-1",
            sandboxName: null,
            providerId: "proc",
            profileId: "p17",
            profileRevision: "rev-1",
            computeState: "running",
            membershipState: "active",
           
        },
    };
    const workerSession = {
        sessionId: "s-worker",
        title: "Worker chat",
        status: "idle",
        model: "openai:gpt-5",
        owner: anaOwner,
        createdAt: 1,
        updatedAt: 4,
        toolsSandbox: {
            selection: { kind: "null" },
            kind: "null",
            sandboxId: null,
            sandboxName: null,
            providerId: null,
            profileId: null,
            profileRevision: null,
            computeState: null,
            membershipState: "active",
           
        },
    };

    // Ben viewing Ana's shared session must NEVER see "build-box"
    const benCtx = makeController({ _viewer: benViewer, sessions: [sharedSession, workerSession] });
    benCtx.store.dispatch({ type: "sessions/selected", sessionId: "s-shared" });
    const benInfo = selectSessionToolsSandbox(benCtx.store.getState(), "s-shared");
    assert.equal(benInfo.label, "Shared");
    assert.equal(benInfo.sandboxName, null);
    const benChrome = selectChatPaneChrome(benCtx.store.getState());
    assert.equal(benChrome.titleRight.some((r) => /build-box/i.test(r.text)), false);

    // Worker session has showInDetails === false (M1)
    const workerInfo = selectSessionToolsSandbox(benCtx.store.getState(), "s-worker");
    assert.equal(workerInfo.showInDetails, false);

    // Ana sees profile label ("Build West · Node 24") on Dedicated session when profiles are loaded (M7)
    const anaCtx = makeController({ _viewer: anaOwner, sessions: [dedicatedSession] });
    await anaCtx.controller.refreshAdminToolsSandboxes();
    const dedInfo = selectSessionToolsSandbox(anaCtx.store.getState(), "s-ded");
    assert.equal(dedInfo.label, "Dedicated · Build West · Node 24");
});

// ── M2 & m13: Create refusal keeps agent picker open with choices preserved; non-sandbox errors keep original wording ──

test("M2 & m13: create refusal keeps sessionAgentPicker open with coded refusal and choices; non-sandbox errors keep plain message", async () => {
    const { controller, store } = makeController({
        createSession: async () => {
            throw Object.assign(new Error("Named sandbox was deleted."), { code: "NOT_FOUND" });
        },
    });
    await openDialog(controller);
    await controller.selectSandboxTabChoice("shared:box-42");

    await controller.confirmModal(); // attempts createSession -> refused
    const modal = store.getState().ui.modal;
    assert.equal(modal?.type, "sessionAgentPicker", "picker must stay open on create refusal");
    assert.equal(modal.error?.code, "NOT_FOUND");
    assert.equal(modal.sandbox.selectedId, "shared:box-42");

    // Non-sandbox coded error preserves plain message without "CODE: " prefix (m13)
    const other = makeController({
        createSession: async () => {
            throw Object.assign(new Error("Too many requests"), { code: "RATE_LIMITED" });
        },
    });
    await other.controller.createSession({});
    assert.equal(other.store.getState().ui.statusText, "Too many requests");
});

// ── M3: Refresh re-inspects selected sandbox so confirm never resends stale version ──

test("M3: refreshAdminToolsSandboxes refreshes open detail so latest version is always current", async () => {
    let currentVersion = 3;
    const { controller, store } = makeController({
        listToolsSandboxes: async () => ({
            sandboxes: [{ ...SANDBOX_SUMMARY, version: currentVersion }],
        }),
        getToolsSandbox: async () => ({ ...SANDBOX_DETAIL, version: currentVersion }),
    });
    await controller.refreshAdminToolsSandboxes();
    await controller.inspectAdminToolsSandbox("box-42");
    assert.equal(selectAdminSandboxes(store.getState()).detail.version, 3);

    currentVersion = 5;
    await controller.refreshAdminToolsSandboxes();
    assert.equal(selectAdminSandboxes(store.getState()).detail.version, 5);
});

// ── M5: no invented facts about a Shared sandbox ──

test("M5: a Shared sandbox shows no facts before they are read, and Create Session does not wait for them", async () => {
    const { controller, store, calls } = makeController({ getToolsSandbox: () => new Promise(() => {}) });
    await openDialog(controller);
    void controller.selectSandboxTabChoice("shared:box-42");
    const view = selectSandboxTab(store.getState());
    assert.deepEqual([view.details.shared, view.block], [{ error: null, summary: null }, null]);
    await controller.confirmModal();
    assert.deepEqual(calls.find(([op]) => op.startsWith("createSession")).at(-1).toolsSandbox, { kind: "shared", sandboxId: "box-42" });

    const failed = makeController({
        getToolsSandbox: async () => {
            throw Object.assign(new Error("Workspace unreachable"), { code: "WORKSPACE_UNAVAILABLE", retryable: true });
        },
    });
    await openDialog(failed.controller);
    await failed.controller.selectSandboxTabChoice("shared:box-42");
    const { shared } = selectSandboxTab(failed.store.getState()).details;
    assert.deepEqual([shared.summary, shared.error.code], [null, "WORKSPACE_UNAVAILABLE"]);
});

// ── M8 & m8: extractContributionRows respects outputSchema declared array key ──

test("m8: extractContributionRows reads outputSchema declared array property instead of guessing", () => {
    const schema = {
        type: "object",
        properties: {
            warnings: { type: "array", items: { type: "string" } },
            destinations: { type: "array", items: { type: "object" } },
        },
    };
    const result = {
        warnings: ["ignored"],
        destinations: [{ destId: "d1", name: "Build West" }],
    };
    assert.deepEqual(extractContributionRows(result, schema), [{ destId: "d1", name: "Build West" }]);
});

// ── M10: Admin open fires zero sandbox requests; section hidden when nothing to show; no redundant getToolsSandboxDefaults ──

test("M10: openAdminConsole fires zero sandbox requests, hides Sandboxes when unconfigured, and skips redundant getToolsSandboxDefaults", async () => {
    const emptyCtx = makeController({
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: false, hasAdminContributions: false }),
    });
    await emptyCtx.controller.openAdminConsole();
    assert.equal(emptyCtx.calls.some(([op]) => op.includes("Sandbox") || op.includes("Contribution")), false);
    assert.equal(selectAdminConsole(emptyCtx.store.getState()).settingsTree.some((r) => r.id === "sandboxes"), false);

    const activeCtx = makeController({
        _isAdmin: true,
        getToolsSandboxCapabilities: () => ({ hasManagedProviders: true, hasAdminContributions: false }),
    });
    await activeCtx.controller.openAdminConsole();
    assert.equal(activeCtx.calls.some(([op]) => op.includes("Sandbox") || op.includes("Contribution")), false);
    assert.equal(selectAdminConsole(activeCtx.store.getState()).settingsTree.some((r) => r.id === "sandboxes"), true);

    activeCtx.controller.setAdminSection("sandboxes");
    await activeCtx.controller.refreshAdminToolsSandboxes();
    assert.equal(activeCtx.calls.some(([op]) => op === "listToolsSandboxProfiles"), true);
    assert.equal(activeCtx.calls.some(([op]) => op === "getToolsSandboxDefaults"), false, "defaults already arrive on listToolsSandboxProfiles");
});

// ── M11: Sandboxes of my sessions derived from owned managed sessions ──

test("M11: selectAdminSandboxes exposes Sandboxes of my sessions from owned managed sessions", () => {
    const ana = { provider: "entra", subject: "ana-1", displayName: "Ana" };
    const { store } = makeController({
        _viewer: ana,
        sessions: [
            {
                sessionId: "s1",
                title: "Fix totals",
                status: "running",
                owner: ana,
                createdAt: 1,
                updatedAt: 2000,
                toolsSandbox: { selection: { kind: "shared", sandboxId: "box-42" }, kind: "shared", sandboxId: "box-42", sandboxName: "build-box", profileId: "p17", computeState: "running", membershipState: "active" },
            },
            {
                sessionId: "s2",
                title: "Worker chat",
                status: "idle",
                owner: ana,
                createdAt: 1,
                updatedAt: 1000,
                toolsSandbox: { selection: { kind: "null" }, kind: "null", sandboxId: null, sandboxName: null, profileId: null, computeState: null, membershipState: "active" },
            },
        ],
    });
    const sb = selectAdminSandboxes(store.getState());
    assert.equal(sb.sessionSandboxes.length, 1);
    assert.equal(sb.sessionSandboxes[0].title, "Fix totals");
    assert.equal(sb.sessionSandboxes[0].sandboxLabel, "Shared · build-box");
});

// ── Round 2 RED regressions: NB2, NB8, NB9 and NB10 ──

test("NB2: agent picker closes immediately on confirm while createSession is in flight, and reopens with refusal on failure", async () => {
    let resolveCreate;
    const createPromise = new Promise((r) => { resolveCreate = r; });
    const { controller, store } = makeController({
        createSession: () => createPromise,
    });
    await openDialog(controller);
    assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker");

    const confirmPending = controller.confirmModal();
    // Exact main behavior: dialog closes immediately, never looks frozen during create.
    assert.equal(store.getState().ui.modal, null, "sessionAgentPicker must close immediately while create is pending");

    resolveCreate({ sessionId: "s-fast", title: "Fast", status: "idle" });
    await confirmPending;
    assert.equal(store.getState().ui.modal, null);

    // Without an agent, the dialog opens for the sandbox, and a refusal comes back to it.
    const noAgent = makeController({
        listCreatableAgents: async () => [],
        createSession: async () => {
            throw Object.assign(new Error("Profile unavailable."), { code: "PROFILE_UNAVAILABLE" });
        },
    });
    await openDialog(noAgent.controller);
    assert.deepEqual(noAgent.store.getState().ui.modal.items.map((item) => item.title), ["Generic Session"]);
    await noAgent.controller.selectSandboxTabChoice("dedicated:p17");
    await noAgent.controller.confirmModal();
    const reopened = noAgent.store.getState().ui.modal;
    assert.deepEqual([reopened?.type, reopened.tab, reopened.sandbox.selectedId, reopened.error?.code], ["sessionAgentPicker", "sandbox", "dedicated:p17", "PROFILE_UNAVAILABLE"]);
});

test("NB8: non-sandbox generic HTTP error codes (INVALID_INPUT/FORBIDDEN/NOT_FOUND) keep plain create wording", async () => {
    const { controller, store } = makeController({
        createSession: async () => {
            throw Object.assign(new Error("Missing model permission."), { code: "FORBIDDEN" });
        },
    });
    await controller.createSession({});
    assert.equal(store.getState().ui.statusText, "Missing model permission.");
});

test("NB9 & NB10: Available profiles uses available/unavailable (not ready), and deleted detached members render 'Deleted session'", async () => {
    const detailWithDeleted = {
        ...SANDBOX_DETAIL,
        members: [
            { sessionId: "dead0000-0000-4000-8000-000000000099", membershipState: "detached", activeCallCount: 0, hasWriterLease: false },
            { sessionId: "bbbb0000-0000-4000-8000-000000000002", membershipState: "active", activeCallCount: 0, hasWriterLease: false },
        ],
    };
    const { controller, store } = makeController({
        sessions: [
            { sessionId: "bbbb0000-0000-4000-8000-000000000002", title: "Review totals", status: "idle", createdAt: 1, updatedAt: 3 },
        ],
        getToolsSandbox: async () => detailWithDeleted,
    });
    controller.setAdminSection("sandboxes");
    await controller.refreshAdminToolsSandboxes();
    await controller.inspectAdminToolsSandbox("box-42");
    const html = renderToStaticMarkup(React.createElement(AdminToolsSandboxesPane, {
        controller,
        view: selectAdminConsole(store.getState()),
    }));
    assert.match(html, /Deleted session/);
    assert.doesNotMatch(html, />dead0000</);
    assert.match(html, />available</);
    assert.doesNotMatch(html, />ready</);
});

// ── Round 3 polish RED regression (r3-2) ──

test("r3-2: reopened picker after a failed create does not replace another dialog opened in the meantime", async () => {
    let rejectCreate;
    const ctx = makeController({ createSession: () => new Promise((_, reject) => { rejectCreate = reject; }) });
    await openDialog(ctx.controller);
    const pending = ctx.controller.confirmModal();
    assert.equal(ctx.store.getState().ui.modal, null);
    // User opens another modal while createSession is in flight
    ctx.store.dispatch({ type: "ui/modal", modal: { type: "rename", sessionId: "s1", value: "Other" } });
    rejectCreate(Object.assign(new Error("Sandbox busy"), { code: "SANDBOX_BUSY", retryable: true }));
    await pending;
    assert.equal(ctx.store.getState().ui.modal?.type, "rename");
});

// ── A Windows profile that this person has no folder for ──

const WINDOWS_DEV = {
    ...PROFILE_NODE24,
    profileId: "win-dev",
    label: "Windows Dev",
    accessSummary: "Your Windows folder",
    programs: ["pwsh"],
    available: false,
    unavailableReason: "No Windows folder is set up for this account. Ask the operator.",
};

/** A controller for Bob, who has no Windows folder. `effective` is the sandbox that his new sessions use by default. */
const makeControllerForBob = (effective = { kind: "null" }, overrides = {}) => makeController({
    listToolsSandboxProfiles: async () => ({
        enabled: true,
        profiles: [PROFILE_NODE24, WINDOWS_DEV],
        defaults: { deployment: { kind: "null" }, user: effective.kind === "null" ? null : effective, effective },
    }),
    ...overrides,
});
const shownText = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const shownTab = ({ controller, store }) => {
    const view = selectSandboxTab(store.getState());
    return { ...view, text: shownText(renderToStaticMarkup(React.createElement(SandboxTabPanel, { controller, view }))) };
};

test("the tab shows why this person cannot use a type, and Create Session is off while it is selected", async () => {
    const bob = makeControllerForBob();
    const { controller, store, calls } = bob;
    await openDialog(controller);
    assert.deepEqual([shownTab(bob).details.label, shownTab(bob).block], ["Worker", null]);
    assert.match(shownTab(bob).text, /Windows Dev Your Windows folder not available/);

    await controller.selectSandboxTabChoice("dedicated:win-dev");
    assert.equal(shownTab(bob).block, WINDOWS_DEV.unavailableReason);
    assert.match(shownTab(bob).text, /No Windows folder is set up for this account\. Ask the operator\./);
    await controller.confirmModal();
    assert.equal(store.getState().ui.modal?.type, "sessionAgentPicker");
    assert.equal(store.getState().ui.statusText, WINDOWS_DEV.unavailableReason);
    assert.equal(calls.some(([op]) => op.startsWith("createSession")), false);

    await controller.selectSandboxTabChoice("dedicated:p17");
    await controller.confirmModal();
    assert.deepEqual(calls.find(([op]) => op.startsWith("createSession")).at(-1).toolsSandbox, { kind: "dedicated", profileId: "p17" });
});

test("a default that this person cannot use selects nothing, and nothing starts until he chooses", async () => {
    const bob = makeControllerForBob({ kind: "dedicated", profileId: "win-dev" });
    const { controller, calls } = bob;
    await openDialog(controller);
    assert.deepEqual([shownTab(bob).details, shownTab(bob).line.name], [null, "Please choose. Your default sandbox is not available."]);
    await controller.confirmModal();
    assert.deepEqual([shownTab(bob).isShown, calls.some(([op]) => op.startsWith("createSession"))], [true, false]);
    await controller.selectSandboxTabChoice("worker");
    await controller.confirmModal();
    assert.deepEqual(calls.find(([op]) => op.startsWith("createSession")).at(-1).toolsSandbox, { kind: "null" });
});

test("the Sandboxes pane shows the same reason, and an administrator can still make that profile the deployment default", async () => {
    const { controller, store } = makeControllerForBob(undefined, { _isAdmin: true });
    controller.setAdminSection("sandboxes");
    await controller.refreshAdminToolsSandboxes();
    for (const mobile of [false, true]) {
        const html = renderToStaticMarkup(React.createElement(AdminToolsSandboxesPane, { controller, view: selectAdminConsole(store.getState()), mobile }));
        assert.match(shownText(html), /No Windows folder is set up for this account\. Ask the operator\./);
        const option = (label) => html.split(`aria-label="${label}"`)[1].split("</select>")[0].split("<option").find((one) => one.includes("Windows Dev"));
        assert.match(option("My default sandbox"), / disabled=""/);
        assert.doesNotMatch(option("Deployment default sandbox"), / disabled=""/);
    }
});
