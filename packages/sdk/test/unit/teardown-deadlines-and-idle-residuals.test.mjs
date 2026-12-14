/**
 * Issue #396: every teardown bounds cancel + disconnect under one shared
 * deadline, cold state resets create no unused client, and cold vision
 * lookups for workspace sessions do not start a throwaway runtime.
 *
 * Run: node --test test/unit/teardown-deadlines-and-idle-residuals.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotClient } from "@github/copilot-sdk";
import { CopilotClient as CopilotClientV2 } from "@microsoft/copilot-sdk";
import { SessionManager } from "../../dist/session-manager.js";
import { ModelProviderRegistry } from "../../dist/model-providers.js";

const IDLE_MS = 40;
const DEADLINE_MS = 20_000;
const WORKSPACE = { schema: 1, root: "a", folder: "repo-x" };
const attach = (root = "a") => ({ root, rootPath: `/ws/${root}`, path: `/ws/${root}/repo-x`, realPath: `/ws/${root}/repo-x` });
const VISION_MODEL = { id: "vision-model", capabilities: { supports: { vision: true } } };

async function flush(turns = 50) {
    for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function onMockClock(t, body) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    try {
        return await body(t.mock.timers);
    } finally {
        t.mock.timers.reset();
    }
}

function track(promise) {
    const state = { settled: false, value: undefined, error: undefined };
    promise.then(
        (value) => { state.settled = true; state.value = value; },
        (error) => { state.settled = true; state.error = error; },
    );
    return state;
}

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
    const hooks = {
        start: null,
        stop: null,
        listModels: null,
        deleteSession: null,
        createSession: null,
        resumeSession: null,
        list: null,
        cancel: null,
        disconnect: null,
    };
    const handles = new Map();
    const bound = new Map();
    let home = "";
    const open = (client, kind, config) => {
        const tasks = new Map();
        const handle = {
            tasks,
            on: () => () => {},
            disconnect: async () => {
                log.push(`disconnect:${config.sessionId}`);
                if (hooks.disconnect) await hooks.disconnect(config.sessionId, handle);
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
    const connected = (entry) => {
        if (!entry.connected) throw new Error("Client not connected. Call start() first.");
    };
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
            if (hooks.createSession) return hooks.createSession(config, () => open(this, "create", config));
            return open(this, "create", config);
        });
        t.mock.method(Ctor.prototype, "resumeSession", async function (id, config) {
            info(this);
            const withId = { ...config, sessionId: config?.sessionId ?? id };
            if (hooks.resumeSession) return hooks.resumeSession(withId, () => open(this, "resume", withId));
            return open(this, "resume", withId);
        });
        t.mock.method(Ctor.prototype, "deleteSession", async function (id) {
            const entry = info(this);
            log.push(`deleteSession:${id}:runtime${entry.id}`);
            connected(entry);
            if (hooks.deleteSession) await hooks.deleteSession(id);
        });
        t.mock.method(Ctor.prototype, "listModels", async function () {
            const entry = info(this);
            log.push(`listModels:runtime${entry.id}`);
            connected(entry);
            const models = hooks.listModels ? await hooks.listModels(this) : undefined;
            return models ?? [VISION_MODEL];
        });
    }
    return { runtimes, log, info, hooks, handles, bound, setHome: (dir) => { home = dir; } };
}

function fixture(t, workerDefaults = { copilotClientIdleStopMs: IDLE_MS }, { sessionStore = null, sessionCatalog = null, githubToken = undefined } = {}) {
    const mocks = mockRuntimes(t);
    const home = mkdtempSync(join(tmpdir(), "ps-issue-396-"));
    mocks.setHome(home);
    const manager = new SessionManager(githubToken, sessionStore, workerDefaults, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    if (sessionCatalog) manager.setSessionCatalog(sessionCatalog);
    t.after(async () => {
        await manager.shutdown();
        rmSync(home, { recursive: true, force: true });
    });
    return {
        manager,
        home,
        ...mocks,
        runtimeOf: (sessionId) => mocks.bound.get(sessionId),
    };
}

test("#396: hung disconnect on destroySession shares one 20 s deadline with cancel and releases the session lock", async (t) => {
    const h = fixture(t, { copilotClientIdleStopMs: 0 });
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s-destroy", {}, { turnIndex: 0 });
        h.handles.get("s-destroy").tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running" });
        h.hooks.cancel = () => new Promise((resolve) => setTimeout(resolve, 1_500));
        h.hooks.disconnect = () => new Promise(() => {});

        const destroying = track(h.manager.destroySession("s-destroy"));
        await flush();
        clock.tick(1_500);
        await flush();
        assert.equal(destroying.settled, false, "disconnect is still pending after cancel finishes");

        clock.tick(DEADLINE_MS - 1_500 - 1);
        await flush();
        assert.equal(destroying.settled, false, "waits until the shared 20 s deadline");

        clock.tick(1);
        await flush();
        assert.equal(destroying.settled, true, "settles at the shared 20 s deadline, not cancel + 20 s");
        assert.equal(destroying.error, undefined);
        assert.equal(h.manager.sessions.has("s-destroy"), false, "forgets the warm handle");

        // Confirm the session lock is free.
        const locked = await h.manager._withSessionLock("s-destroy", "probe", async () => "free");
        assert.equal(locked, "free");
    });
});

test("#396: hung disconnect on getOrCreate model rebind and epoch start is bounded at 20 s and completes recovery", async (t) => {
    const h = fixture(t, { copilotClientIdleStopMs: 0 });
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s-rebind", { model: "model-a" }, { turnIndex: 0 });
        const oldRebindHandle = h.handles.get("s-rebind");
        h.hooks.disconnect = (_id, handle) => (handle === oldRebindHandle ? new Promise(() => {}) : undefined);

        const rebind = track(h.manager.getOrCreate("s-rebind", { model: "model-b" }, { turnIndex: 1 }));
        await flush();
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(rebind.settled, false, "rebind waits until the deadline");

        clock.tick(1);
        await flush();
        assert.equal(rebind.settled, true, "rebind drops the hung handle at 20 s and resumes");
        assert.equal(rebind.error, undefined);
        assert.notEqual(h.handles.get("s-rebind"), oldRebindHandle);

        await h.manager.getOrCreate("s-epoch", {}, { turnIndex: 0 });
        const oldEpochHandle = h.handles.get("s-epoch");
        h.hooks.disconnect = (_id, handle) => (handle === oldEpochHandle ? new Promise(() => {}) : undefined);

        const epoch = track(h.manager.getOrCreate("s-epoch", {}, { turnIndex: 1, epochStart: true, transcriptEpoch: 1 }));
        await flush();
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(epoch.settled, false, "epoch start waits until the deadline");

        clock.tick(1);
        await flush();
        assert.equal(epoch.settled, true, "epoch start drops the hung handle at 20 s and creates the new epoch session");
        assert.equal(epoch.error, undefined);
        assert.notEqual(h.handles.get("s-epoch"), oldEpochHandle);
    });
});

test("#396: hung disconnects on reset, epoch reset, client change, dropWarmSession, and invalidateWarmSession (no deadline) are bounded", async (t) => {
    let userToken = "tok-1";
    const registry = new ModelProviderRegistry({
        providers: [{ id: "github-copilot", type: "github", models: ["vision-model"] }],
        defaultModel: "github-copilot:vision-model",
    });
    const sessionCatalog = {
        getSession: async (id) => ({
            sessionId: id,
            model: "github-copilot:vision-model",
            owner: { provider: "aad", subject: "user-1" },
        }),
        getUserGitHubCopilotKey: async () => userToken,
        recordEvents: async () => {},
    };
    const h = fixture(t, { copilotClientIdleStopMs: 0, modelProviders: registry }, { sessionCatalog });
    await onMockClock(t, async (clock) => {
        const cases = [
            {
                id: "s-reset",
                run: () => h.manager.resetSessionState("s-reset"),
            },
            {
                id: "s-epoch-reset",
                run: () => h.manager._resetSessionStateForEpoch("s-epoch-reset", 1),
            },
            {
                id: "s-drop",
                run: () => h.manager.dropWarmSession("s-drop"),
            },
            {
                id: "s-invalidate",
                run: () => h.manager.invalidateWarmSession("s-invalidate"),
            },
        ];

        for (const c of cases) {
            await h.manager.getOrCreate(c.id, {}, { turnIndex: 0 });
            h.handles.get(c.id).tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running" });
            h.hooks.cancel = () => new Promise((resolve) => setTimeout(resolve, 1_500));
            h.hooks.disconnect = () => new Promise(() => {});

            const op = track(c.run());
            await flush();
            clock.tick(1_500);
            await flush();
            clock.tick(DEADLINE_MS - 1_500 - 1);
            await flush();
            assert.equal(op.settled, false, `${c.id}: waits until shared 20 s deadline`);

            clock.tick(1);
            await flush();
            assert.equal(op.settled, true, `${c.id}: settles at 20 s`);
            assert.equal(op.error, undefined, `${c.id}: no error`);
            assert.equal(h.manager.sessions.has(c.id), false, `${c.id}: handle forgotten`);
            h.hooks.cancel = null;
            h.hooks.disconnect = null;
        }

        // Credential change inside getOrCreate.
        userToken = "tok-1";
        await h.manager.getOrCreate("s-cred", {}, { turnIndex: 0 });
        const oldCredHandle = h.handles.get("s-cred");
        userToken = "tok-2";
        h.hooks.disconnect = (_id, handle) => (handle === oldCredHandle ? new Promise(() => {}) : undefined);
        const switched = track(h.manager.getOrCreate("s-cred", {}, { turnIndex: 1 }));
        await flush();
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(switched.settled, false, "client change waits until 20 s");
        clock.tick(1);
        await flush();
        assert.equal(switched.settled, true, "client change drops hung handle at 20 s and switches runtime");
        assert.equal(switched.error, undefined);
        assert.notEqual(h.handles.get("s-cred"), oldCredHandle);
    });
});

test("#396: dehydrate bounds a hung disconnect to one 20 s budget and preserves fast-failure retries within that budget", async (t) => {
    const storeCalls = [];
    const sessionStore = {
        checkpoint: async () => {},
        dehydrate: async (id, opts) => { storeCalls.push({ id, reason: opts?.reason }); },
        exists: async () => false,
        hydrate: async () => {},
        delete: async () => {},
    };
    const h = fixture(t, { copilotClientIdleStopMs: 0 }, { sessionStore });
    await onMockClock(t, async (clock) => {
        // Hung disconnect: stops at 20 s, skips further retry attempts, and still runs Phase 2 store persistence.
        await h.manager.getOrCreate("s-dehyd-hung", {}, { turnIndex: 0 });
        h.handles.get("s-dehyd-hung").tasks.set("shell-1", { id: "shell-1", type: "shell", status: "running" });
        h.hooks.cancel = () => new Promise((resolve) => setTimeout(resolve, 1_500));
        h.hooks.disconnect = () => new Promise(() => {});

        const dehyd = track(h.manager.dehydrate("s-dehyd-hung", "idle"));
        await flush();
        clock.tick(1_500);
        await flush();
        clock.tick(DEADLINE_MS - 1_500 - 1);
        await flush();
        assert.equal(dehyd.settled, false, "dehydrate waits until the shared 20 s budget");

        clock.tick(1);
        await flush();
        assert.equal(dehyd.settled, true, "dehydrate finishes at 20 s without extra retry cycles");
        assert.equal(dehyd.error, undefined);
        assert.equal(h.manager.sessions.has("s-dehyd-hung"), false, "handle is forgotten");
        assert.equal(storeCalls.filter((c) => c.id === "s-dehyd-hung").length, 1, "Phase 2 persistence still runs");
        assert.equal(h.log.filter((e) => e.startsWith("resume:s-dehyd-hung:")).length, 0, "no retry resume after budget expired");

        // Fast disconnect failures: still retries up to 3 attempts within the budget and succeeds on attempt 3.
        h.hooks.cancel = null;
        await h.manager.getOrCreate("s-dehyd-retry", {}, { turnIndex: 0 });
        let attempts = 0;
        h.hooks.disconnect = async (id) => {
            if (id !== "s-dehyd-retry") return;
            attempts++;
            if (attempts < 3) throw new Error(`transient disconnect failure #${attempts}`);
        };

        const retrying = track(h.manager.dehydrate("s-dehyd-retry", "idle"));
        await flush();
        assert.equal(attempts, 1);
        clock.tick(500);
        await flush();
        assert.equal(attempts, 2);
        clock.tick(1_000);
        await flush();
        assert.equal(attempts, 3);
        assert.equal(retrying.settled, true, "fast-failing disconnect retries and succeeds inside the budget");
        assert.equal(retrying.error, undefined);
        assert.equal(storeCalls.filter((c) => c.id === "s-dehyd-retry").length, 1);
    });
});

test("#396: cold _resetSessionState and _resetSessionStateForEpoch after idle stop create no unused client", async (t) => {
    const h = fixture(t);
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s-cold-1", {}, { turnIndex: 0 });
        await h.manager.getOrCreate("s-cold-2", {}, { turnIndex: 0 });
        const runtime = h.runtimeOf("s-cold-1");
        await h.manager.dropWarmSession("s-cold-1");
        await h.manager.dropWarmSession("s-cold-2");
        clock.tick(IDLE_MS);
        await flush();
        assert.equal(runtime.stopped, 1);
        assert.equal(h.manager.clients.size, 0, "pool is empty after idle stop");

        await h.manager.resetSessionState("s-cold-1");
        assert.equal(h.manager.clients.size, 0, "cold state reset creates no pooled client");
        assert.equal(existsSync(join(h.manager.getSessionStateDir(), "s-cold-1")), false, "local files still deleted");

        await h.manager._resetSessionStateForEpoch("s-cold-2", 1);
        assert.equal(h.manager.clients.size, 0, "cold epoch reset creates no pooled client");
        assert.equal(existsSync(join(h.manager.getSessionStateDir(), "s-cold-2")), false, "local files still deleted");

        // Advance well past idle stop: no second client was ever pooled or stopped.
        clock.tick(IDLE_MS * 4);
        await flush();
        assert.equal(h.runtimes.length, 1, "no second client was created or stopped");
        assert.equal(h.log.some((e) => e.startsWith("deleteSession:")), false, "deleteSession was skipped");
    });
});

test("#396: cold vision lookup for a workspace session uses the workspace pool key and starts no throwaway runtime", async (t) => {
    // Sub-case A: caller supplies workspaceRoot (as runTurn does).
    const a = fixture(t, { copilotClientIdleStopMs: 0 });
    const infoA = await a.manager.getModelVisionInfo("vision-model", { sessionId: "ws-a", workspaceRoot: "a" });
    assert.deepEqual([infoA.known, infoA.vision], [true, true]);
    await a.manager.getOrCreate("ws-a", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    assert.equal(a.runtimes.length, 1, "getOrCreate reuses the runtime started by getModelVisionInfo");
    assert.equal(a.manager.clients.size, 1, "no bare-credential client was pooled");
    assert.equal(a.runtimeOf("ws-a").id, 1);

    // Sub-case B: workspace folder is already held on the manager without passing workspaceRoot in opts.
    const b = fixture(t, { copilotClientIdleStopMs: 0 });
    b.manager.holdWorkspaceFolders("ws-b", [{ root: "a", folder: "repo-x", rootSessionId: "ws-b", revision: 1, turnIndex: 0 }]);
    const infoB = await b.manager.getModelVisionInfo("vision-model", { sessionId: "ws-b" });
    assert.deepEqual([infoB.known, infoB.vision], [true, true]);
    await b.manager.getOrCreate("ws-b", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    assert.equal(b.runtimes.length, 1, "held workspace folder guides cold vision lookup to the same runtime");
    assert.equal(b.manager.clients.size, 1);
});

test("#396: cold vision lookup without workspaceRoot reuses a started same-credential runtime and keeps per-user tokens isolated", async (t) => {
    const registry = new ModelProviderRegistry({
        providers: [{ id: "github-copilot", type: "github", models: ["vision-model"] }],
        defaultModel: "github-copilot:vision-model",
    });
    const sessionCatalog = {
        getSession: async (id) => ({
            sessionId: id,
            model: "github-copilot:vision-model",
            owner: id === "user-session" ? { provider: "aad", subject: "user-special" } : null,
        }),
        getUserGitHubCopilotKey: async (principal) => (principal.subject === "user-special" ? "user-secret-token" : null),
        recordEvents: async () => {},
    };
    const h = fixture(t, { copilotClientIdleStopMs: 0, modelProviders: registry }, { sessionCatalog, githubToken: "worker-default-token" });

    // A workspace session starts a runtime under the worker-default credential + workspace root "a".
    await h.manager.getOrCreate("ws-1", { workspace: WORKSPACE, workspaceAttach: attach("a") }, { turnIndex: 0 });
    assert.equal(h.runtimes.length, 1);

    // Cold lookup for another session with the same worker-default credential and no workspaceRoot reuses runtime1.
    const sameCred = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "cold-same-cred" });
    assert.deepEqual([sameCred.known, sameCred.vision], [true, true]);
    assert.equal(h.runtimes.length, 1, "reused the already-started same-credential runtime");
    assert.equal(h.manager.clients.size, 1, "no bare-credential runtime created");

    // Cold lookup for a session with a distinct per-user token stays isolated from runtime1's default account.
    if (h.runtimes[0].client instanceof CopilotClientV2) {
        const rpcCalls = [];
        Object.defineProperty(h.runtimes[0].client, "rpc", {
            configurable: true,
            value: {
                models: {
                    list: async (params) => {
                        rpcCalls.push(params);
                        return {
                            models: params?.gitHubToken === "user-secret-token"
                                ? [{ id: "vision-model", capabilities: { supports: { vision: false } } }]
                                : [VISION_MODEL],
                        };
                    },
                },
            },
        });
        const userInfo = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "user-session" });
        assert.deepEqual([userInfo.known, userInfo.vision], [true, false], "per-user token receives its own account list instead of worker-default cache");
        assert.equal(h.runtimes.length, 1, "SDK 2 reuses the shared runtime with the session token");
        assert.deepEqual(rpcCalls, [{ gitHubToken: "user-secret-token" }]);
        const sameCredAfter = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "cold-same-cred" });
        assert.deepEqual([sameCredAfter.known, sameCredAfter.vision], [true, true]);
    } else {
        const userInfo = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "user-session" });
        assert.deepEqual([userInfo.known, userInfo.vision], [true, true]);
        assert.equal(h.runtimes.length, 2, "per-user credential stays isolated on its own runtime");
        assert.equal(h.log.at(-1), "listModels:runtime2");
    }
});

test("#396 (review R1 blocker): dehydrate retry resume disconnects a late-resumed handle when the deadline fires after resumeSession", async (t) => {
    const storeCalls = [];
    const sessionStore = {
        checkpoint: async () => {},
        dehydrate: async (id, opts) => { storeCalls.push({ id, reason: opts?.reason }); },
        exists: async () => false,
        hydrate: async () => {},
        delete: async () => {},
    };
    const h = fixture(t, { copilotClientIdleStopMs: 0 }, { sessionStore });
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s-late-resume", {}, { turnIndex: 0 });
        const initialHandle = h.handles.get("s-late-resume");
        let resumedHandle = null;
        let resumedDisconnected = 0;
        h.hooks.disconnect = async (_id, handle) => {
            if (handle === initialHandle) throw new Error("transient disconnect failure");
            if (handle === resumedHandle) resumedDisconnected++;
        };
        h.hooks.resumeSession = async (_cfg, proceed) => {
            resumedHandle = proceed();
            return resumedHandle;
        };

        let releaseSkills;
        const origSkillCatalog = h.manager._skillCatalogForSession.bind(h.manager);
        h.manager._skillCatalogForSession = (sessionId) => {
            if (sessionId !== "s-late-resume") return origSkillCatalog(sessionId);
            return new Promise((resolve) => { releaseSkills = () => resolve([]); });
        };

        const dehyd = track(h.manager.dehydrate("s-late-resume", "idle"));
        await flush();
        assert.ok(resumedHandle, "retry resumeSession already returned a handle");
        assert.equal(typeof releaseSkills, "function", "dehydrate is waiting inside _skillCatalogForSession");

        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(dehyd.settled, false, "waits until the shared 20 s deadline");

        clock.tick(1);
        await flush();
        assert.equal(dehyd.settled, true, "dehydrate settles at 20 s and runs Phase 2");
        assert.equal(dehyd.error, undefined);
        assert.equal(h.manager.sessions.has("s-late-resume"), false);
        assert.equal(storeCalls.filter((c) => c.id === "s-late-resume").length, 1);

        // Now _skillCatalogForSession resolves late: the late-resumed handle must be disconnected, not leaked.
        releaseSkills();
        await flush();
        assert.equal(resumedDisconnected, 1, "late-resumed handle was disconnected exactly once");
        assert.equal(h.manager.sessions.has("s-late-resume"), false, "no leaked warm session");
    });
});

test("#396 (review R1): _resetSessionState and _resetSessionStateForEpoch bound a hung deleteSession inside one 20 s deadline", async (t) => {
    const h = fixture(t, { copilotClientIdleStopMs: 0 });
    await onMockClock(t, async (clock) => {
        // Sub-case A: fast disconnect, hung deleteSession.
        await h.manager.getOrCreate("s-del-hung", {}, { turnIndex: 0 });
        h.hooks.deleteSession = () => new Promise(() => {});

        const resetA = track(h.manager.resetSessionState("s-del-hung"));
        await flush();
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(resetA.settled, false, "waits until the 20 s deadline");

        clock.tick(1);
        await flush();
        assert.equal(resetA.settled, true, "settles at 20 s even when deleteSession hangs");
        assert.equal(resetA.error, undefined);
        assert.equal(existsSync(join(h.manager.getSessionStateDir(), "s-del-hung")), false);
        assert.equal(await h.manager._withSessionLock("s-del-hung", "probe", async () => "free"), "free");

        // Sub-case B: hung disconnect AND hung deleteSession share one 20 s deadline (deleteSession skipped once spent).
        await h.manager.getOrCreate("s-both-hung", {}, { turnIndex: 0 });
        let deleteCalls = 0;
        h.hooks.disconnect = () => new Promise(() => {});
        h.hooks.deleteSession = (id) => {
            if (id === "s-both-hung") deleteCalls++;
            return new Promise(() => {});
        };

        const resetB = track(h.manager._resetSessionStateForEpoch("s-both-hung", 1));
        await flush();
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(resetB.settled, false);

        clock.tick(1);
        await flush();
        assert.equal(resetB.settled, true, "epoch reset settles at one 20 s deadline");
        assert.equal(resetB.error, undefined);
        assert.equal(deleteCalls, 0, "deleteSession skipped because teardown deadline already expired");
        assert.equal(existsSync(join(h.manager.getSessionStateDir(), "s-both-hung")), false);
        assert.equal(await h.manager._withSessionLock("s-both-hung", "probe", async () => "free"), "free");
    });
});

test("#396 (review R1): getOrCreate runtime-loss teardown bounds hung disconnect and BYOK-detection throw preserves per-user token", async (t) => {
    const h = fixture(t, { copilotClientIdleStopMs: 0 });
    await onMockClock(t, async (clock) => {
        await h.manager.getOrCreate("s-rt-loss", {}, { turnIndex: 0 });
        const deadManaged = h.manager.sessions.get("s-rt-loss");
        const deadHandle = h.handles.get("s-rt-loss");
        const exit = { pid: 900, code: null, signal: "SIGKILL", requested: false, duringStartup: false };
        deadManaged.bindRuntimeWatch({
            bound: true,
            exit: () => exit,
            onExit: (listener) => { listener(exit); return () => {}; },
        });
        assert.equal(deadManaged.runtimeLost, true);
        h.hooks.disconnect = (_id, handle) => (handle === deadHandle ? new Promise(() => {}) : undefined);

        const recovered = track(h.manager.getOrCreate("s-rt-loss", {}, { turnIndex: 1 }));
        await flush();
        clock.tick(DEADLINE_MS - 1);
        await flush();
        assert.equal(recovered.settled, false, "runtime-loss teardown waits until 20 s");

        clock.tick(1);
        await flush();
        assert.equal(recovered.settled, true, "runtime-loss teardown drops hung handle at 20 s and resumes");
        assert.equal(recovered.error, undefined);
        assert.notEqual(h.handles.get("s-rt-loss"), deadHandle);
    });

    // BYOK-detection failure for an unregistered legacy github-copilot:* ref must not discard the per-user token.
    const registry = new ModelProviderRegistry({
        providers: [{ id: "github-copilot", type: "github", models: ["other-model"] }],
        defaultModel: "github-copilot:other-model",
    });
    const sessionCatalog = {
        getSession: async (id) => ({
            sessionId: id,
            model: id === "default-session" ? "github-copilot:other-model" : "github-copilot:legacy-vision-model",
            owner: id === "legacy-user-session" ? { provider: "aad", subject: "user-legacy" } : null,
        }),
        getUserGitHubCopilotKey: async (principal) => (principal.subject === "user-legacy" ? "user-legacy-token" : null),
        recordEvents: async () => {},
    };
    const u = fixture(t, { copilotClientIdleStopMs: 0, modelProviders: registry }, { sessionCatalog, githubToken: "worker-default-token" });
    await u.manager.getOrCreate("default-session", { model: "github-copilot:other-model" }, { turnIndex: 0 });
    assert.equal(u.runtimes.length, 1);

    u.hooks.listModels = () => [{ id: "legacy-vision-model", capabilities: { supports: { vision: true } } }];
    if (u.runtimes[0].client instanceof CopilotClientV2) {
        u.hooks.listModels = () => [{ id: "legacy-vision-model", capabilities: { supports: { vision: false } } }];
        const defaultInfo = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "default-session" });
        assert.deepEqual([defaultInfo.known, defaultInfo.vision], [true, false]);
        const rpcCalls = [];
        Object.defineProperty(u.runtimes[0].client, "rpc", {
            configurable: true,
            value: {
                models: {
                    list: async (params) => {
                        rpcCalls.push(params);
                        return {
                            models: params?.gitHubToken === "user-legacy-token"
                                ? [{ id: "legacy-vision-model", capabilities: { supports: { vision: true } } }]
                                : [{ id: "legacy-vision-model", capabilities: { supports: { vision: false } } }],
                        };
                    },
                },
            },
        });
        const info = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "legacy-user-session" });
        assert.deepEqual([info.known, info.vision], [true, true]);
        assert.equal(u.runtimes.length, 1, "SDK 2 reuses the shared runtime while preserving per-user token after _resolveProviderConfig threw");
        assert.deepEqual(rpcCalls, [{ gitHubToken: "user-legacy-token" }]);
    } else {
        const info = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "legacy-user-session" });
        assert.deepEqual([info.known, info.vision], [true, true]);
        assert.equal(u.runtimes.length, 2, "per-user token was preserved even though _resolveProviderConfig threw");
        assert.equal(u.log.at(-1), "listModels:runtime2");
    }
});

// TEARDOWN-01: the failed-disconnect retry resumes the SDK session with the stock worker tools and approval handler,
// outside the identity wrapper. Only a session known to be managed may take it; a Run-as-me or unclassified session
// is never resumed that way, on SDK v1 or v2.
test("TEARDOWN-01: a failed disconnect resumes only a managed session; a Run-as-me or unclassified one is not resumed", async (t) => {
    const before = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    process.env.PILOTSWARM_IDENTITY_SESSIONS = "1";
    t.after(() => { if (before === undefined) delete process.env.PILOTSWARM_IDENTITY_SESSIONS; else process.env.PILOTSWARM_IDENTITY_SESSIONS = before; });
    const modes = new Map();
    const sessionCatalog = {
        identitySchemaAvailable: () => true,
        getSessionIdentity: async (id) => modes.get(id) ? { mode: modes.get(id), provider: modes.get(id) === "user" ? "test" : null,
            subject: modes.get(id) === "user" ? "alice" : null, rootSessionId: id } : null,
        getSession: async (id) => ({ sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false }),
    };
    const sessionStore = { checkpoint: async () => {}, dehydrate: async () => {}, exists: async () => false, hydrate: async () => {}, delete: async () => {} };
    const h = fixture(t, { copilotClientIdleStopMs: 0 }, { sessionStore, sessionCatalog });
    const failing = new Set();
    h.hooks.disconnect = async (id) => { if (failing.has(id)) throw new Error("disconnect failed"); };
    const resumes = (id) => h.log.filter((e) => e.startsWith(`resume:${id}:`)).length;
    for (const sdk of ["v1", "v2"]) {
        for (const [id, mode, unclassified] of [[`u-${sdk}`, "user", false], [`x-${sdk}`, "managed", true], [`m-${sdk}`, "managed", false]]) {
            modes.set(id, mode);
            await h.manager.getOrCreate(id, {}, { turnIndex: 0 });
            h.manager.sessionSdkVersions.set(id, sdk);
            if (unclassified) { modes.delete(id); h.manager.sessionIdentityModes.delete(id); }
            failing.add(id);
            await h.manager.dehydrate(id, "idle");
            failing.delete(id);
        }
        assert.equal(resumes(`u-${sdk}`), 0, `${sdk}: a Run-as-me session is never resumed for teardown`);
        assert.equal(resumes(`x-${sdk}`), 0, `${sdk}: an unclassified session is never resumed for teardown`);
        assert.ok(resumes(`m-${sdk}`) > 0, `${sdk}: a managed session keeps the retry`);
    }
});

// TEARDOWN-01: a catalog that cannot report a session's stored identity is not proof of a managed session, even with
// identity sessions off on this worker.
test("TEARDOWN-01: a legacy catalog without an identity lookup never takes the unrestricted resume on SDK v1 or v2", async (t) => {
    const before = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    delete process.env.PILOTSWARM_IDENTITY_SESSIONS;
    t.after(() => { if (before !== undefined) process.env.PILOTSWARM_IDENTITY_SESSIONS = before; });
    const sessionCatalog = {
        getSession: async (id) => ({ sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false }),
    };
    const sessionStore = { checkpoint: async () => {}, dehydrate: async () => {}, exists: async () => false, hydrate: async () => {}, delete: async () => {} };
    const h = fixture(t, { copilotClientIdleStopMs: 0 }, { sessionStore, sessionCatalog });
    const failing = new Set();
    h.hooks.disconnect = async (id) => { if (failing.has(id)) throw new Error("disconnect failed"); };
    for (const sdk of ["v1", "v2"]) {
        const id = `legacy-${sdk}`;
        await h.manager.getOrCreate(id, {}, { turnIndex: 0 });
        h.manager.sessionSdkVersions.set(id, sdk);
        failing.add(id);
        await h.manager.dehydrate(id, "idle");
        failing.delete(id);
        assert.equal(h.log.filter((e) => e.startsWith(`resume:${id}:`)).length, 0, `${sdk}: no unrestricted resume without stored identity`);
    }
});
