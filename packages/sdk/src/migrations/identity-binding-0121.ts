/**
 * Migration 0121 — the provider binding a session tree is pinned to (requirement 2, "Provider pins survive restart").
 *
 * sessions.identity_binding is a stable, non-secret key of the credential provider of the tree's identity when its root
 * was created: "ambient", "owner-token-broker", or "custom:" plus a sha256 digest of a custom provider. Every turn,
 * child create, Workflow step and credential lookup compares it with the provider the sealed registry gives the identity
 * now, and refuses a change (IDENTITY_LOOKUP_UNAVAILABLE) even when the mode stays the same.
 *
 * - A root takes the key only from a current writer, for exactly the session id it creates
 *   (pilotswarm.identity_binding = <session_id> chr(31) <key>, transaction-local), and only in the key's shape. A value
 *   the insert itself supplies is never trusted; a root without a valid request stays NULL, which refuses (fail closed).
 * - A child takes its parent's key unchanged (NULL included); a request that names it with another key is refused.
 * - The key never changes, a NULL one included.
 * - Proof of legacy: the rows that exist when this migration adds the column, and only those, get "legacy:" plus the
 *   provider kind their stored mode implies ("user" -> owner-token-broker, else ambient). Only these use the historical
 *   mode mapping; a NULL key on a later row is not proof of anything.
 * - Workflow runs copy their Workflow session's key at insert (existing runs from their session) and never change it.
 *
 * Forward only. Idempotent: the legacy backfill runs only in the statement that adds the column.
 */
export function identityBindingMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lit = `'${schema.replace(/'/g, "''")}'`;
    return `
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = ${lit} AND table_name = 'sessions' AND column_name = 'identity_binding') THEN
        ALTER TABLE ${s}.sessions ADD COLUMN identity_binding TEXT;
        UPDATE ${s}.sessions
           SET identity_binding = CASE WHEN identity_mode = 'user' THEN 'legacy:owner-token-broker' ELSE 'legacy:ambient' END;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = ${lit} AND table_name = 'workflow_runs' AND column_name = 'identity_binding') THEN
        ALTER TABLE ${s}.workflow_runs ADD COLUMN identity_binding TEXT;
        UPDATE ${s}.workflow_runs r
           SET identity_binding = s2.identity_binding
          FROM ${s}.sessions s2
         WHERE s2.session_id = r.workflow_session_id;
    END IF;
END $$;

DO $$ BEGIN
    ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_binding_shape CHECK (
        identity_binding IS NULL
        OR identity_binding ~ '^(ambient|owner-token-broker|custom:[0-9a-f]{64})$'
        OR identity_binding IN ('legacy:ambient', 'legacy:owner-token-broker')
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_binding_bi()
RETURNS TRIGGER AS $$
DECLARE
    v_req    TEXT := COALESCE(current_setting('pilotswarm.identity_binding', true), '');
    v_for_me BOOLEAN;
    v_key    TEXT;
BEGIN
    v_for_me := v_req <> '' AND split_part(v_req, chr(31), 1) = NEW.session_id;
    v_key := NULLIF(split_part(v_req, chr(31), 2), '');
    IF NEW.parent_session_id IS NOT NULL THEN
        SELECT p.identity_binding INTO NEW.identity_binding FROM ${s}.sessions p WHERE p.session_id = NEW.parent_session_id;
        IF v_for_me AND v_key IS DISTINCT FROM NEW.identity_binding THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: session % inherits its provider binding from its parent', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    IF v_for_me AND v_key ~ '^(ambient|owner-token-broker|custom:[0-9a-f]{64})$' THEN
        NEW.identity_binding := v_key;
    ELSE
        NEW.identity_binding := NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_binding_bi ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_binding_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_binding_bi();

CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_binding_bu()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.identity_binding IS DISTINCT FROM OLD.identity_binding THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the provider binding of session % cannot change', OLD.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_binding_bu ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_binding_bu
    BEFORE UPDATE OF identity_binding ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_binding_bu();

CREATE OR REPLACE FUNCTION ${s}.cms_workflow_runs_identity_binding_biu()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.identity_binding IS DISTINCT FROM OLD.identity_binding THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the provider binding of a Workflow run cannot change' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    SELECT s2.identity_binding INTO NEW.identity_binding FROM ${s}.sessions s2 WHERE s2.session_id = NEW.workflow_session_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_workflow_runs_identity_binding_biu ON ${s}.workflow_runs;
CREATE TRIGGER cms_workflow_runs_identity_binding_biu
    BEFORE INSERT OR UPDATE ON ${s}.workflow_runs
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_workflow_runs_identity_binding_biu();
`;
}
