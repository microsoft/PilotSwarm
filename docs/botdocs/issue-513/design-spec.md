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

**Rule.** The worker records a bootstrap prompt when it carries a sender and is not the runtime's own wake-up text. The record is a `user.message` with that sender and a marker, `bootstrap: true`. The UI draws a marked message from an agent or the system as its own collapsed row, never as a call row.

The same scenario, with the fix. The step that differs is marked.

| Step | What happens | State after it |
|---|---|---|
| 1 | `spawn_agent` creates `c1` and queues the task as a bootstrap prompt. The sender is agent `mgr-1`, display `agent-manager · task`. | Queue of `c1`: one prompt, `bootstrap: true`, with a sender |
| 2 | **Changed.** The first turn starts. The prompt has a sender, so the worker adds one prompt record. Turn start writes it. | Events of `c1`: `user.message` with `content`, the sender and `bootstrap: true` |
| 3 | The model answers `I will review the schema.` | Events of `c1`: the `user.message`, then one `assistant.message` |
| 4 | A person opens `c1` in the portal. | Row 1: `[10:02] agent-manager · task: first prompt`, collapsed. Row 2: the agent's answer. |

Opening row 1 shows the full task text. The terminal UI draws the same row. A session dump prints the prompt under `First prompt (agent-manager · task)`.

### Second path: a held session and a retried first turn

The prompt must appear once. Three cases need a check.

| Case | What happens | Records of the prompt |
|---|---|---|
| The budget or the workspace gate holds the session at creation | The gate refuses before the record step. The hold path writes the prompt, as today. The later wake-up turn runs on the runtime's wake-up text, which is never recorded. | 1 |
| The first attempt recorded the prompt, then failed | The retry reads the session's first prompt records. It finds the marked record and adds nothing. | 1 |
| The first attempt failed before the record step | The retry reads the session's first prompt records. It finds none and adds the record. | 1 |

When the read on a retry fails, the worker adds nothing. A missing row is the smaller fault; a doubled row is never produced.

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

### Readers of `user.message` that were checked

| Reader | Effect of the new record | Change |
|---|---|---|
| Queue rule that never merges a kickoff with a person's words | The rule reads the queue flag, not the record. Two turns still run in order. | None |
| Regeneration worker: turn count and the opening message | The opening prompt now counts as a turn and is the opening message. That is the session's real task. | None |
| Distiller "was it seeded" check | The check now finds the seed after the distiller's first turn starts. Before, it never did. | None |
| Title summary | The summary now reads the opening prompt as the first user line. | None |
| Portal "sent" marks and `latestEventSeq` | The record has no client message id, so it acknowledges no outbox item. | None |

## What the fix does not cover

| Case | Example | Result |
|---|---|---|
| Sessions created before the change | A child spawned on 0.8.24 | No record exists. The pane starts at the first answer, as before. |
| A held session's sender | A session held by the budget gate at creation | The hold path labels the prompt `agent kickoff`, not the real sender. That code is orchestration code and stays as it is. |
| First attempt recorded, retry held by the budget gate | Attempt 1 fails after the record; the budget runs out before attempt 2 | The hold path writes a second record. The orchestration writes it, so this change cannot stop it. |
| First attempt failed early, retry held by the workspace gate | Attempt 1 fails before the record step; the folder is gone at attempt 2 | The hold path skips its record for a retry. No record exists. This gap exists today for every prompt. |
| System agents | The sweeper's `initialPrompt` | It starts through the orchestration input with no sender. It is not recorded. |
| A kickoff wrapped whole in `[SYSTEM: ...]` | A definition whose `initialPrompt` is `[SYSTEM: Start.]` | The orchestration moves it into the turn's system note. It is recorded as `system.message`, as today. |

## Rejected alternatives

| Alternative | Why not |
|---|---|
| Record the prompt where it is sent (client, tools) | The hold path would record it a second time. Removing that needs an orchestration change. |
| Give the opening prompt a client message id and let turn start deduplicate by id | Ids change queue behavior: the pre-dispatch sweep, duplicate drop and visit lookup. No client sent that id. |
| Record every bootstrap prompt | It would put `Continue on <model>.` and the regeneration grounding prompt into transcripts. |
| Record only on turn index 0 | A model switch before the first prompt moves the opening prompt to turn 1. |
| Keep the agent sender's call row and stop folding the first one | The fold is done in the portal by row kind. A row of its own needs a different kind. |
| Pass a new flag from the orchestration | It needs a new orchestration version and a frozen copy. |

## Compatibility and risks

The change is additive.

| Surface | Effect |
|---|---|
| Event types | No new type. One more `user.message` (or `system.message`) at the start of an agent-started session. |
| Event payload | One new optional field, `bootstrap: true`, only on that record. Existing fields keep their meaning. |
| Orchestration | No file under `packages/sdk/src/orchestration` changes. No new version, no frozen copy. |
| SQL | No migration. Turn start's existing rule writes the record once for each turn. |
| SDK, Web API, MCP, CLI | No export, route, tool, flag or setting changes. |
| Sessions started by a person | Unchanged. Their first prompt is not a bootstrap prompt. |
| Messages without the marker | Rendered as today, including later messages from agents (call rows). |

| Risk | Mitigation |
|---|---|
| A runtime prompt gets recorded as a first prompt | The rule needs a sender and excludes the internal wake-up text. Tests cover each internal prompt. |
| The record appears twice | First attempts rely on turn start's once-per-turn rule. Retries read first and add nothing when unsure. |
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
