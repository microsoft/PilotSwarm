/**
 * Migration 0111 — what a pending token request is for.
 *
 * The owner's approval queue lists every pending request of the signed-in
 * owner, from any tree, so the prompt can show the tool call (as a route
 * template) even when that session is not open. The broker writes a small
 * allowlisted object of plain strings; it never holds a token, a body, a
 * header, a session title or prompt text.
 *
 * Every statement is idempotent.
 */
export function identityTokenRequestContextMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
ALTER TABLE ${s}.identity_token_requests ADD COLUMN IF NOT EXISTS context JSONB;
CREATE INDEX IF NOT EXISTS idx_identity_token_requests_owner_pending
    ON ${s}.identity_token_requests (owner_provider, owner_subject) WHERE status = 'pending';
`;
}
