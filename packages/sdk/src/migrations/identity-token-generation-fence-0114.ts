/**
 * Migration 0114 — the tree generation is the lock for token writes.
 *
 * A request, handoff or cache row is inserted only while its writer holds the
 * tree's generation row (SELECT ... FOR UPDATE, taken in the insert trigger),
 * and only when the row's generation is the current one read after that lock.
 * Revoke, eviction and tree delete take the same lock first, so a write and a
 * generation bump are serialized in one order (generation row, then token
 * rows): a write that waited behind a bump is refused with
 * IDENTITY_TOKEN_STALE_GENERATION, and a bump that waited behind a write sees
 * that write committed.
 *
 * The guard body from 0113 is kept as is; the fence is added on INSERT only
 * (an UPDATE already holds the token row, and locking the generation row after
 * it would invert the order). The 0115 writer check is applied in the same
 * transaction, so the fence never commits without it. Every statement is
 * idempotent.
 */
import { identityTokenWriterEpochMigration } from "./identity-token-writer-epoch-0115.js";

export function identityTokenGenerationFenceMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
-- Lock a tree's generation row (seeding generation 0 for an existing session) and answer the generation.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_lock_tree(p_root TEXT)
RETURNS BIGINT AS $$
DECLARE
    v_generation BIGINT;
BEGIN
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        SELECT p_root, 0, now() WHERE EXISTS (SELECT 1 FROM ${s}.sessions WHERE session_id = p_root)
        ON CONFLICT (root_session_id) DO NOTHING;
    SELECT g.generation INTO v_generation FROM ${s}.identity_token_generations g WHERE g.root_session_id = p_root FOR UPDATE;
    RETURN COALESCE(v_generation, 0);
END;
$$ LANGUAGE plpgsql VOLATILE;

-- Rows exist only for a live identity tree root, under its bound owner; a request or flag names a session in the tree.
-- A request, handoff or cache insert holds the tree generation and must carry the current one.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_mode TEXT; v_provider TEXT; v_subject TEXT; v_root TEXT; v_deleted TIMESTAMPTZ;
    v_child_root TEXT; v_child_deleted TIMESTAMPTZ; v_generation BIGINT;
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
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_handoffs', 'identity_token_cache') THEN
        v_generation := ${s}.cms_identity_token_lock_tree(NEW.root_session_id);
        IF NEW.generation IS DISTINCT FROM v_generation THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_STALE_GENERATION: the write for identity session tree % is from an older generation', NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${identityTokenWriterEpochMigration(schema)}`;
}
