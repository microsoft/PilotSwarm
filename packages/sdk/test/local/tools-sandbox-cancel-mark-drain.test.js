/**
 * ToolsSandbox pending cancel-mark drain & successor claim-fence tests.
 *
 * Covers:
 * An orderly stop of a Worker orders no end, so each mark here comes from a person's Stop just before it.
 *   1. Worker.stop() waits for a delayed markManagedToolCallCancelRequested write
 *      before closing _catalog so cancel_requested_at lands in PG16.
 *   2. Worker.gracefulShutdown() waits for a delayed cancel-mark write before
 *      closing _catalog so cancel_requested_at lands in PG16.
 *   3. Bounded wait warns once with count only (no session/call/sandbox IDs) and
 *      proceeds with shutdown when a cancel-mark write does not settle in time.
 *   4. A cancel mark that commits while the next worker looks at the call changes nothing: the call did not start, so its
 *      row and its lease are closed, and nothing is sent.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import {
    ToolsSandboxDispatcher,
    ToolsSandboxProviderRegistry,
    buildToolsSandboxCatalogRef,
    canonicalizeJsonRfc8785,
    computeToolsSandboxCatalogDigest,
    computeToolsSandboxInputHash,
    isToolsSandboxError,
} from "../../dist/index.js";
import {
    computePinnedContextDigest,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/tools-sandbox-journal.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;

const CATALOG_TOOLS = [
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
];
const CATALOG = {
    ref: buildToolsSandboxCatalogRef("proc-runtime24", "r1", "v2"),
    digest: computeToolsSandboxCatalogDigest(CATALOG_TOOLS),
};

async function withEnv(values, fn) {
    const before = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(values)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        return await fn();
    } finally {
        for (const [k, v] of Object.entries(before)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function makeWorkspace(checkoutRef) {
    return {
        workspaceRef: `ws:shared:${checkoutRef}`,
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

async function seedPendingWriteCall(catalog, {
    owner = { provider: "dev", subject: "alice", displayName: "Alice" },
    checkoutRef = `chk-cmark-${crypto.randomUUID().slice(0, 6)}`,
    callId = `call-cmark-${crypto.randomUUID().slice(0, 8)}`,
    startId = "start-cmark-1",
    grantsHash = "grants-v1",
} = {}) {
    const tag = crypto.randomUUID().slice(0, 8);
    const ws = makeWorkspace(checkoutRef);
    const reserved = await catalog.reserveSharedToolsSandbox({
        requestKey: `idem-cmark-${tag}`,
        owner,
        name: `sb-cmark-${tag}`,
        inputHash: `ih-cmark-${tag}`,
        providerId: "fake-cmark",
        profileId: "proc-runtime24",
        profileRevision: "r1",
    });
    const sandbox = await catalog.completeSharedToolsSandboxRetention({
        sandboxId: reserved.sandbox.sandboxId,
        workspaceRef: ws.workspaceRef,
        workspaceRevision: ws.revision,
    });
    const sessionId = crypto.randomUUID();
    await catalog.createSession(sessionId, {
        model: "fixture-scripted:fixture-model",
        owner,
        toolsSandbox: { kind: "shared", sandboxId: sandbox.sandboxId },
    });
    const binding = await catalog.requireSessionSandboxBinding(sessionId);
    const acq = await catalog.beginToolsSandboxAcquire({
        sessionId,
        lifetimeId: binding.lifetimeId,
        role: "agent",
        ownerId: "worker-1",
    });
    const allocationId = acq.binding.allocationId;
    const leaseEpoch = acq.member.leaseEpoch;
    await catalog.completeToolsSandboxAcquire({
        sandboxId: sandbox.sandboxId,
        sessionId,
        lifetimeId: binding.lifetimeId,
        role: "agent",
        leaseEpoch,
        allocationId,
        startId,
        workspaceRevision: ws.revision,
        intent: "invoke",
    });
    const args = { command: "echo hi" };
    const argumentsCanonical = canonicalizeJsonRfc8785(args);
    const inputHash = computeToolsSandboxInputHash("bash", args);
    const pinnedContext = {
        catalogRef: CATALOG.ref,
        catalogDigest: CATALOG.digest,
        workspaceRef: ws.workspaceRef,
        workspaceRevision: ws.revision,
        checkoutRefs: [checkoutRef],
        effectiveGrantsHash: grantsHash,
    };
    const pinnedContextDigest = computePinnedContextDigest(pinnedContext);
    await catalog.recordManagedToolCallAndReserveWriters({
        sandboxId: sandbox.sandboxId,
        lifetimeId: binding.lifetimeId,
        role: "agent",
        callId,
        sessionId,
        turnId: "turn-1",
        sourceCallId: callId,
        toolName: "bash",
        executionClass: "write",
        inputHash,
        argumentsCanonical,
        pinnedContext,
        pinnedContextDigest,
        allocationId,
        startId,
        leaseEpoch,
        checkoutRefs: [checkoutRef],
        holderId: "worker-1",
    });
    return {
        sandbox,
        workspace: ws,
        checkoutRef,
        sessionId,
        lifetimeId: binding.lifetimeId,
        callId,
        allocationId,
        startId,
        leaseEpoch,
        grantsHash,
        key: {
            sandboxId: sandbox.sandboxId,
            lifetimeId: binding.lifetimeId,
            role: "agent",
            callId,
        },
    };
}

describe("ToolsSandbox cancel-mark drain wait, and the next worker", () => {
    it("Worker.stop() awaits a delayed cancel-mark write before closing the catalog", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let longCallStartedResolve;
        const longCallStarted = new Promise((r) => { longCallStartedResolve = r; });
        let observedCallId = null;

        const stack = await startScenarioStack(env, {
            abortInvokeOnSignal: true,
            onToolExec: (ev) => {
                if (ev.name === "bash" && String(ev.arguments?.command ?? "").includes("CMARK_STOP_HOLD")) {
                    observedCallId = ev.callId;
                    longCallStartedResolve();
                }
            },
            respond: (_body, position) => {
                if (String(position.lastUserText ?? "").includes("CMARK_STOP_RUN")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: "sleep 12 && echo CMARK_STOP_HOLD >> cmark-stop.txt",
                                    description: "long write interrupted by stop()",
                                },
                            }],
                        };
                    }
                    return { content: "DONE" };
                }
                return { content: "OK" };
            },
        });

        let releaseMarkGate;
        const markGate = new Promise((r) => { releaseMarkGate = r; });
        try {
            const box = await stack.call("createToolsSandbox", {
                name: "cmark-stop-box",
                profileId: "proc-runtime24",
                idempotencyKey: "cmark-stop-1",
                workspace: { root: "git", folder: "app" },
            });
            const sid = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "CMARK_STOP_RUN" });
            await Promise.race([
                longCallStarted,
                new Promise((_, rej) => setTimeout(() => rej(new Error("CMARK_STOP_HOLD call did not start")), 25_000)),
            ]);
            expect(observedCallId).toBeTruthy();

            const worker = stack.worker;
            const catalog = worker._catalog;
            let markEnteredResolve;
            const markEntered = new Promise((r) => { markEnteredResolve = r; });
            let markDone = false;
            let closeCalledBeforeMarkDone = false;

            // Narrowest internal seam: hold the real DB UPDATE behind markGate until
            // sessionManager.shutdown() has finished issuing aborts, simulating a busy pool.
            const origMark = catalog.markManagedToolCallCancelRequested.bind(catalog);
            catalog.markManagedToolCallCancelRequested = async (key) => {
                markEnteredResolve();
                await markGate;
                await origMark(key);
                markDone = true;
            };

            let preCloseReadyResolve;
            const preCloseReady = new Promise((r) => { preCloseReadyResolve = r; });
            const origAwaitCleanup = worker._awaitInFlightToolsSandboxCleanupPasses.bind(worker);
            worker._awaitInFlightToolsSandboxCleanupPasses = async (timeoutMs) => {
                try {
                    return await origAwaitCleanup(timeoutMs);
                } finally {
                    preCloseReadyResolve();
                }
            };

            let closeFinishedResolve;
            const closeFinished = new Promise((r) => { closeFinishedResolve = r; });
            const origClose = catalog.close.bind(catalog);
            catalog.close = async () => {
                if (!markDone) closeCalledBeforeMarkDone = true;
                try {
                    return await origClose();
                } finally {
                    closeFinishedResolve();
                }
            };

            void stack.call("stopSessionTurn", { sessionId: sid, reason: "enough" }).catch(() => {});
            await markEntered;
            const stopPromise = worker.stop();
            await Promise.race([
                Promise.all([markEntered, preCloseReady]),
                new Promise((_, rej) => setTimeout(() => rej(new Error("stop() did not reach cancel-mark wait before catalog close")), 25_000)),
            ]);
            // Yield once so any unawaited close() after cleanup passes runs now.
            await new Promise((r) => setImmediate(r));
            if (closeCalledBeforeMarkDone) {
                await closeFinished;
            }
            releaseMarkGate();
            await stopPromise;

            const { rows } = await stack.sqlPool.query(
                `SELECT call_id, status, job_tree_state FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1`,
                [sid],
            );
            expect(rows.length).toBe(1);
            expect(rows[0].call_id).toBe(observedCallId);
            // The command ended before its mark came, so the mark had nothing to do any more.
            expect([markDone, rows[0].status === "pending", rows[0].job_tree_state]).toEqual([true, false, "exited"]);
            expect(closeCalledBeforeMarkDone, "catalog.close() must wait until the pending cancel mark finishes").toBe(false);
        } finally {
            releaseMarkGate?.();
            await stack.stop();
        }
    });

    it("Worker.gracefulShutdown() awaits a delayed cancel-mark write before closing the catalog", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let longCallStartedResolve;
        const longCallStarted = new Promise((r) => { longCallStartedResolve = r; });
        let observedCallId = null;

        const stack = await startScenarioStack(env, {
            abortInvokeOnSignal: true,
            onToolExec: (ev) => {
                if (ev.name === "bash" && String(ev.arguments?.command ?? "").includes("CMARK_DRAIN_HOLD")) {
                    observedCallId = ev.callId;
                    longCallStartedResolve();
                }
            },
            respond: (_body, position) => {
                if (String(position.lastUserText ?? "").includes("CMARK_DRAIN_RUN")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: "sleep 12 && echo CMARK_DRAIN_HOLD >> cmark-drain.txt",
                                    description: "long write interrupted by gracefulShutdown()",
                                },
                            }],
                        };
                    }
                    return { content: "DONE" };
                }
                return { content: "OK" };
            },
        });

        let releaseMarkGate;
        const markGate = new Promise((r) => { releaseMarkGate = r; });
        try {
            const box = await stack.call("createToolsSandbox", {
                name: "cmark-drain-box",
                profileId: "proc-runtime24",
                idempotencyKey: "cmark-drain-1",
                workspace: { root: "git", folder: "app" },
            });
            const sid = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "CMARK_DRAIN_RUN" });
            await Promise.race([
                longCallStarted,
                new Promise((_, rej) => setTimeout(() => rej(new Error("CMARK_DRAIN_HOLD call did not start")), 25_000)),
            ]);
            expect(observedCallId).toBeTruthy();

            const worker = stack.worker;
            const catalog = worker._catalog;
            let markEnteredResolve;
            const markEntered = new Promise((r) => { markEnteredResolve = r; });
            let markDone = false;
            let closeCalledBeforeMarkDone = false;

            const origMark = catalog.markManagedToolCallCancelRequested.bind(catalog);
            catalog.markManagedToolCallCancelRequested = async (key) => {
                markEnteredResolve();
                await markGate;
                await origMark(key);
                markDone = true;
            };

            let preCloseReadyResolve;
            const preCloseReady = new Promise((r) => { preCloseReadyResolve = r; });
            const origAwaitCleanup = worker._awaitInFlightToolsSandboxCleanupPasses.bind(worker);
            worker._awaitInFlightToolsSandboxCleanupPasses = async (timeoutMs) => {
                try {
                    return await origAwaitCleanup(timeoutMs);
                } finally {
                    preCloseReadyResolve();
                }
            };

            let closeFinishedResolve;
            const closeFinished = new Promise((r) => { closeFinishedResolve = r; });
            const origClose = catalog.close.bind(catalog);
            catalog.close = async () => {
                if (!markDone) closeCalledBeforeMarkDone = true;
                try {
                    return await origClose();
                } finally {
                    closeFinishedResolve();
                }
            };

            await withEnv({ PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS: "1500" }, async () => {
                void stack.call("stopSessionTurn", { sessionId: sid, reason: "enough" }).catch(() => {});
                await markEntered;
                const drainPromise = worker.gracefulShutdown();
                await Promise.race([
                    Promise.all([markEntered, preCloseReady]),
                    new Promise((_, rej) => setTimeout(() => rej(new Error("gracefulShutdown() did not reach cancel-mark wait before catalog close")), 25_000)),
                ]);
                await new Promise((r) => setImmediate(r));
                if (closeCalledBeforeMarkDone) {
                    await closeFinished;
                }
                releaseMarkGate();
                await drainPromise;
            });

            const { rows } = await stack.sqlPool.query(
                `SELECT call_id, status, cancel_requested_at FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1`,
                [sid],
            );
            expect(rows.length).toBe(1);
            expect(rows[0].call_id).toBe(observedCallId);
            expect(rows[0].cancel_requested_at !== null, "cancel mark must land in PG before catalog closes during gracefulShutdown()").toBe(true);
            expect(closeCalledBeforeMarkDone, "catalog.close() must wait until the pending cancel mark finishes during gracefulShutdown()").toBe(false);
        } finally {
            releaseMarkGate?.();
            await stack.stop();
        }
    });

    it("Worker.stop() bounds the cancel-mark wait and logs a count-only warning when hit", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        let longCallStartedResolve;
        const longCallStarted = new Promise((r) => { longCallStartedResolve = r; });
        let observedCallId = null;

        const stack = await startScenarioStack(env, {
            abortInvokeOnSignal: true,
            onToolExec: (ev) => {
                if (ev.name === "bash" && String(ev.arguments?.command ?? "").includes("CMARK_WARN_HOLD")) {
                    observedCallId = ev.callId;
                    longCallStartedResolve();
                }
            },
            respond: (_body, position) => {
                if (String(position.lastUserText ?? "").includes("CMARK_WARN_RUN")) {
                    if (position.step === 0) {
                        return {
                            tools: [{
                                name: "bash",
                                args: {
                                    command: "sleep 12 && echo CMARK_WARN_HOLD >> cmark-warn.txt",
                                    description: "long write whose cancel mark hangs",
                                },
                            }],
                        };
                    }
                    return { content: "DONE" };
                }
                return { content: "OK" };
            },
        });

        let releaseHungMark;
        const hungMark = new Promise((r) => { releaseHungMark = r; });
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const box = await stack.call("createToolsSandbox", {
                name: "cmark-warn-box",
                profileId: "proc-runtime24",
                idempotencyKey: "cmark-warn-1",
                workspace: { root: "git", folder: "app" },
            });
            const sid = (await stack.call("createSession", {
                model: FIXTURE_QUALIFIED_MODEL,
                toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
            })).sessionId;

            await stack.call("sendMessage", { sessionId: sid, prompt: "CMARK_WARN_RUN" });
            await Promise.race([
                longCallStarted,
                new Promise((_, rej) => setTimeout(() => rej(new Error("CMARK_WARN_HOLD call did not start")), 25_000)),
            ]);
            expect(observedCallId).toBeTruthy();

            const worker = stack.worker;
            const catalog = worker._catalog;
            const marked = new Promise((resolve) => {
                catalog.markManagedToolCallCancelRequested = async () => {
                    resolve();
                    await hungMark;
                };
            });
            void stack.call("stopSessionTurn", { sessionId: sid, reason: "enough" }).catch(() => {});
            await marked;

            await withEnv({ PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS: "150" }, async () => {
                await worker.stop();
            });

            const warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(" "));
            const cancelMarkWarns = warnLines.filter((line) => line.includes("cancel-mark write(s)"));
            expect(cancelMarkWarns.length).toBe(1);
            expect(cancelMarkWarns[0]).toMatch(/1 pending ToolsSandbox cancel-mark write\(s\) did not settle within 150ms/);
            expect(cancelMarkWarns[0]).not.toContain(sid);
            expect(cancelMarkWarns[0]).not.toContain(observedCallId);
            expect(cancelMarkWarns[0]).not.toContain(box.sandboxId);
        } finally {
            warnSpy.mockRestore();
            releaseHungMark?.();
            await stack.stop();
        }
    });

    it("a call that did not start is closed and never sent, also when its cancel mark commits during the look", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const seeded = await seedPendingWriteCall(catalog);
            let invokeCount = 0;
            let lookupObservedUnmarked = false;

            const fakeProvider = {
                id: "fake-cmark",
                async listProfiles() {
                    return [{
                        profileId: "proc-runtime24",
                        revision: "r1",
                        label: "Fake CMark",
                        accessSummary: "isolated",
                        modes: ["shared", "dedicated"],
                        available: true,
                        programs: ["bash"],
                        supportsBackground: true,
                    }];
                },
                async acquire(req) {
                    return {
                        kind: "managed",
                        startId: seeded.startId,
                        workspaceRevision: req.workspace?.revision ?? null,
                        catalogDigest: req.intent === "reconcile" ? null : req.catalog.digest,
                        sandbox: {
                            async invoke(call) {
                                invokeCount += 1;
                                return { callId: call.callId, ref: call.ref, result: { ok: true }, exitCode: 0, jobTreeState: "exited" };
                            },
                            async lookup() {
                                // At this point reconcileOutstandingCalls has already read the row
                                // with cancelRequested === false. Commit the predecessor's cancel mark now.
                                const cur = await catalog.getManagedToolCall(seeded.key);
                                lookupObservedUnmarked = cur?.cancelRequested === false;
                                await catalog.markManagedToolCallCancelRequested(seeded.key);
                                return { status: "notStarted", jobTreeState: "exited" };
                            },
                            async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                            async readOutput() { return new Uint8Array(); },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
            };

            const providers = new ToolsSandboxProviderRegistry();
            providers.register(fakeProvider);
            const dispatcher = new ToolsSandboxDispatcher({
                providers,
                authority: createCmsToolsSandboxAuthorityStore(catalog),
                journal: createCmsManagedToolCallJournalStore(catalog),
                writerLeases: createCmsCheckoutWriterLeaseStore(catalog),
                ownerId: "worker-2",
            });

            const reconciled = await dispatcher.reconcileOutstandingCalls({
                sessionId: seeded.sessionId,
                role: "agent",
                catalog: CATALOG,
                workspace: seeded.workspace,
            });

            expect(lookupObservedUnmarked).toBe(true);
            expect(invokeCount, "nothing is sent a second time").toBe(0);
            expect(reconciled.blocked).toBe(false);
            expect(reconciled.resolved.length).toBe(1);
            expect(reconciled.resolved[0]).toMatchObject({ status: "failed", didNotStart: true });

            const rowAfter = await catalog.getManagedToolCall(seeded.key);
            expect(rowAfter?.status).toBe("failed");
            expect(rowAfter?.jobTreeState).toBe("exited");

            const leases = await catalog.listCheckoutWriterLeases({ sandboxId: seeded.sandbox.sandboxId });
            expect(leases).toEqual([]);
        } finally {
            await catalog.close();
        }
    });
});
