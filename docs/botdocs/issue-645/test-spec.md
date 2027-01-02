# Issue 645: Test Specification

- **Base commit:** `b3f31aa7f` (`origin/main`)
- **Rule:** No line of an existing test changes.

## Overview

Unit tests use a clock that the test controls, so they check the exact time of each try.
Browser tests use the stub server of the portal and the offline switch of the browser.
No live model is called.

## Unit Tests

File: `packages/app/ui/core/test/outbox-retry-wait.test.mjs`. All 34 tests fail on `main`.

| Behaviour | Tests | On `main` without the change |
|---|---|---|
| Tries at 0, 1, 3, 7, 15 and 31 seconds, then every 30 seconds, always with the same message ids. Checked for no network, 503, 408, 429 and two kinds of 409. | 7 | The portal tries again 10 ms after each failure: 6,001 tries in 60 seconds. |
| The list poll and the session sync do not change the wait, also during a slow try. | 2 | There is no wait. |
| The prompt goes out at once when the browser is online or the tab is visible. The wait starts at 1 second again. | 3 | There is no listener for `online`. A visible tab only reads the list. |
| Another prompt sends the waiting one at once, in order, with its old ids. | 1 | There is no wait. |
| A success, a receipt or a cancel resets the wait. The prompt behind goes out at once. | 5 | There is no wait. |
| Two sessions do not share the wait. | 1 | Both sessions try without a pause. |
| A stop and a deleted session leave no timer. A stop also removes the listener. | 3 | The tries go on after a stop. |
| Two panes and the main chat share one wait. A closed or hidden pane loses no try and starts no second timer. | 3 | There is no shared wait. |
| A refusal for good is tried once. Text and reason stay, the next prompt goes out, and Dismiss works. | 7 | The portal tries without end, and the prompt blocks newer ones. |
| A refused prompt is not sent again after a reload. | 1 | The prompt is never marked as refused. |
| A steer that goes out as a message reports the reason of the refusal. | 1 | The prompt is never marked as refused. |

## Browser Tests

File: `packages/app/web/test/e2e/outbox-retry-wait.spec.mjs`. In Chromium, 5 of the 11 tests fail on `main`.
The recorded result gives the count, not the names of these 5 tests.

| Behaviour | Tests | On `main` without the change |
|---|---|---|
| Offline for 8.5 seconds, a prompt is tried 3 or 4 times. Online again, it arrives once. Main chat and pane. | 2 | The portal tries again 10 ms after each failure. |
| A refused prompt is tried once and shows the reason. The next prompt goes out. A reload does not send it again. | 1 | The portal tries the refused prompt without end. |
| An image ends its upload in a hidden pane that could not load. The prompt is tried again, also after a second Enter. | 2 | `main` does not have this fault. An earlier state of this change had it. |
| A pane is left, loaded again or closed while a prompt waits. The prompt is tried again with the same ids. | 6 | `main` hands the prompt from pane to pane. It tries a refused prompt without end. |

## Commands

Use Node 24.22.1, without `PG*` and `AZURE_*` variables.

```bash
# From the repository root
npm run build:web --workspace=pilotswarm
npm run lint
npm run check:privacy

# From packages/app
npm run test:host
npm run test:cli
npm run test:web
npm run test:ui
npm run test:mcp
node --test ui/core/test/outbox-retry-wait.test.mjs

# Browser tests, from packages/app. Repeat with --browser=webkit
npx playwright test --config=web/playwright.config.mjs --browser=chromium \
  web/test/e2e/{outbox-retry-wait,outbox-receipts,sent-prompt-reload}.spec.mjs \
  web/test/e2e/{phone-auto-redirect,moa-dashboards,moa-pane-drag}.spec.mjs \
  web/test/e2e/{moa-picker-phone,moa-retro-themes,moa-session-lifecycle}.spec.mjs \
  web/test/e2e/{moa,mobile-moa-adversarial,turn-control}.spec.mjs
```

## Results

All runs are on `00587bf46`, except the separate count in the last row.
That count ran on an earlier state of this branch. The new unit tests check the same 6 tries on `00587bf46`.

| Check | This change | `main` |
|---|---|---|
| Web build, lint, privacy check | pass | pass |
| Start files, limit 1,850,000 bytes | 1,829,564 | 1,828,288 |
| `test:host` | 41 of 41 | 41 of 41 |
| `test:cli` | 23 of 23 | 23 of 23 |
| `test:web` | 412 pass, 22 skipped, 0 fail | the same |
| `test:ui` | 2,388 of 2,388 | 2,354 of 2,354 |
| `test:mcp` | pass | pass |
| Browser files above, Chromium | 197 of 197 | not run as a whole |
| Browser files above, WebKit | 195 of 197 | not run as a whole |
| New unit tests | 34 of 34 | 0 of 34 |
| New browser tests, Chromium | 11 of 11 | 6 of 11 |
| Tries in 60 seconds, separate count | 6 | 6,001 |

### WebKit failures that `main` has too

These tests were repeated on `main` and on an earlier state of this branch.

| Test | Failed on `main` | Failed on the branch |
|---|---|---|
| `moa-session-lifecycle`, "preserves bindings and readable history after reload" (two cases) | 37 of 40 | 31 of 40 |
| `turn-control`, "phone with a touch keyboard" | 20 of 20 | 20 of 20 |

## Not Tested

- A real phone and a real loss of network.
- The terminal by hand. Its unit tests pass.
- A live server.
- The second fault path of review round 2, a slow answer to a question. That path is removed.
- A formal model. None covers the waiting prompts of the portal.
