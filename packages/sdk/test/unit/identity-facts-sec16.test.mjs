/**
 * WO-SEC-16 — the pin gate runs inside every facts statement, trusted reconcile+mark, runtime
 * role, Horizon excluded, rotation scoped to one catalog (failing-first, no database).
 *
 * - U1: facts migration 0022 is last: the in-statement gate (facts_identity_gate), the held
 *   marker, IDENTITY_FACTS_STORE_HELD, the trusted facts_identity_reconcile_and_mark, PUBLIC
 *   EXECUTE revoked on begin / mark / reconcile / attach, the old marks change nothing, the
 *   pilotswarm_identity_runtime role, and a TODO for the restore-generation counter.
 * - U2: every PgFactStore facts operation (reads, writes, deletes, purge, crawl marks) checks the
 *   pin inside its own statement (facts_identity_gate in the same SQL) and issues no separate
 *   pin precheck query.
 * - U3: initialize reconciles through facts_identity_reconcile_and_mark only (no caller-supplied
 *   success, no begin / reconcile / mark statements of its own).
 * - U4: the Horizon facts provider refuses to start with the identity flag on.
 * - U5: the rotation is scoped to one configured catalog (cmsSchema required and validated
 *   before any database access).
 *
 * Run: node --test test/unit/identity-facts-sec16.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as identity from "../../dist/identity-sessions.js";
import * as factsMigrations from "../../dist/facts-migrations.js";
import { PgFactStore, createFactStoreForUrl } from "../../dist/facts-store.js";

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const PIN_ENV = "PILOTSWARM_IDENTITY_FACTS_STORE_PIN";
const RUNTIME_ROLE = "pilotswarm_identity_runtime";
const STORE_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SERVER_1 = "7300000000000000001/16384";
const X = "fx_sec16";
const N = "cms_sec16";
const S = `"${X}"`;
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });
const PIN_OK = `schema=${X},uuid=${STORE_A},server=${SERVER_1},addr=10.0.0.5:5432`;

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const withEnv = (vars) => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    return () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
};
const last = () => factsMigrations.FACTS_MIGRATIONS(X).at(-1);

test("SEC16-U1 facts 0022 is last: in-statement gate, held marker, trusted reconcile+mark, runtime role", () => {
    const m = last();
    assert.equal(m.version, "0022", "the last facts migration is 0022");
    const sql = m.sql ?? "";
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION ${S}\\.facts_identity_gate\\(\\s*p_pin JSONB,\\s*p_flag BOOLEAN,\\s*p_read BOOLEAN`), "the gate");
    assert.match(sql, /IDENTITY_FACTS_STORE_PIN_MISSING/);
    assert.match(sql, /IDENTITY_FACTS_STORE_PIN_MISMATCH/);
    assert.match(sql, /IDENTITY_FACTS_STORE_HELD/, "flag-off reads of a store that held identity data");
    assert.match(sql, /inet_server_addr\(\)/, "the gate reads the live server address");
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${S}\\.facts_identity_marker`), "the held marker");
    assert.match(sql, /TODO[^\n]*restore[- ]generation/i, "the restore-generation counter is left as a TODO");
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION ${S}\\.facts_identity_reconcile_and_mark\\(\\s*p_cms_schema TEXT,\\s*p_pin JSONB,\\s*p_flag BOOLEAN`), "trusted reconcile+mark");
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_reconcile_and_mark\\([^)]*\\)[\\s\\S]*?SECURITY DEFINER[\\s\\S]*?SET search_path = pg_catalog, pg_temp`));
    for (const sig of ["facts_identity_readiness_begin\\(TEXT\\)", "facts_identity_readiness_mark\\(TEXT, BOOLEAN, TEXT\\)",
        "facts_identity_readiness_mark\\(TEXT, BOOLEAN, TEXT, BIGINT\\)", "facts_identity_reconcile\\(TEXT\\)", "facts_identity_attach\\(TEXT\\)"]) {
        assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${S}\\.${sig} FROM PUBLIC`), `PUBLIC EXECUTE revoked: ${sig}`);
    }
    assert.match(sql, new RegExp(`CREATE ROLE ${RUNTIME_ROLE} NOLOGIN`), "the runtime role");
    assert.doesNotMatch(sql, new RegExp(`GRANT [^;]*(INSERT|UPDATE|DELETE)[^;]* ON ${S}\\.facts_identity_(store|readiness|marker|cms) TO ${RUNTIME_ROLE}`),
        "no direct writes to the identity control tables for the runtime role");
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
            if (text.includes("to_regclass")) return { rows: [{ present: true }] };
            if (text.includes("schema_migrations") && text.trim().startsWith("SELECT version")) return { rows: versions };
            return { rows: [] };
        },
        release() {},
    };
    return {
        calls,
        async connect() { return client; },
        async query(sql, params = []) {
            const text = String(sql);
            calls.push({ sql: text, params });
            return answer(text, params);
        },
        async end() {},
    };
}

const live = { uuid: STORE_A, server: SERVER_1, host: "10.0.0.5", port: 5432 };
const answer = (sql) => {
    if (/pg_has_role\(/.test(sql)) return { rows: [{ privileged: false, problem: null }] };
    if (/inet_server_addr\(\)/.test(sql) && !/facts_identity_gate\(/.test(sql)) return { rows: [{ ...live }] };
    if (/facts_identity_reconcile_and_mark\(/.test(sql)) return { rows: [{ state: "ready" }] };
    if (/facts_identity_store_generation\(/.test(sql)) return { rows: [{ generation: "7" }] };
    if (/facts_identity_readiness_begin\(/.test(sql)) return { rows: [{ state: "pending" }] };
    if (/facts_identity_reconcile\(/.test(sql)) return { rows: [{ reconciled: true }] };
    if (/facts_identity_readiness_mark\(/.test(sql)) return { rows: [{ state: "ready" }] };
    if (/own_state/.test(sql)) {
        return { rows: [{ ready: true, pair_ready: true, own_state: "ready", store_id: STORE_A, own_store_id: STORE_A,
            own_rule_epoch: 19, store_state: "ok", pin_state: "ok" }] };
    }
    if (/facts_tombstone_stats/.test(sql)) return { rows: [{ total: 0 }] };
    return { rows: [{ committed: 0, deleted_count: 0, purged: 0, affected: 0, skipped: 0 }] };
};

async function scriptedStore(t) {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", X, { cmsSchema: N, ...NO_TIMER });
    await store.pool.end().catch(() => {});
    const pool = scriptedPool(answer);
    store.pool = pool;
    t.after(async () => { await store.close().catch(() => {}); reset(); });
    return { store, pool };
}

const OPS = {
    readFacts: ["facts_read_facts", (s) => s.readFacts({ keyPattern: "k/%", limit: 10 }, { unrestricted: true })],
    storeFact: ["facts_store_fact", (s) => s.storeFact({ key: "k/1", value: 1, shared: true })],
    deleteFact: ["facts_delete_fact", (s) => s.deleteFact({ key: "k/1", shared: true })],
    deleteFactPattern: ["facts_delete_fact", (s) => s.deleteFact({ key: "k/%", pattern: true, scope: "shared" })],
    deleteSessionFacts: ["facts_delete_session_facts", (s) => s.deleteSessionFactsForSession("s1")],
    sessionStats: ["facts_get_session_facts_stats", (s) => s.getSessionFactsStats("s1")],
    statsForSessions: ["facts_get_facts_stats_for_sessions", (s) => s.getFactsStatsForSessions(["s1"])],
    sharedStats: ["facts_get_shared_facts_stats", (s) => s.getSharedFactsStats()],
    uncrawled: ["facts_read_uncrawled", (s) => s.readUncrawledFacts({ keyPrefix: "k/", limit: 5 })],
    crawledKeys: ["facts_set_crawled_by_keys", (s) => s.setFactsCrawled({ keys: [{ key: "k/1", shared: true }], crawled: true })],
    crawledPrefix: ["facts_set_crawled_by_prefix", (s) => s.setFactsCrawled({ prefix: "k/", crawled: true })],
    purge: ["facts_purge_expired", (s) => s.purgeExpiredFacts(60, 10)],
    tombstoneStats: ["facts_tombstone_stats", (s) => s.getFactsTombstoneStats(60)],
    forcePurge: ["facts_force_purge", (s) => s.forcePurgeFacts({ cutoff: new Date(), limit: 10 })],
};

test("SEC16-U2 every facts operation checks the pin inside its own statement, with no separate precheck", async (t) => {
    for (const flag of ["1", undefined]) {
        const restore = withEnv({ [GATE]: flag, [PIN_ENV]: PIN_OK });
        t.after(restore);
        for (const [name, [fn, run]] of Object.entries(OPS)) {
            const { store, pool } = await scriptedStore(t);
            await run(store).catch(() => null);
            const ops = pool.calls.filter((c) => c.params && c.sql.includes(`${X}.${fn}`));
            assert.ok(ops.length > 0, `flag ${flag ?? "off"}: ${name} issued its statement`);
            for (const op of ops) {
                assert.match(op.sql, /facts_identity_gate\(/, `flag ${flag ?? "off"}: ${name}: the pin gate is in the same statement`);
                assert.ok(op.params.some((p) => typeof p === "string" && p.includes(STORE_A)),
                    `flag ${flag ?? "off"}: ${name}: the deployment pin is a parameter of the statement`);
            }
            const prechecks = pool.calls.filter((c) => c.params && /inet_server_addr\(\)/.test(c.sql) && !/facts_identity_gate\(/.test(c.sql));
            assert.equal(prechecks.length, 0, `flag ${flag ?? "off"}: ${name}: no separate pin precheck`);
            await store.close();
        }
        restore();
    }
});

test("SEC16-U3 initialize reconciles only through the trusted facts_identity_reconcile_and_mark", async (t) => {
    const restore = withEnv({ [GATE]: "1", [PIN_ENV]: PIN_OK });
    t.after(restore);
    const { store, pool } = await scriptedStore(t);
    await store.initialize();
    const sqls = pool.calls.filter((c) => c.params).map((c) => c.sql);
    const rm = pool.calls.filter((c) => c.params && /facts_identity_reconcile_and_mark\(/.test(c.sql));
    assert.equal(rm.length, 1, "one trusted reconcile+mark");
    assert.deepEqual(rm[0].params.slice(0, 1), [N], "scoped to the configured catalog");
    assert.equal(rm[0].params.length, 3, "catalog, deployment pin and flag only — no caller-supplied success");
    for (const own of [/facts_identity_readiness_begin\(/, /facts_identity_readiness_mark\(/, /facts_identity_reconcile\(\$/, /facts_identity_attach\(/]) {
        assert.equal(sqls.filter((s) => own.test(s)).length, 0, `no separate ${own} statement`);
    }
});

test("SEC16-U4 the Horizon facts provider refuses to start with the identity flag on", async (t) => {
    const restore = withEnv({ [GATE]: "1" });
    t.after(restore);
    const e = await createFactStoreForUrl("postgres://u:p@127.0.0.1:1/none", undefined, { provider: "horizon" }).then(() => null, (x) => x);
    assert.match(String(e?.message ?? "(created)"), new RegExp(identity.IDENTITY_PLATFORM_HORIZON_FACTS_REASON ?? "Horizon provider"),
        "the refusal names the Horizon exclusion");
    assert.doesNotMatch(String(e?.message ?? ""), /could not be loaded/, "refused before the provider package is loaded");
});

test("SEC16-U5 the rotation is scoped to one configured catalog", async () => {
    for (const cmsSchema of [undefined, "", "bad schema", "x;drop"]) {
        let touched = 0;
        const pool = { async connect() { touched++; return { async query() { touched++; return { rows: [] }; }, release() {} }; }, async query() { touched++; return { rows: [] }; } };
        const e = await rotate({ isAdmin: true }, { pool, factsSchema: X, cmsSchema }).then(() => null, (x) => x);
        assert.match(String(e?.message ?? "(rotated)"), /cmsSchema/, `cmsSchema ${JSON.stringify(cmsSchema)} refused`);
        assert.equal(touched, 0, "refused before any database access");
    }
});
