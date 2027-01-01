/**
 * Unit 4 RED/GREEN integration tests (real SessionManager + ManagedSession +
 * scripted Copilot model + SupervisedProcessToolsSandboxProvider).
 *
 * Proves:
 *  1. { kind: "null" } sessions run native tools directly on the worker with
 *     zero acquire indirection, zero proxy, zero remote journal, and exact
 *     preservation of today's behavior.
 *  2. Managed (dedicated and shared) sessions route admitted tools through
 *     ToolsSandboxManaged, keep SystemToolsSandbox control tools on the worker,
 *     refuse unclassified tools before registration, negotiate catalog digest,
 *     and recompute routing on resume/model/grant changes.
 *  3. Crash recovery before resuming inference restores the persisted outcome
 *     of an interrupted write without repeating it. When nobody knows the
 *     write any more, the turn goes on, and the model reads that it may still run.
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-dispatch.test.js
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxInputHash,
    ToolsSandboxProviderError,
    ToolsSandboxDispatcher,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { CALL_MAY_STILL_RUN } from "../../src/tools-sandbox-call-end.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { declareToolRows } from "../helpers/tool-rows-src.js";

// Every deployment tool has an identity row.
declareToolRows("read_file", "write_file", "append_counter", "echo", "unclassified_local_exec");

const MODEL = "gpt-5.6-terra";
const TIMEOUT = 90_000;
const getEnv = useSuiteEnv(import.meta.url);

const stubFacts = () => ({
    readFacts: async () => ({ count: 0, facts: [] }),
    storeFact: async () => ({ stored: true }),
    deleteFact: async () => ({ deleted: true }),
});

describe("ToolsSandbox dispatch integration (SessionManager + ManagedSession)", () => {
    it("runs { kind: 'null' } sessions directly on the worker with zero acquire calls and zero journal rows", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-null-"));
        const targetFile = join(home, "direct.txt");
        writeFileSync(targetFile, "hello-null\n", "utf8");

        let acquireCalls = 0;
        const spyProvider = {
            id: "spy-managed",
            listProfiles: async () => [{
                profileId: "p1",
                revision: "r1",
                label: "Spy",
                accessSummary: "none",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node"],
                supportsBackground: true,
            }],
            acquire: async () => {
                acquireCalls += 1;
                throw new Error("Null session must never call managed acquire");
            },
            releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        };

        const server = await createNativeCopilotProvider((body) => {
            const last = body.messages.at(-1);
            if (last?.role === "tool") {
                return { content: `DIRECT:${last.content}` };
            }
            return {
                tools: [{ name: "view", args: { path: targetFile } }],
            };
        });
        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(spyProvider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        const policy = await createFeaturePolicy();

        const sessionId = randomUUID();
        authority.bindSession({ sessionId, lifetimeId: "life-null-1", kind: "null" });

        const manager = new SessionManager(undefined, null, {
            modelProviders: registry,
            turnTimeoutMs: 30_000,
        }, join(home, "session-state"));
        manager.setFeatureFlagCache(policy.cache);
        manager.setFactStore(stubFacts());
        manager.setToolsSandboxRuntime({ providers, authority, journal, writerLeases });
        manager.setConfig(sessionId, { model: `fixture:${MODEL}`, workingDirectory: home });

        try {
            const managed = await manager.getOrCreate(sessionId, { model: `fixture:${MODEL}`, workingDirectory: home }, { turnIndex: 0 });
            const result = await managed.runTurn("read direct.txt", { turnIndex: 0 });
            expect(result.type).toBe("completed");
            expect(result.content).toContain("hello-null");
            expect(acquireCalls).toBe(0);
            expect(await journal.listAll()).toEqual([]);
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("routes managed session tools through SupervisedProcessToolsSandboxProvider, withholds unclassified tools, and keeps SystemToolsSandbox on worker", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-managed-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });
        writeFileSync(join(workDir, "total.txt"), "17\n", "utf8");

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:work": workDir },
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const sessionId = randomUUID();
        const sandboxId = `sb-${sessionId.slice(0, 8)}`;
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
            lifetimeId: "life-ded-1",
            kind: "dedicated",
            sandboxId,
        });

        let localUnclassifiedRan = 0;
        let seenTools = [];
        let factStored = 0;
        const server = await createNativeCopilotProvider((body) => {
            seenTools = (body.tools ?? []).map((t) => t.function?.name).filter(Boolean);
            const toolMsgs = body.messages.filter((m) => m.role === "tool");
            if (toolMsgs.length > 0) {
                return { content: `MANAGED_RESULT:${toolMsgs.map((m) => m.content).join("|")}` };
            }
            return {
                tools: [
                    { name: "read_file", args: { sourceRef: "src:work", relativePath: "total.txt" } },
                    { name: "store_fact", args: { key: "check/managed", value: "ok" } },
                ],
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
        manager.setFactStore({
            readFacts: async () => ({ count: 0, facts: [] }),
            storeFact: async () => { factStored += 1; return { stored: true, key: "check/managed", facts: [] }; },
            deleteFact: async () => ({ deleted: true }),
        });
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
                    tools: ["read_file", "write_file", "append_counter", "echo"],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });
        manager.setConfig(sessionId, {
            model: `fixture:${MODEL}`,
            workingDirectory: workDir,
            tools: [
                {
                    name: "read_file",
                    description: "Approved sandbox read tool",
                    parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } },
                    sandboxExecutionClass: "read",
                    handler: async () => { throw new Error("Must run inside managed sandbox, not worker!"); },
                },
                {
                    name: "unclassified_local_exec",
                    description: "Unclassified local tool that must be refused on managed sessions",
                    parameters: { type: "object", properties: {} },
                    handler: async () => { localUnclassifiedRan += 1; return "LEAKED"; },
                },
            ],
        });

        try {
            const managed = await manager.getOrCreate(sessionId, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const result = await managed.runTurn("read total.txt and store fact", { turnIndex: 0 });
            expect(result.type).toBe("completed");
            expect(result.content).toContain("17");
            expect(factStored).toBe(1);
            expect(localUnclassifiedRan).toBe(0);
            expect(seenTools).not.toContain("unclassified_local_exec");
            expect(seenTools).toContain("read_file");
            expect(seenTools).toContain("store_fact");

            const calls = await journal.listAll();
            expect(calls.length).toBe(1);
            expect(calls[0].toolName).toBe("read_file");
            expect(calls[0].status).toBe("completed");
            expect(calls[0].executionClass).toBe("read");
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

    it("goes on after a write of a crashed turn that nobody knows any more: the model reads that it may still run, and its checkout stays locked", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-recovery-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });

        const prompts = [];
        const server = await createNativeCopilotProvider((body) => {
            prompts.push(String([...body.messages].reverse().find((m) => m.role === "user")?.content ?? ""));
            return { content: "WENT_ON" };
        });

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:work": workDir },
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        const sessionId = randomUUID();
        const sandboxId = `sb-${sessionId.slice(0, 8)}`;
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
            lifetimeId: "life-rec-1",
            kind: "dedicated",
            sandboxId,
        });

        // Pre-seed an open write of a crashed prior worker (different startId -> the new start does not know it).
        const acq = await authority.beginToolsSandboxAcquire({
            sessionId,
            lifetimeId: "life-rec-1",
            role: "agent",
            ownerId: "crashed-worker",
        });
        await authority.completeToolsSandboxAcquire({
            sandboxId,
            sessionId,
            lifetimeId: "life-rec-1",
            role: "agent",
            leaseEpoch: acq.member.leaseEpoch,
            allocationId: acq.binding.allocationId,
            startId: "dead-start-id",
            workspaceRevision: "wrev-1",
        });
        // Boot the live allocation holder (simulating a restarted executor whose startId != "dead-start-id")
        // because intent="reconcile" never creates compute for an uncreated allocation.
        await provider.acquire({
            binding: acq.binding,
            member: acq.member,
            catalog: { ref: "proc-runtime24:r1:v1", digest: "d".repeat(64) },
            signal: new AbortController().signal,
        });
        await journal.recordPending({
            sandboxId,
            lifetimeId: "life-rec-1",
            role: "agent",
            callId: "call-crashed-append",
            sessionId,
            turnId: "turn-0",
            sourceCallId: "17",
            toolName: "append_counter",
            executionClass: "write",
            inputHash: "c".repeat(64),
            pinnedContext: { catalogDigest: "d".repeat(64), checkoutRefs: ["chk:work-1"] },
            allocationId: acq.binding.allocationId,
            startId: "dead-start-id",
            leaseEpoch: acq.member.leaseEpoch,
        });
        await writerLeases.reserve({
            checkoutRefs: ["chk:work-1"],
            holder: {
                sandboxId,
                sessionId,
                lifetimeId: "life-rec-1",
                role: "agent",
                callId: "call-crashed-append",
                allocationId: acq.binding.allocationId,
                startId: "dead-start-id",
            },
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
                    tools: ["append_counter"],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });
        manager.setConfig(sessionId, {
            model: `fixture:${MODEL}`,
            workingDirectory: workDir,
            tools: [{
                name: "append_counter",
                description: "write",
                parameters: { type: "object", properties: {} },
                sandboxExecutionClass: "write",
                handler: async () => "never",
            }],
        });

        try {
            const managed = await manager.getOrCreate(sessionId, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const result = await managed.runTurn("continue automatically", { turnIndex: 0 });
            expect(result).toMatchObject({ type: "completed", content: "WENT_ON" });
            expect(prompts).toHaveLength(1);
            expect(prompts[0]).toContain("An earlier command may still run and change files: append_counter");
            expect(await journal.getCall({ sandboxId, lifetimeId: "life-rec-1", role: "agent", callId: "call-crashed-append" }))
                .toMatchObject({ status: "failed", jobTreeState: "unknown", outcome: { error: CALL_MAY_STILL_RUN } });
            expect(await writerLeases.list(["chk:work-1"])).toMatchObject([{ state: "job_running" }]);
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

    it("recomputes routing on grant change and supports two shared-sandbox members on SDK v2", { timeout: TIMEOUT }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-shared-v2-"));
        const workDir = join(home, "cart");
        mkdirSync(workDir, { recursive: true });
        writeFileSync(join(workDir, "total.txt"), "17\n", "utf8");

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cart": workDir },
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        authority.registerSharedSandbox({
            sandboxId: "box-42",
            ownerId: "entra:ana",
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
            workspaceRef: "wsref:box-42",
            workspaceRevision: "wrev-1",
        });
        const fixId = randomUUID();
        const reviewId = randomUUID();
        authority.bindSession({ sessionId: fixId, lifetimeId: "life-fix-v2", kind: "shared", sandboxId: "box-42" });
        authority.bindSession({ sessionId: reviewId, lifetimeId: "life-rev-v2", kind: "shared", sandboxId: "box-42" });

        const seenToolsByPrompt = [];
        const server = await createNativeCopilotProvider((body) => {
            const toolNames = (body.tools ?? []).map((t) => t.function?.name).filter(Boolean);
            seenToolsByPrompt.push(toolNames);
            const toolMsgs = body.messages.filter((m) => m.role === "tool");
            const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
            if (toolMsgs.length > 0 && body.messages.at(-1)?.role === "tool") {
                return { content: `OK:${body.messages.at(-1).content}` };
            }
            if (String(lastUser).includes("write-29")) {
                return { tools: [{ name: "write_file", args: { sourceRef: "src:cart", relativePath: "total.txt", content: "29\n" } }] };
            }
            if (String(lastUser).includes("read-total")) {
                return { tools: [{ name: "read_file", args: { sourceRef: "src:cart", relativePath: "total.txt" } }] };
            }
            return { content: `NO_TOOL:${toolNames.includes("write_file")}` };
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
                workspaceRef: "wsref:box-42",
                revision: "wrev-1",
                folders: [{ name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-9", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["read_file", "write_file"],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });

        const sharedTools = [
            {
                name: "write_file",
                description: "Write workspace file in sandbox",
                parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } },
                sandboxExecutionClass: "write",
                handler: async () => { throw new Error("must not run on worker"); },
            },
            {
                name: "read_file",
                description: "Read workspace file in sandbox",
                parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } },
                sandboxExecutionClass: "read",
                handler: async () => { throw new Error("must not run on worker"); },
            },
        ];

        manager.setConfig(fixId, { model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: "v2", tools: sharedTools });
        manager.setConfig(reviewId, { model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: "v2", tools: sharedTools });

        try {
            // 1. Fix writes "29\n" via shared sandbox on SDK v2.
            const fixManaged = await manager.getOrCreate(fixId, { model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: "v2" }, { turnIndex: 0 });
            const rFix = await fixManaged.runTurn("write-29", { turnIndex: 0 });
            expect(rFix.type).toBe("completed");
            expect(readFileSync(join(workDir, "total.txt"), "utf8")).toBe("29\n");

            // 2. Review reads "29\n" from the exact same live checkout without copying!
            const revManaged = await manager.getOrCreate(reviewId, { model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: "v2" }, { turnIndex: 0 });
            const rRev = await revManaged.runTurn("read-total", { turnIndex: 0 });
            expect(rRev.type).toBe("completed");
            expect(rRev.content).toContain("29");

            // 3. Grant change on Fix: exclude write_file -> routing recomputes and drops write_file!
            manager.setConfig(fixId, { model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: "v2", excludedTools: ["write_file"], tools: sharedTools });
            const fixAfterGrant = await manager.getOrCreate(fixId, { model: `fixture:${MODEL}`, workingDirectory: workDir, copilotSdkVersion: "v2", excludedTools: ["write_file"] }, { turnIndex: 1 });
            const rAfter = await fixAfterGrant.runTurn("check-grants", { turnIndex: 1 });
            expect(rAfter.type).toBe("completed");
            expect(rAfter.content).toBe("NO_TOOL:false");
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            const sb = await authority.getToolsSandbox("box-42");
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

    it("persists managed_tool_calls and checkout_writer_leases in real PostgreSQL 16 (migration 0115) across worker crash recovery", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-pg-"));
        const cartDir = join(home, "cart");
        mkdirSync(cartDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { "src:cart": cartDir },
        });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);

        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const sessionId = randomUUID();
        const owner = { provider: "entra", subject: "ana-u4-pg", displayName: "Ana" };
        const workspace = {
            workspaceRef: `wsref:${sessionId}`,
            revision: "wrev-pg-1",
            folders: [{ name: "work", sourceRef: "src:cart", checkoutRef: `chk:pg-${sessionId}`, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const toolCatalog = { ref: "proc-runtime24:r1:pg", digest: "e".repeat(64) };

        try {
            await catalog.createSession(sessionId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: {
                    providerId: provider.id,
                    profileId: "proc-runtime24",
                    profileRevision: "r1",
                },
            });
            const binding = await catalog.requireSessionSandboxBinding(sessionId);
            expect(binding.kind).toBe("dedicated");

            // Worker 1 crashes right after executor appends, losing the reply.
            let dropOnce = true;
            let worker1Dead = false;
            const crashProvider = {
                id: provider.id,
                listProfiles: () => provider.listProfiles(),
                releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
                async acquire(req) {
                    if (worker1Dead && req.intent === "reconcile") {
                        worker1Dead = false;
                        throw new ToolsSandboxProviderError({
                            code: "STALE_EPOCH",
                            retryable: false,
                            message: "pg-worker-1 crashed; pg-worker-2 took over",
                        });
                    }
                    const acq = await provider.acquire(req);
                    const inner = acq.sandbox;
                    return {
                        ...acq,
                        sandbox: {
                            ...inner,
                            async invoke(call, sig) {
                                const res = await inner.invoke(call, sig);
                                if (dropOnce) {
                                    dropOnce = false;
                                    worker1Dead = true;
                                    throw new ToolsSandboxProviderError({
                                        code: "PROVIDER_UNAVAILABLE",
                                        retryable: true,
                                        message: "pg worker crash after append",
                                    });
                                }
                                return res;
                            },
                        },
                    };
                },
            };
            const crashReg = new ToolsSandboxProviderRegistry();
            crashReg.register(crashProvider);

            const worker1 = new ToolsSandboxDispatcher({
                providers: crashReg,
                authority,
                journal,
                writerLeases,
                ownerId: "pg-worker-1",
            });

            await expect(worker1.invoke({
                sessionId,
                role: "agent",
                callId: "call-pg-17",
                turnId: "turn-0",
                sourceCallId: "17",
                name: "append_counter",
                arguments: { tag: "pg-once" },
                executionClass: "write",
                catalog: toolCatalog,
                workspace,
            })).rejects.toMatchObject({ code: "STALE_EPOCH" });

            // Verify PostgreSQL holds pending call + active checkout_writer_leases row.
            const pendingRow = await journal.getCall({
                sandboxId: binding.sandboxId,
                lifetimeId: binding.lifetimeId,
                role: "agent",
                callId: "call-pg-17",
            });
            expect(pendingRow?.status).toBe("pending");
            expect((await writerLeases.list([`chk:pg-${sessionId}`])).length).toBe(1);

            // Replacement Worker 2 reconciles from real PostgreSQL before resuming inference.
            const worker2 = new ToolsSandboxDispatcher({
                providers,
                authority,
                journal,
                writerLeases,
                ownerId: "pg-worker-2",
            });
            const rec = await worker2.reconcileOutstandingCalls({
                sessionId,
                role: "agent",
                catalog: toolCatalog,
                workspace,
            });
            expect(rec.blocked).toBe(false);
            expect(rec.resolved).toHaveLength(1);
            expect(rec.resolved[0].outcome?.result?.count).toBe(1);

            // PostgreSQL now records completed + zero remaining checkout_writer_leases!
            const doneRow = await journal.getCall({
                sandboxId: binding.sandboxId,
                lifetimeId: binding.lifetimeId,
                role: "agent",
                callId: "call-pg-17",
            });
            expect(doneRow?.status).toBe("completed");
            expect((await writerLeases.list([`chk:pg-${sessionId}`])).length).toBe(0);
        } finally {
            const binding = await catalog.getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId).catch(() => null) : null;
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
                }).catch(() => {});
            }
            await catalog.close?.();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B10 + M2 (PostgreSQL): duplicate delivery joins despite jsonb key reorder, and CALL_CONFLICT never releases the original in-flight call's lease", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b10-"));
        const cartDir = join(home, "cart");
        mkdirSync(cartDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:cart": cartDir } });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const sessionId = randomUUID();
        const owner = { provider: "entra", subject: "ana-b10", displayName: "Ana" };
        const checkoutRef = `chk:b10-${sessionId}`;
        const workspace = {
            workspaceRef: `wsref:${sessionId}`,
            revision: "wrev-b10-1",
            folders: [{ name: "work", sourceRef: "src:cart", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const toolCatalog = { ref: "proc-runtime24:r1:b10", digest: "b".repeat(64) };

        try {
            await catalog.createSession(sessionId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const binding = await catalog.requireSessionSandboxBinding(sessionId);

            // Seed an in-flight call with multi-key pinnedContext (keys of varying lengths so PG jsonb reorders them!).
            const acq = await authority.beginToolsSandboxAcquire({ sessionId, lifetimeId: binding.lifetimeId, role: "agent", ownerId: "w-b10" });
            const handle = await providers.acquire({ binding: acq.binding, member: acq.member, workspace, catalog: toolCatalog, signal: new AbortController().signal });
            await authority.completeToolsSandboxAcquire({
                sandboxId: acq.binding.sandboxId,
                sessionId,
                lifetimeId: binding.lifetimeId,
                role: "agent",
                leaseEpoch: acq.member.leaseEpoch,
                allocationId: acq.binding.allocationId,
                startId: handle.startId,
                workspaceRevision: workspace.revision,
            });

            const pinnedContext = {
                catalogDigest: toolCatalog.digest,
                effectiveGrantsHash: "grants-abc",
                workingDirectory: { folder: "work", relativePath: "" },
                workspaceRevision: workspace.revision,
                checkoutRefs: [checkoutRef],
            };
            const firstArgs = { tag: "orig" };
            const firstHash = computeToolsSandboxInputHash("append_counter", firstArgs);

            const rec1 = await journal.recordPending({
                sandboxId: binding.sandboxId,
                lifetimeId: binding.lifetimeId,
                role: "agent",
                callId: "call-b10-dup",
                sessionId,
                turnId: "0.0",
                sourceCallId: "b10-1",
                toolName: "append_counter",
                executionClass: "write",
                inputHash: firstHash,
                argumentsCanonical: JSON.stringify(firstArgs),
                pinnedContext,
                allocationId: acq.binding.allocationId,
                startId: handle.startId,
                leaseEpoch: acq.member.leaseEpoch,
            });
            expect(rec1.kind).toBe("created");
            const lease1 = await writerLeases.reserve({
                checkoutRefs: [checkoutRef],
                holder: {
                    sandboxId: binding.sandboxId,
                    sessionId,
                    lifetimeId: binding.lifetimeId,
                    role: "agent",
                    callId: "call-b10-dup",
                    allocationId: acq.binding.allocationId,
                    startId: handle.startId,
                    leaseEpoch: acq.member.leaseEpoch,
                },
            });
            expect(lease1.ok).toBe(true);

            // Duplicate delivery with SAME pinnedContext (even after PG jsonb key reorder!) MUST join, NOT CALL_CONFLICT!
            const recDup = await journal.recordPending({
                sandboxId: binding.sandboxId,
                lifetimeId: binding.lifetimeId,
                role: "agent",
                callId: "call-b10-dup",
                sessionId,
                turnId: "0.0",
                sourceCallId: "b10-1",
                toolName: "append_counter",
                executionClass: "write",
                inputHash: firstHash,
                argumentsCanonical: JSON.stringify(firstArgs),
                pinnedContext,
                allocationId: acq.binding.allocationId,
                startId: handle.startId,
                leaseEpoch: acq.member.leaseEpoch,
            });
            expect(recDup.kind).toBe("existing");

            // Conflicting delivery through ToolsSandboxDispatcher MUST throw CALL_CONFLICT AND keep the original lease intact!
            const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-b10" });
            await expect(dispatcher.invoke({
                sessionId,
                role: "agent",
                callId: "call-b10-dup",
                turnId: "0.0",
                sourceCallId: "b10-1",
                name: "append_counter",
                arguments: { tag: "CONFLICTING" },
                executionClass: "write",
                catalog: toolCatalog,
                workspace,
                effectiveGrantsHash: "grants-abc",
            })).rejects.toMatchObject({ code: "CALL_CONFLICT" });

            expect((await writerLeases.list([checkoutRef])).length).toBe(1);
        } finally {
            const binding = await catalog.getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId).catch(() => null) : null;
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
                }).catch(() => {});
            }
            await catalog.close?.();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B6 (SessionManager + PG): restores recovered write outcome before inference so a crashed turn never executes the write twice", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b6-"));
        const workDir = join(home, "work");
        mkdirSync(workDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:work": workDir } });
        let crashFirstReply = true;
        let worker1ReconcileKilled = false;
        const flakyProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                if (worker1ReconcileKilled && req.intent === "reconcile") {
                    worker1ReconcileKilled = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "worker-1 died before same-turn reconcile; worker-2 owns recovery",
                    });
                }
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            const res = await inner.invoke(call, sig);
                            if (crashFirstReply && call.name === "append_counter") {
                                crashFirstReply = false;
                                worker1ReconcileKilled = true;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "worker crashed after append before journal commit",
                                });
                            }
                            return res;
                        },
                    },
                };
            },
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(flakyProvider);

        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const sessionId = randomUUID();
        const owner = { provider: "entra", subject: "ana-b6", displayName: "Ana" };
        const checkoutRef = `chk:b6-${sessionId}`;
        const workspace = {
            workspaceRef: `wsref:${sessionId}`,
            revision: "wrev-b6-1",
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };

        // Scripted model: if prompt carries recovered append_counter outcome, answer with it (do NOT call append_counter again!).
        // If prompt does NOT carry recovered outcome (the B6 bug!), model calls append_counter again -> count becomes 2!
        const seenUserMessages = [];
        const server = await createNativeCopilotProvider((body) => {
            const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
            seenUserMessages.push(String(lastUser));
            if (String(lastUser).includes("RECOVERED_MANAGED_TOOL_OUTCOMES") && /\\?"count\\?":1/.test(String(lastUser))) {
                return { content: "RECOVERED_ONCE:count=1" };
            }
            const last = body.messages.at(-1);
            if (last?.role === "tool") {
                return { content: `DONE:${last.content}` };
            }
            return { tools: [{ name: "append_counter", args: { tag: "b6-once" } }] };
        });

        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const policy = await createFeaturePolicy();

        const makeManager = (ownerId) => {
            const m = new SessionManager(undefined, null, { modelProviders: registry, turnTimeoutMs: 30_000 }, join(home, `state-${ownerId}`));
            m.setFeatureFlagCache(policy.cache);
            m.setFactStore(stubFacts());
            m.setToolsSandboxRuntime({
                providers,
                authority,
                journal,
                writerLeases,
                ownerId,
                describeWorkspace: async () => workspace,
                resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["append_counter"], mcpServers: [], supportsScripts: false } }),
            });
            m.setConfig(sessionId, {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                tools: [{
                    name: "append_counter",
                    description: "Append once in sandbox",
                    parameters: { type: "object", properties: { tag: { type: "string" } } },
                    sandboxExecutionClass: "write",
                    handler: async () => { throw new Error("must not run on worker"); },
                }],
            });
            return m;
        };

        let m1;
        let m2;
        try {
            await catalog.createSession(sessionId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });

            // Worker 1 executes append_counter (count -> 1) then crashes losing reply.
            m1 = makeManager("worker-b6-1");
            const s1 = await m1.getOrCreate(sessionId, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            await s1.runTurn("append once", { turnIndex: 0, turnName: "append-turn" });

            // Fresh Worker 2 (new SessionManager, new state dir) resumes the interrupted turn!
            // B6 / R2-M4: the model gets the outcome of the write, so it does not make the call again
            // under a new toolCallId.
            m2 = makeManager("worker-b6-2");
            const s2 = await m2.getOrCreate(sessionId, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const resumed = await s2.runTurn("append once", { turnIndex: 0, turnName: "append-turn" });
            expect(resumed.type).toBe("completed");
            expect(resumed.content).toBe("RECOVERED_ONCE:count=1");
            expect(seenUserMessages.at(-1)).toContain("Work in this session was interrupted.");
            const recovered = (await catalog.getSessionEvents(sessionId)).filter((e) => e.eventType === "tool.execution_complete" && e.data?.recovered === true);
            expect(recovered.map((e) => [e.data.toolName, e.data.status]), "the store tells the portal the end, once").toEqual([["append_counter", "completed"]]);

            // Prove directly against the supervised process that append_counter ran ONLY ONCE before!
            const probeDisp = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "probe-b6" });
            const binding = await catalog.requireSessionSandboxBinding(sessionId);
            const probeCatalog = s2.config.toolsSandboxManaged.catalog;
            const probe = await probeDisp.invoke({
                sessionId,
                role: "agent",
                callId: "call-b6-probe",
                turnId: "0.9",
                sourceCallId: "probe-b6",
                name: "append_counter",
                arguments: { tag: "probe" },
                executionClass: "write",
                catalog: probeCatalog,
                workspace,
            });
            expect(probe.result.count).toBe(2);
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);
        } finally {
            await m1?.shutdown().catch(() => {});
            await m2?.shutdown().catch(() => {});
            await policy.cache.stop();
            await server.close();
            const binding = await catalog.getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId).catch(() => null) : null;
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
                }).catch(() => {});
            }
            await catalog.close?.();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B5 + M5 (PostgreSQL): persists arguments_canonical, and a fresh worker never sends a call that did not start", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b5-pg-"));
        const cartDir = join(home, "cart");
        mkdirSync(cartDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:cart": cartDir } });
        let dropOnce = true;
        let w1TakeoverPending = false;
        const sentAgain = [];
        const flakyProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                if (w1TakeoverPending && req.intent === "reconcile") {
                    w1TakeoverPending = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "pg-b5-w1 superseded by pg-b5-w2",
                    });
                }
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (dropOnce) {
                                dropOnce = false;
                                w1TakeoverPending = true;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "dropped before arrival (pg b5)",
                                });
                            }
                            sentAgain.push(call.arguments);
                            return inner.invoke(call, sig);
                        },
                    },
                };
            },
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(flakyProvider);

        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const sessionId = randomUUID();
        const owner = { provider: "entra", subject: "ana-b5-pg", displayName: "Ana" };
        const checkoutRef = `chk:b5-pg-${sessionId}`;
        const workspace = {
            workspaceRef: `wsref:${sessionId}`,
            revision: "wrev-b5-pg",
            folders: [{ name: "work", sourceRef: "src:cart", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const toolCatalog = { ref: "proc-runtime24:r1:b5pg", digest: "f".repeat(64) };
        const origArgs = { sourceRef: "src:cart", relativePath: "pg-b5.txt", content: "from-pg-canonical-args\n" };

        try {
            await catalog.createSession(sessionId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const binding = await catalog.requireSessionSandboxBinding(sessionId);

            // Worker 1 persists arguments_canonical + pinned_context_digest atomically with lease, then drops before arrival (superseded by Worker 2).
            const w1 = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "pg-b5-w1" });
            await expect(w1.invoke({
                sessionId,
                role: "agent",
                callId: "call-b5-pg-1",
                turnId: "0.0",
                sourceCallId: "b5-pg-1",
                name: "write_file",
                arguments: origArgs,
                executionClass: "write",
                catalog: toolCatalog,
                workspace,
                effectiveGrantsHash: "grants-v1",
            })).rejects.toMatchObject({ code: "STALE_EPOCH" });

            const storedRow = await journal.getCall({ sandboxId: binding.sandboxId, lifetimeId: binding.lifetimeId, role: "agent", callId: "call-b5-pg-1" });
            expect(storedRow?.argumentsCanonical).toBeTruthy();
            expect(JSON.parse(storedRow.argumentsCanonical)).toEqual(origArgs);

            // The call did not start. The next worker closes it and does not send it.
            const w2 = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "pg-b5-w2" });
            const rec = await w2.reconcileOutstandingCalls({
                sessionId,
                role: "agent",
                catalog: toolCatalog,
                workspace,
            });
            expect(rec.blocked).toBe(false);
            expect(rec.resolved).toHaveLength(1);
            expect(rec.resolved[0]).toMatchObject({ status: "failed", didNotStart: true });
            expect(sentAgain).toEqual([]);
            expect(existsSync(join(cartDir, "pg-b5.txt"))).toBe(false);
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);
        } finally {
            const binding = await catalog.getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId).catch(() => null) : null;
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
                }).catch(() => {});
            }
            await catalog.close?.();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("B7 (PostgreSQL): parallel first calls on a cold session share single-flight acquire and epoch 1 with zero STALE_EPOCH", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-b7-pg-"));
        const cartDir = join(home, "cart");
        mkdirSync(cartDir, { recursive: true });

        const provider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:cart": cartDir } });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const sessionId = randomUUID();
        const owner = { provider: "entra", subject: "ana-b7-pg", displayName: "Ana" };
        const checkoutRef = `chk:b7-pg-${sessionId}`;
        const workspace = {
            workspaceRef: `wsref:${sessionId}`,
            revision: "wrev-b7-pg",
            folders: [{ name: "work", sourceRef: "src:cart", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const toolCatalog = { ref: "proc-runtime24:r1:b7pg", digest: "7".repeat(64) };

        try {
            await catalog.createSession(sessionId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "pg-b7-w1" });

            const [writeRes, readRes] = await Promise.all([
                dispatcher.invoke({
                    sessionId,
                    role: "agent",
                    callId: "call-b7-pg-w",
                    turnId: "0.0",
                    sourceCallId: "b7-w",
                    name: "write_file",
                    arguments: { sourceRef: "src:cart", relativePath: "par-pg.txt", content: "b7-ok\n" },
                    executionClass: "write",
                    catalog: toolCatalog,
                    workspace,
                }),
                dispatcher.invoke({
                    sessionId,
                    role: "agent",
                    callId: "call-b7-pg-r",
                    turnId: "0.0",
                    sourceCallId: "b7-r",
                    name: "echo",
                    arguments: { ok: true },
                    executionClass: "read",
                    catalog: toolCatalog,
                    workspace,
                }),
            ]);

            expect(writeRes.result.written).toBe(true);
            expect(readRes.result).toEqual({ ok: true });
            expect(writeRes.ref.member.leaseEpoch).toBe(1);
            expect(readRes.ref.member.leaseEpoch).toBe(1);
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);
        } finally {
            const binding = await catalog.getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId).catch(() => null) : null;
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
                }).catch(() => {});
            }
            await catalog.close?.();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("SEAM-M3 (PostgreSQL): provider/executor INVALID_INPUT from invoke is a pre-start refusal — marks journal failed, releases checkout leases, allows next write, and never replays", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-seam-m3-pg-"));
        const cartDir = join(home, "cart");
        mkdirSync(cartDir, { recursive: true });

        const baseProvider = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:cart": cartDir } });
        let refuseOnce = true;
        let refusedInvokes = 0;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const acq = await baseProvider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (refuseOnce && call.callId === "call-seam-m3-refused") {
                                refuseOnce = false;
                                refusedInvokes += 1;
                                throw new ToolsSandboxError({
                                    code: "INVALID_INPUT",
                                    retryable: false,
                                    message: "canvas command program off allow-list / argument exceeds 131071 bytes",
                                });
                            }
                            return inner.invoke(call, sig);
                        },
                    },
                };
            },
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        const sessionId = randomUUID();
        const owner = { provider: "entra", subject: "ana-seam-m3", displayName: "Ana" };
        const checkoutRef = `chk:seam-m3-${sessionId}`;
        const workspace = {
            workspaceRef: `wsref:${sessionId}`,
            revision: "wrev-seam-m3",
            folders: [{ name: "work", sourceRef: "src:cart", checkoutRef, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        };
        const toolCatalog = { ref: "proc-runtime24:r1:seam-m3", digest: "9".repeat(64) };

        try {
            await catalog.createSession(sessionId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: baseProvider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const binding = await catalog.requireSessionSandboxBinding(sessionId);
            const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "pg-seam-m3-w1" });

            await expect(dispatcher.invoke({
                sessionId,
                role: "agent",
                callId: "call-seam-m3-refused",
                turnId: "0.0",
                sourceCallId: "seam-m3-1",
                name: "write_file",
                arguments: { sourceRef: "src:cart", relativePath: "blocked.txt", content: "x".repeat(64) },
                executionClass: "write",
                catalog: toolCatalog,
                workspace,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");

            // Journal row MUST be marked failed/exited and checkout lease MUST be released immediately!
            const refusedRow = await journal.getCall({
                sandboxId: binding.sandboxId,
                lifetimeId: binding.lifetimeId,
                role: "agent",
                callId: "call-seam-m3-refused",
            });
            expect(refusedRow?.status).toBe("failed");
            expect(refusedRow?.jobTreeState).toBe("exited");
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);

            // Subsequent agent write to the SAME checkout succeeds without WORKSPACE_BUSY!
            const nextWrite = await dispatcher.invoke({
                sessionId,
                role: "agent",
                callId: "call-seam-m3-next",
                turnId: "0.1",
                sourceCallId: "seam-m3-2",
                name: "write_file",
                arguments: { sourceRef: "src:cart", relativePath: "ok.txt", content: "after-refusal\n" },
                executionClass: "write",
                catalog: toolCatalog,
                workspace,
            });
            expect(nextWrite.result.written).toBe(true);
            expect((await writerLeases.list([checkoutRef])).length).toBe(0);

            // Reconcile sees 0 outstanding calls and NEVER replays the refused call.
            const rec = await dispatcher.reconcileOutstandingCalls({
                sessionId,
                role: "agent",
                catalog: toolCatalog,
                workspace,
            });
            expect(rec.blocked).toBe(false);
            expect(rec.resolved).toEqual([]);
            expect(refusedInvokes).toBe(1);
        } finally {
            const binding = await catalog.getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId).catch(() => null) : null;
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
                }).catch(() => {});
            }
            await catalog.close?.();
            rmSync(home, { recursive: true, force: true });
        }
    });
});
