/**
 * Migration 0122 — UX-2: the base URL of each call made as the user, on its audit row.
 *
 * identity_tool_calls.base_url: scheme, host and path of the call (no query string, no fragment, no body), at most
 * 512 characters; NULL for rows written before this migration and for a refusal that had no valid URL. It is written
 * with the attempt or refusal row and never changes: the settle-only trigger now also keeps base_url fixed.
 * Every statement is idempotent.
 */
export function identityToolCallBaseUrlMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.identity_tool_calls ADD COLUMN IF NOT EXISTS base_url TEXT;
DO $$ BEGIN
    ALTER TABLE ${s}.identity_tool_calls ADD CONSTRAINT identity_tool_calls_base_url_shape
        CHECK (base_url IS NULL OR (char_length(base_url) <= 512 AND position('?' in base_url) = 0 AND position('#' in base_url) = 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_tool_calls_settle_only()
RETURNS TRIGGER AS $$
BEGIN
    IF (NEW.call_id, NEW.owner_provider, NEW.owner_subject, NEW.root_session_id, NEW.session_id, NEW.run_id,
        NEW.node_execution_id, NEW.step, NEW.tool, NEW.resource, NEW.started_at, NEW.base_url)
       IS DISTINCT FROM
       (OLD.call_id, OLD.owner_provider, OLD.owner_subject, OLD.root_session_id, OLD.session_id, OLD.run_id,
        OLD.node_execution_id, OLD.step, OLD.tool, OLD.resource, OLD.started_at, OLD.base_url) THEN
        RAISE EXCEPTION 'identity_tool_calls: only outcome and ended_at change when a call is settled'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;
}
