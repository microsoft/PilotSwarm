/** One attempt of a script in a sandbox, with the messages to a sandbox that runs real Node processes. */
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ScriptHost, scriptSandbox, withScriptHost } from "../helpers/script-sandbox.mjs";
import { runScriptInSandbox, SandboxScriptWait } from "../../dist/workflow/sandbox-runner.js";
import { sandboxScriptSource } from "../../dist/workflow/runner.js";
import { ScriptAnswers } from "../../dist/workflow/script-answers.js";
import { isCallOfWorkflowScript, workflowScriptCallId, deriveInjectiveWorkflowCallId } from "../../dist/tools-sandbox-routing.js";
import { computeToolsSandboxCatalogDigest, ToolsSandboxProviderError } from "../../dist/tools-sandbox.js";
import { ToolsSandboxDispatcher, ToolsSandboxProviderRegistry } from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

const { prelude, examples } = JSON.parse(readFileSync(new URL("../fixtures/script-messages.examples.json", import.meta.url), "utf8"));
// Every test here ends real processes by their process group, as the program in a sandbox does.
const linuxOnly = process.platform !== "linux" && "a sandbox and its Worker need Linux";
const test = linuxOnly ? (name) => nodeTest(name, { skip: linuxOnly }, () => {}) : nodeTest;
const later = ms => new Promise(resolve => setTimeout(resolve, ms));

for (const { name, steps } of examples) {
    test(`the agreed messages: ${name}`, async () => {
        const host = new ScriptHost();
        host.epoch = 1;
        const fill = value => {
            if (typeof value === "string" && value.startsWith("$ref:")) {
                return { callId: `call-${value.slice(5)}`, member: { sessionId: "s", leaseEpoch: 1 } };
            }
            if (typeof value === "string") return value.replace("$callId:", "call-");
            if (value === null || typeof value !== "object") return value;
            if ("$base64" in value) return Buffer.from(value.$base64.replace("$prelude", prelude)).toString("base64");
            return Array.isArray(value) ? value.map(fill) : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fill(inner)]));
        };
        const answers = new Map();
        try {
            for (const step of steps) {
                if (step.worker) {
                    const { op, ...message } = fill(step.message);
                    const answer = op === "invoke" ? host.invoke(message.call) : op === "exchange" ? host.exchange(message)
                        : host.cancel(message.ref).then(() => ({ cancelled: true }));
                    answers.set(step.worker, answer.then(value => ({ value }), ({ code, retryable }) => ({ error: { code, retryable } })));
                    await later(20);
                } else if (step.pod) {
                    const got = await answers.get(step.pod);
                    assert.deepEqual(got, step.error ? { error: step.error } : { value: fill(step.value ?? step.result) }, step.pod);
                } else if (step.silence) await host.hearNothing(300); // the program has run its first step: a slow start costs nothing
                else await host.takeOver(2);
            }
        } finally {
            await host.close();
        }
    });
}

const STEP = { workflowRunId: "run", nodeExecutionId: "nx" };
/** Runs `source`. `tools` answers its tool calls. `host.lose` breaks the messages to the script. */
async function attempt(source, { host = new ScriptHost(), tools = {}, timeoutSeconds = 30, ...request } = {}) {
    const node = { id: "check", source, timeoutSeconds };
    const log = [];
    try {
        const result = await runScriptInSandbox({
            step: STEP, node, env: { PILOTSWARM_WORKFLOW_NODE_ID: "check" }, deadline: Date.now() + timeoutSeconds * 1_000, attemptsBefore: 0,
            context: { inputs: { word: "hello\nworld" } }, answers: new ScriptAnswers(node, async ({ name, arguments: args }) => await tools[name](args)),
            sandbox: scriptSandbox(host, log), isCurrent: async () => true, limit: new AbortController().signal, describeCall: () => undefined, allow: async () => { log.push("allow"); return true; }, onChannel: () => {}, isCancelled: () => false, stopTools: async () => { log.push("stop tools"); },
            ...request,
        });
        return { result, log, host };
    } finally {
        assert.deepEqual(host.refusedMessages, []);
    }
}

test("a script calls tools, reads its context and gives its result", async () => {
    const { result, log, host } = await attempt(`
        const said = await callTool("say", { word: context.inputs.word });
        console.log(process.env.PILOTSWARM_WORKFLOW_NODE_ID, Object.keys(process.env).filter(name => name.includes("TOKEN")).length);
        await setResult("ok", said);`, { tools: { say: ({ word }) => ({ word }) } });
    assert.deepEqual(log, ["place", "allow", "start", "stop tools"]);
    assert.deepEqual({ ...result, durationMs: 0, toolCalls: result.toolCalls.length }, { outcome: "ok", output: { word: "hello\nworld" }, resultSource: "reported",
        exitCode: 0, durationMs: 0, stdoutTail: "check 0\n", stderrTail: "", toolCalls: 1 });
    assert.equal(host.running, 0);
});

test("a slow tool does not delay a quick one", async () => {
    const { result } = await attempt(`
        const slow = callTool("slow");
        const started = Date.now();
        for (let i = 0; i < 5; i++) await callTool("quick");
        const quick = Date.now() - started;
        await setResult("ok", { quick, slow: await slow });`, { tools: { slow: async () => { await later(8_000); return "slow"; }, quick: () => "quick" } });
    assert.equal(result.output.slow, "slow");
    assert.ok(result.output.quick < 6_000, `${result.output.quick} ms`);
});

// fetch ends a call without an answer after five minutes. Set PS_TEST_LONG_TOOL_CALL=1 to wait for it.
test("a tool call can wait longer than five minutes", { skip: process.env.PS_TEST_LONG_TOOL_CALL !== "1" }, async () => {
    const { result } = await attempt('await setResult("ok", await callTool("slow"));', { tools: { slow: async () => { await later(320_000); return "late"; } }, timeoutSeconds: 600 });
    assert.equal(result.output, "late", JSON.stringify(result));
});

test("a script in a sandbox does not talk through fetch", () => {
    assert.doesNotMatch(sandboxScriptSource(""), /\bfetch\b/);
});

test("the end of its time and a cancellation end the script and its tools", async () => {
    const late = await attempt('console.log("begun"); await callTool("never");', { tools: { never: () => new Promise(() => {}) }, timeoutSeconds: 2 });
    assert.deepEqual([late.result.resultSource, late.result.output, late.result.stdoutTail, late.host.running], ["timeout", { timeoutSeconds: 2 }, "begun\n", 0]);
    assert.equal(late.log.at(-1), "stop tools");
    const from = Date.now();
    const cancelled = await attempt("await new Promise(resolve => setTimeout(resolve, 60_000));", { isCancelled: () => Date.now() - from > 1_000 });
    assert.deepEqual([cancelled.result.resultSource, cancelled.host.running], ["cancelled", 0]);
});

test("a full sandbox: the step waits, and the database admits no attempt", async () => {
    const log = [];
    await assert.rejects(attempt("", { host: new ScriptHost({ places: 0 }), allow: async () => { log.push("allow"); return true; } }),
        SandboxScriptWait);
    assert.deepEqual(log, []);
});

test("a lost attempt: the step asks again, and the next execution ends the old script first", async () => {
    const host = new ScriptHost();
    const lost = attempt("await new Promise(resolve => setTimeout(resolve, 60_000));", { host });
    while (host.running === 0) await later(20);
    host.lose = new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", message: "The answer did not come.", retryable: true });
    [...host.scripts.values()][0].waiting?.();
    await assert.rejects(lost, SandboxScriptWait);
    assert.equal(host.running, 1);
    host.lose = null;
    const next = await attempt('await setResult("ok", null);', { host, attemptsBefore: 1 });
    assert.equal(next.result.outcome, "ok");
    assert.equal(host.running, 0);
    assert.deepEqual([...host.scripts.keys()].map(callId => callId.split(".")[0]), ["wfs:1", "wfs:2"]);
});

test("a call that an old worker wrote at the last moment ends before the next attempt counts", async () => {
    const host = new ScriptHost();
    const late = deriveInjectiveWorkflowCallId({ ...STEP, attempt: 1, callOrdinal: 1 }).callId;
    const lateCall = (log, provenAfter) => {
        const inner = scriptSandbox(host, log);
        let tries = 0;
        return { ...inner,
            // The old worker writes it after the first look, just before this worker has the channel.
            live: async mine => [...await inner.live(mine), ...log.includes("place") && !log.includes("late call ended") && mine(late) ? [late] : []],
            end: async (callIds, epoch) => {
                if (!callIds.includes(late)) return await inner.end(callIds);
                tries += 1;
                assert.equal(epoch, 1, "it ends with the channel of this worker, and takes no other one");
                if (tries < provenAfter) return { left: [late], leaseEpoch: 1 };
                log.push("late call ended");
                return { left: [], leaseEpoch: 1 };
            } };
    };
    const log = [];
    const { result } = await attempt('await setResult("ok", null);', { host, attemptsBefore: 1, sandbox: lateCall(log, 2), allow: async () => { log.push("allow"); return true; } });
    assert.equal(result.outcome, "ok");
    assert.deepEqual(log, ["place", "late call ended", "allow", "start"]);

    const never = [];
    await assert.rejects(attempt('await setResult("ok", null);', { host, attemptsBefore: 1, timeoutSeconds: 3, sandbox: lateCall(never, Infinity),
        allow: async () => { never.push("allow"); return true; } }), SandboxScriptWait);
    assert.deepEqual([never.includes("allow"), host.running], [false, 0]);
});

test("another worker takes the channel: the step asks again", async () => {
    const host = new ScriptHost();
    const old = assert.rejects(attempt("await new Promise(resolve => setTimeout(resolve, 60_000));", { host }), SandboxScriptWait);
    while (host.running === 0) await later(20);
    await host.takeOver(2);
    await old;
});

/** Two workers with their dispatchers, one database (in memory) and one sandbox. `mute` holds back what the sandbox answers to worker 1. */
function twoWorkers() {
    const base = { id: "scripts", listProfiles: async () => [{ profileId: "linux", revision: "r1", label: "Linux", modes: ["dedicated"], available: true, programs: [],
        accessSummary: "", supportsBackground: true }], getExecutorCapabilities: async () => ({ tools: [], mcpServers: [] }), releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        acquire: async ({ catalog }) => ({ kind: "managed", startId: "start-1", catalogDigest: catalog.digest, workspaceRevision: null, sandbox: { readOutput: async () => {} } }) };
    const sandbox = withScriptHost(base);
    const state = { mute: false };
    const never = new Promise(() => {});
    const provider = Object.assign(Object.create(sandbox), { acquire: async request => {
        const handle = await sandbox.acquire(request);
        const quiet = work => async (...args) => { try { return await work(...args); } catch (error) { if (state.mute && request.member.leaseEpoch === 1) await never; throw error; } };
        return { ...handle, sandbox: { ...handle.sandbox, invoke: quiet(handle.sandbox.invoke), exchangeScript: quiet(handle.sandbox.exchangeScript) } };
    } });
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({ sandboxId: "box", ownerId: "test:owner", providerId: "scripts", profileId: "linux", profileRevision: "r1" });
    authority.bindSession({ sessionId: "s", lifetimeId: "life", kind: "dedicated", sandboxId: "box" });
    const catalog = { ref: "fixture:1", digest: "a".repeat(64) };
    const worker = ownerId => {
        const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId, stopPollMaxMs: 50, lookupPollIntervalMs: 5 });
        return {
            run: call => dispatcher.invoke({ sessionId: "s", role: "agent", callId: call.callId, turnId: null, sourceCallId: call.callId, name: "workflow_script", arguments: {},
                executionClass: "read", checksumOnlyArguments: true, onSend: call.onSend, signal: call.signal, heldLeaseEpoch: call.heldLeaseEpoch, catalog }),
            live: mine => dispatcher.liveWorkflowCalls("s", mine),
            end: (callIds, ownLeaseEpoch) => dispatcher.endCalls({ sessionId: "s", which: call => callIds.includes(call.callId), catalog, ...(ownLeaseEpoch !== undefined ? { own: { leaseEpoch: ownLeaseEpoch } } : {}) }),
            dispatcher,
        };
    };
    return { state, journal, one: worker("one"), two: worker("two"), host: sandbox.hostOf("s") };
}

test("a script names the version of the sandbox that really runs, also when another session started a newer one meanwhile", async () => {
    const seen = [];
    const provider = { id: "scripts", listProfiles: async () => [], getExecutorCapabilities: async () => ({ tools: [], mcpServers: [] }), releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        acquire: async ({ binding, catalog }) => {
            seen.push([binding.profileRevision, catalog.ref]);
            return { kind: "managed", startId: "start-1", catalogDigest: catalog.digest, workspaceRevision: null, sandbox: { readOutput: async () => {}, lookup: async () => ({ status: "notStarted" }), cancel: async () => {},
                invoke: async call => ({ callId: call.callId, ref: call.ref, jobTreeState: "exited", result: "ok" }) } };
        } };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({ sandboxId: "box", ownerId: "test:owner", providerId: "scripts", profileId: "linux", profileRevision: "r2" });
    authority.bindSession({ sessionId: "s", lifetimeId: "life", kind: "dedicated", sandboxId: "box" });
    const dispatcher = new ToolsSandboxDispatcher({ providers, authority, journal, writerLeases, ownerId: "one" });
    await dispatcher.invoke({ sessionId: "s", role: "agent", callId: "wfs:1.1:x", turnId: null, sourceCallId: "x", name: "workflow_script", arguments: {}, executionClass: "read",
        catalog: { ref: "linux:r1:agent", digest: computeToolsSandboxCatalogDigest([]), tools: [] } });
    assert.deepEqual(seen, [["r2", "linux:r2:agent"]]);
});

const SLOW = "await new Promise(resolve => setTimeout(resolve, 60_000));";
const other = { workflowRunId: "run", nodeExecutionId: "nx-other" };
const isStale = error => error.code === "STALE_EPOCH";

test("another worker takes the channel while the script waits for its start: the step asks again", async () => {
    const { one, two, host } = twoWorkers();
    const exchange = host.exchange.bind(host);
    host.exchange = async message => { const reply = await exchange(message); return reply.state === "reserved" ? { state: "unknown" } : reply; };
    const first = assert.rejects(attempt(SLOW, { host, sandbox: one }), SandboxScriptWait);
    while (host.scripts.size === 0) await later(10);
    await two.end(await two.live(() => true));
    await first;
});

test("a worker that heard nothing for a while never ends the script of the new worker", async () => {
    const { state, one, two, host } = twoWorkers();
    state.mute = true;
    let stop = false;
    const first = assert.rejects(attempt(SLOW, { host, sandbox: one, isCancelled: () => stop }), SandboxScriptWait);
    while (host.running === 0) await later(10);
    let end = false;
    const second = attempt(SLOW, { host, sandbox: two, step: other, isCancelled: () => end });
    while (![...host.scripts.values()].some(script => script.ref.member.leaseEpoch === 2 && script.state === "running")) await later(10);
    stop = true;
    await first;
    assert.deepEqual([host.running, host.epoch], [1, 2]);
    end = true;
    assert.equal((await second).result.resultSource, "cancelled");
});

for (const [first, refuse] of [["is not proven", host => { host.unproven = true; }],
    ["gets no answer", host => { host.cancel = async () => { throw new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", message: "No answer.", retryable: true }); }; }]]) {
test(`another worker takes the channel between two tries of the first clean-up, and the first one ${first}: the step asks again and ends nothing more`, async () => {
    const { one, two, host } = twoWorkers();
    const lost = assert.rejects(attempt(SLOW, { host, sandbox: one }), SandboxScriptWait);
    while (host.running === 0) await later(10);
    host.lose = new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", message: "The answer did not come.", retryable: true });
    refuse(host);
    const tries = [];
    const again = assert.rejects(attempt("", { host, attemptsBefore: 1, sandbox: { ...one, end: async (callIds, epoch) => {
        const ended = await one.end(callIds, epoch);
        tries.push(epoch);
        return ended;
    } } }), SandboxScriptWait);
    while (tries.length === 0) await later(10);
    let stop = false;
    const newer = attempt(SLOW, { host, sandbox: two, step: other, isCancelled: () => stop });
    while (![...host.scripts.values()].some(script => script.ref.member.leaseEpoch === 2 && script.state === "running")) await later(10);
    await again;
    assert.deepEqual([tries, host.running, host.epoch], [[undefined], 1, 2]);
    await lost;
    host.unproven = false;
    delete host.cancel;
    stop = true;
    assert.equal((await newer).result.resultSource, "cancelled");
});
}

test("a newer attempt is there already, and nothing of the step lives yet: the old execution does not take the channel", async () => {
    const log = [];
    const host = new ScriptHost();
    await assert.rejects(attempt("", { host, isCurrent: async () => false, sandbox: scriptSandbox(host, log) }), SandboxScriptWait);
    assert.deepEqual([log, host.scripts.size], [[], 0]);
});

test("a newer attempt is there already: the old execution ends nothing", async () => {
    const host = new ScriptHost();
    const newer = attempt(SLOW, { host, attemptsBefore: 1, timeoutSeconds: 3 });
    while (host.running === 0) await later(10);
    await assert.rejects(attempt("", { host, isCurrent: async () => false }), SandboxScriptWait);
    assert.equal(host.running, 1);
    assert.equal((await newer).result.resultSource, "timeout");
});

test("a newer channel of the same worker is not the channel of an old script: no call, cancel or read of it goes out", async () => {
    const { one, journal } = twoWorkers();
    const { dispatcher } = one;
    const catalog = { ref: "fixture:1", digest: "a".repeat(64) }, newTools = { ref: "fixture:2", digest: "b".repeat(64) };
    const target = { sessionId: "s", role: "agent" };
    const call = (callId, more) => dispatcher.invoke({ ...target, callId, turnId: null, sourceCallId: callId, name: "workflow_script", arguments: {}, executionClass: "read",
        checksumOnlyArguments: true, catalog, ...more });
    const epochOf = async (callId, more) => await new Promise((resolve, reject) => { call(callId, { ...more, onSend: channel => resolve(channel.leaseEpoch) }).catch(reject); });
    assert.equal(await epochOf("wfs:1.1:a"), 1);
    assert.equal(await epochOf("wfs:1.1:b", { ownLeaseEpoch: 1 }), 1);
    assert.equal(await epochOf("wfs:1.1:c", { catalog: newTools }), 2);
    await assert.rejects(epochOf("wfs:1.1:d", { ownLeaseEpoch: 1, catalog: newTools }), isStale);
    await assert.rejects(epochOf("wfs:1.1:e", { ownLeaseEpoch: 1 }), isStale);
    await assert.rejects(dispatcher.cancelCall({ ...target, callId: "wfs:1.1:c", catalog: newTools, ownLeaseEpoch: 1 }), isStale);
    await assert.rejects(dispatcher.endCalls({ sessionId: "s", which: call => call.callId === "wfs:1.1:c", catalog: newTools, own: { leaseEpoch: 1 } }), isStale);
    await journal.completeCall({ sandboxId: "box", lifetimeId: "life", role: "agent", callId: "wfs:1.1:c", executionClass: "read", status: "completed", jobTreeState: "exited",
        outcome: {}, outputHandle: "out" });
    await assert.rejects(dispatcher.readOutput({ ...target, callId: "wfs:1.1:c", handle: "out", offset: 0, limit: 1, catalog: newTools, ownLeaseEpoch: 1 }), isStale);
    // With the channel that the first clean-up holds, this worker may get a newer one of its own.
    assert.equal(await epochOf("wfs:1.1:f", { heldLeaseEpoch: 1, catalog: newTools }), 2);
});

test("a command that a script left running and that does not end: the result names it, also at the end of the time", async () => {
    const run = (source, more) => {
        const host = new ScriptHost();
        const sandbox = scriptSandbox(host);
        const asked = [];
        return { asked, done: attempt(source, { host, timeoutSeconds: 3, describeCall: () => 'bash "npm start"', ...more,
            sandbox: { ...sandbox, live: async mine => [...await sandbox.live(mine), ...host.scripts.size > 0 ? ["wf:1.1:x"] : []],
                end: async (callIds, epoch) => { asked.push(epoch); await sandbox.end(callIds.filter(callId => host.scripts.has(callId))); return { left: ["wf:1.1:x"], leaseEpoch: 1 }; } } }) };
    };
    const ended = run('await setResult("ok", null);');
    assert.deepEqual([(await ended.done).result].map(({ outcome, leftRunning }) => [outcome, leftRunning]), [["ok", 'bash "npm start"']]);
    assert.ok(ended.asked.length >= 2 && ended.asked.every(epoch => epoch === 1), `${ended.asked}`);
    // A script that failed keeps its own words.
    assert.deepEqual([(await run("process.exit(3);").done).result].map(({ exitCode, leftRunning }) => [exitCode, leftRunning]), [[3, 'bash "npm start"']]);
    const late = run("await new Promise(resolve => setTimeout(resolve, 60_000));", { timeoutSeconds: 1 });
    assert.deepEqual([(await late.done).result].map(({ resultSource, leftRunning }) => [resultSource, leftRunning]), [["timeout", 'bash "npm start"']]);
});

test("the database does not answer for a moment when the script ends: its result stays", async () => {
    const host = new ScriptHost();
    const sandbox = scriptSandbox(host);
    let asked = 0;
    const { result } = await attempt('await setResult("ok", null);', { host, sandbox: { ...sandbox, live: async mine => {
        if (++asked === 2) throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
        return await sandbox.live(mine);
    } } });
    assert.deepEqual([result.outcome, asked, host.scripts.size], ["ok", 3, 1]);
});

test("a script that ended by itself keeps its result when the clean-up passes the end of its time", async () => {
    for (const slow of ["live", "stopTools"]) {
        const host = new ScriptHost();
        const sandbox = scriptSandbox(host);
        let asked = 0;
        const { result } = await attempt('await setResult("ok", null);', { host, timeoutSeconds: 2,
            ...(slow === "stopTools" ? { stopTools: () => later(2_500) } : {}),
            sandbox: { ...sandbox, live: async mine => { if (++asked === 2 && slow === "live") await later(2_500); return await sandbox.live(mine); } } });
        assert.equal(result.outcome, "ok", slow);
    }
});

test("a database or a sandbox that never answers does not hold the step", async () => {
    const never = () => new Promise(() => {});
    const silent = await attempt("", { timeoutSeconds: 1, sandbox: { live: never } });
    assert.deepEqual([silent.result.resultSource, silent.log], ["timeout", []]);
    const from = Date.now();
    const noPlace = await attempt("", { timeoutSeconds: 1, sandbox: { live: async () => [], run: never } });
    assert.equal(noPlace.result.resultSource, "timeout");
    assert.ok(Date.now() - from < 13_000, `${Date.now() - from} ms`);
});

test("an error of the program is not taken for a slow database", async () => {
    let asked = 0;
    await assert.rejects(attempt("", { sandbox: { live: async () => { asked += 1; throw new TypeError("a wrong program"); } } }), TypeError);
    assert.equal(asked, 1, "it is not asked again");
});

test("the time ends while the database admits the attempt: the script does not start", async () => {
    const { result, log, host } = await attempt('await setResult("ok", null);', { timeoutSeconds: 1, allow: async () => { await later(1_500); return true; } });
    assert.deepEqual([result.resultSource, log.includes("start"), host.running], ["timeout", false, 0]);
});

test("a script does not start when the database refuses its attempt", async () => {
    const { result, log, host } = await attempt('await setResult("ok", null);', { allow: async () => false });
    assert.equal(result.resultSource, "not_started");
    assert.deepEqual([log, host.running], [["place"], 0]);
});

test("three attempts, too much data and an unproven end fail with a clear text", async () => {
    await assert.rejects(attempt("", { attemptsBefore: 3 }), /'check' was started 3 times\. Each time, its worker or its connection to the sandbox was lost\./);
    await assert.rejects(attempt("", { context: { inputs: "x".repeat(2_300_000) } }), /did not start: its code, inputs and variables have 23\d{5} bytes\. In a sandbox, a script can have at most 2228224\./);
    const now = Date.now;
    try {
        let asked = 0;
        await assert.rejects(attempt("", { attemptsBefore: 1, timeoutSeconds: 600,
            sandbox: { live: async () => ["wfs:1.1:x"], end: async () => { if (++asked === 2) Date.now = () => now() + 91_000; return { left: ["wfs:1.1:x"] }; } } }),
            /did not start again: an earlier attempt can still run in the sandbox/);
    } finally {
        Date.now = now;
    }
});

test("a script can have as much code and data as on the worker", async () => {
    const [input, kv] = ["i".repeat(256 * 1024 - 2), Object.fromEntries([1, 2, 3, 4].map(key => [key, "v".repeat(256 * 1024 - 8)]))];
    const { result } = await attempt(`/* ${"c".repeat(256 * 1024 - 200)} */ await setResult("ok", JSON.stringify(context).length);`,
        { context: { inputs: input, input, kv, branch: { item: input, index: 0 } } });
    assert.ok(result.output > 1_800_000, `${result.output}`);
});

test("a script that needs more memory than the sandbox gives ends with a text that names the limit", async () => {
    await assert.rejects(attempt("const all = []; for (;;) all.push(new Array(1e5).fill(Math.random()));"),
        /'check' needed more memory than a script in a sandbox can have: 256 MB for JavaScript\. Work on less data at once/);
});

/** A sandbox in which the script also left the call `wfs-left` behind. `ended` gets the calls that the runner ends. */
const withLeftover = (host, ended) => {
    const sandbox = scriptSandbox(host);
    const left = () => (host.scripts.size > 0 && !ended.includes("left") ? ["left"] : []);
    return { ...sandbox, live: async mine => [...await sandbox.live(mine), ...left()],
        end: async callIds => { ended.push(...callIds); return sandbox.end(callIds.filter(id => id !== "left")); } };
};

test("a script without memory ends the commands that it left, and the person still reads the memory error", async () => {
    const host = new ScriptHost();
    const ended = [];
    await assert.rejects(attempt("const all = []; for (;;) all.push(new Array(1e5).fill(Math.random()));", { host, sandbox: withLeftover(host, ended) }),
        /'check' needed more memory than a script in a sandbox can have: 256 MB/);
    assert.deepEqual(ended, ["left"]);
});

test("a retry after the end of the time ends what the earlier attempt left, and then says timeout", async () => {
    const host = new ScriptHost();
    const lost = attempt(SLOW, { host });
    while (host.running === 0) await later(20);
    host.lose = new ToolsSandboxProviderError({ code: "PROVIDER_UNAVAILABLE", message: "The answer did not come.", retryable: true });
    [...host.scripts.values()][0].waiting?.();
    await assert.rejects(lost, SandboxScriptWait);
    host.lose = null;
    const ended = [];
    const late = await attempt("", { host, attemptsBefore: 1, timeoutSeconds: 0, sandbox: withLeftover(host, ended) });
    assert.equal(late.result.resultSource, "timeout");
    assert.deepEqual([ended.at(-1), ended.length, host.running, host.scripts.size], ["left", 2, 0, 1]);

    // Without the proof, the step fails and says why. A cancelled run cleans up at its end.
    const stuck = { live: async () => ["left"], end: async () => ({ left: ["left"] }) };
    await assert.rejects(attempt("", { attemptsBefore: 1, timeoutSeconds: 0, sandbox: stuck }),
        /'check' did not start again: an earlier attempt can still run in the sandbox, and the sandbox did not prove its end in 1\d seconds/);
    assert.equal((await attempt("", { attemptsBefore: 1, timeoutSeconds: 0, sandbox: stuck, isCancelled: () => true })).result.resultSource, "cancelled");
});

test("a started script whose sandbox gives no valid answer any more ends its commands before the step fails", async () => {
    const host = new ScriptHost();
    const ended = [];
    const exchange = host.exchange.bind(host);
    host.exchange = async message => { const reply = await exchange(message); return reply.state === "running" ? { state: "?" } : reply; };
    await assert.rejects(attempt("await new Promise(resolve => setTimeout(resolve, 60_000));", { host, sandbox: withLeftover(host, ended) }),
        /The sandbox gave no valid answer for a script/);
    assert.ok(ended.includes("left"), JSON.stringify(ended));
    assert.equal(host.running, 0);
});

test("another worker takes the channel while a new attempt still ends the old one: the step asks again", async () => {
    const stale = new ToolsSandboxProviderError({ code: "STALE_EPOCH", message: "Another worker has the channel.", retryable: false });
    await assert.rejects(attempt("", { attemptsBefore: 1, sandbox: { live: async () => ["wfs:1.1:x"], end: async () => { throw stale; } } }), SandboxScriptWait);
});

test("the names of the calls say which script they belong to", () => {
    for (const callId of [workflowScriptCallId(STEP, 2, 1766000000000), deriveInjectiveWorkflowCallId({ ...STEP, attempt: 2, callOrdinal: 7 }).callId]) {
        assert.equal(isCallOfWorkflowScript(callId, STEP), true);
        assert.equal(isCallOfWorkflowScript(callId, other), false);
    }
    assert.equal(isCallOfWorkflowScript("t:0.1:abc", STEP), false);
});
