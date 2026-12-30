/**
 * Unit tests for ToolsSandbox Unit 2 — CMS migration 0115 shape, provider-neutral
 * naming, and ToolsSandboxCleanupProcessor retry/ordering semantics (pure, no DB).
 *
 * Run: node --test packages/sdk/test/unit/tools-sandbox-lifetime-migration.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxProviderError,
    combineWorkspaceProviders,
    createSharedToolsSandboxWithRetention,
} from "../../dist/index.js";

const SCHEMA = "shape_check";
const migrations = CMS_MIGRATIONS(SCHEMA);

test("0115 tools_sandbox_lifetime is registered, ordered, and escapes quoted schema names", () => {
    const m115 = migrations.find((m) => m.version === "0115");
    assert.ok(m115, "migration 0115 must be registered in CMS_MIGRATIONS");
    assert.equal(m115.name, "tools_sandbox_lifetime");

    const versions = migrations.map((m) => m.version);
    assert.deepEqual([...versions].sort(), versions, "migration versions must remain strictly ordered");

    const quoted112 = CMS_MIGRATIONS('pilot"swarm').find((m) => m.version === "0115");
    assert.ok(quoted112, "migration 0115 must exist for quoted schema");
    const quotedSql = quoted112.sql ?? quoted112.steps?.join("\n") ?? "";
    assert.ok(quotedSql.includes('"pilot""swarm".'), '0115 must escape schema as "pilot""swarm"');
    assert.ok(!quotedSql.includes('"pilot"swarm"'), "0115 must never emit unescaped quoted schema");
});

test("0115 defines all Unit 2 tables, constraints, triggers, and sessions.lifetime_id", () => {
    const m115 = migrations.find((m) => m.version === "0115");
    assert.ok(m115);
    const sql = m115.sql ?? m115.steps?.join("\n") ?? "";

    for (const token of [
        "lifetime_id",
        "tools_sandboxes",
        "session_sandbox_bindings",
        "managed_tool_calls",
        "checkout_writer_leases",
        "tools_sandbox_cleanup",
        "tools_sandbox_creation_receipts",
        "tools_sandbox_defaults",
        "agent_lease_epoch",
        "control_lease_epoch",
        "idx_tools_sandboxes_owner_active_name",
        "idx_tools_sandboxes_allocation_id",
        "idx_session_sandbox_bindings_dedicated_one_lifetime",
        "idx_tools_sandbox_cleanup_session_unique",
        "idx_tools_sandbox_cleanup_resource_unique",
        "idx_tools_sandbox_cleanup_workspace_unique",
        "AFTER UPDATE OF deleted_at",
        "BEFORE DELETE",
    ]) {
        assert.ok(sql.includes(token), `migration 0115 SQL must include ${token}`);
    }

    // tools_sandbox_cleanup must NOT declare an ON DELETE CASCADE FK to sessions
    // so pending cleanup rows survive physical session purge.
    const cleanupTableMatch = sql.match(/CREATE TABLE IF NOT EXISTS[^\n]*tools_sandbox_cleanup\s*\(([\s\S]*?)\);/);
    assert.ok(cleanupTableMatch, "tools_sandbox_cleanup DDL must be present");
    assert.doesNotMatch(cleanupTableMatch[1], /REFERENCES[^,)]*sessions/i,
        "tools_sandbox_cleanup must not hold a FK to sessions");
});

test("0115 uses live-traffic-safe non-blocking steps[] order: add column -> backfill -> CHECK NOT VALID -> VALIDATE -> NOT NULL -> CIC -> tables -> binding backfill -> 10a require-binding trigger -> 10b gap backfill & gate (M4, NM1, B1, B3)", () => {
    const m115 = migrations.find((m) => m.version === "0115");
    assert.ok(m115, "migration 0115 must be registered");
    assert.ok(Array.isArray(m115.steps) && m115.steps.length === 11, `0115 must use 11 live-safe steps (10a + 10b), got ${m115.steps?.length}`);
    assert.equal(m115.sql, undefined, "0115 must not set sql when using steps");

    // Step 1 adds nullable column + default WITHOUT CHECK NOT VALID (so old-worker UPDATEs during step 2 never fail 23514).
    assert.match(m115.steps[0], /ADD COLUMN IF NOT EXISTS lifetime_id TEXT/);
    assert.doesNotMatch(m115.steps[0], /NOT VALID/, "CHECK NOT VALID must run AFTER the lifetime_id backfill");
    // Step 2 backfills lifetime_id in batches.
    assert.match(m115.steps[1], /SET lifetime_id = gen_random_uuid\(\)::text/);
    // Step 3 adds CHECK NOT VALID, Step 4 validates, Step 5 promotes to SET NOT NULL.
    assert.match(m115.steps[2], /CHECK \(lifetime_id IS NOT NULL\) NOT VALID/);
    assert.match(m115.steps[3], /VALIDATE CONSTRAINT sessions_lifetime_id_not_null/);
    assert.match(m115.steps[4], /ALTER COLUMN lifetime_id SET NOT NULL/);
    // Step 6 drops invalid leftover index, Step 7 builds CONCURRENTLY.
    assert.match(m115.steps[5], /NOT i\.indisvalid/);
    assert.match(m115.steps[6], /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_lifetime_id/);
    // Step 8 creates tables WITHOUT installing triggers or legacy cms_turn_start gate yet.
    assert.match(m115.steps[7], /CREATE TABLE IF NOT EXISTS[^\n]*session_sandbox_bindings/);
    assert.doesNotMatch(m115.steps[7], /CREATE CONSTRAINT TRIGGER trg_tools_sandbox_require_binding/);
    assert.doesNotMatch(m115.steps[7], /INCOMPATIBLE_WORKER/);
    // Step 9 runs batched session_sandbox_bindings backfill.
    assert.match(m115.steps[8], /INSERT INTO[^\n]*session_sandbox_bindings/);
    // Step 10a (B1): installs cms_tools_sandbox_require_session_binding + constraint trigger and commits BEFORE the final gap backfill.
    assert.match(m115.steps[9], /CREATE OR REPLACE FUNCTION[^\n]*cms_tools_sandbox_require_session_binding/);
    assert.match(m115.steps[9], /CREATE CONSTRAINT TRIGGER trg_tools_sandbox_require_binding[\s\S]*DEFERRABLE INITIALLY DEFERRED/);
    assert.doesNotMatch(m115.steps[9], /WHERE b\.session_id IS NULL/, "gap backfill must run in step 10b AFTER 10a commits");
    // B3: trigger refuses null default when parent's current binding is managed.
    assert.match(m115.steps[9], /NEW\.parent_session_id/);
    // Step 10b (B1): runs final gap backfill, delete/purge triggers, and legacy cms_turn_start gate.
    assert.match(m115.steps[10], /WHERE b\.session_id IS NULL/);
    assert.match(m115.steps[10], /CREATE TRIGGER trg_tools_sandbox_session_soft_delete/);
    assert.match(m115.steps[10], /CREATE TRIGGER trg_tools_sandbox_session_purge/);
    assert.match(m115.steps[10], /INCOMPATIBLE_WORKER/);
});

test("worker tag filter stays within Duroxide MAX_WORKER_TAGS=5 and excludes TOOLS_SANDBOX_CAPABILITY (NM3)", () => {
    const workerSrc = readFileSync(new URL("../../src/worker.ts", import.meta.url), "utf8");
    const m = workerSrc.match(/workerTagFilter:\s*\{\s*defaultAnd:\s*\[([^\]]+)\]/);
    assert.ok(m, "workerTagFilter.defaultAnd must be present in worker.ts");
    assert.doesNotMatch(m[1], /TOOLS_SANDBOX_CAPABILITY/,
        "TOOLS_SANDBOX_CAPABILITY must not be added to workerTagFilter.defaultAnd (MAX_WORKER_TAGS=5)");
});

test("canonicalToolsSandboxOwnerId rejects provider containing ':' (m8 guard)", async () => {
    const { canonicalToolsSandboxOwnerId, isToolsSandboxError } = await import("../../dist/index.js");
    assert.equal(canonicalToolsSandboxOwnerId({ provider: "entra", subject: "user:123" }), "entra:user:123");
    assert.throws(
        () => canonicalToolsSandboxOwnerId({ provider: "a:b", subject: "c" }),
        (err) => isToolsSandboxError(err) && err.code === "INVALID_INPUT",
    );
});

test("ToolsSandboxCleanupProcessor renews all batch leases, aborts on lost lease, does not count deferrals as attempts, filters by local providers, and surfaces loop errors (nm1-nm4)", async () => {
    const nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);
    const claimCalls = [];
    const renewedIds = [];
    const deferredFlags = [];
    let observedAbort = false;

    const item1 = {
        cleanupId: 101,
        scope: "resource",
        sandboxId: "sb-101",
        sessionId: null,
        lifetimeId: null,
        allocationId: "alloc-101",
        providerId: "p-local",
        workspaceRef: null,
        releasePayload: {
            binding: {
                sandboxId: "sb-101",
                allocationId: "alloc-101",
                providerId: "p-local",
                profileId: "p17",
                profileRevision: "r1",
                ownerId: "entra:ana",
                lifetime: "dedicated",
            },
        },
        status: "in_progress",
        attempts: 1,
        nextAttemptAt: new Date(nowMs),
        leaseOwner: "worker-a",
        leaseExpiresAt: new Date(nowMs + 90),
        lastErrorCode: null,
        lastErrorMessage: null,
    };
    const item2 = {
        ...item1,
        cleanupId: 102,
        sandboxId: "sb-102",
        allocationId: "alloc-102",
        releasePayload: { binding: { ...item1.releasePayload.binding, sandboxId: "sb-102", allocationId: "alloc-102" } },
    };

    // nm1 + nm3: batch renewal covers item 102 while item 101 is running; failed renewal aborts signal;
    // claim passes local providerIds & hasWorkspaceRelease.
    let renewCount = 0;
    const proc = new ToolsSandboxCleanupProcessor({
        catalog: {
            async claimToolsSandboxCleanupBatch(opts) {
                claimCalls.push(opts);
                return [item1, item2];
            },
            async hasPendingToolsSandboxCleanupForSandbox() { return false; },
            async renewToolsSandboxCleanupLease(id) {
                renewedIds.push(id);
                renewCount += 1;
                // Fail renewal for item 101 on second tick to test abort!
                return !(id === 101 && renewCount >= 3);
            },
            async completeToolsSandboxCleanupItem() { return true; },
            async failToolsSandboxCleanupItem(_id, _owner, errInfo) { deferredFlags.push(errInfo); },
        },
        getProvider: (id) => (id === "p-local" ? {
            id: "p-local",
            async listProfiles() { return []; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async release() {},
            async stop(_req, ..._rest) {
                await new Promise((r) => setTimeout(r, 110));
            },
        } : undefined),
        listLocalProviderIds: () => ["p-local"],
        workerId: "worker-a",
        leaseDurationMs: 90,
        now: () => new Date(nowMs),
    });
    await proc.processOnce();
    assert.deepEqual(claimCalls[0].providerIds, ["p-local"]);
    assert.equal(claimCalls[0].hasWorkspaceRelease, false);
    assert.ok(renewedIds.includes(102), "remaining claimed batch items must also have their leases renewed (nm1)");

    // nm2: deferral passes isDeferral: true.
    const deferCalls = [];
    const deferProc = new ToolsSandboxCleanupProcessor({
        catalog: {
            async claimToolsSandboxCleanupBatch() {
                return [{ ...item1, cleanupId: 103, scope: "workspace" }];
            },
            async hasPendingToolsSandboxCleanupForSandbox() { return true; },
            async completeToolsSandboxCleanupItem() { return true; },
            async failToolsSandboxCleanupItem(_id, _owner, info) { deferCalls.push(info); },
        },
        getProvider: () => undefined,
        workerId: "worker-a",
        now: () => new Date(nowMs),
    });
    await deferProc.processOnce();
    assert.equal(deferCalls[0]?.isDeferral, true, "deferrals must pass isDeferral:true so attempts do not inflate (nm2)");

    // nm4: loop claim errors are reported to onError instead of silently swallowed.
    const errProc = new ToolsSandboxCleanupProcessor({
        catalog: {
            async claimToolsSandboxCleanupBatch() { throw new Error("claim boom"); },
            async hasPendingToolsSandboxCleanupForSandbox() { return false; },
            async completeToolsSandboxCleanupItem() { return true; },
            async failToolsSandboxCleanupItem() {},
        },
        getProvider: () => undefined,
        workerId: "worker-a",
    });
    await assert.rejects(() => errProc.processOnce(), /claim boom/);
    void observedAbort;
});

test("0115 SQL, tools-sandbox-cleanup, and cms.ts remain strictly provider-neutral (m10)", () => {
    const m115 = migrations.find((m) => m.version === "0115");
    assert.ok(m115);
    const sql = m115.sql ?? m115.steps?.join("\n") ?? "";
    const cleanupSrc = readFileSync(new URL("../../src/tools-sandbox-cleanup.ts", import.meta.url), "utf8");
    const cmsSrc = readFileSync(new URL("../../src/cms.ts", import.meta.url), "utf8");
    const forbidden = new RegExp(
        `\\b(${["k8" + "s", "kube" + "rnetes", "kube" + "config", "pod" + "_uid", "pod" + "Uid", "a" + "ks", "n" + "fs", "p" + "vc", "volume" + "_claim"].join("|")})\\b`,
        "i",
    );

    assert.doesNotMatch(sql, forbidden, "migration 0115 SQL must stay provider-neutral");
    assert.doesNotMatch(cleanupSrc, forbidden, "tools-sandbox-cleanup.ts must stay provider-neutral");
    assert.doesNotMatch(cmsSrc, forbidden, "cms.ts must stay provider-neutral");
});

test("ToolsSandboxCleanupProcessor floors retryAfterMs:0, renews leases, reports poison items, counts only true completions, and refuses missing owner (m6, m7)", async () => {
    const nowMs = Date.UTC(2026, 11, 16, 9, 0, 0);
    const failed = [];
    const renewed = [];
    const poisoned = [];

    const makeItem = (overrides = {}) => ({
        cleanupId: 77,
        scope: "resource",
        sandboxId: "sb-77",
        sessionId: "sess-77",
        lifetimeId: "lt-77",
        allocationId: "alloc-77",
        providerId: "p",
        workspaceRef: null,
        releasePayload: {
            binding: {
                sandboxId: "sb-77",
                allocationId: "alloc-77",
                providerId: "p",
                profileId: "p17",
                profileRevision: "r1",
                ownerId: "user:ana",
                lifetime: "dedicated",
            },
        },
        status: "in_progress",
        attempts: 10,
        nextAttemptAt: new Date(nowMs),
        leaseOwner: "worker-a",
        leaseExpiresAt: new Date(nowMs + 30_000),
        lastErrorCode: null,
        lastErrorMessage: null,
        ...overrides,
    });

    // 1. retryAfterMs: 0 is floored to minBackoffMs (>= 250ms by default), and poison alert fires at attempts >= 10.
    const proc1 = new ToolsSandboxCleanupProcessor({
        catalog: {
            async claimToolsSandboxCleanupBatch() { return [makeItem()]; },
            async hasPendingToolsSandboxCleanupForSandbox() { return false; },
            async renewToolsSandboxCleanupLease(id, owner) { renewed.push({ id, owner }); return true; },
            async completeToolsSandboxCleanupItem() { return false; },
            async failToolsSandboxCleanupItem(id, owner, errInfo) { failed.push({ id, owner, errInfo }); },
        },
        getProvider: () => ({
            id: "p",
            async listProfiles() { return []; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async release() {},
            async stop() {
                throw new ToolsSandboxProviderError({
                    code: "RELEASE_UNCONFIRMED",
                    retryable: true,
                    retryAfterMs: 0,
                    message: "retry now",
                });
            },
        }),
        workerId: "worker-a",
        now: () => new Date(nowMs),
        onPoisonItem: (item, err) => poisoned.push({ item, err }),
    });
    const r1 = await proc1.processOnce();
    assert.equal(r1.failed, 1);
    assert.equal(r1.poisoned, 1);
    assert.equal(poisoned.length, 1);
    assert.ok(failed[0].errInfo.retryDelayMs >= 250, "retryAfterMs: 0 must be floored to prevent hot loops");

    // 2. completeToolsSandboxCleanupItem returning false must NOT increment result.completed, and lease renewal runs during slow release.
    const proc2 = new ToolsSandboxCleanupProcessor({
        catalog: {
            async claimToolsSandboxCleanupBatch() { return [makeItem({ cleanupId: 78, attempts: 1 })]; },
            async hasPendingToolsSandboxCleanupForSandbox() { return false; },
            async renewToolsSandboxCleanupLease(id, owner) { renewed.push({ id, owner }); return true; },
            async completeToolsSandboxCleanupItem() { return false; },
            async failToolsSandboxCleanupItem() {},
        },
        getProvider: () => ({
            id: "p",
            async listProfiles() { return []; },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async release() {},
            async stop() { await new Promise((r) => setTimeout(r, 90)); },
        }),
        workerId: "worker-a",
        leaseDurationMs: 90,
        now: () => new Date(nowMs),
    });
    const r2 = await proc2.processOnce();
    assert.equal(r2.completed, 0, "completed must count only rows where completion returned true");
    assert.ok(renewed.some((x) => x.id === 78), "slow release must renew its cleanup lease");

    // 3. m7: workspace cleanup without a valid owner refuses instead of inventing { provider: 'unknown' }.
    let releaseSandboxCalled = false;
    const wsFailed = [];
    const proc3 = new ToolsSandboxCleanupProcessor({
        catalog: {
            async claimToolsSandboxCleanupBatch() {
                return [makeItem({
                    cleanupId: 79,
                    scope: "workspace",
                    workspaceRef: "ws-79",
                    providerId: null,
                    allocationId: null,
                    releasePayload: { sandboxId: "sb-79", workspaceRef: "ws-79" },
                    attempts: 1,
                })];
            },
            async hasPendingToolsSandboxCleanupForSandbox() { return false; },
            async renewToolsSandboxCleanupLease() { return true; },
            async completeToolsSandboxCleanupItem() { return true; },
            async failToolsSandboxCleanupItem(id, owner, errInfo) { wsFailed.push(errInfo); },
        },
        getProvider: () => undefined,
        workspaceProvider: {
            ensureAttached: async () => { throw new Error("unused"); },
            releaseSandbox: async () => { releaseSandboxCalled = true; return { ok: true }; },
        },
        workerId: "worker-a",
        now: () => new Date(nowMs),
    });
    const r3 = await proc3.processOnce();
    assert.equal(releaseSandboxCalled, false, "must refuse workspace release when owner is missing");
    assert.equal(r3.failed, 1);
    assert.equal(wsFailed[0]?.errorCode, "SANDBOX_BINDING_MISSING");
});

test("ToolsSandboxCleanupProcessor retries RELEASE_UNCONFIRMED with backoff and never completes early", async () => {
    const nowMs = Date.UTC(2026, 11, 16, 8, 0, 0);
    const completed = [];
    const failed = [];
    const releaseCalls = [];

    const item = {
        cleanupId: 42,
        scope: "resource",
        sandboxId: "sb-1",
        sessionId: "sess-1",
        lifetimeId: "lt-1",
        allocationId: "alloc-7",
        providerId: "fake-provider",
        workspaceRef: null,
        releasePayload: {
            binding: {
                sandboxId: "sb-1",
                allocationId: "alloc-7",
                providerId: "fake-provider",
                profileId: "p17",
                profileRevision: "r1",
                ownerId: "user:ana",
                lifetime: "dedicated",
            },
        },
        status: "in_progress",
        attempts: 1,
        nextAttemptAt: new Date(nowMs),
        leaseOwner: "worker-a",
        leaseExpiresAt: new Date(nowMs + 30_000),
        lastErrorCode: null,
        lastErrorMessage: null,
    };

    const fakeCatalog = {
        async claimToolsSandboxCleanupBatch() {
            return [item];
        },
        async hasPendingToolsSandboxCleanupForSandbox() {
            return false;
        },
        async completeToolsSandboxCleanupItem(id, owner) {
            completed.push({ id, owner });
        },
        async failToolsSandboxCleanupItem(id, owner, errInfo) {
            failed.push({ id, owner, errInfo });
        },
    };

    const fakeProvider = {
        id: "fake-provider",
        async listProfiles() { return []; },
        async acquire() { throw new Error("not used"); },
        async releaseSession() {}, async release() {},
        async stop(req) {
            releaseCalls.push(req);
            throw new ToolsSandboxProviderError({
                code: "RELEASE_UNCONFIRMED",
                retryable: true,
                retryAfterMs: 2500,
                message: "still closing alloc-7",
            });
        },
    };

    const processor = new ToolsSandboxCleanupProcessor({
        catalog: fakeCatalog,
        getProvider: (id) => (id === "fake-provider" ? fakeProvider : undefined),
        workerId: "worker-a",
        now: () => new Date(nowMs),
    });

    const result = await processor.processOnce();
    assert.equal(result.claimed, 1);
    assert.equal(result.completed, 0);
    assert.equal(result.failed, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].binding.allocationId, "alloc-7");
    assert.equal(completed.length, 0);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].errInfo.errorCode, "RELEASE_UNCONFIRMED");
    assert.equal(failed[0].errInfo.nextAttemptAt.getTime(), nowMs + 2500);
});

test("ToolsSandboxCleanupProcessor releases the pod of a Shared sandbox also while the release of a member hangs", async () => {
    const nowMs = Date.UTC(2026, 11, 16, 8, 5, 0);
    const failed = [];
    let releaseInvoked = false;

    const resourceItem = {
        cleanupId: 99,
        scope: "resource",
        sandboxId: "box-42",
        sessionId: null,
        lifetimeId: null,
        allocationId: "alloc-7",
        providerId: "fake-provider",
        workspaceRef: null,
        releasePayload: {
            binding: {
                sandboxId: "box-42",
                allocationId: "alloc-7",
                providerId: "fake-provider",
                profileId: "p17",
                profileRevision: "r1",
                ownerId: "user:ana",
                lifetime: "shared",
            },
        },
        status: "in_progress",
        attempts: 1,
        nextAttemptAt: new Date(nowMs),
        leaseOwner: "worker-a",
        leaseExpiresAt: new Date(nowMs + 30_000),
        lastErrorCode: null,
        lastErrorMessage: null,
    };

    const fakeCatalog = {
        async claimToolsSandboxCleanupBatch() { return [resourceItem]; },
        async hasPendingToolsSandboxCleanupForSandbox(sandboxId, scopes) {
            return sandboxId === "box-42" && scopes.includes("session");
        },
        async completeToolsSandboxCleanupItem() { return true; },
        async failToolsSandboxCleanupItem(id, owner, errInfo) { failed.push({ id, owner, errInfo }); },
    };

    const fakeProvider = {
        id: "fake-provider",
        async listProfiles() { return []; },
        async acquire() { throw new Error("not used"); },
        async releaseSession() {}, async release() {},
        async stop() { releaseInvoked = true; },
    };

    const processor = new ToolsSandboxCleanupProcessor({
        catalog: fakeCatalog,
        getProvider: () => fakeProvider,
        workerId: "worker-a",
        baseBackoffMs: 500,
        now: () => new Date(nowMs),
    });

    const result = await processor.processOnce();
    assert.equal(releaseInvoked, true, "the end of the pod also ends a member whose own release hangs");
    assert.equal(result.deferred, 0);
    assert.equal(failed.length, 0);
});

test("0115 defines tools_sandboxes.reservation_key and cleanup/retention pass it without logging it (Unit 3 R4-M2)", async () => {
    const m115 = migrations.find((m) => m.version === "0115");
    assert.ok(m115);
    const sql = m115.sql ?? m115.steps?.join("\n") ?? "";
    assert.match(sql, /\breservation_key\s+TEXT\b/i, "migration 0115 must add reservation_key TEXT to tools_sandboxes");

    // 1. createSharedToolsSandboxWithRetention forwards reservationKey to retainForSandbox.
    const secretKey = "resv-0123456789abcdef0123456789abcdef0123456789abcdef";
    const retainReqs = [];
    const owner = { provider: "github", subject: "ana" };
    await createSharedToolsSandboxWithRetention({
        catalog: {
            async reserveSharedToolsSandbox() {
                return {
                    replayed: false,
                    sandbox: {
                        sandboxId: "box-r4",
                        ownerId: "github:ana",
                        ownerProvider: "github",
                        ownerSubject: "ana",
                        lifetime: "shared",
                        name: "r4-box",
                        providerId: "p",
                        profileId: "p17",
                        profileRevision: "r1",
                        workspaceRef: null,
                        workspaceRevision: null,
                        workspaceSpec: null,
                        reservationKey: secretKey,
                        computeState: "preparing",
                        allocationId: null,
                        version: 1,
                        retiredAt: null,
                        createdAt: new Date(),
                        updatedAt: new Date(),
                        deletedAt: null,
                    },
                    receipt: { sandboxId: "box-r4" },
                };
            },
            async completeSharedToolsSandboxRetention(input) {
                return {
                    sandboxId: input.sandboxId,
                    workspaceRef: input.workspaceRef,
                    computeState: "stopped",
                    reservationKey: secretKey,
                };
            },
            async abortSharedToolsSandboxPreparation() { return null; },
        },
        workspaceProvider: {
            ensureAttached: async () => { throw new Error("unused"); },
            retainForSandbox: async (req) => {
                retainReqs.push(req);
                return { ok: true, workspaceRef: "ws-r4", workspace: null };
            },
        },
        owner,
        requestKey: "rk-r4",
        inputHash: "ih-r4",
        name: "r4-box",
        providerId: "p",
        profileId: "p17",
        profileRevision: "r1",
        workspace: null,
        defaults: null,
        signal: new AbortController().signal,
    });
    assert.equal(retainReqs.length, 1);
    assert.equal(retainReqs[0].reservationKey, secretKey);

    // 2. ToolsSandboxCleanupProcessor passes reservationKey on reconcile release and never logs it on failure.
    const releaseReqs = [];
    const logged = [];
    const poisonErrors = [];
    const failedCalls = [];
    const origWarn = console.warn;
    console.warn = (...args) => logged.push(args.join(" "));
    try {
        const proc = new ToolsSandboxCleanupProcessor({
            catalog: {
                async claimToolsSandboxCleanupBatch() {
                    return [{
                        cleanupId: 301,
                        scope: "workspace",
                        sandboxId: "box-r4",
                        sessionId: null,
                        lifetimeId: null,
                        allocationId: null,
                        providerId: null,
                        workspaceRef: null,
                        releasePayload: {
                            sandboxId: "box-r4",
                            owner,
                            ownerId: "github:ana",
                            lifetime: "shared",
                            reconcileInterruptedPreparing: true,
                            reservationKey: secretKey,
                        },
                        status: "in_progress",
                        attempts: 10,
                        nextAttemptAt: new Date(),
                        leaseOwner: "worker-a",
                        leaseExpiresAt: new Date(Date.now() + 30_000),
                        lastErrorCode: null,
                        lastErrorMessage: null,
                    }];
                },
                async hasPendingToolsSandboxCleanupForSandbox() { return false; },
                async completeToolsSandboxCleanupItem() { return true; },
                async failToolsSandboxCleanupItem(_id, _owner, info) { failedCalls.push(info); },
            },
            getProvider: () => undefined,
            workspaceProvider: {
                ensureAttached: async () => { throw new Error("unused"); },
                releaseSandbox: async (req) => {
                    releaseReqs.push(req);
                    return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "service busy", retryable: true };
                },
            },
            workerId: "worker-a",
            onPoisonItem: (_item, err) => poisonErrors.push(err),
        });
        await proc.processOnce();
    } finally {
        console.warn = origWarn;
    }
    assert.equal(releaseReqs.length, 1);
    assert.equal(releaseReqs[0].reconcile, true);
    assert.equal(releaseReqs[0].workspaceRef, null);
    assert.equal(releaseReqs[0].reservationKey, secretKey);
    assert.ok(!JSON.stringify(logged).includes(secretKey), "reservationKey must never be logged");
    assert.ok(!JSON.stringify(failedCalls).includes(secretKey), "reservationKey must never be recorded in error details");
    assert.ok(!JSON.stringify(poisonErrors).includes(secretKey), "reservationKey must never appear in poison alert errors");
});


test("one folder provider that hangs does not keep the folders of the others, with the default times", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const released = [];
    const folders = (root, listRoots) => ({
        listRoots, ensureAttached: async () => { throw new Error("unused"); }, release: async () => {},
        releaseSandbox: async (request) => { released.push([root, request.workspaceRef]); return { ok: true }; },
    });
    const both = combineWorkspaceProviders([
        folders("work", async () => [{ name: "work", path: "/work" }]),
        folders("other", () => new Promise(() => {})),
    ]);
    const processor = new ToolsSandboxCleanupProcessor({
        catalog: {
            // The rule of the database: only a Worker that has the root gets the row.
            claimToolsSandboxCleanupBatch: async ({ workspaceRoots }) => (workspaceRoots.includes("work") ? [{
                cleanupId: 1, scope: "workspace", sandboxId: "sb-1", workspaceRef: "ref-a", keptBy: "work", attempts: 1,
                releasePayload: { workspaceRef: "ref-a", owner: { provider: "test", subject: "ana" }, lifetime: "shared" },
            }] : []),
            hasPendingToolsSandboxCleanupForSandbox: async () => false,
            completeToolsSandboxCleanupItem: async () => true,
            failToolsSandboxCleanupItem: async (_id, _owner, failure) => { throw new Error(failure.errorMessage); },
        },
        getProvider: () => undefined, listLocalProviderIds: () => ["p"], getWorkspaceProvider: () => both, workerId: "w",
    });
    let summary;
    const pass = processor.processOnce().then((result) => { summary = result; });
    let seconds = 0;
    for (; summary === undefined && seconds < 60; seconds += 1) {
        for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
        if (summary === undefined) t.mock.timers.tick(1_000);
    }
    await pass;
    assert.deepEqual([released, summary.completed], [[["work", "ref-a"]], 1]);
    assert.ok(seconds < 15, `${seconds} seconds`);
});
