# Issue 623 Implementation Specification

**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Scope:** Minimal compatible bug fix across three SDK source files, with no refactoring, no renames, and no API changes.

## Ordered Implementation Steps

| Step | File | Function | Change |
|---|---|---|---|
| 1 | `packages/sdk/src/workspace-repo-agents.ts` | `sameAdoption` | Normalize `skipped` entries to `[kind, file, name ?? null, reason, source ?? null]` and non-empty `personal`/`loaded` groups to `[agents, skills]` before `JSON.stringify` so PostgreSQL `JSONB` key order never causes false mismatches. |
| 2 | `packages/sdk/src/session-proxy.ts` | `noteWorkspaceAdoption` | Add `group(value)` returning `{ agents, skills }` when non-empty. Reload `previous.personal` and `previous.loaded`. Include both in `empty`. Abort without caching when lookup throws, and cache only confirmed writes. |
| 3 | `packages/sdk/src/management-client.ts` | `getSessionWorkspace` | Read one `limit 1` cut event across the 8 relevant types to fix `cutSeq = headSeq + 1` (returning early when empty). Run the 7 single-type reads below `cutSeq` in `Promise.all`. |
| 4 | `packages/sdk/src/management-client.ts` | `getSessionWorkspace` | Bound `heldPrompts` by `cutSeq` and guard `turnRevision` with `changedEvents.length >= WINDOW`. Collect needed older `changed` and `opened` pages within `MAX_PATH_PAGES = 5` before running the original path loop once. |

## Detailed Change Rules

### Step 1: `sameAdoption`

- Keep the exact exported signature `sameAdoption(a: WorkspaceAdoptionReport, b: WorkspaceAdoptionReport): boolean`.
- Treat omitted `personal` or `loaded` and `{ agents: [], skills: [] }` identically as `null`.
- Map each `skipped` entry to `[s.kind, s.file, s.name ?? null, s.reason, s.source ?? null]`.

### Step 2: `noteWorkspaceAdoption`

- Keep the exact signature, call site, event type, and recorded payload `{ revision, ...report }`.
- If `getSessionEventsBefore` throws, trace the error and return `undefined` without setting `recordedAdoption`.
- When lookup succeeds with no row, set `previous = null`. When a row exists, rebuild `agents`, `skills`, `skipped`, optional `personal`, and optional `loaded`.
- Check `empty` across all five parts: `agents`, `skills`, `skipped`, `personal`, and `loaded`.
- Cache `session.setRecordedAdoption(report)` and return `adoptionNote(previous, report)` only after `cmsRetryBestEffort` confirms persistence.

### Steps 3 and 4: `getSessionWorkspace`

- Keep `WINDOW = 200`, `MAX_PATH_PAGES = 5`, and the exact `SessionWorkspaceView` return shape.
- Pin `cutSeq = headSeq + 1` from a 1-row read over the 6 workspace types, `session.turn_started`, and `user.message`.
- Pass `beforeSeq = cutSeq` to all 7 parallel component reads and the conditional `user.message` read; pass `beforeSeq = turnSeq` (already `< cutSeq`) to the `turnRevision` fallback.
- Keep the original path-replay loop untouched and run it once after collecting bounded history.
- For each current folder without a retained path after `sinceSeq`, page older `changed` rows only when continuity reaches `changedEvents[0]`. Page older `opened` rows when continuity reaches `changedEvents[0]` or `oldestOpened > sinceSeq`. Stop on progress exhaustion or `MAX_PATH_PAGES`.

## File Ownership

| File | Owned by this change | Existing lines touched (base `25f8b38983`) |
|---|---|---|
| `packages/sdk/src/workspace-repo-agents.ts:240-243` | Yes | `sameAdoption` body only. |
| `packages/sdk/src/session-proxy.ts:2194-2228` | Yes | `noteWorkspaceAdoption` body only. |
| `packages/sdk/src/management-client.ts:3254-3360` | Yes | `getSessionWorkspace` read cut, per-type reads, and bounded path continuity loop. |
| `packages/sdk/test/unit/workspace-issue-623.test.mjs` | Yes (new) | New unit test file; zero existing test lines changed. |
| `packages/sdk/test/local/workspace-issue-623.test.js` | Yes (new) | New local integration test file; zero existing test lines changed. |
