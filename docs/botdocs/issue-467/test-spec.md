# Test Specification: Background Commands Holding Turns Open (#467, #625)

**Base:** `origin/main` (`25f8b38983`)

## Test Strategy

Two complementary test files verify every requirement without calling any real model provider:

1. **Fake session with fake timers** (`packages/sdk/test/local/turn-background-tasks.test.js`): tests exact durations (5s probe, 5m checks, 15m reminder, 5s abort). Also covers all six wait tools, stale-wait drop, filtering, and row-state timing.
2. **Real Copilot runtime with scripted local model** (`packages/sdk/test/local/turn-background-tasks-real-cli.test.js`): runs `test/helpers/scripted-model.mjs` with the real Copilot CLI. Verifies all three background-shell entry paths, detached shells, idle tasks, Stop, stale-wait drop, reminders, and teardown.

Every new test case fails on unmodified `origin/main` before the fix. No existing test file is edited.

## New Regression Tests

### File 1: `packages/sdk/test/local/turn-background-tasks.test.js`

| Case | What it proves | Expected failure on `origin/main` |
|---|---|---|
| Refuses all 6 wait tools while attached shell runs | `wait`, `wait_on_worker`, `wait_for_signal`, `wait_for_any`, `wait_for_agents`, and `ask_user` return `resultType: "failure"` naming id, description, and run time; `pendingActions` stays empty and no `wait_started`/`input_required_started` event fires. | Returns acknowledgement string and populates `pendingActions`. |
| Refuses wait while native `agent` task has `status: "running"` | Running native task blocks turn-ending wait with failure result. | Wait is accepted and pushed to `pendingActions`. |
| Refuses wait while attached + detached + idle coexist, then accepts after attached exits | Names only attached shell on refusal; accepts once attached exits while detached and idle remain. | Accepts first wait on `main`. |
| Rechecks boundary and Stop synchronously after async probe and `resolveWaitForAgents` | Parallel `wait` + `ask_user` stores only first; Stop during held probe emits nothing; raced `resolveWaitForAgents` is blocked. | Both parallel waits acknowledged on `main`. |
| Reminder confirmation ordering (with and without turn control) | Covers `send -> idle -> confirm` and `idle -> confirm -> send`; turn settles only on a later `session.idle`. | No reminder sent on `main`. |
| Reminder invalidation on guard expiry and new idle generation | Guard expiry while abort hangs sends no reminder; step change during held probe drops stale generation. | No reminder sent on `main`. |
| Teardown evidence: abort-removed task, confirmed-not-killed PID, partial PID kill | Pre-abort snapshot logs abort-cleared tasks; fallback omits already-gone PIDs and marks partial kills. | Zero ended-command logs on `main`. |
| Probe timeout accepts wait and logs | Hung `rpc.tasks.list()` falls back after `WAIT_TASK_PROBE_TIMEOUT_MS`, stores wait, and writes a trace line. | Never probes `rpc.tasks.list()` or logs timeout. |
| Stale stored wait dropped after `assistant.idle` + new `assistant.turn_start` | Stored wait is removed when a new step begins after `assistant.idle`; subsequent control tool succeeds and turn returns `completed`. | Control tool hits `blockedAfterTurnBoundary` and turn returns stale `wait`. |
| Session row stays `running` mid-turn until turn end (`session-proxy.ts`) | Mid-turn `session.wait_started` and `session.input_required_started` do not call `catalog.updateSession({ state: "waiting" | "input_required" })`; `completeTurnWriteback` sets the final state at turn end. | `catalog.updateSession` is called immediately mid-turn with `state: "waiting"` / `"input_required"`. |
| Inactivity check ignores detached shells and idle agent entries | Turn with only detached shell or idle agent entry fails at `turnInactivityTimeoutMs` instead of re-arming forever. | Re-arms forever because `backgroundTaskRuns` counts both. |
| `WORKSPACE_BUSY` still counts detached shells and idle agent entries | `set_session_workspace` still refuses with `WORKSPACE_BUSY`. | Regression guard preserving existing behavior. |
| Forgotten command: logs at each check, one reminder at 15m, no second reminder, no auto-kill, ends at turn limit naming command | Advances timers through 5m, 10m, 15m, 25m, and 30m. Verifies live logs at each check, one reminder at 15m, no early kill, and ended-command log at timeout. | Zero live logs, zero reminders, zero ended-command logs. |
| Long command ends by itself after 15m reminder | Reminder fires at 15m; command finishes at 20m and emits `session.idle`; turn returns `completed`. | Zero reminders sent at 15m. |
| Bounded `abort()` on hung and rejected abort drops warm session | Hung or rejected `abort()` settles within 5s, marks `unsettledRun`, triggers `invalidateWarmSession`, and lets turn 2 run fresh. | Turn hangs on hung `abort()` and never drops warm session on `main`. |

### File 2: `packages/sdk/test/local/turn-background-tasks-real-cli.test.js`

Uses `test/helpers/scripted-model.mjs` with the real Copilot CLI (zero real model calls).

| Case | What it proves | Expected failure on `origin/main` |
|---|---|---|
| Wait refused for `mode: "async"` bash command | Real CLI attached async shell triggers `wait_on_worker` refusal with `success: false`, id, description, run time; turn completes cleanly when shell ends. | `wait_on_worker` acknowledged; later tools locked out; stale wait hijacks completion. |
| Wait refused when `initial_wait` is exceeded | Sync command exceeding `initial_wait` moves to background; `wait_on_worker` is refused with `success: false`; turn completes cleanly. | Same lockout and phantom wait on `main`. |
| Wait refused when a steer moves a sync command to background | Live steer moves running sync shell to background; subsequent `wait_on_worker` is refused; turn completes cleanly. | Same lockout and phantom wait on `main`. |
| Attached + detached server coexistence (`detach: true`) | Refuses wait while attached + detached coexist (naming only attached), verifies real `attachmentMode: "detached"` row, then accepts wait after attached exits. | First wait accepted on `main`. |
| Real finished native task (`swarm-explore`) leaving `status: "idle"` | Runs real native `task`, observes real `type: "agent", status: "idle"` row in `rpc.tasks.list()`, refuses wait while attached shell runs, then accepts wait after attached exits. | First wait accepted on `main`. |
| Stop via `PilotSwarmManagementClient.stopSessionTurn` after accepted wait | Forces wait probe timeout so `session.wait_started` persists while shell holds turn; verifies CMS row stays `running` and `stopSessionTurn` returns `stopped`. | Mid-turn `updateSession(state="waiting")` flips row to `waiting` and clears `active_turn_index`. |
| Stale stored wait dropped in real CLI when task probe times out | Forced `rpc.tasks.list()` hang on wait call stores wait; when background shell finishes and wakes model, stale wait is dropped, later control tool works, and final answer returns `completed`. | Control tool locked out and turn returns stale `wait`. |
| Turn without any wait call: reminder, natural completion, and turn-limit teardown | Real CLI attached command with no wait call receives one reminder naming the command; both natural finish after reminder (`completed`) and non-ending command hitting `turnTimeoutMs` (log names ended command) pass. | Zero reminders and zero ended-command logs on `main`. |

## Exact Test Commands

Run inside the worktree on the dev pod with `source /workspace/env.sh` (which unsets `PG*` and `AZURE_*`):

```bash
# Build SDK
cd packages/sdk && npm run build

# New targeted tests (fake timers + real Copilot CLI scripted model)
npx vitest run test/local/turn-background-tasks.test.js test/local/turn-background-tasks-real-cli.test.js

# Existing related tests covering touched code (must pass unmodified)
npx vitest run \
  test/local/turn-inactivity-watchdog.test.js \
  test/local/non-canvas-control-tool-refusals.test.js \
  test/local/turn-control-run-turn.test.js \
  test/local/turn-control-live.test.js \
  test/local/workspace-turn.test.js \
  test/local/client-wait-status.test.js

# Formal annotation check for TurnConsistency.tla
python3 ../../docs/formal/session-consistency/check-annotations.py
```

## Real-Model Files for Finalize

None of the changes alter system prompts or model provider wire adapters; all model-visible behavior is tested deterministically against the real Copilot CLI using `test/helpers/scripted-model.mjs`.
If running the `combine` finalize step, no additional real-model files are required beyond `test/local/runtime-paths-real-model.test.js` (optional check of unchanged `session.wait_started` events).
