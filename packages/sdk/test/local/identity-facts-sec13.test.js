/**
 * WO-SEC-13 — readiness rows are trusted only under the current rule epoch and the store's own
 * identity; the admission pair is (store id, facts schema, CMS schema) with the store id read
 * live (failing-first).
 *
 * - L1: a pre-0019 'ready' row (rule_epoch NULL) with an unmarked identity-session fact is not
 *   ready: facts_identity_ready()/pair_ready are FALSE, every session-row read is closed and
 *   admission is refused; 0019's fix-up closes such a row; a fresh successful reconcile reopens it.
 * - L2: the epoch alone gates: a 'ready' row with zero unmarked facts but rule_epoch NULL is not
 *   ready until mark(ok) / the store's reconcile re-stamps it.
 * - L3: the store identity table facts_identity_store exists after initialize; dropping it closes
 *   readiness, reads and admission (initialize does not re-admit).
 * - L4: swapping the store id (UPDATE facts_identity_store) refuses admission at once (no cached
 *   identity); a fresh catalog + store on the same schemas is admitted only after a reconcile
 *   stamps the new id, while the old catalog object stays refused (bind-once).
 *
 * Each case uses its own throwaway schemas (tsec13_<tag>_{f,c}_<stamp>), dropped in afterAll.
 * DB-only (no workers, no LLM).
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec13.test.js
 */

import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeStoreUrl, closeRuntimePools } from "../helpers/identity-runtime.js";
import { FACTS_MIGRATIONS } from "../../dist/facts-migrations.js";
import * as identity from "../../dist/identity-sessions.js";

const DATABASE_URL = process.env.DATABASE_URL ?? process.env.PS_TEST_DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec13-${tag}-${STAMP}-${++seq}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const bind = async (catalog, factsSchema) => {
    if (typeof catalog?.bindIdentityFactsSchema === "function") catalog.bindIdentityFactsSchema(factsSchema);
    // WO-SEC-14: a catalog created by this process records its store binding (CMS 0108).
    if (typeof catalog?.establishIdentityStoreBinding === "function") await catalog.establishIdentityStoreBinding();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-13 epoch-gated facts identity readiness and store-owned identity (facts migration 0019)", () => {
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
            `SELECT * FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
        return rows[0] ?? null;
    };
    const factsReady = async (f) => {
        const { rows } = await pool.query(`SELECT "${f}".facts_identity_ready() AS ready`);
        return rows[0]?.ready;
    };
    const pairReady = async (f, cms) => {
        const { rows } = await pool.query(`SELECT "${f}".facts_identity_pair_ready($1) AS ready`, [cms]);
        return rows[0]?.ready;
    };
    const liveStoreId = async (f) => {
        const { rows } = await pool.query(`SELECT "${f}".facts_identity_store_id()::text AS id`);
        return rows[0]?.id ?? null;
    };
    const storeTableExists = async (f) => {
        const { rows } = await pool.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [`"${f}".facts_identity_store`]);
        return rows[0]?.present === true;
    };
    /** Admission for a catalog's own pair (what create/start/resume run). */
    const admission = async (catalog) => identity.identityFactsDurableRefusal(await identity.identityCatalogPair(catalog));
    const createIdentity = (catalog, tag) =>
        catalog.createSession(sid(tag), { model: "m", owner: ALICE, identityMode: "user" }).then(() => null, (e) => e);

    /** Simulate a row written before 0019: state 'ready', no epoch (tolerant where the column does not exist). */
    const makePre0019Ready = async (f, cms) => {
        await pool.query(`UPDATE "${f}".facts_identity_readiness SET state = 'ready', last_error = NULL WHERE cms_schema = $1`, [cms]);
        try {
            await pool.query(`UPDATE "${f}".facts_identity_readiness SET rule_epoch = NULL WHERE cms_schema = $1`, [cms]);
        } catch {
            // Before 0019 the column does not exist: every row is pre-0019 anyway.
        }
        expect((await readiness(f, cms))?.state, "precondition: the row says ready").toBe("ready");
    };

    /**
     * A ready pair: catalog + initialized store (catalog bound to it), a managed session with two
     * session facts and one shared fact.
     */
    const openPair = async (tag) => {
        const f = `tsec13_${tag}_f_${STAMP}`;
        const c = `tsec13_${tag}_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        const store = await openStore(f, c);
        await store.initialize();
        await bind(catalog, f);
        expect((await readiness(f, c))?.state, "precondition: the pair is ready").toBe("ready");
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec13-${tag}-${STAMP}/k`;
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

    /** Unmark the identity session's fact (as a pre-0018 write would have left it). */
    const unmark = async (p, ida) => {
        await pool.query(`ALTER TABLE "${p.f}".facts DISABLE TRIGGER facts_identity_stamp`);
        try {
            await pool.query(`UPDATE "${p.f}".facts SET identity_protected = FALSE WHERE session_id = $1`, [ida]);
        } finally {
            await pool.query(`ALTER TABLE "${p.f}".facts ENABLE TRIGGER facts_identity_stamp`);
        }
        const { rows } = await pool.query(`SELECT bool_or(identity_protected) AS protected FROM "${p.f}".facts WHERE session_id = $1`, [ida]);
        expect(rows[0].protected, "precondition: the identity fact is unmarked").toBe(false);
    };

    /** Only the shared fact is visible through every read path of `r`. */
    const expectBlocked = async (r, K, label) => {
        expect(keysOf(await r.ownSession()), `${label}: own session read`).toEqual([]);
        expect(keysOf(await r.accessible()), `${label}: accessible read`).toEqual([K.global]);
        expect(keysOf(await r.unrestricted()), `${label}: unrestricted (scope all) read`).toEqual([K.global]);
        expect(keysOf(await r.uncrawled()), `${label}: crawler queue`).toEqual([K.global]);
    };

    /**
     * WO-SEC-15: with the flag on and no readable store identity, the external pin cannot match:
     * every read path (shared facts included) is refused, stricter than the identity-only block.
     */
    const expectPinRefused = async (r, label) => {
        for (const [name, read] of Object.entries(r)) {
            await expect(read(), `${label}: ${name} read`).rejects.toThrow(/IDENTITY_FACTS_STORE_PIN_MISMATCH/);
        }
    };

    /** The row is open again: stamped with epoch 19 and the live store id. */
    const expectStamped = async (p, label) => {
        const row = await readiness(p.f, p.c);
        expect(row?.state, `${label}: ready`).toBe("ready");
        expect(Number(row?.rule_epoch), `${label}: rule epoch`).toBe(19);
        expect(row?.store_id, `${label}: stamped with the live store id`).toBe(await liveStoreId(p.f));
        expect(await pairReady(p.f, p.c), `${label}: pair_ready`).toBe(true);
        expect(await factsReady(p.f), `${label}: facts_identity_ready()`).toBe(true);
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

    it("SEC13-L1 a pre-0019 ready row with an unmarked identity fact is not trusted until a fresh reconcile", async () => {
        const p = await openPair("l1");
        const ida = await addIdentityFacts(p);
        await unmark(p, ida);
        await makePre0019Ready(p.f, p.c);

        expect(await factsReady(p.f), "facts_identity_ready() does not trust a pre-0019 ready row").toBe(false);
        expect(await pairReady(p.f, p.c), "facts_identity_pair_ready() does not trust a pre-0019 ready row").toBe(false);
        await expectBlocked(p.reads(p.store), p.K, "pre-0019 ready row");
        const queue = await p.store.readUncrawledFacts({ limit: 1000 });
        expect(queue.facts.every((x) => !x.sessionId), "no session row on the crawler queue").toBe(true);
        expect(await admission(p.catalog) ?? "", "admission refused").toContain(CODE);
        expect((await p.store.identityReadiness()).ready, "the store is not ready").toBe(false);
        const err = await createIdentity(p.catalog, "l1-refused");
        expect(String(err?.message), "identity create refused").toContain(CODE);

        // 0019's fix-up (idempotent) closes a ready row while session facts are unmarked.
        const m19 = FACTS_MIGRATIONS(p.f).find((m) => m.version === "0019");
        expect(m19, "facts migration 0019 exists").toBeTruthy();
        await pool.query(m19.sql);
        const fixed = await readiness(p.f, p.c);
        expect(fixed?.state, "0019 fix-up: ready + unmarked -> pending").toBe("pending");
        expect(fixed?.last_error).toBe("0019: ready row with unmarked session facts");
        await expectBlocked(p.reads(p.store), p.K, "after the 0019 fix-up");

        // A fresh successful reconcile (the store's retry path) marks the fact and stamps the row.
        await p.store.initialize();
        await expectStamped(p, "after a fresh reconcile");
        const { rows } = await pool.query(`SELECT bool_and(identity_protected) AS protected FROM "${p.f}".facts WHERE session_id = $1`, [ida]);
        expect(rows[0].protected, "the reconcile marked the identity fact").toBe(true);
        expect(keysOf(await p.reads(p.store).ownSession()), "session rows readable again").toEqual([p.K.s1, p.K.s2].sort());
        expect(await admission(p.catalog), "admitted again").toBeNull();
        expect(await createIdentity(p.catalog, "l1-ok"), "identity create admitted").toBeNull();
    }, 60_000);

    it("SEC13-L2 the rule epoch alone gates: a ready row with zero unmarked facts but no epoch is closed until re-stamped", async () => {
        const p = await openPair("l2");
        await addIdentityFacts(p);
        expect(await admission(p.catalog), "precondition: admitted").toBeNull();
        await makePre0019Ready(p.f, p.c);
        const { rows: u } = await pool.query(`SELECT "${p.f}".facts_identity_unmarked_count()::int AS n`);
        expect(u[0].n, "precondition: zero unmarked session facts").toBe(0);

        expect(await pairReady(p.f, p.c), "facts_identity_pair_ready() is FALSE without the epoch").toBe(false);
        expect(await factsReady(p.f), "facts_identity_ready() is FALSE without the epoch").toBe(false);
        expect(await admission(p.catalog) ?? "", "admission refused").toContain(CODE);
        await expectBlocked(p.reads(p.store), p.K, "no epoch");

        // WO-SEC-16: the old mark(ok) no longer re-stamps it (inert); only the trusted reconcile does.
        const { rows } = await pool.query(`SELECT "${p.f}".facts_identity_readiness_mark($1, TRUE, NULL, "${p.f}".facts_identity_store_generation()) AS state`, [p.c]);
        expect(rows[0].state).toBe("refused");
        expect(await pairReady(p.f, p.c), "still no epoch after the old mark").toBe(false);
        expect(await admission(p.catalog) ?? "", "still refused after the old mark").toContain(CODE);

        expect((await p.store.identityReadiness()).ready, "the store sees the stale row as not ready").toBe(false);
        await p.store.initialize();
        await expectStamped(p, "after the store's reconcile");
        expect(await admission(p.catalog), "admitted after the store's reconcile").toBeNull();
    }, 60_000);

    it("SEC13-L3 without the store identity table nothing is ready and admission is refused", async () => {
        const p = await openPair("l3");
        expect(await storeTableExists(p.f), "facts_identity_store exists after initialize").toBe(true);
        expect(await admission(p.catalog), "precondition: admitted").toBeNull();

        await pool.query(`DROP TABLE "${p.f}".facts_identity_store`);
        expect(await liveStoreId(p.f), "facts_identity_store_id() is NULL").toBeNull();
        expect((await identity.identityCatalogPair(p.catalog)).storeId, "the catalog's pair has no store id").toBeNull();
        expect(await admission(p.catalog) ?? "", "admission refused").toContain(CODE);
        const view = await p.store.identityReadiness();
        expect(view.ready, "readiness not ready").toBe(false);
        expect(view.storeId ?? null).toBeNull();
        expect(await factsReady(p.f)).toBe(false);
        expect(await pairReady(p.f, p.c)).toBe(false);
        await expectPinRefused(p.reads(p.store), "no store table");

        // A retry does not re-admit (the table is not recreated; mark records the missing identity).
        await p.store.initialize();
        expect(await storeTableExists(p.f), "initialize does not recreate the table").toBe(false);
        // WO-SEC-16: the in-statement pin gate refuses the trusted reconcile+mark (no live store id
        // matches the pin), so the row is never re-opened; readiness stays closed.
        expect(await factsReady(p.f), "still not ready after a retry").toBe(false);
        expect(await pairReady(p.f, p.c), "the pair is still not ready after a retry").toBe(false);
        expect((await p.store.identityReadiness()).ready).toBe(false);
        expect(await admission(p.catalog) ?? "").toContain(CODE);
        expect(String((await createIdentity(p.catalog, "l3"))?.message)).toContain(CODE);
        await expectPinRefused(p.reads(p.store), "after a retry");
    }, 60_000);

    it("SEC13-L4 a swapped store id refuses at once and stays refused until an owner rotation and a fresh reconcile", async () => {
        const p = await openPair("l4");
        const before = await identity.identityCatalogPair(p.catalog);
        expect(typeof before.storeId, "the catalog's pair carries the store id").toBe("string");
        const oldId = await liveStoreId(p.f);
        expect(before.storeId).toBe(oldId);
        expect(before.factsSchema).toBe(p.f);
        expect(before.cmsSchema).toBe(p.c);
        expect(await admission(p.catalog), "precondition: admitted").toBeNull();

        await pool.query(`UPDATE "${p.f}".facts_identity_store SET store_id = md5(random()::text || clock_timestamp()::text)::uuid`);
        const newId = await liveStoreId(p.f);
        expect(newId).not.toBe(oldId);

        expect((await identity.identityCatalogPair(p.catalog)).storeId, "old catalog: live value differs from its binding").toBeNull();
        expect(await admission(p.catalog) ?? "", "refused right after the swap (no cached identity)").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal({ storeId: oldId, factsSchema: p.f, cmsSchema: p.c }) ?? "",
            "the old store id no longer admits").toContain(CODE);
        expect(await pairReady(p.f, p.c), "the row's store id differs from the live one").toBe(false);

        // WO-SEC-14: a catalog never adopts a swapped store id (no trust-on-first-use): a fresh
        // catalog handle and a re-stamping reconcile are both still refused.
        const fresh = await openCatalog(p.c);
        await bind(fresh, p.f);
        expect((await identity.identityCatalogPair(fresh)).storeId, "fresh catalog: binding differs from the live id").toBeNull();
        expect(await admission(fresh) ?? "", "fresh catalog refused").toContain(CODE);

        const next = await openStore(p.f, p.c);
        await next.initialize();
        expect((await readiness(p.f, p.c))?.store_id, "the reconcile stamped the new id").toBe(newId);
        expect(await admission(fresh) ?? "", "fresh catalog still refused after the re-stamp").toContain(CODE);
        expect(String((await createIdentity(fresh, "l4-fresh"))?.message), "identity create on the fresh catalog").toContain(CODE);
        expect((await identity.identityCatalogPair(p.catalog)).storeId).toBeNull();
        expect(await admission(p.catalog) ?? "").toContain(CODE);
        expect(String((await createIdentity(p.catalog, "l4-old"))?.message), "old catalog refused").toContain(CODE);

        // Only the owner's rotation re-binds the catalog, and a fresh reconcile must stamp its new id.
        const { rotateIdentityFactsStore } = await import("../../dist/identity-store-rotation.js");
        // WO-SEC-16: the maintenance operation, scoped to the catalog and facts store, as the owner role.
        const rotated = await rotateIdentityFactsStore({ isAdmin: true }, { pool, factsSchema: p.f, cmsSchema: p.c });
        expect(rotated.storeId).not.toBe(newId);
        expect(await admission(fresh) ?? "", "refused after the rotation until a reconcile").toContain(CODE);
        await next.initialize();
        expect((await readiness(p.f, p.c))?.store_id, "the reconcile stamped the rotated id").toBe(rotated.storeId);
        expect(await admission(fresh), "admitted after rotation + reconcile").toBeNull();
        expect(await createIdentity(fresh, "l4-rotated"), "identity create after rotation + reconcile").toBeNull();
    }, 60_000);
});
