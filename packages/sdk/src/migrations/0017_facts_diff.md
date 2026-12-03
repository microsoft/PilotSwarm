# Facts Migration 0017 — Positive Identity Readiness for the Actual Pair (WO-SEC-11)

Migration file: `facts-migrations.ts` — `migration_0017_identity_facts_pair_readiness`

0016 inferred "ready" from the absence of a blocking readiness row. A deleted or
never-written row, a `pending`/`failed` pair whose catalog was dropped while its
session facts remained, and a failed readiness registration all read as ready.
0017 requires positive readiness for the facts schema and for the actual
(facts schema, CMS schema) pair, and gates the admin tombstone aggregate.
Fail closed throughout. 0016 and earlier migrations are unchanged.

## Table Changes

None.

## Function Changes

- `facts_identity_ready()` — redefined with the same signature, so every 0016
  read gate uses the new rule. "Session facts" below means any fact,
  soft-deleted ones included, with a non-empty `session_id`. TRUE only when all four conditions hold:
  1. No `pending`/`failed` row names a catalog that has identity sessions. While
     any session fact remains, every `pending`/`failed` row blocks, even if its
     catalog is gone.
  2. No `absent` row's catalog has gained identity sessions (the 0016 rule).
  3. Every catalog in `facts_identity_cms` has a readiness row. A registered
     catalog with no row is not ready.
  4. While session facts exist, at least one row is `ready` or `absent`. An
     empty readiness table is never ready.
- `facts_identity_pair_ready(text) RETURNS boolean` — new. TRUE when that CMS
  schema's row exists, its state is `ready`, and `facts_identity_ready()` is
  TRUE. A NULL, blank or missing row returns FALSE.
- `facts_identity_readiness_mark(text, boolean, text)` — redefined with the
  same signature. Success sets `ready` only on an existing `pending`/`ready` row
  (the one `begin` wrote); it is no longer an upsert. Other cases:
  - **Row missing:** recorded `failed` ("readiness row missing at mark").
  - **Row `failed` or `absent`:** left unchanged.
  - **Return value:** always the resulting state.
  - **Failure:** recorded as in 0016.
- `facts_tombstone_stats(INT)` — the previous function is renamed
  `facts_tombstone_stats_0016` (body unchanged). It is replaced by a
  same-signature wrapper that returns no row while `facts_identity_ready()` is
  not TRUE.

## PgFactStore Changes (`facts-store.ts`)

- The pair decision uses `facts_identity_pair_ready(cmsSchema)`. A missing own
  row is never ready, and local state alone never makes the pair ready.
- Registration failure (`facts_identity_readiness_begin` throws or returns no
  known state):
  - the store does not reconcile;
  - it records the pair `failed`, best effort;
  - it reports "readiness registration failed: …";
  - the retry timer re-attempts.
- After a successful reconcile, the store is ready only if `mark` returned
  `ready`.
- `identityPair()` exposes the (facts schema, CMS schema) pair.
- `getFactsTombstoneStats` throws `IDENTITY_FACTS_NOT_RECONCILED` (status 503)
  when the gated aggregate returns no row. It never returns fabricated zeros.

## Admission (`identity-sessions.ts`)

`identityFactsDurableRefusal(cmsSchema)` refuses in each of these cases:
- no facts store is registered;
- any registered store is not ready, or its check throws;
- the catalog schema is missing or blank;
- no registered store for exactly that CMS schema reports ready.

The three admission points throw `IDENTITY_SESSIONS_DISABLED` (403) on a
refusal: `PgSessionCatalog.createSession`, `PilotSwarmClient.createSession`
and the `SessionManager` identity start/resume. Each passes its catalog's
`cmsSchema`. A platform or flag refusal message keeps precedence.
