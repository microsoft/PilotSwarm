/**
 * The local test environment's reset (test/helpers/local-env.js): a test that changes only privileges (an ACL or a
 * default privilege) on its stores leaves the next test the stores as initialized. The reset reuses the stores only when
 * their fingerprint is unchanged, so the fingerprint must see every grant a test can make: on a table, a column, a
 * function, a sequence, the schema itself, and the schema's default privileges. Each case snapshots every privilege and
 * owner in the test's schemas right after initialization, makes one grant change, checks the snapshot moved, resets,
 * and requires the initialized privileges back.
 *
 * PostgreSQL runtime only (the HorizonDB facts store is not reused by the reset). Run:
 * npx vitest run test/local/test-env-reset.test.js
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { createTestEnv, DATABASE_URL, TEST_RUNTIME_PROVIDER } from "../helpers/local-env.js";

const TIMEOUT = 120_000;
let env = null;
let pool = null;

beforeAll(async () => {
    env = createTestEnv("env-reset");
    await env.ready();
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
});

afterAll(async () => {
    await pool?.end();
    await env?.cleanup();
});

/** Every owner and privilege in the test's schemas, by name (stable across a drop and a new initialization). */
async function privileges() {
    const schemas = [env.cmsSchema, env.factsSchema, env.duroxideSchema];
    const q = async (sql) => (await pool.query(sql, [schemas])).rows;
    return {
        schemas: await q(`SELECT nspname, nspowner::regrole::text AS owner, nspacl::text AS acl FROM pg_namespace
                           WHERE nspname = ANY($1::text[]) ORDER BY 1`),
        relations: await q(`SELECT n.nspname, c.relname, c.relkind::text, c.relowner::regrole::text AS owner, c.relacl::text AS acl
                              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                             WHERE n.nspname = ANY($1::text[]) AND (c.relacl IS NOT NULL OR c.relkind IN ('r', 'p', 'S', 'v', 'm'))
                             ORDER BY 1, 2`),
        columns: await q(`SELECT n.nspname, c.relname, a.attname, a.attacl::text AS acl
                            FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                           WHERE n.nspname = ANY($1::text[]) AND a.attacl IS NOT NULL ORDER BY 1, 2, 3`),
        functions: await q(`SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.proowner::regrole::text AS owner,
                                   p.proacl::text AS acl
                              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                             WHERE n.nspname = ANY($1::text[]) ORDER BY 1, 2, 3`),
        defaults: await q(`SELECT n.nspname, d.defaclobjtype::text AS type, d.defaclrole::regrole::text AS role, d.defaclacl::text AS acl
                             FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
                            WHERE n.nspname = ANY($1::text[]) ORDER BY 1, 2, 3`),
    };
}

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

describe.skipIf(TEST_RUNTIME_PROVIDER !== "postgres")("test environment reset: a grant-only change never leaks into the next test", () => {
    const CHANGES = [
        ["a table grant", () => `GRANT SELECT, INSERT ON ${q(env.cmsSchema)}.sessions TO PUBLIC`],
        ["a column grant", () => `GRANT UPDATE (state) ON ${q(env.cmsSchema)}.sessions TO PUBLIC`],
        ["a function privilege", () => `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ${q(env.cmsSchema)} FROM PUBLIC`],
        ["a sequence grant", () => `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${q(env.cmsSchema)} TO PUBLIC`],
        ["a schema grant", () => `GRANT USAGE, CREATE ON SCHEMA ${q(env.cmsSchema)} TO PUBLIC`],
        ["a default privilege", () => `ALTER DEFAULT PRIVILEGES IN SCHEMA ${q(env.cmsSchema)} GRANT SELECT ON TABLES TO PUBLIC`],
    ];
    for (const [label, sql] of CHANGES) {
        it(`RS: ${label} is undone by the reset`, { timeout: TIMEOUT }, async () => {
            const initialized = await privileges();
            await pool.query(sql());
            expect(await privileges(), `${label} changes the privileges`).not.toEqual(initialized);
            await env.reset();
            expect(await privileges(), `after the reset, ${label} is gone`).toEqual(initialized);
        });
    }
});
