/**
 * Issue #431: a lost-lock or terminal-cancel cut cancels the session's
 * background shells and kills their process groups at once, before runTurn
 * returns and before the session lock releases. Drain cuts keep today's
 * behaviour (shutdown lists and kills shells after CopilotClient.stop()).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";
import { fakeProcessHost, fakeTaskSession } from "../helpers/fake-process-host.mjs";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { readTurnSentinel } from "../../src/snapshot-protocol.ts";

const CUT_CANCEL_BOUND_MS = 20_000;

const roots = [];
afterEach(() => {
    vi.useRealTimers();
    for (const root of roots.splice(0)) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

function appendEvent(sessionStateDir, sessionId, line) {
    const dir = path.join(sessionStateDir, sessionId);
    if (!fs.existsSync(path.join(dir, "workspace.yaml"))) makeSessionLayout(sessionStateDir, sessionId);
    fs.appendFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify({ line })}\n`);
}

function lifecycleDirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lost-lock-shells-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    return { sessionStateDir, store: new FilesystemSessionStore(path.join(root, "session-store"), sessionStateDir) };
}

function turnControlCatalog({ writeback = false, end = { stopped: false, late: [] } } = {}) {
    return {
        setActiveTurnIndex: vi.fn(async () => {}),
        turnStart: vi.fn(async () => ({ stopped: false, controls: [] })),
        completeTurnWriteback: vi.fn(async () => writeback),
        turnEnd: vi.fn(async (...args) => (typeof end === "function" ? end(...args) : end)),
    };
}

/**
 * Fake process tree: worker (1000) -> CLI (2000) -> background shell (7431,
 * own session/pgid 7431), plus a daemon child (7432) reparented to init in the
 * shell's process group/session 7431.
 */
function makeShellHost(startedAt) {
    return fakeProcessHost({
        platform: "linux",
        selfPid: 1000,
        now: () => Date.now(),
        processes: [
            { pid: 1000, ppid: 1, pgid: 1000, sid: 1000, start: startedAt - 5_000 },
            { pid: 2000, ppid: 1000, pgid: 2000, sid: 2000, start: startedAt - 2_000 },
            { pid: 7431, ppid: 2000, pgid: 7431, sid: 7431, start: startedAt },
            { pid: 7432, ppid: 1, pgid: 7431, sid: 7431, start: startedAt + 5 },
        ],
    });
}

/**
 * Build a real ManagedSession backed by a minimal CopilotSession fake whose
 * `rpc.tasks` is driven by `fakeTaskSession` and whose `runTurn` is controlled
 * by the test.
 */
function makeManagedWithShell({ sessionId, startedAt, cancelTask, turn, onAbort }) {
    const host = makeShellHost(startedAt);
    const tasks = [{ id: "shell-1", type: "shell", status: "running", pid: 7431, startedAt }];
    const taskFake = fakeTaskSession(host, tasks, cancelTask);
    const listeners = new Map();
    const copilotSession = {
        rpc: taskFake.copilotSession.rpc,
        on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
            return () => listeners.get(event)?.delete(fn);
        },
        emit(event, payload) {
            for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
        },
        abort: vi.fn(async () => { onAbort?.(); }),
        destroy: vi.fn(async () => {}),
    };
    const managed = new ManagedSession(sessionId, copilotSession, {});
    managed.processHost = host;
    managed.runTurn = vi.fn(async (_prompt, opts) => await turn(opts));
    return { managed, host, tasks, taskFake, copilotSession };
}

describe("issue 431: lost-lock and terminal-cancel cuts end background shells at once", () => {
    it("T1: lock lost mid-turn with a session store cancels the shell and kills its process group before returning (including CLI cancelled:false after abort)", async () => {
        for (const cancelAnswersFalse of [false, true]) {
            const { sessionStateDir, store } = lifecycleDirs();
            const sessionId = `ll-store-${randomUUID()}`;
            const startedAt = Date.now();
            let lockLost = false;
            let releaseAbort;
            const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
            const markTurnCut = vi.fn();
            let runs = 0;

            const { managed, host, taskFake } = makeManagedWithShell({
                sessionId,
                startedAt,
                cancelTask: cancelAnswersFalse ? async () => ({ cancelled: false }) : undefined,
                onAbort: () => releaseAbort(),
                turn: async () => {
                    runs += 1;
                    if (runs === 1) {
                        appendEvent(sessionStateDir, sessionId, "turn-1");
                        return { type: "completed", content: "turn 1" };
                    }
                    appendEvent(sessionStateDir, sessionId, "turn-2-partial");
                    lockLost = true;
                    await abortedOnce;
                    return { type: "completed", content: "aborted run" };
                },
            });

            const h = makeRunTurnHarness({
                catalogExtras: turnControlCatalog(),
                sessionStore: store,
                sessionStateDir,
                cancelled: () => lockLost,
                managerExtras: {
                    getOrCreate: vi.fn(async () => managed),
                    get: vi.fn(() => managed),
                    currentGeneration: () => 7,
                    isDraining: () => false,
                    shutdownCount: () => 0,
                    markTurnCut,
                    clearTurnCut: vi.fn(),
                },
            });

            // Turn 1 commits v1.
            const t1 = await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");
            expect(t1.type).toBe("completed");
            expect((await store.probeSnapshot(sessionId)).version).toBe(1);

            // Turn 2 loses its lock mid-turn while shell 7431 + daemon 7432 run.
            const t2 = await h.runTurn(sessionId, { turnIndex: 2, snapshot: { turnKey: "k2" } }, "runTurnV4");

            expect(t2.type).toBe("cancelled");
            expect(taskFake.calls).toContain("cancel:shell-1");
            // Both the shell and its reparented daemon in process group 7431 are dead before runTurn returns.
            expect(host.table.has(7431)).toBe(false);
            expect(host.table.has(7432)).toBe(false);
            expect(host.kills).toContain(-7431);
            // Cut session is not published; store stays at v1.
            expect((await store.probeSnapshot(sessionId)).version).toBe(1);
            expect(readTurnSentinel(path.join(sessionStateDir, sessionId))).not.toBeNull();
            expect(markTurnCut).toHaveBeenCalledWith(sessionId, 7);
            expect(h.recordedEvents).toContainEqual(expect.objectContaining({
                eventType: "session.snapshot_unpublished",
                data: expect.objectContaining({ reason: "cancelled", modelMemoryCommitted: false }),
            }));
        }
    });

    it("T2: lock lost mid-turn without a session store cancels the shell and kills its process group before returning", async () => {
        vi.useFakeTimers();
        const sessionId = `ll-nostore-${randomUUID()}`;
        const startedAt = Date.now();
        let lockLost = false;
        let releaseAbort;
        const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
        const markTurnCut = vi.fn();

        const { managed, host, taskFake } = makeManagedWithShell({
            sessionId,
            startedAt,
            onAbort: () => releaseAbort(),
            turn: async () => {
                lockLost = true;
                await abortedOnce;
                return { type: "completed", content: "aborted run" };
            },
        });

        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog(),
            sessionStore: null,
            sessionStateDir: null,
            cancelled: () => lockLost,
            managerExtras: {
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 3,
                isDraining: () => false,
                shutdownCount: () => 0,
                markTurnCut,
                clearTurnCut: vi.fn(),
            },
        });

        const turnPromise = h.runTurn(sessionId, { turnIndex: 1 }, "runTurnV4");
        await vi.advanceTimersByTimeAsync(2_500);
        const result = await turnPromise;

        expect(result.type).toBe("cancelled");
        expect(taskFake.calls).toContain("cancel:shell-1");
        expect(host.table.has(7431)).toBe(false);
        expect(host.table.has(7432)).toBe(false);
        expect(host.kills).toContain(-7431);
        expect(markTurnCut).toHaveBeenCalledWith(sessionId, 3);
    });

    it("T3: a drain cut does not cancel background shells early", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const sessionId = `ll-drain-${randomUUID()}`;
        const startedAt = Date.now();
        let lockLost = false;
        let draining = false;
        let releaseAbort;
        const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
        const markTurnCut = vi.fn();

        const { managed, host, taskFake } = makeManagedWithShell({
            sessionId,
            startedAt,
            onAbort: () => releaseAbort(),
            turn: async () => {
                appendEvent(sessionStateDir, sessionId, "drain-partial");
                draining = true;
                lockLost = true;
                await abortedOnce;
                return { type: "completed", content: "aborted by drain" };
            },
        });

        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog(),
            sessionStore: store,
            sessionStateDir,
            cancelled: () => lockLost,
            managerExtras: {
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 9,
                isDraining: () => draining,
                shutdownCount: () => 0,
                markTurnCut,
                clearTurnCut: vi.fn(),
            },
        });

        const err = await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4")
            .catch((e) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err.message).toMatch(/shutting down/i);
        expect(markTurnCut).toHaveBeenCalledWith(sessionId, 9);
        // Drain leaves shells untouched for shutdown's list-stop-kill path.
        expect(taskFake.calls).toEqual([]);
        expect(host.table.has(7431)).toBe(true);
        expect(host.table.has(7432)).toBe(true);
        expect(host.kills).toEqual([]);
    });

    it("T4: lock lost right after runTurn returns (before cancelPoll ticks) cancels shells via lockCut before returning", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const sessionId = `ll-lockcut-${randomUUID()}`;
        const startedAt = Date.now();
        let lockLost = false;
        const markTurnCut = vi.fn();

        const { managed, host, taskFake } = makeManagedWithShell({
            sessionId,
            startedAt,
            turn: async () => {
                appendEvent(sessionStateDir, sessionId, "partial");
                // Lock lost just as runTurn returns, long before the 2s cancelPoll tick.
                lockLost = true;
                return { type: "completed", content: "done" };
            },
        });

        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog(),
            sessionStore: store,
            sessionStateDir,
            cancelled: () => lockLost,
            managerExtras: {
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 4,
                isDraining: () => false,
                shutdownCount: () => 0,
                markTurnCut,
                clearTurnCut: vi.fn(),
            },
        });

        const result = await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");

        expect(result.type).toBe("cancelled");
        expect(taskFake.calls).toContain("cancel:shell-1");
        expect(host.table.has(7431)).toBe(false);
        expect(host.table.has(7432)).toBe(false);
        expect((await store.probeSnapshot(sessionId)).exists).toBe(false);
        expect(markTurnCut).toHaveBeenCalledWith(sessionId, 4);
    });

    it("T5: a hung CLI RPC on a lost-lock cut falls back to pid-kill within the reserve and leaves no timer armed", async () => {
        vi.useFakeTimers();
        const sessionId = `ll-hung-${randomUUID()}`;
        const startedAt = Date.now();
        const host = makeShellHost(startedAt);
        const shellRow = { id: "shell-1", type: "shell", status: "running", pid: 7431, startedAt };
        let listedOnce = false;
        let releaseAbort;
        const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
        const listeners = new Map();
        const copilotSession = {
            rpc: {
                tasks: {
                    list: vi.fn(() => {
                        if (listedOnce) return new Promise(() => {});
                        listedOnce = true;
                        return Promise.resolve({ tasks: [shellRow] });
                    }),
                    cancel: vi.fn(),
                },
            },
            on(event, fn) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(fn);
                return () => listeners.get(event)?.delete(fn);
            },
            emit(event, payload) {
                for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
            },
            abort: vi.fn(async () => { releaseAbort(); }),
            destroy: vi.fn(async () => {}),
        };
        const managed = new ManagedSession(sessionId, copilotSession, {});
        managed.processHost = host;
        managed.bindRuntimeWatch({ bound: true, exit: () => null, onExit: () => () => {} });
        copilotSession.emit("session.background_tasks_changed", { data: {} });
        await vi.advanceTimersByTimeAsync(10);
        expect(managed.listedShells()).toHaveLength(1);

        let lockLost = false;
        managed.runTurn = vi.fn(async () => {
            lockLost = true;
            await abortedOnce;
            return { type: "completed", content: "aborted" };
        });

        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog(),
            sessionStore: null,
            sessionStateDir: null,
            cancelled: () => lockLost,
            managerExtras: {
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 5,
                isDraining: () => false,
                shutdownCount: () => 0,
                markTurnCut: vi.fn(),
                clearTurnCut: vi.fn(),
            },
        });

        const turnPromise = h.runTurn(sessionId, { turnIndex: 1 }, "runTurnV4");
        // Cancel poll (2 s) + cancel budget (17 s) + reserve margin -> bounded within 20 s.
        await vi.advanceTimersByTimeAsync(2_000 + CUT_CANCEL_BOUND_MS + 500);
        const result = await turnPromise;

        expect(result.type).toBe("cancelled");
        expect(host.table.has(7431)).toBe(false);
        expect(host.table.has(7432)).toBe(false);
        expect(host.kills.some((target) => Math.abs(target) === 7431)).toBe(true);
        expect(managed.listedShells()).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("T6: lock lost after snapshot commit (turnSaved === true) does not cancel background shells", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const sessionId = `ll-postcommit-${randomUUID()}`;
        const startedAt = Date.now();
        let lockLost = false;
        let releaseAbort;
        const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
        const markTurnCut = vi.fn();

        const { managed, host, taskFake } = makeManagedWithShell({
            sessionId,
            startedAt,
            onAbort: () => releaseAbort(),
            turn: async () => {
                appendEvent(sessionStateDir, sessionId, "committed-turn");
                return { type: "completed", content: "ok" };
            },
        });

        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog({
                writeback: true,
                end: async () => {
                    lockLost = true;
                    await abortedOnce;
                    return { stopped: false, late: [] };
                },
            }),
            sessionStore: store,
            sessionStateDir,
            cancelled: () => lockLost,
            managerExtras: {
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 7,
                isDraining: () => false,
                shutdownCount: () => 0,
                markTurnCut,
                clearTurnCut: vi.fn(),
            },
        });

        const result = await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");

        expect(result.type).toBe("completed");
        expect((await store.probeSnapshot(sessionId)).version).toBe(1);
        expect(markTurnCut).not.toHaveBeenCalled();
        expect(taskFake.calls).toEqual([]);
        expect(host.table.has(7431)).toBe(true);
    });

    it("T7: task cancel finishes before withRunTurnLock releases and before runTurnV4 returns", async () => {
        vi.useFakeTimers();
        const sessionId = `ll-order-${randomUUID()}`;
        const startedAt = Date.now();
        let lockLost = false;
        let releaseAbort;
        const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
        let finishCancel;
        let cancelStarted = false;
        const order = [];

        const { managed, host } = makeManagedWithShell({
            sessionId,
            startedAt,
            cancelTask: async (task) => {
                cancelStarted = true;
                order.push("cancel-started");
                await new Promise((resolve) => { finishCancel = resolve; });
                host.remove(task.pid);
                order.push("cancel-finished");
                return { cancelled: true };
            },
            onAbort: () => releaseAbort(),
            turn: async () => {
                lockLost = true;
                await abortedOnce;
                return { type: "completed", content: "aborted" };
            },
        });

        let returned = false;
        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog(),
            sessionStore: null,
            sessionStateDir: null,
            cancelled: () => lockLost,
            managerExtras: {
                withRunTurnLock: vi.fn(async (_id, _op, fn) => {
                    try {
                        return await fn();
                    } finally {
                        order.push("lock-released");
                    }
                }),
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 2,
                isDraining: () => false,
                shutdownCount: () => 0,
                markTurnCut: vi.fn(),
                clearTurnCut: vi.fn(),
            },
        });

        const turnPromise = h.runTurn(sessionId, { turnIndex: 1 }, "runTurnV4").then((res) => {
            returned = true;
            order.push("activity-returned");
            return res;
        });

        await vi.advanceTimersByTimeAsync(2_100);
        expect(cancelStarted).toBe(true);
        // Still waiting for the in-flight cancel; neither lock release nor return has happened.
        expect(returned).toBe(false);
        expect(order).toEqual(["cancel-started"]);

        finishCancel();
        await vi.advanceTimersByTimeAsync(500);
        const result = await turnPromise;

        expect(result.type).toBe("cancelled");
        expect(order).toEqual(["cancel-started", "cancel-finished", "lock-released", "activity-returned"]);
        expect(host.table.has(7431)).toBe(false);
        expect(host.table.has(7432)).toBe(false);
    });

    it("T8: cut latched mid-run through mayStillSend/lockCut aborts the run before tasks.list or tasks.cancel runs (review r1)", async () => {
        const { sessionStateDir, store } = lifecycleDirs();
        const sessionId = `ll-steer-${randomUUID()}`;
        const startedAt = Date.now();
        let lockLost = false;
        let releaseAbort;
        const abortedOnce = new Promise((resolve) => { releaseAbort = resolve; });
        const order = [];
        const host = makeShellHost(startedAt);
        const tasks = [{ id: "shell-1", type: "shell", status: "running", pid: 7431, startedAt }];
        const taskFake = fakeTaskSession(host, tasks);
        const listeners = new Map();
        const copilotSession = {
            rpc: {
                tasks: {
                    list: async () => {
                        order.push("tasks.list");
                        return taskFake.copilotSession.rpc.tasks.list();
                    },
                    cancel: async (args) => {
                        order.push("tasks.cancel");
                        return taskFake.copilotSession.rpc.tasks.cancel(args);
                    },
                },
            },
            on(event, fn) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(fn);
                return () => listeners.get(event)?.delete(fn);
            },
            abort: vi.fn(async () => {
                order.push("abort");
                releaseAbort();
            }),
            destroy: vi.fn(async () => {}),
        };
        const managed = new ManagedSession(sessionId, copilotSession, {});
        managed.processHost = host;
        managed.runTurn = vi.fn(async (_prompt, opts) => {
            appendEvent(sessionStateDir, sessionId, "steer-cut-partial");
            // Simulate a steer arriving mid-run right when the lost lock becomes visible,
            // before the 2 s cancelPoll fires: sendable() calls opts.mayStillSend() -> !lockCut().
            lockLost = true;
            expect(opts.mayStillSend()).toBe(false);
            // The model run stays live until abort() unwinds it.
            await abortedOnce;
            return { type: "completed", content: "aborted after steer check" };
        });

        const h = makeRunTurnHarness({
            catalogExtras: turnControlCatalog(),
            sessionStore: store,
            sessionStateDir,
            cancelled: () => lockLost,
            managerExtras: {
                getOrCreate: vi.fn(async () => managed),
                get: vi.fn(() => managed),
                currentGeneration: () => 8,
                isDraining: () => false,
                shutdownCount: () => 0,
                markTurnCut: vi.fn(),
                clearTurnCut: vi.fn(),
            },
        });

        const result = await h.runTurn(sessionId, { turnIndex: 1, snapshot: { turnKey: "k1" } }, "runTurnV4");

        expect(result.type).toBe("cancelled");
        expect(order[0]).toBe("abort");
        expect(order.indexOf("abort")).toBeLessThan(order.indexOf("tasks.list"));
        expect(order.indexOf("abort")).toBeLessThan(order.indexOf("tasks.cancel"));
        expect(host.table.has(7431)).toBe(false);
        expect(host.table.has(7432)).toBe(false);
        expect(host.kills).toContain(-7431);
        expect((await store.probeSnapshot(sessionId)).exists).toBe(false);
    });
});
