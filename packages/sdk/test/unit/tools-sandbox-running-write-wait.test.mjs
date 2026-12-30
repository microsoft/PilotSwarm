/** How long the start of a turn waits for a write of its cut attempt. Run: node --test packages/sdk/test/unit/tools-sandbox-running-write-wait.test.mjs */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolsSandboxDispatcher, ToolsSandboxProviderError, ToolsSandboxProviderRegistry } from "../../dist/index.js";
import { CALL_DID_NOT_START, CALL_GAVE_NO_RESULT } from "../../dist/tools-sandbox-call-end.js";
import { InMemoryManagedToolCallJournalStore, createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const CATALOG = { ref: "fixture:1", digest: "a".repeat(64) };

/** One call that the first worker left open. `look(n)` answers the n-th question of the second worker about it. */
async function cutCall(t, executionClass, look, options = {}, startId = null) {
    const provider = new SupervisedProcessToolsSandboxProvider();
    t.after(() => provider.shutdownAll());
    let cut = true;
    let takeover = false;
    let looks = 0;
    let sent = 0;
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: provider.id, listProfiles: () => provider.listProfiles(), releaseSession: (request) => provider.releaseSession(request), stop: (request) => provider.stop(request), release: (request) => provider.release(request),
        async acquire(request) {
            if (takeover && request.intent === "reconcile") {
                takeover = false;
                throw new ToolsSandboxProviderError({ code: "STALE_EPOCH", retryable: false, message: "another worker owns the channel" });
            }
            const handle = await provider.acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox,
                async invoke(call, signal) {
                    sent += 1;
                    if (!cut) return handle.sandbox.invoke(call, signal);
                    cut = false;
                    takeover = true;
                    throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "the worker died" });
                },
                async lookup(ref) {
                    const answer = look(looks += 1);
                    if (answer === "silent") return new Promise(() => {});
                    if (answer === "fault") throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "no answer" });
                    return answer === "running" ? { status: "running" } : answer === "notStarted" ? { status: "notStarted" }
                        : { status: "completed", outcome: { callId: ref.callId, ref, result: "done", exitCode: 0, jobTreeState: "exited" } };
                },
            } };
        },
    });
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({ sandboxId: "box", ownerId: "entra:ana", providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1", workspaceRef: "w", workspaceRevision: "1" });
    authority.bindSession({ sessionId: "s", lifetimeId: "life-1", kind: "dedicated", sandboxId: "box" });
    const stores = { providers, authority, journal, writerLeases };
    await assert.rejects(new ToolsSandboxDispatcher({ ...stores, ownerId: "a" }).invoke({
        sessionId: "s", role: "agent", callId: "call-1", turnId: "0.0", sourceCallId: "src-1", name: "append_counter", arguments: { tag: "x" }, executionClass: "write", catalog: CATALOG }));
    // A drain leaves a read open, too.
    if (executionClass === "read") {
        const [write] = await stores.journal.listAll();
        stores.journal = new InMemoryManagedToolCallJournalStore();
        await stores.journal.recordPending({ ...write, executionClass, allocationId: write.originalAllocationId, startId: startId ?? write.originalStartId, leaseEpoch: write.originalLeaseEpoch });
    }
    const next = new ToolsSandboxDispatcher({ ...stores, ownerId: "b", lookupPollIntervalMs: 5, lookupPollMaxMs: 60, ...options });
    const started = Date.now();
    return {
        looks: () => looks,
        sent: () => sent,
        rows: () => stores.journal.listAll(),
        reconcile: async (giveUp, turnId = "0.0") => {
            const found = await next.reconcileOutstandingCalls({ sessionId: "s", role: "agent", turnId, catalog: CATALOG, ...(giveUp ? { giveUp } : {}) });
            return { blocked: found.blocked, resolved: found.resolved.map((e) => e.status), running: found.runningCalls.length, ms: Date.now() - started };
        },
    };
}

describe("a write that still runs when its turn starts again", () => {
    it("is waited for beyond the first looks, also over a short fault of the connection", async (t) => {
        let first; // the write ends 1.5 s after the first look, however long the start took
        const call = await cutCall(t, "write", (n) => (Date.now() - (first ??= Date.now()) > 1_500 ? "done" : n === 3 ? "fault" : "running"));
        const found = await call.reconcile(() => false);
        assert.deepEqual([found.blocked, found.resolved, found.running], [false, ["completed"], 0]);
        assert.ok(found.ms >= 1_000 && call.looks() < 40, `${found.ms} ms, ${call.looks()} looks: about one a second after the start`);
    });

    it("is asked about again when the first looks got no answer", async (t) => {
        const found = await (await cutCall(t, "write", (n) => (n <= 3 ? "fault" : "done"))).reconcile(() => false);
        assert.deepEqual([found.blocked, found.resolved], [false, ["completed"]]);
    });

    it("is given up at once when asked to; without the question it has the short limit", async (t) => {
        for (const answer of ["running", "fault"]) {
            for (const giveUp of [() => true, undefined]) {
                const found = await (await cutCall(t, "write", () => answer)).reconcile(giveUp);
                assert.deepEqual([found.blocked, found.resolved, found.running], [false, [], 1]);
                assert.ok(found.ms < 5_000, `${found.ms} ms`);
            }
        }
    });

    it("no answer to a look is a failed look: the wait goes on, and a Stop is seen at the limit of one look", async (t) => {
        const goesOn = await (await cutCall(t, "write", (n) => ["running", "silent", "done"][n - 1], { lookTimeoutMs: 100 })).reconcile(() => false);
        assert.deepEqual([goesOn.blocked, goesOn.resolved], [false, ["completed"]]);
        for (const looks of [["running", "silent"], ["silent"]]) {
            let stopped = false;
            const call = await cutCall(t, "write", (n) => looks[n - 1] ?? "silent", { lookTimeoutMs: 300 });
            setTimeout(() => { stopped = true; }, 50);
            const found = await call.reconcile(() => stopped);
            assert.deepEqual([found.blocked, found.running, stopped], [false, 1, true]);
            assert.ok(found.ms < 5_000, `${found.ms} ms`);
        }
    });

    it("that never started is closed, and nothing sends it again", async (t) => {
        for (const executionClass of ["write", "read"]) {
            const call = await cutCall(t, executionClass, () => "notStarted");
            const found = await call.reconcile(() => false);
            assert.deepEqual([found.blocked, found.resolved], [false, ["failed"]]);
            const [row] = await call.rows();
            assert.deepEqual([row.status, row.jobTreeState, row.outcome], ["failed", "exited", { end: "neverStarted", error: CALL_DID_NOT_START }]);
            assert.equal(call.sent(), 1);
        }
    });

    it("a turn that ends asks nothing more: the call stays open for the next attempt", async (t) => {
        const call = await cutCall(t, "write", () => "notStarted");
        const found = await call.reconcile(() => true);
        assert.deepEqual([found.resolved, found.running, call.looks()], [[], 1, 0]);
        assert.deepEqual((await call.reconcile(() => false)).resolved, ["failed"]);
    });

    it("a read whose program started again since: the answer notStarted does not prove that nothing ran, so nobody says so", async (t) => {
        const call = await cutCall(t, "read", () => "notStarted", {}, "an-earlier-start");
        assert.deepEqual((await call.reconcile(() => false)).resolved, ["failed"]);
        assert.deepEqual((await call.rows())[0].outcome, { end: "noResult", error: CALL_GAVE_NO_RESULT });
    });

    it("a write of another turn is asked about once, and the turn goes on without its end", async (t) => {
        for (const answer of ["running", "fault"]) {
            const call = await cutCall(t, "write", () => answer);
            const found = await call.reconcile(() => false, "1.0");
            assert.deepEqual([found.blocked, found.resolved, found.running, call.looks()], [false, [], 1, 1]);
            assert.equal((await call.rows())[0].status, "pending");
        }
    });

    it("a read has only the short limit, and closes without a result", async (t) => {
        const call = await cutCall(t, "read", () => "running");
        const found = await call.reconcile(() => false);
        assert.deepEqual([found.blocked, found.resolved], [false, ["failed"]]);
        assert.ok(found.ms < 5_000, `${found.ms} ms`);
        assert.deepEqual((await call.rows())[0].outcome, { error: CALL_GAVE_NO_RESULT });
    });
});
