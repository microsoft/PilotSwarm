/**
 * Migration 0115 — token writers from before 0114 are refused.
 *
 * A pre-0114 handoff writer answers the request row first and then inserts the
 * handoff, which under 0114 takes the tree generation lock: the reverse of the
 * order a revoke or eviction uses (generation row, then token rows), so the two
 * can deadlock. Every request, handoff and cache insert must now carry
 * writer_epoch = 1, which only writers built for 0114 and later set. The check
 * runs first in the insert trigger, before any lock, so an older writer fails at
 * once with IDENTITY_TOKEN_WRITER_OUTDATED and its transaction rolls back
 * without waiting. Run-as-me token requests from an older binary (rollback or a
 * mixed-version rollout) fail closed until every writer runs this release.
 *
 * The three tables are locked first, NOWAIT: while any token traffic (a
 * request, handoff, renewal, revoke, eviction or session delete, which take
 * these tables in different orders) holds one of them, the schema change fails
 * at once instead of queueing behind it, so it never closes a lock cycle with
 * that traffic. The migrator rolls the whole migration back and retries it
 * after a pause. 0114 runs this SQL too, so a direct upgrade from before 0114
 * never commits the generation fence without the writer check. Every statement
 * is idempotent.
 */
export function identityTokenWriterEpochMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
LOCK TABLE ${s}.identity_token_cache, ${s}.identity_token_handoffs, ${s}.identity_token_requests IN ACCESS EXCLUSIVE MODE NOWAIT;
ALTER TABLE ${s}.identity_token_cache ADD COLUMN IF NOT EXISTS writer_epoch SMALLINT;
ALTER TABLE ${s}.identity_token_handoffs ADD COLUMN IF NOT EXISTS writer_epoch SMALLINT;
ALTER TABLE ${s}.identity_token_requests ADD COLUMN IF NOT EXISTS writer_epoch SMALLINT;

-- The 0114 guard, with the writer check first.
CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_mode TEXT; v_provider TEXT; v_subject TEXT; v_root TEXT; v_deleted TIMESTAMPTZ;
    v_child_root TEXT; v_child_deleted TIMESTAMPTZ; v_generation BIGINT;
BEGIN
    -- First, before any lock: a token-row insert from a writer older than this migration is refused.
    -- Nested so that NEW.writer_epoch is never read on the waiting table, which has no such column.
    IF TG_OP = 'INSERT' AND TG_TABLE_NAME IN ('identity_token_requests', 'identity_token_handoffs', 'identity_token_cache') THEN
        IF NEW.writer_epoch IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'IDENTITY_TOKEN_WRITER_OUTDATED: the token write for identity session tree % is from an older release', NEW.root_session_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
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
`;
}
