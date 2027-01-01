/**
 * T25: Integration tests for durable state, guarded admission, deterministic races,
 * and singleton enforcement on the locked ToolsSandbox Cleanup system Workflow.
 *
 * Covers:
 *   1. Admin stop (and cancel) via PilotSwarmManagementClient ({ portalAdmin: true })
 *      holds across controller death and session_events purge; manager restart clears it.
 *   2. Raised version floor survives a manager restart; an older Worker's ensure defers.
 *   3. An old turn waiting through a manager restart is refused (STALE_MANAGER_LIFETIME).
 *   4. A stop or floor write that commits after ensure's initial read wins (both during
 *      controller probe via management client and under Lock #1 inside admission TX).
 *   5. Two Workers calling ensure concurrently at Lock #1 admit exactly one run; a direct
 *      second active live insert fails on the partial unique index workflow_runs_one_active_system.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-durable.test.js
 */
import "../helpers/prepared-stores.js";
import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { createTestEnv } from "../helpers/local-env.js";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import {
    PgSessionCatalog,
    raiseSystemWorkflowFloorInTx,
    writeSystemWorkflowHoldInTx,
} from "../../src/cms.ts";
import { systemAgentUUID } from "../../src/agent-loader.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import { WORKFLOW_CONTROLLER_NAME } from "../../src/workflow/runtime.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    loadSystemWorkflow,
} from "../../src/workflow/system-workflows.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
    ToolsSandboxCleanupSanitizedError,
    createToolsSandboxCleanupManagerTools,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const TIMEOUT = 120_000;
const SYSTEM_REF = TOOLS_SANDBOX_CLEANUP_REF;
const ADMIN = {
    provider: "dev",
    subject: "ada-admin",
    email: "ada@dev.local",
    displayName: "Ada Admin",
};
const SHA_V2 = "2".repeat(64);
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function qId(schema) {
    return `"${String(schema).replace(/"/g, '""')}"`;
}

function pgPoolConfig(connectionString, max = 12) {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") ?? "").toLowerCase();
    const relaxSsl = sslMode === "require" || sslMode === "prefer";
    if (relaxSsl) parsed.searchParams.delete("sslmode");
    return {
        connectionString: parsed.toString(),
        max,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function assertNoLeaks(payload, secrets = []) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    expect(text).not.toMatch(UUID_RE);
    for (const secret of secrets) {
        if (secret) expect(text).not.toContain(secret);
    }
}

async function setupDurableEnv(label) {
    const env = createTestEnv(label);
    await env.ready();
    const mgmt = new PilotSwarmManagementClient({
        store: env.store,
        cmsSchema: env.cmsSchema,
        duroxideSchema: env.duroxideSchema,
        factsSchema: env.factsSchema,
    });
    await mgmt.start();

    const dispatches = [];
    const controllerDispatches = [];
    const enqueuedEvents = [];
    const controllerStatuses = new Map();
    let getStatusImpl = async (instanceId) => {
        const entry = controllerStatuses.get(instanceId);
        if (entry instanceof Error) throw entry;
        if (typeof entry === "function") return entry(instanceId);
        if (entry !== undefined) return entry;
        return { status: "NotFound" };
    };

    const duroxideClient = {
        async startOrchestrationVersioned(id, name, input, version) {
            const entry = { id, name, input, version };
            dispatches.push(entry);
            if (name === WORKFLOW_CONTROLLER_NAME) {
                controllerDispatches.push(entry);
            }
            if (!controllerStatuses.has(id) || controllerStatuses.get(id)?.status === "NotFound") {
                controllerStatuses.set(id, { status: "Running" });
            }
        },
        async getStatus(instanceId) {
            return getStatusImpl(instanceId);
        },
        async enqueueEvent(instanceId, queue, payload) {
            enqueuedEvents.push({ instanceId, queue, payload });
        },
    };
    mgmt._duroxideClient = duroxideClient;

    const catalog = mgmt._catalog;
    const store = catalog.workflowStore();
    const pool = new pg.Pool(pgPoolConfig(env.store, 12));
    const schema = env.cmsSchema;
    const s = qId(schema);
    const rootSessionId = systemAgentUUID("pilotswarm");

    const workflowHost = {
        catalog,
        store,
        duroxideClient,
        scripts: false,
    };

    async function createManagerSession() {
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'pilotswarm', NULL, NULL, NULL, NULL)`,
            [rootSessionId],
        );
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, $2, TRUE, $3, NULL, NULL, NULL, NULL)`,
            [SANDBOX_MANAGER_SESSION_ID, rootSessionId, SANDBOX_MANAGER_AGENT_ID],
        );
        const { rows } = await pool.query(
            `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
            [SANDBOX_MANAGER_SESSION_ID],
        );
        return rows[0].lifetime_id;
    }

    async function rotateManagerLifetime() {
        const nextLifetime = randomUUID();
        await pool.query(
            `UPDATE ${s}.sessions SET lifetime_id = $2 WHERE session_id = $1`,
            [SANDBOX_MANAGER_SESSION_ID, nextLifetime],
        );
        return nextLifetime;
    }

    function makeManagerTools(overrides = {}) {
        const tools = createToolsSandboxCleanupManagerTools({
            catalog,
            workflowHost,
            ...overrides,
        });
        const ensureTool = tools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
        const statusTool = tools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
        expect(ensureTool).toBeDefined();
        expect(statusTool).toBeDefined();
        return { ensureTool, statusTool };
    }

    /**
     * Deterministically wait until PostgreSQL reports `expectedCount` backend(s)
     * waiting on locks held by `blockerPid` via `pg_blocking_pids(pid)`.
     * Fails fast if any tracked promise settles before reaching the lock.
     */
    async function waitForBlockedWaiters(blockerPid, expectedCount, trackedPromises = [], timeoutMs = 15_000) {
        let earlyOutcome = null;
        for (const p of trackedPromises) {
            p.then(
                (val) => { if (!earlyOutcome) earlyOutcome = { kind: "resolved", val }; },
                (err) => { if (!earlyOutcome) earlyOutcome = { kind: "rejected", err }; },
            );
        }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (earlyOutcome) {
                throw new Error(
                    `Tracked call settled before blocking on PG lock (pid=${blockerPid}): `
                    + (earlyOutcome.kind === "rejected"
                        ? String(earlyOutcome.err?.stack || earlyOutcome.err)
                        : JSON.stringify(earlyOutcome.val)),
                );
            }
            const { rows } = await pool.query(
                `WITH RECURSIVE blocked(pid) AS (
                    SELECT pid
                      FROM pg_stat_activity
                     WHERE pid <> pg_backend_pid()
                       AND $1 = ANY(pg_blocking_pids(pid))
                    UNION
                    SELECT a.pid
                      FROM pg_stat_activity a
                      JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
                 )
                 SELECT count(DISTINCT pid)::int AS cnt FROM blocked`,
                [blockerPid],
            );
            if (rows[0].cnt >= expectedCount) return;
            await new Promise((r) => setImmediate(r));
        }
        throw new Error(`Timed out waiting for ${expectedCount} backend(s) to block on pid ${blockerPid}`);
    }

    return {
        env,
        mgmt,
        pool,
        schema,
        s,
        catalog,
        store,
        duroxideClient,
        workflowHost,
        dispatches,
        controllerDispatches,
        enqueuedEvents,
        controllerStatuses,
        setGetStatus(fn) {
            getStatusImpl = fn;
        },
        createManagerSession,
        rotateManagerLifetime,
        makeManagerTools,
        waitForBlockedWaiters,
        async teardown() {
            try { await pool.end(); } catch {}
            try { await mgmt.stop(); } catch {}
            try { await env.cleanup(); } catch {}
        },
    };
}

describe("T25: ToolsSandbox Cleanup durable hold, floor, deterministic races, and singleton", () => {
    it("admin stop and cancel hold across controller death and event purge, and a manager restart clears the hold", { timeout: TIMEOUT }, async () => {
        const ctx = await setupDurableEnv("tsbx_t25_hold");
        try {
            const { ensureTool, statusTool } = ctx.makeManagerTools();
            const lifetime1 = await ctx.createManagerSession();

            // 1. Admit initial Cleanup run in lifetime1.
            const started1 = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            expect(started1.action).toBe("started");
            expect(started1.reason).toBeUndefined();
            expect(started1.hold).toBeUndefined();
            expect(started1.run?.state).toBe("admitted");
            expect(started1.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
            expect(ctx.dispatches).toHaveLength(1);

            const run1 = await ctx.store.readLatestMarkedRun(SYSTEM_REF);
            expect(run1).not.toBeNull();
            await ctx.pool.query(
                `UPDATE ${ctx.s}.workflow_runs SET status = 'running' WHERE run_id = $1`,
                [run1.runId],
            );

            // 2. Portal-attested admin stop via management client writes the durable hold atomically.
            const stopReceipt = await ctx.mgmt.updateWorkflow(
                run1.workflowSessionId,
                {
                    operation: "stop",
                    operation_id: `t25-stop-${run1.runId}`,
                    run_id: run1.runId,
                    grace_seconds: 30,
                },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(stopReceipt.operation).toBe("stop");

            const controlAfterStop = await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF);
            expect(controlAfterStop?.hold).not.toBeNull();
            expect(controlAfterStop.hold.kind).toBe("stop");
            expect(controlAfterStop.hold.runId).toBe(run1.runId);
            expect(controlAfterStop.hold.lifetimeId).toBe(lifetime1);
            expect(controlAfterStop.hold.at).toBeInstanceOf(Date);
            expect(Object.keys(controlAfterStop.hold).sort()).toEqual(["at", "kind", "lifetimeId", "runId"]);
            expect(JSON.stringify(controlAfterStop)).not.toContain(ADMIN.subject);
            expect(JSON.stringify(controlAfterStop)).not.toContain(ADMIN.displayName);

            // 3. Kill controller AND purge session_events completely for both workflow and manager sessions.
            ctx.controllerStatuses.set(run1.controllerInstanceId, {
                status: "Terminated",
                error: `controller died for ${run1.runId} actor ${ADMIN.email}`,
            });
            await ctx.pool.query(
                `DELETE FROM ${ctx.s}.session_events WHERE session_id IN ($1, $2)`,
                [run1.workflowSessionId, SANDBOX_MANAGER_SESSION_ID],
            );
            const { rows: remainingEvents } = await ctx.pool.query(
                `SELECT count(*)::int AS cnt FROM ${ctx.s}.session_events WHERE session_id IN ($1, $2)`,
                [run1.workflowSessionId, SANDBOX_MANAGER_SESSION_ID],
            );
            expect(remainingEvents[0].cnt).toBe(0);

            // Hold persists in system_workflow_control after event purge.
            const controlAfterPurge = await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF);
            expect(controlAfterPurge?.hold?.kind).toBe("stop");
            expect(controlAfterPurge?.hold?.runId).toBe(run1.runId);
            expect(controlAfterPurge?.hold?.lifetimeId).toBe(lifetime1);

            // 4. First ensure in lifetime1 recovers the dead controller, sees the hold, and admits NOTHING.
            const afterCrashEnsure = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            expect(afterCrashEnsure.action).toBe("recovered");
            expect(afterCrashEnsure.reason).toBe("held");
            expect(afterCrashEnsure.hold).toEqual({
                kind: "stop",
                at: controlAfterStop.hold.at.toISOString(),
            });
            expect(afterCrashEnsure.run?.state).toBe("ended");
            assertNoLeaks(afterCrashEnsure, [run1.runId, lifetime1, ADMIN.subject, ADMIN.email]);

            expect((await ctx.store.readRun(run1.runId))?.status).toBe("failed");
            expect(ctx.controllerDispatches).toHaveLength(1);

            // Subsequent ensure and status in lifetime1 remain held.
            const secondEnsure = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            expect(secondEnsure.action).toBe("none");
            expect(secondEnsure.reason).toBe("held");
            expect(secondEnsure.hold).toEqual({
                kind: "stop",
                at: controlAfterStop.hold.at.toISOString(),
            });

            const statusHeld = await statusTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            expect(statusHeld.reason).toBe("held");
            expect(statusHeld.hold).toEqual({
                kind: "stop",
                at: controlAfterStop.hold.at.toISOString(),
            });

            const { rows: runsBeforeRestart } = await ctx.pool.query(
                `SELECT run_id FROM ${ctx.s}.workflow_runs WHERE system_ref = $1`,
                [SYSTEM_REF],
            );
            expect(runsBeforeRestart).toHaveLength(1);

            // 5. Manager restart (new lifetime2) clears the hold and starts a fresh run.
            const lifetime2 = await ctx.rotateManagerLifetime();
            const restarted = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime2,
            });
            expect(restarted.action).toBe("started");
            expect(restarted.reason).toBeUndefined();
            expect(restarted.hold).toBeUndefined();
            expect(restarted.run?.state).toBe("admitted");
            expect(ctx.controllerDispatches).toHaveLength(2);

            const controlAfterRestart = await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF);
            expect(controlAfterRestart?.hold).toBeNull();

            const run2 = await ctx.store.readLatestMarkedRun(SYSTEM_REF);
            expect(run2).not.toBeNull();
            expect(run2.runId).not.toBe(run1.runId);
            expect(run2.systemManagerLifetimeId).toBe(lifetime2);

            // 6. Verify admin cancel via management client also holds across event purge and clears on restart.
            await ctx.pool.query(
                `UPDATE ${ctx.s}.workflow_runs SET status = 'running' WHERE run_id = $1`,
                [run2.runId],
            );
            const cancelReceipt = await ctx.mgmt.updateWorkflow(
                run2.workflowSessionId,
                {
                    operation: "cancel",
                    operation_id: `t25-cancel-${run2.runId}`,
                    run_id: run2.runId,
                },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(cancelReceipt.status).toBe("cancelled");

            await ctx.pool.query(
                `DELETE FROM ${ctx.s}.session_events WHERE session_id = $1`,
                [run2.workflowSessionId],
            );
            const cancelControl = await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF);
            expect(cancelControl?.hold?.kind).toBe("cancel");
            expect(cancelControl?.hold?.lifetimeId).toBe(lifetime2);

            const heldByCancel = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime2,
            });
            expect(heldByCancel.action).toBe("none");
            expect(heldByCancel.reason).toBe("held");
            expect(heldByCancel.hold?.kind).toBe("cancel");

            const lifetime3 = await ctx.rotateManagerLifetime();
            const restartedAfterCancel = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime3,
            });
            expect(restartedAfterCancel.action).toBe("started");
            expect(restartedAfterCancel.hold).toBeUndefined();
            expect((await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold).toBeNull();
        } finally {
            await ctx.teardown();
        }
    });

    it("a raised floor survives a manager restart and an older Worker's ensure then defers", { timeout: TIMEOUT }, async () => {
        const ctx = await setupDurableEnv("tsbx_t25_floor");
        try {
            const { ensureTool, statusTool } = ctx.makeManagerTools();
            const lifetime1 = await ctx.createManagerSession();

            // 1. Admit initial 1.0.0 run (seeds floor at 1.0.0).
            const started = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            expect(started.action).toBe("started");
            expect(started.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);

            const run1 = await ctx.store.readLatestMarkedRun(SYSTEM_REF);
            expect(run1).not.toBeNull();

            // 2. A newer Worker raises the version floor to 2.0.0 via the T03 CMS API.
            const raised = await ctx.catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: "2.0.0",
                sha256: SHA_V2,
            });
            expect(raised.outcome).toBe("raised");
            expect(raised.raised).toBe(true);
            expect(raised.row.minVersion).toBe("2.0.0");
            expect(raised.row.minVersionSha256).toBe(SHA_V2);

            // 3. Retire run1 and restart the Sandbox Manager (new lifetime2).
            await ctx.pool.query(
                `UPDATE ${ctx.s}.workflow_runs SET status = 'completed', finished_at = now() WHERE run_id = $1`,
                [run1.runId],
            );
            const lifetime2 = await ctx.rotateManagerLifetime();

            // 4. Floor survives manager restart and cannot be lowered.
            const controlAfterRestart = await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF);
            expect(controlAfterRestart?.minVersion).toBe("2.0.0");
            expect(controlAfterRestart?.minVersionSha256).toBe(SHA_V2);

            const lowerAttempt = await ctx.catalog.raiseSystemWorkflowFloor({
                ref: SYSTEM_REF,
                version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                sha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });
            expect(lowerAttempt.outcome).toBe("below_floor");
            expect(lowerAttempt.raised).toBe(false);
            expect(lowerAttempt.row.minVersion).toBe("2.0.0");

            // 5. Older Worker (shipping 1.0.0) calling ensure in lifetime2 defers without creating a session or run.
            const deferred = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime2,
            });
            expect(deferred.action).toBe("none");
            expect(deferred.reason).toBe("deferred");
            expect(deferred.floor).toBe("2.0.0");
            expect(deferred.run?.state).toBe("ended");
            expect(ctx.dispatches).toHaveLength(1);

            const statusAfterRestart = await statusTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime2,
            });
            expect(statusAfterRestart.reason).toBe("deferred");
            expect(statusAfterRestart.floor).toBe("2.0.0");

            const { rows: runs } = await ctx.pool.query(
                `SELECT run_id FROM ${ctx.s}.workflow_runs WHERE system_ref = $1`,
                [SYSTEM_REF],
            );
            expect(runs).toHaveLength(1);
            const { rows: wfSessions } = await ctx.pool.query(
                `SELECT session_id FROM ${ctx.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessions).toHaveLength(1);
        } finally {
            await ctx.teardown();
        }
    });

    it("an old turn that waits through a manager restart is refused with STALE_MANAGER_LIFETIME", { timeout: TIMEOUT }, async () => {
        const ctx = await setupDurableEnv("tsbx_t25_stale_turn");
        const blocker = await ctx.pool.connect();
        try {
            const { ensureTool } = ctx.makeManagerTools();
            const lifetime1 = await ctx.createManagerSession();

            // Seed control row so Lock #1 blocks deterministically at system_workflow_control FOR UPDATE.
            await ctx.catalog.createSystemWorkflowControl({
                ref: SYSTEM_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // Hold Lock #1 on a second PG connection.
            await blocker.query("BEGIN");
            const { rows: [{ pid: blockerPid }] } = await blocker.query("SELECT pg_backend_pid() AS pid");
            await blocker.query(
                `SELECT ref FROM ${ctx.s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                [SYSTEM_REF],
            );

            // Start old turn: its initial unlocked reads see lifetime1, then its admission TX blocks on Lock #1.
            const oldTurnPromise = ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            await ctx.waitForBlockedWaiters(blockerPid, 1, [oldTurnPromise]);

            // While old turn is waiting on Lock #1, rotate manager lifetime (Lock #2, preserving lock order) and commit.
            const lifetime2 = randomUUID();
            await blocker.query(
                `UPDATE ${ctx.s}.sessions SET lifetime_id = $2 WHERE session_id = $1`,
                [SANDBOX_MANAGER_SESSION_ID, lifetime2],
            );
            await blocker.query("COMMIT");

            // Old turn unblocks, reads lifetime2 !== lifetime1 under Lock #2, rolls back, and is refused.
            let caught = null;
            try {
                await oldTurnPromise;
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(ToolsSandboxCleanupSanitizedError);
            expect(caught.code).toBe("STALE_MANAGER_LIFETIME");
            expect(caught.message.startsWith("STALE_MANAGER_LIFETIME: ")).toBe(true);
            assertNoLeaks(caught.message, [lifetime1, lifetime2, SANDBOX_MANAGER_SESSION_ID]);

            // Nothing was admitted or dispatched by the stale turn.
            expect(ctx.dispatches).toHaveLength(0);
            const { rows: wfSessions } = await ctx.pool.query(
                `SELECT session_id FROM ${ctx.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessions).toHaveLength(0);
            const { rows: runs } = await ctx.pool.query(
                `SELECT run_id FROM ${ctx.s}.workflow_runs WHERE system_ref = $1`,
                [SYSTEM_REF],
            );
            expect(runs).toHaveLength(0);

            // A fresh turn carrying lifetime2 admits cleanly.
            const freshTurn = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime2,
            });
            expect(freshTurn.action).toBe("started");
            expect(freshTurn.run?.state).toBe("admitted");
            expect(ctx.dispatches).toHaveLength(1);
        } catch (err) {
            try { await blocker.query("ROLLBACK"); } catch {}
            throw err;
        } finally {
            blocker.release();
            await ctx.teardown();
        }
    });

    it("an admin stop committing after ensure's read wins (both during controller probe and inside admission TX)", { timeout: TIMEOUT }, async () => {
        const ctx = await setupDurableEnv("tsbx_t25_stop_race");
        const blocker = await ctx.pool.connect();
        try {
            const { ensureTool } = ctx.makeManagerTools();
            const lifetime1 = await ctx.createManagerSession();

            // Part A: real management-client admin stop commits while ensure is probing a dead controller.
            const started = await ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            expect(started.action).toBe("started");
            const run1 = await ctx.store.readLatestMarkedRun(SYSTEM_REF);
            expect(run1).not.toBeNull();
            await ctx.pool.query(
                `UPDATE ${ctx.s}.workflow_runs SET status = 'running' WHERE run_id = $1`,
                [run1.runId],
            );

            const probeEntered = createDeferred();
            const releaseProbe = createDeferred();
            ctx.setGetStatus(async (instanceId) => {
                if (instanceId === run1.controllerInstanceId) {
                    probeEntered.resolve();
                    return releaseProbe.promise;
                }
                return { status: "NotFound" };
            });

            // Start ensure: it reads controlRow (hold === null) and run1 (running), then parks in getStatus.
            const ensureProbePromise = ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            await probeEntered.promise;

            // Admin stop commits AFTER ensure's initial read.
            const stopReceipt = await ctx.mgmt.updateWorkflow(
                run1.workflowSessionId,
                {
                    operation: "stop",
                    operation_id: `t25-race-stop-${run1.runId}`,
                    run_id: run1.runId,
                    grace_seconds: 30,
                },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            expect(stopReceipt.operation).toBe("stop");

            // Release probe with dead controller status -> ensure recovers run1, sees the committed hold, admits nothing.
            releaseProbe.resolve({ status: "Terminated" });
            const afterProbeRace = await ensureProbePromise;
            expect(afterProbeRace.action).toBe("recovered");
            expect(afterProbeRace.reason).toBe("held");
            expect(afterProbeRace.hold?.kind).toBe("stop");
            expect(afterProbeRace.run?.state).toBe("ended");
            expect(ctx.controllerDispatches).toHaveLength(1);

            // Part B: hold commits on a second connection AFTER ensure passes pre-checks and blocks on Lock #1.
            const lifetime2 = await ctx.rotateManagerLifetime();
            ctx.setGetStatus(async () => ({ status: "Running" }));

            await blocker.query("BEGIN");
            const { rows: [{ pid: blockerPid }] } = await blocker.query("SELECT pg_backend_pid() AS pid");
            await blocker.query(
                `SELECT ref FROM ${ctx.s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                [SYSTEM_REF],
            );

            // Ensure sees no hold for lifetime2, passes pre-checks, and blocks on Lock #1 inside admission TX.
            const ensureTxPromise = ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime2,
            });
            await ctx.waitForBlockedWaiters(blockerPid, 1, [ensureTxPromise]);

            const holdAt = new Date("2026-12-19T07:00:00.000Z");
            await writeSystemWorkflowHoldInTx(blocker, ctx.schema, {
                ref: SYSTEM_REF,
                kind: "stop",
                runId: run1.runId,
                lifetimeId: lifetime2,
                at: holdAt,
            });
            await blocker.query("COMMIT");

            // Admission TX wakes up, reads the committed hold under Lock #1, rolls back, and returns held.
            const afterTxRace = await ensureTxPromise;
            expect(afterTxRace.action).toBe("none");
            expect(afterTxRace.reason).toBe("held");
            expect(afterTxRace.hold).toEqual({ kind: "stop", at: holdAt.toISOString() });
            expect(ctx.controllerDispatches).toHaveLength(1);

            const { rows: runsAfter } = await ctx.pool.query(
                `SELECT run_id FROM ${ctx.s}.workflow_runs WHERE system_ref = $1`,
                [SYSTEM_REF],
            );
            expect(runsAfter).toHaveLength(1);
            const { rows: wfSessionsAfter } = await ctx.pool.query(
                `SELECT session_id FROM ${ctx.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessionsAfter).toHaveLength(1);
        } catch (err) {
            try { await blocker.query("ROLLBACK"); } catch {}
            throw err;
        } finally {
            blocker.release();
            await ctx.teardown();
        }
    });

    it("a floor write committing after ensure's read wins inside the admission transaction", { timeout: TIMEOUT }, async () => {
        const ctx = await setupDurableEnv("tsbx_t25_floor_race");
        const blocker = await ctx.pool.connect();
        try {
            const { ensureTool } = ctx.makeManagerTools();
            const lifetime1 = await ctx.createManagerSession();

            await ctx.catalog.createSystemWorkflowControl({
                ref: SYSTEM_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // Hold Lock #1 on a second PG connection while ensure performs its initial unlocked read (seeing floor 1.0.0).
            await blocker.query("BEGIN");
            const { rows: [{ pid: blockerPid }] } = await blocker.query("SELECT pg_backend_pid() AS pid");
            await blocker.query(
                `SELECT ref FROM ${ctx.s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                [SYSTEM_REF],
            );

            const ensurePromise = ensureTool.handler({}, {
                durableSessionId: SANDBOX_MANAGER_SESSION_ID,
                lifetimeId: lifetime1,
            });
            await ctx.waitForBlockedWaiters(blockerPid, 1, [ensurePromise]);

            // Raise the floor to 2.0.0 under Lock #1 and commit.
            const floorRes = await raiseSystemWorkflowFloorInTx(blocker, ctx.schema, {
                ref: SYSTEM_REF,
                version: "2.0.0",
                sha256: SHA_V2,
            });
            expect(floorRes.outcome).toBe("raised");
            await blocker.query("COMMIT");

            // Ensure wakes up inside admission TX, re-checks floor under Lock #1, rolls back, and defers.
            const res = await ensurePromise;
            expect(res.action).toBe("none");
            expect(res.reason).toBe("deferred");
            expect(res.floor).toBe("2.0.0");
            expect(res.run).toBeUndefined();
            expect(ctx.dispatches).toHaveLength(0);

            const { rows: wfSessions } = await ctx.pool.query(
                `SELECT session_id FROM ${ctx.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessions).toHaveLength(0);
            const { rows: runs } = await ctx.pool.query(
                `SELECT run_id FROM ${ctx.s}.workflow_runs WHERE system_ref = $1`,
                [SYSTEM_REF],
            );
            expect(runs).toHaveLength(0);

            const control = await ctx.catalog.readSystemWorkflowControl(SYSTEM_REF);
            expect(control?.minVersion).toBe("2.0.0");
            expect(control?.minVersionSha256).toBe(SHA_V2);
        } catch (err) {
            try { await blocker.query("ROLLBACK"); } catch {}
            throw err;
        } finally {
            blocker.release();
            await ctx.teardown();
        }
    });

    it("two Workers calling ensure concurrently at Lock #1 admit one run, and a direct second insert fails on workflow_runs_one_active_system", { timeout: TIMEOUT }, async () => {
        const ctx = await setupDurableEnv("tsbx_t25_singleton");
        const pool2 = new pg.Pool(pgPoolConfig(ctx.env.store, 6));
        let catalog2 = null;
        const blocker = await ctx.pool.connect();
        try {
            const lifetime1 = await ctx.createManagerSession();
            await ctx.catalog.createSystemWorkflowControl({
                ref: SYSTEM_REF,
                minVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                minVersionSha256: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256,
            });

            // Worker 1 uses ctx.catalog/ctx.store; Worker 2 uses its own independent PgSessionCatalog + WorkflowStore pool.
            const worker1 = ctx.makeManagerTools();
            catalog2 = await PgSessionCatalog.create(ctx.env.store, ctx.schema);
            const store2 = new WorkflowStore(pool2, ctx.schema);
            const worker2Tools = createToolsSandboxCleanupManagerTools({
                catalog: catalog2,
                workflowHost: {
                    catalog: catalog2,
                    store: store2,
                    duroxideClient: ctx.duroxideClient,
                    scripts: false,
                },
            });
            const worker2Ensure = worker2Tools.find((t) => t.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
            expect(worker2Ensure).toBeDefined();

            // Hold Lock #1 on a third connection so BOTH Workers complete Step 2 (no active run) and queue on Lock #1 together.
            await blocker.query("BEGIN");
            const { rows: [{ pid: blockerPid }] } = await blocker.query("SELECT pg_backend_pid() AS pid");
            await blocker.query(
                `SELECT ref FROM ${ctx.s}.system_workflow_control WHERE ref = $1 FOR UPDATE`,
                [SYSTEM_REF],
            );

            const caller = { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: lifetime1 };
            const p1 = worker1.ensureTool.handler({}, caller);
            const p2 = worker2Ensure.handler({}, caller);

            // Deterministically confirm BOTH Workers are simultaneously blocked on Lock #1.
            await ctx.waitForBlockedWaiters(blockerPid, 2, [p1, p2]);
            await blocker.query("COMMIT");

            const [r1, r2] = await Promise.all([p1, p2]);
            const actions = [r1.action, r2.action].sort();
            expect(actions).toEqual(["none", "started"]);
            const startedRes = r1.action === "started" ? r1 : r2;
            const otherRes = r1.action === "none" ? r1 : r2;
            expect(startedRes.reason).toBeUndefined();
            expect(startedRes.run?.state).toBe("admitted");
            expect(otherRes.reason).toBe("active");
            expect(otherRes.run?.state).toBe("admitted");

            // Exactly one marked Workflow session, one live run, and one controller instance id exist.
            const { rows: wfSessions } = await ctx.pool.query(
                `SELECT session_id FROM ${ctx.s}.sessions WHERE parent_session_id = $1 AND session_kind = 'workflow'`,
                [SANDBOX_MANAGER_SESSION_ID],
            );
            expect(wfSessions).toHaveLength(1);
            const { rows: activeRuns } = await ctx.pool.query(
                `SELECT run_id, workflow_session_id, controller_instance_id, status
                   FROM ${ctx.s}.workflow_runs
                  WHERE system_ref = $1 AND mode = 'live'`,
                [SYSTEM_REF],
            );
            expect(activeRuns).toHaveLength(1);
            expect(activeRuns[0].status).toBe("admitted");
            const uniqueControllers = new Set(ctx.controllerDispatches.map((d) => d.id));
            expect(uniqueControllers.size).toBe(1);
            expect(uniqueControllers.has(activeRuns[0].controller_instance_id)).toBe(true);

            // Direct second insert bypassing all application locks fails on partial unique index workflow_runs_one_active_system.
            const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
            const rogueWfSessionId = randomUUID();
            await ctx.pool.query(
                `SELECT ${ctx.s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
                [rogueWfSessionId, SANDBOX_MANAGER_SESSION_ID, SYSTEM_REF],
            );
            await ctx.pool.query(
                `INSERT INTO ${ctx.s}.workflow_definitions
                    (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
                     published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
                 VALUES ($1, $2, 'pilotswarm.dev/v1', $3, 'published', 1, 1, $4, $5, now(), TRUE)`,
                [rogueWfSessionId, SANDBOX_MANAGER_SESSION_ID, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version, loaded.yamlSha256, loaded.irSha256],
            );
            await ctx.pool.query(
                `INSERT INTO ${ctx.s}.workflow_revisions
                    (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
                 VALUES ($1, 1, $2, $3, TRUE, '[]', 'tools-sandbox-cleanup', $4, $5, $6, '{"kind":"system","name":"rogue"}')`,
                [rogueWfSessionId, loaded.yaml, loaded.yamlSha256, TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version, canonicalJson(loaded.ir), loaded.irSha256],
            );

            async function attemptDirectActiveInsert(status) {
                const rogueRunId = randomUUID();
                let pgErr = null;
                try {
                    await ctx.pool.query(
                        `INSERT INTO ${ctx.s}.workflow_runs
                            (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                             controller_instance_id, status, paused_from, start_operation_id, kv, kv_revision,
                             system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
                         VALUES ($1, $2, 'live', 1, $3, $4, '{}', $5, $6, $7, $8, '{}', 1, $9, $10, $3, $11)`,
                        [
                            rogueRunId,
                            rogueWfSessionId,
                            loaded.yamlSha256,
                            loaded.irSha256,
                            `wf-${rogueWfSessionId}-run-${rogueRunId}`,
                            status,
                            status === "paused" ? "running" : null,
                            `op-rogue-${rogueRunId}`,
                            SYSTEM_REF,
                            TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                            lifetime1,
                        ],
                    );
                } catch (err) {
                    pgErr = err;
                }
                expect(pgErr).not.toBeNull();
                expect(pgErr.code).toBe("23505");
                expect(pgErr.constraint).toBe("workflow_runs_one_active_system");
            }

            // Fails while run1 is admitted, running, and paused.
            await attemptDirectActiveInsert("admitted");

            await ctx.pool.query(
                `UPDATE ${ctx.s}.workflow_runs SET status = 'running' WHERE run_id = $1`,
                [activeRuns[0].run_id],
            );
            await attemptDirectActiveInsert("running");

            await ctx.mgmt.updateWorkflow(
                activeRuns[0].workflow_session_id,
                {
                    operation: "pause",
                    operation_id: `t25-pause-${activeRuns[0].run_id}`,
                    run_id: activeRuns[0].run_id,
                    reason: "maintenance",
                },
                { principal: ADMIN },
                { portalAdmin: true },
            );
            await attemptDirectActiveInsert("paused");

            // Only the original run exists in workflow_runs.
            const { rows: finalRuns } = await ctx.pool.query(
                `SELECT run_id, status FROM ${ctx.s}.workflow_runs WHERE system_ref = $1 AND mode = 'live'`,
                [SYSTEM_REF],
            );
            expect(finalRuns).toHaveLength(1);
            expect(finalRuns[0].run_id).toBe(activeRuns[0].run_id);
            expect(finalRuns[0].status).toBe("paused");
        } catch (err) {
            try { await blocker.query("ROLLBACK"); } catch {}
            throw err;
        } finally {
            blocker.release();
            try { await catalog2?.close(); } catch {}
            try { await pool2.end(); } catch {}
            await ctx.teardown();
        }
    });
});
