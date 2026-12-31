/**
 * Per-invocation ownerToken fencing, abort-before-claim, and observer/sweep counts
 * for ToolsSandboxCleanupProcessor.processOnce().
 *
 * Uses a single ToolsSandboxCleanupProcessor instance (representing one Worker) against
 * real PostgreSQL 16 so overlapping passes on the same Worker prove isolation by ownerToken:
 *   1. Reclaim refuses the old pass's complete (both while the new pass is in_progress and
 *      after the new pass has completed).
 *   2. Reclaim refuses the old pass's fail (release failure and ordering deferral) without
 *      clobbering the new pass's live lease.
 *   3. A late complete without reclaim (expired lease, still owned by the same token) commits.
 *   4. Renew after reclaim returns false and aborts the old pass's active item without
 *      disturbing the new pass's row.
 *   5. Omitting ownerToken falls back to the processor's workerId (base compatibility).
 *   6. An already-aborted signal or a signal aborted before claim resolves promptly without
 *      claiming or settling any queued item.
 *   7. processOnce reports non-zero observed and stopped counts alongside existing batch fields.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxDispatcher,
    ToolsSandboxProviderRegistry,
    computeToolsSandboxCatalogDigest,
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "../../dist/index.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 30_000;
const getEnv = useSuiteEnv(import.meta.url);

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function withDeadline(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`DEADLINE_EXCEEDED (${ms} ms): ${label}`)), ms);
        promise.then(
            (v) => { clearTimeout(t); resolve(v); },
            (e) => { clearTimeout(t); reject(e); },
        );
    });
}

async function seedResourceCleanupItem(catalog, schema, { providerId, tag }) {
    const sandboxId = `sbx-ot-${tag}-${randomUUID().slice(0, 8)}`;
    const allocId = `alloc-ot-${tag}-${randomUUID().slice(0, 8)}`;
    const ownerId = `aad:user-ot-${tag}`;
    const binding = {
        sandboxId,
        allocationId: allocId,
        providerId,
        profileId: "prof-ot",
        profileRevision: "r1",
        ownerId,
        lifetime: "dedicated",
    };
    await catalog.pool.query(
        `INSERT INTO "${schema}".tools_sandboxes
            (sandbox_id, owner_id, owner_provider, owner_subject, lifetime,
             provider_id, profile_id, profile_revision, allocation_id, compute_state, version)
         VALUES ($1, $2, 'aad', $3, 'dedicated', $4, 'prof-ot', 'r1', $5, 'stopping', 1)`,
        [sandboxId, ownerId, `user-ot-${tag}`, providerId, allocId],
    );
    const { rows: [row] } = await catalog.pool.query(
        `INSERT INTO "${schema}".tools_sandbox_cleanup
            (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts, next_attempt_at)
         VALUES ('resource', $1, $2, $3, $4::jsonb, 'pending', 0, now() - interval '10 seconds')
         RETURNING cleanup_id`,
        [sandboxId, allocId, providerId, JSON.stringify({ binding })],
    );
    return { sandboxId, allocId, cleanupId: Number(row.cleanup_id), binding };
}

async function expireLease(catalog, schema, cleanupId) {
    await catalog.pool.query(
        `UPDATE "${schema}".tools_sandbox_cleanup
            SET lease_expires_at = now() - interval '5 seconds'
          WHERE cleanup_id = $1`,
        [cleanupId],
    );
}

async function readCleanupRow(catalog, schema, cleanupId) {
    const { rows: [row] } = await catalog.pool.query(
        `SELECT status, attempts, lease_owner, lease_expires_at,
                (lease_expires_at <= now()) AS expired,
                last_error_code, last_error_message
           FROM "${schema}".tools_sandbox_cleanup
          WHERE cleanup_id = $1`,
        [cleanupId],
    );
    return row;
}

describe("ToolsSandboxCleanupProcessor per-invocation ownerToken", () => {
    it("1. reclaim refuses the old pass's complete while the new pass owns the row and after the new pass completes", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const testAbort = new AbortController();
        try {
            const item = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-ot-1", tag: "c1" });
            const ownerA = "pass:worker-1:run-1:exec-1:token-a";
            const ownerB = "pass:worker-1:run-1:exec-2:token-b";

            const enteredA = deferred();
            const releaseA = deferred();
            const enteredB = deferred();
            const releaseB = deferred();
            let releaseCall = 0;

            const provider = {
                id: "prov-ot-1",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                stop() {
                    releaseCall += 1;
                    if (releaseCall === 1) {
                        enteredA.resolve();
                        return releaseA.promise;
                    }
                    enteredB.resolve();
                    return releaseB.promise;
                },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: (id) => (id === "prov-ot-1" ? provider : undefined),
                listLocalProviderIds: () => ["prov-ot-1"],
                leaseDurationMs: 60_000,
                releaseTimeoutMs: 10_000,
            });

            const passA = proc.processOnce({ ownerToken: ownerA, signal: testAbort.signal });
            await enteredA.promise;

            const rowAfterClaimA = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowAfterClaimA.status).toBe("in_progress");
            expect(rowAfterClaimA.lease_owner).toBe(ownerA);

            await expireLease(catalog, env.cmsSchema, item.cleanupId);

            const passB = proc.processOnce({ ownerToken: ownerB, signal: testAbort.signal });
            await enteredB.promise;

            const rowAfterReclaim = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowAfterReclaim.status).toBe("in_progress");
            expect(rowAfterReclaim.lease_owner).toBe(ownerB);
            expect(Number(rowAfterReclaim.attempts)).toBe(2);

            // Late pass A finishes release and tries to commit completion: must be refused.
            releaseA.resolve();
            const batchA = await passA;
            expect(batchA.claimed).toBe(1);
            expect(batchA.completed).toBe(0);
            expect(batchA.failed).toBe(0);

            // Row remains in_progress owned by pass B; sandbox is still stopping.
            const rowAfterLateA = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowAfterLateA.status).toBe("in_progress");
            expect(rowAfterLateA.lease_owner).toBe(ownerB);
            expect((await catalog.getToolsSandbox(item.sandboxId)).computeState).toBe("stopping");

            // Pass B completes and commits.
            releaseB.resolve();
            const batchB = await passB;
            expect(batchB.claimed).toBe(1);
            expect(batchB.completed).toBe(1);

            const rowFinal = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowFinal.status).toBe("completed");
            expect((await catalog.getToolsSandbox(item.sandboxId)).computeState).toBe("stopped");

            // Also verify late complete after B already completed is refused.
            const item2 = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-ot-1", tag: "c2" });
            const enteredA2 = deferred();
            const releaseA2 = deferred();
            let call2 = 0;
            provider.stop = () => {
                call2 += 1;
                if (call2 === 1) {
                    enteredA2.resolve();
                    return releaseA2.promise;
                }
                return Promise.resolve();
            };

            const passA2 = proc.processOnce({ ownerToken: `${ownerA}-2`, signal: testAbort.signal });
            await enteredA2.promise;
            await expireLease(catalog, env.cmsSchema, item2.cleanupId);

            const batchB2 = await proc.processOnce({ ownerToken: `${ownerB}-2`, signal: testAbort.signal });
            expect(batchB2.claimed).toBe(1);
            expect(batchB2.completed).toBe(1);

            releaseA2.resolve();
            const batchA2 = await passA2;
            expect(batchA2.claimed).toBe(1);
            expect(batchA2.completed).toBe(0);
            expect((await readCleanupRow(catalog, env.cmsSchema, item2.cleanupId)).status).toBe("completed");
        } finally {
            testAbort.abort();
            await catalog.close();
        }
    });

    it("2. reclaim refuses the old pass's fail (release error and ordering deferral) without clobbering the new owner", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const testAbort = new AbortController();
        try {
            const item = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-ot-2", tag: "f1" });
            const ownerA = "pass:worker-1:run-2:exec-1:token-a";
            const ownerB = "pass:worker-1:run-2:exec-2:token-b";

            const enteredA = deferred();
            const releaseA = deferred();
            const enteredB = deferred();
            const releaseB = deferred();
            let callCount = 0;

            const provider = {
                id: "prov-ot-2",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                stop() {
                    callCount += 1;
                    if (callCount === 1) {
                        enteredA.resolve();
                        return releaseA.promise;
                    }
                    enteredB.resolve();
                    return releaseB.promise;
                },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: (id) => (id === "prov-ot-2" ? provider : undefined),
                listLocalProviderIds: () => ["prov-ot-2"],
                leaseDurationMs: 60_000,
                releaseTimeoutMs: 10_000,
            });

            const passA = proc.processOnce({ ownerToken: ownerA, signal: testAbort.signal });
            await enteredA.promise;

            await expireLease(catalog, env.cmsSchema, item.cleanupId);

            const passB = proc.processOnce({ ownerToken: ownerB, signal: testAbort.signal });
            await enteredB.promise;

            // Late pass A fails its release: failToolsSandboxCleanupItem must have no effect on B's row.
            releaseA.reject(Object.assign(new Error("stale provider failure"), { code: "STALE_FAIL" }));
            await passA;

            const rowDuringB = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowDuringB.status).toBe("in_progress");
            expect(rowDuringB.lease_owner).toBe(ownerB);
            expect(Number(rowDuringB.attempts)).toBe(2);
            expect(rowDuringB.last_error_code).toBeNull();
            expect(rowDuringB.last_error_message).toBeNull();

            // Pass B still finishes and commits cleanly.
            releaseB.resolve();
            const batchB = await passB;
            expect(batchB.claimed).toBe(1);
            expect(batchB.completed).toBe(1);
            expect((await readCleanupRow(catalog, env.cmsSchema, item.cleanupId)).status).toBe("completed");

            // Also verify ordering deferral fail path uses ownerToken.
            const wsSandboxId = `sbx-ot-ws-${randomUUID().slice(0, 8)}`;
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandboxes
                    (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                     provider_id, profile_id, profile_revision, allocation_id, workspace_ref, compute_state, version)
                 VALUES ($1, 'aad:user-ot-ws', 'aad', 'user-ot-ws', 'shared', $2, 'prov-ot-2', 'prof-ot', 'r1', NULL, 'ws:ot-defer', 'deleting', 1)`,
                [wsSandboxId, `ws-ot-${wsSandboxId.slice(-6)}`],
            );
            const { rows: [wsRow] } = await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandbox_cleanup
                    (scope, sandbox_id, workspace_ref, release_payload, status, attempts, next_attempt_at)
                 VALUES ('workspace', $1, 'ws:ot-defer', $2::jsonb, 'pending', 0, now() - interval '10 seconds')
                 RETURNING cleanup_id`,
                [wsSandboxId, JSON.stringify({ sandboxId: wsSandboxId, workspaceRef: "ws:ot-defer", owner: { provider: "aad", subject: "user-ot-ws" }, ownerId: "aad:user-ot-ws", lifetime: "shared" })],
            );
            const wsCleanupId = Number(wsRow.cleanup_id);

            const deferEnteredA = deferred();
            const deferResolveA = deferred();
            const wsEnteredB = deferred();
            const wsReleaseB = deferred();
            let hasPendingCall = 0;

            const origHasPending = catalog.hasPendingToolsSandboxCleanupForSandbox.bind(catalog);
            catalog.hasPendingToolsSandboxCleanupForSandbox = async (sbxId, scopes) => {
                if (sbxId === wsSandboxId) {
                    hasPendingCall += 1;
                    if (hasPendingCall === 1) {
                        deferEnteredA.resolve();
                        return deferResolveA.promise;
                    }
                    return false;
                }
                return origHasPending(sbxId, scopes);
            };

            const wsProc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: () => undefined,
                listLocalProviderIds: () => [],
                workspaceProvider: {
                    releaseSandbox() {
                        wsEnteredB.resolve();
                        return wsReleaseB.promise;
                    },
                },
                leaseDurationMs: 60_000,
                releaseTimeoutMs: 10_000,
            });

            const wsPassA = wsProc.processOnce({ ownerToken: `${ownerA}-ws`, signal: testAbort.signal });
            await deferEnteredA.promise;
            await expireLease(catalog, env.cmsSchema, wsCleanupId);

            const wsPassB = wsProc.processOnce({ ownerToken: `${ownerB}-ws`, signal: testAbort.signal });
            await wsEnteredB.promise;

            // Pass A now gets told prerequisite is pending -> calls deferral fail with ownerA-ws.
            deferResolveA.resolve(true);
            await wsPassA;

            // Pass B's lease and attempts count must be untouched.
            const wsRowDuringB = await readCleanupRow(catalog, env.cmsSchema, wsCleanupId);
            expect(wsRowDuringB.status).toBe("in_progress");
            expect(wsRowDuringB.lease_owner).toBe(`${ownerB}-ws`);
            expect(Number(wsRowDuringB.attempts)).toBe(2);
            expect(wsRowDuringB.last_error_code).toBeNull();

            wsReleaseB.resolve({ ok: true });
            const wsBatchB = await wsPassB;
            expect(wsBatchB.completed).toBe(1);
            expect((await readCleanupRow(catalog, env.cmsSchema, wsCleanupId)).status).toBe("completed");
        } finally {
            testAbort.abort();
            await catalog.close();
        }
    });

    it("3. a late complete without reclaim commits when the row is still owned by the same ownerToken", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const testAbort = new AbortController();
        try {
            const item = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-ot-3", tag: "l1" });
            const ownerA = "pass:worker-1:run-3:exec-1:token-late";

            const enteredA = deferred();
            const releaseA = deferred();

            const provider = {
                id: "prov-ot-3",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                stop() {
                    enteredA.resolve();
                    return releaseA.promise;
                },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: (id) => (id === "prov-ot-3" ? provider : undefined),
                listLocalProviderIds: () => ["prov-ot-3"],
                leaseDurationMs: 60_000,
                releaseTimeoutMs: 10_000,
            });

            const passA = proc.processOnce({ ownerToken: ownerA, signal: testAbort.signal });
            await enteredA.promise;

            await expireLease(catalog, env.cmsSchema, item.cleanupId);

            const rowExpired = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowExpired.status).toBe("in_progress");
            expect(rowExpired.lease_owner).toBe(ownerA);
            expect(rowExpired.expired).toBe(true);

            // Nobody reclaimed it: late pass A's complete commits.
            releaseA.resolve();
            const batchA = await passA;
            expect(batchA.claimed).toBe(1);
            expect(batchA.completed).toBe(1);
            expect(batchA.failed).toBe(0);

            const rowFinal = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowFinal.status).toBe("completed");
            expect((await catalog.getToolsSandbox(item.sandboxId)).computeState).toBe("stopped");
        } finally {
            testAbort.abort();
            await catalog.close();
        }
    });

    it("4. renew after reclaim returns false and aborts the old pass's active item", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const testAbort = new AbortController();
        const allowRenewAfterReclaim = deferred();
        try {
            const wsSandboxId = `sbx-ot-renew-${randomUUID().slice(0, 8)}`;
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandboxes
                    (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                     provider_id, profile_id, profile_revision, allocation_id, workspace_ref, compute_state, version)
                 VALUES ($1, 'aad:user-ot-renew', 'aad', 'user-ot-renew', 'shared', $2, 'prov-ot-4', 'prof-ot', 'r1', NULL, 'ws:ot-renew', 'deleting', 1)`,
                [wsSandboxId, `ws-ren-${wsSandboxId.slice(-6)}`],
            );
            const { rows: [wsRow] } = await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandbox_cleanup
                    (scope, sandbox_id, workspace_ref, release_payload, status, attempts, next_attempt_at)
                 VALUES ('workspace', $1, 'ws:ot-renew', $2::jsonb, 'pending', 0, now() - interval '10 seconds')
                 RETURNING cleanup_id`,
                [wsSandboxId, JSON.stringify({ sandboxId: wsSandboxId, workspaceRef: "ws:ot-renew", owner: { provider: "aad", subject: "user-ot-renew" }, ownerId: "aad:user-ot-renew", lifetime: "shared" })],
            );
            const cleanupId = Number(wsRow.cleanup_id);
            const ownerA = "pass:worker-1:run-4:exec-1:token-a";
            const ownerB = "pass:worker-1:run-4:exec-2:token-b";

            const enteredA = deferred();
            const enteredB = deferred();
            const releaseB = deferred();
            const renewEvents = [];

            const origRenew = catalog.renewToolsSandboxCleanupLease.bind(catalog);
            catalog.renewToolsSandboxCleanupLease = async (cid, workerId, leaseDurationMs, now) => {
                // Hold any renewal until B has reclaimed the row so the reclaim ordering is deterministic.
                await allowRenewAfterReclaim.promise;
                const ok = await origRenew(cid, workerId, leaseDurationMs, now);
                renewEvents.push({ cleanupId: cid, workerId, ok });
                return ok;
            };

            let passASignalAborted = false;
            let passAAbortMessage = "";
            let callCount = 0;

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: () => undefined,
                listLocalProviderIds: () => [],
                workspaceProvider: {
                    releaseSandbox(req) {
                        callCount += 1;
                        if (callCount === 1) {
                            enteredA.resolve();
                            return new Promise((_resolve, reject) => {
                                req.signal?.addEventListener("abort", () => {
                                    passASignalAborted = true;
                                    passAAbortMessage = String(req.signal.reason?.message ?? req.signal.reason ?? "");
                                    reject(req.signal.reason ?? new Error("aborted"));
                                }, { once: true });
                            });
                        }
                        enteredB.resolve();
                        return releaseB.promise;
                    },
                },
                leaseDurationMs: 120, // renewEveryMs = 40 ms
                releaseTimeoutMs: 10_000,
            });

            const passA = proc.processOnce({ ownerToken: ownerA, signal: testAbort.signal });
            await enteredA.promise;

            await expireLease(catalog, env.cmsSchema, cleanupId);

            const passB = proc.processOnce({ ownerToken: ownerB, signal: testAbort.signal });
            await enteredB.promise;

            // Now let pass A's renewal execute against PostgreSQL: must return false and abort pass A.
            allowRenewAfterReclaim.resolve();
            const batchA = await withDeadline(passA, 6_000, "pass A should abort promptly when renew returns false after reclaim");
            expect(batchA.claimed).toBe(1);
            expect(batchA.completed).toBe(0);
            expect(passASignalAborted).toBe(true);
            expect(passAAbortMessage).toContain("Lost cleanup lease");
            expect(renewEvents.some((e) => e.workerId === ownerA && e.ok === false)).toBe(true);

            // Pass A's post-abort fail call must not touch pass B's active lease.
            const rowDuringB = await readCleanupRow(catalog, env.cmsSchema, cleanupId);
            expect(rowDuringB.status).toBe("in_progress");
            expect(rowDuringB.lease_owner).toBe(ownerB);
            expect(rowDuringB.last_error_code).toBeNull();

            // Pass B completes normally.
            releaseB.resolve({ ok: true });
            const batchB = await passB;
            expect(batchB.claimed).toBe(1);
            expect(batchB.completed).toBe(1);
            expect((await readCleanupRow(catalog, env.cmsSchema, cleanupId)).status).toBe("completed");
        } finally {
            testAbort.abort();
            allowRenewAfterReclaim.resolve();
            await catalog.close();
        }
    });

    it("5. omitting ownerToken preserves this._workerId as the lease_owner", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const item = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-ot-5", tag: "d1" });
            let observedOwner = null;

            const provider = {
                id: "prov-ot-5",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                async stop() {
                    const row = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
                    observedOwner = row.lease_owner;
                },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:default-compat",
                getProvider: (id) => (id === "prov-ot-5" ? provider : undefined),
                listLocalProviderIds: () => ["prov-ot-5"],
                leaseDurationMs: 60_000,
                releaseTimeoutMs: 10_000,
            });

            const batch = await proc.processOnce();
            expect(batch.claimed).toBe(1);
            expect(batch.completed).toBe(1);
            expect(observedOwner).toBe("worker:default-compat");
            expect((await readCleanupRow(catalog, env.cmsSchema, item.cleanupId)).status).toBe("completed");
        } finally {
            await catalog.close();
        }
    });

    it("6. an already-aborted signal or abort before claim resolves promptly without claiming or settling queued work", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const item = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-ot-6", tag: "ab1" });
            let claimCalls = 0;
            let releaseCalls = 0;

            const origClaim = catalog.claimToolsSandboxCleanupBatch.bind(catalog);
            catalog.claimToolsSandboxCleanupBatch = async (opts) => {
                claimCalls += 1;
                return origClaim(opts);
            };

            let listProfilesAction = async () => [];
            const provider = {
                id: "prov-ot-6",
                listProfiles: () => listProfilesAction(),
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                async stop() { releaseCalls += 1; },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: (id) => (id === "prov-ot-6" ? provider : undefined),
                listLocalProviderIds: () => ["prov-ot-6"],
                leaseDurationMs: 60_000,
                releaseTimeoutMs: 10_000,
            });

            // (a) Already-aborted signal before processOnce begins.
            const preAborted = new AbortController();
            preAborted.abort(new Error("cancelled before pass"));

            const batchPre = await withDeadline(
                proc.processOnce({ ownerToken: "pass:worker-1:run-6:exec-1:pre-abort", signal: preAborted.signal }),
                2_000,
                "processOnce with already-aborted signal",
            );
            expect(batchPre).toEqual({
                observed: 0,
                stopped: 0,
                claimed: 0,
                completed: 0,
                failed: 0,
                waiting: 0,
                deferred: 0,
                poisoned: 0,
            });
            expect(claimCalls).toBe(0);
            expect(releaseCalls).toBe(0);

            const rowAfterPre = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowAfterPre.status).toBe("pending");
            expect(rowAfterPre.lease_owner).toBeNull();
            expect(Number(rowAfterPre.attempts)).toBe(0);

            // (b) Signal aborts during pre-claim sweep step before claim runs.
            const midAbort = new AbortController();
            listProfilesAction = async () => {
                midAbort.abort(new Error("cancelled during sweep before claim"));
                return [];
            };

            const batchMid = await withDeadline(
                proc.processOnce({ ownerToken: "pass:worker-1:run-6:exec-2:mid-abort", signal: midAbort.signal }),
                2_000,
                "processOnce aborted before claim",
            );
            expect(batchMid).toEqual({
                observed: 0,
                stopped: 0,
                claimed: 0,
                completed: 0,
                failed: 0,
                waiting: 0,
                deferred: 0,
                poisoned: 0,
            });
            expect(claimCalls).toBe(0);
            expect(releaseCalls).toBe(0);

            const rowAfterMid = await readCleanupRow(catalog, env.cmsSchema, item.cleanupId);
            expect(rowAfterMid.status).toBe("pending");
            expect(rowAfterMid.lease_owner).toBeNull();
            expect(Number(rowAfterMid.attempts)).toBe(0);
        } finally {
            await catalog.close();
        }
    });

    it("7. processOnce reports non-zero observed and stopped counts alongside existing batch fields", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const home = mkdtempSync(join(tmpdir(), "ps-tsbx-ot-counts-"));
        let termSandboxId = null;
        let provider = null;
        try {
            const workDir = join(home, "term");
            mkdirSync(workDir, { recursive: true });
            provider = new SupervisedProcessToolsSandboxProvider({
                workspaceDirs: { "src:ot-term": workDir },
                supportsBackground: true,
                idleTimeoutSeconds: 60,
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);
            const authority = createCmsToolsSandboxAuthorityStore(catalog);
            const journal = createCmsManagedToolCallJournalStore(catalog);
            const writerLeases = createCmsCheckoutWriterLeaseStore(catalog);

            const owner = { provider: "entra", subject: "ot-counts-user", displayName: "OT Counts" };
            const sessId = randomUUID();
            await catalog.createSession(sessId, {
                owner,
                toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
                resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" },
            });
            const bind = await catalog.requireSessionSandboxBinding(sessId);
            termSandboxId = bind.sandboxId;

            const tools = [{ name: "spawn_tree", inputSchema: { type: "object" } }];
            const agentCat = {
                ref: "proc-runtime24:r1:ot-counts",
                digest: computeToolsSandboxCatalogDigest(tools),
                tools,
            };
            const ws = {
                workspaceRef: `ws:ot-term:${termSandboxId}`,
                revision: "wrev-ot",
                folders: [{ name: "work", sourceRef: "src:ot-term", checkoutRef: `chk:ot-term:${termSandboxId}`, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };

            const disp = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "w-ot-counts" });
            const jobTag = `ot-counts-${randomUUID().slice(0, 8)}`;
            const invokeRes = await disp.invoke({
                sessionId: sessId,
                role: "agent",
                callId: "ot-bg-1",
                turnId: "0.0",
                sourceCallId: "ot-s1",
                name: "spawn_tree",
                arguments: { mode: "leader_exit", jobTag, durationMs: 250 },
                executionClass: "write",
                catalog: agentCat,
                workspace: ws,
            });
            expect(invokeRes.jobTreeState).toBe("running");

            // Mark session completed while job runs so terminal stop waits for the observer.
            await catalog.updateSession(sessId, { state: "completed", orchestrationId: `session-${sessId}` });
            expect((await catalog.getToolsSandbox(termSandboxId))?.computeState).toBe("running");

            const deadline = Date.now() + 10_000;
            let exited = false;
            while (Date.now() < deadline) {
                const alive = await provider.observeJobTreeAlive(jobTag).catch(() => false);
                if (!alive) {
                    exited = true;
                    break;
                }
                await new Promise((r) => setTimeout(r, 60));
            }
            expect(exited).toBe(true);

            const clockMs = Date.now() + 5_000;
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                workerId: "worker:shared-node",
                getProvider: (id) => (id === provider.id ? provider : undefined),
                listLocalProviderIds: () => [provider.id],
                observeIntervalMs: 1_000,
                now: () => new Date(clockMs),
                endOfProgram: async () => "completed",
            });

            const batch = await proc.processOnce({ ownerToken: "pass:worker-1:run-7:exec-1:counts" });
            expect(batch.observed).toBe(1);
            expect(batch.stopped).toBe(1);
            expect(batch.claimed).toBe(1);
            expect(batch.completed).toBe(1);
            expect(batch.failed).toBe(0);
            expect(batch.deferred).toBe(0);
            expect(batch.poisoned).toBe(0);
            expect((await catalog.getToolsSandbox(termSandboxId))?.computeState).toBe("stopped");
        } finally {
            if (provider && termSandboxId) {
                const sb = await catalog.getToolsSandbox(termSandboxId).catch(() => null);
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
            }
            await catalog.close();
            rmSync(home, { recursive: true, force: true });
        }
    });
});
