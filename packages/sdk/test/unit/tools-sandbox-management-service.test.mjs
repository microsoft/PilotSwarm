/**
 * RED/GREEN unit tests for ToolsSandbox Unit 5 — Management Service,
 * Protocol Operations, Authorization, Idempotency, Session Binding Rules,
 * and Declarative Host Administration (AdminContribution).
 *
 * Run:
 *   node --test packages/sdk/test/unit/tools-sandbox-management-service.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { OPERATIONS, getOperation, buildOperationRequest } from "../../api/src/protocol.js";
import * as sdkExports from "../../dist/index.js";
import {
    AdminContributionRegistry,
    PilotSwarmManagementClient,
    ToolsSandboxError,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
} from "../../dist/index.js";
import { InMemoryToolsSandboxManagementStore } from "../helpers/in-memory-tools-sandbox-store.mjs";
import { createWorkspaceProvider } from "../../examples/repo-workspaces/index.mjs";
import { combineWorkspaceProviders } from "../../dist/index.js";

const ANA = {
    provider: "entra",
    subject: "ana-subj-1",
    displayName: "Ana",
};

const BEN = {
    provider: "entra",
    subject: "ben-subj-2",
    displayName: "Ben",
};

const ADMIN = {
    provider: "entra",
    subject: "admin-subj-0",
    displayName: "Fleet Admin",
    isAdmin: true,
    adminScope: "unrestricted",
    roles: ["admin"],
};

const CLUSTER_ADMIN = {
    provider: "entra",
    subject: "cluster-admin-subj",
    displayName: "Scoped Admin",
    isAdmin: true,
    adminScope: "cluster",
    roles: ["admin"],
};

const NON_ADMIN_ANA = {
    ...ANA,
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};

const NON_ADMIN_BEN = {
    ...BEN,
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};

function createFakeProvider(id = "local-proc", profiles = null) {
    const list = profiles ?? [
        {
            profileId: "p17",
            revision: "rev-1",
            label: "Node 24",
            accessSummary: "Authorized workspace folders",
            modes: ["dedicated", "shared"],
            available: true,
            programs: ["node", "git"],
            supportsBackground: true,
        },
        {
            profileId: "p-ded-only",
            revision: "rev-2",
            label: "Dedicated Only",
            accessSummary: "Single session",
            modes: ["dedicated"],
            available: true,
            programs: ["node"],
            supportsBackground: false,
        },
        {
            profileId: "p-disabled",
            revision: "rev-3",
            label: "Withdrawn",
            accessSummary: "Draining",
            modes: ["dedicated", "shared"],
            available: false,
            programs: ["node"],
            supportsBackground: false,
        },
    ];
    return {
        id,
        async listProfiles() {
            return list;
        },
        async acquire() {
            throw new Error("acquire not invoked by management service tests");
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function createFakeWorkspaceProvider({ failRetain = null } = {}) {
    const retained = new Map();
    const released = [];
    return {
        retained,
        released,
        async ensureAttached() {
            return { ok: true, path: "/unused", revision: 1 };
        },
        async describeForSandbox({ target }) {
            return {
                ok: true,
                workspace: {
                    workspaceRef: target.lifetime === "shared" ? target.workspaceRef : `ws-ded-${target.sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [
                        {
                            name: "work",
                            sourceRef: `ws:checkout:${target.lifetime}:git:${target.sandboxId}:cart`,
                            checkoutRef: `chk:${target.lifetime}:git:${target.sandboxId}:cart`,
                            readOnly: false,
                            required: true,
                        },
                    ],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async retainForSandbox(req) {
            if (failRetain) return failRetain;
            const workspaceRef = `ws:ref:${req.sandboxId}`;
            const workspace = {
                workspaceRef,
                revision: "ws-rev-1",
                folders: [
                    {
                        name: "work",
                        sourceRef: `ws:checkout:shared:git:${req.sandboxId}:cart`,
                        checkoutRef: `chk:shared:git:${req.sandboxId}:cart`,
                        readOnly: false,
                        required: true,
                    },
                ],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            retained.set(req.sandboxId, { req, workspaceRef, workspace });
            return { ok: true, workspaceRef, workspace };
        },
        async releaseSandbox(req) {
            released.push(req);
            retained.delete(req.sandboxId);
            return { ok: true };
        },
    };
}

function createServiceHarness({ providers = [createFakeProvider()], workspaceProvider = createFakeWorkspaceProvider(), adminContributions = [] } = {}) {
    const providerRegistry = new ToolsSandboxProviderRegistry();
    for (const p of providers) providerRegistry.register(p);
    const store = new InMemoryToolsSandboxManagementStore();
    const adminRegistry = new AdminContributionRegistry(adminContributions);
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider,
        adminRegistry,
    });
    return { service, store, providerRegistry, workspaceProvider, adminRegistry };
}

function makeSampleAdminContribution(overrides = {}) {
    return {
        id: "host-dest",
        view: {
            sectionId: "destinations",
            parentSection: "sandboxes",
            title: "Destinations",
            tables: [
                {
                    id: "dest-table",
                    title: "Attached destinations",
                    listOperation: "listHostDestinations",
                    rowKey: "destinationId",
                    columns: [
                        { key: "destinationId", label: "ID", kind: "text" },
                        { key: "status", label: "Status", kind: "badge" },
                    ],
                    rowActions: ["drain-dest"],
                },
            ],
            actions: [
                {
                    id: "attach-dest",
                    label: "Attach destination",
                    operation: "attachHostDestination",
                    scope: "section",
                    fields: [
                        { key: "label", label: "Label", kind: "text", required: true },
                    ],
                },
                {
                    id: "drain-dest",
                    label: "Drain",
                    operation: "drainHostDestination",
                    scope: "row",
                    confirmMessage: "Drain new admissions?",
                    fields: [
                        { key: "destinationId", label: "Destination", kind: "text", required: true },
                    ],
                },
            ],
        },
        operations: [
            {
                name: "listHostDestinations",
                method: "GET",
                path: "/destinations",
                summary: "List attached destinations.",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinations"],
                    properties: {
                        destinations: {
                            type: "array",
                            items: {
                                type: "object",
                                additionalProperties: false,
                                required: ["destinationId", "status"],
                                properties: {
                                    destinationId: { type: "string" },
                                    status: { type: "string" },
                                },
                            },
                        },
                    },
                },
                authorize: () => true,
                handler: async () => ({ destinations: [{ destinationId: "d1", status: "ready" }] }),
            },
            {
                name: "attachHostDestination",
                method: "POST",
                path: "/destinations",
                params: { label: { in: "body" } },
                summary: "Attach one destination.",
                access: "fleet:admin",
                mutates: true,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["label"],
                    properties: { label: { type: "string", minLength: 1 } },
                },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinationId", "label"],
                    properties: {
                        destinationId: { type: "string" },
                        label: { type: "string" },
                    },
                },
                authorize: () => true,
                handler: async (_principal, input) => ({ destinationId: "d2", label: input.label }),
            },
            {
                name: "drainHostDestination",
                method: "POST",
                path: "/destinations/:destinationId/drain",
                params: { destinationId: { in: "path", name: "destinationId" } },
                summary: "Drain one destination.",
                access: "fleet:admin",
                mutates: true,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinationId"],
                    properties: { destinationId: { type: "string", minLength: 1 } },
                },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinationId", "draining"],
                    properties: {
                        destinationId: { type: "string" },
                        draining: { type: "boolean" },
                    },
                },
                authorize: () => true,
                handler: async (_principal, input) => ({ destinationId: input.destinationId, draining: true }),
            },
        ],
        ...overrides,
    };
}

// ─── 1. Protocol operation table completeness ────────────────────────────────

test("protocol.js declares all ToolsSandbox management and AdminContribution operations", () => {
    const required = [
        "listToolsSandboxProfiles",
        "createToolsSandbox",
        "listToolsSandboxes",
        "getToolsSandbox",
        "detachToolsSandboxSession",
        "deleteToolsSandbox",
        "retireToolsSandbox",
        "getToolsSandboxDefaults",
        "setToolsSandboxDefault",
        "listAdminContributions",
        "invokeAdminOperation",
    ];
    for (const name of required) {
        const op = getOperation(name);
        assert.ok(op, `missing operation ${name} in protocol.js`);
    }
    assert.equal(getOperation("createToolsSandbox").params.defaults, undefined, "B4: createToolsSandbox must not accept client-supplied defaults");
    assert.equal(sdkExports.InMemoryToolsSandboxManagementStore, undefined, "M1: in-memory test fixture must not be exported from pilotswarm-sdk");
    assert.equal(getOperation("retireToolsSandbox").access, "fleet:admin");
    assert.equal(getOperation("listAdminContributions").access, "fleet:admin");
    assert.equal(getOperation("invokeAdminOperation").access, "fleet:admin");
    assert.ok(getOperation("createSession").params.toolsSandbox, "createSession must accept toolsSandbox");
    assert.ok(getOperation("createSessionForAgent").params.toolsSandbox, "createSessionForAgent must accept toolsSandbox");
    assert.ok(getOperation("createSessionForWorkflow").params.toolsSandbox, "createSessionForWorkflow must accept toolsSandbox");

    const delReq = buildOperationRequest("deleteToolsSandbox", { sandboxId: "box-42", version: 3 });
    assert.equal(delReq.method, "DELETE");
    assert.equal(delReq.query.get("version"), "3");
    assert.equal(delReq.body, null);

    // Agents must have NO operation to register providers or AdminContributions.
    for (const op of OPERATIONS) {
        assert.doesNotMatch(op.name, /register.*(sandbox|admin|contribution|extension)/i);
    }
});

// ─── 2. Profile listing, sandbox creation idempotency & conflicts ────────────

test("createToolsSandbox: reusing a create key returns the original ID and changed input conflicts", async () => {
    const { service } = createServiceHarness();

    const first = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "build-box",
        profileId: "p17",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "ana-key-1",
    });
    assert.equal(first.replayed, false);
    assert.equal(first.state, "stopped");
    assert.equal(first.profileId, "p17");
    assert.equal(first.profileRevision, "rev-1");
    assert.ok(first.sandboxId);
    assert.ok(first.version >= 1);
    // Person attribution never leaks email, provider, or subject.
    assert.deepEqual(first.owner, { by: "a person", name: "Ana" });
    assert.equal(JSON.stringify(first).includes("ana-subj-1"), false);
    assert.equal(first.workspaceRef, undefined, "M4: internal workspaceRef must not appear in public receipt");

    // Replay with exact same key & args -> returns original sandboxId.
    const replay = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "build-box",
        profileId: "p17",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "ana-key-1",
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.sandboxId, first.sandboxId);

    // Same key with changed input -> IDEMPOTENCY_CONFLICT.
    await assert.rejects(
        () => service.createToolsSandbox(NON_ADMIN_ANA, {
            name: "build-box",
            profileId: "p17",
            workspace: { root: "git", folder: "billing" },
            idempotencyKey: "ana-key-1",
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "IDEMPOTENCY_CONFLICT",
    );

    // Different key with same active name -> NAME_IN_USE.
    await assert.rejects(
        () => service.createToolsSandbox(NON_ADMIN_ANA, {
            name: "build-box",
            profileId: "p17",
            workspace: { root: "git", folder: "cart" },
            idempotencyKey: "ana-key-2",
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "NAME_IN_USE",
    );

    // Profile that does not support shared mode -> PROFILE_UNAVAILABLE.
    await assert.rejects(
        () => service.createToolsSandbox(NON_ADMIN_ANA, {
            name: "other-box",
            profileId: "p-ded-only",
            idempotencyKey: "ana-key-3",
        }),
        (err) => (err instanceof ToolsSandboxProviderError || err instanceof ToolsSandboxError) && err.code === "PROFILE_UNAVAILABLE",
    );
});

// ─── 3. Defaults: deployment default cannot select a personal sandbox ────────

test("setToolsSandboxDefault: deployment default cannot select a personal sandbox and existing sessions stay pinned", async () => {
    const { service } = createServiceHarness();
    const box = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "build-box",
        profileId: "p17",
        idempotencyKey: "def-key-1",
    });

    // Existing session created under Worker default.
    const existing = await service.bindNewSession(NON_ADMIN_ANA, { sessionId: "sess-existing" });
    assert.deepEqual(existing.selection, { kind: "null" });

    // Deployment default targeting shared -> INVALID_INPUT.
    await assert.rejects(
        () => service.setToolsSandboxDefault(ADMIN, {
            scope: "deployment",
            selection: { kind: "shared", sandboxId: box.sandboxId },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // Non-admin setting deployment default -> FORBIDDEN.
    await assert.rejects(
        () => service.setToolsSandboxDefault(NON_ADMIN_ANA, {
            scope: "deployment",
            selection: { kind: "dedicated", profileId: "p17" },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );

    // Admin setting deployment default to Dedicated succeeds.
    const depUpdated = await service.setToolsSandboxDefault(ADMIN, {
        scope: "deployment",
        selection: { kind: "dedicated", profileId: "p17" },
    });
    assert.deepEqual(depUpdated.deployment, { kind: "dedicated", profileId: "p17" });

    // Ana setting her user default to her own shared sandbox succeeds.
    const userUpdated = await service.setToolsSandboxDefault(NON_ADMIN_ANA, {
        scope: "user",
        selection: { kind: "shared", sandboxId: box.sandboxId },
    });
    assert.deepEqual(userUpdated.effective, { kind: "shared", sandboxId: box.sandboxId });

    // Existing session did NOT change when defaults changed!
    const existingAfter = await service.getSessionToolsSandbox(existing.sessionId);
    assert.deepEqual(existingAfter.selection, { kind: "null" });

    // Profile listing includes defaults.
    const listed = await service.listToolsSandboxProfiles(NON_ADMIN_ANA, { agentId: "builder" });
    assert.ok(listed.profiles.some((p) => p.profileId === "p17"));
    assert.deepEqual(listed.defaults.effective, { kind: "shared", sandboxId: box.sandboxId });
});

// ─── 4. Ownership isolation: another owner sees no entry ─────────────────────

test("listToolsSandboxes and getToolsSandbox: another owner sees no entry and cannot probe existence", async () => {
    const { service } = createServiceHarness();
    const box = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "ana-secret-box",
        profileId: "p17",
        idempotencyKey: "iso-key-1",
    });

    const benList = await service.listToolsSandboxes(NON_ADMIN_BEN, {});
    assert.deepEqual(benList.sandboxes, []);

    for (const op of [
        () => service.getToolsSandbox(NON_ADMIN_BEN, { sandboxId: box.sandboxId }),
        () => service.deleteToolsSandbox(NON_ADMIN_BEN, { sandboxId: box.sandboxId, version: box.version }),
        () => service.detachToolsSandboxSession(NON_ADMIN_BEN, { sandboxId: box.sandboxId, sessionId: "s1", version: box.version }),
    ]) {
        await assert.rejects(
            op,
            (err) => err && err.code === "NOT_FOUND",
            "another owner must get NOT_FOUND without disclosing existence",
        );
    }

    // Ben also cannot set his user default to Ana's sandbox.
    await assert.rejects(
        () => service.setToolsSandboxDefault(NON_ADMIN_BEN, {
            scope: "user",
            selection: { kind: "shared", sandboxId: box.sandboxId },
        }),
        (err) => err && err.code === "NOT_FOUND",
    );
});

// ─── 5. Stale version fails; busy detach fails; delete in-use fails ──────────

test("detachToolsSandboxSession and deleteToolsSandbox: stale version fails, busy member refuses detach, in-use refuses delete", async () => {
    const { service, store } = createServiceHarness();
    const box = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "build-box",
        profileId: "p17",
        idempotencyKey: "ver-key-1",
    });

    await service.bindNewSession(NON_ADMIN_ANA, {
        sessionId: "sess-fix",
        toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
    });
    const detail = await service.getToolsSandbox(NON_ADMIN_ANA, { sandboxId: box.sandboxId });
    assert.deepEqual(detail.boundSessionIds, ["sess-fix"]);

    // Stale version on detach -> VERSION_CONFLICT.
    await assert.rejects(
        () => service.detachToolsSandboxSession(NON_ADMIN_ANA, {
            sandboxId: box.sandboxId,
            sessionId: "sess-fix",
            version: detail.version - 1,
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "VERSION_CONFLICT",
    );

    // Mark sess-fix busy with an active writer lease -> WORKSPACE_BUSY.
    store.setMemberBusyForTest(box.sandboxId, "sess-fix", { activeCalls: 1, writerLeases: 1 });
    await assert.rejects(
        () => service.detachToolsSandboxSession(NON_ADMIN_ANA, {
            sandboxId: box.sandboxId,
            sessionId: "sess-fix",
            version: detail.version,
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
    );

    // Delete while member is still bound -> SANDBOX_IN_USE with details.boundCount.
    await assert.rejects(
        () => service.deleteToolsSandbox(NON_ADMIN_ANA, {
            sandboxId: box.sandboxId,
            version: detail.version,
        }),
        (err) => err instanceof ToolsSandboxError
            && err.code === "SANDBOX_IN_USE"
            && err.details?.boundCount === 1,
    );

    // Clear busy state, detach, verify stale version fails on delete, then delete with current version.
    store.setMemberBusyForTest(box.sandboxId, "sess-fix", { activeCalls: 0, writerLeases: 0 });
    const detached = await service.detachToolsSandboxSession(NON_ADMIN_ANA, {
        sandboxId: box.sandboxId,
        sessionId: "sess-fix",
        version: detail.version,
    });
    assert.equal(detached.permanent, true);
    assert.equal(detached.membershipState, "detached");

    await assert.rejects(
        () => service.deleteToolsSandbox(NON_ADMIN_ANA, {
            sandboxId: box.sandboxId,
            version: detail.version,
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "VERSION_CONFLICT",
    );

    const deleted = await service.deleteToolsSandbox(NON_ADMIN_ANA, {
        sandboxId: box.sandboxId,
        version: detached.version,
    });
    assert.equal(deleted.state, "deleting");
    assert.equal(deleted.cleanupPending, true);
});

// ─── 6. Retirement requires fleet:admin and preserves files ──────────────────

test("retireToolsSandbox: requires administrator authority, previews affected sessions, and preserves files", async () => {
    const { service, store } = createServiceHarness();
    const box = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "shared-team-box",
        profileId: "p17",
        idempotencyKey: "ret-key-1",
    });
    await service.bindNewSession(NON_ADMIN_ANA, {
        sessionId: "sess-a",
        toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
    });
    const detail = await service.getToolsSandbox(NON_ADMIN_ANA, { sandboxId: box.sandboxId });

    // Non-admin (even the owner!) receives FORBIDDEN.
    await assert.rejects(
        () => service.retireToolsSandbox(NON_ADMIN_ANA, {
            sandboxId: box.sandboxId,
            version: detail.version,
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );

    // Admin stale version -> VERSION_CONFLICT.
    await assert.rejects(
        () => service.retireToolsSandbox(ADMIN, {
            sandboxId: box.sandboxId,
            version: detail.version - 1,
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "VERSION_CONFLICT",
    );

    // Admin dryRun previews affected sessions without mutating.
    const preview = await service.retireToolsSandbox(ADMIN, {
        sandboxId: box.sandboxId,
        version: detail.version,
        dryRun: true,
    });
    assert.equal(preview.retired, false);
    assert.equal(preview.filesPreserved, true);
    assert.equal(preview.affectedSessions.length, 1);
    assert.equal(preview.affectedSessions[0].sessionId, "sess-a");
    assert.deepEqual(preview.owner, { by: "a person", name: "Ana" });
    assert.equal(JSON.stringify(preview).includes("ana-subj-1"), false);

    // Admin executes retirement: revokes members, preserves files (no workspace cleanup!).
    const retired = await service.retireToolsSandbox(ADMIN, {
        sandboxId: box.sandboxId,
        version: detail.version,
        reason: "draining host pool",
    });
    assert.equal(retired.retired, true);
    assert.equal(retired.filesPreserved, true);
    assert.equal(retired.state, "deleted");
    assert.ok(retired.retiredAt);
    const cleanupScopes = store.listCleanupScopesForTest(box.sandboxId);
    assert.equal(cleanupScopes.includes("workspace"), false, "retirement must preserve files and never enqueue workspace cleanup");

    // m15 & n5: cluster-scoped admin cannot retire another user's named sandbox (returns 404 NOT_FOUND to avoid existence oracle).
    const box2 = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "scoped-box",
        profileId: "p17",
        idempotencyKey: "ret-key-2",
    });
    await assert.rejects(
        () => service.retireToolsSandbox(CLUSTER_ADMIN, { sandboxId: box2.sandboxId, version: box2.version, dryRun: true }),
        (err) => err.code === "NOT_FOUND" && err.status === 404,
    );
});

// ─── 7. Detached session cannot return to Worker; extra chat writers refused ─

test("detached session cannot return to Worker and named members refuse additional chat writers", async () => {
    const { service } = createServiceHarness();
    const box = await service.createToolsSandbox(NON_ADMIN_ANA, {
        name: "build-box",
        profileId: "p17",
        idempotencyKey: "det-key-1",
    });

    // Creating a shared-sandbox session with visibility: "shared_write" is refused.
    await assert.rejects(
        () => service.bindNewSession(NON_ADMIN_ANA, {
            sessionId: "sess-bad-vis",
            visibility: "shared_write",
            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );

    // Creating with private or shared_read succeeds.
    const bound = await service.bindNewSession(NON_ADMIN_ANA, {
        sessionId: "sess-member",
        visibility: "shared_read",
        toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
    });
    assert.deepEqual(bound.selection, { kind: "shared", sandboxId: box.sandboxId });

    // Additional chat writers refused; read-only shares permitted.
    await assert.rejects(
        () => service.assertSessionShareAllowed("sess-member", { visibility: "shared_write" }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
        () => service.assertSessionShareAllowed("sess-member", { grantAccess: "write" }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );
    await service.assertSessionShareAllowed("sess-member", { visibility: "shared_read" });
    await service.assertSessionShareAllowed("sess-member", { grantAccess: "read" });

    // Child spawn inherits shared sandbox and refuses any explicit toolsSandbox override.
    await assert.rejects(
        () => service.bindNewSession(NON_ADMIN_ANA, {
            sessionId: "sess-child-bad",
            parentSessionId: "sess-member",
            toolsSandbox: { kind: "null" },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );
    const child = await service.bindNewSession(NON_ADMIN_ANA, {
        sessionId: "sess-child",
        parentSessionId: "sess-member",
    });
    assert.deepEqual(child.selection, { kind: "shared", sandboxId: box.sandboxId });

    // Detach sess-member permanently.
    const detail = await service.getToolsSandbox(NON_ADMIN_ANA, { sandboxId: box.sandboxId });
    await service.detachToolsSandboxSession(NON_ADMIN_ANA, {
        sandboxId: box.sandboxId,
        sessionId: "sess-member",
        version: detail.version,
    });

    // Detached session keeps its detached binding (cannot return to Worker) and refuses execution.
    const afterDetach = await service.getSessionToolsSandbox("sess-member");
    assert.equal(afterDetach.membershipState, "detached");
    assert.deepEqual(afterDetach.selection, { kind: "shared", sandboxId: box.sandboxId });
    await assert.rejects(
        () => service.assertSessionNotDetached("sess-member"),
        (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_DETACHED",
    );
    await assert.rejects(
        () => service.rebindSessionToWorkerForTest?.("sess-member") ?? service.assertSessionNotDetached("sess-member"),
        (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_DETACHED",
    );
});

// ─── 8. AdminContribution startup validation, conflicts, authz & schemas ─────

test("AdminContributionRegistry refuses conflicting names, mutating GET, bad views, and enforces server-side authz + schemas", async () => {
    const valid = makeSampleAdminContribution();

    // Conflicting contribution ID refused.
    assert.throws(
        () => new AdminContributionRegistry([valid, makeSampleAdminContribution()]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // Collision with built-in protocol operation refused.
    assert.throws(
        () => new AdminContributionRegistry([
            makeSampleAdminContribution({
                id: "builtin-collide",
                view: { sectionId: "s", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [{ ...valid.operations[0], name: "listSessions", path: "/clash" }],
            }),
        ]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // Collision after camelCase <-> snake_case normalization refused.
    assert.throws(
        () => new AdminContributionRegistry([
            makeSampleAdminContribution({
                id: "snake-collide",
                view: { sectionId: "s", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [
                    { ...valid.operations[0], name: "listDestinations", path: "/a" },
                    { ...valid.operations[0], name: "list_destinations", path: "/b" },
                ],
            }),
        ]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // Mutating GET refused.
    assert.throws(
        () => new AdminContributionRegistry([
            makeSampleAdminContribution({
                id: "mutating-get",
                view: { sectionId: "s", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [{ ...valid.operations[0], name: "badMutatingGet", method: "GET", mutates: true, path: "/bad" }],
            }),
        ]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // Server-side enforcement: fleet:admin, inputSchema (unknown fields), authorize() before handler(), outputSchema.
    let handlerCalls = 0;
    let authCalls = 0;
    const guarded = makeSampleAdminContribution({
        id: "guarded",
        operations: [
            {
                ...valid.operations[0],
                name: "listGuardedItems",
                path: "/items",
            },
            {
                ...valid.operations[1],
                name: "createGuardedItem",
                path: "/items",
                authorize: (_principal, input) => {
                    authCalls += 1;
                    return input.label !== "deny-me";
                },
                handler: async (_principal, input) => {
                    handlerCalls += 1;
                    if (input.label === "bad-output") return { wrongField: 123 };
                    return { destinationId: "d-ok", label: input.label };
                },
            },
        ],
        view: {
            sectionId: "guarded",
            parentSection: "sandboxes",
            title: "Guarded",
            tables: [],
            actions: [],
        },
    });
    const { service } = createServiceHarness({ adminContributions: [guarded] });

    // Non-admin cannot list or invoke.
    await assert.rejects(
        () => service.listAdminContributions(NON_ADMIN_ANA),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
        () => service.invokeAdminOperation(NON_ADMIN_ANA, { operation: "createGuardedItem", input: { label: "ok" } }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );
    assert.equal(authCalls, 0);
    assert.equal(handlerCalls, 0);

    // Serializable listing omits authorize & handler.
    const listed = await service.listAdminContributions(ADMIN);
    assert.equal(listed.contributions.length, 1);
    assert.equal(typeof listed.contributions[0].operations[0].authorize, "undefined");
    assert.equal(typeof listed.contributions[0].operations[0].handler, "undefined");

    // Unknown field rejected by inputSchema BEFORE authorize or handler.
    await assert.rejects(
        () => service.invokeAdminOperation(ADMIN, {
            operation: "createGuardedItem",
            input: { label: "ok", extraHostFlag: true },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );
    assert.equal(authCalls, 0);
    assert.equal(handlerCalls, 0);

    // Host authorize() denial returns FORBIDDEN without invoking handler.
    await assert.rejects(
        () => service.invokeAdminOperation(ADMIN, {
            operation: "createGuardedItem",
            input: { label: "deny-me" },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "FORBIDDEN",
    );
    assert.equal(authCalls, 1);
    assert.equal(handlerCalls, 0);

    // Invalid host response fails outputSchema validation.
    await assert.rejects(
        () => service.invokeAdminOperation(ADMIN, {
            operation: "createGuardedItem",
            input: { label: "bad-output" },
        }),
        (err) => err && err.code === "INTERNAL_ERROR",
    );
    assert.equal(handlerCalls, 1);

    // Valid call succeeds.
    const ok = await service.invokeAdminOperation(ADMIN, {
        operation: "createGuardedItem",
        input: { label: "west-1" },
    });
    assert.deepEqual(ok, { result: { destinationId: "d-ok", label: "west-1" } });

    // Management client exposes no runtime extension-registration method for agents.
    assert.equal(typeof PilotSwarmManagementClient.prototype.registerAdminContribution, "undefined");
    assert.equal(typeof PilotSwarmManagementClient.prototype.registerToolsSandboxProvider, "undefined");
});

test("host provider faults never surface to clients as INVALID_INPUT and invalid sandbox identifiers are refused", async () => {
    const badProvider = {
        id: "faulty-host",
        async listProfiles() {
            return [{ profileId: "p1", revision: "r1", label: "L", accessSummary: "A", modes: ["shared"], available: true, programs: [], supportsBackground: false, clusterId: "leak" }];
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
    const { service } = createServiceHarness({ providers: [badProvider] });
    await assert.rejects(
        () => service.listToolsSandboxProfiles(NON_ADMIN_ANA, {}),
        (err) => err && err.code === "INTERNAL_ERROR" && err.code !== "INVALID_INPUT",
    );

    const clean = createServiceHarness();
    await assert.rejects(
        () => clean.service.createToolsSandbox(NON_ADMIN_ANA, {
            name: "bad name with spaces",
            profileId: "p17",
            idempotencyKey: "k-bad-1",
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );
});

test("review regressions (B2, B4, B5, M4, M11, m3, m4, m8, unit4-ops-needed): strict view allowlist, retention replay, host fault mapping, and recovery ack", async () => {
    // B2: spawning child from missing parent binding fails closed with SANDBOX_BINDING_MISSING (never null).
    const hB2 = createServiceHarness();
    await assert.rejects(
        () => hB2.service.bindNewSession(NON_ADMIN_ANA, { sessionId: "child-orphan", parentSessionId: "missing-parent" }),
        (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_BINDING_MISSING",
    );

    // B4: createToolsSandbox refuses client-supplied defaults.
    await assert.rejects(
        () => hB2.service.createToolsSandbox(NON_ADMIN_ANA, {
            name: "no-defaults-box",
            profileId: "p17",
            idempotencyKey: "k-b4-1",
            defaults: { workingFolder: null, extra: [] },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // B5 & M4: retryable retention failure replays retention on same key; unknown host refusal code -> 500 INTERNAL_ERROR.
    let attempt = 0;
    const flakyWs = {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox() { return { ok: true, workspace: null }; },
        async retainForSandbox(req) {
            attempt += 1;
            if (attempt === 1) return { ok: false, code: "WORKSPACE_BUSY", message: "busy", retryable: true };
            if (attempt === 2) throw new Error("host internal storage timeout");
            return { ok: true, workspaceRef: `ws:ref:${req.sandboxId}`, workspace: null };
        },
        async releaseSandbox() { return { ok: true }; },
    };
    const hB5 = createServiceHarness({ workspaceProvider: flakyWs });
    await assert.rejects(
        () => hB5.service.createToolsSandbox(NON_ADMIN_ANA, { name: "flaky", profileId: "p17", idempotencyKey: "k-b5" }),
        (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
    );
    await assert.rejects(
        () => hB5.service.createToolsSandbox(NON_ADMIN_ANA, { name: "flaky", profileId: "p17", idempotencyKey: "k-b5" }),
        (err) => err && err.code === "INTERNAL_ERROR" && err.status === 500,
    );
    const doneB5 = await hB5.service.createToolsSandbox(NON_ADMIN_ANA, { name: "flaky", profileId: "p17", idempotencyKey: "k-b5" });
    assert.equal(doneB5.state, "stopped");
    assert.equal(attempt, 3);

    // M4: unknown host refusal code (e.g. QUOTA) maps to 500 INTERNAL_ERROR, never 400 with host text.
    const quotaWs = {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox() { return { ok: true, workspace: null }; },
        async retainForSandbox() { return { ok: false, code: "QUOTA", message: "quota exceeded on host", retryable: false }; },
        async releaseSandbox() { return { ok: true }; },
    };
    const hQuota = createServiceHarness({ workspaceProvider: quotaWs });
    await assert.rejects(
        () => hQuota.service.createToolsSandbox(NON_ADMIN_ANA, { name: "qbox", profileId: "p17", idempotencyKey: "k-q" }),
        (err) => err && err.code === "INTERNAL_ERROR" && err.status === 500 && !String(err.message).includes("QUOTA"),
    );

    // M11: AdminContributionView strict allow-list rejects dangerouslySetInnerHTML, Express regex paths, and contribution id 'invoke'.
    const sample = makeSampleAdminContribution();
    assert.throws(
        () => new AdminContributionRegistry([
            makeSampleAdminContribution({
                id: "xss-view",
                view: {
                    ...sample.view,
                    tables: [{
                        ...sample.view.tables[0],
                        columns: [{ key: "destinationId", label: "ID", kind: "text", dangerouslySetInnerHTML: { __html: "<img onerror=1>" } }],
                    }],
                },
            }),
        ]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );
    assert.throws(
        () => new AdminContributionRegistry([
            makeSampleAdminContribution({
                id: "regex-path",
                view: { sectionId: "s", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [{ ...sample.operations[0], name: "badRegexPath", path: "/items/(.*)" }],
            }),
        ]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );
    assert.throws(
        () => new AdminContributionRegistry([
            makeSampleAdminContribution({
                id: "invoke",
                view: { sectionId: "s", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [{ ...sample.operations[1], name: "collideCoreInvoke", path: "/" }],
            }),
        ]),
        (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
    );

    // m8 & M4: admin handler receives an AbortSignal and thrown host Error maps to 500 INTERNAL_ERROR without leaking message.
    let receivedSignal = null;
    const hAdmin = createServiceHarness({
        adminContributions: [
            makeSampleAdminContribution({
                id: "host-fault",
                view: { sectionId: "s", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [{
                    ...sample.operations[0],
                    name: "probeHostFault",
                    path: "/probe",
                    handler: async (_p, _i, signal) => {
                        receivedSignal = signal;
                        throw new Error("pool np1 in region X not found");
                    },
                }],
            }),
        ],
    });
    await assert.rejects(
        () => hAdmin.service.invokeAdminOperation(ADMIN, { operation: "probeHostFault", input: {} }),
        (err) => err && err.code === "INTERNAL_ERROR" && err.status === 500 && !String(err.message).includes("np1"),
    );
    assert.ok(receivedSignal instanceof AbortSignal);

    // m3: getToolsSandbox does not swallow listProfiles errors.
    let breakProfiles = false;
    const hBroken = createServiceHarness({
        providers: [{
            id: "flaky-prof",
            async listProfiles() {
                if (breakProfiles) {
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "provider offline" });
                }
                return [{ profileId: "p17", revision: "rev-1", label: "Node 24", accessSummary: "ok", modes: ["shared"], available: true, programs: [], supportsBackground: false }];
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
        }],
    });
    const b3 = await hBroken.service.createToolsSandbox(NON_ADMIN_ANA, { name: "b3", profileId: "p17", idempotencyKey: "k-m3" });
    breakProfiles = true;
    await assert.rejects(
        () => hBroken.service.getToolsSandbox(NON_ADMIN_ANA, { sandboxId: b3.sandboxId }),
        (err) => err instanceof ToolsSandboxProviderError && err.code === "PROVIDER_UNAVAILABLE",
    );
});

test("p2r-m1: bindNewSession for a child of a Dedicated parent propagates parentSandbox.profileSnapshot into resolvedProfile", async () => {
    const h = createServiceHarness();
    const parentSnap = {
        profileId: "p17",
        programs: ["bash", "git"],
        modes: ["dedicated", "shared"],
        accessSummary: "isolated",
        supportsBackground: true,
        supportsScripts: true,
        tools: ["bash", "list_bash", "read_bash", "stop_bash"],
    };
    const origBind = h.store.bindSessionSandbox.bind(h.store);
    const seenProfiles = [];
    h.store.bindSessionSandbox = async (req) => {
        seenProfiles.push({ sessionId: req.sessionId, resolvedProfile: req.resolvedProfile });
        return origBind(req);
    };
    const parent = await h.service.bindNewSession(NON_ADMIN_ANA, {
        sessionId: "sess-ded-parent-snap",
        toolsSandbox: { kind: "dedicated", profileId: "p17" },
    });
    assert.equal(parent.kind, "dedicated");
    const parentBinding = await h.store.requireSessionSandboxBinding("sess-ded-parent-snap");
    const origGet = h.store.getToolsSandbox.bind(h.store);
    h.store.getToolsSandbox = async (id) => {
        const sb = await origGet(id);
        return sb && id === parentBinding.sandboxId ? { ...sb, profileSnapshot: parentSnap } : sb;
    };

    const child = await h.service.bindNewSession(NON_ADMIN_ANA, {
        sessionId: "sess-ded-child-snap",
        parentSessionId: "sess-ded-parent-snap",
    });
    assert.equal(child.kind, "dedicated");
    const childCall = seenProfiles.find((entry) => entry.sessionId === "sess-ded-child-snap");
    assert.ok(childCall, "child bindSessionSandbox must be invoked");
    assert.deepEqual(childCall.resolvedProfile?.profileSnapshot, parentSnap);
});

// ─── Windows profiles that one person cannot use ─────────────────────────────

const ALICE = { provider: "dev", subject: "alice", displayName: "Alice", isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const BOB = { ...ALICE, subject: "bob", displayName: "Bob" };
const NO_WINDOWS_FOLDER = "No Windows folder is set up for this account. Ask the operator.";

const osProfile = (profileId, extra = {}) => ({
    profileId, revision: "r1", label: profileId, accessSummary: "Authorized folders", modes: ["dedicated", "shared"],
    available: true, programs: [], supportsBackground: false, ...extra,
});
const OS_PROFILES = [osProfile("linux-dev"), osProfile("win-dev")];
const osOf = async ({ profileId }) => ({ tools: [], sandboxOs: profileId.startsWith("win-") ? "windows" : "linux" });

/** The service with a sandbox provider for `profiles` and a workspace provider that answers `defaultFolders`. */
function createFolderHarness({ profiles = OS_PROFILES, defaultFolders, getExecutorCapabilities = osOf } = {}) {
    return createServiceHarness({
        providers: [{ ...createFakeProvider("os-provider", profiles), getExecutorCapabilities }],
        workspaceProvider: { ...createFakeWorkspaceProvider(), ...(defaultFolders ? { defaultFolders } : {}) },
    }).service;
}
const refuseFolder = (message = NO_WINDOWS_FOLDER) => { throw Object.assign(new Error(message), { code: "WORKSPACE_FORBIDDEN" }); };
const timed = async (run) => { const started = Date.now(); const value = await run(); return { value, ms: Date.now() - started }; };

test("the profile list marks a Windows profile as unavailable for a person without a Windows folder, with the provider's text", async () => {
    const { service } = createServiceHarness({
        providers: [{ ...createFakeProvider("os-provider", OS_PROFILES), getExecutorCapabilities: osOf }],
        workspaceProvider: createWorkspaceProvider({
            roots: [{ name: "git", path: "/ws/git" }], serviceUrls: { git: "http://127.0.0.1:1" },
            plainRoots: [{ name: "win", path: "/ws/win" }], plainRootOwners: { win: { "dev:alice": "alice/trial1" } }, windowsRoot: "win",
        }),
    });
    const defaults = { deployment: { kind: "null" }, user: null, effective: { kind: "null" } };
    assert.deepEqual(await service.listToolsSandboxProfiles(ALICE), { enabled: true, profiles: OS_PROFILES, defaults });
    const [linux, windows] = OS_PROFILES;
    assert.deepEqual(await service.listToolsSandboxProfiles(BOB), {
        enabled: true,
        profiles: [linux, { ...windows, available: false, unavailableReason: NO_WINDOWS_FOLDER }], defaults,
    });
});

test("the list asks the question of session creation once for each Windows profile, and for no other profile", async () => {
    const asked = [];
    const profiles = [osProfile("linux-dev"), osProfile("win-dev"), osProfile("win-two", { revision: "r7" }), osProfile("win-off", { available: false })];
    const service = createFolderHarness({ profiles, defaultFolders: async (ctx) => { asked.push(ctx); return refuseFolder(""); } });

    const { profiles: listed } = await service.listToolsSandboxProfiles(BOB);
    const target = (profileId, profileRevision) => ({ providerId: "os-provider", profileId, profileRevision, sandboxOs: "windows" });
    assert.deepEqual(asked.map(({ owner, isSystem, target: asTarget }) => ({ owner, isSystem, target: asTarget })), [
        { owner: { provider: "dev", subject: "bob", displayName: "Bob" }, isSystem: false, target: target("win-dev", "r1") },
        { owner: { provider: "dev", subject: "bob", displayName: "Bob" }, isSystem: false, target: target("win-two", "r7") },
    ]);
    assert.ok(asked.every((ctx) => ctx.sessionId && ctx.rootSessionId === ctx.sessionId));
    // A refusal without a text still gives a reason. A profile that is off for everyone keeps none.
    assert.deepEqual(listed.map((one) => [one.profileId, one.available, Boolean(one.unavailableReason)]), [
        ["linux-dev", true, false], ["win-dev", false, true], ["win-two", false, true], ["win-off", false, false],
    ]);
    // Nothing is remembered about the person: the next list asks again.
    await service.listToolsSandboxProfiles(BOB);
    assert.equal(asked.length, 4);
});

test("only a refusal that comes within about 2 s makes a profile unavailable", async () => {
    const answers = {
        "a folder": async () => ({ home: { name: "home", root: "win", folder: "bob/trial1" } }),
        "no folder": async () => null,
        "another refusal": async () => { throw Object.assign(new Error("lookup down"), { code: "WORKSPACE_UNAVAILABLE" }); },
        "an error without a code": () => { throw new Error("lookup down"); },
        "a refusal that is too late": () => new Promise((resolve) => { setTimeout(resolve, 2_700); }).then(() => refuseFolder()),
        "no answer": () => new Promise(() => {}),
    };
    const { ms } = await timed(() => Promise.all(Object.entries(answers).map(async ([name, defaultFolders]) => {
        const { profiles } = await createFolderHarness({ defaultFolders }).listToolsSandboxProfiles(BOB);
        assert.deepEqual(profiles, OS_PROFILES, name);
    })));
    assert.ok(ms > 1_500 && ms < 4_500, `the list waited ${ms} ms`);
});

test("a list without a Windows profile does not wait for the workspace provider, and each revision tells its system once", async () => {
    let folders = 0;
    const systems = [];
    const profiles = [osProfile("linux-dev"), osProfile("linux-two")];
    const service = createFolderHarness({
        profiles,
        defaultFolders: () => { folders += 1; return new Promise(() => {}); },
        getExecutorCapabilities: async (req) => { systems.push(`${req.profileId}@${req.profileRevision}`); return osOf(req); },
    });
    const { value, ms } = await timed(() => service.listToolsSandboxProfiles(BOB));
    assert.deepEqual(value.profiles, profiles);
    assert.ok(ms < 1_500, `the list waited ${ms} ms`);
    profiles[1] = osProfile("linux-two", { revision: "r2" });
    await service.listToolsSandboxProfiles(BOB);
    assert.equal(folders, 0);
    assert.deepEqual(systems, ["linux-dev@r1", "linux-two@r1", "linux-two@r2"]);
});

test("a sandbox provider that is slow to tell the system delays only the first list, and never makes a profile unavailable", async () => {
    const waiting = [];
    let folders = 0;
    const service = createFolderHarness({
        defaultFolders: () => { folders += 1; return refuseFolder(); },
        getExecutorCapabilities: (req) => new Promise((resolve, reject) => { waiting.push({ req, resolve, reject }); }),
    });
    const alive = setInterval(() => {}, 1_000);
    try {
        const first = await timed(() => service.listToolsSandboxProfiles(BOB));
        assert.deepEqual(first.value.profiles, OS_PROFILES);
        assert.ok(first.ms > 1_500 && first.ms < 4_500, `the list waited ${first.ms} ms`);
        assert.equal(folders, 0);
        for (const { req, resolve } of waiting) resolve(await osOf(req));
        const second = await timed(() => service.listToolsSandboxProfiles(BOB));
        assert.deepEqual(second.value.profiles.map((one) => one.available), [true, false]);
        assert.ok(second.ms < 1_500, `the list waited ${second.ms} ms`);
        assert.equal(waiting.length, 2);
    } finally {
        clearInterval(alive);
    }
});

test("a system that could not be read leaves the list as it is, and the next list asks again", async () => {
    for (const noAnswer of [async () => { throw new Error("metadata down"); }, async () => null]) {
        let asked = 0;
        const service = createFolderHarness({
            defaultFolders: async () => refuseFolder(),
            getExecutorCapabilities: (req) => { asked += 1; return asked > OS_PROFILES.length ? osOf(req) : noAnswer(); },
        });
        assert.deepEqual((await service.listToolsSandboxProfiles(BOB)).profiles, OS_PROFILES);
        assert.deepEqual((await service.listToolsSandboxProfiles(BOB)).profiles.map((one) => one.available), [true, false]);
    }
});

test("with a registry view of the host, a system question that never ends does not hide the reason in later lists", async () => {
    let asked = 0;
    // The built-in registry ends a call that hangs. This view passes the provider on as it is.
    const provider = {
        ...createFakeProvider("os-provider", OS_PROFILES),
        getExecutorCapabilities: (req) => { asked += 1; return asked > OS_PROFILES.length ? osOf(req) : new Promise(() => {}); },
    };
    const service = new ToolsSandboxManagementService({
        store: new InMemoryToolsSandboxManagementStore(),
        providerRegistry: { get: () => provider, listProfiles: async () => OS_PROFILES.map((profile) => ({ providerId: provider.id, profile })) },
        workspaceProvider: { ...createFakeWorkspaceProvider(), defaultFolders: () => refuseFolder() },
    });
    const alive = setInterval(() => {}, 1_000);
    try {
        assert.deepEqual((await service.listToolsSandboxProfiles(BOB)).profiles, OS_PROFILES);
        for (const list of ["second", "third"]) {
            const { value, ms } = await timed(() => service.listToolsSandboxProfiles(BOB));
            assert.deepEqual(value.profiles.map((one) => one.unavailableReason), [undefined, NO_WINDOWS_FOLDER], list);
            assert.ok(ms < 1_500, `the ${list} list waited ${ms} ms`);
        }
        assert.equal(asked, 2 * OS_PROFILES.length);
    } finally {
        clearInterval(alive);
    }
});

test("a workspace provider that fails while it is read leaves the list as it is", async () => {
    let systems = 0;
    const { service } = createServiceHarness({
        providers: [{ ...createFakeProvider("os-provider", OS_PROFILES), getExecutorCapabilities: async (req) => { systems += 1; return osOf(req); } }],
        workspaceProvider: Object.defineProperty(createFakeWorkspaceProvider(), "defaultFolders", { get() { throw new Error("configuration unavailable"); } }),
    });
    assert.deepEqual((await service.listToolsSandboxProfiles(BOB)).profiles, OS_PROFILES);
    assert.equal(systems, 0);
});

test("without a workspace provider that names default folders, the list asks no provider anything new", async () => {
    let systems = 0;
    const service = createFolderHarness({ getExecutorCapabilities: async (req) => { systems += 1; return osOf(req); } });
    assert.deepEqual((await service.listToolsSandboxProfiles(BOB)).profiles, OS_PROFILES);
    assert.equal(systems, 0);
});

test("a Shared sandbox whose folder service gives no answer is refused for now and reserves nothing, and an unknown root for good", async () => {
    const work = { ...createFakeWorkspaceProvider(), away: true, listRoots: async () => {
        if (work.away) throw new Error("no answer");
        return [{ name: "work", path: "/work" }];
    } };
    const other = { ...createFakeWorkspaceProvider(), listRoots: async () => [{ name: "other", path: "/other" }] };
    const combined = combineWorkspaceProviders([work, other]);
    const { service, store } = createServiceHarness({ workspaceProvider: { ...createFakeWorkspaceProvider(), listRoots: (...args) => combined.listRoots(...args) } });
    const create = (root, idempotencyKey) => service.createToolsSandbox(NON_ADMIN_ANA, { name: `box-${root}`, profileId: "p17", idempotencyKey, workspace: { root, folder: "cart" } });
    await assert.rejects(create("work", "key-1"), { code: "WORKSPACE_UNAVAILABLE", retryable: true });
    work.away = false;
    await assert.rejects(create("nowhere", "key-2"), { code: "WORKSPACE_NOT_FOUND", retryable: false });
    assert.equal(store._sandboxes.size, 0);
    assert.equal((await create("work", "key-1")).name, "box-work");
});
