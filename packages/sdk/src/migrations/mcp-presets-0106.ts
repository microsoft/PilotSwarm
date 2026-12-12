export function mcpPresetsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.mcp_preset_catalog (
    scope TEXT NOT NULL CHECK (scope IN ('user', 'shared')),
    owner_provider TEXT NOT NULL,
    owner_subject TEXT NOT NULL,
    revision BIGINT NOT NULL DEFAULT 0,
    presets JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(presets) = 'array'),
    PRIMARY KEY (scope, owner_provider, owner_subject),
    CHECK ((scope = 'shared' AND owner_provider = '' AND owner_subject = '')
        OR (scope = 'user' AND owner_provider <> '' AND owner_subject <> ''))
);
CREATE OR REPLACE FUNCTION ${s}.cms_mcp_presets_read(p_provider TEXT, p_subject TEXT) RETURNS JSONB
LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object(
        'shared', COALESCE((SELECT jsonb_build_object('revision', revision::text, 'presets', presets)
            FROM ${s}.mcp_preset_catalog WHERE scope = 'shared'), '{"revision":"0","presets":[]}'::jsonb),
        'user', COALESCE((SELECT jsonb_build_object('revision', revision::text, 'presets', presets)
            FROM ${s}.mcp_preset_catalog WHERE scope = 'user'
                AND owner_provider = p_provider AND owner_subject = p_subject), '{"revision":"0","presets":[]}'::jsonb));
$$;
CREATE OR REPLACE FUNCTION ${s}.cms_mcp_presets_write(p_provider TEXT, p_subject TEXT, p_admin BOOLEAN,
    p_scope TEXT, p_expected BIGINT, p_presets JSONB) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_provider TEXT; v_subject TEXT; v_revision BIGINT;
BEGIN
    IF COALESCE(p_provider, '') = '' OR COALESCE(p_subject, '') = ''
        OR (p_scope = 'shared' AND p_admin IS DISTINCT FROM TRUE) THEN
        RAISE EXCEPTION 'MCP_PRESET_FORBIDDEN: signed-in user or shared administrator required';
    END IF;
    IF p_scope NOT IN ('user', 'shared') OR p_scope IS NULL OR p_expected IS NULL OR p_expected < 0
        OR p_presets IS NULL OR jsonb_typeof(p_presets) <> 'array' OR jsonb_array_length(p_presets) > 50 THEN
        RAISE EXCEPTION 'MCP_PRESET_INVALID: invalid catalog update';
    END IF;
    v_provider := CASE WHEN p_scope = 'shared' THEN '' ELSE p_provider END;
    v_subject := CASE WHEN p_scope = 'shared' THEN '' ELSE p_subject END;
    INSERT INTO ${s}.mcp_preset_catalog(scope, owner_provider, owner_subject)
        VALUES (p_scope, v_provider, v_subject) ON CONFLICT DO NOTHING;
    UPDATE ${s}.mcp_preset_catalog SET presets = p_presets, revision = revision + 1
        WHERE scope = p_scope AND owner_provider = v_provider AND owner_subject = v_subject AND revision = p_expected
        RETURNING revision INTO v_revision;
    IF v_revision IS NULL THEN RAISE EXCEPTION 'MCP_PRESET_CONFLICT: stale catalog revision'; END IF;
    RETURN jsonb_build_object('revision', v_revision::text, 'presets', p_presets);
END;
$$;
`;
}
