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

Migrations `0115`, `0117` to `0125` and `0128` add the tool sandboxes, and what their
clean-up needs from the Workflow tables. See
[Tool sandboxes](#tool-sandboxes-migrations-0115-to-0128).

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
| `lifetime_id` | TEXT | migration 0115: one life of the session ID. A restore of a deleted session gives a new one. NOT NULL, unique |
| `system_ref` | TEXT | migration 0119: set on the session of a system Workflow. It never changes, and the session cannot be deleted while its run is active |
| `short_summary` / `summary_state` / `summary_updated_at` | TEXT / JSONB / TIMESTAMPTZ | rolling summary machinery |

Partial indexes on `(state)` and `(updated_at DESC)` where `deleted_at IS NULL`.

### Creation and resurrection (migration 0094)

`cms_create_session` can reuse a soft-deleted session ID. Migration `0094`
changes its 6-, 8-, 9- and 10-argument bodies; the seven-argument form still
delegates to eight. `cms_create_workflow_session` remains insert-only.

Both SQL creation functions lock a supplied parent row `FOR SHARE` before
reading its root or group. An existing soft-deleted parent is refused with
`PARENT_DELETED`. An absent parent remains allowed for system-agent bootstrap.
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

## Tool sandboxes (migrations 0115 to 0128)

How the code uses these tables, their states and their locks:
[Tool sandboxes](../../sandboxes/internals.md).

| Migration | Adds |
|---|---|
| `0115` | `sessions.lifetime_id`, the seven tables of the next sections, `tools_sandbox_migration_markers`, the triggers and `cms_turn_start_v2` |
| `0116` | Not used |
| `0117` | The state `stopping`, and the columns for the stop of a pod |
| `0118` | Workflow runs without a limit of executions: counters of what was pruned |
| `0119` | `system_workflow_control`, and the marks of a system Workflow on runs and sessions |
| `0120` | `workflow_node_executions.admission_seq`, an order that needs no clock |
| `0121` | A new text of the guard that refuses the delete of a session with an active system run |
| `0122` | `system_workflow_control.run_generation` |
| `0123` | The feature flag `sessions.tools_sandbox`, and `cms_feature_enabled` |
| `0124` | `tools_sandboxes.over_at`, the scope `sandbox` of the clean-up, and the time of the last sweep |
| `0125` | `extension_storage` |
| `0128` | `managed_tool_calls.told_at` and `content_removed_at`, two indexes for the Cleanup run, and the triggers that set `told_at` when a session is deleted |

`0115` has the `minCompatibleVersion` `0115`.

### Table: `tools_sandboxes`

One row per sandbox. It stays after the delete.

| Column | Type | Notes |
|---|---|---|
| `sandbox_id` | TEXT PK | |
| `owner_id` / `owner_provider` / `owner_subject` | TEXT | the person who owns it |
| `lifetime` | TEXT | `dedicated` (one session) or `shared` (several sessions of one person) |
| `name` | TEXT | Shared only; unique for each owner until the sandbox is `deleted` |
| `provider_id` / `profile_id` / `profile_revision` | TEXT | what the provider starts. A new pod can take a newer revision |
| `profile_snapshot` | JSONB | 0117: what the profile said for this revision |
| `workspace_ref` / `workspace_revision` / `workspace_spec` | TEXT / TEXT / JSONB | the folders of a Shared sandbox, and the revision of the folders that the pod has. `workspace_spec._pod`: the folders that the pod mounted at its start. `workspace_spec._held`: who holds folders for one of its pods, with the root, to give them back at the end. For a Shared sandbox: `_keptBy`, the root whose service keeps the folders, and `_keptExtras`, the extra folders that it keeps |
| `reservation_key` | TEXT | finds folders again whose creation was cut |
| `compute_state` | TEXT | `preparing`, `stopped`, `starting`, `running`, `stopping`, `deleting`, `deleted` |
| `allocation_id` | TEXT | the one pod; unique, and new for each start. A confirmed stop sets it to NULL. A deleted sandbox keeps its last one |
| `version` | BIGINT | goes up with each change of the state, except the one to `running`, and when a session joins or leaves. A person sends it with Stop and Delete |
| `last_activity_at` / `last_stopped_at` | TIMESTAMPTZ | 0117: for the idle stop |
| `files_preserved` | BOOLEAN | 0117: the workspace provider kept files that were not saved elsewhere |
| `over_at` | TIMESTAMPTZ | 0124: the time when the sandbox was released: no turn can come any more, so it does not start again. A delete does not set it |
| `retired_at` / `deleted_at` | TIMESTAMPTZ | retired by an admin; deleted, although the provider can still have to delete what it keeps |
| `created_at` / `updated_at` | TIMESTAMPTZ | |

### Table: `session_sandbox_bindings`

One row for each lifetime of each session, with the key `(session_id, lifetime_id)`. A session on the Worker has one too.

| Column | Type | Notes |
|---|---|---|
| `kind` | TEXT | `null` (Worker), `dedicated`, `shared` |
| `sandbox_id` | TEXT FK | NULL for the kind `null` |
| `membership_state` | TEXT | `active`, `detaching`, `detached`, `revoked` |
| `revocation_reason` / `revoked_at` | TEXT / TIMESTAMPTZ | `deleted`, `detached` or `retired` |
| `agent_owner_id` / `agent_lease_epoch` / `agent_start_id` | TEXT / BIGINT / TEXT | the channel for turns: which process has it, its number, and the start of the program in the pod |
| `control_owner_id` / `control_lease_epoch` / `control_start_id` | TEXT / BIGINT / TEXT | the same for the portal |
| `acquire_attempted` | BOOLEAN | a channel was asked for, so the provider can know this member |
| `effective_grants` / `working_directory` | JSONB | set when the session joins |
| `stopped_notice_pending` | BOOLEAN | 0117: no saved conversation says yet that the pod was stopped |
| `created_at` / `updated_at` | TIMESTAMPTZ | |

### Table: `managed_tool_calls`

One row per tool call in a sandbox, with the key `(sandbox_id, lifetime_id, role, call_id)`. The [Cleanup run](../../sandboxes/internals.md#when-a-call-loses-its-content) removes the content of a row when nobody needs it any more.

| Column | Type | Notes |
|---|---|---|
| `role` | TEXT | `agent` or `control` (the portal) |
| `session_id` | TEXT | no foreign key |
| `turn_id` | TEXT | the lasting name of the turn. NULL for the portal and for Workflow scripts |
| `source_call_id` / `tool_name` | TEXT | the ID that the model gave; the tool |
| `execution_class` | TEXT | `read` or `write` |
| `arguments_canonical` / `input_hash` | TEXT | the arguments, or only their checksum; the hash refuses another input under the same ID |
| `pinned_context` / `pinned_context_digest` | JSONB / TEXT | what the call ran with: the digest of the tool list, the hash of the grants, the working directory, and the revision of the folders. Also the checkouts that it may write in. The second column is the digest of all this |
| `original_allocation_id` / `original_start_id` / `original_lease_epoch` | TEXT / TEXT / BIGINT | the pod, the start and the channel that got the call |
| `status` | TEXT | `pending`, `completed`, `failed`, `cancelled` |
| `job_tree_state` | TEXT | `running`, `exited`, `unknown`: if something of it can still write |
| `cancel_requested_at` | TIMESTAMPTZ | somebody ordered its end |
| `outcome` / `exit_code` / `output_handle` | JSONB / INTEGER / TEXT | the result |
| `job_observed_at` | TIMESTAMPTZ | 0117: when the Cleanup run last asked about it |
| `told_at` | TIMESTAMPTZ | 0128: since when the result is in a saved conversation. For a call without a turn: its end, if only the release of the machine proves it. NULL: a next turn can still need the row, or the end is in `updated_at`. `-infinity`: the session is deleted |
| `content_removed_at` | TIMESTAMPTZ | 0128: since when the arguments, the result, the output handle and the pinned context are removed. Key, state, times, exit code and checksums stay |
| `created_at` / `updated_at` | TIMESTAMPTZ | |

### Table: `checkout_writer_leases`

Used only if the host asks for [one writer per clone](../../sandboxes/architecture.md#a-host-can-ask-for-one-writer-per-clone). One row per locked checkout, with the key `checkout_ref`. `sandbox_id`, `session_id`, `lifetime_id` and `role` name the member that holds it.
`sandbox_id` may be NULL in the schema, but the code always writes one.
`holder_id`, `call_id`, `allocation_id`, `start_id` and `lease_epoch` come from the call that took the lock first. Other commands of the same agent share the lock, and it stays until the last one has ended.
`lease_state` is `active`, or `job_running` when the call has its result and its processes go on.
A save outside every pod has no row in `managed_tool_calls`. Its lock ends by its age, which counts from `updated_at`. The process that saves renews it until the save has ended.

### Table: `tools_sandbox_cleanup`

The queue of releases that a provider must confirm. It has no foreign key, so a row survives the purge of its session.

| Column | Type | Notes |
|---|---|---|
| `cleanup_id` | BIGSERIAL PK | |
| `scope` | TEXT | `session` (a member), `resource` (a pod), `workspace` (folders), `sandbox` (0124: the sandbox is released). A unique index for each scope refuses a second row for the same thing |
| `sandbox_id` / `session_id` / `lifetime_id` / `allocation_id` / `provider_id` / `workspace_ref` | TEXT | what to release |
| `release_payload` | JSONB | all that the provider needs, also when the other rows are gone |
| `status` | TEXT | `pending`, `in_progress`, `completed` |
| `attempts` / `next_attempt_at` | INTEGER / TIMESTAMPTZ | tried again until it works, with longer waits |
| `lease_owner` / `lease_expires_at` | TEXT / TIMESTAMPTZ | the pass that works on it |
| `last_error_code` / `last_error_message` | TEXT | |
| `created_at` / `updated_at` / `completed_at` | TIMESTAMPTZ | |

### Smaller tables and columns

| Table | Purpose |
|---|---|
| `tools_sandbox_creation_receipts` | key `(owner_id, request_key)`: a repeated request to create a Shared sandbox gets the same one |
| `tools_sandbox_defaults` | key `(scope, owner_id)`: the default choice of a person (`user`) or of the `deployment` |
| `tools_sandbox_migration_markers` | says that the backfill of `0115` is complete |
| `system_workflow_control` | one row per system Workflow (`ref`). `min_version` and its checksum; `hold_*`: a stop by an admin; `last_pass` and the pass counters; `run_generation`; `last_sweep_at` |
| `workflow_runs` | 0118: `pruned_executions`, `pruned_ordinal_floors`, `rerun_frozen`. 0119: `system_ref`, `system_version`, `system_yaml_sha256`, `system_manager_lifetime_id`. These four are all set or all NULL, and never change. An index allows one active run for each `system_ref` |
| `workflow_node_executions` | 0118: `unlinked_predecessor_id`. 0120: `admission_seq` |
| `extension_storage` | key `(extension, key)`: the private storage of a provider, with `value`, `version` and an optional `expires_at`. Under `pilotswarm:sandbox-sweeps`, PilotSwarm keeps the last sweep of each provider |

### Procedures and triggers

| Name | Role |
|---|---|
| `cms_turn_start_v2(session, turn, records, worker, attempt)` | What Workers call now. It refuses a session without a binding (`SANDBOX_BINDING_MISSING`) |
| `cms_turn_start(…)` | For older Workers. It refuses a session with a sandbox (`INCOMPATIBLE_WORKER`), and calls `cms_turn_start_v2` for the others |
| `cms_create_session`, `cms_create_workflow_session` | The first one gives a restored row a new `lifetime_id`. The second one stays insert-only, and sets `system_ref` |
| `trg_tools_sandbox_require_binding` | At commit, gives a new or restored session without a binding the Worker. It refuses this for a session that had a sandbox, and for a child of a session with one |
| `trg_tools_sandbox_session_soft_delete`, `trg_tools_sandbox_session_purge` | Call `cms_tools_sandbox_enqueue_session_cleanup`: the member leaves, and a Dedicated sandbox is deleted |
| `trg_tools_sandbox_z_end_calls`, `trg_tools_sandbox_z_end_calls_purge` | The delete of a session sets `told_at` of its calls to the past. The `z` lets them run after the two triggers above, which take the locks of the sandbox first |
| `trg_tools_sandbox_over`, `trg_tools_sandbox_pod_gone` | Write the one row with the scope `sandbox` when a sandbox is released or deleted, after its last pod is gone |
| `cms_feature_enabled(key, provider, subject)` | The stored feature flag for one person |
| `cms_extension_storage_commit(…)` | Checks and writes entries of one extension in one step |

Most methods for sandboxes in `cms.ts` use inline SQL in a transaction and not
stored procedures, because one step reads and changes several of these tables.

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
