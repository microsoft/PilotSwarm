/**
 * f14 RED/GREEN backwards-compatibility tests against `main` (`a8a2e2fc`):
 *   1. `deleteSession` returns `void` (`undefined`) across PilotSwarmManagementClient,
 *      WebPilotSwarmManagementClient, WebPilotSwarmClient, and NodeSdkTransport (both when
 *      deleting an existing session and when the session is missing); MCP `delete_session`
 *      returns exact `{ deleted: true }`.
 *   2. `createSessionForWorkflow` succeeds as on `main` when the post-kickoff
 *      `getSession` read-back fails for a Worker session.
 *   3. The constructor of a Worker calls no public method that a class of the host can
 *      override, and clients that a host makes without their constructor still work.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
    PilotSwarmClient,
    PilotSwarmManagementClient,
    PilotSwarmWorker,
    WebPilotSwarmClient,
    WebPilotSwarmManagementClient,
} from "../../dist/index.js";
import { NodeSdkTransport } from "../../../app/host/src/node-sdk-transport.js";
import { createMcpServer } from "../../../app/mcp/dist/src/server.js";
import { DEFAULT_IDENTITY } from "../helpers/no-sandbox-catalog.mjs";

test("f14: deleteSession returns undefined (void) for both existing and missing sessions across SDK, Web clients, and NodeSdkTransport", async () => {
    // 1. PilotSwarmManagementClient.deleteSession -> undefined on missing session AND existing session
    const deletedIds = [];
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    mgmt._ensureStarted = () => {};
    mgmt._catalog = {
        ...DEFAULT_IDENTITY,
        getDescendantSessionIds: async () => [],
        getSession: async (id) => (id === "sess-live" ? { sessionId: id, state: "pending", isSystem: false } : null),
        updateSession: async () => {},
        softDeleteSession: async (id) => { deletedIds.push(id); },
    };
    mgmt._duroxideClient = { deleteInstance: async () => {} };
    mgmt._readOrchestrationVersion = async () => null;
    mgmt.getSession = async (id) => (id === "sess-live"
        ? {
            sessionId: id,
            status: "pending",
            orchestrationStatus: "Unknown",
            isSystem: false,
            toolsSandbox: { kind: "null", selection: { kind: "null" }, membershipState: "active" },
        }
        : null);

    const missingResult = await mgmt.deleteSession("sess-missing");
    assert.equal(missingResult, undefined, "missing session deleteSession must return undefined as on main");

    const liveResult = await mgmt.deleteSession("sess-live", "cleanup");
    assert.equal(liveResult, undefined, "existing session deleteSession must return undefined as on main");
    assert.deepEqual(deletedIds, ["sess-live"]);

    // 2. WebPilotSwarmManagementClient & WebPilotSwarmClient -> undefined
    const fakeApi = { call: async () => ({ sessionId: "s1", deleted: true }) };
    const webMgmt = Object.create(WebPilotSwarmManagementClient.prototype);
    webMgmt._api = fakeApi;
    assert.equal(await webMgmt.deleteSession("s1"), undefined);

    const webClient = Object.create(WebPilotSwarmClient.prototype);
    webClient._api = fakeApi;
    assert.equal(await webClient.deleteSession("s1"), undefined);

    // 3. NodeSdkTransport.deleteSession -> undefined
    const transport = Object.create(NodeSdkTransport.prototype);
    transport.mgmt = { deleteSession: async () => ({ sessionId: "s1", deleted: true }) };
    transport.sessionHandles = new Map([["s1", {}]]);
    assert.equal(await transport.deleteSession("s1"), undefined);
    assert.equal(transport.sessionHandles.has("s1"), false);
});

test("f14: MCP delete_session returns exact main body { deleted: true } without extra keys", async () => {
    const ctx = {
        client: {
            deleteSession: async () => undefined,
        },
        mgmt: {
            listSessions: async () => [],
            getSession: async (id) => ({
                sessionId: id,
                identityMode: "default",
                status: "idle",
                orchestrationStatus: "Running",
                isSystem: false,
                toolsSandbox: { kind: "null", selection: { kind: "null" }, membershipState: "active" },
            }),
            deleteSession: async () => undefined,
            getDefaultModel: async () => "mock:model",
        },
        facts: { async readFacts() { return { count: 0, facts: [] }; } },
        enhancedFacts: null,
        graph: null,
        api: null,
        web: null,
        admin: false,
        webMode: false,
        role: "user",
        authz: { ownershipEnforced: false, defaultVisibility: "private", systemVisibility: "private" },
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
    };
    const server = createMcpServer(ctx);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "f14-mcp-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
        const sid = "11111111-1111-4111-8111-111111111111";
        const res = await client.callTool({ name: "delete_session", arguments: { session_id: sid } });
        assert.equal(res.isError ?? false, false, res.content?.[0]?.text);
        assert.deepEqual(JSON.parse(res.content[0].text), { deleted: true });
    } finally {
        await client.close();
    }
});

test("f14: createSessionForWorkflow succeeds as on main when post-kickoff getSession read-back fails for a Worker session", async () => {
    const sent = [];
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    mgmt._ensureStarted = () => {};
    mgmt._definitionFailure = (err) => err;
    mgmt._catalog = {};
    mgmt.prepareSessionForWorkflow = async () => ({
        ref: "pkg/echo-flow",
        title: "Echo Flow",
        packageId: "pkg-1",
        sha256: "abc123",
        systemMessage: "sys",
        kickoff: "hello",
    });
    mgmt.attachSessionWorkflowPackage = async () => {};
    mgmt.deleteSession = async () => {
        throw new Error("deleteSession should not be called after kickoff");
    };
    // Simulate transient post-kickoff read-back failure (as handled by `.catch(() => null)` on main).
    mgmt.getSession = async () => {
        throw new Error("transient read-back timeout");
    };

    const fakeSessionClient = {
        createSession: async () => ({
            sessionId: "sess-wf-worker-1",
            toolsSandbox: { kind: "null", selection: { kind: "null" }, membershipState: "active" },
            send: async (prompt) => { sent.push(prompt); },
        }),
    };

    const result = await mgmt.createSessionForWorkflow("pkg/echo-flow", {
        client: fakeSessionClient,
        owner: { provider: "aad", subject: "ana", displayName: "Ana" },
        reasoningEffort: "medium",
    });
    assert.deepEqual(sent, ["hello"]);
    assert.equal(result.sessionId, "sess-wf-worker-1");
    assert.equal(result.model, null);
    assert.equal(result.reasoningEffort, "medium");
    assert.equal(result.workflowRef, "pkg/echo-flow");
    assert.equal(result.title, "Echo Flow");
});

test("a class of the host on top of PilotSwarmWorker: its own methods are not called while it is built, and are called after that", async () => {
    class HostWorker extends PilotSwarmWorker {
        calls = [];
        setWorkspaceProvider(provider) { this.calls.push("workspace"); super.setWorkspaceProvider(provider); }
        registerToolsSandboxProvider(provider) { this.calls.push(provider.id); super.registerToolsSandboxProvider(provider); }
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-host-worker-"));
    const sandboxProvider = (id) => ({ id, listProfiles: async () => [], acquire: async () => { throw new Error("unused"); }, releaseSession: async () => {}, stop: async () => {}, release: async () => {} });
    const workspaceProvider = { listRoots: async () => [], ensureAttached: async () => ({ ok: false }), release: async () => {} };
    const worker = new HostWorker({ store: "sqlite::memory:", disableManagementAgents: true, sessionStateDir: path.join(dir, "sessions"), workspaceProvider, toolsSandboxProviders: [sandboxProvider("first")] });
    try {
        assert.deepEqual(worker.calls, []);
        assert.equal(worker.sessionManager.getWorkspaceProvider(), workspaceProvider);
        assert.equal(worker.toolsSandboxRegistry.get("first")?.id, "first");
        worker.registerToolsSandboxProvider(sandboxProvider("second"));
        worker.setWorkspaceProvider(null);
        assert.deepEqual(worker.calls, ["second", "workspace"]);
        assert.equal(worker.sessionManager.getWorkspaceProvider(), null);
    } finally {
        await worker.sessionManager.shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("clients that a host makes without their constructor: a session on the Worker needs none of the new fields", async () => {
    const mgmt = Object.assign(Object.create(PilotSwarmManagementClient.prototype), { config: {} });
    assert.equal(await mgmt._resolvePortalSessionSandbox("s-1"), "null");

    const asked = [];
    const client = Object.assign(Object.create(PilotSwarmClient.prototype), {
        _catalog: { requireSessionSandboxBinding: async (id) => { asked.push(id); return { kind: "null", membershipState: "active" }; } },
    });
    await client._assertSessionNotDetached("s-1");
    assert.deepEqual(asked, ["s-1"]);
});
