/**
 * Job 9b (Amended Item 5 / K3 fault-1)
 * RED -> GREEN Real PostgreSQL 16 + real SessionManager / ManagedSession suite:
 *
 * Golden rule: "No error from a step of the turn-start reconcile may escape as a raw activity error."
 *   - (a) Shared member with a running background write job, pod dies (CMS still says running),
 *         turn starts on another worker with no cached channel:
 *         * the turn goes on, and throws nothing;
 *         * the sandbox stops. The command keeps its row and its lock until the release of the pod is confirmed.
 *   - (b) Pending write of the same turn + transient lookup error (`PROVIDER_UNAVAILABLE`):
 *         * turn MUST NOT throw; it waits until its time limit and returns a structured error, and the orchestration runs it again;
 *         * model inference does NOT run (zero model requests) so the write cannot be issued twice.
 *   - (c) Pending read + lookup error (`PROVIDER_UNAVAILABLE`):
 *         * row is settled `failed`/`exited` at once (no-pending rule);
 *         * turn runs normally and completes.
 *   - (d) H3 (lookup ALLOCATION_LOST via cached channel in reconcileRunningJobs & _reconcileSingleCall):
 *         * reports the loss to CMS, which starts the stop, and the turn goes on.
 *   - (e) Rule 6 (DB fences: STALE_EPOCH returns blocked STALE_EPOCH and runs zero model/tools; loss report SANDBOX_DETACHED swallowed safely).
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import {
    ModelProviderRegistry,
    SessionManager,
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    computeToolsSandboxCatalogDigest,
} from "../../dist/index.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";
import { EndCommands } from "../../dist/tools-sandbox-call-end.js";

const TIMEOUT = 60_000;
const MODEL = "gpt-5.6-terra";
const getEnv = useSuiteEnv(import.meta.url);

const OWNER = { provider: "aad", subject: "user-job9b" };
const stubFacts = () => ({
    readFacts: async () => ({ count: 0, facts: [] }),
    storeFact: async () => ({ stored: true }),
    deleteFact: async () => ({ deleted: true }),
});

function makeWorkspace(sourceRef, checkoutRef) {
    return {
        workspaceRef: `ws:j9b:${checkoutRef}`,
        revision: `wrev-${checkoutRef}`,
        folders: [{
            name: "work",
            sourceRef,
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

describe("Job 9b (Amended Item 5 / K3 fault-1): Turn-start reconcile error containment (Real PG16)", () => {
    it("7(a) K3 fault-1 (PG16 + SessionManager): Shared member with running job, pod dies (CMS still running), fresh worker turn-start acquire gets ALLOCATION_LOST -> the turn runs, the sandbox stops, and the release of the pod frees the checkout", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9b-a-"));
        const workDir = path.join(home, "work");
        fs.mkdirSync(workDir, { recursive: true });
        const sourceRef = `src:j9ba:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9ba-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let simulateDeadPodOnReconcile = false;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                if (req.intent === "reconcile" && simulateDeadPodOnReconcile) {
                    throw new ToolsSandboxProviderError({
                        code: "ALLOCATION_LOST",
                        retryable: false,
                        message: "Sandbox allocation is no longer available (diag-e01fc0aa)",
                    });
                }
                return baseProvider.acquire(req);
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

        let modelRequests = 0;
        const server = await createNativeCopilotProvider(() => {
            modelRequests += 1;
            return { content: "the turn went on" };
        });
        const modelReg = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const policy = await createFeaturePolicy();
        let mgr = null;

        try {
            const id = `j9ba-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Seed completed write with running background job on worker-1 (CMS compute_state = 'running').
            const bgTools = [
                { name: "spawn_tree", parameters: { type: "object" } },
                { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
            ];
            const bgCat = {
                ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
                digest: computeToolsSandboxCatalogDigest(bgTools),
                tools: bgTools,
            };
            const w1Disp = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "worker-1" });
            await w1Disp.invoke({
                sessionId: sid, role: "agent", callId: "c-k3-bg", turnId: "t0", sourceCallId: "s0",
                name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: `k3a-${id}`, durationMs: 4000 },
                executionClass: "write", catalog: bgCat, workspace: ws,
            });
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState).toBe("running");

            // Pod dies (CMS still says 'running'), turn starts on worker-2 with NO cached channel!
            simulateDeadPodOnReconcile = true;
            mgr = new SessionManager(undefined, null, { modelProviders: modelReg, turnTimeoutMs: 30_000 }, path.join(home, "state-w2"));
            mgr.setFeatureFlagCache(policy.cache);
            mgr.setFactStore(stubFacts());
            mgr.setToolsSandboxRuntime({
                providers: providers.asReadOnlyView(),
                authority, journal, writerLeases,
                ownerId: "worker-2",
                describeWorkspace: async () => ws,
                resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["read_file"], mcpServers: [], supportsScripts: false } }),
            });
            mgr.setConfig(sid, {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                tools: [{
                    name: "read_file",
                    description: "Read file",
                    parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } },
                    sandboxExecutionClass: "read",
                    handler: async () => { throw new Error("must not run on worker"); },
                }],
            });

            const s2 = await mgr.getOrCreate(sid, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const turn = await s2.runTurn("check status", { turnIndex: 0 });
            expect([turn.type, turn.content, modelRequests]).toEqual(["completed", "the turn went on", 1]);

            // Lost is not gone: the command keeps its row and its lock until the release of the pod is confirmed.
            const stateNow = async () => {
                const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-k3-bg" });
                return [(await catalog.getToolsSandbox(sb.sandboxId)).computeState, status, jobTreeState,
                    ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).map((lease) => lease.leaseState)];
            };
            expect(await stateNow()).toEqual(["stopping", "completed", "running", "job_running"]);
            await new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => wrappedProvider, listLocalProviderIds: () => [baseProvider.id] }).drain();
            expect(await stateNow()).toEqual(["stopped", "completed", "exited"]);
        } finally {
            await mgr?.shutdown().catch(() => {});
            await server?.close().catch(() => {});
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(home, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("7(b) & 7(c) (PG16 + SessionManager): pending write of this turn + transient lookup error -> the turn ends at its time limit, to be tried again (model does NOT run); pending read + lookup error -> row failed immediately and turn runs", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9b-bc-"));
        const workDir = path.join(home, "work");
        fs.mkdirSync(workDir, { recursive: true });
        const sourceRef = `src:j9bbc:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9bbc-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let failLookupTransient = false;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async lookup(ref, sig) {
                            if (failLookupTransient) {
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "pod unreachable for 2 s",
                                });
                            }
                            return h.sandbox.lookup(ref, sig);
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

        let modelRequests = 0;
        const server = await createNativeCopilotProvider(() => {
            modelRequests += 1;
            return { content: "TURN_COMPLETED_OK" };
        });
        const modelReg = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }],
        });
        const policy = await createFeaturePolicy();
        let mgrB = null;
        let mgrC = null;

        try {
            const id = `j9bbc-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });

            // --- 7(b): Pending WRITE of an earlier attempt of this turn + transient lookup error -> the turn ends at its time limit, model does NOT run! ---
            const sidWrite = crypto.randomUUID();
            await catalog.createSession(sidWrite, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bindW = await catalog.requireSessionSandboxBinding(sidWrite);

            // Warm allocation & seed a pending write directly in PG16 (simulating crashed W1).
            const seedTools = [
                { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
                { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
            ];
            const seedCat = {
                ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
                digest: computeToolsSandboxCatalogDigest(seedTools),
                tools: seedTools,
            };
            const seedDisp = new ToolsSandboxDispatcher({ providers: providers.asReadOnlyView(), authority, journal, writerLeases, ownerId: "seed-bc" });
            await seedDisp.invoke({
                sessionId: sidWrite, role: "agent", callId: "c-warm-b", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "init.txt", content: "hi\n" },
                executionClass: "write", catalog: seedCat, workspace: ws,
            });
            const sbNow = await catalog.getToolsSandbox(sb.sandboxId);
            const bindWNow = await catalog.requireSessionSandboxBinding(sidWrite);
            await journal.recordPendingAndReserve({
                sandboxId: sb.sandboxId,
                lifetimeId: bindW.lifetimeId,
                role: "agent",
                callId: "c-pending-write-7b",
                sessionId: sidWrite,
                turnId: "0.0",
                sourceCallId: "sw1",
                toolName: "write_file",
                executionClass: "write",
                inputHash: "a".repeat(64),
                argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "commit.txt", content: "once\n" }),
                pinnedContext: { catalogDigest: seedCat.digest, effectiveGrantsHash: null, workingDirectory: ws.workingDirectory, workspaceRevision: ws.revision, checkoutRefs: [checkoutRef] },
                pinnedContextDigest: "b".repeat(64),
                allocationId: sbNow.allocationId,
                startId: bindWNow.agentStartId,
                leaseEpoch: bindWNow.agentLeaseEpoch,
                checkoutRefs: [checkoutRef],
                holderId: "crashed-w1",
            });

            failLookupTransient = true;
            modelRequests = 0;
            mgrB = new SessionManager(undefined, null, { modelProviders: modelReg, turnTimeoutMs: 30_000 }, path.join(home, "state-b"));
            mgrB.setFeatureFlagCache(policy.cache);
            mgrB.setFactStore(stubFacts());
            mgrB.setToolsSandboxRuntime({
                providers: providers.asReadOnlyView(),
                authority, journal, writerLeases,
                ownerId: "worker-7b",
                describeWorkspace: async () => ws,
                resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["write_file"], mcpServers: [], supportsScripts: false } }),
            });
            mgrB.setConfig(sidWrite, {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                tools: [{
                    name: "write_file",
                    description: "Write file",
                    parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } },
                    sandboxExecutionClass: "write",
                    handler: async () => { throw new Error("must not run on worker"); },
                }],
            });
            const sW = await mgrB.getOrCreate(sidWrite, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const turnB = await sW.runTurn("retry turn", { turnIndex: 0 });
            expect(turnB.type, "7(b): pending write + transient lookup error must return structured error, never throw").toBe("error");
            // The turn waits for the answer until its time limit, and the orchestration runs it again.
            expect(turnB.retryable, "7(b): must not say that a retry has no use").not.toBe(false);
            expect(turnB.message).toMatch(/taking too long/);
            expect(modelRequests, "7(b): model MUST NOT run while pending write outcome is undecided").toBe(0);
            const rowW = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bindW.lifetimeId, role: "agent", callId: "c-pending-write-7b" });
            expect(rowW, "the time limit ordered its end, and nobody waits any more").toMatchObject({ status: "cancelled", jobTreeState: "unknown" });

            // --- 7(c): Pending READ + lookup error -> row failed immediately and turn runs! ---
            const sidRead = crypto.randomUUID();
            await catalog.createSession(sidRead, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bindR = await catalog.requireSessionSandboxBinding(sidRead);
            await journal.recordPending({
                sandboxId: sb.sandboxId,
                lifetimeId: bindR.lifetimeId,
                role: "agent",
                callId: "c-pending-read-7c",
                sessionId: sidRead,
                turnId: "t1",
                sourceCallId: "sr1",
                toolName: "read_file",
                executionClass: "read",
                inputHash: "c".repeat(64),
                argumentsCanonical: JSON.stringify({ sourceRef, relativePath: "init.txt" }),
                pinnedContext: { catalogDigest: seedCat.digest, effectiveGrantsHash: null, workingDirectory: ws.workingDirectory, workspaceRevision: ws.revision, checkoutRefs: [] },
                pinnedContextDigest: "d".repeat(64),
                allocationId: sbNow.allocationId,
                startId: bindWNow.agentStartId,
                leaseEpoch: 1,
            });

            modelRequests = 0;
            mgrC = new SessionManager(undefined, null, { modelProviders: modelReg, turnTimeoutMs: 30_000 }, path.join(home, "state-c"));
            mgrC.setFeatureFlagCache(policy.cache);
            mgrC.setFactStore(stubFacts());
            mgrC.setToolsSandboxRuntime({
                providers: providers.asReadOnlyView(),
                authority, journal, writerLeases,
                ownerId: "worker-7c",
                describeWorkspace: async () => ws,
                resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["read_file"], mcpServers: [], supportsScripts: false } }),
            });
            mgrC.setConfig(sidRead, {
                model: `fixture:${MODEL}`,
                workingDirectory: workDir,
                tools: [{
                    name: "read_file",
                    description: "Read file",
                    parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } },
                    sandboxExecutionClass: "read",
                    handler: async () => { throw new Error("must not run on worker"); },
                }],
            });
            const sR = await mgrC.getOrCreate(sidRead, { model: `fixture:${MODEL}`, workingDirectory: workDir }, { turnIndex: 0 });
            const turnC = await sR.runTurn("read again", { turnIndex: 0 });
            expect(turnC.type, "7(c): pending read + lookup error must fail read at once and let turn run").toBe("completed");
            expect(turnC.content).toContain("TURN_COMPLETED_OK");
            expect(modelRequests).toBe(1);
            const rowR = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bindR.lifetimeId, role: "agent", callId: "c-pending-read-7c" });
            expect(rowR?.status, "7(c): pending read must be settled failed immediately").toBe("failed");
            expect(rowR?.jobTreeState).toBe("exited");
        } finally {
            await mgrB?.shutdown().catch(() => {});
            await mgrC?.shutdown().catch(() => {});
            await server?.close().catch(() => {});
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(home, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("H3 + Rule 6 (PG16): lookup ALLOCATION_LOST on cached channel starts the stop, and the turn goes on; STALE_EPOCH returns blocked STALE_EPOCH without running model", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9b-h3-"));
        const sourceRef = `src:j9bh3:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9bh3-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let lookupFault = null;
        const wrappedProvider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async lookup(ref, sig) {
                            if (lookupFault === "ALLOCATION_LOST") {
                                throw new ToolsSandboxProviderError({
                                    code: "ALLOCATION_LOST",
                                    retryable: false,
                                    message: "pod died while channel cached",
                                });
                            }
                            if (lookupFault === "STALE_EPOCH") {
                                throw new ToolsSandboxProviderError({
                                    code: "STALE_EPOCH",
                                    retryable: false,
                                    message: "superseded by another worker",
                                });
                            }
                            return h.sandbox.lookup(ref, sig);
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

        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-h3",
        });
        const bgTools = [{ name: "spawn_tree", parameters: { type: "object" } }];
        const bgCat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(bgTools),
            tools: bgTools,
        };

        try {
            const id = `j9bh3-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });

            // Invoke background write on disp -> disp holds a WARM CACHED channel!
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-h3-bg", turnId: "t0", sourceCallId: "s0",
                name: "spawn_tree", arguments: { mode: "leader_exit", jobTag: `h3-${id}`, durationMs: 4000 },
                executionClass: "write", catalog: bgCat, workspace: ws,
            });

            // 1. Rule 6: lookup throws STALE_EPOCH -> reconcileOutstandingCalls returns blocked STALE_EPOCH (does not throw!).
            lookupFault = "STALE_EPOCH";
            const reconStale = await disp.reconcileOutstandingCalls({
                sessionId: sid, role: "agent", catalog: bgCat, workspace: ws,
            });
            expect(reconStale.blocked, "Rule 6: STALE_EPOCH in reconcile must block so non-holder runs no tool").toBe(true);
            expect(reconStale.code).toBe("STALE_EPOCH");

            // 2. H3: lookup throws ALLOCATION_LOST through the CACHED channel -> reports the loss, and the turn goes on.
            lookupFault = "ALLOCATION_LOST";
            const reconLost = await disp.reconcileOutstandingCalls({
                sessionId: sid, role: "agent", catalog: bgCat, workspace: ws,
            });
            expect(reconLost).toEqual({ blocked: false, resolved: [], runningCalls: [] });
            expect((await catalog.getToolsSandbox(sb.sandboxId))?.computeState, "H3: the loss must be reported even via cached-channel lookup").toBe("stopping");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toMatchObject([{ leaseState: "job_running" }]);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("D9-m1 & D9-m3 (PG16): person's Stop on write during graceful drain (turn NOT cut) closes the row with the end of the turn; success-path settle accepts this worker's own newer epoch 3 -> 4", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9b-m13-"));
        const sourceRef = `src:j9bm13:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9bm13-${crypto.randomUUID().slice(0, 8)}`;
        const ws7 = makeWorkspace(sourceRef, checkoutRef);
        const ws8 = { ...ws7, revision: `wrev-8-${checkoutRef}` };

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let abortCtrl = null;
        let mode = null;
        let cMidResolve;
        const cMidStarted = new Promise((r) => { cMidResolve = r; });
        let allowCMidFinish;
        const cMidGate = new Promise((r) => { allowCMidFinish = r; });

        const wrappedProvider = {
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
                            if (mode === "person_stop_during_drain") {
                                mode = null;
                                abortCtrl?.abort(new EndCommands("Stopped."));
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "Sandbox request \"invoke\" aborted.",
                                });
                            }
                            if (call.callId === "c-d9m3-success") {
                                const res = await h.sandbox.invoke(call, sig);
                                cMidResolve();
                                await cMidGate;
                                return res;
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            if (ref.callId === "c-d9m1-stop") return { status: "notStarted" };
                            return h.sandbox.lookup(ref, sig);
                        },
                    },
                };
            },
        };

        const providers = new ToolsSandboxProviderRegistry();
        providers.register(wrappedProvider);
        const disp = new ToolsSandboxDispatcher({
            providers: providers.asReadOnlyView(),
            authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog),
            writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
            ownerId: "worker-d9m13",
        });
        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
            { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };

        try {
            const id = `j9bm13-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws7.workspaceRef, workspaceRevision: ws7.revision,
            });
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Warm allocation at epoch 1.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-warm-m13", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "ok\n" },
                executionClass: "write", catalog: cat, workspace: ws7,
            });

            // 1. D9-m1: a person presses Stop during a write. Whoever ends the turn closes the call.
            abortCtrl = new AbortController();
            mode = "person_stop_during_drain";
            await expect(disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d9m1-stop", turnId: "t1", sourceCallId: "s1",
                name: "write_file", arguments: { sourceRef, relativePath: "a.txt", content: "stopped\n" },
                executionClass: "write", catalog: cat, workspace: ws7, signal: abortCtrl.signal,
            })).rejects.toThrow();
            expect(await disp.endCalls({ sessionId: sid, which: (call) => call.turnId === "t1", catalog: cat, workspace: ws7, own: disp.channelOfTurn(abortCtrl.signal) })).toMatchObject({ left: [] });
            const stopRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-d9m1-stop" });
            expect(stopRow?.status, "D9-m1: person Stop during drain must settle cancelled, NEVER stay pending").toBe("cancelled");
            expect(stopRow?.jobTreeState).toBe("exited");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);

            // 2. D9-m3: Write runs at epoch 1 -> while result is returning, THIS SAME worker's epoch advances 1 -> 2 (ws rev bump) ->
            //    success path settle accepts own newer epoch and completes cleanly (no self-STALE_EPOCH)!
            const cPromise = disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d9m3-success", turnId: "t2", sourceCallId: "s2",
                name: "write_file", arguments: { sourceRef, relativePath: "d9m3.txt", content: "settled\n" },
                executionClass: "write", catalog: cat, workspace: ws7,
            });
            await cMidStarted;
            // Advance this worker's own epoch 1 -> 2 via workspace revision change.
            await disp.invoke({
                sessionId: sid, role: "agent", callId: "c-d9m3-bump", turnId: "t2", sourceCallId: "s3",
                name: "read_file", arguments: { sourceRef, relativePath: "d9m3.txt" },
                executionClass: "read", catalog: cat, workspace: ws8,
            });
            expect((await catalog.requireSessionSandboxBinding(sid)).agentLeaseEpoch).toBe(2);
            allowCMidFinish();
            const cOut = await cPromise;
            expect(cOut.exitCode, "D9-m3: success-path settle must accept this worker's own newer epoch").toBe(0);
            const cRow = await catalog.getManagedToolCall({ sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-d9m3-success" });
            expect(cRow?.status).toBe("completed");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).toEqual([]);
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });

    it("PD-B2 + SW-B1a + SW-B1b (PG16): stale W1 read/pre-start error yields STALE_EPOCH without overwriting W2's row; stop+cleanup mid-acquire (reason:'stopped') and stop between acquire & recordPendingAndReserve both re-acquire and succeed on a2", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-j9b-pdsw-"));
        const sourceRef = `src:j9bps:${crypto.randomUUID().slice(0, 6)}`;
        const checkoutRef = `chk-j9bps-${crypto.randomUUID().slice(0, 8)}`;
        const ws = makeWorkspace(sourceRef, checkoutRef);

        const baseProvider = new SupervisedProcessToolsSandboxProvider({
            workspaceDirs: { [sourceRef]: workDir },
            supportsBackground: true,
        });
        const [profile] = await baseProvider.listProfiles();

        let w1ReadStalledResolve;
        const w1ReadStalled = new Promise((r) => { w1ReadStalledResolve = r; });
        let w2TookOverResolve;
        const w2TookOver = new Promise((r) => { w2TookOverResolve = r; });

        let triggerStopBeforeComplete = false;
        let stopBeforeCompleteFn = null;

        const w1Provider = {
            id: baseProvider.id,
            listProfiles: () => baseProvider.listProfiles(),
            releaseSession: (req) => baseProvider.releaseSession(req), stop: (req) => baseProvider.stop(req), release: (req) => baseProvider.release(req),
            async acquire(req) {
                const h = await baseProvider.acquire(req);
                if (triggerStopBeforeComplete) {
                    triggerStopBeforeComplete = false;
                    // SW-B1a: stop + cleanup both finish BEFORE completeToolsSandboxAcquire runs!
                    await stopBeforeCompleteFn();
                }
                return {
                    ...h,
                    sandbox: {
                        ...h.sandbox,
                        async invoke(call, sig) {
                            if (call.callId === "c-pdb2-read") {
                                // Execute read on pod, then stall before rejecting so W2 takes over first!
                                await h.sandbox.invoke(call, sig);
                                w1ReadStalledResolve();
                                await w2TookOver;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "w1 socket timeout after read succeeded",
                                });
                            }
                            return h.sandbox.invoke(call, sig);
                        },
                    },
                };
            },
        };

        const regW1 = new ToolsSandboxProviderRegistry();
        regW1.register(w1Provider);
        const regW2 = new ToolsSandboxProviderRegistry();
        regW2.register(baseProvider);
        const authority = createCmsToolsSandboxAuthorityStore(catalog);
        const journal = createCmsManagedToolCallJournalStore(catalog);
        const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);
        const mgmt = new ToolsSandboxManagementService({ store: catalog, providers: regW2.asReadOnlyView() });
        const cleanup = new ToolsSandboxCleanupProcessor({
            catalog,
            getProvider: (pid) => (pid === baseProvider.id ? baseProvider : null),
            listLocalProviderIds: () => [baseProvider.id],
        });
        const PRINCIPAL = { subject: "user-job9b", provider: "aad", email: "user-job9b@example.invalid" };

        const dispW1 = new ToolsSandboxDispatcher({
            providers: regW1.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-pdb2-1",
            acquireStoppingMaxWaitMs: 3_000,
            acquireStoppingPollMs: 30,
        });
        const dispW2 = new ToolsSandboxDispatcher({
            providers: regW2.asReadOnlyView(),
            authority, journal, writerLeases,
            ownerId: "worker-pdb2-2",
            acquireStoppingMaxWaitMs: 3_000,
            acquireStoppingPollMs: 30,
        });
        const tools = [
            { name: "write_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" }, content: { type: "string" } } } },
            { name: "read_file", parameters: { type: "object", properties: { sourceRef: { type: "string" }, relativePath: { type: "string" } } } },
        ];
        const cat = {
            ref: buildToolsSandboxCatalogRef(profile.profileId, profile.revision, "agent"),
            digest: computeToolsSandboxCatalogDigest(tools),
            tools,
        };

        try {
            const id = `j9bps-${crypto.randomUUID().slice(0, 6)}`;
            const res = await catalog.reserveSharedToolsSandbox({
                requestKey: `idem-${id}`, owner: OWNER, name: `sb-${id}`, inputHash: `ih-${id}`,
                providerId: baseProvider.id, profileId: profile.profileId, profileRevision: profile.revision,
            });
            const sb = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId, workspaceRef: ws.workspaceRef, workspaceRevision: ws.revision,
            });
            const sid = crypto.randomUUID();
            await catalog.createSession(sid, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId } });
            const bind = await catalog.requireSessionSandboxBinding(sid);

            // Seed file & warm allocation 1.
            await dispW1.invoke({
                sessionId: sid, role: "agent", callId: "c-warm-ps", turnId: "t0", sourceCallId: "s0",
                name: "write_file", arguments: { sourceRef, relativePath: "p.txt", content: "v1\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });

            // 1. PD-B2: W1's read executes on pod then stalls before error-settlement; W2 takes over epoch 2;
            //    W1 wakes in catch(err) -> MUST yield STALE_EPOCH and NEVER overwrite c-pdb2-read to 'failed'!
            const w1ReadP = dispW1.invoke({
                sessionId: sid, role: "agent", callId: "c-pdb2-read", turnId: "t1", sourceCallId: "s1",
                name: "read_file", arguments: { sourceRef, relativePath: "p.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            await w1ReadStalled;
            // W2 takes over epoch 2 via another read (does not reconcile c-pdb2-read yet so it stays pending).
            await dispW2.invoke({
                sessionId: sid, role: "agent", callId: "c-w2-takeover", turnId: "t2", sourceCallId: "s2",
                name: "read_file", arguments: { sourceRef, relativePath: "p.txt" },
                executionClass: "read", catalog: cat, workspace: ws,
            });
            w2TookOverResolve();
            await expect(w1ReadP).rejects.toMatchObject({ code: "STALE_EPOCH" });
            const rowAfterStaleW1 = await catalog.getManagedToolCall({
                sandboxId: sb.sandboxId, lifetimeId: bind.lifetimeId, role: "agent", callId: "c-pdb2-read",
            });
            expect(rowAfterStaleW1?.status, "PD-B2: stale W1 must NOT overwrite c-pdb2-read to failed out from under live W2").toBe("pending");
            // Live W2 reconciles c-pdb2-read cleanly to completed!
            const w2Recon = await dispW2.reconcileOutstandingCalls({ sessionId: sid, role: "agent", catalog: cat, workspace: ws });
            expect(w2Recon.blocked).toBe(false);
            expect(w2Recon.resolved.some((r) => r.callId === "c-pdb2-read" && r.status === "completed")).toBe(true);

            // 2. SW-B1a: stop + cleanup BOTH finish between beginToolsSandboxAcquire and completeToolsSandboxAcquire ->
            //    completeToolsSandboxAcquire throws SANDBOX_BUSY(reason:'stopped'); _acquireChannel loops 0ms and mints a2!
            dispW1.drainChannel(sid, bind.lifetimeId, "agent");
            stopBeforeCompleteFn = async () => {
                const sbCur = await catalog.getToolsSandbox(sb.sandboxId);
                await mgmt.stopToolsSandboxCompute(PRINCIPAL, { sandboxId: sb.sandboxId, version: sbCur.version });
                await cleanup.drain();
            };
            triggerStopBeforeComplete = true;
            const swARes = await dispW1.invoke({
                sessionId: sid, role: "agent", callId: "c-swb1a", turnId: "t3", sourceCallId: "s3",
                name: "write_file", arguments: { sourceRef, relativePath: "p.txt", content: "v2-swb1a\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(swARes.exitCode, "SW-B1a: stop+cleanup before completeToolsSandboxAcquire must retry immediately and mint a2").toBe(0);
            expect(fs.readFileSync(path.join(workDir, "p.txt"), "utf8")).toBe("v2-swb1a\n");

            // 3. SW-B1b: stop commits AFTER _acquireChannel returns warm handle and BEFORE recordPendingAndReserve ->
            //    wrap journal.recordPendingAndReserve once to commit stop + schedule cleanup; invoke() must drain, wait, mint a3, and succeed!
            let firedSwB1b = false;
            const swbJournal = {
                ...journal,
                async recordPendingAndReserve(req) {
                    if (!firedSwB1b && req.callId === "c-swb1b") {
                        firedSwB1b = true;
                        const sbCur = await catalog.getToolsSandbox(sb.sandboxId);
                        await mgmt.stopToolsSandboxCompute(PRINCIPAL, { sandboxId: sb.sandboxId, version: sbCur.version });
                        setTimeout(() => { void cleanup.drain(); }, 80);
                    }
                    return journal.recordPendingAndReserve(req);
                },
            };
            const dispSwB = new ToolsSandboxDispatcher({
                providers: regW2.asReadOnlyView(),
                authority, journal: swbJournal, writerLeases,
                ownerId: "worker-swb1b",
                acquireStoppingMaxWaitMs: 3_000,
                acquireStoppingPollMs: 30,
            });
            const swBRes = await dispSwB.invoke({
                sessionId: sid, role: "agent", callId: "c-swb1b", turnId: "t4", sourceCallId: "s4",
                name: "write_file", arguments: { sourceRef, relativePath: "p.txt", content: "v3-swb1b\n" },
                executionClass: "write", catalog: cat, workspace: ws,
            });
            expect(firedSwB1b).toBe(true);
            expect(swBRes.exitCode, "SW-B1b: stop between acquire and recordPendingAndReserve must wait, mint new allocation, and succeed").toBe(0);
            expect(fs.readFileSync(path.join(workDir, "p.txt"), "utf8")).toBe("v3-swb1b\n");
        } finally {
            await baseProvider.releaseAllForTest?.().catch(() => {});
            fs.rmSync(workDir, { recursive: true, force: true });
            await catalog.close();
        }
    });
});
