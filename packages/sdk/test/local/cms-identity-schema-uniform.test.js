/**
 * One CMS schema for every deployment: the identity migrations 0115-0117 run whether PILOTSWARM_IDENTITY_SESSIONS is on
 * or off, and they are inert while it is off.
 *
 * 1. Golden: with the flag off, the managed-session results of cms_list_session_groups (both overloads),
 *    cms_list_group_sessions and cms_place_sessions_in_group on the full schema equal those on the pre-Run-as-me schema
 *    (core migrations through 0113 only, byte-identical to main's). Both schemas get the same managed sessions, owners,
 *    shares, groups, placements and deletions, written on main; the full schema then takes the identity migrations
 *    (the one-time main upgrade); timestamps are then set to the same values so rows compare exactly.
 * 2. Empty: after migration and ordinary managed-session activity through the catalog with the flag off, every identity
 *    table exists and holds nothing (the emergency-stop table holds only its seeded "not stopped" row), the token tables
 *    keep forced row security, and every session is bound to "default" with the "ambient" pin and no owner pair.
 * 3. Timing (logs only, never asserts a duration): the listing functions on a few thousand managed sessions, base
 *    against full schema; their results are compared as in 1.
 *
 * Synthetic values only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const IDENTITY_VERSIONS = ["0115", "0116", "0117", "0118"];
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);
const P = "uniform";
const USERS = {
    alice: { provider: P, subject: "alice", email: "alice@example.test", displayName: "Alice" },
    bob: { provider: P, subject: "bob", email: "bob@example.test", displayName: "Bob" },
    carol: { provider: P, subject: "carol", email: "carol@example.test", displayName: "Carol" },
    dave: { provider: P, subject: "dave", email: null, displayName: null },
};
const STATES = ["running", "idle", "pending", "waiting", "input_required", "completed", "failed", "error", "cancelled"];
const VIS = ["private", "shared_read", "shared_write"];

/** Rows as plain JSON (Dates as ISO strings), so two schemas' results compare exactly. */
const plain = (rows) => JSON.parse(JSON.stringify(rows));

/** Run `fn`, returning its rows or its error message (both schemas must agree on either). */
async function outcome(fn) {
    try { return { rows: plain(await fn()) }; } catch (error) { return { error: String(error?.message ?? error) }; }
}

async function migrateBase(pool, schema) {
    const core = CMS_MIGRATIONS(schema).filter((m) => m.version <= "0113");
    expect(core.at(-1).version).toBe("0113");
    await runMigrations(pool, schema, core, SEED);
}

/** The identity migrations on top: a populated main schema is bound once to the implicit default (ambient pin). */
async function migrateFull(pool, schema) {
    await runMigrations(pool, schema, CMS_MIGRATIONS(schema, { identityUpgrade: { identity: "default" } }), SEED);
}

/** Give every session and group the same timestamps in either schema (a function of its id's rank). */
async function normalizeTimes(pool, schema) {
    const S = `"${schema}"`;
    await pool.query(`
        WITH r AS (SELECT session_id, row_number() OVER (ORDER BY session_id) AS n FROM ${S}.sessions)
        UPDATE ${S}.sessions s SET
            created_at = timestamptz '2026-01-01 00:00:00+00' + make_interval(mins => r.n::int),
            updated_at = timestamptz '2026-02-01 00:00:00+00' + make_interval(mins => ((r.n * 37) % 101)::int, secs => r.n::int),
            last_active_at = CASE WHEN r.n % 3 = 0 THEN NULL
                ELSE timestamptz '2026-03-01 00:00:00+00' + make_interval(mins => ((r.n * 53) % 89)::int) END,
            summary_updated_at = CASE WHEN r.n % 4 = 0 THEN NULL
                ELSE timestamptz '2026-04-01 00:00:00+00' + make_interval(mins => ((r.n * 29) % 83)::int) END,
            deleted_at = CASE WHEN s.deleted_at IS NULL THEN NULL
                ELSE timestamptz '2026-05-01 00:00:00+00' + make_interval(mins => r.n::int) END
        FROM r WHERE r.session_id = s.session_id`);
    await pool.query(`
        WITH r AS (SELECT group_id, row_number() OVER (ORDER BY group_id) AS n FROM ${S}.session_groups)
        UPDATE ${S}.session_groups g SET
            created_at = timestamptz '2026-01-02 00:00:00+00' + make_interval(hours => r.n::int),
            updated_at = timestamptz '2026-01-03 00:00:00+00' + make_interval(hours => r.n::int)
        FROM r WHERE r.group_id = g.group_id`);
}

/** The same managed sessions, owners, shares and groups in `schema`. Returns the ids used. */
async function seed(pool, schema, ids) {
    const S = `"${schema}"`;
    const q = (text, values = []) => pool.query(text, values);
    const owners = ["alice", "bob", "carol"];
    for (const [name, groupOwner] of Object.entries(ids.groups)) {
        await q(`SELECT ${S}.cms_create_session_group($1, $2, $3, $4::jsonb, $5::jsonb)`,
            [name, `Group ${name}`, null, JSON.stringify(USERS[groupOwner]), JSON.stringify({ seeded: true })]);
    }
    for (let i = 0; i < ids.sessions.length; i++) {
        const id = ids.sessions[i];
        const system = i % 10 === 9;
        const parent = !system && i % 7 === 3 && i > 0 && (i - 1) % 10 !== 9 ? ids.sessions[i - 1] : null;
        await q(`SELECT ${S}.cms_create_session($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [id, "test-model", null, parent, system, null, null, null, null, VIS[Math.floor(i / 2) % 3]]);
        if (parent) {
            await q(`SELECT ${S}.cms_inherit_session_owner($1, $2)`, [id, parent]);
        } else if (!system) {
            const u = USERS[owners[i % 3]];
            await q(`SELECT ${S}.cms_set_session_owner($1, $2, $3, $4, $5)`, [id, u.provider, u.subject, u.email, u.displayName]);
        }
        await q(`UPDATE ${S}.sessions SET state = $2, title = $3, group_id = $4 WHERE session_id = $1`,
            [id, STATES[i % STATES.length], `Session ${i}`, i % 4 === 0 ? ids.g("a") : i % 4 === 1 ? ids.g("c") : null]);
        if (!system && !parent && i % 5 === 0) {
            const u = USERS[owners[i % 3]];
            const grantee = USERS[owners[(i + 1) % 3]];
            await q(`SELECT ${S}.cms_grant_session_share($1, $2, $3, $4, $5, $6, $7, $8)`,
                [id, grantee.provider, grantee.subject, grantee.email, grantee.displayName, i % 10 === 0 ? "read" : "write", u.provider, u.subject]);
        }
    }
    await q(`SELECT ${S}.cms_register_user($1, $2, $3, $4)`, [USERS.dave.provider, USERS.dave.subject, null, null]);
}

/** Placement calls (in this order), each recorded with its result or error. */
function placementScript(ids) {
    const s = ids.sessions;
    const unknown = `${ids.prefix}-missing`;
    return [
        ["alice", false, [s[0], s[3], s[4], s[6], s[9], unknown, s[0], s[1], s[2], s[12], s[15], s[18]], ids.g("a")],
        ["alice", false, [s[21], s[24], s[27], s[30], s[33], s[4], s[11], s[13]], ids.g("b")],
        ["bob", false, [s[1], s[4], s[7], s[10], s[13], s[0], s[2], s[19], unknown], ids.g("c")],
        ["bob", false, [s[16], s[22], s[25], s[28]], ids.g("a")],
        ["carol", true, [s[0], s[1], s[3], s[5], s[8], s[29], s[39]], ids.g("d")],
        ["carol", false, [s[14], s[17], s[20]], ids.g("d")],
        ["alice", false, [s[3], s[21]], null],
        ["alice", false, [s[24], s[27]], ids.g("a")],
        ["dave", false, [s[1]], null],
    ];
}

async function runPlacements(pool, schema, ids) {
    const out = [];
    for (const [who, admin, sessionIds, groupId] of placementScript(ids)) {
        const u = USERS[who];
        out.push(await outcome(async () => (await pool.query(
            `SELECT * FROM "${schema}".cms_place_sessions_in_group($1, $2, $3, $4, $5)`,
            [u.provider, u.subject, admin, sessionIds, groupId])).rows));
    }
    return out;
}

async function listings(pool, schema, ids) {
    const S = `"${schema}"`;
    const out = { unscoped: await outcome(async () => (await pool.query(`SELECT * FROM ${S}.cms_list_session_groups()`)).rows) };
    for (const who of Object.keys(USERS)) {
        for (const admin of [false, true]) {
            const u = USERS[who];
            out[`groups:${who}:${admin}`] = await outcome(async () => (await pool.query(
                `SELECT * FROM ${S}.cms_list_session_groups($1, $2, $3)`, [u.provider, u.subject, admin])).rows);
        }
        for (const group of Object.keys(ids.groups)) {
            const u = USERS[who];
            out[`members:${group}:${who}`] = await outcome(async () => (await pool.query(
                `SELECT * FROM ${S}.cms_list_group_sessions($1, $2, $3)`, [group, u.provider, u.subject])).rows);
        }
    }
    for (const group of Object.keys(ids.groups)) {
        out[`members:${group}:none`] = await outcome(async () => (await pool.query(
            `SELECT * FROM ${S}.cms_list_group_sessions($1)`, [group])).rows);
    }
    return out;
}

function makeIds(count) {
    const prefix = `u${tag()}`;
    const g = (k) => `${prefix}-g${k}`;
    return {
        prefix, g,
        sessions: Array.from({ length: count }, (_, i) => `${prefix}-s${String(i).padStart(4, "0")}`),
        groups: { [g("a")]: "alice", [g("b")]: "alice", [g("c")]: "bob", [g("d")]: "carol", [g("e")]: "alice" },
    };
}

describe("one CMS schema for everyone: the identity migrations are inert with the flag off", () => {
    let pool;
    let savedFlag;
    const schemas = [];
    const newSchema = (kind) => { const name = `uni_${kind}_${tag()}`; schemas.push(name); return name; };

    beforeAll(() => {
        savedFlag = process.env[FLAG];
        delete process.env[FLAG];
        pool = new pg.Pool({ connectionString: getEnv().store, max: 4 });
    });

    afterAll(async () => {
        if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag;
        for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
        await pool.end();
    });

    it("golden: managed results of the group listings and placement equal main's (core through 0113)", { timeout: 300_000 }, async () => {
        const base = newSchema("base");
        const full = newSchema("full");
        await migrateBase(pool, base);
        await migrateBase(pool, full);
        // The same rows written on main in both; then the full schema takes the identity migrations (the main upgrade).
        const ids = makeIds(40);
        await seed(pool, base, ids);
        await seed(pool, full, ids);
        await migrateFull(pool, full);
        const applied = async (schema) => (await pool.query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`)).rows.map((r) => r.version);
        expect((await applied(base)).some((v) => IDENTITY_VERSIONS.includes(v))).toBe(false);
        expect((await applied(full)).filter((v) => IDENTITY_VERSIONS.includes(v))).toEqual(IDENTITY_VERSIONS);
        // Deletions before and after placement: a deleted session is neither placed nor listed, in either schema.
        for (const schema of [base, full]) await pool.query(`SELECT "${schema}".cms_soft_delete_session($1)`, [ids.sessions[6]]);
        const placedBase = await runPlacements(pool, base, ids);
        const placedFull = await runPlacements(pool, full, ids);
        expect(placedFull).toEqual(placedBase);
        // The script exercises every placement outcome, so the comparison covers each branch.
        const reasons = new Set(placedBase.flatMap((r) => (r.rows ?? []).map((row) => `${row.placed}:${row.reason}`)));
        expect([...reasons]).toEqual(expect.arrayContaining(["true:null", "false:not_found", "false:system"]));
        expect(placedBase.some((r) => r.error)).toBe(true);

        for (const schema of [base, full]) {
            await pool.query(`SELECT "${schema}".cms_soft_delete_session($1)`, [ids.sessions[12]]);
            await normalizeTimes(pool, schema);
        }
        const listedBase = await listings(pool, base, ids);
        const listedFull = await listings(pool, full, ids);
        expect(Object.keys(listedFull)).toEqual(Object.keys(listedBase));
        for (const key of Object.keys(listedBase)) expect(listedFull[key], key).toEqual(listedBase[key]);
        // Not vacuous: groups count members and members are listed.
        expect(listedBase.unscoped.rows.some((g) => g.member_count > 0)).toBe(true);
        expect(listedBase[`groups:alice:false`].rows.some((g) => g.member_count > 0)).toBe(true);
        expect(listedBase[`members:${ids.g("a")}:alice`].rows.length).toBeGreaterThan(0);
        expect(listedBase[`members:${ids.g("d")}:carol`].rows.length).toBeGreaterThan(0);
        // Every session of the full schema is an ordinary one bound to the default and the ambient pin, with no owner pair.
        const { rows } = await pool.query(`SELECT DISTINCT identity, identity_binding, identity_provider, identity_subject FROM "${full}".sessions`);
        expect(rows).toEqual([{ identity: "default", identity_binding: "ambient", identity_provider: null, identity_subject: null }]);
    });

    it("empty: with the flag off the identity tables exist and stay empty through managed-session activity", { timeout: 300_000 }, async () => {
        const schema = newSchema("cat");
        const S = `"${schema}"`;
        expect(process.env[FLAG]).toBeUndefined();
        await ensureTestCatalogSchema(schema, { store: getEnv().store });
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        try {
            await catalog.initialize();
            expect(catalog.identitySchemaAvailable()).toBe(true);
            const { rows: versions } = await pool.query(`SELECT version FROM ${S}.schema_migrations WHERE version = ANY($1) ORDER BY version`, [IDENTITY_VERSIONS]);
            expect(versions.map((r) => r.version)).toEqual(IDENTITY_VERSIONS);

            const alice = USERS.alice;
            const bob = USERS.bob;
            const root = `${schema}-root`;
            const child = `${schema}-child`;
            const other = `${schema}-other`;
            const group = `${schema}-group`;
            await catalog.createSession(root, { model: "m", owner: alice, ...rootBinding() });
            await catalog.createSession(child, { model: "m", parentSessionId: root, owner: alice });
            await catalog.createSession(other, { model: "m", owner: bob, visibility: "shared_read", ...rootBinding() });
            await expect(catalog.createSession(`${schema}-user`, { model: "m", owner: alice, identityMode: "user" }))
                .rejects.toMatchObject({ code: "IDENTITY_SESSIONS_DISABLED" });
            await catalog.updateSession(root, { state: "running", title: "Root" });
            await catalog.recordEvents(root, [{ eventType: "user.message", data: { content: "hello" } }]);
            await catalog.grantSessionShare(root, bob, "read", alice);
            await catalog.setCanvasShareLink(root, 1, `hash-${schema}`, "alice");
            expect(await catalog.resolveCanvasShareToken(`hash-${schema}`)).toEqual({ sessionId: root, slot: 1 });
            await catalog.createSessionGroup({ groupId: group, title: "G", owner: alice });
            expect((await catalog.placeSessionsInGroup({ ...alice, isAdmin: false }, [root, other], group)).map((r) => r.placed)).toEqual([true, true]);
            expect((await catalog.listGroupSessions(group, alice)).map((r) => [r.sessionId, r.identityMode, r.identity])).toEqual(
                expect.arrayContaining([[root, "default", null], [child, "default", null], [other, "default", null]]));
            expect((await catalog.listSessionGroups({ ...alice, isAdmin: false })).find((g) => g.groupId === group)?.memberCount).toBe(2);
            expect(await catalog.getSessionIdentity(child)).toMatchObject({ mode: "default", provider: null, subject: null, rootSessionId: root });
            expect((await catalog.getSessionAccess(root, bob))?.identityMode).toBe("default");
            expect((await catalog.getSession(root))?.identityMode).toBe("default");
            await catalog.softDeleteSession(other);
            expect(await catalog.getSessionIdentity(other)).toBeNull();

            const tables = ["identity_token_requests", "identity_token_handoffs", "identity_tokens", "identity_token_waiting",
                "identity_token_generations", "identity_token_owner_generations", "identity_tool_calls", "identity_eligibility"];
            for (const table of tables) {
                const { rows: [{ present }] } = await pool.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [`${S}.${table}`]);
                expect(present, table).toBe(true);
                const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM ${S}.${table}`);
                expect(n, table).toBe(0);
            }
            const { rows: stop } = await pool.query(`SELECT id, stopped, generation::int AS generation FROM ${S}.identity_token_stop`);
            expect(stop).toEqual([{ id: 1, stopped: false, generation: 0 }]);
            const { rows: fenced } = await pool.query(
                `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = $1 AND c.relname = ANY($2) ORDER BY c.relname`,
                [schema, ["identity_token_requests", "identity_token_handoffs", "identity_tokens", "identity_token_waiting"]]);
            expect(fenced.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity])).toEqual([
                ["identity_token_handoffs", true, true], ["identity_token_requests", true, true],
                ["identity_token_waiting", true, true], ["identity_tokens", true, true]]);
            const { rows: modes } = await pool.query(`SELECT DISTINCT identity, identity_binding, identity_provider, identity_subject FROM ${S}.sessions`);
            expect(modes).toEqual([{ identity: "default", identity_binding: "ambient", identity_provider: null, identity_subject: null }]);
        } finally {
            await catalog.close();
        }
    });

    it("timing: listing functions on a few thousand managed sessions, base against full schema (logged, not asserted)", { timeout: 600_000 }, async () => {
        const N = 3000;
        const ITER = 15;
        const base = newSchema("tbase");
        const full = newSchema("tfull");
        await migrateBase(pool, base);
        // Rows are written on main in both; the full schema then takes the identity migrations (below).
        await migrateBase(pool, full);
        const prefix = `t${tag()}`;
        const groups = [0, 1, 2, 3, 4].map((k) => `${prefix}-g${k}`);
        const time = async (fn) => {
            const ms = [];
            let last;
            for (let i = 0; i < ITER; i++) {
                const t0 = process.hrtime.bigint();
                last = await fn();
                ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
            }
            ms.sort((a, b) => a - b);
            return { median: ms[Math.floor(ms.length / 2)], p90: ms[Math.floor(ms.length * 0.9)], rows: last.rows.length, last: plain(last.rows) };
        };
        const results = {};
        for (const schema of [base, full]) {
            const S = `"${schema}"`;
            const t0 = Date.now();
            await pool.query(`SELECT ${S}.cms_create_session($1::text || '-s' || lpad(g::text, 5, '0'), 'm', NULL, NULL, false, NULL, NULL, NULL, NULL,
                                (ARRAY['private','shared_read','shared_write'])[1 + g % 3]) FROM generate_series(1, $2) g`, [prefix, N]);
            await pool.query(`SELECT ${S}.cms_set_session_owner($1::text || '-s' || lpad(g::text, 5, '0'), $3,
                                (ARRAY['alice','bob','carol'])[1 + g % 3], NULL, NULL) FROM generate_series(1, $2) g`, [prefix, N, P]);
            for (const group of groups) {
                await pool.query(`SELECT ${S}.cms_create_session_group($1::text, $1::text, NULL, $2::jsonb, '{}'::jsonb)`, [group, JSON.stringify(USERS.alice)]);
            }
            await pool.query(`UPDATE ${S}.sessions SET group_id = $1::text || '-g' || (substring(session_id from '[0-9]+$')::int % 5),
                                state = (ARRAY['running','idle','waiting','completed','failed','cancelled'])[1 + substring(session_id from '[0-9]+$')::int % 6]
                               WHERE session_id LIKE $1::text || '-s%'`, [prefix]);
            if (schema === full) await migrateFull(pool, full);
            const created = Date.now() - t0;
            const place = [];
            for (let k = 0; k < groups.length; k++) {
                const { rows } = await pool.query(`SELECT array_agg(session_id ORDER BY session_id) AS ids FROM ${S}.sessions
                    WHERE session_id LIKE $1::text || '-s%' AND substring(session_id from '[0-9]+$')::int % 5 = $2::int`, [prefix, k]);
                const t1 = process.hrtime.bigint();
                await pool.query(`SELECT * FROM ${S}.cms_place_sessions_in_group($1, $2, false, $3, $4)`, [P, "alice", rows[0].ids, groups[k]]);
                place.push(Number(process.hrtime.bigint() - t1) / 1e6);
            }
            await normalizeTimes(pool, schema);
            await pool.query(`ANALYZE ${S}.sessions`);
            results[schema] = {
                seedMs: created,
                placeMs: place.map((v) => Math.round(v)),
                unscoped: await time(() => pool.query(`SELECT * FROM ${S}.cms_list_session_groups()`)),
                scoped: await time(() => pool.query(`SELECT * FROM ${S}.cms_list_session_groups($1, $2, false)`, [P, "alice"])),
                scopedAdmin: await time(() => pool.query(`SELECT * FROM ${S}.cms_list_session_groups($1, $2, true)`, [P, "alice"])),
                members: await time(() => pool.query(`SELECT * FROM ${S}.cms_list_group_sessions($1, $2, $3)`, [groups[0], P, "alice"])),
            };
        }
        const b = results[base];
        const f = results[full];
        for (const key of ["unscoped", "scoped", "scopedAdmin", "members"]) {
            expect(f[key].last, key).toEqual(b[key].last);
            expect(b[key].rows, key).toBeGreaterThan(0);
        }
        const fmt = (r) => `median ${r.median.toFixed(1)} ms, p90 ${r.p90.toFixed(1)} ms, ${r.rows} rows`;
        console.log(`[schema-uniform timing] ${N} managed sessions, ${ITER} runs each`);
        for (const key of ["unscoped", "scoped", "scopedAdmin", "members"]) {
            console.log(`[schema-uniform timing] ${key}: base ${fmt(b[key])} | full ${fmt(f[key])}`);
        }
        console.log(`[schema-uniform timing] place ${N / 5} ids x5 (ms): base ${b.placeMs.join(",")} | full ${f.placeMs.join(",")}`);
        console.log(`[schema-uniform timing] seed (ms): base ${b.seedMs} | full ${f.seedMs}`);
    });
});
