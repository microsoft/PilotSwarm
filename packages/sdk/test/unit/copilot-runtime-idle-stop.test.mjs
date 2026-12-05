/**
 * Issue #331: pooled Copilot runtimes are stopped once idle, and every
 * teardown stops a session's background shells first.
 *
 * The real pool path runs (ensureClient, start, leases, idle timers); only
 * the CopilotClient methods that would reach a CLI process are mocked. The
 * tests that count milliseconds run on node:test's mock clock; processes are
 * an in-memory table (fake-process-host.mjs), so every test runs the same on
 * every platform.
 *
 * Run: node --test test/unit/copilot-runtime-idle-stop.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotClient } from "@github/copilot-sdk";
import { CopilotClient as CopilotClientV2 } from "@microsoft/copilot-sdk";
import { SessionManager } from "../../dist/session-manager.js";
import { createCopilotClient, sendCopilotPrompt, stopCopilotClient } from "../../dist/copilot-client.js";
import { registerActivities, SUMMARIZE_SESSION_TIMEOUT_MS } from "../../dist/session-proxy.js";
import { resolveCopilotClientIdleStopMs } from "../../dist/worker.js";
import { fakeProcessHost } from "../helpers/fake-process-host.mjs";

const IDLE_MS = 40;
const WORKSPACE = { schema: 1, root: "a", folder: "repo-x" };
const attach = (root = "a") => ({ root, rootPath: `/ws/${root}`, path: `/ws/${root}/repo-x`, realPath: `/ws/${root}/repo-x` });
const VISION_MODEL = { id: "vision-model", capabilities: { supports: { vision: true } } };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Let pending promise chains run, on the real event loop (the mock clock does not mock setImmediate). */
async function flush(turns = 50) {
    for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
}
/** Run `body` on the mock clock (setTimeout and Date), restored before the fixture's teardown. */
async function onMockClock(t, body) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    try {
        return await body(t.mock.timers);
    } finally {
        t.mock.timers.reset();
    }
}
/** A promise's state, read without waiting for it. */
function track(promise) {
    const state = { settled: false, value: undefined, error: undefined };
    promise.then((value) => { state.settled = true; state.value = value; }, (error) => { state.settled = true; state.error = error; });
    return state;
}
/** A shell's process table: this worker (1000), a CLI below it and a shell below that, leading its own session. */
function shellHost(shells) {
    return fakeProcessHost({
        processes: [
            { pid: 1000, ppid: 1, start: 1 },
            ...shells.flatMap(({ cli, pid, startedAt }) => [
                { pid: cli, ppid: 1000, pgid: 1000, sid: 1000, start: 2 },
                { pid, ppid: cli, start: startedAt - 100 },
            ]),
        ],
    });
}
async function waitFor(predicate, what, ms = 3000) {
    const deadline = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
        await sleep(5);
    }
}
function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

/** Mock the CLI-facing CopilotClient methods; each client gets a number in creation order. */
function mockRuntimes(t) {
    const runtimes = [];
    const log = [];
    const info = (client) => {
        let entry = runtimes.find((r) => r.client === client);
        if (!entry) {
            entry = { client, id: runtimes.length + 1, started: 0, stopped: 0, forced: 0, connected: false };
            runtimes.push(entry);
        }
        return entry;
    };
    // Each hook, when set, runs inside the mocked method; `proceed` runs the default behaviour.
    const hooks = {
        start: null, stop: null, listModels: null, deleteSession: null, createSession: null, resumeSession: null,
        list: null, cancel: null, disconnect: null,
    };
    const handles = new Map();
    const bound = new Map();
    const open = (client, kind, config, home) => {
        const tasks = new Map();
        const listeners = new Set();
        const handle = {
            tasks,
            on: (type, callback) => {
                const entry = { type, callback };
                listeners.add(entry);
                return () => { listeners.delete(entry); };
            },
            emit: (type) => { for (const entry of [...listeners]) if (entry.type === type) entry.callback({ type, data: {} }); },
            disconnect: async () => {
                log.push(`disconnect:${config.sessionId}`);
                if (hooks.disconnect) await hooks.disconnect(config.sessionId);
            },
            rpc: {
                tasks: {
                    list: async () => {
                        log.push(`list:${config.sessionId}`);
                        if (hooks.list) await hooks.list(config.sessionId);
                        return { tasks: [...tasks.values()] };
                    },
                    cancel: async ({ id }) => {
                        log.push(`cancel:${config.sessionId}:${id}`);
                        if (hooks.cancel) await hooks.cancel(config.sessionId, id);
                        tasks.delete(id);
                        return { cancelled: true };
                    },
                },
            },
        };
        log.push(`${kind}:${config.sessionId}:runtime${info(client).id}`);
        handles.set(config.sessionId, handle);
        bound.set(config.sessionId, info(client));
        mkdirSync(join(home, config.sessionId), { recursive: true });
        return handle;
    };
    // As the SDK client: a request before start() or after a stop fails.
    const connected = (entry) => {
        if (!entry.connected) throw new Error("Client not connected. Call start() first.");
    };
    let home = "";
    for (const Ctor of [CopilotClient, CopilotClientV2]) {
        t.mock.method(Ctor.prototype, "start", async function () {
            const entry = info(this);
            entry.started++;
            log.push(`start:runtime${entry.id}`);
            if (hooks.start) await hooks.start(this);
            entry.connected = true;
        });
        t.mock.method(Ctor.prototype, "stop", async function () {
            const entry = info(this);
            entry.stopped++;
            entry.connected = false;
            log.push(`stop:runtime${entry.id}`);
            if (hooks.stop) return hooks.stop(this);
            return [];
        });
        t.mock.method(Ctor.prototype, "forceStop", async function () {
            const entry = info(this);
            entry.forced++;
            entry.connected = false;
            log.push(`forceStop:runtime${entry.id}`);
        });
        t.mock.method(Ctor.prototype, "createSession", async function (config) {
            info(this);
            if (hooks.createSession) return hooks.createSession(config, () => open(this, "create", config, home));
            return open(this, "create", config, home);
        });
        t.mock.method(Ctor.prototype, "resumeSession", async function (_id, config) {
            if (hooks.resumeSession) return hooks.resumeSession(config, () => open(this, "resume", config, home));
            return open(this, "resume", config, home);
        });
        t.mock.method(Ctor.prototype, "deleteSession", async function (id) {
            const entry = info(this);
            log.push(`deleteSession:${id}:runtime${entry.id}`);
            connected(entry);
            if (hooks.deleteSession) await hooks.deleteSession();
        });
        t.mock.method(Ctor.prototype, "listModels", async function () {
            const entry = info(this);
            log.push(`listModels:runtime${entry.id}`);
            connected(entry);
            const models = hooks.listModels ? await hooks.listModels() : undefined;
            return models ?? [VISION_MODEL];
        });
    }
    return { runtimes, log, info, hooks, handles, bound, setHome: (dir) => { home = dir; } };
}

function fixture(t, workerDefaults = { copilotClientIdleStopMs: IDLE_MS }, { sessionStore = null } = {}) {
    const mocks = mockRuntimes(t);
    const home = mkdtempSync(join(tmpdir(), "ps-idle-stop-"));
    mocks.setHome(home);
    const manager = new SessionManager(undefined, sessionStore, workerDefaults, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    t.after(async () => {
        await manager.shutdown();
        rmSync(home, { recursive: true, force: true });
    });
    const runtimeOf = (sessionId) => mocks.bound.get(sessionId);
    const sequence = (sessionId) => mocks.log
        .filter((e) => e.startsWith("list:") || e.startsWith("cancel:") || e.startsWith("disconnect:"))
        .filter((e) => e.split(":")[1] === sessionId)
        .map((e) => e.split(":")[0]);
    return { manager, home, ...mocks, runtimeOf, sequence };
}

test("an unused pooled runtime stops after the idle period; the next turn starts a fresh one and resumes", async (t) => {
    const h = fixture(t);
    await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
    const first = h.runtimeOf("s1");
    assert.equal(first.started, 1);

    await sleep(IDLE_MS * 3);
    assert.equal(first.stopped, 0, "a warm session keeps its runtime running");

    await h.manager.dropWarmSession("s1");
    await waitFor(() => first.stopped === 1, "the idle stop");
    assert.equal(h.manager.clients.size, 0, "the stopped runtime left the pool before it was stopped");
    assert.equal(first.forced, 0);

    await h.manager.getOrCreate("s1", {}, { turnIndex: 1 });
    const second = h.runtimeOf("s1");
    assert.notEqual(second.client, first.client, "a fresh runtime");
    assert.equal(second.started, 1);
    assert.equal(h.log.findLast((e) => e.startsWith("resume:s1:") || e.startsWith("create:s1:")), `resume:s1:runtime${second.id}`,
        "the conversation resumes from its local state on the fresh runtime");
    await sleep(IDLE_MS * 3);
    assert.equal(second.stopped, 0);
});

test("a lease keeps an unused runtime running while listModels or a state reset runs on it", async (t) => {
    const h = fixture(t);
    await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
    const runtime = h.runtimeOf("s1");
    await h.manager.dropWarmSession("s1");

    const models = deferred();
    h.hooks.listModels = () => models.promise;
    const lookup = h.manager.getModelVisionInfo("some-model", { sessionId: "s1" });
    await waitFor(() => h.log.includes(`listModels:runtime${runtime.id}`), "listModels");
    await sleep(IDLE_MS * 3);
    assert.equal(runtime.stopped, 0, "listModels holds a lease");
    models.resolve();
    assert.equal((await lookup).known, false);
    await waitFor(() => runtime.stopped === 1, "the idle stop after the lease");

    // A reset deletes the session on its runtime under a lease too.
    await h.manager.getOrCreate("s2", {}, { turnIndex: 0 });
    const second = h.runtimeOf("s2");
    const deleted = deferred();
    h.hooks.deleteSession = () => deleted.promise;
    const reset = h.manager.resetSessionState("s2");
    await waitFor(() => h.log.includes(`deleteSession:s2:runtime${second.id}`), "deleteSession");
    await sleep(IDLE_MS * 3);
    assert.equal(second.stopped, 0, "deleteSession holds a lease");
    deleted.resolve();
    await reset;
    await waitFor(() => second.stopped === 1, "the idle stop after the reset");
});

test("a session that moves to another pool key releases the old runtime, which then stops", async (t) => {
    const h = fixture(t);
    await h.manager.getOrCreate("s1", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    const onA = h.runtimeOf("s1");
    await h.manager.getOrCreate("s1", { workspace: { ...WORKSPACE, root: "b" }, workspaceAttach: attach("b") }, { turnIndex: 1 });
    const onB = h.runtimeOf("s1");
    assert.notEqual(onB.client, onA.client, "another root is another runtime");
    await waitFor(() => onA.stopped === 1, "the old key's idle stop");
    await sleep(IDLE_MS * 3);
    assert.equal(onB.stopped, 0, "the runtime the session moved to keeps running");
});

test("a runtime shared by two sessions stops only after both leave it", async (t) => {
    const h = fixture(t);
    await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
    await h.manager.getOrCreate("s2", {}, { turnIndex: 0 });
    const runtime = h.runtimeOf("s1");
    assert.equal(h.runtimeOf("s2").client, runtime.client, "one pooled runtime per key");
    await h.manager.destroySession("s1");
    await sleep(IDLE_MS * 3);
    assert.equal(runtime.stopped, 0, "s2 still runs on it");
    await h.manager.destroySession("s2");
    await waitFor(() => runtime.stopped === 1, "the idle stop");
});

test("the idle stop is off at 0, and a caller-supplied client is never stopped for idleness", async (t) => {
    const off = fixture(t, { copilotClientIdleStopMs: 0 });
    await off.manager.getOrCreate("s1", {}, { turnIndex: 0 });
    const runtime = off.runtimeOf("s1");
    await off.manager.dropWarmSession("s1");
    await sleep(IDLE_MS * 3);
    assert.equal(runtime.stopped, 0);
    assert.equal(off.manager.clients.size, 1);

    const pinned = fixture(t);
    const supplied = createCopilotClient({ useLoggedInUser: false });
    pinned.manager.client = supplied;
    await pinned.manager.getOrCreate("s2", {}, { turnIndex: 0 });
    assert.equal(pinned.runtimeOf("s2").client, supplied);
    await pinned.manager.dropWarmSession("s2");
    await sleep(IDLE_MS * 3);
    assert.equal(pinned.info(supplied).stopped, 0, "the caller owns its lifetime");
});

test("a runtime whose stop() hangs or fails is forced to stop", async () => {
    const calls = [];
    const hung = { stop: () => new Promise(() => {}), forceStop: async () => { calls.push("hung:forceStop"); } };
    await stopCopilotClient(hung, 20, "[test]");
    const failed = { stop: async () => [new Error("detach failed")], forceStop: async () => { calls.push("failed:forceStop"); } };
    await stopCopilotClient(failed, 1000, "[test]");
    const clean = { stop: async () => [], forceStop: async () => { calls.push("clean:forceStop"); } };
    await stopCopilotClient(clean, 1000, "[test]");
    const broken = { stop: async () => { throw new Error("gone"); }, forceStop: async () => { throw new Error("also gone"); } };
    await stopCopilotClient(broken, 1000, "[test]");
    assert.deepEqual(calls, ["hung:forceStop", "failed:forceStop"]);
});

test("the grace period is waited out in full; a key taken while its runtime's stop is pending gets a fresh runtime", async (t) => {
    const h = fixture(t);
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
        await h.manager.getOrCreate("s2", { workspace: WORKSPACE, workspaceAttach: attach("b") }, { turnIndex: 0 });
        const a = h.runtimeOf("s1");
        const b = h.runtimeOf("s2");
        const releaseA = deferred();
        h.hooks.stop = (client) => (client === a.client ? releaseA.promise.then(() => []) : []);
        try {
            await h.manager.dropWarmSession("s1");
            clock.tick(IDLE_MS - 1);
            await flush();
            assert.equal(a.stopped, 0, "not before the grace period ends");
            clock.tick(1);
            await flush();
            assert.equal(a.stopped, 1, "stopped when the grace period ends");
            assert.equal(h.manager.clients.size, 1, "the runtime left the pool before its stop finished");

            // Its key is taken while the stop is still pending: a fresh runtime, never the retiring one.
            await h.manager.getOrCreate("s1", {}, { turnIndex: 1 });
            const fresh = h.runtimeOf("s1");
            assert.notEqual(fresh.client, a.client);
            assert.equal(fresh.started, 1);
            assert.equal(h.log.findLast((e) => e.startsWith("resume:s1:")), `resume:s1:runtime${fresh.id}`);

            // Another runtime falls due during that stop pass: it is stopped by the next pass, not lost.
            await h.manager.dropWarmSession("s2");
            clock.tick(IDLE_MS);
            await flush();
            assert.equal(b.stopped, 0, "stop passes do not overlap");
            releaseA.resolve();
            await flush();
            assert.equal(b.stopped, 1, "the next pass stops it");

            // A warm rebind keeps its runtime: the open holds it while the old handle goes.
            await h.manager.getOrCreate("s1", { model: "other-model" }, { turnIndex: 2 });
            assert.match(h.log.findLast((e) => e.startsWith("resume:s1:")), new RegExp(`runtime${fresh.id}$`));
            clock.tick(IDLE_MS * 3);
            await flush();
            assert.equal(fresh.stopped, 0, "the rebound session runs on it");
        } finally {
            releaseA.resolve();
        }
    });
});

test("overlapping leases on one runtime: it stops only once the last one is released", async (t) => {
    const h = fixture(t);
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
        await h.manager.getOrCreate("s2", {}, { turnIndex: 0 });
        const runtime = h.runtimeOf("s1");
        await h.manager.dropWarmSession("s1");
        await h.manager.dropWarmSession("s2");
        const answers = [];
        h.hooks.listModels = () => {
            const answer = deferred();
            answers.push(answer);
            return answer.promise;
        };
        try {
            const lookups = [
                h.manager.getModelVisionInfo("vision-model", { sessionId: "s1" }),
                h.manager.getModelVisionInfo("vision-model", { sessionId: "s2" }),
            ];
            await flush();
            assert.equal(answers.length, 2, "both lookups read the catalog on the one runtime");
            answers[0].resolve();
            await flush();
            clock.tick(IDLE_MS * 3);
            await flush();
            assert.equal(runtime.stopped, 0, "the second lookup still holds it");
            answers[1].resolve();
            await Promise.all(lookups);
            clock.tick(IDLE_MS - 1);
            await flush();
            assert.equal(runtime.stopped, 0, "the grace period starts at the last release");
            clock.tick(1);
            await flush();
            assert.equal(runtime.stopped, 1);
        } finally {
            for (const answer of answers) answer.resolve();
        }
    });
});

test("opening a session holds its runtime through the resume, an epoch reset and a hydration, and releases it when the open fails", async (t) => {
    let stored = false;
    const hydration = deferred();
    const sessionStore = {
        exists: async () => stored,
        hydrate: async (sessionId) => {
            await hydration.promise;
            mkdirSync(join(h.home, sessionId), { recursive: true });
        },
        delete: async () => {},
    };
    const h = fixture(t, undefined, { sessionStore });
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
        const runtime = h.runtimeOf("s1");
        await h.manager.dropWarmSession("s1");
        const holds = async (what) => {
            clock.tick(IDLE_MS * 3);
            await flush();
            assert.equal(runtime.stopped, 0, what);
            assert.equal(h.manager.clients.size, 1, what);
        };
        const gates = [];
        const gate = (proceed) => {
            const open = deferred();
            gates.push(open);
            return open.promise.then(proceed);
        };
        try {
            // A resume that has not answered yet; a lookup that completes meanwhile does not end the open's lease.
            h.hooks.resumeSession = (_config, proceed) => gate(proceed);
            const resumed = h.manager.getOrCreate("s1", {}, { turnIndex: 1 });
            await flush();
            await holds("the open holds its runtime while the resume runs");
            assert.equal((await h.manager.getModelVisionInfo("vision-model", { sessionId: "s1" })).known, true);
            await holds("a lookup's release leaves the open's lease");
            gates.shift().resolve();
            await resumed;
            h.hooks.resumeSession = null;
            await h.manager.dropWarmSession("s1");

            // An epoch start: the reset and the create both run under the open's lease.
            h.hooks.createSession = (_config, proceed) => gate(proceed);
            const epoch = h.manager.getOrCreate("s1", {}, { turnIndex: 2, epochStart: true, transcriptEpoch: 1 });
            await flush();
            await holds("the open holds its runtime while the epoch's create runs");
            gates.shift().resolve();
            await epoch;
            h.hooks.createSession = null;
            await h.manager.dropWarmSession("s1");

            // No local files: the open hydrates them from the store first.
            rmSync(join(h.home, "s1"), { recursive: true, force: true });
            stored = true;
            const hydrated = h.manager.getOrCreate("s1", {}, { turnIndex: 3, transcriptEpoch: 1 });
            await flush();
            await holds("the open holds its runtime while the session is hydrated");
            hydration.resolve();
            await hydrated;
            await h.manager.dropWarmSession("s1");
            stored = false;

            // An open that fails releases its lease.
            h.hooks.createSession = async () => { throw new Error("model unavailable"); };
            await assert.rejects(h.manager.getOrCreate("s2", {}, { turnIndex: 0 }), /model unavailable/);
            clock.tick(IDLE_MS - 1);
            await flush();
            assert.equal(runtime.stopped, 0);
            clock.tick(1);
            await flush();
            assert.equal(runtime.stopped, 1, "the failed open released the runtime");
        } finally {
            for (const open of gates) open.resolve();
            hydration.resolve();
        }
    });
});

test("the vision lookup uses the runtime the session runs on, also after a state reset (C-1)", async (t) => {
    const h = fixture(t, { copilotClientIdleStopMs: 0 });
    // A turn 0 that finds the session warm resets its state, and that reset forgets the session's pool key.
    await h.manager.getOrCreate("s1", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    await h.manager.getOrCreate("s1", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    const onA = h.runtimeOf("s1");
    await h.manager.dropWarmSession("s1");
    const cold = await h.manager.getModelVisionInfo("vision-model", { sessionId: "s1" });
    assert.deepEqual([cold.known, cold.vision], [true, true], "the lookup finds the session's own runtime after the reset");
    assert.equal(h.runtimes.length, 1, "no other runtime was made for the lookup");

    // An epoch start resets the state of a session that stays warm on its runtime.
    await h.manager.getOrCreate("s2", { workspace: { ...WORKSPACE, root: "b" }, workspaceAttach: attach("b") }, { turnIndex: 0 });
    await h.manager.getOrCreate("s2", { workspace: { ...WORKSPACE, root: "b" }, workspaceAttach: attach("b") },
        { turnIndex: 1, epochStart: true, transcriptEpoch: 1 });
    const onB = h.runtimeOf("s2");
    assert.notEqual(onB.client, onA.client);
    const warm = await h.manager.getModelVisionInfo("vision-model", { sessionId: "s2" });
    assert.deepEqual([warm.known, warm.vision], [true, true]);
    assert.equal(h.log.at(-1), `listModels:runtime${onB.id}`, "the catalog of the runtime the session is warm on");

    // The warm runtime wins even when the session's key is not recorded (the binding is lost, not the session).
    h.manager.sessionClientKeys.delete("s2");
    const unrecorded = await h.manager.getModelVisionInfo("vision-model", { sessionId: "s2" });
    assert.deepEqual([unrecorded.known, unrecorded.vision], [true, true]);
    assert.equal(h.runtimes.length, 2, "no runtime was made for the lookup");
});

test("a state reset after an idle stop deletes no session on a runtime that never started (C-2)", async (t) => {
    const h = fixture(t);
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
        const runtime = h.runtimeOf("s1");
        await h.manager.dropWarmSession("s1");
        clock.tick(IDLE_MS);
        await flush();
        assert.equal(runtime.stopped, 1);
        await h.manager.resetSessionState("s1");
        assert.equal(h.log.some((e) => e.startsWith("deleteSession:s1:")), false, "no delete on a runtime that holds no session");
        assert.equal(h.runtimes.length, 1, "no runtime was started for the reset");
        assert.equal(existsSync(join(h.manager.getSessionStateDir(), "s1")), false, "the files go regardless");
    });
});

test("an idle period beyond a timer's limit never stops a runtime early (C-3)", async (t) => {
    const warnings = [];
    const onWarning = (warning) => warnings.push(warning.name);
    process.on("warning", onWarning);
    t.after(() => process.off("warning", onWarning));
    for (const idleMs of [2 ** 31, 2 ** 31 - 1]) {
        const h = fixture(t, { copilotClientIdleStopMs: idleMs });
        await h.manager.getOrCreate("s1", {}, { turnIndex: 0 });
        const runtime = h.runtimeOf("s1");
        await h.manager.dropWarmSession("s1");
        await sleep(IDLE_MS * 3);
        assert.equal(runtime.stopped, 0, `idle ${idleMs} ms`);
        assert.equal(h.manager.clients.size, 1, `idle ${idleMs} ms`);
    }
    assert.equal(warnings.includes("TimeoutOverflowWarning"), false);
});

test("the idle period setting takes only a whole number of milliseconds; anything else warns and uses the default (C-3)", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const DEFAULT = 30_000;
    for (const junk of ["30s", "1e3", "3e+06", "-1", "abc", "0x10", "1.5", -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        const before = warn.mock.callCount();
        assert.equal(resolveCopilotClientIdleStopMs(undefined, junk), DEFAULT, `env ${String(junk)}`);
        assert.equal(warn.mock.callCount(), before + 1, `env ${String(junk)} warns`);
        assert.equal(resolveCopilotClientIdleStopMs(junk, undefined), DEFAULT, `option ${String(junk)}`);
    }
    const before = warn.mock.callCount();
    assert.equal(resolveCopilotClientIdleStopMs(undefined, "45000"), 45_000);
    assert.equal(resolveCopilotClientIdleStopMs(undefined, " 7 "), 7);
    assert.equal(resolveCopilotClientIdleStopMs(undefined, "0"), 0, "0 turns the stop off");
    assert.equal(resolveCopilotClientIdleStopMs(0, "45000"), 0, "the option wins over the environment");
    assert.equal(resolveCopilotClientIdleStopMs(12_000, undefined), 12_000);
    assert.equal(resolveCopilotClientIdleStopMs(undefined, undefined), DEFAULT);
    assert.equal(resolveCopilotClientIdleStopMs(undefined, ""), DEFAULT);
    assert.equal(warn.mock.callCount(), before, "valid values do not warn");
});

test("every teardown of a session without a workspace stops its background shells before the disconnect; a shutdown kills them after the stop", async (t) => {
    const h = fixture(t);
    const warmWithShell = async (id) => {
        await h.manager.getOrCreate(id, {}, { turnIndex: 0 });
        h.handles.get(id).tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running" });
    };
    const runs = {
        destroy: (id) => h.manager.destroySession(id),
        dehydrate: (id) => h.manager.dehydrate(id, "idle"),
        invalidate: (id) => h.manager.invalidateWarmSession(id),
        evict: async () => { await sleep(5); return h.manager.sweepIdleSessions(1); },
        reset: (id) => h.manager.getOrCreate(id, {}, { turnIndex: 0 }),
        epoch: (id) => h.manager.getOrCreate(id, {}, { turnIndex: 1, epochStart: true, transcriptEpoch: 1 }),
        rebind: (id) => h.manager.getOrCreate(id, { model: "other-model" }, { turnIndex: 1 }),
    };
    for (const [name, run] of Object.entries(runs)) {
        const id = `plain-${name}`;
        await warmWithShell(id);
        await run(id);
        assert.deepEqual(h.sequence(id), ["list", "cancel", "list", "disconnect"], name);
    }

    await warmWithShell("plain-shutdown");
    // A process table stands in for the shell (below a CLI below this worker), so the kill after the stop is observed.
    const startedAt = Date.now();
    const host = shellHost([{ cli: 900, pid: 500, startedAt }]);
    h.manager.sessions.get("plain-shutdown").processHost = host;
    h.handles.get("plain-shutdown").tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running", pid: 500, startedAt: new Date(startedAt).toISOString() });
    let killsAtStop;
    h.hooks.stop = () => { killsAtStop ??= [...host.kills]; return []; };
    await h.manager.shutdown();
    assert.deepEqual(h.sequence("plain-shutdown"), ["list"], "shutdown only lists the shells before the runtime stops");
    assert.deepEqual(killsAtStop, [], "nothing ends a shell (or the turn running it) before CopilotClient.stop");
    const stopAt = h.log.findIndex((e) => e.startsWith("stop:"));
    assert.ok(h.log.indexOf("list:plain-shutdown") < stopAt, "the shells are listed before the runtime stops");
    assert.deepEqual(host.kills, [500], "the shell is killed after the stop");
});

test("an eviction sweep tears sessions down side by side, and one deadline bounds a hung cancel or disconnect (SF-6)", async (t) => {
    const h = fixture(t, { copilotClientIdleStopMs: 0 });
    // WORKSPACE_RELEASE_DEADLINE_MS in session-manager.ts.
    const DEADLINE_MS = 20_000;
    const hang = new Promise(() => {});
    h.hooks.list = (id) => (id === "hung-list" ? hang : undefined);
    h.hooks.disconnect = (id) => (id === "hung-disconnect" ? hang : undefined);
    await onMockClock(t, async (clock) => {
        // The healthy session is swept last: one at a time, it would wait for both hung ones.
        for (const id of ["hung-list", "hung-disconnect", "healthy"]) {
            await h.manager.getOrCreate(id, {}, { turnIndex: 0 });
            h.handles.get(id).tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running" });
        }
        clock.tick(1);
        const sweep = track(h.manager.sweepIdleSessions(1));
        await flush();
        assert.equal(h.manager.sessions.has("healthy"), false, "the healthy session is torn down while the others hang");
        assert.deepEqual(h.sequence("healthy"), ["list", "cancel", "list", "disconnect"]);
        assert.deepEqual(h.sequence("hung-disconnect"), ["list", "cancel", "list", "disconnect"]);
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(sweep.settled, false, "a hung session is waited for until the deadline");
        clock.tick(1);
        await flush();
        assert.equal(sweep.settled, true, "the cancel and the disconnect share one deadline");
        assert.equal(sweep.error, undefined);
        assert.deepEqual([...h.manager.sessions.keys()], [], "every session was dropped");
    });
});

test("#385 (review C11): a workflow tool session's disconnect and the kill at its handle's close share one deadline", async (t) => {
    const h = fixture(t);
    // WORKSPACE_RELEASE_DEADLINE_MS in session-manager.ts.
    const DEADLINE_MS = 20_000;
    await onMockClock(t, async (clock) => {
        const start = Date.now();
        let deadline;
        // The close's kill runs before destroy() returns, here until just before the deadline; the disconnect never answers.
        const managed = {
            cancelBackgroundTasks: async () => 0,
            destroy: (opts) => {
                deadline = opts?.deadline;
                clock.tick(DEADLINE_MS - 1);
                return new Promise(() => {});
            },
        };
        const teardown = track(h.manager.tearDownWorkflowToolSession("workflow-tools", managed, "node-a", { pending: 0, generation: -1 }));
        await flush();
        assert.equal(deadline, start + DEADLINE_MS, "the close's kill gets the teardown's deadline");
        assert.equal(teardown.settled, false);
        clock.tick(1);
        await flush();
        assert.equal(teardown.settled, true, "the wait ends at that deadline, not one budget after the kill");
        assert.match(String(teardown.error?.message), /workflow disconnect did not finish within 20000 ms/);
    });
});

test("#385 (review C12-1): a workspace release after the runtime exited runs the shell kill and the disconnect on one deadline", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    const s = await listedShellFixture(t, { config: { workspace: WORKSPACE, workspaceAttach: attach("a") } });
    s.die();
    s.fire();
    assert.equal(s.managed.runtimeLost, true);
    // WORKSPACE_RELEASE_DEADLINE_MS in session-manager.ts.
    const DEADLINE_MS = 20_000;
    await onMockClock(t, async (clock) => {
        const start = Date.now();
        let deadline;
        // The kill runs until just before the deadline; the disconnect never answers.
        s.managed.killShellsOfLostRuntime = (opts) => {
            deadline = opts?.deadline;
            clock.tick(DEADLINE_MS - 1);
            return { tracked: 0, ended: 0 };
        };
        let destroyDeadline;
        s.managed.destroy = (opts) => {
            destroyDeadline = opts?.deadline;
            return new Promise(() => {});
        };
        const release = track(s.h.manager.releaseWorkspace(s.id, { reason: "test", workerNodeId: "w" }));
        await flush();
        assert.equal(deadline, start + DEADLINE_MS, "the kill gets the release's deadline");
        assert.equal(destroyDeadline, start + DEADLINE_MS, "the disconnect gets the same deadline");
        assert.equal(s.h.manager.sessions.has(s.id), true, "the release still waits");
        clock.tick(1);
        await flush();
        assert.equal(s.h.manager.sessions.has(s.id), false, "the wait ends at that deadline, not one budget after the kill");
        assert.equal(release.settled, true);
        assert.match(String(release.value?.detail), /task cancel and disconnect did not finish within 20000 ms/);
    });
});

test("a worker shutdown kills each runtime's shells once that runtime has stopped, not after every runtime has (SF-7)", async (t) => {
    const h = fixture(t);
    const startedAt = Date.now();
    const host = shellHost([{ cli: 900, pid: 500, startedAt }, { cli: 901, pid: 501, startedAt }]);
    const shells = { s1: 500, s2: 501 };
    await h.manager.getOrCreate("s1", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    await h.manager.getOrCreate("s2", { workspace: { ...WORKSPACE, root: "b" }, workspaceAttach: attach("b") }, { turnIndex: 0 });
    assert.notEqual(h.runtimeOf("s1").client, h.runtimeOf("s2").client);
    for (const [id, pid] of Object.entries(shells)) {
        h.manager.sessions.get(id).processHost = host;
        h.handles.get(id).tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running", pid, startedAt: new Date(startedAt).toISOString() });
    }
    const releaseA = deferred();
    const a = h.runtimeOf("s1").client;
    h.hooks.stop = (client) => (client === a ? releaseA.promise.then(() => []) : []);
    let shutdown;
    try {
        shutdown = h.manager.shutdown();
        await waitFor(() => host.kills.includes(501), "the kill of the shell on the runtime that stopped");
        assert.equal(host.kills.includes(500), false, "the other runtime has not stopped yet");
    } finally {
        releaseA.resolve();
    }
    await shutdown;
    assert.deepEqual(host.kills.sort(), [500, 501]);
});

test("a runtime that exits takes its session's shells with it: those listed while it ran are killed at the exit, with no request to the dead runtime (#385)", async (t) => {
    const h = fixture(t);
    await h.manager.getOrCreate("lost", {}, { turnIndex: 0 });
    const managed = h.manager.sessions.get("lost");
    const handle = h.handles.get("lost");
    const client = h.runtimeOf("lost").client;
    // A shell below the CLI, leading its own session, and a daemon it started that left the shell's tree.
    const startedAt = Date.now();
    const host = shellHost([{ cli: 900, pid: 500, startedAt }]);
    host.add({ pid: 600, ppid: 1, pgid: 600, sid: 500, start: startedAt });
    managed.processHost = host;
    let exited = null;
    const exitListeners = new Set();
    managed.bindRuntimeWatch({
        bound: true,
        exit: () => exited,
        onExit(listener) { exitListeners.add(listener); return () => { exitListeners.delete(listener); }; },
    });
    handle.tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running", pid: 500, startedAt: new Date(startedAt).toISOString() });
    handle.emit("session.background_tasks_changed");
    await waitFor(() => h.sequence("lost").includes("list"), "the shell listing");
    await flush();
    const snapshots = host.snapshots;
    handle.emit("session.background_tasks_changed");
    await waitFor(() => h.sequence("lost").filter((e) => e === "list").length === 2, "the second listing");
    await flush();
    assert.equal(host.snapshots, snapshots, "a shell already bound is not looked up in the process table again");

    // The runtime dies: the CLI is gone, the shell is re-parented, and every request to the runtime fails.
    host.remove(900);
    host.table.get(500).ppid = 1;
    h.hooks.list = () => { throw new Error("Connection is closed."); };
    exited = { pid: 900, code: null, signal: "SIGKILL", requested: false, duringStartup: false };
    for (const listener of [...exitListeners]) listener(exited);
    assert.deepEqual(host.kills.sort(), [500, 600], "the shell, then the daemon left in its session, are killed at the exit itself");
    const listsBefore = h.sequence("lost").filter((e) => e === "list").length;
    h.manager._onRuntimeLost(client, exited);
    assert.deepEqual(host.kills.sort(), [500, 600], "the manager hearing of the loss kills nothing more");

    await h.manager.invalidateWarmSession("lost");
    assert.equal(h.sequence("lost").filter((e) => e === "list").length, listsBefore, "the teardown sends the dead runtime no task list");
    assert.equal(h.manager.sessions.has("lost"), false);
});

/** Issue 385: CopilotRuntimeMonitor.watch replaced by one watch per client, whose runtime exit the test fires. */
function fakeRuntimeWatches(manager) {
    const watches = new Map();
    manager.runtimeMonitor.watch = (client) => {
        if (!watches.has(client)) {
            let exited = null;
            const listeners = new Set();
            watches.set(client, {
                bound: true,
                exit: () => exited,
                onExit(listener) {
                    if (exited) { listener(exited); return () => {}; }
                    listeners.add(listener);
                    return () => { listeners.delete(listener); };
                },
                fire(fields = {}) {
                    exited = { pid: 900, code: null, signal: "SIGKILL", requested: false, duringStartup: false, ...fields };
                    for (const listener of [...listeners]) listener(exited);
                    listeners.clear();
                    return exited;
                },
            });
        }
        return watches.get(client);
    };
    return (client) => watches.get(client);
}

/**
 * Issue 385: a warm session on a watched runtime whose CLI (`cli`) runs one listed shell (`pid`, leading its own
 * session) and a daemon (`pid + 100`) that the shell started and that left its tree. `die()` ends the CLI: the shell is
 * re-parented and every request to the runtime fails. `fire()` then reports the exit.
 */
async function listedShellFixture(t, { id = "s", config = {}, pid = 500, cli = 900, h = fixture(t) } = {}) {
    const watchOf = h.watchOf ?? (h.watchOf = fakeRuntimeWatches(h.manager));
    const startedAt = Date.now();
    const host = shellHost([{ cli, pid, startedAt }]);
    host.add({ pid: pid + 100, ppid: 1, pgid: pid + 100, sid: pid, start: startedAt });
    await h.manager.getOrCreate(id, config, { turnIndex: 0 });
    const managed = h.manager.sessions.get(id);
    managed.processHost = host;
    const handle = h.handles.get(id);
    handle.tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running", pid, startedAt: new Date(startedAt).toISOString() });
    await relist(h, id);
    assert.equal(managed.listedShells().length, 1, `${id}'s shell is listed`);
    const client = h.runtimeOf(id).client;
    return {
        h, id, host, managed, handle, client, startedAt,
        shellAndDaemon: [pid, pid + 100],
        die: () => {
            host.remove(cli);
            for (const info of host.table.values()) if (info.ppid === cli) info.ppid = 1;
            h.hooks.list = () => { throw new Error("Connection is closed."); };
            h.hooks.cancel = () => { throw new Error("Connection is closed."); };
        },
        fire: (fields) => watchOf(client).fire(fields),
        lists: () => h.sequence(id).filter((e) => e === "list").length,
    };
}
/** Issue 385: the CLI reports a shell change; wait for the session's listing to finish. */
async function relist(h, id) {
    const lists = h.sequence(id).filter((e) => e === "list").length;
    h.handles.get(id).emit("session.background_tasks_changed");
    await waitFor(() => h.sequence(id).filter((e) => e === "list").length > lists, `${id}'s shell listing`);
    await flush();
}

test("#385: shells still running when last listed, and the daemons left in their sessions, end at the exit; a shell that ended before that listing does not take its daemon along", async (t) => {
    const s = await listedShellFixture(t);
    // A second shell starts a daemon and ends before the last listing: only shells still running are known.
    const startedAt = Date.now();
    s.host.add({ pid: 510, ppid: 900, start: startedAt - 100 });
    s.host.add({ pid: 610, ppid: 1, pgid: 610, sid: 510, start: startedAt });
    s.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 510, startedAt: new Date(startedAt).toISOString() });
    await relist(s.h, s.id);
    s.host.remove(510);
    await relist(s.h, s.id);
    assert.deepEqual(s.managed.listedShells().map((shell) => shell.pid), [500]);

    s.die();
    s.fire();
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon, "the listed shell and its session");
    assert.ok(s.host.table.has(610), "the daemon of a shell that ended before the last listing is out of reach");
});

test("#385 (review T3a): a shell list answered after the runtime exited binds nothing, and the exit reports it", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    const held = deferred();
    s.h.hooks.list = () => held.promise;
    const startedAt = Date.now();
    s.host.add({ pid: 520, ppid: 900, start: startedAt - 100 });
    s.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 520, startedAt: new Date(startedAt).toISOString() });
    s.handle.emit("session.background_tasks_changed");
    await waitFor(() => s.lists() === 2, "the listing in flight");

    s.die();
    s.fire();
    held.resolve();
    await flush();
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon, "the shells listed while the runtime ran end at the exit");
    assert.deepEqual(s.managed.listedShells(), [], "the late list binds nothing");
    assert.ok(s.host.table.has(520), "a shell first listed after the exit is not bound or killed");
    const traces = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes(`session=${s.id} `));
    assert.equal(traces.length, 1, "the exit is traced once for the session, as a warning: its last list had not finished");

    await s.h.manager.invalidateWarmSession(s.id);
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon, "the teardown kills nothing new");
});

test("#385 (review SF-1): a teardown whose cancel fails as the runtime dies still ends the shells, at the exit or from the listed ones", async (t) => {
    const teardowns = {
        invalidate: (s) => s.h.manager.invalidateWarmSession(s.id),
        release: (s) => s.h.manager.releaseWorkspace(s.id, { reason: "test", workerNodeId: "w" }),
        shutdown: (s) => s.h.manager.shutdown(),
    };
    const config = { workspace: WORKSPACE, workspaceAttach: attach("a") };
    for (const [name, teardown] of Object.entries(teardowns)) {
        // The connection closes first: the cancel (or the shutdown's list) fails before the process's exit is heard.
        const before = await listedShellFixture(t, { id: `${name}-before`, config });
        before.die();
        await teardown(before);
        assert.equal(before.h.manager.sessions.has(before.id), false, `${name}: the handle is dropped`);
        if (name !== "shutdown") {
            assert.deepEqual(before.host.kills, [], `${name}: nothing is killed while the runtime may still run`);
            before.fire();
        }
        assert.deepEqual(before.host.kills.sort(), before.shellAndDaemon, `${name}: connection closed, then exit`);

        // The exit is heard first: the teardown sends the dead runtime nothing.
        const after = await listedShellFixture(t, { id: `${name}-after`, config });
        after.die();
        after.fire();
        after.h.manager._onRuntimeLost(after.client, after.h.watchOf(after.client).exit());
        const lists = after.lists();
        await teardown(after);
        assert.equal(after.lists(), lists, `${name}: no task list after the exit`);
        assert.deepEqual(after.host.kills.sort(), after.shellAndDaemon, `${name}: exit, then teardown`);
    }
});

test("#385 (review SF-3): a shell whose kill at the exit could not be checked stays listed, and the next teardown ends it", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    s.die();
    const snapshot = s.host.snapshot;
    s.host.snapshot = () => undefined;
    s.fire();
    assert.deepEqual(s.host.kills, [], "the process table could not be read");
    assert.equal(s.managed.listedShells().length, 1, "the shell stays listed");
    assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes(`session=${s.id} `)), "the exit warns of the unconfirmed shell");

    s.host.snapshot = snapshot;
    await s.h.manager.invalidateWarmSession(s.id);
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon);
});

test("#385 (review SF-4): an exit ends the shells of every session on that runtime only, and one session's failed kill does not stop the others", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const h = fixture(t);
    const a1 = await listedShellFixture(t, { h, id: "a1", pid: 500, cli: 900 });
    const a2 = await listedShellFixture(t, { h, id: "a2", pid: 501, cli: 900 });
    const b1 = await listedShellFixture(t, { h, id: "b1", pid: 502, cli: 902, config: { workspace: WORKSPACE, workspaceAttach: attach("a") } });
    assert.equal(a1.client, a2.client);
    assert.notEqual(a1.client, b1.client);
    const snapshot = a1.host.snapshot;
    a1.host.snapshot = () => { throw new Error("ps failed"); };
    a1.die();
    a2.die();
    a1.fire();
    assert.deepEqual(a2.host.kills.sort(), a2.shellAndDaemon, "the other session on the runtime");
    assert.deepEqual(b1.host.kills, [], "a session on another runtime");
    assert.deepEqual(a1.host.kills, []);
    assert.equal(a1.managed.listedShells().length, 1, "a kill that threw keeps the shell for the next teardown");
    // Review V-5: the thrown kill is reported once, with its error.
    const traces = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("session=a1 "));
    assert.equal(traces.length, 1);
    assert.match(traces[0], /Copilot runtime exited: background shells not ended: ps failed; 1 listed shell\(s\) kept for the next teardown/);

    a1.host.snapshot = snapshot;
    await h.manager.invalidateWarmSession("a1");
    assert.deepEqual(a1.host.kills.sort(), a1.shellAndDaemon);
});

test("#385 (review SF-2): listings coalesce, a failed one is retried, and they stop with the handle or on Windows", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    const held = deferred();
    let failNext = true;
    s.h.hooks.list = async () => {
        await held.promise;
        if (failNext) {
            failNext = false;
            throw new Error("list failed");
        }
    };
    for (let i = 0; i < 3; i++) s.handle.emit("session.background_tasks_changed");
    await waitFor(() => s.lists() === 2, "one listing in flight");
    held.resolve();
    await waitFor(() => s.lists() === 3, "one more listing for the changes heard meanwhile");
    await flush();
    assert.equal(s.lists(), 3, "three changes during a listing cost one more listing");
    s.die();
    s.fire();
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon);
    assert.equal(warn.mock.calls.filter((call) => String(call.arguments[0]).includes(`session=${s.id} `)).length, 0,
        "the retried listing succeeded, so the exit's report is not marked stale");
    assert.equal(s.managed.killShellsOfLostRuntime().tracked, 0, "a second kill finds nothing left");

    const d = await listedShellFixture(t, { id: "d" });
    await d.h.manager.destroySession(d.id);
    const lists = d.lists();
    d.handle.emit("session.background_tasks_changed");
    await flush();
    assert.equal(d.lists(), lists, "a destroyed handle lists nothing");

    const win = await listedShellFixture(t, { id: "win" });
    win.managed.processHost = fakeProcessHost({ platform: "win32" });
    const winLists = win.lists();
    win.handle.emit("session.background_tasks_changed");
    await flush();
    assert.equal(win.lists(), winLists, "shells are not listed on Windows");
});

test("#385 (review C-1): a shell bound before it took its own session is scoped by a later listing, a few times at most; a reused pid binds anew", async (t) => {
    const s = await listedShellFixture(t);
    const startedAt = Date.now();
    // Two shells still in the CLI's session when first listed: no scope yet.
    s.host.add({ pid: 530, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
    s.host.add({ pid: 531, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
    for (const pid of [530, 531]) {
        s.handle.tasks.set(`shell-${pid}`, { id: `shell-${pid}`, type: "shell", status: "running", pid, startedAt: new Date(startedAt).toISOString() });
    }
    const shell = (pid) => s.managed.listedShells().find((one) => one.pid === pid);
    await relist(s.h, s.id);
    assert.equal(shell(530).scope, undefined);
    assert.ok(shell(530).identity);

    // 530 calls setsid; 531 never does.
    Object.assign(s.host.table.get(530), { pgid: 530, sid: 530 });
    await relist(s.h, s.id);
    assert.equal(shell(530).scope?.id, 530);
    await relist(s.h, s.id);
    assert.equal(shell(531).scopeTries, 2);
    const snapshots = s.host.snapshots;
    await relist(s.h, s.id);
    assert.equal(s.host.snapshots, snapshots, "no more tries");

    // 531 ends and its pid runs a new shell.
    const later = startedAt + 5_000;
    s.host.remove(531);
    s.host.add({ pid: 531, ppid: 900, start: later - 100 });
    s.handle.tasks.set("shell-531", { id: "shell-531", type: "shell", status: "running", pid: 531, startedAt: new Date(later).toISOString() });
    await relist(s.h, s.id);
    assert.equal(shell(531).identity.start, later - 100, "the new process is bound");
    assert.equal(shell(531).scope?.id, 531);
    assert.equal(shell(531).scopeTries, undefined);
});

test("#385 (review V-4): a scope try is spent also when the process table cannot be read, so the tries stay bounded", async (t) => {
    const s = await listedShellFixture(t);
    const startedAt = Date.now();
    // A shell still in the CLI's session when listed: bound without a scope.
    s.host.add({ pid: 531, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
    s.handle.tasks.set("shell-531", { id: "shell-531", type: "shell", status: "running", pid: 531, startedAt: new Date(startedAt).toISOString() });
    const shell = () => s.managed.listedShells().find((one) => one.pid === 531);
    await relist(s.h, s.id);
    assert.ok(shell().identity);
    assert.equal(shell().scope, undefined);

    let reads = 0;
    s.host.snapshot = () => { reads++; return undefined; };
    for (let i = 0; i < 4; i++) await relist(s.h, s.id);
    assert.equal(reads, 2, "one table read per try, and no read once the tries are spent");
    assert.equal(shell().scopeTries, 2);
    assert.equal(shell().identity.start, startedAt - 100, "the binding is kept");
});

test("#385 (review V-12): a later listing takes a shell's scope only while its pid runs the process bound first", async (t) => {
    const s = await listedShellFixture(t);
    const startedAt = Date.now();
    s.host.add({ pid: 530, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
    s.handle.tasks.set("shell-530", { id: "shell-530", type: "shell", status: "running", pid: 530, startedAt: new Date(startedAt).toISOString() });
    const shell = () => s.managed.listedShells().find((one) => one.pid === 530);
    await relist(s.h, s.id);
    assert.equal(shell().identity.start, startedAt - 100);
    assert.equal(shell().scope, undefined);

    // The shell ends and its pid runs another process: below the CLI, leading its own session, and started within the
    // task's start-time slack, so only its exact start tells it apart. The task list still reports the same start.
    s.host.remove(530);
    s.host.add({ pid: 530, ppid: 900, pgid: 530, sid: 530, start: startedAt - 50 });
    await relist(s.h, s.id);
    assert.equal(shell().identity.start, startedAt - 100, "the first binding is kept");
    assert.equal(shell().scope, undefined, "the other process's session is not taken as the shell's");
    assert.equal(shell().scopeTries, 1);
});

test("#385 (review V-12): a teardown whose cancel the running runtime confirmed leaves no listed shell for a later exit", async (t) => {
    const info = t.mock.method(console, "info", () => {});
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    await s.h.manager.invalidateWarmSession(s.id);
    assert.ok(s.h.sequence(s.id).includes("cancel"), "the running runtime cancelled the shell");
    assert.deepEqual(s.managed.listedShells(), [], "a confirmed cancel clears the shells listed");

    s.die();
    s.fire();
    const traces = [...info.mock.calls, ...warn.mock.calls].map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime"));
    assert.deepEqual(traces, [], "the dropped handle no longer watches the exit");
});

test("#385 (review V-1): a teardown's task list answered after the runtime exited binds and cancels nothing; the shells listed while it ran are ended instead", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    const held = deferred();
    s.h.hooks.list = (id) => (id === s.id ? held.promise : undefined);
    const teardown = s.h.manager.invalidateWarmSession(s.id);
    await waitFor(() => s.lists() === 2, "the teardown's task list in flight");

    // The exit cannot read the process table, so the shell stays listed for this teardown.
    s.die();
    const snapshot = s.host.snapshot;
    s.host.snapshot = () => undefined;
    s.fire();
    s.host.snapshot = snapshot;
    assert.deepEqual(s.host.kills, []);
    assert.equal(s.managed.listedShells().length, 1);
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime exited"));
    assert.equal(exits.length, 1);
    assert.match(exits[0], /1 unconfirmed \(kept for the next teardown\)/);

    // The late answer names a pid that another process now runs, live and bindable.
    s.host.add({ pid: 520, ppid: 1, start: s.startedAt - 50 });
    s.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 520, startedAt: new Date(s.startedAt).toISOString() });
    held.resolve();
    await teardown;
    assert.equal(s.h.sequence(s.id).includes("cancel"), false, "no cancel is sent from the late answer");
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon, "the shell and daemon listed while the runtime ran are killed");
    assert.ok(s.host.table.has(520), "the pid named after the exit is neither bound nor killed");
    assert.deepEqual(s.managed.listedShells(), []);
});

test("#385 (review V-9): a worker shutdown's shell list answered after the runtime exited binds nothing; the shutdown kills the shells listed while it ran", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    const held = deferred();
    s.h.hooks.list = (id) => (id === s.id ? held.promise : undefined);
    const shutdown = s.h.manager.shutdown();
    await waitFor(() => s.lists() === 2, "the shutdown's shell list in flight");

    s.die();
    const snapshot = s.host.snapshot;
    s.host.snapshot = () => undefined;
    s.fire();
    s.host.snapshot = snapshot;
    assert.deepEqual(s.host.kills, []);
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime exited"));
    assert.equal(exits.length, 1);
    assert.match(exits[0], /1 unconfirmed \(the shutdown's kill tries only those its own list found\)/, "review F-3: not reported as never retried");

    s.host.add({ pid: 520, ppid: 1, start: s.startedAt - 50 });
    s.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 520, startedAt: new Date(s.startedAt).toISOString() });
    held.resolve();
    await shutdown;
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon, "the shutdown falls back to the shells listed while the runtime ran");
    assert.ok(s.host.table.has(520), "the pid named after the exit is neither bound nor killed");
});

test("#385 (review C4-1, C6-1, C7-1): a child the exit's kill could not signal during a worker shutdown's stop is killed by the shutdown's own kill, however that list bound the shell again", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    for (const atShutdown of ["bound", "unbound", "rebound"]) {
        const s = await listedShellFixture(t, { id: atShutdown });
        const startedAt = Date.now();
        // A shell still in the CLI's session: bound without a scope, so only its tree reaches its child.
        s.host.add({ pid: 531, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
        s.host.add({ pid: 532, ppid: 531, pgid: 1000, sid: 1000, start: startedAt });
        s.handle.tasks.set("shell-531", { id: "shell-531", type: "shell", status: "running", pid: 531, startedAt: new Date(startedAt).toISOString() });
        await relist(s.h, s.id);

        // Review C6-1: the shutdown's own list still finds the shell running, but its table read misses the shell's
        // row. Or it reads another start for the shell's pid; the child the handle kept is still checked by its own start.
        const snapshot = s.host.snapshot;
        if (atShutdown === "unbound") s.host.unknown.add(531);
        if (atShutdown === "rebound") {
            s.host.snapshot = () => {
                const rows = snapshot();
                rows.get(531).start = startedAt - 50;
                return rows;
            };
        }
        const list = s.managed.listBackgroundShells.bind(s.managed);
        let listedAtShutdown;
        let listDeadline;
        s.managed.listBackgroundShells = async (...args) => {
            listDeadline = args[1]?.deadline;
            return (listedAtShutdown = await list(...args));
        };
        // The shutdown lists the shells, then the stop ends the runtime. Its exit kills the shell but cannot read the
        // child, which is then re-parented, out of the shell's tree.
        let afterExit;
        s.h.hooks.stop = () => {
            s.host.unknown.delete(531);
            s.host.snapshot = snapshot;
            s.die();
            s.host.unknownReads.add(532);
            s.fire({ requested: true });
            afterExit = { shell: s.host.table.has(531), child: s.host.table.has(532) };
            s.host.table.get(532).ppid = 1;
            s.host.unknownReads.delete(532);
            return [];
        };
        const lists = s.lists();
        const before = Date.now();
        await s.h.manager.shutdown();
        const label = `${atShutdown} at the shutdown's list`;
        // #456: the list's own table read has the deadline the shutdown gives the list (5 s).
        assert.ok(listDeadline >= before + 5_000 && listDeadline <= Date.now() + 5_000, `${label}: the list has the shutdown's deadline`);
        const expectedStart = { bound: startedAt - 100, unbound: undefined, rebound: startedAt - 50 }[atShutdown];
        assert.ok(listedAtShutdown?.some((shell) => shell.pid === 531), `${label}: the shell is listed`);
        assert.equal(listedAtShutdown.find((shell) => shell.pid === 531).identity?.start, expectedStart, label);
        assert.deepEqual(afterExit, { shell: false, child: true }, `${label}: the exit killed the shell and left its child`);
        assert.equal(s.lists(), lists + 1, `${label}: the shutdown's own list ran before the stop`);
        assert.ok(s.host.kills.includes(532), `${label}: the shutdown kills the child its handle kept`);
        assert.equal(s.host.table.has(532), false, label);
    }
});

test("#385 (review C7-1): a shell the worker shutdown's list could not bind again is killed by the identity its handle verified earlier, but its earlier scope is not signalled", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    const s = await listedShellFixture(t);
    assert.ok(s.managed.listedShells()[0].scope, "the shell was bound with its scope");
    // The shutdown's list misses the shell's row. No exit is heard during the stop, so only the shutdown's kill runs.
    s.host.unknown.add(500);
    s.h.hooks.stop = () => {
        s.host.unknown.delete(500);
        return [];
    };
    await s.h.manager.shutdown();
    assert.deepEqual(s.host.kills, [500], "the shell is killed by its earlier identity");
    assert.ok(s.host.table.has(600), "the daemon in the scope that list did not bind again is not signalled");
});

test("#385 (review C11-1): an exit heard during a worker shutdown's stop does not leave that shutdown a shell its list bound to another process or without its scope", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    for (const atShutdown of ["unbound", "rebound"]) {
        const s = await listedShellFixture(t, { id: atShutdown });
        assert.ok(s.managed.listedShells()[0].scope, `${atShutdown}: the shell was bound with its scope`);
        // The shutdown's list misses the shell's row, or reads another start for its pid: its kill would not signal
        // the shell's scope.
        const snapshot = s.host.snapshot;
        if (atShutdown === "unbound") s.host.unknown.add(500);
        if (atShutdown === "rebound") {
            s.host.snapshot = (...args) => {
                const rows = snapshot(...args);
                rows.get(500).start -= 50;
                return rows;
            };
        }
        const list = s.managed.listBackgroundShells.bind(s.managed);
        let listedAtShutdown;
        s.managed.listBackgroundShells = async (...args) => (listedAtShutdown = await list(...args));
        // The stop ends the runtime while the process table cannot be read in full.
        let atExit;
        s.h.hooks.stop = () => {
            s.host.unknown.delete(500);
            s.host.snapshot = snapshot;
            s.host.add({ pid: 555, ppid: 1, start: 5 });
            s.host.unknown.add(555);
            s.die();
            s.fire({ requested: true });
            atExit = [...s.host.kills].sort();
            s.host.unknown.delete(555);
            return [];
        };
        await s.h.manager.shutdown();
        const atList = listedAtShutdown?.find((shell) => shell.pid === 500);
        assert.ok(atList, `${atShutdown}: the shutdown's list found the shell`);
        assert.equal(atList.identity?.start, { unbound: undefined, rebound: s.startedAt - 150 }[atShutdown], `${atShutdown}: how that list bound it`);
        assert.deepEqual(atExit, s.shellAndDaemon, `${atShutdown}: the exit kills the shell and its scope as far as the table shows`);
        assert.equal(s.host.table.has(600), false, `${atShutdown}: the daemon does not survive`);
    }
});

test("#385 (review C12-2): an exit heard during a worker shutdown's stop on a partial table leaves that shutdown a shell without a scope only when its list bound the same process or none", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    for (const atShutdown of ["bound", "unbound", "rebound"]) {
        const s = await listedShellFixture(t, { id: atShutdown });
        const startedAt = Date.now();
        // A shell still in the CLI's session: bound without a scope, so only its process identity decides.
        s.host.add({ pid: 531, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
        s.host.add({ pid: 532, ppid: 531, pgid: 1000, sid: 1000, start: startedAt });
        s.handle.tasks.set("shell-531", { id: "shell-531", type: "shell", status: "running", pid: 531, startedAt: new Date(startedAt).toISOString() });
        await relist(s.h, s.id);
        const kept = s.managed.listedShells().find((shell) => shell.pid === 531);
        assert.equal(kept?.scope, undefined, "the shell has no scope");
        assert.equal(kept?.identity?.start, startedAt - 100);

        // The shutdown's list reads the shell, misses its row, or reads another start for its pid.
        const snapshot = s.host.snapshot;
        if (atShutdown === "unbound") s.host.unknown.add(531);
        if (atShutdown === "rebound") {
            s.host.snapshot = (...args) => {
                const rows = snapshot(...args);
                rows.get(531).start = startedAt - 50;
                return rows;
            };
        }
        const list = s.managed.listBackgroundShells.bind(s.managed);
        let listedAtShutdown;
        s.managed.listBackgroundShells = async (...args) => (listedAtShutdown = await list(...args));
        // The stop ends the runtime while the process table cannot be read in full.
        let afterExit;
        s.h.hooks.stop = () => {
            s.host.unknown.delete(531);
            s.host.snapshot = snapshot;
            s.host.add({ pid: 555, ppid: 1, start: 5 });
            s.host.unknown.add(555);
            s.die();
            s.fire({ requested: true });
            afterExit = { shell: s.host.table.has(531), child: s.host.table.has(532) };
            s.host.unknown.delete(555);
            return [];
        };
        await s.h.manager.shutdown();
        const label = `${atShutdown} at the shutdown's list`;
        const atList = listedAtShutdown?.find((shell) => shell.pid === 531);
        assert.ok(atList, `${label}: the shell is listed`);
        assert.equal(atList.identity?.start, { bound: startedAt - 100, unbound: undefined, rebound: startedAt - 50 }[atShutdown], label);
        const deferred = atShutdown !== "rebound";
        assert.deepEqual(afterExit, { shell: deferred, child: deferred },
            deferred ? `${label}: the exit leaves the shell to the shutdown's kill` : `${label}: the exit kills the shell as far as the table shows`);
        assert.equal(s.host.table.has(531), false, `${label}: the shell does not survive`);
        assert.equal(s.host.table.has(532), false, `${label}: its child does not survive`);
    }
});

test("#385 (PR review), #453: an exit heard after a worker shutdown's kill is the handle's last kill, and does not sweep a scope whose leader it did not see", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    const s = await listedShellFixture(t);
    // The shutdown's kill ends the shell, which leads its session, but leaves the daemon in it (review C7-1), and its
    // stop returns before the exit. The exit does not find the leader, so its id may now lead another session (#453):
    // the daemon stays, and the shell is unconfirmed.
    s.host.unknown.add(500);
    s.h.hooks.stop = () => {
        s.host.unknown.delete(500);
        return [];
    };
    await s.h.manager.shutdown();
    assert.deepEqual(s.host.kills, [500]);
    s.host.add({ pid: 555, ppid: 1, start: 5 });
    s.host.unknown.add(555);
    s.die();
    s.fire({ requested: true });
    assert.deepEqual(s.host.kills, [500], "the exit signals nothing: the shell is gone, and its scope's leader was not seen");
    assert.ok(s.host.table.has(600), "the daemon in a scope whose leader the exit did not see is left");
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime stopped"));
    assert.equal(exits.length, 1);
    assert.match(exits[0], /ended 0 of 1 listed background shell\(s\), 1 unconfirmed \(not retried\)$/);
});

test("#385 (review C5-1): a worker shutdown whose own list no longer has a shell does not bring back its kept scope", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    const s = await listedShellFixture(t);
    // The shell ends before the shutdown and leaves its daemon; no listing has run since, so the handle still keeps it.
    s.host.remove(500);
    s.handle.tasks.delete("shell-1");
    // The exit heard during the stop cannot read the daemon, so it keeps the shell unconfirmed.
    let keptAtExit;
    s.h.hooks.stop = () => {
        s.die();
        s.host.unknownReads.add(600);
        s.fire({ requested: true });
        keptAtExit = s.managed.listedShells().map((shell) => shell.pid);
        s.host.unknownReads.delete(600);
        return [];
    };
    const lists = s.lists();
    await s.h.manager.shutdown();
    assert.deepEqual(keptAtExit, [500], "the exit kept the shell");
    assert.equal(s.lists(), lists + 1, "the shutdown's own list ran, and found no shell");
    assert.deepEqual(s.host.kills, []);
    assert.ok(s.host.table.has(600), "the daemon of a shell that ended before the shutdown's list is out of reach");
});

test("#385 (review C10-1): an exit heard during a worker shutdown's stop leaves that shutdown only the shells its list found, and kills a shell listed after it on a partial table", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(console, "info", () => {});
    const s = await listedShellFixture(t);
    // During the stop, the CLI reports a new shell, which the session lists and binds; then the runtime exits while
    // the process table cannot be read in full.
    let listedDuringStop;
    let atExit;
    s.h.hooks.stop = async () => {
        s.host.add({ pid: 540, ppid: 900, start: s.startedAt - 100 });
        s.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 540, startedAt: new Date(s.startedAt).toISOString() });
        await relist(s.h, s.id);
        listedDuringStop = s.managed.listedShells().map((shell) => shell.pid).sort();
        s.host.add({ pid: 555, ppid: 1, start: 5 });
        s.host.unknown.add(555);
        s.die();
        s.fire({ requested: true });
        atExit = [...s.host.kills];
        s.host.unknown.delete(555);
        return [];
    };
    await s.h.manager.shutdown();
    assert.deepEqual(listedDuringStop, [500, 540], "the new shell is listed");
    assert.deepEqual(atExit, [540], "the shutdown's kill does not try the new shell, so the exit kills it as far as the table shows");
    assert.deepEqual(s.host.kills.sort(), [500, 540, 600], "the shutdown's kill ends the shell its list found");
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime stopped"));
    assert.equal(exits.length, 1);
    assert.match(exits[0], /ended 1 of 2 listed background shell\(s\), 2 unconfirmed \(the shutdown's kill tries only those its own list found\); 1 not signalled: the process table could not be read in full \(the shutdown's kill tries them\)$/);
});

test("#385 (review C10-2): closing a handle whose exit left it the shells starts no process read after its teardown's deadline", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    s.host.add({ pid: 555, ppid: 1, start: 5 });
    s.die();
    // The teardown's cancel fails, so it kills nothing. The exit is heard on a partial table, so it leaves the shell to
    // the handle's close, and the teardown's deadline has passed by then.
    const destroy = s.managed.destroy.bind(s.managed);
    const reads = [];
    s.managed.destroy = (...args) => {
        s.host.unknown.add(555);
        s.fire();
        s.host.unknown.delete(555);
        assert.deepEqual(s.host.kills, [], "the exit left the shell to the handle");
        s.host.setClock(Date.now() + 60_000);
        const { read, snapshot } = s.host;
        s.host.read = (...a) => { reads.push("read"); return read(...a); };
        s.host.snapshot = (...a) => { reads.push("snapshot"); return snapshot(...a); };
        return destroy(...args);
    };
    await s.h.manager.invalidateWarmSession(s.id, { destroyDeadlineMs: 5_000 });
    assert.deepEqual(reads, [], "nothing is read after the deadline");
    assert.deepEqual(s.host.kills, []);
    const closing = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("after its Copilot runtime exited"));
    assert.equal(closing.length, 1);
    assert.match(closing[0], /ended 0 of 1 listed background shell\(s\), 1 unconfirmed \(not retried\)$/);
});

test("#385 (review V-3): an exit after the handle was dropped warns once of a shell it could not confirm, and nothing retries it", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    s.die();
    await s.h.manager.invalidateWarmSession(s.id);
    assert.equal(s.h.manager.sessions.has(s.id), false);
    s.host.unknownReads.add(500);
    s.fire();
    assert.deepEqual(s.host.kills, [], "the shell could not be read");
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime exited"));
    assert.equal(exits.length, 1);
    assert.match(exits[0], /ended 0 of 1 listed background shell\(s\), 1 unconfirmed \(not retried\)/);
    assert.equal(exits[0].includes("kept for the next teardown"), false);

    // The session's next handle runs on a fresh runtime; its teardown does not reach the former handle's shell.
    s.host.unknownReads.delete(500);
    s.h.manager._onRuntimeLost(s.client, s.h.watchOf(s.client).exit());
    s.h.hooks.list = null;
    s.h.hooks.cancel = null;
    await s.h.manager.getOrCreate(s.id, {}, { turnIndex: 1 });
    assert.notEqual(s.h.runtimeOf(s.id).client, s.client);
    await s.h.manager.invalidateWarmSession(s.id);
    assert.deepEqual(s.host.kills, []);
    assert.ok(s.host.table.has(500));
});

test("#385 (review V-2): a process table with an unreadable row still binds a new shell; the exit waits for a full table, and the last kill signals what it can read", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    const startedAt = Date.now();
    s.host.add({ pid: 555, ppid: 1, start: 5 });
    s.host.unknown.add(555);
    s.host.add({ pid: 540, ppid: 900, start: startedAt - 100 });
    s.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 540, startedAt: new Date(startedAt).toISOString() });
    await relist(s.h, s.id);
    const shell = s.managed.listedShells().find((one) => one.pid === 540);
    assert.equal(shell.identity?.start, startedAt - 100);
    assert.equal(shell.scope?.id, 540);

    // PR review: the row left out could be a shell's child, lost once the shell is killed and it is re-parented.
    s.die();
    s.fire();
    assert.deepEqual(s.host.kills, [], "the teardown follows, so the exit signals nothing on a partial table");
    assert.deepEqual(s.managed.listedShells().map((one) => one.pid).sort(), [500, 540]);
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime exited"));
    assert.equal(exits.length, 1);
    assert.match(exits[0],
        /ended 0 of 2 listed background shell\(s\), 2 unconfirmed \(kept for the next teardown\); 2 not signalled: the process table could not be read in full/);

    // The teardown is the last kill: it kills what the table still shows, and warns of what it cannot confirm.
    await s.h.manager.invalidateWarmSession(s.id);
    assert.deepEqual(s.host.kills.sort(), [500, 540, 600], "every readable target is killed");
    const last = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("after its Copilot runtime exited"));
    assert.equal(last.length, 1);
    assert.match(last[0], /ended 2 of 2 listed background shell\(s\), 2 unconfirmed \(not retried\)$/);
});

test("#385 (PR review): when the exit is heard during a teardown that ran no kill after it, closing the handle kills the shells it left", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    s.host.add({ pid: 555, ppid: 1, start: 5 });
    // The teardown's cancel fails while the runtime may still run, so it kills nothing. The exit is heard after that,
    // before the handle closes, while the table is partial.
    s.die();
    const destroy = s.managed.destroy.bind(s.managed);
    let atExit;
    s.managed.destroy = (...args) => {
        s.host.unknown.add(555);
        s.fire();
        atExit = [...s.host.kills];
        s.host.unknown.delete(555);
        return destroy(...args);
    };
    await s.h.manager.invalidateWarmSession(s.id);
    assert.deepEqual(atExit, [], "the exit left the shell to the handle");
    assert.deepEqual(s.host.kills.sort(), s.shellAndDaemon, "closing the handle killed it");
    assert.deepEqual(s.managed.listedShells(), []);
    const traces = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes(`session=${s.id} `));
    assert.ok(traces.some((line) => /Copilot runtime exited: .*1 unconfirmed \(kept for the next teardown\); 1 not signalled/.test(line)));

    // Closing the handle is the last kill: it signals what a partial table shows, and what it cannot confirm is not retried.
    const u = await listedShellFixture(t, { id: "u" });
    u.host.add({ pid: 555, ppid: 1, start: 5 });
    u.host.unknown.add(555);
    u.die();
    const destroyU = u.managed.destroy.bind(u.managed);
    u.managed.destroy = (...args) => { u.fire(); return destroyU(...args); };
    await u.h.manager.invalidateWarmSession(u.id);
    assert.deepEqual(u.host.kills.sort(), u.shellAndDaemon, "the handle's close signals what the table shows");
    const closing = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes("session=u ") && line.includes("after its Copilot runtime exited"));
    assert.equal(closing.length, 1);
    assert.match(closing[0], /1 unconfirmed \(not retried\)$/);
});

test("#385 (PR review): a child the exit's kill could not signal stays listed with its shell, and the teardown kills it by its identity once the shell is gone", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const s = await listedShellFixture(t);
    const startedAt = Date.now();
    // A shell still in the CLI's session: bound without a scope, so only its tree reaches its child.
    s.host.add({ pid: 531, ppid: 900, pgid: 1000, sid: 1000, start: startedAt - 100 });
    s.host.add({ pid: 532, ppid: 531, pgid: 1000, sid: 1000, start: startedAt });
    s.handle.tasks.set("shell-531", { id: "shell-531", type: "shell", status: "running", pid: 531, startedAt: new Date(startedAt).toISOString() });
    await relist(s.h, s.id);
    const shell = () => s.managed.listedShells().find((one) => one.pid === 531);
    assert.ok(shell().identity);
    assert.equal(shell().scope, undefined);

    // The exit kills the shell but cannot read its child.
    s.die();
    s.host.unknownReads.add(532);
    s.fire();
    assert.ok(s.host.kills.includes(531), "the shell is killed");
    assert.ok(s.host.table.has(532), "its child is left");
    assert.deepEqual(shell().pending, [{ pid: 532, start: startedAt }], "the child is kept with its shell");
    const exits = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${s.id} `) && line.includes("Copilot runtime exited"));
    assert.equal(exits.length, 1);
    assert.match(exits[0], /1 unconfirmed \(kept for the next teardown\)/);

    // The child is re-parented once its shell is gone, out of any tree the teardown could walk from the shell.
    s.host.table.get(532).ppid = 1;
    s.host.unknownReads.delete(532);
    await s.h.manager.invalidateWarmSession(s.id);
    assert.ok(s.host.kills.includes(532), "the teardown kills the kept child by its identity");
    assert.equal(s.host.table.has(532), false);
    assert.deepEqual(s.managed.listedShells(), [], "the teardown confirmed it");
});

test("#385 (PR review): a teardown's kill of a lost runtime's shells starts no process read after the teardown's deadline", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    /** The exit's own kill cannot read the process table, so the shells stay for the teardown. */
    const lose = (s) => {
        s.die();
        const snapshot = s.host.snapshot;
        s.host.snapshot = () => undefined;
        s.fire();
        s.host.snapshot = snapshot;
        assert.deepEqual(s.host.kills, []);
    };
    /** The first process read runs past the teardown's deadline, as a `ps` that used its whole timeout would. */
    const slowReads = (s) => {
        const reads = [];
        const read = s.host.read;
        s.host.read = (pid, deadline) => { reads.push(pid); s.host.setClock(Date.now() + 60_000); return read(pid, deadline); };
        return reads;
    };

    // The runtime was lost before the teardown.
    const s = await listedShellFixture(t);
    lose(s);
    const reads = slowReads(s);
    await s.h.manager.invalidateWarmSession(s.id);
    assert.deepEqual(reads, [500], "only the shell is read, by the read that spends the deadline; its scope is not");
    assert.deepEqual(s.host.kills, []);

    // The runtime is lost while the teardown's cancel runs: its fallback kill has the same deadline.
    const f = await listedShellFixture(t, { id: "f" });
    const held = deferred();
    f.h.hooks.list = (id) => (id === f.id ? held.promise : undefined);
    const teardown = f.h.manager.invalidateWarmSession(f.id);
    await waitFor(() => f.lists() === 2, "the teardown's task list in flight");
    lose(f);
    const fallbackReads = slowReads(f);
    held.resolve();
    await teardown;
    assert.deepEqual(fallbackReads, [500]);
    assert.deepEqual(f.host.kills, []);

    // A cancel that spent the teardown's whole deadline leaves its fallback kill nothing to read.
    const g = await listedShellFixture(t, { id: "g" });
    const stuck = deferred();
    g.h.hooks.list = (id) => (id === g.id ? stuck.promise : undefined);
    const spent = g.h.manager.invalidateWarmSession(g.id);
    await waitFor(() => g.lists() === 2, "the teardown's task list in flight");
    lose(g);
    const spentReads = slowReads(g);
    g.host.setClock(Date.now() + 60_000);
    stuck.resolve();
    await spent;
    assert.deepEqual(spentReads, []);
    assert.deepEqual(g.host.kills, []);
    const unconfirmed = warn.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes("after its Copilot runtime exited") && /1 unconfirmed \(not retried\)/.test(line));
    assert.equal(unconfirmed.length, 3, "each teardown reports the shell it could not confirm");
});

test("#385 (review V-5, V-10, F-4): the exit report warns of unbound shells, marks a failed listing stale, and tells an empty listing from none", async (t) => {
    const info = t.mock.method(console, "info", () => {});
    const warn = t.mock.method(console, "warn", () => {});
    const exitTraces = (mock, id) => mock.mock.calls.map((call) => String(call.arguments[0]))
        .filter((line) => line.includes(`session=${id} `) && /Copilot runtime (exited|stopped)/.test(line));

    // One shell ends; another is listed with no start time, so nothing could be bound to it, and it keeps running.
    const clean = await listedShellFixture(t, { id: "clean" });
    clean.host.add({ pid: 540, ppid: 900, start: clean.startedAt - 100 });
    clean.handle.tasks.set("shell-2", { id: "shell-2", type: "shell", status: "running", pid: 540 });
    await relist(clean.h, clean.id);
    clean.die();
    clean.fire();
    assert.deepEqual(clean.host.kills.sort(), clean.shellAndDaemon);
    assert.equal(clean.host.table.has(540), true);
    assert.equal(exitTraces(info, clean.id).length, 0);
    assert.equal(exitTraces(warn, clean.id).length, 1);
    assert.match(exitTraces(warn, clean.id)[0], /Copilot runtime exited: ended 1 of 2 listed background shell\(s\), 1 unbound \(not signalled\)$/);

    // The last listing failed: a shell started since may be missing.
    const stale = await listedShellFixture(t, { id: "stale" });
    stale.h.hooks.list = () => { throw new Error("list failed"); };
    stale.handle.emit("session.background_tasks_changed");
    await waitFor(() => stale.lists() === 2, "the failed listing");
    await flush();
    stale.die();
    stale.fire();
    assert.deepEqual(stale.host.kills.sort(), stale.shellAndDaemon, "the shells of the last good listing");
    assert.equal(exitTraces(warn, stale.id).length, 1);
    assert.match(exitTraces(warn, stale.id)[0], /ended 1 of 1 listed background shell\(s\); the last shell list had failed or not finished/);

    // A listing found no shell running.
    const empty = await listedShellFixture(t, { id: "empty" });
    empty.handle.tasks.delete("shell-1");
    await relist(empty.h, empty.id);
    assert.deepEqual(empty.managed.listedShells(), []);
    empty.die();
    empty.fire();
    assert.equal(exitTraces(warn, empty.id).length, 0);
    assert.deepEqual(exitTraces(info, empty.id).map((line) => line.replace(/^.* Copilot/, "Copilot")),
        ["Copilot runtime exited: no background shell was running at its last shell listing"]);

    // No listing finished while the runtime ran; a requested stop of such a runtime reports nothing.
    for (const requested of [false, true]) {
        const h = fixture(t);
        const watchOf = fakeRuntimeWatches(h.manager);
        const id = requested ? "never-stopped" : "never";
        await h.manager.getOrCreate(id, {}, { turnIndex: 0 });
        watchOf(h.runtimeOf(id).client).fire({ requested });
        assert.equal(exitTraces(warn, id).length, 0);
        assert.deepEqual(exitTraces(info, id).map((line) => line.replace(/^.* Copilot/, "Copilot")),
            requested ? [] : ["Copilot runtime exited: no shell listing finished while it ran"]);
    }
});

test("a one-shot prompt that never goes idle times out, aborts, and rejects", async () => {
    const listeners = new Map();
    let aborted = 0;
    const session = {
        on: (event, fn) => { listeners.set(event, fn); },
        send: async () => {},
        abort: async () => { aborted++; },
    };
    await assert.rejects(sendCopilotPrompt(session, "title?", 20), /timed out/);
    assert.equal(aborted, 1);

    const answering = {
        on: (event, fn) => { listeners.set(event, fn); },
        send: async () => {
            listeners.get("assistant.message")({ data: { content: "  A Title  " } });
            listeners.get("session.idle")({});
        },
        abort: async () => { aborted++; },
    };
    assert.equal(await sendCopilotPrompt(answering, "title?", 1000), "A Title");
    assert.equal(aborted, 1, "no abort without a timeout");
});

/** The summarizeSession activity on mocked runtimes, with the default provider given. */
function summarizeFixture(t) {
    const mocks = mockRuntimes(t);
    const titles = [];
    const catalog = {
        getSession: async (id) => ({ sessionId: id, title: "", isSystem: false, titleLocked: false }),
        getSessionEvents: async () => [{ eventType: "user.message", data: { content: "Plan the retained-marker migration" } }],
        updateSessionTitleIfUnlocked: async (_id, title) => { titles.push(title); return true; },
    };
    const summarizeWith = (provider) => {
        const handlers = new Map();
        registerActivities({ registerActivity: (name, fn) => handlers.set(name, fn) }, { resolveDefaultProvider: () => provider }, null, undefined, catalog);
        return (id) => handlers.get("summarizeSession")({ traceInfo() {}, traceWarn() {} }, { sessionId: id });
    };
    const provider = { modelName: "m", sdkProvider: { type: "openai", baseUrl: "https://example.invalid/v1", apiKey: "k" } };
    return { mocks, titles, summarizeWith, summarize: summarizeWith(provider) };
}

test("summarizeSession stops its one-shot runtime on success, failure and the early return", async (t) => {
    const { mocks, titles, summarizeWith, summarize } = summarizeFixture(t);

    // No provider and no token: the early return still stops the runtime.
    assert.equal(await summarizeWith(undefined)("s0"), "");
    assert.equal(mocks.runtimes.at(-1).stopped, 1);

    // createSession fails: the fallback title is written and the runtime stopped.
    mocks.hooks.createSession = async () => { throw new Error("model unavailable"); };
    assert.equal(await summarize("s1"), "Plan the retained-marker");
    assert.equal(mocks.runtimes.at(-1).stopped, 1);

    // A title from the model: the runtime is stopped too.
    const listeners = new Map();
    mocks.hooks.createSession = async () => ({
        on: (event, fn) => { listeners.set(event, fn); },
        send: async () => {
            listeners.get("assistant.message")({ data: { content: "Retained Marker Migration Plan" } });
            listeners.get("session.idle")({});
        },
        abort: async () => {},
    });
    assert.equal(await summarize("s2"), "Retained Marker Migration Plan");
    assert.equal(mocks.runtimes.at(-1).stopped, 1);
    assert.equal(mocks.runtimes.length, 3, "one runtime per activity");
    assert.deepEqual(titles, ["Plan the retained-marker", "Retained Marker Migration Plan"]);
});

test("summarizeSession's one budget covers the runtime start, the session create and the prompt; past it the runtime is forced to stop (SF-8, SF-14)", async (t) => {
    const { mocks, titles, summarize } = summarizeFixture(t);
    const never = () => new Promise(() => {});
    const late = [];
    /** Run one summary on the mock clock; it must settle exactly at the budget. */
    const timesOut = async (clock, id, beforeMs = 0) => {
        const run = track(summarize(id));
        await flush();
        if (beforeMs > 0) {
            clock.tick(beforeMs);
            await flush();
        }
        clock.tick(SUMMARIZE_SESSION_TIMEOUT_MS - beforeMs - 1);
        await flush();
        assert.equal(run.settled, false, `${id}: still within the budget`);
        clock.tick(1);
        await flush();
        assert.equal(run.settled, true, `${id}: settled at the budget`);
        assert.equal(run.error, undefined);
        assert.equal(run.value, "Plan the retained-marker", `${id}: the fallback title`);
        const runtime = mocks.runtimes.at(-1);
        assert.deepEqual([runtime.forced, runtime.stopped], [1, 0], `${id}: forced to stop, not stopped gracefully`);
    };
    await onMockClock(t, async (clock) => {
        try {
            // The runtime never starts: no session is created.
            let creates = 0;
            mocks.hooks.start = never;
            mocks.hooks.createSession = () => { creates++; return never(); };
            await timesOut(clock, "pending-start");
            assert.equal(creates, 0);

            // The session create never answers; one that answers late is not used.
            mocks.hooks.start = null;
            const created = deferred();
            late.push(created);
            mocks.hooks.createSession = () => created.promise;
            await timesOut(clock, "pending-create");
            let used = 0;
            created.resolve({ on() {}, send: async () => { used++; }, abort: async () => { used++; } });
            await flush();
            assert.equal(used, 0, "no prompt and no abort on a session created after the budget");

            // The prompt never goes idle: it is aborted once.
            let aborted = 0;
            mocks.hooks.createSession = async () => ({ on() {}, send: async () => {}, abort: async () => { aborted++; } });
            await timesOut(clock, "pending-prompt");
            assert.equal(aborted, 1);

            // A slow start spends part of the budget: the create gets only what is left.
            mocks.hooks.start = () => new Promise((resolve) => setTimeout(resolve, SUMMARIZE_SESSION_TIMEOUT_MS / 2));
            creates = 0;
            mocks.hooks.createSession = () => { creates++; return never(); };
            await timesOut(clock, "slow-start", SUMMARIZE_SESSION_TIMEOUT_MS / 2);
            assert.equal(creates, 1);
        } finally {
            for (const created of late) created.resolve(undefined);
        }
    });
    assert.equal(titles.length, 4);
});

