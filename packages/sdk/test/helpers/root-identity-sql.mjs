/**
 * For tests that insert a root session with raw SQL. The database takes a root's identity from two transaction-local
 * settings that name the session, never from the row's own columns. Use it as the FROM item of INSERT ... SELECT:
 *   INSERT INTO sessions (session_id, model) SELECT $1, $2 FROM ${defaultRootIdentity("$1")}
 */
export function defaultRootIdentity(sessionIdSql) {
    return `(SELECT set_config('pilotswarm.identity_id', 'default' || chr(31) || ${sessionIdSql}::text, true),
                    set_config('pilotswarm.identity_binding', ${sessionIdSql}::text || chr(31) || 'ambient', true)) AS root_identity`;
}
