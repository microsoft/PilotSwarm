/**
 * IDS-SEC-08 — identity facts on privileged paths and after hard delete (failing-first).
 *
 * - The crawler queue (facts_read_uncrawled) never returns an identity session's
 *   facts, tombstones included: the crawler has no trusted owner.
 * - Backlog stats (graph_stats' crawl backlog, facts_tombstone_stats) never count them.
 * - A privileged pattern delete (scope 'all' / 'shared') and an exact shared delete
 *   never delete another tree's identity facts (row-level guard in facts_delete_fact).
 * - Hard-deleting an identity session deletes its facts (cascade); an identity fact
 *   whose session row is gone anyway (orphan) is hidden from everyone, owner included.
 * Enforced by facts migration 0014.
 *
 * DB-only (no workers, no LLM): throwaway CMS + facts schemas, same database.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec8.test.js
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { pinIdentityStore, pinOnInitialize } from "../helpers/identity-pin.js";
import { runtimeFactsUrl, dropRuntimeLogin } from "../helpers/identity-runtime.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { createGraphTools } from "../../dist/graph-tools.js";

const DATABASE_URL = process.env.DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const CMS_SCHEMA = `tsec8_cms_${STAMP}`;
const FACTS_SCHEMA = `tsec8_facts_${STAMP}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
const BOB = persona("bob");
const CAROL = persona("carol");
const DAVE = persona("dave");
const principal = (p) => ({ provider: p.provider, subject: p.subject });
let seq = 0;
const sid = (tag) => `sec8-${tag}-${STAMP}-${++seq}`;
const P = `sec8-${STAMP}`;

const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));

function fakeGraphStore(extra = {}) {
    return {
        initialize: async () => {}, close: async () => {},
        searchGraphNodes: async () => [], searchGraphEdges: async () => [],
        graphNeighbourhood: async () => ({ nodes: [], edges: [] }),
        upsertGraphNode: async () => ({}), upsertGraphEdge: async () => ({}),
        mergeGraphNodes: async () => {}, deleteGraphNode: async () => true, deleteGraphEdge: async () => true,
        removeGraphEvidence: async (scopeKey) => ({ scopeKey, nodeEvidenceRemoved: 0, edgeEvidenceRemoved: 0, nodesDeleted: 0, edgesDeleted: 0 }),
        ...extra,
    };
}

describe.skipIf(!DATABASE_URL)("IDS-SEC-08 identity facts on privileged paths (facts migration 0014)", () => {
    let catalog, store, pool, savedGate;
    let aliceRoot, aliceChild, bobRoot, managed, crawlerSession;

    const liveKeys = async (prefix) => {
        const { rows } = await pool.query(
            `SELECT key FROM "${FACTS_SCHEMA}".facts WHERE key LIKE $1 AND deleted_at IS NULL ORDER BY key`, [`${prefix}%`]);
        return rows.map((r) => r.key).sort();
    };
    const rowCount = async (sessionIds, { liveOnly = false } = {}) => {
        const { rows } = await pool.query(
            `SELECT count(*)::int AS n FROM "${FACTS_SCHEMA}".facts WHERE session_id = ANY($1::text[])`
                + (liveOnly ? " AND deleted_at IS NULL" : ""), [sessionIds]);
        return rows[0].n;
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        process.env[GATE] = "1";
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
        aliceChild = sid("alice-child");
        bobRoot = sid("bob-root");
        managed = sid("managed");
        crawlerSession = sid("crawler");
        await catalog.createSession(aliceRoot, { model: "m", owner: ALICE, identityMode: "user" });
        await catalog.createSession(aliceChild, { model: "m", parentSessionId: aliceRoot, owner: ALICE });
        await catalog.createSession(bobRoot, { model: "m", owner: BOB, identityMode: "user" });
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        await catalog.createSession(crawlerSession, { model: "m" });
        expect((await catalog.getSessionIdentity(aliceChild))?.mode).toBe("user");
        expect((await catalog.getSessionIdentity(managed))?.mode).toBe("managed");
    });

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        try {
            await store?.close?.();
            await catalog?.close?.();
        } finally {
            for (const schema of [FACTS_SCHEMA, CMS_SCHEMA]) {
                await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            }
            await dropRuntimeLogin(pool).catch(() => {});
            await pool?.end();
        }
    });

    // Identity facts of two trees + a legacy shared row carrying an identity session id, and the managed controls.
    const seed = async (ns) => {
        const K = {
            alice: `${ns}/alice`, aliceChild: `${ns}/alice-child`, aliceShared: `${ns}/alice-shared`,
            bob: `${ns}/bob`, managed: `${ns}/managed`, shared: `${ns}/shared`,
        };
        await store.storeFact({ key: K.alice, value: { secret: "alice" }, sessionId: aliceRoot });
        await store.storeFact({ key: K.aliceChild, value: { secret: "alice-child" }, sessionId: aliceChild });
        await store.storeFact({ key: K.aliceShared, value: { secret: "alice-shared" }, shared: true, sessionId: aliceRoot });
        await store.storeFact({ key: K.bob, value: { secret: "bob" }, sessionId: bobRoot });
        await store.storeFact({ key: K.managed, value: 1, sessionId: managed });
        await store.storeFact({ key: K.shared, value: 2, shared: true, sessionId: managed });
        return K;
    };
    const identityKeys = (K) => [K.alice, K.aliceChild, K.aliceShared, K.bob].sort();

    it("SEC8-F01 crawler read (facts_read_uncrawled) excludes every identity fact, tombstones included", async () => {
        const K = await seed(`${P}/crawl`);
        const queue = keysOf(await store.readUncrawledFacts({ keyPrefix: `${P}/crawl/`, limit: 500 }));
        expect(queue).toEqual([K.managed, K.shared].sort());

        // Crawler tools without an identity catalog: the store enforces it.
        const crawler = byName(createGraphTools({ graphStore: fakeGraphStore(), factStore: store, agentIdentity: "app-crawler", isCrawler: true }));
        expect(keysOf(await crawler.facts_read_uncrawled.handler({ keyPrefix: `${P}/crawl/`, limit: 500 }, { sessionId: crawlerSession })))
            .toEqual([K.managed, K.shared].sort());

        // The owner's own delete leaves a tombstone; the crawler never sees it either.
        await store.deleteFact({ key: K.alice, sessionId: aliceRoot });
        const afterDelete = keysOf(await store.readUncrawledFacts({ keyPrefix: `${P}/crawl/`, limit: 500 }));
        for (const k of identityKeys(K)) expect(afterDelete, `crawler saw ${k}`).not.toContain(k);
    });

    it("SEC8-F02 backlog stats never count identity facts (graph_stats backlog, tombstone stats)", async () => {
        const K = await seed(`${P}/stats`);
        const gs = fakeGraphStore({ graphStats: async () => ({ nodeCount: 0, edgeCount: 0 }) });
        for (const agentIdentity of ["facts-manager", "agent-tuner"]) {
            const tools = byName(createGraphTools({ graphStore: gs, factStore: store, agentIdentity }));
            const stats = await tools.graph_stats.handler({ namespace: `${P}/stats/` }, { sessionId: crawlerSession });
            expect(stats.uncrawledFacts, `${agentIdentity}: ${JSON.stringify(stats)}`).toBe(2);
        }

        const before = await store.getFactsTombstoneStats();
        await store.deleteFact({ key: K.bob, sessionId: bobRoot });          // identity tombstone
        await store.deleteFact({ key: K.managed, sessionId: managed });      // managed tombstone
        const after = await store.getFactsTombstoneStats();
        expect(after.pendingTotal - before.pendingTotal).toBe(1);
        expect(after.unreconciled - before.unreconciled).toBe(1);
    });

    it("SEC8-F03 privileged scope:'all' / shared deletes never delete another tree's identity facts", async () => {
        const ns = `${P}/del`;
        const K = await seed(ns);

        // Crawler / facts-manager cleanup, and a caller naming another identity tree's root.
        const all = await store.deleteFact({ key: `${ns}/%`, pattern: true, scope: "all", unrestricted: true, sessionId: crawlerSession });
        expect(all.deleted).toBe(2);
        await store.deleteFact({ key: `${ns}/%`, pattern: true, scope: "all", unrestricted: true, sessionId: bobRoot });
        await store.deleteFact({ key: `${ns}/%`, pattern: true, scope: "shared", sessionId: managed });
        await store.deleteFact({ key: K.aliceShared, shared: true, sessionId: managed });
        expect(await liveKeys(`${ns}/`)).toEqual(identityKeys(K));

        // The facts-manager tool path (scope all) is guarded by the same proc.
        await store.storeFact({ key: K.managed, value: 3, sessionId: managed });
        const fm = byName(createFactTools({ factStore: store, catalog, agentIdentity: "facts-manager" }));
        const res = await fm.delete_fact.handler({ key: `${ns}/*`, pattern: true, scope: "all" }, { sessionId: managed });
        expect(res?.error, JSON.stringify(res)).toBeUndefined();
        expect(res.deleted).toBe(1);
        expect(await liveKeys(`${ns}/`)).toEqual(identityKeys(K));

        // The owner still deletes its own facts through its session scope.
        const own = await store.deleteFact({ key: `${ns}/%`, pattern: true, scope: "session", sessionId: aliceRoot });
        expect(own.deleted).toBe(1);
        expect(await liveKeys(`${ns}/`)).not.toContain(K.alice);
    });

    it("SEC8-F04 hard-deleting an identity session deletes its facts; nothing stays readable", async () => {
        const carolRoot = sid("carol-root");
        const carolChild = sid("carol-child");
        await catalog.createSession(carolRoot, { model: "m", owner: CAROL, identityMode: "user" });
        await catalog.createSession(carolChild, { model: "m", parentSessionId: carolRoot, owner: CAROL });
        const ns = `${P}/hard`;
        const K = { root: `${ns}/root`, child: `${ns}/child`, shared: `${ns}/shared`, managed: `${ns}/managed` };
        await store.storeFact({ key: K.root, value: { secret: "carol" }, sessionId: carolRoot });
        await store.storeFact({ key: K.child, value: { secret: "carol-child" }, sessionId: carolChild });
        await store.storeFact({ key: K.shared, value: { secret: "carol-shared" }, shared: true, sessionId: carolRoot });
        await store.storeFact({ key: K.managed, value: 1, sessionId: managed });
        expect(await rowCount([carolRoot, carolChild])).toBe(3);

        await pool.query(`DELETE FROM "${CMS_SCHEMA}".sessions WHERE session_id = ANY($1::text[])`, [[carolChild, carolRoot]]);

        expect(await rowCount([carolRoot, carolChild]), "facts cascade with the identity session").toBe(0);
        const all = { keyPattern: `${ns}/%`, limit: 500 };
        expect(keysOf(await store.readFacts(all, { unrestricted: true }))).toEqual([K.managed]);
        expect(keysOf(await store.readFacts(all, { unrestricted: true, principal: principal(CAROL) }))).toEqual([K.managed]);
        expect(keysOf(await store.readUncrawledFacts({ keyPrefix: `${ns}/`, limit: 500 }))).toEqual([K.managed]);
    });

    it("SEC8-F05 an orphaned identity fact (protection row gone, no cascade) is hidden from everyone", async () => {
        const daveRoot = sid("dave-root");
        const daveChild = sid("dave-child");
        await catalog.createSession(daveRoot, { model: "m", owner: DAVE, identityMode: "user" });
        await catalog.createSession(daveChild, { model: "m", parentSessionId: daveRoot, owner: DAVE });
        const ns = `${P}/orphan`;
        const K = { root: `${ns}/root`, shared: `${ns}/shared`, managed: `${ns}/managed` };
        await store.storeFact({ key: K.root, value: { secret: "dave" }, sessionId: daveRoot });
        await store.storeFact({ key: K.shared, value: { secret: "dave-shared" }, shared: true, sessionId: daveRoot });
        await store.storeFact({ key: K.managed, value: 1, sessionId: managed });

        // Simulate a hard delete the cascade could not follow (trigger missing: no privilege, store attached later).
        const { rows: triggers } = await pool.query(
            `SELECT tgname FROM pg_trigger WHERE tgrelid = to_regclass($1) AND tgname LIKE 'facts_identity_cascade_%'`,
            [`"${CMS_SCHEMA}".sessions`]);
        try {
            for (const { tgname } of triggers) {
                await pool.query(`DROP TRIGGER IF EXISTS "${tgname}" ON "${CMS_SCHEMA}".sessions`);
            }
            await pool.query(`DELETE FROM "${CMS_SCHEMA}".sessions WHERE session_id = $1`, [daveRoot]);
            expect(await rowCount([daveRoot]), "orphan rows retained for this case").toBe(2);

            const all = { keyPattern: `${ns}/%`, limit: 500 };
            const only = [K.managed];
            expect(keysOf(await store.readFacts(all, { unrestricted: true }))).toEqual(only);
            expect(keysOf(await store.readFacts(all, { unrestricted: true, principal: principal(DAVE) }))).toEqual(only);
            expect(keysOf(await store.readFacts({ ...all, scope: "shared" }))).toEqual([]);
            expect(keysOf(await store.readFacts(all, { readerSessionId: managed, grantedSessionIds: [daveRoot] }))).toEqual(only);
            expect(keysOf(await store.readFacts(all, { readerSessionId: daveChild, unrestricted: true }))).toEqual([]);
            expect(keysOf(await store.readFacts({ scopeKeys: [`session:${daveRoot}:${K.root}`, `shared:${K.shared}`] }, { unrestricted: true }))).toEqual([]);
            expect(keysOf(await store.readUncrawledFacts({ keyPrefix: `${ns}/`, limit: 500 }))).toEqual(only);

            const tuner = byName(createFactTools({ factStore: store, agentIdentity: "agent-tuner" }));
            expect(keysOf(await tuner.read_facts.handler({ key_pattern: `${ns}/%`, limit: 500, scope: "all" }, { sessionId: managed }))).toEqual(only);
            const fm = byName(createFactTools({ factStore: store, catalog, agentIdentity: "facts-manager" }));
            await fm.delete_fact.handler({ key: `${ns}/*`, pattern: true, scope: "all" }, { sessionId: managed });
            expect(await rowCount([daveRoot], { liveOnly: true }), "privileged delete never touches the orphan rows").toBe(2);
        } finally {
            await pool.query(`SELECT "${FACTS_SCHEMA}".facts_identity_attach($1)`, [CMS_SCHEMA]).catch(() => {});
        }
    });
});
