/**
 * Migration 0108 — the user token broker store.
 *
 * Three tables, all keyed to an identity tree root and its bound owner:
 * - identity_token_requests: one row per approval or renewal request the
 *   worker posts. Holds no token.
 * - identity_token_handoffs: the portal's answer, at most one per
 *   (tree, resource, owner). Approved rows hold an encrypted envelope; rows
 *   live at most two minutes and are deleted when the broker takes them.
 * - identity_token_cache: the encrypted access token, bound to
 *   (tree, resource, owner) both by key and by the AES-GCM associated data.
 *
 * Triggers are the backstop: rows exist only for live identity trees, and the
 * owner must be the tree's bound identity. Soft-deleting a tree root removes
 * its rows; a hard delete cascades.
 *
 * Every statement is idempotent.
 */
export function identityTokenBrokerMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.identity_token_requests (
    request_id      TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    root_session_id TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource        TEXT NOT NULL,
    owner_provider  TEXT NOT NULL,
    owner_subject   TEXT NOT NULL,
    action          TEXT NOT NULL DEFAULT '',
    agent           TEXT NOT NULL DEFAULT '',
    kind            TEXT NOT NULL CHECK (kind IN ('approval', 'renewal')),
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_root ON ${s}.identity_token_requests (root_session_id);
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_expires ON ${s}.identity_token_requests (expires_at);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_handoffs (
    root_session_id  TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    request_id       TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('approved', 'denied')),
    envelope         JSONB,
    token_expires_at TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (root_session_id, resource, owner_provider, owner_subject),
    CHECK ((status = 'approved' AND envelope IS NOT NULL AND token_expires_at IS NOT NULL)
        OR (status = 'denied' AND envelope IS NULL)),
    CHECK (expires_at <= created_at + interval '120 seconds')
);
CREATE INDEX IF NOT EXISTS idx_identity_token_handoffs_expires ON ${s}.identity_token_handoffs (expires_at);

CREATE TABLE IF NOT EXISTS ${s}.identity_token_cache (
    root_session_id TEXT NOT NULL REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    resource        TEXT NOT NULL,
    owner_provider  TEXT NOT NULL,
    owner_subject   TEXT NOT NULL,
    envelope        JSONB NOT NULL,
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (root_session_id, resource, owner_provider, owner_subject)
);
CREATE INDEX IF NOT EXISTS idx_identity_token_cache_expires ON ${s}.identity_token_cache (expires_at);

-- Rows exist only for a live identity tree root, under its bound owner.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_mode TEXT; v_provider TEXT; v_subject TEXT; v_root TEXT; v_deleted TIMESTAMPTZ;
    v_child_root TEXT; v_child_deleted TIMESTAMPTZ;
BEGIN
    SELECT x.identity_mode, x.identity_provider, x.identity_subject, x.root_session_id, x.deleted_at
      INTO v_mode, v_provider, v_subject, v_root, v_deleted
      FROM ${s}.sessions x WHERE x.session_id = NEW.root_session_id;
    IF NOT FOUND OR v_mode IS DISTINCT FROM 'user' OR v_root IS DISTINCT FROM NEW.root_session_id OR v_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'IDENTITY_TOKEN_NOT_IDENTITY_TREE: session % is not a live identity session tree', NEW.root_session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF NEW.owner_provider IS DISTINCT FROM v_provider OR NEW.owner_subject IS DISTINCT FROM v_subject THEN
        RAISE EXCEPTION 'IDENTITY_TOKEN_OWNER_MISMATCH: the owner does not match identity session tree %', NEW.root_session_id
            USING ERRCODE = 'P0001';
    END IF;
    IF TG_TABLE_NAME = 'identity_token_requests' THEN
        SELECT COALESCE(c.root_session_id, c.session_id), c.deleted_at INTO v_child_root, v_child_deleted
          FROM ${s}.sessions c WHERE c.session_id = NEW.session_id;
        IF NOT FOUND OR v_child_root IS DISTINCT FROM NEW.root_session_id OR v_child_deleted IS NOT NULL THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_NOT_IDENTITY_TREE: session % is not in identity session tree %', NEW.session_id, NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_requests_guard ON ${s}.identity_token_requests;
CREATE TRIGGER cms_identity_token_requests_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_requests
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_token_handoffs_guard ON ${s}.identity_token_handoffs;
CREATE TRIGGER cms_identity_token_handoffs_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_handoffs
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();
DROP TRIGGER IF EXISTS cms_identity_token_cache_guard ON ${s}.identity_token_cache;
CREATE TRIGGER cms_identity_token_cache_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_cache
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();

-- Deleting (soft) a session removes every token row of its tree.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_on_delete()
RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM ${s}.identity_token_cache WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_requests WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_rows_on_delete ON ${s}.sessions;
CREATE TRIGGER cms_identity_token_rows_on_delete
    AFTER UPDATE OF deleted_at ON ${s}.sessions
    FOR EACH ROW
    WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND NEW.identity_mode = 'user')
    EXECUTE FUNCTION ${s}.cms_identity_token_rows_on_delete();
`;
}
