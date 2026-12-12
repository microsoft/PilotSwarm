/**
 * Migration 0107 — a deferred sign-in is answered later.
 *
 * A deferred call does not wait for the owner: the request stays open for hours, and the owner's answer is taken
 * by the next call. The handoff must therefore outlive the 2-minute bound of 0106. It still ends no later than its
 * request, and the portal never writes one past the token's stored lifetime. The new bound is 24 hours.
 */
export function identitySigninPendingMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const lit = schema.replace(/'/g, "''");
    return `
DO $$
DECLARE c record;
BEGIN
    FOR c IN
        SELECT con.conname
          FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
          JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
         WHERE nsp.nspname = '${lit}' AND rel.relname = 'identity_token_handoffs' AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) LIKE '%expires_at <= (created_at +%'
    LOOP
        EXECUTE format('ALTER TABLE %I.identity_token_handoffs DROP CONSTRAINT %I', '${lit}', c.conname);
    END LOOP;
END $$;

ALTER TABLE ${s}.identity_token_handoffs
    ADD CONSTRAINT identity_token_handoffs_ttl_check CHECK (expires_at <= created_at + interval '24 hours');
`;
}
