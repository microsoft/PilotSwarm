/**
 * Run-as-me facts stay private in SQL (facts migration 0013).
 *
 * A Run-as-me session is recorded in facts_private_sessions before its first
 * fact is written. The record outlives the session, so its facts never reach a
 * cross-session read, the crawler queue, a crawl-state change or a pattern
 * delete, also after the session is deleted. Filtering happens in SQL before
 * LIMIT, so counts and pages are exact.
 *
 * Run: npx vitest run test/local/identity-private-facts.test.js
 */

import { describe, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { PgFactStore } from "../../src/index.ts";
import { backfillIdentityPrivateSessions, createFactSessionClassifier } from "../../src/identity-sessions.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { FACTS_MIGRATIONS } from "../../src/facts-migrations.ts";

const TIMEOUT = 60_000;
const getEnv = useSuiteEnv(import.meta.url);

async function withStore(fn) {
    const env = getEnv();
    const store = await PgFactStore.create(env.store, env.factsSchema);
    await store.initialize();
    try {
        await fn(store, env);
    } finally {
        await store.close();
    }
}

async function crawledAt(env, scopeKey, schema = env.factsSchema) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: env.store });
    await client.connect();
    try {
        const { rows } = await client.query(`SELECT last_crawled_at, deleted_at FROM "${schema}".facts WHERE scope_key = $1`, [scopeKey]);
        return rows[0] ?? null;
    } finally {
        await client.end();
    }
}

/** One private (Run-as-me) session and one managed session, each with two facts, plus one shared fact. */
async function seed(store, p) {
    const priv = `${p}-ida`;
    const pub = `${p}-mgd`;
    await store.markIdentityPrivateSessions([priv]);
    await store.markIdentityPrivateSessions([priv]); // idempotent
    await store.markIdentityManagedSessions(asManaged([pub, priv])); // private wins over managed
    for (const sid of [priv, pub]) {
        await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
        await store.storeFact({ key: `${p}/b`, value: 2, sessionId: sid });
    }
    await store.storeFact({ key: `${p}/s`, value: 3, shared: true });
    return { priv, pub };
}
/** A managed mark for each id, bound to a fixed test incarnation. */
const asManaged = (ids) => ids.map((sessionId) => ({ sessionId, incarnation: `inc-${sessionId}` }));
const keysOf = (facts) => facts.map((f) => `${f.sessionId ?? "shared"}:${f.key}`).sort();

describe("Run-as-me facts are private in the store", () => {
    it("unrestricted, accessible and granted reads leave a private session's rows out; its own reader sees them", { timeout: TIMEOUT }, async () => {
        await withStore(async (store) => {
            const p = `ipf-read-${Date.now()}`;
            const { priv, pub } = await seed(store, p);
            const admin = await store.readFacts({ keyPattern: `${p}/%`, limit: 3 }, { unrestricted: true });
            assertEqual(admin.count, 3, "LIMIT applies after the private rows are excluded");
            assert(admin.facts.every((f) => f.sessionId !== priv), "unrestricted read has no private row");
            const other = await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: pub });
            assert(other.facts.every((f) => f.sessionId !== priv), "an ungranted reader does not reach a private session");
            const shared = await store.readFacts({ keyPattern: `${p}/%`, scope: "shared" }, { readerSessionId: pub });
            assert(shared.facts.every((f) => f.sessionId !== priv), "a shared read has no private row");
            const own = await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: priv });
            assertEqual(keysOf(own.facts).filter((k) => k.startsWith(priv)).length, 2, "the private session reads its own rows");
            // Grants are computed server-side from the session's own tree lineage.
            const tree = await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: `${p}-ida-child`, grantedSessionIds: [priv] });
            assertEqual(tree.facts.filter((f) => f.sessionId === priv).length, 2, "a tree member granted by lineage reads the root's rows");
        });
    });

    it("the crawler queue excludes private rows before LIMIT, and crawl-state changes skip them in mixed batches", { timeout: TIMEOUT }, async () => {
        await withStore(async (store, env) => {
            const p = `ipf-crawl-${Date.now()}`;
            const { priv } = await seed(store, p);
            const queue = await store.readUncrawledFacts({ keyPrefix: `${p}/`, limit: 3 });
            assertEqual(queue.count, 3, "three non-private rows fill the page");
            assert(queue.facts.every((f) => f.sessionId !== priv), "no private row in the queue");

            const privKey = `session:${priv}:${p}/a`;
            const byKeys = await store.setFactsCrawled({ scopeKeys: [{ scopeKey: privKey }, ...queue.facts.map((f) => ({ scopeKey: f.scopeKey }))] });
            assertEqual(byKeys.affected, 3, "only the non-private rows of a mixed key batch change");
            assertEqual((await crawledAt(env, privKey)).last_crawled_at, null, "the private row is untouched by key");

            const byPrefix = await store.setFactsCrawled({ keyPrefix: `${p}/`, crawled: false });
            assertEqual(byPrefix.affected, 3, "a prefix flush changes only non-private rows");
            const again = await store.setFactsCrawled({ keyPrefix: `${p}/` });
            assertEqual(again.affected, 3);
            assertEqual((await crawledAt(env, privKey)).last_crawled_at, null, "the private row is untouched by prefix");
        });
    });

    it("pattern deletes with scope all or shared skip private rows; the session's own delete still works", { timeout: TIMEOUT }, async () => {
        await withStore(async (store, env) => {
            const p = `ipf-del-${Date.now()}`;
            const { priv, pub } = await seed(store, p);
            const all = await store.deleteFact({ key: `${p}/%`, pattern: true, scope: "all", unrestricted: true });
            assertEqual(all.deleted, 3, "a mixed all-scope delete removes only the non-private rows");
            assertEqual((await crawledAt(env, `session:${priv}:${p}/a`)).deleted_at, null, "the private row survives");
            assert((await crawledAt(env, `session:${pub}:${p}/a`)).deleted_at !== null, "the managed row is deleted");
            const own = await store.deleteFact({ key: `${p}/%`, pattern: true, scope: "session", sessionId: priv });
            assertEqual(own.deleted, 2, "the private session deletes its own rows");
        });
    });

    it("the private record outlives the session: a recreated row for the same session stays private", { timeout: TIMEOUT }, async () => {
        await withStore(async (store) => {
            const p = `ipf-gone-${Date.now()}`;
            const { priv } = await seed(store, p);
            await store.deleteSessionFactsForSession(priv);
            await store.storeFact({ key: `${p}/late`, value: 9, sessionId: priv });
            const admin = await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true });
            assert(admin.facts.every((f) => f.sessionId !== priv), "no private row after the session's facts were deleted and rewritten");
            const queue = await store.readUncrawledFacts({ keyPrefix: `${p}/`, limit: 50 });
            assert(queue.facts.every((f) => f.sessionId !== priv), "no private row in the queue");
        });
    });
});

async function rejectsWith(promise, code, msg) {
    let err = null;
    try { await promise; } catch (e) { err = e; }
    assert(err !== null, `${msg}: expected a refusal`);
    assertEqual(err.code, code, `${msg}: ${err?.message}`);
}

async function sql(env, text, params = []) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: env.store });
    await client.connect();
    try {
        return (await client.query(text, params)).rows;
    } finally {
        await client.end();
    }
}


describe("operator changes and upgrades keep Run-as-me facts private", () => {
    it("a guarded write or delete aimed at a private session is refused in the store; the session's own changes still work", { timeout: TIMEOUT }, async () => {
        await withStore(async (store, env) => {
            const p = `ipf-guard-${Date.now()}`;
            const { priv, pub } = await seed(store, p);
            const guard = { guardPrivate: true };
            await rejectsWith(store.storeFact({ key: `${p}/x`, value: 1, sessionId: priv }, guard), "IDENTITY_SESSION_DENIED", "guarded store");
            await rejectsWith(store.storeFact([{ key: `${p}/y`, value: 1, sessionId: pub }, { key: `${p}/y`, value: 1, sessionId: priv }], guard),
                "IDENTITY_SESSION_DENIED", "guarded mixed batch");
            assertEqual(await crawledAt(env, `session:${pub}:${p}/y`), null, "no row of the refused batch was written");
            await rejectsWith(store.deleteFact({ key: `${p}/a`, sessionId: priv }, guard), "IDENTITY_SESSION_DENIED", "guarded exact delete");
            await rejectsWith(store.deleteFact({ key: `${p}/%`, pattern: true, scope: "session", sessionId: priv }, guard),
                "IDENTITY_SESSION_DENIED", "guarded session pattern delete");
            assertEqual((await crawledAt(env, `session:${priv}:${p}/a`)).deleted_at, null, "the private row survives");

            await store.storeFact({ key: `${p}/z`, value: 1, sessionId: pub }, guard);
            assertEqual((await store.deleteFact({ key: `${p}/z`, sessionId: pub }, guard)).deleted, true, "a managed session is unchanged");
            await store.storeFact({ key: `${p}/own`, value: 1, sessionId: priv });
            assertEqual((await store.deleteFact({ key: `${p}/own`, sessionId: priv })).deleted, true, "the session's own tools still write and delete");
        });
    });

});

/** A fresh schema for one test; dropped afterwards. */
async function withSchema(suffix, fn) {
    const env = getEnv();
    const schema = `${env.factsSchema}_${suffix}`;
    const store = await PgFactStore.create(env.store, schema);
    try {
        await store.initialize();
        await fn(store, env, schema);
    } finally {
        await store.close();
        await sql(env, `DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
}

describe("a session row is open only when it is positively classified as managed (fail closed)", () => {
    it("F4: an unclassified session's rows are private on every privileged select, aggregate, purge and bulk change", { timeout: TIMEOUT }, async () => {
        await withSchema("unc", async (store, env, schema) => {
            const p = `ipf-unc-${Date.now()}`;
            const mgd = `${p}-mgd`;
            const unc = `${p}-unc`;
            await store.markIdentityManagedSessions(asManaged([mgd]));
            // The unclassified tombstones are the oldest, so an unfiltered LIMIT would pick them first.
            await store.storeFact({ key: `${p}/t1`, value: 1, sessionId: unc });
            await store.storeFact({ key: `${p}/t2`, value: 1, sessionId: unc });
            await store.deleteFact({ key: `${p}/t%`, pattern: true, scope: "session", sessionId: unc });
            await store.storeFact({ key: `${p}/t1`, value: 1, sessionId: mgd });
            await store.deleteFact({ key: `${p}/t1`, sessionId: mgd });
            for (const sid of [unc, mgd]) {
                await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
                await store.storeFact({ key: `${p}/b`, value: 2, sessionId: sid });
            }
            await store.storeFact({ key: `${p}/su`, value: 1, shared: true, sessionId: unc });
            await store.storeFact({ key: `${p}/s`, value: 1, shared: true });

            const admin = await store.readFacts({ keyPattern: `${p}/%`, limit: 3 }, { unrestricted: true });
            assertEqual(keysOf(admin.facts).join(","), [`${mgd}:${p}/a`, `${mgd}:${p}/b`, `shared:${p}/s`].join(","), "unrestricted read: LIMIT fills with open rows only");
            const anon = await store.readFacts({ keyPattern: `${p}/%` });
            assertEqual(keysOf(anon.facts).join(","), `shared:${p}/s`, "an anonymous read sees no unclassified shared row");
            const shared = await store.readFacts({ keyPattern: `${p}/%`, scope: "shared" }, { readerSessionId: mgd });
            assertEqual(keysOf(shared.facts).join(","), `shared:${p}/s`, "a shared read sees no unclassified shared row");
            const own = await store.readFacts({ keyPattern: `${p}/%`, scope: "session" }, { readerSessionId: unc });
            assertEqual(own.count, 2, "the unclassified session still reads its own rows");

            const queue = await store.readUncrawledFacts({ keyPrefix: `${p}/`, limit: 3 });
            assertEqual(queue.count, 3, "the crawl queue fills with open rows");
            assert(queue.facts.every((f) => f.sessionId !== unc), "no unclassified row in the crawl queue");
            const byKeys = await store.setFactsCrawled({ scopeKeys: [{ scopeKey: `session:${unc}:${p}/a` }, { scopeKey: `session:${mgd}:${p}/a` }] });
            assertEqual(byKeys.affected, 1, "a mixed key batch changes only the open row");
            const byPrefix = await store.setFactsCrawled({ keyPrefix: `${p}/` });
            assertEqual(byPrefix.affected, 2, "a prefix change touches only open rows");
            assertEqual((await crawledAt(env, `session:${unc}:${p}/a`, schema)).last_crawled_at, null, "the unclassified row is untouched");

            const stats = await store.getFactsTombstoneStats(0);
            assertEqual(stats.pendingTotal, 1, "tombstone stats count only the open tombstone");
            const sharedStats = await store.getSharedFactsStats();
            assertEqual(sharedStats.reduce((n, r) => n + r.factCount, 0), 1, "shared stats count only the open shared row");
            const future = new Date(Date.now() + 60_000);
            assertEqual(await store.forcePurgeFacts({ cutoff: future, keyPrefix: `${p}/`, limit: 1 }), 1, "force-purge selects an open tombstone first");
            assertEqual(await store.forcePurgeFacts({ cutoff: future, keyPrefix: `${p}/` }), 0, "force-purge never counts the unclassified tombstones");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts WHERE session_id = $1 AND deleted_at IS NOT NULL`, [unc]))[0].n, 2, "both unclassified tombstones remain");

            const all = await store.deleteFact({ key: `${p}/%`, pattern: true, scope: "all", unrestricted: true });
            assertEqual(all.deleted, 3, "an all-scope delete removes only open rows");
            const sharedDel = await store.deleteFact({ key: `${p}/%`, pattern: true, scope: "shared" });
            assertEqual(sharedDel.deleted, 0, "a shared-scope delete leaves the unclassified shared row");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts WHERE session_id = $1 AND deleted_at IS NULL`, [unc]))[0].n, 3, "every live unclassified row survives");
        });
    });

    it("F3: the current SQL entry points enforce the same rule, with no readiness check", { timeout: TIMEOUT }, async () => {
        await withSchema("legacy", async (store, env, schema) => {
            const p = `ipf-leg-${Date.now()}`;
            const mgd = `${p}-mgd`;
            const unc = `${p}-unc`;
            await store.markIdentityManagedSessions(asManaged([mgd]));
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: unc });
            await store.storeFact({ key: `${p}/su`, value: 1, shared: true, sessionId: unc });
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: mgd });
            const fn = (name) => `"${schema}".${name}_v2`;

            const read = await sql(env, `SELECT session_id FROM ${fn("facts_read_facts")}('accessible', NULL, NULL, $1, NULL, NULL, NULL, 50, TRUE, NULL)`, [`${p}/%`]);
            assertEqual(JSON.stringify(read.map((r) => r.session_id)), JSON.stringify([mgd]), "a unrestricted read returns only the open row");
            const uncrawled = await sql(env, `SELECT session_id FROM ${fn("facts_read_uncrawled")}($1, 50)`, [`${p}/`]);
            assertEqual(JSON.stringify(uncrawled.map((r) => r.session_id)), JSON.stringify([mgd]), "a crawl queue returns only the open row");
            const purgeAll = await sql(env, `SELECT ${fn("facts_delete_fact")}($1, TRUE, 'all', NULL, TRUE) AS n`, [`${p}/%`]);
            assertEqual(Number(purgeAll[0].n), 1, "a all-scope delete removes only the open row");
            const targeted = await sql(env, `SELECT ${fn("facts_delete_fact")}($1, FALSE, NULL, NULL, FALSE) AS n`, [`session:${unc}:${p}/a`]);
            assertEqual(Number(targeted[0].n), 0, "a targeted delete with no session cannot remove an unclassified row");
            const takeover = JSON.stringify([{ scopeKey: `shared:${p}/su`, key: `${p}/su`, value: 2, agentId: null, sessionId: mgd, shared: true, transient: false, tags: [] }]);
            await rejectsWith(sql(env, `SELECT ${fn("facts_store_fact")}($1::jsonb)`, [takeover]), "42501", "a write over an unclassified session's shared key");
            await rejectsWith(sql(env, `SELECT ${fn("facts_store_fact_guarded")}($1::jsonb)`,
                [JSON.stringify([{ scopeKey: `session:${unc}:${p}/x`, key: `${p}/x`, value: 1, sessionId: unc, shared: false, transient: true, tags: [] }])]),
                "42501", "a guarded write aimed at an unclassified session");
            await rejectsWith(sql(env, `SELECT ${fn("facts_delete_fact_guarded")}($1, TRUE, 'session', $2, FALSE)`, [`${p}/%`, unc]), "42501", "a guarded delete aimed at an unclassified session");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts WHERE session_id = $1 AND deleted_at IS NULL`, [unc]))[0].n, 2, "every unclassified row survives");
            assertEqual((await sql(env, `SELECT value FROM "${schema}".facts WHERE scope_key = $1`, [`shared:${p}/su`]))[0].value, 1, "the shared row was not taken over");
        });
    });

    it("F3: after the upgrade every entry point an older SDK calls refuses, so old processes cannot overlap", { timeout: TIMEOUT }, async () => {
        await withSchema("cutover", async (store, env, schema) => {
            const p = `ipf-cut-${Date.now()}`;
            await store.markIdentityManagedSessions(asManaged([`${p}-mgd`]));
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: `${p}-mgd` });
            const fn = (name) => `"${schema}".${name}`;
            const fact = JSON.stringify([{ scopeKey: `shared:${p}/s`, key: `${p}/s`, value: 1, agentId: null, sessionId: null, shared: true, transient: false, tags: [] }]);
            const legacy = [
                [`SELECT ${fn("facts_store_fact")}($1::jsonb)`, [fact]],
                [`SELECT ${fn("facts_store_fact_guarded")}($1::jsonb)`, [fact]],
                [`SELECT * FROM ${fn("facts_read_facts")}('accessible', NULL, NULL, NULL, NULL, NULL, NULL, 50, TRUE, NULL)`, []],
                [`SELECT ${fn("facts_delete_fact")}($1, TRUE, 'all', NULL, TRUE)`, [`${p}/%`]],
                [`SELECT ${fn("facts_delete_fact_guarded")}($1, TRUE, 'all', NULL, TRUE)`, [`${p}/%`]],
                [`SELECT ${fn("facts_delete_session_facts")}($1)`, [`${p}-mgd`]],
                [`SELECT * FROM ${fn("facts_get_session_facts_stats")}($1)`, [`${p}-mgd`]],
                [`SELECT * FROM ${fn("facts_get_shared_facts_stats")}()`, []],
                [`SELECT * FROM ${fn("facts_read_uncrawled")}($1, 50)`, [`${p}/`]],
                [`SELECT * FROM ${fn("facts_tombstone_stats")}(0)`, []],
                [`SELECT * FROM ${fn("facts_unregistered_session_ids")}(NULL, 10)`, []],
                [`SELECT * FROM ${fn("facts_set_crawled_by_prefix")}($1, TRUE)`, [`${p}/`]],
                [`SELECT ${fn("facts_force_purge")}(now(), TRUE, NULL, 10)`, []],
                [`SELECT ${fn("facts_private_registry_ready")}()`, []],
            ];
            for (const [text, params] of legacy) {
                await rejectsWith(sql(env, text, params), "55000", `legacy call ${text.slice(0, 60)}`);
            }
            const rows = await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts WHERE key LIKE $1 AND deleted_at IS NULL`, [`${p}/%`]);
            assertEqual(rows[0].n, 1, "no legacy call wrote or deleted anything");
            const read = await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true });
            assertEqual(read.count, 1, "the current SDK still reads through the new entry points");
        });
    });

    it("F3: publish-skill-as-fact writes through the publisher routine and cannot take over a private session's shared key", { timeout: TIMEOUT }, async () => {
        await withSchema("publish", async (store, env, schema) => {
            const p = `ipf-pub-${Date.now()}`;
            await store.markIdentityPrivateSessions([`${p}-ida`]);
            await sql(env, `INSERT INTO "${schema}".facts (scope_key, key, value, session_id, shared, transient) VALUES ($1, $2, '1'::jsonb, $3, TRUE, FALSE)`,
                [`shared:skills/${p}/held`, `skills/${p}/held`, `${p}-ida`]);
            const { mkdtempSync, writeFileSync } = await import("node:fs");
            const { tmpdir } = await import("node:os");
            const path = await import("node:path");
            const { spawnSync } = await import("node:child_process");
            const dir = mkdtempSync(path.join(tmpdir(), "pskill-"));
            const file = path.join(dir, "SKILL.md");
            writeFileSync(file, "---\nname: t\ndescription: test skill\n---\nbody\n");
            const script = new URL("../../../../scripts/publish-skill-as-fact.mjs", import.meta.url).pathname;
            const run = (key) => spawnSync(process.execPath, [script, file, "--key", key], {
                env: { ...process.env, DATABASE_URL: env.store, PILOTSWARM_FACTS_SCHEMA: schema }, encoding: "utf8",
            });
            const held = run(`skills/${p}/held`);
            assert(held.status !== 0, "publishing over a private session's key fails");
            assertEqual((await sql(env, `SELECT value, session_id FROM "${schema}".facts WHERE scope_key = $1`, [`shared:skills/${p}/held`]))[0].value, 1, "the private row is untouched");
            const fresh = run(`skills/${p}/new`);
            assertEqual(fresh.status, 0, `a new key publishes: ${fresh.stderr}`);
            const row = (await sql(env, `SELECT value, session_id, shared, transient FROM "${schema}".facts WHERE scope_key = $1`, [`shared:skills/${p}/new`]))[0];
            assertEqual(row.value.name, "t", "the skill value is stored");
            assertEqual(row.session_id, null, "a published skill has no owning session");
            assertEqual(row.transient, false, "a published skill is not transient");
        });
    });

    it("N3: an app rollback keeps the guards; an older migrator and marker writer change nothing", { timeout: TIMEOUT }, async () => {
        await withSchema("rollback", async (store, env, schema) => {
            const p = `ipf-rb-${Date.now()}`;
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: `${p}-unc` });
            // An older release runs its own (shorter) forward-only migration list against the newer schema.
            const older = FACTS_MIGRATIONS(schema).filter((m) => m.version < "0016");
            await runMigrations(store.pool, schema, older, 0x66_61_63);
            // The previous release's marker write lands on the stub table and authorizes nothing.
            await sql(env, `INSERT INTO "${schema}".facts_private_registry_state (id) VALUES (TRUE) ON CONFLICT DO NOTHING`);
            const fact = JSON.stringify([{ scopeKey: `shared:${p}/s`, key: `${p}/s`, value: 1, agentId: null, sessionId: null, shared: true, transient: false, tags: [] }]);
            await rejectsWith(sql(env, `SELECT "${schema}".facts_store_fact($1::jsonb)`, [fact]), "55000", "the old entry point still refuses");
            const read = await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true });
            assertEqual(read.count, 0, "the unclassified row stays private");
            const v = await sql(env, `SELECT max(version) AS v FROM "${schema}".schema_migrations`);
            assert(v[0].v >= "0018", "the schema stays at the cutover version");
        });
    });

    it("N7: operators can count the shared facts that are visible, private and waiting for classification", { timeout: TIMEOUT }, async () => {
        await withSchema("n7", async (store, env, schema) => {
            const p = `ipf-n7-${Date.now()}`;
            await store.markIdentityManagedSessions(asManaged([`${p}-mgd`]));
            await store.markIdentityPrivateSessions([`${p}-ida`]);
            await store.storeFact({ key: `${p}/m1`, value: 1, sessionId: `${p}-mgd`, shared: true });
            await store.storeFact({ key: `${p}/n1`, value: 1, shared: true });
            for (const [k, sid] of [["u1", `${p}-u1`], ["u2", `${p}-u1`], ["u3", `${p}-u2`], ["i1", `${p}-ida`]]) {
                await sql(env, `INSERT INTO "${schema}".facts (scope_key, key, value, session_id, shared, transient) VALUES ($1, $2, '1'::jsonb, $3, TRUE, FALSE)`,
                    [`shared:${p}/${k}`, `${p}/${k}`, sid]);
            }
            // Session-scoped rows and tombstones are not shared facts and are not counted.
            await store.storeFact({ key: `${p}/s1`, value: 1, sessionId: `${p}-u1` });
            await store.storeFact({ key: `${p}/d1`, value: 1, sessionId: `${p}-mgd`, shared: true });
            await store.deleteFact({ key: `${p}/d1`, shared: true, sessionId: `${p}-mgd` });
            const v = await store.getSharedFactsVisibility();
            assertEqual(v.visible, 2, "managed and sessionless shared facts are visible");
            assertEqual(v.private, 1, "a Run-as-me session's shared fact is private");
            assertEqual(v.unclassified, 3, "unclassified sessions' shared facts are hidden");
            assertEqual(v.unclassifiedSessions, 2, "two sessions wait for classification");
            // Rows written before the upgrade: the catalog gives the session a legacy incarnation, which may adopt them.
            await store.markIdentityManagedSessions([{ sessionId: `${p}-u1`, incarnation: `legacy:${p}-u1` }]);
            const after = await store.getSharedFactsVisibility();
            assertEqual(after.visible, 4, "a confirmed managed session's facts become visible");
            assertEqual(after.unclassified, 1, "the rest stay hidden");
        });
    });

    it("N3: there is no readiness marker to reuse; a late write stays private until a later pass classifies it", { timeout: TIMEOUT }, async () => {
        await withSchema("late", async (store, env, schema) => {
            const p = `ipf-late-${Date.now()}`;
            // An older backfiller's marker write still lands harmlessly; nothing reads it.
            await sql(env, `INSERT INTO "${schema}".facts_private_registry_state (id) VALUES (TRUE) ON CONFLICT DO NOTHING`);
            const identities = { [`${p}-mgd`]: { mode: "managed" }, [`${p}-usr`]: { mode: "user" }, [`${p}-late`]: { mode: "managed" }, [`${p}-w`]: { mode: "managed" }, [`${p}-wu`]: { mode: "user" } };
            const asked = [];
            const catalog = {
                getSessionIdentities: async (ids, opts) => {
                    asked.push(opts?.includeDeleted === true);
                    return new Map(ids.filter((id) => identities[id]).map((id) => [id, { incarnation: `legacy:${id}`, ...identities[id] }]));
                },
            };
            for (const sid of ["mgd", "usr", "gone"]) await store.storeFact({ key: `${p}/a`, value: 1, sessionId: `${p}-${sid}` });
            const first = await backfillIdentityPrivateSessions(catalog, store);
            assertEqual(first.ready, true, "every session row was classified");
            assert(asked.length > 0 && asked.every(Boolean), "deleted sessions are looked up too");
            assertEqual(JSON.stringify(first.marked.sort()), JSON.stringify([`${p}-gone`, `${p}-usr`]), "Run-as-me and unknown sessions are marked private");
            assertEqual(JSON.stringify(first.managed), JSON.stringify([`${p}-mgd`]), "only a catalog managed session is marked managed");

            // A write after the pass reported ready, with no write-time classifier (an older SDK, say).
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: `${p}-late` });
            const sessionsOf = async () => (await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true })).facts.map((f) => f.sessionId).sort();
            assertEqual(JSON.stringify(await sessionsOf()), JSON.stringify([`${p}-mgd`]), "the late row is private although the last pass said ready");
            const second = await backfillIdentityPrivateSessions(catalog, store);
            assertEqual(JSON.stringify(second.managed), JSON.stringify([`${p}-late`]), "the next pass classifies the late row");
            assertEqual(JSON.stringify(await sessionsOf()), JSON.stringify([`${p}-late`, `${p}-mgd`]));

            store.setSessionClassifier(createFactSessionClassifier(catalog));
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: `${p}-w` });
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: `${p}-wu` });
            assertEqual(JSON.stringify(await sessionsOf()), JSON.stringify([`${p}-late`, `${p}-mgd`, `${p}-w`]), "a write classifies its session at once: managed opens, Run-as-me stays private");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts_private_sessions WHERE session_id = $1`, [`${p}-wu`]))[0].n, 1, "the Run-as-me writer is recorded private");
        });
    });

    it("F4: every write asks the catalog again; a managed mark never outlives a change to Run-as-me, and a failed lookup refuses", { timeout: TIMEOUT }, async () => {
        await withSchema("reclass", async (store, env, schema) => {
            const p = `ipf-reclass-${Date.now()}`;
            const sid = `${p}-reused`;
            const identities = { [sid]: { mode: "managed" } };
            let fail = false;
            store.setSessionClassifier(createFactSessionClassifier({
                getSessionIdentities: async (ids) => {
                    if (fail) throw new Error("catalog unavailable");
                    return new Map(ids.filter((id) => identities[id]).map((id) => [id, { incarnation: `legacy:${id}`, ...identities[id] }]));
                },
            }));
            const sessionsOf = async () => (await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true })).facts.map((f) => f.sessionId);
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
            assertEqual(JSON.stringify(await sessionsOf()), JSON.stringify([sid]), "a managed writer is open");

            // The id now names a Run-as-me session (reuse after purge, a restore or an import).
            identities[sid] = { mode: "user" };
            await store.storeFact({ key: `${p}/b`, value: 2, sessionId: sid });
            assertEqual(JSON.stringify(await sessionsOf()), "[]", "the next write re-classifies: the stale managed mark is gone");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts_managed_sessions WHERE session_id = $1`, [sid]))[0].n, 0);

            // A lookup that fails must not leave an earlier managed mark in force.
            const other = `${p}-mgd`;
            identities[other] = { mode: "managed" };
            await store.storeFact({ key: `${p}/c`, value: 3, sessionId: other });
            fail = true;
            let refused = null;
            try { await store.storeFact({ key: `${p}/d`, value: 4, sessionId: other }); } catch (err) { refused = err; }
            assert(refused, "a write whose session cannot be classified is refused");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts WHERE key = $1`, [`${p}/d`]))[0].n, 0, "nothing was written");
        });
    });
});

/**
 * Connection A holds an uncommitted change; `run` starts a store call on another connection, which must wait on A.
 * A then commits and the store call's outcome is returned.
 */
async function raceAfterCommit(env, schema, holdSql, holdParams, run) {
    const { default: pg } = await import("pg");
    const a = new pg.Client({ connectionString: env.store });
    const probe = new pg.Client({ connectionString: env.store });
    await a.connect();
    await probe.connect();
    try {
        await a.query("BEGIN");
        await a.query(holdSql, holdParams);
        const xid = (await a.query("SELECT backend_xid::text AS xid FROM pg_stat_activity WHERE pid = pg_backend_pid()")).rows[0].xid;
        const outcome = run().then(() => null, (err) => err);
        for (let i = 0; ; i++) {
            const waiting = await probe.query("SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'transactionid' AND transactionid::text = $1", [xid]);
            if (waiting.rowCount > 0) break;
            if (i > 200) throw new Error("the store call never waited on the open transaction");
            await new Promise((r) => setTimeout(r, 25));
        }
        await a.query("COMMIT");
        return await outcome;
    } finally {
        await a.end().catch(() => {});
        await probe.end().catch(() => {});
    }
}

describe("N6: the write-time check runs on the row the write actually meets", () => {
    for (const contract of ["legacy", "guarded"]) {
        it(`${contract}: a concurrent insert by an unclassified session at the same key is not taken over`, { timeout: TIMEOUT }, async () => {
            await withSchema(`race_${contract}`, async (store, env, schema) => {
                const p = `ipf-race-${contract}-${Date.now()}`;
                const mgd = `${p}-mgd`;
                const unc = `${p}-unc`;
                await store.markIdentityManagedSessions(asManaged([mgd]));
                const opts = contract === "guarded" ? { guardPrivate: true } : undefined;
                const err = await raceAfterCommit(env, schema,
                    `INSERT INTO "${schema}".facts (scope_key, key, value, session_id, shared, transient) VALUES ($1, $2, '1'::jsonb, $3, TRUE, FALSE)`,
                    [`shared:${p}/k`, `${p}/k`, unc],
                    () => store.storeFact({ key: `${p}/k`, value: 2, shared: true, sessionId: mgd }, opts));
                assertEqual(err?.code, "IDENTITY_SESSION_DENIED", `the write over the concurrent row is refused: ${err?.message}`);
                const row = (await sql(env, `SELECT session_id, value FROM "${schema}".facts WHERE scope_key = $1`, [`shared:${p}/k`]))[0];
                assertEqual(row.session_id, unc, "the unclassified session still owns the key");
                assertEqual(row.value, 1, "its value is unchanged");

                // A concurrent insert by an open session is still overwritten as before.
                const mgd2 = `${p}-mgd2`;
                await store.markIdentityManagedSessions(asManaged([mgd2]));
                const ok = await raceAfterCommit(env, schema,
                    `INSERT INTO "${schema}".facts (scope_key, key, value, session_id, shared, transient) VALUES ($1, $2, '1'::jsonb, $3, TRUE, FALSE)`,
                    [`shared:${p}/m`, `${p}/m`, mgd2],
                    () => store.storeFact({ key: `${p}/m`, value: 2, shared: true, sessionId: mgd }, opts));
                assertEqual(ok, null, `an open owner's key is written: ${ok?.message}`);
            });
        });
    }

    it("guarded: a session marked private while the write runs is refused", { timeout: TIMEOUT }, async () => {
        await withSchema("race_mark", async (store, env, schema) => {
            const p = `ipf-race-mark-${Date.now()}`;
            const sid = `${p}-s`;
            await store.markIdentityManagedSessions(asManaged([sid]));
            const err = await raceAfterCommit(env, schema,
                `SELECT * FROM "${schema}".facts_bind_sessions_v2($1::jsonb)`, [JSON.stringify([{ id: sid, state: "private" }])],
                () => store.storeFact({ key: `${p}/x`, value: 1, sessionId: sid }, { guardPrivate: true }));
            assertEqual(err?.code, "IDENTITY_SESSION_DENIED", `the write is refused once the mark commits: ${err?.message}`);
            assertEqual(await crawledAt(env, `session:${sid}:${p}/x`, schema), null, "no row was written");
            assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts_managed_sessions WHERE session_id = $1`, [sid]))[0].n, 0,
                "the private mark removed the managed mark");
        });
    });
});

describe("operator force-purge and tombstone stats leave Run-as-me facts out", () => {
    it("force-purge skips private tombstones before LIMIT and in its count; stats leave them out", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const schema = `${env.factsSchema}_purge`;
        const p = `ipf-purge-${Date.now()}`;
        const store = await PgFactStore.create(env.store, schema);
        try {
            await store.initialize();
            const { priv, pub } = await seed(store, p);
            // The private session's tombstones are the oldest, so an unfiltered LIMIT would pick them first.
            for (const sid of [priv, pub]) await store.deleteFact({ key: `${p}/%`, pattern: true, scope: "session", sessionId: sid });
            await store.deleteFact({ key: `${p}/s`, shared: true });

            const stats = await store.getFactsTombstoneStats(0);
            assertEqual(stats.pendingTotal, 3, "private tombstones are not counted");
            assertEqual(stats.unreconciled, 3, "private tombstones are not counted as unreconciled");

            const future = new Date(Date.now() + 60_000);
            assertEqual(await store.forcePurgeFacts({ cutoff: future, keyPrefix: `${p}/`, limit: 2 }), 2, "the LIMIT fills with non-private tombstones");
            assertEqual(await store.forcePurgeFacts({ cutoff: future, keyPrefix: `${p}/` }), 1, "the purge count holds only non-private rows");
            const left = await sql(env, `SELECT session_id FROM "${schema}".facts WHERE deleted_at IS NOT NULL ORDER BY session_id`);
            assertEqual(JSON.stringify(left.map((r) => r.session_id)), JSON.stringify([priv, priv]), "both private tombstones remain");
            assertEqual((await store.getFactsTombstoneStats(0)).pendingTotal, 0, "nothing non-private is pending");
        } finally {
            await store.close();
            await sql(env, `DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
    });
});

describe("Security 13 F4: one classification per session, revalidated without waiting for a write", () => {
    const catalogOf = (identities) => ({
        getSessionIdentities: async (ids) => new Map(ids.filter((id) => identities[id]).map((id) => [id, { incarnation: `legacy:${id}`, ...identities[id] }])),
    });
    const classOf = async (env, schema, sid) =>
        (await sql(env, `SELECT state FROM "${schema}".facts_session_class WHERE session_id = $1`, [sid]))[0]?.state ?? null;

    it("a stale managed mark (ID reuse, restore, missing catalog row) is withdrawn by the next pass before any new write", { timeout: TIMEOUT }, async () => {
        await withSchema("stale", async (store, env, schema) => {
            const p = `ipf-stale-${Date.now()}`;
            const [reused, gone, kept] = [`${p}-reused`, `${p}-gone`, `${p}-kept`];
            const identities = { [reused]: { mode: "managed" }, [gone]: { mode: "managed" }, [kept]: { mode: "managed" } };
            for (const sid of [reused, gone, kept]) await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid, shared: false });
            await backfillIdentityPrivateSessions(catalogOf(identities), store);
            const sessionsOf = async () => (await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true })).facts.map((f) => f.sessionId).sort();
            assertEqual(JSON.stringify(await sessionsOf()), JSON.stringify([gone, kept, reused]), "all three start managed");

            // The catalog changes under the marks: an id now names a Run-as-me session, another row is gone.
            identities[reused] = { mode: "user" };
            delete identities[gone];
            const pass = await backfillIdentityPrivateSessions(catalogOf(identities), store);
            assertEqual(pass.ready, true);
            assertEqual(JSON.stringify(await sessionsOf()), JSON.stringify([kept]), "the pass withdrew both stale managed marks with no new write");
            assertEqual(await classOf(env, schema, reused), "private", "a reused id is private");
            assertEqual(await classOf(env, schema, gone), "private", "a catalog-unknown id is private");
            const future = new Date(Date.now() + 60_000);
            await sql(env, `UPDATE "${schema}".facts SET deleted_at = now() - interval '1 hour'`);
            assertEqual(await store.forcePurgeFacts({ cutoff: future, keyPrefix: `${p}/` }), 1, "an operator purge reaches only the revalidated managed row");
        });
    });

    it("the write-time classifier withdraws a managed mark when the catalog no longer knows the session", { timeout: TIMEOUT }, async () => {
        await withSchema("wunk", async (store, env, schema) => {
            const p = `ipf-wunk-${Date.now()}`;
            const sid = `${p}-s`;
            const identities = { [sid]: { mode: "managed" } };
            store.setSessionClassifier(createFactSessionClassifier(catalogOf(identities)));
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
            assertEqual(await classOf(env, schema, sid), "managed");
            delete identities[sid];
            await store.storeFact({ key: `${p}/b`, value: 1, sessionId: sid });
            assertEqual(await classOf(env, schema, sid), "pending", "the managed mark is withdrawn; the rows wait for the next pass, private");
            assertEqual((await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true })).count, 0);
        });
    });

    for (const first of ["managed", "private"]) {
        it(`concurrent classification ends private when the ${first} mark commits first`, { timeout: TIMEOUT }, async () => {
            await withSchema(`cls_${first}`, async (store, env, schema) => {
                const sid = `ipf-cls-${first}-${Date.now()}`;
                const entry = first === "managed" ? { id: sid, state: "managed", incarnation: `inc-${sid}` } : { id: sid, state: "private" };
                const err = await raceAfterCommit(env, schema, `SELECT * FROM "${schema}".facts_bind_sessions_v2($1::jsonb)`, [JSON.stringify([entry])],
                    () => (first === "managed" ? store.markIdentityPrivateSessions([sid]) : store.markIdentityManagedSessions(asManaged([sid]))));
                assertEqual(err, null, `${err?.message}`);
                assertEqual(await classOf(env, schema, sid), "private", "one row per session; private wins");
                assertEqual((await sql(env, `SELECT count(*)::int AS n FROM "${schema}".facts_managed_sessions WHERE session_id = $1`, [sid]))[0].n, 0);
            });
        });
    }

    it("a direct managed-mark insert is refused; only the classifier function records classes", { timeout: TIMEOUT }, async () => {
        await withSchema("direct", async (store, env, schema) => {
            let err = null;
            try { await sql(env, `INSERT INTO "${schema}".facts_managed_sessions (session_id) VALUES ('x')`); } catch (e) { err = e; }
            assert(err, "a direct registry insert (an older SDK's path) is refused");
            assertEqual(await classOf(env, schema, "x"), null);
        });
    });

    it("the upgrade withdraws every existing managed mark and keeps private marks; reset withdraws managed marks again", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const schema = `${env.factsSchema}_f4up`;
        const store = await PgFactStore.create(env.store, schema);
        try {
            const older = FACTS_MIGRATIONS(schema).filter((m) => m.version < "0020");
            await runMigrations(store.pool, schema, older, 0x66_61_63);
            await sql(env, `INSERT INTO "${schema}".facts_managed_sessions (session_id) VALUES ('m1'), ('m2')`);
            await sql(env, `INSERT INTO "${schema}".facts_private_sessions (session_id) VALUES ('p1')`);
            await store.initialize();
            const rows = await sql(env, `SELECT session_id, state FROM "${schema}".facts_session_class ORDER BY session_id`);
            assertEqual(JSON.stringify(rows), JSON.stringify([{ session_id: "p1", state: "private" }]), "managed marks are revalidated after the cutover");

            await store.markIdentityManagedSessions(asManaged(["m3"]));
            await store.resetIdentityManagedSessions();
            const after = await sql(env, `SELECT session_id, state FROM "${schema}".facts_session_class ORDER BY session_id`);
            assertEqual(JSON.stringify(after), JSON.stringify([{ session_id: "m3", state: "pending" }, { session_id: "p1", state: "private" }]),
                "reset withdraws managed marks to pending, never private ones");
        } finally {
            await store.close();
            await sql(env, `DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
    });
});

describe("Security 15 F4: session classes are bound to the catalog incarnation", () => {
    const catalogOf = (identities) => ({
        getSessionIdentities: async (ids) => new Map(ids.filter((id) => identities[id]).map((id) => [id, { ...identities[id] }])),
    });
    const classRow = async (env, schema, sid) =>
        (await sql(env, `SELECT state, incarnation FROM "${schema}".facts_session_class WHERE session_id = $1`, [sid]))[0] ?? null;
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? String(e); } };
    const visible = async (store, prefix) =>
        (await store.readFacts({ keyPattern: `${prefix}/%` }, { unrestricted: true })).facts.map((f) => f.sessionId).sort();

    it("an id reused by another owner reaches none of the earlier rows, before any pass, on write and on every read path", { timeout: TIMEOUT }, async () => {
        await withSchema("reuse", async (store, env, schema) => {
            const p = `ipf-reuse-${Date.now()}`;
            const sid = `${p}-s`;
            const peer = `${p}-peer`;
            const identities = { [sid]: { mode: "managed", incarnation: "inc-old" }, [peer]: { mode: "managed", incarnation: "inc-peer" } };
            store.setSessionClassifier(createFactSessionClassifier(catalogOf(identities)));
            await store.storeFact({ key: `${p}/secret`, value: "old", sessionId: sid });
            assertEqual(JSON.stringify(await visible(store, p)), JSON.stringify([sid]));

            // The id is reused by a new session of another owner; no classification pass has run.
            identities[sid] = { mode: "user", incarnation: "inc-new" };
            const denied = "IDENTITY_SESSION_DENIED";
            assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%`, scope: "session" }, { readerSessionId: sid })), denied, "the reader path refuses");
            assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: sid, excludeShared: true })), denied, "the same-tree path refuses");
            assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: peer, grantedSessionIds: [sid] })), denied, "a grant of the id refuses");
            assertEqual(await codeOf(store.storeFact({ key: `${p}/secret`, value: "new", sessionId: sid })), denied, "a write refuses");
            assertEqual(await codeOf(store.deleteFact({ key: `${p}/secret`, sessionId: sid })), denied, "a delete refuses");
            const row = await classRow(env, schema, sid);
            assertEqual(row.state, "private", "the earlier rows are closed for good");
            assertEqual(row.incarnation, "inc-old", "and stay bound to the earlier session");
            assertEqual(JSON.stringify(await visible(store, p)), "[]");
            const stored = await sql(env, `SELECT value FROM "${schema}".facts WHERE key = $1`, [`${p}/secret`]);
            assertEqual(JSON.stringify(stored.map((r) => r.value)), JSON.stringify(["old"]), "nothing was overwritten or deleted");
        });
    });

    it("a failed catalog lookup refuses reads and deletes as well as writes", { timeout: TIMEOUT }, async () => {
        await withSchema("lookupfail", async (store, env, schema) => {
            const p = `ipf-lf-${Date.now()}`;
            const sid = `${p}-s`;
            let fail = false;
            store.setSessionClassifier(createFactSessionClassifier({
                getSessionIdentities: async (ids) => {
                    if (fail) throw new Error("catalog unavailable");
                    return new Map(ids.map((id) => [id, { mode: "managed", incarnation: `inc-${id}` }]));
                },
            }));
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
            fail = true;
            const denied = "IDENTITY_SESSION_DENIED";
            assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%`, scope: "session" }, { readerSessionId: sid })), denied);
            assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: sid, excludeShared: true })), denied);
            assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%` }, { grantedSessionIds: [sid] })), denied);
            assertEqual(await codeOf(store.deleteFact({ key: `${p}/a`, sessionId: sid })), denied);
            assertEqual(await codeOf(store.storeFact({ key: `${p}/b`, value: 2, sessionId: sid })), denied);
        });
    });

    it("a reused id with no stored facts binds the new session; a same-incarnation rebind reopens after a reset", { timeout: TIMEOUT }, async () => {
        await withSchema("rebind", async (store, env, schema) => {
            const p = `ipf-rebind-${Date.now()}`;
            const [empty, held] = [`${p}-empty`, `${p}-held`];
            assertEqual(JSON.stringify(await store.bindIdentitySessions([{ sessionId: empty, mode: "managed", incarnation: "a" }])), "[]");
            assertEqual(JSON.stringify(await store.bindIdentitySessions([{ sessionId: empty, mode: "managed", incarnation: "b" }])), "[]",
                "no facts: nothing to protect");
            assertEqual(JSON.stringify(await classRow(env, schema, empty)), JSON.stringify({ state: "managed", incarnation: "b" }));

            await store.markIdentityManagedSessions([{ sessionId: held, incarnation: "h" }]);
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: held });
            await store.resetIdentityManagedSessions();
            assertEqual(JSON.stringify(await classRow(env, schema, held)), JSON.stringify({ state: "pending", incarnation: "h" }), "reset keeps the incarnation");
            assertEqual(JSON.stringify(await visible(store, p)), "[]", "pending is closed");
            await store.markIdentityManagedSessions([{ sessionId: held, incarnation: "h" }]);
            assertEqual(JSON.stringify(await visible(store, p)), JSON.stringify([held]), "the same session reopens");
        });
    });

    it("rows written before any binding adopt only a legacy incarnation", { timeout: TIMEOUT }, async () => {
        await withSchema("legacyinc", async (store, env, schema) => {
            const p = `ipf-li-${Date.now()}`;
            const [old, fresh] = [`${p}-old`, `${p}-fresh`];
            for (const sid of [old, fresh]) await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
            const mismatched = await store.bindIdentitySessions([
                { sessionId: old, mode: "managed", incarnation: `legacy:${old}` },
                { sessionId: fresh, mode: "managed", incarnation: `inc-${fresh}` },
            ]);
            assertEqual(JSON.stringify(mismatched), JSON.stringify([fresh]), "a session created after the upgrade cannot adopt unbound rows");
            assertEqual((await classRow(env, schema, fresh)).state, "private");
            assertEqual(JSON.stringify(await visible(store, p)), JSON.stringify([old]));
        });
    });

    it("the class table refuses a change of incarnation, of session id, and a private session becoming managed", { timeout: TIMEOUT }, async () => {
        await withSchema("classtrg", async (store, env, schema) => {
            await store.markIdentityManagedSessions([{ sessionId: "m", incarnation: "i" }]);
            await store.markIdentityPrivateSessions(["q"]);
            const t = `"${schema}".facts_session_class`;
            assertEqual(await codeOf(sql(env, `UPDATE ${t} SET incarnation = 'j' WHERE session_id = 'm'`)), "42501");
            assertEqual(await codeOf(sql(env, `UPDATE ${t} SET session_id = 'm2' WHERE session_id = 'm'`)), "42501");
            assertEqual(await codeOf(sql(env, `UPDATE ${t} SET state = 'managed', incarnation = 'k' WHERE session_id = 'q'`)), "42501");
            assertEqual(await codeOf(store.bindIdentitySessions([{ sessionId: "q", mode: "managed", incarnation: "k" }])), null);
            assertEqual((await classRow(env, schema, "q")).state, "private", "binding never reopens a private session");
        });
    });

    it("the periodic pass closes a managed mark whose catalog incarnation changed, before any new write", { timeout: TIMEOUT }, async () => {
        await withSchema("revalinc", async (store, env, schema) => {
            const p = `ipf-ri-${Date.now()}`;
            const [sid, kept] = [`${p}-s`, `${p}-kept`];
            const identities = { [sid]: { mode: "managed", incarnation: "inc-1" }, [kept]: { mode: "managed", incarnation: "inc-k" } };
            store.setSessionClassifier(createFactSessionClassifier(catalogOf(identities)));
            for (const id of [sid, kept]) await store.storeFact({ key: `${p}/a`, value: 1, sessionId: id });
            identities[sid] = { mode: "managed", incarnation: "inc-2" };
            const pass = await backfillIdentityPrivateSessions(catalogOf(identities), store);
            assert(pass.marked.includes(sid), "the pass reports the mismatched session");
            assertEqual(JSON.stringify(await visible(store, p)), JSON.stringify([kept]));
            assertEqual(JSON.stringify(await classRow(env, schema, sid)), JSON.stringify({ state: "private", incarnation: "inc-1" }));
        });
    });
});

describe("Security 13 F3: a least-privilege publisher reaches only the guarded store", () => {
    const asRole = async (env, role, password, fn) => {
        const { default: pg } = await import("pg");
        const url = new URL(env.store);
        url.username = role;
        url.password = password;
        const client = new pg.Client({ connectionString: url.toString(), application_name: "f3-publisher" });
        await client.connect();
        try { return await fn(client); } finally { await client.end(); }
    };
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? String(e); } };

    it("the publisher cannot write the table or classify; the guarded store works; the inventory lists it and its backend", { timeout: TIMEOUT }, async () => {
        await withSchema("f3pub", async (store, env, schema) => {
            const s = `"${schema}"`;
            const role = `f3_pub_${Date.now()}`;
            const password = `pw-${Math.random().toString(36).slice(2)}`;
            await sql(env, `CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
            try {
                await sql(env, `GRANT USAGE ON SCHEMA ${s} TO ${role}`);
                await sql(env, `GRANT EXECUTE ON FUNCTION ${s}.facts_store_fact_guarded_v2(jsonb) TO ${role}`);
                await store.markIdentityPrivateSessions(["f3-ida"]);
                await asRole(env, role, password, async (c) => {
                    assertEqual(await codeOf(c.query(
                        `INSERT INTO ${s}.facts (scope_key, key, value, shared) VALUES ('shared:f3/raw', 'f3/raw', '1', true)`)),
                    "42501", "a direct table write is refused");
                    assertEqual(await codeOf(c.query(`SELECT count(*) FROM ${s}.facts`)), "42501", "a direct table read is refused");
                    const fact = { scopeKey: "shared:f3/ok", key: "f3/ok", value: 1, agentId: null, sessionId: null, shared: true, transient: false, tags: [] };
                    assertEqual(await codeOf(c.query(`SELECT ${s}.facts_store_fact_guarded_v2($1::jsonb)`, [JSON.stringify([fact])])), null,
                        "the guarded store works for the publisher");
                    const priv = { ...fact, scopeKey: "f3-ida:f3/x", key: "f3/x", sessionId: "f3-ida", shared: false };
                    assertEqual(await codeOf(c.query(`SELECT ${s}.facts_store_fact_guarded_v2($1::jsonb)`, [JSON.stringify([priv])])), "42501",
                        "the guarded store still refuses a private session");
                    assertEqual(await codeOf(c.query(`SELECT * FROM ${s}.facts_bind_sessions_v2('[{"id":"f3-x","state":"managed","incarnation":"x"}]'::jsonb)`)), "42501",
                        "the publisher cannot bind a class");
                    assertEqual(await codeOf(c.query(`SELECT ${s}.facts_classify_sessions_v2(ARRAY['f3-x'], ARRAY[]::text[], ARRAY[]::text[])`)), "42501",
                        "the publisher cannot classify sessions");
                    assertEqual(await codeOf(c.query(`SELECT ${s}.facts_reset_classification_v2()`)), "42501", "nor reset classification");
                    assertEqual(await codeOf(c.query(`SELECT * FROM ${s}.facts_access_inventory_v2()`)), "42501", "nor read the inventory");

                    const inv = await sql(env, `SELECT role_name, access, backend_pids FROM ${s}.facts_access_inventory_v2()`);
                    const mine = inv.filter((r) => r.role_name === role);
                    assertEqual(JSON.stringify(mine.map((r) => r.access).sort()), JSON.stringify(["execute:facts_store_fact_guarded_v2(jsonb)"]),
                        "the inventory lists the publisher's only access");
                    assertEqual(mine[0].backend_pids.length, 1, "and its open connection");
                    assert(inv.some((r) => r.access === "owner"), "the owner role is listed");
                });
                const got = await store.readFacts({ keyPattern: "f3/%", scope: "shared" }, { unrestricted: true });
                assertEqual(JSON.stringify(got.facts.map((f) => f.key)), JSON.stringify(["f3/ok"]));
            } finally {
                await sql(env, `DROP OWNED BY ${role}`).catch(() => {});
                await sql(env, `DROP ROLE IF EXISTS ${role}`);
            }
        });
    });
});

describe("Security 15 F3-PUBLISHER: the publisher has one routine, scoped to skills/", () => {
    const asRole = async (env, role, password, fn) => {
        const { default: pg } = await import("pg");
        const url = new URL(env.store);
        url.username = role;
        url.password = password;
        const client = new pg.Client({ connectionString: url.toString() });
        await client.connect();
        try { return await fn(client); } finally { await client.end(); }
    };
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? String(e); } };

    it("publishes only shared skills/ keys with no session, and refuses session rows, tombstones and every other routine", { timeout: TIMEOUT }, async () => {
        await withSchema("s15pub", async (store, env, schema) => {
            const s = `"${schema}"`;
            const role = `s15_pub_${Date.now()}`;
            const password = `pw-${Math.random().toString(36).slice(2)}`;
            await sql(env, `CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
            try {
                await sql(env, `GRANT USAGE ON SCHEMA ${s} TO ${role}`);
                await sql(env, `GRANT EXECUTE ON FUNCTION ${s}.facts_publish_skill_v2(text, jsonb, text[]) TO ${role}`);
                await store.markIdentityManagedSessions(asManaged(["s15-mgd"]));
                await store.storeFact({ key: "skills/s15/held", value: 1, shared: true, sessionId: "s15-mgd" });
                await store.storeFact({ key: "skills/s15/mine", value: 1, sessionId: "s15-mgd" });
                await store.storeFact({ key: "skills/s15/gone", value: 1, shared: true });
                await store.deleteFact({ key: "skills/s15/gone", shared: true });
                const publish = (c, key, value = { v: 2 }) =>
                    c.query(`SELECT ${s}.facts_publish_skill_v2($1, $2::jsonb, $3::text[])`, [key, JSON.stringify(value), ["skill"]]);
                await asRole(env, role, password, async (c) => {
                    assertEqual(await codeOf(publish(c, "notes/s15")), "22023", "an unrelated shared key is refused");
                    assertEqual(await codeOf(publish(c, "skillsx/s15")), "22023", "a look-alike prefix is refused");
                    assertEqual(await codeOf(publish(c, "skills/s15/held")), "42501", "a managed session's shared fact is not replaced");
                    assertEqual(await codeOf(publish(c, "skills/s15/gone")), "42501", "a tombstone is not replaced");
                    assertEqual(await codeOf(publish(c, "skills/s15/new")), null, "a new skill publishes");
                    assertEqual(await codeOf(publish(c, "skills/s15/new", { v: 3 })), null, "and republishes");
                    const fact = { scopeKey: "shared:skills/s15/x", key: "skills/s15/x", value: 1, agentId: null, sessionId: null, shared: true, transient: false, tags: [] };
                    for (const q of [
                        [`SELECT ${s}.facts_store_fact_guarded_v2($1::jsonb)`, [JSON.stringify([fact])]],
                        [`SELECT ${s}.facts_store_fact_v2($1::jsonb)`, [JSON.stringify([fact])]],
                        [`SELECT ${s}.facts_classify_sessions_v2(ARRAY['x'], ARRAY[]::text[], ARRAY[]::text[])`, []],
                        [`SELECT * FROM ${s}.facts_bind_sessions_v2('[]'::jsonb)`, []],
                        [`SELECT ${s}.facts_reset_classification_v2()`, []],
                        [`SELECT * FROM ${s}.facts_access_inventory_v2()`, []],
                        [`INSERT INTO ${s}.facts (scope_key, key, value, shared) VALUES ('shared:skills/s15/raw', 'skills/s15/raw', '1', true)`, []],
                    ]) {
                        assertEqual(await codeOf(c.query(q[0], q[1])), "42501", `refused: ${q[0].slice(0, 60)}`);
                    }
                });
                const rows = await sql(env, `SELECT scope_key, value, session_id, shared, transient, agent_id, deleted_at IS NOT NULL AS dead
                    FROM ${s}.facts WHERE key LIKE 'skills/s15/%' ORDER BY scope_key`);
                const byKey = Object.fromEntries(rows.map((r) => [r.scope_key, r]));
                assertEqual(byKey["shared:skills/s15/held"].value, 1, "the managed session's row is untouched");
                assertEqual(byKey["shared:skills/s15/held"].session_id, "s15-mgd");
                assertEqual(byKey["shared:skills/s15/gone"].dead, true, "the tombstone stays");
                const pub = byKey["shared:skills/s15/new"];
                assertEqual(JSON.stringify([pub.value, pub.session_id, pub.shared, pub.transient, pub.agent_id]),
                    JSON.stringify([{ v: 3 }, null, true, false, null]), "scope, sharing and attribution are set by the routine");
                assertEqual(rows.filter((r) => !r.scope_key.startsWith("shared:")).length, 1, "no session-scoped row was created");
            } finally {
                await sql(env, `DROP OWNED BY ${role}`).catch(() => {});
                await sql(env, `DROP ROLE IF EXISTS ${role}`);
            }
        });
    });
});

describe("Security 15 F3: only the current routines reach the fact tables; other access is refused before migrating and serving", () => {
    const catalogOf = (identities) => ({
        getSessionIdentities: async (ids) => new Map(ids.filter((id) => identities[id]).map((id) => [id, { ...identities[id] }])),
    });
    const urlAs = (env, role, password) => { const u = new URL(env.store); u.username = role; u.password = password; return u.toString(); };
    const dbOf = (env) => decodeURIComponent(new URL(env.store).pathname.slice(1));
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? String(e); } };
    const newRole = async (env, prefix, opts = "LOGIN") => {
        const role = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const password = `pw-${Math.random().toString(36).slice(2)}`;
        await sql(env, `CREATE ROLE ${role} ${opts} PASSWORD '${password}'`);
        return { role, password, url: urlAs(env, role, password) };
    };
    const dropRoles = async (env, ...roles) => {
        for (const r of roles) await sql(env, `DROP OWNED BY ${r}`).catch(() => {});
        for (const r of roles) await sql(env, `DROP ROLE IF EXISTS ${r}`).catch(() => {});
    };
    const asClient = async (url, fn) => {
        const { default: pg } = await import("pg");
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try { return await fn(client); } finally { await client.end(); }
    };
    const version = async (env, schema) => (await sql(env, `SELECT max(version) AS v FROM "${schema}".schema_migrations`))[0].v;

    it("0020 locks both old registry tables before the copy, so a concurrent private mark is kept", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const schema = `${env.factsSchema}_s15lock`;
        const store = await PgFactStore.create(env.store, schema);
        const { default: pg } = await import("pg");
        const a = new pg.Client({ connectionString: env.store });
        await a.connect();
        try {
            await runMigrations(store.pool, schema, FACTS_MIGRATIONS(schema).filter((m) => m.version < "0020"), 0x66_61_63);
            await a.query("BEGIN");
            await a.query(`INSERT INTO "${schema}".facts_private_sessions (session_id) VALUES ('s15-late')`);
            const upgrade = runMigrations(store.pool, schema, FACTS_MIGRATIONS(schema).filter((m) => m.version === "0020"), 0x66_61_63);
            let waiting = false;
            for (let i = 0; i < 100 && !waiting; i++) {
                const rows = await sql(env, `SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                     WHERE NOT l.granted AND c.relnamespace = $1::regnamespace
                       AND c.relname IN ('facts_private_sessions', 'facts_managed_sessions')`, [`"${schema}"`]);
                waiting = rows.length > 0;
                if (!waiting) await new Promise((r) => setTimeout(r, 50));
            }
            assert(waiting, "the upgrade waits on the old registry");
            await a.query("COMMIT");
            await upgrade;
            const row = await sql(env, `SELECT state FROM "${schema}".facts_session_class WHERE session_id = 's15-late'`);
            assertEqual(row[0]?.state, "private", "the private mark committed during the upgrade is kept");
        } finally {
            await a.query("ROLLBACK").catch(() => {});
            await a.end();
            await store.close();
            await sql(env, `DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
    });

    it("an owner login's direct SQL sees and changes nothing; the store API still works", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const schema = `${env.factsSchema}_s15fence`;
        const owner = await newRole(env, "s15_own");
        await sql(env, `GRANT CREATE ON DATABASE "${dbOf(env)}" TO ${owner.role}`);
        const store = await PgFactStore.create(owner.url, schema);
        try {
            await store.initialize();
            const p = `s15f-${Date.now()}`;
            const sid = `${p}-mgd`;
            store.setSessionClassifier(createFactSessionClassifier(catalogOf({ [sid]: { mode: "managed", incarnation: "inc-1" } })));
            await store.storeFact({ key: `${p}/a`, value: 1, sessionId: sid });
            await store.storeFact({ key: `${p}/s`, value: 2, shared: true });
            const tree = await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: sid, excludeShared: true });
            assertEqual(JSON.stringify(tree.facts.map((f) => f.key)), JSON.stringify([`${p}/a`]), "the same-tree read works");
            const all = await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true });
            assertEqual(all.count, 2, "the store reads its rows");

            await asClient(owner.url, async (c) => {
                for (const epoch of [null, "", "23"]) {
                    if (epoch !== null) await c.query(`SELECT set_config('pilotswarm.facts_epoch', $1, false)`, [epoch]);
                    for (const rel of ["facts", "facts_session_class", "facts_managed_sessions", "facts_private_sessions"]) {
                        assertEqual((await c.query(`SELECT count(*)::int AS n FROM "${schema}".${rel}`)).rows[0].n, 0, `${rel} reads nothing (${epoch})`);
                    }
                    assertEqual(await codeOf(c.query(`INSERT INTO "${schema}".facts (scope_key, key, value, shared) VALUES ('shared:${p}/raw', '${p}/raw', '1', true)`)),
                        "42501", "a direct fact insert is refused");
                    assertEqual(await codeOf(c.query(`INSERT INTO "${schema}".facts_session_class (session_id, state) VALUES ('${p}-x', 'managed')`)),
                        "42501", "a direct class insert is refused");
                    assertEqual((await c.query(`UPDATE "${schema}".facts SET value = '9'`)).rowCount, 0, "a direct update changes nothing");
                    assertEqual((await c.query(`DELETE FROM "${schema}".facts_session_class`)).rowCount, 0, "a direct delete changes nothing");
                }
            });
            const rows = await sql(env, `SELECT key, value FROM "${schema}".facts WHERE key LIKE $1 ORDER BY key`, [`${p}/%`]);
            assertEqual(JSON.stringify(rows.map((r) => [r.key, r.value])), JSON.stringify([[`${p}/a`, 1], [`${p}/s`, 2]]), "the rows are unchanged");
            assertEqual((await store.deleteFact({ key: `${p}/a`, sessionId: sid })).deleted, true, "the store still deletes");

        } finally {
            await store.close();
            await sql(env, `DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await sql(env, `REVOKE CREATE ON DATABASE "${dbOf(env)}" FROM ${owner.role}`).catch(() => {});
            await dropRoles(env, owner.role);
        }
    });

    it("the upgrade and every start refuse while another login can reach the tables or a guarded routine; the publisher routine is allowed", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const schema = `${env.factsSchema}_s15acl`;
        const s = `"${schema}"`;
        const store = await PgFactStore.create(env.store, schema);
        const other = await newRole(env, "s15_rd");
        const g1 = await newRole(env, "s15_g1", "NOLOGIN");
        const g2 = await newRole(env, "s15_g2", "NOLOGIN");
        const script = new URL("../../../../scripts/facts-access-preflight.mjs", import.meta.url).pathname;
        const { spawnSync } = await import("node:child_process");
        const preflight = () => spawnSync(process.execPath, [script], {
            env: { ...process.env, DATABASE_URL: env.store, PILOTSWARM_FACTS_SCHEMA: schema }, encoding: "utf8",
        });
        const refused = async (label) => {
            const fresh = await PgFactStore.create(env.store, schema);
            try {
                const err = await fresh.initialize().then(() => null, (e) => e);
                assert(err !== null, `${label}: start refused`);
                assertEqual(err.code, "FACTS_ACCESS_FENCE", `${label}: ${err?.message}`);
                assert(err.message.includes(other.role), `${label}: the role is named`);
            } finally { await fresh.close(); }
            const pre = preflight();
            assertEqual(pre.status, 1, `${label}: the preflight fails: ${pre.stderr}`);
            assert(pre.stdout.includes(other.role), `${label}: the preflight names the role`);
        };
        try {
            await runMigrations(store.pool, schema, FACTS_MIGRATIONS(schema).filter((m) => m.version < "0024"), 0x66_61_63);
            const before = await version(env, schema);
            await sql(env, `GRANT USAGE ON SCHEMA ${s} TO ${other.role}`);

            await sql(env, `GRANT SELECT (key) ON ${s}.facts TO ${other.role}`);
            await refused("a column grant");
            assertEqual(await version(env, schema), before, "the refused start migrated nothing");
            await sql(env, `REVOKE SELECT (key) ON ${s}.facts FROM ${other.role}`);

            await sql(env, `GRANT SELECT ON ${s}.facts_session_class TO ${g2.role}`);
            await sql(env, `GRANT ${g2.role} TO ${g1.role}`);
            await sql(env, `GRANT ${g1.role} TO ${other.role}`);
            await sql(env, `ALTER ROLE ${other.role} NOINHERIT`);
            await refused("a grant two memberships away");
            await sql(env, `REVOKE ${g1.role} FROM ${other.role}`);

            await sql(env, `GRANT EXECUTE ON FUNCTION ${s}.facts_store_fact_guarded_v2(jsonb) TO ${other.role}`);
            await refused("a guarded routine");
            await sql(env, `REVOKE EXECUTE ON FUNCTION ${s}.facts_store_fact_guarded_v2(jsonb) FROM ${other.role}`);

            await sql(env, `GRANT EXECUTE ON FUNCTION ${s}.facts_publish_skill_v2(text, jsonb, text[]) TO ${other.role}`);
            const clean = preflight();
            assertEqual(clean.status, 0, `the publisher alone passes the preflight: ${clean.stdout}${clean.stderr}`);
            await store.initialize();
            assert((await version(env, schema)) >= "0024", "the clean upgrade applies");

            await sql(env, `GRANT SELECT ON ${s}.facts TO ${other.role}`);
            await refused("a grant made after the upgrade");
            const inv = await sql(env, `SELECT role_name, access FROM ${s}.facts_access_inventory_v2() WHERE role_name = $1 ORDER BY access`, [other.role]);
            assertEqual(JSON.stringify(inv.map((r) => r.access)), JSON.stringify(["execute:facts_publish_skill_v2(text, jsonb, text[])", "table:facts"]),
                "the inventory reports effective access");
            const bad = await sql(env, `SELECT role_name, access FROM ${s}.facts_fence_violations_v2()`);
            assertEqual(JSON.stringify(bad.map((r) => [r.role_name, r.access])), JSON.stringify([[other.role, "table:facts"]]), "only the table grant violates");
        } finally {
            await store.close();
            await sql(env, `DROP SCHEMA IF EXISTS ${s} CASCADE`);
            await dropRoles(env, other.role, g1.role, g2.role);
        }
    });
});

describe("Security 17 F3: in identity mode the store refuses an unsafe runtime role and undrained clients", () => {
    const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
    const urlFor = (env, db, role, password) => {
        const u = new URL(env.store);
        u.pathname = `/${db}`;
        if (role) { u.username = role; u.password = password; }
        return u.toString();
    };
    const connect = async (url) => {
        const { default: pg } = await import("pg");
        const c = new pg.Client({ connectionString: url });
        await c.connect();
        return c;
    };
    const startError = async (url, schema) => {
        const store = await PgFactStore.create(url, schema);
        try { return await store.initialize().then(() => null, (e) => e); } finally { await store.close(); }
    };

    it("refuses a superuser or BYPASSRLS runtime, a live backend that can reach the tables (even with LOGIN removed), a look-alike publisher routine and a dependent outside the schema", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const db = `s17_f3_${tag}`;
        const schema = "s17_facts";
        const own = `s17_own_${tag}`;
        const other = `s17_rd_${tag}`;
        const ownPw = `pw-${Math.random().toString(36).slice(2)}`;
        const otherPw = `pw-${Math.random().toString(36).slice(2)}`;
        const ownUrl = urlFor(env, db, own, ownPw);
        const prevGate = process.env[GATE];
        await sql(env, `CREATE ROLE ${own} LOGIN PASSWORD '${ownPw}'`);
        await sql(env, `CREATE ROLE ${other} LOGIN PASSWORD '${otherPw}'`);
        await sql(env, `CREATE DATABASE ${db} OWNER ${own}`);
        process.env[GATE] = "1";
        const expectRefused = async (label, url, needle) => {
            const err = await startError(url ?? ownUrl, schema);
            assert(err !== null, `${label}: start refused`);
            assertEqual(err.code, "FACTS_ACCESS_FENCE", `${label}: ${err?.message}`);
            assert(err.message.includes(needle), `${label}: names ${needle}: ${err.message}`);
        };
        try {
            await expectRefused("a superuser runtime", urlFor(env, db), "superuser");
            await sql(env, `ALTER ROLE ${own} BYPASSRLS`);
            await expectRefused("a BYPASSRLS runtime", null, "bypassrls");
            await sql(env, `ALTER ROLE ${own} NOBYPASSRLS`);

            const ok = await PgFactStore.create(ownUrl, schema);
            await ok.initialize();
            await ok.close();
            const ownC = await connect(ownUrl);
            try {
                const su = await connect(urlFor(env, db));
                try { await expectRefused("a live superuser backend", null, "superuser"); } finally { await su.end(); }

                await ownC.query(`GRANT USAGE ON SCHEMA ${schema} TO ${other}`);
                await ownC.query(`GRANT SELECT ON ${schema}.facts TO ${other}`);
                const old = await connect(urlFor(env, db, other, otherPw));
                try {
                    await sql(env, `ALTER ROLE ${other} NOLOGIN`);
                    await expectRefused("a backend whose LOGIN was removed", null, other);
                } finally { await old.end(); }
                await ownC.query(`REVOKE SELECT ON ${schema}.facts FROM ${other}`);
                await sql(env, `ALTER ROLE ${other} LOGIN`);
                assertEqual(await startError(ownUrl, schema), null, "the drained store starts");

                await ownC.query(`CREATE FUNCTION ${schema}.facts_publish_skill_v2(p text) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM ${schema}.facts'`);
                await ownC.query(`REVOKE EXECUTE ON FUNCTION ${schema}.facts_publish_skill_v2(text) FROM PUBLIC`);
                await ownC.query(`GRANT EXECUTE ON FUNCTION ${schema}.facts_publish_skill_v2(text) TO ${other}`);
                await expectRefused("a look-alike publisher routine", null, other);
                await ownC.query(`DROP FUNCTION ${schema}.facts_publish_skill_v2(text)`);
                await ownC.query(`GRANT EXECUTE ON FUNCTION ${schema}.facts_publish_skill_v2(text, jsonb, text[]) TO ${other}`);
                assertEqual(await startError(ownUrl, schema), null, "the real publisher routine is allowed");

                await ownC.query(`CREATE SCHEMA s17_out`);
                await ownC.query(`CREATE VIEW s17_out.leak AS SELECT key FROM ${schema}.facts`);
                await expectRefused("a view outside the schema", null, "s17_out.leak");
                await ownC.query(`DROP SCHEMA s17_out CASCADE`);
                assertEqual(await startError(ownUrl, schema), null, "the clean store starts");
            } finally { await ownC.end(); }
        } finally {
            if (prevGate === undefined) delete process.env[GATE]; else process.env[GATE] = prevGate;
            await sql(env, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
            await sql(env, `DROP ROLE IF EXISTS ${own}`).catch(() => {});
            await sql(env, `DROP ROLE IF EXISTS ${other}`).catch(() => {});
        }
    });
});

describe("Security 17 F4: every global path rechecks a session against the catalog before it trusts a mark", () => {
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? String(e); } };
    const idsOf = (result, p) => result.facts.filter((f) => f.key.startsWith(`${p}/`)).map((f) => f.sessionId ?? null).sort();

    /** Seed `sid` as managed with a shared and a private fact, then reuse the id for another owner's session. */
    async function seedThenReuse(store, p, sid) {
        const identities = { [sid]: { mode: "managed", incarnation: "inc-old" } };
        store.setSessionClassifier(createFactSessionClassifier({
            getSessionIdentities: async (ids) => new Map(ids.filter((id) => identities[id]).map((id) => [id, { ...identities[id] }])),
        }));
        await store.storeFact({ key: `${p}/own`, value: "old", sessionId: sid });
        await store.storeFact({ key: `${p}/pub`, value: "old", sessionId: sid, shared: true });
        identities[sid] = { mode: "user", incarnation: "inc-new" };
    }

    it("an unrestricted read is the first operation after ID reuse: none of the earlier rows", { timeout: TIMEOUT }, async () => {
        await withSchema("s17f4a", async (store) => {
            const p = `s17f4a-${Date.now()}`;
            await seedThenReuse(store, p, `${p}-s`);
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true }), p)), "[]");
        });
    });

    it("a shared read by another session or an anonymous reader is the first operation after ID reuse: nothing", { timeout: TIMEOUT }, async () => {
        await withSchema("s17f4b", async (store) => {
            const p = `s17f4b-${Date.now()}`;
            await seedThenReuse(store, p, `${p}-s`);
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%`, scope: "shared" }, { readerSessionId: null }), p)), "[]", "anonymous");
        });
        await withSchema("s17f4c", async (store) => {
            const p = `s17f4c-${Date.now()}`;
            await seedThenReuse(store, p, `${p}-s`);
            store.setSessionClassifier(createFactSessionClassifier({
                getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, id === `${p}-s`
                    ? { mode: "user", incarnation: "inc-new" } : { mode: "managed", incarnation: `inc-${id}` }])),
            }));
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: `${p}-peer` }), p)), "[]", "peer");
        });
    });

    it("an unrestricted pattern delete is the first operation after ID reuse: refused, nothing removed", { timeout: TIMEOUT }, async () => {
        await withSchema("s17f4d", async (store, env, schema) => {
            const p = `s17f4d-${Date.now()}`;
            await seedThenReuse(store, p, `${p}-s`);
            assertEqual(await codeOf(store.deleteFact({ key: `${p}/%`, pattern: true, scope: "shared", unrestricted: true })), "IDENTITY_SESSION_DENIED");
            const live = await sql(env, `SELECT key FROM "${schema}".facts WHERE key LIKE $1 AND deleted_at IS NULL ORDER BY key`, [`${p}/%`]);
            assertEqual(JSON.stringify(live.map((r) => r.key)), JSON.stringify([`${p}/own`, `${p}/pub`]));
        });
    });

    it("a failed lookup hides a marked session's rows from a global read and refuses a global delete", { timeout: TIMEOUT }, async () => {
        await withSchema("s17f4e", async (store) => {
            const p = `s17f4e-${Date.now()}`;
            const sid = `${p}-s`;
            let fail = false;
            store.setSessionClassifier(createFactSessionClassifier({
                getSessionIdentities: async (ids) => {
                    if (fail) throw new Error("catalog unavailable");
                    return new Map(ids.map((id) => [id, { mode: "managed", incarnation: `inc-${id}` }]));
                },
            }));
            await store.storeFact({ key: `${p}/pub`, value: 1, sessionId: sid, shared: true });
            await store.storeFact({ key: `${p}/free`, value: 1, shared: true });
            fail = true;
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true }), p)), JSON.stringify([null]));
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%`, scope: "shared" }, {}), p)), JSON.stringify([null]));
            assertEqual(await codeOf(store.deleteFact({ key: `${p}/%`, pattern: true, scope: "shared", unrestricted: true })), "IDENTITY_SESSION_DENIED");
        });
    });

    it("in identity mode a store with no classifier opens no session's rows, whatever the marks say", { timeout: TIMEOUT }, async () => {
        const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
        const prev = process.env[GATE];
        await withSchema("s17f4f", async (store) => {
            const p = `s17f4f-${Date.now()}`;
            const sid = `${p}-s`;
            await store.markIdentityManagedSessions([{ sessionId: sid, incarnation: "inc-old" }]);
            await store.storeFact({ key: `${p}/pub`, value: 1, sessionId: sid, shared: true });
            await store.storeFact({ key: `${p}/own`, value: 1, sessionId: sid });
            process.env[GATE] = "1";
            try {
                assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true }), p)), "[]");
                assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%`, scope: "shared" }, {}), p)), "[]");
                assertEqual(await codeOf(store.readFacts({ keyPattern: `${p}/%`, scope: "session" }, { readerSessionId: sid })), "IDENTITY_SESSION_DENIED");
                assertEqual(await codeOf(store.deleteFact({ key: `${p}/%`, pattern: true, scope: "shared", unrestricted: true })), "IDENTITY_SESSION_DENIED");
            } finally {
                if (prev === undefined) delete process.env[GATE]; else process.env[GATE] = prev;
            }
        });
    });

    it("the classification reset works from a plain SQL session", { timeout: TIMEOUT }, async () => {
        await withSchema("s17f4g", async (store, env, schema) => {
            await store.markIdentityManagedSessions([{ sessionId: "s17f4g-s", incarnation: "inc" }]);
            // A role that is not superuser but holds the owner's privileges, so row security applies.
            const role = `s17f4g_${Date.now()}`;
            const { default: pg } = await import("pg");
            const c = new pg.Client({ connectionString: env.store });
            await c.connect();
            try {
                await c.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
                const { rows: [{ me }] } = await c.query("SELECT quote_ident(current_user) AS me");
                await c.query(`GRANT ${me} TO ${role}`);
                await c.query(`SET ROLE ${role}`);
                const { rows: [{ n }] } = await c.query(`SELECT "${schema}".facts_reset_classification_v2() AS n`);
                assertEqual(Number(n), 1);
            } finally {
                await c.query("RESET ROLE").catch(() => {});
                await c.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
                await c.end();
            }
            const rows = await sql(env, `SELECT state FROM "${schema}".facts_session_class WHERE session_id = 's17f4g-s'`);
            assertEqual(rows[0]?.state, "pending");
        });
    });
});

describe("Security 17 F4-STATS: owner stats and session cleanup check the session's incarnation first", () => {
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? String(e); } };
    const count = (rows) => rows.reduce((acc, r) => acc + r.factCount, 0);

    function catalogOf(identities, state = {}) {
        return createFactSessionClassifier({
            getSessionIdentities: async (ids) => {
                if (state.fail) throw new Error("catalog unavailable");
                return new Map(ids.filter((id) => identities[id]).map((id) => [id, { ...identities[id] }]));
            },
        });
    }

    it("after ID reuse, stats show nothing of the earlier rows and owner cleanup removes none of them", { timeout: TIMEOUT }, async () => {
        await withSchema("s17st1", async (store, env, schema) => {
            const p = `s17st1-${Date.now()}`;
            const sid = `${p}-s`;
            const identities = { [sid]: { mode: "managed", incarnation: "inc-old" }, [`${p}-k`]: { mode: "managed", incarnation: "inc-k" } };
            store.setSessionClassifier(catalogOf(identities));
            await store.storeFact({ key: `${p}/own`, value: "old", sessionId: sid });
            await store.storeFact({ key: `${p}/kept`, value: 1, sessionId: `${p}-k` });
            assertEqual(count(await store.getSessionFactsStats(sid)), 1, "before reuse");
            identities[sid] = { mode: "user", incarnation: "inc-new" };
            assertEqual(count(await store.getSessionFactsStats(sid)), 0, "session stats");
            assertEqual(count(await store.getFactsStatsForSessions([sid, `${p}-k`])), 1, "tree stats");
            assertEqual(await store.deleteSessionFactsForSession(sid), 0, "cleanup");
            const live = await sql(env, `SELECT key FROM "${schema}".facts WHERE key = $1 AND deleted_at IS NULL`, [`${p}/own`]);
            assertEqual(live.length, 1, "earlier rows kept");
        });
    });

    it("a failed lookup refuses stats and cleanup; with the identity flag on and no classifier too", { timeout: TIMEOUT }, async () => {
        await withSchema("s17st2", async (store) => {
            const p = `s17st2-${Date.now()}`;
            const sid = `${p}-s`;
            const state = {};
            store.setSessionClassifier(catalogOf({ [sid]: { mode: "managed", incarnation: "inc-1" } }, state));
            await store.storeFact({ key: `${p}/own`, value: 1, sessionId: sid });
            state.fail = true;
            assertEqual(await codeOf(store.getSessionFactsStats(sid)), "IDENTITY_SESSION_DENIED");
            assertEqual(await codeOf(store.getFactsStatsForSessions([sid])), "IDENTITY_SESSION_DENIED");
            assertEqual(await codeOf(store.deleteSessionFactsForSession(sid)), "IDENTITY_SESSION_DENIED");
            const GATE = "PILOTSWARM_IDENTITY_SESSIONS";
            const prev = process.env[GATE];
            store.setSessionClassifier(null);
            process.env[GATE] = "1";
            try {
                assertEqual(await codeOf(store.getSessionFactsStats(sid)), "IDENTITY_SESSION_DENIED");
                assertEqual(await codeOf(store.deleteSessionFactsForSession(sid)), "IDENTITY_SESSION_DENIED");
            } finally {
                if (prev === undefined) delete process.env[GATE]; else process.env[GATE] = prev;
            }
        });
    });

    it("a deleted session the catalog still knows keeps its stats and is cleaned up", { timeout: TIMEOUT }, async () => {
        await withSchema("s17st3", async (store) => {
            const p = `s17st3-${Date.now()}`;
            const sid = `${p}-s`;
            store.setSessionClassifier(catalogOf({ [sid]: { mode: "user", incarnation: "inc-1" } }));
            await store.bindIdentitySessions([{ sessionId: sid, mode: "private", incarnation: "inc-1" }]);
            await store.storeFact({ key: `${p}/own`, value: 1, sessionId: sid });
            assertEqual(count(await store.getSessionFactsStats(sid)), 1, "own private session stats");
            assertEqual(await store.deleteSessionFactsForSession(sid), 1, "cleanup");
        });
    });
});

describe("Security 19 F3: a same-login client of the preceding release reaches nothing after the upgrade", () => {
    it("a live owner-login backend that still carries the preceding epoch reads no shared row or mark and writes nothing", { timeout: TIMEOUT }, async () => {
        await withSchema("s19f3", async (store, env, schema) => {
            const p = `s19f3-${Date.now()}`;
            const sid = `${p}-s`;
            store.setSessionClassifier(createFactSessionClassifier({
                getSessionIdentities: async (ids) => new Map(ids.map((id) => [id, { mode: "managed", incarnation: `inc-${id}` }])),
            }));
            await store.storeFact({ key: `${p}/pub`, value: 1, sessionId: sid, shared: true });
            await store.storeFact({ key: `${p}/free`, value: 1, shared: true });
            const role = `s19f3_${Date.now()}`;
            const { default: pg } = await import("pg");
            const c = new pg.Client({ connectionString: env.store });
            await c.connect();
            try {
                // Same privileges as the runtime login, subject to row security, as the preceding release left it.
                await c.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
                const { rows: [{ me }] } = await c.query("SELECT quote_ident(current_user) AS me");
                await c.query(`GRANT ${me} TO ${role}`);
                await c.query(`SET ROLE ${role}`);
                await c.query(`SELECT set_config('pilotswarm.facts_epoch', '24', false)`);
                const shared = await c.query(`SELECT count(*)::int AS n FROM "${schema}".facts WHERE key LIKE $1`, [`${p}/%`]);
                assertEqual(shared.rows[0].n, 0, "no shared row");
                const marks = await c.query(`SELECT count(*)::int AS n FROM "${schema}".facts_session_class`);
                assertEqual(marks.rows[0].n, 0, "no classification mark");
                const upd = await c.query(`UPDATE "${schema}".facts SET value = '9' WHERE key LIKE $1`, [`${p}/%`]);
                assertEqual(upd.rowCount, 0, "no write");
            } finally {
                await c.query("RESET ROLE").catch(() => {});
                await c.query(`DROP OWNED BY ${role}`).catch(() => {});
                await c.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
                await c.end();
            }
            const all = await store.readFacts({ keyPattern: `${p}/%` }, { unrestricted: true });
            assertEqual(all.count, 2, "the current store still reads both rows");
        });
    });
});

describe("Security 19 F4: a reader or grant id opens rows only on a positive catalog answer", () => {
    const idsOf = (result, p) => result.facts.filter((f) => f.key.startsWith(`${p}/`)).map((f) => `${f.sessionId ?? "-"}:${f.key.slice(p.length + 1)}`).sort();

    it("the catalog answers but omits a retained session: no reader, grant or private-only read returns its rows", { timeout: TIMEOUT }, async () => {
        await withSchema("s19f4", async (store) => {
            const p = `s19f4-${Date.now()}`;
            const gone = `${p}-gone`;
            const peer = `${p}-peer`;
            const identities = { [gone]: { mode: "managed", incarnation: "inc-1" }, [peer]: { mode: "managed", incarnation: "inc-peer" } };
            store.setSessionClassifier(createFactSessionClassifier({
                getSessionIdentities: async (ids) => new Map(ids.filter((id) => identities[id]).map((id) => [id, { ...identities[id] }])),
            }));
            await store.storeFact({ key: `${p}/own`, value: 1, sessionId: gone });
            await store.storeFact({ key: `${p}/mine`, value: 1, sessionId: peer });
            delete identities[gone];
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%`, scope: "session" }, { readerSessionId: gone }), p)), "[]", "reader");
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: gone }), p)), "[]", "reader, accessible");
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: peer, grantedSessionIds: [gone] }), p)),
                JSON.stringify([`${peer}:mine`]), "grant");
            assertEqual(JSON.stringify(idsOf(await store.readFacts({ keyPattern: `${p}/%` }, { readerSessionId: peer, grantedSessionIds: [gone], excludeShared: true }), p)),
                JSON.stringify([`${peer}:mine`]), "private-only grant");
            // Trusted cleanup still reaches the rows of a session the catalog no longer knows.
            assertEqual(await store.deleteSessionFactsForSession(gone), 1, "cleanup");
        });
    });
});
