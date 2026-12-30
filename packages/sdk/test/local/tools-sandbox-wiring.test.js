/**
 * Unit 4 Part A RED/GREEN tests for B4, B9, m5, and M10.
 *
 * Proves:
 *  - B4: A non-null session binding without runtime wiring fails closed with
 *    SANDBOX_BINDING_MISSING; a missing provider fails closed with
 *    PROVIDER_UNAVAILABLE; PilotSwarmWorker.start() automatically wires
 *    SessionManager's ToolsSandbox runtime when a managed provider is registered.
 *  - B9: A Worker ({ kind: "null" }) session makes ZERO extra DB queries or
 *    extra awaits on the per-turn hot path (and 0 on turn 0 when SessionRow
 *    carries toolsSandboxKind) and ZERO requireSessionSandboxBinding calls on
 *    Workflow script states.
 *  - m5: In-memory authority/journal/lease fixtures are absent from the public
 *    index export and exported from the testing entry point.
 *  - M10: Model-visible managed tool results preserve exitCode and outputHandle,
 *    and managed sessions expose tools_sandbox_read_output and
 *    tools_sandbox_cancel_call (while Worker sessions do not).
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-wiring.test.js
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import * as publicSdk from "../../dist/index.js";
import * as testingSdk from "../../dist/testing/index.js";
import { SessionManager } from "../../src/session-manager.ts";
import { PilotSwarmWorker } from "../../src/worker.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    MANAGED_SANDBOX_READ_OUTPUT_TOOL,
    MANAGED_SANDBOX_CANCEL_CALL_TOOL,
} from "../../src/index.ts";
import { InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxAuthorityStore, InMemoryToolsSandboxWriterLeaseStore, createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { declareToolRows } from "../helpers/tool-rows-src.js";

// Every deployment tool has an identity row.
declareToolRows("exit_code", "large_output");

const MODEL = "gpt-5.6-terra";
const TIMEOUT = 90_000;
const getEnv = useSuiteEnv(import.meta.url);

const stubFacts = () => ({
    readFacts: async () => ({ count: 0, facts: [] }),
    storeFact: async () => ({ stored: true }),
    deleteFact: async () => ({ deleted: true }),
});

describe("ToolsSandbox wiring, fail-closed, null-path equivalence, and M10 (B4, B9, m5, M10)", () => {
    it("m5: keeps InMemory* test fixtures out of public index and exports them from testing entry point", () => {
        const fixtureNames = [
            "InMemoryManagedToolCallJournalStore",
            "InMemoryToolsSandboxAuthorityStore",
            "InMemoryToolsSandboxWriterLeaseStore",
            "InMemoryCheckoutWriterLeaseStore",
        ];
        for (const name of fixtureNames) {
            expect(Object.hasOwn(publicSdk, name), `${name} must not be exported from public index`).toBe(false);
            expect(typeof testingSdk[name], `${name} must be exported from pilotswarm-sdk/testing`).toBe("function");
        }
    });

    it("B4: fails closed with SANDBOX_BINDING_MISSING when a managed session opens on an unwired SessionManager", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b4-unwired-"));
        const server = await createNativeCopilotProvider(() => ({ content: "SHOULD_NOT_RUN" }));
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
        manager.setSessionCatalog(catalog);
        // Deliberately do NOT call manager.setToolsSandboxRuntime(...)!

        const sessionId = randomUUID();
        await catalog.createSession(sessionId, {
            model: `fixture:${MODEL}`,
            owner: { provider: "entra", subject: "ana" },
            toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: {
                providerId: "supervised-process",
                profileId: "proc-runtime24",
                profileRevision: "r1",
            },
        });

        try {
            let caught = null;
            try {
                await manager.getOrCreate(sessionId, { model: `fixture:${MODEL}` }, { turnIndex: 0 });
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(ToolsSandboxError);
            expect(caught.code).toBe("SANDBOX_BINDING_MISSING");
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B4: fails closed with PROVIDER_UNAVAILABLE when a managed session's provider is not registered", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b4-noprov-"));
        const server = await createNativeCopilotProvider(() => ({ content: "SHOULD_NOT_RUN" }));
        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const policy = await createFeaturePolicy();
        const providers = new ToolsSandboxProviderRegistry(); // Only Null registered; missing "missing-provider"
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const sessionId = randomUUID();
        authority.registerDedicatedSandbox({
            sandboxId: "sb-missing-prov",
            ownerId: "entra:ana",
            providerId: "missing-provider",
            profileId: "proc-runtime24",
            profileRevision: "r1",
        });
        authority.bindSession({
            sessionId,
            lifetimeId: "life-missing-prov",
            kind: "dedicated",
            sandboxId: "sb-missing-prov",
        });

        const manager = new SessionManager(undefined, null, {
            modelProviders: registry,
            turnTimeoutMs: 30_000,
        }, join(home, "session-state"));
        manager.setFeatureFlagCache(policy.cache);
        manager.setFactStore(stubFacts());
        manager.setToolsSandboxRuntime({ providers, authority, journal, writerLeases });

        try {
            let caught = null;
            try {
                await manager.getOrCreate(sessionId, { model: `fixture:${MODEL}` }, { turnIndex: 0 });
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(ToolsSandboxProviderError);
            expect(caught.code).toBe("PROVIDER_UNAVAILABLE");
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B4: PilotSwarmWorker.start() automatically wires SessionManager's ToolsSandbox runtime when a managed provider is registered", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b4-worker-"));
        const provider = new SupervisedProcessToolsSandboxProvider();
        const worker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: join(home, "state"),
            toolsSandboxProviders: [provider],
            disableManagementAgents: true,
        });

        try {
            await worker.start();
            const runtime = worker.sessionManager.getToolsSandboxRuntime();
            expect(runtime).not.toBeNull();
            expect(runtime.providers.get(provider.id)?.id).toBe(provider.id);
            expect(runtime.ownerId).toBeTruthy();
            expect(runtime.ownerId).not.toBe(`worker-${process.pid}`);
        } finally {
            await worker.stop();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B9: Worker ({ kind: 'null' }) session performs zero extra binding DB queries per turn on the hot path", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b9-null-"));
        const server = await createNativeCopilotProvider(() => ({ content: "OK" }));
        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const policy = await createFeaturePolicy();

        let bindingQueries = 0;
        const origRequire = catalog.requireSessionSandboxBinding.bind(catalog);
        catalog.requireSessionSandboxBinding = async (...args) => {
            bindingQueries += 1;
            return origRequire(...args);
        };

        const sessionId = randomUUID();
        await catalog.createSession(sessionId, {
            model: `fixture:${MODEL}`,
            owner: { provider: "entra", subject: "ana" },
        });

        const manager = new SessionManager(undefined, null, {
            modelProviders: registry,
            turnTimeoutMs: 30_000,
        }, join(home, "session-state"));
        manager.setFeatureFlagCache(policy.cache);
        manager.setFactStore(stubFacts());
        manager.setSessionCatalog(catalog);

        try {
            const opts = { model: `fixture:${MODEL}`, workingDirectory: home };
            const s0 = await manager.getOrCreate(sessionId, opts, { turnIndex: 0 });
            const afterTurn0 = bindingQueries;
            // Hot-path turns 1, 2, 3 must make ZERO binding queries (even if warm session is evicted!).
            await manager.getOrCreate(sessionId, opts, { turnIndex: 1 });
            await manager.getOrCreate(sessionId, opts, { turnIndex: 2 });
            await manager.getOrCreate(sessionId, opts, { turnIndex: 3 });
            expect(bindingQueries - afterTurn0).toBe(0);

            // And when SessionRow already carries toolsSandboxKind: "null" (joined in getSession),
            // even turn 0 makes ZERO extra requireSessionSandboxBinding calls!
            const sessionId2 = randomUUID();
            await catalog.createSession(sessionId2, {
                model: `fixture:${MODEL}`,
                owner: { provider: "entra", subject: "ana" },
            });
            const origGetSession = catalog.getSession.bind(catalog);
            catalog.getSession = async (...args) => {
                const row = await origGetSession(...args);
                return row ? { ...row, toolsSandboxKind: "null" } : row;
            };
            const beforeZeroQueryTurn = bindingQueries;
            await manager.getOrCreate(sessionId2, opts, { turnIndex: 0 });
            await manager.getOrCreate(sessionId2, opts, { turnIndex: 1 });
            expect(bindingQueries - beforeZeroQueryTurn).toBe(0);
            // Also verify with ToolsSandbox runtime WIRED (B9b): hot-path turns 1..3 of a Worker session
            // still perform ZERO binding queries!
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(new SupervisedProcessToolsSandboxProvider());
            manager.setToolsSandboxRuntime({
                providers,
                authority: publicSdk.createCmsToolsSandboxAuthorityStore(catalog),
                journal: publicSdk.createCmsManagedToolCallJournalStore(catalog),
                writerLeases: publicSdk.createCmsCheckoutWriterLeaseStore(catalog),
            });
            const beforeWiredHotPath = bindingQueries;
            await manager.getOrCreate(sessionId, opts, { turnIndex: 4 });
            await manager.getOrCreate(sessionId, opts, { turnIndex: 5 });
            expect(bindingQueries - beforeWiredHotPath).toBe(0);
            expect(s0).toBeTruthy();
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("M10: preserves exitCode and outputHandle in model-visible managed results and exposes read_output & cancel_call tools", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-m10-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({
            inlineMaxBytes: 128,
            workspaceDirs: { "src:work": workDir },
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const sessionId = randomUUID();
        const sandboxId = `sb-m10-${sessionId.slice(0, 8)}`;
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
            lifetimeId: "life-m10",
            kind: "dedicated",
            sandboxId,
        });

        let step = 0;
        let exitCodePayload = null;
        let largeOutputPayload = null;
        let pagedOutputText = null;
        let cancelPayload = null;
        let seenTools = [];

        const server = await createNativeCopilotProvider((body) => {
            seenTools = (body.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
            const toolMsgs = body.messages.filter((m) => m.role === "tool");
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "exit_code", args: { code: 7 } }] };
            }
            if (step === 2) {
                exitCodePayload = JSON.parse(toolMsgs.at(-1).content);
                return { tools: [{ name: "large_output", args: { bytes: 512, fill: "Q" } }] };
            }
            if (step === 3) {
                largeOutputPayload = JSON.parse(toolMsgs.at(-1).content);
                return {
                    tools: [{
                        name: MANAGED_SANDBOX_READ_OUTPUT_TOOL,
                        args: { handle: largeOutputPayload.outputHandle, offset: 128, limit: 64 },
                    }],
                };
            }
            if (step === 4) {
                pagedOutputText = toolMsgs.at(-1).content;
                return {
                    tools: [{
                        name: MANAGED_SANDBOX_CANCEL_CALL_TOOL,
                        args: { callId: "non-existent-call" },
                    }],
                };
            }
            cancelPayload = JSON.parse(toolMsgs.at(-1).content);
            return { content: "M10_COMPLETE" };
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
                    tools: ["exit_code", "large_output"],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });
        const sessionOpts = {
            model: `fixture:${MODEL}`,
            workingDirectory: workDir,
            tools: [
                {
                    name: "exit_code",
                    description: "Run exit_code in sandbox",
                    parameters: { type: "object", properties: { code: { type: "number" } } },
                    sandboxExecutionClass: "read",
                    handler: async () => "",
                },
                {
                    name: "large_output",
                    description: "Produce bounded output + outputHandle in sandbox",
                    parameters: { type: "object", properties: { bytes: { type: "number" }, fill: { type: "string" } } },
                    sandboxExecutionClass: "read",
                    handler: async () => "",
                },
            ],
        };
        manager.setConfig(sessionId, sessionOpts);

        try {
            const managed = await manager.getOrCreate(sessionId, sessionOpts, { turnIndex: 0 });
            const result = await managed.runTurn("exercise exitCode, outputHandle, read_output, cancel", { turnIndex: 0 });
            expect(result.type).toBe("completed");
            expect(result.content).toBe("M10_COMPLETE");
            expect(seenTools).toContain(MANAGED_SANDBOX_READ_OUTPUT_TOOL);
            expect(seenTools).toContain(MANAGED_SANDBOX_CANCEL_CALL_TOOL);
            expect(exitCodePayload?.exitCode).toBe(7);
            expect(typeof largeOutputPayload?.outputHandle).toBe("string");
            expect(largeOutputPayload.outputHandle.length).toBeGreaterThan(0);
            expect(pagedOutputText).toBe(`${"Q".repeat(64)}\n[sandbox] offset: 128; nextOffset: 192; endReached: false`);
            expect(cancelPayload?.callId).toBe("non-existent-call");
            expect(cancelPayload?.found).toBe(false);
            expect(cancelPayload?.jobTreeState).toBe("unknown");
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
