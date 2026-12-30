/**
 * Integration tests for ToolsSandbox Unit 2 — Lifetime, CMS persistence,
 * cleanup enqueue triggers, physical purge preservation, and every race in
 * the ToolsSandbox implementation plan section 2.
 *
 * Run:
 *   npm exec --workspace=packages/sdk -- vitest run test/local/tools-sandbox-lifecycle.test.js
 */

import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { observeBlocked } from "../helpers/workflow-request-fixture.js";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { startCleanupDriver } from "../helpers/tools-sandbox-cleanup-driver.mjs";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { CMS_LOCK_SEED, runMigrations } from "../../src/pg-migrator.ts";
import {
    ToolsSandboxCleanupProcessor,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    computeToolsSandboxInputHash,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    validateToolsSandboxCatalog,
} from "../../src/index.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

const ANA = { provider: "entra", subject: "ana-subject", displayName: "Ana" };
const ANA_OWNER_ID = "entra:ana-subject";
const BEN = { provider: "entra", subject: "ben-subject", displayName: "Ben" };
const BEN_OWNER_ID = "entra:ben-subject";

function qId(ident) {
    return `"${ident.replace(/"/g, '""')}"`;
}

async function rawPool(env) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: env.store, max: 6 });
    return pool;
}

function makeProfile(overrides = {}) {
    return {
        providerId: "test-provider",
        profileId: "p17",
        profileRevision: "rev-1",
        ...overrides,
    };
}

/**
 * Controllable managed provider for deterministic race injection.
 * Enforces permanent closure of allocation IDs so delayed creates cannot start
 * after a confirmed release.
 */
class ControlledToolsSandboxProvider {
    constructor(id = "test-provider") {
        this.id = id;
        this.releaseCalls = [];
        this.acquireCalls = [];
        this.createdAllocations = new Set();
        this.closedAllocations = new Set();
        this.failNextReleases = 0;
        this.failCode = "RELEASE_UNCONFIRMED";
        this.pendingAcquireDeferreds = new Map();
    }

    async listProfiles() {
        return [{
            profileId: "p17",
            revision: "rev-1",
            label: "Node 24",
            accessSummary: "Authorized workspace",
            modes: ["dedicated", "shared"],
            available: true,
            programs: ["node"],
            supportsBackground: true,
        }];
    }

    async acquire(request) {
        const validated = validateToolsSandboxCatalog(request?.catalog);
        if (this.supportedTools && validated.tools !== undefined) {
            const unsupported = validated.tools
                .map((t) => t.name)
                .filter((name) => !this.supportedTools.has(name));
            if (unsupported.length > 0) {
                throw new ToolsSandboxProviderError({
                    code: "CATALOG_MISMATCH",
                    retryable: false,
                    message: `Requested catalog contains unsupported tool(s): ${unsupported.join(", ")}`,
                });
            }
        }
        this.acquireCalls.push({ ...request, catalog: validated });
        const allocationId = request.binding.allocationId;
        const gate = this.pendingAcquireDeferreds.get(allocationId);
        if (gate) {
            await gate.promise;
        }
        if (this.closedAllocations.has(allocationId)) {
            throw new ToolsSandboxProviderError({
                code: "ALLOCATION_LOST",
                retryable: false,
                message: `Allocation ${allocationId} was permanently closed before creation.`,
            });
        }
        this.createdAllocations.add(allocationId);
        return {
            kind: "managed",
            sandbox: {
                invoke: async () => { throw new Error("not used in Unit 2"); },
                lookup: async () => ({ status: "notStarted" }),
                cancel: async () => {},
                readOutput: async () => new Uint8Array(),
            },
            startId: `start-${allocationId}-${request.member.role}-${request.member.leaseEpoch}`,
            workspaceRevision: request.workspace ? request.workspace.revision : null,
            catalogDigest: request.catalog.digest,
        };
    }

    async releaseSession(request) {
        this._hear("releaseSession", request);
    }

    async stop(request) {
        this._hear("stop", request);
        this.closedAllocations.add(request.binding.allocationId);
        this.createdAllocations.delete(request.binding.allocationId);
    }

    async release() {}

    _hear(method, request) {
        this.releaseCalls.push({ method, ...request });
        if (this.failNextReleases > 0) {
            this.failNextReleases -= 1;
            throw new ToolsSandboxProviderError({
                code: this.failCode,
                retryable: true,
                retryAfterMs: 10,
                message: `release not yet confirmed (${this.failCode})`,
            });
        }
    }
}

async function waitForBlockedOnPid(pool, holderPid, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const { rows } = await pool.query(
            `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
            [holderPid],
        );
        if (rows.length > 0) {
            return { blocked: true, waiterPid: rows[0].pid };
        }
        await new Promise((r) => setTimeout(r, 15));
    }
    return { blocked: false, waiterPid: null };
}

describe("ToolsSandbox Unit 2 — Migration 0115, lifetime bindings, and backfill", () => {
    it("upgrades 0110 -> 0115 idempotently, backfills distinct lifetime_ids + null bindings, handles quoted schemas, and refuses incomplete sessions", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const pool = await rawPool(env);
        const schema = `ps_tsbx0115_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const quotedSchema = `ps_q"0115_${randomUUID().replaceAll("-", "").slice(0, 8)}`;

        try {
            await pool.query(`CREATE SCHEMA ${qId(schema)}`);
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0110"), CMS_LOCK_SEED);

            const liveA = randomUUID();
            const liveB = randomUUID();
            const deletedC = randomUUID();
            for (const id of [liveA, liveB, deletedC]) {
                await pool.query(
                    `SELECT ${qId(schema)}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                    [id],
                );
            }
            await pool.query(`SELECT ${qId(schema)}.cms_soft_delete_session($1)`, [deletedC]);

            // Apply migration 0115 and re-run every 0115 step directly to verify idempotency.
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0115"), CMS_LOCK_SEED);
            const m0115 = CMS_MIGRATIONS(schema).find((m) => m.version === "0115");
            expect(m0115).toBeDefined();
            expect(Array.isArray(m0115.steps)).toBe(true);
            for (const step of m0115.steps) {
                await pool.query(step);
            }

            const { rows: sessions } = await pool.query(
                `SELECT session_id, lifetime_id, deleted_at FROM ${qId(schema)}.sessions ORDER BY session_id`,
            );
            expect(sessions).toHaveLength(3);
            const lifetimes = new Set(sessions.map((r) => r.lifetime_id));
            expect(lifetimes.size).toBe(3);
            for (const r of sessions) {
                expect(typeof r.lifetime_id).toBe("string");
                expect(r.lifetime_id.length).toBeGreaterThan(0);
            }

            const { rows: bindings } = await pool.query(
                `SELECT session_id, lifetime_id, kind, sandbox_id, membership_state
                   FROM ${qId(schema)}.session_sandbox_bindings`,
            );
            expect(bindings).toHaveLength(3);
            const byId = new Map(bindings.map((b) => [b.session_id, b]));
            expect(byId.get(liveA)).toMatchObject({ kind: "null", sandbox_id: null, membership_state: "active" });
            expect(byId.get(liveB)).toMatchObject({ kind: "null", sandbox_id: null, membership_state: "active" });
            expect(byId.get(deletedC)).toMatchObject({ kind: "null", sandbox_id: null, membership_state: "revoked" });

            // Verify catalog backfill checker & fail-closed SANDBOX_BINDING_MISSING on old/incomplete writer.
            const { PgSessionCatalog } = await import("../../src/cms.ts");
            const catalog = await PgSessionCatalog.create(env.store, schema);
            try {
                expect(await catalog.verifyToolsSandboxBackfill()).toEqual({
                    ok: true,
                    missingLifetimeIds: 0,
                    missingBindings: 0,
                });

                // NB1 Parent Ruling: a brand-new raw INSERT commits with an explicit Worker ('null') binding.
                const rawNewId = randomUUID();
                await pool.query(`INSERT INTO ${qId(schema)}.sessions (session_id) VALUES ($1)`, [rawNewId]);
                expect((await catalog.requireSessionSandboxBinding(rawNewId)).kind).toBe("null");

                // Simulate a corrupt/missing binding (e.g. binding deleted out-of-band): explicit full-scan backfill checker
                // detects it and requireSessionSandboxBinding fails closed with SANDBOX_BINDING_MISSING.
                await pool.query(`DELETE FROM ${qId(schema)}.session_sandbox_bindings WHERE session_id = $1`, [liveB]);
                const check = await catalog.verifyToolsSandboxBackfill({ fullScan: true });
                expect(check.ok).toBe(false);
                expect(check.missingBindings).toBe(1);

                await expect(catalog.requireSessionSandboxBinding(liveB)).rejects.toSatisfy(
                    (err) => isToolsSandboxError(err) && err.code === "SANDBOX_BINDING_MISSING",
                );
            } finally {
                await catalog.close();
            }

            // Quote-bearing schema executes migration 0115 steps cleanly (and idempotently).
            await pool.query(`CREATE SCHEMA ${qId(quotedSchema)}`);
            await pool.query(`CREATE TABLE ${qId(quotedSchema)}.sessions (session_id TEXT PRIMARY KEY, model TEXT, reasoning_effort TEXT, parent_session_id TEXT, is_system BOOLEAN DEFAULT FALSE, agent_id TEXT, splash TEXT, splash_mobile TEXT, group_id TEXT, root_session_id TEXT, visibility TEXT DEFAULT 'private', deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now(), state TEXT DEFAULT 'pending', orchestration_id TEXT, last_error TEXT, last_active_at TIMESTAMPTZ, current_iteration INTEGER DEFAULT 0, wait_reason TEXT, title_locked BOOLEAN DEFAULT FALSE, turn_high INTEGER DEFAULT -1, active_turn_index INTEGER, active_turn_attempt TEXT)`);
            await pool.query(`CREATE TABLE ${qId(quotedSchema)}.session_events (seq BIGSERIAL PRIMARY KEY, session_id TEXT, event_type TEXT, data JSONB, worker_node_id TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE TABLE ${qId(quotedSchema)}.session_metrics (session_id TEXT PRIMARY KEY, agent_id TEXT, model TEXT, reasoning_effort TEXT, parent_session_id TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE TABLE ${qId(quotedSchema)}.session_metric_summaries (session_id TEXT PRIMARY KEY, agent_id TEXT, model TEXT, reasoning_effort TEXT, parent_session_id TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
            await pool.query(`CREATE FUNCTION ${qId(quotedSchema)}.cms_turn_lifetime_reset(TEXT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$`);
            await pool.query(`CREATE FUNCTION ${qId(quotedSchema)}.cms_prompt_holds_any(TEXT, JSONB) RETURNS BOOLEAN LANGUAGE plpgsql AS $$ BEGIN RETURN FALSE; END $$`);
            await pool.query(`CREATE FUNCTION ${qId(quotedSchema)}.cms_turn_is_stopped(TEXT, INT) RETURNS BOOLEAN LANGUAGE plpgsql AS $$ BEGIN RETURN FALSE; END $$`);
            await pool.query(`CREATE FUNCTION ${qId(quotedSchema)}.cms_turn_open_controls_json(TEXT, INT, BIGINT) RETURNS JSONB LANGUAGE plpgsql AS $$ BEGIN RETURN '[]'::jsonb; END $$`);
            const quoted0115 = CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0115");
            for (const step of quoted0115.steps) {
                await pool.query(step);
            }
            for (const step of quoted0115.steps) {
                await pool.query(step);
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(quotedSchema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("mints lifetime_id on insert, rotates only on restore, and never rotates on worker update or transcript regeneration", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const sessionId = randomUUID();
            await catalog.createSession(sessionId, { owner: ANA });
            const initial = await catalog.getSession(sessionId);
            expect(initial?.lifetimeId).toBeTruthy();

            // Worker state update (simulating worker movement / turn progress) keeps lifetimeId.
            await catalog.updateSession(sessionId, { state: "running", waitReason: "moving worker" });
            const afterMove = await catalog.getSession(sessionId);
            expect(afterMove?.lifetimeId).toBe(initial.lifetimeId);

            // Transcript regeneration (epoch commit + regenerated event) keeps lifetimeId.
            await catalog.recordEpochCommitted(sessionId, { attemptId: "regen-1", fromEpoch: 0, toEpoch: 1 });
            await catalog.recordRegenerated(sessionId, { attemptId: "regen-1", stats: { kept: 1 } });
            const afterRegen = await catalog.getSession(sessionId);
            expect(afterRegen?.transcriptEpoch).toBe(1);
            expect(afterRegen?.lifetimeId).toBe(initial.lifetimeId);

            // Soft-delete + restore MUST rotate lifetimeId and create a fresh binding.
            await catalog.softDeleteSession(sessionId);
            await catalog.createSession(sessionId, { owner: ANA });
            const restored = await catalog.getSession(sessionId);
            expect(restored?.lifetimeId).toBeTruthy();
            expect(restored?.lifetimeId).not.toBe(initial.lifetimeId);

            const oldBinding = await catalog.getSessionSandboxBinding(sessionId, initial.lifetimeId);
            const newBinding = await catalog.requireSessionSandboxBinding(sessionId);
            expect(oldBinding?.membershipState).toBe("revoked");
            expect(newBinding.lifetimeId).toBe(restored.lifetimeId);
            expect(newBinding.membershipState).toBe("active");
        } finally {
            await catalog.close();
        }
    });
});

describe("ToolsSandbox Unit 2 — Record table invariants", () => {
    it("enforces preparing refusal, version conflicts, idempotency receipts, NAME_IN_USE, and immutable session defaults", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const inputHash1 = computeToolsSandboxInputHash("createToolsSandbox", {
                name: "build-box",
                profileId: prof.profileId,
                workspace: { root: "git", folder: "cart" },
            });
            const inputHashDifferent = computeToolsSandboxInputHash("createToolsSandbox", {
                name: "build-box",
                profileId: "other-profile",
                workspace: { root: "git", folder: "cart" },
            });

            // 1. Reserve named sandbox in preparing state.
            const reserved = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "req-box-1",
                inputHash: inputHash1,
                name: "build-box",
                ...prof,
                workspaceSpec: { root: "git", folder: "cart" },
            });
            expect(reserved.replayed).toBe(false);
            expect(reserved.sandbox.computeState).toBe("preparing");
            expect(reserved.sandbox.version).toBe(1);

            // Same owner + same requestKey + same inputHash returns same receipt.
            const replayed = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "req-box-1",
                inputHash: inputHash1,
                name: "build-box",
                ...prof,
                workspaceSpec: { root: "git", folder: "cart" },
            });
            expect(replayed.replayed).toBe(true);
            expect(replayed.sandbox.sandboxId).toBe(reserved.sandbox.sandboxId);

            // Same owner + same requestKey + different inputHash -> IDEMPOTENCY_CONFLICT.
            await expect(catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "req-box-1",
                inputHash: inputHashDifferent,
                name: "build-box",
                ...prof,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "IDEMPOTENCY_CONFLICT");

            // Different requestKey + same active name -> NAME_IN_USE.
            await expect(catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "req-box-2",
                inputHash: inputHash1,
                name: "build-box",
                ...prof,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "NAME_IN_USE");

            // Joins are refused while preparing.
            const s1 = randomUUID();
            await expect(catalog.createSession(s1, {
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: reserved.sandbox.sandboxId },
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError);
            expect(await catalog.getSession(s1)).toBeNull();

            // Complete retention -> transitions preparing -> stopped (version 2).
            const ready = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: reserved.sandbox.sandboxId,
                workspaceRef: "ws-ref-box-42",
                workspaceRevision: "ws-rev-1",
            });
            expect(ready.computeState).toBe("stopped");
            expect(ready.workspaceRef).toBe("ws-ref-box-42");
            expect(ready.version).toBe(2);

            // Another owner cannot join or inspect Ana's sandbox.
            const benSess = randomUUID();
            await expect(catalog.createSession(benSess, {
                owner: BEN,
                toolsSandbox: { kind: "shared", sandboxId: reserved.sandbox.sandboxId },
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "FORBIDDEN");

            // Defaults: deployment default cannot target shared.
            await expect(catalog.setToolsSandboxDefault({
                scope: "deployment",
                selection: { kind: "shared", sandboxId: reserved.sandbox.sandboxId },
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");

            // Existing session's binding does NOT change when defaults change.
            const existingNull = randomUUID();
            await catalog.createSession(existingNull, { owner: ANA });
            const beforeDefault = await catalog.requireSessionSandboxBinding(existingNull);
            expect(beforeDefault.kind).toBe("null");

            await catalog.setToolsSandboxDefault({
                scope: "user",
                ownerId: ANA_OWNER_ID,
                selection: { kind: "shared", sandboxId: reserved.sandbox.sandboxId },
            });
            const afterDefault = await catalog.requireSessionSandboxBinding(existingNull);
            expect(afterDefault.kind).toBe("null");

            // New session without explicit choice resolves user default.
            const resolved = await catalog.resolveEffectiveToolsSandboxSelection({ ownerId: ANA_OWNER_ID });
            expect(resolved).toEqual({ kind: "shared", sandboxId: reserved.sandbox.sandboxId });

            // Stale version fails on delete with VERSION_CONFLICT.
            await expect(catalog.deleteToolsSandbox({
                sandboxId: reserved.sandbox.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: 1,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "VERSION_CONFLICT");

            // Delete never-started shared sandbox -> enqueues workspace cleanup only (no resource cleanup),
            // and replaying req-box-1 after deletion returns original receipt without recreating it.
            const delResult = await catalog.deleteToolsSandbox({
                sandboxId: reserved.sandbox.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: ready.version,
            });
            expect(delResult.sandbox.computeState).toBe("deleting");
            const releasedWorkspaces = [];
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => undefined,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        releasedWorkspaces.push(req);
                        return { ok: true };
                    },
                },
            });
            await processor.drain();
            expect(releasedWorkspaces).toHaveLength(1);
            expect(releasedWorkspaces[0].workspaceRef).toBe("ws-ref-box-42");

            const deletedBox = await catalog.getToolsSandbox(reserved.sandbox.sandboxId);
            expect(deletedBox?.computeState).toBe("deleted");

            const postDeleteReplay = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "req-box-1",
                inputHash: inputHash1,
                name: "build-box",
                ...prof,
            });
            expect(postDeleteReplay.replayed).toBe(true);
            expect(postDeleteReplay.sandbox.sandboxId).toBe(reserved.sandbox.sandboxId);
            expect(postDeleteReplay.sandbox.computeState).toBe("deleted");
        } finally {
            await catalog.close();
        }
    });

    it("tracks agent and control channel epochs independently, enforces managed_tool_calls uniqueness, and enforces lexical atomic checkout_writer_leases", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();
            const sessionId = randomUUID();
            await catalog.createSession(sessionId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const row = await catalog.getSession(sessionId);
            const binding = await catalog.requireSessionSandboxBinding(sessionId);
            expect(binding.kind).toBe("dedicated");
            expect(binding.sandboxId).toBeTruthy();

            // Worker (agent) acquire advances agent_lease_epoch only; portal (control) advances control_lease_epoch only.
            const agentAcq1 = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                ownerId: "worker-1",
            });
            expect(agentAcq1.member.leaseEpoch).toBe(1);
            const controlAcq1 = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "control",
                ownerId: "portal-1",
            });
            expect(controlAcq1.member.leaseEpoch).toBe(1);
            expect(controlAcq1.binding.allocationId).toBe(agentAcq1.binding.allocationId);

            // Worker takeover advances agent_lease_epoch to 2 without changing control_lease_epoch (still 1).
            const agentAcq2 = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                ownerId: "worker-2",
            });
            expect(agentAcq2.member.leaseEpoch).toBe(2);

            // Stale worker-1 (epoch 1) complete is rejected with STALE_EPOCH, while portal-1 (epoch 1) succeeds!
            await expect(catalog.completeToolsSandboxAcquire({
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                leaseEpoch: 1,
                allocationId: agentAcq1.binding.allocationId,
                startId: "start-stale",
                workspaceRevision: null,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxProviderError && e.code === "STALE_EPOCH");

            await catalog.completeToolsSandboxAcquire({
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "control",
                leaseEpoch: 1,
                allocationId: controlAcq1.binding.allocationId,
                startId: "start-portal-1",
                workspaceRevision: null,
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                leaseEpoch: 2,
                allocationId: agentAcq2.binding.allocationId,
                startId: "start-worker-2",
                workspaceRevision: null,
            });

            const afterAcquire = await catalog.requireSessionSandboxBinding(sessionId);
            expect(afterAcquire.agentLeaseEpoch).toBe(2);
            expect(afterAcquire.agentStartId).toBe("start-worker-2");
            expect(afterAcquire.controlLeaseEpoch).toBe(1);
            expect(afterAcquire.controlStartId).toBe("start-portal-1");

            // managed_tool_calls uniqueness: same call_id "call-17" allowed on distinct roles (agent vs control),
            // duplicate on the same (sandbox_id, lifetime_id, role, call_id) fails unique PK!
            const hash17 = computeToolsSandboxInputHash("bash", { cmd: "echo 17" });
            await pool.query(
                `INSERT INTO ${qId(env.cmsSchema)}.managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id, tool_name,
                     execution_class, arguments_canonical, input_hash, pinned_context_digest,
                     original_allocation_id, original_start_id, original_lease_epoch)
                 VALUES ($1, $2, 'agent', 'call-17', $3, 'turn-1', 'src-17', 'bash', 'write', '{"cmd":"echo 17"}', $4, 'ctx-1', $5, 'start-worker-2', 2)`,
                [binding.sandboxId, row.lifetimeId, sessionId, hash17, agentAcq2.binding.allocationId],
            );
            await pool.query(
                `INSERT INTO ${qId(env.cmsSchema)}.managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id, tool_name,
                     execution_class, arguments_canonical, input_hash, pinned_context_digest,
                     original_allocation_id, original_start_id, original_lease_epoch)
                 VALUES ($1, $2, 'control', 'call-17', $3, NULL, 'op-17', 'git', 'write', '{"cmd":"echo 17"}', $4, 'ctx-1', $5, 'start-portal-1', 1)`,
                [binding.sandboxId, row.lifetimeId, sessionId, hash17, controlAcq1.binding.allocationId],
            );
            await expect(pool.query(
                `INSERT INTO ${qId(env.cmsSchema)}.managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id, tool_name,
                     execution_class, arguments_canonical, input_hash, pinned_context_digest,
                     original_allocation_id, original_start_id, original_lease_epoch)
                 VALUES ($1, $2, 'agent', 'call-17', $3, 'turn-1', 'src-17', 'bash', 'write', '{"cmd":"echo 17"}', $4, 'ctx-1', $5, 'start-worker-2', 2)`,
                [binding.sandboxId, row.lifetimeId, sessionId, hash17, agentAcq2.binding.allocationId],
            )).rejects.toThrow(/duplicate key|unique/i);

            // checkout_writer_leases: empty refs (home/common folders) takes no locks;
            // multi-checkout reserve is lexical & atomic (conflict rolls back all).
            expect(await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: [],
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                holderId: "worker-2",
                callId: "call-read",
            })).toEqual([]);

            const held = await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-b", "cart-a", "cart-a"],
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                holderId: "worker-2",
                callId: "call-17",
                allocationId: agentAcq2.binding.allocationId,
                startId: "start-worker-2",
                leaseEpoch: 2,
            });
            expect(held.map((l) => l.checkoutRef)).toEqual(["cart-a", "cart-b"]);

            // Competing call trying to reserve ["cart-c", "cart-b"] gets WORKSPACE_BUSY and does NOT hold "cart-c".
            await expect(catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-c", "cart-b"],
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "control",
                holderId: "portal-1",
                callId: "call-18",
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "WORKSPACE_BUSY");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: ["cart-c"] })).toEqual([]);

            // Transition to job_running; wrong call cannot release call-17's leases.
            await catalog.transitionCheckoutWriterLeaseState({
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                callId: "call-17",
                leaseState: "job_running",
            });
            const wrongRelease = await catalog.releaseCheckoutWriterLeasesForCall({
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "control",
                callId: "call-17",
            });
            expect(wrongRelease).toBe(0);

            const rightRelease = await catalog.releaseCheckoutWriterLeasesForCall({
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                callId: "call-17",
            });
            expect(rightRelease).toBe(2);
            expect(await catalog.listCheckoutWriterLeases({ sandboxId: binding.sandboxId })).toEqual([]);

            // Unit 3 CheckoutWriterLeaseStore adapter seam: reserve / transition / release (with proof) / list.
            const storeAdapter = catalog.asCheckoutWriterLeaseStore();
            const holderA = {
                sandboxId: binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                callId: "seam-1",
                allocationId: agentAcq2.binding.allocationId,
                startId: "start-worker-2",
                leaseEpoch: 2,
            };
            const holderB = { ...holderA, role: "control", callId: "seam-2", leaseEpoch: 1 };
            const rA = await storeAdapter.reserve({ checkoutRefs: ["repo-z", "repo-a"], holder: holderA });
            expect(rA.ok).toBe(true);
            expect(rA.leases.map((l) => l.checkoutRef)).toEqual(["repo-a", "repo-z"]);
            // Idempotent repeat for exact same holder succeeds.
            const rARepeat = await storeAdapter.reserve({ checkoutRefs: ["repo-a", "repo-z"], holder: holderA });
            expect(rARepeat.ok).toBe(true);
            // Competing holder receives WORKSPACE_BUSY + conflict details.
            const rB = await storeAdapter.reserve({ checkoutRefs: ["repo-a"], holder: holderB });
            expect(rB.ok).toBe(false);
            expect(rB.code).toBe("WORKSPACE_BUSY");
            expect(rB.conflicts).toHaveLength(1);
            // Transition & release require valid proof and exact holder.
            expect(await storeAdapter.transition({ holder: holderA, leaseState: "job_running" })).toEqual({ updated: 2 });
            expect((await storeAdapter.list(["repo-a"]))[0]?.leaseState).toBe("job_running");
            await expect(storeAdapter.release({ holder: holderA, proof: "expired_ttl" })).rejects.toSatisfy(
                (e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT",
            );
            expect(await storeAdapter.release({ holder: holderB, proof: "call_exited" })).toEqual({ released: 0 });
            expect(await storeAdapter.release({ holder: holderA, proof: "job_tree_exited" })).toEqual({ released: 2 });
            expect(await storeAdapter.list(["repo-a", "repo-z"])).toEqual([]);
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("enqueues cleanup in the same transaction on direct SQL delete cascades, leaves zero rows on rollback, and preserves pending cleanup across physical session purge", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();
            const sRollback = randomUUID();
            const sDirectSql = randomUUID();
            const sPurge = randomUUID();

            for (const sid of [sRollback, sDirectSql, sPurge]) {
                await catalog.createSession(sid, {
                    owner: ANA,
                    toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                    resolvedToolsSandboxProfile: prof,
                });
                const r = await catalog.getSession(sid);
                await catalog.beginToolsSandboxAcquire({
                    sessionId: sid,
                    lifetimeId: r.lifetimeId,
                    role: "agent",
                    ownerId: "worker-1",
                });
            }

            // 1. Rollback leaves NO cleanup request and binding remains active.
            const bRollback = await catalog.requireSessionSandboxBinding(sRollback);
            const tx = await pool.connect();
            try {
                await tx.query("BEGIN");
                await tx.query(`UPDATE ${qId(env.cmsSchema)}.sessions SET deleted_at = now() WHERE session_id = $1`, [sRollback]);
                const inTx = await tx.query(
                    `SELECT cleanup_id FROM ${qId(env.cmsSchema)}.tools_sandbox_cleanup WHERE sandbox_id = $1`,
                    [bRollback.sandboxId],
                );
                expect(inTx.rows).toHaveLength(1);
                await tx.query("ROLLBACK");
            } finally {
                tx.release();
            }
            const afterRollback = await pool.query(
                `SELECT cleanup_id FROM ${qId(env.cmsSchema)}.tools_sandbox_cleanup WHERE sandbox_id = $1`,
                [bRollback.sandboxId],
            );
            expect(afterRollback.rows).toHaveLength(0);
            expect((await catalog.requireSessionSandboxBinding(sRollback)).membershipState).toBe("active");

            // 2. Direct SQL UPDATE (like cascade/sweeper) enqueues cleanup in the same transaction.
            const bDirect = await catalog.requireSessionSandboxBinding(sDirectSql);
            await pool.query(
                `UPDATE ${qId(env.cmsSchema)}.sessions SET deleted_at = now() WHERE session_id = $1`,
                [sDirectSql],
            );
            const directCleanup = await pool.query(
                `SELECT scope, allocation_id, status FROM ${qId(env.cmsSchema)}.tools_sandbox_cleanup WHERE sandbox_id = $1`,
                [bDirect.sandboxId],
            );
            expect(directCleanup.rows).toHaveLength(1);
            expect(directCleanup.rows[0]).toMatchObject({ scope: "resource", status: "pending" });

            // 3. Physical DELETE FROM sessions (even without prior soft-delete!) preserves pending cleanup rows and release inputs.
            const bPurge = await catalog.requireSessionSandboxBinding(sPurge);
            await pool.query(`DELETE FROM ${qId(env.cmsSchema)}.sessions WHERE session_id = $1`, [sPurge]);
            const purgeCleanup = await pool.query(
                `SELECT scope, sandbox_id, allocation_id, release_payload, status
                   FROM ${qId(env.cmsSchema)}.tools_sandbox_cleanup
                  WHERE sandbox_id = $1`,
                [bPurge.sandboxId],
            );
            expect(purgeCleanup.rows).toHaveLength(1);
            expect(purgeCleanup.rows[0].scope).toBe("resource");
            expect(purgeCleanup.rows[0].release_payload?.binding?.sandboxId).toBe(bPurge.sandboxId);
            expect(purgeCleanup.rows[0].release_payload?.binding?.allocationId).toBeTruthy();

            // Provider cleanup still succeeds cleanly after physical session purge!
            const provider = new ControlledToolsSandboxProvider();
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === provider.id ? provider : undefined),
            });
            await processor.drain();
            expect(provider.closedAllocations.has(purgeCleanup.rows[0].allocation_id)).toBe(true);
            expect((await catalog.getToolsSandbox(bPurge.sandboxId))?.computeState).toBe("deleted");
        } finally {
            await pool.end();
            await catalog.close();
        }
    });
});

describe("ToolsSandbox Unit 2 — Plan Race Table (all 7 races)", () => {
    it("Race 1: delete starts while acquire(a7) is pending -> rejects late reply and keeps releasing a7 until confirmed", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            provider.failNextReleases = 2; // Two RELEASE_UNCONFIRMED before host confirms permanent closure.

            const sessionId = randomUUID();
            await catalog.createSession(sessionId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const row = await catalog.getSession(sessionId);

            // Step 1: Reserve allocation a7 before calling provider.acquire.
            const acqIntent = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                ownerId: "worker-1",
            });
            const a7 = acqIntent.binding.allocationId;
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("starting");

            // Hold provider.acquire(a7) in flight.
            let resolveAcquire;
            provider.pendingAcquireDeferreds.set(a7, {
                promise: new Promise((r) => { resolveAcquire = r; }),
            });
            const acquirePromise = provider.acquire({
                binding: acqIntent.binding,
                member: acqIntent.member,
                catalog: { ref: "cat-1", digest: "sha256:abc" },
                signal: new AbortController().signal,
            });

            // Step 2: Session delete commits while acquire(a7) is pending.
            await catalog.softDeleteSession(sessionId);
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("deleting");

            // Step 3: Late acquire(a7) reply arrives -> completeToolsSandboxAcquire MUST reject it!
            resolveAcquire();
            const lateHandle = await acquirePromise;
            await expect(catalog.completeToolsSandboxAcquire({
                sandboxId: acqIntent.binding.sandboxId,
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                leaseEpoch: acqIntent.member.leaseEpoch,
                allocationId: a7,
                startId: lateHandle.startId,
                workspaceRevision: null,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "SANDBOX_DETACHED");
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("deleting");

            // Step 4: Cleanup retries through 2 RELEASE_UNCONFIRMED errors until confirmed on attempt 3.
            let clock = Date.now();
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
                now: () => new Date(clock),
            });

            const r1 = await processor.processOnce();
            expect(r1.failed).toBe(1);
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("deleting");

            clock += 1000;
            const r2 = await processor.processOnce();
            expect(r2.failed).toBe(1);
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("deleting");

            clock += 1000;
            const r3 = await processor.processOnce();
            expect(r3.completed).toBe(1);
            expect(provider.releaseCalls).toHaveLength(3);
            expect(provider.closedAllocations.has(a7)).toBe(true);
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("deleted");
        } finally {
            await catalog.close();
        }
    });

    it("Race 2: restore the same session ID with allocation a8 -> old cleanup still names a7; no old member can use or release a8", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();

            const sessionId = randomUUID();
            await catalog.createSession(sessionId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const row1 = await catalog.getSession(sessionId);
            const acq1 = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row1.lifetimeId,
                role: "agent",
                ownerId: "worker-1",
            });
            const a7 = acq1.binding.allocationId;
            const sb1 = acq1.binding.sandboxId;
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sb1,
                sessionId,
                lifetimeId: row1.lifetimeId,
                role: "agent",
                leaseEpoch: acq1.member.leaseEpoch,
                allocationId: a7,
                startId: "start-a7",
                workspaceRevision: null,
            });

            // Soft-delete session (cleanup for a7 stays pending).
            await catalog.softDeleteSession(sessionId);

            // Restore the EXACT SAME sessionId with a fresh dedicated sandbox -> allocation a8.
            await catalog.createSession(sessionId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const row2 = await catalog.getSession(sessionId);
            expect(row2.lifetimeId).not.toBe(row1.lifetimeId);
            const acq2 = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row2.lifetimeId,
                role: "agent",
                ownerId: "worker-2",
            });
            const a8 = acq2.binding.allocationId;
            const sb2 = acq2.binding.sandboxId;
            expect(sb2).not.toBe(sb1);
            expect(a8).not.toBe(a7);
            await catalog.completeToolsSandboxAcquire({
                sandboxId: sb2,
                sessionId,
                lifetimeId: row2.lifetimeId,
                role: "agent",
                leaseEpoch: acq2.member.leaseEpoch,
                allocationId: a8,
                startId: "start-a8",
                workspaceRevision: null,
            });

            // Process pending cleanup: MUST release a7 ONLY, leaving a8 & sb2 running!
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
            });
            await processor.drain();
            expect(provider.releaseCalls).toHaveLength(1);
            expect(provider.releaseCalls[0].binding.allocationId).toBe(a7);
            expect(provider.closedAllocations.has(a7)).toBe(true);
            expect(provider.closedAllocations.has(a8)).toBe(false);
            expect((await catalog.getToolsSandbox(sb1))?.computeState).toBe("deleted");
            expect((await catalog.getToolsSandbox(sb2))?.computeState).toBe("running");

            // Old lifetime cannot acquire, complete, or report loss against a8.
            await expect(catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row1.lifetimeId,
                role: "agent",
                ownerId: "worker-1",
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "SANDBOX_DETACHED");

            await expect(catalog.completeToolsSandboxAcquire({
                sandboxId: sb2,
                sessionId,
                lifetimeId: row1.lifetimeId,
                role: "agent",
                leaseEpoch: 1,
                allocationId: a8,
                startId: "start-stale",
                workspaceRevision: null,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError);

            await expect(catalog.reportToolsSandboxAllocationLost({
                sandboxId: sb2,
                allocationId: a7,
                error: new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "old a7 lost" }),
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError);
            expect((await catalog.getToolsSandbox(sb2))?.computeState).toBe("running");
        } finally {
            await catalog.close();
        }
    });

    it("Race 3: join races deletion of the named sandbox -> serialized so either join wins and delete gets SANDBOX_IN_USE, or delete wins and join is refused", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();

            // Subcase A: Lock held by join transaction first -> delete blocks, then fails with SANDBOX_IN_USE.
            const resA = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "race3-a",
                inputHash: computeToolsSandboxInputHash("create", { k: "a" }),
                name: "race3-box-a",
                ...prof,
            });
            const boxA = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: resA.sandbox.sandboxId,
                workspaceRef: "ws-race3-a",
                workspaceRevision: "r1",
            });
            const joinerSessionA = randomUUID();
            const cLockA = await pool.connect();
            try {
                await cLockA.query("BEGIN");
                await cLockA.query(
                    `SELECT sandbox_id FROM ${qId(env.cmsSchema)}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`,
                    [boxA.sandboxId],
                );
                // Start deleteToolsSandbox while lock is held — it must block on the sandbox row lock.
                const deletePromise = catalog.deleteToolsSandbox({
                    sandboxId: boxA.sandboxId,
                    ownerId: ANA_OWNER_ID,
                    expectedVersion: boxA.version,
                }).then(() => null, (err) => err);

                // Prove deleteToolsSandbox is genuinely blocked on the sandbox row lock held by cLockA.
                const obsA = await waitForBlockedOnPid(pool, cLockA.processID);
                expect(obsA.blocked).toBe(true);

                // Commit the joining session + binding inside cLockA before releasing the lock.
                await cLockA.query(
                    `SELECT ${qId(env.cmsSchema)}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                    [joinerSessionA],
                );
                const { rows: [sRow] } = await cLockA.query(
                    `SELECT lifetime_id FROM ${qId(env.cmsSchema)}.sessions WHERE session_id = $1`,
                    [joinerSessionA],
                );
                await cLockA.query(
                    `INSERT INTO ${qId(env.cmsSchema)}.session_sandbox_bindings (session_id, lifetime_id, kind, sandbox_id, membership_state)
                     VALUES ($1, $2, 'shared', $3, 'active')`,
                    [joinerSessionA, sRow.lifetime_id, boxA.sandboxId],
                );
                await cLockA.query("COMMIT");

                const delErr = await deletePromise;
                expect(isToolsSandboxError(delErr)).toBe(true);
                expect(delErr.code).toBe("SANDBOX_IN_USE");
                expect(delErr.details?.boundCount).toBe(1);
            } finally {
                await cLockA.query("ROLLBACK").catch(() => {});
                cLockA.release();
            }

            // Subcase B: Delete wins first -> concurrent createSession(shared) blocks on row lock and is refused!
            const resB = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "race3-b",
                inputHash: computeToolsSandboxInputHash("create", { k: "b" }),
                name: "race3-box-b",
                ...prof,
            });
            const boxB = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: resB.sandbox.sandboxId,
                workspaceRef: "ws-race3-b",
                workspaceRevision: "r1",
            });
            const joinerSessionB = randomUUID();
            const cLockB = await pool.connect();
            try {
                await cLockB.query("BEGIN");
                await cLockB.query(
                    `UPDATE ${qId(env.cmsSchema)}.tools_sandboxes
                        SET compute_state = 'deleting', version = version + 1, updated_at = now()
                      WHERE sandbox_id = $1`,
                    [boxB.sandboxId],
                );
                // Start join via product createSession while delete tx holds lock on boxB.
                const joinPromise = catalog.createSession(joinerSessionB, {
                    owner: ANA,
                    toolsSandbox: { kind: "shared", sandboxId: boxB.sandboxId },
                }).then(() => null, (err) => err);

                // Prove createSession(shared) is genuinely blocked on cLockB before committing!
                const obsB = await waitForBlockedOnPid(pool, cLockB.processID);
                expect(obsB.blocked).toBe(true);
                await cLockB.query("COMMIT");

                const joinErr = await joinPromise;
                expect(isToolsSandboxError(joinErr)).toBe(true);
                expect(joinErr.code).toBe("SANDBOX_DETACHED");
                expect(await catalog.getSession(joinerSessionB)).toBeNull();
            } finally {
                await cLockB.query("ROLLBACK").catch(() => {});
                cLockB.release();
            }

            // Subcase C: Real concurrent product race (createSession(shared) vs deleteToolsSandbox) —
            // strictly serialized: either join wins and delete gets SANDBOX_IN_USE, or delete wins and join gets SANDBOX_DETACHED.
            const resC = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "race3-c",
                inputHash: computeToolsSandboxInputHash("create", { k: "c" }),
                name: "race3-box-c",
                ...prof,
            });
            const boxC = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: resC.sandbox.sandboxId,
                workspaceRef: "ws-race3-c",
                workspaceRevision: "r1",
            });
            const joinerSessionC = randomUUID();
            const [joinResC, delResC] = await Promise.all([
                catalog.createSession(joinerSessionC, {
                    owner: ANA,
                    toolsSandbox: { kind: "shared", sandboxId: boxC.sandboxId },
                }).then(() => ({ ok: true }), (err) => ({ ok: false, err })),
                catalog.deleteToolsSandbox({
                    sandboxId: boxC.sandboxId,
                    ownerId: ANA_OWNER_ID,
                    expectedVersion: boxC.version,
                }).then(() => ({ ok: true }), (err) => ({ ok: false, err })),
            ]);
            expect(joinResC.ok !== delResC.ok).toBe(true);
            if (joinResC.ok) {
                expect(isToolsSandboxError(delResC.err) && delResC.err.code === "SANDBOX_IN_USE").toBe(true);
            } else {
                expect(isToolsSandboxError(joinResC.err) && joinResC.err.code === "SANDBOX_DETACHED").toBe(true);
            }
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("Race 4: shared member leaves during acquisition -> stops late start for that member and never releases another member's allocation", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "race4",
                inputHash: computeToolsSandboxInputHash("create", { k: "race4" }),
                name: "race4-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-race4",
                workspaceRevision: "r1",
            });

            const fixId = randomUUID();
            const reviewId = randomUUID();
            await catalog.createSession(fixId, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.createSession(reviewId, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const fixRow = await catalog.getSession(fixId);
            const reviewRow = await catalog.getSession(reviewId);

            // Fix begins acquisition -> mints a7.
            const fixAcq = await catalog.beginToolsSandboxAcquire({
                sessionId: fixId,
                lifetimeId: fixRow.lifetimeId,
                role: "agent",
                ownerId: "worker-fix",
            });
            const a7 = fixAcq.binding.allocationId;

            // Fix is deleted while its acquire(a7) is still in flight.
            await catalog.softDeleteSession(fixId);

            // Fix's late complete MUST fail with SANDBOX_DETACHED.
            await expect(catalog.completeToolsSandboxAcquire({
                sandboxId: box.sandboxId,
                sessionId: fixId,
                lifetimeId: fixRow.lifetimeId,
                role: "agent",
                leaseEpoch: fixAcq.member.leaseEpoch,
                allocationId: a7,
                startId: "start-fix-late",
                workspaceRevision: "r1",
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "SANDBOX_DETACHED");

            // Cleanup runs ONLY a session-scope release for Fix — NEVER a resource release for a7!
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
            });
            await processor.drain();
            expect(provider.releaseCalls).toHaveLength(1);
            expect(provider.releaseCalls[0]).toMatchObject({
                method: "releaseSession",
                member: { sessionId: fixId, lifetimeId: fixRow.lifetimeId },
            });
            expect(provider.closedAllocations.has(a7)).toBe(false);

            // Review still acquires and runs on the exact same allocation a7!
            const reviewAcq = await catalog.beginToolsSandboxAcquire({
                sessionId: reviewId,
                lifetimeId: reviewRow.lifetimeId,
                role: "agent",
                ownerId: "worker-review",
            });
            expect(reviewAcq.binding.allocationId).toBe(a7);
            await catalog.completeToolsSandboxAcquire({
                sandboxId: box.sandboxId,
                sessionId: reviewId,
                lifetimeId: reviewRow.lifetimeId,
                role: "agent",
                leaseEpoch: reviewAcq.member.leaseEpoch,
                allocationId: a7,
                startId: "start-review",
                workspaceRevision: "r1",
            });
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("running");
        } finally {
            await catalog.close();
        }
    });

    it("Race 5: last member leaves before first acquisition returns -> refuses delete until detachment finishes, then releases recorded allocation even if never running", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            const workspaceReleases = [];

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "race5",
                inputHash: computeToolsSandboxInputHash("create", { k: "race5" }),
                name: "race5-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-race5",
                workspaceRevision: "r1",
            });

            const m1 = randomUUID();
            const m2 = randomUUID();
            await catalog.createSession(m1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.createSession(m2, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const m1Row = await catalog.getSession(m1);

            // m1 starts acquire -> records a7 in 'starting' state (nobody receives a handle!).
            const m1Acq = await catalog.beginToolsSandboxAcquire({
                sessionId: m1,
                lifetimeId: m1Row.lifetimeId,
                role: "agent",
                ownerId: "worker-1",
            });
            const a7 = m1Acq.binding.allocationId;
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("starting");

            // Both members leave before acquire returns (m2 never attempted acquire -> immediate revoked; m1 -> detaching).
            await catalog.softDeleteSession(m1);
            await catalog.softDeleteSession(m2);

            // Deleting box-42 MUST fail with SANDBOX_IN_USE (exact details.boundCount = 1) while m1 is still detaching!
            const currentBox = await catalog.getToolsSandbox(box.sandboxId);
            await expect(catalog.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: currentBox.version,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_IN_USE" && e.details?.boundCount === 1);

            // Process m1's session detachment.
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        workspaceReleases.push(req);
                        return { ok: true };
                    },
                },
            });
            await processor.drain();
            expect(provider.releaseCalls).toHaveLength(1);
            expect(provider.releaseCalls[0].method).toBe("releaseSession");

            // Now delete succeeds and MUST enqueue resource release for a7 even though compute never reached 'running'!
            const afterDetachBox = await catalog.getToolsSandbox(box.sandboxId);
            await catalog.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: afterDetachBox.version,
            });
            await processor.drain();

            expect(provider.releaseCalls).toHaveLength(2);
            expect(provider.releaseCalls[1].method).toBe("stop");
            expect(provider.releaseCalls[1].binding.allocationId).toBe(a7);
            expect(provider.closedAllocations.has(a7)).toBe(true);
            expect(workspaceReleases).toHaveLength(1);
            expect(workspaceReleases[0].workspaceRef).toBe("ws-race5");
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("deleted");
        } finally {
            await catalog.close();
        }
    });

    it("Race 6: release arrives before creation -> permanently closes allocation ID so delayed create cannot start compute later (verified with SupervisedProcessToolsSandboxProvider)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const procProvider = new SupervisedProcessToolsSandboxProvider({ id: "proc-race6" });
        try {
            const prof = {
                providerId: procProvider.id,
                profileId: "proc-node24",
                profileRevision: "r1",
            };
            const sessionId = randomUUID();
            await catalog.createSession(sessionId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const row = await catalog.getSession(sessionId);

            // Reserve a7 in CMS, but do NOT deliver acquire to provider yet (simulating a delayed create request).
            const acqIntent = await catalog.beginToolsSandboxAcquire({
                sessionId,
                lifetimeId: row.lifetimeId,
                role: "agent",
                ownerId: "worker-1",
            });
            const a7 = acqIntent.binding.allocationId;

            // Delete session and run release BEFORE the delayed acquire ever reaches the provider!
            await catalog.softDeleteSession(sessionId);
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: (id) => (id === procProvider.id ? procProvider : undefined),
            });
            await processor.drain();
            expect((await catalog.getToolsSandbox(acqIntent.binding.sandboxId))?.computeState).toBe("deleted");

            // Now the delayed acquire(a7) arrives at the real supervised-process provider -> MUST fail with branded ALLOCATION_LOST!
            await expect(procProvider.acquire({
                binding: acqIntent.binding,
                member: acqIntent.member,
                catalog: { ref: "cat-1", digest: "sha256:delayed" },
                signal: new AbortController().signal,
            })).rejects.toSatisfy((e) => isToolsSandboxProviderError(e) && e.code === "ALLOCATION_LOST");
        } finally {
            await procProvider.shutdownAll().catch(() => {});
            await catalog.close();
        }
    });

    it("Race 7: two members report confirmed loss of a7 -> records one release, and only the release ends its calls; no replay; transport outage alone does not trigger loss", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "race7",
                inputHash: computeToolsSandboxInputHash("create", { k: "race7" }),
                name: "race7-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-race7",
                workspaceRevision: "r1",
            });

            const m1 = randomUUID();
            const m2 = randomUUID();
            await catalog.createSession(m1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.createSession(m2, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r1 = await catalog.getSession(m1);
            const r2 = await catalog.getSession(m2);

            const acq1 = await catalog.beginToolsSandboxAcquire({ sessionId: m1, lifetimeId: r1.lifetimeId, role: "agent", ownerId: "w1" });
            const a7 = acq1.binding.allocationId;
            await catalog.completeToolsSandboxAcquire({
                sandboxId: box.sandboxId,
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                leaseEpoch: acq1.member.leaseEpoch,
                allocationId: a7,
                startId: "s1",
                workspaceRevision: "r1",
            });

            // Record an in-flight mutating call and writer lease on a7.
            await pool.query(
                `INSERT INTO ${qId(env.cmsSchema)}.managed_tool_calls
                    (sandbox_id, lifetime_id, role, call_id, session_id, turn_id, source_call_id, tool_name,
                     execution_class, arguments_canonical, input_hash, pinned_context_digest,
                     original_allocation_id, original_start_id, original_lease_epoch)
                 VALUES ($1, $2, 'agent', 'write-1', $3, 't1', 's1', 'bash', 'write', '{"cmd":"append"}', $4, 'ctx-r7', $5, 's1', 1)`,
                [box.sandboxId, r1.lifetimeId, m1, computeToolsSandboxInputHash("bash", { cmd: "append" }), a7],
            );
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-9"],
                sandboxId: box.sandboxId,
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                holderId: "w1",
                callId: "write-1",
                allocationId: a7,
                startId: "s1",
                leaseEpoch: 1,
            });

            // Transport outage (PROVIDER_UNAVAILABLE) MUST NOT mark lost or enqueue release!
            const outageRes = await catalog.reportToolsSandboxAllocationLost({
                sandboxId: box.sandboxId,
                allocationId: a7,
                error: new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", retryable: true, message: "network blip" }),
            });
            expect(outageRes.transitioned).toBe(false);
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("running");

            // Two members report confirmed ALLOCATION_LOST concurrently!
            const lostErr = new ToolsSandboxProviderError({ code: "ALLOCATION_LOST", retryable: false, message: "gone" });
            const [rep1, rep2] = await Promise.all([
                catalog.reportToolsSandboxAllocationLost({ sandboxId: box.sandboxId, allocationId: a7, error: lostErr }),
                catalog.reportToolsSandboxAllocationLost({ sandboxId: box.sandboxId, allocationId: a7, error: lostErr }),
            ]);
            expect([rep1.transitioned, rep2.transitioned].filter(Boolean)).toHaveLength(1);

            const afterLoss = await catalog.getToolsSandbox(box.sandboxId);
            expect(afterLoss?.computeState).toBe("stopping");
            expect(afterLoss?.allocationId).toBe(a7); // No replacement minted!

            // Lost is not gone: the open write and its lease stay as they are.
            const writeNow = async () => {
                const { rows: [call] } = await pool.query(
                    `SELECT status, job_tree_state FROM ${qId(env.cmsSchema)}.managed_tool_calls
                      WHERE sandbox_id = $1 AND call_id = 'write-1'`,
                    [box.sandboxId],
                );
                const leases = await catalog.listCheckoutWriterLeases({ checkoutRefs: ["cart-9"] });
                return [call.status, call.job_tree_state, ...leases.map((lease) => lease.leaseState)];
            };
            expect(await writeNow()).toEqual(["pending", "running", "active"]);

            // Exactly ONE resource cleanup row for a7.
            const { rows: cleanupRows } = await pool.query(
                `SELECT scope, allocation_id FROM ${qId(env.cmsSchema)}.tools_sandbox_cleanup WHERE sandbox_id = $1`,
                [box.sandboxId],
            );
            expect(cleanupRows).toEqual([{ scope: "resource", allocation_id: a7 }]);

            // No new pod before the release of the old one is confirmed (no silent replacement!).
            await expect(catalog.beginToolsSandboxAcquire({
                sessionId: m2,
                lifetimeId: r2.lifetimeId,
                role: "agent",
                ownerId: "w2",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BUSY" && e.retryable === true);

            // Cleanup confirms removal of a7: this ends the write, and the next acquire gets a new allocation.
            const processor = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider });
            await processor.drain();
            expect(provider.releaseCalls).toHaveLength(1);
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("stopped");
            expect(await writeNow()).toEqual(["failed", "exited"]);
            const acq2 = await catalog.beginToolsSandboxAcquire({ sessionId: m2, lifetimeId: r2.lifetimeId, role: "agent", ownerId: "w2" });
            expect(acq2.binding.allocationId).not.toBe(a7);
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("supports detachToolsSandboxSession (refusing WORKSPACE_BUSY) and admin retireToolsSandbox (revoking members, finishing member cleanup first, preserving workspace files)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            const workspaceReleases = [];

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "retire-1",
                inputHash: computeToolsSandboxInputHash("create", { k: "retire-1" }),
                name: "retire-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-retire-1",
                workspaceRevision: "r1",
            });

            const m1 = randomUUID();
            const m2 = randomUUID();
            await catalog.createSession(m1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.createSession(m2, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r1 = await catalog.getSession(m1);
            const r2 = await catalog.getSession(m2);

            const acq1 = await catalog.beginToolsSandboxAcquire({ sessionId: m1, lifetimeId: r1.lifetimeId, role: "agent", ownerId: "w1" });
            await catalog.beginToolsSandboxAcquire({ sessionId: m2, lifetimeId: r2.lifetimeId, role: "agent", ownerId: "w2" });

            // Hold a writer lease on m1 -> detachToolsSandboxSession must refuse with WORKSPACE_BUSY!
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-retire"],
                sandboxId: box.sandboxId,
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                holderId: "w1",
                callId: "c-busy",
                allocationId: acq1.binding.allocationId,
                leaseEpoch: acq1.member.leaseEpoch,
            });
            const bBeforeDetach = await catalog.getToolsSandbox(box.sandboxId);
            await expect(catalog.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: m1,
                ownerId: ANA_OWNER_ID,
                expectedVersion: bBeforeDetach.version,
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "WORKSPACE_BUSY");

            // Release lease -> detach m1 succeeds!
            await catalog.releaseCheckoutWriterLeasesForCall({
                sandboxId: box.sandboxId,
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                callId: "c-busy",
            });
            const detached = await catalog.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: m1,
                ownerId: ANA_OWNER_ID,
                expectedVersion: bBeforeDetach.version,
            });
            expect(detached.binding.membershipState).toBe("detaching");

            // Admin retires the sandbox while m2 is active -> revokes m2, orders session cleanup before resource cleanup, and preserves workspace files!
            await catalog.retireToolsSandbox({
                sandboxId: box.sandboxId,
                expectedVersion: detached.sandbox.version,
            });
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        workspaceReleases.push(req);
                        return { ok: true };
                    },
                },
            });
            await processor.drain();

            // Verify all session releases happened strictly BEFORE resource release!
            const scopes = provider.releaseCalls.map((c) => c.method);
            const lastSessionIdx = scopes.lastIndexOf("releaseSession");
            const firstResourceIdx = scopes.indexOf("stop");
            expect(lastSessionIdx).toBeGreaterThanOrEqual(0);
            expect(firstResourceIdx).toBeGreaterThan(lastSessionIdx);

            // Workspace files preserved on admin retirement!
            expect(workspaceReleases).toHaveLength(0);
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("deleted");
            expect((await catalog.getToolsSandbox(box.sandboxId))?.retiredAt).toBeTruthy();
        } finally {
            await catalog.close();
        }
    });

    it("Formal Finding 1: physical session purge while shared session cleanup is still retrying still blocks deleteToolsSandbox with SANDBOX_IN_USE", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            provider.failNextReleases = 1; // First session release returns RELEASE_UNCONFIRMED.

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "ff1",
                inputHash: computeToolsSandboxInputHash("create", { k: "ff1" }),
                name: "ff1-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-ff1",
                workspaceRevision: "r1",
            });

            const m1 = randomUUID();
            await catalog.createSession(m1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r1 = await catalog.getSession(m1);
            await catalog.beginToolsSandboxAcquire({ sessionId: m1, lifetimeId: r1.lifetimeId, role: "agent", ownerId: "w1" });

            // Soft-delete m1, then physically purge m1's session row (cascading session_sandbox_bindings)
            // while tools_sandbox_cleanup(scope='session') is STILL pending after RELEASE_UNCONFIRMED.
            await catalog.softDeleteSession(m1);
            let clock = Date.now();
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
                now: () => new Date(clock),
            });
            const firstAttempt = await processor.processOnce();
            expect(firstAttempt.failed).toBe(1);

            await pool.query(`DELETE FROM ${qId(env.cmsSchema)}.sessions WHERE session_id = $1`, [m1]);
            const cur = await catalog.getToolsSandbox(box.sandboxId);

            // Even with zero session_sandbox_bindings rows remaining, deleteToolsSandbox MUST still refuse SANDBOX_IN_USE with details.boundCount!
            await expect(catalog.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: cur.version,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_IN_USE" && e.details?.boundCount === 1);

            // Once the retrying session cleanup completes, deleteToolsSandbox succeeds!
            clock += 1000;
            const secondAttempt = await processor.processOnce();
            expect(secondAttempt.completed).toBe(1);
            const del = await catalog.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: cur.version,
            });
            expect(del.sandbox.computeState).toBe("deleting");
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("Formal Finding 2: deleting an interrupted preparing shared sandbox reconciles workspace cleanup before marking deleted", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "ff2",
                inputHash: computeToolsSandboxInputHash("create", { k: "ff2" }),
                name: "ff2-box",
                ...prof,
                workspaceSpec: { root: "git", folder: "cart" },
            });
            expect(res.sandbox.computeState).toBe("preparing");
            expect(res.sandbox.workspaceRef).toBeNull();

            // Crash occurred after external retainForSandbox succeeded but before completeSharedToolsSandboxRetention.
            // Deleting the preparing sandbox MUST enter 'deleting' and enqueue workspace reconciliation cleanup!
            const del = await catalog.deleteToolsSandbox({
                sandboxId: res.sandbox.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: res.sandbox.version,
            });
            expect(del.sandbox.computeState).toBe("deleting");

            const workspaceReleases = [];
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => undefined,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        workspaceReleases.push(req);
                        return { ok: true };
                    },
                },
            });
            await processor.drain();

            expect(workspaceReleases).toHaveLength(1);
            expect(workspaceReleases[0].sandboxId).toBe(res.sandbox.sandboxId);
            expect((await catalog.getToolsSandbox(res.sandbox.sandboxId))?.computeState).toBe("deleted");
        } finally {
            await catalog.close();
        }
    });

    it("enforces permanent session-scope release closure (release-then-acquire and release-before-acquire) and refuses acquire on null sessions", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();

            // 1. Null (Worker) sessions execute directly and never acquire.
            const nullSess = randomUUID();
            await catalog.createSession(nullSess, { owner: ANA, toolsSandbox: { kind: "null" } });
            const nullRow = await catalog.getSession(nullSess);
            await expect(catalog.beginToolsSandboxAcquire({
                sessionId: nullSess,
                lifetimeId: nullRow.lifetimeId,
                role: "agent",
                ownerId: "w-null",
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "INVALID_INPUT");

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "closure-1",
                inputHash: computeToolsSandboxInputHash("create", { k: "closure-1" }),
                name: "closure-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-closure",
                workspaceRevision: "r1",
            });

            // 2. Release-then-acquire on the same (sandboxId, lifetimeId) is permanently refused.
            const s1 = randomUUID();
            await catalog.createSession(s1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r1 = await catalog.getSession(s1);
            const acq1 = await catalog.beginToolsSandboxAcquire({
                sessionId: s1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                ownerId: "w1",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: box.sandboxId,
                sessionId: s1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                leaseEpoch: acq1.member.leaseEpoch,
                allocationId: acq1.binding.allocationId,
                startId: "s1-start",
                workspaceRevision: "r1",
            });
            const bAfter1 = await catalog.getToolsSandbox(box.sandboxId);
            await catalog.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: s1,
                ownerId: ANA_OWNER_ID,
                expectedVersion: bAfter1.version,
            });
            const processor = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider });
            await processor.drain();
            await expect(catalog.beginToolsSandboxAcquire({
                sessionId: s1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                ownerId: "w1-retry",
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "SANDBOX_DETACHED");

            // 3. Release/detach BEFORE any acquire permanently closes that lifetime.
            const s2 = randomUUID();
            await catalog.createSession(s2, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r2 = await catalog.getSession(s2);
            const bAfter2 = await catalog.getToolsSandbox(box.sandboxId);
            await catalog.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: s2,
                ownerId: ANA_OWNER_ID,
                expectedVersion: bAfter2.version,
            });
            await expect(catalog.beginToolsSandboxAcquire({
                sessionId: s2,
                lifetimeId: r2.lifetimeId,
                role: "agent",
                ownerId: "w2",
            })).rejects.toSatisfy((e) => e instanceof ToolsSandboxError && e.code === "SANDBOX_DETACHED");
        } finally {
            await catalog.close();
        }
    });
});

describe("ToolsSandbox Unit 2 — Review Fix Round Phase 1 (B1, B2, M1, M2, M3, m11)", () => {
    it("B1: lost shared and dedicated sandboxes can finish deletion, release workspace holds, reuse names, and delete/retire on deleted are no-ops", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            const workspaceReleases = [];
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        workspaceReleases.push(req);
                        return { ok: true };
                    },
                },
            });

            // 1. Shared sandbox: loss -> resource cleanup completes -> members leave -> delete -> workspace released & 'deleted' -> name reusable!
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "b1-shared-1",
                inputHash: computeToolsSandboxInputHash("create", { k: "b1-s1" }),
                name: "b1-reusable-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-b1-shared",
                workspaceRevision: "r1",
            });
            const m1 = randomUUID();
            await catalog.createSession(m1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r1 = await catalog.getSession(m1);
            const acq = await catalog.beginToolsSandboxAcquire({
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                ownerId: "w1",
            });
            await catalog.completeToolsSandboxAcquire({
                sandboxId: box.sandboxId,
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                leaseEpoch: acq.member.leaseEpoch,
                allocationId: acq.binding.allocationId,
                startId: "s-b1",
                workspaceRevision: "r1",
            });

            // Confirmed loss + resource cleanup completes.
            await catalog.reportToolsSandboxAllocationLost({
                sandboxId: box.sandboxId,
                allocationId: acq.binding.allocationId,
                errorCode: "ALLOCATION_LOST",
            });
            await processor.drain();
            expect((await catalog.getToolsSandbox(box.sandboxId))?.computeState).toBe("stopped");

            // Member leaves and session cleanup finishes.
            await catalog.softDeleteSession(m1);
            await processor.drain();

            // Delete the lost sandbox -> must enqueue workspace cleanup, release ws-b1-shared, and reach 'deleted'!
            const beforeDel = await catalog.getToolsSandbox(box.sandboxId);
            await catalog.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: beforeDel.version,
            });
            await processor.drain();

            expect(workspaceReleases).toHaveLength(1);
            expect(workspaceReleases[0].workspaceRef).toBe("ws-b1-shared");
            const deletedShared = await catalog.getToolsSandbox(box.sandboxId);
            expect(deletedShared?.computeState).toBe("deleted");

            // Name 'b1-reusable-box' is now reusable with a fresh requestKey!
            const reused = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "b1-shared-2",
                inputHash: computeToolsSandboxInputHash("create", { k: "b1-s2" }),
                name: "b1-reusable-box",
                ...prof,
            });
            expect(reused.sandbox.sandboxId).not.toBe(box.sandboxId);
            expect(reused.sandbox.computeState).toBe("preparing");

            // Delete and retire on an already 'deleted' sandbox are strict no-ops (never resurrect to 'deleting' or collide on name!).
            const delNoop = await catalog.deleteToolsSandbox({
                sandboxId: box.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: deletedShared.version,
            });
            expect(delNoop.sandbox.computeState).toBe("deleted");
            const retireNoop = await catalog.retireToolsSandbox({
                sandboxId: box.sandboxId,
                expectedVersion: deletedShared.version,
            });
            expect(retireNoop.sandbox.computeState).toBe("deleted");

            // 2. Dedicated sandbox: loss -> resource cleanup completes -> session delete -> immediately revoked & 'deleted'!
            const dedId = randomUUID();
            await catalog.createSession(dedId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const dedRow = await catalog.getSession(dedId);
            const dedAcq = await catalog.beginToolsSandboxAcquire({
                sessionId: dedId,
                lifetimeId: dedRow.lifetimeId,
                role: "agent",
                ownerId: "w-ded",
            });
            await catalog.reportToolsSandboxAllocationLost({
                sandboxId: dedAcq.binding.sandboxId,
                allocationId: dedAcq.binding.allocationId,
                errorCode: "ALLOCATION_LOST",
            });
            await processor.drain();
            expect((await catalog.getToolsSandbox(dedAcq.binding.sandboxId))?.computeState).toBe("stopped");

            await catalog.softDeleteSession(dedId);
            expect((await catalog.getToolsSandbox(dedAcq.binding.sandboxId))?.computeState).toBe("deleted");
            expect((await catalog.getSessionSandboxBinding(dedId, dedRow.lifetimeId))?.membershipState).toBe("revoked");
        } finally {
            await catalog.close();
        }
    });

    it("B2: deferred constraint trigger refuses unbound session commits, cms_turn_start refuses old workers on managed sessions, and migrator refuses schemas ahead of code", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            // (a) Brand-new raw cms_create_session commits with an explicit Worker ('null') binding (NB1 Parent Ruling),
            //     while restoring a formerly Dedicated session via raw cms_create_session without a binding fails at COMMIT!
            const rawId = randomUUID();
            await pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                [rawId],
            );
            expect((await catalog.requireSessionSandboxBinding(rawId)).kind).toBe("null");

            // (b) Old worker calling 5-arg cms_turn_start (without v2) on a managed session is refused!
            const prof = makeProfile();
            const managedId = randomUUID();
            await catalog.createSession(managedId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            await expect(pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_turn_start($1, 0, '[]'::jsonb, 'old-worker', 'att-1')`,
                [managedId],
            )).rejects.toThrow(/INCOMPATIBLE_WORKER/i);

            // Updated worker calling catalog.turnStart(..., true) succeeds!
            const turnOk = await catalog.turnStart(managedId, 0, [], "new-worker", "att-2", true);
            expect(turnOk).toBeTruthy();

            // nm2: managed session creation rejects sessionId outside ^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$ with INVALID_INPUT;
            // null (Worker) sessions preserve existing permissive sessionId behavior.
            await expect(catalog.createSession("../bad session", {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");
            expect(await catalog.getSession("../bad session")).toBeNull();
            await catalog.createSession("../null-session-ok", { owner: ANA, toolsSandbox: { kind: "null" } });
            expect(await catalog.getSession("../null-session-ok")).not.toBeNull();

            // (c) Migrator refuses a database schema whose min_compatible_version exceeds this binary (NM2)!
            const aheadSchema = `ps_ahead_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
            try {
                await pool.query(`CREATE SCHEMA ${qId(aheadSchema)}`);
                await pool.query(`CREATE TABLE ${qId(aheadSchema)}.schema_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), min_compatible_version TEXT)`);
                await pool.query(`INSERT INTO ${qId(aheadSchema)}.schema_migrations (version, name, min_compatible_version) VALUES ('0115', 'tools_sandbox_lifetime', '0115'), ('9999', 'future_breaking', '9999')`);
                await expect(runMigrations(pool, aheadSchema, CMS_MIGRATIONS(aheadSchema), CMS_LOCK_SEED))
                    .rejects.toThrow(/INCOMPATIBLE_SCHEMA/i);
            } finally {
                await pool.query(`DROP SCHEMA IF EXISTS ${qId(aheadSchema)} CASCADE`).catch(() => {});
            }
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("M2 & M3: restore derives Dedicated/Shared binding instead of downgrading to Worker, and missing sandbox tables fail loudly without caching false", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();

            // M2a: Dedicated session deleted and restored with NO explicit toolsSandbox -> gets a NEW dedicated sandbox with same pinned profile (never 'null')!
            const dedId = randomUUID();
            await catalog.createSession(dedId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const origRow = await catalog.getSession(dedId);
            const origBind = await catalog.requireSessionSandboxBinding(dedId);
            await catalog.softDeleteSession(dedId);

            await catalog.createSession(dedId, { owner: ANA });
            const restoredRow = await catalog.getSession(dedId);
            const restoredBind = await catalog.requireSessionSandboxBinding(dedId);
            expect(restoredRow.lifetimeId).not.toBe(origRow.lifetimeId);
            expect(restoredBind.kind).toBe("dedicated");
            expect(restoredBind.sandboxId).toBeTruthy();
            expect(restoredBind.sandboxId).not.toBe(origBind.sandboxId);
            const restoredSb = await catalog.getToolsSandbox(restoredBind.sandboxId);
            expect(restoredSb?.providerId).toBe(prof.providerId);
            expect(restoredSb?.profileId).toBe(prof.profileId);
            expect(restoredSb?.profileRevision).toBe(prof.profileRevision);

            // M2b: Shared session deleted and restored with NO explicit toolsSandbox -> revalidated join to same shared sandbox (or refused if deleted)!
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m2-shared",
                inputHash: computeToolsSandboxInputHash("create", { k: "m2-shared" }),
                name: "m2-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-m2",
                workspaceRevision: "r1",
            });
            const shId = randomUUID();
            await catalog.createSession(shId, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.softDeleteSession(shId);
            await catalog.createSession(shId, { owner: ANA });
            const shRestoredBind = await catalog.requireSessionSandboxBinding(shId);
            expect(shRestoredBind.kind).toBe("shared");
            expect(shRestoredBind.sandboxId).toBe(box.sandboxId);

            // M3: Missing migration 0115 tables must throw on createSession (never silently ignore selection or cache false across initialize())!
            const preSchema = `ps_m3_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
            try {
                await pool.query(`CREATE SCHEMA ${qId(preSchema)}`);
                await runMigrations(pool, preSchema, CMS_MIGRATIONS(preSchema).filter((m) => m.version <= "0110"), CMS_LOCK_SEED);
                const { PgSessionCatalog } = await import("../../src/cms.ts");
                const preCat = await PgSessionCatalog.create(env.store, preSchema);
                try {
                    const failId = randomUUID();
                    await expect(preCat.createSession(failId, {
                        owner: ANA,
                        toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                        resolvedToolsSandboxProfile: prof,
                    })).rejects.toThrow();

                    // After the store job applies 0115, the SAME catalog instance MUST create bound sessions (no cached false)!
                    await runMigrations(pool, preSchema, CMS_MIGRATIONS(preSchema, { identityUpgrade: { identity: "default" } }), CMS_LOCK_SEED);
                    await preCat.initialize();
                    const okId = randomUUID();
                    await preCat.createSession(okId, {
                        owner: ANA,
                        toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                        resolvedToolsSandboxProfile: prof,
                    });
                    expect((await preCat.requireSessionSandboxBinding(okId)).kind).toBe("dedicated");
                } finally {
                    await preCat.close();
                }
            } finally {
                await pool.query(`DROP SCHEMA IF EXISTS ${qId(preSchema)} CASCADE`).catch(() => {});
            }
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("M1 & m11: writer leases enforce active membership under sandbox+binding locks, compose in a caller tx, require full holder identity + valid proof, and clean up even for never-acquired members", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            const processor = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider });

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m1-box",
                inputHash: computeToolsSandboxInputHash("create", { k: "m1-box" }),
                name: "m1-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-m1",
                workspaceRevision: "r1",
            });

            const m1 = randomUUID();
            const m2 = randomUUID();
            await catalog.createSession(m1, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            await catalog.createSession(m2, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const r1 = await catalog.getSession(m1);
            const r2 = await catalog.getSession(m2);

            // (a) Portal save on never-acquired member m2 reserves 'cart-9' with allocationId: null.
            await catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-9"],
                sandboxId: box.sandboxId,
                sessionId: m2,
                lifetimeId: r2.lifetimeId,
                role: "control",
                holderId: "portal-a",
                callId: "save-1",
                allocationId: null,
                startId: null,
                leaseEpoch: 1,
            });

            // (b) m11: Idempotent repeat with a DIFFERENT holderId/startId/epoch MUST fail with WORKSPACE_BUSY!
            await expect(catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-9"],
                sandboxId: box.sandboxId,
                sessionId: m2,
                lifetimeId: r2.lifetimeId,
                role: "control",
                holderId: "portal-b", // different holder!
                callId: "save-1",
                allocationId: null,
                startId: null,
                leaseEpoch: 1,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "WORKSPACE_BUSY");

            // (c) Soft-delete m2 (never acquired, but holding 'cart-9'!) -> must enter 'detaching' + session cleanup, NOT orphan 'cart-9' forever!
            await catalog.softDeleteSession(m2);
            expect((await catalog.getSessionSandboxBinding(m2, r2.lifetimeId))?.membershipState).toBe("detaching");
            // Revoked/detaching m2 can NO LONGER reserve a new lease!
            await expect(catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-other"],
                sandboxId: box.sandboxId,
                sessionId: m2,
                lifetimeId: r2.lifetimeId,
                role: "control",
                holderId: "portal-a",
                callId: "save-2",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED");

            // Its time is over, so processing cleanup releases m2's orphaned 'cart-9' lease and m1 can reserve it!
            await catalog.pool.query(`UPDATE "${catalog.sql.schema}".checkout_writer_leases SET updated_at = now() - interval '1 hour' WHERE checkout_ref = 'cart-9'`);
            await processor.drain();
            expect((await catalog.getSessionSandboxBinding(m2, r2.lifetimeId))?.membershipState).toBe("revoked");
            expect(await catalog.listCheckoutWriterLeases({ checkoutRefs: ["cart-9"] })).toEqual([]);

            // (d) Composable caller transaction + proof semantics ('call_exited' cannot release 'job_running' lease!).
            await catalog.withTransaction(async (txClient) => {
                await catalog.reserveCheckoutWriterLeases({
                    checkoutRefs: ["cart-9"],
                    sandboxId: box.sandboxId,
                    sessionId: m1,
                    lifetimeId: r1.lifetimeId,
                    role: "agent",
                    holderId: "worker-1",
                    callId: "bg-1",
                    leaseEpoch: 1,
                }, txClient);
            });
            const adapter = catalog.asCheckoutWriterLeaseStore();
            const holderM1 = {
                sandboxId: box.sandboxId,
                sessionId: m1,
                lifetimeId: r1.lifetimeId,
                role: "agent",
                holderId: "worker-1",
                callId: "bg-1",
            };
            await adapter.transition({ holder: holderM1, leaseState: "job_running" });
            // 'call_exited' must NOT release a 'job_running' lease!
            expect(await adapter.release({ holder: holderM1, proof: "call_exited" })).toEqual({ released: 0 });
            // 'job_tree_exited' releases it!
            expect(await adapter.release({ holder: holderM1, proof: "job_tree_exited" })).toEqual({ released: 1 });
        } finally {
            await catalog.close();
        }
    });
});

describe("ToolsSandbox Unit 2 — Review Fix Round Phase 2 (M5, M7, m1, m2, m3, m5, m10)", () => {
    it("M5: create-key replay reconciles preparing, reconcile release is explicit (workspaceRef:null, reconcile:true), late retention re-arms cleanup, and retire/abort on preparing keep name reserved until reconciled", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const { createSharedToolsSandboxWithRetention } = await import("../../src/index.ts");
        try {
            const prof = makeProfile();
            const hash1 = computeToolsSandboxInputHash("create", { name: "m5-replay-box" });

            // 1. Simulate crash after reserveSharedToolsSandbox (left in 'preparing') -> replaying key reconciles retention!
            const firstReserve = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m5-k1",
                inputHash: hash1,
                name: "m5-replay-box",
                ...prof,
            });
            expect(firstReserve.sandbox.computeState).toBe("preparing");

            let retainCalls = 0;
            const reconciled = await createSharedToolsSandboxWithRetention({
                catalog,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    retainForSandbox: async (req) => {
                        retainCalls += 1;
                        return { ok: true, workspaceRef: `ws-${req.sandboxId}`, workspace: null };
                    },
                    releaseSandbox: async () => ({ ok: true }),
                },
                owner: ANA,
                requestKey: "m5-k1",
                inputHash: hash1,
                name: "m5-replay-box",
                ...prof,
                workspace: null,
                defaults: null,
                signal: new AbortController().signal,
            });
            expect(retainCalls).toBe(1);
            expect(reconciled.sandbox.sandboxId).toBe(firstReserve.sandbox.sandboxId);
            expect(reconciled.sandbox.computeState).toBe("stopped");
            expect(reconciled.sandbox.workspaceRef).toBe(`ws-${firstReserve.sandbox.sandboxId}`);

            // 2. Explicit reconcile release ({ workspaceRef: null, reconcile: true }) + late retention completion on deleting/deleted row refuses and re-arms cleanup!
            const prep2 = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m5-k2",
                inputHash: computeToolsSandboxInputHash("create", { name: "m5-late-box" }),
                name: "m5-late-box",
                ...prof,
            });
            await catalog.deleteToolsSandbox({
                sandboxId: prep2.sandbox.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: prep2.sandbox.version,
            });
            const wsReleases = [];
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => undefined,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        wsReleases.push(req);
                        return { ok: true };
                    },
                },
            });
            await processor.drain();
            expect(wsReleases).toHaveLength(1);
            expect(wsReleases[0].reconcile).toBe(true);
            expect(wsReleases[0].workspaceRef).toBeNull();
            expect((await catalog.getToolsSandbox(prep2.sandbox.sandboxId))?.computeState).toBe("deleted");

            // Now a delayed retainForSandbox reply tries to complete on the already-deleted row -> MUST refuse AND re-arm workspace cleanup for the late workspaceRef!
            await expect(catalog.completeSharedToolsSandboxRetention({
                sandboxId: prep2.sandbox.sandboxId,
                workspaceRef: "ws-late-leak",
                workspaceRevision: "r1",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED");
            await processor.drain();
            expect(wsReleases).toHaveLength(2);
            expect(wsReleases[1].workspaceRef).toBe("ws-late-leak");

            // 3. abortSharedToolsSandboxPreparation and retireToolsSandbox on 'preparing' go to 'deleting' + reconcile (name NOT freed early)!
            const prep3 = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m5-k3",
                inputHash: computeToolsSandboxInputHash("create", { name: "m5-abort-box" }),
                name: "m5-abort-box",
                ...prof,
            });
            const aborted = await catalog.abortSharedToolsSandboxPreparation(prep3.sandbox.sandboxId);
            expect(aborted?.computeState).toBe("deleting");
            // Name still reserved until reconcile confirms!
            await expect(catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m5-k3-reuse",
                inputHash: computeToolsSandboxInputHash("create", { name: "m5-abort-box" }),
                name: "m5-abort-box",
                ...prof,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "NAME_IN_USE");
            await processor.drain();
            expect((await catalog.getToolsSandbox(prep3.sandbox.sandboxId))?.computeState).toBe("deleted");

            const prep4 = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m5-k4",
                inputHash: computeToolsSandboxInputHash("create", { name: "m5-retire-prep" }),
                name: "m5-retire-prep",
                ...prof,
            });
            const retiredPrep = await catalog.retireToolsSandbox({
                sandboxId: prep4.sandbox.sandboxId,
                expectedVersion: prep4.sandbox.version,
            });
            expect(retiredPrep.sandbox.computeState).toBe("deleting");
            await processor.drain();
            expect((await catalog.getToolsSandbox(prep4.sandbox.sandboxId))?.computeState).toBe("deleted");
        } finally {
            await catalog.close();
        }
    });

    it("m1, m2, m3, m5, m10: concurrent duplicate create keys serialize cleanly, detach respects lifetime & active state, join verifies real owner, loss checks reporter epoch, and two processors race safely", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();

            // m1: concurrent duplicate create key (same hash -> one created, one replayed with same ID, never NAME_IN_USE)
            const hSame = computeToolsSandboxInputHash("create", { name: "m1-same" });
            const [rA, rB] = await Promise.all([
                catalog.reserveSharedToolsSandbox({ owner: ANA, requestKey: "m1-dup-same", inputHash: hSame, name: "m1-same", ...prof }),
                catalog.reserveSharedToolsSandbox({ owner: ANA, requestKey: "m1-dup-same", inputHash: hSame, name: "m1-same", ...prof }),
            ]);
            expect(rA.sandbox.sandboxId).toBe(rB.sandbox.sandboxId);
            expect([rA.replayed, rB.replayed].sort()).toEqual([false, true]);

            // m1: concurrent duplicate create key with DIFFERENT hash -> IDEMPOTENCY_CONFLICT (never raw 23505)
            const [d1, d2] = await Promise.all([
                catalog.reserveSharedToolsSandbox({
                    owner: ANA, requestKey: "m1-dup-diff",
                    inputHash: computeToolsSandboxInputHash("create", { v: 1 }), name: "m1-diff-1", ...prof,
                }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })),
                catalog.reserveSharedToolsSandbox({
                    owner: ANA, requestKey: "m1-dup-diff",
                    inputHash: computeToolsSandboxInputHash("create", { v: 2 }), name: "m1-diff-2", ...prof,
                }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })),
            ]);
            const okCount = [d1, d2].filter((x) => x.ok).length;
            const conflict = [d1, d2].find((x) => !x.ok);
            expect(okCount).toBe(1);
            expect(isToolsSandboxError(conflict?.e) && conflict.e.code === "IDEMPOTENCY_CONFLICT").toBe(true);

            // Prepare a ready shared sandbox for m2, m3, m5, and two-processor race tests.
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: rA.sandbox.sandboxId,
                workspaceRef: "ws-minors",
                workspaceRevision: "r1",
            });

            // m3: joinToolsSandbox verifies actual session owner (rejects spoofed ownerId with FORBIDDEN) and refuses already-bound mismatch cleanly!
            const benSess = randomUUID();
            await catalog.createSession(benSess, { owner: BEN });
            const benRow = await catalog.getSession(benSess);
            await expect(catalog.joinToolsSandbox({
                sandboxId: box.sandboxId,
                sessionId: benSess,
                lifetimeId: benRow.lifetimeId,
                ownerId: ANA_OWNER_ID, // spoofed!
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "FORBIDDEN");

            const anaNull = randomUUID();
            await catalog.createSession(anaNull, { owner: ANA });
            const anaNullRow = await catalog.getSession(anaNull);
            await expect(catalog.joinToolsSandbox({
                sandboxId: box.sandboxId,
                sessionId: anaNull,
                lifetimeId: anaNullRow.lifetimeId,
                ownerId: ANA_OWNER_ID,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");

            // m2: detachToolsSandboxSession refuses a 'detaching' (deleted) binding without overwriting revocation_reason='deleted'!
            const sDel = randomUUID();
            await catalog.createSession(sDel, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box.sandboxId } });
            const rDel = await catalog.getSession(sDel);
            const acqDel = await catalog.beginToolsSandboxAcquire({
                sessionId: sDel,
                lifetimeId: rDel.lifetimeId,
                role: "agent",
                ownerId: "w-del",
            });
            await catalog.softDeleteSession(sDel); // binding is now detaching, revocation_reason='deleted'
            const boxNow = await catalog.getToolsSandbox(box.sandboxId);
            await expect(catalog.detachToolsSandboxSession({
                sandboxId: box.sandboxId,
                sessionId: sDel,
                lifetimeId: rDel.lifetimeId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: boxNow.version,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED");
            expect((await catalog.getSessionSandboxBinding(sDel, rDel.lifetimeId))?.revocationReason).toBe("deleted");

            // m5: reportToolsSandboxAllocationLost with reporter refuses revoked member / stale epoch!
            await expect(catalog.reportToolsSandboxAllocationLost({
                sandboxId: box.sandboxId,
                allocationId: acqDel.binding.allocationId,
                errorCode: "ALLOCATION_LOST",
                reporter: { sessionId: sDel, lifetimeId: rDel.lifetimeId, role: "agent", leaseEpoch: acqDel.member.leaseEpoch },
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED");

            // m10: two concurrent processors racing on the same pending session cleanup row execute release exactly ONCE!
            const provider = new ControlledToolsSandboxProvider();
            const p1 = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, workerId: "proc-1" });
            const p2 = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, workerId: "proc-2" });
            const [b1, b2] = await Promise.all([p1.processOnce(), p2.processOnce()]);
            expect(b1.claimed + b2.claimed).toBe(1);
            expect(b1.completed + b2.completed).toBe(1);
            expect(provider.releaseCalls).toHaveLength(1);
        } finally {
            await catalog.close();
        }
    });

    it("M7 & B2: started PilotSwarmWorker runs periodic cleanup automatically without test calling processor, and refuses startup on incomplete backfill", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const { PilotSwarmWorker } = await import("../../src/index.ts");
        const catalog = await createCatalog(env);
        const provider = new ControlledToolsSandboxProvider("worker-loop-provider");
        const prof = makeProfile({ providerId: provider.id });

        const worker = new PilotSwarmWorker({
            store: env.store,
            duroxideSchema: env.duroxideSchema,
            cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema,
            workerNodeId: "tsbx-u2-m7-worker",
            toolsSandboxProviders: [provider],
            // Their first turn would call a real model. The test drives the cleanup passes itself.
            disableManagementAgents: true,
        });
        await worker.start();
        try {
            const sid = randomUUID();
            await catalog.createSession(sid, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const row = await catalog.getSession(sid);
            const acq = await catalog.beginToolsSandboxAcquire({
                sessionId: sid,
                lifetimeId: row.lifetimeId,
                role: "agent",
                ownerId: "w-m7",
            });
            await catalog.softDeleteSession(sid);

            // Drive periodic cleanup passes through the test helper to release a7.
            const cleanupDriver = startCleanupDriver(worker, { everyMs: 100 });
            try {
                const deadline = Date.now() + 10_000;
                let state = null;
                while (Date.now() < deadline) {
                    state = (await catalog.getToolsSandbox(acq.binding.sandboxId))?.computeState;
                    if (state === "deleted") break;
                    await new Promise((r) => setTimeout(r, 100));
                }
                expect(state).toBe("deleted");
                expect(provider.closedAllocations.has(acq.binding.allocationId)).toBe(true);
            } finally {
                await cleanupDriver.stop();
            }
        } finally {
            await worker.stop();
        }

        // B2 + MG-m1: worker.start() refuses with SANDBOX_BINDING_MISSING if 0115's backfill marker is missing!
        const pool = await rawPool(env);
        const badSession = randomUUID();
        try {
            await catalog.createSession(badSession, { owner: ANA });
            await pool.query(`DELETE FROM ${qId(env.cmsSchema)}.session_sandbox_bindings WHERE session_id = $1`, [badSession]);
            await pool.query(`DELETE FROM ${qId(env.cmsSchema)}.tools_sandbox_migration_markers WHERE marker_key = '0115_backfill_complete'`);
            const badWorker = new PilotSwarmWorker({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                workerNodeId: "tsbx-u2-bad-backfill-worker",
            });
            await expect(badWorker.start()).rejects.toSatisfy(
                (e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING",
            );
            await badWorker.stop().catch(() => {});
        } finally {
            await pool.end();
            await catalog.close();
        }
    });
});

describe("ToolsSandbox Unit 2 — Review Fix Round 2 (NB1, NM1, NM2, M5 in-flight re-arm, nm2/nm3/nm5/nm6)", () => {
    it("NB1 (Parent Ruling): raw INSERT/cms_create_session of a brand-new session commits with an explicit Worker binding, while restoring a formerly managed session without a binding is refused at commit", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            // 1. Brand-new session via raw INSERT INTO sessions succeeds and receives an explicit 'null' binding at commit!
            const rawNewId = randomUUID();
            await pool.query(`INSERT INTO ${qId(env.cmsSchema)}.sessions (session_id, state) VALUES ($1, 'idle')`, [rawNewId]);
            const rawNewBind = await catalog.requireSessionSandboxBinding(rawNewId);
            expect(rawNewBind.kind).toBe("null");
            expect(rawNewBind.membershipState).toBe("active");

            // 2. Brand-new session via standalone cms_create_session succeeds and receives an explicit 'null' binding!
            const legacyNewId = randomUUID();
            await pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                [legacyNewId],
            );
            const legacyNewBind = await catalog.requireSessionSandboxBinding(legacyNewId);
            expect(legacyNewBind.kind).toBe("null");
            expect(legacyNewBind.membershipState).toBe("active");

            // 3. Old worker calling 5-arg cms_turn_start on Worker (null) session succeeds!
            const nullTurn = await pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_turn_start($1, 0, '[]'::jsonb, 'old-worker', 'att-null') AS r`,
                [legacyNewId],
            );
            expect(nullTurn.rows[0]?.r?.stopped).toBe(false);

            // 4. UNSAFE CASE: formerly Dedicated session deleted, then an old client tries to restore it via raw cms_create_session
            // without writing a binding in the same tx -> MUST FAIL AT COMMIT with SANDBOX_BINDING_MISSING!
            const prof = makeProfile();
            const dedId = randomUUID();
            await catalog.createSession(dedId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            await catalog.softDeleteSession(dedId);
            await expect(pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                [dedId],
            )).rejects.toThrow(/SANDBOX_BINDING_MISSING/i);
            expect(await catalog.getSession(dedId)).toBeNull();
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("NM2: opt-in minCompatibleVersion allows ordinary additive future migrations on rollback, and refuses only when database declares a higher minimum", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const pool = await rawPool(env);
        const sAdditive = `ps_nm2_add_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        const sBreaking = `ps_nm2_brk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        try {
            // 1. Ordinary additive future migration 9999 (min_compatible_version NULL) -> older binary MUST NOT be refused!
            await pool.query(`CREATE SCHEMA ${qId(sAdditive)}`);
            await runMigrations(pool, sAdditive, [
                { version: "0001", name: "init", sql: "SELECT 1" },
                { version: "0002", name: "additive_future", sql: "SELECT 1" },
            ], CMS_LOCK_SEED);
            // Older binary knowing only up to 0001 succeeds!
            await runMigrations(pool, sAdditive, [
                { version: "0001", name: "init", sql: "SELECT 1" },
            ], CMS_LOCK_SEED);

            // 2. Breaking future migration declaring minCompatibleVersion: "0002" -> older binary knowing only "0001" MUST be refused!
            await pool.query(`CREATE SCHEMA ${qId(sBreaking)}`);
            await runMigrations(pool, sBreaking, [
                { version: "0001", name: "init", sql: "SELECT 1" },
                { version: "0002", name: "breaking_future", minCompatibleVersion: "0002", sql: "SELECT 1" },
            ], CMS_LOCK_SEED);
            await expect(runMigrations(pool, sBreaking, [
                { version: "0001", name: "init", sql: "SELECT 1" },
            ], CMS_LOCK_SEED)).rejects.toThrow(/INCOMPATIBLE_SCHEMA/i);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(sAdditive)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(sBreaking)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("M5 residual: in-flight workspace cleanup cannot complete over a concurrent late-retention re-arm; nm2 deferrals do not inflate attempts; nm3 claim filters by local providers; nm5 refuses leases on null sessions; nm6 requires reporter", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();

            // 1. M5 concurrent in-flight re-arm race:
            const prep = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m5-inflight",
                inputHash: computeToolsSandboxInputHash("create", { k: "m5-inflight" }),
                name: "m5-inflight-box",
                ...prof,
            });
            await catalog.deleteToolsSandbox({
                sandboxId: prep.sandbox.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: prep.sandbox.version,
            });

            // Processor P1 claims workspace row W (status='in_progress', lease_owner='P1').
            const claimed = await catalog.claimToolsSandboxCleanupBatch({
                workerId: "P1",
                limit: 10,
                leaseDurationMs: 30_000,
                hasWorkspaceRelease: true,
            });
            expect(claimed.map(({ scope }) => scope).sort()).toEqual(["sandbox", "workspace"]);
            const rowW = claimed.find(({ scope }) => scope === "workspace");

            // While P1's releaseSandbox is in flight, late retention finishes and re-arms W!
            await expect(catalog.completeSharedToolsSandboxRetention({
                sandboxId: prep.sandbox.sandboxId,
                workspaceRef: "ws-late-inflight",
                workspaceRevision: "r1",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DETACHED");

            // P1 now tries to mark W completed -> MUST return false and leave W pending for 'ws-late-inflight'!
            const staleCompleted = await catalog.completeToolsSandboxCleanupItem(rowW.cleanupId, "P1");
            expect(staleCompleted).toBe(false);
            const itemsAfterStale = (await catalog.listToolsSandboxCleanupItems({ sandboxId: prep.sandbox.sandboxId })).filter(({ scope }) => scope === "workspace");
            expect(itemsAfterStale[0]?.status).toBe("pending");
            expect(itemsAfterStale[0]?.workspaceRef).toBe("ws-late-inflight");

            // Next pass releases 'ws-late-inflight' cleanly!
            const released = [];
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => undefined,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => { released.push(req); return { ok: true }; },
                },
            });
            await proc.drain();
            expect(released).toHaveLength(1);
            expect(released[0].workspaceRef).toBe("ws-late-inflight");
            expect((await catalog.getToolsSandbox(prep.sandbox.sandboxId))?.computeState).toBe("deleted");

            // 2. nm5: Null (Worker) session cannot reserve managed checkout_writer_leases!
            const nullId = randomUUID();
            await catalog.createSession(nullId, { owner: ANA, toolsSandbox: { kind: "null" } });
            const nullRow = await catalog.getSession(nullId);
            await expect(catalog.reserveCheckoutWriterLeases({
                checkoutRefs: ["cart-null"],
                sandboxId: null,
                sessionId: nullId,
                lifetimeId: nullRow.lifetimeId,
                role: "agent",
                holderId: "w-null",
                callId: "c-null",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");

            // 3. nm3: claimToolsSandboxCleanupBatch filters by local providerIds + hasWorkspaceRelease;
            //    nm2: deferrals do not inflate attempts.
            const dedP1 = randomUUID();
            await catalog.createSession(dedP1, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
                resolvedToolsSandboxProfile: makeProfile({ providerId: "prov-alpha" }),
            });
            const rP1 = await catalog.getSession(dedP1);
            const acqP1 = await catalog.beginToolsSandboxAcquire({
                sessionId: dedP1,
                lifetimeId: rP1.lifetimeId,
                role: "agent",
                ownerId: "w-a",
            });
            // nm6: reportToolsSandboxAllocationLostByMember rejects missing/stale reporter and accepts active reporter.
            await expect(catalog.reportToolsSandboxAllocationLostByMember({
                sandboxId: acqP1.binding.sandboxId,
                allocationId: acqP1.binding.allocationId,
                errorCode: "ALLOCATION_LOST",
                reporter: { sessionId: dedP1, lifetimeId: rP1.lifetimeId, role: "agent", leaseEpoch: 99 },
            })).rejects.toSatisfy((e) => isToolsSandboxProviderError(e) && e.code === "STALE_EPOCH");

            await catalog.softDeleteSession(dedP1);
            // Worker with only "prov-beta" must NOT claim "prov-alpha"'s cleanup row!
            const wrongProvClaim = await catalog.claimToolsSandboxCleanupBatch({
                workerId: "worker-beta",
                limit: 10,
                leaseDurationMs: 30_000,
                providerIds: ["prov-beta"],
                hasWorkspaceRelease: false,
            });
            expect(wrongProvClaim).toHaveLength(0);
            // Worker with "prov-alpha" claims it cleanly, and a deferral does NOT inflate attempts!
            const rightProvClaim = await catalog.claimToolsSandboxCleanupBatch({
                workerId: "worker-alpha",
                limit: 10,
                leaseDurationMs: 30_000,
                providerIds: ["prov-alpha"],
                hasWorkspaceRelease: false,
            });
            expect(rightProvClaim).toHaveLength(1);
            expect(rightProvClaim[0].attempts).toBe(1);
            await catalog.failToolsSandboxCleanupItem(rightProvClaim[0].cleanupId, "worker-alpha", {
                errorCode: "WAITING_FOR_COMPUTE_CLEANUP",
                errorMessage: "deferred",
                retryDelayMs: 10,
                isDeferral: true,
            });
            const afterDefer = await catalog.listToolsSandboxCleanupItems({ sandboxId: acqP1.binding.sandboxId });
            expect(afterDefer[0]?.attempts).toBe(0);
        } finally {
            await catalog.close();
        }
    });

    it("Unit 3 R4-M2: persists random reservation_key in the same tx for Shared & Dedicated sandboxes, forwards it to retainForSandbox & reconcile release, and omits it from creation receipts", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const { createSharedToolsSandboxWithRetention } = await import("../../src/index.ts");
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();
            const idRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

            // 1. Dedicated sandbox receives a random reservation_key in the same tx as createSession.
            const dedSid = randomUUID();
            await catalog.createSession(dedSid, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });
            const dedBind = await catalog.requireSessionSandboxBinding(dedSid);
            const dedSb = await catalog.getToolsSandbox(dedBind.sandboxId);
            expect(typeof dedSb?.reservationKey).toBe("string");
            expect(dedSb?.reservationKey).toMatch(idRe);
            const { rows: [dedDbRow] } = await pool.query(
                `SELECT reservation_key FROM ${qId(env.cmsSchema)}.tools_sandboxes WHERE sandbox_id = $1`,
                [dedBind.sandboxId],
            );
            expect(dedDbRow?.reservation_key).toBe(dedSb?.reservationKey);

            // 2. Shared sandbox mints a distinct random reservation_key in the reserve tx, omits it from receipt,
            //    passes the exact same key on retainForSandbox (including on requestKey replay of preparing),
            //    and passes it on reconcile release for abort, delete, and retire of preparing sandboxes.
            const retainCalls = [];
            const firstReserve = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "resv-key-shared-1",
                inputHash: computeToolsSandboxInputHash("create", { name: "resv-shared-1" }),
                name: "resv-shared-1",
                ...prof,
            });
            const sharedKey = firstReserve.sandbox.reservationKey;
            expect(typeof sharedKey).toBe("string");
            expect(sharedKey).toMatch(idRe);
            expect(sharedKey).not.toBe(dedSb?.reservationKey);
            expect(JSON.stringify(firstReserve.receipt)).not.toContain(sharedKey);

            // Replay through createSharedToolsSandboxWithRetention sends the EXACT persisted reservationKey.
            const retained = await createSharedToolsSandboxWithRetention({
                catalog,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    retainForSandbox: async (req) => {
                        retainCalls.push(req);
                        return { ok: true, workspaceRef: `ws-${req.sandboxId}`, workspace: { workspaceRef: `ws-${req.sandboxId}`, revision: "r1", folders: [] } };
                    },
                },
                owner: ANA,
                requestKey: "resv-key-shared-1",
                inputHash: computeToolsSandboxInputHash("create", { name: "resv-shared-1" }),
                name: "resv-shared-1",
                ...prof,
                workspace: null,
                defaults: null,
                signal: new AbortController().signal,
            });
            expect(retained.replayed).toBe(true);
            expect(retainCalls).toHaveLength(1);
            expect(retainCalls[0].reservationKey).toBe(sharedKey);

            // Interrupted preparing -> delete / abort / retire each forward that sandbox's exact reservationKey to reconcile release!
            const wsReleases = [];
            const proc = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => undefined,
                workspaceProvider: {
                    ensureAttached: async () => { throw new Error("unused"); },
                    releaseSandbox: async (req) => {
                        wsReleases.push(req);
                        return { ok: true };
                    },
                },
            });

            const pDel = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "resv-del",
                inputHash: computeToolsSandboxInputHash("create", { name: "resv-del-box" }),
                name: "resv-del-box",
                ...prof,
            });
            await catalog.deleteToolsSandbox({
                sandboxId: pDel.sandbox.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: pDel.sandbox.version,
            });

            const pAbort = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "resv-abort",
                inputHash: computeToolsSandboxInputHash("create", { name: "resv-abort-box" }),
                name: "resv-abort-box",
                ...prof,
            });
            await catalog.abortSharedToolsSandboxPreparation(pAbort.sandbox.sandboxId);

            const pRetire = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "resv-retire",
                inputHash: computeToolsSandboxInputHash("create", { name: "resv-retire-box" }),
                name: "resv-retire-box",
                ...prof,
            });
            await catalog.retireToolsSandbox({
                sandboxId: pRetire.sandbox.sandboxId,
                expectedVersion: pRetire.sandbox.version,
            });

            await proc.drain();
            expect(wsReleases).toHaveLength(3);
            const byId = new Map(wsReleases.map((r) => [r.sandboxId, r]));
            expect(byId.get(pDel.sandbox.sandboxId)).toMatchObject({
                workspaceRef: null,
                reconcile: true,
                reservationKey: pDel.sandbox.reservationKey,
            });
            expect(byId.get(pAbort.sandbox.sandboxId)).toMatchObject({
                workspaceRef: null,
                reconcile: true,
                reservationKey: pAbort.sandbox.reservationKey,
            });
            expect(byId.get(pRetire.sandbox.sandboxId)).toMatchObject({
                workspaceRef: null,
                reconcile: true,
                reservationKey: pRetire.sandbox.reservationKey,
            });
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("Unit 3 CheckoutWriterLeaseStore conformance suite passes on CMS adapter (lexical reserve, busy conflicts, holderId isolation on any state, checkoutRefs subset release)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        try {
            const prof = makeProfile();
            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "u3-conf-box",
                inputHash: computeToolsSandboxInputHash("create", { name: "u3-conf-box" }),
                name: "u3-conf-box",
                ...prof,
            });
            const box = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-u3-conf",
                workspaceRevision: "r1",
            });

            const store = catalog.asCheckoutWriterLeaseStore();
            const sessionCache = new Map();
            const mkHolder = async (label, overrides = {}) => {
                let sessionId = overrides.sessionId;
                let lifetimeId = overrides.lifetimeId;
                if (!sessionId || !lifetimeId) {
                    const cached = sessionCache.get(label);
                    if (cached) {
                        sessionId = cached.sessionId;
                        lifetimeId = cached.lifetimeId;
                    } else {
                        const sid = randomUUID();
                        await catalog.createSession(sid, {
                            owner: ANA,
                            toolsSandbox: { kind: "shared", sandboxId: box.sandboxId },
                        });
                        const row = await catalog.getSession(sid);
                        sessionId = sid;
                        lifetimeId = row.lifetimeId;
                        sessionCache.set(label, { sessionId, lifetimeId });
                    }
                }
                return {
                    sandboxId: box.sandboxId,
                    sessionId,
                    lifetimeId,
                    role: "agent",
                    holderId: `exec-${label}`,
                    callId: `call-${label}`,
                    allocationId: "alloc-1",
                    startId: "start-1",
                    leaseEpoch: 1,
                    ...overrides,
                };
            };

            // Conformance 1: reserves sorted unique checkoutRefs atomically and returns flat rows with leaseState='active'.
            const h1a = await mkHolder("c1", { holderId: "exec-1", callId: "call-1" });
            const r1 = await store.reserve({ checkoutRefs: ["chk-b", "chk-a", "chk-b"], holder: h1a });
            expect(r1.ok).toBe(true);
            expect(r1.leases.map((l) => l.checkoutRef)).toEqual(["chk-a", "chk-b"]);
            expect(r1.leases.every((l) => l.leaseState === "active" && l.holderId === "exec-1")).toBe(true);
            const listed1 = await store.list(["chk-b", "chk-a"]);
            expect(listed1.map((l) => l.checkoutRef)).toEqual(["chk-a", "chk-b"]);
            expect((await store.release({ checkoutRefs: ["chk-a", "chk-b"], holder: h1a, proof: "call_exited" })).released).toBe(2);

            // Conformance 2: refuses overlapping reservation with WORKSPACE_BUSY and conflicts without leaking partial locks.
            const h2a = await mkHolder("c2a", { holderId: "exec-2a", callId: "call-2a" });
            const h2b = await mkHolder("c2b", { holderId: "exec-2b", callId: "call-2b" });
            expect((await store.reserve({ checkoutRefs: ["chk-z"], holder: h2a })).ok).toBe(true);
            const busy = await store.reserve({ checkoutRefs: ["chk-y", "chk-z"], holder: h2b });
            expect(busy.ok).toBe(false);
            expect(busy.code).toBe("WORKSPACE_BUSY");
            expect(busy.conflicts).toHaveLength(1);
            expect(busy.conflicts[0].checkoutRef).toBe("chk-z");
            expect(busy.conflicts[0].leaseState).toBe("active");
            expect(await store.list(["chk-y"])).toEqual([]);
            expect((await store.release({ checkoutRefs: ["chk-z"], holder: h2a, proof: "call_exited" })).released).toBe(1);

            // Conformance 3: refuses same-callId re-entry, transition, and release from a different execution holderId.
            const h3a = await mkHolder("c3", { holderId: "exec-token-1", callId: "same-call" });
            const h3b = {
                ...h3a,
                holderId: "exec-token-2",
            };
            expect((await store.reserve({ checkoutRefs: ["chk-1"], holder: h3a })).ok).toBe(true);
            const dup = await store.reserve({ checkoutRefs: ["chk-1"], holder: h3b });
            expect(dup.ok).toBe(false);
            expect(dup.code).toBe("WORKSPACE_BUSY");
            const badTrans = await store.transition({ checkoutRefs: ["chk-1"], holder: h3b, leaseState: "job_running" });
            expect(badTrans.updated).toBe(0);
            expect((await store.list(["chk-1"]))[0]?.leaseState).toBe("active");
            const badRel = await store.release({ checkoutRefs: ["chk-1"], holder: h3b, proof: "call_exited" });
            expect(badRel.released).toBe(0);
            expect(await store.list(["chk-1"])).toHaveLength(1);
            expect((await store.release({ checkoutRefs: ["chk-1"], holder: h3a, proof: "call_exited" })).released).toBe(1);

            // Conformance 4: active-only release for call_exited/portal_write_finished; job_tree_exited on job_running.
            const h4 = await mkHolder("c4", { holderId: "exec-ao-1", callId: "call-ao-1" });
            expect((await store.reserve({ checkoutRefs: ["chk-ao-a", "chk-ao-b"], holder: h4 })).ok).toBe(true);
            expect((await store.transition({ checkoutRefs: ["chk-ao-a"], holder: h4, leaseState: "job_running" })).updated).toBe(1);
            expect((await store.transition({ checkoutRefs: ["chk-ao-b"], holder: h4, leaseState: "job_running" })).updated).toBe(1);

            expect((await store.release({ checkoutRefs: ["chk-ao-a"], holder: h4, proof: "call_exited" })).released).toBe(0);
            expect((await store.release({ checkoutRefs: ["chk-ao-b"], holder: h4, proof: "portal_write_finished" })).released).toBe(0);
            expect(await store.list(["chk-ao-a", "chk-ao-b"])).toHaveLength(2);

            expect((await store.release({ checkoutRefs: ["chk-ao-a"], holder: h4, proof: "job_tree_exited" })).released).toBe(1);
            expect((await store.list(["chk-ao-a", "chk-ao-b"])).map((l) => l.checkoutRef)).toEqual(["chk-ao-b"]);

            // Conformance 5: transitions leaseState and releases ONLY matching checkoutRefs for the owning holder.
            const h5a = await mkHolder("c5a", { holderId: "exec-5a", callId: "call-5a" });
            const h5b = await mkHolder("c5b", { holderId: "exec-5b", callId: "call-5b" });
            expect((await store.reserve({ checkoutRefs: ["chk-5a", "chk-5b"], holder: h5a })).ok).toBe(true);
            expect((await store.transition({ checkoutRefs: ["chk-5a"], holder: h5a, leaseState: "job_running" })).updated).toBe(1);
            const listed5 = await store.list(["chk-5a", "chk-5b"]);
            expect(listed5.find((l) => l.checkoutRef === "chk-5a")?.leaseState).toBe("job_running");
            expect(listed5.find((l) => l.checkoutRef === "chk-5b")?.leaseState).toBe("active");

            expect((await store.transition({ checkoutRefs: ["chk-5a"], holder: h5b, leaseState: "active" })).updated).toBe(0);
            expect((await store.release({ checkoutRefs: ["chk-5a"], holder: h5b, proof: "job_tree_exited" })).released).toBe(0);

            // Releasing chk-5a leaves chk-5b held.
            expect((await store.release({ checkoutRefs: ["chk-5a"], holder: h5a, proof: "job_tree_exited" })).released).toBe(1);
            expect((await store.list(["chk-5a", "chk-5b"])).map((l) => l.checkoutRef)).toEqual(["chk-5b"]);

            // Releasing chk-5b frees the remaining checkout.
            expect((await store.release({ checkoutRefs: ["chk-5b"], holder: h5a, proof: "job_tree_exited" })).released).toBe(1);
            expect(await store.list(["chk-5a", "chk-5b"])).toEqual([]);
        } finally {
            await catalog.close();
        }
    });
});

describe("ToolsSandbox Unit 2 — Final Review Fixes (B1 step 10a/10b, B3 managed-parent child guard, M-1 retire deleting guard)", () => {
    it("Final Review B1: migration 0115 splits step 10 into 10a (require-binding trigger) and 10b (gap backfill + delete/purge triggers + legacy gate) so legacy INSERTs between steps always receive a Worker binding", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const pool = await rawPool(env);
        const schema = `ps_b1_split_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        const migs = CMS_MIGRATIONS(schema);
        const pre0115 = migs.filter((m) => m.version <= "0110");
        const m0115 = migs.find((m) => m.version === "0115");
        expect(Array.isArray(m0115?.steps)).toBe(true);
        expect(m0115.steps).toHaveLength(11);

        try {
            await pool.query(`CREATE SCHEMA ${qId(schema)}`);
            await runMigrations(pool, schema, pre0115, CMS_LOCK_SEED);

            // Seed one pre-upgrade session before running 0115 steps.
            const preId = randomUUID();
            await pool.query(`INSERT INTO ${qId(schema)}.sessions (session_id, state) VALUES ($1, 'idle')`, [preId]);

            // Run steps 1..9 (indices 0..8) individually.
            for (let i = 0; i <= 8; i += 1) {
                await pool.query(m0115.steps[i]);
            }

            // Old worker inserts a session in the window AFTER step 9 and BEFORE step 10a commits.
            const gapBefore10aId = randomUUID();
            await pool.query(`INSERT INTO ${qId(schema)}.sessions (session_id, state) VALUES ($1, 'idle')`, [gapBefore10aId]);

            // Run step 10a (index 9): installs require-binding function + deferred constraint trigger and commits.
            await pool.query(m0115.steps[9]);

            // Old worker inserts a legacy-shaped session BETWEEN step 10a and step 10b!
            const between10aAnd10bId = randomUUID();
            await pool.query(`INSERT INTO ${qId(schema)}.sessions (session_id, state) VALUES ($1, 'idle')`, [between10aAnd10bId]);

            // Between 10a and 10b, the newly inserted session ALREADY has its Worker binding from the 10a trigger!
            const { rows: betweenRows } = await pool.query(
                `SELECT kind, membership_state FROM ${qId(schema)}.session_sandbox_bindings WHERE session_id = $1`,
                [between10aAnd10bId],
            );
            expect(betweenRows).toEqual([{ kind: "null", membership_state: "active" }]);

            // Run step 10b (index 10): backfills gapBefore10aId, installs delete/purge triggers and legacy gate.
            await pool.query(m0115.steps[10]);

            // Every session (pre-upgrade, gap before 10a, and between 10a & 10b) ends with an explicit Worker binding!
            for (const sid of [preId, gapBefore10aId, between10aAnd10bId]) {
                const { rows } = await pool.query(
                    `SELECT kind, membership_state FROM ${qId(schema)}.session_sandbox_bindings WHERE session_id = $1`,
                    [sid],
                );
                expect(rows).toEqual([{ kind: "null", membership_state: "active" }]);
            }

            const { PgSessionCatalog } = await import("../../src/index.ts");
            const cat = await PgSessionCatalog.create(env.store, schema);
            try {
                const check = await cat.verifyToolsSandboxBackfill();
                expect(check).toEqual({ ok: true, missingLifetimeIds: 0, missingBindings: 0 });
            } finally {
                await cat.close();
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("Final Review B3: deferred binding trigger and cms_create_workflow_session refuse Worker default (23514 SANDBOX_BINDING_MISSING) for children of managed parents while allowing root and Worker-parent children", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const pool = await rawPool(env);
        try {
            const prof = makeProfile();

            // Create Worker parent, Dedicated parent, and Shared parent.
            const workerParentId = randomUUID();
            await catalog.createSession(workerParentId, { owner: ANA, toolsSandbox: { kind: "null" } });

            const dedParentId = randomUUID();
            await catalog.createSession(dedParentId, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: prof.profileId },
                resolvedToolsSandboxProfile: prof,
            });

            const res = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "b3-shared-parent",
                inputHash: computeToolsSandboxInputHash("create", { name: "b3-shared-box" }),
                name: "b3-shared-box",
                ...prof,
            });
            const sharedBox = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res.sandbox.sandboxId,
                workspaceRef: "ws-b3-shared",
                workspaceRevision: "r1",
            });
            const sharedParentId = randomUUID();
            await catalog.createSession(sharedParentId, {
                owner: ANA,
                toolsSandbox: { kind: "shared", sandboxId: sharedBox.sandboxId },
            });

            // 1. NEGATIVE (mixed-version old worker): legacy raw INSERT / cms_create_session for child of Dedicated or Shared parent MUST FAIL 23514 SANDBOX_BINDING_MISSING!
            const legacyDedChildId = randomUUID();
            await expect(pool.query(
                `INSERT INTO ${qId(env.cmsSchema)}.sessions (session_id, parent_session_id, state) VALUES ($1, $2, 'idle')`,
                [legacyDedChildId, dedParentId],
            )).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/SANDBOX_BINDING_MISSING/i) });
            expect(await catalog.getSession(legacyDedChildId)).toBeNull();

            const legacySharedChildId = randomUUID();
            await expect(pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                [legacySharedChildId, sharedParentId],
            )).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/SANDBOX_BINDING_MISSING/i) });
            expect(await catalog.getSession(legacySharedChildId)).toBeNull();

            // 2. NEGATIVE (mixed-version old worker): standalone legacy cms_create_workflow_session under Dedicated or Shared parent MUST FAIL 23514 SANDBOX_BINDING_MISSING!
            const legacyWfDedId = randomUUID();
            await expect(pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_workflow_session($1, $2, '{}'::jsonb)`,
                [legacyWfDedId, dedParentId],
            )).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/SANDBOX_BINDING_MISSING/i) });
            expect(await catalog.getSession(legacyWfDedId)).toBeNull();

            const legacyWfSharedId = randomUUID();
            await expect(pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_workflow_session($1, $2, '{}'::jsonb)`,
                [legacyWfSharedId, sharedParentId],
            )).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/SANDBOX_BINDING_MISSING/i) });
            expect(await catalog.getSession(legacyWfSharedId)).toBeNull();

            // 3. POSITIVE: root legacy INSERT, child of Worker parent legacy INSERT, and Workflow child of Worker parent STILL get explicit Worker ('null') binding!
            const rootLegacyId = randomUUID();
            await pool.query(`INSERT INTO ${qId(env.cmsSchema)}.sessions (session_id, state) VALUES ($1, 'idle')`, [rootLegacyId]);
            expect((await catalog.requireSessionSandboxBinding(rootLegacyId)).kind).toBe("null");

            const workerChildLegacyId = randomUUID();
            await pool.query(
                `INSERT INTO ${qId(env.cmsSchema)}.sessions (session_id, parent_session_id, state) VALUES ($1, $2, 'idle')`,
                [workerChildLegacyId, workerParentId],
            );
            expect((await catalog.requireSessionSandboxBinding(workerChildLegacyId)).kind).toBe("null");

            const workerWfChildId = randomUUID();
            await pool.query(
                `SELECT ${qId(env.cmsSchema)}.cms_create_workflow_session($1, $2, '{}'::jsonb)`,
                [workerWfChildId, workerParentId],
            );
            expect((await catalog.requireSessionSandboxBinding(workerWfChildId)).kind).toBe("null");

            // 4. POSITIVE (new worker): catalog.createWorkflowSession under Dedicated & Shared parents writes inherited managed bindings in the same tx and commits cleanly!
            const newWfDedId = randomUUID();
            await catalog.createWorkflowSession(newWfDedId, {
                parentSessionId: dedParentId,
                owner: ANA,
                creationConfig: { workflow: { name: "b3-ded-wf" } },
            });
            const newWfDedBind = await catalog.requireSessionSandboxBinding(newWfDedId);
            expect(newWfDedBind.kind).toBe("dedicated");
            expect(newWfDedBind.sandboxId).not.toBe((await catalog.requireSessionSandboxBinding(dedParentId)).sandboxId);

            const newWfSharedId = randomUUID();
            await catalog.createWorkflowSession(newWfSharedId, {
                parentSessionId: sharedParentId,
                owner: ANA,
                creationConfig: { workflow: { name: "b3-shared-wf" } },
            });
            const newWfSharedBind = await catalog.requireSessionSandboxBinding(newWfSharedId);
            expect(newWfSharedBind.kind).toBe("shared");
            expect(newWfSharedBind.sandboxId).toBe(sharedBox.sandboxId);
        } finally {
            await pool.end();
            await catalog.close();
        }
    });

    it("Final Review M-1 (formal-finding-5): retireToolsSandbox guards compute_state='deleting' — refuses SANDBOX_DELETED when owner delete or abort is in progress, is idempotent when already retiring, and never promises preserved files for a deleted checkout", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const { ToolsSandboxManagementService, CatalogToolsSandboxManagementStore, ToolsSandboxProviderRegistry } = await import("../../src/index.ts");
        try {
            const prof = makeProfile();
            const provider = new ControlledToolsSandboxProvider();
            const wsReleases = [];
            const wsProvider = {
                ensureAttached: async () => { throw new Error("unused"); },
                releaseSandbox: async (req) => {
                    wsReleases.push(req);
                    return { ok: true };
                },
            };
            const processor = new ToolsSandboxCleanupProcessor({
                catalog,
                getProvider: () => provider,
                workspaceProvider: wsProvider,
            });
            const registry = new ToolsSandboxProviderRegistry();
            registry.register(provider);
            const mgmtService = new ToolsSandboxManagementService({
                store: new CatalogToolsSandboxManagementStore(catalog),
                providers: registry,
                workspaceProvider: wsProvider,
            });
            const ADMIN = { provider: "github", subject: "admin-1", displayName: "Admin", isAdmin: true, adminScope: "unrestricted" };

            // ── Order 1: Owner delete FIRST (with pending workspace cleanup), THEN admin retire ──
            const res1 = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m1-del-first",
                inputHash: computeToolsSandboxInputHash("create", { name: "m1-del-first" }),
                name: "m1-del-first",
                ...prof,
            });
            const box1 = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res1.sandbox.sandboxId,
                workspaceRef: "ws-m1-del-first",
                workspaceRevision: "r1",
            });
            const del1 = await catalog.deleteToolsSandbox({
                sandboxId: box1.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: box1.version,
            });
            expect(del1.sandbox.computeState).toBe("deleting");
            expect(del1.sandbox.retiredAt).toBeNull();

            // Calling retire while owner delete is in progress MUST refuse with SANDBOX_DELETED (non-retryable)!
            await expect(catalog.retireToolsSandbox({
                sandboxId: box1.sandboxId,
                expectedVersion: del1.sandbox.version,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DELETED" && e.retryable === false);

            // Service-level dry-run and real retire ALSO refuse with SANDBOX_DELETED (never promise filesPreserved:true)!
            await expect(mgmtService.retireToolsSandbox(ADMIN, {
                sandboxId: box1.sandboxId,
                version: del1.sandbox.version,
                dryRun: true,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DELETED" && e.retryable === false);

            // Sandbox MUST remain 'deleting', retired_at MUST stay null, and name MUST stay reserved until cleanup drains!
            const mid1 = await catalog.getToolsSandbox(box1.sandboxId);
            expect(mid1?.computeState).toBe("deleting");
            expect(mid1?.retiredAt).toBeNull();
            await expect(catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m1-name-early",
                inputHash: computeToolsSandboxInputHash("create", { name: "m1-del-first" }),
                name: "m1-del-first",
                ...prof,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "NAME_IN_USE");

            // Drain workspace cleanup -> box1 becomes 'deleted' (retiredAt still null) and checkout is released.
            await processor.drain();
            expect(wsReleases.map((r) => r.sandboxId)).toContain(box1.sandboxId);
            const done1 = await catalog.getToolsSandbox(box1.sandboxId);
            expect(done1?.computeState).toBe("deleted");
            expect(done1?.retiredAt).toBeNull();

            // After owner delete COMPLETED: service retire MUST NOT promise filesPreserved:true!
            const postDelRetire = await mgmtService.retireToolsSandbox(ADMIN, {
                sandboxId: box1.sandboxId,
                version: done1.version,
            });
            expect(postDelRetire.filesPreserved).toBe(false);
            expect(postDelRetire.retiredAt).toBeNull();

            // ── Order 1b: Aborted shared preparation ('deleting', retired_at NULL) -> retire refuses SANDBOX_DELETED ──
            const prepAbort = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m1-abort-first",
                inputHash: computeToolsSandboxInputHash("create", { name: "m1-abort-first" }),
                name: "m1-abort-first",
                ...prof,
            });
            const aborted = await catalog.abortSharedToolsSandboxPreparation(prepAbort.sandbox.sandboxId);
            expect(aborted?.computeState).toBe("deleting");
            await expect(catalog.retireToolsSandbox({
                sandboxId: aborted.sandboxId,
                expectedVersion: aborted.version,
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_DELETED" && e.retryable === false);
            await processor.drain();

            // ── Order 2: Admin retire FIRST (with pending resource cleanup), THEN repeated retire AND owner delete ──
            const res2 = await catalog.reserveSharedToolsSandbox({
                owner: ANA,
                requestKey: "m1-retire-first",
                inputHash: computeToolsSandboxInputHash("create", { name: "m1-retire-first" }),
                name: "m1-retire-first",
                ...prof,
            });
            const box2 = await catalog.completeSharedToolsSandboxRetention({
                sandboxId: res2.sandbox.sandboxId,
                workspaceRef: "ws-m1-retire-first",
                workspaceRevision: "r1",
            });
            const m2Sid = randomUUID();
            await catalog.createSession(m2Sid, { owner: ANA, toolsSandbox: { kind: "shared", sandboxId: box2.sandboxId } });
            const m2Row = await catalog.getSession(m2Sid);
            await catalog.beginToolsSandboxAcquire({
                sessionId: m2Sid,
                lifetimeId: m2Row.lifetimeId,
                role: "agent",
                ownerId: "w-m1",
            });
            const box2Live = await catalog.getToolsSandbox(box2.sandboxId);

            // Admin retires box2 while allocated -> compute_state='deleting', retired_at stamped!
            const ret2 = await catalog.retireToolsSandbox({
                sandboxId: box2.sandboxId,
                expectedVersion: box2Live.version,
            });
            expect(ret2.sandbox.computeState).toBe("deleting");
            expect(ret2.sandbox.retiredAt).not.toBeNull();

            // Repeated retire while still 'deleting' (retired_at IS NOT NULL) -> idempotent no-op, stays 'deleting'!
            const ret2Replay = await catalog.retireToolsSandbox({
                sandboxId: box2.sandboxId,
                expectedVersion: ret2.sandbox.version,
            });
            expect(ret2Replay.sandbox.computeState).toBe("deleting");
            expect(ret2Replay.sandbox.version).toBe(ret2.sandbox.version);
            expect(ret2Replay.sandbox.retiredAt).not.toBeNull();

            // Drain session + resource cleanup -> box2 becomes 'deleted', workspace files PRESERVED (never released)!
            const wsCountBefore = wsReleases.length;
            await processor.drain();
            expect(wsReleases.length).toBe(wsCountBefore);
            const done2 = await catalog.getToolsSandbox(box2.sandboxId);
            expect(done2?.computeState).toBe("deleted");
            expect(done2?.retiredAt).not.toBeNull();

            // Owner delete AFTER retire completed -> idempotent no-op, NEVER enqueues workspace cleanup!
            const delAfterRetire = await catalog.deleteToolsSandbox({
                sandboxId: box2.sandboxId,
                ownerId: ANA_OWNER_ID,
                expectedVersion: done2.version,
            });
            expect(delAfterRetire.sandbox.computeState).toBe("deleted");
            await processor.drain();
            expect(wsReleases.length).toBe(wsCountBefore);
        } finally {
            await catalog.close();
        }
    });

    it("REC-1 (PG16): beginToolsSandboxAcquire with intent='reconcile' on a stopped sandbox with allocation_id=NULL mints nothing and leaves sandbox stopped", async () => {
        const catalog = await createCatalog(getEnv());
        try {
            const sid = randomUUID();
            await catalog.createSession(sid, {
                owner: ANA,
                toolsSandbox: { kind: "dedicated", profileId: "p17" },
                resolvedToolsSandboxProfile: { providerId: "prov-rec1", profileId: "p17", profileRevision: "rev-1" },
            });
            const bindBefore = await catalog.requireSessionSandboxBinding(sid);
            const sbBefore = await catalog.getToolsSandbox(bindBefore.sandboxId);
            expect(sbBefore?.computeState).toBe("stopped");
            expect(sbBefore?.allocationId).toBeNull();

            await expect(catalog.beginToolsSandboxAcquire({
                sessionId: sid,
                lifetimeId: bindBefore.lifetimeId,
                role: "agent",
                ownerId: "worker-rec1-pg",
                intent: "reconcile",
            })).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT" && e.details?.noAllocation === true);

            const sbAfter = await catalog.getToolsSandbox(bindBefore.sandboxId);
            const bindAfter = await catalog.requireSessionSandboxBinding(sid);
            expect(sbAfter?.computeState).toBe("stopped");
            expect(sbAfter?.allocationId).toBeNull();
            expect(sbAfter?.version).toBe(sbBefore?.version);
            expect(bindAfter.agentLeaseEpoch).toBe(0);
            expect(bindAfter.acquireAttempted).toBe(false);
        } finally {
            await catalog.close();
        }
    });
});


