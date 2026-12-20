# Issue #567 Test Spec — Mobile Composer Caret and Visual Viewport

> **Status:** Proposed · **Base:** `microsoft/PilotSwarm` `origin/main` @ `ca8b5fd5a` · **Owner:** `@affandar`

## Summary

This test plan verifies visual-viewport reconciliation, `.portal-mobile-status` folding, pre-paint `ps-kb-takeover`, and composer caret resync. It also checks IME `compositionend` replay and desktop isolation across unit and Playwright tests. No existing test file is edited or deleted.

## New Regression Tests (Must Fail Before Fix)

| File | Coverage | Expected RED failure before fix |
|---|---|---|
| `packages/app/web/test/mobile-visual-viewport.test.mjs` | Unit tests for `reconcileVisualViewport` across all four mobile states, exact `[0, innerHeight - vvHeight]` clamping, pinch-zoom, `isEditableElement`, and `mayHoldKeyboardFocus` (including `IFRAME` and shadow DOM). Also checks CSS for `body.ps-kb-takeover .portal-mobile-status`. | Fails importing `visual-viewport.js` and fails missing `.portal-mobile-status` takeover selector. |
| `packages/app/ui/core/test/composer-caret-resync.test.mjs` | Unit tests for `resyncComposerCaret` across empty, collapsed, range, scrolled, composing, and unfocused inputs. Also verifies `attachComposerCompositionTracker` replays skipped resync on `compositionend` and resets on `focusout`. | Fails because `resyncComposerCaret` and composition tracker exports do not exist. |
| `packages/app/web/test/e2e/mobile-composer-viewport-caret.spec.mjs` | Playwright phone E2E (`393 x 852`) covering all four viewport states, `.portal-mobile-status` folding, pre-paint `ps-kb-takeover` timing, `focusout` scroll reset, caret resync, `compositionend` replay, and desktop resize isolation. | Fails on pan desync (`--ps-app-top` short by `176px`), `resizes-content` (`98px`), and drift (`796px`). Also fails on visible status, post-paint takeover, and zero resync calls. |

## Existing Regression Suites (Unmodified)

| File | What it guards |
|---|---|
| `packages/app/web/test/share-overlay-layering.test.mjs` | Mirrors `--ps-app-height` and `--ps-app-top` onto `document.documentElement.style` in `App()`. |
| `packages/app/web/test/css-selector-lists.test.mjs` | Ensures no CSS comment or rule interrupts a selector list. |
| `packages/app/web/test/bundle-lazy-split.test.mjs` | Ensures the eager portal JS bundle remains under the size cap. |
| `packages/app/ui/core/test/keyboard-takeover.test.mjs` | Guards `evaluateKeyboardTakeover` behavior and signature. |
| `packages/app/web/test/e2e/mobile-keyboard-viewport.spec.mjs` | Guards phone keyboard takeover, Safari pan tracking, and swipe-dismiss restore. |
| `packages/app/web/test/e2e/phone-manage-session-dialog.spec.mjs` | Guards `.portal-mobile-status` visibility outside takeover and `.ps-share-overlay` viewport tracking. |
| `packages/app/web/test/e2e/mobile-feedback.spec.mjs` | Guards mobile controls, tooltips, and MoA search under `visualViewport` shrink and pan. |
| `packages/app/web/test/e2e/composer-resize.spec.mjs` | Guards composer auto-grow and shrink after send across Chromium and WebKit. |

## Exact Test Commands

Run inside `/workspace/tasks/pilotswarm-issue-567` on `pse-devws10` after `source /workspace/env.sh` and unsetting `PG*` and `AZURE_*`:

```bash
# 1. Build monorepo (SDK + web + mcp)
npm run build

# 2. Targeted unit tests (new + existing)
node --test packages/app/web/test/mobile-visual-viewport.test.mjs \
  packages/app/web/test/share-overlay-layering.test.mjs \
  packages/app/web/test/css-selector-lists.test.mjs \
  packages/app/web/test/bundle-lazy-split.test.mjs
node --test packages/app/ui/core/test/composer-caret-resync.test.mjs \
  packages/app/ui/core/test/keyboard-takeover.test.mjs

# 3. Full app unit suites (web + ui)
npm run test:web --workspace=pilotswarm
npm run test:ui --workspace=pilotswarm

# 4. Targeted Playwright E2E suites (Chromium + WebKit)
npx --workspace=pilotswarm playwright test --config=web/playwright.config.mjs \
  web/test/e2e/mobile-composer-viewport-caret.spec.mjs \
  web/test/e2e/mobile-keyboard-viewport.spec.mjs \
  web/test/e2e/phone-manage-session-dialog.spec.mjs \
  web/test/e2e/mobile-feedback.spec.mjs \
  web/test/e2e/composer-resize.spec.mjs
PS_TEST_BROWSER=webkit npx --workspace=pilotswarm playwright test --config=web/playwright.config.mjs \
  web/test/e2e/mobile-composer-viewport-caret.spec.mjs \
  web/test/e2e/mobile-keyboard-viewport.spec.mjs
```
