/**
 * WO-SEC-10 — durable, cross-process facts identity readiness (failing-first).
 *
 * A failed identity reconciliation (facts_identity_reconcile) in ANY process sharing a facts
 * schema is recorded durably (facts migration 0016: facts_identity_readiness). Until every
 * identity catalog attached to the facts schema is reconciled again, every process's
 * session-row reads fail closed: ordinary and unrestricted (scope:all) reads, the crawler queue
 * and the stats functions return only rows without a session id — whatever the
 * PILOTSWARM_IDENTITY_SESSIONS flag. Identity sessions are refused (IDENTITY_FACTS_NOT_RECONCILED)
 * until the readiness is positive again: on the next initialize() or by the store's retry
 * timer, without a restart.
 *
 * Two CMS catalogs (X, Y, later Z and W) share ONE facts schema; each PgFactStore stands for a
 * separate process. A reconcile is made to fail by holding ROW EXCLUSIVE on the catalog's
 * sessions table, so facts_identity_attach's CREATE TRIGGER hits its 2s lock_timeout.
 *
 * DB-only (no workers, no LLM): throwaway schemas (tsec10_*), same database.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec10.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeStoreUrl, closeRuntimePools } from "../helpers/identity-runtime.js";
import * as identity from "../../dist/identity-sessions.js";

const DATABASE_URL = process.env.DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const FACTS_SCHEMA = `tsec10_facts_${STAMP}`;
const CMS_X = `tsec10_cmsx_${STAMP}`;
const CMS_Y = `tsec10_cmsy_${STAMP}`;
const CMS_Z = `tsec10_cmsz_${STAMP}`;
const CMS_W = `tsec10_cmsw_${STAMP}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec10-${tag}-${STAMP}-${++seq}`;
const NS = `sec10-${STAMP}/k`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-10 durable facts identity readiness (facts migration 0016)", () => {
    let pool, savedGate;
    let catalogX, catalogY, catalogZ, catalogW;
    let storeB, storeA, storeC, storeD;
    let managed;
    const K = {};
    const stores = [];
    const catalogs = [];
    const locks = new Set();

    const openCatalog = async (schema) => {
        const c = await PgSessionCatalog.create(DATABASE_URL, schema);
        catalogs.push(c);
        await c.initialize();
        return c;
    };
    const openStore = async (cmsSchema, opts = NO_TIMER) => {
        const s = await PgFactStore.create(await runtimeStoreUrl(DATABASE_URL, FACTS_SCHEMA, [cmsSchema]), FACTS_SCHEMA, { cmsSchema, ...opts });
        pinOnInitialize(s, DATABASE_URL, FACTS_SCHEMA);  // WO-SEC-15: pinned once it exists
        stores.push(s);
        return s;
    };
    /** Hold ROW EXCLUSIVE on <cms>.sessions in an open transaction; returns the release function. */
    const holdSessionsLock = async (cms) => {
        const client = await pool.connect();
        await client.query("BEGIN");
        await client.query(`LOCK TABLE "${cms}".sessions IN ROW EXCLUSIVE MODE`);
        let released = false;
        const release = async () => {
            if (released) return;
            released = true;
            locks.delete(release);
            try { await client.query("ROLLBACK"); } finally { client.release(); }
        };
        locks.add(release);
        return release;
    };
    const readiness = async (cms) => {
        const { rows } = await pool.query(
            `SELECT state, last_error FROM "${FACTS_SCHEMA}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
        return rows[0] ?? null;
    };
    const waitForState = async (cms, state, ms = 15_000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if ((await readiness(cms))?.state === state) return true;
            await sleep(100);
        }
        return (await readiness(cms))?.state === state;
    };

    // The B process' read paths, all expected to contain only `expected`.
    const ownSession = () => storeB.readFacts({ keyPattern: `${NS}/%`, scope: "session", limit: 100 }, { readerSessionId: managed });
    const accessible = () => storeB.readFacts({ keyPattern: `${NS}/%`, limit: 100 }, { readerSessionId: managed });
    const unrestricted = () => storeB.readFacts({ keyPattern: `${NS}/%`, limit: 100 }, { unrestricted: true });
    const uncrawled = () => storeB.readUncrawledFacts({ keyPrefix: `${NS}/`, limit: 100 });

    const expectBlocked = async () => {
        expect(keysOf(await ownSession()), "own session read").toEqual([]);
        expect(keysOf(await accessible()), "accessible read").toEqual([K.global]);
        expect(keysOf(await unrestricted()), "unrestricted read").toEqual([K.global]);
        expect(keysOf(await uncrawled()), "crawler queue").toEqual([K.global]);
        const all = await storeB.readUncrawledFacts({ limit: 100 });
        expect(all.facts.every((f) => !f.sessionId), "no session row on the crawler queue").toBe(true);
        expect(await storeB.getSessionFactsStats(managed), "session stats").toEqual([]);
        expect(await storeB.getFactsStatsForSessions([managed]), "sessions stats").toEqual([]);
        expect(await storeB.getSharedFactsStats(), "shared stats").toEqual([]);
    };
    const expectOpen = async () => {
        expect(keysOf(await ownSession())).toEqual([K.s1, K.s2].sort());
        expect(keysOf(await unrestricted())).toEqual([K.global, K.s1, K.s2].sort());
        expect(keysOf(await uncrawled())).toEqual([K.global, K.s1, K.s2].sort());
        expect((await storeB.getSessionFactsStats(managed)).length).toBeGreaterThan(0);
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        resetRefusal();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
        catalogX = await openCatalog(CMS_X);
        catalogY = await openCatalog(CMS_Y);
        catalogZ = await openCatalog(CMS_Z);
        catalogW = await openCatalog(CMS_W);

        storeB = await openStore(CMS_X);
        await storeB.initialize();
        // WO-SEC-12: identity admission needs catalog X's full pair (client/worker bind it in start()).
        catalogX.bindIdentityFactsSchema(FACTS_SCHEMA);
        // WO-SEC-14: the catalog was created here, so it records its store binding (CMS 0108).
        await catalogX.establishIdentityStoreBinding();
        managed = sid("managed");
        await catalogX.createSession(managed, { model: "m", owner: ALICE });
        K.s1 = `${NS}/s1`;
        K.s2 = `${NS}/s2`;
        K.global = `${NS}/global`;
        await storeB.storeFact({ key: K.s1, value: { n: 1 }, sessionId: managed });
        await storeB.storeFact({ key: K.s2, value: { n: 2 }, sessionId: managed });
        await storeB.storeFact({ key: K.global, value: { n: 0 }, shared: true });
        const { rows } = await pool.query(`SELECT key, session_id FROM "${FACTS_SCHEMA}".facts WHERE key = $1`, [K.global]);
        expect(rows[0]?.session_id ?? null, "the global fact has no session id").toBeNull();
    }, 60_000);

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        try {
            for (const release of [...locks]) await release().catch(() => {});
            for (const s of stores) await s?.close?.().catch(() => {});
            for (const c of catalogs) await c?.close?.().catch(() => {});
        } finally {
            for (const schema of [FACTS_SCHEMA, CMS_X, CMS_Y, CMS_Z, CMS_W]) {
                await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            }
            await closeRuntimePools().catch(() => {});
            await pool?.end();
            resetRefusal();
        }
    }, 60_000);

    it("SEC10-G1 a failed reconcile in another process durably hides session rows from every read, flag on or off", async () => {
        expect((await readiness(CMS_X))?.state, "B reconciled").toBe("ready");
        await expectOpen();

        const releaseY = await holdSessionsLock(CMS_Y);
        storeA = await openStore(CMS_Y);
        await expect(storeA.initialize()).resolves.toBeUndefined();
        const row = await readiness(CMS_Y);
        expect(row?.state, "A's failure is durable").toBe("failed");
        expect(row?.last_error ?? "").toBeTruthy();

        await expectBlocked();
        const view = await storeB.identityReadiness?.();
        expect(view?.ready, "B's durable view").toBe(false);
        expect(view?.reason ?? "").toBeTruthy();
        expect(identity.identityFactsRefusal() ?? "").toContain(CODE);
        expect(await identity.identityFactsDurableRefusal?.() ?? "").toContain(CODE);

        K.releaseY = releaseY;
        // The DB gate does not depend on the identity-sessions flag. WO-SEC-16: the store was
        // opened for identity use, so with the flag off its reads are refused outright.
        delete process.env[GATE];
        try {
            for (const read of [ownSession, accessible, unrestricted, uncrawled]) {
                const err = await read().then(() => null, (e) => e);
                expect(String(err?.message ?? ""), "flag-off read of a held store").toContain("IDENTITY_FACTS_STORE_HELD");
            }
        } finally {
            process.env[GATE] = "1";
        }
    }, 30_000);

    it("SEC10-G2 the crawler queue carries no session row while not ready", async () => {
        expect((await readiness(CMS_Y))?.state).toBe("failed");
        const queue = await storeB.readUncrawledFacts({ limit: 100 });
        expect(queue.facts.length).toBeGreaterThan(0);
        expect(queue.facts.every((f) => !f.sessionId)).toBe(true);
        expect(keysOf(await uncrawled())).toEqual([K.global]);
    }, 30_000);

    it("SEC10-G3 the next initialize() of the failed process recovers; reads and identity mode come back", async () => {
        await K.releaseY?.();
        await storeA.initialize();
        expect((await readiness(CMS_Y))?.state).toBe("ready");
        await expectOpen();
        expect(await storeB.identityReadiness?.()).toMatchObject({ ready: true, reason: null, storeId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(await storeA.identityReadiness?.()).toMatchObject({ ready: true, reason: null, storeId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(identity.identityFactsRefusal()).toBeNull();
    }, 30_000);

    it("SEC10-G4 the retry timer recovers a failed reconcile without initialize() or a restart", async () => {
        const releaseZ = await holdSessionsLock(CMS_Z);
        storeC = await openStore(CMS_Z, { identityRetryBaseMs: 200, identityRetryMaxMs: 400, identityPollMs: 1_000 });
        await storeC.initialize();
        expect((await readiness(CMS_Z))?.state).toBe("failed");
        await expectBlocked();

        await releaseZ();
        expect(await waitForState(CMS_Z, "ready", 15_000), "timer reconciled").toBe(true);
        await expectOpen();
        // WO-SEC-11: admission is checked for the configured catalog's pair (B serves CMS_X).
        // WO-SEC-12: the full pair (database, facts schema, CMS schema), not a bare CMS schema string.
        expect(await identity.identityFactsDurableRefusal?.(await identity.identityCatalogPair(catalogX))).toBeNull();
        expect(identity.identityFactsRefusal()).toBeNull();
    }, 40_000);

    it("SEC10-G5 identity sessions are refused while not ready and allowed after recovery", async () => {
        expect(await identity.identityFactsDurableRefusal?.(await identity.identityCatalogPair(catalogX)), "precondition: ready").toBeNull();
        const releaseW = await holdSessionsLock(CMS_W);
        storeD = await openStore(CMS_W);
        await storeD.initialize();
        expect((await readiness(CMS_W))?.state).toBe("failed");

        const refused = sid("refused");
        const err = await catalogX.createSession(refused, { model: "m", owner: ALICE, identityMode: "user" }).then(() => null, (e) => e);
        expect(err, "identity create refused").toBeTruthy();
        expect(err.code).toBe("IDENTITY_SESSIONS_DISABLED");
        expect(String(err.message)).toContain(CODE);
        expect(await catalogX.getSession(refused)).toBeNull();

        // Managed sessions still work.
        const m2 = sid("managed2");
        await catalogX.createSession(m2, { model: "m", owner: ALICE });
        expect((await catalogX.getSessionIdentity(m2))?.mode).toBe("managed");

        await releaseW();
        await storeD.initialize();
        expect((await readiness(CMS_W))?.state).toBe("ready");
        const allowed = sid("allowed");
        await catalogX.createSession(allowed, { model: "m", owner: ALICE, identityMode: "user" });
        expect((await catalogX.getSessionIdentity(allowed))?.mode).toBe("user");
    }, 40_000);
});
