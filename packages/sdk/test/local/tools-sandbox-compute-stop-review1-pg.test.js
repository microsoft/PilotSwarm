/**
 * Compute-Stop Review Round 1 RED -> GREEN Real PostgreSQL 16 test suite
 * (compute stop, judged at merge head `635aeccfb`):
 *   - CS-B1 (blocker): a pending READ call in flight at ALLOCATION_LOST fails, and the release of the pod proves its end;
 *     turn-start reconcile never starts compute for a call of an old pod (zero wake, zero STALE_EPOCH, stop unblocked).
 *   - CS-M1 + CS-M2 (major): after a loss the lock of a Shared member stays until the release of the pod. Then all members
 *     write again, and no turn is blocked.
 *   - CS-m1 (minor): two-connection check proving standalone releaseCheckoutWriterLeasesForCall,
 *     read completeManagedToolCall, and non-exited updateManagedToolCallJobTreeState do NOT
 *     lock tools_sandboxes after child rows (no reverse lock order / no 40P01 deadlock).
 *   - CS-m2 (minor): acquire in flight across a stop receives retryable SANDBOX_BUSY
 *     (reason: 'stopping'), not non-retryable SANDBOX_DETACHED.
 *   - CS-m3 (minor): requestToolsSandboxComputeStop rejects missing ownerId when !isAdmin.
 *   - CS-m4 (minor): recordManagedToolCallAndReserveWriters folds throttled touch into INSERT CTE.
 *   - CS-m5 (minor): sweepStoppableToolsSandboxes heals stuck 'stopping' with completed resource cleanup.
 *   - CS-m6 (minor): ToolsSandboxCleanupProcessor caches provider.listProfiles() across ticks within TTL.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import pg from "pg";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    canonicalizeJsonRfc8785,
    computeToolsSandboxCatalogDigest,
    validateToolsSandboxProfile,
} from "../../dist/index.js";
import { CALL_GAVE_NO_RESULT } from "../../dist/tools-sandbox-call-end.js";
import { computePinnedContextDigest, createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/tools-sandbox-journal.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 90_000;

const OWNER = { provider: "dev", subject: "alice", displayName: "Alice" };
const CATALOG_TOOLS = [
    { name: "view", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
];
const CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2"),
    digest: computeToolsSandboxCatalogDigest(CATALOG_TOOLS),
    tools: CATALOG_TOOLS,
};

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:cs:${checkoutRef}`,
        revision: `wrev-${checkoutRef}`,
        folders: [{
            name: "work",
            sourceRef: `src:${checkoutRef}`,
            checkoutRef,
            readOnly: false,
            required: true,
        }],
        workingDirectory: { folder: "work", relativePath: "" },
    };
}

function hashInput(val) {
    return crypto.createHash("sha256").update(canonicalizeJsonRfc8785(val ?? null), "utf8").digest("hex");
}

function makeProvider({ invokeHandler, lookupHandler, releaseHandler, listProfilesHandler } = {}) {
    let acquireCount = 0;
    let listProfilesCalls = 0;
    const prov = {
        id: "fake-cs-r1",
        get acquireCount() { return acquireCount; },
        get listProfilesCalls() { return listProfilesCalls; },
        async listProfiles() {
            listProfilesCalls += 1;
            if (listProfilesHandler) return listProfilesHandler();
            return [{
                profileId: "proc-runtime24",
                revision: "r1",
                label: "Fake CS R1",
                accessSummary: "isolated",
                modes: ["shared", "dedicated"],
                available: true,
                programs: ["bash", "view"],
                supportsBackground: true,
                idleTimeoutSeconds: 60,
            }];
        },
        async acquire(req) {
            acquireCount += 1;
            const startId = `start-cs-${acquireCount}`;
            return {
                kind: "managed",
                startId,
                workspaceRevision: req.workspace?.revision ?? null,
                catalogDigest: req.catalog.digest,
                sandbox: {
                    async invoke(call, sig) {
                        if (invokeHandler) return invokeHandler(call, req, sig);
                        return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                    },
                    async lookup(ref, sig) {
                        if (lookupHandler) return lookupHandler(ref, req, sig);
                        return { status: "completed", outcome: { callId: ref.callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" } };
                    },
                    async cancel() { return { accepted: true }; },
                    async readOutput() { return { data: "", eof: true }; },
                },
            };
        },
        async releaseSession() {}, async release() {},
        async stop(req) {
            if (releaseHandler) return releaseHandler(req);
        },
    };
    return prov;
}

async function seedDedicated(catalog, provId = "fake-cs-r1") {
    const sid = crypto.randomUUID();
    await catalog.createSession(sid, {
        model: "fixture-scripted:fixture-model",
        owner: OWNER,
        toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
        resolvedToolsSandboxProfile: { providerId: provId, profileId: "proc-runtime24", profileRevision: "r1" },
    });
    const binding = await catalog.requireSessionSandboxBinding(sid);
    return { sessionId: sid, lifetimeId: binding.lifetimeId, sandboxId: binding.sandboxId, binding };
}

async function seedShared(catalog, { memberCount = 2, checkoutRef = `chk-cs-${crypto.randomUUID().slice(0, 6)}` } = {}) {
    const ws = makeWorkspace(checkoutRef);
    const id = `cs-${crypto.randomUUID().slice(0, 8)}`;
    const reserved = await catalog.reserveSharedToolsSandbox({
        requestKey: `idem-${id}`,
        owner: OWNER,
        name: `sb-${id}`,
        inputHash: `ih-${id}`,
        providerId: "fake-cs-r1",
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    const sb = await catalog.completeSharedToolsSandboxRetention({
        sandboxId: reserved.sandbox.sandboxId,
        workspaceRef: ws.workspaceRef,
        workspaceRevision: ws.revision,
    });
    const sessions = [];
    for (let i = 0; i < memberCount; i++) {
        const sid = crypto.randomUUID();
        await catalog.createSession(sid, {
            model: "fixture-scripted:fixture-model",
            owner: OWNER,
            toolsSandbox: { kind: "shared", sandboxId: sb.sandboxId },
        });
        const binding = await catalog.requireSessionSandboxBinding(sid);
        sessions.push({ sessionId: sid, lifetimeId: binding.lifetimeId, binding });
    }
    return { sandbox: sb, workspace: ws, sessions, checkoutRef };
}

describe("Compute-Stop Review Round 1 (CS-B1, CS-M1, CS-M2, CS-m1..m6) — Real PostgreSQL 16", () => {
    it("CS-B1 (PG16): pending READ in flight at ALLOCATION_LOST fails, and its pod stops; turn-start reconcile never wakes compute or throws STALE_EPOCH, and stop succeeds after restart", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sessionId, lifetimeId, sandboxId } = await seedDedicated(catalog);
            let failFirstReadWithLoss = true;
            const prov = makeProvider({
                async invokeHandler(call) {
                    if (call.name === "view" && failFirstReadWithLoss) {
                        failFirstReadWithLoss = false;
                        throw new ToolsSandboxProviderError({
                            code: "ALLOCATION_LOST",
                            retryable: false,
                            message: "Pod evicted during read",
                        });
                    }
                    return { callId: call.callId, ref: call.ref, result: { content: "ok" }, exitCode: 0, jobTreeState: "exited" };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-cs-b1",
            });

            // 1. READ call in flight when allocation A1 is lost.
            await expect(disp.invoke({
                sessionId, role: "agent", callId: "c-read-lost", turnId: "t1", sourceCallId: "s1",
                name: "view", arguments: { path: "README.md" }, executionClass: "read", catalog: CATALOG,
            })).rejects.toMatchObject({ code: "ALLOCATION_LOST" });

            const afterLossCall = await catalog.getManagedToolCall({
                sandboxId, lifetimeId, role: "agent", callId: "c-read-lost",
            });
            expect(afterLossCall).toMatchObject({ status: "failed", outcome: { error: CALL_GAVE_NO_RESULT } });
            expect((await catalog.getToolsSandbox(sandboxId))?.computeState).toBe("stopping");

            // The release of the pod ends the stop, and proves the end of the read.
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === prov.id ? prov : null),
                listLocalProviderIds: () => [prov.id],
                workerId: "w-cs-b1-clean",
            });
            await proc.drain();

            expect(await catalog.getManagedToolCall({ sandboxId, lifetimeId, role: "agent", callId: "c-read-lost" })).toMatchObject({ status: "failed", jobTreeState: "exited" });
            expect((await catalog.getToolsSandbox(sandboxId))?.computeState).toBe("stopped");

            // 2. Also test defensive pre-acquire partition: seed a legacy stranded pending READ from A1
            //    while sandbox is 'stopped' — reconcileOutstandingCalls must mark it failed/exited
            //    with ZERO acquire calls and ZERO STALE_EPOCH!
            const oldAllocId = afterLossCall.originalAllocationId;
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                     tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                     pinned_context_digest, original_allocation_id, original_start_id,
                     original_lease_epoch, status, job_tree_state)
                 VALUES ($1,$2,'agent','c-read-stranded',$3,'t1','s2','view','read','{}',$4,'{}'::jsonb,$5,$6,'start-old',1,'pending','running')`,
                [sandboxId, lifetimeId, sessionId, hashInput({}), computePinnedContextDigest({ catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] }), oldAllocId],
            );

            const acquiresBeforeReconcile = prov.acquireCount;
            const rec = await disp.reconcileOutstandingCalls({
                sessionId, role: "agent", catalog: CATALOG,
            });
            expect(prov.acquireCount, "CS-B1: turn-start reconcile must NOT wake stopped compute for old-alloc pending read").toBe(acquiresBeforeReconcile);
            expect(rec.blocked).toBe(false);
            expect(rec.resolved.some((r) => r.callId === "c-read-stranded" && r.status === "failed")).toBe(true);

            // 3. Next turn acquires A2 and completes cleanly, and manual stop succeeds (no phantom pending read)!
            const res = await disp.invoke({
                sessionId, role: "agent", callId: "c-read-after-restart", turnId: "t2", sourceCallId: "s3",
                name: "view", arguments: { path: "README.md" }, executionClass: "read", catalog: CATALOG,
            });
            expect(res.exitCode).toBe(0);
            const sbRunning = await catalog.getToolsSandbox(sandboxId);
            expect(sbRunning.computeState).toBe("running");
            const stopRes = await catalog.requestToolsSandboxComputeStop({
                sandboxId,
                expectedVersion: sbRunning.version,
                ownerId: sbRunning.ownerId,
            });
            expect(stopRes.sandbox.computeState).toBe("stopping");
        } finally {
            await catalog.close();
        }
    });

    it("CS-M1 + CS-M2 (PG16): after A1 loss on a Shared checkout, B's lock stays until the release of the pod; then no turn is blocked, and A writes to that checkout without a click", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sandbox, workspace, sessions, checkoutRef } = await seedShared(catalog, { memberCount: 2 });
            const [sA, sB] = sessions;
            let loseOnCallB = true;
            const prov = makeProvider({
                async invokeHandler(call) {
                    if (call.callId === "c-write-B" && loseOnCallB) {
                        loseOnCallB = false;
                        throw new ToolsSandboxProviderError({
                            code: "ALLOCATION_LOST",
                            retryable: false,
                            message: "Pod vanished mid-write on checkout",
                        });
                    }
                    return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                },
            });
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(prov);
            const disp = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "w-cs-m12",
            });

            // A runs a quick write with checkoutRef=[], completing exited first, then starts a pending write with checkoutRef=[]
            // so A ALSO has an open write on A1 (while B holds the real checkout lease row on checkoutRef!).
            await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-init-A", turnId: "t0", sourceCallId: "s0",
                name: "bash", arguments: { command: "echo init" }, executionClass: "write", catalog: CATALOG,
            });
            const sbA1 = await catalog.getToolsSandbox(sandbox.sandboxId);
            const allocA1 = sbA1.allocationId;
            // Record a pending write for A (no checkout) on A1 right before B triggers ALLOCATION_LOST with real checkoutRef!
            const bindA = await catalog.requireSessionSandboxBinding(sA.sessionId);
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                callId: "c-write-A",
                sessionId: sA.sessionId,
                turnId: "t1",
                sourceCallId: "sA1",
                toolName: "bash",
                executionClass: "write",
                argumentsCanonical: canonicalizeJsonRfc8785({ command: "echo A" }),
                inputHash: hashInput({ command: "echo A" }),
                pinnedContext: { catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] },
                pinnedContextDigest: computePinnedContextDigest({ catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] }),
                allocationId: allocA1,
                startId: bindA.agentStartId,
                leaseEpoch: bindA.agentLeaseEpoch,
                checkoutRefs: [],
                holderId: "w-cs-m12",
            });

            // B invokes write ON REAL CHECKOUT -> reserves checkout_writer_leases(checkoutRef, B) -> ALLOCATION_LOST!
            await expect(disp.invoke({
                sessionId: sB.sessionId, role: "agent", callId: "c-write-B", turnId: "t1", sourceCallId: "sB1",
                name: "bash", arguments: { command: "git commit -m B" }, executionClass: "write", catalog: CATALOG, workspace,
            })).rejects.toMatchObject({ code: "ALLOCATION_LOST" });

            // Lost is not gone: the write of B closed as cut and keeps its lock, and the write of A stays open. No turn is blocked.
            const stateNow = async () => {
                const rowOf = async (session, callId) => {
                    const { status, jobTreeState } = await catalog.getManagedToolCall({ sandboxId: sandbox.sandboxId, lifetimeId: session.lifetimeId, role: "agent", callId });
                    return `${status}, ${jobTreeState}`;
                };
                return [(await catalog.getToolsSandbox(sandbox.sandboxId)).computeState, await rowOf(sA, "c-write-A"), await rowOf(sB, "c-write-B"),
                    ...(await catalog.listCheckoutWriterLeases({ checkoutRefs: [checkoutRef] })).map((lease) => `${lease.callId} ${lease.leaseState}`)];
            };
            expect(await stateNow()).toEqual(["stopping", "pending, running", "failed, unknown", "c-write-B job_running"]);
            const acquiresBefore = prov.acquireCount;
            expect(await disp.reconcileOutstandingCalls({ sessionId: sB.sessionId, role: "agent", turnId: "t2", catalog: CATALOG, workspace })).toMatchObject({ blocked: false, resolved: [], runningCalls: [{ callId: "c-write-B" }] });

            // Drain resource cleanup for A1!
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === prov.id ? prov : null),
                listLocalProviderIds: () => [prov.id],
                workerId: "w-cs-m12-clean",
            });
            await proc.drain();

            // The release is the proof: it closes the write of A, and frees the lock of B. Nobody confirms anything.
            expect(await stateNow()).toEqual(["stopped", "failed, exited", "failed, exited"]);
            for (const session of [sA, sB]) {
                expect(await disp.reconcileOutstandingCalls({ sessionId: session.sessionId, role: "agent", turnId: "t2", catalog: CATALOG, workspace })).toEqual({ blocked: false, resolved: [], runningCalls: [] });
            }
            expect(prov.acquireCount, "the start of a turn must NOT start compute").toBe(acquiresBefore);

            // A writes to the checkout of B in the new pod.
            expect((await disp.invoke({
                sessionId: sA.sessionId, role: "agent", callId: "c-A-after-loss", turnId: "t2", sourceCallId: "sA2",
                name: "bash", arguments: { command: "echo safe" }, executionClass: "write", catalog: CATALOG, workspace,
            })).exitCode).toBe(0);
        } finally {
            await catalog.close();
        }
    });

    it("CS-m1 (PG16, 2-connection lock-order check): standalone release, read completion, and non-exited job-state update NEVER block on tools_sandboxes FOR UPDATE (no reverse lock order / no 40P01)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const locker = new pg.Client({ connectionString: env.store });
        await locker.connect();
        try {
            const { sandbox, sessions, checkoutRef } = await seedShared(catalog, { memberCount: 1 });
            const [sA] = sessions;
            const acq = await catalog.beginToolsSandboxAcquire({
                sessionId: sA.sessionId, lifetimeId: sA.lifetimeId, role: "agent", ownerId: "w-m1",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                leaseEpoch: acq.member.leaseEpoch,
                allocationId: acq.binding.allocationId,
                startId: "start-m1",
                workspaceRevision: null,
            });

            // 1. Seed a control checkout lease, a pending read call, and a running write call.
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [checkoutRef],
                sandboxId: sandbox.sandboxId,
                sessionId: sA.sessionId,
                lifetimeId: sA.lifetimeId,
                role: "control",
                holderId: "p-m1|art:1",
                callId: "art:1",
                leaseEpoch: null,
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                callId: "c-read-m1",
                sessionId: sA.sessionId,
                turnId: "t1",
                sourceCallId: "s1",
                toolName: "view",
                executionClass: "read",
                argumentsCanonical: "{}",
                inputHash: hashInput({}),
                pinnedContext: { catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] },
                pinnedContextDigest: computePinnedContextDigest({ catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] }),
                allocationId: acq.binding.allocationId,
                startId: "start-m1",
                leaseEpoch: acq.member.leaseEpoch,
                checkoutRefs: [],
                holderId: "w-m1",
            });
            await catalog.recordManagedToolCallAndReserveWriters({
                sandboxId: sandbox.sandboxId,
                lifetimeId: sA.lifetimeId,
                role: "agent",
                callId: "c-job-m1",
                sessionId: sA.sessionId,
                turnId: "t1",
                sourceCallId: "s2",
                toolName: "bash",
                executionClass: "write",
                argumentsCanonical: "{}",
                inputHash: hashInput({}),
                pinnedContext: { catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] },
                pinnedContextDigest: computePinnedContextDigest({ catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] }),
                allocationId: acq.binding.allocationId,
                startId: "start-m1",
                leaseEpoch: acq.member.leaseEpoch,
                checkoutRefs: [],
                holderId: "w-m1",
            });

            // Connection 2 holds tools_sandboxes row FOR UPDATE!
            await locker.query("BEGIN");
            await locker.query(
                `SELECT sandbox_id FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                [sandbox.sandboxId],
            );

            // All 3 standalone paths on Connection 1 MUST finish within 800 ms (if any tried to touch tools_sandboxes after locking child rows, it would block behind locker!).
            const withTimeout = (p, label) => Promise.race([
                p,
                new Promise((_, reject) => setTimeout(() => reject(new Error(`CS-m1: ${label} blocked on tools_sandboxes FOR UPDATE (reverse lock order!)`)), 800)),
            ]);

            try {
                const released = await withTimeout(
                    catalog.releaseCheckoutWriterLeasesForCall({
                        checkoutRefs: [checkoutRef],
                        sandboxId: sandbox.sandboxId,
                        sessionId: sA.sessionId,
                        lifetimeId: sA.lifetimeId,
                        role: "control",
                        holderId: "p-m1|art:1",
                        callId: "art:1",
                        proof: "call_exited",
                    }),
                    "releaseCheckoutWriterLeasesForCall",
                );
                expect(released).toBe(1);

                const completedRead = await withTimeout(
                    catalog.completeManagedToolCall({
                        sandboxId: sandbox.sandboxId,
                        lifetimeId: sA.lifetimeId,
                        role: "agent",
                        callId: "c-read-m1",
                        status: "completed",
                        jobTreeState: "exited",
                        outcome: { ok: true },
                        executionClass: "read",
                        toldByCaller: true,
                    }),
                    "completeManagedToolCall(read)",
                );
                expect(completedRead.status).toBe("completed");

                const updatedJob = await withTimeout(
                    catalog.updateManagedToolCallJobTreeState(
                        { sandboxId: sandbox.sandboxId, lifetimeId: sA.lifetimeId, role: "agent", callId: "c-job-m1" },
                        "running",
                    ),
                    "updateManagedToolCallJobTreeState(non-exited)",
                );
                expect(updatedJob?.jobTreeState).toBe("running");
            } finally {
                await locker.query("ROLLBACK").catch(() => {});
            }
        } finally {
            await locker.end().catch(() => {});
            await catalog.close();
        }
    });

    it("CS-m2 + CS-m3 + CS-m5 + CS-m6 (PG16): acquire across stop returns retryable SANDBOX_BUSY; strict ownerId check; sweep heals stuck 'stopping' with completed cleanup; listProfiles cached within TTL", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const { sessionId, lifetimeId, sandboxId } = await seedDedicated(catalog);

            // Establish running allocation A1.
            const acq1 = await catalog.beginToolsSandboxAcquire({
                sessionId, lifetimeId, role: "agent", ownerId: "w-m2",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId, sessionId, lifetimeId, role: "agent",
                leaseEpoch: acq1.member.leaseEpoch,
                allocationId: acq1.binding.allocationId,
                startId: "start-1",
                workspaceRevision: null,
            });

            // CS-m3: Missing ownerId when !isAdmin MUST be refused with NOT_FOUND!
            const sbNow = await catalog.getToolsSandbox(sandboxId);
            await expect(catalog.requestToolsSandboxComputeStop({
                sandboxId,
                expectedVersion: sbNow.version,
                isAdmin: false,
            })).rejects.toMatchObject({ code: "NOT_FOUND" });

            // CS-m2: Second acquire begins (in flight), while stop transitions running -> stopping ->
            //        completeToolsSandboxAcquire MUST return retryable SANDBOX_BUSY (reason: 'stopping'), NOT SANDBOX_DETACHED!
            const acqInFlight = await catalog.beginToolsSandboxAcquire({
                sessionId, lifetimeId, role: "agent", ownerId: "w-m2-new",
            });
            const sbBeforeStop = await catalog.getToolsSandbox(sandboxId);
            await catalog.requestToolsSandboxComputeStop({
                sandboxId,
                expectedVersion: sbBeforeStop.version,
                ownerId: sbBeforeStop.ownerId,
            });
            await expect(catalog.completeToolsSandboxAcquire({
                sandboxId, sessionId, lifetimeId, role: "agent",
                leaseEpoch: acqInFlight.member.leaseEpoch,
                allocationId: acqInFlight.binding.allocationId,
                startId: "start-late",
                workspaceRevision: null,
            })).rejects.toMatchObject({
                code: "SANDBOX_BUSY",
                retryable: true,
                details: { reason: "stopping" },
            });

            // CS-m5: Simulate a legacy worker marking the resource cleanup row 'completed' without transitioning
            //        tools_sandboxes from 'stopping' -> 'stopped'; sweepStoppableToolsSandboxes MUST heal it!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandbox_cleanup
                    SET status = 'completed', completed_at = now()
                  WHERE sandbox_id = $1 AND scope = 'resource'`,
                [sandboxId],
            );
            expect((await catalog.getToolsSandbox(sandboxId))?.computeState).toBe("stopping");

            const prov = makeProvider();
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === prov.id ? prov : null),
                listLocalProviderIds: () => [prov.id],
                workerId: "w-m56",
            });
            await proc.sweepIdleSandboxes();
            const healed = await catalog.getToolsSandbox(sandboxId);
            expect(healed?.computeState, "CS-m5: sweep must heal stuck 'stopping' sandbox with completed resource cleanup").toBe("stopped");
            expect(healed?.allocationId).toBeNull();

            // CS-m6: Two additional sweepIdleSandboxes calls within TTL must reuse cached listProfiles() (total calls === 1)!
            await proc.sweepIdleSandboxes();
            await proc.sweepIdleSandboxes();
            expect(prov.listProfilesCalls, "CS-m6: provider.listProfiles() must be cached within TTL across cleanup ticks").toBe(1);
        } finally {
            await catalog.close();
        }
    });

    it("CS2-m1 + CS2-m2 + CS2-m3 + CS2-m4 (PG16 + in-memory): stopping rows never starve running stops; idleTimeoutSeconds>=60 & max(last_activity_at, max(call.updated_at)); the lock of a write stays when its pod is gone at the start of a turn, until the release", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // 1. CS2-m2 (validation): idleTimeoutSeconds < 60 MUST be rejected with INVALID_INPUT; >= 60 accepted.
            expect(() => validateToolsSandboxProfile({
                profileId: "prof-short",
                revision: "r1",
                label: "Too short",
                accessSummary: "isolated",
                modes: ["dedicated"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
                idleTimeoutSeconds: 59,
            })).toThrow(/60/);
            const valid60 = validateToolsSandboxProfile({
                profileId: "prof-60",
                revision: "r1",
                label: "Valid 60s",
                accessSummary: "isolated",
                modes: ["dedicated"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
                idleTimeoutSeconds: 60,
            });
            expect(valid60.idleTimeoutSeconds).toBe(60);

            // 2. CS2-m1: 2 stuck 'stopping' sandboxes (incomplete cleanup) MUST NOT starve a 'running' idle sandbox under limit=1!
            const sStuck1 = await seedDedicated(catalog);
            const sStuck2 = await seedDedicated(catalog);
            const sIdle = await seedDedicated(catalog);
            for (const s of [sStuck1, sStuck2, sIdle]) {
                const a = await catalog.beginToolsSandboxAcquire({
                    sessionId: s.sessionId, lifetimeId: s.lifetimeId, role: "agent", ownerId: "w-cs2",
                });
                await catalog.completeToolsSandboxAcquire({
                    sandboxId: s.sandboxId, sessionId: s.sessionId, lifetimeId: s.lifetimeId, role: "agent",
                    leaseEpoch: a.member.leaseEpoch, allocationId: a.binding.allocationId, startId: "st-1", workspaceRevision: null,
                });
            }
            for (const stuck of [sStuck1, sStuck2]) {
                const sb = await catalog.getToolsSandbox(stuck.sandboxId);
                await catalog.requestToolsSandboxComputeStop({ sandboxId: stuck.sandboxId, expectedVersion: sb.version, ownerId: sb.ownerId });
            }
            // Age all three so stuck rows sort OLDER than sIdle!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes
                    SET last_activity_at = now() - interval '300 seconds', updated_at = now() - interval '300 seconds'
                  WHERE sandbox_id = ANY($1::text[])`,
                [[sStuck1.sandboxId, sStuck2.sandboxId]],
            );
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandboxes
                    SET last_activity_at = now() - interval '120 seconds', updated_at = now() - interval '120 seconds'
                  WHERE sandbox_id = $1`,
                [sIdle.sandboxId],
            );

            // CS2-m2 (idleness against latest call updated_at): insert a recently completed READ call on sIdle (updated_at = now())!
            const idleBind = await catalog.requireSessionSandboxBinding(sIdle.sessionId);
            const idleSb = await catalog.getToolsSandbox(sIdle.sandboxId);
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id,
                     tool_name, execution_class, arguments_canonical, input_hash, pinned_context,
                     pinned_context_digest, original_allocation_id, original_start_id,
                     original_lease_epoch, status, job_tree_state, updated_at)
                 VALUES ($1,$2,'agent','c-long-read',$3,'t1','s1','view','read','{}',$4,'{}'::jsonb,$5,$6,'st-1',$7,'completed','exited',now())`,
                [
                    sIdle.sandboxId, sIdle.lifetimeId, sIdle.sessionId, hashInput({}),
                    computePinnedContextDigest({ catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: null, workspaceRevision: null, checkoutRefs: [] }),
                    idleSb.allocationId, idleBind.agentLeaseEpoch,
                ],
            );
            const sweepFreshRead = await catalog.sweepStoppableToolsSandboxes({
                providerIds: ["fake-cs-r1"],
                profileIdleTimeouts: [{ providerId: "fake-cs-r1", profileId: "proc-runtime24", idleTimeoutSeconds: 60 }],
                limit: 1,
            });
            expect(sweepFreshRead.stoppedSandboxIds, "CS2-m2: fresh call updated_at must prevent immediate idle stop after a long read").toEqual([]);

            // Now age the completed read call's updated_at past 60s -> sIdle MUST be stopped even with limit=1 and 2 older stuck 'stopping' rows!
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".managed_tool_calls SET updated_at = now() - interval '120 seconds' WHERE sandbox_id = $1`,
                [sIdle.sandboxId],
            );
            const sweepAfterAge = await catalog.sweepStoppableToolsSandboxes({
                providerIds: ["fake-cs-r1"],
                profileIdleTimeouts: [{ providerId: "fake-cs-r1", profileId: "proc-runtime24", idleTimeoutSeconds: 60 }],
                limit: 1,
            });
            expect(sweepAfterAge.stoppedSandboxIds, "CS2-m1: stuck 'stopping' rows must NOT starve idle 'running' stops under limit=1").toEqual([sIdle.sandboxId]);

            // 3. CS2-m4 (PG16): the proof "resource_released" frees a lock only after the release of its pod is confirmed.
            const { sandbox: shSb, sessions: shSessions, checkoutRef: shChk } = await seedShared(catalog, { memberCount: 1 });
            const [shA] = shSessions;
            const shAcq = await catalog.beginToolsSandboxAcquire({
                sessionId: shA.sessionId, lifetimeId: shA.lifetimeId, role: "agent", ownerId: "w-m4",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: shSb.sandboxId, sessionId: shA.sessionId, lifetimeId: shA.lifetimeId, role: "agent",
                leaseEpoch: shAcq.member.leaseEpoch, allocationId: shAcq.binding.allocationId, startId: "st-m4", workspaceRevision: null,
            });
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [shChk],
                sandboxId: shSb.sandboxId,
                sessionId: shA.sessionId,
                lifetimeId: shA.lifetimeId,
                role: "agent",
                holderId: "w-m4",
                callId: "c-m4",
                allocationId: shAcq.binding.allocationId,
                leaseEpoch: shAcq.member.leaseEpoch,
            });
            await catalog.reportToolsSandboxAllocationLost({
                sandboxId: shSb.sandboxId,
                allocationId: shAcq.binding.allocationId,
                errorCode: "ALLOCATION_LOST",
            });
            const adapter = catalog.asCheckoutWriterLeaseStore();
            const release = async () => await adapter.release({
                checkoutRefs: [shChk],
                holder: {
                    sandboxId: shSb.sandboxId,
                    sessionId: shA.sessionId,
                    lifetimeId: shA.lifetimeId,
                    role: "agent",
                    holderId: "w-m4",
                    callId: "c-m4",
                    allocationId: shAcq.binding.allocationId,
                    leaseEpoch: shAcq.member.leaseEpoch,
                },
                proof: "resource_released",
            });
            const freed = async () => await release().then(({ released }) => released, () => 0);
            expect(await freed()).toBe(0);
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: [shChk] })).toHaveLength(1);
            await catalog.pool.query(
                `UPDATE "${env.cmsSchema}".tools_sandbox_cleanup SET status = 'completed', completed_at = now()
                  WHERE sandbox_id = $1 AND allocation_id = $2 AND scope = 'resource'`,
                [shSb.sandboxId, shAcq.binding.allocationId],
            );
            expect(await freed()).toBe(1);

            // 4. CS2-m3: In reconcileOutstandingCalls, if allocation disappears between getToolsSandbox and _acquireChannel
            //    (throwing noAllocation: true), a pending write closes as cut and keeps its lock: this is no proof of its end.
            const { authority: authM3, journal: jM3, writerLeases: lM3 } = createInMemoryToolsSandboxStores();
            const wsM3 = makeWorkspace("chk-m3");
            authM3.registerSharedSandbox({
                sandboxId: "sb-m3", ownerId: "dev:alice", providerId: "fake-cs-r1",
                profileId: "proc-runtime24", profileRevision: "r1",
                workspaceRef: wsM3.workspaceRef, workspaceRevision: wsM3.revision,
            });
            authM3.bindSession({ sessionId: "s-m3", lifetimeId: "l-m3", kind: "shared", sandboxId: "sb-m3" });
            const provM3 = makeProvider();
            const regM3 = new ToolsSandboxProviderRegistry();
            regM3.register(provM3);
            const dispM3 = new ToolsSandboxDispatcher({
                providers: regM3.asReadOnlyView(),
                authority: authM3,
                journal: jM3,
                writerLeases: lM3,
                ownerId: "w-m3",
            });
            // Acquire A1, record pending write on chk-m3, then simulate allocation disappearing right when beginToolsSandboxAcquire(reconcile) runs!
            const initAcqM3 = await authM3.beginToolsSandboxAcquire({ sessionId: "s-m3", lifetimeId: "l-m3", role: "agent", ownerId: "w-m3" });
            await authM3.completeToolsSandboxAcquire({
                sandboxId: "sb-m3", sessionId: "s-m3", lifetimeId: "l-m3", role: "agent",
                leaseEpoch: initAcqM3.member.leaseEpoch, allocationId: initAcqM3.binding.allocationId, startId: "st-m3", workspaceRevision: wsM3.revision,
            });
            await jM3.recordPendingAndReserve({
                sandboxId: "sb-m3", lifetimeId: "l-m3", role: "agent", callId: "c-race-write",
                sessionId: "s-m3", turnId: "t1", sourceCallId: "s1", toolName: "bash", executionClass: "write",
                inputHash: hashInput({ command: "echo hi" }), argumentsCanonical: "{\"command\":\"echo hi\"}",
                pinnedContext: { catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: wsM3.workingDirectory, workspaceRevision: wsM3.revision, checkoutRefs: ["chk-m3"] },
                pinnedContextDigest: computePinnedContextDigest({ catalogDigest: CATALOG.digest, effectiveGrantsHash: null, workingDirectory: wsM3.workingDirectory, workspaceRevision: wsM3.revision, checkoutRefs: ["chk-m3"] }),
                allocationId: initAcqM3.binding.allocationId, startId: "st-m3", leaseEpoch: initAcqM3.member.leaseEpoch,
                checkoutRefs: ["chk-m3"], holderId: "w-m3",
            });
            const origBegin = authM3.beginToolsSandboxAcquire.bind(authM3);
            authM3.beginToolsSandboxAcquire = async (inp) => {
                if (inp.intent === "reconcile") {
                    const sbCur = await authM3.getToolsSandbox("sb-m3");
                    authM3._sandboxes.set("sb-m3", { ...sbCur, computeState: "stopped", allocationId: null });
                }
                return origBegin(inp);
            };
            const recM3 = await dispM3.reconcileOutstandingCalls({
                sessionId: "s-m3", role: "agent", catalog: CATALOG, workspace: wsM3,
            });
            expect(recM3).toMatchObject({ blocked: false, resolved: [{ callId: "c-race-write", status: "failed", wasCut: true }], runningCalls: [{ callId: "c-race-write" }] });
            expect(await jM3.getCall({ sandboxId: "sb-m3", lifetimeId: "l-m3", role: "agent", callId: "c-race-write" })).toMatchObject({ status: "failed", jobTreeState: "unknown" });
            expect((await lM3.list(["chk-m3"]))[0]?.state).toBe("job_running");
        } finally {
            await catalog.close();
        }
    });
});
