/**
 * Migration 0105 — Session catalog delta-sync performance + serialized
 * `session_events` `seq` ordering and statement-level `pg_notify` wake trigger.
 *
 * 1. Adds an IMMUTABLE UTC-millisecond keyset index on `sessions` matching
 *    `cms_list_sessions_page`'s `ORDER BY` and keyset cursor predicates.
 * 2. Replaces the 10-argument `cms_list_sessions_page` with an 11-argument
 *    backward-compatible successor adding `p_updated_after TIMESTAMPTZ DEFAULT NULL`
 *    (keeping all 29 output columns identical to `cms_list_sessions`).
 * 3. Installs a per-row `BEFORE INSERT` trigger on `session_events` that takes a
 *    per-session transaction advisory lock (`pg_advisory_xact_lock`) before
 *    allocating `NEW.seq` from the sequence so concurrent writers for the same
 *    `session_id` always commit in strictly monotonic `seq` order (eliminating
 *    out-of-order commit gaps behind `lastSeenSeq`).
 *    Global lock-ordering invariant across all CMS writers: acquire the
 *    `sessions` row lock (`FOR UPDATE`) BEFORE inserting into `session_events`
 *    (which acquires the per-session advisory lock in this trigger), and before
 *    updating `session_metrics`. Replaces `cms_record_epoch_committed` and
 *    `cms_record_regenerated` to uphold this exact lock order and prevent
 *    `40P01` lock-order deadlocks with concurrent turn-control/session writers.
 * 4. Installs a statement-level `AFTER INSERT` trigger on `session_events`
 *    (`REFERENCING NEW TABLE AS inserted_rows FOR EACH STATEMENT`) so every
 *    writer (`cms_record_events`, `cms_turn_start`, `cms_complete_turn_writeback`,
 *    turn-control, workflow) emits one compact `pilotswarm_live` signal per
 *    `session_id` per statement with `maxSeq`, guarded against PostgreSQL's
 *    8,000-byte `pg_notify` payload limit.
 *    Note on PostgreSQL `PreCommit_Notify`: notifying commits serialize briefly
 *    at commit time across the database (`1 / commit_latency` ceiling fleet-wide);
 *    per-turn event batching (`TurnEventBatcher`) minimizes commit count per turn.
 */
export function catalogAndEventWakeMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lit = schema.replace(/'/g, "''");
    const qualifiedTableLit = `${s}.session_events`.replace(/'/g, "''");
    return `
CREATE INDEX IF NOT EXISTS idx_sessions_updated_utc_ms_id
    ON ${s}.sessions (date_trunc('milliseconds', updated_at AT TIME ZONE 'UTC') DESC, session_id DESC);

DROP FUNCTION IF EXISTS ${s}.cms_list_sessions_page(INT, TIMESTAMPTZ, TEXT, BOOL, TEXT, TEXT, BOOL, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION ${s}.cms_list_sessions_page(
    p_limit                 INT         DEFAULT 51,
    p_cursor_updated_at     TIMESTAMPTZ DEFAULT NULL,
    p_cursor_session_id     TEXT        DEFAULT NULL,
    p_include_deleted       BOOL        DEFAULT FALSE,
    p_viewer_provider       TEXT        DEFAULT NULL,
    p_viewer_subject        TEXT        DEFAULT NULL,
    p_viewer_system_visible BOOL        DEFAULT TRUE,
    p_placement_provider    TEXT        DEFAULT NULL,
    p_placement_subject     TEXT        DEFAULT NULL,
    p_system_filter         TEXT        DEFAULT 'all',
    p_updated_after         TIMESTAMPTZ DEFAULT NULL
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
    v_limit INT := GREATEST(1, LEAST(COALESCE(p_limit, 51), 201));
    v_placement_user BIGINT;
    v_system_filter TEXT := COALESCE(p_system_filter, 'all');
BEGIN
    IF v_system_filter NOT IN ('all', 'only', 'exclude') THEN
        RAISE EXCEPTION 'system filter must be all, only, or exclude' USING ERRCODE = '22023';
    END IF;
    IF p_placement_provider IS NOT NULL AND p_placement_subject IS NOT NULL THEN
        SELECT u.user_id INTO v_placement_user
        FROM ${s}.users u
        WHERE u.provider = BTRIM(p_placement_provider) AND u.subject = BTRIM(p_placement_subject);
    END IF;
    RETURN QUERY
    SELECT
        sess.session_id,
        sess.orchestration_id,
        sess.title,
        sess.title_locked,
        sess.state,
        sess.model,
        sess.reasoning_effort,
        usgp.group_id,
        sess.short_summary,
        sess.summary_state,
        sess.summary_updated_at,
        sess.created_at,
        sess.updated_at,
        sess.last_active_at,
        sess.deleted_at,
        sess.current_iteration,
        sess.last_error,
        sess.parent_session_id,
        sess.wait_reason,
        sess.is_system,
        sess.agent_id,
        sess.splash,
        u.provider     AS owner_provider,
        u.subject      AS owner_subject,
        u.email        AS owner_email,
        u.display_name AS owner_display_name,
        sess.splash_mobile,
        sess.visibility,
        sess.root_session_id
    FROM ${s}.sessions sess
    LEFT JOIN ${s}.session_owners so ON so.session_id = sess.session_id
    LEFT JOIN ${s}.users u ON u.user_id = so.user_id
    LEFT JOIN ${s}.user_session_group_placements usgp
        ON usgp.user_id = v_placement_user AND usgp.root_session_id = sess.session_id
    WHERE
        (p_include_deleted OR sess.deleted_at IS NULL)
        AND (
            v_system_filter = 'all'
            OR (v_system_filter = 'only' AND sess.is_system)
            OR (v_system_filter = 'exclude' AND NOT sess.is_system)
        )
        AND (
            p_updated_after IS NULL
            OR date_trunc('milliseconds', sess.updated_at AT TIME ZONE 'UTC') >= date_trunc('milliseconds', p_updated_after AT TIME ZONE 'UTC')
        )
        AND (
            p_cursor_updated_at IS NULL
            OR date_trunc('milliseconds', sess.updated_at AT TIME ZONE 'UTC') < date_trunc('milliseconds', p_cursor_updated_at AT TIME ZONE 'UTC')
            OR (
                date_trunc('milliseconds', sess.updated_at AT TIME ZONE 'UTC') = date_trunc('milliseconds', p_cursor_updated_at AT TIME ZONE 'UTC')
                AND sess.session_id < p_cursor_session_id
            )
        )
        AND (
            p_viewer_provider IS NULL
            OR EXISTS (
                SELECT 1
                FROM ${s}.sessions r
                LEFT JOIN ${s}.session_owners rso ON rso.session_id = r.session_id
                LEFT JOIN ${s}.users ru ON ru.user_id = rso.user_id
                WHERE r.session_id = COALESCE(sess.root_session_id, sess.session_id)
                  AND (
                    (r.is_system AND p_viewer_system_visible)
                    OR (ru.provider = BTRIM(p_viewer_provider) AND ru.subject = BTRIM(p_viewer_subject))
                    OR COALESCE(r.visibility, 'private') IN ('shared_read', 'shared_write')
                    OR EXISTS (
                        SELECT 1 FROM ${s}.session_shares sh
                        JOIN ${s}.users vu ON vu.user_id = sh.user_id
                        WHERE sh.session_id = r.session_id
                          AND vu.provider = BTRIM(p_viewer_provider)
                          AND vu.subject = BTRIM(p_viewer_subject)
                    )
                  )
            )
        )
    ORDER BY date_trunc('milliseconds', sess.updated_at AT TIME ZONE 'UTC') DESC, sess.session_id DESC
    LIMIT v_limit;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_order_session_event_seq()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(
        hashtext('${lit}:session_events_seq'),
        hashtext(NEW.session_id)
    );
    NEW.seq := nextval(pg_get_serial_sequence('${qualifiedTableLit}', 'seq'));
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_session_events_seq_order ON ${s}.session_events;
CREATE TRIGGER trg_session_events_seq_order
    BEFORE INSERT ON ${s}.session_events
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_order_session_event_seq();

CREATE OR REPLACE FUNCTION ${s}.cms_notify_session_events()
RETURNS TRIGGER AS $$
DECLARE
    r RECORD;
    v_payload TEXT;
BEGIN
    FOR r IN
        SELECT session_id, MAX(seq) AS max_seq
        FROM inserted_rows
        GROUP BY session_id
    LOOP
        IF octet_length(r.session_id) <= 512 THEN
            v_payload := json_build_object(
                'schema', '${lit}',
                'sessionId', r.session_id,
                'topic', 'session.events',
                'kind', 'signal',
                'data', json_build_object('maxSeq', r.max_seq)
            )::text;
            IF octet_length(v_payload) <= 7900 THEN
                PERFORM pg_notify('pilotswarm_live', v_payload);
            END IF;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_session_events_notify ON ${s}.session_events;
CREATE TRIGGER trg_session_events_notify
    AFTER INSERT ON ${s}.session_events
    REFERENCING NEW TABLE AS inserted_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION ${s}.cms_notify_session_events();

-- Lock-order invariant: take sessions row FOR UPDATE before INSERT INTO session_events
-- (which takes the per-session advisory lock in trg_session_events_seq_order).
CREATE OR REPLACE FUNCTION ${s}.cms_record_epoch_committed(
    p_session_id TEXT,
    p_payload    JSONB
) RETURNS BIGINT AS $$
DECLARE
    v_existing BIGINT;
    v_seq      BIGINT;
BEGIN
    PERFORM 1 FROM ${s}.sessions WHERE session_id = p_session_id FOR UPDATE;

    SELECT e.seq INTO v_existing
    FROM ${s}.session_events e
    WHERE e.session_id = p_session_id
      AND e.event_type = 'session.epoch_committed'
      AND e.data->>'attemptId' = p_payload->>'attemptId'
    ORDER BY e.seq DESC
    LIMIT 1;
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;

    INSERT INTO ${s}.session_events (session_id, event_type, data)
    VALUES (p_session_id, 'session.epoch_committed', p_payload)
    RETURNING seq INTO v_seq;

    UPDATE ${s}.sessions
    SET transcript_epoch = COALESCE(NULLIF(p_payload->>'toEpoch', ''), '0')::int,
        last_regenerated_at = NOW(),
        updated_at = NOW()
    WHERE session_id = p_session_id;

    INSERT INTO ${s}.session_metrics (session_id, regen_count)
    VALUES (p_session_id, 1)
    ON CONFLICT (session_id) DO UPDATE
    SET regen_count = COALESCE(${s}.session_metrics.regen_count, 0) + 1,
        updated_at = NOW();

    RETURN v_seq;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_record_regenerated(
    p_session_id TEXT,
    p_payload    JSONB
) RETURNS BIGINT AS $$
DECLARE
    v_existing BIGINT;
    v_seq      BIGINT;
BEGIN
    PERFORM 1 FROM ${s}.sessions WHERE session_id = p_session_id FOR UPDATE;

    SELECT e.seq INTO v_existing
    FROM ${s}.session_events e
    WHERE e.session_id = p_session_id
      AND e.event_type = 'session.regenerated'
      AND e.data->>'attemptId' = p_payload->>'attemptId'
    ORDER BY e.seq DESC
    LIMIT 1;
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;

    INSERT INTO ${s}.session_events (session_id, event_type, data)
    VALUES (p_session_id, 'session.regenerated', p_payload)
    RETURNING seq INTO v_seq;

    UPDATE ${s}.session_metrics
    SET last_regen_stats = p_payload->'stats',
        updated_at = NOW()
    WHERE session_id = p_session_id;

    RETURN v_seq;
END;
$$ LANGUAGE plpgsql;
`;
}
