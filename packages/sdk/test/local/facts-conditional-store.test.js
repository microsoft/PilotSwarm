/**
 * Conditional store (facts migration 0013): FactStore.storeFactIf and the tools
 * facts accessor's readEntry/storeIf, against PostgreSQL.
 *
 * The two acceptance cases of docs/bugreports/facts-store-has-no-compare-and-set.md:
 *   - of two writers that read one etag, only the first write lands;
 *   - of two writers that read no row, only the first creates it.
 * Each runs one after the other and with eight writers on separate pools at
 * once, through the store and through the accessor's root and shared scopes.
 *
 * Vanilla PG only — no HorizonDB required, no model.
 */

import { describe, it, beforeAll } from "vitest";
import { useSuiteEnv, preflightChecks } from "../helpers/local-env.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { PgFactStore, createToolFactsAccessor, supportsConditionalStore } from "../../src/index.ts";

const TIMEOUT = 120_000;
const WRITERS = 8;
const getEnv = useSuiteEnv(import.meta.url);

async function withPgClient(env, fn) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: env.store });
    try {
        await client.connect();
        return await fn(client);
    } finally {
        try { await client.end(); } catch {}
    }
}

async function rawFact(env, scopeKey) {
    return withPgClient(env, async (client) => {
        const { rows } = await client.query(
            `SELECT scope_key, value, deleted_at, last_crawled_at, etag
             FROM "${env.factsSchema}".facts
             WHERE scope_key = $1`,
            [scopeKey],
        );
        return rows[0] ?? null;
    });
}

/** `count` stores, each with its own pool, all initialized. */
async function openStores(env, count) {
    const stores = [];
    for (let i = 0; i < count; i++) {
        const store = await PgFactStore.create(env.store, env.factsSchema);
        await store.initialize();
        stores.push(store);
    }
    return stores;
}

async function closeAll(stores) {
    await Promise.all(stores.map((store) => store.close().catch(() => {})));
}

const uniqueKey = (tag) => `cas-${tag}-${Math.random().toString(36).slice(2, 8)}`;

async function liveEtag(store, key) {
    const { facts } = await store.readFacts({ scopeKeys: [`shared:${key}`], scope: "shared" }, {});
    return facts[0] ? facts[0].etag : null;
}

async function testOneEtagSequential(env) {
    const [a, b] = await openStores(env, 2);
    try {
        assert(supportsConditionalStore(a), "PgFactStore has the conditional store");
        const key = uniqueKey("seq");
        await a.storeFact({ key, value: { rev: 1 }, shared: true });
        const readA = await liveEtag(a, key);
        const readB = await liveEtag(b, key);
        assertEqual(readA, readB, "both writers read one etag");

        const first = await a.storeFactIf({ key, value: { rev: 2, by: "a" }, shared: true, ifMatch: readA });
        assertEqual(first.stored, true, "the first write lands");
        assert(first.etag > readA, "a landed write moves the etag");
        const second = await b.storeFactIf({ key, value: { rev: 2, by: "b" }, shared: true, ifMatch: readB });
        assertEqual(second.stored, false, "the second write does not land");
        assertEqual(second.etag, first.etag, "the loser learns the current etag");

        const row = await rawFact(env, `shared:${key}`);
        assertEqual(row.value.by, "a", "the row holds the first writer's value");
        assertEqual(Number(row.etag), first.etag, "and the first writer's etag");

        const chained = await a.storeFactIf({ key, value: { rev: 3 }, shared: true, ifMatch: first.etag });
        assertEqual(chained.stored, true, "the etag a write returns is the one to pass next");
        const stale = await a.storeFactIf({ key, value: { rev: 4 }, shared: true, ifMatch: first.etag });
        assertEqual(stale.stored, false, "an etag already used does not land twice");
    } finally {
        await closeAll([a, b]);
    }
}

async function testOneEtagConcurrent(env) {
    const stores = await openStores(env, WRITERS);
    try {
        const key = uniqueKey("race");
        await stores[0].storeFact({ key, value: { rev: 0 }, shared: true });
        const read = await liveEtag(stores[0], key);
        const results = await Promise.all(stores.map((store, i) =>
            store.storeFactIf({ key, value: { by: i }, shared: true, ifMatch: read })));
        const landed = results.filter((r) => r.stored);
        assertEqual(landed.length, 1, `exactly one of ${WRITERS} writers that read one etag lands`);
        for (const r of results.filter((r) => !r.stored)) {
            assertEqual(r.etag, landed[0].etag, "every loser learns the winner's etag");
        }
        const winner = results.findIndex((r) => r.stored);
        const row = await rawFact(env, `shared:${key}`);
        assertEqual(row.value.by, winner, "the row holds the winner's value");
        assertEqual(Number(row.etag), read + 1, "one landed write moved the etag once");
    } finally {
        await closeAll(stores);
    }
}

async function testNoRow(env) {
    const [a, b] = await openStores(env, 2);
    try {
        const key = uniqueKey("create");
        assertEqual(await liveEtag(a, key), null, "writer a reads no row");
        assertEqual(await liveEtag(b, key), null, "writer b reads no row");
        const first = await a.storeFactIf({ key, value: { by: "a" }, shared: true, ifMatch: null });
        assertEqual(first.stored, true, "the first create lands");
        assertEqual(first.etag, 1, "a new row starts at etag 1");
        const second = await b.storeFactIf({ key, value: { by: "b" }, shared: true, ifMatch: null });
        assertEqual(second.stored, false, "the second create does not land");
        assertEqual(second.etag, 1, "and names the row that exists now");
        assertEqual((await rawFact(env, `shared:${key}`)).value.by, "a", "the row holds the first creator's value");

        const missing = await a.storeFactIf({ key: uniqueKey("missing"), value: 1, shared: true, ifMatch: 3 });
        assertEqual(missing.stored, false, "an etag for a key with no row does not land");
        assertEqual(missing.etag, null, "and reports that there is no row");
    } finally {
        await closeAll([a, b]);
    }
}

async function testNoRowAfterTombstone(env) {
    const [a, b] = await openStores(env, 2);
    try {
        const key = uniqueKey("revive");
        const created = await a.storeFactIf({ key, value: { v: 1 }, shared: true, ifMatch: null });
        assertEqual((await a.deleteFact({ key, shared: true })).deleted, true, "the row is tombstoned");
        const tombstone = await rawFact(env, `shared:${key}`);
        assert(tombstone.deleted_at !== null, "a tombstone stays in the table");
        assertEqual(await liveEtag(a, key), null, "a tombstone reads as no row");

        const stale = await a.storeFactIf({ key, value: { v: 2 }, shared: true, ifMatch: created.etag });
        assertEqual(stale.stored, false, "the etag read before the delete no longer matches");
        assertEqual(stale.etag, null, "and there is no live row");

        const first = await a.storeFactIf({ key, value: { by: "a" }, shared: true, ifMatch: null });
        assertEqual(first.stored, true, "the first create after the tombstone revives it");
        assertEqual(first.etag, Number(tombstone.etag) + 1, "the revive continues the tombstone's etag");
        const second = await b.storeFactIf({ key, value: { by: "b" }, shared: true, ifMatch: null });
        assertEqual(second.stored, false, "the second create does not land");
        const row = await rawFact(env, `shared:${key}`);
        assertEqual(row.deleted_at, null, "the row is live again");
        assertEqual(row.value.by, "a", "with the first creator's value");
    } finally {
        await closeAll([a, b]);
    }
}

async function testNoRowConcurrent(env) {
    const stores = await openStores(env, WRITERS);
    try {
        for (const tombstoned of [false, true]) {
            const key = uniqueKey(tombstoned ? "race-revive" : "race-create");
            if (tombstoned) {
                await stores[0].storeFact({ key, value: { v: 0 }, shared: true });
                await stores[0].deleteFact({ key, shared: true });
            }
            const results = await Promise.all(stores.map((store, i) =>
                store.storeFactIf({ key, value: { by: i }, shared: true, ifMatch: null })));
            const landed = results.filter((r) => r.stored);
            assertEqual(landed.length, 1, `exactly one of ${WRITERS} creators lands (tombstoned=${tombstoned})`);
            for (const r of results.filter((r) => !r.stored)) {
                assertEqual(r.etag, landed[0].etag, "every loser names the winner's row");
            }
            const row = await rawFact(env, `shared:${key}`);
            assertEqual(row.value.by, results.findIndex((r) => r.stored), "the row holds the winner's value");
            assertEqual(row.deleted_at, null, "the row is live");
        }
    } finally {
        await closeAll(stores);
    }
}

async function testThroughAccessor(env) {
    const stores = await openStores(env, 2 + WRITERS);
    try {
        const childA = createToolFactsAccessor({ factStore: stores[0], durableSessionId: "cas-child-a", rootSessionId: "cas-root" });
        const childB = createToolFactsAccessor({ factStore: stores[1], durableSessionId: "cas-child-b", rootSessionId: "cas-root" });
        for (const scope of ["root", "shared"]) {
            const key = `tools/cas/${uniqueKey(scope)}`;
            // No row: only the first creates it.
            assertEqual(await childA.readEntry(key, { scope }), null, `${scope}: a reads no row`);
            assertEqual(await childB.readEntry(key, { scope }), null, `${scope}: b reads no row`);
            const created = await childA.storeIf(key, { by: "a" }, null, { scope });
            assertEqual(created.stored, true, `${scope}: the first create lands`);
            const refused = await childB.storeIf(key, { by: "b" }, null, { scope });
            assertEqual(refused.stored, false, `${scope}: the second create does not land`);
            assertEqual(refused.etag, created.etag, `${scope}: and names the row`);

            // One etag: only the first write lands.
            const readA = await childA.readEntry(key, { scope });
            const readB = await childB.readEntry(key, { scope });
            assertEqual(readA.etag, readB.etag, `${scope}: both read one etag`);
            assertEqual(readB.value.by, "a", `${scope}: b reads a's row`);
            const first = await childB.storeIf(key, { by: "b2" }, readB.etag, { scope });
            assertEqual(first.stored, true, `${scope}: the first write lands`);
            const second = await childA.storeIf(key, { by: "a2" }, readA.etag, { scope });
            assertEqual(second.stored, false, `${scope}: the second write does not land`);
            assertEqual((await childA.readEntry(key, { scope })).value.by, "b2", `${scope}: the row holds the first writer's value`);

            // Concurrent writers in the same tree, each on its own pool.
            const current = await childA.readEntry(key, { scope });
            const racers = stores.slice(2).map((store, i) => createToolFactsAccessor({
                factStore: store, durableSessionId: `cas-racer-${i}`, rootSessionId: "cas-root",
            }));
            const results = await Promise.all(racers.map((facts, i) => facts.storeIf(key, { by: `racer-${i}` }, current.etag, { scope })));
            assertEqual(results.filter((r) => r.stored).length, 1, `${scope}: exactly one of ${WRITERS} accessors lands`);
        }
        // The session scope is the caller's own: siblings never compete on it.
        const own = `tools/cas/${uniqueKey("session")}`;
        assertEqual((await childA.storeIf(own, 1, null)).stored, true);
        assertEqual((await childB.storeIf(own, 2, null)).stored, true, "a sibling's session row is a different row");
    } finally {
        await closeAll(stores);
    }
}

async function testEtagRules(env) {
    const [store] = await openStores(env, 1);
    try {
        // An unchanged value still gets a new etag from a conditional write.
        const key = uniqueKey("same");
        const created = await store.storeFactIf({ key, value: { v: 1 }, shared: true, ifMatch: null });
        const same = await store.storeFactIf({ key, value: { v: 1 }, shared: true, ifMatch: created.etag });
        assertEqual(same.stored, true, "an unchanged value lands");
        assertEqual(same.etag, created.etag + 1, "and still moves the etag");
        const replay = await store.storeFactIf({ key, value: { v: 1 }, shared: true, ifMatch: created.etag });
        assertEqual(replay.stored, false, "so the same etag cannot land twice");
        // A plain upsert of an unchanged value keeps the etag (unchanged behaviour).
        await store.storeFact({ key, value: { v: 1 }, shared: true });
        assertEqual(await liveEtag(store, key), same.etag, "a plain unchanged upsert does not move the etag");

        // A changed value re-queues the fact for crawling, as a plain store does.
        await store.setFactsCrawled({ scopeKeys: [{ scopeKey: `shared:${key}`, etag: same.etag }] });
        assert((await rawFact(env, `shared:${key}`)).last_crawled_at !== null, "marked crawled");
        const changed = await store.storeFactIf({ key, value: { v: 2 }, shared: true, ifMatch: same.etag });
        assertEqual(changed.etag, same.etag + 1, "a changed value moves the etag once");
        assertEqual((await rawFact(env, `shared:${key}`)).last_crawled_at, null, "and re-queues the crawl");

        // A row last written before etags existed has etag 0, a valid ifMatch.
        const legacy = uniqueKey("legacy");
        await store.storeFact({ key: legacy, value: { v: 1 }, shared: true });
        await withPgClient(env, (client) => client.query(
            `UPDATE "${env.factsSchema}".facts SET etag = 0 WHERE scope_key = $1`, [`shared:${legacy}`]));
        assertEqual(await liveEtag(store, legacy), 0);
        const fromZero = await store.storeFactIf({ key: legacy, value: { v: 2 }, shared: true, ifMatch: 0 });
        assertEqual(fromZero.stored, true, "ifMatch 0 matches a pre-etag row");
        assertEqual(fromZero.etag, 1);

        // Session-scoped rows keep their session binding and provenance.
        const sessionKey = uniqueKey("session");
        const own = await store.storeFactIf({ key: sessionKey, value: 1, sessionId: "cas-s1", agentId: "cas-tool", ifMatch: null });
        assertEqual(own.shared, false);
        const { facts } = await store.readFacts({ scopeKeys: [`session:cas-s1:${sessionKey}`] }, { readerSessionId: "cas-s1" });
        assertEqual(facts.length, 1, "the session row is readable by its session");
        assertEqual(facts[0].agentId, "cas-tool", "with the writer's provenance");

        // ifMatch and value are validated before anything reaches the database.
        for (const bad of [undefined, -1, 1.5, "1"]) {
            let threw = null;
            try { await store.storeFactIf({ key, value: 9, shared: true, ifMatch: bad }); } catch (error) { threw = error; }
            assert(threw instanceof TypeError, `ifMatch ${String(bad)} is a TypeError`);
        }
        let undefinedValue = null;
        try { await store.storeFactIf({ key, value: undefined, shared: true, ifMatch: changed.etag }); } catch (error) { undefinedValue = error; }
        assert(undefinedValue instanceof TypeError, "an undefined value is a TypeError");
        assertEqual((await rawFact(env, `shared:${key}`)).value.v, 2, "a refused ifMatch wrote nothing");
    } finally {
        await closeAll([store]);
    }
}

describe("conditional store (facts migration 0013)", () => {
    beforeAll(async () => { await preflightChecks(); });

    it("of two writers that read one etag, only the first write lands", { timeout: TIMEOUT }, async () => {
        await testOneEtagSequential(getEnv());
    });

    it(`of ${WRITERS} concurrent writers on separate pools that read one etag, exactly one lands`, { timeout: TIMEOUT }, async () => {
        await testOneEtagConcurrent(getEnv());
    });

    it("of two writers that read no row, only the first creates it", { timeout: TIMEOUT }, async () => {
        await testNoRow(getEnv());
    });

    it("a tombstone counts as no row; reviving it continues its etag", { timeout: TIMEOUT }, async () => {
        await testNoRowAfterTombstone(getEnv());
    });

    it(`of ${WRITERS} concurrent creators, exactly one lands, also over a tombstone`, { timeout: TIMEOUT }, async () => {
        await testNoRowConcurrent(getEnv());
    });

    it("through the tools facts accessor, in the root and shared scopes", { timeout: TIMEOUT }, async () => {
        await testThroughAccessor(getEnv());
    });

    it("etag rules: an unchanged value moves it, crawl re-queue, etag 0, provenance, validation", { timeout: TIMEOUT }, async () => {
        await testEtagRules(getEnv());
    });
});
