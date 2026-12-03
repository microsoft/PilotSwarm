/**
 * WO-SEC-13 — store-owned identity and an epoch-gated readiness rule (failing-first, DB-free).
 *
 * - identityFactsDurableRefusal(pair): the pair is (storeId, factsSchema, cmsSchema). A ready source
 *   contributes its LIVE storeId (from its identityReadiness() answer); a ready source without one is
 *   not ready. Old database-identity information (databaseId) no longer admits anything.
 * - identityDatabaseId (and its host/port fallback) is gone.
 * - PgSessionCatalog.identityPairKey reads the store id live on every call over its own pool and
 *   binds the first value: a different later value, or a failed read, gives storeId null.
 * - PgFactStore.identityReadiness returns the live storeId of each check (never cached) and is not
 *   ready without one.
 * - FACTS_MIGRATIONS: 0019 is last; 0015–0018 are byte-identical to 7a11aff6b; 0019 stamps and checks
 *   rule_epoch and facts_identity_store_id().
 *
 * Only pre-existing exports are imported (namespace imports); new things are probed with typeof /
 * find + assert so each case fails on an assertion at 7a11aff6b.
 *
 * Run: node --test test/unit/identity-facts-sec13.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as identity from "../../dist/identity-sessions.js";
import * as factsMigrations from "../../dist/facts-migrations.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";

const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const DB = "7300000000000000001:pilotswarm:16384";   // old-style database identity (same for every source)
const STORE_A = "aaaaaaaa-1111-4111-8111-111111111111";
const STORE_B = "bbbbbbbb-2222-4222-8222-222222222222";
const X = "fx_sec13";
const N = "cms_sec13";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

/**
 * Register a fake source: identityPair() answers `pair` (it may carry old-style databaseId info),
 * identityReadiness() answers ready with `storeId` (omitted when undefined). Unregistered after the test.
 */
function addSource(t, pair, { ready = true, storeId } = {}) {
    const source = {
        calls: 0,
        identityPair: () => ({ ...pair }),
        async identityReadiness() {
            source.calls++;
            if (!ready) return { ready: false, reason: "fake: not ready" };
            return storeId === undefined ? { ready: true, reason: null } : { ready: true, reason: null, storeId };
        },
    };
    identity.registerIdentityReadinessSource(source);
    t.after(() => identity.unregisterIdentityReadinessSource(source));
    return source;
}

const refusal = (pair) => identity.identityFactsDurableRefusal(pair);

test("SEC13-U1 same old database identity, different store ids: a ready store A does not admit store B", async (t) => {
    t.after(reset);
    reset();
    // Both sides share every piece of the old database identity (system id / host / port / db / oid).
    addSource(t, { databaseId: DB, factsSchema: X, cmsSchema: N }, { storeId: STORE_A });
    const r = await refusal({ databaseId: DB, storeId: STORE_B, factsSchema: X, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE), "a different store id is refused even though the database identity matches");
    assert.match(r ?? "", /no ready facts store is registered for pair/, "refused for the pair mismatch");
    assert.ok(r.includes(STORE_B.slice(0, 8)), "the message names the store by its first 8 hex chars");
    assert.ok(!r.includes(STORE_B), "only a short store label is printed");
});

test("SEC13-U2 the exact (storeId, factsSchema, cmsSchema) pair is admitted", async (t) => {
    t.after(reset);
    reset();
    const source = addSource(t, { factsSchema: X, cmsSchema: N }, { storeId: STORE_A });
    assert.equal(await refusal({ storeId: STORE_A, factsSchema: X, cmsSchema: N }), null, "exact pair admitted");
    assert.equal(await refusal({ storeId: ` ${STORE_A} `, factsSchema: ` ${X}`, cmsSchema: `${N} ` }), null, "compared after trim");
    assert.ok(source.calls >= 2, "the store id is read from a fresh identityReadiness() every time");
});

test("SEC13-U3 a ready source whose identityReadiness() has no storeId is not ready (refused)", async (t) => {
    t.after(reset);
    reset();
    // Old-style info on both sides would have matched under the database-identity rule.
    addSource(t, { databaseId: DB, factsSchema: X, cmsSchema: N });
    const r = await refusal({ databaseId: DB, storeId: STORE_A, factsSchema: X, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE), "a ready answer without a live store id is refused");
    assert.match(r ?? "", /store identity/i, "the refusal says the store identity is missing");
});

test("SEC13-U4 a caller pair without storeId is refused and names the store identity", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB, factsSchema: X, cmsSchema: N }, { storeId: STORE_A });
    const r = await refusal({ databaseId: DB, factsSchema: X, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE));
    assert.match(r ?? "", /store identity/, "names the missing store identity");
    const all = await refusal({ storeId: null, factsSchema: null, cmsSchema: " " });
    assert.match(all ?? "", /store identity/);
    assert.match(all ?? "", /facts schema/);
    assert.match(all ?? "", /CMS schema/);
    assert.match(await refusal(N) ?? "", new RegExp(CODE), "a bare CMS schema string is refused");
    assert.match(await refusal(null) ?? "", new RegExp(CODE), "no pair is refused");
});

test("SEC13-U5 identityDatabaseId (and its host/port fallback) is no longer exported", () => {
    assert.equal(typeof identity.identityDatabaseId, "undefined", "identityDatabaseId is removed");
    assert.ok(!Object.keys(identity).some((name) => /DatabaseId/i.test(name)), "no database-identity export remains");
});

/** An offline PgSessionCatalog (no connection) with an injected pool, initialized and bound to X. */
function offlineCatalog(query, { initialized = true, bindFacts = true } = {}) {
    const calls = [];
    const pool = {
        async query(sql, params) {
            calls.push(String(sql));
            return query(String(sql), params, calls.length);
        },
    };
    const catalog = Object.create(PgSessionCatalog.prototype, {
        sql: { value: { schema: N } },
        pool: { value: pool, writable: true },
        initialized: { value: initialized, writable: true },
    });
    if (bindFacts) catalog.bindIdentityFactsSchema(X);
    return { catalog, calls };
}

test("SEC13-U6 PgSessionCatalog.identityPairKey reads the store id live each call and compares it with the persisted binding", async () => {
    assert.equal(typeof PgSessionCatalog.prototype.identityPairKey, "function", "identityPairKey exists");
    // WO-SEC-14: the binding is the catalog's persisted row (CMS 0108), read with the live values.
    const SRV = "7300000000000000001/16384";
    const row = (storeId, state = "ok") => ({
        store_id: storeId, server_identity: SRV, store_state: storeId ? state : "missing",
        bound_facts_schema: X, bound_store_id: STORE_A, bound_server_identity: SRV,
    });

    // A then B: the second (different) live value is refused.
    const seq = [STORE_A, STORE_B, STORE_A];
    const swapped = offlineCatalog((sql, _params, n) => ({ rows: [row(seq[n - 1] ?? null)] }));
    const first = await swapped.catalog.identityPairKey();
    assert.equal(first.storeId, STORE_A, "the first live store id");
    assert.equal(first.factsSchema, X);
    assert.equal(first.cmsSchema, N);
    assert.ok(swapped.calls.length >= 1 && swapped.calls.every((sql) => sql.includes(`"${X}".facts_identity_store_id()`)),
        "read over the catalog's own pool from the bound facts schema (quoted)");
    const second = await swapped.catalog.identityPairKey();
    assert.equal(second.storeId, null, "a live store id different from the binding is refused");
    const third = await swapped.catalog.identityPairKey();
    assert.equal(third.storeId, STORE_A, "the bound value again is admitted (read live)");
    assert.equal(swapped.calls.length, 3, "one live read per call (no cache)");

    // A failed live read never falls back to the bound value.
    const failing = offlineCatalog((_sql, _params, n) => {
        if (n === 2) throw new Error("connection lost");
        return { rows: [row(STORE_A)] };
    });
    assert.equal((await failing.catalog.identityPairKey()).storeId, STORE_A);
    assert.equal((await failing.catalog.identityPairKey()).storeId, null, "a failed read gives null (no cached value reused)");
    assert.equal(failing.calls.length, 2, "the second call did read");

    // A NULL live value (table missing / empty) is null too.
    const nulls = offlineCatalog(() => ({ rows: [row(null)] }));
    assert.equal((await nulls.catalog.identityPairKey()).storeId, null);

    // Not initialized / no facts schema bound: null without a read.
    const cold = offlineCatalog(() => ({ rows: [row(STORE_A)] }), { initialized: false });
    assert.equal((await cold.catalog.identityPairKey()).storeId, null);
    const unbound = offlineCatalog(() => ({ rows: [row(STORE_A)] }), { bindFacts: false });
    const ub = await unbound.catalog.identityPairKey();
    assert.equal(ub.storeId, null);
    assert.equal(ub.factsSchema, null);
    assert.ok(!("databaseId" in first), "the pair has no databaseId");
});

// ── PgFactStore with a scripted pool ──

const stores = [];
async function closeStores() {
    while (stores.length) await stores.pop().close().catch(() => {});
    reset();
}

function scriptedPool(answer) {
    const versions = factsMigrations.FACTS_MIGRATIONS(X).map((m) => ({ version: m.version }));
    const calls = [];
    const client = {
        async query(sql) {
            const text = String(sql);
            if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
            if (text.includes("schema_migrations") && text.trim().startsWith("SELECT version")) return { rows: versions };
            return { rows: [] };
        },
        release() {},
    };
    return {
        calls,
        async connect() { return client; },
        async query(sql, params = []) {
            // WO-SEC-17: the runtime role check is always on; this mock role is unprivileged.
            if (/pg_has_role\(/.test(String(sql))) return { rows: [{ privileged: false, problem: null }] };
            const text = String(sql);
            calls.push({ sql: text, params });
            return answer(text, params);
        },
        async end() {},
    };
}

async function storeWith(pool) {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", X, { cmsSchema: N, ...NO_TIMER });
    await store.pool.end().catch(() => {});
    store.pool = pool;
    stores.push(store);
    return store;
}

test("SEC13-U9 PgFactStore.identityReadiness returns the live store id of each check and is not ready without one", async (t) => {
    t.after(closeStores);
    reset();
    let live = STORE_A;
    const pool = scriptedPool((sql, params) => {
        if (/facts_identity_reconcile_and_mark\(/.test(sql)) return { rows: [{ state: "ready" }] };   // WO-SEC-16 (facts 0022)
        if (/facts_identity_readiness_begin\(/.test(sql)) return { rows: [{ state: "pending" }] };
        if (/facts_identity_reconcile\(/.test(sql)) return { rows: [{ reconciled: true }] };
        if (/facts_identity_readiness_mark\(/.test(sql)) return { rows: [{ state: params[1] === true ? "ready" : "failed" }] };
        if (/facts_identity_ready\(/.test(sql)) {
            return { rows: [{ ready: true, pair_ready: true, own_state: "ready", store_id: live, own_store_id: live, own_rule_epoch: 19 }] };
        }
        return { rows: [] };
    });
    const store = await storeWith(pool);
    await store.initialize();
    const pair = store.identityPair();
    assert.ok(!("databaseId" in pair), "identityPair() has no databaseId");
    assert.deepEqual(pair, { factsSchema: X, cmsSchema: N });
    assert.ok(pool.calls.some((c) => /facts_identity_store_id\(\)/.test(c.sql)), "the readiness query reads facts_identity_store_id()");
    // WO-SEC-14: no trust-on-first-use; only migration 0020 / the owner's rotation writes the store row.
    assert.ok(!pool.calls.some((c) => /INSERT INTO .*facts_identity_store\b/.test(c.sql)), "initialize never writes the store row");

    const a = await store.identityReadiness();
    assert.equal(a.ready, true);
    assert.equal(a.storeId, STORE_A, "the live store id");
    live = STORE_B;
    const b = await store.identityReadiness();
    assert.equal(b.storeId, STORE_B, "a fresh value each call (never cached)");
    assert.equal(await identity.identityFactsDurableRefusal({ storeId: STORE_B, factsSchema: X, cmsSchema: N }), null);
    assert.match(await identity.identityFactsDurableRefusal({ storeId: STORE_A, factsSchema: X, cmsSchema: N }) ?? "",
        new RegExp(CODE), "the old store id no longer matches");

    live = null;
    const c = await store.identityReadiness();
    assert.equal(c.ready, false, "no store id: not ready even if pair_ready says TRUE");
    assert.equal(c.storeId, null);
    assert.match(await identity.identityFactsDurableRefusal({ storeId: STORE_B, factsSchema: X, cmsSchema: N }) ?? "", new RegExp(CODE));
});

// sha256 of each facts migration's SQL for schema "fx_sec13", captured at 7a11aff6b.
const PINNED = {
    "0015:identity_facts_orphans": "bfcb387150ac0b5da603aec3b575ea661e35fe726965c5628da2bbfcbb99ecdf",
    "0016:identity_facts_readiness": "36c71689a4d1144b413b1ed91418e904d4034e79bce92a2ddd9d2d7ca4e181f6",
    "0017:identity_facts_pair_readiness": "898e5d60010a8b70dd562dc80aa4b6b36797c59821090f88047e80d1e0e696d9",
    "0018:identity_facts_monotonic_readiness": "04ce9fd1bff1d9e55ac14700e31f8b379478cdbe4feda9bb934d85ca2dcb5027",
};

test("SEC13-U7 facts migration 0019 follows 0018 (0020 follows it); 0015, 0016, 0017 and 0018 are unchanged", () => {
    const list = factsMigrations.FACTS_MIGRATIONS(X);
    for (const [id, sha] of Object.entries(PINNED)) {
        const [version, name] = id.split(":");
        const m = list.find((x) => x.version === version);
        assert.ok(m, `${version} present`);
        assert.equal(m.name, name);
        assert.equal(createHash("sha256").update(m.sql).digest("hex"), sha, `${version} SQL unchanged`);
    }
    const i19 = list.findIndex((x) => x.version === "0019");
    assert.equal(list[i19].name, "identity_facts_store_epoch");
    assert.equal(list[i19 - 1].version, "0018", "0019 follows 0018");
    // WO-SEC-14: 0020 (server identity) follows 0019 (WO-SEC-15: 0021 follows 0020).
    assert.equal(list[i19 + 1]?.version, "0020", "0020 follows 0019");
    assert.equal(factsMigrations.IDENTITY_RULE_EPOCH, 19, "IDENTITY_RULE_EPOCH is exported and is 19");
});

test("SEC13-U8 0019 adds the store table and the epoch, and its ready/pair/begin/mark use both", () => {
    const list = factsMigrations.FACTS_MIGRATIONS(X);
    const m = list.find((x) => x.version === "0019");
    assert.ok(m, "facts migration 0019 exists");
    const sql = m.sql;
    const S = `"${X}"`;
    // The text from `CREATE OR REPLACE FUNCTION <schema>.<name>(` up to the next CREATE / ALTER / UPDATE / INSERT statement.
    const fnBody = (name) => {
        const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${S}.${name}(`);
        if (start < 0) return "";
        const rest = sql.slice(start + 1);
        const end = rest.search(/\n(CREATE |ALTER |UPDATE |INSERT |-- )/);
        return sql.slice(start, end < 0 ? sql.length : start + 1 + end);
    };

    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${S}\\.facts_identity_store\\b`));
    assert.match(sql, /singleton\s+BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK \(singleton\)/);
    assert.match(sql, /store_id\s+UUID NOT NULL/);
    assert.match(sql, /md5\(random\(\)::text \|\| clock_timestamp\(\)::text\)::uuid/, "no extension needed for the id");
    assert.doesNotMatch(sql, /CREATE EXTENSION|gen_random_uuid|uuid_generate/, "no extension / PG13-only function");
    assert.match(sql, /ON CONFLICT DO NOTHING/);
    assert.match(sql, new RegExp(`ALTER TABLE ${S}\\.facts_identity_readiness[\\s\\S]*ADD COLUMN IF NOT EXISTS rule_epoch INT[\\s\\S]*ADD COLUMN IF NOT EXISTS store_id UUID`));

    const storeFn = fnBody("facts_identity_store_id");
    assert.match(storeFn, /RETURNS UUID/);
    assert.match(storeFn, /STABLE/);
    assert.match(storeFn, /to_regclass/, "a missing table gives NULL");
    assert.match(storeFn, /EXECUTE/);

    // Fix-up order: ready+unmarked -> pending, absent+session facts -> pending, stamp lone absent rows.
    const a = sql.indexOf("0019: ready row with unmarked session facts");
    const b = sql.search(/SET state = 'pending'[^;]*\n WHERE state = 'absent'/);
    const c = sql.search(/SET rule_epoch = 19, store_id = [^;]*\n WHERE state = 'absent' AND NOT/);
    assert.ok(a > 0, "fix-up (a): ready rows with unmarked session facts close");
    assert.match(sql, /WHERE state = 'ready' AND \(SELECT [^)]*facts_identity_unmarked_count\(\)\) > 0/);
    assert.ok(b > a, "fix-up (b) after (a)");
    assert.ok(c > b, "fix-up (c) after (b)");

    for (const name of ["facts_identity_ready", "facts_identity_pair_ready", "facts_identity_readiness_mark", "facts_identity_readiness_begin"]) {
        const body = fnBody(name);
        assert.ok(body, `${name} is redefined in 0019`);
        assert.match(body, /rule_epoch/, `${name} uses rule_epoch`);
        assert.match(body, /facts_identity_store_id\(\)/, `${name} uses facts_identity_store_id()`);
        assert.match(body, /\b19\b/, `${name} uses epoch 19`);
    }
    assert.match(fnBody("facts_identity_ready"), /RETURNS BOOLEAN/);
    assert.match(fnBody("facts_identity_pair_ready"), /p_cms_schema TEXT\) RETURNS BOOLEAN/);
    assert.match(fnBody("facts_identity_readiness_mark"), /p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT\) RETURNS TEXT/);
    assert.match(fnBody("facts_identity_readiness_mark"), /store identity missing/);
    assert.match(fnBody("facts_identity_readiness_mark"), /unmarked session facts remain/, "0018's count gate kept");
    assert.match(fnBody("facts_identity_readiness_begin"), /p_cms_schema TEXT\) RETURNS TEXT/);
    assert.doesNotMatch(fnBody("facts_identity_readiness_begin"), /DO UPDATE[\s\S]*THEN 'absent'/, "never writes absent on update");
});
