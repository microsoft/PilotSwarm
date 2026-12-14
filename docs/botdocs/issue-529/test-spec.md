# Issue 529 Test Spec

**Status:** Proposed
**Repo:** `microsoft/PilotSwarm` (`pilotswarm`)
**Base commit:** `498c7bf06d42a8119f0bb29878b5bf04380f0918` (`origin/main`)

## Summary

Two new test files fail before the fix and pass after it: a fast Node unit test and a real-browser Playwright phone spec. Existing dialog, mobile, MoA, and portal unit suites run unchanged to confirm zero regressions.

## New Regression Tests (Must Fail Before Fix)

| Test file | What it proves | Expected failure before fix |
|---|---|---|
| `packages/app/web/test/share-overlay-layering.test.mjs` | Both `SessionModifyModal` and `SessionLinkModal` portal to `document.body`; `.ps-share-overlay` `z-index` sits between `.ps-moa-backdrop` (`10050`) and `.ps-icon-tooltip` (`100000`); phone rule tracks `--ps-app-top`, `--ps-app-height`, and `safe-area-inset-top`. | Fails on inline return without `createPortal`, `z-index: 1000 <= 10050`, and missing `--ps-app-top` / `--ps-app-height` rules. |
| `packages/app/web/test/e2e/phone-manage-session-dialog.spec.mjs` | Tests `320 x 640`, `390 x 664`, and `390 x 844` touch phones with the two-line notice showing. Proves Manage session and Link copied mount on `document.body` outside clipping ancestors. Proves title and Close stay inside the viewport and top at `elementFromPoint`, even under a `z-index: 70` overlay or panned `visualViewport`, and Close dismisses the dialog. | Fails because `.ps-share-overlay` mounts inside `.ps-mobile-session-slideover` (`z-index: 31`) under `overflow: hidden`, loses `elementFromPoint` to a `z-index: 70` sibling layer, and leaves its head above `visualViewport.offsetTop = 220`. |

## Exact Commands

Run all commands inside `/workspace/tasks/pilotswarm-issue-529` after `source /workspace/env.sh` with `PLAYWRIGHT_BROWSERS_PATH=/workspace/toolchains/ms-playwright`:

```bash
# 1. New unit regression test (RED before fix, GREEN after fix)
node --test packages/app/web/test/share-overlay-layering.test.mjs

# 2. New real-browser phone regression spec (RED before fix, GREEN after fix)
npm exec --workspace=pilotswarm -- playwright test --config=web/playwright.config.mjs web/test/e2e/phone-manage-session-dialog.spec.mjs

# 3. Existing app unit tests (UI, Web, MCP) and privacy/lint checks
npm test --workspace=pilotswarm
npm run lint
node scripts/check-repository-privacy.mjs

# 4. Existing targeted dialog and phone browser specs (unchanged)
npm exec --workspace=pilotswarm -- playwright test --config=web/playwright.config.mjs \
  web/test/e2e/workflow-rerun.spec.mjs \
  web/test/e2e/canvas-landscape.spec.mjs \
  web/test/e2e/providers-budget.spec.mjs \
  web/test/e2e/moa.spec.mjs \
  web/test/e2e/mobile-session-slideover.spec.mjs \
  web/test/e2e/mobile-keyboard-viewport.spec.mjs \
  web/test/e2e/session-rename-titles.spec.mjs \
  web/test/e2e/system-session-sharing.spec.mjs \
  web/test/e2e/header-font-cues.spec.mjs \
  web/test/e2e/workspace-portal-gaps.spec.mjs \
  --workers=3
```

## Live Portal Screenshot Check

Capture a phone-sized screenshot (`390 x 664` touch, two-line notice showing) of the fixed Manage session dialog against the running portal. Include it in `implementation-report.md`.
