# Implementation Report: Raise `update_canvas` Merged State Size Cap to 64 KB

- **Status:** Approved and ready to publish
- **Issue:** [microsoft/PilotSwarm#390](https://github.com/microsoft/PilotSwarm/issues/390) (`Part of #390`)
- **Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
- **Branch:** `waldemort/issue-390-raise-update-canvas-merged-state-size-ca`
- **Base commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

This change raises the `update_canvas` merged live-state cap from `32 KB` (`32,768` bytes) to `64 KB` (`65,536` bytes) via one named constant.
All targeted build, privacy, SDK unit, prompt/skill budget, Vitest handler, live PostgreSQL data-plane, and app canvas tests passed after independent Round 2 review approval.

## What changed and why

Monitoring dashboards frequently exceed `32 KB` of merged JSON state, triggering size refusals in `update_canvas`.
Issue `#390` requested `256 KB`, but triage and owner approval chose `64 KB` (`65,536` bytes).
Every `update_canvas` tick still dual-writes the full merged payload into a durable `session.canvas_data` event.
Cold page loads read up to `60` (`6 * CANVAS_SLOT_MAX`) of those events (~`2 MB` at `32 KB`, ~`4 MB` at `64 KB`, ~`15 MB` at `256 KB`).

| Area | Files changed | Change summary |
|---|---|---|
| Single constant and export | `packages/sdk/src/canvas-support.ts`, `packages/sdk/src/index.ts` | Exported `CANVAS_LIVE_STATE_MAX_BYTES = 65_536` and re-exported it from the SDK root. |
| Handler and tool schemas | `packages/sdk/src/managed-session.ts` | Replaced `32_768` / `32768` in the early handler check and interpolated `CANVAS_LIVE_STATE_MAX_KB` into `update_canvas` and `read_canvas` descriptions. |
| Bridge and catalog default | `packages/sdk/src/canvas-operations.ts`, `packages/sdk/src/cms.ts` | Passed `CANVAS_LIVE_STATE_MAX_BYTES` into `upsertCanvasLiveTick`, interpolated it into the refusal message, updated the `readCanvas` comment, and set `maxBytes = CANVAS_LIVE_STATE_MAX_BYTES` in `cms.ts`. |
| Skill and documentation | `packages/sdk/plugins/system/skills/html-visuals/SKILL.md`, `docs/architecture/canvas.md`, `docs/proposals/canvas-data-plane.md`, `docs/proposals/canvas-apps.md`, `docs/proposals/interactive-canvas-apps.md`, `docs/proposals/canvas-app-pr-workbench.md` | Updated merged tick cap text from `32 KB` to `64 KB` while keeping prompt/skill byte length unchanged. |
| Tests | `packages/sdk/test/unit/canvas-tools.test.mjs`, `packages/sdk/test/unit/canvas-operations.test.mjs`, `packages/sdk/test/local/inline-control-tools.test.js`, `packages/sdk/test/local/canvas-plane.test.js` | Updated relaxed 32 KB boundary pins to derive from `CANVAS_LIVE_STATE_MAX_BYTES` and added four regression tests covering `40 KB`, exact `64 KB`, and `64 KB + 1` byte. |
| Specs | `docs/botdocs/issue-390/design-spec.md`, `impl-spec.md`, `test-spec.md`, `implementation-report.md` | Recorded design, implementation plan, test plan, and final report. |

## Deviations from the specs

- Added `set -a && source .env && set +a` to `test-spec.md` environment setup so Vitest loads `DATABASE_URL` for the disposable PG16 cluster.
- In `managed-session.ts`, computed `CANVAS_LIVE_STATE_MAX_KB` with `Math.round(CANVAS_LIVE_STATE_MAX_BYTES / 1024)` and updated `impl-spec.md` in Round 1 fixes to match.
- No other deviations from `design-spec.md`, `impl-spec.md`, or `test-spec.md`.

## Verification and test results

All four new regression tests were run before the fix (TDD RED) and failed at the old `32,768`-byte cap as expected.
After the fix, after Round 1 fixes, and after merging latest `origin/main` (`03c00d0d3`), every targeted suite passed.

| Command | Result | Counts / detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` clean (`0` errors) |
| `node scripts/check-repository-privacy.mjs` | Passed | `3,297` indexed files, `0` findings |
| `node --test packages/sdk/test/unit/canvas-tools.test.mjs packages/sdk/test/unit/canvas-operations.test.mjs packages/sdk/test/unit/canvas-slot-text.test.mjs packages/sdk/test/unit/skills-index.test.mjs packages/sdk/test/unit/canvas-tick-gate.test.mjs packages/sdk/test/unit/canvas-live-mirror.test.mjs` | Passed | `95` passed, `0` failed (includes always-on canvas prompt/tool budget check) |
| `set -a && source .env && set +a && npm exec --workspace=pilotswarm-sdk -- vitest run test/local/inline-control-tools.test.js test/local/canvas-plane.test.js` | Passed | `195` passed, `0` failed (`179` inline-control-tools + `16` live PG16 `canvas-plane`) |
| `node --test packages/app/ui/core/test/canvas-plane-takeover.test.mjs packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs packages/app/web/test/canvas-plane-relay.test.mjs` | Passed | `30` passed, `0` failed |

## Review rounds

| Round | Verdict | Findings and disposition |
|---|---|---|
| Round 1 (`d556dbbc1`) | `changes_required` | 1 blocker, 3 minors — all fixed in commit `362893fe4`.<br>1. **Blocker (`design-spec.md`):** Added edited `canvas-tools.test.mjs` line 301 comment to the `existing-test-edit` table.<br>2. **Minor (`impl-spec.md`):** Updated `CANVAS_LIVE_STATE_MAX_KB` formula to `Math.round(...)`.<br>3. **Minor (`inline-control-tools.test.js`):** Added comment clarifying early compact-JSON check vs. PostgreSQL `jsonb::text` check.<br>4. **Minor (`canvas-app-pr-workbench.md`):** Added historical note `(32 KB at the time; 64 KB since #390)`. |
| Round 2 (`362893fe4`) | `approved` | 0 blockers, 1 style-only minor note on `canvas-app-pr-workbench.md` line 194 repeating `64 KB` (kept unchanged after approval). |

## Compatibility

This change adds one export (`CANVAS_LIVE_STATE_MAX_BYTES`) with no SQL migration, no orchestration version change, and no `CHANGELOG.md` edit.
The `canvas_kv` quotas and the `7,900`-byte `pg_notify` inline patch cap remain unchanged.
Two batch rules were explicitly relaxed by the owner for this issue.

### Rules relaxed for this change

| Relaxed rule | Why required | Exact changes touched | Approval |
|---|---|---|---|
| `documented-limit` | Issue `#390` explicitly requests raising the documented `update_canvas` merged live-state cap. | Cap raised from `32 KB` (`32,768` bytes) to `64 KB` (`65,536` bytes) in `CANVAS_LIVE_STATE_MAX_BYTES`, `managed-session.ts`, `canvas-operations.ts`, `cms.ts`, `html-visuals/SKILL.md`, and canvas docs (`docs/architecture/canvas.md`, `docs/proposals/canvas-data-plane.md`, `docs/proposals/canvas-apps.md`, `docs/proposals/interactive-canvas-apps.md`, `docs/proposals/canvas-app-pr-workbench.md`). | Approved by Affan Dar on `2026-12-11` (PST) in the Blackfinger session that started this run. |
| `existing-test-edit` | Three existing test files pin the old `32 KB` (`32_768` / `40_000`) boundary and fail once the cap is `64 KB`. | 1. `packages/sdk/test/unit/canvas-tools.test.mjs`: line 301 comment `// 32 KB cap enforced at the handler.` -> `// Live-state cap enforced at the handler via the shared constant.`; line 302 `/sizeBytes > 32_768/` -> `/sizeBytes > CANVAS_LIVE_STATE_MAX_BYTES/`; line 452 `/would exceed 32768 bytes/` -> `/would exceed \$\{CANVAS_LIVE_STATE_MAX_BYTES\} bytes/`.<br>2. `packages/sdk/test/local/inline-control-tools.test.js`: line 273 `32_758` / `"32769"` -> `CANVAS_LIVE_STATE_MAX_BYTES - 10` / `String(CANVAS_LIVE_STATE_MAX_BYTES + 1)`; line 274 `16_379` / `"32769"` -> `(CANVAS_LIVE_STATE_MAX_BYTES - 10) / 2` / `String(CANVAS_LIVE_STATE_MAX_BYTES + 1)`; line 307 `32_757` / `32_768` -> `CANVAS_LIVE_STATE_MAX_BYTES - 11` / `CANVAS_LIVE_STATE_MAX_BYTES`.<br>3. `packages/sdk/test/local/canvas-plane.test.js`: lines 105, 116, 191 `40_000` -> `CANVAS_LIVE_STATE_MAX_BYTES + 8_000`. | Approved by Affan Dar on `2026-12-11` (PST) in the Blackfinger session that started this run. |

### Every edited line in existing tests

Verified with:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test
```

| Test file | Line | Old text | New text |
|---|---|---|---|
| `packages/sdk/test/unit/canvas-tools.test.mjs` | 301 | `// 32 KB cap enforced at the handler.` | `// Live-state cap enforced at the handler via the shared constant.` |
| `packages/sdk/test/unit/canvas-tools.test.mjs` | 302 | `assert.match(MS, /sizeBytes > 32_768/);` | `assert.match(MS, /sizeBytes > CANVAS_LIVE_STATE_MAX_BYTES/);` |
| `packages/sdk/test/unit/canvas-tools.test.mjs` | 452 | `assert.match(block, /would exceed 32768 bytes/);` | `assert.match(block, /would exceed \$\{CANVAS_LIVE_STATE_MAX_BYTES\} bytes/);` |
| `packages/sdk/test/local/inline-control-tools.test.js` | 273 | `["update_canvas", "updateCanvas", { data: { text: "x".repeat(32_758) } }, "32769"],` | `["update_canvas", "updateCanvas", { data: { text: "x".repeat(CANVAS_LIVE_STATE_MAX_BYTES - 10) } }, String(CANVAS_LIVE_STATE_MAX_BYTES + 1)],` |
| `packages/sdk/test/local/inline-control-tools.test.js` | 274 | `["update_canvas", "updateCanvas", { patch: { text: "\u00e9".repeat(16_379) } }, "32769"],` | `["update_canvas", "updateCanvas", { patch: { text: "\u00e9".repeat((CANVAS_LIVE_STATE_MAX_BYTES - 10) / 2) } }, String(CANVAS_LIVE_STATE_MAX_BYTES + 1)],` |
| `packages/sdk/test/local/inline-control-tools.test.js` | 307 | `["update_canvas", "updateCanvas", { data: { text: "x".repeat(32_757) } }, { dataRev: 2, sizeBytes: 32_768 }, { updated: true, mode: "data", sizeBytes: 32_768 }],` | `["update_canvas", "updateCanvas", { data: { text: "x".repeat(CANVAS_LIVE_STATE_MAX_BYTES - 11) } }, { dataRev: 2, sizeBytes: CANVAS_LIVE_STATE_MAX_BYTES }, { updated: true, mode: "data", sizeBytes: CANVAS_LIVE_STATE_MAX_BYTES }],` |
| `packages/sdk/test/local/canvas-plane.test.js` | 105 | `patch: { huge: "x".repeat(40_000) },` | `patch: { huge: "x".repeat(CANVAS_LIVE_STATE_MAX_BYTES + 8_000) },` |
| `packages/sdk/test/local/canvas-plane.test.js` | 116 | `data: { huge: "x".repeat(40_000) },` | `data: { huge: "x".repeat(CANVAS_LIVE_STATE_MAX_BYTES + 8_000) },` |
| `packages/sdk/test/local/canvas-plane.test.js` | 191 | `const refused = await catalog.upsertCanvasLiveTick(sessionId, 1, { data: { big: "x".repeat(40_000) } }, "w");` | `const refused = await catalog.upsertCanvasLiveTick(sessionId, 1, { data: { big: "x".repeat(CANVAS_LIVE_STATE_MAX_BYTES + 8_000) } }, "w");` |

## Changelog entry

- **SDK (`update_canvas`):** Raised the merged live canvas state size cap from `32 KB` to `64 KB` (`65,536` bytes) via one exported constant, `CANVAS_LIVE_STATE_MAX_BYTES`. Updated the `update_canvas` and `read_canvas` descriptions, `html-visuals` skill, and canvas docs (`Part of #390`).

## Follow-ups

- Once durable `session.canvas_data` dual-writes are retired (`PILOTSWARM_CANVAS_DURABLE_TICKS=0`), revisit raising `CANVAS_LIVE_STATE_MAX_BYTES` toward the `256 KB` cap requested in `#390`.
- If the owner prefers another cap before merge, update `CANVAS_LIVE_STATE_MAX_BYTES` in `packages/sdk/src/canvas-support.ts`, the constant pin in `packages/sdk/test/unit/canvas-tools.test.mjs`, `html-visuals/SKILL.md`, and the canvas docs.

## Source references

| Artifact | Location | Commit |
|---|---|---|
| Single cap constant | `packages/sdk/src/canvas-support.ts:20-21` | `362893fe4` |
| SDK root re-export | `packages/sdk/src/index.ts:313` | `362893fe4` |
| Handler check and tool specs | `packages/sdk/src/managed-session.ts:225-301` and `packages/sdk/src/managed-session.ts:2946-2951` | `362893fe4` |
| Bridge cap pass-through and error | `packages/sdk/src/canvas-operations.ts:624-637` | `362893fe4` |
| Catalog default `maxBytes` | `packages/sdk/src/cms.ts:2985-2991` | `362893fe4` |
| Design, impl, and test specs | `docs/botdocs/issue-390/design-spec.md:1` | `362893fe4` |
