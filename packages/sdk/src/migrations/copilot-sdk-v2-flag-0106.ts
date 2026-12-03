/**
 * Frozen catalog publication of `copilot.sdk_v2`: Off for the cluster by
 * default, and each person may turn it on for their own sessions.
 */
export function copilotSdkV2FlagMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
INSERT INTO ${s}.feature_flags (feature_key, display_name, description, default_enabled, default_allow_user_override, required_capability)
VALUES ('copilot.sdk_v2', 'Copilot SDK 2.0',
        'Run sessions on @microsoft/copilot-sdk 2.0 (protocol 4) with multi-tenant state isolation, per-session GitHub tokens, structured responses, terminal/idempotent/explicit tools, and v2 lifecycle hooks. Turn off to roll back immediately to @github/copilot-sdk 1.0.',
        false, true, NULL)
ON CONFLICT (feature_key) DO NOTHING;
INSERT INTO ${s}.feature_flag_settings (feature_key, scope, user_id, enabled, allow_user_override, revision, updated_by)
SELECT feature_key, 'cluster', NULL, false, true, revision, 'migration:0106'
FROM ${s}.feature_flags WHERE feature_key = 'copilot.sdk_v2'
ON CONFLICT (feature_key) WHERE scope = 'cluster' DO NOTHING;
`;
}
