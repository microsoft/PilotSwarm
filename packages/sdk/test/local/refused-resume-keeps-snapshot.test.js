/**
 * Issue 520: a refused resume keeps the session's stored snapshot (guard only).
 *
 * Rule (docs/botdocs/issue-520/design-spec.md):
 *   - on the pre-open refused-resume path of the versioned snapshot protocol, the lossy replay starts only after
 *     the store recovery's probe answered "nothing stored". A failed recovery probe or download, or a non-typed
 *     second open failure, throws one constant sentence (with the original error in `cause` and details in trace),
 *     so the orchestration takes the bounded generic retry path and the stored snapshot stays intact.
 *   - the three typed second-open errors (PackageToolBindingError, BoundAgentPackageUnavailableError, and
 *     SessionLockAcquireTimeoutError) pass through to runTurn's outer catch unchanged.
 *   - the first-turn reset and the explicit reset stay unchanged (both delete the stored snapshot as on main).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import {
    BoundAgentPackageUnavailableError,
    PackageToolBindingError,
    SessionLockAcquireTimeoutError,
    SessionManager,
} from "../../src/session-manager.ts";
import { isAuthFailureError, isCopilotConnectionClosedError } from "../../src/orchestration/utils.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { runTurnCommit, runTurnPreamble } from "../../src/session-lifecycle.ts";
import { writeTurnSentinel } from "../../src/snapshot-protocol.ts";
import { SESSION_STATE_MISSING_PREFIX } from "../../src/types.ts";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

const GUARD_MESSAGE =
    "Could not resume this session from its stored snapshot; the stored snapshot was kept and this turn was not run.";

const roots = [];
afterAll(() => {
    for (const root of roots.splice(0)) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

/** Two workers: each has its own session folder root; both use one snapshot store. */
function twoWorkers(customSessionId) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-refused-resume-"));
    roots.push(root);
    const sessionId = customSessionId ?? `rr-${randomUUID()}`;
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
 * the session. `store` replaces the activity's snapshot store (a store that fails one call).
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

/** Asserts that none of the orchestration's thrown-error text classifiers matches `message`. */
function expectGenericRetryClassification(message) {
    expect(message).not.toContain(SESSION_STATE_MISSING_PREFIX);
    expect(isAuthFailureError(message)).toBe(false);
    expect(isCopilotConnectionClosedError(message)).toBe(false);
}

const refused = (w) => new Error(`Session not found: ${w.sessionId}`);
const missingState = (w) => new Error(
    `${SESSION_STATE_MISSING_PREFIX} turn 1 expected resumable Copilot session state for ${w.sessionId}, ` +
    "but none was found in memory, on disk, or in the session store.");

describe("issue 520: a refused resume with a stored snapshot fails the attempt and keeps the snapshot", () => {
    /** Worker a saved turn 1 as version 1. */
    async function savedSession(customSessionId) {
        const w = twoWorkers(customSessionId);
        await saveTurn(w.a, w.sessionId, "t1", "turn-1");
        return { w, manager: realManager(w) };
    }

    it("a resume refused twice fails the attempt with the fixed guard message and keeps the stored snapshot", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);
        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe(`Session not found: ${w.sessionId}`);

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
            turn: async () => {
                if (fs.existsSync(w.a.sessionDir)) fs.appendFileSync(path.join(w.a.sessionDir, "events.jsonl"), '{"m":"turn-2"}\n');
                return { type: "completed", content: "did turn-2", events: [] };
            },
        });

        await run.runTurn2().catch(() => {});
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
    ])("%s fails the attempt with the fixed guard message and keeps the stored snapshot", async (_name, method, nth, message) => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            store: failingStore(w.a.store, method, nth, message),
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);
        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe(message);

        expect(run.opens).toEqual([1]);
        expect(run.lossyHandoffs()).toEqual([]);
        const after = await stored(w);
        expect(after.version).toBe(1);
        expect(after.runs("turn-1")).toBe(1);
    });

    it("a second open whose cause carries SESSION_STATE_MISSING_PREFIX throws a message without the prefix and keeps the snapshot", async () => {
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

        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toContain(SESSION_STATE_MISSING_PREFIX);
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("the thrown message matches no orchestration classifier when the stored version is 401, and keeps its cause", async () => {
        const { w, manager } = await savedSession();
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
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe(`Session not found: ${w.sessionId}`);
    });

    it("classifier isolation: a session id containing 401 does not trigger auth classification", async () => {
        const { w, manager } = await savedSession("session-401");
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe("Session not found: session-401");
        expect((await stored(w)).version).toBe(1);
    });

    it("classifier isolation: a second open failing with Connection is closed does not enter the transport retry loop", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                throw run.opens.length === 1 ? refused(w) : new Error("Connection is closed");
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe("Connection is closed");
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("classifier isolation: a second open failing with 401 text does not trigger auth classification", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                throw run.opens.length === 1 ? refused(w) : new Error("HTTP 401 from backend");
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe("HTTP 401 from backend");
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("classifier isolation: a recovery probe failing with unauthorized does not trigger auth classification", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            store: failingStore(w.a.store, "probeSnapshot", 2, "storage probe unauthorized"),
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe("storage probe unauthorized");
        expect(run.opens).toEqual([1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("classifier isolation: a recovery download failing with Connection is closed does not enter the transport retry loop", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            store: failingStore(w.a.store, "hydrateSnapshot", 1, "Connection is closed"),
            open: async (options, h) => {
                if (options?.turnIndex !== 0) throw refused(w);
                await openAsFirstTurn(manager, w);
                return h.session;
            },
        });

        const failure = await run.runTurn2().then(() => null, (error) => error);

        expect(failure).toBeInstanceOf(Error);
        expectGenericRetryClassification(failure.message);
        expect(failure.message).toBe(GUARD_MESSAGE);
        expect(failure.cause?.message).toBe("Connection is closed");
        expect(run.opens).toEqual([1]);
        expect((await stored(w)).version).toBe(1);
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

        const result = await run.runTurn2();

        expect(result.type).toBe("error");
        expect(result.retryable).toBe(false);
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("a second open that fails with a bound agent package unavailable error keeps its type: the turn is not retried", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                throw run.opens.length === 1
                    ? refused(w)
                    : new BoundAgentPackageUnavailableError("fixture-pkg", "package disabled");
            },
        });

        const result = await run.runTurn2();

        expect(result.type).toBe("error");
        expect(result.retryable).toBe(false);
        expect(result.message).toContain("package disabled");
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });

    it("a second open that fails with a session lock timeout keeps its type and records session_lock_timeout", async () => {
        const { w, manager } = await savedSession();
        const run = activity(w, {
            open: async (options, h) => {
                if (options?.turnIndex === 0) {
                    await openAsFirstTurn(manager, w);
                    return h.session;
                }
                throw run.opens.length === 1
                    ? refused(w)
                    : new SessionLockAcquireTimeoutError(w.sessionId, "getOrCreate", 5000);
            },
        });

        const result = await run.runTurn2();

        expect(result.type).toBe("error");
        expect(result.message).toContain("lock");
        expect(run.h.recordedEvents.some(
            (e) => e.eventType === "session.error" && e.data?.errorType === "session_lock_timeout",
        )).toBe(true);
        expect(run.opens).toEqual([1, 1]);
        expect((await stored(w)).version).toBe(1);
    });
});

describe("issue 520: controls — unchanged main paths", () => {
    it("control: a successful second open after store recovery runs the turn and commits the next version", async () => {
        const { w } = await (async () => {
            const w = twoWorkers();
            await saveTurn(w.a, w.sessionId, "t1", "turn-1");
            return { w };
        })();
        const run = activity(w, {
            open: async (_options, h) => {
                if (run.opens.length === 1) throw refused(w);
                return h.session;
            },
            turn: async () => {
                fs.appendFileSync(path.join(w.a.sessionDir, "events.jsonl"), '{"m":"turn-2"}\n');
                return { type: "completed", content: "did turn-2", events: [] };
            },
        });

        const result = await run.runTurn2();

        expect(result.type).toBe("completed");
        expect(run.opens).toEqual([1, 1]);
        expect(run.lossyHandoffs()).toEqual([]);
        const after = await stored(w);
        expect(after.version).toBe(2);
        expect(after.runs("turn-1")).toBe(1);
        expect(after.runs("turn-2")).toBe(1);
    });

    it("control: nothing stored — the lossy replay still runs", async () => {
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

    it("control: a first-turn open still resets and deletes the stored snapshot as on main", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "old-1", "old-turn");
        const manager = realManager(w);

        await openAsFirstTurn(manager, w);

        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
    });

    it("control: the explicit reset still deletes the stored snapshot", async () => {
        const w = twoWorkers();
        await saveTurn(w.a, w.sessionId, "t1", "turn-1");
        const manager = realManager(w);

        await manager.resetSessionState(w.sessionId);

        expect((await w.a.store.probeSnapshot(w.sessionId)).exists).toBe(false);
        expect(fs.existsSync(w.a.sessionDir)).toBe(false);
    });
});
