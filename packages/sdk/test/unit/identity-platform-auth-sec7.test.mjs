/**
 * WO-SEC-7 (owner rule: no cluster managed identity in identity mode). Fail closed:
 * - Identity mode refuses to ENABLE, and identity sessions refuse to START, when the platform database uses managed
 *   identity (Entra) auth — by env (PILOTSWARM_USE_MANAGED_IDENTITY) or as the session catalog reports it
 *   (PgSessionCatalog.platformUsesManagedIdentity, from the useManagedIdentity option).
 * - Identity mode refuses to enable when the facts store cannot enforce identity ownership by joining the CMS sessions
 *   table: a facts store URL different from the session catalog URL, or the Horizon facts provider.
 * - Managed sessions are unchanged.
 *
 * Only pre-existing exports are imported, so each case fails at HEAD on behavior (the start/create is allowed).
 * No environment value is printed; every env change is restored in t.after.
 *
 * Run: node --test test/unit/identity-platform-auth-sec7.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { PilotSwarmClient } from "../../dist/client.js";
import { PgSessionCatalog } from "../../dist/cms.js";
import { IDENTITY_SESSIONS_DISABLED, identitySessionsEnabled } from "../../dist/identity-sessions.js";

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const MI = "PILOTSWARM_USE_MANAGED_IDENTITY";
// Every env name the platform check reads; cleared per test so the host environment cannot leak in.
const PLATFORM_ENV = [MI, "PILOTSWARM_RUNTIME_PROVIDER", "HORIZON_DATABASE_URL", "PILOTSWARM_FACTSTORE_URL",
    "PILOTSWARM_RUNTIME_FACTS_URL", "PILOTSWARM_SESSION_CATALOG_URL", "PILOTSWARM_RUNTIME_SESSION_CATALOG_URL",
    "PILOTSWARM_RUNTIME_URL", "DATABASE_URL"];
const ALICE = { provider: "test", subject: "alice" };

const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE },
    "m-alice": { root: "m-alice", mode: "managed", owner: ALICE },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root };
};
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ROWS[id].owner, state: "running", status: "running", isSystem: false } : null);

/** Set (or delete, with undefined) env vars for one test; restored after it. Values are never printed. */
function withEnv(t, values) {
    const before = new Map();
    for (const name of Object.keys(values)) before.set(name, process.env[name]);
    for (const [name, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    t.after(() => {
        for (const [name, value] of before) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
}

/** Identity flag on (or `flag`), every platform env cleared, then `values`. */
function platformEnv(t, values = {}, flag = "1") {
    const cleared = Object.fromEntries(PLATFORM_ENV.map((name) => [name, undefined]));
    withEnv(t, { ...cleared, [FLAG]: flag, ...values });
}

/** A SessionManager whose Copilot transport is stubbed; each handle's config (as in identity-sessions-sec6). */
function managerFixture(t, catalog) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-sec7-"));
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
    if (catalog) manager.setSessionCatalog(catalog);
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

const identityCatalog = (extra = {}) => ({ getSessionIdentity: async (id) => identityOf(id), getSession: async (id) => rowOf(id), ...extra });

/** Matches an IDENTITY_SESSIONS_DISABLED refusal whose message names the platform reason. */
const disabledBy = (reason) => (err) => {
    assert.match(String(err?.message), /identity sessions are disabled/);
    assert.equal(err?.code, IDENTITY_SESSIONS_DISABLED);
    if (reason) assert.match(String(err?.message), reason);
    return true;
};

test("SEC7-A01: identity mode does not enable when the platform database uses managed identity (env)", (t) => {
    platformEnv(t);
    assert.equal(identitySessionsEnabled(), true, "control: the flag alone enables identity mode");
    for (const value of ["1", "true", "yes", "TRUE"]) {
        process.env[MI] = value;
        assert.equal(identitySessionsEnabled(), false, "managed identity database auth refuses identity mode");
    }
    process.env[MI] = "0";
    assert.equal(identitySessionsEnabled(), true, "a false managed identity setting does not refuse");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", [MI]: "1" }), false, "an explicit env object is checked too");
});

test("SEC7-A02: an identity session does not start with managed identity database auth (env); a managed session does", async (t) => {
    platformEnv(t, { [MI]: "1" });
    const { manager, configs } = managerFixture(t, identityCatalog());
    await assert.rejects(manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 }), disabledBy(/managed identity/));
    await assert.rejects(manager.getOrCreate("ida-child", { toolNames: [] }, { turnIndex: 1 }), disabledBy(/managed identity/));
    assert.equal(configs.length, 0, "no Copilot session was opened for an identity session");
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(configs.length, 1, "control: a managed session still starts with managed identity database auth");
});

test("SEC7-A03: an identity session does not start when the catalog reports managed identity auth (option path, env unset)", async (t) => {
    platformEnv(t);
    // PgSessionCatalog.create(url, schema, { useManagedIdentity: true }) sets platformUsesManagedIdentity.
    const { manager, configs } = managerFixture(t, identityCatalog({ platformUsesManagedIdentity: true }));
    await assert.rejects(manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 }), disabledBy(/managed identity/));
    assert.equal(configs.length, 0, "no Copilot session was opened");
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    assert.equal(configs.length, 1, "control: a managed session still starts");

    // A catalog with the worker-recorded refusal (separate facts store from the resolved options) refuses too.
    const recorded = managerFixture(t, identityCatalog({ identityPlatformRefusalReason: "the facts store is a separate database from the session catalog" }));
    await assert.rejects(recorded.manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 }), disabledBy(/separate database/));
});

test("SEC7-A04: identity mode does not enable with a separate facts store or Horizon facts; does with the same database", (t) => {
    platformEnv(t);
    const cms = "postgres://cms.invalid:5432/app";
    const facts = "postgres://facts.invalid:5432/facts";
    assert.equal(identitySessionsEnabled({ [FLAG]: "1" }), true, "control: flag only");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms }), true, "control: one database");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms, PILOTSWARM_FACTSTORE_URL: cms }), true,
        "control: a facts URL equal to the CMS URL is the same database");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms, PILOTSWARM_FACTSTORE_URL: facts }), false,
        "a facts store in another database refuses identity mode");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms, PILOTSWARM_RUNTIME_FACTS_URL: facts }), false);
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: facts, PILOTSWARM_SESSION_CATALOG_URL: cms, PILOTSWARM_FACTSTORE_URL: facts }), false,
        "compared against the session catalog URL, not DATABASE_URL");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms, PILOTSWARM_RUNTIME_PROVIDER: "horizondb" }), false,
        "the Horizon facts provider refuses identity mode");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms, HORIZON_DATABASE_URL: facts }), false,
        "legacy Horizon selection refuses identity mode");
    assert.equal(identitySessionsEnabled({ [FLAG]: "1", DATABASE_URL: cms, PILOTSWARM_RUNTIME_PROVIDER: "postgres", HORIZON_DATABASE_URL: facts }), true,
        "control: an explicit postgres provider ignores HORIZON_DATABASE_URL (as resolveStorageConfig does)");
    // The default process.env path reads the same settings.
    process.env.DATABASE_URL = cms;
    process.env.PILOTSWARM_FACTSTORE_URL = facts;
    assert.equal(identitySessionsEnabled(), false);
});

test("SEC7-A05: the SDK client refuses to create an identity session with managed identity auth (env or catalog)", async (t) => {
    platformEnv(t, { [MI]: "1" });
    const created = [];
    const fakeClient = (catalogExtra = {}) => {
        const client = Object.create(PilotSwarmClient.prototype);
        client._catalog = {
            getSessionIdentity: async (id) => identityOf(id),
            getSession: async (id) => rowOf(id),
            createSession: async (...args) => { created.push(args); },
            ...catalogExtra,
        };
        client.duroxideClient = { startOrchestration: async (...args) => { created.push(args); }, enqueueEvent: async (...args) => { created.push(args); } };
        return client;
    };
    await assert.rejects(fakeClient().createSession({ identityMode: "user", owner: ALICE }), disabledBy(/managed identity/));
    delete process.env[MI];
    await assert.rejects(fakeClient({ platformUsesManagedIdentity: true }).createSession({ identityMode: "user", owner: ALICE }),
        disabledBy(/managed identity/));
    assert.deepEqual(created, [], "nothing was created or started");
});

test("SEC7-A06: the PostgreSQL catalog refuses an identity root create when its pool uses managed identity", async (t) => {
    platformEnv(t);
    const touched = [];
    // The identity check runs before any database work; a pool access would be recorded (and fail).
    const catalog = Object.create(PgSessionCatalog.prototype, {
        platformUsesManagedIdentity: { value: true },
        pool: { get() { touched.push("pool"); throw new Error("pool must not be used"); } },
    });
    await assert.rejects(catalog.createSession("ida-new", { identityMode: "user", owner: ALICE }), disabledBy(/managed identity/));
    assert.deepEqual(touched, []);
});
