/**
 * Workflow readWorkflow in direct mode (decision read-workflow-transport,
 * option A), on real PostgreSQL: the management client's human read adapter.
 * It returns readWorkflowView's bounded view of the workflow (the same
 * object the read_workflow tool builds its answer from) without the YAML,
 * and changes nothing. A missing or deleted session is NOT_FOUND, a session
 * that is not a Workflow WORKFLOW_NOT_FOUND, a run that is not one
 * of the workflow's runs RUN_NOT_FOUND, and an invalid run id
 * INVALID_REQUEST, each with its HTTP status. The caller's authorization is
 * the portal's session:read gate (web/test/workflow-read-runtime.test.mjs);
 * nothing here passes through the agent tool's parent check.
 */
import { describe, it, expect } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createManagementClient } from "../helpers/local-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { WORKFLOW_CONTROLLER_VERSION, workflowLiveControllerInstanceId, workflowTestControllerInstanceId } from "../../src/workflow/runtime.ts";
import { formattedWorkflowYaml, readWorkflowFromTool, readWorkflowModel, readWorkflowDefinitionRevision, readWorkflowStepInput, readWorkflowView,
    workflowReaderView } from "../../src/workflow/tools.ts";
import { buildResultJson } from "../../src/session-proxy.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

const YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: read-api, version: "1.0.0" }
initial: step
states:
  step:
    type: script
    source: |
      await setResult("ok", { n: 3 });
    transition: { next: { ok: done } }
  done: { type: terminal, outcome: succeeded }
`;

async function refused(call, code, status) {
    let caught;
    try { await call(); } catch (error) { caught = error; }
    expect(caught?.code, caught?.message).toBe(code);
    expect(caught?.status).toBe(status);
}

/**
 * A published workflow child of a new parent with its admitted live run (nothing runs it): its ids. With `testRunId`, the
 * workflow is first a draft with that test run admitted (of-06: only a draft is tested), then published with its live run,
 * so the test run stands beside the live run as one begun before publication does.
 */
async function liveWorkflow(catalog, label, { testRunId = null } = {}) {
    const store = catalog.workflowStore();
    const owner = { provider: "test", subject: `${label}-${randomUUID()}` };
    const parent = randomUUID();
    await catalog.createSession(parent, { owner, ...rootBinding() });
    const workflowSessionId = randomUUID();
    const runId = randomUUID();
    const compiled = compileWorkflow(YAML);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    expect((await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
        creationConfig: { workflow: { requestSha256: label } } })).created).toBe(true);
    const live = { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId), inputsText: "{}", kvText: "{}",
        testAgentMode: null };
    await store.createDefinition({
        workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: YAML, compiled, actor: { kind: "system", name: `${label}-test` },
        operationId: "create", requestSha256: label, publish: testRunId === null, title: `Workflow: ${label}`,
        start: testRunId === null ? live : null,
    });
    if (testRunId !== null) {
        await store.startTest({
            workflowSessionId, expectedRevision: 1, definitionHash: compiled.yamlSha256, operationId: "test-1", requestSha256: label,
            start: { runId: testRunId, mode: "test", controllerInstanceId: workflowTestControllerInstanceId(testRunId), inputsText: "{}", kvText: "{}",
                testAgentMode: "mocked", controllerVersion: WORKFLOW_CONTROLLER_VERSION },
        });
        await store.publish({ workflowSessionId, expectedRevision: 1, definitionHash: compiled.yamlSha256, operationId: "publish",
            requestSha256: label, start: live });
    }
    return { parent, workflowSessionId, runId, definitionHash: compiled.yamlSha256 };
}

/** Every row of one section, newest first, by following the read's cursors from the view (`first`) with pages of `limit`. */
async function followPages(store, workflowSessionId, runId, first, section, limit, key) {
    const page = section === "interceptions" ? first.run.test.interceptions
        : section === "executions" ? first.run.nodeExecutions : first.run[section];
    const seen = [...page].reverse().map(row => row[key]);
    let next = first.run.pages[section].nextCursor;
    let pages = 1;
    while (next !== null) {
        const read = await readWorkflowView(store, workflowSessionId, { runId, cursor: next, limit });
        expect(read).toMatchObject({ workflowId: workflowSessionId, runId, section, order: "newest_first", limit });
        expect(read.items.length).toBeLessThanOrEqual(limit);
        seen.push(...[...read.items].reverse().map(row => row[key]));
        next = read.nextCursor;
        pages += 1;
    }
    return { seen, pages };
}

describe("workflow readWorkflow (direct management client)", () => {
    it("reads recorded run times for both the list and selected run through SDK and agent", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const mgmt = await createManagementClient(env);
        try {
            const { parent, workflowSessionId, runId } = await liveWorkflow(catalog, "read-run-times");
            const store = catalog.workflowStore();
            const createdAt = "2026-01-01T00:00:00.000Z";
            const finishedAt = "2026-01-01T00:00:05.000Z";
            await catalog.pool.query(`UPDATE "${env.cmsSchema}".workflow_runs SET created_at = $2 WHERE run_id = $1`, [runId, createdAt]);
            const read = () => readWorkflowView(store, workflowSessionId);
            const running = await read();
            expect(running.runs[0]).toMatchObject({ runId, createdAt, finishedAt: null });
            expect(running.run).toMatchObject({ runId, createdAt, finishedAt: null });
            await catalog.pool.query(`UPDATE "${env.cmsSchema}".workflow_runs SET status = 'completed', finished_at = $2 WHERE run_id = $1`,
                [runId, finishedAt]);
            const tool = JSON.parse(await readWorkflowFromTool({ workflow_id: workflowSessionId }, { callerSessionId: parent, host: { catalog, store } }));
            for (const result of [await read(), await mgmt.readWorkflow(workflowSessionId), tool]) {
                expect(result.runs[0]).toMatchObject({ runId, createdAt, finishedAt });
                expect(result.run).toMatchObject({ runId, createdAt, finishedAt });
            }
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("reads the recorded agent model for the visit in open rows, pages and execution details", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        try {
            const store = catalog.workflowStore();
            const { workflowSessionId, runId } = await liveWorkflow(catalog, "read-used-model");
            const older = `${runId}-agent`;
            const latest = `${runId}-latest`;
            await catalog.pool.query(`INSERT INTO "${env.cmsSchema}".workflow_node_executions
                (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256, state, entered_at)
                VALUES ($1,$3,'root','step',1,'agent','{}','agent-input','pending','2026-01-01T00:00:00Z'),
                       ($2,$3,'root','step',2,'agent','{}','other-input','pending','2026-01-02T00:00:00Z')`, [older, latest, runId]);
            const used = { model: "test:actual", reasoningEffort: "high", contextTier: "long_context", source: "session" };
            const event = data => ({ eventType: "workflow.agent_spawned", data });
            await catalog.recordEvents(workflowSessionId, [
                event({ runId, nodeExecutionId: older, model: { ...used, privateField: "not-an-output-field" } }),
                event({ runId: "another-run", nodeExecutionId: older, model: { ...used, model: "test:wrong-run" } }),
            ]);
            const view = await readWorkflowView(store, workflowSessionId, { limit: 1 });
            expect(view.run.openExecutions[0]).toMatchObject({ nodeExecutionId: older });
            expect(view.run.openExecutions[0].agentModel).toEqual(used);
            expect(view.run.nodeExecutions[0]).toMatchObject({ nodeExecutionId: latest });
            expect(view.run.nodeExecutions[0]).not.toHaveProperty("agentModel");
            const overview = await readWorkflowView(store, workflowSessionId);
            expect(overview.run.nodeExecutions[0].agentModel).toEqual(used);
            const page = await readWorkflowView(store, workflowSessionId, { cursor: view.run.pages.executions.nextCursor, limit: 1 });
            expect(page.items[0].agentModel).toEqual(used);
            const detail = await readWorkflowView(store, workflowSessionId, { executionId: older });
            expect(detail.execution.agentModel).toEqual(used);
            const copy = await liveWorkflow(catalog, "read-reused-model");
            const visit = `${copy.runId}-copied`;
            await catalog.pool.query(`INSERT INTO "${env.cmsSchema}".workflow_node_executions
                (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256, state, entered_at, completed_at,
                 outcome, result_kind, output, winner,
                 reused_from_execution_id, reused_from_run_id, reused_from_workflow_session_id, reused_at)
                VALUES ($1,$2,'root','step',1,'agent','{}','agent-input','completed',now(),now(),
                        'ok','business','{}','agent',$3,$4,$5,now())`,
            [visit, copy.runId, older, runId, workflowSessionId]);
            const reused = await readWorkflowView(store, copy.workflowSessionId, { executionId: visit });
            expect(reused.execution.agentModel).toEqual(used);
        } finally {
            await catalog.close();
        }
    });

    it("a deleted ordinary child outcome is still not a Workflow", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const mgmt = await createManagementClient(env);
        try {
            const owner = { provider: "test", subject: `read-ordinary-${randomUUID()}` };
            const parent = randomUUID();
            const child = randomUUID();
            await catalog.createSession(parent, { owner, ...rootBinding() });
            await catalog.createSession(child, { parentSessionId: parent, owner });
            const ordinary = buildResultJson({ kind: "workflow", verdict: "success", summary: "ordinary child" },
                { sessionId: child, parentSessionId: parent }, null, null, "success");
            await catalog.upsertChildOutcome({
                childSessionId: child, parentSessionId: parent, verdict: ordinary.verdict,
                resultJson: ordinary.resultJson,
            });
            expect((await catalog.getChildOutcome(child))?.outcomeType).toBe("agent");
            await catalog.softDeleteSession(child);
            await refused(() => mgmt.readWorkflow(child), "WORKFLOW_NOT_FOUND", 404);
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("reads a workflow's bounded view without its YAML, changes nothing, and refuses what is not one with a status", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const mgmt = await createManagementClient(env);
        try {
            const store = catalog.workflowStore();
            const owner = { provider: "test", subject: `read-${randomUUID()}` };
            const parent = randomUUID();
            await catalog.createSession(parent, { owner, ...rootBinding() });
            const workflowSessionId = randomUUID();
            const runId = randomUUID();
            const compiled = compileWorkflow(YAML);
            expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
            expect((await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
                creationConfig: { workflow: { requestSha256: "read-api" } } })).created).toBe(true);
            await store.createDefinition({
                workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: YAML, compiled, actor: { kind: "system", name: "read-api-test" },
                operationId: "create", requestSha256: "read-api", publish: true, title: "Workflow: read-api",
                start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId), inputsText: "{}", kvText: "{}",
                    testAgentMode: null },
            });

            // The live run by default, or the run named; the YAML is not included. These tests run with test mode on, so the
            // read lists test runs and says so (testMode, review UI-5), as the store's view does when asked to show them.
            const view = await mgmt.readWorkflow(workflowSessionId);
            // Every management client takes a person's commands (owner 2026-11-08T15:30Z): its read adds what a person may do.
            const { personCommands, pins, ...stored } = view;
            expect(pins).toEqual([]);
            expect(stored).toEqual(await readWorkflowView(store, workflowSessionId, { runId: null, hideTestRuns: false }));
            // The one controller takes a graceful stop, so a run a person may stop says so.
            expect(personCommands).toMatchObject({ operations: expect.arrayContaining(["pause", "resume", "cancel", "stop"]), restriction: null,
                run: { runId, stop: true } });
            expect(view.testMode).toBe(true);
            expect(view).toMatchObject({ workflowId: workflowSessionId, definition: { state: "published", currentRevision: 1, source: null },
                revision: { revision: 1, valid: true }, run: { runId, mode: "live" } });
            expect(view.revision).not.toHaveProperty("yaml");
            // The graph is the stored IR, kept as canonical JSON (its pinned hash covers that text), so its states come in the IR's
            // key order, not the YAML's: what matters is which states there are and how they connect.
            expect(view.graph?.states?.map(state => state.id).sort()).toEqual(["done", "step"]);
            expect(view.graph).toMatchObject({ revision: 1, initial: "step" });
            expect(view.graph.states.find(state => state.id === "step")).toMatchObject({ type: "script", next: { ok: "done" } });
            expect(view.graph.states.find(state => state.id === "done")).toMatchObject({ type: "terminal", outcome: "succeeded" });
            expect(await mgmt.readWorkflow(workflowSessionId, { runId })).toEqual(view);
            // Reading changes nothing.
            expect(await store.readRun(runId)).toMatchObject({ status: "admitted" });
            expect(await mgmt.readWorkflow(workflowSessionId)).toEqual(view);

            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: randomUUID() }), "RUN_NOT_FOUND", 404);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: "" }), "INVALID_REQUEST", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: "  " }), "INVALID_REQUEST", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: 5 }), "INVALID_REQUEST", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: "r".repeat(257) }), "INVALID_REQUEST", 400);
            // A page or an execution's value is read under the same adapter, with the read's own codes and statuses.
            await refused(() => mgmt.readWorkflow(workflowSessionId, { executionId: randomUUID() }), "EXECUTION_NOT_FOUND", 404);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { executionId: "" }), "WORKFLOW_READ_INVALID", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { limit: 0 }), "WORKFLOW_READ_INVALID", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { limit: "5" }), "WORKFLOW_READ_INVALID", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { cursor: { v: 1 } }), "WORKFLOW_CURSOR_INVALID", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { cursor: "next" }), "WORKFLOW_CURSOR_INVALID", 400);
            expect(view.run.pages.executions).toEqual({ order: "newest_first", limit: 200, nextCursor: null, openComplete: true });
            // One revision of the run's variables, under the same adapter: its only revision, and one it does not have.
            expect((await mgmt.readWorkflow(workflowSessionId, { kvRevision: 1 })).kv).toEqual({ revision: 1, acceptedRevision: 1, keys: 0, bytes: 2, whole: true, entries: [] });
            await refused(() => mgmt.readWorkflow(workflowSessionId, { kvRevision: 2 }), "KV_REVISION_NOT_FOUND", 404);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { kvKey: "a" }), "WORKFLOW_READ_INVALID", 400);
            await refused(() => mgmt.readWorkflow(parent), "WORKFLOW_NOT_FOUND", 404);
            await refused(() => mgmt.readWorkflow(randomUUID()), "NOT_FOUND", 404);
            await catalog.softDeleteSession(workflowSessionId);
            const retained = await mgmt.readWorkflow(workflowSessionId);
            expect(retained).toMatchObject({ workflowId: workflowSessionId, deleted: true,
                retainedOutcome: { current: { status: "cancelled", parentSessionId: parent } } });
            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: "other" }), "RUN_NOT_FOUND", 404);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { runId: "too many connections" }), "RUN_NOT_FOUND", 404);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { executionId: "missing" }), "WORKFLOW_READ_INVALID", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { kvRevision: 1 }), "WORKFLOW_READ_INVALID", 400);
            await refused(() => mgmt.readWorkflow(workflowSessionId, { cursor: { v: 1 } }), "WORKFLOW_READ_INVALID", 400);
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    });

    it("shows sanitized Decision usage evidence in open, paged and individual execution reads", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const db = new pg.Client({ connectionString: env.store });
        await db.connect();
        try {
            const store = catalog.workflowStore();
            const workflow = await liveWorkflow(catalog, "read-decision-inference");
            const pendingId = `${workflow.runId}-decision`;
            const recentId = `${workflow.runId}-recent`;
            await db.query(`INSERT INTO "${env.cmsSchema}".workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256,
                     state, effect_attempts, entered_at)
                VALUES
                    ($1,$3,'root','step',1,'decision','{}','input-secret','pending',2,'2026-01-01T00:00:00Z'),
                    ($2,$3,'root','step',2,'decision','{}','recent-secret','pending',1,'2026-01-02T00:00:00Z')`,
                [pendingId, recentId, workflow.runId]);
            await db.query(`INSERT INTO "${env.cmsSchema}".provider_inference_operations
                    (operation_id, attempt, capability, purpose, session_id, workflow_run_id, node_execution_id,
                     provider_name, model_qualified, owner_user_id, charge_class, agent_id,
                     tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, tokens_total, settled_at, latency_ms)
                VALUES
                    ($1,1,'decision','purpose-secret',NULL,$2,$1,'provider-secret','provider:model-secret',NULL,'user','agent-secret',
                     NULL,NULL,NULL,NULL,NULL,'2026-01-01T00:00:01Z',NULL),
                    ($1,2,'decision','purpose-secret',NULL,$2,$1,'provider-secret','provider:model-secret',NULL,'user','agent-secret',
                     NULL,NULL,NULL,NULL,NULL,NULL,NULL),
                    ($3,1,'decision','purpose-secret',NULL,$2,$3,'provider-secret','provider:model-secret',NULL,'user','agent-secret',
                     10,2,4,0,12,'2026-01-02T00:00:01Z',412)`, [pendingId, workflow.runId, recentId]);

            const overview = await readWorkflowView(store, workflow.workflowSessionId, { limit: 1 });
            expect(overview.run.openExecutions.map(row => row.nodeExecutionId)).toEqual([pendingId]);
            const fromPage = overview.run.nodeExecutions[0].decisionInference;
            const fromOpen = overview.run.openExecutions[0].decisionInference;
            const page = await readWorkflowView(store, workflow.workflowSessionId, {
                runId: workflow.runId, cursor: overview.run.pages.executions.nextCursor, limit: 1,
            });
            expect(page.items.map(row => row.nodeExecutionId)).toEqual([pendingId]);
            const individual = (await readWorkflowView(store, workflow.workflowSessionId, { executionId: pendingId })).execution;
            const expected = [
                { nodeExecutionId: pendingId, attempt: 1, usageKnown: false, usageState: "not_reported", latencyMs: null },
                { nodeExecutionId: pendingId, attempt: 2, usageKnown: null, usageState: "pending", latencyMs: null },
            ];
            expect(fromPage).toEqual([{ nodeExecutionId: recentId, attempt: 1, usageKnown: true, usageState: "known", latencyMs: 412 }]);
            for (const evidence of [fromOpen, page.items[0].decisionInference, individual.decisionInference]) {
                expect(evidence).toEqual(expected);
                for (const item of evidence) {
                    expect(Object.keys(item).sort()).toEqual(["attempt", "latencyMs", "nodeExecutionId", "usageKnown", "usageState"]);
                }
            }
            await db.query(`UPDATE "${env.cmsSchema}".workflow_node_executions
                    SET state = 'completed', outcome = 'scored', result_kind = 'business', winner = 'effect',
                        output = $2::jsonb, completed_at = '2026-01-01T00:00:02Z'
                    WHERE node_execution_id = $1`, [pendingId, JSON.stringify({ questionType: "score", outcome: "scored",
                        score: 1, levels: [{ label: "Minor", probability: 1 }], model: { qualified: "decision:model" } })]);
            const completed = (await readWorkflowView(store, workflow.workflowSessionId, { executionId: pendingId })).execution;
            expect(completed.decisionInference).toEqual([
                { nodeExecutionId: pendingId, attempt: 1, usageKnown: false, usageState: "not_reported", latencyMs: null },
                { nodeExecutionId: pendingId, attempt: 2, usageKnown: null, usageState: "settlement_incomplete", latencyMs: null },
            ]);
            const serialized = JSON.stringify({ fromPage, fromOpen, paged: page.items[0].decisionInference,
                individual: individual.decisionInference, completed: completed.decisionInference });
            for (const secret of ["provider-secret", "model-secret", "purpose-secret", "agent-secret", "tokens", "payload", "hash"]) {
                expect(serialized).not.toContain(secret);
            }
        } finally {
            await db.end();
            await catalog.close();
        }
    });

    it("returns a bounded semantic Decision summary when a valid output exceeds the generic 500-character preview", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const db = new pg.Client({ connectionString: env.store });
        await db.connect();
        try {
            const store = catalog.workflowStore();
            const workflow = await liveWorkflow(catalog, "read-decision-long-output");
            const nodeExecutionId = `${workflow.runId}-decision-long`;
            const longLevel = `Critical ${"x".repeat(620)}`;
            const output = {
                questionType: "score", outcome: "scored", score: 2.37,
                levels: [
                    { label: "Cosmetic", probability: 0.01 },
                    { label: "Minor", probability: 0.07 },
                    { label: "Major", probability: 0.5 },
                    { label: longLevel, probability: 0.42 },
                ],
                model: { qualified: "decision:review" },
                attemptId: "attempt-secret", requestId: "request-secret",
                providerPayload: { raw: "provider-secret" }, latencyMs: 999, usage: { total: 100 },
            };
            expect(JSON.stringify(output).length).toBeGreaterThan(500);
            await db.query(`INSERT INTO "${env.cmsSchema}".workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256,
                     state, outcome, result_kind, output, winner, entered_at, completed_at)
                VALUES ($1,$2,'root','score',1,'decision','{}','input-hash','completed','scored','business',
                    $3::jsonb,'effect','2026-01-01T00:00:00Z','2026-01-01T00:00:01Z')`,
                [nodeExecutionId, workflow.runId, JSON.stringify(output)]);

            const view = await readWorkflowView(store, workflow.workflowSessionId);
            const row = view.run.nodeExecutions.find(item => item.nodeExecutionId === nodeExecutionId);
            expect(row.outputPreview).toHaveLength(501);
            expect(row.outputPreview.endsWith("…")).toBe(true);
            expect(row.decisionSummary).toEqual({
                questionType: "score", outcome: "scored", selection: null, confidence: null, score: 2.37,
                probabilities: [], levels: output.levels, policy: null, model: "decision:review", truncated: false,
            });
            expect(Object.keys(row.decisionSummary).sort()).toEqual([
                "confidence", "levels", "model", "outcome", "policy", "probabilities", "questionType", "score", "selection", "truncated",
            ]);
            expect(JSON.stringify(row.decisionSummary)).not.toMatch(/attemptId|requestId|providerPayload|latencyMs|usage|secret/);

            const individual = (await readWorkflowView(store, workflow.workflowSessionId, { executionId: nodeExecutionId })).execution;
            expect(individual.decisionSummary).toEqual(row.decisionSummary);
            expect(individual.result).toMatchObject({ kind: "output", whole: true, value: output });

            const veryLong = { ...output, levels: [{ label: `Critical ${"z".repeat(12_000)}`, probability: 1 }] };
            await db.query(`UPDATE "${env.cmsSchema}".workflow_node_executions SET output = $2::jsonb
                    WHERE node_execution_id = $1`, [nodeExecutionId, JSON.stringify(veryLong)]);
            const truncated = (await readWorkflowView(store, workflow.workflowSessionId, { executionId: nodeExecutionId })).execution;
            expect(truncated.decisionSummary.truncated).toBe(true);
            expect(truncated.decisionSummary.score).toBe(2.37);
            expect(truncated.decisionSummary.levels).toHaveLength(1);
            expect(truncated.decisionSummary.levels[0].label.endsWith("…")).toBe(true);
            expect(Buffer.byteLength(JSON.stringify(truncated.decisionSummary), "utf8")).toBeLessThanOrEqual(4 * 1024);
            expect(truncated.result).toMatchObject({ kind: "output", whole: true, value: veryLong });
        } finally {
            await db.end();
            await catalog.close();
        }
    });

    // Owner 2026-11-20 (a node's details show each visit's input and output, and follow the replay): every node execution
    // row of a view, its open rows and a page has its input as a bounded preview (as its output), pending or not; an
    // execution read gives the input whole (as its result), or its bounded preview over the cap (none is written). The
    // reader view and the parent's tool read show it as they show the output: under the same gate.
    it("shows each visit's input as a bounded preview in view, open and page rows, and whole in an execution read", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const db = new pg.Client({ connectionString: env.store });
        await db.connect();
        try {
            const store = catalog.workflowStore();
            const workflow = await liveWorkflow(catalog, "read-visit-input");
            const exec = g => `${workflow.runId}-in-${g}`;
            const long = "y".repeat(600);
            await db.query(`INSERT INTO "${env.cmsSchema}".workflow_node_executions
                    (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256,
                     state, outcome, result_kind, output, winner, entered_at, completed_at)
                VALUES ($1,$4,'root','step',1,'script','{"item":1}','x','completed','ok','business','{"n":1}','effect',
                        '2026-01-01T00:00:00Z','2026-01-01T00:00:01Z'),
                       ($2,$4,'root','step',2,'script',$5::jsonb,'x','completed','ok','business','{"n":2}','effect',
                        '2026-01-01T00:00:02Z','2026-01-01T00:00:03Z'),
                       ($3,$4,'root','step',3,'script','{"item":3}','x','pending',NULL,NULL,NULL,NULL,'2025-12-31T23:00:00Z',NULL)`,
                [exec(1), exec(2), exec(3), workflow.runId, JSON.stringify(long)]);

            // The view's newest page (visits 1 and 2), its open row apart (visit 3, entered before them, still pending), and
            // the page before it (visit 3 again).
            const view = await readWorkflowView(store, workflow.workflowSessionId, { limit: 2 });
            expect(view.run.nodeExecutions.map(row => row.nodeExecutionId)).toEqual([exec(1), exec(2)]);
            const [first, second] = view.run.nodeExecutions;
            expect(first).toMatchObject({ inputPreview: '{"item":1}', outputPreview: '{"n":1}' });
            expect(second.inputPreview).toHaveLength(501);
            expect(second.inputPreview).toBe(`"${"y".repeat(499)}…`);
            expect(second.outputPreview).toBe('{"n":2}');
            expect(view.run.openExecutions).toEqual([expect.objectContaining({ nodeExecutionId: exec(3), state: "pending", inputPreview: '{"item":3}' })]);
            expect(view.run.openExecutions[0]).not.toHaveProperty("outputPreview");
            const page = await readWorkflowView(store, workflow.workflowSessionId, {
                runId: workflow.runId, cursor: view.run.pages.executions.nextCursor, limit: 2 });
            expect(page.items).toEqual([expect.objectContaining({ nodeExecutionId: exec(3), inputPreview: '{"item":3}' })]);

            // One execution: its whole input beside its whole result; a pending one has its input and no result yet.
            const read = async id => (await readWorkflowView(store, workflow.workflowSessionId, { executionId: id })).execution;
            expect(await read(exec(1))).toMatchObject({ input: { bytes: 10, whole: true, value: { item: 1 } },
                result: { kind: "output", bytes: 7, whole: true, value: { n: 1 } } });
            expect((await read(exec(2))).input).toEqual({ bytes: 602, whole: true, value: long });
            const pending = await read(exec(3));
            expect(pending.input).toEqual({ bytes: 10, whole: true, value: { item: 3 } });
            expect(pending.result).toBeNull();
            // Over the cap (the runtime writes none; a raw row stands for one): its bounded preview, as a result's.
            await db.query(`UPDATE "${env.cmsSchema}".workflow_node_executions SET input = '"' || repeat('x', 270000) || '"'
                    WHERE node_execution_id = $1`, [exec(2)]);
            expect((await read(exec(2))).input).toEqual({ bytes: 270_002, whole: false, limitBytes: 262_144, preview: `"${"x".repeat(3_999)}…` });

            // The same gate as the output: a reader's view keeps it, and the parent's tool reads show it.
            expect(workflowReaderView(view).run.nodeExecutions.map(row => row.inputPreview)).toEqual(view.run.nodeExecutions.map(row => row.inputPreview));
            const host = { catalog, store };
            const tool = async args => JSON.parse(await readWorkflowFromTool({ workflow_id: workflow.workflowSessionId, ...args },
                { callerSessionId: workflow.parent, host }));
            expect(await tool({ cursor: view.run.pages.executions.nextCursor, limit: 2 })).toMatchObject({ ok: true, section: "executions",
                items: [expect.objectContaining({ nodeExecutionId: exec(3), inputPreview: '{"item":3}' })] });
            expect(await tool({ execution_id: exec(1) })).toMatchObject({ ok: true,
                execution: { nodeExecutionId: exec(1), input: { whole: true, value: { item: 1 } } } });
        } finally {
            await db.end();
            await catalog.close();
        }
    });

    // Paging's guarantee (read-pages.ts): no row on two pages of a pass, every row committed before the pass began listed
    // once, and a row committed later with an older key (its transaction read the clock before an earlier row's
    // committed) listed by a new pass, not by the pass that already passed its key; while it is open, every view lists it.
    it("pages newest first without repeats over duplicate times; a row committed later with an older key is read by a new pass and, while open, by every view", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const db = new pg.Client({ connectionString: env.store });
        await db.connect();
        try {
            const store = catalog.workflowStore();
            const owner = { provider: "test", subject: `pages-${randomUUID()}` };
            const parent = randomUUID();
            await catalog.createSession(parent, { owner, ...rootBinding() });
            const workflowSessionId = randomUUID();
            const runId = randomUUID();
            const compiled = compileWorkflow(YAML);
            expect((await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
                creationConfig: { workflow: { requestSha256: "read-pages" } } })).created).toBe(true);
            await store.createDefinition({
                workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: YAML, compiled, actor: { kind: "system", name: "read-pages-test" },
                operationId: "create", requestSha256: "read-pages", publish: true, title: "Workflow: read-pages",
                start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId), inputsText: "{}", kvText: "{}",
                    testAgentMode: null },
            });
            // Nine completed executions; 2-3, 4-5, 6-7 and 8-9 share their entry times, so the id orders each pair.
            const nodes = `"${env.cmsSchema}".workflow_node_executions`;
            await db.query(`INSERT INTO ${nodes} (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256, state, outcome,
                    result_kind, output, winner, entered_at, completed_at)
                SELECT $1::text || '-' || g, $1::text, 'root', 'step', g, 'script', '{}', 'x', 'completed', 'ok', 'business', format('{"n":%s}', g), 'effect',
                       t, t
                  FROM generate_series(1, 9) g, LATERAL (SELECT timestamptz '2026-01-01T00:00:00Z' + (g / 2) * interval '1 second' AS t) ts`, [runId]);
            const newestFirst = [9, 8, 7, 6, 5, 4, 3, 2, 1].map(g => `${runId}-${g}`);
            const pass = async (until = null) => {
                const first = await readWorkflowView(store, workflowSessionId, { limit: 2 });
                const seen = [...first.run.nodeExecutions].reverse().map(row => row.nodeExecutionId);
                let next = first.run.pages.executions.nextCursor;
                for (let page = 2; next !== null; page += 1) {
                    if (until) await until(page);
                    const read = await readWorkflowView(store, workflowSessionId, { runId, cursor: next, limit: 2 });
                    expect(read).toMatchObject({ workflowId: workflowSessionId, runId, section: "executions", order: "newest_first", limit: 2 });
                    seen.push(...[...read.items].reverse().map(row => row.nodeExecutionId));
                    next = read.nextCursor;
                }
                return { first, seen };
            };
            const before = await pass();
            expect(before.seen).toEqual(newestFirst);
            expect(new Set(before.seen).size).toBe(9);

            // A row committed after the pass read its second page, with a key the pass already passed (between pages 1 and 2).
            const late = `${runId}-late`;
            const during = await pass(async page => {
                if (page !== 3) return;
                await db.query(`INSERT INTO ${nodes} (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256, state, entered_at)
                    VALUES ($1, $2, 'root', 'step', 100, 'script', '{}', 'x', 'pending', timestamptz '2026-01-01T00:00:03.5Z')`, [late, runId]);
            });
            expect(during.seen).toEqual(newestFirst);
            // A new pass lists it once, in its place; while it is open every view lists it, beside a page that does not hold it.
            const after = await pass();
            expect(after.seen).toEqual([newestFirst[0], newestFirst[1], late, ...newestFirst.slice(2)]);
            expect(after.first.run.nodeExecutions.map(row => row.nodeExecutionId)).toEqual([newestFirst[1], newestFirst[0]]);
            expect(after.first.run.openExecutions.map(row => row.nodeExecutionId)).toEqual([late]);
            expect(after.first.run.pages.executions).toMatchObject({ order: "newest_first", limit: 2, openComplete: true });

            // One execution's whole output, of exactly the run read; another run's or an unknown execution is not found.
            expect(await readWorkflowView(store, workflowSessionId, { executionId: `${runId}-1` })).toEqual({
                workflowId: workflowSessionId, runId,
                execution: expect.objectContaining({ nodeExecutionId: `${runId}-1`, state: "completed", outcome: "ok",
                    result: { kind: "output", bytes: 7, whole: true, value: { n: 1 } } }),
            });
            expect((await readWorkflowView(store, workflowSessionId, { executionId: late })).execution.result).toBeNull();
            for (const executionId of [randomUUID(), `${runId}-10`]) {
                await expect(readWorkflowView(store, workflowSessionId, { executionId })).rejects.toMatchObject({ code: "EXECUTION_NOT_FOUND" });
            }
            // A cursor of this pass refused for another run named, and once its fields are changed.
            const cursor = before.first.run.pages.executions.nextCursor;
            await expect(readWorkflowView(store, workflowSessionId, { runId: randomUUID(), cursor })).rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            await expect(readWorkflowView(store, workflowSessionId, { cursor: { ...cursor, v: 2 } })).rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            await expect(readWorkflowView(store, workflowSessionId, { cursor: { ...cursor, after: { ...cursor.after, enteredAt: "2026-01-01" } } }))
                .rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            await expect(readWorkflowView(store, workflowSessionId, { cursor, executionId: `${runId}-1` })).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID" });
        } finally {
            await db.end();
            await catalog.close();
        }
    });

    // A long run (design 04 read_workflow "Bounded history pagination"; R01; mock M10): more rows than a page in every
    // section, an old branch still running under 260 later executions, whole values within and over the 256 KiB cap,
    // and another workflow's rows, which no read of this one shows.
    it("reads a long run's newest pages with its open rows apart, pages every section to its end, reads whole values, and shows nothing of another workflow", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const db = new pg.Client({ connectionString: env.store });
        await db.connect();
        const range = (from, to, of) => Array.from({ length: to - from + 1 }, (_, i) => of(from + i));
        const ids = (rows, key) => rows.map(row => row[key]);
        try {
            const store = catalog.workflowStore();
            // Its test run (of-06: begun while the workflow was a draft) is read beside the live run at the end.
            const testRun = randomUUID();
            const a = await liveWorkflow(catalog, "read-long", { testRunId: testRun });
            const b = await liveWorkflow(catalog, "read-private");
            const s = `"${env.cmsSchema}"`;
            const exec = g => `${a.runId}-${g}`;
            // 260 completed executions, one a second, and a parallel branch's state entered an hour before them, still pending.
            await db.query(`INSERT INTO ${s}.workflow_node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input,
                    input_sha256, state, outcome, result_kind, output, winner, entered_at, completed_at)
                SELECT $1::text || '-' || g, $1::text, 'root', 'step', g, 'script', '{}', 'x', 'completed', 'ok', 'business', format('{"n":%s}', g),
                       'effect', timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second', timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second'
                  FROM generate_series(1, 260) g`, [a.runId]);
            await db.query(`INSERT INTO ${s}.workflow_node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input,
                    input_sha256, state, entered_at)
                VALUES ($1::text || '-branch', $1::text, 'nx-0a1b#0', 'step', 1, 'script', '{}', 'x', 'pending', timestamptz '2025-12-31T23:00:00Z')`, [a.runId]);
            // Whole values: 200,002 bytes (within the cap), 270,002 bytes (over it: the runtime writes none, a raw row stands for one)
            // and a runtime error.
            await db.query(`UPDATE ${s}.workflow_node_executions SET output = '"' || repeat('x', 200000) || '"' WHERE node_execution_id = $1`, [exec(1)]);
            await db.query(`UPDATE ${s}.workflow_node_executions SET output = '"' || repeat('x', 270000) || '"' WHERE node_execution_id = $1`, [exec(2)]);
            await db.query(`UPDATE ${s}.workflow_node_executions SET outcome = 'timed_out', result_kind = 'runtime_error', output = NULL,
                    error = '{"code":"timed_out","message":"late"}' WHERE node_execution_id = $1`, [exec(3)]);
            // The cap's edge (tester r2 R4): exactly 262,144 bytes is whole; one byte more is not (multi-byte text counts in bytes).
            await db.query(`UPDATE ${s}.workflow_node_executions SET output = '"' || repeat('x', 262142) || '"' WHERE node_execution_id = $1`, [exec(4)]);
            await db.query(`UPDATE ${s}.workflow_node_executions SET output = '"' || repeat('é', 131071) || '"' WHERE node_execution_id = $1`, [exec(5)]);
            // 60 typed inputs: the three oldest unclaimed and unexpired, the others taken by a receive.
            await db.query(`INSERT INTO ${s}.workflow_inbox (message_id, workflow_session_id, run_id, sender_session_id, operation_id, request_sha256,
                    contract, correlation, payload, accepted_at, expires_at, consumed_by, consumed_at)
                SELECT $1::text || '-m' || g, $2::text, $1::text, $3::text, 'in-' || g, 'x', 'Build@1', '{}', format('{"g":%s}', g),
                       CASE WHEN g <= 3 THEN now() - interval '1 hour' ELSE timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second' END,
                       CASE WHEN g <= 3 THEN now() + interval '1 day' ELSE timestamptz '2026-01-02T00:00:00Z' + g * interval '1 second' END,
                       CASE WHEN g <= 3 THEN NULL ELSE $1::text || '-' || g END,
                       CASE WHEN g <= 3 THEN NULL ELSE timestamptz '2026-01-01T00:00:01Z' + g * interval '1 second' END
                  FROM generate_series(1, 60) g ORDER BY g`, [a.runId, a.workflowSessionId, a.parent]);
            // 60 sent messages: the two oldest still pending, the others failed.
            await db.query(`INSERT INTO ${s}.workflow_outbox (exchange_id, node_execution_id, workflow_session_id, run_id, mode, recipient_session_id,
                    recipient_kind, contract, payload, payload_sha256, correlation, state, created_at, decided_at, error)
                SELECT $1::text || '-' || g, $1::text || '-' || g, $2::text, $1::text, 'send', $3::text, 'agent', 'Note@1', '{}', 'x', '{}',
                       CASE WHEN g <= 2 THEN 'pending' ELSE 'failed' END, timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second',
                       CASE WHEN g <= 2 THEN NULL ELSE timestamptz '2026-01-01T00:00:01Z' + g * interval '1 second' END,
                       CASE WHEN g <= 2 THEN NULL ELSE '{"code":"delivery_failed","message":"gone"}' END
                  FROM generate_series(1, 60) g`, [a.runId, a.workflowSessionId, a.parent]);
            // The other workflow has two executions of its own.
            await db.query(`INSERT INTO ${s}.workflow_node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input,
                    input_sha256, state, outcome, result_kind, output, winner, entered_at, completed_at)
                SELECT $1::text || '-' || g, $1::text, 'root', 'step', g, 'script', '{}', 'x', 'completed', 'ok', 'business', '{"secret":true}', 'effect',
                       timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second', timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second'
                  FROM generate_series(1, 2) g`, [b.runId]);

            // The view: each section's newest page, oldest first, and the open rows the page does not hold, however old.
            const view = await readWorkflowView(store, a.workflowSessionId);
            expect(ids(view.run.nodeExecutions, "nodeExecutionId")).toEqual(range(61, 260, exec));
            expect(view.run.openExecutions).toEqual([expect.objectContaining({ nodeExecutionId: `${a.runId}-branch`, state: "pending",
                scopeId: "nx-0a1b#0", branch: { parallelNodeExecutionId: "nx-0a1b", index: 0 } })]);
            expect(ids(view.run.inbox, "messageId")).toEqual(range(11, 60, g => `${a.runId}-m${g}`));
            expect(ids(view.run.openInbox, "messageId")).toEqual(range(1, 3, g => `${a.runId}-m${g}`));
            expect(ids(view.run.outbox, "exchangeId")).toEqual(range(11, 60, exec));
            expect(ids(view.run.openOutbox, "exchangeId")).toEqual(range(1, 2, exec));
            for (const [section, limit] of [["executions", 200], ["inbox", 50], ["outbox", 50]]) {
                expect(view.run.pages[section]).toEqual({ order: "newest_first", limit, nextCursor: expect.objectContaining({ v: 1, section }), openComplete: true });
            }
            expect(view.run.pages).not.toHaveProperty("interceptions");
            expect(view.run).not.toHaveProperty("test");
            // Following each section's cursors lists every row once, newest first.
            const executions = await followPages(store, a.workflowSessionId, a.runId, view, "executions", 200, "nodeExecutionId");
            expect(executions).toEqual({ seen: [...range(1, 260, exec).reverse(), `${a.runId}-branch`], pages: 2 });
            const inbox = await followPages(store, a.workflowSessionId, a.runId, view, "inbox", 50, "messageId");
            expect(inbox).toEqual({ seen: range(1, 60, g => `${a.runId}-m${g}`).reverse(), pages: 2 });
            const outbox = await followPages(store, a.workflowSessionId, a.runId, view, "outbox", 50, "exchangeId");
            expect(outbox).toEqual({ seen: range(1, 60, exec).reverse(), pages: 2 });
            // A smaller limit applies to every section of the view.
            const small = await readWorkflowView(store, a.workflowSessionId, { limit: 7 });
            expect([small.run.nodeExecutions.length, small.run.inbox.length, small.run.outbox.length]).toEqual([7, 7, 7]);
            expect(small.run.pages.executions.limit).toBe(7);

            // A page shows its rows as they are when it is read: the branch's state ended since the view, so the page says so,
            // and a new view no longer lists it as open.
            await db.query(`UPDATE ${s}.workflow_node_executions SET state = 'completed', outcome = 'ok', result_kind = 'business', output = 'null',
                    winner = 'effect', completed_at = now() WHERE node_execution_id = $1`, [`${a.runId}-branch`]);
            const tail = await readWorkflowView(store, a.workflowSessionId, { cursor: view.run.pages.executions.nextCursor });
            expect(tail.items[0]).toMatchObject({ nodeExecutionId: `${a.runId}-branch`, state: "completed", outcome: "ok" });
            expect((await readWorkflowView(store, a.workflowSessionId)).run.openExecutions).toEqual([]);

            // Whole values of the exact execution read, within the cap; one over it (none is written) is its bounded preview.
            const value = async executionId => (await readWorkflowView(store, a.workflowSessionId, { executionId })).execution.result;
            expect(await value(exec(1))).toEqual({ kind: "output", bytes: 200_002, whole: true, value: "x".repeat(200_000) });
            expect(await value(exec(2))).toEqual({ kind: "output", bytes: 270_002, whole: false, limitBytes: 262_144, preview: `"${"x".repeat(3_999)}…` });
            const error = { code: "timed_out", message: "late" };
            expect(await value(exec(3))).toEqual({ kind: "error", bytes: Buffer.byteLength(JSON.stringify(error)), whole: true, value: error });
            expect(await value(exec(4))).toEqual({ kind: "output", bytes: 262_144, whole: true, value: "x".repeat(262_142) });
            expect(await value(exec(5))).toMatchObject({ kind: "output", bytes: 262_144, whole: true });
            await db.query(`UPDATE ${s}.workflow_node_executions SET output = '"' || repeat('é', 131071) || 'x"' WHERE node_execution_id = $1`, [exec(5)]);
            expect(await value(exec(5))).toMatchObject({ kind: "output", bytes: 262_145, whole: false, limitBytes: 262_144 });
            // Page edges (tester r2 R2): sixty inputs in pages of 30 are exactly two pages, the second without a next cursor.
            const thirty = await readWorkflowView(store, a.workflowSessionId, { limit: 30 });
            expect(await followPages(store, a.workflowSessionId, a.runId, thirty, "inbox", 30, "messageId"))
                .toEqual({ seen: range(1, 60, g => `${a.runId}-m${g}`).reverse(), pages: 2 });
            // The view's rows keep their previews.
            expect(tail.items.find(row => row.nodeExecutionId === exec(1)).outputPreview).toHaveLength(501);

            // Nothing of the other workflow: its executions, its run and its cursors are refused by this workflow's reads.
            await expect(readWorkflowView(store, a.workflowSessionId, { executionId: `${b.runId}-1` })).rejects.toMatchObject({ code: "EXECUTION_NOT_FOUND" });
            await expect(readWorkflowView(store, a.workflowSessionId, { runId: b.runId, executionId: `${b.runId}-1` })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
            const other = await readWorkflowView(store, b.workflowSessionId, { limit: 1 });
            const otherCursor = other.run.pages.executions.nextCursor;
            expect(otherCursor).toMatchObject({ workflowId: b.workflowSessionId, runId: b.runId });
            await expect(readWorkflowView(store, a.workflowSessionId, { cursor: otherCursor })).rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            await expect(readWorkflowView(store, a.workflowSessionId, { cursor: { ...otherCursor, workflowId: a.workflowSessionId } }))
                .rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            // The agent tool: only the workflow's parent reads it; the parent reads its own executions only.
            const host = { catalog, store };
            const tool = async (callerSessionId, args) => JSON.parse(await readWorkflowFromTool({ workflow_id: a.workflowSessionId, ...args }, { callerSessionId, host }));
            expect(await tool(b.parent, { execution_id: exec(3) })).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
            expect(await tool(a.parent, { execution_id: `${b.runId}-1` })).toMatchObject({ ok: false, error: { code: "EXECUTION_NOT_FOUND" } });
            expect(await tool(a.parent, { cursor: otherCursor })).toMatchObject({ ok: false, error: { code: "WORKFLOW_CURSOR_INVALID" } });
            expect(await tool(a.parent, { execution_id: exec(3) })).toEqual({ ok: true, workflowId: a.workflowSessionId, runId: a.runId,
                execution: expect.objectContaining({ nodeExecutionId: exec(3), outcome: "timed_out", result: expect.objectContaining({ kind: "error", value: error }) }) });
            expect(await tool(a.parent, { cursor: view.run.pages.inbox.nextCursor, limit: 5 })).toMatchObject({ ok: true, section: "inbox", limit: 5,
                items: range(6, 10, g => expect.objectContaining({ messageId: `${a.runId}-m${g}` })) });

            // A test run beside the live run, with 210 intercepted effects: the five oldest still wait for an answer. It was admitted
            // while the workflow was a draft (liveWorkflow), as of-06 requires.
            await db.query(`INSERT INTO ${s}.workflow_node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input,
                    input_sha256, state, entered_at)
                VALUES ($1::text || '-1', $1::text, 'root', 'step', 1, 'script', '{}', 'x', 'pending', timestamptz '2026-01-01T00:00:00Z')`, [testRun]);
            await db.query(`INSERT INTO ${s}.workflow_test_interceptions (interception_id, run_id, node_execution_id, operation, tool, arguments,
                    arguments_sha256, state, response_kind, response, response_sha256, disposition, virtual_at, created_at, responded_at)
                SELECT $1::text || '-i' || g, $1::text, $1::text || '-1', 'tool.call', 'read_build', format('{"call":%s}', g), 'x',
                       CASE WHEN g <= 5 THEN 'awaiting_parent' ELSE 'responded' END,
                       CASE WHEN g <= 5 THEN NULL ELSE 'success' END, CASE WHEN g <= 5 THEN NULL ELSE 'null' END,
                       CASE WHEN g <= 5 THEN NULL ELSE 'x' END, CASE WHEN g <= 5 THEN NULL ELSE 'fixture' END,
                       timestamptz '9000-01-01T00:00:00Z', timestamptz '2026-01-01T00:00:00Z' + g * interval '1 second',
                       CASE WHEN g <= 5 THEN NULL ELSE timestamptz '2026-01-01T00:00:01Z' + g * interval '1 second' END
                  FROM generate_series(1, 210) g ORDER BY g`, [testRun]);
            const intercepted = g => `${testRun}-i${g}`;
            const testView = await readWorkflowView(store, a.workflowSessionId, { runId: testRun });
            expect(ids(testView.run.test.interceptions, "interceptionId")).toEqual(range(11, 210, intercepted));
            expect(ids(testView.run.test.openInterceptions, "interceptionId")).toEqual(range(1, 5, intercepted));
            expect(testView.run.test.openInterceptions.every(item => item.stateId === "step" && item.state === "awaiting_parent")).toBe(true);
            expect(testView.run.test.coverage).toMatchObject({ complete: true, entered: ["step"], unanswered: range(1, 5, intercepted) });
            expect(testView.run.pages.interceptions).toEqual({ order: "newest_first", limit: 200,
                nextCursor: expect.objectContaining({ section: "interceptions", runId: testRun }), openComplete: true });
            const effects = await followPages(store, a.workflowSessionId, testRun, testView, "interceptions", 200, "interceptionId");
            expect(effects).toEqual({ seen: range(1, 210, intercepted).reverse(), pages: 2 });
            // An interceptions cursor is a test run's, of the run named; an execution of the live run is not one of the test run's.
            const effectsCursor = testView.run.pages.interceptions.nextCursor;
            await expect(readWorkflowView(store, a.workflowSessionId, { runId: a.runId, cursor: effectsCursor })).rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            await expect(readWorkflowView(store, a.workflowSessionId, { cursor: { ...effectsCursor, runId: a.runId } })).rejects.toMatchObject({ code: "WORKFLOW_CURSOR_INVALID" });
            await expect(readWorkflowView(store, a.workflowSessionId, { runId: testRun, executionId: exec(1) })).rejects.toMatchObject({ code: "EXECUTION_NOT_FOUND" });
        } finally {
            await db.end();
            await catalog.close();
        }
    });

    // Mock M15 "Inspect update" and "Compare snapshots" (R04, R05): every revision of a run's variables is kept and read as it
    // was, each value with its size and sha256 (two snapshots compare exactly), whole up to 256 KiB in all, and one variable
    // whole; a revision the run does not have is refused.
    it("reads each kept revision of a run's variables, whole or as previews over 256 KiB, one variable whole, and refuses a revision it does not have", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const db = new pg.Client({ connectionString: env.store });
        await db.connect();
        const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
        try {
            const store = catalog.workflowStore();
            const a = await liveWorkflow(catalog, "read-kv");
            const other = await liveWorkflow(catalog, "read-kv-other");
            const s = `"${env.cmsSchema}"`;
            const big = `"${"x".repeat(150_000)}"`;
            await db.query(`INSERT INTO ${s}.workflow_kv_revisions (run_id, revision, kv) VALUES ($1, 2, '{"a":1,"b":"x"}'), ($1, 3, '{"a":2,"c":true}'),
                ($1, 4, '{"p":' || $2 || ',"q":' || $2 || '}')`, [a.runId, big]);
            await db.query(`UPDATE ${s}.workflow_runs SET kv_revision = 4, kv = '{"p":' || $2 || ',"q":' || $2 || '}' WHERE run_id = $1`, [a.runId, big]);
            const read = options => readWorkflowView(store, a.workflowSessionId, options);

            expect(await read({ kvRevision: 2 })).toEqual({ workflowId: a.workflowSessionId, runId: a.runId, kv: { revision: 2, acceptedRevision: 4, keys: 2,
                bytes: Buffer.byteLength('{"a":1,"b":"x"}'), whole: true, entries: [
                    { key: "a", bytes: 1, sha256: sha("1"), value: 1 }, { key: "b", bytes: 3, sha256: sha('"x"'), value: "x" }] } });
            // Revision 3 changed a, removed b and added c: the sha256 of each value tells what changed.
            const three = (await read({ kvRevision: 3 })).kv;
            expect(three.entries).toEqual([{ key: "a", bytes: 1, sha256: sha("2"), value: 2 }, { key: "c", bytes: 4, sha256: sha("true"), value: true }]);
            expect((await read({ kvRevision: 3, kvKey: "a" })).kv).toEqual({ revision: 3, acceptedRevision: 4, key: "a", present: true, bytes: 1, value: 2 });
            expect((await read({ kvRevision: 3, kvKey: "b" })).kv).toEqual({ revision: 3, acceptedRevision: 4, key: "b", present: false });
            // Over 256 KiB in all: previews of 200 characters, each value's size and sha256 still exact; one variable read whole.
            const four = (await read({ kvRevision: 4 })).kv;
            expect(four).toMatchObject({ revision: 4, acceptedRevision: 4, keys: 2, whole: false });
            for (const entry of four.entries) {
                expect(entry).toEqual({ key: entry.key, bytes: 150_002, sha256: sha(big), preview: `${big.slice(0, 200)}…` });
            }
            expect((await read({ kvRevision: 4, kvKey: "p" })).kv).toMatchObject({ present: true, bytes: 150_002, value: "x".repeat(150_000) });
            // Refusals: a revision the run does not have, an invalid revision or key, a key without a revision, mixed reads,
            // and another workflow's run.
            await expect(read({ kvRevision: 5 })).rejects.toMatchObject({ code: "KV_REVISION_NOT_FOUND" });
            for (const options of [{ kvRevision: 0 }, { kvRevision: "2" }, { kvRevision: 1.5 }, { kvRevision: 2, kvKey: "" }, { kvKey: "a" },
                { kvRevision: 2, cursor: { v: 1 } }, { kvRevision: 2, executionId: "nx" }, { kvRevision: 2, limit: 5 }, { kvRevision: 2, includeYaml: true }]) {
                await expect(read(options)).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID" });
            }
            await expect(read({ runId: other.runId, kvRevision: 1 })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
            // The agent tool reads the same, for the workflow's parent only.
            const host = { catalog, store };
            const tool = async (callerSessionId, args) => JSON.parse(await readWorkflowFromTool({ workflow_id: a.workflowSessionId, ...args }, { callerSessionId, host }));
            expect(await tool(a.parent, { kv_revision: 3, kv_key: "c" })).toEqual({ ok: true, workflowId: a.workflowSessionId, runId: a.runId,
                kv: { revision: 3, acceptedRevision: 4, key: "c", present: true, bytes: 4, value: true } });
            expect(await tool(other.parent, { kv_revision: 3 })).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        } finally {
            await db.end();
            await catalog.close();
        }
    });

    // Owner decision q4: comparing two versions of a draft reads each revision's YAML, as saved and properly formatted (a
    // draft written as JSON reads as block YAML, comments kept), with its hash and validity; a revision it does not have is
    // DEFINITION_REVISION_NOT_FOUND, and it is a read of its own.
    it("reads one definition revision's YAML as saved and formatted, for comparing versions; refuses a revision it does not have", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        try {
            const store = catalog.workflowStore();
            const owner = { provider: "test", subject: `revisions-${randomUUID()}` };
            const parent = randomUUID();
            await catalog.createSession(parent, { owner, ...rootBinding() });
            const workflowSessionId = randomUUID();
            const asJson = JSON.stringify({ apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "read-api", version: "1.0.0" },
                initial: "pause", states: { pause: { type: "wait", seconds: 1, transition: { next: { elapsed: "done" } } },
                    done: { type: "terminal", outcome: "succeeded" } } });
            const first = compileWorkflow(asJson);
            expect(first.valid, JSON.stringify(first.diagnostics)).toBe(true);
            expect((await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
                creationConfig: { workflow: { requestSha256: "revisions" } } })).created).toBe(true);
            const actor = { kind: "system", name: "revisions-test" };
            await store.createDefinition({ workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: asJson, compiled: first, actor,
                operationId: "create", requestSha256: "revisions", publish: false, start: null, title: "Workflow: read-api" });
            const second = compileWorkflow(YAML);
            await store.replaceDraft({ workflowSessionId, expectedRevision: 1, yaml: YAML, compiled: second, declaredSemver: "1.0.0", actor,
                operationId: "replace", requestSha256: "replace", title: "Workflow: read-api" });
            // Read through the one dispatcher both adapters use (readWorkflowModel), with the API's option names.
            const read = (value, others = {}) => readWorkflowModel({ store }, workflowSessionId, { ...others, definitionRevision: value }, "api");

            const one = (await read(1)).definitionRevision;
            expect(one).toMatchObject({ revision: 1, definitionHash: first.yamlSha256, valid: true, current: false, published: false, yaml: asJson });
            expect(one.formatted).toBe([
                "apiVersion: pilotswarm.dev/v1", "kind: Workflow", "metadata:", "  name: read-api", "  version: 1.0.0", "initial: pause", "states:",
                "  pause:", "    type: wait", "    seconds: 1", "    transition:", "      next:", "        elapsed: done",
                "  done:", "    type: terminal", "    outcome: succeeded", "",
            ].join("\n"));
            const two = (await read(2)).definitionRevision;
            expect(two).toMatchObject({ revision: 2, definitionHash: second.yamlSha256, current: true, published: false, yaml: YAML });
            expect(two.formatted).toContain("metadata:\n  name: read-api\n");
            expect(two.formatted).toContain("source: |\n");
            const list = formattedWorkflowYaml("a: [1, \"two\", \"3\"] # the list\n");
            expect(list).toMatch(/^a:\n  - 1\n  - two\n  - "3"/);
            expect(list).toContain("# the list");
            expect(formattedWorkflowYaml("a: [1, 2\n")).toBeNull();
            // Refusals: a revision the workflow does not have, an invalid one, and other read arguments with it.
            await expect(read(3)).rejects.toMatchObject({ code: "DEFINITION_REVISION_NOT_FOUND" });
            await expect(readWorkflowDefinitionRevision(store, randomUUID(), 1)).rejects.toMatchObject({ code: "WORKFLOW_NOT_FOUND" });
            for (const value of [0, -1, 1.5, "1"]) await expect(read(value)).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID" });
            await expect(read(1, { limit: 5 })).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID", message: expect.stringMatching(/leave out limit\.$/) });
            // Only an absent or null option is absent: a limit of false is given, and refused like any other.
            await expect(read(1, { limit: false, kvKey: null })).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID", message: expect.stringMatching(/leave out limit\.$/) });
            // The agent tool reads it for the workflow's parent; its refusals name its own arguments, and include_yaml false is its default.
            const tool = async args => JSON.parse(await readWorkflowFromTool({ workflow_id: workflowSessionId, ...args }, { callerSessionId: parent, host: { catalog, store } }));
            expect(await tool({ definition_revision: 1 })).toMatchObject({ ok: true, workflowId: workflowSessionId, definitionRevision: { revision: 1, yaml: asJson } });
            expect(await tool({ definition_revision: 1, include_yaml: false })).toMatchObject({ ok: true, definitionRevision: { revision: 1 } });
            expect(await tool({ definition_revision: 1, kv_key: "x", execution_id: "e" })).toMatchObject({ ok: false,
                error: { code: "WORKFLOW_READ_INVALID", message: expect.stringMatching(/leave out execution_id, kv_key\.$/) } });
            expect(await tool({ definition_revision: 9 })).toMatchObject({ ok: false, error: { code: "DEFINITION_REVISION_NOT_FOUND" } });
        } finally {
            await catalog.close();
        }
    });

    // Owner decision q6: an agent step's input editor reads its fields (the inputSchema's, then any others its mapping
    // writes), where each takes its value from, and the run inputs; with a new mapping it proposes the draft's YAML with
    // only that step's input lines changed, and what compiling it says. Reading changes nothing.
    it("reads an agent step's inputs and proposes the draft's YAML with only that step's input mapping changed", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        try {
            const store = catalog.workflowStore();
            const owner = { provider: "test", subject: `step-input-${randomUUID()}` };
            const parent = randomUUID();
            await catalog.createSession(parent, { owner, ...rootBinding() });
            const workflowSessionId = randomUUID();
            const yaml = [
                "apiVersion: pilotswarm.dev/v1",
                "kind: Workflow",
                "metadata: { name: step-input, version: \"1.0.0\" }",
                "inputs:",
                "  schema:",
                "    type: object",
                "    properties:",
                "      pr: { type: string }",
                "      repo: { type: string }",
                "initial: review",
                "states:",
                "  review:",
                "    type: agent",
                "    invoke:",
                "      prompt: Review the change.",
                "    # what the reviewer gets",
                "    input:",
                "      pr: ${inputs.pr}",
                "      notes: ${input.notes ?? \"none\"}",
                "    inputSchema:",
                "      type: object",
                "      required: [pr, depth]",
                "      properties:",
                "        pr: { type: string, description: The pull request }",
                "        depth: { type: integer }",
                "    outcomes: [done]",
                "    transition:",
                "      next: { done: end }",
                "  summarize:",
                "    type: agent",
                "    invoke:",
                "      prompt: Summarize.",
                "    outcomes: [done]",
                "    transition:",
                "      next: { done: end }",
                "  quick: { type: agent, invoke: { prompt: Check it. }, outcomes: [done], transition: { next: { done: end } } }",
                "  end: { type: terminal, outcome: succeeded }",
                "",
            ].join("\n");
            const compiled = compileWorkflow(yaml);
            expect((await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
                creationConfig: { workflow: { requestSha256: "step-input" } } })).created).toBe(true);
            const actor = { kind: "system", name: "step-input-test" };
            await store.createDefinition({ workflowSessionId, parentSessionId: parent, notifyParent: false, yaml, compiled, actor,
                operationId: "create", requestSha256: "step-input", publish: false, start: null, title: "Workflow: step-input" });
            const host = { store };
            const read = (value, others = {}) => readWorkflowModel(host, workflowSessionId, { ...others, stepInput: value }, "api");

            const { stepInput } = await read({ state: "review" });
            expect(stepInput).toMatchObject({ state: "review", revision: 1, definitionHash: compiled.yamlSha256, schemaDeclared: true,
                runInputs: ["pr", "repo"], inputShape: "fields", inputText: null });
            expect(stepInput.proposed).toBeUndefined();
            expect(stepInput.fields).toEqual([
                { name: "pr", declared: true, required: true, type: "string", description: "The pull request", current: { source: "run_input", name: "pr" } },
                { name: "depth", declared: true, required: true, type: "integer", description: null, current: null },
                { name: "notes", declared: false, required: false, type: null, description: null, current: { source: "keep", text: "${input.notes ?? \"none\"}" } },
            ]);

            // A new mapping: only the input lines of 'review' change; its comment, the other steps and every other line stay.
            const proposal = (await read({ state: "review", input: {
                pr: { source: "run_input", name: "repo" }, depth: { source: "fixed", value: 2 }, notes: { source: "keep" },
                summary: { source: "previous_step", path: "review.summary" }, label: { source: "variable", name: "release label" },
            } })).stepInput.proposed;
            const expected = yaml.replace("    input:\n      pr: ${inputs.pr}\n      notes: ${input.notes ?? \"none\"}\n", [
                "    input:", "      pr: ${inputs.repo}", "      depth: 2", "      notes: \"${input.notes ?? \\\"none\\\"}\"",
                "      summary: ${input.review.summary}", "      label: \"${kv[\\\"release label\\\"]}\"", "",
            ].join("\n"));
            expect(proposal.yaml).toBe(expected);
            expect(proposal.changed).toBe(true);
            const again = compileWorkflow(expected);
            expect(proposal.valid).toBe(again.valid);
            // A step with no input mapping gains one after its last field; an empty mapping is written as {}.
            const added = (await read({ state: "summarize", input: { text: { source: "previous_step", path: "" } } })).stepInput.proposed.yaml;
            expect(added).toBe(yaml.replace("      next: { done: end }\n  quick:", "      next: { done: end }\n    input:\n      text: ${input}\n  quick:"));
            const emptied = (await read({ state: "review", input: {} })).stepInput.proposed.yaml;
            expect(emptied).toContain("    # what the reviewer gets\n    input: {}\n    inputSchema:\n");
            // Nothing was written: the draft is still revision 1 with its own text.
            expect((await store.readDefinition(workflowSessionId)).currentRevision).toBe(1);
            expect((await store.readRevision(workflowSessionId, 1)).yaml).toBe(yaml);

            // Refusals: a step that is not an agent step, a flow-style step, an unknown step, a fixed value with an expression,
            // keep for a field that has no value, an unknown source, and other read arguments with it.
            for (const [value, pattern] of [
                [{ state: "end" }, /terminal step; only an agent step/],
                [{ state: "quick", input: {} }, /not written as a block mapping/],
                [{ state: "missing" }, /no step 'missing'/],
                [{ state: "review", input: { pr: { source: "fixed", value: "${inputs.pr}" } } }, /cannot contain/],
                [{ state: "review", input: { depth: { source: "keep" } } }, /no value written for 'depth' to keep/],
                [{ state: "review", input: { pr: { source: "guess" } } }, /source: run_input \| previous_step/],
                [{ state: "review", input: { pr: { source: "run_input" } } }, /must name a run input/],
                ["review", /must be \{ state, input\? \}/],
            ]) {
                await expect(read(value)).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID", message: expect.stringMatching(pattern) });
            }
            await expect(read({ state: "review" }, { limit: 5 })).rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID", message: expect.stringMatching(/leave out limit\.$/) });
            await expect(readWorkflowStepInput(host, randomUUID(), { state: "review" })).rejects.toMatchObject({ code: "WORKFLOW_NOT_FOUND" });
            // The agent tool reads it for the workflow's parent.
            const tool = async args => JSON.parse(await readWorkflowFromTool({ workflow_id: workflowSessionId, ...args }, { callerSessionId: parent, host: { catalog, store } }));
            expect(await tool({ step_input: { state: "review" } })).toMatchObject({ ok: true, workflowId: workflowSessionId, stepInput: { state: "review", runInputs: ["pr", "repo"] } });
            expect(await tool({ step_input: { state: "end" } })).toMatchObject({ ok: false, error: { code: "WORKFLOW_READ_INVALID" } });
        } finally {
            await catalog.close();
        }
    });

    it("the tool reads a cleaned Workflow's full owner outcome after its session is gone", async () => {
        const parent = randomUUID();
        const workflowId = randomUUID();
        const agentId = randomUUID();
        const resultJson = { current: { kind: "workflow", parentSessionId: parent, outputText: '{"answer":42}' } };
        const agentResultJson = buildResultJson({ kind: "workflow", verdict: "success", summary: "ordinary child" },
            { sessionId: agentId, parentSessionId: parent }, null, null, "success").resultJson;
        const host = {
            catalog: {
                getSession: async () => null,
                getChildOutcome: async id => id === workflowId
                    ? { childSessionId: workflowId, parentSessionId: parent, outcomeType: "workflow", resultJson }
                    : id === agentId ? { childSessionId: agentId, parentSessionId: parent, outcomeType: "agent", resultJson: agentResultJson } : null,
            },
            store: { readDefinition: async () => null },
        };
        const retained = JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId }, { callerSessionId: parent, host }));
        expect(retained).toMatchObject({ ok: true, workflowId, deleted: true, retainedOutcome: resultJson,
            definition: { state: "deleted" }, revision: { valid: true }, runs: [expect.any(Object)], run: expect.any(Object) });
        expect(JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId, run_id: "other" }, { callerSessionId: parent, host })))
            .toMatchObject({ ok: false, error: { code: "RUN_NOT_FOUND" } });
        expect(JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId, execution_id: "missing" }, { callerSessionId: parent, host })))
            .toMatchObject({ ok: false, error: { code: "WORKFLOW_READ_INVALID" } });
        expect(JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId }, { callerSessionId: randomUUID(), host })))
            .toMatchObject({ ok: false, error: { code: "WORKFLOW_NOT_FOUND" } });
        expect(JSON.parse(await readWorkflowFromTool({ workflow_id: agentId }, { callerSessionId: parent, host })))
            .toMatchObject({ ok: false, error: { code: "WORKFLOW_NOT_FOUND" } });
    });

    // Review api-03: the step-input read reads a field's value with the compiler's own expression parser, so it agrees
    // with the grammar the draft compiles under; anything the editor does not set stays as written.
    it("api-03: step inputs are read with the compiler's expression parser; defaults and compound values stay as written", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        try {
            const store = catalog.workflowStore();
            const owner = { provider: "test", subject: `step-input-parser-${randomUUID()}` };
            const parent = randomUUID();
            await catalog.createSession(parent, { owner, ...rootBinding() });
            const workflowSessionId = randomUUID();
            const yaml = [
                "apiVersion: pilotswarm.dev/v1",
                "kind: Workflow",
                "metadata: { name: step-input-parser, version: \"1.0.0\" }",
                "inputs:",
                "  schema:",
                "    type: object",
                "    properties:",
                "      pr: { type: string }",
                "      run input: { type: string }",
                "initial: review",
                "states:",
                "  review:",
                "    type: agent",
                "    invoke:",
                "      prompt: Review the change.",
                "    input:",
                "      quotedInput: '${inputs[\"run input\"]}'",
                "      spacedPath: '${input[ \"x y ?? z\" ]}'",
                "      variable: ${kv.k}",
                "      withDefault: '${input.x ?? 1}'",
                "      compound: { nested: '${inputs.pr}' }",
                "      whole: ${input}",
                "    outcomes: [done]",
                "    transition:",
                "      next: { done: summarize }",
                "  summarize:",
                "    type: agent",
                "    invoke:",
                "      prompt: Summarize.",
                "    outcomes: [done]",
                "    transition:",
                "      next: { done: end }",
                "  end: { type: terminal, outcome: succeeded }",
                "",
            ].join("\n");
            const compiled = compileWorkflow(yaml);
            expect((await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
                creationConfig: { workflow: { requestSha256: "step-input-parser" } } })).created).toBe(true);
            await store.createDefinition({ workflowSessionId, parentSessionId: parent, notifyParent: false, yaml, compiled,
                actor: { kind: "system", name: "step-input-parser-test" }, operationId: "create", requestSha256: "step-input-parser",
                publish: false, start: null, title: "Workflow: step-input-parser" });
            const read = value => readWorkflowModel({ store }, workflowSessionId, { stepInput: value }, "api");

            // A quoted key (with a space, or with ?? as data, and spaces inside the brackets) is a source the editor sets; a
            // previous step's path is kept exactly as written. A default and a value built of several parts stay as written.
            const { stepInput } = await read({ state: "review" });
            expect(stepInput.fields.map(field => [field.name, field.current])).toEqual([
                ["quotedInput", { source: "run_input", name: "run input" }],
                ["spacedPath", { source: "previous_step", path: "[ \"x y ?? z\" ]" }],
                ["variable", { source: "variable", name: "k" }],
                ["withDefault", { source: "keep", text: "${input.x ?? 1}" }],
                ["compound", { source: "keep", text: "{\"nested\":\"${inputs.pr}\"}" }],
                ["whole", { source: "previous_step", path: "" }],
            ]);

            // A path is written with the same grammar: a quoted key may hold a space and ?? as data; trailing text is refused.
            const quoted = (await read({ state: "summarize", input: { text: { source: "previous_step", path: "[\"a b ?? c\"]" } } })).stepInput.proposed.yaml;
            expect(quoted).toContain("    input:\n      text: \"${input[\\\"a b ?? c\\\"]}\"\n");
            await expect(read({ state: "summarize", input: { text: { source: "previous_step", path: "items[0]junk" } } }))
                .rejects.toMatchObject({ code: "WORKFLOW_READ_INVALID", message: expect.stringMatching(/field path of the previous step/) });
        } finally {
            await catalog.close();
        }
    });
});
