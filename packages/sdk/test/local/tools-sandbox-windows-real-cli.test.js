/**
 * Real Copilot CLI integration tests for Windows ToolsSandbox (W11 + W13):
 *
 * Exercises the REAL `SessionManager` with BOTH real Copilot SDK versions
 * (`v1` = `@github/copilot-sdk` 1.0.34, `v2` = `@microsoft/copilot-sdk` 2.0.6)
 * against a local loopback scripted OpenAI server (zero network calls):
 *   1. Two model families (`gpt-4.1` Standard & `gpt-5.3-codex` Codex) on a
 *      Windows sandbox: exact final wire tool names & canonical schemas sent to the
 *      model contain the 4 PowerShell tools (`powershell`, `read_powershell`,
 *      `stop_powershell`, `list_powershell`) plus the model's Worker CLI file tools,
 *      with ZERO `bash`/`read_bash`/`stop_bash`/`list_bash`/`write_powershell`, and
 *      carry `MANAGED_WINDOWS_SANDBOX_HINT`.
 *   2. Simultaneous Linux and Windows sessions on ONE `SessionManager` (sharing one
 *      Worker and one `sdkBuiltInToolsCache`): Linux keeps `bash` family + no Windows
 *      hint while Windows receives `powershell` family + Windows hint (per-binding
 *      merge outside Worker cache, zero cross-contamination).
 *   3. Background disabled (`supportsBackground: false`): only `powershell` offered
 *      on the wire (no `read_powershell`, `stop_powershell`, `list_powershell`).
 *   4. Catalog narrowing (`excludedTools: ["stop_powershell"]`): `stop_powershell`
 *      absent from wire tools.
 *   5. Dispatcher-only execution: invoking `powershell` on the Windows session routes
 *      exclusively through `ToolsSandboxDispatcher` (sandbox provider receives the
 *      exact call and returns its result).
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    SessionManager,
    MANAGED_WINDOWS_SANDBOX_HINT,
    formatManagedBuiltInToolHint,
} from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxProviderRegistry,
    canonicalizeJsonRfc8785,
} from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import {
    WINDOWS_FILE_STANDARD_FIXTURES,
    WINDOWS_FILE_CODEX_FIXTURES,
    selectFixtureBuiltIns,
} from "../helpers/tools-sandbox-builtin-fixtures.mjs";

const TIMEOUT = 120_000;

const WINDOWS_PS_DESCRIPTORS = [
    {
        name: "powershell",
        description: "Run a PowerShell command in the Windows sandbox.",
        parameters: {
            type: "object",
            properties: {
                command: { type: "string", description: "PowerShell command to execute" },
                shellId: { type: "string", description: "Optional session identifier" },
            },
            required: ["command"],
        },
    },
    {
        name: "read_powershell",
        description: "Read output from a background PowerShell session.",
        inputSchema: {
            type: "object",
            properties: {
                shellId: { type: "string" },
            },
            required: ["shellId"],
        },
    },
    {
        name: "stop_powershell",
        description: "Stop a background PowerShell session.",
        inputSchema: {
            type: "object",
            properties: {
                shellId: { type: "string" },
            },
            required: ["shellId"],
        },
    },
    {
        name: "list_powershell",
        description: "List active PowerShell sessions.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
];

function stubFacts() {
    return {
        readFacts: async () => [],
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
}

function extractSystemPromptText(body) {
    const parts = [];
    if (typeof body?.instructions === "string") parts.push(body.instructions);
    for (const msg of body?.messages ?? []) {
        if (msg?.role !== "system" && msg?.role !== "developer") continue;
        if (typeof msg.content === "string") parts.push(msg.content);
        else if (Array.isArray(msg.content)) {
            for (const c of msg.content) {
                if (typeof c?.text === "string") parts.push(c.text);
            }
        }
    }
    return parts.join("\n\n");
}

function extractWireToolMap(body) {
    const map = new Map();
    for (const t of body?.tools ?? []) {
        const name = t?.function?.name ?? t?.name;
        const params = t?.function?.parameters ?? t?.parameters;
        if (typeof name === "string" && name.length > 0) {
            map.set(name, params);
        }
    }
    return map;
}

describe("W11 + W13: Windows ToolsSandbox real Copilot CLI matrix (SDK v1 and v2)", () => {
    for (const sdkVersion of ["v1", "v2"]) {
        it(`real CLI (SDK ${sdkVersion}): simultaneous Linux & Windows sessions, two model families, background disabled, catalog narrowing, exact schemas, and dispatcher-only execution`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-win-cli-${sdkVersion}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });

            const dispatchedCalls = [];
            const fakeProvider = {
                id: "fake-dual-os",
                async listProfiles() {
                    return [
                        {
                            profileId: "win-pwsh",
                            revision: "r1",
                            label: "Windows PowerShell",
                            accessSummary: "Process-isolated Windows container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["pwsh"],
                            supportsBackground: true,
                        },
                        {
                            profileId: "lin-bash",
                            revision: "r1",
                            label: "Linux Bash",
                            accessSummary: "Linux container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["bash"],
                            supportsBackground: true,
                        },
                    ];
                },
                async getExecutorCapabilities(req) {
                    const family = req?.toolFamily ?? "standard";
                    if (req.profileId === "win-pwsh") {
                        const winFileTools = family === "codex" ? WINDOWS_FILE_CODEX_FIXTURES : WINDOWS_FILE_STANDARD_FIXTURES;
                        return {
                            tools: ["view", "glob", "grep", "edit", "create", "apply_patch", "rg", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                            builtInTools: [...winFileTools, ...WINDOWS_PS_DESCRIPTORS],
                            builtInToolsVersion: "win-cli-1.0.112",
                            sandboxOs: "windows",
                            mcpServers: [],
                            supportsScripts: false,
                        };
                    }
                    const linuxTools = ["view", "glob", "grep", "edit", "create", "apply_patch", "rg", "bash", "read_bash", "stop_bash", "list_bash"];
                    return {
                        tools: linuxTools,
                        builtInTools: selectFixtureBuiltIns(linuxTools, family),
                        sandboxOs: "linux",
                        mcpServers: [],
                        supportsScripts: false,
                    };
                },
                async acquire(req) {
                    return {
                        kind: "managed",
                        startId: `start-${req.binding.profileId}`,
                        catalogDigest: req.catalog.digest,
                        workspaceRevision: req.workspace?.revision ?? "wrev-1",
                        sandbox: {
                            async invoke(call) {
                                dispatchedCalls.push({ profileId: req.binding.profileId, name: call.name, arguments: call.arguments });
                                return {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: `sandbox-dispatched:${call.name}`,
                                    jobTreeState: "exited",
                                };
                            },
                            async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                            async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                            async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
                async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
            };

            const providers = new ToolsSandboxProviderRegistry();
            providers.register(fakeProvider);

            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const winSid = `sess-win-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const linSid = `sess-lin-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const noBgSid = `sess-nobg-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const winSbxId = `sbx-win-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const linSbxId = `sbx-lin-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const noBgSbxId = `sbx-nobg-${sdkVersion}-${randomUUID().slice(0, 8)}`;

            for (const [sbxId, sid, profileId] of [
                [winSbxId, winSid, "win-pwsh"],
                [linSbxId, linSid, "lin-bash"],
                [noBgSbxId, noBgSid, "win-pwsh"],
            ]) {
                authority.registerDedicatedSandbox({
                    sandboxId: sbxId,
                    ownerId: "dev:alice",
                    providerId: fakeProvider.id,
                    profileId,
                    profileRevision: "r1",
                    workspaceRef: `wsref:${sbxId}`,
                    workspaceRevision: "wrev-1",
                });
                authority.bindSession({ sessionId: sid, lifetimeId: `life-${sid}`, kind: "dedicated", sandboxId: sbxId });
            }

            let nextToolsCall = null;
            const capturedBodies = [];
            const server = await createNativeCopilotProvider((body) => {
                capturedBodies.push(body);
                if (nextToolsCall) {
                    const tools = nextToolsCall;
                    nextToolsCall = null;
                    return { tools };
                }
                return { content: "OK" };
            });

            const registry = new ModelProviderRegistry({
                providers: [{
                    id: "fixture",
                    type: "openai",
                    baseUrl: server.baseUrl,
                    apiKey: "synthetic",
                    models: ["gpt-4.1", "gpt-5.3-codex"],
                }],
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
                describeWorkspace: async (_sid, binding) => ({
                    workspaceRef: `wsref:${binding.sandboxId}`,
                    revision: "wrev-1",
                    folders: [{ name: "work", sourceRef: "src:work", checkoutRef: `chk:${binding.sandboxId}`, readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
                resolveSessionOpenCapabilities: async (sid, binding, openOpts) => {
                    const family = openOpts?.toolFamily ?? "standard";
                    const winFileTools = family === "codex" ? WINDOWS_FILE_CODEX_FIXTURES : WINDOWS_FILE_STANDARD_FIXTURES;
                    if (sid === noBgSid) {
                        return {
                            capabilities: {
                                tools: ["view", "glob", "grep", "edit", "create", "powershell"],
                                builtInTools: [...WINDOWS_FILE_STANDARD_FIXTURES, WINDOWS_PS_DESCRIPTORS[0]],
                                builtInToolsVersion: "win-cli-1.0.112-nobg",
                                sandboxOs: "windows",
                                mcpServers: [],
                                supportsScripts: false,
                            },
                        };
                    }
                    if (binding.profileId === "win-pwsh") {
                        return {
                            capabilities: {
                                tools: ["view", "glob", "grep", "edit", "create", "apply_patch", "rg", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                                builtInTools: [...winFileTools, ...WINDOWS_PS_DESCRIPTORS],
                                builtInToolsVersion: "win-cli-1.0.112",
                                sandboxOs: "windows",
                                mcpServers: [],
                                supportsScripts: false,
                            },
                        };
                    }
                    const linuxTools = ["view", "glob", "grep", "edit", "create", "apply_patch", "rg", "bash", "read_bash", "stop_bash", "list_bash"];
                    return {
                        capabilities: {
                            tools: linuxTools,
                            builtInTools: selectFixtureBuiltIns(linuxTools, family),
                            sandboxOs: "linux",
                            mcpServers: [],
                            supportsScripts: false,
                        },
                    };
                },
            });

            try {
                // 1. Open Windows session (Standard family: gpt-4.1) and Linux session SIMULTANEOUSLY on one SessionManager
                const winSession = await manager.getOrCreate(winSid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });
                const linSession = await manager.getOrCreate(linSid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });

                // Run a turn on Windows that actually invokes `powershell` via dispatcher
                nextToolsCall = [{ name: "powershell", args: { command: "Write-Output 'hi-from-win'" } }];
                capturedBodies.length = 0;
                await winSession.runTurn("run powershell");
                expect(capturedBodies.length).toBeGreaterThanOrEqual(2);
                const winWireTools = extractWireToolMap(capturedBodies[0]);
                const winSysPrompt = extractSystemPromptText(capturedBodies[0]);

                for (const name of ["powershell", "read_powershell", "stop_powershell", "list_powershell", "view", "edit", "create", "glob", "grep"]) {
                    expect(winWireTools.has(name), `Windows ${sdkVersion} terra should offer ${name}`).toBe(true);
                }
                for (const absent of ["bash", "read_bash", "stop_bash", "list_bash", "write_powershell"]) {
                    expect(winWireTools.has(absent), `Windows ${sdkVersion} terra must NOT offer ${absent}`).toBe(false);
                }
                // Exact final schema sent to model matches provider-supplied PowerShell schema
                expect(canonicalizeJsonRfc8785(winWireTools.get("powershell"))).toBe(
                    canonicalizeJsonRfc8785(WINDOWS_PS_DESCRIPTORS[0].parameters),
                );
                expect(canonicalizeJsonRfc8785(winWireTools.get("read_powershell"))).toBe(
                    canonicalizeJsonRfc8785(WINDOWS_PS_DESCRIPTORS[1].inputSchema),
                );
                expect(winSysPrompt).toContain(
                    formatManagedBuiltInToolHint(["powershell", "view", "edit", "create", "glob", "grep"], { sandboxOs: "windows" }),
                );
                expect(dispatchedCalls.some((c) => c.profileId === "win-pwsh" && c.name === "powershell")).toBe(true);

                // Run a turn on the simultaneous Linux session sharing the SAME Worker/cache;
                // even if the model attempts `powershell`, it is refused and NEVER runs on Worker or sandbox.
                const dispatchedBeforeLinux = dispatchedCalls.length;
                nextToolsCall = [{ name: "powershell", args: { command: "Write-Output 'forbidden'" } }];
                capturedBodies.length = 0;
                await linSession.runTurn("hello linux");
                expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
                const linWireTools = extractWireToolMap(capturedBodies[0]);
                const linSysPrompt = extractSystemPromptText(capturedBodies[0]);

                for (const name of ["bash", "read_bash", "stop_bash", "list_bash", "view", "edit", "create", "glob", "grep"]) {
                    expect(linWireTools.has(name), `Linux ${sdkVersion} terra should offer ${name}`).toBe(true);
                }
                for (const absent of ["powershell", "read_powershell", "stop_powershell", "list_powershell", "write_powershell"]) {
                    expect(linWireTools.has(absent), `Linux ${sdkVersion} terra must NOT offer ${absent}`).toBe(false);
                }
                expect(linSysPrompt).not.toContain(MANAGED_WINDOWS_SANDBOX_HINT);
                expect(dispatchedCalls.length).toBe(dispatchedBeforeLinux);

                // 2. Second model family (Codex: gpt-5.3-codex) + catalog narrowing (`excludedTools: ["stop_powershell"]`)
                const winCodex = await manager.getOrCreate(winSid, {
                    model: "fixture:gpt-5.3-codex",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                    excludedTools: ["stop_powershell"],
                }, 1);
                capturedBodies.length = 0;
                await winCodex.runTurn("hello codex windows");
                expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
                const codexWireTools = extractWireToolMap(capturedBodies[0]);
                for (const name of ["powershell", "read_powershell", "list_powershell", "view", "glob", "rg", "apply_patch"]) {
                    expect(codexWireTools.has(name), `Windows ${sdkVersion} codex should offer ${name}`).toBe(true);
                }
                for (const absent of ["stop_powershell", "bash", "read_bash", "stop_bash", "list_bash", "write_powershell"]) {
                    expect(codexWireTools.has(absent), `Windows ${sdkVersion} codex must NOT offer ${absent}`).toBe(false);
                }

                // 3. Background disabled on Windows: only `powershell` offered (no read_/stop_/list_powershell)
                const noBgSession = await manager.getOrCreate(noBgSid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });
                capturedBodies.length = 0;
                await noBgSession.runTurn("hello nobg windows");
                expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
                const noBgWireTools = extractWireToolMap(capturedBodies[0]);
                expect(noBgWireTools.has("powershell")).toBe(true);
                for (const absent of ["read_powershell", "stop_powershell", "list_powershell", "bash", "write_powershell"]) {
                    expect(noBgWireTools.has(absent), `Windows ${sdkVersion} no-bg must NOT offer ${absent}`).toBe(false);
                }
            } finally {
                await manager.shutdown().catch(() => {});
                await server.close().catch(() => {});
                rmSync(home, { recursive: true, force: true });
            }
        });
    }
});
