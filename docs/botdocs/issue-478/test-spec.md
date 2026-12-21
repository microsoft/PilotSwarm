# Test Plan: Issue 478 Watchdog Probe and Loss-Time Shell Teardown

**Repo:** `microsoft/PilotSwarm`. **Base:** `c0770356`. All new tests go into the existing file `packages/sdk/test/local/turn-inactivity-watchdog.test.js`, in a new `describe` block. They use the file's fake-timer and `FakeCopilotSession` harness, extended with an `rpc.tasks` fake, with no database or live model.

## Command

Run from the repo root on the dev builder pod worktree:

```bash
export PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
npm run build
npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-inactivity-watchdog.test.js
```

The suite covers both the five pre-existing zombie-turn tests and the new issue-478 tests.

## New Regression Tests

| Id | Name | Setup | Assertions | On base `c0770356` |
| --- | --- | --- | --- | --- |
| N1 | re-arms while a live background task runs | Silence after send; `tasks.list` answers one `agent`/`running` task; events settle the turn at 7 s; threshold 3 s | Turn `completed`; not aborted; `tasks.list` consulted | **Fails** (watchdog kills the turn at 3 s) |
| N2 | hung tasks.list still fires, after the probe bound | `tasks.list` never resolves; threshold 3 s | Turn unsettled at 3.1 s; settles with the marker error after the probe bound plus the teardown's cancel deadline; classifier matches | **Fails** (settles at 3 s, before the probe bound) |
| N3 | zero live tasks fire at the threshold | `tasks.list` answers `[]`; threshold 3 s | Marker error; `tasks.list` was consulted | **Fails** (`tasks.list` never consulted) |
| N4 | an exited runtime fires despite a live-looking list | `tasks.list` answers one running task; a fake runtime watch reports an exit | Turn settles as an error; never re-arms past the threshold | Guards the fix (base fires the same way) |
| N5 | timeout loss cancels shells without a workspace | No `workspaceAttach`; `turnTimeoutMs` 3 s; watchdog off; one running task; `tasks.cancel` confirms | Error `taking too long`; `tasks.cancel` called; list drained | **Fails** (cancel is workspace-gated on base) |
| N6 | timeout loss still cancels shells with a workspace | As N5 plus `workspaceAttach` set | Same as N5 | Guards the fix (base already cancels here) |
| N7 | inactivity loss with a hung CLI settles within its bounds | `tasks.list` hangs for probe and cancel; threshold 3 s | Marker error after probe bound plus cancel deadline; no unsettled hang | Guards the fix (new teardown must not hang the settle) |
| N8 | hung CLI RPC falls back to the pid kill, within the reserve | Bound runtime-watch fake; one listed shell (fake `ProcessHost` row, pid 7478) fed via `session.background_tasks_changed`; later `tasks.list` calls hang | Marker error; fake host saw the kill for the shell's pid or group; shell row gone; `listedShells()` pruned to empty | **Fails** on round-1 head `50ed104e` (cancel consumed the whole deadline; nothing signalled) |

Tests N1, N2, N3, and N5 are the red-first regressions: each fails on the base commit for the reason given, and passes with the fix. N8 is the round-1 review's red-first regression for the pid-kill reserve. N4, N6, and N7 pin behavior the fix must not break; the base passes their observable outcome by a different path or timing.

## Fake Details

| Piece | Shape |
| --- | --- |
| Live task row | `{ id: "t1", type: "agent", status: "running" }` — counts as live without a process-table read |
| `rpc.tasks` fake | `{ list: vi.fn(async () => ({ tasks })), cancel: vi.fn(async () => ({ cancelled: true })) }`; `cancel` empties the list the next `list` returns |
| Hung list | `list: () => new Promise(() => {})` |
| Runtime watch fake (N4, N8) | `{ bound, exit, onExit: () => () => {} }` passed to `bindRuntimeWatch`; N4 uses an inert exited watch, N8 a bound live one |
| Fake process host (N8) | `fakeProcessHost({ now: () => Date.now() })` from `test/helpers/fake-process-host.mjs`, with the shell's pid row added |
| Timers | `vi.useFakeTimers()` with `advanceTimersByTimeAsync`, as in the existing tests |

## Existing Tests Covering the Touched Code

| File | Why it covers this change | Run command |
| --- | --- | --- |
| `packages/sdk/test/local/turn-inactivity-watchdog.test.js` | The five zombie-turn tests pin the fire path, the marker, the classifier, and timer cleanup | included above |
| `packages/sdk/test/local/stop-turn.test.js` | Exercises `cancelBackgroundTasks` rounds, hung list deadlines, and the abort paths of `runTurn` | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/stop-turn.test.js` |
| `packages/sdk/test/unit/process-tree.test.mjs` | Pins `killListedShellsEach` and `taskProcessAlive`, used by the extracted kill helper | `npm exec --workspace=pilotswarm-sdk -- vitest run --config vitest.unit.config.js test/unit/process-tree.test.mjs` |
| `packages/sdk/test/local/workspace-turn.test.js` | Covers workspace attach/release around turns, including the timeout cancel for workspace sessions | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workspace-turn.test.js` |

The last two commands are the targeted neighbor suites; they must stay green. No full suite, provider matrix, or browser suite runs for this change.

## Out of Scope

| Area | Reason |
| --- | --- |
| Live two-process reproduction (cases A and B from the issue) | Needs a real CLI subprocess; the unit fakes pin the same decision points deterministically |
| Issue 467 (`wait` or `wait_on_worker` with attached shells) | Independent failure mode; tracked there |
| Orchestration retry tests | The retry path is unchanged; its tests stay as they are |
