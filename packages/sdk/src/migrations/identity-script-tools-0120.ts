/**
 * Migration 0120 — the audit of owner-tool calls by Workflow script steps in a Run-as-me tree (WF-SCRIPT-TOOLS).
 *
 * workflow_identity_tool_calls: one row per call, written before the call is sent (outcome 'attempt') and settled
 * after it, and one per refusal (outcome = its code). Consent is the session's one Allow prompt, so no approval is
 * stored here. No token, header, argument or result is stored. Every statement is idempotent. Both providers
 * (postgres, horizondb) run it: their session catalog is PgSessionCatalog, migrated by CMS_MIGRATIONS.
 */
export function identityScriptToolsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.workflow_identity_tool_calls (
    call_id              BIGSERIAL PRIMARY KEY,
    owner_provider       TEXT,
    owner_subject        TEXT,
    root_session_id      TEXT,
    workflow_session_id  TEXT NOT NULL,
    run_id               TEXT NOT NULL,
    node_execution_id    TEXT NOT NULL,
    step                 INTEGER NOT NULL,
    tool                 TEXT NOT NULL,
    resource             TEXT NOT NULL,
    outcome              TEXT NOT NULL DEFAULT 'attempt',
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at             TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_workflow_identity_tool_calls_run ON ${s}.workflow_identity_tool_calls (run_id);
`;
}
