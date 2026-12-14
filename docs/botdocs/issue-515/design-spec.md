# Design Spec: Issue #515 — Unified 100-Child Limit Across Orchestration and In-Turn Paths

- **Status:** Draft
- **Issue:** [microsoft/PilotSwarm#515](https://github.com/microsoft/PilotSwarm/issues/515)
- **Stacked Base:** PR #511 (`waldemort/issue-193-session-delete-reports-session-deleted-e` at `ab5b5fc13`, with `origin/main` `e72cfe00e` merged at `c04e176c4`)
- **Orchestration Version:** `1.0.88` (unreleased; updated in place; frozen `1.0.87` and earlier are untouched)

## Summary

A parent session can exceed its sub-agent limit when children sit idle, because the in-turn path counts only pending and running children. Normal deployments always run spawns in-turn, so idle children bypass the cap while the orchestration path uses a different rule. This change raises the shared limit from 50 to 100, counts every non-ended child on both paths, and unifies the refusal message.

## Background

A parent session spawns durable sub-agents with `spawn_agent` and starts Workflows with Workflow `Start`. Both operations share one per-parent child budget so a single session cannot create unbounded live child sessions. Two paths enforce that budget. The in-turn bridge runs inside `runTurn` on every worker. The orchestration path runs only when a turn returns a `spawn_agent` action without a bridge.

| Name | Meaning |
|---|---|
| `WORKFLOW_CHILD_BUDGET_MAX` | Shared maximum number of counted children per parent session (50 today; 100 after this change). |
| `CHILD_BUDGET_AGENT_STATES` | Sub-agent CMS `state` values that count toward the budget. |
| `spawnAgentAdmission` | In-turn helper that checks the parent's child count before creating a sub-agent. |
| `handleSubAgentAction` | Orchestration handler that checks `state.subAgents` before creating a sub-agent. |
| `childBudgetWords` | Shared helper that formats the `CHILD_LIMIT` refusal text. |

## Repro

Consider a parent session `P` running on a normal worker with a PostgreSQL catalog. `P` spawns 100 durable sub-agents that finish one short task each and stay alive in state `idle`.

| Step | What happens | Count seen by in-turn path | Count seen by orchestration path |
|---|---|---|---|
| 1 | `P` spawns 100 sub-agents that each finish one turn and go `idle`. | 0 | 100 |
| 2 | `P` calls `spawn_agent` for child 101 inside a turn. | 0 | not reached |
| 3 | `spawnAgentAdmission` runs `childBudgetCountSql`, which matches only `pending` and `running`. | 0 (allowed) | not reached |
| 4 | `createSession` runs `requireChildBudgetLocked` with the same SQL filter. | 0 (allowed) | not reached |
| 5 | Child 101 is created even though 100 non-ended sub-agents already exist. | 1 (wrong: accepted) | would refuse at 50 |

The caller observes that `spawn_agent` succeeds with 100 idle children already open. If the same parent ever hit the orchestration path instead, it would be refused with a different message and count.

## Why it happens

Two constants and two counting rules drifted apart in 0.8.25.

1. The orchestration path counts every tracked child whose status is not terminal (`completed`, `failed`, or `cancelled`). That includes `running`, `waiting`, `idle`, and `input_required`.
2. The in-turn path and the atomic catalog creation check both use `childBudgetCountSql`, which filters sub-agents by `CHILD_BUDGET_AGENT_STATES = ["pending", "running"]`. Every `idle`, `waiting`, `input_required`, or `error` sub-agent is excluded.
3. The catalog-less fallback inside `spawnAgentAdmission` filters `directChildren` by `child.status === "running"`, which excludes `pending`, `idle`, `waiting`, `input_required`, and `error`.
4. Three separate strings format the refusal: `handleSubAgentAction`, `spawnAgentAdmission`, and `childBudgetWords` (plus a fourth duplicate string in `requireWorkflowStartLimits`).
5. `WORKFLOW_START_MAX_RUNNING_CHILDREN` and `session-proxy.ts` already alias `WORKFLOW_CHILD_BUDGET_MAX`, while `orchestration/state.ts` defines its own literal `MAX_SUB_AGENTS = 50`.

Exact file and line citations appear in the Source References table at the bottom.

## The fix

Raise `WORKFLOW_CHILD_BUDGET_MAX` to `100` and update `MAX_SUB_AGENTS` to literal `100` in orchestration `1.0.88`. Count every non-ended sub-agent state (`pending`, `running`, `waiting`, `idle`, `input_required`, `error`) plus every active or claimed Workflow on every path. Format every refusal identically through `childBudgetWords`, `spawnAgentBudgetRefusal`, and matching literal text in orchestration `1.0.88` (pinned by unit test so freezing `1.0.88` stays replay-safe).

### Same repro with the fix

| Step | What happens | Count seen by in-turn path | Count seen by orchestration path |
|---|---|---|---|
| 1 | `P` spawns 100 sub-agents that each finish one turn and go `idle`. | 100 | 100 |
| 2 | `P` calls `spawn_agent` for child 101 inside a turn. | 100 | 100 (same rule) |
| 3 | **Differs:** `spawnAgentAdmission` runs `childBudgetCountSql`, which now includes `idle`. | 100 (refused) | 100 (refused) |
| 4 | `spawn_agent` returns `[SYSTEM: spawn_agent failed — This session already has 100 sub-agents and active Workflows that have not ended, idle ones included (max 100). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.]`. | 100 | 100 |
| 5 | No child session row is created. Both paths give the same answer and exact text. | 100 (right) | 100 (right) |

### Second path: parent already over 100 on upgrade

Suppose a long-lived parent `P` already holds 137 non-ended idle children when a deployment upgrades to this build.

| Step | What happens | Non-ended child count | Caller result |
|---|---|---|---|
| 1 | Deployment upgrades. Existing 137 idle children stay untouched and continue working normally. | 137 | no interruption |
| 2 | `P` calls `spawn_agent` in-turn or starts a Workflow. | 137 | `spawn_agent` returns the `[SYSTEM: spawn_agent failed — ...]` text; Workflow `Start` and atomic creation throw `CHILD_LIMIT` naming `137` and `(max 100)`. |
| 3 | `P` (or the user) completes, cancels, or deletes 38 finished children. | 99 | slots freed |
| 4 | `P` calls `spawn_agent` or starts a Workflow again. | 100 | accepted |

### Unified refusal text and shared Workflow budget

`WORKFLOW_START_MAX_RUNNING_CHILDREN` in `session-definitions.ts` is an alias of `WORKFLOW_CHILD_BUDGET_MAX`. `session-proxy.ts` sets `MAX_SUB_AGENTS = WORKFLOW_CHILD_BUDGET_MAX` for both in-turn admission and `spawnChildSession`. Workflow `Start` and `spawn_agent` therefore share the exact same limit of 100.

| Path | Refusal text |
|---|---|
| `spawnAgentAdmission` (catalog or fallback) | `[SYSTEM: spawn_agent failed — This session already has <N> sub-agents and active Workflows that have not ended, idle ones included (max <M>). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.]` |
| `handleSubAgentAction` (orchestration `1.0.88`) | Identical literal text, pinned against `spawnAgentBudgetRefusal` in `spawn-agent-child-budget.test.mjs`. |
| `PgSessionCatalog.requireChildBudgetLocked` | `This session already has <N> sub-agents and active Workflows that have not ended, idle ones included (max <M>). Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.` (error code `CHILD_LIMIT`). |
| `requireWorkflowStartLimits` and `SessionDefinitionStore.requireChildBudgetLocked` | Same `childBudgetWords` sentence followed by ` Nothing was started.` (error code `CHILD_LIMIT`). |

## What the fix does not cover

| Case | Behavior and concrete example |
|---|---|
| Frozen orchestration `1.0.87` and earlier | Frozen versions stay byte-identical and keep `MAX_SUB_AGENTS = 50` until an instance continues as new onto `1.0.88`. On normal workers, the in-turn bridge already runs the updated 100-child rule. |
| System, service, and soft-deleted sessions | System agents (`is_system = TRUE`), service sessions such as Workflow test benches (`service_kind IS NOT NULL`), and soft-deleted rows (`deleted_at IS NOT NULL`) never count. |
| Ended Workflows | Workflows whose live run ended (`completed`, `failed`, `cancelled`, `stopped`) do not count. Only live runs in `admitted`, `running`, or `paused` and un-admitted claims with a non-deleted definition count. |
| Child in `error` state after retry exhaustion | In `1.0.88`, retry exhaustion leaves CMS `state = 'error'` and tells the parent `type=failed ... state=failed`. The parent remembers that child as `failed`, so its own count leaves the child out while the child is parked. The session catalog counts the child. On the orchestration path the creation then refuses the spawn, and the parent answers with the same `spawnAgentBudgetRefusal` words as the in-turn path. When the child gets a prompt and works again, the next listing replaces the remembered `failed`, and the parent's own count holds the child again. Test: `packages/sdk/test/local/retry-exhausted-child-parent.test.js`. |
| Workflow sessions as parents | Agent-step sessions are children of their Workflow session (`parent_session_id = workflowSessionId`), and `spawn` steps count `runningChildren(workflowSessionId)`. A `session: continue` agent step stays `idle` until the run ends, so it now counts toward the Workflow's 100-child cap. The cap doubled from 50 to 100. This only restricts Workflows holding over 50 idle continued agent sessions plus child Workflows totaling 100 or more. |
| `list_sessions` row limit | `list_sessions` caps results at `limit <= 100`. For parents holding more than 100 children, use `check_agents` or the operator SQL query below. |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Count only `pending` and `running` everywhere | Owner directed keeping the 0.8.25 intent: idle children stay alive and must count until closed. |
| Add a flag, env var, or config knob for the cap | Owner values forbid adding new primitives when a fixed limit at the right layer solves the problem. |
| Open orchestration `1.0.89` | Base branch PR #511 already opened unreleased `1.0.88` and froze `1.0.87`. Updating `1.0.88` in place avoids an extra unused version. |
| Import `WORKFLOW_CHILD_BUDGET_MAX` or `spawnAgentBudgetRefusal` inside `orchestration/` | If `1.0.88` is later frozen, importing mutable shared constants would allow future edits to alter replayed history. Keeping literals in `orchestration/` plus a unit parity pin keeps freezes replay-safe. |
| Use `c.state NOT IN (...)` without updating `CHILD_BUDGET_AGENT_STATES` | Leaves the exported `CHILD_BUDGET_AGENT_STATES` constant out of sync with SQL and the catalog-less fallback. |

## Compatibility and risks

### Stacked branch

This branch stacks on PR #511 (`waldemort/issue-193-session-delete-reports-session-deleted-e`) with `origin/main` merged in. PR #511 freezes `1.0.87` and opens `1.0.88`. This PR modifies `1.0.88` in place and leaves every frozen version untouched.

### Upgrade note

Upgrading from 0.8.25 raises the cap from 50 to 100. The in-turn path now counts every non-ended sub-agent, including `idle`, `waiting`, `input_required`, and `error`. Existing children are never stopped or deleted on upgrade. A parent already holding 100 or more non-ended children is refused on its next spawn or Workflow `Start`. It must close enough children to drop below 100 first. Workflow sessions acting as parents now also count their idle `session: continue` agent-step sessions against the 100-child cap.

### How a person sees the count

No new tool or flag is needed. Three existing surfaces show the count before and after upgrade:

1. **Operator pre-upgrade SQL check (PostgreSQL CMS):** this is `childBudgetCountSql` grouped by `parent_session_id`. It uses the default CMS schema `copilot_sessions` (`DEFAULT_CMS_SCHEMA`). Substitute your configured `PILOTSWARM_CMS_SCHEMA` if overridden; Workflow tables live in the same schema.

```sql
SELECT c.parent_session_id, count(*)::int AS active_children
FROM copilot_sessions.sessions c
WHERE c.parent_session_id IS NOT NULL
  AND c.deleted_at IS NULL
  AND c.is_system IS NOT TRUE
  AND c.service_kind IS NULL
  AND (
    (c.session_kind IS DISTINCT FROM 'workflow'
      AND c.state IN ('pending', 'running', 'waiting', 'idle', 'input_required', 'error'))
    OR (c.session_kind = 'workflow' AND (
      EXISTS (
        SELECT 1 FROM copilot_sessions.workflow_runs r
        WHERE r.workflow_session_id = c.session_id
          AND r.mode = 'live'
          AND r.status IN ('admitted', 'running', 'paused')
      )
      OR (c.creation_config -> 'workflow' ? 'sessionPin'
          AND NOT EXISTS (SELECT 1 FROM copilot_sessions.workflow_runs r WHERE r.workflow_session_id = c.session_id)
          AND NOT EXISTS (
            SELECT 1 FROM copilot_sessions.session_workflow_definitions sd
            WHERE sd.definition_id = c.creation_config -> 'workflow' -> 'sessionPin' ->> 'definitionId'
              AND sd.deleted_at IS NOT NULL
          ))
    ))
  )
GROUP BY c.parent_session_id
HAVING count(*) >= 100
ORDER BY active_children DESC;
```

2. **Inside a session:** call `check_agents` with `full: true` to list every direct sub-agent and its status without a 100-row cap, or call `list_sessions(parent_session_id="<parent-id>", include_children=true, limit=100)`.
3. **Portal, MCP, and SDK:** open the parent's session tree in the Portal, call MCP `list_agents(parent_session_id="<parent-id>")`, or filter `mgmt.listSessions()` by `parentSessionId` and non-ended status.

### Release note plan

Per batch rules, `CHANGELOG.md` is not edited in this PR. The proposed changelog entry goes in `implementation-report.md` during publish. It covers the 100-child limit, the unified non-ended rule on all paths, the upgrade note, and the 0.8.25 wording correction.

### Formal verification check

No existing TLA+ model in `docs/formal/` covers `child-budget.ts`, `spawnAgentAdmission`, or the `MAX_SUB_AGENTS` check in `handleSubAgentAction`. This change updates only the limit constant, state set, and refusal string; it does not alter transaction locks, lock ordering, or orchestration yield sequences.

## Rules relaxed for this change

| Rule | Why needed | Exact files, values, and assertions touched | Owner approval |
|---|---|---|---|
| `orchestration-version` | Orchestration `1.0.88` must raise `MAX_SUB_AGENTS` from 50 to 100 and align its refusal text with `child-budget.ts`. | `packages/sdk/src/orchestration/state.ts` (literal `MAX_SUB_AGENTS`: `50` -> `100`); `packages/sdk/src/orchestration/agents.ts` (literal refusal text matching `spawnAgentBudgetRefusal`). Both stay literals for freeze replay safety. All frozen versions (`1.0.87` and earlier) are untouched. | Affan Dar (2026-12-12 21:09 PST): change unreleased `1.0.88` in place from base PR #511; do not open a new version. |
| `existing-test-edit` | Six existing test files assert or document the old limit `50`, the old `["pending", "running"]` filter, or the old refusal wording. | `packages/sdk/test/unit/workflow-child-budget.test.mjs` (`50`->`100`, `49`->`99`, `CHILD_BUDGET_AGENT_STATES`, refusal text, fallback count); `packages/sdk/test/unit/workflow-scripts-gate.test.mjs` (`50`->`100`, `49`->`99`, test title, refusal regex); `packages/sdk/test/local/child-lifecycle-parent-view.test.js` (`49/50`->`99/100`, `MAX_SUB_AGENTS` `50`->`100`, refusal regex); `packages/sdk/test/local/workflow-start-limits.test.js` (header comment, `idle` counted, `49/50`->`99/100`, refusal regex); `packages/sdk/test/local/workflow-child-spawn-store.test.js` (header comment, `50`->`100`); `packages/sdk/test/local/workflow-start-review.test.js` (header, title, and comments `49/50`->`99/100`). | Affan Dar (2026-12-12 21:09 PST): edit existing tests asserting `50`, old refusal text, or pending/running-only count. |
| `documented-limit` | Docs and workflow skills state the old cap `50` and old "running only" wording. | `docs/user-guide/workflows.md` (50->100, non-ended rule); `docs/architecture/system.md` (50->100); `docs/architecture/orchestration/design.md` (`MAX_SUB_AGENTS = 50`->`100`); `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md` (50->100, non-ended rule); `packages/sdk/plugins/workflow/skills/workflow-patterns/SKILL.md` (`max 50`->`max 100`). Proposed changelog entry goes in `implementation-report.md` (not `CHANGELOG.md`). | Affan Dar (2026-12-12 21:09 PST): update every documented place from 50 to 100 and the one rule. |

## Source References

| Claim | File and Line | Commit |
|---|---|---|
| Shared budget constant, state list, SQL, refusal text, and `spawnAgentAdmission` | `packages/sdk/src/child-budget.ts:15-81` | `c04e176c4` |
| Default CMS schema `copilot_sessions` and `PILOTSWARM_CMS_SCHEMA` | `packages/sdk/src/storage-config.ts:6`, `packages/sdk/src/storage-config.ts:205` | `c04e176c4` |
| Orchestration `1.0.88` `MAX_SUB_AGENTS` constant | `packages/sdk/src/orchestration/state.ts:581` | `c04e176c4` |
| Orchestration `1.0.88` `handleSubAgentAction` cap check and refusal | `packages/sdk/src/orchestration/agents.ts:866-876` | `c04e176c4` |
| Orchestration `1.0.88` `isSubAgentTerminalStatus` | `packages/sdk/src/orchestration/agents.ts:30-32` | `c04e176c4` |
| Frozen `1.0.87` cap check (untouched) | `packages/sdk/src/orchestration_1_0_87/agents.ts:835-840` | `c04e176c4` |
| In-turn bridge `MAX_SUB_AGENTS` alias and `spawnAgentAdmission` call | `packages/sdk/src/session-proxy.ts:2099`, `packages/sdk/src/session-proxy.ts:4038-4041`, `packages/sdk/src/session-proxy.ts:4251`, `packages/sdk/src/session-proxy.ts:4356`, `packages/sdk/src/session-proxy.ts:7237` | `c04e176c4` |
| Atomic catalog budget check under parent lock | `packages/sdk/src/cms.ts:1851-1869`, `packages/sdk/src/cms.ts:2000-2014` | `c04e176c4` |
| Workflow `Start` alias and pre-check | `packages/sdk/src/workflow/session-definitions.ts:69`, `packages/sdk/src/workflow/session-definitions.ts:99-106` | `c04e176c4` |
| Workflow `Start` atomic claim check and ended-state definition | `packages/sdk/src/workflow/session-definition-store.ts:181`, `packages/sdk/src/workflow/session-definition-store.ts:544-565` | `c04e176c4` |
| All nine `PilotSwarmSessionStatus` values | `packages/sdk/src/types.ts:1105-1114` | `c04e176c4` |
| `check_agents` and `list_sessions` inspection paths | `packages/sdk/src/session-proxy.ts:4599-4650`, `packages/app/mcp/src/tools/agents.ts:14-60` | `c04e176c4` |
| Existing prompts already stating idle children count | `packages/sdk/plugins/system/prompts/base-v2.md:66`, `packages/sdk/plugins/system/agents/default.agent.md:53`, `packages/sdk/src/managed-session.ts:3688` | `c04e176c4` |
