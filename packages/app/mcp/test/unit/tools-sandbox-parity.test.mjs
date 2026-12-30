/**
 * Cross-surface parity test for ToolsSandbox Unit 6a:
 * Walks the shared Unit 5 operation list (derived from protocol.js) and asserts:
 *   1. MCP, Agent Tools, and CLI expose every operation with identical argument names.
 *   2. Every refusal code passes through unchanged on MCP, Agent Tools, and CLI.
 *   3. Owner scoping holds identically across all surfaces (another owner sees no entry).
 *   4. Host AdminContribution extensions appear ONLY when registered at startup,
 *      with zero host-specific controls otherwise.
 *   5. Person attribution uses `{ by: "a person", name? }` with zero email/provider/subject.
 *   6. Session create & inspect carry `toolsSandbox` on all three surfaces.
 *
 * Run:
 *   node --test packages/app/mcp/test/unit/tools-sandbox-parity.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { OPERATIONS, getOperation } from "pilotswarm-sdk/api";
import { InMemoryToolsSandboxManagementStore } from "../../../../sdk/test/helpers/in-memory-tools-sandbox-store.mjs";
import {
    AdminContributionRegistry,
    PilotSwarmManagementClient,
    TOOLS_SANDBOX_OPERATION_SPECS,
    ToolsSandboxError,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
    WebPilotSwarmManagementClient,
    createToolsSandboxTools,
} from "pilotswarm-sdk";
import { NodeSdkTransport } from "pilotswarm/host";
import { createMcpServer } from "../../dist/src/server.js";
import { createApiRouter } from "../../../web/api/router.js";
import { PortalRuntime } from "../../../web/runtime.js";
import {
    CLI_TOOLS_SANDBOX_COMMANDS,
    runAdminCommand,
    runSandboxesCommand,
    runSessionsCommand,
} from "../../../cli/src/sandboxes-cli.js";

const ANA = {
    provider: "entra",
    subject: "ana-subj-1",
    displayName: "Ana",
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};

const BEN = {
    provider: "entra",
    subject: "ben-subj-2",
    displayName: "Ben",
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};

const ADMIN = {
    provider: "entra",
    subject: "admin-subj-0",
    displayName: "Fleet Admin",
    isAdmin: true,
    adminScope: "unrestricted",
    roles: ["admin"],
};

/** With `windowsFolderOf`, there is also a Windows profile, and only that person has a folder for it. */
function createSharedHarness({ withContribution = false, windowsFolderOf = null } = {}) {
    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register({
        id: "local-proc",
        async listProfiles() {
            return [
                {
                    profileId: "p17",
                    revision: "rev-1",
                    label: "Node 24",
                    accessSummary: "Authorized folders",
                    modes: ["dedicated", "shared"],
                    available: true,
                    programs: ["node", "git"],
                    supportsBackground: true,
                    whenToChoose: "For builds and tests in a repository.",
                    whatToExpect: ["The first command takes about 5 seconds.", "Your folders stay. Everything else is gone after a stop."],
                },
                {
                    profileId: "p-off",
                    revision: "rev-2",
                    label: "Unavailable",
                    accessSummary: "Draining",
                    modes: ["dedicated", "shared"],
                    available: false,
                    programs: ["node"],
                    supportsBackground: false,
                },
                ...(windowsFolderOf ? [{
                    profileId: "win-dev",
                    revision: "rev-1",
                    label: "Windows Dev",
                    accessSummary: "Your Windows folder",
                    modes: ["dedicated", "shared"],
                    available: true,
                    programs: ["pwsh"],
                    supportsBackground: true,
                }] : []),
            ];
        },
        async getExecutorCapabilities({ profileId }) {
            return { tools: [], sandboxOs: profileId === "win-dev" ? "windows" : "linux" };
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    });

    const workspaceProvider = {
        ...(windowsFolderOf ? {
            async defaultFolders({ owner }) {
                if (owner.subject === windowsFolderOf.subject) return { home: { name: "home", root: "win", folder: "one" } };
                throw Object.assign(new Error("No Windows folder is set up for this account. Ask the operator."), { code: "WORKSPACE_FORBIDDEN" });
            },
        } : {}),
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            return {
                ok: true,
                workspace: {
                    workspaceRef: `ws-${target.sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{ name: "work", sourceRef: "ws:cart", checkoutRef: "chk:cart", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async retainForSandbox({ sandboxId }) {
            return {
                ok: true,
                workspaceRef: `ws-${sandboxId}`,
                workspace: {
                    workspaceRef: `ws-${sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{ name: "work", sourceRef: "ws:cart", checkoutRef: "chk:cart", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async releaseSandbox() { return { ok: true }; },
    };

    const contributions = withContribution ? [{
        id: "host-dest",
        view: {
            sectionId: "destinations",
            parentSection: "sandboxes",
            title: "Destinations",
            tables: [{
                id: "t1",
                title: "Destinations",
                listOperation: "listHostDestinations",
                rowKey: "destinationId",
                columns: [{ key: "destinationId", label: "ID", kind: "text" }],
                rowActions: [],
            }],
            actions: [],
        },
        operations: [{
            name: "listHostDestinations",
            method: "GET",
            path: "/destinations",
            summary: "List host destinations.",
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
            handler: async () => ({ destinations: [{ destinationId: "d1" }] }),
        }],
    }] : [];

    const store = new InMemoryToolsSandboxManagementStore();
    const adminRegistry = new AdminContributionRegistry(contributions);
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider,
        adminRegistry,
    });
    const sessions = new Map();

    function makeMgmtFor(caller) {
        return {
            async listSessions() { return [...sessions.values()]; },
            async getSession(id) { return sessions.get(id) ?? null; },
            async getDefaultModel() { return "mock:model"; },
            async deleteSession(id) {
                const s = sessions.get(id);
                if (!s) return { sessionId: id, deleted: false, toolsSandbox: null };
                sessions.delete(id);
                await service.recordSessionDeleted(id);
                return { sessionId: id, deleted: true, toolsSandbox: s.toolsSandbox };
            },
            listToolsSandboxProfiles: (c, o) => service.listToolsSandboxProfiles(c ?? caller, o),
            getToolsSandboxDefaults: (c) => service.getToolsSandboxDefaults(c ?? caller),
            setToolsSandboxDefault: (c, i) => service.setToolsSandboxDefault(c ?? caller, i),
            createToolsSandbox: (c, i) => service.createToolsSandbox(c ?? caller, i),
            listToolsSandboxes: (c, o) => service.listToolsSandboxes(c ?? caller, o),
            getToolsSandbox: (c, id) => service.getToolsSandbox(c ?? caller, { sandboxId: id }),
            detachToolsSandboxSession: (c, i) => service.detachToolsSandboxSession(c ?? caller, i),
            deleteToolsSandbox: (c, i) => service.deleteToolsSandbox(c ?? caller, i),
            retireToolsSandbox: (c, i) => service.retireToolsSandbox(c ?? caller, i),
            listAdminContributions: (c) => service.listAdminContributions(c ?? caller),
            invokeAdminOperation: (c, i) => service.invokeAdminOperation(c ?? caller, i),
            getAdminContributionRegistry: () => adminRegistry,
        };
    }

    function makeClientFor(caller) {
        return {
            async createSession(opts = {}) {
                const sessionId = randomUUID();
                const bound = await service.bindNewSession(caller, {
                    sessionId,
                    workspace: opts.workspace,
                    toolsSandbox: opts.toolsSandbox,
                });
                const view = { sessionId, model: opts.model ?? "mock:model", status: "idle", identityMode: "default", toolsSandbox: bound };
                sessions.set(sessionId, view);
                return { sessionId, toolsSandbox: bound };
            },
            async createSessionForAgent(agentName, opts = {}) {
                const sessionId = randomUUID();
                const bound = await service.bindNewSession(caller, {
                    sessionId,
                    workspace: opts.workspace,
                    toolsSandbox: opts.toolsSandbox,
                });
                const view = { sessionId, agentId: agentName, model: opts.model ?? "mock:model", status: "idle", identityMode: "default", toolsSandbox: bound };
                sessions.set(sessionId, view);
                return { sessionId, toolsSandbox: bound };
            },
            async deleteSession(id) {
                return makeMgmtFor(caller).deleteSession(id);
            },
        };
    }

    async function withMcp(caller, fn, extraCtx = {}) {
        const ctx = {
            client: makeClientFor(caller),
            mgmt: makeMgmtFor(caller),
            facts: { async readFacts() { return { count: 0, facts: [] }; } },
            enhancedFacts: null,
            graph: null,
            api: null,
            web: null,
            admin: caller.isAdmin,
            webMode: false,
            models: null,
            skills: [],
            registeredAgents: [],
            systemAgentIds: new Set(),
            async refreshSystemAgentIds() {},
            toolsSandboxCaller: caller,
            adminContributions: caller.isAdmin ? adminRegistry.listSerializable() : [],
            ...extraCtx,
        };
        const server = createMcpServer(ctx);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "parity-test", version: "1.0.0" }, { capabilities: {} });
        await Promise.all([server.connect(st), client.connect(ct)]);
        try {
            return await fn(client);
        } finally {
            await client.close();
        }
    }

    async function runCli(runner, argv, caller) {
        let stdout = "";
        let stderr = "";
        const code = await runner(argv, {
            createContext: async () => ({
                mode: "direct",
                caller,
                mgmt: makeMgmtFor(caller),
                client: makeClientFor(caller),
                close: async () => {},
            }),
            stdout: (s) => { stdout += s; },
            stderr: (s) => { stderr += s; },
        });
        return { code, stdout, stderr };
    }

    return { service, store, sessions, adminRegistry, withMcp, runCli };
}

test("PARITY: MCP, Agent Tools, and CLI derive directly from protocol.js OPERATIONS with identical parameter names, types, and required lists (M7, M8)", async () => {
    const h = createSharedHarness({ withContribution: true });
    const agentTools = createToolsSandboxTools({ service: h.service, resolveCaller: () => ADMIN, includeAdmin: true });
    const agentByName = new Map(agentTools.map((t) => [t.name, t]));
    const cliByOp = new Map(CLI_TOOLS_SANDBOX_COMMANDS.map((c) => [c.operation, c]));
    const specByOp = new Map(TOOLS_SANDBOX_OPERATION_SPECS.map((s) => [s.operation, s]));

    const mcpTools = await h.withMcp(ADMIN, async (client) => (await client.listTools()).tools);
    const mcpByName = new Map(mcpTools.map((t) => [t.name, t]));

    // Derive expected operations directly from protocol.js paths (never a hand-written list).
    const protocolSandboxOps = OPERATIONS.filter(
        (op) =>
            op.path.startsWith("/tools-sandboxes")
            || op.path.startsWith("/admin/extensions")
            || op.path.includes("/tools-sandbox/"),
    );
    assert.ok(protocolSandboxOps.length >= 12, "protocol.js must declare ToolsSandbox and AdminExtension operations");
    assert.equal(TOOLS_SANDBOX_OPERATION_SPECS.length, protocolSandboxOps.length,
        "TOOLS_SANDBOX_OPERATION_SPECS must cover every /tools-sandboxes, /tools-sandbox/, and /admin/extensions protocol op");

    const normalizeSchemaType = (prop) => {
        if (!prop) return "unknown";
        if (Array.isArray(prop.anyOf)) return "union";
        const t = Array.isArray(prop.type) ? prop.type[0] : prop.type;
        if (t === "integer" || t === "number") return "number";
        return t || "unknown";
    };

    const { agentExposed, mcpExposed } = specByOp.get("stopToolsSandboxCompute");
    assert.deepEqual({ agentExposed, mcpExposed }, { agentExposed: false, mcpExposed: true }, "a person stops a sandbox, also over MCP, and an agent does not");

    for (const protocolOp of protocolSandboxOps) {
        const spec = specByOp.get(protocolOp.name);
        assert.ok(spec, `TOOLS_SANDBOX_OPERATION_SPECS missing ${protocolOp.name}`);
        const expectedParams = Object.keys(protocolOp.params ?? {}).sort();
        const expectedRequired = [...spec.parameters.required].sort();

        // 1. MCP exposes every mcpExposed op with identical argument names, types, and required lists;
        //    Agent Tools exposes every agentExposed op.
        const mcpTool = mcpByName.get(spec.toolName);
        const agentTool = agentByName.get(spec.toolName);
        if (spec.mcpExposed === false) {
            assert.equal(mcpTool, undefined, `MCP must NOT expose non-mcpExposed op "${spec.toolName}" (B2)`);
        } else {
            assert.ok(mcpTool, `MCP missing tool "${spec.toolName}" for ${spec.operation}`);
            const mcpParams = Object.keys(mcpTool.inputSchema?.properties ?? {}).sort();
            assert.deepEqual(mcpParams, expectedParams, `MCP "${spec.toolName}" params mismatch`);
            assert.deepEqual([...(mcpTool.inputSchema?.required ?? [])].sort(), expectedRequired,
                `MCP "${spec.toolName}" required list mismatch`);
            for (const pName of expectedParams) {
                const specType = normalizeSchemaType(spec.parameters.properties[pName]);
                const mcpType = normalizeSchemaType(mcpTool.inputSchema?.properties?.[pName]);
                assert.equal(mcpType, specType, `MCP ${spec.toolName}.${pName} type mismatch (${mcpType} vs ${specType})`);
            }
        }
        if (spec.agentExposed === false) {
            assert.equal(agentTool, undefined, `Agent tools must NOT expose excluded op "${spec.toolName}"`);
            assert.ok(typeof spec.agentExclusionReason === "string" && spec.agentExclusionReason.length > 0,
                `Excluded op "${spec.operation}" must declare agentExclusionReason`);
        } else {
            assert.ok(agentTool, `Agent tools missing "${spec.toolName}" for ${spec.operation}`);
            const agentParams = Object.keys(agentTool.parameters?.properties ?? {}).sort();
            assert.deepEqual(agentParams, expectedParams, `Agent tool "${spec.toolName}" params mismatch`);
            assert.deepEqual([...(agentTool.parameters?.required ?? [])].sort(), expectedRequired,
                `Agent tool "${spec.toolName}" required list mismatch`);
            for (const pName of expectedParams) {
                const specType = normalizeSchemaType(spec.parameters.properties[pName]);
                const agentType = normalizeSchemaType(agentTool.parameters?.properties?.[pName]);
                assert.equal(agentType, specType, `Agent ${spec.toolName}.${pName} type mismatch (${agentType} vs ${specType})`);
            }
        }

        // 3. CLI command exists with identical argument names
        const cliCmd = cliByOp.get(spec.operation);
        assert.ok(cliCmd, `CLI missing command for ${spec.operation}`);
        assert.deepEqual([...cliCmd.paramNames].sort(), expectedParams, `CLI "${spec.operation}" params mismatch`);
    }

    // Dynamic host AdminContribution tool appears on MCP and Agent tools when registered
    assert.ok(mcpByName.has("list_host_destinations"), "MCP exposes startup AdminContribution tool");
    assert.ok(agentByName.has("list_host_destinations"), "Agent tools expose startup AdminContribution tool");

    // M6: Unknown top-level fields must be refused on MCP built-in AND host AdminContribution tools (not silently stripped)
    const unknownBuiltIn = await h.withMcp(ADMIN, (client) => client.callTool({
        name: "list_tools_sandboxes",
        arguments: { unexpectedExtra: 1 },
    }));
    assert.equal(unknownBuiltIn.isError, true, "MCP built-in sandbox tool must refuse unknown top-level fields (M6)");

    const unknownHost = await h.withMcp(ADMIN, (client) => client.callTool({
        name: "list_host_destinations",
        arguments: { unexpectedExtra: 1 },
    }));
    assert.equal(unknownHost.isError, true, "MCP host AdminContribution tool must refuse unknown top-level fields (M6)");

    // Without a host contribution, no host-specific tools appear on MCP or Agent tools
    const bare = createSharedHarness({ withContribution: false });
    const bareMcpNames = new Set((await bare.withMcp(ADMIN, async (c) => (await c.listTools()).tools)).map((t) => t.name));
    const bareAgentNames = new Set(createToolsSandboxTools({ service: bare.service, resolveCaller: () => ADMIN, includeAdmin: true }).map((t) => t.name));
    assert.equal(bareMcpNames.has("list_host_destinations"), false);
    assert.equal(bareAgentNames.has("list_host_destinations"), false);
});

test("PARITY: refusal codes pass through unchanged across MCP, Agent Tools, and CLI", async () => {
    const h = createSharedHarness();
    const anaAgentTools = createToolsSandboxTools({ service: h.service, resolveCaller: () => ANA, includeAdmin: true });
    const benAgentTools = createToolsSandboxTools({ service: h.service, resolveCaller: () => BEN, includeAdmin: true });
    const callAgent = async (tools, name, args) => JSON.parse(await tools.find((t) => t.name === name).handler(args));

    // Seed one sandbox owned by Ana
    const seed = await callAgent(anaAgentTools, "create_tools_sandbox", {
        name: "build-box",
        profileId: "p17",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "parity-seed-1",
    });
    assert.ok(seed.sandboxId);

    // Bind one session to test SANDBOX_IN_USE and WORKSPACE_BUSY
    await h.service.bindNewSession(ANA, {
        sessionId: "sess-busy",
        toolsSandbox: { kind: "shared", sandboxId: seed.sandboxId },
    });
    const detail = await callAgent(anaAgentTools, "get_tools_sandbox", { sandboxId: seed.sandboxId });

    // Refusal matrix: each scenario must produce the EXACT same error code on MCP, Agent Tools, and CLI
    const checks = [
        {
            expectedCode: "PROFILE_UNAVAILABLE",
            caller: ANA,
            tool: "create_tools_sandbox",
            args: { name: "bad-prof", profileId: "p-off", idempotencyKey: "k-prof" },
            cli: [runSandboxesCommand, ["create", "--name", "bad-prof", "--profileId", "p-off", "--idempotencyKey", "k-prof", "--json"]],
        },
        {
            expectedCode: "IDEMPOTENCY_CONFLICT",
            caller: ANA,
            tool: "create_tools_sandbox",
            args: { name: "different-name", profileId: "p17", idempotencyKey: "parity-seed-1" },
            cli: [runSandboxesCommand, ["create", "--name", "different-name", "--profileId", "p17", "--idempotencyKey", "parity-seed-1", "--json"]],
        },
        {
            expectedCode: "NAME_IN_USE",
            caller: ANA,
            tool: "create_tools_sandbox",
            args: { name: "build-box", profileId: "p17", idempotencyKey: "k-dup-name" },
            cli: [runSandboxesCommand, ["create", "--name", "build-box", "--profileId", "p17", "--idempotencyKey", "k-dup-name", "--json"]],
        },
        {
            expectedCode: "NOT_FOUND",
            caller: BEN,
            tool: "get_tools_sandbox",
            args: { sandboxId: seed.sandboxId },
            cli: [runSandboxesCommand, ["get", "--sandboxId", seed.sandboxId, "--json"]],
        },
        {
            expectedCode: "VERSION_CONFLICT",
            caller: ANA,
            tool: "delete_tools_sandbox",
            args: { sandboxId: seed.sandboxId, version: 999 },
            cli: [runSandboxesCommand, ["delete", "--sandboxId", seed.sandboxId, "--version", "999", "--json"]],
        },
        {
            expectedCode: "SANDBOX_IN_USE",
            caller: ANA,
            tool: "delete_tools_sandbox",
            args: { sandboxId: seed.sandboxId, version: detail.version },
            cli: [runSandboxesCommand, ["delete", "--sandboxId", seed.sandboxId, "--version", String(detail.version), "--json"]],
        },
        {
            expectedCode: "FORBIDDEN",
            caller: ANA,
            tool: "set_tools_sandbox_default",
            args: { scope: "deployment", selection: { kind: "dedicated", profileId: "p17" } },
            cli: [runSandboxesCommand, ["defaults", "set", "--scope", "deployment", "--selection", "dedicated:p17", "--json"]],
        },
        {
            expectedCode: "INVALID_INPUT",
            caller: ADMIN,
            tool: "set_tools_sandbox_default",
            args: { scope: "deployment", selection: { kind: "shared", sandboxId: seed.sandboxId } },
            cli: [runSandboxesCommand, ["defaults", "set", "--scope", "deployment", "--selection", `shared:${seed.sandboxId}`, "--json"]],
        },
    ];

    for (const c of checks) {
        // 1. Agent tool
        const agentSet = c.caller === BEN ? benAgentTools
            : c.caller === ADMIN ? createToolsSandboxTools({ service: h.service, resolveCaller: () => ADMIN, includeAdmin: true })
                : anaAgentTools;
        const agentRes = await callAgent(agentSet, c.tool, c.args);
        assert.equal(agentRes.code, c.expectedCode, `Agent tool ${c.tool} expected ${c.expectedCode}, got ${JSON.stringify(agentRes)}`);

        // 2. MCP tool
        const mcpRes = await h.withMcp(c.caller, (client) => client.callTool({ name: c.tool, arguments: c.args }));
        assert.equal(mcpRes.isError, true, `MCP ${c.tool} should return isError:true for ${c.expectedCode}`);
        const mcpParsed = JSON.parse(mcpRes.content[0].text);
        assert.equal(mcpParsed.code, c.expectedCode, `MCP ${c.tool} expected ${c.expectedCode}, got ${JSON.stringify(mcpParsed)}`);

        // 3. CLI command
        const cliRes = await h.runCli(c.cli[0], c.cli[1], c.caller);
        assert.equal(cliRes.code, 1, `CLI ${c.tool} should exit 1 for ${c.expectedCode}`);
        const cliParsed = JSON.parse(cliRes.stderr);
        assert.equal(cliParsed.code, c.expectedCode, `CLI ${c.tool} expected ${c.expectedCode}, got ${JSON.stringify(cliParsed)}`);
    }

    // "Tool sandboxes" off: the same coded refusal with the way out, and a profile list that says so.
    h.store.toolsSandboxEnabled = false;
    const offMessage = 'Tool sandboxes are off for you. Turn on "Tool sandboxes" in Settings, Feature flags.';
    const offCreate = { name: "off-box", profileId: "p17", idempotencyKey: "k-off" };
    const offAgent = await callAgent(anaAgentTools, "create_tools_sandbox", offCreate);
    const offMcp = await h.withMcp(ANA, (client) => client.callTool({ name: "create_tools_sandbox", arguments: offCreate }));
    const offCli = await h.runCli(runSandboxesCommand, ["create", "--name", "off-box", "--profileId", "p17", "--idempotencyKey", "k-off", "--json"], ANA);
    assert.equal(offMcp.isError, true);
    assert.equal(offCli.code, 1);
    for (const off of [offAgent, JSON.parse(offMcp.content[0].text), JSON.parse(offCli.stderr)]) {
        assert.deepEqual([off.code, off.message, off.retryable], ["FEATURE_DISABLED", offMessage, false]);
    }
    const offProfiles = await h.withMcp(ANA, (client) => client.callTool({ name: "list_tools_sandbox_profiles", arguments: {} }));
    const offList = JSON.parse(offProfiles.content[0].text);
    assert.deepEqual([offList.enabled, offList.notice, offList.profiles], [false, offMessage, []]);
    const offProfilesCli = await h.runCli(runSandboxesCommand, ["profiles"], ANA);
    assert.ok(offProfilesCli.stdout.includes(offMessage), offProfilesCli.stdout);
    // An administrator still sees the profiles, with the same line.
    const adminProfiles = await h.withMcp(ADMIN, (client) => client.callTool({ name: "list_tools_sandbox_profiles", arguments: {} }));
    const adminList = JSON.parse(adminProfiles.content[0].text);
    assert.deepEqual([adminList.enabled, adminList.notice], [false, offMessage]);
    assert.ok(adminList.profiles.some((p) => p.profileId === "p17"));
    const adminProfilesCli = await h.runCli(runSandboxesCommand, ["profiles"], ADMIN);
    assert.ok(adminProfilesCli.stdout.includes("p17") && adminProfilesCli.stdout.includes(offMessage), adminProfilesCli.stdout);
    h.store.toolsSandboxEnabled = true;

    // Also verify WORKSPACE_BUSY on detach across all three surfaces
    h.store.setMemberBusyForTest(seed.sandboxId, "sess-busy", { activeCalls: 1 });
    const detachArgs = { sandboxId: seed.sandboxId, sessionId: "sess-busy", version: detail.version };
    const agentBusy = await callAgent(anaAgentTools, "detach_tools_sandbox_session", detachArgs);
    assert.equal(agentBusy.code, "WORKSPACE_BUSY");
    const mcpBusy = await h.withMcp(ANA, (client) => client.callTool({ name: "detach_tools_sandbox_session", arguments: detachArgs }));
    assert.equal(JSON.parse(mcpBusy.content[0].text).code, "WORKSPACE_BUSY");
    const cliBusy = await h.runCli(runSandboxesCommand, [
        "detach", "--sandboxId", seed.sandboxId, "--sessionId", "sess-busy", "--version", String(detail.version), "--json",
    ], ANA);
    assert.equal(JSON.parse(cliBusy.stderr).code, "WORKSPACE_BUSY");

    // Verify MCP session create & inspect carry toolsSandbox
    const createdSess = await h.withMcp(ANA, (client) => client.callTool({
        name: "create_session",
        arguments: { toolsSandbox: { kind: "shared", sandboxId: seed.sandboxId } },
    }));
    assert.equal(createdSess.isError ?? false, false, createdSess.content[0].text);
    const createdSessJson = JSON.parse(createdSess.content[0].text);
    assert.deepEqual(createdSessJson.toolsSandbox.selection, { kind: "shared", sandboxId: seed.sandboxId });

    const inspected = await h.withMcp(ANA, (client) => client.callTool({
        name: "get_session_detail",
        arguments: { session_id: createdSessJson.session_id },
    }));
    assert.deepEqual(JSON.parse(inspected.content[0].text).session.toolsSandbox.selection, { kind: "shared", sandboxId: seed.sandboxId });
});

test("PARITY: MCP, Agent Tools, and CLI say which profile a person cannot use, and why", async () => {
    const h = createSharedHarness({ windowsFolderOf: ANA });
    const reason = "No Windows folder is set up for this account. Ask the operator.";
    for (const [caller, expected] of [[ANA, [true, undefined]], [BEN, [false, reason]]]) {
        const listed = await h.service.listToolsSandboxProfiles(caller);
        const windows = listed.profiles.find((one) => one.profileId === "win-dev");
        assert.deepEqual([windows.available, windows.unavailableReason], expected);
        const [agentTool] = createToolsSandboxTools({ service: h.service, resolveCaller: () => caller })
            .filter((one) => one.name === "list_tools_sandbox_profiles");
        assert.deepEqual(JSON.parse(await agentTool.handler({})), listed);
        const mcp = await h.withMcp(caller, (client) => client.callTool({ name: "list_tools_sandbox_profiles", arguments: {} }));
        assert.deepEqual(JSON.parse(mcp.content[0].text), listed);
        const cliJson = await h.runCli(runSandboxesCommand, ["profiles", "--json"], caller);
        assert.deepEqual(JSON.parse(cliJson.stdout), listed);
        const cliText = await h.runCli(runSandboxesCommand, ["profiles"], caller);
        const line = cliText.stdout.split("\n").find((one) => one.includes("win-dev"));
        assert.ok(line.endsWith(expected[0] ? "available=true" : `available=false  (${reason})`), line);
    }
});

test("PARITY: MCP, Agent Tools, and CLI give out the provider's texts for people", async () => {
    const h = createSharedHarness();
    const texts = (profile) => [profile.whenToChoose, profile.whatToExpect];
    const expected = ["For builds and tests in a repository.", ["The first command takes about 5 seconds.", "Your folders stay. Everything else is gone after a stop."]];
    const agentTools = createToolsSandboxTools({ service: h.service, resolveCaller: () => ANA });
    const agent = async (name, args) => JSON.parse(await agentTools.find((tool) => tool.name === name).handler(args));
    const mcp = async (name, args) => JSON.parse((await h.withMcp(ANA, (client) => client.callTool({ name, arguments: args }))).content[0].text);
    const cli = async (...args) => (await h.runCli(runSandboxesCommand, args, ANA)).stdout;
    const [listTool, getTool] = ["list_tools_sandbox_profiles", "get_tools_sandbox"];
    for (const { profiles } of [await agent(listTool, {}), await mcp(listTool, {}), JSON.parse(await cli("profiles", "--json"))]) {
        assert.deepEqual(profiles.map(texts), [expected, [undefined, undefined]]);
    }
    const { sandboxId } = await agent("create_tools_sandbox", { name: "build-box", profileId: "p17", workspace: { root: "git", folder: "cart" }, idempotencyKey: "texts-1" });
    for (const { profile } of [await agent(getTool, { sandboxId }), await mcp(getTool, { sandboxId }), JSON.parse(await cli("get", "--sandboxId", sandboxId, "--json"))]) {
        assert.deepEqual(texts(profile), expected);
    }
    assert.deepEqual((await cli("profiles")).split("\n").slice(1, 7), [
        "  p17 (rev-1)  Node 24  modes=dedicated,shared  available=true",
        "      Choose it: For builds and tests in a repository.",
        "      What to expect:",
        "        - The first command takes about 5 seconds.",
        "        - Your folders stay. Everything else is gone after a stop.",
        "  p-off (rev-2)  Unavailable  modes=dedicated,shared  available=false",
    ]);
});

test("B4: existing MCP create_session error text is preserved for non-sandbox coded errors", async () => {
    const h = createSharedHarness();
    const ctx = {
        client: {
            async createSession() {
                throw Object.assign(new Error("Group not found or not owned by caller"), { code: "GROUP_NOT_FOUND", status: 404 });
            },
        },
        mgmt: {
            async listSessions() { return []; },
            async getSession() { return null; },
            async getDefaultModel() { return "mock:model"; },
        },
        facts: { async readFacts() { return { count: 0, facts: [] }; } },
        enhancedFacts: null,
        graph: null,
        api: null,
        web: null,
        admin: false,
        webMode: true,
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
    };
    const server = createMcpServer(ctx);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "b4-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
        const res = await client.callTool({ name: "create_session", arguments: { group_id: "not-mine" } });
        assert.equal(res.isError, true);
        assert.equal(res.content[0].text, "Error: Group not found or not owned by caller");
    } finally {
        await client.close();
    }
});

test("M4: direct-mode MCP refuses to invent an administrator identity without explicit actor env vars", async () => {
    const h = createSharedHarness();
    const saved = {
        p: process.env.PILOTSWARM_MCP_ACTOR_PROVIDER,
        s: process.env.PILOTSWARM_MCP_ACTOR_SUBJECT,
        a: process.env.PILOTSWARM_MCP_SANDBOX_ADMIN,
    };
    delete process.env.PILOTSWARM_MCP_ACTOR_PROVIDER;
    delete process.env.PILOTSWARM_MCP_ACTOR_SUBJECT;
    delete process.env.PILOTSWARM_MCP_SANDBOX_ADMIN;
    try {
        const ctx = {
            client: {},
            mgmt: {
                async listSessions() { return []; },
                async getSession() { return null; },
                async getDefaultModel() { return "mock:model"; },
                listToolsSandboxes: (c, o) => h.service.listToolsSandboxes(c, o),
                retireToolsSandbox: (c, i) => h.service.retireToolsSandbox(c, i),
            },
            facts: { async readFacts() { return { count: 0, facts: [] }; } },
            enhancedFacts: null,
            graph: null,
            api: null,
            web: null,
            admin: true,
            webMode: false,
            models: null,
            skills: [],
            registeredAgents: [],
            systemAgentIds: new Set(),
            async refreshSystemAgentIds() {},
        };
        const server = createMcpServer(ctx);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "m4-test", version: "1.0.0" }, { capabilities: {} });
        await Promise.all([server.connect(st), client.connect(ct)]);
        try {
            const res = await client.callTool({ name: "list_tools_sandboxes", arguments: {} });
            assert.equal(res.isError, true);
            assert.equal(JSON.parse(res.content[0].text).code, "PORTAL_AUTH_REQUIRED");
        } finally {
            await client.close();
        }
    } finally {
        if (saved.p !== undefined) process.env.PILOTSWARM_MCP_ACTOR_PROVIDER = saved.p;
        if (saved.s !== undefined) process.env.PILOTSWARM_MCP_ACTOR_SUBJECT = saved.s;
        if (saved.a !== undefined) process.env.PILOTSWARM_MCP_SANDBOX_ADMIN = saved.a;
    }
});

test("B2 + M7: web-mode MCP + real HTTP router carry toolsSandbox end to end on create_session_for_workflow and sandbox operations", async () => {
    const h = createSharedHarness({ withContribution: true });
    const runtime = new PortalRuntime({
        store: "sqlite::memory:",
        mode: "local",
    });
    runtime.started = true;
    runtime.authz = { ...runtime.authz, enforce: true };

    const workflowSessions = new Map();
    runtime.transport = {
        mgmt: {
            listToolsSandboxProfiles: (v, o) => h.service.listToolsSandboxProfiles(v, o),
            createToolsSandbox: (v, i) => h.service.createToolsSandbox(v, i),
            listToolsSandboxes: (v, o) => h.service.listToolsSandboxes(v, o),
            getToolsSandbox: (v, id) => h.service.getToolsSandbox(v, { sandboxId: id }),
            detachToolsSandboxSession: (v, i) => h.service.detachToolsSandboxSession(v, i),
            deleteToolsSandbox: (v, i) => h.service.deleteToolsSandbox(v, i),
            retireToolsSandbox: (v, i) => h.service.retireToolsSandbox(v, i),
            getToolsSandboxDefaults: (v) => h.service.getToolsSandboxDefaults(v),
            setToolsSandboxDefault: (v, i) => h.service.setToolsSandboxDefault(v, i),
            listAdminContributions: (v) => h.service.listAdminContributions(v),
            invokeAdminOperation: (v, i, sig) => h.service.invokeAdminOperation(v, i, sig),
            getAdminContributionRegistry: () => h.adminRegistry,
            getSession: async (id) => workflowSessions.get(id) ?? null,
        },
        getAdminContributionRegistry: () => h.adminRegistry,
        createSessionForWorkflow: async (ref, opts) => {
            const sessionId = randomUUID();
            const principal = { ...(opts.owner || ANA), isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
            const bound = await h.service.bindNewSession(principal, {
                sessionId,
                visibility: opts.visibility,
                toolsSandbox: opts.toolsSandbox,
            });
            const created = {
                sessionId,
                workflowRef: ref,
                title: `Workflow: ${ref}`,
                model: opts.model ?? "mock:model",
                toolsSandbox: bound,
            };
            workflowSessions.set(sessionId, created);
            return created;
        },
    };

    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/v1", createApiRouter({
        runtime,
        requireAuth: (req, _res, next) => {
            req.auth = {
                principal: { provider: ANA.provider, subject: ANA.subject, displayName: ANA.displayName },
                authorization: { allowed: true, role: "user", reason: "test", matchedGroups: [] },
            };
            next();
        },
    }));
    const httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, resolve));
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    try {
        const webMgmt = new WebPilotSwarmManagementClient({ apiUrl: baseUrl });
        const mcpCtx = {
            client: {},
            mgmt: webMgmt,
            facts: { async readFacts() { return { count: 0, facts: [] }; } },
            enhancedFacts: null,
            graph: null,
            api: webMgmt._api,
            web: webMgmt,
            admin: false,
            webMode: true,
            models: null,
            skills: [],
            registeredAgents: [],
            systemAgentIds: new Set(),
            async refreshSystemAgentIds() {},
        };
        const mcpServer = createMcpServer(mcpCtx);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "web-mcp-test", version: "1.0.0" }, { capabilities: {} });
        await Promise.all([mcpServer.connect(st), client.connect(ct)]);
        try {
            // 1. Web-mode MCP sandbox create + list over real HTTP (tests caller-first overloads)
            const createdSb = await client.callTool({
                name: "create_tools_sandbox",
                arguments: { name: "web-box", profileId: "p17", idempotencyKey: "k-web-1" },
            });
            assert.equal(createdSb.isError ?? false, false, createdSb.content[0].text);
            const sb = JSON.parse(createdSb.content[0].text);
            assert.ok(sb.sandboxId);

            // 2. B2: create_session_for_workflow over web-mode MCP carries Dedicated selection end-to-end
            const wfDed = await client.callTool({
                name: "create_session_for_workflow",
                arguments: { ref: "pkg/fix", toolsSandbox: { kind: "dedicated", profileId: "p17" } },
            });
            assert.equal(wfDed.isError ?? false, false, wfDed.content[0].text);
            const wfDedJson = JSON.parse(wfDed.content[0].text);
            assert.deepEqual(wfDedJson.toolsSandbox.selection, { kind: "dedicated", profileId: "p17" });

            // 3. B2: create_session_for_workflow over web-mode MCP carries Shared selection end-to-end
            const wfShared = await client.callTool({
                name: "create_session_for_workflow",
                arguments: { ref: "pkg/fix", toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } },
            });
            assert.equal(wfShared.isError ?? false, false, wfShared.content[0].text);
            const wfSharedJson = JSON.parse(wfShared.content[0].text);
            assert.deepEqual(wfSharedJson.toolsSandbox.selection, { kind: "shared", sandboxId: sb.sandboxId });
        } finally {
            await client.close();
        }
    } finally {
        await new Promise((done) => httpServer.close(done));
    }
});

test("N1: direct-mode MCP create_session stays ownerless when no toolsSandbox is given, and stamps actor ONLY when toolsSandbox is given", async () => {
    const saved = {
        p: process.env.PILOTSWARM_MCP_ACTOR_PROVIDER,
        s: process.env.PILOTSWARM_MCP_ACTOR_SUBJECT,
        n: process.env.PILOTSWARM_MCP_ACTOR_NAME,
    };
    process.env.PILOTSWARM_MCP_ACTOR_PROVIDER = "entra";
    process.env.PILOTSWARM_MCP_ACTOR_SUBJECT = "ana-subj-1";
    process.env.PILOTSWARM_MCP_ACTOR_NAME = "Ana";
    try {
        const createCalls = [];
        const ctx = {
            client: {
                async createSession(opts = {}) {
                    createCalls.push(opts);
                    return { sessionId: randomUUID(), toolsSandbox: { selection: opts.toolsSandbox ?? { kind: "null" } } };
                },
            },
            mgmt: {
                async listSessions() { return []; },
                async getSession() { return null; },
                async getDefaultModel() { return "mock:model"; },
            },
            facts: { async readFacts() { return { count: 0, facts: [] }; } },
            enhancedFacts: null,
            graph: null,
            api: null,
            web: null,
            admin: false,
            webMode: false,
            models: null,
            skills: [],
            registeredAgents: [],
            systemAgentIds: new Set(),
            async refreshSystemAgentIds() {},
        };
        const server = createMcpServer(ctx);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "n1-test", version: "1.0.0" }, { capabilities: {} });
        await Promise.all([server.connect(st), client.connect(ct)]);
        try {
            // Plain create_session without toolsSandbox must remain ownerless (exact main behavior).
            await client.callTool({ name: "create_session", arguments: {} });
            assert.equal(createCalls.length, 1);
            assert.equal("owner" in createCalls[0], false, "plain direct create_session must NOT stamp owner (N1)");

            // Explicit toolsSandbox stamps the configured direct actor as owner.
            await client.callTool({ name: "create_session", arguments: { toolsSandbox: { kind: "dedicated", profileId: "p17" } } });
            assert.equal(createCalls.length, 2);
            assert.deepEqual(createCalls[1].owner, { provider: "entra", subject: "ana-subj-1", displayName: "Ana" });
        } finally {
            await client.close();
        }
    } finally {
        if (saved.p === undefined) delete process.env.PILOTSWARM_MCP_ACTOR_PROVIDER; else process.env.PILOTSWARM_MCP_ACTOR_PROVIDER = saved.p;
        if (saved.s === undefined) delete process.env.PILOTSWARM_MCP_ACTOR_SUBJECT; else process.env.PILOTSWARM_MCP_ACTOR_SUBJECT = saved.s;
        if (saved.n === undefined) delete process.env.PILOTSWARM_MCP_ACTOR_NAME; else process.env.PILOTSWARM_MCP_ACTOR_NAME = saved.n;
    }
});

test("N3 + N4: real PilotSwarmManagementClient + NodeSdkTransport forward toolsSandbox on createSessionForWorkflow, pass direct owner, and delete before kickoff if binding fails", async () => {
    const store = new InMemoryToolsSandboxManagementStore();
    const provider = {
        id: "local-proc",
        async listProfiles() {
            return [{
                profileId: "p17",
                revision: "rev-1",
                label: "Node 24",
                accessSummary: "Authorized folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node"],
                supportsBackground: true,
            }];
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register(provider);
    const mgmt = new PilotSwarmManagementClient({
        store: "postgres://unused:5432/db",
        toolsSandboxProviders: [provider],
    });
    // Wire the unit-test service store and bypass only DB start(), keeping real createSessionForWorkflow intact.
    mgmt._ensureStarted = () => {};
    mgmt._toolsSandboxService = new ToolsSandboxManagementService({ store, providerRegistry });
    const deletedSessions = [];
    const sentKickoffs = [];
    const createdRows = new Map();
    mgmt.prepareSessionForWorkflow = async (ref) => ({
        ref,
        title: `Workflow: ${ref}`,
        packageId: "pkg-1",
        sha256: "abc123",
        systemMessage: "workflow sys",
        kickoff: "start workflow",
    });
    mgmt.attachSessionWorkflowPackage = async () => {};
    mgmt.getSession = async (id) => {
        const row = createdRows.get(id);
        if (!row) return null;
        const sb = await mgmt._toolsSandboxService.getSessionToolsSandbox(id);
        return { ...row, ...(sb ? { toolsSandbox: sb } : {}) };
    };
    mgmt.deleteSession = async (id) => {
        deletedSessions.push(id);
        createdRows.delete(id);
        return { sessionId: id, deleted: true, toolsSandbox: null };
    };

    const fakeSdkClient = {
        async createSession(opts) {
            const sessionId = randomUUID();
            let bound = null;
            if (opts.toolsSandbox !== undefined && opts.owner?.provider && opts.owner?.subject) {
                bound = await mgmt._toolsSandboxService.bindNewSession(
                    {
                        provider: opts.owner.provider,
                        subject: opts.owner.subject,
                        displayName: opts.owner.displayName ?? null,
                        isAdmin: false,
                        adminScope: "unrestricted",
                        roles: ["user"],
                    },
                    { sessionId, visibility: opts.visibility ?? null, toolsSandbox: opts.toolsSandbox },
                );
            }
            createdRows.set(sessionId, { sessionId, model: opts.model ?? "m1", owner: opts.owner ?? null });
            return {
                sessionId,
                ...(bound ? { toolsSandbox: bound } : {}),
                async send(msg) { sentKickoffs.push({ sessionId, msg }); },
            };
        },
    };

    // Real NodeSdkTransport wired to real PilotSwarmManagementClient (N4)
    const transport = Object.create(NodeSdkTransport.prototype);
    transport.mgmt = mgmt;
    transport.client = fakeSdkClient;
    transport.sessionHandles = new Map();
    transport.currentUser = null;

    // 1. Real NodeSdkTransport.createSessionForWorkflow -> real PilotSwarmManagementClient.createSessionForWorkflow binds Dedicated profile
    const wfResult = await transport.createSessionForWorkflow("pkg/fix", {
        owner: { provider: ANA.provider, subject: ANA.subject, displayName: ANA.displayName },
        toolsSandbox: { kind: "dedicated", profileId: "p17" },
    });
    assert.deepEqual(wfResult.toolsSandbox.selection, { kind: "dedicated", profileId: "p17" });
    assert.equal(wfResult.toolsSandbox.profileRevision, "rev-1");
    assert.equal(sentKickoffs.length, 1);

    // 2. N3: Missing owner with explicit toolsSandbox cannot bind -> deletes session BEFORE kickoff send and throws SANDBOX_BINDING_MISSING
    sentKickoffs.length = 0;
    deletedSessions.length = 0;
    await assert.rejects(
        () => mgmt.createSessionForWorkflow("pkg/fix", {
            client: fakeSdkClient,
            toolsSandbox: { kind: "dedicated", profileId: "p17" },
        }),
        (err) => err instanceof ToolsSandboxError && err.code === "SANDBOX_BINDING_MISSING",
    );
    assert.equal(sentKickoffs.length, 0, "kickoff must NOT be sent when toolsSandbox binding is missing (N3)");
    assert.equal(deletedSessions.length, 1, "orphaned session must be deleted when toolsSandbox binding is missing (N3)");
});

test("N5: every built-in MCP tool registered by createMcpServer is guarded against AdminContribution collisions at startup", async () => {
    const ops = new Proxy({}, { get: () => async () => ({}) });
    const fullCtx = {
        client: {},
        mgmt: {
            async listSessions() { return []; },
            async getSession() { return null; },
            async getDefaultModel() { return "mock:model"; },
        },
        facts: { async readFacts() { return { count: 0, facts: [] }; } },
        enhancedFacts: {
            capabilities: { search: true, embedder: true },
            async searchFacts() { return {}; },
            async similarFacts() { return {}; },
            async embedderStatus() { return {}; },
            async startEmbedder() { return {}; },
            async stopEmbedder() { return {}; },
        },
        graph: {
            async searchGraphNodes() { return []; },
            async searchGraphEdges() { return []; },
            async graphNeighbourhood() { return { nodes: [], edges: [] }; },
            async upsertGraphNode() { return {}; },
            async upsertGraphEdge() { return {}; },
            async deleteGraphNode() { return true; },
            async deleteGraphEdge() { return true; },
            async removeGraphEvidence() { return {}; },
            async graphStats() { return {}; },
            async listGraphNamespaces() { return []; },
            async getGraphNamespace() { return null; },
            async upsertGraphNamespace() { return {}; },
            async deleteGraphNamespace() { return {}; },
        },
        api: { async call() { return {}; }, async getAuthContext() { return { authorization: { role: "admin" } }; } },
        web: { ops },
        admin: true,
        agentMgmt: "full",
        workflowCommands: true,
        webMode: true,
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
    };

    const server = createMcpServer(fullCtx);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "n5-enum", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const allMcpToolNames = (await client.listTools()).tools.map((t) => t.name);
    await client.close();

    // Every registered MCP tool name (including switch_model, manage_provider, etc.) must be refused by AdminContributionRegistry
    for (const toolName of allMcpToolNames) {
        const camelOp = toolName.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
        const badContrib = {
            id: "collision-test",
            view: { sectionId: "sec", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
            operations: [{
                name: camelOp,
                method: "GET",
                path: "/x",
                summary: "Collides",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: { type: "object", additionalProperties: false, properties: {} },
                authorize: () => true,
                handler: async () => ({}),
            }],
        };
        assert.throws(
            () => new AdminContributionRegistry([badContrib]),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT",
            `AdminContributionRegistry must reject collision with MCP tool "${toolName}" (N5)`,
        );
    }

    // AND createMcpServer itself refuses any colliding AdminContribution at startup via live registered tool names!
    assert.throws(
        () => createMcpServer({
            ...fullCtx,
            adminContributions: [{
                id: "late-collision",
                view: { sectionId: "sec", parentSection: "sandboxes", title: "T", tables: [], actions: [] },
                operations: [{
                    name: "switchModel",
                    method: "POST",
                    path: "/switch",
                    fullPath: "/admin/extensions/late-collision/switch",
                    summary: "Collides with switch_model",
                    access: "fleet:admin",
                    mutates: true,
                    inputSchema: { type: "object", additionalProperties: false, properties: {} },
                    outputSchema: { type: "object", additionalProperties: false, properties: {} },
                }],
            }],
        }),
        (err) => err?.code === "INVALID_INPUT",
        "createMcpServer must reject colliding host AdminContribution operation at startup (N5)",
    );
});

