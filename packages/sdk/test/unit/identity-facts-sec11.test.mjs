/**
 * WO-SEC-11 — identity admission needs POSITIVE facts identity readiness for the actual
 * (facts schema, CMS schema) pair, and every caller acts on the durable result (failing-first, DB-free).
 *
 * - identityFactsDurableRefusal(cmsSchema): an empty readiness registry, an unknown CMS schema, a
 *   registered store for a different CMS schema only, or ANY registered store that is not ready
 *   (or throws) refuses with IDENTITY_FACTS_NOT_RECONCILED.
 * - PgSessionCatalog.createSession / PilotSwarmClient.createSession (identityMode "user") and
 *   SessionManager identity turns throw on that result (IDENTITY_SESSIONS_DISABLED, 403) — they do not
 *   rely on the sync refusal cache, which a readiness source need not touch.
 * - PgFactStore: a failed readiness registration (facts_identity_readiness_begin throws) never ends
 *   ready, and a missing own readiness row is never ready (pair readiness, not local state).
 * - The admin tombstone aggregate fails closed while not ready (no fabricated zeros): PgFactStore,
 *   the management client and the portal runtime reject with IDENTITY_FACTS_NOT_RECONCILED.
 * - Facts migration 0017 (0013–0016 unchanged) carries the stricter readiness, the pair check and the
 *   tombstone gate.
 *
 * Only pre-existing exports are imported (namespace import for identity-sessions), so each case fails on
 * an assertion at HEAD. No environment value is printed; every env change is restored in t.after.
 *
 * Run: node --test test/unit/identity-facts-sec11.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as identity from "../../dist/identity-sessions.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { FACTS_MIGRATIONS } from "../../dist/facts-migrations.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PilotSwarmClient } from "../../dist/client.js";
import { SessionManager } from "../../dist/session-manager.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";

const CODE = "IDENTITY_FACTS_NOT_RECONCILED";
const DISABLED = "IDENTITY_SESSIONS_DISABLED";
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const FACTS = "fx_sec11";
const CMS = "cms_sec11";
const STORE = "5ec11000-0000-4000-8000-000000000011";   // WO-SEC-13: fake store identity of the admission pair
const ALICE = { provider: "test", subject: "alice" };
// Every env name the platform check reads; cleared per test so the host environment cannot leak in.
const PLATFORM_ENV = ["PILOTSWARM_USE_MANAGED_IDENTITY", "PILOTSWARM_RUNTIME_PROVIDER", "HORIZON_DATABASE_URL",
    "PILOTSWARM_FACTSTORE_URL", "PILOTSWARM_RUNTIME_FACTS_URL", "PILOTSWARM_SESSION_CATALOG_URL",
    "PILOTSWARM_RUNTIME_SESSION_CATALOG_URL", "PILOTSWARM_RUNTIME_URL", "DATABASE_URL"];
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });

const reset = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};

/** Identity flag on, every platform env cleared; restored after the test. Values are never printed. */
function platformEnv(t) {
    const names = [FLAG, ...PLATFORM_ENV];
    const before = new Map(names.map((name) => [name, process.env[name]]));
    for (const name of PLATFORM_ENV) delete process.env[name];
    process.env[FLAG] = "1";
    t.after(() => {
        for (const [name, value] of before) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
}

/**
 * Register a fake readiness source for (FACTS, cmsSchema). It answers identityReadiness() itself and
 * never touches the sync refusal cache. Unregistered after the test.
 */
/** The full admission pair for `cmsSchema` on the fake store (WO-SEC-12; store identity since WO-SEC-13). */
const pairOf = (cmsSchema) => ({ storeId: STORE, factsSchema: FACTS, cmsSchema });

function addSource(t, cmsSchema, ready, opts = {}) {
    assert.equal(typeof identity.registerIdentityReadinessSource, "function", "registerIdentityReadinessSource is exported");
    const source = {
        calls: 0,
        // WO-SEC-12: a source answers the full pair; WO-SEC-13: the store identity comes live with readiness.
        identityPair: () => ({ factsSchema: FACTS, cmsSchema }),
        async identityReadiness() {
            source.calls++;
            if (opts.throws) throw new Error("fake readiness query failed");
            return ready ? { ready: true, reason: null, storeId: STORE } : { ready: false, reason: `fake: ${cmsSchema} not ready` };
        },
    };
    identity.registerIdentityReadinessSource(source);
    t.after(() => identity.unregisterIdentityReadinessSource?.(source));
    return source;
}

/** An IDENTITY_SESSIONS_DISABLED refusal (403) naming IDENTITY_FACTS_NOT_RECONCILED. */
function assertFactsRefusal(err, label) {
    assert.ok(err, `${label}: refused`);
    assert.equal(err.code, DISABLED, `${label}: code (${err?.message})`);
    assert.equal(err.status, 403, `${label}: status`);
    assert.match(String(err.message), new RegExp(CODE), `${label}: names ${CODE}`);
    assert.match(String(err.message), /identity sessions are disabled/, `${label}: clear message`);
}

const caught = (promise) => promise.then(() => null, (err) => err);

test("SEC11-U1 an empty readiness registry refuses identity admission", async (t) => {
    t.after(reset);
    reset();
    assert.equal(typeof identity.identityFactsDurableRefusal, "function");
    const refusal = await identity.identityFactsDurableRefusal(CMS);
    assert.match(refusal ?? "", new RegExp(CODE), "no registered facts store is not ready");
    assert.match(refusal ?? "", /no facts store is registered/);
    assert.equal(identity.identityFactsRefusal(), null, "precondition: nothing in the sync cache");
});

test("SEC11-U2 a ready store for a different CMS schema, an unknown schema, or any not-ready store refuses", async (t) => {
    t.after(reset);
    reset();
    const other = addSource(t, "cms_other", true);
    const refusal = await identity.identityFactsDurableRefusal(CMS);
    assert.match(refusal ?? "", new RegExp(CODE), "the configured catalog has no ready facts store");
    assert.ok(other.calls >= 1, "the registered store was asked fresh");
    // WO-SEC-12: admission takes the full pair; a bare CMS schema string is refused (see SEC12-U8).
    assert.equal(await identity.identityFactsDurableRefusal(pairOf("cms_other")), null, "control: the matching pair is admitted");
    assert.match(await identity.identityFactsDurableRefusal() ?? "", new RegExp(CODE), "no CMS schema: refused");
    assert.match(await identity.identityFactsDurableRefusal("  ") ?? "", new RegExp(CODE), "blank CMS schema: refused");

    // The configured pair is ready, but another registered store is not (and does not touch the cache).
    addSource(t, CMS, true);
    assert.equal(await identity.identityFactsDurableRefusal(pairOf(CMS)), null, "control: own pair ready, all ready");
    addSource(t, "cms_third", false);
    assert.match(await identity.identityFactsDurableRefusal(CMS) ?? "", new RegExp(CODE), "any not-ready store refuses");
    assert.equal(identity.identityFactsRefusal(), null, "the fake never touched the sync cache");
});

test("SEC11-U2b a registered store whose readiness check throws refuses", async (t) => {
    t.after(reset);
    reset();
    addSource(t, CMS, true);
    addSource(t, "cms_broken", true, { throws: true });
    assert.match(await identity.identityFactsDurableRefusal(CMS) ?? "", new RegExp(CODE));
});

test("SEC11-U3a PgSessionCatalog identity create throws on the durable refusal (sync cache empty)", async (t) => {
    platformEnv(t);
    t.after(reset);
    reset();
    addSource(t, CMS, false);
    const touched = [];
    // The identity checks run before any database work; a pool access would be recorded (and fail).
    const catalog = Object.create(PgSessionCatalog.prototype, {
        platformUsesManagedIdentity: { value: false },
        sql: { value: { schema: CMS } },
        pool: { get() { touched.push("pool"); throw new Error("pool must not be used"); } },
    });
    assert.equal(identity.identityFactsRefusal(), null, "precondition: the sync cache is empty");
    const err = await caught(catalog.createSession("ida-new", { identityMode: "user", owner: ALICE }));
    assertFactsRefusal(err, "catalog create");
    assert.deepEqual(touched, [], "nothing reached the database");
});

test("SEC11-U3b PilotSwarmClient.createSession (identityMode user) throws on the durable refusal; nothing is created", async (t) => {
    platformEnv(t);
    t.after(reset);
    reset();
    addSource(t, CMS, false);
    const created = [];
    const client = Object.create(PilotSwarmClient.prototype);
    client._catalog = {
        cmsSchema: CMS,
        getSessionIdentity: async () => null,
        getSession: async () => null,
        createSession: async (...args) => { created.push(args); },
    };
    client.duroxideClient = { startOrchestration: async (...args) => { created.push(args); }, enqueueEvent: async (...args) => { created.push(args); } };
    const err = await caught(client.createSession({ identityMode: "user", owner: ALICE }));
    assertFactsRefusal(err, "client create");
    assert.deepEqual(created, [], "nothing was created or started");
});

test("SEC11-U3c SessionManager does not start an identity session on the durable refusal; a managed session starts", async (t) => {
    platformEnv(t);
    t.after(reset);
    reset();
    addSource(t, CMS, false);
    const rows = {
        "ida-root": { mode: "user", root: "ida-root" },
        "m-alice": { mode: "managed", root: "m-alice" },
    };
    const catalog = {
        cmsSchema: CMS,
        getSessionIdentity: async (id) => (rows[id] ? {
            mode: rows[id].mode, provider: rows[id].mode === "user" ? ALICE.provider : null,
            subject: rows[id].mode === "user" ? ALICE.subject : null, rootSessionId: rows[id].root,
        } : null),
        getSession: async (id) => (rows[id] ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false } : null),
    };
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-sec11-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    manager.setSessionCatalog(catalog);
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    assert.equal(identity.identityFactsRefusal(), null, "precondition: the sync cache is empty");
    const err = await caught(manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 }));
    assertFactsRefusal(err, "identity start");
    assert.equal(configs.length, 0, "no Copilot session was opened for the identity session");
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(configs.length, 1, "control: a managed session still starts");
});

// ── PgFactStore with a scripted pool ──

const stores = [];
async function closeStores() {
    while (stores.length) await stores.pop().close().catch(() => {});
    reset();
}

/** A pool where every facts migration is applied; `answer(sql, params)` scripts each query. */
function scriptedPool(answer) {
    const versions = FACTS_MIGRATIONS(FACTS).map((m) => ({ version: m.version }));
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
            const text = String(sql);
            calls.push({ sql: text, params });
            return answer(text, params);
        },
        async end() {},
    };
}

async function storeWith(pool, cmsSchema = CMS) {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", FACTS, { cmsSchema, ...NO_TIMER });
    await store.pool.end().catch(() => {});
    store.pool = pool;
    stores.push(store);
    return store;
}

const isMark = (sql) => /facts_identity_readiness_mark\(/.test(sql);

test("SEC11-U5 a failed readiness registration (begin throws) never ends ready, even if the database says ready", async (t) => {
    t.after(closeStores);
    reset();
    const pool = scriptedPool((sql, params) => {
        if (/facts_identity_readiness_begin\(/.test(sql)) throw new Error("permission denied for function facts_identity_readiness_begin");
        // WO-SEC-16 (facts 0022): registration is the single reconcile-and-mark call.
        if (/facts_identity_reconcile_and_mark\(/.test(sql)) throw new Error("permission denied for function facts_identity_reconcile_and_mark");
        if (/facts_identity_reconcile\(/.test(sql)) return { rows: [{ reconciled: true }] };
        if (isMark(sql)) return { rows: [{ state: params[1] === true ? "ready" : "failed" }] };
        // Another process left this pair ready: durable state alone would say ready.
        return { rows: [{ ready: true, pair_ready: true, own_state: "ready", state: "ready",
            store_id: STORE, own_store_id: STORE, own_rule_epoch: 19 }] };
    });
    const store = await storeWith(pool);
    await assert.doesNotReject(() => store.initialize(), "initialize never throws for identity problems");
    assert.equal(pool.calls.filter((c) => isMark(c.sql) && c.params[1] === true).length, 0, "never marked ready");
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE), "refused after initialize");
    const view = await store.identityReadiness();
    assert.equal(view.ready, false, "not ready after a failed registration");
    assert.match(view.reason ?? "", /registration failed/);
    assert.match(await identity.identityFactsDurableRefusal(CMS) ?? "", new RegExp(CODE));
});

test("SEC11-U6 a missing own readiness row is never ready (pair readiness, not local state)", async (t) => {
    t.after(closeStores);
    reset();
    const pool = scriptedPool((sql, params) => {
        if (/facts_identity_readiness_begin\(/.test(sql)) return { rows: [{ state: "pending" }] };
        if (/facts_identity_reconcile\(/.test(sql)) return { rows: [{ reconciled: true }] };
        if (isMark(sql)) return { rows: [{ state: params[1] === true ? "ready" : "failed" }] };
        // The row was deleted behind the store's back: facts_identity_ready() alone says TRUE.
        return { rows: [{ ready: true, pair_ready: false, own_state: null, store_id: STORE, own_store_id: null, own_rule_epoch: null }] };
    });
    const store = await storeWith(pool);
    await store.initialize();
    assert.match(identity.identityFactsRefusal() ?? "", new RegExp(CODE), "initialize does not report ready without its own row");
    assert.equal((await store.identityReadiness()).ready, false);
    assert.match(await identity.identityFactsDurableRefusal(CMS) ?? "", new RegExp(CODE));
});

const tombstoneGated = (sql) => (/facts_tombstone_stats/.test(sql) ? { rows: [] } : { rows: [] });

test("SEC11-U4a the tombstone aggregate fails closed while not ready: store and management client reject, no zeros", async (t) => {
    t.after(closeStores);
    reset();
    const store = await storeWith(scriptedPool(tombstoneGated));
    const fromStore = await caught(store.getFactsTombstoneStats(3600));
    assert.ok(fromStore, "PgFactStore.getFactsTombstoneStats rejects when the gated aggregate returns no row");
    assert.equal(fromStore.code, CODE, `store error code (${fromStore?.message})`);
    assert.match(String(fromStore.message), new RegExp(CODE));

    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    mgmt._started = true;
    mgmt._factStore = store;
    const fromMgmt = await caught(mgmt.getFactsTombstoneStats({ ttlSeconds: 3600 }));
    assert.ok(fromMgmt, "the management client does not fabricate zeros");
    assert.equal(fromMgmt.code, CODE);
});

test("SEC11-U4b the portal runtime getFactsTombstoneStats while gated returns an error, not zeros", async (t) => {
    t.after(closeStores);
    reset();
    let PortalRuntime;
    try {
        ({ PortalRuntime } = await import("../../../app/web/runtime.js"));
    } catch (err) {
        t.skip(`portal runtime not importable here: ${String(err?.message ?? err).split("\n")[0]}`);
        return;
    }
    const store = await storeWith(scriptedPool(tombstoneGated));
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    mgmt._started = true;
    mgmt._factStore = store;
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.transport = { getFactsTombstoneStats: (opts) => mgmt.getFactsTombstoneStats(opts), recordAuthzAudit: async () => {} };
    const admin = { principal: { provider: "test", subject: "carol" }, authorization: { role: "admin" } };
    const err = await caught(runtime.call("getFactsTombstoneStats", { ttlSeconds: 3600 }, admin));
    assert.ok(err, "the runtime surfaces an error instead of zero counts");
    assert.match(`${err.code ?? ""} ${err.message ?? ""}`, new RegExp(CODE));
});

// sha256 of each applied facts migration's SQL for schema "fx_sec11", pinned at 0016.
const APPLIED = {
    "0013:identity_session_facts": "8a9ea56cde747625e60ab07902ec9c77ffba3ea0acff766a48c680e4dcbc7f67",
    "0014:identity_facts_privileged_paths": "103a7d5dc25e557618ec0bcab4f978d15c94cca62d1bd1afbf5450d62dee4ab4",
    "0015:identity_facts_orphans": "716eadf75a884158dfdf6195bbcd514e8c98904e014a3f9dc1bde866f5b083d3",
    "0016:identity_facts_readiness": "c2b435028243d41f97d3d3a6a57ffadf3f3a68328fd07bb4fc320152cbd3175b",
};

test("SEC11-U7 facts migration 0017 follows an unchanged 0016: strict readiness, pair check, gated tombstone stats", () => {
    const list = FACTS_MIGRATIONS(FACTS);
    for (const [id, sha] of Object.entries(APPLIED)) {
        const [version, name] = id.split(":");
        const m = list.find((x) => x.version === version);
        assert.ok(m, `${version} present`);
        assert.equal(m.name, name);
        assert.equal(createHash("sha256").update(m.sql).digest("hex"), sha, `${version} SQL unchanged`);
    }
    const i16 = list.findIndex((m) => m.version === "0016");
    const m = list[i16 + 1];
    assert.ok(m, "a facts migration follows 0016");
    assert.equal(m.version, "0017");
    const sql = m.sql;
    const S = `"${FACTS}"`;
    // The text from `CREATE OR REPLACE FUNCTION <schema>.<name>(` up to the next CREATE / ALTER statement.
    const fnBody = (name) => {
        const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${S}.${name}(`);
        if (start < 0) return "";
        const rest = sql.slice(start + 1);
        const end = rest.search(/\n\s*(CREATE |ALTER )/);
        return sql.slice(start, end < 0 ? sql.length : start + 1 + end);
    };

    const ready = fnBody("facts_identity_ready");
    assert.match(ready, /RETURNS BOOLEAN/, "facts_identity_ready() redefined (same signature)");
    assert.match(ready, new RegExp(`${S}\\.facts_identity_cms`), "every registered catalog needs a readiness row");
    assert.match(ready, new RegExp(`${S}\\.facts\\b`), "session facts keep pending/failed rows blocking");
    assert.match(ready, /'ready'/, "session facts need a positive row");

    const pair = fnBody("facts_identity_pair_ready");
    assert.match(pair, /p_cms_schema TEXT\) RETURNS BOOLEAN/);
    assert.match(pair, /'ready'/);
    assert.match(pair, new RegExp(`${S}\\.facts_identity_ready\\(\\)`));

    const mark = fnBody("facts_identity_readiness_mark");
    assert.ok(mark, "facts_identity_readiness_mark is tightened in 0017");

    assert.match(sql, new RegExp(`ALTER FUNCTION ${S}\\.facts_tombstone_stats\\(INT\\) RENAME TO facts_tombstone_stats_0016;`));
    const tomb = fnBody("facts_tombstone_stats");
    assert.match(tomb, new RegExp(`${S}\\.facts_identity_ready\\(\\)`), "tombstone stats gated on readiness");
    assert.match(tomb, new RegExp(`${S}\\.facts_tombstone_stats_0016\\(`), "wraps the previous body");
});
