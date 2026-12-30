/**
 * Unit tests for ToolsSandbox shared UI model (Unit 6b):
 *   - Shared refusal & person-attribution formatting
 *   - New session ToolsSandbox selector (Worker / Dedicated / Shared + pre-join disclosure)
 *   - Session details, chat header badge, and delete confirmation impact
 *   - Admin Console -> Sandboxes -> My sandboxes & declarative host AdminContribution views
 *   - Transcript scroll preservation across picker & admin state transitions
 *   - Provider-neutral wording guard across new UI source files
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workflowAgentNodeLog } from "../src/workflow-agent-log.js";

import {
    computeToolsSandboxWorkspaceRevision,
    validateToolsSandboxWorkspace,
} from "pilotswarm-sdk";

import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
    formatToolsSandboxPerson,
    formatToolsSandboxRefusal,
    formatToolsSandboxSelection,
    selectAdminConsole,
    selectAdminSandboxes,
    selectChatPaneChrome,
    selectSessionToolsSandbox,
    selectSandboxTab,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

const PROFILE_DEDICATED_ONLY = {
    profileId: "p18",
    revision: "rev-2",
    label: "Python 3.13",
    accessSummary: "Read-write workspace",
    modes: ["dedicated"],
    available: true,
    programs: ["python3"],
    supportsBackground: false,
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
    workspaceRevision: "r1",
    boundSessionCount: 1,
    pendingCleanupCount: 0,
    retiredAt: null,
    createdAt: "2026-12-16T08:00:00.000Z",
    updatedAt: "2026-12-16T08:10:00.000Z",
    owner: { by: "a person", name: "Ana" },
};

const CONTRACT_FOLDERS = [
    { name: "work", sourceRef: "src-work-cart", checkoutRef: "chk-cart", readOnly: false, required: true },
    { name: "shared", sourceRef: "src-shared", checkoutRef: null, readOnly: true, required: false },
];

const CONTRACT_WORKSPACE = validateToolsSandboxWorkspace({
    workspaceRef: "ws-box-42",
    revision: computeToolsSandboxWorkspaceRevision({ folders: CONTRACT_FOLDERS }),
    folders: CONTRACT_FOLDERS,
    workingDirectory: { folder: "work", relativePath: "cart" },
});

const SANDBOX_DETAIL = {
    ...SANDBOX_SUMMARY,
    profile: PROFILE_NODE24,
    workspace: CONTRACT_WORKSPACE,
    members: [
        {
            sessionId: "sess-fix-1111",
            lifetimeId: "life-1",
            membershipState: "active",
            activeCallCount: 1,
            hasWriterLease: true,
        },
    ],
    boundSessionIds: ["sess-fix-1111"],
    pendingCleanup: { count: 0, scopes: [] },
};

const HOST_CONTRIBUTION = {
    id: "host-dest",
    view: {
        sectionId: "destinations",
        parentSection: "sandboxes",
        title: "Destinations",
        tables: [
            {
                id: "dest-table",
                title: "Registered destinations",
                listOperation: "listDestinations",
                rowKey: "destId",
                columns: [
                    { key: "name", label: "Name", kind: "text" },
                    { key: "status", label: "Status", kind: "badge" },
                    { key: "capacity", label: "Capacity", kind: "count" },
                ],
                rowActions: ["validateDest"],
            },
        ],
        actions: [
            {
                id: "attachDest",
                label: "Attach destination",
                operation: "attachDestination",
                scope: "section",
                confirmMessage: "Validate and attach this destination?",
                fields: [
                    { key: "name", label: "Name", kind: "text", required: true },
                    { key: "region", label: "Region", kind: "select", required: true, optionsFromOperation: "listRegions" },
                    { key: "maxCount", label: "Max sandboxes", kind: "number", required: false },
                    { key: "enabled", label: "Accept new sandboxes", kind: "boolean" },
                ],
            },
            {
                id: "validateDest",
                label: "Validate",
                operation: "validateDestination",
                scope: "row",
                fields: [],
            },
        ],
    },
    operations: [
        { name: "listDestinations", method: "GET", path: "/destinations", fullPath: "/admin/extensions/host-dest/destinations", summary: "List destinations", access: "fleet:admin", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object" }, mutates: false },
        { name: "listRegions", method: "GET", path: "/regions", fullPath: "/admin/extensions/host-dest/regions", summary: "List regions", access: "fleet:admin", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object" }, mutates: false },
        { name: "attachDestination", method: "POST", path: "/destinations", fullPath: "/admin/extensions/host-dest/destinations", summary: "Attach destination", access: "fleet:admin", inputSchema: { type: "object", required: ["name", "region"], properties: { name: { type: "string" }, region: { type: "string" }, maxCount: { type: "number" }, enabled: { type: "boolean" } } }, outputSchema: { type: "object" }, mutates: true },
        { name: "validateDestination", method: "POST", path: "/destinations/validate", fullPath: "/admin/extensions/host-dest/destinations/validate", summary: "Validate destination", access: "fleet:admin", inputSchema: { type: "object", required: ["destId"], properties: { destId: { type: "string" } } }, outputSchema: { type: "object" }, mutates: true },
    ],
};

function makeController(overrides = {}) {
    const calls = [];
    const sessions = Array.isArray(overrides.sessions) ? [...overrides.sessions] : [];
    const model = { qualifiedName: "openai:gpt-5", providerId: "openai", modelName: "gpt-5" };
    const transport = {
        listSessions: async () => sessions,
        getSession: async (sessionId) => sessions.find((s) => s.sessionId === sessionId) || null,
        subscribeSession: () => () => {},
        listModels: async () => [model],
        getDefaultModel: () => "openai:gpt-5",
        getModelsByProvider: () => [{ providerId: "openai", type: "openai", models: [model] }],
        listCreatableAgents: async () => [{ name: "builder", title: "Builder", description: "Builds code" }],
        listCreatableWorkflows: async () => [{ ref: "pkg/nightly", name: "nightly", title: "Nightly" }],
        getSessionCreationPolicy: () => ({ creation: { allowGeneric: true } }),
        createSession: async (options = {}) => {
            calls.push(["createSession", options]);
            const s = { sessionId: `sess-${calls.length}`, title: "Session", status: "idle", toolsSandbox: options.toolsSandbox ? { selection: options.toolsSandbox, kind: options.toolsSandbox.kind, sandboxId: options.toolsSandbox.sandboxId || null, sandboxName: options.toolsSandbox.kind === "shared" ? "build-box" : null, providerId: options.toolsSandbox.kind === "null" ? null : "proc", profileId: options.toolsSandbox.profileId || "p17", profileRevision: "rev-1", computeState: options.toolsSandbox.kind === "null" ? null : "stopped", membershipState: "active" } : null };
            sessions.push(s);
            return s;
        },
        createSessionForAgent: async (agentName, options = {}) => {
            calls.push(["createSessionForAgent", agentName, options]);
            const s = { sessionId: `agent-${calls.length}`, agentId: agentName, title: agentName, status: "idle" };
            sessions.push(s);
            return s;
        },
        createSessionForWorkflow: async (ref, options = {}) => {
            calls.push(["createSessionForWorkflow", ref, options]);
            const s = { sessionId: `wf-${calls.length}`, sessionKind: "workflow", title: ref, status: "idle" };
            sessions.push(s);
            return s;
        },
        listToolsSandboxProfiles: async (opts = {}) => {
            calls.push(["listToolsSandboxProfiles", opts]);
            return {
                enabled: true,
                profiles: [PROFILE_NODE24, PROFILE_DEDICATED_ONLY],
                defaults: {
                    deployment: { kind: "null" },
                    user: null,
                    effective: { kind: "null" },
                },
            };
        },
        listToolsSandboxes: async (opts = {}) => {
            calls.push(["listToolsSandboxes", opts]);
            return { sandboxes: [SANDBOX_SUMMARY] };
        },
        getToolsSandbox: async (sandboxId) => {
            calls.push(["getToolsSandbox", sandboxId]);
            return SANDBOX_DETAIL;
        },
        createToolsSandbox: async (input) => {
            calls.push(["createToolsSandbox", input]);
            const folders = [{ name: "work", sourceRef: "src-work-99", checkoutRef: "chk-99", readOnly: false, required: true }];
            const workspace = validateToolsSandboxWorkspace({
                workspaceRef: "ws-box-99",
                revision: computeToolsSandboxWorkspaceRevision({ folders }),
                folders,
                workingDirectory: input.workspace?.folder
                    ? { folder: "work", relativePath: input.workspace.folder }
                    : { folder: "work", relativePath: "" },
            });
            return {
                sandboxId: "box-99",
                name: input.name,
                lifetime: "shared",
                profileId: input.profileId,
                profileRevision: "rev-1",
                state: "stopped",
                version: 1,
                workspaceRef: workspace.workspaceRef,
                workspaceRevision: workspace.revision,
                workspace,
                replayed: false,
                createdAt: "2026-12-16T08:15:00.000Z",
                owner: { by: "a person", name: "Ana" },
            };
        },
        detachToolsSandboxSession: async (input) => {
            calls.push(["detachToolsSandboxSession", input]);
            return { sandboxId: input.sandboxId, sessionId: input.sessionId, membershipState: "detached", version: input.version + 1, permanent: true };
        },
        deleteToolsSandbox: async (input) => {
            calls.push(["deleteToolsSandbox", input]);
            return { sandboxId: input.sandboxId, state: "deleting", version: input.version + 1, cleanupPending: true };
        },
        retireToolsSandbox: async (input) => {
            calls.push(["retireToolsSandbox", input]);
            return {
                sandboxId: input.sandboxId,
                name: "build-box",
                owner: { by: "a person", name: "Ana" },
                state: input.dryRun ? "stopped" : "deleting",
                version: input.dryRun ? input.version : input.version + 1,
                retired: !input.dryRun,
                retiredAt: input.dryRun ? null : "2026-12-16T08:20:00.000Z",
                filesPreserved: true,
                affectedSessions: [{ sessionId: "sess-fix-1111", lifetimeId: "life-1", membershipState: "active" }],
            };
        },
        getToolsSandboxDefaults: async () => {
            calls.push(["getToolsSandboxDefaults"]);
            return { deployment: { kind: "null" }, user: null, effective: { kind: "null" } };
        },
        setToolsSandboxDefault: async (input) => {
            calls.push(["setToolsSandboxDefault", input]);
            const effective = input.selection || { kind: "null" };
            return {
                scope: input.scope,
                deployment: input.scope === "deployment" ? effective : { kind: "null" },
                user: input.scope === "user" ? input.selection : null,
                effective,
            };
        },
        listAdminContributions: async () => {
            calls.push(["listAdminContributions"]);
            return { contributions: [] };
        },
        invokeAdminOperation: async (input) => {
            calls.push(["invokeAdminOperation", input]);
            if (input.operation === "listDestinations") {
                return { result: { destinations: [{ destId: "d1", name: "West Primary", status: "ready", capacity: 12 }] } };
            }
            if (input.operation === "listRegions") {
                return { result: { regions: ["westus3", "eastus2"] } };
            }
            return { result: { ok: true, ...input.input } };
        },
        ...overrides,
    };
    delete transport.sessions;
    const isAdmin = overrides._isAdmin === true;
    delete transport._isAdmin;
    let initial = createInitialState({ mode: "web" });
    initial = appReducer(initial, {
        type: "admin/profile/loaded",
        profile: { provider: "entra", subject: "ana-1", displayName: "Ana", isAdmin },
    });
    const store = createStore(appReducer, initial);
    const controller = new PilotSwarmUiController({ store, transport });
    return { controller, store, calls, transport };
}

test("formatToolsSandboxRefusal preserves exact server refusal code, message, and retry hint", () => {
    const err = Object.assign(new Error("Named sandbox still has 2 bound sessions."), {
        code: "SANDBOX_IN_USE",
        retryable: false,
    });
    const formatted = formatToolsSandboxRefusal(err);
    assert.equal(formatted.code, "SANDBOX_IN_USE");
    assert.equal(formatted.message, "Named sandbox still has 2 bound sessions.");
    assert.equal(formatted.retryable, false);
    assert.match(formatted.summary, /SANDBOX_IN_USE/);
    assert.match(formatted.summary, /2 bound sessions/);

    const retryErr = Object.assign(new Error("Checkout is busy."), {
        code: "WORKSPACE_BUSY",
        retryable: true,
        retryAfterMs: 3000,
    });
    const retryFormatted = formatToolsSandboxRefusal(retryErr);
    assert.equal(retryFormatted.code, "WORKSPACE_BUSY");
    assert.equal(retryFormatted.retryable, true);
    assert.equal(retryFormatted.retryAfterMs, 3000);
    assert.match(retryFormatted.summary, /WORKSPACE_BUSY/);
});

test("formatToolsSandboxPerson renders 'a person' plus display name and never an email", () => {
    assert.equal(formatToolsSandboxPerson({ by: "a person", name: "Ana" }), "a person · Ana");
    assert.equal(formatToolsSandboxPerson({ by: "a person" }), "a person");
    assert.equal(formatToolsSandboxPerson(null), "a person");
});

test("formatToolsSandboxSelection formats Worker, Dedicated, and Shared selections cleanly", () => {
    assert.equal(formatToolsSandboxSelection({ kind: "null" }), "Worker");
    assert.equal(formatToolsSandboxSelection({ kind: "dedicated", profileId: "p17" }, { profiles: [PROFILE_NODE24] }), "Dedicated · Build West · Node 24");
    assert.equal(formatToolsSandboxSelection({ kind: "shared", sandboxId: "box-42" }, { sandboxes: [SANDBOX_SUMMARY] }), "Shared · build-box");
});

/** New session, as far as the last dialog, with the list of sandboxes in it. */
async function openDialog(controller) {
    await controller.openModelPicker();
    await controller.confirmModal();
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("the dialog offers the Worker, the types and the Shared sandboxes, with the default selected", async () => {
    const { controller, store, calls } = makeController();
    await openDialog(controller);
    const view = selectSandboxTab(store.getState());
    assert.deepEqual(view.choices.map(({ id, mark }) => [id, mark]), [["worker", "default"], ["dedicated:p17", null], ["dedicated:p18", null], ["shared:box-42", null]]);
    assert.equal(view.details.label, "Worker");

    await controller.selectSandboxTabChoice("shared:box-42");
    assert.ok(calls.some(([op, id]) => op === "getToolsSandbox" && id === "box-42"));
    const { summary } = selectSandboxTab(store.getState()).details.shared;
    assert.deepEqual([summary.checkout, summary.activeMembers, summary.hasActiveProcesses], ["work/cart", 1, true]);
    assert.match(summary.uncommittedChangesNotice, /uncommitted changes/i);

    await controller.confirmModal();
    assert.deepEqual(calls.find(([op]) => op.startsWith("createSession")).at(-1).toolsSandbox, { kind: "shared", sandboxId: "box-42" });
});

test("only the Worker is there: no tab", async () => {
    const { controller, store } = makeController({
        listToolsSandboxProfiles: async () => ({
            enabled: true,
            profiles: [],
            defaults: { deployment: { kind: "null" }, user: null, effective: { kind: "null" } },
        }),
        listToolsSandboxes: async () => ({ sandboxes: [] }),
    });
    await openDialog(controller);
    assert.deepEqual([store.getState().ui.modal?.type, selectSandboxTab(store.getState())], ["sessionAgentPicker", null]);
});

test("a Workflow gets the selected sandbox too", async () => {
    const { controller, store, calls } = makeController();
    await openDialog(controller);
    await controller.selectSandboxTabChoice("dedicated:p17");
    const { items } = store.getState().ui.modal;
    store.dispatch({ type: "ui/modalSelection", index: items.findIndex((item) => item.kind === "workflow") });
    await controller.confirmModal();
    assert.deepEqual(calls.find(([op]) => op === "createSessionForWorkflow")[2].toolsSandbox, { kind: "dedicated", profileId: "p17" });
});

test("Session details, chat chrome, and delete confirmation reflect pinned toolsSandbox selection", async () => {
    const sharedSession = {
        sessionId: "sess-shared-1",
        title: "Fix totals",
        status: "idle",
        model: "openai:gpt-5",
        createdAt: 1000,
        updatedAt: 2000,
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
    const workerSession = {
        sessionId: "sess-worker-1",
        title: "Worker chat",
        status: "idle",
        model: "openai:gpt-5",
        createdAt: 1000,
        updatedAt: 2000,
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
    const { controller, store } = makeController({ sessions: [sharedSession, workerSession] });
    store.dispatch({ type: "sessions/loaded", sessions: [sharedSession, workerSession] });
    store.dispatch({ type: "sessions/selected", sessionId: "sess-shared-1" });

    const info = selectSessionToolsSandbox(store.getState(), "sess-shared-1");
    assert.equal(info.kind, "shared");
    assert.equal(info.label, "Shared · build-box");
    assert.equal(info.computeState, "running");
    assert.equal(info.membershipState, "active");
    assert.match(info.deleteImpactNote || "", /named sandbox.*remains|workspace remain/i);

    const chrome = selectChatPaneChrome(store.getState());
    assert.ok(chrome.titleRight.some((run) => /build-box/.test(run.text)));

    await controller.deleteActiveSession({ confirmed: false });
    const confirmModal = store.getState().ui.modal;
    assert.equal(confirmModal?.type, "confirm");
    assert.match(confirmModal.message, /build-box/);

    // Worker session keeps existing clean header without extra sandbox chrome
    store.dispatch({ type: "ui/modal", modal: null });
    store.dispatch({ type: "sessions/selected", sessionId: "sess-worker-1" });
    const workerInfo = selectSessionToolsSandbox(store.getState(), "sess-worker-1");
    assert.equal(workerInfo.kind, "null");
    assert.equal(workerInfo.label, "Worker");
    assert.equal(workerInfo.deleteImpactNote, null);
});

test("Admin Console Sandboxes shows My sandboxes only when no host AdminContribution is registered", async () => {
    const { controller, store } = makeController({ _isAdmin: true });
    controller.setAdminSection("sandboxes");
    await controller.refreshAdminToolsSandboxes();

    const adminView = selectAdminConsole(store.getState());
    const treeIds = adminView.settingsTree.map((row) => row.id);
    assert.ok(treeIds.includes("sandboxes"));
    assert.ok(treeIds.includes("mySandboxes"));
    assert.equal(adminView.settingsTree.some((row) => row.id.startsWith("sandboxExt:")), false);

    const sbView = selectAdminSandboxes(store.getState());
    assert.equal(sbView.contributions.length, 0);
    assert.equal(sbView.sandboxes.length, 1);
    assert.equal(sbView.sandboxes[0].name, "build-box");
});

test("Admin Console Sandboxes exposes declarative host AdminContribution only for admins when registered", async () => {
    const { controller, store, calls } = makeController({
        _isAdmin: true,
        listAdminContributions: async () => ({ contributions: [HOST_CONTRIBUTION] }),
    });
    controller.setAdminSection("sandboxes");
    await controller.refreshAdminToolsSandboxes();

    const adminView = selectAdminConsole(store.getState());
    const extRow = adminView.settingsTree.find((row) => row.id === "sandboxExt:host-dest");
    assert.ok(extRow, "registered host contribution should appear under Sandboxes");
    assert.equal(extRow.label, "Destinations");

    controller.setAdminToolsSandboxPage("ext:host-dest");
    const listOutcome = await controller.invokeAdminContributionOperation("host-dest", "listDestinations", {});
    assert.equal(listOutcome.ok, true);
    assert.equal(listOutcome.result.destinations[0].name, "West Primary");
    assert.ok(calls.some(([op, payload]) => op === "invokeAdminOperation" && payload.operation === "listDestinations"));

    // Non-admin never calls listAdminContributions and sees zero host subsections
    const nonAdmin = makeController({
        _isAdmin: false,
        listAdminContributions: async () => ({ contributions: [HOST_CONTRIBUTION] }),
    });
    nonAdmin.controller.setAdminSection("sandboxes");
    await nonAdmin.controller.refreshAdminToolsSandboxes();
    assert.equal(nonAdmin.calls.some(([op]) => op === "listAdminContributions"), false);
    assert.equal(selectAdminConsole(nonAdmin.store.getState()).settingsTree.some((r) => r.id.startsWith("sandboxExt:")), false);
});

test("Admin My sandboxes supports create (with idempotencyKey), inspect, detach, delete, defaults, and admin-only retire", async () => {
    const { controller, store, calls } = makeController({ _isAdmin: true });
    await controller.refreshAdminToolsSandboxes();

    // Create named sandbox
    const created = await controller.createAdminToolsSandbox({
        name: "cart-box",
        profileId: "p17",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "key-cart-1",
    });
    assert.equal(created.ok, true);
    assert.equal(created.receipt.sandboxId, "box-99");
    const createPayload = calls.find(([op]) => op === "createToolsSandbox")[1];
    assert.equal(createPayload.idempotencyKey, "key-cart-1");
    assert.deepEqual(createPayload.workspace, { root: "git", folder: "cart" });

    // Inspect
    await controller.inspectAdminToolsSandbox("box-42");
    const inspected = selectAdminSandboxes(store.getState()).detail;
    assert.equal(inspected.sandboxId, "box-42");
    assert.equal(inspected.members.length, 1);

    // Detach
    const detached = await controller.detachAdminToolsSandboxSession("box-42", "sess-fix-1111", 3);
    assert.equal(detached.ok, true);
    assert.deepEqual(calls.find(([op]) => op === "detachToolsSandboxSession")[1], {
        sandboxId: "box-42",
        sessionId: "sess-fix-1111",
        version: 3,
    });

    // Delete
    const deleted = await controller.deleteAdminToolsSandbox("box-42", 4);
    assert.equal(deleted.ok, true);
    assert.deepEqual(calls.find(([op]) => op === "deleteToolsSandbox")[1], {
        sandboxId: "box-42",
        version: 4,
    });

    // Retire preview (dryRun) + execute (admin only)
    const preview = await controller.retireAdminToolsSandbox("box-42", 4, { dryRun: true });
    assert.equal(preview.ok, true);
    assert.equal(preview.result.affectedSessions.length, 1);
    const retired = await controller.retireAdminToolsSandbox("box-42", 4, { dryRun: false, reason: "maintenance" });
    assert.equal(retired.ok, true);
    assert.equal(retired.result.retired, true);

    // User default + deployment default
    const userDef = await controller.setAdminToolsSandboxDefault("user", { kind: "shared", sandboxId: "box-42" });
    assert.equal(userDef.ok, true);
    const depDef = await controller.setAdminToolsSandboxDefault("deployment", { kind: "dedicated", profileId: "p17" });
    assert.equal(depDef.ok, true);
});

test("Transcript scroll position and followBottom are untouched across the sandbox tab and admin transitions", async () => {
    const { controller, store } = makeController({
        sessions: [{ sessionId: "s1", title: "Chat", status: "idle", createdAt: 1, updatedAt: 2 }],
    });
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "Chat", status: "idle", createdAt: 1, updatedAt: 2 }] });
    store.dispatch({ type: "sessions/selected", sessionId: "s1" });
    // Pause scroll at row 12 with an anchor
    store.dispatch({ type: "ui/followBottom", pane: "chat", value: false });
    store.dispatch({ type: "ui/scroll", pane: "chat", offset: 12 });
    store.dispatch({ type: "ui/chatScrollAnchor", sessionId: "s1", anchor: { key: "sk:turn-5", occurrence: 0, offsetPx: 14, ratio: 0.25 } });

    await openDialog(controller);
    await controller.selectSandboxTabChoice("dedicated:p17");
    controller.closeModal();
    controller.openAdminConsole();
    controller.setAdminSection("sandboxes");
    await controller.refreshAdminToolsSandboxes();
    controller.closeAdminConsole();

    const ui = store.getState().ui;
    assert.equal(ui.followBottom.chat, false);
    assert.equal(ui.scroll.chat, 12);
    assert.equal(ui.chatScrollAnchorBySession.s1.key, "sk:turn-5");
});

test("New ToolsSandbox UI source files and CSS additions stay strictly provider-neutral (no infrastructure words)", () => {
    const forbidden = /\b(kubernetes|k8s|pod|pods|cluster|clusters|nfs|transport)\b/i;
    const files = [
        path.resolve(__dirname, "../src/tools-sandbox.js"),
        path.resolve(__dirname, "../../react/src/tools-sandbox-picker.js"),
        path.resolve(__dirname, "../../react/src/tools-sandbox-admin.js"),
    ];
    for (const file of files) {
        assert.equal(fs.existsSync(file), true, `Expected ${path.basename(file)} to exist`);
        // "cluster default" is the owner's word for the default that an administrator sets.
        const content = fs.readFileSync(file, "utf8").replaceAll("cluster default", "");
        const match = forbidden.exec(content);
        assert.equal(match, null, `Forbidden infrastructure word "${match?.[0]}" found in ${path.basename(file)}`);
    }
    const css = fs.readFileSync(path.resolve(__dirname, "../../../web/src/index.css"), "utf8");
    const marker = "/* ── The tab \"Sandbox\" of the create-session dialog ── */";
    const idx = css.indexOf(marker);
    assert.ok(idx >= 0, "Expected ToolsSandbox CSS section marker");
    const cssSlice = css.slice(idx);
    const cssMatch = forbidden.exec(cssSlice);
    assert.equal(cssMatch, null, `Forbidden infrastructure word "${cssMatch?.[0]}" found in ToolsSandbox CSS`);
});

test("the Log of an agent step says why the step waits when its folder is refused, at the visit that waits, until its turn starts", () => {
    const event = (seq, eventType, data = {}) => ({ sessionId: "child", seq, eventType, data, createdAt: `2026-11-06T16:39:${String(40 + seq).padStart(2, "0")}.000Z` });
    const prompt = (seq, visit) => event(seq, "system.message", { content: "[SYSTEM: the task]", clientMessageIds: [`workflow:wf:run:agent:${visit}`] });
    const refused = seq => event(seq, "session.workspace_unavailable", { code: "WORKSPACE_FORBIDDEN", message: "Your account cannot use this folder." });
    const visit = (id, ordinal, status) => ({ id, ordinal, status, agent: { childSessionId: "child", spawned: true } });
    const waiting = (events, executions) => workflowAgentNodeLog({ node: { id: "work", type: "agent", session: "continue", executions },
        agentSessions: new Map([["child", events]]) }).groups.flatMap(group => group.rows.filter(row => row.label === "Waiting").map(row => [group.visitId, row.seq, row.text]));
    const text = "For its folder: Your account cannot use this folder. (WORKSPACE_FORBIDDEN)";

    const first = [visit("nx-1", 1, "pending")];
    assert.deepEqual(waiting([refused(1), refused(2)], first), [["nx-1", 2, text]]);
    assert.deepEqual(waiting([refused(1), event(2, "session.turn_started"), prompt(3, "nx-1")], first), []);
    const later = [visit("nx-1", 1, "completed"), visit("nx-2", 2, "pending")];
    assert.deepEqual(waiting([prompt(1, "nx-1"), refused(2)], later), [["nx-2", 2, text]]);
    assert.deepEqual(waiting([prompt(1, "nx-1"), refused(2)], [later[0], visit("nx-2", 2, "failed")]), [], "a visit that ended does not wait");
});
