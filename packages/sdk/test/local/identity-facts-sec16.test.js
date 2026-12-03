/**
 * WO-SEC-16 — the pin is enforced inside every facts statement (reads, writes, deletes, purge,
 * reconcile), held stores stay pinned with the flag off, the runtime role is checked at startup
 * and cannot reach the identity control plane, reconcile + mark is one trusted server function,
 * the old marks are inert, and rotation is scoped to the configured catalog (failing-first).
 *
 * - L1: with the flag on and a mismatched pin, every write, delete, purge and crawl flip refuses
 *   (IDENTITY_FACTS_STORE_PIN_MISMATCH) and changes nothing; a reconcile under a wrong pin
 *   cannot open a rotated row.
 * - L2: a store that has held identity data keeps its gate with the flag off: reads refuse
 *   (IDENTITY_FACTS_STORE_HELD), writes need the pin (PIN_MISSING). A store that never held
 *   identity data stays open with the flag off and no pin.
 * - L3: PgFactStore.initialize (flag on) refuses a superuser, the owner of the identity control
 *   tables and a member of pilotswarm_identity_admin (IDENTITY_RUNTIME_ROLE_PRIVILEGED); a member
 *   of pilotswarm_identity_runtime starts.
 * - L4: PUBLIC cannot EXECUTE begin, the marks, reconcile, attach or rotate; the runtime role
 *   cannot write the store, readiness, marker or catalog-registration tables, nor EXECUTE those
 *   functions.
 * - L5: the old 3- and 4-argument marks change no readiness row (neither open nor close).
 * - L6: rotation rebinds only the catalog it is given; an unknown catalog refuses and leaves the
 *   store id unchanged.
 *
 * Stores run as a LOGIN member of pilotswarm_identity_runtime (helpers/identity-runtime.js);
 * catalogs and the owner checks run as DATABASE_URL's (super)user. Test roles connect over
 * DATABASE_URL's host with trust / password-less auth.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec16.test.js
 */

import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { runFactsMigrations } from "../../dist/facts-migrator.js";
import * as identity from "../../dist/identity-sessions.js";
import { PIN_ENV, pinIdentityStore, setIdentityPinEntries, clearIdentityPin } from "../helpers/identity-pin.js";
import { runtimeFactsUrl, dropRuntimeLogin, urlAs, RUNTIME_ROLE } from "../helpers/identity-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? process.env.PS_TEST_DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const PIN_MISSING = "IDENTITY_FACTS_STORE_PIN_MISSING";
const PIN_MISMATCH = "IDENTITY_FACTS_STORE_PIN_MISMATCH";
const HELD = "IDENTITY_FACTS_STORE_HELD";
const PRIVILEGED = "IDENTITY_RUNTIME_ROLE_PRIVILEGED";
const ADMIN_ROLE = "pilotswarm_identity_admin";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });
const OWNER = Object.freeze({ isAdmin: true });

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec16-${tag}-${STAMP}-${++seq}`;
const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const outcome = (promise) => Promise.resolve().then(() => promise).then(() => null, (e) => e ?? new Error("rejected"));
const message = (e, ok) => String(e?.message ?? ok);
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const bind = async (catalog, factsSchema) => {
    if (typeof catalog?.bindIdentityFactsSchema === "function") catalog.bindIdentityFactsSchema(factsSchema);
    if (typeof catalog?.establishIdentityStoreBinding === "function") await catalog.establishIdentityStoreBinding();
};
const wrongPort = (pin) => pin.replace(/addr=([^,;]*):(\d+)/, (_m, h, port) => `addr=${h}:${Number(port) + 1}`);

describe.skipIf(!DATABASE_URL)("WO-SEC-16 pin in every statement, held stores, runtime role, trusted reconcile, scoped rotation", () => {
    let pg, pool, savedGate, savedPin;
    const schemas = [];
    const stores = [];
    const catalogs = [];
    const roles = [];

    const openCatalog = async (schema) => {
        const c = await PgSessionCatalog.create(DATABASE_URL, schema);
        catalogs.push(c);
        await c.initialize();
        return c;
    };
    const openStore = async (factsSchema, cmsSchema, url) => {
        const s = await PgFactStore.create(url, factsSchema, { cmsSchema, ...NO_TIMER });
        stores.push(s);
        return s;
    };
    const one = async (db, sql, params = []) => {
        try {
            return (await db.query(sql, params)).rows[0] ?? null;
        } catch {
            return null;
        }
    };
    const readiness = (db, f, cms) => one(db, `SELECT * FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
    const rawStoreId = async (db, f) => (await one(db, `SELECT store_id::text AS v FROM "${f}".facts_identity_store`))?.v ?? null;
    const generation = async (db, f) => (await one(db, `SELECT generation::text AS v FROM "${f}".facts_identity_store`))?.v ?? null;
    const binding = (db, c) => one(db, `SELECT facts_schema, store_id::text AS store_id, server_identity FROM "${c}".identity_facts_binding`);
    const snapshot = async (f, ns) => (await pool.query(
        `SELECT key, session_id, value::text AS value, last_crawled_at FROM "${f}".facts WHERE key LIKE $1 ORDER BY key, session_id`,
        [`${ns}/%`])).rows;

    /**
     * A ready, pinned pair: the facts schema is migrated by the owner and pinned before the store
     * (a runtime role) first reconciles. A managed session holds two session facts; one shared fact.
     */
    const openPair = async (tag, { factsSchema } = {}) => {
        const f = factsSchema ?? `tsec16_${tag}_f_${STAMP}`;
        const c = `tsec16_${tag}_c_${STAMP}`;
        if (!factsSchema) schemas.push(f);
        schemas.push(c);
        const catalog = await openCatalog(c);
        await runFactsMigrations(pool, f);
        const pin = await pinIdentityStore(pool, f);
        const url = await runtimeFactsUrl(pool, DATABASE_URL, f, [c]);
        const store = await openStore(f, c, url);
        await store.initialize();
        await bind(catalog, f);
        await store.initialize();
        expect((await readiness(pool, f, c))?.state, "precondition: the pair is ready").toBe("ready");
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec16-${tag}-${STAMP}/k`;
        const K = { s1: `${ns}/s1`, s2: `${ns}/s2`, global: `${ns}/global`, ida: `${ns}/ida` };
        await store.storeFact({ key: K.s1, value: { n: 1 }, sessionId: managed });
        await store.storeFact({ key: K.s2, value: { n: 2 }, sessionId: managed });
        await store.storeFact({ key: K.global, value: { n: 0 }, shared: true });
        expect(keysOf(await store.readFacts({ keyPattern: `${ns}/%`, scope: "session", limit: 100 }, { readerSessionId: managed })),
            "precondition: session rows readable").toEqual([K.s1, K.s2].sort());
        return { f, c, catalog, store, managed, K, ns, pin, url };
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        savedPin = process.env[PIN_ENV];
        process.env[GATE] = "1";
        delete process.env[PIN_ENV];
        resetRefusal();
        ({ default: pg } = await import("pg"));
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    }, 60_000);

    afterEach(async () => {
        process.env[GATE] = "1";
        while (stores.length) await stores.pop()?.close?.().catch(() => {});
        while (catalogs.length) await catalogs.pop()?.close?.().catch(() => {});
        resetRefusal();
    }, 60_000);

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        if (savedPin === undefined) delete process.env[PIN_ENV]; else process.env[PIN_ENV] = savedPin;
        try {
            for (const s of stores) await s?.close?.().catch(() => {});
            for (const c of catalogs) await c?.close?.().catch(() => {});
        } finally {
            for (const schema of schemas) await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            for (const role of roles) {
                await pool?.query(`DROP OWNED BY "${role}" CASCADE`).catch(() => {});
                await pool?.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
            }
            await dropRuntimeLogin(pool).catch(() => {});
            await pool?.end();
            resetRefusal();
        }
    }, 60_000);

    it("SEC16-L1 writes, deletes, purge and crawl flips refuse under a mismatched pin; reconcile cannot open a row under it", async () => {
        const p = await openPair("l1");
        const before = await snapshot(p.f, p.ns);
        setIdentityPinEntries(p.f, [wrongPort(p.pin)]);

        const writes = {
            storeSession: () => p.store.storeFact({ key: `${p.ns}/new`, value: { n: 9 }, sessionId: p.managed }),
            storeShared: () => p.store.storeFact({ key: p.K.global, value: { n: 99 }, shared: true }),
            deleteExact: () => p.store.deleteFact({ key: p.K.s1, sessionId: p.managed }),
            deletePattern: () => p.store.deleteFact({ key: `${p.ns}/%`, pattern: true, scope: "all", unrestricted: true }),
            deleteSession: () => p.store.deleteSessionFactsForSession(p.managed),
            purgeExpired: () => p.store.purgeExpiredFacts(0, 1000),
            forcePurge: () => p.store.forcePurgeFacts({ cutoff: new Date(Date.now() + 86_400_000), keyPrefix: `${p.ns}/` }),
            crawledPrefix: () => p.store.setFactsCrawled({ keyPrefix: `${p.ns}/` }),
            crawledKeys: () => p.store.setFactsCrawled({ scopeKeys: [{ scopeKey: `shared:${p.K.global}` }] }),
        };
        for (const [name, write] of Object.entries(writes)) {
            const e = await outcome(write());
            expect(message(e, "(write succeeded)"), `mismatched pin: ${name} refused`).toContain(PIN_MISMATCH);
        }
        expect(await snapshot(p.f, p.ns), "no fact changed under the mismatched pin").toEqual(before);

        // A rotation moves the row to pending; a reconcile under the stale pin must not open it.
        setIdentityPinEntries(p.f, [p.pin]);
        await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
        expect((await readiness(pool, p.f, p.c))?.state, "rotated: the row is pending").toBe("pending");
        expect(p.pin, "the pin still names the old store id").not.toContain(`uuid=${await rawStoreId(pool, p.f)}`);
        await p.store.initialize();
        expect((await readiness(pool, p.f, p.c))?.state, "a reconcile under the stale pin leaves the row closed").not.toBe("ready");
        expect((await p.store.identityReadiness()).ready, "not ready").toBe(false);

        // Re-pinned: the reconcile opens it.
        await pinIdentityStore(pool, p.f);
        await p.store.initialize();
        expect((await readiness(pool, p.f, p.c))?.state, "re-pinned: ready").toBe("ready");
    }, 120_000);

    it("SEC16-L2 a store that held identity data stays gated with the flag off; a never-held store stays open", async () => {
        const p = await openPair("l2");
        const ida = sid("ida");
        await p.catalog.createSession(ida, { model: "m", owner: ALICE, identityMode: "user" });
        await p.store.storeFact({ key: p.K.ida, value: { secret: "alice" }, sessionId: ida });
        expect((await one(pool, `SELECT bool_and(identity_protected) AS v FROM "${p.f}".facts WHERE session_id = $1`, [ida]))?.v,
            "precondition: the identity fact is protected").toBe(true);

        delete process.env[GATE];
        const off = await openStore(p.f, p.c, p.url);
        await off.initialize();
        const reads = {
            ownSession: () => off.readFacts({ keyPattern: `${p.ns}/%`, scope: "session", limit: 100 }, { readerSessionId: p.managed }),
            unrestricted: () => off.readFacts({ keyPattern: `${p.ns}/%`, limit: 100 }, { unrestricted: true }),
            uncrawled: () => off.readUncrawledFacts({ keyPrefix: `${p.ns}/`, limit: 100 }),
            sharedStats: () => off.getSharedFactsStats(),
        };
        for (const [name, read] of Object.entries(reads)) {
            const e = await outcome(read());
            expect(message(e, "(read succeeded)"), `flag off, held, pinned: ${name} refused`).toContain(HELD);
        }
        clearIdentityPin(p.f);
        const w = await outcome(off.storeFact({ key: `${p.ns}/off`, value: { n: 1 }, sessionId: p.managed }));
        expect(message(w, "(write succeeded)"), "flag off, held, no pin: write refused").toContain(PIN_MISSING);
        expect(await one(pool, `SELECT count(*)::int AS v FROM "${p.f}".facts WHERE key = $1`, [`${p.ns}/off`]), "nothing written")
            .toEqual({ v: 0 });

        // A store that never held identity data: flag off, no pin, open.
        const f = `tsec16_l2n_f_${STAMP}`;
        const c = `tsec16_l2n_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        const fresh = await openStore(f, c, DATABASE_URL);
        await fresh.initialize();
        const managed = sid("l2n");
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        await fresh.storeFact({ key: `${p.ns}-n/a`, value: { n: 1 }, sessionId: managed });
        expect(keysOf(await fresh.readFacts({ keyPattern: `${p.ns}-n/%`, scope: "session", limit: 10 }, { readerSessionId: managed })),
            "never held: readable with the flag off and no pin").toEqual([`${p.ns}-n/a`]);
    }, 120_000);

    it("SEC16-L3 startup refuses a superuser, the table owner and an admin member; a runtime member starts", async () => {
        const f = `tsec16_l3_f_${STAMP}`;
        const c = `tsec16_l3_c_${STAMP}`;
        schemas.push(f, c);
        await openCatalog(c);
        await runFactsMigrations(pool, f);
        await pinIdentityStore(pool, f);

        const su = await openStore(f, c, DATABASE_URL);
        const e1 = await outcome(su.initialize());
        expect(message(e1, "(started)"), "superuser refused").toContain(PRIVILEGED);

        // The owner of the identity control tables (a LOGIN role that migrated its own schema).
        const owner = `tsec16_own_${STAMP}`;
        roles.push(owner);
        await pool.query(`CREATE ROLE "${owner}" LOGIN`);
        const db = (await one(pool, `SELECT current_database() AS v`))?.v;
        await pool.query(`GRANT CREATE ON DATABASE "${db}" TO "${owner}"`);
        const fo = `tsec16_l3o_f_${STAMP}`;
        schemas.push(fo);
        try {
            const ownerPool = new pg.Pool({ connectionString: urlAs(owner, DATABASE_URL), max: 1 });
            try {
                await runFactsMigrations(ownerPool, fo);
            } finally {
                await ownerPool.end();
            }
            await pool.query(`GRANT USAGE ON SCHEMA "${c}" TO "${owner}"`);
            await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${c}" TO "${owner}"`);
            await pinIdentityStore(pool, fo);
            const os = await openStore(fo, c, urlAs(owner, DATABASE_URL));
            const e2 = await outcome(os.initialize());
            expect(message(e2, "(started)"), "table owner refused").toContain(PRIVILEGED);
        } finally {
            await pool.query(`REVOKE CREATE ON DATABASE "${db}" FROM "${owner}"`).catch(() => {});
        }

        // A member of the maintenance (admin) role.
        const adm = `tsec16_adm_${STAMP}`;
        roles.push(adm);
        await pool.query(`CREATE ROLE "${adm}" LOGIN`);
        await pool.query(`GRANT "${ADMIN_ROLE}" TO "${adm}"`);
        await pool.query(`GRANT "${RUNTIME_ROLE}" TO "${adm}"`).catch(() => {});
        await pool.query(`GRANT USAGE ON SCHEMA "${f}", "${c}" TO "${adm}"`);
        await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${f}", "${c}" TO "${adm}"`);
        const as = await openStore(f, c, urlAs(adm, DATABASE_URL));
        const e3 = await outcome(as.initialize());
        expect(message(e3, "(started)"), "admin member refused").toContain(PRIVILEGED);

        // A runtime member starts and reaches ready.
        const url = await runtimeFactsUrl(pool, DATABASE_URL, f, [c]);
        expect(url, "a runtime login is used").not.toBe(DATABASE_URL);
        const rs = await openStore(f, c, url);
        expect(await outcome(rs.initialize()), "runtime member starts").toBeNull();
    }, 120_000);

    it("SEC16-L4 PUBLIC and the runtime role cannot reach the identity control functions or write the control tables", async () => {
        const p = await openPair("l4");
        const F = `"${p.f}"`;
        const beforeRow = await readiness(pool, p.f, p.c);
        const beforeId = await rawStoreId(pool, p.f);
        const gen = await generation(pool, p.f);
        const fns = {
            begin: `SELECT ${F}.facts_identity_readiness_begin('${p.c}')`,
            mark3: `SELECT ${F}.facts_identity_readiness_mark('${p.c}', false, 'forged')`,
            mark4: `SELECT ${F}.facts_identity_readiness_mark('${p.c}', false, 'forged', ${gen ?? "NULL"}::bigint)`,
            reconcile: `SELECT ${F}.facts_identity_reconcile('${p.c}')`,
            attach: `SELECT ${F}.facts_identity_attach('${p.c}')`,
            rotate: `SELECT ${F}.facts_identity_store_rotate()`,
        };

        // PUBLIC: a role with only USAGE on the schema.
        const plain = `tsec16_pub_${STAMP}`;
        roles.push(plain);
        await pool.query(`CREATE ROLE "${plain}" LOGIN`);
        await pool.query(`GRANT USAGE ON SCHEMA ${F} TO "${plain}"`);
        const pub = new pg.Pool({ connectionString: urlAs(plain, DATABASE_URL), max: 1 });
        try {
            for (const [name, sql] of Object.entries(fns)) {
                const e = await outcome(pub.query(sql));
                expect(message(e, "(executed)"), `PUBLIC: ${name} refused`).toMatch(/permission denied/i);
            }
        } finally {
            await pub.end();
        }
        expect((await readiness(pool, p.f, p.c))?.state, "PUBLIC changed no row").toBe(beforeRow?.state);

        // The runtime role.
        const rt = new pg.Pool({ connectionString: p.url, max: 1 });
        try {
            const writes = {
                ...fns,
                storeUpdate: `UPDATE ${F}.facts_identity_store SET generation = generation + 1`,
                storeDelete: `DELETE FROM ${F}.facts_identity_store`,
                readinessInsert: `INSERT INTO ${F}.facts_identity_readiness (cms_schema, state) VALUES ('tsec16_forged_${STAMP}', 'ready')`,
                readinessUpdate: `UPDATE ${F}.facts_identity_readiness SET state = 'failed'`,
                readinessDelete: `DELETE FROM ${F}.facts_identity_readiness`,
                markerInsert: `INSERT INTO ${F}.facts_identity_marker DEFAULT VALUES`,
                markerDelete: `DELETE FROM ${F}.facts_identity_marker`,
                cmsInsert: `INSERT INTO ${F}.facts_identity_cms (cms_schema) VALUES ('tsec16_forged_${STAMP}')`,
                cmsDelete: `DELETE FROM ${F}.facts_identity_cms`,
            };
            for (const [name, sql] of Object.entries(writes)) {
                const e = await outcome(rt.query(sql));
                expect(message(e, "(succeeded)"), `runtime role: ${name} refused`).toMatch(/permission denied/i);
            }
        } finally {
            await rt.end();
        }
        const row = await readiness(pool, p.f, p.c);
        expect(row?.state, "the readiness row is unchanged").toBe(beforeRow?.state);
        expect(await rawStoreId(pool, p.f), "the store id is unchanged").toBe(beforeId);
        expect(await one(pool, `SELECT count(*)::int AS v FROM ${F}.facts_identity_cms WHERE cms_schema = $1`, [p.c]), "registration kept")
            .toEqual({ v: 1 });
    }, 120_000);

    it("SEC16-L5 the old 3- and 4-argument marks change no readiness row", async () => {
        const p = await openPair("l5");
        const F = `"${p.f}"`;
        await pool.query(`SELECT ${F}.facts_identity_readiness_mark($1, false, 'closed by an old worker')`, [p.c]).catch(() => {});
        expect((await readiness(pool, p.f, p.c))?.state, "3-arg mark cannot close a ready row").toBe("ready");
        const gen = await generation(pool, p.f);
        await pool.query(`SELECT ${F}.facts_identity_readiness_mark($1, false, 'closed', $2::bigint)`, [p.c, gen]).catch(() => {});
        expect((await readiness(pool, p.f, p.c))?.state, "4-arg mark cannot close a ready row").toBe("ready");

        await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
        expect((await readiness(pool, p.f, p.c))?.state, "rotated: pending").toBe("pending");
        const g2 = await generation(pool, p.f);
        await pool.query(`SELECT ${F}.facts_identity_readiness_begin($1)`, [p.c]).catch(() => {});
        await pool.query(`SELECT ${F}.facts_identity_readiness_mark($1, true, NULL)`, [p.c]).catch(() => {});
        await pool.query(`SELECT ${F}.facts_identity_readiness_mark($1, true, NULL, $2::bigint)`, [p.c, g2]).catch(() => {});
        expect((await readiness(pool, p.f, p.c))?.state, "the old marks cannot open a pending row").toBe("pending");
    }, 120_000);

    it("SEC16-L6 rotation rebinds only the given catalog; an unknown catalog refuses", async () => {
        const p = await openPair("l6");
        const c2 = `tsec16_l6b_c_${STAMP}`;
        schemas.push(c2);
        const catalog2 = await openCatalog(c2);
        const url2 = await runtimeFactsUrl(pool, DATABASE_URL, p.f, [c2]);
        const store2 = await openStore(p.f, c2, url2);
        await store2.initialize();
        await bind(catalog2, p.f);
        const before = await rawStoreId(pool, p.f);
        expect((await binding(pool, c2))?.store_id, "precondition: c2 bound to the store").toBe(before);

        const unknown = await outcome(rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: `tsec16_nope_${STAMP}` }));
        expect(message(unknown, "(rotated)"), "unknown catalog refused").toContain(`tsec16_nope_${STAMP}`);
        expect(await rawStoreId(pool, p.f), "unknown catalog: the store id is unchanged").toBe(before);

        const done = await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
        expect(done?.rebound, "only the given catalog is rebound").toEqual([p.c]);
        expect((await binding(pool, p.c))?.store_id, "c1 follows the new store id").toBe(done.storeId);
        expect((await binding(pool, c2))?.store_id, "c2 is not rebound").toBe(before);
    }, 120_000);
});
