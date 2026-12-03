# Facts Migration 0016 — Durable Identity Readiness (WO-SEC-10)

Migration file: `facts-migrations.ts` — `migration_0016_identity_facts_readiness`

A failed `facts_identity_reconcile` (0015) used to refuse identity mode only in
the process that ran it: every other process sharing the facts schema kept
serving rows that may be unprotected identity facts, and the failing process
never retried. 0016 records the reconcile outcome in the database and gates the
session-row reads on it, independent of `PILOTSWARM_IDENTITY_SESSIONS`.
Most restrictive choice throughout: a pair that is not positively reconciled
blocks session-row reads for the whole facts schema.

## Table Changes

```diff
+CREATE TABLE IF NOT EXISTS SCHEMA.facts_identity_readiness (
+    cms_schema    TEXT PRIMARY KEY,
+    state         TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'failed', 'absent')),
+    attempted_at  TIMESTAMPTZ,
+    ready_at      TIMESTAMPTZ,
+    last_error    TEXT
+);
+INSERT INTO SCHEMA.facts_identity_readiness (cms_schema, state)
+SELECT cms_schema, 'pending' FROM SCHEMA.facts_identity_cms ON CONFLICT DO NOTHING;
```

One row per CMS schema paired with this facts schema. Pairs registered before
0016 start `pending`: they are not ready until new code reconciles them.

| state     | meaning                                                              |
|-----------|----------------------------------------------------------------------|
| `pending` | a reconcile is due or running (or a process crashed mid-reconcile)   |
| `ready`   | the last reconcile succeeded                                         |
| `failed`  | the last reconcile failed (`last_error` holds the reason)            |
| `absent`  | the catalog had no `sessions.identity_mode` column when last checked |

## Function Changes

- `facts_identity_catalog(text)` — new helper; TRUE when `<cms>.sessions` exists
  with an `identity_mode` column.
- `facts_identity_ready()` — new; FALSE while any `pending`/`failed`/`absent`
  row names a catalog that currently has identity sessions. Dropped or
  non-identity catalogs never block. An `absent` row whose catalog gained
  identity sessions later (CMS migrated after the facts store checked it) was
  never reconciled, so it blocks until `begin` re-runs.
- `facts_identity_readiness_begin(text) RETURNS text` — new; run in its own
  statement before the reconcile. Upserts `absent` (no identity catalog) or
  `pending`; a `ready` row stays `ready` while it is re-verified, so readers do
  not flap. Returns the resulting state.
- `facts_identity_readiness_mark(text, boolean, text) RETURNS text` — new;
  records `ready` or `failed` (+ `last_error`, truncated to 500 chars).
- Read gates — each 0015 function is renamed `<name>_0015` (body unchanged) and
  replaced by a same-signature wrapper:

| function (only remaining overload)                                                                  | while not ready                         |
|-----------------------------------------------------------------------------------------------------|-----------------------------------------|
| `facts_read_facts(TEXT, TEXT, TEXT[], TEXT, TEXT[], TEXT, TEXT, INT, BOOLEAN, TEXT[], TEXT, TEXT, TEXT)` | only rows with NULL/empty `session_id`  |
| `facts_read_uncrawled(TEXT, INT)`                                                                   | only rows with NULL/empty `session_id`  |
| `facts_get_session_facts_stats(TEXT)`                                                               | no rows                                 |
| `facts_get_facts_stats_for_sessions(TEXT[])`                                                        | no rows                                 |
| `facts_get_shared_facts_stats()`                                                                    | no rows                                 |

  Readiness is evaluated once per call. The `facts_read_facts` filter applies
  after the inner LIMIT, so fewer than `p_limit` rows may be returned while not
  ready. Writes, deletes, purge, tombstone stats and crawl flags are unchanged.

## PgFactStore Changes (`facts-store.ts`)

- `initialize()` runs migrations once, then `begin` → `facts_identity_reconcile`
  → `mark` → `SELECT facts_identity_ready()`, serialized per store. A second
  `initialize()` re-attempts the reconcile unless the store is already ready.
- An unref'd timer retries with exponential backoff (`identityRetryBaseMs`
  5s → `identityRetryMaxMs` 5min) while not ready, and polls durable readiness
  every `identityPollMs` (30s) once ready; an `absent` pair re-runs `begin`.
- The store registers itself as an identity readiness source
  (`identity-sessions.ts`): per-source refusals replace the old sticky single
  refusal, and `identityFactsDurableRefusal()` re-queries every registered
  store. `cms.createSession`, `PilotSwarmClient.createSession` and
  `SessionManager` identity turns await it before admitting identity work; a
  query failure refuses (fail closed).
