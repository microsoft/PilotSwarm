# Facts Migration 0019 — Readiness Rule Epoch and Store-Owned Identity (WO-SEC-13)

Migration file: `facts-migrations.ts` — `migration_0019_identity_facts_store_epoch`

Before 0019 a `ready` row written under an older rule (0016/0017 `mark` set
`ready` without counting unmarked session facts) stayed trusted. The admission
pair also named the database by its server identity (system identifier, or
host/port), which a restored or cloned database shares with its source. 0019
adds a rule epoch to every readiness row and a random identity owned by the
facts store. A row is trusted only when it carries both. Fail closed throughout.
0018 and earlier migrations are unchanged.

## The Rule

- **Open row:** `state IN ('ready', 'absent')` AND `rule_epoch = 19` AND
  `store_id = facts_identity_store_id()` (both non-null). Every other row is
  closed, exactly like `pending`/`failed`.
- **Rule epoch:** `IDENTITY_RULE_EPOCH = 19` (exported from
  `facts-migrations.ts`). Rows written before 0019 have `rule_epoch` NULL and are
  never trusted until a fresh successful `mark` stamps them.
- **Store identity:** while `facts_identity_store_id()` is NULL (table missing,
  empty or unreadable), `facts_identity_ready()` and
  `facts_identity_pair_ready()` are FALSE and identity admission is refused
  everywhere.
- 0018's monotonic rule is kept: closed to open only through
  `mark(ok = TRUE)` with `facts_identity_unmarked_count() = 0`; nothing
  updates a row to `absent`; nothing sets an `absent` row to `ready`.

## Table Changes

- `facts_identity_store` — new singleton table: `singleton BOOLEAN PRIMARY KEY
  DEFAULT TRUE CHECK (singleton)`, `store_id UUID NOT NULL`, `created_at`. One
  row is inserted with `md5(random()::text || clock_timestamp()::text)::uuid`
  (no extension), `ON CONFLICT DO NOTHING`.
- `facts_identity_readiness` gains `rule_epoch INT` and `store_id UUID`
  (`ADD COLUMN IF NOT EXISTS`). Existing rows keep NULL.
- Data fix-up, in order:
  1. every `ready` row is set `pending`
     (`last_error = '0019: ready row with unmarked session facts'`) while
     `facts_identity_unmarked_count() > 0`;
  2. every `absent` row is set `pending`
     (`last_error = '0019: absent row with session facts'`) while any fact
     with a non-empty `session_id` exists (0018's fix-up, kept);
  3. `absent` rows with no session facts are stamped (`rule_epoch = 19`, the
     current store id).

  Remaining `ready` rows keep NULL and stay closed until a fresh successful
  `mark`.

## Function Changes

- `facts_identity_store_id() RETURNS uuid` — new. The store id, or NULL when
  the table is missing, empty or unreadable (any error returns NULL).
- `facts_identity_ready()` — redefined (same signature). 0017's conditions with
  "ready/absent" replaced by "open"; FALSE while the store id is NULL; never
  NULL. Every 0016 read wrapper calls it, so all session-row reads are gated.
- `facts_identity_pair_ready(text)` — redefined (same signature). TRUE only when
  the pair's own row is `ready` and open, and `facts_identity_ready()`.
- `facts_identity_readiness_begin(text)` — redefined (same signature). 0018's
  rule; a brand-new `absent` row is stamped with the epoch and the current
  store id. A stale `ready` row keeps its state (closed by the gate); the
  caller reconciles and marks it.
- `facts_identity_readiness_mark(text, boolean, text)` — redefined (same
  signature). 0018's rule; a `ready` outcome also stamps `rule_epoch = 19`
  and the current store id. With no store id the row is recorded `failed`
  (`last_error = 'store identity missing'`).
- `facts_identity_unmarked_count()` keeps its 0018 definition.

## PgFactStore Changes (`facts-store.ts`)

- `initialize()` re-inserts the `facts_identity_store` row if it is missing
  (`ON CONFLICT DO NOTHING`, errors ignored; it never recreates the table).
- The readiness check also reads `facts_identity_store_id()` and the own row's
  `rule_epoch` and `store_id` in the same query. The store is ready only when
  `facts_identity_pair_ready` is TRUE and the own row carries epoch 19 and the
  live store id. A `ready` own row without them is treated as `pending`, so the
  timer or the next `initialize()` reconciles and re-marks it.
- `identityReadiness()` returns `{ ready, reason, storeId }`; `storeId` is
  read live on every call. `identityPair()` returns `{ factsSchema, cmsSchema }`.
- `identityDatabaseId` is removed.

## Admission (`identity-sessions.ts`, `cms.ts`, `client.ts`, `worker.ts`, `session-manager.ts`)

- The pair is `{ storeId, factsSchema, cmsSchema }`.
- `PgSessionCatalog.identityPairKey()` reads
  `<facts schema>.facts_identity_store_id()` live on every call (after
  `initialize()`, with a bound facts schema). The first non-null store id is
  bound; a different id later, an error or NULL yields a null `storeId`
  (refused). A cached value is never returned alone.
- `identityFactsDurableRefusal(pair)` admits only when a registered store is
  ready and its live `identityReadiness().storeId`, facts schema and CMS schema
  equal the caller's. A ready source without a store id is not ready. The
  refusal names the pair with a short store label (8 hex characters).
- The three admission points still pass `await identityCatalogPair(catalog)`.
