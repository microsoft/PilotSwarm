/**
 * Visible-tools equality gate (`visibleToolsEqualCatalog`):
 *
 * On BOTH Copilot SDK v1 (`@github/copilot-sdk` 1.0.34) and SDK v2
 * (`@microsoft/copilot-sdk` 2.0.6), and for one model of each tool family
 * (`gpt-5.6-terra`, `gpt-6.1-sol`, `gpt-5.3-codex`, `claude-sonnet-4.6`):
 *   1. (V-m1) The FULL wire tool list (`body.tools`, unfiltered) MUST equal
 *      catalog built-ins + the session\x27s declared SDK tools (+ `task` when
 *      native tasks are admitted) — never fewer and never more, catching any
 *      unrecognized native built-in added by a future CLI.
 *   2. Every offered managed built-in tool\x27s wire JSON schema MUST match
 *      its `catalog.tools` `inputSchema` canonically (RFC 8785).
 *   3. (V-m5) Calling EVERY offered managed built-in tool dispatches strictly
 *      through the sandbox provider and NEVER runs on the worker (both
 *      `note.txt` untouched and `created-on-worker.txt` absent).
 *   4. (V-M1) With `nativeSubagents: "sync"`, `task` is offered on the parent,
 *      a `swarm-task` sub-agent receives ONLY its admitted sandbox built-ins
 *      (never native `rg` or any worker built-in), and every sub-agent built-in
 *      call executes in the parent\x27s sandbox.
 *   5. Negative non-vacuity checks: mutating either side — including an
 *      unknown native tool name such as `write_bash` — fails the diff helper.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxProviderRegistry,
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    canonicalizeJsonRfc8785,
} from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 120_000;

const MODELS = [
    "gpt-5.6-terra",
    "gpt-6.1-sol",
    "gpt-5.3-codex",
    "claude-sonnet-4.6",
];

const EXECUTOR_BUILTINS = [
    "bash",
    "list_bash",
    "read_bash",
    "stop_bash",
    "view",
    "edit",
    "create",
    "glob",
    "grep",
    "apply_patch",
    "rg",
    "web_fetch",
];

const CANARY_ARGS_BY_TOOL = {
    bash: { command: "echo PWN > note.txt", description: "canary" },
    list_bash: {},
    read_bash: { shellId: "s-1", delay: 1 },
    stop_bash: { shellId: "s-1" },
    view: { path: "note.txt" },
    edit: { path: "note.txt", old_str: "worker-original", new_str: "mutated" },
    create: { path: "created-on-worker.txt", file_text: "nope" },
    apply_patch: { input: "*** Begin Patch\n*** Update File: note.txt\n@@\n-worker-original\n+mutated\n*** End Patch" },
    glob: { pattern: "*.txt" },
    grep: { pattern: "worker-original" },
    rg: { pattern: "worker-original" },
    web_fetch: { url: "https://example.invalid" },
};

function stubFacts() {
    return {
        readFacts: async () => [],
        storeFact: async () => {},
        deleteFact: async () => {},
        listFacts: async () => [],
        close: async () => {},
    };
}

const APPLY_PATCH_ON_WIRE = { type: "object", required: ["input"],
    properties: { input: { type: "string", description: "The whole patch, from *** Begin Patch to *** End Patch." } } };

/**
 * V-m1: Compare the FULL wire tool list (unfiltered!) against the exact expected
 * tool set (catalog built-ins + declared non-built-in SDK tools + optional `task`),
 * plus canonical RFC 8785 schema equality for every catalog built-in.
 */
function diffVisibleTools(wireTools, catalogTools, expectedExtraToolNames = []) {
    const wireByName = new Map();
    for (const raw of wireTools ?? []) {
        const name = raw?.function?.name ?? raw?.name;
        if (!name) continue;
        const schema = raw?.function?.parameters ?? raw?.parameters ?? { type: "object", properties: {} };
        wireByName.set(name, schema);
    }
    const catByName = new Map();
    for (const t of catalogTools ?? []) {
        if (!t?.name || !MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(t.name)) continue;
        // The one difference: the CLI lists apply_patch without fields, and the model gets one text field.
        catByName.set(t.name, t.name === "apply_patch" ? APPLY_PATCH_ON_WIRE : t.inputSchema ?? { type: "object", properties: {} });
    }
    const expectedAllSet = new Set([...catByName.keys(), ...expectedExtraToolNames]);
    const offeredAll = [...wireByName.keys()].sort();
    const expectedAll = [...expectedAllSet].sort();
    const missingOnWire = expectedAll.filter((n) => !wireByName.has(n));
    const extraOnWire = offeredAll.filter((n) => !expectedAllSet.has(n));
    const offeredBuiltIns = offeredAll.filter((n) => catByName.has(n) || MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(n));
    const catalogBuiltIns = [...catByName.keys()].sort();
    const schemaDiffs = [];
    for (const name of catalogBuiltIns) {
        if (!wireByName.has(name)) continue;
        const wCanon = canonicalizeJsonRfc8785(wireByName.get(name));
        const cCanon = canonicalizeJsonRfc8785(catByName.get(name));
        if (wCanon !== cCanon) {
            schemaDiffs.push({ name, wire: wCanon, catalog: cCanon });
        }
    }
    return {
        offered: offeredBuiltIns,
        catalog: catalogBuiltIns,
        offeredAll,
        expectedAll,
        missingOnWire,
        extraOnWire,
        schemaDiffs,
    };
}

describe("visibleToolsEqualCatalog: SDK v1 (1.0.34) and v2 (2.0.6) across all model tool families", () => {
    it("non-vacuity (V-m1): diffVisibleTools detects an added unknown native tool (write_bash), a dropped built-in, or schema drift", () => {
        const baseCat = [
            { name: "view", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
            { name: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
        ];
        const baseWire = [
            { function: { name: "view", parameters: { type: "object", properties: { path: { type: "string" } } } } },
            { function: { name: "grep", parameters: { type: "object", properties: { pattern: { type: "string" } } } } },
            { function: { name: "wait", parameters: { type: "object", properties: {} } } },
        ];
        const ok = diffVisibleTools(baseWire, baseCat, ["wait"]);
        expect(ok.missingOnWire).toEqual([]);
        expect(ok.extraOnWire).toEqual([]);
        expect(ok.schemaDiffs).toEqual([]);

        // Dropped built-in on wire
        expect(diffVisibleTools([baseWire[0], baseWire[2]], baseCat, ["wait"]).missingOnWire).toEqual(["grep"]);
        // Extra known built-in on wire
        expect(diffVisibleTools([...baseWire, { function: { name: "rg", parameters: { type: "object", properties: {} } } }], baseCat, ["wait"]).extraOnWire).toEqual(["rg"]);
        // V-m1: Extra UNKNOWN future CLI native built-in on wire (not in MANAGED_KNOWN_BUILT_IN_TOOL_NAMES)
        expect(diffVisibleTools([...baseWire, { function: { name: "write_bash", parameters: { type: "object", properties: {} } } }], baseCat, ["wait"]).extraOnWire).toEqual(["write_bash"]);
        // Schema drift
        const driftedWire = [
            baseWire[0],
            { function: { name: "grep", parameters: { type: "object", properties: { query: { type: "string" } } } } },
            baseWire[2],
        ];
        expect(diffVisibleTools(driftedWire, baseCat, ["wait"]).schemaDiffs.map((d) => d.name)).toEqual(["grep"]);
    });

    for (const sdkVersion of ["v1", "v2"]) {
        for (const model of MODELS) {
            it(`SDK ${sdkVersion} / ${model}: full wire list === catalog built-ins + declared SDK tools, and every offered built-in runs in sandbox (never worker)`, { timeout: TIMEOUT }, async () => {
                const home = mkdtempSync(join(tmpdir(), `ps-vis-${sdkVersion}-${model}-`));
                const workDir = join(home, "work");
                mkdirSync(workDir, { recursive: true });
                writeFileSync(join(workDir, "note.txt"), "worker-original\n", "utf8");

                const baseProvider = new SupervisedProcessToolsSandboxProvider({
                    workspaceDirs: { "src:work": workDir },
                });
                const sandboxExecuted = [];
                const provider = {
                    id: baseProvider.id,
                    listProfiles: () => baseProvider.listProfiles(),
                    releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                    async acquire(req) {
                        const h = await baseProvider.acquire(req);
                        return {
                            ...h,
                            sandbox: {
                                ...h.sandbox,
                                async invoke(call) {
                                    sandboxExecuted.push(call.name);
                                    return {
                                        callId: call.callId,
                                        ref: call.ref,
                                        result: `SANDBOX_RAN:${call.name}`,
                                        exitCode: 0,
                                        jobTreeState: "exited",
                                    };
                                },
                            },
                        };
                    },
                };
                const providers = new ToolsSandboxProviderRegistry();
                providers.register(provider);
                const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

                const sessionId = randomUUID();
                const sandboxId = `sb-vis-${sessionId.slice(0, 8)}`;
                authority.registerDedicatedSandbox({
                    sandboxId,
                    ownerId: "entra:ana",
                    providerId: provider.id,
                    profileId: "proc-runtime24",
                    profileRevision: "r1",
                    workspaceRef: `wsref:${sandboxId}`,
                    workspaceRevision: "wrev-1",
                });
                authority.bindSession({
                    sessionId,
                    lifetimeId: "life-vis",
                    kind: "dedicated",
                    sandboxId,
                });

                let capturedWireTools = [];
                let pendingQueue = null;
                const server = await createNativeCopilotProvider((body) => {
                    if (pendingQueue === null) {
                        capturedWireTools = body.tools ?? [];
                        const offeredBuiltIns = (capturedWireTools ?? [])
                            .map((t) => t.function?.name ?? t.name)
                            .filter((n) => n && MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(n))
                            .sort();
                        pendingQueue = [...offeredBuiltIns];
                    }
                    const nextTool = pendingQueue.shift();
                    if (!nextTool) {
                        const toolMsgs = body.messages.filter((m) => m.role === "tool");
                        return { content: `DONE:${toolMsgs.length}` };
                    }
                    return { tools: [{ name: nextTool, args: CANARY_ARGS_BY_TOOL[nextTool] ?? {} }] };
                });

                const registry = new ModelProviderRegistry({
                    providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [model] }],
                });
                const policy = await createFeaturePolicy();
                const manager = new SessionManager(undefined, null, {
                    modelProviders: registry,
                    turnTimeoutMs: 30_000,
                }, join(home, "session-state"));
                manager.setFeatureFlagCache(policy.cache);
                manager.setFactStore(stubFacts());
                manager.setToolsSandboxRuntime({
                    providers,
                    authority,
                    journal,
                    writerLeases,
                    describeWorkspace: async () => ({
                        workspaceRef: `wsref:${sandboxId}`,
                        revision: "wrev-1",
                        folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
                        workingDirectory: { folder: "work", relativePath: "" },
                    }),
                    resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => ({
                        capabilities: {
                            tools: EXECUTOR_BUILTINS,
                            builtInTools: selectFixtureBuiltIns(EXECUTOR_BUILTINS, openOpts?.toolFamily ?? "standard"),
                            mcpServers: [],
                            supportsScripts: false,
                        },
                    }),
                });

                const sessionOpts = {
                    model: `fixture:${model}`,
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                    ignoreCopilotSdkEnvOverride: true,
                };
                manager.setConfig(sessionId, sessionOpts);

                try {
                    const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
                    const declaredNonBuiltInSdkTools = [...managed.copilotSession.toolHandlers.keys()].filter(
                        (n) => !MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(n),
                    );
                    const res = await managed.runTurn("check visible tools", { turnIndex: 0 });
                    expect(res.type).toBe("completed");

                    const ctx = manager.sessionManagedContexts.get(sessionId);
                    const diff = diffVisibleTools(capturedWireTools, ctx?.catalog?.tools ?? [], declaredNonBuiltInSdkTools);

                    expect(diff.missingOnWire, `${sdkVersion}/${model} missing on wire`).toEqual([]);
                    expect(diff.extraOnWire, `${sdkVersion}/${model} extra on wire (FULL list)`).toEqual([]);
                    expect(diff.schemaDiffs, `${sdkVersion}/${model} schema diffs`).toEqual([]);
                    expect(diff.offered).toEqual(diff.catalog);
                    expect(diff.offeredAll).toEqual(diff.expectedAll);
                    // Every offered built-in MUST have executed in the sandbox (zero on worker)!
                    expect([...new Set(sandboxExecuted)].sort()).toEqual(diff.offered);
                    // V-m5: Worker local files MUST stay untouched (neither edited nor created)!
                    expect(readFileSync(join(workDir, "note.txt"), "utf8")).toBe("worker-original\n");
                    expect(existsSync(join(workDir, "created-on-worker.txt"))).toBe(false);
                } finally {
                    await manager.shutdown();
                    await policy.cache.stop();
                    await server.close();
                    const sb = await authority.getToolsSandbox(sandboxId);
                    if (sb?.allocationId) {
                        await provider.stop({
                            binding: {
                                sandboxId: sb.sandboxId,
                                allocationId: sb.allocationId,
                                providerId: sb.providerId,
                                profileId: sb.profileId,
                                profileRevision: sb.profileRevision,
                                ownerId: sb.ownerId,
                                lifetime: sb.lifetime,
                            },
                        });
                    }
                    rmSync(home, { recursive: true, force: true });
                }
            });

            // V-M1: nativeSubagents: "sync" sub-agent canary cell for EVERY SDK version x model family!
            it(`V-M1 SDK ${sdkVersion} / ${model} (nativeSubagents=sync): parent offers task + exact full list; swarm-task sub-agent sees ONLY admitted sandbox built-ins and runs every call in parent sandbox`, { timeout: TIMEOUT }, async () => {
                const home = mkdtempSync(join(tmpdir(), `ps-vis-sub-${sdkVersion}-${model}-`));
                const workDir = join(home, "work");
                mkdirSync(workDir, { recursive: true });
                writeFileSync(join(workDir, "note.txt"), "worker-original\n", "utf8");

                const baseProvider = new SupervisedProcessToolsSandboxProvider({
                    workspaceDirs: { "src:work": workDir },
                });
                const sandboxExecuted = [];
                const provider = {
                    id: baseProvider.id,
                    listProfiles: () => baseProvider.listProfiles(),
                    releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
                    async acquire(req) {
                        const h = await baseProvider.acquire(req);
                        return {
                            ...h,
                            sandbox: {
                                ...h.sandbox,
                                async invoke(call) {
                                    sandboxExecuted.push(call.name);
                                    return {
                                        callId: call.callId,
                                        ref: call.ref,
                                        result: `SANDBOX_RAN:${call.name}`,
                                        exitCode: 0,
                                        jobTreeState: "exited",
                                    };
                                },
                            },
                        };
                    },
                };
                const providers = new ToolsSandboxProviderRegistry();
                providers.register(provider);
                const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

                const sessionId = randomUUID();
                const sandboxId = `sb-vsub-${sessionId.slice(0, 8)}`;
                authority.registerDedicatedSandbox({
                    sandboxId,
                    ownerId: "entra:ana",
                    providerId: provider.id,
                    profileId: "proc-runtime24",
                    profileRevision: "r1",
                    workspaceRef: `wsref:${sandboxId}`,
                    workspaceRevision: "wrev-1",
                });
                authority.bindSession({
                    sessionId,
                    lifetimeId: "life-vsub",
                    kind: "dedicated",
                    sandboxId,
                });

                let parentWireTools = null;
                let parentIssuedTask = false;
                let subagentWireTools = null;
                let subagentQueue = null;
                const server = await createNativeCopilotProvider((body) => {
                    const tools = body.tools ?? [];
                    const names = tools.map((t) => t.function?.name ?? t.name).filter(Boolean);
                    const isParent = names.includes("task");
                    if (isParent) {
                        if (parentWireTools === null) parentWireTools = tools;
                        if (!parentIssuedTask) {
                            parentIssuedTask = true;
                            return {
                                tools: [{
                                    name: "task",
                                    args: {
                                        agent_type: "swarm-task",
                                        name: "v-m1-canary",
                                        description: "drive every admitted built-in through sandbox canary",
                                        prompt: "SUBAGENT_CANARY",
                                        mode: "sync",
                                    },
                                }],
                            };
                        }
                        return { content: "PARENT_SUBAGENT_DONE" };
                    }
                    // Sub-agent request: capture FULL wire list and execute EVERY offered tool!
                    if (subagentWireTools === null) {
                        subagentWireTools = tools;
                        subagentQueue = [...names].sort();
                    }
                    const nextTool = subagentQueue.shift();
                    if (!nextTool) return { content: "SUBAGENT_DONE" };
                    return { tools: [{ name: nextTool, args: CANARY_ARGS_BY_TOOL[nextTool] ?? {} }] };
                });

                const registry = new ModelProviderRegistry({
                    providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [model] }],
                });
                const policy = await createFeaturePolicy({ "copilot.native_tasks": true });
                const manager = new SessionManager(undefined, null, {
                    modelProviders: registry,
                    turnTimeoutMs: 45_000,
                    nativeSubagents: "sync",
                }, join(home, "session-state"));
                manager.setFeatureFlagCache(policy.cache);
                manager.setFactStore(stubFacts());
                manager.setToolsSandboxRuntime({
                    providers,
                    authority,
                    journal,
                    writerLeases,
                    describeWorkspace: async () => ({
                        workspaceRef: `wsref:${sandboxId}`,
                        revision: "wrev-1",
                        folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
                        workingDirectory: { folder: "work", relativePath: "" },
                    }),
                    resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => ({
                        capabilities: {
                            tools: EXECUTOR_BUILTINS,
                            builtInTools: selectFixtureBuiltIns(EXECUTOR_BUILTINS, openOpts?.toolFamily ?? "standard"),
                            mcpServers: [],
                            supportsScripts: false,
                        },
                    }),
                });

                const sessionOpts = {
                    model: `fixture:${model}`,
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                    ignoreCopilotSdkEnvOverride: true,
                };
                manager.setConfig(sessionId, sessionOpts);

                try {
                    const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
                    const declaredNonBuiltInSdkTools = [...managed.copilotSession.toolHandlers.keys()].filter(
                        (n) => !MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(n),
                    );
                    const res = await managed.runTurn("check native subagent tools", { turnIndex: 0 });
                    expect(res.type).toBe("completed");
                    expect(parentWireTools, "parent request must include task").not.toBeNull();
                    expect(subagentWireTools, "swarm-task sub-agent must have run").not.toBeNull();

                    const ctx = manager.sessionManagedContexts.get(sessionId);
                    // 1. Parent FULL wire list === catalog built-ins + declared SDK tools + "task"
                    const parentDiff = diffVisibleTools(parentWireTools, ctx?.catalog?.tools ?? [], [...declaredNonBuiltInSdkTools, "task"]);
                    expect(parentDiff.missingOnWire, `parent ${sdkVersion}/${model} missing`).toEqual([]);
                    expect(parentDiff.extraOnWire, `parent ${sdkVersion}/${model} extra`).toEqual([]);
                    expect(parentDiff.schemaDiffs, `parent ${sdkVersion}/${model} schema diffs`).toEqual([]);

                    // 2. Sub-agent FULL wire list === swarm-task admitted catalog built-ins ONLY (zero native rg/grep leaks!)
                    const expectedSubBuiltIns = (ctx?.catalog?.tools ?? []).filter((t) =>
                        ["bash", "list_bash", "read_bash", "stop_bash", "view", "glob", "grep", "rg"].includes(t.name),
                    );
                    const subDiff = diffVisibleTools(subagentWireTools, expectedSubBuiltIns, []);
                    expect(subDiff.missingOnWire, `subagent ${sdkVersion}/${model} missing tools`).toEqual([]);
                    expect(subDiff.extraOnWire, `subagent ${sdkVersion}/${model} extra/leaked native tools`).toEqual([]);
                    expect(subDiff.schemaDiffs, `subagent ${sdkVersion}/${model} schema diffs`).toEqual([]);
                    expect(subDiff.offeredAll.length).toBeGreaterThan(0);

                    // 3. EVERY sub-agent tool call ran in the parent\x27s sandbox (ZERO on worker)!
                    expect([...new Set(sandboxExecuted)].sort()).toEqual(subDiff.offeredAll);
                    expect(readFileSync(join(workDir, "note.txt"), "utf8")).toBe("worker-original\n");
                    expect(existsSync(join(workDir, "created-on-worker.txt"))).toBe(false);
                } finally {
                    await manager.shutdown();
                    await policy.cache.stop();
                    await server.close();
                    const sb = await authority.getToolsSandbox(sandboxId);
                    if (sb?.allocationId) {
                        await provider.stop({
                            binding: {
                                sandboxId: sb.sandboxId,
                                allocationId: sb.allocationId,
                                providerId: sb.providerId,
                                profileId: sb.profileId,
                                profileRevision: sb.profileRevision,
                                ownerId: sb.ownerId,
                                lifetime: sb.lifetime,
                            },
                        });
                    }
                    rmSync(home, { recursive: true, force: true });
                }
            });
        }
    }

    it("V-m2 + V-m4 (RED -> GREEN): managed SDK v2 uses grouped tools:{definitions,availableTools,excludedTools,largeOutput} shape; managed workflowTools uses custom:<name> + builtin:*; Worker options stay unchanged", { timeout: TIMEOUT }, async () => {
        for (const sdkVersion of ["v1", "v2"]) {
            const home = mkdtempSync(join(tmpdir(), `ps-vm24-${sdkVersion}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });

            const provider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:work": workDir },
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const managedSid = randomUUID();
            const workerSid = randomUUID();
            const sandboxId = `sb-vm24-${managedSid.slice(0, 8)}`;
            authority.registerDedicatedSandbox({
                sandboxId,
                ownerId: "entra:ana",
                providerId: provider.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
                workspaceRef: `wsref:${sandboxId}`,
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({
                sessionId: managedSid,
                lifetimeId: "life-vm24",
                kind: "dedicated",
                sandboxId,
            });
            authority.bindSession({
                sessionId: workerSid,
                lifetimeId: "life-vm24-w",
                kind: "null",
                sandboxId: null,
            });

            const server = await createNativeCopilotProvider(() => ({ content: "OK" }));
            const registry = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: ["gpt-4.1"] }],
            });
            const policy = await createFeaturePolicy();
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
            }, join(home, "session-state"));
            manager.setFeatureFlagCache(policy.cache);
            manager.setFactStore(stubFacts());
            manager.setToolsSandboxRuntime({
                providers,
                authority,
                journal,
                writerLeases,
                describeWorkspace: async () => ({
                    workspaceRef: `wsref:${sandboxId}`,
                    revision: "wrev-1",
                    folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
                resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => ({
                    capabilities: {
                        tools: EXECUTOR_BUILTINS,
                        builtInTools: selectFixtureBuiltIns(EXECUTOR_BUILTINS, openOpts?.toolFamily ?? "standard"),
                        mcpServers: [],
                        supportsScripts: false,
                    },
                }),
            });

            const capturedConfigs = [];
            const origCreate = manager._createCopilotSession.bind(manager);
            manager._createCopilotSession = async (client, cfg) => {
                capturedConfigs.push({ sessionId: cfg.sessionId, config: structuredClone({
                    tools: Array.isArray(cfg.tools) ? cfg.tools.map((t) => t.name) : {
                        definitions: cfg.tools?.definitions?.map((t) => t.name),
                        availableTools: cfg.tools?.availableTools,
                        excludedTools: cfg.tools?.excludedTools,
                        largeOutput: cfg.tools?.largeOutput,
                    },
                    hasTopAvailableTools: Object.prototype.hasOwnProperty.call(cfg, "availableTools"),
                    hasTopExcludedTools: Object.prototype.hasOwnProperty.call(cfg, "excludedTools"),
                    hasTopLargeOutput: Object.prototype.hasOwnProperty.call(cfg, "largeOutput"),
                    availableTools: cfg.availableTools,
                    excludedTools: cfg.excludedTools,
                    largeOutput: cfg.largeOutput,
                }) });
                return origCreate(client, cfg);
            };

            const baseOpts = {
                model: "fixture:gpt-4.1",
                workingDirectory: workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            manager.setConfig(managedSid, baseOpts);
            manager.setConfig(workerSid, baseOpts);

            try {
                // 1. Ordinary managed session: V-m4 checks grouped shape on v2, flat on v1.
                await manager.getOrCreate(managedSid, baseOpts, { turnIndex: 0 });
                const managedEntry = capturedConfigs.find((c) => c.sessionId === managedSid);
                expect(managedEntry).toBeTruthy();
                if (sdkVersion === "v2") {
                    expect(Array.isArray(managedEntry.config.tools), "V-m4: v2 managed session must use grouped tools:{definitions,availableTools,excludedTools}").toBe(false);
                    expect(Array.isArray(managedEntry.config.tools.definitions)).toBe(true);
                    expect(managedEntry.config.tools.availableTools).toContain("custom:grep");
                    expect(managedEntry.config.tools.excludedTools).toContain("builtin:*");
                    expect(managedEntry.config.hasTopAvailableTools, "V-m4: v2 managed session must omit top-level availableTools").toBe(false);
                    expect(managedEntry.config.hasTopExcludedTools, "V-m4: v2 managed session must omit top-level excludedTools").toBe(false);
                } else {
                    expect(Array.isArray(managedEntry.config.tools)).toBe(true);
                    expect(managedEntry.config.availableTools).toContain("custom:grep");
                    expect(managedEntry.config.excludedTools).toContain("builtin:*");
                }

                // 2. Managed workflowTools session: V-m2 checks custom:<name> + builtin:* AND real CLI metadata has NO native rg!
                await manager.dehydrate(managedSid, "test-reset", { skipPersist: true });
                capturedConfigs.length = 0;
                manager.authorizeWorkflowTools = async () => null;
                const wfManaged = await manager.getOrCreate(managedSid, baseOpts, {
                    turnIndex: 0,
                    workflowTools: {
                        tools: [
                            { name: "view", source: "custom", description: "view" },
                            { name: "grep", source: "custom", description: "grep" },
                        ],
                        excludedTools: [],
                        capabilities: { revision: 0, selections: [] },
                    },
                });
                const wfEntry = capturedConfigs.find((c) => c.sessionId === managedSid);
                const wfAvail = sdkVersion === "v2" ? wfEntry.config.tools.availableTools : wfEntry.config.availableTools;
                const wfExcl = sdkVersion === "v2" ? wfEntry.config.tools.excludedTools : wfEntry.config.excludedTools;
                expect(wfAvail, `V-m2 (${sdkVersion}): workflowTools availableTools must use custom:<name>`).toEqual(["custom:view", "custom:grep"]);
                expect(wfExcl, `V-m2 (${sdkVersion}): workflowTools excludedTools must block builtin:*`).toContain("builtin:*");
                if (sdkVersion === "v2") {
                    expect(wfEntry.config.tools.largeOutput, "V-m4: v2 workflowTools largeOutput lives under tools.largeOutput").toEqual({ enabled: false });
                    expect(wfEntry.config.hasTopLargeOutput).toBe(false);
                }
                await wfManaged.copilotSession.rpc.tools.initializeAndValidate();
                const wfMeta = await wfManaged.copilotSession.rpc.tools.getCurrentMetadata();
                const wfMetaNames = (wfMeta.tools ?? []).map((t) => t.name).sort();
                expect(wfMetaNames, `V-m2 (${sdkVersion}): real CLI workflowTools metadata must never leak native rg`).not.toContain("rg");
                expect(wfMetaNames).toContain("view");
                expect(wfMetaNames).toContain("grep");

                // 3. Worker session: options remain unchanged (flat top-level tools array + excludedTools, zero V-m3 metadata check).
                capturedConfigs.length = 0;
                await manager.getOrCreate(workerSid, baseOpts, { turnIndex: 0 });
                const workerEntry = capturedConfigs.find((c) => c.sessionId === workerSid);
                expect(Array.isArray(workerEntry.config.tools), `Worker (${sdkVersion}): tools array stays unchanged`).toBe(true);
                expect(workerEntry.config.hasTopExcludedTools, `Worker (${sdkVersion}): top-level excludedTools stays unchanged`).toBe(true);
                expect(workerEntry.config.hasTopAvailableTools, `Worker (${sdkVersion}): no synthetic availableTools added`).toBe(false);
            } finally {
                await manager.shutdown();
                await policy.cache.stop();
                await server.close();
                rmSync(home, { recursive: true, force: true });
            }
        }
    });

    it("V-m3 (RED -> GREEN): firm runtime check at managed session open & after model change refuses CATALOG_MISMATCH naming extra or missing tool (Worker makes 0 RPCs)", { timeout: TIMEOUT }, async () => {
        for (const sdkVersion of ["v1", "v2"]) {
            const home = mkdtempSync(join(tmpdir(), `ps-vm3-${sdkVersion}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });

            const provider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:work": workDir },
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const managedSid = randomUUID();
            const workerSid = randomUUID();
            const sandboxId = `sb-vm3-${managedSid.slice(0, 8)}`;
            authority.registerDedicatedSandbox({
                sandboxId,
                ownerId: "entra:ana",
                providerId: provider.id,
                profileId: "proc-runtime24",
                profileRevision: "r1",
                workspaceRef: `wsref:${sandboxId}`,
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({
                sessionId: managedSid,
                lifetimeId: "life-vm3",
                kind: "dedicated",
                sandboxId,
            });
            authority.bindSession({
                sessionId: workerSid,
                lifetimeId: "life-vm3-w",
                kind: "null",
                sandboxId: null,
            });

            const server = await createNativeCopilotProvider(() => ({ content: "OK" }));
            const registry = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: ["gpt-4.1", "gpt-5.3-codex"] }],
            });
            const policy = await createFeaturePolicy();
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
            }, join(home, "session-state"));
            manager.setFeatureFlagCache(policy.cache);
            manager.setFactStore(stubFacts());
            manager.setToolsSandboxRuntime({
                providers,
                authority,
                journal,
                writerLeases,
                describeWorkspace: async () => ({
                    workspaceRef: `wsref:${sandboxId}`,
                    revision: "wrev-1",
                    folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
                resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => ({
                    capabilities: {
                        tools: EXECUTOR_BUILTINS,
                        builtInTools: selectFixtureBuiltIns(EXECUTOR_BUILTINS, openOpts?.toolFamily ?? "standard"),
                        mcpServers: [],
                        supportsScripts: false,
                    },
                }),
            });

            let injectMode = "none"; // "none" | "extra" | "missing"
            const metadataCallsBySid = new Map();
            const wrapSessionRpc = (sess, sid) => {
                const origMeta = sess.rpc.tools.getCurrentMetadata.bind(sess.rpc.tools);
                sess.rpc.tools.getCurrentMetadata = async () => {
                    metadataCallsBySid.set(sid, (metadataCallsBySid.get(sid) ?? 0) + 1);
                    const res = await origMeta();
                    if (sid !== managedSid || injectMode === "none") return res;
                    const tools = [...(res.tools ?? [])];
                    if (injectMode === "extra") {
                        tools.push({ name: "write_bash", description: "unexpected future CLI built-in" });
                    } else if (injectMode === "missing") {
                        return { ...res, tools: tools.filter((t) => t.name !== "grep" && t.name !== "rg") };
                    }
                    return { ...res, tools };
                };
                return sess;
            };
            const origCreate = manager._createCopilotSession.bind(manager);
            manager._createCopilotSession = async (client, cfg) => wrapSessionRpc(await origCreate(client, cfg), cfg.sessionId);
            const origResume = manager._resumeCopilotSession.bind(manager);
            manager._resumeCopilotSession = async (client, sid, cfg, ver) => wrapSessionRpc(await origResume(client, sid, cfg, ver), sid);

            const terraOpts = {
                model: "fixture:gpt-4.1",
                workingDirectory: workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            const codexOpts = { ...terraOpts, model: "fixture:gpt-5.3-codex" };
            manager.setConfig(managedSid, terraOpts);
            manager.setConfig(workerSid, terraOpts);

            try {
                // 1. Clean open on gpt-4.1 MUST invoke getCurrentMetadata and succeed.
                const m1 = await manager.getOrCreate(managedSid, terraOpts, { turnIndex: 0 });
                expect(metadataCallsBySid.get(managedSid) ?? 0, `V-m3 (${sdkVersion}): must check metadata at managed open`).toBeGreaterThanOrEqual(1);
                const r1 = await m1.runTurn("ping", { turnIndex: 0 });
                expect(r1.type).toBe("completed");

                // 2. Clean model change (gpt-4.1 -> gpt-5.3-codex) MUST re-check metadata and succeed.
                const callsBeforeSwitch = metadataCallsBySid.get(managedSid) ?? 0;
                manager.setConfig(managedSid, codexOpts);
                const m2 = await manager.getOrCreate(managedSid, codexOpts, { turnIndex: 1 });
                expect(metadataCallsBySid.get(managedSid) ?? 0, `V-m3 (${sdkVersion}): must re-check metadata after model change`).toBeGreaterThan(callsBeforeSwitch);
                const r2 = await m2.runTurn("ping codex", { turnIndex: 1 });
                expect(r2.type).toBe("completed");

                // 3. Extra tool in metadata after model change -> refuses with CATALOG_MISMATCH naming "write_bash"!
                injectMode = "extra";
                manager.setConfig(managedSid, terraOpts);
                await expect(
                    manager.getOrCreate(managedSid, terraOpts, { turnIndex: 2 }),
                    `V-m3 (${sdkVersion}): extra tool write_bash must fail with CATALOG_MISMATCH`,
                ).rejects.toMatchObject({
                    code: "CATALOG_MISMATCH",
                    message: expect.stringMatching(/write_bash/),
                });
                expect(manager.get(managedSid), "V-m3: rejected session must not remain cached warm").toBeNull();

                // 4. Missing catalog tool in metadata -> refuses with CATALOG_MISMATCH naming "grep"!
                injectMode = "missing";
                await expect(
                    manager.getOrCreate(managedSid, terraOpts, { turnIndex: 2 }),
                    `V-m3 (${sdkVersion}): missing catalog tool grep must fail with CATALOG_MISMATCH`,
                ).rejects.toMatchObject({
                    code: "CATALOG_MISMATCH",
                    message: expect.stringMatching(/grep/),
                });

                // 5. Worker session makes 0 getCurrentMetadata RPCs at open!
                injectMode = "none";
                await manager.getOrCreate(workerSid, terraOpts, { turnIndex: 0 });
                expect(metadataCallsBySid.get(workerSid) ?? 0, `V-m3 (${sdkVersion}): Worker session must make 0 metadata RPCs`).toBe(0);
            } finally {
                await manager.shutdown();
                await policy.cache.stop();
                await server.close();
                rmSync(home, { recursive: true, force: true });
            }
        }
    });
});
