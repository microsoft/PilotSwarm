# Design Spec — Issue 516: Forward Paging From Sequence 0 in Session Events

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm`
**Upstream main:** `e72cfe00e`
**Issue:** [microsoft/PilotSwarm#516](https://github.com/microsoft/PilotSwarm/issues/516)

---

## Summary

Reading a session's event stream with cursor `0` returns the newest page instead of the first page. Callers reading a multi-page session from the start silently miss older events with no notice. This fix makes cursor `0` return the oldest events first, keeps omitted cursors returning the latest page, and stops catch-up callers sending `0`.

---

## Background

The session catalog stores every durable session event with a strictly increasing sequence number starting at `1`. Clients, the Web API, the UI controller, and the MCP server read event pages through the catalog's forward-paging event read.

| Name | Meaning |
|---|---|
| `cms_get_session_events` | PostgreSQL function (3-arg unfiltered and 4-arg type-filtered overloads) that reads a bounded event page. |
| `after_seq` / `afterSeq` | Optional sequence cursor passed by callers (`p_after_seq` in SQL); omitted or `NULL` asks for the latest page. |
| `lastSeenSeq` / `lastSeq` | Client-side highest event sequence seen so far, initialized to `0` before the first fetch. |
| `get_session_events` | MCP tool that forwards `after_seq`, `limit`, and `event_types` to the management client. |
| `getSessionEvents` | Management client, catalog, and Web API method backed by `cms_get_session_events`. |

---

## Repro

Session `s-516` has `100` persisted events with sequence numbers `1` through `100`. A caller wants to read the entire session from start to finish in pages of `40` events.

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Caller invokes `get_session_events` with `after_seq: 0` and `limit: 40`. | Management client calls `cms_get_session_events('s-516', 0, 40)`. |
| 2 | SQL evaluates `p_after_seq IS NOT NULL AND p_after_seq > 0`. | Expression is `FALSE` because `0 > 0` is false. |
| 3 | SQL takes the `ELSE` branch (`ORDER BY seq DESC LIMIT 40`, then re-sorted `ASC`). | Returns events `61..100` with `latest_seq = 100` (wrong). |
| 4 | Caller requests the next page with `after_seq: 100` and `limit: 40`. | Returns `[]` (`0` events); caller believes the session had only `40` events (wrong). |

**Observed result:** Events `1..60` are silently omitted. Passing `after_seq: 0` behaves identically to omitting `after_seq`, so callers cannot forward-page from the start of a session longer than one page.

---

## Why it happens

Both overloads of `cms_get_session_events` require `p_after_seq > 0` to enter the forward-paging branch. Because `0` fails `p_after_seq > 0`, the database falls through to the `ELSE` branch that fetches the newest `v_limit` rows. Every layer above SQL forwards `0` unchanged without interpreting it, so the MCP tool, SDK management client, and Web API all exhibit the bug.

Three internal callers relied on that fallback by initializing their cursor (`lastSeenSeq` or `lastSeq`) to `0` and sending it on their first fetch. Meanwhile, the context-regeneration worker already passed `0` expecting the oldest opening messages from the start of the session, and silently received the tail instead.

```text
Evidence on origin/main (e72cfe00e):
- packages/sdk/src/cms-migrations.ts:4723-4745 (migration 0013, 3-arg overload)
    IF p_after_seq IS NOT NULL AND p_after_seq > 0 THEN ... ELSE (latest page)
- packages/sdk/src/cms-migrations.ts:7413-7438 (migration 0025, 4-arg overload)
    IF p_after_seq IS NOT NULL AND p_after_seq > 0 THEN ... ELSE (latest page)
- packages/sdk/src/cms.ts:3298-3318
    getSessionEvents passes afterSeq ?? null to the 4-arg overload (when eventTypes is non-empty)
    or the 3-arg overload (when unfiltered).
- packages/sdk/src/web/web-client.ts:431-440
    WebPilotSwarmSession._catchUp passes afterSeq: this.lastSeenSeq (starts at 0).
- packages/sdk/src/client.ts:2041-2045
    PilotSwarmSession._poll passes this.lastSeenSeq (starts at 0).
- packages/app/ui/core/src/controller.js:8623-8626
    PilotSwarmUiController.syncSessionEvents passes Number(existing.lastSeq || 0).
- packages/sdk/src/regen-worker.ts:601-605
    Calls getSessionEvents(sessionId, 0, OPENING_MESSAGE_COUNT, ...) expecting oldest rows first.
```

---

## The fix

Add CMS migration `0110` (`session_events_after_seq_zero`) replacing both overloads of `cms_get_session_events` to test `p_after_seq IS NOT NULL AND p_after_seq >= 0`. Update every internal caller that sends `0` for "no cursor yet" to omit `afterSeq` (`undefined`) instead. Update the MCP tool description, SDK comments, and Web API protocol summary to document `0` versus omitted explicitly.

### Trace 1: Forward paging from sequence 0 on session `s-516` (`100` events, `limit: 40`)

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Caller invokes `get_session_events` with `after_seq: 0` and `limit: 40`. | Management client calls `cms_get_session_events('s-516', 0, 40)`. |
| 2 | **Migration 0110:** SQL evaluates `p_after_seq IS NOT NULL AND p_after_seq >= 0`. | Expression is `TRUE` (`0 >= 0`). |
| 3 | SQL runs `WHERE session_id = 's-516' AND seq > 0 ORDER BY seq ASC LIMIT 40`. | Returns events `1..40` with `latest_seq = 40` (right). |
| 4 | Caller invokes `get_session_events` with `after_seq: 40` and `limit: 40`. | Returns events `41..80` with `latest_seq = 80` (right). |
| 5 | Caller invokes `get_session_events` with `after_seq: 80` and `limit: 40`. | Returns events `81..100` with `latest_seq = 100` (right). |
| 6 | Caller invokes `get_session_events` with `after_seq: 100` and `limit: 40`. | Returns `[]` (`0` events); all `100` events read in order (right). |

### Trace 2: Initial catch-up by `WebPilotSwarmSession`, `PilotSwarmSession`, or `PilotSwarmUiController`

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Client attaches to session `s-516` (`100` events) with initial `lastSeenSeq = 0`. | Cursor is `0` (no events seen yet). |
| 2 | **Caller fix:** Client omits `afterSeq` (`undefined`) because `lastSeenSeq === 0`. | SQL receives `p_after_seq = NULL`. |
| 3 | SQL takes the `ELSE` branch and returns the latest page. | Client receives the newest events and sets `lastSeenSeq = 100` (right). |
| 4 | On reconnect or next wake, `lastSeenSeq` is `100 > 0`. | Client sends `afterSeq: 100` and receives only new events `seq > 100` (right). |

---

## What the fix does not cover

- **Negative `after_seq` values (for example `after_seq: -1`):** SQL checks `p_after_seq >= 0`. Negative values still fall through to the latest-page branch instead of raising an error.
- **Single-call unbounded drain:** Callers reading more than `1000` events still page in chunks up to the SQL clamp (`1000` rows per call). This fix enables forward paging from `0` without raising the row cap.
- **`getSessionEventStats` and `getSessionCompactionStats`:** Those functions already use `p_after_seq IS NULL OR e.seq > p_after_seq` and have no latest-page branch. They are unaffected.
- **Backward paging (`before_seq` / `getSessionEventsBefore`):** Unchanged. Callers walking backward from the newest page continue using `before_seq`.

---

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Keep `0` meaning "latest page" and only update docs | Breaks natural forward-paging intuition (`seq > 0`), forces callers who want start-to-end reads to page backward and reverse, and leaves `regen-worker.ts` broken. |
| Translate `afterSeq === 0` in TypeScript (`cms.ts`) via a separate SQL query | Splits paging logic across SQL and TypeScript, adds an extra query path, and leaves direct SQL callers of `cms_get_session_events` inconsistent. |
| Add a new boolean flag such as `fromStart: true` | Introduces an unnecessary primitive when `afterSeq = 0` versus `afterSeq = undefined` already expresses the exact distinction cleanly. |
| Use `IF p_after_seq IS NOT NULL THEN` without `>= 0` | Lets negative sentinel inputs (such as `-1`) silently switch from latest page to oldest page; keeping `>= 0` scopes the change strictly to `0`. |

---

## Compatibility and risks

Migration `0110` uses `CREATE OR REPLACE FUNCTION` on both existing signatures `(TEXT, BIGINT, INT)` and `(TEXT, BIGINT, INT, TEXT[])` with `RETURNS SETOF session_events`. No table, index, column, or API schema changes. Older builds keep running without SQL errors after the migration.

If migration `0110` runs while an older portal or worker stays online, callers sending `afterSeq = 0` receive the oldest `limit` rows instead of the latest.

| Older caller still sending `0` | What it gets after migration `0110` | User-visible impact during rollout |
|---|---|---|
| `PilotSwarmSession._poll()` | First `200` events (`1..200`), then loops in `200`-row pages until reaching the head. | Replays full history from sequence `1` to live subscribers on first subscribe. |
| `WebPilotSwarmSession._catchUp()` | First `200` events (`1..200`), dispatched to handlers as new and advancing `lastSeenSeq` to `200`. | External apps on an older `pilotswarm-sdk` skip events between `200` and live pushes on every connect until upgraded. |
| `PilotSwarmUiController.syncSessionEvents()` | First `200` events (`1..200`) only if an empty loaded history (`lastSeq = 0`) had more than `200` events arrive before first sync. | Brief stale window until next full history reload. |

**Upgrade note:** `PgSessionCatalogProvider.initialize()` runs CMS migrations automatically at startup, so the first upgraded portal or worker applies `0110`. Upgrade portals first or roll portals and workers together to minimize mixed-version overlap. External apps using an older `pilotswarm-sdk` (`WebPilotSwarmSession` or direct `PilotSwarmSession`) keep sending `0` on every connect until they upgrade the SDK.

**Regeneration worker improvement:** `regen-worker.ts` already passes `afterSeq = 0` to read opening messages from the start of the epoch. Migration `0110` makes that read return the true opening exchange instead of the recent tail.

---

## Rules relaxed for this change

| Rule | Why required | Exactly what it touched | Approval |
|---|---|---|---|
| `sql-migration` | The bug lives in PostgreSQL function `cms_get_session_events` (`p_after_seq > 0`). Fixing it at the right layer without hacks requires replacing both overloads in a new CMS migration. | Added CMS migration `0110` (`session_events_after_seq_zero`) in `packages/sdk/src/migrations/session-events-after-seq-zero-0110.ts`, registered in `packages/sdk/src/cms-migrations.ts`, with diff note `packages/sdk/src/migrations/0110_diff.md`. Replaces 3-arg `cms_get_session_events(TEXT, BIGINT, INT)` and 4-arg `cms_get_session_events(TEXT, BIGINT, INT, TEXT[])` with `p_after_seq >= 0`. | Owner approval (Affan Dar, 2026-12-12 21:09 PST) for issue 516 only. |
| `existing-test-edit` | `packages/sdk/test/local/tool-composition-historical.test.js` pins the exact file list and SHA-1 blob hashes of `src/cms-migrations.ts` and `src/migrations/*` in `composition-migrations.json`. Adding migration `0110` requires updating that pin file. | Updated `packages/sdk/test/fixtures/composition-migrations.json`: updated blob hash for `src/cms-migrations.ts` and added entries for `src/migrations/session-events-after-seq-zero-0110.ts` and `src/migrations/0110_diff.md`. One existing assertion pinned the old first poll; the next row covers it. | Owner approval (Affan Dar, 2026-12-12 21:09 PST) for issue 516 only. |
| `existing-test-edit` | `packages/sdk/test/local/client-session-subscription.test.js` pinned the position of a subscriber's first poll as `0`. Position `0` now means the first page. A subscriber that has seen no event sends no position and gets the newest page. | Both cases of "shares one poll and cursor for ... subscribers, including reconnect" share line 28. Old expected value: `[0]`. New expected value: `[undefined]`. A two-line comment gives the reason. Nothing else in that file changed. | Owner approval (Affan Dar, 2026-12-13 08:14 PST) for issue 516 only. |

---

## Source References

| Claim | Repository | Location | Pinned SHA |
|---|---|---|---|
| 3-arg `cms_get_session_events` checks `p_after_seq > 0` | `pilotswarm` | `packages/sdk/src/cms-migrations.ts:4723-4745` | `e72cfe00e` |
| 4-arg `cms_get_session_events` checks `p_after_seq > 0` | `pilotswarm` | `packages/sdk/src/cms-migrations.ts:7413-7438` | `e72cfe00e` |
| Highest migration on main is `0109` | `pilotswarm` | `packages/sdk/src/cms-migrations.ts:460` | `e72cfe00e` |
| `PgSessionCatalog.getSessionEvents` dispatches 3-arg and 4-arg procs | `pilotswarm` | `packages/sdk/src/cms.ts:3298-3318` | `e72cfe00e` |
| `WebPilotSwarmSession._catchUp` sends `lastSeenSeq` starting at `0` | `pilotswarm` | `packages/sdk/src/web/web-client.ts:431-440` | `e72cfe00e` |
| `PilotSwarmSession._poll` sends `lastSeenSeq` starting at `0` | `pilotswarm` | `packages/sdk/src/client.ts:2041-2045` | `e72cfe00e` |
| `PilotSwarmUiController.syncSessionEvents` sends `lastSeq \|\| 0` | `pilotswarm` | `packages/app/ui/core/src/controller.js:8623-8626` | `e72cfe00e` |
| `regen-worker.ts` expects `0` to read oldest opening messages | `pilotswarm` | `packages/sdk/src/regen-worker.ts:601-605` | `e72cfe00e` |
| MCP tool `get_session_events` description and handler | `pilotswarm` | `packages/app/mcp/src/tools/sessions.ts:860-937` | `e72cfe00e` |
| Web API protocol summary for `getSessionEvents` | `pilotswarm` | `packages/sdk/api/src/protocol.js:131` | `e72cfe00e` |
| Migration inventory fixture pinned by historical test | `pilotswarm` | `packages/sdk/test/local/tool-composition-historical.test.js:38-50` | `e72cfe00e` |
| Initial tail snapshot invariant for `PilotSwarmSession` | `pilotswarm` | `docs/formal/SessionEventWake.tla:186-195` | `e72cfe00e` |
