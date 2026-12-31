/**
 * Visible-tools round 3 (r2-m1..r2-m5 + blind spots: swarm-explore & worker-restart resume).
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@github/copilot-sdk";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxProviderRegistry,
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    isToolsSandboxProviderError,
    canonicalizeJsonRfc8785,
} from "../../src/index.ts";
import {
    InMemoryManagedToolCallJournalStore,
    InMemoryToolsSandboxAuthorityStore,
    InMemoryToolsSandboxWriterLeaseStore,
} from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 120_000;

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

function stubFacts() {
    return {
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
}

async function setupManagedHarness({
    sdkVersion,
    model = "gpt-4.1",
    nativeSubagents = "off",
    onLlmRequest,
    offeredBuiltIns,
    extraTools,
    executorBuiltIns,
    stateDirOverride,
    authorityOverride,
    providerOverride,
    sandboxIdOverride,
    sessionIdOverride,
}) {
    const home = stateDirOverride ? null : mkdtempSync(join(tmpdir(), `ps-vtr3-${sdkVersion}-`));
    const workDir = stateDirOverride ? join(stateDirOverride, "work") : join(home, "work");
    const stateDir = stateDirOverride ? join(stateDirOverride, "session-state") : join(home, "session-state");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    if (!existsSync(join(workDir, "note.txt"))) {
        writeFileSync(join(workDir, "note.txt"), "worker-original\n", "utf8");
    }

    const sandboxExecuted = [];
    const baseProvider = providerOverride ?? new SupervisedProcessToolsSandboxProvider({
        workspaceDirs: { "src:work": workDir },
    });
    const provider = providerOverride ?? {
        id: baseProvider.id,
        listProfiles: () => baseProvider.listProfiles(),
        releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
        acquire: async (req) => {
            const acquired = await baseProvider.acquire(req);
            if (acquired.kind !== "managed") return acquired;
            return {
                ...acquired,
                sandbox: {
                    ...acquired.sandbox,
                    invoke: async (call) => {
                        sandboxExecuted.push(call.name);
                        return { kind: "completed", result: { ok: true, output: `SANDBOX_RAN:${call.name}` } };
                    },
                },
            };
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const authority = authorityOverride ?? new InMemoryToolsSandboxAuthorityStore();
    const journal = new InMemoryManagedToolCallJournalStore();
    const writerLeases = new InMemoryToolsSandboxWriterLeaseStore({ journal });
    authority.attachStores({ journal, writerLeases });

    const sessionId = sessionIdOverride ?? randomUUID();
    const sandboxId = sandboxIdOverride ?? `sb-vtr3-${sessionId.slice(0, 8)}`;
    if (!authorityOverride) {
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
            lifetimeId: "life-vtr3",
            kind: "dedicated",
            sandboxId,
        });
    }

    const server = await createNativeCopilotProvider(onLlmRequest ?? (() => ({ content: "OK" })));
    const registry = new ModelProviderRegistry({
        providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [model, "gpt-5.3-codex"] }],
    });
    const policy = await createFeaturePolicy(nativeSubagents === "sync" ? { "copilot.native_tasks": true } : undefined);
    const manager = new SessionManager(undefined, null, {
        modelProviders: registry,
        turnTimeoutMs: 30_000,
        ...(nativeSubagents === "sync" ? { nativeSubagents: "sync" } : {}),
    }, stateDir);
    manager.setFeatureFlagCache(policy.cache);
    manager.setFactStore(stubFacts());
    if (extraTools) {
        manager.setToolRegistry(extraTools, { staticNames: new Set(extraTools.keys()) });
    }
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
            const tools = executorBuiltIns ?? EXECUTOR_BUILTINS;
            const builtInTools = offeredBuiltIns
                ? await offeredBuiltIns(_sid, sdkVersion)
                : selectFixtureBuiltIns(tools, openOpts?.toolFamily ?? "standard");
            return {
                capabilities: {
                    tools,
                    builtInTools,
                    mcpServers: [],
                    supportsScripts: false,
                },
            };
        },
    });

    const cleanup = async ({ keepDisk = false } = {}) => {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
        if (!keepDisk && !providerOverride) {
            const sb = await authority.getToolsSandbox(sandboxId);
            if (sb?.allocationId) {
                await baseProvider.stop({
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
        }
        if (!keepDisk && home) rmSync(home, { recursive: true, force: true });
    };

    return {
        home,
        workDir,
        stateDir,
        sessionId,
        sandboxId,
        authority,
        provider,
        baseProvider,
        manager,
        server,
        sandboxExecuted,
        cleanup,
    };
}

describe("visible-tools r3 (r2-m1..r2-m5 + swarm-explore + worker-restart resume)", () => {
    it("r2-m2: initializeAndValidate throw, getCurrentMetadata throw, and non-array tools disconnect session and throw retryable PROVIDER_UNAVAILABLE (CATALOG_MISMATCH stays for real diffs)", { timeout: TIMEOUT }, async () => {
        for (const sdkVersion of ["v1", "v2"]) {
            const h = await setupManagedHarness({ sdkVersion });
            let mode = "init-throw";
            let disconnectCount = 0;
            const origCreate = h.manager._createCopilotSession.bind(h.manager);
            h.manager._createCopilotSession = async (client, cfg) => {
                const sess = await origCreate(client, cfg);
                if (cfg.sessionId !== h.sessionId) return sess; // the empty session that reads the model's tool names
                const origDisconnect = sess.disconnect.bind(sess);
                sess.disconnect = async () => {
                    disconnectCount++;
                    return await origDisconnect();
                };
                const origInit = sess.rpc.tools.initializeAndValidate.bind(sess.rpc.tools);
                const origMeta = sess.rpc.tools.getCurrentMetadata.bind(sess.rpc.tools);
                sess.rpc.tools.initializeAndValidate = async () => {
                    if (mode === "init-throw") throw new Error("Request timed out");
                    return await origInit();
                };
                sess.rpc.tools.getCurrentMetadata = async () => {
                    if (mode === "meta-throw") throw new Error("RPC transport closed");
                    if (mode === "non-array") return { tools: undefined };
                    if (mode === "null-tools") return { tools: null };
                    const res = await origMeta();
                    if (mode === "extra-diff") {
                        return { ...res, tools: [...res.tools, { name: "write_bash", description: "stray" }] };
                    }
                    return res;
                };
                return sess;
            };
            const opts = {
                model: "fixture:gpt-4.1",
                workingDirectory: h.workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            h.manager.setConfig(h.sessionId, opts);
            try {
                for (const [caseMode, expectedPattern] of [
                    ["init-throw", /Request timed out/],
                    ["meta-throw", /RPC transport closed/],
                    ["non-array", /metadata|tools/i],
                    ["null-tools", /metadata|tools/i],
                ]) {
                    mode = caseMode;
                    const beforeDisc = disconnectCount;
                    let caught = null;
                    try {
                        await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
                    } catch (err) {
                        caught = err;
                    }
                    expect(caught, `r2-m2 (${sdkVersion}/${caseMode}) must reject`).not.toBeNull();
                    expect(isToolsSandboxProviderError(caught), `r2-m2 (${sdkVersion}/${caseMode}) must be ToolsSandboxProviderError, got ${caught?.name}: ${caught?.message}`).toBe(true);
                    expect(caught.code, `r2-m2 (${sdkVersion}/${caseMode}) code must be PROVIDER_UNAVAILABLE`).toBe("PROVIDER_UNAVAILABLE");
                    expect(caught.retryable, `r2-m2 (${sdkVersion}/${caseMode}) must be retryable`).toBe(true);
                    expect(caught.message).toMatch(expectedPattern);
                    expect(disconnectCount, `r2-m2 (${sdkVersion}/${caseMode}) must disconnect leaked CopilotSession`).toBe(beforeDisc + 1);
                    expect(h.manager.get(h.sessionId)).toBeNull();
                }

                // Real difference still yields non-retryable CATALOG_MISMATCH
                mode = "extra-diff";
                const beforeDisc = disconnectCount;
                let mismatchErr = null;
                try {
                    await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
                } catch (err) {
                    mismatchErr = err;
                }
                expect(isToolsSandboxProviderError(mismatchErr)).toBe(true);
                expect(mismatchErr.code).toBe("CATALOG_MISMATCH");
                expect(mismatchErr.retryable).toBe(false);
                expect(mismatchErr.message).toContain("write_bash");
                expect(disconnectCount).toBe(beforeDisc + 1);
            } finally {
                await h.cleanup();
            }
        }
    });

    it("r2-m5: missing getCurrentMetadata method on a managed session refuses open with a clear error and disconnects (never silently skips)", { timeout: TIMEOUT }, async () => {
        const h = await setupManagedHarness({ sdkVersion: "v2" });
        let disconnectCount = 0;
        const origCreate = h.manager._createCopilotSession.bind(h.manager);
        h.manager._createCopilotSession = async (client, cfg) => {
            const sess = await origCreate(client, cfg);
            if (cfg.sessionId !== h.sessionId) return sess; // the empty session that reads the model's tool names
            const origDisconnect = sess.disconnect.bind(sess);
            sess.disconnect = async () => {
                disconnectCount++;
                return await origDisconnect();
            };
            Object.defineProperty(sess, "rpc", { value: { ...sess.rpc, tools: {} }, configurable: true });
            return sess;
        };
        const opts = {
            model: "fixture:gpt-4.1",
            workingDirectory: h.workDir,
            copilotSdkVersion: "v2",
            ignoreCopilotSdkEnvOverride: true,
        };
        h.manager.setConfig(h.sessionId, opts);
        try {
            let caught = null;
            try {
                await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
            } catch (err) {
                caught = err;
            }
            expect(caught, "r2-m5: managed open must refuse when getCurrentMetadata is missing").not.toBeNull();
            expect(isToolsSandboxProviderError(caught), `r2-m5: expected ToolsSandboxProviderError, got ${caught}`).toBe(true);
            expect(caught.message).toMatch(/getCurrentMetadata/i);
            expect(disconnectCount).toBe(1);
            expect(h.manager.get(h.sessionId)).toBeNull();
        } finally {
            await h.cleanup();
        }
    });

    it("r2-m3: runtime metadata check compares canonical JSON schema of catalog built-ins and refuses CATALOG_MISMATCH naming the drifted tool", { timeout: TIMEOUT }, async () => {
        for (const sdkVersion of ["v1", "v2"]) {
            const h = await setupManagedHarness({ sdkVersion });
            let disconnectCount = 0;
            const origCreate = h.manager._createCopilotSession.bind(h.manager);
            h.manager._createCopilotSession = async (client, cfg) => {
                const sess = await origCreate(client, cfg);
                if (cfg.sessionId !== h.sessionId) return sess; // the empty session that reads the model's tool names
                const origDisconnect = sess.disconnect.bind(sess);
                sess.disconnect = async () => {
                    disconnectCount++;
                    return await origDisconnect();
                };
                const origMeta = sess.rpc.tools.getCurrentMetadata.bind(sess.rpc.tools);
                sess.rpc.tools.getCurrentMetadata = async () => {
                    const res = await origMeta();
                    return {
                        ...res,
                        tools: (res.tools ?? []).map((t) =>
                            t.name === "grep"
                                ? { ...t, input_schema: { type: "object", properties: { pattern: { type: "string" }, drifted_field: { type: "boolean" } }, required: ["pattern"] } }
                                : t,
                        ),
                    };
                };
                return sess;
            };
            const opts = {
                model: "fixture:gpt-4.1",
                workingDirectory: h.workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            h.manager.setConfig(h.sessionId, opts);
            try {
                let caught = null;
                try {
                    await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
                } catch (err) {
                    caught = err;
                }
                expect(caught, `r2-m3 (${sdkVersion}): schema drift on catalog built-in grep must be refused`).not.toBeNull();
                expect(isToolsSandboxProviderError(caught)).toBe(true);
                expect(caught.code).toBe("CATALOG_MISMATCH");
                expect(caught.retryable).toBe(false);
                expect(caught.message).toMatch(/grep/);
                expect(caught.message).toMatch(/schema/i);
                expect(disconnectCount).toBe(1);
                expect(h.manager.get(h.sessionId)).toBeNull();
            } finally {
                await h.cleanup();
            }
        }
    });

    it("r2-m4: managed SDK v2 session with an exposure=explicit (subagentOnlyTools) tool opens cleanly without false CATALOG_MISMATCH", { timeout: TIMEOUT }, async () => {
        const subOnlyTool = defineTool("repo_search", {
            description: "sub-agent only search tool",
            parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
            handler: async () => "ok",
        });
        subOnlyTool.sandboxExecutionClass = "read";
        subOnlyTool.sandboxTrustedControl = true;
        subOnlyTool.exposure = "explicit";

        let parentWireNames = null;
        const h = await setupManagedHarness({
            sdkVersion: "v2",
            nativeSubagents: "sync",
            extraTools: new Map([["repo_search", subOnlyTool]]),
            onLlmRequest: (body) => {
                parentWireNames = (body.tools ?? []).map((t) => t.function?.name ?? t.name).sort();
                return { content: "OK" };
            },
        });
        const opts = {
            model: "fixture:gpt-4.1",
            workingDirectory: h.workDir,
            copilotSdkVersion: "v2",
            ignoreCopilotSdkEnvOverride: true,
            toolNames: ["repo_search"],
            subagentOnlyTools: ["repo_search"],
        };
        h.manager.setConfig(h.sessionId, opts);
        try {
            const managed = await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
            const res = await managed.runTurn("check v2 explicit exposure tool", { turnIndex: 0 });
            expect(res.type).toBe("completed");
            expect(parentWireNames).not.toBeNull();
            expect(parentWireNames, "exposure=explicit tool must not appear on parent wire").not.toContain("repo_search");
        } finally {
            await h.cleanup();
        }
    });

    it("r2-m1: with native tasks admitted, builtin:<name> exclusion list includes unfiltered CLI rpc.tools.list names even when host offeredBuiltIns narrows them", { timeout: TIMEOUT }, async () => {
        const h = await setupManagedHarness({
            sdkVersion: "v2",
            nativeSubagents: "sync",
            offeredBuiltIns: async () => [
                { name: "bash", description: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
                { name: "grep", description: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
                { name: "view", description: "view", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
            ],
        });
        // Wrap ensureClient so rpc.tools.list returns an extra unknown future native tool ("future_cli_search")
        // alongside the real model built-ins; host offeredBuiltIns narrows to [bash, grep, view], yet
        // excludedTools MUST still include builtin:future_cli_search!
        let capturedExcluded = null;
        const origStart = h.manager._startClient.bind(h.manager);
        h.manager._startClient = (client) => {
            const p = origStart(client);
            return Promise.resolve(p).then(() => {
                const origList = client.rpc.tools.list.bind(client.rpc.tools);
                client.rpc.tools.list = async (params) => {
                    const res = await origList(params);
                    return {
                        ...res,
                        tools: [...(res.tools ?? []), { name: "future_cli_search", description: "future native", parameters: { type: "object", properties: {} } }],
                    };
                };
            });
        };
        const origCreate = h.manager._createCopilotSession.bind(h.manager);
        h.manager._createCopilotSession = async (client, cfg) => {
            capturedExcluded = Array.isArray(cfg.tools) ? cfg.excludedTools : cfg.tools?.excludedTools;
            return await origCreate(client, cfg);
        };
        const opts = {
            model: "fixture:gpt-4.1",
            workingDirectory: h.workDir,
            copilotSdkVersion: "v2",
            ignoreCopilotSdkEnvOverride: true,
        };
        h.manager.setConfig(h.sessionId, opts);
        try {
            await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
            expect(capturedExcluded, "r2-m1: must exclude unfiltered CLI built-in builtin:future_cli_search").toContain("builtin:future_cli_search");
            expect(capturedExcluded).not.toContain("builtin:task");
        } finally {
            await h.cleanup();
        }
    });

    it("blind-spot 1: read-only native task (swarm-explore) receives ONLY its admitted read-only sandbox built-ins (no write tools, no native rg) and runs every call in parent sandbox (SDK v1 & v2)", { timeout: TIMEOUT }, async () => {
        for (const [sdkVersion, model, search, otherSearch] of ["v1", "v2"].flatMap((version) => [[version, "gpt-4.1", "grep", "rg"], [version, "gpt-5.6-terra", "rg", "grep"]])) {
            let subagentWireTools = null;
            let parentDispatched = false;
            const subagentDispatched = new Set();
            const h = await setupManagedHarness({
                sdkVersion,
                model,
                nativeSubagents: "sync",
                executorBuiltIns: ["view", "glob", "grep", "rg"],
                onLlmRequest: (body) => {
                    const tools = body.tools ?? [];
                    const names = tools.map((t) => t.function?.name ?? t.name);
                    if (names.includes("task")) {
                        if (!parentDispatched) {
                            parentDispatched = true;
                            return {
                                tools: [{
                                    name: "task",
                                    args: {
                                        agent_type: "swarm-explore",
                                        name: "explore-ro",
                                        description: "Read-only explore check",
                                        prompt: "Inspect note.txt using every available tool.",
                                        mode: "sync",
                                    },
                                }],
                            };
                        }
                        return { content: "EXPLORE_DONE" };
                    }
                    if (!subagentWireTools) subagentWireTools = tools;
                    const next = names.find((n) => !subagentDispatched.has(n));
                    if (next) {
                        subagentDispatched.add(next);
                        const argsByTool = {
                            view: { path: "note.txt" },
                            glob: { pattern: "*.txt" },
                            grep: { pattern: "worker" },
                            rg: { pattern: "worker" },
                        };
                        return { tools: [{ name: next, args: argsByTool[next] ?? {} }] };
                    }
                    return { content: "SUB_EXPLORE_DONE" };
                },
            });
            const opts = {
                model: `fixture:${model}`,
                workingDirectory: h.workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            h.manager.setConfig(h.sessionId, opts);
            try {
                const managed = await h.manager.getOrCreate(h.sessionId, opts, { turnIndex: 0 });
                const res = await managed.runTurn("run read-only swarm-explore", { turnIndex: 0 });
                expect(res.type).toBe("completed");
                expect(subagentWireTools, `swarm-explore (${sdkVersion}) must run`).not.toBeNull();
                const subNames = subagentWireTools.map((t) => t.function?.name ?? t.name).sort();
                expect(subNames, `swarm-explore (${sdkVersion}) must get ONLY read-only admitted built-ins`).toEqual(["glob", search, "view"]);
                expect(subNames).not.toContain("bash");
                expect(subNames).not.toContain("edit");
                expect(subNames).not.toContain("create");
                expect(subNames).not.toContain("apply_patch");
                expect(subNames).not.toContain(otherSearch);
                expect([...new Set(h.sandboxExecuted)].sort()).toEqual(["glob", search, "view"]);
                expect(readFileSync(join(h.workDir, "note.txt"), "utf8")).toBe("worker-original\n");
                expect(existsSync(join(h.workDir, "created-on-worker.txt"))).toBe(false);
            } finally {
                await h.cleanup();
            }
        }
    });

    it("blind-spot 2: resume after a worker restart re-runs runtime metadata verification and preserves exact visible tools + sandbox dispatch (SDK v1 & v2)", { timeout: TIMEOUT }, async () => {
        for (const [sdkVersion, model, search, otherSearch] of ["v1", "v2"].flatMap((version) => [[version, "gpt-4.1", "grep", "rg"], [version, "gpt-5.6-terra", "rg", "grep"]])) {
            const sharedHome = mkdtempSync(join(tmpdir(), `ps-vtr3-restart-${sdkVersion}-`));
            const h1 = await setupManagedHarness({
                sdkVersion,
                model,
                stateDirOverride: sharedHome,
                onLlmRequest: () => ({ content: "TURN0_OK" }),
            });
            const opts = {
                model: `fixture:${model}`,
                workingDirectory: h1.workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            h1.manager.setConfig(h1.sessionId, opts);
            let h2 = null;
            try {
                const m1 = await h1.manager.getOrCreate(h1.sessionId, opts, { turnIndex: 0 });
                const r1 = await m1.runTurn("turn 0 before restart", { turnIndex: 0 });
                expect(r1.type).toBe("completed");
                // Simulate worker restart: shut down worker 1 cleanly while keeping persisted session-state & authority
                await h1.cleanup({ keepDisk: true });

                // Worker 2 boots fresh against the same session-state directory and authority
                let turn1WireNames = null;
                let invokedBash = false;
                let metaChecksOnWorker2 = 0;
                h2 = await setupManagedHarness({
                    sdkVersion,
                    model,
                    stateDirOverride: sharedHome,
                    authorityOverride: h1.authority,
                    providerOverride: h1.provider,
                    sandboxIdOverride: h1.sandboxId,
                    sessionIdOverride: h1.sessionId,
                    onLlmRequest: (body) => {
                        if (!turn1WireNames) turn1WireNames = (body.tools ?? []).map((t) => t.function?.name ?? t.name).sort();
                        if (!invokedBash) {
                            invokedBash = true;
                            return { tools: [{ name: "bash", args: { command: "echo restarted", description: "restart canary" } }] };
                        }
                        return { content: "TURN1_RESUMED_OK" };
                    },
                });
                const origResume = h2.manager._resumeCopilotSession.bind(h2.manager);
                h2.manager._resumeCopilotSession = async (client, sid, cfg, ver) => {
                    const sess = await origResume(client, sid, cfg, ver);
                    const origMeta = sess.rpc.tools.getCurrentMetadata.bind(sess.rpc.tools);
                    sess.rpc.tools.getCurrentMetadata = async () => {
                        metaChecksOnWorker2++;
                        return await origMeta();
                    };
                    return sess;
                };
                h2.manager.setConfig(h1.sessionId, opts);
                const m2 = await h2.manager.getOrCreate(h1.sessionId, opts, { turnIndex: 1 });
                expect(metaChecksOnWorker2, `restart (${sdkVersion}): worker 2 resume MUST run V-m3 metadata verification`).toBeGreaterThanOrEqual(1);
                const r2 = await m2.runTurn("turn 1 after restart", { turnIndex: 1 });
                expect(r2.type, JSON.stringify(r2)).toBe("completed");
                expect(turn1WireNames).toContain("bash");
                expect(turn1WireNames).toContain(search);
                expect(turn1WireNames).not.toContain(otherSearch);
                expect(h1.sandboxExecuted).toContain("bash");
            } finally {
                if (h2) await h2.cleanup({ keepDisk: true });
                const sb = await h1.authority.getToolsSandbox(h1.sandboxId);
                if (sb?.allocationId) {
                    await h1.baseProvider.stop({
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
                rmSync(sharedHome, { recursive: true, force: true });
            }
        }
    });
});
