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

## Delta review of 2026-12-13: a listing that shows a child in state error (ruling R5)

A child that used up its retries is parked in state `error`. A child whose turn failed after a new prompt is in a
retry backoff, and it reads `error` too: it retries by itself. The parent remembers both as `failed`
(`SeenActive` is false for them). At `1dd04397` the parent dropped the rest of an interrupted wait for a child in a backoff.
Orchestration 1.0.87 has no such rule and keeps the wait.

| Model | Code | `TLA+:` comment | What it says |
|---|---|---|---|
| `backoffChild`, `parkedChild`, `ErrorListed` | The post-turn listing of `refreshTrackedSubAgents`: a child whose `status` is `error` | none | The listing shows a child in state `error`. It cannot say whether the child is parked or retries by itself. |
| `ListingResolves`, DropMode `"drop_resolved_child"` | `orchestration/turn.ts` `childListingResolvesWait`; `processPrompt` passes it to `handleTurnResult` as `childListingVerified` | `turn.ts`, in `childListingResolvesWait` (`FinishReply`) | The listing lets the rule decide only when it was read and shows no child in state `error`. |
| `ListingResolves`, DropMode `"error_child_resolves"` | The same call at `1dd04397`: `childListing !== null` | none (earlier code) | Every listing that was read lets the rule decide. |
| `SeenActive(ac, rw, bk)` | `orchestration/agents.ts` `refreshTrackedSubAgents`, `worksAgain` | `agents.ts`, above `const worksAgain` (`SeenActive`) | Unchanged code. A listing that shows `error` keeps the remembered `failed`, so the list never shows a child in a backoff as active. |

| Case | Mode | Result |
|---|---|---|
| `timer.wait-drop-resolved-child` | The fix | PASS on all 8 invariants, with the new `ErrorListingKeepsWait`: 29,866 states generated, 29,431 distinct states. |
| `comparison.wait-1-0-88-error-child-resolves` | 1.0.88 at `1dd04397` | Expected safety violation: `ActiveChildKeepsWait`. The trace ends with a child in a backoff and `outcome = "dropped"`. |
| `wit.wait-keep-backoff-child` | The fix | Expected reachability counterexample: a wait with a child in a backoff reaches `outcome = "resumed"`. |
| `wit.wait-keep-parked-child` | The fix | Expected reachability counterexample: a wait with only a parked child reaches `outcome = "resumed"`. |

`NoDuplicateTurnAfterResolvedChild` now requires a listing with no child in state `error`. A parked child keeps the wait, as on 1.0.87.
The repository test is `packages/sdk/test/local/child-retry-backoff-parent.test.js`, on the real 1.0.88 orchestration.

Model limits of this change:

- One flag stands for the kind of the one child that is at work. A reworked child and a child in a backoff at the same time are not modelled.
- `wait_for_agents` and the count for the 100-child limit read the parent's list. The model covers only the interrupted wait.

## Audit fix and delta review of 2026-12-13: the opening prompt is recorded once (issue #513)

Finding 1 of the same audit, and rulings R1 to R3 of the review of the audit-fix delta (head `1dd04397`).
`OpeningPrompt.tla` is a directed model. No other model of the folder covers which prompt records a turn writes.
`Attempt` is one attempt of the opening prompt that no gate refuses, together with the orchestration's step after it.
`Hold` is one attempt that a gate refuses, together with the hold path. Code comments name both.

| Model | Code | `TLA+:` comment | What it says |
|---|---|---|---|
| The attempt's input: `mark`, `retry`, `told` | `orchestration/turn.ts` `processPrompt`, the `runTurn` input (`bootstrap`, `retryCount`, `promptRecorded`) | `turn.ts`, at the field `promptRecorded` (`Attempt`) | An attempt carries the prompt's bootstrap flag, its retry count, and the bit. |
| `Push` and `Opening`, Mode `"fix"` | `session-proxy.ts` `runTurn`, `recordsPrompt`; `isSessionOpeningPrompt` | `session-proxy.ts`, above `recordsPrompt` (`Attempt`) | An opening prompt gives its record to turn start unless the bit is set. Any other prompt gives it on a first attempt. |
| `wrote`, `high'` | Migration 0109, `cms_turn_start`: `p_turn > v_high`, then `turn_high = p_turn` | none (SQL of release 0.8.25) | One transaction writes a record without ids only on the turn's first start. `high = 0` stands for `turn_high = -1`. |
| `confirmed` | `session-proxy.ts` `runTurn`: `openingRecordOffered`, and `openingRecorded` after `tc.started = true` | `session-proxy.ts`, after `tc.started = true` (`Attempt`) | Turn start took the record: it wrote it, or the turn index had started before. |
| `RowKnows` | `session-proxy.ts` `withOpeningRecord`: the read of the session row, `turnHigh >= tc.turn`, when the attempt did not start its turn | `session-proxy.ts`, above `withOpeningRecord` (`Attempt, Hold`) | An attempt that ends before its turn start learns that its turn index already started. |
| `mark' = mark` | `orchestration/turn.ts` `retryContinueOverrides`: `bootstrapPrompt: true` on both phases | `turn.ts`, above the function (`Attempt`) | A retry keeps its prompt's flag. |
| `ToldAfter`, Mode `"fix"` | `orchestration/turn.ts` `handleTurnResult`, case `error`: `promptRecorded: result.promptRecorded === true` | `turn.ts`, at that field (`Attempt`) | The retry gets the result's bit. An error before turn start sets it only when the session row says so. A throw gives no result and keeps the bit. |
| `idx' = idx + 1` for `"error"` and `"error_before"` | `orchestration/turn.ts` `processPrompt`: `state.iteration++` for every result that is no gate refusal | none | A returned error raises the turn index, also one returned before turn start. |
| `next = "handoff"`: `retry' = 0`, `mark` and `told` kept | `orchestration/turn.ts` `handleConnectionClosedRetry`: `ownedRetryOverrides(..., true, rc.promptRecorded)` with `retryCount: 0` | `turn.ts`, at that call (`Attempt`) | The fresh attempt after a lossy handoff keeps the flag and the bit. |
| `told` across a continue-as-new | `orchestration/state.ts` `OwnedRetry.promptRecorded`, `restoreOwnedRetry`, `ownedRetryOverrides`; `queue.ts`, the dispatch of the owed retry | none | The model has one execution. The carry is covered by the native tests. |
| `Hold`, `HoldKnows`, Mode `"fix"` | `orchestration/turn.ts` `heldPromptRecorded`, `holdForWorkspace`, the budget hold in `handleTurnResult`, and `if (!alreadyRecorded)` in `stashBudgetRefusedPrompt` | `turn.ts`, above `if (!alreadyRecorded)` (`Hold`) | The hold path writes the record only when the refused attempt's result has no bit. The result has it when the input had it, or when the session row says so. |
| `phase' = "done"` after `Hold` | `orchestration/turn.ts` `stashBudgetRefusedPrompt`: the prompt goes to `state.budgetStash`; `processPrompt` sends it as `stashedPrompts` | none | A later turn gives the held prompt to the model. No step records it again. |
| `Repeat` | A new message with the same text and sender: the same worker rule, with no flag | none | It is a first attempt at a new turn index. |
| Mode `"returned"` | The code at `1dd04397`: `promptRecorded: isBootstrap === true && sender !== undefined` in the error case; `state.retryCount > 0` in `holdForWorkspace`; no rule in the budget hold | none (earlier code) | Every returned error sets the bit. The workspace hold takes a retry for recorded. The budget hold always writes. |
| Mode `"transcript"` | `session-proxy.ts` at `9f31fc9b`: `mayRerunOpeningPrompt`, `openingPromptRerunState` | none (removed code) | Only the first attempt has the flag. The worker reads the transcript: empty, recorded, or other. |
| Mode `"first_only"` | `orchestration_1_0_87/turn.ts` `retryContinueOverrides` with the worker of the fix | none (frozen code) | A later attempt has no flag and no bit. |

| Case | Mode and environment | Result |
|---|---|---|
| `op.fix` | `fix`, with early returned errors and both gates | PASS on `AtMostOnce`, `RecordedWhenStarted`, `Delivered`, `OpeningMarked` and `RepeatRecorded`: 12,044 states generated, 7,793 distinct states. |
| `comparison.op-returned-records-once` | `returned`, no early error, no gate | PASS on the same five promises. |
| `comparison.op-returned-early-error` | `returned`, early returned errors | Expected violation of `Delivered`: an error before turn start, and the retry that completes records nothing. |
| `comparison.op-returned-workspace-hold-lost` | `returned`, the workspace gate | Expected violation of `Delivered`: a throw before turn start, and the hold on the retry writes nothing. |
| `comparison.op-returned-workspace-hold-twice` | `returned`, the workspace gate | Expected violation of `AtMostOnce`: the hold on the fresh attempt after a lossy handoff writes a second record. |
| `comparison.op-returned-budget-hold-twice` | `returned`, the budget gate | Expected violation of `AtMostOnce`: the hold on a later attempt writes a second record. |
| `comparison.op-transcript-records-once` | `transcript`, reads work | PASS on `AtMostOnce`, `RecordedWhenStarted` and `OpeningMarked`. |
| `comparison.op-transcript-foreign-handoff` | `transcript`, another prompt's lossy handoff | Expected violation of `RepeatRecorded`: audit finding 1, first case. |
| `comparison.op-transcript-own-handoff` | `transcript` | Expected violation of `RepeatRecorded`. A trace that TLC found beside the audit's: the opening prompt's own handoff, after which no attempt starts a turn. |
| `comparison.op-transcript-read-fails` | `transcript`, a read can fail | Expected violation of `AtMostOnce`: audit finding 1, second case. |
| `comparison.op-first-only-missing-row` | `first_only` | Expected violation of `RecordedWhenStarted`: the known limit. |
| `comparison.op-first-only-second-copy` | `first_only` | Expected violation of `AtMostOnce`: the known limit. |
| `fault.op-no-recorded` | `fix`, the orchestration never sends the bit | Expected violation of `AtMostOnce`. |
| `fault.op-retry-never-records` | `fix`, the worker records on a first attempt only | Expected violation of `RecordedWhenStarted`. |
| `fault.op-bit-on-return` | `fix`, every returned error sets the bit | Expected violation of `Delivered`. |
| `fault.op-ignores-row` | `fix`, no read of the session row | Expected violation of `AtMostOnce`. |
| `fault.op-hold-ignores-bit` | `fix`, the hold path reads only the session row | Expected violation of `AtMostOnce`. |
| The 8 `wit.op-*` cases | `fix`, with early returned errors and both gates | 8 of 8 expected reachability counterexamples. |

The witnesses reach these states: a retry writes the record; the fresh attempt after a lossy handoff starts its turn and writes nothing;
a repeat after another prompt's handoff is recorded; an attempt after an early returned error writes the record;
an early returned error learns from the session row; the hold path writes for a later attempt; it skips by the bit; it skips by the row.

TLC found one trace on the first form of the fix. An attempt writes the record and throws. The retry returns an error before turn start,
and the next attempt writes a second record. That form read the session row only for a gate's wait. The read now runs on every early end.
`fault.op-ignores-row` keeps the trace.

Repository tests: `packages/sdk/test/local/opening-prompt-record.test.js` runs the worker's rule on each kind of attempt.
`opening-prompt-native.test.js` reads the attempts' inputs from the real orchestration, on 1.0.88 and on the frozen 1.0.83.
`opening-prompt-gates.test.js` runs the early error, the trace above and the workspace gate on the real orchestration.
`opening-prompt-held.test.js` runs the budget gate and the admission read with the real activity and the real turn end.

Model limits of this change:

- The hold path's write is one activity that runs once. A write whose reply is lost, and that runs again, is not modelled. It is the same for every held prompt.
- An earlier attempt can still run on a worker that lost its lock. A turn that it starts after a later attempt was refused is not modelled.
- Four more things are not modelled: an opening prompt with client message ids, and the activity name without turn control. Also more than one lossy handoff, and the turn that gives a held prompt to the model.
- The model has one session and one opening prompt. Another prompt appears only as its lossy handoff event (`ForeignHandoffStep`).
