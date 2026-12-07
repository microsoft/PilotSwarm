/**
 * Migration 0120 — the owner's grants and the audit of owner-tool calls by Workflow script steps in a Run-as-me tree (WF-SCRIPT-TOOLS).
 *
 * workflow_identity_tool_grants: the owner's approval of one owner-token tool for one Workflow revision (and its IR hash)
 * in one tree, written only through the owner's authenticated portal call. It holds the tree and owner revoke
 * generations it was written under, so any later revoke of the tree or the owner voids it. A revoked row stays.
 *
 * workflow_identity_tool_calls: one row per call, written before the call is sent (outcome 'attempt') and settled
 * after it, and one per refusal (outcome = its code). origin names the owner's approval the call relied on. No token,
 * header, argument or result is stored. Every statement is idempotent. Both providers (postgres, horizondb) run it:
 * their session catalog is PgSessionCatalog, migrated by CMS_MIGRATIONS.
 */
export function identityScriptToolsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.workflow_identity_tool_grants (
    grant_id             BIGSERIAL PRIMARY KEY,
    owner_provider       TEXT NOT NULL,
    owner_subject        TEXT NOT NULL,
    root_session_id      TEXT NOT NULL,
    workflow_session_id  TEXT NOT NULL,
    revision             INTEGER NOT NULL,
    ir_sha256            TEXT NOT NULL,
    tool                 TEXT NOT NULL,
    resource             TEXT NOT NULL,
    generation           BIGINT NOT NULL,
    owner_generation     BIGINT NOT NULL,
    granted_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at           TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_workflow_identity_tool_grants_key
    ON ${s}.workflow_identity_tool_grants (workflow_session_id, revision, tool, owner_subject);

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
    origin               TEXT,
    outcome              TEXT NOT NULL DEFAULT 'attempt',
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at             TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_workflow_identity_tool_calls_run ON ${s}.workflow_identity_tool_calls (run_id);
`;
}
