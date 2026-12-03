/**
 * WO-SEC-15 — the facts store identity is pinned outside the database, rotation is race-free and
 * DB-role-authorized, and a fresh store bootstraps without pg_control_system (failing-first).
 *
 * - L1: the deployment pin (PILOTSWARM_IDENTITY_FACTS_STORE_PIN: store id, server identity and
 *   server address, kept outside the database). With the flag on, every facts read and identity
 *   admission is refused unless the live values match the pin: a missing pin refuses
 *   (IDENTITY_FACTS_STORE_PIN_MISSING), a different address / store id refuses
 *   (IDENTITY_FACTS_STORE_PIN_MISMATCH). A copy whose internal identity was made consistent
 *   (what a physical / PITR restore looks like: store id, stamps, binding all agree with the live
 *   server) still refuses under the source's pin. After rotation + reconcile the old pin refuses
 *   until the pin is updated.
 * - L2: reconcile and mark are bound to one store generation: a rotation between them makes the
 *   mark fail (SQL and through PgFactStore.initialize).
 * - L3: rotation authority comes from the database role: a runtime role granted every table and
 *   function privilege still cannot rotate, nor write the store, readiness or binding tables; the
 *   SDK maps the refusal to IDENTITY_ADMIN_REQUIRED/403 even for an isAdmin viewer. A member of
 *   pilotswarm_identity_admin can rotate.
 * - L4: a fresh store bootstraps (flag off and on) when the migration role cannot read
 *   pg_control_system(); the store stays unbound and closed until the rotation runs.
 *
 * L1 needs a second PostgreSQL server: PS_TEST_COPY_DATABASE_URL (asserted, not skipped); pg_dump
 * and psql on PATH. L3/L4 create LOGIN roles and connect as them over DATABASE_URL's host (trust
 * or password-less auth for them is assumed). L4 revokes EXECUTE on pg_control_system() from PUBLIC
 * for the duration of the case (restored in finally): run this file alone.
 *
 * Run: node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/identity-facts-sec15.test.js
 */

import { describe, it, beforeAll, afterAll, afterEach, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { PgSessionCatalog } from "../../dist/cms.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { runFactsMigrations } from "../../dist/facts-migrator.js";
import * as identity from "../../dist/identity-sessions.js";
import { PIN_ENV, pinIdentityStore, setIdentityPinEntries, clearIdentityPin, liveIdentityPinEntry } from "../helpers/identity-pin.js";
import { runtimeStoreUrl, closeRuntimePools, prepareRestoreRoles } from "../helpers/identity-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? process.env.PS_TEST_DATABASE_URL;
const COPY_URL = process.env.PS_TEST_COPY_DATABASE_URL;
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
const PIN_MISSING = "IDENTITY_FACTS_STORE_PIN_MISSING";
const PIN_MISMATCH = "IDENTITY_FACTS_STORE_PIN_MISMATCH";
const ADMIN = "IDENTITY_ADMIN_REQUIRED";
const ADMIN_ROLE = "pilotswarm_identity_admin";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });
const OWNER = Object.freeze({ isAdmin: true });

const rotationModule = await import("../../dist/identity-store-rotation.js").catch(() => ({}));
const rotate = rotationModule.rotateIdentityFactsStore ?? (async () => ({ storeId: null, rebound: [], pending: 0 }));

const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice");
let seq = 0;
const sid = (tag) => `sec15-${tag}-${STAMP}-${++seq}`;
const keysOf = (result) => (result?.facts ?? []).map((f) => f.key).sort();
const outcome = (promise) => Promise.resolve().then(() => promise).then(() => null, (e) => e ?? new Error("rejected"));
const resetRefusal = () => {
    if (typeof identity.__resetIdentityFactsRefusalForTests === "function") identity.__resetIdentityFactsRefusalForTests();
};
const bind = async (catalog, factsSchema) => {
    if (typeof catalog?.bindIdentityFactsSchema === "function") catalog.bindIdentityFactsSchema(factsSchema);
    if (typeof catalog?.establishIdentityStoreBinding === "function") await catalog.establishIdentityStoreBinding();
};
const urlAs = (role, url = DATABASE_URL) => {
    const u = new URL(url);
    u.username = role;
    u.password = "";
    return u.toString();
};

describe.skipIf(!DATABASE_URL)("WO-SEC-15 pinned store identity, race-free and role-authorized rotation, safe bootstrap", () => {
    let pg, pool, savedGate, savedPin;
    const schemas = [];
    const copySchemas = [];
    const stores = [];
    const catalogs = [];
    const roles = [];

    const openCatalog = async (schema, url = DATABASE_URL) => {
        const c = await PgSessionCatalog.create(url, schema);
        catalogs.push(c);
        await c.initialize();
        return c;
    };
    const openStore = async (factsSchema, cmsSchema, url = DATABASE_URL) => {
        const s = await PgFactStore.create(await runtimeStoreUrl(url, factsSchema, [cmsSchema]), factsSchema, { cmsSchema, ...NO_TIMER });
        stores.push(s);
        return s;
    };
    const one = async (db, sql, params = []) => {
        try {
            return (await db.query(sql, params)).rows[0] ?? null;
        } catch {
            return null;
        }
    };
    const readiness = (db, f, cms) => one(db, `SELECT * FROM "${f}".facts_identity_readiness WHERE cms_schema = $1`, [cms]);
    const pairReady = async (db, f, cms) => (await one(db, `SELECT "${f}".facts_identity_pair_ready($1) AS v`, [cms]))?.v;
    const liveStoreId = async (db, f) => (await one(db, `SELECT "${f}".facts_identity_store_id()::text AS v`))?.v ?? null;
    const rawStoreId = async (db, f) => (await one(db, `SELECT store_id::text AS v FROM "${f}".facts_identity_store`))?.v ?? null;
    const serverIdentity = async (db, f) => (await one(db, `SELECT "${f}".facts_identity_server_identity() AS v`))?.v ?? null;
    const binding = (db, c) => one(db, `SELECT facts_schema, store_id::text AS store_id, server_identity FROM "${c}".identity_facts_binding`);
    const admission = async (catalog) => identity.identityFactsDurableRefusal(await identity.identityCatalogPair(catalog));
    const createIdentity = (catalog, tag) =>
        catalog.createSession(sid(tag), { model: "m", owner: ALICE, identityMode: "user" }).then(() => null, (e) => e);

    /** A ready, pinned pair with a managed session holding two session facts and one shared fact. */
    const openPair = async (tag) => {
        const f = `tsec15_${tag}_f_${STAMP}`;
        const c = `tsec15_${tag}_c_${STAMP}`;
        schemas.push(f, c);
        const catalog = await openCatalog(c);
        const store = await openStore(f, c);
        // WO-SEC-16: the pin is checked inside the reconcile, so the deployment pins before the first reconcile.
        const pin = await pinIdentityStore(pool, f);
        await store.initialize();
        await bind(catalog, f);
        expect((await readiness(pool, f, c))?.state, "precondition: the pair is ready").toBe("ready");
        expect(await admission(catalog), "precondition: the pinned pair is admitted").toBeNull();
        const managed = sid(`${tag}-managed`);
        await catalog.createSession(managed, { model: "m", owner: ALICE });
        const ns = `sec15-${tag}-${STAMP}/k`;
        const K = { s1: `${ns}/s1`, s2: `${ns}/s2`, global: `${ns}/global` };
        await store.storeFact({ key: K.s1, value: { n: 1 }, sessionId: managed });
        await store.storeFact({ key: K.s2, value: { n: 2 }, sessionId: managed });
        await store.storeFact({ key: K.global, value: { n: 0 }, shared: true });
        const reads = (s) => ({
            ownSession: () => s.readFacts({ keyPattern: `${ns}/%`, scope: "session", limit: 100 }, { readerSessionId: managed }),
            accessible: () => s.readFacts({ keyPattern: `${ns}/%`, limit: 100 }, { readerSessionId: managed }),
            unrestricted: () => s.readFacts({ keyPattern: `${ns}/%`, limit: 100 }, { unrestricted: true }),
            uncrawled: () => s.readUncrawledFacts({ keyPrefix: `${ns}/`, limit: 100 }),
            sessionStats: () => s.getSessionFactsStats(managed),
            sharedStats: () => s.getSharedFactsStats(),
        });
        expect(keysOf(await reads(store).ownSession()), "precondition: session rows readable").toEqual([K.s1, K.s2].sort());
        return { f, c, catalog, store, managed, K, ns, reads, pin };
    };

    /** Every read path of `r` is refused with `code`, and admission names it. */
    const expectPinRefused = async (r, catalog, code, label) => {
        for (const [name, read] of Object.entries(r)) {
            const e = await outcome(read());
            expect(String(e?.message ?? "(read succeeded)"), `${label}: ${name} read refused`).toContain(code);
        }
        expect(await admission(catalog) ?? "(admitted)", `${label}: admission`).toContain(code);
        expect(String((await createIdentity(catalog, "pin"))?.message ?? "(created)"), `${label}: identity create`).toContain(code);
    };
    const expectOpen = async (p, store, label) => {
        expect(keysOf(await p.reads(store).ownSession()), `${label}: own session read`).toEqual([p.K.s1, p.K.s2].sort());
        expect(await admission(p.catalog), `${label}: admission`).toBeNull();
    };

    beforeAll(async () => {
        savedGate = process.env[GATE];
        savedPin = process.env[PIN_ENV];
        process.env[GATE] = "1";
        delete process.env[PIN_ENV];
        resetRefusal();
        ({ default: pg } = await import("pg"));
        pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    }, 60_000);

    afterEach(async () => {
        while (stores.length) await stores.pop()?.close?.().catch(() => {});
        while (catalogs.length) await catalogs.pop()?.close?.().catch(() => {});
        resetRefusal();
    }, 60_000);

    afterAll(async () => {
        if (savedGate === undefined) delete process.env[GATE]; else process.env[GATE] = savedGate;
        if (savedPin === undefined) delete process.env[PIN_ENV]; else process.env[PIN_ENV] = savedPin;
        try {
            for (const s of stores) await s?.close?.().catch(() => {});
            for (const c of catalogs) await c?.close?.().catch(() => {});
        } finally {
            for (const schema of schemas) await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            for (const role of roles) {
                await pool?.query(`DROP OWNED BY "${role}" CASCADE`).catch(() => {});
                await pool?.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
            }
            await closeRuntimePools().catch(() => {});
            await pool?.end();
            if (COPY_URL && copySchemas.length) {
                const copy = new pg.Pool({ connectionString: COPY_URL, max: 1 });
                for (const schema of copySchemas) await copy.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
                await copy.end();
            }
            resetRefusal();
        }
    }, 60_000);

    it("SEC15-L1 reads and admission require the external pin; a restore-consistent copy and a rotated store stay closed until re-pinned", async () => {
        const p = await openPair("l1");
        const [, port] = /addr=[^,;]*:(\d+)/.exec(p.pin) ?? [];
        expect(port, "the pin names the server port").toBeTruthy();

        // No pin: refused.
        clearIdentityPin(p.f);
        expect(process.env[PIN_ENV] ?? "", "no entry for this schema").not.toContain(`schema=${p.f},`);
        await expectPinRefused(p.reads(p.store), p.catalog, PIN_MISSING, "no pin");
        const ready = await p.store.identityReadiness();
        expect(ready.ready, "not ready without a pin").toBe(false);
        expect(String(ready.reason), "the reason names the missing pin").toContain(PIN_MISSING);

        // A pin for the same store id and server identity, but another address (a restore to another server).
        const otherPort = String(Number(port) === 55433 ? 55432 : 55433);
        setIdentityPinEntries(p.f, [p.pin.replace(/(addr=[^,;]*:)\d+/, `$1${otherPort}`)]);
        await expectPinRefused(p.reads(p.store), p.catalog, PIN_MISMATCH, "another address");
        // Another store id.
        setIdentityPinEntries(p.f, [p.pin.replace(/uuid=[^,;]*/, "uuid=00000000-0000-4000-8000-000000000000")]);
        await expectPinRefused(p.reads(p.store), p.catalog, PIN_MISMATCH, "another store id");
        // Another server identity.
        setIdentityPinEntries(p.f, [p.pin.replace(/server=[^,;]*/, "server=1/1")]);
        await expectPinRefused(p.reads(p.store), p.catalog, PIN_MISMATCH, "another server identity");

        // The exact pin opens; changing it live closes again at once.
        setIdentityPinEntries(p.f, [p.pin]);
        await expectOpen(p, p.store, "pinned");
        clearIdentityPin(p.f);
        await expectPinRefused(p.reads(p.store), p.catalog, PIN_MISSING, "pin removed live");
        setIdentityPinEntries(p.f, [p.pin]);
        await expectOpen(p, p.store, "re-pinned");

        // Rotation + reconcile: the old pin still refuses until it is updated.
        await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
        const next = await openStore(p.f, p.c);
        await next.initialize();
        // WO-SEC-16: the reconcile runs behind the pin, so under the old pin it re-stamps nothing.
        expect((await readiness(pool, p.f, p.c))?.state, "the reconcile under the old pin re-stamped nothing").not.toBe("ready");
        await p.store.close();
        stores.splice(stores.indexOf(p.store), 1);
        await expectPinRefused(p.reads(next), p.catalog, PIN_MISMATCH, "old pin after rotation");
        await pinIdentityStore(pool, p.f);
        const repinned = await openStore(p.f, p.c);
        await repinned.initialize();
        expect((await readiness(pool, p.f, p.c))?.state, "the reconcile under the new pin re-stamped the row").toBe("ready");
        await expectOpen(p, repinned, "new pin after rotation");
    }, 180_000);

    it("SEC15-L1b a copy made internally consistent (as a physical / PITR restore is) stays closed under the source pin", async () => {
        expect(COPY_URL, "PS_TEST_COPY_DATABASE_URL names a second PostgreSQL server").toBeTruthy();
        const p = await openPair("l1b");
        copySchemas.push(p.f, p.c);
        // WO-SEC-16: restored with its grants (roles created first), so the copy runs as the runtime role.
        await prepareRestoreRoles(COPY_URL);
        const dump = spawnSync("bash", ["-o", "pipefail", "-c",
            `pg_dump --dbname="$SRC" --no-owner -n "$F" -n "$C" | psql --dbname="$DST" -q -v ON_ERROR_STOP=1 >/dev/null`],
            { env: { PATH: process.env.PATH, SRC: DATABASE_URL, DST: COPY_URL, F: p.f, C: p.c }, encoding: "utf8", timeout: 120_000 });
        expect(dump.status, "pg_dump | psql into the second server").toBe(0);
        const copy = new pg.Pool({ connectionString: COPY_URL, max: 2 });
        try {
            // Make the copy's identity consistent with its own server, as a physical restore carries it.
            const srv = await serverIdentity(copy, p.f);
            expect(srv, "the copy server's identity").toBeTruthy();
            await copy.query(`ALTER TABLE "${p.f}".facts_identity_store DISABLE TRIGGER USER`).catch(() => {});
            await copy.query(`ALTER TABLE "${p.f}".facts_identity_readiness DISABLE TRIGGER USER`).catch(() => {});
            await copy.query(`ALTER TABLE "${p.c}".identity_facts_binding DISABLE TRIGGER USER`).catch(() => {});
            await copy.query(`UPDATE "${p.f}".facts_identity_store SET server_identity = $1`, [srv]);
            await copy.query(`UPDATE "${p.f}".facts_identity_readiness SET server_identity = $1 WHERE server_identity IS NOT NULL`, [srv]);
            await copy.query(`UPDATE "${p.c}".identity_facts_binding SET server_identity = $1`, [srv]);
            expect(await liveStoreId(copy, p.f), "the copy's internal checks pass (same store id)").toBe(await liveStoreId(pool, p.f));
            expect(await pairReady(copy, p.f, p.c), "the copy's pair_ready passes").toBe(true);

            // The deployment still carries the source's pin only.
            setIdentityPinEntries(p.f, [p.pin]);
            const catalog = await openCatalog(p.c, COPY_URL);
            const store = await openStore(p.f, p.c, COPY_URL);
            await store.initialize();
            await bind(catalog, p.f);
            await expectPinRefused(p.reads(store), catalog, PIN_MISMATCH, "restore-consistent copy");
            expect((await store.identityReadiness()).ready, "the copy's store is not ready").toBe(false);
        } finally {
            await copy.end();
        }
    }, 180_000);

    it("SEC15-L2 a rotation between reconcile and mark makes the mark fail (SQL and PgFactStore)", async () => {
        const p = await openPair("l2");
        const F = `"${p.f}"`;
        const gen0 = (await one(pool, `SELECT ${F}.facts_identity_store_generation() AS v`))?.v ?? null;

        // SQL: begin → reconcile → rotate → mark.
        await pool.query(`SELECT ${F}.facts_identity_readiness_begin($1)`, [p.c]);
        expect((await one(pool, `SELECT ${F}.facts_identity_reconcile($1) AS v`, [p.c]))?.v, "reconcile").toBe(true);
        await pool.query(`SELECT ${F}.facts_identity_store_rotate()`);
        const marked = (await one(pool, `SELECT ${F}.facts_identity_readiness_mark($1, TRUE, NULL) AS v`, [p.c]))?.v;
        expect(marked, "a mark after a rotation never answers ready").not.toBe("ready");
        expect((await readiness(pool, p.f, p.c))?.state, "the row stays closed").not.toBe("ready");
        expect(await pairReady(pool, p.f, p.c), "pair_ready stays false").toBe(false);
        // The generation-bound mark with the generation read before the rotation is stale.
        const stale = (await one(pool, `SELECT ${F}.facts_identity_readiness_mark($1, TRUE, NULL, $2::bigint) AS v`, [p.c, gen0]))?.v ?? null;
        // WO-SEC-16: the caller-driven marks are inert (only facts_identity_reconcile_and_mark changes readiness).
        expect(stale, "the mark of the pre-rotation generation changes nothing").toBe("refused");
        expect((await readiness(pool, p.f, p.c))?.state, "still closed").not.toBe("ready");

        // PgFactStore: a rotation lands right after its reconcile statement.
        const store = await openStore(p.f, p.c);
        const original = store.pool.query.bind(store.pool);
        let rotated = false;
        store.pool.query = async (sql, params) => {
            const result = await original(sql, params);
            // WO-SEC-16: reconcile and mark are one statement; the rotation lands right after it.
            if (!rotated && /facts_identity_reconcile(_and_mark)?\(/.test(String(sql))) {
                rotated = true;
                await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: p.f, cmsSchema: p.c });
            }
            return result;
        };
        await store.initialize();
        expect(rotated, "the rotation ran between reconcile and mark").toBe(true);
        expect((await readiness(pool, p.f, p.c))?.state, "the raced mark left the row closed").not.toBe("ready");
        expect(await pairReady(pool, p.f, p.c), "pair_ready after the raced mark").toBe(false);

        // A fresh reconcile (no rotation in between) opens it under the new pin.
        store.pool.query = original;
        const fresh = await openStore(p.f, p.c);
        await pinIdentityStore(pool, p.f);
        await fresh.initialize();
        expect((await readiness(pool, p.f, p.c))?.state, "a clean reconcile marks ready").toBe("ready");
        await p.store.close();
        await store.close();
        stores.splice(stores.indexOf(p.store), 1);
        stores.splice(stores.indexOf(store), 1);
        resetRefusal();
        expect((await fresh.identityReadiness()).ready, "the fresh store is ready").toBe(true);
        expect(await admission(p.catalog), "admitted").toBeNull();
    }, 120_000);

    it("SEC15-L3 rotation authority comes from the database role, not from the caller", async () => {
        const p = await openPair("l3");
        const F = `"${p.f}"`;
        const C = `"${p.c}"`;
        const runtime = `tsec15_rt_${STAMP}`;
        const admin = `tsec15_adm_${STAMP}`;
        roles.push(runtime, admin);
        await pool.query(`CREATE ROLE "${runtime}" LOGIN`);
        for (const s of [F, C]) {
            await pool.query(`GRANT USAGE ON SCHEMA ${s} TO "${runtime}"`);
            await pool.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${s} TO "${runtime}"`);
            await pool.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO "${runtime}"`);
        }
        const before = await rawStoreId(pool, p.f);
        const beforeRow = await readiness(pool, p.f, p.c);
        const beforeBinding = await binding(pool, p.c);

        const rt = new pg.Pool({ connectionString: urlAs(runtime), max: 1 });
        try {
            const attempts = {
                rotate: `SELECT ${F}.facts_identity_store_rotate()`,
                storeUpdate: `UPDATE ${F}.facts_identity_store SET store_id = md5(random()::text)::uuid`,
                storeDelete: `DELETE FROM ${F}.facts_identity_store`,
                storeTruncate: `TRUNCATE ${F}.facts_identity_store`,
                readinessInsert: `INSERT INTO ${F}.facts_identity_readiness (cms_schema, state) VALUES ('tsec15_forged_${STAMP}', 'ready')`,
                readinessUpdate: `UPDATE ${F}.facts_identity_readiness SET state = 'pending', last_error = 'forged'`,
                readinessDelete: `DELETE FROM ${F}.facts_identity_readiness`,
                readinessTruncate: `TRUNCATE ${F}.facts_identity_readiness`,
                bindingUpdate: `UPDATE ${C}.identity_facts_binding SET bound_at = now()`,
                bindingDelete: `DELETE FROM ${C}.identity_facts_binding`,
                bindingTruncate: `TRUNCATE ${C}.identity_facts_binding`,
            };
            for (const [name, sql] of Object.entries(attempts)) {
                const e = await outcome(rt.query(sql));
                expect(e?.message ?? "(succeeded)", `runtime role: ${name} refused`).not.toBe("(succeeded)");
            }
            expect(await rawStoreId(pool, p.f), "the store id is unchanged").toBe(before);
            const row = await readiness(pool, p.f, p.c);
            expect(row?.state, "the readiness row is unchanged").toBe(beforeRow?.state);
            expect(row?.store_id, "the stamp is unchanged").toBe(beforeRow?.store_id);
            expect(await one(pool, `SELECT count(*)::int AS v FROM ${F}.facts_identity_readiness WHERE cms_schema = $1`, [`tsec15_forged_${STAMP}`]),
                "no forged readiness row").toEqual({ v: 0 });
            expect(await binding(pool, p.c), "the binding is unchanged").toEqual(beforeBinding);

            // The SDK derives authority from the role: an isAdmin viewer on a runtime connection is refused.
            const sdk = await outcome(rotate(OWNER, { connectionString: urlAs(runtime), factsSchema: p.f, cmsSchema: p.c }));
            expect(String(sdk?.message ?? "(rotated)"), "SDK rotation as the runtime role").toContain(ADMIN);
            expect(sdk?.status, "403").toBe(403);
            expect(await rawStoreId(pool, p.f), "still unchanged").toBe(before);
        } finally {
            await rt.end();
        }

        // A member of the admin role rotates.
        const adminRole = await one(pool, `SELECT 1 AS v FROM pg_roles WHERE rolname = $1`, [ADMIN_ROLE]);
        expect(adminRole, `the ${ADMIN_ROLE} role exists`).toEqual({ v: 1 });
        await pool.query(`CREATE ROLE "${admin}" LOGIN`);
        await pool.query(`GRANT "${ADMIN_ROLE}" TO "${admin}"`);
        const done = await rotate(OWNER, { connectionString: urlAs(admin), factsSchema: p.f, cmsSchema: p.c });
        expect(done?.storeId, "the admin role rotated").toBeTruthy();
        expect(await rawStoreId(pool, p.f), "a new store id").toBe(done.storeId);
        expect(done.storeId).not.toBe(before);
        expect((await binding(pool, p.c))?.store_id, "the binding follows").toBe(done.storeId);
        expect((await readiness(pool, p.f, p.c))?.state, "rows pending").toBe("pending");
    }, 120_000);

    it("SEC15-L4 a fresh store bootstraps without pg_control_system and stays closed until rotation", async () => {
        const role = `tsec15_boot_${STAMP}`;
        roles.push(role);
        await pool.query(`CREATE ROLE "${role}" LOGIN`);
        const db = (await one(pool, `SELECT current_database() AS v`))?.v;
        await pool.query(`GRANT CREATE ON DATABASE "${db}" TO "${role}"`);
        const results = {};
        try {
            await pool.query(`REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC`);
            for (const flag of ["off", "on"]) {
                const f = `tsec15_l4${flag}_f_${STAMP}`;
                const c = `tsec15_l4${flag}_c_${STAMP}`;
                schemas.push(f, c);
                if (flag === "off") delete process.env[GATE]; else process.env[GATE] = "1";
                const catalog = await openCatalog(c, urlAs(role));
                // WO-SEC-16: the (unprivileged) owning role migrates; the store runs as the runtime role.
                const owner = new pg.Pool({ connectionString: urlAs(role), max: 1 });
                const e = await outcome(runFactsMigrations(owner, f)).finally(() => owner.end());
                expect(e?.message ?? null, `flag ${flag}: the fresh store bootstraps`).toBeNull();
                const store = await PgFactStore.create(await runtimeStoreUrl(DATABASE_URL, f, [c]), f, { cmsSchema: c, ...NO_TIMER });
                stores.push(store);
                const ie = await outcome(store.initialize());
                results[flag] = { f, c, catalog, store, error: e ?? ie };
                expect(ie?.message ?? null, `flag ${flag}: the runtime store initializes`).toBeNull();
                expect(await liveStoreId(pool, f), `flag ${flag}: no live store id`).toBeNull();
                expect(await pairReady(pool, f, c), `flag ${flag}: the pair is not ready`).toBe(false);
            }
            process.env[GATE] = "1";
            const { f, c, catalog, store } = results.on;
            await bind(catalog, f);
            expect(await admission(catalog) ?? "(admitted)", "identity admission stays closed").not.toBe("(admitted)");
            expect((await store.identityReadiness()).ready, "the flag-on store is not ready").toBe(false);
        } finally {
            process.env[GATE] = "1";
            await pool.query(`GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC`);
            await pool.query(`REVOKE CREATE ON DATABASE "${db}" FROM "${role}"`).catch(() => {});
        }
        // With pg_control_system readable again, the owner's rotation binds the store.
        for (const flag of ["off", "on"]) {
            const { f, c } = results[flag];
            const r = await rotate(OWNER, { connectionString: DATABASE_URL, factsSchema: f, cmsSchema: c });
            expect(r?.storeId, `flag ${flag}: rotation binds the store`).toBeTruthy();
            expect(await liveStoreId(pool, f), `flag ${flag}: live store id after rotation`).toBe(r.storeId);
            expect(await liveIdentityPinEntry(pool, f), `flag ${flag}: a pin can be computed`).toContain(`uuid=${r.storeId}`);
        }
    }, 180_000);
});
