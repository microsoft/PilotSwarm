/**
 * The rows of finished sandbox commands lose their content, and most of them stay (cms.ts emptyToolsSandboxCalls). This adds what that needs:
 *
 * - `told_at`: since when the result of the call is in a saved conversation. Null: a next turn can still need the content.
 * - `content_removed_at`: since when the row has no arguments, no result and no context any more. Its key, its state, its times and its
 *   checksums stay, so the same request finds it and does nothing a second time.
 * - A trigger for the delete of a session. Nobody asks for its commands any more, so it sets `told_at` to the past, and the next
 *   passes of the Cleanup run delete each row as soon as its command has ended. Its name comes after the trigger of migration
 *   0115, which takes the locks of the sandbox first.
 * - An index of the rows to empty, and one of the emptied rows to delete, each by the time that counts.
 *
 * The steps run one by one, because `CREATE INDEX CONCURRENTLY` cannot run in a transaction. Reads and writes go on beside it. Each can run again.
 */
export function toolsSandboxEmptyCallsMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const name = schema.replace(/'/g, "''");
    return [
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ${s}.managed_tool_calls ADD COLUMN IF NOT EXISTS told_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS content_removed_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION ${s}.cms_tools_sandbox_end_session_calls() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE ${s}.managed_tool_calls SET told_at = '-infinity'
     WHERE session_id = OLD.session_id AND told_at IS DISTINCT FROM '-infinity';
    RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS trg_tools_sandbox_z_end_calls ON ${s}.sessions;
CREATE TRIGGER trg_tools_sandbox_z_end_calls
    AFTER UPDATE OF deleted_at ON ${s}.sessions
    FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION ${s}.cms_tools_sandbox_end_session_calls();

DROP TRIGGER IF EXISTS trg_tools_sandbox_z_end_calls_purge ON ${s}.sessions;
CREATE TRIGGER trg_tools_sandbox_z_end_calls_purge
    AFTER DELETE ON ${s}.sessions
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_tools_sandbox_end_session_calls();
COMMIT;
`,
        `
UPDATE ${s}.managed_tool_calls c SET told_at = '-infinity'
 WHERE c.told_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${s}.sessions t WHERE t.session_id = c.session_id AND t.lifetime_id = c.lifetime_id AND t.deleted_at IS NULL);
`,
        // Before this version, the release of a machine ended a call without a time. So such an end can be of today, and each finished call without a turn gets one more day.
        `
UPDATE ${s}.managed_tool_calls SET told_at = now()
 WHERE told_at IS NULL AND turn_id IS NULL AND status <> 'pending' AND job_tree_state = 'exited';
`,
        `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $unfinished_idx$
DECLARE one TEXT;
BEGIN
    FOR one IN
        SELECT c.relname FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = '${name}' AND c.relname IN ('idx_managed_tool_calls_to_empty', 'idx_managed_tool_calls_to_delete') AND NOT i.indisvalid
    LOOP
        EXECUTE format('DROP INDEX %I.%I', '${name}', one);
    END LOOP;
END
$unfinished_idx$;
COMMIT;
`,
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_managed_tool_calls_to_empty
    ON ${s}.managed_tool_calls ((COALESCE(told_at, CASE WHEN turn_id IS NULL THEN updated_at END)))
    WHERE status <> 'pending' AND job_tree_state = 'exited' AND content_removed_at IS NULL;
`,
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_managed_tool_calls_to_delete
    ON ${s}.managed_tool_calls ((CASE WHEN told_at = '-infinity' THEN told_at ELSE content_removed_at END))
    WHERE content_removed_at IS NOT NULL AND (told_at = '-infinity' OR (role = 'control' AND execution_class = 'read'));
`,
    ];
}
