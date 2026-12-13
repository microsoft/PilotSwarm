/**
 * Issue #515 regression tests (unit): one 100-child non-ended budget and one
 * refusal message across spawnAgentAdmission (in-turn), orchestration 1.0.88
 * handleSubAgentAction, and Workflow Start; frozen 1.0.87 stays untouched at 50.
 *
 * Run: node --test packages/sdk/test/unit/spawn-agent-child-budget.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    CHILD_BUDGET_AGENT_STATES,
    childBudgetWords,
    spawnAgentAdmission,
    spawnAgentBudgetRefusal,
    WORKFLOW_CHILD_BUDGET_MAX,
} from "../../dist/child-budget.js";
import { WORKFLOW_START_MAX_RUNNING_CHILDREN } from "../../dist/workflow/session-definitions.js";
import { createInitialState, deriveOptions, MAX_SUB_AGENTS } from "../../dist/orchestration/state.js";
import { handleSubAgentAction } from "../../dist/orchestration/agents.js";
import { MAX_SUB_AGENTS as FROZEN_1_0_87_MAX_SUB_AGENTS } from "../../dist/orchestration_1_0_87/state.js";

function driveOrchestrationSpawn(subAgents) {
    const input = { sessionId: "parent", config: {}, iteration: 1, subAgents };
    const options = deriveOptions(input);
    const runtime = {
        input,
        options,
        state: createInitialState(input, options),
        versions: { currentVersion: "1.0.88", latestVersion: "1.0.88" },
        ctx: { traceInfo() {}, setCustomStatus() {} },
        manager: {},
        session: {
            captureSpawnTools: () => ({ kind: "passed_cap" }),
        },
    };
    const gen = handleSubAgentAction(runtime, { type: "spawn_agent", task: "one more" });
    const first = gen.next();
    if (!first.done && first.value?.kind === "passed_cap") {
        return { refused: false, refusal: null };
    }
    assert.equal(first.done, true, "refused spawn settles immediately");
    return { refused: true, refusal: runtime.state.pendingPrompt };
}

test("all live budget constants agree on 100 and frozen 1.0.87 stays at 50", () => {
    assert.equal(WORKFLOW_CHILD_BUDGET_MAX, 100);
    assert.equal(MAX_SUB_AGENTS, 100);
    assert.equal(WORKFLOW_START_MAX_RUNNING_CHILDREN, 100);
    assert.equal(FROZEN_1_0_87_MAX_SUB_AGENTS, 50);
    assert.deepEqual(
        [...CHILD_BUDGET_AGENT_STATES],
        ["pending", "running", "waiting", "idle", "input_required", "error"],
    );
});

test("in-turn spawnAgentAdmission fallback counts every non-ended state including 100 idle children", async () => {
    const idle100 = Array.from({ length: 100 }, () => ({ status: "idle" }));
    const atCap = await spawnAgentAdmission({
        parentSessionId: "parent",
        max: WORKFLOW_CHILD_BUDGET_MAX,
        directChildren: async () => idle100,
    });
    assert.equal(atCap.count, 100);
    assert.ok(atCap.refusal, "100 idle children must refuse");

    const idle99 = Array.from({ length: 99 }, () => ({ status: "idle" }));
    const belowCap = await spawnAgentAdmission({
        parentSessionId: "parent",
        max: WORKFLOW_CHILD_BUDGET_MAX,
        directChildren: async () => [
            ...idle99,
            { status: "completed" },
            { status: "cancelled" },
            { status: "failed" },
            { status: "idle", isSystem: true },
        ],
    });
    assert.equal(belowCap.count, 99);
    assert.equal(belowCap.refusal, null);

    const mixed = await spawnAgentAdmission({
        parentSessionId: "parent",
        max: WORKFLOW_CHILD_BUDGET_MAX,
        directChildren: async () => [
            { status: "pending" },
            { status: "running" },
            { status: "waiting" },
            { status: "idle" },
            { status: "input_required" },
            { status: "error" },
            { status: undefined },
            {},
            { status: "completed" },
            { status: "cancelled" },
            { status: "failed" },
            { status: "running", isSystem: true },
            { status: undefined, isSystem: true },
        ],
    });
    assert.equal(mixed.count, 8);
    assert.equal(mixed.refusal, null);
});

test("in-turn spawnAgentAdmission and orchestration 1.0.88 produce the exact same refusal text at 100 and over-cap 137", async () => {
    for (const count of [100, 137]) {
        const expected = `[SYSTEM: spawn_agent failed — ${childBudgetWords(count, 100)}]`;
        const inTurnCatalog = await spawnAgentAdmission({
            parentSessionId: "parent",
            max: WORKFLOW_CHILD_BUDGET_MAX,
            countBudgetChildren: async () => count,
            directChildren: async () => { throw new Error("not called"); },
        });
        const inTurnFallback = await spawnAgentAdmission({
            parentSessionId: "parent",
            max: WORKFLOW_CHILD_BUDGET_MAX,
            directChildren: async () => Array.from({ length: count }, () => ({ status: "idle" })),
        });
        const orch = driveOrchestrationSpawn(
            Array.from({ length: count }, (_, i) => ({
                sessionId: `c${i}`,
                orchId: `session-c${i}`,
                task: "t",
                status: "idle",
            })),
        );
        assert.equal(orch.refused, true);
        assert.equal(inTurnCatalog.refusal, expected);
        assert.equal(inTurnFallback.refusal, expected);
        // queueFollowup strips the outer [SYSTEM: ...] wrapper when placing text in pendingPrompt.
        assert.equal(`[SYSTEM: ${orch.refusal}]`, expected);
        assert.match(expected, new RegExp(`already has ${count} sub-agents and active Workflows that have not ended, idle ones included \\(max 100\\)`));
    }

    // Over-cap parent recovers once closed children bring the count to 99.
    const recoveredOrch = driveOrchestrationSpawn([
        ...Array.from({ length: 99 }, (_, i) => ({
            sessionId: `live-${i}`,
            orchId: `session-live-${i}`,
            task: "t",
            status: "idle",
        })),
        ...Array.from({ length: 38 }, (_, i) => ({
            sessionId: `done-${i}`,
            orchId: `session-done-${i}`,
            task: "t",
            status: "completed",
        })),
    ]);
    assert.equal(recoveredOrch.refused, false);
});

test("replay-safety pin and session-proxy atomic CHILD_LIMIT catch formatting", () => {
    const stateSrc = readFileSync(fileURLToPath(new URL("../../src/orchestration/state.ts", import.meta.url)), "utf8");
    const agentsSrc = readFileSync(fileURLToPath(new URL("../../src/orchestration/agents.ts", import.meta.url)), "utf8");
    assert.doesNotMatch(stateSrc, /from\s+["'][^"']*child-budget/, "1.0.88 state.ts must not import child-budget.ts");
    assert.doesNotMatch(agentsSrc, /from\s+["'][^"']*child-budget/, "1.0.88 agents.ts must not import child-budget.ts");
    assert.match(stateSrc, /^export const MAX_SUB_AGENTS = 100;$/m);

    const proxySrc = readFileSync(fileURLToPath(new URL("../../src/session-proxy.ts", import.meta.url)), "utf8");
    const expectedSnippet = `if (err?.code === "CHILD_LIMIT" && !createdChildSessionId) {`;
    assert.ok(proxySrc.includes(expectedSnippet), "session-proxy checks err.code === CHILD_LIMIT before fallback error formatting");
    assert.ok(proxySrc.includes("return `[SYSTEM: spawn_agent failed — ${err.message}]`;"), "session-proxy formats atomic CHILD_LIMIT with em-dash");
    assert.equal(`[SYSTEM: spawn_agent failed — ${childBudgetWords(100, 100)}]`, spawnAgentBudgetRefusal(100, 100));
});
