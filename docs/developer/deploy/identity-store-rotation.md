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
schema, refuses every facts operation and identity admission with
`IDENTITY_FACTS_STORE_PIN_MISSING`.

The pin is checked inside the same SQL statement as each facts operation:
reads, writes, deletes, purges, crawl marks, and the trusted reconcile (which
also attaches the catalog). There is no separate precheck query, so a restore
cannot slip in between a check and the operation it guards.

### The Deployment Binding

The database is the boundary (facts migration 0023). The runtime role has no
privileges on the `facts` and `facts_identity_tombstones` tables or on the
older facts functions. It can call only the gated routines
(`facts_gated_<operation>`, `SECURITY DEFINER`). Each one checks, in the same
statement, the trusted deployment binding stored in
`facts_identity_deployment` and the worker's own pin and flag:

- no binding: refuse with `IDENTITY_FACTS_DEPLOYMENT_UNSET`;
- the worker's flag differs from the stored flag: refuse with
  `IDENTITY_FACTS_DEPLOYMENT_MISMATCH`;
- otherwise the stored pin and the worker's pin must both match the live store
  (`IDENTITY_FACTS_STORE_PIN_MISSING` or `IDENTITY_FACTS_STORE_PIN_MISMATCH`),
  except for flag-off use of a store that is open to managed reads (below).

The pin, flag and catalog come from the stored binding, never from routine
arguments. Only the maintenance role writes the binding:

```bash
pilotswarm identity set-deployment --facts-schema pilotswarm_facts --cms-schema copilot_sessions \
    --flag on --pin "$NEW_PIN_ENTRY" --store "$MAINTENANCE_DATABASE_URL"
```

A pin given to `set-deployment` must match the live store. The binding names
one approved session catalog; reconciliation and rotation serve only that
catalog.

### Stores That Have Held Identity Data

A facts store records, once and for good, the first time it holds a live
identity-protected fact (`facts_identity_marker`, one row that cannot be
updated or removed). Facts migration 0022 backfills the marker for a store that
already holds such facts or that ever opened identity readiness. On a held
store the pin applies even with `PILOTSWARM_IDENTITY_SESSIONS` off:

- reads refuse with `IDENTITY_FACTS_STORE_HELD`;
- writes, deletes, purges and crawl marks need a matching pin.

Only a store that the maintenance role has classified as never having held
identity data keeps flag-off managed use without a pin. A store with no
classification counts as held (facts migration 0024): flag-off reads refuse
with `IDENTITY_FACTS_STORE_UNCLASSIFIED` and writes need a matching pin. To
open a store that never held identity data for flag-off managed reads:

```bash
pilotswarm identity classify-never-held --facts-schema pilotswarm_facts --store "$MAINTENANCE_DATABASE_URL"
```

The classification is recorded once and refuses with
`IDENTITY_FACTS_STORE_HELD` when the store has any trace of identity data (the
held marker, an identity-protected fact, a readiness row or an identity
tombstone). The held marker always wins over it. The runtime role cannot
classify. HorizonDB facts stores are excluded from enablement: with the
flag on they refuse at startup with `IDENTITY_FACTS_NOT_RECONCILED` and a
message naming the Horizon provider.

### Restore Generation (Pending Decision)

A physical restore to the same address is not caught by the pin. The owner is
choosing between an external restore-generation counter and an operator rule.
Until then the operator rule applies: never serve a restored facts store at
its original address before rotating it. The gate
(`facts_identity_gate`) carries a `TODO(restore-generation)` where the
counter will be compared; pin entries may carry it later without changing the
interface.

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

The full procedure for a clone or restore, in this order:

1. Keep the copy away from traffic (its old pin entry does not match, so
   facts reads already refuse).
2. Rotate the copy (below) as the maintenance role. It prints the new pin
   entry.
3. Record the new pin in the copy's deployment binding:
   `pilotswarm identity set-deployment ... --pin "<new entry>"`.
4. Install the new pin on an isolated reconciler: a maintenance process (the
   operator's shell) with the new `PILOTSWARM_IDENTITY_FACTS_STORE_PIN` entry,
   connected only to the copy and serving no traffic.
5. From that isolated reconciler, reconcile:
   `pilotswarm identity reconcile --facts-schema <schema> --store "$MAINTENANCE_DATABASE_URL"`.
   It must answer `ready`.
6. Replace the old entry for that facts schema in
   `PILOTSWARM_IDENTITY_FACTS_STORE_PIN` with the new one on every worker and
   portal.
7. Roll the deployment and admit traffic.

Workers never reconcile: the runtime role cannot execute the reconcile.

Do not copy the source's pin to the copy.

For a logical restore (`pg_dump` and `pg_restore` or `psql`), create the roles
`pilotswarm_identity_runtime` and `pilotswarm_identity_admin` and the worker
login on the target server first, and keep the privileges in the dump (do not
use `--no-acl` or `--no-privileges`). Without them the workers would have to
connect as the owner or a superuser, and startup refuses that
(`IDENTITY_RUNTIME_ROLE_PRIVILEGED`).

## How to Rotate

Rotation is a maintenance operation scoped to one configured pair: the facts
schema and the session catalog (CMS schema) that the deployment serves. The
catalog must be registered with that facts store. There is one exception: a
store that was never bound (for example, it bootstrapped while the migration
role could not read `pg_control_system()`) cannot register its catalog,
because the trusted reconcile refuses without a pin and no pin exists before
the first rotation. In that case the rotation registers the configured catalog
itself, but only when that schema is a session catalog whose binding is
absent or already names this facts schema. In every other case the rotation
refuses and changes nothing. Only that catalog is rebound. Every other
catalog keeps its old binding and stays refused
(`IDENTITY_FACTS_CATALOG_UNBOUND` or `IDENTITY_FACTS_STORE_COPIED`) until its
own rotation.

Rotation is owner-only. The database role decides, not the caller: only the
owner of the identity tables (or a member of that owner role) or a member of
the `pilotswarm_identity_admin` role can execute the rotation and write the
store, readiness and catalog binding tables. Facts migration 0021 and CMS
migration 0109 create the role (`NOLOGIN`) and guard those tables with
triggers. Grant it to the operator only:

```sql
GRANT pilotswarm_identity_admin TO <operator role>;
```

### The Runtime Role

Run migrations as a separate migration (owner) role. Workers and portals run as
a login that is a member of `pilotswarm_identity_runtime` (`NOLOGIN`, created
by facts migration 0022 when the migrating role may create roles):

```sql
GRANT pilotswarm_identity_runtime TO <worker login>;
```

From facts migration 0023 that role gets `EXECUTE` on the gated facts
routines and read access to the identity control tables only. It has no
privileges on the facts and tombstone tables, cannot write the store,
readiness, marker, catalog registry or deployment tables, and cannot execute
the rotation, begin, mark, reconcile, attach or set-deployment functions.

At startup, always (whatever the flag), a worker refuses to run with
`IDENTITY_RUNTIME_ROLE_PRIVILEGED` when its role:

- is a superuser;
- owns the identity control tables, or is a member of their owner role;
- is a member of `pilotswarm_identity_admin`.

### Three Credentials

Every deployment uses three separate database credentials:

| Credential | Used by | Config |
|---|---|---|
| Migration | Schema migrations for facts and CMS. Owns the schemas. | `PILOTSWARM_FACTS_MIGRATION_DATABASE_URL`, `PILOTSWARM_CMS_MIGRATION_DATABASE_URL` |
| Maintenance | `set-deployment`, `classify-never-held`, `reconcile`, rotation. Member of `pilotswarm_identity_admin`. | The operator's own direct connection only. |
| Runtime | Workers and portals serving traffic. | `DATABASE_URL` (and the facts and catalog URLs) |

The runtime login is a member of `pilotswarm_identity_runtime` (facts) and of
`pilotswarm_cms_runtime` (CMS migration 0110). `pilotswarm_cms_runtime` has
data access to the CMS tables, sequences and functions. It owns nothing and
cannot write `identity_facts_binding`.

```sql
GRANT pilotswarm_identity_runtime, pilotswarm_cms_runtime TO <worker login>;
```

Before serving traffic, always (whatever the flag), each session catalog
refuses with `IDENTITY_CMS_ROLE_PRIVILEGED` when its runtime role:

- is a superuser;
- owns the CMS schema or one of its tables, or is a member of that owner;
- is a member of `pilotswarm_identity_admin`;
- can write `identity_facts_binding`.

A check that cannot be read also refuses. If the migration URLs are not set,
the catalog and the facts store migrate over the runtime URL; a runtime role
that may migrate is privileged, so the worker refuses to start.

It needs the operator's own direct database connection; the Web API cannot
rotate. Any other role is refused with `IDENTITY_ADMIN_REQUIRED` (SQLSTATE
`42501` in the database).

```bash
pilotswarm identity rotate-facts-store --facts-schema pilotswarm_facts --cms-schema copilot_sessions --store "$DATABASE_URL"
```

From code:

```ts
import { rotateIdentityFactsStore } from "pilotswarm-sdk";
await rotateIdentityFactsStore({ isAdmin: true }, {
    connectionString, factsSchema: "pilotswarm_facts", cmsSchema: "copilot_sessions",
});
```

In one transaction the rotation:

- writes a new store id bound to the live server identity;
- moves every identity readiness row to `pending` and clears its stamp;
- increments the store generation;
- rebinds the given session catalog only;
- returns the new pin entry.

The rotation refuses and changes nothing when the session catalog is not the
one approved by the deployment binding, or when it would not rebind exactly
one catalog binding row.

Identity reads and identity admission stay closed until the maintenance role
reconciles again (`pilotswarm identity reconcile`). Workers only read the
readiness. Rotating is safe to repeat. The SQL function
`facts_identity_store_rotate()` is not executable by `PUBLIC`.

A reconcile is one trusted server-side transaction,
`facts_identity_reconcile_and_mark()` (`SECURITY DEFINER`, facts migration
0023, maintenance role only). It takes no arguments: it reads the catalog,
pin and flag from the deployment binding. The older 3-argument form answers
`refused`. It checks the pin, begins, reconciles, attaches the catalog
and marks the readiness row, and it computes the result itself: no caller
supplies success. It holds the store generation for the whole transaction, so
a rotation either waits for it or commits first; a reconcile that began before
a rotation can never open a row after it.

### Old Workers Are Excluded From Cutover

From facts migration 0022 on, the older begin and mark functions (the 3-argument
and 4-argument `facts_identity_readiness_mark`, and
`facts_identity_readiness_begin`) no longer change readiness at all. They
answer `refused` and neither open nor close a row. Workers older than 0022
therefore cannot take part in an identity cutover: upgrade every worker and
portal before turning `PILOTSWARM_IDENTITY_SESSIONS` on.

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
| `IDENTITY_FACTS_DEPLOYMENT_UNSET` | The facts store has no deployment binding. | Run `pilotswarm identity set-deployment` as the maintenance role. |
| `IDENTITY_FACTS_DEPLOYMENT_MISMATCH` | The worker's identity flag differs from the stored binding. | Fix the worker config or re-run `set-deployment`. |
| `IDENTITY_FACTS_STORE_COPIED` | The store was bound on another server or database. | Rotate on this copy. |
| `IDENTITY_FACTS_STORE_UNBOUND` | The store has no server identity. | Rotate. |
| `IDENTITY_FACTS_CATALOG_UNBOUND` | The session catalog was not bound to this store when it was created. | Rotate with `--cms-schema` for that catalog. |
| `IDENTITY_FACTS_STORE_UNCLASSIFIED` | The flag is off, and the store has no "never held identity data" classification. | If the store never held identity data, run `pilotswarm identity classify-never-held` as the maintenance role. Otherwise turn the flag on with a pin. |
| `IDENTITY_FACTS_STORE_HELD` | The flag is off, and this store has held identity data. | Turn the flag on with a pin, or keep the store out of use. |
| `IDENTITY_CMS_ROLE_PRIVILEGED` | The session catalog role is a superuser, owns the CMS schema or a table in it, is in `pilotswarm_identity_admin`, or can write the identity binding. | Migrate with `PILOTSWARM_CMS_MIGRATION_DATABASE_URL`; run the catalog as a login member of `pilotswarm_cms_runtime`. |
| `IDENTITY_RUNTIME_ROLE_PRIVILEGED` | The runtime role is a superuser, owns the identity control tables, or is in the owner or admin role. | Run workers as a member of `pilotswarm_identity_runtime` only. |
| `IDENTITY_FACTS_STORE_PIN_MISSING` | The flag is on and `PILOTSWARM_IDENTITY_FACTS_STORE_PIN` has no entry for this facts schema. | Set the pin in deployment config. |
| `IDENTITY_FACTS_STORE_PIN_MISMATCH` | The live store id, server identity or address differs from the pin. | If this is a restore or clone: rotate, reconcile, update the pin. After a verified failover: update the pin. |
| `IDENTITY_ADMIN_REQUIRED` | The database role is not the owner or `pilotswarm_identity_admin`, or the caller used the Web API. | Run it directly with an authorized role. |
| `IDENTITY_FACTS_STORE_UNVERIFIABLE` | `pg_control_system()` cannot be read. | Grant access to it, or keep identity sessions off. |
