# Issue 210: Implementation Report

**Status:** Ready for Merge
**Issue:** [microsoft/PilotSwarm#210](https://github.com/microsoft/PilotSwarm/issues/210)
**Branch:** `waldemort/issue-210-show-session-fifo-overflow-in-the-portal`
**Base commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

PilotSwarm now renders `session.fifo_overflow` as a red collapsible system notice in the shared transcript and marks matching local outbox messages as `undelivered`.
Both portal block selectors (`selectTranscriptBlocks`, `selectOutboxOverlayBlocks`) and flattened-line selectors (`selectChatLines`, `selectOutboxOverlayLines`) render identical status, reason, and ID details.
The archived terminal client was removed in PR 425 (`67a1048dd`), so shared UI core and portal parity covers every shipped surface.

## What Changed and Why

| File | Summary of Change |
|---|---|
| `packages/app/ui/core/src/fifo-overflow.js` | Added pure normalization and formatting helpers for overflow titles, inline summaries, expandable Markdown details, `[queue]` activity rows, and per-item outbox notices. |
| `packages/app/ui/core/src/index.js` | Re-exported `fifo-overflow.js` helpers additively. |
| `packages/app/ui/core/src/history.js` | Added `session.fifo_overflow` to `CHAT_HISTORY_EVENT_TYPES`, history builders (`buildHistoryModel`, `appendEventToHistory`), `formatActivity`, and identity-only dedup rules. |
| `packages/app/ui/core/src/selectors.js` | Added `buildFifoOverflowLine` to `selectChatLines` and `buildTranscriptMessageEntryLines`, and added the `undelivered` outbox phase (`✕`, `"Not delivered"`, reason notice) to `selectOutboxOverlayBlocks` and `selectOutboxOverlayLines`. |
| `packages/app/ui/core/src/controller.js` | Added `markUndeliveredOutboxPrompt` in `reconcileOutboxAgainstEvent`, guarded `dispatchPendingOutbox` success and catch paths on `phase === "pending"`, enabled exact-ID resend acknowledgement and local `Dismiss`, and updated `_sendFallbackMessage`. |
| `packages/app/ui/react/src/web-app.js` | Added `not delivered` counts in `SessionHeaderStatus`, a `Dismiss` button in `OutboxStrip`, and excluded `undelivered` items from the `PromptComposer` pending-batch placeholder. |
| `packages/app/web/src/index.css` | Styled `.ps-queued-item.is-undelivered` phase and notice text in danger red and styled `.ps-queued-dismiss`. |
| `packages/app/ui/core/test/fifo-overflow.test.mjs` | Added 11 regression tests covering transcript notices, paging, dedup, outbox reconciliation, races, local dismiss, resend acknowledgement, steer fallback, and portal SSR. |

## Deviations from the Specs

No unplanned deviations occurred.
During publish polish, eight non-blocking Round 1 review findings were resolved and reflected directly in `design-spec.md`, `impl-spec.md`, and `test-spec.md`.

## Tests Run

| Command | Result | Counts |
|---|---|---|
| `node --test packages/app/ui/core/test/fifo-overflow.test.mjs` (RED before product code) | Expected RED | 0 passed, 11 failed |
| `node --test packages/app/ui/core/test/fifo-overflow.test.mjs packages/app/ui/core/test/outbox-reconcile.test.mjs packages/app/ui/core/test/outbox-system-receipt.test.mjs packages/app/ui/core/test/turn-control-convert.test.mjs packages/app/ui/core/test/epoch-divider.test.mjs packages/app/ui/core/test/rich-chat-blocks.test.mjs packages/app/ui/core/test/stopped-prompt.test.mjs packages/app/ui/core/test/session-warning-history.test.mjs packages/app/ui/core/test/app-render-smoke.test.mjs` | Pass | 92 passed, 0 failed |
| `npm run build:web --workspace=pilotswarm` | Pass | Portal Vite bundle built cleanly |
| `npm run build:mcp --workspace=pilotswarm` | Pass | MCP TypeScript built cleanly |
| `npm run test:web --workspace=pilotswarm` | Pass | 330 passed, 0 failed, 22 skipped (`DATABASE_URL` unset); zero-trace and CSS token gates passed |
| `node scripts/check-repository-privacy.mjs` | Pass | 3,223 indexed files, 0 findings |

## Review Rounds

### Round 1 — Verdict: `approved` (0 blockers, 8 non-blocking findings)

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | Important | Unrequested behavior change for existing `rejected` outbox items in `cancelOutboxItem` and `PromptComposer` | Fixed: restricted both edits to `phase === "undelivered"`. |
| 2 | Important | Transient `sendMessage` failure after fast overflow overwrote `undelivered` back to `pending` and auto-resent | Fixed: guarded both catch-path maps in `dispatchPendingOutbox` on `item.phase === "pending"` and added a regression test in case 7. |
| 3 | Important | Optimistic `history.chat` marking in `appendEventToHistory` was unreachable dead code | Fixed: removed the unreachable branch, updated specs, and kept durable `user.message` non-regression coverage. |
| 4 | Important | `_sendFallbackMessage` `undelivered` branch lacked a test | Fixed: added a focused regression test in case 10. |
| 5 | Minor | SSR ID assertion could pass through `OutboxStrip` `data-item-id` | Fixed: matched `ID: <id>` directly inside `ps-system-notice-summary-text`. |
| 6 | Minor | Test 6 did not exercise the `syncSessionEvents` catch-up path | Fixed: added a `syncSessionEvents` catch-up check to case 6. |
| 7 | Minor | `impl-spec.md` named `MobileSessionStatus` instead of `SessionHeaderStatus` | Fixed: updated `impl-spec.md` and `design-spec.md` to `SessionHeaderStatus`. |
| 8 | Minor | `markUndeliveredOutboxPrompt` dispatched global `ui/status` even for background sessions | Fixed: scoped live `ui/status` dispatch to `sessionId === activeSessionId`. |

## Compatibility

No existing test, fixture, snapshot, or test helper was edited or deleted.
No existing SDK export, Web API route, MCP tool, CLI flag, configuration key, event payload, SQL migration, or orchestration version changed.
`OUTBOX_RECEIPT_EVENT_TYPES` remains unchanged, and `CHANGELOG.md` was not edited.

Verification commands run against `origin/main...HEAD`:

```bash
git --no-pager diff --stat origin/main...HEAD
git --no-pager diff --stat origin/main...HEAD -- "packages/**/test/**"
```

The test-folder diff lists only one new file (`packages/app/ui/core/test/fifo-overflow.test.mjs`, 474 insertions, 0 edits to existing tests).

## Changelog entry

- **Portal & Shared UI (`#210`):** Render `session.fifo_overflow` as a red system notice in the shared transcript with reason and client message IDs. Mark matching sender outbox prompts as `Not delivered` with a local `Dismiss` button across portal and line selectors.

## Follow-ups

- Optional UX polish: add a "Copy to composer" action beside `Dismiss` on `undelivered` outbox items. Senders could then trim and resend oversized prompts directly.
- Optional future parity polish: align the keyboard-hint selector (`activeOutbox.length > 0`) with `PromptComposer` when only `undelivered` items remain in the outbox.
