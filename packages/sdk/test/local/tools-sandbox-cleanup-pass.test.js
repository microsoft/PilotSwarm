import { describe, it, expect, vi } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { ToolsSandboxCleanupProcessor } from "../../src/tools-sandbox-cleanup.ts";
import { ToolsSandboxProviderError } from "../../src/tools-sandbox.ts";
import {
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
} from "../../src/workflow/system-workflows.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    createToolsSandboxCleanupStatusTool,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";
import {
    createToolsSandboxCleanupPassHandler,
} from "../../src/tools-sandbox-cleanup-pass.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function pgPoolConfig(connectionString) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max: 6,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function createIsolatedCatalog(prefix) {
    const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const catalog = await PgSessionCatalog.create(getEnv().store, schema);
    await catalog.initialize();
    const pool = new pg.Pool(pgPoolConfig(getEnv().store));
    return {
        schema,
        catalog,
        pool,
        async cleanup() {
            await catalog.close().catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.end().catch(() => {});
        },
    };
}

async function seedManagerAndActiveVisit(pool, schema, opts = {}) {
    const s = qId(schema);
    const lifetimeId = opts.lifetimeId ?? `mgr-life-${randomUUID()}`;
    const wfSessionId = randomUUID();
    const runId = randomUUID();
    const nodeExecutionId = randomUUID();
    const enteredAt = opts.enteredAt ?? new Date("2026-12-19T05:00:00.000Z");
    const deadlineAt = new Date(enteredAt.getTime() + 300_000);

    await pool.query(
        `INSERT INTO ${s}.sessions (session_id, is_system, session_kind, agent_id, lifetime_id, state)
         VALUES ($1, TRUE, 'agent', 'sandbox-manager', $2, 'idle')
         ON CONFLICT (session_id) DO NOTHING`,
        [SANDBOX_MANAGER_SESSION_ID, lifetimeId],
    );
    await pool.query(
        `INSERT INTO ${s}.sessions (session_id, parent_session_id, is_system, session_kind, system_ref, state)
         VALUES ($1, $2, FALSE, 'workflow', $3, 'running')`,
        [wfSessionId, SANDBOX_MANAGER_SESSION_ID, TOOLS_SANDBOX_CLEANUP_REF],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', $3, 'published', 1, 1, $4, 'ir-sha-pass', $5, TRUE)`,
        [wfSessionId, SANDBOX_MANAGER_SESSION_ID, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256, enteredAt],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', $2, TRUE, '[]', 'tools-sandbox-cleanup', $3, '{}', 'ir-sha-pass', '{"kind":"system"}')`,
        [wfSessionId, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_runs (
            run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256,
            inputs, controller_instance_id, start_operation_id, status,
            kv, kv_revision,
            system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id,
            created_at, updated_at
         ) VALUES (
            $1, $2, 'live', 1, $3, 'ir-sha-pass',
            '{}'::jsonb, $4, $5, 'running',
            '{}'::jsonb, 1,
            $6, $7, $3, $8,
            $9, $9
         )`,
        [
            runId,
            wfSessionId,
            TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            `session-${wfSessionId}`,
            `op-${runId}`,
            TOOLS_SANDBOX_CLEANUP_REF,
            TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
            lifetimeId,
            enteredAt,
        ],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_node_executions (
            node_execution_id, run_id, scope_id, node_id, ordinal, node_type,
            input, input_sha256, state, kv_revision, deadline_at, entered_at
         ) VALUES (
            $1, $2, 'root', $3, 1, 'script',
            '{}'::jsonb, $4, 'pending', 1, $5, $6
         )`,
        [
            nodeExecutionId,
            runId,
            TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId,
            "0".repeat(64),
            deadlineAt,
            enteredAt,
        ],
    );

    return {
        runId,
        wfSessionId,
        nodeExecutionId,
        lifetimeId,
        context: {
            runId,
            workflowSessionId: wfSessionId,
            marker: TOOLS_SANDBOX_CLEANUP_REF,
            version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
            yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            managerLifetimeId: lifetimeId,
            nodeId: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId,
            nodeExecutionId,
            attempt: 1,
            mode: "live",
            runStatus: "running",
            stopping: false,
            enteredAt,
            deadlineAt,
            signal: new AbortController().signal,
        },
    };
}

async function seedResourceCleanupRow(pool, schema, opts) {
    const s = qId(schema);
    const sandboxId = `sbx-pass-${opts.tag}-${randomUUID().slice(0, 8)}`;
    const allocId = `alloc-pass-${opts.tag}-${randomUUID().slice(0, 8)}`;
    const ownerId = `aad:user-pass-${opts.tag}`;
    const createdAt = opts.createdAt ?? new Date("2026-12-19T05:00:00.000Z");
    const nextAttemptAt = opts.nextAttemptAt ?? new Date(createdAt.getTime() - 10_000);
    const binding = {
        sandboxId,
        allocationId: allocId,
        providerId: opts.providerId,
        profileId: "prof-pass",
        profileRevision: "r1",
        ownerId,
        lifetime: "dedicated",
    };
    await pool.query(
        `INSERT INTO ${s}.tools_sandboxes
            (sandbox_id, owner_id, owner_provider, owner_subject, lifetime,
             provider_id, profile_id, profile_revision, allocation_id, compute_state, version)
         VALUES ($1, $2, 'aad', $3, 'dedicated', $4, 'prof-pass', 'r1', $5, 'stopping', 1)`,
        [sandboxId, ownerId, `user-pass-${opts.tag}`, opts.providerId, allocId],
    );
    const { rows: [row] } = await pool.query(
        `INSERT INTO ${s}.tools_sandbox_cleanup
            (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts, created_at, next_attempt_at)
         VALUES ('resource', $1, $2, $3, $4::jsonb, 'pending', 0, $5, $6)
         RETURNING cleanup_id`,
        [sandboxId, allocId, opts.providerId, JSON.stringify({ binding }), createdAt, nextAttemptAt],
    );
    return { cleanupId: Number(row.cleanup_id), sandboxId, allocId, binding };
}

describe("T29: ToolsSandbox cleanup SDK pass body — providerless count, local pass, summary, T01 deferred fixes", () => {
    it("providerless Worker claims nothing, bumps providerless_pass_count, logs open>5m, and returns idle", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_noprov");
        try {
            const now = new Date("2026-12-19T05:00:10.000Z");
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const row = await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-a",
                tag: "noprov",
                createdAt: new Date(now.getTime() - 400_000),
            });

            let processCalled = 0;
            const warnings = [];
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: false,
                workerNodeId: "worker-no-prov-1",
                now: () => now,
                logWarn: (line) => warnings.push(line),
                runProcessOnce: async () => {
                    processCalled += 1;
                    return { observed: 0, stopped: 0, claimed: 1, completed: 1, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            const res = await handler(visit.context);
            expect(processCalled).toBe(0);
            expect(res).toEqual({
                outcome: "idle",
                output: {
                    at: now.toISOString(),
                    observed: 0,
                    stopped: 0,
                    claimed: 0,
                    completed: 0,
                    failed: 0,
                    waiting: 0,
                    deferred: 0,
                    workerHasProvider: false,
                    openOver5m: 1,
                    oldestOpenSeconds: 400,
                },
            });

            // Queued cleanup row untouched
            const { rows: [dbRow] } = await iso.pool.query(
                `SELECT status, lease_owner FROM ${qId(iso.schema)}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [row.cleanupId],
            );
            expect(dbRow.status).toBe("pending");
            expect(dbRow.lease_owner).toBeNull();

            // Control row updated with summary and counters
            const ctl = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctl.passCount).toBe(1);
            expect(ctl.providerlessPassCount).toBe(1);
            expect(ctl.lastPass).toEqual(res.output);

            // 5-minute warning fired once
            expect(warnings).toEqual([
                "[ToolsSandboxCleanup] 1 release(s) open more than 5 min, oldest 400 s",
            ]);
        } finally {
            await iso.cleanup();
        }
    });

    it("empties finished commands after its own work, at most 10 batches, and a failure of that stops nothing", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_empty");
        try {
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema), order = [];
            await iso.catalog.createSystemWorkflowControl({ ref: TOOLS_SANDBOX_CLEANUP_REF, minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version, minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256 });
            const pass = async (hasProvider, answers, more = { callRetentionSeconds: 7_200 }) => {
                iso.catalog.emptyToolsSandboxCalls = async (kept) => { order.push(kept); return await answers(); };
                const { outcome } = await createToolsSandboxCleanupPassHandler({ catalog: iso.catalog, hasProvider, workerNodeId: "w", now: () => new Date("2026-12-19T05:00:10.000Z"), logError: (line) => order.push(line), logWarn: () => {}, ...more,
                    runProcessOnce: async () => { order.push("queue"); return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 }; } })(visit.context);
                return [outcome, ...order.splice(0)];
            };
            const left = [500, 3, 0];
            expect(await pass(true, async () => left.shift())).toEqual(["idle", "queue", 7_200, 7_200, 7_200]);
            expect(await pass(false, async () => 500)).toEqual(["idle", ...Array(10).fill(7_200)]);
            expect(await pass(true, async () => { throw new Error("canceling statement due to statement timeout"); })).toEqual(["idle", "queue", 7_200, expect.stringContaining("Finished commands keep their content until the next pass")]);
            expect(await pass(true, async () => 500, {})).toEqual(["idle", "queue"]);
        } finally { await iso.cleanup(); }
    });

    it("provider Worker claims with per-pass ownerToken, writes summary, and maps busy/idle from claimed and stopped counts", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_prov");
        try {
            let now = new Date("2026-12-19T05:00:10.000Z");
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const row = await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-real",
                tag: "real1",
                createdAt: new Date(now.getTime() - 20_000),
            });

            const seenTokens = [];
            const origClaim = iso.catalog.claimToolsSandboxCleanupBatch.bind(iso.catalog);
            iso.catalog.claimToolsSandboxCleanupBatch = async (opts) => {
                seenTokens.push(opts.workerId);
                return origClaim(opts);
            };

            const released = [];
            const provider = {
                id: "prov-real",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                async stop(req) { released.push(req.binding.allocationId); },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog: iso.catalog,
                workerId: "worker:fallback",
                getProvider: (id) => (id === "prov-real" ? provider : undefined),
                listLocalProviderIds: () => ["prov-real"],
                now: () => now,
            });

            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                processor: proc,
                hasProvider: true,
                workerNodeId: "worker-prov-1",
                now: () => now,
            });

            // Pass 1: claims and completes the queued row -> busy
            const r1 = await handler(visit.context);
            expect(r1.outcome).toBe("busy");
            expect(r1.output).toEqual({
                at: now.toISOString(),
                observed: 0,
                stopped: 0,
                claimed: 1,
                completed: 1,
                failed: 0,
                waiting: 0,
                deferred: 0,
                workerHasProvider: true,
                openOver5m: 0,
                oldestOpenSeconds: null,
            });
            expect(released).toEqual([row.allocId]);

            // Pass 2: queue is empty -> idle, and uses a distinct ownerToken
            now = new Date("2026-12-19T05:00:12.000Z");
            const r2 = await handler(visit.context);
            expect(r2.outcome).toBe("idle");
            expect(r2.output.claimed).toBe(0);
            expect(r2.output.completed).toBe(0);

            expect(seenTokens).toHaveLength(2);
            expect(seenTokens[0]).toMatch(new RegExp(`^pass:worker-prov-1:${visit.runId}:${visit.nodeExecutionId}:`));
            expect(seenTokens[1]).toMatch(new RegExp(`^pass:worker-prov-1:${visit.runId}:${visit.nodeExecutionId}:`));
            expect(seenTokens[0]).not.toBe(seenTokens[1]);

            const ctl = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctl.passCount).toBe(2);
            expect(ctl.providerlessPassCount).toBe(0);
            expect(ctl.lastPass).toEqual(r2.output);

            // Pass 3 & 4: observer and sweep counts — stopped > 0 => busy; observed > 0 with stopped=0 & claimed=0 => idle
            let syntheticBatch = { observed: 2, stopped: 1, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
            const synthHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-prov-1",
                now: () => now,
                runProcessOnce: async () => syntheticBatch,
            });

            now = new Date("2026-12-19T05:00:14.000Z");
            const r3 = await synthHandler(visit.context);
            expect(r3.outcome).toBe("busy");
            expect(r3.output.observed).toBe(2);
            expect(r3.output.stopped).toBe(1);

            syntheticBatch = { observed: 3, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
            now = new Date("2026-12-19T05:00:16.000Z");
            const r4 = await synthHandler(visit.context);
            expect(r4.outcome).toBe("idle");
            expect(r4.output.observed).toBe(3);
            expect(r4.output.stopped).toBe(0);
        } finally {
            await iso.cleanup();
        }
    });

    it("rate-limits open>5m warnings to at most once a minute per Worker and logs sanitized processOnce failures", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_warn");
        try {
            let now = new Date("2026-12-19T05:00:10.000Z");
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-other",
                tag: "old1",
                createdAt: new Date(now.getTime() - 360_000),
            });

            const warnings = [];
            const errors = [];
            let shouldThrow = false;
            const secretSandboxId = `sbx-${randomUUID()}`;
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-warn-1",
                now: () => now,
                logWarn: (line) => warnings.push(line),
                logError: (line) => errors.push(line),
                runProcessOnce: async () => {
                    if (shouldThrow) {
                        throw Object.assign(
                            new Error(`claim failed on ${secretSandboxId} for ${visit.runId}`),
                            { code: "PROVIDER_UNAVAILABLE" },
                        );
                    }
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            // t = 0: logs warning
            await handler(visit.context);
            expect(warnings).toHaveLength(1);

            // t = +30s: suppressed by 1/min rate limit
            now = new Date(now.getTime() + 30_000);
            await handler(visit.context);
            expect(warnings).toHaveLength(1);

            // t = +61s: logs again
            now = new Date(now.getTime() + 31_000);
            await handler(visit.context);
            expect(warnings).toHaveLength(2);

            // processOnce error is logged and returned sanitized with zero ids
            shouldThrow = true;
            const failRes = await handler(visit.context);
            expect(failRes).toHaveProperty("error");
            expect(failRes.error.details).toEqual({ errorCode: "PROVIDER_UNAVAILABLE" });
            const serialized = JSON.stringify(failRes);
            expect(UUID_RE.test(serialized)).toBe(false);
            expect(serialized).not.toContain(secretSandboxId);
            expect(errors).toHaveLength(1);
            expect(UUID_RE.test(errors[0])).toBe(false);
            expect(errors[0]).not.toContain(secretSandboxId);
        } finally {
            await iso.cleanup();
        }
    });

    it("warns about late releases also when the provider never answers and the pass ends at its limit", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_mute");
        try {
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema, { enteredAt: new Date(Date.now() - 1_000) });
            await iso.catalog.createSystemWorkflowControl({ ref: TOOLS_SANDBOX_CLEANUP_REF, minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256 });
            const { sandboxId } = await seedResourceCleanupRow(iso.pool, iso.schema, { providerId: "prov-mute", tag: "mute", createdAt: new Date(Date.now() - 360_000) });
            const warnings = [];
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog, hasProvider: true, workerNodeId: "worker-mute", maxBudgetMs: 3_000,
                logWarn: (line) => warnings.push(line), logError: () => {},
                runProcessOnce: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
            });
            const result = await handler(visit.context);
            expect(result.error.details).toEqual({ errorCode: "OPERATION_TIMEOUT" });
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).not.toContain(sandboxId);
        } finally {
            await iso.cleanup();
        }
    });

    it("goes on with the work when the look for late releases fails or gets no answer, and warns with the next read that works", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_look");
        try {
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema, { enteredAt: new Date(Date.now() - 1_000) });
            await iso.catalog.createSystemWorkflowControl({ ref: TOOLS_SANDBOX_CLEANUP_REF, minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256 });
            await seedResourceCleanupRow(iso.pool, iso.schema, { providerId: "prov-look", tag: "look", createdAt: new Date(Date.now() - 360_000) });
            const read = iso.catalog.readToolsSandboxCleanupHealth.bind(iso.catalog);
            for (const broken of [async () => { throw new Error("secret-host is away"); }, () => new Promise(() => {})]) {
                const warnings = [], errors = [];
                let worked = 0;
                vi.spyOn(iso.catalog, "readToolsSandboxCleanupHealth").mockImplementationOnce(broken).mockImplementation(read);
                const handler = createToolsSandboxCleanupPassHandler({
                    catalog: iso.catalog, hasProvider: true, workerNodeId: "worker-look", lateLookTimeoutMs: 200,
                    logWarn: (line) => warnings.push(line), logError: (line) => errors.push(line),
                    runProcessOnce: async () => { worked += 1; return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 }; },
                });
                expect(await handler(visit.context)).toMatchObject({ outcome: "idle" });
                expect([worked, warnings.length, errors.length]).toEqual([1, 1, 1]);
                expect(errors[0]).toMatch(/^\[ToolsSandboxCleanup\] Look for late releases failed, and the pass goes on \([A-Z_]+\)/);
                expect(errors[0]).not.toContain("secret-host");
            }
        } finally {
            vi.restoreAllMocks();
            await iso.cleanup();
        }
    });

    it("T01 D1 & D3: failToolsSandboxCleanupItem returns boolean, stale pass does not count failed/poisoned, blank ownerToken rejected", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_t01d");
        try {
            const row = await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-d1",
                tag: "d1",
            });

            const enteredA = deferred();
            const releaseA = deferred();
            const enteredB = deferred();
            const releaseB = deferred();
            let call = 0;
            const provider = {
                id: "prov-d1",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                stop() {
                    call += 1;
                    if (call === 1) {
                        enteredA.resolve();
                        return releaseA.promise;
                    }
                    enteredB.resolve();
                    return releaseB.promise;
                },
            };

            const poisonCalls = [];
            const proc = new ToolsSandboxCleanupProcessor({
                catalog: iso.catalog,
                workerId: "worker:d1",
                getProvider: (id) => (id === "prov-d1" ? provider : undefined),
                listLocalProviderIds: () => ["prov-d1"],
                maxAttemptsBeforeAlert: 1,
                leaseDurationMs: 60_000,
                onPoisonItem: (item, err) => poisonCalls.push({ cleanupId: item.cleanupId, err }),
            });

            // T01 D3: blank / whitespace ownerToken rejected before claiming
            await expect(proc.processOnce({ ownerToken: "" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
            await expect(proc.processOnce({ ownerToken: "   \t  " })).rejects.toMatchObject({ code: "INVALID_INPUT" });

            // T01 D1: Pass A claims, lease expires, Pass B reclaims; Pass A fails -> fail returns false, counts 0 failed/poisoned
            const passA = proc.processOnce({ ownerToken: "pass:w1:r1:e1:tok-a" });
            await enteredA.promise;

            await iso.pool.query(
                `UPDATE ${qId(iso.schema)}.tools_sandbox_cleanup
                    SET lease_expires_at = now() - interval '5 seconds'
                  WHERE cleanup_id = $1`,
                [row.cleanupId],
            );

            const passB = proc.processOnce({ ownerToken: "pass:w1:r1:e2:tok-b" });
            await enteredB.promise;

            // Direct stale fail check returns false
            const directStale = await iso.catalog.failToolsSandboxCleanupItem(row.cleanupId, "pass:w1:r1:e1:tok-wrong", {
                errorCode: "PROVIDER_UNAVAILABLE",
                errorMessage: "wrong owner",
                retryDelayMs: 500,
            });
            expect(directStale).toBe(false);

            // Stale Pass A fails its release -> must NOT count as failed or poisoned
            releaseA.reject(Object.assign(new Error("stale fail"), { code: "PROVIDER_UNAVAILABLE" }));
            const batchA = await passA;
            expect(batchA.claimed).toBe(1);
            expect(batchA.failed).toBe(0);
            expect(batchA.poisoned).toBe(0);
            expect(poisonCalls).toHaveLength(0);

            // Active Pass B fails its release -> takes effect (returns true) and counts failed: 1, poisoned: 1
            releaseB.reject(Object.assign(new Error("live fail"), { code: "PROVIDER_UNAVAILABLE" }));
            const batchB = await passB;
            expect(batchB.claimed).toBe(1);
            expect(batchB.failed).toBe(1);
            expect(batchB.poisoned).toBe(1);
            expect(poisonCalls).toHaveLength(1);
        } finally {
            await iso.cleanup();
        }
    });

    it("F3: delayed old provider and providerless passes across manager restart write nothing to replacement run counters or last_pass", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_f3_mgr_restart");
        try {
            const s = qId(iso.schema);
            const tOld = new Date("2026-12-19T05:00:10.000Z");
            const tNew = new Date("2026-12-19T05:00:20.000Z");
            const life1 = `mgr-life-old-${randomUUID()}`;
            const life2 = `mgr-life-new-${randomUUID()}`;

            const oldVisit = await seedManagerAndActiveVisit(iso.pool, iso.schema, { lifetimeId: life1 });
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // Start a provider pass and a providerless pass on old run R1 (lifetime L1); hold both past entry checks.
            const enteredOldProv = deferred();
            const releaseOldProv = deferred();
            const oldProvHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-old-prov",
                now: () => tOld,
                runProcessOnce: async () => {
                    enteredOldProv.resolve();
                    await releaseOldProv.promise;
                    return { observed: 9, stopped: 9, claimed: 9, completed: 9, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            const enteredOldNoProv = deferred();
            const releaseOldNoProv = deferred();
            const gatedCatalog = Object.assign(Object.create(iso.catalog), {
                async readToolsSandboxCleanupHealth(opts) {
                    enteredOldNoProv.resolve();
                    await releaseOldNoProv.promise;
                    return iso.catalog.readToolsSandboxCleanupHealth(opts);
                },
            });
            const oldNoProvHandler = createToolsSandboxCleanupPassHandler({
                catalog: gatedCatalog,
                hasProvider: false,
                workerNodeId: "worker-old-noprov",
                now: () => tOld,
            });

            const oldProvPromise = oldProvHandler(oldVisit.context);
            const oldNoProvPromise = oldNoProvHandler(oldVisit.context);
            await Promise.all([enteredOldProv.promise, enteredOldNoProv.promise]);

            // Simulate manager restart (lifetime L1 -> L2), old run cancellation, counter reset, and replacement run R2 admission.
            await iso.pool.query(
                `UPDATE ${s}.workflow_node_executions
                    SET state = 'completed', outcome = 'cancelled', result_kind = 'runtime_error',
                        error = '{"code":"cancelled","message":"Manager restarted."}', output = NULL,
                        winner = 'delete', completed_at = now()
                  WHERE run_id = $1 AND state = 'pending'`,
                [oldVisit.runId],
            );
            await iso.pool.query(
                `UPDATE ${s}.workflow_runs
                    SET status = 'cancelled', paused_from = NULL, finished_at = now(), updated_at = now()
                  WHERE run_id = $1`,
                [oldVisit.runId],
            );
            await iso.pool.query(
                `UPDATE ${s}.sessions
                    SET deleted_at = now(), updated_at = now()
                  WHERE session_id = $1`,
                [oldVisit.wfSessionId],
            );
            await iso.pool.query(
                `UPDATE ${s}.sessions
                    SET lifetime_id = $2, updated_at = now()
                  WHERE session_id = $1`,
                [SANDBOX_MANAGER_SESSION_ID, life2],
            );
            await iso.catalog.resetSystemWorkflowPassCounters({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                clearStaleHoldForLifetimeId: life2,
            });
            const newVisit = await seedManagerAndActiveVisit(iso.pool, iso.schema, { lifetimeId: life2 });

            // Replacement run R2 executes one pass and records its summary + passCount = 1.
            const newHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-new-prov",
                now: () => tNew,
                runProcessOnce: async () => ({
                    observed: 4,
                    stopped: 1,
                    claimed: 2,
                    completed: 2,
                    failed: 0,
                    deferred: 0,
                    poisoned: 0,
                }),
            });
            const newRes = await newHandler(newVisit.context);
            expect(newRes.outcome).toBe("busy");

            const ctlBeforeLate = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctlBeforeLate.passCount).toBe(1);
            expect(ctlBeforeLate.providerlessPassCount).toBe(0);
            expect(ctlBeforeLate.lastPass).toEqual(newRes.output);

            // Release both delayed old passes; neither may overwrite last_pass or increment counters.
            releaseOldProv.resolve();
            releaseOldNoProv.resolve();
            const [oldProvRes, oldNoProvRes] = await Promise.all([oldProvPromise, oldNoProvPromise]);

            const ctlAfterLate = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctlAfterLate.passCount).toBe(1);
            expect(ctlAfterLate.providerlessPassCount).toBe(0);
            expect(ctlAfterLate.lastPass).toEqual(newRes.output);

            // Neither late result leaks identifiers.
            expect(UUID_RE.test(JSON.stringify(oldProvRes))).toBe(false);
            expect(UUID_RE.test(JSON.stringify(oldNoProvRes))).toBe(false);
        } finally {
            await iso.cleanup();
        }
    });

    it("F3: delayed pass is fenced by exact run id, visit id, and control-row FOR UPDATE lock within the same manager lifetime", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_f3_run_visit_lock");
        try {
            const s = qId(iso.schema);
            const t1 = new Date("2026-12-19T05:00:10.000Z");
            const t2 = new Date("2026-12-19T05:00:15.000Z");
            const life1 = `mgr-life-same-${randomUUID()}`;

            const visit1 = await seedManagerAndActiveVisit(iso.pool, iso.schema, { lifetimeId: life1 });
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // Part A: same manager lifetime, same run R1 still running, but visit N1 already settled (duplicate delivery)
            const enteredDup = deferred();
            const releaseDup = deferred();
            const dupHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-dup-visit",
                now: () => t1,
                runProcessOnce: async () => {
                    enteredDup.resolve();
                    await releaseDup.promise;
                    return { observed: 3, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const dupPromise = dupHandler(visit1.context);
            await enteredDup.promise;

            // Mark visit N1 completed and insert next pending visit N2 on the SAME run R1.
            await iso.pool.query(
                `UPDATE ${s}.workflow_node_executions
                    SET state = 'completed', outcome = 'idle', result_kind = 'business',
                        output = '{}', winner = 'effect', completed_at = now()
                  WHERE node_execution_id = $1`,
                [visit1.nodeExecutionId],
            );
            const visit1Node2 = randomUUID();
            await iso.pool.query(
                `INSERT INTO ${s}.workflow_node_executions (
                    node_execution_id, run_id, scope_id, node_id, ordinal, node_type,
                    input, input_sha256, state, kv_revision, deadline_at, entered_at
                 ) VALUES ($1, $2, 'root', $3, 2, 'script', '{}'::jsonb, $4, 'pending', 1, $5, $6)`,
                [
                    visit1Node2,
                    visit1.runId,
                    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId,
                    "0".repeat(64),
                    new Date(t1.getTime() + 300_000),
                    t1,
                ],
            );

            releaseDup.resolve();
            const dupRes = await dupPromise;
            expect(UUID_RE.test(JSON.stringify(dupRes))).toBe(false);

            const ctlAfterDup = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctlAfterDup.passCount).toBe(0);
            expect(ctlAfterDup.providerlessPassCount).toBe(0);
            expect(ctlAfterDup.lastPass).toBeNull();

            // Part B: same manager lifetime L1, delayed pass waits on control-row FOR UPDATE lock while R1 is replaced by R2
            const enteredReplace = deferred();
            const releaseReplace = deferred();
            const r1Handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-r1-replace",
                now: () => t1,
                runProcessOnce: async () => {
                    enteredReplace.resolve();
                    await releaseReplace.promise;
                    return { observed: 7, stopped: 7, claimed: 7, completed: 7, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const r1Ctx = { ...visit1.context, nodeExecutionId: visit1Node2 };
            const r1Promise = r1Handler(r1Ctx);
            await enteredReplace.promise;

            // Acquire control-row FOR UPDATE on a separate client; release r1Promise so it blocks on the lock,
            // then end R1, reset counters, and commit under the lock.
            const lockClient = await iso.pool.connect();
            try {
                await lockClient.query("BEGIN ISOLATION LEVEL READ COMMITTED");
                await lockClient.query(
                    `SELECT ref FROM ${s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                    [TOOLS_SANDBOX_CLEANUP_REF],
                );
                releaseReplace.resolve();
                await lockClient.query(
                    `UPDATE ${s}.workflow_runs
                        SET status = 'failed', paused_from = NULL, finished_at = now(), updated_at = now()
                      WHERE run_id = $1`,
                    [visit1.runId],
                );
                await lockClient.query(
                    `UPDATE ${s}.system_workflow_control
                        SET pass_count = 0, providerless_pass_count = 0
                      WHERE ref = $1`,
                    [TOOLS_SANDBOX_CLEANUP_REF],
                );
                await lockClient.query("COMMIT");
            } catch (err) {
                await lockClient.query("ROLLBACK").catch(() => {});
                throw err;
            } finally {
                lockClient.release();
            }

            const r1Res = await r1Promise;
            expect(UUID_RE.test(JSON.stringify(r1Res))).toBe(false);

            // Admit replacement run R2 under the SAME manager lifetime L1 and verify R1 wrote nothing.
            const ctlAfterReplace = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctlAfterReplace.passCount).toBe(0);
            expect(ctlAfterReplace.providerlessPassCount).toBe(0);
            expect(ctlAfterReplace.lastPass).toBeNull();

            // Fresh pass on R2 under L1 still succeeds and writes normally.
            const visit2 = await seedManagerAndActiveVisit(iso.pool, iso.schema, { lifetimeId: life1 });
            const r2Handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-r2-same-life",
                now: () => t2,
                runProcessOnce: async () => ({
                    observed: 1,
                    stopped: 0,
                    claimed: 1,
                    completed: 1,
                    failed: 0,
                    deferred: 0,
                    poisoned: 0,
                }),
            });
            const r2Res = await r2Handler(visit2.context);
            expect(r2Res.outcome).toBe("busy");
            const ctlFinal = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctlFinal.passCount).toBe(1);
            expect(ctlFinal.lastPass).toEqual(r2Res.output);
        } finally {
            await iso.cleanup();
        }
    });

    it("counts retryable RELEASE_UNCONFIRMED as waiting (not failed) in pass summary and status while keeping queue attempts/backoff and processOnce.failed", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_wait");
        try {
            let now = new Date("2026-12-19T05:10:00.000Z");
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema, { enteredAt: now });
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // Legacy stored last_pass JSONB row without `waiting` must read back as waiting: 0.
            await iso.pool.query(
                `UPDATE ${qId(iso.schema)}.system_workflow_control
                    SET last_pass = $2::jsonb
                  WHERE ref = $1`,
                [
                    TOOLS_SANDBOX_CLEANUP_REF,
                    JSON.stringify({
                        at: "2026-12-19T05:09:00.000Z",
                        observed: 0,
                        stopped: 0,
                        claimed: 0,
                        completed: 0,
                        failed: 0,
                        deferred: 0,
                        workerHasProvider: true,
                        openOver5m: 0,
                        oldestOpenSeconds: null,
                    }),
                ],
            );
            const legacyCtl = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(legacyCtl?.lastPass?.waiting).toBe(0);

            const row = await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-wait",
                tag: "wait1",
                createdAt: new Date(now.getTime() - 20_000),
            });

            let releaseAttempts = 0;
            const retryAfterMs = 2_000;
            const provider = {
                id: "prov-wait",
                async listProfiles() { return []; },
                async acquire() { throw new Error("unused"); },
                async releaseSession() {}, async release() {},
                async stop() {
                    releaseAttempts += 1;
                    if (releaseAttempts <= 2) {
                        throw new ToolsSandboxProviderError({
                            code: "RELEASE_UNCONFIRMED",
                            retryable: true,
                            retryAfterMs,
                            message: `pod still shutting down (attempt ${releaseAttempts})`,
                        });
                    }
                },
            };

            const proc = new ToolsSandboxCleanupProcessor({
                catalog: iso.catalog,
                workerId: "worker:wait",
                getProvider: (id) => (id === "prov-wait" ? provider : undefined),
                listLocalProviderIds: () => ["prov-wait"],
                now: () => now,
            });

            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                processor: proc,
                hasProvider: true,
                workerNodeId: "worker-wait-1",
                now: () => now,
            });

            const statusTool = createToolsSandboxCleanupStatusTool({
                catalog: iso.catalog,
                now: () => now,
            });

            // Pass 1: provider answers RELEASE_UNCONFIRMED -> waiting: 1, failed: 0 in pass summary & status;
            // queue row attempts=1 and next_attempt_at = now + retryAfterMs.
            const r1 = await handler(visit.context);
            expect(r1.outcome).toBe("busy");
            expect(r1.output.claimed).toBe(1);
            expect(r1.output.completed).toBe(0);
            expect(r1.output.waiting).toBe(1);
            expect(r1.output.failed).toBe(0);

            const { rows: [dbAfter1] } = await iso.pool.query(
                `SELECT status, attempts, last_error_code, next_attempt_at
                   FROM ${qId(iso.schema)}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [row.cleanupId],
            );
            expect(dbAfter1.status).toBe("pending");
            expect(Number(dbAfter1.attempts)).toBe(1);
            expect(dbAfter1.last_error_code).toBe("RELEASE_UNCONFIRMED");
            expect(new Date(dbAfter1.next_attempt_at).getTime()).toBe(now.getTime() + retryAfterMs);

            const st1 = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(st1.lastPass?.waiting).toBe(1);
            expect(st1.lastPass?.failed).toBe(0);

            // Pass 2: after backoff, provider answers RELEASE_UNCONFIRMED again -> waiting: 1, failed: 0;
            // queue row attempts=2 and next_attempt_at advances by retryAfterMs again.
            now = new Date(now.getTime() + retryAfterMs);
            const r2 = await handler(visit.context);
            expect(r2.outcome).toBe("busy");
            expect(r2.output.claimed).toBe(1);
            expect(r2.output.completed).toBe(0);
            expect(r2.output.waiting).toBe(1);
            expect(r2.output.failed).toBe(0);

            const { rows: [dbAfter2] } = await iso.pool.query(
                `SELECT status, attempts, last_error_code, next_attempt_at
                   FROM ${qId(iso.schema)}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [row.cleanupId],
            );
            expect(dbAfter2.status).toBe("pending");
            expect(Number(dbAfter2.attempts)).toBe(2);
            expect(dbAfter2.last_error_code).toBe("RELEASE_UNCONFIRMED");
            expect(new Date(dbAfter2.next_attempt_at).getTime()).toBe(now.getTime() + retryAfterMs);

            const st2 = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(st2.lastPass?.waiting).toBe(1);
            expect(st2.lastPass?.failed).toBe(0);

            // Pass 3: provider confirms release -> completed: 1, waiting: 0, failed: 0.
            now = new Date(now.getTime() + retryAfterMs);
            const r3 = await handler(visit.context);
            expect(r3.outcome).toBe("busy");
            expect(r3.output.claimed).toBe(1);
            expect(r3.output.completed).toBe(1);
            expect(r3.output.waiting).toBe(0);
            expect(r3.output.failed).toBe(0);

            const { rows: [dbAfter3] } = await iso.pool.query(
                `SELECT status FROM ${qId(iso.schema)}.tools_sandbox_cleanup WHERE cleanup_id = $1`,
                [row.cleanupId],
            );
            expect(dbAfter3.status).toBe("completed");

            const st3 = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(st3.lastPass?.completed).toBe(1);
            expect(st3.lastPass?.waiting).toBe(0);
            expect(st3.lastPass?.failed).toBe(0);

            // Direct processOnce() keeps failed: 1 AND reports waiting: 1 for RELEASE_UNCONFIRMED;
            // non-waiting failure (PROVIDER_UNAVAILABLE) reports failed: 1, waiting: 0 in both processOnce and pass/status.
            const waitRow2 = await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-wait2",
                tag: "wait2",
                createdAt: new Date(now.getTime() - 20_000),
            });
            const failRow = await seedResourceCleanupRow(iso.pool, iso.schema, {
                providerId: "prov-err",
                tag: "err1",
                createdAt: new Date(now.getTime() - 20_000),
            });
            const procDirect = new ToolsSandboxCleanupProcessor({
                catalog: iso.catalog,
                workerId: "worker:wait-direct",
                getProvider: (id) => {
                    if (id === "prov-wait2") {
                        return {
                            id,
                            async listProfiles() { return []; },
                            async acquire() { throw new Error("unused"); },
                            async releaseSession() {}, async release() {},
                            async stop() {
                                throw new ToolsSandboxProviderError({
                                    code: "RELEASE_UNCONFIRMED",
                                    retryable: true,
                                    retryAfterMs: 1_000,
                                    message: "still closing",
                                });
                            },
                        };
                    }
                    if (id === "prov-err") {
                        return {
                            id,
                            async listProfiles() { return []; },
                            async acquire() { throw new Error("unused"); },
                            async releaseSession() {}, async release() {},
                            async stop() {
                                throw new ToolsSandboxProviderError({
                                    code: "PROVIDER_UNAVAILABLE",
                                    retryable: true,
                                    message: "backend outage",
                                });
                            },
                        };
                    }
                    return undefined;
                },
                listLocalProviderIds: () => ["prov-wait2", "prov-err"],
                now: () => now,
            });
            const directBatch = await procDirect.processOnce();
            expect(directBatch.claimed).toBe(2);
            expect(directBatch.failed).toBe(2);
            expect(directBatch.waiting).toBe(1);
            expect(waitRow2.cleanupId).toBeGreaterThan(0);
            expect(failRow.cleanupId).toBeGreaterThan(0);

            // Passing that mixed batch through pass handler reports waiting: 1, failed: 1 in summary and status.
            now = new Date(now.getTime() + 1_000);
            const mixedHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                processor: procDirect,
                hasProvider: true,
                workerNodeId: "worker-wait-mixed",
                now: () => now,
            });
            const rMixed = await mixedHandler(visit.context);
            expect(rMixed.output.waiting).toBe(1);
            expect(rMixed.output.failed).toBe(1);
            const stMixed = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
            expect(stMixed.lastPass?.waiting).toBe(1);
            expect(stMixed.lastPass?.failed).toBe(1);
        } finally {
            await iso.cleanup();
        }
    });
});

describe("The sweep of the providers", () => {
    it("each pass of a Worker with a provider asks for it, and a paused run or a Worker without a provider does not", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_pass_sweep");
        try {
            const visit = await seedManagerAndActiveVisit(iso.pool, iso.schema);
            const asked = [];
            const worker = (hasProvider) => createToolsSandboxCleanupPassHandler({ catalog: iso.catalog, hasProvider, workerNodeId: "one", now: () => new Date(visit.context.enteredAt.getTime() + 1_000), logWarn: () => {}, logError: () => {},
                runProcessOnce: async ({ withSweep }) => { asked.push(withSweep); return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, waiting: 0, deferred: 0, poisoned: 0 }; } });
            await worker(true)(visit.context);
            await worker(false)(visit.context);
            await iso.pool.query(`UPDATE ${qId(iso.schema)}.workflow_runs SET status = 'paused', paused_from = 'running'`);
            await worker(true)({ ...visit.context, runStatus: "paused" });
            expect(asked).toEqual([true]);
        } finally {
            await iso.cleanup();
        }
    });
});
