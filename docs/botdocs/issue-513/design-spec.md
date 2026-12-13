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

A turn that fails is run again. Each run is an attempt. The first attempt of a prompt carries the `bootstrap` flag; a later attempt of the same prompt does not.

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

**Rule.** The worker records a session's opening prompt once, as a `user.message` with its sender and a marker, `bootstrap: true`. On the first attempt it knows the opening prompt by the flag and the sender. On a later attempt the flag is gone, so it reads the transcript. The UI draws a marked message from an agent or the system as its own collapsed row, never as a call row.

The same scenario, with the fix. The step that differs is marked.

| Step | What happens | State after it |
|---|---|---|
| 1 | `spawn_agent` creates `c1` and queues the task as a bootstrap prompt. The sender is agent `mgr-1`, display `agent-manager · task`. | Queue of `c1`: one prompt, `bootstrap: true`, with a sender |
| 2 | **Changed.** The first turn starts. The prompt has the flag and a sender, so the worker adds one prompt record. Turn start writes it. | Events of `c1`: `user.message` with `content`, the sender and `bootstrap: true` |
| 3 | The model answers `I will review the schema.` | Events of `c1`: the `user.message`, then one `assistant.message` |
| 4 | A person opens `c1` in the portal. | Row 1: `[10:02] agent-manager · task: first prompt`, collapsed. Row 2: the agent's answer. |

Opening row 1 shows the full task text. The terminal UI draws the same row. A session dump prints the prompt under `First prompt (agent-manager · task)`.

### Second path: a later attempt of the same prompt

The prompt must appear once, also when its first turn is retried. A later attempt reaches the worker in one of two shapes. Both carry the sender and no flag.

| Attempt | When | What the worker gets |
|---|---|---|
| Retry | 15 seconds or more after a failed attempt | The prompt, the sender, a retry count above 0 |
| Fresh attempt | After four lost connections in a row (a lossy handoff) | The prompt, the sender, retry count 0 |

An ordinary message from an agent has the same shape as the fresh attempt. So the worker reads the transcript and decides by what it finds.

| The transcript holds | Meaning | The worker |
|---|---|---|
| No message: no user message, no answer, no prompt recorded as a system message | No attempt recorded anything. This prompt is the first message of the session. | Records it with the marker, on a retry too |
| All three proofs of a fresh attempt, and the retry count is 0 | The orchestration handed this same prompt off after it was recorded | Records nothing |
| Anything else | An ordinary message, or a retry | Acts as before: a first attempt records it, a retry does not |
| Unknown, because the read failed | | Acts as before |

The three proofs of a fresh attempt must all hold.

| Proof | Why it is needed |
|---|---|
| The session's newest user message has the marker, the same text and the same sender | The prompt is the recorded opening prompt, and no other message came after it |
| A lossy handoff event of the orchestration is newer than that record | The orchestration writes this event just before the fresh attempt |
| No turn started or ended after that handoff | The fresh attempt is the first turn after the handoff. A later message is not. |

Without the handoff, the same text from the same sender is a new message. An agent may send one fixed instruction every cycle. Each one is recorded; only the first has the marker.

The same scenario again, with a first attempt that fails before turn start.

| Step | What happens | State after it |
|---|---|---|
| 1 | `spawn_agent` queues the task, as before. | Queue of `c1`: one prompt, `bootstrap: true`, with a sender |
| 2 | Attempt 1 fails: the worker cannot open the model session. Turn start never runs. | Events of `c1`: none |
| 3 | 15 seconds later the retry starts. It carries the sender and `retryCount: 1`, and no flag. | Events of `c1`: none |
| 4 | **Changed.** The worker reads the transcript and finds it empty. It adds the marked record. | Events of `c1`: one marked `user.message` |
| 5 | The model answers. A person opens `c1`. | Row 1 is the first-prompt row, as in the first trace |

Every way a kickoff can run, and the number of records it leaves:

| Case | What happens | Records of the prompt |
|---|---|---|
| The budget or the workspace gate holds the session at creation | The gate refuses before the record step. The hold path writes the prompt, as today. The later wake-up turn runs on the runtime's wake-up text, which is never recorded. | 1 |
| Attempt 1 recorded the prompt, then failed; a retry runs | The transcript is not empty, so the retry adds nothing, as before. | 1 |
| Attempt 1 failed before turn start; a retry runs | The retry finds an empty transcript and adds the marked record. | 1 |
| Attempt 1 recorded the prompt; four lost connections; the fresh attempt runs | The fresh attempt finds the three proofs and adds nothing. Without the read, turn start would write a second record. | 1 |
| Four lost connections before any turn start; the fresh attempt runs | The fresh attempt finds an empty transcript and adds the marked record. | 1 |

The read costs one indexed query on a turn whose prompt is an agent's or the system's plain message with no client message id. A second query runs only when the session has no user message yet. Two more run only when the newest user message is this prompt's marked record. A runtime notice, a message with a client message id and a person's prompt cause no read.

One more prompt gets the marker under this rule. An agent's plain message that is the first message of an empty session is that session's first prompt. It is recorded with the marker and drawn as the first-prompt row.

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

A later attempt of a recorded kind carries no flag. The second path handles it.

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
| A held session's sender | A session held by the budget gate at creation | The hold path labels the prompt `agent kickoff`, not the real sender. That code is orchestration code and stays as it is. |
| First attempt recorded, retry held by the budget gate | Attempt 1 fails after the record; the budget runs out before attempt 2 | The hold path writes a second record, with the real sender and no marker. An agent's copy shows as a call row. The orchestration writes it, so this change cannot stop it. |
| First attempt failed early, retry held by the budget gate | Attempt 1 fails before turn start; the budget runs out before attempt 2 | The hold path writes the only record, with the real sender and no marker. An agent's kickoff shows as a call row. |
| First attempt failed early, retry held by the workspace gate | Attempt 1 fails before the record step; the folder is gone at attempt 2 | The hold path skips its record for a retry. No record exists. This gap exists today for every prompt. |
| A Workflow message recorded between the record and a lossy handoff | A parent session's kickoff is recorded; a Workflow's message is recorded during a retry; four lost connections follow | The marked record is not the newest user message. The fresh attempt records the prompt a second time, without the marker. |
| A failed read at the fresh attempt | The database read fails at the attempt after a lossy handoff | The worker acts as before and records a second copy. |
| A repeat right after another prompt's lossy handoff | The first message is marked. The next prompt fails before any record, is handed off, and fails again before any turn starts. Then the first sender repeats its first message. | The repeat finds the three proofs and is not recorded. Its turn runs. |
| A kickoff wrapped whole in `[SYSTEM: ...]`, with no answer yet | Its first turn fails. Then an agent sends a plain message. | The kickoff is recorded as a turn note, which does not count as a message. The agent's message gets the first-prompt label. |
| Ten runtime notes newer than the last answer, in a session with no user message | A system agent runs ten turns that each record a note and no answer. Then an agent sends it a plain message. | The emptiness read sees the newest 10 answers and system messages together and finds no message. The agent's message gets the first-prompt label in the middle of the transcript. Nothing is lost or doubled. |
| Workers of two versions during a rollout | Attempt 1 runs on an old worker and writes an answer, then fails; the retry runs on a new worker | The transcript has an answer and no prompt. The retry records nothing, as before. |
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
| Skip a first attempt for any marked record with the same text and sender | An agent that repeats its first message would lose every repeat. The sender stamp of an ordinary message is the same on every message. |
| Take "no turn completed since the record" as the proof | A first message whose turn failed for good would hide every repeat until one turn succeeds. |
| Recognise a later attempt by the sender's display text | The display texts are set in five places. A match on them breaks when one changes. |
| Keep the agent sender's call row and stop folding the first one | The fold is done in the portal by row kind. A row of its own needs a different kind. |
| Pass a new flag from the orchestration | It needs a new orchestration version and a frozen copy. |

## Compatibility and risks

The change is additive.

| Surface | Effect |
|---|---|
| Event types | No new type. One more `user.message` (or `system.message`) at the start of an agent-started session. |
| Event payload | One new optional field, `bootstrap: true`, only on a session's opening prompt. Existing fields keep their meaning. |
| Database reads | One more read on a turn whose prompt is an agent's or the system's plain message with no client message id. No write changes. |
| Orchestration | No file under `packages/sdk/src/orchestration` changes. No new version, no frozen copy. |
| SQL | No migration. Turn start's existing rule writes the record once for each turn. |
| SDK, Web API, MCP, CLI | No export, route, tool, flag or setting changes. |
| Sessions started by a person | Unchanged. Their first prompt is not a bootstrap prompt. |
| Messages without the marker | Rendered as today, including later messages from agents (call rows). |

| Risk | Mitigation |
|---|---|
| A runtime prompt gets recorded as a first prompt | The rule needs a sender and excludes the internal wake-up text. Tests cover each internal prompt. |
| The record appears twice | First attempts rely on turn start's once-per-turn rule. The fresh attempt reads first and adds nothing when it finds the three proofs. A retry adds a record only to an empty transcript. |
| A real message from an agent is dropped | A first attempt is skipped only with the three proofs of a fresh attempt. The same text from the same sender without a lossy handoff is recorded. A failed read on a first attempt records the message. |
| Two stale comments | Comments in `orchestration/queue.ts` and `orchestration/turn.ts` still say the worker never records a bootstrap prompt. They change with the next orchestration version. |

Formal models: no model under `docs/formal` covers which prompt records a turn writes. No queue, lock, lease or orchestration step changes. No model update is needed.

## Rules relaxed for this change

None.

## Source References

All paths are at base `e72cfe00e`.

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
| S13 | The orchestration keeps the flag only for a system-only turn's retry | `packages/sdk/src/orchestration/turn.ts:230-258`, `packages/sdk/src/orchestration/state.ts:363-372` |
| S14 | The fresh attempt after a lossy handoff has retry count 0 | `packages/sdk/src/orchestration/turn.ts:195-199` |
| S15 | A returned error raises the turn index; a thrown one does not | `packages/sdk/src/orchestration/turn.ts:785`, `packages/sdk/src/orchestration/turn.ts:658-700` |
| S16 | The read that returns the newest events of given types | `packages/sdk/src/cms.ts:3320-3331` |
| S17 | The orchestration's lossy handoff event and its `nextStep` | `packages/sdk/src/orchestration/turn.ts:174-185` |
| S18 | The worker's own lossy replay events, with `recoveryMode` | `packages/sdk/src/session-proxy.ts:3217-3229`, `packages/sdk/src/session-proxy.ts:5895-5908` |
| S19 | Each attempt that reaches the model run records `session.turn_started` | `packages/sdk/src/session-proxy.ts:5440-5448` |
| S20 | The end-of-turn write records `session.turn_completed` | `packages/sdk/src/migrations/turn-control-attempt-fence-0109.ts:179-183` |
| S21 | Runtime notes are recorded with no sender and no client message id | `packages/sdk/src/session-proxy.ts:3026-3029`, `packages/sdk/src/session-proxy.ts:5188-5191` |
