/**
 * Commit 4 (plan rev 7, corrections 2 and 3): the store lifecycle.
 *
 * - IN: the store initializer proves newness with a plain CREATE SCHEMA per destination and stops if any exists (the
 *   schemas it created are removed again); it installs the current generation, writes the floor and a done transition.
 * - EM: the explicit migration of an existing store: approved roles required; live exclusion on every destination
 *   (backends outside the approved roles, denied roles that can still log in, prepared transactions, unexpired queue
 *   leases) refuses before any change; the transition record is written before any change, compared and extended on
 *   resume; another target, destination set or approved-role set refuses; a lost lock stops the writes and a resume
 *   reacquires and revalidates; runtime refuses while the transition is not done.
 * - ST (plan rev 9 section 3): the record moves forward only (open -> blocked -> drained -> migrating -> verifying ->
 *   done); any state but done keeps runtime closed, whatever the locks; the loss of the database lock or of the
 *   external lease stops the writes at every state; a stale holder (older fencing token) is refused; a resume needs a
 *   newer token, recollects the evidence and continues; the opening step is one transaction.
 * - FL: the reader floor only rises: no UPDATE down, DELETE or TRUNCATE.
 * - CLI: the same entry points as a job.
 *
 * Disposable schemas and roles of this run only. Run: npx vitest run test/local/store-lifecycle.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { FACTS_MIGRATIONS } from "../../src/facts-migrations.ts";
import { hashSchemaName, runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createFactStoreForUrl } from "../../src/facts-store.ts";
import { getDuroxideStorageProvider } from "../../src/storage-providers.ts";
import {
    DUROXIDE_QUEUE_HISTORY, initializeNewStore, liveExclusionCheck, migrateStore, storeStatus, STORE_TRANSITION_TARGET,
} from "../../src/store-lifecycle.ts";
import { destinations as cliDestinations, main as storeCli } from "../../src/store-cli.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry,
} from "../../src/identity-registry.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const CMS_SEED = 0x63_6d_73;
const FACTS_SEED = 0x66_61_63;
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);
const schemas = [];
const roles = [];
let pool = null;
const url = () => getEnv().store;
const getPool = () => (pool ??= new pg.Pool({ connectionString: url(), max: 6 }));

afterAll(async () => {
    resetIdentityRegistryForTests();
    if (!pool) return;
    for (const schema of schemas) await pool.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {});
    for (const role of roles) {
        await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [role]).catch(() => {});
        await pool.query(`DROP OWNED BY "${role}"`).catch(() => {});
        await pool.query(`DROP ROLE "${role}"`).catch(() => {});
    }
    await pool.end();
});

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

/** Names for one store of this run (cms, facts, queue); nothing is created. */
function names() {
    const t = tag();
    const s = { cms: `slc_${t}_c`, facts: `slc_${t}_f`, queue: `slc_${t}_q` };
    schemas.push(s.cms, s.facts, s.queue);
    return s;
}
const destinations = (s) => ({
    cms: { connectionString: url(), schema: s.cms },
    facts: { connectionString: url(), schema: s.facts },
    queue: { connectionString: url(), schema: s.queue },
});
const present = async (schema) => (await getPool().query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1", [schema])).rows[0].n === 1;
const history = async (schema) => (await getPool().query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`)).rows.map((r) => r.version);
const transitions = async (schema) => (await getPool().query(`SELECT target, kind, state, destinations, approved_roles, evidence, holder, fencing_token::text AS token FROM "${schema}".store_transition ORDER BY target`)).rows;
/** The backend holding the migration lock of a store (the migration's own lock connection). */
const lockHolder = async (schema) => (await getPool().query(
    "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objid = $1::oid AND objsubid = 1", [hashSchemaName(schema, CMS_SEED) >>> 0])).rows[0]?.pid ?? null;
const states = (record) => record.evidence.filter((e) => e.state && !e.resume).map((e) => e.state);
const hasTable = async (schema, table) => (await getPool().query("SELECT to_regclass($1) IS NOT NULL AS p", [`"${schema}".${table}`])).rows[0].p;

/** The runtime's three openers, as a worker opens them. */
async function runtimeOpens(s) {
    const catalog = await PgSessionCatalog.create(url(), s.cms);
    try { await catalog.initialize(); } finally { await catalog.close?.(); }
    const facts = await createFactStoreForUrl(url(), s.facts, { provider: "pg" });
    try { await facts.initialize(); } finally { await facts.close?.(); }
}
const queueOpen = (s) => getDuroxideStorageProvider("postgres").createDuroxideProvider({ url: url(), schema: s.queue, provider: "postgres" });

/** A main 0125 store: CMS through 0125 with rows, facts and queue as main installs them (main's facts and queue are this build's). */
async function mainStore() {
    const s = names();
    await getPool().query(`CREATE SCHEMA "${s.cms}"`);
    await runMigrations(getPool(), s.cms, CMS_MIGRATIONS(s.cms).filter((m) => m.version <= "0125"), CMS_SEED);
    for (const id of ["m-root", "m-other"]) {
        await getPool().query(`SELECT "${s.cms}".cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, 'private')`, [id]);
    }
    await getPool().query(`SELECT "${s.cms}".cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL, NULL, NULL)`, ["m-child", "m-root"]);
    await getPool().query(`CREATE SCHEMA "${s.facts}"`);
    await runMigrations(getPool(), s.facts, FACTS_MIGRATIONS(s.facts), FACTS_SEED);
    // The queue as duroxide installs it: the initializer's installer on a throwaway store, then the queue only.
    const tmp = names();
    await initializeNewStore(destinations({ ...tmp, queue: s.queue }));
    return s;
}

/** A role of this run that can log in (password "pw"), for live-exclusion cases. */
async function loginRole() {
    const role = `slc_role_${tag()}`;
    roles.push(role);
    await getPool().query(`CREATE ROLE "${role}" LOGIN PASSWORD 'pw'`);
    return role;
}
function roleUrl(role) {
    const u = new URL(url());
    u.username = role;
    u.password = "pw";
    return u.toString();
}

function sealImplicit() {
    resetIdentityRegistryForTests();
    return sealIdentityRegistry();
}
function sealOwnerBoundDefault() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), default: true, policy: { ownerBound: true, sharing: "private" } });
    registerIdentity({ id: "cluster", label: "Cluster", provider: ambientProvider() });
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}

describe("store initializer: a new store only", () => {
    it("IN1: creates the three schemas with plain CREATE SCHEMA, installs the current generation and the floor, records a done transition; runtime then serves", { timeout: TIMEOUT }, async () => {
        const s = names();
        const result = await initializeNewStore(destinations(s));
        expect(result).toMatchObject({ target: STORE_TRANSITION_TARGET, state: "done" });
        expect(await history(s.cms)).toEqual(CMS_MIGRATIONS(s.cms).map((m) => m.version));
        // A build that knows no sandbox bindings or no stored identities refuses the store.
        expect((await getPool().query(`SELECT version, min_compatible_version AS min FROM "${s.cms}".schema_migrations WHERE min_compatible_version IS NOT NULL ORDER BY 1`)).rows)
            .toEqual([{ version: "0115", min: "0115" }, { version: "0127", min: "0127" }]);
        expect(await history(s.facts)).toEqual(FACTS_MIGRATIONS(s.facts).map((m) => m.version));
        expect((await getPool().query(`SELECT version::int AS v, name FROM "${s.queue}"._duroxide_migrations ORDER BY 1`)).rows.map((r) => [r.v, r.name]))
            .toEqual(DUROXIDE_QUEUE_HISTORY.map(([v, n]) => [v, n]));
        expect((await getPool().query(`SELECT min_reader_generation FROM "${s.cms}".store_reader_floor`)).rows).toEqual([{ min_reader_generation: 2 }]);
        const [record] = await transitions(s.cms);
        expect(record).toMatchObject({ target: "store-generation-2", kind: "initialize", state: "done", approved_roles: [] });
        expect(record.destinations.map((d) => [d.kind, d.schema])).toEqual([["cms", s.cms], ["facts", s.facts], ["queue", s.queue]]);
        await runtimeOpens(s);
        expect(await queueOpen(s)).toBeTruthy();
    });

    it("IN2: any existing schema stops it before anything is installed; the schemas it created are removed again", { timeout: TIMEOUT }, async () => {
        for (const which of ["cms", "facts", "queue"]) {
            const s = names();
            await getPool().query(`CREATE SCHEMA "${s[which]}"`);
            const error = await caught(() => initializeNewStore(destinations(s)));
            expect(error?.code, which).toBe("STORE_NOT_NEW");
            expect(String(error?.message), which).toMatch(new RegExp(`^STORE_NOT_NEW: the \\S+( \\S+)? schema ${s[which]} already exists, so this is not a new store; nothing was created\\.`));
            for (const other of ["cms", "facts", "queue"].filter((k) => k !== which)) expect(await present(s[other]), `${which}: ${other}`).toBe(false);
            expect(await hasTable(s[which], "schema_migrations"), which).toBe(false);
        }
        // An initialized store is not new either.
        const s = names();
        await initializeNewStore(destinations(s));
        expect((await caught(() => initializeNewStore(destinations(s))))?.code).toBe("STORE_NOT_NEW");
        expect((await transitions(s.cms)).length).toBe(1);
    });

    it("IN3: two destinations that are one schema are refused", { timeout: TIMEOUT }, async () => {
        const s = names();
        expect((await caught(() => initializeNewStore(destinations({ ...s, facts: s.cms }))))?.code).toBe("STORE_MIGRATION_INVALID");
        expect(await present(s.cms)).toBe(false);
    });
});

describe("explicit migration of an existing store", () => {
    it("EM1: approved roles are required; a new or absent store is not migrated", { timeout: TIMEOUT }, async () => {
        const s = await mainStore();
        for (const approvedRoles of [undefined, [], [""]]) {
            expect((await caught(() => migrateStore({ ...destinations(s), approvedRoles })))?.code).toBe("STORE_MIGRATION_INVALID");
        }
        expect((await history(s.cms)).at(-1)).toBe("0125");
        const absent = names();
        expect((await caught(() => migrateStore({ ...destinations(absent), approvedRoles: ["postgres"] })))?.code).toBe("STORE_NOT_INITIALIZED");
        expect(await present(absent.cms)).toBe(false);
    });

    it("EM2: a backend of a role outside the approved roles, a denied role that can log in, or an unexpired queue lease refuses before any change", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = await mainStore();
        const outside = await loginRole();
        const intruder = new pg.Client({ connectionString: roleUrl(outside) });
        await intruder.connect();
        try {
            const error = await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [liveExclusionCheck({ sampleGapMs: 50 })] }));
            expect(error?.code).toBe("STORE_EXCLUSION_FAILED");
            expect(String(error?.message)).toMatch(new RegExp(`^STORE_EXCLUSION_FAILED: the explicit migration of ${s.cms} is refused at drained \\(the store stays closed at state blocked or later\\): .*backends of role\\(s\\) ${outside} outside the approved roles`));
            // Every destination on that database reports it (cms, facts and queue).
            expect(String(error?.message).match(new RegExp(outside, "g")).length).toBe(3);
        } finally {
            await intruder.end();
        }
        expect((await history(s.cms)).at(-1)).toBe("0125");
        // The opening record closed the store; the denial passed (blocked); the drain did not.
        expect((await transitions(s.cms))[0]).toMatchObject({ state: "blocked", token: "1" });
        expect((await caught(() => runtimeOpens(s)))?.code).toBe("STORE_TRANSITION_INCOMPLETE");

        const denied = await loginRole();
        const error = await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], deniedRoles: [denied] }));
        expect(String(error?.message)).toMatch(new RegExp(`refused at blocked .*denied role ${denied} can still log in`));
        // NOLOGIN alone is not denial: the role still has CONNECT (through PUBLIC on this shared test database).
        await getPool().query(`ALTER ROLE "${denied}" NOLOGIN`);
        const stillConnect = await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], deniedRoles: [denied], checks: [liveExclusionCheck({ deniedRoles: [denied], sampleGapMs: 10 })] }));
        expect(String(stillConnect?.message)).toMatch(new RegExp(`denied role ${denied} can still connect`));

        const lease = Date.now() + 600_000;
        await getPool().query(`INSERT INTO "${s.queue}".instance_locks (instance_id, lock_token, locked_until, locked_at) VALUES ('old-worker', 't', $1, $2)`, [lease, Date.now()]);
        const leased = await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [liveExclusionCheck({ sampleGapMs: 10 })] }));
        expect(String(leased?.message)).toMatch(/1 unexpired lease\(s\) in instance_locks/);
        expect((await history(s.cms)).at(-1)).toBe("0125");
        await getPool().query(`UPDATE "${s.queue}".instance_locks SET locked_until = $1`, [Date.now() - 1000]);
        // Never moved back, never forward past a refusal; every refused run recorded its evidence; each run took a newer token.
        const [record] = await transitions(s.cms);
        expect(record).toMatchObject({ state: "blocked", token: "4" });
        expect(record.evidence.filter((e) => e.ok === false).map((e) => e.phase)).toEqual(["drained", "blocked", "blocked", "drained"]);
    });

    it("EM3: with only approved roles connected it records the transition first, migrates once, sets it done; runtime then serves; a rerun changes nothing", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = await mainStore();
        const run = { ...destinations(s), approvedRoles: ["postgres"], checks: [liveExclusionCheck({ sampleGapMs: 10 })] };
        expect((await caught(() => runtimeOpens(s)))?.code).toBe("STORE_MIGRATION_PENDING");
        const dry = await migrateStore({ ...run, dryRun: true });
        expect(dry).toMatchObject({ state: "dry-run", pending: { cms: ["0126", "0127", "0128", "0129", "0130", "0131"], facts: [], queue: [] } });
        expect(await hasTable(s.cms, "store_transition")).toBe(false);
        const result = await migrateStore(run);
        expect(result).toMatchObject({ state: "done", applied: { cms: ["0126", "0127", "0128", "0129", "0130", "0131"], facts: [], queue: [] } });
        const [record] = await transitions(s.cms);
        expect(record).toMatchObject({ target: "store-generation-2", kind: "migrate", state: "done", approved_roles: ["postgres"] });
        expect(record.token).toBe("1");
        expect(states(record)).toEqual(["open", "blocked", "drained", "migrating", "verifying", "done"]);
        expect(record.evidence[0]).toMatchObject({ state: "open", resume: false, token: "1", pending: { cms: ["0126", "0127", "0128", "0129", "0130", "0131"] } });
        for (const phase of ["blocked", "drained"]) {
            expect(record.evidence.find((e) => e.state === phase).checks.map((c) => [c.destination.kind, c.phase, c.ok])).toEqual([["cms", phase, true], ["facts", phase, true], ["queue", phase, true]]);
        }
        expect((await getPool().query(`SELECT DISTINCT identity, identity_binding FROM "${s.cms}".sessions`)).rows).toEqual([{ identity: "default", identity_binding: "ambient" }]);
        await runtimeOpens(s);
        expect(await migrateStore(run)).toMatchObject({ state: "up-to-date" });
        expect((await transitions(s.cms))[0].evidence).toEqual(record.evidence);
    });

    it("EM4: a stopped migration keeps the store closed; a resume with other approved roles is refused; the same resume recollects the evidence and completes", { timeout: TIMEOUT }, async () => {
        const s = await mainStore();
        sealOwnerBoundDefault();
        const run = { ...destinations(s), approvedRoles: ["postgres"], checks: [liveExclusionCheck({ sampleGapMs: 10 })] };
        const stopped = await caught(() => migrateStore(run));
        expect(String(stopped?.message)).toMatch(/^IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE: /);
        expect((await history(s.cms)).at(-1)).toBe("0126");
        const [started] = await transitions(s.cms);
        expect(started).toMatchObject({ state: "migrating", kind: "migrate", token: "1" });
        // Runtime refuses while the transition is not done (no lock is held now).
        const refused = await caught(() => runtimeOpens(s));
        expect(String(refused?.message)).toMatch(new RegExp(`^STORE_TRANSITION_INCOMPLETE: the store ${s.cms} has an incomplete migrate transition to store-generation-2 \\(state migrating\\); it is not served until the explicit migration completes it\\.$`));
        sealImplicit();
        const other = await loginRole();
        expect((await caught(() => migrateStore({ ...run, approvedRoles: ["postgres", other] })))?.code).toBe("STORE_TRANSITION_MISMATCH");
        const done = await migrateStore(run);
        expect(done).toMatchObject({ state: "done" });
        const [record] = await transitions(s.cms);
        expect(record).toMatchObject({ state: "done", token: "2" });
        // The resume (token 2: the mismatched attempt wrote nothing) recollected blocked and drained before continuing.
        const resumed = record.evidence.findIndex((e) => e.resume === true);
        expect(record.evidence[resumed]).toMatchObject({ state: "migrating", token: "2" });
        expect(record.evidence.slice(resumed + 1).map((e) => e.phase ?? e.state)).toEqual(["blocked", "drained", "verifying", "done"]);
        await runtimeOpens(s);
    });

    it("EM5: a lost lock stops the writes after the record; the store stays closed; a resume reacquires, revalidates and completes", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = await mainStore();
        let lockPid = null;
        const spy = async (context) => {
            lockPid ??= context.ownPids[0];
            return { ok: true, evidence: { check: "spy" } };
        };
        const run = { ...destinations(s), approvedRoles: ["postgres"], checks: [spy] };
        const error = await caught(() => migrateStore({ ...run, afterRecord: async () => {
            await getPool().query("SELECT pg_terminate_backend($1)", [await lockHolder(s.cms)]);
        } }));
        expect(error).not.toBeNull();
        expect((await history(s.cms)).at(-1)).toBe("0125");
        expect(error?.code).toBe("STORE_TRANSITION_LOCK_LOST");
        expect((await transitions(s.cms))[0]).toMatchObject({ state: "open", token: "1" });
        expect((await caught(() => runtimeOpens(s)))?.code).toBe("STORE_TRANSITION_INCOMPLETE");
        const done = await migrateStore(run);
        expect(done.state).toBe("done");
        expect((await transitions(s.cms))[0]).toMatchObject({ state: "done", token: "2" });
    });

    it("EM6: an incomplete transition to another target refuses the migration and the runtime", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = names();
        await initializeNewStore(destinations(s));
        await getPool().query(`INSERT INTO "${s.cms}".store_transition (target, kind, destinations, approved_roles, state, fencing_token, holder)
            VALUES ('store-generation-3', 'migrate', '[]', '[]', 'drained', 4, 'newer-build')`);
        expect((await caught(() => runtimeOpens(s)))?.code).toBe("STORE_TRANSITION_INCOMPLETE");
        expect((await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [] })))?.code).toBe("STORE_TRANSITION_MISMATCH");
        // The record cannot be removed or rewritten.
        expect(String((await caught(() => getPool().query(`DELETE FROM "${s.cms}".store_transition`)))?.message)).toMatch(/^STORE_TRANSITION_IMMUTABLE/);
        expect(String((await caught(() => getPool().query(`UPDATE "${s.cms}".store_transition SET approved_roles = '["x"]' WHERE target = 'store-generation-3'`)))?.message)).toMatch(/^STORE_TRANSITION_IMMUTABLE/);
        expect(String((await caught(() => getPool().query(`UPDATE "${s.cms}".store_transition SET state = 'verifying' WHERE target = 'store-generation-2'`)))?.message)).toMatch(/^STORE_TRANSITION_IMMUTABLE: the completed transition/);
        expect(String((await caught(() => getPool().query(`TRUNCATE "${s.cms}".store_transition`)))?.message)).toMatch(/^STORE_TRANSITION_IMMUTABLE/);
        // The state only moves forward; the fencing token never decreases.
        for (const back of ["open", "blocked"]) {
            expect(String((await caught(() => getPool().query(`UPDATE "${s.cms}".store_transition SET state = '${back}' WHERE target = 'store-generation-3'`)))?.message), back)
                .toMatch(/^STORE_TRANSITION_IMMUTABLE: the transition to store-generation-3 cannot move back from drained to /);
        }
        expect(String((await caught(() => getPool().query(`UPDATE "${s.cms}".store_transition SET fencing_token = 3 WHERE target = 'store-generation-3'`)))?.message))
            .toMatch(/^STORE_TRANSITION_IMMUTABLE: the fencing token of the transition to store-generation-3 cannot decrease/);
        expect(String((await caught(() => getPool().query(`UPDATE "${s.cms}".store_transition SET state = 'nowhere' WHERE target = 'store-generation-3'`)))?.code)).toBe("23514");
        // Evidence is append-only: an entry is added at the end; no recorded entry is rewritten, reordered or removed.
        const evidence = (rows) => `UPDATE "${s.cms}".store_transition SET evidence = '${JSON.stringify(rows)}' WHERE target = 'store-generation-3'`;
        await getPool().query(evidence([{ at: 1 }, { at: 2 }]));
        await getPool().query(evidence([{ at: 1 }, { at: 2 }, { at: 3 }]));
        for (const rewrite of [[{ at: 1 }, { at: 9 }, { at: 3 }], [{ at: 1 }, { at: 3 }, { at: 2 }], [{ at: 1 }, { at: 2 }], [{ at: 1 }, { at: 9 }, { at: 3 }, { at: 4 }]]) {
            expect(String((await caught(() => getPool().query(evidence(rewrite))))?.message), JSON.stringify(rewrite)).toMatch(/^STORE_TRANSITION_IMMUTABLE: transition evidence is append-only/);
        }
        expect((await transitions(s.cms)).find((row) => row.target === "store-generation-3").evidence).toEqual([{ at: 1 }, { at: 2 }, { at: 3 }]);
    });
});

describe("the transition is closed until done, and a lost lock or stale holder writes nothing (plan rev 9 section 3)", () => {
    const BEFORE_DONE = ["open", "blocked", "drained", "migrating", "verifying"];
    /** A lease whose loss the test controls, and the migration's own lock connection pid (from the checks' context). */
    function harness() {
        const h = { lost: false, lockPid: null, lease: (token) => ({ token, assertHeld: async () => { if (h.lost) throw new Error("lease renewal failed"); } }) };
        h.spy = async (context) => { h.lockPid ??= context.ownPids[0]; return { ok: true, evidence: { check: "spy" } }; };
        return h;
    }

    it("ST1: every state before done keeps the runtime closed while the migration holds both locks; the record ends done", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = await mainStore();
        const h = harness();
        const seen = [];
        await migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [h.spy], lease: h.lease(1), onState: async (state) => {
            if (state === "done") return;
            seen.push([state, (await caught(() => runtimeOpens(s)))?.message]);
        } });
        expect(seen.map(([state]) => state)).toEqual(BEFORE_DONE);
        for (const [state, message] of seen) {
            expect(message, state).toBe(`STORE_TRANSITION_INCOMPLETE: the store ${s.cms} has an incomplete migrate transition to store-generation-2 (state ${state}); it is not served until the explicit migration completes it.`);
        }
        expect(states((await transitions(s.cms))[0])).toEqual([...BEFORE_DONE, "done"]);
        await runtimeOpens(s);
    });

    for (const loss of ["database lock", "lease"]) {
        it(`ST2 ${loss}: lost at each state (verifying too) stops the writes there; the store stays closed; the same token cannot resume; a newer one recollects and completes`, { timeout: 4 * TIMEOUT }, async () => {
            sealImplicit();
            for (const at of BEFORE_DONE) {
                const s = await mainStore();
                const h = harness();
                const run = { ...destinations(s), approvedRoles: ["postgres"], checks: [h.spy] };
                const error = await caught(() => migrateStore({ ...run, lease: h.lease(5), onState: async (state) => {
                    if (state !== at) return;
                    if (loss === "lease") h.lost = true;
                    else await getPool().query("SELECT pg_terminate_backend($1)", [await lockHolder(s.cms)]);
                } }));
                expect(error?.code, at).toBe("STORE_TRANSITION_LOCK_LOST");
                const [record] = await transitions(s.cms);
                expect(record, at).toMatchObject({ state: at, token: "5" });
                expect((await history(s.cms)).at(-1), at).toBe(at === "verifying" ? "0131" : "0125");
                expect((await caught(() => runtimeOpens(s)))?.code, at).toBe("STORE_TRANSITION_INCOMPLETE");
                h.lost = false;
                const fenced = await caught(() => migrateStore({ ...run, lease: h.lease(5) }));
                expect(fenced?.code, at).toBe("STORE_TRANSITION_FENCED");
                expect((await transitions(s.cms))[0], at).toMatchObject({ state: at, token: "5", evidence: record.evidence });
                expect(await migrateStore({ ...run, lease: h.lease(6) }), at).toMatchObject({ state: "done" });
                const [done] = await transitions(s.cms);
                expect(done, at).toMatchObject({ state: "done", token: "6" });
                expect(done.evidence.find((e) => e.resume === true), at).toMatchObject({ state: at, token: "6" });
                await runtimeOpens(s);
            }
        });
    }

    it("ST3: a stale holder (another job took a newer token) writes nothing more: no migration, no state change", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = await mainStore();
        const h = harness();
        const run = { ...destinations(s), approvedRoles: ["postgres"], checks: [h.spy] };
        const error = await caught(() => migrateStore({ ...run, lease: h.lease(5), onState: async (state) => {
            // A second rollout job reacquired the lease (token 7) and recorded it; this one still holds the database lock.
            if (state === "migrating") await getPool().query(`UPDATE "${s.cms}".store_transition SET fencing_token = 7`);
        } }));
        expect(error?.code).toBe("STORE_TRANSITION_FENCED");
        expect(String(error?.message)).toBe(`STORE_TRANSITION_FENCED: the migration of ${s.cms} with fencing token 5 is no longer the holder (the record has 7); nothing more was written.`);
        expect((await history(s.cms)).at(-1)).toBe("0125");
        expect((await transitions(s.cms))[0]).toMatchObject({ state: "migrating", token: "7" });
        expect((await caught(() => migrateStore({ ...run, lease: h.lease(6) })))?.code).toBe("STORE_TRANSITION_FENCED");
        expect(await migrateStore({ ...run, lease: h.lease(8) })).toMatchObject({ state: "done" });
        expect((await transitions(s.cms))[0]).toMatchObject({ state: "done", token: "8" });
    });

    it("ST4: the opening step is one transaction: a failed opening check or a lock lost inside it leaves the record verifying and the store closed", { timeout: 2 * TIMEOUT }, async () => {
        sealImplicit();
        for (const failure of ["check", "lock"]) {
            const s = await mainStore();
            const h = harness();
            const opening = async (context) => {
                if (context.phase !== "opening") return h.spy(context);
                if (failure === "lock") {
                    await getPool().query("SELECT pg_terminate_backend($1)", [await lockHolder(s.cms)]);
                    return { ok: true, evidence: { check: "effective-permissions" } };
                }
                return { ok: false, reason: "the runtime role can still create in the schema", evidence: { check: "effective-permissions" } };
            };
            const error = await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [opening], lease: h.lease(1) }));
            expect(error?.code, failure).toBe(failure === "check" ? "STORE_EXCLUSION_FAILED" : "STORE_TRANSITION_LOCK_LOST");
            if (failure === "check") expect(String(error?.message)).toMatch(new RegExp(`^STORE_EXCLUSION_FAILED: the store ${s.cms} is not opened \\(it stays verifying and closed\\): cms .*the runtime role can still create in the schema`));
            const [record] = await transitions(s.cms);
            expect(record, failure).toMatchObject({ state: "verifying", token: "1" });
            expect(record.evidence.some((e) => e.state === "done"), failure).toBe(false);
            expect((await caught(() => runtimeOpens(s)))?.code, failure).toBe("STORE_TRANSITION_INCOMPLETE");
            expect(await migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [h.spy], lease: h.lease(2) }), failure).toMatchObject({ state: "done" });
            await runtimeOpens(s);
        }
    });

    it("ST5: a lease token must be a whole number of at least 1; the initializer's record ends done with token 1 and skips blocked and drained", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = await mainStore();
        for (const token of [0, -1, "x", "1.5", ""]) {
            expect((await caught(() => migrateStore({ ...destinations(s), approvedRoles: ["postgres"], checks: [], lease: { token } })))?.code, String(token)).toBe("STORE_MIGRATION_INVALID");
        }
        expect(await hasTable(s.cms, "store_transition")).toBe(false);
        const n = names();
        await initializeNewStore(destinations(n));
        const [record] = await transitions(n.cms);
        expect(record).toMatchObject({ kind: "initialize", state: "done", token: "1" });
        expect(states(record)).toEqual(["open", "migrating", "verifying", "done"]);
    });
});

describe("the reader floor only rises", () => {
    it("FL1: no update down, delete or truncate", { timeout: TIMEOUT }, async () => {
        const s = names();
        await initializeNewStore(destinations(s));
        const S = `"${s.cms}".store_reader_floor`;
        for (const sql of [`UPDATE ${S} SET min_reader_generation = 1`, `DELETE FROM ${S}`, `TRUNCATE ${S}`]) {
            expect(String((await caught(() => getPool().query(sql)))?.message), sql).toMatch(/^STORE_READER_FLOOR_IMMUTABLE/);
        }
        expect((await getPool().query(`SELECT min_reader_generation FROM ${S}`)).rows).toEqual([{ min_reader_generation: 2 }]);
    });
});

describe("pilotswarm-store CLI", () => {
    it("CLI0: opens the stores a worker opens when the session and facts stores have their own database", () => {
        const env = { DATABASE_URL: "postgresql://h/queue", PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgresql://h/cms", PILOTSWARM_DB_AAD_USER: "app",
            PILOTSWARM_USE_MANAGED_IDENTITY: "1" };
        const d = cliDestinations(env);
        expect([d.cms.connectionString, d.facts.connectionString, d.queue.connectionString]).toEqual(["postgresql://h/cms", "postgresql://h/cms", "postgresql://h/queue"]);
        expect([d.cms.aadUser, d.facts.aadUser, d.queue.aadUser]).toEqual(["app", "app", "app"]);
        expect(cliDestinations({ ...env, PILOTSWARM_CMS_FACTS_DATABASE_URL: "__PS_UNSET__" }).cms.connectionString).toBe("postgresql://h/queue");
    });


    it("CLI1: status, init and migrate as a job; refusals exit 2 with the fixed message", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const s = names();
        const env = { DATABASE_URL: url(), PILOTSWARM_CMS_SCHEMA: s.cms, PILOTSWARM_FACTS_SCHEMA: s.facts, PILOTSWARM_DUROXIDE_SCHEMA: s.queue };
        expect(await storeCli(["init"], env)).toBe(0);
        expect(await storeCli(["init"], env)).toBe(2);
        expect(await storeCli(["migrate"], env)).toBe(2);
        expect(await storeCli(["migrate", "--approved-roles", "postgres", "--dry-run"], env)).toBe(0);
        expect(await storeCli(["migrate", "--approved-roles", "postgres", "--fencing-token", "0"], env)).toBe(2);
        const status = await storeStatus(destinations(s));
        expect(status).toMatchObject({ cms: { state: "complete" }, facts: { state: "complete" }, queue: { state: "complete" } });
        expect(await storeCli(["status"], env)).toBe(0);
    });
});
