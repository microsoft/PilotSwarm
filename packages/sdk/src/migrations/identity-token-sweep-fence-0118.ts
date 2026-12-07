/**
 * Migration 0118 — only a sweep that can see the token rows marks a revoke swept.
 *
 * Under the 0117 release fence, an older build's revoke sweep deletes nothing
 * (row security hides every token row from it), but it still advanced
 * swept_seq on the unfenced owner-generation table, so the owner saw
 * "revoked" while encrypted rows remained. A trigger now keeps swept_seq and
 * swept_at unchanged unless the writer could see the fenced rows: it carries
 * this release's epoch, or row security does not apply to its login. The
 * rows still stop being served at once (the revoke moved a generation); they
 * are removed by this release's next sweep or by expiry.
 *
 * The table is locked NOWAIT first; the migrator retries while token traffic
 * holds it. Every statement is idempotent.
 */
const SETTING = "pilotswarm.identity_epoch";

export function identityTokenSweepFenceMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const fenced = `${schema.replace(/"/g, '""').replace(/'/g, "''")}`;
    return `
LOCK TABLE ${s}.identity_token_owner_generations IN SHARE ROW EXCLUSIVE MODE NOWAIT;

CREATE OR REPLACE FUNCTION ${s}.cms_identity_token_sweep_fence()
RETURNS TRIGGER AS $$
BEGIN
    IF current_setting('${SETTING}', true) IS DISTINCT FROM '1'
       AND row_security_active(format('%I.%I', '${fenced}', 'identity_token_cache')::regclass) THEN
        IF TG_OP = 'INSERT' THEN
            NEW.swept_seq := 0;
            NEW.swept_at := NULL;
        ELSE
            NEW.swept_seq := OLD.swept_seq;
            NEW.swept_at := OLD.swept_at;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS cms_identity_token_sweep_fence ON ${s}.identity_token_owner_generations;
CREATE TRIGGER cms_identity_token_sweep_fence
    BEFORE INSERT OR UPDATE ON ${s}.identity_token_owner_generations
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_identity_token_sweep_fence();
`;
}
