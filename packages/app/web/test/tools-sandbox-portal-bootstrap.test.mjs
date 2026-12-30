/**
 * Real PortalRuntime + createApiRouter integration tests for ToolsSandbox (NB1, NB4, M9, recovery ack):
 *   - Uses the REAL PortalRuntime, REAL NodeSdkTransport, REAL PilotSwarmManagementClient,
 *     and REAL AdminContributionRegistry (no stubbed registry!)
 *   - Verifies GET /api/v1/bootstrap returns 200 with zero providers / zero contributions (Worker-only)
 *   - Verifies GET /api/v1/bootstrap returns 200 with SupervisedProcessToolsSandboxProvider + AdminContribution
 *   - Verifies real PortalRuntime M9 non-owner redaction on getSession / listSessions / listSessionsPage
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import {
    AdminContributionRegistry,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxWorkspaceRevision,
    validateToolsSandboxWorkspace,
} from "pilotswarm-sdk";
import { InMemoryToolsSandboxManagementStore } from "../../../sdk/test/helpers/in-memory-tools-sandbox-store.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../../../sdk/test/helpers/supervised-process-tools-sandbox.mjs";
import { createApiRouter } from "../api/router.js";
import { PortalRuntime, portalRuntimeOptions } from "../runtime.js";

const ANA = {
    principal: { provider: "entra", subject: "ana-subj", displayName: "Ana" },
    authorization: { allowed: true, role: "admin", reason: "test", matchedGroups: [] },
};

const BEN = {
    principal: { provider: "entra", subject: "ben-subj", displayName: "Ben" },
    authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
};

const ADA = {
    principal: { provider: "entra", subject: "ada-subj", displayName: "Ada" },
    authorization: { allowed: true, role: "admin", reason: "test", matchedGroups: [] },
};

function makeContribution() {
    return {
        id: "host-real-test",
        view: {
            sectionId: "destinations",
            parentSection: "sandboxes",
            title: "Destinations",
            tables: [{
                id: "dest-table",
                title: "Destinations",
                listOperation: "listRealTestDestinations",
                rowKey: "destId",
                columns: [{ key: "name", label: "Name", kind: "text" }],
                rowActions: [],
            }],
            actions: [],
        },
        operations: [{
            name: "listRealTestDestinations",
            method: "GET",
            path: "/destinations",
            summary: "List destinations.",
            access: "fleet:admin",
            mutates: false,
            inputSchema: { type: "object", additionalProperties: false, properties: {} },
            outputSchema: {
                type: "object",
                additionalProperties: false,
                required: ["destinations"],
                properties: { destinations: { type: "array", items: { type: "object" } } },
            },
            authorize: () => true,
            handler: async () => ({ destinations: [{ destId: "d1", name: "West" }] }),
        }],
    };
}

function makeWorkspaceProvider() {
    return {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            const folders = [{ name: "work", sourceRef: "src-1", checkoutRef: "chk-1", readOnly: false, required: true }];
            return {
                ok: true,
                workspace: validateToolsSandboxWorkspace({
                    workspaceRef: `ws-${target.sandboxId}`,
                    revision: computeToolsSandboxWorkspaceRevision({ folders }),
                    folders,
                    workingDirectory: { folder: "work", relativePath: "cart" },
                }),
            };
        },
        async retainForSandbox({ sandboxId }) {
            const folders = [{ name: "work", sourceRef: "src-1", checkoutRef: "chk-1", readOnly: false, required: true }];
            const workspace = validateToolsSandboxWorkspace({
                workspaceRef: `ws-${sandboxId}`,
                revision: computeToolsSandboxWorkspaceRevision({ folders }),
                folders,
                workingDirectory: { folder: "work", relativePath: "cart" },
            });
            return { ok: true, workspaceRef: workspace.workspaceRef, workspace };
        },
        async releaseSandbox() { return { ok: true }; },
    };
}

async function startRouterForRuntime(runtime, authUser = ANA) {
    const app = express();
    app.use(express.json());
    app.use("/api/v1", createApiRouter({
        runtime,
        requireAuth: (req, _res, next) => {
            const who = { ben: BEN, ada: ADA }[req.headers["x-test-user"]] ?? authUser;
            req.auth = { ok: true, status: 200, ...who };
            next();
        },
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return {
        port,
        async close() {
            await new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections?.();
            });
        },
    };
}

test("NB1: real PortalRuntime.getBootstrap() returns 200 with zero providers and zero host AdminContributions (Worker-only)", async () => {
    // Construct REAL PortalRuntime through portalRuntimeOptions with NO stubbed mgmt/registry.
    const runtime = new PortalRuntime(portalRuntimeOptions({ store: "sqlite::memory:" }, "remote"));
    // Mark started without touching external DB; transport and transport.mgmt are the real instances.
    runtime.started = true;
    runtime.transport.listCreatableAgents = async () => [];
    runtime.transport.getWorkflowCapabilities = async () => ({ schema: 1, enabled: true });

    const { port, close } = await startRouterForRuntime(runtime);
    try {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1/bootstrap`);
        assert.equal(res.status, 200, "Worker-only bootstrap must return 200, never 500");
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.deepEqual(body.toolsSandbox, {
            hasManagedProviders: false,
            hasAdminContributions: false,
        });
    } finally {
        await close();
    }
});

test("NB1: real PortalRuntime.getBootstrap() advertises true for real SupervisedProcessToolsSandboxProvider and real AdminContribution", async () => {
    const runtime = new PortalRuntime(portalRuntimeOptions({ store: "sqlite::memory:" }, "remote", {
        hostExtensions: {
            toolsSandboxProviders: [new SupervisedProcessToolsSandboxProvider()],
            adminContributions: [makeContribution()],
        },
        workspaceProvider: makeWorkspaceProvider(),
    }));
    runtime.started = true;
    runtime.transport.listCreatableAgents = async () => [];
    runtime.transport.getWorkflowCapabilities = async () => ({ schema: 1, enabled: true });

    const { port, close } = await startRouterForRuntime(runtime);
    try {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1/bootstrap`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.deepEqual(body.toolsSandbox, {
            hasManagedProviders: true,
            hasAdminContributions: true,
        });
    } finally {
        await close();
    }
});

test("M9: real PortalRuntime redacts shared sandboxName for non-owners", async () => {
    const provider = new SupervisedProcessToolsSandboxProvider({
        profiles: [{
            profileId: "proc-node24",
            revision: "r1",
            label: "Build West · Node 24",
            accessSummary: "Authorized workspace",
            modes: ["dedicated", "shared"],
            available: true,
            programs: ["node"],
            supportsBackground: true,
        }],
    });
    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register(provider);
    const store = new InMemoryToolsSandboxManagementStore();
    const adminRegistry = new AdminContributionRegistry([]);
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider: makeWorkspaceProvider(),
        adminRegistry,
    });
    const anaCaller = { provider: "entra", subject: "ana-subj", displayName: "Ana", isAdmin: true, adminScope: "all", roles: ["admin"] };
    const box = await service.createToolsSandbox(anaCaller, {
        name: "build-box",
        profileId: "proc-node24",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "real-rt-box-1",
    });
    const binding = await service.bindNewSession(anaCaller, {
        sessionId: "sess-ana-1",
        lifetimeId: "life-1",
        toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
    });

    const sessionRecord = {
        sessionId: "sess-ana-1",
        identityMode: "default",
        title: "Fix totals",
        status: "idle",
        visibility: "shared_read",
        owner: { provider: "entra", subject: "ana-subj", displayName: "Ana" },
        toolsSandbox: binding,
    };

    const runtime = new PortalRuntime(portalRuntimeOptions({ store: "sqlite::memory:" }, "remote", {
        toolsSandboxProviders: [provider],
        workspaceProvider: makeWorkspaceProvider(),
    }));
    runtime.started = true;
    runtime.authz = { ...runtime.authz, enforce: true };
    runtime.transport.mgmt.getSession = async (id) => (id === "sess-ana-1" ? { ...sessionRecord } : null);
    runtime.transport.getSessionIdentities = async (ids) => new Map(ids.map((id) => [id, { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }]));
    runtime.transport.mgmt.listSessionsVisible = async () => [{ ...sessionRecord }];
    runtime.transport.mgmt.listSessionsPage = async () => ({ sessions: [{ ...sessionRecord }], hasMore: false, nextCursor: null });
    runtime.transport.getSessionAccess = async (id, viewer) => (id === "sess-ana-1" ? {
        sessionId: "sess-ana-1",
        rootSessionId: "sess-ana-1",
        identityMode: "default",
        isSystem: false,
        visibility: "shared_read",
        owner: sessionRecord.owner,
        viewerIsOwner: Boolean(viewer && viewer.provider === "entra" && viewer.subject === "ana-subj"),
        viewerShareAccess: viewer?.subject === "ben-subj" ? "read" : null,
    } : null);

    const { port, close } = await startRouterForRuntime(runtime);
    try {
        // Ana (owner) sees build-box
        const anaRes = await fetch(`http://127.0.0.1:${port}/api/v1/sessions/sess-ana-1`);
        assert.equal(anaRes.status, 200);
        const anaBody = await anaRes.json();
        assert.equal(anaBody.result.toolsSandbox.sandboxName, "build-box");

        // Ben (read-only viewer) gets redacted view with zero sandboxName/sandboxId
        const benRes = await fetch(`http://127.0.0.1:${port}/api/v1/sessions/sess-ana-1`, {
            headers: { "x-test-user": "ben" },
        });
        assert.equal(benRes.status, 200);
        const benBody = await benRes.json();
        assert.equal(benBody.result.toolsSandbox.kind, "shared");
        assert.equal(benBody.result.toolsSandbox.sandboxName ?? null, null);
        assert.equal(benBody.result.toolsSandbox.sandboxId ?? null, null);

        // Nothing that he reads names the sandbox, in the lists too. An administrator of all finds its ID, because he may stop it.
        const names = (text) => text.includes(box.sandboxId) || text.includes("build-box");
        const read = async (path, user) => (await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { headers: { "x-test-user": user } })).text();
        for (const path of ["/sessions/sess-ana-1", "/sessions", "/management/sessions"]) {
            const seen = await read(path, "ben");
            assert.match(seen, /"kind":"shared"/, path);
            assert.equal(names(seen), false, `${path}: ${seen}`);
        }
        assert.equal(names(await read("/sessions/sess-ana-1", "ada")), true);
        runtime.authz.adminScope = "cluster";
        assert.equal(names(await read("/sessions/sess-ana-1", "ada")), false);
    } finally {
        await close();
    }
});
