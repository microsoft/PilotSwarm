/** The private storage of a sandbox provider: its rules in memory, `init`, and who can reach it. The same rules run on PostgreSQL in local/extension-storage-pg.test.js. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PilotSwarmClient, ToolsSandboxProviderRegistry } from "../../dist/index.js";
import { InMemoryExtensionStorages, runExtensionStorageConformanceSuite } from "../../dist/testing/index.js";

const memory = new InMemoryExtensionStorages();
runExtensionStorageConformanceSuite("in memory", (extension) => memory.open(extension));

test("in memory: one call has one time", async () => {
    const clock = [0, 99, 100];
    const storage = new InMemoryExtensionStorages(() => clock.length > 1 ? clock.shift() : clock[0]).open("one");
    const { version } = await storage.commit({ put: ["a", "b"].map((key) => ({ key, value: 1, expiresInMs: 100 })) });
    assert.deepEqual(await storage.commit({ check: [{ key: "a", version }, { key: "b", version: null }] }), { ok: false, failed: ["b"] });
    assert.deepEqual(await storage.getMany(["a", "b"]), []);
});

const profile = { profileId: "p", revision: "1", label: "P", accessSummary: "a", modes: ["dedicated"], available: true, programs: [], supportsBackground: false };
const unavailable = (error) => error.code === "PROVIDER_UNAVAILABLE" && error.retryable === true;

/** A provider that writes down its calls, in a registry of its own. */
function setup(init) {
    const calls = [];
    const note = (name, result) => async () => { calls.push(name); return result; };
    const provider = { id: "one", listProfiles: note("listProfiles", [profile]), getExecutorCapabilities: note("getExecutorCapabilities", {}), acquire: note("acquire"),
        releaseSession: note("releaseSession"), stop: note("stop"), release: note("release"), sweep: note("sweep") };
    if (init) provider.init = async (context) => { calls.push("init"); await init(context); };
    const registry = new ToolsSandboxProviderRegistry();
    registry.register(provider);
    return { calls, provider, registry, start: () => registry.startProviders((id) => memory.open(`tools-sandbox:${id}`)), wrapped: registry.get("one") };
}

test("each call waits for one init, which gets the storage of this provider", async () => {
    let go, storage;
    const { calls, registry, start, wrapped } = setup(async (context) => { storage = context.storage; await new Promise((resolve) => { go = resolve; }); });
    await assert.rejects(wrapped.stop({}), unavailable, "before the start of the process there is no storage");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = start();
    const names = ["listProfiles", "getExecutorCapabilities", "acquire", "releaseSession", "stop", "release", "sweep"];
    const waiting = names.map((name) => wrapped[name]({}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, ["init"]);
    go();
    await Promise.all([started, ...waiting]);
    assert.deepEqual(calls, ["init", ...names]);
    await storage.commit({ put: [{ key: "k", value: "mine" }] });
    assert.equal((await memory.open("tools-sandbox:one").get("k")).value, "mine");
    // The client of a turn takes over the provider of its Worker, with its storage.
    const client = new PilotSwarmClient({ store: "sqlite::memory:", toolsSandboxProviders: [registry.get("one")] });
    await client._toolsSandboxProviders.get("one").stop({});
    assert.deepEqual(calls, ["init", ...names, "stop"]);
});

test("a call just before the start does not keep the provider from its init", async () => {
    const { calls, start, wrapped } = setup(async () => {});
    const early = assert.rejects(wrapped.stop({}), unavailable);
    await start();
    await early;
    assert.deepEqual(calls, ["init"]);
    await wrapped.stop({});
    assert.deepEqual(calls, ["init", "stop"]);
});

test("a provider without init works before any start", async () => {
    const { calls, wrapped, start } = setup();
    await wrapped.stop({});
    await start();
    assert.deepEqual(calls, ["stop"]);
});

test("an init that fails does not stop the process, and is tried again after a pause", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let broken = true;
    const { calls, wrapped, start } = setup(async () => { if (broken) throw new Error("password of the store: secret"); });
    await start();
    await assert.rejects(wrapped.stop({}), (error) => unavailable(error) && !error.message.includes("secret"));
    assert.deepEqual(calls, ["init"], "no new attempt during the pause");
    broken = false;
    t.mock.timers.tick(5_000);
    await Promise.all([wrapped.stop({}), wrapped.release({})]);
    assert.deepEqual(calls, ["init", "init", "stop", "release"]);
});

test("an init that hangs holds nobody for ever, and an aborted call does not wait for it", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { calls, wrapped, start } = setup(() => new Promise(() => {}));
    const started = start();
    const stopRefused = assert.rejects(wrapped.stop({}), unavailable);
    const caller = new AbortController();
    const acquire = wrapped.acquire({ signal: caller.signal });
    caller.abort();
    await assert.rejects(acquire, unavailable);
    t.mock.timers.tick(30_000);
    await started;
    await stopRefused;
    assert.deepEqual(calls, ["init"]);
});

test("the signal of an attempt ends with its time limit", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let signal;
    const { start } = setup((context) => { signal = context.signal; return new Promise(() => {}); });
    const started = start();
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(30_000);
    await started;
    assert.equal(signal.aborted, true);
});

test("a call that nobody waits for any more does not reach the provider", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let go;
    const { calls, wrapped, start } = setup(() => new Promise((resolve) => { go = resolve; }));
    const started = start();
    const caller = new AbortController();
    const waiting = [wrapped.listProfiles(), wrapped.getExecutorCapabilities({ signal: caller.signal }), wrapped.acquire({ signal: caller.signal })].map((call) => assert.rejects(call));
    caller.abort();
    t.mock.timers.tick(10_000);
    await Promise.all(waiting);
    go();
    await started;
    assert.deepEqual(calls, ["init"]);
});

test("a call that is aborted just before the provider does not reach it", async () => {
    const { provider, wrapped, start } = setup(async () => {});
    const entered = [];
    provider.acquire = async ({ signal }) => { entered.push(signal.aborted); };
    await start();
    for (let steps = 0; steps < 12; steps += 1) {
        const caller = new AbortController();
        const call = wrapped.acquire({ signal: caller.signal }).catch((error) => assert.ok(unavailable(error)));
        for (let i = 0; i < steps; i += 1) await null;
        caller.abort();
        await call;
    }
    assert.ok(entered.length > 0 && entered.length < 12);
    assert.ok(!entered.includes(true));
});

test("the registry refuses an init that is no function, and hides init from its users", () => {
    const { provider, wrapped } = setup(async () => {});
    assert.equal(wrapped.init, undefined);
    assert.throws(() => new ToolsSandboxProviderRegistry().register({ ...provider, init: "yes" }), { code: "INVALID_INPUT" });
});

test("nothing but the start of the providers and the function for scripts opens a storage", () => {
    const packages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const allowed = {
        openExtensionStorage: ["sdk/src/cms.ts", "sdk/src/extension-storage-pg.ts"],
        createPgExtensionStorage: ["sdk/src/cms.ts", "sdk/src/extension-storage-pg.ts"],
        openToolsSandboxProviderStorage: ["sdk/src/cms.ts", "sdk/src/extension-storage-pg.ts", "sdk/src/index.ts"],
        startProviders: ["sdk/src/extension-storage-pg.ts", "sdk/src/null-tools-sandbox.ts"],
        extension_storage: ["sdk/src/cms-migrations.ts", "sdk/src/cms.ts", "sdk/src/extension-storage-pg.ts", "sdk/src/migrations/extension-storage-0125.ts"],
    };
    const found = Object.fromEntries(Object.keys(allowed).map((name) => [name, []]));
    const files = fs.readdirSync(packages, { recursive: true }).map((file) => file.replaceAll("\\", "/"))
        .filter((file) => /\.(ts|tsx|js|jsx|mjs|yaml)$/.test(file) && !/(^|\/)(node_modules|dist|test|tests)\//.test(file));
    assert.ok(files.length > 500);
    for (const file of files) {
        const text = fs.readFileSync(path.join(packages, file), "utf8");
        for (const name of Object.keys(allowed)) if (text.includes(name)) found[name].push(file);
    }
    for (const list of Object.values(found)) list.sort();
    assert.deepEqual(found, allowed);
});
