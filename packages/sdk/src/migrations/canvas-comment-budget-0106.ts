/**
 * Migration 0106: canvas comment budget.
 *
 * Canvas comments live in the canvas KV store (0064) under `cm/`. Each key has a class:
 *
 *   thread   cm/t/...                 500 keys, 2 MB, 32 KB per value
 *   control  every other cm/ key      not counted, 16 KB per value
 *   app      every other key          the limits the caller passes (as before)
 *
 * The comment limits are fixed here, so a caller cannot write past them. Each class has its own budget, so app rows
 * and comment rows do not block each other.
 *
 * 1. `cms_canvas_kv_key_class(key)` names the class.
 * 2. `cms_canvas_kv_write` keeps its signature. A put to a counted class takes a transaction advisory lock per
 *    session, slot and class before it locks the row and counts, so two concurrent first writes cannot both pass the
 *    count. A create-only write (`p_if_match = 0`) on a cm/ key also refuses a tombstone: a comment id is never
 *    created twice. A cm/ write's NOTIFY carries the key and rev, never the value.
 * 3. `cms_canvas_kv_list` gains `p_exclude_prefix TEXT DEFAULT NULL`, applied before the limit, so a page and its
 *    cursor never name an excluded key. Five-argument callers still resolve.
 * 4. `cms_canvas_kv_stats` keeps `keys` and `bytes` (every live row) and adds per-class totals.
 */
export function canvasCommentBudgetMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const schemaLiteral = `'${schema.replace(/'/g, "''")}'`;
    const keyClass = (column: string) => `${s}.cms_canvas_kv_key_class(${column})`;
    return `
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_key_class(p_key TEXT) RETURNS TEXT AS $$
    SELECT CASE WHEN left(p_key, 5) = 'cm/t/' THEN 'thread'
                WHEN left(p_key, 3) = 'cm/' THEN 'control'
                ELSE 'app' END;
$$ LANGUAGE sql IMMUTABLE;

-- The write. p_value NULL = delete. p_if_match NULL = no CAS; 0 = the key
-- must not be live (claim), and for a cm/ key must never have existed;
-- N = the live rev must be N. Statuses:
--   written | deleted | not_found | conflict | too_large | quota_keys | quota_bytes
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_write(
    p_session_id TEXT, p_slot INT, p_key TEXT, p_value JSONB, p_if_match BIGINT,
    p_max_keys INT, p_max_bytes BIGINT, p_max_value_bytes INT, p_schema TEXT
) RETURNS TABLE(status TEXT, rev BIGINT, size_bytes INT) AS $$
DECLARE
    v_class TEXT;
    v_max_keys BIGINT;
    v_max_bytes BIGINT;
    v_max_value BIGINT;
    v_rev BIGINT;
    v_deleted TIMESTAMPTZ;
    v_found BOOLEAN;
    v_live BOOLEAN;
    v_size INT;
    v_keys BIGINT;
    v_bytes BIGINT;
    v_new_rev BIGINT;
BEGIN
    v_class := ${keyClass("p_key")};
    IF v_class = 'thread' THEN
        v_max_keys := 500; v_max_bytes := 2097152; v_max_value := 32768;
    ELSIF v_class = 'control' THEN
        v_max_keys := NULL; v_max_bytes := NULL; v_max_value := 16384;
    ELSE
        v_max_keys := p_max_keys; v_max_bytes := p_max_bytes; v_max_value := p_max_value_bytes;
    END IF;

    -- A put to a counted class serializes per session, slot and class before
    -- the row lock and the count. Lock order: this lock, then the row.
    IF p_value IS NOT NULL AND v_max_keys IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(
            ${schemaLiteral} || ':canvas_kv:' || p_session_id || ':' || p_slot::text || ':' || v_class, 0));
    END IF;

    SELECT k.rev, k.deleted_at INTO v_rev, v_deleted
      FROM ${s}.canvas_kv k
     WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.key = p_key
       FOR UPDATE;
    v_found := FOUND;
    v_live := v_found AND v_deleted IS NULL;

    IF p_if_match IS NOT NULL THEN
        IF (p_if_match = 0 AND (v_live OR (v_found AND v_class <> 'app')))
           OR (p_if_match <> 0 AND (NOT v_live OR v_rev <> p_if_match)) THEN
            RETURN QUERY SELECT 'conflict'::TEXT, COALESCE(v_rev, 0)::BIGINT, NULL::INT;
            RETURN;
        END IF;
    END IF;

    IF p_value IS NULL THEN
        IF NOT v_live THEN
            RETURN QUERY SELECT 'not_found'::TEXT, COALESCE(v_rev, 0)::BIGINT, NULL::INT;
            RETURN;
        END IF;
        UPDATE ${s}.canvas_kv k SET deleted_at = now(), rev = k.rev + 1, updated_at = now()
         WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.key = p_key
         RETURNING k.rev INTO v_new_rev;
        PERFORM pg_notify('pilotswarm_canvas_live', json_build_object(
            'schema', p_schema, 'sessionId', p_session_id, 'slot', p_slot,
            'kind', 'kv', 'key', p_key, 'rev', v_new_rev, 'op', 'delete')::text);
        RETURN QUERY SELECT 'deleted'::TEXT, v_new_rev, 0;
        RETURN;
    END IF;

    v_size := octet_length(p_value::text);
    IF v_size > v_max_value THEN
        RETURN QUERY SELECT 'too_large'::TEXT, COALESCE(v_rev, 0)::BIGINT, v_size;
        RETURN;
    END IF;

    -- Budget check against every OTHER live key of this canvas in this class.
    IF v_max_keys IS NOT NULL THEN
        SELECT count(*), COALESCE(sum(octet_length(k.value::text)), 0) INTO v_keys, v_bytes
          FROM ${s}.canvas_kv k
         WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.deleted_at IS NULL
           AND k.key <> p_key AND ${keyClass("k.key")} = v_class;
        IF NOT v_live AND v_keys + 1 > v_max_keys THEN
            RETURN QUERY SELECT 'quota_keys'::TEXT, COALESCE(v_rev, 0)::BIGINT, v_size;
            RETURN;
        END IF;
        IF v_bytes + v_size > v_max_bytes THEN
            RETURN QUERY SELECT 'quota_bytes'::TEXT, COALESCE(v_rev, 0)::BIGINT, v_size;
            RETURN;
        END IF;
    END IF;

    -- A claim (if_match = 0) must not become an update under a concurrent
    -- first insert: an app claim only resurrects a tombstone, a cm/ claim
    -- only inserts, and a missing RETURNING row is reported as a conflict.
    IF p_if_match = 0 AND v_class <> 'app' THEN
        INSERT INTO ${s}.canvas_kv (session_id, slot, key, value, rev, deleted_at, updated_at)
        VALUES (p_session_id, p_slot, p_key, p_value, 1, NULL, now())
        ON CONFLICT (session_id, slot, key) DO NOTHING
        RETURNING ${s}.canvas_kv.rev INTO v_new_rev;
        IF v_new_rev IS NULL THEN
            RETURN QUERY SELECT 'conflict'::TEXT, COALESCE(v_rev, 0)::BIGINT, v_size;
            RETURN;
        END IF;
    ELSIF p_if_match = 0 THEN
        INSERT INTO ${s}.canvas_kv (session_id, slot, key, value, rev, deleted_at, updated_at)
        VALUES (p_session_id, p_slot, p_key, p_value, 1, NULL, now())
        ON CONFLICT (session_id, slot, key) DO UPDATE SET
            value = EXCLUDED.value, rev = ${s}.canvas_kv.rev + 1, deleted_at = NULL, updated_at = now()
        WHERE ${s}.canvas_kv.deleted_at IS NOT NULL
        RETURNING ${s}.canvas_kv.rev INTO v_new_rev;
        IF v_new_rev IS NULL THEN
            RETURN QUERY SELECT 'conflict'::TEXT, COALESCE(v_rev, 0)::BIGINT, v_size;
            RETURN;
        END IF;
    ELSE
        INSERT INTO ${s}.canvas_kv (session_id, slot, key, value, rev, deleted_at, updated_at)
        VALUES (p_session_id, p_slot, p_key, p_value, 1, NULL, now())
        ON CONFLICT (session_id, slot, key) DO UPDATE SET
            value = EXCLUDED.value, rev = ${s}.canvas_kv.rev + 1, deleted_at = NULL, updated_at = now()
        RETURNING ${s}.canvas_kv.rev INTO v_new_rev;
    END IF;

    -- An app value rides the ping when the envelope is small; a bigger value
    -- ships a pointer and the viewer fetches that one key. pg_notify hard
    -- errors past 8000 bytes and that would roll back the write. A cm/ value
    -- never rides the ping.
    PERFORM pg_notify('pilotswarm_canvas_live', (
        SELECT CASE WHEN v_class = 'app' AND octet_length(m.with_value) <= 7000 THEN m.with_value ELSE m.pointer END
          FROM (SELECT
                json_build_object('schema', p_schema, 'sessionId', p_session_id, 'slot', p_slot,
                    'kind', 'kv', 'key', p_key, 'rev', v_new_rev, 'op', 'put', 'value', p_value)::text AS with_value,
                json_build_object('schema', p_schema, 'sessionId', p_session_id, 'slot', p_slot,
                    'kind', 'kv', 'key', p_key, 'rev', v_new_rev, 'op', 'put')::text AS pointer) m));
    RETURN QUERY SELECT 'written'::TEXT, v_new_rev, v_size;
END;
$$ LANGUAGE plpgsql;

-- Prefix listing, key-ordered, cursor = the last key of the previous page.
-- p_exclude_prefix drops keys under it before the limit.
DROP FUNCTION IF EXISTS ${s}.cms_canvas_kv_list(TEXT, INT, TEXT, INT, TEXT);
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_list(
    p_session_id TEXT, p_slot INT, p_prefix TEXT, p_limit INT, p_after_key TEXT,
    p_exclude_prefix TEXT DEFAULT NULL
) RETURNS TABLE(key TEXT, value JSONB, rev BIGINT, updated_at TIMESTAMPTZ) AS $$
    SELECT k.key, k.value, k.rev, k.updated_at
      FROM ${s}.canvas_kv k
     WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.deleted_at IS NULL
       AND (p_prefix IS NULL OR p_prefix = '' OR left(k.key, length(p_prefix)) = p_prefix)
       AND (p_exclude_prefix IS NULL OR p_exclude_prefix = '' OR left(k.key, length(p_exclude_prefix)) <> p_exclude_prefix)
       AND (p_after_key IS NULL OR k.key > p_after_key)
     ORDER BY k.key
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 200));
$$ LANGUAGE sql STABLE;

DROP FUNCTION IF EXISTS ${s}.cms_canvas_kv_stats(TEXT, INT);
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_stats(
    p_session_id TEXT, p_slot INT
) RETURNS TABLE(keys BIGINT, bytes BIGINT,
                app_keys BIGINT, app_bytes BIGINT,
                thread_keys BIGINT, thread_bytes BIGINT,
                control_keys BIGINT, control_bytes BIGINT) AS $$
    SELECT count(*)::BIGINT,
           COALESCE(sum(c.size), 0)::BIGINT,
           count(*) FILTER (WHERE c.class = 'app')::BIGINT,
           COALESCE(sum(c.size) FILTER (WHERE c.class = 'app'), 0)::BIGINT,
           count(*) FILTER (WHERE c.class = 'thread')::BIGINT,
           COALESCE(sum(c.size) FILTER (WHERE c.class = 'thread'), 0)::BIGINT,
           count(*) FILTER (WHERE c.class = 'control')::BIGINT,
           COALESCE(sum(c.size) FILTER (WHERE c.class = 'control'), 0)::BIGINT
      FROM (SELECT ${keyClass("k.key")} AS class, octet_length(k.value::text) AS size
              FROM ${s}.canvas_kv k
             WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.deleted_at IS NULL) c;
$$ LANGUAGE sql STABLE;
`;
}
