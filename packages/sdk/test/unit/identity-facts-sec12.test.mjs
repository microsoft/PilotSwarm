/**
 * WO-SEC-12 — identity admission is keyed on the FULL pair (database identity, facts schema, CMS
 * schema), and facts migration 0018 follows an unchanged 0015–0017 (failing-first, DB-free).
 *
 * - identityFactsDurableRefusal(pair): admitted only when a registered, ready facts store reports
 *   exactly the caller's databaseId, factsSchema and cmsSchema; a different database or facts schema,
 *   a missing part, or a bare CMS schema string is refused (IDENTITY_FACTS_NOT_RECONCILED).
 * - identityCatalogPair(catalog): all-null for a catalog without identityPairKey (refused).
 * - PgSessionCatalog.bindIdentityFactsSchema: set once; a different schema later throws.
 * - FACTS_MIGRATIONS: the last migration is 0018; 0015, 0016 and 0017 are byte-identical to 1d77a77d7.
 *
 * Only pre-existing exports are imported (namespace import for identity-sessions); new functions are
 * guarded with typeof + assert so each case fails on an assertion at HEAD.
 *
 * Run: node --test test/unit/identity-facts-sec12.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as identity from "../../dist/identity-sessions.js";
import { FACTS_MIGRATIONS } from "../../dist/facts-migrations.js";
import { PgSessionCatalog } from "../../dist/cms.js";

const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const DB_A = "7300000000000000001:pilotswarm:16384";
const DB_B = "7300000000000000002:pilotswarm:16384";
const X = "fx_sec12";
const Y = "fy_sec12";
const N = "cms_sec12";

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

/** Register a fake ready source for the full pair; unregistered after the test. Never touches the sync cache. */
function addSource(t, pair, ready = true) {
    const source = {
        calls: 0,
        identityPair: () => ({ ...pair }),
        async identityReadiness() {
            source.calls++;
            return ready ? { ready: true, reason: null } : { ready: false, reason: "fake: not ready" };
        },
    };
    identity.registerIdentityReadinessSource(source);
    t.after(() => identity.unregisterIdentityReadinessSource(source));
    return source;
}

const refusal = (pair) => identity.identityFactsDurableRefusal(pair);

test("SEC12-U1 a ready store in another database does not admit the caller's pair", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    const r = await refusal({ databaseId: DB_B, factsSchema: X, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE), "another database: refused");
    assert.match(r ?? "", /no ready facts store is registered for pair/, "refused for the pair mismatch");
    assert.match(r ?? "", new RegExp(`facts=${X}`));
    assert.match(r ?? "", new RegExp(`cms=${N}`));
    assert.ok(!r.includes("7300000000000000002"), "the full system identifier is not printed");
});

test("SEC12-U2 a ready store for another facts schema does not admit the caller's pair", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    const r = await refusal({ databaseId: DB_A, factsSchema: Y, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE), "another facts schema: refused");
    assert.match(r ?? "", /no ready facts store is registered for pair/, "refused for the pair mismatch");
    assert.match(r ?? "", new RegExp(`facts=${Y}`));
});

test("SEC12-U3 the exact (database, facts schema, CMS schema) pair is admitted", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    assert.equal(await refusal({ databaseId: DB_A, factsSchema: X, cmsSchema: N }), null);
    assert.equal(await refusal({ databaseId: ` ${DB_A} `, factsSchema: ` ${X}`, cmsSchema: `${N} ` }), null, "compared after trim");
});

test("SEC12-U4 a pair with an unknown database or facts schema is refused, naming the missing part", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    const noDb = await refusal({ databaseId: null, factsSchema: X, cmsSchema: N });
    assert.match(noDb ?? "", new RegExp(CODE));
    assert.match(noDb ?? "", /database/i, "names the missing database identity");
    const noFacts = await refusal({ databaseId: DB_A, factsSchema: null, cmsSchema: N });
    assert.match(noFacts ?? "", new RegExp(CODE));
    assert.match(noFacts ?? "", /facts schema/i, "names the missing facts schema");
    const blankCms = await refusal({ databaseId: DB_A, factsSchema: X, cmsSchema: "  " });
    assert.match(blankCms ?? "", new RegExp(CODE));
    assert.match(blankCms ?? "", /(CMS|catalog) schema/i, "names the missing CMS schema");
    assert.match(await refusal(null) ?? "", new RegExp(CODE), "no pair: refused");
    // A source whose own pair lacks the database identity never admits anyone.
    addSource(t, { factsSchema: X, cmsSchema: "cms_nodb" });
    assert.match(await refusal({ databaseId: DB_A, factsSchema: X, cmsSchema: "cms_nodb" }) ?? "", new RegExp(CODE),
        "a source without databaseId does not match");
});

test("SEC12-U8 a bare CMS schema string is not a pair and is refused", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    assert.match(await identity.identityFactsDurableRefusal(N) ?? "", new RegExp(CODE),
        "matching the CMS schema name alone is not enough");
});

test("SEC12-U5 identityCatalogPair of a catalog without identityPairKey is all-null and refused", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    assert.equal(typeof identity.identityCatalogPair, "function", "identityCatalogPair is exported");
    const pair = await identity.identityCatalogPair({ cmsSchema: N });
    assert.deepEqual(pair, { databaseId: null, factsSchema: null, cmsSchema: null });
    assert.match(await refusal(pair) ?? "", new RegExp(CODE));
    assert.deepEqual(await identity.identityCatalogPair(null), { databaseId: null, factsSchema: null, cmsSchema: null });
    const throwing = { identityPairKey: async () => { throw new Error("boom"); } };
    assert.deepEqual(await identity.identityCatalogPair(throwing), { databaseId: null, factsSchema: null, cmsSchema: null });
    const ok = { identityPairKey: async () => ({ databaseId: DB_A, factsSchema: X, cmsSchema: N }) };
    assert.deepEqual(await identity.identityCatalogPair(ok), { databaseId: DB_A, factsSchema: X, cmsSchema: N });
    assert.equal(await refusal(await identity.identityCatalogPair(ok)), null, "control: a full pair is admitted");
});

test("SEC12-U6 PgSessionCatalog.bindIdentityFactsSchema is set once; a different schema throws", async () => {
    // Offline instance: no pool, no connection (the binding is in-memory).
    const catalog = Object.create(PgSessionCatalog.prototype, {
        sql: { value: { schema: N } },
    });
    assert.equal(typeof catalog.bindIdentityFactsSchema, "function", "bindIdentityFactsSchema exists");
    assert.equal(typeof catalog.identityPairKey, "function", "identityPairKey exists");
    const before = await catalog.identityPairKey();
    assert.equal(before.factsSchema, null, "unbound: no facts schema");
    assert.equal(before.cmsSchema, N);
    assert.equal(before.databaseId, null, "never initialized: no database identity");
    catalog.bindIdentityFactsSchema(X);
    catalog.bindIdentityFactsSchema(X);
    assert.throws(() => catalog.bindIdentityFactsSchema(Y), /facts schema/i, "a different schema throws");
    assert.equal((await catalog.identityPairKey()).factsSchema, X, "the first binding stays");
});

// sha256 of each facts migration's SQL for schema "fx_sec12", captured at 1d77a77d7.
const PINNED = {
    "0015:identity_facts_orphans": "2bec9b815823d7c03f7046efd23a66b161beb9258db524085e7d153f7c9c57ab",
    "0016:identity_facts_readiness": "7060eee19b8c8cc887575de308618d18c9f33b1d66cc5f1219b2de93f383715d",
    "0017:identity_facts_pair_readiness": "c47fc77d5472a8d72a77e8984ca8c668883bbe236ed816382223c6b17327b2a6",
};

test("SEC12-U7 facts migration 0018 is last; 0015, 0016 and 0017 are unchanged", () => {
    const list = FACTS_MIGRATIONS(X);
    for (const [id, sha] of Object.entries(PINNED)) {
        const [version, name] = id.split(":");
        const m = list.find((x) => x.version === version);
        assert.ok(m, `${version} present`);
        assert.equal(m.name, name);
        assert.equal(createHash("sha256").update(m.sql).digest("hex"), sha, `${version} SQL unchanged`);
    }
    const last = list.at(-1);
    assert.equal(last.version, "0018", "the last facts migration is 0018");
    assert.equal(list.at(-2).version, "0017", "0018 follows 0017");
    const S = `"${X}"`;
    assert.match(last.sql, new RegExp(`FUNCTION ${S}\\.facts_identity_unmarked_count\\(\\) RETURNS BIGINT`));
    assert.match(last.sql, new RegExp(`FUNCTION ${S}\\.facts_identity_readiness_begin\\(p_cms_schema TEXT\\) RETURNS TEXT`));
    assert.match(last.sql, new RegExp(`FUNCTION ${S}\\.facts_identity_readiness_mark\\(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT\\) RETURNS TEXT`));
    assert.match(last.sql, /unmarked session facts remain/);
    assert.match(last.sql, /0018: absent row with session facts/, "fail-closed fix-up of absent rows with session facts");
});
