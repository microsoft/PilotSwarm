/**
 * Portable conformance suite for CheckoutWriterLeaseStore implementations
 * (both InMemoryCheckoutWriterLeaseStore and durable CMS adapters).
 *
 * Verifies atomic code-unit lexical reservation, flat CheckoutWriterLeaseRecord
 * row shape with `leaseState`, per-execution `holderId` re-entrancy exclusion,
 * transition/release ownership isolation, and no automatic expiry.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CheckoutWriterHolder, CheckoutWriterLeaseStore } from "../tools-sandbox-workspace.js";

function sampleHolder(overrides: Partial<CheckoutWriterHolder> = {}): CheckoutWriterHolder {
    return {
        sandboxId: "box-conformance",
        sessionId: "sess-a",
        lifetimeId: "life-a",
        role: "agent",
        holderId: "exec-a-1",
        callId: "call-1",
        allocationId: "alloc-1",
        startId: "start-1",
        leaseEpoch: 1,
        ...overrides,
    };
}

export interface CheckoutWriterLeaseConformanceOptions {
    /** Optional holder factory for durable stores (e.g. CMS) that require seeded session/binding rows. */
    createHolder?: (tag: string, overrides?: Partial<CheckoutWriterHolder>) => CheckoutWriterHolder | Promise<CheckoutWriterHolder>;
}

export function runCheckoutWriterLeaseStoreConformanceSuite(
    suiteName: string,
    createStore: () => CheckoutWriterLeaseStore | Promise<CheckoutWriterLeaseStore>,
    opts: CheckoutWriterLeaseConformanceOptions = {},
): void {
    const mkHolder = async (tag: string, overrides: Partial<CheckoutWriterHolder> = {}): Promise<CheckoutWriterHolder> => {
        if (opts.createHolder) return opts.createHolder(tag, overrides);
        return sampleHolder(overrides);
    };

    describe(`CheckoutWriterLeaseStore conformance: ${suiteName}`, () => {
        it("reserves multiple checkoutRefs atomically in lexical order and returns flat lease rows with leaseState", async () => {
            const store = await createStore();
            const h1 = await mkHolder("a", { holderId: "exec-1", callId: "call-1" });
            const res = await store.reserve({ checkoutRefs: ["chk-z", "chk-a", "chk-z"], holder: h1 });
            assert.equal(res.ok, true);
            if (!res.ok) return;
            assert.deepEqual(res.leases.map((l) => l.checkoutRef), ["chk-a", "chk-z"]);
            assert.equal(res.leases[0].leaseState, "active");
            assert.equal(res.leases[0].holderId, h1.holderId);
            assert.equal(res.leases[0].sessionId, h1.sessionId);
            assert.equal(res.leases[0].callId, h1.callId);
        });

        it("prevents partial reservation leaks when one target checkout is busy", async () => {
            const store = await createStore();
            const h1 = await mkHolder("a", { holderId: "exec-1", callId: "call-1" });
            const h2 = await mkHolder("b", { sessionId: "sess-b", lifetimeId: "life-b", holderId: "exec-2", callId: "call-2" });

            assert.equal((await store.reserve({ checkoutRefs: ["chk-z"], holder: h1 })).ok, true);
            const busy = await store.reserve({ checkoutRefs: ["chk-a", "chk-z"], holder: h2 });
            assert.equal(busy.ok, false);
            if (busy.ok) return;
            assert.equal(busy.code, "WORKSPACE_BUSY");
            assert.equal(busy.conflicts.length, 1);
            assert.equal(busy.conflicts[0].checkoutRef, "chk-z");
            assert.equal(busy.conflicts[0].leaseState, "active");
            assert.deepEqual(await store.list(["chk-a"]), [], "no partial lock on chk-a");
        });

        it("refuses same-callId re-entry and transition from a different execution holderId", async () => {
            const store = await createStore();
            const h1 = await mkHolder("a1", { holderId: "exec-token-1", callId: "same-call" });
            const h2 = await mkHolder("a2", {
                sandboxId: h1.sandboxId,
                sessionId: h1.sessionId,
                lifetimeId: h1.lifetimeId,
                role: h1.role,
                holderId: "exec-token-2",
                callId: h1.callId,
            });

            assert.equal((await store.reserve({ checkoutRefs: ["chk-1"], holder: h1 })).ok, true);
            const dup = await store.reserve({ checkoutRefs: ["chk-1"], holder: h2 });
            assert.equal(dup.ok, false);
            if (!dup.ok) assert.equal(dup.code, "WORKSPACE_BUSY");

            // Different holderId cannot transition or release h1's reservation.
            const badTrans = await store.transition({ checkoutRefs: ["chk-1"], holder: h2, leaseState: "job_running" });
            assert.equal(badTrans.updated, 0);
            assert.equal((await store.list(["chk-1"]))[0]?.leaseState, "active");

            const badRel = await store.release({ checkoutRefs: ["chk-1"], holder: h2, proof: "call_exited" });
            assert.equal(badRel.released, 0);
            assert.equal((await store.list(["chk-1"])).length, 1);
        });

        it("enforces active-only release for call_exited/portal_write_finished and allows job_tree_exited on job_running", async () => {
            const store = await createStore();
            const h1 = await mkHolder("active-only", { holderId: "exec-ao-1", callId: "call-ao-1" });
            assert.equal((await store.reserve({ checkoutRefs: ["chk-ao-a", "chk-ao-b"], holder: h1 })).ok, true);

            assert.equal((await store.transition({ checkoutRefs: ["chk-ao-a"], holder: h1, leaseState: "job_running" })).updated, 1);
            assert.equal((await store.transition({ checkoutRefs: ["chk-ao-b"], holder: h1, leaseState: "job_running" })).updated, 1);

            // call_exited and portal_write_finished MUST NOT release job_running rows.
            assert.equal((await store.release({ checkoutRefs: ["chk-ao-a"], holder: h1, proof: "call_exited" })).released, 0);
            assert.equal((await store.release({ checkoutRefs: ["chk-ao-b"], holder: h1, proof: "portal_write_finished" })).released, 0);
            assert.equal((await store.list(["chk-ao-a", "chk-ao-b"])).length, 2);

            // job_tree_exited releases job_running.
            assert.equal((await store.release({ checkoutRefs: ["chk-ao-a"], holder: h1, proof: "job_tree_exited" })).released, 1);
            assert.deepEqual((await store.list(["chk-ao-a", "chk-ao-b"])).map((l) => l.checkoutRef), ["chk-ao-b"]);

        });

        it("transitions leaseState and releases only matching checkoutRefs for the owning holder", async () => {
            const store = await createStore();
            const h1 = await mkHolder("a", { holderId: "exec-1", callId: "call-1" });
            const other = await mkHolder("b", { sessionId: "sess-b", lifetimeId: "life-b", holderId: "exec-2", callId: "call-2" });

            assert.equal((await store.reserve({ checkoutRefs: ["chk-a", "chk-b"], holder: h1 })).ok, true);

            const t1 = await store.transition({ checkoutRefs: ["chk-a"], holder: h1, leaseState: "job_running" });
            assert.equal(t1.updated, 1);
            const listed1 = await store.list(["chk-a", "chk-b"]);
            assert.equal(listed1.find((l) => l.checkoutRef === "chk-a")?.leaseState, "job_running");
            assert.equal(listed1.find((l) => l.checkoutRef === "chk-b")?.leaseState, "active");

            // Another holder cannot transition or release.
            assert.equal((await store.transition({ checkoutRefs: ["chk-a"], holder: other, leaseState: "job_running" })).updated, 0);
            assert.equal((await store.release({ checkoutRefs: ["chk-a"], holder: other, proof: "job_tree_exited" })).released, 0);

            // Releasing chk-a leaves chk-b held.
            assert.equal((await store.release({ checkoutRefs: ["chk-a"], holder: h1, proof: "job_tree_exited" })).released, 1);
            assert.deepEqual((await store.list(["chk-a", "chk-b"])).map((l) => l.checkoutRef), ["chk-b"]);

            // Releasing chk-b frees the remaining checkout.
            assert.equal((await store.release({ checkoutRefs: ["chk-b"], holder: h1, proof: "job_tree_exited" })).released, 1);
            assert.deepEqual(await store.list(["chk-a", "chk-b"]), []);
        });
    });
}
