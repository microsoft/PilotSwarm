/**
 * Migration 0121 — the audit of every tool call made as the user (AUDIT-1).
 *
 * identity_tool_calls: one row per delegated call, keyed by the session whose tool ran (a chat session, an agent-step
 * child or a Workflow session). It is written before the call is sent (outcome 'attempt') and settled after it, and
 * one row is written per refusal (outcome = its code). A Workflow script step adds run_id, node_execution_id and step;
 * those stay NULL for every other caller. No token, header, argument or result is stored.
 *
 * The table and its row security are always created. Whether a worker writes rows is the deployment setting
 * PILOTSWARM_IDENTITY_TOOL_AUDIT (off | on, unset = off); see identity-tool-audit.ts.
 *
 * Row security (forced, so the table owner is held to it too):
 *  - insert: any row (the worker writes the attempt or refusal row without reading anything back);
 *  - select: only the owner named by the transaction-local setting pilotswarm.identity_audit_owner;
 *  - update: only that owner's 'attempt' row, only to a settled outcome; a trigger refuses a change to any column
 *    other than outcome and ended_at;
 *  - delete: no policy, so no row is deleted through this login.
 * A login with BYPASSRLS is not held to these policies; a least-privilege runtime role is the deployment's part.
 *
 * It replaces migration 0120's workflow_identity_tool_calls (script steps only; test data, no production use), which
 * it drops with its rows. 0120 stays as it was, so a database that already ran it gets the new table from this
 * migration. Every statement is idempotent. Both providers (postgres, horizondb) run it through CMS_MIGRATIONS.
 */
const OWNER_SETTING = "pilotswarm.identity_audit_owner";

export function identityToolCallsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const owner = `(owner_provider || chr(1) || owner_subject) = current_setting('${OWNER_SETTING}', true)`;
    return `
DROP TABLE IF EXISTS ${s}.workflow_identity_tool_calls;
CREATE TABLE IF NOT EXISTS ${s}.identity_tool_calls (
    call_id              UUID PRIMARY KEY,
    owner_provider       TEXT,
    owner_subject        TEXT,
    root_session_id      TEXT,
    session_id           TEXT NOT NULL,
    run_id               TEXT,
    node_execution_id    TEXT,
    step                 INTEGER,
    tool                 TEXT NOT NULL,
    resource             TEXT NOT NULL,
    outcome              TEXT NOT NULL DEFAULT 'attempt',
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at             TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_session ON ${s}.identity_tool_calls (session_id);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_root ON ${s}.identity_tool_calls (root_session_id);
CREATE INDEX IF NOT EXISTS idx_identity_tool_calls_run ON ${s}.identity_tool_calls (run_id);

ALTER TABLE ${s}.identity_tool_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.identity_tool_calls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS identity_tool_calls_insert ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_insert ON ${s}.identity_tool_calls FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS identity_tool_calls_owner_read ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_owner_read ON ${s}.identity_tool_calls FOR SELECT USING (${owner});
DROP POLICY IF EXISTS identity_tool_calls_settle ON ${s}.identity_tool_calls;
CREATE POLICY identity_tool_calls_settle ON ${s}.identity_tool_calls FOR UPDATE
    USING (outcome = 'attempt' AND ${owner})
    WITH CHECK (outcome <> 'attempt' AND ended_at IS NOT NULL AND ${owner});

CREATE OR REPLACE FUNCTION ${s}.cms_identity_tool_calls_settle_only()
RETURNS TRIGGER AS $$
BEGIN
    IF (NEW.call_id, NEW.owner_provider, NEW.owner_subject, NEW.root_session_id, NEW.session_id, NEW.run_id,
        NEW.node_execution_id, NEW.step, NEW.tool, NEW.resource, NEW.started_at)
       IS DISTINCT FROM
       (OLD.call_id, OLD.owner_provider, OLD.owner_subject, OLD.root_session_id, OLD.session_id, OLD.run_id,
        OLD.node_execution_id, OLD.step, OLD.tool, OLD.resource, OLD.started_at) THEN
        RAISE EXCEPTION 'identity_tool_calls: only outcome and ended_at change when a call is settled'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS identity_tool_calls_settle_only ON ${s}.identity_tool_calls;
CREATE TRIGGER identity_tool_calls_settle_only BEFORE UPDATE ON ${s}.identity_tool_calls
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_tool_calls_settle_only();
`;
}
