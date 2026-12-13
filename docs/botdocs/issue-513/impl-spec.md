# Implementation Spec: Record and Show a Session's First Prompt

**Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`. **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Design:** [design-spec.md](design-spec.md).

This spec lists the exact changes, in order. Each step is small and can be checked alone. No file under `packages/sdk/src/orchestration` changes, and no SQL changes.

## Terms

| Term | Meaning |
|---|---|
| Opening prompt | A bootstrap prompt that carries a sender and is not the internal wake-up text |
| Marker | The field `bootstrap: true` on the recorded event and on the chat message built from it |
| Opening row | The collapsed one-line row the UI draws for a marked message from an agent or the system |
| Retry | A turn attempt whose `retryCount` is above 0 |
| Fresh attempt | The attempt after a lossy handoff: `retryCount` 0, the same prompt and sender, no flag |
| Later attempt | A retry or a fresh attempt of a prompt |

## File Ownership

| File | Change |
|---|---|
| `packages/sdk/src/session-proxy.ts` | New helpers `isSessionOpeningPrompt`, `mayRerunOpeningPrompt` and `openingPromptRerunState`; the record step of `runTurn` |
| `packages/sdk/src/types.ts` | Comment of `TurnOptions.bootstrap` |
| `packages/sdk/src/session-dumper.ts` | Label of a marked `user.message` |
| `packages/app/ui/core/src/history.js` | `buildChatMessage` copies the marker |
| `packages/app/ui/core/src/selectors.js` | New predicate `isOpeningPromptMessage`; the opening row; the header label |
| `docs/user-guide/portal.md` | One sentence in the sub-agent walk-through |
| `packages/sdk/test/local/opening-prompt-record.test.js` | New test file |
| `packages/sdk/test/local/opening-prompt-native.test.js` | New test file |
| `packages/sdk/test/local/opening-prompt-worker.test.js` | New test file |
| `packages/sdk/test/unit/session-dumper-opening-prompt.test.mjs` | New test file |
| `packages/app/ui/core/test/opening-prompt-row.test.mjs` | New test file |

## Step 1: the helpers

File `packages/sdk/src/session-proxy.ts`, after `isQuietSystemOnlyTurn`. Add `normalizeMessageSender` to the existing import from `./message-sender.js`.

### 1a: the first attempt

```ts
export function isSessionOpeningPrompt(
    input: { bootstrap?: boolean; sender?: unknown },
    promptForRecord: string,
): boolean {
    if (input.bootstrap !== true) return false;
    if (normalizeMessageSender(input.sender) === undefined) return false;
    const bare = promptForRecord.trim();
    return bare.length > 0 && bare !== SYSTEM_ONLY_TURN_PROMPT;
}
```

| Input | Result | Reason |
|---|---|---|
| `bootstrap: true`, agent sender, `Review the schema for races.` | `true` | Somebody sent it |
| `bootstrap: true`, no sender, `Continue on gpt-5.` | `false` | The runtime made it for itself |
| `bootstrap: true`, system sender, the internal wake-up text | `false` | A wake-up or a system-only turn |
| No `bootstrap`, a person's sender, `hello` | `false` | An ordinary prompt; the existing path records it |

### 1b: the shape of a later attempt

The orchestration gives the flag to the first attempt only. A later attempt keeps the sender and loses the flag. `mayRerunOpeningPrompt(input, promptForRecord)` says whether a turn has that shape.

| Condition | Why |
|---|---|
| `input.bootstrap` is not true | A flagged prompt is decided by step 1a |
| The sender is an agent's or the system's | A person's prompt is never an opening prompt of this kind |
| No client message id | A prompt with an id is deduplicated by turn start already |
| The text is not the internal wake-up text, the carried-steers wake or a wait's sentence | Those are never recorded |
| `isInternalSystemPrompt` does not match | A runtime notice is recorded as `system.message` |

### 1c: what the transcript says

`openingPromptRerunState(catalog, sessionId, promptForRecord, sender, isRetry)` returns one of three values. It reads with `getSessionEventsBefore`, which returns the newest events of the given types, oldest first.

| Order | Read | Result |
|---|---|---|
| 1 | The newest 10 `user.message` events. None exist. | Go to read 2 |
| 2 | The newest 10 `assistant.message` and `system.message` events. One is an answer, or a system message with a sender or a client message id. | `"other"` |
| 2 | The same read finds none of those | `"empty"` |
| 1 | User messages exist, and `isRetry` is true | `"other"`, with no further read |
| 1 | The newest user message is not this prompt's marked record | `"other"`, with no further read |
| 3 | The newest 10 `session.lossy_handoff` events. None is the orchestration's with a sequence number above the record's. | `"other"` |
| 4 | The newest `session.turn_started` or `session.turn_completed` event. Its sequence number is above the handoff's. | `"other"` |
| 4 | No such event after the handoff | `"recorded"` |

"This prompt's marked record" has `bootstrap: true`, the same `content`, and a sender with the same kind, session id and display.

The orchestration's handoff event has `nextStep: "release_affinity_and_resume_on_any_worker"`. The worker writes the same event type for its own replays, with `recoveryMode` and another `nextStep`. Those do not count. The constant `ORCHESTRATION_LOSSY_HANDOFF_NEXT_STEP` holds the text.

A runtime note is a `system.message` with no sender and no client message id. The worker can write one before turn start, so it must not count as a message.

A failed read throws. The caller catches it.

## Step 2: the record step of `runTurn`

File `packages/sdk/src/session-proxy.ts`, the block that fills `promptRecords`.

1. After `isCarriedWake`, compute `flaggedOpeningPrompt`. It is `isSessionOpeningPrompt(input, promptForRecord)`, and false for a timer prompt or a carried wake.
2. Before the record condition, compute `rerunState`. It is null unless `mayRerunOpeningPrompt` is true. Then it is the result of `openingPromptRerunState`, or `"unknown"` when the read throws.
3. `isOpeningPrompt` is `flaggedOpeningPrompt || rerunState === "empty"`.
4. In the condition, replace `!input.bootstrap` with `(!input.bootstrap || isOpeningPrompt)`.
5. Add `rerunState !== "recorded"` to the condition.
6. Extend the retry clause with `|| rerunState === "empty"`.
7. When `isOpeningPrompt` is true, set `eventData.bootstrap = true`.

```ts
const isOpeningPrompt = flaggedOpeningPrompt || rerunState === "empty";
if (catalog && !isTimerPrompt && (!input.bootstrap || isOpeningPrompt) && !isCarriedWake && promptForRecord
    && rerunState !== "recorded"
    && (!isRetryAttempt || (tc && incomingClientMessageIds.length > 0) || rerunState === "empty")) {
```

| Attempt | Flag | `rerunState` | Record added |
|---|---|---|---|
| First attempt of a kickoff | yes | null, no read | Yes, marked. Turn start writes it once for the turn. |
| Retry of a kickoff, an earlier attempt recorded it | no | `"other"` | No, as today |
| Retry of a kickoff, nothing recorded | no | `"empty"` | Yes, marked |
| Fresh attempt of a kickoff, an earlier attempt recorded it | no | `"recorded"` | No |
| The same sender repeats its marked first message, no handoff | no | `"other"` | Yes, no marker, as today |
| Fresh attempt of a kickoff, nothing recorded | no | `"empty"` | Yes, marked |
| An agent's ordinary message, first attempt | no | `"other"` | Yes, no marker, as today |
| An agent's ordinary message, retry | no | `"other"` | No, as today |
| An agent's message into an empty session, first attempt | no | `"empty"` | Yes, marked |
| A retry in a session with answers and no user message | no | `"other"` | No, as today |
| Any later attempt, the read throws | no | `"unknown"` | Retry: no. First attempt: yes, no marker. Both as today. |
| A runtime bootstrap prompt | yes, no sender | null, no read | No, as today |
| A runtime notice, a prompt with ids, a person's prompt | no | null, no read | As today |

The event type keeps its existing rule. A text that `isInternalSystemPrompt` matches is recorded as `system.message`; every other text as `user.message`. The sender, attachments and client message ids are copied as today.

Turn start decides whether a record without ids is written: only for a turn index above the highest started one. A thrown attempt keeps its turn index, and a returned error raises it. Both cases were run on the real orchestration; see [test-spec.md](test-spec.md).

## Step 3: the comment of `TurnOptions.bootstrap`

File `packages/sdk/src/types.ts`. The comment says a bootstrap turn is never recorded as a user message. Reword it: the prompt is recorded only when it is a session's opening prompt.

## Step 4: the session dump

File `packages/sdk/src/session-dumper.ts`, case `user.message`. Add one branch before the `User` branch.

| Event data | Dump line |
|---|---|
| `bootstrap: true`, sender display `agent-manager · task` | `🚩 **First prompt** (agent-manager · task):` then the quoted text |
| `bootstrap: true`, no display | `🚩 **First prompt:**` then the quoted text |
| No marker | `👤 **User:**`, as today |

## Step 5: the chat message carries the marker

File `packages/app/ui/core/src/history.js`, the object `buildChatMessage` returns. Add `bootstrap: true` only when `event.data.bootstrap === true`. A message without the marker gets no new key.

## Step 6: the opening row

File `packages/app/ui/core/src/selectors.js`.

1. Add and export `isOpeningPromptMessage(message)`. It is true for a user-role message with `bootstrap === true` and an agent or system sender.
2. In `buildChatMessageLinesUncached`, the agent call-row branch skips a message for which `isOpeningPromptMessage` is true.
3. The kickoff branch also takes such a message. It returns one `systemNotice` line with no `callPreview`, so the portal never folds it.
4. In `describeChatMessageHeader`, such a message is labelled with its sender's display, never `You`.

`isAgentKickoffMessage` keeps its meaning and its results.

| Message | Row kind | Row text |
|---|---|---|
| User role, marker, agent sender `agent-manager · task` | `systemNotice` | `[time] agent-manager · task: first prompt` |
| User role, marker, system sender `dobby kickoff` | `systemNotice` | `[time] dobby kickoff: opening instruction` |
| User role, system sender, no marker (a held session) | `systemNotice` | As today |
| User role, agent sender, no marker (a later agent message) | `chatCall` | As today |
| User role, marker, a person's sender | Ordinary message | Labelled by the viewer rule, as today |

## Step 7: the user guide

File `docs/user-guide/portal.md`, section "What just happened" of the sub-agent walk-through. Add one sentence: the child's chat pane starts with that prompt as a collapsed row named after the parent agent.

## Order of work

| Order | Work | Check |
|---|---|---|
| 1 | Write the five new test files | Each regression case fails on the base |
| 2 | Steps 1 to 3 | `opening-prompt-record.test.js`, `opening-prompt-native.test.js` and `opening-prompt-worker.test.js` pass |
| 3 | Step 4 | `session-dumper-opening-prompt.test.mjs` passes |
| 4 | Steps 5 and 6 | `opening-prompt-row.test.mjs` passes |
| 5 | Step 7 | Read the rendered sentence |
| 6 | Run every command in [test-spec.md](test-spec.md) | All pass |
