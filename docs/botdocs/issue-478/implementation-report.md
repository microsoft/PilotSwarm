# Implementation Report: Issue 478 Watchdog Probe and Loss-Time Shell Teardown

**Repo:** `microsoft/PilotSwarm`. **Branch:** `waldemort/issue-478-inactivity-watchdog-turninactivitytimeou`. **Base:** `c0770356` (`v0.8.24`). **Issue:** [#478](https://github.com/microsoft/PilotSwarm/issues/478). **Review:** approved at `45305c48` after two rounds.

The inactivity watchdog killed turns whose attached background shell ran quietly past `turnInactivityTimeoutMs`. The fix probes the CLI for live background work before declaring the turn lost. On a genuine loss it also ends the turn's shells for every session. All changes are worker-side in one source file; no orchestration version, wire shape, or configuration knob changed.

## What Changed and Why

| Change | Why |
| --- | --- |
| Watchdog probe in `runTurn()`: at the silence threshold, `probeLiveBackgroundWork()` runs before rejecting | A quiet attached shell emits no SDK events while the CLI stays healthy; silence alone is not death |
| `probeLiveBackgroundWork()`: runtime-exit check plus `activeBackgroundTasks()` bounded by `WATCHDOG_PROBE_TIMEOUT_MS` (5 s) | A responsive `rpc.tasks.list()` proves the RPC channel works; task pids are verified against the process table; a hung RPC still fails fast |
| Live work re-arms the watchdog (`lastEventAt = Date.now()`); events during a failed probe re-arm for the remainder | The probe is the activity; `turnTimeoutMs` stays the outer wall-clock bound |
| `endTurnShellsAfterLoss()` on both genuine-loss paths (inactivity marker and `timed out`), for every session | Shells of workspace-less sessions leaked until the idle sweep; the retry can land on another worker while the old shell keeps writing |
| Cancel budget `deadline - TURN_LOSS_KILL_RESERVE_MS` (3 s reserve), pid-kill fallback keeps the full deadline | A hung RPC consumes the cancel's whole budget; without the reserve the fallback read no table and signalled nothing (round-1 blocker) |
| `killListedKnownShells()` extracted from `killShellsOfLostRuntime()` | The turn-loss fallback and the lost-runtime kill share one pruning path; the extraction preserves order and stats |

## Deviations From the Specs

| Deviation | Resolution |
| --- | --- |
| test-spec first said the hung-RPC fire settles "after 5 s more" | Corrected in round 1: it settles after the probe bound plus the teardown's cancel deadline |
| impl-spec step 5 first showed `killListedKnownShells` returning `ListedShellKill[]` | Corrected in round 2 to the implemented `{ shells, results }` shape, which keeps the lost-runtime stats |
| `TURN_LOSS_KILL_RESERVE_MS` was not in the original design | Added in round 2 for the review's starved-deadline blocker; design-spec and impl-spec updated |
| test-spec first named `attachRuntimeWatch` | The real API is `bindRuntimeWatch`; corrected in round 2 |

## Tests Run (final head, after the main merge)

| Command | Result |
| --- | --- |
| `vitest run test/local/turn-inactivity-watchdog.test.js` | 13 of 13 pass (5 pre-existing zombie-turn tests, 8 issue-478 tests) |
| `vitest run test/local/stop-turn.test.js` | 20 of 20 pass |
| `node --test test/unit/process-tree.test.mjs` | 45 of 45 pass |
| `vitest run test/local/workspace-turn.test.js` (disposable PG16, `DATABASE_URL=postgres://postgres@127.0.0.1:5478/pilotswarm_test`) | 26 of 26 pass |
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | all exit 0 |

Red-first evidence: on base `c0770356`, four new tests failed for the predicted reasons (watchdog killed the live-task turn at the threshold; turn settled at the threshold with a hung list; the probe was never consulted; no cancel without a workspace). On round-1 head `50ed104e`, the reserve test failed with zero kill signals. Each turned green only with its fix.

## Review Rounds

| Round | Verdict | Findings and disposition |
| --- | --- | --- |
| 1 | changes_required | Blocker: pid-kill fallback starved of budget on a hung RPC — fixed with `TURN_LOSS_KILL_RESERVE_MS`. Blocker: fallback untested with populated `knownShells` — fixed with the red-first reserve test (bound runtime watch, fake process host, hung list). Minor: impl-spec signature drift — fixed. Minor: test-spec named a non-existent method — fixed |
| 2 | approved | No findings; reviewer verified the reserve math, the test's red state on `50ed104e`, and that round-1 approved surfaces were untouched |

## Existing Tests Changed

None. The five pre-existing zombie-turn tests run unmodified and pass.

## Follow-Ups

| Item | Note |
| --- | --- |
| Issue \#467 | Noisy attached shells streaming output and the `wait` / `wait_on_worker` lockout stay tracked there; this fix is the quiet-shell failure mode only |
| Live two-process reproduction | Cases A and B from the issue remain manual; the unit fakes pin the same decision points deterministically |
| `quiesceAfterControlFailure` cancel | Still gated on `workspaceAttach` by design (open decision OD-3 in design-spec.md); neither the issue nor the review asked to change it |

## Source References

| Item | Reference |
| --- | --- |
| Product change | `packages/sdk/src/managed-session.ts` (constants, watchdog block, probe, teardown, kill extraction) |
| Tests | `packages/sdk/test/local/turn-inactivity-watchdog.test.js` |
| Specs | `docs/botdocs/issue-478/design-spec.md`, `impl-spec.md`, `test-spec.md` |
| Owner's two-part amendment | Issue \#478 comment `issuecomment-7603029351` (2026-12-10) |
