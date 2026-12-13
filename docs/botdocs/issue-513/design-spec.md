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
| `promptRecorded` | A field of a turn's input, new in orchestration 1.0.88. It says that an earlier attempt of the same prompt ran its record step. |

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

Two facts decide whether an attempt writes the record.

| Fact | Where it holds | Reference |
|---|---|---|
| Turn start writes a record that has no client message id only on a turn's first start. | The database, in one transaction with the start of the turn | S7 |
| A thrown attempt keeps the turn number. A returned error raises it. | The orchestration | S15 |

So the worker gives the opening prompt's record to turn start on every attempt. Attempts at one turn number leave one record.

After a returned error the turn number is higher, and turn start would write the record again. The orchestration knows that case: an attempt that returned ran its turn start. It sets `promptRecorded` on every later attempt of that prompt, when the prompt has the flag and a sender. The worker then gives turn start no prompt record. Any other prompt never gets the field, so its retry input is unchanged.

| The attempt's input | The worker | Turn start |
|---|---|---|
| The flag, a sender, no `promptRecorded` | Gives the marked record | Writes it on the turn's first start only |
| The flag, a sender, `promptRecorded` | Gives no prompt record | Writes nothing |
| No flag (an ordinary message) | Acts as before: a first attempt gives the record, a retry does not | Acts as before |

`promptRecorded` is the one new field of the turn's input. The orchestration keeps it in the owed retry, so it survives continue-as-new.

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
| The budget or the workspace gate holds the session at creation | The gate refuses before the record step. The hold path writes the prompt, with its sender and the marker. The later wake-up turn runs on the runtime's wake-up text, which is never recorded. | 1 |
| Attempt 1 recorded the prompt, then threw; a retry runs | The retry has the same turn number. Turn start writes nothing. | 1 |
| Attempt 1 recorded the prompt, then returned an error; a retry runs | The retry carries `promptRecorded`. The worker gives no prompt record. | 1 |
| Attempt 1 failed before turn start; a retry runs | The retry's turn start is the turn's first start. It writes the marked record. | 1 |
| Attempt 1 recorded the prompt; four lost connections; the fresh attempt runs | The fresh attempt carries `promptRecorded`. The worker gives no prompt record. | 1 |
| Four attempts throw before any turn start; the fresh attempt runs | The fresh attempt has the same turn number. Its turn start writes the marked record. | 1 |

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
| First attempt recorded, retry held by the budget gate | Attempt 1 fails after the record; the budget runs out before attempt 2 | The hold path writes a second record, with the sender and the marker. It does not know that a thrown attempt recorded the prompt. It is a follow-up. |
| First attempt failed early, retry held by the workspace gate | Attempt 1 fails before the record step; the folder is gone at attempt 2 | The hold path skips its record for a retry. No record exists. This gap exists today for every prompt. |
| An agent's plain first message | An agent sends `Start polling the train.` to a session that has no message yet | It is recorded as an ordinary message and drawn as a call row. Only a kickoff gets the first-prompt row. |
| Workers of two versions during a rollout | Attempt 1 runs on an old worker and writes an answer, then fails; the retry runs on a new worker | The retry has no flag and records nothing, as before. The release note asks for a stop of every worker. |
| System agents | The sweeper's `initialPrompt` | It starts through the orchestration input with no sender. It is not recorded. |
| A kickoff wrapped whole in `[SYSTEM: ...]` | A definition whose `initialPrompt` is `[SYSTEM: Start.]` | The orchestration moves it into the turn's system note. It is recorded as `system.message`, as today. |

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
| Derive "already recorded" from the turn number | A model switch before the first prompt moves the opening prompt to turn 1. |

## Compatibility and risks

The change is additive.

| Surface | Effect |
|---|---|
| Event types | No new type. One more `user.message` (or `system.message`) at the start of an agent-started session. |
| Event payload | One new optional field, `bootstrap: true`, only on a session's opening prompt. Existing fields keep their meaning. |
| Database reads | None added. The worker reads no transcript to place a prompt. |
| Turn activity input | One new optional field, `promptRecorded: true`. An input from 1.0.87 or older does not have it. |
| Orchestration | Version 1.0.88 changes in place: a retry keeps its prompt's `bootstrap` flag, and the owed retry carries `promptRecorded`. The hold path's record of a kickoff has its sender and the marker. No frozen version changes. There is no 1.0.89. |
| SQL | No migration. Turn start's existing rule writes the record once for each turn. |
| SDK, Web API, MCP, CLI | No export, route, tool, flag or setting changes. |
| Sessions started by a person | Unchanged. Their first prompt is not a bootstrap prompt. |
| Messages without the marker | Rendered as today, including later messages from agents (call rows). |

| Risk | Mitigation |
|---|---|
| A runtime prompt gets recorded as a first prompt | The rule needs a sender and excludes the internal wake-up text. Tests cover each internal prompt. |
| The record appears twice | Attempts at one turn number rely on turn start's rule: one record without ids for each turn. After a returned error the orchestration sends `promptRecorded`, and the worker gives no record. |
| A real message from an agent is dropped | The worker has no rule that skips a first attempt of a message without the flag. |
| An attempt returns before its record step | Every result that the turn activity returns comes after its turn start. An earlier failure is thrown, and a thrown attempt keeps the turn number. |

Formal models: `docs/formal/session-orchestration/OpeningPrompt.tla` models the attempts of an opening prompt, turn start's rule and a later repeat. Its promises are "never twice", "recorded once its turn started", "marked" and "a repeat is recorded". The earlier transcript rule breaks two of them in the model. The known limit for 1.0.87 or older is two expected violations.

## Rules relaxed for this change

| Rule | Why | Exactly what was touched | Approval |
|---|---|---|---|
| `orchestration-version` | The lasting fix needs the orchestration to keep the flag on a later attempt. The audit of the batch 3 pull request found two faults in the transcript rule. | Orchestration 1.0.88, in place. `orchestration/turn.ts`: `RetryContext`, `retryContinueOverrides`, the turn input of `processPrompt`, the retry of a returned error, and the hold path's record. `orchestration/state.ts`: `OwnedRetry.promptRecorded`. `orchestration/queue.ts`: the dispatch of the owed retry, and one comment. No frozen version changes. There is no 1.0.89. | Affan Dar, 2026-12-13 08:14 PST |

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
