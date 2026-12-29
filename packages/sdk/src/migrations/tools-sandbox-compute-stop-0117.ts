/**
 * CMS Migration 0117 — ToolsSandbox non-destructive compute stop
 * (`running -> stopping -> stopped`, `allocation_id = NULL`).
 *
 * Adds:
 *   1. `'stopping'` to `tools_sandboxes.compute_state` check constraint
 *      (NOT VALID + VALIDATE CONSTRAINT under lock_timeout).
 *   2. `last_activity_at` and `last_stopped_at` on `tools_sandboxes` for
 *      database-clock idle timeout measurement and audit.
 *   3. `stopped_notice_pending` on `session_sandbox_bindings` so the model
 *      receives a one-line notice once on the first call after compute restarts.
 *   4. Partial index `idx_tools_sandboxes_running_activity` for idle sweeps.
 *
 * Live-traffic-safe, idempotent, provider-neutral. Never modifies 0115.
 */
function qId(name: string): string {
    return `"${String(name).replace(/"/g, '""')}"`;
}

export function migration_0117_tools_sandbox_compute_stop(schema: string): string {
    const s = qId(schema);
    return `
SET LOCAL lock_timeout = '5s';

-- MG-M2 / OB5-m1: Acquire table locks in strict global order (sessions -> tools_sandboxes ->
-- session_sandbox_bindings -> managed_tool_calls) before any ALTER/INDEX/TRIGGER DDL so
-- concurrent soft deletes, turn starts, and observer claims never deadlock (40P01) or
-- upgrade SHARE -> ACCESS EXCLUSIVE on managed_tool_calls mid-migration.
LOCK TABLE ${s}.sessions, ${s}.tools_sandboxes, ${s}.session_sandbox_bindings, ${s}.managed_tool_calls IN ACCESS EXCLUSIVE MODE;

-- 1. Extend tools_sandboxes.compute_state check constraint with 'stopping'.
DO $$
DECLARE
    v_conname TEXT;
BEGIN
    SELECT c.conname INTO v_conname
      FROM pg_constraint c
     WHERE c.conrelid = '${schema}.tools_sandboxes'::regclass
       AND c.contype = 'c'
       AND (
           c.conname = 'tools_sandboxes_compute_state_check'
           OR (
               pg_get_constraintdef(c.oid) LIKE '%compute_state%'
               AND pg_get_constraintdef(c.oid) LIKE '%preparing%'
               AND pg_get_constraintdef(c.oid) LIKE '%deleted%'
           )
       )
       AND pg_get_constraintdef(c.oid) NOT LIKE '%stopping%'
     LIMIT 1;
    IF v_conname IS NOT NULL THEN
        EXECUTE format('ALTER TABLE ${s}.tools_sandboxes DROP CONSTRAINT %I', v_conname);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = '${schema}.tools_sandboxes'::regclass
           AND c.contype = 'c'
           AND pg_get_constraintdef(c.oid) LIKE '%compute_state%'
           AND pg_get_constraintdef(c.oid) LIKE '%stopping%'
    ) THEN
        ALTER TABLE ${s}.tools_sandboxes
            ADD CONSTRAINT tools_sandboxes_compute_state_check
            CHECK (compute_state IN (
                'preparing', 'stopped', 'starting', 'running', 'stopping',
                'deleting', 'deleted'
            )) NOT VALID;
    END IF;
END
$$;

ALTER TABLE ${s}.tools_sandboxes
    VALIDATE CONSTRAINT tools_sandboxes_compute_state_check;

-- 2. Activity, stop timestamps & pinned profile snapshot on tools_sandboxes.
ALTER TABLE ${s}.tools_sandboxes
    ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_stopped_at  TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS profile_snapshot JSONB;

-- 3. One-time restart notice flag on session_sandbox_bindings.
ALTER TABLE ${s}.session_sandbox_bindings
    ADD COLUMN IF NOT EXISTS stopped_notice_pending BOOLEAN NOT NULL DEFAULT FALSE;

-- 4. Partial index for idle-compute sweeps over running managed sandboxes.
CREATE INDEX IF NOT EXISTS idx_tools_sandboxes_running_activity
    ON ${s}.tools_sandboxes (provider_id, COALESCE(last_activity_at, updated_at))
    WHERE compute_state = 'running' AND allocation_id IS NOT NULL;

-- 4b (D3-m2): Bounded O(1) index-only backwards scan for MAX(updated_at) per sandbox in idle sweeps.
CREATE INDEX IF NOT EXISTS idx_managed_tool_calls_sandbox_updated_at
    ON ${s}.managed_tool_calls (sandbox_id, updated_at DESC);

-- 5. JX-1 background job-exit observer rate-limit timestamp & partial index,
--    plus E19 workspace-preservation visibility flag on deleted sandboxes.
ALTER TABLE ${s}.managed_tool_calls
    ADD COLUMN IF NOT EXISTS job_observed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_managed_tool_calls_observe_due
    ON ${s}.managed_tool_calls (sandbox_id, COALESCE(job_observed_at, updated_at))
    WHERE status = 'completed' AND execution_class = 'write' AND job_tree_state <> 'exited';

ALTER TABLE ${s}.tools_sandboxes
    ADD COLUMN IF NOT EXISTS files_preserved BOOLEAN NOT NULL DEFAULT FALSE;
`;
}
