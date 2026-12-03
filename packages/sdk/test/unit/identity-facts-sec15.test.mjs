/**
 * WO-SEC-15 — external pin, race-free and DB-role-authorized rotation, safe bootstrap
 * (failing-first, no database).
 *
 * - U1: facts migration 0021 (followed by 0022 since WO-SEC-16) binds reconcile and mark to one store generation.
 * - U2: 0021 derives rotation authority from the database role: write guards (row and TRUNCATE)
 *   on the store and readiness tables, the pilotswarm_identity_admin role, SECURITY DEFINER
 *   begin/mark, rotation EXECUTE only for the admin role.
 * - U3: CMS migration 0109 guards the catalog binding the same way.
 * - U4: the fresh-schema bootstrap never fails on the store binding: flag off skips it, flag on
 *   tolerates an unreadable server identity.
 * - U5: with the flag on, facts reads require PILOTSWARM_IDENTITY_FACTS_STORE_PIN to match the
 *   live store id, server identity and server address (missing / mismatch refused, live).
 * - U6: the rotation SDK maps a database privilege refusal to IDENTITY_ADMIN_REQUIRED/403.
 * - U7: reconcileIdentity reads the store generation and passes it to the mark (WO-SEC-16: one
 *   server-side reconcile-and-mark call that reads the generation itself).
 *
 * Run: node --test test/unit/identity-facts-sec15.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as identity from "../../dist/identity-sessions.js";
import * as factsMigrations from "../../dist/facts-migrations.js";
import { runFactsMigrations } from "../../dist/facts-migrator.js";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { PgFactStore } from "../../dist/facts-store.js";

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const PIN_ENV = "PILOTSWARM_IDENTITY_FACTS_STORE_PIN";
const PIN_MISSING = "IDENTITY_FACTS_STORE_PIN_MISSING";
const PIN_MISMATCH = "IDENTITY_FACTS_STORE_PIN_MISMATCH";
const ADMIN = "IDENTITY_ADMIN_REQUIRED";
const ADMIN_ROLE = "pilotswarm_identity_admin";
const STORE_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SERVER_1 = "7300000000000000001/16384";
const X = "fx_sec15";
const N = "cms_sec15";
const S = `"${X}"`;
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const withEnv = (vars) => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    return () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
};
// WO-SEC-16: 0022 follows 0021; these assertions hold for 0021 itself.
const last = () => factsMigrations.FACTS_MIGRATIONS(X).find((m) => m.version === "0021");

test("SEC15-U1 facts 0021 is last and binds reconcile and mark to one store generation", () => {
    const m = last();
    assert.equal(m?.version, "0021", "facts migration 0021 exists");
    const sql = m.sql ?? (m.steps ?? []).join("\n");
    assert.match(sql, new RegExp(`ALTER TABLE ${S}\\.facts_identity_store[\\s\\S]*ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0`));
    assert.match(sql, new RegExp(`ALTER TABLE ${S}\\.facts_identity_readiness[\\s\\S]*ADD COLUMN IF NOT EXISTS begin_generation BIGINT`));
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION ${S}\\.facts_identity_store_generation\\(\\)`));
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION ${S}\\.facts_identity_readiness_mark\\(\\s*p_cms_schema TEXT,\\s*p_ok BOOLEAN,\\s*p_error TEXT,\\s*p_generation BIGINT`),
        "a generation-bound mark");
    assert.match(sql, /generation = t\.generation \+ 1|generation\s*=\s*[^;]*generation\s*\+\s*1/, "the rotation advances the generation");
    assert.match(sql, /'stale'/, "a mark of another generation answers stale");
    assert.match(sql, /FOR SHARE/, "the mark holds the store row against a concurrent rotation");
});

test("SEC15-U2 facts 0021 derives rotation authority from the database role", () => {
    const sql = last().sql ?? "";
    assert.match(sql, new RegExp(`CREATE ROLE ${ADMIN_ROLE} NOLOGIN`), "the admin role is created");
    for (const table of ["facts_identity_store", "facts_identity_readiness"]) {
        assert.match(sql, new RegExp(`CREATE TRIGGER \\w+\\s+BEFORE INSERT OR UPDATE OR DELETE ON ${S}\\.${table}\\s+FOR EACH ROW`), `${table} row guard`);
        assert.match(sql, new RegExp(`CREATE TRIGGER \\w+\\s+BEFORE TRUNCATE ON ${S}\\.${table}\\s+FOR EACH STATEMENT`), `${table} TRUNCATE guard`);
    }
    assert.match(sql, /IDENTITY_ADMIN_REQUIRED/);
    assert.match(sql, /ERRCODE\s*=\s*'42501'/);
    assert.match(sql, /pg_has_role\(/, "authority is a database role membership");
    for (const fn of ["facts_identity_readiness_begin", "facts_identity_readiness_mark"]) {
        assert.match(sql, new RegExp(`FUNCTION ${S}\\.${fn}\\([^)]*\\)[\\s\\S]*?SECURITY DEFINER[\\s\\S]*?SET search_path = pg_catalog, pg_temp`), `${fn} is SECURITY DEFINER with a fixed search_path`);
    }
    assert.doesNotMatch(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_store_rotate\\(\\)[^$]*\\$\\$[\\s\\S]*?\\$\\$[^;]*SECURITY DEFINER`), "the rotation is not SECURITY DEFINER");
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${S}\\.facts_identity_store_rotate\\(\\) FROM PUBLIC`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${S}\\.facts_identity_store_rotate\\(\\) TO ${ADMIN_ROLE}`));
});

test("SEC15-U3 CMS migration 0109 guards the catalog binding", () => {
    const m = CMS_MIGRATIONS(N).find((x) => x.version === "0109");
    assert.ok(m, "CMS migration 0109 exists");
    const sql = m.sql ?? "";
    assert.match(sql, new RegExp(`CREATE TRIGGER \\w+\\s+BEFORE INSERT OR UPDATE OR DELETE ON "${N}"\\.identity_facts_binding\\s+FOR EACH ROW`));
    assert.match(sql, new RegExp(`CREATE TRIGGER \\w+\\s+BEFORE TRUNCATE ON "${N}"\\.identity_facts_binding\\s+FOR EACH STATEMENT`));
    assert.match(sql, /IDENTITY_ADMIN_REQUIRED/);
    assert.match(sql, new RegExp(`GRANT SELECT, INSERT, UPDATE ON "${N}"\\.identity_facts_binding TO ${ADMIN_ROLE}`));
});

function migratorPool() {
    const queries = [];
    const client = {
        async query(sql) {
            const text = String(sql);
            queries.push(text);
            if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
            return { rows: [] };
        },
        release() {},
    };
    return { queries, async connect() { return client; } };
}

test("SEC15-U4 the fresh-schema bootstrap never fails on the store binding", async (t) => {
    for (const flag of [undefined, "1"]) {
        const restore = withEnv({ [GATE]: flag });
        t.after(restore);
        const pool = migratorPool();
        const r = await runFactsMigrations(pool, X);
        restore();
        assert.equal(r.created, true, "a fresh schema");
        const after = pool.queries.filter((q) => /facts_identity_store_rotate\(/.test(q) && !/CREATE OR REPLACE FUNCTION/.test(q));
        if (flag === undefined) {
            assert.equal(after.length, 0, "flag off: the bootstrap does not bind the store");
        } else {
            assert.equal(after.length, 1, "flag on: the bootstrap binds the store once");
            assert.match(after[0], /^\s*DO\s/, "inside a DO block");
            assert.match(after[0], /facts_identity_server_identity\(\) IS NOT NULL/, "only when the server identity is readable");
            assert.match(after[0], /EXCEPTION WHEN others THEN/, "an unreadable server identity never fails the bootstrap");
        }
    }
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
            const text = String(sql);
            calls.push({ sql: text, params });
            return answer(text, params);
        },
        async end() {},
    };
}

const PIN_OK = `schema=${X},uuid=${STORE_A},server=${SERVER_1},addr=10.0.0.5:5432`;
const live = { uuid: STORE_A, server: SERVER_1, host: "10.0.0.5", port: 5432 };
const LIVE_PIN = { uuid: STORE_A, server: SERVER_1, addr: "10.0.0.5:5432" };
const answers = (generation = "7") => (sql, params = []) => {
    // WO-SEC-16 (facts 0022): the runtime role check, and the in-statement pin gate (its last three
    // parameters are the pin entries for this schema, the flag and read/write), emulated here.
    if (/AS privileged/.test(sql)) return { rows: [{ privileged: false, problem: null, held: true }] };
    // WO-SEC-17 (facts 0023): the facts_gated_<op> routines take the pin and flag as their last two parameters.
    const gate = /facts_identity_gate\(/.test(sql) && params.length >= 3 && params.at(-2) === true ? params.at(-3)
        : /facts_gated_/.test(sql) && params.length >= 2 && params.at(-1) === true ? params.at(-2) : undefined;
    if (gate !== undefined) {
        const pins = JSON.parse(String(gate ?? "[]"));
        if (pins.length === 0) throw new Error(`${PIN_MISSING}: no pin entry for facts schema ${X}`);
        if (!pins.some((p) => p.uuid === LIVE_PIN.uuid && p.server === LIVE_PIN.server && p.addr === LIVE_PIN.addr)) {
            throw new Error(`${PIN_MISMATCH}: the live facts store is not the pinned one`);
        }
    }
    if (/facts_identity_reconcile_and_mark\(/.test(sql)) return { rows: [{ state: "ready" }] };
    if (/inet_server_addr\(\)/.test(sql)) return { rows: [{ ...live }] };
    if (/facts_identity_store_generation\(/.test(sql)) return { rows: [{ generation }] };
    if (/facts_identity_readiness_begin\(/.test(sql)) return { rows: [{ state: "pending" }] };
    if (/facts_identity_reconcile\(/.test(sql)) return { rows: [{ reconciled: true }] };
    if (/facts_identity_readiness_mark\(/.test(sql)) return { rows: [{ state: "ready" }] };
    if (/facts_identity_ready\(/.test(sql) || /own_state/.test(sql)) {
        return { rows: [{ ready: true, pair_ready: true, own_state: "ready", store_id: STORE_A, own_store_id: STORE_A,
            own_rule_epoch: 19, store_state: "ok", server_identity: SERVER_1, own_server_identity: SERVER_1 }] };
    }
    return { rows: [] };
};

async function scriptedStore(t) {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", X, { cmsSchema: N, ...NO_TIMER });
    await store.pool.end().catch(() => {});
    const pool = scriptedPool(answers());
    store.pool = pool;
    t.after(async () => { await store.close().catch(() => {}); reset(); });
    return { store, pool };
}

test("SEC15-U5 with the flag on, facts reads require the external pin (read live)", async (t) => {
    const restore = withEnv({ [GATE]: "1", [PIN_ENV]: undefined });
    t.after(restore);
    const { store } = await scriptedStore(t);
    const read = () => store.readFacts({ keyPattern: "k/%", limit: 10 }, { unrestricted: true }).then(() => null, (e) => e);
    const stats = () => store.getSharedFactsStats().then(() => null, (e) => e);

    let e = await read();
    assert.match(String(e?.message ?? "(read)"), new RegExp(PIN_MISSING), "no pin: refused");
    assert.equal(e?.code, PIN_MISSING);
    assert.match(String((await stats())?.message ?? "(read)"), new RegExp(PIN_MISSING), "stats refused too");

    process.env[PIN_ENV] = `schema=other,uuid=${STORE_A},server=${SERVER_1},addr=10.0.0.5:5432`;
    assert.match(String((await read())?.message ?? "(read)"), new RegExp(PIN_MISSING), "a pin for another schema only: missing");

    for (const bad of [PIN_OK.replace("10.0.0.5:5432", "10.0.0.6:5432"), PIN_OK.replace(STORE_A, "bbbbbbbb-2222-4222-8222-222222222222"),
        PIN_OK.replace(SERVER_1, "7400000000000000002/16384"), PIN_OK.replace(":5432", ":5433")]) {
        process.env[PIN_ENV] = bad;
        e = await read();
        assert.match(String(e?.message ?? "(read)"), new RegExp(PIN_MISMATCH), `mismatch refused: ${bad}`);
        assert.equal(e?.code, PIN_MISMATCH);
    }

    process.env[PIN_ENV] = `schema=other,uuid=x,server=y,addr=z:1; ${PIN_OK}`;
    e = await read();
    assert.doesNotMatch(String(e?.message ?? ""), /IDENTITY_FACTS_STORE_PIN/, "the matching entry opens reads");

    process.env[GATE] = "0";
    delete process.env[PIN_ENV];
    e = await read();
    assert.doesNotMatch(String(e?.message ?? ""), /IDENTITY_FACTS_STORE_PIN/, "flag off: no pin required");
});

test("SEC15-U6 the rotation SDK maps a database privilege refusal to IDENTITY_ADMIN_REQUIRED/403", async () => {
    for (const err of [
        Object.assign(new Error("permission denied for function facts_identity_store_rotate"), { code: "42501" }),
        Object.assign(new Error("IDENTITY_ADMIN_REQUIRED: facts_identity_store is written only by the identity admin role"), { code: "42501" }),
    ]) {
        const client = {
            async query(sql) {
                if (/facts_identity_store_rotate\(/.test(String(sql))) throw err;
                if (/facts_identity_deployment/.test(String(sql))) return { rows: [{ cms_schema: N }] };   // WO-SEC-17: the approved catalog
                if (/facts_identity_cms/.test(String(sql))) return { rows: [{ known: true }] };   // WO-SEC-16: a registered catalog
                return { rows: [] };
            },
            release() {},
        };
        const e = await rotate({ isAdmin: true }, { pool: { async connect() { return client; } }, factsSchema: X, cmsSchema: N }).then(() => null, (x) => x);
        assert.match(String(e?.message ?? "(rotated)"), new RegExp(ADMIN), `refused: ${err.message}`);
        assert.equal(e?.code, ADMIN);
        assert.equal(e?.status, 403);
    }
});

test("SEC15-U7 the worker never reconciles or marks (WO-SEC-17: the maintenance role reconciles)", async (t) => {
    const restore = withEnv({ [GATE]: "1" });
    t.after(restore);
    const { store, pool } = await scriptedStore(t);
    await store.initialize();
    assert.equal(pool.calls.filter((c) => /facts_identity_reconcile(_and_mark)?\(/.test(c.sql)).length, 0, "no reconcile from the worker");
    assert.equal(pool.calls.filter((c) => /facts_identity_readiness_(begin|mark)\(/.test(c.sql)).length, 0, "no begin or mark from the worker");
});
