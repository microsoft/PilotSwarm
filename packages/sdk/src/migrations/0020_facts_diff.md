# Facts Migration 0020 — Server Identity and Owner-Only Rotation (WO-SEC-14)

Migration file: `facts-migrations.ts` — `migration_0020_identity_facts_server_identity`.
CMS companion: `cms-migrations.ts` 0108 `identity_facts_binding`.

0019's store id lives in a row. A dump/restore or a clone copies that row and
every readiness stamp, so the copy was trusted as the same store, and a fresh
catalog trusted the first store id it saw. 0020 adds a second factor that no
copied row carries, an owner-only rotation, and removes trust-on-first-use.
Fail closed throughout. 0019 and earlier migrations are unchanged.

## The Rule

- **Server identity:** `facts_identity_server_identity()` returns
  `<pg_control_system().system_identifier>/<database oid>`, or NULL when it
  cannot be read (for example, `pg_control_system()` revoked). NULL refuses.
- **Store state:** `facts_identity_store_state()` returns `ok` (the store row
  is bound to the live server identity), `copied` (bound to another server),
  `unbound` (no server identity: an upgraded 0019 store), `missing` or
  `unverifiable`. `facts_identity_store_id()` returns the id only when `ok`.
- **Open row:** 0019's rule AND `server_identity = facts_identity_server_identity()`
  (both non-null). `facts_identity_ready()`, `facts_identity_pair_ready()`,
  `readiness_begin` and `readiness_mark` are redefined (same signatures);
  `mark(ok)` stamps the store id and the server identity, and records `failed`
  (`store identity not bound to this server (<state>)`) when the store is not `ok`.
- **No trust-on-first-use:** nothing in 0020, `PgFactStore.initialize` or
  identity admission binds a store or a catalog. A store is bound only by
  `facts_identity_store_rotate()`: the migrator calls it once, when it creates
  the facts schema. A catalog is bound only when its own process created its
  CMS schema (`PgSessionCatalog.establishIdentityStoreBinding`), or by the rotation.
- **Admission and the read gate** read both factors live. A copied store
  refuses with `IDENTITY_FACTS_STORE_COPIED`; an unbound store with
  `IDENTITY_FACTS_STORE_UNBOUND`; a catalog without a binding with
  `IDENTITY_FACTS_CATALOG_UNBOUND`. Rows stay closed.

## Table Changes

| Table | Change |
|---|---|
| `facts_identity_store` | `server_identity TEXT` (NULL on existing rows: unbound). |
| `facts_identity_readiness` | `server_identity TEXT` (NULL on existing rows: closed). |
| CMS `identity_facts_binding` (0108) | Singleton: `facts_schema`, `store_id`, `server_identity`, `bound_at`. |

## Rotation

`facts_identity_store_rotate()` (EXECUTE revoked from PUBLIC) writes a new
store id bound to the live server identity and moves every readiness row to
`pending` with its stamp cleared (`last_error = 'store rotated'`). The SDK
`rotateIdentityFactsStore(viewer, { pool | connectionString, factsSchema })`
requires `viewer.isAdmin === true` (else `IDENTITY_ADMIN_REQUIRED`, 403, before
any database access) and also rebinds every registered catalog in one
transaction. CLI: `pilotswarm identity rotate-facts-store --facts-schema <schema>`.
See `docs/developer/deploy/identity-store-rotation.md`.

## Upgrade

After 0020 an existing store and every existing catalog are unbound: identity
admission and identity reads stay refused until an owner runs the rotation
once. Non-identity sessions are unaffected.
