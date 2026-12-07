/**
 * Migration 0117 — Run-as-me token rows are served only to this release.
 *
 * The 0115 writer epoch refuses inserts from an older build, but an older
 * build could still read a live cached token, renew it, or keep using a lease
 * it took before the upgrade (an old pod during a rollout, or a rollback).
 * Request, handoff, cache and waiting rows are now under forced row security:
 * a connection sees or writes them only after it sets
 * pilotswarm.identity_epoch to this release's value, which the session catalog
 * does on every connection it opens. An older build sets nothing, so it finds
 * no cached token, no request and no handoff, and every token write it tries
 * is refused.
 *
 * Every tree generation is bumped once, so a lease taken before this
 * migration is no longer current under any build: each Run-as-me tree asks
 * its owner to approve once more. The generation tables stay outside the
 * fence, so a revoke from an older build still invalidates a tree.
 *
 * The soft-delete trigger runs with the epoch set, so a session delete from
 * an older build still removes the tree's token rows. Hard-delete cascades are
 * referential actions, which row security does not filter.
 *
 * The tables are locked NOWAIT, in one statement, before any change; the
 * migrator retries while token traffic holds one of them. Every statement is
 * idempotent.
 */
const SETTING = "pilotswarm.identity_epoch";

export function identityTokenReleaseFenceMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    // A later release that must fence this one out adds a migration that replaces the policies with its own value.
    const value = "'1'";
    const fenced = ["identity_token_requests", "identity_token_handoffs", "identity_token_cache", "identity_token_waiting"];
    const policies = fenced.map((table) => `
ALTER TABLE ${s}.${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.${table} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS identity_token_release_fence ON ${s}.${table};
CREATE POLICY identity_token_release_fence ON ${s}.${table} FOR ALL
    USING (current_setting('${SETTING}', true) = ${value})
    WITH CHECK (current_setting('${SETTING}', true) = ${value});`).join("\n");
    return `
LOCK TABLE ${s}.identity_token_generations, ${s}.identity_token_cache, ${s}.identity_token_handoffs,
    ${s}.identity_token_requests, ${s}.identity_token_waiting IN ACCESS EXCLUSIVE MODE NOWAIT;
${policies}

-- A lease or cached row from before the fence is never current again.
UPDATE ${s}.identity_token_generations SET generation = generation + 1, updated_at = now();
INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
    SELECT x.session_id, 1, now() FROM ${s}.sessions x
     WHERE x.identity_mode = 'user' AND x.root_session_id = x.session_id AND x.deleted_at IS NULL
    ON CONFLICT (root_session_id) DO NOTHING;

-- The 0113 soft-delete cleanup, run with the release epoch so any build's session delete clears the tree.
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
    DELETE FROM ${s}.identity_token_waiting WHERE root_session_id = NEW.session_id OR session_id = NEW.session_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET ${SETTING} = ${value};
`;
}
