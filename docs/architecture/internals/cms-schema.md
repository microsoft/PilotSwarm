# Internals: CMS Schema and Catalog

The CMS (the session catalog) is the PostgreSQL catalog of sessions and their
event streams. Source of truth:
[`packages/sdk/src/cms-migrations.ts`](../../../packages/sdk/src/cms-migrations.ts)
(numbered, idempotent migrations) and
[`packages/sdk/src/cms.ts`](../../../packages/sdk/src/cms.ts) (the
`PgSessionCatalog` client). Default schema name: `copilot_sessions`. See
[Architecture §3.4](../system.md#34-session-catalog-cms) for the high-level
write/read paths.

## Migration tracking

Migrations are applied by the shared `pg-migrator` into
`"<schema>".schema_migrations`:

```sql
CREATE TABLE schema_migrations (
    version    TEXT PRIMARY KEY,   -- e.g. "0001"
    name       TEXT NOT NULL,      -- e.g. "baseline"
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

The chain starts at `0001_baseline` (the schema as of v1.0.41) and currently
runs through the migrations listed at the top of `cms-migrations.ts`
(metric summaries, stored procedures, session owners, user profiles,
reasoning effort, session groups, turn metrics, stop-turn
`active_turn_index`, …), then the Workflow migration, `0088`
(`migrations/workflow-0088.ts`): the session kind of a Workflow's session, the
`workflow_*` tables (definitions and their revisions, session-owned definitions,
runs, node executions, variables, inbox, input receipts, outbox, requests,
intake, agent invocations, test runs) and the triggers that end a session's or a
deleted session's Workflows. Migration `0089`
(`migrations/workflow-session-names-0089.ts`) names the session-owned
definitions' tables `session_workflow_*` (definitions, revisions, operations,
seen, notes), the pin columns `session_definition_id` and `session_revision`, and
the trigger `workflow_owner_session_ended`, in one transaction. Every statement
is idempotent; fresh and existing databases converge to the same shape.

## Table: `sessions`

One row per session (top-level or sub-agent). Baseline columns plus the
accumulated ALTERs:

| Column | Type | Notes |
|---|---|---|
| `session_id` | TEXT PK | |
| `orchestration_id` | TEXT | duroxide instance id (`session-<id>`) |
| `title` / `title_locked` | TEXT / BOOLEAN | auto-summarized title; lock prevents overwrite after manual rename |
| `state` | TEXT | session state machine (`pending`, `active`, `idle`, `waiting`, …) |
| `model` | TEXT | current qualified model id |
| `reasoning_effort` | TEXT | current reasoning-effort setting |
| `created_at` / `updated_at` / `last_active_at` | TIMESTAMPTZ | |
| `deleted_at` | TIMESTAMPTZ | soft delete (NULL = live) |
| `current_iteration` | INTEGER | LLM-turn counter mirror |
| `active_turn_index` | INTEGER | stop-turn targeting for the in-flight turn |
| `turn_high` | INTEGER | migration 0082: highest turn index that started in this orchestration lifetime (`-1` = none); a turn whose `turn_high` equals `active_turn_index` accepts Stop and Steer |
| `turn_base_seq` | BIGINT | migration 0082: the event seq where this orchestration lifetime starts; turn-control reads ignore older events (set on revive and on system-session restart) |
| `last_error` | TEXT | |
| `parent_session_id` | TEXT | sub-agent parent linkage |
| `is_system` / `agent_id` / `splash` | BOOLEAN / TEXT / TEXT | system-agent metadata |
| `wait_reason` | TEXT | why the session is waiting (durable timer, input, …) |
| `group_id` | TEXT | legacy session-group membership — no longer read or written since migration 0034 (placements live in `user_session_group_placements`; column dropped in a later release) |
| `short_summary` / `summary_state` / `summary_updated_at` | TEXT / JSONB / TIMESTAMPTZ | rolling summary machinery |

Partial indexes on `(state)` and `(updated_at DESC)` where `deleted_at IS NULL`.

### Creation and resurrection (migration 0094)

`cms_create_session` can reuse a soft-deleted session ID. Migration `0094`
changes its 6-, 8-, 9- and 10-argument bodies; the seven-argument form still
delegates to eight. `cms_create_workflow_session` remains insert-only.

Both SQL creation functions lock a supplied parent row `FOR SHARE` before
reading its root or group. An existing soft-deleted parent is refused with
`PARENT_DELETED`. An absent parent is refused too (migration `0114`): a system
agent whose configured parent never existed starts as a root.
The catalog already enforced this rule; direct SQL now does so too.
This includes a direct SQL call whose own row is already live: naming a
deleted parent now refuses that call instead of leaving the row unchanged.

Creation first attempts `INSERT ... ON CONFLICT DO NOTHING`. If it did not
insert, ordinary session creation locks the existing row `FOR UPDATE`. A
concurrent hard purge that removes the row is refused with `SESSION_DISAPPEARED`;
there is no retry loop. An existing live row is not reparented.

A deleted row may retain live descendants after a best-effort delete cascade.
If its requested parent differs, a recursive walk includes deleted intermediate
rows and refuses the resurrection when any descendant is live, with
`SESSION_RESURRECTION_HAS_LIVE_DESCENDANTS`. The walk deduplicates IDs. Only
after the guard passes does the function reset lifetime controls and revive
the row. Refusal leaves session rows, metrics and lifetime events unchanged.
Same-parent resurrection remains allowed.

On a successful changed-parent resurrection, legacy 6/8/9-argument bodies stamp
only the resurrected row's root. They retain their old fresh-insert and
same-parent root behavior. Migration 0094 changes no columns, rewrites no
descendants, and performs no backfill.

Two pre-existing limitations remain separate: creating a parent ID which
already has children created while it was absent can adopt stale-root children;
and a live orphan can continue/resume an active orchestration and admit a child,
but that new child's first orchestration start refuses a deleted ancestor with
`SESSION_LINEAGE_INVALID`. This migration does not repair either limitation.

## Table: `session_events`

Append-only event stream per session — the replay/catch-up backbone for every
UI (`GET /api/v1/management/sessions/:id/events?afterSeq=…`):

| Column | Type | Notes |
|---|---|---|
| `seq` | BIGSERIAL PK | **the cursor** — clients page/replay by `seq` |
| `session_id` | TEXT | indexed with `seq` |
| `event_type` | TEXT | e.g. `user.message`, `assistant.message`, `session.cron_fired` |
| `data` | JSONB | event payload |
| `worker_node_id` | TEXT | emitting worker |
| `created_at` | TIMESTAMPTZ | |

## Turn control (migration 0082)

Stop and Steer of a running turn
([design](../../proposals/session-turn-control.md)) are stored as ordinary
`session_events`; there is no extra table.

| Event type | Data | Written by |
|---|---|---|
| `user.steer` / `user.stop` | `{ turn, text, requestId, actor }` (`text` is the Stop reason) | `cms_turn_control_add` |
| `session.control_outcome` | `{ seq, turn, outcome }`: `delivered`, `carried`, `not_delivered`, `stopped`, `too_late` | `cms_turn_end`, `cms_update_session` |
| `session.steer_confirmed` | `{ seq, turn, messageId }` (not a transcript item) | the worker, best effort |
| `session.carried_steers_closed` | `{ seqs, turnIndex, reason }`: `ran`, `stopped`, `gave_up`, `terminal` | `cms_turn_end`, `cms_update_session`, revive |

| Procedure | Role |
|---|---|
| `cms_turn_control_add(session, kind, text, request_id, actor, steering_allowed)` | Under the session row lock: returns the first answer for a retried request id in this lifetime, then refuses a new Steer when steering is not allowed, then refuses `no_turn` or `legacy_turn`, and a new Steer with `too_many` when 20 controls of the turn are open (a Stop is never refused for it); writes the event and notifies. |
| `cms_turn_start(session, turn)` | Marks the turn running (`active_turn_index`, `turn_high`); returns its open controls and whether it is stopped, or `stale` for an older turn. |
| `cms_turn_look(turns)` | One batched read of each running turn's controls after its cursor. |
| `cms_turn_end(session, turn, cursor, result, carried)` | Gives every open control of the turn one outcome; closes the carried steers folded into the turn; idempotent. |
| `cms_complete_turn_writeback(...)` | The existing end-of-turn write; now returns whether the turn has open controls, and updates the session state only when no newer turn has started (`turn_high <= p_turn_index`; metrics are always recorded). |

`cms_update_session` closes open controls when the session gives up
(`closeControls`) or reaches `completed`, `failed` or `cancelled`.
`cms_turn_control_add` sends `pg_notify('pilotswarm_turn_control', {schema, sessionId})`
in the same transaction; each worker listens on that channel with one
connection and also looks every 5 s while a turn runs.

## Other tables

| Table | Purpose |
|---|---|
| `session_metric_summaries` | per-session token/cost/turn rollups (fleet stats) |
| `session_turn_metrics` | per-turn metrics (tokens, duration, reasoning effort) |
| `session_groups` / `session_group_owners` | session groups + per-user ownership (groups are private per-user organization) |
| `user_session_group_placements` | migration 0034: `(user_id, root_session_id) → group_id` — each viewer's private placement of a session tree in one of their own groups; composite FK into `session_group_owners` makes cross-user placement structurally impossible |
| `session_child_outcomes` | terminal outcomes of sub-agents for parent digests |
| `users` / `session_owners` | principals, per-user profile/keys, session ownership |

## The catalog client

`PgSessionCatalog` (in `cms.ts`) implements the `SessionCatalog` interface.
Reads and writes go through **stored procedures** (`cms_create_session`,
`cms_get_session`, `cms_list_sessions`, `cms_get_session_events`,
`cms_get_fleet_stats_totals`, …) rather than inline SQL — the proc names are
mapped once near the top of `cms.ts`. This keeps the SQL surface versioned by
the migration chain and lets read shapes evolve without touching callers.

Consumers: the worker (writes events, updates state), the portal server's
management surface, and the direct-mode management client. User-facing
clients never touch these tables — they see them through the Web API
(see [layering](../layering.md)).
