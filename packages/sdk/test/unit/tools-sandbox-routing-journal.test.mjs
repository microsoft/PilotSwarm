/**
 * Unit 4 RED/GREEN tests: Managed call journal, independent member channels,
 * exit code 7, bounded output + OUTPUT_EXPIRED, late cancellation, CALL_CONFLICT,
 * crash after append recovery, one-retry-only on proven notStarted, no second
 * sending of a write without a result, and writer reservations over Unit 1's supervised-process fixture.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxInputHash,
    deriveInjectiveAgentCallId,
    ToolsSandboxDispatcher,
} from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { CALL_DID_NOT_START, CALL_GAVE_NO_RESULT, CALL_MAY_STILL_RUN } from "../../dist/tools-sandbox-call-end.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const linuxOnly = process.platform !== "linux" && "the process fixture tracks jobs by POSIX process group";

const CATALOG = { ref: "fixture:1", digest: "a".repeat(64) };
const WORKSPACE = {
    workspaceRef: "wsref:box-42",
    revision: "wrev-1",
    folders: [
        { name: "work", sourceRef: "src:cart", checkoutRef: "chk:cart-9", readOnly: false, required: true },
        { name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: false },
    ],
    workingDirectory: { folder: "work", relativePath: "" },
};

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === "EPERM";
    }
}

async function waitForFile(filePath, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) {
            const text = fs.readFileSync(filePath, "utf8").trim();
            if (text.length > 0) return text;
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for ${filePath}`);
}

describe("Unit 4: Managed call journal, execution, cancellation, and recovery", () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn().catch(() => {});
        }
    });

    function createHarness(opts = {}) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-u4-journal-"));
        const cartDir = path.join(tmpDir, "cart");
        const homeDir = path.join(tmpDir, "home");
        fs.mkdirSync(cartDir, { recursive: true });
        fs.mkdirSync(homeDir, { recursive: true });
        cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const provider = new SupervisedProcessToolsSandboxProvider({
            inlineMaxBytes: opts.inlineMaxBytes ?? 64,
            maxConcurrentPerChannel: opts.maxConcurrentPerChannel ?? 4,
            workspaceDirs: { "src:cart": cartDir, "src:home": homeDir },
        });
        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);

        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

        cleanups.push(async () => {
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
        });

        authority.registerSharedSandbox({
            sandboxId: "box-42",
            ownerId: "entra:ana",
            providerId: provider.id,
            profileId: "proc-runtime24",
            profileRevision: "r1",
            workspaceRef: WORKSPACE.workspaceRef,
            workspaceRevision: WORKSPACE.revision,
        });
        authority.bindSession({
            sessionId: "sess-fix",
            lifetimeId: "life-fix-1",
            kind: "shared",
            sandboxId: "box-42",
        });
        authority.bindSession({
            sessionId: "sess-review",
            lifetimeId: "life-review-1",
            kind: "shared",
            sandboxId: "box-42",
        });

        const dispatcher = new ToolsSandboxDispatcher({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "worker-1",
        });

        return { tmpDir, cartDir, homeDir, provider, registry, authority, journal, writerLeases, dispatcher };
    }

    it("isolates independent member calls both numbered 17, preserves exitCode 7, and enforces bounded output + OUTPUT_EXPIRED", async () => {
        const { dispatcher, journal } = createHarness({ inlineMaxBytes: 32 });

        // Both members invoke logical callId "call-17" concurrently on the same shared sandbox.
        const [resFix, resReview] = await Promise.all([
            dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-17",
                turnId: "turn-1",
                sourceCallId: "17",
                name: "echo",
                arguments: { who: "fix", n: 17 },
                executionClass: "read",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            dispatcher.invoke({
                sessionId: "sess-review",
                role: "agent",
                callId: "call-17",
                turnId: "turn-1",
                sourceCallId: "17",
                name: "echo",
                arguments: { who: "review", n: 17 },
                executionClass: "read",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
        ]);

        assert.deepEqual(resFix.result, { who: "fix", n: 17 });
        assert.deepEqual(resReview.result, { who: "review", n: 17 });

        // Both journal entries exist independently under (sandboxId, lifetimeId, role, callId).
        const recFix = await journal.getCall({ sandboxId: "box-42", lifetimeId: "life-fix-1", role: "agent", callId: "call-17" });
        const recRev = await journal.getCall({ sandboxId: "box-42", lifetimeId: "life-review-1", role: "agent", callId: "call-17" });
        assert.equal(recFix?.status, "completed");
        assert.equal(recRev?.status, "completed");
        assert.notEqual(recFix?.inputHash, recRev?.inputHash);

        // Exit code 7 is preserved inside ToolsSandboxManagedResult.
        const exit7 = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-exit-7",
            turnId: "turn-1",
            sourceCallId: "18",
            name: "exit_code",
            arguments: { code: 7 },
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(exit7.exitCode, 7);
        assert.equal(exit7.jobTreeState, "exited");

        // Bounded output preview + readOutput paging + OUTPUT_EXPIRED on foreign/missing handle.
        const large = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-large",
            turnId: "turn-1",
            sourceCallId: "19",
            name: "large_output",
            arguments: { bytes: 100, fill: "Z" },
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(large.result.preview.length, 32);
        assert.ok(large.outputHandle);
        const chunk = await dispatcher.readOutput({
            sessionId: "sess-fix",
            role: "agent",
            handle: large.outputHandle,
            offset: 32,
            limit: 68,
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(Buffer.from(chunk).toString("utf8"), "Z".repeat(68));

        // Cross-member read of Fix's handle must fail with OUTPUT_EXPIRED.
        await assert.rejects(
            () => dispatcher.readOutput({
                sessionId: "sess-review",
                role: "agent",
                handle: large.outputHandle,
                offset: 0,
                limit: 32,
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "OUTPUT_EXPIRED",
        );

        // Unknown/expired handle fails with OUTPUT_EXPIRED.
        await assert.rejects(
            () => dispatcher.readOutput({
                sessionId: "sess-fix",
                role: "agent",
                handle: "out-expired-does-not-exist",
                offset: 0,
                limit: 32,
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "OUTPUT_EXPIRED",
        );
    });

    it("rejects changed input on the same logical callId with CALL_CONFLICT and joins identical input", async () => {
        const { dispatcher } = createHarness();

        const first = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-17",
            turnId: "turn-1",
            sourceCallId: "17",
            name: "append_counter",
            arguments: { tag: "first" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(first.result.count, 1);

        // Replaying exact same callId + arguments returns stored outcome without re-running append.
        const replay = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-17",
            turnId: "turn-1",
            sourceCallId: "17",
            name: "append_counter",
            arguments: { tag: "first" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(replay.result.count, 1);

        // Changing arguments on call-17 throws CALL_CONFLICT before execution.
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-17",
                turnId: "turn-1",
                sourceCallId: "17",
                name: "append_counter",
                arguments: { tag: "changed" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "CALL_CONFLICT",
        );
    });

    it("recovers after a worker crash following a successful append without repeating the append", async () => {
        const { provider, registry, authority, journal, writerLeases } = createHarness();

        // Worker 1 intercepts invoke reply to simulate a crash right after executor appended (superseded by Worker 2).
        let crashOnFirstReply = true;
        let w1Crashed = false;
        const crashingProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                if (w1Crashed && req.intent === "reconcile") {
                    w1Crashed = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "worker-1 died; worker-2 owns channel",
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
                            if (crashOnFirstReply) {
                                crashOnFirstReply = false;
                                w1Crashed = true;
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "simulated worker crash after append before journal commit",
                                });
                            }
                            return res;
                        },
                    },
                };
            },
        };
        const reg1 = new ToolsSandboxProviderRegistry();
        reg1.register(crashingProvider);
        const worker1 = new ToolsSandboxDispatcher({
            providers: reg1,
            authority,
            journal,
            writerLeases,
            ownerId: "worker-1",
        });

        // Worker 1 records pending call + holds checkout lease, sends invoke, crashes losing reply.
        await assert.rejects(
            () => worker1.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-append-17",
                turnId: "turn-1",
                sourceCallId: "17",
                name: "append_counter",
                arguments: { tag: "once" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "STALE_EPOCH",
        );

        // Journal still shows pending and checkout lease is still held!
        const beforeRecovery = await journal.getCall({ sandboxId: "box-42", lifetimeId: "life-fix-1", role: "agent", callId: "call-append-17" });
        assert.equal(beforeRecovery?.status, "pending");
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 1);

        // Replacement Worker 2 reconciles outstanding calls BEFORE resuming inference.
        const worker2 = new ToolsSandboxDispatcher({
            providers: registry,
            authority,
            journal,
            writerLeases,
            ownerId: "worker-2",
        });
        const recovery = await worker2.reconcileOutstandingCalls({
            sessionId: "sess-fix",
            role: "agent",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(recovery.blocked, false);
        assert.equal(recovery.resolved.length, 1);
        assert.equal(recovery.resolved[0].callId, "call-append-17");
        assert.equal(recovery.resolved[0].outcome.result.count, 1, "append ran exactly once");

        // Outcome persisted and writer lease released after confirmed exited job tree.
        const afterRecovery = await journal.getCall({ sandboxId: "box-42", lifetimeId: "life-fix-1", role: "agent", callId: "call-append-17" });
        assert.equal(afterRecovery?.status, "completed");
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);
    });

    it("closes a call that never started as failed, frees its checkout, and never sends it again", async () => {
        const { provider, authority, journal, writerLeases } = createHarness();

        let dropInvokeCount = 1;
        let staleOnReconcile = false;
        const flakyProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                if (staleOnReconcile && req.intent === "reconcile") {
                    staleOnReconcile = false;
                    throw new ToolsSandboxProviderError({
                        code: "STALE_EPOCH",
                        retryable: false,
                        message: "superseded before same-turn reconcile",
                    });
                }
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (dropInvokeCount > 0) {
                                dropInvokeCount -= 1;
                                staleOnReconcile = true;
                                // Dropped BEFORE reaching executor -> lookup returns proven notStarted!
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "dropped before arrival",
                                });
                            }
                            return inner.invoke(call, sig);
                        },
                    },
                };
            },
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(flakyProvider);

        const worker1 = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "w1" });
        await assert.rejects(
            () => worker1.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-retry-once",
                turnId: "turn-2",
                sourceCallId: "20",
                name: "append_counter",
                arguments: { tag: "retryable" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err.code === "STALE_EPOCH",
        );

        const worker2 = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "w2" });
        const reconcile = () => worker2.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", catalog: CATALOG, workspace: WORKSPACE });
        const rec = await reconcile();
        assert.equal(rec.blocked, false);
        assert.deepEqual(rec.resolved.map(({ callId, status, didNotStart }) => [callId, status, didNotStart]), [["call-retry-once", "failed", true]]);
        const key = { sandboxId: "box-42", lifetimeId: "life-fix-1", role: "agent", callId: "call-retry-once" };
        const row = await journal.getCall(key);
        assert.deepEqual([row.status, row.jobTreeState, row.outcome], ["failed", "exited", { end: "neverStarted", error: CALL_DID_NOT_START }]);
        assert.deepEqual(await writerLeases.list({ sandboxId: "box-42", lifetimeId: "life-fix-1" }), []);
        assert.deepEqual((await reconcile()).resolved, []);

        // The agent gives the order again, as a new call: it runs, and it is the first one that does.
        const again = await worker2.invoke({ sessionId: "sess-fix", role: "agent", callId: "call-again", turnId: "turn-2", sourceCallId: "21", name: "append_counter",
            arguments: { tag: "retryable" }, executionClass: "write", catalog: CATALOG, workspace: WORKSPACE });
        assert.equal(again.result.count, 1);
    });

    it("never repeats a write without a result: CALL_OUTCOME_UNKNOWN, the agent goes on writing, and the others wait until its end is proven", async () => {
        const { provider, authority, journal, writerLeases } = createHarness();

        let loseAnswer = true;
        let tree = "unknown";
        const losingProvider = {
            id: provider.id,
            listProfiles: () => provider.listProfiles(),
            releaseSession: (req) => provider.releaseSession(req), stop: (req) => provider.stop(req), release: (req) => provider.release(req),
            async acquire(req) {
                const acq = await provider.acquire(req);
                const inner = acq.sandbox;
                return {
                    ...acq,
                    sandbox: {
                        ...inner,
                        async invoke(call, sig) {
                            if (loseAnswer && call.name === "append_counter") {
                                loseAnswer = false;
                                // Actually execute append, then lose reply AND later lookup returns unknown.
                                await inner.invoke(call, sig);
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "connection lost during write",
                                });
                            }
                            return inner.invoke(call, sig);
                        },
                        async lookup(ref, sig) {
                            if (ref.callId === "call-cut-write") {
                                return { status: "unknown", jobTreeState: tree };
                            }
                            return inner.lookup(ref, sig);
                        },
                    },
                };
            },
        };
        const reg = new ToolsSandboxProviderRegistry();
        reg.register(losingProvider);
        const dispatcher = new ToolsSandboxDispatcher({ providers: reg, authority, journal, writerLeases, ownerId: "w1" });
        const append = (sessionId, callId, turnId) => dispatcher.invoke({
            sessionId,
            role: "agent",
            callId,
            turnId,
            sourceCallId: `src-${callId}`,
            name: "append_counter",
            arguments: { tag: callId },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });

        await assert.rejects(append("sess-fix", "call-cut-write", "turn-3"),
            (err) => err instanceof ToolsSandboxError && err.code === "CALL_OUTCOME_UNKNOWN" && err.retryable === false && err.message === CALL_MAY_STILL_RUN);
        const [cut] = await journal.listAll();
        assert.deepEqual([cut.status, cut.jobTreeState, cut.outcome], ["failed", "unknown", { end: "noResult", error: CALL_MAY_STILL_RUN }]);

        // The next turn starts. Nothing holds it back, and it hears that the write may still run.
        const startTurn = async (turnId) => {
            const { blocked, resolved, runningCalls } = await dispatcher.reconcileOutstandingCalls({ sessionId: "sess-fix", role: "agent", turnId, catalog: CATALOG, workspace: WORKSPACE });
            return [blocked, resolved, runningCalls.map((call) => call.callId)];
        };
        assert.deepEqual(await startTurn("turn-4"), [false, [], ["call-cut-write"]]);

        // The checkout stays locked for the others. The agent itself goes on.
        await assert.rejects(append("sess-review", "call-review-early", "turn-1"), (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY");
        const nextWrite = await append("sess-fix", "call-after-cut", "turn-4");
        assert.equal(nextWrite.result.count, 2, "the write without a result was never repeated");
        assert.deepEqual((await writerLeases.list(["chk:cart-9"])).map((lease) => lease.state), ["job_running"]);

        // The sandbox says that its processes have ended. The lock ends, and the words of the row stay.
        tree = "exited";
        assert.deepEqual(await startTurn("turn-5"), [false, [], []]);
        const ended = await journal.getCall(cut);
        assert.deepEqual([ended.status, ended.jobTreeState, ended.outcome], ["failed", "exited", { end: "noResult", error: CALL_MAY_STILL_RUN }]);
        assert.equal((await append("sess-review", "call-review-late", "turn-2")).result.count, 3);
    });

    it("handles late cancellation without touching another member and keeps writer lease until confirmed exit", { skip: linuxOnly }, async () => {
        const { provider, dispatcher, writerLeases } = createHarness();
        const jobTag = "job-leader-exit-40";

        // Group leader spawns a same-group descendant and exits -> returns jobTreeState: "running"
        // with the surviving descendant still alive!
        const running = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-leader-exit",
            turnId: "turn-6",
            sourceCallId: "40",
            name: "spawn_tree",
            arguments: { mode: "leader_exit", jobTag },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(running.jobTreeState, "running");
        assert.equal(await provider.observeJobTreeAlive(jobTag), true);

        // Checkout lease stays held in job_running -> Review's write gets WORKSPACE_BUSY, Review's read succeeds!
        const leases = await writerLeases.list(["chk:cart-9"]);
        assert.equal(leases.length, 1);
        assert.equal(leases[0].state, "job_running");

        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-review",
                role: "agent",
                callId: "call-review-write",
                turnId: "turn-1",
                sourceCallId: "41",
                name: "append_counter",
                arguments: { tag: "blocked-by-job-running" },
                executionClass: "write",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "WORKSPACE_BUSY",
        );

        const reviewRead = await dispatcher.invoke({
            sessionId: "sess-review",
            role: "agent",
            callId: "call-review-read",
            turnId: "turn-1",
            sourceCallId: "42",
            name: "echo",
            arguments: { ok: true },
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.deepEqual(reviewRead.result, { ok: true });

        // Late cancel on Fix's job stops the surviving descendant and releases Fix's reservation after confirmed exit.
        const cancelled = await dispatcher.cancelCall({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-leader-exit",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(cancelled.jobTreeState, "exited");
        assert.equal(await provider.observeJobTreeAlive(jobTag), false);
        assert.equal((await writerLeases.list(["chk:cart-9"])).length, 0);

        // Review's channel still works and can now write!
        const reviewWriteAfter = await dispatcher.invoke({
            sessionId: "sess-review",
            role: "agent",
            callId: "call-review-write-2",
            turnId: "turn-2",
            sourceCallId: "43",
            name: "append_counter",
            arguments: { tag: "now-allowed" },
            executionClass: "write",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.equal(reviewWriteAfter.result.count, 1);
    });

    it("pins 02-provider.md clarifications: a barred call stays CALL_CONFLICT (a new callId runs), foreign-ref STALE_EPOCH without marking shared allocation lost, closed allocation ALLOCATION_LOST, and absent tool CATALOG_MISMATCH", async () => {
        const { provider, registry, authority, journal, writerLeases, dispatcher } = createHarness();

        // Warm up both Fix and Review channels on shared box-42.
        const warmFix = await dispatcher.invoke({
            sessionId: "sess-fix",
            role: "agent",
            callId: "call-warm-fix",
            turnId: "t0",
            sourceCallId: "0",
            name: "echo",
            arguments: { warm: "fix" },
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.deepEqual(warmFix.result, { warm: "fix" });

        // 1. Tool absent from pinned catalog returns CATALOG_MISMATCH (retryable: false).
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-absent-tool",
                turnId: "t0",
                sourceCallId: "1",
                name: "tool_not_in_pinned_catalog",
                arguments: {},
                executionClass: "read",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err.code === "CATALOG_MISMATCH"
                && err.retryable === false,
        );

        // 2. A late call that a notStarted lookup barred returns CALL_CONFLICT. The same order with a new callId runs.
        const sbBefore = await authority.getToolsSandbox("box-42");
        const fixRow = await authority.requireSessionSandboxBinding("sess-fix");
        const directHandle = await registry.acquire({
            binding: {
                sandboxId: sbBefore.sandboxId,
                allocationId: sbBefore.allocationId,
                providerId: sbBefore.providerId,
                profileId: sbBefore.profileId,
                profileRevision: sbBefore.profileRevision,
                ownerId: sbBefore.ownerId,
                lifetime: sbBefore.lifetime,
            },
            member: {
                sessionId: "sess-fix",
                lifetimeId: fixRow.lifetimeId,
                role: "agent",
                leaseEpoch: fixRow.agentLeaseEpoch,
            },
            workspace: WORKSPACE,
            catalog: CATALOG,
            signal: new AbortController().signal,
        });
        const barredRef1 = {
            callId: "call-barred-17",
            turnId: "t1",
            sourceCallId: "17",
            inputHash: computeToolsSandboxInputHash("append_counter", { tag: "barred-retry" }),
            member: {
                sessionId: "sess-fix",
                lifetimeId: fixRow.lifetimeId,
                role: "agent",
                leaseEpoch: fixRow.agentLeaseEpoch,
            },
            allocationId: sbBefore.allocationId,
            startId: directHandle.startId,
        };
        const lookupNotStarted = await directHandle.sandbox.lookup(barredRef1, new AbortController().signal);
        assert.equal(lookupNotStarted.status, "notStarted");

        // The call arrives after notStarted -> CALL_CONFLICT!
        await assert.rejects(
            () => directHandle.sandbox.invoke({
                callId: barredRef1.callId,
                name: "append_counter",
                arguments: { tag: "barred-retry" },
                ref: barredRef1,
                executionClass: "write",
            }, new AbortController().signal),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "CALL_CONFLICT",
        );

        // The same order again, as a new call.
        const newRef = { ...barredRef1, callId: "call-again-17" };
        const newRes = await directHandle.sandbox.invoke({
            callId: newRef.callId,
            name: "append_counter",
            arguments: { tag: "barred-retry" },
            ref: newRef,
            executionClass: "write",
        }, new AbortController().signal);
        assert.equal(newRes.result.count, 1);

        // 3. Foreign ref (other session, lifetime, role, or allocation) returns STALE_EPOCH
        //    and MUST NOT mark the shared allocation lost!
        const echoHash = computeToolsSandboxInputHash("echo", {});
        const foreignVariants = [
            { ...barredRef1, callId: "call-f1", inputHash: echoHash, member: { ...barredRef1.member, sessionId: "sess-review" } },
            { ...barredRef1, callId: "call-f2", inputHash: echoHash, member: { ...barredRef1.member, lifetimeId: "life-review-1" } },
            { ...barredRef1, callId: "call-f3", inputHash: echoHash, member: { ...barredRef1.member, role: "control" } },
            { ...barredRef1, callId: "call-f4", inputHash: echoHash, allocationId: "alloc-foreign-999" },
        ];
        for (const foreignRef of foreignVariants) {
            await assert.rejects(
                () => directHandle.sandbox.invoke({
                    callId: foreignRef.callId,
                    name: "echo",
                    arguments: {},
                    ref: foreignRef,
                    executionClass: "read",
                }, new AbortController().signal),
                (err) => err instanceof ToolsSandboxProviderError && err.code === "STALE_EPOCH",
            );
        }
        // Shared allocation must remain running and Review's channel must still succeed!
        assert.equal((await authority.getToolsSandbox("box-42"))?.computeState, "running");
        const reviewStillOk = await dispatcher.invoke({
            sessionId: "sess-review",
            role: "agent",
            callId: "call-review-after-foreign",
            turnId: "t1",
            sourceCallId: "99",
            name: "echo",
            arguments: { alive: true },
            executionClass: "read",
            catalog: CATALOG,
            workspace: WORKSPACE,
        });
        assert.deepEqual(reviewStillOk.result, { alive: true });

        // 4. Permanently closed allocation ID returns ALLOCATION_LOST (retryable: false), and the stop of the sandbox starts.
        await provider.stop({
            binding: {
                sandboxId: sbBefore.sandboxId,
                allocationId: sbBefore.allocationId,
                providerId: sbBefore.providerId,
                profileId: sbBefore.profileId,
                profileRevision: sbBefore.profileRevision,
                ownerId: sbBefore.ownerId,
                lifetime: sbBefore.lifetime,
            },
        });
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId: "sess-fix",
                role: "agent",
                callId: "call-after-close",
                turnId: "t2",
                sourceCallId: "100",
                name: "echo",
                arguments: {},
                executionClass: "read",
                catalog: CATALOG,
                workspace: WORKSPACE,
            }),
            (err) => err instanceof ToolsSandboxError
                && err.code === "ALLOCATION_LOST"
                && err.retryable === false
                && err.message === CALL_GAVE_NO_RESULT,
        );
        assert.equal((await authority.getToolsSandbox("box-42"))?.computeState, "stopping");
    });
});

it("each run of the model has call ids of its own, and an id without a run stays what it was", () => {
    const idOf = (modelRun) => deriveInjectiveAgentCallId({ transcriptEpoch: 0, turnIndex: 3, sourceCallId: "call_0", ...(modelRun ? { modelRun } : {}) }).callId;
    assert.equal(idOf(), "t:0.3:57c58b838058dbd0c1d252568eaa967dd0079485");
    assert.equal(idOf("run-1"), idOf("run-1"));
    assert.equal(new Set([idOf(), idOf("run-1"), idOf("run-2")]).size, 3);
});
