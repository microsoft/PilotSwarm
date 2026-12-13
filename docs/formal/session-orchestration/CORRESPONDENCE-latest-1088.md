# Latest-1.0.88 correspondence (batch ex1: issues #466 and part of #402)

1.0.87 is frozen in `packages/sdk/src/orchestration_1_0_87/`. 1.0.88 is the live
`packages/sdk/src/orchestration/`. This note records why 1.0.88 was opened,
maps the `ex1` changes in `OwnedRetry.tla` to the TypeScript implementation,
and summarizes the TLC verification results.

## Why 1.0.88

On retry exhaustion (`state.retryCount >= MAX_RETRIES`) in `handleGenericRetry`,
1.0.88 adds durable yields and changes status projection on park:

1. Sets `state.blockedError = { message: exhaustedMessage }`, so `drain`
   (`queue.ts`) parks in `customStatus.status = "error"` (`retriesExhausted: true`) instead
   of `"idle"`.
2. Yields `writeLatestResponse` (`type: "error"`, `content: exhaustedMessage`).
3. Yields `recordSessionEvent` with one durable `session.error` event carrying
   `message`, `retriesExhausted: true`, `attempts: MAX_RETRIES`, `phase`, and
   `clientMessageIds` when present.
4. When `runtime.options.parentSessionId` is set, yields `sendToSession` with
   `[CHILD_UPDATE from=<id> type=failed iter=<n> verdict=failed state=failed]\n<msg>`
   and sets `state.reportedFirstCompletionToParent = true`.
5. Clears `state.blockedError = undefined` in `processPrompt` when a later turn
   returns a non-error result (except workspace-gate waits), covering prompts
   already queued in the FIFO before exhaustion.

Because these changes add `yield` statements and alter `setCustomStatus` on
park, `CONTRIBUTING.md` and `docs/architecture/orchestration/design.md` §12
require freezing `1.0.87` and opening `1.0.88`.

Additionally, `packages/sdk/src/client.ts` (`_getSessionInfo`) now delegates
stale-row recovery to `resolveStaleRunningRowRecovery` (matching
`management-client.ts`) and falls back to `customStatus?.error ?? cmsRow?.lastError`,
so reading status while `customStatus.status === "error"` no longer overwrites
the CMS session row to `"running"` with `lastError: null`.

## Model-to-code mapping (`OwnedRetry.tla`, batch `ex1`)

| Model element | Code location (`packages/sdk/src/`) | `TLA+:` comment | Semantics |
|---|---|---|---|
| `RetryExhausted` (`ExhaustMode = "fix"`) | `orchestration/turn.ts` `handleGenericRetry` 331-383 | `turn.ts` 330 | Sets `blockedError`, `latestResp = "error"`, `cmsState = "error"`, `durableEvent = TRUE`, and notifies parent when `HasParent`. |
| `RetryExhausted` (`ExhaustMode = "legacy"`) | `orchestration_1_0_87/turn.ts` `handleGenericRetry` | none (frozen tree) | Updates `cmsState = "error"` only; omits `blockedError`, `latestResp`, `durableEvent`, and parent notice. |
| `Park` | `orchestration/queue.ts` `drain` 988-998 | none (code not changed by this PR) | Sets `customStatus = "error"` when `blockedError` is true, else `"idle"`. |
| `StatusRead` | `client.ts` `_getSessionInfo` 1520-1537 + `session-status.ts` `resolveStaleRunningRowRecovery` 124-136 | `client.ts` 1521 | Leaves `cmsState = "error"` untouched while `customStatus = "error"`; recovers stale `cmsState` when `customStatus # "error"`. Fault `"client-wipes-error"` models pre-fix `client.ts`. |
| `ContinueAsNew` (`blockedError`) | `orchestration/lifecycle.ts` `buildContinueInput` 626 (`continueInput` calls it) & `orchestration/state.ts` `createInitialState` 732 | none (code not changed by this PR) | Carries `blockedError` across continue-as-new. |
| `FinishTurn` / `LaterSuccess` | `orchestration/turn.ts` `processPrompt` 763-767 | `turn.ts` 762 | Clears `blockedError` and resets `cmsState = "idle"` on a succeeding turn while leaving `durableEvent = TRUE` intact. |

Line numbers in this table, and in the `ex1` comments of `OwnedRetry.tla`, are
those of the commit that added the `TLA+:` comments. Its parent is
`9d4cf5980a84413da3b23d774f2c01bd1abf95b9`. The `Park` step is in `drain`; the
live tree has no function named `dequeueMessages`. This pass checked each
`blockedError` write. It did not trace again where a succeeding turn writes
the CMS state `"idle"`.

## `TLA+:` code comments

Code that a model action stands for carries one comment line directly above
it: `// TLA+: docs/formal/session-orchestration/OwnedRetry.tla <Action>[, <Action>]`.
A change near such a comment needs the model updated and all its cases re-run.

| File (`packages/sdk/src/`) | Line | Model | Action |
|---|---|---|---|
| `orchestration/turn.ts` | 330 | `OwnedRetry.tla` | `RetryExhausted` |
| `orchestration/turn.ts` | 762 | `OwnedRetry.tla` | `FinishTurn`, `LaterSuccess` |
| `client.ts` | 1521 | `OwnedRetry.tla` | `StatusRead` |

Changed code of this PR with no comment, because no model covers it:

- The delete path (issue #193, below): `orchestration/agents.ts`
  `cancelSession`; `session-proxy.ts` `deleteSession` (the proxy method and the
  activity with `cmsRetryCritical`); `client.ts` `_deleteSession` and
  `_deleteOneSession`.
- `client.ts` `_getSessionInfo`: the error text falls back to
  `customStatus?.error`. The model has no variable for the error text.
- `orchestration/index.ts`, `orchestration-registry.ts`,
  `orchestration-version.ts`, `orchestration.ts`: the 1.0.88 name and
  registration. No model action stands for them; the freeze and registry unit
  tests check them.

## TLC verification summary (batch `ex1`)

Ran SANY + TLC 2.19 (`tla2tools.jar` v1.7.4, OpenJDK 21.0.13.1, `-workers 2`,
`-Xmx2g`) on all 35 `OwnedRetry` cases in `cases.tsv` (21 existing `so3`/`tf1`
cases + 14 new `ex1` cases):

| Group | Cases | Result |
|---|---|---|
| Existing `so3` + `tf1` (`OwnedRetry`) | 21 | 21 of 21 matched expected verdict (9 PASS, 11 safety, 1 liveness) |
| New `ex1` positive (`or.exhaust-safety-child`, `or.exhaust-safety-root`, `or.exhaust-live-child`) | 3 | 3 of 3 PASS (316, 524, 126 distinct states; 0 errors) |
| New `ex1` 1.0.87 comparison (`comparison.or-1-0-87-exhaust`) | 1 | Expected safety violation (`Inv_ExhaustedKeepsError`, 115 distinct states) |
| New `ex1` deliberate faults (`omit-blocked-error`, `client-wipes-error`, `stale-blocked-after-success`, `drop-blocked-at-can`, `notify-parent-early`, `omit-parent-notice`, `omit-durable-event`, `omit-latest-response`) | 8 | 8 of 8 expected safety violations |
| New `ex1` non-vacuity witnesses (`wit.or-exhausted-park`, `wit.or-recovered-after-exhaust`) | 2 | 2 of 2 expected witness counterexamples (113 and 166 distinct states) |

Re-run on 2026-12-12 after the `TLA+:` comments were added. `OwnedRetry.tla`
changed in comments only (the function name `drain` and one line range); no
definition changed. `run-tlc.sh` ran all 250 cases of the folder with the same
tools and settings (300 s per case, the longest case 3 s):

- SANY accepted all 21 modules.
- 250 of 250 cases as expected: 92 PASS, 148 expected safety violations and 10
  expected liveness violations. Each safety violation is on a rule that its
  case names. 0 unexpected, 0 PARTIAL, 0 VOID.
- The 35 `OwnedRetry` cases: 12 PASS, 22 expected safety violations, 1
  expected liveness violation. The 14 `ex1` cases: 3 PASS (316, 524 and 126
  distinct states, as above), 11 expected violations.
- The state count of a case that stops at a violation changes from run to run
  with two workers (for example the comparison case: 117 here, 115 above).

## Additional 1.0.88 change: session delete failure reporting (issue #193)

On the `delete` command path (`cancelSession` with `deleteAfterCancel = true`):

1. The shared `deleteSession` worker activity wraps client setup and deletion
   in `cmsRetryCritical` (4 retries at 1 s, 5 s, 15 s, 90 s on transient PG
   errors). Because the retry lives inside the activity, all registered versions
   (`1.0.82`–`1.0.88`) and `delete_agent` on terminal children gain the retry
   without affecting replay determinism.
2. In `1.0.88`, `cancelSession` calls `deleteSession(sessionId, reason,
   { skipOrchestrationCancel: true })` for the session's own delete and defers
   `writeCommandResponse({ ok: true, message: "Session deleted" })` until that
   delete succeeds. Skipping self `cancelInstance` (while still cancelling
   descendants) ensures Duroxide does not abort the orchestration before the
   command response and `"deleted"` result commit. Frozen versions omit
   `skipOrchestrationCancel` and replay with exact `{ sessionId, reason }`
   payloads.
3. If the session's own delete still fails after retries, `cancelSession` writes
   an error command response, publishes `customStatus.status = "failed"`,
   attempts `updateCmsState(sessionId, "failed", errorMessage, null)` (catching
   secondary CMS errors), and returns `"failed"`.
4. No TLA+ model in `docs/formal/` covers the `cancelSession` or
   `deleteSession` delete path. That code carries no `TLA+:` comment.

## Model limits

- The model clears `blockedError` only when a turn succeeds (`FinishTurn`, `LaterSuccess`). The code also clears it when `drain` accepts a new prompt (`queue.ts` 1180, not changed by this PR). The model has no step for that, and no step that cancels an accepted prompt before its turn.
- The parent notice is one step that always succeeds. In the code a failed `sendToSession` is caught and logged (`turn.ts` 368-378), so the parent is not told. `Inv_ExhaustedNotifiesParent` does not cover that failure.
- `RetryExhausted` is one atomic step. The code makes separate durable calls in this order: `writeLatestResponse`, `updateCmsState`, `recordSessionEvent`, `sendToSession`. A status read between two of them is not modelled; `StatusRead` is enabled only after the whole step.
- `OwnedRetry.tla` allows at most one retry exhaustion per trace, so `parentCount <= 1` in `Inv_ExhaustedNotifiesParent` bounds single-exhaustion traces (in code, each exhausted turn notifies `parentSessionId` once, so a later follow-up turn that also exhausts sends a second notice).

## Additional 1.0.88 change: drop resolved interrupted wait timers (issue #517)

When a child update digest (`processPendingChildDigest`) or a runtime child Workflow
end notice (`[WORKFLOW_UPDATE ... type=ended]` with `workflowRuntimeSender("ended")`)
interrupts an active `wait` timer:

1. `queue.ts` (`drain`, `releaseTimerForQueuedWork`, `processPendingChildDigest`,
   tagged `// TLA+: docs/formal/session-orchestration/TimerInterrupt.tla Handle`)
   classifies child digests and runtime child Workflow `ended` notices as
   `interruptKind: "child"`. User prompts, answers, and forged prompts keep
   `interruptKind: "user"`; non-interactive queued work (such as workflow intake
   messages/requests or queued timers) omits `interruptKind`.
2. `turn.ts` (`schedulePostTurnContinuation`, tagged
   `// TLA+: docs/formal/session-orchestration/TimerInterrupt.tla FinishReply`)
   drops `state.interruptedWaitTimer` on `result.type === "completed"` when
   `interruptKind === "child"`, the post-turn `refreshTrackedSubAgents` call
   succeeded (`childListing !== null`), and `hasActiveChildrenOrWorkflows(state)`
   is false (no `waitingForAgentIds`, no pending `spawn_agent`/`message_agent`/
   `wait_for_agents` action, and every tracked child/Workflow satisfies
   `isAgentWaitSettledStatus`).
3. `case "stopped"`, user prompts, `set_model`, non-ended workflow intake, and
   failed child-listing refreshes preserve the resumed wait.

### TLC verification summary (issue #517, `TimerInterrupt` + `TimerHandoff`)

Ran SANY + TLC 2.19 (`tla2tools.jar` v1.7.4, OpenJDK 21, `-workers 2`, `-Xmx2g`)
on all 15 `TimerInterrupt` cases and both `TimerHandoff` cases:

| Group | Cases | Result |
|---|---|---|
| Existing `TimerHandoff` (`timer.handoff`, `fault.no-timer-restore`) | 2 | 2 of 2 matched expected verdict (1 PASS: 800 distinct states; 1 safety: `NoStrandedTimer`) |
| Existing `TimerInterrupt` near-deadline cases | 5 | 5 of 5 matched expected verdict (3 PASS, 2 safety: `NoLostTimer`) |
| New 1.0.88 fix (`timer.wait-drop-resolved-child`) | 1 | PASS (8,266 states generated, 7,831 distinct states, 0 errors across all 7 invariants) |
| New 1.0.87 comparison (`comparison.wait-1-0-87-always-resume`) | 1 | Expected safety violation (`NoDuplicateTurnAfterResolvedChild`) |
| New deliberate faults (`fault.wait-drop-{user,active,unverified,on-stop,pending-action}`) | 5 | 5 of 5 expected safety violations, each tripping its own guard invariant |
| New non-vacuity witnesses (`wit.wait-drop-resolved-workflow`, `wit.wait-keep-active-child`, `wit.wait-keep-user-interrupt`) | 3 | 3 of 3 expected reachability counterexamples |

## Audit fix of 2026-12-13: a child that used up its retries and works again

Finding 5 of the audit of the batch 3 pull request. The model's `activeChildren` is the truth: a child or a
Workflow is still at work. The code decides on `state.subAgents`, as the post-turn `refreshTrackedSubAgents`
left it. `SeenActive(ac, rw)` stands for that list. `reworkedChild` marks the one kind of child for which the
list and the truth differed.

| Model | Code | `TLA+:` comment | What it says |
|---|---|---|---|
| `reworkedChild` | A child that sent `[CHILD_UPDATE ... type=failed ... state=failed]` (`turn.ts` `handleGenericRetry` or `projectNonRetryableTurnFailure`) and then ran a later prompt | none | The child parked in state `error`. The parent remembers it as `failed`. Its next prompt runs it again. |
| `SeenActive` with `DropMode = "drop_resolved_child"` | `orchestration/agents.ts` `refreshTrackedSubAgents`, `worksAgain` | `agents.ts`, above `const worksAgain` | A listing that shows that child as `running`, `waiting`, `idle` or `input_required` replaces the remembered `failed`. The list equals the truth. |
| `SeenActive` with `DropMode = "stale_failed_child"` | The same function at `9f31fc9b`, before the fix | none (earlier code) | The remembered `failed` wins over every listing. A reworked child is not seen as active. |

`FinishReply` now takes `SeenActive(ac, rw)` where it took `ac`. The invariants still read `activeChildren`, the truth.

| Case | Mode | Result |
|---|---|---|
| `comparison.wait-1-0-88-stale-failed-child` | 1.0.88 before the fix | Expected safety violation: `ActiveChildKeepsWait`. The trace ends with `source = "child_update"`, `activeChildren = TRUE`, `reworkedChild = TRUE` and `outcome = "dropped"`. |
| `wit.wait-keep-reworked-child` | The fix | Expected reachability counterexample: a wait with a reworked child reaches `outcome = "resumed"`. |
| `timer.wait-drop-resolved-child` | The fix | PASS on all 7 invariants: 11,866 states generated, 11,431 distinct states (7,831 before `reworkedChild`). |

The repository test is `packages/sdk/test/local/retry-exhausted-child-parent.test.js`. It drives the real
1.0.88 orchestration through the fixed path. On the code before the fix, the same test fails with the trace of
the comparison case.

Model limits of this change:

- The listing is the child's state at the moment of the read. A listing that is older than the child's state is not modelled.
- A child in a retry backoff reads `error`, as a parked child does. The model has one `reworkedChild` flag and no backoff step.
- `wait_for_agents` and the count for the 100-child limit read the same list. The model covers only the interrupted wait.

## Audit fix of 2026-12-13: the opening prompt is recorded once (issue #513)

Finding 1 of the same audit. `OpeningPrompt.tla` is a new directed model. No other model of the folder covers
which prompt records a turn writes. One action, `Attempt`, is one attempt of the opening prompt together with
the orchestration's step after it. Five code comments name it.

| Model | Code | `TLA+:` comment | What it says |
|---|---|---|---|
| The attempt's input: `mark`, `retry`, `told` | `orchestration/turn.ts` `processPrompt`, the `runTurn` input (`bootstrap`, `retryCount`, `promptRecorded`) | `turn.ts`, at the field `promptRecorded` | An attempt carries the prompt's bootstrap flag, its retry count, and whether an earlier attempt returned. |
| `Push` and `Opening`, Mode `"fix"` | `session-proxy.ts` `runTurn`, `recordsPrompt`; `isSessionOpeningPrompt` | `session-proxy.ts`, above `recordsPrompt` | An opening prompt gives its record to turn start unless `promptRecorded` is set. Any other prompt gives it on a first attempt. |
| `wrote`, `high'` | Migration 0109, `cms_turn_start`: `p_turn > v_high`, then `turn_high = p_turn` | none (SQL of release 0.8.25) | One transaction writes a record without ids only on the turn's first start. `high = 0` stands for `turn_high = -1`. |
| `mark' = mark` | `orchestration/turn.ts` `retryContinueOverrides`: `bootstrapPrompt: true` on both phases | `turn.ts`, above the function | A retry keeps its prompt's flag. |
| `told'` after `out = "error"`, and `idx' = idx + 1` | `orchestration/turn.ts` `handleTurnResult`, case `error`: `promptRecorded` in the retry context, set for a bootstrap prompt with a sender | `turn.ts`, at that field | An attempt that returned ran its turn start, and its retry has the next turn index. The model's prompt has the flag and a sender. Any other prompt never gets the field. |
| `next = "handoff"`: `retry' = 0`, `mark` and `told` kept | `orchestration/turn.ts` `handleConnectionClosedRetry`: `ownedRetryOverrides(..., true, rc.promptRecorded)` with `retryCount: 0` | `turn.ts`, at that call | The fresh attempt after a lossy handoff keeps the flag and `promptRecorded`. |
| `told` across a continue-as-new | `orchestration/state.ts` `OwnedRetry.promptRecorded`, `restoreOwnedRetry`, `ownedRetryOverrides`; `queue.ts`, the dispatch of the owed retry | none | The model has one execution. The carry is covered by the native test. |
| `Repeat` | A new message with the same text and sender: the same worker rule, with no flag | none | It is a first attempt at a new turn index. |
| Mode `"transcript"` | `session-proxy.ts` at `9f31fc9b`: `mayRerunOpeningPrompt`, `openingPromptRerunState` | none (removed code) | Only the first attempt has the flag. The worker reads the transcript: empty, recorded, or other. |
| Mode `"first_only"` | `orchestration_1_0_87/turn.ts` `retryContinueOverrides` with the worker of the fix | none (frozen code) | A later attempt has no flag and no `promptRecorded`. |

| Case | Mode and fault | Result |
|---|---|---|
| `op.fix` | `fix` | PASS on `AtMostOnce`, `RecordedWhenStarted`, `OpeningMarked` and `RepeatRecorded`: 954 states generated, 562 distinct states. |
| `comparison.op-transcript-records-once` | `transcript`, reads work | PASS on `AtMostOnce`, `RecordedWhenStarted` and `OpeningMarked`. |
| `comparison.op-transcript-foreign-handoff` | `transcript`, another prompt's lossy handoff | Expected violation of `RepeatRecorded`: audit finding 1, first case. |
| `comparison.op-transcript-own-handoff` | `transcript` | Expected violation of `RepeatRecorded`. A trace that TLC found beside the audit's: the opening prompt's own handoff, after which no attempt starts a turn. |
| `comparison.op-transcript-read-fails` | `transcript`, a read can fail | Expected violation of `AtMostOnce`: audit finding 1, second case. |
| `comparison.op-first-only-missing-row` | `first_only` | Expected violation of `RecordedWhenStarted`: the known limit. |
| `comparison.op-first-only-second-copy` | `first_only` | Expected violation of `AtMostOnce`: the known limit. |
| `fault.op-no-recorded` | `fix`, the orchestration never sends `promptRecorded` | Expected violation of `AtMostOnce`. |
| `fault.op-retry-never-records` | `fix`, the worker records on a first attempt only | Expected violation of `RecordedWhenStarted`. |
| `wit.op-retry-records`, `wit.op-fresh-attempt-skips`, `wit.op-repeat-after-foreign-handoff` | `fix` | 3 of 3 expected reachability counterexamples. |

Repository tests: `packages/sdk/test/local/opening-prompt-record.test.js` runs the worker's rule on each kind of
attempt, with the two cases of the audit. `opening-prompt-native.test.js` reads the attempts' inputs from the
real orchestration, on 1.0.88 and on the frozen 1.0.83.

Model limits of this change:

- `RecordedWhenStarted` rests on one fact of the worker: every result that `runTurn` returns comes after its turn start. The model has no attempt that returns before it.
- Four things are not modelled: an opening prompt with client message ids, and the activity name without turn control. Also a gate that holds the prompt, and more than one lossy handoff.
- The model has one session and one opening prompt. Another prompt appears only as its lossy handoff event (`ForeignHandoffStep`).
