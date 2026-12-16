/**
 * Migration 0116 — set-based identity filters in the session-group listings.
 *
 * 0112 left identity sessions out of cms_list_session_groups (both overloads) with a per-row call of
 * cms_is_identity_session(): a SQL function the planner cannot inline (its body is an EXISTS subquery), so every
 * candidate row ran a separate two-lookup query. With 3,000 managed sessions and no identity session at all, the group
 * listings ran several times slower than main's bodies; cms_list_group_sessions paid two key lookups per listed row.
 *
 * Same bodies as 0112, same results and isolation. Only the form of the identity filter changes; the root's identity is
 * read in the query, where the planner can join it, hash it, or read it from the partial index
 * idx_sessions_identity_owner (WHERE identity_mode = 'user'), which holds only identity sessions:
 *
 * - cms_list_session_groups(): a managed row is counted unless its root is an identity session, as NOT EXISTS over the
 *   root row (an anti-join against the identity sessions).
 * - cms_list_session_groups(provider, subject, is_admin): each placed row is left-joined to its root when that root is
 *   an identity session; a managed row counts only when there is none, and the viewer's own identity session counts.
 * - cms_list_group_sessions: "the root is an identity session" is an EXISTS on the root row instead of a left join of
 *   every root. The planner hashes the identity sessions once or looks up each root by key, whichever costs less.
 *
 * Each rewrite is cms_is_identity_session(sess.session_id) taken apart: for a managed row it is true exactly when the
 * row named by its root_session_id has identity_mode 'user'.
 *
 * cms_place_sessions_in_group (0112) reads the identity of the resolved root row it already fetches, with no extra
 * query, and cms_session_incarnation_bu fires only on an UPDATE that names the incarnation column; neither changes.
 * cms_is_identity_session stays for the single-row share and canvas-link guards. No index is added.
 *
 * Identity names (WO-457-IDENTITY-MODEL step A): sessions and Workflow runs gain `identity`, the one identity name a
 * session runs under. Rows written before this migration, and rows an older writer inserts during a rolling upgrade,
 * carry a legacy sentinel ('@legacy-default', '@legacy-user'; '@legacy-unbound-orphan' for a user row without a complete
 * owner binding, which never resolves). PilotSwarm pins each sentinel once to a registered identity (identity_legacy_pins)
 * and never remaps it while rows carry it. Names never change (trigger). Workflow runs copy their session's name and
 * owner binding at insert.
 *
 * Runs on every deployment, after 0112-0115. Idempotent (CREATE OR REPLACE, IF NOT EXISTS, guarded constraints).
 */
export function identityListingFilterMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
-- The identity name column (filled below) exists before the listing functions that read it.
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity TEXT;

-- ── cms_list_session_groups() (unscoped) ─────────────────────────
CREATE OR REPLACE FUNCTION ${s}.cms_list_session_groups()
RETURNS TABLE (
    group_id                  TEXT,
    title                     TEXT,
    description               TEXT,
    owner                     JSONB,
    metadata                  JSONB,
    member_count              INT,
    running_count             INT,
    waiting_count             INT,
    completed_count           INT,
    failed_count              INT,
    cancelled_count           INT,
    latest_activity_at        TIMESTAMPTZ,
    latest_summary_updated_at TIMESTAMPTZ,
    created_at                TIMESTAMPTZ,
    updated_at                TIMESTAMPTZ
) AS $$
DECLARE
    -- The current registered visibility of each stored identity name, from the caller (transaction-local
    -- pilotswarm.identity_visibility = {"open": [...], "private": [...]}). A name in neither list is not counted. A caller
    -- that sets nothing (a writer before this version) keeps the stored-name rule alone.
    v_vis     JSONB  := NULLIF(current_setting('pilotswarm.identity_visibility', true), '')::jsonb;
    v_open    TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'open', '[]'::jsonb)));
    v_private TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'private', '[]'::jsonb)));
BEGIN
    RETURN QUERY
    SELECT
        g.group_id,
        g.title,
        g.description,
        CASE WHEN u.user_id IS NULL THEN NULL ELSE jsonb_build_object(
            'provider', u.provider,
            'subject', u.subject,
            'email', u.email,
            'displayName', u.display_name
        ) END AS owner,
        g.metadata,
        COUNT(sess.session_id)::INT AS member_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('running', 'idle', 'pending'))::INT AS running_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('waiting', 'input_required'))::INT AS waiting_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'completed')::INT AS completed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('failed', 'error'))::INT AS failed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'cancelled')::INT AS cancelled_count,
        MAX(COALESCE(sess.last_active_at, sess.updated_at)) AS latest_activity_at,
        MAX(sess.summary_updated_at) AS latest_summary_updated_at,
        g.created_at,
        g.updated_at
    FROM ${s}.session_groups g
    LEFT JOIN ${s}.session_group_owners go ON go.group_id = g.group_id
    LEFT JOIN ${s}.users u ON u.user_id = go.user_id
    LEFT JOIN ${s}.sessions sess
        ON sess.group_id = g.group_id
       AND sess.deleted_at IS NULL
       -- no viewer here, so no identity session (nor any row of an identity tree) is counted:
       -- a managed row whose canonical root is a live root row, managed under the same identity name.
       AND sess.identity_mode = 'default'
       AND EXISTS (
            SELECT 1 FROM ${s}.sessions rr
             WHERE rr.session_id = COALESCE(sess.root_session_id, sess.session_id)
               AND rr.parent_session_id IS NULL AND rr.deleted_at IS NULL
               AND COALESCE(rr.root_session_id, rr.session_id) = rr.session_id
               AND rr.identity_mode = 'default'
               AND rr.identity = sess.identity
       )
       -- no viewer: only an identity that is currently open (not private, not owner-bound) is counted.
       AND (v_vis IS NULL OR sess.identity = ANY(v_open))
    GROUP BY g.group_id, g.title, g.description, u.user_id, u.provider, u.subject, u.email, u.display_name, g.metadata, g.created_at, g.updated_at
    ORDER BY MAX(sess.summary_updated_at) DESC NULLS LAST, g.updated_at DESC, g.group_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ── cms_list_session_groups (viewer-scoped overload) ─────────────
CREATE OR REPLACE FUNCTION ${s}.cms_list_session_groups(
    p_provider TEXT,
    p_subject  TEXT,
    p_is_admin BOOLEAN
) RETURNS TABLE (
    group_id                  TEXT,
    title                     TEXT,
    description               TEXT,
    owner                     JSONB,
    metadata                  JSONB,
    member_count              INT,
    running_count             INT,
    waiting_count             INT,
    completed_count           INT,
    failed_count              INT,
    cancelled_count           INT,
    latest_activity_at        TIMESTAMPTZ,
    latest_summary_updated_at TIMESTAMPTZ,
    created_at                TIMESTAMPTZ,
    updated_at                TIMESTAMPTZ
) AS $$
DECLARE
    v_user BIGINT;
    -- The current registered visibility of each stored identity name, from the caller (transaction-local
    -- pilotswarm.identity_visibility = {"open": [...], "private": [...]}). A name in neither list is not counted. A caller
    -- that sets nothing (a writer before this version) keeps the stored-name rule alone.
    v_vis     JSONB  := NULLIF(current_setting('pilotswarm.identity_visibility', true), '')::jsonb;
    v_open    TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'open', '[]'::jsonb)));
    v_private TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'private', '[]'::jsonb)));
BEGIN
    SELECT u.user_id INTO v_user
    FROM ${s}.users u
    WHERE u.provider = BTRIM(p_provider) AND u.subject = BTRIM(p_subject);
    IF v_user IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        g.group_id,
        g.title,
        g.description,
        jsonb_build_object(
            'provider', u.provider,
            'subject', u.subject,
            'email', u.email,
            'displayName', u.display_name
        ) AS owner,
        g.metadata,
        COUNT(sess.session_id)::INT AS member_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('running', 'idle', 'pending'))::INT AS running_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('waiting', 'input_required'))::INT AS waiting_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'completed')::INT AS completed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state IN ('failed', 'error'))::INT AS failed_count,
        COUNT(sess.session_id) FILTER (WHERE sess.state = 'cancelled')::INT AS cancelled_count,
        MAX(COALESCE(sess.last_active_at, sess.updated_at)) AS latest_activity_at,
        MAX(sess.summary_updated_at) AS latest_summary_updated_at,
        g.created_at,
        g.updated_at
    FROM ${s}.session_groups g
    JOIN ${s}.session_group_owners go ON go.group_id = g.group_id AND go.user_id = v_user
    JOIN ${s}.users u ON u.user_id = go.user_id
    LEFT JOIN ${s}.user_session_group_placements usgp
        ON usgp.group_id = g.group_id AND usgp.user_id = v_user
    -- ir: the row's root when that root is an identity session (NULL otherwise).
    LEFT JOIN (
        ${s}.sessions sess
        LEFT JOIN ${s}.sessions ir
            ON ir.session_id = sess.root_session_id
           AND ir.identity_mode = 'user'
    )
        ON sess.session_id = usgp.root_session_id
       AND sess.deleted_at IS NULL
       AND (
            p_is_admin
            OR EXISTS (
                SELECT 1 FROM ${s}.session_owners so
                WHERE so.session_id = sess.session_id AND so.user_id = v_user
            )
            OR COALESCE(sess.visibility, 'private') IN ('shared_read', 'shared_write')
            OR EXISTS (
                SELECT 1 FROM ${s}.session_shares sh
                WHERE sh.session_id = sess.session_id AND sh.user_id = v_user
            )
       )
       -- another identity's session (an admin's or legacy placement) is never counted.
       AND (
            (sess.identity_mode = 'default' AND ir.session_id IS NULL AND EXISTS (
            SELECT 1 FROM ${s}.sessions rr
             WHERE rr.session_id = COALESCE(sess.root_session_id, sess.session_id)
               AND rr.parent_session_id IS NULL AND rr.deleted_at IS NULL
               AND COALESCE(rr.root_session_id, rr.session_id) = rr.session_id
               AND rr.identity_mode = 'default'
               AND rr.identity = sess.identity
       )
            -- the identity's current registered visibility, as a scoped page applies it: open, or private and the
            -- viewer's own row.
            AND (v_vis IS NULL OR sess.identity = ANY(v_open)
                 OR (sess.identity = ANY(v_private) AND EXISTS (
                        SELECT 1 FROM ${s}.session_owners so3 WHERE so3.session_id = sess.session_id AND so3.user_id = v_user))))
            OR COALESCE(
                sess.identity_mode = 'user'
                AND sess.identity_provider = BTRIM(p_provider)
                AND sess.identity_subject = BTRIM(p_subject)
                AND EXISTS (
                    SELECT 1 FROM ${s}.sessions ru
                     WHERE ru.session_id = COALESCE(sess.root_session_id, sess.session_id)
                       AND ru.parent_session_id IS NULL AND ru.deleted_at IS NULL
                       AND COALESCE(ru.root_session_id, ru.session_id) = ru.session_id
                       AND ru.identity_mode = 'user'
                       AND ru.identity_provider = sess.identity_provider
                       AND ru.identity_subject = sess.identity_subject
                       AND ru.identity = sess.identity
                ),
                FALSE)
       )
    GROUP BY g.group_id, g.title, g.description, u.provider, u.subject, u.email, u.display_name, g.metadata, g.created_at, g.updated_at
    ORDER BY MAX(sess.summary_updated_at) DESC NULLS LAST, g.updated_at DESC, g.group_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ── cms_list_group_sessions ─────────────────────────────────────
CREATE OR REPLACE FUNCTION ${s}.cms_list_group_sessions(
    p_group_id           TEXT,
    p_placement_provider TEXT DEFAULT NULL,
    p_placement_subject  TEXT DEFAULT NULL
) RETURNS TABLE (
    session_id         TEXT,
    orchestration_id   TEXT,
    title              TEXT,
    title_locked       BOOLEAN,
    state              TEXT,
    model              TEXT,
    reasoning_effort   TEXT,
    group_id           TEXT,
    short_summary      TEXT,
    summary_state      JSONB,
    summary_updated_at TIMESTAMPTZ,
    created_at         TIMESTAMPTZ,
    updated_at         TIMESTAMPTZ,
    last_active_at     TIMESTAMPTZ,
    deleted_at         TIMESTAMPTZ,
    current_iteration  INTEGER,
    last_error         TEXT,
    parent_session_id  TEXT,
    wait_reason        TEXT,
    is_system          BOOLEAN,
    agent_id           TEXT,
    splash             TEXT,
    owner_provider     TEXT,
    owner_subject      TEXT,
    owner_email        TEXT,
    owner_display_name TEXT,
    splash_mobile      TEXT,
    visibility         TEXT,
    root_session_id    TEXT
) AS $$
DECLARE
    -- Security round 5, finding 5: members are enumerated under the same rule as the group's count and a scoped page:
    -- each stored identity name's current registered visibility (transaction-local pilotswarm.identity_visibility, as
    -- cms_list_session_groups reads it), open, or private and the placement viewer's own row. A name in neither list is
    -- not listed. A caller that sets nothing (a writer before this version) keeps the stored-name rule alone.
    v_vis     JSONB  := NULLIF(current_setting('pilotswarm.identity_visibility', true), '')::jsonb;
    v_open    TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'open', '[]'::jsonb)));
    v_private TEXT[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_vis -> 'private', '[]'::jsonb)));
BEGIN
    RETURN QUERY
    SELECT * FROM ${s}.cms_list_sessions(p_placement_provider, p_placement_subject) sess
    WHERE EXISTS (
        SELECT 1
        FROM ${s}.user_session_group_placements usgp
        JOIN ${s}.users pu ON pu.user_id = usgp.user_id
        WHERE usgp.root_session_id = COALESCE(sess.root_session_id, sess.session_id)
          AND usgp.group_id = p_group_id
          AND pu.provider = BTRIM(p_placement_provider)
          AND pu.subject = BTRIM(p_placement_subject)
    )
    -- rows of another identity's tree are never listed (no placement viewer: none at all). A row is listed only with
    -- a canonical root that is a live root row under the same identity name: a managed tree, or the placement viewer's own
    -- owner-bound tree with a complete, matching binding. A row of an orphaned or malformed tree is never listed.
    AND EXISTS (
        SELECT 1 FROM ${s}.sessions ix
         WHERE ix.session_id = sess.session_id
           AND (
               (ix.identity_mode IS NOT DISTINCT FROM 'default' AND EXISTS (
                    SELECT 1 FROM ${s}.sessions rr
                     WHERE rr.session_id = COALESCE(ix.root_session_id, ix.session_id)
                       AND rr.parent_session_id IS NULL AND rr.deleted_at IS NULL
                       AND COALESCE(rr.root_session_id, rr.session_id) = rr.session_id
                       AND rr.identity_mode = 'default'
                       AND rr.identity = ix.identity
               )
               AND (v_vis IS NULL OR ix.identity = ANY(v_open)
                    OR (ix.identity = ANY(v_private) AND EXISTS (
                        SELECT 1 FROM ${s}.session_owners so3
                          JOIN ${s}.users vu ON vu.user_id = so3.user_id
                         WHERE so3.session_id = sess.session_id
                           AND vu.provider = BTRIM(p_placement_provider)
                           AND vu.subject = BTRIM(p_placement_subject)))))
               OR COALESCE(ix.identity_mode = 'user'
                   AND ix.identity_provider = BTRIM(p_placement_provider)
                   AND ix.identity_subject = BTRIM(p_placement_subject)
                   AND EXISTS (
                       SELECT 1 FROM ${s}.sessions ru
                        WHERE ru.session_id = COALESCE(ix.root_session_id, ix.session_id)
                          AND ru.parent_session_id IS NULL AND ru.deleted_at IS NULL
                          AND COALESCE(ru.root_session_id, ru.session_id) = ru.session_id
                          AND ru.identity_mode = 'user'
                          AND ru.identity_provider = ix.identity_provider
                          AND ru.identity_subject = ix.identity_subject
                          AND ru.identity = ix.identity
                   ), FALSE)
           )
    )
    ORDER BY sess.updated_at DESC, sess.session_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ══ Identity names (WO-457-IDENTITY-MODEL step A) ══════════════════
-- Each session stores one identity name: a registered identity id ([a-z0-9-]{1,40}) for rows written by this version,
-- or a legacy sentinel for rows written before it (and by older writers during a rolling upgrade). Sentinels contain
-- "@", so no registrable id can equal one. identity_mode stays as the read-only compatibility projection.
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity TEXT;

UPDATE ${s}.sessions
   SET identity = CASE
        WHEN identity_mode = 'user' AND identity_provider IS NOT NULL AND identity_subject IS NOT NULL THEN '@legacy-user'
        WHEN identity_mode = 'user' THEN '@legacy-unbound-orphan'
        ELSE '@legacy-default'
   END
 WHERE identity IS NULL;

ALTER TABLE ${s}.sessions ALTER COLUMN identity SET NOT NULL;

DO $$ BEGIN
    ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_name_check CHECK (
        identity ~ '^[a-z0-9-]{1,40}$'
        OR (identity = '@legacy-default' AND identity_mode = 'default')
        OR (identity = '@legacy-user' AND identity_mode = 'user')
        OR (identity = '@legacy-unbound-orphan' AND identity_mode = 'user')
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The name of a new row. A child takes its parent's name (also for the old writers' children). A root takes the
-- name a current writer requested for exactly this session id (pilotswarm.identity_id = <id> chr(31) <session_id>,
-- transaction-local), else the sentinel of its mode: an old writer that does not know the column writes protected
-- sentinel rows. A value the insert itself supplies is never trusted. Runs after cms_identity_sessions_bi (name order).
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_name_bi()
RETURNS TRIGGER AS $$
DECLARE
    v_req    TEXT := COALESCE(current_setting('pilotswarm.identity_id', true), '');
    v_parent TEXT;
    v_id     TEXT := NULLIF(split_part(v_req, chr(31), 1), '');
BEGIN
    IF NEW.parent_session_id IS NOT NULL THEN
        -- The parent row is locked here (shared), so a concurrent delete waits for this insert or wins before it.
        SELECT p.identity INTO v_parent FROM ${s}.sessions p
         WHERE p.session_id = NEW.parent_session_id AND p.deleted_at IS NULL
           FOR SHARE;
        -- A child needs a live parent: a missing or deleted parent never yields an unchecked root (no bind check ran).
        IF v_parent IS NULL THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: the parent session of % does not exist or was deleted', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        NEW.identity := v_parent;
        IF v_req <> '' AND split_part(v_req, chr(31), 2) = NEW.session_id AND v_id IS DISTINCT FROM NEW.identity THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: session % inherits identity % from its parent', NEW.session_id, NEW.identity
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    IF v_req <> '' AND split_part(v_req, chr(31), 2) = NEW.session_id AND v_id ~ '^[a-z0-9-]{1,40}$' THEN
        NEW.identity := v_id;
    ELSE
        NEW.identity := CASE WHEN NEW.identity_mode = 'user' THEN '@legacy-user' ELSE '@legacy-default' END;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_name_bi ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_name_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_name_bi();

-- A session's identity name never changes; a sentinel row never rebinds.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_name_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.identity IS DISTINCT FROM OLD.identity THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_name_bu ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_name_bu
    BEFORE UPDATE OF identity ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_name_bu();

-- Pin once: the registered identity each legacy sentinel maps to, recorded at the first startup after 0116. A pin is
-- never changed; it is removed only when no row carries its sentinel any more.
CREATE TABLE IF NOT EXISTS ${s}.identity_legacy_pins (
    sentinel      TEXT PRIMARY KEY CHECK (sentinel IN ('@legacy-default', '@legacy-user')),
    identity_id   TEXT NOT NULL CHECK (identity_id ~ '^[a-z0-9-]{1,40}$'),
    provider_kind TEXT NOT NULL CHECK (provider_kind IN ('ambient', 'owner-token-broker')),
    pinned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((sentinel = '@legacy-default') = (provider_kind = 'ambient'))
);

CREATE OR REPLACE FUNCTION ${s}.cms_identity_legacy_pins_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: a legacy identity pin cannot change' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM ${s}.sessions WHERE identity = OLD.sentinel) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: rows still carry %; its pin stays', OLD.sentinel USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_legacy_pins_guard ON ${s}.identity_legacy_pins;
CREATE TRIGGER cms_identity_legacy_pins_guard
    BEFORE UPDATE OR DELETE ON ${s}.identity_legacy_pins
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_legacy_pins_guard();

-- Workflow runs carry their Workflow session's identity and owner binding, copied at insert and immutable.
ALTER TABLE ${s}.workflow_runs ADD COLUMN IF NOT EXISTS identity TEXT;
ALTER TABLE ${s}.workflow_runs ADD COLUMN IF NOT EXISTS identity_provider TEXT;
ALTER TABLE ${s}.workflow_runs ADD COLUMN IF NOT EXISTS identity_subject TEXT;

UPDATE ${s}.workflow_runs r
   SET identity = s2.identity, identity_provider = s2.identity_provider, identity_subject = s2.identity_subject
  FROM ${s}.sessions s2
 WHERE s2.session_id = r.workflow_session_id AND r.identity IS NULL;

UPDATE ${s}.workflow_runs SET identity = '@legacy-unbound-orphan' WHERE identity IS NULL;

CREATE OR REPLACE FUNCTION ${s}.cms_workflow_runs_identity_biu()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.identity IS DISTINCT FROM OLD.identity OR NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
           OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity of a Workflow run cannot change' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    SELECT s2.identity, s2.identity_provider, s2.identity_subject
      INTO NEW.identity, NEW.identity_provider, NEW.identity_subject
      FROM ${s}.sessions s2 WHERE s2.session_id = NEW.workflow_session_id;
    NEW.identity := COALESCE(NEW.identity, '@legacy-unbound-orphan');
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_workflow_runs_identity_biu ON ${s}.workflow_runs;
CREATE TRIGGER cms_workflow_runs_identity_biu
    BEFORE INSERT OR UPDATE ON ${s}.workflow_runs
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_workflow_runs_identity_biu();

-- Each Workflow message carries the identity-configuration fingerprint of the process that admitted it; a delivering
-- process with another configuration does not deliver it (messages admitted before 0116 carry none).
ALTER TABLE ${s}.workflow_outbox ADD COLUMN IF NOT EXISTS admission_fingerprint TEXT;
`;
}
