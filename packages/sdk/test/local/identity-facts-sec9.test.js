/**
 * WO-SEC-9 item 2 — legacy orphan facts (failing-first).
 *
 * - A fact whose session_id has no CMS row at all, written in the identity era (on or after
 *   CMS migration 0106 was applied), may belong to an identity session that is gone: the
 *   facts store's initialize (facts_identity_reconcile) quarantines it — protected, stamped
 *   identity_quarantined_at, its session id tombstoned — so it is hidden from everyone.
 * - An orphan older than the identity era is left alone.
 * - A hard-deleted identity session leaves a tombstone: a later write for its session id (a
 *   write racing the delete) is still protected and hidden.
 * - A store that cannot reconcile refuses identity mode (IDENTITY_FACTS_NOT_RECONCILED);
 *   managed sessions keep working.
 * Enforced by facts migration 0015 + PgFactStore.initialize.
 *
 * DB-only (no workers, no LLM): throwaway CMS + facts schemas, same database.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec9.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeFactsUrl, dropRuntimeLogin } from "../helpers/identity-runtime.js";
import * as identity from "../../dist/identity-sessions.js";

const DATABASE_URL = process.env.DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const CMS_SCHEMA = `tsec9_cms_${STAMP}`;
const FACTS_SCHEMA = `tsec9_facts_${STAMP}`;
const MISSING_CMS_SCHEMA = `tsec9_nocms_${STAMP}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const CODE = "IDENTITY_FACTS_NOT_RECONCILED";

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
const BOB = persona("bob");
const CAROL = persona("carol");
const principal = (p) => ({ provider: p.provider, subject: p.subject });
let seq = 0;
const sid = (tag) => `sec9-${tag}-${STAMP}-${++seq}`;
const P = `sec9-${STAMP}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-9 legacy orphan facts (facts migration 0015)", () => {
    let catalog, store, pool, savedGate;
    let aliceRoot, bobRoot, managed;
    const extraStores = [];

    const openStore = async (cmsSchema = CMS_SCHEMA) => {
        const s = await PgFactStore.create(await runtimeFactsUrl(pool, DATABASE_URL, FACTS_SCHEMA, [cmsSchema]), FACTS_SCHEMA, { cmsSchema });
        extraStores.push(s);
        await s.initialize();
        return s;
    };
    const factRows = async (sessionId) => {
        const { rows } = await pool.query(
            `SELECT key, identity_protected, identity_quarantined_at FROM "${FACTS_SCHEMA}".facts WHERE session_id = $1 ORDER BY key`,
            [sessionId]);
        return rows;
    };
    const tombstoned = async (sessionId) => {
        const { rows } = await pool.query(
            `SELECT count(*)::int AS n FROM "${FACTS_SCHEMA}".facts_identity_tombstones WHERE session_id = $1`, [sessionId]);
        return rows[0].n === 1;
    };
    const identityEra = async () => {
        const { rows } = await pool.query(
            `SELECT applied_at FROM "${CMS_SCHEMA}".schema_migrations WHERE version = '0106'`);
        expect(rows[0]?.applied_at, "CMS 0106 applied").toBeTruthy();
        return rows[0].applied_at;
    };
    // Every read path that must not return `keys`: non-owner, owner principal, shared scope, granted ids, crawler.
    const expectHidden = async (s, ns, sessionId, only) => {
        const all = { keyPattern: `${ns}/%`, limit: 500 };
        expect(keysOf(await s.readFacts(all, { unrestricted: true }))).toEqual(only);
        expect(keysOf(await s.readFacts(all, { unrestricted: true, principal: principal(BOB) }))).toEqual(only);
        expect(keysOf(await s.readFacts(all, { unrestricted: true, principal: principal(ALICE), readerSessionId: aliceRoot }))).toEqual([]);
        expect(keysOf(await s.readFacts({ ...all, scope: "shared" }))).toEqual([]);
        expect(keysOf(await s.readFacts(all, { readerSessionId: managed, grantedSessionIds: [sessionId] }))).toEqual(only);
        expect(keysOf(await s.readFacts(all, { readerSessionId: sessionId }))).toEqual([]);
        expect(keysOf(await s.readUncrawledFacts({ keyPrefix: `${ns}/`, limit: 500 }))).toEqual(only);
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
        resetRefusal();
        catalog = await PgSessionCatalog.create(DATABASE_URL, CMS_SCHEMA);
        await catalog.initialize();
        const { default: pg } = await import("pg");
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
        // WO-SEC-16: the owner migrates the facts schema; the deployment pins it before the store (a runtime
        // role, never the owner) first reconciles.
        const runtimeUrl = await runtimeFactsUrl(pool, DATABASE_URL, FACTS_SCHEMA, [CMS_SCHEMA]);
        await pinIdentityStore(pool, FACTS_SCHEMA);
        store = await PgFactStore.create(runtimeUrl, FACTS_SCHEMA, { cmsSchema: CMS_SCHEMA });
        await store.initialize();
        // WO-SEC-12: identity admission needs the catalog's full pair (client/worker bind it in start()).
        catalog.bindIdentityFactsSchema(FACTS_SCHEMA);
        // WO-SEC-14: the catalog was created here, so it records its store binding (CMS 0108).
        await catalog.establishIdentityStoreBinding();
        // WO-SEC-15: the deployment pins the facts store once it exists.
        await pinIdentityStore(pool, FACTS_SCHEMA);
        aliceRoot = sid("alice-root");
        bobRoot = sid("bob-root");
        managed = sid("managed");
        await catalog.createSession(aliceRoot, { model: "m", owner: ALICE, identityMode: "user" });
        await catalog.createSession(bobRoot, { model: "m", owner: BOB, identityMode: "user" });
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        expect((await catalog.getSessionIdentity(managed))?.mode).toBe("managed");
    });

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        resetRefusal();
        try {
            for (const s of [store, ...extraStores]) await s?.close?.().catch(() => {});
            await catalog?.close?.();
        } finally {
            for (const schema of [FACTS_SCHEMA, CMS_SCHEMA]) {
                await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            }
            await dropRuntimeLogin(pool).catch(() => {});
            await pool?.end();
        }
    });

    it("SEC9-F1 an identity-era fact whose session has no CMS row is quarantined by initialize and hidden", async () => {
        const ghost = sid("ghost");   // no CMS row: e.g. an identity session hard-deleted before 0014's cascade existed
        const ns = `${P}/quarantine`;
        const K = { own: `${ns}/own`, shared: `${ns}/shared`, managed: `${ns}/managed` };
        await store.storeFact({ key: K.own, value: { secret: "ghost" }, sessionId: ghost });
        await store.storeFact({ key: K.shared, value: { secret: "ghost-shared" }, shared: true, sessionId: ghost });
        await store.storeFact({ key: K.managed, value: 1, sessionId: managed });
        const era = await identityEra();

        // Pre-reconcile: unprotected (no identity row to stamp from), readable like a legacy fact.
        expect((await factRows(ghost)).map((r) => r.identity_protected)).toEqual([false, false]);
        expect(keysOf(await store.readFacts({ keyPattern: `${ns}/%`, limit: 500 }, { unrestricted: true })))
            .toEqual([K.own, K.managed, K.shared].sort());
        const { rows: ages } = await pool.query(
            `SELECT bool_and(GREATEST(created_at, updated_at) >= $2) AS after FROM "${FACTS_SCHEMA}".facts WHERE session_id = $1`, [ghost, era]);
        expect(ages[0].after, "written after the 0106 cutoff").toBe(true);

        // Next boot of a process with a facts store: initialize reconciles.
        const booted = await openStore();
        const rows = await factRows(ghost);
        expect(rows).toHaveLength(2);
        for (const r of rows) {
            expect(r.identity_protected, r.key).toBe(true);
            expect(r.identity_quarantined_at, r.key).toBeTruthy();
        }
        expect(await tombstoned(ghost)).toBe(true);
        for (const s of [booted, store]) await expectHidden(s, ns, ghost, [K.managed]);
        expect(identity.identitySessionsDisabledReason(process.env, { catalog }) ?? "").not.toContain(CODE);

        // Idempotent; a later write for the quarantined session id stays protected.
        await openStore();
        await store.storeFact({ key: `${ns}/later`, value: { secret: "later" }, sessionId: ghost });
        expect((await factRows(ghost)).every((r) => r.identity_protected)).toBe(true);
        await expectHidden(store, ns, ghost, [K.managed]);
    });

    it("SEC9-F2 a legacy orphan older than the identity era (CMS 0106) is not quarantined", async () => {
        const legacy = sid("legacy");
        const ns = `${P}/legacy`;
        const key = `${ns}/old`;
        await store.storeFact({ key, value: { note: "pre-identity" }, sessionId: legacy });
        const era = await identityEra();
        await pool.query(
            `UPDATE "${FACTS_SCHEMA}".facts SET created_at = $2::timestamptz - interval '1 day', updated_at = $2::timestamptz - interval '1 day' WHERE session_id = $1`,
            [legacy, era]);

        await openStore();
        const rows = await factRows(legacy);
        expect(rows).toHaveLength(1);
        expect(rows[0].identity_protected).toBe(false);
        expect(rows[0].identity_quarantined_at).toBeNull();
        expect(await tombstoned(legacy)).toBe(false);
        expect(keysOf(await store.readFacts({ keyPattern: `${ns}/%`, limit: 500 }, { unrestricted: true }))).toEqual([key]);
    });

    it("SEC9-F3 after an identity session row is hard-deleted, a new write for its id is protected (tombstone) and hidden", async () => {
        const carolRoot = sid("carol-root");
        await catalog.createSession(carolRoot, { model: "m", owner: CAROL, identityMode: "user" });
        const ns = `${P}/tomb`;
        const K = { before: `${ns}/before`, raced: `${ns}/raced`, racedShared: `${ns}/raced-shared`, managed: `${ns}/managed` };
        await store.storeFact({ key: K.before, value: { secret: "carol" }, sessionId: carolRoot });
        await store.storeFact({ key: K.managed, value: 1, sessionId: managed });

        await pool.query(`DELETE FROM "${CMS_SCHEMA}".sessions WHERE session_id = $1`, [carolRoot]);
        expect(await factRows(carolRoot), "cascade").toHaveLength(0);
        expect(await tombstoned(carolRoot)).toBe(true);

        // A write that raced the delete (landed after it).
        await store.storeFact({ key: K.raced, value: { secret: "carol-raced" }, sessionId: carolRoot });
        await store.storeFact({ key: K.racedShared, value: { secret: "carol-raced-shared" }, shared: true, sessionId: carolRoot });
        const rows = await factRows(carolRoot);
        expect(rows).toHaveLength(2);
        expect(rows.every((r) => r.identity_protected)).toBe(true);
        await expectHidden(store, ns, carolRoot, [K.managed]);
        expect(keysOf(await store.readFacts({ keyPattern: `${ns}/%`, limit: 500 }, { unrestricted: true, principal: principal(CAROL) })))
            .toEqual([K.managed]);
    });

    it("SEC9-F4 a facts store that cannot reconcile refuses identity mode (IDENTITY_FACTS_NOT_RECONCILED); managed sessions still work", async () => {
        resetRefusal();
        try {
            expect(identity.identitySessionsDisabledReason(process.env, { catalog }), "precondition: identity mode enabled").toBeNull();

            // A CMS schema without an identity sessions table: attach (and so reconcile) is FALSE.
            const broken = await PgFactStore.create(await runtimeFactsUrl(pool, DATABASE_URL, FACTS_SCHEMA), FACTS_SCHEMA, { cmsSchema: MISSING_CMS_SCHEMA });
            extraStores.push(broken);
            await expect(broken.initialize()).resolves.toBeUndefined();

            const reason = identity.identitySessionsDisabledReason(process.env, { catalog });
            expect(reason).toContain(CODE);
            expect(reason).toContain("identity sessions are disabled");

            const refused = sid("refused");
            await expect(catalog.createSession(refused, { model: "m", owner: ALICE, identityMode: "user" }))
                .rejects.toThrow(new RegExp(CODE));
            expect(await catalog.getSession(refused)).toBeNull();

            // WO-SEC-12: session facts exist, so the broken store's readiness row is closed ('failed'),
            // never 'absent' — the facts schema is not ready and session-row reads fail closed.
            const row = await pool.query(
                `SELECT state FROM "${FACTS_SCHEMA}".facts_identity_readiness WHERE cms_schema = $1`, [MISSING_CMS_SCHEMA]);
            expect(row.rows[0]?.state).toBe("failed");

            // Managed: create and write still work; the session-row read is empty while not ready.
            const m2 = sid("managed2");
            await catalog.createSession(m2, { model: "m", owner: ALICE });
            expect((await catalog.getSessionIdentity(m2))?.mode).toBe("managed");
            const key = `${P}/managed-ok/k`;
            await broken.storeFact({ key, value: 7, sessionId: m2 });
            const read = await broken.readFacts({ keyPattern: `${P}/managed-ok/%`, limit: 10 }, { readerSessionId: m2 });
            expect(keysOf(read)).toEqual([]);
        } finally {
            resetRefusal();
        }
    });
});
