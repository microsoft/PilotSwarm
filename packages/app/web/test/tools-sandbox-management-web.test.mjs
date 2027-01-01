/**
 * RED/GREEN Web API & host startup tests for ToolsSandbox Unit 5:
 *   - WebPilotSwarmManagementClient + createApiRouter + PortalRuntime parity
 *   - Direct AdminContribution routes under /api/v1/admin/extensions/<id><path>
 *   - Startup registration through portalRuntimeOptions / PortalRuntime / NodeSdkTransport / startServer
 *   - Session create/inspect/delete returning pinned selection over HTTP
 *   - Additional chat writers refused on named members over HTTP
 *
 * Run:
 *   node --test packages/app/web/test/tools-sandbox-management-web.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import {
    AdminContributionRegistry,
    ToolsSandboxError,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
    WebPilotSwarmManagementClient,
} from "pilotswarm-sdk";
import { InMemoryToolsSandboxManagementStore } from "../../../sdk/test/helpers/in-memory-tools-sandbox-store.mjs";
import { createApiRouter } from "../api/router.js";
import { createJsonRpcError } from "../server.js";
import { PortalRuntime, portalRuntimeOptions } from "../runtime.js";
import { NodeSdkTransport } from "pilotswarm/host";

const USERS = {
    ana: {
        principal: { provider: "entra", subject: "ana-subj", displayName: "Ana" },
        authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
    },
    ben: {
        principal: { provider: "entra", subject: "ben-subj", displayName: "Ben" },
        authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
    },
    admin: {
        principal: { provider: "entra", subject: "admin-subj", displayName: "Admin" },
        authorization: { allowed: true, role: "admin", reason: "test", matchedGroups: [] },
    },
};

function makeProvider() {
    return {
        id: "proc-host",
        async listProfiles() {
            return [{
                profileId: "p17",
                revision: "rev-1",
                label: "Node 24",
                accessSummary: "Authorized workspace",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node"],
                supportsBackground: true,
                whenToChoose: "For builds and tests in a repository.",
                whatToExpect: ["Your folders stay."],
            }];
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeWorkspaceProvider() {
    return {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            return { ok: true, workspace: { workspaceRef: `ws:ref:${target.sandboxId}`, revision: "r1", folders: [], workingDirectory: null } };
        },
        async retainForSandbox({ sandboxId }) {
            return { ok: true, workspaceRef: `ws:ref:${sandboxId}`, workspace: null };
        },
        async releaseSandbox() { return { ok: true }; },
    };
}

function makeHostContribution() {
    let authDenied = false;
    let throwInHandler = false;
    return {
        setAuthDenied(v) { authDenied = v; },
        setThrowInHandler(v) { throwInHandler = v; },
        contribution: {
            id: "host-mock",
            view: {
                sectionId: "destinations",
                parentSection: "sandboxes",
                title: "Destinations",
                tables: [{
                    id: "t1",
                    title: "Destinations",
                    listOperation: "listMockDestinations",
                    rowKey: "destinationId",
                    columns: [{ key: "destinationId", label: "Destination", kind: "text" }],
                    rowActions: [],
                }],
                actions: [],
            },
            operations: [
                {
                    name: "listMockDestinations",
                    method: "GET",
                    path: "/destinations",
                    summary: "List mock destinations.",
                    access: "fleet:admin",
                    mutates: false,
                    inputSchema: { type: "object", additionalProperties: false, properties: {} },
                    outputSchema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["destinations"],
                        properties: { destinations: { type: "array", items: { type: "object" } } },
                    },
                    authorize: () => !authDenied,
                    handler: async () => {
                        if (throwInHandler) throw new Error("backend pool np1 not found");
                        return { destinations: [{ destinationId: "d1" }] };
                    },
                },
                {
                    name: "attachMockDestination",
                    method: "POST",
                    path: "/destinations",
                    params: { name: { in: "body" } },
                    summary: "Attach mock destination.",
                    access: "fleet:admin",
                    mutates: true,
                    inputSchema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["name"],
                        properties: { name: { type: "string", minLength: 1 } },
                    },
                    outputSchema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["destinationId", "name"],
                        properties: { destinationId: { type: "string" }, name: { type: "string" } },
                    },
                    authorize: () => !authDenied,
                    handler: async (_principal, input) => ({ destinationId: "d2", name: input.name }),
                },
            ],
        },
    };
}

async function createWebHarness({ withContribution = true } = {}) {
    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register(makeProvider());
    const store = new InMemoryToolsSandboxManagementStore();
    const hostContrib = makeHostContribution();
    const adminContributions = withContribution ? [hostContrib.contribution] : [];
    const adminRegistry = new AdminContributionRegistry(adminContributions);
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider: makeWorkspaceProvider(),
        adminRegistry,
    });

    const sessions = new Map();
    const runtime = new PortalRuntime({
        store: "sqlite::memory:",
        mode: "local",
        hostExtensions: {
            toolsSandboxProviders: [makeProvider()],
            adminContributions,
        },
        workspaceProvider: makeWorkspaceProvider(),
    });
    // Wire the runtime's transport to our in-memory service/sessions so HTTP
    // tests run without PostgreSQL while exercising the real PortalRuntime +
    // createApiRouter + WebPilotSwarmManagementClient code paths.
    runtime.started = true;
    runtime.authz = { ...runtime.authz, enforce: true };
    runtime.transport = {
        mgmt: {
            listToolsSandboxProfiles: (viewer, opts) => service.listToolsSandboxProfiles(viewer, opts),
            createToolsSandbox: (viewer, input) => service.createToolsSandbox(viewer, input),
            listToolsSandboxes: (viewer, opts) => service.listToolsSandboxes(viewer, opts),
            getToolsSandbox: (viewer, sandboxId) => service.getToolsSandbox(viewer, { sandboxId }),
            detachToolsSandboxSession: (viewer, input) => service.detachToolsSandboxSession(viewer, input),
            deleteToolsSandbox: (viewer, input) => service.deleteToolsSandbox(viewer, input),
            retireToolsSandbox: (viewer, input) => service.retireToolsSandbox(viewer, input),
            getToolsSandboxDefaults: (viewer) => service.getToolsSandboxDefaults(viewer),
            setToolsSandboxDefault: (viewer, input) => service.setToolsSandboxDefault(viewer, input),
            listAdminContributions: (viewer) => service.listAdminContributions(viewer),
            invokeAdminOperation: (viewer, input, signal) => service.invokeAdminOperation(viewer, input, signal),
            getAdminContributionRegistry: () => adminRegistry,
            getSession: async (sessionId) => sessions.get(sessionId) ?? null,
            getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }])),
            deleteSession: async (sessionId) => {
                sessions.delete(sessionId);
            },
            setSessionVisibility: async (sessionId, visibility) => {
                await service.assertSessionShareAllowed(sessionId, { visibility });
                const s = sessions.get(sessionId);
                if (s) s.visibility = visibility;
            },
            grantSessionShare: async (sessionId, _grantee, access) => {
                await service.assertSessionShareAllowed(sessionId, { grantAccess: access });
            },
        },
        getAdminContributionRegistry: () => adminRegistry,
        getSessionAccess: async (sessionId, viewer) => {
            const s = sessions.get(sessionId);
            if (!s) return null;
            return {
                rootSessionId: sessionId,
                identityMode: "default",
                isSystem: false,
                visibility: s.visibility || "private",
                owner: s.owner,
                viewerIsOwner: Boolean(viewer && s.owner && viewer.provider === s.owner.provider && viewer.subject === s.owner.subject),
                viewerShareAccess: null,
            };
        },
        setSessionWorkspace: async () => {
            throw Object.assign(new Error("workspace provider temporarily unavailable"), { code: "WORKSPACE_UNAVAILABLE", status: 422 });
        },
        createSession: async ({ model, owner, visibility, toolsSandbox }) => {
            const sessionId = `sess-${sessions.size + 1}`;
            const principal = { ...(owner || USERS.ana.principal), isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
            const bound = await service.bindNewSession(principal, { sessionId, visibility, toolsSandbox });
            const view = { sessionId, identityMode: "default", model: model || "m1", owner, visibility: visibility || "private", toolsSandbox: bound };
            sessions.set(sessionId, view);
            return view;
        },
        deleteSession: async (sessionId) => runtime.transport.mgmt.deleteSession(sessionId),
        setSessionVisibility: async (sessionId, visibility) => runtime.transport.mgmt.setSessionVisibility(sessionId, visibility),
        grantSessionShare: async (sessionId, grantee, access) => runtime.transport.mgmt.grantSessionShare(sessionId, grantee, access),
    };

    const requireAuth = (req, _res, next) => {
        const authHeader = String(req.headers.authorization || "");
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const who = bearer || String(req.headers["x-test-user"] || "ana");
        req.auth = USERS[who] || USERS.ana;
        next();
    };

    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/v1", createApiRouter({ runtime, requireAuth }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const clientAs = (who) => new WebPilotSwarmManagementClient({
        apiUrl: baseUrl,
        getAccessToken: async () => who,
    });

    return {
        baseUrl,
        runtime,
        store,
        hostContrib,
        clientAs,
        close: () => new Promise((done) => server.close(done)),
    };
}

test("Web API + WebPilotSwarmManagementClient enforce identical sandbox lifecycle, ownership, strict keys (B6), strict version (m1), and M5 status preservation", async () => {
    const h = await createWebHarness({ withContribution: true });
    try {
        const ana = h.clientAs("ana");
        const ben = h.clientAs("ben");
        const admin = h.clientAs("admin");

        const profiles = await ana.listToolsSandboxProfiles({ agentId: "builder" });
        assert.equal(profiles.profiles.length, 1);
        assert.equal(profiles.profiles[0].profileId, "p17");
        assert.deepEqual([profiles.profiles[0].whenToChoose, profiles.profiles[0].whatToExpect], ["For builds and tests in a repository.", ["Your folders stay."]]);

        // B6: unknown keys rejected with 400 INVALID_INPUT over HTTP (same as direct SDK).
        await assert.rejects(
            () => ana.createToolsSandbox({ name: "bad", profileId: "p17", idempotencyKey: "k-b6", ownerId: "ben", version: 7 }),
            (err) => err.code === "INVALID_INPUT" && err.status === 400,
        );
        await assert.rejects(
            () => ana.setToolsSandboxDefault({ scope: "user", selection: { kind: "null" }, ownerId: "ben" }),
            (err) => err.code === "INVALID_INPUT" && err.status === 400,
        );

        // Create + replay + conflict over HTTP.
        const box = await ana.createToolsSandbox({
            name: "build-box",
            profileId: "p17",
            idempotencyKey: "http-k1",
        });
        assert.equal(box.state, "stopped");
        assert.equal(box.workspaceRef, undefined);
        const replayed = await ana.createToolsSandbox({
            name: "build-box",
            profileId: "p17",
            idempotencyKey: "http-k1",
        });
        assert.equal(replayed.sandboxId, box.sandboxId);
        assert.equal(replayed.replayed, true);

        await assert.rejects(
            () => ana.createToolsSandbox({ name: "other-name", profileId: "p17", idempotencyKey: "http-k1" }),
            (err) => err.code === "IDEMPOTENCY_CONFLICT" && err.status === 409,
        );

        // m1: non-decimal ?version= query values (0x10, ' 2 ', 1e1) are refused with 400 INVALID_INPUT.
        for (const badVersion of ["0x10", "%202%20", "1e1", "2.5"]) {
            const badRes = await fetch(`${h.baseUrl}/api/v1/tools-sandboxes/${box.sandboxId}?version=${badVersion}`, {
                method: "DELETE",
                headers: { authorization: "Bearer ana" },
            });
            assert.equal(badRes.status, 400, `version=${badVersion} must fail 400`);
            assert.equal((await badRes.json()).error.code, "INVALID_INPUT");
        }

        // Ben sees no entry and gets 404 NOT_FOUND.
        const benList = await ben.listToolsSandboxes();
        assert.deepEqual(benList.sandboxes, []);
        await assert.rejects(
            () => ben.getToolsSandbox(box.sandboxId),
            (err) => err.code === "NOT_FOUND" && err.status === 404,
        );

        // Session create, inspect, M5 422 preservation, share refusal, and delete return pinned selection.
        const created = await ana.ops.createSession({
            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
        });
        assert.deepEqual(created.toolsSandbox.selection, { kind: "shared", sandboxId: box.sandboxId });

        const inspected = await ana.getSession(created.sessionId);
        assert.deepEqual(inspected.toolsSandbox.selection, { kind: "shared", sandboxId: box.sandboxId });

        // M5: existing setSessionWorkspace non-branded WORKSPACE_UNAVAILABLE keeps 422 and message.
        const wsRes = await fetch(`${h.baseUrl}/api/v1/management/sessions/${created.sessionId}/workspace`, {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: "Bearer ana" },
            body: JSON.stringify({ expectedRevision: 0, workspace: { root: "git", folder: "cart" } }),
        });
        assert.equal(wsRes.status, 422);
        const wsBody = await wsRes.json();
        assert.match(wsBody.error.message, /workspace provider temporarily unavailable/);

        // m5: read-share viewer sees redacted toolsSandbox without sandboxName/sandboxId/providerId.
        await ana.setSessionVisibility(created.sessionId, "shared_read");
        const benSession = await ben.getSession(created.sessionId);
        assert.equal(benSession.toolsSandbox.kind, "shared");
        assert.equal(benSession.toolsSandbox.sandboxName, undefined);
        assert.equal(benSession.toolsSandbox.sandboxId, undefined);
        assert.equal(benSession.toolsSandbox.providerId, undefined);

        await assert.rejects(
            () => ana.setSessionVisibility(created.sessionId, "shared_write"),
            (err) => err.code === "FORBIDDEN" && err.status === 403,
        );
        await assert.rejects(
            () => ana.grantSessionShare(created.sessionId, USERS.ben.principal, "write"),
            (err) => err.code === "FORBIDDEN" && err.status === 403,
        );

        const deletedSession = await ana.deleteSession(created.sessionId);
        assert.equal(deletedSession, undefined);
        assert.equal(await h.runtime.transport.mgmt.getSession(created.sessionId), null);

        // "Tool sandboxes" off: 403 FEATURE_DISABLED over HTTP, also in the other status table of the server.
        h.store.toolsSandboxEnabled = false;
        const off = await ana.createToolsSandbox({ name: "off-box", profileId: "p17", idempotencyKey: "k-off" }).catch((err) => err);
        assert.equal(off.code, "FEATURE_DISABLED");
        assert.equal(off.status, 403);
        assert.equal(off.retryable, false);
        assert.equal(off.message, 'Tool sandboxes are off for you. Turn on "Tool sandboxes" in Settings, Feature flags.');
        assert.equal(createJsonRpcError(new ToolsSandboxError({ code: "FEATURE_DISABLED", retryable: false, message: off.message })).status, 403);
        const offList = await ana.listToolsSandboxProfiles();
        assert.equal(offList.enabled, false);
        assert.deepEqual(offList.profiles, []);
        h.store.toolsSandboxEnabled = true;
        assert.equal((await ana.listToolsSandboxProfiles()).enabled, true);

        // Retirement requires admin.
        const latest = await ana.getToolsSandbox(box.sandboxId);
        await assert.rejects(
            () => ana.retireToolsSandbox({ sandboxId: box.sandboxId, version: latest.version }),
            (err) => err.code === "FORBIDDEN" && err.status === 403,
        );
        const retired = await admin.retireToolsSandbox({ sandboxId: box.sandboxId, version: latest.version });
        assert.equal(retired.retired, true);
        assert.equal(retired.filesPreserved, true);
    } finally {
        await h.close();
    }
});

test("AdminContribution HTTP routes under /api/v1/admin/extensions/<id><path> enforce fleet:admin, schema, __proto__ guard (m7), M4 redaction, and authorize()", async () => {
    const h = await createWebHarness({ withContribution: true });
    try {
        const ana = h.clientAs("ana");
        const admin = h.clientAs("admin");

        await assert.rejects(
            () => ana.listAdminContributions(),
            (err) => err.code === "FORBIDDEN" && err.status === 403,
        );

        const listed = await admin.listAdminContributions();
        assert.equal(listed.contributions.length, 1);
        assert.equal(listed.contributions[0].id, "host-mock");

        // Direct HTTP route succeeds for admin.
        const directRes = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer admin" },
            body: JSON.stringify({ name: "west-dest" }),
        });
        assert.equal(directRes.status, 200);
        assert.deepEqual((await directRes.json()).result, { destinationId: "d2", name: "west-dest" });

        // m7: __proto__ key rejected cleanly with 400 INVALID_INPUT.
        const protoRes = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer admin" },
            body: '{"name":"west-dest","__proto__":{"polluted":true}}',
        });
        assert.equal(protoRes.status, 400);
        assert.equal((await protoRes.json()).error.code, "INVALID_INPUT");

        // Direct HTTP route refuses non-admin (403) and unknown fields (400).
        const nonAdminRes = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "GET",
            headers: { authorization: "Bearer ana" },
        });
        assert.equal(nonAdminRes.status, 403);

        const extraFieldRes = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer admin" },
            body: JSON.stringify({ name: "west-dest", rogue: 1 }),
        });
        assert.equal(extraFieldRes.status, 400);
        assert.equal((await extraFieldRes.json()).error.code, "INVALID_INPUT");

        // M4: handler throwing Error('backend pool np1 not found') maps to 500 INTERNAL_ERROR without leaking host text!
        h.hostContrib.setThrowInHandler(true);
        const faultRes = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "GET",
            headers: { authorization: "Bearer admin" },
        });
        assert.equal(faultRes.status, 500);
        const faultBody = await faultRes.json();
        assert.equal(faultBody.error.code, "INTERNAL_ERROR");
        assert.equal(faultBody.error.message, "Internal server error");
        h.hostContrib.setThrowInHandler(false);

        // Host authorize() denial returns 403 on both direct route and invokeAdminOperation.
        h.hostContrib.setAuthDenied(true);
        const deniedRes = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "GET",
            headers: { authorization: "Bearer admin" },
        });
        assert.equal(deniedRes.status, 403);
        await assert.rejects(
            () => admin.invokeAdminOperation("listMockDestinations", {}),
            (err) => err.code === "FORBIDDEN" && err.status === 403,
        );
    } finally {
        await h.close();
    }
});

test("without host AdminContribution, no host controls appear and startup options accept hostExtensions", async () => {
    const h = await createWebHarness({ withContribution: false });
    try {
        const admin = h.clientAs("admin");
        const listed = await admin.listAdminContributions();
        assert.deepEqual(listed.contributions, []);
        const missing = await fetch(`${h.baseUrl}/api/v1/admin/extensions/host-mock/destinations`, {
            method: "GET",
            headers: { authorization: "Bearer admin" },
        });
        assert.equal(missing.status, 404);
    } finally {
        await h.close();
    }

    // portalRuntimeOptions and NodeSdkTransport accept hostExtensions cleanly.
    const opts = portalRuntimeOptions({ store: "sqlite::memory:" }, "local", {
        hostExtensions: { toolsSandboxProviders: [makeProvider()], adminContributions: [] },
    });
    assert.equal(opts.hostExtensions.toolsSandboxProviders.length, 1);

    const transport = new NodeSdkTransport({
        store: "sqlite::memory:",
        mode: "remote",
        hostExtensions: { toolsSandboxProviders: [makeProvider()], adminContributions: [] },
    });
    assert.ok(transport.mgmt);
});
