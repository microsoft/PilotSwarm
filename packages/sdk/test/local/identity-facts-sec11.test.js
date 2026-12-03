/**
 * WO-SEC-11 — facts identity readiness is positive only for a real, registered (facts, CMS) pair
 * (failing-first).
 *
 * - A missing readiness row is NOT ready: with session facts present and the pair's row deleted, every
 *   session-row read fails closed and identity admission is refused.
 * - A pending/failed pair keeps blocking after its catalog is gone while session facts remain.
 * - A failed readiness registration (facts_identity_readiness_begin errors) never ends ready.
 * - The admin tombstone aggregate returns no counts while not ready.
 *
 * Each case uses its own throwaway schemas (tsec11_<tag>_{f,c}_<stamp>), dropped in afterAll. Only
 * pre-0017 objects are touched, so every case fails on a behavioural assertion at HEAD.
 *
 * DB-only (no workers, no LLM).
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec11.test.js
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
const sid = (tag) => `sec11-${tag}-${STAMP}-${++seq}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-11 facts identity readiness for the actual pair (facts migration 0017)", () => {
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
        const { rows } = await pool.query(`SELECT state FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
        return rows[0]?.state ?? null;
    };

    /**
     * A ready pair: catalog + initialized store, a managed session with two session facts and one
     * shared fact. Returns the schema names, handles, keys and read helpers (for any store).
     */
    const openPair = async (tag) => {
        const f = `tsec11_${tag}_f_${STAMP}`;
        const c = `tsec11_${tag}_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        const store = await openStore(f, c);
        await store.initialize();
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec11-${tag}-${STAMP}/k`;
        const K = { s1: `${ns}/s1`, s2: `${ns}/s2`, global: `${ns}/global` };
        await store.storeFact({ key: K.s1, value: { n: 1 }, sessionId: managed });
        await store.storeFact({ key: K.s2, value: { n: 2 }, sessionId: managed });
        await store.storeFact({ key: K.global, value: { n: 0 }, shared: true });
        expect(await readiness(f, c), "precondition: the pair is ready").toBe("ready");
        const reads = (s) => ({
            ownSession: () => s.readFacts({ keyPattern: `${ns}/%`, scope: "session", limit: 100 }, { readerSessionId: managed }),
            accessible: () => s.readFacts({ keyPattern: `${ns}/%`, limit: 100 }, { readerSessionId: managed }),
            unrestricted: () => s.readFacts({ keyPattern: `${ns}/%`, limit: 100 }, { unrestricted: true }),
            uncrawled: () => s.readUncrawledFacts({ keyPrefix: `${ns}/`, limit: 100 }),
        });
        expect(keysOf(await reads(store).ownSession()), "precondition: session rows readable").toEqual([K.s1, K.s2].sort());
        return { f, c, catalog, store, managed, K, reads };
    };

    /** Only the shared fact is visible through every read path of `r`. */
    const expectBlocked = async (r, K, label) => {
        expect(keysOf(await r.ownSession()), `${label}: own session read`).toEqual([]);
        expect(keysOf(await r.accessible()), `${label}: accessible read`).toEqual([K.global]);
        expect(keysOf(await r.unrestricted()), `${label}: unrestricted (scope all) read`).toEqual([K.global]);
        expect(keysOf(await r.uncrawled()), `${label}: crawler queue`).toEqual([K.global]);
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

    it("SEC11-L1 a deleted readiness row is not ready: session rows hidden from another process, identity admission refused", async () => {
        const { f, c, catalog, managed, K, reads } = await openPair("l1");
        await pool.query(`DELETE FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [c]);
        expect(await readiness(f, c), "precondition: the row is gone").toBeNull();

        // A second process (never initialized) reads through the database gate alone.
        const other = await openStore(f, c);
        await expectBlocked(reads(other), K, "second store");
        expect(await other.getSessionFactsStats(managed), "second store: session stats").toEqual([]);

        const refusal = await identity.identityFactsDurableRefusal(c);
        expect(refusal ?? "", "durable refusal for the configured pair").toContain(CODE);
        const err = await catalog.createSession(sid("l1-ida"), { model: "m", owner: ALICE, identityMode: "user" })
            .then(() => null, (e) => e);
        expect(err, "identity create refused").toBeTruthy();
        expect(String(err?.message)).toContain(CODE);
    }, 60_000);

    it("SEC11-L2 a pending pair keeps blocking session reads after its catalog is dropped while session facts remain", async () => {
        const { f, c, catalog, store, K, reads } = await openPair("l2");
        await pool.query(`UPDATE "${f}".facts_identity_readiness SET state = 'pending' WHERE cms_schema = $1`, [c]);
        await catalog.close();
        catalogs.splice(catalogs.indexOf(catalog), 1);
        await pool.query(`DROP SCHEMA "${c}" CASCADE`);
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${f}".facts WHERE session_id > ''`);
        expect(rows[0].n, "precondition: session facts remain").toBeGreaterThan(0);

        await expectBlocked(reads(store), K, "ordinary/crawler/scope all");
        const queue = await store.readUncrawledFacts({ limit: 100 });
        expect(queue.facts.every((x) => !x.sessionId), "no session row on the crawler queue").toBe(true);
    }, 60_000);

    it("SEC11-L3 a failed readiness registration never reports ready and leaves session reads blocked", async () => {
        const { f, c, K, reads } = await openPair("l3");
        // Make every later registration of this schema fail. WO-SEC-16: registration is the trusted
        // facts_identity_reconcile_and_mark, which calls facts_identity_reconcile.
        await pool.query(`ALTER FUNCTION "${f}".facts_identity_reconcile(TEXT) RENAME TO facts_identity_reconcile_broken`);
        resetRefusal();
        const next = await openStore(f, c);
        await expect(next.initialize(), "initialize never throws for identity problems").resolves.toBeUndefined();
        const view = await next.identityReadiness?.();
        expect(view?.ready, "never ready after a failed registration").toBe(false);
        expect(view?.reason ?? "").toBeTruthy();
        expect(identity.identityFactsRefusal() ?? "", "refusal recorded").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal(c) ?? "").toContain(CODE);
        await expectBlocked(reads(next), K, "after failed registration");
    }, 60_000);

    it("SEC11-L4 the tombstone aggregate returns no counts while not ready", async () => {
        const { f, c, store } = await openPair("l4");
        const before = await store.getFactsTombstoneStats(3600);
        expect(typeof before?.pendingTotal, "precondition: counts while ready").toBe("number");
        await pool.query(`UPDATE "${f}".facts_identity_readiness SET state = 'failed' WHERE cms_schema = $1`, [c]);
        const err = await store.getFactsTombstoneStats(3600).then(() => null, (e) => e);
        expect(err, "no counts while not ready").toBeTruthy();
        expect(err?.code).toBe(CODE);
        expect(String(err?.message)).toContain(CODE);
    }, 60_000);
});
