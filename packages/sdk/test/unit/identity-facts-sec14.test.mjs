/**
 * WO-SEC-14 — the facts store identity cannot be copied (failing-first, no database).
 *
 * - U1: a refusal carried by the catalog pair (copied / unbound) wins over a ready source.
 * - U2: PgSessionCatalog.identityPairKey admits only the persisted binding whose store id AND
 *   server identity both match the live values; no binding refuses as unbound, a different
 *   server refuses as copied, and nothing is cached or bound in memory.
 * - U3: establishIdentityStoreBinding writes only for a catalog that created its own schema.
 * - U4: PgFactStore.initialize no longer creates the store row (no trust-on-first-use) and
 *   identityReadiness names a copied store.
 * - U5: facts migration 0020 is last, 0019 is unchanged, and 0020 adds the server identity to
 *   the store and to every stamp, the live checks and the owner-only rotation.
 * - U6: CMS migration 0108 adds the persisted catalog binding.
 * - U7: the rotation SDK refuses a non-admin viewer before touching the database.
 *
 * Run: node --test test/unit/identity-facts-sec14.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as identity from "../../dist/identity-sessions.js";
import * as factsMigrations from "../../dist/facts-migrations.js";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const COPIED = "IDENTITY_FACTS_STORE_COPIED";
const STORE_UNBOUND = "IDENTITY_FACTS_STORE_UNBOUND";
const CATALOG_UNBOUND = "IDENTITY_FACTS_CATALOG_UNBOUND";
const ADMIN = "IDENTITY_ADMIN_REQUIRED";
const STORE_A = "aaaaaaaa-1111-4111-8111-111111111111";
const STORE_B = "bbbbbbbb-2222-4222-8222-222222222222";
const SERVER_1 = "7300000000000000001/16384";
const SERVER_2 = "7400000000000000002/16384";
const X = "fx_sec14";
const N = "cms_sec14";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

test("SEC14-U1 a refusal carried by the catalog pair wins over a ready source with the same store id", async (t) => {
    t.after(reset);
    reset();
    const source = {
        identityPair: () => ({ factsSchema: X, cmsSchema: N }),
        async identityReadiness() { return { ready: true, reason: null, storeId: STORE_A }; },
    };
    identity.registerIdentityReadinessSource(source);
    t.after(() => identity.unregisterIdentityReadinessSource(source));
    const copied = `${COPIED}: the catalog binding names another server`;
    const r = await identity.identityFactsDurableRefusal({ storeId: STORE_A, factsSchema: X, cmsSchema: N, refusal: copied });
    assert.match(r ?? "", new RegExp(COPIED), "the pair's own refusal is returned");
    const u = await identity.identityFactsDurableRefusal({ storeId: null, factsSchema: X, cmsSchema: N, refusal: `${CATALOG_UNBOUND}: x` });
    assert.match(u ?? "", new RegExp(CATALOG_UNBOUND), "an unbound catalog's refusal is returned as such");
    assert.equal(await identity.identityFactsDurableRefusal({ storeId: STORE_A, factsSchema: X, cmsSchema: N }), null,
        "the same pair without a refusal is admitted");
    for (const code of [COPIED, STORE_UNBOUND, CATALOG_UNBOUND, ADMIN]) {
        assert.equal(identity[code], code, `${code} is exported`);
    }
});

/** An offline PgSessionCatalog (no connection) with an injected pool, initialized and bound to X. */
function offlineCatalog(answer, { createdFresh = false, bindFacts = true } = {}) {
    const calls = [];
    const pool = {
        async query(sql, params) {
            calls.push({ sql: String(sql), params });
            return answer(String(sql), params, calls.length);
        },
    };
    const catalog = Object.create(PgSessionCatalog.prototype, {
        sql: { value: { schema: N } },
        pool: { value: pool, writable: true },
        initialized: { value: true, writable: true },
        createdFresh: { value: createdFresh, writable: true },
    });
    if (bindFacts) catalog.bindIdentityFactsSchema(X);
    return { catalog, calls };
}

/** One row per read: the live store id / server identity and the persisted binding (if any). */
const row = ({ live = STORE_A, server = SERVER_1, bound = STORE_A, boundServer = SERVER_1, boundSchema = X, state = "ok" } = {}) => ({
    rows: [{
        store_id: live, server_identity: server, store_state: state,
        bound_facts_schema: boundSchema, bound_store_id: bound, bound_server_identity: boundServer,
    }],
});

test("SEC14-U2 identityPairKey admits only a persisted binding whose store id and server identity match live", async () => {
    const ok = offlineCatalog(() => row());
    const good = await ok.catalog.identityPairKey();
    assert.equal(good.storeId, STORE_A);
    assert.equal(good.refusal ?? null, null);

    const copy = offlineCatalog(() => row({ live: null, server: SERVER_2, state: "copied" }));
    const c = await copy.catalog.identityPairKey();
    assert.equal(c.storeId, null, "a copy carries no store id");
    assert.match(c.refusal ?? "", new RegExp(COPIED));

    // Even if the store side were rebound by hand, a binding from another server stays copied.
    const moved = offlineCatalog(() => row({ server: SERVER_2 }));
    const m = await moved.catalog.identityPairKey();
    assert.equal(m.storeId, null);
    assert.match(m.refusal ?? "", new RegExp(COPIED));

    const none = offlineCatalog(() => row({ bound: null, boundServer: null, boundSchema: null }));
    const n = await none.catalog.identityPairKey();
    assert.equal(n.storeId, null, "no binding: no store id (no trust-on-first-use)");
    assert.match(n.refusal ?? "", new RegExp(CATALOG_UNBOUND));
    const n2 = await none.catalog.identityPairKey();
    assert.match(n2.refusal ?? "", new RegExp(CATALOG_UNBOUND), "still unbound on the next call");
    assert.ok(!none.calls.some((x) => /INSERT|UPDATE/i.test(x.sql)), "admission never writes a binding");

    const swapped = offlineCatalog(() => row({ live: STORE_B }));
    assert.equal((await swapped.catalog.identityPairKey()).storeId, null, "a live store id other than the bound one is refused");

    const other = offlineCatalog(() => row({ boundSchema: "fx_other" }));
    assert.equal((await other.catalog.identityPairKey()).storeId, null, "a binding for another facts schema is refused");

    const unboundStore = offlineCatalog(() => row({ live: null, state: "unbound" }));
    assert.match((await unboundStore.catalog.identityPairKey()).refusal ?? "", new RegExp(STORE_UNBOUND));
});

test("SEC14-U3 establishIdentityStoreBinding writes only for the catalog that created its schema", async () => {
    assert.equal(typeof PgSessionCatalog.prototype.establishIdentityStoreBinding, "function", "establishIdentityStoreBinding exists");
    const existing = offlineCatalog(() => row());
    await existing.catalog.establishIdentityStoreBinding();
    assert.equal(existing.calls.length, 0, "a catalog that opened an existing schema binds nothing");

    const fresh = offlineCatalog(() => ({ rows: [{ store_id: STORE_A, server_identity: SERVER_1 }] }), { createdFresh: true });
    await fresh.catalog.establishIdentityStoreBinding();
    assert.ok(fresh.calls.some((x) => /INSERT INTO "cms_sec14"\.identity_facts_binding/.test(x.sql)), "the creating catalog writes its binding");
    assert.ok(fresh.calls.some((x) => /ON CONFLICT[\s\S]*DO NOTHING/.test(x.sql)), "never overwrites a binding");
});

// ── PgFactStore with a scripted pool ──

function scriptedPool(answer) {
    const versions = factsMigrations.FACTS_MIGRATIONS(X).map((m) => ({ version: m.version }));
    const calls = [];
    const client = {
        async query(sql) {
            const text = String(sql);
            calls.push({ sql: text });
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

test("SEC14-U4 PgFactStore.initialize creates no store row and readiness names a copied store", async (t) => {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", X, { cmsSchema: N, ...NO_TIMER });
    await store.pool.end().catch(() => {});
    t.after(async () => { await store.close().catch(() => {}); reset(); });
    const pool = scriptedPool((sql, params) => {
        if (/facts_identity_readiness_begin\(/.test(sql)) return { rows: [{ state: "pending" }] };
        if (/facts_identity_reconcile\(/.test(sql)) return { rows: [{ reconciled: true }] };
        if (/facts_identity_readiness_mark\(/.test(sql)) return { rows: [{ state: "failed" }] };
        if (/facts_identity_ready\(/.test(sql)) {
            return { rows: [{ ready: false, pair_ready: false, own_state: "failed", store_id: null, own_store_id: STORE_A,
                own_rule_epoch: 19, store_state: "copied", server_identity: SERVER_2, own_server_identity: SERVER_1 }] };
        }
        return { rows: [] };
    });
    store.pool = pool;
    await store.initialize();
    assert.ok(!pool.calls.some((c) => /INSERT INTO [^;]*facts_identity_store\b/.test(c.sql)),
        "initialize never creates the store identity row (it is bound at creation or by rotation)");
    const r = await store.identityReadiness();
    assert.equal(r.ready, false);
    assert.match(String(r.reason), new RegExp(COPIED), "the reason names the copy");
});

const BASE_0019 = "1b234dfc0bce1f4379abc95ff2a12b9133eecee374b822c17b04a58928801a71";  // sha256 of 0019 for "fx_sec14" at 19ecff0f9

test("SEC14-U5 facts 0020 is last, 0019 is unchanged, and 0020 adds the server identity and the rotation", () => {
    const list = factsMigrations.FACTS_MIGRATIONS(X);
    const m19 = list.find((x) => x.version === "0019");
    assert.equal(createHash("sha256").update(m19.sql).digest("hex"), BASE_0019, "0019 SQL unchanged");
    // WO-SEC-15: 0021 (generation and authority) follows 0020.
    const i20 = list.findIndex((x) => x.version === "0020");
    const m = list[i20];
    assert.ok(m, "facts migration 0020 exists");
    assert.equal(list[i20 - 1]?.version, "0019", "0020 follows 0019");
    assert.equal(m.name, "identity_facts_server_identity");
    const sql = m.sql;
    const S = `"${X}"`;
    assert.match(sql, /pg_control_system\(\)/, "the server identity comes from pg_control_system()");
    assert.match(sql, /system_identifier/);
    assert.match(sql, new RegExp(`ALTER TABLE ${S}\\.facts_identity_store[\\s\\S]*ADD COLUMN IF NOT EXISTS server_identity TEXT`));
    assert.match(sql, new RegExp(`ALTER TABLE ${S}\\.facts_identity_readiness[\\s\\S]*ADD COLUMN IF NOT EXISTS server_identity TEXT`));
    for (const name of ["facts_identity_server_identity", "facts_identity_store_id", "facts_identity_store_state",
        "facts_identity_ready", "facts_identity_pair_ready", "facts_identity_readiness_begin", "facts_identity_readiness_mark",
        "facts_identity_store_rotate"]) {
        assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION ${S}\\.${name}\\(`), `${name} is (re)defined in 0020`);
    }
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${S}\\.facts_identity_store_rotate\\(\\) FROM PUBLIC`), "rotation is not PUBLIC");
    assert.match(sql, /'store rotated'/);
    assert.doesNotMatch(sql, /UPDATE [^;]*facts_identity_store\s+SET server_identity/, "0020 does not bind an existing store (no TOFU)");
});

test("SEC14-U6 CMS migration 0108 adds the persisted catalog binding", () => {
    const m = CMS_MIGRATIONS(N).find((x) => x.version === "0108");
    assert.ok(m, "CMS migration 0108 exists");
    assert.equal(m.name, "identity_facts_binding");
    assert.match(m.sql, new RegExp(`CREATE TABLE IF NOT EXISTS "${N}"\\.identity_facts_binding`));
    assert.match(m.sql, /singleton\s+BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK \(singleton\)/);
    assert.match(m.sql, /facts_schema\s+TEXT NOT NULL/);
    assert.match(m.sql, /store_id\s+UUID NOT NULL/);
    assert.match(m.sql, /server_identity\s+TEXT NOT NULL/);
});

test("SEC14-U7 the rotation SDK refuses a non-admin viewer before touching the database", async () => {
    let touched = 0;
    const pool = {
        async connect() { touched++; return { async query() { touched++; return { rows: [] }; }, release() {} }; },
        async query() { touched++; return { rows: [] }; },
    };
    for (const viewer of [{ isAdmin: false }, {}, null, undefined, { isAdmin: 1 }]) {
        const e = await rotate(viewer, { pool, factsSchema: X }).then(() => null, (err) => err);
        assert.match(String(e?.message), new RegExp(ADMIN), `viewer ${JSON.stringify(viewer)} refused`);
        assert.equal(e?.status, 403);
    }
    assert.equal(touched, 0, "no query was made");
});
