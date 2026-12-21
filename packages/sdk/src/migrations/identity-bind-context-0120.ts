/**
 * Migration 0120 — the owner's identity picker context of a session tree (requirement 16, option A).
 *
 * sessions.identity_bind_context holds { surface, personSignedIn } on a ROOT (REQ16 visibility rule): the surface its create
 * boundary verified, and whether a person signed in there (true only on the portal, from the verified credential).
 * (the portal's surface and its client restriction from the verified credential, the SDK, MCP). list_logical_identities
 * lists the owner's choices in exactly that context, for the whole tree; children store nothing and read their root's.
 *
 * The value comes only from a current writer, for exactly the session id it creates (pilotswarm.identity_bind_context =
 * <session_id> chr(31) <json>, transaction-local); a value the insert itself supplies is never trusted, and a child never
 * stores one. It never changes afterwards, a missing one included (an old row stays without one and fails closed).
 * Existing rows are not changed. Idempotent.
 */
export function identityBindContextMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_bind_context JSONB;

DO $$ BEGIN
    ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_bind_context_shape CHECK (
        identity_bind_context IS NULL OR (
            jsonb_typeof(identity_bind_context) = 'object'
            AND (identity_bind_context - 'surface' - 'personSignedIn') = '{}'::jsonb
            AND identity_bind_context->>'surface' IN ('portal', 'rest', 'rpc', 'mcp', 'sdk', 'worker')
            AND jsonb_typeof(identity_bind_context->'personSignedIn') = 'boolean'
            AND ((identity_bind_context->>'personSignedIn')::boolean = false OR identity_bind_context->>'surface' = 'portal')
        )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_bind_context_bi()
RETURNS TRIGGER AS $$
DECLARE
    v_req TEXT := COALESCE(current_setting('pilotswarm.identity_bind_context', true), '');
BEGIN
    IF NEW.parent_session_id IS NULL AND v_req <> '' AND split_part(v_req, chr(31), 1) = NEW.session_id THEN
        NEW.identity_bind_context := NULLIF(split_part(v_req, chr(31), 2), '')::jsonb;
    ELSE
        NEW.identity_bind_context := NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_bind_context_bi ON ${s}.sessions;
CREATE TRIGGER cms_identity_bind_context_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_bind_context_bi();

CREATE OR REPLACE FUNCTION ${s}.cms_identity_bind_context_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.identity_bind_context IS DISTINCT FROM OLD.identity_bind_context THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity picker context of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_bind_context_bu ON ${s}.sessions;
CREATE TRIGGER cms_identity_bind_context_bu
    BEFORE UPDATE OF identity_bind_context ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_bind_context_bu();
`;
}
