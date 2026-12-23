# Issue \#590 Design Spec: a sent prompt stays on screen

> **Status:** Proposed · **Base:** `microsoft/PilotSwarm` `origin/main` @ `d96843fa8` · **Owner:** `@affandar`

## (a) Summary

A user sends a prompt in the portal, and for a while the prompt is nowhere on screen, although the server has it. The user can think it is lost and send it again. With this change, a sent prompt stays in the pending strip until the chat transcript shows it, also after a page reload.

## (b) Background

The portal shows a sent prompt in one of two places. The **pending strip** above the composer shows prompts that wait for their turn. The **transcript** shows prompts whose turn has started.

| Name | Meaning |
|---|---|
| Receipt | The stored event `user.message` that carries the prompt's message id. It means that the turn has the prompt. |
| Live stream | The WebSocket that pushes new events of the open session to the browser. |
| `lastSeq` | The number of the newest event in the loaded transcript. A sync asks the server for the events after it. |
| Re-check | One HTTP read of the latest receipts, 10 seconds after a send that still waits. |
| Catalog poll | The refresh of the session list, every 4 seconds. |

## (c) Repro

A phone user sends "deploy the fix" to a session that was idle for three hours. The newest loaded event is 1002.

| Step | What happens | Strip | Transcript | `lastSeq` |
|---|---|---|---|---|
| 1 | The user sends the prompt. The server accepts it. | prompt | no | 1002 |
| 2 | Event 1003 (`session.hydrated`) arrives on the live stream. | prompt | no | 1003 |
| 3 | The live stream stalls. The socket still reports open. | prompt | no | 1003 |
| 4 | The server stores the receipt as event 1004. The browser does not get it. | prompt | no | 1003 |
| 5 | 10 seconds after the send, the re-check reads receipt 1004 over HTTP. It clears the strip. | **empty** | **no** | 1003 |

The user sees `Working — rehydrating…` and no prompt. A page refresh brings the prompt back.

## (d) Why it happens

The strip and the transcript are updated by different code. Some code clears the strip, or drops an event from the transcript, without a look at the other place. There are four such paths. The issue reports A, B and C. D was found while checking them.

| Path | Cause in plain words |
|---|---|
| A. Re-check | It reads the receipt and clears the strip. It never adds the event to the transcript. The catalog poll does not help, because it reads events only when the socket is closed. |
| B. Older history | Scrolling up copies the transcript, waits for the older page, then writes the copy back. An event that arrived during the wait is erased, and `lastSeq` moves back. The next live event moves `lastSeq` past the hole for good. |
| C. Page reload | The strip lives only in the page's memory. The new page knows nothing about the waiting prompt. |
| D. Reconnect | After a socket gap, the browser asks for the events after 1003. Live event 1005 arrives first, so `lastSeq` is 1005. The answer then brings 1004. The code sees 1004 below `lastSeq`, takes it as already loaded, and clears the strip. |

The evidence is in the Source References table. Section (e) shows the fix for A. All four paths have a test that failed before the fix.

## (e) The fix

The rule: a prompt leaves the strip only when the transcript shows it, or when it is cancelled. Every read of events must therefore add what it read to the transcript first.

| Step | What happens | Strip | Transcript | `lastSeq` |
|---|---|---|---|---|
| 1 to 4 | The same as before. | prompt | no | 1003 |
| 5 | The re-check reads receipt 1004. It is above `lastSeq`, so the strip is not cleared yet. | prompt | no | 1003 |
| 6 | **Now differs:** the re-check syncs the events after 1003. Event 1004 joins the transcript, and that clears the strip. | empty | prompt | 1004 |

The user sees the prompt move from the strip to the transcript.

**When the sync fails.** The phone has no network at step 6. The strip keeps the prompt. The next successful sync shows it in the transcript.

**While the stream stays silent.** The answer of the turn must also appear. The catalog poll now reads events when two things are true. The stream delivered nothing for 10 seconds, and the session's row changed since the last such read. A stream that delivers causes no extra reads.

The other paths follow the same rule:

| Path | With the fix |
|---|---|
| B | After the wait, the older page is merged into the transcript as it is now. `lastSeq` never moves back. If the transcript was reloaded meanwhile, the page is dropped, and the user can pull again. |
| C | The portal keeps waiting prompts in the browser tab's `sessionStorage`, per user and session. A reloaded page puts them back in the strip when it opens the session. |
| D | A read event below `lastSeq` that the transcript does not hold is inserted at its place. |

Path C in detail:

| State when the page died | After the reload |
|---|---|
| The server accepted the prompt | It is shown as queued. It is not sent again. |
| The answer to the send was lost | It is shown as pending and sent again with the same message id. The server drops the copy if it has the first one. |
| The receipt is already in the loaded transcript | Only the transcript shows it. |
| A cancel was under way | It is shown as queued until the server confirms the cancel. |

A kept prompt is removed when it leaves the strip, when the server refuses it, or after 24 hours. Closing the tab removes all of them.

## (f) What the fix does not cover

| Case | Example |
|---|---|
| Another device or tab | A prompt waits on the phone. The laptop shows it only when its turn starts. This needs a server read of queued prompts, which does not exist. |
| A browser without `sessionStorage` | Storage is blocked or full. A reload loses the waiting prompt from the screen, as before. |
| The silent socket is not reconnected | Stored events arrive through the catalog poll within seconds. The word-by-word preview of an answer stays off until the socket reconnects. |
| An event without a change of the session row | On a silent stream it is read at the next row change, such as the end of the turn. |
| A lost send that is hours old | The server remembers the last 20 message ids. A tab restored within 24 hours, after more than 20 other prompts and 300 events, could send a prompt twice. |
| A receipt older than the loaded transcript | The strip clears. The user scrolls up to see the prompt. |
| Side effects of an inserted event | An event of path D is added to the transcript only. For example, it does not open an artifact preview. |
| Client logging | The issue notes that page loads and socket state are not logged. This change adds no logging. |

## (g) Rejected alternatives

| Alternative | Why not |
|---|---|
| Add only the receipt event to the transcript | `lastSeq` would jump over the events between, and no later sync would read them. |
| A heartbeat in the WebSocket protocol | It needs a protocol change on the client and the server. The catalog poll already runs and covers the stored events. |
| A server read for queued prompts | It needs a new API over the durable queue. The browser already has the text. |
| `localStorage` for path C | Two tabs would show and resend each other's prompts, and the text would outlive the tab. |
| Compare the server's latest event number in each poll | The session rows do not carry that number. Adding it needs a stored-procedure change. |

## (h) Compatibility and risks

- No existing export, route, event, setting or stored server state changes. No SQL migration and no orchestration version is added.
- Hosts without the new storage hook, such as the terminal UI, keep today's behavior for path C.
- Prompt text now stays in the tab's `sessionStorage` while a prompt waits. The key holds the signed-in user, so another user of the same tab does not see it in the portal. The text goes away with the tab.
- The activity list is rebuilt from the loaded events after an older page loads. It is the same list that a page reload builds.
- No formal model covers the portal's client state. `docs/formal` models the server side only, and this change does not touch it.

## What this adds

| Kind | Name | Location |
|---|---|---|
| Module | `sent-prompt-store.js` with `createSentPromptStore` | `packages/app/web/src/lib/` |
| Optional transport property | `sentPrompts` with `list`, `put` and `remove` | Read by the UI controller, set by the portal |
| Optional constructor option | `sentPrompts` of `BrowserPortalTransport` | `packages/app/web/src/browser-transport.js` |
| Controller methods | `restoreSentPrompts`, `keepSentPrompts`, `readsBehindSilentStream` | `packages/app/ui/core/src/controller.js` |
| History functions | `mergeHistoryEvents`, `insertOvertakenEvents` | `packages/app/ui/core/src/history.js` |
| Browser storage key | `pilotswarm.sent-prompt:<user>:<session>:<prompt>` | `sessionStorage` |
| Tests | Two unit test files and one browser spec | See `test-spec.md` |

## (i) Rules relaxed for this change

None.

## Source References

Lines are at `d96843fa8`.

| Claim | File and line |
|---|---|
| Re-check clears the strip from the receipt alone | `packages/app/ui/core/src/controller.js:2599-2619` |
| Older-history load writes back its copy | `packages/app/ui/core/src/controller.js:13629-13752` |
| Catalog poll reads events only for a closed stream | `packages/app/ui/core/src/controller.js:3707-3709` |
| An event at or below `lastSeq` is taken as loaded | `packages/app/ui/core/src/controller.js:8759-8764`, `3878-3898` |
| The reconnect starts a sync while live delivery resumes | `packages/app/ui/core/src/controller.js:8964-8977`, `packages/sdk/api/src/api-client.js:516-536` |
| The strip lives in the store only | `packages/app/ui/core/src/state.js:656`, `packages/app/ui/core/src/reducer.js:3437` |
| The server drops a repeated message id, last 20 | `packages/sdk/src/orchestration/queue.ts:536-566` |
