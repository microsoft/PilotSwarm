/**
 * The canvas KV store against a real Postgres (migration 0064) — procs +
 * chokepoint end to end, no LLM turns.
 *
 * Covers: CAS (claim, rev mismatch), tombstones, quotas, prefix paging, the
 * policy × manifest × relation matrix through real session shares, the
 * req/* status cap, author binding, and the NOTIFY the live path rides on.
 *
 * Canvas comments (migration 0106): per-class budgets in SQL, the per-slot
 * and class lock under concurrent first writes, tombstoned cm/ ids, cm/ hidden
 * from people and links, and the upgrade of a populated 0105 store.
 *
 * Run: npx vitest run test/local/canvas-kv.test.js
 */

import { describe, it } from "vitest";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { readCanvasKv, writeCanvasKv, writeCanvasCommentRow, CANVAS_KV_VALUE_MAX_BYTES } from "../../dist/canvas-kv.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalogProvider } from "../../src/index.ts";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);

const ALICE = { provider: "test", subject: "kv-alice", email: "alice@test", displayName: "Alice" };
const BOB = { provider: "test", subject: "kv-bob", email: "bob@test", displayName: "Bob" };
const CAROL = { provider: "test", subject: "kv-carol", email: "carol@test", displayName: "Carol" };
const DAVE = { provider: "test", subject: "kv-dave", email: "dave@test", displayName: "Dave" };
const user = (p, isAdmin = false) => ({ kind: "user", provider: p.provider, subject: p.subject, isAdmin, label: p.displayName });
const put = (key, value, extra = {}) => ({ op: "put", key, value, ...extra });

async function setup(catalog, env) {
    const sid = `kv-${env.runId}`;
    await catalog.createSession(sid, { model: "m", owner: ALICE });
    await catalog.grantSessionShare(sid, BOB, "read");
    await catalog.grantSessionShare(sid, CAROL, "write");
    return sid;
}

describe("canvas KV store", () => {
    it("CAS, tombstones, paging and quotas at the proc level", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env);
            const limits = { maxKeys: 3, maxBytes: 100_000, maxValueBytes: 200 };
            const env1 = { v: 1, by: { kind: "user", id: "x", label: null }, at: "t" };

            let r = await catalog.canvasKvWrite(sid, 1, "app/a", env1, 0, limits);
            assertEqual(r.status, "written"); assertEqual(r.rev, 1);
            r = await catalog.canvasKvWrite(sid, 1, "app/a", env1, 0, limits);
            assertEqual(r.status, "conflict", "a claim on a live key conflicts");
            r = await catalog.canvasKvWrite(sid, 1, "app/a", env1, 1, limits);
            assertEqual(r.status, "written"); assertEqual(r.rev, 2);
            r = await catalog.canvasKvWrite(sid, 1, "app/a", env1, 1, limits);
            assertEqual(r.status, "conflict", "stale rev"); assertEqual(r.rev, 2, "the current rev is reported");
            r = await catalog.canvasKvWrite(sid, 1, "app/a", env1, null, limits);
            assertEqual(r.status, "written"); assertEqual(r.rev, 3, "no CAS: last writer wins");

            // Tombstone: the key vanishes from reads, the rev still advances,
            // and a later claim (ifMatch 0) resurrects it.
            r = await catalog.canvasKvWrite(sid, 1, "app/a", null, null, limits);
            assertEqual(r.status, "deleted"); assertEqual(r.rev, 4);
            assertEqual(await catalog.canvasKvGet(sid, 1, "app/a"), null);
            r = await catalog.canvasKvWrite(sid, 1, "app/a", null, null, limits);
            assertEqual(r.status, "not_found", "deleting a tombstone is not_found");
            r = await catalog.canvasKvWrite(sid, 1, "app/a", env1, 0, limits);
            assertEqual(r.status, "written"); assertEqual(r.rev, 5, "resurrected, rev continues");

            // Quotas: 3 keys max (other keys counted, this key excluded), 200 bytes per value.
            await catalog.canvasKvWrite(sid, 1, "app/b", env1, null, limits);
            await catalog.canvasKvWrite(sid, 1, "app/c", env1, null, limits);
            r = await catalog.canvasKvWrite(sid, 1, "app/d", env1, null, limits);
            assertEqual(r.status, "quota_keys");
            r = await catalog.canvasKvWrite(sid, 1, "app/c", env1, null, limits);
            assertEqual(r.status, "written", "rewriting an existing key is not a new key");
            r = await catalog.canvasKvWrite(sid, 1, "app/c", { ...env1, v: "x".repeat(300) }, null, limits);
            assertEqual(r.status, "too_large");
            r = await catalog.canvasKvWrite(sid, 1, "app/c", env1, null, { ...limits, maxBytes: 100 });
            assertEqual(r.status, "quota_bytes");
            const stats = await catalog.canvasKvStats(sid, 1);
            assertEqual(stats.keys, 3);

            // Paging by prefix and cursor; slots are independent.
            await catalog.canvasKvWrite(sid, 2, "app/z", env1, null, limits);
            const page1 = await catalog.canvasKvList(sid, 1, "app/", 2, null);
            assertEqual(page1.map((x) => x.key).join(","), "app/a,app/b");
            const page2 = await catalog.canvasKvList(sid, 1, "app/", 2, "app/b");
            assertEqual(page2.map((x) => x.key).join(","), "app/c");
            assertEqual((await catalog.canvasKvList(sid, 2, null, 10, null)).length, 1);
            assertEqual((await catalog.canvasKvList(sid, 1, "req/", 10, null)).length, 0);
        } finally {
            await catalog.close?.();
        }
    });

    it("policy × manifest × relation through real shares; the req/* cap; author binding", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env);
            const store = catalog;

            // Default policy (owner), no manifest: only alice, carol (write share) and the agent write.
            let out = await writeCanvasKv(store, sid, 1, user(ALICE), [put("app/owner", 1), put("cfg/policy", { x: 1 })]);
            assert(out.results.every((r) => r.ok), JSON.stringify(out.results));
            out = await writeCanvasKv(store, sid, 1, user(BOB), [put("app/bob", 1)]);
            assertEqual(out.results[0].code, "FORBIDDEN");
            out = await writeCanvasKv(store, sid, 1, user(CAROL), [put("app/carol", 1)]);
            assertEqual(out.results[0].ok, true, "session write ⇒ canvas write");
            out = await writeCanvasKv(store, sid, 1, { kind: "agent", sessionId: sid }, [put("evt/1", { note: "hi" })]);
            assertEqual(out.results[0].ok, true);
            let failed = false;
            try { await readCanvasKv(store, sid, 1, user(DAVE)); } catch (e) { failed = e.code === "FORBIDDEN"; }
            assert(failed, "a stranger cannot even read a private session's canvas");

            // Flip both switches: policy readers + manifest kv.write viewers (shared app/task/*).
            await catalog.setCanvasKvAccess(sid, 1, "readers");
            await catalog.setCanvasKvManifest(sid, 1, { write: "viewers", shared: ["app/task/*"] });
            const bobView = await readCanvasKv(store, sid, 1, user(BOB));
            assertEqual(bobView.me.relation, "collaborator"); assertEqual(bobView.me.canWrite, true); assertEqual(bobView.policy, "readers");

            out = await writeCanvasKv(store, sid, 1, user(BOB), [
                put("app/bob", { text: "mine" }),
                put("app/owner", { text: "hijack" }),        // alice's row, not shared → refused
                put("app/task/1", { text: "shared" }),        // shared glob, new row
                put("cfg/role/bob", "admin"),                 // locked
                put("req/1", { op: "expand", status: "queued" }), // capped
                put("ui/test/kv-bob/presence", { here: true }),
                put("ui/test/kv-alice/presence", { here: true }),
            ]);
            assertEqual(out.results.map((r) => `${r.key}:${r.ok ? "ok" : r.code}${r.capped ? "+capped" : ""}`).join(" "),
                "app/bob:ok app/owner:FORBIDDEN app/task/1:ok cfg/role/bob:FORBIDDEN req/1:ok+capped ui/test/kv-bob/presence:ok ui/test/kv-alice/presence:FORBIDDEN");
            const req = await readCanvasKv(store, sid, 1, user(ALICE), { key: "req/1" });
            assertEqual(req.entries[0].v.status, "suggested", "stored as suggested, whatever the page sent");
            assertEqual(req.entries[0].by.id, "test/kv-bob");

            // The owner promotes; bob cannot un-land or overwrite alice's shared-task edit.
            out = await writeCanvasKv(store, sid, 1, user(ALICE), [put("req/1", { op: "expand", status: "queued" }), put("app/task/1", { text: "owner edit" })]);
            assert(out.results.every((r) => r.ok && !r.capped));
            out = await writeCanvasKv(store, sid, 1, user(BOB), [put("app/task/1", { text: "bob again" })]);
            assertEqual(out.results[0].ok, true, "shared prefix: bob may overwrite alice's row");
            out = await writeCanvasKv(store, sid, 1, user(BOB), [{ op: "delete", key: "app/owner" }]);
            assertEqual(out.results[0].code, "FORBIDDEN", "author-bound delete");

            // Demote the policy: bob is read-only again, and his existing rows stay.
            await catalog.setCanvasKvAccess(sid, 1, "owner");
            out = await writeCanvasKv(store, sid, 1, user(BOB), [put("app/bob", 2)]);
            assertEqual(out.results[0].code, "FORBIDDEN");
            const still = await readCanvasKv(store, sid, 1, user(BOB), { key: "app/bob" });
            assertEqual(still.entries[0].v.text, "mine");

            // Value cap through the chokepoint's limits.
            out = await writeCanvasKv(store, sid, 1, user(ALICE), [put("app/big", "x".repeat(CANVAS_KV_VALUE_MAX_BYTES))]);
            assertEqual(out.results[0].code, "TOO_LARGE");
        } finally {
            await catalog.close?.();
        }
    });

    it("every write fires one NOTIFY on the canvas plane channel, kind kv, with the value when small", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        const listener = new pg.Client({ connectionString: env.store });
        try {
            const sid = await setup(catalog, env);
            await listener.connect();
            await listener.query("LISTEN pilotswarm_canvas_live");
            const pings = [];
            listener.on("notification", (msg) => { try { const p = JSON.parse(msg.payload); if (p.schema === env.cmsSchema && p.sessionId === sid) pings.push(p); } catch { /* not ours */ } });

            await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("app/small", { n: 1 })]);
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("app/large", "x".repeat(9000))]);
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [{ op: "delete", key: "app/small" }]);
            const deadline = Date.now() + 5000;
            while (pings.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
            assertEqual(pings.length, 3, `expected 3 pings, got ${JSON.stringify(pings)}`);
            assertEqual(pings[0].kind, "kv"); assertEqual(pings[0].key, "app/small"); assertEqual(pings[0].op, "put");
            assertEqual(pings[0].value.v.n, 1, "a small envelope rides the ping");
            assertEqual(pings[0].value.by.id, "test/kv-alice");
            assertEqual(pings[1].key, "app/large"); assertEqual(pings[1].value, undefined, "a big envelope ships a pointer");
            assertEqual(pings[2].op, "delete"); assertEqual(pings[2].rev, 2);
        } finally {
            await listener.end().catch(() => {});
            await catalog.close?.();
        }
    });
});

// ─── Canvas comments: migration 0106 ─────────────────────────────

const CMS_SEED = 0x63_6d_73;
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;
const AGENT_PRINCIPAL = (sid) => ({ kind: "agent", sessionId: sid });
const LINK = { kind: "link", writerId: "link", label: null, writeEnabled: false };
/** An envelope whose jsonb text is exactly `bytes` long: {"v": "xxx"} is 9 bytes plus the x's. */
const sized = (bytes) => ({ v: "x".repeat(bytes - 9) });
/** A comment row envelope (with the marker) whose jsonb text is exactly `bytes` long: {"v": "xxx", "src": "cm"} is 22 bytes plus the x's. */
const sizedCm = (bytes) => ({ v: "x".repeat(bytes - 22), src: "cm" });
const HUGE = { maxKeys: 1_000_000, maxBytes: 1_000_000_000, maxValueBytes: 10_000_000 };

/** Insert `count` live rows straight into canvas_kv, each with a jsonb text of `bytes` bytes. */
async function seedRows(client, schema, sid, slot, prefix, count, bytes = 20) {
    await client.query(
        `INSERT INTO ${quoteIdent(schema)}.canvas_kv (session_id, slot, key, value)
         SELECT $1, $2, $3 || lpad(i::text, 5, '0'), jsonb_build_object('v', repeat('x', $5::int - 9))
           FROM generate_series(1, $4::int) AS i`,
        [sid, slot, prefix, count, bytes],
    );
}

const writeSql = (schema) => `SELECT * FROM ${quoteIdent(schema)}.cms_canvas_kv_write($1, $2, $3, $4, $5, $6, $7, $8, $9)`;
const writeArgs = (schema, sid, slot, key, value, limits = HUGE, ifMatch = null) =>
    [sid, slot, key, JSON.stringify(value), ifMatch, limits.maxKeys, limits.maxBytes, limits.maxValueBytes, schema];

/**
 * Two writers at a cap. A writes inside an open transaction; B starts while A
 * holds its lock. B must wait for A (an advisory lock wait), and see A's row
 * when it counts. Without the lock, B would not wait and both would pass.
 */
async function raceAtCap(env, schema, sid, slot, keyA, keyB, value, limits) {
    const a = new pg.Client({ connectionString: env.store });
    const b = new pg.Client({ connectionString: env.store });
    const watch = new pg.Client({ connectionString: env.store });
    await Promise.all([a.connect(), b.connect(), watch.connect()]);
    try {
        await a.query("BEGIN");
        const ra = (await a.query(writeSql(schema), writeArgs(schema, sid, slot, keyA, value, limits))).rows[0];
        const bPid = (await b.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        let bDone = null;
        const pB = b.query(writeSql(schema), writeArgs(schema, sid, slot, keyB, value, limits)).then((r) => { bDone = r.rows[0]; return bDone; });
        let waited = false;
        const deadline = Date.now() + 5000;
        while (!bDone && Date.now() < deadline) {
            const { rows } = await watch.query("SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1", [bPid]);
            if (rows[0]?.wait_event_type === "Lock") { waited = rows[0].wait_event; break; }
            await new Promise((r) => setTimeout(r, 20));
        }
        await a.query("COMMIT");
        const rb = await pB;
        return { a: ra.status, b: rb.status, waited };
    } finally {
        await Promise.all([a.end(), b.end(), watch.end()].map((p) => p.catch(() => {})));
    }
}

describe("canvas comments store (migration 0106)", () => {
    it("thread, control and app classes: SQL limits win over the passed limits; control is not counted", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        const client = new pg.Client({ connectionString: env.store });
        await client.connect();
        try {
            const sid = await setup(catalog, env);
            // Thread value cap: 32 KB, whatever the caller passes.
            let r = await catalog.canvasKvWrite(sid, 1, "cm/t/big", sizedCm(20_000), null, { maxKeys: 3, maxBytes: 100, maxValueBytes: 200 });
            assertEqual(r.status, "written", "an old caller's small app limits do not apply to a thread row");
            r = await catalog.canvasKvWrite(sid, 1, "cm/t/big", sizedCm(32 * 1024), null, HUGE);
            assertEqual(r.status, "written", "exactly 32 KB fits");
            r = await catalog.canvasKvWrite(sid, 1, "cm/t/big", sizedCm(32 * 1024 + 1), null, HUGE);
            assertEqual(r.status, "too_large", "passing a bigger cap does not raise the thread cap");
            // Control value cap: 16 KB.
            r = await catalog.canvasKvWrite(sid, 1, "cm/mode", sizedCm(16 * 1024), null, HUGE);
            assertEqual(r.status, "written");
            r = await catalog.canvasKvWrite(sid, 1, "cm/b/batch1", sizedCm(16 * 1024 + 1), null, HUGE);
            assertEqual(r.status, "too_large");

            // Thread key cap: 500, counting thread rows only.
            await seedRows(client, env.cmsSchema, sid, 1, "cm/t/k", 498);
            r = await catalog.canvasKvWrite(sid, 1, "cm/t/k-last", sizedCm(40), null, HUGE);
            assertEqual(r.status, "written", "the 500th thread row");
            r = await catalog.canvasKvWrite(sid, 1, "cm/t/k-over", sizedCm(40), null, HUGE);
            assertEqual(r.status, "quota_keys", "the 501st thread row, whatever the caller passes");
            r = await catalog.canvasKvWrite(sid, 1, "cm/t/k00001", sizedCm(50), null, HUGE);
            assertEqual(r.status, "written", "rewriting a thread row at the cap is not a new key");

            // Control rows are not counted: they pass with threads at their cap and apps at theirs.
            await seedRows(client, env.cmsSchema, sid, 1, "app/k", 3);
            for (let i = 0; i < 30; i++) {
                r = await catalog.canvasKvWrite(sid, 1, `cm/b/b${i}`, sizedCm(100), null, { maxKeys: 0, maxBytes: 0, maxValueBytes: 0 });
                assertEqual(r.status, "written", `control row ${i}`);
            }
            // App rows: the passed limits, counting app rows only (500 threads and 31 control rows are not app rows).
            const appLimits = { maxKeys: 4, maxBytes: 1_000_000, maxValueBytes: 16 * 1024 };
            r = await catalog.canvasKvWrite(sid, 1, "app/fourth", sized(20), null, appLimits);
            assertEqual(r.status, "written");
            r = await catalog.canvasKvWrite(sid, 1, "app/fifth", sized(20), null, appLimits);
            assertEqual(r.status, "quota_keys");
            r = await catalog.canvasKvWrite(sid, 1, "app/fifth", sized(17 * 1024), null, { ...appLimits, maxKeys: 100 });
            assertEqual(r.status, "too_large", "the app value cap is still the passed one");
            r = await catalog.canvasKvWrite(sid, 1, "app/fifth", sized(20), null, { ...appLimits, maxKeys: 100, maxBytes: 99 });
            assertEqual(r.status, "quota_bytes", "app bytes count app rows only: 4 rows of 20 bytes plus 20 is over 99");
            r = await catalog.canvasKvWrite(sid, 1, "app/fifth", sized(20), null, { ...appLimits, maxKeys: 100, maxBytes: 100 });
            assertEqual(r.status, "written", "the thread and control bytes are not in the app budget");

            // Thread byte budget: 2 MB of thread rows. Start over on slot 2.
            await seedRows(client, env.cmsSchema, sid, 2, "cm/t/b", 68, 30_000);
            r = await catalog.canvasKvWrite(sid, 2, "cm/t/b-fits", sizedCm(30_000), null, HUGE);
            assertEqual(r.status, "written", "69 x 30,000 = 2,070,000 bytes is under 2,097,152");
            r = await catalog.canvasKvWrite(sid, 2, "cm/t/b-over", sizedCm(30_000), null, HUGE);
            assertEqual(r.status, "quota_bytes", "70 x 30,000 is over the thread budget, whatever the caller passes");
            r = await catalog.canvasKvWrite(sid, 2, "app/after", sized(15_000), null, { maxKeys: 10, maxBytes: 20_000, maxValueBytes: 16 * 1024 });
            assertEqual(r.status, "written", "a full thread budget leaves the app budget alone");

            // A NULL app limit is not checked, as in 0064; the other app limits still are.
            const direct = (key, value, maxKeys, maxBytes, maxValue) => client.query(writeSql(env.cmsSchema),
                [sid, 6, key, JSON.stringify(value), null, maxKeys, maxBytes, maxValue, env.cmsSchema]).then((x) => x.rows[0].status);
            assertEqual(await direct("app/n1", sized(20), null, 30, 1000), "written", "NULL key cap");
            assertEqual(await direct("app/n2", sized(20), null, 30, 1000), "quota_bytes", "a NULL key cap keeps the finite byte cap");
            assertEqual(await direct("app/n2", sized(20), 1, null, 1000), "quota_keys", "a NULL byte cap keeps the finite key cap");
            assertEqual(await direct("app/n1", sized(2000), 5, null, null), "written", "NULL byte and value caps");

            // The thread budget needs a fresh snapshot after its lock: other isolation levels are refused.
            for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
                await client.query(`BEGIN ISOLATION LEVEL ${level}`);
                let refused = null;
                try { await client.query(writeSql(env.cmsSchema), writeArgs(env.cmsSchema, sid, 7, "cm/t/iso", sizedCm(40))); } catch (e) { refused = e.message; }
                await client.query("ROLLBACK");
                assert(/CANVAS_KV_ISOLATION/.test(refused || ""), `${level}: ${refused}`);
            }
            await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
            const ctlIso = (await client.query(writeSql(env.cmsSchema), writeArgs(env.cmsSchema, sid, 7, "cm/mode", sizedCm(40)))).rows[0].status;
            await client.query("COMMIT");
            assertEqual(ctlIso, "written", "control rows are not counted, so any isolation level writes them");

            // Stats: the old total plus the classes.
            const stats = await catalog.canvasKvStats(sid, 1);
            assertEqual(stats.classes.thread.keys, 500);
            assertEqual(stats.classes.control.keys, 31);
            assertEqual(stats.classes.app.keys, 5);
            assertEqual(stats.keys, 500 + 31 + 5, "the old total counts every class");
            assertEqual(stats.bytes, stats.classes.app.bytes + stats.classes.thread.bytes + stats.classes.control.bytes);
            assertEqual(stats.classes.app.bytes, 5 * 20);
        } finally {
            await client.end().catch(() => {});
            await catalog.close?.();
        }
    });

    it("concurrent first writes at a cap: the second writer waits for the first and is refused", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        const client = new pg.Client({ connectionString: env.store });
        await client.connect();
        try {
            const sid = await setup(catalog, env);
            const schema = env.cmsSchema;
            // Thread keys: 499 rows, two new threads.
            await seedRows(client, schema, sid, 1, "cm/t/k", 499);
            const both = (a, b) => JSON.stringify({ a, b, waited: "advisory" });
            let race = await raceAtCap(env, schema, sid, 1, "cm/t/race-a", "cm/t/race-b", sizedCm(40), HUGE);
            assertEqual(JSON.stringify(race), both("written", "quota_keys"), "thread keys");
            // App keys at the passed cap, on slot 1 next to 500 threads.
            await seedRows(client, schema, sid, 1, "app/k", 2);
            race = await raceAtCap(env, schema, sid, 1, "app/race-a", "app/race-b", sized(20), { maxKeys: 3, maxBytes: 1_000_000, maxValueBytes: 1000 });
            assertEqual(JSON.stringify(race), both("written", "quota_keys"), "app keys");
            // Thread bytes on slot 3: 68 x 30,000 bytes, then two writes of 30,000 (each fits alone, not both).
            await seedRows(client, schema, sid, 3, "cm/t/b", 68, 30_000);
            race = await raceAtCap(env, schema, sid, 3, "cm/t/race-a", "cm/t/race-b", sizedCm(30_000), HUGE);
            assertEqual(JSON.stringify(race), both("written", "quota_bytes"), "thread bytes");
            // App bytes on slot 3, at the passed budget, next to a full thread budget.
            await seedRows(client, schema, sid, 3, "app/b", 2, 100);
            race = await raceAtCap(env, schema, sid, 3, "app/race-a", "app/race-b", sized(100), { maxKeys: 100, maxBytes: 350, maxValueBytes: 1000 });
            assertEqual(JSON.stringify(race), both("written", "quota_bytes"), "app bytes");
            // Two writers in parallel through the store at the thread byte budget.
            await seedRows(client, schema, sid, 4, "cm/t/b", 68, 30_000);
            const parallel = await Promise.all(["cm/t/p-a", "cm/t/p-b"].map((key) =>
                catalog.canvasKvWrite(sid, 4, key, sizedCm(30_000), 0, HUGE)));
            assertEqual(parallel.map((x) => x.status).sort().join(","), "quota_bytes,written", "two parallel writers at the thread byte budget");
            // Two parallel claims of the same new thread id: one wins, one conflicts.
            const claims = await Promise.all([1, 2].map(() => catalog.canvasKvWrite(sid, 5, "cm/t/same", sizedCm(40), 0, HUGE)));
            assertEqual(claims.map((x) => x.status).sort().join(","), "conflict,written");
            // Same for a control key, which takes no class lock: both claims may miss the first read. The loser
            // reports the winner's rev, and the winner's value stays.
            for (let i = 0; i < 10; i++) {
                const key = `cm/b/claim${i}`;
                const [x, y] = await Promise.all([{ v: "x", src: "cm" }, { v: "y", src: "cm" }].map((value) => catalog.canvasKvWrite(sid, 5, key, value, 0, HUGE)));
                const won = x.status === "written" ? "x" : "y";
                const lost = won === "x" ? y : x;
                assertEqual(`${x.status},${y.status}`.split(",").sort().join(","), "conflict,written", key);
                assertEqual(lost.rev, 1, `${key}: the losing claim reports the winner's rev`);
                assertEqual((await catalog.canvasKvGet(sid, 5, key)).value.v, won, `${key}: the winner was not overwritten`);
            }
        } finally {
            await client.end().catch(() => {});
            await catalog.close?.();
        }
    });

    it("a create-only write refuses a tombstoned cm/ id; app keys still resurrect", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env);
            const by = { kind: "user", id: "test/kv-alice", label: "Alice" };
            let r = await writeCanvasCommentRow(catalog, sid, 1, "cm/t/once", { text: "first" }, 0, by);
            assertEqual(r.ok, true, JSON.stringify(r));
            r = await writeCanvasCommentRow(catalog, sid, 1, "cm/t/once", { text: "again" }, 0, by);
            assertEqual(r.code, "CONFLICT", "a live id");
            r = await writeCanvasCommentRow(catalog, sid, 1, "cm/t/once", null, 1, by);
            assertEqual(r.ok, true, "deleted");
            r = await writeCanvasCommentRow(catalog, sid, 1, "cm/t/once", { text: "reborn" }, 0, by);
            assertEqual(r.code, "CONFLICT", "a tombstoned id is never created again");
            assertEqual(r.rev, 2, "the tombstone's rev is reported");
            assertEqual(await catalog.canvasKvGet(sid, 1, "cm/t/once"), null, "the tombstone stays a tombstone");
            const ctl = await catalog.canvasKvWrite(sid, 1, "cm/b/x", sizedCm(40), 0, HUGE);
            assertEqual(ctl.status, "written");
            await catalog.canvasKvWrite(sid, 1, "cm/b/x", null, null, HUGE);
            assertEqual((await catalog.canvasKvWrite(sid, 1, "cm/b/x", sizedCm(40), 0, HUGE)).status, "conflict", "control rows too");
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("app/x", 1)]);
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [{ op: "delete", key: "app/x" }]);
            const out = await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("app/x", 2, { ifMatch: 0 })]);
            assertEqual(out.results[0].ok, true, "an app claim still resurrects a tombstone");
            assertEqual(out.results[0].rev, 3);
        } finally {
            await catalog.close?.();
        }
    });

    it("cm/ is hidden from people and links before paging, refused to generic writes, and read raw by the agent", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        const listener = new pg.Client({ connectionString: env.store });
        try {
            const sid = await setup(catalog, env);
            await listener.connect();
            await listener.query("LISTEN pilotswarm_canvas_live");
            await listener.query("LISTEN pilotswarm_canvas_comments");
            const pings = [];
            listener.on("notification", (msg) => { try { const p = JSON.parse(msg.payload); if (p.schema === env.cmsSchema && p.sessionId === sid) pings.push(p); } catch { /* not ours */ } });

            await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("a/1", 1), put("b/1", 1), put("d/1", 1)]);
            const by = { kind: "user", id: "test/kv-alice", label: "Alice" };
            for (let i = 0; i < 250; i++) {
                const r = await writeCanvasCommentRow(catalog, sid, 1, `cm/t/${String(i).padStart(3, "0")}`, { text: `t${i}` }, 0, by);
                assertEqual(r.ok, true, JSON.stringify(r));
            }
            await writeCanvasCommentRow(catalog, sid, 1, "cm/mode", { on: true, setRev: 1 }, 0, by);
            await catalog.setCanvasKvAccess(sid, 1, "link");

            for (const [name, principal] of [["alice", user(ALICE)], ["bob", user(BOB)], ["carol", user(CAROL)], ["link", LINK]]) {
                const seen = [];
                let after = null;
                for (let i = 0; i < 10; i++) {
                    const page = await readCanvasKv(catalog, sid, 1, principal, { limit: 1, ...(after ? { after } : {}) });
                    seen.push(...page.entries.map((e) => e.key));
                    if (page.nextAfter) assert(!page.nextAfter.startsWith("cm/"), `${name}: cursor ${page.nextAfter}`);
                    if (!page.nextAfter) break;
                    after = page.nextAfter;
                }
                assertEqual(seen.join(","), "a/1,b/1,d/1", `${name}: every app row, no comment row`);
                const page = await readCanvasKv(catalog, sid, 1, principal, { limit: 2, after: "b/1" });
                assertEqual(page.entries.map((e) => e.key).join(","), "d/1", `${name}: the page after b/1 skips 251 comment rows`);
                assertEqual(page.nextAfter, null);
                assertEqual((await readCanvasKv(catalog, sid, 1, principal, { prefix: "cm/" })).entries.length, 0);
                assertEqual((await readCanvasKv(catalog, sid, 1, principal, { key: "cm/t/000" })).entries.length, 0, `${name}: get`);
                assertEqual((await readCanvasKv(catalog, sid, 1, principal, { key: "cm/mode" })).entries.length, 0);
            }

            const agent = AGENT_PRINCIPAL(sid);
            const raw = await readCanvasKv(catalog, sid, 1, agent, { key: "cm/t/007" });
            assertEqual(raw.entries[0].v.text, "t7");
            assertEqual(raw.entries[0].src, "cm");
            assertEqual(raw.entries[0].by.id, "test/kv-alice");
            const all = await readCanvasKv(catalog, sid, 1, agent, { prefix: "cm/", limit: 200 });
            assertEqual(all.entries.length, 200);
            assertEqual(all.nextAfter, all.entries[199].key);

            for (const principal of [user(ALICE), user(CAROL), agent]) {
                const out = await writeCanvasKv(catalog, sid, 1, principal, [put("cm/t/000", { text: "x" }), { op: "delete", key: "cm/mode" }, put("cm/t/new", 1)]);
                assertEqual(out.results.map((r) => r.code).join(","), "FORBIDDEN,FORBIDDEN,FORBIDDEN");
                assertEqual(out.results[0].error, "cm/* is reserved for canvas comments");
            }
            assertEqual((await catalog.canvasKvGet(sid, 1, "cm/t/000")).value.v.text, "t0", "unchanged");
            assertEqual((await catalog.canvasKvGet(sid, 1, "cm/t/new")), null);

            // A comment write's NOTIFY (on its own channel) carries the key and rev, never the value.
            const deadline = Date.now() + 5000;
            while (pings.length < 3 + 251 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
            const cmPings = pings.filter((p) => p.key.startsWith("cm/"));
            assertEqual(cmPings.length, 251);
            assert(cmPings.every((p) => p.value === undefined && p.rev >= 1 && p.op === "put"), "no comment value on the live channel");
            assert(pings.find((p) => p.key === "a/1").value !== undefined, "app rows still ride the ping");
        } finally {
            await listener.end().catch(() => {});
            await catalog.close?.();
        }
    });

    it("upgrades a populated 0105 store: rows kept, old callers still work, new rules apply", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const schema = `ps_test_cms_kvup_${env.runId}`;
        const s = quoteIdent(schema);
        const pool = new pg.Pool({ connectionString: env.store, max: 3 });
        let catalog = null;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0105"), CMS_SEED);
            catalog = await PgSessionCatalogProvider.create(env.store, schema);
            const sid = `kv-up-${env.runId}`;
            await catalog.createSession(sid, { model: "m", owner: ALICE });
            const env1 = (v) => JSON.stringify({ v, by: { kind: "user", id: "test/kv-alice", label: "Alice" }, at: "t" });
            const old = (key, value, limits = { maxKeys: 1000, maxBytes: 2 * 1024 * 1024, maxValueBytes: 16 * 1024 }, ifMatch = null) =>
                pool.query(`SELECT * FROM ${s}.cms_canvas_kv_write($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                    [sid, 1, key, value, ifMatch, limits.maxKeys, limits.maxBytes, limits.maxValueBytes, schema]).then((r) => r.rows[0]);
            // An 0105 store: app rows, an app's own rows under cm/ (no marker), a tombstone.
            for (const key of ["app/a", "app/b", "cm/t/legacy", "cm/mode", "cm/b/1", "z/1", "app/gone"]) {
                assertEqual((await old(key, env1(key))).status, "written", key);
            }
            assertEqual((await old("app/gone", null)).status, "deleted");
            await seedRows(pool, schema, sid, 1, "cm/t/old", 100);
            const snapshot = async () => (await pool.query(
                `SELECT key, value, rev, deleted_at IS NOT NULL AS dead FROM ${s}.canvas_kv WHERE session_id = $1 ORDER BY key`, [sid])).rows;
            const pre = await snapshot();
            const oldList = (await pool.query(`SELECT key FROM ${s}.cms_canvas_kv_list($1, $2, $3, $4, $5)`, [sid, 1, null, 500, null])).rows.length;
            assertEqual(oldList, 106);
            // An old worker's connection, open across the upgrade, with its statements prepared before it.
            const oldWorker = new pg.Client({ connectionString: env.store });
            await oldWorker.connect();
            const oldStats = { name: "old-stats", text: `SELECT * FROM ${s}.cms_canvas_kv_stats($1, $2)`, values: [sid, 1] };
            const oldListQ = { name: "old-list", text: `SELECT * FROM ${s}.cms_canvas_kv_list($1, $2, $3, $4, $5)`, values: [sid, 1, null, 500, null] };
            const statsBefore = (await oldWorker.query(oldStats)).rows[0];
            assertEqual(statsBefore.keys, "106");
            await oldWorker.query(oldListQ);

            await catalog.initialize();
            // The old worker's prepared statements still run, with the same result shape.
            try {
                const stats0 = (await oldWorker.query(oldStats)).rows[0];
                assertEqual(JSON.stringify(stats0), JSON.stringify(statsBefore), "same shape and the same totals");
                assertEqual((await oldWorker.query(oldListQ)).rows.map((x) => x.key).join(","), "app/a,app/b,z/1", "an old worker's list no longer shows cm/ rows");
            } finally {
                await oldWorker.end().catch(() => {});
            }
            assertEqual(JSON.stringify(await snapshot()), JSON.stringify(pre), "the upgrade changes no row");
            const versions = (await pool.query(`SELECT version FROM ${s}.schema_migrations WHERE version = '0106'`)).rows;
            assertEqual(versions.length, 1, "0106 is applied");

            // An old caller's five-argument list still resolves; it hides every cm/ row, as the new person path does.
            assertEqual((await pool.query(`SELECT key FROM ${s}.cms_canvas_kv_list($1, $2, $3, $4, $5)`, [sid, 1, null, 500, null])).rows.length, 3);
            // People no longer see cm/ rows; the agent does, without the marker an old row never had.
            const alice = await readCanvasKv(catalog, sid, 1, user(ALICE), { limit: 200 });
            assertEqual(alice.entries.map((e) => e.key).join(","), "app/a,app/b,z/1");
            const legacy = await readCanvasKv(catalog, sid, 1, AGENT_PRINCIPAL(sid), { key: "cm/t/legacy" });
            assertEqual(legacy.entries[0].v, "cm/t/legacy");
            assertEqual("src" in legacy.entries[0], false);
            // The old app budget counted the 103 comment rows; the new one does not.
            const stats = await catalog.canvasKvStats(sid, 1);
            assertEqual(stats.keys, 106);
            assertEqual(stats.classes.app.keys, 3);
            assertEqual(stats.classes.thread.keys, 101);
            assertEqual(stats.classes.control.keys, 2);
            // Existing thread rows count against the new thread cap.
            await seedRows(pool, schema, sid, 1, "cm/t/more", 399);
            assertEqual((await old("cm/t/next", env1(1))).status, "forbidden", "an old SDK's generic write of a cm/ key is refused");
            const marked = (v) => JSON.stringify({ v, by: { kind: "user", id: "", label: null }, at: "t", src: "cm" });
            assertEqual((await old("cm/t/next", marked(1))).status, "quota_keys", "a comment write meets the new thread cap");
            // A tombstoned app key resurrects; the tombstone of an old cm/ id does not.
            assertEqual((await old("app/gone", env1(2), undefined, 0)).status, "written");
            assertEqual((await old("cm/b/1", null)).status, "deleted");
            assertEqual((await old("cm/b/1", marked(3), undefined, 0)).status, "conflict");
            // The 0106 SQL applies again without error (idempotent).
            const m = CMS_MIGRATIONS(schema).find((x) => x.version === "0106");
            await pool.query(m.sql);
        } finally {
            await catalog?.close?.();
            await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`).catch(() => {});
            await pool.end().catch(() => {});
        }
    });

    it("IC-2: old signatures never show cm/ rows, generic writes of cm/ keys are refused, and cm/ pings carry no value", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        const client = new pg.Client({ connectionString: env.store });
        const listener = new pg.Client({ connectionString: env.store });
        try {
            const sid = await setup(catalog, env);
            const s = quoteIdent(env.cmsSchema);
            await Promise.all([client.connect(), listener.connect()]);
            await listener.query("LISTEN pilotswarm_canvas_live");
            await listener.query("LISTEN pilotswarm_canvas_comments");
            const pings = [];
            listener.on("notification", (msg) => { try { const p = JSON.parse(msg.payload); if (p.schema === env.cmsSchema && p.sessionId === sid) pings.push(p); } catch { /* not ours */ } });
            const by = { kind: "user", id: "test/kv-alice", label: "Alice" };
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("app/a", 1)]);
            assertEqual((await writeCanvasCommentRow(catalog, sid, 1, "cm/t/0000000001", { text: "hidden" }, 0, by)).ok, true);
            assertEqual((await writeCanvasCommentRow(catalog, sid, 1, "cm/mode", { on: true, setRev: 1 }, 0, by)).ok, true);

            // The 0064 signatures an older server calls: the five-argument list and the three-argument get.
            const oldList = (prefix) => client.query(`SELECT key FROM ${s}.cms_canvas_kv_list($1, $2, $3, $4, $5)`, [sid, 1, prefix, 200, null]);
            assertEqual((await oldList(null)).rows.map((r) => r.key).join(","), "app/a");
            assertEqual((await oldList("cm/")).rows.length, 0);
            const oldGet = (key) => client.query(`SELECT key FROM ${s}.cms_canvas_kv_get($1, $2, $3)`, [sid, 1, key]);
            assertEqual((await oldGet("cm/t/0000000001")).rows.length, 0, "an old get answers nothing for a cm/ key");
            assertEqual((await oldGet("cm/mode")).rows.length, 0);
            assertEqual((await oldGet("app/a")).rows.length, 1);
            // The new store calls still read the rows raw, for comment operations and the agent.
            assertEqual((await catalog.canvasKvGet(sid, 1, "cm/t/0000000001")).value.v.text, "hidden");
            assertEqual((await catalog.canvasKvList(sid, 1, "cm/", 200, null, null)).length, 2);

            // An older server's generic write stores { v, by, at } without the comment marker: refused, any key under cm/.
            const plain = { v: { text: "forged" }, by: { kind: "user", id: "test/kv-bob", label: "Bob" }, at: "t" };
            for (const [key, ifMatch] of [["cm/t/0000000001", 1], ["cm/t/0000000002", 0], ["cm/b/b-0000000001", null], ["cm/mode", null], ["cm/other", null]]) {
                const r = (await client.query(writeSql(env.cmsSchema), writeArgs(env.cmsSchema, sid, 1, key, plain, HUGE, ifMatch))).rows[0];
                assertEqual(r.status, "forbidden", key);
            }
            assertEqual((await catalog.canvasKvGet(sid, 1, "cm/t/0000000001")).value.v.text, "hidden", "unchanged");
            assertEqual(await catalog.canvasKvGet(sid, 1, "cm/t/0000000002"), null);
            assertEqual((await catalog.canvasKvWrite(sid, 1, "app/b", plain, null, HUGE)).status, "written", "app keys are unchanged");

            // Every cm/ ping is a pointer, so an older socket server can only fetch it again through the hiding get.
            const big = await writeCanvasCommentRow(catalog, sid, 1, "cm/t/0000000003", { text: "y".repeat(100) }, 0, by);
            assertEqual(big.ok, true);
            const deadline = Date.now() + 5000;
            while (pings.filter((p) => p.key.startsWith("cm/")).length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
            const cmPings = pings.filter((p) => p.key.startsWith("cm/"));
            assertEqual(cmPings.length, 3);
            assert(cmPings.every((p) => !("value" in p)), JSON.stringify(cmPings));
        } finally {
            await Promise.all([client.end(), listener.end()].map((x) => x.catch(() => {})));
            await catalog.close?.();
        }
    });

    it("IC-6: the largest delivered send receipt (300 items, 20 notes, all edited) fits the 16 KB control row", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env);
            const id = (n) => n.toString(36).padStart(10, "z");
            const label = "L".repeat(120);
            const author = { kind: "user", id: `entra/${"s".repeat(90)}`, label };
            const items = Array.from({ length: 300 }, (_, i) => `${id(i)}/${id(i + 1000)}@${9_999_000 + i}#0123abcd`);
            const notes = Array.from({ length: 20 }, (_, i) => `${id(i)}/${id(i + 1000)}: deleted after send`);
            const row = { v: 1, author, createdAt: "2026-12-08T00:00:00.000Z", items, status: "delivered", settledAt: "2026-12-08T00:00:01.000Z",
                notes, edited: items.map((_, i) => i), afterSeq: 9_999_999_999, scanSeq: 9_999_999_999 };
            const w = await writeCanvasCommentRow(catalog, sid, 1, "cm/b/b-zzzzzzzzzz", row, null, { kind: "user", id: author.id, label });
            assert(w.ok, JSON.stringify(w));
        } finally {
            await catalog.close?.();
        }
    });

    it("IC-2: a cm/ change pings only pilotswarm_canvas_comments, without a value; an app change pings only pilotswarm_canvas_live", { timeout: TIMEOUT }, async () => {
        // An older server LISTENs on pilotswarm_canvas_live only, so it never learns a comment key.
        const env = await getEnv();
        const catalog = await createCatalog(env);
        const listener = new pg.Client({ connectionString: env.store });
        try {
            const sid = await setup(catalog, env);
            await listener.connect();
            await listener.query("LISTEN pilotswarm_canvas_live");
            await listener.query("LISTEN pilotswarm_canvas_comments");
            const pings = [];
            listener.on("notification", (msg) => {
                try {
                    const p = JSON.parse(msg.payload);
                    if (p.schema === env.cmsSchema && p.sessionId === sid) pings.push({ channel: msg.channel, ...p });
                } catch { /* not ours */ }
            });
            const by = { kind: "user", id: "test/kv-alice", label: "Alice" };
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [put("app/a", { n: 1 })]);
            assertEqual((await writeCanvasCommentRow(catalog, sid, 1, "cm/t/0000000001", { text: "hidden" }, 0, by)).ok, true);
            assertEqual((await writeCanvasCommentRow(catalog, sid, 1, "cm/mode", { on: true, setRev: 1 }, 0, by)).ok, true);
            assertEqual((await catalog.canvasKvWrite(sid, 1, "cm/t/0000000001", null, null, HUGE)).status, "deleted");
            await writeCanvasKv(catalog, sid, 1, user(ALICE), [{ op: "delete", key: "app/a" }]);
            const deadline = Date.now() + 5000;
            while (pings.length < 5 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
            await new Promise((r) => setTimeout(r, 200)); // no late duplicates on the other channel
            const on = (channel) => pings.filter((p) => p.channel === channel).map((p) => `${p.op} ${p.key}`);
            assertEqual(on("pilotswarm_canvas_live").join(","), "put app/a,delete app/a", JSON.stringify(pings));
            assertEqual(on("pilotswarm_canvas_comments").join(","), "put cm/t/0000000001,put cm/mode,delete cm/t/0000000001", JSON.stringify(pings));
            for (const p of pings.filter((x) => x.channel === "pilotswarm_canvas_comments")) {
                assertEqual(Object.keys(p).sort().join(","), "channel,key,kind,op,rev,schema,sessionId,slot", "a pointer only");
                assertEqual(p.kind, "kv");
            }
        } finally {
            await listener.end().catch(() => {});
            await catalog.close?.();
        }
    });
});
