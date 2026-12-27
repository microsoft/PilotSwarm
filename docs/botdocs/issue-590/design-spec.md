# Issue \#590 Design Spec: a sent prompt stays on screen

> **Status:** Implemented, with five known defects (see section f) · **Base:** `microsoft/PilotSwarm` `origin/main` @ `d96843fa8` · **Owner:** `@affandar`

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

The rule: a prompt leaves the strip only when the transcript shows it, or when it is cancelled. Whatever learns first that a prompt ran puts its receipt into the transcript, and then clears the strip.

| Step | What happens | Strip | Transcript | `lastSeq` |
|---|---|---|---|---|
| 1 to 4 | The same as before. | prompt | no | 1003 |
| 5 | The re-check reads receipt 1004 over HTTP. | prompt | no | 1003 |
| 6 | **Now differs:** the re-check puts event 1004 into the transcript, and that clears the strip. It notes that the events after 1003 may be unread. | empty | prompt | 1004 |
| 7 | The browser syncs from the note, after 1003. Events that were missed join the transcript at their place. | empty | prompt | 1004 |

The user sees the prompt move from the strip to the transcript. A receipt clears only the prompt with its message id, never another prompt with the same text.

**When the sync fails.** The phone has no network at step 7. The prompt is already in the transcript. The note stays, and the catalog poll repeats the read from 1003 until it succeeds.

**While the stream stays silent.** The answer of the turn must also appear. The catalog poll now reads events when two things are true. The stream delivered nothing for 10 seconds, and the session's row changed since the last such read. A stream that delivers causes no extra reads.

The other paths follow the same rule:

| Path | With the fix |
|---|---|
| B | After the wait, the older page is merged into the transcript as it is now. `lastSeq` never moves back. If the transcript was reloaded meanwhile, the page is dropped, and the user can pull again. |
| C | The portal keeps waiting prompts in the browser tab's `sessionStorage`, per user and session. A reloaded page puts them back in the strip when it opens the session. |
| D | A read keeps its own position, so a live event cannot make it skip a page. An event below `lastSeq` that the transcript does not hold is inserted at its place. The insertion changes only what that event changes. |

Path C in detail:

| State when the page died | After the reload |
|---|---|
| The server accepted the prompt | It is shown as queued. It is not sent again. |
| The answer to the send was lost | It is shown as pending, with a notice. It is never sent again by itself. When its receipt arrives, it moves to the transcript. Otherwise the user can cancel it and send it again. Known defect 2 in section (f) applies here. |
| It waited behind another send and was never sent | It is sent after the reload. Known defects 1, 4 and 5 in section (f) apply here. |
| The receipt is already stored | Only the transcript shows it. |
| A cancel was under way | It is shown as queued until the server confirms the cancel. |

The browser cannot find out whether a send without an answer arrived. A missing receipt proves nothing, because the prompt can still wait on the server. The server remembers only 20 message ids, so a copy could run twice. That decision stays with the user.

A kept prompt is removed when it leaves the strip, when the server refuses it, or when the user may no longer read the session. Prompts older than 24 hours are not restored and are deleted lazily when `list(owner, sessionId)` reads that session; if the tab stays open on another session, older text can remain in `sessionStorage` until then. Closing the tab removes all of them.

**Panels.** The portal can show several sessions side by side in panels. A panel and the main chat share the strip, but each has its own transcript. The first one that shows a prompt gives its receipt to the others, so the prompt moves to every transcript at once. Each then reads what it still misses.

## (f) What the fix does not cover

**Known defects.** The third review found them, and a probe confirmed each one on the reviewed code. They are not fixed, because the review rounds had ended and no reviewer would have read a further change.

| # | Defect | Example |
|---|---|---|
| 1 | A restored prompt that was never sent can be sent twice | Its session is open only in a panel. The main controller's send is still out when any event reaches the panel. The panel sends the prompt too, with the same message id. The server normally drops the second copy. |
| 2 | A failed cancel of a send whose answer was lost looks successful | The network fails during the cancel. The prompt leaves the strip, and the status says "Cancelled pending prompt". The original can still run. |
| 3 | A new session can get a hole in its transcript | The first read returns events 52 to 251. Live event 1 arrives during that read. Events 2 to 51 stay hidden until a page reload. |
| 4 | A closed page can still send a restored prompt | The controller stops within 10 ms after it restored a prompt that was never sent. Its send timer still runs. |
| 5 | A restored prompt that was never sent gets two receipt reads | It still waits 10 seconds after the reload. Two timers read the latest 50 receipts. |

**Limits.** These cases are outside this change:

| Case | Example |
|---|---|
| Another device or tab | A prompt waits on the phone. The laptop shows it only when its turn starts. This needs a server read of queued prompts, which does not exist. |
| A browser without `sessionStorage` | Storage is blocked or full. A reload loses the waiting prompt from the screen, as before. |
| The silent socket is not reconnected | Stored events arrive through the catalog poll within seconds. The word-by-word preview of an answer stays off until the socket reconnects. |
| An event without a change of the session row | On a silent stream it is read at the next row change, such as the end of the turn. |
| A send whose answer was lost, and that never arrived | It stays in the strip with its notice until the user cancels it. After 24 hours, a reload no longer shows it. |
| A prompt that ran while the page was gone, more than 50 prompts and 300 events ago | The re-check does not reach its receipt. It stays in the strip until the user cancels it, or a reload after 24 hours. |
| A receipt older than the loaded transcript | The strip clears. The user scrolls up to see the prompt. |
| Side effects of an inserted event | An event of path D is added to the transcript only. For example, it does not open an artifact preview. |
| Client logging | The issue notes that page loads and socket state are not logged. This change adds no logging. |

## (g) Rejected alternatives

| Alternative | Why not |
|---|---|
| Add only the receipt event to the transcript | `lastSeq` would jump over the events between, and no later sync would read them. The fix also notes the gap. |
| Send a prompt again after a reload when no receipt is found | The prompt can wait on the server behind more than 20 others. Its id is then forgotten, and it would run twice. |
| A heartbeat in the WebSocket protocol | It needs a protocol change on the client and the server. The catalog poll already runs and covers the stored events. |
| A server read for queued prompts | It needs a new API over the durable queue. The browser already has the text. |
| `localStorage` for path C | Two tabs would show and resend each other's prompts, and the text would outlive the tab. |
| Compare the server's latest event number in each poll | The session rows do not carry that number. Adding it needs a stored-procedure change. |

## (h) Compatibility and risks

- No existing export, route, event, setting or stored server state changes. No SQL migration and no orchestration version is added.
- A host that does not pass the new `sentPrompts` option keeps today's behavior for path C.
- Prompt text now stays in the tab's `sessionStorage` while a prompt waits. The key holds the signed-in user, so another user of the same tab does not see it in the portal. The text goes away with the tab.
- A message with an id no longer clears a strip item by equal text. A message without an id still does, for older servers.
- No formal model covers the portal's client state. `docs/formal` models the server side only, and this change does not touch it.

The portal's startup code has a size limit in a test. The agent-package importer, used only from the admin console, now loads on demand to make room:

| Startup code | Bytes |
|---|---|
| Limit | 1,850,000 |
| `main` | 1,845,307 |
| This change without the on-demand importer | about 1,851,500 |
| This change | about 1,845,800 |

## What this adds

No server route, event, SQL object or setting is added.

| Kind | Name | Location |
|---|---|---|
| Option | `sentPrompts`, an object with `list`, `put` and `remove`, for `PilotSwarmUiController` and `createWebPilotSwarmController` | `packages/app/ui/core/src/controller.js`, `packages/app/ui/react/src/web-app.js` |
| Controller methods | `keepSentPrompts`, `restoreSentPrompts`, `showReceipts`, `readsBehindSilentStream` | `packages/app/ui/core/src/controller.js` |
| Exported functions | `mergeHistoryEvents`, `insertOvertakenEvents` | `packages/app/ui/core/src/history.js` |
| Module with export | `sent-prompt-store.js`: `createSentPromptStore` | `packages/app/web/src/lib/` |
| Module with export | `session-outbox-link.js`: `linkSessionOutbox`, moved out of `MoaWorkspace.jsx` | `packages/app/web/src/moa/` |
| On-demand chunk | `repo-import.js`, before part of the startup code | Portal bundle |
| Controller state, in memory | `_unreadEvents` (per session: `after`, `failed`), `_liveStreamHeardAt`, `_silentStreamReadAt`, `_stopped` | `packages/app/ui/core/src/controller.js` |
| Strip item field, in memory | `unconfirmed`: a restored send without an answer | The same |
| Live preview field, in memory | `liveUpdatedAt`: the server time of its last update | `packages/app/ui/core/src/history.js` |
| Strip notice | "The page reloaded before the server answered. If this message does not run, copy it, cancel it and send it again." | `packages/app/ui/core/src/selectors.js` |
| Tests | Three unit test files and one browser spec | See `test-spec.md` |

Stored in the tab's `sessionStorage`, one key for each waiting prompt (restored only while under 24 hours old; expired entries are removed lazily when that session is next listed, or when the tab closes):

| Part | Content |
|---|---|
| Key | `pilotswarm.sent-prompt:<user>:<session>:<prompt>` |
| Value | `id`, `text`, `createdAt`, `phase`, `attempted`, `clientMessageIds`, `attachments` (file names only) |
| Phases kept | `pending`, `queued`, `cancelling`, `steering` |

Extra reads, all over existing routes:

| When | Read | Bound |
|---|---|---|
| The re-check finds a receipt that the transcript lacks | Events after the last one loaded before it | 5 pages of 200, then one history load |
| A read failed, or stopped at a full page | The same, from where it stopped | Once for each catalog poll (4 s) until it succeeds |
| A live event overtook a full page | The next pages | 5 pages of 200, then one history load |
| The stream was silent for 10 s and the session row changed | The same as the re-check | Once for each row change |
| A kept prompt is shown again and still waits 10 s later | The latest 50 receipts, as after a normal send | Once for each such prompt; twice for one that was never sent (known defect 5) |
| A read without a position returns a full page, and the transcript holds an earlier event | One history load | Once |
| A session is opened or removed | The keys of `sessionStorage` | No network |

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
| A receipt read by id clears another prompt by equal text | `packages/app/ui/core/src/controller.js:7145-7152` |
| A panel mirrors the main strip only | `packages/app/web/src/moa/MoaWorkspace.jsx:36-66` |
| A prompt can wait after its id left the last 20 | `packages/sdk/src/orchestration/queue.ts:389-394`, `1543-1547`, `packages/sdk/src/orchestration/state.ts:661-713` |
