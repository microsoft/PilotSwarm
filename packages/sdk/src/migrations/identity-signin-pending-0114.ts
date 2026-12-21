/**
 * Migration 0114 — a deferred sign-in is answered later.
 *
 * A deferred call does not wait for the owner: the request stays open for hours, and the owner's answer is taken
 * by the next call. The handoff must therefore outlive the 2-minute bound of 0113. It still ends no later than its
 * request, and the portal never writes one past the token's stored lifetime. The new bound is 24 hours.
 */
export function identitySigninPendingMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lit = schema.replace(/'/g, "''");
    const handoffsLit = `${s}.identity_token_handoffs`.replace(/'/g, "''");
    // Only this table's constraints are decompiled (MATERIALIZED keeps the filter first): pg_get_constraintdef on
    // another schema's constraint fails while a concurrent DROP removes it ("could not open relation with OID").
    return `
DO $$
DECLARE c record;
BEGIN
    FOR c IN
        WITH mine AS MATERIALIZED (
            SELECT con.oid, con.conname
              FROM pg_constraint con
             WHERE con.conrelid = to_regclass('${handoffsLit}') AND con.contype = 'c'
        )
        SELECT mine.conname FROM mine
         WHERE pg_get_constraintdef(mine.oid) LIKE '%expires_at <= (created_at +%'
    LOOP
        EXECUTE format('ALTER TABLE %I.identity_token_handoffs DROP CONSTRAINT %I', '${lit}', c.conname);
    END LOOP;
END $$;

ALTER TABLE ${s}.identity_token_handoffs
    ADD CONSTRAINT identity_token_handoffs_ttl_check CHECK (expires_at <= created_at + interval '24 hours');
`;
}
