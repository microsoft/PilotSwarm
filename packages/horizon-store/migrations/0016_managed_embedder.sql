-- 0016_managed_embedder — keyless "managed" embedding mode. The loops call
-- HorizonDB's built-in AI model management (ai.embed(text[], model => alias))
-- instead of df.http, so there is no endpoint URL or API key to store.
--
-- The http mode (0015) is unchanged: embedder_workflow dispatches on the
-- hz_<schema>_provider variable, and 'http' (or unset) builds exactly the 0015
-- loop body.
--
-- Delta:
--   embedder_state   + config_error TEXT (alias missing, wrong dimension,
--                      ai.embed absent; cleared by the next stored batch)
--                    + managed_batch_ticks / managed_retry_ticks BIGINT
--   sequences        + embed_managed_batch_seq, embed_managed_retry_seq. A
--                      tick takes nextval before calling ai.embed and records
--                      it when it finishes; sequences do not roll back, so a
--                      gap means the previous tick was cancelled (57014, which
--                      EXCEPTION WHEN OTHERS does not catch) or crashed.
--   table            + embedder_token_usage: estimated tokens per call, read
--                      as a rolling 60 s budget shared by both lanes.
--   new procs        embed_managed_error_code, embed_managed_tick,
--                    embedder_managed_workflow, facts_search_semantic_text,
--                    embedder_managed_check
--   embedder_state_reset  also clears config_error and syncs the tick counters
--   embedder_state_read   + configError, tokensLastMinute
--   embedder_workflow_version  '0016' (running loops restart once on upgrade)
--   embedder_workflow  same signature; dispatches on the provider variable.
--
-- Managed tick (one df.sql step, one transaction):
--   lane lock (try) -> cancelled-tick check -> pause check -> token budget ->
--   select the window (AIMD batch limit, <= 100 rows; retry lane: 1 row) ->
--   mark empty (1400) / > 8000 char (1001) rows without a call -> take rows in
--   id order up to min(16000, budget left) estimated tokens (ceil(chars / 3)) ->
--   ai.embed(..., retry_attempts => 1) inside EXCEPTION WHEN OTHERS -> store
--   vectors or record the failure with the 0015 classes. An uncaught error
--   would fail the step and, without continue_on_failure, end the loop.
--
-- Error mapping (embed_managed_error_code; every service error is XX000, so
-- the message decides):
--   42704 / 42883 / 3F000, "must be less than or equal to"   1404 config
--   42501                                                     1403 config
--   RateLimitReached / rate limit / 429                       1429
--   invalid_request_error and input-shape errors               1001 when a
--       length pattern matches, else 1400 (split the batch, then terminal)
--   error sending request / timeout / connection               1599
--   unauthorized / forbidden / 5xx                             1401 / 1403 / 1500
--   anything else                                              9999
--
-- Tokens: {{SCHEMA}}.

ALTER TABLE "{{SCHEMA}}".embedder_state ADD COLUMN IF NOT EXISTS config_error TEXT;
ALTER TABLE "{{SCHEMA}}".embedder_state ADD COLUMN IF NOT EXISTS managed_batch_ticks BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "{{SCHEMA}}".embedder_state ADD COLUMN IF NOT EXISTS managed_retry_ticks BIGINT NOT NULL DEFAULT 0;

CREATE SEQUENCE IF NOT EXISTS "{{SCHEMA}}".embed_managed_batch_seq;
CREATE SEQUENCE IF NOT EXISTS "{{SCHEMA}}".embed_managed_retry_seq;

CREATE TABLE IF NOT EXISTS "{{SCHEMA}}".embedder_token_usage (
    at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    tokens  INT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_embedder_token_usage_at ON "{{SCHEMA}}".embedder_token_usage (at);

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_managed_error_code(p_sqlstate TEXT, p_message TEXT) RETURNS INT
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p_sqlstate IN ('42704', '42883', '3F000') THEN 1404
        WHEN p_sqlstate = '42501' THEN 1403
        WHEN m ILIKE '%RateLimitReached%' OR m ILIKE '%rate limit%' OR m ~ '\m429\M' THEN 1429
        WHEN m ILIKE '%must be less than or equal to%' THEN 1404
        WHEN m ILIKE '%invalid_request_error%'
          OR m ILIKE '%cannot be an empty string%'
          OR m ILIKE '%must not be null%'
          OR m ILIKE '%contains NULL%'
          OR m ILIKE '%must not be empty%' THEN
            CASE WHEN m ILIKE '%maximum input length%'
                   OR m ILIKE '%maximum context length%'
                   OR m ILIKE '%too%many%token%'
                   OR m ILIKE '%input%too%long%'
                   OR m ILIKE '%token%limit%'
                   OR m ILIKE '%exceed%token%'
                   OR m ILIKE '%requested%token%'
                 THEN 1001 ELSE 1400 END
        WHEN m ILIKE '%error sending request%'
          OR m ILIKE '%timed out%'
          OR m ILIKE '%timeout%'
          OR m ILIKE '%connection%' THEN 1599
        WHEN m ILIKE '%unauthorized%' OR m ILIKE '%authentication%' OR m ~ '\m401\M' THEN 1401
        WHEN m ILIKE '%forbidden%' OR m ILIKE '%permission denied%' OR m ~ '\m403\M' THEN 1403
        WHEN m ILIKE '%ServiceUnavailable%'
          OR m ILIKE '%InternalServerError%'
          OR m ILIKE '%server_error%'
          OR m ILIKE '%server error%'
          OR m ~ '\m5[0-9][0-9]\M' THEN 1500
        ELSE 9999
    END
    FROM (SELECT coalesce(p_message, '') AS m) x;
$$;

-- One managed embedding call for a lane. Returns what it did, for df.sql's
-- step output: {lane, skipped} or {lane, picked, stored, marked, code, tokens}.
-- ai.embed is referenced only from PL/pgSQL bodies, which are not resolved at
-- CREATE time, so this migration applies on clusters without AI model
-- management; the http mode never calls these.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_managed_tick(
    p_lane        TEXT,
    p_alias       TEXT,
    p_model       TEXT,
    p_dim         INT,
    p_max_tokens  INT DEFAULT 16000,
    p_max_items   INT DEFAULT 100,
    p_tpm_budget  INT DEFAULT 60000
) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
    st          "{{SCHEMA}}".embedder_state%ROWTYPE;
    v_now       TIMESTAMPTZ := clock_timestamp();
    v_items     INT := LEAST(GREATEST(coalesce(p_max_items, 1), 1), 100);
    v_seq_last  BIGINT;
    v_done      BIGINT;
    v_seq       BIGINT;
    v_used      BIGINT;
    v_left      BIGINT;
    v_cap       BIGINT;
    v_limit     INT;
    v_win_ids   BIGINT[];
    v_win_ats   TIMESTAMPTZ[];
    v_win_txt   TEXT[];
    v_marked    INT := 0;
    v_eligible  INT := 0;
    v_ids       BIGINT[];
    v_ats       TIMESTAMPTZ[];
    v_txt       TEXT[];
    v_tokens    INT := 0;
    v_n         INT := 0;
    v_vecs      TEXT[];
    v_count     INT;
    v_nonnull   INT;
    v_dims_ok   BOOLEAN;
    v_state     TEXT;
    v_msg       TEXT;
    v_code      INT;
    v_detail    TEXT;
    v_stored    INT := 0;
BEGIN
    IF p_lane NOT IN ('batch', 'retry') THEN
        RAISE EXCEPTION 'embed_managed_tick lane must be batch or retry';
    END IF;
    IF p_dim IS NULL OR p_dim < 1 THEN
        RAISE EXCEPTION 'embed_managed_tick requires a positive dimension';
    END IF;

    -- One tick per lane at a time (duplicate loops during a restart skip).
    IF NOT pg_try_advisory_xact_lock(hashtext('hz-embed-managed:' || p_lane), hashtext('{{SCHEMA}}')) THEN
        RETURN jsonb_build_object('lane', p_lane, 'skipped', 'locked');
    END IF;

    INSERT INTO "{{SCHEMA}}".embedder_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT * INTO st FROM "{{SCHEMA}}".embedder_state WHERE id = 1;

    -- A tick that took a sequence value but never recorded it rolled back
    -- (statement timeout, cancellation, crash): count it as a transport
    -- failure so the lanes back off instead of retrying at full speed.
    IF p_lane = 'batch' THEN
        SELECT CASE WHEN is_called THEN last_value ELSE 0 END INTO v_seq_last FROM "{{SCHEMA}}".embed_managed_batch_seq;
        v_done := st.managed_batch_ticks;
    ELSE
        SELECT CASE WHEN is_called THEN last_value ELSE 0 END INTO v_seq_last FROM "{{SCHEMA}}".embed_managed_retry_seq;
        v_done := st.managed_retry_ticks;
    END IF;
    IF v_seq_last > v_done THEN
        PERFORM "{{SCHEMA}}".embed_record_failure(
            p_lane, NULL, NULL, 1599, NULL, p_model, v_items,
            'previous managed embedding call did not complete (statement timeout, cancellation or crash)');
        UPDATE "{{SCHEMA}}".embedder_state
           SET managed_batch_ticks = CASE WHEN p_lane = 'batch' THEN v_seq_last ELSE managed_batch_ticks END,
               managed_retry_ticks = CASE WHEN p_lane = 'retry' THEN v_seq_last ELSE managed_retry_ticks END
         WHERE id = 1;
        SELECT * INTO st FROM "{{SCHEMA}}".embedder_state WHERE id = 1;
    END IF;

    IF st.paused_until IS NOT NULL AND st.paused_until > v_now THEN
        RETURN jsonb_build_object('lane', p_lane, 'skipped', 'paused');
    END IF;

    SELECT coalesce(sum(u.tokens), 0) INTO v_used
      FROM "{{SCHEMA}}".embedder_token_usage u
     WHERE u.at > v_now - interval '60 seconds';
    v_left := GREATEST(coalesce(p_tpm_budget, 60000), 1)::bigint - v_used;
    IF v_left <= 0 THEN
        RETURN jsonb_build_object('lane', p_lane, 'skipped', 'budget', 'tokensLastMinute', v_used);
    END IF;
    v_cap := LEAST(GREATEST(coalesce(p_max_tokens, 16000), 1)::bigint, v_left);

    v_limit := CASE
        WHEN p_lane = 'batch' THEN GREATEST(1, LEAST(v_items, coalesce(st.batch_limit, v_items)))
        ELSE 1
    END;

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

    IF v_win_ids IS NULL THEN
        RETURN jsonb_build_object('lane', p_lane, 'skipped', 'idle');
    END IF;

    -- ai.embed fails the whole array for one bad item, so rows that can
    -- never embed are marked here: empty input (1400) and > 8000 chars (1001,
    -- the 8192-token limit).
    WITH win AS (
        SELECT u.id, u.updated_at,
               btrim(u.txt, E' \t\r\n') = '' AS is_empty
        FROM unnest(v_win_ids, v_win_ats, v_win_txt) AS u(id, updated_at, txt)
        WHERE btrim(u.txt, E' \t\r\n') = '' OR char_length(u.txt) > 8000
    ), bad AS (
        UPDATE "{{SCHEMA}}".facts f
           SET last_embed_error = CASE WHEN win.is_empty THEN 1400 ELSE 1001 END,
               embedding = NULL,
               embedding_model = NULL,
               embed_retry_after = NULL
          FROM win
         WHERE f.id = win.id
           AND f.updated_at IS NOT DISTINCT FROM win.updated_at
        RETURNING 1
    )
    SELECT count(*)::int INTO v_marked FROM bad;

    -- Take rows in order while the estimate fits; with nothing used in the
    -- last minute the first row is always taken, so a budget smaller than
    -- one row still makes progress.
    SELECT array_agg(p.id ORDER BY p.ord), array_agg(p.updated_at ORDER BY p.ord),
           array_agg(p.txt ORDER BY p.ord), coalesce(sum(p.tok), 0)::int, count(*)::int
      INTO v_ids, v_ats, v_txt, v_tokens, v_n
      FROM (
        SELECT e.id, e.updated_at, e.txt, e.ord, e.tok,
               sum(e.tok) OVER (ORDER BY e.ord) AS cum
        FROM (
            SELECT u.id, u.updated_at, u.txt, u.ord,
                   ceil(char_length(u.txt) / 3.0)::int AS tok
            FROM unnest(v_win_ids, v_win_ats, v_win_txt) WITH ORDINALITY AS u(id, updated_at, txt, ord)
            WHERE btrim(u.txt, E' \t\r\n') <> '' AND char_length(u.txt) <= 8000
        ) e
      ) p
     WHERE p.cum <= v_cap OR (p.cum = p.tok AND v_used = 0);

    IF v_ids IS NULL THEN
        SELECT count(*)::int INTO v_eligible
          FROM unnest(v_win_txt) AS u(txt)
         WHERE btrim(u.txt, E' \t\r\n') <> '' AND char_length(u.txt) <= 8000;
        RETURN jsonb_build_object(
            'lane', p_lane,
            'skipped', CASE WHEN v_eligible > 0 THEN 'budget' ELSE 'idle' END,
            'marked', v_marked);
    END IF;

    IF p_lane = 'batch' THEN
        v_seq := nextval('"{{SCHEMA}}".embed_managed_batch_seq');
    ELSE
        v_seq := nextval('"{{SCHEMA}}".embed_managed_retry_seq');
    END IF;

    BEGIN
        SELECT array_agg(e.embedding::vector::text ORDER BY e.ord),
               count(*)::int,
               count(e.embedding)::int,
               coalesce(bool_and(coalesce(array_length(e.embedding, 1), 0) = p_dim), false)
          INTO v_vecs, v_count, v_nonnull, v_dims_ok
          FROM ai.embed(
                   v_txt,
                   model => p_alias,
                   dimensions => CASE WHEN p_dim = 1536 THEN NULL ELSE p_dim END,
                   retry_attempts => 1
               ) WITH ORDINALITY AS e(embedding, ord);
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
        v_code := "{{SCHEMA}}".embed_managed_error_code(v_state, v_msg);
        v_detail := format('ai.embed %s: %s', v_state, v_msg);
    END;

    -- Requests count against the model's rate limit even when they fail.
    INSERT INTO "{{SCHEMA}}".embedder_token_usage (at, tokens) VALUES (clock_timestamp(), v_tokens);

    IF v_code IS NULL THEN
        IF v_count IS DISTINCT FROM v_n OR v_nonnull IS DISTINCT FROM v_n THEN
            v_code := 1901;
            v_detail := format('ai.embed returned %s embeddings (%s non-null) for %s inputs',
                               coalesce(v_count, 0), coalesce(v_nonnull, 0), v_n);
        ELSIF NOT v_dims_ok THEN
            v_code := 1404;
            v_detail := format('model alias %s does not return %s-dimension embeddings', p_alias, p_dim);
        ELSE
            BEGIN
                v_stored := "{{SCHEMA}}".embed_store_vectors(v_ids, v_ats, v_vecs, p_model);
                PERFORM "{{SCHEMA}}".embed_record_success(p_lane, v_items);
                UPDATE "{{SCHEMA}}".embedder_state
                   SET config_error = NULL
                 WHERE id = 1 AND config_error IS NOT NULL;
            EXCEPTION WHEN OTHERS THEN
                v_code := 1901;
                v_detail := 'could not store embeddings: ' || SQLERRM;
                v_stored := 0;
            END;
        END IF;
    END IF;

    IF v_code IS NOT NULL THEN
        PERFORM "{{SCHEMA}}".embed_record_failure(
            p_lane, v_ids, v_ats, v_code,
            "{{SCHEMA}}".embed_retry_after_seconds(NULL, v_msg),
            p_model, v_items, v_detail);
        IF v_code IN (1401, 1403, 1404) THEN
            UPDATE "{{SCHEMA}}".embedder_state
               SET config_error = left(v_detail, 500)
             WHERE id = 1;
        END IF;
    END IF;

    UPDATE "{{SCHEMA}}".embedder_state
       SET managed_batch_ticks = CASE WHEN p_lane = 'batch' THEN v_seq ELSE managed_batch_ticks END,
           managed_retry_ticks = CASE WHEN p_lane = 'retry' THEN v_seq ELSE managed_retry_ticks END,
           updated_at = clock_timestamp()
     WHERE id = 1;

    -- Only the batch lane prunes, so the lanes never wait on each other's
    -- deleted ledger rows.
    IF p_lane = 'batch' THEN
        DELETE FROM "{{SCHEMA}}".embedder_token_usage WHERE at < clock_timestamp() - interval '2 minutes';
    END IF;

    RETURN jsonb_build_object(
        'lane', p_lane,
        'picked', v_n,
        'stored', v_stored,
        'marked', v_marked,
        'code', v_code,
        'tokens', v_tokens);
END $$;

-- Managed loop body for one lane: sleep, then one tick (retry) or three
-- (batch; the token budget, not the tick count, bounds throughput). The
-- sleep stays first so a failed step cannot hot-loop under continue_on_failure.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_managed_workflow(p_mode text, p_interval int, p_batch int)
RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
    v_alias   text;
    v_model   text;
    v_dim     int;
    v_tpm     int;
    v_items   int;
    v_tick    text;
    v_body    text;
BEGIN
    IF p_mode NOT IN ('batch', 'retry') THEN
        RAISE EXCEPTION 'embedder_workflow mode must be batch or retry';
    END IF;

    v_alias := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_alias'), ''), 'default-embedding');
    v_model := nullif(df.getvar('hz_{{SCHEMA}}_model'), '');
    v_dim   := nullif(df.getvar('hz_{{SCHEMA}}_dim'), '')::int;
    v_tpm   := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_tpm'), ''), '60000')::int;

    IF v_model IS NULL OR v_dim IS NULL THEN
        RAISE EXCEPTION 'managed embedder not configured: call configureEmbedder first';
    END IF;

    v_items := CASE WHEN p_mode = 'batch' THEN LEAST(GREATEST(p_batch, 1), 100) ELSE 1 END;
    v_tick := format(
        $q$SELECT "{{SCHEMA}}".embed_managed_tick(%L, %L, %L, %s, %s, %s, %s)$q$,
        p_mode, v_alias, v_model, v_dim, 16000, v_items, GREATEST(v_tpm, 1));

    IF p_mode = 'batch' THEN
        v_body := df.seq(
            df.sleep(greatest(p_interval, 1)::bigint),
            df.seq(df.sql(v_tick), df.seq(df.sql(v_tick), df.sql(v_tick))));
    ELSE
        v_body := df.seq(df.sleep(greatest(p_interval, 1)::bigint), df.sql(v_tick));
    END IF;

    IF to_regprocedure('df.loop(text,text,boolean)') IS NOT NULL THEN
        RETURN df.loop(v_body, NULL, true);
    END IF;
    RETURN df.loop(v_body, NULL);
END $fn$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_workflow(p_mode text, p_interval int, p_batch int)
RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
    v_provider    text;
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

    v_provider := coalesce(nullif(df.getvar('hz_{{SCHEMA}}_provider'), ''), 'http');
    IF v_provider = 'managed' THEN
        RETURN "{{SCHEMA}}".embedder_managed_workflow(p_mode, p_interval, p_batch);
    ELSIF v_provider <> 'http' THEN
        RAISE EXCEPTION 'embedder provider % is not supported (expected http or managed)', v_provider;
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

-- Semantic candidates for a query string, embedded in the database with the
-- managed alias. Any embedding failure is re-raised as SQLSTATE HZE01 so the
-- caller can serve lexical results; retrieval errors keep their own code.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".facts_search_semantic_text(
    p_query        TEXT,
    p_alias        TEXT,
    p_dim          INT,
    p_model        TEXT,
    p_reader       TEXT,
    p_granted      TEXT[],
    p_unrestricted BOOLEAN,
    p_scope        TEXT,
    p_ns_prefix    TEXT,
    p_tags         TEXT[],
    p_min          DOUBLE PRECISION,
    p_pool         INT
) RETURNS TABLE(scope_key TEXT, key TEXT, value JSONB, agent_id TEXT, session_id TEXT,
                shared BOOLEAN, tags TEXT[], created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ,
                sim DOUBLE PRECISION)
LANGUAGE plpgsql AS $$
DECLARE
    v_emb   REAL[];
    v_state TEXT;
    v_msg   TEXT;
BEGIN
    BEGIN
        v_emb := ai.embed(
            p_query,
            model => p_alias,
            dimensions => CASE WHEN p_dim = 1536 THEN NULL ELSE p_dim END,
            retry_attempts => 1);
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
        RAISE EXCEPTION USING ERRCODE = 'HZE01',
            MESSAGE = format('query embedding failed (%s): %s', v_state, v_msg);
    END;
    IF v_emb IS NULL OR coalesce(array_length(v_emb, 1), 0) <> p_dim THEN
        RAISE EXCEPTION USING ERRCODE = 'HZE01',
            MESSAGE = format('query embedding is not a %s-dimension vector', p_dim);
    END IF;

    RETURN QUERY
        SELECT * FROM "{{SCHEMA}}".facts_search_semantic(
            v_emb::vector, p_model, p_reader, p_granted, p_unrestricted,
            p_scope, p_ns_prefix, p_tags, p_min, p_pool);
END $$;

-- Catalog check for a managed configuration: ai.embed installed, the alias
-- registered (when model_registry is readable), the vector column dimension,
-- and how many embedded rows carry a different model label (those would be
-- re-embedded). p_verify also makes one live call. The result's errors are
-- stored as config_error, or config_error is cleared when there are none.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_managed_check(
    p_alias  TEXT,
    p_model  TEXT,
    p_dim    INT,
    p_verify BOOLEAN DEFAULT false
) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
    v_errors    TEXT[] := ARRAY[]::text[];
    v_ai        BOOLEAN;
    v_alias_ok  BOOLEAN;
    v_entry     JSONB;
    v_col_dim   INT;
    v_relabel   BIGINT;
    v_verified  BOOLEAN;
    v_emb       REAL[];
    v_state     TEXT;
    v_msg       TEXT;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'ai' AND p.proname = 'embed'
           AND p.pronargs >= 1 AND p.proargtypes[0] = 'text[]'::regtype::oid
    ) INTO v_ai;
    IF NOT v_ai THEN
        v_errors := v_errors || 'ai.embed(text[]) is not installed: enable AI model management on the cluster'::text;
    END IF;

    IF to_regprocedure('model_registry.model_list_all()') IS NOT NULL THEN
        BEGIN
            EXECUTE $q$SELECT to_jsonb(m) FROM model_registry.model_list_all() m
                       WHERE position(to_jsonb($1::text)::text IN to_jsonb(m)::text) > 0
                       LIMIT 1$q$
               INTO v_entry USING p_alias;
            v_alias_ok := v_entry IS NOT NULL;
            IF NOT v_alias_ok THEN
                v_errors := v_errors || format('model alias %s is not registered (model_registry.model_list_all())', p_alias);
            END IF;
        EXCEPTION WHEN OTHERS THEN
            v_errors := v_errors || ('could not read the model registry: ' || SQLERRM);
        END;
    END IF;

    SELECT a.atttypmod INTO v_col_dim
      FROM pg_attribute a
     WHERE a.attrelid = '"{{SCHEMA}}".facts'::regclass
       AND a.attname = 'embedding'
       AND NOT a.attisdropped;
    IF v_col_dim IS DISTINCT FROM p_dim THEN
        v_errors := v_errors || format('dimension %s does not match the vector(%s) column', p_dim, v_col_dim);
    END IF;

    SELECT count(*) INTO v_relabel
      FROM "{{SCHEMA}}".facts f
     WHERE f.deleted_at IS NULL
       AND f.embedding IS NOT NULL
       AND f.embedding_model IS DISTINCT FROM p_model;

    IF p_verify AND v_ai THEN
        BEGIN
            v_emb := ai.embed(
                'pilotswarm embedder check'::text,
                model => p_alias,
                dimensions => CASE WHEN p_dim = 1536 THEN NULL ELSE p_dim END,
                retry_attempts => 1);
            v_verified := coalesce(array_length(v_emb, 1), 0) = p_dim;
            IF NOT v_verified THEN
                v_errors := v_errors || format('model alias %s returned %s dimensions, expected %s',
                                               p_alias, coalesce(array_length(v_emb, 1), 0), p_dim);
            END IF;
        EXCEPTION WHEN OTHERS THEN
            GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
            v_verified := false;
            v_errors := v_errors || format('ai.embed %s: %s', v_state, v_msg);
        END;
    END IF;

    INSERT INTO "{{SCHEMA}}".embedder_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    UPDATE "{{SCHEMA}}".embedder_state
       SET config_error = CASE WHEN cardinality(v_errors) = 0 THEN NULL
                               ELSE left(array_to_string(v_errors, '; '), 500) END,
           updated_at = clock_timestamp()
     WHERE id = 1;

    RETURN jsonb_build_object(
        'ok', cardinality(v_errors) = 0,
        'aiEmbed', v_ai,
        'aliasRegistered', v_alias_ok,
        'registryEntry', v_entry,
        'columnDim', v_col_dim,
        'relabelRows', v_relabel,
        'verified', v_verified,
        'errors', to_jsonb(v_errors));
END $$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_workflow_version() RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
    SELECT '0016'::text;
$$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_state_reset(p_fingerprint TEXT) RETURNS VOID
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
           config_error = NULL,
           managed_batch_ticks = (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
                                    FROM "{{SCHEMA}}".embed_managed_batch_seq),
           managed_retry_ticks = (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
                                    FROM "{{SCHEMA}}".embed_managed_retry_seq),
           workflow_fingerprint = p_fingerprint,
           updated_at = clock_timestamp()
     WHERE id = 1;
$$;

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embedder_state_read() RETURNS JSONB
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
        'workflowFingerprint', s.workflow_fingerprint,
        'configError', s.config_error,
        'tokensLastMinute', (SELECT coalesce(sum(u.tokens), 0) FROM "{{SCHEMA}}".embedder_token_usage u
                              WHERE u.at > clock_timestamp() - interval '60 seconds'),
        'pending', (SELECT count(*) FROM "{{SCHEMA}}".facts f
                     WHERE f.embedding IS NULL AND f.last_embed_error IS NULL AND f.deleted_at IS NULL),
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
