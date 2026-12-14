/**
 * Issue 520: a refused resume keeps the session's stored snapshot.
 *
 * Two rules (docs/botdocs/issue-520/design-spec.md):
 *   - the guard: the lossy replay starts only after the store recovery's probe answered "nothing stored". A failed
 *     recovery, or a second open that fails, fails the attempt, and the orchestration retries it;
 *   - the reset: an open as a first turn (turn index 0, which the lossy replay uses too) deletes nothing in the store.
 *     A real first turn discards the snapshot that its preamble found (an earlier use of the session id left it), with
 *     a delete that is conditional on that snapshot, before it opens the session.
 *
 * The `runTurn` activity, the lifecycle preamble and commit, the SessionManager reset and the filesystem store are
 * real. The session manager that the activity calls is a fake that decides what each open does; where a test needs
 * the first-turn reset, the fake runs the real SessionManager's open for turn index 0. The Copilot SDK is a fake.
 * Nothing here needs a database or a model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { SessionBlobStore } from "../../src/blob-store.ts";
import { PackageToolBindingError, SessionManager } from "../../src/session-manager.ts";
import { isAuthFailureError, isCopilotConnectionClosedError } from "../../src/orchestration/utils.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { runTurnCommit, runTurnPreamble } from "../../src/session-lifecycle.ts";
import { writeTurnSentinel } from "../../src/snapshot-protocol.ts";
import { SESSION_STATE_MISSING_PREFIX } from "../../src/types.ts";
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-refused-resume-"));
    roots.push(root);
    const sessionId = `rr-${randomUUID()}`;
    const worker = (name) => {
        const sessionStateDir = path.join(root, name);
        fs.mkdirSync(sessionStateDir, { recursive: true });
        const store = new FilesystemSessionStore(path.join(root, "session-store"), sessionStateDir);
        const sessionDir = path.join(sessionStateDir, sessionId);
        const ctx = (turnKey) => ({
            store, sessionStateDir, sessionId, expectedVersion: 0, turnKey,
            dropWarmSession: async () => {}, trace: () => {},
        });
        return { sessionStateDir, store, sessionDir, ctx };
    };
    return { root, sessionId, a: worker("worker-a"), b: worker("worker-b") };
}

/** A turn body as the runtime leaves it: the sentinel, then the turn appended to the session's events. */
function runBody(worker, turnKey, mutation) {
    writeTurnSentinel(worker.sessionDir, turnKey);
    fs.appendFileSync(path.join(worker.sessionDir, "events.jsonl"), `{"m":"${mutation}"}\n`);
    return { type: "completed", content: `did ${mutation}` };
}

/** A worker saves one turn of the session as the next version. */
async function saveTurn(worker, sessionId, turnKey, mutation) {
    if (!fs.existsSync(worker.sessionDir)) makeSessionLayout(worker.sessionStateDir, sessionId);
    const pre = await runTurnPreamble(worker.ctx(turnKey));
    const saved = await runTurnCommit(worker.ctx(turnKey), pre.baseVersion, runBody(worker, turnKey, mutation));
    expect(saved.published).toBe(true);
    return saved;
}

/** What the store holds: its version, and how often each turn is in its head (restored into an empty folder). */
async function stored(w) {
    const probe = await w.a.store.probeSnapshot(w.sessionId);
    if (!probe.exists) return { version: 0, runs: () => 0 };
    const restoreRoot = path.join(w.root, `restore-check-${randomUUID()}`);
    fs.mkdirSync(restoreRoot, { recursive: true });
    const reader = new FilesystemSessionStore(path.join(w.root, "session-store"), restoreRoot);
    await reader.hydrateSnapshot(w.sessionId);
    const events = fs.readFileSync(path.join(restoreRoot, w.sessionId, "events.jsonl"), "utf8");
    return { version: probe.version, runs: (mutation) => events.split("\n").filter((line) => line.includes(`"${mutation}"`)).length };
}

/** The real SessionManager of worker a, on a fake Copilot SDK. */
function realManager(w) {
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
    return manager;
}

/** The real open for turn index 0 (the first-turn reset), as the lossy replay reaches it. */
const openAsFirstTurn = (manager, w) =>
    manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { turnIndex: 0 });

/**
 * The runTurn activity of worker a. `open(options, h)` is the session manager's getOrCreate: it throws, or returns
 * the session. `store` replaces the activity's snapshot store (a store that fails one call). `catalog` adds to the
 * fake session catalog.
 */
function activity(w, { open, store = w.a.store, turn, catalog = {} } = {}) {
    const opens = [];
    const h = makeRunTurnHarness({
        sessionStore: store,
        sessionStateDir: w.a.sessionStateDir,
        turn,
        catalogExtras: {
            turnStart: vi.fn(async () => ({ stopped: false, controls: [] })),
            completeTurnWriteback: vi.fn(async () => false),
            turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
            ...catalog,
        },
        managerExtras: {
            getOrCreate: vi.fn(async (_sessionId, _config, options) => {
                opens.push(options?.turnIndex);
                return await open(options, h);
            }),
        },
    });
    const runTurn2 = (overrides = {}) =>
        h.runTurn(w.sessionId, { turnIndex: 1, snapshot: { turnKey: "t2" }, ...overrides }, "runTurnV4");
    return { h, opens, runTurn2, lossyHandoffs: () => h.recordedEvents.filter((e) => e.eventType === "session.lossy_handoff") };
}

/** A store that fails its nth call of one method. Every other call goes to the real store. */
function failingStore(store, method, nth, message) {
    let calls = 0;
    return new Proxy(store, {
        get(target, prop) {
            const value = target[prop];
            if (prop === method) {
                return async (...args) => {
                    calls += 1;
                    if (calls === nth) throw new Error(message);
                    return await value.apply(target, args);
                };
            }
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

const refused = (w) => new Error(`Session not found: ${w.sessionId}`);
const missingState = (w) => new Error(
    `${SESSION_STATE_MISSING_PREFIX} turn 1 expected resumable Copilot session state for ${w.sessionId}, ` +
    "but none was found in memory, on disk, or in the session store.");

describe("issue 520: a refused resume with a stored snapshot fails the attempt and keeps the snapshot", () => {
    /** Worker a saved turn 1 as version 1. Every later open is refused; an open as a first turn runs the real reset. */
    async function savedSession() {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "t1", "turn-1");
        return { w, manager: realManager(w) };
    }

    it("a resume refused twice fails the attempt and keeps the stored snapshot", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        await expect(run.runTurn2()).rejects.toThrow(
            `Could not resume session ${w.sessionId} from its stored snapshot. The stored snapshot was kept`);

        // The first open, then the open after the store recovery. No open as a first turn: no lossy replay.
        expect(run.opens).toEqual([1, 1]);
        expect(run.lossyHandoffs()).toEqual([]);
        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("turn-1")).toBe(1);
    });

    it("the retry of that turn runs on the saved conversation and saves the next version", async () => {
        const { w, manager } = await savedSession();
        let resumes = false;
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                if (!resumes) throw refused(w);
                return h.session;
            },
            // The model run: the runtime appends the turn to the session folder, when the session has one.
            turn: async () => {
                if (fs.existsSync(w.a.sessionDir)) fs.appendFileSync(path.join(w.a.sessionDir, "events.jsonl"), '{"m":"turn-2"}\n');
                return { type: "completed", content: "did turn-2", events: [] };
            },
        });

        // Attempt 1: refused twice. With the fix it throws; before the fix it replays lossily. Both end the attempt.
        await run.runTurn2().catch(() => {});
        // Attempt 2: the orchestration's retry of a thrown attempt sends the same turn key. The SDK resumes now.
        resumes = true;
        const result = await run.runTurn2({ retryCount: 1 }).catch((error) => ({ type: "threw", message: String(error?.message ?? error) }));

        const after = await stored(w);
        expect(after.runs("turn-1")).toBe(1);
        expect(after.runs("turn-2")).toBe(1);
        expect(after.version).toBe(2);
        expect(result.type).toBe("completed");
    });

    it.each([
        ["a failed recovery probe", "probeSnapshot", 2, "store unavailable"],
        ["a failed recovery download", "hydrateSnapshot", 1, "download failed"],
    ])("%s fails the attempt and keeps the stored snapshot", async (_name, method, nth, message) => {
        const { w, manager } = await savedSession();
        // The preamble's probe is the first probe; the recovery's is the second. The preamble runs warm on worker
        // a's own folder, so the recovery's download is the first download.
        const run = activity(w, {
            store: failingStore(w.a.store, method, nth, message),
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        await expect(run.runTurn2()).rejects.toThrow(message);

        expect(run.opens).toEqual([1]);
        expect(run.lossyHandoffs()).toEqual([]);
        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("turn-1")).toBe(1);
    });

    it("a second open that reports a missing state does not fail the session", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                throw run.opens.length === 1 ? refused(w) : missingState(w);
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        // An error with the missing-state marker makes the orchestration fail the session for good. The store holds
        // a snapshot, so the state is not missing: the attempt's error must not carry the marker.
        expect(failure).toBeInstanceOf(Error);
        expect(failure.message).toContain("from its stored snapshot. The stored snapshot was kept");
        expect(failure.message).not.toContain(SESSION_STATE_MISSING_PREFIX);
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("the attempt's error is retried by the orchestration whatever the stored version is, and keeps its cause", async () => {
        const { w, manager } = await savedSession();
        // The store recovery restores version 401. The orchestration reads the word 401 in a thrown attempt's text
        // as a credential failure, which is not retried.
        const store = new Proxy(w.a.store, {
            get(target, prop) {
                const value = target[prop];
                if (prop === "hydrateSnapshot") return async (...args) => ({ ...(await value.apply(target, args)), version: 401 });
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const run = activity(w, {
            store,
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        expect(failure).toBeInstanceOf(Error);
        expect(failure.message).toContain("from its stored snapshot");
        // The classifiers of the orchestration's catch (orchestration/turn.ts): neither matches, so the generic
        // retry runs (3 attempts, then state error).
        expect(isAuthFailureError(failure.message)).toBe(false);
        expect(isCopilotConnectionClosedError(failure.message)).toBe(false);
        expect(failure.cause?.message).toBe(`Session not found: ${w.sessionId}`);
    });

    it("a second open that fails with a package-tool binding error keeps its type: the turn is not retried", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                throw run.opens.length === 1 ? refused(w) : new PackageToolBindingError("fixture_tool");
            },
        });

        // The activity's own catch turns this error type into a result that the orchestration does not retry.
        const result = await run.runTurn2();

        expect(result.type).toBe("error");
        expect(result.retryable).toBe(false);
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });
});

describe("issue 520: an open as a first turn keeps the stored snapshot", () => {
    it("a lossy replay keeps a snapshot that another attempt saved after its probe", async () => {
        // Nothing is stored and worker a has no folder: the second prompt of a session that never saved a turn.
        const w = twoWorkers();
        const manager = realManager(w);
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw missingState(w);
                // The recovery's probe found nothing, so the lossy replay starts. Meanwhile the retry of this turn
                // (worker b, the same turn key) runs it and saves version 1.
                await saveTurn(w.b, w.sessionId, "t2", "turn-2");
                await openAsFirstTurn(manager, w);
                // The SDK's new session folder.
                makeSessionLayout(w.a.sessionStateDir, w.sessionId, "replayed");
                return h.session;
            },
        });

        // The replaying attempt may complete or throw after its open; the store is what counts.
        await run.runTurn2().catch(() => {});

        expect(run.opens).toEqual([1, 0]);
        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("turn-2")).toBe(1);
    });

    it("nothing stored: the lossy replay still runs", async () => {
        const w = twoWorkers();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw missingState(w);
                makeSessionLayout(w.a.sessionStateDir, w.sessionId, "replayed");
                return h.session;
            },
        });

        const result = await run.runTurn2();

        expect(result.type).toBe("completed");
        expect(run.opens).toEqual([1, 0]);
        expect(run.lossyHandoffs()).toHaveLength(1);
    });

    it("the explicit reset still deletes the stored snapshot", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "t1", "turn-1");
        const manager = realManager(w);

        await manager.resetSessionState(w.sessionId);

        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        expect(fs.existsSync(w.a.sessionDir)).toBe(false);
    });
});

describe("issue 520: a first turn discards the snapshot of an earlier use of the session id", () => {
    /** An earlier use of the session id saved version 1; then the session starts again with turn index 0. */
    async function reusedId() {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        // The earlier use is over: worker a has no folder of it any more.
        fs.rmSync(w.a.sessionDir, { recursive: true, force: true });
        return { w, manager: realManager(w) };
    }
    const firstTurn = (run, w) => run.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "n1" } }, "runTurnV4");

    it("a first turn that saves nothing leaves no earlier snapshot for the next turn to restore", async () => {
        const { w, manager } = await reusedId();
        const storedAtOpen = [];
        const run = activity(w, {
            open: async () => {
                storedAtOpen.push((await w.a.store.probeSnapshot(w.sessionId)).exists);
                await openAsFirstTurn(manager, w);
                // The first turn saves nothing: its setup fails after the open (as a Stop or a lost runtime would
                // leave it unsaved too).
                throw new Error("setup failed");
            },
        });

        await expect(firstTurn(run, w)).rejects.toThrow("setup failed");

        // The discard came before the open, and the store holds nothing that a later turn could restore.
        expect(storedAtOpen).toEqual([false]);
        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
    });

    it("a first turn on a clean folder of the earlier use discards the old-format snapshot that its probe found", async () => {
        // The earlier use left a clean folder on worker a, with the marker of its version 1. The store holds an
        // old-format upload of that conversation (no version, no key): the folder's marker does not name it.
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        await w.a.store.delete(w.sessionId);
        await w.a.store.checkpoint(w.sessionId);
        expect(await w.a.store.probeSnapshot(w.sessionId)).toMatchObject({ exists: true, legacy: true });
        const manager = realManager(w);
        const run = activity(w, {
            open: async () => {
                await openAsFirstTurn(manager, w);
                throw new Error("setup failed");
            },
        });

        await expect(firstTurn(run, w)).rejects.toThrow("setup failed");

        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
    });

    it("a first turn does not discard a snapshot that another attempt of the same turn saved after its preamble", async () => {
        const { w, manager } = await reusedId();
        // Between this attempt's preamble and its discard, the retry of the same turn (worker b, the same key)
        // discards the earlier snapshot itself, runs the turn and saves it.
        const store = new Proxy(w.a.store, {
            get(target, prop) {
                const value = target[prop];
                if (prop === "discardSnapshot") {
                    return async (...args) => {
                        expect(await w.b.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "old-1" })).toBe(true);
                        await saveTurn(w.b, w.sessionId, "n1", "new-turn");
                        return await value.apply(target, args);
                    };
                }
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const run = activity(w, {
            store,
            open: async () => {
                await openAsFirstTurn(manager, w);
                throw new Error("setup failed");
            },
        });

        await firstTurn(run, w).catch(() => {});

        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("new-turn")).toBe(1);
        expect(after.runs("old-turn")).toBe(0);
    });

    it("a stale first attempt does not discard the save of a later turn", async () => {
        // The store holds what a later turn of this session saved. The row's turn high mark says that a later turn
        // has started: this first-turn attempt is stale.
        const { w, manager } = await reusedId();
        const run = activity(w, {
            catalog: { getSession: vi.fn(async (sessionId) => ({ sessionId, owner: null, deletedAt: null, turnHigh: 1 })) },
            open: async () => {
                await openAsFirstTurn(manager, w);
                throw new Error("setup failed");
            },
        });

        await expect(firstTurn(run, w)).rejects.toThrow("setup failed");

        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("old-turn")).toBe(1);
    });

    it("a first turn whose discard fails is not opened, and leaves no folder of the earlier use", async () => {
        const { w } = await reusedId();
        const folderAtDiscard = [];
        const store = new Proxy(w.a.store, {
            get(target, prop) {
                const value = target[prop];
                if (prop === "discardSnapshot") {
                    return async () => {
                        folderAtDiscard.push(fs.existsSync(w.a.sessionDir));
                        throw new Error("store unavailable");
                    };
                }
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const run = activity(w, { store, open: async (_options, h) => h.session });

        await expect(firstTurn(run, w)).rejects.toThrow("store unavailable");

        expect(run.opens).toEqual([]);
        // The preamble restored the earlier use's conversation into the folder. It is gone before the store call: a
        // worker that dies after the delete leaves no clean folder for a later turn to trust.
        expect(folderAtDiscard).toEqual([false]);
        expect(fs.existsSync(w.a.sessionDir)).toBe(false);
        expect((await stored(w)).version).toBe(1);
    });

    it("a first turn whose delete of the earlier use's folder stops part-way leaves no partial folder under the session's name", async () => {
        const { w, manager } = await reusedId();
        // The recursive delete of the folder that the preamble restored stops part-way, as a delete does when a writer
        // adds a file under it. It is caught wherever the folder is then: under the session's name, or moved to a
        // `.ps-evict-` name (issue 317's one rule for a discarded session folder).
        const realRm = fs.rmSync.bind(fs);
        let torn = 0;
        const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((p, options) => {
            const resolved = path.resolve(String(p));
            const isFolder = resolved === path.resolve(w.a.sessionDir)
                || (path.dirname(resolved) === path.resolve(w.a.sessionStateDir)
                    && path.basename(resolved).startsWith(`.ps-evict-${w.sessionId}-`));
            if (torn === 0 && isFolder) {
                torn += 1;
                realRm(path.join(resolved, "events.jsonl"), { force: true });
                throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${resolved}'`), { code: "ENOTEMPTY" });
            }
            return realRm(p, options);
        });
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const folderAtDiscard = [];
        const store = new Proxy(w.a.store, {
            get(target, prop) {
                const value = target[prop];
                if (prop === "discardSnapshot") {
                    return async (...args) => {
                        folderAtDiscard.push(fs.existsSync(w.a.sessionDir));
                        return await value.apply(target, args);
                    };
                }
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const run = activity(w, {
            store,
            open: async () => {
                await openAsFirstTurn(manager, w);
                throw new Error("setup failed");
            },
        });

        try {
            await expect(firstTurn(run, w)).rejects.toThrow("setup failed");
        } finally {
            rmSpy.mockRestore();
            warnSpy.mockRestore();
        }

        // The folder left the session's name whole, by one rename, before its delete stopped. The discard then ran
        // with no folder under that name, and the store holds nothing of the earlier use.
        expect(torn).toBe(1);
        expect(folderAtDiscard).toEqual([false]);
        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
    });

    it("a first turn that cannot read the session's row discards nothing, is not opened, and leaves no folder", async () => {
        const { w } = await reusedId();
        const run = activity(w, {
            catalog: { getSession: vi.fn(async () => { throw new Error("row read failed"); }) },
            open: async (_options, h) => h.session,
        });

        await expect(firstTurn(run, w)).rejects.toThrow("row read failed");

        expect(run.opens).toEqual([]);
        expect(fs.existsSync(w.a.sessionDir)).toBe(false);
        expect((await stored(w)).version).toBe(1);
    });

    it("an open as a first turn of a warm session keeps the stored snapshot", async () => {
        const w = twoWorkers();
        const manager = realManager(w);
        // The session is warm on worker a (a first open), and another attempt saved the turn meanwhile.
        await openAsFirstTurn(manager, w);
        await saveTurn(w.b, w.sessionId, "n1", "new-turn");

        await openAsFirstTurn(manager, w);

        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("new-turn")).toBe(1);
    });
});

/**
 * An open finding of the storage model (docs/formal/session-orchestration, cases find.ss-d520-stale-base and
 * find.ss-d520-stale-base-loop). It exists on main too. The convention is that of turn-consistency-findings.test.js:
 * the scenario runs once in beforeAll, one test shows that it is reached, and the promise is written with `it.fails`
 * with one assertion. When a fix lands, vitest reports that test as failed, and the fix changes `it.fails` to `it`.
 */
describe("storage model finding: a first turn keeps the version of the snapshot it discarded as its save base", () => {
    const seen = {};
    beforeAll(async () => {
        // The earlier use saved version 1. Attempt A of the new first turn (worker a) discards it.
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        fs.rmSync(w.a.sessionDir, { recursive: true, force: true });
        const manager = realManager(w);
        const run = activity(w, {
            open: async (_options, h) => {
                seen.storedAtOpen = (await w.a.store.probeSnapshot(w.sessionId)).exists;
                await openAsFirstTurn(manager, w);
                // The SDK's new session folder.
                makeSessionLayout(w.a.sessionStateDir, w.sessionId, "attempt-a");
                return h.session;
            },
            // During A's model run, the retry of the same turn (worker b, the same key) finds nothing stored, runs
            // the turn and saves it: version 1 of the new conversation.
            turn: async () => {
                seen.savedByB = (await saveTurn(w.b, w.sessionId, "n1", "new-turn-b")).version;
                fs.appendFileSync(path.join(w.a.sessionDir, "events.jsonl"), '{"m":"new-turn-a"}\n');
                return { type: "completed", content: "did new-turn-a", events: [] };
            },
        });
        await run.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "n1" } }, "runTurnV4").catch(() => {});
        const after = await stored(w);
        seen.version = after.version;
        seen.runsOfB = after.runs("new-turn-b");
    });

    it("reaches the scenario: A discarded the earlier snapshot, and B saved the turn as version 1 during A's run", () => {
        expect(seen.storedAtOpen).toBe(false);
        expect(seen.savedByB).toBe(1);
    });

    it.fails("promise: the store still holds the turn that B saved", () => {
        expect(seen.runsOfB).toBe(1);
    });
});

describe("issue 520: the conditional discard of the snapshot stores", () => {
    it("filesystem store: deletes only the snapshot that the caller names", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "k1", "turn-1");

        // Another key, another version: nothing is deleted.
        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "other" })).toBe(false);
        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 2, turnKey: "k1" })).toBe(false);
        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 0 })).toBe(false);
        expect((await w.a.store.probeSnapshot(w.sessionId)).version).toBe(1);

        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "k1" })).toBe(true);
        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        // Nothing stored: nothing to discard.
        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "k1" })).toBe(false);
    });

    it("filesystem store: discards an old-format snapshot named as version 0 with no key", async () => {
        const w = twoWorkers();
        makeSessionLayout(w.a.sessionStateDir, w.sessionId);
        await w.a.store.checkpoint(w.sessionId);
        expect(await w.a.store.probeSnapshot(w.sessionId)).toMatchObject({ exists: true, legacy: true, version: 0 });

        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "k1" })).toBe(false);
        expect(await w.a.store.discardSnapshot(w.sessionId, { version: 0 })).toBe(true);
        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
    });

    it("filesystem store: a discard that cannot delete the stored snapshot throws, and never reports a delete", async () => {
        const w = twoWorkers();
        makeSessionLayout(w.a.sessionStateDir, w.sessionId);
        await w.a.store.checkpoint(w.sessionId);
        // The stored archive cannot be unlinked: a folder stands in its place.
        const storeDir = path.join(w.root, "session-store");
        const archive = path.join(storeDir, fs.readdirSync(storeDir).find((name) => name.endsWith(".tar.gz")));
        fs.rmSync(archive);
        fs.mkdirSync(path.join(archive, "held"), { recursive: true });
        expect(await w.a.store.probeSnapshot(w.sessionId)).toMatchObject({ exists: true, legacy: true });

        await expect(w.a.store.discardSnapshot(w.sessionId, { version: 0 })).rejects.toThrow();

        // The snapshot is still stored, as the error says.
        expect(await w.a.store.probeSnapshot(w.sessionId)).toMatchObject({ exists: true, legacy: true });

        // The same for the chain of an epoch: its metadata (the authoritative pointer) cannot be unlinked.
        const epochId = `rr-${randomUUID()}`;
        makeSessionLayout(w.a.sessionStateDir, epochId);
        const saved = await w.a.store.commitSnapshot(epochId, { baseVersion: 0, turnKey: "e1" }, 1);
        const epochMeta = path.join(storeDir, `${epochId}.e1.meta.json`);
        const metaBytes = fs.readFileSync(epochMeta, "utf8");
        const realUnlink = fs.unlinkSync.bind(fs);
        const spy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
            if (path.resolve(String(target)) === path.resolve(epochMeta)) {
                throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
            }
            return realUnlink(target);
        });
        try {
            await expect(w.a.store.discardSnapshot(epochId, { version: saved.version, turnKey: "e1" }, 1)).rejects.toThrow("EPERM");
        } finally {
            spy.mockRestore();
        }
        expect(fs.readFileSync(epochMeta, "utf8")).toBe(metaBytes);
        expect(await w.a.store.probeSnapshot(epochId, 1)).toMatchObject({ exists: true, version: saved.version });
    });

    /** A SessionBlobStore on a fake container that enforces If-Match on delete, as Azure Blob Storage does. */
    function blobStore() {
        const accountKey = Buffer.from("pilotswarm-test-key").toString("base64");
        const connectionString = ["DefaultEndpointsProtocol=https", "AccountName=pilotswarmtest", `AccountKey=${accountKey}`,
            "EndpointSuffix=core.windows.net"].join(";");
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-discard-blob-"));
        roots.push(root);
        const store = new SessionBlobStore(connectionString, "test-container", root);
        const blobs = new Map();
        const calls = [];
        const notFound = () => Object.assign(new Error("BlobNotFound"), { statusCode: 404, code: "BlobNotFound" });
        const hooks = { afterHead: null, deleteError: null };
        store.containerClient = {
            getBlockBlobClient(name) {
                return {
                    async getProperties() {
                        const blob = blobs.get(name);
                        if (!blob) throw notFound();
                        const answer = { metadata: { ...blob.metadata }, etag: blob.etag };
                        hooks.afterHead?.(name);
                        return answer;
                    },
                    async delete(options) {
                        calls.push({ op: "delete", name, ifMatch: options?.conditions?.ifMatch });
                        if (hooks.deleteError) throw hooks.deleteError;
                        const blob = blobs.get(name);
                        if (!blob) throw notFound();
                        if (options?.conditions?.ifMatch !== blob.etag) {
                            throw Object.assign(new Error("ConditionNotMet"), { statusCode: 412, code: "ConditionNotMet" });
                        }
                        blobs.delete(name);
                    },
                    async deleteIfExists() {
                        calls.push({ op: "deleteIfExists", name });
                        blobs.delete(name);
                    },
                };
            },
        };
        const put = (name, version, turnKey, etag) => blobs.set(name, {
            etag, metadata: version > 0 ? { psver: String(version), psturnkey: turnKey } : {},
        });
        return { store, blobs, calls, hooks, put };
    }

    it("blob store: deletes the named snapshot with If-Match on the ETag of its own HEAD", async () => {
        const b = blobStore();
        b.put("s1.tar.gz", 3, "k3", "etag-3");
        b.put("s1.meta.json", 0, "", "etag-m");

        expect(await b.store.discardSnapshot("s1", { version: 3, turnKey: "other" })).toBe(false);
        expect(await b.store.discardSnapshot("s1", { version: 2, turnKey: "k3" })).toBe(false);
        expect(b.calls).toEqual([]);

        expect(await b.store.discardSnapshot("s1", { version: 3, turnKey: "k3" })).toBe(true);
        expect(b.calls).toEqual([
            { op: "delete", name: "s1.tar.gz", ifMatch: "etag-3" },
            { op: "deleteIfExists", name: "s1.meta.json" },
        ]);
        expect(b.blobs.has("s1.tar.gz")).toBe(false);
        expect(await b.store.discardSnapshot("s1", { version: 3, turnKey: "k3" })).toBe(false);
    });

    it("blob store: a commit that lands between the HEAD and the delete is kept", async () => {
        const b = blobStore();
        b.put("s1.tar.gz", 3, "k3", "etag-3");
        // After the HEAD answered version 3, a commit replaces the blob: a new ETag.
        b.hooks.afterHead = () => { b.put("s1.tar.gz", 4, "k4", "etag-4"); b.hooks.afterHead = null; };

        expect(await b.store.discardSnapshot("s1", { version: 3, turnKey: "k3" })).toBe(false);

        expect(b.calls).toEqual([{ op: "delete", name: "s1.tar.gz", ifMatch: "etag-3" }]);
        expect(b.blobs.get("s1.tar.gz").metadata.psver).toBe("4");
    });

    it("blob store: an old-format snapshot is version 0 with no key; another failure of the delete throws", async () => {
        const b = blobStore();
        b.put("s1.tar.gz", 0, "", "etag-l");
        b.hooks.deleteError = Object.assign(new Error("ServerBusy"), { statusCode: 503 });
        await expect(b.store.discardSnapshot("s1", { version: 0 })).rejects.toThrow("ServerBusy");
        expect(b.blobs.has("s1.tar.gz")).toBe(true);

        b.hooks.deleteError = null;
        expect(await b.store.discardSnapshot("s1", { version: 0 })).toBe(true);
        expect(b.blobs.has("s1.tar.gz")).toBe(false);
    });
});

describe("issue 520 fix2 (P1): partial filesystem discard leaves no stale metadata pointing at a missing or replaced archive", () => {
    /** Run a commit interrupted right after tar rename and before meta rename. */
    async function interruptedSave(store, sessionId, turnKey, epoch) {
        const prev = process.env.PILOTSWARM_FAULT_INJECT;
        process.env.PILOTSWARM_FAULT_INJECT = "store.commit.tar-renamed:throw";
        try {
            await expect(store.commitSnapshot(sessionId, { baseVersion: 0, turnKey }, epoch))
                .rejects.toThrow("fault-injection: store.commit.tar-renamed");
        } finally {
            if (prev === undefined) delete process.env.PILOTSWARM_FAULT_INJECT;
            else process.env.PILOTSWARM_FAULT_INJECT = prev;
        }
    }

    it("epoch 0: a failed unlink of a leftover fixed-name archive leaves no stale metadata over a reused archive name", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        const storeDir = path.join(w.root, "session-store");
        // Put a non-empty directory at the fixed-name legacy archive so unlinking it fails with EISDIR/EPERM.
        const fixedArchive = path.join(storeDir, `${w.sessionId}.tar.gz`);
        fs.mkdirSync(path.join(fixedArchive, "held"), { recursive: true });

        await expect(w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "old-1" })).rejects.toThrow();

        // Clear the transient blocker and check what a retry sees.
        fs.rmSync(fixedArchive, { recursive: true, force: true });
        const afterPartial = await w.a.store.probeSnapshot(w.sessionId);
        if (!afterPartial.exists) {
            // If the store probes absent, a retry uses base 0 and reuses the v1 archive name.
            // Interrupting the commit before meta rename must NEVER expose stale metadata over new bytes.
            makeSessionLayout(w.b.sessionStateDir, w.sessionId, "new-turn");
            await interruptedSave(w.b.store, w.sessionId, "new-1", 0);
            expect((await w.b.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        } else {
            // Otherwise the original snapshot must still be intact and readable, and a retry discards it cleanly.
            expect(afterPartial).toMatchObject({ exists: true, version: 1, turnKey: "old-1" });
            await expect(w.b.store.hydrateSnapshot(w.sessionId)).resolves.toMatchObject({ version: 1, turnKey: "old-1" });
            expect(await w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "old-1" })).toBe(true);
            expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        }
    });

    it.each([
        ["epoch 0", 0],
        ["epoch 1", 1],
    ])("%s: a late unlink failure on meta.json followed by archive-name reuse and an interrupted save never exposes a torn snapshot", async (_label, epoch) => {
        const w = twoWorkers();
        const storeDir = path.join(w.root, "session-store");
        makeSessionLayout(w.a.sessionStateDir, w.sessionId, "old-turn");
        const saved = await w.a.store.commitSnapshot(w.sessionId, { baseVersion: 0, turnKey: "old-1" }, epoch || undefined);
        expect(saved.version).toBe(1);

        const metaPath = path.join(storeDir, epoch ? `${w.sessionId}.e${epoch}.meta.json` : `${w.sessionId}.meta.json`);
        const realUnlink = fs.unlinkSync.bind(fs);
        let failedOnce = false;
        const spy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
            if (!failedOnce && path.resolve(String(target)) === path.resolve(metaPath)) {
                failedOnce = true;
                throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
            }
            return realUnlink(target);
        });
        try {
            await expect(
                w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "old-1" }, epoch || undefined),
            ).rejects.toThrow("EBUSY");
        } finally {
            spy.mockRestore();
        }
        expect(failedOnce).toBe(true);

        const afterPartial = await w.a.store.probeSnapshot(w.sessionId, epoch || undefined);
        if (!afterPartial.exists) {
            // No metadata may remain pointing at the reused v1 archive name.
            makeSessionLayout(w.b.sessionStateDir, w.sessionId, "new-turn");
            await interruptedSave(w.b.store, w.sessionId, "new-1", epoch || undefined);
            expect((await w.b.store.probeSnapshot(w.sessionId, epoch || undefined)).exists).toBe(false);
        } else {
            expect(afterPartial).toMatchObject({ exists: true, version: 1, turnKey: "old-1" });
            await expect(w.b.store.hydrateSnapshot(w.sessionId, epoch || undefined))
                .resolves.toMatchObject({ version: 1, turnKey: "old-1" });
            expect(await w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "old-1" }, epoch || undefined)).toBe(true);
            expect((await w.a.store.probeSnapshot(w.sessionId, epoch || undefined)).exists).toBe(false);
        }
    });

    it.each([
        ["epoch 0", 0],
        ["epoch 1", 1],
    ])("%s: a late unlink failure on the versioned archive after meta.json removal throws and leaves retry safe across name reuse and an interrupted save", async (_label, epoch) => {
        const w = twoWorkers();
        const storeDir = path.join(w.root, "session-store");
        makeSessionLayout(w.a.sessionStateDir, w.sessionId, "old-turn");
        const saved = await w.a.store.commitSnapshot(w.sessionId, { baseVersion: 0, turnKey: "old-1" }, epoch || undefined);
        expect(saved.version).toBe(1);

        const archivePath = path.join(
            storeDir,
            epoch ? `${w.sessionId}.e${epoch}.v1.tar.br` : `${w.sessionId}.v1.tar.br`,
        );
        const metaPath = path.join(storeDir, epoch ? `${w.sessionId}.e${epoch}.meta.json` : `${w.sessionId}.meta.json`);
        const realUnlink = fs.unlinkSync.bind(fs);
        let failedOnce = false;
        const spy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
            if (!failedOnce && path.resolve(String(target)) === path.resolve(archivePath)) {
                failedOnce = true;
                throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
            }
            return realUnlink(target);
        });
        try {
            await expect(
                w.a.store.discardSnapshot(w.sessionId, { version: 1, turnKey: "old-1" }, epoch || undefined),
            ).rejects.toThrow("EBUSY");
        } finally {
            spy.mockRestore();
        }
        expect(failedOnce).toBe(true);
        // meta.json is already gone, so no metadata points at the orphan archive.
        expect(fs.existsSync(metaPath)).toBe(false);
        expect((await w.a.store.probeSnapshot(w.sessionId, epoch || undefined)).exists).toBe(false);

        // Retry reuses the v1 archive name and is interrupted before meta.json rename: still absent, never torn.
        makeSessionLayout(w.b.sessionStateDir, w.sessionId, "new-turn");
        await interruptedSave(w.b.store, w.sessionId, "new-1", epoch || undefined);
        expect(fs.existsSync(metaPath)).toBe(false);
        expect((await w.b.store.probeSnapshot(w.sessionId, epoch || undefined)).exists).toBe(false);

        // A clean retry save publishes v1 with new-1 and hydrates cleanly.
        const committed = await w.b.store.commitSnapshot(w.sessionId, { baseVersion: 0, turnKey: "new-1" }, epoch || undefined);
        expect(committed).toMatchObject({ version: 1, alreadyCommitted: false });
        expect(await w.a.store.hydrateSnapshot(w.sessionId, epoch || undefined)).toMatchObject({ version: 1, turnKey: "new-1" });
    });
});

describe("issue 520 fix3 (Fix A limit): fixed-name legacy snapshot (no tarFile) keeps main's two-file window", () => {
    it("pins observed behavior: failed meta.json unlink after fixed-name archive unlink leaves stale gzip metadata if a brotli legacy write is interrupted", async () => {
        const w = twoWorkers();
        const storeDir = path.join(w.root, "session-store");
        // Seed a pre-protocol fixed-name gzip legacy snapshot (no tarFile field, codec: "gzip").
        makeSessionLayout(w.a.sessionStateDir, w.sessionId, "old-gzip-turn");
        await w.a.store.checkpoint(w.sessionId);
        const fixedTar = path.join(storeDir, `${w.sessionId}.tar.gz`);
        const metaPath = path.join(storeDir, `${w.sessionId}.meta.json`);
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        delete meta.tarFile;
        meta.codec = "gzip";
        fs.writeFileSync(metaPath, JSON.stringify(meta));
        expect(await w.a.store.probeSnapshot(w.sessionId)).toMatchObject({ exists: true, legacy: true, version: 0 });

        // Partial discard: S.tar.gz unlinks first, then meta.json unlink fails with EBUSY.
        const realUnlink = fs.unlinkSync.bind(fs);
        let failedMeta = false;
        const spy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
            if (!failedMeta && path.resolve(String(target)) === path.resolve(metaPath)) {
                failedMeta = true;
                throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
            }
            return realUnlink(target);
        });
        try {
            await expect(w.a.store.discardSnapshot(w.sessionId, { version: 0 })).rejects.toThrow("EBUSY");
        } finally {
            spy.mockRestore();
        }
        expect(failedMeta).toBe(true);
        expect(fs.existsSync(fixedTar)).toBe(false);
        expect(fs.existsSync(metaPath)).toBe(true);
        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);

        // Simulate an interrupted brotli legacy write: new brotli bytes land at S.tar.gz before meta.json is renamed.
        // (Main has this same two-file window in writeLegacySnapshot.)
        const bId = `rr-${randomUUID()}`;
        makeSessionLayout(w.b.sessionStateDir, bId, "new-brotli-turn");
        await w.b.store.checkpoint(bId);
        fs.copyFileSync(path.join(storeDir, `${bId}.tar.gz`), fixedTar);

        // Observed today: probe sees exists:true with stale gzip metadata over brotli bytes, so hydrate fails gzip decode.
        expect(await w.b.store.probeSnapshot(w.sessionId)).toMatchObject({ exists: true, legacy: true, version: 0 });
        await expect(w.b.store.hydrateSnapshot(w.sessionId)).rejects.toThrow();
    });
});

describe("issue 520 fix3 (P2): non-conditional paths match main at main's open boundary", () => {
    /** Custom legacy SessionStateStore double (no versioned methods, no discardSnapshot). */
    function customLegacyStore() {
        const stored = new Map();
        const calls = [];
        return {
            calls,
            stored,
            async dehydrate(sessionId) { calls.push(["dehydrate", sessionId]); stored.set(sessionId, "saved"); },
            async hydrate(sessionId) { calls.push(["hydrate", sessionId]); if (!stored.has(sessionId)) throw new Error("not found"); },
            async checkpoint(sessionId) { calls.push(["checkpoint", sessionId]); stored.set(sessionId, "saved"); },
            async getSnapshotSizeBytes(sessionId) { return stored.has(sessionId) ? 42 : undefined; },
            async exists(sessionId) { calls.push(["exists", sessionId]); return stored.has(sessionId); },
            async delete(sessionId) { calls.push(["delete", sessionId]); stored.delete(sessionId); },
            async deleteAllEpochs(sessionId) { calls.push(["deleteAllEpochs", sessionId]); stored.delete(sessionId); },
        };
    }

    /** Custom versioned store double that omits the optional discardSnapshot method. */
    function customVersionedStoreWithoutDiscard(backing) {
        return {
            dehydrate: (...args) => backing.dehydrate(...args),
            hydrate: (...args) => backing.hydrate(...args),
            checkpoint: (...args) => backing.checkpoint(...args),
            getSnapshotSizeBytes: (...args) => backing.getSnapshotSizeBytes(...args),
            exists: (...args) => backing.exists(...args),
            delete: (...args) => backing.delete(...args),
            deleteAllEpochs: (...args) => backing.deleteAllEpochs(...args),
            probeSnapshot: (...args) => backing.probeSnapshot(...args),
            commitSnapshot: (...args) => backing.commitSnapshot(...args),
            hydrateSnapshot: (...args) => backing.hydrateSnapshot(...args),
        };
    }

    /** Real SessionManager wired to an arbitrary store, with controllable ensureClient. */
    function managerWithStore(w, store, { failClient = false } = {}) {
        const manager = new SessionManager(undefined, store, {
            nativeSubagents: "off",
            modelProviders: new ModelProviderRegistry({ providers: [{
                id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic",
                models: [{ name: "gpt-5.6-terra" }],
            }] }),
        }, w.a.sessionStateDir);
        manager.setToolRegistry(new Map(), { staticNames: new Set() });
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
        const sdkSession = () => ({ disconnect: async () => {}, on() {}, rpc: { tools: { initializeAndValidate: async () => {} } } });
        manager.ensureClient = failClient
            ? async () => { throw new Error("SDK client init failed"); }
            : async () => ({ createSession: async () => sdkSession(), resumeSession: async () => sdkSession() });
        return manager;
    }

    it("custom legacy SessionStateStore: reused session id with a stopped first turn removes the earlier copy and turn 2 does not restore it", async () => {
        const w = twoWorkers();
        const legacyStore = customLegacyStore();
        legacyStore.stored.set(w.sessionId, "earlier-conversation");

        const manager = managerWithStore(w, legacyStore);
        const run = activity(w, {
            store: legacyStore,
            open: async (options, h) => {
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
            turn: async () => ({ type: "cancelled", content: "", events: [] }),
        });

        await run.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "new-1" } }, "runTurnV4");

        expect(await legacyStore.exists(w.sessionId)).toBe(false);
        expect(legacyStore.calls.some(([op]) => op === "delete")).toBe(true);
        // Cold worker turn 2: nothing left in store to hydrate.
        await expect(legacyStore.hydrate(w.sessionId)).rejects.toThrow("not found");
    });

    it("custom versioned store without optional discardSnapshot: reused session id with a successful stopped first turn removes the earlier snapshot (as on main)", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        fs.rmSync(w.a.sessionDir, { recursive: true, force: true });

        const storeWithoutDiscard = customVersionedStoreWithoutDiscard(w.a.store);
        const manager = managerWithStore(w, storeWithoutDiscard);
        const run = activity(w, {
            store: storeWithoutDiscard,
            open: async (options, h) => {
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
            turn: async () => ({ type: "cancelled", content: "", events: [] }),
        });

        await run.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "new-1" } }, "runTurnV4");

        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        // Cold worker turn 2 preamble finds nothing stored (does not restore earlier conversation).
        const turn2Pre = await runTurnPreamble(w.b.ctx("new-2"));
        expect(turn2Pre.kind).toBe("fresh");
    });

    it("custom versioned store without optional discardSnapshot: a replacement saved after the row read is kept when the open fails (as on main)", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        fs.rmSync(w.a.sessionDir, { recursive: true, force: true });

        const baseStore = customVersionedStoreWithoutDiscard(w.a.store);
        let probed = false;
        const storeWithoutDiscard = {
            ...baseStore,
            probeSnapshot: async (...args) => {
                const res = await baseStore.probeSnapshot(...args);
                probed = true;
                return res;
            },
        };
        const manager = managerWithStore(w, storeWithoutDiscard, { failClient: true });
        let savedReplacement = false;
        const saveReplacementAfterProbe = async () => {
            if (!probed || savedReplacement) return;
            savedReplacement = true;
            await saveTurn(w.b, w.sessionId, "new-1", "winner-replacement");
        };
        const run = activity(w, {
            store: storeWithoutDiscard,
            catalog: {
                getSession: vi.fn(async () => {
                    await saveReplacementAfterProbe();
                    return { sessionId: w.sessionId, turnHigh: 0 };
                }),
            },
            open: async (options, h) => {
                await saveReplacementAfterProbe();
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
        });

        await expect(
            run.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "new-1" } }, "runTurnV4"),
        ).rejects.toThrow("SDK client init failed");

        const after = await stored(w);
        expect(after.version).toBe(2);
        expect(after.runs("winner-replacement")).toBe(1);
    });

    it("payload without snapshot coordinates on a built-in store: reused session id with a successful stopped first turn removes the earlier snapshot (as on main)", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        fs.rmSync(w.a.sessionDir, { recursive: true, force: true });

        const manager = managerWithStore(w, w.a.store);
        const run = activity(w, {
            open: async (options, h) => {
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
            turn: async () => ({ type: "cancelled", content: "", events: [] }),
        });

        await run.h.runTurn(w.sessionId, { turnIndex: 0 }, "runTurnV4");

        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        const turn2Pre = await runTurnPreamble(w.b.ctx("new-2"));
        expect(turn2Pre.kind).toBe("fresh");
    });

    it("payload without snapshot coordinates on a built-in store: a saved winner is kept when the open fails (as on main)", async () => {
        const w = twoWorkers();
        await saveTurn(w.b, w.sessionId, "new-1", "saved-winner");

        const manager = managerWithStore(w, w.a.store, { failClient: true });
        const run = activity(w, {
            open: async (options, h) => {
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
        });

        await expect(
            run.h.runTurn(w.sessionId, { turnIndex: 0 }, "runTurnV4"),
        ).rejects.toThrow("SDK client init failed");

        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("saved-winner")).toBe(1);
    });

    it("control (passes on 58d103f5 and 6e757678): a store with conditional discard keeps a racing winner on a fresh session and after a later turn starts", async () => {
        const w = twoWorkers();
        const manager = realManager(w);

        // 1. Fresh session: preamble finds nothing stored; worker b saves v1 before worker a opens turn 0.
        const freshRun = activity(w, {
            open: async (options, h) => {
                await saveTurn(w.b, w.sessionId, "n1", "winner-turn-1");
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
            turn: async () => ({ type: "cancelled", content: "", events: [] }),
        });
        await freshRun.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "n1" } }, "runTurnV4");
        expect((await stored(w)).runs("winner-turn-1")).toBe(1);

        // 2. Stale first attempt after turn 1 started (turnHigh === 1): row check prevents discard.
        const staleRun = activity(w, {
            catalog: { getSession: vi.fn(async () => ({ sessionId: w.sessionId, turnHigh: 1 })) },
            open: async (options, h) => {
                await manager.getOrCreate(w.sessionId, { model: "fixture:gpt-5.6-terra", workingDirectory: w.root }, { ...options, lockHeld: false });
                return h.session;
            },
            turn: async () => ({ type: "cancelled", content: "", events: [] }),
        });
        await staleRun.h.runTurn(w.sessionId, { turnIndex: 0, snapshot: { turnKey: "other-first-key" } }, "runTurnV4");
        expect((await stored(w)).runs("winner-turn-1")).toBe(1);
    });
});
