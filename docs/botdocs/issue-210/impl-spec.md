# Issue 210: Implementation Specification

**Status:** Proposed
**Issue:** [microsoft/PilotSwarm#210](https://github.com/microsoft/PilotSwarm/issues/210)
**Base commit:** `f7e250c36` (`origin/main`)

## Summary

This specification lists the exact files, functions, and ordered implementation steps required to surface `session.fifo_overflow` in the shared UI core and portal.
Every change stays inside `packages/app/ui/core`, `packages/app/ui/react`, and `packages/app/web`.
No SDK, orchestration, or database files change.

## File Ownership

| Step | File | Change Type | Responsibility |
|---|---|---|---|
| 1 | `packages/app/ui/core/src/fifo-overflow.js` | New file | Normalize overflow payloads and format notice titles, summaries, Markdown bodies, activity details, and per-item outbox notices. |
| 2 | `packages/app/ui/core/src/index.js` | Edit | Re-export `fifo-overflow.js` helpers additively. |
| 3 | `packages/app/ui/core/src/history.js` | Edit | Add `session.fifo_overflow` to paging filter, history builders, activity formatter, dedup guard, and optimistic live-chat reconciliation. |
| 4 | `packages/app/ui/core/src/selectors.js` | Edit | Render `fifo-overflow` system notices in both line and block transcript selectors and add the `undelivered` outbox phase across overlay blocks and flattened lines. |
| 5 | `packages/app/ui/core/src/controller.js` | Edit | Reconcile `session.fifo_overflow` against local outbox items by exact ID, guard `pending -> queued` promotion, allow local dismiss, and handle fallback failure. |
| 6 | `packages/app/ui/react/src/web-app.js` | Edit | Display `not delivered` counts in mobile status, add a Dismiss button to undelivered `OutboxStrip` items, and exclude terminal outbox items from the pending-batch placeholder. |
| 7 | `packages/app/web/src/index.css` | Edit | Style `.ps-queued-item.is-undelivered` phase/notice text in danger red and style `.ps-queued-dismiss`. |

## Ordered Implementation Steps

### Step 1: Create `packages/app/ui/core/src/fifo-overflow.js`

Create a pure module with zero external runtime dependencies.

| Export | Signature | Behavior |
|---|---|---|
| `normalizeFifoOverflowData` | `(data) => { lostCount, clientMessageIds, kinds, reasons, maxItemBytes }` | Sanitizes arrays and single-value fallbacks, deduplicates non-empty `clientMessageIds`, and infers positive `lostCount`. |
| `formatFifoOverflowByteLimit` | `(maxItemBytes) => string \| null` | Formats exact KiB multiples as `60 KiB` and non-multiples as comma-separated bytes. |
| `formatFifoOverflowTitle` | `(overflow) => string` | Returns `Message not delivered` or `Messages not delivered` for prompts/answers/IDs, or `Queued item(s) not delivered` for timer-only drops. |
| `formatFifoOverflowSummary` | `(overflow) => string` | Joins reason phrase(s) and up to 4 inline client message IDs (with `(+N more)` overflow suffix). |
| `formatFifoOverflowBody` | `(overflow) => string` | Builds Markdown with explanation, exact reason codes, byte limit, kinds, full ID list, and resend guidance. |
| `formatFifoOverflowActivityDetail` | `(data) => string` | Returns compact single-line summary for the `[queue]` activity entry. |
| `formatFifoOverflowItemNotice` | `(overflowNotice) => string` | Formats a concise per-item notice for the sender outbox strip using deduplicated reasons and byte limit. |
| `buildFifoOverflowItem` | `(event, time, createdAt) => ChatItem` | Returns `{ id, kind: "fifo-overflow", role: "system", ...overflow, text, time, createdAt }`. |

### Step 2: Re-export Helpers in `packages/app/ui/core/src/index.js`

Append `export * from "./fifo-overflow.js";` to `packages/app/ui/core/src/index.js`.

### Step 3: Update `packages/app/ui/core/src/history.js`

1. Import `buildFifoOverflowItem`, `formatFifoOverflowActivityDetail`, and `normalizeFifoOverflowData` from `./fifo-overflow.js`.
2. Add `"session.fifo_overflow"` to `CHAT_HISTORY_EVENT_TYPES`.
3. In `areMessagesEquivalent(left, right)`, add `left.kind === "fifo-overflow" || right.kind === "fifo-overflow"` to the identity-only guard.
4. In `formatActivity(event)`, add `case "session.fifo_overflow":` producing `buildLabeledActivityRuns(time, "[queue]", "red", formatFifoOverflowActivityDetail(event?.data), "white")`.
5. In `buildHistoryModel(events, options)`, push `buildFifoOverflowItem(event, formatTimestamp(event.createdAt), eventTimeMs(event))` into `chat` and `formatActivity(event)` into `activity`.
6. In `appendEventToHistory(history, event)`, handle `event.eventType === "session.fifo_overflow"`:
   - Append `buildFifoOverflowItem` if its `id` is not already in `next.chat`, then clamp.
   - If `overflow.clientMessageIds.length > 0`, update any `optimistic: true` user message in `next.chat` with an intersecting `clientMessageIds` entry to set `pendingPhase: "undelivered"` and `overflowNotice`.
   - Append `formatActivity(event)` to `next.activity` if its `id` is not already present, then clamp.

### Step 4: Update `packages/app/ui/core/src/selectors.js`

1. Import `formatFifoOverflowBody`, `formatFifoOverflowItemNotice`, `formatFifoOverflowSummary`, and `formatFifoOverflowTitle` from `./fifo-overflow.js`.
2. Add `buildFifoOverflowLine(message)` returning `buildSystemNoticeLine({ title, summary, body, timestamp, color: "red" })`.
3. Dispatch `message?.kind === "fifo-overflow"` to `buildFifoOverflowLine(message)` in both `selectChatLines` and `buildTranscriptMessageEntryLines`.
4. Add `"undelivered"` to the allowed `pendingPhase` list in `buildPendingOutboxMessage`.
5. In `describeChatMessageHeader`, render `glyph = "✕"` with `glyphColor = "red"` and `roleColor = "red"` when `message?.pendingPhase === "undelivered"`.
6. Add `undelivered: "Not delivered"` to `OUTBOX_PHASE_LABELS`.
7. In `selectOutboxOverlayBlocks`, count `undeliveredCount`, append `${undeliveredCount} not delivered` to the header summary, and set `notice` to `formatFifoOverflowItemNotice(item.overflowNotice)` for `phase === "undelivered"`.
8. In `selectOutboxOverlayLines`, color the status line `"red"` when `block.phase === "undelivered"`.

### Step 5: Update `packages/app/ui/core/src/controller.js`

1. Import `formatFifoOverflowItemNotice` and `normalizeFifoOverflowData` from `./fifo-overflow.js`.
2. Keep `OUTBOX_RECEIPT_EVENT_TYPES` unchanged so existing reconciliation tests stay untouched.
3. Add `markUndeliveredOutboxPrompt(sessionId, event, { exact = false } = {})`:
   - Normalize `event.data`; return `false` when `clientMessageIds` is empty.
   - Match outbox items whose `clientMessageIds` (or `[item.id]`) intersect the event IDs.
   - Transition matched items to `phase: "undelivered"`, clearing `convert` and `convertNotice` and storing `overflowNotice: { reasons, maxItemBytes, seq }`.
   - Skip state dispatch when every matched item already carries the same `undelivered` state and `overflowNotice`.
   - Exit `promptEdit` if a transitioned item was selected for editing.
   - Dispatch `ui/status` with `Not delivered: ${formatFifoOverflowItemNotice(overflowNotice)}` when `!exact`.
4. Call `this.markUndeliveredOutboxPrompt(sessionId, event, { exact })` inside `reconcileOutboxAgainstEvent` when `event.eventType === "session.fifo_overflow"`.
5. In `dispatchPendingOutbox`, promote only when `item.id === mergedItem.id && item.phase === "pending"`.
6. In `acknowledgeOutboxPrompt`, include `item?.phase === "undelivered"` in the exact-ID match branch only (never in the text-fallback branch).
7. In `cancelOutboxItem`, drop `item.phase === "undelivered" || item.phase === "rejected"` items locally with no server `cancelPendingMessage` call.
8. In `_sendFallbackMessage`, treat `current.phase === "undelivered"` as a failed send and return `{ ok: false, clientMessageId, error }`.

### Step 6: Update `packages/app/ui/react/src/web-app.js`

1. In `MobileSessionStatus`, include `"undelivered"` in the queue counts and label it `${count} not delivered`.
2. In `OutboxStrip`, render a `Dismiss` button (`data-testid="dismiss-undelivered"`) when `block.phase === "undelivered"` wired to `controller.cancelOutboxItem(sessionId, block.itemId)`.
3. In `PromptComposer`, compute `hasOutbox` from non-terminal items (`phase !== "undelivered" && phase !== "rejected"`) so the placeholder stays accurate after an overflow.

### Step 7: Update `packages/app/web/src/index.css`

Add rules styling `.ps-queued-item.is-undelivered .ps-queued-item-phase` and `.ps-queued-item.is-undelivered .ps-queued-item-notice` with `var(--ps-danger, #f85149)` plus compact button spacing for `.ps-queued-dismiss`.
