# Issue \#590 Test Spec

Run all commands in the worktree root with Node 24.22.1. Unset the ambient `PG*` and `AZURE_*` variables first. No targeted test needs a database.

## New regression tests

```bash
cd packages/app
node --test ui/core/test/sent-prompt-stays-visible.test.mjs
node --test web/test/sent-prompt-store.test.mjs
```

`sent-prompt-stays-visible.test.mjs` runs the real UI controller with a fake transport. It extends the test in the issue.

| Path | Test | On `origin/main` |
|---|---|---|
| A | Live event delivered; socket closed | Pass (controls) |
| A | Live event missing, socket open: the prompt is in the transcript after the re-check | Fail |
| A | The receipt is 450 events ahead: the window has no hole | Fail |
| A | The sync fails: the strip keeps the prompt, and the next sync shows it | Fail |
| A | Silent stream: the poll reads the events of a changed session, once per change | Fail |
| A | A stream that delivers causes no read | Pass (guard) |
| B | The receipt arrives while a page loads: prompt, page and later events are all there | Fail |
| B | An empty page; a window replaced during the read; a transport without paged reads | Fail |
| D | A later live event overtakes the read, after a reconnect and on a second open | Fail |
| D | The same for the first prompt of a new session | Fail |
| D | An inserted event keeps the live progress of a running native task | Fail |
| C | Reload: the prompt is queued again, is not sent again, and leaves with its receipt | Fail |
| C | Reload after a lost answer: sent again with the same id | Fail |
| C | A cancelled or refused prompt is not kept | Fail |
| C | Already run; another user; session gone | Pass (guards) |

`sent-prompt-store.test.mjs` covers the storage module: user and session separation, order, expiry, damaged entries and blocked storage. The module does not exist on `origin/main`, so it fails there.

## Browser check of the wiring

One new spec reloads the portal while a prompt waits, in the main chat and in a panel. The three existing specs cover the same strip and the older-history load.

```bash
npm run build:web --workspace=pilotswarm
cd packages/app
npx playwright test --config=web/playwright.config.mjs \
  web/test/e2e/sent-prompt-reload.spec.mjs web/test/e2e/outbox-receipts.spec.mjs \
  web/test/e2e/history-loading-gesture.spec.mjs web/test/e2e/history-reachability.spec.mjs
```

## Existing tests that cover the touched code

```bash
cd packages/app
npm run test:ui
npm run test:web
cd ../sdk
npx vitest run test/local/chat-history-type-filter-ui.test.js \
  test/local/portal-browser-contracts.test.js test/local/session-refresh-ui.test.js
```

| File in `ui/core/test` | Covers |
|---|---|
| `outbox-reconcile.test.mjs` | The strip, the re-check and exact-id receipts |
| `sync-events-cursor.test.mjs`, `catalog-delta-sync.test.mjs` | Event sync and the catalog poll's reads |
| `chat-top-history-gate.test.mjs`, `native-task-merge-interactions.test.mjs` | Older-history loads |
| `history-window-cap.test.mjs`, `live-turn-streaming.test.mjs` | Window limits and live previews |
| `turn-control-convert.test.mjs`, `fifo-overflow.test.mjs` | Other changes of the strip |
