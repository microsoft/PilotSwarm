/**
 * Canvas comment operations against a real Postgres: the canvas KV procs (0064, 0106), the canvas record
 * (0107), real session shares and real session events. No LLM turns.
 *
 * Covers: the canvas record round trip, a full comment and send flow with list-time reconcile from real events,
 * concurrent replies and concurrent sends, tombstoned thread ids and the deletion krev, a legacy unmarked
 * cm/mode, and the auto-on after a draw.
 *
 * Run: npx vitest run test/local/canvas-comments.test.js
 */

import { describe, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { canvasCommentOp, canvasCommentAutoOn } from "../../dist/canvas-comments.js";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);

const ALICE = { provider: "test", subject: "cm-alice", email: "alice@test", displayName: "Alice" };
const BOB = { provider: "test", subject: "cm-bob", email: "bob@test", displayName: "Bob" };
const CAROL = { provider: "test", subject: "cm-carol", email: "carol@test", displayName: "Carol" };
const user = (p, isAdmin = false) => ({ kind: "user", provider: p.provider, subject: p.subject, isAdmin, label: p.displayName });

let n = 0;
const id = () => `${Date.now().toString(36).slice(-6)}${(n++).toString(36).padStart(4, "0")}`;

async function setup(catalog, env, suffix) {
    const sid = `cm-${suffix}-${env.runId}`;
    await catalog.createSession(sid, { model: "m", owner: ALICE });
    await catalog.grantSessionShare(sid, BOB, "read");
    await catalog.grantSessionShare(sid, CAROL, "write");
    await catalog.recordEvents(sid, [{ eventType: "session.canvas_updated", data: { rev: 1, slot: 1, sizeBytes: 10 } }]);
    await catalog.setCanvasCommentSettings(sid, 1, { rev: 1, comments: true, clearedRev: 0 });
    return sid;
}

function deps(catalog, sid, sent = []) {
    return {
        store: catalog, sessionId: sid, sent,
        enqueue: async (prompt, options) => {
            sent.push({ prompt, options });
            await catalog.recordEvents(sid, [{ eventType: "user.message", data: { content: prompt, clientMessageIds: options.clientMessageIds } }]);
        },
    };
}

const create = (d, who, tid, text = "Which flag?") => canvasCommentOp(d, who, { op: "create", slot: 1, tid, anchor: { kind: "canvas" }, quote: "", rev: 1, text });

async function threadBytes(catalog, env, sid) {
    const { rows } = await catalog.pool.query(
        `SELECT COALESCE(sum(octet_length(value::text)), 0)::bigint AS n FROM "${env.cmsSchema}".canvas_kv
          WHERE session_id = $1 AND slot = 1 AND deleted_at IS NULL AND left(key, 5) = 'cm/t/'`, [sid]);
    return Number(rows[0].n);
}

/** A legacy thread-class row of exactly `bytes` bytes, inserted past the procs (as rows from before 0106). */
async function legacyRow(catalog, env, sid, key, bytes) {
    const probe = async (n) => {
        const { rows } = await catalog.pool.query(`SELECT octet_length(jsonb_build_object('v', repeat('a', $1::int))::text) AS n`, [n]);
        return Number(rows[0].n);
    };
    const n = bytes - (await probe(0));
    assertEqual(await probe(n), bytes, "legacy row size");
    await catalog.pool.query(
        `INSERT INTO "${env.cmsSchema}".canvas_kv (session_id, slot, key, value) VALUES ($1, 1, $2, jsonb_build_object('v', repeat('a', $3::int)))`,
        [sid, key, n]);
}

describe("canvas comment operations", () => {
    it("the canvas record: an older draw never overwrites a newer one", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = `cm-rec-${env.runId}`;
            await catalog.createSession(sid, { model: "m", owner: ALICE });
            assertEqual(await catalog.getCanvasCommentSettings(sid, 1), null);
            await catalog.setCanvasCommentSettings(sid, 1, { rev: 3, comments: false, clearedRev: 2 });
            await catalog.setCanvasCommentSettings(sid, 1, { rev: 2, comments: true, clearedRev: 0 });
            const r = await catalog.getCanvasCommentSettings(sid, 1);
            assertEqual(JSON.stringify({ comments: r.comments, clearedRev: r.clearedRev, drawnRev: r.drawnRev }), JSON.stringify({ comments: false, clearedRev: 2, drawnRev: 3 }));
            // The latest_rev of 0045 is not moved by the record.
            const mint = await catalog.mintCanvasRev(sid, 1, 0);
            assert(mint >= 1, "mint still works on the row");
        } finally {
            await catalog.close?.();
        }
    });

    it("create, reply, send, and a list that settles the batch from the real event", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env, "flow");
            const d = deps(catalog, sid);
            const t = id();
            const created = await create(d, user(CAROL), t);
            assertEqual(created.ok, true, JSON.stringify(created));
            const rid = id();
            assertEqual((await canvasCommentOp(d, user(ALICE), { op: "reply", slot: 1, tid: t, rid, rev: 1, text: "Good point" })).ok, true);
            const bobList = await canvasCommentOp(d, user(BOB), { op: "list", slot: 1 });
            assertEqual(bobList.me.canComment, false);
            assertEqual(bobList.threads.length, 1);
            assertEqual((await create(d, user(BOB), id())).code, "FORBIDDEN", "a read sharer cannot comment");
            const batch = `b-${id()}`;
            // A send that the queue never confirms: no event is recorded here.
            const quiet = { ...d, enqueue: async (prompt, options) => d.sent.push({ prompt, options }) };
            const sent = await canvasCommentOp(quiet, user(CAROL), { op: "send", slot: 1, batch, items: [{ tid: t, rid: null }] });
            assertEqual(sent.batch.status, "queued", JSON.stringify(sent));
            assertEqual(d.sent[0].options.clientMessageIds[0], `cm:1:${batch}`);
            // The turn records the message; the tab is gone; the next list settles it.
            await catalog.recordEvents(sid, [{ eventType: "user.message", data: { content: d.sent[0].prompt, clientMessageIds: [`cm:1:${batch}`] } }]);
            const list = await canvasCommentOp(d, user(CAROL), { op: "list", slot: 1 });
            assertEqual(list.threads[0].status, "sent");
            assertEqual(list.threads[0].replies[0].status, "saved", "Alice's reply was not in the batch");
            assertEqual(list.batches.length, 0);
            assertEqual((await catalog.canvasKvGet(sid, 1, `cm/b/${batch}`)).value.v.status, "delivered", "kept as a receipt");
            // A people read on the generic path never sees a comment row.
            const generic = await catalog.canvasKvList(sid, 1, null, 200, null, "cm/");
            assertEqual(generic.length, 0);
        } finally {
            await catalog.close?.();
        }
    });

    it("reconcile by one event: an overflow returns the items, a user.message delivers them", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env, "rec");
            const sent = [];
            const quiet = { store: catalog, sessionId: sid, enqueue: async (prompt, options) => { sent.push({ prompt, options }); } };
            const t = id();
            await create(quiet, user(CAROL), t);
            const b1 = `b-${id()}`;
            await canvasCommentOp(quiet, user(CAROL), { op: "send", slot: 1, batch: b1, items: [{ tid: t, rid: null }] });
            await catalog.recordEvents(sid, [{ eventType: "session.fifo_overflow", data: { clientMessageIds: [`cm:1:${b1}`], reasons: ["full"] } }]);
            const [ov] = await catalog.getSessionEventsBefore(sid, Number.MAX_SAFE_INTEGER, 1);
            const returned = await canvasCommentOp(quiet, user(CAROL), { op: "reconcile", slot: 1, batch: b1, seq: ov.seq });
            assertEqual(returned.batch.status, "returned");
            assertEqual(returned.threads[0].status, "saved");
            const b2 = `b-${id()}`;
            assertEqual((await canvasCommentOp(quiet, user(CAROL), { op: "send", slot: 1, batch: b2, items: [{ tid: t, rid: null }] })).batch.status, "queued");
            await catalog.recordEvents(sid, [{ eventType: "user.message", data: { content: `[canvas-comments] ${JSON.stringify({ slot: 1, batch: b2, count: 1, items: [] })}`, clientMessageIds: [`cm:1:${b2}`] } }]);
            const [um] = await catalog.getSessionEventsBefore(sid, Number.MAX_SAFE_INTEGER, 1);
            const delivered = await canvasCommentOp(quiet, user(CAROL), { op: "reconcile", slot: 1, batch: b2, seq: um.seq });
            assertEqual(delivered.batch.status, "delivered");
            assertEqual(delivered.threads[0].status, "sent");
            const again = await canvasCommentOp(quiet, user(CAROL), { op: "reconcile", slot: 1, batch: b2, seq: um.seq });
            assertEqual(again.batch.status, "delivered", "a second tab's reconcile after the row is gone");
        } finally {
            await catalog.close?.();
        }
    });

    it("concurrent replies are all kept; concurrent sends of one item enqueue once", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env, "race");
            const d = deps(catalog, sid);
            const t = id();
            await create(d, user(CAROL), t);
            const rids = [id(), id(), id()];
            const replies = await Promise.all(rids.map((rid, i) => canvasCommentOp(d, i === 0 ? user(ALICE) : user(CAROL), { op: "reply", slot: 1, tid: t, rid, rev: 1, text: `r${i}` })));
            for (const r of replies) assertEqual(r.ok, true, JSON.stringify(r));
            const got = await canvasCommentOp(d, user(BOB), { op: "get", slot: 1, tid: t });
            assertEqual(got.thread.replies.length, 3);
            const t2 = id();
            await create(d, user(CAROL), t2);
            const sends = await Promise.all([0, 1, 2].map(() => canvasCommentOp(d, user(CAROL), { op: "send", slot: 1, batch: `b-${id()}`, items: [{ tid: t2, rid: null }] })));
            // At most one claim enqueues. Claims in the same millisecond all stop (a retry sends), so zero is allowed.
            const ok = sends.filter((r) => r.ok);
            assert(ok.length <= 1, JSON.stringify(sends));
            assertEqual(d.sent.filter((x) => x.prompt.includes(t2)).length, ok.length);
            for (const r of sends.filter((x) => !x.ok)) assertEqual(r.code, "CONFLICT", JSON.stringify(r));
        } finally {
            await catalog.close?.();
        }
    });

    it("a deleted thread id: NOT_FOUND with its deletion krev, and never created again", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env, "tomb");
            const d = deps(catalog, sid);
            const t = id();
            const c = await create(d, user(CAROL), t);
            const del = await canvasCommentOp(d, user(ALICE), { op: "delete", slot: 1, tid: t, expectRev: c.thread.krev });
            assertEqual(del.ok, true);
            assertEqual(del.krev, c.thread.krev + 1);
            const get = await canvasCommentOp(d, user(BOB), { op: "get", slot: 1, tid: t });
            assertEqual(get.code, "NOT_FOUND");
            assertEqual(get.krev, del.krev);
            assertEqual(await catalog.canvasKvGet(sid, 1, `cm/t/${t}`), null, "the probe wrote nothing");
            assertEqual((await create(d, user(CAROL), t)).code, "CONFLICT");
        } finally {
            await catalog.close?.();
        }
    });

    it("a legacy unmarked cm/mode is overwritten at its revision; auto-on follows open threads", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env, "mode");
            const d = deps(catalog, sid);
            // A row an app wrote before comments existed (the store now refuses such a write).
            await catalog.pool.query(`INSERT INTO "${env.cmsSchema}".canvas_kv (session_id, slot, key, value) VALUES ($1, 1, 'cm/mode', $2::jsonb)`,
                [sid, JSON.stringify({ v: { on: true, setRev: 9 }, by: { kind: "user", id: "x", label: null }, at: "t" })]);
            const legacy = { rev: 1 };
            const list = await canvasCommentOp(d, user(CAROL), { op: "list", slot: 1 });
            assertEqual(JSON.stringify(list.mode), JSON.stringify({ on: false, setRev: 0, krev: 0 }));
            const on = await canvasCommentOp(d, user(CAROL), { op: "mode", slot: 1, on: false, rev: 1, expectRev: 0 });
            assertEqual(on.ok, true, JSON.stringify(on));
            assertEqual(on.mode.krev, legacy.rev + 1);
            assertEqual(JSON.stringify(await canvasCommentAutoOn(catalog, sid, 1, 2)), JSON.stringify({ written: false }), "no open thread");
            await create(d, user(CAROL), id());
            assertEqual(JSON.stringify(await canvasCommentAutoOn(catalog, sid, 1, 2)), JSON.stringify({ written: true }));
            const row = await catalog.canvasKvGet(sid, 1, "cm/mode");
            assertEqual(JSON.stringify(row.value.v), JSON.stringify({ on: true, setRev: 2 }));
            assertEqual(row.value.src, "cm");
        } finally {
            await catalog.close?.();
        }
    });

    it("the thread byte budget: a rewrite that does not grow passes at the exact cap and over it; growth and new rows do not", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const catalog = await createCatalog(env);
        try {
            const sid = await setup(catalog, env, "cap");
            const d = deps(catalog, sid);
            const t = id();
            assertEqual((await create(d, user(CAROL), t, "Sent at the cap")).ok, true);
            const CAP = 2 * 1024 * 1024;
            // Fill the class to exactly the cap with legacy rows of at most 30,000 bytes.
            let left = CAP - (await threadBytes(catalog, env, sid));
            let i = 0;
            while (left > 0) {
                const size = left > 60_000 ? 30_000 : left > 30_000 ? left - 20_000 : left;
                await legacyRow(catalog, env, sid, `cm/t/legacy${String(i++).padStart(4, "0")}`, size);
                left -= size;
            }
            assertEqual(await threadBytes(catalog, env, sid), CAP, "exactly at the cap");
            assertEqual((await create(d, user(CAROL), id())).code, "QUOTA", "a new thread does not fit");
            const batch = `b-${id()}`;
            const quiet = { store: catalog, sessionId: sid, enqueue: async () => {} };
            const sent = await canvasCommentOp(quiet, user(CAROL), { op: "send", slot: 1, batch, items: [{ tid: t, rid: null }] });
            assertEqual(sent.batch?.status, "queued", JSON.stringify(sent));
            const grow = await canvasCommentOp(d, user(ALICE), { op: "reply", slot: 1, tid: t, rid: id(), rev: 1, text: "grows" });
            assertEqual(grow.code, "QUOTA", "a reply grows the row");
            // Over the cap (more legacy rows), delivery still marks the item sent.
            await legacyRow(catalog, env, sid, "cm/t/legacyover", 10_000);
            assert(await threadBytes(catalog, env, sid) > CAP, "over the cap");
            await catalog.recordEvents(sid, [{ eventType: "user.message", data: { content: `[canvas-comments] ${JSON.stringify({ slot: 1, batch, count: 1, items: [] })}`, clientMessageIds: [`cm:1:${batch}`] } }]);
            const [ev] = await catalog.getSessionEventsBefore(sid, Number.MAX_SAFE_INTEGER, 1);
            const done = await canvasCommentOp(quiet, user(CAROL), { op: "reconcile", slot: 1, batch, seq: ev.seq });
            assertEqual(done.batch.status, "delivered", JSON.stringify(done));
            assertEqual(done.threads[0].status, "sent");
        } finally {
            await catalog.close?.();
        }
    });
});
