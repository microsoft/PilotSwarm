# Design: The Chat Pane Always Shows a Session's First Prompt

**Status:** Approved for implementation. **Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc` (`v0.8.25`). **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513).

## Summary

When an agent or a Workflow starts a session, the chat pane does not show what the session was asked to do. The transcript starts with the agent's first answer, and a session dump has no first prompt. The fix records that first prompt once, with its real sender, and shows it as the first row of the pane.

## Background

A session runs turns. A worker runs each turn and writes the turn's prompt into the session's event list. The chat pane and the session dump read that list.

| Name | Meaning |
|---|---|
| Bootstrap prompt | A prompt sent with the `bootstrap` flag. The worker does not write it into the event list today. |
| Opening prompt | The bootstrap prompt that someone sends to start a session. It carries a sender. |
| Sender | Who wrote a prompt: a person, an agent or the system, with a display name. |
| `user.message` | The event that holds one recorded prompt. The chat pane draws one item for each. |
| Call row | A one-line row for an agent's message. The portal folds consecutive call rows into an "N activities" bar. |
| Turn start | The database step that starts a turn. It writes the turn's prompt records in the same transaction. |
| Hold path | The orchestration's step for a turn that a gate refused. It records the refused prompt and holds it for a later turn. |
| `promptRecorded` | A field of a turn's input and of its result, new in orchestration 1.0.88. It says that a record step confirmed the opening prompt's record. |

A turn that fails is run again. Each run is an attempt. Before this change, only the first attempt of a prompt carried the `bootstrap` flag. Orchestration 1.0.88 keeps the flag on every attempt.

## Repro

An agent session `mgr-1`, running the agent `agent-manager`, calls `spawn_agent` with the task `Review the schema for races.` The child session is `c1`.

| Step | What happens | State after it |
|---|---|---|
| 1 | `spawn_agent` creates `c1` and queues the task as a bootstrap prompt. The sender is agent `mgr-1`, display `agent-manager · task`. | Queue of `c1`: one prompt, `bootstrap: true`, with a sender |
| 2 | The first turn of `c1` starts. The worker builds the prompt records for the turn. | Prompt records: none. The worker skips a bootstrap prompt. |
| 3 | The model answers `I will review the schema.` | Events of `c1`: one `assistant.message`, no `user.message` |
| 4 | A person opens `c1` in the portal. | The pane starts at `[10:02] Agent: I will review the schema.` |

The reader sees an answer with no question. Scrolling up shows nothing more. A session dump of `c1` has no first prompt.

Three more ways to start a session have the same fault. They are `create_agent_session`, a named-agent session whose definition has an `initialPrompt`, and a session for a Workflow.

## Why it happens

The worker has one rule for every bootstrap turn: do not record the prompt. The rule exists because the runtime also sends itself bootstrap prompts. Examples are a wake-up after a budget pause and `Continue on <model>.` after a model switch. Those are not anybody's words, and they must stay out of the transcript.

The rule does not tell the two kinds apart. An opening prompt is somebody's words, yet it gets the same treatment.

A second effect hides in the UI. A message from an agent sender is drawn as a call row. Recording the opening prompt alone would put it inside a collapsed "N activities" bar.

| Evidence | Identifier | Reference |
|---|---|---|
| The record guard skips every bootstrap prompt | `!input.bootstrap` in the `runTurn` activity | S1 |
| All four start paths send `bootstrap: true` with a sender | `session.send(prompt, { bootstrap: true, sender })` | S2 |
| Only a held session records a bootstrap prompt | `stashBudgetRefusedPrompt` | S3 |
| An agent sender's message becomes a call row | `buildChatMessageLinesUncached`, `chatCall` | S4 |
| Call rows fold into one bar | `chatCallGroup` | S5 |

## The fix

**Rule.** The worker records a session's opening prompt once, as a `user.message` with its sender and a marker, `bootstrap: true`. It knows the opening prompt by the flag and the sender. Orchestration 1.0.88 keeps the flag on every attempt of the prompt, so the worker reads no transcript. The UI draws a marked message from an agent or the system as its own collapsed row, never as a call row.

The same scenario, with the fix. The step that differs is marked.

| Step | What happens | State after it |
|---|---|---|
| 1 | `spawn_agent` creates `c1` and queues the task as a bootstrap prompt. The sender is agent `mgr-1`, display `agent-manager · task`. | Queue of `c1`: one prompt, `bootstrap: true`, with a sender |
| 2 | **Changed.** The first turn starts. The prompt has the flag and a sender, so the worker adds one prompt record. Turn start writes it. | Events of `c1`: `user.message` with `content`, the sender and `bootstrap: true` |
| 3 | The model answers `I will review the schema.` | Events of `c1`: the `user.message`, then one `assistant.message` |
| 4 | A person opens `c1` in the portal. | Row 1: `[10:02] agent-manager · task: first prompt`, collapsed. Row 2: the agent's answer. |

Opening row 1 shows the full task text. A session dump prints the prompt under `First prompt (agent-manager · task)`.

### Second path: a later attempt of the same prompt

The prompt must appear once, also when its first turn is retried. Orchestration 1.0.88 gives every attempt the flag and the sender.

| Attempt | When | What the worker gets |
|---|---|---|
| Retry | 15 seconds or more after a failed attempt | The prompt, the flag, the sender, a retry count above 0 |
| Fresh attempt | After four lost connections in a row (a lossy handoff) | The prompt, the flag, the sender, retry count 0 |

Two facts decide whether turn start writes the record.

| Fact | Where it holds | Reference |
|---|---|---|
| Turn start writes a record that has no client message id only on a turn's first start. | The database, in one transaction with the start of the turn | S7 |
| A thrown attempt keeps the turn number. A returned error raises it. A gate's refusal keeps it. | The orchestration | S15 |

Two steps can write the record of an opening prompt.

| Record step | When it runs | What it writes |
|---|---|---|
| Turn start | An attempt passes the gates and starts its turn | The marked record, on the turn's first start only |
| The hold path | The budget gate or the workspace gate refuses an attempt before its turn start | The marked record, with the gate's `budgetQueued` or `workspaceQueued` field. It then holds the prompt for a later turn. |

One bit, `promptRecorded`, says that a record step confirmed the record. It is never set because an attempt returned.

| Who | What it does with the bit |
|---|---|
| The worker, at turn start | An attempt without the bit gives the marked record to turn start. An attempt with the bit gives no prompt record. |
| The worker, in the attempt's result | An error result and a gate's wait carry `promptRecorded: true` when the record exists. |
| The orchestration, after an error result | It gives the result's bit to every later attempt of that prompt. The owed retry carries it across continue-as-new. |
| The orchestration, in the hold path | It writes the record only when the refused attempt's result does not carry the bit. |

The worker says that the record exists in three cases.

| Case | Why the record exists |
|---|---|
| The attempt's input has the bit | An earlier record step confirmed the record. |
| This attempt's turn start took the record | Turn start wrote it, or the turn had started before and that start wrote it. |
| The attempt ended before its turn start, and the session row shows that its turn number already started | An earlier attempt at this turn number started the turn and then threw. The orchestration got no result from it. |

The third case is one read of the session row. It runs only when an opening prompt's attempt ends before its turn start: a gate's wait or an early error.
A read that fails makes the attempt throw. The orchestration then retries it at the same turn number.

An attempt can return an error before its turn start. Two causes exist: the provider admission read fails, or the session lock is not acquired in time.
Such a result carries the bit only when the session row shows that the turn started.
The returned error raises the turn number, so the retry's turn start writes the record when none exists.

| The attempt's input | The worker | Turn start |
|---|---|---|
| The flag, a sender, no `promptRecorded` | Gives the marked record | Writes it on the turn's first start only |
| The flag, a sender, `promptRecorded` | Gives no prompt record | Writes nothing |
| No flag (an ordinary message) | Acts as before: a first attempt gives the record, a retry does not | Acts as before |

`promptRecorded` is one new optional field of the turn's input and of the turn's result. Only an attempt of an opening prompt gets it.
Any other prompt's retry input and result are unchanged.

The same scenario again, with a first attempt that fails before turn start.

| Step | What happens | State after it |
|---|---|---|
| 1 | `spawn_agent` queues the task, as before. | Queue of `c1`: one prompt, `bootstrap: true`, with a sender |
| 2 | Attempt 1 fails: the worker cannot open the model session. Turn start never runs. | Events of `c1`: none. Turn 0 has not started. |
| 3 | 15 seconds later the retry starts. It carries the flag, the sender and `retryCount: 1`. | Events of `c1`: none |
| 4 | **Changed.** The worker gives turn start the marked record. It is the first start of turn 0, so turn start writes it. | Events of `c1`: one marked `user.message` |
| 5 | The model answers. A person opens `c1`. | Row 1 is the first-prompt row, as in the first trace |

Every way a kickoff can run, and the number of records it leaves:

| Case | What happens | Records of the prompt |
|---|---|---|
| The budget or the workspace gate holds the session at creation | The gate refuses before the record step. The hold path writes the prompt, with its sender and the marker. | 1 |
| Attempt 1 recorded the prompt, then threw; a retry runs | The retry has the same turn number. Turn start writes nothing. | 1 |
| Attempt 1 recorded the prompt, then returned an error; a retry runs | The result carries the bit, and so does the retry. The worker gives no prompt record. | 1 |
| Attempt 1 threw before turn start; a retry runs | The retry's turn start is the turn's first start. It writes the marked record. | 1 |
| Attempt 1 returned an error before turn start; a retry runs | The result has no bit. The retry has the next turn number, and its turn start writes the marked record. | 1 |
| Attempt 1 recorded the prompt and threw; the retry returned an error before turn start; a second retry runs | The retry reads that its turn already started, and its result carries the bit. The second retry gives no prompt record. | 1 |
| Attempt 1 recorded the prompt; four lost connections; the fresh attempt runs | The fresh attempt carries the bit. The worker gives no prompt record. | 1 |
| Four attempts throw before any turn start; the fresh attempt runs | The fresh attempt has the same turn number. Its turn start writes the marked record. | 1 |
| Attempt 1 threw before turn start; a gate holds the retry | The refused attempt's result has no bit. The hold path writes the marked record. | 1 |
| Attempt 1 recorded the prompt and threw; a gate holds the retry | The refused attempt reads that its turn already started. Its result carries the bit, and the hold path writes nothing. | 1 |
| Attempt 1 recorded the prompt and returned an error; a gate holds the retry | The retry carries the bit, and so does its result. The hold path writes nothing. | 1 |
| Attempt 1 recorded the prompt; four lost connections; a gate holds the fresh attempt | The fresh attempt carries the bit, and so does its result. The hold path writes nothing. | 1 |

The table assumes that the hold path's one write succeeds and runs once. "What the fix does not cover" lists the three exceptions, as hold cases (a) to (c).

After a hold, the prompt is in the orchestration's stash. A later turn gives the stash to the model, and no step records the prompt again.
That turn runs on the runtime's wake-up text, which is never recorded.

A later message with the same text from the same sender is a new message. It has no flag, and it is recorded with no marker. No lossy handoff of any prompt changes that.

Only a kickoff has the marker. An agent's plain message that is the first message of a session is recorded as an ordinary message.

### Sessions that started before the upgrade (known limit)

A later attempt that orchestration 1.0.87 or older built carries the sender and no flag. The worker treats it as an ordinary message, and reads no transcript. The limit applies to an opening prompt whose first attempt ran before the upgrade and whose later attempt runs after it.

| Case | Result |
|---|---|
| Attempt 1 recorded the prompt; the retry has no flag | The retry records nothing more. One record. |
| Attempt 1 failed before the record; the retry has no flag | The retry records nothing. The session has no first-prompt row. |
| Attempt 1 recorded the prompt; the fresh attempt after a lossy handoff has no flag | The fresh attempt is recorded as an ordinary message. The prompt shows twice: once marked, once as a call row. |

A session's next continue-as-new moves it to 1.0.88. Every retry that 1.0.88 builds keeps the flag.

### Which bootstrap prompts are recorded

| Bootstrap prompt | Sender | Recorded |
|---|---|---|
| `createAgentSession` with the definition's `initialPrompt` | system, `<agent> kickoff` | Yes |
| `create_agent_session` tool | agent, `<agent> · opening message`, or system kickoff | Yes |
| `spawn_agent` tool | agent, `<agent> · task` | Yes |
| Session for a Workflow | system, `<ref> kickoff` | Yes |
| Regeneration distiller seed | system, `regen distiller seed` | Yes. It is that session's first prompt. |
| `Continue on <model>.`, regeneration grounding prompt | none | No |
| Wake-up after a budget or workspace hold, system-only turn | system or none; the prompt is the internal wake-up text | No |
| Steers carried from the previous turn | none | No |

In 1.0.88 a later attempt of each kind keeps its flag. The second path covers it.

### Readers of `user.message` that were checked

| Reader | Effect of the new record | Change |
|---|---|---|
| Queue rule that never merges a kickoff with a person's words | The rule reads the queue flag, not the record. Two turns still run in order. | None |
| Regeneration worker: turn count and the opening message | The opening prompt now counts as a turn and is the opening message. That is the session's real task. | None |
| Distiller "was it seeded" check | The check now finds the seed after the distiller's first turn starts. Before, it never did. | None |
| Title summary | The summary now reads the opening prompt as the first user line. | None |
| Portal "sent" marks and `latestEventSeq` | The record has no client message id. A live record without ids is matched to a queued outbox item by its text. A viewer's queued item with exactly the kickoff's text would be acknowledged. The hold path's record has this effect today. | None |

## What the fix does not cover

| Case | Example | Result |
|---|---|---|
| Sessions created before the change | A child spawned on 0.8.24 | No record exists. The pane starts at the first answer, as before. |
| Sessions on orchestration 1.0.87 or older | An opening prompt whose first attempt ran before the upgrade | See "Sessions that started before the upgrade (known limit)". |
| Hold case (a): the hold's event write fails | A gate holds the opening prompt. The hold path's event write fails, and that writer is best-effort. | No record. The prompt is still held, and the model gets it later. An ordinary held prompt on main behaves the same. |
| Hold case (b): the hold activity runs again | The hold's write completes, the activity's reply is lost, and the activity runs again | Two records. An ordinary held prompt on main behaves the same. |
| Hold case (c): a late turn start of an abandoned attempt | A worker that lost its session lock starts the turn after the hold's write | Two records. An ordinary held prompt on main behaves the same. |
| An agent's plain first message | An agent sends `Start polling the train.` to a session that has no message yet | It is recorded as an ordinary message and drawn as a call row. Only a kickoff gets the first-prompt row. |
| Workers of two versions during a rollout | Attempt 1 runs on an old worker and writes an answer, then fails; the retry runs on a new worker | The retry has no flag and records nothing, as before. The release note asks for a stop of every worker. |
| System agents | The sweeper's `initialPrompt` | It starts through the orchestration input with no sender. It is not recorded. |
| A kickoff wrapped whole in `[SYSTEM: ...]` | A definition whose `initialPrompt` is `[SYSTEM: Start.]` | The orchestration moves it into the turn's system note. It is recorded as `system.message`, as today. |

The guarantee is exact: a session's opening prompt has one record, except in hold cases (a), (b) and (c) above.

| Fact about the three hold cases | Detail |
|---|---|
| When they can happen | Only when a gate holds the opening prompt. A kickoff that no gate holds is not affected. |
| Compared with main | Main writes an ordinary held prompt with the same best-effort writer, so it has the same three cases. Before this change, main recorded no opening prompt at all. |
| Effect | The transcript only. The model still gets the prompt. |
| In the model | `OpeningPrompt` takes the hold's write as one write that succeeds. It does not cover the three cases. |
| Follow-up | One confirmed, idempotent write for held prompts. |

A third read-only review traced 14 paths of the opening prompt at head `dafe988f`. Thirteen end with exactly one record, and a real repeat adds its own record.
The fourteenth is hold case (a). The coordinator ruled it a follow-up, for the reasons in the table.

## Rejected alternatives

| Alternative | Why not |
|---|---|
| Record the prompt where it is sent (client, tools) | The hold path would record it a second time. Removing that needs an orchestration change. |
| Give the opening prompt a client message id and let turn start deduplicate by id | Ids change queue behavior: the pre-dispatch sweep, duplicate drop and visit lookup. No client sent that id. |
| Record every bootstrap prompt | It would put `Continue on <model>.` and the regeneration grounding prompt into transcripts. |
| Record only on turn index 0 | A model switch before the first prompt moves the opening prompt to turn 1. |
| Leave retries alone and document the gap | A first attempt that fails before turn start would leave no prompt, and a lossy handoff would leave two. The issue asks for one in both cases. |
| Recognise a later attempt by the sender's display text | The display texts are set in five places. A match on them breaks when one changes. |
| Keep the agent sender's call row and stop folding the first one | The fold is done in the portal by row kind. A row of its own needs a different kind. |
| Read the transcript to place a later attempt (the first version of this change) | An audit found two faults. After another prompt's lossy handoff, a real repeat of the opening prompt was not recorded. A failed read let the fresh attempt record the prompt twice. The owner chose the fix in the orchestration. |
| Send no `promptRecorded`, and rely on turn start alone | A returned error raises the turn number. Turn start would write the record again. |
| Set the bit whenever an attempt returned an error (the first version of the orchestration fix) | An attempt can return an error before its turn start. Its retry then recorded nothing. A review of the change found it. |
| Let the hold path keep its own rules (a retry is recorded; the budget hold always writes) | A gate on a later attempt then lost the record or wrote it twice. The same review found it. |
| Derive "already recorded" from the turn number | A model switch before the first prompt moves the opening prompt to turn 1. |

## Compatibility and risks

The change is additive.

| Surface | Effect |
|---|---|
| Event types | No new type. One more `user.message` (or `system.message`) at the start of an agent-started session. |
| Event payload | One new optional field, `bootstrap: true`, only on a session's opening prompt. Existing fields keep their meaning. |
| Database reads | One read of the session row, only when an opening prompt's attempt ends before its turn start. The worker reads no transcript to place a prompt. |
| Turn activity input | One new optional field, `promptRecorded: true`. An input from 1.0.87 or older does not have it. |
| Turn activity result | One new optional field, `promptRecorded: true`. Only an error result or a gate's wait of an opening prompt's attempt has it. |
| Orchestration | Version 1.0.88 changes in place. A retry keeps its prompt's `bootstrap` flag, and the owed retry carries `promptRecorded`. The hold path records a kickoff with its sender and the marker, and only when no record exists. No frozen version changes. There is no 1.0.89. |
| SQL | No migration. Turn start's existing rule writes the record once for each turn. |
| SDK, Web API, MCP, CLI | No export, route, tool, flag or setting changes. |
| Sessions started by a person | Unchanged. Their first prompt is not a bootstrap prompt. |
| Messages without the marker | Rendered as today, including later messages from agents (call rows). |

| Risk | Mitigation |
|---|---|
| A runtime prompt gets recorded as a first prompt | The rule needs a sender and excludes the internal wake-up text. Tests cover each internal prompt. |
| The record appears twice | Attempts at one turn number rely on turn start's rule: one record without ids for each turn. After a result, the bit says whether a record step confirmed the record. The hold path reads the same bit. |
| A real message from an agent is dropped | The worker has no rule that skips a first attempt of a message without the flag. |
| An attempt returns before its record step | Its result carries the bit only when the session row shows that the turn started. Otherwise the retry or the hold path records the prompt. |

Formal models: `docs/formal/session-orchestration/OpeningPrompt.tla` models the attempts of an opening prompt, turn start's rule and a later repeat.
Its attempts include an error before turn start and a refusal by either gate, on a first and on a later attempt.

| Promise in the model | Meaning |
|---|---|
| `AtMostOnce` | The opening prompt is never in the transcript twice. |
| `RecordedWhenStarted` | Once a turn started for the prompt, the transcript holds it. |
| `Delivered` | Once an attempt completed or a gate held the prompt, the transcript holds it exactly once. |
| `OpeningMarked` | The record has the marker. |
| `RepeatRecorded` | A later message with the same text is recorded. |

The earlier transcript rule breaks two promises in the model. The first orchestration fix (`1dd04397`) breaks `Delivered` and `AtMostOnce`.
The model also found one more trace, and the fix covers it: a record, a throw, then an error before turn start.
The known limit for 1.0.87 or older is two expected violations.

## Rules relaxed for this change

| Rule | Why | Exactly what was touched | Approval |
|---|---|---|---|
| `orchestration-version` | The lasting fix needs the orchestration to keep the flag on a later attempt. The audit of the batch 3 pull request found two faults in the transcript rule. | Orchestration 1.0.88, in place. `orchestration/turn.ts`: `RetryContext`, `retryContinueOverrides`, the turn input of `processPrompt`, the retry of a returned error, and the hold path. The hold path is `holdForWorkspace`, the budget hold, `heldPromptRecorded` and the record in `stashBudgetRefusedPrompt`. `orchestration/state.ts`: `OwnedRetry.promptRecorded`. `orchestration/queue.ts`: the dispatch of the owed retry, and one comment. No frozen version changes. There is no 1.0.89. | Affan Dar, 2026-12-13 08:14 PST |

## Source References

Paths S1 to S15 are at base `e72cfe00e`. Paths S16 to S19 name the code of this change.

| Id | Claim | File and lines |
|---|---|---|
| S1 | The record guard skips bootstrap prompts | `packages/sdk/src/session-proxy.ts:5213` |
| S2 | The four start paths | `packages/sdk/src/client.ts:452-455`, `packages/sdk/src/session-proxy.ts:3972-3977`, `packages/sdk/src/session-proxy.ts:4322-4325`, `packages/sdk/src/session-proxy.ts:7306-7312`, `packages/sdk/src/management-client.ts:2979-2982` |
| S3 | The hold path records a bootstrap prompt | `packages/sdk/src/orchestration/turn.ts:1104-1131` |
| S4 | An agent sender's message becomes a call row | `packages/app/ui/core/src/selectors.js:3118-3125` |
| S5 | The portal folds call rows | `packages/app/ui/react/src/web-app.js:4335-4345` |
| S6 | The gates run before the record step | `packages/sdk/src/session-proxy.ts:2670`, `packages/sdk/src/session-proxy.ts:2836-2839` |
| S7 | Turn start writes an id-less record once for each turn | `packages/sdk/src/migrations/turn-control-attempt-fence-0109.ts:52-60` |
| S8 | The internal wake-up text | `packages/sdk/src/session-proxy.ts:832` |
| S9 | The system-sender kickoff row | `packages/app/ui/core/src/selectors.js:2534-2536`, `packages/app/ui/core/src/selectors.js:3261-3269` |
| S10 | The dump's user message label | `packages/sdk/src/session-dumper.ts:198-218` |
| S11 | Distiller seed check | `packages/sdk/src/session-proxy.ts:7946` |
| S12 | Regeneration worker readers | `packages/sdk/src/regen-worker.ts:228`, `packages/sdk/src/regen-worker.ts:610` |
| S13 | Before this change, the orchestration kept the flag only for a system-only turn's retry | `packages/sdk/src/orchestration/turn.ts:230-258`, `packages/sdk/src/orchestration/state.ts:363-372` |
| S14 | The fresh attempt after a lossy handoff has retry count 0 | `packages/sdk/src/orchestration/turn.ts:195-199` |
| S15 | A returned error raises the turn index; a thrown one does not | `packages/sdk/src/orchestration/turn.ts:785`, `packages/sdk/src/orchestration/turn.ts:658-700` |
| S16 | A retry keeps its prompt's `bootstrap` flag | `packages/sdk/src/orchestration/turn.ts`, `retryContinueOverrides` |
| S17 | The owed retry carries `promptRecorded` across continue-as-new | `packages/sdk/src/orchestration/state.ts`, `OwnedRetry`, `restoreOwnedRetry`, `ownedRetryOverrides` |
| S18 | The worker's rule for the prompt record | `packages/sdk/src/session-proxy.ts`, `recordsPrompt` in the `promptRecords` block of `runTurn` |
| S19 | The hold path's record of a kickoff | `packages/sdk/src/orchestration/turn.ts`, `stashBudgetRefusedPrompt` |
| S20 | The turn's result says whether the record exists | `packages/sdk/src/session-proxy.ts`, `withOpeningRecord` and `isOpeningPromptAttempt`; `packages/sdk/src/types.ts`, `PromptRecordedCarrier` |
| S21 | The hold path writes the record only when none exists | `packages/sdk/src/orchestration/turn.ts`, `heldPromptRecorded`, `holdForWorkspace` and the budget hold in `handleTurnResult` |
| S22 | Errors that the turn activity returns before its turn start | `packages/sdk/src/session-proxy.ts`, the provider admission check and the session-lock catch of `runTurn` |
