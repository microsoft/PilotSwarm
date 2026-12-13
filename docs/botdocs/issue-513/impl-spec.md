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

## File Ownership

| File | Change |
|---|---|
| `packages/sdk/src/session-proxy.ts` | New helper `isSessionOpeningPrompt`; the record step of `runTurn` |
| `packages/sdk/src/types.ts` | Comment of `TurnOptions.bootstrap` |
| `packages/sdk/src/session-dumper.ts` | Label of a marked `user.message` |
| `packages/app/ui/core/src/history.js` | `buildChatMessage` copies the marker |
| `packages/app/ui/core/src/selectors.js` | New predicate `isOpeningPromptMessage`; the opening row; the header label |
| `docs/user-guide/portal.md` | One sentence in the sub-agent walk-through |
| `packages/sdk/test/local/opening-prompt-record.test.js` | New test file |
| `packages/sdk/test/unit/session-dumper-opening-prompt.test.mjs` | New test file |
| `packages/app/ui/core/test/opening-prompt-row.test.mjs` | New test file |

## Step 1: the helper that names an opening prompt

File `packages/sdk/src/session-proxy.ts`, after `isQuietSystemOnlyTurn`.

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

const OPENING_PROMPT_SCAN_LIMIT = 20;
```

| Input | Result | Reason |
|---|---|---|
| `bootstrap: true`, agent sender, `Review the schema for races.` | `true` | Somebody sent it |
| `bootstrap: true`, no sender, `Continue on gpt-5.` | `false` | The runtime made it for itself |
| `bootstrap: true`, system sender, the internal wake-up text | `false` | A wake-up or a system-only turn |
| No `bootstrap`, a person's sender, `hello` | `false` | An ordinary prompt; the existing path records it |

Add `normalizeMessageSender` to the existing import from `./message-sender.js`.

## Step 2: the record step of `runTurn`

File `packages/sdk/src/session-proxy.ts`, the block that fills `promptRecords`.

1. After `isCarriedWake`, compute `isOpeningPrompt`. It is `isSessionOpeningPrompt(input, promptForRecord)`, and false for a timer prompt or a carried wake.
2. Before the record condition, compute `openingPromptOwed` for a retry. It is true when the session's first prompt records hold no opening prompt.
3. Replace `!input.bootstrap` in the condition with `(!input.bootstrap || isOpeningPrompt)`.
4. Extend the retry clause with `|| openingPromptOwed`.
5. When `isOpeningPrompt` is true, set `eventData.bootstrap = true`.

```ts
const isOpeningPrompt = !isTimerPrompt && !isCarriedWake
    && isSessionOpeningPrompt(input as any, promptForRecord);
let openingPromptOwed = false;
if (catalog && isOpeningPrompt && isRetryAttempt && !(tc && incomingClientMessageIds.length > 0)) {
    try {
        const first = await catalog.getSessionEvents(
            input.sessionId, undefined, OPENING_PROMPT_SCAN_LIMIT, ["user.message", "system.message"]);
        openingPromptOwed = !first.some((event: any) =>
            event?.data?.bootstrap === true || event?.data?.content === promptForRecord);
    } catch (error: any) {
        activityCtx.traceInfo(`[runTurn] ... not recorded again: ${error?.message ?? error}`);
    }
}
```

| Attempt | `isOpeningPrompt` | Read | Record added |
|---|---|---|---|
| First attempt, opening prompt | true | none | Yes. Turn start writes it once for the turn. |
| Retry, an earlier attempt recorded it | true | finds the marker | No |
| Retry, a held copy exists with the same text | true | finds equal content | No |
| Retry, nothing recorded | true | finds none | Yes |
| Retry, the read throws | true | fails | No |
| Any attempt, runtime bootstrap prompt | false | none | No, as today |
| Any attempt, a person's prompt | false | none | As today |

The event type keeps its existing rule. A text that `isInternalSystemPrompt` matches is recorded as `system.message`; every other text as `user.message`. The sender, attachments and client message ids are copied as today.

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
| 1 | Write the three new test files | Each regression case fails on the base |
| 2 | Steps 1 to 3 | `opening-prompt-record.test.js` passes |
| 3 | Step 4 | `session-dumper-opening-prompt.test.mjs` passes |
| 4 | Steps 5 and 6 | `opening-prompt-row.test.mjs` passes |
| 5 | Step 7 | Read the rendered sentence |
| 6 | Run every command in [test-spec.md](test-spec.md) | All pass |
