# Unlimited Workflow Runs and Bounded Engine History

| | |
|---|---|
| Status | IMPLEMENTED |
| Scope | `limits.maxNodeExecutions: unlimited`, bounded Duroxide and PostgreSQL history inside `workflow.plan`, migrations `0118` and `0120`, and stale-delivery fencing |

Every finite PilotSwarm Workflow run stops with `limit_exceeded` after at most 10,000 state visits. Long-running background daemons such as periodic cleanup Workflows cannot loop indefinitely in one run under that ceiling. This proposal adds `limits: { maxNodeExecutions: unlimited }`, leaves controller `1.3.0` untouched, and bounds Duroxide and PostgreSQL history inside `workflow.plan`.

---

## Background and Layering

A Workflow runs a compiled state graph inside one Duroxide controller orchestration backed by PostgreSQL catalog tables. Six terms cover everything this design changes.

| Term | Meaning |
|---|---|
| `limits.maxNodeExecutions` | Run-wide state visit cap. Defaults to `1,000`, caps finite integers at `10,000`, and accepts `unlimited` on allowed state graphs. |
| Allowed `unlimited` states | `script`, `wait`, `decision`, `messaging` (`send`), `messaging` (`receive`), and `terminal`. Other state types fail at compile time. |
| Controller execution | One Duroxide execution of `workflowController_1_3_0`. It calls `workflow.plan` once at start and continues as new every 25 admissions or 50 idle waits. |
| Helper instance | Short-lived Duroxide instance (`wfx-<id>` or `wfs-<id>`) started for one `script`, `decision`, or `send` visit. |
| Protected visit | A row in `workflow_node_executions` kept by the 500-row window, latest state output, receive wait anchor, 24-hour inbox horizon, or outbox state. |
| Pruned ordinal floor | Per-`(scopeId, nodeId)` map (`pruned_ordinal_floors`) recording the highest deleted `ordinal` so delayed duplicate admissions fail closed without re-inserting. |

```mermaid
flowchart TB
    YAML["Workflow YAML: maxNodeExecutions unlimited"] --> COMP["Compiler: allow script, wait, decision, send, receive, terminal"]
    COMP --> CTRL["Unchanged Controller 1.3.0: calls workflow.plan once per execution"]
    CTRL -->|"start and every continue-as-new"| PLAN["Activity workflow.plan: returns MAX_SAFE_INTEGER for live, 10000 for test"]
    PLAN -->|"live unlimited run: try/catch prune"| P1["Phase 1: deleteInstanceBulk on wfx-/wfs- and pruneExecutions keepLast 2"]
    P1 --> DX[("Duroxide Store: ps_duroxide")]
    P1 -->|"clearedIds"| P2["Phase 2: locked tx deletes Eligible intersect clearedIds, bumps ordinal floor"]
    P2 --> CMS[("Catalog Store: workflow_* and session_events")]
    CMS --> SURF["Read Surfaces: read_workflow, Portal rewind, rerun_from"]
```

---

## Traced Example: A 10-Second Loop Reaching Step 10,001

### Before the Change

A background cleanup Workflow starts at `00:00:00` elapsed time. Each round waits 10 seconds in `sleep`, then runs one `pass` script visit, with an exit route to `retire`. Each round uses 2 visits (12 visits per minute).

| Step | Elapsed | Total visits | What happens |
|---|---|---|---|
| 1 | `00:00:00` | 1 | Controller `1.3.0` calls `workflow.plan` (`maxNodeExecutions: 1000`) and admits `sleep` visit 1. |
| 2 | `00:00:10` | 2 | `sleep` elapses. Controller admits `pass` visit 1 and starts Duroxide helper `wfx-1`. |
| 3 | `01:23:20` | 1,000 | Default limit reached after 83 minutes. Run fails with `limit_exceeded`. |
| 4 | `13:53:10` | 10,000 | Even with `maxNodeExecutions: 10000`, the run finishes visit 5,000 of `pass`. |
| 5 | `13:53:10` | 10,000 | Controller sees `steps >= 10000` before `sleep` visit 5,001 and fails with `limit_exceeded`. |

At step 10,000, PostgreSQL holds 10,000 `workflow_node_executions` rows, 30,000 `session_events` rows, 400 controller executions, and 5,000 `wfx-*` helper instances.

### With Unlimited Runs

The definition sets `limits: { maxNodeExecutions: unlimited }`, keeps terminal `retire`, and omits `maxVisits` on `sleep` and `pass`.

| Step | Elapsed | Total visits | What happens |
|---|---|---|---|
| 1 | `00:00:00` | 1..500 | `workflow.plan` returns `Number.MAX_SAFE_INTEGER`. Visits 1..500 fit in the 500-row window, so prune deletes nothing. |
| 2 | `00:43:40` | 525 | Execution 21 finishes 25 admissions (`steps = 525`) and calls `continueAsNewVersioned` on `1.3.0`. |
| 3 | `00:43:40` | 525 | Execution 22 starts and calls `workflow.plan`. Phase 1 clears `wfx-*` for visits 1..25 and trims controller executions to 2. |
| 4 | `00:43:40` | 525 | Phase 2 unlinks row 26 (`unlinked_predecessor_id` kept), deletes visits 1..25 + events, and sets floors `sleep: 13, pass: 12`. |
| 5 | `13:53:10` | 10,001 | Controller checks `10000 >= Number.MAX_SAFE_INTEGER` (`false`) and admits `sleep` visit 5,001. Steady state stays at 500..525 rows. |

```mermaid
sequenceDiagram
    participant C1 as Controller 1.3.0 Exec 21
    participant C2 as Controller 1.3.0 Exec 22
    participant P as Activity workflow.plan
    participant DX as Duroxide 0.2.4
    participant DB as Catalog PostgreSQL
    Note over C1: Finishes steps 501..525 (admittedThisExecution = 25)
    C1->>C2: continueAsNewVersioned(state, "1.3.0")
    C2->>P: schedule workflow.plan(runId, irSha256)
    P->>DB: lock-free H2 pre-check + read up to 200 completed candidates outside 500-row window
    P->>DX: 10s budget: deleteInstanceBulk(wfx-*/wfs-*) + verify NotFound -> union with helper-free rows as clearedIds
    P->>DX: pruneExecutions(controllerInstanceId, keepLast 2)
    P->>DB: lock session + run, save unlinked_predecessor_id, delete Eligible intersect clearedIds, advance pruned_ordinal_floors
    P-->>C2: ControllerPlan { maxNodeExecutions: 9007199254740991 }
    C2->>DB: workflow.enter(step 526, ordinal 263)
```

---

## Engine Design Rules

### 1. Syntax, Allowed State Types, Compiler Validation, and Stored IR

A definition requests an endless run with `limits: { maxNodeExecutions: unlimited }`. Omitting `limits` or `limits.maxNodeExecutions` keeps the default of `1,000`. Finite integers keep the `1` to `10,000` range. Invalid values still fail with `WORKFLOW_FIELD_INVALID` at `limits.maxNodeExecutions`.

The compiler diagnostic begins with `"maxNodeExecutions must be 'unlimited' or an integer from 1 to 10000."` and keeps `"every state visit counts, including waits, branches and terminals"`. Existing compiler tests pass without edits.

Every Workflow definition (user, agent, and system package) may set `maxNodeExecutions: unlimited` when its states use only `script`, `wait`, `decision`, `messaging` (`mode: "send"`), `messaging` (`mode: "receive"`), and `terminal`. `compileWorkflow` refuses `parallel`, `agent`, `spawn`, `approval`, and `messaging` (`mode: "request"`) states in an `unlimited` graph with `WORKFLOW_FIELD_INVALID`:
- Path: `states.<id>.mode` for `messaging` `request`, or `states.<id>.type` otherwise.
- Message: `"state '<id>' uses <kind>, which is not supported when limits.maxNodeExecutions is 'unlimited'; allowed types are script, wait, decision, messaging send, messaging receive and terminal."`

`parseWorkflowIr` enforces the same state-type gate and accepts `"unlimited"` alongside finite integers. Refusing those five types prevents parallel admission bursts and removes unprunable `workflow_requests`, `workflow_approvals`, `workflow_agent_invocations`, and child-Workflow rows.

Per-state `maxVisits` keeps `STATE_MAX_VISITS = 10,000` (endless states omit `maxVisits`). Outer terminal-path validation (`WORKFLOW_NO_TERMINAL_PATH`) stays unchanged: every reachable state keeps a route to a `terminal` state.

In draft dry-run tests (`workflow_definition` `operation: "test"`), virtual waits advance in zero wall time. `workflow.plan` caps `ControllerPlan.maxNodeExecutions` at `10,000` when `run.mode === "test"`, preventing multi-minute dry-run hangs.

| Field or Mode | Accepted Values | Runtime Effect |
|---|---|---|
| `limits.maxNodeExecutions` omitted | Defaults to `1,000` | Finite run; fails with `limit_exceeded` at visit `1,001`; zero rows pruned. |
| `limits.maxNodeExecutions: 1..10000` | Integer `1..10,000` | Finite run; fails with `limit_exceeded` past budget; zero rows pruned. |
| `unlimited` + `parallel`/`agent`/`spawn`/`approval`/`request` | Refused at compile and IR load | `WORKFLOW_FIELD_INVALID`; keeps bounded-storage guarantee intact. |
| `limits.maxNodeExecutions: unlimited` (live) | Literal `"unlimited"` | `workflow.plan` returns `Number.MAX_SAFE_INTEGER` and prunes past `500` visits. |
| `limits.maxNodeExecutions: unlimited` (dry-run `test`) | Literal `"unlimited"` | `workflow.plan` returns `10,000` so virtual-clock tests stay bounded. |

### 2. Zero Controller Edits: Hosting Retention Inside `workflow.plan`

`WORKFLOW_CONTROLLER_VERSION` stays `"1.3.0"`, no `controller_1_3_0/` frozen copy is created, `controller-features.ts` is unchanged, and zero files under `packages/sdk/src/workflow/controller/` are edited.

Every registered controller (`1.0.0` through `1.3.0`) calls `workflow.plan` once at the start of every Duroxide execution. Each controller checks `typeof plan.maxNodeExecutions === "number"` in `parsePlan` and compares `state.steps >= plan.maxNodeExecutions` before admission. Mapping `"unlimited"` to `Number.MAX_SAFE_INTEGER` (2^53 - 1) and running retention inside `workflow.plan` provides three guarantees:
1. Every recorded controller history (`1.0.0`–`1.3.0`, including pass-over fixtures) replays identically by construction.
2. Zero existing test lines change across the repository, including all `"1.3.0"` controller version-pin assertions.
3. Rolling back a Worker build fails only `unlimited` runs (in `parseWorkflowIr`) rather than stranding finite runs on a newer controller version.

### 3. Duroxide History and Helper Bounds

With `parallel` refused on `unlimited` graphs, the controller has one root cursor. Active Duroxide replay history per execution stays bounded by existing continue-as-new triggers in `controlRun`:
- `admittedThisExecution >= WORKFLOW_ADMISSIONS_PER_EXECUTION` (`25`), checked after collecting and routing the root cursor.
- `idleWaits >= WORKFLOW_IDLE_WAITS_PER_EXECUTION` (`50`), checked after any command-less wake or backstop timer race.

`ControllerInput.state` stays `O(1)` across `continueAsNewVersioned`: `cursors` has 1 entry, `ordinals` has at most `WORKFLOW_MAX_NODES` (`100`) `"root/<stateId>"` keys, and `carry` snapshots live in PostgreSQL.

Two Duroxide and store bounds complete the runtime:
1. **Duroxide `0.2.4` pruning APIs** (`duroxide@0.2.4`, Rust runtime `0.1.32`). `duroxideClient.deleteInstanceBulk({ instanceIds })` deletes only terminal instances in `instanceIds`, leaves `Running` instances untouched, and ignores `NotFound` IDs without error. `duroxideClient.pruneExecutions(controllerInstanceId, { keepLast: 2 })` deletes completed executions older than the newest `2` on a live `Running` controller instance.
2. **Inbox scan-cap removal**. `findEligibleReceiveMessageIn` replaces `maxScan = WORKFLOW_INBOX_LIMITS.maxUnconsumed + WORKFLOW_MAX_NODE_EXECUTIONS` with `seq > lastSeq` paging until an empty page. `endWorkflowContinuedSessions` also drops its hardcoded `10,000` limit via distinct `child_session_id` lookup.

### 4. Store Growth, 6-Rule Protected Set, Prune Phases, and Stale-Delivery Fence

One iteration of `wait` (10 s) + `script` (1 `callTool` on the Worker host, no KV change) writes the following rows:

| Store / Table | SQL per iteration | Net live growth without pruning |
|---|---|---|
| `workflow_node_executions` | 2 `INSERT`, 3 `UPDATE` | +2 rows (~1.1–1.5 KiB; +`carry_snapshot` <= 64 KiB if `carry` used) |
| `session_events` | 6 `INSERT` (`2x state_started`, `2x state_completed`, `tool_call_*`) | +6 rows (~2.1–3.5 KiB) |
| `sessions` | 4 `UPDATE` (`last_active_at`, `updated_at`) | 0 rows (MVCC dead tuples reclaimed by autovacuum) |
| `workflow_runs` / `kv_revisions` / `operations` | 0 writes (+1 row/update per `set_vars` or external command) | 0 rows |
| `workflow_inbox` / `workflow_outbox` | 0 writes (+1 row per `receive` / `send`) | 0 rows |
| `managed_tool_calls` | 0 on Worker host; 1 `INSERT` + 1 `UPDATE` on managed sandbox | 0 rows on Worker host |
| `ps_duroxide.*` | +1 `wfx-*` instance, +1.08 executions, ~30 history rows | ~6.5–11 KiB |

At 8,640 iterations per day (one every 10 seconds), an unpruned run grows by ~100 MiB/day (~3 GiB/month). `packages/horizon-store` touches zero `workflow_*` tables.

#### Exact Definition of the 6-Rule Protected Set

Retention runs only on live runs with `ir.limits.maxNodeExecutions === "unlimited"`. Finite runs never prune rows. Runtime code asserts `WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS >= 2` (`500` in production). A serial graph has one root cursor, so its `pending` row and `predecessorId` row (`carry_snapshot` and catch-all predecessor) are always the newest 1–2 rows. No separate "no successor" rule is used, so superseded rare-state rows never become permanent islands.

At transaction timestamp `$at = clock_timestamp()`, a row `n` in `workflow_node_executions` is protected (never deleted) if any of six rules holds:
1. **Window and pending**: `n` is among the newest `500` rows of the run (`ORDER BY admission_seq DESC NULLS LAST, entered_at DESC, node_execution_id DESC LIMIT 500`), or `n.state = 'pending'`. Migration `0120` adds sequence `workflow_node_admission_seq` (`OWNED BY` the column), nullable `admission_seq BIGINT` with a `nextval` default for new rows, and index `workflow_node_executions_by_run_admission (run_id, admission_seq DESC NULLS LAST)`. Pre-0120 rows keep `admission_seq IS NULL` and fall back to `entered_at`; both prune phases use this ordering (`TLA+: Admit, AdmissionWindow`). If wall time steps backward between visits, `entered_at` ordering sorts the newest visit behind older rows and can prune the live predecessor. A monotonic sequence prevents that clock-step defect by keeping the newest admitted visits protected regardless of clock skew.
2. **Latest state output**: `n` is the highest-`ordinal` row with `state = 'completed' AND result_kind = 'business'` for `(run_id, node_id)`, preserving `${states.<id>.output}` (at most 100 rows).
3. **Receive wait anchor**: `n` is the lowest-`ordinal` row with `receive_contract IS NOT NULL AND deadline_at IS NOT NULL` for `(run_id, node_id)`, preserving `wait.totalSeconds` (at most 100 rows).
4. **24-hour inbox horizon**: `EXISTS (SELECT 1 FROM workflow_inbox m WHERE m.run_id = n.run_id AND m.consumed_by = n.node_execution_id AND m.accepted_at > $at - interval '86400 seconds')`. A message also stays, with its visit, while the send that it answers is pending in the outbox of its sender (`inboxKeptSql`). Keeping inbox rows and their `consumed_by` visits for 24 hours preserves `(workflow_session_id, sender_session_id, operation_id)` replay receipts across the `86,400 s` max TTL. It also preserves the `600 s` sender rate-limit count without nulling `consumed_by`. Unlimited runs provide a documented 24-hour input dedupe horizon (`<= 8,640` rows per sender per day).
5. **Pending or agent-intake outbox**: `EXISTS (SELECT 1 FROM workflow_outbox o WHERE o.node_execution_id = n.node_execution_id AND (o.state = 'pending' OR EXISTS (SELECT 1 FROM workflow_intake i WHERE i.exchange_id = o.exchange_id)))`, plus run-level pass-over guard `run.rerun_resume IS NOT NULL AND run.rerun_resumed_at IS NULL`. Sending to an agent session creates an immutable `workflow_intake` row that pins its visit forever. Unlimited loops should therefore send only to Workflows, as documented in `workflow-limits`.
6. **Tool interruption**: `n.winner = 'tool_changed'`. `maxVisits` does not count a visit that a changed tool interrupted, and finds these visits by their rows. Each one needs a readmission by a person or the coordinator, so they stay few.

#### Two-Phase Prune Inside `workflow.plan` with Guards `H1`, `H2`, and Durable Ordinal Floor

Inside `workflow.plan`, when `ir.limits.maxNodeExecutions === "unlimited" && run.mode === "live"`, the worker runs `pruneUnlimitedRun` inside its own `try / catch`. On any error it logs `traceWarn` and never fails `workflow.plan`. Each call caps work at `WORKFLOW_UNLIMITED_PRUNE_BATCH = 200` visits:
1. **Phase 1 — Lock-free `H2` pre-check, 10 s time budget, and helper clearance**:
   - First run a lock-free `H2` pre-check on `run`: if `!ACTIVE_RUN_STATUSES.includes(run.status)`, `run.finishedAt !== null`, `run.stop !== null`, `run.rerunFrozen === true`, or `(run.rerunResume !== null && run.rerunResumedAt === null)`, return early before touching Duroxide or PostgreSQL.
   - Bound all of Phase 1 under a 10-second wall-clock budget (`WORKFLOW_UNLIMITED_PRUNE_PHASE1_BUDGET_MS = 10_000`). On timeout, log `traceWarn` and skip Phase 2 for that execution so a slow Duroxide store never stalls `workflow.plan`.
   - Query up to `200` completed rows outside the 6-rule Protected Set (`listPrunableUnlimitedCandidates`). If empty, skip Phase 2.
   - Split candidates into helper-free candidates (`wait`, `receive`, and `terminal` rows with no `helperInstanceIdsForVisit` IDs) and helper-backed candidates (`wfx-<id>` for `script`/`decision`, `wfs-<id>` for `send`).
   - For helper-backed candidates, call `duroxideClient.deleteInstanceBulk({ instanceIds })` (falling back to `deleteInstance(id, false)` on minimal test doubles), then verify `getStatus(id).status === "NotFound"`.
   - Define `clearedIds` as the union of helper-free candidates (`wait`, `receive`, `terminal`) and helper-backed candidates whose every helper is confirmed `NotFound`. Helper-free visits enter `clearedIds` directly, while any visit with a `Running` helper is excluded.
   - Call `duroxideClient.pruneExecutions(run.controllerInstanceId, { keepLast: 2 })`.
2. **Phase 2 — Single locked PostgreSQL transaction (`pruneUnlimitedRunHistory`)**:
   - Lock `sessions` (`lockLiveSession`), then `workflow_runs` (`lockRun`).
   - **Guard `H2` (no prune after end, stop, pass-over, or rerun freeze)**: If `!ACTIVE_RUN_STATUSES.includes(run.status)`, `run.finishedAt !== null`, `run.stop !== null`, `run.rerunFrozen === true`, or `(run.rerunResume !== null && run.rerunResumedAt === null)`, commit zero deletions. Before any step re-run claims a session (`prepareRerunStart`), `store.freezeRerunSource` locks the ended source run, verifies `pruned_executions = 0`, and sets `rerun_frozen = TRUE`.
   - **Guard `H1` (delete only `Eligible ∩ clearedIds`)**: Capture `$at = clock_timestamp()`, compute current `Eligible` (`completed` rows not in the 6-rule Protected Set at `$at`), and set `del = Eligible ∩ clearedIds`. Never delete rows outside `clearedIds`.
   - **Unlink surviving predecessors while preserving original ID**: `UPDATE workflow_node_executions SET unlinked_predecessor_id = COALESCE(unlinked_predecessor_id, predecessor_id), predecessor_id = NULL WHERE predecessor_id = ANY(del) AND NOT (node_execution_id = ANY(del))`.
   - Delete child rows: `DELETE FROM workflow_test_interceptions WHERE node_execution_id = ANY(del)`; `DELETE FROM workflow_inbox WHERE run_id = $1 AND accepted_at <= $at - interval '86400 seconds'`; `DELETE FROM workflow_outbox o WHERE o.node_execution_id = ANY(del) AND o.state <> 'pending' AND NOT EXISTS (SELECT 1 FROM workflow_intake i WHERE i.exchange_id = o.exchange_id)`.
   - Delete `del` from `workflow_node_executions` (`RETURNING scope_id, node_id, ordinal`), and delete unreferenced `workflow_kv_revisions` with `revision < run.kv_revision`.
   - Delete exact per-visit `session_events`: `DELETE FROM session_events WHERE session_id = $workflowSessionId AND data ? 'nodeExecutionId' AND (data ->> 'nodeExecutionId') = ANY(del)`. Retained visits keep all events, run-level events stay intact, and state and tool-call audit events of pruned visits are deleted.
   - **Advance ordinal floor and pruned count**: Merge each deleted `(scope_id, node_id)` max `ordinal` into `workflow_runs.pruned_ordinal_floors` (`<= 100` keys) and add `|del|` to `pruned_executions`.

#### Stale-Delivery Admission Fence, Unlinked-Predecessor Check, and Prune-Race Rechecks

Without a floor, `enterNodeActivity` and `store.enterNode` use row presence (`node_execution_id`) as their idempotency receipt. After pruning, a delayed duplicate `workflow.enter` for an old visit finds no row and would `INSERT` again. Also, a redelivery to a retained row with an unlinked `predecessor_id` would throw `NONDETERMINISTIC_ADMISSION`. Four rules close these races while leaving finite runs untouched:
1. **Durable ordinal floor on missing rows**: `enterNodeActivity` checks `ordinal <= (run.prunedOrdinalFloors[key] ?? 0)` before `arrival` or `readKv`, and `store.enterNode` rechecks it under `lockRun` when no row exists. When `ordinal <= floor` and no row exists, admission writes nothing and returns verified stale completion `{ admitted: true, nodeExecutionId, state: "completed", deadlineMs: null }`. Above the floor, normal row-presence receipt logic applies unchanged.
2. **Original predecessor comparison**: `enterNodeActivity` and `store.enterNode` compare `input.predecessorId` against `node.predecessorId ?? node.unlinkedPredecessorId`, avoiding `NONDETERMINISTIC_ADMISSION` on retained boundary rows.
3. **KV-read prune race**: When `readKv` on an `unlimited` run throws `WORKFLOW_STORE_CORRUPT`, `checkPrunedAdmissionState` locks `sessions` then `workflow_runs` (`lockLiveSession` then `lockRun`). It returns the existing-row receipt or the stale receipt, or retries with the newer `kvRevision` up to `WORKFLOW_ADMISSION_EVALUATIONS` (then throws `KV_CHANGING`).
4. **Predecessor `arrival()` prune race**: When `arrival()` throws `WORKFLOW_STORE_CORRUPT` on an `unlimited` run with a non-null `predecessorId`, `enterNodeActivity` rechecks the floor (`checkStaleFloor`). If pruned, it returns the stale receipt.

#### Foreign-Key Indexing and Migration Rules

PostgreSQL's self-FK check on `DELETE FROM workflow_node_executions` runs `SELECT 1 FROM workflow_node_executions WHERE predecessor_id = $1 FOR KEY SHARE` without `run_id`. Migration `0118` uses `MigrationEntry.steps` (`pg-migrator.ts` autocommit mode under polled `pg_try_advisory_lock`, with `dropInvalidIndex` under `5s` `lock_timeout` before each `CREATE INDEX CONCURRENTLY IF NOT EXISTS`) to build two indexes:
1. `workflow_node_executions_by_predecessor ON (predecessor_id) WHERE predecessor_id IS NOT NULL` — not led by `run_id`, serving both PostgreSQL's RI check and the unlink `UPDATE` via Index Scan.
2. `workflow_test_interceptions_by_node ON (node_execution_id)` — serving the RI check and `DELETE` on `workflow_test_interceptions`.

### 5. Effects on `read_workflow`, Portal Time Travel, Re-run, Events, and Leak Census

| Surface | Behavior When Visits Are Pruned | Code Impact |
|---|---|---|
| `read_workflow` paging | Keyset cursors `(entered_at, node_execution_id) < ($2, $3)` work unchanged and end with `nextCursor: null` at the retention floor. | Add optional `prunedExecutions` on `view.run` when `> 0`; single pruned `execution_id` returns `404 EXECUTION_NOT_FOUND`. |
| Portal graph & rewind | `workflowReplayFrames` and `timelineSeekResolve` work without visit `1`; `workflow.started` has no `nodeExecutionId` and stays forever. | Clear false `partial` (`runs > list.length`) when `complete && prunedExecutions > 0`; show `"Older visits pruned"`. |
| `rerun_plan` & `rerun_from` | `freezeRerunSource` locks ended source before claim; `createDefinition` rechecks `pruned_executions = 0` under `lockSessionPair`. | Allowed when `prunedExecutions === 0`; refused with HTTP `409` `RERUN_HISTORY_PRUNED` once `prunedExecutions > 0` (`Run again` stays available). |
| `session_events` | `cms_get_session_events` pages by `seq > after_seq` without requiring contiguous `seq`. | Events with `data.nodeExecutionId` in `del` are deleted with their visit; retained visits keep every tool-call event. |
| Leak census (`census()`) | `census()` discovers `wfx-` and `wfs-` helpers from `workflow_node_executions` and `workflow_outbox`. | Guard `H1` deletes CMS rows only after Phase 1 confirms their Duroxide helpers are `NotFound`. |

---

## Exact Contracts, SQL Migration, and State Table

```ts
// packages/sdk/src/workflow/compiler.ts
export const WORKFLOW_DEFAULT_MAX_NODE_EXECUTIONS = 1_000;
export const WORKFLOW_MAX_NODE_EXECUTIONS = 10_000;
export const WORKFLOW_UNLIMITED_NODE_EXECUTIONS = "unlimited" as const;
export type WorkflowMaxNodeExecutions = number | typeof WORKFLOW_UNLIMITED_NODE_EXECUTIONS;
export const UNLIMITED_ALLOWED_NODE_TYPES = ["script", "wait", "decision", "messaging", "terminal"] as const;
// messaging mode "request" is refused when maxNodeExecutions === "unlimited".

// packages/sdk/src/workflow/runtime.ts (controller-version.ts stays "1.3.0"; controller/ untouched)
export const WORKFLOW_UNLIMITED_RETAINED_EXECUTIONS = 500; // assert >= 2
export const WORKFLOW_UNLIMITED_PRUNE_BATCH = 200;
export const WORKFLOW_UNLIMITED_INBOX_RETENTION_SECONDS = 86_400;
export const WORKFLOW_UNLIMITED_PRUNE_PHASE1_BUDGET_MS = 10_000;

// packages/sdk/src/workflow/store.ts
// WorkflowRunRow gains: prunedExecutions: number; prunedOrdinalFloors: Record<string, number>; rerunFrozen: boolean;
// WorkflowNodeExecutionRow gains: unlinkedPredecessorId: string | null;
// enterNode gains stale-floor result: { admitted: true; inserted: false; stalePruned: true }
```

```sql
-- Migration 0118: workflow_unlimited_runs (MigrationEntry.steps, quote-escaped schema)
-- Step 0: short TX (lock_timeout = '5s') adding columns + NOT VALID check
ALTER TABLE "pilotswarm".workflow_runs
    ADD COLUMN IF NOT EXISTS pruned_executions BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pruned_ordinal_floors TEXT NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS rerun_frozen BOOLEAN NOT NULL DEFAULT FALSE;
-- ADD CONSTRAINT workflow_runs_pruned_executions_check CHECK (pruned_executions >= 0) NOT VALID

ALTER TABLE "pilotswarm".workflow_node_executions
    ADD COLUMN IF NOT EXISTS unlinked_predecessor_id TEXT;

-- Step 1: short TX (lock_timeout = '5s') VALIDATE CONSTRAINT under SHARE UPDATE EXCLUSIVE
ALTER TABLE "pilotswarm".workflow_runs
    VALIDATE CONSTRAINT workflow_runs_pruned_executions_check;

-- Steps 2 & 3: drop invalid index if any (5s lock_timeout), then autocommit CONCURRENTLY
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_node_executions_by_predecessor
    ON "pilotswarm".workflow_node_executions (predecessor_id)
    WHERE predecessor_id IS NOT NULL;

-- Steps 4 & 5: drop invalid index if any (5s lock_timeout), then autocommit CONCURRENTLY
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_test_interceptions_by_node
    ON "pilotswarm".workflow_test_interceptions (node_execution_id);

-- Migration 0120: workflow_admission_seq (MigrationEntry.steps, quote-escaped schema)
-- Step 0: short TX (lock_timeout = '5s') adding monotonic admission_seq without table rewrite
CREATE SEQUENCE IF NOT EXISTS "pilotswarm".workflow_node_admission_seq;
ALTER TABLE "pilotswarm".workflow_node_executions
    ADD COLUMN IF NOT EXISTS admission_seq BIGINT;
ALTER TABLE "pilotswarm".workflow_node_executions
    ALTER COLUMN admission_seq SET DEFAULT nextval('"pilotswarm".workflow_node_admission_seq'::regclass);
ALTER SEQUENCE "pilotswarm".workflow_node_admission_seq
    OWNED BY "pilotswarm".workflow_node_executions.admission_seq;

-- Steps 1 & 2: drop invalid index if any (5s lock_timeout), then autocommit CONCURRENTLY
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_node_executions_by_run_admission
    ON "pilotswarm".workflow_node_executions (run_id, admission_seq DESC NULLS LAST);
```

| State / Component | Trigger | Action | Caller / Run Outcome |
|---|---|---|---|
| `compileWorkflow` | `unlimited` with allowed state types | Emit `"unlimited"`; keep `WORKFLOW_NO_TERMINAL_PATH` | Valid `WorkflowIR` |
| `compileWorkflow` | `unlimited` with `parallel`/`agent`/`spawn`/`approval`/`request` | Emit `WORKFLOW_FIELD_INVALID` | Refused at compile and IR parse |
| `workflow.plan` (live) | `ir.limits.maxNodeExecutions === "unlimited"` | Try two-phase prune (warn on error); return `Number.MAX_SAFE_INTEGER` | Controller `1.3.0` runs uncapped and bounded |
| `workflow.plan` (`test`) | `ir.limits.maxNodeExecutions === "unlimited"` | Skip prune; return `10,000` | Dry-run test stays bounded |
| `PruneCommitCms` (`H1`, `H2`) | Active, unstopped, unfrozen `unlimited` run | Save `unlinked_predecessor_id`, delete `Eligible ∩ clearedIds`, update `pruned_ordinal_floors` | Bounded CMS and Duroxide; 24h inbox dedupe |
| `enterNode` (stale floor) | Missing row with `ordinal <= prunedOrdinalFloors[key]` | Write nothing under `lockRun`; return verified stale completed receipt | No duplicate row or side effect |
| `enterNode` (retained row) | Existing row with unlinked `predecessor_id` | Compare `input.predecessorId` to `COALESCE(predecessor_id, unlinked_predecessor_id)` | Idempotent replay; no `NONDETERMINISTIC_ADMISSION` |
| `freezeRerunSource` (`H2`) | `rerun_from` before `createWorkflowSession` | Lock ended source; refuse if `pruned_executions > 0`; set `rerun_frozen = TRUE` | Frozen source or HTTP `409` `RERUN_HISTORY_PRUNED` |

---

## Formal Verification and Quality Gates

Because controller `1.3.0` is untouched, `WfGraph.tla` and `ControllerHandoff.tla` stay unchanged. Three TLA+ models under `docs/formal/workflow/` verify the retention, read-equivalence, and re-run refusal contracts:

| Model | Scope | Verified Promises and Witnesses |
|---|---|---|
| `unlimited/WorkflowUnlimitedRetention.tla` | Two-phase helper + catalog prune, `H1` intersection, `H2` end/rerun freeze, keyset reads, crash/retry races. | `Inv_UnlimitedNeverLimitExceeded`, `Inv_ProtectedNeverPruned`, `Inv_NoOrphanHelperAndFkClean`, `Inv_ExecutionHistoryBounded`, `Inv_PrunedRunRefusesStepRerun`, `Inv_ReaderPageMonotonic`, `Inv_ReplayCount`, `Inv_FiniteUnchanged`, `Wit_CrashBetweenPruneAndPlanReply`. |
| `unlimited/WorkflowRetentionReads.tla` | Twin-run observational equivalence against an unpruned journal across `AdmissionWindow`, 24h inbox horizon, KV revisions, rare-state outputs, and `Lookup` / `RetryEnter` ordinal floor. | `LivePredecessor`, `Wit_ClockRollback`, `SameOutputs`, `SameRoutes`, `SameDeadlines`, `SameReceipts`, `SameRateLimit`, `NoMissingRead`, `SameAdmissions`, `SameCoordinates`, `ReceiptBeforeFloor`, `ExactFloor`, `SameTimeline`, `RareOutputReclaimed`, `BoundedRows`, `Wit_Delete`, `Wit_Retry`, `Wit_Rare`, `Wit_UnlinkedReplay`, `Wit_RetainedBelowFloor`. |
| `rerun/WorkflowRerun.tla` | Pre-claim refusal under source lock (`SrcPruned`) and `unlimited` plan ceiling. | `Inv_PrunedRunNeverReruns` (tripped by `AllowPrunedRerun`). |

```ts
// Formal model-to-code // TLA+: comment bindings:
// compiler.ts (compileWorkflow, parseWorkflowIr):
// TLA+: docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla PreparePlan
// runtime.ts (workflow.plan):
// TLA+: docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla Plan, PlanLimit, PruneReadCandidates, PruneDuroxideHelpers, PruneExecutions
// TLA+: docs/formal/workflow/rerun/WorkflowRerun.tla BeginExec
// runtime.ts (enterNodeActivity):
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla Admit, RetryEnter, Lookup
// store.ts (setRunVars, checkPrunedAdmissionState, unlimitedEligibleCteSql, pruneUnlimitedRunHistory, enterNode, acceptInput, pageNodeExecutions, freezeRerunSource):
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla SetVars
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla Lookup
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla Admit, AdmissionWindow
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla Prune, Needed, AdvanceFloor
// TLA+: docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla PruneCommitCms, Control, RerunAttempt
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla Admit, RetryEnter
// TLA+: docs/formal/workflow/unlimited/WorkflowRetentionReads.tla RetryInput, RateLimited
// TLA+: docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla ReaderKeysetPage
// session-definitions.ts & rerun.ts:
// TLA+: docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla RerunAttempt
// TLA+: docs/formal/workflow/rerun/WorkflowRerun.tla ClaimRerun
```

Verification gates covering this feature:
- **Formal**: Exhaustive directed TLC 2.19 runs (`0` errors, `distinct states > 0`, fault and witness traces) plus model-to-code review.
- **Storage**: `cms-migrations-shape.test.mjs`, `--all-providers` on PostgreSQL 16 and HorizonDB, and `EXPLAIN` Index Scan proof on RI queries.
- **Skills**: Minimal updates to `workflow-reference`, `workflow-polling`, `workflow-limits`, and `workflow-rerun` `SKILL.md` within byte budgets (`WORKFLOW_SESSION_GUIDANCE` untouched), backed by positive and negative model checks.
- **Surfaces**: `test:unit`, `test:ui`, `test:web`, `test:mcp`, `test:e2e`, and portal rewind verification.

---

## Test Inventory and Verification Coverage

Zero existing test lines change anywhere in the repository (`0` limit/diagnostic lines and `0` controller `"1.3.0"` version-pin lines).

| Category | Existing Test Files | Disposition |
|---|---|---|
| Compiler limits & polling | `packages/sdk/test/unit/workflow-polling-guidance.test.mjs` | Unchanged (`0` lines). |
| `maxVisits` unit & PG16 | `packages/sdk/test/unit/workflow-loop-limits.test.mjs`, `packages/sdk/test/local/workflow-loop-limits.test.js` | Unchanged (`0` lines). |
| IR & `limit_exceeded` | `packages/sdk/test/local/workflow-run-deadline.test.js`, `packages/sdk/test/local/workflow-agent-node.test.js` | Unchanged (`0` lines). |
| Re-run limit checks | `packages/sdk/test/local/workflow-rerun-engine.test.js`, `packages/sdk/test/unit/workflow-rerun-plan.test.mjs` | Unchanged (`0` lines). |
| Controller `"1.3.0"` & digests | `packages/sdk/test/unit/workflow-controller-*.test.mjs`, `packages/sdk/test/local/tools-sandbox-worker-parity.test.js` | Unchanged (`0` lines; `1.3.0` stays live). |

New test suites covering unlimited runs:
1. **`workflow-unlimited-compile.test.mjs` & `workflow-unlimited-surfaces.test.mjs` (unit)**: Compiles `unlimited` across 6 allowed types and rejects all 5 disallowed types. Verifies `WORKFLOW_NO_TERMINAL_PATH`, `parseWorkflowIr`, `409 RERUN_HISTORY_PRUNED`, `freezeRerunSource`, `prunedExecutions`, and keyset paging.
2. **`workflow-unlimited-ui.test.mjs` (UI core)**: Verifies Portal rewind clears the false `partial` badge on pruned runs and displays `"Older visits pruned"`.
3. **`workflow-unlimited-migration.test.js`, `workflow-admission-seq-migration.test.js`, `workflow-unlimited-store.test.js`, & `workflow-unlimited-prune.test.js` (PG16 + HorizonDB)**: Verifies migrations `0118` and `0120`, `EXPLAIN` Index Scans, and retention past `1,000` visits. Covers `admission_seq` ordering, rare-state cleanup, 24h inbox dedupe, event deletion, Phase-1 timeout, `H1`/`H2`, KV-read races, and ordinal-floor fencing.
4. **`workflow-unlimited-e2e.test.js` (PG16 + HorizonDB + Duroxide)**: Seeds `9,950` visits, then runs a live controller `1.3.0` pruning loop past `10,050` visits. Verifies `>= 100` live-pruned visits, `>= 5` continue-as-new executions trimmed to `<= 3`, `<= 600` rows, `0` live helpers, plain-planner `EXPLAIN`, `409 RERUN_HISTORY_PRUNED`, `Run again`, and zero leaks.

---

## Design Decisions Record

| ID | Topic | Resolution |
|---|---|---|
| `D-1` | Controller versioning | Keep `1.3.0` untouched; `workflow.plan` maps `unlimited` to `Number.MAX_SAFE_INTEGER` (`10,000` in `test`) and runs prune in `try / catch` (`0` existing test edits). |
| `D-2` | Allowed state types | Allow `script`, `wait`, `decision`, `messaging` `send`, `messaging` `receive`, and `terminal`; refuse `parallel`, `agent`, `spawn`, `approval`, and `messaging` `request`. |
| `D-3` | Protected Set & window | Window = newest `500` rows (`assert >= 2`); drop "no successor" and branch rules so rare-state rows age out. |
| `D-4` | Inbox horizon | Delete inbox rows only when `accepted_at <= now() - 86,400 s`; protect `consumed_by` visits of retained inbox rows; document 24h dedupe horizon. |
| `D-5` | FK indexes | Partial index on `workflow_node_executions (predecessor_id) WHERE predecessor_id IS NOT NULL` (not led by `run_id`) + index on `workflow_test_interceptions (node_execution_id)`, verified with `EXPLAIN`. |
| `D-6` | `session_events` | Delete events whose `data.nodeExecutionId` is in `del` in the same transaction; drop `2,000` cap; document that tool-call events of pruned visits are deleted. |
| `D-7` | Duroxide helpers & guards | Lock-free `H2` pre-check + 10 s Phase-1 budget (timeout skips Phase 2); `clearedIds` = helper-free candidates union confirmed-`NotFound` helper candidates (`H1`); locked `H2` end/freeze guard. |
| `D-8` | Stale-delivery fence | Store `pruned_ordinal_floors` on `workflow_runs` and `unlinked_predecessor_id` on `workflow_node_executions`; `enter` `<= floor` with no row returns verified stale completion; redelivery compares `COALESCE(predecessor_id, unlinked_predecessor_id)`. |

---

## Source References

| Area | Repository Paths | Scope |
|---|---|---|
| Retention TLA+ models | `docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla`, `docs/formal/workflow/unlimited/WorkflowRetentionReads.tla`, `docs/formal/workflow/rerun/WorkflowRerun.tla` | Guards `H1`, `H2`, 24h inbox dedupe, rare-output reclamation, `RetryEnter` ordinal-floor fence, and `SrcPruned` re-run refusal. |
| Migration `0118` | `packages/sdk/src/migrations/workflow-unlimited-runs-0118.ts`, `packages/sdk/src/migrations/0118_diff.md`, `packages/sdk/src/pg-migrator.ts` | Columns, `NOT VALID` + `VALIDATE CONSTRAINT`, `dropInvalidIndex`, and `CONCURRENTLY` FK indexes. |
| Migration `0120` | `packages/sdk/src/migrations/workflow-admission-seq-0120.ts`, `packages/sdk/src/migrations/0120_diff.md`, `packages/sdk/src/pg-migrator.ts` | Sequence `workflow_node_admission_seq`, nullable `admission_seq BIGINT`, `OWNED BY`, and `CONCURRENTLY` `(run_id, admission_seq DESC NULLS LAST)` index. |
| Compiler & IR | `packages/sdk/src/workflow/compiler.ts` | `1,000` default, `10,000` max, `"unlimited"`, state-type gate, `WORKFLOW_NO_TERMINAL_PATH`, and `parseWorkflowIr`. |
| Controller `1.3.0` | `packages/sdk/src/workflow/controller/index.ts`, `packages/sdk/src/workflow/controller/runtime.ts`, `packages/sdk/src/workflow/controller-version.ts` | Calls `workflow.plan` once per execution (`parsePlan`, `parseEnter`, `pending`-only helper starts); untouched at `1.3.0`. |
| Shared runtime | `packages/sdk/src/workflow/runtime.ts` | `workflow.plan`, two-phase `pruneUnlimitedRun`, `enterNodeActivity` ordinal-floor fence, `${states.<id>.output}`, `wait.totalSeconds`, event `nodeExecutionId`. |
| Store & SQL schema | `packages/sdk/src/workflow/store.ts`, `packages/sdk/src/migrations/workflow-0088.ts`, `packages/sdk/src/migrations/workflow-rerun-0104.ts` | `pruneUnlimitedRunHistory`, `freezeRerunSource`, `enterNode`, `findEligibleReceiveMessageIn`, `lockSessionPair`, and FK constraints. |
| Surfaces & leak census | `packages/sdk/src/workflow/read-pages.ts`, `packages/sdk/src/workflow/human-commands.ts`, `packages/sdk/src/workflow/tools.ts`, `packages/sdk/src/workflow/rerun.ts`, `packages/sdk/src/workflow/session-definitions.ts`, `packages/app/ui/core/src/workflow-view.js`, `packages/sdk/test/helpers/workflow-leak-census.js` | Keyset paging, HTTP `409` status mapping, Portal `partial` badge, step re-run checks, and helper leak census. |
