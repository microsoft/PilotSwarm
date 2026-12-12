/**
 * Migration 0106 — Close open turn controls and carried steers when a session
 * is soft-deleted.
 *
 * Replaces `cms_soft_delete_session` so every terminal path closes open turn
 * controls in SQL (design decision P20), regardless of which caller invokes
 * soft delete:
 * 1. Locks the `sessions` row (`FOR UPDATE`) before inserting into
 *    `session_events`, upholding the migration 0105 global lock-order
 *    invariant (`sessions` row lock before `trg_session_events_seq_order`
 *    advisory lock).
 * 2. Preserves the system-session guard (`Cannot delete system session`) and
 *    avoids closing controls on a rejected system delete or missing row.
 * 3. Calls `cms_turn_close_all(p_session_id, 'terminal')` to record
 *    `session.control_outcome` (`not_delivered` / `stopped`) for open controls
 *    and `session.carried_steers_closed` (`reason: 'terminal'`) for unclosed
 *    carried steers. Writes nothing when nothing is open.
 * 4. Clears `active_turn_index = NULL` alongside setting `deleted_at = now()`
 *    and `updated_at = now()`.
 */
export function turnControlSoftDeleteMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION ${s}.cms_soft_delete_session(
    p_session_id TEXT
) RETURNS VOID AS $$
DECLARE
    v_is_system BOOLEAN;
    v_found BOOLEAN;
BEGIN
    SELECT is_system INTO v_is_system
    FROM ${s}.sessions
    WHERE session_id = p_session_id
    FOR UPDATE;
    v_found := FOUND;

    IF v_is_system THEN
        RAISE EXCEPTION 'Cannot delete system session';
    END IF;

    IF v_found THEN
        PERFORM ${s}.cms_turn_close_all(p_session_id, 'terminal');

        UPDATE ${s}.sessions
        SET active_turn_index = NULL,
            deleted_at = now(),
            updated_at = now()
        WHERE session_id = p_session_id;
    END IF;

    DELETE FROM ${s}.session_child_outcomes
    WHERE parent_session_id = p_session_id;

    UPDATE ${s}.session_metric_summaries
    SET deleted_at = now(), updated_at = now()
    WHERE session_id = p_session_id;
END;
$$ LANGUAGE plpgsql;
`;
}
