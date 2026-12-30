/**
 * Final-review finding F4 (privacy): marked-run recovery error projection and events.
 *
 * Verifies:
 * - Recovered marked run failed-run read (`readWorkflowView` / `read_workflow`, workflow/tools.ts:1390-1394)
 *   holds no session/run/lifetime/worker ids or actor names and uses fixed allowlisted recovery code (`CONTROLLER_LOST`).
 * - Stored `workflow_runs.terminal_error`, `sessions.last_error`, and `session_events` (`workflow.failed` and
 *   `workflow.recovered`) for marked-run recovery hold no session/run/lifetime/worker ids or actor names.
 * - Unmarked-run recovery terminal error and events remain unchanged byte for byte.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-privacy-f4.test.js
 */
import { installDefaultIdentity } from "../helpers/prepared-stores.js";
import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog, TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES } from "../../src/cms.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import { recoverWorkflowRun } from "../../src/workflow/service.ts";
import { WORKFLOW_CONTROLLER_VERSION } from "../../src/workflow/controller-version.ts";
import { readWorkflowView } from "../../src/workflow/tools.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_REF,
} from "../../src/workflow/system-workflows.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    ToolsSandboxCleanupSanitizedError,
    ensureToolsSandboxCleanup,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const getEnv = useSuiteEnv(import.meta.url);
const CMS_LOCK_SEED = 0x63_6d_73;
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
        max: 8,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

function assertNoLeaks(payload, secrets = []) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    expect(text).not.toMatch(UUID_RE);
    for (const secret of secrets) {
        if (secret) expect(text).not.toContain(secret);
    }
}

async function setupEnv(prefix = "tsbx_f4") {
    const connStr = getEnv().store;
    const pool = new pg.Pool(pgPoolConfig(connStr));
    const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const s = qId(schema);
    await pool.query(`CREATE SCHEMA ${s}`);
    await runMigrations(pool, schema, CMS_MIGRATIONS(schema), CMS_LOCK_SEED);
    await installDefaultIdentity(pool, schema);
    const catalog = await PgSessionCatalog.create(connStr, schema);
    const store = new WorkflowStore(pool, schema);

    const dispatches = [];
    const controllerStatuses = new Map();
    let startOrchImpl = async (id, name, input, version) => {
        dispatches.push({ id, name, input, version });
        if (!controllerStatuses.has(id) || controllerStatuses.get(id)?.status === "NotFound") {
            controllerStatuses.set(id, { status: "Running" });
        }
    };

    const duroxideClient = {
        async startOrchestrationVersioned(id, name, input, version) {
            return startOrchImpl(id, name, input, version);
        },
        async getStatus(instanceId) {
            const entry = controllerStatuses.get(instanceId);
            if (entry instanceof Error) throw entry;
            if (typeof entry === "function") return entry(instanceId);
            if (entry !== undefined) return entry;
            return { status: "NotFound" };
        },
        async enqueueEvent() {},
    };

    const workflowHost = {
        catalog,
        store,
        duroxideClient,
        scripts: false,
    };

    async function createManagerSession(sessionId = SANDBOX_MANAGER_SESSION_ID) {
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, $2, NULL, NULL, NULL, NULL)`,
            [sessionId, SANDBOX_MANAGER_AGENT_ID],
        );
        const { rows } = await pool.query(`SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`, [sessionId]);
        return rows[0].lifetime_id;
    }

    return {
        pool,
        schema,
        s,
        catalog,
        store,
        duroxideClient,
        workflowHost,
        dispatches,
        controllerStatuses,
        setStartOrchestration(fn) {
            startOrchImpl = fn;
        },
        createManagerSession,
        async teardown() {
            try { await catalog.close(); } catch {}
            try { await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } finally { await pool.end(); }
        },
    };
}

describe("F4: marked-run recovery privacy", () => {
    it("strips requester/run/session ids and actor names from failed-run read_workflow, terminal_error, last_error, and session_events", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_f4_failed");
        try {
            const lifetimeId = await env.createManagerSession();

            const started = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(started.action).toBe("started");

            const run1 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run1).not.toBeNull();
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run1.runId]);

            const secretWorkerId = `worker-secret-${randomUUID()}`;
            const secretActor = "Alice Example <alice@contoso.com>";
            env.controllerStatuses.set(run1.controllerInstanceId, {
                status: "Terminated",
                error: `terminated on ${secretWorkerId} actor ${secretActor}`,
            });

            const recovered = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(recovered.action).toBe("recovered");

            const forbidden = [
                SANDBOX_MANAGER_SESSION_ID,
                run1.workflowSessionId,
                run1.runId,
                lifetimeId,
                secretWorkerId,
                "Alice Example",
                "alice@contoso.com",
            ];

            // 1. Regular failed-run reader (workflow/tools.ts:1390-1394 / read_workflow).
            const view = await readWorkflowView(env.store, run1.workflowSessionId, { runId: run1.runId });
            expect(view.run).not.toBeNull();
            expect(view.run.status).toBe("failed");
            expect(typeof view.run.error).toBe("string");
            assertNoLeaks(view.run.error, forbidden);
            assertNoLeaks(view.run.errorWords, forbidden);

            const parsedError = JSON.parse(view.run.error);
            expect(TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES).toContain(parsedError.code);
            expect(parsedError.code).toBe("CONTROLLER_LOST");
            expect(parsedError.details).toEqual({
                controllerStatus: "Terminated",
                controllerErrorCode: "OTHER",
            });
            expect(Object.hasOwn(parsedError.details, "requestedBy")).toBe(false);

            // 2. Stored workflow_runs.terminal_error and sessions.last_error.
            const run1After = await env.store.readRun(run1.runId);
            expect(run1After?.status).toBe("failed");
            expect(run1After?.terminalError).toEqual(parsedError);
            assertNoLeaks(run1After?.terminalError, forbidden);

            const { rows: [sessRow] } = await env.pool.query(
                `SELECT state, last_error FROM ${env.s}.sessions WHERE session_id = $1`,
                [run1.workflowSessionId],
            );
            expect(sessRow.state).toBe("failed");
            expect(typeof sessRow.last_error).toBe("string");
            assertNoLeaks(sessRow.last_error, forbidden);

            // 3. Stored session_events for the recovery failure.
            const { rows: eventRows } = await env.pool.query(
                `SELECT event_type, data
                   FROM ${env.s}.session_events
                  WHERE session_id = $1
                    AND event_type IN ('workflow.failed', 'workflow.recovered')
                  ORDER BY seq ASC`,
                [run1.workflowSessionId],
            );
            const failedEvents = eventRows.filter((row) => row.event_type === "workflow.failed");
            expect(failedEvents).toHaveLength(1);
            expect(failedEvents[0].data).toEqual({
                code: "CONTROLLER_LOST",
                controllerStatus: "Terminated",
                controllerErrorCode: "OTHER",
                error: parsedError.message,
            });
            expect(Object.hasOwn(failedEvents[0].data, "requestedBy")).toBe(false);
            expect(Object.hasOwn(failedEvents[0].data, "runId")).toBe(false);
            for (const row of eventRows) {
                assertNoLeaks(row.data, forbidden);
            }

            // 4. Also verify NotFound controller status on a begun marked run.
            const run2 = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(run2).not.toBeNull();
            expect(run2.runId).not.toBe(run1.runId);
            await env.pool.query(`UPDATE ${env.s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [run2.runId]);
            env.controllerStatuses.set(run2.controllerInstanceId, { status: "NotFound" });

            const recovered2 = await ensureToolsSandboxCleanup(
                { catalog: env.catalog, workflowHost: env.workflowHost },
                { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
            );
            expect(recovered2.action).toBe("recovered");

            const forbidden2 = [SANDBOX_MANAGER_SESSION_ID, run2.workflowSessionId, run2.runId, lifetimeId];
            const view2 = await readWorkflowView(env.store, run2.workflowSessionId, { runId: run2.runId });
            assertNoLeaks(view2.run.error, forbidden2);
            assertNoLeaks(view2.run.errorWords, forbidden2);
            expect(JSON.parse(view2.run.error)).toEqual({
                code: "CONTROLLER_LOST",
                message: parsedError.message,
                details: {
                    controllerStatus: "NotFound",
                    controllerErrorCode: null,
                },
            });
            const { rows: events2 } = await env.pool.query(
                `SELECT data FROM ${env.s}.session_events WHERE session_id = $1 AND event_type = 'workflow.failed'`,
                [run2.workflowSessionId],
            );
            expect(events2).toHaveLength(1);
            assertNoLeaks(events2[0].data, forbidden2);
            expect(events2[0].data).toEqual({
                code: "CONTROLLER_LOST",
                controllerStatus: "NotFound",
                controllerErrorCode: null,
                error: parsedError.message,
            });
        } finally {
            await env.teardown();
        }
    });

    it("strips requester, run, and operation ids from workflow.recovered event on marked lost-dispatch recovery", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_f4_dispatch");
        try {
            const lifetimeId = await env.createManagerSession();

            let failFirstDispatch = true;
            env.setStartOrchestration(async (id, name, input, version) => {
                if (failFirstDispatch) {
                    failFirstDispatch = false;
                    throw new Error(`lost dispatch for ${id}`);
                }
                env.dispatches.push({ id, name, input, version });
                env.controllerStatuses.set(id, { status: "Running" });
            });

            await expect(
                ensureToolsSandboxCleanup(
                    { catalog: env.catalog, workflowHost: env.workflowHost },
                    { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId },
                ),
            ).rejects.toBeInstanceOf(ToolsSandboxCleanupSanitizedError);

            const admitted = await env.store.readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF);
            expect(admitted).not.toBeNull();
            expect(admitted.status).toBe("admitted");

            const recovered = await recoverWorkflowRun(env.workflowHost, admitted.runId, {
                requestedBy: SANDBOX_MANAGER_SESSION_ID,
                operationId: `ensure:${admitted.runId}:${lifetimeId}`,
                policyActor: {
                    kind: "manager_ensure",
                    marker: TOOLS_SANDBOX_CLEANUP_REF,
                    sessionId: SANDBOX_MANAGER_SESSION_ID,
                },
                preservePaused: true,
            });
            expect(recovered.receipt.action).toBe("dispatched");

            const { rows: recoveredEvents } = await env.pool.query(
                `SELECT data FROM ${env.s}.session_events WHERE session_id = $1 AND event_type = 'workflow.recovered'`,
                [admitted.workflowSessionId],
            );
            expect(recoveredEvents).toHaveLength(1);
            expect(recoveredEvents[0].data).toEqual({
                action: "dispatched",
                code: "CONTROLLER_LOST",
            });
            assertNoLeaks(recoveredEvents[0].data, [
                SANDBOX_MANAGER_SESSION_ID,
                admitted.workflowSessionId,
                admitted.runId,
                lifetimeId,
            ]);
        } finally {
            await env.teardown();
        }
    });

    it("keeps unmarked-run recovery terminal error and workflow events unchanged byte for byte", { timeout: TIMEOUT }, async () => {
        const env = await setupEnv("tsbx_f4_unmarked");
        try {
            const parentId = randomUUID();
            await env.pool.query(
                `SELECT ${env.s}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
                [parentId],
            );

            // Case 1: unmarked running run with Failed controller.
            const wfFailId = randomUUID();
            const runFailId = randomUUID();
            const ctrlFailId = `ctrl-${runFailId}`;
            await env.pool.query(
                `SELECT ${env.s}.cms_create_workflow_session($1, $2, '{}'::jsonb)`,
                [wfFailId, parentId],
            );
            await env.pool.query(
                `INSERT INTO ${env.s}.workflow_definitions
                    (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
                     published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
                 VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, 'yamlsha', 'irsha', now(), FALSE)`,
                [wfFailId, parentId],
            );
            await env.pool.query(
                `INSERT INTO ${env.s}.workflow_revisions
                    (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
                 VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', 'yamlsha', TRUE, '[]', 'plain', '1.0.0', '{}', 'irsha', '{"kind":"system"}')`,
                [wfFailId],
            );
            await env.pool.query(
                `INSERT INTO ${env.s}.workflow_runs
                    (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                     controller_instance_id, status, start_operation_id, kv, kv_revision)
                 VALUES ($1, $2, 'live', 1, 'yamlsha', 'irsha', '{}', $3, 'running', $4, '{}', 1)`,
                [runFailId, wfFailId, ctrlFailId, `op-start-${runFailId}`],
            );
            env.controllerStatuses.set(ctrlFailId, {
                status: "Failed",
                error: "raw controller crash detail",
            });

            const failedRes = await recoverWorkflowRun(env.workflowHost, runFailId, {
                requestedBy: parentId,
                operationId: "op-unmarked-fail-recover",
            });
            expect(failedRes.receipt.action).toBe("ended");

            const expectedMsg = "The workflow controller ended (Failed) without ending the run.";
            const runFailAfter = await env.store.readRun(runFailId);
            expect(runFailAfter?.terminalError).toEqual({
                code: "controller_ended",
                message: expectedMsg,
                details: {
                    controllerStatus: "Failed",
                    controllerError: "raw controller crash detail",
                    requestedBy: parentId,
                },
            });

            const { rows: failEvents } = await env.pool.query(
                `SELECT data FROM ${env.s}.session_events WHERE session_id = $1 AND event_type = 'workflow.failed'`,
                [wfFailId],
            );
            expect(failEvents).toHaveLength(1);
            expect(failEvents[0].data).toEqual({
                runId: runFailId,
                code: "controller_ended",
                controllerStatus: "Failed",
                error: expectedMsg,
                requestedBy: parentId,
            });

            // Case 2: unmarked admitted run with NotFound controller (lost dispatch).
            const wfDispId = randomUUID();
            const runDispId = randomUUID();
            const ctrlDispId = `ctrl-${runDispId}`;
            await env.pool.query(
                `SELECT ${env.s}.cms_create_workflow_session($1, $2, '{}'::jsonb)`,
                [wfDispId, parentId],
            );
            await env.pool.query(
                `INSERT INTO ${env.s}.workflow_definitions
                    (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
                     published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
                 VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, 'yamlsha', 'irsha', now(), FALSE)`,
                [wfDispId, parentId],
            );
            await env.pool.query(
                `INSERT INTO ${env.s}.workflow_revisions
                    (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
                 VALUES ($1, 1, 'apiVersion: pilotswarm.dev/v1', 'yamlsha', TRUE, '[]', 'plain', '1.0.0', '{}', 'irsha', '{"kind":"system"}')`,
                [wfDispId],
            );
            await env.pool.query(
                `INSERT INTO ${env.s}.workflow_runs
                    (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                     controller_instance_id, controller_version, status, start_operation_id, kv, kv_revision)
                 VALUES ($1, $2, 'live', 1, 'yamlsha', 'irsha', '{}', $3, $4, 'admitted', $5, '{}', 1)`,
                [runDispId, wfDispId, ctrlDispId, WORKFLOW_CONTROLLER_VERSION, `op-start-${runDispId}`],
            );

            const dispRes = await recoverWorkflowRun(env.workflowHost, runDispId, {
                requestedBy: parentId,
                operationId: "op-unmarked-dispatch-recover",
            });
            expect(dispRes.receipt.action).toBe("dispatched");

            const { rows: dispEvents } = await env.pool.query(
                `SELECT data FROM ${env.s}.session_events WHERE session_id = $1 AND event_type = 'workflow.recovered'`,
                [wfDispId],
            );
            expect(dispEvents).toHaveLength(1);
            expect(dispEvents[0].data).toEqual({
                runId: runDispId,
                action: "dispatched",
                requestedBy: parentId,
                operationId: "op-unmarked-dispatch-recover",
            });
        } finally {
            await env.teardown();
        }
    });
});
