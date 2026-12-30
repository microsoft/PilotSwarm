/**
 * A sandbox is over when its delete has begun, or when its session can never run a turn again (`over_at`), and its last pod is
 * gone. In the same transaction, one entry of the scope `sandbox` goes into the cleanup queue, and the Cleanup run then releases
 * the sandbox at its provider. A trigger, because many statements delete a sandbox. None of them takes it back.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxOver.tla OverTrigger
export function toolsSandboxOverMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
-- 0124_tools_sandbox_over
SET LOCAL lock_timeout = '5s';

ALTER TABLE ${s}.tools_sandboxes ADD COLUMN IF NOT EXISTS over_at TIMESTAMPTZ;

ALTER TABLE ${s}.tools_sandbox_cleanup
    DROP CONSTRAINT IF EXISTS tools_sandbox_cleanup_scope_check,
    DROP CONSTRAINT IF EXISTS tools_sandbox_cleanup_check,
    ADD CONSTRAINT tools_sandbox_cleanup_scope_check CHECK (scope IN ('session', 'resource', 'workspace', 'sandbox')),
    ADD CONSTRAINT tools_sandbox_cleanup_check CHECK (
        (scope = 'session' AND session_id IS NOT NULL AND lifetime_id IS NOT NULL AND provider_id IS NOT NULL)
        OR (scope = 'resource' AND allocation_id IS NOT NULL AND provider_id IS NOT NULL)
        OR (scope = 'workspace')
        OR (scope = 'sandbox' AND provider_id IS NOT NULL)
    );

CREATE UNIQUE INDEX IF NOT EXISTS idx_tools_sandbox_cleanup_sandbox_unique
    ON ${s}.tools_sandbox_cleanup (sandbox_id)
    WHERE scope = 'sandbox';

-- Each pass looks here for the sandboxes of ended sessions. Those that are over already are not in it.
CREATE INDEX IF NOT EXISTS idx_tools_sandboxes_can_start_again
    ON ${s}.tools_sandboxes (provider_id)
    WHERE lifetime = 'dedicated' AND compute_state = 'stopped' AND over_at IS NULL;

-- The sandbox is over, or is being deleted and has no pod any more. The folders and the members can still need time.
CREATE OR REPLACE FUNCTION ${s}.cms_tools_sandbox_on_over()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO ${s}.tools_sandbox_cleanup (scope, sandbox_id, provider_id, release_payload)
    SELECT 'sandbox', sb.sandbox_id, sb.provider_id, jsonb_build_object('sandbox', jsonb_build_object(
        'sandboxId', sb.sandbox_id,
        'providerId', sb.provider_id,
        'profileId', sb.profile_id,
        'profileRevision', sb.profile_revision,
        'ownerId', sb.owner_id,
        'lifetime', sb.lifetime
    ))
      FROM ${s}.tools_sandboxes sb
     WHERE sb.sandbox_id = NEW.sandbox_id
       AND (sb.over_at IS NOT NULL OR sb.compute_state IN ('deleting', 'deleted'))
       AND (sb.allocation_id IS NULL OR EXISTS (
            SELECT 1 FROM ${s}.tools_sandbox_cleanup pod
             WHERE pod.sandbox_id = sb.sandbox_id AND pod.allocation_id = sb.allocation_id AND pod.scope = 'resource' AND pod.status = 'completed'))
    ON CONFLICT (sandbox_id) WHERE scope = 'sandbox' DO NOTHING;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_tools_sandbox_over ON ${s}.tools_sandboxes;
CREATE TRIGGER trg_tools_sandbox_over
    AFTER UPDATE OF compute_state, over_at ON ${s}.tools_sandboxes
    FOR EACH ROW
    WHEN (NEW.compute_state IN ('deleting', 'deleted') OR NEW.over_at IS NOT NULL)
    EXECUTE FUNCTION ${s}.cms_tools_sandbox_on_over();

DROP TRIGGER IF EXISTS trg_tools_sandbox_pod_gone ON ${s}.tools_sandbox_cleanup;
CREATE TRIGGER trg_tools_sandbox_pod_gone
    AFTER UPDATE OF status ON ${s}.tools_sandbox_cleanup
    FOR EACH ROW
    WHEN (NEW.scope = 'resource' AND NEW.status = 'completed')
    EXECUTE FUNCTION ${s}.cms_tools_sandbox_on_over();

ALTER TABLE ${s}.system_workflow_control
    ADD COLUMN IF NOT EXISTS last_sweep_at TIMESTAMPTZ;
`;
}
