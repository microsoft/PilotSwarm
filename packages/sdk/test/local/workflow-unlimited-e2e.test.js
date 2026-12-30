import "../helpers/prepared-stores.js";
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { buildPgPoolConfig } from "../../src/pg-pool-factory.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { canonicalJson, sha256Hex } from "../../src/workflow/json.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import {
    WORKFLOW_CONTROLLER_NAME,
    WORKFLOW_CONTROLLER_VERSION,
    registerWorkflow,
    sessionQueueTransport,
    workflowEffectInstanceId,
} from "../../src/workflow/runtime.ts";
import { controlWorkflowRun, sendTypedWorkflowInput } from "../../src/workflow/service.ts";
import {
    readWorkflowRerunPlan,
    saveSessionWorkflowDefinition,
    startSessionWorkflowDefinition,
} from "../../src/workflow/session-definitions.ts";
import { readWorkflowModel } from "../../src/workflow/tools.ts";
import { workflowReadStatus } from "../../src/workflow/read-pages.ts";
import { workflowCommandStatus } from "../../src/workflow/human-commands.ts";
import { createSweeperTools } from "../../src/sweeper-tools.ts";
import { assertNoLeaks, census } from "../helpers/workflow-leak-census.js";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = testTime.ms(240_000);
const OWNER = { provider: "test", subject: "unlimited-e2e-owner", displayName: "Unlimited E2E Owner" };
const ACTOR = { kind: "user", provider: "test", subject: "unlimited-e2e-owner", name: "Owner" };
const OWNER_STAND_IN = "unlimited-e2e-owner-standin";
const HELPER_TERMINAL = "unlimited-e2e-helper-terminal";
const QUALIFIED = "azure-foundry:ps-decision-e2e";
const PROVIDER_INSTANCE_ID = "00000000-0000-4000-8000-00000000e08b";
const PROVIDER_UPDATED_AT = "2026-12-19T00:00:00.000Z";
const SEEDED_VISITS = 9_950;
const LIVE_TICKS_TARGET = 130; // crosses 10,000 -> 10,080+ across >= 5 live continue-as-new executions
const TARGET_VISITS = 10_050;

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(label, check, timeoutMs = 60_000, pollMs = 100) {
    const deadline = Date.now() + testTime.ms(timeoutMs);
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await pause(pollMs);
    }
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

function collectPlanNodes(plan, acc = []) {
    if (!plan) return acc;
    acc.push({
        nodeType: plan["Node Type"],
        indexName: plan["Index Name"] ?? null,
        relationName: plan["Relation Name"] ?? null,
    });
    if (Array.isArray(plan.Plans)) {
        for (const child of plan.Plans) collectPlanNodes(child, acc);
    }
    return acc;
}

function expectIndexScan(explainRows, expectedIndexName, label) {
    const rootPlan = explainRows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    expect(rootPlan, `${label}: EXPLAIN JSON plan must be present`).toBeDefined();
    const nodes = collectPlanNodes(rootPlan);
    const indexNode = nodes.find(
        n => n.indexName === expectedIndexName
            && (n.nodeType === "Index Scan" || n.nodeType === "Index Only Scan" || n.nodeType === "Bitmap Index Scan"),
    );
    expect(indexNode, `${label}: expected Index Scan on ${expectedIndexName}, got ${JSON.stringify(nodes)}`).toBeDefined();
    const seqNode = nodes.find(n => n.nodeType === "Seq Scan");
    expect(seqNode, `${label}: unexpected Seq Scan in ${JSON.stringify(nodes)}`).toBeUndefined();
}

const UNLIMITED_E2E_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-e2e-loop, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
schemas:
  Ping:
    type: object
    additionalProperties: false
    required: [seq]
    properties:
      seq: { type: integer }
contracts:
  Ping@1: { schema: { $ref: "#/schemas/Ping" } }
initial: tick
states:
  tick:
    type: decision
    input: { lastNotify: "\${states.notify.output.rareVisit ?? 0}" }
    question:
      type: choice
      instructions: Decide whether this iteration continues the fast loop or takes the rare 1-in-1,000 notify and receive path.
      criteria:
        again: Continue the fast loop
        rare: Enter the rare 1-in-1,000 notify script state and consume periodic receive input
    timeoutSeconds: 30
    transition:
      next:
        again: tick
        rare: notify
        failure: done
  notify:
    type: script
    outcomes: [ok]
    source: |
      await setResult("ok", { rareVisit: context.step });
    transition:
      next:
        ok: wait_msg
        failure: done
  wait_msg:
    type: messaging
    mode: receive
    contract: Ping@1
    wait: { totalSeconds: 3600 }
    transition:
      next:
        received: tick
        elapsed: done
        failure: done
  done:
    type: terminal
    outcome: succeeded
`;

async function seedHistoryUpTo(pool, s, runId, workflowSessionId, ownerId, totalVisits) {
    const visits = [];
    let tickOrd = 0;
    let notifyOrd = 0;
    let recvOrd = 0;
    let step = 0;
    let lastRoute = null;
    const baseMs = Date.now() - (totalVisits + 100) * 1_000;
    const receiveDeadlineIso = new Date(Date.now() + 3_600_000).toISOString();

    while (step < totalVisits) {
        if (tickOrd > 0 && tickOrd % 1_000 === 0 && lastRoute === "rare" && step + 2 <= totalVisits) {
            notifyOrd += 1;
            step += 1;
            visits.push({
                nodeId: "notify",
                ordinal: notifyOrd,
                nodeType: "script",
                arrivalRoute: "rare",
                outcome: "ok",
                output: { rareVisit: notifyOrd },
                enteredAt: new Date(baseMs + step * 1_000).toISOString(),
                completedAt: new Date(baseMs + step * 1_000 + 200).toISOString(),
            });
            recvOrd += 1;
            step += 1;
            visits.push({
                nodeId: "wait_msg",
                ordinal: recvOrd,
                nodeType: "messaging",
                arrivalRoute: "ok",
                outcome: "received",
                output: { seq: recvOrd },
                receiveContract: "Ping@1",
                deadlineAt: recvOrd === 1 ? receiveDeadlineIso : null,
                enteredAt: new Date(baseMs + step * 1_000).toISOString(),
                completedAt: new Date(baseMs + step * 1_000 + 200).toISOString(),
                inboxSeq: recvOrd,
            });
            lastRoute = "received";
            continue;
        }
        tickOrd += 1;
        step += 1;
        const chooseRare = tickOrd % 1_000 === 0 && step + 2 <= totalVisits;
        const outcome = chooseRare ? "rare" : "again";
        visits.push({
            nodeId: "tick",
            ordinal: tickOrd,
            nodeType: "decision",
            arrivalRoute: lastRoute,
            outcome,
            output: { questionType: "choice", outcome, model: { qualified: QUALIFIED } },
            enteredAt: new Date(baseMs + step * 1_000).toISOString(),
            completedAt: new Date(baseMs + step * 1_000 + 200).toISOString(),
        });
        lastRoute = outcome;
    }

    const cols = [
        "node_execution_id", "run_id", "scope_id", "predecessor_id", "node_id", "ordinal", "node_type",
        "arrival_route", "input", "input_sha256", "state", "outcome", "result_kind", "output", "error", "winner",
        "effect_attempts", "entered_at", "completed_at", "kv_revision", "deadline_at",
        "receive_contract", "receive_from", "receive_correlation",
    ];
    const ids = [];
    let prevId = null;
    const inboxRows = [];
    const batchSize = 500;
    for (let start = 0; start < visits.length; start += batchSize) {
        const slice = visits.slice(start, start + batchSize);
        const values = [];
        const params = [];
        const evValues = [];
        const evParams = [];
        let p = 1;
        let ep = 1;
        for (const v of slice) {
            const id = nodeExecutionIdFor(runId, "root", v.nodeId, v.ordinal);
            ids.push(id);
            const inputText = canonicalJson({});
            const outputText = canonicalJson(v.output);
            const ph = [];
            for (let k = 0; k < cols.length; k += 1) ph.push(`$${p++}`);
            values.push(`(${ph.join(", ")})`);
            params.push(
                id, runId, "root", prevId, v.nodeId, v.ordinal, v.nodeType,
                v.arrivalRoute, inputText, sha256Hex(inputText), "completed",
                v.outcome, "business", outputText, null, "effect",
                1, v.enteredAt, v.completedAt, 1, v.deadlineAt ?? null,
                v.receiveContract ?? null, null, v.receiveContract ? "{}" : null,
            );
            evValues.push(`($${ep++}, $${ep++}, $${ep++}::jsonb)`);
            evParams.push(workflowSessionId, "workflow.state_completed", JSON.stringify({ runId, nodeExecutionId: id, stateId: v.nodeId }));
            if (v.inboxSeq) {
                inboxRows.push({ nodeExecutionId: id, seq: v.inboxSeq });
            }
            prevId = id;
        }
        await pool.query(`INSERT INTO ${s}.workflow_node_executions (${cols.join(", ")}) VALUES ${values.join(", ")}`, params);
        await pool.query(`INSERT INTO ${s}.session_events (session_id, event_type, data) VALUES ${evValues.join(", ")}`, evParams);
    }

    for (const row of inboxRows) {
        const acceptedMs = Date.now() - (10 - row.seq) * 60_000;
        const acceptedAt = new Date(acceptedMs).toISOString();
        const expiresAt = new Date(acceptedMs + 86_400_000).toISOString();
        const payloadText = canonicalJson({ seq: row.seq });
        await pool.query(
            `INSERT INTO ${s}.workflow_inbox
                (message_id, workflow_session_id, run_id, sender_session_id, operation_id, request_sha256, contract, correlation, payload,
                 accepted_at, expires_at, consumed_by, consumed_at, receipt)
             VALUES ($1, $2, $3, $4, $5, $6, 'Ping@1', '{}', $7, $8::timestamptz, $9::timestamptz, $10, $8::timestamptz, '{}')`,
            [`msg-${runId}-${row.seq}`, workflowSessionId, runId, ownerId, `seed-ping-${row.seq}`, sha256Hex(`seed-ping-${row.seq}`), payloadText, acceptedAt, expiresAt, row.nodeExecutionId],
        );
    }

    return { ids, tickOrd, notifyOrd, recvOrd, lastNodeId: prevId, lastRoute };
}

async function sweepOwnerTree({ store, catalog, duroxideClient, q, ownerId }) {
    const tools = createSweeperTools({ catalog, duroxideClient, factStore: null });
    const scan = tools.find(t => t.name === "scan_completed_sessions");
    const cleanup = tools.find(t => t.name === "cleanup_session");
    const prune = tools.find(t => t.name === "prune_orchestrations");

    for (let pass = 0; pass < 8; pass += 1) {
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
        const cleaned = await cleanup.handler({ sessionIds: targets, graceMinutes: 0, reason: "unlimited-e2e sweep" });
        expect(cleaned.ok).toBe(true);
    }

    const finalCensus = await until(`prune_orchestrations clears terminal instances for ${ownerId}`, async () => {
        const pruned = await prune.handler({ deleteTerminalOlderThanMinutes: -1, keepExecutions: 1 });
        expect(pruned.ok).toBe(true);
        const snap = await census({ store, catalog, duroxideClient, rootSessionIds: [ownerId], graceMs: 0 });
        const unpruned = Object.entries(snap.orchestrationStatuses).filter(([, status]) => status !== "NotFound");
        return unpruned.length === 0 ? snap : null;
    }, 60_000);
    assertNoLeaks(finalCensus, { allow: [] });
    return finalCensus;
}

describe("Task E08: Unlimited Workflow >10,050-visit E2E (seeded history plus live pruning loop), plain-planner EXPLAIN, re-run refusal, and Run again", () => {
    it("crosses 10,050 visits from seeded history with a live pruning loop, rare 1-in-1,000 script state, and periodic receive input; verifies live pruning delta, controller execution trimming, bounds, plain-planner EXPLAIN, 409 RERUN_HISTORY_PRUNED, Run again, and assertNoLeaks", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tag = randomUUID().slice(0, 8);
        const duroxideSchema = `duroxide_ue2e_${tag}`;
        const cmsSchema = `cms_ue2e_${tag}`;
        const s = `"${cmsSchema.replace(/"/g, '""')}"`;

        let provider = null;
        let catalog = null;
        let pool = null;
        let runtime = null;
        let runtimeStarted = false;

        try {
            provider = await PostgresProvider.connectWithSchema(env.store, duroxideSchema);
            const client = new Client(provider);
            catalog = await PgSessionCatalog.create(env.store, cmsSchema);
            await catalog.initialize();
            const store = catalog.workflowStore();
            pool = new pg.Pool(buildPgPoolConfig({ connectionString: env.store, max: 16 }));
            const q = async (sql, params = []) => (await pool.query(sql.replaceAll("SCHEMA", s), params)).rows;

            const host = {
                catalog,
                store,
                duroxideClient: client,
                scripts: true,
                checkAgentModel: async () => null,
                decisionCapability: async () => ({ available: true, defaultModel: QUALIFIED, models: [QUALIFIED], reason: null }),
                resolveDecisionProviderBindings: async models => Object.fromEntries(models.map(model => [model, {
                    providerInstanceId: PROVIDER_INSTANCE_ID,
                    providerName: model.slice(0, model.indexOf(":")),
                    providerTypeId: "foundry-wif",
                    modelQualified: model,
                }])),
            };

            const ownerId = randomUUID();
            let activePhase = "run1";
            let run1WfId = null;
            let run1RunId = null;
            let run1LiveTicks = 0;
            let run2TickCount = 0;
            let livePeriodicInputSent = false;
            let maxObservedLastNotify = 0;
            const claims = new Set();

            const decisionNodes = {
                providerStore: {
                    async checkDecision(_sessionId, model, providerInstanceId) {
                        return {
                            verdict: "clear",
                            providerName: "azure-foundry",
                            providerInstanceId: providerInstanceId ?? PROVIDER_INSTANCE_ID,
                            providerTypeId: "foundry-wif",
                            providerClass: "shared",
                            providerOwnerUserId: null,
                            providerUpdatedAt: PROVIDER_UPDATED_AT,
                            ownerUserId: 9001,
                            modelQualified: model,
                            exempt: true,
                            pause: null,
                            rules: [],
                        };
                    },
                    async claimInferenceOperation(claim) {
                        const key = `${claim.operationId}/${claim.attempt}`;
                        if (claims.has(key)) return false;
                        claims.add(key);
                        return true;
                    },
                    async settleInferenceOperation() {
                        return true;
                    },
                },
                providerFor: async () => ({
                    async decide(request) {
                        if (activePhase === "run1") {
                            run1LiveTicks += 1;
                            const lastNotify = Number(request.state?.lastNotify ?? 0);
                            if (lastNotify > maxObservedLastNotify) maxObservedLastNotify = lastNotify;
                            // Trigger the 10th rare 1-in-1,000 notify + periodic receive right at the 10,000-visit crossing.
                            if (run1LiveTicks === 50) {
                                await sendTypedWorkflowInput(host, {
                                    workflowSessionId: run1WfId,
                                    runId: run1RunId,
                                    senderSessionId: ownerId,
                                    contract: "Ping@1",
                                    payload: { seq: 10 },
                                    operationId: "e2e-ping-10",
                                    actor: ACTOR,
                                });
                                livePeriodicInputSent = true;
                                return {
                                    answer: { questionType: "choice", selection: "rare", probabilities: { again: 0.02, rare: 0.98 } },
                                    usage: { inputTokens: 16, outputTokens: 2 },
                                    telemetry: { httpStatusClass: "2xx" },
                                };
                            }
                            return {
                                answer: { questionType: "choice", selection: "again", probabilities: { again: 0.98, rare: 0.02 } },
                                usage: { inputTokens: 16, outputTokens: 2 },
                                telemetry: { httpStatusClass: "2xx" },
                            };
                        }
                        run2TickCount += 1;
                        return {
                            answer: { questionType: "choice", selection: "again", probabilities: { again: 0.98, rare: 0.02 } },
                            usage: { inputTokens: 16, outputTokens: 2 },
                            telemetry: { httpStatusClass: "2xx" },
                        };
                    },
                }),
            };

            runtime = new Runtime(provider, {
                orchestrationConcurrency: 16,
                workerConcurrency: 16,
                dispatcherPollIntervalMs: 5,
                workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] },
                logLevel: "error",
            });
            const baseQueue = { ...sessionQueueTransport(client), version: async () => "1.0.83" };
            registerWorkflow(runtime, {
                store,
                catalog,
                enabled: () => true,
                resolveToolBinding: async () => null,
                openToolExecutor: async () => ({ call: async () => { throw new Error("no tools"); }, close: async () => {} }),
                authorizeParentNotification: async () => true,
                notifyParent: async () => ({ delivered: true }),
                deleteSession: async id => { await catalog.softDeleteSession(id); },
                wakeBackstopMs: 250,
                testPollMs: 50,
                sessionQueue: baseQueue,
                respondToolAvailable: async () => true,
                spawnChildHost: () => host,
                decisionNodes,
            });
            runtime.registerOrchestration(OWNER_STAND_IN, function* (ctx) {
                yield ctx.waitForEvent("end");
                return null;
            });
            runtime.registerOrchestration(HELPER_TERMINAL, function* () {
                return { done: true };
            });

            await runtime.start();
            runtimeStarted = true;

            await catalog.createSession(ownerId, { owner: OWNER });
            await client.startOrchestration(`session-${ownerId}`, OWNER_STAND_IN, {});
            await until("owner stand-in running", async () => (await client.getStatus(`session-${ownerId}`)).status === "Running");

            // Save session workflow definition and admit run 1 undispatched so we can bring history to visit 9,950
            // and then run real controller 1.3.0 live across the 10,000 -> 10,065+ boundary.
            const saved = await saveSessionWorkflowDefinition(host, {
                ownerSessionId: ownerId,
                name: "unlimited-e2e-loop",
                yaml: UNLIMITED_E2E_YAML,
                expected: null,
                actor: ACTOR,
                operationId: "e2e-save-def",
            });
            const definitionId = saved.receipt.definitionId;

            const undispatchedHost = {
                ...host,
                duroxideClient: { ...client, startOrchestrationVersioned: async () => undefined },
            };
            const started1 = await startSessionWorkflowDefinition(undispatchedHost, {
                ownerSessionId: ownerId,
                definition: { definitionId },
                revision: 1,
                owner: OWNER,
                inputs: {},
                workspace: "none",
                operationId: "e2e-start-run1",
                actor: ACTOR,
            });
            run1WfId = started1.workflowId;
            run1RunId = started1.runId;
            await store.beginRun(run1RunId);

            // Seed 9,950 visits (including 9 rare 1-in-1,000 notify visits and 9 periodic Ping@1 receive inputs)
            // and prune the bulk older history down to 25 candidates right at the prune frontier.
            const seeded = await seedHistoryUpTo(pool, s, run1RunId, run1WfId, ownerId, SEEDED_VISITS);
            for (let pass = 0; pass < 20; pass += 1) {
                const cands = await store.listPrunableUnlimitedCandidates(run1RunId, {
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                    limit: 1_000,
                });
                if (cands.length <= 25) break;
                const batch = cands.slice(0, cands.length - 25);
                await store.pruneUnlimitedRunHistory(run1RunId, {
                    clearedNodeExecutionIds: batch.map(c => c.nodeExecutionId),
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                });
            }

            // Create real terminal wfx-* helpers for 5 prunable frontier candidates so live workflow.plan Phase 1 deletes them.
            const frontier = await store.listPrunableUnlimitedCandidates(run1RunId, {
                retainedExecutions: 500,
                inboxRetentionSeconds: 86_400,
                limit: 25,
            });
            expect(frontier.length).toBeGreaterThanOrEqual(5);
            const frontierHelpers = frontier.slice(0, 5).map(c => workflowEffectInstanceId(c.nodeExecutionId));
            for (const helperId of frontierHelpers) {
                await client.startOrchestration(helperId, HELPER_TERMINAL, {});
            }
            await until("frontier wfx-* helpers completed", async () => {
                for (const helperId of frontierHelpers) {
                    if ((await client.getStatus(helperId)).status !== "Completed") return false;
                }
                return true;
            }, 30_000);

            // Dispatch the REAL live controller 1.3.0 at step 9,950 and let it run live past 10,080 visits!
            const run1Before = await store.readRun(run1RunId);
            const prunedBeforeLive = run1Before.prunedExecutions;
            const notifyBeforeLive = await q(
                `SELECT ordinal FROM SCHEMA.workflow_node_executions WHERE run_id = $1 AND node_id = 'notify' ORDER BY ordinal`,
                [run1RunId],
            );
            expect(notifyBeforeLive.map(r => r.ordinal)).toEqual([9]);

            await client.startOrchestrationVersioned(
                run1Before.controllerInstanceId,
                WORKFLOW_CONTROLLER_NAME,
                {
                    v: 1,
                    workflowSessionId: run1WfId,
                    runId: run1RunId,
                    state: {
                        irSha256: run1Before.irSha256,
                        steps: SEEDED_VISITS,
                        ordinals: {
                            "root/tick": seeded.tickOrd,
                            "root/notify": seeded.notifyOrd,
                            "root/wait_msg": seeded.recvOrd,
                        },
                        catchAllEntered: false,
                        cursors: [{
                            scopeId: "root",
                            nodeId: "tick",
                            predecessorId: seeded.lastNodeId,
                            arrivalRoute: seeded.lastRoute,
                            pending: null,
                            deadlineMs: null,
                        }],
                    },
                },
                WORKFLOW_CONTROLLER_VERSION,
            );

            await until(`live controller crosses ${TARGET_VISITS} visits and prunes >= 100 visits live`, async () => {
                const run = await store.readRun(run1RunId);
                if (!run) return false;
                if (run.finishedAt) {
                    throw new Error(`run1 ended unexpectedly early: status=${run.status} error=${JSON.stringify(run.terminalError)}`);
                }
                return run1LiveTicks >= LIVE_TICKS_TARGET && (run.prunedExecutions - prunedBeforeLive) >= 100 ? run : false;
            }, 120_000, 150);

            // Gracefully stop run 1 and wait for terminal stopped state.
            await controlWorkflowRun(host, run1WfId, {
                operation: "stop",
                runId: run1RunId,
                reason: "e2e stop after >10,050 visits",
                graceSeconds: 15,
            }, { actor: ACTOR, operationId: "e2e-stop-run1" });

            const stoppedRun1 = await until("run1 reaches stopped", async () => {
                const r = await store.readRun(run1RunId);
                return r && r.finishedAt ? r : null;
            }, 60_000, 100);
            expect(stoppedRun1.status, JSON.stringify(stoppedRun1.terminalError)).toBe("stopped");

            // 1. Live pruning delta, bounded storage, visit count, rare-state cleanup, and periodic receive inbox verification.
            const survivingRows = await q(
                `SELECT node_execution_id, node_id, ordinal, predecessor_id
                   FROM SCHEMA.workflow_node_executions
                  WHERE run_id = $1
                  ORDER BY entered_at DESC, node_execution_id DESC`,
                [run1RunId],
            );
            const livePruned = stoppedRun1.prunedExecutions - prunedBeforeLive;
            const totalVisits = stoppedRun1.prunedExecutions + survivingRows.length;
            expect(livePruned).toBeGreaterThanOrEqual(100);
            expect(totalVisits).toBeGreaterThanOrEqual(TARGET_VISITS);
            expect(stoppedRun1.prunedExecutions).toBeGreaterThanOrEqual(9_000);
            expect(survivingRows.length).toBeLessThanOrEqual(600);

            // Rare 1-in-1,000 notify script state ran live as #10; #9 was reclaimed live (1 row left) and latest output survived.
            expect(livePeriodicInputSent).toBe(true);
            expect(maxObservedLastNotify).toBe(10);
            const rareRows = survivingRows.filter(r => r.node_id === "notify");
            expect(rareRows.length).toBe(1);
            expect(rareRows[0].ordinal).toBe(10);
            const latestOutputs = await store.latestStateOutputs(run1RunId, "root", ["notify"]);
            expect(latestOutputs.notify?.output).toEqual({ rareVisit: 10 });

            const inboxRows = await q(
                `SELECT count(*)::int AS total,
                        count(*) FILTER (WHERE consumed_by IS NOT NULL)::int AS consumed
                   FROM SCHEMA.workflow_inbox
                  WHERE run_id = $1`,
                [run1RunId],
            );
            expect(inboxRows[0].total).toBe(10);
            expect(inboxRows[0].consumed).toBe(10);

            // 2. Duroxide bounds: frontier wfx-* helpers deleted live, >= 5 live continue-as-new executions trimmed to <= 3, 0 live wfx-* helpers.
            for (const helperId of frontierHelpers) {
                expect((await client.getStatus(helperId)).status).toBe("NotFound");
            }
            const controllerExecs = await client.listExecutions(stoppedRun1.controllerInstanceId);
            expect(Math.max(...controllerExecs)).toBeGreaterThanOrEqual(5);
            expect(controllerExecs.length).toBeLessThanOrEqual(3);

            const runningInstances = await client.listInstancesByStatus("Running");
            const liveWfxHelpers = runningInstances.filter(id => id.startsWith("wfx-"));
            expect(liveWfxHelpers).toEqual([]);

            // 3. Read surface verification: prunedExecutions exposed, keyset paging clean, pruned execution returns 404.
            const view = await readWorkflowModel(host, run1WfId, { runId: run1RunId, limit: 100 }, "api");
            expect(view.run?.prunedExecutions).toBe(stoppedRun1.prunedExecutions);
            let seenPaged = view.run.nodeExecutions.length;
            let cursor = view.run.pages.executions.nextCursor;
            let guard = 0;
            while (cursor && guard < 20) {
                const nextPage = await readWorkflowModel(host, run1WfId, { runId: run1RunId, limit: 100, cursor }, "api");
                seenPaged += nextPage.items.length;
                cursor = nextPage.nextCursor;
                guard += 1;
            }
            expect(cursor).toBeNull();
            expect(seenPaged).toBe(survivingRows.length);

            const prunedFirstVisitId = nodeExecutionIdFor(run1RunId, "root", "tick", 1);
            let prunedReadErr = null;
            try {
                await readWorkflowModel(host, run1WfId, { runId: run1RunId, executionId: prunedFirstVisitId }, "api");
            } catch (err) {
                prunedReadErr = err;
            }
            expect(prunedReadErr?.code).toBe("EXECUTION_NOT_FOUND");
            expect(workflowReadStatus(prunedReadErr?.code)).toBe(404);

            // 4. Plain-planner EXPLAIN checks (NO enable_seqscan tricks!) on realistic row counts:
            // workflow_node_executions uses the live run's surviving rows (~515 rows); workflow_test_interceptions
            // is empty in a live run, so 2,000 rows tied to those executions are inserted and rolled back inside
            // this transaction to give the plain planner realistic table statistics.
            await pool.query(`ANALYZE ${s}.workflow_node_executions`);
            const samplePredIds = survivingRows
                .map(r => r.predecessor_id)
                .filter(id => typeof id === "string" && id.length > 0)
                .slice(0, 5);
            expect(samplePredIds.length).toBeGreaterThanOrEqual(1);

            const explainClient = await pool.connect();
            try {
                await explainClient.query("BEGIN");

                const riPredPlan = await explainClient.query(
                    `EXPLAIN (FORMAT JSON) SELECT 1 FROM ${s}.workflow_node_executions WHERE predecessor_id = $1 FOR KEY SHARE`,
                    [samplePredIds[0]],
                );
                expectIndexScan(riPredPlan.rows, "workflow_node_executions_by_predecessor", "Plain-planner RI check on workflow_node_executions(predecessor_id)");

                const unlinkPredPlan = await explainClient.query(
                    `EXPLAIN (FORMAT JSON)
                     UPDATE ${s}.workflow_node_executions
                        SET unlinked_predecessor_id = COALESCE(unlinked_predecessor_id, predecessor_id),
                            predecessor_id = NULL
                      WHERE predecessor_id = ANY($1::text[])
                        AND NOT (node_execution_id = ANY($1::text[]))`,
                    [samplePredIds],
                );
                expectIndexScan(unlinkPredPlan.rows, "workflow_node_executions_by_predecessor", "Plain-planner unlink UPDATE on workflow_node_executions(predecessor_id)");

                // Seed realistic workflow_test_interceptions rows tied to surviving run1 executions inside this rolled-back TX, ANALYZE, and check plain planner.
                const seedNodeIds = survivingRows.map(r => r.node_execution_id);
                const totalInterceptions = 2_000;
                const intValues = [];
                const intParams = [];
                let p = 1;
                for (let i = 0; i < totalInterceptions; i += 1) {
                    const targetNode = seedNodeIds[i % seedNodeIds.length];
                    intValues.push(`($${p++}, $${p++}, $${p++}, 'tool.call', 'echo', '{}', 'ah', 'awaiting_parent', now(), now())`);
                    intParams.push(`int-e2e-${i}`, run1RunId, targetNode);
                }
                await explainClient.query(
                    `INSERT INTO ${s}.workflow_test_interceptions
                        (interception_id, run_id, node_execution_id, operation, tool, arguments, arguments_sha256, state, virtual_at, created_at)
                     VALUES ${intValues.join(", ")}`,
                    intParams,
                );
                await explainClient.query(`ANALYZE ${s}.workflow_test_interceptions`);

                const riIntPlan = await explainClient.query(
                    `EXPLAIN (FORMAT JSON) SELECT 1 FROM ${s}.workflow_test_interceptions WHERE node_execution_id = $1 FOR KEY SHARE`,
                    [seedNodeIds[0]],
                );
                expectIndexScan(riIntPlan.rows, "workflow_test_interceptions_by_node", "Plain-planner RI check on workflow_test_interceptions(node_execution_id)");

                const delIntPlan = await explainClient.query(
                    `EXPLAIN (FORMAT JSON) DELETE FROM ${s}.workflow_test_interceptions WHERE node_execution_id = ANY($1::text[])`,
                    [seedNodeIds.slice(0, 5)],
                );
                expectIndexScan(delIntPlan.rows, "workflow_test_interceptions_by_node", "Plain-planner DELETE on workflow_test_interceptions(node_execution_id)");

                await explainClient.query("ROLLBACK");
            } finally {
                explainClient.release();
            }

            // 5. Step re-run refused with 409 RERUN_HISTORY_PRUNED on both plan read and start.
            const survivingExecId = survivingRows[0].node_execution_id;
            let planErr = null;
            try {
                await readWorkflowRerunPlan(host, run1WfId, { executionId: survivingExecId, mode: "run_again" }, { actor: ACTOR });
            } catch (err) {
                planErr = err;
            }
            expect(planErr?.code).toBe("RERUN_HISTORY_PRUNED");
            expect(workflowReadStatus(planErr?.code)).toBe(409);

            let rerunStartErr = null;
            try {
                await startSessionWorkflowDefinition(host, {
                    ownerSessionId: ownerId,
                    definition: { definitionId },
                    revision: 1,
                    owner: OWNER,
                    inputs: {},
                    operationId: "e2e-rerun-from-pruned",
                    actor: ACTOR,
                    rerunFrom: { workflowId: run1WfId, executionId: survivingExecId, mode: "run_again" },
                });
            } catch (err) {
                rerunStartErr = err;
            }
            expect(rerunStartErr?.code).toBe("RERUN_HISTORY_PRUNED");
            expect(workflowCommandStatus(rerunStartErr?.code)).toBe(409);

            // 6. Run again (fresh start from step 1, no rerunFrom) succeeds.
            activePhase = "run2";
            const started2 = await startSessionWorkflowDefinition(host, {
                ownerSessionId: ownerId,
                definition: { definitionId },
                revision: 1,
                owner: OWNER,
                inputs: {},
                workspace: "none",
                operationId: "e2e-run-again",
                actor: ACTOR,
                runAgainOf: run1WfId,
            });
            expect(started2.workflowId).toBeTruthy();
            expect(started2.workflowId).not.toBe(run1WfId);
            expect(started2.runId).toBeTruthy();

            await until("Run again executes fresh visits", async () => run2TickCount >= 3, 30_000, 100);
            await controlWorkflowRun(host, started2.workflowId, {
                operation: "stop",
                runId: started2.runId,
                reason: "e2e stop run2",
                graceSeconds: 10,
            }, { actor: ACTOR, operationId: "e2e-stop-run2" });

            const stoppedRun2 = await until("run2 reaches stopped", async () => {
                const r = await store.readRun(started2.runId);
                return r && r.finishedAt ? r : null;
            }, 30_000, 100);
            expect(stoppedRun2.status, JSON.stringify(stoppedRun2.terminalError)).toBe("stopped");
            expect(stoppedRun2.prunedExecutions).toBe(0);

            // 7. End owner and sweep entire session tree: assertNoLeaks must pass with 0 leaks across all 8 categories.
            await client.raiseEvent(`session-${ownerId}`, "end", {});
            await until("owner stand-in completed", async () => (await client.getStatus(`session-${ownerId}`)).status === "Completed", 30_000);
            await catalog.updateSession(ownerId, { state: "completed" });

            await sweepOwnerTree({
                store,
                catalog,
                duroxideClient: client,
                q,
                ownerId,
            });
        } finally {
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
        }
    });
});
