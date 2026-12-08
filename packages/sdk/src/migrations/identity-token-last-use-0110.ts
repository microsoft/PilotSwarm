/**
 * Migration 0110 — when a stored user token was last used.
 *
 * The owner's "Connected sessions" view shows when each tree last used its
 * stored token. The broker's stored-token read stamps the column; nothing else
 * writes it. Holds a time only, never token material.
 *
 * Every statement is idempotent.
 */
export function identityTokenLastUseMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.identity_tokens ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_identity_tokens_owner ON ${s}.identity_tokens (owner_provider, owner_subject);
`;
}
