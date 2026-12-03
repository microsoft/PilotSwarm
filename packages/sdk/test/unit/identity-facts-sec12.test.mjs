/**
 * WO-SEC-12 — identity admission is keyed on the FULL pair (store identity, facts schema, CMS
 * schema), and facts migration 0018 follows an unchanged 0015–0017 (failing-first, DB-free).
 * WO-SEC-13: the database identity became the store-owned identity (storeId, reported live by the
 * source's identityReadiness()).
 *
 * - identityFactsDurableRefusal(pair): admitted only when a registered, ready facts store reports
 *   exactly the caller's storeId, factsSchema and cmsSchema; a different store or facts schema,
 *   a missing part, or a bare CMS schema string is refused (IDENTITY_FACTS_NOT_RECONCILED).
 * - identityCatalogPair(catalog): all-null for a catalog without identityPairKey (refused).
 * - PgSessionCatalog.bindIdentityFactsSchema: set once; a different schema later throws.
 * - FACTS_MIGRATIONS: 0018 follows 0017 and is unchanged; 0015, 0016 and 0017 are byte-identical to 1d77a77d7.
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
// WO-SEC-13: store ids (facts_identity_store) replace the database identity.
const STORE_A = "aaaaaaaa-1111-4111-8111-111111111111";
const STORE_B = "bbbbbbbb-2222-4222-8222-222222222222";
const X = "fx_sec12";
const Y = "fy_sec12";
const N = "cms_sec12";

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

/**
 * Register a fake ready source for the full pair; unregistered after the test. Never touches the sync cache.
 * WO-SEC-13: identityPair() answers (factsSchema, cmsSchema); the storeId comes live with identityReadiness().
 */
function addSource(t, pair, ready = true) {
    const { storeId, ...schemas } = pair;
    const source = {
        calls: 0,
        identityPair: () => ({ ...schemas }),
        async identityReadiness() {
            source.calls++;
            return ready ? { ready: true, reason: null, storeId } : { ready: false, reason: "fake: not ready" };
        },
    };
    identity.registerIdentityReadinessSource(source);
    t.after(() => identity.unregisterIdentityReadinessSource(source));
    return source;
}

const refusal = (pair) => identity.identityFactsDurableRefusal(pair);

test("SEC12-U1 a ready store with another store identity does not admit the caller's pair", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { storeId: STORE_A, factsSchema: X, cmsSchema: N });
    const r = await refusal({ storeId: STORE_B, factsSchema: X, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE), "another store: refused");
    assert.match(r ?? "", /no ready facts store is registered for pair/, "refused for the pair mismatch");
    assert.match(r ?? "", new RegExp(`facts=${X}`));
    assert.match(r ?? "", new RegExp(`cms=${N}`));
    assert.ok(!r.includes(STORE_B), "only a short store label is printed");
});

test("SEC12-U2 a ready store for another facts schema does not admit the caller's pair", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { storeId: STORE_A, factsSchema: X, cmsSchema: N });
    const r = await refusal({ storeId: STORE_A, factsSchema: Y, cmsSchema: N });
    assert.match(r ?? "", new RegExp(CODE), "another facts schema: refused");
    assert.match(r ?? "", /no ready facts store is registered for pair/, "refused for the pair mismatch");
    assert.match(r ?? "", new RegExp(`facts=${Y}`));
});

test("SEC12-U3 the exact (store identity, facts schema, CMS schema) pair is admitted", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { storeId: STORE_A, factsSchema: X, cmsSchema: N });
    assert.equal(await refusal({ storeId: STORE_A, factsSchema: X, cmsSchema: N }), null);
    assert.equal(await refusal({ storeId: ` ${STORE_A} `, factsSchema: ` ${X}`, cmsSchema: `${N} ` }), null, "compared after trim");
});

test("SEC12-U4 a pair with an unknown store identity or facts schema is refused, naming the missing part", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { storeId: STORE_A, factsSchema: X, cmsSchema: N });
    const noStore = await refusal({ storeId: null, factsSchema: X, cmsSchema: N });
    assert.match(noStore ?? "", new RegExp(CODE));
    assert.match(noStore ?? "", /store identity/i, "names the missing store identity");
    const noFacts = await refusal({ storeId: STORE_A, factsSchema: null, cmsSchema: N });
    assert.match(noFacts ?? "", new RegExp(CODE));
    assert.match(noFacts ?? "", /facts schema/i, "names the missing facts schema");
    const blankCms = await refusal({ storeId: STORE_A, factsSchema: X, cmsSchema: "  " });
    assert.match(blankCms ?? "", new RegExp(CODE));
    assert.match(blankCms ?? "", /(CMS|catalog) schema/i, "names the missing CMS schema");
    assert.match(await refusal(null) ?? "", new RegExp(CODE), "no pair: refused");
    // A ready source that reports no store identity never admits anyone (it is not ready).
    addSource(t, { factsSchema: X, cmsSchema: "cms_nostore" });
    assert.match(await refusal({ storeId: STORE_A, factsSchema: X, cmsSchema: "cms_nostore" }) ?? "", new RegExp(CODE),
        "a source without a store id does not match");
});

test("SEC12-U8 a bare CMS schema string is not a pair and is refused", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { storeId: STORE_A, factsSchema: X, cmsSchema: N });
    assert.match(await identity.identityFactsDurableRefusal(N) ?? "", new RegExp(CODE),
        "matching the CMS schema name alone is not enough");
});

test("SEC12-U5 identityCatalogPair of a catalog without identityPairKey is all-null and refused", async (t) => {
    t.after(reset);
    reset();
    addSource(t, { storeId: STORE_A, factsSchema: X, cmsSchema: N });
    assert.equal(typeof identity.identityCatalogPair, "function", "identityCatalogPair is exported");
    const pair = await identity.identityCatalogPair({ cmsSchema: N });
    assert.deepEqual(pair, { storeId: null, factsSchema: null, cmsSchema: null });
    assert.match(await refusal(pair) ?? "", new RegExp(CODE));
    assert.deepEqual(await identity.identityCatalogPair(null), { storeId: null, factsSchema: null, cmsSchema: null });
    const throwing = { identityPairKey: async () => { throw new Error("boom"); } };
    assert.deepEqual(await identity.identityCatalogPair(throwing), { storeId: null, factsSchema: null, cmsSchema: null });
    const ok = { identityPairKey: async () => ({ storeId: STORE_A, factsSchema: X, cmsSchema: N }) };
    assert.deepEqual(await identity.identityCatalogPair(ok), { storeId: STORE_A, factsSchema: X, cmsSchema: N });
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
    assert.equal(before.storeId, null, "never initialized: no store identity");
    catalog.bindIdentityFactsSchema(X);
    catalog.bindIdentityFactsSchema(X);
    assert.throws(() => catalog.bindIdentityFactsSchema(Y), /facts schema/i, "a different schema throws");
    assert.equal((await catalog.identityPairKey()).factsSchema, X, "the first binding stays");
});

// sha256 of each facts migration's SQL for schema "fx_sec12", captured at 1d77a77d7 (0018 at 7a11aff6b).
const PINNED = {
    "0015:identity_facts_orphans": "2bec9b815823d7c03f7046efd23a66b161beb9258db524085e7d153f7c9c57ab",
    "0016:identity_facts_readiness": "7060eee19b8c8cc887575de308618d18c9f33b1d66cc5f1219b2de93f383715d",
    "0017:identity_facts_pair_readiness": "c47fc77d5472a8d72a77e8984ca8c668883bbe236ed816382223c6b17327b2a6",
    "0018:identity_facts_monotonic_readiness": "878c1f54a09323798cbae4841a64bc84b986b48eb1167e96c05fc2c5d2735109",
};

test("SEC12-U7 facts migration 0018 is present and unchanged after 0017; 0015, 0016 and 0017 are unchanged", () => {
    const list = FACTS_MIGRATIONS(X);
    for (const [id, sha] of Object.entries(PINNED)) {
        const [version, name] = id.split(":");
        const m = list.find((x) => x.version === version);
        assert.ok(m, `${version} present`);
        assert.equal(m.name, name);
        assert.equal(createHash("sha256").update(m.sql).digest("hex"), sha, `${version} SQL unchanged`);
    }
    // WO-SEC-13: 0019 follows; 0018 itself stays as applied.
    const i18 = list.findIndex((m) => m.version === "0018");
    const last = list[i18];
    assert.ok(last, "facts migration 0018 is present");
    assert.equal(list[i18 - 1]?.version, "0017", "0018 follows 0017");
    const S = `"${X}"`;
    assert.match(last.sql, new RegExp(`FUNCTION ${S}\\.facts_identity_unmarked_count\\(\\) RETURNS BIGINT`));
    assert.match(last.sql, new RegExp(`FUNCTION ${S}\\.facts_identity_readiness_begin\\(p_cms_schema TEXT\\) RETURNS TEXT`));
    assert.match(last.sql, new RegExp(`FUNCTION ${S}\\.facts_identity_readiness_mark\\(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT\\) RETURNS TEXT`));
    assert.match(last.sql, /unmarked session facts remain/);
    assert.match(last.sql, /0018: absent row with session facts/, "fail-closed fix-up of absent rows with session facts");
});
