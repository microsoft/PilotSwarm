/**
 * Stage 2 review S2RT-F3: one budget of running children for spawn_agent and a Workflow's Start (child-budget.ts). Both
 * count with the same SQL, after an exclusive lock on the session's row, in the creation's own transaction; a retry of an
 * existing child is not counted again. Without a database: a recording client.
 *
 * Run: node --test test/unit/workflow-child-budget.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CHILD_BUDGET_AGENT_STATES, CHILD_BUDGET_RUN_STATUSES, childBudgetCountSql, childBudgetWords, spawnAgentAdmission, spawnAgentCreationBudget,
    WORKFLOW_CHILD_BUDGET_MAX } from "../../dist/child-budget.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import { SessionDefinitionStore } from "../../dist/workflow/session-definition-store.js";

/** A client that answers the lock, an existing-row read and the count, and records each statement. */
function clientWith({ exists = false, count, session = { state: "running", deleted_at: null, session_kind: null } }) {
    const statements = [];
    return { statements, query: async (sql, params) => {
        statements.push(sql.replace(/\s+/g, " ").trim());
        if (/FOR NO KEY UPDATE/.test(sql)) return { rows: session ? [session] : [] };
        if (/count\(\*\)/.test(sql)) return { rows: [{ n: count }] };
        return { rows: exists ? [{}] : [] };
    } };
}

test("the count: non-ended sub-agents, Workflows with an active live run or a Start's claim not admitted yet", () => {
    assert.equal(WORKFLOW_CHILD_BUDGET_MAX, 100);
    assert.deepEqual([...CHILD_BUDGET_AGENT_STATES], ["pending", "running", "waiting", "idle", "input_required", "error"]);
    assert.deepEqual([...CHILD_BUDGET_RUN_STATUSES], ["admitted", "running", "paused"]);
    const sql = childBudgetCountSql('"s"').replace(/\s+/g, " ");
    for (const part of ["c.parent_session_id = $1 AND c.session_id <> $2", "c.is_system IS NOT TRUE AND c.service_kind IS NULL",
        "c.state IN ('pending', 'running', 'waiting', 'idle', 'input_required', 'error')", "r.mode = 'live' AND r.status IN ('admitted', 'running', 'paused')", "c.creation_config -> 'workflow' ? 'sessionPin'"]) {
        assert.ok(sql.includes(part), part);
    }
    assert.equal(childBudgetWords(100), "This session already has 100 sub-agents and active Workflows that have not ended, idle ones included (max 100). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.");
});

test("spawn_agent's creation (the catalog): the session locked, then counted; a full budget refuses; a retry is not counted", async () => {
    const catalog = Object.create(PgSessionCatalog.prototype);
    catalog.sql = { schema: "s" };
    const full = clientWith({ count: 100 });
    await assert.rejects(catalog.requireChildBudgetLocked(full, "chat", "child", 100),
        (error) => error.code === "CHILD_LIMIT" && /^This session already has 100 sub-agents and active Workflows that have not ended, idle ones included \(max 100\)/.test(error.message));
    assert.match(full.statements[0], /^SELECT 1 FROM "s"\.sessions WHERE session_id = \$1 FOR NO KEY UPDATE$/);
    assert.match(full.statements.at(-1), /count\(\*\)/);
    await catalog.requireChildBudgetLocked(clientWith({ count: 99 }), "chat", "child", 100);
    const retry = clientWith({ exists: true, count: 100 });
    await catalog.requireChildBudgetLocked(retry, "chat", "child", 100);
    assert.equal(retry.statements.some((sql) => /count\(\*\)/.test(sql)), false);
});

test("a Start's claim (the session store): the session locked, then counted without the claimed Workflow; a full budget refuses", async () => {
    const store = new SessionDefinitionStore({ query: async () => ({ rows: [] }) }, "s");
    const full = clientWith({ count: 100 });
    await assert.rejects(store.requireChildBudgetLocked(full, "chat", "wf", 100),
        (error) => error.code === "CHILD_LIMIT" && /Nothing was started\.$/.test(error.message));
    assert.match(full.statements[0], /FOR NO KEY UPDATE$/);
    assert.equal(full.statements[1], childBudgetCountSql('"s"').replace(/\s+/g, " ").trim());
    await store.requireChildBudgetLocked(clientWith({ count: 99 }), "chat", "wf", 100);
});

// Lock-order check O1: a Start's claim that waited behind the session's deletion or end is refused under the lock it waited for,
// before anything is counted, so the claim is rolled back and leaves no Workflow session.
test("a Start's claim under a deleted or ended session is refused under the session's lock, before the count", async () => {
    const store = new SessionDefinitionStore({ query: async () => ({ rows: [] }) }, "s");
    for (const [session, code] of [[{ state: "running", deleted_at: new Date(), session_kind: null }, "SESSION_NOT_FOUND"], [null, "SESSION_NOT_FOUND"],
        [{ state: "cancelled", deleted_at: null, session_kind: null }, "SESSION_NOT_LIVE"], [{ state: "completed", deleted_at: null, session_kind: null }, "SESSION_NOT_LIVE"],
        [{ state: "failed", deleted_at: null, session_kind: null }, "SESSION_NOT_LIVE"]]) {
        const client = clientWith({ count: 0, session });
        await assert.rejects(store.requireChildBudgetLocked(client, "chat", "wf", 100), (error) => error.code === code, JSON.stringify(session));
        assert.equal(client.statements.length, 1, "only the lock: nothing counted");
        assert.match(client.statements[0], /FOR NO KEY UPDATE$/);
    }
});

// Workflows are always on (owner 2026-11-08T08:03Z): spawn_agent's admission is always the shared budget, the coordinator's
// S2RT-F3 boundary (Workflows off: the admission before stage 2) is gone.
test("spawn_agent: the shared budget's count, and the creation counts it again under the session's lock", async () => {
    const on = await spawnAgentAdmission({ parentSessionId: "chat", max: WORKFLOW_CHILD_BUDGET_MAX,
        countBudgetChildren: async () => 100, directChildren: async () => { throw new Error("not read"); } });
    assert.equal(on.count, 100);
    assert.match(on.refusal, /100 sub-agents and active Workflows that have not ended, idle ones included \(max 100\)/);
    assert.deepEqual(on.creation, { childBudget: { max: WORKFLOW_CHILD_BUDGET_MAX } });
    // A system agent is never counted at its creation.
    assert.deepEqual(spawnAgentCreationBudget(true, 100), {});
    assert.deepEqual(spawnAgentCreationBudget(false, 100), { childBudget: { max: 100 } });
    // A catalog without the count falls back to non-ended direct children (system and ended ones not counted), with the same refusal text.
    const children = [{ status: "running" }, { status: "running", isSystem: true }, { status: "pending" }, { status: "idle" }, { status: "completed" }];
    const plain = await spawnAgentAdmission({ parentSessionId: "chat", max: 3, directChildren: async () => children });
    assert.equal(plain.count, 3);
    assert.equal(plain.refusal, "[SYSTEM: spawn_agent failed — This session already has 3 sub-agents and active Workflows that have not ended, idle ones included (max 3). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.]");
    // Both spawn paths pass the budget.
    const proxy = readFileSync(fileURLToPath(new URL("../../src/session-proxy.ts", import.meta.url)), "utf8");
    assert.match(proxy, /\.\.\.spawnAgentCreationBudget\(agentIsSystem, MAX_SUB_AGENTS\)/);
    assert.match(proxy, /\.\.\.spawnAgentCreationBudget\(input\.isSystem === true, WORKFLOW_CHILD_BUDGET_MAX\)/);
    assert.ok(!/workflowsEnabled|workflowsOn/.test(proxy), "no spawn path reads a Workflows switch");
});
