# Identity Facts Store Rotation

Identity sessions (`PILOTSWARM_IDENTITY_SESSIONS`) trust a facts store only
when these factors match live:

1. the store id in `<facts schema>.facts_identity_store`;
2. the server identity: the PostgreSQL system identifier and the database OID;
3. the deployment pin `PILOTSWARM_IDENTITY_FACTS_STORE_PIN`, which is kept
   **outside** the database and names the store id, the server identity and
   the server address that the deployment expects.

A logical copy (dump and restore) into another server or database changes the
server identity, so the copy refuses with `IDENTITY_FACTS_STORE_COPIED`. A
**physical** clone or restore (a base backup, a storage snapshot, a
point-in-time restore, a replica promoted to a new primary) keeps the system
identifier, the database OID, the store id, every readiness stamp and every
catalog binding. Nothing inside the restored database can tell it apart from
the source. The pin catches it: the restore serves from another address, so
it does not match the pin, and facts reads stay closed with
`IDENTITY_FACTS_STORE_PIN_MISMATCH` until an operator rotates it, reconciles
it and updates the pin.

## The Deployment Pin

When `PILOTSWARM_IDENTITY_SESSIONS` is on, every worker and portal process
must have `PILOTSWARM_IDENTITY_FACTS_STORE_PIN` set in its deployment config
(not in the database). A missing pin, or a pin with no entry for the facts
schema, refuses every facts read and identity admission with
`IDENTITY_FACTS_STORE_PIN_MISSING`. With the flag off the pin is not read.

The value is a `;`-separated list of entries. Each entry is:

```text
schema=<facts schema>,uuid=<store id>,server=<system identifier>/<database oid>,addr=<host>:<port>
```

- `uuid` is `facts_identity_store.store_id`.
- `server` is `facts_identity_server_identity()`.
- `addr` is `host(inet_server_addr())` and `inet_server_port()`, the address
  the server reports for the connection.

All four parts must match live. A facts schema may have more than one entry,
for example one per address it is reached on. The rotation prints the new
entry; `identityFactsStorePin({ connectionString, factsSchema })` computes the
live entry of an existing store. Both need a TCP connection (a Unix-socket
connection has no server address).

The pin changes when the address changes. After a failover to a server with
another address, or any address change, reads stay closed until the pin is
updated. This is deliberate: the pin cannot tell a failover from a restore.
Verify that the new primary is the expected server, then update the pin.

Why an address and not only the server identity: a physical restore keeps the
system identifier and the database OID, and it carries the store id. The
address is the only part of the pin that a restore cannot copy, and the pin is
the only part of the check that the restore cannot rewrite.

## When to Rotate

Rotate the facts store identity, **before the copy serves any traffic**:

- after every clone or restore of the facts database, of any kind;
- once after upgrading to facts migration 0020 (existing stores and catalogs
  are unbound until then, so identity sessions stay refused);
- when a facts schema creation was interrupted before its store was bound
  (`IDENTITY_FACTS_STORE_UNBOUND`).

Rotating the source of a clone is not a substitute. Rotate the copy.

The full procedure for a clone or restore:

1. Keep the copy away from traffic (its old pin entry does not match, so
   facts reads already refuse).
2. Rotate the copy (below). It prints the new pin entry.
3. Reconcile: start or restart one worker against the copy, or wait for its
   readiness timer, so every readiness row is `ready` again.
4. Replace the old entry for that facts schema in
   `PILOTSWARM_IDENTITY_FACTS_STORE_PIN` with the new one, then roll the
   deployment.

Do not copy the source's pin to the copy.

## How to Rotate

Rotation is owner-only. The database role decides, not the caller: only the
owner of the identity tables (or a member of that owner role) or a member of
the `pilotswarm_identity_admin` role can execute the rotation and write the
store, readiness and catalog binding tables. Facts migration 0021 and CMS
migration 0109 create the role (`NOLOGIN`) and guard those tables with
triggers. Grant it to the operator only:

```sql
GRANT pilotswarm_identity_admin TO <operator role>;
```

The runtime role of workers and portals must **not** own the identity tables
and must not be a member of `pilotswarm_identity_admin` or of the owner role.
Run migrations as a separate migration (owner) role. A runtime role that owns
the tables passes the guard.

It needs the operator's own direct database connection; the Web API cannot
rotate. Any other role is refused with `IDENTITY_ADMIN_REQUIRED` (SQLSTATE
`42501` in the database).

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
- increments the store generation;
- rebinds every session catalog registered with that facts store;
- returns the new pin entry.

Identity reads and identity admission stay closed until each facts store
reconciles again. A restarted worker reconciles at startup; a running one
reconciles on its readiness timer. Rotating is safe to repeat. The SQL
function `facts_identity_store_rotate()` is not executable by `PUBLIC`.

A reconcile reads the store generation when it starts and passes it to the
mark that opens its readiness row. The mark compares it with the live
generation under a lock. If a rotation ran between them, the mark returns
`stale`, leaves the row `pending` and the reconcile must run again. A
reconcile that began before a rotation can never open a row after it.

## Bootstrap With the Flag Off

A fresh facts store is bound to its server only when it is created with
`PILOTSWARM_IDENTITY_SESSIONS` on. With the flag off, the migration does not
read `pg_control_system()` and does not bind the store, so bootstrap never
fails when the migration role cannot read it. The store stays unbound, and
facts reads in identity trees stay closed (`IDENTITY_FACTS_STORE_UNBOUND`)
until an operator rotates it, reconciles it and sets the pin. If the flag is on
but `pg_control_system()` is not readable, bootstrap still succeeds and the
store stays unbound.

## Errors

| Code | Meaning | Action |
|---|---|---|
| `IDENTITY_FACTS_STORE_COPIED` | The store was bound on another server or database. | Rotate on this copy. |
| `IDENTITY_FACTS_STORE_UNBOUND` | The store has no server identity. | Rotate. |
| `IDENTITY_FACTS_CATALOG_UNBOUND` | The session catalog was not bound to this store when it was created. | Rotate (it rebinds registered catalogs). |
| `IDENTITY_FACTS_STORE_PIN_MISSING` | The flag is on and `PILOTSWARM_IDENTITY_FACTS_STORE_PIN` has no entry for this facts schema. | Set the pin in deployment config. |
| `IDENTITY_FACTS_STORE_PIN_MISMATCH` | The live store id, server identity or address differs from the pin. | If this is a restore or clone: rotate, reconcile, update the pin. After a verified failover: update the pin. |
| `IDENTITY_ADMIN_REQUIRED` | The database role is not the owner or `pilotswarm_identity_admin`, or the caller used the Web API. | Run it directly with an authorized role. |
| `IDENTITY_FACTS_STORE_UNVERIFIABLE` | `pg_control_system()` cannot be read. | Grant access to it, or keep identity sessions off. |
