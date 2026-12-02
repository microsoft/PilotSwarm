/**
 * Migration 0106 — Identity sessions (S1).
 *
 * An identity session (`sessions.identity_mode = 'user'`) is created under its
 * owner's identity context, which never changes afterwards. Such a session (and
 * every descendant, which inherits the identity) cannot be shared — no
 * visibility other than 'private', no targeted shares, no public canvas
 * links — and its owner cannot be swapped or removed.
 *
 * The SDK enforces these rules; the triggers below are the backstop for raw SQL:
 * 1. `sessions` BEFORE INSERT: a child of a user-mode parent inherits the
 *    parent's identity and tree root (forced); a user-mode child of a managed
 *    parent is refused. A root becomes user-mode when the transaction-local
 *    request `pilotswarm.identity_request` (`user<US>provider<US>subject<US>sessionId`,
 *    US = chr(31)) names it — `cms_create_session`'s signature stays untouched.
 *    User-mode rows are always 'private'.
 * 2. `sessions` BEFORE UPDATE: a user-mode row's identity, lineage
 *    (parent/root) and private visibility are immutable; a managed row cannot
 *    become user-mode (except a root inside its own create request) nor be
 *    moved into an identity tree.
 * 3. `session_shares` BEFORE INSERT OR UPDATE: refused for identity sessions.
 * 4. `session_owners` BEFORE INSERT OR UPDATE: the owner of an identity session
 *    must be its identity; BEFORE DELETE: refused while the session row exists
 *    (the ON DELETE CASCADE from `sessions` still works).
 * 5. `canvas_share_links` BEFORE INSERT OR UPDATE: refused for identity sessions.
 *
 * Every statement is idempotent (IF NOT EXISTS, CREATE OR REPLACE, DROP TRIGGER IF EXISTS).
 */
export function identitySessionsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const sessionsLit = `${s}.sessions`.replace(/'/g, "''");
    return `
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_mode TEXT NOT NULL DEFAULT 'managed';
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_provider TEXT;
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS identity_subject TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '${sessionsLit}'::regclass AND conname = 'sessions_identity_mode_check'
    ) THEN
        ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_mode_check
            CHECK (identity_mode IN ('managed', 'user'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '${sessionsLit}'::regclass AND conname = 'sessions_identity_shape_check'
    ) THEN
        ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_identity_shape_check CHECK (
            (identity_mode = 'managed' AND identity_provider IS NULL AND identity_subject IS NULL)
            OR (identity_mode = 'user' AND identity_provider IS NOT NULL AND identity_subject IS NOT NULL)
        );
    END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_sessions_identity_owner
    ON ${s}.sessions (identity_provider, identity_subject)
    WHERE identity_mode = 'user';

-- 1. Inheritance / creation request.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bi()
RETURNS TRIGGER AS $$
DECLARE
    v_req        TEXT := COALESCE(current_setting('pilotswarm.identity_request', true), '');
    v_p_mode     TEXT;
    v_p_provider TEXT;
    v_p_subject  TEXT;
    v_p_root     TEXT;
BEGIN
    IF NEW.parent_session_id IS NOT NULL THEN
        SELECT p.identity_mode, p.identity_provider, p.identity_subject, COALESCE(p.root_session_id, p.session_id)
          INTO v_p_mode, v_p_provider, v_p_subject, v_p_root
          FROM ${s}.sessions p
         WHERE p.session_id = NEW.parent_session_id;
        IF v_p_mode = 'user' THEN
            NEW.identity_mode := 'user';
            NEW.identity_provider := v_p_provider;
            NEW.identity_subject := v_p_subject;
            NEW.root_session_id := v_p_root;
            NEW.visibility := 'private';
        ELSIF NEW.identity_mode IS DISTINCT FROM 'managed'
           OR NEW.identity_provider IS NOT NULL OR NEW.identity_subject IS NOT NULL THEN
            RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: session % cannot be an identity session under a managed parent', NEW.session_id
                USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;

    IF v_req <> '' AND split_part(v_req, chr(31), 1) = 'user'
       AND split_part(v_req, chr(31), 4) = NEW.session_id THEN
        NEW.identity_mode := 'user';
        NEW.identity_provider := NULLIF(split_part(v_req, chr(31), 2), '');
        NEW.identity_subject := NULLIF(split_part(v_req, chr(31), 3), '');
    END IF;
    IF NEW.identity_mode = 'user' THEN
        NEW.root_session_id := NEW.session_id;
        NEW.visibility := 'private';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_sessions_bi ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_bi
    BEFORE INSERT ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_bi();

-- 2. Immutability.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_sessions_bu()
RETURNS TRIGGER AS $$
DECLARE
    v_req TEXT := COALESCE(current_setting('pilotswarm.identity_request', true), '');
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
        IF NEW.identity_mode = 'user' AND OLD.parent_session_id IS NULL AND NEW.parent_session_id IS NULL
           AND v_req <> ''
           AND v_req = concat_ws(chr(31), 'user', NEW.identity_provider, NEW.identity_subject, NEW.session_id) THEN
            NEW.root_session_id := NEW.session_id;
            NEW.visibility := 'private';
            RETURN NEW;
        END IF;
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

DROP TRIGGER IF EXISTS cms_identity_sessions_bu ON ${s}.sessions;
CREATE TRIGGER cms_identity_sessions_bu
    BEFORE UPDATE ON ${s}.sessions
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_sessions_bu();

-- Helper: is this session (or its tree root) an identity session?
CREATE OR REPLACE FUNCTION ${s}.cms_is_identity_session(p_session_id TEXT)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM ${s}.sessions x
        LEFT JOIN ${s}.sessions r ON r.session_id = x.root_session_id
        WHERE x.session_id = p_session_id
          AND (x.identity_mode = 'user' OR r.identity_mode = 'user')
    );
$$ LANGUAGE sql STABLE;

-- 3. No targeted shares.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_shares_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: identity sessions cannot be shared'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_session_shares_guard ON ${s}.session_shares;
CREATE TRIGGER cms_identity_session_shares_guard
    BEFORE INSERT OR UPDATE ON ${s}.session_shares
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_session_shares_guard();

-- 4. The owner is the identity; it cannot be swapped or removed.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_session_owners_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_mode     TEXT;
    v_provider TEXT;
    v_subject  TEXT;
BEGIN
    IF TG_OP IN ('DELETE', 'UPDATE') THEN
        -- After a sessions row is deleted (ON DELETE CASCADE) it no longer exists here.
        SELECT x.identity_mode INTO v_mode FROM ${s}.sessions x WHERE x.session_id = OLD.session_id;
        IF v_mode = 'user' THEN
            IF TG_OP = 'DELETE' THEN
                RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % cannot be removed', OLD.session_id
                    USING ERRCODE = 'P0001';
            ELSIF NEW.session_id IS DISTINCT FROM OLD.session_id THEN
                RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % cannot be moved', OLD.session_id
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
    END IF;

    SELECT x.identity_mode, x.identity_provider, x.identity_subject
      INTO v_mode, v_provider, v_subject
      FROM ${s}.sessions x WHERE x.session_id = NEW.session_id;
    IF v_mode = 'user' AND NOT EXISTS (
        SELECT 1 FROM ${s}.users u
         WHERE u.user_id = NEW.user_id AND u.provider = v_provider AND u.subject = v_subject
    ) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_IMMUTABLE: the owner of identity session % must be its identity', NEW.session_id
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_session_owners_guard ON ${s}.session_owners;
CREATE TRIGGER cms_identity_session_owners_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ${s}.session_owners
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_session_owners_guard();

-- 5. No public canvas links.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_canvas_links_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF ${s}.cms_is_identity_session(NEW.session_id) THEN
        RAISE EXCEPTION 'IDENTITY_SESSION_DENIED: identity sessions cannot have public canvas links'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_canvas_links_guard ON ${s}.canvas_share_links;
CREATE TRIGGER cms_identity_canvas_links_guard
    BEFORE INSERT OR UPDATE ON ${s}.canvas_share_links
    FOR EACH ROW
    EXECUTE FUNCTION ${s}.cms_identity_canvas_links_guard();

DELETE FROM ${s}.canvas_share_links
 WHERE session_id IN (SELECT session_id FROM ${s}.sessions WHERE identity_mode = 'user');
`;
}
