/**
 * Migration 0116 — a session's identity mode is fixed at insert.
 *
 * 0106 let a managed root become an identity root when a matching identity
 * request was in force. No create path needs it (an existing row keeps its
 * identity and a create over it is refused), and the fact store's managed
 * classification relies on the mode never changing after insert. The update
 * trigger now refuses every change of identity mode, provider or subject.
 * Every statement is idempotent.
 */
export function identityModeFixedMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.identity_mode = 'user' THEN
        IF NEW.identity_mode IS DISTINCT FROM OLD.identity_mode
           OR NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
           OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the identity of session % cannot change', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF NEW.parent_session_id IS DISTINCT FROM OLD.parent_session_id
           OR NEW.root_session_id IS DISTINCT FROM OLD.root_session_id THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the lineage of identity session % cannot change', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        IF NEW.visibility IS DISTINCT FROM 'private' AND NEW.visibility IS DISTINCT FROM OLD.visibility THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: identity session % cannot be shared', OLD.session_id
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.identity_mode IS DISTINCT FROM OLD.identity_mode
       OR NEW.identity_provider IS DISTINCT FROM OLD.identity_provider
       OR NEW.identity_subject IS DISTINCT FROM OLD.identity_subject THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: session % cannot be converted to or from an identity session', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;

    -- A managed row cannot be moved into an identity tree.
    IF (NEW.parent_session_id IS DISTINCT FROM OLD.parent_session_id
        OR NEW.root_session_id IS DISTINCT FROM OLD.root_session_id)
       AND EXISTS (
           SELECT 1 FROM ${s}.sessions x
            WHERE x.session_id IN (NEW.parent_session_id, NEW.root_session_id)
              AND x.identity_mode = 'user'
       ) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % cannot join an identity session tree', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;
}
