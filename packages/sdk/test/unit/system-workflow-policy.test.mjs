/**
 * System Workflow authority policy matrix and store boundary tests (candidate 8, T08).
 *
 * Run: npm run build && node --test test/unit/system-workflow-policy.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
    SYSTEM_WORKFLOW_LOCKED,
    SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS,
    SYSTEM_WORKFLOW_POLICY_OPERATIONS,
    assertSystemWorkflowPolicy,
    policyActorFromSessionDefinitionActor,
    policyActorFromWorkflowActor,
    systemWorkflowMarkerForDefinitionName,
    systemWorkflowMarkerForOwnerAgentId,
    systemWorkflowPolicy,
} from "../../dist/workflow/system-workflow-policy.js";
import {
    TOOLS_SANDBOX_CLEANUP_REF,
    SANDBOX_MANAGER_AGENT_ID,
} from "../../dist/workflow/system-workflows.js";
import { WorkflowStore, WorkflowStoreError, WORKFLOW_INBOX_LIMITS } from "../../dist/workflow/store.js";
import {
    controlWorkflowRun,
    dispatchWorkflowRun,
    recoverWorkflowRun,
} from "../../dist/workflow/service.js";
import {
    WORKFLOW_ACTIVITIES,
    registerWorkflow,
} from "../../dist/workflow/runtime.js";
import {
    attachSessionPackageWorkflow,
    copySessionPackageWorkflow,
    deleteSessionWorkflowDefinition,
    requireSessionDefinitionsWritable,
    saveSessionWorkflowDefinition,
} from "../../dist/workflow/session-definitions.js";
import { WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/controller-version.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { canonicalJson, jsonSha256 } from "../../dist/workflow/json.js";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { runMigrations } from "../../dist/pg-migrator.js";
import { DEFAULT_IDENTITY } from "../helpers/no-sandbox-catalog.mjs";

const MARKER = TOOLS_SANDBOX_CLEANUP_REF;

const SIMPLE_YAML = `apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata:
  name: test-wf
  version: "1.0.0"
initial: wait_step
states:
  wait_step:
    type: wait
    seconds: 10
    transition:
      next:
        elapsed: done
  done:
    type: terminal
    outcome: succeeded
`;

// Expected allowed operations per actor kind on a marked system workflow.
const EXPECTED_ALLOWED_BY_ACTOR = {
    manager_ensure: new Set(["read", "start", "dispatch", "recover", "attach_definition"]),
    portal_admin: new Set(["read", "pause", "resume", "stop", "cancel"]),
    owner_cascade: new Set(["read", "cancel"]),
    agent: new Set(["read"]),
    user: new Set(["read"]),
    mcp: new Set(["read"]),
    system: new Set(["read"]),
    raw_command: new Set(["read"]),
};

function makeActor(kind) {
    switch (kind) {
        case "manager_ensure": return { kind: "manager_ensure", marker: MARKER, sessionId: "mgr-session-1" };
        case "portal_admin": return { kind: "portal_admin", provider: "entra", subject: "admin-sub-1" };
        case "owner_cascade": return { kind: "owner_cascade", ownerSessionId: "mgr-session-1" };
        case "agent": return { kind: "agent", sessionId: "agent-session-1" };
        case "user": return { kind: "user", provider: "entra", subject: "user-sub-1" };
        case "mcp": return { kind: "mcp" };
        case "system": return { kind: "system", name: "management-client" };
        case "raw_command": return { kind: "raw_command" };
        default: throw new Error(`Unknown actor kind: ${kind}`);
    }
}

test("systemWorkflowPolicy allows every operation and actor when marker is absent or blank", () => {
    for (const marker of [null, undefined, "", "   "]) {
        for (const kind of SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS) {
            const actor = makeActor(kind);
            for (const operation of SYSTEM_WORKFLOW_POLICY_OPERATIONS) {
                const decision = systemWorkflowPolicy({ marker, operation, actor });
                assert.deepEqual(decision, { allowed: true }, `unmarked ${String(marker)} ${kind} ${operation}`);
                assert.doesNotThrow(() => assertSystemWorkflowPolicy({ marker, operation, actor }));
            }
        }
    }
});

test("systemWorkflowPolicy enforces the exact design matrix for every actor kind and operation", () => {
    assert.deepEqual(
        [...SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS].sort(),
        Object.keys(EXPECTED_ALLOWED_BY_ACTOR).sort(),
    );
    for (const kind of SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS) {
        const actor = makeActor(kind);
        const expectedAllowed = EXPECTED_ALLOWED_BY_ACTOR[kind];
        for (const operation of SYSTEM_WORKFLOW_POLICY_OPERATIONS) {
            const decision = systemWorkflowPolicy({ marker: MARKER, operation, actor });
            if (expectedAllowed.has(operation)) {
                assert.deepEqual(decision, { allowed: true }, `expected ALLOW for ${kind} -> ${operation}`);
                assert.doesNotThrow(() => assertSystemWorkflowPolicy({ marker: MARKER, operation, actor }));
            } else {
                assert.equal(decision.allowed, false, `expected DENY for ${kind} -> ${operation}`);
                assert.equal(decision.code, SYSTEM_WORKFLOW_LOCKED);
                assert.equal(typeof decision.reason, "string");
                assert.ok(decision.reason.length > 0);
                // Refusal text must not leak session ids, subjects, or actor names.
                assert.ok(!decision.reason.includes("mgr-session-1"));
                assert.ok(!decision.reason.includes("admin-sub-1"));
                assert.ok(!decision.reason.includes("user-sub-1"));
                assert.ok(!decision.reason.includes("agent-session-1"));
                assert.throws(
                    () => assertSystemWorkflowPolicy({ marker: MARKER, operation, actor }),
                    (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
                );
            }
        }
    }
});

test("systemWorkflowPolicy refuses null/undefined/unknown actors and mismatched manager_ensure markers", () => {
    for (const actor of [null, undefined, { kind: "bogus" }]) {
        assert.deepEqual(systemWorkflowPolicy({ marker: MARKER, operation: "read", actor }), { allowed: true });
        for (const operation of SYSTEM_WORKFLOW_POLICY_OPERATIONS.filter((op) => op !== "read")) {
            const decision = systemWorkflowPolicy({ marker: MARKER, operation, actor });
            assert.equal(decision.allowed, false, `expected DENY for ${JSON.stringify(actor)} -> ${operation}`);
            assert.equal(decision.code, SYSTEM_WORKFLOW_LOCKED);
        }
    }

    // manager_ensure with a different marker is refused even for start/dispatch/recover/attach_definition.
    for (const operation of ["start", "dispatch", "recover", "attach_definition"]) {
        const decision = systemWorkflowPolicy({
            marker: MARKER,
            operation,
            actor: { kind: "manager_ensure", marker: "pilotswarm/other-system", sessionId: "mgr-1" },
        });
        assert.equal(decision.allowed, false);
        assert.equal(decision.code, SYSTEM_WORKFLOW_LOCKED);
    }

    // Unknown non-empty marker still locks fail-closed.
    const unknownDecision = systemWorkflowPolicy({
        marker: "pilotswarm/future-system-workflow",
        operation: "pause",
        actor: { kind: "user", provider: "entra", subject: "u1" },
    });
    assert.equal(unknownDecision.allowed, false);
    assert.equal(unknownDecision.code, SYSTEM_WORKFLOW_LOCKED);
});

test("actor mapping and descriptor marker helpers map attested admins and reject unattested actors", () => {
    // Only user/system with attested admin === true maps to portal_admin.
    assert.deepEqual(
        policyActorFromWorkflowActor({ kind: "user", provider: "entra", subject: "s1", admin: true }),
        { kind: "portal_admin", provider: "entra", subject: "s1" },
    );
    assert.deepEqual(
        policyActorFromWorkflowActor({ kind: "system", name: "management-client", admin: true }),
        { kind: "portal_admin" },
    );
    assert.deepEqual(
        policyActorFromWorkflowActor({ kind: "user", provider: "entra", subject: "s1" }),
        { kind: "user", provider: "entra", subject: "s1" },
    );
    assert.deepEqual(
        policyActorFromWorkflowActor({ kind: "user", provider: "entra", subject: "s1", admin: false }),
        { kind: "user", provider: "entra", subject: "s1" },
    );
    // An agent NEVER escalates to portal_admin even if an admin field is injected.
    assert.deepEqual(
        policyActorFromWorkflowActor({ kind: "agent", sessionId: "sandbox-manager", admin: true }),
        { kind: "agent", sessionId: "sandbox-manager" },
    );
    assert.deepEqual(
        policyActorFromWorkflowActor({ kind: "system", name: "management-client" }),
        { kind: "system", name: "management-client" },
    );
    assert.deepEqual(
        policyActorFromWorkflowActor(null),
        { kind: "system", name: "unknown" },
    );

    assert.deepEqual(
        policyActorFromSessionDefinitionActor({ kind: "session", sessionId: "s1" }),
        { kind: "agent", sessionId: "s1" },
    );
    assert.deepEqual(
        policyActorFromSessionDefinitionActor({ kind: "user", provider: "entra", subject: "u1" }),
        { kind: "user", provider: "entra", subject: "u1" },
    );
    assert.deepEqual(
        policyActorFromSessionDefinitionActor({ kind: "system", name: "import" }),
        { kind: "system", name: "import" },
    );

    assert.equal(systemWorkflowMarkerForDefinitionName(TOOLS_SANDBOX_CLEANUP_REF), TOOLS_SANDBOX_CLEANUP_REF);
    assert.equal(systemWorkflowMarkerForDefinitionName("other/workflow"), null);
    assert.equal(systemWorkflowMarkerForOwnerAgentId(SANDBOX_MANAGER_AGENT_ID), TOOLS_SANDBOX_CLEANUP_REF);
    assert.equal(systemWorkflowMarkerForOwnerAgentId("pilotswarm"), null);
});

// ─── Real PG16 store-boundary tests (T08) ─────────────────────────────────────────────────────

const DATABASE_URL = process.env.DATABASE_URL;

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
        max: 4,
        ...(relaxSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
}

async function setupStoreSchema() {
    const pool = new pg.Pool(pgPoolConfig(DATABASE_URL));
    const schema = `syswf_pol_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const s = qId(schema);
    await pool.query(`CREATE SCHEMA ${s}`);
    await runMigrations(pool, schema, CMS_MIGRATIONS(schema), 0x63_6d_73);
    const store = new WorkflowStore(pool, schema);
    return {
        pool,
        schema,
        s,
        store,
        async teardown() {
            try { await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } finally { await pool.end(); }
        },
    };
}

async function createParentSession(pool, s, sessionId, agentId = null) {
    await pool.query(
        `SELECT ${s}.cms_create_session($1, NULL, NULL, NULL, TRUE, $2, NULL, NULL, NULL, NULL)`,
        [sessionId, agentId],
    );
}

async function seedMarkedWorkflow(pool, s, {
    workflowSessionId,
    parentSessionId,
    runId = null,
    state = "published",
    runStatus = "running",
    sessionSystemRef = MARKER,
    runSystemRef = MARKER,
}) {
    const compiled = compileWorkflow(SIMPLE_YAML);
    assert.equal(compiled.valid, true);
    await pool.query(
        `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
        [workflowSessionId, parentSessionId, sessionSystemRef],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_definitions
            (workflow_session_id, parent_session_id, api_version, semver, state, current_revision,
             published_revision, published_yaml_sha256, published_ir_sha256, published_at, notify_parent)
         VALUES ($1, $2, 'pilotswarm.dev/v1', '1.0.0', $3, 1, $4, $5, $6, $7, TRUE)`,
        [
            workflowSessionId,
            parentSessionId,
            state,
            state === "published" ? 1 : null,
            state === "published" ? compiled.yamlSha256 : null,
            state === "published" ? compiled.irSha256 : null,
            state === "published" ? new Date().toISOString() : null,
        ],
    );
    await pool.query(
        `INSERT INTO ${s}.workflow_revisions
            (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, name, semver, ir, ir_sha256, actor)
         VALUES ($1, 1, $2, $3, TRUE, '[]', 'test-wf', '1.0.0', $4, $5, '{"kind":"system","name":"seed"}')`,
        [workflowSessionId, SIMPLE_YAML, compiled.yamlSha256, canonicalJson(compiled.ir), compiled.irSha256],
    );
    if (runId) {
        const finishedAt = ["completed", "failed", "cancelled", "stopped"].includes(runStatus) ? new Date().toISOString() : null;
        await pool.query(
            `INSERT INTO ${s}.workflow_runs
                (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs,
                 controller_instance_id, status, finished_at, start_operation_id, kv, kv_revision,
                 system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id)
             VALUES ($1, $2, 'live', 1, $3, $4, '{}', $5, $6, $7, $8, '{}', 1, $9, $10, $11, $12)`,
            [
                runId,
                workflowSessionId,
                compiled.yamlSha256,
                compiled.irSha256,
                `wf-${workflowSessionId}-run-${runId}`,
                runStatus,
                finishedAt,
                `op-${runId}`,
                runSystemRef,
                runSystemRef ? "1.0.0" : null,
                runSystemRef ? compiled.yamlSha256 : null,
                runSystemRef ? "lt-mgr-1" : null,
            ],
        );
        await pool.query(
            `INSERT INTO ${s}.workflow_kv_revisions (run_id, revision, kv, operation_id) VALUES ($1, 1, '{}', $2)`,
            [runId, `op-${runId}`],
        );
    }
    return { compiled };
}

test("WorkflowStore boundaries enforce systemWorkflowPolicy on marked sessions and runs", { skip: !DATABASE_URL }, async () => {
    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const parentId = randomUUID();
        const otherSessionId = randomUUID();
        await createParentSession(pool, s, parentId, SANDBOX_MANAGER_AGENT_ID);
        await createParentSession(pool, s, otherSessionId, null);

        const compiled = compileWorkflow(SIMPLE_YAML);
        const agentActor = { kind: "agent", sessionId: parentId };
        const userActor = { kind: "user", provider: "entra", subject: "ordinary-user" };
        const systemActor = { kind: "system", name: "management-client" };
        const adminActor = { kind: "user", provider: "entra", subject: "portal-admin", admin: true };

        // 1. insertRun via createDefinition / publish / startLive / startTest on a marked session shell
        const markedShellId = randomUUID();
        await pool.query(`SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`, [markedShellId, parentId, MARKER]);
        await assert.rejects(
            () => store.createDefinition({
                workflowSessionId: markedShellId,
                parentSessionId: parentId,
                notifyParent: true,
                yaml: SIMPLE_YAML,
                compiled,
                actor: agentActor,
                operationId: "op-create-marked",
                requestSha256: jsonSha256({ op: "create-marked" }),
                publish: true,
                title: "Workflow: test-wf",
                start: {
                    runId: randomUUID(),
                    mode: "live",
                    controllerInstanceId: `wf-${markedShellId}-run-1`,
                    inputsText: "{}",
                    kvText: "{}",
                    testAgentMode: null,
                },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        // 2. replaceDraft, publish(+start), startTest on a marked draft session
        const markedDraftId = randomUUID();
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: markedDraftId,
            parentSessionId: parentId,
            state: "draft",
            runId: null,
        });
        await assert.rejects(
            () => store.replaceDraft({
                workflowSessionId: markedDraftId,
                expectedRevision: 1,
                yaml: SIMPLE_YAML,
                compiled,
                declaredSemver: "1.0.0",
                actor: adminActor,
                operationId: "op-replace-1",
                requestSha256: jsonSha256({ op: "replace-1" }),
                title: "Workflow: test-wf",
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => store.publish({
                workflowSessionId: markedDraftId,
                expectedRevision: 1,
                definitionHash: compiled.yamlSha256,
                operationId: "op-pub-1",
                requestSha256: jsonSha256({ op: "pub-1" }),
                start: {
                    runId: randomUUID(),
                    mode: "live",
                    controllerInstanceId: `wf-${markedDraftId}-run-1`,
                    inputsText: "{}",
                    kvText: "{}",
                    testAgentMode: null,
                },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => store.startTest({
                workflowSessionId: markedDraftId,
                expectedRevision: 1,
                definitionHash: compiled.yamlSha256,
                operationId: "op-test-1",
                requestSha256: jsonSha256({ op: "test-1" }),
                start: {
                    runId: randomUUID(),
                    mode: "test",
                    controllerInstanceId: `wf-${markedDraftId}-test-1`,
                    inputsText: "{}",
                    kvText: "{}",
                    testAgentMode: "mocked",
                },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        // 3. startLive on a marked published session with no run yet
        const markedPubId = randomUUID();
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: markedPubId,
            parentSessionId: parentId,
            state: "published",
            runId: null,
        });
        await assert.rejects(
            () => store.startLive({
                workflowSessionId: markedPubId,
                definitionHash: compiled.yamlSha256,
                operationId: "op-start-live-1",
                requestSha256: jsonSha256({ op: "start-live-1" }),
                start: {
                    runId: randomUUID(),
                    mode: "live",
                    controllerInstanceId: `wf-${markedPubId}-run-1`,
                    inputsText: "{}",
                    kvText: "{}",
                    testAgentMode: null,
                },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        // 4. Active marked run: setRunVars, setRunPaused, requestRunStop, recordRunCancelRequest, recordSessionCommand, acceptInput
        const activeWfId = randomUUID();
        const activeRunId = randomUUID();
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: activeWfId,
            parentSessionId: parentId,
            state: "published",
            runId: activeRunId,
            runStatus: "running",
        });

        // Verify runFrom exposes the migration 0119 attestation fields.
        const loadedRun = await store.readRun(activeRunId);
        assert.equal(loadedRun?.systemRef, MARKER);
        assert.equal(loadedRun?.systemVersion, "1.0.0");
        assert.equal(loadedRun?.systemManagerLifetimeId, "lt-mgr-1");

        // setRunVars refused for ALL actors, including attested portal admin.
        for (const [idx, actor] of [agentActor, userActor, systemActor, adminActor].entries()) {
            await assert.rejects(
                () => store.setRunVars({
                    workflowSessionId: activeWfId,
                    runId: activeRunId,
                    set: { k: "v" },
                    delete: [],
                    expectedRevision: 1,
                    operationId: `op-vars-${idx}`,
                    requestSha256: jsonSha256({ op: "vars", idx }),
                    actor,
                }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }

        // setRunPaused refused for agent, ordinary user, unattested system; ALLOWED for portal admin.
        for (const [idx, actor] of [agentActor, userActor, systemActor].entries()) {
            await assert.rejects(
                () => store.setRunPaused({
                    workflowSessionId: activeWfId,
                    runId: activeRunId,
                    pause: true,
                    operationId: `op-pause-deny-${idx}`,
                    requestSha256: jsonSha256({ op: "pause-deny", idx }),
                    actor,
                    reason: "nope",
                }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        const paused = await store.setRunPaused({
            workflowSessionId: activeWfId,
            runId: activeRunId,
            pause: true,
            operationId: "op-pause-admin",
            requestSha256: jsonSha256({ op: "pause-admin" }),
            actor: adminActor,
            reason: "maintenance",
        });
        assert.equal(paused.receipt.status, "paused");

        // Resume refused for non-admin, ALLOWED for portal admin.
        await assert.rejects(
            () => store.setRunPaused({
                workflowSessionId: activeWfId,
                runId: activeRunId,
                pause: false,
                operationId: "op-resume-deny",
                requestSha256: jsonSha256({ op: "resume-deny" }),
                actor: userActor,
                reason: null,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        const resumed = await store.setRunPaused({
            workflowSessionId: activeWfId,
            runId: activeRunId,
            pause: false,
            operationId: "op-resume-admin",
            requestSha256: jsonSha256({ op: "resume-admin" }),
            actor: adminActor,
            reason: "done",
        });
        assert.equal(resumed.receipt.status, "running");

        // acceptInput refused for agent sender and trustedPersonSender.
        await assert.rejects(
            () => store.acceptInput({
                workflowSessionId: activeWfId,
                runId: activeRunId,
                messageId: randomUUID(),
                senderSessionId: parentId,
                operationId: "op-input-agent",
                requestSha256: jsonSha256({ op: "input-agent" }),
                contract: "Ping@1",
                correlationText: "{}",
                payloadText: "{}",
                ttlSeconds: 60,
                limits: WORKFLOW_INBOX_LIMITS,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => store.acceptInput({
                workflowSessionId: activeWfId,
                runId: activeRunId,
                messageId: randomUUID(),
                senderSessionId: "person:entra:admin-sub",
                operationId: "op-input-person",
                requestSha256: jsonSha256({ op: "input-person" }),
                contract: "Ping@1",
                correlationText: "{}",
                payloadText: "{}",
                ttlSeconds: 60,
                limits: WORKFLOW_INBOX_LIMITS,
                trustedPersonSender: true,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        // recordSessionCommand (cancel, done, delete) refused for parent agent and unattested operator.
        for (const cmd of ["cancel", "done", "delete"]) {
            for (const requestedBy of [parentId, null]) {
                await assert.rejects(
                    () => store.recordSessionCommand({
                        workflowSessionId: activeWfId,
                        operationId: `op-scmd-${cmd}-${requestedBy ?? "op"}`,
                        requestSha256: jsonSha256({ cmd, requestedBy }),
                        command: cmd,
                        reason: "nope",
                        requestedBy,
                    }),
                    (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
                );
            }
        }

        // requestRunStop refused for agent, user, unattested system; ALLOWED for portal admin.
        for (const [idx, actor] of [agentActor, userActor, systemActor].entries()) {
            await assert.rejects(
                () => store.requestRunStop({
                    workflowSessionId: activeWfId,
                    runId: activeRunId,
                    operationId: `op-stop-deny-${idx}`,
                    requestSha256: jsonSha256({ op: "stop-deny", idx }),
                    actor,
                    reason: "nope",
                    graceSeconds: 10,
                }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        const stopped = await store.requestRunStop({
            workflowSessionId: activeWfId,
            runId: activeRunId,
            operationId: "op-stop-admin",
            requestSha256: jsonSha256({ op: "stop-admin" }),
            actor: adminActor,
            reason: "admin stop",
            graceSeconds: 10,
        });
        assert.equal(stopped.replayed, false);

        // recordRunCancelRequest refused for agent, user, unattested system, undefined actor; ALLOWED for portal admin.
        for (const [idx, actor] of [agentActor, userActor, systemActor, undefined].entries()) {
            await assert.rejects(
                () => store.recordRunCancelRequest({
                    workflowSessionId: activeWfId,
                    runId: activeRunId,
                    operationId: `op-cancel-deny-${idx}`,
                    requestSha256: jsonSha256({ op: "cancel-deny", idx }),
                    reason: "nope",
                    requestedBy: actor?.kind === "agent" ? actor.sessionId : null,
                    ...(actor ? { actor } : {}),
                }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        const cancelled = await store.recordRunCancelRequest({
            workflowSessionId: activeWfId,
            runId: activeRunId,
            operationId: "op-cancel-admin",
            requestSha256: jsonSha256({ op: "cancel-admin" }),
            reason: "admin cancel",
            requestedBy: null,
            actor: adminActor,
        });
        assert.equal(cancelled.receipt.status, "cancelled");

        // 5. Unmarked workflow still works normally for ordinary actors.
        const unmarkedWfId = randomUUID();
        const unmarkedRunId = randomUUID();
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: unmarkedWfId,
            parentSessionId: otherSessionId,
            state: "published",
            runId: unmarkedRunId,
            runStatus: "running",
            sessionSystemRef: null,
            runSystemRef: null,
        });
        const varsOk = await store.setRunVars({
            workflowSessionId: unmarkedWfId,
            runId: unmarkedRunId,
            set: { ok: true },
            delete: [],
            expectedRevision: 1,
            operationId: "op-unmarked-vars",
            requestSha256: jsonSha256({ op: "unmarked-vars" }),
            actor: userActor,
        });
        assert.equal(varsOk.receipt.kvRevision, 2);
    } finally {
        await env.teardown();
    }
});

// ─── Service, runtime and definition boundary tests (T09) ─────────────────────────────────────

test("service boundaries (dispatchWorkflowRun, recoverWorkflowRun, controlWorkflowRun) enforce systemWorkflowPolicy", { skip: !DATABASE_URL }, async () => {
    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const parentId = randomUUID();
        await createParentSession(pool, s, parentId, SANDBOX_MANAGER_AGENT_ID);

        const wfId = randomUUID();
        const runId = randomUUID();
        const { compiled } = await seedMarkedWorkflow(pool, s, {
            workflowSessionId: wfId,
            parentSessionId: parentId,
            state: "published",
            runId,
            runStatus: "admitted",
        });
        await pool.query(
            `UPDATE ${s}.workflow_runs SET controller_version = $2 WHERE run_id = $1`,
            [runId, WORKFLOW_CONTROLLER_VERSION],
        );

        const startedOrchestrations = [];
        const enqueuedEvents = [];
        let controllerStatus = { status: "NotFound" };
        const duroxideClient = {
            async startOrchestrationVersioned(id, name, input, version) {
                startedOrchestrations.push({ id, name, input, version });
            },
            async enqueueEvent(id, queue, payload) {
                enqueuedEvents.push({ id, queue, payload });
            },
            async getStatus() {
                return controllerStatus;
            },
        };
        const host = { store, duroxideClient };
        const receipt = {
            workflowSessionId: wfId,
            operation: "create",
            state: "published",
            revision: 1,
            yamlSha256: compiled.yamlSha256,
            valid: true,
            irSha256: compiled.irSha256,
            diagnostics: [],
            publishedRevision: 1,
            run: {
                runId,
                mode: "live",
                controllerInstanceId: `wf-${wfId}-run-${runId}`,
                revision: 1,
                irSha256: compiled.irSha256,
            },
        };

        // 1. dispatchWorkflowRun: refused without manager_ensure attestation; allowed with matching manager_ensure.
        await assert.rejects(
            () => dispatchWorkflowRun(host, receipt),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => dispatchWorkflowRun(host, receipt, { policyActor: { kind: "portal_admin", provider: "entra", subject: "admin" } }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => dispatchWorkflowRun(host, receipt, { policyActor: { kind: "manager_ensure", marker: "pilotswarm/other" } }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(startedOrchestrations.length, 0);

        await dispatchWorkflowRun(host, receipt, {
            policyActor: { kind: "manager_ensure", marker: MARKER, sessionId: parentId },
        });
        assert.equal(startedOrchestrations.length, 1);
        assert.equal(startedOrchestrations[0].id, receipt.run.controllerInstanceId);

        // 2. controlWorkflowRun: refused for agent, user, unattested system; set_vars refused for admin too;
        // pause/resume/stop/cancel allowed for portal-attested admin.
        const agentActor = { kind: "agent", sessionId: parentId };
        const userActor = { kind: "user", provider: "entra", subject: "u1" };
        const adminActor = { kind: "user", provider: "entra", subject: "admin-1", admin: true };

        for (const cmd of [
            { operation: "pause", runId, reason: "no" },
            { operation: "resume", runId, reason: "no" },
            { operation: "stop", runId, reason: "no", graceSeconds: 5 },
            { operation: "cancel", runId, reason: "no" },
            { operation: "set_vars", runId, set: { a: 1 }, delete: [], expectedKvRevision: 1 },
        ]) {
            await assert.rejects(
                () => controlWorkflowRun(host, wfId, cmd, { actor: agentActor, operationId: `op-ctl-a-${cmd.operation}` }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
            await assert.rejects(
                () => controlWorkflowRun(host, wfId, cmd, { actor: userActor, operationId: `op-ctl-u-${cmd.operation}` }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        await assert.rejects(
            () => controlWorkflowRun(host, wfId, { operation: "set_vars", runId, set: { a: 1 }, delete: [], expectedKvRevision: 1 },
                { actor: adminActor, operationId: "op-ctl-admin-vars" }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(enqueuedEvents.length, 0);

        // Portal-attested admin can pause and resume via controlWorkflowRun.
        const paused = await controlWorkflowRun(host, wfId, { operation: "pause", runId, reason: "maint" },
            { actor: adminActor, operationId: "op-ctl-admin-pause" });
        assert.equal(paused.receipt.status, "paused");
        const resumed = await controlWorkflowRun(host, wfId, { operation: "resume", runId, reason: "done" },
            { actor: adminActor, operationId: "op-ctl-admin-resume" });
        assert.equal(resumed.receipt.status, "admitted");

        // 3. recoverWorkflowRun: refused for agent/user/admin without manager_ensure; allowed with manager_ensure.
        await pool.query(`UPDATE ${s}.workflow_runs SET status = 'running' WHERE run_id = $1`, [runId]);
        controllerStatus = { status: "Failed", error: "boom" };
        await assert.rejects(
            () => recoverWorkflowRun(host, runId, { requestedBy: parentId, operationId: "op-rec-agent" }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => recoverWorkflowRun(host, runId, {
                requestedBy: null,
                operationId: "op-rec-admin",
                policyActor: { kind: "portal_admin", provider: "entra", subject: "admin-1" },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        const recovered = await recoverWorkflowRun(host, runId, {
            requestedBy: parentId,
            operationId: "op-rec-ensure",
            policyActor: { kind: "manager_ensure", marker: MARKER, sessionId: parentId },
        });
        assert.equal(recovered.receipt.action, "ended");
        assert.equal(recovered.receipt.status, "failed");
    } finally {
        await env.teardown();
    }
});

test("runtime cancel activity refuses raw cancel/done/delete on active marked run and reconciles stored admin cancel", { skip: !DATABASE_URL }, async () => {
    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const parentId = randomUUID();
        await createParentSession(pool, s, parentId, SANDBOX_MANAGER_AGENT_ID);

        const wfId = randomUUID();
        const runId = randomUUID();
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: wfId,
            parentSessionId: parentId,
            state: "published",
            runId,
            runStatus: "running",
        });

        const activities = new Map();
        const deletedSessions = [];
        registerWorkflow(
            {
                registerOrchestrationVersioned() {},
                registerActivity(name, handler) { activities.set(name, handler); },
            },
            {
                store,
                catalog: { async getSession() { return null; }, async getSessionEvents() { return []; } },
                enabled: () => false,
                resolveToolBinding: async () => null,
                openToolExecutor: async () => { throw new Error("unused"); },
                authorizeParentNotification: async () => false,
                notifyParent: async () => {},
                deleteSession: async (sessionId) => { deletedSessions.push(sessionId); },
            },
        );
        const cancelActivity = activities.get(WORKFLOW_ACTIVITIES.cancel);
        assert.equal(typeof cancelActivity, "function");
        const actx = { getClient: () => ({ enqueueEvent: async () => {}, startOrchestrationVersioned: async () => {} }) };

        // Active marked run: cancel, done, and delete injected directly into controller are all refused.
        for (const command of ["cancel", "done", "delete"]) {
            await assert.rejects(
                () => cancelActivity(actx, { runId, command, reason: "injected", requestedBy: null }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
            await assert.rejects(
                () => cancelActivity(actx, { runId, command, reason: "agent-injected", requestedBy: parentId }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        assert.equal(deletedSessions.length, 0);
        assert.equal((await store.readRun(runId))?.status, "running");

        // After a stored admin cancel, the cancel activity only reconciles the stored end (elsewhere: true).
        const adminActor = { kind: "user", provider: "entra", subject: "admin-1", admin: true };
        await store.recordRunCancelRequest({
            workflowSessionId: wfId,
            runId,
            operationId: "op-admin-cancel-for-reconcile",
            requestSha256: jsonSha256({ op: "admin-cancel" }),
            reason: "admin cancelled",
            requestedBy: null,
            actor: adminActor,
        });
        assert.equal((await store.readRun(runId))?.status, "cancelled");

        const reconciled = await cancelActivity(actx, { runId, command: "cancel", reason: "admin cancelled", requestedBy: null });
        assert.equal(reconciled.status, "cancelled");
        assert.equal(reconciled.elsewhere, true);
        assert.equal(deletedSessions.length, 0);

        // Even after end, a raw delete or done command on a marked run is refused and never deletes the session.
        for (const command of ["delete", "done"]) {
            await assert.rejects(
                () => cancelActivity(actx, { runId, command, reason: "after-end", requestedBy: null }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        assert.equal(deletedSessions.length, 0);
    } finally {
        await env.teardown();
    }
});

test("definition boundaries refuse marked definitions and manager session except internal attach", { skip: !DATABASE_URL }, async () => {
    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const managerId = randomUUID();
        const userSessionId = randomUUID();
        await createParentSession(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
        await createParentSession(pool, s, userSessionId, null);

        const compiled = compileWorkflow(SIMPLE_YAML);
        const userDefActor = { kind: "user", provider: "entra", subject: "u1" };
        const sessionDefActor = { kind: "session", sessionId: managerId };
        const systemDefActor = { kind: "system", name: "sandbox-manager" };
        const pkg = {
            packageId: "pkg-mgmt",
            packageName: "pilotswarm",
            semver: "1.0.0",
            sha256: compiled.yamlSha256,
            cardDigest: "card-digest-1",
        };
        const card = { name: "tools-sandbox-cleanup", description: "System cleanup" };

        // 1. requireSessionDefinitionsWritable refuses manager session and marked targets for ordinary actors.
        await assert.rejects(
            () => requireSessionDefinitionsWritable({ store }, managerId),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => requireSessionDefinitionsWritable({ store }, userSessionId, {
                target: { name: MARKER },
                operation: "save_definition",
                actor: { kind: "user", provider: "entra", subject: "u1" },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        // A session inside a Workflow may manage its own definitions, but never a locked system Workflow.
        const insideStore = { readWorkflowLineage: async () => ({ agentRoot: true }) };
        const insideSelf = { actor: { kind: "session", sessionId: userSessionId }, by: "session", policyActor: { kind: "agent", sessionId: userSessionId } };
        await assert.doesNotReject(() => requireSessionDefinitionsWritable({ store: insideStore }, userSessionId, {
            ...insideSelf, target: { name: "own-workflow" }, operation: "save_definition",
        }));
        await assert.rejects(
            () => requireSessionDefinitionsWritable({ store: insideStore }, userSessionId, {
                ...insideSelf, target: { name: MARKER }, operation: "save_definition",
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        // Allowed for manager_ensure start/attach_definition.
        await assert.doesNotReject(() => requireSessionDefinitionsWritable({ store }, managerId, {
            target: { name: MARKER },
            operation: "start",
            policyActor: { kind: "manager_ensure", marker: MARKER, sessionId: managerId },
        }));

        // 2. SessionDefinitionStore.save refuses saving marked name on user session OR any definition on manager session.
        await assert.rejects(
            () => store.sessionDefinitions.save({
                ownerSessionId: userSessionId,
                name: MARKER,
                yaml: SIMPLE_YAML,
                compiled,
                expected: null,
                actor: userDefActor,
                operationId: "op-def-save-marked-name",
                requestSha256: jsonSha256({ op: "save-marked" }),
                seenBySession: false,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => store.sessionDefinitions.save({
                ownerSessionId: managerId,
                name: "other-workflow",
                yaml: SIMPLE_YAML,
                compiled,
                expected: null,
                actor: sessionDefActor,
                operationId: "op-def-save-on-mgr",
                requestSha256: jsonSha256({ op: "save-on-mgr" }),
                seenBySession: true,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        // Copy of a marked definition is also refused at store save.
        await assert.rejects(
            () => store.sessionDefinitions.save({
                ownerSessionId: userSessionId,
                name: "my-copy",
                yaml: SIMPLE_YAML,
                compiled,
                expected: null,
                actor: userDefActor,
                operationId: "op-def-copy-marked",
                requestSha256: jsonSha256({ op: "copy-marked" }),
                seenBySession: false,
                copiedFrom: { definitionId: randomUUID(), name: MARKER, revision: 1, package: null },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        // 3. SessionDefinitionStore.attachPackage: refuses ordinary attach; allows internalSystemAttach with matching marker.
        await assert.rejects(
            () => store.sessionDefinitions.attachPackage({
                ownerSessionId: managerId,
                name: MARKER,
                yaml: SIMPLE_YAML,
                compiled,
                package: pkg,
                card,
                actor: userDefActor,
                operationId: "op-attach-deny",
                requestSha256: jsonSha256({ op: "attach-deny" }),
                seenBySession: false,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => store.sessionDefinitions.attachPackage({
                ownerSessionId: managerId,
                name: MARKER,
                yaml: SIMPLE_YAML,
                compiled,
                package: pkg,
                card,
                actor: systemDefActor,
                operationId: "op-attach-wrong-marker",
                requestSha256: jsonSha256({ op: "attach-wrong" }),
                seenBySession: false,
                internalSystemAttach: { marker: "pilotswarm/other", managerSessionId: managerId },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        const attached = await store.sessionDefinitions.attachPackage({
            ownerSessionId: managerId,
            name: MARKER,
            yaml: SIMPLE_YAML,
            compiled,
            package: pkg,
            card,
            actor: systemDefActor,
            operationId: "op-attach-internal-ok",
            requestSha256: jsonSha256({ op: "attach-ok" }),
            seenBySession: false,
            internalSystemAttach: { marker: MARKER, managerSessionId: managerId },
        });
        assert.equal(attached.receipt.name, MARKER);
        assert.equal(attached.receipt.revision, 1);

        // 4. SessionDefinitionStore.deleteDefinition refuses deleting the attached marked definition even with allowLocked: true.
        await assert.rejects(
            () => store.sessionDefinitions.deleteDefinition({
                ownerSessionId: managerId,
                definitionId: attached.receipt.definitionId,
                actor: userDefActor,
                operationId: "op-del-marked",
                requestSha256: jsonSha256({ op: "del-marked" }),
                allowLocked: true,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        // 5. Higher-level session-definitions service functions refuse marked targets / manager session.
        const defHost = { store, catalog: {}, duroxideClient: {} };
        await assert.rejects(
            () => saveSessionWorkflowDefinition(defHost, {
                ownerSessionId: managerId,
                name: "test-wf",
                yaml: SIMPLE_YAML,
                expected: null,
                actor: userDefActor,
                operationId: "op-svc-save-mgr",
                by: "person",
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => deleteSessionWorkflowDefinition(defHost, {
                ownerSessionId: managerId,
                definitionId: attached.receipt.definitionId,
                actor: userDefActor,
                operationId: "op-svc-del-mgr",
                allowLocked: true,
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => attachSessionPackageWorkflow(defHost, {
                ownerSessionId: userSessionId,
                ref: MARKER,
                viewer: null,
                actor: userDefActor,
                operationId: "op-svc-attach-marked",
                by: "person",
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => copySessionPackageWorkflow(defHost, {
                ownerSessionId: managerId,
                definitionId: attached.receipt.definitionId,
                actor: userDefActor,
                operationId: "op-svc-copy-marked",
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
    } finally {
        await env.teardown();
    }
});

// ─── Raw command ingress guard tests (candidate 8, T28) ──────────────────────────────────────

test("enqueueGuardedSessionEvent refuses marked sessions and test runs for enqueue and raise across all actors", async () => {
    const policyMod = await import("../../dist/workflow/system-workflow-policy.js");
    const { enqueueGuardedSessionEvent } = policyMod;
    assert.equal(typeof enqueueGuardedSessionEvent, "function", "enqueueGuardedSessionEvent must be exported");

    const markedSessionId = "marked-wf-session-1";
    const unmarkedSessionId = "agent-session-1";
    const markedTestRunId = "marked-test-run-1";
    const unmarkedTestRunId = "unmarked-test-run-1";

    const markerReader = {
        async readSessionSystemRef(id) {
            return id === markedSessionId ? MARKER : null;
        },
        async readRun(runId) {
            if (runId === markedTestRunId) return { systemRef: MARKER, workflowSessionId: markedSessionId };
            if (runId === unmarkedTestRunId) return { systemRef: null, workflowSessionId: unmarkedSessionId };
            return null;
        },
    };

    const enqueued = [];
    const raised = [];
    let beforeSendCalls = 0;
    const duroxideClient = {
        async enqueueEvent(instanceId, queueName, payload) {
            enqueued.push({ instanceId, queueName, payload });
        },
        async raiseEvent(instanceId, eventName, payload) {
            raised.push({ instanceId, eventName, payload });
        },
    };

    // Every actor kind (including portal_admin, manager_ensure, owner_cascade) is refused on raw_command.
    for (const kind of SYSTEM_WORKFLOW_POLICY_ACTOR_KINDS) {
        const actor = makeActor(kind);
        await assert.rejects(
            () => enqueueGuardedSessionEvent({
                duroxideClient,
                markerReader,
                instanceId: `session-${markedSessionId}`,
                queueName: "messages",
                payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: `c-${kind}` }),
                actor,
                beforeSend: () => { beforeSendCalls += 1; },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
    }

    // Mode "raise" is also refused for a marked controller instance.
    await assert.rejects(
        () => enqueueGuardedSessionEvent({
            mode: "raise",
            duroxideClient,
            markerReader,
            instanceId: `session-${markedSessionId}`,
            eventName: "end",
            payload: {},
            beforeSend: () => { beforeSendCalls += 1; },
        }),
        (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
    );

    // Explicit sessionId carrying a marked workflow is refused even if instanceId lacks the session- prefix.
    await assert.rejects(
        () => enqueueGuardedSessionEvent({
            duroxideClient,
            markerReader,
            instanceId: `custom-${markedSessionId}`,
            queueName: "messages",
            payload: JSON.stringify({ type: "cmd", cmd: "delete", id: "c-explicit" }),
            sessionId: markedSessionId,
            beforeSend: () => { beforeSendCalls += 1; },
        }),
        (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
    );

    // wft-<runId> targeting a marked run is also refused.
    await assert.rejects(
        () => enqueueGuardedSessionEvent({
            duroxideClient,
            markerReader,
            instanceId: `wft-${markedTestRunId}`,
            queueName: "messages",
            payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: "c-wft" }),
            beforeSend: () => { beforeSendCalls += 1; },
        }),
        (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
    );

    // Marker read failures fail closed (never enqueue).
    await assert.rejects(
        () => enqueueGuardedSessionEvent({
            duroxideClient,
            markerReader: {
                async readSessionSystemRef() {
                    throw new Error("simulated pg outage");
                },
            },
            instanceId: `session-${unmarkedSessionId}`,
            queueName: "messages",
            payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: "c-err" }),
            beforeSend: () => { beforeSendCalls += 1; },
        }),
        /simulated pg outage/,
    );

    assert.equal(enqueued.length, 0);
    assert.equal(raised.length, 0);
    assert.equal(beforeSendCalls, 0);

    // Unmarked session succeeds for enqueue, raise, and wft-<unmarkedTestRunId>, running beforeSend first.
    const order = [];
    await enqueueGuardedSessionEvent({
        duroxideClient: {
            async enqueueEvent(instanceId, queueName, payload) {
                order.push("enqueue");
                enqueued.push({ instanceId, queueName, payload });
            },
        },
        markerReader,
        instanceId: `session-${unmarkedSessionId}`,
        queueName: "messages",
        payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: "c-ok" }),
        beforeSend: async () => { order.push("beforeSend"); },
    });
    assert.deepEqual(order, ["beforeSend", "enqueue"]);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].instanceId, `session-${unmarkedSessionId}`);

    await enqueueGuardedSessionEvent({
        mode: "raise",
        duroxideClient,
        markerReader,
        instanceId: `session-${unmarkedSessionId}`,
        eventName: "end",
        payload: { ok: true },
    });
    assert.equal(raised.length, 1);
    assert.deepEqual(raised[0], { instanceId: `session-${unmarkedSessionId}`, eventName: "end", payload: { ok: true } });

    await enqueueGuardedSessionEvent({
        duroxideClient,
        markerReader,
        instanceId: `wft-${unmarkedTestRunId}`,
        queueName: "messages",
        payload: "{}",
    });
    assert.equal(enqueued.length, 2);
});

test("raw command ingress boundaries refuse marked workflows against real PG16 store", { skip: !DATABASE_URL }, async () => {
    const policyMod = await import("../../dist/workflow/system-workflow-policy.js");
    const { enqueueGuardedSessionEvent } = policyMod;
    assert.equal(typeof enqueueGuardedSessionEvent, "function", "enqueueGuardedSessionEvent must be exported");

    const { PilotSwarmManagementClient } = await import("../../dist/management-client.js");
    const { PilotSwarmClient, PilotSwarmSession } = await import("../../dist/client.js");

    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const managerId = randomUUID();
        const markedWfId = randomUUID();
        const unmarkedWfId = randomUUID();
        const agentSessionId = randomUUID();
        const markedRunId = randomUUID();
        const unmarkedRunId = randomUUID();

        await createParentSession(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
        await createParentSession(pool, s, agentSessionId, null);
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: markedWfId,
            parentSessionId: managerId,
            runId: markedRunId,
            sessionSystemRef: MARKER,
            runSystemRef: MARKER,
        });
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: unmarkedWfId,
            parentSessionId: agentSessionId,
            runId: unmarkedRunId,
            sessionSystemRef: null,
            runSystemRef: null,
        });

        const enqueued = [];
        const fakeDuroxide = {
            async getStatus() { return { status: "Running" }; },
            async getInstanceInfo() { return { orchestrationVersion: "1.0.88" }; },
            async enqueueEvent(instanceId, queueName, payload) {
                enqueued.push({ instanceId, queueName, payload });
            },
        };
        const fakeCatalog = {
            workflowStore: () => store,
            async getSession() { return { sessionId: agentSessionId, sessionKind: "agent", state: "idle", isSystem: false }; },
            async requireSessionSandboxBinding() { return { kind: "null" }; },
        };

        // 1. Guarded helper directly against real WorkflowStore.
        await assert.rejects(
            () => enqueueGuardedSessionEvent({
                duroxideClient: fakeDuroxide,
                markerReader: store,
                instanceId: `session-${markedWfId}`,
                queueName: "messages",
                payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: "direct-1" }),
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.doesNotReject(() => enqueueGuardedSessionEvent({
            duroxideClient: fakeDuroxide,
            markerReader: store,
            instanceId: `session-${unmarkedWfId}`,
            queueName: "messages",
            payload: JSON.stringify({ type: "cmd", cmd: "cancel", id: "direct-unmarked" }),
        }));
        assert.equal(enqueued.length, 1);

        // 2. PilotSwarmManagementClient.sendCommand & cancelPendingMessage refuse marked workflow before enqueue.
        const mgmt = new PilotSwarmManagementClient({ store: DATABASE_URL });
        mgmt._started = true;
        mgmt._catalog = fakeCatalog;
        mgmt._duroxideClient = fakeDuroxide;

        for (const cmd of ["cancel", "delete", "done", "set_model", "regenerate"]) {
            await assert.rejects(
                () => mgmt.sendCommand(markedWfId, { cmd, id: `mgmt-${cmd}` }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
            );
        }
        await assert.rejects(
            () => mgmt.cancelPendingMessage(markedWfId, ["msg-1"]),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(enqueued.length, 1);

        // Unmarked agent session still works through management client.
        await mgmt.sendCommand(agentSessionId, { cmd: "cancel", id: "mgmt-ok" });
        await mgmt.cancelPendingMessage(agentSessionId, ["msg-ok"]);
        assert.equal(enqueued.length, 3);

        // 3. PilotSwarmClient.cancelPendingMessage and PilotSwarmSession.sendEvent / cancelPendingMessage refuse marked workflow.
        const sdkClient = new PilotSwarmClient({ store: DATABASE_URL });
        sdkClient._catalog = fakeCatalog;
        sdkClient.duroxideClient = fakeDuroxide;

        await assert.rejects(
            () => sdkClient.cancelPendingMessage(markedWfId, ["msg-c1"]),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        const markedSession = new PilotSwarmSession(markedWfId, sdkClient);
        await assert.rejects(
            () => markedSession.sendEvent("messages", { type: "cmd", cmd: "cancel", id: "sess-ev-1" }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => markedSession.cancelPendingMessage(["msg-s1"]),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(enqueued.length, 3);

        // Unmarked agent session still works through PilotSwarmSession.
        const agentSession = new PilotSwarmSession(agentSessionId, sdkClient);
        await agentSession.sendEvent("messages", { ping: true });
        await agentSession.cancelPendingMessage(["msg-s2"]);
        assert.equal(enqueued.length, 5);
    } finally {
        await env.teardown();
    }
});

test("_ensureOrchestrationAndSend refuses prompt to marked Workflow session before startOrchestrationVersioned or updateSession", { skip: !DATABASE_URL }, async () => {
    const policyMod = await import("../../dist/workflow/system-workflow-policy.js");
    const { assertGuardedSessionEventAllowed } = policyMod;
    assert.equal(typeof assertGuardedSessionEventAllowed, "function", "assertGuardedSessionEventAllowed must be exported");

    const { PilotSwarmClient, PilotSwarmSession } = await import("../../dist/client.js");
    const { PilotSwarmManagementClient } = await import("../../dist/management-client.js");

    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const managerId = randomUUID();
        const markedWfId = randomUUID();
        const markedRunId = randomUUID();

        await createParentSession(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: markedWfId,
            parentSessionId: managerId,
            runId: markedRunId,
            sessionSystemRef: MARKER,
            runSystemRef: MARKER,
        });

        // Stamp a known state & last_error on the marked workflow's session row so we can assert it stays untouched.
        await pool.query(
            `UPDATE ${s}.sessions SET state = 'pending', orchestration_id = NULL, last_error = 'prior-sentinel' WHERE session_id = $1`,
            [markedWfId],
        );
        const beforeRow = (await pool.query(
            `SELECT state, orchestration_id, last_error, updated_at FROM ${s}.sessions WHERE session_id = $1`,
            [markedWfId],
        )).rows[0];

        const startedOrchestrations = [];
        const enqueued = [];
        const sessionUpdates = [];

        // Even when duroxide reports NotFound (admitted-not-begun) and a catalog wrapper returns an
        // ordinary row, the top-of-method marker check must refuse BEFORE any start or update.
        const fakeDuroxide = {
            async getStatus() { return { status: "NotFound" }; },
            async getInstanceInfo() { return null; },
            async startOrchestrationVersioned(id, name, input, version) {
                startedOrchestrations.push({ id, name, input, version });
            },
            async enqueueEvent(instanceId, queueName, payload) {
                enqueued.push({ instanceId, queueName, payload });
            },
        };
        const fakeCatalog = {
            workflowStore: () => store,
            async getSession(id) {
                return { sessionId: id, sessionKind: "agent", state: "pending", isSystem: false };
            },
            async requireSessionSandboxBinding() { return { kind: "null" }; },
            async updateSession(id, patch) {
                sessionUpdates.push({ id, patch });
            },
        };

        const sdkClient = new PilotSwarmClient({ store: DATABASE_URL });
        sdkClient._catalog = fakeCatalog;
        sdkClient.duroxideClient = fakeDuroxide;

        const markedSession = new PilotSwarmSession(markedWfId, sdkClient);
        await assert.rejects(
            () => markedSession.send("do something"),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(startedOrchestrations.length, 0, "no orchestration may be started for a marked Workflow session");
        assert.equal(enqueued.length, 0, "no event may be enqueued for a marked Workflow session");
        assert.equal(sessionUpdates.length, 0, "session row must not be updated on refused prompt");

        const mgmt = new PilotSwarmManagementClient({ store: DATABASE_URL });
        mgmt._started = true;
        mgmt._catalog = fakeCatalog;
        mgmt._duroxideClient = fakeDuroxide;
        await assert.rejects(
            () => mgmt.sendMessage(markedWfId, "do something"),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(enqueued.length, 0);
        assert.equal(sessionUpdates.length, 0);

        const afterRow = (await pool.query(
            `SELECT state, orchestration_id, last_error, updated_at FROM ${s}.sessions WHERE session_id = $1`,
            [markedWfId],
        )).rows[0];
        assert.deepEqual(afterRow, beforeRow, "marked workflow session row must be completely unchanged");
    } finally {
        await env.teardown();
    }
});

// ─── Fix1: owner-ended cascade & shell-only lifecycle end-mark guard ──────────────────────────

test("applySessionCommandToWorkflow grants owner_cascade only to an ended parent's cancel cascade", { skip: !DATABASE_URL }, async () => {
    const {
        applyOperatorCommandToWorkflow,
        applySessionCommandToWorkflow,
    } = await import("../../dist/workflow/service.js");

    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const managerId = randomUUID();
        const otherSessionId = randomUUID();
        const wfId = randomUUID();
        const runId = randomUUID();

        await createParentSession(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
        await createParentSession(pool, s, otherSessionId, null);
        await pool.query(`UPDATE ${s}.sessions SET state = 'running' WHERE session_id = $1`, [managerId]);
        await seedMarkedWorkflow(pool, s, {
            workflowSessionId: wfId,
            parentSessionId: managerId,
            state: "published",
            runId,
            runStatus: "running",
        });

        const host = { store };

        // 1. While the parent manager session is still LIVE, every command through applySessionCommandToWorkflow
        //    is refused — including agent tool ids AND a forged cancel-cascade-* id.
        for (const [cmd, id] of [
            ["cancel", "cancel-inline-1"],
            ["cancel", "cancel-1-abcd1234"],
            ["cancel", "cancel-cascade-forged-1"],
            ["cancel", "delete-cascade-forged-1"],
            ["done", "done-cascade-forged-1"],
            ["delete", "delete-inline-1"],
        ]) {
            await assert.rejects(
                () => applySessionCommandToWorkflow(host, {
                    callerInstanceId: `session-${managerId}`,
                    targetSessionId: wfId,
                    command: { type: "cmd", cmd, id, args: { reason: "live parent attempt" }, requestedBy: managerId },
                }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
                `expected live parent ${cmd} (${id}) to be refused`,
            );
        }
        assert.equal((await store.readRun(runId))?.status, "running");

        // 2. Manager transitions to terminal ('cancelled'): DB trigger cancels the marked run while
        //    leaving the marked Workflow session row un-deleted (deleted_at IS NULL).
        await pool.query(
            `UPDATE ${s}.sessions SET state = 'cancelled', updated_at = now() WHERE session_id = $1`,
            [managerId],
        );
        assert.equal((await store.readRun(runId))?.status, "cancelled");

        // 3. Ended parent's cancel/delete cascade commands succeed with { action: "applied" }.
        for (const id of ["cancel-cascade-after-end-1", "delete-cascade-after-end-2"]) {
            const res = await applySessionCommandToWorkflow(host, {
                callerInstanceId: `session-${managerId}`,
                targetSessionId: wfId,
                command: { type: "cmd", cmd: "cancel", id, args: { reason: "Parent session cancelling" }, requestedBy: managerId },
            });
            assert.equal(res.action, "applied");
            assert.equal(res.receipt?.command, "cancel");
            assert.equal(res.receipt?.status, "cancelled");
        }

        // 4. Even after the parent ended: non-cascade ids, done/delete commands, operator path, and
        //    non-parent callers remain refused.
        for (const [cmd, id] of [
            ["cancel", "cancel-inline-after-end"],
            ["cancel", "cancel-2-abcd1234"],
            ["done", "done-cascade-after-end"],
            ["delete", "delete-cascade-after-end-del"],
        ]) {
            await assert.rejects(
                () => applySessionCommandToWorkflow(host, {
                    callerInstanceId: `session-${managerId}`,
                    targetSessionId: wfId,
                    command: { type: "cmd", cmd, id, args: { reason: "not allowed" }, requestedBy: managerId },
                }),
                (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
                `expected ended parent ${cmd} (${id}) to be refused`,
            );
        }

        await assert.rejects(
            () => applyOperatorCommandToWorkflow(host, {
                targetSessionId: wfId,
                command: { type: "cmd", cmd: "cancel", id: "cancel-cascade-operator-1", args: { reason: "operator" } },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );

        await assert.rejects(
            () => applySessionCommandToWorkflow(host, {
                callerInstanceId: `session-${otherSessionId}`,
                targetSessionId: wfId,
                command: { type: "cmd", cmd: "cancel", id: "cancel-cascade-stranger-1", args: { reason: "stranger" }, requestedBy: otherSessionId },
            }),
            (err) => err instanceof WorkflowStoreError && err.code === "FORBIDDEN",
        );
    } finally {
        await env.teardown();
    }
});

test("_sendLifecycleCommand refuses a shell-only marked workflow before recording session.end_requested", { skip: !DATABASE_URL }, async () => {
    const { PilotSwarmManagementClient } = await import("../../dist/management-client.js");

    const env = await setupStoreSchema();
    try {
        const { pool, s, store } = env;
        const managerId = randomUUID();
        const shellOnlyId = randomUUID();

        await createParentSession(pool, s, managerId, SANDBOX_MANAGER_AGENT_ID);
        await pool.query(
            `SELECT ${s}.cms_create_workflow_session($1, $2, '{}'::jsonb, $3)`,
            [shellOnlyId, managerId, MARKER],
        );

        const recordedEvents = [];
        const enqueued = [];
        const mgmt = new PilotSwarmManagementClient({ store: DATABASE_URL });
        mgmt._started = true;
        mgmt._catalog = {
            workflowStore: () => store,
            async getSession(id) {
                const now = new Date();
                return {
                    sessionId: id,
                    sessionKind: "workflow",
                    state: "running",
                    isSystem: false,
                    createdAt: now,
                    updatedAt: now,
                };
            },
            async recordEvents(sessionId, events) {
                recordedEvents.push({ sessionId, events });
            },
        };
        mgmt._duroxideClient = {
            async getStatus() { return { status: "Running" }; },
            async getInstanceInfo() { return { orchestrationVersion: "1.0.88" }; },
            async enqueueEvent(instanceId, queueName, payload) {
                enqueued.push({ instanceId, queueName, payload });
            },
        };

        await assert.rejects(
            () => mgmt.cancelSession(shellOnlyId, "refused shell cancel"),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        await assert.rejects(
            () => mgmt.completeSession(shellOnlyId, "refused shell done", { wait: false }),
            (err) => err instanceof WorkflowStoreError && err.code === SYSTEM_WORKFLOW_LOCKED,
        );
        assert.equal(recordedEvents.length, 0, "refused lifecycle command must not record session.end_requested");
        assert.equal(enqueued.length, 0, "refused lifecycle command must not enqueue to Duroxide");
    } finally {
        await env.teardown();
    }
});

test("a message and its answer to an ordinary session do not read the marker of the target again", async () => {
    const { sendInternalSessionMessage, replyInternalSessionMessage } = await import("../../dist/session-messages.js");
    const { DURABLE_SESSION_LATEST_VERSION } = await import("../../dist/orchestration-version.js");
    const reads = [], sent = [];
    const rows = new Map([["msg-a", { systemRef: null }], ["msg-b", { systemRef: null }], ["msg-old", {}], ["msg-marked", { systemRef: "tools-sandbox-cleanup" }]]
        .map(([sessionId, more]) => [sessionId, { sessionId, state: "running", parentSessionId: null, isSystem: false, ...more }]));
    const runtime = {
        catalog: { ...DEFAULT_IDENTITY, getSession: async id => rows.get(id) ?? null, workflowStore: () => ({ async readSessionSystemRef(id) { reads.push(id); return null; } }) },
        duroxideClient: { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: DURABLE_SESSION_LATEST_VERSION }), enqueueEvent: async id => { sent.push(id); } },
    };
    const { requestId } = await sendInternalSessionMessage(runtime, { fromSessionId: "msg-a", toSessionId: "msg-b", subject: "s", body: "b" });
    await replyInternalSessionMessage(runtime, { requestId, fromSessionId: "msg-b", toSessionId: "msg-a", body: "b" });
    assert.deepEqual(reads, []);
    await assert.rejects(sendInternalSessionMessage(runtime, { fromSessionId: "msg-a", toSessionId: "msg-marked", subject: "s", body: "b" }), { code: "SYSTEM_WORKFLOW_LOCKED" });
    // A catalog that does not know the marker: it is read.
    await sendInternalSessionMessage(runtime, { fromSessionId: "msg-a", toSessionId: "msg-old", subject: "s", body: "b" });
    assert.deepEqual(reads, ["msg-old"]);
    assert.deepEqual(sent, ["session-msg-b", "session-msg-a", "session-msg-old"]);
});

test("resolveSystemWorkflowMarkerReader prefers catalog, falls back to client accessor, allows null, and fails closed on read error", async () => {
    const {
        resolveSystemWorkflowMarkerReader,
        assertGuardedSessionEventAllowed,
    } = await import("../../dist/workflow/system-workflow-policy.js");

    const catalogReader = { async readSessionSystemRef() { return null; } };
    const clientReader = { async readSessionSystemRef() { return null; } };

    // 1. Catalog store is preferred; client accessor is not invoked when catalog provides one.
    let clientAccessorCalls = 0;
    const fromCatalog = resolveSystemWorkflowMarkerReader(
        { workflowStore: () => catalogReader },
        { _workflowStoreOrNull: () => { clientAccessorCalls += 1; return clientReader; } },
    );
    assert.equal(fromCatalog, catalogReader);
    assert.equal(clientAccessorCalls, 0);

    // 2. Client accessor is used when catalog is missing or lacks workflowStore.
    assert.equal(
        resolveSystemWorkflowMarkerReader(undefined, { _workflowStoreOrNull: () => clientReader }),
        clientReader,
    );
    assert.equal(
        resolveSystemWorkflowMarkerReader({}, { _workflowStoreOrNull: () => clientReader }),
        clientReader,
    );

    // 3. Returns null when neither catalog nor client provides a store (including test doubles without _workflowStoreOrNull),
    //    and assertGuardedSessionEventAllowed allows when markerReader is null.
    const noReader = resolveSystemWorkflowMarkerReader({}, {});
    assert.equal(noReader, null);
    assert.equal(resolveSystemWorkflowMarkerReader(null, null), null);
    await assert.doesNotReject(() => assertGuardedSessionEventAllowed({
        markerReader: noReader,
        instanceId: "session-unbacked-1",
        sessionId: "unbacked-1",
    }));

    // 4. Fail closed: when a resolved reader throws on read, assertGuardedSessionEventAllowed rejects.
    const readBoom = new Error("store read failed");
    const failingReader = resolveSystemWorkflowMarkerReader(
        { workflowStore: () => ({ async readSessionSystemRef() { throw readBoom; } }) },
        {},
    );
    assert.ok(failingReader);
    await assert.rejects(
        () => assertGuardedSessionEventAllowed({
            markerReader: failingReader,
            instanceId: "session-fail-closed-1",
            sessionId: "fail-closed-1",
        }),
        (err) => err === readBoom,
    );
});
