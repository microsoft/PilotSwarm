/**
 * WO-SEC-14 — the facts store identity cannot be copied (failing-first).
 *
 * - L1: a facts + CMS pair copied (pg_dump | psql) into a different PostgreSQL server carries
 *   the store UUID and the readiness stamps, but its server identity differs: admission is
 *   refused with IDENTITY_FACTS_STORE_COPIED, every session-row read is closed and the rows stay
 *   closed even after the copy's own store reconciles.
 * - L2: the owner-only rotation writes a new store UUID, moves every readiness row to pending and
 *   closes reads and admission until a fresh reconcile stamps the new identity.
 * - L3: no trust-on-first-use. A catalog binds to a store only during its own creation: a
 *   catalog whose CMS schema was created without a facts store refuses with
 *   IDENTITY_FACTS_CATALOG_UNBOUND, and admission never writes a binding. A store row without a
 *   server identity (an upgraded 0019 store) refuses with IDENTITY_FACTS_STORE_UNBOUND.
 * - L4: the rotation is not callable by a non-owner: the SDK refuses a non-admin viewer with
 *   IDENTITY_ADMIN_REQUIRED, and a non-superuser role cannot execute the SQL function.
 *
 * L1 needs a second, separate PostgreSQL server: PS_TEST_COPY_DATABASE_URL (asserted, not
 * skipped). pg_dump and psql must be on PATH.
 *
 * Each case uses its own throwaway schemas (tsec14_<tag>_{f,c}_<stamp>), dropped in afterAll.
 * DB-only (no workers, no LLM).
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec14.test.js
 */

import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeStoreUrl, closeRuntimePools, prepareRestoreRoles } from "../helpers/identity-runtime.js";
import * as identity from "../../dist/identity-sessions.js";

const DATABASE_URL = process.env.DATABASE_URL ?? process.env.PS_TEST_DATABASE_URL;
const COPY_URL = process.env.PS_TEST_COPY_DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const COPIED = "IDENTITY_FACTS_STORE_COPIED";
const STORE_UNBOUND = "IDENTITY_FACTS_STORE_UNBOUND";
const CATALOG_UNBOUND = "IDENTITY_FACTS_CATALOG_UNBOUND";
const ADMIN = "IDENTITY_ADMIN_REQUIRED";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });
const OWNER = Object.freeze({ isAdmin: true });

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
// Before the fix there is no rotation: a no-op stands in so every case fails on its assertions.
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec14-${tag}-${STAMP}-${++seq}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
/** Bind the catalog to its facts schema (and record the binding where the catalog was just created). */
const bind = async (catalog, factsSchema) => {
    if (typeof catalog?.bindIdentityFactsSchema === "function") catalog.bindIdentityFactsSchema(factsSchema);
    if (typeof catalog?.establishIdentityStoreBinding === "function") await catalog.establishIdentityStoreBinding();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-14 the facts store identity cannot be copied (facts 0020, CMS 0108)", () => {
    let pg, pool, savedGate;
    const schemas = [];
    const copySchemas = [];
    const stores = [];
    const catalogs = [];
    const roles = [];

    const openCatalog = async (schema, url = DATABASE_URL) => {
        const c = await PgSessionCatalog.create(url, schema);
        catalogs.push(c);
        await c.initialize();
        return c;
    };
    const openStore = async (factsSchema, cmsSchema, url = DATABASE_URL) => {
        const s = await PgFactStore.create(await runtimeStoreUrl(url, factsSchema, [cmsSchema]), factsSchema, { cmsSchema, ...NO_TIMER });
        // WO-SEC-15: pinned once it exists (a copy server's entry is added, never replacing the source).
        pinOnInitialize(s, url, factsSchema, { add: url !== DATABASE_URL });
        stores.push(s);
        return s;
    };
    const one = async (db, sql, params = []) => {
        try {
            return (await db.query(sql, params)).rows[0] ?? null;
        } catch {
            return null;  // a function or column that does not exist yet reads as "nothing"
        }
    };
    const readiness = (db, f, cms) => one(db, `SELECT * FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
    const factsReady = async (db, f) => (await one(db, `SELECT "${f}".facts_identity_ready() AS v`))?.v;
    const pairReady = async (db, f, cms) => (await one(db, `SELECT "${f}".facts_identity_pair_ready($1) AS v`, [cms]))?.v;
    const liveStoreId = async (db, f) => (await one(db, `SELECT "${f}".facts_identity_store_id()::text AS v`))?.v ?? null;
    const rawStoreId = async (db, f) => (await one(db, `SELECT store_id::text AS v FROM "${f}".facts_identity_store`))?.v ?? null;
    const serverIdentity = async (db, f) => (await one(db, `SELECT "${f}".facts_identity_server_identity() AS v`))?.v ?? null;
    const storeState = async (db, f) => (await one(db, `SELECT "${f}".facts_identity_store_state() AS v`))?.v ?? null;
    const binding = (db, c) => one(db, `SELECT facts_schema, store_id::text AS store_id, server_identity FROM "${c}".identity_facts_binding`);
    const bindingCount = async (db, c) => (await one(db, `SELECT count(*)::int AS v FROM "${c}".identity_facts_binding`))?.v ?? null;

    /** Admission for a catalog's own pair (what create/start/resume run). */
    const admission = async (catalog) => identity.identityFactsDurableRefusal(await identity.identityCatalogPair(catalog));
    const createIdentity = (catalog, tag) =>
        catalog.createSession(sid(tag), { model: "m", owner: ALICE, identityMode: "user" }).then(() => null, (e) => e);

    /** A ready pair (catalog created with its facts store), a managed session with two session facts and one shared fact. */
    const openPair = async (tag) => {
        const f = `tsec14_${tag}_f_${STAMP}`;
        const c = `tsec14_${tag}_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        const store = await openStore(f, c);
        await store.initialize();
        await bind(catalog, f);
        expect((await readiness(pool, f, c))?.state, "precondition: the pair is ready").toBe("ready");
        expect(await admission(catalog), "precondition: the pair is admitted").toBeNull();
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec14-${tag}-${STAMP}/k`;
        const K = { s1: `${ns}/s1`, s2: `${ns}/s2`, global: `${ns}/global` };
        await store.storeFact({ key: K.s1, value: { n: 1 }, sessionId: managed });
        await store.storeFact({ key: K.s2, value: { n: 2 }, sessionId: managed });
        await store.storeFact({ key: K.global, value: { n: 0 }, shared: true });
        const reads = (s) => ({
            ownSession: () => s.readFacts({ keyPattern: `${ns}/%`, scope: "session", limit: 100 }, { readerSessionId: managed }),
            accessible: () => s.readFacts({ keyPattern: `${ns}/%`, limit: 100 }, { readerSessionId: managed }),
            unrestricted: () => s.readFacts({ keyPattern: `${ns}/%`, limit: 100 }, { unrestricted: true }),
            uncrawled: () => s.readUncrawledFacts({ keyPrefix: `${ns}/`, limit: 100 }),
        });
        expect(keysOf(await reads(store).ownSession()), "precondition: session rows readable").toEqual([K.s1, K.s2].sort());
        return { f, c, catalog, store, managed, K, ns, reads };
    };

    /**
     * Only the shared fact is visible through every read path of `r`, or the read refuses outright
     * with a store pin code (WO-SEC-16: the pin is checked in the read statement itself).
     */
    const PIN_REFUSAL = /IDENTITY_FACTS_STORE_PIN_(MISMATCH|MISSING)/;
    const blockedKeys = async (read) => {
        try {
            return keysOf(await read());
        } catch (e) {
            if (PIN_REFUSAL.test(String(e?.message))) return "refused";
            throw e;
        }
    };
    const expectBlocked = async (r, K, label) => {
        expect([[], "refused"], `${label}: own session read`).toContainEqual(await blockedKeys(r.ownSession));
        expect([[K.global], "refused"], `${label}: accessible read`).toContainEqual(await blockedKeys(r.accessible));
        expect([[K.global], "refused"], `${label}: unrestricted (scope all) read`).toContainEqual(await blockedKeys(r.unrestricted));
        expect([[K.global], "refused"], `${label}: crawler queue`).toContainEqual(await blockedKeys(r.uncrawled));
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        resetRefusal();
        ({ default: pg } = await import("pg"));
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    }, 60_000);

    afterEach(async () => {
        while (stores.length) await stores.pop()?.close?.().catch(() => {});
        while (catalogs.length) await catalogs.pop()?.close?.().catch(() => {});
        resetRefusal();
    }, 60_000);

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        try {
            for (const s of stores) await s?.close?.().catch(() => {});
            for (const c of catalogs) await c?.close?.().catch(() => {});
        } finally {
            for (const schema of schemas) await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            for (const role of roles) await pool?.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
            await closeRuntimePools().catch(() => {});
            await pool?.end();
            if (COPY_URL && copySchemas.length) {
                const copy = new pg.Pool({ connectionString: COPY_URL, max: 1 });
                for (const schema of copySchemas) await copy.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
                await copy.end();
            }
            resetRefusal();
        }
    }, 60_000);

    it("SEC14-L1 a pair copied into a different server is refused as copied and its rows stay closed", async () => {
        expect(COPY_URL, "PS_TEST_COPY_DATABASE_URL names a second PostgreSQL server").toBeTruthy();
        const p = await openPair("l1");
        const storeId = await liveStoreId(pool, p.f);
        expect(storeId, "precondition: the source store has a live identity").toBeTruthy();

        // Logical copy into another server: same rows, same UUID, same stamps.
        copySchemas.push(p.f, p.c);
        // WO-SEC-16: restored with its grants (roles created first), so the copy runs as the runtime role.
        await prepareRestoreRoles(COPY_URL);
        const dump = spawnSync("bash", ["-o", "pipefail", "-c",
            `pg_dump --dbname="$SRC" --no-owner -n "$F" -n "$C" | psql --dbname="$DST" -q -v ON_ERROR_STOP=1 >/dev/null`],
            { env: { PATH: process.env.PATH, SRC: DATABASE_URL, DST: COPY_URL, F: p.f, C: p.c }, encoding: "utf8", timeout: 120_000 });
        expect(dump.status, "pg_dump | psql into the second server").toBe(0);

        const copy = new pg.Pool({ connectionString: COPY_URL, max: 2 });
        try {
            expect(await rawStoreId(copy, p.f), "the copy carries the same store UUID").toBe(storeId);
            expect((await readiness(copy, p.f, p.c))?.state, "the copy carries the ready stamp").toBe("ready");

            const catalog = await openCatalog(p.c, COPY_URL);
            const store = await openStore(p.f, p.c, COPY_URL);
            await store.initialize();  // the copy's own reconcile must not reopen it
            await bind(catalog, p.f);

            expect(await admission(catalog) ?? "", "admission on the copy").toContain(COPIED);
            const pair = await identity.identityCatalogPair(catalog);
            expect(pair.storeId, "the copied catalog's pair carries no store id").toBeNull();
            expect(await pairReady(copy, p.f, p.c), "pair_ready on the copy").toBe(false);
            expect(await factsReady(copy, p.f), "facts_identity_ready() on the copy").toBe(false);
            expect(await liveStoreId(copy, p.f), "no live store identity on the copy").toBeNull();
            expect(await storeState(copy, p.f), "the copy reports itself as copied").toBe("copied");
            expect(await serverIdentity(copy, p.f), "the copy's live server identity").toBeTruthy();
            expect(await serverIdentity(copy, p.f), "the second server has a different identity").not.toBe(await serverIdentity(pool, p.f));
            expect(String((await createIdentity(catalog, "l1-copy"))?.message), "identity create on the copy").toContain(COPIED);
            const ready = await store.identityReadiness();
            expect(ready.ready, "the copy's store is not ready").toBe(false);
            expect(String(ready.reason), "the store names the copy").toContain(COPIED);
            await expectBlocked(p.reads(store), p.K, "copy");

            // A retry does not reopen it either.
            await store.initialize();
            expect(await pairReady(copy, p.f, p.c), "still closed after a second reconcile").toBe(false);
            expect(await admission(catalog) ?? "").toContain(COPIED);
            await expectBlocked(p.reads(store), p.K, "copy after a retry");

            // The source is untouched. While the copy's store is registered in this process every
            // identity admission refuses (WO-SEC-11, process-wide fail closed), so close it first.
            await store.close();
            resetRefusal();
            expect((await readiness(pool, p.f, p.c))?.state, "the source stamp is still ready").toBe("ready");
            expect(await pairReady(pool, p.f, p.c), "the source pair_ready").toBe(true);
            expect(await admission(p.catalog), "the source pair is still admitted").toBeNull();
        } finally {
            await copy.end();
        }
    }, 180_000);

    it("SEC14-L2 rotation writes a new store id, invalidates every stamp and requires a fresh reconcile", async () => {
        const p = await openPair("l2");
        const oldId = await liveStoreId(pool, p.f);
        const result = await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
        const newId = await liveStoreId(pool, p.f);
        expect(newId, "a live store id after the rotation").toBeTruthy();
        expect(newId, "the rotation wrote a new store id").not.toBe(oldId);
        expect(result?.storeId, "the SDK returns the new id").toBe(newId);

        const row = await readiness(pool, p.f, p.c);
        expect(row?.state, "the readiness row is pending").toBe("pending");
        expect(row?.store_id ?? null, "the stamp is cleared").toBeNull();
        expect(await pairReady(pool, p.f, p.c), "pair_ready after the rotation").toBe(false);
        expect(await factsReady(pool, p.f), "facts_identity_ready() after the rotation").toBe(false);
        expect(await admission(p.catalog) ?? "", "admission before the reconcile").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal({ storeId: oldId, factsSchema: p.f, cmsSchema: p.c }) ?? "",
            "the old store id never admits again").toContain(CODE);
        // WO-SEC-15 procedure: the operator updates the external pin; the stamps still keep it closed.
        await pinIdentityStore(pool, p.f);
        await expectBlocked(p.reads(p.store), p.K, "after the rotation");
        expect((await binding(pool, p.c))?.store_id, "the catalog's binding follows the rotation").toBe(newId);

        // A fresh reconcile stamps the new identity and reopens.
        const next = await openStore(p.f, p.c);
        await next.initialize();
        const stamped = await readiness(pool, p.f, p.c);
        expect(stamped?.state).toBe("ready");
        expect(stamped?.store_id, "stamped with the new id").toBe(newId);
        expect(stamped?.server_identity, "stamped with the live server identity").toBe(await serverIdentity(pool, p.f));
        expect(await admission(p.catalog), "admitted after the reconcile").toBeNull();
        expect(await createIdentity(p.catalog, "l2"), "identity create after the reconcile").toBeNull();
        expect(keysOf(await p.reads(next).ownSession())).toEqual([p.K.s1, p.K.s2].sort());
    }, 60_000);

    it("SEC14-L3 no trust-on-first-use: an unbound catalog or store refuses and admission never binds", async () => {
        const f = `tsec14_l3_f_${STAMP}`;
        const c = `tsec14_l3_c_${STAMP}`;
        schemas.push(f, c);
        // The CMS schema is created without a facts store, then closed.
        const first = await openCatalog(c);
        await first.close();
        catalogs.splice(catalogs.indexOf(first), 1);

        // Later: a store and a catalog object on the existing CMS schema.
        const store = await openStore(f, c);
        await store.initialize();
        const catalog = await openCatalog(c);
        await bind(catalog, f);
        const pair = await identity.identityCatalogPair(catalog);
        expect(pair.storeId, "an unbound catalog carries no store id").toBeNull();
        expect(await admission(catalog) ?? "", "an unbound catalog refuses").toContain(CATALOG_UNBOUND);
        expect(await admission(catalog) ?? "", "and keeps refusing").toContain(CATALOG_UNBOUND);
        expect(String((await createIdentity(catalog, "l3"))?.message)).toContain(CATALOG_UNBOUND);
        expect(await liveStoreId(pool, f), "the facts store itself is bound to its server").toBeTruthy();
        expect(await bindingCount(pool, c), "bind and admission wrote no binding").toBe(0);

        // A store row without a server identity (an upgraded 0019 store) is unbound too.
        const p = await openPair("l3s");
        try {
            await pool.query(`UPDATE "${p.f}".facts_identity_store SET server_identity = NULL`);
        } catch {
            // Before the fix the column does not exist.
        }
        expect(await admission(p.catalog) ?? "", "an unbound store refuses").toContain(STORE_UNBOUND);
        expect(await liveStoreId(pool, p.f), "no live store id").toBeNull();
        expect(await storeState(pool, p.f)).toBe("unbound");
        const again = await openStore(p.f, p.c);
        await again.initialize();
        expect(await pairReady(pool, p.f, p.c), "a reconcile does not bind the store").toBe(false);
        expect(await liveStoreId(pool, p.f), "initialize does not bind the store either").toBeNull();
        await expectBlocked(p.reads(again), p.K, "unbound store");
    }, 60_000);

    it("SEC14-L4 rotation is owner-only: a non-admin viewer and a non-superuser role are refused", async () => {
        const p = await openPair("l4");
        const before = await rawStoreId(pool, p.f);
        for (const viewer of [{ isAdmin: false }, {}, null, undefined, { isAdmin: "true" }]) {
            const outcome = await rotate(viewer, { connectionString: DATABASE_URL, factsSchema: p.f }).then(() => null, (e) => e);
            expect(String(outcome?.message), `viewer ${JSON.stringify(viewer)} refused`).toContain(ADMIN);
            expect(outcome?.status, "403").toBe(403);
        }
        expect(await rawStoreId(pool, p.f), "the store id is unchanged").toBe(before);
        expect((await readiness(pool, p.f, p.c))?.state, "the readiness row is unchanged").toBe("ready");

        // The SQL function is not executable by an ordinary role either.
        const role = `tsec14_l4_${STAMP}`;
        roles.push(role);
        await pool.query(`CREATE ROLE "${role}" NOLOGIN`);
        await pool.query(`GRANT USAGE ON SCHEMA "${p.f}" TO "${role}"`);
        const client = await pool.connect();
        let error = null;
        try {
            await client.query(`SET ROLE "${role}"`);
            await client.query(`SELECT "${p.f}".facts_identity_store_rotate()`);
        } catch (e) {
            error = e;
        } finally {
            await client.query("RESET ROLE").catch(() => {});
            client.release();
        }
        expect(String(error?.message), "EXECUTE is revoked from PUBLIC").toMatch(/permission denied for function facts_identity_store_rotate/);
        expect(await rawStoreId(pool, p.f), "still unchanged").toBe(before);
    }, 60_000);
});
