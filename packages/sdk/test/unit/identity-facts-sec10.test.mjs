/**
 * WO-SEC-10 — durable, cross-process facts identity readiness (failing-first, DB-free).
 *
 * - A failed identity reconciliation is recorded durably (facts migration 0016:
 *   facts_identity_readiness) and the facts store keeps retrying: a second initialize()
 *   re-attempts, and a per-store timer retries with exponential backoff until positive.
 * - The process refusal (IDENTITY_FACTS_NOT_RECONCILED) is per facts store (source) and is
 *   cleared once that store's durable readiness is positive again.
 * - close() stops the timer: no query after close.
 * - 0016 gates every session-row read path (facts_read_facts, facts_read_uncrawled and the three
 *   stats functions) on facts_identity_ready(), wrapping the 0015 functions.
 *
 * The identity-sessions module is imported as a namespace so each case fails on behavior at HEAD.
 *
 * Run: node --test test/unit/identity-facts-sec10.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as identity from "../../dist/identity-sessions.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { FACTS_MIGRATIONS } from "../../dist/facts-migrations.js";

const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const SCHEMA = "fx_sec10";

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One fake database shared by several pools (= processes): facts migrations already applied,
 * an in-memory facts_identity_readiness table, and a scripted facts_identity_reconcile.
 */
let fakeDbCount = 0;
function fakeDb() {
    const readiness = new Map();
    // WO-SEC-13: each fake database has its own store identity (facts_identity_store_id()); the
    // readiness rows are stamped with it and the current rule epoch by mark.
    const storeId = `5ec10000-0000-4000-8000-${String(++fakeDbCount).padStart(12, "0")}`;
    const versions = FACTS_MIGRATIONS(SCHEMA).map((m) => ({ version: m.version }));
    const isReady = () => [...readiness.values()].every((s) => s !== "pending" && s !== "failed");
    return {
        readiness,
        storeId,
        /** WO-SEC-17: the maintenance role's trusted reconcile (outside every worker). */
        maintain(cms, ok) { readiness.set(cms, ok ? "ready" : "failed"); },
        /** `answers`: reconcile results in order (true / false / Error); the last one repeats. */
        pool(answers, opts = {}) {
            const queue = [...answers];
            const calls = [];
            let connects = 0;
            let inflight = 0;
            const stats = { maxInflight: 0 };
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
                stats,
                get connects() { return connects; },
                reconcileCalls() { return calls.filter((c) => /facts_identity_reconcile(_and_mark)?\(/.test(c.sql)); },
                async connect() { connects++; return client; },
                async query(sql, params = []) {
                    // WO-SEC-17: the runtime role check is always on; this mock role is unprivileged.
                    if (/pg_has_role\(/.test(String(sql))) return { rows: [{ privileged: false, problem: null }] };
                    const text = String(sql);
                    const call = { sql: text, params, at: Date.now() };
                    calls.push(call);
                    if (/facts_identity_reconcile_and_mark\(/.test(text)) {
                        // WO-SEC-16 (facts 0022): begin, reconcile and mark in one server-side call; a
                        // failing reconcile is caught inside it and recorded failed.
                        const cms = params[0];
                        if (readiness.get(cms) !== "ready") readiness.set(cms, "pending");
                        inflight++;
                        stats.maxInflight = Math.max(stats.maxInflight, inflight);
                        try {
                            if (opts.reconcileDelayMs) await sleep(opts.reconcileDelayMs);
                            const answer = queue.length > 1 ? queue.shift() : queue[0];
                            const state = answer === true ? "ready" : "failed";
                            readiness.set(cms, state);
                            return { rows: [{ state }] };
                        } finally {
                            inflight--;
                        }
                    }
                    if (/facts_identity_readiness_begin\(/.test(text)) {
                        const cms = params[0];
                        const next = readiness.get(cms) === "ready" ? "ready" : "pending";
                        readiness.set(cms, next);
                        return { rows: [{ state: next }] };
                    }
                    if (/facts_identity_reconcile\(/.test(text)) {
                        inflight++;
                        stats.maxInflight = Math.max(stats.maxInflight, inflight);
                        try {
                            if (opts.reconcileDelayMs) await sleep(opts.reconcileDelayMs);
                            const answer = queue.length > 1 ? queue.shift() : queue[0];
                            if (answer instanceof Error) throw answer;
                            return { rows: [{ reconciled: answer }] };
                        } finally {
                            inflight--;
                        }
                    }
                    if (/facts_identity_readiness_mark\(/.test(text)) {
                        const state = params[1] === true ? "ready" : "failed";
                        readiness.set(params[0], state);
                        return { rows: [{ state }] };
                    }
                    if (/facts_identity_ready\(/.test(text)) {
                        // WO-SEC-11: the store also asks facts_identity_pair_ready(cms) (own row ready AND ready()).
                        return { rows: [{
                            ready: isReady(),
                            own_state: params.length > 0 ? (readiness.get(params[0]) ?? null) : undefined,
                            pair_ready: params.length > 0 ? readiness.get(params[0]) === "ready" && isReady() : undefined,
                            store_id: storeId,
                            own_store_id: params.length > 0 && readiness.has(params[0]) ? storeId : null,
                            own_rule_epoch: params.length > 0 && readiness.has(params[0]) ? 19 : null,
                        }] };
                    }
                    return { rows: [] };
                },
                async end() {},
            };
        },
    };
}

const stores = [];
async function storeWith(pool, cmsSchema, opts = {}) {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", SCHEMA, { cmsSchema, ...opts });
    await store.pool.end().catch(() => {});
    store.pool = pool;
    stores.push(store);
    return store;
}
async function closeAll() {
    while (stores.length) await stores.pop().close().catch(() => {});
    reset();
}

const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

async function waitFor(predicate, ms = 2_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await predicate()) return true;
        await sleep(10);
    }
    return predicate();
}

// WO-SEC-17: workers never reconcile. The maintenance role runs the trusted reconcile
// (pilotswarm identity reconcile); db.maintain(cms, ok) stands for it. The stores only read the
// durable readiness, on initialize() and on their timer.

test("SEC10-U1 initialize() re-reads durable readiness on every call until positive; never reconciles; migrations run once", async (t) => {
    t.after(closeAll);
    reset();
    const db = fakeDb();
    const pool = db.pool([]);
    const store = await storeWith(pool, "cms_u1", NO_TIMER);

    await assert.doesNotReject(() => store.initialize());
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE), "no durable readiness: refused");

    db.maintain("cms_u1", false);
    await assert.doesNotReject(() => store.initialize(), "a failed readiness never makes initialize throw");
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE));

    db.maintain("cms_u1", true);
    await store.initialize();
    assert.equal(identity.identityFactsRefusal(), null, "refusal cleared once the durable readiness is positive");

    await store.initialize();
    assert.equal(pool.reconcileCalls().length, 0, "the worker never reconciles");
    assert.equal(pool.connects, 1, "migrations ran once");
});

test("SEC10-U2 the refusal registry is per facts store and clears after that store's readiness is positive", async (t) => {
    t.after(closeAll);
    reset();
    assert.equal(typeof identity.clearIdentityFactsRefusal, "function", "clearIdentityFactsRefusal is exported");
    assert.equal(typeof identity.identityFactsDurableRefusal, "function", "identityFactsDurableRefusal is exported");

    // Module level: two sources; clearing one keeps the other.
    identity.recordIdentityFactsRefusal("store a failed", "a");
    identity.recordIdentityFactsRefusal("store b failed", "b");
    identity.clearIdentityFactsRefusal?.("a");
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(`${CODE}[\\s\\S]*store b failed`));
    identity.clearIdentityFactsRefusal?.("b");
    assert.equal(identity.identityFactsRefusal(), null);

    // Stores in separate databases: one failing, one ok ⇒ still refused.
    const failingDb = fakeDb();
    const okDb = fakeDb();
    const failing = await storeWith(failingDb.pool([]), "cms_x", NO_TIMER);
    const ok = await storeWith(okDb.pool([]), "cms_y", NO_TIMER);
    okDb.maintain("cms_y", true);
    failingDb.maintain("cms_x", false);
    await ok.initialize();
    assert.equal(identity.identityFactsRefusal(), null, "a positive store records nothing");
    await failing.initialize();
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE));
    assert.equal(typeof ok.identityReadiness, "function", "PgFactStore.identityReadiness exists");
    assert.deepEqual(await ok.identityReadiness?.(), { ready: true, reason: null, storeId: okDb.storeId });
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE), "another store's success does not clear the refusal");
    const durable = await identity.identityFactsDurableRefusal?.();
    assert.match(durable ?? "", new RegExp(CODE), "async durable check refuses");

    failingDb.maintain("cms_x", true);
    await failing.initialize();
    assert.equal(identity.identityFactsRefusal(), null, "cleared after the failing store recovers");
    const failingPair = { ...failing.identityPair(), storeId: (await failing.identityReadiness()).storeId };
    assert.equal(failingPair.storeId, failingDb.storeId);
    assert.equal(await identity.identityFactsDurableRefusal?.(failingPair), null);
});

test("SEC10-U2b another process's failure in the same facts schema makes this store not ready", async (t) => {
    t.after(closeAll);
    reset();
    const db = fakeDb();
    const b = await storeWith(db.pool([]), "cms_b", NO_TIMER);
    const a = await storeWith(db.pool([]), "cms_a", NO_TIMER);
    db.maintain("cms_b", true);
    await b.initialize();
    assert.equal(identity.identityFactsRefusal(), null);
    db.maintain("cms_a", false);
    await a.initialize();
    const view = await b.identityReadiness?.();
    assert.equal(view?.ready, false, "B sees A's durable failure");
    assert.match(view?.reason ?? "", /readiness/);
    db.maintain("cms_a", true);
    await a.initialize();
    const after = await b.identityReadiness?.();
    assert.equal(after?.ready, true, "B positive again after A recovers");
    assert.equal(identity.identityFactsRefusal(), null);
});

test("SEC10-U3 the timer re-reads durable readiness until positive; close() stops it", async (t) => {
    t.after(closeAll);
    reset();
    const db = fakeDb();
    const pool = db.pool([]);
    const store = await storeWith(pool, "cms_u3", { identityRetryBaseMs: 40, identityRetryMaxMs: 80, identityPollMs: 30 });
    db.maintain("cms_u3", false);
    await store.initialize();
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE));

    db.maintain("cms_u3", true);
    assert.ok(await waitFor(() => identity.identityFactsRefusal() === null, 1_000), "refusal cleared without a new initialize");

    // Ready: the timer polls durable readiness (another process's failure becomes visible).
    db.readiness.set("cms_other", "failed");
    assert.ok(await waitFor(() => /readiness/.test(identity.identityFactsRefusal() ?? ""), 1_000), "poll picks up a foreign failure");
    db.readiness.set("cms_other", "ready");
    assert.ok(await waitFor(() => identity.identityFactsRefusal() === null, 1_000), "poll clears it again");
    assert.equal(pool.reconcileCalls().length, 0, "the timer never reconciles");

    await store.close();
    const n = pool.calls.length;
    await sleep(250);
    assert.equal(pool.calls.length, n, "no query after close()");
});

test("SEC10-U3b concurrent initialize() and timer checks never reconcile", async (t) => {
    t.after(closeAll);
    reset();
    const db = fakeDb();
    const pool = db.pool([]);
    const store = await storeWith(pool, "cms_u3b", { identityRetryBaseMs: 5, identityRetryMaxMs: 5, identityPollMs: 1_000 });
    await Promise.all([store.initialize(), store.initialize(), sleep(20).then(() => store.initialize())]);
    db.maintain("cms_u3b", true);
    assert.ok(await waitFor(() => identity.identityFactsRefusal() === null, 1_000));
    assert.equal(pool.reconcileCalls().length, 0, "no reconcile from the worker");
});

// sha256 of each applied facts migration's SQL for schema "fx_sec10", pinned at 0015.
const APPLIED = {
    "0013:identity_session_facts": "748bda5c655f0770ffbb5911b295b0f02c9d76f2630e65a4d31e0e7aad930c5d",
    "0014:identity_facts_privileged_paths": "15a4da1d27c09bc9cdca2a64ee82a0552c531b95fa26174e54d0ba25c182dd81",
    "0015:identity_facts_orphans": "19e8dc3ee412eaa9ea66989ea876e9115f97b78812285edba537b77d97d38037",
};

test("SEC10-U4 facts migration 0016 adds durable readiness and gates every session-row read on it", () => {
    const list = FACTS_MIGRATIONS(SCHEMA);
    for (const [id, sha] of Object.entries(APPLIED)) {
        const [version, name] = id.split(":");
        const m = list.find((x) => x.version === version);
        assert.ok(m, `${version} present`);
        assert.equal(m.name, name);
        assert.equal(createHash("sha256").update(m.sql).digest("hex"), sha, `${version} SQL unchanged`);
    }
    const i15 = list.findIndex((m) => m.version === "0015");
    const m = list[i15 + 1];
    assert.ok(m, "a facts migration follows 0015");
    assert.equal(m.version, "0016");
    assert.equal(m.name, "identity_facts_readiness");
    const sql = m.sql;
    const S = `"${SCHEMA}"`;

    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${S}\\.facts_identity_readiness`));
    assert.match(sql, /cms_schema\s+TEXT PRIMARY KEY/);
    assert.match(sql, /CHECK \(state IN \('pending', ?'ready', ?'failed', ?'absent'\)\)/);
    assert.match(sql, new RegExp(`SELECT [\\s\\S]*?'pending'[\\s\\S]*?FROM ${S}\\.facts_identity_cms[\\s\\S]*?ON CONFLICT`), "existing pairs seeded pending");
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_ready\\(\\) RETURNS BOOLEAN`));
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_readiness_begin\\(p_cms_schema TEXT\\) RETURNS TEXT`));
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_readiness_mark\\(p_cms_schema TEXT, p_ok BOOLEAN, p_error TEXT\\) RETURNS TEXT`));

    const gated = [
        ["facts_read_facts", "TEXT, TEXT, TEXT\\[\\], TEXT, TEXT\\[\\], TEXT, TEXT, INT, BOOLEAN, TEXT\\[\\], TEXT, TEXT, TEXT", true],
        ["facts_read_uncrawled", "TEXT, INT", true],
        ["facts_get_session_facts_stats", "TEXT", false],
        ["facts_get_facts_stats_for_sessions", "TEXT\\[\\]", false],
        ["facts_get_shared_facts_stats", "", false],
    ];
    for (const [fn, args, rowFilter] of gated) {
        assert.match(sql, new RegExp(`ALTER FUNCTION ${S}\\.${fn}\\(${args}\\) RENAME TO ${fn}_0015;`), `${fn}: 0015 body kept under a new name`);
        const body = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION ${S}\\.${fn}\\([\\s\\S]*?\\$\\$ LANGUAGE`));
        assert.ok(body, `${fn}: same-name wrapper`);
        assert.match(body[0], new RegExp(`${S}\\.facts_identity_ready\\(\\)`), `${fn}: gated on facts_identity_ready()`);
        assert.match(body[0], new RegExp(`${S}\\.${fn}_0015\\(`), `${fn}: wraps the 0015 body`);
        if (rowFilter) assert.match(body[0], /r\.session_id IS NULL OR r\.session_id = ''/, `${fn}: rows without a session pass`);
    }
    // Writes, deletes, purge, tombstone stats and crawl flags are unchanged.
    for (const fn of ["facts_store_fact", "facts_delete_fact", "facts_delete_session_facts", "facts_purge_expired",
        "facts_force_purge", "facts_tombstone_stats", "facts_set_crawled_by_keys", "facts_set_crawled_by_prefix"]) {
        assert.ok(!sql.includes(`${S}.${fn}(`), `${fn} untouched`);
    }
});
