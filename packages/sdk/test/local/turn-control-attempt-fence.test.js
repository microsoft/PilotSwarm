/**
 * Issue #386 end-to-end activity-level regression test against real PostgreSQL 16:
 *
 * Replays the exact lost-lock race through runTurnV4 and PgSessionCatalog:
 * 1. Attempt A starts turn 2, runs its model call, passes lockCut(), and is held
 *    at faultPointAsync("turn.control.before-writeback").
 * 2. Attempt A loses its activity lock; Attempt B starts turn 2 on the same session
 *    and enters its model call (updating sessions.active_turn_attempt to B's UUID).
 * 3. A user Steer arrives on B's running turn 2 while A's writeback is still queued.
 * 4. Attempt A's queued completeTurnWriteback executes against PG16.
 * 5. Assert B stays active (active_turn_index = 2, state = 'running'), Steer and Stop
 *    still find turn 2 (never no_turn), A does not trigger turnEnd on B's open controls,
 *    and B finishes cleanly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { DATABASE_URL, TEST_SCHEMA_PREFIX } from "../helpers/local-env.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { PgSessionCatalogProvider } from "../../src/index.ts";
import { armFaultHold, resetFaultHolds } from "../../src/fault-injection.ts";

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
        await catalog.createSession(sessionId, { model: "m" });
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

            // 3. Release Attempt A's queued writeback while Attempt B is still running turn 2.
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
