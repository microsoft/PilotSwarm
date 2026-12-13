/**
 * Regression tests for the findings of the turn consistency model
 * (docs/formal/session-consistency/README.md, section 5; issue 507).
 *
 * Each finding has two tests:
 *   - "reaches the scenario": the steps of the model's trace run at the layer that the test names, and the checks
 *     before the promise hold. It passes, and it must still pass after a fix: it asserts nothing that a fix removes.
 *     The layers: F1 the lifecycle preamble and commit on the real filesystem store, with the race injected;
 *     F2 the real session manager and store with a fake Copilot SDK; F3 the real runTurn activity on a fake row (an
 *     activity fixture: no SQL runs); F11 the real runTurn activity, the real reset and the real store, with a
 *     session manager that refuses the resumes. None is an end-to-end run of two workers.
 *   - the promise itself, written with `it.fails`, with ONE assertion on a value that was read before the test:
 *     the code does not keep the promise yet, so the expectation fails and the test is reported as passing. When a
 *     fix lands the expectation holds, vitest reports the test as failed, and the fix changes `it.fails` to `it`.
 * Each finding runs its scenario and reads the store or the row back ONCE, in `beforeAll`, with the scenario's
 * preconditions checked there. An exception or a missed precondition there fails the suite: it can never make an
 * `it.fails` test pass. The body of an `it.fails` test holds nothing but its one assertion.
 * No product code is changed by issue 507. Nothing here needs a database or a Copilot runtime.
 * Issue 520 fixed findings F2 and F11 (a first-turn open keeps the stored snapshot; no lossy replay over a stored
 * snapshot). Their promise tests are ordinary `it` tests now; F1 and F3 are still written with `it.fails`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { runTurnCommit, runTurnPreamble } from "../../src/session-lifecycle.ts";
import { writeTurnSentinel } from "../../src/snapshot-protocol.ts";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

const roots = [];
afterAll(() => {
    for (const root of roots.splice(0)) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

/** Two workers: each has its own session folder root; both use one snapshot store. */
function twoWorkers() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-turn-consistency-"));
    roots.push(root);
    const sessionId = `tc-${randomUUID()}`;
    const worker = (name) => {
        const sessionStateDir = path.join(root, name);
        fs.mkdirSync(sessionStateDir, { recursive: true });
        const store = new FilesystemSessionStore(path.join(root, "session-store"), sessionStateDir);
        const sessionDir = path.join(sessionStateDir, sessionId);
        const ctx = (turnKey, overrides = {}) => ({
            store, sessionStateDir, sessionId, expectedVersion: 0, turnKey,
            dropWarmSession: async () => {}, trace: () => {}, ...overrides,
        });
        return { sessionStateDir, store, sessionDir, ctx };
    };
    return { root, sessionId, a: worker("worker-a"), b: worker("worker-b") };
}

const eventsOf = (worker) => fs.readFileSync(path.join(worker.sessionDir, "events.jsonl"), "utf8");
const runsOf = (text, mutation) => text.split("\n").filter((line) => line.includes(`"${mutation}"`)).length;

/** The turn body: the sentinel, then the runtime appends the turn to the session's events. */
function runBody(worker, turnKey, mutation) {
    writeTurnSentinel(worker.sessionDir, turnKey);
    fs.appendFileSync(path.join(worker.sessionDir, "events.jsonl"), `{"m":"${mutation}"}\n`);
    return { type: "completed", content: `did ${mutation}` };
}

describe("finding F1: a retry that restores its own turn's commit runs the turn again", () => {
    /**
     * Model trace find.f1-turn-twice. Worker a runs turn 2 and loses its activity lock. The turn is delivered again
     * to worker b under the same turn key. Worker a's commit lands between b's probe and b's download.
     */
    async function scenario() {
        const w = twoWorkers();
        makeSessionLayout(w.a.sessionStateDir, w.sessionId);
        const first = await runTurnPreamble(w.a.ctx("t1"));
        await runTurnCommit(w.a.ctx("t1"), first.baseVersion, runBody(w.a, "t1", "turn-1"));

        // Worker a: the first attempt of turn 2. It runs the model; its lock is lost; it does not know.
        const preA = await runTurnPreamble(w.a.ctx("t2"));
        const resultA = runBody(w.a, "t2", "turn-2");

        // Worker b: the same turn again, same key. Its probe answers version 1; then worker a's commit lands.
        const racingStore = {
            probeSnapshot: async (...args) => {
                const probe = await w.b.store.probeSnapshot(...args);
                await runTurnCommit(w.a.ctx("t2"), preA.baseVersion, resultA);
                return probe;
            },
            commitSnapshot: (...args) => w.b.store.commitSnapshot(...args),
            hydrateSnapshot: (...args) => w.b.store.hydrateSnapshot(...args),
        };
        const preB = await runTurnPreamble(w.b.ctx("t2", { store: racingStore }));
        // What the activity does next: an already-committed turn returns the saved result; any other outcome runs
        // the model and commits.
        let commitB = null;
        if (preB.kind !== "already-committed") {
            commitB = await runTurnCommit(w.b.ctx("t2"), preB.baseVersion, runBody(w.b, "t2", "turn-2"));
        }
        return { w, preA, preB, resultA, commitB };
    }

    /** What the store holds: its head, restored into a third, empty folder. */
    async function storedEvents(w) {
        const restoreRoot = path.join(w.root, "restore-check");
        fs.mkdirSync(restoreRoot, { recursive: true });
        const reader = new FilesystemSessionStore(path.join(w.root, "session-store"), restoreRoot);
        await reader.hydrateSnapshot(w.sessionId);
        return fs.readFileSync(path.join(restoreRoot, w.sessionId, "events.jsonl"), "utf8");
    }

    let seen;
    beforeAll(async () => {
        const { w, preA, preB } = await scenario();
        const stored = await storedEvents(w);
        seen = { preA, preB, turn1Runs: runsOf(stored, "turn-1"), turn2Runs: runsOf(stored, "turn-2") };
    }, 20_000);

    it("reaches the scenario: worker a's commit is in the store when worker b restores", () => {
        expect(seen.preA.kind).toBe("warm");
        expect(seen.preB.kind).not.toBe("warm");
        expect(seen.preB.kind).not.toBe("fresh");
        expect(seen.turn1Runs).toBe(1);
        expect(seen.turn2Runs).toBeGreaterThanOrEqual(1);
    });

    it.fails("promise P1: the stored conversation holds turn 2 once", () => {
        // Today worker b ran the turn again and published it on top of worker a's commit: turn 2 is stored twice.
        expect(seen.turn2Runs).toBe(1);
    });
});

describe("finding F2: the first turn's reset deletes a snapshot that the same turn already saved", () => {
    /**
     * Model trace find.f2-first-turn-reset. A new session. Worker a takes the first turn and loses its lock before
     * it opens the session. Worker b runs the turn, commits version 1 and the user gets the reply. Worker a goes on:
     * its getOrCreate for turn index 0 finds a stored snapshot and resets it.
     */
    async function scenario() {
        const w = twoWorkers();
        // Worker a: the preamble of the first attempt finds nothing stored.
        const preA = await runTurnPreamble(w.a.ctx("t1"));

        // Worker b: the same turn, delivered again. It runs and commits.
        const preB = await runTurnPreamble(w.b.ctx("t1"));
        makeSessionLayout(w.b.sessionStateDir, w.sessionId);
        const committed = await runTurnCommit(w.b.ctx("t1"), preB.baseVersion, runBody(w.b, "t1", "turn-1"));

        // Worker a goes on: it opens the session for turn index 0.
        const manager = new SessionManager(undefined, w.a.store, {
            nativeSubagents: "off",
            modelProviders: new ModelProviderRegistry({ providers: [{
                id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic",
                models: [{ name: "gpt-5.6-terra" }],
            }] }),
        }, w.a.sessionStateDir);
        manager.setToolRegistry(new Map(), { staticNames: new Set() });
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
        const session = () => ({ disconnect: async () => {}, on() {}, rpc: { tools: { initializeAndValidate: async () => {} } } });
        const client = { createSession: vi.fn(async () => session()), resumeSession: vi.fn(async () => session()) };
        manager.ensureClient = async () => client;
        const deleting = vi.spyOn(w.a.store, "delete");
        let openError = null;
        try {
            await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { turnIndex: 0 });
        } catch (error) { openError = error; }
        return { w, preA, preB, committed, deleting, client, openError };
    }

    let seen;
    beforeAll(async () => {
        const { w, preA, preB, committed, deleting, client, openError } = await scenario();
        // The scenario's preconditions: a miss here fails the suite, and never passes the promise test.
        expect(openError).toBeNull();
        expect(committed.published).toBe(true);
        expect(committed.version).toBe(1);
        const probe = await w.b.store.probeSnapshot(w.sessionId);
        seen = {
            preA, preB, creates: client.createSession.mock.calls.length, deletes: deleting.mock.calls.length,
            storedVersion: probe.exists ? probe.version : 0,
        };
    }, 20_000);

    it("reaches the scenario: worker b saved the turn before worker a opens the session", () => {
        expect(seen.creates).toBe(1);
        expect(seen.preA.kind).toBe("fresh");
        expect(seen.preB.kind).toBe("fresh");
        // Whether that open deletes the stored snapshot is the finding: the promise test below reads the store.
        expect(seen.deletes).toBeLessThanOrEqual(1);
    });

    it("promise P1: the turn that was reported as saved is still in the store", () => {
        expect(seen.storedVersion).toBe(1);
    });
});

describe("finding F3: a failed end-of-turn write leaves the session row in state running", () => {
    /**
     * Model trace find.f3-state-stuck-running. No stale attempt. The pre-turn update writes state = running; the
     * best-effort writeback fails; the turn end clears the active turn and nothing writes the state again.
     * This is an activity fixture: the real runTurn activity drives a fake row that follows cms_update_session,
     * cms_turn_start and cms_turn_end. No SQL runs and no snapshot is committed. The injected error is not a
     * retryable CMS error, so the writeback fails on its first try and is never applied.
     */
    async function scenario() {
        const row = { state: "idle", activeTurn: null };
        const catalogExtras = {
            updateSession: vi.fn(async (_sessionId, updates) => {
                if (updates?.state) {
                    row.state = updates.state;
                    if (updates.state !== "running") row.activeTurn = null;
                }
            }),
            turnStart: vi.fn(async (_sessionId, turn) => { row.activeTurn = turn; return { stopped: false, controls: [] }; }),
            completeTurnWriteback: vi.fn(async () => { throw new Error("write lost"); }),
            turnEnd: vi.fn(async (_sessionId, turn) => {
                if (row.activeTurn === turn) row.activeTurn = null;
                return { stopped: false, late: [] };
            }),
        };
        const h = makeRunTurnHarness({ catalogExtras });
        const result = await h.runTurn("s", { turnIndex: 1 }, "runTurnV4");
        return { row, result, h };
    }

    let seen;
    beforeAll(async () => {
        const { row, result, h } = await scenario();
        // The scenario's preconditions: a miss here fails the suite, and never passes the promise test.
        expect(result.type).toBe("completed");
        expect(h.catalog.completeTurnWriteback).toHaveBeenCalled();
        expect(h.catalog.turnEnd).toHaveBeenCalledTimes(1);
        seen = { state: row.state, activeTurn: row.activeTurn };
    }, 20_000);

    it("reaches the scenario: the turn completes, the writeback failed and the turn end ran", () => {
        expect(seen.activeTurn).toBeNull();
    });

    it.fails("promise P4: after the turn ended the row does not say running", () => {
        expect(seen.state).not.toBe("running");
    });
});

describe("finding F11: a resume that fails twice deletes the intact stored snapshot (lossy replay)", () => {
    /**
     * Model trace find.f11-lossy-replay-delete. No lost lock and no store failure. Turn 1 is saved as version 1.
     * On turn 2 the SDK refuses to resume the session ("Session not found"). The activity restores version 1 from the
     * store and resumes again; the SDK refuses again. The activity then starts the lossy replay: it opens the session
     * as a first turn (turn index 0), and that reset deletes the stored snapshot.
     * The activity is real; the session manager is a fake that refuses the resumes, and its turn-index-0 open runs the
     * real SessionManager reset on the real filesystem store.
     */
    async function scenario() {
        const w = twoWorkers();
        makeSessionLayout(w.a.sessionStateDir, w.sessionId);
        const first = await runTurnPreamble(w.a.ctx("t1"));
        const saved = await runTurnCommit(w.a.ctx("t1"), first.baseVersion, runBody(w.a, "t1", "turn-1"));

        const manager = new SessionManager(undefined, w.a.store, {
            nativeSubagents: "off",
            modelProviders: new ModelProviderRegistry({ providers: [{
                id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic",
                models: [{ name: "gpt-5.6-terra" }],
            }] }),
        }, w.a.sessionStateDir);
        manager.setToolRegistry(new Map(), { staticNames: new Set() });
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
        const sdkSession = () => ({ disconnect: async () => {}, on() {}, rpc: { tools: { initializeAndValidate: async () => {} } } });
        manager.ensureClient = async () => ({ createSession: async () => sdkSession(), resumeSession: async () => sdkSession() });

        const opens = [];
        const storedAtReplay = [];
        const h = makeRunTurnHarness({
            sessionStore: w.a.store,
            sessionStateDir: w.a.sessionStateDir,
            catalogExtras: {
                turnStart: vi.fn(async () => ({ stopped: false, controls: [] })),
                completeTurnWriteback: vi.fn(async () => false),
                turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
            },
            managerExtras: {
                getOrCreate: vi.fn(async (sessionId, _config, options) => {
                    opens.push(options?.turnIndex);
                    if (options?.turnIndex !== 0) throw new Error(`Session not found: ${sessionId}`);
                    storedAtReplay.push((await w.a.store.probeSnapshot(sessionId)).version);
                    await manager.getOrCreate(sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { turnIndex: 0 });
                    return h.session;
                }),
            },
        });
        // A fix may make the activity fail instead of replaying: both outcomes are allowed here.
        let result = null;
        let failure = null;
        try {
            result = await h.runTurn(w.sessionId, { turnIndex: 1, snapshot: { turnKey: "t2" } }, "runTurnV4");
        } catch (error) { failure = error; }
        return { w, saved, opens, storedAtReplay, result, failure };
    }

    /** What the store holds: its head, restored into a third, empty folder; null when nothing is stored. */
    async function storedEvents(w) {
        if (!(await w.a.store.probeSnapshot(w.sessionId)).exists) return null;
        const restoreRoot = path.join(w.root, "restore-check");
        fs.mkdirSync(restoreRoot, { recursive: true });
        const reader = new FilesystemSessionStore(path.join(w.root, "session-store"), restoreRoot);
        await reader.hydrateSnapshot(w.sessionId);
        return fs.readFileSync(path.join(restoreRoot, w.sessionId, "events.jsonl"), "utf8");
    }

    let seen;
    beforeAll(async () => {
        const { w, saved, opens } = await scenario();
        // The scenario's preconditions: a miss here fails the suite, and never passes the promise test.
        expect(saved.published).toBe(true);
        expect(saved.version).toBe(1);
        // What the store holds, whatever the activity returned or threw. (The fake SDK session writes no session
        // files on the replay, so the activity's result says nothing about a production commit.) A failed read of
        // the store throws here and fails the suite.
        const events = await storedEvents(w);
        seen = { opens, turn1RunsInStore: events === null ? 0 : runsOf(events, "turn-1") };
    }, 30_000);

    it("reaches the scenario: turn 1 is saved as version 1 and the SDK refuses two resumes of turn 2", () => {
        expect(seen.opens.slice(0, 2)).toEqual([1, 1]);
    });

    it("promise P1: the saved turn 1 is still in the store after turn 2", () => {
        expect(seen.turn1RunsInStore).toBe(1);
    });
});
