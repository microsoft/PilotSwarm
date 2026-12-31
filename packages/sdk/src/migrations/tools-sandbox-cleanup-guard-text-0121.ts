/**
 * Migration 0121 — Make the active-run soft-delete guard refusal message on marked
 * system Workflow sessions static (no session_id interpolation).
 *
 * Replaces only `workflow_guard_marked_session_delete()` created in 0119, preserving
 * identical trigger conditions, SQLSTATE (`23514`), and `SYSTEM_WORKFLOW_LOCKED:` prefix.
 */
export function toolsSandboxCleanupGuardTextMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    return `
-- 0121_tools_sandbox_cleanup_guard_text

SET LOCAL lock_timeout = '5s';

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
            RAISE EXCEPTION 'SYSTEM_WORKFLOW_LOCKED: cannot soft-delete marked system workflow session while its marked run is active'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
`;
}
