/**
 * Migration 0131 — an owner-bound session has no tool sandbox.
 *
 * A sandbox runs with the identity its provider gives it, never as the owner. The client and the catalog refuse the pair
 * with IDENTITY_SANDBOX_NOT_SUPPORTED; this guard on session_sandbox_bindings is the backstop for every other writer.
 * A binding of kind 'null' (the session's commands run on the Worker) stays allowed.
 */
export function identitySandboxGuardMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE FUNCTION ${s}.cms_identity_sandbox_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM ${s}.sessions x WHERE x.session_id = NEW.session_id AND x.identity_provider IS NOT NULL) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: owner-bound session % cannot use a tool sandbox', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cms_identity_sandbox_guard
    BEFORE INSERT OR UPDATE OF kind, session_id ON ${s}.session_sandbox_bindings
    FOR EACH ROW
    WHEN (NEW.kind <> 'null')
    EXECUTE FUNCTION ${s}.cms_identity_sandbox_guard();
`;
}
