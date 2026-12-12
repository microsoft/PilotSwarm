# Implementation Spec: Raise `update_canvas` Merged State Size Cap to 64 KB

- **Status:** Ready for TDD implementation
- **Issue:** [microsoft/PilotSwarm#390](https://github.com/microsoft/PilotSwarm/issues/390)
- **Base commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

This plan defines the exact files, constants, functions, tests, skills, and docs to change in order.
Every code path and test derives its byte limit from one exported constant, `CANVAS_LIVE_STATE_MAX_BYTES = 65_536`.

## Ordered implementation steps

### Step 1: Write failing regression tests first (TDD RED)

Before changing product code, add new regression tests that verify the `64 KB` (`65,536`-byte) merged-state cap and confirm each fails against `origin/main`.

1. In `packages/sdk/test/unit/canvas-tools.test.mjs`, add a test verifying `CANVAS_LIVE_STATE_MAX_BYTES === 65_536`. Assert that `update_canvas` and `read_canvas` descriptions name `64 KB`, and that `cms.ts` and `canvas-operations.ts` use the constant.
2. In `packages/sdk/test/unit/canvas-operations.test.mjs`, add a test verifying `updateCanvas` passes `CANVAS_LIVE_STATE_MAX_BYTES` (`65_536`) to `upsertCanvasLiveTick`. Also assert that a refusal formats `would exceed 65536 bytes`.
3. In `packages/sdk/test/local/inline-control-tools.test.js`, add a test verifying `update_canvas` accepts `40,000`-byte and `65,536`-byte `data` ticks. Assert that it refuses `65,537`-byte `data` and `patch` ticks naming `65536`.
4. In `packages/sdk/test/local/canvas-plane.test.js`, add a test verifying `upsertCanvasLiveTick` accepts a `40,000`-byte PUT and a `65,536`-byte merged PATCH. Assert that a `65,537`-byte merged PATCH is refused without altering the row.

### Step 2: Define the single named constant

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/canvas-support.ts` | `CANVAS_LIVE_STATE_MAX_BYTES` | Export `export const CANVAS_LIVE_STATE_MAX_BYTES = 65_536;` with a one-line JSDoc comment. |
| `packages/sdk/src/index.ts` | Re-export from `./canvas-support.js` | Add `CANVAS_LIVE_STATE_MAX_BYTES` to the `export { ... } from "./canvas-support.js"` list. |

### Step 3: Wire the constant into CMS, canvas operations, and managed session

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/cms.ts` | `PgSessionCatalog.upsertCanvasLiveTick` | Import `CANVAS_LIVE_STATE_MAX_BYTES` from `./canvas-support.js` and change default parameter `maxBytes = 32_768` to `maxBytes = CANVAS_LIVE_STATE_MAX_BYTES`. |
| `packages/sdk/src/canvas-operations.ts` | `createCanvasOperations` -> `updateCanvas`, `readCanvas` | Import `CANVAS_LIVE_STATE_MAX_BYTES` from `./canvas-support.js`. Pass `CANVAS_LIVE_STATE_MAX_BYTES` to `upsertCanvasLiveTick`. Update refusal text to `` `the merged canvas state would exceed ${CANVAS_LIVE_STATE_MAX_BYTES} bytes` ``. Update the `readCanvas` comment from `32 KB` to `64 KB`. |
| `packages/sdk/src/managed-session.ts` | `UPDATE_CANVAS_TOOL_SPEC`, `READ_CANVAS_TOOL_SPEC`, `updateCanvasTool` handler | Import `CANVAS_LIVE_STATE_MAX_BYTES` from `./canvas-support.js`. Compute `const CANVAS_LIVE_STATE_MAX_KB = Math.round(CANVAS_LIVE_STATE_MAX_BYTES / 1024);`. Interpolate `${CANVAS_LIVE_STATE_MAX_KB} KB` in `UPDATE_CANVAS_TOOL_SPEC.description` and `READ_CANVAS_TOOL_SPEC.parameters.properties.include_data.description`. Replace `32_768` and `32768` in `updateCanvasTool` with `CANVAS_LIVE_STATE_MAX_BYTES`. |

### Step 4: Update skill and documentation text

| File | Change |
|---|---|
| `packages/sdk/plugins/system/skills/html-visuals/SKILL.md` | Change `Cap: 32 KB for the MERGED state.` to `Cap: 64 KB for the MERGED state.` and `<=32KB` to `<=64KB`. |
| `docs/architecture/canvas.md` | Change `≤32 KB serialized` to `≤64 KB serialized` and `ticks ≤32 KB` to `ticks ≤64 KB`. |
| `docs/proposals/canvas-data-plane.md` | Change `<= 32 KB JSON` to `<= 64 KB JSON` and `the 32 KB cap` to `the 64 KB cap`. |
| `docs/proposals/canvas-apps.md` | Change `≤32KB` and `≤32 KB` tick cap references to `≤64KB` and `≤64 KB`. |
| `docs/proposals/interactive-canvas-apps.md` | Change `≤32 KB` (`~8K tokens`) to `≤64 KB` (`~16K tokens`) and `32 KB merged (unchanged)` to `64 KB merged`. |
| `docs/proposals/canvas-app-pr-workbench.md` | Change the options-table row `32 KB merged` to `64 KB merged` (leave historical artifact quotes unchanged). |

### Step 5: Update the relaxed existing test assertions

Apply only the minimal value updates approved under `existing-test-edit`:

| File | Existing assertion | Updated assertion |
|---|---|---|
| `packages/sdk/test/unit/canvas-tools.test.mjs` | `assert.match(MS, /sizeBytes > 32_768/);` | `assert.match(MS, /sizeBytes > CANVAS_LIVE_STATE_MAX_BYTES/);` |
| `packages/sdk/test/unit/canvas-tools.test.mjs` | `assert.match(block, /would exceed 32768 bytes/);` | `assert.match(block, /would exceed \$\{CANVAS_LIVE_STATE_MAX_BYTES\} bytes/);` |
| `packages/sdk/test/local/inline-control-tools.test.js` | `32_758` / `"32769"`, `16_379` / `"32769"`, `32_757` / `32_768` | Derived from `CANVAS_LIVE_STATE_MAX_BYTES` (`MAX - 10`, `(MAX - 10) / 2`, `MAX - 11`, `MAX + 1`, `MAX`). |
| `packages/sdk/test/local/canvas-plane.test.js` | `40_000` in three refusal tests | `CANVAS_LIVE_STATE_MAX_BYTES + 8_000` (imported from `canvas-support.js`). |

### Step 6: Build and verify

1. Build `pilotswarm-sdk` (`npm run build --workspace=pilotswarm-sdk`).
2. Run all targeted unit, prompt/skill budget, local Vitest, and app canvas tests listed in `test-spec.md`.
3. Run `node scripts/check-repository-privacy.mjs` and inspect `git diff --stat origin/main...HEAD`.

## Source references

| File | Location | Commit |
|---|---|---|
| `packages/sdk/src/canvas-support.ts` | `packages/sdk/src/canvas-support.ts:13-22` | `03c00d0d3` |
| `packages/sdk/src/index.ts` | `packages/sdk/src/index.ts:313` | `03c00d0d3` |
| `packages/sdk/src/cms.ts` | `packages/sdk/src/cms.ts:2984-2990` | `03c00d0d3` |
| `packages/sdk/src/canvas-operations.ts` | `packages/sdk/src/canvas-operations.ts:624-637` and `packages/sdk/src/canvas-operations.ts:796-801` | `03c00d0d3` |
| `packages/sdk/src/managed-session.ts` | `packages/sdk/src/managed-session.ts:224-231`, `packages/sdk/src/managed-session.ts:295-298`, and `packages/sdk/src/managed-session.ts:2942-2948` | `03c00d0d3` |
| `packages/sdk/plugins/system/skills/html-visuals/SKILL.md` | `packages/sdk/plugins/system/skills/html-visuals/SKILL.md:109` and `packages/sdk/plugins/system/skills/html-visuals/SKILL.md:354` | `03c00d0d3` |
| `docs/architecture/canvas.md` | `docs/architecture/canvas.md:81` and `docs/architecture/canvas.md:272` | `03c00d0d3` |
| `docs/proposals/canvas-data-plane.md` | `docs/proposals/canvas-data-plane.md:51` and `docs/proposals/canvas-data-plane.md:138` | `03c00d0d3` |
| `docs/proposals/canvas-apps.md` | `docs/proposals/canvas-apps.md:116`, `docs/proposals/canvas-apps.md:168`, and `docs/proposals/canvas-apps.md:341` | `03c00d0d3` |
| `docs/proposals/interactive-canvas-apps.md` | `docs/proposals/interactive-canvas-apps.md:272` and `docs/proposals/interactive-canvas-apps.md:1271` | `03c00d0d3` |
| `docs/proposals/canvas-app-pr-workbench.md` | `docs/proposals/canvas-app-pr-workbench.md:194` | `03c00d0d3` |
