# Issue 645: Implementation Specification

- **Base commit:** `b3f31aa7f` (`origin/main`)
- **Product diff:** `+96 / -73` lines in 4 files

## Overview

The controller gets one waiting time and one timer for each session.
The panes of Master of Agents use those of the main chat.
A refusal for good ends the tries of that prompt.

## Changes by File

| File | Lines | Change | Reason |
|---|---|---|---|
| `packages/app/ui/core/src/controller.js` | `+60 / -18` | Waits, immediate tries, refusals, and the end of timers. | The fault is here. |
| `packages/app/ui/core/src/selectors.js` | `+1 / -1` | Shows `refusedReason` before the text for a full queue. | The user sees why the prompt was refused. |
| `packages/app/web/src/moa/session-outbox-link.js` | `+6 / -0` | The pane uses the waiting times and the timer of the main chat. | Two panes must not double the tries. |
| `packages/app/web/src/moa/MoaWorkspace.jsx` | `+29 / -54` | Connects a pane before its load and removes the handover. | An old copy of a prompt must not come back. |
| `CHANGELOG.md` | `+10 / -0` | New section `## Unreleased`. | Users see the change. |

### `controller.js`

| Place | Change |
|---|---|
| `isRefusedSend` (new) | Returns `false` for `retryable: true`, 408, 429 and 5xx. Returns `true` for `retryable: false`, 400, 413, three error codes and a session that is over. |
| Constructor | Creates `_outboxDispatchTimers`, `_outboxWaits` and `retryOutbox`. `retryOutbox` clears all waits and plans each waiting try in 10 ms. |
| `scheduleOutboxDispatch(sessionId, wait)` | Without `wait`, a planned try keeps its time. With `wait`, the new time replaces it. After a stop, or when nothing waits, it only ends the timer. |
| `dispatchPendingOutbox`, failure | A refusal sets the phase `undelivered` and `refusedReason`. Any other failure except 401 and 403 sets the next wait. |
| `dispatchPendingOutbox`, end | Plans the next send in one place. A second caller during a send no longer plans one. |
| `setSessionOutboxItems` | When the tried prompt is settled, the prompt behind it goes out in 10 ms. Only the controller that holds the timer does this. |
| `start` and `stop` | `start` adds the listener for `online`, and the handler for a visible tab calls `retryOutbox`. `stop` removes the listener and ends all timers. |
| `handleSessionGone` | Ends the timer of the deleted session. |
| `_sendFallbackMessage` | Reports the reason of the refusal, not a full queue. |

The next wait comes from one line.
Only a prompt that was tried before doubles the wait:

```js
wait = Math.min(30_000, (attemptedItem && this._outboxWaits.get(sessionId) * 2) || 1000);
```

### `session-outbox-link.js`

`linkSessionOutbox` gives the pane the map `_outboxWaits` of the main chat.
It also sends each `scheduleOutboxDispatch` call for that session to the main chat.
Both stay after the pane is disconnected, so a hidden pane that still reads starts no timer of its own.

### `MoaWorkspace.jsx`

1. `linkOutbox` connects the pane before its chat loads, and once more after the load.
2. Until the load ends, `reconcileById` settles a prompt by its message id only.
3. `cached.pendingSend` covers every send under way, so a second Enter does not hide an upload that still runs.
4. `suspend` waits for these sends before it disconnects a hidden pane.
5. A pane that could not load stays connected, because its composer can still send.

## What Was Removed

| Removed from `MoaWorkspace.jsx` | Why it is not needed |
|---|---|
| `retainedOutboxes`, `outboxListeners`, `retainOutbox`, `restoreOutbox` | The main chat always has the prompts of each pane. |
| `handoffPendingOutbox` and its two callers | The pane has no prompts of its own to hand over. |
| `wrappedSchedule` and `cached.scheduleDispatch` | The pane plans its tries through the main chat. |

## What Must Not Change

| Rule | How the code keeps it |
|---|---|
| Message ids | A prompt that was tried keeps its text, attachments and ids in each try. |
| Order of prompts | A prompt that was tried goes first and alone. New prompts follow. |
| 10 ms for a normal send | `scheduleOutboxDispatch` without `wait` still uses 10 ms. |
| 401 and 403 | These answers are checked first and keep their own path. |
| Limit of the start files | The limit of 1,850,000 bytes in the test is not raised. |

## File Ownership

| File | Responsibility |
|---|---|
| `packages/app/ui/core/src/controller.js:799-807` | Sorting of refusals for good. |
| `packages/app/ui/core/src/controller.js:2019-2026` | Timers, waits and `retryOutbox`. |
| `packages/app/ui/core/src/controller.js:2196-2209` | The prompt behind a settled one. |
| `packages/app/ui/core/src/controller.js:2839-2993` | Planning, sending and the next wait. |
| `packages/app/ui/core/src/controller.js:3251-3339` | Listeners and the end of timers. |
| `packages/app/ui/core/src/selectors.js:4375` | The reason in the list of waiting prompts. |
| `packages/app/web/src/moa/session-outbox-link.js:22-29` | One timer for all panes of a session. |
| `packages/app/web/src/moa/MoaWorkspace.jsx:218-340` | Connection of a pane from its start to its end. |
