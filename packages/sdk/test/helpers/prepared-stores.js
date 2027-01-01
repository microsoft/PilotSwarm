/**
 * Import this file (no names needed) in a test that is not about identities or store jobs. It does what a
 * deployment did before the test starts:
 *  - a catalog, a worker or a client that opens a store which does not exist yet finds a new, initialized one;
 *  - a root session that a test writes without an identity, through the catalog or as a plain INSERT, has the
 *    deployment's default one.
 * tools-sandbox-on.js imports it.
 */
import pg from "pg";
import { randomUUID } from "node:crypto";
import { PgSessionCatalog } from "../../src/cms.ts";
import { PilotSwarmClient, PilotSwarmManagementClient, PilotSwarmWorker, initializeNewStore } from "../../src/index.ts";
import { identityRegistry, rootIdentityBinding } from "../../src/identity-registry.ts";
import { PgSessionCatalog as BuiltPgSessionCatalog } from "../../dist/cms.js";
import * as built from "../../dist/index.js";
import * as builtRegistry from "../../dist/identity-registry.js";
import { ensureTestCatalogSchema, ensureTestFactsSchema, testStoresReady } from "./local-env.js";

const quoted = (name) => `"${name.replace(/"/g, '""')}"`;
const absent = async (client, schema) => (await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rows.length === 0;

/** A schema that a test only named (CREATE SCHEMA, no table) is not a store: the initializer makes it. */
async function dropEmptySchema(store, schema) {
    const client = new pg.Client({ connectionString: store });
    await client.connect();
    try {
        const { rows } = await client.query("SELECT 1 FROM pg_namespace n WHERE n.nspname = $1 AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid)", [schema]);
        if (rows.length) await client.query(`DROP SCHEMA ${quoted(schema)}`);
    } finally {
        await client.end();
    }
}

/** Each missing store of a deployment, installed once, also when several processes start together. */
async function ensureStores({ store, cmsSchema, factsSchema, duroxideSchema }) {
    if (!/^postgres(ql)?:/.test(store ?? "")) return;
    // An environment of createTestEnv() initializes its own stores, from the moment it is made.
    if (testStoresReady(cmsSchema)) return testStoresReady(cmsSchema);
    const client = new pg.Client({ connectionString: store });
    await client.connect();
    try {
        // Polled: a statement that waits for the lock would hold up every CREATE INDEX CONCURRENTLY of the lock's holder.
        while (!(await client.query("SELECT pg_try_advisory_lock(hashtext('pilotswarm-test-stores')) AS mine")).rows[0].mine) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        for (const schema of [cmsSchema, factsSchema, duroxideSchema]) if (schema) await dropEmptySchema(store, schema);
        await ensureTestCatalogSchema(cmsSchema || "copilot_sessions", { store });
        await ensureTestFactsSchema(factsSchema || "pilotswarm_facts", { store });
        const queue = duroxideSchema || "ps_duroxide";
        if (await absent(client, queue)) {
            // The initializer installs a queue only beside a new catalog: a throwaway one here.
            const beside = `ps_test_beside_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            await initializeNewStore({ cms: { connectionString: store, schema: beside }, facts: null, queue: { connectionString: store, schema: queue } });
            await client.query(`DROP SCHEMA ${quoted(beside)} CASCADE`);
        }
    } finally {
        await client.end();
    }
}

/** Fires before the identity trigger (triggers fire in the order of their names) and names the default for a root without one. */
const defaultIdentitySql = (s) => `
CREATE OR REPLACE FUNCTION ${s}.a_test_default_identity() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.parent_session_id IS NULL AND split_part(COALESCE(current_setting('pilotswarm.identity_id', true), ''), chr(31), 2) IS DISTINCT FROM NEW.session_id THEN
        PERFORM set_config('pilotswarm.identity_id', 'default' || chr(31) || NEW.session_id, true);
        PERFORM set_config('pilotswarm.identity_binding', NEW.session_id || chr(31) || 'ambient', true);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER a_test_default_identity BEFORE INSERT ON ${s}.sessions FOR EACH ROW EXECUTE FUNCTION ${s}.a_test_default_identity();`;

/** For a test that migrates its own schema and opens no catalog on it. */
export async function installDefaultIdentity(pool, schema) {
    await pool.query(defaultIdentitySql(quoted(schema)));
}

for (const [Catalog, registry] of [[PgSessionCatalog, { identityRegistry, rootIdentityBinding }], [BuiltPgSessionCatalog, builtRegistry]]) {
    const { initialize, createSession, createWorkflowSession } = Catalog.prototype;
    const defaultBinding = () => {
        const identityId = registry.identityRegistry().defaultIdentity().id;
        return { identityId, identityPin: registry.rootIdentityBinding(identityId)?.identityPin ?? null };
    };
    Catalog.prototype.initialize = async function initializeStoreOfTest() {
        if (testStoresReady(this.sql.schema)) await testStoresReady(this.sql.schema);
        else await dropEmptySchema(this.pool.options.connectionString, this.sql.schema);
        await ensureTestCatalogSchema(this.sql.schema, { store: this.pool.options.connectionString });
        await initialize.call(this);
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`pilotswarm-test-identity ${this.sql.schema}`]);
            const { rows } = await client.query("SELECT 1 FROM pg_trigger WHERE tgname = 'a_test_default_identity' AND tgrelid = $1::regclass", [`${quoted(this.sql.schema)}.sessions`]);
            if (!rows.length) await client.query(defaultIdentitySql(quoted(this.sql.schema)));
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    };
    Catalog.prototype.createSession = function createSessionOfTest(sessionId, opts) {
        if (opts?.parentSessionId || opts?.identityId != null) return createSession.call(this, sessionId, opts);
        return createSession.call(this, sessionId, { ...opts, ...defaultBinding() });
    };
    Catalog.prototype.createWorkflowSession = function createWorkflowSessionOfTest(sessionId, opts) {
        return createWorkflowSession.call(this, sessionId, opts.parentSessionId || opts.identity ? opts : { ...opts, identity: defaultBinding() });
    };
}
for (const Runtime of [PilotSwarmWorker, PilotSwarmClient, PilotSwarmManagementClient,
    built.PilotSwarmWorker, built.PilotSwarmClient, built.PilotSwarmManagementClient]) {
    const { start } = Runtime.prototype;
    Runtime.prototype.start = async function startOnStoresOfTest(...args) {
        await ensureStores(this.config);
        return start.apply(this, args);
    };
}
