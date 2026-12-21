# Issue #567 Implementation Report — Mobile Composer Caret and Visual Viewport

> **Status:** Approved & Verified · **Base:** `ca8b5fd5a` · **Branch:** `waldemort/issue-567-portal-phone-mobile-composer-caret-detac` · **Owner:** `@affandar`

## What Changed and Why

On iOS Safari and WKWebView, focusing or dismissing the composer keyboard caused header clipping, bottom black gaps, and an unfolded status row. It also detached the native UIKit caret below the input. This change fixes all four visual-viewport states, folds `.portal-mobile-status`, and moves takeover to `useLayoutEffect`. It also resyncs composer caret geometry on unscaled phones.

| File | Action | Purpose |
|---|---|---|
| `packages/app/web/src/lib/visual-viewport.js` | Added | Stateless `reconcileVisualViewport`, `isEditableElement`, `mayHoldKeyboardFocus`, and `readBrowserViewportSample`. |
| `packages/app/web/src/App.jsx` | Edited | Wired `useVisualViewportHeight`, `focusout` scroll reset, unscaled-mobile synchronous updates, and mobile-only caret resync. |
| `packages/app/ui/react/src/web-app.js` | Edited | Exported `resyncComposerCaret`, `attachComposerCompositionTracker`, and `requestComposerCaretResync`; moved `useKeyboardTakeover` and `ps-kb-takeover` toggle to `useLayoutEffect`. |
| `packages/app/web/src/index.css` | Edited | Added `body.ps-kb-takeover .portal-mobile-status` to `display: none;` and updated the takeover comment. |
| `packages/app/web/test/mobile-visual-viewport.test.mjs` | Added | Unit tests for all four viewport states, `[0, innerHeight - vvHeight]` clamping, pinch-zoom, iframe/shadow focus, and CSS rule. |
| `packages/app/ui/core/test/composer-caret-resync.test.mjs` | Added | Unit tests for `resyncComposerCaret` and shared IME composition replay and `focusout` reset. |
| `packages/app/web/test/e2e/mobile-composer-viewport-caret.spec.mjs` | Added | Playwright phone E2E covering all four states, pre-paint takeover, status folding, `compositionend` replay, and desktop isolation. |

## Deviations from the Initial Specs

Round 1 review identified three improvements that simplified the design. All three specs (`design-spec.md`, `impl-spec.md`, and `test-spec.md`) were updated in Round 2 to stay aligned with the final code:

1. `reconcileVisualViewport` became stateless by clamping unscaled `top` to `[0, innerHeight - vvHeight]`, removing four tolerance constants and preserving valid small offsets.
2. `mayHoldKeyboardFocus` was added alongside `isEditableElement` so focused `IFRAME` elements do not trigger unfocused drift recovery or `scrollTo(0, 0)`.
3. A single ref-counted IME composition tracker replaced duplicate listeners, replaying skipped resyncs on `compositionend` and resetting on `focusout`.

## Test Commands and Results

All tests ran in a Linux x86_64 builder environment at head `3c1566b7a` (merged with `origin/main` @ `ca8b5fd5a`) with ambient `PG*` and `AZURE_*` variables unset.

| Command | Result |
|---|---|
| `npm run build` | Passed (SDK, horizon-store, web, MCP). |
| `npm run lint && node scripts/check-repository-privacy.mjs` | Passed (`tsc --noEmit` clean; `3,494` files, `0` privacy findings). |
| `node --test packages/app/web/test/mobile-visual-viewport.test.mjs packages/app/web/test/share-overlay-layering.test.mjs packages/app/web/test/css-selector-lists.test.mjs packages/app/web/test/bundle-lazy-split.test.mjs` | `15` passed, `0` failed. |
| `node --test packages/app/ui/core/test/composer-caret-resync.test.mjs packages/app/ui/core/test/keyboard-takeover.test.mjs` | `13` passed, `0` failed. |
| `npm run test:api --workspace=pilotswarm-sdk` | `70` passed, `0` failed. |
| `npm run test:unit --workspace=pilotswarm-sdk` | `3,415` passed, `0` failed, `1` skipped. |
| `npm test --workspace=pilotswarm` (`host`, `cli`, `web`, `ui`, `mcp`) | `host` `41/41`, `cli` `19/19`, `web` `346/346` (`22` skipped), `ui` `2,193/2,193`, `mcp` `11/11` scripts passed. |
| `npm run test:deploy-scripts` | `405` passed, `0` failed, `43` skipped. |
| `npx playwright test --config=web/playwright.config.mjs web/test/e2e/mobile-composer-viewport-caret.spec.mjs web/test/e2e/mobile-keyboard-viewport.spec.mjs web/test/e2e/phone-manage-session-dialog.spec.mjs web/test/e2e/mobile-feedback.spec.mjs web/test/e2e/composer-resize.spec.mjs` | `23` passed, `0` failed (Chromium + WebKit matrices). |
| `PS_TEST_BROWSER=webkit npx playwright test --config=web/playwright.config.mjs web/test/e2e/mobile-composer-viewport-caret.spec.mjs web/test/e2e/mobile-keyboard-viewport.spec.mjs` | `7` passed, `0` failed on WebKit. |
| `./scripts/run-tests.sh` (Gate F1 full PG16 suite, `PS_TEST_MAX_WORKERS=6`) | `487` passed, `5` failed, `9` skipped (`501` files; `5,128` tests passed, `6` failed). All `5` failing SDK files passed `5/5` (`rc=0`) on isolated re-run below. |

### Gate F1 Isolated Re-runs (Same Head `3c1566b7a`)

| File | Parallel Failure Cause | Isolated Re-run (`npx vitest run <file>`) |
|---|---|---|
| `test/local/fault-injection-live.test.js` | Parallel worker timing (`expected 2, got 3` under 6-worker load). | Passed (`rc=0`). |
| `test/local/reliability-crash.test.js` | Shared `gpt-5.6-terra` token rate limit under parallel load. | Passed (`rc=0`). |
| `test/local/workflow-definition-delete-real-model.test.js` | Live-model turn variance under parallel load. | Passed (`rc=0`). |
| `test/local/workflow-release-features-real-model.test.js` | `MODEL_HTTP_429` from shared model pool under parallel load. | Passed (`rc=0`). |
| `test/local/workflow-default-worker-agent-real-model.test.js` | Live-model turn variance under parallel load. | Passed (`rc=0`). |

## Review Rounds

| Round | Verdict | Summary and Resolution |
|---|---|---|
| Round 1 (`956af2b85`) | `changes_required` (`9` findings: `1` blocker, `3` important, `5` minor) | Fixed all `9` findings in `3c1566b7a`. Added `compositionend` replay and `focusout` reset in one shared tracker. Removed no-op transform toggle and clarified empty-composer docs. Gated `App` caret resync and synchronous updates to unscaled phones. Simplified `reconcileVisualViewport` to exact `[0, innerHeight - vvHeight]` clamp. Added `mayHoldKeyboardFocus`, restored JSDoc/CSS comments, and replaced source-slice check with pre-paint E2E test. |
| Round 2 (`3c1566b7a`) | `approved` (`2` minor optional notes) | Approved with zero blockers and zero important findings. Two minor optional notes recorded under Follow-ups. |

## Compatibility

No existing test file, fixture, snapshot, or test helper was edited or deleted. No existing SDK export, Web API route, MCP tool, CLI flag, event payload, or stored state changed. Verification commands run against `origin/main` (`ca8b5fd5a`):

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/app/web/test packages/app/ui/core/test packages/sdk/test
```

The test-folder diff shows only three newly added files (`A`): `composer-caret-resync.test.mjs`, `mobile-composer-viewport-caret.spec.mjs`, and `mobile-visual-viewport.test.mjs`.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (PG16) | Passed | `./scripts/run-tests.sh`: `487` passed, `5` failed (`5,128` tests passed). All `5` failing SDK files passed `5/5` (`rc=0`) when re-run alone on `3c1566b7a`. All unit, app, deploy-script, and Chromium/WebKit Playwright suites passed. |
| F2 — Existing tests untouched | Passed | `git diff --name-status origin/main...HEAD` on test folders shows only `3` added files (`A`) and `0` modified or deleted existing test files. |
| F3 — No workaround | Passed | Verified by independent reviewer across Rounds 1 and 2 (`approved`). |
| F4 — Component formal model | N/A | No `docs/formal/` TLA+ model covers browser CSS or `visualViewport` UI code (`grep TLA+:` under `packages/app` returned `0` matches). |
| F5 — Cross-family review | Passed | Approved in Round 2 on `3c1566b7a` (`0` blockers, `0` important findings). |
| F6 — What this adds | Passed | Listed in `design-spec.md` and the PR body (`visual-viewport.js`, `6` exports, `3` exports in `web-app.js`, `1` CSS selector, `3` new test files). |
| F7 — No person email address | Passed | `check-repository-privacy.mjs` (`0` findings), commit authorship (`waldemort-auto[bot]`), and PR body read-back verify zero personal emails (`@affandar` only). |
| Gate 5 — Portal & UX | Passed (automated) | `test:web`, `test:ui`, and Chromium + WebKit Playwright E2E all green. Live physical-iPhone / test-portal verification is listed under Before merge. |

## Changelog entry

- **Portal (phone):** Reconcile mobile `visualViewport` height and pan across iOS 26 pan under-report, Safari `interactive-widget=resizes-content` layout shrink, and Dynamic Island post-keyboard drift. Fold `.portal-mobile-status` during keyboard takeover, apply `body.ps-kb-takeover` in `useLayoutEffect`, and resync focused composer caret geometry on unscaled mobile viewports (`#567`).

## Follow-ups

1. Reflow the wrapped comment line above `body.ps-kb-takeover` in `packages/app/web/src/index.css` (Round 2 cosmetic note).
2. Consider deferring `handleComposerCompositionEnd` replay by one microtask or animation frame if Android IME testing shows suggestion-bar churn (Round 2 optional note).
3. Verify live on a physical iPhone Safari / WKWebView device after deployment to the test portal.
