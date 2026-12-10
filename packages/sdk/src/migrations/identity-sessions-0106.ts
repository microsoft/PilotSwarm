/**
 * Migration 0106 — identity sessions (Run-as-me).
 *
 * Creates the whole identity-session schema in its final form:
 *
 * 1. sessions: identity_mode ('managed' | 'user'), identity_provider and identity_subject, fixed at insert; an
 *    incarnation that never changes. A child session inherits its root's identity, and a managed session never
 *    joins an identity tree. Identity sessions are never shared, never given co-owners, never published through
 *    canvas share links, and never discovered through session groups.
 * 2. The user token broker store, keyed to an identity tree root and its bound owner:
 *    - identity_token_requests: approval or renewal requests; no token.
 *    - identity_token_handoffs: the portal's answer to one request; rows live at most two minutes (24 hours from migration 0107).
 *    - identity_tokens: the encrypted access token per (tree, resource, owner).
 *    - identity_token_generations / identity_token_owner_generations: per-tree and per-owner counters. Revoke,
 *      cancel and delete bump them, and a row from an older generation is refused. revoke_seq counts revokes;
 *      swept_seq is the last revoke the background sweep has finished.
 *    - identity_token_waiting: a session whose sign-in request expired unanswered.
 *    Triggers keep rows to live identity trees under the bound owner. A request, handoff or token insert holds
 *    the tree's generation row (cms_identity_token_lock_tree) and must carry the current generation and
 *    writer_epoch = 1. Request, handoff, token and waiting rows are under forced row security: a connection sees
 *    or writes them only after it sets pilotswarm.identity_epoch to this release's value. Soft-deleting a tree
 *    root bumps its generation and removes its rows; a hard delete cascades.
 * 3. identity_tool_calls: one audit row per tool call made as the user, written before the call ('attempt') and
 *    settled after it. No token, header, argument or result is stored. Forced row security: any login may insert;
 *    only the owner named by pilotswarm.identity_audit_owner may read its rows or settle an 'attempt' row; nothing
 *    is deleted. Whether a worker writes rows is the deployment setting PILOTSWARM_IDENTITY_TOOL_AUDIT.
 *
 * Every statement is idempotent. Both providers (postgres, horizondb) run it through CMS_MIGRATIONS.
 */
const SETTING = "pilotswarm.identity_epoch";
const OWNER_SETTING = "pilotswarm.identity_audit_owner";

export function identitySessionsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const sessionsLit = `${s}.sessions`.replace(/'/g, "''");
    const fenced = `${schema.replace(/"/g, '""').replace(/'/g, "''")}`;
    const owner = `(owner_provider || chr(1) || owner_subject) = current_setting('${OWNER_SETTING}', true)`;
    // Token rows are served only to connections that carry this release's epoch.
    const value = "'1'";
    const fencedTables = ["identity_token_requests", "identity_token_handoffs", "identity_tokens", "identity_token_waiting"];
    const policies = fencedTables.map((table) => `
ALTER TABLE ${s}.${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.${table} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS identity_token_release_fence ON ${s}.${table};
CREATE POLICY identity_token_release_fence ON ${s}.${table} FOR ALL
    USING (current_setting('${SETTING}', true) = ${value})
    WITH CHECK (current_setting('${SETTING}', true) = ${value});`).join("\n");
    return `
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_mode TEXT NOT NULL DEFAULT 'managed';
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_provider TEXT;
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_subject TEXT;
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS incarnation TEXT NOT NULL DEFAULT gen_random_uuid()::text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '${sessionsLit}'::regclass AND conname = 'sessions_identity_mode_check'
    ) THEN
        ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_mode_check
            CHECK (identity_mode IN ('managed', 'user'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '${sessionsLit}'::regclass AND conname = 'sessions_identity_shape_check'
    ) THEN
        ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_shape_check CHECK (
            (identity_mode = 'managed' AND identity_provider IS NULL AND identity_subject IS NULL)
            OR (identity_mode = 'user' AND identity_provider IS NOT NULL AND identity_subject IS NOT NULL)
        );
    END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_sessions_identity_owner
    ON ${s}.sessions (identity_provider, identity_subject)
    WHERE identity_mode = 'user';

-- 1. Inheritance / creation request.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bi()
RETURNS TRIGGER AS $$
DECLARE
    v_req        TEXT := COALESCE(current_setting('pilotswarm.identity_request', true), '');
    v_p_mode     TEXT;
    v_p_provider TEXT;
    v_p_subject  TEXT;
    v_p_root     TEXT;
BEGIN
    IF NEW.parent_session_id IS NOT NULL THEN
        SELECT p.identity_mode, p.identity_provider, p.identity_subject, COALESCE(p.root_session_id, p.session_id)
          INTO v_p_mode, v_p_provider, v_p_subject, v_p_root
          FROM ${s}.sessions p
         WHERE p.session_id = NEW.parent_session_id;
        IF v_p_mode = 'user' THEN
            NEW.identity_mode := 'user';
            NEW.identity_provider := v_p_provider;
            NEW.identity_subject := v_p_subject;
            NEW.root_session_id := v_p_root;
            NEW.visibility := 'private';
        ELSIF NEW.identity_mode IS DISTINCT FROM 'managed'
           OR NEW.identity_provider IS NOT NULL OR NEW.identity_subject IS NOT NULL THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % cannot be an identity session under a managed parent', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;

    IF v_req <> '' AND split_part(v_req, chr(31), 1) = 'user'
       AND split_part(v_req, chr(31), 4) = NEW.session_id THEN
        NEW.identity_mode := 'user';
        NEW.identity_provider := NULLIF(split_part(v_req, chr(31), 2), '');
        NEW.identity_subject := NULLIF(split_part(v_req, chr(31), 3), '');
    END IF;
    IF NEW.identity_mode = 'user' THEN
        NEW.root_session_id := NEW.session_id;
        NEW.visibility := 'private';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_bi ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_bi();

-- 2. Immutability.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.identity_mode = 'user' THEN
        IF NEW.identity_mode IS DISTINCT FROM OLD.identity_mode
           OR NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
           OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity of session % cannot change', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF NEW.parent_session_id IS DISTINCT FROM OLD.parent_session_id
           OR NEW.root_session_id IS DISTINCT FROM OLD.root_session_id THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the lineage of identity session % cannot change', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF NEW.visibility IS DISTINCT FROM 'private' AND NEW.visibility IS DISTINCT FROM OLD.visibility THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: identity session % cannot be shared', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.identity_mode IS DISTINCT FROM OLD.identity_mode
       OR NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
       OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: session % cannot be converted to or from an identity session', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;

    -- A managed row cannot be moved into an identity tree.
    IF (NEW.parent_session_id IS DISTINCT FROM OLD.parent_session_id
        OR NEW.root_session_id IS DISTINCT FROM OLD.root_session_id)
       AND EXISTS (
           SELECT 1 FROM ${s}.sessions x
            WHERE x.session_id IN (NEW.parent_session_id, NEW.root_session_id)
              AND x.identity_mode = 'user'
       ) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % cannot join an identity session tree', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_bu ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_bu
    BEFORE UPDATE ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_bu();

-- Helper: is this session (or its tree root) an identity session?
CREATE OR REPLACE FUNCTION ${s}.cms_is_identity_session(p_session_id TEXT)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM ${s}.sessions x
        LEFT JOIN ${s}.sessions r ON r.session_id = x.root_session_id
        WHERE x.session_id = p_session_id
          AND (x.identity_mode = 'user' OR r.identity_mode = 'user')
    );
$$ LANGUAGE sql STABLE;

-- 3. No targeted shares.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_shares_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: identity sessions cannot be shared'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_session_shares_guard ON ${s}.session_shares;
CREATE TRIGGER cms_identity_session_shares_guard
    BEFORE INSERT OR UPDATE ON ${s}.session_shares
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_session_shares_guard();

-- 4. The owner is the identity; it cannot be swapped or removed.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_owners_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_mode     TEXT;
    v_provider TEXT;
    v_subject  TEXT;
BEGIN
    IF TG_OP IN ('DELETE', 'UPDATE') THEN
        -- After a sessions row is deleted (ON DELETE CASCADE) it no longer exists here.
        SELECT x.identity_mode INTO v_mode FROM ${s}.sessions x WHERE x.session_id = OLD.session_id;
        IF v_mode = 'user' THEN
            IF TG_OP = 'DELETE' THEN
                RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % cannot be removed', OLD.session_id
                    USING ERRCODE = 'P0001';
            ELSIF NEW.session_id IS DISTINCT FROM OLD.session_id THEN
                RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % cannot be moved', OLD.session_id
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
    END IF;

    SELECT x.identity_mode, x.identity_provider, x.identity_subject
      INTO v_mode, v_provider, v_subject
      FROM ${s}.sessions x WHERE x.session_id = NEW.session_id;
    IF v_mode = 'user' AND NOT EXISTS (
        SELECT 1 FROM ${s}.users u
         WHERE u.user_id = NEW.user_id AND u.provider = v_provider AND u.subject = v_subject
    ) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % must be its identity', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_session_owners_guard ON ${s}.session_owners;
CREATE TRIGGER cms_identity_session_owners_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ${s}.session_owners
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_session_owners_guard();

-- 5. No public canvas links.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_canvas_links_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: identity sessions cannot have public canvas links'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_canvas_links_guard ON ${s}.canvas_share_links;
CREATE TRIGGER cms_identity_canvas_links_guard
    BEFORE INSERT OR UPDATE ON ${s}.canvas_share_links
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_canvas_links_guard();

-- 6. A session's incarnation never changes.
CREATE OR REPLACE FUNCTION ${s}.cms_session_incarnation_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.incarnation IS DISTINCT FROM OLD.incarnation THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the incarnation of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_session_incarnation_bu ON ${s}.sessions;
CREATE TRIGGER cms_session_incarnation_bu BEFORE UPDATE OF incarnation ON ${s}.sessions
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_session_incarnation_bu();

-- 7. No discovery of identity sessions through session groups.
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
       -- no viewer here, so no identity session (nor any row of an identity tree) is counted.
       AND sess.identity_mode = 'managed'
       AND NOT ${s}.cms_is_identity_session(sess.session_id)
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
    LEFT JOIN ${s}.sessions sess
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
            (sess.identity_mode = 'managed' AND NOT ${s}.cms_is_identity_session(sess.session_id))
            OR COALESCE(
                sess.identity_mode = 'user'
                AND sess.identity_provider = BTRIM(p_provider)
                AND sess.identity_subject = BTRIM(p_subject),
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
    -- rows of another identity's tree are never listed (no placement viewer: none at all).
    AND NOT EXISTS (
        SELECT 1
        FROM ${s}.sessions ix
        LEFT JOIN ${s}.sessions ir ON ir.session_id = ix.root_session_id
        WHERE ix.session_id = sess.session_id
          AND (ix.identity_mode IS DISTINCT FROM 'managed' OR ir.identity_mode = 'user')
          AND NOT COALESCE(
              ix.identity_mode = 'user'
              AND ix.identity_provider = BTRIM(p_placement_provider)
              AND ix.identity_subject = BTRIM(p_placement_subject),
              FALSE)
    )
    ORDER BY sess.updated_at DESC, sess.session_id DESC;
END;
$$ LANGUAGE plpgsql;

-- ── cms_place_sessions_in_group ─────────────────────────────────
CREATE OR REPLACE FUNCTION ${s}.cms_place_sessions_in_group(
    p_provider    TEXT,
    p_subject     TEXT,
    p_is_admin    BOOLEAN,
    p_session_ids TEXT[],
    p_group_id    TEXT
) RETURNS TABLE (
    root_session_id TEXT,
    placed          BOOLEAN,
    reason          TEXT
) AS $$
-- The ON CONFLICT column list would otherwise be ambiguous against the
-- root_session_id OUT column; every other reference is table-qualified.
#variable_conflict use_column
DECLARE
    v_group_id TEXT := NULLIF(BTRIM(p_group_id), '');
    v_user BIGINT;
    v_id TEXT;
    v_root TEXT;
    v_is_system BOOLEAN;
    v_readable BOOLEAN;
    v_seen TEXT[] := ARRAY[]::TEXT[];
BEGIN
    v_user := ${s}.cms_register_user(p_provider, p_subject, NULL, NULL);

    IF v_group_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ${s}.session_group_owners go
        WHERE go.group_id = v_group_id AND go.user_id = v_user
    ) THEN
        RAISE EXCEPTION 'Session group % was not found or is not owned by the caller', v_group_id;
    END IF;

    FOREACH v_id IN ARRAY COALESCE(p_session_ids, ARRAY[]::TEXT[]) LOOP
        v_root := ${s}.cms_resolve_root_session(v_id);

        -- Unknown and unreadable ids must be indistinguishable: echo the INPUT
        -- id and dedupe on it, never on the resolved root — keying on the
        -- resolved root would leak the existence, id, and co-membership of a
        -- private foreign tree the caller cannot read.
        IF v_root IS NULL THEN
            IF array_position(v_seen, v_id) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_id;
            root_session_id := v_id; placed := FALSE; reason := 'not_found';
            RETURN NEXT;
            CONTINUE;
        END IF;

        -- an identity tree is readable only by its identity, admins included; any
        -- other caller gets the same not_found as an unknown id.
        SELECT r.is_system,
               CASE
                   WHEN r.identity_mode = 'managed' THEN
                       (p_is_admin
                        OR EXISTS (
                            SELECT 1 FROM ${s}.session_owners so
                            WHERE so.session_id = r.session_id AND so.user_id = v_user
                        )
                        OR COALESCE(r.visibility, 'private') IN ('shared_read', 'shared_write')
                        OR EXISTS (
                            SELECT 1 FROM ${s}.session_shares sh
                            WHERE sh.session_id = r.session_id AND sh.user_id = v_user
                        ))
                   ELSE COALESCE(
                       r.identity_mode = 'user'
                       AND r.identity_provider = BTRIM(p_provider)
                       AND r.identity_subject = BTRIM(p_subject),
                       FALSE)
               END
        INTO v_is_system, v_readable
        FROM ${s}.sessions r
        WHERE r.session_id = v_root AND r.deleted_at IS NULL;

        IF NOT FOUND THEN
            IF array_position(v_seen, v_id) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_id;
            root_session_id := v_id; placed := FALSE; reason := 'not_found';
            RETURN NEXT;
            CONTINUE;
        END IF;

        -- System trees are deployment-visible: their root id is not private, so
        -- reason='system' may key on the resolved root.
        IF v_is_system THEN
            IF array_position(v_seen, v_root) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_root;
            root_session_id := v_root; placed := FALSE; reason := 'system';
            RETURN NEXT;
            CONTINUE;
        END IF;

        IF NOT v_readable THEN
            IF array_position(v_seen, v_id) IS NOT NULL THEN
                CONTINUE;
            END IF;
            v_seen := v_seen || v_id;
            root_session_id := v_id; placed := FALSE; reason := 'not_found';
            RETURN NEXT;
            CONTINUE;
        END IF;

        IF array_position(v_seen, v_root) IS NOT NULL THEN
            CONTINUE;
        END IF;
        v_seen := v_seen || v_root;

        IF v_group_id IS NULL THEN
            DELETE FROM ${s}.user_session_group_placements p
            WHERE p.user_id = v_user AND p.root_session_id = v_root;
        ELSE
            INSERT INTO ${s}.user_session_group_placements (user_id, root_session_id, group_id)
            VALUES (v_user, v_root, v_group_id)
            ON CONFLICT (user_id, root_session_id) DO UPDATE
            SET group_id = EXCLUDED.group_id,
                updated_at = now();
        END IF;
        root_session_id := v_root; placed := TRUE; reason := NULL;
        RETURN NEXT;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

-- 8. The user token broker store.
CREATE TABLE IF NOT EXISTS ${s}.identity_token_requests (
    request_id       TEXT PRIMARY KEY,
    session_id       TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    action           TEXT NOT NULL DEFAULT '',
    agent            TEXT NOT NULL DEFAULT '',
    kind             TEXT NOT NULL CHECK (kind IN ('approval', 'renewal')),
    status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    context          JSONB,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    writer_epoch     SMALLINT
);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_root ON ${s}.identity_token_requests (root_session_id);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_expires ON ${s}.identity_token_requests (expires_at);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_owner_pending
    ON ${s}.identity_token_requests (owner_provider, owner_subject) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS ${s}.identity_token_handoffs (
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    request_id       TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('approved', 'denied')),
    envelope         JSONB,
    token_expires_at TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    writer_epoch     SMALLINT,
    CONSTRAINT identity_token_handoffs_pkey PRIMARY KEY (request_id),
    CHECK ((status = 'approved' AND envelope IS NOT NULL AND token_expires_at IS NOT NULL)
        OR (status = 'denied' AND envelope IS NULL)),
    CHECK (expires_at <= created_at + interval '120 seconds')
);
CREATE INDEX IF NOT EXISTS idx_identity_token_handoffs_expires ON ${s}.identity_token_handoffs (expires_at);
CREATE INDEX IF NOT EXISTS idx_identity_token_handoffs_root ON ${s}.identity_token_handoffs (root_session_id);

CREATE TABLE IF NOT EXISTS ${s}.identity_tokens (
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    envelope         JSONB NOT NULL,
    expires_at       TIMESTAMPTZ NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at     TIMESTAMPTZ,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    generation       BIGINT NOT NULL DEFAULT 0,
    writer_epoch     SMALLINT,
    PRIMARY KEY (root_session_id, resource, owner_provider, owner_subject)
);
CREATE INDEX IF NOT EXISTS idx_identity_tokens_expires ON ${s}.identity_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_identity_tokens_owner ON ${s}.identity_tokens (owner_provider, owner_subject);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_generations (
    root_session_id TEXT PRIMARY KEY REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    generation      BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_owner_generations (
    owner_provider  TEXT NOT NULL,
    owner_subject   TEXT NOT NULL,
    generation      BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    revoke_seq      BIGINT NOT NULL DEFAULT 0 CHECK (revoke_seq >= 0),
    swept_seq       BIGINT NOT NULL DEFAULT 0 CHECK (swept_seq >= 0),
    revoked_at      TIMESTAMPTZ,
    swept_at        TIMESTAMPTZ,
    PRIMARY KEY (owner_provider, owner_subject)
);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_waiting (
    session_id       TEXT PRIMARY KEY,
    root_session_id  TEXT NOT NULL,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    waiting_since    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_identity_token_waiting_owner ON ${s}.identity_token_waiting (owner_provider, owner_subject);
CREATE INDEX IF NOT EXISTS idx_identity_token_waiting_root ON ${s}.identity_token_waiting (root_session_id);

-- Lock a tree's generation row (seeding generation 0 for an existing session) and answer the generation.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_lock_tree(p_root TEXT)
RETURNS BIGINT AS $$
DECLARE
    v_generation BIGINT;
BEGIN
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        SELECT p_root, 0, now() WHERE EXISTS (SELECT 1 FROM ${s}.sessions WHERE session_id = p_root)
        ON CONFLICT (root_session_id) DO NOTHING;
    SELECT g.generation INTO v_generation FROM ${s}.identity_token_generations g WHERE g.root_session_id = p_root FOR UPDATE;
    RETURN COALESCE(v_generation, 0);
END;
$$ LANGUAGE plpgsql VOLATILE;

-- Rows exist only for a live identity tree root, under its bound owner; a request or flag names a session in the tree.
-- A request, handoff or token insert must come from a current writer and carry the tree's current generation.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_mode TEXT; v_provider TEXT; v_subject TEXT; v_root TEXT; v_deleted TIMESTAMPTZ;
    v_child_root TEXT; v_child_deleted TIMESTAMPTZ; v_generation BIGINT;
BEGIN
    -- First, before any lock: a token-row insert from a writer older than this migration is refused.
    -- Nested so that NEW.writer_epoch is never read on the waiting table, which has no such column.
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_handoffs', 'identity_tokens') THEN
        IF NEW.writer_epoch IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_WRITER_OUTDATED: the token write for identity session tree % is from an older release', NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    SELECT x.identity_mode, x.identity_provider, x.identity_subject, x.root_session_id, x.deleted_at
      INTO v_mode, v_provider, v_subject, v_root, v_deleted
      FROM ${s}.sessions x WHERE x.session_id = NEW.root_session_id;
    IF NOT FOUND OR v_mode IS DISTINCT FROM 'user' OR v_root IS DISTINCT FROM NEW.root_session_id OR v_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'IDENTITY_TOKEN_NOT_IDENTITY_TREE: session % is not a live identity session tree', NEW.root_session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.owner_provider IS DISTINCT FROM v_provider OR NEW.owner_subject IS DISTINCT FROM v_subject THEN
        RAISE EXCEPTION 'IDENTITY_TOKEN_OWNER_MISMATCH: the owner does not match identity session tree %', NEW.root_session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_waiting') THEN
        SELECT COALESCE(c.root_session_id, c.session_id), c.deleted_at INTO v_child_root, v_child_deleted
          FROM ${s}.sessions c WHERE c.session_id = NEW.session_id;
        IF NOT FOUND OR v_child_root IS DISTINCT FROM NEW.root_session_id OR v_child_deleted IS NOT NULL THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_NOT_IDENTITY_TREE: session % is not in identity session tree %', NEW.session_id, NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_handoffs', 'identity_tokens') THEN
        v_generation := ${s}.cms_identity_token_lock_tree(NEW.root_session_id);
        IF NEW.generation IS DISTINCT FROM v_generation THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_STALE_GENERATION: the write for identity session tree % is from an older generation', NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_requests_guard ON ${s}.identity_token_requests;
CREATE TRIGGER cms_identity_token_requests_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_requests
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_token_handoffs_guard ON ${s}.identity_token_handoffs;
CREATE TRIGGER cms_identity_token_handoffs_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_handoffs
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_tokens_guard ON ${s}.identity_tokens;
CREATE TRIGGER cms_identity_tokens_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_tokens
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_token_waiting_guard ON ${s}.identity_token_waiting;
CREATE TRIGGER cms_identity_token_waiting_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_waiting
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();

-- Soft-deleting a tree root bumps its generation and removes every token row of the tree.
-- It runs with the release epoch, so any build's session delete clears the tree. The epoch is set in the body and
-- put back before it returns: a function-level SET clause on a custom setting needs a superuser or a parameter grant
-- when the function is created, which an application login does not have.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_on_delete()
RETURNS TRIGGER AS $$
DECLARE
    prior TEXT := current_setting('${SETTING}', true);
BEGIN
    PERFORM set_config('${SETTING}', ${value}, true);
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        VALUES (NEW.session_id, 1, now())
        ON CONFLICT (root_session_id) DO UPDATE
            SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now();
    DELETE FROM ${s}.identity_tokens WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_requests WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_waiting WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    PERFORM set_config('${SETTING}', coalesce(prior, ''), true);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_rows_on_delete ON ${s}.sessions;
CREATE TRIGGER cms_identity_token_rows_on_delete
    AFTER UPDATE OF deleted_at ON ${s}.sessions
    FOR EACH ROW
    WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND NEW.identity_mode = 'user')
    EXECUTE FUNCTION ${s}.cms_identity_token_rows_on_delete();

-- Request, handoff, token and waiting rows are visible and writable only with the release epoch.
${policies}

-- Only a sweep that can see the token rows marks a revoke swept.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_sweep_fence()
RETURNS TRIGGER AS $$
BEGIN
    IF current_setting('${SETTING}', true) IS DISTINCT FROM '1'
       AND row_security_active(format('%I.%I', '${fenced}', 'identity_tokens')::regclass) THEN
        IF TG_OP = 'INSERT' THEN
            NEW.swept_seq := 0;
            NEW.swept_at := NULL;
        ELSE
            NEW.swept_seq := OLD.swept_seq;
            NEW.swept_at := OLD.swept_at;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_sweep_fence ON ${s}.identity_token_owner_generations;
CREATE TRIGGER cms_identity_token_sweep_fence
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_owner_generations
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_sweep_fence();

-- 9. The audit of every tool call made as the user.
CREATE TABLE IF NOT EXISTS ${s}.identity_tool_calls (
    call_id              UUID PRIMARY KEY,
    owner_provider       TEXT,
    owner_subject        TEXT,
    root_session_id      TEXT,
    session_id           TEXT NOT NULL,
    run_id               TEXT,
    node_execution_id    TEXT,
    step                 INTEGER,
    tool                 TEXT NOT NULL,
    resource             TEXT NOT NULL,
    outcome              TEXT NOT NULL DEFAULT 'attempt',
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at             TIMESTAMPTZ,
    base_url             TEXT,
    CONSTRAINT identity_tool_calls_base_url_shape
        CHECK (base_url IS NULL OR (char_length(base_url) <= 512 AND position('?' in base_url) = 0 AND position('#' in base_url) = 0))
);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_session ON ${s}.identity_tool_calls (session_id);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_root ON ${s}.identity_tool_calls (root_session_id);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_run ON ${s}.identity_tool_calls (run_id);

ALTER TABLE ${s}.identity_tool_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.identity_tool_calls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS identity_tool_calls_insert ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_insert ON ${s}.identity_tool_calls FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS identity_tool_calls_owner_read ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_owner_read ON ${s}.identity_tool_calls FOR SELECT USING (${owner});
DROP POLICY IF EXISTS identity_tool_calls_settle ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_settle ON ${s}.identity_tool_calls FOR UPDATE
    USING (outcome = 'attempt' AND ${owner})
    WITH CHECK (outcome <> 'attempt' AND ended_at IS NOT NULL AND ${owner});

CREATE OR REPLACE FUNCTION ${s}.cms_identity_tool_calls_settle_only()
RETURNS TRIGGER AS $$
BEGIN
    IF (NEW.call_id, NEW.owner_provider, NEW.owner_subject, NEW.root_session_id, NEW.session_id, NEW.run_id,
        NEW.node_execution_id, NEW.step, NEW.tool, NEW.resource, NEW.started_at, NEW.base_url)
       IS DISTINCT FROM
       (OLD.call_id, OLD.owner_provider, OLD.owner_subject, OLD.root_session_id, OLD.session_id, OLD.run_id,
        OLD.node_execution_id, OLD.step, OLD.tool, OLD.resource, OLD.started_at, OLD.base_url) THEN
        RAISE EXCEPTION 'identity_tool_calls: only outcome and ended_at change when a call is settled'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS identity_tool_calls_settle_only ON ${s}.identity_tool_calls;
CREATE TRIGGER identity_tool_calls_settle_only BEFORE UPDATE ON ${s}.identity_tool_calls
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_tool_calls_settle_only();
`;
}
