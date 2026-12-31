/**
 * Frozen catalog publication of `sessions.tools_sandbox`: Off for the cluster by
 * default, and each person may turn it on for their own new sessions.
 *
 * `cms_feature_enabled` returns the stored setting for one person, so that session
 * creation can ask in its own statement. NULL: the flag has no definition. It does not
 * know `alwaysOn`: that is decided in the code (`isAlwaysOn`), before this answer counts.
 */
export function toolsSandboxFlagMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
-- 0123_tools_sandbox_flag
SET LOCAL lock_timeout = '5s';

INSERT INTO ${s}.feature_flags (feature_key, display_name, description, default_enabled, default_allow_user_override, required_capability)
VALUES ('sessions.tools_sandbox', 'Tool sandboxes',
        'Choose a sandbox for the tools of a new session. While this is off, new sessions run their tools on the Worker and no sandbox choice is shown. Sandboxes that you already have keep working.',
        false, true, NULL)
ON CONFLICT (feature_key) DO NOTHING;
INSERT INTO ${s}.feature_flag_settings (feature_key, scope, user_id, enabled, allow_user_override, revision, updated_by)
SELECT feature_key, 'cluster', NULL, false, true, revision, 'migration:0123'
FROM ${s}.feature_flags WHERE feature_key = 'sessions.tools_sandbox'
ON CONFLICT (feature_key) WHERE scope = 'cluster' DO NOTHING;

CREATE OR REPLACE FUNCTION ${s}.cms_feature_enabled(p_key TEXT, p_provider TEXT, p_subject TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN COALESCE(c.allow_user_override, f.default_allow_user_override)
                THEN COALESCE(u.enabled, c.enabled, f.default_enabled)
                ELSE COALESCE(c.enabled, f.default_enabled) END
      FROM ${s}.feature_flags f
      LEFT JOIN ${s}.feature_flag_settings c ON c.feature_key = f.feature_key AND c.scope = 'cluster'
      LEFT JOIN ${s}.feature_flag_settings u ON u.feature_key = f.feature_key AND u.scope = 'user'
            AND u.user_id = (SELECT p.user_id FROM ${s}.users p WHERE p.provider = p_provider AND p.subject = p_subject)
     WHERE f.feature_key = p_key;
$$;
`;
}
