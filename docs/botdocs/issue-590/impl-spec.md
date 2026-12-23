# Issue \#590 Implementation Spec

Read `design-spec.md` first. "Window" means the loaded part of a session's events.

## Steps

| # | File | Change |
|---|---|---|
| 1 | `packages/app/ui/core/src/history.js` | Add `mergeHistoryEvents(history, events)`. It adds the events that the window lacks, in order, and rebuilds the chat and activity lists. It keeps live previews and per-message view state. `lastSeq` never moves back. |
| 2 | same | Add `insertOvertakenEvents(history, events)`. From a server read, it inserts the events at or below `lastSeq` that the window lacks. It does nothing when the read ends before a window that has older pages, because that would leave a hole. |
| 3 | `packages/app/ui/core/src/controller.js` | `mergeSessionEvents` and `catchUpSessionHistory` call `insertOvertakenEvents` first (path D). They keep the live progress of native tasks, as an older-history load does. |
| 4 | same | `recheckOutboxReceipts`: apply the receipts that the window already covers. For a held prompt's receipt above `lastSeq`, first wait for a history load in flight. Then run `syncSessionEvents` with up to 5 pages. Merge the receipt itself if that read did not return it (path A). |
| 5 | same | `expandSessionHistory`: collect the older pages apart. After the last read, merge them and the starting window into the current window. Drop them when the two windows share no event. The branch without a paged read appends the events that arrived meanwhile (path B). |
| 6 | same | Record when the active stream last delivered. `readsBehindSilentStream(sessionId)` is true after 10 seconds of silence when the row changed since the last such read. `_finalizePostCatalogRefresh` then syncs. |
| 7 | same | `setSessionOutboxItems` calls `keepSentPrompts`, which writes changed waiting prompts to `sentPrompts` and removes the ones that left. Phases kept: `pending`, `queued`, `cancelling`, `steering`. `handleSessionGone` clears the session's outbox first. |
| 8 | same | `restoreSentPrompts(sessionId)`: put kept prompts back, apply the receipts in the window by exact id, schedule the 10-second re-check, and flush pending ones. `attachActiveSession` calls it after the history load. |
| 9 | `packages/app/web/src/lib/sent-prompt-store.js` | New `createSentPromptStore({ storage, now })` over `sessionStorage`. One key per prompt. It ignores storage errors and drops damaged entries and entries older than 24 hours. |
| 10 | `packages/app/ui/core/src/controller.js`, `packages/app/ui/react/src/web-app.js`, `packages/app/web/src/App.jsx` | The controller and `createWebPilotSwarmController` take an optional `sentPrompts`. Only the main workspace passes a store. |
| 11 | `packages/app/web/src/moa/MoaWorkspace.jsx` | `linkSessionOutbox` calls `parent.restoreSentPrompts(sessionId)` first. A panel mirrors the main controller's strip, so the main controller is the only owner of the store. |

## Not changed

| Item | Reason |
|---|---|
| `packages/sdk` (API client, server, orchestration, SQL) | The fix is in the browser client. |
| Existing tests | None edited. |
| `CHANGELOG.md` | The proposed entry is in `implementation-report.md`. |
