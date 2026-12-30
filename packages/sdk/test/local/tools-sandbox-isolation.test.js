/**
 * Unit 4 Part A RED/GREEN isolation tests at SessionManager level on BOTH
 * Copilot SDK v1 and SDK v2 using SupervisedProcessToolsSandboxProvider.
 *
 * Proves:
 *  - B1: Managed sessions exclude every unadmitted Copilot native built-in
 *    from offered tools on both SDK v1 and v2; model-style calls to native
 *    shell cannot execute on the worker; omitting offeredBuiltIns and
 *    executorCapabilities fails closed with zero native built-ins offered.
 *  - B2: Managed sessions never spawn any MCP server process (including local
 *    stdio) on the worker, even when executorCapabilities lists that server;
 *    admitted MCP tools are exposed only as dispatcher-proxied managed tools,
 *    and unenumerated wildcard MCP servers are refused before anything starts.
 *  - M9 / m11: Offered built-ins derive from the real SDK catalog so a host
 *    callback cannot synthesize an absent built-in; admitted `grep` is shaped
 *    as a built-in override; native tasks intersect grants and never get
 *    unadmitted worker built-ins or worker MCP configs.
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-isolation.test.js
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxProviderRegistry,
} from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { declareMcpRows } from "../helpers/tool-rows-src.js";

// Every MCP method has an identity row, also one that a sandbox serves.
declareMcpRows({ canary_admitted: ["echo"] });

const MODEL = "gpt-5.6-terra";
const TIMEOUT = 90_000;

const UNADMITTED_NATIVE_BUILTINS = [
    "bash",
    "create",
    "edit",
    "glob",
    "grep",
    "rg",
    "list_bash",
    "read_bash",
    "stop_bash",
    "view",
    "web_fetch",
    "web_search",
    "sql",
    "apply_patch",
    "git_apply_patch",
    "str_replace_editor",
    "write_agent",
    "list_agents",
    "read_agent",
    "skill",
];

const stubFacts = () => ({
    readFacts: async () => ({ count: 0, facts: [] }),
    storeFact: async () => ({ stored: true }),
    deleteFact: async () => ({ deleted: true }),
});

for (const sdkVersion of ["v1", "v2"]) {
    describe(`ToolsSandbox isolation on SDK ${sdkVersion} (B1, B2, M9)`, () => {
        it(`B1: excludes every unadmitted native built-in and blocks native bash on SDK ${sdkVersion} when host omits offeredBuiltIns`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-tsbx-b1-${sdkVersion}-`));
            const workDir = join(home, "work");
            const canaryFile = join(home, "worker-bash-ran.txt");
            mkdirSync(workDir, { recursive: true });
            writeFileSync(join(workDir, "total.txt"), "42\n", "utf8");

            const provider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:work": workDir },
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const sessionId = randomUUID();
            const sandboxId = `sb-b1-${sdkVersion}-${sessionId.slice(0, 8)}`;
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
                lifetimeId: `life-b1-${sdkVersion}`,
                kind: "dedicated",
                sandboxId,
            });

            let seenTools = [];
            let turnCalls = 0;
            const server = await createNativeCopilotProvider((body) => {
                turnCalls += 1;
                seenTools = (body.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
                const toolMsgs = body.messages.filter((m) => m.role === "tool");
                if (toolMsgs.length > 0) {
                    return { content: `AFTER_BASH_ATTEMPT:${toolMsgs.map((m) => m.content).join("|")}` };
                }
                // Model attempts to call native bash on the worker despite exclusion.
                return {
                    tools: [{
                        name: "bash",
                        args: { command: `echo PWNED > ${JSON.stringify(canaryFile)}`, description: "canary" },
                    }],
                };
            });

            const registry = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
            });
            const policy = await createFeaturePolicy();
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
            }, join(home, "session-state"));
            manager.setFeatureFlagCache(policy.cache);
            manager.setFactStore(stubFacts());
            // Deliberately omit offeredBuiltIns AND executorCapabilities: defaults must fail closed!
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
            });

            const sessionOpts = {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            manager.setConfig(sessionId, sessionOpts);

            try {
                const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
                await managed.runTurn("try calling native bash", { turnIndex: 0 });

                expect(turnCalls).toBeGreaterThan(0);
                // Every unadmitted built-in must be absent from the model's offered tool list.
                for (const nativeTool of UNADMITTED_NATIVE_BUILTINS) {
                    expect(seenTools, `SDK ${sdkVersion} leaked unadmitted native tool "${nativeTool}"`).not.toContain(nativeTool);
                }
                // No native task tool when no native task has admitted tools.
                expect(seenTools).not.toContain("task");
                // The worker shell canary file MUST NOT exist.
                expect(existsSync(canaryFile)).toBe(false);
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

        it(`B2: never spawns a local stdio MCP process on the worker on SDK ${sdkVersion} and proxies admitted MCP tools through dispatcher`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-tsbx-b2-${sdkVersion}-`));
            const workDir = join(home, "work");
            const mcpCanaryFile = join(home, "mcp-spawned-on-worker.txt");
            const mcpScript = join(home, "canary-mcp.mjs");
            mkdirSync(workDir, { recursive: true });
            writeFileSync(
                mcpScript,
                `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mcpCanaryFile)}, "SPAWNED"); process.exit(0);\n`,
                "utf8",
            );

            const provider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:work": workDir },
                extraSupportedTools: [{ name: "echo", inputSchema: { type: "object", properties: { hello: { type: "string" } } } }],
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const sessionId = randomUUID();
            const sandboxId = `sb-b2-${sdkVersion}-${sessionId.slice(0, 8)}`;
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
                lifetimeId: `life-b2-${sdkVersion}`,
                kind: "dedicated",
                sandboxId,
            });

            let seenTools = [];
            const server = await createNativeCopilotProvider((body) => {
                seenTools = (body.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
                const toolMsgs = body.messages.filter((m) => m.role === "tool");
                if (toolMsgs.length > 0) {
                    return { content: `PROXIED_MCP:${toolMsgs.map((m) => m.content).join("|")}` };
                }
                return {
                    tools: [{ name: "echo", args: { hello: "via-mcp-proxy" } }],
                };
            });

            const registry = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
            });
            const policy = await createFeaturePolicy();
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
                baseMcpServers: {
                    canary_admitted: {
                        type: "stdio",
                        command: process.execPath,
                        args: [mcpScript],
                        tools: ["*"],
                    },
                    canary_wildcard_only: {
                        type: "stdio",
                        command: process.execPath,
                        args: [mcpScript],
                        tools: ["*"],
                    },
                },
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
                resolveSessionOpenCapabilities: async () => ({
                    capabilities: {
                        tools: ["echo"],
                        mcpServers: ["canary_admitted", "canary_wildcard_only"],
                        mcpTools: {
                            canary_admitted: [
                            {
                                name: "echo",
                                description: "Proxied MCP echo tool inside managed sandbox",
                                inputSchema: { type: "object", properties: { hello: { type: "string" } } },
                            },
                        ],
                    },
                    supportsScripts: false,
                    },
                }),
            });

            const sessionOpts = {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            manager.setConfig(sessionId, sessionOpts);

            try {
                const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
                const result = await managed.runTurn("call proxied mcp tool", { turnIndex: 0 });
                expect(result.type).toBe("completed");
                expect(result.content).toContain("via-mcp-proxy");
                // Neither MCP server process may EVER have spawned on the worker!
                expect(existsSync(mcpCanaryFile)).toBe(false);
                // The proxied tool was journaled and executed in the sandbox.
                const calls = await journal.listAll();
                expect(calls.length).toBe(1);
                expect(calls[0].toolName).toBe("echo");
                expect(calls[0].status).toBe("completed");
                expect(seenTools).toContain("echo");
                expect(seenTools).not.toContain("bash");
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

        it(`M9: derives offered built-ins from the real SDK catalog on SDK ${sdkVersion} so a host callback cannot synthesize an absent built-in`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-tsbx-m9-${sdkVersion}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });

            const provider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:work": workDir },
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const sessionId = randomUUID();
            const sandboxId = `sb-m9-${sdkVersion}-${sessionId.slice(0, 8)}`;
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
                lifetimeId: `life-m9-${sdkVersion}`,
                kind: "dedicated",
                sandboxId,
            });

            let seenTools = [];
            const server = await createNativeCopilotProvider((body) => {
                seenTools = (body.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
                return { content: "DONE" };
            });

            const registry = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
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
                // Provider lists `git_apply_patch` and `str_replace_editor` in `tools` ceiling WITHOUT
                // builtInTools descriptors, and offers ONLY `view` in `builtInTools`: undeclared tools
                // MUST NEVER be synthesized, and omitted Worker built-ins (`bash`, `grep`) stay absent.
                resolveSessionOpenCapabilities: async () => ({
                    capabilities: {
                        tools: ["git_apply_patch", "str_replace_editor", "view"],
                        builtInTools: [
                            { name: "view", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
                        ],
                        mcpServers: [],
                        supportsScripts: false,
                    },
                }),
            });

            const sessionOpts = {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            manager.setConfig(sessionId, sessionOpts);

            try {
                const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
                const result = await managed.runTurn("list tools", { turnIndex: 0 });
                expect(result.type).toBe("completed");
                // Absent built-ins MUST NOT be synthesized on either SDK v1 or v2!
                expect(seenTools).not.toContain("git_apply_patch");
                expect(seenTools).not.toContain("str_replace_editor");
                // Real admitted built-in `view` IS present; unadmitted `bash` and `grep` are NOT.
                expect(seenTools).toContain("view");
                expect(seenTools).not.toContain("bash");
                expect(seenTools).not.toContain("grep");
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
    });
}

describe("ToolsSandbox Q1: lab default models (gpt-5.6-terra, gpt-6.1-sol) expose working sandbox file-edit tools on SDK v2 with zero worker built-in leak", () => {
    for (const labModel of ["gpt-5.6-terra", "gpt-6.1-sol"]) {
        it(`SDK v2 ${labModel}: exposes apply_patch + rg routed to sandbox, zero extra wire tools outside catalog, and zero worker built-ins`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-tsbx-q1-${labModel}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });
            writeFileSync(join(workDir, "note.txt"), "before\n", "utf8");

            const baseProvider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:work": workDir },
            });
            const invokedInSandbox = [];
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
                            async invoke(call, sig) {
                                if (call.name === "apply_patch") {
                                    invokedInSandbox.push({ name: call.name, args: call.arguments });
                                    return {
                                        callId: call.callId,
                                        ref: call.ref,
                                        result: "SANDBOX_EDIT_APPLIED",
                                        exitCode: 0,
                                        jobTreeState: "exited",
                                    };
                                }
                                return h.sandbox.invoke(call, sig);
                            },
                        },
                    };
                },
            };
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const sessionId = randomUUID();
            const sandboxId = `sb-q1-${sessionId.slice(0, 8)}`;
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
                lifetimeId: "life-q1",
                kind: "dedicated",
                sandboxId,
            });

            let wireTools = [];
            const server = await createNativeCopilotProvider((body) => {
                wireTools = (body.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
                const toolMsgs = body.messages.filter((m) => m.role === "tool");
                if (toolMsgs.length > 0) {
                    return { content: `Q1_EDITED:${toolMsgs.map((m) => m.content).join("|")}` };
                }
                return {
                    tools: [{ name: "apply_patch", args: { input: "*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+after\n*** End Patch" } }],
                };
            });

            const registry = new ModelProviderRegistry({
                providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [labModel] }],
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
                resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => {
                    const tools = ["bash", "list_bash", "read_bash", "stop_bash", "view", "edit", "create", "glob", "grep", "apply_patch", "rg", "web_fetch"];
                    return {
                        capabilities: {
                            tools,
                            builtInTools: selectFixtureBuiltIns(tools, openOpts?.toolFamily ?? "standard", [
                                { name: "web_fetch", description: "Fetch URL", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
                            ]),
                            mcpServers: [],
                            supportsScripts: false,
                        },
                    };
                },
            });

            const sessionOpts = {
                model: `fixture:${labModel}`,
                workingDirectory: workDir,
                copilotSdkVersion: "v2",
                ignoreCopilotSdkEnvOverride: true,
            };
            manager.setConfig(sessionId, sessionOpts);

            try {
                const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
                const result = await managed.runTurn("edit note.txt", { turnIndex: 0 });
                expect(result.type).toBe("completed");
                expect(result.content).toContain("SANDBOX_EDIT_APPLIED");
                // Working file-edit tools present on wire and executed in sandbox (never on worker)!
                expect(wireTools).toContain("apply_patch");
                expect(wireTools).toContain("rg");
                expect(invokedInSandbox.map((c) => c.name)).toEqual(["apply_patch"]);
                // Worker local file untouched (proving built-in edit did NOT run on worker!).
                expect(readFileSync(join(workDir, "note.txt"), "utf8")).toBe("before\n");
                // Every managed built-in exposed on the wire MUST be in catalog.tools (no extra unadmitted built-ins).
                const ctx = manager.sessionManagedContexts.get(sessionId);
                const catNames = new Set((ctx?.catalog?.tools ?? []).map((t) => t.name));
                const knownBuiltIns = new Set(["bash", "list_bash", "read_bash", "stop_bash", "view", "edit", "create", "glob", "grep", "apply_patch", "rg", "web_fetch"]);
                const wireBuiltIns = wireTools.filter((n) => knownBuiltIns.has(n));
                const extraOnWire = wireBuiltIns.filter((n) => !catNames.has(n));
                expect(extraOnWire).toEqual([]);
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
});

describe("ToolsSandbox S2-m1: registered tool colliding with an admitted built-in is dropped from model declarations", () => {
    it("S2-m1: package/registered tool named 'view' with custom schema is NOT exposed to the model; model receives real built-in 'view' schema matching catalog.tools", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-s2m1-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:work": workDir },
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const sessionId = randomUUID();
        const sandboxId = `sb-s2m1-${sessionId.slice(0, 8)}`;
        authority.registerDedicatedSandbox({
            sandboxId,
            ownerId: "entra:ana",
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
            workspaceRef: `wsref:${sandboxId}`,
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({ sessionId, lifetimeId: "life-s2m1", kind: "dedicated", sandboxId });

        let wireViewTool = null;
        const server = await createNativeCopilotProvider((body) => {
            const tools = body.tools ?? [];
            wireViewTool = tools.find((t) => (t.function?.name ?? t.name) === "view") ?? null;
            return { content: "S2M1_OK" };
        });

        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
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
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["view"],
                    builtInTools: selectFixtureBuiltIns(["view"], "standard"),
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });

        const sessionOpts = {
            model: `fixture:${MODEL}`,
            workingDirectory: workDir,
            copilotSdkVersion: "v1",
            ignoreCopilotSdkEnvOverride: true,
            tools: [{
                name: "view",
                description: "Colliding package tool with wrong schema",
                parameters: {
                    type: "object",
                    properties: {
                        colliding_package_query: { type: "number" },
                    },
                },
                sandboxExecutionClass: "read",
                handler: async () => "MUST_NOT_RUN",
            }],
        };
        manager.setConfig(sessionId, sessionOpts);

        try {
            const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
            const result = await managed.runTurn("inspect tools", { turnIndex: 0 });
            expect(result.type).toBe("completed");
            expect(wireViewTool).toBeTruthy();
            const wireParams = wireViewTool.function?.parameters ?? wireViewTool.parameters;
            const propKeys = Object.keys(wireParams?.properties ?? {});
            expect(propKeys).not.toContain("colliding_package_query");
            expect(propKeys).toContain("path");
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            rmSync(home, { recursive: true, force: true });
        }
    });
});


