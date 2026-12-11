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
 * 2. `cms_canvas_kv_write` keeps its signature. A thread rewrite that does not grow its live row passes the byte
 *    budget, even when the class is already over it. A put to a counted class (app or thread) takes a transaction
 *    advisory lock per session, slot and class before it locks the row and counts, so two concurrent first writes
 *    cannot both pass the count. The count needs a fresh snapshot after the lock, so a thread put outside
 *    READ COMMITTED raises CANVAS_KV_ISOLATION. A create-only write (`p_if_match = 0`) on a cm/ key also refuses a
 *    tombstone: a comment id is never created twice. A lost claim reports the current rev. A cm/ write's NOTIFY
 *    carries the key and rev, never the value, on its own channel `pilotswarm_canvas_comments`.
 * 3. A new six-argument `cms_canvas_kv_list` adds `p_exclude_prefix`, applied before the limit, so a page and its
 *    cursor never name an excluded key.
 * 4. A new `cms_canvas_kv_stats_by_class` returns the total and per-class totals. `cms_canvas_kv_stats` (0064) stays.
 *
 * Isolation from older servers (a rolling upgrade, or an older server on the same store). They know nothing of
 * comments, so the store keeps the rows from them:
 *
 * 5. The 0064 five-argument `cms_canvas_kv_list` and three-argument `cms_canvas_kv_get` never return a cm/ row. New
 *    code reads through the six-argument list and the new four-argument get (`p_include_reserved`), and decides
 *    who may see comment rows itself.
 * 6. `cms_canvas_kv_write` refuses a put to a cm/ key whose envelope lacks `src: "cm"` (status `forbidden`). Only the
 *    comment operations write that marker; a generic write's envelope is built by the server, so a page cannot set it.
 * 7. A cm/ NOTIFY goes on `pilotswarm_canvas_comments`, never on `pilotswarm_canvas_live`. An older socket server
 *    LISTENs on `pilotswarm_canvas_live` only, so it never learns a comment key. New servers LISTEN on both.
 *
 * No function is dropped and no result shape changes, so old workers keep every function they call.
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
-- N = the live rev must be N. A put to a cm/ key needs the comment marker
-- (src "cm") in its envelope. Statuses:
--   written | deleted | not_found | conflict | too_large | quota_keys | quota_bytes | forbidden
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
    v_old_size INT;
    v_keys BIGINT;
    v_bytes BIGINT;
    v_new_rev BIGINT;
BEGIN
    v_class := ${keyClass("p_key")};
    -- Only comment operations write cm/ rows, and they mark the envelope. An older server's generic write
    -- (an envelope of v, by and at) is refused before it reads or locks anything.
    IF p_value IS NOT NULL AND v_class <> 'app' AND (p_value->>'src') IS DISTINCT FROM 'cm' THEN
        RETURN QUERY SELECT 'forbidden'::TEXT, 0::BIGINT, NULL::INT;
        RETURN;
    END IF;
    IF v_class = 'thread' THEN
        v_max_keys := 500; v_max_bytes := 2097152; v_max_value := 32768;
    ELSIF v_class = 'control' THEN
        v_max_keys := NULL; v_max_bytes := NULL; v_max_value := 16384;
    ELSE
        v_max_keys := p_max_keys; v_max_bytes := p_max_bytes; v_max_value := p_max_value_bytes;
    END IF;

    -- A put to a counted class serializes per session, slot and class before
    -- the row lock and the count. Lock order: this lock, then the row. The
    -- count after the lock must see the rows the previous holder committed,
    -- which only READ COMMITTED gives; the comment budget refuses anything else.
    IF p_value IS NOT NULL AND v_class <> 'control' THEN
        IF v_class = 'thread' AND current_setting('transaction_isolation') <> 'read committed' THEN
            RAISE EXCEPTION 'CANVAS_KV_ISOLATION: a comment thread write needs READ COMMITTED, got %',
                current_setting('transaction_isolation');
        END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(
            ${schemaLiteral} || ':canvas_kv:' || p_session_id || ':' || p_slot::text || ':' || v_class, 0));
    END IF;

    SELECT k.rev, k.deleted_at, octet_length(k.value::text) INTO v_rev, v_deleted, v_old_size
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
        -- A cm/ change pings its own channel, so an older server (it LISTENs on pilotswarm_canvas_live only)
        -- never learns a comment key.
        PERFORM pg_notify(CASE WHEN v_class = 'app' THEN 'pilotswarm_canvas_live' ELSE 'pilotswarm_canvas_comments' END, json_build_object(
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
    -- A NULL limit is not checked, as in 0064.
    IF v_class <> 'control' THEN
        SELECT count(*), COALESCE(sum(octet_length(k.value::text)), 0) INTO v_keys, v_bytes
          FROM ${s}.canvas_kv k
         WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.deleted_at IS NULL
           AND k.key <> p_key AND ${keyClass("k.key")} = v_class;
        IF NOT v_live AND v_max_keys IS NOT NULL AND v_keys + 1 > v_max_keys THEN
            RETURN QUERY SELECT 'quota_keys'::TEXT, COALESCE(v_rev, 0)::BIGINT, v_size;
            RETURN;
        END IF;
        -- A comment thread rewrite that does not grow its live row always fits, even when the class is
        -- already over budget (rows written before this migration): marking a comment sent never fails on
        -- the budget. App rows keep the 0064 rule.
        IF v_max_bytes IS NOT NULL AND v_bytes + v_size > v_max_bytes
           AND NOT (v_class = 'thread' AND v_live AND v_size <= COALESCE(v_old_size, 0)) THEN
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
            -- A concurrent first insert won: report its rev, not the earlier miss.
            SELECT k.rev INTO v_rev FROM ${s}.canvas_kv k
             WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.key = p_key;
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
            -- A concurrent first insert won: report its rev, not the earlier miss.
            SELECT k.rev INTO v_rev FROM ${s}.canvas_kv k
             WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.key = p_key;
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
    -- never rides the ping, and a cm/ ping goes on pilotswarm_canvas_comments.
    PERFORM pg_notify(CASE WHEN v_class = 'app' THEN 'pilotswarm_canvas_live' ELSE 'pilotswarm_canvas_comments' END, (
        SELECT CASE WHEN v_class = 'app' AND octet_length(m.with_value) <= 7000 THEN m.with_value ELSE m.pointer END
          FROM (SELECT
                json_build_object('schema', p_schema, 'sessionId', p_session_id, 'slot', p_slot,
                    'kind', 'kv', 'key', p_key, 'rev', v_new_rev, 'op', 'put', 'value', p_value)::text AS with_value,
                json_build_object('schema', p_schema, 'sessionId', p_session_id, 'slot', p_slot,
                    'kind', 'kv', 'key', p_key, 'rev', v_new_rev, 'op', 'put')::text AS pointer) m));
    RETURN QUERY SELECT 'written'::TEXT, v_new_rev, v_size;
END;
$$ LANGUAGE plpgsql;

-- The 0064 five-argument list and three-argument get, as older servers call
-- them: the same signatures and result shapes, but they never return a cm/
-- row. (CREATE OR REPLACE keeps grants; an open prepared statement re-plans.)
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_list(
    p_session_id TEXT, p_slot INT, p_prefix TEXT, p_limit INT, p_after_key TEXT
) RETURNS TABLE(key TEXT, value JSONB, rev BIGINT, updated_at TIMESTAMPTZ) AS $$
    SELECT k.key, k.value, k.rev, k.updated_at
      FROM ${s}.canvas_kv k
     WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.deleted_at IS NULL
       AND left(k.key, 3) <> 'cm/'
       AND (p_prefix IS NULL OR p_prefix = '' OR left(k.key, length(p_prefix)) = p_prefix)
       AND (p_after_key IS NULL OR k.key > p_after_key)
     ORDER BY k.key
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 200));
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_get(
    p_session_id TEXT, p_slot INT, p_key TEXT
) RETURNS TABLE(key TEXT, value JSONB, rev BIGINT, updated_at TIMESTAMPTZ) AS $$
    SELECT k.key, k.value, k.rev, k.updated_at
      FROM ${s}.canvas_kv k
     WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.key = p_key AND k.deleted_at IS NULL
       AND left(k.key, 3) <> 'cm/';
$$ LANGUAGE sql STABLE;

-- The get new code calls. p_include_reserved true also returns a cm/ row.
-- No default, so a three-argument call still resolves to the hiding get alone.
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_get(
    p_session_id TEXT, p_slot INT, p_key TEXT, p_include_reserved BOOLEAN
) RETURNS TABLE(key TEXT, value JSONB, rev BIGINT, updated_at TIMESTAMPTZ) AS $$
    SELECT k.key, k.value, k.rev, k.updated_at
      FROM ${s}.canvas_kv k
     WHERE k.session_id = p_session_id AND k.slot = p_slot AND k.key = p_key AND k.deleted_at IS NULL
       AND (p_include_reserved IS TRUE OR left(k.key, 3) <> 'cm/');
$$ LANGUAGE sql STABLE;

-- Prefix listing, key-ordered, cursor = the last key of the previous page.
-- p_exclude_prefix drops keys under it before the limit. An overload of the
-- five-argument function; no default, so a five-argument call still resolves
-- to the hiding list alone. New code always calls this one.
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_list(
    p_session_id TEXT, p_slot INT, p_prefix TEXT, p_limit INT, p_after_key TEXT,
    p_exclude_prefix TEXT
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

-- The 0064 cms_canvas_kv_stats keeps its result shape for old workers.
CREATE OR REPLACE FUNCTION ${s}.cms_canvas_kv_stats_by_class(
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
