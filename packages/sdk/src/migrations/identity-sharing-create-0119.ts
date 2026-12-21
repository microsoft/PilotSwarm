/**
 * Migration 0119 — no shared visibility at create for a session of a no-sharing identity.
 *
 * 0118 refuses a visibility change away from 'private' on a tree whose identity is recorded 'private' in
 * identity_sharing (or an owner-bound tree), but only on UPDATE. A row inserted with a shared visibility (a child created
 * with a deployment's default visibility, or any writer that names one) skipped it. A BEFORE INSERT trigger now stores
 * such a row 'private', as 0113 does for an owner-bound row. It runs after the 0113 and 0117 insert triggers (name order),
 * so the row's identity name and root are known: the tree's identity is the root's name, else the row's own.
 *
 * 0118 is not edited. Existing rows are not changed. Idempotent.
 */
export function identitySharingCreateMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sharing_visibility_bi()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.visibility IS DISTINCT FROM 'private' AND EXISTS (
        SELECT 1 FROM ${s}.identity_sharing p
         WHERE p.sharing = 'private'
           AND p.identity = COALESCE((SELECT r.identity FROM ${s}.sessions r WHERE r.session_id = NEW.root_session_id), NEW.identity)
    ) THEN
        NEW.visibility := 'private';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sharing_visibility_bi ON ${s}.sessions;
CREATE TRIGGER cms_identity_sharing_visibility_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sharing_visibility_bi();
`;
}
