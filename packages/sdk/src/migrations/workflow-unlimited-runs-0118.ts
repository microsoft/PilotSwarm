/**
 * Migration 0118 — Unlimited Workflow runs: retention counter, durable per-node ordinal floors,
 * re-run freeze flag, unlinked predecessor provenance, and concurrent foreign-key indexes.
 *
 * Uses `steps` (individually autocommitted, idempotent statements) so:
 *   1. Step 0 adds the columns and `CHECK (pruned_executions >= 0) NOT VALID` under a bounded 5 s
 *      lock_timeout and commits immediately, releasing ACCESS EXCLUSIVE without a table scan.
 *   2. Step 1 runs `VALIDATE CONSTRAINT` in a separate transaction under SHARE UPDATE EXCLUSIVE.
 *   3. Steps 2–5 drop any invalid leftover index (`NOT i.indisvalid`) under a 5 s lock_timeout
 *      before building each FK index `CONCURRENTLY IF NOT EXISTS`.
 */
export function workflowUnlimitedRunsMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    const name = schema.replace(/'/g, "''");
    const dropInvalidIndex = (indexName: string, tag: string) => `
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $${tag}$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = '${name}'
          AND c.relname = '${indexName}'
          AND NOT i.indisvalid
    ) THEN
        EXECUTE format('DROP INDEX %I.%I', '${name}', '${indexName}');
    END IF;
END
$${tag}$;
COMMIT;
`;
    return [
        `
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ${s}.workflow_runs
    ADD COLUMN IF NOT EXISTS pruned_executions BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pruned_ordinal_floors TEXT NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS rerun_frozen BOOLEAN NOT NULL DEFAULT FALSE;

DO $pruned_check$
DECLARE
    v_table regclass := to_regclass(format('%I.%I', '${name}', 'workflow_runs'));
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
        WHERE c.conrelid = v_table AND c.conname = 'workflow_runs_pruned_executions_check'
    ) THEN
        ALTER TABLE ${s}.workflow_runs
            ADD CONSTRAINT workflow_runs_pruned_executions_check
            CHECK (pruned_executions >= 0) NOT VALID;
    END IF;
END
$pruned_check$;

ALTER TABLE ${s}.workflow_node_executions
    ADD COLUMN IF NOT EXISTS unlinked_predecessor_id TEXT;
COMMIT;
`,
        `
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ${s}.workflow_runs VALIDATE CONSTRAINT workflow_runs_pruned_executions_check;
COMMIT;
`,
        dropInvalidIndex("workflow_node_executions_by_predecessor", "wf_pred_idx"),
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_node_executions_by_predecessor
    ON ${s}.workflow_node_executions (predecessor_id)
    WHERE predecessor_id IS NOT NULL;
`,
        dropInvalidIndex("workflow_test_interceptions_by_node", "wf_int_node_idx"),
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_test_interceptions_by_node
    ON ${s}.workflow_test_interceptions (node_execution_id);
`,
    ];
}
