/**
 * WO-SEC-12 — facts identity readiness is monotonic, and admission is keyed on the FULL pair
 * (store identity, facts schema, CMS schema) (failing-first). WO-SEC-13: the store-owned identity
 * (facts_identity_store, read live) replaced the database identity.
 *
 * - L1/L2: a pending/failed readiness row is never downgraded to 'absent' (and so never reads as
 *   ready) after its catalog is dropped while session facts remain: a new store's initialize and a
 *   retry leave the row closed; every session-row read stays closed.
 * - L3: leaving pending/failed for 'ready' needs zero unmarked session facts: mark(ok = TRUE) with an
 *   unprotected identity-era orphan fact left over does not open the pair.
 * - L4: admission needs a ready facts store for exactly the caller's (store identity, facts schema,
 *   CMS schema); a catalog with no bound facts schema, a different facts schema or a different store
 *   identity is refused, the exact pair is admitted.
 *
 * Each case uses its own throwaway schemas (tsec12_<tag>_{f,c}_<stamp>), dropped in afterAll.
 * DB-only (no workers, no LLM).
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec12.test.js
 */

import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeStoreUrl, closeRuntimePools } from "../helpers/identity-runtime.js";
import * as identity from "../../dist/identity-sessions.js";

const DATABASE_URL = process.env.DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec12-${tag}-${STAMP}-${++seq}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
/** WO-SEC-12: bind a catalog to its facts schema (no-op where the method does not exist yet). */
const bind = async (catalog, factsSchema) => {
    if (typeof catalog?.bindIdentityFactsSchema === "function") catalog.bindIdentityFactsSchema(factsSchema);
    // WO-SEC-14: a catalog created by this process records its store binding (CMS 0108).
    if (typeof catalog?.establishIdentityStoreBinding === "function") await catalog.establishIdentityStoreBinding();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-12 monotonic facts identity readiness and full-pair admission (facts migration 0018)", () => {
    let pool, savedGate;
    const schemas = [];
    const stores = [];
    const catalogs = [];

    const openCatalog = async (schema) => {
        const c = await PgSessionCatalog.create(DATABASE_URL, schema);
        catalogs.push(c);
        await c.initialize();
        return c;
    };
    const openStore = async (factsSchema, cmsSchema) => {
        const s = await PgFactStore.create(await runtimeStoreUrl(DATABASE_URL, factsSchema, [cmsSchema]), factsSchema, { cmsSchema, ...NO_TIMER });
        pinOnInitialize(s, DATABASE_URL, factsSchema);  // WO-SEC-15: pinned once it exists
        stores.push(s);
        return s;
    };
    const readiness = async (f, cms) => {
        const { rows } = await pool.query(
            `SELECT state, last_error FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
        return rows[0] ?? null;
    };
    const factsReady = async (f) => {
        const { rows } = await pool.query(`SELECT "${f}".facts_identity_ready() AS ready`);
        return rows[0]?.ready;
    };

    /**
     * A ready pair: catalog + initialized store (catalog bound to it), a managed session with two
     * session facts, an identity session with one session fact, and one shared fact.
     */
    const openPair = async (tag) => {
        const f = `tsec12_${tag}_f_${STAMP}`;
        const c = `tsec12_${tag}_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        const store = await openStore(f, c);
        await store.initialize();
        await bind(catalog, f);
        expect((await readiness(f, c))?.state, "precondition: the pair is ready").toBe("ready");
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec12-${tag}-${STAMP}/k`;
        const K = { s1: `${ns}/s1`, s2: `${ns}/s2`, global: `${ns}/global`, ida: `${ns}/ida` };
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

    /** Add an identity session with one session fact (protected by the write stamp). */
    const addIdentityFacts = async (p) => {
        const ida = sid("ida");
        await p.catalog.createSession(ida, { model: "m", owner: ALICE, identityMode: "user" });
        await p.store.storeFact({ key: p.K.ida, value: { secret: "alice" }, sessionId: ida });
        const { rows } = await pool.query(
            `SELECT bool_and(identity_protected) AS protected, count(*)::int AS n FROM "${p.f}".facts WHERE session_id = $1`, [ida]);
        expect(rows[0].n, "precondition: the identity session has a fact").toBe(1);
        expect(rows[0].protected, "precondition: the identity fact is protected").toBe(true);
        return ida;
    };

    /** Only the shared fact is visible through every read path of `r`. */
    const expectBlocked = async (r, K, label) => {
        expect(keysOf(await r.ownSession()), `${label}: own session read`).toEqual([]);
        expect(keysOf(await r.accessible()), `${label}: accessible read`).toEqual([K.global]);
        expect(keysOf(await r.unrestricted()), `${label}: unrestricted (scope all) read`).toEqual([K.global]);
        expect(keysOf(await r.uncrawled()), `${label}: crawler queue`).toEqual([K.global]);
    };

    /** Drop the catalog of `p` while its session facts remain, with the pair's row left in `state`. */
    const dropCatalogLeaving = async (p, state) => {
        await pool.query(`UPDATE "${p.f}".facts_identity_readiness SET state = $2 WHERE cms_schema = $1`, [p.c, state]);
        await p.catalog.close();
        catalogs.splice(catalogs.indexOf(p.catalog), 1);
        await pool.query(`DROP SCHEMA "${p.c}" CASCADE`);
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${p.f}".facts WHERE session_id > ''`);
        expect(rows[0].n, "precondition: session facts remain").toBeGreaterThan(0);
        expect((await readiness(p.f, p.c))?.state, "precondition: row state").toBe(state);
    };

    /** A new process boots on (f, c) and retries the way the timer does; the row never opens. */
    const expectStaysClosed = async (p, label) => {
        resetRefusal();
        const next = await openStore(p.f, p.c);
        await expect(next.initialize(), `${label}: initialize never throws`).resolves.toBeUndefined();
        let row = await readiness(p.f, p.c);
        expect(["pending", "failed"], `${label}: after initialize the row is closed (got ${row?.state})`).toContain(row?.state);
        expect(await factsReady(p.f), `${label}: facts_identity_ready() after initialize`).toBe(false);

        // Retry: a second initialize re-attempts (the timer path), then begin by hand.
        await next.initialize();
        row = await readiness(p.f, p.c);
        expect(["pending", "failed"], `${label}: after a retry the row is closed (got ${row?.state})`).toContain(row?.state);
        const { rows } = await pool.query(`SELECT "${p.f}".facts_identity_readiness_begin($1) AS state`, [p.c]);
        expect(rows[0].state, `${label}: begin never answers absent for a closed row`).not.toBe("absent");
        expect(["pending", "failed"]).toContain((await readiness(p.f, p.c))?.state);
        expect(await factsReady(p.f), `${label}: facts_identity_ready() after retry`).toBe(false);

        const view = await next.identityReadiness();
        expect(view.ready, `${label}: the new store is not ready`).toBe(false);
        await expectBlocked(p.reads(next), p.K, `${label} (new store)`);
        await expectBlocked(p.reads(p.store), p.K, `${label} (old store)`);
        const queue = await next.readUncrawledFacts({ limit: 100 });
        expect(queue.facts.every((x) => !x.sessionId), `${label}: no session row on the crawler queue`).toBe(true);
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        resetRefusal();
        const { default: pg } = await import("pg");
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
            await closeRuntimePools().catch(() => {});
            await pool?.end();
            resetRefusal();
        }
    }, 60_000);

    it("SEC12-L1 a pending row is never downgraded to absent after its catalog is dropped while session facts remain", async () => {
        const p = await openPair("l1");
        await addIdentityFacts(p);
        await dropCatalogLeaving(p, "pending");
        await expectStaysClosed(p, "pending");
    }, 60_000);

    it("SEC12-L2 a failed row is never downgraded to absent after its catalog is dropped while session facts remain", async () => {
        const p = await openPair("l2");
        await addIdentityFacts(p);
        await dropCatalogLeaving(p, "failed");
        await expectStaysClosed(p, "failed");
    }, 60_000);

    it("SEC12-L3 mark(ok) opens a pending pair only with zero unmarked session facts", async () => {
        const p = await openPair("l3");
        await addIdentityFacts(p);
        await pool.query(`UPDATE "${p.f}".facts_identity_readiness SET state = 'pending' WHERE cms_schema = $1`, [p.c]);
        const next = await openStore(p.f, p.c);
        await next.initialize();
        expect((await readiness(p.f, p.c))?.state, "everything reconcilable: ready").toBe("ready");

        // An identity-era orphan (no catalog row anywhere) written after the reconcile: unprotected, unquarantined.
        const ghost = sid("ghost");
        await p.store.storeFact({ key: `${p.ns}/ghost`, value: { secret: "ghost" }, sessionId: ghost });
        const { rows: g } = await pool.query(
            `SELECT identity_protected, identity_quarantined_at FROM "${p.f}".facts WHERE session_id = $1`, [ghost]);
        expect(g.length, "precondition: the orphan exists").toBe(1);
        expect(g[0].identity_protected, "precondition: unprotected").toBe(false);
        expect(g[0].identity_quarantined_at, "precondition: unquarantined").toBeNull();

        await pool.query(`UPDATE "${p.f}".facts_identity_readiness SET state = 'pending' WHERE cms_schema = $1`, [p.c]);
        // WO-SEC-16: the old mark accepts no caller-supplied success and changes nothing.
        const { rows } = await pool.query(`SELECT "${p.f}".facts_identity_readiness_mark($1, TRUE, NULL, "${p.f}".facts_identity_store_generation()) AS state`, [p.c]);
        expect(rows[0].state, "mark(ok) with an unmarked session fact left does not answer ready").not.toBe("ready");
        expect(rows[0].state, "the old mark is inert").toBe("refused");
        expect((await readiness(p.f, p.c))?.state, "the row is not opened").toBe("pending");
        expect(await factsReady(p.f), "facts_identity_ready() stays FALSE").toBe(false);
        await expectBlocked(p.reads(p.store), p.K, "after a refused mark");

        // A ready row is not closed by it either (neither open nor close).
        await pool.query(`UPDATE "${p.f}".facts_identity_readiness SET state = 'ready', last_error = NULL WHERE cms_schema = $1`, [p.c]);
        const { rows: again } = await pool.query(`SELECT "${p.f}".facts_identity_readiness_mark($1, FALSE, 'x', "${p.f}".facts_identity_store_generation()) AS state`, [p.c]);
        expect(again[0].state, "the old mark is inert").toBe("refused");
        expect((await readiness(p.f, p.c))?.state, "the row is unchanged").toBe("ready");

        // Only the trusted reconcile+mark opens it, and only once no unmarked session fact is left.
        await pool.query(`UPDATE "${p.f}".facts_identity_readiness SET state = 'pending' WHERE cms_schema = $1`, [p.c]);
        await next.initialize();
        const { rows: u } = await pool.query(`SELECT "${p.f}".facts_identity_unmarked_count()::int AS n`);
        if ((await readiness(p.f, p.c))?.state === "ready") expect(u[0].n, "ready only with zero unmarked session facts").toBe(0);
        else expect(await factsReady(p.f)).toBe(false);
    }, 60_000);

    it("SEC12-L4 admission needs a ready store for the full (store identity, facts schema, CMS schema) pair", async () => {
        const p = await openPair("l4");
        // A second catalog handle for the same CMS schema N, with no facts schema bound.
        const unbound = await openCatalog(p.c);
        const err = await unbound.createSession(sid("l4-unbound"), { model: "m", owner: ALICE, identityMode: "user" })
            .then(() => null, (e) => e);
        expect(err, "a catalog with no bound facts schema is refused (matching the CMS name is not enough)").toBeTruthy();
        expect(String(err?.message)).toContain(CODE);

        expect(typeof unbound.bindIdentityFactsSchema, "PgSessionCatalog.bindIdentityFactsSchema exists").toBe("function");
        const Y = `tsec12_l4_y_${STAMP}`;
        unbound.bindIdentityFactsSchema(Y);
        const errY = await unbound.createSession(sid("l4-y"), { model: "m", owner: ALICE, identityMode: "user" })
            .then(() => null, (e) => e);
        expect(errY, "a catalog bound to facts schema Y (no ready store for Y) is refused").toBeTruthy();
        expect(String(errY?.message)).toContain(CODE);
        expect(() => unbound.bindIdentityFactsSchema(p.f), "the binding is immutable").toThrow();

        // WO-SEC-13: the store id comes live with the store's readiness check.
        const { storeId } = await p.store.identityReadiness();
        const pair = { storeId, ...p.store.identityPair() };
        expect(typeof pair.storeId, "the store's readiness carries the store identity").toBe("string");
        expect(pair.storeId.length).toBeGreaterThan(0);
        expect(pair.factsSchema).toBe(p.f);
        expect(pair.cmsSchema).toBe(p.c);
        expect(await identity.identityFactsDurableRefusal({ ...pair, factsSchema: Y }) ?? "", "facts schema Y").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal({ ...pair, storeId: "00000000-0000-4000-8000-000000000000" }) ?? "",
            "another store identity").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal({ ...pair, storeId: null }) ?? "", "unknown store identity").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal(p.c) ?? "", "a bare CMS schema name is not a pair").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal(pair), "the exact pair is admitted").toBeNull();

        expect(typeof identity.identityCatalogPair, "identityCatalogPair is exported").toBe("function");
        expect(await identity.identityCatalogPair(p.catalog), "the bound catalog's pair is the store's pair").toEqual(pair);
        const ida = sid("l4-ok");
        await p.catalog.createSession(ida, { model: "m", owner: ALICE, identityMode: "user" });
        expect((await p.catalog.getSessionIdentity(ida))?.mode).toBe("user");
    }, 60_000);
});
