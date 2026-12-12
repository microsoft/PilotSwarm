# Latest-1.0.88 correspondence (batch ex1: issues #466 and part of #402)

1.0.87 is frozen in `packages/sdk/src/orchestration_1_0_87/`. 1.0.88 is the live
`packages/sdk/src/orchestration/`. This note records why 1.0.88 was opened,
maps the `ex1` changes in `OwnedRetry.tla` to the TypeScript implementation,
and summarizes the TLC verification results.

## Why 1.0.88

On retry exhaustion (`state.retryCount >= MAX_RETRIES`) in `handleGenericRetry`,
1.0.88 adds durable yields and changes status projection on park:

1. Sets `state.blockedError = { message: exhaustedMessage }`, so `dequeueMessages`
   parks in `customStatus.status = "error"` (`retriesExhausted: true`) instead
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

| Model element | Code location (`packages/sdk/src/`) | Semantics |
|---|---|---|
| `RetryExhausted` (`ExhaustMode = "fix"`) | `orchestration/turn.ts` `handleGenericRetry` | Sets `blockedError`, `latestResp = "error"`, `cmsState = "error"`, `durableEvent = TRUE`, and notifies parent when `HasParent`. |
| `RetryExhausted` (`ExhaustMode = "legacy"`) | `orchestration_1_0_87/turn.ts` `handleGenericRetry` | Updates `cmsState = "error"` only; omits `blockedError`, `latestResp`, `durableEvent`, and parent notice. |
| `Park` | `orchestration/queue.ts` `dequeueMessages` | Sets `customStatus = "error"` when `blockedError` is true, else `"idle"`. |
| `StatusRead` | `client.ts` `_getSessionInfo` + `session-status.ts` `resolveStaleRunningRowRecovery` | Leaves `cmsState = "error"` untouched while `customStatus = "error"`; recovers stale `cmsState` when `customStatus # "error"`. Fault `"client-wipes-error"` models pre-fix `client.ts`. |
| `ContinueAsNew` (`blockedError`) | `orchestration/lifecycle.ts` `continueInput` & `orchestration/state.ts` `createInitialState` | Carries `blockedError` across continue-as-new. |
| `FinishTurn` / `LaterSuccess` | `orchestration/turn.ts` `processPrompt` & `orchestration/queue.ts` `dequeueMessages` | Clears `blockedError` and resets `cmsState = "idle"` on a succeeding turn while leaving `durableEvent = TRUE` intact. |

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
   `deleteSession` delete path.

## Model limits

- `OwnedRetry.tla` allows at most one retry exhaustion per trace, so `parentCount <= 1` in `Inv_ExhaustedNotifiesParent` bounds single-exhaustion traces (in code, each exhausted turn notifies `parentSessionId` once, so a later follow-up turn that also exhausts sends a second notice).
