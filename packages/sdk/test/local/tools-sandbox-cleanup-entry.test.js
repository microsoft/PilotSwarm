import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    loadSystemWorkflow,
} from "../../src/workflow/system-workflows.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";
import {
    registerWorkflow,
    WORKFLOW_ACTIVITIES,
} from "../../src/workflow/runtime.ts";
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

async function createIsolatedCatalog(prefix) {
    const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await ensureTestCatalogSchema(schema, { store: getEnv().store });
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

async function seedManagerSession(pool, schema, opts = {}) {
    const s = qId(schema);
    const sessionId = opts.sessionId ?? SANDBOX_MANAGER_SESSION_ID;
    const lifetimeId = opts.lifetimeId ?? `mgr-life-${randomUUID()}`;
    const deletedAt = opts.deletedAt ?? null;
    const state = opts.state ?? "idle";
    await pool.query(
        `INSERT INTO ${s}.sessions
            (session_id, is_system, session_kind, agent_id, lifetime_id, state, deleted_at)
         VALUES ($1, TRUE, 'agent', 'sandbox-manager', $2, $3, $4)`,
        [sessionId, lifetimeId, state, deletedAt],
    );
    return { sessionId, lifetimeId };
}

async function seedVisit(pool, schema, opts = {}) {
    const s = qId(schema);
    if (opts.endPriorActive !== false) {
        await pool.query(
            `UPDATE ${s}.workflow_runs
                SET status = 'cancelled', paused_from = NULL, finished_at = now(), updated_at = now()
              WHERE system_ref IS NOT NULL AND mode = 'live' AND status IN ('admitted', 'running', 'paused')`,
        );
    }
    const managerSessionId = opts.managerSessionId ?? SANDBOX_MANAGER_SESSION_ID;
    const wfSessionId = opts.workflowSessionId ?? randomUUID();
    const runId = opts.runId ?? randomUUID();
    const nodeExecutionId = opts.nodeExecutionId ?? randomUUID();
    const sessionSystemRef = opts.sessionSystemRef !== undefined
        ? opts.sessionSystemRef
        : TOOLS_SANDBOX_CLEANUP_REF;
    const runSystemRef = opts.runSystemRef !== undefined
        ? opts.runSystemRef
        : TOOLS_SANDBOX_CLEANUP_REF;
    const version = opts.version ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version;
    const yamlSha256 = opts.yamlSha256 ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256;
    const runYamlSha256 = opts.runYamlSha256 ?? yamlSha256;
    const lifetimeId = opts.lifetimeId ?? `mgr-life-${randomUUID()}`;
    const mode = opts.mode ?? "live";
    const testAgentMode = mode === "test" ? (opts.testAgentMode ?? "mocked") : null;
    const status = opts.status ?? "running";
    const pausedFrom = status === "paused" ? (opts.pausedFrom ?? "running") : null;
    const stop = opts.stop ?? null;
    const nodeId = opts.nodeId ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId;
    const nodeType = opts.nodeType ?? "script";
    const nodeState = opts.nodeState ?? "pending";
    const enteredAt = opts.enteredAt ?? new Date("2026-12-19T05:00:00.000Z");
    const deadlineAt = opts.deadlineAt !== undefined
        ? opts.deadlineAt
        : new Date(enteredAt.getTime() + 300_000);
    const wfDeletedAt = opts.wfDeletedAt ?? null;

    await pool.query(
        `INSERT INTO ${s}.sessions
            (session_id, parent_session_id, is_system, session_kind, system_ref, state, deleted_at)
         VALUES ($1, $2, FALSE, 'workflow', $3, 'running', $4)`,
        [wfSessionId, managerSessionId, sessionSystemRef, wfDeletedAt],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', $3, 'published', 1, 1, $4, 'ir-sha-entry', $5, TRUE)`,
        [wfSessionId, managerSessionId, version, runYamlSha256, enteredAt],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', $2, TRUE, '[]', 'tools-sandbox-cleanup', $3, '{}', 'ir-sha-entry', '{"kind":"system"}')`,
        [wfSessionId, runYamlSha256, version],
    );
    const isMarked = runSystemRef !== null;
    const stopRequestedAt = stop ? new Date(stop.requestedAt) : null;
    const stopDeadlineAt = stop ? new Date(stop.deadlineAt ?? (stopRequestedAt.getTime() + 60_000)) : null;
    const stopRequest = stop
        ? JSON.stringify({
            operationId: stop.operationId ?? `stop-op-${runId}`,
            reason: stop.reason ?? null,
            actor: stop.actor ?? { kind: "person", name: "admin" },
            graceSeconds: stop.graceSeconds ?? 60,
        })
        : null;
    await pool.query(
        `INSERT INTO ${s}.workflow_runs (
            run_id, workflow_session_id, mode, test_agent_mode, revision, yaml_sha256, ir_sha256,
            inputs, controller_instance_id, start_operation_id, status, paused_from,
            stop_requested_at, stop_deadline_at, stop_request,
            kv, kv_revision,
            system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id,
            created_at, updated_at
         ) VALUES (
            $1, $2, $3, $4, 1, $5, 'ir-sha-entry',
            '{}'::jsonb, $6, $7, $8, $9,
            $10, $11, $12,
            '{}'::jsonb, 1,
            $13, $14, $15, $16,
            $17, $17
         )`,
        [
            runId,
            wfSessionId,
            mode,
            testAgentMode,
            runYamlSha256,
            `session-${wfSessionId}`,
            `op-${runId}`,
            status,
            pausedFrom,
            stopRequestedAt,
            stopDeadlineAt,
            stopRequest,
            isMarked ? runSystemRef : null,
            isMarked ? version : null,
            isMarked ? yamlSha256 : null,
            isMarked ? lifetimeId : null,
            enteredAt,
        ],
    );
    const isCompleted = nodeState === "completed";
    await pool.query(
        `INSERT INTO ${s}.workflow_node_executions (
            node_execution_id, run_id, scope_id, node_id, ordinal, node_type,
            input, input_sha256, state, outcome, result_kind, output, winner,
            kv_revision, deadline_at, entered_at, completed_at
         ) VALUES (
            $1, $2, 'root', $3, 1, $4,
            '{}'::jsonb, $5, $6, $7, $8, $9, $10,
            1, $11, $12, $13
         )`,
        [
            nodeExecutionId,
            runId,
            nodeId,
            nodeType,
            "0".repeat(64),
            nodeState,
            isCompleted ? "idle" : null,
            isCompleted ? "business" : null,
            isCompleted ? "{}" : null,
            isCompleted ? "effect" : null,
            deadlineAt,
            enteredAt,
            isCompleted ? enteredAt : null,
        ],
    );

    const context = {
        runId,
        workflowSessionId: wfSessionId,
        marker: opts.contextMarker ?? TOOLS_SANDBOX_CLEANUP_REF,
        version: opts.contextVersion !== undefined ? opts.contextVersion : (isMarked ? version : null),
        yamlSha256: opts.contextYamlSha256 !== undefined ? opts.contextYamlSha256 : (isMarked ? yamlSha256 : null),
        managerLifetimeId: opts.contextManagerLifetimeId !== undefined ? opts.contextManagerLifetimeId : (isMarked ? lifetimeId : null),
        nodeId: opts.contextNodeId ?? nodeId,
        nodeExecutionId: opts.contextNodeExecutionId ?? nodeExecutionId,
        attempt: 1,
        mode: opts.contextMode ?? mode,
        runStatus: opts.contextRunStatus ?? status,
        stopping: opts.contextStopping ?? Boolean(stop),
        enteredAt,
        deadlineAt: opts.contextDeadlineAt ?? deadlineAt,
        signal: opts.signal ?? new AbortController().signal,
    };

    return { runId, wfSessionId, nodeExecutionId, lifetimeId, enteredAt, deadlineAt, context };
}

function assertFailureHasNoIds(result, forbidden = []) {
    expect(result).toHaveProperty("error");
    const serialized = JSON.stringify(result);
    expect(UUID_RE.test(serialized)).toBe(false);
    for (const token of forbidden) {
        if (token) expect(serialized).not.toContain(token);
    }
}

describe("T12: ToolsSandbox cleanup SDK pass handler — native entry contract & marker-based retire", () => {
    it("refuses unmarked run, unmarked workflow session, and test-mode runs with id-free failure text", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_unmarked");
        try {
            const now = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            let processCalls = 0;
            const workerNodeId = "worker-entry-secret-01";
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId,
                now: () => now,
                runProcessOnce: async () => {
                    processCalls += 1;
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            // 1. Unmarked run in DB (system_ref IS NULL)
            const unmarkedRun = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                runSystemRef: null,
                contextVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                contextYamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                contextManagerLifetimeId: mgr.lifetimeId,
            });
            const r1 = await handler(unmarkedRun.context);
            assertFailureHasNoIds(r1, [unmarkedRun.runId, unmarkedRun.wfSessionId, unmarkedRun.nodeExecutionId, mgr.lifetimeId, workerNodeId]);
            expect(r1.error.details).toEqual({ errorCode: "SYSTEM_WORKFLOW_LOCKED" });

            // 2. Marked run but unmarked Workflow session (sessions.system_ref IS NULL)
            const unmarkedSession = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                sessionSystemRef: null,
            });
            const r2 = await handler(unmarkedSession.context);
            assertFailureHasNoIds(r2, [unmarkedSession.runId, unmarkedSession.wfSessionId, unmarkedSession.nodeExecutionId, mgr.lifetimeId, workerNodeId]);
            expect(r2.error.details).toEqual({ errorCode: "SYSTEM_WORKFLOW_LOCKED" });

            // 3. Test-mode run
            const testRun = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                mode: "test",
            });
            const r3 = await handler(testRun.context);
            assertFailureHasNoIds(r3, [testRun.runId, testRun.wfSessionId, testRun.nodeExecutionId, mgr.lifetimeId, workerNodeId]);
            expect(r3.error.details).toEqual({ errorCode: "SYSTEM_WORKFLOW_LOCKED" });

            expect(processCalls).toBe(0);
        } finally {
            await iso.cleanup();
        }
    });

    it("refuses stale manager lifetime, wrong visit, non-pending node, expired deadline, and aborted signal", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_gates");
        try {
            let currentNow = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            let processCalls = 0;
            const workerNodeId = "worker-entry-gates-02";
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId,
                now: () => currentNow,
                runProcessOnce: async () => {
                    processCalls += 1;
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            // 1. Stale manager lifetime
            const staleLife = `mgr-old-${randomUUID()}`;
            const staleVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: staleLife,
                status: "running",
            });
            const rStale = await handler(staleVisit.context);
            assertFailureHasNoIds(rStale, [staleVisit.runId, staleVisit.wfSessionId, staleLife, mgr.lifetimeId, workerNodeId]);
            expect(rStale.error.details).toEqual({ errorCode: "STALE_MANAGER_LIFETIME" });

            // 2. Wrong nodeId (not descriptor.passStateId)
            const wrongNode = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                nodeId: "other_script",
                status: "running",
            });
            const rWrongNode = await handler(wrongNode.context);
            assertFailureHasNoIds(rWrongNode, [wrongNode.runId, wrongNode.nodeExecutionId, workerNodeId]);

            // 3. Non-pending node execution (already completed)
            const completedNode = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                nodeState: "completed",
                status: "running",
            });
            const rNotPending = await handler(completedNode.context);
            assertFailureHasNoIds(rNotPending, [completedNode.runId, completedNode.nodeExecutionId, workerNodeId]);

            // 4. Unknown nodeExecutionId (wrong visit)
            const wrongExecId = randomUUID();
            const rMissingNode = await handler({
                ...completedNode.context,
                nodeExecutionId: wrongExecId,
            });
            assertFailureHasNoIds(rMissingNode, [completedNode.runId, wrongExecId, workerNodeId]);

            // 5. Expired deadline (past 300s visit deadline)
            const liveVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                enteredAt: new Date("2026-12-19T05:00:00.000Z"),
                deadlineAt: new Date("2026-12-19T05:05:00.000Z"),
                status: "running",
            });
            currentNow = new Date("2026-12-19T05:05:00.001Z");
            const rExpired = await handler(liveVisit.context);
            assertFailureHasNoIds(rExpired, [liveVisit.runId, liveVisit.nodeExecutionId, workerNodeId]);
            expect(rExpired.error.code).toBe("timed_out");
            expect(rExpired.error.details).toEqual({ errorCode: "OPERATION_TIMEOUT" });

            // 6. Pre-aborted signal
            currentNow = new Date("2026-12-19T05:00:10.000Z");
            const ac = new AbortController();
            ac.abort(new DOMException("draining worker", "AbortError"));
            const rAborted = await handler({ ...liveVisit.context, signal: ac.signal });
            assertFailureHasNoIds(rAborted, [liveVisit.runId, liveVisit.nodeExecutionId, workerNodeId]);
            expect(rAborted.error.details).toEqual({ errorCode: "ABORTED" });

            expect(processCalls).toBe(0);
        } finally {
            await iso.cleanup();
        }
    });

    it("refuses VERSION_AHEAD and same-version DIGEST_MISMATCH with id-free failure text", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_ver");
        try {
            const now = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            let processCalls = 0;
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-ver-01",
                now: () => now,
                runProcessOnce: async () => {
                    processCalls += 1;
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            // 1. Run version ahead of Worker (2.0.0 > 1.0.0)
            const aheadVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                version: "2.0.0",
                yamlSha256: "b".repeat(64),
            });
            const rAhead = await handler(aheadVisit.context);
            assertFailureHasNoIds(rAhead, [aheadVisit.runId, aheadVisit.wfSessionId, "worker-ver-01"]);
            expect(rAhead.error.details).toEqual({ errorCode: "VERSION_AHEAD" });

            // 2. Same version (1.0.0) but wrong YAML digest
            const badDigestVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                yamlSha256: "c".repeat(64),
            });
            const rDigest = await handler(badDigestVisit.context);
            assertFailureHasNoIds(rDigest, [badDigestVisit.runId, badDigestVisit.wfSessionId, "worker-ver-01"]);
            expect(rDigest.error.details).toEqual({ errorCode: "DIGEST_MISMATCH" });

            expect(processCalls).toBe(0);
            // Neither failure created or altered the control row
            expect(await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF)).toBeNull();
        } finally {
            await iso.cleanup();
        }
    });

    it("settles paused and stopping visits as idle with zero counts and no work started", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_pause");
        try {
            const now = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            let processCalls = 0;
            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-pause-01",
                now: () => now,
                runProcessOnce: async () => {
                    processCalls += 1;
                    return { observed: 1, stopped: 1, claimed: 1, completed: 1, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            // 1. Paused run settles as idle
            const pausedVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                status: "paused",
            });
            const rPaused = await handler(pausedVisit.context);
            expect(rPaused).toMatchObject({
                outcome: "idle",
                output: {
                    at: now.toISOString(),
                    observed: 0,
                    stopped: 0,
                    claimed: 0,
                    completed: 0,
                    failed: 0,
                    deferred: 0,
                    workerHasProvider: true,
                    openOver5m: 0,
                    oldestOpenSeconds: null,
                },
            });

            // 2. Stopping run settles as idle
            const stoppingVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                status: "running",
                stop: { requestedAt: now.toISOString(), reason: "admin stop" },
            });
            const rStopping = await handler(stoppingVisit.context);
            expect(rStopping).toMatchObject({
                outcome: "idle",
                output: {
                    observed: 0,
                    stopped: 0,
                    claimed: 0,
                    completed: 0,
                    failed: 0,
                    deferred: 0,
                },
            });

            // 3. Paused older-version run on a newer Worker STILL settles as idle (never raises floor or retires)
            const pausedOldVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                status: "paused",
            });
            const v2Descriptor = {
                ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
                version: "2.0.0",
                sha256: "d".repeat(64),
            };
            const v2Handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                descriptor: v2Descriptor,
                hasProvider: true,
                workerNodeId: "worker-pause-v2",
                now: () => now,
                runProcessOnce: async () => {
                    processCalls += 1;
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const rPausedOld = await v2Handler(pausedOldVisit.context);
            expect(rPausedOld.outcome).toBe("idle");
            const ctlAfterPausedOld = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctlAfterPausedOld.minVersion).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(ctlAfterPausedOld.passCount).toBe(0);
            expect(processCalls).toBe(0);
        } finally {
            await iso.cleanup();
        }
    });

    it("retires an older pinned run by marker after raising the version floor under the control-row lock", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_retire");
        try {
            const now = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: "1.0.0",
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const v1Visit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                version: "1.0.0",
                yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                status: "running",
            });

            const v2Sha = "e".repeat(64);
            const v2Descriptor = {
                ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
                version: "2.0.0",
                sha256: v2Sha,
            };
            let processCalls = 0;
            const v2Handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                descriptor: v2Descriptor,
                hasProvider: true,
                workerNodeId: "worker-v2-01",
                now: () => now,
                runProcessOnce: async () => {
                    processCalls += 1;
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });

            const res = await v2Handler(v1Visit.context);
            expect(res).toMatchObject({
                outcome: "retire",
                output: {
                    at: now.toISOString(),
                    observed: 0,
                    stopped: 0,
                    claimed: 0,
                    completed: 0,
                    failed: 0,
                    deferred: 0,
                    workerHasProvider: true,
                    openOver5m: 0,
                    oldestOpenSeconds: null,
                },
            });
            expect(processCalls).toBe(0);

            const ctl = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctl.minVersion).toBe("2.0.0");
            expect(ctl.minVersionSha256).toBe(v2Sha);
            expect(ctl.passCount).toBe(0);
            expect(ctl.providerlessPassCount).toBe(0);

            // If another Worker at 2.0.0 has a mismatched sha256 against the floor, refuse with DIGEST_MISMATCH
            const badV2Handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                descriptor: { ...v2Descriptor, sha256: "f".repeat(64) },
                hasProvider: true,
                workerNodeId: "worker-v2-bad",
                now: () => now,
            });
            const badRes = await badV2Handler(v1Visit.context);
            assertFailureHasNoIds(badRes, [v1Visit.runId, v1Visit.wfSessionId, "worker-v2-bad"]);
            expect(badRes.error.details).toEqual({ errorCode: "DIGEST_MISMATCH" });
        } finally {
            await iso.cleanup();
        }
    });

    it("honors ctx.signal drain and visit budget timeout during an in-flight pass and sanitizes unexpected errors", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_abort");
        try {
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // 1. Mid-pass drain via ctx.signal
            const drainVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                enteredAt: new Date("2026-12-19T05:00:00.000Z"),
                deadlineAt: new Date("2026-12-19T05:05:00.000Z"),
            });
            const drainAc = new AbortController();
            let observedSignalAborted = false;
            let markDrainEntered;
            const drainEntered = new Promise((resolve) => { markDrainEntered = resolve; });
            const drainHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-drain-01",
                now: () => new Date("2026-12-19T05:00:01.000Z"),
                runProcessOnce: async ({ signal }) => {
                    await new Promise((resolve) => {
                        if (signal.aborted) {
                            observedSignalAborted = true;
                            markDrainEntered();
                            resolve();
                            return;
                        }
                        signal.addEventListener("abort", () => {
                            observedSignalAborted = true;
                            resolve();
                        }, { once: true });
                        markDrainEntered();
                    });
                    return { observed: 0, stopped: 0, claimed: 1, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const drainPromise = drainHandler({ ...drainVisit.context, signal: drainAc.signal });
            await drainEntered;
            drainAc.abort(new DOMException("worker drain", "AbortError"));
            const drainRes = await drainPromise;
            expect(observedSignalAborted).toBe(true);
            assertFailureHasNoIds(drainRes, [drainVisit.runId, drainVisit.wfSessionId, "worker-drain-01"]);
            expect(drainRes.error.details).toEqual({ errorCode: "ABORTED" });

            // 2. Budget timer expiry during in-flight pass
            const enteredAt = new Date("2026-12-19T05:00:00.000Z");
            const budgetEntryNow = new Date("2026-12-19T05:00:00.010Z");
            const deadlineAt = new Date("2026-12-19T05:00:00.060Z");
            const budgetVisit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                enteredAt,
                deadlineAt,
            });
            let budgetSignalAborted = false;
            const budgetHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-budget-01",
                now: () => budgetEntryNow,
                runProcessOnce: async ({ signal }) => {
                    await new Promise((resolve) => {
                        if (signal.aborted) {
                            budgetSignalAborted = true;
                            resolve();
                            return;
                        }
                        signal.addEventListener("abort", () => {
                            budgetSignalAborted = true;
                            resolve();
                        }, { once: true });
                    });
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const budgetRes = await budgetHandler(budgetVisit.context);
            expect(budgetSignalAborted).toBe(true);
            assertFailureHasNoIds(budgetRes, [budgetVisit.runId, budgetVisit.wfSessionId, "worker-budget-01"]);
            expect(budgetRes.error.code).toBe("timed_out");
            expect(budgetRes.error.details).toEqual({ errorCode: "OPERATION_TIMEOUT" });

            // 3. Throwing clock is caught and sanitized with no ids
            const throwingClockHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-clock-01",
                now: () => { throw new Error(`clock exploded for ${drainVisit.runId}`); },
            });
            const clockRes = await throwingClockHandler(drainVisit.context);
            assertFailureHasNoIds(clockRes, [drainVisit.runId, drainVisit.wfSessionId, "worker-clock-01"]);
            expect(clockRes.error.details).toEqual({ errorCode: "OTHER" });
        } finally {
            await iso.cleanup();
        }
    });

    it("integrates with registerWorkflow runScript interception without scripts enabled", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_runtime");
        try {
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            const now = new Date();
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const visit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                enteredAt: now,
                deadlineAt: new Date(now.getTime() + 300_000),
            });
            // Persist real compiled IR (canonical JSON text) into workflow_revisions so registerWorkflow's irOf(run) loads it.
            await iso.pool.query(
                `UPDATE ${qId(iso.schema)}.workflow_revisions
                    SET ir = $2, ir_sha256 = $3
                  WHERE workflow_session_id = $1`,
                [visit.wfSessionId, canonicalJson(loaded.ir), loaded.irSha256],
            );
            await iso.pool.query(
                `UPDATE ${qId(iso.schema)}.workflow_runs
                    SET ir_sha256 = $2
                  WHERE run_id = $1`,
                [visit.runId, loaded.irSha256],
            );

            const handler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-rt-01",
                now: () => now,
                runProcessOnce: async () => ({
                    observed: 1,
                    stopped: 0,
                    claimed: 2,
                    completed: 2,
                    failed: 0,
                    deferred: 0,
                    poisoned: 0,
                }),
            });

            const activities = new Map();
            const fakeRuntime = {
                registerOrchestrationVersioned() {},
                registerActivity(name, fn) { activities.set(name, fn); },
            };
            registerWorkflow(fakeRuntime, {
                store: iso.catalog.workflowStore(),
                catalog: iso.catalog,
                enabled: () => false,
                systemWorkflowPassHandlers: {
                    [TOOLS_SANDBOX_CLEANUP_REF]: handler,
                },
            });

            const runScript = activities.get(WORKFLOW_ACTIVITIES.runScript);
            expect(typeof runScript).toBe("function");

            const actx = {
                isCancelled: () => false,
                traceInfo() {},
                traceWarn() {},
                traceError() {},
            };
            const activityRes = await runScript(actx, {
                runId: visit.runId,
                nodeExecutionId: visit.nodeExecutionId,
                controllerInstanceId: `session-${visit.wfSessionId}`,
            });
            expect(activityRes.kind).toBe("result");
            expect(activityRes.result.outcome).toBe("busy");
            expect(activityRes.result.resultKind).toBe("business");
            const output = JSON.parse(activityRes.result.valueText);
            expect(output.claimed).toBe(2);
            expect(output.completed).toBe(2);
            expect(output.observed).toBe(1);
            expect(output.workerHasProvider).toBe(true);
        } finally {
            await iso.cleanup();
        }
    });

    it("T06 D1, D2, D5: sanitizes thrown & error-object failures in runScript, records timed_out on post-deadline return, and aborts signal on mid-pass cancel", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_entry_t06d");
        try {
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            const seedLiveRunWithIr = async (enteredAt, deadlineAt) => {
                const visit = await seedVisit(iso.pool, iso.schema, {
                    lifetimeId: mgr.lifetimeId,
                    enteredAt,
                    deadlineAt,
                });
                await iso.pool.query(
                    `UPDATE ${qId(iso.schema)}.workflow_revisions
                        SET ir = $2, ir_sha256 = $3
                      WHERE workflow_session_id = $1`,
                    [visit.wfSessionId, canonicalJson(loaded.ir), loaded.irSha256],
                );
                await iso.pool.query(
                    `UPDATE ${qId(iso.schema)}.workflow_runs
                        SET ir_sha256 = $2
                      WHERE run_id = $1`,
                    [visit.runId, loaded.irSha256],
                );
                return visit;
            };

            const mountRunScript = (passHandler, livenessIntervalMs = 15) => {
                const activities = new Map();
                registerWorkflow(
                    {
                        registerOrchestrationVersioned() {},
                        registerActivity(name, fn) { activities.set(name, fn); },
                    },
                    {
                        store: iso.catalog.workflowStore(),
                        catalog: iso.catalog,
                        enabled: () => false,
                        livenessIntervalMs,
                        systemWorkflowPassHandlers: {
                            [TOOLS_SANDBOX_CLEANUP_REF]: passHandler,
                        },
                    },
                );
                return activities.get(WORKFLOW_ACTIVITIES.runScript);
            };

            // T06 D1a: thrown error with raw UUIDs/ids through runScript is sanitized with zero ids
            const now1 = new Date();
            const vThrow = await seedLiveRunWithIr(now1, new Date(now1.getTime() + 60_000));
            const secretId = `sbx-${randomUUID()}`;
            const runScriptThrow = mountRunScript(async () => {
                throw Object.assign(
                    new Error(`boom for ${vThrow.runId} and ${secretId} owned by alice@contoso.com`),
                    { code: "PROVIDER_UNAVAILABLE" },
                );
            });
            const throwRes = await runScriptThrow(
                { isCancelled: () => false, traceInfo() {}, traceWarn() {}, traceError() {} },
                { runId: vThrow.runId, nodeExecutionId: vThrow.nodeExecutionId, controllerInstanceId: `session-${vThrow.wfSessionId}` },
            );
            expect(throwRes.kind).toBe("result");
            expect(throwRes.result.outcome).toBe("execution_failed");
            expect(throwRes.result.resultKind).toBe("runtime_error");
            expect(UUID_RE.test(throwRes.result.valueText)).toBe(false);
            expect(throwRes.result.valueText).not.toContain(secretId);
            expect(throwRes.result.valueText).not.toContain("alice@contoso.com");
            expect(JSON.parse(throwRes.result.valueText).details).toEqual({ errorCode: "PROVIDER_UNAVAILABLE" });

            // T06 D1b: error object with unsanitized message/details through systemPassResult is sanitized
            const vErrObj = await seedLiveRunWithIr(now1, new Date(now1.getTime() + 60_000));
            const runScriptErrObj = mountRunScript(async () => ({
                error: {
                    code: "execution_failed",
                    message: `DIGEST_MISMATCH: raw failure on ${vErrObj.runId} (${secretId})`,
                    details: { leakedSessionId: vErrObj.wfSessionId },
                },
            }));
            const errObjRes = await runScriptErrObj(
                { isCancelled: () => false, traceInfo() {}, traceWarn() {}, traceError() {} },
                { runId: vErrObj.runId, nodeExecutionId: vErrObj.nodeExecutionId, controllerInstanceId: `session-${vErrObj.wfSessionId}` },
            );
            expect(errObjRes.kind).toBe("result");
            expect(errObjRes.result.outcome).toBe("execution_failed");
            expect(UUID_RE.test(errObjRes.result.valueText)).toBe(false);
            expect(errObjRes.result.valueText).not.toContain(secretId);
            expect(JSON.parse(errObjRes.result.valueText).details).toEqual({ errorCode: "DIGEST_MISMATCH" });

            // T06 D2a: handler returns a business outcome AFTER deadline passes -> runtime records timed_out, not business outcome
            const past = new Date(Date.now() - 5_000);
            const vLateRt = await seedLiveRunWithIr(past, new Date(Date.now() - 1_000));
            const runScriptLate = mountRunScript(async () => ({
                outcome: "busy",
                output: { claimed: 1 },
            }));
            const lateRtRes = await runScriptLate(
                { isCancelled: () => false, traceInfo() {}, traceWarn() {}, traceError() {} },
                { runId: vLateRt.runId, nodeExecutionId: vLateRt.nodeExecutionId, controllerInstanceId: `session-${vLateRt.wfSessionId}` },
            );
            expect(lateRtRes.kind).toBe("result");
            expect(lateRtRes.result.outcome).toBe("timed_out");
            expect(lateRtRes.result.resultKind).toBe("runtime_error");
            expect(UUID_RE.test(lateRtRes.result.valueText)).toBe(false);

            // T06 D2b: our pass handler itself checks deadline before returning an outcome (even if processOnce resolved)
            let fakeNow = new Date("2026-12-19T05:00:01.000Z");
            const vLateHandler = await seedLiveRunWithIr(
                new Date("2026-12-19T05:00:00.000Z"),
                new Date("2026-12-19T05:05:00.000Z"),
            );
            const lateSelfHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-late-self",
                now: () => fakeNow,
                runProcessOnce: async () => {
                    // Advance clock past the 300s deadline before returning
                    fakeNow = new Date("2026-12-19T05:05:01.000Z");
                    return { observed: 0, stopped: 0, claimed: 1, completed: 1, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const lateSelfRes = await lateSelfHandler(vLateHandler.context);
            assertFailureHasNoIds(lateSelfRes, [vLateHandler.runId, vLateHandler.wfSessionId, "worker-late-self"]);
            expect(lateSelfRes.error.code).toBe("timed_out");
            expect(lateSelfRes.error.details).toEqual({ errorCode: "OPERATION_TIMEOUT" });

            // T06 D5: cancel activity while the real pass handler is running -> signal aborts and runScript returns completed
            const now5 = new Date();
            const vCancel = await seedLiveRunWithIr(now5, new Date(now5.getTime() + 60_000));
            let cancelled = false;
            let handlerSawAbort = false;
            let markCancelEntered;
            const cancelEntered = new Promise((resolve) => { markCancelEntered = resolve; });
            const cancelHandler = createToolsSandboxCleanupPassHandler({
                catalog: iso.catalog,
                hasProvider: true,
                workerNodeId: "worker-cancel-rt",
                now: () => now5,
                logError() {},
                runProcessOnce: async ({ signal }) => {
                    await new Promise((resolve) => {
                        if (signal.aborted) {
                            handlerSawAbort = true;
                            markCancelEntered();
                            resolve();
                            return;
                        }
                        signal.addEventListener("abort", () => {
                            handlerSawAbort = true;
                            resolve();
                        }, { once: true });
                        markCancelEntered();
                    });
                    return { observed: 0, stopped: 0, claimed: 0, completed: 0, failed: 0, deferred: 0, poisoned: 0 };
                },
            });
            const runScriptCancel = mountRunScript(cancelHandler, 10);
            const cancelPromise = runScriptCancel(
                { isCancelled: () => cancelled, traceInfo() {}, traceWarn() {}, traceError() {} },
                { runId: vCancel.runId, nodeExecutionId: vCancel.nodeExecutionId, controllerInstanceId: `session-${vCancel.wfSessionId}` },
            );
            await cancelEntered;
            cancelled = true;
            const cancelRes = await cancelPromise;
            expect(handlerSawAbort).toBe(true);
            expect(cancelRes).toEqual({ kind: "completed" });
        } finally {
            await iso.cleanup();
        }
    });

    it("F3: older-pin retirement racing a pause does not raise the version floor and settles as idle", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_f3_retire_pause");
        try {
            const s = qId(iso.schema);
            const now = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: "1.0.0",
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const v1Visit = await seedVisit(iso.pool, iso.schema, {
                lifetimeId: mgr.lifetimeId,
                version: "1.0.0",
                yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                status: "running",
            });

            // Deterministic barrier: pause V2 pass AFTER entry checks saw status='running', right before raiseSystemWorkflowFloor.
            let markAtFloor;
            let releaseFloor;
            const atFloor = new Promise((r) => { markAtFloor = r; });
            const proceedFloor = new Promise((r) => { releaseFloor = r; });
            const gatedCatalog = Object.assign(Object.create(iso.catalog), {
                async raiseSystemWorkflowFloor(input, tx) {
                    markAtFloor();
                    await proceedFloor;
                    return iso.catalog.raiseSystemWorkflowFloor(input, tx);
                },
            });

            const v2Descriptor = {
                ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
                version: "2.0.0",
                sha256: "e".repeat(64),
            };
            const v2Handler = createToolsSandboxCleanupPassHandler({
                catalog: gatedCatalog,
                descriptor: v2Descriptor,
                hasProvider: true,
                workerNodeId: "worker-v2-race-pause",
                now: () => now,
            });

            const passPromise = v2Handler(v1Visit.context);
            await atFloor;

            // Commit an admin pause while V2 is about to raise the floor.
            await iso.pool.query(
                `UPDATE ${s}.workflow_runs
                    SET status = 'paused', paused_from = 'running', updated_at = now()
                  WHERE run_id = $1`,
                [v1Visit.runId],
            );

            releaseFloor();
            const res = await passPromise;
            expect(res.outcome).toBe("idle");
            expect(res.output).toMatchObject({
                observed: 0,
                stopped: 0,
                claimed: 0,
                completed: 0,
                failed: 0,
                deferred: 0,
            });

            const ctl = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
            expect(ctl.minVersion).toBe("1.0.0");
            expect(ctl.minVersionSha256).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256);
        } finally {
            await iso.cleanup();
        }
    });

    it("F3: older-pin retirement racing stop, run end, visit completion, or manager replacement does not raise the version floor", { timeout: TIMEOUT }, async () => {
        const iso = await createIsolatedCatalog("tsbx_f3_retire_races");
        try {
            const s = qId(iso.schema);
            const now = new Date("2026-12-19T05:00:05.000Z");
            const mgr = await seedManagerSession(iso.pool, iso.schema);
            await iso.catalog.createSystemWorkflowControl({
                ref: TOOLS_SANDBOX_CLEANUP_REF,
                minVersion: "1.0.0",
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            const v2Descriptor = {
                ...TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
                version: "2.0.0",
                sha256: "e".repeat(64),
            };

            const runRacedRetire = async (mutateBeforeFloor, lifetimeId = mgr.lifetimeId) => {
                const v1Visit = await seedVisit(iso.pool, iso.schema, {
                    lifetimeId,
                    version: "1.0.0",
                    yamlSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
                    status: "running",
                });
                let markAtFloor;
                let releaseFloor;
                const atFloor = new Promise((r) => { markAtFloor = r; });
                const proceedFloor = new Promise((r) => { releaseFloor = r; });
                const gatedCatalog = Object.assign(Object.create(iso.catalog), {
                    async raiseSystemWorkflowFloor(input, tx) {
                        markAtFloor();
                        await proceedFloor;
                        return iso.catalog.raiseSystemWorkflowFloor(input, tx);
                    },
                });
                const v2Handler = createToolsSandboxCleanupPassHandler({
                    catalog: gatedCatalog,
                    descriptor: v2Descriptor,
                    hasProvider: true,
                    workerNodeId: "worker-v2-races",
                    now: () => now,
                });
                const p = v2Handler(v1Visit.context);
                await atFloor;
                await mutateBeforeFloor(v1Visit);
                releaseFloor();
                const res = await p;
                const ctl = await iso.catalog.readSystemWorkflowControl(TOOLS_SANDBOX_CLEANUP_REF);
                return { res, ctl, v1Visit };
            };

            // 1. Race with stop -> floor stays 1.0.0, outcome is idle
            const stopRace = await runRacedRetire(async (v) => {
                await iso.pool.query(
                    `UPDATE ${s}.workflow_runs
                        SET stop_requested_at = $2, stop_deadline_at = $3,
                            stop_request = '{"operationId":"op-stop","reason":null,"actor":{"kind":"user"},"graceSeconds":60}'
                      WHERE run_id = $1`,
                    [v.runId, now, new Date(now.getTime() + 60_000)],
                );
            });
            expect(stopRace.res.outcome).toBe("idle");
            expect(stopRace.ctl.minVersion).toBe("1.0.0");

            // 2. Race with run end (cancel) -> floor stays 1.0.0, sanitized failure
            const endRace = await runRacedRetire(async (v) => {
                await iso.pool.query(
                    `UPDATE ${s}.workflow_runs
                        SET status = 'cancelled', finished_at = now(), updated_at = now()
                      WHERE run_id = $1`,
                    [v.runId],
                );
            });
            assertFailureHasNoIds(endRace.res, [endRace.v1Visit.runId, endRace.v1Visit.wfSessionId, "worker-v2-races"]);
            expect(endRace.res.error.details).toEqual({ errorCode: "SYSTEM_WORKFLOW_LOCKED" });
            expect(endRace.ctl.minVersion).toBe("1.0.0");

            // 3. Race with visit already completed -> floor stays 1.0.0, sanitized failure
            const visitRace = await runRacedRetire(async (v) => {
                await iso.pool.query(
                    `UPDATE ${s}.workflow_node_executions
                        SET state = 'completed', outcome = 'idle', result_kind = 'business',
                            output = '{}', winner = 'effect', completed_at = now()
                      WHERE node_execution_id = $1`,
                    [v.nodeExecutionId],
                );
            });
            assertFailureHasNoIds(visitRace.res, [visitRace.v1Visit.runId, visitRace.v1Visit.nodeExecutionId, "worker-v2-races"]);
            expect(visitRace.res.error.details).toEqual({ errorCode: "INVALID_INPUT" });
            expect(visitRace.ctl.minVersion).toBe("1.0.0");

            // 4. Race with manager replacement -> floor stays 1.0.0, sanitized STALE_MANAGER_LIFETIME
            const newLife = `mgr-life-replaced-${randomUUID()}`;
            const mgrRace = await runRacedRetire(async () => {
                await iso.pool.query(
                    `UPDATE ${s}.sessions SET lifetime_id = $2, updated_at = now() WHERE session_id = $1`,
                    [SANDBOX_MANAGER_SESSION_ID, newLife],
                );
            });
            assertFailureHasNoIds(mgrRace.res, [mgrRace.v1Visit.runId, newLife, mgr.lifetimeId, "worker-v2-races"]);
            expect(mgrRace.res.error.details).toEqual({ errorCode: "STALE_MANAGER_LIFETIME" });
            expect(mgrRace.ctl.minVersion).toBe("1.0.0");
        } finally {
            await iso.cleanup();
        }
    });
});
