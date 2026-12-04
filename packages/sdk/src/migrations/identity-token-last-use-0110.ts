/**
 * Migration 0110 — when a cached user token was last used.
 *
 * The owner's "Connected sessions" view shows when each tree last used its
 * cached token. The broker's cache read stamps the column; nothing else
 * writes it. Holds a time only, never token material.
 *
 * Every statement is idempotent.
 */
export function identityTokenLastUseMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.identity_token_cache ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_identity_token_cache_owner ON ${s}.identity_token_cache (owner_provider, owner_subject);
`;
}
