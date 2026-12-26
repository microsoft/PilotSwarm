# Issue \#590 Implementation Spec

Read `design-spec.md` first. "Window" means the loaded part of a session's events.

## Steps

| # | File | Change |
|---|---|---|
| 1 | `packages/app/ui/core/src/history.js` | Add `mergeHistoryEvents(history, events)`. It adds the events that the window lacks, in order. It rebuilds the chat and activity lists from the raw events before and after. It takes over only the difference, so items whose raw events left the window stay. `lastSeq` never moves back. |
| 2 | same | An inserted final message replaces its live preview. An inserted turn end removes the previews whose last server update is not later than it. `applyLiveTurnToHistory` keeps that time in `liveUpdatedAt`. |
| 3 | same | Add `insertOvertakenEvents(history, events)`. From a server read, it inserts the events at or below `lastSeq` that the window lacks. It does nothing when the read ends before a window that has older pages, because that would leave a hole. |
| 4 | `packages/app/ui/core/src/controller.js` | `mergeSessionEvents` and `catchUpSessionHistory` insert such events first (path D). They keep the live progress of native tasks. |
| 5 | same | `syncSessionEvents` pages from the last row it read. It notes that position in `_unreadEvents` until a read reaches the end. The next sync or history load starts at the note. The catalog poll repeats a read that failed or stopped early. A full first page without a position is the latest page. An empty window takes it and records that older pages exist. A window that already holds an event is loaded again. |
| 6 | same | Add `showReceipts(sessionId, receipts)`. It inserts receipts that the window lacks and notes the position before them as unread. `recheckOutboxReceipts` shows the receipts of waiting prompts first, then reconciles the strip, then syncs from the note (path A). It does nothing after `stop()`. |
| 7 | same | `reconcileOutboxAgainstEvent` matches a message with ids by id only. |
| 8 | same | `expandSessionHistory`: collect the older pages apart. After the last read, merge them and the starting window into the current window. Drop them when the two windows share no event. The branch without a paged read appends the events that arrived meanwhile (path B). |
| 9 | same | Record when the active stream last delivered. `readsBehindSilentStream(sessionId)` is true after 10 seconds of silence when the row changed since the last such read. `_finalizePostCatalogRefresh` then syncs. |
| 10 | same | `setSessionOutboxItems` calls `keepSentPrompts`, which writes changed waiting prompts to `sentPrompts` and removes the ones that left. `handleSessionGone` removes all kept prompts of the session, also those not restored yet. |
| 11 | same | `restoreSentPrompts(sessionId)` puts kept prompts back after the history load. A `pending` one that was tried is `unconfirmed`. `getPendingOutboxItems` leaves it out, so nothing sends it. Each restored prompt gets the normal re-check after 10 seconds. |
| 12 | `packages/app/ui/core/src/selectors.js` | An `unconfirmed` item shows a notice that says why it waits and what the user can do. |
| 13 | `packages/app/ui/core/src/controller.js` | Import `repo-import.js` on demand in the package import handler, to keep the startup size. |
| 14 | `packages/app/web/src/lib/sent-prompt-store.js` | New `createSentPromptStore({ storage, now })` over `sessionStorage`. One key per prompt. It ignores storage errors and drops damaged entries and entries older than 24 hours. |
| 15 | `packages/app/ui/react/src/web-app.js`, `packages/app/web/src/App.jsx` | The controller and `createWebPilotSwarmController` take an optional `sentPrompts`. Only the main workspace passes a store. |
| 16 | `packages/app/web/src/moa/session-outbox-link.js` | Move `linkSessionOutbox` here from `MoaWorkspace.jsx`. It restores kept prompts through the main controller, the only owner of the store. When one view shows a prompt, the link gives its receipt to the main chat and the other panels with `showReceipts`. |

## Not changed

| Item | Reason |
|---|---|
| `packages/sdk` (API client, server, orchestration, SQL) | The fix is in the browser client. |
| Existing tests | None edited. |
| `CHANGELOG.md` | The proposed entry is in `implementation-report.md`. |
