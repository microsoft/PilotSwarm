import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import "../helpers/prepared-stores.js";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson, sha256Hex } from "../../src/workflow/json.ts";
import { workflowAgentChildSessionId, workflowAgentSessionId } from "../../src/workflow/agent-ids.ts";
import { branchScopeId } from "../../src/workflow/controller/runtime.ts";
import {
    WORKFLOW_INBOX_LIMITS,
    composeClearedNodeExecutionIds,
    helperInstanceIdsForPrunableCandidate,
    nodeExecutionIdFor,
} from "../../src/workflow/store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const ACTOR = { kind: "user", provider: "entra", subject: "owner-sub-e03", name: "Owner" };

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

const UNLIMITED_LOOP_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-store-loop, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
initial: sleep
states:
  sleep:
    type: wait
    seconds: 10
    transition: { next: { elapsed: pass } }
  pass:
    type: script
    source: 'await setResult("ok", {});'
    transition: { next: { ok: sleep, stop: done } }
  done:
    type: terminal
    outcome: succeeded
`;

const UNLIMITED_RECEIVE_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: unlimited-store-receive, version: "1.0.0" }
limits: { maxNodeExecutions: unlimited }
contracts:
  Ping@1:
    schema: { type: object }
initial: wait_msg
states:
  wait_msg:
    type: messaging
    mode: receive
    contract: Ping@1
    wait: { totalSeconds: 3600 }
    transition: { next: { received: tick, elapsed: done } }
  tick:
    type: script
    source: 'await setResult("ok", {});'
    transition: { next: { ok: wait_msg, stop: done } }
  done:
    type: terminal
    outcome: succeeded
`;

async function createLiveUnlimitedRun(client, opts = {}) {
    const store = client._catalog.workflowStore();
    const ownerId = opts.ownerId ?? randomUUID();
    const wfId = randomUUID();
    const runId = randomUUID();
    const yaml = opts.yaml ?? UNLIMITED_LOOP_YAML;
    const compiled = compileWorkflow(yaml);
    if (!compiled.valid) throw new Error(JSON.stringify(compiled.diagnostics));
    if (!opts.ownerId) {
        await client._catalog.createSession(ownerId);
    }
    await client._catalog.createWorkflowSession(wfId, {
        parentSessionId: ownerId,
        title: opts.title ?? "unlimited-wf",
        creationConfig: { workflow: { name: compiled.name, version: compiled.version } },
    });
    await store.createDefinition({
        workflowSessionId: wfId,
        parentSessionId: ownerId,
        notifyParent: true,
        yaml,
        compiled,
        actor: ACTOR,
        operationId: `create-${wfId}`,
        requestSha256: sha256Hex(`create-${wfId}`),
        publish: true,
        start: {
            runId,
            mode: "live",
            inputsText: canonicalJson({}),
            kvText: canonicalJson(opts.kv ?? {}),
            controllerInstanceId: `session-${wfId}`,
            controllerVersion: "1.3.0",
            testAgentMode: null,
        },
        title: opts.title ?? "unlimited-wf",
    });
    await store.beginRun(runId);
    return { ownerId, wfId, runId, compiled };
}

/** Bulk-insert completed serial node executions into workflow_node_executions. */
async function bulkInsertVisits(pool, schema, runId, visits, opts = {}) {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const baseMs = opts.baseMs ?? Date.now() - Math.max(visits.length * 1000, 60_000);
    const batchSize = 500;
    let prevId = opts.initialPredecessorId ?? null;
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
        let p = 1;
        for (let j = 0; j < slice.length; j += 1) {
            const idx = start + j;
            const v = slice[j];
            const scopeId = v.scopeId ?? "root";
            const id = v.nodeExecutionId ?? nodeExecutionIdFor(runId, scopeId, v.nodeId, v.ordinal);
            const pred = v.predecessorId !== undefined ? v.predecessorId : prevId;
            const inputText = canonicalJson(v.input ?? {});
            const state = v.state ?? "completed";
            const resultKind = state === "completed" ? (v.resultKind ?? "business") : null;
            const outputText = resultKind === "business" ? canonicalJson(v.output ?? { idx }) : null;
            const errorText = resultKind === "runtime_error" ? canonicalJson(v.error ?? { code: "err", message: "boom" }) : null;
            const enteredAt = v.enteredAt ?? new Date(baseMs + idx * 1000).toISOString();
            const completedAt = state === "completed" ? (v.completedAt ?? new Date(baseMs + idx * 1000 + 500).toISOString()) : null;
            const placeholders = [];
            for (let k = 0; k < cols.length; k += 1) {
                placeholders.push(`$${p++}`);
            }
            values.push(`(${placeholders.join(", ")})`);
            params.push(
                id, runId, scopeId, pred, v.nodeId, v.ordinal, v.nodeType,
                v.arrivalRoute ?? null, inputText, sha256Hex(inputText), state,
                state === "completed" ? (v.outcome ?? "ok") : null, resultKind, outputText, errorText,
                state === "completed" ? (v.winner ?? "effect") : null,
                v.effectAttempts ?? 1, enteredAt, completedAt, v.kvRevision ?? 1, v.deadlineAt ?? null,
                v.receiveContract ?? null, v.receiveFrom ?? null, v.receiveCorrelation ?? null,
            );
            prevId = id;
        }
        await pool.query(
            `INSERT INTO ${s}.workflow_node_executions (${cols.join(", ")}) VALUES ${values.join(", ")}`,
            params,
        );
    }
    return prevId;
}

describe("Task E03: WorkflowStore unlimited retention, 24h inbox horizon, ordinal-floor fence, and freezeRerunSource", () => {
    it("N1: wait+script loop past 1,000 visits keeps <= 500 rows plus pinned rows, deletes wait rows without helpers, and enforces Guard H1", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                const { runId } = await createLiveUnlimitedRun(client);
                const visits = [];
                for (let round = 1; round <= 525; round += 1) {
                    visits.push({ nodeId: "sleep", ordinal: round, nodeType: "wait", outcome: "elapsed", output: { round } });
                    visits.push({ nodeId: "pass", ordinal: round, nodeType: "script", arrivalRoute: "elapsed", outcome: "ok", output: { round } });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, runId, visits);

                // First batch: verify candidate classification & N1 clearedIds composition when one script helper is still running.
                const batch1 = await store.listPrunableUnlimitedCandidates(runId, {
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                    limit: 200,
                });
                expect(batch1.length).toBe(200);
                const waitCandidates = batch1.filter(c => c.nodeType === "wait");
                const scriptCandidates = batch1.filter(c => c.nodeType === "script");
                expect(waitCandidates.length).toBe(100);
                expect(scriptCandidates.length).toBe(100);
                for (const w of waitCandidates) {
                    expect(helperInstanceIdsForPrunableCandidate(w)).toEqual([]);
                }
                for (const sc of scriptCandidates) {
                    expect(helperInstanceIdsForPrunableCandidate(sc)).toEqual([`wfx-${sc.nodeExecutionId}`]);
                }

                // Hold back script #1 (simulate Running helper); confirm all other script wfx-* helpers as NotFound.
                const heldScript = scriptCandidates[0];
                const confirmedNotFound = new Set(
                    scriptCandidates.slice(1).map(c => `wfx-${c.nodeExecutionId}`),
                );
                const cleared1 = composeClearedNodeExecutionIds(batch1, confirmedNotFound);
                expect(cleared1).not.toContain(heldScript.nodeExecutionId);
                expect(cleared1.length).toBe(199);

                // Also inject a protected row ID into clearedIds to prove H1 intersects Eligible with clearedIds.
                const newestId = nodeExecutionIdFor(runId, "root", "pass", 525);
                const res1 = await store.pruneUnlimitedRunHistory(runId, {
                    clearedNodeExecutionIds: [...cleared1, newestId],
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                });
                expect(res1.pruned).toBe(true);
                expect(res1.deleted.nodes).toBe(199);
                expect(await store.readNodeExecution(heldScript.nodeExecutionId)).not.toBeNull();
                expect(await store.readNodeExecution(newestId)).not.toBeNull();

                // Drain remaining candidates with all script helpers confirmed NotFound; wait rows never pass through confirmedNotFound.
                for (let iter = 0; iter < 10; iter += 1) {
                    const cands = await store.listPrunableUnlimitedCandidates(runId, {
                        retainedExecutions: 500,
                        inboxRetentionSeconds: 86_400,
                        limit: 200,
                    });
                    if (cands.length === 0) break;
                    const scriptHelpers = new Set(
                        cands.filter(c => c.nodeType === "script").map(c => `wfx-${c.nodeExecutionId}`),
                    );
                    const cleared = composeClearedNodeExecutionIds(cands, scriptHelpers);
                    const pr = await store.pruneUnlimitedRunHistory(runId, {
                        clearedNodeExecutionIds: cleared,
                        retainedExecutions: 500,
                        inboxRetentionSeconds: 86_400,
                    });
                    expect(pr.pruned).toBe(true);
                }

                const { rows: remaining } = await pool.query(
                    `SELECT count(*)::int AS total,
                            count(*) FILTER (WHERE node_type = 'wait')::int AS waits
                       FROM ${s}.workflow_node_executions WHERE run_id = $1`,
                    [runId],
                );
                expect(remaining[0].total).toBeLessThanOrEqual(500);
                expect(remaining[0].total).toBe(500);
                expect(remaining[0].waits).toBe(250);

                const updatedRun = await store.readRun(runId);
                expect(updatedRun.prunedExecutions).toBe(550);
                expect(updatedRun.prunedOrdinalFloors["root/sleep"]).toBe(275);
                expect(updatedRun.prunedOrdinalFloors["root/pass"]).toBe(275);

                // retainedExecutions < 2 is rejected
                await expect(
                    store.listPrunableUnlimitedCandidates(runId, { retainedExecutions: 1, inboxRetentionSeconds: 86_400, limit: 10 }),
                ).rejects.toMatchObject({ code: "WORKFLOW_STORE_CORRUPT" });
                await expect(
                    store.pruneUnlimitedRunHistory(runId, { clearedNodeExecutionIds: [], retainedExecutions: 1, inboxRetentionSeconds: 86_400 }),
                ).rejects.toMatchObject({ code: "WORKFLOW_STORE_CORRUPT" });
            } finally {
                await pool.end();
            }
        });
    });

    it("rare-state visit (1 per 1,000 steps) leaves <= 1 row after 10,000 steps; preserves latestStateOutputs and wait.totalSeconds receive anchor", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                // Part A: 10,000 steps with rare state visited 1 per 1,000 steps (ordinals 1..10)
                const { runId: rareRunId } = await createLiveUnlimitedRun(client, { title: "rare-wf" });
                const visits = [];
                let rareOrd = 0;
                let tickOrd = 0;
                for (let step = 1; step <= 10_000; step += 1) {
                    if (step % 1_000 === 1) {
                        rareOrd += 1;
                        visits.push({ nodeId: "rare", ordinal: rareOrd, nodeType: "script", outcome: "ok", output: { rareVisit: rareOrd } });
                    } else {
                        tickOrd += 1;
                        visits.push({ nodeId: "pass", ordinal: tickOrd, nodeType: "script", outcome: "ok", output: { tick: tickOrd } });
                    }
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, rareRunId, visits);

                // Prune in batches of 1,000 until converged
                for (let i = 0; i < 20; i += 1) {
                    const cands = await store.listPrunableUnlimitedCandidates(rareRunId, {
                        retainedExecutions: 500,
                        inboxRetentionSeconds: 86_400,
                        limit: 1_000,
                    });
                    if (cands.length === 0) break;
                    const pr = await store.pruneUnlimitedRunHistory(rareRunId, {
                        clearedNodeExecutionIds: cands.map(c => c.nodeExecutionId),
                        retainedExecutions: 500,
                        inboxRetentionSeconds: 86_400,
                    });
                    expect(pr.pruned).toBe(true);
                }

                const { rows: rareRows } = await pool.query(
                    `SELECT ordinal, output FROM ${s}.workflow_node_executions WHERE run_id = $1 AND node_id = 'rare'`,
                    [rareRunId],
                );
                expect(rareRows.length).toBeLessThanOrEqual(1);
                expect(rareRows.length).toBe(1);
                expect(rareRows[0].ordinal).toBe(10);

                const outputs = await store.latestStateOutputs(rareRunId, "root", ["rare"]);
                expect(outputs.rare.output).toEqual({ rareVisit: 10 });

                // Part B: wait.totalSeconds receive anchor survival + ReceiptBeforeFloor
                const { runId: recvRunId } = await createLiveUnlimitedRun(client, { yaml: UNLIMITED_RECEIVE_YAML, title: "recv-wf" });
                const anchorDeadline = new Date(Date.now() + 3_600_000);
                const recvVisits = [
                    {
                        nodeId: "wait_msg", ordinal: 1, nodeType: "messaging", outcome: "received",
                        output: { m: 1 }, deadlineAt: anchorDeadline.toISOString(),
                        receiveContract: "Ping@1", receiveCorrelation: "{}",
                    },
                    {
                        nodeId: "wait_msg", ordinal: 2, nodeType: "messaging", outcome: "received",
                        output: { m: 2 }, deadlineAt: null,
                        receiveContract: "Ping@1", receiveCorrelation: "{}",
                    },
                ];
                for (let i = 1; i <= 520; i += 1) {
                    recvVisits.push({ nodeId: "tick", ordinal: i, nodeType: "script", outcome: "ok", output: { i } });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, recvRunId, recvVisits);

                const cands = await store.listPrunableUnlimitedCandidates(recvRunId, {
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                    limit: 200,
                });
                // wait_msg#1 is pinned as receive anchor; wait_msg#2 is pinned as latest output of wait_msg!
                // Add wait_msg#3 inside the newest 500 so wait_msg#2 is no longer latest output and gets pruned.
                const recv1Id = nodeExecutionIdFor(recvRunId, "root", "wait_msg", 1);
                const recv2Id = nodeExecutionIdFor(recvRunId, "root", "wait_msg", 2);
                expect(cands.map(c => c.nodeExecutionId)).not.toContain(recv1Id);
                expect(cands.map(c => c.nodeExecutionId)).not.toContain(recv2Id);

                await bulkInsertVisits(pool, getEnv().cmsSchema, recvRunId, [
                    {
                        nodeId: "wait_msg", ordinal: 3, nodeType: "messaging", outcome: "received",
                        output: { m: 3 }, deadlineAt: null,
                        receiveContract: "Ping@1", receiveCorrelation: "{}",
                        enteredAt: new Date(Date.now() + 60_000).toISOString(),
                    },
                ], { initialPredecessorId: nodeExecutionIdFor(recvRunId, "root", "tick", 520) });

                const cands2 = await store.listPrunableUnlimitedCandidates(recvRunId, {
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                    limit: 200,
                });
                expect(cands2.map(c => c.nodeExecutionId)).not.toContain(recv1Id);
                expect(cands2.map(c => c.nodeExecutionId)).toContain(recv2Id);
                // Receive visit #2 is helper-free (N1)
                const recv2Cand = cands2.find(c => c.nodeExecutionId === recv2Id);
                expect(recv2Cand.isReceive).toBe(true);
                expect(helperInstanceIdsForPrunableCandidate(recv2Cand)).toEqual([]);

                const cleared = composeClearedNodeExecutionIds(
                    cands2,
                    new Set(cands2.filter(c => c.nodeType === "script").map(c => `wfx-${c.nodeExecutionId}`)),
                );
                expect(cleared).toContain(recv2Id);

                const pr = await store.pruneUnlimitedRunHistory(recvRunId, {
                    clearedNodeExecutionIds: cleared,
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                });
                expect(pr.pruned).toBe(true);
                expect(await store.readNodeExecution(recv1Id)).not.toBeNull();
                expect(await store.readNodeExecution(recv2Id)).toBeNull();
                const storedAnchor = await store.readReceiveTotalDeadline(recvRunId, "root", "wait_msg");
                expect(storedAnchor).not.toBeNull();
                expect(Math.abs(storedAnchor.getTime() - anchorDeadline.getTime())).toBeLessThan(1000);

                // Floor for wait_msg is now 2, while visit 1 is STILL retained: ReceiptBeforeFloor must return retained row!
                const recvRun = await store.readRun(recvRunId);
                expect(recvRun.prunedOrdinalFloors["root/wait_msg"]).toBe(2);
                const checkVisit1 = await store.checkStalePrunedAdmission(recvRunId, "root", "wait_msg", 1, recv1Id);
                expect(checkVisit1.stalePruned).toBe(false);
                expect(checkVisit1.node?.nodeExecutionId).toBe(recv1Id);
                const redeliverVisit1 = await store.enterNode({
                    runId: recvRunId, nodeExecutionId: recv1Id, scopeId: "root", nodeId: "wait_msg", ordinal: 1,
                    nodeType: "messaging", predecessorId: null, arrivalRoute: null, inputText: canonicalJson({}),
                    kvRevision: 1, waitSeconds: null, immediate: null,
                });
                expect(redeliverVisit1).toMatchObject({ admitted: true, inserted: false, node: { nodeExecutionId: recv1Id } });
            } finally {
                await pool.end();
            }
        });
    });

    it("preserves 24h inbox dedupe receipt replay and 600s rate window while pruning >24h inbox rows and their consumed_by visits", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                const { ownerId, wfId, runId } = await createLiveUnlimitedRun(client, { yaml: UNLIMITED_RECEIVE_YAML, title: "inbox-24h" });
                // Seed two old receive visits (ordinals 1 and 2) plus 510 newer ticks and a newer receive visit (ordinal 3) so neither 1 nor 2 is latest output.
                const visits = [
                    { nodeId: "wait_msg", ordinal: 1, nodeType: "messaging", outcome: "received", receiveContract: "Ping@1", receiveCorrelation: "{}" },
                    { nodeId: "wait_msg", ordinal: 2, nodeType: "messaging", outcome: "received", receiveContract: "Ping@1", receiveCorrelation: "{}" },
                ];
                for (let i = 1; i <= 510; i += 1) {
                    visits.push({ nodeId: "tick", ordinal: i, nodeType: "script", outcome: "ok", output: { i } });
                }
                visits.push({ nodeId: "wait_msg", ordinal: 3, nodeType: "messaging", outcome: "received", receiveContract: "Ping@1", receiveCorrelation: "{}" });
                await bulkInsertVisits(pool, getEnv().cmsSchema, runId, visits);

                const oldRecvId = nodeExecutionIdFor(runId, "root", "wait_msg", 1);
                const recentRecvId = nodeExecutionIdFor(runId, "root", "wait_msg", 2);

                // Accept two real inputs via store.acceptInput
                const oldReqSha = sha256Hex("old-msg");
                const recentReqSha = sha256Hex("recent-msg");
                const oldAccepted = await store.acceptInput({
                    workflowSessionId: wfId, runId, messageId: `msg-old-${randomUUID()}`, senderSessionId: ownerId,
                    operationId: "op-old-24h", requestSha256: oldReqSha, contract: "Ping@1",
                    correlationText: "{}", payloadText: canonicalJson({ k: "old" }), ttlSeconds: 86_400,
                    limits: WORKFLOW_INBOX_LIMITS,
                });
                const recentAccepted = await store.acceptInput({
                    workflowSessionId: wfId, runId, messageId: `msg-recent-${randomUUID()}`, senderSessionId: ownerId,
                    operationId: "op-recent-24h", requestSha256: recentReqSha, contract: "Ping@1",
                    correlationText: "{}", payloadText: canonicalJson({ k: "recent" }), ttlSeconds: 86_400,
                    limits: WORKFLOW_INBOX_LIMITS,
                });

                // Mark both consumed by oldRecvId and recentRecvId, and backdate the first one past 24h (86,401s ago)
                await pool.query(
                    `UPDATE ${s}.workflow_inbox
                        SET consumed_by = $2, consumed_at = now() - interval '86401 seconds',
                            accepted_at = now() - interval '86401 seconds',
                            expires_at = now() - interval '1 second'
                      WHERE message_id = $1`,
                    [oldAccepted.receipt.messageId, oldRecvId],
                );
                await pool.query(
                    `UPDATE ${s}.workflow_inbox
                        SET consumed_by = $2, consumed_at = now()
                      WHERE message_id = $1`,
                    [recentAccepted.receipt.messageId, recentRecvId],
                );

                const cands = await store.listPrunableUnlimitedCandidates(runId, {
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400, limit: 200,
                });
                const candIds = cands.map(c => c.nodeExecutionId);
                expect(candIds).toContain(oldRecvId);
                expect(candIds).not.toContain(recentRecvId);

                const pr = await store.pruneUnlimitedRunHistory(runId, {
                    clearedNodeExecutionIds: candIds,
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                });
                expect(pr.pruned).toBe(true);
                expect(pr.deleted.inbox).toBe(1);
                expect(await store.readNodeExecution(oldRecvId)).toBeNull();
                expect(await store.readNodeExecution(recentRecvId)).not.toBeNull();

                // Replay of < 24h input returns original receipt (replayed: true)
                const replayed = await store.acceptInput({
                    workflowSessionId: wfId, runId, messageId: `msg-replay-${randomUUID()}`, senderSessionId: ownerId,
                    operationId: "op-recent-24h", requestSha256: recentReqSha, contract: "Ping@1",
                    correlationText: "{}", payloadText: canonicalJson({ k: "recent" }), ttlSeconds: 86_400,
                    limits: WORKFLOW_INBOX_LIMITS,
                });
                expect(replayed.replayed).toBe(true);
                expect(replayed.receipt.messageId).toBe(recentAccepted.receipt.messageId);

                // 600s rate window still sees the retained recent input
                await expect(store.acceptInput({
                    workflowSessionId: wfId, runId, messageId: `msg-rate-${randomUUID()}`, senderSessionId: ownerId,
                    operationId: "op-rate-check", requestSha256: sha256Hex("rate-check"), contract: "Ping@1",
                    correlationText: "{}", payloadText: canonicalJson({ k: "rate" }), ttlSeconds: 86_400,
                    limits: { ...WORKFLOW_INBOX_LIMITS, windowSeconds: 600, maxPerSenderPerWindow: 1 },
                })).rejects.toMatchObject({ code: "INBOX_RATE_LIMITED" });
            } finally {
                await pool.end();
            }
        });
    });

    it("a received message stays while its sender does not know that it arrived, and goes with its event after that, also when no visit goes", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            const limits = { retainedExecutions: 500, inboxRetentionSeconds: 86_400 };
            try {
                const { ownerId, wfId, runId } = await createLiveUnlimitedRun(client, { yaml: UNLIMITED_RECEIVE_YAML, title: "receiver" });
                const sender = await createLiveUnlimitedRun(client, { ownerId, title: "sender" });
                const receive = (ordinal) => ({ nodeId: "wait_msg", ordinal, nodeType: "messaging", outcome: "received", receiveContract: "Ping@1", receiveCorrelation: "{}" });
                await bulkInsertVisits(pool, getEnv().cmsSchema, runId, [receive(1), receive(2),
                    ...Array.from({ length: 510 }, (_, i) => ({ nodeId: "tick", ordinal: i + 1, nodeType: "script", outcome: "ok", output: { i } })), receive(3)]);
                const visit = nodeExecutionIdFor(runId, "root", "wait_msg", 2);
                await bulkInsertVisits(pool, getEnv().cmsSchema, sender.runId, [{ nodeId: "send", ordinal: 1, nodeType: "messaging", state: "pending" }]);

                const exchangeId = `x-${randomUUID()}`;
                const payloadText = canonicalJson({ k: "build" });
                await pool.query(`INSERT INTO ${s}.workflow_outbox (exchange_id, node_execution_id, workflow_session_id, run_id, mode, recipient_session_id,
                        contract, payload, payload_sha256, created_at, recipient_kind)
                    VALUES ($1, $2, $3, $4, 'send', $5, 'Ping@1', $6, $7, now() - interval '25 hours', 'workflow')`,
                    [exchangeId, nodeExecutionIdFor(sender.runId, "root", "send", 1), sender.wfId, sender.runId, wfId, payloadText, sha256Hex(payloadText)]);
                const accept = async (operationId, from) => {
                    const { receipt } = await store.acceptInput({ workflowSessionId: wfId, runId, messageId: `msg-${randomUUID()}`, senderSessionId: ownerId, operationId,
                        requestSha256: sha256Hex(operationId), contract: "Ping@1", correlationText: "{}", payloadText, ttlSeconds: 60, limits: WORKFLOW_INBOX_LIMITS });
                    await pool.query(`UPDATE ${s}.workflow_inbox SET sender_session_id = $2, accepted_at = now() - interval '25 hours', expires_at = now() - interval '24 hours'
                        WHERE message_id = $1`, [receipt.messageId, from]);
                    return receipt.messageId;
                };
                const sent = await accept(exchangeId, sender.wfId);
                await pool.query(`UPDATE ${s}.workflow_inbox SET consumed_by = $2, consumed_at = now() WHERE message_id = $1`, [sent, visit]);
                const plain = await accept("nobody-waits-for-it", ownerId);
                const kept = async () => (await pool.query(`SELECT message_id FROM ${s}.workflow_inbox WHERE run_id = $1`, [runId])).rows.map((row) => row.message_id);
                const told = async () => (await pool.query(`SELECT data ->> 'messageId' AS id FROM ${s}.session_events WHERE session_id = $1 AND event_type = 'workflow.input_accepted'`,
                    [wfId])).rows.map((row) => row.id);
                expect(new Set(await told())).toEqual(new Set([sent, plain]));

                // No visit goes. The send is undecided, so only the other message goes.
                const chosen = async () => (await store.listPrunableUnlimitedCandidates(runId, { ...limits, limit: 200 })).map((c) => c.nodeExecutionId);
                expect(await chosen()).not.toContain(visit);
                const first = await store.pruneUnlimitedRunHistory(runId, { ...limits, clearedNodeExecutionIds: [] });
                expect(first.deleted).toMatchObject({ nodes: 0, inbox: 1, events: 1 });
                expect([await kept(), await told()]).toEqual([[sent], [sent]]);
                // Also not when somebody chose its visit.
                expect((await store.pruneUnlimitedRunHistory(runId, { ...limits, clearedNodeExecutionIds: [visit] })).deleted).toMatchObject({ nodes: 0, inbox: 0 });

                await pool.query(`UPDATE ${s}.workflow_outbox SET state = 'delivered', decided_at = now(), receipt = '{}' WHERE exchange_id = $1`, [exchangeId]);
                expect(await chosen()).toContain(visit);
                expect((await store.pruneUnlimitedRunHistory(runId, { ...limits, clearedNodeExecutionIds: [visit] })).deleted).toMatchObject({ nodes: 1, inbox: 1 });
                expect([await kept(), await told()]).toEqual([[], []]);
            } finally {
                await pool.end();
            }
        });
    });

    it("deletes exact nodeExecutionId session_events (preserving 200-call retained visits & run-level events) and unreferenced kv_revisions", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                const { wfId, runId } = await createLiveUnlimitedRun(client, { kv: { v: 1 }, title: "events-kv" });
                // Advance KV to rev 2 and rev 3
                await store.setRunVars({
                    workflowSessionId: wfId, runId, set: { v: 2 }, delete: [], expectedRevision: 1,
                    operationId: "kv-2", requestSha256: sha256Hex("kv-2"), actor: ACTOR,
                });
                await store.setRunVars({
                    workflowSessionId: wfId, runId, set: { v: 3 }, delete: [], expectedRevision: 2,
                    operationId: "kv-3", requestSha256: sha256Hex("kv-3"), actor: ACTOR,
                });

                // 20 old visits pinned to kvRevision 1, 500 newer visits pinned to kvRevision 2
                const visits = [];
                for (let i = 1; i <= 20; i += 1) {
                    visits.push({ nodeId: "pass", ordinal: i, nodeType: "script", kvRevision: 1 });
                }
                for (let i = 21; i <= 520; i += 1) {
                    visits.push({ nodeId: "pass", ordinal: i, nodeType: "script", kvRevision: 2 });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, runId, visits);

                const prunedVisitId = nodeExecutionIdFor(runId, "root", "pass", 1);
                const retainedVisitId = nodeExecutionIdFor(runId, "root", "pass", 520);

                // Insert 3 events for prunedVisitId, 200 tool-call events for retainedVisitId, and 1 run-level event
                await pool.query(
                    `INSERT INTO ${s}.session_events (session_id, event_type, data)
                     VALUES
                       ($1, 'workflow.started', jsonb_build_object('runId', $2::text)),
                       ($1, 'workflow.state_started', jsonb_build_object('runId', $2::text, 'nodeExecutionId', $3::text)),
                       ($1, 'workflow.tool_call_started', jsonb_build_object('runId', $2::text, 'nodeExecutionId', $3::text)),
                       ($1, 'workflow.state_completed', jsonb_build_object('runId', $2::text, 'nodeExecutionId', $3::text))`,
                    [wfId, runId, prunedVisitId],
                );
                await pool.query(
                    `INSERT INTO ${s}.session_events (session_id, event_type, data)
                     SELECT $1, 'workflow.tool_call_completed', jsonb_build_object('runId', $2::text, 'nodeExecutionId', $3::text, 'call', g)
                       FROM generate_series(1, 200) AS g`,
                    [wfId, runId, retainedVisitId],
                );

                const cands = await store.listPrunableUnlimitedCandidates(runId, {
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400, limit: 200,
                });
                expect(cands.length).toBe(20);

                const pr = await store.pruneUnlimitedRunHistory(runId, {
                    clearedNodeExecutionIds: cands.map(c => c.nodeExecutionId),
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                });
                expect(pr.pruned).toBe(true);
                expect(pr.deleted.nodes).toBe(20);
                expect(pr.deleted.events).toBe(3);
                expect(pr.deleted.kvRevisions).toBe(1);

                const { rows: evCounts } = await pool.query(
                    `SELECT
                        count(*) FILTER (WHERE data->>'nodeExecutionId' = $2)::int AS pruned_ev,
                        count(*) FILTER (WHERE data->>'nodeExecutionId' = $3)::int AS retained_ev,
                        count(*) FILTER (WHERE event_type = 'workflow.started')::int AS started_ev
                       FROM ${s}.session_events WHERE session_id = $1`,
                    [wfId, prunedVisitId, retainedVisitId],
                );
                expect(evCounts[0].pruned_ev).toBe(0);
                expect(evCounts[0].retained_ev).toBe(200);
                expect(evCounts[0].started_ev).toBeGreaterThanOrEqual(1);

                const { rows: kvRows } = await pool.query(
                    `SELECT revision FROM ${s}.workflow_kv_revisions WHERE run_id = $1 ORDER BY revision`,
                    [runId],
                );
                expect(kvRows.map(r => r.revision)).toEqual([2, 3]);
            } finally {
                await pool.end();
            }
        });
    });

    it("fences delayed enterNode <= floor with stalePruned (0 rows written) and allows redelivery to retained row with unlinked predecessor", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                const { runId } = await createLiveUnlimitedRun(client, { title: "fence-unlink" });
                const visits = [];
                for (let i = 1; i <= 550; i += 1) {
                    visits.push({ nodeId: "pass", ordinal: i, nodeType: "script", arrivalRoute: i === 1 ? null : "ok", input: { i } });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, runId, visits);

                const visit10Id = nodeExecutionIdFor(runId, "root", "pass", 10);
                const visit50Id = nodeExecutionIdFor(runId, "root", "pass", 50);
                const visit51Id = nodeExecutionIdFor(runId, "root", "pass", 51);

                const cands = await store.listPrunableUnlimitedCandidates(runId, {
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400, limit: 200,
                });
                expect(cands.length).toBe(50);

                const pr = await store.pruneUnlimitedRunHistory(runId, {
                    clearedNodeExecutionIds: cands.map(c => c.nodeExecutionId),
                    retainedExecutions: 500,
                    inboxRetentionSeconds: 86_400,
                });
                expect(pr.pruned).toBe(true);
                expect(pr.deleted.nodes).toBe(50);

                // Boundary retained row 51 has predecessor_id NULL and unlinked_predecessor_id === visit50Id
                const row51 = await store.readNodeExecution(visit51Id);
                expect(row51).not.toBeNull();
                expect(row51.predecessorId).toBeNull();
                expect(row51.unlinkedPredecessorId).toBe(visit50Id);

                // checkStalePrunedAdmission short-circuits for pruned visit 10
                const staleCheck = await store.checkStalePrunedAdmission(runId, "root", "pass", 10, visit10Id);
                expect(staleCheck).toEqual({ stalePruned: true, node: null });

                // Delayed enterNode <= floor returns stalePruned: true with 0 rows written
                const beforeCount = (await pool.query(`SELECT count(*)::int AS c FROM ${s}.workflow_node_executions WHERE run_id = $1`, [runId])).rows[0].c;
                const staleEnter = await store.enterNode({
                    runId, nodeExecutionId: visit10Id, scopeId: "root", nodeId: "pass", ordinal: 10,
                    nodeType: "script", predecessorId: nodeExecutionIdFor(runId, "root", "pass", 9), arrivalRoute: "ok",
                    inputText: canonicalJson({ i: 10 }), kvRevision: 1, waitSeconds: null, immediate: null,
                });
                expect(staleEnter).toEqual({ admitted: true, inserted: false, stalePruned: true });
                const afterCount = (await pool.query(`SELECT count(*)::int AS c FROM ${s}.workflow_node_executions WHERE run_id = $1`, [runId])).rows[0].c;
                expect(afterCount).toBe(beforeCount);

                // Redelivery to retained boundary row 51 with original predecessorId succeeds without NONDETERMINISTIC_ADMISSION
                const redeliver51 = await store.enterNode({
                    runId, nodeExecutionId: visit51Id, scopeId: "root", nodeId: "pass", ordinal: 51,
                    nodeType: "script", predecessorId: visit50Id, arrivalRoute: "ok",
                    inputText: canonicalJson({ i: 51 }), kvRevision: 1, waitSeconds: null, immediate: null,
                });
                expect(redeliver51).toMatchObject({ admitted: true, inserted: false, node: { nodeExecutionId: visit51Id } });

                // Wrong predecessorId on retained boundary row 51 still throws NONDETERMINISTIC_ADMISSION
                await expect(store.enterNode({
                    runId, nodeExecutionId: visit51Id, scopeId: "root", nodeId: "pass", ordinal: 51,
                    nodeType: "script", predecessorId: "nx-wrong-pred", arrivalRoute: "ok",
                    inputText: canonicalJson({ i: 51 }), kvRevision: 1, waitSeconds: null, immediate: null,
                })).rejects.toMatchObject({ code: "NONDETERMINISTIC_ADMISSION" });
            } finally {
                await pool.end();
            }
        });
    });

    it("enforces Guard H2 (stop/ended/freezeRerunSource), createDefinition RERUN_HISTORY_PRUNED, outbox protection, listContinuedAgentSessionIds, and paged inbox scan", { timeout: testTime.ms(120_000) }, async () => {
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                // 1. Guard H2 on active run -> freezeRerunSource throws RERUN_SOURCE_ACTIVE; wrong runId -> RERUN_SOURCE_GONE
                const { ownerId, wfId: activeWfId, runId: activeRunId, compiled } = await createLiveUnlimitedRun(client, { title: "h2-active" });
                await expect(store.freezeRerunSource(activeWfId, activeRunId)).rejects.toMatchObject({ code: "RERUN_SOURCE_ACTIVE" });
                await expect(store.freezeRerunSource(activeWfId, randomUUID())).rejects.toMatchObject({ code: "RERUN_SOURCE_GONE" });

                // Stopping run -> prune returns pruned: false
                const visits = [];
                for (let i = 1; i <= 510; i += 1) {
                    visits.push({ nodeId: "pass", ordinal: i, nodeType: "script" });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, activeRunId, visits);
                await store.requestRunStop({
                    workflowSessionId: activeWfId, runId: activeRunId, graceSeconds: 60, reason: "stopping",
                    operationId: "stop-1", requestSha256: sha256Hex("stop-1"), actor: ACTOR,
                });
                const stopPrune = await store.pruneUnlimitedRunHistory(activeRunId, {
                    clearedNodeExecutionIds: [nodeExecutionIdFor(activeRunId, "root", "pass", 1)],
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400,
                });
                expect(stopPrune).toMatchObject({ pruned: false });

                // 2. Ended unpruned run -> freezeRerunSource sets rerunFrozen = true; prune refuses
                await pool.query(
                    `UPDATE ${s}.workflow_runs SET status = 'stopped', finished_at = now(), updated_at = now() WHERE run_id = $1`,
                    [activeRunId],
                );
                const frozen = await store.freezeRerunSource(activeWfId, activeRunId);
                expect(frozen.rerunFrozen).toBe(true);
                expect(frozen.prunedExecutions).toBe(0);
                const frozenPrune = await store.pruneUnlimitedRunHistory(activeRunId, {
                    clearedNodeExecutionIds: [nodeExecutionIdFor(activeRunId, "root", "pass", 1)],
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400,
                });
                expect(frozenPrune).toMatchObject({ pruned: false });

                // 3. Pruned then ended run -> freezeRerunSource and createDefinition rerun both throw RERUN_HISTORY_PRUNED
                const { wfId: prunedWfId, runId: prunedRunId } = await createLiveUnlimitedRun(client, { ownerId, title: "h2-pruned" });
                const visits2 = [];
                for (let i = 1; i <= 510; i += 1) {
                    visits2.push({ nodeId: "pass", ordinal: i, nodeType: "script" });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, prunedRunId, visits2);
                const pr2 = await store.pruneUnlimitedRunHistory(prunedRunId, {
                    clearedNodeExecutionIds: visits2.slice(0, 10).map(v => nodeExecutionIdFor(prunedRunId, "root", "pass", v.ordinal)),
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400,
                });
                expect(pr2.pruned).toBe(true);
                expect(pr2.deleted.nodes).toBe(10);

                await pool.query(
                    `UPDATE ${s}.workflow_runs SET status = 'completed', finished_at = now(), updated_at = now() WHERE run_id = $1`,
                    [prunedRunId],
                );
                await expect(store.freezeRerunSource(prunedWfId, prunedRunId)).rejects.toMatchObject({ code: "RERUN_HISTORY_PRUNED" });
                // Cross-workflow runId mismatch also throws RERUN_SOURCE_GONE
                await expect(store.freezeRerunSource(activeWfId, prunedRunId)).rejects.toMatchObject({ code: "RERUN_SOURCE_GONE" });

                const childWfId = randomUUID();
                await client._catalog.createWorkflowSession(childWfId, { parentSessionId: ownerId, title: "rerun-child" });
                await expect(store.createDefinition({
                    workflowSessionId: childWfId,
                    parentSessionId: ownerId,
                    notifyParent: true,
                    yaml: UNLIMITED_LOOP_YAML,
                    compiled,
                    actor: ACTOR,
                    operationId: `rerun-${childWfId}`,
                    requestSha256: sha256Hex(`rerun-${childWfId}`),
                    publish: true,
                    start: {
                        runId: randomUUID(),
                        mode: "live",
                        inputsText: canonicalJson({}),
                        kvText: canonicalJson({}),
                        controllerInstanceId: `session-${childWfId}`,
                        controllerVersion: "1.3.0",
                        testAgentMode: null,
                    },
                    rerun: {
                        sourceWorkflowSessionId: prunedWfId,
                        sourceRunId: prunedRunId,
                        fromExecutionId: nodeExecutionIdFor(prunedRunId, "root", "pass", 505),
                        mode: "replay",
                        reused: [],
                        supplied: null,
                        resume: {
                            version: 1,
                            mode: "replay",
                            cutScopeId: "root",
                            cutNodeId: "pass",
                            cutOrdinal: 505,
                            expectedPredecessorId: null,
                            expectedArrivalRoute: null,
                            expectedKvRevision: 1,
                            expectedInputSha256: null,
                            expectedCarrySha256: null,
                        },
                        actor: ACTOR,
                    },
                    title: "rerun-child",
                })).rejects.toMatchObject({ code: "RERUN_HISTORY_PRUNED" });

                // 4. Outbox Rule 5: pending outbox and intake-backed outbox protected; delivered workflow outbox pruned
                const { wfId: obWfId, runId: obRunId } = await createLiveUnlimitedRun(client, { ownerId, title: "outbox-r5" });
                const obVisits = [
                    { nodeId: "send_node", ordinal: 1, nodeType: "messaging", outcome: "sent" },
                    { nodeId: "send_node", ordinal: 2, nodeType: "messaging", outcome: "sent" },
                    { nodeId: "send_node", ordinal: 3, nodeType: "messaging", outcome: "sent" },
                ];
                for (let i = 1; i <= 505; i += 1) {
                    obVisits.push({ nodeId: "pass", ordinal: i, nodeType: "script" });
                }
                obVisits.push({ nodeId: "send_node", ordinal: 4, nodeType: "messaging", outcome: "sent" });
                await bulkInsertVisits(pool, getEnv().cmsSchema, obRunId, obVisits);

                const sendPendingId = nodeExecutionIdFor(obRunId, "root", "send_node", 1);
                const sendIntakeId = nodeExecutionIdFor(obRunId, "root", "send_node", 2);
                const sendDeliveredId = nodeExecutionIdFor(obRunId, "root", "send_node", 3);
                const exPending = `ex-pend-${randomUUID()}`;
                const exIntake = `ex-int-${randomUUID()}`;
                const exDelivered = `ex-del-${randomUUID()}`;
                await pool.query(
                    `INSERT INTO ${s}.workflow_outbox (
                        exchange_id, node_execution_id, workflow_session_id, run_id, mode, recipient_session_id,
                        contract, payload, payload_sha256, state, attempts, created_at, decided_at, receipt, recipient_kind
                     ) VALUES
                       ($1, $2, $7, $8, 'send', $9, 'Ping@1', '{}', 'h', 'pending', 0, now(), NULL, NULL, 'workflow'),
                       ($3, $4, $7, $8, 'send', $9, 'Ping@1', '{}', 'h', 'delivered', 1, now(), now(), '{}', 'agent'),
                       ($5, $6, $7, $8, 'send', $9, 'Ping@1', '{}', 'h', 'delivered', 1, now(), now(), '{}', 'workflow')`,
                    [exPending, sendPendingId, exIntake, sendIntakeId, exDelivered, sendDeliveredId, obWfId, obRunId, ownerId],
                );
                await pool.query(
                    `INSERT INTO ${s}.workflow_intake (
                        exchange_id, recipient_session_id, workflow_session_id, run_id,
                        envelope_sha256, text, text_sha256, claim_id, state, created_at, updated_at
                     ) VALUES ($1, $2, $3, $4, 'es', 'hello', 'ts', 'c1', 'holding', now(), now())`,
                    [exIntake, ownerId, obWfId, obRunId],
                );

                const obCands = await store.listPrunableUnlimitedCandidates(obRunId, {
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400, limit: 200,
                });
                const obCandIds = obCands.map(c => c.nodeExecutionId);
                expect(obCandIds).not.toContain(sendPendingId);
                expect(obCandIds).not.toContain(sendIntakeId);
                expect(obCandIds).toContain(sendDeliveredId);
                const deliveredCand = obCands.find(c => c.nodeExecutionId === sendDeliveredId);
                expect(deliveredCand.isReceive).toBe(false);
                expect(helperInstanceIdsForPrunableCandidate(deliveredCand)).toEqual([`wfs-${sendDeliveredId}`]);

                const obPrune = await store.pruneUnlimitedRunHistory(obRunId, {
                    clearedNodeExecutionIds: [sendPendingId, sendIntakeId, sendDeliveredId],
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400,
                });
                expect(obPrune.pruned).toBe(true);
                expect(obPrune.deleted.outbox).toBe(1);
                expect(obPrune.deleted.nodes).toBe(1);
                expect(await store.readNodeExecution(sendPendingId)).not.toBeNull();
                expect(await store.readNodeExecution(sendIntakeId)).not.toBeNull();
                expect(await store.readNodeExecution(sendDeliveredId)).toBeNull();

                // 5. listContinuedAgentSessionIds returns distinct continued session IDs (excludes session: new children)
                const { wfId: agWfId, runId: agRunId } = await createLiveUnlimitedRun(client, { ownerId, title: "agent-cont" });
                const agVisits = [
                    { nodeId: "a1", ordinal: 1, nodeType: "agent" },
                    { nodeId: "a1", ordinal: 2, nodeType: "agent" },
                    { nodeId: "a2", ordinal: 1, nodeType: "agent" },
                ];
                await bulkInsertVisits(pool, getEnv().cmsSchema, agRunId, agVisits);
                const nxA1 = nodeExecutionIdFor(agRunId, "root", "a1", 1);
                const nxA2 = nodeExecutionIdFor(agRunId, "root", "a1", 2);
                const nxNew = nodeExecutionIdFor(agRunId, "root", "a2", 1);
                const contSessionId = workflowAgentSessionId(agRunId, "a1");
                const newChildId = workflowAgentChildSessionId(nxNew);
                await pool.query(
                    `INSERT INTO ${s}.workflow_agent_invocations (
                        node_execution_id, run_id, workflow_session_id, child_session_id, task, outcomes, deadline_at, created_at
                     ) VALUES
                       ($1, $4, $5, $6, 't1', '["ok"]', now() + interval '1 hour', now()),
                       ($2, $4, $5, $6, 't2', '["ok"]', now() + interval '1 hour', now()),
                       ($3, $4, $5, $7, 't3', '["ok"]', now() + interval '1 hour', now())`,
                    [nxA1, nxA2, nxNew, agRunId, agWfId, contSessionId, newChildId],
                );
                const continuedIds = await store.listContinuedAgentSessionIds(agRunId);
                expect(continuedIds).toEqual([contSessionId]);

                // 6. Paged inbox scan (findEligibleReceiveMessageIn): skips >200 cut-branch WorkflowEnded@1 rows across pages and claims row 211
                const pagedYaml = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: paged-inbox-wf, version: "1.0.0" }
limits: { maxNodeExecutions: 500 }
contracts:
  Ping@1:
    schema: { type: object }
initial: wait_msg
states:
  wait_msg:
    type: messaging
    mode: receive
    contract: [WorkflowEnded@1, Ping@1]
    transition: { next: { "WorkflowEnded@1": done, "Ping@1": done } }
  done:
    type: terminal
    outcome: succeeded
`;
                const { wfId: pageWfId, runId: pageRunId } = await createLiveUnlimitedRun(client, { ownerId, yaml: pagedYaml, title: "paged-inbox" });
                // Seed a cut parallel branch with a spawn node and one ended child workflow started by that spawn
                const forkId = nodeExecutionIdFor(pageRunId, "root", "fan", 1);
                const cutScope = branchScopeId(forkId, 0);
                const spawnId = nodeExecutionIdFor(pageRunId, cutScope, "sp", 1);
                await bulkInsertVisits(pool, getEnv().cmsSchema, pageRunId, [
                    { nodeExecutionId: forkId, scopeId: "root", nodeId: "fan", ordinal: 1, nodeType: "parallel", winner: "controller" },
                    {
                        nodeExecutionId: spawnId, scopeId: cutScope, predecessorId: null, nodeId: "sp", ordinal: 1,
                        nodeType: "spawn", outcome: "cancelled", resultKind: "runtime_error", winner: "fail_fast",
                    },
                ]);
                const cutChildWfId = randomUUID();
                const cutChildRunId = randomUUID();
                await client._catalog.createWorkflowSession(cutChildWfId, { parentSessionId: pageWfId, title: "cut-child" });
                await store.createDefinition({
                    workflowSessionId: cutChildWfId,
                    parentSessionId: pageWfId,
                    notifyParent: false,
                    yaml: UNLIMITED_LOOP_YAML,
                    compiled,
                    actor: ACTOR,
                    operationId: `create-${cutChildWfId}`,
                    requestSha256: sha256Hex(`create-${cutChildWfId}`),
                    publish: true,
                    start: {
                        runId: cutChildRunId,
                        mode: "live",
                        inputsText: canonicalJson({}),
                        kvText: canonicalJson({}),
                        controllerInstanceId: `session-${cutChildWfId}`,
                        controllerVersion: "1.3.0",
                        testAgentMode: null,
                    },
                    title: "cut-child",
                });
                await pool.query(
                    `UPDATE ${s}.workflow_runs SET start_operation_id = $2, status = 'cancelled', finished_at = now() WHERE run_id = $1`,
                    [cutChildRunId, `spawn:${spawnId}`],
                );
                // Insert 210 cut-branch WorkflowEnded@1 notices (more than one 200-row page), then 1 eligible Ping@1 message
                const childRunIds = [];
                for (let k = 1; k <= 210; k += 1) childRunIds.push(randomUUID());
                await pool.query(
                    `INSERT INTO ${s}.workflow_runs (
                        run_id, workflow_session_id, mode, test_agent_mode, revision, yaml_sha256, ir_sha256, inputs,
                        controller_instance_id, start_operation_id, status, kv, kv_revision, finished_at
                     )
                     SELECT u.rid, $1, 'test', 'mocked', 1, 'yh', 'ih', '{}', 'ctrl-' || u.rid, $2, 'cancelled', '{}', 1, now()
                       FROM unnest($3::text[]) AS u(rid)`,
                    [cutChildWfId, `spawn:${spawnId}`, childRunIds],
                );
                await pool.query(
                    `INSERT INTO ${s}.workflow_inbox (
                        message_id, workflow_session_id, run_id, sender_session_id, operation_id, request_sha256,
                        contract, correlation, payload, accepted_at, expires_at
                     )
                     SELECT 'cut-' || u.rid, $1, $2, $3, 'ended:' || u.rid, 'req-' || u.rid,
                            'WorkflowEnded@1', '{}', '{}', now(), now() + interval '1 hour'
                       FROM unnest($4::text[]) AS u(rid)`,
                    [pageWfId, pageRunId, cutChildWfId, childRunIds],
                );
                const eligibleMsgId = `ping-211-${randomUUID()}`;
                await pool.query(
                    `INSERT INTO ${s}.workflow_inbox (
                        message_id, workflow_session_id, run_id, sender_session_id, operation_id, request_sha256,
                        contract, correlation, payload, accepted_at, expires_at
                     ) VALUES ($1, $2, $3, $4, 'op-ping-211', 'req-211', 'Ping@1', '{}', '{"hit":211}', now(), now() + interval '1 hour')`,
                    [eligibleMsgId, pageWfId, pageRunId, ownerId],
                );
                const recvPageId = nodeExecutionIdFor(pageRunId, "root", "wait_msg", 1);
                const claimedPage = await store.enterNode({
                    runId: pageRunId, nodeExecutionId: recvPageId, scopeId: "root", nodeId: "wait_msg", ordinal: 1,
                    nodeType: "messaging", predecessorId: null, arrivalRoute: null, inputText: canonicalJson({}),
                    kvRevision: 1, waitSeconds: null, immediate: null,
                    receive: { contract: ["WorkflowEnded@1", "Ping@1"], from: null, correlationText: "{}", refused: null },
                });
                expect(claimedPage).toMatchObject({
                    admitted: true,
                    inserted: true,
                    node: {
                        state: "completed",
                        winner: "message",
                        output: { contract: "Ping@1", payload: { hit: 211 } },
                    },
                });
            } finally {
                await pool.end();
            }
        });
    });

    it("D1 & D2: finite run never prunes (defense in depth), unknown node types fail closed (null marker), and composeClearedNodeExecutionIds requires exact helper IDs", { timeout: testTime.ms(120_000) }, async () => {
        // Pure D2 contract checks: unknown types fail closed; no bare nodeExecutionId shortcut
        const candidates = [
            { nodeExecutionId: "nx-wait", nodeType: "wait", isReceive: false },
            { nodeExecutionId: "nx-recv", nodeType: "messaging", isReceive: true },
            { nodeExecutionId: "nx-term", nodeType: "terminal", isReceive: false },
            { nodeExecutionId: "nx-script", nodeType: "script", isReceive: false },
            { nodeExecutionId: "nx-decision", nodeType: "decision", isReceive: false },
            { nodeExecutionId: "nx-send", nodeType: "messaging", isReceive: false },
            { nodeExecutionId: "nx-agent", nodeType: "agent", isReceive: false },
            { nodeExecutionId: "nx-parallel", nodeType: "parallel", isReceive: false },
            { nodeExecutionId: "nx-custom", nodeType: "future_state_type", isReceive: false },
        ];
        expect(helperInstanceIdsForPrunableCandidate(candidates[0])).toEqual([]);
        expect(helperInstanceIdsForPrunableCandidate(candidates[1])).toEqual([]);
        expect(helperInstanceIdsForPrunableCandidate(candidates[2])).toEqual([]);
        expect(helperInstanceIdsForPrunableCandidate(candidates[3])).toEqual(["wfx-nx-script"]);
        expect(helperInstanceIdsForPrunableCandidate(candidates[4])).toEqual(["wfx-nx-decision"]);
        expect(helperInstanceIdsForPrunableCandidate(candidates[5])).toEqual(["wfs-nx-send"]);
        expect(helperInstanceIdsForPrunableCandidate(candidates[6])).toBeNull();
        expect(helperInstanceIdsForPrunableCandidate(candidates[7])).toBeNull();
        expect(helperInstanceIdsForPrunableCandidate(candidates[8])).toBeNull();

        // Bare nodeExecutionIds NEVER clear helper-backed rows, and NO set ever clears unknown types
        const bareAndBogus = new Set([
            "nx-script", "nx-decision", "nx-send",
            "nx-agent", "wfx-nx-agent", "wfs-nx-agent", "wfa-nx-agent",
            "nx-parallel", "wfx-nx-parallel",
            "nx-custom", "wfx-nx-custom", "wfs-nx-custom",
        ]);
        expect(composeClearedNodeExecutionIds(candidates, bareAndBogus)).toEqual([
            "nx-wait", "nx-recv", "nx-term",
        ]);

        // Exact helper instance IDs clear only the matching helper-backed rows (unknown types remain excluded)
        const exactHelpers = new Set([
            "wfx-nx-script", "wfx-nx-decision", "wfs-nx-send",
            "wfx-nx-agent", "wfx-nx-parallel", "wfx-nx-custom",
        ]);
        expect(composeClearedNodeExecutionIds(candidates, exactHelpers)).toEqual([
            "nx-wait", "nx-recv", "nx-term", "nx-script", "nx-decision", "nx-send",
        ]);

        // D1 store-side guard: finite live run returns 0 candidates and pruned: false (not_unlimited) with 0 rows deleted
        await withClient(getEnv(), {}, async (client) => {
            const store = client._catalog.workflowStore();
            const pool = new pg.Pool(pgPoolConfig(getEnv().store));
            const s = `"${getEnv().cmsSchema.replace(/"/g, '""')}"`;
            try {
                const finiteYaml = UNLIMITED_LOOP_YAML.replace("maxNodeExecutions: unlimited", "maxNodeExecutions: 1000");
                const { runId } = await createLiveUnlimitedRun(client, { yaml: finiteYaml, title: "finite-guard" });
                const visits = [];
                for (let i = 1; i <= 520; i += 1) {
                    visits.push({ nodeId: "pass", ordinal: i, nodeType: "script" });
                }
                await bulkInsertVisits(pool, getEnv().cmsSchema, runId, visits);

                const cands = await store.listPrunableUnlimitedCandidates(runId, {
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400, limit: 200,
                });
                expect(cands).toEqual([]);

                const pr = await store.pruneUnlimitedRunHistory(runId, {
                    clearedNodeExecutionIds: visits.slice(0, 20).map(v => nodeExecutionIdFor(runId, "root", "pass", v.ordinal)),
                    retainedExecutions: 500, inboxRetentionSeconds: 86_400,
                });
                expect(pr).toEqual({ pruned: false, reason: "not_unlimited" });

                const { rows } = await pool.query(`SELECT count(*)::int AS c FROM ${s}.workflow_node_executions WHERE run_id = $1`, [runId]);
                expect(rows[0].c).toBe(520);
            } finally {
                await pool.end();
            }
        });
    });
});
