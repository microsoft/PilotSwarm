/**
 * Migration 0116 — the published identity eligibility of named agents.
 *
 * At most one row (id 1): the last snapshot a worker computed when it loaded its agents
 * ({ schema, catalogHash, workerVersion, computedAt, agents }). Each write replaces the whole document, so a reader
 * never mixes two catalogs; the last writer wins and every worker re-checks when it binds an agent. The portal reads it
 * for the new-session picker and its create check, and treats a missing row or a snapshot in another format as "not
 * eligible". It holds agent names and results only.
 */
export function identityEligibilityMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE ${s}.identity_eligibility (
    id         SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    snapshot   JSONB NOT NULL,
    written_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
}
