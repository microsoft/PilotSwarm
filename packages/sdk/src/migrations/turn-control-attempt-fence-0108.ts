/**
 * Migration 0108 — Attempt-scoped fence on CMS turn-control writeback.
 * See migrations/0108_diff.md and docs/botdocs/issue-386/design-spec.md.
 *
 * When a running turn's activity loses its lock, duroxide cancels attempt A and
 * starts retry attempt B at the same turn index. Migration 0082's writeback
 * fence (`turn_high <= p_turn_index`) cannot distinguish two attempts at the
 * same index, so A's late writeback could clear B's `active_turn_index` and
 * break Stop/Steer (`no_turn`).
 *
 * This migration:
 * 1. Adds nullable `sessions.active_turn_attempt TEXT` (metadata-only).
 * 2. Replaces `cms_turn_start` with an optional 5th parameter
 *    `p_attempt TEXT DEFAULT NULL` that stores `active_turn_attempt` alongside
 *    `active_turn_index` and `turn_high`.
 * 3. Replaces `cms_complete_turn_writeback` with an optional 24th parameter
 *    `p_attempt_id TEXT DEFAULT NULL` so a stale attempt at `turn_high = p_turn_index`
 *    skips the session-state update, still records its metrics, and returns FALSE
 *    (keeping `active_turn_attempt` pinned to `turn_high` after completion).
 * 4. Resets `active_turn_attempt = NULL` in `cms_turn_lifetime_reset` and
 *    `cms_archive_system_session_for_restart`.
 */
export function turnControlAttemptFenceMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
-- 0108_turn_control_attempt_fence

SET LOCAL lock_timeout = '5s';

ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS active_turn_attempt TEXT;

-- ── Turn start: store optional attempt id alongside turn_high ────
DROP FUNCTION IF EXISTS ${s}.cms_turn_start(TEXT, INT, JSONB, TEXT);

CREATE OR REPLACE FUNCTION ${s}.cms_turn_start(
    p_session TEXT,
    p_turn    INT,
    p_records JSONB,
    p_worker  TEXT,
    p_attempt TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
    v_high INT;
    v_attempt TEXT := NULLIF(BTRIM(p_attempt), '');
BEGIN
    SELECT x.turn_high INTO v_high FROM ${s}.sessions x WHERE x.session_id = p_session FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('stopped', false, 'controls', '[]'::jsonb);
    END IF;
    IF p_turn < v_high THEN
        RETURN '{"stale":true}'::jsonb;    -- a newer turn already started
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

-- ── End-of-turn write: optional 24th argument p_attempt_id ───────
-- Drops the 23-argument signature and recreates it with p_attempt_id DEFAULT NULL
-- in one transaction so existing 23-argument callers resolve cleanly without
-- overload ambiguity.
DROP FUNCTION IF EXISTS ${s}.cms_complete_turn_writeback(
    TEXT, TEXT, TEXT, TEXT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER,
    BIGINT, BIGINT, BIGINT, BIGINT, INTEGER, INTEGER, TEXT[], TEXT, TEXT, TEXT,
    TEXT, TIMESTAMPTZ, TEXT, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION ${s}.cms_complete_turn_writeback(
    p_session_id         TEXT,
    p_agent_id           TEXT,
    p_model              TEXT,
    p_reasoning_effort   TEXT,
    p_turn_index         INTEGER,
    p_started_at         TIMESTAMPTZ,
    p_ended_at           TIMESTAMPTZ,
    p_duration_ms        INTEGER,
    p_tokens_input       BIGINT,
    p_tokens_output      BIGINT,
    p_tokens_cache_read  BIGINT,
    p_tokens_cache_write BIGINT,
    p_tool_calls         INTEGER,
    p_tool_errors        INTEGER,
    p_tool_names         TEXT[],
    p_result_type        TEXT,
    p_error_message      TEXT,
    p_worker_node_id     TEXT,
    p_state              TEXT,
    p_last_active_at     TIMESTAMPTZ,
    p_last_error         TEXT,
    p_wait_reason        TEXT,
    p_current_iteration  INTEGER,
    p_attempt_id         TEXT DEFAULT NULL
) RETURNS BOOLEAN AS $$
DECLARE
    v_reasoning_effort TEXT := NULLIF(BTRIM(p_reasoning_effort), '');
    v_attempt_id TEXT := NULLIF(BTRIM(p_attempt_id), '');
    v_ended_at TIMESTAMPTZ := COALESCE(p_ended_at, now());
    v_started_at TIMESTAMPTZ := COALESCE(p_started_at, v_ended_at);
    v_duration_ms INTEGER := GREATEST(0, COALESCE(p_duration_ms, FLOOR(EXTRACT(EPOCH FROM (v_ended_at - v_started_at)) * 1000)::INT));
    v_session_updated BOOLEAN := FALSE;
BEGIN
    -- Turn control: the row lock orders this write against a concurrent add
    -- and against a retry's cms_turn_start at the same turn index.
    -- A stale attempt of an older turn (turn_high > p_turn_index) or an older
    -- attempt at the same turn index (turn_high = p_turn_index with a non-null
    -- stored active_turn_attempt that differs from v_attempt_id) skips the
    -- session-state part and still records its metrics. active_turn_attempt
    -- stays pinned to turn_high (like turn_high itself) so a late writeback
    -- arriving after the winning attempt finished cannot clobber final state.
    PERFORM 1 FROM ${s}.sessions x WHERE x.session_id = p_session_id FOR UPDATE;
    UPDATE ${s}.sessions
    SET state = COALESCE(p_state, state),
        last_active_at = COALESCE(p_last_active_at, v_ended_at),
        current_iteration = COALESCE(p_current_iteration, current_iteration),
        last_error = p_last_error,
        wait_reason = p_wait_reason,
        active_turn_index = NULL,
        updated_at = now()
    WHERE session_id = p_session_id
      AND (
          p_turn_index IS NULL
          OR (
              turn_high <= p_turn_index
              AND (
                  turn_high < p_turn_index
                  OR active_turn_attempt IS NULL
                  OR active_turn_attempt = v_attempt_id
              )
          )
      );
    v_session_updated := FOUND;

    INSERT INTO ${s}.session_metrics (
        session_id, agent_id, model, reasoning_effort,
        tokens_input, tokens_output, tokens_cache_read, tokens_cache_write
    ) VALUES (
        p_session_id, p_agent_id, p_model, v_reasoning_effort,
        COALESCE(p_tokens_input, 0), COALESCE(p_tokens_output, 0),
        COALESCE(p_tokens_cache_read, 0), COALESCE(p_tokens_cache_write, 0)
    )
    ON CONFLICT (session_id) DO UPDATE SET
        agent_id = COALESCE(${s}.session_metrics.agent_id, EXCLUDED.agent_id),
        model = COALESCE(EXCLUDED.model, ${s}.session_metrics.model),
        reasoning_effort = COALESCE(EXCLUDED.reasoning_effort, ${s}.session_metrics.reasoning_effort),
        tokens_input = ${s}.session_metrics.tokens_input + EXCLUDED.tokens_input,
        tokens_output = ${s}.session_metrics.tokens_output + EXCLUDED.tokens_output,
        tokens_cache_read = ${s}.session_metrics.tokens_cache_read + EXCLUDED.tokens_cache_read,
        tokens_cache_write = ${s}.session_metrics.tokens_cache_write + EXCLUDED.tokens_cache_write,
        updated_at = now();

    INSERT INTO ${s}.session_turn_metrics (
        session_id, agent_id, model, reasoning_effort, turn_index,
        started_at, ended_at, duration_ms,
        tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
        tool_calls, tool_errors, result_type, error_message, worker_node_id
    ) VALUES (
        p_session_id, p_agent_id, p_model, v_reasoning_effort, COALESCE(p_turn_index, 0),
        v_started_at, v_ended_at, v_duration_ms,
        COALESCE(p_tokens_input, 0), COALESCE(p_tokens_output, 0),
        COALESCE(p_tokens_cache_read, 0), COALESCE(p_tokens_cache_write, 0),
        COALESCE(p_tool_calls, 0), COALESCE(p_tool_errors, 0),
        p_result_type, p_error_message, p_worker_node_id
    );

    INSERT INTO ${s}.session_events (session_id, event_type, data, worker_node_id)
    VALUES (
        p_session_id,
        'session.turn_completed',
        jsonb_build_object(
            'iteration', COALESCE(p_turn_index, 0),
            'turnIndex', COALESCE(p_turn_index, 0),
            'model', p_model,
            'reasoningEffort', v_reasoning_effort,
            'startedAt', v_started_at,
            'endedAt', v_ended_at,
            'durationMs', v_duration_ms,
            'tokensInput', COALESCE(p_tokens_input, 0),
            'tokensOutput', COALESCE(p_tokens_output, 0),
            'tokensCacheRead', COALESCE(p_tokens_cache_read, 0),
            'tokensCacheWrite', COALESCE(p_tokens_cache_write, 0),
            'toolCalls', COALESCE(p_tool_calls, 0),
            'toolErrors', COALESCE(p_tool_errors, 0),
            'toolNames', to_jsonb(COALESCE(p_tool_names, ARRAY[]::TEXT[])),
            'resultType', p_result_type,
            'errorMessage', p_error_message,
            'workerNodeId', p_worker_node_id
        ),
        p_worker_node_id
    );

    -- A fenced-out writeback reports false so a stale attempt does not
    -- inspect or trigger turnEnd against the active retry's open controls.
    IF NOT v_session_updated THEN
        RETURN FALSE;
    END IF;

    -- Turn control: checked under the row lock taken above, so a
    -- control added just before is seen and none can be added after.
    RETURN EXISTS (SELECT 1 FROM ${s}.cms_turn_open_controls(p_session_id, COALESCE(p_turn_index, 0)));
END;
$$ LANGUAGE plpgsql;

-- ── Lifetime resets: also clear active_turn_attempt ──────────────
CREATE OR REPLACE FUNCTION ${s}.cms_turn_lifetime_reset(p_session TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
    v_deleted TIMESTAMPTZ;
BEGIN
    SELECT x.deleted_at INTO v_deleted FROM ${s}.sessions x WHERE x.session_id = p_session FOR UPDATE;
    IF NOT FOUND OR v_deleted IS NULL THEN
        RETURN;
    END IF;
    PERFORM ${s}.cms_turn_close_all(p_session, 'terminal');
    UPDATE ${s}.sessions x
       SET turn_high = -1,
           active_turn_index = NULL,
           active_turn_attempt = NULL,
           turn_base_seq = COALESCE((SELECT MAX(e.seq) FROM ${s}.session_events e WHERE e.session_id = p_session), x.turn_base_seq)
     WHERE x.session_id = p_session;
END $$;

CREATE OR REPLACE FUNCTION ${s}.cms_archive_system_session_for_restart(
    p_session_id TEXT,
    p_state      TEXT,
    p_last_error TEXT DEFAULT NULL
) RETURNS VOID AS $$
DECLARE
    v_is_system BOOLEAN;
BEGIN
    SELECT is_system INTO v_is_system
    FROM ${s}.sessions
    WHERE session_id = p_session_id
      AND deleted_at IS NULL;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF NOT v_is_system THEN
        RAISE EXCEPTION 'Cannot archive non-system session for system restart';
    END IF;

    IF p_state NOT IN ('completed', 'cancelled', 'failed') THEN
        RAISE EXCEPTION 'Invalid system restart archive state: %', p_state;
    END IF;

    DELETE FROM ${s}.session_events
    WHERE session_id = p_session_id;

    DELETE FROM ${s}.session_turn_metrics
    WHERE session_id = p_session_id;

    DELETE FROM ${s}.session_metric_summaries
    WHERE session_id = p_session_id;

    DELETE FROM ${s}.session_child_outcomes
    WHERE child_session_id = p_session_id
       OR parent_session_id = p_session_id;

    UPDATE ${s}.sessions
    SET state               = p_state,
        last_error          = p_last_error,
        wait_reason         = NULL,
        orchestration_id    = NULL,
        last_active_at      = NULL,
        current_iteration   = 0,
        short_summary       = NULL,
        summary_state       = NULL,
        summary_updated_at  = NULL,
        active_turn_index   = NULL,
        active_turn_attempt = NULL,
        turn_high           = -1,
        turn_base_seq       = 0,
        deleted_at          = now(),
        updated_at          = now()
    WHERE session_id = p_session_id;
END;
$$ LANGUAGE plpgsql;
`;
}
