# Facts Migration 0018 — Monotonic Identity Readiness (WO-SEC-12)

Migration file: `facts-migrations.ts` — `migration_0018_identity_facts_monotonic_readiness`

0016/0017 `facts_identity_readiness_begin` rewrote a `pending`/`failed` row to
`absent` once its catalog was no longer an identity catalog (for example, the
catalog was dropped). `absent` counts as positive readiness, so a pair that never
reconciled could open by losing its catalog. 0017 `mark` also set `ready`
without checking that every session fact was marked. 0018 makes the readiness
state monotonic. Fail closed throughout. 0017 and earlier migrations are unchanged.

## The Rule

- **Closed states:** `pending`, `failed`. **Open states:** `ready`, `absent`.
- **Open to closed:** always allowed (`mark(false)`; `begin` closes an `absent`
  row whose catalog has become an identity catalog).
- **Closed to open:** only `pending`/`failed` to `ready`, only through
  `facts_identity_readiness_mark(ok = TRUE)`, and only while
  `facts_identity_unmarked_count() = 0`. Otherwise the row is recorded `failed`
  with `unmarked session facts remain: <n>`.
- **`absent`:** written only when `begin` inserts a brand-new row for a catalog
  that is not an identity catalog while no session fact exists. Nothing updates
  a row to `absent`; nothing sets an `absent` row to `ready`.

## Table Changes

None. Data fix-up: every `absent` row is set `pending`
(`last_error = '0018: absent row with session facts'`) while any fact with a
non-empty `session_id` exists — such rows may have been downgraded by 0016/0017.

## Function Changes

- `facts_identity_unmarked_count() RETURNS bigint` — new. Counts session facts
  that are not safe yet:
  - unprotected facts of a session with `identity_mode = 'user'` in any existing
    registered catalog (`facts_identity_cms` rows whose `sessions` table exists
    and has `identity_mode`);
  - unprotected, unquarantined orphans (no row in any existing registered
    catalog) last touched at or after the identity-era cutoff — the same
    predicates, timestamp and cutoff as 0015's `facts_identity_reconcile`. With
    no registered catalog, or an unknown era, every such orphan counts.
- `facts_identity_readiness_begin(text)` — redefined (same signature). Returns
  the row's resulting state. An existing `pending`/`failed`/`ready` row keeps its
  state (only `attempted_at` is touched). An `absent` row becomes `pending` once
  its catalog is an identity catalog; otherwise it is unchanged. A new row is
  `absent` only for a non-identity catalog with no session facts; otherwise `pending`.
- `facts_identity_readiness_mark(text, boolean, text)` — redefined (same
  signature).
  - **Success, `pending`/`failed`/`ready` row:** `ready` (ready_at = now(),
    last_error NULL) only if `facts_identity_unmarked_count() = 0`; otherwise
    `failed` with `unmarked session facts remain: <n>`. 0017 refused
    `failed` to `ready`; 0018 allows it (the only way out of `failed`), gated by
    the count.
  - **Success, `absent` row:** unchanged (never ready).
  - **Success, missing row:** recorded `failed`.
  - **Failure:** upserts `failed` (any state).
- `facts_identity_ready()` and `facts_identity_pair_ready(text)` keep their
  0017 definitions.

## PgFactStore Changes (`facts-store.ts`)

- `begin` answering `failed` is a known state: the store reconciles, marks the
  outcome and reads `facts_identity_pair_ready` (a `false` reconcile, for
  example with a dropped catalog, marks `failed`; the timer retries).
- The local state follows the durable row: no row is `pending`, never `absent`.
- `initialize()` computes the database identity once (`identityDatabaseId`);
  `identityPair()` returns `{ databaseId, factsSchema, cmsSchema }`.

## Admission (`identity-sessions.ts`, `cms.ts`, `client.ts`, `worker.ts`, `session-manager.ts`)

- `identityDatabaseId(query)` — `<system_identifier>:<database>:<oid>`, or
  `<server addr>:<port>:<database>:<oid>` when `pg_control_system()` is not
  readable; `null` when unknown or on any error.
- `PgSessionCatalog.identityPairKey()` returns its database identity (own pool,
  cached, after `initialize()`), its CMS schema and the bound facts schema.
  `bindIdentityFactsSchema(schema)` is set once; a different schema throws. The
  client (`start`, `_startOnShared`) and the worker bind the catalog to their
  `PgFactStore`'s facts schema.
- `identityFactsDurableRefusal(pair)` refuses an empty registry, any store not
  ready or throwing, a cached refusal, a missing pair or any null/blank part
  (a bare CMS schema string is not a pair), and admits only when a ready
  registered store has exactly the caller's database identity, facts schema and
  CMS schema. The refusal names the pair with a short database label, never the
  system identifier.
- The three admission points pass `await identityCatalogPair(catalog)`.
