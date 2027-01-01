/**
 * Workflow scripts in an owner-bound session tree run exactly as in any other session; only the tools they call depend on
 * the identity. Every script run is classified by the runScript activity, which every start, resume, wake and recovery reaches:
 *   - "default": the session's own tool grant;
 *   - "user": tools that act as the owner (identity-workflow-script-tools.test.mjs); any other tool is an ordinary rejected
 *     callTool, so the script can still finish;
 *   - any other answer, no lookup, or a lookup that throws: this run only is refused, IDENTITY_LOOKUP_FAILED.
 *
 * The harness is the runScript activity (registerWorkflow) over a fake store whose enterScript really starts the script
 * (runScriptNode, the real runner). Start, resume and recovery are reached through applyWorkflowUpdate/startWorkflowTest,
 * controlWorkflowRun and recoverWorkflowRun; the runScript activity is then driven for that run.
 *
 * Run: node --test test/unit/identity-workflow-scripts.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { applyWorkflowUpdate, startWorkflowTest, controlWorkflowRun, recoverWorkflowRun } from "../../dist/workflow/service.js";
import { classifyScriptIdentity } from "../../dist/workflow/script-identity.js";
import { registerWorkflow, ROOT_SCOPE, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

// These trees are bound to identities the deployment lists; an unlisted one is refused before any script runs.
registerRunAsMeIdentities();

const SCRIPT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: poller, version: "1.0.0" }
initial: poll
states:
  poll: { type: script, runtime: node, source: "await setResult('done', {});", timeoutSeconds: 30, transition: { next: { done: finish } } }
  finish: { type: terminal, outcome: succeeded }
`;
const COMPILED = compileWorkflow(SCRIPT_YAML);
assert.equal(COMPILED.valid, true, JSON.stringify(COMPILED.diagnostics));

const ACTOR = { kind: "system", name: "identity-workflow-scripts" };
const USER = { mode: "user", provider: "test", subject: "ada", rootSessionId: "chat-user", identity: "user", binding: "owner-token-broker" };
const MANAGED = { mode: "default", provider: null, subject: null, rootSessionId: "chat-managed", identity: "default", binding: "ambient" };

const LOOKUP_FAILED = /^IDENTITY_LOOKUP_FAILED: /;

/** A script that reports what it sees of its environment and its context. */
const OBSERVE = `await setResult("done", { keys: Object.keys(process.env).sort(), endpoint: process.env.PILOTSWARM_WORKFLOW_ENDPOINT ?? null,
    sessionId: context.sessionId, home: process.env.HOME ?? null });`;

/** A catalog whose identity lookup says `identities[id]` (null for any other id), recording every lookup. */
function identityCatalog(identities, extra = {}) {
    const lookups = [];
    return {
        lookups,
        getSessionIdentity: async id => { lookups.push(id); return identities[id] ?? null; },
        ...extra,
    };
}

/** A duroxide client that records every start and every queued event. */
function recordingClient(status = "Running") {
    const calls = { starts: [], events: [] };
    return {
        calls,
        startOrchestrationVersioned: async (...args) => { calls.starts.push(args); },
        enqueueEvent: async (...args) => { calls.events.push(args); },
        getStatus: async () => ({ status }),
    };
}

async function refusal(promise) {
    let caught = null;
    try { await promise; } catch (error) { caught = error; }
    return caught;
}

/** A store with one revision of SCRIPT_YAML (draft or published) whose writes record themselves and stop there. */
function definitionStore({ published = false } = {}) {
    const writes = [];
    const record = name => async () => { writes.push(name); throw new Error(`${name} was reached`); };
    return {
        writes,
        readRevision: async () => ({ revision: 1, valid: true, diagnostics: [], yaml: SCRIPT_YAML, irSha256: COMPILED.irSha256,
            yamlSha256: COMPILED.yamlSha256, name: COMPILED.name, semver: COMPILED.version }),
        readRevisionIr: async () => COMPILED.ir,
        readDefinition: async () => ({ state: published ? "published" : "draft", publishedRevision: published ? 1 : null,
            publishedIrSha256: published ? COMPILED.irSha256 : null, parentSessionId: "chat-user" }),
        readOperationReceipt: async () => null,
        publish: record("publish"),
        startLive: record("startLive"),
        startTest: record("startTest"),
        invalidateDraftRevision: record("invalidateDraftRevision"),
        replaceDraft: record("replaceDraft"),
    };
}

// ── The runScript activity, really running the script ──

/**
 * The runScript activity over a fake store with one run of `workflowSessionId` at its script state `poll`, whose source is
 * `source`. enterScript starts the script (the real runner); the deps record whether the tool grant was read or a tool
 * session opened. Each call of runScript() is one run of the state (the tree stays the same).
 */
function scriptActivity({ source, catalog, workflowSessionId = "wf-user", mode = "live" }) {
    const reached = [];
    const ir = structuredClone(COMPILED.ir);
    ir.nodes.poll.source = source;
    const run = { runId: "run-1", workflowSessionId, mode, status: "running", pausedFrom: null, revision: 1, inputs: {},
        irSha256: COMPILED.irSha256, controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const known = {
        readNodeExecution: async id => ({ nodeExecutionId: id, runId: "run-1", nodeId: "poll", nodeType: "script", ordinal: 1, state: "pending",
            scopeId: ROOT_SCOPE, kvRevision: null, input: null }),
        readRun: async () => run,
        readRevisionIr: async () => ir,
        readDefinition: async () => ({ parentSessionId: "chat-user" }),
        readTestFixtures: async () => [],
        enterScript: async (_id, begin) => { reached.push("enterScript"); begin(1); return { entered: true, attempt: 1 }; },
        isNodePending: async () => true,
        recordSessionEvents: async () => {},
    };
    // Anything else of the store is a write or a read a script run must not reach.
    const store = new Proxy(known, { get: (target, name) => {
        if (name in target) return target[name];
        if (typeof name === "symbol" || name === "then") return undefined;
        return async () => { reached.push(`store.${String(name)}`); throw new Error(`store.${String(name)} was used`); };
    } });
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store, catalog: { getSession: async () => null, getSessionEvents: async () => [], ...catalog }, enabled: () => true,
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); return null; },
        openToolExecutor: async () => { reached.push("openToolExecutor"); throw new Error("openToolExecutor reached"); },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
    });
    const handler = activities.get(WORKFLOW_ACTIVITIES.runScript);
    assert.equal(typeof handler, "function", "the runScript activity is registered");
    const actx = {
        getClient: () => { reached.push("getClient"); return recordingClient(); },
        isCancelled: () => false,
        traceInfo() {}, traceWarn() {}, traceError() {}, traceDebug() {},
    };
    const runScript = () => handler(actx, { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "ctl-1" });
    return { runScript, reached };
}

/** The business output of a script run that succeeded with outcome "done". */
function succeeded(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.resultKind, "business", `${what}: ${answer.result.valueText}`);
    assert.equal(answer.result.outcome, "done", what);
    return JSON.parse(answer.result.valueText);
}

/** The runtime error envelope ({ code, message }) of a refused run. */
function runtimeErrorOf(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.resultKind, "runtime_error", `${what}: ${answer.result.valueText}`);
    return JSON.parse(answer.result.valueText);
}

const userTree = () => identityCatalog({ "wf-user": USER, "chat-user": USER });

// ── Start, resume, recovery: admitted, then the script runs ──

test("start: an identity tree's Start, publish_and_start and test are admitted, and its script runs to success", async () => {
    for (const [published, command] of [
        [true, { operation: "start", definitionHash: COMPILED.yamlSha256, inputs: {} }],
        [false, { operation: "publish_and_start", expectedRevision: 1, definitionHash: COMPILED.yamlSha256, inputs: {} }],
    ]) {
        const store = definitionStore({ published });
        const host = { catalog: userTree(), store, duroxideClient: recordingClient(), scripts: true };
        const error = await refusal(applyWorkflowUpdate(host, "wf-user", command, { actor: ACTOR, operationId: `op-${command.operation}` }));
        const write = published ? "startLive" : "publish";
        assert.equal(error?.message, `${write} was reached`, `${command.operation}: admitted to its store write (${error?.message})`);
        assert.deepEqual(store.writes, [write], command.operation);
    }
    const testStore = definitionStore();
    const testError = await refusal(startWorkflowTest({ catalog: userTree(), store: testStore, duroxideClient: recordingClient(), scripts: true },
        "wf-user", { expectedRevision: 1, definitionHash: COMPILED.yamlSha256, inputs: {}, agentMode: "mocked", fixtures: [] },
        { actor: ACTOR, operationId: "op-test" }));
    assert.equal(testError?.message, "startTest was reached", `test: admitted to its store write (${testError?.message})`);

    const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog: userTree() });
    const output = succeeded(await runScript(), "identity start");
    assert.equal(output.sessionId, "wf-user");
    assert.deepEqual(reached, ["enterScript"], "no tool grant was read and no tool session opened");
});

/** One paused live run of wf-user, with a store that records pause and resume. */
function pausedRunHost(catalog) {
    const run = { runId: "run-1", workflowSessionId: "wf-user", mode: "live", status: "paused", pausedFrom: "running",
        controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const transitions = [];
    const client = recordingClient();
    const host = {
        catalog,
        store: {
            listRuns: async () => [run],
            readRun: async () => run,
            setRunPaused: async input => {
                transitions.push(input.pause ? "pause" : "resume");
                run.status = input.pause ? "paused" : "running";
                return { replayed: false, receipt: { runId: run.runId, status: run.status, operation: input.pause ? "pause" : "resume" } };
            },
        },
        duroxideClient: client,
    };
    return { host, transitions, client };
}

test("resume: an identity tree's run is resumed and woken, and its script runs to success", async () => {
    const { host, transitions, client } = pausedRunHost(userTree());
    const resumed = await controlWorkflowRun(host, "wf-user", { operation: "resume", runId: "run-1", reason: null },
        { actor: ACTOR, operationId: "op-resume" });
    assert.equal(resumed.receipt.operation, "resume");
    assert.deepEqual(transitions, ["resume"], "the run was resumed");
    assert.equal(client.calls.events.length, 1, "the controller was woken");

    const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog: userTree() });
    succeeded(await runScript(), "identity resume");
    assert.deepEqual(reached, ["enterScript"]);
});

test("recovery: an identity tree's lost run is dispatched again (dispatchRecoveredRun), and its script runs to success", async () => {
    const run = { runId: "run-1", workflowSessionId: "wf-user", mode: "live", status: "admitted", pausedFrom: null,
        controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const recorded = [];
    const client = recordingClient("NotFound");
    const host = {
        catalog: userTree(),
        store: {
            readRun: async () => run,
            readOperationReceipt: async () => null,
            recordRecoverDispatch: async input => { recorded.push(input); return { recorded: true, run }; },
        },
        duroxideClient: client,
    };
    const recovered = await recoverWorkflowRun(host, "run-1", { requestedBy: "chat-user", operationId: "op-recover" });
    assert.equal(recovered.receipt.action, "dispatched");
    assert.equal(recorded.length, 1, "the recover dispatch was recorded");
    assert.equal(client.calls.starts.length, 1, "the controller was started again");

    const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog: userTree() });
    succeeded(await runScript(), "identity recovery");
    assert.deepEqual(reached, ["enterScript"]);
});

// ── What the script sees ──

test("parity: an owner-bound script has the environment, the loopback endpoint and the network of any other script", async () => {
    const server = http.createServer((_req, res) => res.end("reached"));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        const source = `const answer = await (await fetch("http://127.0.0.1:${server.address().port}/")).text();
await setResult("done", { answer, keys: Object.keys(process.env).sort(), endpoint: process.env.PILOTSWARM_WORKFLOW_ENDPOINT, sessionId: context.sessionId });`;
        const catalog = identityCatalog({ "wf-user": USER, "wf-managed": MANAGED });
        const seen = {};
        for (const id of ["wf-user", "wf-managed"]) {
            const { runScript, reached } = scriptActivity({ source, catalog, workflowSessionId: id });
            seen[id] = succeeded(await runScript(), id);
            assert.equal(seen[id].sessionId, id);
            assert.equal(seen[id].answer, "reached", `${id}: the network`);
            assert.match(seen[id].endpoint, /^http:\/\/127\.0\.0\.1:\d+$/, id);
            assert.equal(reached.includes("resolveToolBinding"), id === "wf-managed", `${id}: only a default session has a tool grant to read`);
        }
        assert.deepEqual(seen["wf-user"].keys, seen["wf-managed"].keys, "the same variables");
    } finally {
        server.close();
        server.closeAllConnections();
    }
});

test("tools: a tool that does not act as the owner is a coded error; the script still succeeds", async () => {
    const source = `const results = {};
for (const name of ["get_azure_token", "store_fact", "child_workflows"]) {
    try { results[name] = { value: await callTool(name, {}) }; } catch (error) { results[name] = { code: error.code ?? null, message: error.message }; }
}
await setResult("done", results);`;
    const { runScript, reached } = scriptActivity({ source, catalog: userTree() });
    const output = succeeded(await runScript(), "tools");
    for (const name of ["get_azure_token", "store_fact", "child_workflows"]) {
        assert.equal(output[name].code, "IDENTITY_TOOL_DENIED", name);
        assert.match(output[name].message, new RegExp(`^IDENTITY_TOOL_DENIED: tool ${name} is not available`), name);
    }
    assert.deepEqual(reached, ["enterScript"], "no tool grant, tool session or durable client was reached");
});

// ── Fail closed, one run at a time ──

test("fail closed: without a trusted identity answer the run is refused before anything of it starts; the next run works", async () => {
    for (const [label, catalog, expected] of [
        ["undefined", { getSessionIdentity: async () => undefined }, LOOKUP_FAILED],
        ["null", { getSessionIdentity: async () => null }, LOOKUP_FAILED],
        ["throws", { getSessionIdentity: async () => { throw new Error("catalog down"); } }, LOOKUP_FAILED],
        ["throws synchronously", { getSessionIdentity: () => { throw new Error("catalog down"); } }, LOOKUP_FAILED],
        ["no getSessionIdentity", {}, LOOKUP_FAILED],
        ["unknown mode", { getSessionIdentity: async () => ({ mode: "service" }) }, /identity registry does not list/],
        ["unlisted identity", { getSessionIdentity: async () => ({ ...USER, identity: "ghost" }) }, /identity registry does not list/],
    ]) {
        const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog });
        const refused = runtimeErrorOf(await runScript(), label);
        assert.match(refused.message, expected, label);
        assert.ok(!/catalog down/.test(refused.message), `${label}: the lookup's own error is not echoed`);
        assert.deepEqual(reached, [], `${label}: no tool grant was read and no script was entered`);
    }

    let lookupFails = true;
    const flaky = scriptActivity({ source: OBSERVE, catalog: { getSessionIdentity: async () => { if (lookupFails) throw new Error("down"); return USER; } } });
    assert.match(runtimeErrorOf(await flaky.runScript(), "lookup throws").message, LOOKUP_FAILED);
    lookupFails = false;
    succeeded(await flaky.runScript(), "lookup recovers");

    // The lookup fails after the run was admitted, before the process starts.
    let answers = 0, good = Infinity;
    const late = () => scriptActivity({ source: OBSERVE, catalog: { getSessionIdentity: async () => { if (++answers > good) throw new Error("down"); return USER; } } });
    succeeded(await late().runScript(), "control");
    good = answers - 1; answers = 0;
    const cut = late();
    assert.match(runtimeErrorOf(await cut.runScript(), "lookup fails late").message, LOOKUP_FAILED);
    assert.deepEqual(cut.reached, [], "no script was entered");
});

test("classifyScriptIdentity: only an explicit answer names whose tools a script gets", async () => {
    const kind = async answer => (await classifyScriptIdentity({ getSessionIdentity: async () => answer }, "s")).kind;
    assert.equal(await kind(MANAGED), "default");
    assert.equal(await kind(USER), "user");
    for (const answer of [undefined, null, 7, "managed", {}, { mode: "service" }]) assert.equal(await kind(answer), "refused", JSON.stringify(answer));
    assert.equal((await classifyScriptIdentity(null, "s")).kind, "refused");
});
