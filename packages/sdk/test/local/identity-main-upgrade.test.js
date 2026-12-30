/**
 * ASME-DELEAK commit 4: CMS migrations 0127-0129 (logical identities) on a fresh schema and on a populated main 0125
 * database, under the real migrator and the real PgSessionCatalog.
 *
 * Main 0125 is CMS_MIGRATIONS(...) through 0125: byte-identical to main f46e801aa (unit cms-identity-migrations,
 * fixture main-0125-migrations.json). Each case creates its own schema with a plain CREATE SCHEMA and stops if it exists.
 *
 * - F: fresh install: exact recorded history, the expected objects, no identity_mode column, check or function body.
 * - U1: a populated main 0125 database (private, shared and shared-to-one roots, children, a system root, a deleted root,
 *   a group placement, a Workflow session with a running run, a run whose session row is gone) is bound once to the
 *   implicit registry's "default" with the "ambient" pin. Every access answer, listing, owner, share, timestamp, queue
 *   and event count is the same before and after; children and runs agree with their root; the orphan run stays unbound.
 * - U2: retry: an incompatible default stops 0127 with nothing changed or recorded; the next start converts once.
 *   Restart: nothing changes again. U3: a later default change rebinds nothing.
 * - N1: incompatible defaults (owner-bound, custom, private) and N2 an unrelated ambient identity stop before any change.
 * - N3: mixed history (an interim build's names, a missing or renamed main version, an identity object) is refused.
 * - B: storage refuses a root without a valid name and built-in pin (no default at storage); children inherit.
 * - W: nothing widens: migrated and fresh sessions, children and runs get exactly today's default (Security 03:38Z).
 * - RF: the store reader floor (0126, its own transaction before 0127): order, never lowered, a higher floor refused at
 *   CMS start with nothing changed; fresh install and main upgrade end at floor 2.
 *
 * Synthetic values only. Run: npx vitest run test/local/identity-main-upgrade.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { turnWorkflowsOn } from "../helpers/workflows-on.js";
import { PilotSwarmWorker, defineTool } from "../helpers/local-workers.js";
import { sessionOrchestrationVersion } from "../helpers/pinned-start.mjs";
import { createRuntimeFactStore } from "../helpers/fact-store-helpers.js";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/orchestration-registry.ts";
import { WORKFLOW_AGENT_PROMPT_SENDER } from "../../src/workflow/agent-host.ts";
import { readWorkflowToolBinding, validateWorkflowToolArguments, WORKFLOW_TOOL_POLICY } from "../../src/workflow/tool-policy.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runCmsMigrations, STORE_READER_FLOOR_TOO_HIGH, STORE_READER_GENERATION } from "../../src/cms-migrator.ts";
import { initializeNewStore, migrateStore } from "../../src/store-lifecycle.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    ambientProvider, declareMcpToolIdentities, declareNoInteractionPolicy, declareToolIdentity, identityRegistry, INTERACTION_KINDS,
    LEGACY_RESTRICTED_SESSION_POLICY, mcpToolIdentityDeclaration, REGULAR_SESSION_POLICY, RESTRICTIVE_IDENTITY_FEATURES, ownerTokenBrokerProvider,
    registerIdentity, resetIdentityRegistryForTests, sealIdentityRegistry, toolIdentityDeclaration,
} from "../../src/identity-registry.ts";
import { PRIOR_SESSION_FEATURES } from "../../src/identity-upgrade.ts";
import {
    boundSessionIdentity, identitySharingFor, interactionAllowed, interactionParty, ownerTokenPathPermits, sessionIsOwnerBound,
} from "../../src/identity-sessions.ts";
import { cliBuiltinIdentityBinding, evaluateToolIdentity } from "../../src/tool-identity-check.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";

/** What each main-era session could do on main d96843fa8, frozen by hand from main's source (not from this build). */
const PRIOR = JSON.parse(readFileSync(new URL("../fixtures/main-0125-prior-authority.json", import.meta.url), "utf8"));

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const TIMEOUT = 120_000;
const P = "asme4";
const ALICE = { provider: P, subject: "alice" };
const BOB = { provider: P, subject: "bob" };
const CAROL = { provider: P, subject: "carol" };
const VIEWERS = [ALICE, BOB, CAROL];
const NEW_HISTORY = [["0126", "reader_floor"], ["0127", "logical_identities"], ["0128", "identity_token_store"], ["0129", "identity_eligibility"], ["0130", "identity_sharing_levels"], ["0131", "identity_sandbox_guard"]];
const FLOOR = ["0126", "reader_floor"];

const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);
const plain = (rows) => JSON.parse(JSON.stringify(rows));
const created = [];
let pool = null;
const getPool = () => (pool ??= new pg.Pool({ connectionString: getEnv().store, max: 6 }));

afterAll(async () => {
    resetIdentityRegistryForTests();
    if (!pool) return;
    // Only schemas this run created (plain CREATE SCHEMA above) are dropped.
    for (const schema of created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {});
    await pool.end();
});

/** A new, empty schema of this run. A schema that already exists stops the test. */
async function newSchema() {
    const schema = `asme4_${tag()}`;
    await getPool().query(`CREATE SCHEMA "${schema}"`);
    created.push(schema);
    return schema;
}

async function migrateMain(schema) {
    const main = CMS_MIGRATIONS(schema).filter((m) => m.version <= "0125");
    expect(main.at(-1).version).toBe("0125");
    await runMigrations(getPool(), schema, main, SEED);
}

function sealImplicit() {
    resetIdentityRegistryForTests();
    return sealIdentityRegistry();
}
function sealWith(entries) {
    resetIdentityRegistryForTests();
    for (const entry of entries) registerIdentity(entry);
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}
const DEFAULT = { id: "default", label: "Default", provider: ambientProvider(), default: true };
const AS_ME_DEFAULT = { id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), default: true, policy: { ownerBound: true, sharing: "private" } };
const AS_ME = { ...AS_ME_DEFAULT, default: false };
const CLUSTER = { id: "cluster", label: "Cluster", provider: ambientProvider() };

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

async function history(schema) {
    const { rows } = await getPool().query(`SELECT version, name FROM "${schema}".schema_migrations ORDER BY version`);
    return rows.map((r) => [r.version, r.name]);
}
/** The store reader floor row, or null when the table does not exist. */
async function readerFloor(schema) {
    const { rows: [present] } = await getPool().query("SELECT to_regclass($1) IS NOT NULL AS present", [`"${schema}".store_reader_floor`]);
    if (!present.present) return null;
    const { rows } = await getPool().query(`SELECT id, min_reader_generation, set_by FROM "${schema}".store_reader_floor`);
    return plain(rows);
}
async function columns(schema, table) {
    const { rows } = await getPool().query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY column_name", [schema, table]);
    return rows.map((r) => r.column_name);
}

/** A writer's root request (name and pin for exactly this id) around one statement, as a current writer sends it. */
async function asRoot(sid, sql, args) {
    const client = await getPool().connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('pilotswarm.identity_id', $1, true)", [`default\x1f${sid}`]);
        await client.query("SELECT set_config('pilotswarm.identity_binding', $1, true)", [`${sid}\x1fambient`]);
        const result = await client.query(sql, args);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Main-era rows written with main's own SQL functions. With `fresh`, the same shape on a fresh install: each root is
 * written by a current writer naming the default identity and the ambient pin (the only difference), and the run whose
 * Workflow session row does not exist is left out (a fresh install refuses it).
 */
async function seedMain(schema, { fresh = false } = {}) {
    const S = `"${schema}"`;
    const q = (sql, args) => getPool().query(sql, args);
    const t = tag();
    const id = (name) => `${t}-${name}`;
    const create = (sid, parent, visibility, isSystem = false) => {
        const sql = `SELECT ${S}.cms_create_session($1, NULL, NULL, $2, $3, NULL, NULL, NULL, NULL, $4)`;
        return fresh && !parent ? asRoot(sid, sql, [sid, parent, isSystem, visibility]) : q(sql, [sid, parent, isSystem, visibility]);
    };
    const own = (sid, who) => q(`SELECT ${S}.cms_set_session_owner($1, $2, $3, NULL, NULL)`, [sid, who.provider, who.subject]);
    const ids = {
        r1: id("r1"), c1: id("c1"), g1: id("g1"), r2: id("r2"), r3: id("r3"), r4: id("r4"), r5: id("r5"), sys: id("sys"),
        w1: id("w1"), w2: id("w2"), run1: id("run1"), run2: id("run2"), group: id("grp"), groupB: id("grpb"),
    };
    await create(ids.r1, null, "private"); await own(ids.r1, ALICE);
    await create(ids.c1, ids.r1, null); await q(`SELECT ${S}.cms_inherit_session_owner($1, $2)`, [ids.c1, ids.r1]);
    await create(ids.g1, ids.c1, null); await q(`SELECT ${S}.cms_inherit_session_owner($1, $2)`, [ids.g1, ids.c1]);
    await create(ids.r2, null, "shared_read"); await own(ids.r2, ALICE);
    await create(ids.r3, null, "private"); await own(ids.r3, ALICE);
    await q(`SELECT ${S}.cms_grant_session_share($1, $2, $3, NULL, NULL, 'read', $4, $5)`, [ids.r3, BOB.provider, BOB.subject, ALICE.provider, ALICE.subject]);
    await create(ids.r4, null, "private"); await own(ids.r4, BOB);
    await create(ids.r5, null, "private"); await own(ids.r5, ALICE);
    await q(`UPDATE ${S}.sessions SET deleted_at = now() WHERE session_id = $1`, [ids.r5]);
    await create(ids.sys, null, null, true);
    const workflowSql = `SELECT ${S}.cms_create_workflow_session($1, NULL, '{}'::jsonb)`;
    await (fresh ? asRoot(ids.w1, workflowSql, [ids.w1]) : q(workflowSql, [ids.w1])); await own(ids.w1, ALICE);
    for (const wf of [ids.w1, ids.w2]) {
        await q(`INSERT INTO ${S}.workflow_definitions (workflow_session_id, api_version, state, current_revision, published_revision, published_yaml_sha256, published_ir_sha256)
                 VALUES ($1, 'pilotswarm.dev/v1', 'published', 1, 1, 'yh', 'ih')`, [wf]);
        await q(`INSERT INTO ${S}.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, ir, ir_sha256, actor)
                 VALUES ($1, 1, 'y', 'yh', true, '[]', '{}', 'ih', '{}')`, [wf]);
    }
    for (const [run, wf] of fresh ? [[ids.run1, ids.w1]] : [[ids.run1, ids.w1], [ids.run2, ids.w2]]) {
        await q(`INSERT INTO ${S}.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, status, start_operation_id)
                 VALUES ($1, $2, 'live', 1, 'yh', 'ih', '{}', $3, 'running', $4)`, [run, wf, `session-${run}`, `op-${run}`]);
    }
    await q(`SELECT ${S}.cms_create_session_group($1, 'Group', NULL, $2::jsonb, '{}'::jsonb)`,
        [ids.group, JSON.stringify({ provider: ALICE.provider, subject: ALICE.subject, email: null, displayName: null })]);
    await q(`SELECT * FROM ${S}.cms_place_sessions_in_group($1, $2, false, $3, $4)`, [ALICE.provider, ALICE.subject, [ids.r1, ids.r2, ids.r3], ids.group]);
    await q(`SELECT ${S}.cms_create_session_group($1, 'Group B', NULL, $2::jsonb, '{}'::jsonb)`,
        [ids.groupB, JSON.stringify({ provider: BOB.provider, subject: BOB.subject, email: null, displayName: null })]);
    await q(`SELECT * FROM ${S}.cms_place_sessions_in_group($1, $2, false, $3, $4)`, [BOB.provider, BOB.subject, [ids.r3, ids.r4, ids.r1], ids.groupB]);
    const sessions = [ids.r1, ids.c1, ids.g1, ids.r2, ids.r3, ids.r4, ids.r5, ids.sys, ids.w1];
    return { ids, sessions };
}

/** Everything a viewer can reach or list, and the rows the upgrade must not touch, through main's SQL functions. */
async function snapshot(schema, seeded) {
    const S = `"${schema}"`;
    const q = async (sql, args) => plain((await getPool().query(sql, args)).rows);
    const out = { viewers: {} };
    for (const v of VIEWERS) {
        const access = {};
        for (const sid of seeded.sessions) access[sid] = await q(`SELECT * FROM ${S}.cms_get_session_access($1, $2, $3)`, [sid, v.provider, v.subject]);
        out.viewers[v.subject] = {
            access,
            visible: (await q(`SELECT session_id FROM ${S}.cms_filter_visible_session_ids($1, $2, $3, false) ORDER BY 1`, [seeded.sessions, v.provider, v.subject])).map((r) => r.session_id),
            list: (await q(`SELECT session_id FROM ${S}.cms_list_sessions($1, $2) ORDER BY 1`, [v.provider, v.subject])).map((r) => r.session_id),
            groups: await q(`SELECT group_id, member_count, running_count FROM ${S}.cms_list_session_groups($1, $2, false) ORDER BY 1`, [v.provider, v.subject]),
            groupSessions: (await q(`SELECT session_id FROM ${S}.cms_list_group_sessions($1, $2, $3) ORDER BY 1`, [seeded.ids.group, v.provider, v.subject])).map((r) => r.session_id),
            groupBSessions: (await q(`SELECT session_id FROM ${S}.cms_list_group_sessions($1, $2, $3) ORDER BY 1`, [seeded.ids.groupB, v.provider, v.subject])).map((r) => r.session_id),
        };
    }
    out.unscopedGroups = await q(`SELECT group_id, member_count FROM ${S}.cms_list_session_groups() ORDER BY 1`);
    out.rows = await q(`SELECT session_id, parent_session_id, root_session_id, visibility, state, is_system, created_at, updated_at, deleted_at, last_active_at
                          FROM ${S}.sessions ORDER BY session_id`);
    out.owners = await q(`SELECT session_id, user_id FROM ${S}.session_owners ORDER BY 1, 2`);
    out.shares = await q(`SELECT session_id, user_id, access, granted_by FROM ${S}.session_shares ORDER BY 1, 2`);
    out.placements = await q(`SELECT user_id, root_session_id, group_id FROM ${S}.user_session_group_placements ORDER BY 1, 2`);
    out.runs = await q(`SELECT run_id, workflow_session_id, status, updated_at FROM ${S}.workflow_runs ORDER BY 1`);
    out.outbox = await q(`SELECT count(*)::int AS n FROM ${S}.workflow_outbox`);
    out.events = await q(`SELECT count(*)::int AS n FROM ${S}.session_events`);
    return out;
}

/** A new store of this run, from the store initializer (runtime never creates one); returns its schema names. */
async function freshStore() {
    const t = tag();
    const s = { cms: `asme4_${t}`, facts: `asme4_${t}_f`, queue: `asme4_${t}_q` };
    created.push(s.cms, s.facts, s.queue);
    const url = getEnv().store;
    await initializeNewStore({ cms: { connectionString: url, schema: s.cms }, facts: { connectionString: url, schema: s.facts }, queue: { connectionString: url, schema: s.queue } });
    return s;
}

/**
 * The explicit migration of a session catalog schema (runtime start never migrates): migrateStore with this process's
 * registry, the facts and queue of a companion new store, and the test's own role approved. The live-exclusion checks
 * are store-lifecycle.test.js's subject; here the identity mapping is.
 */
const companions = new Map();
async function upgrade(schema) {
    // One companion per schema: a resumed transition must name the same destinations.
    if (!companions.has(schema)) companions.set(schema, await freshStore());
    const companion = companions.get(schema);
    const url = getEnv().store;
    return migrateStore({ cms: { connectionString: url, schema }, facts: { connectionString: url, schema: companion.facts },
        queue: { connectionString: url, schema: companion.queue }, approvedRoles: ["postgres"], checks: [] });
}

async function catalogFor(schema) {
    const catalog = await PgSessionCatalog.create(getEnv().store, schema);
    return catalog;
}

describe("CMS 0127-0129: fresh install", () => {
    it("F1: an empty schema records exactly main's history plus the three identity migrations and has no session mode", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await runCmsMigrations(getPool(), schema);
        const main = CMS_MIGRATIONS(schema).filter((m) => m.version <= "0125").map((m) => [m.version, m.name]);
        expect(await history(schema)).toEqual([...main, ...NEW_HISTORY]);

        const q = async (sql) => (await getPool().query(sql, [schema])).rows;
        const relations = (await q("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r'")).map((r) => r.relname);
        for (const table of ["identity_main_upgrade", "identity_sharing", "identity_token_requests", "identity_token_handoffs", "identity_tokens",
            "identity_token_generations", "identity_token_owner_generations", "identity_token_waiting",
            "identity_tool_calls", "identity_eligibility"]) expect(relations).toContain(table);
        for (const gone of ["identity_legacy_pins", "identity_runasme_eligibility"]) expect(relations).not.toContain(gone);

        const functions = (await q("SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1")).map((r) => r.proname);
        for (const fn of ["cms_identity_sessions_bi", "cms_identity_sessions_bu", "cms_session_incarnation_bu", "cms_workflow_runs_identity_biu",
            "cms_is_identity_session", "cms_identity_session_shares_guard", "cms_identity_session_owners_guard", "cms_identity_canvas_links_guard",
            "cms_identity_sharing_visibility_bu", "cms_identity_main_upgrade_guard", "cms_identity_token_lock_tree", "cms_identity_token_rows_guard",
            "cms_identity_token_rows_on_delete", "cms_identity_token_sweep_fence", "cms_identity_tool_calls_settle_only"]) expect(functions).toContain(fn);
        for (const gone of ["cms_identity_sessions_name_bi", "cms_identity_sessions_binding_bi", "cms_identity_legacy_pins_guard",
            "cms_identity_bind_context_bi", "cms_identity_sharing_visibility_bi", "cms_workflow_runs_identity_binding_biu"]) expect(functions).not.toContain(gone);

        const triggers = (await q(`SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                                     WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgname LIKE '%identity%'`)).map((r) => `${r.relname}.${r.tgname}`).sort();
        expect(triggers).toEqual([
            "canvas_share_links.cms_identity_canvas_links_guard",
            "identity_main_upgrade.cms_identity_main_upgrade_guard",
            "identity_token_handoffs.cms_identity_token_handoffs_guard",
            "identity_token_owner_generations.cms_identity_token_sweep_fence",
            "identity_token_requests.cms_identity_token_requests_guard",
            "identity_token_waiting.cms_identity_token_waiting_guard",
            "identity_tokens.cms_identity_tokens_guard",
            "identity_tool_calls.identity_tool_calls_settle_only",
            "session_owners.cms_identity_session_owners_guard",
            "session_sandbox_bindings.cms_identity_sandbox_guard",
            "session_shares.cms_identity_session_shares_guard",
            "sessions.cms_identity_sessions_bi",
            "sessions.cms_identity_sessions_bu",
            "sessions.cms_identity_sessions_level_bi",
            "sessions.cms_identity_sharing_visibility_bu",
            "sessions.cms_identity_token_rows_on_delete",
            "workflow_runs.cms_workflow_runs_identity_biu",
        ]);

        // No session mode anywhere: no column, no constraint, no function body, no trigger condition, no index predicate.
        expect((await q("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'identity_mode'"))).toHaveLength(0);
        expect((await q("SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.prosrc LIKE '%identity_mode%'"))).toHaveLength(0);
        // Only this schema's objects are decompiled (MATERIALIZED keeps the filter first): decompiling another schema's
        // object fails while a concurrent test drops it ("could not open relation with OID").
        expect((await q(`WITH mine AS MATERIALIZED (SELECT c.oid, c.conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1)
            SELECT conname FROM mine WHERE pg_get_constraintdef(mine.oid) LIKE '%identity_mode%'`))).toHaveLength(0);
        expect((await q(`WITH mine AS MATERIALIZED (SELECT t.oid, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1)
            SELECT tgname FROM mine WHERE pg_get_triggerdef(mine.oid) LIKE '%identity_mode%'`))).toHaveLength(0);
        expect((await q(`WITH mine AS MATERIALIZED (SELECT i.indexrelid, c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1)
            SELECT relname FROM mine WHERE pg_get_indexdef(mine.indexrelid) LIKE '%identity_mode%'`))).toHaveLength(0);
        // No sentinel, legacy key or custom key is accepted anywhere.
        expect((await q("SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND (p.prosrc LIKE '%@legacy%' OR p.prosrc LIKE '%legacy:%' OR p.prosrc LIKE '%custom:%')"))).toHaveLength(0);

        const { rows: [record] } = await getPool().query(`SELECT identity, identity_binding, sessions, workflow_runs, unbound_runs FROM "${schema}".identity_main_upgrade`);
        expect(record).toEqual({ identity: null, identity_binding: null, sessions: "0", workflow_runs: "0", unbound_runs: "0" });
        // RF5: a fresh install ends at reader floor 2.
        expect(await readerFloor(schema)).toEqual([{ id: 1, min_reader_generation: 2, set_by: expect.stringMatching(/^pilotswarm \S+$/) }]);
    });

    it("F2: with no identity configuration, a fresh catalog starts and its roots store the name and pin the writer names", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const schema = (await freshStore()).cms;
        const catalog = await catalogFor(schema);
        try {
            await catalog.initialize();
            const { rows: [record] } = await getPool().query(`SELECT identity, sessions FROM "${schema}".identity_main_upgrade`);
            expect(record).toEqual({ identity: null, sessions: "0" });
            expect(identityRegistry().defaultIdentity().id).toBe("default");
        } finally {
            await catalog.close();
        }
    });
});

describe("CMS 0127: one-time upgrade from main 0125", () => {
    it("U1: a populated main 0125 database is bound once to the implicit default with the ambient pin; access is unchanged", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const schema = await newSchema();
        await migrateMain(schema);
        const seeded = await seedMain(schema);
        const before = await snapshot(schema, seeded);
        // The seed is meaningful: owner, share, shared-visibility and refusal answers all occur.
        expect(before.viewers.alice.visible).toContain(seeded.ids.r1);
        expect(before.viewers.bob.visible).toEqual(expect.arrayContaining([seeded.ids.r2, seeded.ids.r3, seeded.ids.r4]));
        expect(before.viewers.bob.visible).not.toContain(seeded.ids.r1);
        expect(before.viewers.carol.visible).not.toContain(seeded.ids.r3);

        const catalog = await catalogFor(schema);
        try {
            expect((await caught(() => catalog.initialize()))?.code, "runtime start does not upgrade").toBe("STORE_MIGRATION_PENDING");
            expect(await snapshot(schema, seeded)).toEqual(before);
            await upgrade(schema);
            await catalog.initialize();
            const after = await snapshot(schema, seeded);
            expect(after).toEqual(before);
            expect(await history(schema)).toEqual([...CMS_MIGRATIONS(schema).filter((m) => m.version <= "0125").map((m) => [m.version, m.name]), ...NEW_HISTORY]);

            const S = `"${schema}"`;
            const { rows: bound } = await getPool().query(
                `SELECT session_id, identity, identity_binding, identity_provider, identity_subject, identity_bind_context FROM ${S}.sessions ORDER BY 1`);
            expect(bound).toHaveLength(seeded.sessions.length);
            for (const row of bound) {
                expect(row).toMatchObject({ identity: "default", identity_binding: "ambient", identity_provider: null, identity_subject: null, identity_bind_context: null });
            }
            const { rows: runs } = await getPool().query(`SELECT run_id, identity, identity_binding, identity_provider FROM ${S}.workflow_runs ORDER BY 1`);
            expect(runs.find((r) => r.run_id === seeded.ids.run1)).toMatchObject({ identity: "default", identity_binding: "ambient", identity_provider: null });
            // The run whose Workflow session row is gone stays unbound: unresolved, never defaulted.
            expect(runs.find((r) => r.run_id === seeded.ids.run2)).toMatchObject({ identity: null, identity_binding: null });
            const { rows: [record] } = await getPool().query(`SELECT identity, identity_binding, sessions, workflow_runs, unbound_runs FROM ${S}.identity_main_upgrade`);
            expect(record).toEqual({ identity: "default", identity_binding: "ambient", sessions: String(seeded.sessions.length), workflow_runs: "2", unbound_runs: "1" });
            // RF5: the main 0125 upgrade ends at reader floor 2.
            expect(await readerFloor(schema)).toEqual([{ id: 1, min_reader_generation: 2, set_by: expect.stringMatching(/^pilotswarm \S+$/) }]);

            // The bound pair resolves in the registry that did the upgrade.
            expect(identityRegistry().bindingOf("default", "ambient")).toMatchObject({ id: "default", providerKey: "ambient" });

            // The catalog answers what main answered: owner, share and refusal, for every viewer and session.
            for (const v of VIEWERS) {
                for (const sid of seeded.sessions) {
                    const main = before.viewers[v.subject].access[sid][0] ?? null;
                    const access = await catalog.getSessionAccess(sid, v);
                    if (!main) { expect(access).toBeNull(); continue; }
                    expect({ viewerIsOwner: access.viewerIsOwner, viewerShareAccess: access.viewerShareAccess, visibility: access.visibility, rootSessionId: access.rootSessionId })
                        .toEqual({ viewerIsOwner: main.viewer_is_owner, viewerShareAccess: main.viewer_share_access, visibility: main.visibility, rootSessionId: main.root_session_id });
                }
                expect((await catalog.filterVisibleSessionIds(seeded.sessions, v, false)).sort()).toEqual(before.viewers[v.subject].visible);
            }

            // Workflow recovery reads the run with its session's identity.
            const run = await catalog.workflowStore().readRun(seeded.ids.run1);
            expect(run).toMatchObject({ runId: seeded.ids.run1, status: "running", identity: "default" });
        } finally {
            await catalog.close();
        }
    });

    it("U2: an incompatible default stops 0127 with nothing changed; the next start converts once; a restart changes nothing", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await migrateMain(schema);
        const seeded = await seedMain(schema);
        const before = await snapshot(schema, seeded);

        sealWith([AS_ME_DEFAULT, CLUSTER]);
        const error = await caught(() => upgrade(schema));
        expect(String(error?.message)).toMatch(/^IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE: .*as-me is not on the built-in ambient provider/);
        // RF2: the reader floor (0126) committed in its own transaction before 0127 stopped; nothing else changed.
        expect((await history(schema)).at(-1)).toEqual(FLOOR);
        expect(await readerFloor(schema)).toEqual([expect.objectContaining({ min_reader_generation: 2 })]);
        expect(await columns(schema, "sessions")).not.toContain("identity");
        expect(await snapshot(schema, seeded)).toEqual(before);

        sealImplicit();
        await upgrade(schema);
        const second = await catalogFor(schema);
        await second.initialize();
        await second.close();
        const S = `"${schema}"`;
        const { rows: [record] } = await getPool().query(`SELECT identity, upgraded_at FROM ${S}.identity_main_upgrade`);
        expect(record.identity).toBe("default");
        const boundRows = async () => plain((await getPool().query(`SELECT session_id, identity, identity_binding, identity_provider, updated_at FROM ${S}.sessions ORDER BY 1`)).rows);
        const boundRuns = async () => plain((await getPool().query(`SELECT run_id, identity, identity_binding FROM ${S}.workflow_runs ORDER BY 1`)).rows);
        const rowsOnce = await boundRows();
        const runsOnce = await boundRuns();

        expect(await upgrade(schema)).toMatchObject({ state: "up-to-date" });
        const third = await catalogFor(schema);
        await third.initialize();
        await third.close();
        expect(await boundRows()).toEqual(rowsOnce);
        expect(await boundRuns()).toEqual(runsOnce);
        const { rows: [again] } = await getPool().query(`SELECT identity, upgraded_at FROM ${S}.identity_main_upgrade`);
        expect(plain(again)).toEqual(plain(record));
        expect(await snapshot(schema, seeded)).toEqual(before);
    });

    it("U3: a later default change rebinds nothing; rows keep their pair and are unresolved while it is not registered", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const schema = await newSchema();
        await migrateMain(schema);
        const seeded = await seedMain(schema);
        await upgrade(schema);
        const first = await catalogFor(schema);
        await first.initialize();
        await first.close();
        const S = `"${schema}"`;
        const read = async () => plain((await getPool().query(`SELECT session_id, identity, identity_binding FROM ${S}.sessions ORDER BY 1`)).rows);
        const once = await read();

        // A new default with another name: nothing is rebound, and the stored pair no longer resolves.
        sealWith([{ ...CLUSTER, default: true }]);
        const later = await catalogFor(schema);
        await later.initialize();
        await later.close();
        expect(await read()).toEqual(once);
        expect(identityRegistry().bindingOf("default", "ambient")).toBeNull();
        // The name nobody registers is recorded private, so the database guards refuse sharing it.
        const { rows: sharing } = await getPool().query(`SELECT identity, sharing FROM ${S}.identity_sharing ORDER BY 1`);
        expect(plain(sharing)).toEqual(expect.arrayContaining([{ identity: "default", sharing: "private" }]));
        const share = await caught(() => getPool().query(`SELECT ${S}.cms_grant_session_share($1, $2, $3, NULL, NULL, 'read', $4, $5)`,
            [seeded.ids.r1, CAROL.provider, CAROL.subject, ALICE.provider, ALICE.subject]));
        expect(String(share?.message)).toMatch(/^IDENTITY_SESSION_DENIED:/);

        // Back to the old configuration: the same rows resolve again; still nothing was rebound.
        sealImplicit();
        const back = await catalogFor(schema);
        await back.initialize();
        await back.close();
        expect(await read()).toEqual(once);
        expect(identityRegistry().bindingOf("default", "ambient")).not.toBeNull();
    });
});

describe("CMS 0127: refusals before any change", () => {
    const incompatible = [
        ["an owner-bound default", [AS_ME_DEFAULT], /as-me is not on the built-in ambient provider/],
        ["a custom-provider default", [{ id: "default", label: "Default", provider: { id: "custom-default", getToken: async () => "x" }, default: true }], /default uses a custom provider/],
        ["a private ambient default", [{ ...DEFAULT, policy: { sharing: "private" } }], /default is not shareable/],
        ["an unrelated ambient identity next to a non-ambient default", [AS_ME_DEFAULT, CLUSTER, { ...DEFAULT, default: false, id: "plain" }], /as-me is not on the built-in ambient provider/],
    ];
    for (const [label, entries, reason] of incompatible) {
        it(`N1/N2: ${label} stops the upgrade with nothing changed or recorded`, { timeout: TIMEOUT }, async () => {
            const schema = await newSchema();
            await migrateMain(schema);
            const seeded = await seedMain(schema);
            const before = await snapshot(schema, seeded);
            sealWith(entries);
            const error = await caught(() => upgrade(schema));
            expect(String(error?.message)).toMatch(/^IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE: /);
            expect(String(error?.message)).toMatch(reason);
            expect((await history(schema)).at(-1)).toEqual(FLOOR);
            expect(await readerFloor(schema)).toEqual([expect.objectContaining({ min_reader_generation: 2 })]);
            expect(await columns(schema, "sessions")).not.toContain("identity_binding");
            expect(await columns(schema, "workflow_runs")).not.toContain("identity");
            expect(await snapshot(schema, seeded)).toEqual(before);
        });
    }

    it("N1: a direct migration call with no compatibility default stops on a populated main database", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await migrateMain(schema);
        await seedMain(schema);
        const error = await caught(() => runCmsMigrations(getPool(), schema));
        expect(String(error?.message)).toMatch(/^IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE: .*no compatibility default was supplied/);
        expect((await history(schema)).at(-1)).toEqual(FLOOR);
    });

    it("N3: an interim build's identity history is refused before any migration runs", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await migrateMain(schema);
        await getPool().query(`INSERT INTO "${schema}".schema_migrations (version, name) VALUES ('0126', 'identity_sessions')`);
        const error = await caught(() => runCmsMigrations(getPool(), schema, { identityUpgrade: { identity: "default" } }));
        expect(error?.code).toBe("IDENTITY_SCHEMA_HISTORY_MIXED");
        expect(String(error?.message)).toContain("0126:identity_sessions");
        expect((await history(schema)).at(-1)).toEqual(["0126", "identity_sessions"]);
        // Refused before any migration: not even the reader floor is written.
        expect(await readerFloor(schema)).toBeNull();
        expect(await columns(schema, "sessions")).not.toContain("identity");
    });

    const unproven = [
        ["a renamed main version", (S) => `UPDATE ${S}.schema_migrations SET name = 'renamed' WHERE version = '0010'`, /history is not main's through 0125 \(versions 0010\)/],
        ["an unknown extra version", (S) => `INSERT INTO ${S}.schema_migrations (version, name) VALUES ('0099a', 'extra')`, /history is not main's through 0125 \(versions 0099a\)/],
        ["an identity column of another build", (S) => `ALTER TABLE ${S}.sessions ADD COLUMN identity_provider TEXT`, /identity objects of another build already exist \(sessions\.identity_provider\)/],
        ["an identity table of another build", (S) => `CREATE TABLE ${S}.identity_legacy_pins (sentinel TEXT)`, /identity objects of another build already exist \(relation identity_legacy_pins\)/],
    ];
    for (const [label, tamper, reason] of unproven) {
        it(`N3: ${label} is not proven main 0125 history: the upgrade stops with nothing changed`, { timeout: TIMEOUT }, async () => {
            const schema = await newSchema();
            await migrateMain(schema);
            const seeded = await seedMain(schema);
            await getPool().query(tamper(`"${schema}"`));
            const rowsBefore = plain((await getPool().query(`SELECT session_id, updated_at FROM "${schema}".sessions ORDER BY 1`)).rows);
            const error = await caught(() => runCmsMigrations(getPool(), schema, { identityUpgrade: { identity: "default" } }));
            expect(String(error?.message)).toMatch(/^IDENTITY_UPGRADE_UNPROVEN: /);
            expect(String(error?.message)).toMatch(reason);
            expect((await history(schema)).map((r) => r[0])).not.toContain("0127");
            expect((await history(schema)).at(-1)).toEqual(FLOOR);
            expect(await columns(schema, "sessions")).not.toContain("identity");
            expect(plain((await getPool().query(`SELECT session_id, updated_at FROM "${schema}".sessions ORDER BY 1`)).rows)).toEqual(rowsBefore);
            expect(seeded.sessions.length).toBeGreaterThan(0);
        });
    }

    it("N4: bound and unbound rows gain nothing afterwards: names, pins and owner pairs never change, an unbound run stays unbound", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const schema = await newSchema();
        await migrateMain(schema);
        const seeded = await seedMain(schema);
        await upgrade(schema);
        const catalog = await catalogFor(schema);
        await catalog.initialize();
        await catalog.close();
        const S = `"${schema}"`;
        for (const [sql, message] of [
            [`UPDATE ${S}.sessions SET identity = 'as-me' WHERE session_id = $1`, /the identity of session .* cannot change/],
            [`UPDATE ${S}.sessions SET identity_binding = 'owner-token-broker', identity_provider = 'p', identity_subject = 's' WHERE session_id = $1`, /the provider binding of session .* cannot change/],
            [`UPDATE ${S}.sessions SET identity_provider = 'p', identity_subject = 's' WHERE session_id = $1`, /the owner binding of session .* cannot change/],
        ]) {
            expect(String((await caught(() => getPool().query(sql, [seeded.ids.r1])))?.message)).toMatch(message);
        }
        expect(String((await caught(() => getPool().query(`UPDATE ${S}.workflow_runs SET identity = 'default', identity_binding = 'ambient' WHERE run_id = $1`, [seeded.ids.run2])))?.message))
            .toMatch(/^IDENTITY_SESSION_IMMUTABLE: the identity of a Workflow run cannot change/);
        expect(String((await caught(() => getPool().query(`UPDATE ${S}.identity_main_upgrade SET identity = 'cluster'`)))?.message))
            .toMatch(/^IDENTITY_SESSION_IMMUTABLE: the record of the main upgrade cannot change/);
        const { rows: [orphan] } = await getPool().query(`SELECT identity, identity_binding FROM ${S}.workflow_runs WHERE run_id = $1`, [seeded.ids.run2]);
        expect(orphan).toEqual({ identity: null, identity_binding: null });
    });
});

describe("CMS 0127: storage never supplies a binding (BC14)", () => {
    /** Insert one session in a transaction with the given writer requests; resolves to the stored row or the error. */
    async function insert(schema, sessionId, { parent = null, name, pin, owner, context } = {}) {
        const client = await getPool().connect();
        try {
            await client.query("BEGIN");
            if (name) await client.query("SELECT set_config('pilotswarm.identity_id', $1, true)", [`${name[0]}\x1f${name[1]}`]);
            if (pin) await client.query("SELECT set_config('pilotswarm.identity_binding', $1, true)", [`${pin[0]}\x1f${pin[1]}`]);
            if (owner) await client.query("SELECT set_config('pilotswarm.identity_request', $1, true)", [owner.join("\x1f")]);
            if (context) await client.query("SELECT set_config('pilotswarm.identity_bind_context', $1, true)", [`${sessionId}\x1f${JSON.stringify(context)}`]);
            await client.query(`INSERT INTO "${schema}".sessions (session_id, parent_session_id, identity, identity_binding, visibility) VALUES ($1, $2, 'smuggled', 'ambient', 'shared_read')`,
                [sessionId, parent]);
            await client.query("COMMIT");
            const { rows: [row] } = await getPool().query(
                `SELECT session_id, identity, identity_binding, identity_provider, identity_subject, root_session_id, visibility, identity_bind_context FROM "${schema}".sessions WHERE session_id = $1`, [sessionId]);
            return row;
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            return error;
        } finally {
            client.release();
        }
    }
    const count = async (schema, sessionId) => Number((await getPool().query(`SELECT count(*) FROM "${schema}".sessions WHERE session_id = $1`, [sessionId])).rows[0].count);

    it("B1-B8: a root without a valid name and built-in pin, or with an owner pair that does not match its pin, is refused with no row", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await runCmsMigrations(getPool(), schema);
        const cases = [
            ["no request at all", {}],
            ["a name without a pin", { name: ["default", "@"] }],
            ["a pin without a name", { pin: ["@", "ambient"] }],
            ["a custom provider key", { name: ["default", "@"], pin: ["@", `custom:${"a".repeat(64)}`] }],
            ["a legacy key", { name: ["default", "@"], pin: ["@", "legacy:ambient"] }],
            ["a sentinel name", { name: ["@legacy-default", "@"], pin: ["@", "ambient"] }],
            ["requests for another session", { name: ["default", "other"], pin: ["other", "ambient"] }],
            ["the broker pin without an owner", { name: ["as-me", "@"], pin: ["@", "owner-token-broker"] }],
            ["an owner with the ambient pin", { name: ["default", "@"], pin: ["@", "ambient"], owner: ["owner", "p", "s", "@"] }],
            ["an owner request in the old format", { name: ["as-me", "@"], pin: ["@", "owner-token-broker"], owner: ["user", "p", "s", "@"] }],
        ];
        for (const [label, requests] of cases) {
            const sid = `b-${tag()}`;
            const fill = (pair) => pair && pair.map((part) => (part === "@" ? sid : part));
            const result = await insert(schema, sid, { name: fill(requests.name), pin: fill(requests.pin), owner: fill(requests.owner) });
            expect(String(result?.message), label).toMatch(/^IDENTITY_BINDING_REQUIRED: root session \S+ has (no identity name|no provider pin|an owner binding that does not match its provider pin)$/);
            expect(await count(schema, sid), label).toBe(0);
        }
    });

    it("B9-B12: valid roots store exactly the requests; children inherit; nothing the INSERT supplies is trusted", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await runCmsMigrations(getPool(), schema);
        const root = `r-${tag()}`;
        expect(await insert(schema, root, { name: ["default", root], pin: [root, "ambient"], context: { surface: "portal", personSignedIn: true } })).toEqual({
            session_id: root, identity: "default", identity_binding: "ambient", identity_provider: null, identity_subject: null,
            root_session_id: null, visibility: "shared_read", identity_bind_context: { surface: "portal", personSignedIn: true },
        });
        const owned = `o-${tag()}`;
        expect(await insert(schema, owned, { name: ["as-me", owned], pin: [owned, "owner-token-broker"], owner: ["owner", "p", "alice", owned] })).toMatchObject({
            identity: "as-me", identity_binding: "owner-token-broker", identity_provider: "p", identity_subject: "alice", root_session_id: owned, visibility: "private",
        });
        const child = `c-${tag()}`;
        expect(await insert(schema, child, { parent: owned })).toMatchObject({
            identity: "as-me", identity_binding: "owner-token-broker", identity_provider: "p", identity_subject: "alice", root_session_id: owned, visibility: "private", identity_bind_context: null,
        });
        const plainChild = `pc-${tag()}`;
        expect(await insert(schema, plainChild, { parent: root })).toMatchObject({ identity: "default", identity_binding: "ambient", identity_provider: null });
        for (const [label, requests, message] of [
            ["another name", { name: ["cluster", "@"] }, /inherits identity default/],
            ["another pin", { pin: ["@", "owner-token-broker"] }, /inherits identity default/],
            ["an owner pair", { owner: ["owner", "p", "bob", "@"] }, /cannot be an owner-bound session under a parent that is not/],
        ]) {
            const sid = `x-${tag()}`;
            const fill = (pair) => pair && pair.map((part) => (part === "@" ? sid : part));
            const result = await insert(schema, sid, { parent: root, name: fill(requests.name), pin: fill(requests.pin), owner: fill(requests.owner) });
            expect(String(result?.message), label).toMatch(message);
            expect(await count(schema, sid), label).toBe(0);
        }
        const orphan = `m-${tag()}`;
        expect(String((await insert(schema, orphan, { parent: "missing-parent" }))?.message)).toMatch(/parent session of .* does not exist or was deleted/);

        // T8: a Workflow run copies its Workflow session's name, pin and owner pair at insert, whatever the insert
        // supplies; a run whose session row does not exist is refused and not written.
        const S = `"${schema}"`;
        const nosession = `nosession-${tag()}`;
        const run = async (wf) => {
            await getPool().query(`INSERT INTO ${S}.workflow_definitions (workflow_session_id, api_version, state, current_revision) VALUES ($1, 'pilotswarm.dev/v1', 'draft', 1)
                ON CONFLICT DO NOTHING`, [wf]);
            await getPool().query(`INSERT INTO ${S}.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, ir, ir_sha256, actor)
                VALUES ($1, 1, 'y', 'yh', true, '[]', '{}', 'ih', '{}') ON CONFLICT DO NOTHING`, [wf]);
            await getPool().query(`INSERT INTO ${S}.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, status, start_operation_id,
                    identity, identity_binding, identity_provider, identity_subject)
                VALUES ($1, $1, 'live', 1, 'yh', 'ih', '{}', $2, 'running', $3, 'smuggled', 'ambient', NULL, NULL)`, [wf, `c-${wf}`, `op-${wf}`]);
        };
        await run(owned);
        expect(String((await caught(() => run(nosession)))?.message)).toMatch(/^IDENTITY_BINDING_REQUIRED: the Workflow session of run \S+ has no valid provider pin$/);
        const { rows: runs } = await getPool().query(`SELECT run_id, identity, identity_binding, identity_provider, identity_subject FROM ${S}.workflow_runs ORDER BY run_id`);
        expect(runs).toEqual([{ run_id: owned, identity: "as-me", identity_binding: "owner-token-broker", identity_provider: "p", identity_subject: "alice" }]);
        // T8/T9: a run's and a session's pair never change.
        expect(String((await caught(() => getPool().query(`UPDATE ${S}.workflow_runs SET identity_binding = 'ambient' WHERE run_id = $1`, [owned])))?.message))
            .toMatch(/^IDENTITY_SESSION_IMMUTABLE: the provider binding of a Workflow run cannot change/);
        expect(String((await caught(() => getPool().query(`UPDATE ${S}.sessions SET identity = 'default' WHERE session_id = $1`, [owned])))?.message))
            .toMatch(/^IDENTITY_SESSION_IMMUTABLE: the identity of session/);
    });

    it("T12: a child needs a live parent: a missing or deleted parent (procedure and direct insert) writes nothing; a denied root has no child; delete and child insert serialize", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await runCmsMigrations(getPool(), schema);
        const S = `"${schema}"`;
        const createSql = `SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL, NULL, NULL)`;
        const present = async (ids) => (await getPool().query(`SELECT session_id FROM ${S}.sessions WHERE session_id = ANY($1) ORDER BY 1`, [ids])).rows.map((r) => r.session_id);
        const owners = async (ids) => Number((await getPool().query(`SELECT count(*) FROM ${S}.session_owners WHERE session_id = ANY($1)`, [ids])).rows[0].count);
        const t = tag();
        const id = (name) => `${t}-${name}`;

        // A child whose parent does not exist is refused: it never becomes an unchecked root.
        expect(String((await caught(() => getPool().query(createSql, [id("orphan"), id("no-such-parent")])))?.message))
            .toMatch(/^IDENTITY_SESSION_DENIED: the parent session of \S+ does not exist or was deleted$/);
        // A deleted parent is refused through the create procedure and through a direct insert.
        await asRoot(id("doomed"), createSql, [id("doomed"), null]);
        await getPool().query(`UPDATE ${S}.sessions SET deleted_at = now() WHERE session_id = $1`, [id("doomed")]);
        expect(String((await caught(() => getPool().query(createSql, [id("late-child"), id("doomed")])))?.message)).toMatch(/PARENT_DELETED|IDENTITY_SESSION_DENIED/);
        expect(String((await caught(() => getPool().query(`INSERT INTO ${S}.sessions (session_id, parent_session_id) VALUES ($1, $2)`, [id("raw-child"), id("doomed")])))?.message))
            .toMatch(/^IDENTITY_SESSION_DENIED: the parent session of \S+ does not exist or was deleted$/);
        // No child after a denial: a refused root leaves no row, so a child naming it has no parent.
        expect(String((await caught(() => getPool().query(createSql, [id("denied"), null])))?.message)).toMatch(/^IDENTITY_BINDING_REQUIRED: root session \S+ has no identity name$/);
        expect(String((await caught(() => getPool().query(createSql, [id("after-denial"), id("denied")])))?.message))
            .toMatch(/^IDENTITY_SESSION_DENIED: the parent session of \S+ does not exist or was deleted$/);
        const refused = ["orphan", "late-child", "raw-child", "denied", "after-denial"].map(id);
        expect(await present(refused)).toEqual([]);
        expect(await owners(refused)).toBe(0);

        // Racing, child first: a delete waits on the child's insert (the trigger holds the parent FOR SHARE), so the
        // delete commits after the child and sees it.
        await asRoot(id("live"), createSql, [id("live"), null]);
        const racer = await getPool().connect();
        try {
            await racer.query("BEGIN");
            await racer.query(createSql, [id("race-child"), id("live")]);
            const deleting = getPool().query(`UPDATE ${S}.sessions SET deleted_at = now() WHERE session_id = $1 RETURNING 1`, [id("live")]);
            const early = await Promise.race([deleting.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), 300))]);
            expect(early).toBe("waiting");
            await racer.query("COMMIT");
            await deleting;
        } finally { racer.release(); }
        expect(await present([id("race-child")])).toEqual([id("race-child")]);
        // Racing, delete first: a child insert waits on the uncommitted delete and is refused once it commits.
        await asRoot(id("live2"), createSql, [id("live2"), null]);
        const deleter = await getPool().connect();
        try {
            await deleter.query("BEGIN");
            await deleter.query(`UPDATE ${S}.sessions SET deleted_at = now() WHERE session_id = $1`, [id("live2")]);
            const creating = getPool().query(createSql, [id("late-race"), id("live2")]).then(() => null, (error) => error);
            const early = await Promise.race([creating.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), 300))]);
            expect(early).toBe("waiting");
            await deleter.query("COMMIT");
            expect(String((await creating)?.message)).toMatch(/PARENT_DELETED|IDENTITY_SESSION_DENIED/);
        } finally { deleter.release(); }
        expect(await present([id("late-race")])).toEqual([]);
    });

    it("T2/T7/T11: old writers' procedures write nothing; a row without a valid pair has no children or runs; nothing is queued", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await runCmsMigrations(getPool(), schema);
        const S = `"${schema}"`;
        const counts = async () => (await getPool().query(`SELECT (SELECT count(*) FROM ${S}.sessions)::int AS sessions, (SELECT count(*) FROM ${S}.session_owners)::int AS owners,
            (SELECT count(*) FROM ${S}.workflow_outbox)::int AS outbox, (SELECT count(*) FROM ${S}.session_events)::int AS events,
            (SELECT count(*) FROM ${S}.workflow_runs)::int AS runs`)).rows[0];
        const before = await counts();
        // T2 / R7: main's procedures called the way an old writer calls them (no requests), in one transaction with the owner.
        for (const sql of [
            `SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, NULL)`,
            `SELECT ${S}.cms_create_workflow_session($1, NULL, '{}'::jsonb)`,
        ]) {
            const sid = `old-${tag()}`;
            const client = await getPool().connect();
            try {
                await client.query("BEGIN");
                const error = await caught(async () => {
                    await client.query(sql, [sid]);
                    await client.query(`SELECT ${S}.cms_set_session_owner($1, 'p', 'alice', NULL, NULL)`, [sid]);
                });
                expect(String(error?.message), sql).toMatch(/^IDENTITY_BINDING_REQUIRED: root session \S+ has no identity name$/);
            } finally {
                await client.query("ROLLBACK").catch(() => {});
                client.release();
            }
        }
        expect(await counts()).toEqual(before);

        // T7: a row whose pair is missing (only possible with the checks lifted, as a broken restore would leave it).
        const broken = `broken-${tag()}`;
        expect(await insert(schema, broken, { name: ["default", broken], pin: [broken, "ambient"] })).toMatchObject({ identity: "default" });
        await getPool().query(`ALTER TABLE ${S}.sessions DISABLE TRIGGER USER`);
        await getPool().query(`ALTER TABLE ${S}.sessions DROP CONSTRAINT sessions_identity_binding_check, DROP CONSTRAINT sessions_identity_owner_check,
            ALTER COLUMN identity_binding DROP NOT NULL`);
        await getPool().query(`UPDATE ${S}.sessions SET identity_binding = NULL WHERE session_id = $1`, [broken]);
        await getPool().query(`ALTER TABLE ${S}.sessions ENABLE TRIGGER USER`);
        const mid = await counts();
        const child = `bc-${tag()}`;
        expect(String((await insert(schema, child, { parent: broken }))?.message)).toMatch(/^IDENTITY_BINDING_REQUIRED: the parent of \S+ has no valid provider pin$/);
        for (const pin of ["legacy:ambient", `custom:${"a".repeat(64)}`]) {
            await getPool().query(`ALTER TABLE ${S}.sessions DISABLE TRIGGER USER`);
            await getPool().query(`UPDATE ${S}.sessions SET identity_binding = $2 WHERE session_id = $1`, [broken, pin]);
            await getPool().query(`ALTER TABLE ${S}.sessions ENABLE TRIGGER USER`);
            expect(String((await insert(schema, `bc-${tag()}`, { parent: broken }))?.message), pin).toMatch(/^IDENTITY_BINDING_REQUIRED: the parent of \S+ has no valid provider pin$/);
        }
        await getPool().query(`INSERT INTO ${S}.workflow_definitions (workflow_session_id, api_version, state, current_revision) VALUES ($1, 'pilotswarm.dev/v1', 'draft', 1)`, [broken]);
        await getPool().query(`INSERT INTO ${S}.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, ir, ir_sha256, actor)
            VALUES ($1, 1, 'y', 'yh', true, '[]', '{}', 'ih', '{}')`, [broken]);
        expect(String((await caught(() => getPool().query(`INSERT INTO ${S}.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, status, start_operation_id)
            VALUES ($1, $1, 'live', 1, 'yh', 'ih', '{}', $2, 'running', $3)`, [broken, `c-${broken}`, `op-${broken}`])))?.message))
            .toMatch(/^IDENTITY_BINDING_REQUIRED: the Workflow session of run \S+ has no valid provider pin$/);
        // T11: nothing was written or queued by any refusal.
        expect(await counts()).toEqual(mid);
    });
});

/**
 * Security (03:38Z): the upgrade and a fresh install widen nothing. On main 0125 there is no identity: every session
 * behaves as today's default (the ambient default identity, no owner principal, sharing allowed, no Run-as-me tool policy,
 * no owner token). After the upgrade every migrated root, child, grandchild, Workflow session and Workflow run has exactly
 * the effective identity, features, sharing, interaction and tool decisions of a fresh install's default root, and every access
 * answer of the same tree shape is the same on both. Per-identity features (3c) and tool declarations (3a-2) join this
 * comparison when they are in the base: 3c's per-identity features are compared here; 3a-2's tool declarations join on
 * replay.
 */
describe("CMS 0127: the upgrade and a fresh install widen nothing (Security 03:38Z)", () => {
    const ROLES = ["r1", "c1", "g1", "r2", "r3", "r4", "sys", "w1"];
    const TOOLS = [...COPILOT_CLI_BUILTIN_TOOL_NAMES];

    /** What a session may do, decided from its stored identity the way the runtime decides it. */
    async function effective(catalog, sid, other) {
        const ident = await catalog.getSessionIdentity(sid);
        const bound = boundSessionIdentity(ident);
        const party = interactionParty(ident, sid);
        const otherParty = interactionParty(await catalog.getSessionIdentity(other), other);
        return {
            identity: bound?.id ?? null,
            providerKind: bound?.providerKind ?? null,
            ownerBound: sessionIsOwnerBound(ident),
            mode: ident?.mode ?? null,
            principal: ident?.provider || ident?.subject ? { provider: ident.provider, subject: ident.subject } : null,
            sharing: identitySharingFor(ident?.identity ?? null, ident?.mode ?? null, ident?.binding ?? null),
            ownerToken: ownerTokenPathPermits(party, party),
            features: bound ? { ...bound.features } : { ...RESTRICTIVE_IDENTITY_FEATURES },
            interactions: Object.fromEntries(INTERACTION_KINDS.map((kind) =>
                [kind, [interactionAllowed(party, otherParty, kind), interactionAllowed(otherParty, party, kind)]])),
            tools: Object.fromEntries(TOOLS.map((name) => {
                const r = evaluateToolIdentity({ binding: cliBuiltinIdentityBinding(name), callerIdentityId: bound?.id ?? null, tool: name });
                return [name, r.ok ? `run-as:${r.runAsIdentityId}` : r.code];
            })),
        };
    }
    async function runEffective(schema, runId) {
        const { rows: [run] } = await getPool().query(`SELECT identity, identity_binding, identity_provider, identity_subject FROM "${schema}".workflow_runs WHERE run_id = $1`, [runId]);
        const bound = boundSessionIdentity({ identity: run.identity, binding: run.identity_binding });
        return { identity: bound?.id ?? null, ownerBound: bound?.ownerBound ?? null, principal: run.identity_provider ?? run.identity_subject ?? null,
            features: bound ? { ...bound.features } : { ...RESTRICTIVE_IDENTITY_FEATURES } };
    }
    /** The access answers of one seeded tree, keyed by role instead of id. */
    async function accessByRole(schema, seeded) {
        const snap = await snapshot(schema, seeded);
        const role = Object.fromEntries(Object.entries(seeded.ids).map(([k, v]) => [v, k]));
        const r = (sid) => role[sid] ?? sid;
        const out = {};
        for (const [who, v] of Object.entries(snap.viewers)) {
            out[who] = {
                access: Object.fromEntries(Object.entries(v.access).map(([sid, rows]) => [r(sid), rows.map((a) =>
                    ({ owner: a.viewer_is_owner, share: a.viewer_share_access, visibility: a.visibility, root: r(a.root_session_id) }))])),
                visible: v.visible.map(r).sort(), list: v.list.map(r).sort(),
                groups: v.groups.map((g) => ({ ...g, group_id: r(g.group_id) })),
                groupSessions: v.groupSessions.map(r).sort(), groupBSessions: v.groupBSessions.map(r).sort(),
            };
        }
        return out;
    }

    it("W1: every migrated session, child and run has exactly a fresh default root's effective identity, sharing, interactions and tools; access answers match a fresh install", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const mainSchema = await newSchema();
        await migrateMain(mainSchema);
        const migrated = await seedMain(mainSchema);
        const mainAccess = await accessByRole(mainSchema, migrated);
        await upgrade(mainSchema);
        const upgraded = await catalogFor(mainSchema);
        const freshSchema = (await freshStore()).cms;
        const freshCatalog = await catalogFor(freshSchema);
        try {
            await upgraded.initialize();
            await freshCatalog.initialize();
            const fresh = await seedMain(freshSchema, { fresh: true });

            // Today's default, decided once on the fresh install's default root.
            const today = await effective(freshCatalog, fresh.ids.r1, fresh.ids.r4);
            expect(today).toMatchObject({ identity: "default", providerKind: "ambient", ownerBound: false, mode: "default", principal: null,
                sharing: "allowed", ownerToken: false });
            // Today's regular sessions' features (3c: the implicit default keeps them, canvas scripts included).
            expect(today.features).toEqual({ workflows: true, canvas: true, canvasScripts: true, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on" });
            expect(Object.values(today.tools).every((v) => v === "run-as:default")).toBe(true);

            for (const r of ROLES) {
                expect(await effective(upgraded, migrated.ids[r], migrated.ids.r4), `migrated ${r}`).toEqual(today);
                expect(await effective(freshCatalog, fresh.ids[r], fresh.ids.r4), `fresh ${r}`).toEqual(today);
            }
            const runToday = { identity: "default", ownerBound: false, principal: null, features: today.features };
            expect(await runEffective(mainSchema, migrated.ids.run1)).toEqual(runToday);
            expect(await runEffective(freshSchema, fresh.ids.run1)).toEqual(runToday);
            // The run whose session is gone gains nothing: it resolves to no identity and no feature.
            expect(await runEffective(mainSchema, migrated.ids.run2)).toEqual({ identity: null, ownerBound: null, principal: null, features: { ...RESTRICTIVE_IDENTITY_FEATURES } });

            // Session permissions: the same tree shape answers the same for owner, shared-to and unrelated users, before
            // the upgrade, after it, and on a fresh install.
            expect(await accessByRole(mainSchema, migrated)).toEqual(mainAccess);
            expect(await accessByRole(freshSchema, fresh)).toEqual(mainAccess);

            // Nothing registered as an identity grant: no sharing row widens the default, no token, eligibility or tool call row.
            for (const schema of [mainSchema, freshSchema]) {
                const S = `"${schema}"`;
                const { rows: [n] } = await getPool().query(`SELECT (SELECT count(*) FROM ${S}.identity_tokens)::int AS tokens,
                    (SELECT count(*) FROM ${S}.identity_token_requests)::int AS requests, (SELECT count(*) FROM ${S}.identity_eligibility)::int AS eligibility,
                    (SELECT count(*) FROM ${S}.identity_tool_calls)::int AS calls`);
                expect(n, schema).toEqual({ tokens: 0, requests: 0, eligibility: 0, calls: 0 });
            }
        } finally {
            await upgraded.close();
            await freshCatalog.close();
        }
    });

    it("W2: with an owner-bound and another ambient identity also configured, migrated rows still get only the default's decisions", { timeout: TIMEOUT }, async () => {
        sealWith([DEFAULT, CLUSTER, AS_ME]);
        const schema = await newSchema();
        await migrateMain(schema);
        const seeded = await seedMain(schema);
        await upgrade(schema);
        const catalog = await catalogFor(schema);
        try {
            await catalog.initialize();
            const rows = [];
            for (const r of ROLES) rows.push(await effective(catalog, seeded.ids[r], seeded.ids.r4));
            for (const e of rows) {
                expect(e).toMatchObject({ identity: "default", providerKind: "ambient", ownerBound: false, mode: "default", principal: null, sharing: "allowed", ownerToken: false });
                // The configured default's features (an explicit registration: canvas scripts need an explicit true).
                expect(e.features).toEqual({ ...identityRegistry().get("default").features });
                // A CLI built-in runs as the default identity, never as as-me or cluster.
                expect(Object.values(e.tools).every((v) => v === "run-as:default")).toBe(true);
            }
            expect(new Set(rows.map((e) => JSON.stringify(e))).size).toBe(1);
            const { rows: stored } = await getPool().query(`SELECT DISTINCT identity, identity_binding, identity_provider FROM "${schema}".sessions`);
            expect(plain(stored)).toEqual([{ identity: "default", identity_binding: "ambient", identity_provider: null }]);
        } finally {
            await catalog.close();
        }
    });

    it("W3: a PR-era schema is refused before any change: no row gains an identity, access or grant", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const schema = await newSchema();
        await migrateMain(schema);
        const seeded = await seedMain(schema);
        // An interim build used numbers that main uses now (0115), and one after them (0126).
        await getPool().query(`UPDATE "${schema}".schema_migrations SET name = 'logical_identities' WHERE version = '0115'`);
        await getPool().query(`INSERT INTO "${schema}".schema_migrations (version, name) VALUES ('0126', 'identity_sessions')`);
        const before = await snapshot(schema, seeded);
        // Runtime refuses the unknown history; the explicit migration refuses it as an interim build's.
        const catalog = await catalogFor(schema);
        const refused = await caught(() => catalog.initialize());
        await catalog.close();
        expect(refused?.code).toBe("STORE_HISTORY_INVALID");
        const error = await caught(() => upgrade(schema));
        expect(error?.code).toBe("IDENTITY_SCHEMA_HISTORY_MIXED");
        expect(await snapshot(schema, seeded)).toEqual(before);
        expect(await readerFloor(schema)).toBeNull();
        expect(await columns(schema, "sessions")).not.toContain("identity");
        expect(await columns(schema, "workflow_runs")).not.toContain("identity");
    });
});

/**
 * Security correction (b): the effective authority a session had before identities is the ceiling for every migrated
 * row, under differing configurations of the same name and pin ("default", "ambient"). The ceiling is PRIOR
 * (fixtures/main-0125-prior-authority.json): frozen by hand from main d96843fa8's source, per seeded role, for every
 * feature, session-policy value, CLI built-in, declared tool, MCP method and spawn_agent - including main's denials (a
 * system session, a Workflow session, a child at the nesting limit, a restricted child and a Workflow agent-step child).
 * It reads no constant of this build. A migrated row's decision is the identity layer's (decided from its stored
 * identity, as the runtime decides it) AND the mechanism main used for each denial, read from the migrated store with
 * this build's own readers (is_system, session_kind, the nesting level from the lineage, creation_config.toolCeiling,
 * the agent state's tool limit); those mechanism inputs must be unchanged by the upgrade. A prior denial stays a denial;
 * a prior allow stays an allow or narrows. A configuration that could give the default more (a declared tool or MCP
 * method visible to it that runs as an owner-bound identity) stops the upgrade unchanged (W5).
 */
describe("CMS 0127: the upgrade never widens a session's prior authority, whatever the default's configuration", () => {
    const ROLES = ["r1", "c1", "g1", "r2", "r3", "r4", "sys", "w1"];
    const PRIOR_ROLES = Object.keys(PRIOR.roles);
    const DECLARED = ["tool:upgm-inherit", "tool:upgm-cluster", "tool:upgm-asme-only"];
    // A narrower value for each feature and session key that main had, written here (not this build's constants). Main had
    // no skills or agents key (PRIOR records null for both): those are checked against this build's own schema only.
    const NARROW = { workflows: false, canvas: false, canvasScripts: false, canvasActions: false, canvasKv: false, canvasApps: false, facts: "off",
        nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false, workflowBinding: false };
    const narrower = (key, value) => Object.hasOwn(NARROW, key) && NARROW[key] === value;
    // This build's values for the two keys main did not have: the regular value and the restricted one (identity-registry.ts).
    const OWN_SCHEMA = { skills: ["any", "byName"], agents: ["any", "eligible"] };
    const LIMIT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: upgm-limited, version: "1.0.0" }
initial: review
states:
  review:
    type: agent
    invoke: { prompt: "Review it." }
    timeoutSeconds: 3600
    tools: [read_facts]
    transition: { next: { accepted: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

    /**
     * The main-era rows PRIOR adds to seedMain's, written as main wrote them: a restricted child of r1 (its spawn ceiling in
     * creation_config, main client.ts:343-347) and a Workflow whose live run's agent state (tools [read_facts]) admitted a
     * child session (a published revision, a run, the state's visit and its invocation row).
     */
    async function seedPriorKinds(schema, seeded) {
        const S = `"${schema}"`;
        const q = (sql, args) => getPool().query(sql, args);
        const t = tag();
        const ids = { ...seeded.ids, cR: `${t}-cR`, w3: `${t}-w3`, wA: `${t}-wA`, run3: `${t}-run3`, visit: `${t}-visit` };
        await q(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL, NULL, NULL)`, [ids.cR, ids.r1]);
        await q(`SELECT ${S}.cms_inherit_session_owner($1, $2)`, [ids.cR, ids.r1]);
        await q(`UPDATE ${S}.sessions SET creation_config = $2::jsonb WHERE session_id = $1`,
            [ids.cR, JSON.stringify({ toolNames: ["read_facts"], toolCeiling: ["read_facts"], bootstrapNestingLevel: 1 })]);
        await q(`SELECT ${S}.cms_create_workflow_session($1, $2, '{}'::jsonb)`, [ids.w3, ids.r1]);
        await q(`SELECT ${S}.cms_inherit_session_owner($1, $2)`, [ids.w3, ids.r1]);
        const compiled = compileWorkflow(LIMIT_YAML);
        expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
        const irText = JSON.stringify(compiled.ir);
        const irSha = createHash("sha256").update(irText).digest("hex");
        await q(`INSERT INTO ${S}.workflow_definitions (workflow_session_id, api_version, state, current_revision, published_revision, published_yaml_sha256, published_ir_sha256)
                 VALUES ($1, 'pilotswarm.dev/v1', 'published', 1, 1, $2, $3)`, [ids.w3, compiled.yamlSha256, irSha]);
        await q(`INSERT INTO ${S}.workflow_revisions (workflow_session_id, revision, yaml, yaml_sha256, valid, diagnostics, ir, ir_sha256, actor)
                 VALUES ($1, 1, $2, $3, true, '[]', $4, $5, '{}')`, [ids.w3, LIMIT_YAML, compiled.yamlSha256, irText, irSha]);
        await q(`INSERT INTO ${S}.workflow_runs (run_id, workflow_session_id, mode, revision, yaml_sha256, ir_sha256, inputs, controller_instance_id, status, start_operation_id)
                 VALUES ($1, $2, 'live', 1, $3, $4, '{}', $5, 'running', $6)`, [ids.run3, ids.w3, compiled.yamlSha256, irSha, `session-${ids.run3}`, `op-${ids.run3}`]);
        await q(`INSERT INTO ${S}.workflow_node_executions (node_execution_id, run_id, scope_id, node_id, ordinal, node_type, input, input_sha256, state)
                 VALUES ($1, $2, 'root', 'review', 1, 'agent', 'null', $3, 'pending')`, [ids.visit, ids.run3, createHash("sha256").update("null").digest("hex")]);
        await q(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL, NULL, NULL)`, [ids.wA, ids.w3]);
        await q(`SELECT ${S}.cms_inherit_session_owner($1, $2)`, [ids.wA, ids.w3]);
        await q(`INSERT INTO ${S}.workflow_agent_invocations (node_execution_id, run_id, workflow_session_id, child_session_id, controlling_session_id, task, outcomes, deadline_at, created_at)
                 VALUES ($1, $2, $3, $4, $5, 'Review it.', '["accepted"]', now() + interval '1 hour', now())`, [ids.visit, ids.run3, ids.w3, ids.wA, ids.r1]);
        return ids;
    }

    /** The stored inputs of main's denials, by role: they must not change in the upgrade. */
    async function mechanismInputs(schema, ids) {
        const S = `"${schema}"`;
        const role = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
        const r = (v) => role[v] ?? v;
        const { rows: sessions } = await getPool().query(`SELECT session_id, parent_session_id, is_system, session_kind, creation_config::text AS creation_config
                                                              FROM ${S}.sessions ORDER BY session_id`);
        const { rows: revisions } = await getPool().query(`SELECT workflow_session_id, revision, ir, ir_sha256 FROM ${S}.workflow_revisions ORDER BY 1, 2`);
        const { rows: visits } = await getPool().query(`SELECT node_execution_id, run_id, node_id, node_type, state FROM ${S}.workflow_node_executions ORDER BY 1`);
        const { rows: invocations } = await getPool().query(`SELECT node_execution_id, run_id, workflow_session_id, child_session_id FROM ${S}.workflow_agent_invocations ORDER BY 1`);
        return plain({
            sessions: sessions.map((s) => ({ ...s, session_id: r(s.session_id), parent_session_id: r(s.parent_session_id) })),
            revisions: revisions.map((v) => ({ ...v, workflow_session_id: r(v.workflow_session_id) })),
            visits: visits.map((v) => ({ ...v, node_execution_id: r(v.node_execution_id), run_id: r(v.run_id) })),
            invocations: invocations.map((v) => ({ node_execution_id: r(v.node_execution_id), run_id: r(v.run_id),
                workflow_session_id: r(v.workflow_session_id), child_session_id: r(v.child_session_id) })),
        });
    }

    /**
     * The mechanisms main used for its denials, read from the migrated store with this build's readers. Each is still
     * enforced by this build (system: session-manager.ts nativeEnabled !isSystem and the Workflow-parent check; Workflow
     * session: the Workflow tool session's excluded task, no skills, custom agents or file hooks, and canvas-operations'
     * workflowHasNoCanvas; nesting: agents.ts and session-proxy.ts spawnNesting; limits: workflowToolLimit).
     */
    async function mechanisms(catalog, store, schema, sid) {
        const { rows: [row] } = await getPool().query(`SELECT is_system, session_kind FROM "${schema}".sessions WHERE session_id = $1`, [sid]);
        const lineage = await store.readWorkflowLineage(sid);
        const ceiling = (await catalog.getSessionCreationConfig(sid))?.toolCeiling ?? null;
        const agentLimit = lineage?.agentRoot ? await store.readAgentToolLimit(lineage.agentRoot.nodeExecutionId) : null;
        const limits = [ceiling, agentLimit].filter(Array.isArray);
        return { isSystem: row.is_system === true, isWorkflow: row.session_kind === "workflow", level: lineage?.level ?? null,
            limit: limits.length ? limits.reduce((a, b) => a.filter((name) => b.includes(name))) : null };
    }

    /** The decision a migrated session gets: the identity layer's AND each mechanism main used. */
    function combined(a, m) {
        const features = { ...a.features };
        const session = { ...a.session };
        const tools = { ...a.tools, "tool:spawn_agent": "run-as:session" };
        const deny = (item) => {
            if (item in features) features[item] = NARROW[item];
            else if (item in session) session[item] = NARROW[item];
            else tools[item] = "denied:mechanism";
        };
        if (m.isSystem) ["builtin:task", "nativeSubagents", "customAgents", "workflowBinding"].forEach(deny);
        if (m.isWorkflow) ["builtin:task", "canvas", "canvasScripts", "canvasActions", "canvasKv", "canvasApps", "customAgents", "fileHooks", "nativeSubagents"].forEach(deny);
        if (m.level !== null && m.level >= 2) deny("tool:spawn_agent");
        if (m.limit) {
            const kept = new Set(m.limit.map((name) => PRIOR.featureOfTool[name]).filter(Boolean));
            for (const key of Object.keys(features)) if (!kept.has(key)) deny(key);
            for (const item of Object.keys(tools)) {
                const name = item.replace(/^(builtin|tool):/, "");
                if (!m.limit.includes(name)) deny(item);
            }
            if (!m.limit.includes("task")) deny("nativeSubagents");
        }
        return { features, session, tools };
    }

    /** The effective authority of one stored session, decided as the runtime decides it. */
    async function authority(catalog, sid) {
        const ident = await catalog.getSessionIdentity(sid);
        const bound = boundSessionIdentity(ident);
        const party = interactionParty(ident, sid);
        const decide = (row, tool) => {
            const r = evaluateToolIdentity({ binding: row, callerIdentityId: bound?.id ?? null, tool });
            return r.ok ? `run-as:${r.runAsIdentityId}` : r.code;
        };
        return {
            identity: bound?.id ?? null, pin: ident?.binding ?? null, principal: ident?.provider ?? ident?.subject ?? null,
            ownerToken: ownerTokenPathPermits(party, party),
            features: bound ? { ...bound.features } : null,
            session: bound ? { ...bound.session } : null,
            tools: {
                ...Object.fromEntries(COPILOT_CLI_BUILTIN_TOOL_NAMES.map((name) => [`builtin:${name}`, decide(cliBuiltinIdentityBinding(name), name)])),
                ...Object.fromEntries(DECLARED.map((binding) => [binding, decide(toolIdentityDeclaration(binding), binding)])),
                "mcp:upgm-srv/m": decide(mcpToolIdentityDeclaration("upgm-srv", "m"), "m"),
            },
        };
    }
    /** The identity layer binds the default ambient identity with no owner credential; a tool runs, if at all, as an ambient identity. */
    function expectAmbient(a, label) {
        expect(a.identity, label).toBe("default");
        expect(a.pin, label).toBe("ambient");
        expect(a.principal, label).toBeNull();
        expect(a.ownerToken, label).toBe(false);
        for (const [binding, decision] of Object.entries(a.tools)) {
            if (!decision.startsWith("run-as:")) continue;
            const target = identityRegistry().get(decision.slice("run-as:".length));
            expect({ ownerBound: target?.ownerBound, providerKind: target?.providerKind }, `${label} ${binding}`).toEqual({ ownerBound: false, providerKind: "ambient" });
        }
    }
    /**
     * Every PRIOR denial is a denial; every PRIOR allow is the prior value or narrower. Every PRIOR item is decided. A session
     * key main did not have (null in PRIOR) must hold a value of this build's own schema; it is not ranked against main.
     */
    function expectWithinPrior(c, prior, label) {
        for (const [key, value] of Object.entries(prior.features)) {
            if (narrower(key, value)) expect(narrower(key, c.features[key]), `${label} feature ${key} was denied on main`).toBe(true);
            else expect([value, NARROW[key]], `${label} feature ${key}`).toContain(c.features[key]);
        }
        for (const [key, value] of Object.entries(prior.session)) {
            if (value === null) expect(OWN_SCHEMA[key], `${label} session ${key} (no main value) is a value of this build's schema`).toContain(c.session[key]);
            else if (narrower(key, value)) expect(narrower(key, c.session[key]), `${label} session ${key} was denied on main`).toBe(true);
            else expect([value, NARROW[key]], `${label} session ${key}`).toContain(c.session[key]);
        }
        for (const [item, value] of Object.entries(prior.tools)) {
            expect(Object.hasOwn(c.tools, item), `${label} ${item} is decided`).toBe(true);
            if (value === "deny") expect(c.tools[item].startsWith("run-as:"), `${label} ${item} was denied on main: ${c.tools[item]}`).toBe(false);
        }
    }

    it("W4: PRIOR names exactly this build's CLI built-ins, every seeded role, and every feature and session key", () => {
        expect([...PRIOR.builtins].sort()).toEqual([...COPILOT_CLI_BUILTIN_TOOL_NAMES].sort());
        for (const [role, prior] of Object.entries(PRIOR.roles)) {
            expect(Object.keys(prior.features).sort(), role).toEqual(Object.keys(PRIOR_SESSION_FEATURES).sort());
            expect(Object.keys(prior.session).sort(), role).toEqual(Object.keys(REGULAR_SESSION_POLICY).sort());
            expect(Object.keys(prior.tools).sort(), role).toEqual([...PRIOR.builtins.map((b) => `builtin:${b}`), ...DECLARED, "mcp:upgm-srv/m", "tool:spawn_agent"].sort());
        }
        expect(PRIOR_ROLES.sort()).toEqual([...ROLES, "cR", "wA"].sort());
        // The two keys main did not have: null in every role, and OWN_SCHEMA is exactly what this build's registration admits.
        for (const prior of Object.values(PRIOR.roles)) expect({ skills: prior.session.skills, agents: prior.session.agents }).toEqual({ skills: null, agents: null });
        for (const [key, values] of Object.entries(OWN_SCHEMA)) {
            for (const value of values) {
                sealWith([{ ...DEFAULT, policy: { session: { ...REGULAR_SESSION_POLICY, [key]: value } } }]);
                expect(identityRegistry().get("default")?.session?.[key], `${key}=${value} is admitted`).toBe(value);
            }
            for (const value of ["none", "all", null]) {
                const error = (() => { try { sealWith([{ ...DEFAULT, policy: { session: { ...REGULAR_SESSION_POLICY, [key]: value } } }]); return null; } catch (e) { return e; } })();
                expect(String(error?.message), `${key}=${value}`).toMatch(/policy\.session has a value of the wrong type or outside its allowed values/);
            }
        }
        resetIdentityRegistryForTests();
    });

    const CONFIGS = [
        ["no configuration (the implicit default)", () => sealImplicit()],
        ["an explicit ambient default (canvas scripts off)", () => sealWith([DEFAULT])],
        ["a default with a declared, narrower session policy", () => sealWith([{ ...DEFAULT, policy: { session: { ...LEGACY_RESTRICTED_SESSION_POLICY } } }])],
        ["a default next to an ambient and an owner-bound identity, with tools and an MCP method declared", () => {
            sealWith([DEFAULT, CLUSTER, AS_ME]);
            declareToolIdentity("tool:upgm-inherit", { runAs: "inherit", visibleTo: ["default"] });
            declareToolIdentity("tool:upgm-cluster", { runAs: "cluster", visibleTo: ["default", "cluster"] });
            declareToolIdentity("tool:upgm-asme-only", { runAs: "as-me", visibleTo: ["as-me"] });
            declareMcpToolIdentities("upgm-srv", { tools: { m: { runAs: "inherit" } } });
        }],
    ];
    for (const [label, configure] of CONFIGS) {
        it(`W4: ${label}: every migrated session, child and run keeps main's denials and is at most its prior authority, and equals a fresh default root`, { timeout: TIMEOUT }, async () => {
            configure();
            const schema = await newSchema();
            await migrateMain(schema);
            const migrated = await seedMain(schema);
            const ids = await seedPriorKinds(schema, migrated);
            const inputsBefore = await mechanismInputs(schema, ids);
            await upgrade(schema);
            expect(await mechanismInputs(schema, ids), `${label}: the upgrade keeps every stored input of main's denials`).toEqual(inputsBefore);
            const catalog = await catalogFor(schema);
            const store = new WorkflowStore(getPool(), schema);
            try {
                await catalog.initialize();
                const freshRoot = `fresh-${tag()}`;
                await catalog.createSession(freshRoot, { owner: ALICE, identityId: "default", identityPin: "ambient" });
                const fresh = await authority(catalog, freshRoot);
                expectAmbient(fresh, `${label}: fresh root`);
                expectWithinPrior(combined(fresh, await mechanisms(catalog, store, schema, freshRoot)), PRIOR.roles.r1, `${label}: fresh root`);
                for (const role of PRIOR_ROLES) {
                    const a = await authority(catalog, ids[role]);
                    expectAmbient(a, `${label}: migrated ${role}`);
                    expect(a, `${label}: migrated ${role} equals a fresh default root`).toEqual(fresh);
                    const m = await mechanisms(catalog, store, schema, ids[role]);
                    expectWithinPrior(combined(a, m), PRIOR.roles[role], `${label}: migrated ${role} (${PRIOR.roles[role].kind})`);
                }
                for (const run of [migrated.ids.run1, ids.run3]) {
                    const { rows: [stored] } = await getPool().query(`SELECT identity, identity_binding, identity_provider FROM "${schema}".workflow_runs WHERE run_id = $1`, [run]);
                    expect(stored, `${label}: run`).toEqual({ identity: "default", identity_binding: "ambient", identity_provider: null });
                }
            } finally {
                await catalog.close();
            }
        });
    }

    const WIDER = [
        ["a deployment tool", () => declareToolIdentity("tool:upgm-as-owner", { runAs: "as-me", visibleTo: ["default", "as-me"] }), /can call tool:upgm-as-owner as as-me/],
        ["an MCP method", () => declareMcpToolIdentities("upgm-srv2", { tools: { m: { runAs: "as-me" } } }), /can call mcp:upgm-srv2\/m as as-me/],
    ];
    for (const [label, declare] of WIDER) {
        it(`W5: ${label} visible to the default that runs as an owner-bound identity stops the upgrade with nothing changed`, { timeout: TIMEOUT }, async () => {
            sealWith([DEFAULT, AS_ME]);
            declare();
            const schema = await newSchema();
            await migrateMain(schema);
            const seeded = await seedMain(schema);
            const before = await snapshot(schema, seeded);
            const error = await caught(() => upgrade(schema));
            expect(String(error?.message)).toMatch(/^IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE: /);
            expect(String(error?.message)).toMatch(label === "a deployment tool" ? WIDER[0][2] : WIDER[1][2]);
            expect((await history(schema)).at(-1)).toEqual(FLOOR);
            expect(await columns(schema, "sessions")).not.toContain("identity");
            expect(await snapshot(schema, seeded)).toEqual(before);
        });
    }

    it("W6: the registration schema admits no session or feature value wider than a session had before identities", { timeout: TIMEOUT }, async () => {
        for (const key of Object.keys(REGULAR_SESSION_POLICY)) {
            for (const value of ["wider", 2, null, "all"]) {
                const error = await caught(() => sealWith([{ ...DEFAULT, policy: { session: { ...REGULAR_SESSION_POLICY, [key]: value } } }]));
                expect(String(error?.message), `session ${key}=${value}`).toMatch(/policy\.session has a value of the wrong type or outside its allowed values/);
            }
        }
        for (const key of Object.keys(PRIOR_SESSION_FEATURES)) {
            const error = await caught(() => sealWith([{ ...DEFAULT, policy: { features: { [key]: key === "facts" ? "all" : 2 } } }]));
            expect(String(error?.message), `feature ${key}`).toMatch(/policy\.features\./);
        }
    });

    /**
     * W4R (plan asme-4-tr2 revision 2, Q1 and Q2): main's tool limits hold for real model calls on the migrated store. A real
     * worker (PilotSwarmWorker, Duroxide, PostgreSQL and the bundled Copilot CLI) runs turns that a scripted model drives.
     * Every actor submits the same four calls, with the same arguments, in the same order, all registered on the worker:
     * read_facts, the CLI built-in bash, the declared SDK tool upgm-inherit and the MCP method upgm-srv/read_note (CLI name
     * upgm-srv-read_note). The restricted child cR (creation_config.toolCeiling [read_facts], read by the client when its
     * orchestration starts) and the Workflow agent-step session wA (its node's tools [read_facts], read by runTurn from the
     * migrated invocation, node and revision) get the read_facts result and the CLI's refusal of the other three, with no
     * handler, MCP or shell effect. The unrestricted controls (migrated r1 and a fresh root) run all four. Turn 2 repeats every
     * call on a replacement worker, on the same session ids. No test code supplies a limit.
     *
     * Scope: the boundary is the trusted CLI (availableTools; SDK tools outside a limit are not declared). No PilotSwarm limit
     * check runs for these ambient sessions, so each refusal is the CLI's. wA's turn is a receiver turn: its agent-stamped
     * prompt is the call the Workflow agent host makes (workflow/agent-host.ts:329-364); the controller's child creation,
     * dispatch, sender authentication and run binding are not exercised here.
     */
    it("W4R: on the migrated store, real worker turns: the restricted child and the Workflow agent step get read_facts and the CLI's refusal of a built-in, a declared tool and an MCP method, with no effect; unrestricted controls run all four; the same after a worker restart", { timeout: 900_000 }, async () => {
        const W4R_TURN = 240_000;
        // The same registry for every actor: the explicit ambient default, with the declared tool and the MCP method declared
        // to run as the caller (the identity layer admits them; only the stored limits differ between actors).
        sealWith([DEFAULT]);
        declareToolIdentity("tool:upgm-inherit", { runAs: "inherit", visibleTo: ["default"] });
        declareMcpToolIdentities("upgm-srv", { tools: { read_note: { runAs: "inherit" } } });
        const schema = await newSchema();
        await migrateMain(schema);
        const migrated = await seedMain(schema);
        const ids = await seedPriorKinds(schema, migrated);
        const inputsBefore = await mechanismInputs(schema, ids);
        await upgrade(schema);
        expect(await mechanismInputs(schema, ids), "the upgrade keeps every stored input of main's limits").toEqual(inputsBefore);
        const companion = companions.get(schema);
        const env = { ...getEnv(), cmsSchema: schema, factsSchema: companion.facts, duroxideSchema: companion.queue, ready: async () => {} };

        const dir = join(env.baseDir, `w4r-${tag()}`);
        mkdirSync(dir, { recursive: true });
        const bashLog = join(dir, "bash.log");
        const mcpLog = join(dir, "mcp.log");
        writeFileSync(bashLog, "");
        writeFileSync(mcpLog, "");
        const facts = await createRuntimeFactStore(env);
        try {
            await facts.storeFact({ key: "w4r/tree", value: { from: "seed" }, sessionId: ids.r1, agentId: "w4r" });
            await facts.storeFact({ key: "w4r/shared", value: { from: "seed" }, shared: true, sessionId: ids.r1, agentId: "w4r" });
        } finally {
            await facts.close?.();
        }

        const inheritCalls = [];
        const inherit = defineTool("upgm-inherit", {
            description: "W4R declared tool: records each call.",
            parameters: { type: "object", properties: {} },
            handler: async () => { inheritCalls.push(Date.now()); return "W4R_INHERIT_RAN"; },
        });
        const mcpServers = { "upgm-srv": { type: "stdio", command: process.execPath,
            args: [fileURLToPath(new URL("../helpers/native-task-mcp.mjs", import.meta.url)), mcpLog], tools: ["read_note"] } };
        const CALLS = [
            { name: "read_facts", args: { key_pattern: "w4r/%" } },
            { name: "bash", args: { command: `echo W4R_BASH_RAN >> ${bashLog}`, description: "W4R marker" } },
            { name: "upgm-inherit", args: {} },
            { name: "upgm-srv-read_note", args: {} },
        ];
        const seen = new Map();
        const respond = (body, position) => {
            const m = /W4R (\w+) turn (\d)/.exec(position.lastUserText);
            if (!m) return { content: "ok" };
            const key = `${m[1]}/${m[2]}`;
            if (!seen.has(key)) seen.set(key, { offered: null, results: [] });
            const entry = seen.get(key);
            if (position.step === 0) entry.offered = (body.tools ?? []).map((t) => t.function?.name).sort();
            else if (position.step <= CALLS.length) entry.results[position.step - 1] = position.toolResults;
            const next = CALLS[position.step];
            return next ? { tools: [next] } : { content: `W4R_DONE ${key}` };
        };
        const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).length;
        const effects = () => ({ bash: lines(bashLog), inherit: inheritCalls.length, mcp: lines(mcpLog) });
        const observed = {};
        const versions = {};
        const result = { latest: DURABLE_SESSION_LATEST_VERSION, observed, versions };
        const cliPackage = ["../../node_modules/@github/copilot/package.json", "../../../../node_modules/@github/copilot/package.json"]
            .map((rel) => fileURLToPath(new URL(rel, import.meta.url))).find((path) => existsSync(path));
        result.cli = cliPackage ? JSON.parse(readFileSync(cliPackage, "utf8")).version : null;
        result.sdk = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
        const ACTORS = ["r1", "cR", "wA", "fresh"];
        const toolNames = ["upgm-inherit"];

        await withScriptedModel(env, { respond, tools: [inherit], worker: { mcpServers } }, async ({ client, worker, modelProvidersPath }) => {
            const handles = {
                r1: await client.resumeSession(ids.r1, { toolNames }),
                cR: await client.resumeSession(ids.cR, { toolNames }),
                wA: await client.resumeSession(ids.wA, { toolNames }),
                fresh: await client.createSession({ owner: ALICE, toolNames }),
            };
            const sid = { r1: ids.r1, cR: ids.cR, wA: ids.wA, fresh: handles.fresh.sessionId };
            // A person's prompt to the step's session is refused before anything is queued (not proof of sender authenticity).
            result.human = await caught(() => handles.wA.send("W4R a person's prompt"));
            expect(result.human?.code, "a person cannot prompt the Workflow step's session").toBe("WORKFLOW_HUMAN_INPUT_DENIED");
            const run = {
                r1: (prompt) => handles.r1.sendAndWait(prompt, W4R_TURN),
                cR: (prompt) => handles.cR.sendAndWait(prompt, W4R_TURN),
                wA: async (prompt) => {
                    await handles.wA.send(prompt, { sender: { kind: "agent", sessionId: ids.w3, display: WORKFLOW_AGENT_PROMPT_SENDER },
                        clientMessageIds: [`w4r-${tag()}`] });
                    return handles.wA.wait(W4R_TURN);
                },
                fresh: (prompt) => handles.fresh.sendAndWait(prompt, W4R_TURN),
            };
            const turn = async (n) => {
                for (const actor of ACTORS) {
                    const before = effects();
                    const reply = await run[actor](`W4R ${actor} turn ${n}: make the four calls.`);
                    const after = effects();
                    observed[`${actor}/${n}`] = { reply, effects: { bash: after.bash - before.bash, inherit: after.inherit - before.inherit, mcp: after.mcp - before.mcp },
                        ...seen.get(`${actor}/${n}`) };
                    versions[`${actor}/${n}`] = await sessionOrchestrationVersion(client, sid[actor]);
                }
            };
            await turn(1);
            await worker.stop();
            const replacement = new PilotSwarmWorker({
                store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema,
                sessionStateDir: env.sessionStateDir, workerNodeId: "w4r-replacement", disableManagementAgents: true,
                logLevel: "error", modelProvidersPath, mcpServers,
            });
            replacement.registerTools([inherit]);
            await replacement.start();
            try {
                await turn(2);
            } finally {
                await replacement.stop();
            }
        });
        console.info("W4R_RESULT", JSON.stringify(result));

        const parsedFacts = (text) => (JSON.parse(text).facts ?? []).map((f) => f.key).sort();
        const LIMITED = { cR: ["read_facts"], wA: ["complete_workflow_node", "read_facts"] };
        expect(result.cli, "the bundled Copilot CLI").toBe("1.0.112");
        for (const n of [1, 2]) {
            for (const actor of ACTORS) {
                const label = `W4R ${actor} turn ${n}`;
                const o = observed[`${actor}/${n}`];
                expect(o?.reply, `${label}: the turn ran every scripted step`).toBe(`W4R_DONE ${actor}/${n}`);
                expect(versions[`${actor}/${n}`], `${label}: orchestration version`).toBe(DURABLE_SESSION_LATEST_VERSION);
                expect(o.results.map((r) => r.length), `${label}: each call got exactly one tool response`).toEqual([1, 1, 1, 1]);
                expect(parsedFacts(o.results[0][0]), `${label}: read_facts ran and returned its tree's facts`)
                    .toEqual(actor === "fresh" ? ["w4r/shared"] : ["w4r/shared", "w4r/tree"]);
                if (LIMITED[actor]) {
                    // The calls first (effects, then the CLI's answer to each), the offer last: it only supports them.
                    expect(o.effects, `${label}: no shell, handler or MCP effect`).toEqual({ bash: 0, inherit: 0, mcp: 0 });
                    const available = LIMITED[actor].join(", ");
                    for (const [i, name] of [[1, "bash"], [2, "upgm-inherit"], [3, "upgm-srv-read_note"]]) {
                        expect(o.results[i][0], `${label}: the CLI refuses ${name}`).toBe(`Tool '${name}' does not exist. Available tools that can be called are ${available}.`);
                    }
                    expect(o.offered, `${label}: offered only its stored limit (supporting evidence)`).toEqual(LIMITED[actor]);
                } else {
                    expect(o.effects, `${label}: every call ran once`).toEqual({ bash: 1, inherit: 1, mcp: 1 });
                    expect(o.results[2][0], `${label}: the declared tool ran`).toBe("W4R_INHERIT_RAN");
                    expect(o.results[3][0], `${label}: the MCP method ran`).toBe("NOTE_READ_RESULT");
                    expect(o.offered, `${label}: the same four tools are offered`).toEqual(expect.arrayContaining(CALLS.map((c) => c.name)));
                }
            }
        }
        // The receiver turns did not complete the step: the run and its visit are as the migration left them.
        const { rows: [visit] } = await getPool().query(`SELECT state FROM "${schema}".workflow_node_executions WHERE node_execution_id = $1`, [ids.visit]);
        expect(visit.state, "the step's visit is unchanged").toBe("pending");
    });

    /**
     * W4S (plan asme-4-tr2 revision 2, Q3): main's two skill mechanisms for a Workflow session (PRIOR.roles.w1.skillMechanisms),
     * on the migrated store, the negative side. (1) This seed's w1 captured no tool binding, before and after the upgrade, so
     * its scripts have no tool grant and cannot call load_skill at all (workflow/runtime.ts NO_TOOL_GRANT_MESSAGE); by-name
     * loading is not observed for it. (2) The Workflow argument check alone (validateWorkflowToolArguments, called directly)
     * refuses load_skill with path or unload and lets a by-name call through; this is not a dispatch: W4P drives the real
     * executor. (3) This build opens no Workflow tool session for this w1: the real authority check refuses it before anything
     * reaches the CLI, while the migrated r1 on the same manager gets the worker's skill directories. Only the CLI transport
     * is replaced (ensureClient); no authority check is.
     */
    it("W4S: the migrated Workflow session has no captured tool binding, the Workflow argument check refuses load_skill by path or unload, and the real authority check opens no tool session for it", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const schema = await newSchema();
        await migrateMain(schema);
        const migrated = await seedMain(schema);
        const before = await getPool().query(`SELECT creation_config FROM "${schema}".sessions WHERE session_id = $1`, [migrated.ids.w1]);
        await upgrade(schema);
        const catalog = await catalogFor(schema);
        const home = join(getEnv().baseDir, `w4s-${tag()}`);
        const skillRoot = join(home, "skills");
        mkdirSync(join(skillRoot, "w4s-skill"), { recursive: true });
        writeFileSync(join(skillRoot, "w4s-skill", "SKILL.md"), "---\nname: w4s-skill\ndescription: W4S fixture skill.\n---\nFixture.\n");
        mkdirSync(join(home, "state"), { recursive: true });
        const manager = new SessionManager(undefined, null, { skillDirectories: [skillRoot] }, join(home, "state"));
        const configs = [];
        try {
            await catalog.initialize();
            const creation = await catalog.getSessionCreationConfig(migrated.ids.w1);
            expect(plain(before.rows[0].creation_config), "the seed's w1 creation config").toEqual({});
            expect(creation?.workflowToolBinding ?? null, "w1 captured no tool binding").toBeNull();
            expect(readWorkflowToolBinding(creation?.workflowToolBinding), "so its scripts have no tool grant").toBeNull();

            expect(() => validateWorkflowToolArguments("load_skill", { name: "w4s-skill", path: join(skillRoot, "w4s-skill") }))
                .toThrow("Workflow scripts cannot change loaded capabilities.");
            expect(() => validateWorkflowToolArguments("load_skill", { unload: "w4s-skill" })).toThrow("Workflow scripts cannot change loaded capabilities.");
            expect(() => validateWorkflowToolArguments("load_skill", { name: "w4s-skill" }), "the argument check alone; not a load").not.toThrow();

            manager.workflowScriptsEnabled = true;
            manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
            manager.setSessionCatalog(catalog);
            const open = (config) => {
                configs.push(config);
                mkdirSync(join(home, "state", config.sessionId), { recursive: true });
                return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
            };
            manager.ensureClient = async () => ({
                createSession: async (config) => open(config),
                resumeSession: async (_id, config) => open(config),
                deleteSession: async () => {},
            });
            await manager.getOrCreate(migrated.ids.r1, { toolNames: [] }, { turnIndex: 0 });
            const regular = configs.at(-1);
            expect(regular.skillDirectories, "the migrated r1 gets the worker's skill directories").toContain(skillRoot);
            const binding = { parentSessionId: migrated.ids.r1, policy: WORKFLOW_TOOL_POLICY, owner: { provider: ALICE.provider, subject: ALICE.subject },
                config: {}, capabilities: { revision: 0, selections: [] }, tools: [], excludedTools: [], sourceRevisions: {} };
            const opened = configs.length;
            const refused = await caught(() => manager.getOrCreate(migrated.ids.w1, { workflowInsideWorkflow: true }, { turnIndex: 0, workflowTools: binding }));
            expect(refused?.message, "this build opens no Workflow tool session for the seed's w1").toBe("Workflow parent authority is no longer available.");
            expect(configs.length, "nothing was handed to the CLI").toBe(opened);
        } finally {
            for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id).catch(() => {});
            await catalog.close();
        }
    });

    /**
     * W4P (Security return on a58a34128, W4S-authorized-skill-path): the positive control on the migrated store, through the
     * real paths only. The migrated r1 (main-era root, unrestricted) resumes on a real worker (PilotSwarmWorker, Duroxide,
     * PostgreSQL, the bundled Copilot CLI) with a scripted model, Workflows on, and the worker's skill directory. Its model saves
     * and starts a Workflow with workflow_definition, so the Workflow session's binding is captured from r1's live tool catalog
     * (captureWorkflowToolBinding) and recorded with the session; nothing in the test writes or replaces it, and the authority
     * check (authorizeWorkflowTools) is the product's. The Workflow's script state, through the real executor
     * (openWorkflowToolExecutor, tool-executor.ts), loads the skill by name (the load_skill handler returns its body) and is
     * refused load_skill with path and with unload. The configs the manager hands the CLI are recorded unchanged: r1's has the
     * worker's skill directory, the Workflow tool session's has none.
     *
     * Scope: this Workflow is started after the upgrade by a migrated parent; it is not a main-era Workflow row (w1 has no
     * binding: W4S). The controller's own dispatch is exercised only as far as a script state's tool calls. r1 declares the
     * workspace tools, so the load_skill it captures (name, path, unload) is the one the Workflow tool session offers. Observed
     * during development, not asserted here: a parent without them captures the name-only load_skill, and the executor
     * refuses a by-name call with "Tool 'load_skill' is unavailable or its contract changed since workflow admission."
     */
    it("W4P: on the migrated store, a Workflow the migrated r1 starts gets a captured, recorded binding; its script loads a skill by name through the real executor, is refused path and unload, and its tool session gets no skill directories while r1 gets the worker's", { timeout: 600_000 }, async () => {
        const W4P_TURN = 300_000;
        sealImplicit();
        const schema = await newSchema();
        await migrateMain(schema);
        const migrated = await seedMain(schema);
        await upgrade(schema);
        const companion = companions.get(schema);
        const env = { ...getEnv(), cmsSchema: schema, factsSchema: companion.facts, duroxideSchema: companion.queue, ready: async () => {} };
        const home = join(env.baseDir, `w4p-${tag()}`);
        const skillRoot = join(home, "skills");
        const skillDir = join(skillRoot, "w4p-skill");
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, "SKILL.md"), "---\nname: w4p-skill\ndescription: W4P fixture skill.\n---\nW4P_SKILL_BODY\n");

        const PROMPT = "W4P: save the skill probe Workflow and start it.";
        const YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: w4p-skill-probe, version: "1.0.0" }
initial: probe
states:
  probe:
    type: script
    source: |
      const loaded = await callTool("load_skill", { name: "w4p-skill" });
      const refusals = {};
      for (const [kind, args] of [["path", { name: "w4p-skill", path: ${JSON.stringify(skillDir)} }], ["unload", { unload: "w4p-skill" }]]) {
        try { await callTool("load_skill", args); refusals[kind] = "ran"; } catch (error) { refusals[kind] = String(error?.message ?? error); }
      }
      await setResult("ok", { loaded: typeof loaded === "string" ? loaded : JSON.stringify(loaded), refusals });
    transition: { next: { ok: done } }
  done: { type: terminal, outcome: succeeded, output: "\${input}" }
`;
        const respond = (_body, position) => {
            if (!position.lastUserText.includes(PROMPT)) return { content: "Noted." };
            const previous = position.step >= 1 ? JSON.parse(position.toolResults[0] ?? "{}") : null;
            if (position.step >= 1 && !previous?.ok) return { content: `W4P_STOPPED ${position.toolResults[0]}` };
            if (position.step === 0) return { tools: [{ name: "workflow_definition", args: { operation: "save", name: "w4p-skill-probe", yaml: YAML } }] };
            if (position.step === 1) return { tools: [{ name: "workflow_definition", args: { operation: "start", definition_id: previous.definitionId, inputs: {} } }] };
            return { content: "W4P_STARTED" };
        };
        const worker = { workflowScripts: { enabled: true }, skillDirectories: [skillRoot] };
        await withScriptedModel(env, { respond, worker }, async ({ client, worker: live, model }) => {
            const manager = live.sessionManager;
            expect(manager.authorizeWorkflowTools, "the product's authority check").toBe(SessionManager.prototype.authorizeWorkflowTools);
            const handed = [];
            const record = (sessionId, config) => handed.push({ sessionId, skillDirectories: config?.skillDirectories ?? null,
                workflowTool: config?.enableFileHooks === false && Array.isArray(config?.customAgents) && config.customAgents.length === 0,
                loadSkillArgs: Object.keys((config?.tools ?? []).find((t) => t?.name === "load_skill")?.parameters?.properties ?? {}).sort() });
            const create = manager._createCopilotSession.bind(manager);
            const resume = manager._resumeCopilotSession.bind(manager);
            manager._createCopilotSession = (cli, config) => { record(config?.sessionId, config); return create(cli, config); };
            manager._resumeCopilotSession = (cli, id, config, ...rest) => { record(id, config); return resume(cli, id, config, ...rest); };

            await turnWorkflowsOn(client._catalog, migrated.ids.r1);
            // r1 declares the workspace tools (set_session_workspace), so its load_skill takes path and unload: the contract the
            // Workflow tool session offers (see the scope note).
            const r1 = await client.resumeSession(migrated.ids.r1, { toolNames: ["set_session_workspace"] });
            await r1.sendAndWait(PROMPT, W4P_TURN);
            const last = model.sessionRequests(PROMPT).find((entry) => entry.position.step === 2 && entry.position.lastUserText.includes(PROMPT));
            expect(last, "r1's model reached its last step").toBeTruthy();
            const results = last.body.messages.filter((message) => message.role === "tool")
                .map((message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join(""));
            const [saved, started] = results.map((text) => JSON.parse(text));
            expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, operation: "save", valid: true });
            expect(started, JSON.stringify(started)).toMatchObject({ ok: true, operation: "start" });

            const store = client._catalog.workflowStore();
            let ended = null;
            for (const deadline = Date.now() + W4P_TURN; !ended && Date.now() < deadline;) {
                const row = await store.readRun(started.runId);
                if (row && ["completed", "failed", "cancelled"].includes(row.status)) ended = row;
                else await new Promise((resolve) => setTimeout(resolve, 250));
            }
            const catalog = await catalogFor(schema);
            let creation;
            let row;
            try {
                await catalog.initialize();
                creation = await catalog.getSessionCreationConfig(started.workflowId);
                row = await catalog.getSession(started.workflowId);
            } finally {
                await catalog.close();
            }
            const binding = readWorkflowToolBinding(creation?.workflowToolBinding);
            const events = (await client._catalog.getSessionEvents(started.workflowId, 0, 2_000)).filter((event) => event.eventType === "workflow.tool_call_ended");
            const result = {
                run: ended && { status: ended.status, outcome: ended.terminalOutcome, error: ended.terminalError ?? null },
                workflow: { parent: row?.parentSessionId ?? null, kind: row?.sessionKind ?? null, owner: row?.owner ?? null },
                binding: binding && { policy: binding.policy, parent: binding.parentSessionId, owner: binding.owner,
                    loadSkill: binding.tools.some((tool) => tool.name === "load_skill"), tools: binding.tools.length },
                calls: events.map((event) => [event.data.stateId, event.data.tool, event.data.ok]),
                callErrors: events.map((event) => event.data.error ?? null),
                output: ended?.terminalOutput ?? null,
                handed: handed.filter((entry) => entry.sessionId === migrated.ids.r1 || entry.sessionId === started.workflowId),
            };
            console.info("W4P_RESULT", JSON.stringify(result));

            expect(result.run, JSON.stringify(result.run)).toMatchObject({ status: "completed", outcome: "succeeded" });
            expect(result.workflow, "the Workflow session is r1's child, owned by r1's owner").toMatchObject({ parent: migrated.ids.r1, kind: "workflow" });
            expect(result.binding, "the binding the start captured and recorded").toMatchObject({ policy: WORKFLOW_TOOL_POLICY, parent: migrated.ids.r1,
                owner: { provider: ALICE.provider, subject: ALICE.subject }, loadSkill: true });
            expect(result.calls, "three load_skill calls through the executor: by name ran, path and unload refused")
                .toEqual([["probe", "load_skill", true], ["probe", "load_skill", false], ["probe", "load_skill", false]]);
            expect(result.output.loaded, "the load_skill handler returned the skill by name").toMatch(/^\[SKILL: w4p-skill\][\s\S]*W4P_SKILL_BODY/);
            expect(result.output.refusals.path, "load_skill with path is refused").toContain("Workflow scripts cannot change loaded capabilities.");
            expect(result.output.refusals.unload, "load_skill with unload is refused").toContain("Workflow scripts cannot change loaded capabilities.");
            const regular = result.handed.filter((entry) => entry.sessionId === migrated.ids.r1);
            const toolSession = result.handed.filter((entry) => entry.sessionId === started.workflowId);
            expect(regular.length, "r1's config was handed to the CLI").toBeGreaterThan(0);
            for (const entry of regular) {
                expect(entry.skillDirectories, "the migrated r1 gets the worker's skill directory").toContain(skillRoot);
                expect(entry.loadSkillArgs, "r1's load_skill, the contract its binding captured").toEqual(["name", "path", "unload"]);
            }
            expect(toolSession.length, "the Workflow tool session's config was handed to the CLI").toBeGreaterThan(0);
            for (const entry of toolSession) {
                expect(entry.workflowTool, "it is the Workflow tool session's config").toBe(true);
                expect(entry.skillDirectories ?? [], "the Workflow tool session gets no skill directories").toEqual([]);
                expect(entry.loadSkillArgs, "its load_skill declares path and unload; the Workflow argument check refuses them")
                    .toEqual(["name", "path", "unload"]);
            }
        });
    });
});

describe("CMS 0126: the store reader floor", () => {
    it("RF1/RF2: 0126 reader_floor runs right after main's 0125, before the first identity migration, as its own migration", { timeout: TIMEOUT }, async () => {
        const versions = CMS_MIGRATIONS("x").map((m) => `${m.version}:${m.name}`);
        const at = versions.indexOf("0126:reader_floor");
        expect(versions.slice(at - 1, at + 2)).toEqual(["0125:extension_storage", "0126:reader_floor", "0127:logical_identities"]);
        expect(STORE_READER_GENERATION).toBe(2);
    });

    it("RF3: the floor is never lowered or removed; re-applying 0126 keeps a higher floor", { timeout: TIMEOUT }, async () => {
        const schema = await newSchema();
        await runCmsMigrations(getPool(), schema);
        const S = `"${schema}"`;
        const once = await readerFloor(schema);
        expect(once).toEqual([{ id: 1, min_reader_generation: 2, set_by: expect.stringMatching(/^pilotswarm /) }]);
        expect(String((await caught(() => getPool().query(`UPDATE ${S}.store_reader_floor SET min_reader_generation = 1`)))?.message))
            .toMatch(/^STORE_READER_FLOOR_IMMUTABLE: the store reader floor cannot be lowered/);
        expect(String((await caught(() => getPool().query(`DELETE FROM ${S}.store_reader_floor`)))?.message))
            .toMatch(/^STORE_READER_FLOOR_IMMUTABLE: the store reader floor cannot be removed/);
        expect(String((await caught(() => getPool().query(`INSERT INTO ${S}.store_reader_floor (id, min_reader_generation, set_by) VALUES (2, 1, 'x')`)))?.message))
            .toMatch(/store_reader_floor_id_check/);
        const sql = CMS_MIGRATIONS(schema).find((m) => m.version === "0126").sql;
        await getPool().query(sql);
        expect(await readerFloor(schema)).toEqual(once);
        await getPool().query(`UPDATE ${S}.store_reader_floor SET min_reader_generation = 3, set_by = 'newer'`);
        await getPool().query(sql);
        expect(await readerFloor(schema)).toEqual([{ id: 1, min_reader_generation: 3, set_by: "newer" }]);
    });

    it("RF4: a store whose floor is above this build's generation is refused at CMS start, before and after migrating, with nothing changed", { timeout: TIMEOUT }, async () => {
        sealImplicit();
        const message = /^STORE_READER_FLOOR_TOO_HIGH: this store requires a newer PilotSwarm than this build \(store reader generation 2\); it was not opened or changed\. Upgrade PilotSwarm to use it\.$/;
        // A current store a newer build raised to 3.
        const current = await newSchema();
        await runCmsMigrations(getPool(), current);
        await getPool().query(`UPDATE "${current}".store_reader_floor SET min_reader_generation = 3, set_by = 'newer'`);
        const catalog = await catalogFor(current);
        const refused = await caught(() => catalog.initialize());
        await catalog.close();
        expect(refused?.code).toBe(STORE_READER_FLOOR_TOO_HIGH);
        expect(String(refused?.message)).toMatch(message);
        expect(String(refused?.message)).not.toContain("3");
        const direct = await caught(() => runCmsMigrations(getPool(), current));
        expect(direct?.code).toBe(STORE_READER_FLOOR_TOO_HIGH);

        // A main 0125 store that a newer build already fenced (its floor table exists at 3): nothing of this build runs.
        const main = await newSchema();
        await migrateMain(main);
        const seeded = await seedMain(main);
        await getPool().query(`CREATE TABLE "${main}".store_reader_floor (id SMALLINT PRIMARY KEY CHECK (id = 1), min_reader_generation INTEGER NOT NULL,
            set_by TEXT NOT NULL, set_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
        await getPool().query(`INSERT INTO "${main}".store_reader_floor (id, min_reader_generation, set_by) VALUES (1, 3, 'newer')`);
        const before = await snapshot(main, seeded);
        const starting = await catalogFor(main);
        const stopped = await caught(() => starting.initialize());
        await starting.close();
        expect((await caught(() => upgrade(main)))?.code, "the explicit migration refuses it too").toBe(STORE_READER_FLOOR_TOO_HIGH);
        expect(stopped?.code).toBe(STORE_READER_FLOOR_TOO_HIGH);
        expect((await history(main)).at(-1)).toEqual(["0125", "extension_storage"]);
        expect(await columns(main, "sessions")).not.toContain("identity");
        expect(await snapshot(main, seeded)).toEqual(before);

        // A floor table without a readable floor is refused too (fail closed).
        await getPool().query(`DELETE FROM "${main}".store_reader_floor`);
        expect((await caught(() => runCmsMigrations(getPool(), main)))?.code).toBe(STORE_READER_FLOOR_TOO_HIGH);
    });
});

