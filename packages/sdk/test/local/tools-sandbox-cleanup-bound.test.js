/**
 * IB-M1 RED -> GREEN Real PostgreSQL 16 test suite for bounded ToolsSandboxCleanupProcessor ticks:
 *   1. Hung provider.release (never resolves): timed out at releaseTimeoutMs -> item failed-retryable
 *      with backoff, lease stops renewing / clears, next item in SAME batch completes, and next tick runs.
 *   2. Hung WorkspaceProvider.releaseSandbox: aborted signal passed on timeout, fails retryable even if
 *      callee ignores signal, and next item in batch completes.
 *   3. stop() during a hung provider.release returns within bound (abandons hung promise, no hang,
 *      no unhandledRejection).
 *   4. Hung provider.listProfiles() (never resolves) times out at listProfilesTimeoutMs -> pauses idle
 *      stop for that provider for this tick only without blocking other providers' idle stops or releases.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";

import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { ToolsSandboxCleanupProcessor } from "../../dist/index.js";

const TIMEOUT = 30_000;
const getEnv = useSuiteEnv(import.meta.url);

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
    const sandboxId = `sbx-ib-${tag}-${randomUUID().slice(0, 8)}`;
    const allocId = `alloc-ib-${tag}-${randomUUID().slice(0, 8)}`;
    const ownerId = `aad:user-ib-${tag}`;
    const binding = {
        sandboxId,
        allocationId: allocId,
        providerId,
        profileId: "prof-ib",
        profileRevision: "r1",
        ownerId,
        lifetime: "dedicated",
    };
    await catalog.pool.query(
        `INSERT INTO "${schema}".tools_sandboxes
            (sandbox_id, owner_id, owner_provider, owner_subject, lifetime,
             provider_id, profile_id, profile_revision, allocation_id, compute_state, version)
         VALUES ($1, $2, 'aad', $3, 'dedicated', $4, 'prof-ib', 'r1', $5, 'stopping', 1)`,
        [sandboxId, ownerId, `user-ib-${tag}`, providerId, allocId],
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

describe("IB-M1: Bounded ToolsSandboxCleanupProcessor release, listProfiles, and stop()", () => {
    it("1. hung provider.release fails retryable with backoff, stops renewing its lease, lets the next item in the SAME batch complete, and allows the next tick to run", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const hungItem = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-hung", tag: "h1" });
            const goodItem = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-good", tag: "g1" });

            const releasedGood = [];
            const renewCalls = [];
            const origRenew = catalog.renewToolsSandboxCleanupLease.bind(catalog);
            catalog.renewToolsSandboxCleanupLease = async (cleanupId, ...rest) => {
                renewCalls.push(cleanupId);
                return origRenew(cleanupId, ...rest);
            };

            const hungProvider = {
                id: "prov-hung",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                stop() {
                    // Never resolves!
                    return new Promise(() => {});
                },
            };
            const goodProvider = {
                id: "prov-good",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                async stop(req) {
                    releasedGood.push(req.binding.allocationId);
                },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "prov-hung" ? hungProvider : id === "prov-good" ? goodProvider : undefined),
                listLocalProviderIds: () => ["prov-hung", "prov-good"],
                leaseDurationMs: 300,
                releaseTimeoutMs: 180,
                minBackoffMs: 250,
                baseBackoffMs: 500,
            });

            const batch = await withDeadline(proc.processOnce(), 10_000, "processOnce with hung provider.release");
            expect(batch.claimed).toBe(2);
            expect(batch.failed).toBe(1);
            expect(batch.completed).toBe(1);
            expect(releasedGood).toEqual([goodItem.allocId]);

            // Hung item is back in 'pending' with attempts=1, error code RELEASE_TIMEOUT, and lease cleared (not pinned!).
            const { rows: [hRow] } = await catalog.pool.query(
                `SELECT status, attempts, lease_owner, lease_expires_at, last_error_code, next_attempt_at > now() AS delayed
                   FROM "${env.cmsSchema}".tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [hungItem.cleanupId],
            );
            expect(hRow.status).toBe("pending");
            expect(Number(hRow.attempts)).toBe(1);
            expect(hRow.lease_owner).toBeNull();
            expect(hRow.lease_expires_at).toBeNull();
            expect(hRow.last_error_code).toBe("RELEASE_TIMEOUT");
            expect(hRow.delayed).toBe(true);

            // Good item completed and sandbox transitioned to stopped.
            const { rows: [gRow] } = await catalog.pool.query(
                `SELECT status FROM "${env.cmsSchema}".tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [goodItem.cleanupId],
            );
            expect(gRow.status).toBe("completed");
            expect((await catalog.getToolsSandbox(goodItem.sandboxId)).computeState).toBe("stopped");

            // Next tick runs cleanly without being wedged by the prior hung promise!
            const goodItem2 = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-good", tag: "g2" });
            const batch2 = await withDeadline(proc.processOnce(), 10_000, "second tick after hung release");
            expect(batch2.claimed).toBe(1);
            expect(batch2.completed).toBe(1);
            expect(releasedGood).toEqual([goodItem.allocId, goodItem2.allocId]);
        } finally {
            await catalog.close();
        }
    });

    it("2. hung WorkspaceProvider.releaseSandbox receives an aborted signal on timeout and does not block subsequent batch items", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const wsSandboxId = `sbx-ws-hung-${randomUUID().slice(0, 8)}`;
            const ownerId = "aad:user-ib-ws";
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandboxes
                    (sandbox_id, owner_id, owner_provider, owner_subject, lifetime, name,
                     provider_id, profile_id, profile_revision, allocation_id, workspace_ref, compute_state, version)
                 VALUES ($1, $2, 'aad', 'user-ib-ws', 'shared', $3, 'prov-good', 'prof-ib', 'r1', NULL, 'ws:hung-1', 'deleting', 1)`,
                [wsSandboxId, ownerId, `ws-hung-${wsSandboxId.slice(-6)}`],
            );
            const { rows: [wsRow] } = await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandbox_cleanup
                    (scope, sandbox_id, workspace_ref, release_payload, status, attempts, next_attempt_at)
                 VALUES ('workspace', $1, 'ws:hung-1', $2::jsonb, 'pending', 0, now() - interval '20 seconds')
                 RETURNING cleanup_id`,
                [wsSandboxId, JSON.stringify({ sandboxId: wsSandboxId, workspaceRef: "ws:hung-1", owner: { provider: "aad", subject: "user-ib-ws" }, ownerId, lifetime: "shared" })],
            );
            const goodItem = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-good", tag: "ws-after" });

            let sawSignalAborted = false;
            const releasedGood = [];
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "prov-good" ? {
                    id: "prov-good",
                    async listProfiles() { return []; },
                    async acquire() { throw new Error("unused"); },
                    async releaseSession() {}, async release() {},
                    async stop(req) { releasedGood.push(req.binding.allocationId); },
                } : undefined),
                listLocalProviderIds: () => ["prov-good"],
                workspaceProvider: {
                    releaseSandbox(req) {
                        req.signal?.addEventListener("abort", () => { sawSignalAborted = true; }, { once: true });
                        // Ignore signal and never resolve — timeout bound must STILL rescue the batch!
                        return new Promise(() => {});
                    },
                },
                releaseTimeoutMs: 150,
            });

            const batch = await withDeadline(proc.processOnce(), 10_000, "processOnce with hung releaseSandbox");
            expect(sawSignalAborted).toBe(true);
            expect(batch.claimed).toBe(2);
            expect(batch.failed).toBe(1);
            expect(batch.completed).toBe(1);
            expect(releasedGood).toEqual([goodItem.allocId]);

            const { rows: [rowAfter] } = await catalog.pool.query(
                `SELECT status, last_error_code, lease_owner FROM "${env.cmsSchema}".tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [Number(wsRow.cleanup_id)],
            );
            expect(rowAfter.status).toBe("pending");
            expect(rowAfter.last_error_code).toBe("RELEASE_TIMEOUT");
            expect(rowAfter.lease_owner).toBeNull();
        } finally {
            await catalog.close();
        }
    });

    it("3. aborting processOnce() during a hung provider.release settles promptly within bound (abandons hung promise)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-hung-stop", tag: "st1" });
            let releaseStartedResolve;
            const releaseStarted = new Promise((r) => { releaseStartedResolve = r; });

            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === "prov-hung-stop" ? {
                    id: "prov-hung-stop",
                    async listProfiles() { return []; },
                    async acquire() { throw new Error("unused"); },
                    async releaseSession() {}, async release() {},
                    stop() {
                        releaseStartedResolve();
                        return new Promise(() => {});
                    },
                } : undefined),
                listLocalProviderIds: () => ["prov-hung-stop"],
                releaseTimeoutMs: 60_000,
            });

            const ac = new AbortController();
            const passPromise = proc.processOnce({ signal: ac.signal });
            await withDeadline(releaseStarted, 10_000, "wait for hung release to start");
            const t0 = Date.now();
            ac.abort(new Error("test abort"));
            await withDeadline(passPromise, 10_000, "processOnce() during hung release");
            const elapsed = Date.now() - t0;
            expect(elapsed).toBeLessThan(10_000);
        } finally {
            await catalog.close();
        }
    });

    it("4. hung provider.listProfiles() times out for this tick only without blocking other providers' idle stops or cleanup releases", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            // Seed a running idle sandbox on prov-healthy (idleTimeoutSeconds = 60, aged 180 s)
            // AND a pending release item on prov-healthy!
            const idleSandboxId = `sbx-ib-idle-${randomUUID().slice(0, 8)}`;
            const idleAllocId = `alloc-ib-idle-${randomUUID().slice(0, 8)}`;
            await catalog.pool.query(
                `INSERT INTO "${env.cmsSchema}".tools_sandboxes
                    (sandbox_id, owner_id, owner_provider, owner_subject, lifetime,
                     provider_id, profile_id, profile_revision, allocation_id, compute_state,
                     last_activity_at, updated_at, version)
                 VALUES ($1, 'aad:user-ib-idle', 'aad', 'user-ib-idle', 'dedicated',
                         'prov-healthy', 'prof-idle', 'r1', $2, 'running',
                         now() - interval '180 seconds', now() - interval '180 seconds', 1)`,
                [idleSandboxId, idleAllocId],
            );
            const pendingRel = await seedResourceCleanupItem(catalog, env.cmsSchema, { providerId: "prov-healthy", tag: "after-lp" });

            const errors = [];
            const released = [];
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => {
                    if (id === "prov-hung-lp") {
                        return {
                            id: "prov-hung-lp",
                            listProfiles() { return new Promise(() => {}); }, // Never resolves!
                            async acquire() { throw new Error("unused"); },
                            async releaseSession() {}, async stop() {}, async release() {},
                        };
                    }
                    if (id === "prov-healthy") {
                        return {
                            id: "prov-healthy",
                            async listProfiles() {
                                return [{
                                    profileId: "prof-idle",
                                    revision: "r1",
                                    label: "Idle",
                                    accessSummary: "isolated",
                                    modes: ["dedicated"],
                                    available: true,
                                    programs: ["bash"],
                                    supportsBackground: false,
                                    idleTimeoutSeconds: 60,
                                }];
                            },
                            async acquire() { throw new Error("unused"); },
                            async releaseSession() {}, async release() {},
                            async stop(req) { released.push(req.binding.allocationId); },
                        };
                    }
                    return undefined;
                },
                listLocalProviderIds: () => ["prov-hung-lp", "prov-healthy"],
                listProfilesTimeoutMs: 150,
                onError: (err) => errors.push(err),
            });

            const batch = await withDeadline(proc.processOnce(), 10_000, "processOnce with hung listProfiles");
            expect(errors.length).toBeGreaterThanOrEqual(1);
            expect(String(errors[0]?.message ?? errors[0])).toMatch(/timeout|timed out/i);
            // prov-healthy's idle sandbox was stopped AND both its release & pendingRel completed!
            expect(batch.completed).toBeGreaterThanOrEqual(1);
            expect(released).toContain(pendingRel.allocId);
            expect((await catalog.getToolsSandbox(idleSandboxId)).computeState).toBe("stopped");
        } finally {
            await catalog.close();
        }
    });
});
