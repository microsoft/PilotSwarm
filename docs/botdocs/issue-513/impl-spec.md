# Implementation Spec: Record and Show a Session's First Prompt

**Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`. **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Design:** [design-spec.md](design-spec.md).

This spec lists the exact changes, in order. Each step is small and can be checked alone. Orchestration 1.0.88 changes in place, and no SQL changes.

## Terms

| Term | Meaning |
|---|---|
| Opening prompt | A bootstrap prompt that carries a sender and is not the internal wake-up text |
| Marker | The field `bootstrap: true` on the recorded event and on the chat message built from it |
| Opening row | The collapsed one-line row the UI draws for a marked message from an agent or the system |
| Retry | A turn attempt whose `retryCount` is above 0 |
| Fresh attempt | The attempt after a lossy handoff: `retryCount` 0, the same prompt, flag and sender |
| Later attempt | A retry or a fresh attempt of a prompt |
| `promptRecorded` | A field of the turn's input and of its result: a record step confirmed the opening prompt's record |
| Record step | Turn start, or the hold path's write for a turn that a gate refused |

## File Ownership

| File | Change |
|---|---|
| `packages/sdk/src/session-proxy.ts` | New helpers `isSessionOpeningPrompt` and `isOpeningPromptAttempt`; the record step of `runTurn`; the input field `promptRecorded`; `withOpeningRecord`, which sets the result field |
| `packages/sdk/src/orchestration/turn.ts` | 1.0.88: a retry keeps the flag; `promptRecorded` from the turn's result; the hold path's record of a kickoff, written only when no record exists (`heldPromptRecorded`) |
| `packages/sdk/src/orchestration/state.ts` | 1.0.88: `OwnedRetry.promptRecorded` |
| `packages/sdk/src/orchestration/queue.ts` | 1.0.88: the owed retry's dispatch passes `promptRecorded`; one comment |
| `docs/formal/session-orchestration/OpeningPrompt.tla` | New model, with 25 cases in `cases.json` and `cases.tsv` |
| `packages/sdk/src/types.ts` | Comment of `TurnOptions.bootstrap`; the result field `promptRecorded` (`PromptRecordedCarrier`) |
| `packages/sdk/src/session-dumper.ts` | Label of a marked `user.message` |
| `packages/app/ui/core/src/history.js` | `buildChatMessage` copies the marker |
| `packages/app/ui/core/src/selectors.js` | New predicate `isOpeningPromptMessage`; the opening row; the header label |
| `docs/user-guide/portal.md` | One sentence in the sub-agent walk-through |
| `packages/sdk/test/local/opening-prompt-record.test.js` | New test file |
| `packages/sdk/test/local/opening-prompt-native.test.js` | New test file |
| `packages/sdk/test/local/opening-prompt-worker.test.js` | New test file |
| `packages/sdk/test/local/opening-prompt-held.test.js` | New test file |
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

### 1b: a later attempt

The worker has no helper for a later attempt. Orchestration 1.0.88 keeps the flag on every attempt, so `isSessionOpeningPrompt` is true for each of them. The worker reads no transcript.

## Step 2: the orchestration keeps the flag and says what was recorded

Files under `packages/sdk/src/orchestration`, version 1.0.88 only.

| Order | File | Change |
|---|---|---|
| 1 | `turn.ts`, `RetryContext` | Two new fields: `bootstrap`, the prompt's flag, and `promptRecorded`. |
| 2 | `turn.ts`, `processPrompt` | A new last parameter, `promptRecorded`, default false. The turn's input gets `promptRecorded: true` when it is set. The retry context of a thrown attempt keeps the parameter's value and the prompt's flag. |
| 3 | `turn.ts`, `handleTurnResult`, case `error` | The retry context of a returned error has the prompt's flag. Its `promptRecorded` is the result's `promptRecorded`. An attempt that returned is no proof of a record. |
| 4 | `turn.ts`, `retryContinueOverrides` | Both phases return `bootstrapPrompt: true` for a prompt with the flag. |
| 5 | `turn.ts`, the three calls of `ownedRetryOverrides` | Each passes the retry context's `promptRecorded`. |
| 6 | `state.ts`, `OwnedRetry` | A new optional field, `promptRecorded?: true`. `restoreOwnedRetry` accepts an input without it. `ownedRetryOverrides` takes it as a third parameter. |
| 7 | `queue.ts`, the dispatch of the owed retry | It passes `ownedRetry.promptRecorded === true` to `processPrompt`. |
| 8 | `turn.ts`, `stashBudgetRefusedPrompt` | The record of a held bootstrap prompt with a sender has that sender and `bootstrap: true`. One with no sender keeps the label `agent kickoff`. |
| 9 | `turn.ts`, `heldPromptRecorded`, `holdForWorkspace` and the budget hold | For an opening prompt, the hold path skips its record only when the refused attempt's result has `promptRecorded`. Any other prompt keeps its rule: the workspace hold skips a retry, and the budget hold always records. |

| Attempt of a prompt | `bootstrap` in its input | `promptRecorded` in its input |
|---|---|---|
| First | The prompt's flag | Absent |
| Retry after a thrown attempt | The prompt's flag | As the thrown attempt had it |
| Retry after a returned error | The prompt's flag | `true` when the error's result had `promptRecorded`, else as before |
| Fresh attempt after a lossy handoff | The prompt's flag | `true` when an earlier result had `promptRecorded`, else as before |

The owed retry travels in the continue-as-new input. An input that 1.0.87 or older wrote has no `promptRecorded`, and its retry has no flag unless it is a system-only turn.

`session-proxy.ts` passes the field on: the `turnMeta` of the session proxy's `runTurn`, and the activity's input type.

The turn activity sets the result field in `withOpeningRecord`. It runs for an attempt of an opening prompt, on an error result and on a gate's wait.

| The attempt | `promptRecorded` in its result |
|---|---|
| Its input has `promptRecorded` | `true` |
| Its turn start took the opening prompt's record | `true` |
| It ended before its turn start, and the session row's `turnHigh` is at or above its turn number | `true` |
| It ended before its turn start, and no turn of that number started | Absent |
| It completed, or its prompt is no opening prompt | Absent |

The third row reads the session row with `cmsRetryCritical`. A read that fails throws, and the orchestration retries the attempt at the same turn number.

## Step 3: the record step of `runTurn`

File `packages/sdk/src/session-proxy.ts`, the block that fills `promptRecords`.

1. After `isCarriedWake`, compute `isOpeningPrompt`. It is `isSessionOpeningPrompt(input, promptForRecord)`, and false for a timer prompt or a carried wake.
2. Compute `recordsPrompt`, the rule for this attempt.
3. In the condition, replace `!input.bootstrap` with `(!input.bootstrap || isOpeningPrompt)`, and the retry clause with `recordsPrompt`.
4. When `isOpeningPrompt` is true, set `eventData.bootstrap = true`.

```ts
const recordsPrompt = isOpeningPrompt
    ? input.promptRecorded !== true && (!isRetryAttempt || Boolean(tc))
    : !isRetryAttempt || (Boolean(tc) && incomingClientMessageIds.length > 0);
if (catalog && !isTimerPrompt && (!input.bootstrap || isOpeningPrompt) && !isCarriedWake && promptForRecord
    && recordsPrompt) {
```

`tc` is the turn-control path. Every registered orchestration version runs it.

| Attempt | Flag | `promptRecorded` | Record given to turn start |
|---|---|---|---|
| First attempt of a kickoff | yes | no | Yes, marked. Turn start writes it once for the turn. |
| Retry of a kickoff after a thrown attempt | yes | no | Yes, marked. Turn start writes it only on the turn's first start. |
| Retry of a kickoff after an error that followed turn start | yes | yes | No |
| Retry of a kickoff after an error before turn start | yes | no | Yes, marked. The turn number is new, so turn start writes it. |
| Fresh attempt of a kickoff, an earlier result had `promptRecorded` | yes | yes | No |
| Fresh attempt of a kickoff, every earlier attempt threw | yes | no | Yes, marked. Turn start decides, as for a retry. |
| A kickoff on an activity name without turn control | yes | any | First attempt only |
| The same sender repeats its first message | no | no | Yes, no marker, as today |
| An agent's ordinary message, first attempt | no | no | Yes, no marker, as today |
| An agent's ordinary message, retry | no | no | No, as today |
| A later attempt that 1.0.87 or older built | no | no | As an ordinary message: a retry no, a fresh attempt yes |
| A runtime bootstrap prompt | yes, no sender | any | No, as today |
| A runtime notice, a prompt with ids, a person's prompt | no | no | As today |

The event type keeps its existing rule. A text that `isInternalSystemPrompt` matches is recorded as `system.message`; every other text as `user.message`. The sender, attachments and client message ids are copied as today.

Turn start decides whether a record without ids is written: only for a turn index above the highest started one. A thrown attempt keeps its turn index, and a returned error raises it. Both cases were run on the real orchestration; see [test-spec.md](test-spec.md).

## Step 4: the comment of `TurnOptions.bootstrap`

File `packages/sdk/src/types.ts`. The comment says a bootstrap turn is never recorded as a user message. Reword it: the prompt is recorded only when it is a session's opening prompt.

## Step 5: the session dump

File `packages/sdk/src/session-dumper.ts`, case `user.message`. Add one branch before the `User` branch.

| Event data | Dump line |
|---|---|
| `bootstrap: true`, sender display `agent-manager · task` | `🚩 **First prompt** (agent-manager · task):` then the quoted text |
| `bootstrap: true`, no display | `🚩 **First prompt:**` then the quoted text |
| No marker | `👤 **User:**`, as today |

## Step 6: the chat message carries the marker

File `packages/app/ui/core/src/history.js`, the object `buildChatMessage` returns. Add `bootstrap: true` only when `event.data.bootstrap === true`. A message without the marker gets no new key.

## Step 7: the opening row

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

## Step 8: the user guide

File `docs/user-guide/portal.md`, section "What just happened" of the sub-agent walk-through. Add one sentence: the child's chat pane starts with that prompt as a collapsed row named after the parent agent.

## Order of work

| Order | Work | Check |
|---|---|---|
| 1 | Write the six new test files | Each regression case fails on the base |
| 2 | Steps 1 to 4 | `opening-prompt-record.test.js`, `opening-prompt-native.test.js`, `opening-prompt-worker.test.js` and `opening-prompt-held.test.js` pass |
| 3 | Step 5 | `session-dumper-opening-prompt.test.mjs` passes |
| 4 | Steps 6 and 7 | `opening-prompt-row.test.mjs` passes |
| 5 | Step 8 | Read the rendered sentence |
| 6 | Run every command in [test-spec.md](test-spec.md) | All pass |
| 7 | Run every case of `docs/formal/session-orchestration` | Every case ends as its list expects |
