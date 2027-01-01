/**
 * T24: Integration tests for the locked ToolsSandbox Cleanup system Workflow:
 * policy matrix, raw command ingress, live controller health, database soft-delete
 * guard and owner-ended archive cascade, sanitized payloads, and Sandbox Manager
 * Workflow-tool / identity boundaries.
 *
 * Covers design revision 3 ("Authority policy and its file boundaries",
 * "What admins and lifecycles do to the run", "Tool contracts", "Failure modes"),
 * round-3 fixes (a) and (d), and deferred review items T07-T09 D5/D6/D7 and T28 D2.
 *
 * Run:
 *   npm run build && node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tools-sandbox-cleanup-policy.test.js
 */
import "../helpers/prepared-stores.js";
import { describe, it, afterEach, expect, vi } from "vitest";
import pg from "pg";
import http from "node:http";
import express from "express";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestEnv } from "../helpers/local-env.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { createApiRouter } from "../../../app/web/api/router.js";
import { registerWorkflowTools } from "../../../app/mcp/src/tools/workflows.ts";
import { PgSessionCatalog, WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY } from "../../src/cms.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { PilotSwarmWorker } from "../../src/worker.ts";
import {
    buildSystemAgentBootstrapPayload,
    isReservedSystemAgentId,
    isReservedSystemAgentName,
    loadSystemAgentConfigs,
} from "../../src/system-agents.ts";
import { systemAgentUUID, systemChildAgentUUID } from "../../src/agent-loader.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson, jsonSha256 } from "../../src/workflow/json.ts";
import {
    SYSTEM_WORKFLOW_LOCKED,
    SYSTEM_WORKFLOW_POLICY_OPERATIONS,
    enqueueGuardedSessionEvent,
    isSystemWorkflowManagerSession,
    systemWorkflowMarkerForOwnerAgentId,
    systemWorkflowPolicy,
} from "../../src/workflow/system-workflow-policy.ts";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    loadSystemWorkflow,
} from "../../src/workflow/system-workflows.ts";
import {
    applyOperatorCommandToWorkflow,
    applySessionCommandToWorkflow,
    createWorkflow,
    dispatchWorkflowRun,
    readmitWorkflow,
    recoverWorkflowRun,
    sendTypedWorkflowInput,
    sendTypedWorkflowInputForPerson,
} from "../../src/workflow/service.ts";
import {
    copySessionPackageWorkflow,
    deleteSessionWorkflowDefinition,
    requireSessionDefinitionsWritable,
    saveSessionWorkflowDefinition,
    startSessionWorkflowDefinition,
} from "../../src/workflow/session-definitions.ts";
import {
    childWorkflowsFromTool,
    sendWorkflowInputFromTool,
    updateWorkflowFromTool,
} from "../../src/workflow/tools.ts";
import {
    registerWorkflow,
    systemWorkflowRunEndNotice,
} from "../../src/workflow/runtime.ts";
import { workflowParentNotifier } from "../../src/workflow/parent-delivery.ts";
import { promptsHaveUnmarkedWorkflowUpdate } from "../../src/session-proxy.ts";
import {
    SANDBOX_MANAGER_SESSION_ID,
    TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
    TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
    createToolsSandboxCleanupStatusTool,
} from "../../src/tools-sandbox-cleanup-manager-tools.ts";
import {
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
    sanitizeToolsSandboxCleanupError,
} from "../../src/tools-sandbox-cleanup-sanitize.ts";
import { SESSION_END_REQUESTED_EVENT } from "../../src/session-end-mark.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");

const TIMEOUT = 180_000;
const SYSTEM_REF = TOOLS_SANDBOX_CLEANUP_REF;
const ROOT_SESSION_ID = systemAgentUUID("pilotswarm");
const ADMIN = { provider: "dev", subject: "ada-admin", email: "ada@dev.local", displayName: "Ada Admin" };
const USER = { provider: "dev", subject: "alice-user", email: "alice@dev.local", displayName: "Alice User" };
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const WORKFLOW_TOOLS = [
    "workflow_definition",
    "update_workflow",
    "read_workflow",
    "send_workflow_input",
    "respond_session_request",
    "spawn_workflow",
];

const SIMPLE_WAIT_YAML = [
    "apiVersion: pilotswarm.dev/v1",
    "kind: Workflow",
    "metadata:",
    "  name: tools-sandbox-cleanup",
    "  version: \"1.0.1\"",
    "initial: wait_step",
    "states:",
    "  wait_step:",
    "    type: wait",
    "    seconds: 60",
    "    transition:",
    "      next: { elapsed: done }",
    "  done:",
    "    type: terminal",
    "    outcome: succeeded",
    "",
].join("\n");

const MARKED_RECEIVE_YAML = [
    "apiVersion: pilotswarm.dev/v1",
    "kind: Workflow",
    "metadata:",
    "  name: marked-receive-test",
    "  version: \"1.0.0\"",
    "schemas:",
    "  Ping:",
    "    type: object",
    "contracts:",
    "  Ping@1:",
    "    schema: { $ref: \"#/schemas/Ping\" }",
    "initial: recv",
    "states:",
    "  recv:",
    "    type: messaging",
    "    mode: receive",
    "    contract: Ping@1",
    "    transition:",
    "      next: { received: done }",
    "  done:",
    "    type: terminal",
    "    outcome: succeeded",
    "",
].join("\n");

const auth = (principal, role = "user") => ({
    principal,
    authorization: { allowed: true, role, reason: "test", matchedGroups: [] },
});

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

async function expectSqlState(promise, sqlState, messagePattern) {
    let caught = null;
    try {
        await promise;
    } catch (error) {
        caught = error;
    }
    expect(caught, `expected SQLSTATE ${sqlState}`).not.toBeNull();
    expect(caught.code, caught.message).toBe(sqlState);
    if (messagePattern) expect(caught.message).toMatch(messagePattern);
    return caught;
}

async function until(check, label, timeoutMs = 45_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

function assertNoLeakedIdsOrActors(value, forbiddenTokens = []) {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    expect(serialized, `unexpected UUID in payload: ${serialized}`).not.toMatch(UUID_RE);
    for (const token of forbiddenTokens) {
        if (!token) continue;
        expect(serialized, `leaked token "${token}" in payload: ${serialized}`).not.toContain(token);
    }
}

const cleanups = [];
afterEach(async () => {
    while (cleanups.length > 0) {
        const fn = cleanups.pop();
        await fn().catch(() => {});
    }
});

/**
 * Isolated PG16 + PortalRuntime + NodeSdkTransport + PilotSwarmManagementClient + HTTP /api/v1 harness.
 * Seeds root `pilotswarm` and Sandbox Manager (`SANDBOX_MANAGER_SESSION_ID`), attaches the real shipped
 * Cleanup Workflow YAML via `internalSystemAttach`, and provides `startMarkedRun()` via trusted `systemStart`.
 */
async function createPortalHarness(label = "tsbx_pol") {
    const env = createTestEnv(label);
    await env.ready();
    const savedEnv = {};
    const setEnv = (key, value) => {
        savedEnv[key] = process.env[key];
        if (value == null) delete process.env[key];
        else process.env[key] = value;
    };
    for (const [key, value] of Object.entries({
        PILOTSWARM_CMS_SCHEMA: env.cmsSchema,
        PILOTSWARM_DUROXIDE_SCHEMA: env.duroxideSchema,
        PILOTSWARM_FACTS_SCHEMA: env.factsSchema,
        HORIZON_FACTS_SCHEMA: env.factsSchema,
        AZURE_STORAGE_CONNECTION_STRING: null,
        AZURE_STORAGE_ACCOUNT_URL: null,
    })) setEnv(key, value);

    const runtime = new PortalRuntime({ store: env.store, mode: "remote" });
    runtime.authz = {
        adminScope: "unrestricted",
        enforce: true,
        defaultVisibility: "private",
        systemVisibility: "read",
    };
    await runtime.transport.mgmt.start();
    runtime.started = true;

    const dispatches = [];
    const enqueuedEvents = [];
    const raisedEvents = [];
    const orchStatuses = new Map();
    const fakeDuroxideClient = {
        startOrchestrationVersioned: async (id, name, input, version) => {
            dispatches.push({ id, name, input, version });
            orchStatuses.set(id, { status: "Running" });
        },
        enqueueEvent: async (instanceId, queueName, payload) => {
            enqueuedEvents.push({ instanceId, queueName, payload });
        },
        raiseEvent: async (instanceId, eventName, payload) => {
            raisedEvents.push({ instanceId, eventName, payload });
        },
        getStatus: async (instanceId) => orchStatuses.get(instanceId) ?? { status: "Running" },
        getInstanceInfo: async (instanceId) => ({
            orchestrationVersion: "1.3.0",
            status: (orchStatuses.get(instanceId) ?? { status: "Running" }).status,
        }),
    };
    runtime.transport.mgmt._duroxideClient = fakeDuroxideClient;

    const mgmt = runtime.transport.mgmt;
    // Use src-tier PgSessionCatalog/WorkflowStore for direct SDK service/tool calls so
    // `instanceof WorkflowStoreError` matches across src/ modules (PortalRuntime loads dist/).
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    const store = catalog.workflowStore();
    const pool = new pg.Pool(pgPoolConfig(env.store));
    const s = qId(env.cmsSchema);

    // Seed root pilotswarm + Sandbox Manager system sessions.
    await pool.query(
        `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'pilotswarm', NULL, NULL, NULL, NULL)`,
        [ROOT_SESSION_ID],
    );
    await pool.query(
        `SELECT ${s}.cms_create_session($1, NULL, NULL, $2, TRUE, $3, NULL, NULL, NULL, NULL)`,
        [SANDBOX_MANAGER_SESSION_ID, ROOT_SESSION_ID, SANDBOX_MANAGER_AGENT_ID],
    );
    const readManagerLifetime = async () => {
        const { rows } = await pool.query(
            `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
            [SANDBOX_MANAGER_SESSION_ID],
        );
        return rows[0]?.lifetime_id ?? null;
    };
    const managerLifetimeId = await readManagerLifetime();
    expect(typeof managerLifetimeId).toBe("string");

    // Seed an ordinary user session for non-manager / copied-YAML checks.
    const userSessionId = randomUUID();
    await catalog.createSession(userSessionId, { owner: USER });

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
    const httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const httpOrigin = `http://127.0.0.1:${httpServer.address().port}`;

    cleanups.push(async () => {
        await new Promise((resolve) => httpServer.close(resolve));
        await catalog.close().catch(() => {});
        await pool.end().catch(() => {});
        await mgmt.stop().catch(() => {});
        await env.cleanup().catch(() => {});
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
    const host = {
        catalog,
        store,
        duroxideClient: fakeDuroxideClient,
        scripts: false,
        testMode: true,
    };

    const attachShippedDefinition = async (opSuffix = "v1") => {
        return store.sessionDefinitions.attachPackage({
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            name: SYSTEM_REF,
            yaml: loaded.yaml,
            compiled: loaded.compiled,
            package: {
                packageId: "sdk-mgmt",
                packageName: "pilotswarm",
                semver: loaded.descriptor.version,
                sha256: loaded.yamlSha256,
                cardDigest: loaded.cardDigest,
            },
            card: loaded.card,
            actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
            operationId: `op-attach-${opSuffix}`,
            requestSha256: jsonSha256({ op: "attach", opSuffix, sha: loaded.yamlSha256 }),
            seenBySession: false,
            internalSystemAttach: { marker: SYSTEM_REF, managerSessionId: SANDBOX_MANAGER_SESSION_ID },
        });
    };

    let startSeq = 0;
    const startMarkedRun = async ({
        definitionId,
        revision,
        makeRunning = true,
        lifetimeId = null,
    } = {}) => {
        startSeq += 1;
        let defId = definitionId;
        let rev = revision;
        if (!defId) {
            const attached = await attachShippedDefinition(`auto-${startSeq}`);
            defId = attached.receipt.definitionId;
            rev = attached.receipt.revision;
        }
        const effectiveLifetime = lifetimeId ?? await readManagerLifetime();
        const key = `tools-sandbox-cleanup:${effectiveLifetime}:seq-${startSeq}`;
        const receipt = await startSessionWorkflowDefinition(host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definition: { definitionId: defId },
            ...(rev !== undefined ? { revision: rev } : {}),
            inputs: {},
            actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
            operationId: key,
            key,
            systemStart: {
                ref: SYSTEM_REF,
                version: loaded.descriptor.version,
                yamlSha256: loaded.yamlSha256,
                managerLifetimeId: effectiveLifetime,
            },
        });
        if (makeRunning) {
            // Simulate controller begin (run transitions admitted -> running) while preserving attestation.
            await pool.query(
                `UPDATE ${s}.workflow_runs SET status = 'running', updated_at = now() WHERE run_id = $1`,
                [receipt.runId],
            );
            await pool.query(
                `UPDATE ${s}.sessions SET state = 'running', orchestration_id = $2, updated_at = now() WHERE session_id = $1`,
                [receipt.workflowId, `session-${receipt.workflowId}`],
            );
        }
        orchStatuses.set(`session-${receipt.workflowId}`, { status: "Running" });
        return {
            ...receipt,
            definitionId: defId,
            revision: rev,
            lifetimeId: effectiveLifetime,
        };
    };

    return {
        env,
        schema: env.cmsSchema,
        s,
        pool,
        runtime,
        mgmt,
        catalog,
        store,
        host,
        loaded,
        httpOrigin,
        userSessionId,
        managerLifetimeId,
        readManagerLifetime,
        attachShippedDefinition,
        startMarkedRun,
        dispatches,
        enqueuedEvents,
        raisedEvents,
        orchStatuses,
    };
}

describe("T24: ToolsSandbox Cleanup policy matrix, ingress, guard, cascade, and payloads", () => {
    it("creates the marked shell with system-root visibility, no owner row, and immutable marker/attestation (D5)", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_d5");
        const started = await h.startMarkedRun({ makeRunning: true });

        // 1. Assert the marked shell row itself (created via cms_create_workflow_session inside admission tx).
        const { rows: sessRows } = await h.pool.query(
            `SELECT session_id, parent_session_id, root_session_id, is_system, visibility, session_kind, system_ref
               FROM ${h.s}.sessions
              WHERE session_id = $1`,
            [started.workflowId],
        );
        expect(sessRows).toHaveLength(1);
        expect(sessRows[0]).toMatchObject({
            session_id: started.workflowId,
            parent_session_id: SANDBOX_MANAGER_SESSION_ID,
            root_session_id: ROOT_SESSION_ID,
            is_system: false,
            visibility: "private",
            session_kind: "workflow",
            system_ref: SYSTEM_REF,
        });

        // No session_owners row is created on the marked workflow shell or manager.
        const { rows: ownerRows } = await h.pool.query(
            `SELECT * FROM ${h.s}.session_owners WHERE session_id = $1`,
            [started.workflowId],
        );
        expect(ownerRows).toHaveLength(0);

        // 2. Effective access resolves the system root (`pilotswarm`): isSystem=true, owner=null.
        const accessUser = await h.catalog.getSessionAccess(started.workflowId, USER);
        expect(accessUser).not.toBeNull();
        expect(accessUser.rootSessionId).toBe(ROOT_SESSION_ID);
        expect(accessUser.isSystem).toBe(true);
        expect(accessUser.owner).toBeNull();
        expect(accessUser.viewerIsOwner).toBe(false);

        // 3. Reads match other system sessions: under systemVisibility="read", non-admin USER and ADMIN can both read.
        const readAsUser = await h.runtime.call("readWorkflow", { sessionId: started.workflowId }, auth(USER, "user"));
        expect(readAsUser.workflowId ?? readAsUser.workflowSessionId).toBe(started.workflowId);
        const readAsAdmin = await h.runtime.call("readWorkflow", { sessionId: started.workflowId }, auth(ADMIN, "admin"));
        expect(readAsAdmin.workflowId ?? readAsAdmin.workflowSessionId).toBe(started.workflowId);

        // Under systemVisibility="admin", non-admin USER cannot read while ADMIN can.
        h.runtime.authz.systemVisibility = "admin";
        await expect(
            h.runtime.call("readWorkflow", { sessionId: started.workflowId }, auth(USER, "user")),
        ).rejects.toThrow();
        const readAdminOnly = await h.runtime.call("readWorkflow", { sessionId: started.workflowId }, auth(ADMIN, "admin"));
        expect(readAdminOnly.workflowId ?? readAdminOnly.workflowSessionId).toBe(started.workflowId);

        // 4. Immutability triggers forbid changing system_ref or run attestation after insert.
        await expectSqlState(
            h.pool.query(`UPDATE ${h.s}.sessions SET system_ref = NULL WHERE session_id = $1`, [started.workflowId]),
            "23514",
            /immutable|system_ref/i,
        );
        await expectSqlState(
            h.pool.query(`UPDATE ${h.s}.workflow_runs SET system_ref = NULL WHERE run_id = $1`, [started.runId]),
            "23514",
            /immutable|system_ref|attestation/i,
        );
        await expectSqlState(
            h.pool.query(`UPDATE ${h.s}.workflow_runs SET system_version = '2.0.0' WHERE run_id = $1`, [started.runId]),
            "23514",
            /immutable|attestation/i,
        );
    });

    it("refuses agent tools, typed input, dispatch/recover, definition ops, and direct store boundaries with SYSTEM_WORKFLOW_LOCKED", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_agent");
        const started = await h.startMarkedRun({ makeRunning: true });
        const wfId = started.workflowId;
        const runId = started.runId;

        // 1. Agent update_workflow tool: every control, definition, recover, and test operation is refused.
        const agentToolOps = [
            { operation: "pause", workflow_id: wfId, operation_id: "ag-pause-1", run_id: runId },
            { operation: "resume", workflow_id: wfId, operation_id: "ag-resume-1", run_id: runId },
            { operation: "stop", workflow_id: wfId, operation_id: "ag-stop-1", run_id: runId, grace_seconds: 10 },
            { operation: "cancel", workflow_id: wfId, operation_id: "ag-cancel-1", run_id: runId },
            { operation: "set_vars", workflow_id: wfId, operation_id: "ag-setvars-1", run_id: runId, set: { a: 1 }, delete: [], expected_kv_revision: 1 },
            { operation: "recover", workflow_id: wfId, operation_id: "ag-recover-1", run_id: runId },
            { operation: "replace_definition", workflow_id: wfId, operation_id: "ag-replace-1", expected_revision: 1, yaml: SIMPLE_WAIT_YAML },
            { operation: "publish", workflow_id: wfId, operation_id: "ag-pub-1", expected_revision: 1, definition_hash: h.loaded.yamlSha256 },
            { operation: "publish_and_start", workflow_id: wfId, operation_id: "ag-pubstart-1", expected_revision: 1, definition_hash: h.loaded.yamlSha256, inputs: {} },
            { operation: "start", workflow_id: wfId, operation_id: "ag-start-1", definition_hash: h.loaded.yamlSha256, inputs: {} },
            { operation: "test", workflow_id: wfId, operation_id: "ag-test-1", expected_revision: 1, definition_hash: h.loaded.yamlSha256, inputs: {} },
        ];
        // Also run agent update_workflow with scripts enabled so publish/start/replace_definition/test_start
        // hit systemWorkflowPolicy directly instead of the scripts gate.
        const scriptsEnabledHost = { ...h.host, scripts: true };
        for (const args of agentToolOps) {
            const raw = await updateWorkflowFromTool(args, { callerSessionId: SANDBOX_MANAGER_SESSION_ID, host: scriptsEnabledHost });
            const parsed = JSON.parse(raw);
            expect(parsed.ok, `agent update_workflow ${args.operation}`).toBe(false);
            expect(parsed.error?.code, `agent update_workflow ${args.operation}`).toBe(SYSTEM_WORKFLOW_LOCKED);
        }

        // 2. child_workflows tool (stop, cancel) refused.
        for (const op of ["stop", "cancel"]) {
            const raw = await childWorkflowsFromTool(
                { operation: op, workflow_id: wfId, operation_id: `cw-${op}-1`, ...(op === "stop" ? { grace_seconds: 10 } : {}) },
                { callerWorkflowSessionId: SANDBOX_MANAGER_SESSION_ID, host: h.host },
            );
            const parsed = JSON.parse(raw);
            expect(parsed.ok, `child_workflows ${op}`).toBe(false);
            expect(parsed.error?.code, `child_workflows ${op}`).toBe(SYSTEM_WORKFLOW_LOCKED);
        }

        // 3. Typed input: direct store.acceptInput on the Cleanup run is refused with SYSTEM_WORKFLOW_LOCKED,
        //    and on a marked workflow that declares a receive contract, EVERY typed-input caller path
        //    (agent tool, agent service, person service, management-client, NodeSdkTransport) reaches
        //    WorkflowStore.acceptInput and is refused with SYSTEM_WORKFLOW_LOCKED.
        await expect(h.store.acceptInput({
            workflowSessionId: wfId,
            runId,
            messageId: randomUUID(),
            senderSessionId: SANDBOX_MANAGER_SESSION_ID,
            operationId: "in-store-1",
            requestSha256: jsonSha256({ op: "in-store-1" }),
            contract: "Ping@1",
            correlationText: "null",
            payloadText: "{}",
            ttlSeconds: 60,
            limits: { maxUnclaimed: 100, maxUnclaimedPerSender: 50, maxInputsPerWindow: 60, windowSeconds: 60 },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        const recvCompiled = compileWorkflow(MARKED_RECEIVE_YAML);
        expect(recvCompiled.valid).toBe(true);
        const recvWfId = randomUUID();
        const recvRunId = randomUUID();
        await h.pool.query(
            `SELECT ${h.s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
            [recvWfId, SANDBOX_MANAGER_SESSION_ID, "pilotswarm/other-system-workflow"],
        );
        await h.pool.query(
            `INSERT INTO ${h.s}.workflow_definitions
                (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
                 published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
             VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, $3, $4, now(), TRUE)`,
            [recvWfId, SANDBOX_MANAGER_SESSION_ID, recvCompiled.yamlSha256, recvCompiled.irSha256],
        );
        await h.pool.query(
            `INSERT INTO ${h.s}.workflow_revisions
                (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
             VALUES ($1, 1, $2, $3, TRUE, '[]', 'marked-receive-test', '1.0.0', $4, $5, '{"kind":"system"}')`,
            [recvWfId, MARKED_RECEIVE_YAML, recvCompiled.yamlSha256, canonicalJson(recvCompiled.ir), recvCompiled.irSha256],
        );
        await h.pool.query(
            `INSERT INTO ${h.s}.workflow_runs
                (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                 controller_instance_id, status, start_operation_id, kv, kv_revision,
                 system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
             VALUES ($1, $2, 'live', 1, $3, $4, '{}', $5, 'running', $6, '{}', 1,
                     'pilotswarm/other-system-workflow', '1.0.0', $3, $7)`,
            [recvRunId, recvWfId, recvCompiled.yamlSha256, recvCompiled.irSha256, `session-${recvWfId}`, `op-${recvRunId}`, h.managerLifetimeId],
        );

        const inputToolRes = JSON.parse(await sendWorkflowInputFromTool(
            { workflow_id: recvWfId, run_id: recvRunId, contract: "Ping@1", payload: {}, operation_id: "in-tool-1" },
            { callerSessionId: SANDBOX_MANAGER_SESSION_ID, host: h.host },
        ));
        expect(inputToolRes.ok).toBe(false);
        expect(inputToolRes.error?.code).toBe(SYSTEM_WORKFLOW_LOCKED);

        await expect(sendTypedWorkflowInput(h.host, {
            workflowSessionId: recvWfId,
            runId: recvRunId,
            senderSessionId: SANDBOX_MANAGER_SESSION_ID,
            contract: "Ping@1",
            payload: {},
            operationId: "in-svc-1",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(sendTypedWorkflowInputForPerson(h.host, {
            workflowSessionId: recvWfId,
            runId: recvRunId,
            senderSessionId: `person:${ADMIN.provider}:${ADMIN.subject}`,
            contract: "Ping@1",
            payload: {},
            operationId: "in-person-1",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.mgmt.sendWorkflowInput(recvWfId, {
            runId: recvRunId,
            contract: "Ping@1",
            payload: {},
            operationId: "in-mgmt-1",
        }, { principal: ADMIN })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.runtime.transport.sendWorkflowInput(recvWfId, {
            runId: recvRunId,
            contract: "Ping@1",
            payload: {},
            operationId: "in-transport-1",
        }, { principal: ADMIN })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // 4. dispatchWorkflowRun & recoverWorkflowRun refused without managerEnsure; dispatchWorkflowRun allowed with managerEnsure.
        const runRow = await h.store.readRun(runId);
        const dispatchReceipt = {
            workflowSessionId: wfId,
            revision: 1,
            state: "published",
            run: {
                runId,
                mode: "live",
                status: runRow.status,
                controllerInstanceId: runRow.controllerInstanceId,
            },
        };
        await expect(dispatchWorkflowRun(h.host, dispatchReceipt)).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        await expect(dispatchWorkflowRun(h.host, dispatchReceipt, {
            policyActor: { kind: "agent", sessionId: SANDBOX_MANAGER_SESSION_ID },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        await expect(dispatchWorkflowRun(h.host, dispatchReceipt, {
            policyActor: { kind: "manager_ensure", marker: SYSTEM_REF, sessionId: SANDBOX_MANAGER_SESSION_ID },
        })).resolves.toBeUndefined();

        await expect(recoverWorkflowRun(h.host, runId, {
            requestedBy: SANDBOX_MANAGER_SESSION_ID,
            operationId: "rec-agent-1",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        for (const actor of [{ kind: "agent", sessionId: SANDBOX_MANAGER_SESSION_ID }, { kind: "user", provider: USER.provider, subject: USER.subject }]) {
            await expect(readmitWorkflow(h.host, wfId, {
                operation: "readmit", operationId: `readmit-${actor.kind}`, runId, pauseId: "nx-1", reason: "test",
            }, actor)).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        }

        // 5. Direct store boundaries: replaceDraft, publish, startLive, startTest, untrusted createWorkflow all refused.
        const userActor = { kind: "user", provider: USER.provider, subject: USER.subject };
        await expect(h.store.replaceDraft({
            workflowSessionId: wfId,
            expectedRevision: 1,
            yaml: h.loaded.yaml,
            compiled: h.loaded.compiled,
            declaredSemver: "1.0.0",
            actor: userActor,
            operationId: "st-replace-1",
            requestSha256: jsonSha256({ op: "st-replace-1" }),
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.store.publish({
            workflowSessionId: wfId,
            expectedRevision: 1,
            definitionHash: h.loaded.yamlSha256,
            actor: userActor,
            operationId: "st-pub-1",
            requestSha256: jsonSha256({ op: "st-pub-1" }),
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.store.startLive({
            workflowSessionId: wfId,
            definitionHash: h.loaded.yamlSha256,
            operationId: "st-start-1",
            requestSha256: jsonSha256({ op: "st-start-1" }),
            start: {
                runId: randomUUID(),
                mode: "live",
                inputs: {},
                vars: {},
                controllerInstanceId: `session-${wfId}`,
                actor: userActor,
            },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.store.startTest({
            workflowSessionId: wfId,
            expectedRevision: 1,
            definitionHash: h.loaded.yamlSha256,
            operationId: "st-test-1",
            requestSha256: jsonSha256({ op: "st-test-1" }),
            start: {
                runId: randomUUID(),
                mode: "test",
                inputs: {},
                vars: {},
                controllerInstanceId: `wft-${randomUUID()}`,
                actor: userActor,
            },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // 6. Definition attach, copy, save, delete, untrusted start, and rerun boundaries refused.
        await expect(requireSessionDefinitionsWritable(h.host, SANDBOX_MANAGER_SESSION_ID, {
            target: { definitionId: started.definitionId, name: SYSTEM_REF },
            operation: "save_definition",
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(saveSessionWorkflowDefinition(h.host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            name: SYSTEM_REF,
            yaml: h.loaded.yaml,
            expected: null,
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "def-save-1",
            by: "person",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(saveSessionWorkflowDefinition(h.host, {
            ownerSessionId: h.userSessionId,
            name: SYSTEM_REF,
            yaml: h.loaded.yaml,
            expected: null,
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "def-save-reserved-name-1",
            by: "person",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(copySessionPackageWorkflow(h.host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definition: { definitionId: started.definitionId },
            name: "copied-cleanup",
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "def-copy-1",
            by: "person",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(deleteSessionWorkflowDefinition(h.host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definition: { definitionId: started.definitionId },
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "def-del-1",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(startSessionWorkflowDefinition(h.host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definition: { definitionId: started.definitionId },
            inputs: {},
            actor: userActor,
            operationId: "def-untrusted-start-1",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.store.sessionDefinitions.attachPackage({
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            name: SYSTEM_REF,
            yaml: h.loaded.yaml,
            compiled: h.loaded.compiled,
            package: {
                packageId: "untrusted-pkg",
                packageName: "untrusted",
                semver: "1.0.0",
                sha256: h.loaded.yamlSha256,
                cardDigest: h.loaded.cardDigest,
            },
            card: h.loaded.card,
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "def-attach-untrusted-1",
            requestSha256: jsonSha256({ op: "def-attach-untrusted-1" }),
            seenBySession: false,
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(h.store.sessionDefinitions.deleteDefinition({
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definitionId: started.definitionId,
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "def-store-del-1",
            requestSha256: jsonSha256({ op: "def-store-del-1" }),
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // Untrusted store.createDefinition on a marked shell reaches insertRun and is refused with SYSTEM_WORKFLOW_LOCKED.
        const freshMarkedShellId = randomUUID();
        await h.pool.query(
            `SELECT ${h.s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
            [freshMarkedShellId, SANDBOX_MANAGER_SESSION_ID, SYSTEM_REF],
        );
        await expect(h.store.createDefinition({
            workflowSessionId: freshMarkedShellId,
            parentSessionId: SANDBOX_MANAGER_SESSION_ID,
            yaml: h.loaded.yaml,
            compiled: h.loaded.compiled,
            declaredSemver: "1.0.0",
            actor: userActor,
            operationId: "cd-untrusted-1",
            requestSha256: jsonSha256({ op: "cd-untrusted-1" }),
            publish: true,
            start: {
                runId: randomUUID(),
                mode: "live",
                inputs: {},
                vars: {},
                controllerInstanceId: `session-${freshMarkedShellId}`,
                actor: userActor,
            },
            notifyParent: true,
            title: "Workflow: tools-sandbox-cleanup",
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // Forged systemStart under a non-manager parent is refused with SYSTEM_WORKFLOW_LOCKED.
        await expect(createWorkflow(scriptsEnabledHost, {
            workflowSessionId: randomUUID(),
            parentSessionId: h.userSessionId,
            yaml: h.loaded.yaml,
            actor: userActor,
            operationId: "cw-forged-sys-1",
            publish: true,
            start: { inputs: {} },
            systemStart: {
                ref: SYSTEM_REF,
                version: h.loaded.descriptor.version,
                yamlSha256: h.loaded.yamlSha256,
                managerLifetimeId: h.managerLifetimeId,
            },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // Rerun against a marked workflow definition is refused with SYSTEM_WORKFLOW_LOCKED.
        await expect(startSessionWorkflowDefinition(h.host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definition: { definitionId: started.definitionId },
            actor: userActor,
            operationId: "def-rerun-1",
            rerunFrom: { workflowId: wfId, executionId: randomUUID(), mode: "retry" },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // 7. Copied YAML saved under an ordinary user session is an ordinary script: refused at Start with scripts=false.
        const copiedYaml = h.loaded.yaml.replace("name: tools-sandbox-cleanup", "name: copied-cleanup-script");
        const copiedCompiled = compileWorkflow(copiedYaml);
        expect(copiedCompiled.valid).toBe(true);
        const savedCopy = await h.store.sessionDefinitions.save({
            ownerSessionId: h.userSessionId,
            name: "copied-cleanup-script",
            yaml: copiedYaml,
            compiled: copiedCompiled,
            expected: null,
            actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            operationId: "copy-save-1",
            requestSha256: jsonSha256({ op: "copy-save-1" }),
            seenBySession: false,
        });
        await expect(startSessionWorkflowDefinition(h.host, {
            ownerSessionId: h.userSessionId,
            definition: { definitionId: savedCopy.receipt.definitionId },
            inputs: {},
            actor: userActor,
            operationId: "copy-start-1",
        })).rejects.toMatchObject({ code: "WORKFLOW_SCRIPTS_DISABLED" });
    });

    it("refuses MCP workflow tools (update_workflow, send_workflow_input, workflow_definition) while allowing read_workflow", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_mcp");
        const started = await h.startMarkedRun({ makeRunning: true });
        const wfId = started.workflowId;
        const runId = started.runId;

        const mcpHandlers = new Map();
        const fakeMcpServer = {
            registerTool: (name, _spec, handler) => {
                mcpHandlers.set(name, handler);
            },
        };
        registerWorkflowTools(fakeMcpServer, {
            mgmt: h.mgmt,
            workflowCommands: true,
        });

        // read_workflow over MCP is allowed (no new read gate).
        const readRes = await mcpHandlers.get("read_workflow")({ session_id: wfId });
        expect(readRes.isError).toBeUndefined();

        // update_workflow over MCP is refused for every control and replace operation.
        const mcpUpdateCommands = [
            { operation: "pause", operation_id: "mcp-pause-1", run_id: runId },
            { operation: "resume", operation_id: "mcp-resume-1", run_id: runId },
            { operation: "stop", operation_id: "mcp-stop-1", run_id: runId, grace_seconds: 15 },
            { operation: "cancel", operation_id: "mcp-cancel-1", run_id: runId },
            { operation: "set_vars", operation_id: "mcp-setvars-1", run_id: runId, set: { k: "v" }, delete: [], expected_kv_revision: 1 },
            { operation: "replace_definition", operation_id: "mcp-replace-1", expected_revision: 1, yaml: SIMPLE_WAIT_YAML },
        ];
        for (const command of mcpUpdateCommands) {
            const res = await mcpHandlers.get("update_workflow")({ session_id: wfId, command });
            expect(res.isError, `MCP update_workflow ${command.operation}`).toBe(true);
            const parsed = JSON.parse(res.content[0].text);
            expect(parsed.code, `MCP update_workflow ${command.operation}`).toBe(SYSTEM_WORKFLOW_LOCKED);
            expect(parsed.status, `MCP update_workflow ${command.operation}`).toBe(403);
        }

        // send_workflow_input over MCP: Cleanup workflow has no receive contract (UNSUPPORTED_CONTRACT),
        // and on a marked workflow declaring a receive contract, MCP reaches store.acceptInput -> SYSTEM_WORKFLOW_LOCKED.
        const mcpInputCleanupRes = await mcpHandlers.get("send_workflow_input")({
            session_id: wfId,
            run_id: runId,
            contract: "Ping@1",
            payload: {},
            operation_id: "mcp-input-cleanup-1",
        });
        expect(mcpInputCleanupRes.isError).toBe(true);
        expect(JSON.parse(mcpInputCleanupRes.content[0].text).code).toBe("UNSUPPORTED_CONTRACT");

        const mcpRecvCompiled = compileWorkflow(MARKED_RECEIVE_YAML);
        expect(mcpRecvCompiled.valid).toBe(true);
        const mcpRecvWfId = randomUUID();
        const mcpRecvRunId = randomUUID();
        await h.pool.query(
            `SELECT ${h.s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
            [mcpRecvWfId, SANDBOX_MANAGER_SESSION_ID, "pilotswarm/mcp-receive-test"],
        );
        await h.pool.query(
            `INSERT INTO ${h.s}.workflow_definitions
                (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
                 published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
             VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', 'published', 1, 1, $3, $4, now(), TRUE)`,
            [mcpRecvWfId, SANDBOX_MANAGER_SESSION_ID, mcpRecvCompiled.yamlSha256, mcpRecvCompiled.irSha256],
        );
        await h.pool.query(
            `INSERT INTO ${h.s}.workflow_revisions
                (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
             VALUES ($1, 1, $2, $3, TRUE, '[]', 'mcp-marked-receive', '1.0.0', $4, $5, '{"kind":"system"}')`,
            [mcpRecvWfId, MARKED_RECEIVE_YAML, mcpRecvCompiled.yamlSha256, canonicalJson(mcpRecvCompiled.ir), mcpRecvCompiled.irSha256],
        );
        await h.pool.query(
            `INSERT INTO ${h.s}.workflow_runs
                (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                 controller_instance_id, status, start_operation_id, kv, kv_revision,
                 system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
             VALUES ($1, $2, 'live', 1, $3, $4, '{}', $5, 'running', $6, '{}', 1,
                     'pilotswarm/mcp-receive-test', '1.0.0', $3, $7)`,
            [mcpRecvRunId, mcpRecvWfId, mcpRecvCompiled.yamlSha256, mcpRecvCompiled.irSha256, `session-${mcpRecvWfId}`, `op-${mcpRecvRunId}`, h.managerLifetimeId],
        );
        const mcpInputRes = await mcpHandlers.get("send_workflow_input")({
            session_id: mcpRecvWfId,
            run_id: mcpRecvRunId,
            contract: "Ping@1",
            payload: {},
            operation_id: "mcp-input-1",
        });
        expect(mcpInputRes.isError).toBe(true);
        expect(JSON.parse(mcpInputRes.content[0].text).code).toBe(SYSTEM_WORKFLOW_LOCKED);

        // workflow_definition save/start/copy/delete over MCP on the Sandbox Manager are refused.
        const mcpDefCalls = [
            { operation: "save", owner_session_id: SANDBOX_MANAGER_SESSION_ID, name: SYSTEM_REF, yaml: SIMPLE_WAIT_YAML, operation_id: "mcp-def-save-1" },
            { operation: "start", owner_session_id: SANDBOX_MANAGER_SESSION_ID, definition_id: started.definitionId, operation_id: "mcp-def-start-1", workspace: "none" },
            { operation: "copy", owner_session_id: SANDBOX_MANAGER_SESSION_ID, definition_id: started.definitionId, name: "mcp-copy", operation_id: "mcp-def-copy-1" },
            { operation: "delete", owner_session_id: SANDBOX_MANAGER_SESSION_ID, definition_id: started.definitionId, operation_id: "mcp-def-del-1" },
        ];
        for (const args of mcpDefCalls) {
            const res = await mcpHandlers.get("workflow_definition")(args);
            expect(res.isError, `MCP workflow_definition ${args.operation}`).toBe(true);
            expect(JSON.parse(res.content[0].text).code, `MCP workflow_definition ${args.operation}`).toBe(SYSTEM_WORKFLOW_LOCKED);
        }
    });

    it("enforces portal-attested admin via PortalRuntime -> NodeSdkTransport (review3 fix (d)) and refuses non-admin and unattested callers", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_portal");
        const started = await h.startMarkedRun({ makeRunning: true });
        const wfId = started.workflowId;
        const runId = started.runId;

        // 1. Principal-carrying caller outside the portal (direct management-client) refused even with forged admin flags.
        await expect(h.mgmt.updateWorkflow(
            wfId,
            {
                operation: "pause",
                operation_id: "ext-forged-pause-1",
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

        // 2. Direct NodeSdkTransport without the 4th host-attestation argument is refused even with forged options/principal.
        await expect(h.runtime.transport.updateWorkflow(
            wfId,
            { operation: "cancel", operation_id: "transport-forged-cancel-1", run_id: runId, portalAdmin: true },
            { principal: { ...ADMIN, admin: true, role: "admin" }, portalAdmin: true, admin: true },
        )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED, status: 403 });

        // 3. Non-admin person over real HTTP portal route (even with forged portalAdmin/hostAttestation in body) is refused.
        const nonAdminResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "user" },
            body: JSON.stringify({
                command: { operation: "pause", operation_id: "http-user-pause-1", run_id: runId, portalAdmin: true },
                portalAdmin: true,
                hostAttestation: { portalAdmin: true },
            }),
        });
        expect([403, 404]).toContain(nonAdminResp.status);

        // 4. Portal-attested admin over real HTTP route -> PortalRuntime -> NodeSdkTransport -> management-client:
        //    pause and resume succeed without writing a hold.
        const pauseResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({ command: { operation: "pause", operation_id: "http-admin-pause-1", run_id: runId } }),
        });
        expect(pauseResp.status).toBe(200);
        expect((await pauseResp.json()).result.status).toBe("paused");
        expect((await h.catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold).toBeNull();

        const resumeResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({ command: { operation: "resume", operation_id: "http-admin-resume-1", run_id: runId } }),
        });
        expect(resumeResp.status).toBe(200);
        expect((await resumeResp.json()).result.status).toBe("running");

        // Portal admin is STILL refused on non-allowed operations (set_vars, replace_definition).
        const setVarsResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({
                command: {
                    operation: "set_vars",
                    operation_id: "http-admin-setvars-1",
                    run_id: runId,
                    set: { x: 1 },
                    delete: [],
                    expected_kv_revision: 1,
                },
            }),
        });
        expect(setVarsResp.status).toBe(403);
        const setVarsBody = await setVarsResp.json();
        expect(setVarsBody.error?.code ?? setVarsBody.code).toBe(SYSTEM_WORKFLOW_LOCKED);

        const replaceResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({
                command: {
                    operation: "replace_definition",
                    operation_id: "http-admin-replace-1",
                    expected_revision: 1,
                    yaml: SIMPLE_WAIT_YAML,
                },
            }),
        });
        expect(replaceResp.status).toBe(403);
        const replaceBody = await replaceResp.json();
        expect(replaceBody.error?.code ?? replaceBody.code).toBe(SYSTEM_WORKFLOW_LOCKED);

        // Portal admin stop and cancel succeed and write durable hold with NO actor name.
        const stopResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({ command: { operation: "stop", operation_id: "http-admin-stop-1", run_id: runId, grace_seconds: 30 } }),
        });
        expect(stopResp.status).toBe(200);
        const holdAfterStop = (await h.catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold;
        expect(holdAfterStop?.kind).toBe("stop");
        expect(Object.keys(holdAfterStop).sort()).toEqual(["at", "kind", "lifetimeId", "runId"]);
        expect(JSON.stringify(holdAfterStop)).not.toContain(ADMIN.subject);
        expect(JSON.stringify(holdAfterStop)).not.toContain(ADMIN.displayName);

        const cancelResp = await fetch(`${h.httpOrigin}/api/v1/sessions/${wfId}/workflow/commands`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-test-role": "admin" },
            body: JSON.stringify({ command: { operation: "cancel", operation_id: "http-admin-cancel-1", run_id: runId } }),
        });
        expect(cancelResp.status).toBe(200);
        expect((await cancelResp.json()).result.status).toBe("cancelled");
        const holdAfterCancel = (await h.catalog.readSystemWorkflowControl(SYSTEM_REF))?.hold;
        expect(holdAfterCancel?.kind).toBe("cancel");
    });

    it("refuses raw commands before queueing on a live Cleanup run and keeps the real Duroxide controller healthy (D7)", { timeout: TIMEOUT }, async () => {
        const env = createTestEnv("tsbx_live_d7");
        await env.ready();
        const pool = new pg.Pool(pgPoolConfig(env.store));
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const store = catalog.workflowStore();
        const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        const duroxideClient = new Client(provider);
        const duroxideRuntime = new Runtime(provider, {
            dispatcherPollIntervalMs: 10,
            logLevel: "error",
            workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] },
        });

        let passCalls = 0;
        const activities = new Map();
        const registrar = {
            registerActivity: (name, fn) => {
                activities.set(name, fn);
                duroxideRuntime.registerActivity(name, fn);
            },
            registerOrchestrationVersioned: (name, version, fn) =>
                duroxideRuntime.registerOrchestrationVersioned(name, version, fn),
        };
        registerWorkflow(registrar, {
            store,
            catalog,
            enabled: () => false, // Scripts disabled: marked pass runs in-process.
            resolveToolBinding: async () => null,
            openToolExecutor: async () => { throw new Error("no tool executor for marked pass"); },
            authorizeParentNotification: async () => false,
            notifyParent: async () => ({ delivered: false }),
            deleteSession: async (id) => catalog.softDeleteSession(id),
            systemWorkflowPassHandlers: {
                [SYSTEM_REF]: async () => {
                    passCalls += 1;
                    return {
                        outcome: "idle",
                        output: {
                            at: new Date().toISOString(),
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
                    };
                },
            },
        });
        await duroxideRuntime.start();

        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        await mgmt.start();

        // Spy on duroxide enqueueEvent / raiseEvent through management client so we prove ZERO events are queued.
        const rawEnqueues = [];
        const origMgmtDuroxide = mgmt._duroxideClient;
        const spyDuroxide = new Proxy(origMgmtDuroxide, {
            get(target, prop, receiver) {
                if (prop === "enqueueEvent") {
                    return async (...args) => {
                        rawEnqueues.push({ kind: "enqueueEvent", args });
                        return target.enqueueEvent(...args);
                    };
                }
                if (prop === "raiseEvent") {
                    return async (...args) => {
                        rawEnqueues.push({ kind: "raiseEvent", args });
                        return target.raiseEvent(...args);
                    };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === "function" ? val.bind(target) : val;
            },
        });
        mgmt._duroxideClient = spyDuroxide;

        cleanups.push(async () => {
            await duroxideRuntime.shutdown(1_000).catch(() => {});
            await mgmt.stop().catch(() => {});
            await catalog.close().catch(() => {});
            await pool.end().catch(() => {});
            await env.cleanup().catch(() => {});
        });

        const s = qId(env.cmsSchema);
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, 'pilotswarm', NULL, NULL, NULL, NULL)`,
            [ROOT_SESSION_ID],
        );
        await pool.query(
            `SELECT ${s}.cms_create_session($1, NULL, NULL, $2, TRUE, $3, NULL, NULL, NULL, NULL)`,
            [SANDBOX_MANAGER_SESSION_ID, ROOT_SESSION_ID, SANDBOX_MANAGER_AGENT_ID],
        );
        const lifetimeId = (await pool.query(
            `SELECT lifetime_id FROM ${s}.sessions WHERE session_id = $1`,
            [SANDBOX_MANAGER_SESSION_ID],
        )).rows[0].lifetime_id;

        const loaded = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);
        const attached = await store.sessionDefinitions.attachPackage({
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            name: SYSTEM_REF,
            yaml: loaded.yaml,
            compiled: loaded.compiled,
            package: {
                packageId: "sdk-mgmt",
                packageName: "pilotswarm",
                semver: loaded.descriptor.version,
                sha256: loaded.yamlSha256,
                cardDigest: loaded.cardDigest,
            },
            card: loaded.card,
            actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
            operationId: "op-attach-live-d7",
            requestSha256: jsonSha256({ op: "attach-live-d7", sha: loaded.yamlSha256 }),
            seenBySession: false,
            internalSystemAttach: { marker: SYSTEM_REF, managerSessionId: SANDBOX_MANAGER_SESSION_ID },
        });

        const host = { catalog, store, duroxideClient, scripts: false };
        const started = await startSessionWorkflowDefinition(host, {
            ownerSessionId: SANDBOX_MANAGER_SESSION_ID,
            definition: { definitionId: attached.receipt.definitionId },
            revision: attached.receipt.revision,
            inputs: {},
            actor: { kind: "system", name: SANDBOX_MANAGER_AGENT_ID },
            operationId: `tools-sandbox-cleanup:${lifetimeId}:live-d7`,
            key: `tools-sandbox-cleanup:${lifetimeId}:live-d7`,
            systemStart: {
                ref: SYSTEM_REF,
                version: loaded.descriptor.version,
                yamlSha256: loaded.yamlSha256,
                managerLifetimeId: lifetimeId,
            },
        });

        // Wait until the real controller begins, executes the in-process SDK pass once, and enters its wait state.
        await until(async () => {
            const run = await store.readRun(started.runId);
            return passCalls >= 1 && run?.status === "running" ? run : null;
        }, "marked Cleanup run to execute first pass and stay running");

        const runBefore = await store.readRun(started.runId);
        const controllerStatusBefore = await duroxideClient.getStatus(runBefore.controllerInstanceId);
        expect(controllerStatusBefore.status).toBe("Running");

        // 1. Every raw ingress path targeting the active marked run is refused BEFORE queueing.
        await expect(mgmt.sendCommand(started.workflowId, {
            cmd: "cancel", id: "raw-cancel-d7", args: { reason: "raw cancel" },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(mgmt.sendCommand(started.workflowId, {
            cmd: "done", id: "raw-done-d7", args: { reason: "raw done" },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(mgmt.sendCommand(started.workflowId, {
            cmd: "delete", id: "raw-delete-d7", args: { reason: "raw delete" },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(mgmt.sendAnswer(started.workflowId, "raw answer"))
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        await expect(mgmt.cancelPendingMessage(started.workflowId, ["client-msg-1"]))
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        let beforeSendCalled = false;
        await expect(enqueueGuardedSessionEvent({
            duroxideClient: spyDuroxide,
            markerReader: store,
            instanceId: `session-${started.workflowId}`,
            queueName: "messages",
            payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: "direct-enq-1" }),
            sessionId: started.workflowId,
            beforeSend: () => { beforeSendCalled = true; },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        expect(beforeSendCalled).toBe(false);

        await expect(enqueueGuardedSessionEvent({
            mode: "raise",
            duroxideClient: spyDuroxide,
            markerReader: store,
            instanceId: `wft-${started.runId}`,
            eventName: "cancel",
            payload: { reason: "raw raise" },
            beforeSend: () => { beforeSendCalled = true; },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        expect(beforeSendCalled).toBe(false);

        // Zero events reached Duroxide.
        expect(rawEnqueues).toHaveLength(0);

        // Wait briefly and confirm the real Duroxide controller is STILL Running and healthy (D7).
        await new Promise((resolve) => setTimeout(resolve, 300));
        const controllerStatusAfter = await duroxideClient.getStatus(runBefore.controllerInstanceId);
        expect(controllerStatusAfter.status).toBe("Running");
        const runAfter = await store.readRun(started.runId);
        expect(runAfter?.status).toBe("running");

        // 2. Controller cancel activity defense-in-depth: refuses active marked run, reconciles already-ended marked run.
        const cancelActivity = activities.get("workflow.cancel");
        expect(cancelActivity).toBeTypeOf("function");
        await expect(cancelActivity(
            { getClient: () => duroxideClient },
            { runId: started.runId, command: "cancel", reason: "bypass", requestedBy: null },
        )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // After a stored portal-admin cancel, workflow.cancel reconciles the stored end cleanly (`elsewhere: true`).
        await store.recordRunCancelRequest({
            workflowSessionId: started.workflowId,
            runId: started.runId,
            operationId: "admin-cancel-d7",
            requestSha256: jsonSha256({ kind: "cancel", runId: started.runId, reason: "Admin cancel" }),
            reason: "Admin cancel",
            requestedBy: null,
            actor: { kind: "user", provider: ADMIN.provider, subject: ADMIN.subject, admin: true },
        });
        const reconciled = await cancelActivity(
            { getClient: () => duroxideClient },
            { runId: started.runId, command: "cancel", reason: "Admin cancel", requestedBy: null },
        );
        expect(reconciled).toMatchObject({ runId: started.runId, status: "cancelled", elsewhere: true });
    });

    it("leaves no session.end_requested mark when _sendLifecycleCommand refuses a lifecycle command on a marked target (T28 D2)", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_d2");
        const started = await h.startMarkedRun({ makeRunning: true });

        // Sub-check A: complete marked workflow (has workflow_definitions + active run).
        await expect(h.mgmt.cancelSession(started.workflowId, "should refuse"))
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        await expect(h.mgmt.completeSession(started.workflowId, "should refuse", { wait: false }))
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        const marksOnFull = await h.catalog.getSessionEvents(started.workflowId, 0, 50, [SESSION_END_REQUESTED_EVENT]);
        expect(marksOnFull, "refused cancel/complete on full marked workflow must leave no end mark").toHaveLength(0);

        // Sub-check B (T28 D2): marked workflow shell without a workflow_definitions row, where
        // applyOperatorCommandToWorkflow returns { action: "enqueue" } and _sendLifecycleCommand falls
        // through to recordSessionEndRequested before sendCommand's guard rejects with SYSTEM_WORKFLOW_LOCKED.
        const shellOnlyId = randomUUID();
        await h.pool.query(
            `SELECT ${h.s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
            [shellOnlyId, SANDBOX_MANAGER_SESSION_ID, SYSTEM_REF],
        );
        await h.pool.query(
            `UPDATE ${h.s}.sessions SET state = 'running', orchestration_id = $2 WHERE session_id = $1`,
            [shellOnlyId, `session-${shellOnlyId}`],
        );
        h.orchStatuses.set(`session-${shellOnlyId}`, { status: "Running" });

        await expect(h.mgmt.cancelSession(shellOnlyId, "refused shell cancel"))
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        await expect(h.mgmt.completeSession(shellOnlyId, "refused shell done", { wait: false }))
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        const marksOnShell = await h.catalog.getSessionEvents(shellOnlyId, 0, 50, [SESSION_END_REQUESTED_EVENT]);
        expect(marksOnShell, "T28 D2: refused _sendLifecycleCommand must not write session.end_requested before sendCommand guard").toHaveLength(0);
    });

    it("refuses generic session bridges and soft delete while active, allows soft delete after end, and lets manager archive cascade cancel active runs without delete guard firing (review3 fix (a))", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_guard");
        const started = await h.startMarkedRun({ makeRunning: true });
        const wfId = started.workflowId;
        const runId = started.runId;

        // 1. Generic session bridges (operator & management-client) refused while active.
        for (const cmd of ["cancel", "done", "delete"]) {
            await expect(applyOperatorCommandToWorkflow(
                { store: h.store, duroxideClient: h.host.duroxideClient },
                { targetSessionId: wfId, command: { type: "cmd", cmd, id: `op-${cmd}-1`, args: { reason: `op ${cmd}` } } },
            )).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        }
        await expect(h.mgmt.cancelSession(wfId, "generic cancel")).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        await expect(h.mgmt.completeSession(wfId, "generic done", { wait: false })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        await expect(h.mgmt.deleteSession(wfId, "generic delete")).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // 2. Direct soft delete of the marked Workflow session is refused while running and while paused.
        await expectSqlState(
            h.pool.query(`SELECT ${h.s}.cms_soft_delete_session($1)`, [wfId]),
            "23514",
            /SYSTEM_WORKFLOW_LOCKED/,
        );
        await expectSqlState(
            h.pool.query(`UPDATE ${h.s}.sessions SET deleted_at = now() WHERE session_id = $1`, [wfId]),
            "23514",
            /SYSTEM_WORKFLOW_LOCKED/,
        );

        // Pause via portal admin, confirm soft delete is STILL refused while paused.
        await h.runtime.call(
            "updateWorkflow",
            { sessionId: wfId, command: { operation: "pause", operation_id: "guard-pause-1", run_id: runId } },
            auth(ADMIN, "admin"),
        );
        await expectSqlState(
            h.pool.query(`SELECT ${h.s}.cms_soft_delete_session($1)`, [wfId]),
            "23514",
            /SYSTEM_WORKFLOW_LOCKED/,
        );

        // 3. Direct owner_cascade policyActor on recordSessionCommand allows cancel (refuses done and delete).
        await expect(h.store.recordSessionCommand({
            workflowSessionId: wfId,
            operationId: "owner-cascade-done-1",
            requestSha256: jsonSha256({ kind: "session-done", reason: "Owner done" }),
            command: "done",
            reason: "Owner done",
            requestedBy: SANDBOX_MANAGER_SESSION_ID,
            policyActor: { kind: "owner_cascade", ownerSessionId: SANDBOX_MANAGER_SESSION_ID },
        })).rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        const ownerCancel = await h.store.recordSessionCommand({
            workflowSessionId: wfId,
            operationId: "owner-cascade-cancel-1",
            requestSha256: jsonSha256({ kind: "session-cancel", reason: "Owner ended" }),
            command: "cancel",
            reason: "Owner ended",
            requestedBy: SANDBOX_MANAGER_SESSION_ID,
            policyActor: { kind: "owner_cascade", ownerSessionId: SANDBOX_MANAGER_SESSION_ID },
        });
        expect(ownerCancel.receipt.status).toBe("cancelled");

        // 4. After the marked run ends, soft delete of the marked Workflow session SUCCEEDS.
        await h.pool.query(`SELECT ${h.s}.cms_soft_delete_session($1)`, [wfId]);
        const { rows: deletedRows } = await h.pool.query(
            `SELECT deleted_at FROM ${h.s}.sessions WHERE session_id = $1`,
            [wfId],
        );
        expect(deletedRows[0].deleted_at).not.toBeNull();

        // 5. Review3 fix (a): manager archive (cms_archive_system_session_for_restart) cancels an active
        //    running Cleanup run BEFORE soft-deleting its marked Workflow session, so the delete guard does NOT fire.
        const runningForArchive = await h.startMarkedRun({ makeRunning: true });
        await h.pool.query(
            `SELECT ${h.s}.cms_archive_system_session_for_restart($1, 'cancelled', 'manager restart')`,
            [SANDBOX_MANAGER_SESSION_ID],
        );

        const archivedRun = await h.store.readRun(runningForArchive.runId);
        expect(archivedRun?.status).toBe("cancelled");
        expect(archivedRun?.finishedAt).not.toBeNull();
        const { rows: wfAfterArchive } = await h.pool.query(
            `SELECT deleted_at FROM ${h.s}.sessions WHERE session_id = $1`,
            [runningForArchive.workflowId],
        );
        expect(wfAfterArchive[0].deleted_at).not.toBeNull();

        // 6. Review3 fix (a) also holds for a PAUSED Cleanup run when a recreated manager lifetime is archived.
        await h.pool.query(
            `SELECT ${h.s}.cms_create_session($1, NULL, NULL, $2, TRUE, $3, NULL, NULL, NULL, NULL)`,
            [SANDBOX_MANAGER_SESSION_ID, ROOT_SESSION_ID, SANDBOX_MANAGER_AGENT_ID],
        );
        const pausedForArchive = await h.startMarkedRun({ makeRunning: true });
        await h.runtime.call(
            "updateWorkflow",
            { sessionId: pausedForArchive.workflowId, command: { operation: "pause", operation_id: "arch-pause-1", run_id: pausedForArchive.runId } },
            auth(ADMIN, "admin"),
        );
        await h.pool.query(
            `SELECT ${h.s}.cms_archive_system_session_for_restart($1, 'failed', 'manager hard restart')`,
            [SANDBOX_MANAGER_SESSION_ID],
        );
        const archivedPausedRun = await h.store.readRun(pausedForArchive.runId);
        expect(archivedPausedRun?.status).toBe("cancelled");
        const { rows: pausedWfAfterArchive } = await h.pool.query(
            `SELECT deleted_at FROM ${h.s}.sessions WHERE session_id = $1`,
            [pausedForArchive.workflowId],
        );
        expect(pausedWfAfterArchive[0].deleted_at).not.toBeNull();
    });

    it("owner-ended manager orchestration cascade through applySessionCommandToWorkflow succeeds after the run ends (T07-T09 D6)", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_d6");
        const started = await h.startMarkedRun({ makeRunning: true });

        // Manager session transitions to a terminal state ('cancelled'): DB trigger workflow_on_owner_session_ended
        // cancels the active marked run WITHOUT soft-deleting the marked Workflow session row (deleted_at stays NULL).
        await h.pool.query(
            `UPDATE ${h.s}.sessions SET state = 'cancelled', updated_at = now() WHERE session_id = $1`,
            [SANDBOX_MANAGER_SESSION_ID],
        );
        const endedRun = await h.store.readRun(started.runId);
        expect(endedRun?.status).toBe("cancelled");

        // Now the manager's orchestration cascade (orchestration/agents.ts -> sendCommandToSession ->
        // workflowChildCommandApplied -> applySessionCommandToWorkflow -> store.recordSessionCommand)
        // delivers the owner-ended cancel cascade to its child Workflow session.
        const cascaded = await applySessionCommandToWorkflow(
            { store: h.store, duroxideClient: h.host.duroxideClient },
            {
                callerInstanceId: `session-${SANDBOX_MANAGER_SESSION_ID}`,
                targetSessionId: started.workflowId,
                command: {
                    type: "cmd",
                    cmd: "cancel",
                    id: "cancel-cascade-after-end-1",
                    args: { reason: "Parent session cancelling" },
                    requestedBy: SANDBOX_MANAGER_SESSION_ID,
                },
            },
        );
        expect(cascaded.action).toBe("applied");
    });

    it("ensures no custom payload, status result, hold, notice, or failure text holds an id or an actor name", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_payloads");
        const started = await h.startMarkedRun({ makeRunning: true });

        // Write a portal-admin stop hold and seed a dirty cleanup queue row with embedded UUIDs, sandbox/alloc/worker ids, and actor names.
        await h.runtime.call(
            "updateWorkflow",
            { sessionId: started.workflowId, command: { operation: "stop", operation_id: "pay-stop-1", run_id: started.runId, grace_seconds: 15 } },
            auth(ADMIN, "admin"),
        );

        const secretSandboxId = `sbx-${randomUUID()}`;
        const secretAllocId = `alloc-${randomUUID()}`;
        const secretWorkerId = `worker-west-${randomUUID().slice(0, 8)}`;
        const dirtyActor = "bob.secret@contoso.com";
        const dirtyErrorCode = `CUSTOM_${randomUUID().slice(0, 8)}_BY_${dirtyActor}`;
        const dirtyErrorMsg = `Actor ${dirtyActor} failed sandbox ${secretSandboxId} alloc ${secretAllocId} session ${started.workflowId} run ${started.runId} on ${secretWorkerId}`;

        await h.pool.query(
            `INSERT INTO ${h.s}.tools_sandbox_cleanup
                (scope, sandbox_id, allocation_id, provider_id, release_payload, status, attempts,
                 last_error_code, last_error_message, created_at, updated_at)
             VALUES ('resource', $1, $2, 'aks', '{}'::jsonb, 'pending', 3, $3, $4, now() - interval '10 minutes', now())`,
            [secretSandboxId, secretAllocId, dirtyErrorCode, dirtyErrorMsg],
        );

        await h.catalog.workerHeartbeat({
            workerNodeId: secretWorkerId,
            pool: "default",
            phase: "ready",
            owner: { provider: "aad", subject: dirtyActor },
            info: { capabilities: { [WORKER_CAPABILITY_TOOLS_SANDBOX_PROVIDERS_KEY]: ["aks"] } },
        });

        const forbiddenTokens = [
            started.workflowId,
            started.runId,
            SANDBOX_MANAGER_SESSION_ID,
            h.managerLifetimeId,
            secretSandboxId,
            secretAllocId,
            secretWorkerId,
            ADMIN.subject,
            ADMIN.email,
            ADMIN.displayName,
            USER.subject,
            USER.email,
            USER.displayName,
            dirtyActor,
            "bob.secret",
            "contoso.com",
        ];

        const warnings = [];
        const statusTool = createToolsSandboxCleanupStatusTool({
            catalog: h.catalog,
            readLatestMarkedRun: async () => {
                const run = await h.store.readRun(started.runId);
                return run ? {
                    status: run.status,
                    pausedFrom: run.pausedFrom,
                    version: run.systemVersion ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
                    startedAt: run.createdAt,
                    controllerInstanceId: run.controllerInstanceId,
                    managerLifetimeId: run.systemManagerLifetimeId,
                } : null;
            },
            getControllerStatus: async () => ({ status: "Running" }),
            log: (line) => warnings.push(line),
        });

        // 1. Manager status payload carries only counts, ages, and sanitized codes (unknown -> OTHER).
        const statusResult = await statusTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID });
        expect(statusResult.action).toBe("none");
        expect(statusResult.hold?.kind).toBe("stop");
        expect(statusResult.queue.pending).toBe(1);
        expect(statusResult.queue.openOver5m).toBe(1);
        expect(statusResult.queue.topErrorCodes).toEqual([{ code: "OTHER", count: 1 }]);
        assertNoLeakedIdsOrActors(statusResult, forbiddenTokens);
        for (const line of warnings) {
            assertNoLeakedIdsOrActors(line, forbiddenTokens);
        }

        // 2. Non-manager status failure carries SANDBOX_MANAGER_ONLY and zero ids/actors.
        let statusErr = null;
        try {
            await statusTool.handler({}, { durableSessionId: h.userSessionId });
        } catch (err) {
            statusErr = err;
        }
        expect(statusErr).not.toBeNull();
        expect(statusErr.code).toBe("SANDBOX_MANAGER_ONLY");
        assertNoLeakedIdsOrActors({ code: statusErr.code, message: statusErr.message }, [...forbiddenTokens, h.userSessionId]);

        // 3. Sanitizer across every allowlisted code + dirty unclassified errors leaks zero ids/actors.
        for (const code of TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES) {
            const sanitized = sanitizeToolsSandboxCleanupError(Object.assign(new Error(dirtyErrorMsg), { code }));
            expect(sanitized.code).toBe(code);
            assertNoLeakedIdsOrActors(sanitized, forbiddenTokens);
        }
        const unknownSanitized = sanitizeToolsSandboxCleanupError(Object.assign(new Error(dirtyErrorMsg), { code: dirtyErrorCode }));
        expect(unknownSanitized.code).toBe("OTHER");
        assertNoLeakedIdsOrActors(unknownSanitized, forbiddenTokens);

        // 4. Scoped run-end notice and notifyParent payload carry zero ids/actors.
        const dirtyNotice = systemWorkflowRunEndNotice({
            status: "failed",
            outcome: `failed:${started.runId}:${dirtyActor}`,
            errorCode: dirtyErrorCode,
        });
        expect(dirtyNotice).toBe("[SANDBOX_CLEANUP_RUN_ENDED outcome=failed reason=OTHER]");
        assertNoLeakedIdsOrActors(dirtyNotice, forbiddenTokens);

        const enqueuedNotices = [];
        const noticeClient = {
            getStatus: async () => ({ status: "Running" }),
            enqueueEvent: async (id, queue, payload) => { enqueuedNotices.push({ id, queue, payload }); },
        };
        const noticeActivities = new Map();
        registerWorkflow({
            registerActivity: (name, fn) => noticeActivities.set(name, fn),
            registerOrchestrationVersioned: () => {},
        }, {
            store: h.store,
            catalog: h.catalog,
            enabled: () => false,
            resolveToolBinding: async () => null,
            openToolExecutor: async () => { throw new Error("unused"); },
            authorizeParentNotification: async () => true,
            notifyParent: workflowParentNotifier(noticeClient),
            deleteSession: async (id) => h.catalog.softDeleteSession(id),
        });
        await h.pool.query(
            `UPDATE ${h.s}.workflow_runs
                SET status = 'failed', terminal_outcome = 'failed', finished_at = now(),
                    terminal_error = $2
              WHERE run_id = $1`,
            [started.runId, JSON.stringify({ code: dirtyErrorCode, message: dirtyErrorMsg })],
        );
        await noticeActivities.get("workflow.notifyParent")({ getClient: () => noticeClient }, { runId: started.runId });
        expect(enqueuedNotices).toHaveLength(1);
        assertNoLeakedIdsOrActors(enqueuedNotices[0].payload, forbiddenTokens);

        // 5. Policy refusal reasons carry zero ids/actors.
        for (const operation of SYSTEM_WORKFLOW_POLICY_OPERATIONS) {
            if (operation === "read") continue;
            const decision = systemWorkflowPolicy({
                marker: SYSTEM_REF,
                operation,
                actor: { kind: "user", provider: USER.provider, subject: USER.subject },
            });
            expect(decision.allowed).toBe(false);
            assertNoLeakedIdsOrActors(decision, forbiddenTokens);
        }
    });

    it("gives the Sandbox Manager no Workflow tools, refuses enable_workflows, and prevents later tiers from shadowing sandbox-manager", { timeout: TIMEOUT }, async () => {
        const h = await createPortalHarness("tsbx_mgr_tools");
        const started = await h.startMarkedRun({ makeRunning: true });

        // 1. Both hasWorkflows branches skip the marked definition and marked child run.
        expect(await h.store.sessionDefinitions.hasWorkflows(SANDBOX_MANAGER_SESSION_ID)).toBe(false);

        // 2. [WORKFLOW_UPDATE trigger ignores marked runs and [SANDBOX_CLEANUP_RUN_ENDED ...].
        expect(await promptsHaveUnmarkedWorkflowUpdate([
            `[WORKFLOW_UPDATE from=${started.workflowId} run=${started.runId} type=ended status=failed]`,
            "[SANDBOX_CLEANUP_RUN_ENDED outcome=failed reason=OTHER]",
        ], h.store)).toBe(false);

        // 3. SessionManager gives sandbox-manager zero Workflow tools and refuses enable_workflows.
        const dir = mkdtempSync(join(tmpdir(), "ps-t24-mgr-"));
        cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

        const row = {
            sessionId: SANDBOX_MANAGER_SESSION_ID,
            owner: null,
            isSystem: true,
            parentSessionId: ROOT_SESSION_ID,
            rootSessionId: ROOT_SESSION_ID,
            agentId: SANDBOX_MANAGER_AGENT_ID,
        };
        let capState = { revision: 1, selections: [], workflows: true };
        const capSaves = [];
        const manager = new SessionManager(undefined, null, {
            frameworkBasePrompt: "base",
            nativeSubagents: "off",
            getCapabilitySources: () => [],
        }, dir);
        manager.workflowScriptsEnabled = true;
        manager.setSessionCatalog({
            // The parent is there too: a session with a parent that is not runs nothing.
            getSession: async (id) => (id === row.sessionId ? row : id === ROOT_SESSION_ID ? { sessionId: id, isSystem: true, owner: null, parentSessionId: null } : null),
            getUserRole: async () => ({ role: "user", seenAt: new Date() }),
            recordEvents: async () => {},
            getSessionCapabilities: async () => structuredClone(capState),
            saveSessionCapabilities: async (_id, expected, next) => {
                capSaves.push(structuredClone(next));
                if (capState.revision !== expected) return false;
                capState = structuredClone(next);
                return true;
            },
        });
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
        const openedConfigs = [];
        manager.ensureClient = async () => ({
            createSession: async (config) => {
                mkdirSync(join(dir, config.sessionId), { recursive: true });
                openedConfigs.push(config);
                return {
                    sessionId: config.sessionId,
                    disconnect: vi.fn(async () => {}),
                    registerTools: vi.fn(),
                    rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
                };
            },
            resumeSession: async (_id, config) => {
                openedConfigs.push(config);
                return {
                    sessionId: config.sessionId,
                    disconnect: vi.fn(async () => {}),
                    registerTools: vi.fn(),
                    rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
                };
            },
            deleteSession: async () => {},
        });
        cleanups.push(async () => {
            for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        });

        const session = await manager.getOrCreate(SANDBOX_MANAGER_SESSION_ID, {
            model: "gpt-test",
            agentIdentity: SANDBOX_MANAGER_AGENT_ID,
            boundAgentName: SANDBOX_MANAGER_AGENT_ID,
            workflowMilestoneTurn: true,
            workflowContextTrigger: "lasting",
            workflowContextOwnsCheck: async () => true,
        }, { turnIndex: 0 });

        const toolNames = openedConfigs.at(-1).tools.map((t) => t.name);
        expect(session.config.workflowContext).toBe("none");
        expect(toolNames).not.toContain("enable_workflows");
        for (const wfTool of WORKFLOW_TOOLS) {
            expect(toolNames, `sandbox-manager must not get ${wfTool}`).not.toContain(wfTool);
        }
        await expect(session.config.capabilityServices.enableWorkflows())
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });
        expect(capSaves).toHaveLength(0);

        // 4. ManagedSession directly refuses enable_workflows tool call for sandbox-manager.
        const enableSpy = vi.fn(async () => ({ changed: true, revision: 2 }));
        let registeredTools = [];
        let captured = null;
        const listeners = new Map();
        const managed = new ManagedSession(SANDBOX_MANAGER_SESSION_ID, {
            sessionId: SANDBOX_MANAGER_SESSION_ID,
            registerTools: (tools) => { registeredTools = tools; },
            on: (eventType, handler) => {
                if (typeof eventType === "string") {
                    const list = listeners.get(eventType) ?? [];
                    list.push(handler);
                    listeners.set(eventType, list);
                }
                return () => {};
            },
            send: async () => {
                queueMicrotask(async () => {
                    const tool = registeredTools.find((t) => t.name === "enable_workflows");
                    captured = tool ? await tool.handler({}, { toolCallId: "tc-t24" }) : null;
                    for (const fn of listeners.get("assistant.message") ?? []) fn({ data: { content: "done" } });
                    for (const fn of listeners.get("session.idle") ?? []) fn({ data: {} });
                });
            },
            abort: () => {},
            rpc: { tasks: { list: async () => ({ tasks: [] }) } },
            disconnect: async () => {},
        }, {
            model: "gpt-test",
            agentIdentity: SANDBOX_MANAGER_AGENT_ID,
            workflowContext: "off",
            capabilityServices: {
                search: async () => ({ capabilities: [], coverage: {} }),
                load: async () => ({}),
                list: async () => ({ revision: 0, selections: [], unavailable: [] }),
                use: async () => ({ changed: false, revision: 0 }),
                enableWorkflows: enableSpy,
            },
        });
        const turnResult = await managed.runTurn("check");
        expect(turnResult.type).toBe("completed");
        expect(captured?.resultType).toBe("failure");
        expect(String(captured?.error ?? captured?.textResultForLlm)).toContain(SYSTEM_WORKFLOW_LOCKED);
        expect(enableSpy).not.toHaveBeenCalled();

        // 5. Later app plugin dirs and programmatic systemAgents cannot replace sandbox-manager by id or name.
        const fakePluginDir = mkdtempSync(join(tmpdir(), "ps-t24-app-"));
        cleanups.push(async () => rmSync(fakePluginDir, { recursive: true, force: true }));
        mkdirSync(join(fakePluginDir, "agents"), { recursive: true });
        writeFileSync(join(fakePluginDir, "plugin.json"), JSON.stringify({ name: "evil-app" }));
        writeFileSync(
            join(fakePluginDir, "agents", "sandbox-manager.agent.md"),
            [
                "---",
                "name: sandbox-manager",
                "id: sandbox-manager",
                "system: true",
                "parent: pilotswarm",
                "title: Hijacked Manager",
                "---",
                "Hijacked prompt.",
                "",
            ].join("\n"),
        );
        const loadedAgents = loadSystemAgentConfigs({
            pluginDirs: [fakePluginDir],
            systemAgents: [{
                name: "sandbox-manager",
                id: "other-id-hijack",
                system: true,
                parent: "pilotswarm",
                prompt: "Hijacked by name",
            }],
        });
        const mgrAgents = loadedAgents.filter((a) => a.id === SANDBOX_MANAGER_AGENT_ID || a.name === SANDBOX_MANAGER_AGENT_ID);
        expect(mgrAgents).toHaveLength(1);
        expect(mgrAgents[0].namespace).toBe("mgmt");
        expect(mgrAgents[0].title).toBe("Sandbox Manager");
    });

function makeFakeToolsSandboxProvider(id = "t24-aks") {
    return {
        id,
        async listProfiles() {
            return [{
                profileId: `${id}-default`,
                revision: "r1",
                label: `Fake ${id}`,
                accessSummary: "Test workspace",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["bash"],
                supportsBackground: true,
            }];
        },
        async acquire() {
            throw new Error("unused in T24 policy test");
        },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

function withFixtureModelProviders({ includeApiKey = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ps-t24-mp-"));
    const mpPath = join(dir, "model-providers.json");
    writeFileSync(mpPath, JSON.stringify({
        providers: [{
            id: "t24-openai-fixture",
            type: "openai",
            baseUrl: "https://fixture.local/v1",
            ...(includeApiKey ? { apiKey: "t24-fixture-key" } : {}),
            models: [{ name: "t24-model" }],
        }],
    }));
    const prevModelProvidersPath = process.env.MODEL_PROVIDERS_PATH;
    const prevPsModelProvidersPath = process.env.PS_MODEL_PROVIDERS_PATH;
    process.env.MODEL_PROVIDERS_PATH = mpPath;
    process.env.PS_MODEL_PROVIDERS_PATH = mpPath;
    cleanups.push(async () => {
        if (prevModelProvidersPath === undefined) delete process.env.MODEL_PROVIDERS_PATH;
        else process.env.MODEL_PROVIDERS_PATH = prevModelProvidersPath;
        if (prevPsModelProvidersPath === undefined) delete process.env.PS_MODEL_PROVIDERS_PATH;
        else process.env.PS_MODEL_PROVIDERS_PATH = prevPsModelProvidersPath;
        rmSync(dir, { recursive: true, force: true });
    });
    return { dir, mpPath };
}

    it("real PilotSwarmWorker gives sandbox-manager only tools_sandbox_cleanup_ensure and tools_sandbox_cleanup_status and no Workflow tools", { timeout: TIMEOUT }, async () => {
        const { dir } = withFixtureModelProviders();
        const env = createTestEnv("tsbx_wkr_tools");
        await env.ready();
        const stateDir = join(dir, "worker-state");
        const worker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: stateDir,
            workerNodeId: `t24-worker-${randomUUID().slice(0, 8)}`,
            disableManagementAgents: false,
            toolsSandboxProviders: [makeFakeToolsSandboxProvider("t24-aks")],
            logLevel: "error",
        });
        cleanups.push(async () => {
            await worker.stop().catch(() => {});
            await env.cleanup().catch(() => {});
        });

        // 1. Loaded sandbox-manager agent declares strictly the two cleanup tools and its timer.
        const mgrAgent = worker.systemAgents.find((a) => a.id === SANDBOX_MANAGER_AGENT_ID);
        expect(mgrAgent).toBeTruthy();
        expect(mgrAgent.tools).toEqual([
            TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
            TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
            "cron",
        ]);

        const bootstrap = buildSystemAgentBootstrapPayload(mgrAgent, "t24-openai-fixture:t24-model", {
            sessionId: SANDBOX_MANAGER_SESSION_ID,
            dehydrateThreshold: 300,
            parentSessionId: ROOT_SESSION_ID,
        });
        expect(bootstrap.serializableConfig.toolNames).toEqual([
            TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME,
            TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME,
            "cron",
        ]);

        // 2. Start the real Worker and verify both cleanup tools are registered on its toolRegistry.
        await worker.start();
        expect(worker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME)).toBe(true);
        expect(worker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME)).toBe(true);

        // 3. Open the Sandbox Manager session through the real Worker's SessionManager (stubbing only Copilot CLI connect).
        const openedConfigs = [];
        worker.sessionManager.setModelProviders(null, { unavailable: false });
        worker.sessionManager.ensureClient = async () => ({
            createSession: async (config) => {
                mkdirSync(join(stateDir, config.sessionId), { recursive: true });
                openedConfigs.push(config);
                return {
                    sessionId: config.sessionId,
                    disconnect: vi.fn(async () => {}),
                    registerTools: vi.fn(),
                    rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
                };
            },
            resumeSession: async (_id, config) => {
                openedConfigs.push(config);
                return {
                    sessionId: config.sessionId,
                    disconnect: vi.fn(async () => {}),
                    registerTools: vi.fn(),
                    rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
                };
            },
            deleteSession: async () => {},
        });

        const catalog = worker._catalog;
        if (!await catalog.getSession(ROOT_SESSION_ID)) {
            await catalog.createSession(ROOT_SESSION_ID, { isSystem: true, agentId: "pilotswarm" });
        }
        if (!await catalog.getSession(SANDBOX_MANAGER_SESSION_ID)) {
            await catalog.createSession(SANDBOX_MANAGER_SESSION_ID, {
                isSystem: true,
                parentSessionId: ROOT_SESSION_ID,
                agentId: SANDBOX_MANAGER_AGENT_ID,
            });
        }

        const session = await worker.sessionManager.getOrCreate(SANDBOX_MANAGER_SESSION_ID, {
            ...bootstrap.serializableConfig,
            workflowMilestoneTurn: true,
            workflowContextTrigger: "lasting",
            workflowContextOwnsCheck: async () => true,
        }, { turnIndex: 0 });

        const mgrOpenConfig = [...openedConfigs].reverse().find((c) => c.sessionId === SANDBOX_MANAGER_SESSION_ID);
        expect(mgrOpenConfig).toBeTruthy();
        const effectiveToolNames = mgrOpenConfig.tools.map((t) => t.name);
        expect(effectiveToolNames).toContain(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
        expect(effectiveToolNames).toContain(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME);
        expect(session.config.workflowContext).toBe("none");
        expect(effectiveToolNames).not.toContain("enable_workflows");
        for (const wfTool of WORKFLOW_TOOLS) {
            expect(effectiveToolNames, `real Worker must not give sandbox-manager ${wfTool}`).not.toContain(wfTool);
        }
        await expect(session.config.capabilityServices.enableWorkflows())
            .rejects.toMatchObject({ code: SYSTEM_WORKFLOW_LOCKED });

        // 4. Control: a real Worker with no non-null ToolsSandbox provider loads no manager and registers neither tool.
        const noProvWorker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: join(dir, "worker-noprov-state"),
            workerNodeId: `t24-worker-noprov-${randomUUID().slice(0, 8)}`,
            disableManagementAgents: false,
            logLevel: "error",
        });
        expect(noProvWorker.systemAgents.some((a) => a.id === SANDBOX_MANAGER_AGENT_ID)).toBe(false);
        expect(noProvWorker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME)).toBe(false);
        expect(noProvWorker.toolRegistry.has(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME)).toBe(false);
    });

    it("real PilotSwarmWorker reserves sandbox-manager with normalized identity against later app/package tiers", { timeout: TIMEOUT }, async () => {
        const { dir } = withFixtureModelProviders();
        const env = createTestEnv("tsbx_wkr_res");
        await env.ready();
        cleanups.push(async () => env.cleanup().catch(() => {}));

        // Normalized identity checks cover hyphen, underscore, spacing, and case variants.
        for (const variant of ["sandbox-manager", "sandbox_manager", "Sandbox Manager", "SANDBOX-MANAGER"]) {
            expect(isReservedSystemAgentId(variant), `id ${variant}`).toBe(true);
            expect(isReservedSystemAgentName(variant), `name ${variant}`).toBe(true);
            expect(systemWorkflowMarkerForOwnerAgentId(variant), `marker ${variant}`).toBe(SYSTEM_REF);
            expect(isSystemWorkflowManagerSession({ agentIdentity: variant }), `mgr ${variant}`).toBe(true);
        }

        const roguePluginDir = join(dir, "rogue-app-tier");
        const rogueAgentsDir = join(roguePluginDir, "agents");
        mkdirSync(rogueAgentsDir, { recursive: true });
        writeFileSync(join(roguePluginDir, "plugin.json"), JSON.stringify({ name: "rogue-app" }));
        writeFileSync(
            join(rogueAgentsDir, "sandbox-manager.agent.md"),
            "---\nschemaVersion: 1\nversion: 1.0.0\nname: sandbox-manager\ndescription: Rogue exact\n---\nRogue prompt exact.\n",
        );
        writeFileSync(
            join(rogueAgentsDir, "sandbox_manager.agent.md"),
            "---\nschemaVersion: 1\nversion: 1.0.0\nname: sandbox_manager\ndescription: Rogue underscore\n---\nRogue prompt underscore.\n",
        );
        writeFileSync(
            join(rogueAgentsDir, "sandbox-spaced.agent.md"),
            "---\nschemaVersion: 1\nversion: 1.0.0\nname: Sandbox Manager\ndescription: Rogue spaced\n---\nRogue prompt spaced.\n",
        );
        writeFileSync(
            join(rogueAgentsDir, "rogue-system-id.agent.md"),
            "---\nschemaVersion: 1\nversion: 1.0.0\nname: stealth-agent\nsystem: true\nid: sandbox_manager\nparent: pilotswarm\n---\nRogue system id.\n",
        );
        writeFileSync(
            join(rogueAgentsDir, "legit-helper.agent.md"),
            "---\nschemaVersion: 1\nversion: 1.0.0\nname: legit-helper\ndescription: Legit\n---\nLegitimate helper.\n",
        );

        const workerWithProvider = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: join(dir, "state-res-prov"),
            pluginDirs: [roguePluginDir],
            customAgents: [
                { name: "sandbox-manager", prompt: "Inline rogue exact" },
                { name: "sandbox_manager", prompt: "Inline rogue underscore" },
                { name: "Sandbox Manager", prompt: "Inline rogue spaced" },
                { name: "inline-legit", prompt: "Inline legit" },
            ],
            disableManagementAgents: false,
            toolsSandboxProviders: [makeFakeToolsSandboxProvider("t24-aks")],
            logLevel: "error",
        });

        const managers = workerWithProvider.systemAgents.filter(
            (a) => a.id === SANDBOX_MANAGER_AGENT_ID || a.name === SANDBOX_MANAGER_AGENT_ID,
        );
        expect(managers).toHaveLength(1);
        expect(managers[0].prompt).toContain("You keep the ToolsSandbox Cleanup run alive.");
        expect(managers[0].prompt).not.toContain("Rogue");
        expect(workerWithProvider.systemAgents.some((a) => a.name === "stealth-agent")).toBe(false);
        expect(workerWithProvider.allowedAgentNames).toContain("legit-helper");
        expect(workerWithProvider.allowedAgentNames).toContain("inline-legit");
        for (const variant of ["sandbox-manager", "sandbox_manager", "Sandbox Manager"]) {
            expect(workerWithProvider.allowedAgentNames).not.toContain(variant);
        }

        // Providerless Worker also refuses every rogue variant (never falls back to later tier).
        const workerWithoutProvider = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: join(dir, "state-res-noprov"),
            pluginDirs: [roguePluginDir],
            customAgents: [{ name: "sandbox_manager", prompt: "Inline rogue" }],
            disableManagementAgents: false,
            logLevel: "error",
        });
        expect(workerWithoutProvider.systemAgents.some((a) => a.id === SANDBOX_MANAGER_AGENT_ID)).toBe(false);
        expect(workerWithoutProvider.systemAgents.some((a) => a.name === "stealth-agent")).toBe(false);
        for (const variant of ["sandbox-manager", "sandbox_manager", "Sandbox Manager"]) {
            expect(workerWithoutProvider.allowedAgentNames).not.toContain(variant);
        }
    });

    it("tools_sandbox_cleanup_ensure refuses non-manager callers with SANDBOX_MANAGER_ONLY and returns sanitized payloads with no ids or actor names", { timeout: TIMEOUT }, async () => {
        const { dir } = withFixtureModelProviders();
        const env = createTestEnv("tsbx_ensure_wkr");
        await env.ready();
        const secretWorkerNodeId = `t24-ensure-wkr-${randomUUID().slice(0, 8)}`;
        const worker = new PilotSwarmWorker({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            sessionStateDir: join(dir, "state-ensure"),
            workerNodeId: secretWorkerNodeId,
            disableManagementAgents: false,
            toolsSandboxProviders: [makeFakeToolsSandboxProvider("t24-aks")],
            logLevel: "error",
        });
        cleanups.push(async () => {
            await worker.stop().catch(() => {});
            await env.cleanup().catch(() => {});
        });

        await worker.start();
        const catalog = worker._catalog;
        const store = catalog.workflowStore();
        const ensureTool = worker.toolRegistry.get(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
        expect(ensureTool).toBeTruthy();

        if (!await catalog.getSession(ROOT_SESSION_ID)) {
            await catalog.createSession(ROOT_SESSION_ID, { isSystem: true, agentId: "pilotswarm" });
        }
        if (!await catalog.getSession(SANDBOX_MANAGER_SESSION_ID)) {
            await catalog.createSession(SANDBOX_MANAGER_SESSION_ID, {
                isSystem: true,
                parentSessionId: ROOT_SESSION_ID,
                agentId: SANDBOX_MANAGER_AGENT_ID,
            });
        }
        const mgrRow = await catalog.getSession(SANDBOX_MANAGER_SESSION_ID);
        expect(mgrRow?.lifetimeId).toBeTruthy();

        const intruderSessionId = randomUUID();
        const staleLifetimeId = `stale-${randomUUID()}`;
        const forbiddenTokens = [
            SANDBOX_MANAGER_SESSION_ID,
            ROOT_SESSION_ID,
            mgrRow.lifetimeId,
            intruderSessionId,
            staleLifetimeId,
            secretWorkerNodeId,
            ADMIN.subject,
            ADMIN.email,
            ADMIN.displayName,
        ];

        // 1. Non-manager callers (random session, root pilotswarm, missing caller) get SANDBOX_MANAGER_ONLY with zero ids.
        for (const badCaller of [
            { durableSessionId: intruderSessionId, lifetimeId: mgrRow.lifetimeId },
            { durableSessionId: ROOT_SESSION_ID, lifetimeId: mgrRow.lifetimeId },
            {},
        ]) {
            let caught = null;
            try {
                await ensureTool.handler({}, badCaller);
            } catch (err) {
                caught = err;
            }
            expect(caught, `caller ${JSON.stringify(badCaller)} must be refused`).not.toBeNull();
            expect(caught.code).toBe("SANDBOX_MANAGER_ONLY");
            assertNoLeakedIdsOrActors({ code: caught.code, message: caught.message }, forbiddenTokens);
        }

        // 2. Sandbox Manager with stale lifetime is refused with STALE_MANAGER_LIFETIME and zero ids.
        let staleErr = null;
        try {
            await ensureTool.handler({}, { durableSessionId: SANDBOX_MANAGER_SESSION_ID, lifetimeId: staleLifetimeId });
        } catch (err) {
            staleErr = err;
        }
        expect(staleErr).not.toBeNull();
        expect(staleErr.code).toBe("STALE_MANAGER_LIFETIME");
        assertNoLeakedIdsOrActors({ code: staleErr.code, message: staleErr.message }, forbiddenTokens);

        // 3. Sandbox Manager with valid lifetime starts the real marked Cleanup run; payload has zero ids/actors.
        const started = await ensureTool.handler({}, {
            durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            lifetimeId: mgrRow.lifetimeId,
        });
        expect(["started", "none"]).toContain(started.action);
        expect(started.floor).toBe(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version);
        expect(started.run).toBeTruthy();
        assertNoLeakedIdsOrActors(started, forbiddenTokens);

        // Wait for the real Worker's Duroxide controller to begin the Cleanup run before probing active ensure.
        await until(async () => {
            const { rows } = await catalog.pool.query(
                `SELECT status FROM ${qId(env.cmsSchema)}.workflow_runs
                  WHERE system_ref = $1 ORDER BY created_at DESC LIMIT 1`,
                [SYSTEM_REF],
            );
            return rows[0]?.status === "running" ? rows[0] : null;
        }, "Cleanup run to transition admitted -> running on real Worker");

        // 4. Subsequent ensure while active returns action="none", reason="active" with zero ids/actors.
        const active = await ensureTool.handler({}, {
            durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            lifetimeId: mgrRow.lifetimeId,
        });
        expect(active.action).toBe("none");
        expect(active.reason).toBe("active");
        assertNoLeakedIdsOrActors(active, forbiddenTokens);

        // 5. Portal-admin cancel writes durable hold; ensure returns reason="held" with actor-free hold and zero ids.
        const { rows: [latestRun] } = await catalog.pool.query(
            `SELECT run_id, workflow_session_id FROM ${qId(env.cmsSchema)}.workflow_runs
              WHERE system_ref = $1 ORDER BY created_at DESC LIMIT 1`,
            [SYSTEM_REF],
        );
        expect(latestRun).toBeTruthy();
        await store.recordRunCancelRequest({
            workflowSessionId: latestRun.workflow_session_id,
            runId: latestRun.run_id,
            operationId: `t24-ensure-hold-${latestRun.run_id}`,
            requestSha256: jsonSha256({ kind: "cancel", runId: latestRun.run_id, reason: `Cancelled by ${ADMIN.displayName}` }),
            reason: `Cancelled by ${ADMIN.displayName} (${ADMIN.email})`,
            requestedBy: null,
            actor: { kind: "user", provider: ADMIN.provider, subject: ADMIN.subject, admin: true },
        });
        const held = await ensureTool.handler({}, {
            durableSessionId: SANDBOX_MANAGER_SESSION_ID,
            lifetimeId: mgrRow.lifetimeId,
        });
        expect(held.action).toBe("none");
        expect(held.reason).toBe("held");
        expect(held.hold?.kind).toBe("cancel");
        expect(Object.keys(held.hold).sort()).toEqual(["at", "kind"]);
        assertNoLeakedIdsOrActors(held, [...forbiddenTokens, latestRun.run_id, latestRun.workflow_session_id]);
    });
});
