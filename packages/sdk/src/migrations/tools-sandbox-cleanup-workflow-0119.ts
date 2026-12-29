/**
 * Migration 0119 — ToolsSandbox cleanup as a locked system Workflow (revision 3):
 * control row, immutable marker on Workflow sessions, immutable marker + attestation
 * columns on workflow_runs, partial unique index for one active marked live run,
 * cms_create_workflow_session stamping the marker at shell insert, and an active-run
 * soft-delete guard on marked Workflow sessions.
 *
 * Uses `steps` (individually autocommitted, idempotent statements) with
 * catalog-conditional DDL under a 5 s lock_timeout so live traffic and reruns
 * never contend unnecessarily, CHECK constraints validate in separate
 * transactions under SHARE UPDATE EXCLUSIVE, and partial indexes build
 * CONCURRENTLY after dropping any invalid leftover index.
 */
export function toolsSandboxCleanupWorkflowMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    const name = schema.replace(/'/g, "''");
    const dropInvalidIndex = (indexName: string, tag: string) => `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $${tag}$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = '${name}'
          AND c.relname = '${indexName}'
          AND NOT i.indisvalid
    ) THEN
        EXECUTE format('DROP INDEX %I.%I', '${name}', '${indexName}');
    END IF;
END
$${tag}$;
COMMIT;
`;
    return [
        // Step 1: Control row table (one row per system Workflow ref; independent of manager session lifecycle).
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS ${s}.system_workflow_control (
    ref                     TEXT        PRIMARY KEY CHECK (length(btrim(ref)) > 0),
    min_version             TEXT        NOT NULL CHECK (length(btrim(min_version)) > 0),
    min_version_sha256      TEXT        NOT NULL CHECK (length(btrim(min_version_sha256)) > 0),
    hold_kind               TEXT,
    hold_run_id             TEXT,
    hold_lifetime_id        TEXT,
    hold_at                 TIMESTAMPTZ,
    last_pass               JSONB,
    pass_count              BIGINT      NOT NULL DEFAULT 0 CHECK (pass_count >= 0),
    providerless_pass_count BIGINT      NOT NULL DEFAULT 0 CHECK (providerless_pass_count >= 0),
    CONSTRAINT system_workflow_control_hold_check CHECK (
        (hold_kind IS NULL AND hold_run_id IS NULL AND hold_lifetime_id IS NULL AND hold_at IS NULL)
        OR
        (hold_kind IN ('stop', 'cancel')
         AND hold_run_id IS NOT NULL AND length(btrim(hold_run_id)) > 0
         AND hold_lifetime_id IS NOT NULL AND length(btrim(hold_lifetime_id)) > 0
         AND hold_at IS NOT NULL)
    )
);

COMMIT;
`,
        // Step 2: workflow_runs marker + attestation columns, NOT VALID check, and immutability trigger.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION ${s}.workflow_forbid_system_run_attestation_change() RETURNS TRIGGER AS $fn$
BEGIN
    IF NEW.system_ref IS DISTINCT FROM OLD.system_ref
       OR NEW.system_version IS DISTINCT FROM OLD.system_version
       OR NEW.system_yaml_sha256 IS DISTINCT FROM OLD.system_yaml_sha256
       OR NEW.system_manager_lifetime_id IS DISTINCT FROM OLD.system_manager_lifetime_id THEN
        RAISE EXCEPTION 'SYSTEM_WORKFLOW_LOCKED: workflow_runs system marker and attestation cannot be changed after insert'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DO $syswf_runs$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'workflow_runs'));
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_table AND a.attname = 'system_ref' AND NOT a.attisdropped
    ) THEN
        ALTER TABLE ${s}.workflow_runs ADD COLUMN system_ref TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_table AND a.attname = 'system_version' AND NOT a.attisdropped
    ) THEN
        ALTER TABLE ${s}.workflow_runs ADD COLUMN system_version TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_table AND a.attname = 'system_yaml_sha256' AND NOT a.attisdropped
    ) THEN
        ALTER TABLE ${s}.workflow_runs ADD COLUMN system_yaml_sha256 TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_table AND a.attname = 'system_manager_lifetime_id' AND NOT a.attisdropped
    ) THEN
        ALTER TABLE ${s}.workflow_runs ADD COLUMN system_manager_lifetime_id TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'workflow_runs_system_attestation_check'
    ) THEN
        ALTER TABLE ${s}.workflow_runs
            ADD CONSTRAINT workflow_runs_system_attestation_check CHECK (
                (system_ref IS NULL
                 AND system_version IS NULL
                 AND system_yaml_sha256 IS NULL
                 AND system_manager_lifetime_id IS NULL)
                OR
                (system_ref IS NOT NULL AND length(btrim(system_ref)) > 0
                 AND system_version IS NOT NULL AND length(btrim(system_version)) > 0
                 AND system_yaml_sha256 IS NOT NULL AND length(btrim(system_yaml_sha256)) > 0
                 AND system_manager_lifetime_id IS NOT NULL AND length(btrim(system_manager_lifetime_id)) > 0)
            ) NOT VALID;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger t
         WHERE t.tgrelid = v_table
           AND t.tgname = 'workflow_runs_system_ref_immutable'
           AND NOT t.tgisinternal
    ) THEN
        CREATE TRIGGER workflow_runs_system_ref_immutable
            BEFORE UPDATE OF system_ref, system_version, system_yaml_sha256, system_manager_lifetime_id
            ON ${s}.workflow_runs
            FOR EACH ROW
            WHEN (
                NEW.system_ref IS DISTINCT FROM OLD.system_ref
                OR NEW.system_version IS DISTINCT FROM OLD.system_version
                OR NEW.system_yaml_sha256 IS DISTINCT FROM OLD.system_yaml_sha256
                OR NEW.system_manager_lifetime_id IS DISTINCT FROM OLD.system_manager_lifetime_id
            )
            EXECUTE FUNCTION ${s}.workflow_forbid_system_run_attestation_change();
    END IF;
END
$syswf_runs$;

COMMIT;
`,
        // Step 3: Validate workflow_runs_system_attestation_check under SHARE UPDATE EXCLUSIVE.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $validate_runs_sysref$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'workflow_runs'));
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'workflow_runs_system_attestation_check'
           AND NOT c.convalidated
    ) THEN
        ALTER TABLE ${s}.workflow_runs VALIDATE CONSTRAINT workflow_runs_system_attestation_check;
    END IF;
END
$validate_runs_sysref$;
COMMIT;
`,
        // Step 4: sessions.system_ref column, NOT VALID check, immutability trigger, and active-run soft-delete guard.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION ${s}.workflow_forbid_system_ref_change() RETURNS TRIGGER AS $fn$
BEGIN
    IF NEW.system_ref IS DISTINCT FROM OLD.system_ref THEN
        RAISE EXCEPTION 'SYSTEM_WORKFLOW_LOCKED: %.system_ref cannot be changed after insert', TG_TABLE_NAME
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.workflow_guard_marked_session_delete() RETURNS TRIGGER AS $fn$
BEGIN
    IF OLD.system_ref IS NOT NULL AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
        IF EXISTS (
            SELECT 1
              FROM ${s}.workflow_runs r
             WHERE r.workflow_session_id = OLD.session_id
               AND r.system_ref IS NOT NULL
               AND r.status IN ('admitted', 'running', 'paused')
        ) THEN
            RAISE EXCEPTION 'SYSTEM_WORKFLOW_LOCKED: cannot soft-delete marked system workflow session % while its marked run is active', OLD.session_id
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DO $syswf_sessions$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'sessions'));
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = v_table
           AND a.attname = 'system_ref'
           AND NOT a.attisdropped
    ) THEN
        ALTER TABLE ${s}.sessions ADD COLUMN system_ref TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'sessions_system_ref_check'
    ) THEN
        ALTER TABLE ${s}.sessions
            ADD CONSTRAINT sessions_system_ref_check
            CHECK (system_ref IS NULL OR (session_kind = 'workflow' AND length(btrim(system_ref)) > 0)) NOT VALID;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger t
         WHERE t.tgrelid = v_table
           AND t.tgname = 'sessions_system_ref_immutable'
           AND NOT t.tgisinternal
    ) THEN
        CREATE TRIGGER sessions_system_ref_immutable
            BEFORE UPDATE OF system_ref ON ${s}.sessions
            FOR EACH ROW
            WHEN (NEW.system_ref IS DISTINCT FROM OLD.system_ref)
            EXECUTE FUNCTION ${s}.workflow_forbid_system_ref_change();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger t
         WHERE t.tgrelid = v_table
           AND t.tgname = 'sessions_system_ref_delete_guard'
           AND NOT t.tgisinternal
    ) THEN
        CREATE TRIGGER sessions_system_ref_delete_guard
            BEFORE UPDATE OF deleted_at ON ${s}.sessions
            FOR EACH ROW
            WHEN (OLD.system_ref IS NOT NULL AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
            EXECUTE FUNCTION ${s}.workflow_guard_marked_session_delete();
    END IF;
END
$syswf_sessions$;

COMMIT;
`,
        // Step 5: Validate sessions_system_ref_check under SHARE UPDATE EXCLUSIVE.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $validate_sessions_sysref$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'sessions'));
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'sessions_system_ref_check'
           AND NOT c.convalidated
    ) THEN
        ALTER TABLE ${s}.sessions VALIDATE CONSTRAINT sessions_system_ref_check;
    END IF;
END
$validate_sessions_sysref$;
COMMIT;
`,
        // Step 6: Replace cms_create_workflow_session (writes system_ref at shell insert; 3-arg callers stay valid)
        // and update workflow_on_owner_session_ended so archiving the owner cancels active marked runs BEFORE
        // soft-deleting their marked Workflow sessions.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS ${s}.cms_create_workflow_session(TEXT, TEXT, JSONB);
CREATE OR REPLACE FUNCTION ${s}.cms_create_workflow_session(
    p_session_id        TEXT,
    p_parent_session_id TEXT,
    p_creation_config   JSONB,
    p_system_ref        TEXT DEFAULT NULL
) RETURNS BOOLEAN AS $fn$
DECLARE
    v_root           TEXT;
    v_parent_group   TEXT;
    v_parent_deleted TIMESTAMPTZ;
    v_parent_kind    TEXT;
    v_claimed        TEXT;
    v_lifetime_id    TEXT;
BEGIN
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

    INSERT INTO ${s}.sessions
        (session_id, parent_session_id, is_system, group_id, root_session_id, visibility, session_kind, creation_config, system_ref)
    VALUES
        (p_session_id, p_parent_session_id, FALSE, v_parent_group, v_root, 'private', 'workflow', p_creation_config, p_system_ref)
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
$fn$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.workflow_on_owner_session_ended() RETURNS TRIGGER AS $fn$
DECLARE
    v_envelope CONSTANT TEXT := '{"code":"cancelled","message":"The session that owns this Workflow ended, so the Workflow was canceled."}';
    v_ended INTEGER;
BEGIN
    IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
        UPDATE ${s}.session_workflow_definitions
           SET deleted_at = now(), deleted_by = '{"kind":"system","name":"owner-session-deleted"}', updated_at = now()
         WHERE owner_session_id = NEW.session_id AND deleted_at IS NULL;
        PERFORM 1 FROM ${s}.sessions
          WHERE parent_session_id = NEW.session_id AND session_kind = 'workflow' AND deleted_at IS NULL
          ORDER BY session_id
          FOR NO KEY UPDATE;
        -- Cancel active marked system runs before soft-deleting their Workflow sessions so the
        -- active-run soft-delete guard allows the owner-ended cascade while unmarked Workflows
        -- keep their existing workflow_on_session_deleted path unchanged.
        PERFORM 1 FROM ${s}.workflow_runs AS run
          JOIN ${s}.sessions AS child ON child.session_id = run.workflow_session_id
         WHERE child.parent_session_id = NEW.session_id AND child.session_kind = 'workflow'
           AND run.system_ref IS NOT NULL
           AND run.mode IN ('live', 'test') AND run.status IN ('admitted', 'running', 'paused')
         ORDER BY run.run_id
           FOR UPDATE OF run;
        UPDATE ${s}.workflow_node_executions AS node
           SET state = 'completed', outcome = 'cancelled', result_kind = 'runtime_error',
               error = v_envelope, output = NULL, winner = 'delete', completed_at = now()
          FROM ${s}.workflow_runs AS run, ${s}.sessions AS child
         WHERE run.run_id = node.run_id
           AND run.workflow_session_id = child.session_id
           AND child.parent_session_id = NEW.session_id AND child.session_kind = 'workflow'
           AND run.system_ref IS NOT NULL
           AND run.mode IN ('live', 'test') AND run.status IN ('admitted', 'running', 'paused')
           AND node.state = 'pending';
        UPDATE ${s}.workflow_runs AS run
           SET status = 'cancelled', paused_from = NULL, terminal_error = v_envelope, updated_at = now(), finished_at = now()
          FROM ${s}.sessions AS child
         WHERE run.workflow_session_id = child.session_id
           AND child.parent_session_id = NEW.session_id AND child.session_kind = 'workflow'
           AND run.system_ref IS NOT NULL
           AND run.mode IN ('live', 'test') AND run.status IN ('admitted', 'running', 'paused');
        UPDATE ${s}.sessions
           SET deleted_at = now(), updated_at = now()
         WHERE parent_session_id = NEW.session_id AND session_kind = 'workflow' AND deleted_at IS NULL;
    ELSIF NEW.state IN ('completed', 'cancelled', 'failed') AND OLD.state IS DISTINCT FROM NEW.state THEN
        PERFORM 1 FROM ${s}.sessions
          WHERE parent_session_id = NEW.session_id AND session_kind = 'workflow' AND deleted_at IS NULL
          ORDER BY session_id
          FOR NO KEY UPDATE;
        PERFORM 1 FROM ${s}.workflow_runs AS run
          JOIN ${s}.sessions AS child ON child.session_id = run.workflow_session_id
         WHERE child.parent_session_id = NEW.session_id AND child.session_kind = 'workflow'
           AND run.mode IN ('live', 'test') AND run.status IN ('admitted', 'running', 'paused')
         ORDER BY run.run_id
           FOR UPDATE OF run;
        UPDATE ${s}.workflow_node_executions AS node
           SET state = 'completed', outcome = 'cancelled', result_kind = 'runtime_error',
               error = v_envelope, output = NULL, winner = 'delete', completed_at = now()
          FROM ${s}.workflow_runs AS run, ${s}.sessions AS child
         WHERE run.run_id = node.run_id
           AND run.workflow_session_id = child.session_id
           AND child.parent_session_id = NEW.session_id AND child.session_kind = 'workflow'
           AND run.mode IN ('live', 'test') AND run.status IN ('admitted', 'running', 'paused')
           AND node.state = 'pending';
        WITH ended AS (
            UPDATE ${s}.workflow_runs AS run
               SET status = 'cancelled', paused_from = NULL, terminal_error = v_envelope, updated_at = now(), finished_at = now()
              FROM ${s}.sessions AS child
             WHERE run.workflow_session_id = child.session_id
               AND child.parent_session_id = NEW.session_id AND child.session_kind = 'workflow'
               AND run.mode IN ('live', 'test') AND run.status IN ('admitted', 'running', 'paused')
            RETURNING run.run_id, run.workflow_session_id, run.mode
        ), recorded AS (
            SELECT ${s}.workflow_record_terminal_outcome(run_id) AS ignored
              FROM ended
             WHERE mode = 'live'
        ), updated AS (
            UPDATE ${s}.sessions
               SET state = 'cancelled', updated_at = now()
             WHERE session_id IN (SELECT workflow_session_id FROM ended) AND deleted_at IS NULL
            RETURNING session_id
        )
        SELECT count(*) INTO v_ended
          FROM updated
          CROSS JOIN (SELECT count(*) FROM recorded) AS retained;
    END IF;
    RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;

COMMIT;
`,
        // Steps 7-12: Partial unique index enforcing one active marked live run per system_ref,
        // plus lookup partial indexes on workflow_runs and sessions.
        dropInvalidIndex("workflow_runs_one_active_system", "syswf_one_active_idx"),
        `
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workflow_runs_one_active_system
    ON ${s}.workflow_runs (system_ref)
    WHERE system_ref IS NOT NULL
      AND mode = 'live'
      AND status IN ('admitted', 'running', 'paused');
`,
        dropInvalidIndex("workflow_runs_by_system_ref", "syswf_runs_idx"),
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_runs_by_system_ref
    ON ${s}.workflow_runs (system_ref, created_at DESC, run_id DESC)
    WHERE system_ref IS NOT NULL;
`,
        dropInvalidIndex("sessions_by_system_ref", "syswf_sess_idx"),
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_by_system_ref
    ON ${s}.sessions (system_ref)
    WHERE system_ref IS NOT NULL;
`,
    ];
}
