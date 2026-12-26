/**
 * Issue #386 activity-level regression tests (both unit/mocked and real PG16):
 *
 * 1. Real PG16 lost-lock race through runTurnV4 and PgSessionCatalog:
 *    Attempt A is held before writeback; Attempt B starts turn 2; A's late
 *    writeback arrives; B stays active and accepts Steer and Stop; A does not
 *    trigger turnEnd on B's open controls; B settles them cleanly.
 * 2. runTurnV4 attemptId propagation, distinctness across retries at the same
 *    turn index, stability across in-attempt turnStart retries, and runTurnV3
 *    omission.
 * 3. Cancelled attempt stops its turnStart retry loop via lockCut() before
 *    re-sending turnStart so it cannot overwrite the live retry's attempt id.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { DATABASE_URL, TEST_SCHEMA_PREFIX, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { PgSessionCatalogProvider } from "../../src/index.ts";
import { armFaultHold, resetFaultHolds } from "../../src/fault-injection.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const TIMEOUT = 120_000;

let env;
let catalog;
let pool;
let prevReleaseDir;
const tempDirs = [];

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

async function waitForFile(filePath, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (!fs.existsSync(filePath)) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${filePath}`);
        await new Promise((r) => setTimeout(r, 25));
    }
}

function realCatalogExtras(realCatalog, spy = {}) {
    return {
        getSession: vi.fn((...args) => realCatalog.getSession(...args)),
        recordEvents: vi.fn((...args) => realCatalog.recordEvents(...args)),
        getSessionEventsBefore: vi.fn((...args) => realCatalog.getSessionEventsBefore(...args)),
        upsertSessionMetricSummary: vi.fn((...args) => realCatalog.upsertSessionMetricSummary(...args)),
        updateSession: vi.fn((...args) => realCatalog.updateSession(...args)),
        setActiveTurnIndex: vi.fn((...args) => realCatalog.setActiveTurnIndex(...args)),
        turnStart: vi.fn((...args) => {
            spy.turnStarts?.push(args);
            return realCatalog.turnStart(...args);
        }),
        completeTurnWriteback: vi.fn(async (input) => {
            const hasControls = await realCatalog.completeTurnWriteback(input);
            spy.writebacks?.push({ input, hasControls });
            return hasControls;
        }),
        turnEnd: vi.fn((...args) => {
            spy.turnEnds?.push(args);
            return realCatalog.turnEnd(...args);
        }),
    };
}

beforeAll(async () => {
    env = {
        store: DATABASE_URL,
        cmsSchema: `${TEST_SCHEMA_PREFIX}_tc_attempt_fence_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    };
    await ensureTestCatalogSchema(env.cmsSchema, { store: env.store });
    catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
    await catalog.initialize();
    pool = new pg.Pool({ connectionString: env.store, max: 6 });
}, TIMEOUT);

afterEach(() => {
    resetFaultHolds();
    if (prevReleaseDir === undefined) delete process.env.PILOTSWARM_FAULT_RELEASE_DIR;
    else process.env.PILOTSWARM_FAULT_RELEASE_DIR = prevReleaseDir;
    prevReleaseDir = undefined;
    for (const dir of tempDirs.splice(0)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
});

afterAll(async () => {
    await catalog?.close();
    await pool?.query(`DROP SCHEMA IF EXISTS "${env.cmsSchema}" CASCADE`).catch(() => {});
    await pool?.end();
}, TIMEOUT);

describe("issue #386: runTurnV4 attempt-scoped CMS writeback fence on PG16", () => {
    it("late writeback from cancelled attempt A leaves retry attempt B active and open to Steer and Stop", { timeout: TIMEOUT }, async () => {
        const sessionId = `tc-386-${randomUUID()}`;
        await catalog.createSession(sessionId, { model: "m", ...rootBinding() });
        await catalog.updateSession(sessionId, { state: "running" });

        const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tc-386-"));
        tempDirs.push(releaseDir);
        prevReleaseDir = process.env.PILOTSWARM_FAULT_RELEASE_DIR;
        process.env.PILOTSWARM_FAULT_RELEASE_DIR = releaseDir;
        armFaultHold("turn.control.before-writeback", sessionId, 1);

        const spyA = { turnStarts: [], writebacks: [], turnEnds: [] };
        const spyB = { turnStarts: [], writebacks: [], turnEnds: [] };
        const bEnteredModel = deferred();
        const bReleaseModel = deferred();

        const managerExtras = {
            refreshModelProviders: vi.fn(async () => {}),
            normalizeModelRef: vi.fn((m) => m),
        };
        const hA = makeRunTurnHarness({
            catalogExtras: realCatalogExtras(catalog, spyA),
            managerExtras,
            turn: async () => ({ type: "completed", content: "attempt A reply" }),
        });
        const hB = makeRunTurnHarness({
            catalogExtras: realCatalogExtras(catalog, spyB),
            managerExtras,
            turn: async () => {
                bEnteredModel.resolve();
                await bReleaseModel.promise;
                return { type: "completed", content: "attempt B reply" };
            },
        });

        try {
            // 1. Attempt A starts turn 2, runs its model, and pauses right before CMS writeback.
            const aRun = hA.runTurn(sessionId, { turnIndex: 2 }, "runTurnV4");
            const releaseFile = path.join(releaseDir, `turn.control.before-writeback.${sessionId}`);
            await waitForFile(`${releaseFile}.held`);

            // 2. Duroxide cancels A and delivers turn 2 to retry Attempt B.
            const bRun = hB.runTurn(sessionId, { turnIndex: 2 }, "runTurnV4");
            await bEnteredModel.promise;

            // Ensure B already has an open Steer when A's late writeback runs.
            const steerBefore = await catalog.turnControlAdd(sessionId, "steer", "steer before A writeback", randomUUID(), null);
            expect(steerBefore).toMatchObject({ seq: expect.any(Number), turn: 2 });

            // 3. Release Attempt A's delayed writeback while Attempt B is still running turn 2.
            fs.writeFileSync(releaseFile, "");
            await aRun;

            // 4. Attempt A's writeback was fenced: returned false, triggered no turnEnd, and left B active.
            expect(spyA.writebacks).toHaveLength(1);
            expect(spyA.writebacks[0].hasControls).toBe(false);
            expect(spyA.turnEnds).toHaveLength(0);

            const midRow = (await pool.query(
                `SELECT state, active_turn_index, turn_high, active_turn_attempt FROM "${env.cmsSchema}".sessions WHERE session_id = $1`,
                [sessionId],
            )).rows[0];
            expect(midRow.active_turn_index).toBe(2);
            expect(midRow.turn_high).toBe(2);
            expect(midRow.state).toBe("running");
            expect(midRow.active_turn_attempt).toBe(spyB.turnStarts[0][4]);
            expect(spyA.turnStarts[0][4]).not.toBe(spyB.turnStarts[0][4]);

            // 5. Steer and Stop still find B's running turn 2 (never no_turn).
            const steerAfter = await catalog.turnControlAdd(sessionId, "steer", "steer after A writeback", randomUUID(), null);
            expect(steerAfter).toMatchObject({ seq: expect.any(Number), turn: 2 });
            const stopAfter = await catalog.turnControlAdd(sessionId, "stop", "stop after A writeback", randomUUID(), null);
            expect(stopAfter).toMatchObject({ seq: expect.any(Number), turn: 2 });

            // B's open steer from before A's writeback was not closed by A.
            const midOutcomes = await catalog.getSessionEvents(sessionId, 0, 100, ["session.control_outcome"]);
            expect(midOutcomes).toHaveLength(0);

            // 6. Release Attempt B: B's own writeback sees the open controls, clears active_turn_index,
            // and turnEnd settles the Stop (too_late for a completed model run) and both Steers (not_delivered).
            bReleaseModel.resolve();
            const bResult = await bRun;
            expect(bResult.type).toBe("completed");
            expect(spyB.writebacks).toHaveLength(1);
            expect(spyB.writebacks[0].hasControls).toBe(true);
            expect(spyB.turnEnds).toHaveLength(1);

            const finalOutcomes = Object.fromEntries(
                (await catalog.getSessionEvents(sessionId, 0, 100, ["session.control_outcome"]))
                    .map((e) => [e.data.seq, e.data.outcome]),
            );
            expect(finalOutcomes).toEqual({
                [steerBefore.seq]: "not_delivered",
                [steerAfter.seq]: "not_delivered",
                [stopAfter.seq]: "too_late",
            });

            const endRow = (await pool.query(
                `SELECT active_turn_index, active_turn_attempt FROM "${env.cmsSchema}".sessions WHERE session_id = $1`,
                [sessionId],
            )).rows[0];
            expect(endRow.active_turn_index).toBe(null);
            expect(endRow.active_turn_attempt).toBe(spyB.turnStarts[0][4]);
        } finally {
            bReleaseModel.resolve();
        }
    });
});

describe("runTurnV4: attempt-scoped writeback fence (issue #386)", () => {
    it("passes the same non-empty attemptId to turnStart and completeTurnWriteback, and a distinct attemptId on retry at the same turn index", async () => {
        const seenStarts = [];
        const seenWritebacks = [];
        const mkExtras = () => ({
            turnStart: vi.fn(async (...args) => { seenStarts.push(args); return { stopped: false, controls: [] }; }),
            completeTurnWriteback: vi.fn(async (input) => { seenWritebacks.push(input); return false; }),
            turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        });

        await makeRunTurnHarness({ catalogExtras: mkExtras() }).runTurn("s", { turnIndex: 5 }, "runTurnV4");
        await makeRunTurnHarness({ catalogExtras: mkExtras() }).runTurn("s", { turnIndex: 5 }, "runTurnV4");

        expect(seenStarts).toHaveLength(2);
        expect(seenWritebacks).toHaveLength(2);
        const attemptA = seenStarts[0][4];
        const attemptB = seenStarts[1][4];
        expect(typeof attemptA).toBe("string");
        expect(attemptA.length).toBeGreaterThan(0);
        expect(typeof attemptB).toBe("string");
        expect(attemptB.length).toBeGreaterThan(0);
        expect(attemptA).not.toBe(attemptB);
        expect(seenWritebacks[0].attemptId).toBe(attemptA);
        expect(seenWritebacks[1].attemptId).toBe(attemptB);
    });

    it("keeps the same attemptId across in-attempt turnStart retries and omits attemptId on runTurnV3", async () => {
        const startAttempts = [];
        let failOnce = true;
        const v4Extras = {
            turnStart: vi.fn(async (...args) => {
                startAttempts.push(args[4]);
                if (failOnce) {
                    failOnce = false;
                    throw Object.assign(new Error("transient db error"), { code: "08006" });
                }
                return { stopped: false, controls: [] };
            }),
            completeTurnWriteback: vi.fn(async () => false),
            turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        };
        await makeRunTurnHarness({ catalogExtras: v4Extras }).runTurn("s", { turnIndex: 3 }, "runTurnV4");
        expect(startAttempts).toHaveLength(2);
        expect(typeof startAttempts[0]).toBe("string");
        expect(startAttempts[0]).toBe(startAttempts[1]);
        expect(v4Extras.completeTurnWriteback.mock.calls[0][0].attemptId).toBe(startAttempts[0]);

        const v3Writebacks = [];
        const v3Extras = {
            setActiveTurnIndex: vi.fn(async () => {}),
            completeTurnWriteback: vi.fn(async (input) => { v3Writebacks.push(input); return false; }),
        };
        await makeRunTurnHarness({ catalogExtras: v3Extras }).runTurn("legacy", { turnIndex: 3 }, "runTurnV3");
        expect(v3Writebacks).toHaveLength(1);
        expect(v3Writebacks[0].attemptId).toBeUndefined();
    });

    it("stops the turnStart retry loop immediately when the attempt is cancelled so a stale retry cannot overwrite B's attemptId", async () => {
        let lockLost = false;
        const markTurnCut = vi.fn();
        const turnStartCalls = [];
        const extras = {
            turnStart: vi.fn(async (...args) => {
                turnStartCalls.push(args);
                // First attempt hits a transient DB error, then the activity loses its lock before the retry fires.
                lockLost = true;
                throw Object.assign(new Error("transient db failover"), { code: "08006" });
            }),
            completeTurnWriteback: vi.fn(async () => false),
            turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        };
        const h = makeRunTurnHarness({
            catalogExtras: extras,
            cancelled: () => lockLost,
            managerExtras: { currentGeneration: () => 9, markTurnCut, clearTurnCut: vi.fn() },
        });
        const result = await h.runTurn("s", { turnIndex: 5 }, "runTurnV4");
        expect(result.type).toBe("cancelled");
        expect(turnStartCalls).toHaveLength(1);
        expect(markTurnCut).toHaveBeenCalledWith("s", 9);
        expect(h.session.runTurn).not.toHaveBeenCalled();
        expect(extras.completeTurnWriteback).not.toHaveBeenCalled();
        expect(extras.turnEnd).not.toHaveBeenCalled();
    });
});
