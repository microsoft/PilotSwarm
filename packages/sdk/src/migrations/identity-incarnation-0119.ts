/**
 * Migration 0119 — every session row carries an immutable incarnation.
 *
 * A session ID can be reused: a purged session can be created again, and a
 * catalog can be restored or imported next to a fact store it was not paired
 * with. The fact store binds its classification of a session to this value,
 * so facts written by one incarnation never open to another that has the same
 * ID. Rows that exist before this migration get a "legacy:" value, which the
 * fact store accepts for classification rows written before it bound
 * incarnations. A soft-deleted row that is revived keeps its incarnation; a
 * row that is removed and created again gets a new one. The update trigger
 * refuses every change. Every statement is idempotent.
 */
export function identityIncarnationMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS incarnation TEXT;
UPDATE ${s}.sessions SET incarnation = 'legacy:' || gen_random_uuid()::text WHERE incarnation IS NULL;
ALTER TABLE ${s}.sessions ALTER COLUMN incarnation SET DEFAULT gen_random_uuid()::text;
ALTER TABLE ${s}.sessions ALTER COLUMN incarnation SET NOT NULL;

CREATE OR REPLACE FUNCTION ${s}.cms_session_incarnation_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.incarnation IS DISTINCT FROM OLD.incarnation THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the incarnation of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_session_incarnation_bu ON ${s}.sessions;
CREATE TRIGGER cms_session_incarnation_bu BEFORE UPDATE OF incarnation ON ${s}.sessions
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_session_incarnation_bu();
`;
}
