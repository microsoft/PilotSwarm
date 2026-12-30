import "../helpers/prepared-stores.js";
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { buildPgPoolConfig } from "../../src/pg-pool-factory.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { compileWorkflow, WORKFLOW_MAX_NODE_EXECUTIONS } from "../../src/workflow/compiler.ts";
import { canonicalJson, sha256Hex } from "../../src/workflow/json.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import {
    WORKFLOW_ACTIVITIES,
    workflowEffectInstanceId,
    workflowSendInstanceId,
} from "../../src/workflow/controller/runtime.ts";
import {
    WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS,
    WORKFLOW_UNLIMITED_PRUNE_BATCH,
    WORKFLOW_UNLIMITED_PRUNE_PHASE1_BUDGET_MS,
    WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS,
    endWorkflowContinuedSessions,
    registerWorkflow,
    sessionQueueTransport,
} from "../../src/workflow/runtime.ts";
import { createWorkflow } from "../../src/workflow/service.ts";
import { createSweeperTools } from "../../src/sweeper-tools.ts";
import { assertNoLeaks, census } from "../helpers/workflow-leak-census.js";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = testTime.ms(180_000);
// 520 scripts one after the other. Each starts a Node process, and this takes half a second in some sandboxes.
const LONG_TIMEOUT = Math.max(TIMEOUT, 900_000);
const OWNER = { provider: "test", subject: "unlimited-prune-owner", displayName: "Unlimited Prune Owner" };
const ACTOR = { kind: "user", provider: "test", subject: "unlimited-prune-owner", name: "Owner" };
const OWNER_STAND_IN = "unlimited-prune-owner-standin";
const HELPER_TERMINAL = "unlimited-prune-helper-terminal";
const HELPER_HOLD = "unlimited-prune-helper-hold";
const CONTROLLER_CAN_STUB = "unlimited-prune-can-stub";

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(label, check, timeoutMs = 45_000) {
    const deadline = Date.now() + testTime.ms(timeoutMs);
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await pause(50);
    }
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

const UNLIMITED_WAIT_SCRIPT_SEND_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-prune-loop, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
schemas:
  Ping: { type: object, additionalProperties: true }
contracts:
  Ping@1: { schema: { $ref: "#/schemas/Ping" } }
initial: sleep
states:
  sleep:
    type: wait
    seconds: 10
    transition: { next: { elapsed: pass } }
  pass:
    type: script
    source: 'await setResult("ok", { n: 1 });'
    transition: { next: { ok: notify, stop: done } }
  notify:
    type: messaging
    mode: send
    recipient: { parent: true }
    contract: Ping@1
    input: { ping: true }
    transition: { next: { sent: sleep, failure: done } }
  done:
    type: terminal
    outcome: succeeded
`;

const UNLIMITED_FAST_LOOP_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-fast-loop, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
initial: tick
states:
  tick:
    type: script
    input:
      n: "\${states.tick.output.n ?? 0}"
    outcomes: [again, stop]
    source: |
      const n = Number(context.input.n ?? 0) + 1;
      await setResult(n >= 30 ? "stop" : "again", { n });
    transition: { next: { again: tick, stop: done } }
  done:
    type: terminal
    outcome: succeeded
    output: "\${input}"
`;

const FINITE_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: finite-check, version: "1.0.0" }
limits: { maxNodeExecutions: 42 }
initial: step
states:
  step:
    type: script
    source: 'await setResult("ok", {});'
    transition: { next: { ok: done } }
  done:
    type: terminal
    outcome: succeeded
`;

async function bulkInsertVisits(pool, schema, runId, workflowSessionId, visits, opts = {}) {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const baseMs = opts.baseMs ?? Date.now() - Math.max(visits.length * 1000, 60_000);
    const batchSize = 500;
    let prevId = opts.initialPredecessorId ?? null;
    const ids = [];
    for (let start = 0; start < visits.length; start += batchSize) {
        const slice = visits.slice(start, start + batchSize);
        const cols = [
            "node_execution_id", "run_id", "scope_id", "predecessor_id", "node_id", "ordinal", "node_type",
            "arrival_route", "input", "input_sha256", "state", "outcome", "result_kind", "output", "error", "winner",
            "effect_attempts", "entered_at", "completed_at", "kv_revision", "deadline_at",
            "receive_contract", "receive_from", "receive_correlation",
        ];
        const values = [];
        const params = [];
        const eventValues = [];
        const eventParams = [];
        let p = 1;
        let ep = 1;
        for (let j = 0; j < slice.length; j += 1) {
            const idx = start + j;
            const v = slice[j];
            const scopeId = v.scopeId ?? "root";
            const id = v.nodeExecutionId ?? nodeExecutionIdFor(runId, scopeId, v.nodeId, v.ordinal);
            ids.push(id);
            const pred = v.predecessorId !== undefined ? v.predecessorId : prevId;
            const inputText = canonicalJson(v.input ?? {});
            const state = v.state ?? "completed";
            const resultKind = state === "completed" ? (v.resultKind ?? "business") : null;
            const outputText = resultKind === "business" ? canonicalJson(v.output ?? { idx }) : null;
            const errorText = resultKind === "runtime_error" ? canonicalJson(v.error ?? { code: "err", message: "boom" }) : null;
            const enteredAt = v.enteredAt ?? new Date(baseMs + idx * 1000).toISOString();
            const completedAt = state === "completed" ? (v.completedAt ?? new Date(baseMs + idx * 1000 + 500).toISOString()) : null;
            const placeholders = [];
            for (let k = 0; k < cols.length; k += 1) placeholders.push(`$${p++}`);
            values.push(`(${placeholders.join(", ")})`);
            params.push(
                id, runId, scopeId, pred, v.nodeId, v.ordinal, v.nodeType,
                v.arrivalRoute ?? null, inputText, sha256Hex(inputText), state,
                state === "completed" ? (v.outcome ?? "ok") : null, resultKind, outputText, errorText,
                state === "completed" ? (v.winner ?? "effect") : null,
                v.effectAttempts ?? 1, enteredAt, completedAt, v.kvRevision ?? 1, v.deadlineAt ?? null,
                v.receiveContract ?? null, v.receiveFrom ?? null, v.receiveCorrelation ?? null,
            );
            if (opts.withEvents) {
                eventValues.push(`($${ep++}, $${ep++}, $${ep++}::jsonb)`);
                eventParams.push(workflowSessionId, "workflow.state_completed", JSON.stringify({ runId, nodeExecutionId: id, stateId: v.nodeId }));
            }
            prevId = id;
        }
        await pool.query(
            `INSERT INTO ${s}.workflow_node_executions (${cols.join(", ")}) VALUES ${values.join(", ")}`,
            params,
        );
        if (eventValues.length > 0) {
            await pool.query(
                `INSERT INTO ${s}.session_events (session_id, event_type, data) VALUES ${eventValues.join(", ")}`,
                eventParams,
            );
        }
    }
    return ids;
}

async function startHarness(env, options = {}) {
    const tag = randomUUID().slice(0, 8);
    const duroxideSchema = `duroxide_up_${tag}`;
    const cmsSchema = `cms_up_${tag}`;
    let provider = null;
    let catalog = null;
    let pool = null;
    let runtime = null;
    let runtimeStarted = false;

    const cleanup = async () => {
        if (runtime && runtimeStarted) {
            try { await runtime.shutdown(100); } catch {}
        }
        if (catalog) {
            try { await catalog.close(); } catch {}
        }
        const dropPool = pool ?? new pg.Pool(buildPgPoolConfig({ connectionString: env.store }));
        try { await dropPool.query(`DROP SCHEMA IF EXISTS "${duroxideSchema}" CASCADE`); } catch {}
        try { await dropPool.query(`DROP SCHEMA IF EXISTS "${cmsSchema}" CASCADE`); } catch {}
        try { await dropPool.end(); } catch {}
    };

    try {
        provider = await PostgresProvider.connectWithSchema(env.store, duroxideSchema);
        const client = new Client(provider);
        catalog = await PgSessionCatalog.create(env.store, cmsSchema);
        await catalog.initialize();
        const rawStore = catalog.workflowStore();
        const store = options.wrapStore ? options.wrapStore(rawStore) : rawStore;
        pool = new pg.Pool(buildPgPoolConfig({ connectionString: env.store }));

        const activities = new Map();
        runtime = new Runtime(provider, {
            orchestrationConcurrency: 8,
            workerConcurrency: 8,
            dispatcherPollIntervalMs: 20,
            workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] },
            logLevel: "error",
        });
        const capturedRuntime = {
            registerActivity(name, fn) {
                activities.set(name, fn);
                runtime.registerActivity(name, fn);
            },
            registerOrchestrationVersioned(name, version, fn) {
                runtime.registerOrchestrationVersioned(name, version, fn);
            },
        };
        const host = { catalog, store, duroxideClient: client, scripts: true };
        const baseQueue = { ...sessionQueueTransport(client), version: async () => "1.0.83" };
        registerWorkflow(capturedRuntime, {
            store,
            catalog,
            enabled: () => true,
            resolveToolBinding: async () => null,
            openToolExecutor: async () => ({ call: async () => { throw new Error("no tools"); }, close: async () => {} }),
            authorizeParentNotification: async () => true,
            notifyParent: async () => ({ delivered: true }),
            deleteSession: async (id) => { await catalog.softDeleteSession(id); },
            wakeBackstopMs: 200,
            testPollMs: 50,
            sessionQueue: baseQueue,
            respondToolAvailable: async () => true,
            spawnChildHost: () => host,
            ...(options.deps ?? {}),
        });

        runtime.registerOrchestration(OWNER_STAND_IN, function* (ctx) {
            yield ctx.waitForEvent("end");
            return null;
        });
        runtime.registerOrchestration(HELPER_TERMINAL, function* () {
            return { done: true };
        });
        runtime.registerOrchestration(HELPER_HOLD, function* (ctx) {
            yield ctx.waitForEvent("release");
            return { released: true };
        });
        runtime.registerOrchestration(CONTROLLER_CAN_STUB, function* (ctx, input) {
            const left = Number(input?.rolls ?? 0);
            if (left > 0) {
                yield ctx.continueAsNew({ rolls: left - 1 });
            }
            yield ctx.waitForEvent("end");
            return { done: true };
        });

        await runtime.start();
        runtimeStarted = true;

        const q = async (sql, params = []) => (await pool.query(sql.replaceAll("SCHEMA", `"${cmsSchema}"`), params)).rows;
        const makeActx = (overrides = {}) => {
            const warnings = [];
            return {
                warnings,
                actx: {
                    getClient: () => overrides.client ?? client,
                    traceWarn: (msg) => warnings.push(String(msg)),
                    traceInfo: () => {},
                    traceError: () => {},
                    traceDebug: () => {},
                    isCancelled: () => false,
                },
            };
        };

        const createRunRecord = async ({ yaml, mode = "live", startLive = false, ownerId = null }) => {
            const actualOwnerId = ownerId ?? randomUUID();
            if (!ownerId) {
                await catalog.createSession(actualOwnerId, { owner: OWNER });
            }
            const wfId = randomUUID();
            const runId = randomUUID();
            const compiled = compileWorkflow(yaml);
            expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
            await catalog.createWorkflowSession(wfId, {
                parentSessionId: actualOwnerId,
                title: "unlimited-prune-wf",
                creationConfig: { workflow: { name: compiled.name, version: compiled.version } },
            });
            const controllerInstanceId = mode === "live" ? `session-${wfId}` : `wft-${runId}`;
            const startAdmission = {
                runId,
                mode,
                inputsText: canonicalJson({}),
                kvText: canonicalJson({}),
                controllerInstanceId,
                controllerVersion: "1.3.0",
                testAgentMode: mode === "test" ? "mocked" : null,
            };
            await rawStore.createDefinition({
                workflowSessionId: wfId,
                parentSessionId: actualOwnerId,
                notifyParent: true,
                yaml,
                compiled,
                actor: ACTOR,
                operationId: `create-${wfId}`,
                requestSha256: sha256Hex(`create-${wfId}`),
                publish: mode === "live",
                start: mode === "live" ? startAdmission : null,
                title: "unlimited-prune-wf",
            });
            if (mode === "test") {
                await rawStore.startTest({
                    workflowSessionId: wfId,
                    expectedRevision: 1,
                    definitionHash: compiled.yamlSha256,
                    operationId: `test-${runId}`,
                    requestSha256: sha256Hex(`test-${runId}`),
                    start: startAdmission,
                });
            }
            await rawStore.beginRun(runId);
            const run = await rawStore.readRun(runId);
            if (startLive) {
                await client.startOrchestrationVersioned(controllerInstanceId, "workflow-controller", { runId }, "1.3.0");
            }
            return { ownerId: actualOwnerId, wfId, runId, run, compiled, controllerInstanceId };
        };

        return {
            provider,
            client,
            catalog,
            rawStore,
            store,
            pool,
            runtime,
            host,
            cmsSchema,
            duroxideSchema,
            activities,
            q,
            makeActx,
            createRunRecord,
            cleanup,
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

async function sweepOwnerTree({ store, catalog, duroxideClient, q, ownerId }) {
    const tools = createSweeperTools({ catalog, duroxideClient, factStore: null });
    const scan = tools.find(t => t.name === "scan_completed_sessions");
    const cleanup = tools.find(t => t.name === "cleanup_session");
    const prune = tools.find(t => t.name === "prune_orchestrations");

    for (let pass = 0; pass < 6; pass += 1) {
        await pause(50);
        const scanned = await scan.handler({ graceMinutes: 0 });
        expect(scanned.error).toBeUndefined();
        const snapshot = await census({ store, catalog, duroxideClient, rootSessionIds: [ownerId], graceMs: 0 });
        const treeIds = new Set(snapshot.treeSessionIds);
        const targets = (scanned.sessions ?? []).map(s => s.sessionId).filter(id => treeIds.has(id));
        if (targets.length === 0) {
            const remaining = await q(
                "SELECT session_id FROM SCHEMA.sessions WHERE session_id = ANY($1::text[]) AND deleted_at IS NULL",
                [[...treeIds]],
            );
            if (remaining.length === 0) break;
            await q(
                "UPDATE SCHEMA.sessions SET updated_at = LEAST(updated_at, $2::timestamptz) WHERE session_id = ANY($1::text[]) AND deleted_at IS NULL",
                [remaining.map(r => r.session_id), new Date(Date.now() - 5_000).toISOString()],
            );
            continue;
        }
        const cleaned = await cleanup.handler({ sessionIds: targets, graceMinutes: 0, reason: "unlimited-prune test sweep" });
        expect(cleaned.ok).toBe(true);
    }

    const finalCensus = await until(`prune_orchestrations clears terminal instances for ${ownerId}`, async () => {
        const pruned = await prune.handler({ deleteTerminalOlderThanMinutes: -1, keepExecutions: 1 });
        expect(pruned.ok).toBe(true);
        const snap = await census({ store, catalog, duroxideClient, rootSessionIds: [ownerId], graceMs: 0 });
        const unpruned = Object.entries(snap.orchestrationStatuses).filter(([, status]) => status !== "NotFound");
        return unpruned.length === 0 ? snap : null;
    }, 30_000);
    assertNoLeaks(finalCensus, { allow: [] });
    return finalCensus;
}

describe("Task E04: runtime workflow.plan (MAX_SAFE_INTEGER + two-phase prune) and enterNodeActivity fence", () => {
    it("exports constants and maps unlimited to MAX_SAFE_INTEGER (live), 10,000 (test), and preserves finite budgets", { timeout: TIMEOUT }, async () => {
        expect(WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS).toBe(500);
        expect(WORKFLOW_UNLIMITED_PRUNE_BATCH).toBe(200);
        expect(WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS).toBe(86_400);
        expect(WORKFLOW_UNLIMITED_PRUNE_PHASE1_BUDGET_MS).toBe(10_000);

        const h = await startHarness(getEnv());
        try {
            const planActivity = h.activities.get(WORKFLOW_ACTIVITIES.plan);
            const live = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            const testRun = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "test" });
            const finite = await h.createRunRecord({ yaml: FINITE_YAML, mode: "live" });

            const { actx } = h.makeActx();
            const livePlan = await planActivity(actx, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(livePlan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);

            const testPlan = await planActivity(actx, { runId: testRun.runId, irSha256: testRun.run.irSha256 });
            expect(testPlan.maxNodeExecutions).toBe(WORKFLOW_MAX_NODE_EXECUTIONS);
            expect(testPlan.maxNodeExecutions).toBe(10_000);

            const finitePlan = await planActivity(actx, { runId: finite.runId, irSha256: finite.run.irSha256 });
            expect(finitePlan.maxNodeExecutions).toBe(42);
        } finally {
            await h.cleanup();
        }
    });

    it("D3: enterNodeActivity never calls checkStalePrunedAdmission on finite runs or unpruned unlimited runs", { timeout: TIMEOUT }, async () => {
        let staleCheckCalls = 0;
        const h = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "checkStalePrunedAdmission") {
                        return async (...args) => {
                            staleCheckCalls += 1;
                            return target.checkStalePrunedAdmission(...args);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = h.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = h.makeActx();

            const finite = await h.createRunRecord({ yaml: FINITE_YAML, mode: "live" });
            const finiteRes = await enterActivity(actx, {
                runId: finite.runId, scopeId: "root", nodeId: "step", ordinal: 1, predecessorId: null, arrivalRoute: null,
            });
            expect(finiteRes.admitted).toBe(true);
            expect(staleCheckCalls).toBe(0);

            const unpruned = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            const unprunedRes = await enterActivity(actx, {
                runId: unpruned.runId, scopeId: "root", nodeId: "sleep", ordinal: 1, predecessorId: null, arrivalRoute: null,
            });
            expect(unprunedRes.admitted).toBe(true);
            expect(staleCheckCalls).toBe(0);
        } finally {
            await h.cleanup();
        }
    });

    it("Phase 1+2 in workflow.plan: deletes terminal wfx-/wfs- helpers, excludes Running helpers (H1), clears helper-free waits (N1), and trims controller executions (keepLast: 2)", { timeout: TIMEOUT }, async () => {
        const h = await startHarness(getEnv());
        const holdIds = [];
        try {
            const planActivity = h.activities.get(WORKFLOW_ACTIVITIES.plan);
            const { wfId, runId, run, controllerInstanceId } = await h.createRunRecord({
                yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML,
                mode: "live",
            });

            // Start a real Running controller orchestration that rolls 4 times (5 total executions) so pruneExecutions(keepLast: 2) is exercised live.
            await h.client.startOrchestration(controllerInstanceId, CONTROLLER_CAN_STUB, { rolls: 4 });
            holdIds.push(controllerInstanceId);
            await until("controller has 5 executions", async () => {
                const execs = await h.client.listExecutions(controllerInstanceId);
                return execs.length >= 5 ? execs : null;
            });

            // Insert 520 completed visits: 174 rounds of (sleep wait + pass script + notify send) -> 522 visits, so oldest 22 are outside the 500-row window.
            const visits = [];
            for (let round = 1; round <= 174; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
                visits.push({ nodeId: "notify", ordinal: round, nodeType: "messaging", arrivalRoute: "ok", outcome: "sent", output: { round } });
            }
            const ids = await bulkInsertVisits(h.pool, h.cmsSchema, runId, wfId, visits, { withEvents: true });

            // Candidate window is oldest 22 visits:
            //   idx 0 = sleep#1 (wait, helper-free)
            //   idx 1 = pass#1 (script -> wfx- terminal helper)
            //   idx 2 = notify#1 (send -> wfs- terminal helper)
            //   idx 3 = sleep#2 (wait, helper-free)
            //   idx 4 = pass#2 (script -> wfx- RUNNING helper; MUST NOT be deleted!)
            const wait1Id = ids[0];
            const script1Id = ids[1];
            const send1Id = ids[2];
            const wait2Id = ids[3];
            const runningScriptId = ids[4];

            const script1Helper = workflowEffectInstanceId(script1Id);
            const send1Helper = workflowSendInstanceId(send1Id);
            const runningHelper = workflowEffectInstanceId(runningScriptId);

            await h.client.startOrchestration(script1Helper, HELPER_TERMINAL, {});
            await h.client.startOrchestration(send1Helper, HELPER_TERMINAL, {});
            await h.client.startOrchestration(runningHelper, HELPER_HOLD, {});
            holdIds.push(runningHelper);

            await until("terminal helpers completed", async () => {
                const s1 = (await h.client.getStatus(script1Helper)).status;
                const s2 = (await h.client.getStatus(send1Helper)).status;
                const s3 = (await h.client.getStatus(runningHelper)).status;
                return s1 === "Completed" && s2 === "Completed" && s3 === "Running";
            });

            const { actx, warnings } = h.makeActx();
            const plan = await planActivity(actx, { runId, irSha256: run.irSha256 });
            expect(plan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(warnings).toEqual([]);

            // Terminal helpers must be deleted (NotFound); Running helper must remain Running (H1).
            expect((await h.client.getStatus(script1Helper)).status).toBe("NotFound");
            expect((await h.client.getStatus(send1Helper)).status).toBe("NotFound");
            expect((await h.client.getStatus(runningHelper)).status).toBe("Running");

            // Controller executions trimmed to <= 2 (keepLast: 2).
            const execsAfter = await h.client.listExecutions(controllerInstanceId);
            expect(execsAfter.length).toBeLessThanOrEqual(2);

            // CMS verification: helper-free wait rows + terminal helper rows deleted; runningScriptId retained (H1).
            expect(await h.rawStore.readNodeExecution(wait1Id)).toBeNull();
            expect(await h.rawStore.readNodeExecution(script1Id)).toBeNull();
            expect(await h.rawStore.readNodeExecution(send1Id)).toBeNull();
            expect(await h.rawStore.readNodeExecution(wait2Id)).toBeNull();
            expect(await h.rawStore.readNodeExecution(runningScriptId)).not.toBeNull();

            // Session events for deleted visits removed, surviving visit events preserved.
            const delEvents = await h.q(
                `SELECT count(*)::int AS c FROM SCHEMA.session_events
                  WHERE session_id = $1 AND (data ->> 'nodeExecutionId') = ANY($2::text[])`,
                [wfId, [wait1Id, script1Id, send1Id, wait2Id]],
            );
            expect(delEvents[0].c).toBe(0);

            const afterRun = await h.rawStore.readRun(runId);
            expect(afterRun.prunedExecutions).toBe(21); // 22 outside window minus 1 Running helper (H1)
            expect(afterRun.prunedOrdinalFloors["root/sleep"]).toBeGreaterThanOrEqual(1);
            expect(afterRun.prunedOrdinalFloors["root/pass"]).toBeGreaterThanOrEqual(1);
            expect(afterRun.prunedOrdinalFloors["root/notify"]).toBeGreaterThanOrEqual(1);

            // Surviving boundary row (idx 22, predecessor = ids[21]) had its predecessor unlinked and preserved in unlinkedPredecessorId.
            const boundaryRow = await h.rawStore.readNodeExecution(ids[22]);
            expect(boundaryRow).not.toBeNull();
            expect(boundaryRow.predecessorId).toBeNull();
            expect(boundaryRow.unlinkedPredecessorId).toBe(ids[21]);

            // Also verify enterNodeActivity stale-delivery fence and unlinked-predecessor check on this pruned run!
            const enterActivity = h.activities.get(WORKFLOW_ACTIVITIES.enter);

            // 1) Zombie enter for pruned visit 1 (sleep#1, predecessorId: null, ordinal: 1) -> stale completed receipt, 0 rows inserted.
            const countBefore = (await h.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [runId]))[0].c;
            const zombie1 = await enterActivity(actx, {
                runId, scopeId: "root", nodeId: "sleep", ordinal: 1, predecessorId: null, arrivalRoute: null,
            });
            expect(zombie1).toEqual({ admitted: true, nodeExecutionId: wait1Id, state: "completed", deadlineMs: null });

            // 2) Zombie enter for pruned visit 2 (pass#1, predecessorId: wait1Id which is MISSING!) -> short-circuits before arrival()/readKv(), 0 rows inserted.
            const zombie2 = await enterActivity(actx, {
                runId, scopeId: "root", nodeId: "pass", ordinal: 1, predecessorId: wait1Id, arrivalRoute: "elapsed",
            });
            expect(zombie2).toEqual({ admitted: true, nodeExecutionId: script1Id, state: "completed", deadlineMs: null });

            const countAfter = (await h.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [runId]))[0].c;
            expect(countAfter).toBe(countBefore);

            // 3) Retained boundary row redelivery with its original (now unlinked) predecessorId succeeds without NONDETERMINISTIC_ADMISSION.
            const boundaryReplay = await enterActivity(actx, {
                runId,
                scopeId: "root",
                nodeId: boundaryRow.nodeId,
                ordinal: boundaryRow.ordinal,
                predecessorId: ids[21],
                arrivalRoute: boundaryRow.arrivalRoute,
            });
            expect(boundaryReplay.admitted).toBe(true);
            expect(boundaryReplay.nodeExecutionId).toBe(boundaryRow.nodeExecutionId);
            expect(boundaryReplay.state).toBe("completed");

            // 4) Wrong predecessor on boundary row still fails with NONDETERMINISTIC_ADMISSION.
            await expect(enterActivity(actx, {
                runId,
                scopeId: "root",
                nodeId: boundaryRow.nodeId,
                ordinal: boundaryRow.ordinal,
                predecessorId: "wrong-predecessor-id",
                arrivalRoute: boundaryRow.arrivalRoute,
            })).rejects.toMatchObject({ code: "NONDETERMINISTIC_ADMISSION" });
        } finally {
            for (const id of holdIds) {
                try { await h.client.raiseEvent(id, id.startsWith("wfx-") ? "release" : "end", {}); } catch {}
            }
            await h.cleanup();
        }
    });

    it("N3: lock-free H2 pre-check skips prune when stopping/ended/rerunFrozen, and Phase-1 timeout warns and skips Phase 2 without failing workflow.plan", { timeout: TIMEOUT }, async () => {
        let candidateCalls = 0;
        let phase2Calls = 0;
        const h = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "listPrunableUnlimitedCandidates") {
                        return async (...args) => {
                            candidateCalls += 1;
                            return target.listPrunableUnlimitedCandidates(...args);
                        };
                    }
                    if (prop === "pruneUnlimitedRunHistory") {
                        return async (...args) => {
                            phase2Calls += 1;
                            return target.pruneUnlimitedRunHistory(...args);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
            deps: {
                unlimitedPrunePhase1BudgetMs: 80,
                helperInstanceIdsForVisit: async () => {
                    await pause(200);
                    return [];
                },
            },
        });
        try {
            const planActivity = h.activities.get(WORKFLOW_ACTIVITIES.plan);

            // Part A: Phase-1 budget timeout -> warns, skips Phase 2, plan still returns MAX_SAFE_INTEGER.
            const live = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            await bulkInsertVisits(h.pool, h.cmsSchema, live.runId, live.wfId, visits);

            const { actx, warnings } = h.makeActx();
            const plan = await planActivity(actx, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(plan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(warnings.some(w => /budget|timeout|Phase 1/i.test(w))).toBe(true);
            expect(phase2Calls).toBe(0);
            expect((await h.rawStore.readRun(live.runId)).prunedExecutions).toBe(0);

            // Part B: lock-free H2 pre-check when rerun_frozen = true (and when stop is set) skips Phase 1 completely.
            await h.q(`UPDATE SCHEMA.workflow_runs SET rerun_frozen = TRUE WHERE run_id = $1`, [live.runId]);
            candidateCalls = 0;
            phase2Calls = 0;
            const { actx: actxFrozen, warnings: frozenWarnings } = h.makeActx();
            const planFrozen = await planActivity(actxFrozen, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(planFrozen.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(candidateCalls).toBe(0);
            expect(phase2Calls).toBe(0);
            expect(frozenWarnings).toEqual([]);

            // Also verify stop set triggers lock-free H2 pre-check.
            await h.q(
                `UPDATE SCHEMA.workflow_runs
                    SET rerun_frozen = FALSE,
                        stop_requested_at = now(),
                        stop_deadline_at = now(),
                        stop_request = $2
                  WHERE run_id = $1`,
                [live.runId, canonicalJson({ operationId: "stop-op-1", reason: "test", actor: { kind: "system", name: "test" }, graceSeconds: 0 })],
            );
            candidateCalls = 0;
            const { actx: actxStop } = h.makeActx();
            const planStop = await planActivity(actxStop, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(planStop.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(candidateCalls).toBe(0);
            expect(phase2Calls).toBe(0);

            // Also verify ended run (status='completed', finished_at set) triggers lock-free H2 pre-check.
            await h.q(
                `UPDATE SCHEMA.workflow_runs
                    SET status = 'completed',
                        finished_at = now(),
                        stop_requested_at = NULL,
                        stop_deadline_at = NULL,
                        stop_request = NULL,
                        rerun_frozen = FALSE
                  WHERE run_id = $1`,
                [live.runId],
            );
            candidateCalls = 0;
            const { actx: actxEnded, warnings: endedWarnings } = h.makeActx();
            const planEnded = await planActivity(actxEnded, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(planEnded.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(candidateCalls).toBe(0);
            expect(phase2Calls).toBe(0);
            expect(endedWarnings).toEqual([]);
        } finally {
            await h.cleanup();
        }
    });

    it("D1: enterNodeActivity in-loop recheck paths (staleOnRace after missing predecessor and staleRetry on second evaluation)", { timeout: TIMEOUT }, async () => {
        // Subcase 1: staleOnRace — predecessor and visit are pruned between row-first read and arrival();
        // arrival() throws WORKFLOW_STORE_CORRUPT, caught and resolved via checkStaleFloor with 0 rows written.
        let raceRunId = null;
        let raceVisit1Id = null;
        let raceVisit2Id = null;
        let raceRowReadHidden = false;
        let racePrunedInReadKv = false;
        let raceStaleChecks = 0;
        const hRace = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "readNodeExecution") {
                        return async (id) => {
                            if (id === raceVisit2Id && !raceRowReadHidden) {
                                raceRowReadHidden = true;
                                return null;
                            }
                            return target.readNodeExecution(id);
                        };
                    }
                    if (prop === "readKv") {
                        return async (runId, rev) => {
                            if (runId === raceRunId && !racePrunedInReadKv) {
                                racePrunedInReadKv = true;
                                await target.pruneUnlimitedRunHistory(runId, {
                                    clearedNodeExecutionIds: [raceVisit1Id, raceVisit2Id],
                                    retainedExecutions: 500,
                                    inboxRetentionSeconds: 86_400,
                                });
                            }
                            return target.readKv(runId, rev);
                        };
                    }
                    if (prop === "checkStalePrunedAdmission") {
                        return async (...args) => {
                            raceStaleChecks += 1;
                            return target.checkStalePrunedAdmission(...args);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hRace.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hRace.makeActx();
            const live = await hRace.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            raceRunId = live.runId;
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            const ids = await bulkInsertVisits(hRace.pool, hRace.cmsSchema, live.runId, live.wfId, visits);
            raceVisit1Id = ids[0];
            raceVisit2Id = ids[1];

            const res = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "pass", ordinal: 1, predecessorId: raceVisit1Id, arrivalRoute: "elapsed",
            });
            expect(res).toEqual({ admitted: true, nodeExecutionId: raceVisit2Id, state: "completed", deadlineMs: null });
            expect(racePrunedInReadKv).toBe(true);
            expect(raceStaleChecks).toBe(1);
            expect(await hRace.rawStore.readNodeExecution(raceVisit1Id)).toBeNull();
            expect(await hRace.rawStore.readNodeExecution(raceVisit2Id)).toBeNull();
            const rowsAfterRace = (await hRace.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [live.runId]))[0].c;
            expect(rowsAfterRace).toBe(518);
        } finally {
            await hRace.cleanup();
        }

        // Subcase 2: staleRetry — first evaluation hits kv_changed after visit is pruned;
        // second evaluation re-reads run, hits staleRetry before readKv/enterNode, and writes 0 rows.
        let retryRunId = null;
        let retryVisit1Id = null;
        let retryRowReadHidden = false;
        let retryReadKvCalls = 0;
        let retryEnterCalls = 0;
        let retryStaleChecks = 0;
        const hRetry = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "readNodeExecution") {
                        return async (id) => {
                            if (id === retryVisit1Id && !retryRowReadHidden) {
                                retryRowReadHidden = true;
                                return null;
                            }
                            return target.readNodeExecution(id);
                        };
                    }
                    if (prop === "readKv") {
                        return async (runId, rev) => {
                            if (runId === retryRunId) retryReadKvCalls += 1;
                            return target.readKv(runId, rev);
                        };
                    }
                    if (prop === "enterNode") {
                        return async (input) => {
                            if (input.runId === retryRunId) {
                                retryEnterCalls += 1;
                                const pruned = await target.pruneUnlimitedRunHistory(input.runId, {
                                    clearedNodeExecutionIds: [retryVisit1Id],
                                    retainedExecutions: 500,
                                    inboxRetentionSeconds: 86_400,
                                });
                                return { admitted: false, reason: "kv_changed", run: pruned.run };
                            }
                            return target.enterNode(input);
                        };
                    }
                    if (prop === "checkStalePrunedAdmission") {
                        return async (...args) => {
                            retryStaleChecks += 1;
                            return target.checkStalePrunedAdmission(...args);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hRetry.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hRetry.makeActx();
            const live = await hRetry.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            retryRunId = live.runId;
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            const ids = await bulkInsertVisits(hRetry.pool, hRetry.cmsSchema, live.runId, live.wfId, visits);
            retryVisit1Id = ids[0];

            const res = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "sleep", ordinal: 1, predecessorId: null, arrivalRoute: null,
            });
            expect(res).toEqual({ admitted: true, nodeExecutionId: retryVisit1Id, state: "completed", deadlineMs: null });
            expect(retryEnterCalls).toBe(1);
            expect(retryReadKvCalls).toBe(1);
            expect(retryStaleChecks).toBe(1);
            expect(await hRetry.rawStore.readNodeExecution(retryVisit1Id)).toBeNull();
            const rowsAfterRetry = (await hRetry.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [live.runId]))[0].c;
            expect(rowsAfterRetry).toBe(519);
        } finally {
            await hRetry.cleanup();
        }
    });

    it("workflow.plan deletes a message after 24 hours, also when the run has no old visit", { timeout: TIMEOUT }, async () => {
        const h = await startHarness(getEnv());
        try {
            const { actx, warnings } = h.makeActx();
            const live = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            await h.client.startOrchestration(live.controllerInstanceId, CONTROLLER_CAN_STUB, { rolls: 0 });
            await until("controller running", async () => (await h.client.getStatus(live.controllerInstanceId)).status === "Running");
            for (const [id, hours] of [["old", 25], ["new", 23]]) {
                await h.q(`INSERT INTO SCHEMA.workflow_inbox (message_id, workflow_session_id, run_id, sender_session_id, operation_id, request_sha256, contract,
                        correlation, payload, accepted_at, expires_at)
                    VALUES ($1, $2, $3, 'someone', $1, $4, 'Ping@1', '{}', '{}', now() - make_interval(hours => $5), now() - make_interval(hours => $5) + interval '1 second')`,
                    [id, live.wfId, live.runId, "0".repeat(64), hours]);
            }
            await h.activities.get(WORKFLOW_ACTIVITIES.plan)(actx, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(warnings).toEqual([]);
            const rows = await h.q("SELECT message_id FROM SCHEMA.workflow_inbox WHERE run_id = $1", [live.runId]);
            expect(rows.map((row) => row.message_id)).toEqual(["new"]);
        } finally {
            await h.cleanup();
        }
    });

    it("prune error inside workflow.plan warns via actx.traceWarn and never fails workflow.plan", { timeout: TIMEOUT }, async () => {
        const h = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "listPrunableUnlimitedCandidates") {
                        return async () => { throw new Error("simulated prune boom"); };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const planActivity = h.activities.get(WORKFLOW_ACTIVITIES.plan);
            const live = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            const { actx, warnings } = h.makeActx();
            const plan = await planActivity(actx, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(plan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(warnings.some(w => w.includes("simulated prune boom"))).toBe(true);
        } finally {
            await h.cleanup();
        }
    });

    it("live unlimited run completes across continue-as-new on real controller 1.3.0 with zero leaks (assertNoLeaks) and endWorkflowContinuedSessions uses listContinuedAgentSessionIds", { timeout: TIMEOUT }, async () => {
        let listContinuedCalls = 0;
        const h = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "listContinuedAgentSessionIds") {
                        return async (...args) => {
                            listContinuedCalls += 1;
                            return target.listContinuedAgentSessionIds(...args);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const ownerId = randomUUID();
            await h.catalog.createSession(ownerId, { owner: OWNER });
            await h.client.startOrchestration(`session-${ownerId}`, OWNER_STAND_IN, {});
            await until("owner running", async () => (await h.client.getStatus(`session-${ownerId}`)).status === "Running");

            const wfId = randomUUID();
            const created = await createWorkflow(h.host, {
                workflowSessionId: wfId,
                parentSessionId: ownerId,
                yaml: UNLIMITED_FAST_LOOP_YAML,
                actor: ACTOR,
                operationId: `create-fast-${ownerId}`,
                publish: true,
                start: { inputs: {} },
                title: "unlimited-fast-loop",
            });
            expect(created.receipt.run?.runId).toBeTruthy();

            // Wait for 30 script visits (forces continue-as-new at 25 admissions -> workflow.plan runs on execution 2!) and terminal completion.
            const finished = await until("unlimited fast loop terminal", async () => {
                const r = await h.rawStore.readRun(created.receipt.run.runId);
                return r && ["completed", "failed", "cancelled", "stopped"].includes(r.status) ? r : null;
            }, 60_000);
            expect(finished.status, JSON.stringify(finished.terminalError)).toBe("completed");
            expect(finished.terminalOutcome).toBe("succeeded");

            // Verify endWorkflowContinuedSessions uses listContinuedAgentSessionIds without calling listAgentInvocations(10_000).
            await endWorkflowContinuedSessions(h.store, h.client, finished.runId);
            expect(listContinuedCalls).toBeGreaterThanOrEqual(1);

            // End owner and sweep the tree: assertNoLeaks must pass with zero leaks across all 8 categories!
            await h.client.raiseEvent(`session-${ownerId}`, "end", {});
            await until("owner completed", async () => (await h.client.getStatus(`session-${ownerId}`)).status === "Completed");
            await h.catalog.updateSession(ownerId, { state: "completed" });

            await sweepOwnerTree({
                store: h.rawStore,
                catalog: h.catalog,
                duroxideClient: h.client,
                q: h.q,
                ownerId,
            });
        } finally {
            await h.cleanup();
        }
    });

    const UNLIMITED_KV_RACE_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-kv-race, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
initial: sleep
states:
  sleep:
    type: wait
    seconds: 10
    transition: { next: { elapsed: pass } }
  pass:
    type: script
    input:
      greeting: '\${kv.greeting ?? "none"}'
    source: 'await setResult("ok", { seen: context.input.greeting });'
    transition: { next: { ok: sleep, stop: done } }
  done:
    type: terminal
    outcome: succeeded
`;

    it("E09 (1): concurrent set_vars + prune deleting fast-path KV revision retries and admits with new revision", { timeout: TIMEOUT }, async () => {
        // Concurrent set_vars (2 -> 3) + prune deletes unreferenced KV revision 2 right before readKv(runId, 2):
        // enterNodeActivity rechecks under the run lock, sees kvRevision advanced to 3, retries, and admits with rev 3.
        let advRunId = null;
        let advWfId = null;
        let advClearedIds = [];
        let advRaced = false;
        const advReadKvRevs = [];
        const hAdv = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "readKv") {
                        return async (runId, rev) => {
                            if (runId === advRunId) {
                                advReadKvRevs.push(rev);
                                if (!advRaced && rev === 2) {
                                    advRaced = true;
                                    await target.setRunVars({
                                        workflowSessionId: advWfId,
                                        runId,
                                        set: { greeting: "rev3" },
                                        delete: [],
                                        expectedRevision: 2,
                                        operationId: `vars-3-${runId}`,
                                        requestSha256: sha256Hex(`vars-3-${runId}`),
                                        actor: ACTOR,
                                    });
                                    const pruned = await target.pruneUnlimitedRunHistory(runId, {
                                        clearedNodeExecutionIds: advClearedIds,
                                        retainedExecutions: 500,
                                        inboxRetentionSeconds: 86_400,
                                    });
                                    expect(pruned.pruned).toBe(true);
                                    expect(pruned.deleted.kvRevisions).toBe(1);
                                }
                            }
                            return target.readKv(runId, rev);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hAdv.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hAdv.makeActx();
            const live = await hAdv.createRunRecord({ yaml: UNLIMITED_KV_RACE_YAML, mode: "live" });
            advRunId = live.runId;
            advWfId = live.wfId;
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            visits.push({ nodeId: "sleep", ordinal: 261, nodeType: "wait", arrivalRoute: "ok", outcome: "elapsed", output: { round: 261 } });
            const ids = await bulkInsertVisits(hAdv.pool, hAdv.cmsSchema, live.runId, live.wfId, visits);
            advClearedIds = [ids[0], ids[1]];
            const sleep261Id = ids[ids.length - 1];

            // Bump kvRevision 1 -> 2 with no node referencing revision 2 yet.
            await hAdv.rawStore.setRunVars({
                workflowSessionId: live.wfId,
                runId: live.runId,
                set: { greeting: "rev2" },
                delete: [],
                expectedRevision: 1,
                operationId: `vars-2-${live.runId}`,
                requestSha256: sha256Hex(`vars-2-${live.runId}`),
                actor: ACTOR,
            });

            const res = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "pass", ordinal: 261, predecessorId: sleep261Id, arrivalRoute: "elapsed",
            });
            const pass261Id = nodeExecutionIdFor(live.runId, "root", "pass", 261);
            expect(res).toEqual({ admitted: true, nodeExecutionId: pass261Id, state: "pending", deadlineMs: null });
            expect(advRaced).toBe(true);
            expect(advReadKvRevs).toEqual([2, 3]);
            const admittedRow = await hAdv.rawStore.readNodeExecution(pass261Id);
            expect(admittedRow).not.toBeNull();
            expect(admittedRow.kvRevision).toBe(3);
            expect(admittedRow.input).toEqual({ greeting: "rev3" });
            const kvRev2Rows = await hAdv.q(`SELECT revision FROM SCHEMA.workflow_kv_revisions WHERE run_id = $1 AND revision = 2`, [live.runId]);
            expect(kvRev2Rows).toHaveLength(0);
        } finally {
            await hAdv.cleanup();
        }
    });

    it("E09 (2): pruned visit at/below floor after concurrent set_vars + prune returns stale completed receipt with 0 rows written", { timeout: TIMEOUT }, async () => {
        // set_vars (2 -> 3) + prune runs between readRun and readNodeExecution, so enterNodeActivity has stale run
        // snapshot (old floor {}, old kvRevision 2), readNodeExecution returns null, readKv(runId, 2) throws
        // WORKFLOW_STORE_CORRUPT, and locked recheck returns stale completed receipt with 0 rows written.
        let floorRunId = null;
        let floorWfId = null;
        let floorVisit1Id = null;
        let floorClearedIds = [];
        let floorRaced = false;
        const floorReadKvRevs = [];
        const hFloor = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "readNodeExecution") {
                        return async (id) => {
                            if (id === floorVisit1Id && !floorRaced) {
                                floorRaced = true;
                                await target.setRunVars({
                                    workflowSessionId: floorWfId,
                                    runId: floorRunId,
                                    set: { greeting: "rev3" },
                                    delete: [],
                                    expectedRevision: 2,
                                    operationId: `vars-3-${floorRunId}`,
                                    requestSha256: sha256Hex(`vars-3-${floorRunId}`),
                                    actor: ACTOR,
                                });
                                const pruned = await target.pruneUnlimitedRunHistory(floorRunId, {
                                    clearedNodeExecutionIds: floorClearedIds,
                                    retainedExecutions: 500,
                                    inboxRetentionSeconds: 86_400,
                                });
                                expect(pruned.pruned).toBe(true);
                                expect(pruned.deleted.kvRevisions).toBe(1);
                            }
                            return target.readNodeExecution(id);
                        };
                    }
                    if (prop === "readKv") {
                        return async (runId, rev) => {
                            if (runId === floorRunId) floorReadKvRevs.push(rev);
                            return target.readKv(runId, rev);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hFloor.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hFloor.makeActx();
            const live = await hFloor.createRunRecord({ yaml: UNLIMITED_KV_RACE_YAML, mode: "live" });
            floorRunId = live.runId;
            floorWfId = live.wfId;
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            const ids = await bulkInsertVisits(hFloor.pool, hFloor.cmsSchema, live.runId, live.wfId, visits);
            floorVisit1Id = ids[0];
            floorClearedIds = [ids[0], ids[1]];

            await hFloor.rawStore.setRunVars({
                workflowSessionId: live.wfId,
                runId: live.runId,
                set: { greeting: "rev2" },
                delete: [],
                expectedRevision: 1,
                operationId: `vars-2-${live.runId}`,
                requestSha256: sha256Hex(`vars-2-${live.runId}`),
                actor: ACTOR,
            });

            const res = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "sleep", ordinal: 1, predecessorId: null, arrivalRoute: null,
            });
            expect(res).toEqual({ admitted: true, nodeExecutionId: floorVisit1Id, state: "completed", deadlineMs: null });
            expect(floorRaced).toBe(true);
            expect(floorReadKvRevs).toEqual([2]);
            expect(await hFloor.rawStore.readNodeExecution(floorVisit1Id)).toBeNull();
            const remaining = (await hFloor.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [live.runId]))[0].c;
            expect(remaining).toBe(518);
        } finally {
            await hFloor.cleanup();
        }
    });

    it("E09 (3): genuinely missing KV revision with no prune/advance still throws WORKFLOW_STORE_CORRUPT (and finite runs bypass locked recheck)", { timeout: TIMEOUT }, async () => {
        let finiteLockedChecks = 0;
        const hCorrupt = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "checkStalePrunedAdmission" || prop === "checkPrunedAdmissionState") {
                        return async (...args) => {
                            finiteLockedChecks += 1;
                            return target[prop](...args);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hCorrupt.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hCorrupt.makeActx();

            const live = await hCorrupt.createRunRecord({ yaml: UNLIMITED_KV_RACE_YAML, mode: "live" });
            await hCorrupt.q(`DELETE FROM SCHEMA.workflow_kv_revisions WHERE run_id = $1 AND revision = 1`, [live.runId]);
            await expect(enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "sleep", ordinal: 1, predecessorId: null, arrivalRoute: null,
            })).rejects.toMatchObject({ code: "WORKFLOW_STORE_CORRUPT" });
            const unlimitedRows = (await hCorrupt.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [live.runId]))[0].c;
            expect(unlimitedRows).toBe(0);

            finiteLockedChecks = 0;
            const finite = await hCorrupt.createRunRecord({ yaml: FINITE_YAML, mode: "live" });
            await hCorrupt.q(`DELETE FROM SCHEMA.workflow_kv_revisions WHERE run_id = $1 AND revision = 1`, [finite.runId]);
            await expect(enterActivity(actx, {
                runId: finite.runId, scopeId: "root", nodeId: "step", ordinal: 1, predecessorId: null, arrivalRoute: null,
            })).rejects.toMatchObject({ code: "WORKFLOW_STORE_CORRUPT" });
            expect(finiteLockedChecks).toBe(0);
            const finiteRows = (await hCorrupt.q(`SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`, [finite.runId]))[0].c;
            expect(finiteRows).toBe(0);
        } finally {
            await hCorrupt.cleanup();
        }
    });

    it("E09 (4): concurrent admission + set_vars + prune returns existing admission receipt under lock without re-reading KV", { timeout: TIMEOUT }, async () => {
        let existRunId = null;
        let existWfId = null;
        let existPass261Id = null;
        let existSleep261Id = null;
        let existClearedIds = [];
        let existRaced = false;
        const existReadKvRevs = [];
        const hExist = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "readKv") {
                        return async (runId, rev) => {
                            if (runId === existRunId) {
                                existReadKvRevs.push(rev);
                                if (!existRaced && rev === 2) {
                                    existRaced = true;
                                    await target.setRunVars({
                                        workflowSessionId: existWfId,
                                        runId,
                                        set: { greeting: "rev3" },
                                        delete: [],
                                        expectedRevision: 2,
                                        operationId: `vars-3-${runId}`,
                                        requestSha256: sha256Hex(`vars-3-${runId}`),
                                        actor: ACTOR,
                                    });
                                    await target.enterNode({
                                        runId,
                                        nodeExecutionId: existPass261Id,
                                        scopeId: "root",
                                        nodeId: "pass",
                                        ordinal: 261,
                                        nodeType: "script",
                                        predecessorId: existSleep261Id,
                                        arrivalRoute: "elapsed",
                                        inputText: canonicalJson({ greeting: "rev3" }),
                                        kvRevision: 3,
                                        waitSeconds: null,
                                        immediate: null,
                                    });
                                    const pruned = await target.pruneUnlimitedRunHistory(runId, {
                                        clearedNodeExecutionIds: existClearedIds,
                                        retainedExecutions: 500,
                                        inboxRetentionSeconds: 86_400,
                                    });
                                    expect(pruned.pruned).toBe(true);
                                    expect(pruned.deleted.kvRevisions).toBe(1);
                                }
                            }
                            return target.readKv(runId, rev);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hExist.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hExist.makeActx();
            const live = await hExist.createRunRecord({ yaml: UNLIMITED_KV_RACE_YAML, mode: "live" });
            existRunId = live.runId;
            existWfId = live.wfId;
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            visits.push({ nodeId: "sleep", ordinal: 261, nodeType: "wait", arrivalRoute: "ok", outcome: "elapsed", output: { round: 261 } });
            const ids = await bulkInsertVisits(hExist.pool, hExist.cmsSchema, live.runId, live.wfId, visits);
            existClearedIds = [ids[0], ids[1]];
            existSleep261Id = ids[ids.length - 1];
            existPass261Id = nodeExecutionIdFor(live.runId, "root", "pass", 261);

            await hExist.rawStore.setRunVars({
                workflowSessionId: live.wfId,
                runId: live.runId,
                set: { greeting: "rev2" },
                delete: [],
                expectedRevision: 1,
                operationId: `vars-2-${live.runId}`,
                requestSha256: sha256Hex(`vars-2-${live.runId}`),
                actor: ACTOR,
            });

            const res = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "pass", ordinal: 261, predecessorId: existSleep261Id, arrivalRoute: "elapsed",
            });
            expect(res).toEqual({ admitted: true, nodeExecutionId: existPass261Id, state: "pending", deadlineMs: null });
            expect(existRaced).toBe(true);
            expect(existReadKvRevs).toEqual([2]);
        } finally {
            await hExist.cleanup();
        }
    });

    it("E09 (D2): repeated readKv prune races hit WORKFLOW_ADMISSION_EVALUATIONS cap and throw KV_CHANGING", { timeout: TIMEOUT }, async () => {
        let capRunId = null;
        let capWfId = null;
        let capIds = [];
        let capClearCursor = 0;
        const capReadKvRevs = [];
        const hCap = await startHarness(getEnv(), {
            wrapStore: (raw) => new Proxy(raw, {
                get(target, prop) {
                    if (prop === "readKv") {
                        return async (runId, rev) => {
                            if (runId === capRunId) {
                                capReadKvRevs.push(rev);
                                const nextRev = rev + 1;
                                await target.setRunVars({
                                    workflowSessionId: capWfId,
                                    runId,
                                    set: { greeting: `rev${nextRev}` },
                                    delete: [],
                                    expectedRevision: rev,
                                    operationId: `vars-${nextRev}-${runId}`,
                                    requestSha256: sha256Hex(`vars-${nextRev}-${runId}`),
                                    actor: ACTOR,
                                });
                                const batch = [capIds[capClearCursor], capIds[capClearCursor + 1]];
                                capClearCursor += 2;
                                const pruned = await target.pruneUnlimitedRunHistory(runId, {
                                    clearedNodeExecutionIds: batch,
                                    retainedExecutions: 500,
                                    inboxRetentionSeconds: 86_400,
                                });
                                expect(pruned.pruned).toBe(true);
                                expect(pruned.deleted.kvRevisions).toBe(1);
                            }
                            return target.readKv(runId, rev);
                        };
                    }
                    const value = target[prop];
                    return typeof value === "function" ? value.bind(target) : value;
                },
            }),
        });
        try {
            const enterActivity = hCap.activities.get(WORKFLOW_ACTIVITIES.enter);
            const { actx } = hCap.makeActx();
            const live = await hCap.createRunRecord({ yaml: UNLIMITED_KV_RACE_YAML, mode: "live" });
            capRunId = live.runId;
            capWfId = live.wfId;
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            visits.push({ nodeId: "sleep", ordinal: 261, nodeType: "wait", arrivalRoute: "ok", outcome: "elapsed", output: { round: 261 } });
            capIds = await bulkInsertVisits(hCap.pool, hCap.cmsSchema, live.runId, live.wfId, visits);
            const sleep261Id = capIds[capIds.length - 1];
            const pass261Id = nodeExecutionIdFor(live.runId, "root", "pass", 261);

            await hCap.rawStore.setRunVars({
                workflowSessionId: live.wfId,
                runId: live.runId,
                set: { greeting: "rev2" },
                delete: [],
                expectedRevision: 1,
                operationId: `vars-2-${live.runId}`,
                requestSha256: sha256Hex(`vars-2-${live.runId}`),
                actor: ACTOR,
            });

            await expect(enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "pass", ordinal: 261, predecessorId: sleep261Id, arrivalRoute: "elapsed",
            })).rejects.toMatchObject({ code: "KV_CHANGING" });
            expect(capReadKvRevs).toEqual([2, 3, 4, 5, 6]);
            expect(await hCap.rawStore.readNodeExecution(pass261Id)).toBeNull();
        } finally {
            await hCap.cleanup();
        }
    });

    it("F1: FAILED visit with backward-stepped entered_at survives prune via admission_seq, and next admission + carry succeed", { timeout: TIMEOUT }, async () => {
        const UNLIMITED_CLOCK_STEP_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-clock-step, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
initial: sleep
states:
  sleep:
    type: wait
    seconds: 10
    transition: { next: { elapsed: pass } }
  pass:
    type: script
    carry:
      round: '\${input.round}'
    source: 'await setResult("ok", { round: context.input.round });'
    transition: { next: { ok: sleep, failure: recover } }
  recover:
    type: script
    input:
      carriedRound: '\${input.carry.round}'
      errCode: '\${input.result.code}'
    source: 'await setResult("ok", { recovered: true });'
    transition: { next: { ok: sleep, stop: done } }
  done:
    type: terminal
    outcome: succeeded
`;
        const h = await startHarness(getEnv());
        let controllerId = null;
        try {
            const enterActivity = h.activities.get(WORKFLOW_ACTIVITIES.enter);
            const planActivity = h.activities.get(WORKFLOW_ACTIVITIES.plan);
            const { actx, warnings } = h.makeActx();
            const live = await h.createRunRecord({ yaml: UNLIMITED_CLOCK_STEP_YAML, mode: "live" });
            controllerId = live.controllerInstanceId;
            await h.client.startOrchestration(controllerId, CONTROLLER_CAN_STUB, { rolls: 0 });
            await until("f1 controller running", async () => (await h.client.getStatus(controllerId)).status === "Running");

            // Insert 260 completed rounds (520 visits) plus sleep ordinal 261 so the run exceeds the 500-row window.
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            visits.push({ nodeId: "sleep", ordinal: 261, nodeType: "wait", arrivalRoute: "ok", outcome: "elapsed", output: { round: 261 } });
            const ids = await bulkInsertVisits(h.pool, h.cmsSchema, live.runId, live.wfId, visits);
            const sleep261Id = ids[ids.length - 1];

            // Admit pass ordinal 261 via the real enter activity (captures carry snapshot { round: 261 }) and fail it with runtime_error
            // so latest_outputs does NOT pin it.
            const entered = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "pass", ordinal: 261, predecessorId: sleep261Id, arrivalRoute: "elapsed",
            });
            expect(entered.admitted).toBe(true);
            const pass261Id = entered.nodeExecutionId;
            await h.q(
                `UPDATE SCHEMA.workflow_node_executions
                    SET state = 'completed',
                        outcome = 'failure',
                        result_kind = 'runtime_error',
                        output = NULL,
                        error = $2,
                        winner = 'effect',
                        completed_at = now(),
                        entered_at = '2020-01-01T00:00:00Z'::timestamptz
                  WHERE node_execution_id = $1`,
                [pass261Id, canonicalJson({ code: "clock_step_err", message: "simulated backward clock step" })],
            );

            // Phase 1 candidate scan must NOT nominate the failed live predecessor even though its entered_at is in 2020.
            const candidates = await h.rawStore.listPrunableUnlimitedCandidates(live.runId, {
                retainedExecutions: WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS,
                inboxRetentionSeconds: WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS,
                limit: WORKFLOW_UNLIMITED_PRUNE_BATCH,
            });
            expect(candidates.length).toBeGreaterThan(0);
            expect(candidates.map(c => c.nodeExecutionId)).not.toContain(pass261Id);

            // Run workflow.plan (full Phase 1 + Phase 2 prune) and also verify direct Phase 2 refuses to delete pass261Id.
            const plan = await planActivity(actx, { runId: live.runId, irSha256: live.run.irSha256 });
            expect(plan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
            expect(warnings).toEqual([]);
            await h.rawStore.pruneUnlimitedRunHistory(live.runId, {
                clearedNodeExecutionIds: [pass261Id],
                retainedExecutions: WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS,
                inboxRetentionSeconds: WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS,
            });

            // The failed live predecessor must survive prune, while oldest visits were pruned.
            const survivor = await h.rawStore.readNodeExecution(pass261Id);
            expect(survivor).not.toBeNull();
            expect(await h.rawStore.readNodeExecution(ids[0])).toBeNull();

            // Next admission (recover) from the failed predecessor must succeed and preserve carry + error.
            const recovered = await enterActivity(actx, {
                runId: live.runId, scopeId: "root", nodeId: "recover", ordinal: 1, predecessorId: pass261Id, arrivalRoute: "failure",
            });
            expect(recovered).toEqual({
                admitted: true,
                nodeExecutionId: nodeExecutionIdFor(live.runId, "root", "recover", 1),
                state: "pending",
                deadlineMs: null,
            });
            const recoverRow = await h.rawStore.readNodeExecution(recovered.nodeExecutionId);
            expect(recoverRow).not.toBeNull();
            expect(recoverRow.input).toEqual({ carriedRound: 261, errCode: "clock_step_err" });
        } finally {
            if (controllerId) {
                try { await h.client.raiseEvent(controllerId, "end", {}); } catch {}
            }
            await h.cleanup();
        }
    });

    it("real-runtime script+wait unlimited loop past 1,000 visits keeps node rows and session_events bounded with nodeExecutionId on every per-visit event", { timeout: LONG_TIMEOUT }, async () => {
        const UNLIMITED_SCRIPT_WAIT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-events-bound, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
initial: pass
states:
  pass:
    type: script
    input:
      n: '\${states.pass.output.n ?? 0}'
    source: |
      const n = Number(context.input.n ?? 0) + 1;
      await setResult("ok", { n });
    transition: { next: { ok: sleep, stop: done } }
  sleep:
    type: wait
    seconds: 1
    transition: { next: { elapsed: pass } }
  done:
    type: terminal
    outcome: succeeded
`;
        const h = await startHarness(getEnv());
        let controllerId = null;
        try {
            const beginActivity = h.activities.get(WORKFLOW_ACTIVITIES.begin);
            const planActivity = h.activities.get(WORKFLOW_ACTIVITIES.plan);
            const enterActivity = h.activities.get(WORKFLOW_ACTIVITIES.enter);
            const runScriptActivity = h.activities.get(WORKFLOW_ACTIVITIES.runScript);
            const recordEffectActivity = h.activities.get(WORKFLOW_ACTIVITIES.recordEffectResult);
            const elapseActivity = h.activities.get(WORKFLOW_ACTIVITIES.elapse);
            const { actx, warnings } = h.makeActx();

            const actualOwnerId = randomUUID();
            await h.catalog.createSession(actualOwnerId, { owner: OWNER });
            const wfId = randomUUID();
            const runId = randomUUID();
            const compiled = compileWorkflow(UNLIMITED_SCRIPT_WAIT_YAML);
            expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
            await h.catalog.createWorkflowSession(wfId, {
                parentSessionId: actualOwnerId,
                title: "unlimited-events-bound",
                creationConfig: { workflow: { name: compiled.name, version: compiled.version } },
            });
            controllerId = `session-${wfId}`;
            await h.rawStore.createDefinition({
                workflowSessionId: wfId,
                parentSessionId: actualOwnerId,
                notifyParent: true,
                yaml: UNLIMITED_SCRIPT_WAIT_YAML,
                compiled,
                actor: ACTOR,
                operationId: `create-${wfId}`,
                requestSha256: sha256Hex(`create-${wfId}`),
                publish: true,
                start: {
                    runId,
                    mode: "live",
                    inputsText: canonicalJson({}),
                    kvText: canonicalJson({}),
                    controllerInstanceId: controllerId,
                    controllerVersion: "1.3.0",
                    testAgentMode: null,
                },
                title: "unlimited-events-bound",
            });
            const live = { wfId, runId, run: await h.rawStore.readRun(runId) };
            await h.client.startOrchestration(controllerId, CONTROLLER_CAN_STUB, { rolls: 0 });
            await until("events-bound controller running", async () => (await h.client.getStatus(controllerId)).status === "Running");

            await beginActivity(actx, { runId: live.runId });

            const ROUNDS = 520; // 1,040 real visits (520 pass script + 520 sleep wait)
            let admissions = 0;
            let predecessorId = null;
            let arrivalRoute = null;
            for (let round = 1; round <= ROUNDS; round += 1) {
                if (admissions % 25 === 0) {
                    const plan = await planActivity(actx, { runId: live.runId, irSha256: live.run.irSha256 });
                    expect(plan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
                }
                const enteredPass = await enterActivity(actx, {
                    runId: live.runId, scopeId: "root", nodeId: "pass", ordinal: round, predecessorId, arrivalRoute,
                });
                expect(enteredPass.admitted).toBe(true);
                admissions += 1;
                const scriptOutcome = await runScriptActivity(actx, {
                    runId: live.runId, nodeExecutionId: enteredPass.nodeExecutionId, controllerInstanceId: controllerId,
                });
                expect(scriptOutcome.kind).toBe("result");
                const recorded = await recordEffectActivity(actx, {
                    runId: live.runId, nodeExecutionId: enteredPass.nodeExecutionId, controllerInstanceId: controllerId, outcome: scriptOutcome,
                });
                expect(recorded.won).toBe(true);
                expect(recorded.outcome).toBe("ok");

                if (admissions % 25 === 0) {
                    const plan = await planActivity(actx, { runId: live.runId, irSha256: live.run.irSha256 });
                    expect(plan.maxNodeExecutions).toBe(Number.MAX_SAFE_INTEGER);
                }
                const enteredSleep = await enterActivity(actx, {
                    runId: live.runId, scopeId: "root", nodeId: "sleep", ordinal: round, predecessorId: enteredPass.nodeExecutionId, arrivalRoute: "ok",
                });
                expect(enteredSleep.admitted).toBe(true);
                admissions += 1;
                // Advance the 1s wait deadline to entered_at so real workflow.elapse completes immediately without 520s wall sleep.
                await h.q(
                    `UPDATE SCHEMA.workflow_node_executions SET deadline_at = entered_at WHERE node_execution_id = $1`,
                    [enteredSleep.nodeExecutionId],
                );
                const elapsed = await elapseActivity(actx, {
                    runId: live.runId, nodeExecutionIds: [enteredSleep.nodeExecutionId],
                });
                expect(elapsed.notDue).toEqual([]);

                predecessorId = enteredSleep.nodeExecutionId;
                arrivalRoute = "elapsed";
            }
            expect(warnings).toEqual([]);
            expect(admissions).toBe(1040);

            const runAfter = await h.rawStore.readRun(live.runId);
            expect(runAfter.prunedExecutions).toBeGreaterThanOrEqual(500);

            // (a) Node rows stay bounded: <= 500 window + one prune batch slack (200) + pinned (latest outputs per state).
            const nodeCount = (await h.q(
                `SELECT count(*)::int AS c FROM SCHEMA.workflow_node_executions WHERE run_id = $1`,
                [live.runId],
            ))[0].c;
            expect(nodeCount).toBeLessThanOrEqual(WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS + WORKFLOW_UNLIMITED_PRUNE_BATCH + 2);
            expect(nodeCount).toBeGreaterThanOrEqual(WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS);

            // (b) Workflow session_events stay bounded: <= 2 per retained row + small constant for run-level events.
            const eventCount = (await h.q(
                `SELECT count(*)::int AS c FROM SCHEMA.session_events WHERE session_id = $1`,
                [live.wfId],
            ))[0].c;
            expect(eventCount).toBeLessThanOrEqual(2 * nodeCount + 10);

            // Every per-visit event in session_events belongs to a surviving node_execution_id (no orphans left behind).
            const orphanEvents = (await h.q(
                `SELECT count(*)::int AS c
                   FROM SCHEMA.session_events e
                  WHERE e.session_id = $1
                    AND e.data ? 'nodeExecutionId'
                    AND NOT EXISTS (
                        SELECT 1 FROM SCHEMA.workflow_node_executions n
                         WHERE n.run_id = $2
                           AND n.node_execution_id = e.data ->> 'nodeExecutionId'
                    )`,
                [live.wfId, live.runId],
            ))[0].c;
            expect(orphanEvents).toBe(0);

            // (c) List event types with a null nodeExecutionId and assert they are strictly run-level only.
            const nullNodeExecEventTypes = (await h.q(
                `SELECT DISTINCT event_type
                   FROM SCHEMA.session_events
                  WHERE session_id = $1
                    AND (data ->> 'nodeExecutionId') IS NULL
                  ORDER BY event_type`,
                [live.wfId],
            )).map(r => r.event_type);
            const RUN_LEVEL_ONLY = new Set([
                "workflow.started",
                "workflow.tools_delegated",
                "workflow.vars_set",
                "workflow.stopped",
                "workflow.completed",
                "workflow.failed",
                "workflow.cancelled",
            ]);
            expect(nullNodeExecEventTypes.length).toBeGreaterThanOrEqual(1);
            for (const eventType of nullNodeExecEventTypes) {
                expect(RUN_LEVEL_ONLY.has(eventType), `unexpected non-run-level event without nodeExecutionId: ${eventType}`).toBe(true);
            }
        } finally {
            if (controllerId) {
                try { await h.client.raiseEvent(controllerId, "end", {}); } catch {}
            }
            await h.cleanup();
        }
    });

    it("F1 (D3): pre-0120 NULL admission_seq rows sort as oldest in unlimitedEligibleCteSql ahead of numbered rows", { timeout: TIMEOUT }, async () => {
        const h = await startHarness(getEnv());
        try {
            const live = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
            }
            const ids = await bulkInsertVisits(h.pool, h.cmsSchema, live.runId, live.wfId, visits);

            // Simulate 10 pre-0120 rows with admission_seq = NULL even with far-future entered_at timestamps.
            const pre0120Ids = ids.slice(0, 10);
            await h.q(
                `UPDATE SCHEMA.workflow_node_executions
                    SET admission_seq = NULL,
                        entered_at = '2099-01-01T00:00:00Z'::timestamptz + (ordinal * interval '1 second')
                  WHERE node_execution_id = ANY($1::text[])`,
                [pre0120Ids],
            );

            // Phase 1 candidate scan (ASC NULLS FIRST) must nominate the 10 pre-0120 NULL rows FIRST despite their 2099 entered_at.
            const candidates = await h.rawStore.listPrunableUnlimitedCandidates(live.runId, {
                retainedExecutions: WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS,
                inboxRetentionSeconds: WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS,
                limit: WORKFLOW_UNLIMITED_PRUNE_BATCH,
            });
            expect(candidates.length).toBe(20);
            expect(new Set(candidates.slice(0, 10).map(c => c.nodeExecutionId))).toEqual(new Set(pre0120Ids));

            // Phase 2 prune deletes the 10 pre-0120 NULL rows while preserving the newest 500 numbered rows.
            const pruned = await h.rawStore.pruneUnlimitedRunHistory(live.runId, {
                clearedNodeExecutionIds: pre0120Ids,
                retainedExecutions: WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS,
                inboxRetentionSeconds: WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS,
            });
            expect(pruned.pruned).toBe(true);
            expect(pruned.deleted.nodes).toBe(10);
            for (const id of pre0120Ids) {
                expect(await h.rawStore.readNodeExecution(id)).toBeNull();
            }
            expect(await h.rawStore.readNodeExecution(ids[ids.length - 1])).not.toBeNull();
        } finally {
            await h.cleanup();
        }
    });

    it("visits that a changed tool interrupted stay, so that maxVisits still leaves them out", { timeout: TIMEOUT }, async () => {
        const h = await startHarness(getEnv());
        try {
            const live = await h.createRunRecord({ yaml: UNLIMITED_WAIT_SCRIPT_SEND_YAML, mode: "live" });
            const visits = [];
            for (let round = 1; round <= 260; round += 1) {
                visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed" });
                visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", ...(round === 3
                    ? { outcome: "tool_changed", resultKind: "runtime_error", winner: "tool_changed" } : { outcome: "ok" }) });
            }
            const ids = await bulkInsertVisits(h.pool, h.cmsSchema, live.runId, live.wfId, visits);
            const interrupted = ids[5];
            const limits = { retainedExecutions: WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS, inboxRetentionSeconds: WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS };
            const candidates = await h.rawStore.listPrunableUnlimitedCandidates(live.runId, { ...limits, limit: WORKFLOW_UNLIMITED_PRUNE_BATCH });
            expect(candidates.map(c => c.nodeExecutionId)).toEqual(ids.slice(0, 20).filter(id => id !== interrupted));
            const pruned = await h.rawStore.pruneUnlimitedRunHistory(live.runId, { ...limits, clearedNodeExecutionIds: ids.slice(0, 20) });
            expect(pruned.deleted.nodes).toBe(19);
            expect(await h.rawStore.countToolInterruptions(live.runId, "root", "pass", 261)).toBe(1);
        } finally {
            await h.cleanup();
        }
    });
});
