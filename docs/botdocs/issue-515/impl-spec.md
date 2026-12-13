# Implementation Spec: Issue #515 — Unified 100-Child Limit

- **Branch:** `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di`
- **Stacked Base:** PR #511 (`ab5b5fc13`) + `origin/main` (`e72cfe00e`) at `c04e176c4`
- **Goal:** Enforce one 100-child non-ended limit and one refusal text across the in-turn bridge, catalog creation, orchestration `1.0.88`, and Workflow `Start`.

## Ordered Implementation Steps

| Step | File | Change |
|---|---|---|
| 1 | `packages/sdk/src/child-budget.ts` | Raise `WORKFLOW_CHILD_BUDGET_MAX` to `100`. Expand `CHILD_BUDGET_AGENT_STATES` to `["pending", "running", "waiting", "idle", "input_required", "error"]`. Update `childBudgetWords` to the unified non-ended wording (naming finished or failed sub-agents). Add `spawnAgentBudgetRefusal`. Update `spawnAgentAdmission` fallback to count non-system children whose status is undefined or in `CHILD_BUDGET_AGENT_STATES`, and return `spawnAgentBudgetRefusal`. |
| 2 | `packages/sdk/src/orchestration/state.ts` | Update literal `MAX_SUB_AGENTS` from `50` to `100` (kept as a literal, not imported from `child-budget.ts`, so freezing `1.0.88` stays replay-safe). |
| 3 | `packages/sdk/src/orchestration/agents.ts` | Update the literal refusal template in `handleSubAgentAction` to match `spawnAgentBudgetRefusal` byte for byte (kept as a literal for freeze replay safety, pinned by unit test). |
| 4 | `packages/sdk/src/workflow/session-definitions.ts` | Import `childBudgetWords` from `../child-budget.js`. Update the comment above `WORKFLOW_START_MAX_RUNNING_CHILDREN` and replace the duplicated refusal string in `requireWorkflowStartLimits` with `` `${childBudgetWords(running, WORKFLOW_START_MAX_RUNNING_CHILDREN)} Nothing was started.` ``. |
| 5 | `packages/sdk/src/session-proxy.ts` | Update the comment above `spawnAgentAdmission` to describe non-ended sub-agents and active Workflows. In the `spawnAgent` catch block, format `CHILD_LIMIT` errors (when `!createdChildSessionId`) with ` — ` so a concurrent-race refusal matches `spawnAgentBudgetRefusal` byte for byte. |
| 6 | `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md` and `workflow-patterns/SKILL.md` | Update `50 running sub-agents and active Workflows` to `100 sub-agents that have not ended (idle ones included) and active Workflows`, and `max 50` to `max 100`. Keep both files within the 8 KiB skill byte budget. |
| 7 | `docs/user-guide/workflows.md`, `docs/architecture/system.md`, `docs/architecture/orchestration/design.md` | Update all live references from `50` and "running sub-agents" to `100` and non-ended sub-agents (idle ones included) plus active Workflows. Do not edit `CHANGELOG.md`. |
| 8 | Existing tests (6 files under `existing-test-edit`) | Update hardcoded `50`/`49`, `CHILD_BUDGET_AGENT_STATES`, `idle` expectation, stale comments/titles, and refusal regexes in `workflow-child-budget.test.mjs`, `workflow-scripts-gate.test.mjs`, `child-lifecycle-parent-view.test.js`, `workflow-start-limits.test.js`, `workflow-child-spawn-store.test.js`, and `workflow-start-review.test.js`. |
| 9 | New regression tests (2 files, written RED before Steps 1–7) | Add `packages/sdk/test/unit/spawn-agent-child-budget.test.mjs` and `packages/sdk/test/local/spawn-agent-child-budget.test.js`. Cover 100 idle children, all non-ended and ended states, undefined fallback status, and over-100 recovery. Verify refusal parity, replay-safety literal pins, `session-proxy` `CHILD_LIMIT` catch formatting, and frozen `1.0.87`. |

## Detailed Function Changes

### `packages/sdk/src/child-budget.ts`

```ts
export const WORKFLOW_CHILD_BUDGET_MAX = 100;

export const CHILD_BUDGET_AGENT_STATES: readonly string[] = [
    "pending",
    "running",
    "waiting",
    "idle",
    "input_required",
    "error",
];

export function childBudgetWords(count: number, max: number = WORKFLOW_CHILD_BUDGET_MAX): string {
    return `This session already has ${count} sub-agents and active Workflows that have not ended, idle ones included (max ${max}). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.`;
}

export function spawnAgentBudgetRefusal(count: number, max: number = WORKFLOW_CHILD_BUDGET_MAX): string {
    return `[SYSTEM: spawn_agent failed — ${childBudgetWords(count, max)}]`;
}
```

In `spawnAgentAdmission`:
- When `budgeted` is `true`, call `input.countBudgetChildren!(input.parentSessionId)`.
- When `budgeted` is `false`, filter `await input.directChildren()` to `!child.isSystem` and `child.status === undefined || CHILD_BUDGET_AGENT_STATES.includes(child.status)`.
- When `count >= input.max`, set `refusal` to `spawnAgentBudgetRefusal(count, input.max)`.

### `packages/sdk/src/orchestration/state.ts` and `agents.ts`

- `state.ts` exports literal `MAX_SUB_AGENTS = 100` (no `../child-budget.js` import).
- `agents.ts` keeps the literal refusal text matching `spawnAgentBudgetRefusal(activeCount, MAX_SUB_AGENTS)` inside `handleSubAgentAction` (no `../child-budget.js` import).
- Unit test `spawn-agent-child-budget.test.mjs` asserts both the absence of `child-budget` imports in `orchestration/` and exact parity with `WORKFLOW_CHILD_BUDGET_MAX` and `spawnAgentBudgetRefusal`.
- Zero files under `packages/sdk/src/orchestration_1_0_87/` or earlier frozen directories are modified.

### `packages/sdk/src/workflow/session-definitions.ts` and `session-proxy.ts`

- `requireWorkflowStartLimits` formats `CHILD_LIMIT` with `${childBudgetWords(running, WORKFLOW_START_MAX_RUNNING_CHILDREN)} Nothing was started.`, matching `SessionDefinitionStore.requireChildBudgetLocked`.
- `session-proxy.ts` keeps `details: { running, max }` on `CHILD_LIMIT` errors unchanged and formats an atomic `CHILD_LIMIT` refusal from `createSession` as `[SYSTEM: spawn_agent failed — ${err.message}]`.

## Source References

| File | Current Anchor | Commit |
|---|---|---|
| `packages/sdk/src/child-budget.ts` | `packages/sdk/src/child-budget.ts:15-81` | `c04e176c4` |
| `packages/sdk/src/orchestration/state.ts` | `packages/sdk/src/orchestration/state.ts:581` | `c04e176c4` |
| `packages/sdk/src/orchestration/agents.ts` | `packages/sdk/src/orchestration/agents.ts:866-876` | `c04e176c4` |
| `packages/sdk/src/workflow/session-definitions.ts` | `packages/sdk/src/workflow/session-definitions.ts:69-107` | `c04e176c4` |
| `packages/sdk/src/session-proxy.ts` | `packages/sdk/src/session-proxy.ts:4036-4042`, `packages/sdk/src/session-proxy.ts:4355-4358` | `c04e176c4` |
| `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md` | `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md:79-81` | `c04e176c4` |
| `packages/sdk/plugins/workflow/skills/workflow-patterns/SKILL.md` | `packages/sdk/plugins/workflow/skills/workflow-patterns/SKILL.md:172` | `c04e176c4` |
| `docs/user-guide/workflows.md` | `docs/user-guide/workflows.md:334`, `docs/user-guide/workflows.md:550`, `docs/user-guide/workflows.md:885` | `c04e176c4` |
| `docs/architecture/system.md` | `docs/architecture/system.md:740`, `docs/architecture/system.md:922` | `c04e176c4` |
| `docs/architecture/orchestration/design.md` | `docs/architecture/orchestration/design.md:751` | `c04e176c4` |
