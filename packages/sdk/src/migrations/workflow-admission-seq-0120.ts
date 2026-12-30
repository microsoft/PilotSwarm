/**
 * Migration 0120 — Monotonic sequence-backed `admission_seq` on `workflow_node_executions`
 * so unlimited-run retention windows and prune ordering do not depend on wall-clock `entered_at`.
 *
 * Uses `steps` (individually autocommitted, idempotent statements) so:
 *   1. Step 0 creates `<schema>.workflow_node_admission_seq`, adds nullable `admission_seq BIGINT`
 *      with NO default (metadata-only, no table rewrite; pre-0120 rows stay NULL), and then sets
 *      the column default to `nextval(...)` for future inserts under a 5 s `lock_timeout`.
 *   2. Step 1 drops any invalid leftover index (`NOT i.indisvalid`) under a 5 s `lock_timeout`.
 *   3. Step 2 builds `workflow_node_executions_by_run_admission (run_id, admission_seq DESC NULLS LAST)`
 *      `CONCURRENTLY IF NOT EXISTS`.
 */
export function workflowAdmissionSeqMigration(schema: string): string[] {
    const s = `"${schema.replace(/"/g, "\"\"")}"`;
    const name = schema.replace(/'/g, "''");
    const seqRegclassLiteral = `${s}.workflow_node_admission_seq`.replace(/'/g, "''");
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

CREATE SEQUENCE IF NOT EXISTS ${s}.workflow_node_admission_seq;

ALTER TABLE ${s}.workflow_node_executions
    ADD COLUMN IF NOT EXISTS admission_seq BIGINT;

ALTER TABLE ${s}.workflow_node_executions
    ALTER COLUMN admission_seq SET DEFAULT nextval('${seqRegclassLiteral}'::regclass);

ALTER SEQUENCE ${s}.workflow_node_admission_seq
    OWNED BY ${s}.workflow_node_executions.admission_seq;
COMMIT;
`,
        dropInvalidIndex("workflow_node_executions_by_run_admission", "wf_run_adm_idx"),
        `
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflow_node_executions_by_run_admission
    ON ${s}.workflow_node_executions (run_id, admission_seq DESC NULLS LAST);
`,
    ];
}
