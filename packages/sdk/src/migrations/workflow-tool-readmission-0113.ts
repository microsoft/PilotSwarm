export function workflowToolReadmissionMigration(schema: string): string {
    const s = `"${schema.replaceAll('"', '""')}"`;
    return `
ALTER TABLE ${s}.workflow_runs
    ADD COLUMN IF NOT EXISTS tool_pause JSONB,
    ADD COLUMN IF NOT EXISTS tool_budget INTERVAL,
    ADD COLUMN IF NOT EXISTS tool_audit JSONB NOT NULL DEFAULT '[]';
ALTER TABLE ${s}.workflow_node_executions
    ADD COLUMN IF NOT EXISTS tool_change TEXT,
    ADD COLUMN IF NOT EXISTS tool_notice_sent BOOLEAN NOT NULL DEFAULT FALSE;
`;
}
