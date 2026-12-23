# Design: the turns of a continued agent step belong to its current cycle (issue #584)

Status: **IMPLEMENTED**, with the limits in section (f). Base: `main` at `d96843fa8`. Session orchestration 1.0.89 is edited in place (see section h).

## (a) Summary

A Workflow agent step that keeps one agent session across its cycles can stop making progress for the rest of a cycle. Its later turns are dropped, because the runtime ties them to the previous cycle, or because the new cycle's task was lost before it started. The fix stores the current cycle when a turn starts, and keeps a refused turn so that it starts again unchanged.

## (b) Background

A Workflow step with `session: continue` sends each cycle's task as a prompt to the same agent session. The agent often starts sub-agents and waits. The turns that follow (a finished wait, a sub-agent's report) carry no cycle id, so the runtime must know which cycle they work for. A turn whose cycle is over is not run.

| Name | Meaning |
|---|---|
| Visit | One cycle of the step. Its id looks like `nx-…`. It is `pending`, then decided. |
| Prompt id | The id that a visit's prompt carries. It names the visit. |
| Turn start | The database function `cms_turn_start`. It runs in one transaction when a turn starts. |
| Gate | A check before turn start: is the working folder attached, does the provider's budget allow a turn. A gate can refuse a turn. |
| `readTurnVisit` | Answers "which visit does this turn work for?". |

## (c) Repro

Cycle 4 is over. Cycle 5 is `pending`. A sub-agent from cycle 4 has just reported, and its report waits in the session.

| Step | What happens | The session's newest recorded prompt id |
|---|---|---|
| 1 | Cycle 5's prompt arrives. The waiting report is added behind it. | cycle 4 |
| 2 | The text now starts with `[SYSTEM:` and ends with `]`. The runtime takes all of it for a system note, and records no prompt. | cycle 4 |
| 3 | The turn runs. The model reads the task, starts six sub-agents and calls `wait` for 2,400 s. | cycle 4 |
| 4 | A sub-agent reports. The new turn has no prompt id. `readTurnVisit` searches the message records and finds cycle 4. | cycle 4 |
| 5 | Cycle 4 is over, so the turn is not run. The report never reaches the model. | cycle 4 |
| 6 | The wait ends. The same happens. Nothing else wakes the session. | cycle 4 |

The person who runs the Workflow sees a normal pending step until its deadline, here 170 minutes after it started.

A second way to the same result: at step 1 a gate refuses the turn. Cycle 5's prompt is then thrown away, and the next try has no task and no id.

## (d) Why it happens

There are two separate defects.

**The visit is guessed.** Turn start does not store which visit the turn works for. A later turn without an id searches the message records for the newest prompt that names a visit. Message records are kept for the transcript, and several rules leave a prompt id out of them. One of these rules is the repro. Another skips the whole record when any one of a merged turn's ids is already known.

**A gate throws the prompt away.** When a gate refuses a turn, the runtime keeps a person's words for later and drops the runtime's own wake-ups. It tells them apart by the text `[SYSTEM:`. A visit's prompt starts with the same text, so it is dropped.

| Claim | Evidence at `d96843fa8` |
|---|---|
| The visit is searched in message records | `packages/sdk/src/workflow/store.ts`, line 7737 |
| A report behind the prompt makes all of it a note | `orchestration/utils.ts`, line 123, `orchestration/queue.ts`, line 1360, `orchestration/turn.ts`, line 501 |
| Such a turn records no prompt | `session-proxy.ts`, line 5513 |
| One known id skips the whole record | `migrations/turn-control-attempt-fence-0109.ts`, line 53 |
| A turn whose visit is over is not run | `session-proxy.ts`, line 5670 |
| A gate drops a prompt that starts with `[SYSTEM:` | `orchestration/turn.ts`, line 1148 |

## (e) The fix

**Rule 1.** Turn start stores the visit that the turn works for, in its own transaction. A turn without a prompt id works for the stored visit. Nothing searches message records.

**Rule 2.** A gate that refuses a turn of an agent step's session keeps that turn as data: words, note, ids, sender, images and required tool. When the gate's wait ends, the turn starts again as itself, before anything else.

**Rule 3.** What belongs to the session does not end with a turn that is not run. That holds for sub-agents' reports, the resume package of a new conversation, and the current cycle's schedule.

The same scenario with the fix. Steps that differ are bold.

| Step | What happens | Stored visit |
|---|---|---|
| 1 | Cycle 5's prompt arrives. The waiting report is added behind it. | cycle 4 |
| **2** | **The turn starts. Its prompt id names cycle 5, so turn start stores cycle 5. How the text was split does not matter.** | **cycle 5** |
| 3 | The model reads the task, starts six sub-agents and calls `wait`. | cycle 5 |
| **4** | A sub-agent reports. The new turn has no prompt id. **It works for the stored visit, cycle 5, which is pending.** | cycle 5 |
| **5** | **The turn runs. The model reads the report.** | cycle 5 |
| **6** | **The wait ends and its turn runs. The agent completes cycle 5.** | cycle 5 |

The second path, a gate that refuses step 1's turn:

| Step | What happens | Kept turn |
|---|---|---|
| 1 | Cycle 5's prompt arrives and its turn is about to start. | none |
| **2** | The folder is not attached. The gate refuses. **The whole turn is kept, and nothing is recorded.** | **cycle 5's task, the report, the id** |
| 3 | A session message arrives. **It waits behind the kept turn. The gate is asked once more and refuses.** | the same |
| **4** | The gate's timer ends and the folder is attached. **The kept turn starts, with the same text and id. Turn start records the prompt and stores cycle 5.** | none |
| 5 | The session message runs as the next turn, in cycle 5. | none |

If cycle 5 is over at step 4, its kept turn is not run. The reports that it held are given back, and the next turn that starts takes them. That is also true when cycle 6's prompt was queued before. Another visit's prompt never replaces the kept one.

### Contracts

| Part | Contract |
|---|---|
| `sessions.workflow_turn_visit` | Nullable text. The newest visit that a turn of this session was started for. `NULL` for a session that is not a Workflow agent state's. |
| "Newest" | The Workflow store's order: the outer parallel state's ordinal, then the visit's ordinal. Never the order of arrival. So a prompt that arrives late never moves the stored visit back. |
| `cms_turn_start`, six arguments | The sixth is the turn's prompt ids. A stale turn index stores nothing. |
| `cms_turn_start`, five arguments | Kept for older workers. It passes on the ids of the prompt records in the same call. |
| Gate refusal | Has `workflowStep: true` when the Workflow store names the session as an agent step's. A failed read fails the attempt, which is retried. |
| Turn that is not run | Has `notRun: true`, so the session gives its reports back. |
| `ownedRetry.refused` | The kept turn, in the slot that already holds a failed turn's retry. It is due when no gate's timer is armed. |
| A report's data | A turn's text holds reports as text. The same reports stay as data until the turn has run. The queued prompt carries them, or the session's state when the prompt has no room. An agent wait's result is kept the same way. |
| An agent wait's result | Its status and update type are those of the sub-agent that ended the wait. An older note of the same sub-agent gives neither its status nor its next wake. |
| A given-back report | It has a place of its own (`returnedChildDigest`), so a report of another sub-agent that comes later does not keep it back. It starts no turn. Every turn that starts takes it. A newer report of the same sub-agent in that turn's text replaces it. It is told once, like any buffered update: its status, its summary and the first 600 characters of its result. The sub-agent keeps the full answer. Section (f) has the one order of arrival in which it is told twice. |
| Schedule (`cron`, `cron_at`) | It belongs to the newest visit that a turn was started for. A late turn of an earlier visit leaves it. |
| Duplicate prompt | A prompt whose id is owed or queued is known, however many ids came later. |
| Prompt that the session's queue cannot take | The visit that it names fails with `execution_failed`. A failed report is made again every 60 s on a timer of its own: no turn, gate or message is needed. An armed timer or a pending intake write that is due later does not delay it. Messages that never stop do not either. After a report comes due, the session takes at most 50 more messages before it makes it. A turn that is running then ends first. A lost message that names no visit makes no report. |
| A lost second copy | A visit that a turn has started for never fails for it. The check and the decision are one transaction, under the row lock that turn start takes. |
| Who runs the report | The existing activity `reportWorkflowAgentTurnFailure`, with the input field `undelivered` and the tag that only workers of 1.0.89 declare. A released worker never gets it. The report of a failed turn keeps its tag and input. No durable operation is added, so the pinned list of them stays as it is. |

The slot of the failed turn's retry already gives what a refused turn needs: it goes before every other turn, and every continue-as-new carries it. What arrives meanwhile stays in the session's own queue.

What ends the wait of a kept turn:

| Event | Effect |
|---|---|
| The gate's timer fires; "retry now"; a workspace set or clear | The kept turn starts. No wake text is sent. |
| The provider's wake message, known by its stamped sender | The kept turn starts. The wake starts no turn, nor does a second one before the kept turn runs. |
| Another prompt arrives | It is queued as it is. The gate is asked once for each arrival. |
| A model switch | The kept turn starts on the new model. |
| A context regeneration | The owed turn is the first of the new conversation, also when it is a failed turn's retry by then. The resume package is sent with every turn until one has run. |

### What this adds

| Kind | Name |
|---|---|
| Column | `sessions.workflow_turn_visit` |
| SQL functions | `cms_workflow_newest_visit`; `cms_turn_start` with a sixth argument |
| Migration | `0113_workflow_turn_visit`, exported as `workflowTurnVisitMigration` |
| Optional argument | `SessionCatalog.turnStart(…, promptIds?)` |
| Optional argument of `WorkflowStore.completeNode` | `{ unlessStartedIn }` |
| Optional activity input field | `undelivered` of `reportWorkflowAgentTurnFailure`, only for a lost prompt that names a visit. A report with it has the signals tag. |
| Value of an existing event field | `cause: "agent_prompt_lost"` on `workflow.state_failed`, for a visit whose prompt was lost |
| Database reads and locks | Turn start that names a visit: one call of `cms_workflow_newest_visit`. A gate's refusal, in every session of a deployment with a Workflow store: one `readWorkflowLineage`. A turn that names an ended visit: one more `readTurnVisit`. A report of a lost prompt: the agent session's row, locked, in the decision's transaction. |
| Reads of the session's own queue | Each arriving prompt with an id: one scan of the queued prompts (at most 20 buckets), to know a copy |
| Stored field in `workflowPromptLoss` | `retryAtMs`: when the next try is due, in milliseconds since the Unix epoch. It is written after a failed try and goes with every continue-as-new. It is absent until a try has failed, and after a new lost prompt joins the report. |
| Timer | 60 s, only while a report of a lost prompt has failed |
| Optional result fields | `workflowStep` on a gate's wait; `notRun` on a stopped turn |
| Optional orchestration input fields | `ownedRetry.refused`, `ownedRetry.note`, `ownedRetry.childDigest`, `returnedChildDigest`, `promptChildDigest`, `queuedChildDigests`, `epochBootstrap`, `workflowPromptLoss` |
| Optional field of a queued prompt | `carriedChildDigestKey` |
| Session state, in memory | `returnedChildDigest`, `promptChildDigest`, `queuedChildDigests`, `epochBootstrap`, `workflowPromptLoss`; for one turn: `runtime.turnAttempt`, `runtime.turnChildDigest`, `RetryContext.childDigest` |
| Exports of `provider-budgets.ts` | `PROVIDER_WAKE_SENDER`, `isProviderWakeSender` |
| Exports of `orchestration/state.ts` | `TurnAttempt`, `gateHoldsTurn`, `childDigestOf` (moved from `queue.ts`) |
| Exports of `orchestration/lifecycle.ts` | `joinChildDigests`, `takeChildDigestForTurn`, `takeReturnedChildDigest`, `returnChildDigest`, `observedChronology` (moved from `queue.ts`) |
| Exports of `orchestration/workflow-turn-failure.ts` | `WorkflowPromptLossReport`, `restoreWorkflowPromptLoss`, `oweWorkflowPromptLoss`, `settleWorkflowPromptLoss` |
| Export of `workflow/agent-ids.ts` | `workflowVisitOfPromptId`, moved from `workflow/store.ts`, which still exports it |
| Public package exports, events, flags, settings | None |

## (f) What the fix does not cover

| Case | Example | Why |
|---|---|---|
| A step that is already stalled at the upgrade | Cycle 5's prompt was never recorded. The backfill finds only cycle 4. The step still waits for its deadline. | The database does not hold the missing fact. |
| An older worker reads, in a mixed fleet | An old worker runs a wait's turn after a new worker started cycle 5. The old worker still searches the records. | The case ends with the roll-out. |
| An older worker starts a cycle, in a mixed fleet | An old worker starts cycle 5 from the prompt of the repro. It records a note without ids, so nothing is stored. A new worker then drops cycle 5's later turns, also after the last old worker is gone. | The old worker passes no id. The case ends with that cycle. The next cycle that a new worker starts is stored. |
| A lost second copy after an older worker's turn start | An old worker starts cycle 5 and stores nothing. A second copy of its prompt then finds the queue full. The report fails cycle 5. | Nothing in the database says that cycle 5 started. The case ends with the roll-out. |
| A session on orchestration 1.0.88 or older | A gate refuses a cycle's prompt before the session moves to 1.0.89. | A frozen version does not change. |
| A message of a turn that is not run | Cycle 5 is over and cycle 6 has not started. Another session's message starts a turn. The turn is not run, and its message is in the transcript only. | A turn between two cycles has no live cycle. Child updates are given back; other messages are not. |
| The full text of a given-back result | A sub-agent's answer has 1,900 characters, and its last line is the verdict. The turn after an agent wait holds all of it, and that turn is not run. The next cycle reads the status, the summary and the first 600 characters, so not the verdict. | Every buffered update is told as this preview. The sub-agent keeps the full answer, and the agent can read it there. Before this change, the answer of a turn that is not run was lost completely. The full answer is a follow-up. |
| A sub-agent's notification just after the next cycle's prompt | A result "tests pass" is given back. Cycle 6's prompt arrives, then the sub-agent's own message. The same result is told in two turns. If the message says "failed", the first turn still reads "tests pass", and the next turn reads the failure. | The given-back result is joined with what the turn's prompt carries, not with an update that is still buffered. It is a follow-up. |
| An agent wait for one sub-agent, and the report of another | The agent waits for X only. Y reports, and then X finishes. The next turn tells X's result, and no turn tells Y's report. | This is older than the change, also with no gate. The end of the wait clears every buffered update. It is a follow-up. |
| A prompt while an intake write waits for its retry | Durable intake is on, and one of its store writes is due in 15 minutes. No timer is armed. Cycle 5's prompt arrives, and its turn starts only when that write is due. | This is older than the change. It needs durable intake, which stock workers leave off. |
| The transcript of a prompt with a report behind it | Cycle 5's prompt is recorded as a system note, not as a prompt. | It no longer decides anything. The model gets the same text. |
| "Original user request" in a resume note | In cycle 5 the note quotes the session's first task. | The session keeps one task text for its whole life. It is a separate change. |

**Item 4 of the issue (fail loudly) is done for a lost prompt, and left out as a general check.** A prompt that the session's queue cannot take is a known loss with exact ids, so its cycle fails. The proposed general check is "a turn was refused for a decided visit while a newer visit is pending". That is also true in the normal gap between the opening of a visit and the arrival of its prompt. A sub-agent's report in that gap would fail a healthy step. The final design also removes the states that the check was for:

- A turn cannot run for a visit without storing it: both happen after the same transaction.
- If turn start fails, the turn fails. It is retried, and when the retries are spent the existing failure report decides the visit at once.
- A refused prompt cannot disappear. It is owed until it starts.

## (g) Rejected alternatives

| Alternative | Why not |
|---|---|
| Repair the message records so that every prompt id is recorded | The visit would still be guessed from records that exist for another purpose. Each new record rule could break it again. |
| Prefer any `pending` visit in `readTurnVisit` | A visit is pending before its prompt arrives. A report in that gap would run in a cycle whose task the model has not read. |
| Keep the record search when nothing is stored | It keeps the guess, and hides a missing fact. |
| Store the visit with a trigger on message records | Then a message record sets the visit, not turn start. |
| A list of refused turns | The session's queue already keeps the order of what waits. One slot and the queue are enough. |
| Give back an agent wait's answer in full, and compare texts to know a second copy of it | Two results of one sub-agent can start with the same text. The comparison can then join an old verdict to a new result. |
| Recognise the session by the shape of its id or the prompt's text | A caller can choose such an id, and any message can hold such text. The Workflow store knows. |

## (h) Compatibility and risks

The change is additive: no export, route, tool, argument, event or setting is removed or changed.

| Subject | Answer |
|---|---|
| Older workers | Migration 0113 keeps the five-argument function. An older worker still starts turns, and its call stores the visit that its records name. |
| Rollback | An older build ignores the column. |
| Backfill | It runs once, for the sessions of runs that have not ended, from the prompt ids that the records hold now. It takes the newest visit in the store's order. That is the visit that the session used before the upgrade, or a newer one when a late prompt was recorded last. |
| Lock | The migration is one transaction, so `ALTER TABLE` locks `sessions` for all reads and writes until the backfill ends. Measured: 0.64 s for 50 live sessions with 20 visits and 40,000 events each. `lock_timeout` (5 s) limits only the wait for the lock. The backfill stays in the transaction, because a turn that starts between the two would be missed. |
| Orchestration version | `git tag --contains 770919024` (the commit that opened 1.0.89) lists no tag, and `v0.8.27` has 1.0.88 as its latest version. So 1.0.89 is edited in place. Frozen versions are not touched. |
| Ordinary sessions | Without `workflowStep` the gates keep their stash, their records and their wake texts. Three rules apply to every session. A prompt whose id is still queued is a duplicate. A gate's refusal no longer counts as the first turn of a regenerated conversation in a session without a session store. A context regeneration while a failed turn's retry is owed sends the resume package with that retry; before, the retry ran without it. |
| Reset of the column | Not needed. An agent step's session id is derived from its run and is never used again. `readTurnVisit` accepts only visits of that session. |

Models: `WfTurnVisit.tla` (new) covers the three rules. `TurnConsistency.tla` covers the write in turn start. `OwnedRetry.tla`, `OpeningPrompt.tla`, `DigestWindow.tla`, `ChildDelivery.tla`, `DeliveryIdentity.tla` and `CarriedGiveBack.tla` cover the parts of the orchestration that change.

## (i) Rules relaxed for this change

The owner, @affandar, approved both on 2026-12-22. Migration: "Don't do workarounds. Migrations are ok if that's what it takes." Test setup: "yea go ahead", for setup-only edits.

| Rule | Why the fix needs it | What it touched |
|---|---|---|
| No SQL migration | The visit must be stored in the transaction that starts the turn. | One new migration, `0113_workflow_turn_visit`: column `sessions.workflow_turn_visit`, function `cms_workflow_newest_visit`, function `cms_turn_start` (six arguments; the five-argument form calls it), one backfill. Its registration, `0113_diff.md`, and the pins in `test/fixtures/composition-migrations.json`. |
| No edit of an existing test | Two tests wrote a prompt record without starting a turn, and expected a later turn to find it. A record no longer decides that. Only their setup changed. | See the next table. No expected value and no assertion changed. |

| File (`packages/sdk/test/local`) | Old | New |
|---|---|---|
| `workflow-branch-session-continue-store.test.js`, line 157 | `catalog.recordEvents(childSessionId, [f1v2])` | `catalog.turnStart(childSessionId, 0, [f1v2])` |
| `workflow-branch-session-continue-store.test.js`, line 158 | `catalog.recordEvents(childSessionId, [f2v1])` | `catalog.turnStart(childSessionId, 1, [f2v1])` |
| `workflow-simplified-session-continue.test.js`, line 269 | `catalog.recordEvents(agentSession, [cycle 2])` | `catalog.turnStart(agentSession, 0, [cycle 2])` |
| `workflow-simplified-session-continue.test.js`, line 262 (comment) | "inherits the session's newest recorded visit prompt" | "works for the visit that turn start stored" |
