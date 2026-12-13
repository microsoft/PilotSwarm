/**
 * Migration 0110 — Forward paging from sequence 0 in cms_get_session_events.
 * See migrations/0110_diff.md and docs/botdocs/issue-516/design-spec.md.
 *
 * Migrations 0013 (3-arg) and 0025 (4-arg) checked
 * `IF p_after_seq IS NOT NULL AND p_after_seq > 0`, which treated `p_after_seq = 0`
 * identically to `NULL` (returning the newest page instead of the oldest page).
 *
 * This migration replaces both overloads in place (same parameter lists and
 * `RETURNS SETOF session_events` result shape) to test
 * `IF p_after_seq IS NOT NULL AND p_after_seq >= 0`:
 * - `p_after_seq IS NULL` (omitted): latest `v_limit` events, ordered ASC.
 * - `p_after_seq = 0`: first `v_limit` events (`seq > 0`), oldest first.
 * - `p_after_seq > 0`: next forward page (`seq > p_after_seq`), oldest first.
 */
export function sessionEventsAfterSeqZeroMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    return `
-- 0110_session_events_after_seq_zero

SET LOCAL lock_timeout = '5s';

-- ── cms_get_session_events (3-arg unfiltered overload, baseline 0013) ────
CREATE OR REPLACE FUNCTION ${s}.cms_get_session_events(
    p_session_id TEXT,
    p_after_seq  BIGINT,
    p_limit      INT
) RETURNS SETOF ${s}.session_events AS $$
DECLARE
    v_limit INT := GREATEST(1, LEAST(COALESCE(p_limit, 1000), 1000));
BEGIN
    IF p_after_seq IS NOT NULL AND p_after_seq >= 0 THEN
        RETURN QUERY
        SELECT * FROM ${s}.session_events
        WHERE session_id = p_session_id AND seq > p_after_seq
        ORDER BY seq ASC LIMIT v_limit;
    ELSE
        RETURN QUERY
        SELECT * FROM (
            SELECT * FROM ${s}.session_events
            WHERE session_id = p_session_id
            ORDER BY seq DESC LIMIT v_limit
        ) t ORDER BY seq ASC;
    END IF;
END;
$$ LANGUAGE plpgsql;

-- ── cms_get_session_events (4-arg type-filtered overload, baseline 0025) ──
CREATE OR REPLACE FUNCTION ${s}.cms_get_session_events(
    p_session_id  TEXT,
    p_after_seq   BIGINT,
    p_limit       INT,
    p_event_types TEXT[]
) RETURNS SETOF ${s}.session_events AS $$
DECLARE
    v_limit INT := GREATEST(1, LEAST(COALESCE(p_limit, 1000), 1000));
BEGIN
    IF p_after_seq IS NOT NULL AND p_after_seq >= 0 THEN
        RETURN QUERY
        SELECT * FROM ${s}.session_events
        WHERE session_id = p_session_id AND seq > p_after_seq
          AND (p_event_types IS NULL OR event_type = ANY(p_event_types))
        ORDER BY seq ASC LIMIT v_limit;
    ELSE
        RETURN QUERY
        SELECT * FROM (
            SELECT * FROM ${s}.session_events
            WHERE session_id = p_session_id
              AND (p_event_types IS NULL OR event_type = ANY(p_event_types))
            ORDER BY seq DESC LIMIT v_limit
        ) t ORDER BY seq ASC;
    END IF;
END;
$$ LANGUAGE plpgsql;
`;
}
