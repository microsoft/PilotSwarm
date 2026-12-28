# Issue 623 Design Specification: Keep Session Folders Across Repeated Adoption Records

**Status:** Proposed
**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Owner:** `@affandar`

## (a) Summary

In a long-running session with personal or path-loaded agents or skills, the portal Workspace tab can go blank. Canvas file calls then fail with `the session has no folder "home"`. This fix reloads all adoption fields, checks personal and loaded items for emptiness, and reads each workspace event type separately.

## (b) Background

A worker records workspace folders, defaults, hold state, and adopted agents or skills as session events. The portal Workspace tab and canvas file calls read the session's current folders from those events.

| Name | Role |
|---|---|
| `session.workspace_changed`, `session.workspace_opened`, `session.workspace_defaults` | Folder events that record the working folder, extra folders, paths, and default folders such as `home`. |
| `session.workspace_adopted` | Event that records adopted repo, personal (`personal`), and path-loaded (`loaded`) agents and skills. |
| `noteWorkspaceAdoption` | Worker helper that compares the turn's adoption report with the last recorded event before writing a new one. |
| `sameAdoption` | Comparator that checks whether two adoption reports match across repo, skipped, personal, and loaded items. |
| `getSessionWorkspace` | Management reader that builds the workspace view used by the portal and every canvas file call. |

## (c) Repro

A user keeps one personal agent, `summarizer`, in their home folder and works in a repo that has one repo agent, `reviewer`. Different workers open the session over several days.

| Step | What happens | Recorded events and view |
|---|---|---|
| 1 | Turn 1 starts on worker A. The session records its working folder, `home` default, and adoption report (`agents: ["reviewer"]`, `personal: { agents: ["summarizer"], skills: [] }`). | 1 `changed`, 1 `defaults`, 1 `adopted`. View lists working folder and `home`. |
| 2 | Turn 2 opens cold on worker B. Nothing changed. `noteWorkspaceAdoption` loads the last `adopted` event without `personal`. | `sameAdoption` returns `false`. Worker B writes a second `adopted` event and adds a duplicate change note. |
| 3 | Step 2 repeats across 199 more cold worker reopens. | 201 `adopted` events now sit after `changed` and `defaults`. |
| 4 | A canvas calls read on `home/notes.md`. `getSessionWorkspace` reads the newest 200 rows across all six workspace event types. | All 200 rows are `session.workspace_adopted`. `changed` and `defaults` fall outside the window. |

**Observed result:** The Workspace tab shows no folders, and the canvas file call fails with `the session has no folder "home"`. The agent still sees its folders on disk, and no files are lost.

## (d) Why it happens

Two independent faults combine in long-running sessions, and one related defect affects sessions with only personal or loaded items.

1. **Dropped fields on reload.** When a cold worker reads the newest `session.workspace_adopted` event, `noteWorkspaceAdoption` copies only `agents`, `skills`, and `skipped`. It omits `personal` and `loaded`. Because `sameAdoption` compares all five parts, every cold reopen sees a mismatch, writes a new event, and emits `"Your own agents changed: added summarizer, removed none."`.
2. **PostgreSQL JSONB key order in `skipped`.** `sameAdoption` compares reports by calling `JSON.stringify` directly on `skipped` objects. JavaScript builds `{ kind, file, reason }`, while PostgreSQL `JSONB` returns `{ file, kind, reason }`. Any session with a skipped item also fails `sameAdoption` on cold reopen.
3. **Shared 200-event window across six types.** `getSessionWorkspace` runs one `getSessionEventsBefore` call with `limit = 200` and all six workspace event types. Once 200 events of one type land after the folder events, the folder events drop out of the window.
4. **Question E.1 (`empty` check misses personal-only and loaded-only sessions).** Yes. In `noteWorkspaceAdoption`, `empty` checks only `report.agents`, `report.skills`, and `report.skipped`. When a session has no repo items and no skips, only `personal` or `loaded` items, `previous === null && empty` is `true`. The session never writes its first `session.workspace_adopted` event and never delivers its first adoption note, nor any later add or remove note. The fix touches the same three lines of `noteWorkspaceAdoption`, so this change fixes it directly.

| Fault | Exact location | Behavior on base |
|---|---|---|
| Dropped `personal` and `loaded` | `packages/sdk/src/session-proxy.ts` (`noteWorkspaceAdoption`) | Rebuilds `previous` with only `agents`, `skills`, and `skipped`. |
| Incomplete `empty` test (E.1) | `packages/sdk/src/session-proxy.ts` (`noteWorkspaceAdoption`) | Treats personal-only and loaded-only reports as empty when `previous === null`. |
| Key-order-sensitive `JSON.stringify` | `packages/sdk/src/workspace-repo-agents.ts` (`sameAdoption`) | Serializes raw objects, which mismatches after `JSONB` key sorting. |
| Shared 6-type window | `packages/sdk/src/management-client.ts` (`getSessionWorkspace`) | Queries all six event types together with `WINDOW = 200`. |

## (e) The fix

Read `personal` and `loaded` when rebuilding `previous`, include both in `empty`, and compare canonical field tuples in `sameAdoption`. In `getSessionWorkspace`, query each of the six workspace event types with its own bounded `getSessionEventsBefore` call. Then merge and sort `changed` and `opened` by `seq` before replaying paths.

### Same repro with the fix

| Step | What happens | Recorded events and view |
|---|---|---|
| 1 | Turn 1 starts on worker A and records `changed`, `defaults`, and `adopted` with `personal.agents: ["summarizer"]`. | 1 `changed`, 1 `defaults`, 1 `adopted`. View lists working folder and `home`. |
| 2 | **Differs:** Turn 2 opens cold on worker B. `noteWorkspaceAdoption` loads `previous` with `personal` and `loaded`. `sameAdoption` returns `true`. | No new `adopted` event. No duplicate change note. |
| 3 | Even in a pre-existing session that already holds 250 `adopted` events after `changed` and `defaults`, a canvas reads `home/notes.md`. | `getSessionWorkspace` reads `changed` (limit 200), `opened` (limit 200), and each of the other four types (limit 1). |
| 4 | **Differs:** `changed` and `defaults` are returned by their own queries, unaffected by the 250 `adopted` events. | View returns working folder, `home`, paths, `revision`, `turnRevision`, and `held` intact. Canvas read succeeds. |

### Second path: session with only a personal agent (E.1)

| Step | What happens | Recorded events and view |
|---|---|---|
| 1 | Turn 1 starts in the user's own folder with personal agent `summarizer` and no repo agents. | **Differs:** `empty` is `false`. Worker records 1 `adopted` event and delivers `"Your own agents available through the task tool: summarizer."`. |
| 2 | Turn 2 opens cold on worker B with no change. | `sameAdoption` returns `true`. Zero new events and zero notes. |
| 3 | User removes `summarizer`, and Turn 3 runs. | `sameAdoption` returns `false`. Worker records 1 `adopted` event and delivers `"Your own agents changed: added none, removed summarizer."`. |

## (f) What the fix does not cover

### 1. Bounded single-type windows above 200 folder events

`getSessionWorkspace` keeps a 200-event window per folder-history type (`session.workspace_changed` and `session.workspace_opened`) so every canvas file call stays bounded.

- **Over 200 consecutive `session.workspace_changed` events with `path: null` and no turn:** Suppose a caller edits extra folders 250 times via API without running a turn. `workspace`, `revision`, `defaults`, `adopted`, `held`, and `turnRevision` (via its 1-row fallback before `turnSeq`) all stay exact. An unchanged working folder's path reported only before the newest 200 changes falls outside the window until a turn records `session.workspace_opened`.
- **Over 200 `session.workspace_opened` events for stale or partial revisions:** Normally every `session.workspace_opened` carries the full current `path` and `extraPaths`. Thus 250 opened events preserve paths. Synthetic events that omit `path` can still push an older path-bearing `opened` event past 200 rows.
- **Over 200 queued `user.message` events while held:** `heldPrompts` retains its existing 200-event cap.

### 2. Question E.2: Other readers using a bounded window over multiple event types

These repository readers share one bounded window across several event types. One type can push another out of the window. Per scope, none are modified in this change.

| Reader | Event types and limit | What can be pushed out |
|---|---|---|
| Owner file-change note (`session-proxy.ts`) | `session.workspace_files_changed` and `session.workspace_files_noted`, limit `200` | 200+ file-change events push out the latest `workspace_files_noted` marker, breaking retry deduplication (`again`) and `fromSeq`. |
| Outbox receipt recheck (`controller.js`) | `user.message`, `system.message`, `pending_messages.cancelled`, limit `50` | 50+ `system.message` events push out a `user.message` or cancellation receipt, leaving an outbox entry unreconciled. |
| Transcript archive scan (`regen-worker.ts`) | `user.message`, `assistant.message`, `system.message`, limit `10000` (proc clamps to `1000`) | 1000+ `system.message` or `assistant.message` rows push earlier `user.message` rows out of the single backward scan. |
| Regen closure tail (`regen-worker.ts`) | `user.message`, `assistant.message`, limit `40` | 40 consecutive `assistant.message` rows push the latest `user.message` out of the tail slice (opening 10 messages are fetched separately). |
| Session title summarizer (`session-proxy.ts`) | Unfiltered `getSessionEvents(..., 50)` across all event types, limit `50` | 50 tool, usage, or workspace events push `user.message` and `assistant.message` out of the window. |

Two other multi-type callers are safe. `computeSessionFootprint` (`footprint.ts`, `REGEN_PROGRESS_EVENTS`, limit `1`) asks for the newest state among four ordered lifecycle events. Chat history scrolling (`controller.js`) pages backward with a cursor. Single-type canvas fallbacks (`canvas-support.ts`, `canvas-operations.ts`, `controller.js`, limit `60`) share one type across up to 10 slots, which is a separate multi-slot pattern.

## (g) Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Raise the shared `WINDOW` from `200` to `1000` | Delays failure until 1000 events and makes every canvas file call transfer up to 1000 rows. |
| Share one `200` window for `[changed, opened]` plus four `LIMIT 1` reads | Fails isolation: 250 `session.workspace_opened` events still push out `session.workspace_changed`. |
| Add a new SQL stored procedure combining all reads in one round-trip | Requires a SQL migration and new catalog API, both ruled out for a minimal compatible fix. |
| Page backward without bound in `getSessionWorkspace` | Risks unbounded DB queries on every canvas file call for pathological histories. |

## (h) Compatibility, cost, and risks

### Read cost and PostgreSQL index usage

All reads call the existing `cms_get_session_events_before(session_id, before_seq, limit, event_types)` procedure. No SQL migration or index change is needed.

| Phase | Unconditional reads (`Promise.all`) | Max rows (unconditional) | Conditional reads | Indexes used on PostgreSQL |
|---|---|---|---|---|
| **Before** | 2 calls: `[6 workspace types]` (limit 200) + `session.turn_started` (limit 1) | 201 rows | `workspace_changed` before `turnSeq` (limit 1) if `fetched.length >= 200`; `user.message` (limit 200) if `held` | `Bitmap Index Scan` on `idx_<schema>_events_session_type_seq` + Top-N sort for the 6-type call; index scan on `idx_<schema>_events_session_type_seq` for `turn_started`. |
| **After** | 7 calls: `workspace_changed` (200), `workspace_opened` (200), `workspace_unavailable` (1), `workspace_available` (1), `workspace_adopted` (1), `workspace_defaults` (1), `turn_started` (1) | 405 rows (typical session: 4 to 8 rows) | `workspace_changed` before `turnSeq` (limit 1) if `changedEvents.length >= 200`; `user.message` (limit 200) if `held` | `Index Scan` on `idx_<schema>_events_session_type_seq (session_id, event_type, seq)` for low-count types; `idx_<schema>_events_session_type_seq` or backward scan on `idx_<schema>_events_session_seq` / `session_events_pkey` for high-count `LIMIT 1` types. |

On a session polluted with 250 `session.workspace_adopted` events, the total rows transferred drops from 201 rows to 5 rows (`1 changed`, `1 opened`, `1 defaults`, `1 adopted`, `1 turn_started`).

### Ordering and >200 folder events of one type

Four invariants hold after splitting the reads:

1. **No cross-type eviction:** 250 events of any one of the six workspace types never evict any other type.
2. **Exact path replay order:** `changedEvents` and `openedEvents` are concatenated and sorted ascending by `Number(e.seq)` before the path loop runs. An `opened` event for revision 1 still runs before a `changed` event for revision 2.
3. **`turnRevision` fallback guard:** The fallback checks `changedEvents.length >= WINDOW`, not the merged count. Over 200 `changed` events after `lastTurn` still recover the pre-turn revision in one `LIMIT 1` query.
4. **Safe truncation boundary:** Suppose over 200 `changed` events evict revision 1's `changed` event while revision 1's `opened` event remains. Sorting by `seq` places that `opened` event before the first retained `changed` event (`currentRecord === null`). The loop skips it instead of applying it to a newer revision.

### Compatibility and portability

- No public API, event schema, `SessionWorkspaceView` shape, SQL migration, or orchestration version changes.
- Diff is isolated to `noteWorkspaceAdoption`, `sameAdoption`, and the top fetch block of `getSessionWorkspace` so it carries over cleanly by hand into the upcoming tool-sandbox refactor.
- **What this adds:** None. No new fields, values, flags, exports, events, or stored columns.

## (i) Rules relaxed for this change

None.

## Source References

| Claim | Repo | File and line | Commit |
|---|---|---|---|
| `noteWorkspaceAdoption` omits `personal`/`loaded` and checks `empty` on 3 fields | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:2025-2060` | `25f8b38983` |
| `sameAdoption` compares 5 parts via raw `JSON.stringify` | `microsoft/PilotSwarm` | `packages/sdk/src/workspace-repo-agents.ts:240-243` | `25f8b38983` |
| `resolveWorkspaceAdoption` builds `personal`, `loaded`, and `skipped` | `microsoft/PilotSwarm` | `packages/sdk/src/workspace-repo-agents.ts:412-456` | `25f8b38983` |
| `getSessionWorkspace` shared 6-type 200-event window and path loop | `microsoft/PilotSwarm` | `packages/sdk/src/management-client.ts:3254-3360` | `25f8b38983` |
| `idx_<schema>_events_session_type_seq` and `cms_get_session_events_before` | `microsoft/PilotSwarm` | `packages/sdk/src/cms-migrations.ts:7415-7463` | `25f8b38983` |
| E.2: Owner file-change note shared 200-event window | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:3215-3220` | `25f8b38983` |
| E.2: Outbox receipt recheck shared 50-event window | `microsoft/PilotSwarm` | `packages/app/ui/core/src/controller.js:2613-2618` | `25f8b38983` |
| E.2: Transcript archive and closure multi-type windows | `microsoft/PilotSwarm` | `packages/sdk/src/regen-worker.ts:204-206`, `packages/sdk/src/regen-worker.ts:590-592` | `25f8b38983` |
| E.2: Session summarizer unfiltered 50-event window | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:7205` | `25f8b38983` |
| E.2: Footprint latest-of-set regen progress read (safe) | `microsoft/PilotSwarm` | `packages/sdk/src/footprint.ts:320` | `25f8b38983` |
