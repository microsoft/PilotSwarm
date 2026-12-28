-- 0015_conditional_store — compare-and-set store of one fact.
--
-- Parity with the SDK base store's facts migration 0013 (facts_store_fact_if):
-- the same contract, under this provider's naming (facts_store_if).
--
--   p_if_match NULL : write only while the key has no live row. A tombstone
--                     (deleted_at set) counts as no row and is revived; its
--                     etag continues, so a holder of an older etag still fails.
--   p_if_match >= 0 : write only while the live row's etag equals p_if_match.
--                     A row not written since 0012 added etags has etag 0.
--
-- Each branch is ONE statement, so the comparison and the write are atomic
-- under READ COMMITTED: when a concurrent writer commits first, this statement
-- re-checks the committed row and writes nothing. A landed write always moves
-- the etag (etag + 1), also when the value is unchanged; facts_touch moves it
-- the same way when the content changes (and resets the embedding then).
-- Returns (stored, etag): the new etag when stored, otherwise the live row's
-- current etag (NULL when there is none).
--
-- Tokens: {{SCHEMA}}.

CREATE OR REPLACE FUNCTION "{{SCHEMA}}".facts_store_if(
    p_fact     JSONB,
    p_if_match BIGINT
) RETURNS TABLE (stored BOOLEAN, etag BIGINT)
LANGUAGE plpgsql AS $$
-- The ON CONFLICT and SET column names would otherwise be ambiguous against
-- the etag OUT column; every other reference is table-qualified.
#variable_conflict use_column
DECLARE
    v_scope_key TEXT := p_fact->>'scopeKey';
    v_shared    BOOLEAN := coalesce((p_fact->>'shared')::boolean, false);
    v_tags      TEXT[] := coalesce(ARRAY(SELECT jsonb_array_elements_text(p_fact->'tags')), '{}'::text[]);
    v_etag      BIGINT;
BEGIN
    IF v_scope_key IS NULL OR v_scope_key = '' THEN
        RAISE EXCEPTION 'facts_store_if requires a scopeKey';
    END IF;
    IF p_if_match IS NOT NULL AND p_if_match < 0 THEN
        RAISE EXCEPTION 'facts_store_if: p_if_match must be NULL or a non-negative etag';
    END IF;

    IF p_if_match IS NULL THEN
        INSERT INTO "{{SCHEMA}}".facts AS f
            (scope_key, key, value, agent_id, session_id, shared, transient, tags, updated_at)
        VALUES (v_scope_key, p_fact->>'key', p_fact->'value', p_fact->>'agentId',
                p_fact->>'sessionId', v_shared, NOT v_shared, v_tags, now())
        ON CONFLICT (scope_key) DO UPDATE SET
            key        = EXCLUDED.key,
            value      = EXCLUDED.value,
            agent_id   = EXCLUDED.agent_id,
            session_id = EXCLUDED.session_id,
            shared     = EXCLUDED.shared,
            transient  = EXCLUDED.transient,
            tags       = EXCLUDED.tags,
            deleted_at = NULL,
            updated_at = now(),
            etag       = f.etag + 1
        WHERE f.deleted_at IS NOT NULL
        RETURNING f.etag INTO v_etag;
    ELSE
        UPDATE "{{SCHEMA}}".facts AS f SET
            key        = p_fact->>'key',
            value      = p_fact->'value',
            agent_id   = p_fact->>'agentId',
            session_id = p_fact->>'sessionId',
            shared     = v_shared,
            transient  = NOT v_shared,
            tags       = v_tags,
            updated_at = now(),
            etag       = f.etag + 1
        WHERE f.scope_key = v_scope_key
          AND f.deleted_at IS NULL
          AND f.etag = p_if_match
        RETURNING f.etag INTO v_etag;
    END IF;

    IF v_etag IS NOT NULL THEN
        RETURN QUERY SELECT TRUE, v_etag;
    ELSE
        RETURN QUERY SELECT FALSE,
            (SELECT c.etag FROM "{{SCHEMA}}".facts c WHERE c.scope_key = v_scope_key AND c.deleted_at IS NULL);
    END IF;
END $$;
