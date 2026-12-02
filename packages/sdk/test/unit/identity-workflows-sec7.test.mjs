/**
 * IDS-SEC-04a (SEC7, workflows): a Workflow run executes script states (and their tools and children) with the worker's
 * authority, not the person's, so no Workflow runs in an identity session tree (getSessionIdentity mode "user"; children
 * inherit it). Admission (create, start, test, resume, recover) is refused before anything is written or dispatched, and
 * the runScript activity, which every start, resume, wake and recovery reaches, refuses before the tool grant is read, the
 * script is entered or any process starts. It fails closed: a catalog that cannot say (no getSessionIdentity) or a lookup
 * that throws is a refusal. An unknown session (null) and a managed session keep today's behavior.
 *
 * These tests use only existing public functions (no new export), so at the pre-fix commit they fail on behavior.
 *
 * Run: node --test test/unit/identity-workflows-sec7.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { createWorkflow, applyWorkflowUpdate, startWorkflowTest, controlWorkflowRun, recoverWorkflowRun } from "../../dist/workflow/service.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";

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

const ACTOR = { kind: "system", name: "identity-workflows-sec7" };
const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
const USER = { mode: "user", provider: "test", subject: "ada", rootSessionId: "chat-user" };
const MANAGED = { mode: "managed", provider: null, subject: null, rootSessionId: "chat-managed" };

/** A catalog whose identity lookup says `identities[id]` (null for any other id), recording every lookup. */
function identityCatalog(identities, extra = {}) {
    const lookups = [];
    return {
        lookups,
        getSessionIdentity: async id => { lookups.push(id); return identities[id] ?? null; },
        ...extra,
    };
}

/** A duroxide client that records every start and every queued event (nothing must be dispatched or woken). */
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

function assertDenied(error, what) {
    assert.ok(error, `${what}: it was not refused`);
    assert.equal(error.code, IDENTITY_SESSION_DENIED, `${what}: ${error.message}`);
    assert.equal(error.status, 403, what);
    assert.match(error.message, /^IDENTITY_SESSION_DENIED: Workflows cannot run in an identity session tree/, what);
}

/** A store with one revision of SCRIPT_YAML (draft or published) that records every write the admission paths make. */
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

test("SEC7-W01 createWorkflow for an identity owner (scripts on) is refused before the claim; nothing is dispatched", async () => {
    for (const [label, identities] of [["identity parent", { "chat-user": USER }], ["identity Workflow id", { "wf-new": USER }]]) {
        const claims = [];
        const client = recordingClient();
        const catalog = identityCatalog(identities, {
            getSession: async () => null,
            getSessionCreationConfig: async () => null,
            createWorkflowSession: async (id) => { claims.push(id); throw new Error("claim reached"); },
        });
        const host = { catalog, store: { readDefinition: async () => null }, duroxideClient: client, scripts: true };
        for (const extra of [{ publish: true, start: { inputs: {} } }, { publish: false }]) {
            const error = await refusal(createWorkflow(host, { workflowSessionId: "wf-new", parentSessionId: "chat-user", yaml: SCRIPT_YAML,
                actor: ACTOR, operationId: `op-${label}-${extra.publish}`, ...extra }));
            assertDenied(error, `${label} ${JSON.stringify(extra)}`);
        }
        assert.deepEqual(claims, [], `${label}: no session row was claimed`);
        assert.deepEqual(client.calls, { starts: [], events: [] }, `${label}: nothing was dispatched`);
    }
});

test("SEC7-W02 applyWorkflowUpdate start and publish_and_start of an identity Workflow are refused before the store writes", async () => {
    for (const [published, command] of [
        [true, { operation: "start", definitionHash: COMPILED.yamlSha256, inputs: {} }],
        [false, { operation: "publish_and_start", expectedRevision: 1, definitionHash: COMPILED.yamlSha256, inputs: {} }],
    ]) {
        const store = definitionStore({ published });
        const client = recordingClient();
        const host = { catalog: identityCatalog({ "wf-user": USER }), store, duroxideClient: client, scripts: true };
        const error = await refusal(applyWorkflowUpdate(host, "wf-user", command, { actor: ACTOR, operationId: `op-${command.operation}` }));
        assertDenied(error, command.operation);
        assert.deepEqual(store.writes, [], `${command.operation}: nothing was published or started`);
        assert.deepEqual(client.calls.starts, [], `${command.operation}: no controller was started`);
    }
});

test("SEC7-W03 startWorkflowTest of an identity Workflow is refused before the test run is stored", async () => {
    const store = definitionStore();
    const client = recordingClient();
    const host = { catalog: identityCatalog({ "wf-user": USER }), store, duroxideClient: client, scripts: true };
    const error = await refusal(startWorkflowTest(host, "wf-user", { expectedRevision: 1, definitionHash: COMPILED.yamlSha256, inputs: {},
        agentMode: "mocked", fixtures: [] }, { actor: ACTOR, operationId: "op-test" }));
    assertDenied(error, "test");
    assert.deepEqual(store.writes, []);
    assert.deepEqual(client.calls.starts, []);
});

/** One paused live run of `workflowSessionId`, with a store that records pause and resume. */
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
    return { host, run, transitions, client };
}

test("SEC7-W04 resume of an identity Workflow's run (controlWorkflowRun) is refused and wakes nothing; pause stays allowed", async () => {
    const { host, run, transitions, client } = pausedRunHost(identityCatalog({ "wf-user": USER }));
    const error = await refusal(controlWorkflowRun(host, "wf-user", { operation: "resume", runId: "run-1", reason: null },
        { actor: ACTOR, operationId: "op-resume" }));
    assertDenied(error, "resume");
    assert.deepEqual(transitions, [], "the run was not resumed");
    assert.deepEqual(client.calls.events, [], "the controller was not woken");
    // Stopping work stays allowed: a pause of a running run goes through.
    run.status = "running";
    const paused = await controlWorkflowRun(host, "wf-user", { operation: "pause", runId: "run-1", reason: null },
        { actor: ACTOR, operationId: "op-pause" });
    assert.equal(paused.receipt.operation, "pause");
    assert.deepEqual(transitions, ["pause"]);
});

test("SEC7-W05 recover of an identity Workflow's lost run (recoverWorkflowRun) is refused before its dispatch is recorded or started", async () => {
    const run = { runId: "run-1", workflowSessionId: "wf-user", mode: "live", status: "admitted", pausedFrom: null,
        controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const recorded = [];
    const client = recordingClient("NotFound");
    const host = {
        catalog: identityCatalog({ "wf-user": USER }),
        store: {
            readRun: async () => run,
            readOperationReceipt: async () => null,
            recordRecoverDispatch: async input => { recorded.push(input); return { recorded: true, run }; },
        },
        duroxideClient: client,
    };
    const error = await refusal(recoverWorkflowRun(host, "run-1", { requestedBy: "chat-user", operationId: "op-recover" }));
    assertDenied(error, "recover");
    assert.deepEqual(recorded, [], "no recover dispatch was recorded");
    assert.deepEqual(client.calls.starts, [], "no controller was started");
});

// ── The runScript activity (every start, resume, wake and recovery of a script state reaches it) ──

/**
 * The runScript activity over a fake store with one live run of `workflowSessionId` at its script state, and deps that
 * record whether the tool grant was read, a tool session was opened or the script was entered.
 */
function scriptActivity(catalog, workflowSessionId = "wf-user") {
    const reached = [];
    const run = { runId: "run-1", workflowSessionId, mode: "live", status: "running", pausedFrom: null, revision: 1,
        irSha256: COMPILED.irSha256, controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const known = {
        readNodeExecution: async id => ({ nodeExecutionId: id, runId: "run-1", nodeId: "poll", nodeType: "script", ordinal: 1, state: "pending" }),
        readRun: async () => run,
        readRevisionIr: async () => COMPILED.ir,
        enterScript: async () => { reached.push("enterScript"); throw new Error("enterScript reached"); },
        readTestFixtures: async () => { reached.push("readTestFixtures"); return []; },
    };
    // Anything else of the store is a write or a read the refusal must not reach.
    const store = new Proxy(known, { get: (target, name) => {
        if (name in target) return target[name];
        if (typeof name === "symbol" || name === "then") return undefined;
        return async () => { reached.push(`store.${String(name)}`); throw new Error(`store.${String(name)} was used`); };
    } });
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store, catalog, enabled: () => true,
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); throw new Error("resolveToolBinding reached"); },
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

function assertForbiddenResult(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.outcome, "forbidden", what);
    assert.equal(answer.result.resultKind, "runtime_error", what);
    assert.match(answer.result.valueText, /IDENTITY_SESSION_DENIED: Workflows cannot run in an identity session tree/, what);
}

const BASE_CATALOG = { getSession: async () => null, getSessionEvents: async () => [] };

test("SEC7-W06 runScript of an identity Workflow's run returns forbidden; no grant is read, no tool session opened, no script entered", async () => {
    const { runScript, reached } = scriptActivity({ ...BASE_CATALOG, getSessionIdentity: async id => (id === "wf-user" ? USER : null) });
    let answer;
    try { answer = await runScript(); } catch (error) { assert.fail(`runScript was not refused: ${error.message}`); }
    assertForbiddenResult(answer, "identity run");
    assert.deepEqual(reached, [], "nothing past the identity check was reached");
});

test("SEC7-W07 runScript fails closed when the identity cannot be read (no getSessionIdentity, or a lookup that throws)", async () => {
    for (const [label, catalog] of [
        ["no getSessionIdentity", { ...BASE_CATALOG }],
        ["lookup throws", { ...BASE_CATALOG, getSessionIdentity: async () => { throw new Error("catalog down"); } }],
    ]) {
        const { runScript, reached } = scriptActivity(catalog);
        let answer;
        try { answer = await runScript(); } catch (error) { assert.fail(`${label}: runScript was not refused: ${error.message}`); }
        assertForbiddenResult(answer, label);
        assert.deepEqual(reached, [], `${label}: nothing past the identity check was reached`);
    }
});

test("SEC7-W08 control: runScript of a managed (or unknown) session's run goes past the identity check to its tool grant", async () => {
    for (const [label, identity] of [["managed", MANAGED], ["unknown", null]]) {
        const { runScript, reached } = scriptActivity({ ...BASE_CATALOG, getSessionIdentity: async () => identity }, "wf-managed");
        const error = await refusal(runScript());
        assert.equal(error?.message, "resolveToolBinding reached", `${label}: ${error?.message}`);
        assert.deepEqual(reached, ["resolveToolBinding"], label);
    }
});
