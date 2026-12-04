/**
 * Migration 0112 — asynchronous revoke.
 *
 * A revoke is a marker, written at once; a background sweep removes the rows
 * later. Until the sweep has run, every read and write refuses a row made
 * before the marker:
 * - identity_token_owner_generations: one counter per owner. "Revoke all"
 *   bumps it, so every request, handoff and cache row of that owner made
 *   under an older value is refused, also on trees that have no cache row.
 *   revoke_seq counts every revoke (one tree or all); swept_seq is the last
 *   revoke the sweep has finished, so "revoking" is revoke_seq > swept_seq.
 * - Requests, handoffs and cache rows record the owner generation they were
 *   made under; cache rows also record their tree generation.
 *
 * Holds counters and times only, never token material. Every statement is
 * idempotent.
 */
export function identityTokenRevokeMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.identity_token_owner_generations (
    owner_provider  TEXT NOT NULL,
    owner_subject   TEXT NOT NULL,
    generation      BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    revoke_seq      BIGINT NOT NULL DEFAULT 0 CHECK (revoke_seq >= 0),
    swept_seq       BIGINT NOT NULL DEFAULT 0 CHECK (swept_seq >= 0),
    revoked_at      TIMESTAMPTZ,
    swept_at        TIMESTAMPTZ,
    PRIMARY KEY (owner_provider, owner_subject)
);
ALTER TABLE ${s}.identity_token_requests ADD COLUMN IF NOT EXISTS owner_generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${s}.identity_token_handoffs ADD COLUMN IF NOT EXISTS owner_generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${s}.identity_token_cache ADD COLUMN IF NOT EXISTS owner_generation BIGINT NOT NULL DEFAULT 0;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = '${schema.replace(/'/g, "''")}' AND table_name = 'identity_token_cache' AND column_name = 'generation'
    ) THEN
        ALTER TABLE ${s}.identity_token_cache ADD COLUMN generation BIGINT NOT NULL DEFAULT 0;
        UPDATE ${s}.identity_token_cache c SET generation = g.generation
          FROM ${s}.identity_token_generations g WHERE g.root_session_id = c.root_session_id;
    END IF;
END $$;
`;
}
