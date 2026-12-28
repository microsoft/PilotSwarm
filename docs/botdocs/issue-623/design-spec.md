# Issue 623 Design Specification: Keep Session Folders Across Repeated Adoption Records

**Status:** Proposed
**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Owner:** `@affandar`

## (a) Summary

In a long-running session with personal or path-loaded agents or skills, the portal Workspace tab can go blank. Canvas file calls then fail with `the session has no folder "home"`. This fix reloads all adoption fields, checks personal and loaded items for emptiness, and reads each workspace event type under one consistent cut.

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

Two independent faults combine in long-running sessions, and related defects affect personal-only, loaded-only, skipped, and transient-error paths.

1. **Dropped fields on reload.** When a cold worker reads the newest `session.workspace_adopted` event, `noteWorkspaceAdoption` copies only `agents`, `skills`, and `skipped`. It omits `personal` and `loaded`. Because `sameAdoption` compares all five parts, every cold reopen sees a mismatch, writes a new event, and emits `"Your own agents changed: added summarizer, removed none."`.
2. **PostgreSQL JSONB key order in `skipped`.** `sameAdoption` compares reports by calling `JSON.stringify` directly on `skipped` objects. JavaScript builds `{ kind, file, reason }`, while PostgreSQL `JSONB` returns `{ file, kind, reason }`. Any session with a skipped item also fails `sameAdoption` on cold reopen.
3. **Shared 200-event window across six types.** `getSessionWorkspace` runs one `getSessionEventsBefore` call with `limit = 200` and all six workspace event types. Once 200 events of one type land after the folder events, the folder events drop out of the window.
4. **Question E.1 (`empty` check misses personal-only and loaded-only sessions).** Yes. In `noteWorkspaceAdoption`, `empty` checks only `report.agents`, `report.skills`, and `report.skipped`. When a session has no repo items and no skips, only `personal` or `loaded` items, `previous === null && empty` is `true`. The session never writes its first `session.workspace_adopted` event and never delivers its first adoption note, nor any later add or remove note. The fix touches the same lines of `noteWorkspaceAdoption`, so this change fixes it directly.
5. **Best-effort lookup and write caching.** Treating a failed catalog lookup as `[]` made a transient read error look like first adoption. Caching `report` after a failed write prevented a warm retry.

| Fault | Exact location | Behavior on base |
|---|---|---|
| Dropped `personal` and `loaded` | `packages/sdk/src/session-proxy.ts` (`noteWorkspaceAdoption`) | Rebuilds `previous` with only `agents`, `skills`, and `skipped`. |
| Incomplete `empty` test (E.1) | `packages/sdk/src/session-proxy.ts` (`noteWorkspaceAdoption`) | Treats personal-only and loaded-only reports as empty when `previous === null`. |
| Lookup/write error conflation | `packages/sdk/src/session-proxy.ts` (`noteWorkspaceAdoption`) | Turns a failed read into `null` and caches failed writes. |
| Key-order-sensitive `JSON.stringify` | `packages/sdk/src/workspace-repo-agents.ts` (`sameAdoption`) | Serializes raw objects, which mismatches after `JSONB` key sorting. |
| Shared 6-type window | `packages/sdk/src/management-client.ts` (`getSessionWorkspace`) | Queries all six event types together with `WINDOW = 200`. |

## (e) The fix

In `noteWorkspaceAdoption`, reload `personal` and `loaded`, check both in `empty`, abort without caching when the lookup throws, and cache only confirmed writes. In `sameAdoption`, compare canonical field tuples. In `getSessionWorkspace`, first read one upper-bound event cut (`cutSeq`). Query each workspace type and dependent read below `cutSeq`. Merge and sort `changed` and `opened` by `seq`. Page backward within a strict cap when a kept folder still lacks a path.

### Same repro with the fix

| Step | What happens | Recorded events and view |
|---|---|---|
| 1 | Turn 1 starts on worker A and records `changed`, `defaults`, and `adopted` with `personal.agents: ["summarizer"]`. | 1 `changed`, 1 `defaults`, 1 `adopted`. View lists working folder and `home`. |
| 2 | **Differs:** Turn 2 opens cold on worker B. `noteWorkspaceAdoption` loads `previous` with `personal` and `loaded`. `sameAdoption` returns `true`. | No new `adopted` event. No duplicate change note. |
| 3 | Even in a pre-existing session with 250 `adopted` events after `changed` and `defaults`, a canvas reads `home/notes.md`. | `getSessionWorkspace` takes one `cutSeq` and reads each type below `cutSeq`. |
| 4 | **Differs:** `changed` and `defaults` are returned by their own queries, unaffected by the 250 `adopted` events. | View returns working folder, `home`, paths, `revision`, `turnRevision`, and `held` intact. Canvas read succeeds. |

### Second path: session with only a personal agent or path-loaded skill (E.1)

| Step | What happens | Recorded events and view |
|---|---|---|
| 1 | Turn 1 starts with only personal agent `summarizer` (or applies only path-loaded skill `custom-skill`), with no repo items or skips. | **Differs:** `empty` is `false`. Worker records 1 `adopted` event and delivers the initial availability note. |
| 2 | Turn 2 opens cold on worker B with no change. | `sameAdoption` returns `true`. Zero new events and zero notes. |
| 3 | User removes `summarizer`, and Turn 3 runs. | `sameAdoption` returns `false`. Worker records 1 `adopted` event and delivers `"Your own agents changed: added none, removed summarizer."`. |

## (f) What the fix does not cover

### 1. Bounded windows above 1,000 consecutive sparse folder events

`getSessionWorkspace` caps backward path-continuity paging at `MAX_PATH_PAGES = 5` pages of `WINDOW = 200` events. That bounds path reads to `1000` `changed` and `1000` `opened` rows.

- **Over 1,000 consecutive sparse `session.workspace_changed` events with `path: null` and no turn:** Suppose a caller edits extra folders 1,200 times via API without running a turn. `workspace`, `revision`, `defaults`, `adopted`, `held`, and `turnRevision` (via its 1-row fallback before `turnSeq`) all stay exact. An unchanged folder's path reported more than 1,000 changes ago falls outside the 5-page cap until a turn records `session.workspace_opened`.
- **Over 1,000 `session.workspace_opened` events omitting `path`:** Normally every `session.workspace_opened` carries the full current `path` and `extraPaths`. Synthetic events omitting `path` past 1,000 rows exceed the 5-page cap.
- **Over 200 queued `user.message` events while held:** `heldPrompts` retains its existing 200-event cap (now bounded by `cutSeq`).

### 2. Question E.2: Other readers using a bounded window over multiple event types

These repository readers share one bounded window across several event types. One type can push another out of the window. Per scope, none are modified in this change.

| Reader | Event types and limit | What can be pushed out |
|---|---|---|
| Owner file-change note (`session-proxy.ts`) | `session.workspace_files_changed` and `session.workspace_files_noted`, limit `200` | 200+ file-change events push out the latest `workspace_files_noted` marker, breaking retry deduplication (`again`) and `fromSeq`. |
| Outbox receipt recheck (`controller.js`) | `user.message`, `system.message`, `pending_messages.cancelled`, limit `50` | 50+ `system.message` events push out a `user.message` or cancellation receipt, leaving an outbox entry unreconciled. |
| Transcript archive scan (`regen-worker.ts`) | `user.message`, `assistant.message`, `system.message`, limit `10000` (proc clamps to `1000`) | 1000+ `system.message` or `assistant.message` rows push earlier `user.message` rows out of the single backward scan. |
| Regen closure tail (`regen-worker.ts`) | `user.message`, `assistant.message`, limit `40` | 40 consecutive `assistant.message` rows push the latest `user.message` out of the tail slice (opening 10 messages are fetched separately). |
| Session title summarizer (`session-proxy.ts`) | Unfiltered `getSessionEvents(..., 50)` across all event types, limit `50` | 50 tool, usage, or workspace events push `user.message` and `assistant.message` out of the window. |
| Graph searches reader (`management-client.ts`) | Unfiltered `getSessionEvents(..., limit ?? 500)` filtered to `graph.searched` | 500 unrelated events hide every `graph.searched` event. |
| Graph searches inspect tool (`inspect-tools.ts`) | Unfiltered `getSessionEvents(..., args.limit ?? 500)` filtered to `graph.searched` | 500 unrelated events hide every `graph.searched` event. |
| Session dumper tree builder (`session-dumper.ts`) | Unfiltered `getSessionEvents(sessionId)` (single capped page, limit `1000`) | Over 1000 events omit earlier conversation and lifecycle events from the rendered dump. |

Two other multi-type callers are safe. `computeSessionFootprint` (`footprint.ts`, `REGEN_PROGRESS_EVENTS`, limit `1`) asks for the newest state among four ordered lifecycle events. Chat history scrolling (`controller.js`) pages backward with a cursor.

## (g) Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Raise the shared `WINDOW` from `200` to `1000` | Delays failure until 1000 events and makes every canvas file call transfer up to 1000 rows. |
| Share one `200` window for `[changed, opened]` plus four `LIMIT 1` reads | Fails isolation: 250 `session.workspace_opened` events still push out `session.workspace_changed`. |
| Run independent per-type reads with `Number.MAX_SAFE_INTEGER` and no cut | Concurrent writes between pool queries can mix revision 1's folder with revision 2's hold error. |
| Add a new SQL stored procedure combining all reads in one round-trip | Requires a SQL migration and new catalog API, both ruled out for a minimal compatible fix. |
| Page backward without bound in `getSessionWorkspace` | Risks unbounded DB queries on every canvas file call for pathological histories. |

## (h) Compatibility, cost, and risks

### Read cost and PostgreSQL index usage

All reads call the existing `cms_get_session_events_before(session_id, before_seq, limit, event_types)` procedure. No SQL migration or index change is needed.

| Phase | Unconditional reads | Max rows (unconditional) | Conditional reads | Indexes used on PostgreSQL |
|---|---|---|---|---|
| **Before** | 2 parallel calls: `[6 workspace types]` (limit 200) + `session.turn_started` (limit 1) | 201 rows | `workspace_changed` before `turnSeq` (limit 1) if `fetched.length >= 200`; `user.message` (limit 200) if `held` | `Bitmap Index Scan` on `idx_<schema>_events_session_type_seq` + Top-N sort for the 6-type call; index scan on `idx_<schema>_events_session_type_seq` for `turn_started`. |
| **After** | 1 cut call (`limit 1`, 8 types; returns early if empty) + 7 parallel single-type calls at `beforeSeq = cutSeq`: `workspace_changed` (200), `workspace_opened` (200), `workspace_unavailable` (1), `workspace_available` (1), `workspace_adopted` (1), `workspace_defaults` (1), `turn_started` (1) | 406 rows (typical session: 5 to 9 rows; empty session: 0 rows in 1 call) | `workspace_changed` before `turnSeq` (limit 1) if `changedEvents.length >= 200`; bounded backward path pages (up to 4 extra `limit 200` pages per truncated folder stream when an unbroken folder lacks a path); `user.message` (limit 200, `beforeSeq = cutSeq`) if `held` | `Index Scan` on `idx_<schema>_events_session_type_seq (session_id, event_type, seq)` for low-count types; `idx_<schema>_events_session_type_seq` or backward scan on `idx_<schema>_events_session_seq` / `session_events_pkey` for the cut call and high-count `LIMIT 1` types. |

Take a session with 250 `session.workspace_adopted` events and one turn. Before the fix, it transferred **202 rows** (`200` mixed, `1` `turn_started`, `1` pre-turn `workspace_changed` fallback). After the fix, it transfers **6 rows** (`1` cut, `1` `changed`, `1` `opened`, `1` `defaults`, `1` `adopted`, `1` `turn_started`) with zero fallbacks.

### Ordering, consistency, and >200 folder events of one type

Five invariants hold after the fix:

1. **Consistent event prefix:** One `LIMIT 1` cut read pins `cutSeq = headSeq + 1`. Every component read and dependent read uses `beforeSeq <= cutSeq`, so concurrent writes cannot mix revision 1 with revision 2's hold error.
2. **No cross-type eviction:** 250 events of any one of the six workspace types never evict any other type.
3. **Exact path replay order:** `changedEvents` and `openedEvents` are collected first, then merged and sorted ascending by `Number(e.seq)` for one pass of the original path loop.
4. **`turnRevision` fallback guard:** The fallback checks `changedEvents.length >= WINDOW`, so >200 `changed` events after `lastTurn` still recover the pre-turn revision in one `LIMIT 1` query.
5. **Bounded continuity on >200 sparse folder events:** Before the path loop runs, each missing folder finds its latest contiguous `sinceSeq` in `changedEvents`. Older `changed` pages run only if continuity reaches `changedEvents[0]`. Older `opened` pages run only if continuity reaches `changedEvents[0]` or `oldestOpened > sinceSeq`, recovering post-move openings without leaking pre-move ones.

### What this adds

- **Public API, fields, values, flags, exports, events, and stored columns:** None.
- **Unconditional reads in `getSessionWorkspace`:** Replaces 2 calls (`[6 types]` limit `200`, `turn_started` limit `1`) with 1 cut call (`limit 1`) plus 7 single-type calls below `cutSeq`. The 7 calls use limit `200` for `changed` and `opened`, and limit `1` for `unavailable`, `available`, `adopted`, `defaults`, and `turn_started`. Net change: **+6 unconditional calls** on non-empty sessions, or **-1** on empty sessions.
- **Conditional reads in `getSessionWorkspace`:** Keeps the `turnRevision` fallback (`limit 1`) and `heldPrompts` read (`user.message` limit `200`, bounded by `cutSeq`). Adds bounded backward path paging: at most 4 extra `limit 200` calls per truncated `changed` or `opened` stream. Worst case across all conditional reads is 18 calls (2,207 rows); normal sessions under 200 folder events run 0 conditional path pages.

### Compatibility and portability

- No public API, event schema, `SessionWorkspaceView` shape, SQL migration, or orchestration version changes.
- Diff stays localized to `noteWorkspaceAdoption`, `sameAdoption`, and `getSessionWorkspace` so it carries over cleanly by hand into the upcoming tool-sandbox refactor.

## (i) Rules relaxed for this change

None.

## Source References

| Claim | Repo | File and line | Commit |
|---|---|---|---|
| `noteWorkspaceAdoption` omits `personal`/`loaded`, checks `empty` on 3 fields, swallows lookup errors | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:2194-2228` | `25f8b38983` |
| `sameAdoption` compares 5 parts via raw `JSON.stringify` | `microsoft/PilotSwarm` | `packages/sdk/src/workspace-repo-agents.ts:240-243` | `25f8b38983` |
| `resolveWorkspaceAdoption` builds `personal`, `loaded`, and `skipped` | `microsoft/PilotSwarm` | `packages/sdk/src/workspace-repo-agents.ts:386-456` | `25f8b38983` |
| `getSessionWorkspace` shared 6-type 200-event window and path loop | `microsoft/PilotSwarm` | `packages/sdk/src/management-client.ts:3254-3360` | `25f8b38983` |
| `idx_<schema>_events_session_type_seq` and `cms_get_session_events_before` | `microsoft/PilotSwarm` | `packages/sdk/src/cms-migrations.ts:7417-7464` | `25f8b38983` |
| E.2: Owner file-change note shared 200-event window | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:3384-3389` | `25f8b38983` |
| E.2: Outbox receipt recheck shared 50-event window | `microsoft/PilotSwarm` | `packages/app/ui/core/src/controller.js:2689-2691` | `25f8b38983` |
| E.2: Transcript archive and closure multi-type windows | `microsoft/PilotSwarm` | `packages/sdk/src/regen-worker.ts:204-206`, `packages/sdk/src/regen-worker.ts:590-592` | `25f8b38983` |
| E.2: Session title summarizer unfiltered 50-event window | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:7474` | `25f8b38983` |
| E.2: `getSessionGraphSearches` unfiltered 500-event window | `microsoft/PilotSwarm` | `packages/sdk/src/management-client.ts:4894-4905` | `25f8b38983` |
| E.2: `read_session_graph_searches` unfiltered 500-event window | `microsoft/PilotSwarm` | `packages/sdk/src/inspect-tools.ts:892-910` | `25f8b38983` |
| E.2: `SessionDumper._buildTree` single capped unfiltered page | `microsoft/PilotSwarm` | `packages/sdk/src/session-dumper.ts:119`, `packages/sdk/src/session-dumper.ts:193` | `25f8b38983` |
| E.2: Footprint latest-of-set regen progress read (safe) | `microsoft/PilotSwarm` | `packages/sdk/src/footprint.ts:320` | `25f8b38983` |
