/** The steps of a restart: stop, wait until the old sandbox is gone, start. */
import test from "node:test";
import assert from "node:assert/strict";
import { ToolsSandboxManagementService, ToolsSandboxProviderRegistry, canonicalToolsSandboxOwnerId } from "../../dist/index.js";

const ANA = { provider: "test", subject: "ana", isAdmin: false, adminScope: "unrestricted", roles: ["user"] };
const BEN = { ...ANA, subject: "ben" };

/** `states`: what each look finds after the stop; the last one stays. */
function service({ states = ["stopping", "stopped"], membershipState = "active", sandboxId = "box", start = async () => {}, folders = async () => {} } = {}) {
    const steps = [];
    const box = { sandboxId, ownerId: canonicalToolsSandboxOwnerId(ANA), computeState: "running", version: 3 };
    let stopped = false;
    const store = {
        getSessionSandboxBinding: async () => ({ sessionId: "s1", lifetimeId: "life-1", kind: sandboxId ? "shared" : "null", sandboxId, membershipState }),
        getToolsSandbox: async () => {
            if (stopped && states.length > 1) box.computeState = states.shift();
            else if (stopped && box.computeState !== "running") box.computeState = states[0];
            return { ...box };
        },
        requestToolsSandboxComputeStop: async ({ expectedVersion }) => {
            steps.push(`stop ${expectedVersion}`);
            if (service.conflict && steps.length === 1) throw Object.assign(new Error("Another version."), { code: "VERSION_CONFLICT" });
            stopped = true;
            box.computeState = "stopping";
            return { sandbox: { ...box }, stopped: false, cleanupEnqueued: true, endedCalls: [{ callId: "c1", sessionId: "s1", toolName: "bash", description: "Run the tests" }] };
        },
    };
    const controlHost = {
        resolveContext: async (sessionId, options) => { await folders(options); return { catalog: { ref: `catalog of ${sessionId}` } }; },
        channel: { startSandbox: async (input) => {
            steps.push(["start", input, box.computeState]);
            stopped = false;
            box.computeState = "starting";
            box.version = 5;
            await start();
            box.computeState = "running";
        } },
    };
    return { steps, store, sut: new ToolsSandboxManagementService({ store, providerRegistry: new ToolsSandboxProviderRegistry(), controlHost }) };
}
const START = ["start", { sessionId: "s1", expected: { lifetimeId: "life-1", sandboxId: "box" }, catalog: { ref: "catalog of s1" }, workspace: null }, "stopped"];

test("it starts only when the old sandbox is gone, and says what it ended", async () => {
    const { sut, steps } = service();
    assert.deepEqual(await sut.restartToolsSandbox(ANA, { sessionId: "s1" }),
        { sandboxId: "box", state: "running", version: 5, endedCalls: [{ callId: "c1", sessionId: "s1", toolName: "bash", description: "Run the tests" }] });
    assert.deepEqual(steps, ["stop 3", START]);
});

test("a sandbox that changed since it was read is stopped once more", async (t) => {
    service.conflict = true;
    t.after(() => { service.conflict = false; });
    const { sut, steps } = service();
    await sut.restartToolsSandbox(ANA, { sessionId: "s1" });
    assert.deepEqual(steps, ["stop 3", "stop 3", START]);
});

test("a start that fails gives its own error", async () => {
    const { sut } = service({ start: async () => { throw new Error("No node is free."); } });
    await assert.rejects(sut.restartToolsSandbox(ANA, { sessionId: "s1" }), /No node is free/);
});

test("an old sandbox that does not end within 2 minutes: nothing starts", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { sut, steps } = service({ states: ["stopping"] });
    let error = null;
    sut.restartToolsSandbox(ANA, { sessionId: "s1" }).catch((caught) => { error = caught; });
    const pass = async (seconds) => { for (let i = 0; i < seconds * 2; i += 1) { for (let n = 0; n < 5; n += 1) await null; t.mock.timers.tick(500); } for (let n = 0; n < 5; n += 1) await null; };
    await pass(119);
    assert.equal(error, null);
    await pass(2);
    assert.deepEqual([error?.code, error?.retryable, steps], ["SANDBOX_BUSY", true, ["stop 3"]]);
});

test("a start that takes longer than 2 minutes: the answer says so, and the start goes on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const start = Promise.withResolvers();
    const { sut, store } = service({ start: () => start.promise });
    const read = t.mock.method(store, "getToolsSandbox");
    let answer = null;
    sut.restartToolsSandbox(ANA, { sessionId: "s1" }).then((result) => { answer = result; });
    for (let i = 0; i < 242; i += 1) { for (let n = 0; n < 8; n += 1) await null; t.mock.timers.tick(500); }
    for (let n = 0; n < 8; n += 1) await null;
    assert.equal(answer?.sandboxId, "box");
    assert.deepEqual([answer.state, answer.version], ["starting", 5]);
    const reads = read.mock.callCount();
    start.resolve();
    await new Promise(setImmediate);
    assert.equal(read.mock.callCount(), reads, "finishing after the deadline must not start a read");
    assert.equal((await store.getToolsSandbox()).computeState, "running");
});

test("a stop whose last read finishes after the restart deadline never writes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { sut, steps, store } = service();
    const pending = Promise.withResolvers();
    const read = t.mock.method(store, "getToolsSandbox");
    read.mock.mockImplementationOnce(() => pending.promise, 1);
    const reply = sut.restartToolsSandbox(ANA, { sessionId: "s1" });
    await new Promise(setImmediate);
    assert.equal(read.mock.callCount(), 2);
    t.mock.timers.tick(120_000);
    await assert.rejects(reply, { code: "SANDBOX_BUSY" });
    pending.resolve(read.mock.calls[0].result);
    await new Promise(setImmediate);
    assert.deepEqual(steps, []);
    assert.equal(read.mock.callCount(), 2);
});

test("whatever is slow, the answer comes within 2 minutes, and what did not begin then does not begin later", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let signal = null;
    let foldersAnswer;
    const pending = (options) => { signal = options?.signal; return new Promise((resolve) => { foldersAnswer = resolve; }); };
    const { sut, steps } = service({ folders: pending });
    let error = null;
    sut.restartToolsSandbox(ANA, { sessionId: "s1" }).catch((caught) => { error = caught; });
    const pass = async (looks) => { for (let i = 0; i < looks; i += 1) { for (let n = 0; n < 8; n += 1) await null; t.mock.timers.tick(500); } for (let n = 0; n < 8; n += 1) await null; };
    await pass(239);
    assert.deepEqual([error, signal?.aborted], [null, false]);
    await pass(2);
    assert.deepEqual([error?.code, error?.retryable, signal?.aborted], ["SANDBOX_BUSY", true, true]);
    assert.match(error.message, /The old sandbox ended.*starts with the agent's next command/);
    foldersAnswer();
    await pass(2);
    assert.deepEqual(steps, ["stop 3"]);
});

test("nothing is stopped for an agent, another person, a detached session or a session on the Worker", async () => {
    const refused = async (options, caller, input = {}) => {
        const { sut, steps } = service(options);
        const error = await sut.restartToolsSandbox(caller, { sessionId: "s1", ...input }).then(() => null, (caught) => caught);
        assert.deepEqual(steps, []);
        return error?.code;
    };
    assert.equal(await refused({}, ANA, { originatingSessionId: "s1" }), "FORBIDDEN");
    assert.equal(await refused({}, BEN), "NOT_FOUND");
    assert.equal(await refused({ sandboxId: null }, ANA), "NOT_FOUND");
    assert.equal(await refused({ membershipState: "detached" }, ANA), "SANDBOX_DETACHED");
    assert.equal(await refused({}, ANA, { version: 3 }), "INVALID_INPUT");
});
