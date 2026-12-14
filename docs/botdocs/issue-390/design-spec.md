# Design Spec: Raise `update_canvas` Merged State Size Cap to 64 KB

- **Status:** Proposal (ready for implementation)
- **Issue:** [microsoft/PilotSwarm#390](https://github.com/microsoft/PilotSwarm/issues/390)
- **Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
- **Base commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`
- **Branch:** `waldemort/issue-390-raise-update-canvas-merged-state-size-ca`
- **Chosen cap:** `64 KB` (`65,536` bytes), relaxed from `32 KB` (`32,768` bytes) under owner approval

## Summary

Monitoring dashboards and data-driven canvases fail with a size refusal when their merged live JSON state exceeds `32 KB`.
This change raises the `update_canvas` merged live-state cap from `32 KB` (`32,768` bytes) to `64 KB` (`65,536` bytes).
It consolidates the limit into one named constant shared across the handler, canvas bridge, catalog default, tool descriptions, and tests.

## Background

Agents and Workflow scripts update an existing canvas page without redrawing its HTML by calling `update_canvas`.
The platform merges incremental patches on the server, stores the latest merged state in PostgreSQL, and dual-writes a durable event for cold page loads.

| Term | Meaning |
|---|---|
| `update_canvas` | System tool that replaces (`data`) or merges (`patch`) a canvas slot's live JSON state. |
| `canvas_live` | PostgreSQL `UNLOGGED` table holding the latest merged JSON payload per `(session_id, slot)`. |
| `session.canvas_data` | Durable session event storing the full merged JSON payload so cold page loads replay the latest tick. |
| `upsertCanvasLiveTick` | Catalog method that runs the atomic merge and gates writes on `octet_length(payload::text) <= maxBytes`. |
| `CANVAS_LIVE_STATE_MAX_BYTES` | Single named constant (`65_536`) holding the merged live-state byte cap. |

## Repro

A monitoring dashboard in slot `1` holds `26,000` bytes of rolling metric samples.
A Workflow script sends a `14,000`-byte patch adding recent samples, bringing the merged state to `40,000` bytes.

| Step | What happens | State or result |
|---|---|---|
| Earlier | Slot `1` has a drawn dashboard and a `26,000`-byte row in `canvas_live`. | `seq = 1`, `sizeBytes = 26000` |
| 1 | The script calls `update_canvas` with a `14,000`-byte `patch`. | Incoming patch is `14,000` bytes. |
| 2 | The tool handler checks `sizeBytes > 32_768`. | Passes early check (`14,000 <= 32,768`). |
| 3 | The canvas bridge calls `upsertCanvasLiveTick` with `maxBytes = 32_768`. | Merged JSON is `40,000` bytes (`> 32,768`). |
| 4 | The SQL size gate refuses the upsert and leaves the row unchanged. | Refused: `the merged canvas state would exceed 32768 bytes (currently 26000 bytes)`. |

The caller observes a failed tool call, and the dashboard stops receiving updates until the script truncates its history or moves data into `canvas_kv`.

## Why it happens

The `32 KB` (`32,768` bytes) limit is hardcoded as three separate numeric literals across the tool handler, the canvas bridge, and the catalog default.
The same `32 KB` figure is repeated in two tool descriptions, the `html-visuals` skill, five documentation files, and three test files.
There is no SQL `CHECK` constraint on `canvas_live.payload`; the database enforces whatever `maxBytes` value the caller passes as query parameter `$6`.

| Surface | File | Location | Hardcoded value |
|---|---|---|---|
| Early handler check and error | `packages/sdk/src/managed-session.ts` | lines 2946–2947 | `32_768` / `32768` |
| Tool descriptions (`update_canvas`, `read_canvas`) | `packages/sdk/src/managed-session.ts` | lines 230, 297 | `32 KB` |
| Bridge size gate and error | `packages/sdk/src/canvas-operations.ts` | lines 629, 633 | `32_768` / `32768` |
| Catalog default parameter | `packages/sdk/src/cms.ts` | line 2989 | `maxBytes = 32_768` |
| Skill and docs | `packages/sdk/plugins/system/skills/html-visuals/SKILL.md` and `docs/` | see Source references | `32 KB` / `32KB` |

## The fix

Define one exported constant, `CANVAS_LIVE_STATE_MAX_BYTES = 65_536`, in `packages/sdk/src/canvas-support.ts` and re-export it from `packages/sdk/src/index.ts`.
Wire that constant into `managed-session.ts`, `canvas-operations.ts`, `cms.ts`, the tool descriptions, and the canvas tests, and update the skill and documentation to `64 KB`.

### Why 64 KB instead of 256 KB

Issue `#390` asks for `256 KB`, but this change sets the cap to `64 KB` (`65,536` bytes) per owner triage approval.
Every `update_canvas` tick still dual-writes the full merged payload into a durable `session.canvas_data` event.
On a cold page load, the portal controller fetches up to `60` (`6 * CANVAS_SLOT_MAX`) `session.canvas_data` events.

| Cap setting | Per-tick max | Worst-case 60-event cold load | Status |
|---|---|---|---|
| `32 KB` (`32,768` bytes) | `32 KB` | ~`2 MB` | Previous limit |
| `64 KB` (`65,536` bytes) | `64 KB` | ~`4 MB` | Chosen limit |
| `256 KB` (`262,144` bytes) | `256 KB` | ~`15 MB` | Deferred until durable ticks are retired |

Because the cap lives in `CANVAS_LIVE_STATE_MAX_BYTES`, the owner can pick another number before merge by editing one constant plus the documentation text.

### Same repro with the fix

| Step | What happens | State or result |
|---|---|---|
| Earlier | Slot `1` has a drawn dashboard and a `26,000`-byte row in `canvas_live`. | `seq = 1`, `sizeBytes = 26000` |
| 1 | The script calls `update_canvas` with a `14,000`-byte `patch`. | Incoming patch is `14,000` bytes. |
| 2 | **The tool handler checks `sizeBytes > CANVAS_LIVE_STATE_MAX_BYTES` (`65_536`).** | Passes early check (`14,000 <= 65,536`). |
| 3 | **The bridge calls `upsertCanvasLiveTick` with `CANVAS_LIVE_STATE_MAX_BYTES` (`65_536`).** | Merged JSON is `40,000` bytes (`<= 65,536`). |
| 4 | **The SQL upsert commits, increments `seq`, notifies listeners, and records `session.canvas_data`.** | Succeeds: `updated: true`, `seq: 2`, `sizeBytes: 40000`. |

### Refusal path above 64 KB

| Step | What happens | State or result |
|---|---|---|
| Earlier | Slot `1` holds a `40,000`-byte row in `canvas_live`. | `seq = 2`, `sizeBytes = 40000` |
| 1 | The script sends a `26,000`-byte `patch` (`66,000` bytes merged). | Passes early check (`26,000 <= 65,536`). |
| 2 | `upsertCanvasLiveTick` checks `66,000 <= 65,536` and refuses pre-write. | Row stays at `seq = 2`, `40,000` bytes; no `NOTIFY`. |
| 3 | The bridge formats the refusal using `CANVAS_LIVE_STATE_MAX_BYTES`. | Refused: `the merged canvas state would exceed 65536 bytes (currently 40000 bytes)`. |

## What the fix does not cover

| Out-of-scope area | Behavior after this change | Example |
|---|---|---|
| Payloads over `64 KB` | Still refused by the handler or `canvas_live` size gate. | A `120 KB` rolling log still fails and belongs in `canvas_kv` or a redraw. |
| `canvas_kv` quotas | Unchanged: `16 KB` per value, `1,000` keys, `2 MB` total per canvas. | Putting a `20 KB` value into `canvas_kv` is still refused. |
| `pg_notify` inline patch cap | Unchanged: inline patch notifications stay capped at `7,900` bytes. | A `10 KB` patch sends a pointer ping so viewers snapshot from `canvas_live`. |
| Durable tick dual-write | Unchanged: `session.canvas_data` still dual-writes unless `PILOTSWARM_CANVAS_DURABLE_TICKS=0`. | Cold loads still scan up to `60` `session.canvas_data` events. |

## Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Raise the cap directly to `256 KB` | Raises the 60-event cold-load ceiling to ~`15 MB` while `session.canvas_data` dual-writes remain active. |
| Keep `32_768` duplicated as `65_536` across three files | Leaves three literals that can drift apart if the cap changes again before or after merge. |
| Add a new environment variable to configure the cap | Adds an unrequested configuration knob, which conflicts with the batch compatibility rules. |

## Compatibility and risks

- **Public surface:** Exporting `CANVAS_LIVE_STATE_MAX_BYTES` from `packages/sdk/src/canvas-support.ts` and `packages/sdk/src/index.ts` is additive.
- **Database and orchestration:** No SQL migration is required because `canvas_live.payload` has no SQL `CHECK` constraint and `maxBytes` is query parameter `$6`. No orchestration version change is required.
- **Prompt and skill size budgets:** Replacing `32 KB` with `64 KB` changes zero bytes in `UPDATE_CANVAS_TOOL_SPEC`, `READ_CANVAS_TOOL_SPEC`, and `html-visuals/SKILL.md`.
- **Cold-load bandwidth:** Raising the cap doubles the worst-case 60-event cold-load read from ~`2 MB` to ~`4 MB`. Cold loads are HTTP responses, so the `2 MB` JSON request body limit does not block them.
- **Handler vs. SQL byte count:** The early check counts compact `JSON.stringify` UTF-8 bytes, while `upsertCanvasLiveTick` counts PostgreSQL `jsonb::text` bytes (with spaces after `:` and `,`). A payload within a few bytes of `65,536` passes the early check and is still gated pre-write by PostgreSQL.

## Rules relaxed for this change

| Relaxed rule | Why required | Exact changes touched | Approval |
|---|---|---|---|
| `documented-limit` | Issue `#390` explicitly requests raising the documented `update_canvas` merged live-state cap. | Cap raised from `32 KB` (`32,768` bytes) to `64 KB` (`65,536` bytes) in `CANVAS_LIVE_STATE_MAX_BYTES`, `managed-session.ts`, `canvas-operations.ts`, `cms.ts`, `html-visuals/SKILL.md`, and canvas docs (`docs/architecture/canvas.md`, `docs/proposals/canvas-data-plane.md`, `docs/proposals/canvas-apps.md`, `docs/proposals/interactive-canvas-apps.md`, `docs/proposals/canvas-app-pr-workbench.md`). | Approved by Affan Dar on `2026-12-11` (PST) in the Blackfinger session that started this run. |
| `existing-test-edit` | Three existing test files pin the old `32 KB` (`32_768` / `40_000`) boundary and fail once the cap is `64 KB`. | 1. `packages/sdk/test/unit/canvas-tools.test.mjs`: line 301 comment `// 32 KB cap enforced at the handler.` -> `// Live-state cap enforced at the handler via the shared constant.`; line 302 `/sizeBytes > 32_768/` -> `/sizeBytes > CANVAS_LIVE_STATE_MAX_BYTES/`; line 452 `/would exceed 32768 bytes/` -> `/would exceed \$\{CANVAS_LIVE_STATE_MAX_BYTES\} bytes/`.<br>2. `packages/sdk/test/local/inline-control-tools.test.js`: line 273 `32_758` / `"32769"` -> `CANVAS_LIVE_STATE_MAX_BYTES - 10` / `String(CANVAS_LIVE_STATE_MAX_BYTES + 1)`; line 274 `16_379` / `"32769"` -> `(CANVAS_LIVE_STATE_MAX_BYTES - 10) / 2` / `String(CANVAS_LIVE_STATE_MAX_BYTES + 1)`; line 307 `32_757` / `32_768` -> `CANVAS_LIVE_STATE_MAX_BYTES - 11` / `CANVAS_LIVE_STATE_MAX_BYTES`.<br>3. `packages/sdk/test/local/canvas-plane.test.js`: lines 105, 116, 191 `40_000` -> `CANVAS_LIVE_STATE_MAX_BYTES + 8_000`. | Approved by Affan Dar on `2026-12-11` (PST) in the Blackfinger session that started this run. |

## Source references

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `update_canvas` tool description (`32 KB`) | `pilotswarm` | `packages/sdk/src/managed-session.ts:224-230` | `03c00d0d3` |
| `read_canvas` `include_data` description (`32 KB`) | `pilotswarm` | `packages/sdk/src/managed-session.ts:295-298` | `03c00d0d3` |
| Early serialized tick-size check (`32_768`) | `pilotswarm` | `packages/sdk/src/managed-session.ts:2942-2948` | `03c00d0d3` |
| Bridge `upsertCanvasLiveTick` cap and refusal text | `pilotswarm` | `packages/sdk/src/canvas-operations.ts:624-637` | `03c00d0d3` |
| `readCanvas` live-state context comment | `pilotswarm` | `packages/sdk/src/canvas-operations.ts:796-801` | `03c00d0d3` |
| Catalog `upsertCanvasLiveTick` default `maxBytes` and SQL size gate | `pilotswarm` | `packages/sdk/src/cms.ts:2984-3052` | `03c00d0d3` |
| `canvas_live` table DDL (no payload `CHECK`) | `pilotswarm` | `packages/sdk/src/cms-migrations.ts:9735-9748` | `03c00d0d3` |
| Cold-load 60-event `session.canvas_data` scan | `pilotswarm` | `packages/app/ui/core/src/controller.js:8238-8242` | `03c00d0d3` |
| Canvas slot constants and `CANVAS_EVENT_WINDOW` | `pilotswarm` | `packages/sdk/api/src/canvas-slots.js:9-15` | `03c00d0d3` |
| Shared canvas helpers (`canvas-support.ts`) | `pilotswarm` | `packages/sdk/src/canvas-support.ts:13-22` | `03c00d0d3` |
| SDK root exports for `canvas-support.ts` | `pilotswarm` | `packages/sdk/src/index.ts:313` | `03c00d0d3` |
| `html-visuals` skill 32 KB lines | `pilotswarm` | `packages/sdk/plugins/system/skills/html-visuals/SKILL.md:109` and `packages/sdk/plugins/system/skills/html-visuals/SKILL.md:354` | `03c00d0d3` |
| Always-on canvas prompt budget check | `pilotswarm` | `packages/sdk/test/unit/skills-index.test.mjs:85-95` | `03c00d0d3` |
| Existing unit wiring assertions for 32 KB | `pilotswarm` | `packages/sdk/test/unit/canvas-tools.test.mjs:301-303` and `packages/sdk/test/unit/canvas-tools.test.mjs:450-454` | `03c00d0d3` |
| Existing handler boundary assertions for 32 KB | `pilotswarm` | `packages/sdk/test/local/inline-control-tools.test.js:273-274` and `packages/sdk/test/local/inline-control-tools.test.js:307` | `03c00d0d3` |
| Existing PG size-gate assertions using `40_000` | `pilotswarm` | `packages/sdk/test/local/canvas-plane.test.js:104-121` and `packages/sdk/test/local/canvas-plane.test.js:191-194` | `03c00d0d3` |
