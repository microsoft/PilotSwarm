/**
 * Migration 0109 — token approval lifecycle (approval lifecycle).
 *
 * - identity_token_generations: one counter per identity tree. Revoke, cancel
 *   and delete bump it; a request, handoff or cache write from an older
 *   generation is refused, so in-flight approvals die with the revoke.
 * - Requests and handoffs record the generation they were made under.
 * - A handoff is keyed by its request id (one answer per request), never by
 *   (tree, resource, owner), so a handoff can only be taken by the request it
 *   answers. Existing handoffs are short-lived (2 minutes) and are dropped.
 * - Soft-deleting a tree root bumps its generation as well as removing rows.
 *
 * Every statement is idempotent.
 */
export function identityTokenLifecycleMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.identity_token_generations (
    root_session_id TEXT PRIMARY KEY REFERENCES ${s}.sessions(session_id) ON DELETE CASCADE,
    generation      BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE ${s}.identity_token_requests ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${s}.identity_token_handoffs ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0;

DELETE FROM ${s}.identity_token_handoffs;
ALTER TABLE ${s}.identity_token_handoffs DROP CONSTRAINT IF EXISTS identity_token_handoffs_pkey;
ALTER TABLE ${s}.identity_token_handoffs ADD CONSTRAINT identity_token_handoffs_pkey PRIMARY KEY (request_id);
CREATE INDEX IF NOT EXISTS idx_identity_token_handoffs_root ON ${s}.identity_token_handoffs (root_session_id);

CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_rows_on_delete()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
        VALUES (NEW.session_id, 1, now())
        ON CONFLICT (root_session_id) DO UPDATE
            SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now();
    DELETE FROM ${s}.identity_token_cache WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = NEW.session_id;
    DELETE FROM ${s}.identity_token_requests WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;
}
