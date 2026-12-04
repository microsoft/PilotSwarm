/**
 * Copilot SDK 2 rollout.
 *
 * - The session's Copilot SDK claim: which SDK major (1 or 2) runs the
 *   transcript generation `copilot_sdk_epoch`. Set once per generation by
 *   `claimSessionCopilotSdk`; its own columns, so no older writer of
 *   `creation_config` can erase it. NULL: no claim, which means SDK 1.
 * - Frozen catalog publication of `copilot.sdk_v2`: Off for the cluster, and
 *   each person may turn it on for their own new sessions.
 */
export function copilotSdkV2FlagMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS copilot_sdk SMALLINT;
ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS copilot_sdk_epoch INTEGER;
DO $$ BEGIN
    ALTER TABLE ${s}.sessions ADD CONSTRAINT sessions_copilot_sdk_claim_check
        CHECK ((copilot_sdk IS NULL AND copilot_sdk_epoch IS NULL)
            OR (copilot_sdk IS NOT NULL AND copilot_sdk_epoch IS NOT NULL
                AND copilot_sdk IN (1, 2) AND copilot_sdk_epoch >= 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
INSERT INTO ${s}.feature_flags (feature_key, display_name, description, default_enabled, default_allow_user_override, required_capability)
VALUES ('copilot.sdk_v2', 'Copilot SDK 2',
        'Run new sessions on the Copilot SDK 2.x runtime instead of 1.x. A session keeps the SDK it was created on, so turning this off changes only new sessions. Takes effect only where the operator sets the worker setting PILOTSWARM_COPILOT_SDK_V2 to flag (default off).',
        false, true, 'copilot.sdk_v2')
ON CONFLICT (feature_key) DO NOTHING;
INSERT INTO ${s}.feature_flag_settings (feature_key, scope, user_id, enabled, allow_user_override, revision, updated_by)
SELECT feature_key, 'cluster', NULL, false, true, revision, 'migration:0106'
FROM ${s}.feature_flags WHERE feature_key = 'copilot.sdk_v2'
ON CONFLICT (feature_key) WHERE scope = 'cluster' DO NOTHING;
`;
}
