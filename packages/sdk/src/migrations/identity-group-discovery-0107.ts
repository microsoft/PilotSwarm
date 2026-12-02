/**
 * Migration 0107 — Identity sessions: no discovery through session groups (SEC-8, finding 1).
 *
 * Group procedures read `sessions` without the identity binding of migration 0106,
 * so a caller who is not an identity session's owner could learn it exists (and its
 * state/activity) from group counts, group membership or a placement answer. This
 * migration CREATE OR REPLACEs them with the same signatures and result shapes:
 *
 * 1. `cms_list_session_groups()` (zero-arg, unscoped — the direct/audit path, no viewer):
 *    identity sessions, and every row of an identity tree, are left out of every
 *    aggregate (member/state counts, latest activity, latest summary).
 * 2. `cms_list_session_groups(provider, subject, is_admin)` (viewer-scoped): counts
 *    leave out identity sessions not bound to the viewer, admins included.
 * 3. `cms_list_group_sessions(group, provider, subject)`: rows of an identity tree not
 *    bound to the placement viewer are never listed.
 * 4. `cms_place_sessions_in_group`: an identity tree not bound to the caller answers
 *    reason='not_found' exactly like an unknown id (admins included), so placement is
 *    neither an existence oracle nor a way to count someone else's identity session.
 *
 * Bodies are the latest definitions (0019 for the zero-arg list, 0034 for the rest)
 * with only the identity predicates added. Idempotent: CREATE OR REPLACE only.
 */
export function identityGroupDiscoveryMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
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
       -- SEC-8: no viewer here, so no identity session (nor any row of an identity tree) is counted.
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
       -- SEC-8: another identity's session (an admin's or legacy placement) is never counted.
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
    -- SEC-8: rows of another identity's tree are never listed (no placement viewer: none at all).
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

        -- SEC-8: an identity tree is readable only by its identity, admins included; any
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
`;
}
