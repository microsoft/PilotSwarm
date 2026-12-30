/**
 * Migration 0122 — Monotonic `run_generation` column on `system_workflow_control`
 * so `tools_sandbox_cleanup_ensure` builds start keys from a lock-serialized counter
 * (`tools-sandbox-cleanup:<lifetime>:<generation>`) instead of a clock-ordered run.
 *
 * Uses `steps` (individually autocommitted, idempotent statements) under a 5 s
 * `lock_timeout`: Step 1 adds `run_generation BIGINT NOT NULL DEFAULT 0` and the
 * `NOT VALID` non-negative CHECK constraint; Step 2 validates the constraint under
 * `SHARE UPDATE EXCLUSIVE`.
 */
export function toolsSandboxCleanupRunGenerationMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    const name = schema.replace(/'/g, "''");
    return [
        // Step 1: Add monotonic run_generation column (default 0) and NOT VALID non-negative check.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ${s}.system_workflow_control
    ADD COLUMN IF NOT EXISTS run_generation BIGINT NOT NULL DEFAULT 0;

DO $syswf_gen$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'system_workflow_control'));
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'system_workflow_control_run_generation_check'
    ) THEN
        ALTER TABLE ${s}.system_workflow_control
            ADD CONSTRAINT system_workflow_control_run_generation_check
            CHECK (run_generation >= 0) NOT VALID;
    END IF;
END
$syswf_gen$;

COMMIT;
`,
        // Step 2: Validate system_workflow_control_run_generation_check under SHARE UPDATE EXCLUSIVE.
        `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $validate_syswf_gen$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'system_workflow_control'));
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint c
         WHERE c.conrelid = v_table
           AND c.conname = 'system_workflow_control_run_generation_check'
           AND NOT c.convalidated
    ) THEN
        ALTER TABLE ${s}.system_workflow_control
            VALIDATE CONSTRAINT system_workflow_control_run_generation_check;
    END IF;
END
$validate_syswf_gen$;
COMMIT;
`,
    ];
}
