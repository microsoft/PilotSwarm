/**
 * WO-SEC-9 item 2 — legacy orphan facts (failing-first, DB-free).
 *
 * - A facts store that cannot reconcile identity protection with its session catalog
 *   (facts_identity_reconcile returns FALSE or fails) refuses identity mode, process-wide
 *   (IDENTITY_FACTS_NOT_RECONCILED). Its initialize never throws: managed sessions keep working.
 * - Facts migration 0015 (after an unchanged 0014) holds the store-side rules: hard-delete
 *   tombstones, the tombstone check on write, quarantine of post-identity-era orphans.
 *
 * The identity-sessions module is imported as a namespace so each case fails on behavior at HEAD.
 *
 * Run: node --test test/unit/identity-facts-sec9.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as identity from "../../dist/identity-sessions.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { FACTS_MIGRATIONS } from "../../dist/facts-migrations.js";

const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const ENV_ON = Object.freeze({ PILOTSWARM_IDENTITY_SESSIONS: "1" });

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

/** A stub pg pool: every facts migration already applied; `reconcile` answers the reconcile/attach call. */
function stubPool(reconcile) {
    const versions = FACTS_MIGRATIONS("fx_sec9").map((m) => ({ version: m.version }));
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
        async query(sql, params) {
            calls.push({ sql: String(sql), params });
            return reconcile(String(sql), params);
        },
        async end() {},
    };
}

async function storeWith(pool, cmsSchema = "cms_sec9") {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", "fx_sec9", { cmsSchema });
    await store.pool.end().catch(() => {});
    store.pool = pool;
    return store;
}

// WO-SEC-10: initialize also reads the durable readiness (facts 0016, `ready`); it follows the reconcile answer.
// WO-SEC-11: readiness begin/mark/own row answer a known state, and the pair readiness (facts 0017) follows it too.
// WO-SEC-13: the own row is stamped with the live store identity and the current rule epoch (facts 0019).
const STORE = "5ec09000-0000-4000-8000-000000000009";
const answer = (value) => ({ rows: [{ facts_identity_reconcile: value, facts_identity_attach: value, reconciled: value, ok: value, ready: value,
    state: value === true ? "ready" : "pending", own_state: value === true ? "ready" : "pending", pair_ready: value,
    store_id: STORE, own_store_id: STORE, own_rule_epoch: 19 }] });

const RECONCILE = /facts_identity_reconcile_and_mark\(\$1, \$2::jsonb, \$3\)/;

test("SEC9-U1 recordIdentityFactsRefusal makes identitySessionsDisabledReason refuse with IDENTITY_FACTS_NOT_RECONCILED", (t) => {
    t.after(reset);
    reset();
    assert.equal(typeof identity.recordIdentityFactsRefusal, "function", "recordIdentityFactsRefusal is exported");
    assert.equal(identity.IDENTITY_FACTS_NOT_RECONCILED, CODE);
    assert.equal(identity.identitySessionsDisabledReason(ENV_ON), null, "precondition: identity mode enabled");

    identity.recordIdentityFactsRefusal("facts_identity_reconcile returned false");
    const reason = identity.identitySessionsDisabledReason(ENV_ON);
    assert.ok(reason, "identity mode refused");
    assert.match(reason, /identity sessions are disabled/);
    assert.match(reason, new RegExp(CODE));
    assert.equal(identity.identitySessionsEnabled(ENV_ON), false);
    // Never cleared by a later success; only the test hook resets it.
    identity.recordIdentityFactsRefusal("second");
    assert.match(identity.identitySessionsDisabledReason(ENV_ON), new RegExp(CODE));
    identity.__resetIdentityFactsRefusalForTests();
    assert.equal(identity.identitySessionsDisabledReason(ENV_ON), null);
});

test("SEC9-U2 facts store initialize: reconcile FALSE or failing records the refusal and does not throw", async (t) => {
    t.after(reset);
    for (const [label, reconcile] of [
        ["returns false", () => answer(false)],
        ["returns null", () => answer(null)],
        // WO-SEC-11: a failing readiness registration no longer reconciles; the reconcile itself throws here.
        ["throws", (sql) => { if (/facts_identity_reconcile(_and_mark)?\(/.test(sql)) throw new Error("relation does not exist"); return answer(false); }],
    ]) {
        reset();
        const pool = stubPool(reconcile);
        const store = await storeWith(pool);
        await assert.doesNotReject(() => store.initialize(), `${label}: initialize must not throw`);
        // WO-SEC-16: begin, reconcile and mark run as one server-side call (facts 0022).
        const call = pool.calls.find((c) => RECONCILE.test(c.sql));
        assert.ok(call, `${label}: initialize calls facts_identity_reconcile_and_mark: ${JSON.stringify(pool.calls.map((c) => c.sql))}`);
        assert.match(call.sql, /"?fx_sec9"?\.facts_identity_reconcile_and_mark/);
        assert.equal(call.params[0], "cms_sec9");
        const reason = identity.identitySessionsDisabledReason(ENV_ON);
        assert.ok(reason && reason.includes(CODE), `${label}: refusal recorded (${reason})`);
    }

    // A successful reconcile records nothing.
    reset();
    const ok = stubPool(() => answer(true));
    const store = await storeWith(ok);
    await store.initialize();
    assert.ok(ok.calls.some((c) => RECONCILE.test(c.sql)));
    assert.equal(identity.identitySessionsDisabledReason(ENV_ON), null);
});

// sha256 of each applied facts migration's SQL for schema "fx_sec9", pinned before 0015 was added.
const APPLIED = {
    "0013:identity_session_facts": "f332dd52cfd2424511f43a0212185bae12891b7dea8fddb276bcbe14372bede8",
    "0014:identity_facts_privileged_paths": "d68a67e90d6648a6e53ac13635d77ba4527c7ea40f7bc9df0c3d87c5801fd623",
};

test("SEC9-U3 facts migration 0015 follows an unchanged 0014 and carries tombstones, reconcile, quarantine", () => {
    const list = FACTS_MIGRATIONS("fx_sec9");
    for (const [id, sha] of Object.entries(APPLIED)) {
        const [version, name] = id.split(":");
        const m = list.find((x) => x.version === version);
        assert.ok(m, `${version} present`);
        assert.equal(m.name, name);
        assert.equal(createHash("sha256").update(m.sql).digest("hex"), sha, `${version} SQL unchanged`);
    }
    const i14 = list.findIndex((m) => m.version === "0014");
    const next = list[i14 + 1];
    assert.ok(next, "a facts migration follows 0014");
    assert.equal(next.version, "0015");
    // WO-SEC-10: 0016 (durable readiness) follows; 0015 itself is unchanged by it.
    assert.ok(list.slice(i14 + 2).every((m) => m.version > "0015"), "only later facts migrations follow 0015");
    const sql = next.sql;
    assert.match(sql, /CREATE TABLE IF NOT EXISTS "fx_sec9"\.facts_identity_tombstones/);
    assert.match(sql, /session_id\s+TEXT PRIMARY KEY/);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS identity_quarantined_at TIMESTAMPTZ/);
    assert.match(sql, /FUNCTION "fx_sec9"\.facts_identity_reconcile\(p_cms_schema TEXT\) RETURNS BOOLEAN/);
    assert.match(sql, /facts_identity_attach\(/);
    assert.match(sql, /schema_migrations/);
    assert.match(sql, /'0106'/);
    // Purge records a tombstone; stamp honours it.
    assert.match(sql, /FUNCTION "fx_sec9"\.facts_identity_session_purge\(\)[\s\S]*?INSERT INTO "fx_sec9"\.facts_identity_tombstones[\s\S]*?\$\$;/);
    assert.match(sql, /FUNCTION "fx_sec9"\.facts_identity_stamp\(\)[\s\S]*?facts_identity_tombstone[\s\S]*?\$\$;/);
});
