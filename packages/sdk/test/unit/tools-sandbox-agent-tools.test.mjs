/**
 * Unit tests for ToolsSandbox Unit 6a — Agent Tools, Child Inheritance Rules,
 * Owner Scoping, Reserved Tool Names, and Declarative Host Admin Extensions.
 *
 * Run:
 *   node --test packages/sdk/test/unit/tools-sandbox-agent-tools.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { getOperation } from "../../api/src/protocol.js";
import * as sdkExports from "../../dist/index.js";
import { InMemoryToolsSandboxManagementStore } from "../helpers/in-memory-tools-sandbox-store.mjs";
import {
    AdminContributionRegistry,
    SessionManager,
    TOOLS_SANDBOX_ADMIN_AGENT_IDS,
    TOOLS_SANDBOX_OPERATION_NAMES,
    TOOLS_SANDBOX_OPERATION_SPECS,
    TOOLS_SANDBOX_TOOL_NAMES,
    ToolsSandboxError,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
    createToolsSandboxTools,
    formatToolsSandboxError,
} from "../../dist/index.js";
import { SYSTEM_USER_PRINCIPAL } from "../../dist/cms.js";
import { findReservedPackageToolName } from "../../dist/reserved-tool-names.js";
import { createInspectTools } from "../../dist/inspect-tools.js";
import { ManagedSession } from "../../dist/managed-session.js";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolSandboxesOn } from "../helpers/tools-sandbox-flag-on.mjs";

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

function makeFakeProvider() {
    return {
        id: "local-proc",
        async listProfiles() {
            return [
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
                    profileId: "p-ded",
                    revision: "rev-2",
                    label: "Dedicated Only",
                    accessSummary: "Single session",
                    modes: ["dedicated"],
                    available: true,
                    programs: ["node"],
                    supportsBackground: false,
                },
            ];
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function makeFakeWorkspaceProvider() {
    return {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            return {
                ok: true,
                workspace: {
                    workspaceRef: `ws-${target.sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{
                        name: "work",
                        sourceRef: `ws:checkout:${target.lifetime}:git:${target.sandboxId}:cart`,
                        checkoutRef: `chk:${target.lifetime}:git:${target.sandboxId}:cart`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async retainForSandbox({ sandboxId }) {
            const workspaceRef = `ws-ref-${sandboxId}`;
            return {
                ok: true,
                workspaceRef,
                workspace: {
                    workspaceRef,
                    revision: "ws-rev-1",
                    folders: [{
                        name: "work",
                        sourceRef: `ws:checkout:shared:git:${sandboxId}:cart`,
                        checkoutRef: `chk:shared:git:${sandboxId}:cart`,
                        readOnly: false,
                        required: true,
                    }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async releaseSandbox() { return { ok: true }; },
    };
}

function makeHostContribution({ allow = true } = {}) {
    return {
        id: "host-dest",
        view: {
            sectionId: "destinations",
            parentSection: "sandboxes",
            title: "Destinations",
            tables: [{
                id: "dest-table",
                title: "Destinations",
                listOperation: "listHostDestinations",
                rowKey: "destinationId",
                columns: [{ key: "destinationId", label: "ID", kind: "text" }],
                rowActions: [],
            }],
            actions: [],
        },
        operations: [
            {
                name: "listHostDestinations",
                method: "GET",
                path: "/destinations",
                summary: "List attached host destinations.",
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
                                required: ["destinationId"],
                                properties: { destinationId: { type: "string" } },
                            },
                        },
                    },
                },
                authorize: () => allow,
                handler: async () => ({ destinations: [{ destinationId: "dest-1" }] }),
            },
        ],
    };
}

function makeHarness({ adminContributions = [] } = {}) {
    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register(makeFakeProvider());
    const store = new InMemoryToolsSandboxManagementStore();
    const adminRegistry = new AdminContributionRegistry(adminContributions);
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider: makeFakeWorkspaceProvider(),
        adminRegistry,
    });
    return { service, store, providerRegistry, adminRegistry };
}

function toolMap(tools) {
    return new Map(tools.map((t) => [t.name, t]));
}

async function callTool(tools, name, args = {}) {
    const tool = toolMap(tools).get(name);
    assert.ok(tool, `expected tool "${name}" to be registered`);
    const raw = await tool.handler(args);
    return typeof raw === "string" ? JSON.parse(raw) : raw;
}

test("TOOLS_SANDBOX_OPERATION_SPECS derives directly from protocol.js with exact parameter names and concise provider-neutral descriptions", () => {
    assert.equal(TOOLS_SANDBOX_OPERATION_SPECS.length, TOOLS_SANDBOX_OPERATION_NAMES.length);
    const forbiddenWords = /\b(kubernetes|k8s|kubectl|pod|pods|nfs|cluster)\b/i;

    for (const spec of TOOLS_SANDBOX_OPERATION_SPECS) {
        const op = getOperation(spec.operation);
        assert.ok(op, `protocol.js must define ${spec.operation}`);
        const expectedParams = Object.keys(op.params ?? {}).sort();
        const specParams = [...spec.paramNames].sort();
        const schemaParams = Object.keys(spec.parameters.properties ?? {}).sort();
        assert.deepEqual(specParams, expectedParams, `${spec.operation} paramNames must match protocol.js`);
        assert.deepEqual(schemaParams, expectedParams, `${spec.operation} JSON schema properties must match protocol.js`);
        assert.ok(spec.description.length > 0 && spec.description.length <= 220,
            `${spec.toolName} description should stay concise (${spec.description.length} chars)`);
        assert.doesNotMatch(spec.description, forbiddenWords,
            `${spec.toolName} description must stay provider-neutral`);
    }

    // All ToolsSandbox tool names are reserved so packages cannot shadow them.
    for (const name of TOOLS_SANDBOX_TOOL_NAMES) {
        assert.equal(findReservedPackageToolName([name], [], []), name, `${name} must be reserved`);
    }
});

test("agent tools enforce owner scoping, person attribution, and service-level authorization without opt-in flags", async () => {
    const { service, store } = makeHarness();
    const anaTools = createToolsSandboxTools({ service, resolveCaller: () => ANA, includeAdmin: true });
    const benTools = createToolsSandboxTools({ service, resolveCaller: () => BEN, includeAdmin: true });
    const adminTools = createToolsSandboxTools({ service, resolveCaller: () => ADMIN, includeAdmin: true });

    // Ana lists profiles and creates a shared sandbox acting with her own authority.
    const profiles = await callTool(anaTools, "list_tools_sandbox_profiles", {});
    assert.equal(profiles.profiles.length, 2);
    assert.deepEqual(profiles.defaults.effective, { kind: "null" });

    const created = await callTool(anaTools, "create_tools_sandbox", {
        name: "build-box",
        profileId: "p17",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "k-build-box-1",
    });
    assert.ok(created.sandboxId);
    assert.equal(created.state, "stopped");
    assert.deepEqual(created.owner, { by: "a person", name: "Ana" });
    assert.equal("email" in created.owner, false);
    assert.equal("provider" in created.owner, false);
    assert.equal("subject" in created.owner, false);

    // Idempotent replay returns original receipt; changed inputs return IDEMPOTENCY_CONFLICT.
    const replay = await callTool(anaTools, "create_tools_sandbox", {
        name: "build-box",
        profileId: "p17",
        workspace: { root: "git", folder: "cart" },
        idempotencyKey: "k-build-box-1",
    });
    assert.equal(replay.sandboxId, created.sandboxId);
    assert.equal(replay.replayed, true);

    const conflict = await callTool(anaTools, "create_tools_sandbox", {
        name: "other-box",
        profileId: "p17",
        idempotencyKey: "k-build-box-1",
    });
    assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");

    // Ben sees zero sandboxes and gets NOT_FOUND on Ana's sandbox (never discloses existence).
    const benList = await callTool(benTools, "list_tools_sandboxes", {});
    assert.deepEqual(benList.sandboxes, []);

    const benGet = await callTool(benTools, "get_tools_sandbox", { sandboxId: created.sandboxId });
    assert.equal(benGet.code, "NOT_FOUND");

    const benDelete = await callTool(benTools, "delete_tools_sandbox", {
        sandboxId: created.sandboxId,
        version: created.version,
    });
    assert.equal(benDelete.code, "NOT_FOUND");

    // Non-admin Ana can set user default, but deployment default and retirement return FORBIDDEN from service.
    const userDef = await callTool(anaTools, "set_tools_sandbox_default", {
        scope: "user",
        selection: { kind: "shared", sandboxId: created.sandboxId },
    });
    assert.deepEqual(userDef.effective, { kind: "shared", sandboxId: created.sandboxId });

    const deployDefDenied = await callTool(anaTools, "set_tools_sandbox_default", {
        scope: "deployment",
        selection: { kind: "dedicated", profileId: "p17" },
    });
    assert.equal(deployDefDenied.code, "FORBIDDEN");

    const retireDenied = await callTool(anaTools, "retire_tools_sandbox", {
        sandboxId: created.sandboxId,
        version: created.version,
    });
    assert.equal(retireDenied.code, "FORBIDDEN");

    // Bind a session to Ana's sandbox; deleting while in use returns SANDBOX_IN_USE.
    await service.bindNewSession(ANA, {
        sessionId: "sess-ana-1",
        toolsSandbox: { kind: "shared", sandboxId: created.sandboxId },
    });
    const detailAfterBind = await callTool(anaTools, "get_tools_sandbox", { sandboxId: created.sandboxId });
    assert.deepEqual(detailAfterBind.boundSessionIds, ["sess-ana-1"]);

    const delInUse = await callTool(anaTools, "delete_tools_sandbox", {
        sandboxId: created.sandboxId,
        version: detailAfterBind.version,
    });
    assert.equal(delInUse.code, "SANDBOX_IN_USE");

    // Busy member cannot be detached (WORKSPACE_BUSY).
    store.setMemberBusyForTest(created.sandboxId, "sess-ana-1", { activeCalls: 1 });
    const busyDetach = await callTool(anaTools, "detach_tools_sandbox_session", {
        sandboxId: created.sandboxId,
        sessionId: "sess-ana-1",
        version: detailAfterBind.version,
    });
    assert.equal(busyDetach.code, "WORKSPACE_BUSY");

    // Admin can preview and retire while preserving files.
    store.setMemberBusyForTest(created.sandboxId, "sess-ana-1", { activeCalls: 0 });
    const dryRun = await callTool(adminTools, "retire_tools_sandbox", {
        sandboxId: created.sandboxId,
        version: detailAfterBind.version,
        dryRun: true,
    });
    assert.equal(dryRun.retired, false);
    assert.equal(dryRun.filesPreserved, true);
    assert.equal(dryRun.affectedSessions.length, 1);

    const retired = await callTool(adminTools, "retire_tools_sandbox", {
        sandboxId: created.sandboxId,
        version: detailAfterBind.version,
        reason: "maintenance",
    });
    assert.equal(retired.retired, true);
    assert.equal(retired.filesPreserved, true);
});

test("host AdminContribution tools appear only when registered at startup and enforce admin + authorize()", async () => {
    // Without host contribution, zero host-specific tools appear.
    const bare = makeHarness();
    const bareTools = createToolsSandboxTools({ service: bare.service, resolveCaller: () => ADMIN, includeAdmin: true });
    assert.equal(toolMap(bareTools).has("list_host_destinations"), false);
    assert.equal(bareTools.length, TOOLS_SANDBOX_OPERATION_SPECS.filter((s) => s.agentExposed).length);

    // With host contribution, snake_case tool appears for admin and enforces service authz.
    const withHost = makeHarness({ adminContributions: [makeHostContribution({ allow: true })] });
    const adminTools = createToolsSandboxTools({ service: withHost.service, resolveCaller: () => ADMIN, includeAdmin: true });
    const userTools = createToolsSandboxTools({ service: withHost.service, resolveCaller: () => ANA, includeAdmin: true });
    assert.equal(toolMap(adminTools).has("list_host_destinations"), true);

    const okRes = await callTool(adminTools, "list_host_destinations", {});
    assert.deepEqual(okRes.result ?? okRes, { destinations: [{ destinationId: "dest-1" }] });

    const deniedRes = await callTool(userTools, "list_host_destinations", {});
    assert.equal(deniedRes.code, "FORBIDDEN");

    // Host authorize() denial also returns FORBIDDEN.
    const deniedHost = makeHarness({ adminContributions: [makeHostContribution({ allow: false })] });
    const deniedAdminTools = createToolsSandboxTools({ service: deniedHost.service, resolveCaller: () => ADMIN, includeAdmin: true });
    const authDenied = await callTool(deniedAdminTools, "list_host_destinations", {});
    assert.equal(authDenied.code, "FORBIDDEN");
});

test("spawn_agent does NOT declare toolsSandbox and validateChildToolsSandboxSelection is removed (B3, M1)", () => {
    const subTools = ManagedSession.subAgentToolDefs();
    const spawnDecl = subTools.find((t) => t.name === "spawn_agent");
    assert.ok(spawnDecl, "spawn_agent declaration must exist");
    assert.equal("toolsSandbox" in spawnDecl.parameters.properties, false, "spawn_agent must not declare toolsSandbox");
    assert.equal("tools_sandbox" in spawnDecl.parameters.properties, false, "spawn_agent must not declare tools_sandbox");
    assert.equal("validateChildToolsSandboxSelection" in sdkExports, false, "validateChildToolsSandboxSelection must be removed");
});

test("createToolsSandboxTools defaults includeAdmin to false (m3) and rejects unknown top-level fields (M6)", async () => {
    const { service } = makeHarness({ adminContributions: [makeHostContribution({ allow: true })] });
    const defaultTools = createToolsSandboxTools({ service, resolveCaller: () => ADMIN });
    const names = new Set(defaultTools.map((t) => t.name));
    assert.equal(names.has("list_tools_sandboxes"), true);
    assert.equal(names.has("retire_tools_sandbox"), false, "default includeAdmin must be false");
    assert.equal(names.has("list_admin_contributions"), false);
    assert.equal(names.has("invoke_admin_operation"), false);
    assert.equal(names.has("list_host_destinations"), false);

    // Unknown top-level field must fail with INVALID_INPUT.
    const unknownRes = await callTool(defaultTools, "list_tools_sandboxes", { extraField: 1 });
    assert.equal(unknownRes.code, "INVALID_INPUT");
});

test("AdminContributionRegistry refuses collisions with platform, native, and MCP tool names (M6)", () => {
    for (const badName of ["storeFact", "bash", "wait", "sendAndWait", "getSessionDetail"]) {
        const badContrib = {
            ...makeHostContribution({ allow: true }),
            view: {
                sectionId: "destinations",
                parentSection: "sandboxes",
                title: "Destinations",
                tables: [],
                actions: [],
            },
            operations: [{
                name: badName,
                method: "GET",
                path: "/collision",
                summary: "Colliding op.",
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
            `expected startup collision refusal for "${badName}"`,
        );
    }
});

test("formatToolsSandboxError redacts internal/DB codes and messages while preserving service codes (m2)", () => {
    const pgErr = Object.assign(new Error("duplicate key value violates unique constraint users_pkey"), { code: "23505" });
    const formattedPg = formatToolsSandboxError(pgErr);
    assert.equal(formattedPg.code, "INTERNAL_ERROR");
    assert.doesNotMatch(formattedPg.message, /users_pkey|23505/);

    const rawErr = new Error("secret internal stack detail");
    const formattedRaw = formatToolsSandboxError(rawErr);
    assert.equal(formattedRaw.code, "INTERNAL_ERROR");
    assert.doesNotMatch(formattedRaw.message, /secret internal/);

    const serviceErr = new ToolsSandboxError({ code: "SANDBOX_IN_USE", retryable: false, message: "Still bound.", details: { boundCount: 2 } });
    const formattedSvc = formatToolsSandboxError(serviceErr);
    assert.equal(formattedSvc.code, "SANDBOX_IN_USE");
    assert.deepEqual(formattedSvc.details, { boundCount: 2 });
});

test("SessionManager gives the tools that manage sandboxes only to a management agent: the 8 owner tools to that of each person, the admin tools to that of an administrator", async (t) => {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-tsbx-sm-"));
    const offeredConfigs = [];
    const manager = new SessionManager(undefined, null, {}, home);

    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register(makeFakeProvider());
    const adminRegistry = new AdminContributionRegistry([makeHostContribution({ allow: true })]);
    manager.setToolsSandboxExtensions(providerRegistry, adminRegistry);
    manager.setFeatureFlagCache(await toolSandboxesOn());

    const dbCalls = { getSession: 0, getUserRole: 0 };
    const sessionRows = new Map([
        ["sess-ana", { sessionId: "sess-ana", owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" }, isSystem: false, state: "idle" }],
        ["sess-admin-ordinary", { sessionId: "sess-admin-ordinary", owner: { provider: "entra", subject: "admin-subj-0", displayName: "Fleet Admin" }, isSystem: false, state: "idle" }],
        ["sess-ana-mgr", { sessionId: "sess-ana-mgr", agentId: "agent-manager", owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" }, isSystem: false, state: "idle" }],
        ["sess-admin-mgr", { sessionId: "sess-admin-mgr", agentId: "agent-manager", owner: { provider: "entra", subject: "admin-subj-0", displayName: "Fleet Admin" }, isSystem: false, state: "idle" }],
        ["sess-ownerless", { sessionId: "sess-ownerless", owner: null, isSystem: false, state: "idle" }],
        ["sess-ownerless-mgr", { sessionId: "sess-ownerless-mgr", agentId: "agent-manager", owner: null, isSystem: false, state: "idle" }],
        ["sess-sys", { sessionId: "sess-sys", owner: null, isSystem: true, state: "idle" }],
        ["sess-sys-child", { sessionId: "sess-sys-child", parentSessionId: "sess-sys", owner: { ...SYSTEM_USER_PRINCIPAL }, isSystem: false, state: "idle" }],
        ["sess-distiller", { sessionId: "sess-distiller", agentId: "regen-distiller", owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" }, isSystem: false, state: "idle" }],
    ]);

    const fakeCatalog = {
        async getSession(id) {
            dbCalls.getSession++;
            return sessionRows.get(id) ?? null;
        },
        async getUserRole(owner) {
            dbCalls.getUserRole++;
            if (owner?.subject === "admin-subj-0") return { role: "admin", seenAt: new Date() };
            return { role: "user", seenAt: new Date() };
        },
        async getToolsSandbox() { return null; },
        async listToolsSandboxes() { return []; },
        async getToolsSandboxDefault() { return null; },
        async resolveEffectiveToolsSandboxSelection() { return { kind: "null" }; },
        async getSessionSandboxBinding() { return null; },
        async listToolsSandboxMembers() { return []; },
        async listToolsSandboxOpenCalls() { return []; },
        async listToolsSandboxPendingCleanup() { return []; },
        async setToolsSandboxDefault() {},
        async clearUserToolsSandboxDefault() {},
        async isToolsSandboxEnabled() { return true; },
        async reserveSharedToolsSandbox() { throw new Error("unused"); },
        async hasOtherWriter(id) { return writableByOthers.has(id); },
    };
    const writableByOthers = new Set();

    manager.setSessionCatalog(fakeCatalog);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });

    const open = (config) => {
        offeredConfigs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });

    const offeredNames = () => new Set(offeredConfigs.at(-1).tools.map((tool) => tool.name));
    const OWNER_TOOLS = [
        "list_tools_sandbox_profiles",
        "get_tools_sandbox_defaults",
        "set_tools_sandbox_default",
        "create_tools_sandbox",
        "list_tools_sandboxes",
        "get_tools_sandbox",
        "detach_tools_sandbox_session",
        "delete_tools_sandbox",
    ];
    const ADMIN_ONLY_TOOLS = [
        "retire_tools_sandbox",
        "list_admin_contributions",
        "invoke_admin_operation",
        "list_host_destinations",
    ];

    // 1. Ordinary Worker session (non-admin Ana): no tool that manages sandboxes, 0 getUserRole calls!
    // Compare DB lookups against a baseline catalog without sandbox tools to prove ZERO extra per-turn calls.
    const baselineCatalog = {
        async getSession(id) {
            dbCalls.getSession++;
            return sessionRows.get(id) ?? null;
        },
        async getUserRole(owner) {
            dbCalls.getUserRole++;
            return { role: "user", seenAt: new Date() };
        },
    };
    manager.setSessionCatalog(baselineCatalog);
    dbCalls.getSession = 0;
    dbCalls.getUserRole = 0;
    await manager.getOrCreate("sess-ana", { toolNames: [] }, { turnIndex: 0 });
    const baselineGetSessionCalls = dbCalls.getSession;
    const baselineGetUserRoleCalls = dbCalls.getUserRole;
    await manager.dropWarmSession("sess-ana");

    manager.setSessionCatalog(fakeCatalog);
    dbCalls.getSession = 0;
    dbCalls.getUserRole = 0;
    await manager.getOrCreate("sess-ana", { toolNames: [] }, { turnIndex: 0 });
    const anaNames = offeredNames();
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.equal(anaNames.has(name), false, `ordinary session must not have ${name}`);
    assert.equal(dbCalls.getUserRole, baselineGetUserRoleCalls, "ordinary Worker session must add zero getUserRole calls (B1)");
    assert.equal(dbCalls.getSession, baselineGetSessionCalls, "ordinary Worker session must add zero getSession calls (B1)");

    // 2. Ordinary session owned by an ADMIN: the same.
    dbCalls.getUserRole = 0;
    await manager.getOrCreate("sess-admin-ordinary", { toolNames: [] }, { turnIndex: 0 });
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.equal(offeredNames().has(name), false, `admin ordinary session must not have ${name}`);
    assert.equal(dbCalls.getUserRole, 0, "ordinary admin session must not run per-turn getUserRole");

    // 2b. The management agent of a person without the admin role: the 8 owner tools, as this person.
    await manager.getOrCreate("sess-ana-mgr", { toolNames: [], agentIdentity: "agent-manager" }, { turnIndex: 0 });
    for (const name of OWNER_TOOLS) assert.ok(offeredNames().has(name), `agent-manager of a person missing ${name}`);
    for (const name of ADMIN_ONLY_TOOLS) assert.equal(offeredNames().has(name), false, `agent-manager of a person must not have ${name}`);
    const anaMgr = new Map(offeredConfigs.at(-1).tools.map((tool) => [tool.name, tool]));
    const callAnaMgr = async (name, args) => JSON.parse(await anaMgr.get(name).handler(args));
    const deployAttempt = await callAnaMgr("set_tools_sandbox_default", { scope: "deployment", selection: { kind: "dedicated", profileId: "p17" } });
    assert.equal(deployAttempt.code, "FORBIDDEN", "only an administrator changes the deployment default (B5)");

    // 2c. As soon as somebody else can write in its session, it changes nothing that other sessions of the owner need. It still reads.
    const changes = [
        ["detach_tools_sandbox_session", { sandboxId: "box-1", sessionId: "sess-ana", version: 1 }],
        ["delete_tools_sandbox", { sandboxId: "box-1", version: 1 }],
        ["set_tools_sandbox_default", { scope: "user", selection: null }],
    ];
    const answers = async () => Promise.all(changes.map(async ([name, args]) => (await callAnaMgr(name, args)).code ?? "done"));
    assert.deepEqual(await answers(), ["NOT_FOUND", "NOT_FOUND", "done"]);
    writableByOthers.add("sess-ana-mgr");
    assert.deepEqual(await answers(), ["FORBIDDEN", "FORBIDDEN", "FORBIDDEN"]);
    assert.deepEqual(await callAnaMgr("list_tools_sandboxes", {}), { sandboxes: [] });

    // 3. Admin-owned management agent (explicit precedent: TOOLS_SANDBOX_ADMIN_AGENT_IDS): gets admin + host tools
    assert.ok(TOOLS_SANDBOX_ADMIN_AGENT_IDS.has("agent-manager"));
    await manager.getOrCreate("sess-admin-mgr", { toolNames: [], agentIdentity: "agent-manager" }, { turnIndex: 0 });
    const mgrNames = offeredNames();
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.ok(mgrNames.has(name), `admin agent-manager missing ${name}`);

    // 4. System session: ZERO sandbox tools
    await manager.getOrCreate("sess-sys", { toolNames: [] }, { turnIndex: 0 });
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.equal(offeredNames().has(name), false, `system session must not have ${name}`);

    // 5. Non-system child of a system session (SYSTEM_USER_PRINCIPAL): ZERO sandbox tools (M2)
    await manager.getOrCreate("sess-sys-child", { toolNames: [] }, { turnIndex: 0 });
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.equal(offeredNames().has(name), false, `child of system session must not have ${name} (M2)`);

    // 6. Service session (regen-distiller): ZERO sandbox tools
    await manager.getOrCreate("sess-distiller", { toolNames: [], agentIdentity: "regen-distiller" }, { turnIndex: 0 });
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.equal(offeredNames().has(name), false, `regen-distiller must not have ${name}`);

    // 7. N6: Ownerless non-system session (no-auth deployment): ZERO sandbox tools
    await manager.getOrCreate("sess-ownerless", { toolNames: [] }, { turnIndex: 0 });
    for (const name of [...OWNER_TOOLS, ...ADMIN_ONLY_TOOLS]) assert.equal(offeredNames().has(name), false, `ownerless session must not have ${name} (N6)`);

    // 8. N2: Management agent with catalog.features present still throws when owner is unreadable/absent (main behavior preserved)
    manager.setSessionCatalog({ ...fakeCatalog, features: {} });
    await assert.rejects(
        () => manager.getOrCreate("sess-ownerless-mgr", { toolNames: [], agentIdentity: "agent-manager" }, { turnIndex: 0 }),
        (err) => err?.code === "FEATURE_FORBIDDEN",
        "management agent with features enabled must preserve main's FeatureFlagError throw when owner is absent (N2)",
    );
});

test("M1 trace: managed-session.ts spawn_agent has zero trace of toolsSandbox / tools_sandbox", () => {
    const src = fs.readFileSync(new URL("../../src/managed-session.ts", import.meta.url), "utf8");
    const spawnIdx = src.indexOf('defineTool("spawn_agent"');
    const msgIdx = src.indexOf('defineTool("message_agent"', spawnIdx);
    const spawnSlice1 = src.slice(spawnIdx, msgIdx);
    const spawnIdx2 = src.indexOf('defineTool("spawn_agent"', msgIdx);
    const msgIdx2 = src.indexOf('defineTool("message_agent"', spawnIdx2);
    const spawnSlice2 = src.slice(spawnIdx2, msgIdx2);
    assert.doesNotMatch(spawnSlice1, /toolsSandbox|tools_sandbox/);
    assert.doesNotMatch(spawnSlice2, /toolsSandbox|tools_sandbox/);
});

test("N7: read_session_info uses fail-closed requireSessionSandboxBinding for post-0115 sessions", async () => {
    const tools = createInspectTools({
        catalog: {
            async getSession(id) {
                return {
                    sessionId: id,
                    title: "Migrated session missing binding",
                    state: "idle",
                    lifetimeId: "lt-post-0115",
                    owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" },
                    createdAt: new Date("2026-12-16T00:00:00Z"),
                    updatedAt: new Date("2026-12-16T00:00:00Z"),
                };
            },
            async getSessionAccess(id) {
                return {
                    rootSessionId: id,
                    isSystem: false,
                    visibility: "private",
                    owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" },
                    viewerIsOwner: true,
                    viewerShareAccess: null,
                };
            },
            async getSessionSandboxBinding() { return null; },
            async requireSessionSandboxBinding(id) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${id}" is missing its durable sandbox binding.`,
                });
            },
            async getToolsSandbox() { return null; },
        },
        agentIdentity: "agent-tuner",
        resolveViewer: async () => ({ provider: "entra", subject: "ana-subj-1", isAdmin: false, isSystemPrincipal: false }),
        artifactStore: null,
        sessionId: "sess-post-0115",
    });

    const readInfo = tools.find((t) => t.name === "read_session_info");
    assert.ok(readInfo);
    const res = await readInfo.handler({ session_id: "sess-post-0115" });
    assert.match(String(res.error ?? ""), /SANDBOX_BINDING_MISSING/);
});

test("read_session_info delegates to service view and surfaces SANDBOX_BINDING_MISSING instead of swallowing errors (M8)", async () => {
    const tools = createInspectTools({
        catalog: {
            async getSession(id) {
                return {
                    sessionId: id,
                    title: "Fix totals",
                    state: "idle",
                    owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" },
                    createdAt: new Date("2026-12-16T00:00:00Z"),
                    updatedAt: new Date("2026-12-16T00:00:00Z"),
                };
            },
            async getSessionAccess(id) {
                return {
                    rootSessionId: id,
                    isSystem: false,
                    visibility: "private",
                    owner: { provider: "entra", subject: "ana-subj-1", displayName: "Ana" },
                    viewerIsOwner: true,
                    viewerShareAccess: null,
                };
            },
            async getSessionSandboxBinding(id) {
                if (id === "sess-broken") {
                    return {
                        sessionId: id,
                        lifetimeId: "lt-bad",
                        kind: "dedicated",
                        sandboxId: "sbx-missing",
                        membershipState: "active",
                    };
                }
                return {
                    sessionId: id,
                    lifetimeId: "lt-1",
                    kind: "shared",
                    sandboxId: "box-42",
                    membershipState: "active",
                };
            },
            async requireSessionSandboxBinding(id) {
                return this.getSessionSandboxBinding(id);
            },
            async getToolsSandbox(id) {
                if (id === "sbx-missing") return null;
                return {
                    sandboxId: "box-42",
                    name: "build-box",
                    providerId: "local-proc",
                    profileId: "p17",
                    profileRevision: "rev-1",
                    computeState: "running",
                };
            },
        },
        agentIdentity: "agent-tuner",
        resolveViewer: async () => ({ provider: "entra", subject: "ana-subj-1", isAdmin: false, isSystemPrincipal: false }),
        artifactStore: null,
        sessionId: "sess-1",
    });

    const readInfo = tools.find((t) => t.name === "read_session_info");
    assert.ok(readInfo);
    const info = await readInfo.handler({ session_id: "sess-1" });
    assert.deepEqual(info.toolsSandbox.selection, { kind: "shared", sandboxId: "box-42" });
    assert.equal(info.toolsSandbox.sandboxName, "build-box");
    assert.equal(info.toolsSandbox.computeState, "running");

    // Missing sandbox row referenced by a managed binding must surface SANDBOX_BINDING_MISSING, never invent profileId: ""
    const broken = await readInfo.handler({ session_id: "sess-broken" });
    assert.match(String(broken.error ?? broken.toolsSandboxError?.code ?? ""), /SANDBOX_BINDING_MISSING/);
    assert.notEqual(broken.toolsSandbox?.profileId, "");
});

test("createToolsSandbox takes no default folders", async () => {
    const { service } = makeHarness();
    const userTools = createToolsSandboxTools({ service, resolveCaller: () => ANA, includeAdmin: false });
    const createSpec = TOOLS_SANDBOX_OPERATION_SPECS.find((s) => s.operation === "createToolsSandbox");
    assert.equal(createSpec.paramNames.includes("defaults"), false);
    const badCreate = await callTool(userTools, "create_tools_sandbox", {
        name: "bad-defaults",
        profileId: "p17",
        idempotencyKey: "k-bad-defaults",
        defaults: { foo: 1 },
    });
    assert.equal(badCreate.code, "INVALID_INPUT");
});

test("read_session_info shows the ID and the name of a sandbox only to its owner and to an administrator of all", async () => {
    const ben = { provider: "entra", subject: "ben", isAdmin: false, isSystemPrincipal: false, adminScope: "unrestricted" };
    const viewers = {
        owner: [{ ...ben, subject: ANA.subject }, true],
        "administrator of all": [{ ...ben, isAdmin: true }, true],
        reader: [ben, false],
        "administrator of a cluster": [{ ...ben, isAdmin: true, adminScope: "cluster" }, false],
        // What a system agent reads stands in a session that everybody can read.
        "system agent": [{ provider: "system", subject: "system", isAdmin: false, isSystemPrincipal: true, adminScope: "unrestricted" }, false],
    };
    for (const kind of ["shared", "dedicated"]) {
        const sandbox = { sandboxId: "box-42", ownerId: `${ANA.provider}:${ANA.subject}`, lifetime: kind, name: kind === "shared" ? "build-box" : null,
            providerId: "p", profileId: "p17", profileRevision: "rev-1", computeState: "running", version: 1 };
        const catalog = {
            getSession: async (id) => ({ sessionId: id, owner: { provider: ANA.provider, subject: ANA.subject }, state: "idle", createdAt: new Date(), toolsSandboxKind: kind }),
            getSessionAccess: async (id, viewer) => ({ rootSessionId: id, isSystem: false, visibility: "shared_read", owner: null, viewerIsOwner: viewer.subject === ANA.subject, viewerShareAccess: null }),
            requireSessionSandboxBinding: async (id) => ({ sessionId: id, lifetimeId: "l1", kind, sandboxId: "box-42", membershipState: "active" }),
            getToolsSandbox: async () => sandbox,
        };
        for (const [who, [viewer, all]] of Object.entries(viewers)) {
            const tool = createInspectTools({ catalog, agentIdentity: "agent-manager", resolveViewer: async () => viewer, hasManagedToolsSandboxProvider: true })
                .find((one) => one.name === "read_session_info");
            const seen = (await tool.handler({ session_id: "sess-ana" })).toolsSandbox;
            assert.equal(seen.kind, kind, who);
            assert.equal(seen.computeState, "running", who);
            assert.equal(/box-42|build-box/.test(JSON.stringify(seen)), all, `${kind}, ${who}: ${JSON.stringify(seen)}`);
        }
    }
});
