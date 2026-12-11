/**
 * Migration 0106 — the agent package a session runs.
 *
 * Adds `sessions.agent_package JSONB`: the published package of the session's
 * bound agent, as the worker resolved it for the session's latest turn
 * (`{ name, version, revision }`, revision being the package's SHA256). NULL
 * for a session whose agent is not from a published package.
 *
 * `cms_set_session_agent_package` writes it only when it changed, and then
 * bumps `updated_at` so the catalog's delta sync picks it up. It touches no
 * other table, so it adds nothing to the lock-order invariant of 0105.
 *
 * Reads join the column from the raw `sessions` table, as for the other
 * later-added session columns, so no shared RETURNS TABLE proc is reshaped.
 */
export function sessionAgentPackageMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS agent_package JSONB;

CREATE OR REPLACE FUNCTION ${s}.cms_set_session_agent_package(
    p_session_id TEXT,
    p_agent_package JSONB
) RETURNS VOID AS $$
BEGIN
    UPDATE ${s}.sessions
       SET agent_package = p_agent_package,
           updated_at = now()
     WHERE session_id = p_session_id
       AND agent_package IS DISTINCT FROM p_agent_package;
END;
$$ LANGUAGE plpgsql;
`;
}
