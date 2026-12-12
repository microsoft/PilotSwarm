# Test Spec: Raise `update_canvas` Merged State Size Cap to 64 KB

- **Status:** Ready for TDD verification
- **Issue:** [microsoft/PilotSwarm#390](https://github.com/microsoft/PilotSwarm/issues/390)
- **Base commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

This plan covers the new regression tests that fail before the fix, the existing canvas unit and PostgreSQL suites, and the prompt/skill budget tests.
All commands run inside `/workspace/tasks/pilotswarm-issue-390` on `pse-devws7` after sourcing `/workspace/env.sh` (which selects Node `24.22.1` and unsets `PG*` and `AZURE_*`).

## Environment setup

```bash
source /workspace/env.sh
cd /workspace/tasks/pilotswarm-issue-390
set -a && source .env && set +a
```

Local PostgreSQL tests use a disposable PG16 ICU cluster at `/workspace/pg/pilotswarm-issue-390` listening on `127.0.0.1:55610`, configured in `.env` as `DATABASE_URL=postgresql://postgres@127.0.0.1:55610/pilotswarm`.

## New regression tests (TDD RED before fix)

| Test file | New test case | Expected failure before fix | Expected result after fix |
|---|---|---|---|
| `packages/sdk/test/unit/canvas-tools.test.mjs` | `update_canvas and read_canvas share one 64 KB live-state cap constant` | Fails because `CANVAS_LIVE_STATE_MAX_BYTES` is `undefined` and tool descriptions say `32 KB`. | Passes: constant is `65_536`, both tool descriptions say `64 KB`, and `cms.ts` and `canvas-operations.ts` use the constant. |
| `packages/sdk/test/unit/canvas-operations.test.mjs` | `updateCanvas passes CANVAS_LIVE_STATE_MAX_BYTES to upsertCanvasLiveTick and names it on refusal` | Fails because `updateCanvas` passes `32_768` and formats `would exceed 32768 bytes`. | Passes: passes `65_536` and formats `would exceed 65536 bytes`. |
| `packages/sdk/test/local/inline-control-tools.test.js` | `accepts 40 KB and 64 KB update_canvas ticks and refuses 64 KB + 1 byte` | Fails because the `40 KB` tick is refused with `the cap is 32768`. | Passes: `40,000`-byte and `65,536`-byte ticks reach the bridge; `65,537`-byte ticks fail with `65536`. |
| `packages/sdk/test/local/canvas-plane.test.js` | `accepts merged live state up to 64 KB and refuses 64 KB + 1 byte` | Fails because a `40,000`-byte PUT and `65,536`-byte PATCH are refused at `32_768`. | Passes: `40,000`-byte PUT and exact `65,536`-byte merged PATCH commit; `65,537`-byte merged PATCH is refused and leaves the row untouched. |

## Targeted test commands

### 1. Build and static privacy check

```bash
npm run build --workspace=pilotswarm-sdk
node scripts/check-repository-privacy.mjs
```

### 2. SDK unit tests and prompt/skill budget checks

```bash
node --test \
  packages/sdk/test/unit/canvas-tools.test.mjs \
  packages/sdk/test/unit/canvas-operations.test.mjs \
  packages/sdk/test/unit/canvas-slot-text.test.mjs \
  packages/sdk/test/unit/skills-index.test.mjs \
  packages/sdk/test/unit/canvas-tick-gate.test.mjs \
  packages/sdk/test/unit/canvas-live-mirror.test.mjs
```

`skills-index.test.mjs` verifies that the always-on canvas prompt section plus the four canvas tool schemas stays under `8,000` characters (`section.length < 2000` and `section.length + defChars < 8000`).

### 3. SDK local Vitest tests (handler and live PostgreSQL data plane)

```bash
npm exec --workspace=pilotswarm-sdk -- vitest run \
  test/local/inline-control-tools.test.js \
  test/local/canvas-plane.test.js
```

### 4. App canvas plane and data-event tests

```bash
node --test \
  packages/app/ui/core/test/canvas-plane-takeover.test.mjs \
  packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs \
  packages/app/web/test/canvas-plane-relay.test.mjs
```

## Source references

| Suite | File | Commit |
|---|---|---|
| Canvas tool wiring and spec tests | `packages/sdk/test/unit/canvas-tools.test.mjs:1` | `03c00d0d3` |
| Canvas operations unit tests | `packages/sdk/test/unit/canvas-operations.test.mjs:1` | `03c00d0d3` |
| Canvas slot and skill text tests | `packages/sdk/test/unit/canvas-slot-text.test.mjs:1` | `03c00d0d3` |
| Always-on canvas prompt/tool size budget | `packages/sdk/test/unit/skills-index.test.mjs:76-95` | `03c00d0d3` |
| Inline `update_canvas` handler tests | `packages/sdk/test/local/inline-control-tools.test.js:259-335` | `03c00d0d3` |
| Live PostgreSQL `canvas_live` plane tests | `packages/sdk/test/local/canvas-plane.test.js:39-251` | `03c00d0d3` |
| UI and web canvas plane tests | `packages/app/ui/core/test/canvas-plane-takeover.test.mjs:1` | `03c00d0d3` |
