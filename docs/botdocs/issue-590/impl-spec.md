# Issue \#590 Implementation Spec

Read `design-spec.md` first. "Window" means the loaded part of a session's events.

## Steps

| # | File | Change |
|---|---|---|
| 1 | `packages/app/ui/core/src/history.js` | Add `mergeHistoryEvents(history, events)`. It adds the events that the window lacks, in order. It rebuilds the chat and activity lists from the raw events before and after. It takes over only the difference, so items whose raw events left the window stay. `lastSeq` never moves back. |
| 2 | same | An inserted final message replaces its live preview. An inserted turn end removes the previews of the ended turn. Previews of a newer turn stay. |
| 3 | same | Add `insertOvertakenEvents(history, events)`. From a server read, it inserts the events at or below `lastSeq` that the window lacks. It does nothing when the read ends before a window that has older pages, because that would leave a hole. |
| 4 | `packages/app/ui/core/src/controller.js` | `mergeSessionEvents` and `catchUpSessionHistory` insert such events first (path D). They keep the live progress of native tasks. |
| 5 | same | `syncSessionEvents` pages from the last row it read. It notes that position in `_unreadEvents` until a read reaches the end. The next sync or history load starts at the note. The catalog poll repeats a read that failed or stopped early. |
| 6 | same | `recheckOutboxReceipts` passes its receipts to `applyOutboxReceipts`. That checks whether the window holds each receipt, not only `lastSeq`. For a receipt it lacks, it syncs, and merges the receipt itself if the stream skipped it (path A). |
| 7 | same | `reconcileOutboxAgainstEvent` matches a message with ids by id only. |
| 8 | same | `expandSessionHistory`: collect the older pages apart. After the last read, merge them and the starting window into the current window. Drop them when the two windows share no event. The branch without a paged read appends the events that arrived meanwhile (path B). |
| 9 | same | Record when the active stream last delivered. `readsBehindSilentStream(sessionId)` is true after 10 seconds of silence when the row changed since the last such read. `_finalizePostCatalogRefresh` then syncs. |
| 10 | same | `setSessionOutboxItems` calls `keepSentPrompts`, which writes changed waiting prompts to `sentPrompts` and removes the ones that left. `handleSessionGone` removes all kept prompts of the session, also those not restored yet. |
| 11 | same | `restoreSentPrompts(sessionId)` puts kept prompts back after the history load. A `pending` one that was tried is `unconfirmed`, and `getPendingOutboxItems` leaves it out, so no flush sends it. |
| 12 | same | `settleRestoredPrompts` reads the receipts back to `sentAfterSeq`, up to 20 pages of 50, and applies them. After a complete read, it clears `unconfirmed` and flushes. A failed read is repeated after 10 seconds. |
| 13 | same | Import `repo-import.js` on demand in the package import handler, to keep the startup size. |
| 14 | `packages/app/web/src/lib/sent-prompt-store.js` | New `createSentPromptStore({ storage, now })` over `sessionStorage`. One key per prompt. It ignores storage errors and drops damaged entries and entries older than 24 hours. |
| 15 | `packages/app/ui/react/src/web-app.js`, `packages/app/web/src/App.jsx` | The controller and `createWebPilotSwarmController` take an optional `sentPrompts`. Only the main workspace passes a store. |
| 16 | `packages/app/web/src/moa/session-outbox-link.js` | Move `linkSessionOutbox` here from `MoaWorkspace.jsx`. It restores kept prompts through the main controller, the only owner of the store. It keeps a prompt in the panel until the panel's transcript has its receipt. |

## Not changed

| Item | Reason |
|---|---|
| `packages/sdk` (API client, server, orchestration, SQL) | The fix is in the browser client. |
| Existing tests | None edited. |
| `CHANGELOG.md` | The proposed entry is in `implementation-report.md`. |
