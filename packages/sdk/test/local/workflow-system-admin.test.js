/**
 * T10: Portal-attested admin and durable hold on locked system Workflows.
 *
 * Proves on real PG16 through real PortalRuntime -> NodeSdkTransport -> PilotSwarmManagementClient -> WorkflowStore:
 *   1. Portal-attested admin can pause, resume, stop, and cancel a marked system Workflow run,
 *      while non-admin-allowed operations (set_vars, replace_definition, start) remain refused with SYSTEM_WORKFLOW_LOCKED.
 *   2. Principal-carrying callers outside the portal, unattested management/MCP callers, and forged
 *      principal/options/command fields cannot set admin and are refused with SYSTEM_WORKFLOW_LOCKED.
 *   3. Admin stop and cancel acquire the system_workflow_control FOR UPDATE lock BEFORE session/run locks
 *      and commit the durable hold (with no actor name) in the same transaction as the stop/cancel.
 *   4. The durable hold survives session_events purge.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import pg from "pg";
import http from "node:http";
import express from "express";
import { randomUUID } from "node:crypto";
import "../helpers/prepared-stores.js";
import { createTestEnv } from "../helpers/local-env.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createApiRouter } from "../../../app/web/api/router.js";
import { registerWorkflowTools } from "../../../app/mcp/src/tools/workflows.ts";
import { ApiClient } from "../../api/index.js";
import { WebPilotSwarmManagementClient } from "../../src/index.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson, jsonSha256 } from "../../src/workflow/json.ts";
import { SYSTEM_WORKFLOW_LOCKED } from "../../src/workflow/system-workflow-policy.ts";
import { SANDBOX_MANAGER_AGENT_ID, TOOLS_SANDBOX_CLEANUP_REF } from "../../src/workflow/system-workflows.ts";

const TIMEOUT = 180_000;
const SYSTEM_REF = TOOLS_SANDBOX_CLEANUP_REF;
const ADMIN = { provider: "dev", subject: "ada-admin", email: "ada@dev.local", displayName: "Ada Admin" };
const USER = { provider: "dev", subject: "alice-user", email: "alice@dev.local", displayName: "Alice User" };

const SIMPLE_YAML = [
    "apiVersion: pilotswarm.dev/v1",
    "kind: Workflow",
    "metadata:",
    "  name: cleanup-admin-test",
    "  version: \"1.0.0\"",
    "initial: wait_step",
    "states:",
    "  wait_step:",
    "    type: wait",
    "    seconds: 60",
    "    transition:",
    "      next:",
    "        elapsed: done",
    "  done:",
    "    type: terminal",
    "    outcome: succeeded",
    "",
].join("\n");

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

const auth = (principal, role = "user") => ({
    principal,
    authorization: { allowed: true, role, reason: "test", matchedGroups: [] },
});

async function seedMarkedCleanupRun(pool, schema, {
    managerSessionId,
    managerLifetimeId,
    workflowSessionId = randomUUID(),
    runId = randomUUID(),
    runStatus = "running",
    seedControlRow = true,
}) {
    const s = qId(schema);
    const compiled = compileWorkflow(SIMPLE_YAML);
    expect(compiled.valid).toBe(true);

    if (seedControlRow) {
        await pool.query(
            `INSERT INTO ${s}.system_workflow_control (ref, min_version, min_version_sha256)
             VALUES ($1, '1.0.0', $2)
             ON CONFLICT (ref) DO NOTHING`,
            [SYSTEM_REF, compiled.yamlSha256],
        );
    }

    await pool.query(
        `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
        [workflowSessionId, managerSessionId, SYSTEM_REF],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, $3, $4, now(), TRUE)`,
        [workflowSessionId, managerSessionId, compiled.yamlSha256, compiled.irSha256],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, $2, $3, TRUE, '[]', 'cleanup-admin-test', '1.0.0', $4, $5, '{"kind":"system","name":"ensure"}')`,
        [workflowSessionId, SIMPLE_YAML, compiled.yamlSha256, canonicalJson(compiled.ir), compiled.irSha256],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_runs
            (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
             controller_instance_id, status, start_operation_id, kv, kv_revision,
             system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
         VALUES ($1, $2, 'live', 1, $3, $4, '{}', $5, $6, $7, '{}', 1, $8, '1.0.0', $3, $9)`,
        [
            runId,
            workflowSessionId,
            compiled.yamlSha256,
            compiled.irSha256,
            `wf-${workflowSessionId}-run-${runId}`,
            runStatus,
            `op-start-${runId}`,
            SYSTEM_REF,
            managerLifetimeId,
        ],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_kv_revisions (run_id, revision, kv, operation_id) VALUES ($1, 1, '{}', $2)`,
        [runId, `op-start-${runId}`],
    );
    return { workflowSessionId, runId, compiled };
}

describe("T10: portal-attested admin and durable hold on locked system Workflows", () => {
    let env;
    let pool;
    let runtime;
    let catalog;
    let store;
    let rootSessionId;
    let managerSessionId;
    let managerLifetimeId;
    let httpServer;
    let httpOrigin;
    const savedEnv = {};

    const setEnv = (key, value) => {
        savedEnv[key] = process.env[key];
        if (value == null) delete process.env[key];
        else process.env[key] = value;
    };

    beforeAll(async () => {
        env = createTestEnv("wf_sys_admin");
        for (const [key, value] of Object.entries({
            PILOTSWARM_CMS_SCHEMA: env.cmsSchema,
            PILOTSWARM_DUROXIDE_SCHEMA: env.duroxideSchema,
            PILOTSWARM_FACTS_SCHEMA: env.factsSchema,
            HORIZON_FACTS_SCHEMA: env.factsSchema,
            AZURE_STORAGE_CONNECTION_STRING: null,
            AZURE_STORAGE_ACCOUNT_URL: null,
        })) setEnv(key, value);

        runtime = new PortalRuntime({ store: env.store, mode: "remote" });
        runtime.authz = {
            adminScope: "unrestricted",
            enforce: true,
            defaultVisibility: "private",
            systemVisibility: "read",
        };
        await runtime.transport.mgmt.start();
        runtime.started = true;
        // Stub controller event enqueueing so run-control store commits do not require a live Duroxide runtime.
        runtime.transport.mgmt._duroxideClient = {
            enqueueEvent: async () => {},
            startOrchestrationVersioned: async () => {},
        };

        catalog = runtime.transport.mgmt._catalog;
        store = catalog.workflowStore();
        pool = new pg.Pool(pgPoolConfig(env.store));

        const s = qId(env.cmsSchema);
        rootSessionId = `pilotswarm-${randomUUID().slice(0, 8)}`;
        managerSessionId = `sandbox-mgr-${randomUUID().slice(0, 8)}`;
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'pilotswarm', NULL, NULL, NULL, NULL)`,
            [rootSessionId],
        );
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, $2, TRUE, $3, NULL, NULL, NULL, NULL)`,
            [managerSessionId, rootSessionId, SANDBOX_MANAGER_AGENT_ID],
        );
        const { rows: ltRows } = await pool.query(
            `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
            [managerSessionId],
        );
        managerLifetimeId = ltRows[0].lifetime_id;
        expect(typeof managerLifetimeId).toBe("string");

        const app = express();
        app.use(express.json());
        app.use("/api/v1", createApiRouter({
            runtime,
            requireAuth: (req, _res, next) => {
                const role = String(req.headers["x-test-role"] || "user");
                const principal = role === "admin" ? ADMIN : USER;
                req.auth = auth(principal, role);
                next();
            },
        }));
        httpServer = http.createServer(app);
        await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
        httpOrigin = `http://127.0.0.1:${httpServer.address().port}`;
    }, TIMEOUT);

    afterAll(async () => {
        if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
        try { await pool?.end(); } catch {}
        try { await runtime?.transport?.mgmt?.stop(); } catch {}
        try { await env?.cleanup(); } catch {}
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    it("refuses a call that names the session it comes from, also with the sign-in of an administrator: over HTTP and from his MCP server", { timeout: TIMEOUT }, async () => {
        const { workflowSessionId, runId } = await seedMarkedCleanupRun(pool, env.cmsSchema, { managerSessionId, managerLifetimeId });
        const post = async (operation, operationId, originating) => {
            const response = await fetch(`${httpOrigin}/api/v1/sessions/${workflowSessionId}/workflow/commands`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-test-role": "admin" },
                body: JSON.stringify({ command: { operation, operation_id: operationId, run_id: runId }, ...originating }),
            });
            return { status: response.status, body: await response.json() };
        };
        for (const operation of ["pause", "resume", "stop", "cancel"]) {
            const { status, body } = await post(operation, `agent-${operation}`, { originatingSessionId: "agent-session" });
            expect({ status, code: body.error?.code }, operation).toEqual({ status: 403, code: SYSTEM_WORKFLOW_LOCKED });
        }

        const fetchImpl = (url, init) => fetch(url, { ...init, headers: { ...init?.headers, "x-test-role": "admin" } });
        const mgmt = new WebPilotSwarmManagementClient({ apiUrl: httpOrigin, api: new ApiClient({ apiUrl: httpOrigin, fetchImpl }) });
        const updateWorkflow = (ctx) => {
            const handlers = new Map();
            registerWorkflowTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) }, { mgmt, webMode: true, workflowCommands: true, ...ctx });
            return async (operation) => {
                const result = await handlers.get("update_workflow")({ session_id: workflowSessionId, command: { operation, operation_id: `mcp-${operation}`, run_id: runId } });
                return JSON.parse(result.content[0].text);
            };
        };
        expect(await updateWorkflow({ originatingSessionId: "agent-session" })("cancel")).toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        expect((await store.readRun(runId)).status).toBe("running");
        expect((await catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold).toBeNull();

        // The same MCP server, started by the administrator for himself, is the administrator.
        expect(await updateWorkflow({})("pause")).toMatchObject({ status: "paused" });
        expect((await post("resume", "admin-resume", { originatingSessionId: null })).status).toBe(200);
        expect((await store.readRun(runId)).status).toBe("running");
        await pool.query(`UPDATE ${qId(env.cmsSchema)}.workflow_runs SET status = 'cancelled', finished_at = now() WHERE run_id = $1`, [runId]);
    });

    it("allows portal-attested admin pause/resume/stop/cancel via PortalRuntime -> NodeSdkTransport -> management-client and refuses non-allowed ops and unattested callers", { timeout: TIMEOUT }, async () => {
        const s = qId(env.cmsSchema);
        const { workflowSessionId, runId } = await seedMarkedCleanupRun(pool, env.cmsSchema, {
            managerSessionId,
            managerLifetimeId,
        });

        // 1. Principal-carrying caller outside the portal is refused (even with forged admin/role fields on principal, options, or command JSON).
        const mgmt = runtime.transport.mgmt;
        await expect(mgmt.updateWorkflow(
            workflowSessionId,
            {
                operation: "pause",
                operation_id: "direct-forged-1",
                run_id: runId,
                admin: true,
                portalAdmin: true,
                actor: { kind: "user", provider: ADMIN.provider, subject: ADMIN.subject, admin: true },
            },
            {
                principal: { ...ADMIN, admin: true, isAdmin: true, role: "admin" },
                portalAdmin: true,
                admin: true,
            },
        )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED, status: 403 });

        // Unattested management/MCP caller (no principal, no host attestation) is refused.
        await expect(mgmt.updateWorkflow(
            workflowSessionId,
            { operation: "stop", operation_id: "direct-system-1", run_id: runId },
        )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED, status: 403 });

        // NodeSdkTransport without the 4th host attestation arg also refuses even if options carries portalAdmin.
        await expect(runtime.transport.updateWorkflow(
            workflowSessionId,
            { operation: "cancel", operation_id: "transport-forged-1", run_id: runId },
            { principal: { ...ADMIN, admin: true }, portalAdmin: true },
        )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED, status: 403 });

        // No hold was written by any refused attempt.
        const controlBefore = await catalog.readSystemWorkflowControl(SYSTEM_REF);
        expect(controlBefore?.hold).toBeNull();

        // 2. HTTP non-admin user sending forged portalAdmin/hostAttestation in body is refused.
        const userResp = await fetch(`${httpOrigin}/api/v1/sessions/${workflowSessionId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "user" },
            body: JSON.stringify({
                command: { operation: "pause", operation_id: "http-user-1", run_id: runId, portalAdmin: true },
                portalAdmin: true,
                hostAttestation: { portalAdmin: true },
            }),
        });
        expect([403, 404]).toContain(userResp.status);

        // 3. Portal admin over real HTTP route -> PortalRuntime -> NodeSdkTransport -> management-client: pause & resume work.
        const pauseResp = await fetch(`${httpOrigin}/api/v1/sessions/${workflowSessionId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({ command: { operation: "pause", operation_id: "portal-pause-1", run_id: runId, reason: "maintenance" } }),
        });
        expect(pauseResp.status).toBe(200);
        const pauseBody = await pauseResp.json();
        expect(pauseBody.ok).toBe(true);
        expect(pauseBody.result.status).toBe("paused");
        expect((await catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold).toBeNull();

        // Works under adminScope="cluster" too (target is under system root pilotswarm).
        const prevScope = runtime.authz.adminScope;
        runtime.authz.adminScope = "cluster";
        try {
            const resumed = await runtime.call(
                "updateWorkflow",
                { sessionId: workflowSessionId, command: { operation: "resume", operation_id: "portal-resume-1", run_id: runId } },
                auth(ADMIN, "admin"),
            );
            expect(resumed.status).toBe("running");
        } finally {
            runtime.authz.adminScope = prevScope;
        }

        // Portal admin is STILL refused on non-allowed operations (set_vars, replace_definition) via the single systemWorkflowPolicy.
        await expect(runtime.call(
            "updateWorkflow",
            {
                sessionId: workflowSessionId,
                command: {
                    operation: "set_vars",
                    operation_id: "portal-setvars-1",
                    run_id: runId,
                    set: { k: "v" },
                    delete: [],
                    expected_kv_revision: 1,
                },
            },
            auth(ADMIN, "admin"),
        )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED, status: 403 });

        // 4. Portal admin stop writes the durable hold in system_workflow_control with no actor name.
        const stopReceipt = await runtime.call(
            "updateWorkflow",
            { sessionId: workflowSessionId, command: { operation: "stop", operation_id: "portal-stop-1", run_id: runId, grace_seconds: 30 } },
            auth(ADMIN, "admin"),
        );
        expect(stopReceipt.operation).toBe("stop");
        const afterStop = await catalog.readSystemWorkflowControl(SYSTEM_REF);
        expect(afterStop?.hold).not.toBeNull();
        expect(afterStop.hold.kind).toBe("stop");
        expect(afterStop.hold.runId).toBe(runId);
        expect(afterStop.hold.lifetimeId).toBe(managerLifetimeId);
        expect(afterStop.hold.at).toBeInstanceOf(Date);
        // Hold carries no actor name or principal fields.
        expect(Object.keys(afterStop.hold).sort()).toEqual(["at", "kind", "lifetimeId", "runId"]);
        expect(JSON.stringify(afterStop)).not.toContain(ADMIN.subject);
        expect(JSON.stringify(afterStop)).not.toContain(ADMIN.displayName);

        // 5. Portal admin cancel ends the stopping run and updates the hold to "cancel" atomically.
        const cancelReceipt = await runtime.call(
            "updateWorkflow",
            { sessionId: workflowSessionId, command: { operation: "cancel", operation_id: "portal-cancel-1", run_id: runId } },
            auth(ADMIN, "admin"),
        );
        expect(cancelReceipt.status).toBe("cancelled");
        const afterCancel = await catalog.readSystemWorkflowControl(SYSTEM_REF);
        expect(afterCancel?.hold?.kind).toBe("cancel");
        expect(afterCancel.hold.runId).toBe(runId);
        expect(afterCancel.hold.lifetimeId).toBe(managerLifetimeId);
        expect(afterCancel.hold.at).toBeInstanceOf(Date);

        // 6. Durable hold survives complete purge of session_events.
        await pool.query(`DELETE FROM ${s}.session_events WHERE session_id = $1`, [workflowSessionId]);
        const { rows: remainingEvents } = await pool.query(
            `SELECT count(*)::int AS cnt FROM ${s}.session_events WHERE session_id = $1`,
            [workflowSessionId],
        );
        expect(remainingEvents[0].cnt).toBe(0);

        const afterPurge = await catalog.readSystemWorkflowControl(SYSTEM_REF);
        expect(afterPurge?.hold?.kind).toBe("cancel");
        expect(afterPurge.hold.runId).toBe(runId);
        expect(afterPurge.hold.lifetimeId).toBe(managerLifetimeId);
        expect(afterPurge.hold.at).toBeInstanceOf(Date);
    });

    it("enforces control-row-first lock order (control row before session and run locks) on marked stop and cancel transactions", { timeout: TIMEOUT }, async () => {
        const s = qId(env.cmsSchema);
        // Ensure no leftover active marked run from an earlier test blocks the singleton unique index.
        await pool.query(
            `UPDATE ${s}.workflow_runs SET status = 'cancelled', finished_at = now()
              WHERE system_ref = $1 AND mode = 'live' AND status IN ('admitted', 'running', 'paused')`,
            [SYSTEM_REF],
        );
        const { workflowSessionId, runId } = await seedMarkedCleanupRun(pool, env.cmsSchema, {
            managerSessionId,
            managerLifetimeId,
        });

        const adminActor = { kind: "user", provider: ADMIN.provider, subject: ADMIN.subject, admin: true };

        // Helper: hold ONLY the control row lock, start the store op, prove session+run are NOT locked yet via NOWAIT, then release.
        async function assertControlRowLockedFirst(startOp) {
            const holder = await pool.connect();
            const probe = await pool.connect();
            let opPromise;
            try {
                await holder.query("BEGIN");
                await holder.query(`SELECT ref FROM ${s}.system_workflow_control WHERE ref = $1 FOR UPDATE`, [SYSTEM_REF]);

                opPromise = startOp();
                let settled = false;
                opPromise.then(() => { settled = true; }, () => { settled = true; });

                // Give the store transaction time to reach its first blocking lock wait.
                await new Promise((r) => setTimeout(r, 150));
                expect(settled).toBe(false);

                // If stop/cancel took session or run locks before the control row, NOWAIT here would fail with 55P03.
                await probe.query("BEGIN");
                const sessLock = await probe.query(
                    `SELECT session_id FROM ${s}.sessions WHERE session_id = $1 FOR NO KEY UPDATE NOWAIT`,
                    [workflowSessionId],
                );
                const runLock = await probe.query(
                    `SELECT run_id FROM ${s}.workflow_runs WHERE run_id = $1 FOR UPDATE NOWAIT`,
                    [runId],
                );
                expect(sessLock.rows).toHaveLength(1);
                expect(runLock.rows).toHaveLength(1);
                await probe.query("ROLLBACK");

                await holder.query("COMMIT");
                return await opPromise;
            } catch (err) {
                try { await probe.query("ROLLBACK"); } catch {}
                try { await holder.query("ROLLBACK"); } catch {}
                if (opPromise) await opPromise.catch(() => {});
                throw err;
            } finally {
                probe.release();
                holder.release();
            }
        }

        // Verify lock order for requestRunStop.
        const stopped = await assertControlRowLockedFirst(() => store.requestRunStop({
            workflowSessionId,
            runId,
            operationId: `lock-stop-${runId}`,
            requestSha256: jsonSha256({ kind: "stop", runId, reason: null, graceSeconds: 15 }),
            actor: adminActor,
            reason: null,
            graceSeconds: 15,
        }));
        expect(stopped.replayed).toBe(false);
        expect((await catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold?.kind).toBe("stop");
        expect((await catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold?.runId).toBe(runId);

        // Verify lock order for recordRunCancelRequest.
        const cancelled = await assertControlRowLockedFirst(() => store.recordRunCancelRequest({
            workflowSessionId,
            runId,
            operationId: `lock-cancel-${runId}`,
            requestSha256: jsonSha256({ kind: "cancel", runId, reason: "Cancelled by a person" }),
            reason: "Cancelled by a person",
            requestedBy: null,
            actor: adminActor,
        }));
        expect(cancelled.receipt.status).toBe("cancelled");
        expect((await catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold?.kind).toBe("cancel");
        expect((await catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold?.runId).toBe(runId);
    });

    it("handles before-begin cancel, preserves a higher version floor, leaves hold unchanged on failed stop, and supports anonymous local portal admin", { timeout: TIMEOUT }, async () => {
        const s = qId(env.cmsSchema);
        await pool.query(
            `UPDATE ${s}.workflow_runs SET status = 'cancelled', finished_at = now()
              WHERE system_ref = $1 AND mode = 'live' AND status IN ('admitted', 'running', 'paused')`,
            [SYSTEM_REF],
        );
        // Raise the control-row version floor above the run's 1.0.0 version and clear any prior hold.
        await pool.query(
            `UPDATE ${s}.system_workflow_control
                SET min_version = '2.0.0', min_version_sha256 = 'sha-v2',
                    hold_kind = NULL, hold_run_id = NULL, hold_lifetime_id = NULL, hold_at = NULL
              WHERE ref = $1`,
            [SYSTEM_REF],
        );

        const { workflowSessionId, runId } = await seedMarkedCleanupRun(pool, env.cmsSchema, {
            managerSessionId,
            managerLifetimeId,
            runStatus: "admitted",
            seedControlRow: false,
        });

        // No-auth (anonymous, principal: null) portal admin under unrestricted scope can cancel a before-begin admitted run.
        const cancelReceipt = await runtime.call(
            "updateWorkflow",
            { sessionId: workflowSessionId, command: { operation: "cancel", operation_id: `anon-cancel-${runId}`, run_id: runId } },
            auth(null, "anonymous"),
        );
        expect(cancelReceipt.status).toBe("cancelled");

        const afterCancel = await catalog.readSystemWorkflowControl(SYSTEM_REF);
        expect(afterCancel?.minVersion).toBe("2.0.0");
        expect(afterCancel?.minVersionSha256).toBe("sha-v2");
        expect(afterCancel?.hold?.kind).toBe("cancel");
        expect(afterCancel?.hold?.runId).toBe(runId);
        expect(afterCancel?.hold?.lifetimeId).toBe(managerLifetimeId);

        // Stopping the already-ended run fails with RUN_ENDED and does NOT overwrite the hold.
        await expect(runtime.call(
            "updateWorkflow",
            { sessionId: workflowSessionId, command: { operation: "stop", operation_id: `ended-stop-${runId}`, run_id: runId, grace_seconds: 10 } },
            auth(ADMIN, "admin"),
        )).rejects.toMatchObject({ code: "RUN_ENDED" });

        const afterFailedStop = await catalog.readSystemWorkflowControl(SYSTEM_REF);
        expect(afterFailedStop?.hold?.kind).toBe("cancel");
        expect(afterFailedStop?.hold?.runId).toBe(runId);

        // Non-control commands from a portal admin (replace_definition, set_vars) must NOT carry actor.admin.
        const unmarkedWfId = randomUUID();
        const unmarkedRunId = randomUUID();
        const compiled = compileWorkflow(SIMPLE_YAML);
        await pool.query(
            `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, NULL)`,
            [unmarkedWfId, rootSessionId],
        );
        await pool.query(
            `INSERT INTO ${s}.workflow_definitions
                (workflow_session_id, parent_session_id, api_version, semver, state, current_revision, notify_parent)
             VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'draft', 1, FALSE)`,
            [unmarkedWfId, rootSessionId],
        );
        await pool.query(
            `INSERT INTO ${s}.workflow_revisions
                (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
             VALUES ($1, 1, $2, $3, TRUE, '[]', 'cleanup-admin-test', '1.0.0', $4, $5, '{"kind":"system","name":"seed"}')`,
            [unmarkedWfId, SIMPLE_YAML, compiled.yamlSha256, canonicalJson(compiled.ir), compiled.irSha256],
        );
        await runtime.call(
            "updateWorkflow",
            {
                sessionId: unmarkedWfId,
                command: {
                    operation: "replace_definition",
                    operation_id: `admin-replace-${unmarkedWfId}`,
                    expected_revision: 1,
                    yaml: SIMPLE_YAML,
                },
            },
            auth(ADMIN, "admin"),
        );
        const { rows: revRows } = await pool.query(
            `SELECT actor FROM ${s}.workflow_revisions WHERE workflow_session_id = $1 AND revision = 2`,
            [unmarkedWfId],
        );
        expect(revRows).toHaveLength(1);
        const storedRevActor = JSON.parse(revRows[0].actor);
        expect(storedRevActor).toEqual({ kind: "user", provider: ADMIN.provider, subject: ADMIN.subject });
        expect(Object.hasOwn(storedRevActor, "admin")).toBe(false);

        // Also check set_vars receives an actor with no admin flag.
        await pool.query(
            `UPDATE ${s}.workflow_definitions
                SET state = 'published', published_revision = 2, published_yaml_sha256 = $2, published_ir_sha256 = $3, published_at = now()
              WHERE workflow_session_id = $1`,
            [unmarkedWfId, compiled.yamlSha256, compiled.irSha256],
        );
        await pool.query(
            `INSERT INTO ${s}.workflow_runs
                (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                 controller_instance_id, status, start_operation_id, kv, kv_revision)
             VALUES ($1, $2, 'live', 2, $3, $4, '{}', $5, 'running', $6, '{}', 1)`,
            [unmarkedRunId, unmarkedWfId, compiled.yamlSha256, compiled.irSha256, `wf-${unmarkedWfId}-run-${unmarkedRunId}`, `op-${unmarkedRunId}`],
        );
        await pool.query(
            `INSERT INTO ${s}.workflow_kv_revisions (run_id, revision, kv, operation_id) VALUES ($1, 1, '{}', $2)`,
            [unmarkedRunId, `op-${unmarkedRunId}`],
        );
        let seenSetVarsActor = null;
        const origSetRunVars = store.setRunVars.bind(store);
        store.setRunVars = async (input) => {
            seenSetVarsActor = input.actor;
            return origSetRunVars(input);
        };
        try {
            await runtime.call(
                "updateWorkflow",
                {
                    sessionId: unmarkedWfId,
                    command: {
                        operation: "set_vars",
                        operation_id: `admin-setvars-${unmarkedRunId}`,
                        run_id: unmarkedRunId,
                        set: { note: "ok" },
                        delete: [],
                        expected_kv_revision: 1,
                    },
                },
                auth(ADMIN, "admin"),
            );
        } finally {
            store.setRunVars = origSetRunVars;
        }
        expect(seenSetVarsActor).toEqual({ kind: "user", provider: ADMIN.provider, subject: ADMIN.subject });
        expect(Object.hasOwn(seenSetVarsActor, "admin")).toBe(false);
    });
});
