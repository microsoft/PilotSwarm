# Design: Inactivity Watchdog Probes Live Background Work Before Killing a Turn

**Status:** Approved for implementation. **Repo:** `microsoft/PilotSwarm`. **Base:** `c07703564dbc14184c9182e9766aaa0a5997cd42` (`v0.8.24`). **Issue:** [#478](https://github.com/microsoft/PilotSwarm/issues/478).

The turn inactivity watchdog fires on wall-clock silence alone and kills turns whose attached background shell runs quietly. This change probes the CLI for live background tasks before declaring the turn lost, and re-arms the watchdog when work is alive. When the loss is genuine, the turn now also cancels its background shells for every session, not only workspace sessions.

## Problem: Before vs After

| Scenario | Before (`c0770356`) | After |
| --- | --- | --- |
| Quiet attached shell runs past `turnInactivityTimeoutMs` | Watchdog fires; turn aborted; retry kills the live shell | Probe finds the live task; watchdog re-arms; shell survives |
| CLI RPC hung at the threshold | Watchdog fires | Probe times out in 5 s; watchdog fires (unchanged outcome) |
| No live tasks at the threshold, total silence | Watchdog fires | Probe finds no work; watchdog fires (unchanged outcome) |
| Runtime process exited | Watchdog or runtime guard fires | Probe skips the RPC; fires (unchanged outcome) |
| Genuine inactivity loss, session without workspace | Shells leak until the idle sweep evicts the warm session | Shells cancelled before the retryable error returns |
| Turn timeout, session without workspace | Shells leak | Shells cancelled before the retryable error returns |
| Turn timeout, workspace session | Shells cancelled (unbounded wait) | Shells cancelled under a 15 s deadline, with a pid-kill fallback |

## Glossary

| Term | Meaning |
| --- | --- |
| Watchdog | The `inactivityPromise` guard in `ManagedSession.runTurn()`; rejects after `turnInactivityTimeoutMs` of event silence |
| Attached shell | A background shell the CLI tracks for the session (`mode: "async"` without detach, or a sync command past `initial_wait`) |
| Probe | One bounded call to `activeBackgroundTasks()` plus a runtime exit check, run when the silence threshold is reached |
| Live task | A task `rpc.tasks.list()` reports as `shell` or `agent` in `running` or `idle` state, with shell pids verified against the process table |
| Genuine loss | The probe found an exited runtime, a hung RPC, or zero live tasks; the turn settles as a retryable transport-loss error |
| Known shells | The shells last listed while the runtime ran (`knownShells`), fed by `session.background_tasks_changed` |

## Current Behavior Anchors

| Fact | Anchor (base commit) |
| --- | --- |
| Watchdog checks only `Date.now() - lastEventAt` | `packages/sdk/src/managed-session.ts:4957-4977` |
| `lastEventAt` advances only on SDK events | `packages/sdk/src/managed-session.ts:4571,4604` |
| Inactivity error path aborts, never cancels shells | `packages/sdk/src/managed-session.ts:5394-5401` |
| Timeout error path cancels shells only with `workspaceAttach` | `packages/sdk/src/managed-session.ts:5403-5417` |
| `activeBackgroundTasks()` lists via RPC, verifies shell pids | `packages/sdk/src/managed-session.ts:5632-5637,641-646` |
| Retry path releases the workspace and cancels tasks only for workspace sessions | `packages/sdk/src/orchestration/turn.ts:130-169`, `packages/sdk/src/orchestration/lifecycle.ts:195-210` |
| Lost-runtime shells die by pid kill | `packages/sdk/src/managed-session.ts:2038-2066` (`killShellsOfLostRuntime`) |

## Chosen Design

### Part 1 — Probe before firing

When the watchdog timer finds `idleMs >= INACTIVITY_TIMEOUT`, it no longer rejects at once. It runs one probe, bounded by `WATCHDOG_PROBE_TIMEOUT_MS` (5 s):

```text
probe:
  runtime exited?            -> dead (skip the RPC)
  activeBackgroundTasks():
    answers with >= 1 task   -> alive, if the runtime still runs
    answers with 0 tasks     -> dead
    throws or exceeds 5 s    -> dead
```

| Probe result | Watchdog action |
| --- | --- |
| Alive | Treat the probe as activity: set `lastEventAt = Date.now()`, re-arm for a full window |
| Dead, but events arrived during the probe | Re-arm for the remaining window |
| Dead, still silent | Close the steer gate and reject with the unchanged marker message |

The probe proves two things at once. A responsive `rpc.tasks.list()` proves the CLI JSON-RPC channel is not wedged. `backgroundTaskRuns` proves the task is real: shell pids are checked against the process table. `turnTimeoutMs` stays the outer wall-clock bound; a quiet shell cannot extend a turn past it. A settled turn sets a flag in the `finally` block, so a probe continuation never re-arms a timer after the turn ended.

### Part 2 — A genuine loss ends the turn's shells for every session

Both genuine-loss paths (`TURN_INACTIVITY_ERROR_MARKER` and `timed out`) call one new private helper, `endTurnShellsAfterLoss()`, after `copilotSession.abort()` and before returning the retryable error:

```text
endTurnShellsAfterLoss:
  deadline = now + TURN_LOSS_SHELL_CANCEL_MS (15 s)
  cancelBackgroundTasks({ rounds: 3, deadline: deadline - TURN_LOSS_KILL_RESERVE_MS })
    -> confirmed: shellsCancelled(); done
  on any failure (hung RPC, cancel deadline, runtime exit mid-cancel):
    kill knownShells by pid (killListedShellsEach), pruning confirmed kills,
    inside the TURN_LOSS_KILL_RESERVE_MS (3 s) the cancel never gets
```

The kill keeps its own reserve because a hung RPC holds the cancel's list until the cancel's deadline. A fallback that starts past the full deadline reads no process table and signals nothing.

This mirrors the lost-runtime pid-kill path, so a shell the CLI cannot cancel still dies on the worker that owns it. The retry may land on another node; nothing of the lost turn survives to race it. The `workspaceAttach` gate on the timeout path is removed: shells of workspace-less sessions were the leak the owner's review named. The workspace release path in the orchestration is unchanged and stays a second line of defense for workspace sessions.

## Rejected Alternatives

| Alternative | Why rejected |
| --- | --- |
| Suspend the turn on `assistant.idle` while a shell runs | Changes turn semantics and the orchestration wire shape; needs a version bump; issue \#467 tracks that direction |
| Count `tasks.list` polling as events inside the CLI | The CLI is upstream (`@github/copilot-sdk`); PilotSwarm cannot change what events it emits |
| Disable the watchdog when any shell starts | Loses zombie-turn detection for the whole turn; a dead CLI with a leaked shell row would hang forever |
| Raise `turnInactivityTimeoutMs` in deployments | Production already runs 15 min and still loses longer builds; any finite value loses to a long quiet shell |
| Cancel shells from the orchestration retry path for all sessions | Worker affinity is already released there; the shells live on the old worker; the cancel must run worker-side before the error returns |

## Compatibility and Risks

| Concern | Assessment |
| --- | --- |
| Orchestration version | No change: all edits are worker-side in `ManagedSession`; yielded activities and wire shapes are untouched |
| Zombie-turn regression (issue 329) | A dead subprocess answers no RPC; the probe fails in at most 5 s and the turn settles as before, 5 s later |
| Error message and classification | The marker message is unchanged; `isCopilotConnectionClosedError()` still matches; retry behavior is unchanged |
| Existing watchdog tests | The silent-after-ack fakes have no `rpc`; the probe rejects at once and the tests keep passing |
| Teardown duration | The error return gains at most 15 s (cancel deadline) plus 5 s (probe) on a genuine loss; both bounded |
| Timeout path for workspace sessions | Previously waited unbounded on the cancel; now bounded at 15 s with a pid fallback — strictly tighter |
| Double kill race (runtime exits during cancel) | The exit watch and the fallback both prune `knownShells`; kills of dead pids confirm and are idempotent |

## Open Decisions

| Id | Question | Default taken |
| --- | --- | --- |
| OD-1 | Probe bound value | 5 s constant (`WATCHDOG_PROBE_TIMEOUT_MS`), per the review comment; not configurable, no new knob |
| OD-2 | Shell-cancel deadline on loss | 15 s (`TURN_LOSS_SHELL_CANCEL_MS`), with 3 s (`TURN_LOSS_KILL_RESERVE_MS`) reserved for the pid-kill fallback |
| OD-3 | Also gate `quiesceAfterControlFailure` cancel | No: out of scope; that path is not named by the issue or the review |

## Source References

| Claim | Reference |
| --- | --- |
| Watchdog, marker, error paths | `packages/sdk/src/managed-session.ts:4952-4977,5371-5417` at `c0770356` |
| Task liveness checks | `packages/sdk/src/managed-session.ts:641-646,5632-5637` at `c0770356` |
| Pid-kill path and pruning | `packages/sdk/src/managed-session.ts:2038-2066` at `c0770356` |
| Retry and workspace release | `packages/sdk/src/orchestration/turn.ts:130-169`, `packages/sdk/src/orchestration/lifecycle.ts:195-210`, `packages/sdk/src/session-manager.ts:4675-4745` at `c0770356` |
| Owner's two-part amendment and test list | Issue \#478 comment `issuecomment-7603029351` (2026-12-10) |
| Reproductions (cases A and B, production impact) | Issue \#478 body |
