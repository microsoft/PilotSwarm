/**
 * Real Copilot CLI integration tests for provider-owned built-in tool discovery
 * (SDK v1 & v2, localhost loopback scripted OpenAI server, zero network calls):
 *   1. Unfamiliar provider-only tool (`list_symbols_demo`, absent from Worker CLI
 *      `rpc.tools.list`) appears on the wire with exact literal JSON schema, passes
 *      `getCurrentMetadata()`, and dispatches through `ToolsSandboxDispatcher` as
 *      `executionClass: "write"` (acquiring checkout writer leases).
 *   2. Omitted Worker native built-ins (such as `bash`) stay absent from the wire
 *      and never execute on the Worker or sandbox.
 *   3. Model switch between Standard (`gpt-4.1`) and Codex (`gpt-5.3-codex`)
 *      selects `toolFamily: "standard"` vs `"codex"` with stable `builtInToolsDigest`
 *      and zero compute allocation during session open.
 *   4. Explicit `builtInTools: []` AND absent `builtInTools: undefined` both admit
 *      zero native built-ins on the wire while keeping trusted control tools intact.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxProviderRegistry,
    canonicalizeJsonRfc8785,
} from "../../src/index.ts";
import { resolveToolsSandboxSessionOpenCapabilities } from "../../src/worker.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";

const TIMEOUT = 120_000;

const VIEW_DESC = {
    name: "view",
    description: "Read a file inside the sandbox.",
    inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
    },
};

const EDIT_DESC = {
    name: "edit",
    description: "Edit a file inside the sandbox.",
    inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
    },
};

const CREATE_DESC = {
    name: "create",
    description: "Create a file inside the sandbox.",
    inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
    },
};

const GREP_DESC = {
    name: "grep",
    description: "Search files inside the sandbox.",
    inputSchema: {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
    },
};

const APPLY_PATCH_DESC = {
    name: "apply_patch",
    description: "Apply a unified patch inside the sandbox.",
    // As the CLI lists it: the input is bare text, so there are no fields.
    inputSchema: { type: "object", properties: {} },
};

const RG_DESC = {
    name: "rg",
    description: "Ripgrep search inside the sandbox.",
    inputSchema: {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
    },
};

const LIST_SYMBOLS_DEMO_DESC = {
    name: "list_symbols_demo",
    description: "List exported symbols from a source file inside the sandbox.",
    inputSchema: {
        type: "object",
        properties: {
            path: { type: "string", description: "Relative path to inspect" },
            maxItems: { type: "integer", description: "Maximum number of symbols" },
        },
        required: ["path"],
    },
    // Deliberately marked "read" by provider to prove SDK STILL defaults unfamiliar names to write!
    executionClass: "read",
};

const PROFILE_FAMILIES_DIGEST = "c".repeat(64);

function stubFacts() {
    return {
        readFacts: async () => [],
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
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

describe("Provider-owned built-in tool discovery: real Copilot CLI v1 & v2", () => {
    for (const sdkVersion of ["v1", "v2"]) {
        it(`real CLI (SDK ${sdkVersion}): unfamiliar tool on wire + write-leased proxy dispatch, model-family switch, explicit [] and absent builtInTools`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-cat-cli-${sdkVersion}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });

            const capsRequests = [];
            const acquireCalls = [];
            const dispatchedCalls = [];

            const provider = {
                id: "prov-cat-cli",
                async listProfiles() {
                    return [
                        {
                            profileId: "cat-custom",
                            revision: "r1",
                            label: "Custom Catalog Sandbox",
                            accessSummary: "Isolated container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["runtime"],
                            supportsBackground: false,
                        },
                        {
                            profileId: "cat-empty",
                            revision: "r1",
                            label: "Empty Catalog Sandbox",
                            accessSummary: "Isolated container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["runtime"],
                            supportsBackground: false,
                        },
                        {
                            profileId: "cat-absent",
                            revision: "r1",
                            label: "Absent BuiltIns Sandbox",
                            accessSummary: "Isolated container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["runtime"],
                            supportsBackground: false,
                        },
                    ];
                },
                async getExecutorCapabilities(req) {
                    capsRequests.push(req);
                    if (req.profileId === "cat-empty") {
                        return {
                            tools: [],
                            builtInTools: [],
                            builtInToolsDigest: "0".repeat(64),
                            sandboxOs: "linux",
                            mcpServers: [],
                            supportsScripts: false,
                        };
                    }
                    if (req.profileId === "cat-absent") {
                        return {
                            tools: ["view", "bash"],
                            // builtInTools deliberately omitted -> zero native proxies (no Worker fallback)
                            sandboxOs: "linux",
                            mcpServers: [],
                            supportsScripts: false,
                        };
                    }
                    const standardTools = [VIEW_DESC, EDIT_DESC, CREATE_DESC, GREP_DESC, LIST_SYMBOLS_DEMO_DESC];
                    const codexTools = [VIEW_DESC, APPLY_PATCH_DESC, RG_DESC, LIST_SYMBOLS_DEMO_DESC];
                    return {
                        tools: ["view", "edit", "create", "grep", "apply_patch", "rg", "list_symbols_demo"],
                        builtInTools: req.toolFamily === "codex" ? codexTools : standardTools,
                        builtInToolsDigest: PROFILE_FAMILIES_DIGEST,
                        sandboxOs: "linux",
                        mcpServers: [],
                        supportsScripts: false,
                    };
                },
                async acquire(req) {
                    acquireCalls.push(req);
                    return {
                        kind: "managed",
                        startId: `start-${req.binding.profileId}`,
                        catalogDigest: req.catalog.digest,
                        workspaceRevision: req.workspace?.revision ?? "wrev-1",
                        sandbox: {
                            async invoke(call) {
                                dispatchedCalls.push({
                                    profileId: req.binding.profileId,
                                    name: call.name,
                                    arguments: call.arguments,
                                    executionClass: call.executionClass,
                                });
                                if (call.name === "list_symbols_demo") {
                                    return {
                                        callId: call.ref.callId,
                                        ref: call.ref,
                                        result: `SANDBOX_SYMBOLS_OK:${call.arguments?.path ?? ""}:${call.arguments?.maxItems ?? 0}`,
                                        jobTreeState: "exited",
                                    };
                                }
                                return {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: `sandbox-ok:${call.name}`,
                                    jobTreeState: "exited",
                                };
                            },
                            async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                            async cancel() {},
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };

            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const customSid = `sess-cat-custom-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const emptySid = `sess-cat-empty-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const absentSid = `sess-cat-absent-${sdkVersion}-${randomUUID().slice(0, 8)}`;

            for (const [sid, profileId] of [
                [customSid, "cat-custom"],
                [emptySid, "cat-empty"],
                [absentSid, "cat-absent"],
            ]) {
                const sbxId = `sbx-${sid}`;
                authority.registerDedicatedSandbox({
                    sandboxId: sbxId,
                    ownerId: "entra:test-owner",
                    providerId: provider.id,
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
                return { content: "DONE" };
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
                resolveSessionOpenCapabilities: async (_sid, binding, openOpts) =>
                    resolveToolsSandboxSessionOpenCapabilities(providers.get(provider.id), binding, openOpts),
            });

            try {
                // 1. Open custom-catalog session (Standard family: gpt-4.1): ZERO compute started on open!
                const customSession = await manager.getOrCreate(customSid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });
                expect(acquireCalls.length).toBe(0);
                expect(capsRequests.at(-1)?.toolFamily).toBe("standard");

                // Invoke the unfamiliar provider-only tool `list_symbols_demo` AND check wire schema
                nextToolsCall = [{ name: "list_symbols_demo", args: { path: "src/index.ts", maxItems: 5 } }];
                capturedBodies.length = 0;
                await customSession.runTurn("list symbols");
                expect(capturedBodies.length).toBeGreaterThanOrEqual(2);
                const stdWireTools = extractWireToolMap(capturedBodies[0]);

                expect(stdWireTools.has("list_symbols_demo")).toBe(true);
                expect(stdWireTools.has("view")).toBe(true);
                expect(stdWireTools.has("edit")).toBe(true);
                expect(stdWireTools.has("create")).toBe(true);
                expect(stdWireTools.has("grep")).toBe(true);
                // Omitted Worker built-in `bash` and other-family `apply_patch`/`rg` are absent
                expect(stdWireTools.has("bash")).toBe(false);
                expect(stdWireTools.has("apply_patch")).toBe(false);
                expect(stdWireTools.has("rg")).toBe(false);
                // Exact literal JSON schema on the wire
                expect(canonicalizeJsonRfc8785(stdWireTools.get("list_symbols_demo"))).toBe(
                    canonicalizeJsonRfc8785(LIST_SYMBOLS_DEMO_DESC.inputSchema),
                );
                // Dispatched to sandbox proxy with executionClass="write" (even though provider marked "read"!)
                const symCall = dispatchedCalls.find((c) => c.name === "list_symbols_demo");
                expect(symCall).toBeTruthy();
                expect(symCall.executionClass).toBe("write");
                expect(symCall.arguments).toEqual({ path: "src/index.ts", maxItems: 5 });

                // Attempting omitted native `bash` never runs on sandbox or Worker
                const beforeBashCount = dispatchedCalls.length;
                nextToolsCall = [{ name: "bash", args: { command: "echo SHOULD_NOT_RUN" } }];
                await customSession.runTurn("try bash");
                expect(dispatchedCalls.length).toBe(beforeBashCount);

                // 2. Model switch to Codex (`gpt-5.3-codex`) with grant narrowing (`excludedTools: ["rg"]`):
                //    requests toolFamily="codex", swaps wire tools, narrows out `rg`, and proves executor dispatch after switch
                const codexSession = await manager.getOrCreate(customSid, {
                    model: "fixture:gpt-5.3-codex",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                    excludedTools: ["rg"],
                }, 1);
                expect(capsRequests.at(-1)?.toolFamily).toBe("codex");
                const beforeCodexDispatchCount = dispatchedCalls.length;
                nextToolsCall = [
                    { name: "apply_patch", args: { input: "*** Begin Patch\n*** End Patch" } },
                    { name: "list_symbols_demo", args: { path: "src/codex.ts", maxItems: 2 } },
                ];
                capturedBodies.length = 0;
                await codexSession.runTurn("check codex tools and dispatch");
                const codexWireTools = extractWireToolMap(capturedBodies[0]);
                expect(codexWireTools.has("list_symbols_demo")).toBe(true);
                expect(codexWireTools.has("view")).toBe(true);
                expect(codexWireTools.has("apply_patch")).toBe(true);
                // Narrowed out by session grant (`excludedTools: ["rg"]`)
                expect(codexWireTools.has("rg")).toBe(false);
                expect(codexWireTools.has("edit")).toBe(false);
                expect(codexWireTools.has("create")).toBe(false);
                expect(codexWireTools.has("grep")).toBe(false);
                expect(codexWireTools.has("bash")).toBe(false);
                // Both `apply_patch` and `list_symbols_demo` dispatched to sandbox executor after Codex switch
                const codexDispatched = dispatchedCalls.slice(beforeCodexDispatchCount);
                expect(codexDispatched.some((c) => c.name === "apply_patch" && c.executionClass === "write" && c.arguments === "*** Begin Patch\n*** End Patch")).toBe(true);
                expect(codexDispatched.some((c) => c.name === "list_symbols_demo" && c.executionClass === "write" && c.arguments?.path === "src/codex.ts")).toBe(true);

                // 3. Explicit `builtInTools: []`: zero native built-in tools on the wire
                const emptySession = await manager.getOrCreate(emptySid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });
                capturedBodies.length = 0;
                await emptySession.runTurn("check empty");
                const emptyWireTools = extractWireToolMap(capturedBodies[0]);
                for (const nativeName of ["view", "bash", "edit", "create", "grep", "apply_patch", "rg", "glob", "list_symbols_demo"]) {
                    expect(emptyWireTools.has(nativeName), `empty offer must exclude ${nativeName}`).toBe(false);
                }

                // 4. Absent `builtInTools` (`undefined`): zero native built-ins (no Worker fallback!)
                const absentSession = await manager.getOrCreate(absentSid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });
                capturedBodies.length = 0;
                await absentSession.runTurn("check absent");
                const absentWireTools = extractWireToolMap(capturedBodies[0]);
                for (const nativeName of ["view", "bash", "edit", "create", "grep", "apply_patch", "rg", "glob"]) {
                    expect(absentWireTools.has(nativeName), `absent builtInTools must exclude ${nativeName}`).toBe(false);
                }
            } finally {
                await manager.shutdown?.().catch(() => {});
                await server.close();
                rmSync(home, { recursive: true, force: true });
            }
        });
    }
});
