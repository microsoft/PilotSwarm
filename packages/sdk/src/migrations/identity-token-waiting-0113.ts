/**
 * Migration 0113 — "waiting on your approval".
 *
 * When a sign-in request expires unanswered, the call fails closed and the
 * asking session is flagged here until the owner wakes it (any message or
 * "Retry and ask me"), revokes, cancels or deletes the tree, or a later turn
 * completes without needing a token. One row per session.
 *
 * Holds ids, the resource key, revoke generations and a time only: no title,
 * prompt, call context or token material. A revoke marker hides the row at
 * once (older generation); the sweep, a tree cancel and a tree delete remove it.
 * Every statement is idempotent.
 */
export function identityTokenWaitingMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.identity_token_waiting (
    session_id       TEXT PRIMARY KEY,
    root_session_id  TEXT NOT NULL,
    resource         TEXT NOT NULL,
    owner_provider   TEXT NOT NULL,
    owner_subject    TEXT NOT NULL,
    generation       BIGINT NOT NULL DEFAULT 0,
    owner_generation BIGINT NOT NULL DEFAULT 0,
    waiting_since    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_identity_token_waiting_owner ON ${s}.identity_token_waiting (owner_provider, owner_subject);
CREATE INDEX IF NOT EXISTS idx_identity_token_waiting_root ON ${s}.identity_token_waiting (root_session_id);

-- Rows exist only for a live identity tree root, under its bound owner; a request or flag names a session in the tree.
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
    IF TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_waiting') THEN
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

DROP TRIGGER IF EXISTS cms_identity_token_waiting_guard ON ${s}.identity_token_waiting;
CREATE TRIGGER cms_identity_token_waiting_guard
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_waiting
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_rows_guard();

CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_on_delete()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        VALUES (NEW.session_id, 1, now())
        ON CONFLICT (root_session_id) DO UPDATE
            SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now();
    DELETE FROM ${s}.identity_token_cache WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_requests WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_waiting WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;
}
