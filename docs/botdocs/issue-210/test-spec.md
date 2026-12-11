# Issue 210: Test Specification

**Status:** Proposed
**Issue:** [microsoft/PilotSwarm#210](https://github.com/microsoft/PilotSwarm/issues/210)
**Base commit:** `f7e250c36` (`origin/main`)

## Summary

This test plan defines one new regression test file for `session.fifo_overflow` transcript rendering, outbox reconciliation, and portal SSR.
It also lists the existing targeted suites covering every touched file.
Every new regression test must fail against unmodified `origin/main` before product code changes and pass after implementation.
No existing test file is modified or deleted.

## New Regression Test File

Create `packages/app/ui/core/test/fifo-overflow.test.mjs` with the cases below:

| # | Test Case | Expected Failure Before Fix | Expected Pass After Fix |
|---|---|---|---|
| 1 | `CHAT_HISTORY_EVENT_TYPES` includes `session.fifo_overflow` | `false` (`session.fifo_overflow` absent) | `true` |
| 2 | `buildHistoryModel` and `appendEventToHistory` produce a `fifo-overflow` system notice and `[queue]` activity for `too-large` | No chat item created; generic `[session.fifo_overflow]` activity | `kind: "fifo-overflow"`, `role: "system"`, summary shows `too-large`, `60 KiB`, and IDs; red `[queue]` activity |
| 3 | `full` and mixed (`too-large` + `full`) overflows plus ID-less `answer` and `timer` drops format accurately | No chat item rendered | Both `selectChatLines` and `selectTranscriptBlocks` render matching `systemNotice` text and Markdown details body |
| 4 | Two back-to-back `session.fifo_overflow` events with identical text and IDs are not collapsed by dedup | Zero notices rendered | Both distinct notices stay in `history.chat` |
| 5 | Live `session.fifo_overflow` marks matching sender outbox item `undelivered` while leaving unrelated items `queued` | Outbox item stays `queued` | Matched item becomes `undelivered` with red `✕`, `"Not delivered"`, and reason notice in both `selectOutboxOverlayBlocks` and `selectOutboxOverlayLines` |
| 6 | Bulk history load (`ensureSessionHistory`) and reconnect catch-up reconcile `session.fifo_overflow` to `undelivered` | Outbox item stays `queued` | Matched item transitions to `undelivered`; repeated replay is idempotent |
| 7 | Fast `session.fifo_overflow` arriving while `transport.sendMessage` is in flight stays `undelivered` on both resolve and reject | `dispatchPendingOutbox` overwrites phase back to `queued` or `pending` | Item stays `undelivered` with no auto-resend |
| 8 | Dismissing an `undelivered` outbox item via `cancelOutboxItem` removes it locally without calling `cancelPendingMessage` | Calls `cancelPendingMessage` or leaves item | Item removed locally; zero `cancelPendingMessage` calls |
| 9 | Same-ID resend that later records durable `user.message` clears the `undelivered` outbox item; unrelated text never clears it | Item never enters `undelivered` | Exact ID clears `undelivered`; text-only match leaves `undelivered` intact |
| 10 | Durable `user.message` is never marked `undelivered`, and steer fallback returns `ok: false` with overflow error | Fallback loops without overflow error | Durable `user.message` stays `✓✓`; fallback returns `ok: false` with overflow reason |
| 11 | Portal SSR (`PilotSwarmWebApp`) renders both the `session.fifo_overflow` system notice and the `undelivered` outbox strip with a Dismiss button | Notice and Dismiss button absent | HTML includes `Message not delivered`, reason, client ID, `data-phase="undelivered"`, and `data-testid="dismiss-undelivered"` |

## Existing Targeted Test Suites

| Test File | Coverage |
|---|---|
| `packages/app/ui/core/test/outbox-reconcile.test.mjs` | Verifies `OUTBOX_RECEIPT_EVENT_TYPES`, receipt re-check bounds, and reconnect catch-up remain intact. |
| `packages/app/ui/core/test/outbox-system-receipt.test.mjs` | Verifies exact-ID vs text-fallback acknowledgement rules remain intact. |
| `packages/app/ui/core/test/turn-control-convert.test.mjs` | Verifies `selectOutboxOverlayBlocks`, `selectOutboxOverlayLines`, revision tracking, and steer conversion remain intact. |
| `packages/app/ui/core/test/epoch-divider.test.mjs` | Verifies `CHAT_HISTORY_EVENT_TYPES` and inline system transcript notices remain intact. |
| `packages/app/ui/core/test/rich-chat-blocks.test.mjs` | Verifies `selectChatLines` and `selectTranscriptBlocks` parity remains intact. |
| `packages/app/ui/core/test/stopped-prompt.test.mjs` | Verifies user message delivery glyph rules (`✓✓` vs `⊘`) remain intact. |
| `packages/app/ui/core/test/session-warning-history.test.mjs` | Verifies warning dedup and history paging remain intact. |
| `packages/app/ui/core/test/app-render-smoke.test.mjs` | Verifies full desktop and mobile SSR rendering of `PilotSwarmWebApp`. |
| `npm run test:web --workspace=pilotswarm` | Runs web API tests and the repository zero-trace gate across all tracked files. |

## Exact Test Commands

Run all commands inside `/workspace/tasks/pilotswarm-issue-210` on `pse-devws6` after `source /workspace/env.sh` (which unsets `PG*` and `AZURE_*`):

```bash
# 1. Verify RED phase (before product code edits)
node --test packages/app/ui/core/test/fifo-overflow.test.mjs

# 2. Verify GREEN phase (new + existing targeted suites)
node --test \
  packages/app/ui/core/test/fifo-overflow.test.mjs \
  packages/app/ui/core/test/outbox-reconcile.test.mjs \
  packages/app/ui/core/test/outbox-system-receipt.test.mjs \
  packages/app/ui/core/test/turn-control-convert.test.mjs \
  packages/app/ui/core/test/epoch-divider.test.mjs \
  packages/app/ui/core/test/rich-chat-blocks.test.mjs \
  packages/app/ui/core/test/stopped-prompt.test.mjs \
  packages/app/ui/core/test/session-warning-history.test.mjs \
  packages/app/ui/core/test/app-render-smoke.test.mjs
npm run test:web --workspace=pilotswarm

# 3. Verify web portal bundle builds cleanly and privacy check passes
npm run build:web --workspace=pilotswarm
node scripts/check-repository-privacy.mjs
```
