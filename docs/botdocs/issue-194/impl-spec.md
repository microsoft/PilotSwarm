# Issue 194 Implementation Spec: Draw-Boundary Data Tick Filtering

**Status:** Proposed  
**Repository:** `microsoft/PilotSwarm` (`main` at `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`)  
**Issue:** `#194` — After a canvas redraw, the session canvas replays the previous drawing's data while a share link starts empty.

This specification lists the exact files, functions, and ordered implementation steps for Issue 194. The change touches three runtime files in `packages/app/ui/core/src` and adds one new unit test file. No existing test files are modified.

---

## Ordered Implementation Steps

Follow these three steps in order using TDD. Write the new regression test file first and confirm each test fails before applying the product edits.

### Step 1: Add Regression Tests (RED Phase)

Create `packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs` covering cold load, multi-slot isolation, post-redraw ticks, and re-selection after redraw. Also cover live fallback redraws, out-of-order durable ticks, and fast plane race protection.

1. Verify every new failure-target test fails against unmodified `origin/main`.
2. Leave all existing test files untouched.

### Step 2: Export Shared `positiveEventSeq` and Update `controller.js`

Export `positiveEventSeq(value)` once from `packages/app/ui/core/src/canvas-actions.js`, which `packages/app/ui/core/src/index.js` re-exports selectively. Both `controller.js` and `reducer.js` import this helper so sequence normalization never drifts.

```javascript
export function positiveEventSeq(value) {
    const seq = Number(value);
    return Number.isFinite(seq) && seq > 0 ? seq : 0;
}
```

Update three methods in `PilotSwarmUiController`:

| Function | Exact Change |
|---|---|
| `applyCanvasUpdate` | Extract `eventSeq = positiveEventSeq(event?.seq)` and pass `eventSeq` on `canvas/updated` when positive. |
| `applyCanvasDataEvent` | Extract `eventSeq = positiveEventSeq(event?.seq)` and pass `eventSeq` on `canvas/data` when `event?.transient !== true` and positive. |
| `ensureCanvasSnapshot` | Snapshot `beforeBySlot` before awaiting; pass `eventSeq` on `canvas/snapshot`; filter out `dataRows` where both `drawSeq` and `tickSeq` are positive and `tickSeq <= drawSeq`; pass `eventSeq` on `canvas/data`; dispatch `canvas/snapshot` with `clearData: true` for drawn slots with no post-draw tick whose pre-fetch `dataPayload` remained unchanged while the draw advanced. |

In `ensureCanvasSnapshot`, capture pre-fetch slot state before the first `await`:

```javascript
const beforeBySlot = new Map();
const initialBySession = this.getState().canvas.bySessionId;
for (let slot = 1; slot <= CANVAS_SLOT_MAX; slot += 1) {
    const entry = initialBySession[canvasPrefKey(sessionId, slot)];
    if (!entry) continue;
    beforeBySlot.set(slot, {
        rev: entry.latestRev || 0,
        drawEventSeq: entry.drawEventSeq || 0,
        dataEventSeq: entry.dataEventSeq || 0,
        planeSeq: entry.planeSeq || 0,
        latestDataRev: entry.latestDataRev || 0,
        dataPayload: entry.dataPayload ?? null,
    });
}
```

When filtering `dataRows`:

```javascript
const drawSeq = positiveEventSeq(bySlot.get(slot)?.seq);
const tickSeq = positiveEventSeq(row?.seq);
if (drawSeq > 0 && tickSeq > 0 && tickSeq <= drawSeq) continue;
```

After dispatching any post-draw ticks in `tickBySlot`, clear stale in-memory payloads on re-selection when no live tick arrived mid-fetch:

```javascript
for (const [slot, top] of bySlot) {
    const rev = Number(top?.data?.rev) || 0;
    if (rev <= 0 || tickBySlot.has(slot)) continue;
    const before = beforeBySlot.get(slot);
    if (!before || before.dataPayload === null) continue;
    const current = this.getState().canvas.bySessionId[canvasPrefKey(sessionId, slot)];
    if (!current || current.dataPayload == null) continue;
    if ((current.latestRev || 0) > rev) continue;
    if (current.dataPayload !== before.dataPayload
        || (current.planeSeq || 0) !== before.planeSeq
        || (current.latestDataRev || 0) !== before.latestDataRev) continue;
    const drawSeq = positiveEventSeq(top?.seq);
    const advancedDraw = rev > before.rev
        || (drawSeq > 0 && before.drawEventSeq > 0 && drawSeq > before.drawEventSeq)
        || (drawSeq > 0 && before.dataEventSeq > 0 && before.dataEventSeq <= drawSeq);
    if (!advancedDraw) continue;
    this.dispatch({
        type: "canvas/snapshot",
        sessionId,
        slot,
        rev,
        ...(drawSeq > 0 ? { eventSeq: drawSeq } : {}),
        clearData: true,
    });
}
```

### Step 3: Update `packages/app/ui/core/src/reducer.js`

Update four `switch (action.type)` cases in `appReducer`:

| Case | Exact Change |
|---|---|
| `canvas/updated` | Reject only `existingRev > rev`. For `existingRev === rev` with `eventSeq > drawEventSeq`, advance `drawEventSeq` and clear stale data while keeping existing metadata. For `existingRev < rev`, update metadata and advance `drawEventSeq`. Clear stale data when `dataEventSeq <= eventSeq`, or when no live plane tick is active and no newer `dataEventSeq` exists. |
| `canvas/data` | Reject durable ticks when `eventSeq > 0`, `drawEventSeq > 0`, and `eventSeq <= drawEventSeq`. For a duplicate matching `existing.planeSeq`, record `dataEventSeq` only. On accepted ticks, set `dataEventSeq` to `eventSeq` (durable) or `0` (transient). |
| `canvas/planeDocument` | When `seq > 0`, also reset `dataEventSeq: 0` alongside `dataPayload: null` and `dataPatch: null`. |
| `canvas/snapshot` | When `existingRev <= rev`, advance `drawEventSeq`. Clear `dataPayload`, `dataPatch`, and `dataEventSeq` when `clearData` is true, when `dataEventSeq <= eventSeq`, or when `rev > existingRev` with no active plane tick and no newer `dataEventSeq`. |

Notice that when `action.clearData === true` is dispatched on a follow-up `canvas/snapshot`, `existing.name`, `existing.note`, `existing.sizeBytes`, and `existing.responseContract` must not be wiped if the follow-up action omits them. Guard `note`, `sizeBytes`, and `responseContract` in `canvas/snapshot` so `clearData: true` without those metadata fields preserves the slot's existing metadata.

```javascript
const hasMetadata = action.clearData !== true || action.note !== undefined || action.sizeBytes !== undefined || action.responseContract !== undefined;
```

When `hasMetadata` is `false`, keep `existing.note`, `existing.sizeBytes`, and `existing.responseContract` untouched while clearing `dataPayload`, `dataPatch`, and `dataEventSeq`.

---

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/app/ui/core/src/canvas-actions.js` | Modify | Export shared `positiveEventSeq` helper without changing the barrel exports in `index.js`. |
| `packages/app/ui/core/src/controller.js` | Modify | Filter pre-draw ticks in `ensureCanvasSnapshot`, pass `eventSeq`, clear stale cached payloads on re-selection. |
| `packages/app/ui/core/src/reducer.js` | Modify | Track `drawEventSeq` and `dataEventSeq`; enforce draw-boundary reset across canvas reducer actions. |
| `packages/app/ui/core/test/canvas-redraw-data-reset.test.mjs` | Create | Targeted TDD regression tests for Issue 194. |
| `docs/botdocs/issue-194/design-spec.md` | Create | Problem, design, alternatives, compatibility, and source references. |
| `docs/botdocs/issue-194/impl-spec.md` | Create | Exact files, functions, and ordered code steps. |
| `docs/botdocs/issue-194/test-spec.md` | Create | Targeted test plan and verification commands. |
| `packages/app/ui/core/src/controller.js:7052-7075` | Reference | `applyCanvasUpdate` live draw dispatch. |
| `packages/app/ui/core/src/controller.js:8118-8190` | Reference | `ensureCanvasSnapshot` cold-load replay. |
| `packages/app/ui/core/src/controller.js:8229-8242` | Reference | `applyCanvasDataEvent` live tick dispatch. |
| `packages/app/ui/core/src/reducer.js:5289-5449` | Reference | `canvas/updated`, `canvas/data`, `canvas/planeDocument`, `canvas/snapshot`. |
