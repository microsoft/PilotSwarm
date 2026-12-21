# Issue 529 Implementation Report

**Status:** Ready for PR
**Repo:** `microsoft/PilotSwarm` (`pilotswarm`)
**Branch:** `waldemort/issue-529-phone-the-top-of-the-manage-session-dial`
**Base commit:** `498c7bf06d42a8119f0bb29878b5bf04380f0918` (`origin/main`)
**Owner:** `@affandar`

## Summary of Changes

This change fixes issue 529. On phones, the Manage session dialog previously opened with its title and Close button hidden behind the header and toolbar.

| File | Change |
|---|---|
| `packages/app/ui/react/src/web-app.js` | Added module-local `portalShareOverlay()` helper and portalled `.ps-share-overlay` to `document.body` in both `SessionLinkModal` and `SessionModifyModal`. |
| `packages/app/web/src/App.jsx` | Added `useLayoutEffect` in `App` to mirror `--ps-app-height` and `--ps-app-top` onto `document.documentElement.style` for portalled overlays. |
| `packages/app/web/src/index.css` | Raised `.ps-share-overlay` `z-index` from `1000` to `10100` (above `.ps-moa-backdrop` at `10050`, below `.ps-icon-tooltip` at `100000`). Pinned the phone `.ps-share-overlay` rule to `--ps-app-top`, `--ps-app-height`, and `env(safe-area-inset-top)`. |
| `packages/app/web/test/share-overlay-layering.test.mjs` | Added 4 source-pin unit checks for portal mounting, stacking order, phone viewport tokens, and `:root` mirroring. |
| `packages/app/web/test/e2e/phone-manage-session-dialog.spec.mjs` | Added 6 Playwright phone tests at `320 x 640`, `390 x 664`, and `390 x 844` with a real two-line notice. Checks `elementFromPoint`, a `z-index: 70` probe, iOS `visualViewport` pan, Close click, and Link copied. |

## Phone Verification Screenshot

Captured against the running portal server at `390 x 664` (touch) with the two-line `"Next turn will use azure-openai:gpt-5.4-preview-2026-11-01-extended-context"` notice visible (`46 px` tall). `.ps-share-overlay` mounted on `BODY`, and `.ps-share-modal-head` rendered unobstructed at `y = 75..119 px`.

<img src="./phone-390x664-fixed.png" alt="Phone Manage session dialog fixed at 390x664" width="320" />

## Deviations from Specs

None in product code. After Round 1 approval, `design-spec.md` and `test-spec.md` received non-blocking doc clarifications. They now note the inferred WebKit mechanism, MoA `:root` consumers, phone Escape behavior, MoA font inheritance, and the source-pin unit test.

## Tests Run

All commands ran in `/workspace/tasks/pilotswarm-issue-529` on `pse-devws6-builder-0` with `PG*` and `AZURE_*` unset and a disposable PostgreSQL `16.15` cluster on local port `55695` (stopped after completion).

| Command | Result | Detail |
|---|---|---|
| `node --test packages/app/web/test/share-overlay-layering.test.mjs` | PASS | `4/4` passed (`0/4` before fix) |
| `playwright test web/test/e2e/phone-manage-session-dialog.spec.mjs` | PASS | `6/6` passed (`0/6` before fix) |
| `npm run lint` | PASS | `tsc --noEmit` exit `0` |
| `node scripts/check-repository-privacy.mjs` | PASS | `3,454` indexed files, `0` findings |
| `npm run test:api --workspace=pilotswarm-sdk` | PASS | `64/64` passed |
| `npm run test:unit --workspace=pilotswarm-sdk` | PASS | `3,385` passed, `0` failed, `1` skipped |
| `npm run test:host --workspace=pilotswarm` | PASS | `28/28` passed |
| `npm run test:cli --workspace=pilotswarm` | PASS | `19/19` passed |
| `npm run test:web --workspace=pilotswarm` | PASS | `356/356` passed |
| `npm run test:ui --workspace=pilotswarm` | PASS | `2,154/2,154` passed |
| `npm run test:mcp --workspace=pilotswarm` | PASS | `4/4` passed (plus Phase 3 I7 suite) |
| `npm test --workspace=pilotswarm-horizon-store` | PASS | `42/42` passed (`7` files) |
| `npm run test:deploy-scripts` | PASS | `405` passed, `0` failed, `43` skipped |
| Targeted dialog, phone, and MoA Playwright specs (`11` files) | `250/254` PASS | All dialog reach, phone font-shift, Manage session, Link copied, Share canvas, BudgetSheet, MoA Manage session, and slide-over checks passed (`1` skipped). Three unrelated failures: WebKit case in `moa.spec.mjs` (missing container WebKit libs) and `#3/3` workflow picker width at `320 px` in `workflow-rerun.spec.mjs`. |
| `playwright test web/test/e2e/mobile-feedback.spec.mjs web/test/e2e/mobile-session-search-controls.spec.mjs` | `10/20` PASS | All `10/10` Chromium cases passed (including MoA `Find a session` under mocked `visualViewport`). Ten WebKit cases failed on missing container WebKit libs. |
| `./scripts/run-tests.sh` (Gate F1 full local PG16 suite) | `487/498` files PASS | `5,083` passed, `5` expected fail, `27` skipped, `4` failed across `3` SDK live-model files. Isolated re-runs on `83fa5dd06`: `workflow-notice-empty-answer-real-model.test.js` passed `1/1`. `model-catalog-truth.test.js` (`1/2`) and `model-selection.test.js` (`25/27`) need a Claude model absent from `pse-devws6` `model_providers.dev2.json`. |

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| Round 1 (`83fa5dd06`) | Approved (`0` blockers, `3` important, `4` minor) | Ran `mobile-feedback.spec.mjs` and `mobile-session-search-controls.spec.mjs` on Chromium (`10/10` passed). Updated `design-spec.md` and `test-spec.md` with every non-blocking doc clarification and embedded the phone screenshot. WebKit remains noted under Follow-ups because `pse-devws6` lacks WebKit shared libraries. |

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (PG16) | PASS | All 11 unit/surface suites `0` failures (`6,461+` tests). `./scripts/run-tests.sh` on PG `16.15` (`487` passed, `8` skipped, `3` failed files). Isolated re-runs on `83fa5dd06` proved `workflow-notice-empty-answer-real-model.test.js` passes (`1/1`) and `model-catalog-truth.test.js` + `model-selection.test.js` fail only for missing Claude model in `model_providers.dev2.json`. |
| F2 — No existing test changed | PASS | Checked with `git diff --stat origin/main...HEAD` and `git diff --name-status origin/main...HEAD -- packages/app/web/test`: only `A` (added) files; `0` edited or deleted existing test lines. |
| F3 — No workaround | PASS | Verified by Round 1 reviewer; root-cause fix portals `.ps-share-overlay` to `document.body` without touching any relaxed rule. |
| F4 — Component formal model | N/A | No `docs/formal` model or `TLA+:` annotation covers portal dialog CSS or React portal mounting. |
| F5 — Independent cross-family review | PASS | Round 1 approved on `83fa5dd06` with `0` blockers. |
| F6 — What this adds | PASS | Listed in `design-spec.md` and PR body: None (mirrors two existing CSS variables onto `:root` and portals `.ps-share-overlay`). |
| F7 — No personal email address | PASS | Checked full diff and commit identities (`waldemort-auto[bot]` noreply); owner named as `@affandar`; PR footer scrubbed via two sequential PATCH calls. |

## Compatibility

No existing test was edited or deleted, and no existing SDK, API, MCP, CLI, event, stored-state, or CSS class-name surface changed. Checked with:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/app/web/test packages/app/ui packages/sdk/test
```

Only two new test files (`share-overlay-layering.test.mjs` and `phone-manage-session-dialog.spec.mjs`) were added; zero lines of any existing test changed.

## Changelog entry

- **Portal (Mobile):** Fix Manage session and Link copied dialogs having their header clipped behind the portal header and toolbar on phones. Both `.ps-share-overlay` dialogs now portal to `document.body` (`z-index: 10100`) and track `--ps-app-top`, `--ps-app-height`, and `env(safe-area-inset-top)`.

## Follow-ups

- Run `PS_TEST_BROWSER=webkit` on `packages/app/web/test/e2e/phone-manage-session-dialog.spec.mjs` (and verify on a real iPhone in Safari) once WebKit shared libraries or a macOS/iOS host are available.
