-- Missing data yields SQL NULL, which an ordinary inequality silently skips.
CREATE OR REPLACE FUNCTION "{{SCHEMA}}".embed_response_data_count(p_resp JSONB) RETURNS INT
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    j JSONB;
BEGIN
    IF NOT coalesce((p_resp->>'ok')::boolean, false) THEN
        RETURN -1;
    END IF;
    IF coalesce(CASE WHEN (p_resp->>'status') ~ '^\d+$' THEN (p_resp->>'status')::int ELSE 0 END, 0) NOT BETWEEN 200 AND 299 THEN
        RETURN -1;
    END IF;
    j := (p_resp->>'body')::jsonb;
    IF jsonb_typeof(j->'data') IS DISTINCT FROM 'array' THEN
        RETURN -2;
    END IF;
    RETURN jsonb_array_length(j->'data');
EXCEPTION WHEN OTHERS THEN
    RETURN -2;
END $$;
