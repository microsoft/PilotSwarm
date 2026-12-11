# Issue 194 Implementation Report: Ignore Pre-Redraw Canvas Data Ticks

**Status:** Implemented and Approved  
**Repository:** `microsoft/PilotSwarm`  
**Branch:** `waldemort/issue-194-after-a-canvas-redraw-the-session-canvas`  
**Base Commit (`origin/main`):** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`  
**Issue:** `#194` — After a canvas redraw, the session canvas replays the previous drawing's data while a share link starts empty.

This report summarizes the delivered fix for Issue 194, test results, both adversarial review rounds, compatibility verification, proposed changelog text, and follow-up items.

---

## What Changed and Why

When an agent redraws a canvas slot, `upsertCanvasLiveDoc` resets `canvas_live.payload` to `'{}'::jsonb` so share links open the new document empty. Before this fix, `ensureCanvasSnapshot` replayed the latest `session.canvas_data` event per slot without checking whether it came before the slot's latest `session.canvas_updated` event.

| File | Summary of Change |
|---|---|
| `packages/app/ui/core/src/canvas-actions.js` | Export shared `positiveEventSeq` helper without altering barrel exports in `index.js`. |
| `packages/app/ui/core/src/controller.js` | Pass `eventSeq` from `applyCanvasUpdate`, `applyCanvasDataEvent`, and `ensureCanvasSnapshot`. Filter cold-load ticks where `tickSeq <= drawSeq`. Clear untouched pre-redraw payloads on re-selection when no post-draw tick exists. |
| `packages/app/ui/core/src/reducer.js` | Track optional internal `drawEventSeq` and `dataEventSeq` per slot. Reject durable ticks where `eventSeq <= drawEventSeq`. Clear stale payloads on draw advances in `canvas/updated` and `canvas/snapshot` while preserving racing plane ticks. |
| `packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs` | Add 10 targeted regression and race-guard tests. Cover cold loads, multi-slot isolation, durable and plane-only re-selection, seed-first redraws, direct reducer transitions, and live-plane races. |
| `docs/botdocs/issue-194/design-spec.md` | Document root cause, architecture, state rules, worked examples, rejected alternatives, and risks. |
| `docs/botdocs/issue-194/impl-spec.md` | Document exact files, functions, ordered steps, and file ownership. |
| `docs/botdocs/issue-194/test-spec.md` | Document targeted regression tests, RED/GREEN expectations, and verification commands. |

---

## Deviations from the Specs

Three adjustments were made during Round 1 review and reflected back into `design-spec.md`, `impl-spec.md`, and `test-spec.md`:

1. Shared `positiveEventSeq` was exported once from `canvas-actions.js` instead of being defined separately in `controller.js` and `reducer.js`.
2. `canvas/updated` now handles `existingRev === rev` when `eventSeq > drawEventSeq`. A background `canvas/seed` no longer blocks stale-data clearing on fallback live redraws.
3. The plane-only re-selection test starts with empty phase-1 durable rows (`dataEventSeq === 0`) and a `responseContract` on revision 2. Two tests were added for seed-first redraws and direct `canvas/snapshot` calls.

---

## Test Commands and Results

All commands ran on `pse-devws2-builder-0` inside `/workspace/tasks/pilotswarm-issue-194` with Node `v24.22.1` and ambient `PG*` and `AZURE_*` variables unset.

| Phase | Command | Result | Counts / Detail |
|---|---|---|---|
| TDD RED (Round 1) | `node --test packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs` (at `f7e250c36`) | Failed as expected | 6 failed, 2 passed (2 race guards passed; 6 functional tests failed) |
| TDD RED (Round 2) | `node --test packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs` (scratch copy at `origin/main`) | Failed as expected | 8 failed, 2 passed (Cases 1–8 failed; race guards 9–10 passed) |
| Mutation Check (Round 2) | 6 targeted mutations in `/tmp` scratch copy (cold-load filter, clear pass, `hasMetadata`, equal-rev path, 2 snapshot clauses) | Passed | 6/6 mutations killed (each caused 1 test failure) |
| Targeted Suite (Final, post-merge) | `node --test packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs packages/app/ui/core/test/canvas-state.test.mjs packages/app/ui/core/test/canvas-actions.test.mjs packages/app/ui/core/test/canvas-plane-takeover.test.mjs packages/app/ui/core/test/canvas-slots.test.mjs packages/app/ui/core/test/workflow-session-ui.test.mjs packages/app/ui/core/test/moa-adversarial.test.mjs` | Passed | 91 passed, 0 failed (10 new + 81 existing) |
| Workspace Build | `npm run build --workspace=pilotswarm` | Passed | Vite web build and MCP TypeScript build exited 0 |
| Repository Privacy | `node scripts/check-repository-privacy.mjs` | Passed | 3,222 indexed files, 0 findings |
| Spec Style Linter | `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-194/*.md` | Passed | 0 findings across all four documents |

---

## Review Rounds

| Round | Verdict | Findings & Resolution |
|---|---|---|
| Round 1 (`296ab8283`) | `changes_required` | **1 Blocker (Fixed):** Plane re-selection test had phase-1 durable rows (`dataEventSeq=11`) and no `responseContract`. Updated it to start from plane-only state (`dataEventSeq=0`) and assert `responseContract` preservation.<br>**1 Important (Fixed):** `canvas/updated` returned early when `canvas/seed` raised `latestRev` first. Updated reducer to handle `existingRev === rev && eventSeq > drawEventSeq` and added a regression test.<br>**3 Minors (Fixed):** Pinned cold-load filter and both `canvas/snapshot` clauses (6/6 mutations killed); corrected RED expectations in `test-spec.md`; deduplicated `positiveEventSeq` into `canvas-actions.js`. |
| Round 2 (`570184c9f`) | `approved` | All 5 Round-1 findings verified fixed; 91/91 targeted tests green; 9/12 reviewer mutations killed; compatibility confirmed clean. Three minor non-blocking notes recorded under Follow-ups below. |

---

## Compatibility

No existing test, fixture, snapshot, or test helper was edited or deleted. No existing external surface changed. SDK exports, `pilotswarm/ui-core` barrel exports, Web API routes, MCP tools, agent tools, CLI flags, environment variables, event schemas, CMS tables, and orchestration versions remain untouched. All new reducer fields (`drawEventSeq`, `dataEventSeq`) and action fields (`eventSeq`, `clearData`) are optional and internal to in-memory UI state.

Verification commands run against `origin/main` (`f7e250c36d8252d0d0226fe64a4ce9fbd7374378`):

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/app/ui/core/test packages/app/web/test packages/sdk/test packages/sdk/api/test
git diff origin/main...HEAD -- packages/app/ui/core/test packages/app/web/test packages/sdk/test packages/sdk/api/test
```

Observed results:

- Under all test directories, the only entry is `A packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs` (purely additive; zero modified or deleted existing test files).
- `CHANGELOG.md` was not edited.
- All commits use bot authorship (`waldemort-auto[bot] <312756770+waldemort-auto[bot]@users.noreply.github.com>`).

---

## Changelog entry

- **Fixed stale canvas tick replay after redraws (`#194`).** Session canvas cold loads, re-selections, and fallback redraws now ignore `session.canvas_data` ticks recorded before the latest `session.canvas_updated` draw. This matches the empty-state reset used by `canvas_live` and share links.

---

## Follow-ups

The Round 2 review noted three minor non-blocking cleanup candidates for a future PR:

1. Move `positiveEventSeq` from `canvas-actions.js` into a small shared `ui/core` utility module so `canvas-actions.js` covers iframe action validation only.
2. Add unit tests for or trim three defensive branches from Round 2: duplicate-plane `dataEventSeq` tracking, `canvas/planeDocument` `dataEventSeq` reset, and the transient guard in `applyCanvasDataEvent`.
3. Consider applying `note`, `sizeBytes`, and `responseContract` on the seed-first equal-revision `canvas/updated` path (`existingRev === rev && eventSeq > drawEventSeq`), which currently preserves pre-existing metadata behavior.

---

## Source References

| Item | Location | Commit |
|---|---|---|
| Shared `positiveEventSeq` helper | `packages/app/ui/core/src/canvas-actions.js:29-32` | `570184c9f` |
| Cold-load filter and re-selection clear pass | `packages/app/ui/core/src/controller.js:8135-8242` | `570184c9f` |
| Draw-boundary reducer transitions | `packages/app/ui/core/src/reducer.js:5302-5505` | `570184c9f` |
| Regression and race-guard test suite | `packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs:1-368` | `570184c9f` |
