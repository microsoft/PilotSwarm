# Issue 623 Implementation Specification

**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Scope:** Minimal compatible bug fix across three SDK source files, with no refactoring, no renames, and no API changes.

## Ordered Implementation Steps

| Step | File | Function | Change |
|---|---|---|---|
| 1 | `packages/sdk/src/workspace-repo-agents.ts` | `sameAdoption` | Normalize `skipped` entries to `[kind, file, name ?? null, reason, source ?? null]` and non-empty `personal`/`loaded` groups to `[agents, skills]` before `JSON.stringify` so PostgreSQL `JSONB` key order never causes false mismatches. |
| 2 | `packages/sdk/src/session-proxy.ts` | `noteWorkspaceAdoption` | Add a local `group(value)` helper returning `{ agents, skills }` when non-empty or `undefined` otherwise. Populate `previous.personal` and `previous.loaded` from `latest.data`, and include `!group(report.personal) && !group(report.loaded)` in `empty`. |
| 3 | `packages/sdk/src/management-client.ts` | `getSessionWorkspace` | Replace the single 6-type call with six single-type calls inside `Promise.all`. Read `changed` and `opened` with limit `200`, and read the other four types plus `turn_started` with limit `1`. |
| 4 | `packages/sdk/src/management-client.ts` | `getSessionWorkspace` | Sort `changedEvents` and `openedEvents` by `seq` ascending and merge them for the unchanged path loop. Check `changedEvents.length >= WINDOW` for the `turnRevision` fallback. Read the single-latest types with `latest(rows, type)`. |

## Detailed Change Rules

### Step 1: `sameAdoption`

- Keep the exact exported function signature `sameAdoption(a: WorkspaceAdoptionReport, b: WorkspaceAdoptionReport): boolean`.
- Treat omitted `personal` or `loaded` and `{ agents: [], skills: [] }` identically as `null` in the comparison key.
- Map each `skipped` entry to a fixed-order tuple `[s.kind, s.file, s.name ?? null, s.reason, s.source ?? null]`.

### Step 2: `noteWorkspaceAdoption`

- Keep the exact function signature, call site, event type, and recorded payload `{ revision, ...report }`.
- Reconstruct `previous` from `latest?.data` with `agents`, `skills`, `skipped`, optional `personal`, and optional `loaded`.
- Check `empty` across all five parts: `agents`, `skills`, `skipped`, `personal`, and `loaded`.
- Keep `session.setRecordedAdoption(previous)` when unchanged and `session.setRecordedAdoption(report)` after recording.

### Steps 3 and 4: `getSessionWorkspace`

- Keep `WINDOW = 200` and the exact `SessionWorkspaceView` return shape.
- Do not modify the path-replay loop body (`for (const event of events)`), `held` boundary math, `heldPrompts` read, `adopted` mapping, or `defaults` mapping.
- Filter each result array by its expected `eventType` and sort by `Number(e.seq)` so both real PostgreSQL catalogs and lightweight unit-test mocks behave identically.
- In the `turnRevision` fallback (`if (!before && changedEvents.length >= WINDOW)`), select the newest `session.workspace_changed` row with `Number(e.seq) < turnSeq`.

## File Ownership

| File | Owned by this change | Existing lines touched |
|---|---|---|
| `packages/sdk/src/workspace-repo-agents.ts:240-243` | Yes | `sameAdoption` body only (~8 lines). |
| `packages/sdk/src/session-proxy.ts:2031-2046` | Yes | `noteWorkspaceAdoption` rebuild and `empty` check only (~18 lines). |
| `packages/sdk/src/management-client.ts:3254-3296` | Yes | `getSessionWorkspace` fetch and latest-lookup block only (~30 lines). |
| `packages/sdk/test/unit/workspace-issue-623.test.mjs` | Yes (new) | New unit test file; zero existing test lines changed. |
| `packages/sdk/test/local/workspace-issue-623.test.js` | Yes (new) | New local integration test file; zero existing test lines changed. |
