/**
 * Migration 0112 — the operator's emergency stop of user tokens (Run-as-me).
 *
 * One row (id 1): while `stopped` is true no user token is handed over, released or sent, and workers abort the
 * calls made as users that are in flight. `generation` moves on with every change, so a worker acts once per stop.
 * The row names who changed it, when and why (at most 200 characters). Seeded not stopped. Only the token store
 * writes it. Like the generation tables of 0110, the row holds no token and is not under the release fence.
 *
 * Every statement is idempotent.
 */
export function identityTokenStopMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.identity_token_stop (
    id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    stopped             BOOLEAN NOT NULL DEFAULT false,
    generation          BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
    changed_by_provider TEXT,
    changed_by_subject  TEXT,
    reason              TEXT CHECK (reason IS NULL OR char_length(reason) <= 200),
    changed_at          TIMESTAMPTZ
);

INSERT INTO ${s}.identity_token_stop (id, stopped, generation) VALUES (1, false, 0)
    ON CONFLICT (id) DO NOTHING;
`;
}
