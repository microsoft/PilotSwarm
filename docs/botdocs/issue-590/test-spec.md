# Issue \#590 Test Spec

Run all commands in the worktree root with Node 24.22.1. Unset the ambient `PG*` and `AZURE_*` variables first. No targeted test needs a database.

## New regression tests

```bash
cd packages/app
node --test ui/core/test/sent-prompt-stays-visible.test.mjs
node --test web/test/sent-prompt-store.test.mjs web/test/moa-session-outbox-link.test.mjs
```

`sent-prompt-stays-visible.test.mjs` runs the real UI controller with a fake transport. It extends the test in the issue. Each test fails on `origin/main`. Where a control case helps, it runs inside the test, before the failing case.

| Path | Test |
|---|---|
| A | The live event is delivered (control), missing with a closed socket (control), and missing with an open socket |
| A | Two waiting prompts, and another tab's prompt with equal text: only the prompt with the receipt's id leaves |
| A | The receipt is 450 events ahead: the window has no hole |
| A | The events before the receipt cannot be read: the prompt is shown, and the poll fills the hole |
| A | The stream skipped the prompt and the next read fails: the prompt is shown at its place |
| A | A re-check answered after `stop()` changes nothing |
| A | The poll reads nothing on a stream that delivers (control), and reads a silent one once per change |
| B | The receipt arrives while a page loads: prompt, page and later events are all there |
| B | An empty page; a window replaced during the read; a transport without paged reads |
| D | A later live event overtakes the read, after a reconnect and on a second open |
| D | The reconnect read fails, then a later live event arrives: the re-check and the poll repair it |
| D | The open stream skips the prompt without a reconnect |
| D | A live event overtakes a read of several pages: the whole sequence is loaded |
| D | The first prompt of a new session; also with 251 and 1,000 missed events, without a hole |
| D | A reconnect after 251 events of a new session: the older ones can be reached by scrolling up |
| D | An insertion keeps chat messages whose raw events left the window |
| D | An inserted final message replaces its preview |
| D | An inserted turn end removes the ended preview, also when no newer preview exists. It keeps a newer preview that came before its turn's events. |
| D | An inserted event keeps the live progress of a running native task |
| C | Reload: the prompt is queued again, is not sent again, and leaves with its receipt |
| C | The prompt was kept, then ran before the reload: only the transcript shows it |
| C | A lost answer: the prompt stays visible with its notice, is never sent again by itself, and leaves with its receipt |
| C | A lost answer: the user can cancel the prompt |
| C | A prompt that waited behind the lost send goes out once |
| C | Another user does not see the kept prompt, and its owner does |
| C | A cancelled, refused or removed session's prompt was kept and then is not; also on a page that is refused at once |

`moa-session-outbox-link.test.mjs` links a main controller and two panels whose reads fail. Each test fails with the old link:

| Test |
|---|
| The main chat or a panel shows a prompt first: it moves to all three transcripts. A cancelled prompt leaves all three. |
| A panel whose stream skipped the prompt shows it at its place |
| A panel's send that is answered after its receipt goes out once |

`sent-prompt-store.test.mjs` covers the storage module: user and session separation, order, expiry, damaged entries and blocked storage. The module does not exist on `origin/main`, so it fails there.

## Browser check of the wiring

One new spec reloads the portal while a prompt waits, in the main chat and in a panel. The panel case also holds the panel's reads while the main chat reads the receipt. The three existing specs cover the same strip and the older-history load.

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
| `repo-import.test.mjs` | The package importer, now loaded on demand |

`web/test/bundle-lazy-split.test.mjs` checks the startup size. Build the web app first.
