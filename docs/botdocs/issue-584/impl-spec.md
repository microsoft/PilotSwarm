# Implementation spec: issue #584

Read `design-spec.md` first. Paths are under `packages/sdk/` unless they start with `docs/`. The steps are in order.

## Part 1: the stored visit

| Step | File | Change |
|---|---|---|
| 1 | `src/migrations/workflow-turn-visit-0113.ts` | New. The column `sessions.workflow_turn_visit`, `cms_workflow_newest_visit`, the six-argument `cms_turn_start`, the five-argument form that calls it, and the backfill. |
| 2 | `src/cms-migrations.ts` | Register version `0113`, name `workflow_turn_visit`. |
| 3 | `src/migrations/0113_diff.md` | The diff note. |
| 4 | `src/cms.ts` | `turnStart` takes an optional last argument `promptIds`. The SQL call gets the sixth argument only when it is given. |
| 5 | `src/session-proxy.ts` | Turn start passes the turn's client message ids. |
| 6 | `src/workflow/store.ts` | `readTurnVisit` reads `workflow_turn_visit` for a turn whose ids name no visit. The search of `session_events` goes away. |

```sql
-- inside cms_turn_start, after the row lock and the stale check
v_visit := COALESCE(cms_workflow_newest_visit(p_session, array_append(v_named, v_visit)), v_visit);
```

## Part 2: a refused turn is kept

| Step | File | Change |
|---|---|---|
| 1 | `src/types.ts` | Optional fields: `workflowStep` on a gate's wait, `notRun` on a stopped turn, `returnedChildDigest`, `promptChildDigest`, `queuedChildDigests` and `epochBootstrap` on the orchestration input. |
| 2 | `src/session-proxy.ts` | `withWorkflowStep` marks a gate's wait when `readWorkflowLineage` says that the session is an agent state's. A turn that is not run for its visit returns `notRun: true`. |
| 3 | `src/orchestration/state.ts` | `OwnedRetry` gets the optional fields `refused`, `note` and `childDigest`, checked on restore. `gateHoldsTurn(state)`. `TurnAttempt`, what an attempt starts with. |
| 4 | `src/orchestration/turn.ts` | `processPrompt` records the attempt in `runtime.turnAttempt`, and takes `refused` (words and note apart, nothing parsed). `keepRefusedTurn` puts the refused attempt in `ownedRetry`. Both gates use it when `workflowStep` is set. |
| 5 | `src/orchestration/queue.ts` | While `gateHoldsTurn`: `decide` starts nothing, queued work does not release the timer, and an arriving prompt or provider wake ends the wait. `fireActiveTimer` clears a gate's timer without a wake item. |
| 6 | `src/orchestration/lifecycle.ts` | "Retry now", a workspace change and a model switch end the wait with no wake text. A context regeneration with a turn owed, refused or failed, puts its package in `state.epochBootstrap`. |
| 6a | `src/orchestration/turn.ts` | The package goes before the turn's own note until the epoch is proven. The kept turn and a retry do not hold it. A gate's refusal proves no epoch. A kept turn does not set the session's task context. |
| 6b | `src/orchestration/queue.ts` | A provider wake starts no turn while a refused turn is owed. `duplicateClientMessageIds` also knows the ids of the owed turn and of every queued prompt. |
| 7 | `src/provider-budgets.ts`, `src/provider-wake.ts` | `PROVIDER_WAKE_SENDER` and `isProviderWakeSender`. |

```ts
/** A refused turn waits for a gate: it is owed, and the gate's timer is armed. */
export function gateHoldsTurn(state: DurableSessionState): boolean {
    return state.ownedRetry?.refused === true && timerGate(state.activeTimer) !== undefined;
}
```

## Part 3: what outlives a turn that is not run

| Step | File | Change |
|---|---|---|
| 1 | `src/orchestration/lifecycle.ts` | `takeChildDigestForTurn` puts the buffered updates into a turn's text and keeps them as data. `joinChildDigests` is the existing join, as a function. |
| 2 | `src/orchestration/turn.ts` | On `notRun`, the attempt's updates go to `state.returnedChildDigest` (`returnChildDigest`). A failed turn's retry carries them too. |
| 3 | `src/orchestration/state.ts` | `returnedChildDigest` is apart from `pendingChildDigest`. It opens no window and starts no turn, and `bufferChildUpdate` does not touch it. |
| 4 | `src/orchestration/lifecycle.ts`, `turn.ts` | `takeReturnedChildDigest`: `processPrompt` takes the given-back updates for every turn that starts, and leaves out what the turn's text holds as new or newer. It passes no length limit to `buildPendingChildDigestSystemPrompt`, whose default stays 600 characters. `joinReturnedDigest` joins given-back updates with newer ones. A newer entry with a cut copy of the same answer keeps the whole answer. |
| 5 | `src/orchestration/queue.ts` | `markCarriedWork`: when a queued prompt has no room for the updates' data, they go to `state.queuedChildDigests` under a key that the item names. `takeQueuedChildDigest` takes them when the prompt leaves the queue. |
| 6 | `src/orchestration/agents.ts` | `keepAgentWaitResults`: the settled results that end an agent wait, as the follow-up tells them, stay as data in `state.promptChildDigest`, beside the follow-up's text. The status and the update type always come from the settled sub-agent. A buffered note gives only its summary, and only when its text is still the newest. |
| 7 | `src/session-proxy.ts` | `readLaterVisitStarted`: a turn that names an ended visit leaves the schedule of a later one. |
| 8 | `src/orchestration/workflow-turn-failure.ts`, `queue.ts` | `oweWorkflowPromptLoss`: `reportUnstoredItems` owes a report for lost prompts that name a visit. `settleWorkflowPromptLoss` makes it. After a failure, `drain` makes it again 60 s later (`promptLossReportFirst`, `dequeueOrReportPromptLoss`). That holds before an armed timer, before a pending intake write, and in an idle session. `reportDuePromptLoss` makes a report that is due at the start of each pass of `drain`, so a busy queue does not hold it back. |
| 9 | `src/workflow/agent-turn-failure.ts`, `src/workflow/store.ts` | With `undelivered`, `reportWorkflowAgentTurnFailure` fails only the visits that the prompts name. `completeNode` with `unlessStartedIn` locks the agent session's row and decides nothing for a visit that a turn has started for. |
| 10 | `src/session-proxy.ts` | A report with `undelivered` has the signals tag. The activity is not new, so the pinned list of durable operations does not change. |

## Part 4: models and documents

| Step | File | Change |
|---|---|---|
| 1 | `docs/formal/workflow/continued-session/WfTurnVisit.tla` | New module and 31 cases (`gen-cases.py`), `CORRESPONDENCE-issue584.md`, the README and `SHA256SUMS`. |
| 2 | `docs/formal/session-orchestration/` | `OwnedRetry.tla` (6 cases), `OpeningPrompt.tla` (5), `DigestWindow.tla` (4), `ChildDelivery.tla` (5), `DeliveryIdentity.tla` (3), `CarriedGiveBack.tla` (5), `CORRESPONDENCE-issue584-gr1.md`. |
| 3 | `docs/formal/session-consistency/TurnConsistency.tla` | `TStart` stores the visit. 7 cases (`gen-cases.py`), promise P10. |
| 4 | `docs/developer/building/workflow-sessions.md`, `docs/architecture/orchestration/design.md`, `docs/proposals/session-workspaces.md` | The rule of the turn's visit, and the kept turn. |
