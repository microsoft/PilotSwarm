# Issue 194 Design Spec: Ignore Pre-Redraw Canvas Data Ticks on Session Load

**Status:** Proposed  
**Repository:** `microsoft/PilotSwarm` (`main` at `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`)  
**Issue:** `#194` — After a canvas redraw, the session canvas replays the previous drawing's data while a share link starts empty.

This design stops the portal session canvas from replaying stale `session.canvas_data` events recorded before a slot's latest `session.canvas_updated` draw. It aligns session canvas cold loads, session re-selections, and fallback live redraws with the live canvas plane used by share links. No database migrations, API changes, or event schema changes are required.

---

## Glossary

Every term below keeps one meaning across all Issue 194 documents.

| Term | Meaning |
|---|---|
| **Canvas slot** | One numbered visual surface (`1` through `10`) owned by a session. |
| **Draw event** | A durable `session.canvas_updated` row in `session_events` recording a `draw_canvas` revision (`rev`) and monotonic `seq`. |
| **Data tick** | A durable `session.canvas_data` row in `session_events` recording an `update_canvas` payload (`dataRev`) and monotonic `seq`. |
| **Live plane** | The `canvas_live` table and `pg_notify` stream that delivers low-latency ticks and serves canvas share links. |
| **Cold load** | Initial hydration of a session's canvas state via `ensureCanvasSnapshot` when opening or re-selecting a session. |
| **Draw boundary** | The durable `seq` of a slot's latest draw event (`drawEventSeq`), which resets prior tick state for that slot. |

---

## Problem: Before vs After

A canvas redraw resets `canvas_live.payload` to `{}` in PostgreSQL, so share links open the new document with empty state. The session canvas cold load ignores draw order and replays the last tick from the previous document.

| Scenario | Before This Fix | After This Fix |
|---|---|---|
| Fresh cold load after `draw(1) -> tick({rows:7}) -> draw(2)` | Portal replays `{rows:7}` into revision 2; share link starts with `{}`. | Portal ignores the tick at `seq <= drawSeq`; revision 2 starts without stale data. |
| Fresh cold load after `draw(1) -> tick(old) -> draw(2) -> tick(new)` | Portal replays `tick(new)`. | Portal ignores `tick(old)` and replays `tick(new)`. |
| Switch away while slot redraws with no tick, then switch back | Stale `dataPayload` from revision 1 remains in Redux state and injects into revision 2. | `ensureCanvasSnapshot` and `canvas/snapshot` clear the pre-redraw `dataPayload` and `dataPatch`. |
| Live redraw when canvas plane is absent or a doc ping is missed | `canvas/updated` advances `latestRev` but retains old `dataPayload`. | `canvas/updated` clears stale `dataPayload` when proven older than the draw. |
| Live redraw plus fast plane tick arriving before durable `canvas_updated` | Plane resets data via `canvas/planeDocument`, then applies fresh tick. | Unchanged; fresh live plane tick (`planeSeq > 0`, no older `dataEventSeq`) survives delayed `canvas/updated`. |

---

## Current Behavior

Both durable event types share the same `session_events` table and monotonically increasing `BIGSERIAL` `seq` column. When an agent runs `draw_canvas` and `update_canvas`, `enqueueCanvasWrite` serializes writes per target session.

1. `draw_canvas` uploads `canvas.html`, records `session.canvas_updated` (assigning `seq = S_draw`), and calls `upsertCanvasLiveDoc`.
2. `upsertCanvasLiveDoc` sets `canvas_live.payload` to `'{}'::jsonb` and emits a `kind: "doc"` notification.
3. Share links read `/api/canvas-share/live`, which returns `canvas_live` with `{}`.
4. On cold load, `ensureCanvasSnapshot` fetches up to `6 * CANVAS_SLOT_MAX` `session.canvas_updated` rows and selects the highest `rev` per slot.
5. `ensureCanvasSnapshot` then fetches up to `6 * CANVAS_SLOT_MAX` `session.canvas_data` rows and selects the highest `dataRev` per slot.
6. `ensureCanvasSnapshot` dispatches `canvas/data` for every selected tick without comparing `tick.seq` to the slot's latest draw `seq`.
7. In the reducer, `canvas/snapshot` and `canvas/updated` copy `...existing`, so cached `dataPayload` survives across redraws when no `canvas/planeDocument` event arrives.

---

## Architecture and Event Ordering

Every real `session_events` row carries a positive integer `seq`. Comparing `tick.seq <= draw.seq` per slot establishes the exact draw boundary using existing durable data.

<svg viewBox="0 0 860 270" width="100%" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Canvas redraw sequence comparison">
  <rect width="860" height="270" rx="8" fill="#0d1117" stroke="#30363d"/>
  <text x="24" y="32" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="14" font-weight="bold">Durable session_events Timeline (Slot 1)</text>
  <line x1="40" y1="95" x2="820" y2="95" stroke="#30363d" stroke-width="2"/>
  <rect x="55" y="64" width="150" height="58" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="70" y="87" fill="#79c0ff" font-family="ui-monospace, monospace" font-size="12">seq 10: canvas_updated</text>
  <text x="70" y="106" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">slot=1, rev=1</text>

  <rect x="245" y="64" width="165" height="58" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="260" y="87" fill="#ffa657" font-family="ui-monospace, monospace" font-size="12">seq 11: canvas_data</text>
  <text x="260" y="106" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">dataRev=1, {rows:7}</text>

  <rect x="450" y="64" width="160" height="58" rx="6" fill="#161b22" stroke="#79c0ff" stroke-width="2"/>
  <text x="465" y="87" fill="#79c0ff" font-family="ui-monospace, monospace" font-size="12">seq 12: canvas_updated</text>
  <text x="465" y="106" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">slot=1, rev=2 (reset)</text>

  <rect x="650" y="64" width="165" height="58" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="665" y="87" fill="#56d364" font-family="ui-monospace, monospace" font-size="12">seq 13: canvas_data</text>
  <text x="665" y="106" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">optional new tick</text>

  <rect x="55" y="158" width="355" height="84" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="72" y="182" fill="#ffa657" font-family="ui-monospace, monospace" font-size="12" font-weight="bold">Ignored on Cold Load (tickSeq &lt;= drawSeq)</text>
  <text x="72" y="204" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">seq 11 &lt;= seq 12 -&gt; skipped</text>
  <text x="72" y="224" fill="#8b949e" font-family="ui-monospace, monospace" font-size="12">No canvas-data posted into rev 2</text>

  <rect x="450" y="158" width="365" height="84" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="467" y="182" fill="#56d364" font-family="ui-monospace, monospace" font-size="12" font-weight="bold">Replayed on Cold Load (tickSeq &gt; drawSeq)</text>
  <text x="467" y="204" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">seq 13 &gt; seq 12 -&gt; dispatched</text>
  <text x="467" y="224" fill="#8b949e" font-family="ui-monospace, monospace" font-size="12">Re-selection clears old payload if absent</text>
</svg>

---

## Chosen Design

The fix updates `packages/app/ui/core/src/canvas-actions.js`, `packages/app/ui/core/src/controller.js`, and `packages/app/ui/core/src/reducer.js`. No SDK, server, or storage code changes.

### 1. Cold-Load Filtering in `ensureCanvasSnapshot`

1. Before awaiting transport calls, record each existing slot entry (`beforeBySlot`) so re-selection can detect whether live updates arrived during the fetch.
2. Fetch `session.canvas_updated` rows and keep the highest `rev` per slot in `bySlot`.
3. Dispatch `canvas/snapshot` per slot, attaching optional `eventSeq` when `top.seq` is a finite positive number.
4. Fetch `session.canvas_data` rows and skip any row where both `drawSeq = Number(bySlot.get(slot)?.seq)` and `tickSeq = Number(row?.seq)` are finite positive numbers with `tickSeq <= drawSeq`.
5. Keep the highest `dataRev` among remaining rows per slot in `tickBySlot` and dispatch `canvas/data` with optional `eventSeq`.
6. For any drawn slot absent from `tickBySlot`, compare `beforeBySlot` to current state. If `dataPayload` stayed unchanged while the draw advanced, dispatch `canvas/snapshot` with `clearData: true`.

### 2. Durable Draw-Boundary State in `reducer.js`

Each slot entry in `state.canvas.bySessionId[key]` tracks two optional internal sequence numbers: `drawEventSeq` and `dataEventSeq`.

| Reducer Action | Condition | State Update |
|---|---|---|
| `canvas/updated` | `rev > existing.latestRev` | Advance `latestRev` and `drawEventSeq`. Clear `dataPayload` and `dataPatch` if `dataEventSeq <= eventSeq` or if no live plane tick (`planeSeq === 0`) and no newer `dataEventSeq` exists. |
| `canvas/updated` | `rev === existing.latestRev && eventSeq > drawEventSeq` | Advance `drawEventSeq` and apply the same clear rule while keeping existing metadata unchanged. Handles a redraw seeded by `canvas/seed` before the durable event arrived. |
| `canvas/snapshot` | `existing.latestRev <= rev` | Advance `drawEventSeq`. Clear `dataPayload`, `dataPatch`, and `dataEventSeq` if `clearData === true`, or `dataEventSeq <= eventSeq`, or (`rev > existingRev` with `planeSeq === 0` and no newer `dataEventSeq`). |
| `canvas/data` | `durable && eventSeq > 0 && drawEventSeq > 0 && eventSeq <= drawEventSeq` | Return `state` unchanged. Ignore pre-redraw ticks and do not light the unseen badge. |
| `canvas/data` | Tick accepted | Set `dataEventSeq = eventSeq` for durable ticks with `seq`, or `0` for transient plane ticks. |
| `canvas/data` | Duplicate plane copy (`existing.planeSeq === planeSeq`) | Record `dataEventSeq` alongside `durableDataRev` without changing `dataPayload`. |
| `canvas/planeDocument` | `seq > 0` | Reset `planeSeq: 0`, `planeDocSeq: seq`, `dataEventSeq: 0`, `dataPayload: null`, `dataPatch: null`. |

---

## Worked Examples

### Example 1: Issue 194 Fresh Cold Load

1. Agent draws slot 1 (`rev: 1, seq: 10`), ticks `{ rows: 7 }` (`dataRev: 1, seq: 11`), and redraws slot 1 (`rev: 2, seq: 12`).
2. User opens the session on a fresh portal load.
3. `ensureCanvasSnapshot` sets `bySlot.get(1)` to `{ seq: 12, data: { rev: 2 } }` and dispatches `canvas/snapshot` (`eventSeq: 12`).
4. `ensureCanvasSnapshot` reads `dataRows`, sees `seq 11 <= seq 12`, and skips the tick.
5. `selectCanvasView` returns `latestRev: 2`, `latestDataRev: 0`, and `dataPayload: null`.
6. `CanvasFrame` skips `postMessage("canvas-data")` because `dataPayload === null`. The new page starts empty, matching the share link.

### Example 2: Re-Selection After Redraw While Switched Away

1. User views session `s1` at `rev: 1` (`drawEventSeq: 10`) with live plane tick `planeSeq: 2`, `dataPayload: { rows: 7 }`.
2. User switches to `s2`. While away, `s1` redraws `rev: 2` (`seq: 12`) with no tick. A background `canvas/seed` may even raise `latestRev` to `2`.
3. User switches back to `s1`. `selectSession` dispatches `canvas/snapshotInvalidate` and calls `ensureCanvasSnapshot("s1")`.
4. `ensureCanvasSnapshot` captures `beforeBySlot` (`drawEventSeq: 10`, `planeSeq: 2`, `dataPayload: { rows: 7 }`).
5. `bySlot.get(1)` has `seq: 12`; `tickBySlot` is empty after filtering `seq 11 <= 12`.
6. Because `drawSeq (12) > before.drawEventSeq (10)` and no live tick arrived during the fetch, `ensureCanvasSnapshot` dispatches `canvas/snapshot` with `clearData: true`.
7. `dataPayload` resets to `null`. `CanvasFrame` promotes `rev: 2` without injecting `{ rows: 7 }`.

### Example 3: Fast Plane Tick Racing Delayed Durable `canvas_updated`

1. User watches `s1` at `rev: 1` (`drawEventSeq: 10`).
2. Agent redraws `rev: 2` (`seq: 12`, `canvas_live.seq: 3`) and immediately ticks `{ fresh: true }` (`seq: 13`, `canvas_live.seq: 4`).
3. Fast `pg_notify` delivers `canvas/planeDocument` (`seq: 3`), clearing `dataPayload` and `dataEventSeq: 0`.
4. Fast `pg_notify` delivers `canvas/data` (`planeSeq: 4`, `durable: false`, `payload: { fresh: true }`), setting `planeSeq: 4` and `dataEventSeq: 0`.
5. Delayed durable `session.canvas_updated` (`rev: 2`, `seq: 12`) arrives.
6. In `canvas/updated`, `existing.dataEventSeq` is `0` and `existing.planeSeq` is `4 > 0`, so `clearStaleData` is `false`. `{ fresh: true }` stays intact.

---

## Rejected Alternatives

| Alternative | Reason Rejected |
|---|---|
| Read `getCanvasLive` during `ensureCanvasSnapshot` | Adds an extra HTTP round-trip, breaks transports without `getCanvasLive`, breaks existing tests asserting exact `getSessionEventsBefore` call sequences, and fails after `UNLOGGED` table truncation on failover. |
| Blindly clear `dataPayload` on every `canvas/updated` and `canvas/seed` | Races with the fast `pg_notify` canvas plane; a delayed durable `canvas_updated` or `canvas/seed` would wipe a fresh tick already delivered for the new revision. |
| Add `docRev` to `session.canvas_data` payloads | Does not fix historical sessions already stored in `session_events` and alters event payload fields unnecessarily. |
| Reset `dataRev` to `1` on every redraw | Breaks monotonic `latestDataRev` and `lastViewedDataRev` badge tracking in `selectors.js` and persisted user preferences. |

---

## Compatibility and Risks

- **Seq-less synthetic fixtures:** When either `draw.seq` or `tick.seq` is missing or non-positive, the sequence filter does not reject the tick. Existing unit tests without `seq` continue to pass unchanged.
- **Multi-slot window eviction:** If a slot's draw fell older than the `6 * CANVAS_SLOT_MAX` draw window, `bySlot.get(slot)` is absent. Its recent tick stays preserved.
- **No external surface changes:** SDK exports, Web API routes, MCP tools, event schemas, CMS tables, and persisted preferences remain identical.
- **Low residual risk:** Suppose a plane doc ping drops while a user stays attached and a plane-only tick sits in state. `canvas/updated` keeps that plane tick so it cannot wipe a racing post-redraw tick. Re-selecting or reconnecting heals via `ensureCanvasSnapshot` or `canvas-live-mirror`.

---

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `upsertCanvasLiveDoc` resets `canvas_live.payload` to `'{}'::jsonb` | `microsoft/PilotSwarm` | `packages/sdk/src/cms.ts:3054-3075` | `f7e250c36` |
| `drawCanvas` and `updateCanvas` serialize on `enqueueCanvasWrite` | `microsoft/PilotSwarm` | `packages/sdk/src/canvas-operations.ts:442-682` | `f7e250c36` |
| `cms_record_events` inserts monotonic `seq` rows into `session_events` | `microsoft/PilotSwarm` | `packages/sdk/src/cms-migrations.ts:3299-3314` | `f7e250c36` |
| Cold-load snapshot replays ticks without draw-order check | `microsoft/PilotSwarm` | `packages/app/ui/core/src/controller.js:8118-8190` | `f7e250c36` |
| Reducer preserves `dataPayload` across `canvas/updated` and `canvas/snapshot` | `microsoft/PilotSwarm` | `packages/app/ui/core/src/reducer.js:5289-5449` | `f7e250c36` |
| `CanvasFrame` skips `canvas-data` postMessage when `dataPayload === null` | `microsoft/PilotSwarm` | `packages/app/ui/react/src/web-app.js:10076-10090` | `f7e250c36` |
| Share link reads `canvas_live` via `/api/canvas-share/live` | `microsoft/PilotSwarm` | `packages/app/web/src/App.jsx:877-887` | `f7e250c36` |
| Share-link backend returns `canvas_live` row | `microsoft/PilotSwarm` | `packages/app/web/runtime.js:2125-2135` | `f7e250c36` |
