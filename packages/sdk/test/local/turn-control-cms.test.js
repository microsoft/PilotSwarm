/**
 * Session turn control, phase A2: migration 0082 procedures against real
 * PostgreSQL (design 7.1, Spec FR-001..FR-004, FR-009, FR-010, FR-014,
 * FR-015, FR-021; plan P17, P19, P20).
 *
 * No model, worker or orchestration: the procedures are driven directly
 * through PgSessionCatalog, the way the worker and the management client
 * will call them.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { DATABASE_URL, TEST_SCHEMA_PREFIX, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalogProvider } from "../../src/index.ts";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { runCmsMigrations } from "../../src/cms-migrator.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const TIMEOUT = 120_000;

let env;
let catalog;
let pool;

const sid = () => `tc-${randomUUID()}`;
const rid = () => randomUUID();

async function newSession(opts = {}) {
    const id = sid();
    await catalog.createSession(id, { model: "m", ...opts, ...rootBinding() });
    return id;
}

async function events(sessionId, types) {
    return catalog.getSessionEvents(sessionId, 0, 500, types);
}

async function outcomes(sessionId) {
    const rows = await events(sessionId, ["session.control_outcome"]);
    return Object.fromEntries(rows.map((e) => [e.data.seq, e.data.outcome]));
}

async function closings(sessionId) {
    return (await events(sessionId, ["session.carried_steers_closed"])).map((e) => e.data);
}

async function sessionRow(sessionId) {
    const { rows } = await pool.query(
        `SELECT active_turn_index, turn_high, turn_base_seq FROM "${env.cmsSchema}".sessions WHERE session_id = $1`,
        [sessionId],
    );
    return rows[0];
}

function writebackInput(sessionId, turnIndex, extra = {}) {
    return {
        sessionId, agentId: null, model: "m", reasoningEffort: null, turnIndex,
        startedAt: new Date(), endedAt: new Date(), durationMs: 1,
        tokensInput: 0, tokensOutput: 0, tokensCacheRead: 0, tokensCacheWrite: 0,
        toolCalls: 0, toolErrors: 0, toolNames: [], resultType: "completed", errorMessage: null,
        workerNodeId: "w", state: "idle", lastActiveAt: new Date(), lastError: null, waitReason: null,
        currentIteration: turnIndex + 1, ...extra,
    };
}

const steer = (s, text = "guidance", requestId = rid()) => catalog.turnControlAdd(s, "steer", text, requestId, { kind: "user", provider: "dev", subject: "alice" });
const stop = (s, reason = "Stopped by user", requestId = rid()) => catalog.turnControlAdd(s, "stop", reason, requestId, null);

// One schema for the whole file (the suite env resets its schemas after each test).
beforeAll(async () => {
    env = { store: DATABASE_URL, cmsSchema: `${TEST_SCHEMA_PREFIX}_turn_control_cms_${randomUUID().replaceAll("-", "").slice(0, 12)}` };
    await ensureTestCatalogSchema(env.cmsSchema, { store: env.store });
    catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
    await catalog.initialize();
    pool = new pg.Pool({ connectionString: env.store, max: 4 });
}, TIMEOUT);

afterAll(async () => {
    await catalog?.close();
    await pool?.query(`DROP SCHEMA IF EXISTS "${env.cmsSchema}" CASCADE`).catch(() => {});
    await pool?.end();
});

describe("turn control procedures (migration 0082)", () => {
    it("adds a steer to a running turn, records it, and notifies", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 3);
        const listener = new pg.Client({ connectionString: env.store });
        await listener.connect();
        // The channel is shared by every schema (other test files notify on it too): wait for this session's.
        const got = new Promise((resolve) => listener.on("notification", (m) => {
            if (JSON.parse(m.payload ?? "{}").sessionId === s) resolve(m);
        }));
        await listener.query("LISTEN pilotswarm_turn_control");
        try {
            const requestId = rid();
            const added = await steer(s, "use the v2 API", requestId);
            expect(added).toEqual({ seq: expect.any(Number), turn: 3 });
            const note = await got;
            expect(JSON.parse(note.payload)).toEqual({ schema: env.cmsSchema, sessionId: s });
            const [event] = await events(s, ["user.steer"]);
            expect(event.seq).toBe(added.seq);
            expect(event.data).toEqual({ turn: 3, text: "use the v2 API", requestId, actor: { kind: "user", provider: "dev", subject: "alice" } });
        } finally {
            await listener.end();
        }
    }, TIMEOUT);

    it("refuses with a distinct reason", async () => {
        expect(await steer("missing-session")).toEqual({ refused: "not_found" });

        const idle = await newSession();
        expect(await steer(idle)).toEqual({ refused: "no_turn" });
        expect(await stop(idle)).toEqual({ refused: "no_turn" });

        const legacy = await newSession();
        await catalog.setActiveTurnIndex(legacy, 2);
        expect(await steer(legacy)).toEqual({ refused: "legacy_turn" });

        const full = await newSession();
        await catalog.turnStart(full, 1);
        for (let i = 0; i < 20; i++) expect((await steer(full, `s${i}`)).seq).toEqual(expect.any(Number));
        expect(await steer(full, "21st")).toEqual({ refused: "too_many" });
        // The cap bounds Steers only: a Stop is still accepted with 20 open controls.
        const halt = await stop(full, "Stopped by user");
        expect(halt.seq).toEqual(expect.any(Number));
        expect((await events(full, ["user.stop"])).map((e) => e.seq)).toEqual([halt.seq]);

        const reused = await newSession();
        await catalog.turnStart(reused, 1);
        const id = rid();
        await steer(reused, "first", id);
        expect(await steer(reused, "other text", id)).toEqual({ refused: "request_id_reused" });
        expect(await stop(reused, "first", id)).toEqual({ refused: "request_id_reused" });
        expect((await events(reused, ["user.steer", "user.stop"])).length).toBe(1);
    }, TIMEOUT);

    it("returns the first answer for a retried request id, also after the turn ended", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 4);
        const id = rid();
        const first = await steer(s, "again", id);
        expect(await steer(s, "again", id)).toEqual({ ...first, repeat: true });
        await catalog.completeTurnWriteback(writebackInput(s, 4));
        await catalog.turnEnd(s, 4, 0, "other", []);
        expect(await steer(s, "again", id)).toEqual({ ...first, repeat: true });
        expect((await events(s, ["user.steer"])).length).toBe(1);
    }, TIMEOUT);

    describe("steering turned off (the resolved flag, checked under the row lock after the retry lookup)", () => {
        const add = (s, kind, text, requestId, allowed) => catalog.turnControlAdd(s, kind, text, requestId, null, allowed);

        it("a lost-response retry gets its first answer; a new Steer is refused; a Stop ignores the flag", async () => {
            const s = await newSession();
            await catalog.turnStart(s, 4);
            const id = rid();
            const first = await add(s, "steer", "guidance", id, true);
            expect(first.seq).toBeGreaterThan(0);
            expect(await add(s, "steer", "guidance", id, false)).toEqual({ ...first, repeat: true });
            expect(await add(s, "steer", "new guidance", rid(), false)).toEqual({ refused: "steering_disabled" });
            const halt = await add(s, "stop", "Stopped by user", rid(), false);
            expect(halt.seq).toBeGreaterThan(first.seq);
            expect((await events(s, ["user.steer"])).length).toBe(1);
        }, TIMEOUT);

        it("the flag is checked before the turn state: a Steer with no running turn is refused as disabled, a retry still answers", async () => {
            const s = await newSession();
            await catalog.turnStart(s, 1);
            const id = rid();
            const first = await add(s, "steer", "guidance", id, true);
            await catalog.completeTurnWriteback(writebackInput(s, 1));
            await catalog.turnEnd(s, 1, 0, "other", []);
            expect(await add(s, "steer", "guidance", id, false)).toEqual({ ...first, repeat: true });
            expect(await add(s, "steer", "other", rid(), false)).toEqual({ refused: "steering_disabled" });
        }, TIMEOUT);

        it("a retry after a revive follows the lifetime rule: the old request id is not answered from the old lifetime", async () => {
            const s = await newSession();
            await catalog.turnStart(s, 2);
            const id = rid();
            const old = await add(s, "steer", "guidance", id, true);
            await catalog.softDeleteSession(s);
            await catalog.createSession(s, { model: "m", ...rootBinding() });
            await catalog.turnStart(s, 0);
            expect(await add(s, "steer", "guidance", id, false)).toEqual({ refused: "steering_disabled" });
            const fresh = await add(s, "steer", "guidance", id, true);
            expect(fresh.repeat).toBeUndefined();
            expect(fresh.seq).toBeGreaterThan(old.seq);
            expect(fresh.turn).toBe(0);
        }, TIMEOUT);
    });

    it("a stale end-of-turn write for an older turn leaves a newer started turn running and open to controls", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 5);
        // Worker B finishes turn 5 and starts turn 6; worker A's turn-5 write was held and comes late.
        await catalog.completeTurnWriteback(writebackInput(s, 5));
        await catalog.turnEnd(s, 5, 0, "other", []);
        await catalog.updateSession(s, { state: "running" });
        await catalog.turnStart(s, 6);
        expect(await catalog.completeTurnWriteback(writebackInput(s, 5, { state: "idle", currentIteration: 99 }))).toBe(false);
        const row = await sessionRow(s);
        expect(row.active_turn_index).toBe(6);
        expect((await catalog.getSession(s)).state).toBe("running");
        expect((await catalog.getSession(s)).currentIteration).not.toBe(99);
        expect((await steer(s, "for turn 6")).turn).toBe(6);

        // The current turn's own write still ends it.
        expect(await catalog.completeTurnWriteback(writebackInput(s, 6))).toBe(true);
        expect((await sessionRow(s)).active_turn_index).toBe(null);
    }, TIMEOUT);

    it("a legacy turn's end-of-turn write ends it as before (no turn control: turn_high -1)", async () => {
        const s = await newSession();
        await catalog.setActiveTurnIndex(s, 2);
        expect(await catalog.completeTurnWriteback(writebackInput(s, 2))).toBe(false);
        expect((await sessionRow(s)).active_turn_index).toBe(null);
        expect((await catalog.getSession(s)).state).toBe("idle");
    }, TIMEOUT);

    it("a stale turn end for an older turn (design 3.9) changes nothing of the newer turn and writes nothing twice", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 4);
        const carriedFrom4 = await steer(s, "from 4");
        await catalog.turnEnd(s, 4, 0, "other", []);
        await catalog.turnStart(s, 5);
        const a = await steer(s, "during 5");
        // Worker B ends turn 5 (the winner), then turn 6 starts with an open steer.
        const winner = await catalog.turnEnd(s, 5, a.seq, "other", [carriedFrom4.seq]);
        await catalog.turnStart(s, 6);
        const b = await steer(s, "during 6");
        const before = await events(s);

        // Worker A, stale, ends turn 5 late with the adopted result.
        expect(await catalog.turnEnd(s, 5, a.seq, "other", [carriedFrom4.seq])).toEqual(winner);
        // ...or with a different result kind: still nothing for turn 6.
        await catalog.turnEnd(s, 5, 0, "stopped", [carriedFrom4.seq]);

        expect((await events(s)).length).toBe(before.length);
        expect((await sessionRow(s)).active_turn_index).toBe(6);
        expect((await catalog.turnLook([{ sessionId: s, turn: 6, after: 0 }]))[0].controls.map((c) => c.seq)).toEqual([b.seq]);
        expect((await outcomes(s))[a.seq]).toBe("delivered");
    }, TIMEOUT);

    it("turn start marks the turn running, returns open controls in order, refuses stale starts and reports stopped", async () => {
        const s = await newSession();
        expect(await catalog.turnStart(s, 2)).toEqual({ stopped: false, controls: [] });
        expect(await sessionRow(s)).toMatchObject({ active_turn_index: 2, turn_high: 2 });
        const row = await catalog.getSession(s);
        expect(row.turnHigh).toBe(2);
        expect(row.activeTurnIndex).toBe(2);

        const a = await steer(s, "a");
        const b = await stop(s, "halt");
        const again = await catalog.turnStart(s, 2);
        expect(again.stopped).toBe(false);
        expect(again.controls.map((c) => [c.seq, c.kind, c.text])).toEqual([[a.seq, "steer", "a"], [b.seq, "stop", "halt"]]);
        for (const c of again.controls) expect(Number.isNaN(Date.parse(c.createdAt))).toBe(false);

        expect(await catalog.turnStart(s, 1)).toEqual({ stale: true });

        await catalog.completeTurnWriteback(writebackInput(s, 2));
        await catalog.turnEnd(s, 2, 0, "stopped", []);
        expect(await catalog.turnStart(s, 2)).toEqual({ stopped: true, controls: [] });
    }, TIMEOUT);

    it("look returns only controls after the cursor, per running turn", async () => {
        const s1 = await newSession();
        const s2 = await newSession();
        await catalog.turnStart(s1, 1);
        await catalog.turnStart(s2, 7);
        const a = await steer(s1, "a");
        const b = await steer(s1, "b");
        const c = await stop(s2, "c");
        const rows = await catalog.turnLook([
            { sessionId: s1, turn: 1, after: a.seq },
            { sessionId: s2, turn: 7, after: 0 },
            { sessionId: s2, turn: 6, after: 0 },
        ]);
        const bySession = Object.fromEntries(rows.map((r) => [`${r.sessionId}/${r.turn}`, r.controls.map((x) => x.seq)]));
        expect(bySession).toEqual({ [`${s1}/1`]: [b.seq], [`${s2}/7`]: [c.seq], [`${s2}/6`]: [] });
        expect(await catalog.turnLook([])).toEqual([]);
    }, TIMEOUT);

    describe("turn end gives every open control one outcome (Spec FR-009)", () => {
        async function turnWith({ result, cursorAfterFirst, withStop }) {
            const s = await newSession();
            await catalog.turnStart(s, 5);
            const first = await steer(s, "first");
            const second = await steer(s, "second");
            const st = withStop ? await stop(s, "halt") : null;
            const writeback = await catalog.completeTurnWriteback(writebackInput(s, 5));
            expect(writeback).toBe(true);
            const cursor = cursorAfterFirst ? first.seq : 0;
            const end = await catalog.turnEnd(s, 5, cursor, result, []);
            return { s, first, second, st, cursor, end };
        }

        it("a turn that finished otherwise: delivered, carried, too late", async () => {
            const { s, first, second, end } = await turnWith({ result: "other", cursorAfterFirst: true });
            expect(await outcomes(s)).toEqual({ [first.seq]: "delivered", [second.seq]: "carried" });
            expect(end).toEqual({ stopped: false, late: [{ seq: second.seq, text: "second" }], replaced: [] });

            const withStop = await turnWith({ result: "other", cursorAfterFirst: true, withStop: true });
            expect(await outcomes(withStop.s)).toEqual({
                [withStop.first.seq]: "delivered", [withStop.second.seq]: "not_delivered", [withStop.st.seq]: "too_late",
            });
            expect(withStop.end).toEqual({ stopped: false, late: [], replaced: [] });
        }, TIMEOUT);

        it("a turn that returned an error: delivered, carried into the retry, or stopped by an open Stop", async () => {
            const plain = await turnWith({ result: "error", cursorAfterFirst: true });
            expect(await outcomes(plain.s)).toEqual({ [plain.first.seq]: "delivered", [plain.second.seq]: "carried" });
            expect(plain.end).toEqual({ stopped: false, late: [{ seq: plain.second.seq, text: "second" }], replaced: [] });

            const stopped = await turnWith({ result: "error", cursorAfterFirst: true, withStop: true });
            expect(await outcomes(stopped.s)).toEqual({
                [stopped.first.seq]: "delivered", [stopped.second.seq]: "not_delivered", [stopped.st.seq]: "stopped",
            });
            expect(stopped.end).toEqual({ stopped: true, late: [], replaced: [] });
        }, TIMEOUT);

        it("a stopped turn: every steer not delivered, even one at or below the cursor", async () => {
            const { s, first, second, st, end } = await turnWith({ result: "stopped", cursorAfterFirst: true, withStop: true });
            expect(await outcomes(s)).toEqual({ [first.seq]: "not_delivered", [second.seq]: "not_delivered", [st.seq]: "stopped" });
            expect(end).toEqual({ stopped: true, late: [], replaced: [] });
        }, TIMEOUT);

        it("is idempotent: a second call writes nothing and answers the same", async () => {
            const { s, end } = await turnWith({ result: "other", cursorAfterFirst: true, withStop: false });
            const before = (await events(s, ["session.control_outcome"])).length;
            const again = await catalog.turnEnd(s, 5, 0, "other", []);
            expect(again).toEqual(end);
            expect((await events(s, ["session.control_outcome"])).length).toBe(before);
            expect((await sessionRow(s)).active_turn_index).toBe(null);
        }, TIMEOUT);
    });

    it("closes carried steers folded into a turn as ran or stopped, never on an error, once", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        const late1 = await steer(s, "late one");
        const late2 = await steer(s, "late two");
        await catalog.completeTurnWriteback(writebackInput(s, 1));
        await catalog.turnEnd(s, 1, 0, "other", []);
        const carried = [late1.seq, late2.seq];

        await catalog.turnStart(s, 2);
        await catalog.completeTurnWriteback(writebackInput(s, 2));
        await catalog.turnEnd(s, 2, 0, "error", carried);
        expect(await closings(s)).toEqual([]);

        await catalog.turnStart(s, 3);
        expect(await catalog.completeTurnWriteback(writebackInput(s, 3))).toBe(false);
        await catalog.turnEnd(s, 3, 0, "other", carried);
        expect(await closings(s)).toEqual([{ seqs: carried, turnIndex: 3, reason: "ran" }]);
        await catalog.turnEnd(s, 3, 0, "other", carried);
        await catalog.turnEnd(s, 3, 0, "stopped", carried);
        expect((await closings(s)).length).toBe(1);

        const t = await newSession();
        await catalog.turnStart(t, 1);
        const late = await steer(t, "late");
        await catalog.completeTurnWriteback(writebackInput(t, 1));
        await catalog.turnEnd(t, 1, 0, "other", []);
        await catalog.turnStart(t, 2);
        await catalog.turnEnd(t, 2, 0, "stopped", [late.seq]);
        expect(await closings(t)).toEqual([{ seqs: [late.seq], turnIndex: 2, reason: "stopped" }]);
    }, TIMEOUT);

    it("the end-of-turn write reports open controls, ordered against a concurrent add by the row lock", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        expect(await catalog.completeTurnWriteback(writebackInput(s, 1))).toBe(false);

        // Add first, inside a transaction that holds the row lock; the write waits, then sees it.
        const a = await newSession();
        await catalog.turnStart(a, 1);
        const adder = await pool.connect();
        try {
            await adder.query("BEGIN");
            const added = await adder.query(`SELECT "${env.cmsSchema}".cms_turn_control_add($1, 'steer', 'x', $2, NULL) AS r`, [a, rid()]);
            expect(added.rows[0].r.seq).toEqual(expect.any(Number));
            const writeback = catalog.completeTurnWriteback(writebackInput(a, 1));
            await adder.query("SELECT pg_sleep(0.3)");
            await adder.query("COMMIT");
            expect(await writeback).toBe(true);
        } finally {
            adder.release();
        }

        // Write first: the real end-of-turn write runs inside a transaction that
        // holds the row lock; the add waits, then is refused and records nothing.
        const b = await newSession();
        await catalog.turnStart(b, 1);
        const writer = await pool.connect();
        try {
            await writer.query("BEGIN");
            const w = writebackInput(b, 1);
            const written = await writer.query(
                `SELECT "${env.cmsSchema}".cms_complete_turn_writeback($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) AS has_controls`,
                [w.sessionId, w.agentId, w.model, w.reasoningEffort, w.turnIndex, w.startedAt, w.endedAt, w.durationMs,
                    w.tokensInput, w.tokensOutput, w.tokensCacheRead, w.tokensCacheWrite, w.toolCalls, w.toolErrors, w.toolNames,
                    w.resultType, w.errorMessage, w.workerNodeId, w.state, w.lastActiveAt, w.lastError, w.waitReason, w.currentIteration],
            );
            expect(written.rows[0].has_controls).toBe(false);
            const add = steer(b, "too late");
            await writer.query("SELECT pg_sleep(0.3)");
            await writer.query("COMMIT");
            expect(await add).toEqual({ refused: "no_turn" });
            expect(await events(b, ["user.steer", "user.stop"])).toEqual([]);
        } finally {
            writer.release();
        }
    }, TIMEOUT);

    it("a turn without controls makes today's catalog round trips: turn start in place of set-running-turn, and no turn end", async () => {
        const count = async (fn) => {
            const original = catalog.pool.query.bind(catalog.pool);
            let n = 0;
            catalog.pool.query = (...args) => { n += 1; return original(...args); };
            try { await fn(); } finally { catalog.pool.query = original; }
            return n;
        };
        const today = await newSession();
        const todayCalls = await count(async () => {
            await catalog.setActiveTurnIndex(today, 1);
            await catalog.completeTurnWriteback(writebackInput(today, 1));
        });
        const turnControl = await newSession();
        let hasControls;
        const newCalls = await count(async () => {
            await catalog.turnStart(turnControl, 1);
            hasControls = await catalog.completeTurnWriteback(writebackInput(turnControl, 1));
            // The worker skips turn end (T8) when the write reports no controls.
        });
        expect(hasControls).toBe(false);
        expect(newCalls).toBe(todayCalls);
        expect(await events(turnControl, ["session.control_outcome", "session.carried_steers_closed"])).toEqual([]);
    }, TIMEOUT);

    it("a give-up write closes open controls and unclosed carried steers as gave_up", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        const late = await steer(s, "late");
        await catalog.completeTurnWriteback(writebackInput(s, 1));
        await catalog.turnEnd(s, 1, 0, "other", []);
        await catalog.turnStart(s, 2);
        const open = await steer(s, "open");
        const halt = await stop(s, "halt");
        await catalog.updateSession(s, { state: "error", lastError: "boom", closeControls: true });
        expect(await outcomes(s)).toMatchObject({ [late.seq]: "carried", [open.seq]: "not_delivered", [halt.seq]: "stopped" });
        expect(await closings(s)).toEqual([{ seqs: [late.seq], turnIndex: expect.any(Number), reason: "gave_up" }]);

        await catalog.updateSession(s, { state: "error", closeControls: true });
        expect((await closings(s)).length).toBe(1);
        expect((await events(s, ["session.control_outcome"])).length).toBe(3);
    }, TIMEOUT);

    it("terminal states close open controls and unclosed carried steers as terminal; other updates close nothing", async () => {
        for (const state of ["completed", "failed", "cancelled"]) {
            const s = await newSession();
            await catalog.turnStart(s, 1);
            const late = await steer(s, "late");
            await catalog.completeTurnWriteback(writebackInput(s, 1));
            await catalog.turnEnd(s, 1, 0, "other", []);
            await catalog.turnStart(s, 2);
            const open = await steer(s, "open");
            await catalog.updateSession(s, { state: "idle" });
            await catalog.updateSession(s, { title: "renamed" });
            expect(await closings(s)).toEqual([]);
            expect((await outcomes(s))[open.seq]).toBeUndefined();
            await catalog.updateSession(s, { state });
            expect((await outcomes(s))[open.seq]).toBe("not_delivered");
            expect(await closings(s)).toEqual([{ seqs: [late.seq], turnIndex: expect.any(Number), reason: "terminal" }]);
        }
    }, TIMEOUT);

    it("a steer closed as ran is never closed again", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        const late = await steer(s, "late");
        await catalog.turnEnd(s, 1, 0, "other", []);
        await catalog.turnStart(s, 2);
        await catalog.turnEnd(s, 2, 0, "other", [late.seq]);
        await catalog.updateSession(s, { state: "completed" });
        expect(await closings(s)).toEqual([{ seqs: [late.seq], turnIndex: 2, reason: "ran" }]);
    }, TIMEOUT);

    it("a revived session starts a new lifetime: old outcomes, open controls and carried steers do not reach its turns", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 0);
        await stop(s, "old stop");
        await catalog.turnEnd(s, 0, 0, "stopped", []);
        await catalog.turnStart(s, 1);
        const late = await steer(s, "old late");
        await catalog.turnEnd(s, 1, 0, "other", []);
        await catalog.turnStart(s, 2);
        const open = await steer(s, "old open");

        await catalog.softDeleteSession(s);
        await catalog.createSession(s, { model: "m", ...rootBinding() });

        const row = await sessionRow(s);
        expect(row.turn_high).toBe(-1);
        expect(row.active_turn_index).toBe(null);
        const maxSeq = Math.max(...(await events(s)).map((e) => e.seq));
        expect(Number(row.turn_base_seq)).toBe(maxSeq);
        expect((await outcomes(s))[open.seq]).toBe("not_delivered");
        expect(await closings(s)).toEqual([{ seqs: [late.seq], turnIndex: expect.any(Number), reason: "terminal" }]);

        expect(await catalog.turnStart(s, 0)).toEqual({ stopped: false, controls: [] });
        await catalog.turnStart(s, 1);
        expect(await catalog.turnEnd(s, 1, 0, "other", [])).toEqual({ stopped: false, late: [], replaced: [] });
        await catalog.turnStart(s, 2);
        const fresh = await steer(s, "new", rid());
        expect(fresh.turn).toBe(2);
    }, TIMEOUT);

    it("a system-session restart archive resets the turn columns, and its revive starts at turn 0", async () => {
        const s = await newSession({ isSystem: true });
        await catalog.turnStart(s, 9);
        await steer(s, "old");
        await catalog.archiveSystemSessionForRestart(s, "completed");
        expect(await sessionRow(s)).toMatchObject({ active_turn_index: null, turn_high: -1 });
        await catalog.createSession(s, { model: "m", isSystem: true, ...rootBinding() });
        expect(await catalog.turnStart(s, 0)).toEqual({ stopped: false, controls: [] });
        expect((await steer(s, "new")).turn).toBe(0);
    }, TIMEOUT);

    it("0081-era catalog calls keep working against 0082", async () => {
        const s = await newSession();
        await catalog.setActiveTurnIndex(s, 3);
        const input = writebackInput(s, 3);
        await pool.query(
            `SELECT "${env.cmsSchema}".cms_complete_turn_writeback($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
            [input.sessionId, null, "m", null, 3, input.startedAt, input.endedAt, 1, 0, 0, 0, 0, 0, 0, [], "completed", null, "w", "idle", input.lastActiveAt, null, null, 4],
        );
        expect((await sessionRow(s)).active_turn_index).toBe(null);
        await catalog.updateSession(s, { state: "running", title: "t" });
        const row = await catalog.getSession(s);
        expect(row.title).toBe("t");
        expect(row.turnHigh).toBe(-1);
        expect((await catalog.listSessions()).some((r) => r.sessionId === s)).toBe(true);
    }, TIMEOUT);

    it("upgrades a database at 0081 with a running legacy turn", async () => {
        const schema = `${TEST_SCHEMA_PREFIX}_turn_control_up_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0081"), 0x63_6D_73);
            const q = (text, values) => pool.query(text.replaceAll("SCHEMA", `"${schema}"`), values);
            await q("SELECT SCHEMA.cms_create_session($1, 'm', NULL, NULL, false, NULL, NULL, NULL, NULL, 'private')", ["legacy"]);
            await q("SELECT SCHEMA.cms_set_active_turn_index($1, 6)", ["legacy"]);
            expect((await q("SELECT to_regproc($1) AS f", [`"${schema}".cms_turn_start`])).rows[0].f).toBe(null);

            // The row predates the identity migrations: the one-time upgrade binds it to the default, as the catalog does.
            await runCmsMigrations(pool, schema, { identityUpgrade: { identity: "default" } });
            const upgraded = await PgSessionCatalogProvider.create(env.store, schema);
            await upgraded.initialize();
            try {
                const row = await upgraded.getSession("legacy");
                expect(row).toMatchObject({ activeTurnIndex: 6, turnHigh: -1 });
                expect(await upgraded.turnControlAdd("legacy", "stop", "halt", rid(), null)).toEqual({ refused: "legacy_turn" });
                expect(await upgraded.completeTurnWriteback(writebackInput("legacy", 6))).toBe(false);
                expect((await upgraded.getSession("legacy")).activeTurnIndex).toBe(null);
            } finally {
                await upgraded.close();
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
    }, TIMEOUT);

    it("publishes the sessions.steering flag off, without user override", async () => {
        const { rows } = await pool.query(
            `SELECT default_enabled, default_allow_user_override, required_capability FROM "${env.cmsSchema}".feature_flags WHERE feature_key = 'sessions.steering'`,
        );
        expect(rows).toEqual([{ default_enabled: false, default_allow_user_override: false, required_capability: null }]);
        const settings = await pool.query(
            `SELECT enabled, allow_user_override FROM "${env.cmsSchema}".feature_flag_settings WHERE feature_key = 'sessions.steering' AND scope = 'cluster'`,
        );
        expect(settings.rows).toEqual([{ enabled: false, allow_user_override: false }]);
    }, TIMEOUT);
});

describe("soft delete closes open turn controls (migration 0107)", () => {
    async function sessionDeleteState(sessionId) {
        const { rows } = await pool.query(
            `SELECT active_turn_index, deleted_at FROM "${env.cmsSchema}".sessions WHERE session_id = $1`,
            [sessionId],
        );
        return rows[0];
    }

    it("soft-deleting a live session closes open steer, open stop, and unclosed carried steer once with terminal and clears active_turn_index", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        const late = await steer(s, "late");
        await catalog.completeTurnWriteback(writebackInput(s, 1));
        await catalog.turnEnd(s, 1, 0, "other", []);
        await catalog.turnStart(s, 2);
        const openSteer = await steer(s, "open steer");
        const openStop = await stop(s, "open stop");

        expect((await sessionDeleteState(s)).active_turn_index).toBe(2);

        await catalog.softDeleteSession(s);

        const row = await sessionDeleteState(s);
        expect(row.deleted_at).not.toBe(null);
        expect(row.active_turn_index).toBe(null);
        expect(await outcomes(s)).toMatchObject({
            [late.seq]: "carried",
            [openSteer.seq]: "not_delivered",
            [openStop.seq]: "stopped",
        });
        expect(await closings(s)).toEqual([
            { seqs: [late.seq], turnIndex: expect.any(Number), reason: "terminal" },
        ]);

        // Repeat soft delete is idempotent and writes no duplicate events.
        await catalog.softDeleteSession(s);
        expect((await closings(s)).length).toBe(1);
        expect((await events(s, ["session.control_outcome"])).length).toBe(3);
    }, TIMEOUT);

    it("soft-deleting a session with nothing open writes no control events and clears active_turn_index", async () => {
        const idle = await newSession();
        await catalog.softDeleteSession(idle);
        expect((await sessionDeleteState(idle)).deleted_at).not.toBe(null);
        expect((await sessionDeleteState(idle)).active_turn_index).toBe(null);
        expect(await events(idle, ["session.control_outcome", "session.carried_steers_closed"])).toEqual([]);

        const running = await newSession();
        await catalog.turnStart(running, 1);
        await catalog.softDeleteSession(running);
        const row = await sessionDeleteState(running);
        expect(row.deleted_at).not.toBe(null);
        expect(row.active_turn_index).toBe(null);
        expect(await events(running, ["session.control_outcome", "session.carried_steers_closed"])).toEqual([]);
    }, TIMEOUT);

    it("soft-deleting a system session still raises without closing controls; deleting a missing session writes nothing", async () => {
        const sys = await newSession({ isSystem: true });
        await catalog.turnStart(sys, 1);
        const open = await steer(sys, "stay open");

        await expect(catalog.softDeleteSession(sys)).rejects.toThrow(/Cannot delete system session/);

        const row = await sessionDeleteState(sys);
        expect(row.deleted_at).toBe(null);
        expect(row.active_turn_index).toBe(1);
        expect((await outcomes(sys))[open.seq]).toBeUndefined();
        expect(await events(sys, ["session.control_outcome", "session.carried_steers_closed"])).toEqual([]);

        const missing = sid();
        await catalog.softDeleteSession(missing);
        expect(await events(missing)).toEqual([]);
    }, TIMEOUT);

    it("concurrent turnControlAdd during softDeleteSession serializes on the session row lock and refuses not_found", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        const first = await steer(s, "before delete");

        const deleter = await pool.connect();
        try {
            await deleter.query("BEGIN");
            await deleter.query(`SELECT "${env.cmsSchema}".cms_soft_delete_session($1)`, [s]);
            let settledBeforeCommit = false;
            const racing = steer(s, "during delete").then((res) => {
                settledBeforeCommit = true;
                return res;
            });
            await deleter.query("SELECT pg_sleep(0.25)");
            expect(settledBeforeCommit).toBe(false);
            await deleter.query("COMMIT");
            expect(await racing).toEqual({ refused: "not_found" });
        } finally {
            await deleter.query("ROLLBACK").catch(() => {});
            deleter.release();
        }

        expect((await sessionDeleteState(s)).active_turn_index).toBe(null);
        expect(await outcomes(s)).toEqual({ [first.seq]: "not_delivered" });
        expect((await events(s, ["user.steer"])).map((e) => e.seq)).toEqual([first.seq]);
    }, TIMEOUT);

    it("upgrades a database from 0106 to 0107 idempotently and escapes quote-bearing schema names", async () => {
        const quoted = CMS_MIGRATIONS("pilot\"swarm").find((m) => m.version === "0107");
        expect(quoted).toBeDefined();
        expect(quoted.name).toBe("turn_control_soft_delete");
        expect(quoted.sql).toContain("\"pilot\"\"swarm\".");
        expect(quoted.sql).not.toContain("\"pilot\"swarm\"");

        const schema = `${TEST_SCHEMA_PREFIX}_turn_control_0107_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0106"), 0x63_6D_73);
            await runCmsMigrations(pool, schema);
            await runCmsMigrations(pool, schema);

            const { rows } = await pool.query(
                `SELECT version, name FROM "${schema}".schema_migrations WHERE version = '0107'`,
            );
            expect(rows).toEqual([{ version: "0107", name: "turn_control_soft_delete" }]);

            const upgraded = await PgSessionCatalogProvider.create(env.store, schema);
            await upgraded.initialize();
            try {
                const s = sid();
                await upgraded.createSession(s, { model: "m", ...rootBinding() });
                await upgraded.turnStart(s, 1);
                const open = await upgraded.turnControlAdd(s, "steer", "pending", rid(), null);
                await upgraded.softDeleteSession(s);
                const { rows: sRows } = await pool.query(
                    `SELECT active_turn_index, deleted_at FROM "${schema}".sessions WHERE session_id = $1`,
                    [s],
                );
                expect(sRows[0].deleted_at).not.toBe(null);
                expect(sRows[0].active_turn_index).toBe(null);
                const evs = await upgraded.getSessionEvents(s, 0, 100, ["session.control_outcome"]);
                expect(evs.map((e) => e.data)).toEqual([{ seq: open.seq, turn: 1, outcome: "not_delivered" }]);
            } finally {
                await upgraded.close();
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
    }, TIMEOUT);

    it("reviving a row soft-deleted via direct UPDATE still closes leftover open controls and carried steers once via cms_turn_lifetime_reset", async () => {
        const s = await newSession();
        await catalog.turnStart(s, 1);
        const late = await steer(s, "pre-0107 carried");
        await catalog.completeTurnWriteback(writebackInput(s, 1));
        await catalog.turnEnd(s, 1, 0, "other", []);
        await catalog.turnStart(s, 2);
        const openSteer = await steer(s, "pre-0107 open steer");
        const openStop = await stop(s, "pre-0107 open stop");

        // Simulate a row soft-deleted before migration 0107 or by a direct trigger UPDATE.
        await pool.query(
            `UPDATE "${env.cmsSchema}".sessions SET deleted_at = now(), updated_at = now() WHERE session_id = $1`,
            [s],
        );
        expect((await sessionDeleteState(s)).active_turn_index).toBe(2);
        expect((await outcomes(s))[openSteer.seq]).toBeUndefined();
        expect((await outcomes(s))[openStop.seq]).toBeUndefined();
        expect(await closings(s)).toEqual([]);

        await catalog.createSession(s, { model: "m", ...rootBinding() });

        const row = await sessionRow(s);
        expect(row.turn_high).toBe(-1);
        expect(row.active_turn_index).toBe(null);
        const maxSeq = Math.max(...(await events(s)).map((e) => e.seq));
        expect(Number(row.turn_base_seq)).toBe(maxSeq);
        expect(await outcomes(s)).toMatchObject({
            [late.seq]: "carried",
            [openSteer.seq]: "not_delivered",
            [openStop.seq]: "stopped",
        });
        expect(await closings(s)).toEqual([
            { seqs: [late.seq], turnIndex: expect.any(Number), reason: "terminal" },
        ]);
        expect((await events(s, ["session.control_outcome"])).length).toBe(3);
    }, TIMEOUT);
});


describe("attempt-scoped writeback fence (migration 0109)", () => {
    async function attemptSessionRow(sessionId) {
        const { rows } = await pool.query(
            `SELECT state, current_iteration, last_error, wait_reason, active_turn_index, turn_high, active_turn_attempt
               FROM "${env.cmsSchema}".sessions WHERE session_id = $1`,
            [sessionId],
        );
        return rows[0];
    }

    it("a late writeback from cancelled attempt A at the same turn index leaves retry attempt B active and open to Steer and Stop", async () => {
        const s = await newSession();
        await catalog.updateSession(s, { state: "running" });

        // Attempt A starts turn 5, then loses its lock and Attempt B starts turn 5.
        expect(await catalog.turnStart(s, 5, [], "wA", "attempt-A")).toEqual({ stopped: false, controls: [] });
        expect((await attemptSessionRow(s)).active_turn_attempt).toBe("attempt-A");

        expect(await catalog.turnStart(s, 5, [], "wB", "attempt-B")).toEqual({ stopped: false, controls: [] });
        expect(await attemptSessionRow(s)).toMatchObject({
            active_turn_index: 5,
            turn_high: 5,
            active_turn_attempt: "attempt-B",
        });

        // B already has an open Steer when A's late writeback arrives.
        const steerBefore = await steer(s, "for attempt B before late writeback");
        expect(steerBefore.turn).toBe(5);

        // Attempt A's late writeback must skip the session-state update, return false, and still record its turn metrics.
        const hasControlsA = await catalog.completeTurnWriteback(writebackInput(s, 5, {
            attemptId: "attempt-A",
            state: "idle",
            currentIteration: 99,
            lastError: "stale A error",
            tokensInput: 17,
        }));
        expect(hasControlsA).toBe(false);

        expect(await attemptSessionRow(s)).toMatchObject({
            state: "running",
            active_turn_index: 5,
            turn_high: 5,
            active_turn_attempt: "attempt-B",
            last_error: null,
        });
        expect((await attemptSessionRow(s)).current_iteration).not.toBe(99);

        // Metrics and turn_completed event from attempt A were still recorded.
        const metrics = await catalog.getSessionTurnMetrics(s);
        expect(metrics.some((m) => m.turnIndex === 5 && m.tokensInput === 17)).toBe(true);

        // Steer and Stop still find attempt B's running turn 5 (never no_turn).
        const steerAfter = await steer(s, "for attempt B after late writeback");
        expect(steerAfter).toMatchObject({ seq: expect.any(Number), turn: 5 });
        const stopAfter = await stop(s, "stop attempt B");
        expect(stopAfter).toMatchObject({ seq: expect.any(Number), turn: 5 });

        // Attempt B's own writeback matches attempt-B, reports open controls, and clears active_turn_index.
        const hasControlsB = await catalog.completeTurnWriteback(writebackInput(s, 5, {
            attemptId: "attempt-B",
            state: "waiting",
            waitReason: "timer",
            currentIteration: 5,
        }));
        expect(hasControlsB).toBe(true);
        expect(await attemptSessionRow(s)).toMatchObject({
            state: "waiting",
            wait_reason: "timer",
            active_turn_index: null,
            active_turn_attempt: "attempt-B",
        });

        // A second stale writeback from attempt A arriving AFTER B finished still cannot clobber B's state.
        expect(await catalog.completeTurnWriteback(writebackInput(s, 5, {
            attemptId: "attempt-A",
            state: "error",
            lastError: "late clobber",
            waitReason: null,
        }))).toBe(false);
        expect(await attemptSessionRow(s)).toMatchObject({
            state: "waiting",
            wait_reason: "timer",
            last_error: null,
            active_turn_index: null,
            active_turn_attempt: "attempt-B",
        });
    }, TIMEOUT);

    it("documents latest-cms_turn_start ownership: a late in-flight turnStart from A after B overwrites active_turn_attempt and fences B", async () => {
        const s = await newSession();
        await catalog.updateSession(s, { state: "running" });

        // B starts turn 5 first, then an already-in-flight cms_turn_start from A lands at the same turn index.
        expect(await catalog.turnStart(s, 5, [], "wB", "attempt-B")).toEqual({ stopped: false, controls: [] });
        expect(await catalog.turnStart(s, 5, [], "wA", "attempt-A")).toEqual({ stopped: false, controls: [] });
        expect(await attemptSessionRow(s)).toMatchObject({
            active_turn_index: 5,
            turn_high: 5,
            active_turn_attempt: "attempt-A",
        });

        // Because SQL tracks the latest cms_turn_start at turn_high, B's writeback is fenced out (residual documented limit;
        // invert this assertion if a future orchestration monotonic attempt counter closes the in-flight turnStart race).
        expect(await catalog.completeTurnWriteback(writebackInput(s, 5, {
            attemptId: "attempt-B",
            state: "idle",
        }))).toBe(false);
        expect(await attemptSessionRow(s)).toMatchObject({
            state: "running",
            active_turn_index: 5,
            active_turn_attempt: "attempt-A",
        });
    }, TIMEOUT);

    it("preserves 23-argument writeback compatibility and fences old 23-argument writeback when a newer attempt owns the turn", async () => {
        // 1. Old 23-argument writeback against a turn started with attemptId is fenced out.
        const s = await newSession();
        await catalog.updateSession(s, { state: "running" });
        await catalog.turnStart(s, 3, [], "wB", "attempt-B");
        const w = writebackInput(s, 3, { state: "idle", currentIteration: 42 });
        const fenced = await pool.query(
            `SELECT "${env.cmsSchema}".cms_complete_turn_writeback($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) AS has_controls`,
            [w.sessionId, w.agentId, w.model, w.reasoningEffort, w.turnIndex, w.startedAt, w.endedAt, w.durationMs,
                w.tokensInput, w.tokensOutput, w.tokensCacheRead, w.tokensCacheWrite, w.toolCalls, w.toolErrors, w.toolNames,
                w.resultType, w.errorMessage, w.workerNodeId, w.state, w.lastActiveAt, w.lastError, w.waitReason, w.currentIteration],
        );
        expect(fenced.rows[0].has_controls).toBe(false);
        expect(await attemptSessionRow(s)).toMatchObject({
            state: "running",
            active_turn_index: 3,
            active_turn_attempt: "attempt-B",
        });

        // 2. When turnStart omitted attemptId (active_turn_attempt IS NULL), both 23-arg and 24-arg writebacks update as before.
        const sNull23 = await newSession();
        await catalog.updateSession(sNull23, { state: "running" });
        await catalog.turnStart(sNull23, 3, [], "wOld");
        expect((await attemptSessionRow(sNull23)).active_turn_attempt).toBe(null);
        const wNull23 = writebackInput(sNull23, 3, { state: "idle" });
        const res23 = await pool.query(
            `SELECT "${env.cmsSchema}".cms_complete_turn_writeback($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) AS has_controls`,
            [wNull23.sessionId, wNull23.agentId, wNull23.model, wNull23.reasoningEffort, wNull23.turnIndex, wNull23.startedAt, wNull23.endedAt, wNull23.durationMs,
                wNull23.tokensInput, wNull23.tokensOutput, wNull23.tokensCacheRead, wNull23.tokensCacheWrite, wNull23.toolCalls, wNull23.toolErrors, wNull23.toolNames,
                wNull23.resultType, wNull23.errorMessage, wNull23.workerNodeId, wNull23.state, wNull23.lastActiveAt, wNull23.lastError, wNull23.waitReason, wNull23.currentIteration],
        );
        expect(res23.rows[0].has_controls).toBe(false);
        expect(await attemptSessionRow(sNull23)).toMatchObject({ state: "idle", active_turn_index: null });

        const sNull24 = await newSession();
        await catalog.updateSession(sNull24, { state: "running" });
        await catalog.turnStart(sNull24, 3, [], "wOld");
        expect((await attemptSessionRow(sNull24)).active_turn_attempt).toBe(null);
        expect(await catalog.completeTurnWriteback(writebackInput(sNull24, 3, { attemptId: "attempt-new", state: "idle" }))).toBe(false);
        expect(await attemptSessionRow(sNull24)).toMatchObject({ state: "idle", active_turn_index: null });
    }, TIMEOUT);

    it("upgrades 0108 to 0109 idempotently, escapes quote-bearing schemas, and resets active_turn_attempt on lifetime reset", async () => {
        const quoted = CMS_MIGRATIONS('pilot"swarm').find((m) => m.version === "0109");
        expect(quoted).toBeDefined();
        expect(quoted.sql).toContain('"pilot""swarm".');
        expect(quoted.sql).not.toContain('"pilot"swarm"');

        const schema = `${TEST_SCHEMA_PREFIX}_turn_control_0109_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0108"), 0x63_6D_73);
            await runCmsMigrations(pool, schema);
            // Re-run 0109 SQL directly to verify idempotency.
            await pool.query(CMS_MIGRATIONS(schema).find((m) => m.version === "0109").sql);

            const { rows: migRows } = await pool.query(
                `SELECT version, name FROM "${schema}".schema_migrations WHERE version = '0109'`,
            );
            expect(migRows).toEqual([{ version: "0109", name: "turn_control_attempt_fence" }]);

            const upgraded = await PgSessionCatalogProvider.create(env.store, schema);
            await upgraded.initialize();
            try {
                // Revive after soft delete resets active_turn_attempt to NULL.
                const s = sid();
                await upgraded.createSession(s, { model: "m", ...rootBinding() });
                await upgraded.turnStart(s, 1, [], "w1", "old-lifetime-attempt");
                await upgraded.softDeleteSession(s);
                await upgraded.createSession(s, { model: "m", ...rootBinding() });
                const revived = (await pool.query(
                    `SELECT turn_high, active_turn_index, active_turn_attempt FROM "${schema}".sessions WHERE session_id = $1`,
                    [s],
                )).rows[0];
                expect(revived).toEqual({ turn_high: -1, active_turn_index: null, active_turn_attempt: null });

                // System session restart archive also resets active_turn_attempt to NULL.
                const sys = sid();
                await upgraded.createSession(sys, { model: "m", isSystem: true, ...rootBinding() });
                await upgraded.turnStart(sys, 2, [], "w1", "sys-attempt");
                await upgraded.archiveSystemSessionForRestart(sys, "completed");
                const archived = (await pool.query(
                    `SELECT turn_high, active_turn_index, active_turn_attempt FROM "${schema}".sessions WHERE session_id = $1`,
                    [sys],
                )).rows[0];
                expect(archived).toEqual({ turn_high: -1, active_turn_index: null, active_turn_attempt: null });
            } finally {
                await upgraded.close();
            }
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        }
    }, TIMEOUT);
});
