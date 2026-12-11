# Issue 210: Surface `session.fifo_overflow` in the Portal and Shared UI

**Status:** Proposed
**Issue:** [microsoft/PilotSwarm#210](https://github.com/microsoft/PilotSwarm/issues/210)
**Base commit:** `f7e250c36` (`origin/main`)

## Summary

Orchestration 1.0.82 emits a durable `session.fifo_overflow` event when a queued item exceeds 60 KiB (`too-large`) or the 20-bucket FIFO is full (`full`).
Today, no UI layer handles `session.fifo_overflow`, so senders see their message stay stuck in the `queued` state with no explanation.
This design renders `session.fifo_overflow` as a system notice in the shared transcript and marks matching local outbox messages as `undelivered`.

## Glossary

| Term | Meaning |
|---|---|
| `session.fifo_overflow` | Durable CMS event recorded by the orchestration when queued items are refused (`too-large`) or dropped (`full`). |
| Outbox item | Client-local record in `state.outbox.bySessionId[sessionId]` tracking a prompt from submit until durable receipt. |
| `clientMessageIds` | Array of client-generated message IDs (such as `msg:1700:abc`) carried on prompts and overflow events. |
| System notice | Collapsible `kind: "systemNotice"` transcript line shared by portal block rendering and flattened-line selectors. |
| Undelivered phase | New outbox phase (`"undelivered"`) showing a red `✕` marker, `"Not delivered"` label, and failure reason. |

## Problem and Current Behavior

When a user sends a prompt over 60 KiB or when all 20 FIFO buckets are full, the orchestration refuses or drops the item.
It writes `session.fifo_overflow` with `lostCount`, `clientMessageIds`, `kinds`, `reasons`, and `maxItemBytes`.
It never writes a `user.message` event for the refused item, and it does not record its IDs as seen.

| Surface | Current Behavior | Target Behavior |
|---|---|---|
| Shared transcript (`history.js`) | Event falls through to generic `[session.fifo_overflow]` activity only; nothing enters `history.chat`. | Adds a `kind: "fifo-overflow"` system item to `history.chat` and a red `[queue]` row to `history.activity`. |
| Backward history paging | `CHAT_HISTORY_EVENT_TYPES` omits `session.fifo_overflow`, so notices disappear on scroll or reload. | `CHAT_HISTORY_EVENT_TYPES` includes `session.fifo_overflow` so notices survive paging and reload. |
| Portal and line selectors (`selectors.js`) | No renderer for `fifo-overflow`; no `undelivered` phase for outbox items. | Renders `kind: "systemNotice"` in red with reason and IDs; renders `undelivered` outbox rows as `✕` `"Not delivered"`. |
| Sender outbox (`controller.js`) | `reconcileOutboxAgainstEvent` ignores `session.fifo_overflow`; the prompt stays `queued` forever. | Transitions matching outbox items (by exact `clientMessageIds`) to `phase: "undelivered"` with a dismiss action. |
| Archived terminal client | Removed in PR 425 (`67a1048dd`), enforced by a repository zero-trace gate. | Parity holds across both portal blocks (`selectTranscriptBlocks`, `selectOutboxOverlayBlocks`) and flattened lines (`selectChatLines`, `selectOutboxOverlayLines`). |

## Architecture and Data Flow

```svg
<svg viewBox="0 0 760 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="FIFO overflow event flow">
  <rect width="760" height="220" rx="10" fill="#0d1117"/>
  <rect x="18" y="24" width="195" height="72" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="32" y="52" fill="#79c0ff" font-family="monospace" font-size="13" font-weight="bold">Orchestration (queue.ts)</text>
  <text x="32" y="74" fill="#e6edf3" font-family="monospace" font-size="11">session.fifo_overflow</text>
  <rect x="255" y="24" width="225" height="72" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="269" y="52" fill="#ffa657" font-family="monospace" font-size="13" font-weight="bold">history.js + fifo-overflow.js</text>
  <text x="269" y="74" fill="#e6edf3" font-family="monospace" font-size="11">chat item + [queue] activity</text>
  <rect x="522" y="24" width="220" height="72" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="536" y="52" fill="#56d364" font-family="monospace" font-size="13" font-weight="bold">selectors.js + web-app.js</text>
  <text x="536" y="74" fill="#e6edf3" font-family="monospace" font-size="11">Red systemNotice in transcript</text>
  <rect x="255" y="126" width="225" height="72" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="269" y="154" fill="#ffa657" font-family="monospace" font-size="13" font-weight="bold">controller.js reconcile</text>
  <text x="269" y="176" fill="#e6edf3" font-family="monospace" font-size="11">exact ID match -> undelivered</text>
  <rect x="522" y="126" width="220" height="72" rx="8" fill="#161b22" stroke="#30363d"/>
  <text x="536" y="154" fill="#56d364" font-family="monospace" font-size="13" font-weight="bold">OutboxStrip + OverlayLines</text>
  <text x="536" y="176" fill="#e6edf3" font-family="monospace" font-size="11">✕ Not delivered + Dismiss</text>
  <path d="M213 60 H255 M480 60 H522 M115 96 V162 H255 M480 162 H522" stroke="#79c0ff" stroke-width="2" fill="none"/>
</svg>
```

### Event Payload Contract

The orchestration emits `session.fifo_overflow` with five fields:

```json
{
  "lostCount": 1,
  "clientMessageIds": ["msg:1700:abc"],
  "kinds": ["prompt"],
  "reasons": ["too-large"],
  "maxItemBytes": 61440
}
```

The new helper module `fifo-overflow.js` normalizes partial or missing fields defensively so malformed events never crash the renderer.
When `reasons` has mixed entries (such as `["too-large", "full"]`), `fifo-overflow.js` never guesses a positional ID-to-reason mapping because `clientMessageIds` is flattened across `lostItems`.

### Transcript System Notice

Both `buildHistoryModel` and `appendEventToHistory` add a `kind: "fifo-overflow"`, `role: "system"` item to `history.chat` and a `[queue]` row to `history.activity`.
`areMessagesEquivalent` compares `fifo-overflow` items by `id` only so repeated overflows within 10 seconds never collapse into one notice.
Both `selectChatLines` and `buildTranscriptMessageEntryLines` convert `fifo-overflow` items through `buildSystemNoticeLine` with `color: "red"`.

| Payload Case | Summary Line Shown Inline |
|---|---|
| Single `too-large` prompt with ID `msg:1` | `Message not delivered: 1 message exceeded the 60 KiB limit (too-large) · ID: msg:1` |
| Two `full` prompts with IDs `msg:1`, `msg:2` | `Messages not delivered: 2 messages dropped because the session queue is full (full) · IDs: msg:1, msg:2` |
| Mixed reasons (`too-large` and `full`) | `Messages not delivered: 1 exceeded the 60 KiB limit (too-large), 1 dropped because the session queue is full (full) · IDs: msg:1, msg:2` |
| `too-large` answer with no client IDs | `Message not delivered: 1 answer exceeded the 60 KiB limit (too-large)` |
| `full` timer with no client IDs | `Queued item not delivered: 1 timer dropped because the session queue is full (full)` |

Expanding the `<details>` notice in the portal displays a Markdown breakdown listing exact reasons, kinds, byte limit, every affected client message ID, and next steps.

### Sender Outbox Delivery State

| Current Outbox Phase | Trigger | Next Phase | Side Effect |
|---|---|---|---|
| `pending`, `queued`, `steering`, or `cancelling` | `session.fifo_overflow` matches `clientMessageIds` | `undelivered` | Stores `overflowNotice`, exits edit mode if selected, sets status on live events. |
| `pending` (already transitioned to `undelivered`) | In-flight `transport.sendMessage` resolves late | `undelivered` | Promotion guard (`item.phase === "pending"`) prevents reverting to `queued`. |
| `undelivered` | Durable `user.message` arrives with exact same `clientMessageId` | Removed | Exact-ID acknowledgement clears the entry when a same-ID resend succeeds. |
| `undelivered` | User invokes Dismiss (`cancelOutboxItem`) | Removed | Drops locally with no server cancel tombstone. |
| Unmatched or another sender's session | `session.fifo_overflow` arrives | Unchanged | Shared transcript notice still appears for all viewers. |

If `appendEventToHistory` encounters an `optimistic: true` user message in `history.chat` whose `clientMessageIds` match, it marks that optimistic item `pendingPhase: "undelivered"`.
Durable `user.message` rows in `history.chat` are never marked undelivered because a durable `user.message` proves delivery.

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Reuse `phase: "rejected"` with the 6-second auto-drop timer | Auth refusals auto-clear after 6 seconds, which would hide undelivered prompts before the sender sees them. |
| Add `session.fifo_overflow` to `OUTBOX_RECEIPT_EVENT_TYPES` | Existing `outbox-reconcile.test.mjs` asserts the exact three-element array; compatibility forbids editing existing tests. Live stream, reconnect catch-up, and backward paging already deliver `session.fifo_overflow`. |
| Render a single-line `buildRuleLine` divider like `regen-failed` | Rule lines clip long ID lists and lack an expandable details body for multi-item overflows. |
| Retroactively flag durable `user.message` items | Refused prompts never emit `user.message`, and a same-ID resend that later succeeds produces a valid `user.message`. |

## Compatibility and Risks

- **Zero breaking changes:** No SDK export, Web API route, MCP tool, CLI flag, event payload, SQL schema, or orchestration version changes.
- **Zero existing test edits:** `OUTBOX_RECEIPT_EVENT_TYPES` stays unchanged; all new helpers and outbox states are additive.
- **Zero removed-client token traces:** Every tracked file (including these documents) passes the web zero-trace gate (`npm run test:web --workspace=pilotswarm`).
- **Race risk:** A fast `session.fifo_overflow` can arrive before `transport.sendMessage` resolves; guarding `pending -> queued` promotion eliminates that race.

## Source References

| Area | Repository | File Anchor | Commit |
|---|---|---|---|
| Overflow event emission | `pilotswarm` | `packages/sdk/src/orchestration/queue.ts:327-357` | `f7e250c36` |
| Chat paging filter and history builder | `pilotswarm` | `packages/app/ui/core/src/history.js:24-66,2047-2065,2265-2285` | `f7e250c36` |
| Message dedup identity check | `pilotswarm` | `packages/app/ui/core/src/history.js:997-1003` | `f7e250c36` |
| System notice and outbox selectors | `pilotswarm` | `packages/app/ui/core/src/selectors.js:2160-2177,2583-2635,2887-2898,3695-3765,4238-4309` | `f7e250c36` |
| Outbox dispatch, cancel, and reconciliation | `pilotswarm` | `packages/app/ui/core/src/controller.js:131,2249-2298,2479-2518,2655-2690,6961-7012,14140-14152` | `f7e250c36` |
| Portal outbox strip and mobile status | `pilotswarm` | `packages/app/ui/react/src/web-app.js:2245-2262,8228-8235,8280-8320,11644-11678` | `f7e250c36` |
| Outbox CSS styles | `pilotswarm` | `packages/app/web/src/index.css:4315-4330` | `f7e250c36` |
| Removed-client zero-trace gate | `pilotswarm` | `packages/app/package.json` (`test:web`) | `f7e250c36` |
