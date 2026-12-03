/**
 * WO-SEC-17 — the database is the boundary (failing-first).
 *
 * - L1: the runtime login has no direct privilege on the facts or tombstone base tables, and no
 *   EXECUTE on the legacy facts entry points, the caller-argument gate or the 3-argument
 *   reconcile_and_mark. The store still works through the gated routines.
 * - L2: the gate trusts the stored deployment binding, not caller arguments: with no deployment
 *   row every facts statement refuses (IDENTITY_FACTS_DEPLOYMENT_UNSET); a runtime flag that
 *   differs from the stored flag refuses (IDENTITY_FACTS_DEPLOYMENT_MISMATCH); the runtime
 *   cannot write the deployment binding.
 * - L3: reconcile is maintenance-only: a runtime initialize after a rotation leaves the pair
 *   pending; the runtime cannot EXECUTE the stored-pair reconcile; the maintenance role opens it.
 * - L4: rotation self-registers only the approved (stored deployment) catalog, and rolls back
 *   unless exactly one binding row is written.
 * - L5: an unclassified store counts as held: flag-off reads refuse
 *   (IDENTITY_FACTS_STORE_UNCLASSIFIED) until the maintenance role records "never held identity
 *   data"; that classification refuses on a held store.
 * - L6: privileges are always verified: a privileged facts store refuses with the flag off
 *   (IDENTITY_RUNTIME_ROLE_PRIVILEGED); a privileged catalog refuses
 *   (IDENTITY_CMS_ROLE_PRIVILEGED); a catalog run as pilotswarm_cms_runtime with a separate
 *   migration credential starts and cannot write its identity binding.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec17.test.js
 */

import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { runFactsMigrations } from "../../dist/facts-migrator.js";
import * as identity from "../../dist/identity-sessions.js";
import { PIN_ENV, pinIdentityStore, setIdentityPinEntries } from "../helpers/identity-pin.js";
import { runtimeFactsUrl, dropRuntimeLogin, urlAs } from "../helpers/identity-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? process.env.PS_TEST_DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CMS_RUNTIME_ROLE = "pilotswarm_cms_runtime";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });
const OWNER = Object.freeze({ isAdmin: true });

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec17-${tag}-${STAMP}-${++seq}`;
const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const outcome = (promise) => Promise.resolve().then(() => promise).then(() => null, (e) => e ?? new Error("rejected"));
const message = (e, ok) => String(e?.message ?? ok);
const codeOf = (e, ok) => String(e?.code ?? e?.message ?? ok);
const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const bind = async (catalog, factsSchema) => {
    if (typeof catalog?.bindIdentityFactsSchema === "function") catalog.bindIdentityFactsSchema(factsSchema);
    if (typeof catalog?.establishIdentityStoreBinding === "function") await catalog.establishIdentityStoreBinding();
};
const wrongPort = (pin) => pin.replace(/addr=([^,;]*):(\d+)/, (_m, h, port) => `addr=${h}:${Number(port) + 1}`);

describe.skipIf(!DATABASE_URL)("WO-SEC-17 the database is the boundary", () => {
    let pg, pool, savedGate, savedPin, cmsLogin = null;
    const schemas = [];
    const stores = [];
    const catalogs = [];
    const roles = [];

    const roleExists = async (name) => (await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [name])).rows.length > 0;
    /** A catalog as a LOGIN member of pilotswarm_cms_runtime migrated by the owner (builds without the role: the owner). */
    const openCatalog = async (schema, { asOwner = false } = {}) => {
        let c;
        if (!asOwner && await roleExists(CMS_RUNTIME_ROLE)) {
            if (!cmsLogin) {
                cmsLogin = `tsec17_cmsrt_${STAMP}`;
                roles.push(cmsLogin);
                await pool.query(`CREATE ROLE ${q(cmsLogin)} LOGIN`);
                await pool.query(`GRANT ${q(CMS_RUNTIME_ROLE)} TO ${q(cmsLogin)}`);
            }
            c = await PgSessionCatalog.create(urlAs(cmsLogin, DATABASE_URL), schema, { migrationConnectionString: DATABASE_URL });
        } else {
            c = await PgSessionCatalog.create(DATABASE_URL, schema);
        }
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
    const binding = (db, c) => one(db, `SELECT facts_schema, store_id::text AS store_id, server_identity FROM "${c}".identity_facts_binding`);
    const pinJson = (f) => (typeof identity.identityFactsStorePinJson === "function" ? identity.identityFactsStorePinJson(f, process.env) : "[]");
    /** The maintenance step (owner): record the deployment binding. Absent before WO-SEC-17. */
    const setDeployment = (f, cms, { flag = true, pin = pinJson(f) } = {}) =>
        pool.query(`SELECT "${f}".facts_identity_set_deployment($1::jsonb, $2, $3)`, [pin, flag, cms]).catch(() => {});
    /** The maintenance reconcile (owner) of the stored pair. Absent before WO-SEC-17 (the store reconciled itself). */
    const maintainReconcile = (f) => pool.query(`SELECT "${f}".facts_identity_reconcile_and_mark()`).catch(() => {});
    const loginOf = (url) => decodeURIComponent(new URL(url).username);

    /** A ready, pinned pair run by a runtime login; a managed session holds two session facts. */
    const openPair = async (tag) => {
        const f = `tsec17_${tag}_f_${STAMP}`;
        const c = `tsec17_${tag}_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        await runFactsMigrations(pool, f);
        const pin = await pinIdentityStore(pool, f);
        const url = await runtimeFactsUrl(pool, DATABASE_URL, f, [c]);
        await setDeployment(f, c);
        const store = await openStore(f, c, url);
        await store.initialize();
        await bind(catalog, f);
        await maintainReconcile(f);
        await store.initialize();
        expect((await readiness(pool, f, c))?.state, "precondition: the pair is ready").toBe("ready");
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec17-${tag}-${STAMP}/k`;
        const K = { s1: `${ns}/s1`, s2: `${ns}/s2` };
        await store.storeFact({ key: K.s1, value: { n: 1 }, sessionId: managed });
        await store.storeFact({ key: K.s2, value: { n: 2 }, sessionId: managed });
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
        // Warm-up: run the CMS migrations once (as the owner) so the CMS runtime role exists before
        // openCatalog decides which path to take. On builds without that role this only migrates.
        const warm = `tsec17_warm_c_${STAMP}`;
        schemas.push(warm);
        await PgSessionCatalog.create(DATABASE_URL, warm)
            .then((c) => c.initialize().finally(() => c.close()))
            .catch(() => {});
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

    it("SEC17-L1 the runtime login reaches facts only through the gated routines", async () => {
        const p = await openPair("l1");
        const login = loginOf(p.url);
        const tables = [`${p.f}.facts`, `${p.f}.facts_identity_tombstones`];
        const { rows: tablePrivs } = await pool.query(
            `SELECT t || ':' || pr AS grant FROM unnest($2::text[]) t, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) pr `
            + `WHERE has_table_privilege($1, format('%I.%I', split_part(t, '.', 1), split_part(t, '.', 2)), pr) ORDER BY 1`,
            [login, tables]);
        expect(tablePrivs.map((r) => r.grant), "no direct privilege on the facts or tombstone tables").toEqual([]);

        const legacy = ["facts_store_fact", "facts_read_facts", "facts_delete_fact", "facts_delete_session_facts",
            "facts_read_uncrawled", "facts_set_crawled_by_keys", "facts_set_crawled_by_prefix", "facts_purge_expired",
            "facts_force_purge", "facts_identity_gate", "facts_identity_reconcile", "facts_identity_attach"];
        const { rows: fnPrivs } = await pool.query(
            `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p WHERE p.pronamespace = $2::regnamespace `
            + `AND (p.proname = ANY($3::text[]) OR (p.proname = 'facts_identity_reconcile_and_mark' AND p.pronargs = 3)) `
            + `AND has_function_privilege($1, p.oid, 'EXECUTE') ORDER BY 1`,
            [login, q(p.f), legacy]);
        expect(fnPrivs.map((r) => r.fn), "no EXECUTE on the legacy entry points").toEqual([]);

        const rt = new pg.Pool({ connectionString: p.url, max: 1 });
        try {
            for (const sql of [`SELECT count(*) FROM "${p.f}".facts`, `DELETE FROM "${p.f}".facts`,
                `SELECT count(*) FROM "${p.f}".facts_identity_tombstones`]) {
                expect(message(await outcome(rt.query(sql)), "(succeeded)"), sql).toMatch(/permission denied/i);
            }
        } finally {
            await rt.end();
        }
        expect(keysOf(await p.store.readFacts({ keyPattern: `${p.ns}/%`, scope: "session", limit: 100 }, { readerSessionId: p.managed })),
            "the store still reads through the gated routines").toEqual([p.K.s1, p.K.s2].sort());
    }, 120_000);

    it("SEC17-L2 the gate trusts the stored deployment binding, not caller arguments", async () => {
        const f = `tsec17_l2_f_${STAMP}`;
        const c = `tsec17_l2_c_${STAMP}`;
        schemas.push(f, c);
        await openCatalog(c);
        await runFactsMigrations(pool, f);
        await pinIdentityStore(pool, f);
        const url = await runtimeFactsUrl(pool, DATABASE_URL, f, [c]);
        const store = await openStore(f, c, url);
        await outcome(store.initialize());
        const unset = await outcome(store.readFacts({ keyPattern: "sec17-l2/%", scope: "shared", limit: 10 }));
        expect(codeOf(unset, "(read)"), "no deployment row: refused").toMatch(/IDENTITY_FACTS_DEPLOYMENT_UNSET/);

        const rt = new pg.Pool({ connectionString: url, max: 1 });
        try {
            const e = await outcome(rt.query(`SELECT "${f}".facts_identity_set_deployment($1::jsonb, true, $2)`, [pinJson(f), c]));
            expect(message(e, "(set)"), "the runtime cannot write the deployment binding").toMatch(/permission denied/i);
        } finally {
            await rt.end();
        }

        await setDeployment(f, c, { flag: false });
        const mismatch = await outcome(store.storeFact({ key: "sec17-l2/k", value: { n: 1 }, shared: true }));
        expect(codeOf(mismatch, "(stored)"), "runtime flag on, stored flag off: refused").toMatch(/IDENTITY_FACTS_DEPLOYMENT_MISMATCH/);
    }, 120_000);

    it("SEC17-L3 reconcile is maintenance-only: the runtime cannot open a rotated pair", async () => {
        const p = await openPair("l3");
        const done = await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
        expect((await readiness(pool, p.f, p.c))?.state, "rotated: pending").toBe("pending");
        if (done?.pin) setIdentityPinEntries(p.f, [done.pin]);
        await setDeployment(p.f, p.c);
        await p.store.initialize();
        expect((await readiness(pool, p.f, p.c))?.state, "a runtime initialize does not reconcile").toBe("pending");

        const rt = new pg.Pool({ connectionString: p.url, max: 1 });
        try {
            const e = await outcome(rt.query(`SELECT "${p.f}".facts_identity_reconcile_and_mark()`));
            expect(message(e, "(reconciled)"), "the runtime cannot run the maintenance reconcile").toMatch(/permission denied/i);
        } finally {
            await rt.end();
        }
        expect((await readiness(pool, p.f, p.c))?.state, "still pending").toBe("pending");
        const r = await one(pool, `SELECT "${p.f}".facts_identity_reconcile_and_mark() AS v`);
        expect(r?.v, "the maintenance reconcile of the stored pair").toBe("ready");
        expect((await readiness(pool, p.f, p.c))?.state, "opened by maintenance").toBe("ready");
    }, 120_000);

    it("SEC17-L4 rotation registers only the approved catalog and needs exactly one binding row", async () => {
        // (a) A fresh, unbound store whose deployment approves catalog c; c2 is not approved.
        const f = `tsec17_l4_f_${STAMP}`;
        const c = `tsec17_l4_c_${STAMP}`;
        const c2 = `tsec17_l4x_c_${STAMP}`;
        schemas.push(f, c, c2);
        await openCatalog(c);
        await openCatalog(c2);
        await runFactsMigrations(pool, f);
        await setDeployment(f, c, { pin: "[]" });
        const before = await rawStoreId(pool, f);
        const unapproved = await outcome(rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: f, cmsSchema: c2 }));
        expect(message(unapproved, "(rotated)"), "an unapproved catalog is refused").toContain(c2);
        expect(await rawStoreId(pool, f), "the store id is unchanged").toBe(before);
        expect(await binding(pool, c2), "c2 is not bound").toBeNull();

        // (b) A registered catalog whose binding names another facts schema: no binding row is written.
        const p = await openPair("l4b");
        const id = await rawStoreId(pool, p.f);
        await pool.query(`UPDATE "${p.c}".identity_facts_binding SET facts_schema = $1`, [`tsec17_other_${STAMP}`]);
        const zero = await outcome(rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c }));
        expect(message(zero, "(rotated)"), "no binding row written: refused").toMatch(/exactly one binding/i);
        expect(await rawStoreId(pool, p.f), "rolled back: the store id is unchanged").toBe(id);
    }, 120_000);

    it("SEC17-L5 an unclassified store counts as held until the maintenance role classifies it", async () => {
        const f = `tsec17_l5_f_${STAMP}`;
        const c = `tsec17_l5_c_${STAMP}`;
        schemas.push(f, c);
        await openCatalog(c);
        await runFactsMigrations(pool, f);
        const url = await runtimeFactsUrl(pool, DATABASE_URL, f, [c]);
        delete process.env[GATE];
        await setDeployment(f, c, { flag: false, pin: null });
        const store = await openStore(f, c, url);
        await outcome(store.initialize());
        const read = await outcome(store.readFacts({ keyPattern: "sec17-l5/%", scope: "shared", limit: 10 }));
        expect(codeOf(read, "(read)"), "flag off, unclassified: reads refuse").toMatch(/IDENTITY_FACTS_STORE_UNCLASSIFIED/);

        const rt = new pg.Pool({ connectionString: url, max: 1 });
        try {
            const e = await outcome(rt.query(`SELECT "${f}".facts_identity_classify_never_held()`));
            expect(message(e, "(classified)"), "the runtime cannot classify").toMatch(/permission denied/i);
        } finally {
            await rt.end();
        }
        await pool.query(`SELECT "${f}".facts_identity_classify_never_held()`).catch(() => {});
        resetRefusal();
        expect(await outcome(store.readFacts({ keyPattern: "sec17-l5/%", scope: "shared", limit: 10 })),
            "classified never held: flag-off reads open").toBeNull();

        process.env[GATE] = "1";
        const p = await openPair("l5h");
        const held = await outcome(pool.query(`SELECT "${p.f}".facts_identity_classify_never_held()`));
        expect(message(held, "(classified)"), "a held store cannot be classified never held").toMatch(/IDENTITY_FACTS_STORE_HELD/);
    }, 120_000);

    it("SEC17-L6 privileges are always verified for the facts and catalog pools", async () => {
        delete process.env[GATE];
        const f = `tsec17_l6_f_${STAMP}`;
        const c = `tsec17_l6_c_${STAMP}`;
        schemas.push(f, c);
        const superStore = await openStore(f, c, DATABASE_URL);
        const e1 = await outcome(superStore.initialize());
        expect(codeOf(e1, "(started)"), "flag off: a superuser facts store refuses").toMatch(/IDENTITY_RUNTIME_ROLE_PRIVILEGED/);

        const superCatalog = await PgSessionCatalog.create(DATABASE_URL, c);
        catalogs.push(superCatalog);
        const e2 = await outcome(superCatalog.initialize());
        expect(codeOf(e2, "(started)"), "flag off: a superuser catalog refuses").toMatch(/IDENTITY_CMS_ROLE_PRIVILEGED/);

        const exists = await roleExists(CMS_RUNTIME_ROLE);
        expect(exists, "the pilotswarm_cms_runtime role exists").toBe(true);
        const catalog = await openCatalog(c);
        expect(catalog, "a pilotswarm_cms_runtime catalog with a migration credential starts").toBeTruthy();
        const rt = new pg.Pool({ connectionString: urlAs(cmsLogin ?? "postgres", DATABASE_URL), max: 1 });
        try {
            const e = await outcome(rt.query(
                `INSERT INTO "${c}".identity_facts_binding (facts_schema, store_id, server_identity) VALUES ($1, gen_random_uuid(), 'x')`, [f]));
            expect(message(e, "(inserted)"), "the catalog runtime cannot write the binding").toMatch(/permission denied/i);
        } finally {
            await rt.end();
        }
    }, 120_000);
});
