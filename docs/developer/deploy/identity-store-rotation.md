# Identity Facts Store Rotation

Identity sessions (`PILOTSWARM_IDENTITY_SESSIONS`) trust a facts store only
when two factors match live:

1. the store id in `<facts schema>.facts_identity_store`, and
2. the server identity: the PostgreSQL system identifier and the database OID.

A logical copy (dump and restore) into another server or database changes the
server identity, so the copy refuses with `IDENTITY_FACTS_STORE_COPIED`. A
**physical** clone or restore (a base backup, a storage snapshot, a
point-in-time restore, a replica promoted to a new primary) keeps the system
identifier and the database OID. It cannot be detected. You must rotate it.

## When to Rotate

Rotate the facts store identity, **before the copy serves any traffic**:

- after every clone or restore of the facts database, of any kind;
- once after upgrading to facts migration 0020 (existing stores and catalogs
  are unbound until then, so identity sessions stay refused);
- when a facts schema creation was interrupted before its store was bound
  (`IDENTITY_FACTS_STORE_UNBOUND`).

Rotating the source of a clone is not a substitute. Rotate the copy.

## How to Rotate

Rotation is owner-only. It needs the operator's own direct database
connection; the Web API cannot rotate.

```bash
pilotswarm identity rotate-facts-store --facts-schema pilotswarm_facts --store "$DATABASE_URL"
```

From code:

```ts
import { rotateIdentityFactsStore } from "pilotswarm-sdk";
await rotateIdentityFactsStore({ isAdmin: true }, { connectionString, factsSchema: "pilotswarm_facts" });
```

In one transaction the rotation:

- writes a new store id bound to the live server identity;
- moves every identity readiness row to `pending` and clears its stamp;
- rebinds every session catalog registered with that facts store.

Identity reads and identity admission stay closed until each facts store
reconciles again. A restarted worker reconciles at startup; a running one
reconciles on its readiness timer. Rotating is safe to repeat. The SQL
function `facts_identity_store_rotate()` is not executable by `PUBLIC`.

## Errors

| Code | Meaning | Action |
|---|---|---|
| `IDENTITY_FACTS_STORE_COPIED` | The store was bound on another server or database. | Rotate on this copy. |
| `IDENTITY_FACTS_STORE_UNBOUND` | The store has no server identity. | Rotate. |
| `IDENTITY_FACTS_CATALOG_UNBOUND` | The session catalog was not bound to this store when it was created. | Rotate (it rebinds registered catalogs). |
| `IDENTITY_ADMIN_REQUIRED` | The caller is not the owner, or used the Web API. | Run it directly as the owner. |
| `IDENTITY_FACTS_STORE_UNVERIFIABLE` | `pg_control_system()` cannot be read. | Grant access to it, or keep identity sessions off. |
