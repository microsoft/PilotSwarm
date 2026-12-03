/**
 * WO-SEC-16 test helper: run a facts store as a runtime role.
 *
 * With the identity flag on (or on a store that has held identity data), PgFactStore.initialize
 * refuses a role that owns the identity control tables or is a member of the owner / maintenance
 * role (IDENTITY_RUNTIME_ROLE_PRIVILEGED). A superuser is a member of every role, so tests that
 * connect as the database superuser migrate the facts schema as that owner first and then open
 * the store as a LOGIN role that is a member of pilotswarm_identity_runtime only.
 *
 * Before WO-SEC-16 there is no pilotswarm_identity_runtime role: `runtimeFactsUrl` then answers the
 * owner's URL unchanged (the behavior those builds expect).
 */

export const RUNTIME_ROLE = "pilotswarm_identity_runtime";

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;
const login = `ps_test_rt_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let created = false;

/** `url` with `role` as the user and no password (trust / password-less auth assumed for test roles). */
export function urlAs(role, url) {
    const u = new URL(url);
    u.username = role;
    u.password = "";
    return u.toString();
}

/**
 * Migrate `factsSchema` as the owner on `pool`, then answer a URL for a LOGIN role that is a
 * member of pilotswarm_identity_runtime and may read the CMS schema(s). Answers `url` when the
 * runtime role does not exist (builds before WO-SEC-16).
 */
export async function runtimeFactsUrl(pool, url, factsSchema, cmsSchemas = []) {
    const { rows } = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [RUNTIME_ROLE]);
    if (rows.length === 0) return url;
    const { runFactsMigrations } = await import("../../dist/facts-migrator.js");
    await runFactsMigrations(pool, factsSchema);
    if (!created) {
        await pool.query(`CREATE ROLE ${quote(login)} LOGIN`).catch((e) => {
            if (e?.code !== "42710") throw e;
        });
        await pool.query(`GRANT ${quote(RUNTIME_ROLE)} TO ${quote(login)}`);
        created = true;
    }
    for (const cms of [].concat(cmsSchemas).filter(Boolean)) {
        await pool.query(`GRANT USAGE ON SCHEMA ${quote(cms)} TO ${quote(login)}`);
        await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${quote(cms)} TO ${quote(login)}`);
    }
    return urlAs(login, url);
}

/** Drop the LOGIN role created by runtimeFactsUrl (its grants included). */
export async function dropRuntimeLogin(pool) {
    if (!created) return;
    await pool.query(`DROP OWNED BY ${quote(login)} CASCADE`).catch(() => {});
    await pool.query(`DROP ROLE IF EXISTS ${quote(login)}`).catch(() => {});
    created = false;
}
