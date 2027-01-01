-- 0015_embedder_retryable_failures — keep facts eligible when the embedding
-- endpoint, not the fact, is the problem (#408).
--
-- Before: a failed batch demoted every row to the single-row retry lane, and
-- one failed retry made the row terminal. 401/403/429/5xx/network failures
-- therefore lost rows permanently (and 0010's body patterns classified some
-- 429 bodies as 1001 input_too_large).
--
-- Delta:
--   facts columns   + embed_attempts INT NOT NULL DEFAULT 0
--                   + embed_retry_after TIMESTAMPTZ
--   index           idx_facts_embed_retry is now
--                   (embed_retry_after NULLS FIRST, id) WHERE last_embed_error = -1
--   table           + embedder_state (singleton: endpoint pause, AIMD batch
--                   limit, poison-head tracking, per-lane in-flight markers,
--                   last error, workflow fingerprint, version and model)
--   facts_touch     also resets embed_attempts / embed_retry_after on a
--                   content change (otherwise identical to 0012)
--   embed_error_code   status first; length patterns only for 400/413/422;
--                   NULL/0/408/499 -> 1599, 401/407 -> 1401,
--                   404/405/410 -> 1404, 400/422 -> 1400, other 4xx -> 9999
--   embed_error_label  + 1404 embedding_model_unavailable,
--                      + 1599 provider_transport_error
--   new procs       embed_error_retryable, embed_error_class,
--                   embed_retry_after_seconds, embed_backoff_seconds,
--                   embed_store_vectors, embed_record_success,
--                   embed_record_failure, embed_http_prepare, embed_http_apply,
--                   embedder_workflow_version, embedder_workflow_stale,
--                   embedder_state_read, embedder_state_reset,
--                   embedder_state_fingerprint, facts_requeue_embed_failures
--   embedder_workflow  same signature; each lane is now
--                   sleep -> prepare -> http -> apply, and the loop uses
--                   continue_on_failure when df.loop(text,text,boolean) exists.
--
-- Failure classes (embed_error_class):
--   endpoint  1401 1403 1404 1429 1599  pause both lanes (exponential backoff
--             5 s .. 15 min; the first failure uses Retry-After when given,
--             later ones never wait less than the backoff); rows are not
--             touched. A success never cancels an unexpired pause.
--   ambiguous 1500 1901 9999            batch lane: short pause and halve the
--             batch; a single head row that fails 3 times moves to the retry
--             lane. Retry lane: per-row exponential backoff 30 s .. 1 h, no
--             attempt cap.
--   row       1001 1400                 terminal for that row once it is
--             isolated (batch of one).
--
-- last_embed_error convention is unchanged: NULL eligible, -1 retry lane,
-- > 0 terminal. facts_requeue_embed_failures puts terminal rows (and, when
-- asked, retry-lane rows) back to NULL without touching etag or crawl state.
--
-- Tokens: {{SCHEMA}}.

ALTER TABLE "{{SCHEMA}}".facts ADD COLUMN IF NOT EXISTS embed_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE "{{SCHEMA}}".facts ADD COLUMN IF NOT EXISTS embed_retry_after TIMESTAMPTZ;

DROP INDEX IF EXISTS "{{SCHEMA}}".idx_facts_embed_retry;
CREATE INDEX IF NOT EXISTS idx_facts_embed_retry
    ON "{{SCHEMA}}".facts (embed_retry_after NULLS FIRST, id) WHERE last_embed_error = -1;

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".embedder_state (
    id                    INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    paused_until          TIMESTAMPTZ,
    consecutive_failures  INT NOT NULL DEFAULT 0,
    batch_limit           INT,
    head_id               BIGINT,
    head_failures         INT NOT NULL DEFAULT 0,
    batch_inflight_since  TIMESTAMPTZ,
    retry_inflight_since  TIMESTAMPTZ,
    last_error_code       INT,
    last_error_at         TIMESTAMPTZ,
    last_error_detail     TEXT,
    last_success_at       TIMESTAMPTZ,
    workflow_fingerprint  TEXT,
    workflow_version      TEXT,
    workflow_model        TEXT,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO "{{SCHEMA}}".embedder_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".facts_touch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.etag := COALESCE(NEW.etag, 0) + 1;
        NEW.last_crawled_at := NULL;
    ELSIF NEW.key IS DISTINCT FROM OLD.key
       OR NEW.value IS DISTINCT FROM OLD.value
       OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
        NEW.etag := COALESCE(OLD.etag, 0) + 1;
        NEW.last_crawled_at := NULL;
    END IF;

    -- Embedding is content-derived only. Delete/revive should not force a re-embed.
    IF TG_OP = 'INSERT' OR NEW.key IS DISTINCT FROM OLD.key OR NEW.value IS DISTINCT FROM OLD.value THEN
        NEW.updated_at := now();
        NEW.embedding := NULL;
        NEW.embedding_model := NULL;
        NEW.last_embed_error := NULL;
        NEW.embed_attempts := 0;
        NEW.embed_retry_after := NULL;
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_error_label(p_code INT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE p_code
        WHEN 1001 THEN 'input_too_large'
        WHEN 1400 THEN 'provider_bad_request'
        WHEN 1401 THEN 'provider_authentication_failed'
        WHEN 1403 THEN 'provider_authorization_failed'
        WHEN 1404 THEN 'embedding_model_unavailable'
        WHEN 1429 THEN 'provider_rate_limited'
        WHEN 1500 THEN 'provider_server_error'
        WHEN 1599 THEN 'provider_transport_error'
        WHEN 1901 THEN 'provider_malformed_response'
        WHEN 9999 THEN 'unknown_embedding_error'
        ELSE 'unknown_embedding_error'
    END;
$$;

-- Status decides the class. Body patterns only refine a 400/422 into
-- input_too_large, so a 429 "exceeded token rate limit" body stays 1429.
-- Only 400 and 422 reject the input itself (1400); any other 4xx is about the
-- endpoint or a proxy, so it stays retryable.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_error_code(p_status INT, p_body TEXT) RETURNS INT
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p_status IS NULL OR p_status = 0 OR p_status IN (408, 499) THEN 1599
        WHEN p_status IN (401, 407) THEN 1401
        WHEN p_status = 403 THEN 1403
        WHEN p_status IN (404, 405, 410) THEN 1404
        WHEN p_status = 429 THEN 1429
        WHEN p_status BETWEEN 500 AND 599 THEN 1500
        WHEN p_status = 413 THEN 1001
        WHEN p_status IN (400, 422) AND (
               coalesce(p_body, '') ILIKE '%maximum input length%'
            OR coalesce(p_body, '') ILIKE '%maximum context length%'
            OR coalesce(p_body, '') ILIKE '%too many tokens%'
            OR coalesce(p_body, '') ILIKE '%too%many%token%'
            OR coalesce(p_body, '') ILIKE '%input%too%long%'
            OR coalesce(p_body, '') ILIKE '%token%limit%'
            OR coalesce(p_body, '') ILIKE '%exceed%token%'
            OR coalesce(p_body, '') ILIKE '%requested%token%')
            THEN 1001
        WHEN p_status IN (400, 422) THEN 1400
        ELSE 9999
    END;
$$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_error_retryable(p_code INT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
    SELECT p_code IN (1401, 1403, 1404, 1429, 1500, 1599, 1901, 9999);
$$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_error_class(p_code INT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p_code IN (1401, 1403, 1404, 1429, 1599) THEN 'endpoint'
        WHEN p_code IN (1001, 1400) THEN 'row'
        ELSE 'ambiguous'
    END;
$$;

-- Seconds to wait before the next call, from Retry-After / Retry-After-Ms
-- (any header case; seconds or an HTTP date) or a "retry after N seconds"
-- message. Clamped to [1, 900]. NULL when no hint is present.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_retry_after_seconds(p_headers JSONB, p_message TEXT DEFAULT NULL)
RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
    v_ms   TEXT;
    v_raw  TEXT;
    v_secs NUMERIC;
    v_m    TEXT[];
BEGIN
    IF p_headers IS NOT NULL AND jsonb_typeof(p_headers) = 'object' THEN
        SELECT h.value INTO v_ms FROM jsonb_each_text(p_headers) h WHERE lower(h.key) = 'retry-after-ms' LIMIT 1;
        SELECT h.value INTO v_raw FROM jsonb_each_text(p_headers) h WHERE lower(h.key) = 'retry-after' LIMIT 1;
    END IF;

    -- ASCII digits with a bounded length only, so the casts below cannot raise
    -- (\d can match non-ASCII digits).
    IF v_ms ~ '^\s*[0-9]{1,12}(\.[0-9]{1,9})?\s*$' THEN
        v_secs := ceil((regexp_match(v_ms, '[0-9]+(?:\.[0-9]+)?'))[1]::numeric / 1000);
    ELSIF v_raw ~ '^\s*[0-9]{1,12}(\.[0-9]{1,9})?\s*$' THEN
        v_secs := ceil((regexp_match(v_raw, '[0-9]+(?:\.[0-9]+)?'))[1]::numeric);
    ELSIF v_raw IS NOT NULL AND btrim(v_raw) <> '' THEN
        BEGIN
            v_secs := ceil(extract(epoch FROM (btrim(v_raw)::timestamptz - clock_timestamp())));
        EXCEPTION WHEN OTHERS THEN
            v_secs := NULL;
        END;
    END IF;

    IF v_secs IS NULL AND p_message IS NOT NULL THEN
        v_m := regexp_match(p_message, 'retry after ([0-9]{1,12}) second', 'i');
        IF v_m IS NOT NULL THEN
            v_secs := v_m[1]::numeric;
        END IF;
    END IF;

    IF v_secs IS NULL THEN
        RETURN NULL;
    END IF;
    RETURN LEAST(900, GREATEST(1, v_secs))::int;
END $$;

-- min(cap, base * 2^(n-1)), with the exponent bounded so it cannot overflow.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_backoff_seconds(p_attempt INT, p_base INT, p_cap INT)
RETURNS INT
LANGUAGE sql IMMUTABLE AS $$
    SELECT LEAST(p_cap::numeric, p_base::numeric * power(2::numeric, LEAST(GREATEST(coalesce(p_attempt, 1), 1) - 1, 16)))::int;
$$;

-- Write vectors (text form, one per id, in id order) back to the rows they
-- were computed from. A row edited since selection is skipped.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_store_vectors(
    p_ids         BIGINT[],
    p_updated_ats TIMESTAMPTZ[],
    p_vecs        TEXT[],
    p_model       TEXT
) RETURNS INT
LANGUAGE sql AS $$
    WITH tgt AS (
        SELECT u.id, u.seen_updated_at, u.vec
        FROM unnest(p_ids, p_updated_ats, p_vecs) AS u(id, seen_updated_at, vec)
        WHERE u.id IS NOT NULL AND u.vec IS NOT NULL
    ), upd AS (
        UPDATE "{{SCHEMA}}".facts f
           SET embedding = tgt.vec::vector,
               embedding_model = p_model,
               last_embed_error = NULL,
               embed_attempts = 0,
               embed_retry_after = NULL
          FROM tgt
         WHERE f.id = tgt.id
           AND f.updated_at IS NOT DISTINCT FROM tgt.seen_updated_at
        RETURNING 1
    )
    SELECT count(*)::int FROM upd;
$$;

-- A success never cancels an unexpired pause: the other lane's request can
-- finish after this lane's failure paused the endpoint, and the loops must
-- still wait out that pause.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_record_success(p_lane TEXT, p_batch INT)
RETURNS VOID
LANGUAGE sql AS $$
    UPDATE "{{SCHEMA}}".embedder_state
       SET consecutive_failures = CASE WHEN paused_until > clock_timestamp() THEN consecutive_failures ELSE 0 END,
           paused_until = CASE WHEN paused_until > clock_timestamp() THEN paused_until ELSE NULL END,
           batch_limit = CASE
               WHEN p_lane <> 'batch' OR batch_limit IS NULL THEN batch_limit
               WHEN batch_limit * 2 >= GREATEST(p_batch, 1) THEN NULL
               ELSE batch_limit * 2
           END,
           head_id = CASE WHEN p_lane = 'batch' THEN NULL ELSE head_id END,
           head_failures = CASE WHEN p_lane = 'batch' THEN 0 ELSE head_failures END,
           last_success_at = clock_timestamp(),
           updated_at = clock_timestamp()
     WHERE id = 1;
$$;

-- Record one failed call. p_ids NULL/empty means the request never produced a
-- response for any row (a transport failure seen through a stale marker).
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_record_failure(
    p_lane        TEXT,
    p_ids         BIGINT[],
    p_updated_ats TIMESTAMPTZ[],
    p_code        INT,
    p_retry_after INT,
    p_model       TEXT,
    p_batch       INT,
    p_detail      TEXT DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
    st      "{{SCHEMA}}".embedder_state%ROWTYPE;
    v_class TEXT := "{{SCHEMA}}".embed_error_class(p_code);
    v_now   TIMESTAMPTZ := clock_timestamp();
    v_n     INT := coalesce(cardinality(p_ids), 0);
    v_fail  INT;
BEGIN
    INSERT INTO "{{SCHEMA}}".embedder_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT * INTO st FROM "{{SCHEMA}}".embedder_state WHERE id = 1 FOR UPDATE;

    UPDATE "{{SCHEMA}}".embedder_state
       SET last_error_code = p_code,
           last_error_at = v_now,
           last_error_detail = left(p_detail, 500),
           updated_at = v_now
     WHERE id = 1;

    IF v_class = 'endpoint' THEN
        v_fail := st.consecutive_failures + 1;
        -- The first failure honors the provider's hint exactly; repeated
        -- failures never wait less than the backoff.
        UPDATE "{{SCHEMA}}".embedder_state
           SET consecutive_failures = v_fail,
               paused_until = GREATEST(
                   coalesce(paused_until, v_now),
                   v_now + make_interval(secs => CASE
                       WHEN p_retry_after IS NULL THEN "{{SCHEMA}}".embed_backoff_seconds(v_fail, 5, 900)
                       WHEN v_fail = 1 THEN p_retry_after
                       ELSE GREATEST(p_retry_after, "{{SCHEMA}}".embed_backoff_seconds(v_fail, 5, 900))
                   END))
         WHERE id = 1;
        RETURN;
    END IF;

    IF v_n = 0 THEN
        RETURN;
    END IF;

    IF p_lane = 'batch' THEN
        IF v_class = 'ambiguous' THEN
            v_fail := st.consecutive_failures + 1;
            UPDATE "{{SCHEMA}}".embedder_state
               SET consecutive_failures = v_fail,
                   paused_until = GREATEST(
                       coalesce(paused_until, v_now),
                       v_now + make_interval(secs => CASE
                           WHEN p_retry_after IS NULL THEN "{{SCHEMA}}".embed_backoff_seconds(v_fail, 2, 60)
                           WHEN v_fail = 1 THEN p_retry_after
                           ELSE GREATEST(p_retry_after, "{{SCHEMA}}".embed_backoff_seconds(v_fail, 2, 60))
                       END))
             WHERE id = 1;
        END IF;

        IF v_n > 1 THEN
            UPDATE "{{SCHEMA}}".embedder_state SET batch_limit = GREATEST(1, v_n / 2) WHERE id = 1;
            RETURN;
        END IF;

        IF v_class = 'row' THEN
            UPDATE "{{SCHEMA}}".facts
               SET last_embed_error = p_code,
                   embedding = NULL,
                   embedding_model = NULL,
                   embed_retry_after = NULL
             WHERE id = p_ids[1]
               AND updated_at IS NOT DISTINCT FROM p_updated_ats[1]
               AND last_embed_error IS NULL
               AND (embedding IS NULL OR embedding_model IS DISTINCT FROM p_model);
            UPDATE "{{SCHEMA}}".embedder_state SET head_id = NULL, head_failures = 0 WHERE id = 1;
            RETURN;
        END IF;

        v_fail := CASE WHEN st.head_id IS NOT DISTINCT FROM p_ids[1] THEN st.head_failures + 1 ELSE 1 END;
        IF v_fail >= 3 THEN
            UPDATE "{{SCHEMA}}".facts
               SET last_embed_error = -1,
                   embedding = NULL,
                   embedding_model = NULL,
                   embed_attempts = 1,
                   embed_retry_after = v_now + make_interval(secs => "{{SCHEMA}}".embed_backoff_seconds(1, 30, 3600))
             WHERE id = p_ids[1]
               AND updated_at IS NOT DISTINCT FROM p_updated_ats[1]
               AND last_embed_error IS NULL
               AND (embedding IS NULL OR embedding_model IS DISTINCT FROM p_model);
            UPDATE "{{SCHEMA}}".embedder_state SET head_id = NULL, head_failures = 0 WHERE id = 1;
        ELSE
            UPDATE "{{SCHEMA}}".embedder_state SET head_id = p_ids[1], head_failures = v_fail WHERE id = 1;
        END IF;
        RETURN;
    END IF;

    -- Retry lane: one row per call.
    IF v_class = 'row' THEN
        UPDATE "{{SCHEMA}}".facts
           SET last_embed_error = p_code,
               embedding = NULL,
               embedding_model = NULL,
               embed_retry_after = NULL
         WHERE id = p_ids[1]
           AND updated_at IS NOT DISTINCT FROM p_updated_ats[1]
           AND last_embed_error = -1;
    ELSE
        UPDATE "{{SCHEMA}}".facts
           SET embed_attempts = embed_attempts + 1,
               embed_retry_after = v_now + make_interval(secs => GREATEST(
                   coalesce(p_retry_after, 0),
                   "{{SCHEMA}}".embed_backoff_seconds(embed_attempts + 1, 30, 3600)))
         WHERE id = p_ids[1]
           AND updated_at IS NOT DISTINCT FROM p_updated_ats[1]
           AND last_embed_error = -1;
    END IF;
END $$;

-- Select the next request for a lane, or no row. Rows that can never embed
-- (empty or > 8000 chars) are marked here without a call. The lane's
-- in-flight marker is set before the HTTP step; if that step raises (network
-- error, timeout, allow-list rejection), apply never runs and the next
-- prepare counts the stale marker as a 1599 transport failure.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_http_prepare(
    p_lane          TEXT,
    p_batch         INT,
    p_inputfield    TEXT,
    p_model         TEXT,
    p_stale_seconds INT DEFAULT 90
) RETURNS TABLE(body TEXT, ids TEXT, updated_ats TEXT)
LANGUAGE plpgsql AS $$
DECLARE
    st        "{{SCHEMA}}".embedder_state%ROWTYPE;
    v_now     TIMESTAMPTZ := clock_timestamp();
    v_marker  TIMESTAMPTZ;
    v_limit   INT;
    v_win_ids BIGINT[];
    v_win_ats TIMESTAMPTZ[];
    v_win_txt TEXT[];
    v_body    TEXT;
    v_ids     TEXT;
    v_updated TEXT;
BEGIN
    IF p_lane NOT IN ('batch', 'retry') THEN
        RAISE EXCEPTION 'embed_http_prepare lane must be batch or retry';
    END IF;

    INSERT INTO "{{SCHEMA}}".embedder_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT * INTO st FROM "{{SCHEMA}}".embedder_state WHERE id = 1 FOR UPDATE;

    v_marker := CASE WHEN p_lane = 'batch' THEN st.batch_inflight_since ELSE st.retry_inflight_since END;
    IF v_marker IS NOT NULL THEN
        IF v_marker > v_now - make_interval(secs => GREATEST(p_stale_seconds, 1)) THEN
            RETURN;
        END IF;
        UPDATE "{{SCHEMA}}".embedder_state
           SET batch_inflight_since = CASE WHEN p_lane = 'batch' THEN NULL ELSE batch_inflight_since END,
               retry_inflight_since = CASE WHEN p_lane = 'retry' THEN NULL ELSE retry_inflight_since END
         WHERE id = 1;
        PERFORM "{{SCHEMA}}".embed_record_failure(
            p_lane, NULL, NULL, 1599, NULL, p_model, p_batch,
            'embedding request did not complete (transport error, timeout or endpoint not allowed)');
        SELECT * INTO st FROM "{{SCHEMA}}".embedder_state WHERE id = 1;
    END IF;

    IF st.paused_until IS NOT NULL AND st.paused_until > v_now THEN
        RETURN;
    END IF;

    v_limit := CASE
        WHEN p_lane = 'batch' THEN GREATEST(1, LEAST(GREATEST(p_batch, 1), coalesce(st.batch_limit, GREATEST(p_batch, 1))))
        ELSE 1
    END;

    -- One static query per lane so each can use its partial index.
    IF p_lane = 'batch' THEN
        SELECT array_agg(w.id ORDER BY w.id), array_agg(w.updated_at ORDER BY w.id), array_agg(w.txt ORDER BY w.id)
          INTO v_win_ids, v_win_ats, v_win_txt
          FROM (
            SELECT f.id, f.updated_at,
                   coalesce(f.key, '') || E'\n' || coalesce(f.value::text, '') AS txt
            FROM "{{SCHEMA}}".facts f
            WHERE f.deleted_at IS NULL
              AND f.last_embed_error IS NULL
              AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM p_model)
            ORDER BY f.id
            LIMIT v_limit
          ) w;
    ELSE
        SELECT array_agg(w.id), array_agg(w.updated_at), array_agg(w.txt)
          INTO v_win_ids, v_win_ats, v_win_txt
          FROM (
            SELECT f.id, f.updated_at,
                   coalesce(f.key, '') || E'\n' || coalesce(f.value::text, '') AS txt
            FROM "{{SCHEMA}}".facts f
            WHERE f.last_embed_error = -1
              AND f.deleted_at IS NULL
              AND (f.embed_retry_after IS NULL OR f.embed_retry_after <= v_now)
            ORDER BY f.embed_retry_after NULLS FIRST, f.id
            LIMIT 1
          ) w;
    END IF;

    -- Rows that can never embed are marked without a call: empty input is
    -- rejected by the provider (1400) and > 8000 chars risks the 8192-token
    -- limit (1001). The rest of the window becomes the request.
    WITH win AS (
        SELECT u.id, u.updated_at, u.txt,
               btrim(u.txt, E' \t\r\n') = '' AS is_empty,
               char_length(u.txt) > 8000 AS is_oversized
        FROM unnest(v_win_ids, v_win_ats, v_win_txt) AS u(id, updated_at, txt)
    ), bad AS (
        UPDATE "{{SCHEMA}}".facts f
           SET last_embed_error = CASE WHEN win.is_empty THEN 1400 ELSE 1001 END,
               embedding = NULL,
               embedding_model = NULL,
               embed_retry_after = NULL
          FROM win
         WHERE f.id = win.id
           AND f.updated_at IS NOT DISTINCT FROM win.updated_at
           AND (win.is_empty OR win.is_oversized)
        RETURNING f.id
    )
    SELECT jsonb_build_object(p_inputfield, jsonb_agg(win.txt ORDER BY win.id), 'model', p_model)::text,
           array_agg(win.id ORDER BY win.id)::text,
           array_agg(win.updated_at ORDER BY win.id)::text
      INTO v_body, v_ids, v_updated
      FROM win
     WHERE NOT win.is_empty AND NOT win.is_oversized
    HAVING count(*) > 0;

    IF v_ids IS NULL THEN
        RETURN;
    END IF;

    UPDATE "{{SCHEMA}}".embedder_state
       SET batch_inflight_since = CASE WHEN p_lane = 'batch' THEN v_now ELSE batch_inflight_since END,
           retry_inflight_since = CASE WHEN p_lane = 'retry' THEN v_now ELSE retry_inflight_since END,
           updated_at = v_now
     WHERE id = 1;

    body := v_body;
    ids := v_ids;
    updated_ats := v_updated;
    RETURN NEXT;
END $$;

-- Apply one df.http result ({ok, status, headers, body}) to the rows it was
-- requested for. Returns the number of rows that stored a vector.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_http_apply(
    p_lane        TEXT,
    p_ids         BIGINT[],
    p_updated_ats TIMESTAMPTZ[],
    p_resp        JSONB,
    p_model       TEXT,
    p_batch       INT
) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
    v_n      INT := coalesce(cardinality(p_ids), 0);
    v_count  INT;
    v_code   INT;
    v_vecs   TEXT[];
    v_valid  BOOLEAN;
    v_stored INT;
    v_detail TEXT;
BEGIN
    UPDATE "{{SCHEMA}}".embedder_state
       SET batch_inflight_since = CASE WHEN p_lane = 'batch' THEN NULL ELSE batch_inflight_since END,
           retry_inflight_since = CASE WHEN p_lane = 'retry' THEN NULL ELSE retry_inflight_since END,
           updated_at = clock_timestamp()
     WHERE id = 1;

    IF v_n = 0 THEN
        RETURN 0;
    END IF;

    v_count := coalesce("{{SCHEMA}}".embed_response_data_count(p_resp), -2);
    IF v_count = v_n THEN
        BEGIN
            -- Every item needs an array embedding, and the indexes (the
            -- position when absent) must be exactly 0..n-1. Anything else is
            -- a malformed response, not a success. bool_and skips NULLs, so
            -- each item's check is coalesced: a missing key fails it.
            SELECT coalesce(bool_and(coalesce(jsonb_typeof(d.e->'embedding') = 'array', false)), false)
                   AND count(DISTINCT d.idx) = v_n
                   AND coalesce(bool_and(coalesce(d.idx BETWEEN 0 AND v_n - 1, false)), false),
                   array_agg((d.e->'embedding')::text ORDER BY d.idx)
              INTO v_valid, v_vecs
              FROM (
                SELECT x.e,
                       CASE
                           WHEN x.e->'index' IS NULL OR jsonb_typeof(x.e->'index') = 'null' THEN (x.ord - 1)::int
                           WHEN jsonb_typeof(x.e->'index') = 'number' AND (x.e->>'index') ~ '^[0-9]{1,9}$' THEN (x.e->>'index')::int
                       END AS idx
                FROM jsonb_array_elements(((p_resp->>'body')::jsonb)->'data') WITH ORDINALITY AS x(e, ord)
              ) d;
            IF v_valid THEN
                v_stored := "{{SCHEMA}}".embed_store_vectors(p_ids, p_updated_ats, v_vecs, p_model);
                PERFORM "{{SCHEMA}}".embed_record_success(p_lane, p_batch);
                RETURN v_stored;
            END IF;
            v_code := 1901;
            v_detail := 'embedding response items need an array "embedding" and indexes 0..n-1';
        EXCEPTION WHEN OTHERS THEN
            v_code := 1901;
            v_detail := 'could not store embedding response: ' || SQLERRM;
        END;
    ELSIF v_count >= 0 THEN
        v_code := 1901;
        v_detail := format('embedding response had %s items for %s inputs', v_count, v_n);
    ELSIF v_count = -2 THEN
        v_code := 1901;
        v_detail := 'embedding response body is not {"data": [...]}: ' || left(coalesce(p_resp->>'body', ''), 400);
    ELSE
        v_code := "{{SCHEMA}}".embed_response_terminal_code(p_resp);
        v_detail := coalesce(p_resp->>'body', '');
    END IF;

    PERFORM "{{SCHEMA}}".embed_record_failure(
        p_lane, p_ids, p_updated_ats, v_code,
        "{{SCHEMA}}".embed_retry_after_seconds(p_resp->'headers', p_resp->>'body'),
        p_model, p_batch,
        format('HTTP %s: %s', coalesce(p_resp->>'status', '?'), v_detail));
    RETURN 0;
END $$;

-- Includes whether this pg_durable supports continue_on_failure, so an
-- extension upgrade changes the version and the loops are restarted with it.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_workflow_version() RETURNS TEXT
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN to_regprocedure('df.loop(text,text,boolean)') IS NOT NULL
                THEN '0015:cof' ELSE '0015:nocof' END;
$$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_state_fingerprint() RETURNS TEXT
LANGUAGE sql STABLE AS $$
    SELECT workflow_fingerprint FROM "{{SCHEMA}}".embedder_state WHERE id = 1;
$$;

-- True when the loops were not started by the current workflow version (or
-- were started before 0015 recorded one). startEmbedder restarts such loops.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_workflow_stale() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT (SELECT s.workflow_version FROM "{{SCHEMA}}".embedder_state s WHERE s.id = 1)
           IS DISTINCT FROM "{{SCHEMA}}".embedder_workflow_version();
$$;

-- Called when the loops are (re)started for a new configuration: clear the
-- pause, the AIMD state and the in-flight markers, and record the workflow
-- version and model the new loops run. The last error is kept for diagnosis.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_state_reset(p_fingerprint TEXT, p_model TEXT DEFAULT NULL) RETURNS VOID
LANGUAGE sql AS $$
    INSERT INTO "{{SCHEMA}}".embedder_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    UPDATE "{{SCHEMA}}".embedder_state
       SET paused_until = NULL,
           consecutive_failures = 0,
           batch_limit = NULL,
           head_id = NULL,
           head_failures = 0,
           batch_inflight_since = NULL,
           retry_inflight_since = NULL,
           workflow_fingerprint = p_fingerprint,
           workflow_version = "{{SCHEMA}}".embedder_workflow_version(),
           workflow_model = p_model,
           updated_at = clock_timestamp()
     WHERE id = 1;
$$;

-- p_model is the model the next start would use; pass it when the loops are
-- stopped. Otherwise pending is counted against the model the running loops
-- were started with, using the batch lane's own predicate.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_state_read(p_model TEXT DEFAULT NULL) RETURNS JSONB
LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object(
        'pausedUntil', s.paused_until,
        'consecutiveFailures', s.consecutive_failures,
        'batchLimit', s.batch_limit,
        'lastErrorCode', s.last_error_code,
        'lastErrorLabel', CASE WHEN s.last_error_code IS NULL THEN NULL
                               ELSE "{{SCHEMA}}".embed_error_label(s.last_error_code) END,
        'lastErrorAt', s.last_error_at,
        'lastErrorDetail', s.last_error_detail,
        'lastSuccessAt', s.last_success_at,
        'workflowVersion', s.workflow_version,
        'currentWorkflowVersion', "{{SCHEMA}}".embedder_workflow_version(),
        'pending', (SELECT count(*) FROM "{{SCHEMA}}".facts f
                     WHERE f.deleted_at IS NULL
                       AND f.last_embed_error IS NULL
                       AND (f.embedding IS NULL
                            OR (coalesce(p_model, s.workflow_model) IS NOT NULL
                                AND f.embedding_model IS DISTINCT FROM coalesce(p_model, s.workflow_model)))),
        'retryQueued', (SELECT count(*) FROM "{{SCHEMA}}".facts f
                         WHERE f.last_embed_error = -1 AND f.deleted_at IS NULL),
        'failed', (SELECT coalesce(jsonb_object_agg(x.code::text, x.n), '{}'::jsonb)
                     FROM (SELECT f.last_embed_error AS code, count(*) AS n
                             FROM "{{SCHEMA}}".facts f
                            WHERE f.last_embed_error > 0 AND f.deleted_at IS NULL
                            GROUP BY f.last_embed_error) x)
    )
    FROM "{{SCHEMA}}".embedder_state s
    WHERE s.id = 1;
$$;

-- Put failed rows back in the batch lane. Default codes: every retryable code
-- and 1001 (most historical 1001 rows were misclassified 429s; a truly
-- oversized row is re-marked locally without a call). 1400 and the retry lane
-- (-1, already being retried with backoff) are only requeued when named. Does
-- not change etag or crawl state, and does not clear an endpoint pause.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".facts_requeue_embed_failures(p_codes INT[] DEFAULT NULL) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
    v_codes INT[] := coalesce(p_codes, ARRAY[1001, 1401, 1403, 1404, 1429, 1500, 1599, 1901, 9999]);
    v_count INT;
BEGIN
    UPDATE "{{SCHEMA}}".facts
       SET last_embed_error = NULL,
           embed_attempts = 0,
           embed_retry_after = NULL
     WHERE deleted_at IS NULL
       AND last_embed_error = ANY (v_codes);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_workflow(p_mode text, p_interval int, p_batch int)
RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
    v_url         text;
    v_model       text;
    v_key         text;
    v_keyhdr      text;
    v_bearer      text;
    v_inputfield  text;
    v_timeout     int;
    v_headers     jsonb;
    v_alias       text;
    v_resp_alias  text;
    v_limit       int;
    v_prepare_sql text;
    v_apply_sql   text;
    v_body        text;
BEGIN
    IF p_mode NOT IN ('batch', 'retry') THEN
        RAISE EXCEPTION 'embedder_workflow mode must be batch or retry';
    END IF;

    v_url        := nullif(df.getvar('hz_{{SCHEMA}}_url'), '');
    v_model      := nullif(df.getvar('hz_{{SCHEMA}}_model'), '');
    v_key        := nullif(df.getvar('hz_{{SCHEMA}}_key'), '');
    v_keyhdr     := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_keyhdr'), ''), 'api-key');
    v_bearer     := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_bearer'), ''), 'false');
    v_inputfield := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_inputfield'), ''), 'input');
    v_timeout    := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_timeout'), ''), '30')::int;

    IF v_url IS NULL OR v_model IS NULL THEN
        RAISE EXCEPTION 'embedder not configured: call configureEmbedder first';
    END IF;

    v_headers := jsonb_build_object('content-type', 'application/json');
    IF v_key IS NOT NULL THEN
        v_headers := v_headers || jsonb_build_object(
            v_keyhdr,
            CASE WHEN v_bearer = 'true' THEN 'Bearer ' || v_key ELSE v_key END
        );
    END IF;

    v_alias := p_mode;
    v_resp_alias := CASE WHEN p_mode = 'batch' THEN 'resp' ELSE 'retry_resp' END;
    v_limit := CASE WHEN p_mode = 'batch' THEN greatest(p_batch, 1) ELSE 1 END;

    v_prepare_sql := format(
        $q$SELECT * FROM "{{SCHEMA}}".embed_http_prepare(%L, %s, %L, %L, %s)$q$,
        p_mode, v_limit, v_inputfield, v_model, v_timeout + 15);

    v_apply_sql := format(
        $q$SELECT "{{SCHEMA}}".embed_http_apply(%L, ($%s.ids)::bigint[], ($%s.updated_ats)::timestamptz[], $%s::jsonb, %L, %s)$q$,
        p_mode, v_alias, v_alias, v_resp_alias, v_model, v_limit);

    -- df.sleep stays first: with continue_on_failure a failed step skips the
    -- rest of the body, and the sleep is what keeps that from hot-looping.
    v_body := df.seq(
        df.sleep(greatest(p_interval, 1)::bigint),
        df.seq(
            df.as(df.sql(v_prepare_sql), v_alias),
            df.if_rows(v_alias,
                df.seq(
                    df.as(df.http(v_url, 'POST', '$' || v_alias || '.body', v_headers, v_timeout), v_resp_alias),
                    df.sql(v_apply_sql)),
                df.sql('SELECT 1'))));

    IF to_regprocedure('df.loop(text,text,boolean)') IS NOT NULL THEN
        RETURN df.loop(v_body, NULL, true);
    END IF;
    RETURN df.loop(v_body, NULL);
END $fn$;
