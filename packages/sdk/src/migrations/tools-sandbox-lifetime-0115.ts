/**
 * Migration 0115 — ToolsSandbox lifetime, durable bindings, cleanup queue,
 * call uniqueness, checkout writer reservations, creation receipts, and defaults.
 *
 * Uses 10 individually autocommitted, idempotent `steps[]` ordered so live
 * traffic never hits a blocking ACCESS EXCLUSIVE rewrite or premature constraint
 * failures during rollout:
 *   1. Step 1: metadata-only nullable `sessions.lifetime_id` + default (no CHECK yet).
 *   2. Step 2: batched `lifetime_id` backfill (5,000 rows per commit).
 *   3. Step 3: short TX adding `CHECK (lifetime_id IS NOT NULL) NOT VALID`.
 *   4. Step 4: `VALIDATE CONSTRAINT` under SHARE UPDATE EXCLUSIVE.
 *   5. Step 5: short TX promoting validated check to `SET NOT NULL` + dropping check.
 *   6. Step 6: drop any invalid leftover `idx_sessions_lifetime_id`.
 *   7. Step 7: `CREATE UNIQUE INDEX CONCURRENTLY` on `sessions(lifetime_id)`.
 *   8. Step 8: short TX creating the 7 new tables, indexes, `cms_create_session`,
 *              `cms_create_workflow_session`, and `cms_turn_start_v2` (no triggers/gate yet).
 *   9. Step 9: batched `session_sandbox_bindings` backfill (5,000 rows per commit).
 *  10. Step 10: short TX running final gap backfill, then installing triggers and
 *               the managed-only legacy `cms_turn_start` admission gate.
 *
 * Strictly provider-neutral: records only portable sandbox, allocation,
 * lifetime, channel, checkout, and cleanup state.
 */
export function toolsSandboxLifetimeMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lit = schema.replace(/'/g, "''");
    return [
        // Step 1: catalog-conditional metadata-only nullable column + default
        // (no CHECK yet so old writers' UPDATEs never fail; zero ACCESS EXCLUSIVE on rerun).
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $lt_add_col$
DECLARE
    v_table    regclass := to_regclass(format('%I.%I', '${lit}', 'sessions'));
    v_has_col  BOOLEAN;
    v_has_def  BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_table
           AND a.attname = 'lifetime_id'
           AND NOT a.attisdropped
    ) INTO v_has_col;
    IF NOT v_has_col THEN
        ALTER TABLE ${s}.sessions
            ADD COLUMN IF NOT EXISTS lifetime_id TEXT;
    END IF;

    SELECT COALESCE(a.atthasdef, FALSE) INTO v_has_def
      FROM pg_attribute a
     WHERE a.attrelid = v_table
       AND a.attname = 'lifetime_id'
       AND NOT a.attisdropped;
    IF NOT COALESCE(v_has_def, FALSE) THEN
        ALTER TABLE ${s}.sessions
            ALTER COLUMN lifetime_id SET DEFAULT gen_random_uuid()::text;
    END IF;
END
$lt_add_col$;

COMMIT;
`,
        // Step 2: batched backfill of existing sessions.lifetime_id (no long lock; 5,000 rows/commit).
        `
DO $lt_backfill$
DECLARE
    v_updated INTEGER;
BEGIN
    LOOP
        WITH batch AS (
            SELECT ctid
              FROM ${s}.sessions
             WHERE lifetime_id IS NULL
             LIMIT 5000
        )
        UPDATE ${s}.sessions AS sess
           SET lifetime_id = gen_random_uuid()::text
          FROM batch
         WHERE sess.ctid = batch.ctid;
        GET DIAGNOSTICS v_updated = ROW_COUNT;
        COMMIT;
        EXIT WHEN v_updated = 0;
    END LOOP;
END
$lt_backfill$;
`,
        // Step 3: add CHECK NOT VALID after backfill completes (short lock; zero old-row 23514 failures).
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $lt_not_null_check$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${lit}', 'sessions'));
    v_is_not_null BOOLEAN;
BEGIN
    SELECT a.attnotnull INTO v_is_not_null
      FROM pg_attribute a
     WHERE a.attrelid = v_table
       AND a.attname = 'lifetime_id'
       AND NOT a.attisdropped;
    IF NOT COALESCE(v_is_not_null, FALSE) AND NOT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'sessions_lifetime_id_not_null'
    ) THEN
        ALTER TABLE ${s}.sessions
            ADD CONSTRAINT sessions_lifetime_id_not_null
            CHECK (lifetime_id IS NOT NULL) NOT VALID;
    END IF;
END
$lt_not_null_check$;

COMMIT;
`,
        // Step 4: validate CHECK constraint under SHARE UPDATE EXCLUSIVE (concurrent reads/writes allowed).
        `
DO $lt_validate$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${lit}', 'sessions'));
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'sessions_lifetime_id_not_null'
           AND NOT c.convalidated
    ) THEN
        ALTER TABLE ${s}.sessions VALIDATE CONSTRAINT sessions_lifetime_id_not_null;
    END IF;
END
$lt_validate$;
`,
        // Step 5: catalog-conditional short TX promoting validated check to SET NOT NULL
        // (no full-table scan in PG 12+; zero ACCESS EXCLUSIVE on rerun).
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $lt_promote_not_null$
DECLARE
    v_table       regclass := to_regclass(format('%I.%I', '${lit}', 'sessions'));
    v_is_not_null BOOLEAN;
    v_has_check   BOOLEAN;
BEGIN
    SELECT a.attnotnull INTO v_is_not_null
      FROM pg_attribute a
     WHERE a.attrelid = v_table
       AND a.attname = 'lifetime_id'
       AND NOT a.attisdropped;
    IF NOT COALESCE(v_is_not_null, FALSE) THEN
        ALTER TABLE ${s}.sessions
            ALTER COLUMN lifetime_id SET NOT NULL;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'sessions_lifetime_id_not_null'
    ) INTO v_has_check;
    IF v_has_check THEN
        ALTER TABLE ${s}.sessions
            DROP CONSTRAINT sessions_lifetime_id_not_null;
    END IF;
END
$lt_promote_not_null$;

COMMIT;
`,
        // Step 6: drop any invalid leftover unique index before CONCURRENTLY build.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $drop_invalid_lt_idx$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = '${lit}'
           AND c.relname = 'idx_sessions_lifetime_id'
           AND NOT i.indisvalid
    ) THEN
        EXECUTE format('DROP INDEX %I.%I', '${lit}', 'idx_sessions_lifetime_id');
    END IF;
END
$drop_invalid_lt_idx$;
COMMIT;
`,
        // Step 7: build unique index on sessions(lifetime_id) CONCURRENTLY.
        `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_lifetime_id ON ${s}.sessions (lifetime_id);`,
        // Step 8: short TX creating the new tables, indexes, and updated procedures (without triggers or legacy gate yet).
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 2. tools_sandboxes ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.tools_sandboxes (
    sandbox_id          TEXT        PRIMARY KEY,
    owner_id            TEXT        NOT NULL,
    owner_provider      TEXT,
    owner_subject       TEXT,
    lifetime            TEXT        NOT NULL CHECK (lifetime IN ('dedicated', 'shared')),
    name                TEXT,
    provider_id         TEXT        NOT NULL,
    profile_id          TEXT        NOT NULL,
    profile_revision    TEXT        NOT NULL,
    workspace_ref       TEXT,
    workspace_revision  TEXT,
    workspace_spec      JSONB,
    reservation_key     TEXT        CHECK (reservation_key IS NULL OR length(btrim(reservation_key)) > 0),
    compute_state       TEXT        NOT NULL CHECK (
        compute_state IN ('preparing', 'stopped', 'starting', 'running', 'deleting', 'deleted')
    ),
    allocation_id       TEXT,
    version             BIGINT      NOT NULL DEFAULT 1 CHECK (version >= 1),
    retired_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at          TIMESTAMPTZ,
    CHECK (
        (lifetime = 'shared' AND name IS NOT NULL AND length(btrim(name)) > 0)
        OR (lifetime = 'dedicated' AND name IS NULL)
    ),
    CHECK (compute_state <> 'preparing' OR lifetime = 'shared')
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tools_sandboxes_owner_active_name
    ON ${s}.tools_sandboxes (owner_id, name)
    WHERE lifetime = 'shared' AND name IS NOT NULL AND compute_state <> 'deleted';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tools_sandboxes_allocation_id
    ON ${s}.tools_sandboxes (allocation_id)
    WHERE allocation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tools_sandboxes_owner_lifetime
    ON ${s}.tools_sandboxes (owner_id, lifetime, compute_state);

-- ── 3. session_sandbox_bindings ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.session_sandbox_bindings (
    session_id          TEXT        NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    lifetime_id         TEXT        NOT NULL,
    kind                TEXT        NOT NULL CHECK (kind IN ('null', 'dedicated', 'shared')),
    sandbox_id          TEXT        REFERENCES ${s}.tools_sandboxes(sandbox_id),
    effective_grants    JSONB       NOT NULL DEFAULT '{}'::jsonb,
    working_directory   JSONB,
    membership_state    TEXT        NOT NULL DEFAULT 'active' CHECK (
        membership_state IN ('active', 'detaching', 'detached', 'revoked')
    ),
    agent_owner_id      TEXT,
    agent_lease_epoch   BIGINT      NOT NULL DEFAULT 0 CHECK (agent_lease_epoch >= 0),
    agent_start_id      TEXT,
    control_owner_id    TEXT,
    control_lease_epoch BIGINT      NOT NULL DEFAULT 0 CHECK (control_lease_epoch >= 0),
    control_start_id    TEXT,
    acquire_attempted   BOOLEAN     NOT NULL DEFAULT FALSE,
    revocation_reason   TEXT        CHECK (
        revocation_reason IS NULL OR revocation_reason IN ('deleted', 'detached', 'retired')
    ),
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, lifetime_id),
    CHECK (
        (kind = 'null' AND sandbox_id IS NULL)
        OR (kind IN ('dedicated', 'shared') AND sandbox_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_session_sandbox_bindings_sandbox
    ON ${s}.session_sandbox_bindings (sandbox_id, membership_state)
    WHERE sandbox_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_session_sandbox_bindings_dedicated_one_lifetime
    ON ${s}.session_sandbox_bindings (sandbox_id)
    WHERE kind = 'dedicated';

-- ── 4. managed_tool_calls (uniqueness and persistence; routing is Unit 4) ────
CREATE TABLE IF NOT EXISTS ${s}.managed_tool_calls (
    sandbox_id              TEXT        NOT NULL REFERENCES ${s}.tools_sandboxes(sandbox_id),
    lifetime_id             TEXT        NOT NULL,
    role                    TEXT        NOT NULL CHECK (role IN ('agent', 'control')),
    call_id                 TEXT        NOT NULL,
    session_id              TEXT        NOT NULL,
    turn_id                 TEXT,
    source_call_id          TEXT        NOT NULL,
    tool_name               TEXT        NOT NULL,
    execution_class         TEXT        NOT NULL CHECK (execution_class IN ('read', 'write')),
    arguments_canonical     TEXT        NOT NULL,
    input_hash              TEXT        NOT NULL,
    pinned_context          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    pinned_context_digest   TEXT        NOT NULL,
    original_allocation_id  TEXT        NOT NULL,
    original_start_id       TEXT        NOT NULL,
    original_lease_epoch    BIGINT      NOT NULL CHECK (original_lease_epoch >= 1),
    status                  TEXT        NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'completed', 'failed', 'cancelled')
    ),
    job_tree_state          TEXT        NOT NULL DEFAULT 'running' CHECK (
        job_tree_state IN ('running', 'exited', 'unknown')
    ),
    cancel_requested_at     TIMESTAMPTZ,
    outcome                 JSONB,
    exit_code               INTEGER,
    output_handle           TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (sandbox_id, lifetime_id, role, call_id)
);

CREATE INDEX IF NOT EXISTS idx_managed_tool_calls_session_status
    ON ${s}.managed_tool_calls (session_id, lifetime_id, status);

CREATE INDEX IF NOT EXISTS idx_managed_tool_calls_sandbox_active
    ON ${s}.managed_tool_calls (sandbox_id, status, job_tree_state)
    WHERE status = 'pending' OR job_tree_state <> 'exited';

-- ── 5. checkout_writer_leases (table + reservation primitives; Unit 3 uses) ──
CREATE TABLE IF NOT EXISTS ${s}.checkout_writer_leases (
    checkout_ref    TEXT        PRIMARY KEY CHECK (length(btrim(checkout_ref)) > 0),
    sandbox_id      TEXT        REFERENCES ${s}.tools_sandboxes(sandbox_id),
    session_id      TEXT        NOT NULL,
    lifetime_id     TEXT        NOT NULL,
    role            TEXT        NOT NULL CHECK (role IN ('agent', 'control')),
    holder_id       TEXT        NOT NULL,
    call_id         TEXT        NOT NULL,
    allocation_id   TEXT,
    start_id        TEXT,
    lease_epoch     BIGINT      NOT NULL DEFAULT 1 CHECK (lease_epoch >= 1),
    lease_state     TEXT        NOT NULL DEFAULT 'active' CHECK (
        lease_state IN ('active', 'job_running')
    ),
    acquired_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_checkout_writer_leases_member
    ON ${s}.checkout_writer_leases (sandbox_id, lifetime_id);

CREATE INDEX IF NOT EXISTS idx_checkout_writer_leases_call
    ON ${s}.checkout_writer_leases (sandbox_id, lifetime_id, role, call_id);

-- ── 6. tools_sandbox_cleanup (no FK to sessions: survives physical purge) ────
CREATE TABLE IF NOT EXISTS ${s}.tools_sandbox_migration_markers (
    marker_key          TEXT        PRIMARY KEY,
    completed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${s}.tools_sandbox_cleanup (
    cleanup_id          BIGSERIAL   PRIMARY KEY,
    scope               TEXT        NOT NULL CHECK (scope IN ('session', 'resource', 'workspace')),
    sandbox_id          TEXT        NOT NULL,
    session_id          TEXT,
    lifetime_id         TEXT,
    allocation_id       TEXT,
    provider_id         TEXT,
    workspace_ref       TEXT,
    release_payload     JSONB       NOT NULL,
    status              TEXT        NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'in_progress', 'completed')
    ),
    attempts            INTEGER     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_owner         TEXT,
    lease_expires_at    TIMESTAMPTZ,
    last_error_code     TEXT,
    last_error_message  TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at        TIMESTAMPTZ,
    CHECK (
        (scope = 'session' AND session_id IS NOT NULL AND lifetime_id IS NOT NULL AND provider_id IS NOT NULL)
        OR (scope = 'resource' AND allocation_id IS NOT NULL AND provider_id IS NOT NULL)
        OR (scope = 'workspace')
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tools_sandbox_cleanup_session_unique
    ON ${s}.tools_sandbox_cleanup (sandbox_id, lifetime_id)
    WHERE scope = 'session';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tools_sandbox_cleanup_resource_unique
    ON ${s}.tools_sandbox_cleanup (sandbox_id, allocation_id)
    WHERE scope = 'resource';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tools_sandbox_cleanup_workspace_unique
    ON ${s}.tools_sandbox_cleanup (sandbox_id)
    WHERE scope = 'workspace';

CREATE INDEX IF NOT EXISTS idx_tools_sandbox_cleanup_due
    ON ${s}.tools_sandbox_cleanup (next_attempt_at, cleanup_id)
    WHERE status IN ('pending', 'in_progress');

-- ── 7. Creation receipts and defaults ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ${s}.tools_sandbox_creation_receipts (
    owner_id    TEXT        NOT NULL,
    request_key TEXT        NOT NULL,
    input_hash  TEXT        NOT NULL,
    sandbox_id  TEXT        NOT NULL REFERENCES ${s}.tools_sandboxes(sandbox_id),
    receipt     JSONB       NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, request_key)
);

CREATE TABLE IF NOT EXISTS ${s}.tools_sandbox_defaults (
    scope       TEXT        NOT NULL CHECK (scope IN ('deployment', 'user')),
    owner_id    TEXT        NOT NULL,
    selection   JSONB       NOT NULL,
    updated_by  TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, owner_id),
    CHECK (
        (scope = 'deployment' AND owner_id = '__deployment__' AND (selection->>'kind') IN ('null', 'dedicated'))
        OR (scope = 'user' AND owner_id <> '__deployment__' AND (selection->>'kind') IN ('null', 'dedicated', 'shared'))
    )
);

-- ── 8. Rotate sessions.lifetime_id on restoration only ───────────────────────
${([6, 8, 9, 10] as const).map((arity) => createSessionOverloadWithLifetime(s, arity)).join("\n")}

CREATE OR REPLACE FUNCTION ${s}.cms_create_workflow_session(
    p_session_id        TEXT,
    p_parent_session_id TEXT,
    p_creation_config   JSONB
) RETURNS BOOLEAN AS $$
DECLARE
    v_root           TEXT;
    v_parent_group   TEXT;
    v_parent_deleted TIMESTAMPTZ;
    v_parent_kind    TEXT;
    v_claimed        TEXT;
    v_lifetime_id    TEXT;
BEGIN
${lockParent(s)}
    INSERT INTO ${s}.sessions
        (session_id, parent_session_id, is_system, group_id, root_session_id, visibility, session_kind, creation_config)
    VALUES
        (p_session_id, p_parent_session_id, FALSE, v_parent_group, v_root, 'private', 'workflow', p_creation_config)
    ON CONFLICT (session_id) DO NOTHING
    RETURNING session_id, lifetime_id INTO v_claimed, v_lifetime_id;
    IF v_claimed IS NULL THEN
        RETURN FALSE;
    END IF;

    -- B3: Never insert a Worker ('null') default binding when the parent's current
    -- binding is managed ('dedicated' or 'shared'). New workers insert the inherited
    -- managed binding before COMMIT; an old main-version worker that omits it is
    -- refused at COMMIT by trg_tools_sandbox_require_binding (23514 SANDBOX_BINDING_MISSING).
    IF p_parent_session_id IS NOT NULL THEN
        SELECT b.kind INTO v_parent_kind
          FROM ${s}.sessions p
          JOIN ${s}.session_sandbox_bindings b
            ON b.session_id = p.session_id AND b.lifetime_id = p.lifetime_id
         WHERE p.session_id = p_parent_session_id;
    END IF;

    IF v_parent_kind IS NULL OR v_parent_kind = 'null' THEN
        INSERT INTO ${s}.session_sandbox_bindings
            (session_id, lifetime_id, kind, sandbox_id, membership_state)
        VALUES
            (p_session_id, v_lifetime_id, 'null', NULL, 'active')
        ON CONFLICT (session_id, lifetime_id) DO NOTHING;
    END IF;

    INSERT INTO ${s}.session_metric_summaries (session_id, parent_session_id)
    VALUES (p_session_id, p_parent_session_id)
    ON CONFLICT (session_id) DO UPDATE
    SET parent_session_id = COALESCE(${s}.session_metric_summaries.parent_session_id, EXCLUDED.parent_session_id),
        updated_at = now();
    RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

-- ── 9. Enqueue cleanup in the same transaction on soft delete or purge ───────
-- TLA+: docs/formal/session-consistency/TurnConsistency.tla Delete
CREATE OR REPLACE FUNCTION ${s}.cms_tools_sandbox_enqueue_session_cleanup(
    p_session_id  TEXT,
    p_lifetime_id TEXT
) RETURNS VOID AS $$
DECLARE
    v_sandbox_id          TEXT;
    v_binding             RECORD;
    v_sandbox             RECORD;
    v_binding_obj         JSONB;
    v_has_leases          BOOLEAN := FALSE;
    v_pod_gone            BOOLEAN := TRUE;
    v_inserted_cleanup_id BIGINT;
    v_cleanup_status      TEXT;
BEGIN
    IF p_session_id IS NULL OR p_lifetime_id IS NULL THEN
        RETURN;
    END IF;

    -- Read sandbox_id without a lock first so we always lock tools_sandboxes
    -- before session_sandbox_bindings (global lock order: sessions ->
    -- tools_sandboxes -> session_sandbox_bindings -> checkout_writer_leases -> tools_sandbox_cleanup).
    SELECT b.sandbox_id INTO v_sandbox_id
      FROM ${s}.session_sandbox_bindings b
     WHERE b.session_id = p_session_id
       AND b.lifetime_id = p_lifetime_id;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF v_sandbox_id IS NOT NULL THEN
        SELECT * INTO v_sandbox
          FROM ${s}.tools_sandboxes
         WHERE sandbox_id = v_sandbox_id
         FOR UPDATE;
    END IF;

    SELECT * INTO v_binding
      FROM ${s}.session_sandbox_bindings
     WHERE session_id = p_session_id
       AND lifetime_id = p_lifetime_id
     FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF v_binding.membership_state IN ('detached', 'revoked') THEN
        RETURN;
    END IF;

    IF v_binding.kind = 'null' THEN
        UPDATE ${s}.session_sandbox_bindings
           SET membership_state = 'revoked',
               revocation_reason = COALESCE(revocation_reason, 'deleted'),
               revoked_at = COALESCE(revoked_at, now()),
               updated_at = now()
         WHERE session_id = p_session_id
           AND lifetime_id = p_lifetime_id;
        RETURN;
    END IF;

    IF v_sandbox.sandbox_id IS NULL THEN
        RETURN;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM ${s}.checkout_writer_leases
         WHERE sandbox_id = v_sandbox.sandbox_id
           AND lifetime_id = p_lifetime_id
    ) INTO v_has_leases;

    IF v_binding.kind = 'dedicated' THEN
        IF v_sandbox.allocation_id IS NOT NULL THEN
            v_binding_obj := jsonb_build_object(
                'sandboxId', v_sandbox.sandbox_id,
                'allocationId', v_sandbox.allocation_id,
                'providerId', v_sandbox.provider_id,
                'profileId', v_sandbox.profile_id,
                'profileRevision', v_sandbox.profile_revision,
                'ownerId', v_sandbox.owner_id,
                'lifetime', v_sandbox.lifetime
            );

            INSERT INTO ${s}.tools_sandbox_cleanup (
                scope, sandbox_id, session_id, lifetime_id, allocation_id, provider_id, release_payload
            )
            VALUES (
                'resource',
                v_sandbox.sandbox_id,
                p_session_id,
                p_lifetime_id,
                v_sandbox.allocation_id,
                v_sandbox.provider_id,
                jsonb_build_object('binding', v_binding_obj)
            )
            ON CONFLICT (sandbox_id, allocation_id) WHERE scope = 'resource' DO NOTHING
            RETURNING cleanup_id INTO v_inserted_cleanup_id;

            v_cleanup_status := 'pending';
            IF v_inserted_cleanup_id IS NULL THEN
                SELECT c.status INTO v_cleanup_status
                  FROM ${s}.tools_sandbox_cleanup c
                 WHERE c.sandbox_id = v_sandbox.sandbox_id
                   AND c.allocation_id = v_sandbox.allocation_id
                   AND c.scope = 'resource'
                 FOR UPDATE;
            END IF;

            v_pod_gone := v_cleanup_status = 'completed';
        END IF;

        IF NOT v_pod_gone THEN
            UPDATE ${s}.session_sandbox_bindings
               SET membership_state = 'detaching',
                   revocation_reason = COALESCE(revocation_reason, 'deleted'),
                   revoked_at = COALESCE(revoked_at, now()),
                   updated_at = now()
             WHERE session_id = p_session_id
               AND lifetime_id = p_lifetime_id;

            UPDATE ${s}.tools_sandboxes
               SET compute_state = CASE WHEN compute_state = 'deleted' THEN 'deleted' ELSE 'deleting' END,
                   version = version + 1,
                   updated_at = now()
             WHERE sandbox_id = v_sandbox.sandbox_id;
        ELSIF v_has_leases THEN
            -- No pod is left, but the lifetime still holds checkout writer leases, and a save outside the pod can still run:
            -- route through detaching + session cleanup so leases are explicitly released before deletion.
            UPDATE ${s}.session_sandbox_bindings
               SET membership_state = 'detaching',
                   revocation_reason = COALESCE(revocation_reason, 'deleted'),
                   revoked_at = COALESCE(revoked_at, now()),
                   updated_at = now()
             WHERE session_id = p_session_id
               AND lifetime_id = p_lifetime_id;

            UPDATE ${s}.tools_sandboxes
               SET compute_state = CASE WHEN compute_state = 'deleted' THEN 'deleted' ELSE 'deleting' END,
                   allocation_id = NULL,
                   version = version + 1,
                   updated_at = now()
             WHERE sandbox_id = v_sandbox.sandbox_id;

            INSERT INTO ${s}.tools_sandbox_cleanup (
                scope, sandbox_id, session_id, lifetime_id, allocation_id, provider_id, release_payload
            )
            VALUES (
                'session',
                v_sandbox.sandbox_id,
                p_session_id,
                p_lifetime_id,
                NULL,
                v_sandbox.provider_id,
                jsonb_build_object(
                    'member', jsonb_build_object('sessionId', p_session_id, 'lifetimeId', p_lifetime_id)
                )
            )
            ON CONFLICT (sandbox_id, lifetime_id) WHERE scope = 'session' DO NOTHING;
        ELSE
            -- No pod is left and nothing holds a lease: revoke and mark deleted immediately.
            UPDATE ${s}.session_sandbox_bindings
               SET membership_state = 'revoked',
                   revocation_reason = COALESCE(revocation_reason, 'deleted'),
                   revoked_at = COALESCE(revoked_at, now()),
                   updated_at = now()
             WHERE session_id = p_session_id
               AND lifetime_id = p_lifetime_id;

            UPDATE ${s}.tools_sandboxes
               SET compute_state = 'deleted',
                   deleted_at = COALESCE(deleted_at, now()),
                   version = version + 1,
                   updated_at = now()
             WHERE sandbox_id = v_sandbox.sandbox_id
               AND compute_state <> 'deleted';
        END IF;
        RETURN;
    END IF;

    -- Shared sandbox member: never delete or release the shared allocation here.
    IF v_binding.kind = 'shared' THEN
        IF ((v_binding.acquire_attempted OR v_binding.agent_lease_epoch > 0 OR v_binding.control_lease_epoch > 0)
            AND v_sandbox.allocation_id IS NOT NULL)
           OR v_has_leases THEN
            UPDATE ${s}.session_sandbox_bindings
               SET membership_state = 'detaching',
                   revocation_reason = COALESCE(revocation_reason, 'deleted'),
                   revoked_at = COALESCE(revoked_at, now()),
                   updated_at = now()
             WHERE session_id = p_session_id
               AND lifetime_id = p_lifetime_id;

            UPDATE ${s}.tools_sandboxes
               SET version = version + 1,
                   updated_at = now()
             WHERE sandbox_id = v_sandbox.sandbox_id;

            IF v_sandbox.allocation_id IS NOT NULL THEN
                v_binding_obj := jsonb_build_object(
                    'sandboxId', v_sandbox.sandbox_id,
                    'allocationId', v_sandbox.allocation_id,
                    'providerId', v_sandbox.provider_id,
                    'profileId', v_sandbox.profile_id,
                    'profileRevision', v_sandbox.profile_revision,
                    'ownerId', v_sandbox.owner_id,
                    'lifetime', v_sandbox.lifetime
                );
                INSERT INTO ${s}.tools_sandbox_cleanup (
                    scope, sandbox_id, session_id, lifetime_id, allocation_id, provider_id, release_payload
                )
                VALUES (
                    'session',
                    v_sandbox.sandbox_id,
                    p_session_id,
                    p_lifetime_id,
                    v_sandbox.allocation_id,
                    v_sandbox.provider_id,
                    jsonb_build_object(
                        'binding', v_binding_obj,
                        'member', jsonb_build_object('sessionId', p_session_id, 'lifetimeId', p_lifetime_id)
                    )
                )
                ON CONFLICT (sandbox_id, lifetime_id) WHERE scope = 'session' DO NOTHING;
            ELSE
                INSERT INTO ${s}.tools_sandbox_cleanup (
                    scope, sandbox_id, session_id, lifetime_id, allocation_id, provider_id, release_payload
                )
                VALUES (
                    'session',
                    v_sandbox.sandbox_id,
                    p_session_id,
                    p_lifetime_id,
                    NULL,
                    v_sandbox.provider_id,
                    jsonb_build_object(
                        'member', jsonb_build_object('sessionId', p_session_id, 'lifetimeId', p_lifetime_id)
                    )
                )
                ON CONFLICT (sandbox_id, lifetime_id) WHERE scope = 'session' DO NOTHING;
            END IF;
        ELSE
            -- Member left before any acquisition intent and holds no leases: end membership immediately.
            UPDATE ${s}.session_sandbox_bindings
               SET membership_state = 'revoked',
                   revocation_reason = COALESCE(revocation_reason, 'deleted'),
                   revoked_at = COALESCE(revoked_at, now()),
                   updated_at = now()
             WHERE session_id = p_session_id
               AND lifetime_id = p_lifetime_id;

            UPDATE ${s}.tools_sandboxes
               SET version = version + 1,
                   updated_at = now()
             WHERE sandbox_id = v_sandbox.sandbox_id;
        END IF;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_tools_sandbox_on_session_soft_delete()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
        PERFORM ${s}.cms_tools_sandbox_enqueue_session_cleanup(NEW.session_id, NEW.lifetime_id);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_tools_sandbox_on_session_purge()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM ${s}.cms_tools_sandbox_enqueue_session_cleanup(OLD.session_id, OLD.lifetime_id);
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

-- Baseline: 0109, and the durable sandbox binding.
-- TLA+: docs/formal/session-consistency/TurnConsistency.tla TStart
CREATE OR REPLACE FUNCTION ${s}.cms_turn_start_v2(
    p_session TEXT,
    p_turn    INT,
    p_records JSONB,
    p_worker  TEXT,
    p_attempt TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
    v_high         INT;
    v_lifetime_id  TEXT;
    v_binding_kind TEXT;
    v_attempt      TEXT := NULLIF(BTRIM(p_attempt), '');
BEGIN
    SELECT x.turn_high, x.lifetime_id
      INTO v_high, v_lifetime_id
      FROM ${s}.sessions x
     WHERE x.session_id = p_session
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('stopped', false, 'controls', '[]'::jsonb);
    END IF;

    SELECT b.kind INTO v_binding_kind
      FROM ${s}.session_sandbox_bindings b
     WHERE b.session_id = p_session
       AND b.lifetime_id = v_lifetime_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SANDBOX_BINDING_MISSING: session % lifetime % has no durable sandbox binding',
            p_session, v_lifetime_id;
    END IF;

    IF p_turn < v_high THEN
        RETURN '{"stale":true}'::jsonb;
    END IF;
    INSERT INTO ${s}.session_events (session_id, event_type, data, worker_node_id)
    SELECT p_session, r.rec->>'eventType', r.rec->'data', p_worker
      FROM jsonb_array_elements(COALESCE(p_records, '[]'::jsonb)) WITH ORDINALITY AS r(rec, ord)
     WHERE CASE WHEN jsonb_typeof(r.rec->'data'->'clientMessageIds') = 'array'
                     AND jsonb_array_length(r.rec->'data'->'clientMessageIds') > 0
                THEN NOT ${s}.cms_prompt_holds_any(p_session, r.rec->'data'->'clientMessageIds')
                ELSE p_turn > v_high
           END
     ORDER BY r.ord;
    UPDATE ${s}.sessions x
       SET active_turn_index   = p_turn,
           turn_high           = p_turn,
           active_turn_attempt = v_attempt,
           updated_at          = now()
     WHERE x.session_id = p_session;
    RETURN jsonb_build_object(
        'stopped', ${s}.cms_turn_is_stopped(p_session, p_turn),
        'controls', ${s}.cms_turn_open_controls_json(p_session, p_turn, 0));
END $$;

COMMIT;
`,
        // Step 9: batched backfill of explicit Worker (null) bindings BEFORE triggers and legacy turn gate go live.
        `
DO $binding_backfill$
DECLARE
    v_inserted INTEGER;
BEGIN
    LOOP
        INSERT INTO ${s}.session_sandbox_bindings (
            session_id,
            lifetime_id,
            kind,
            sandbox_id,
            membership_state,
            revocation_reason,
            revoked_at
        )
        SELECT
            sess.session_id,
            sess.lifetime_id,
            'null',
            NULL,
            CASE WHEN sess.deleted_at IS NULL THEN 'active' ELSE 'revoked' END,
            CASE WHEN sess.deleted_at IS NULL THEN NULL ELSE 'deleted' END,
            sess.deleted_at
        FROM ${s}.sessions sess
        LEFT JOIN ${s}.session_sandbox_bindings b
          ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
        WHERE b.session_id IS NULL
        LIMIT 5000
        ON CONFLICT (session_id, lifetime_id) DO NOTHING;
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        COMMIT;
        EXIT WHEN v_inserted = 0;
    END LOOP;
END
$binding_backfill$;
`,
        // Step 10a: install the deferred require-binding function + constraint trigger FIRST and commit.
        // CREATE CONSTRAINT TRIGGER waits for in-flight inserts; once committed, every new session
        // committed afterwards is guaranteed to be bound (or refused), eliminating the
        // race window where an old worker could insert an unbound row during the final gap backfill.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

-- TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla CreateDedicatedSession
-- TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla RestoreDedicatedSession
-- NB1 & B3 Parent Ruling:
--   * Brand-new root sessions or children of Worker ('null') parents that commit without
--     naming a sandbox receive an explicit Worker ('null') binding at commit.
--   * Restoring a formerly Dedicated or Shared session without writing a binding in the
--     same transaction is refused (23514 SANDBOX_BINDING_MISSING).
--   * Creating a child session whose parent's current binding is managed ('dedicated' or
--     'shared') without writing the inherited managed binding in the same transaction is
--     refused (23514 SANDBOX_BINDING_MISSING), preventing silent isolation downgrades in
--     a mixed-version rollout.
CREATE OR REPLACE FUNCTION ${s}.cms_tools_sandbox_require_session_binding()
RETURNS TRIGGER AS $$
DECLARE
    v_deleted_at  TIMESTAMPTZ;
    v_parent_kind TEXT;
BEGIN
    SELECT x.deleted_at INTO v_deleted_at
      FROM ${s}.sessions x
     WHERE x.session_id = NEW.session_id
       AND x.lifetime_id = NEW.lifetime_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF EXISTS (
        SELECT 1 FROM ${s}.session_sandbox_bindings b
         WHERE b.session_id = NEW.session_id
           AND b.lifetime_id = NEW.lifetime_id
    ) THEN
        RETURN NULL;
    END IF;

    IF EXISTS (
        SELECT 1 FROM ${s}.session_sandbox_bindings b
         WHERE b.session_id = NEW.session_id
           AND b.kind <> 'null'
    ) THEN
        RAISE EXCEPTION 'SANDBOX_BINDING_MISSING: managed session % lifetime % cannot commit without a durable sandbox binding',
            NEW.session_id, NEW.lifetime_id
            USING ERRCODE = '23514';
    END IF;

    IF NEW.parent_session_id IS NOT NULL THEN
        SELECT b.kind INTO v_parent_kind
          FROM ${s}.sessions p
          JOIN ${s}.session_sandbox_bindings b
            ON b.session_id = p.session_id AND b.lifetime_id = p.lifetime_id
         WHERE p.session_id = NEW.parent_session_id;
        IF FOUND AND v_parent_kind <> 'null' THEN
            RAISE EXCEPTION 'SANDBOX_BINDING_MISSING: child session % of managed parent % cannot default to Worker binding',
                NEW.session_id, NEW.parent_session_id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    INSERT INTO ${s}.session_sandbox_bindings (
        session_id,
        lifetime_id,
        kind,
        sandbox_id,
        membership_state,
        revocation_reason,
        revoked_at
    )
    VALUES (
        NEW.session_id,
        NEW.lifetime_id,
        'null',
        NULL,
        CASE WHEN v_deleted_at IS NULL THEN 'active' ELSE 'revoked' END,
        CASE WHEN v_deleted_at IS NULL THEN NULL ELSE 'deleted' END,
        v_deleted_at
    )
    ON CONFLICT (session_id, lifetime_id) DO NOTHING;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DO $lt_install_req_trg$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass(format('%I.%I', '${lit}', 'sessions'))
           AND tgname = 'trg_tools_sandbox_require_binding'
           AND NOT tgisinternal
    ) THEN
        CREATE CONSTRAINT TRIGGER trg_tools_sandbox_require_binding
            AFTER INSERT OR UPDATE OF lifetime_id ON ${s}.sessions
            DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW
            EXECUTE FUNCTION ${s}.cms_tools_sandbox_require_session_binding();
    END IF;
END
$lt_install_req_trg$;
COMMIT;
`,
        // Step 10b: final gap backfill (now safely closed behind the 10a trigger),
        // catalog-conditional soft-delete & purge cleanup triggers, managed-only legacy
        // cms_turn_start gate, and durable backfill-completion marker.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Final gap backfill for any row inserted between step 9 and step 10a.
INSERT INTO ${s}.session_sandbox_bindings (
    session_id,
    lifetime_id,
    kind,
    sandbox_id,
    membership_state,
    revocation_reason,
    revoked_at
)
SELECT
    sess.session_id,
    sess.lifetime_id,
    'null',
    NULL,
    CASE WHEN sess.deleted_at IS NULL THEN 'active' ELSE 'revoked' END,
    CASE WHEN sess.deleted_at IS NULL THEN NULL ELSE 'deleted' END,
    sess.deleted_at
FROM ${s}.sessions sess
LEFT JOIN ${s}.session_sandbox_bindings b
  ON b.session_id = sess.session_id AND b.lifetime_id = sess.lifetime_id
WHERE b.session_id IS NULL
ON CONFLICT (session_id, lifetime_id) DO NOTHING;

-- TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla SoftDeleteSession
-- TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla PurgeDeletedSession
DO $lt_install_del_trgs$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${lit}', 'sessions'));
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_table
           AND tgname = 'trg_tools_sandbox_session_soft_delete'
           AND NOT tgisinternal
    ) THEN
        CREATE TRIGGER trg_tools_sandbox_session_soft_delete
            AFTER UPDATE OF deleted_at ON ${s}.sessions
            FOR EACH ROW
            WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
            EXECUTE FUNCTION ${s}.cms_tools_sandbox_on_session_soft_delete();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_table
           AND tgname = 'trg_tools_sandbox_session_purge'
           AND NOT tgisinternal
    ) THEN
        CREATE TRIGGER trg_tools_sandbox_session_purge
            BEFORE DELETE ON ${s}.sessions
            FOR EACH ROW
            EXECUTE FUNCTION ${s}.cms_tools_sandbox_on_session_purge();
    END IF;
END
$lt_install_del_trgs$;

-- Legacy 5-arg cms_turn_start (baseline: 0109, zero overload collision if 0109 is re-run):
-- refuses old workers on managed (dedicated/shared) sessions only; Worker (null) sessions
-- continue without refusal. Updated workers invoke cms_turn_start_v2.
CREATE OR REPLACE FUNCTION ${s}.cms_turn_start(
    p_session TEXT,
    p_turn    INT,
    p_records JSONB,
    p_worker  TEXT,
    p_attempt TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
    v_lifetime_id  TEXT;
    v_binding_kind TEXT;
BEGIN
    SELECT x.lifetime_id INTO v_lifetime_id
      FROM ${s}.sessions x
     WHERE x.session_id = p_session
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('stopped', false, 'controls', '[]'::jsonb);
    END IF;

    SELECT b.kind INTO v_binding_kind
      FROM ${s}.session_sandbox_bindings b
     WHERE b.session_id = p_session
       AND b.lifetime_id = v_lifetime_id;
    IF FOUND AND v_binding_kind <> 'null' THEN
        RAISE EXCEPTION 'INCOMPATIBLE_WORKER: worker does not support ToolsSandbox for managed session % (kind=%)',
            p_session, v_binding_kind;
    END IF;

    RETURN ${s}.cms_turn_start_v2(p_session, p_turn, p_records, p_worker, p_attempt);
END $$;

-- MG-m1: record durable backfill-completion marker after the final gap backfill and
-- triggers are installed so subsequent worker starts verify readiness in O(1) without
-- scanning sessions LEFT JOIN session_sandbox_bindings.
INSERT INTO ${s}.tools_sandbox_migration_markers (marker_key)
VALUES ('0115_backfill_complete')
ON CONFLICT (marker_key) DO NOTHING;

COMMIT;
`,
    ];
}

function lockParent(s: string): string {
    return `
    IF p_parent_session_id IS NOT NULL THEN
        SELECT COALESCE(parent.root_session_id, parent.session_id), parent.group_id, parent.deleted_at
          INTO v_root, v_parent_group, v_parent_deleted
          FROM ${s}.sessions parent
         WHERE parent.session_id = p_parent_session_id
         FOR SHARE;
        IF v_parent_deleted IS NOT NULL THEN
            RAISE EXCEPTION 'PARENT_DELETED: cannot create a session under a deleted parent';
        END IF;
    END IF;
    -- Absent parents remain allowed for system-agent bootstrap.
    v_root := COALESCE(v_root, p_session_id);
`;
}

function createSessionOverloadWithLifetime(s: string, arity: 6 | 8 | 9 | 10): string {
    const reasoning = arity >= 8;
    const group = arity === 8 || arity === 9;
    const mobile = arity >= 9;
    const visibility = arity === 10;
    const parameters = [
        "p_session_id TEXT", "p_model TEXT",
        ...(reasoning ? ["p_reasoning_effort TEXT"] : []),
        "p_parent_session_id TEXT", "p_is_system BOOLEAN", "p_agent_id TEXT", "p_splash TEXT",
        ...(reasoning ? ["p_group_id TEXT"] : []),
        ...(mobile ? ["p_splash_mobile TEXT"] : []),
        ...(visibility ? ["p_visibility TEXT"] : []),
    ];
    const fields = [
        ["session_id", "p_session_id"], ["model", "p_model"],
        ...(reasoning ? [["reasoning_effort", "v_reasoning_effort"]] : []),
        ["parent_session_id", "p_parent_session_id"], ["is_system", "p_is_system"],
        ["agent_id", "p_agent_id"], ["splash", "p_splash"],
        ...(mobile ? [["splash_mobile", "p_splash_mobile"]] : []),
        ...(group ? [["group_id", "v_group_id"]] : []),
        ...(visibility ? [["root_session_id", "v_root"], ["visibility", "v_visibility"]] : []),
    ];
    const metrics = arity === 8 ? "session_metrics" : "session_metric_summaries";
    return `
-- ${arity}-argument body (baseline: 0094); rotates lifetime_id on restoration only.
-- TLA+: docs/formal/workflow/resurrection/SessionResurrection.tla T1LockX, T1Commit, T3Commit, T5CreateX
CREATE OR REPLACE FUNCTION ${s}.cms_create_session(
    ${parameters.join(",\n    ")}
) RETURNS VOID AS $$
DECLARE
    v_root TEXT;
    v_parent_group TEXT;
    v_parent_deleted TIMESTAMPTZ;
    v_claimed TEXT;
    v_old_parent TEXT;
    v_deleted TIMESTAMPTZ;
    ${reasoning ? "v_reasoning_effort TEXT := NULLIF(BTRIM(p_reasoning_effort), '');" : ""}
    ${group ? "v_group_id TEXT := NULLIF(BTRIM(p_group_id), '');" : ""}
    ${visibility ? `v_visibility TEXT := CASE
        WHEN p_visibility IN ('private', 'shared_read', 'shared_write') THEN p_visibility
        ELSE 'private' END;` : ""}
BEGIN
${lockParent(s)}
    ${group ? "v_group_id := COALESCE(v_group_id, v_parent_group);" : ""}
    INSERT INTO ${s}.sessions (${fields.map(([column]) => column).join(", ")})
    VALUES (${fields.map(([, value]) => value).join(", ")})
    ON CONFLICT (session_id) DO NOTHING
    RETURNING session_id INTO v_claimed;

    IF v_claimed IS NULL THEN
        SELECT x.parent_session_id, x.deleted_at INTO v_old_parent, v_deleted
          FROM ${s}.sessions x WHERE x.session_id = p_session_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'SESSION_DISAPPEARED: session was purged during creation';
        END IF;
        IF v_deleted IS NOT NULL THEN
            IF v_old_parent IS DISTINCT FROM p_parent_session_id AND EXISTS (
                WITH RECURSIVE descendants(session_id) AS (
                    SELECT x.session_id FROM ${s}.sessions x WHERE x.parent_session_id = p_session_id
                    UNION
                    SELECT x.session_id FROM ${s}.sessions x
                    JOIN descendants d ON x.parent_session_id = d.session_id
                )
                SELECT 1 FROM descendants d JOIN ${s}.sessions x USING (session_id)
                WHERE x.deleted_at IS NULL
            ) THEN
                RAISE EXCEPTION 'SESSION_RESURRECTION_HAS_LIVE_DESCENDANTS: cannot change parent while descendants are live';
            END IF;
            PERFORM ${s}.cms_turn_lifetime_reset(p_session_id);
            UPDATE ${s}.sessions
               SET ${fields.filter(([column]) => column !== "session_id").map(([column, value]) => `${column} = ${value}`).join(",\n                   ")},
                   ${visibility ? "" : `root_session_id = CASE WHEN v_old_parent IS DISTINCT FROM p_parent_session_id
                       THEN v_root ELSE root_session_id END,`}
                   lifetime_id = gen_random_uuid()::text,
                   deleted_at = NULL,
                   updated_at = now(),
                   state = 'pending',
                   orchestration_id = NULL,
                   last_error = NULL,
                   last_active_at = NULL,
                   current_iteration = 0,
                   wait_reason = NULL,
                   title_locked = FALSE
             WHERE session_id = p_session_id;
        END IF;
    END IF;

    INSERT INTO ${s}.${metrics}
        (session_id, agent_id, model, ${reasoning ? "reasoning_effort, " : ""}parent_session_id)
    VALUES
        (p_session_id, p_agent_id, p_model, ${reasoning ? "v_reasoning_effort, " : ""}p_parent_session_id)
    ON CONFLICT (session_id) DO ${reasoning ? `UPDATE
    SET agent_id = COALESCE(${s}.${metrics}.agent_id, EXCLUDED.agent_id),
        model = COALESCE(${s}.${metrics}.model, EXCLUDED.model),
        reasoning_effort = COALESCE(${s}.${metrics}.reasoning_effort, EXCLUDED.reasoning_effort),
        parent_session_id = COALESCE(${s}.${metrics}.parent_session_id, EXCLUDED.parent_session_id),
        updated_at = now()` : "NOTHING"};
END;
$$ LANGUAGE plpgsql;
`;
}
