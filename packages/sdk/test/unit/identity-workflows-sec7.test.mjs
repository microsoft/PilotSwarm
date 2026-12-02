/**
 * IDS-SEC-04a (SEC7, workflows; WO-DEV-7 owner correction): tools and scripts still run in identity session trees
 * (getSessionIdentity mode "user"; children inherit it), but they never get the cluster managed identity or any worker
 * credential. Admission (start, test, resume, recover) is not refused for an identity tree; every script run is classified
 * by the runScript activity, which every start, resume, wake and recovery reaches:
 *   - no identity, or "managed": runs as always (loopback TCP endpoint, no namespace);
 *   - "user": runs credential-scrubbed: an allowlisted environment (PATH, LANG, LC_ALL, TZ, its folder as HOME/TMP and
 *     the run's four PILOTSWARM_WORKFLOW_* variables), file access only to its fresh folder, a private network namespace
 *     (unshare --net --map-root-user: no route to 169.254.169.254 or loopback) and the endpoint on a Unix socket;
 *   - any other answer, no lookup, or a lookup that throws: this run only is refused, IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE.
 * A scrubbed script's credential request (requestCredential, or a tool named like one) fails IDENTITY_USER_AUTH_UNAVAILABLE
 * (user auth does not exist yet; never the worker's identity); any other tool fails IDENTITY_TOOL_DENIED. Both reach the
 * script as an ordinary rejected callTool, so it can still finish.
 *
 * The harness is the runScript activity (registerWorkflow) over a fake store whose enterScript really starts the script
 * (runScriptNode, the real runner), as the old SEC7 tests drove the activity. Start, resume and recovery are reached as the
 * old tests reached them (applyWorkflowUpdate/startWorkflowTest, controlWorkflowRun resume, recoverWorkflowRun); they all
 * converge on the runScript activity, which is then driven for that run.
 *
 * Needs unshare (/usr/bin/unshare or /bin/unshare) and unprivileged user namespaces: without them the scrubbed tests FAIL.
 *
 * Run: node --test test/unit/identity-workflows-sec7.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { applyWorkflowUpdate, startWorkflowTest, controlWorkflowRun, recoverWorkflowRun } from "../../dist/workflow/service.js";
import { registerWorkflow, ROOT_SCOPE, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";

// Loaded on use, so the behavior tests below fail on behavior (not on a missing module) where the module does not exist.
const sandboxModule = () => import("../../dist/workflow/script-sandbox.js");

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
const USER = { mode: "user", provider: "test", subject: "ada", rootSessionId: "chat-user" };
const MANAGED = { mode: "managed", provider: null, subject: null, rootSessionId: "chat-managed" };

const SANDBOX_UNAVAILABLE = /^IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE:/;
const NETWORK_UNAVAILABLE = /^IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE: cannot guarantee the script has no route to credential endpoints \(network namespace isolation unavailable\)/;
const USER_AUTH_UNAVAILABLE = /^IDENTITY_USER_AUTH_UNAVAILABLE: this script needs user auth; user authentication is not available yet/;
const TOOL_DENIED = name => new RegExp(`^IDENTITY_TOOL_DENIED: tool ${name} is not available to scripts in identity sessions yet`);

/** The only variables a scrubbed script may see. */
const SCRUBBED_KEYS = new Set(["PATH", "LANG", "LC_ALL", "TZ", "HOME", "TMPDIR", "TMP", "TEMP", "PILOTSWARM_WORKFLOW_ENDPOINT",
    "PILOTSWARM_WORKFLOW_TOKEN", "PILOTSWARM_WORKFLOW_SESSION_ID", "PILOTSWARM_WORKFLOW_NODE_ID"]);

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

/** The output of OBSERVE shows a scrubbed run: a Unix-socket endpoint in its own folder and only the allowlisted variables. */
function assertScrubbed(output, what) {
    assert.match(String(output.endpoint), /^unix:\/.+\/pilotswarm\.sock$/, `${what}: the endpoint is a Unix socket (${output.endpoint})`);
    assert.equal(path.dirname(output.endpoint.slice(5)), output.home, `${what}: the socket is in the script's own folder`);
    const extra = output.keys.filter(key => !SCRUBBED_KEYS.has(key));
    assert.deepEqual(extra, [], `${what}: variables outside the allowlist: ${extra.join(", ")}`);
}

const userTree = () => identityCatalog({ "wf-user": USER, "chat-user": USER });

// ── Start, resume, recovery: admitted, then the script runs scrubbed ──

test("SEC7-W01 start: an identity tree's Start, publish_and_start and test are admitted, and its script runs (scrubbed) to success", async () => {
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
    assertScrubbed(output, "identity start");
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

test("SEC7-W02 resume: an identity tree's run is resumed and woken, and its script runs (scrubbed) to success", async () => {
    const { host, transitions, client } = pausedRunHost(userTree());
    const resumed = await controlWorkflowRun(host, "wf-user", { operation: "resume", runId: "run-1", reason: null },
        { actor: ACTOR, operationId: "op-resume" });
    assert.equal(resumed.receipt.operation, "resume");
    assert.deepEqual(transitions, ["resume"], "the run was resumed");
    assert.equal(client.calls.events.length, 1, "the controller was woken");

    const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog: userTree() });
    const output = succeeded(await runScript(), "identity resume");
    assertScrubbed(output, "identity resume");
    assert.deepEqual(reached, ["enterScript"]);
});

test("SEC7-W03 recovery: an identity tree's lost run is dispatched again (dispatchRecoveredRun), and its script runs (scrubbed) to success", async () => {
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
    const output = succeeded(await runScript(), "identity recovery");
    assertScrubbed(output, "identity recovery");
    assert.deepEqual(reached, ["enterScript"]);
});

// ── What a scrubbed script cannot reach ──

/** Fake worker credentials in process.env (and on disk) for the duration of `body`; all restored after. */
async function withFakeWorkerCredentials(body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec7-worker-creds-"));
    const tokenFile = path.join(dir, "azure-federated-token");
    const kubeconfig = path.join(dir, "kubeconfig");
    const secrets = { token: "FAKE-FEDERATED-TOKEN-sec7-0f1e2d", kube: "FAKE-KUBECONFIG-sec7-client-key-9a8b7c" };
    fs.writeFileSync(tokenFile, secrets.token);
    fs.writeFileSync(kubeconfig, `apiVersion: v1\nusers: [{ name: x, user: { token: ${secrets.kube} } }]\n`);
    const requests = [];
    const server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "FAKE-IMDS-ACCESS-TOKEN-sec7", expires_in: 3600 }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const planted = {
        AZURE_CLIENT_ID: "00000000-0000-0000-0000-0000000000c1", AZURE_TENANT_ID: "00000000-0000-0000-0000-0000000000t1",
        AZURE_FEDERATED_TOKEN_FILE: tokenFile, IDENTITY_ENDPOINT: `http://127.0.0.1:${port}/token`, IDENTITY_HEADER: "fake-identity-header",
        KUBECONFIG: kubeconfig, DATABASE_URL: "postgres://worker:fake-pw@db.invalid/ps", PGPASSWORD: "fake-pg-password",
        PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgres://cms:fake@cms.invalid/facts",
    };
    const before = Object.fromEntries(Object.keys(planted).map(key => [key, process.env[key]]));
    Object.assign(process.env, planted);
    try {
        return await body({ planted, tokenFile, kubeconfig, secrets, port, requests });
    } finally {
        for (const [key, value] of Object.entries(before)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        server.close();
        server.closeAllConnections?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("SEC7-W04 env: a scrubbed script sees none of the worker's credential variables, only the allowlisted keys", async () => {
    await withFakeWorkerCredentials(async ({ planted }) => {
        const { runScript } = scriptActivity({ source: OBSERVE, catalog: userTree() });
        const output = succeeded(await runScript(), "env");
        for (const key of Object.keys(planted)) assert.ok(!output.keys.includes(key), `${key} reached the script`);
        assertScrubbed(output, "env");
        for (const required of ["PILOTSWARM_WORKFLOW_ENDPOINT", "PILOTSWARM_WORKFLOW_TOKEN", "PILOTSWARM_WORKFLOW_SESSION_ID", "PILOTSWARM_WORKFLOW_NODE_ID", "HOME"]) {
            assert.ok(output.keys.includes(required), required);
        }
    });
});

test("SEC7-W05 files: a scrubbed script cannot read the token file, the kubeconfig, the service-account token or its own environ", async () => {
    await withFakeWorkerCredentials(async ({ tokenFile, kubeconfig, secrets }) => {
        const targets = [tokenFile, kubeconfig, "/var/run/secrets/kubernetes.io/serviceaccount/token", "/proc/self/environ"];
        const source = `const { readFileSync } = await import("node:fs");
const results = {};
for (const target of ${JSON.stringify(targets)}) {
    try { results[target] = { read: true, content: readFileSync(target, "utf8") }; }
    catch (error) { results[target] = { read: false, code: error.code ?? String(error) }; }
}
await setResult("done", results);`;
        const { runScript } = scriptActivity({ source, catalog: userTree() });
        const answer = await runScript();
        const output = succeeded(answer, "files");
        for (const target of targets) {
            assert.equal(output[target]?.read, false, `${target} was read`);
            assert.ok(["ERR_ACCESS_DENIED", "ENOENT"].includes(output[target].code), `${target}: ${output[target].code}`);
        }
        for (const secret of Object.values(secrets)) assert.ok(!answer.result.valueText.includes(secret), "no credential content leaked");
    });
});

test("SEC7-W06 token endpoint: a scrubbed script reaches neither a host token server on 127.0.0.1 nor 169.254.169.254", async () => {
    await withFakeWorkerCredentials(async ({ port, requests }) => {
        const source = `const results = {};
for (const [name, url, headers] of [
    ["host", "http://127.0.0.1:${port}/token", {}],
    ["imds", "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/", { Metadata: "true" }],
]) {
    try {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
        results[name] = { ok: true, status: response.status, body: await response.text() };
    } catch (error) {
        results[name] = { ok: false, error: String(error?.cause?.code ?? error?.name ?? error) };
    }
}
await setResult("done", results);`;
        const { runScript } = scriptActivity({ source, catalog: userTree() });
        const answer = await runScript();
        const output = succeeded(answer, "network");
        assert.equal(output.host?.ok, false, `the host token server answered: ${JSON.stringify(output.host)}`);
        assert.equal(output.imds?.ok, false, `the metadata endpoint answered: ${JSON.stringify(output.imds)}`);
        assert.ok(!answer.result.valueText.includes("FAKE-IMDS-ACCESS-TOKEN-sec7"), "no token reached the script");
        assert.deepEqual(requests, [], "the host token server received no request");
    });
});

test("SEC7-W07 credential request: requestCredential and get_azure_token fail IDENTITY_USER_AUTH_UNAVAILABLE, other tools IDENTITY_TOOL_DENIED; the script still succeeds", async () => {
    const source = `const results = {};
const attempt = async (label, call) => {
    try { results[label] = { resolved: true, value: await call() }; }
    catch (error) { results[label] = { resolved: false, code: error.code ?? null, message: error.message }; }
};
await attempt("requestCredential", () => requestCredential("https://management.azure.com/.default"));
await attempt("get_azure_token", () => callTool("get_azure_token", {}));
await attempt("store_fact", () => callTool("store_fact", { key: "k", value: "v" }));
await attempt("child_workflows", () => callTool("child_workflows", {}));
await setResult("done", results);`;
    const { runScript, reached } = scriptActivity({ source, catalog: userTree() });
    const output = succeeded(await runScript(), "credential request");
    for (const label of ["requestCredential", "get_azure_token"]) {
        assert.equal(output[label]?.resolved, false, `${label} resolved`);
        assert.match(output[label].message, USER_AUTH_UNAVAILABLE, label);
        assert.equal(output[label].code, "IDENTITY_USER_AUTH_UNAVAILABLE", label);
    }
    for (const label of ["store_fact", "child_workflows"]) {
        assert.equal(output[label]?.resolved, false, `${label} resolved`);
        assert.match(output[label].message, TOOL_DENIED(label), label);
        assert.equal(output[label].code, "IDENTITY_TOOL_DENIED", label);
    }
    assert.deepEqual(reached, ["enterScript"], "no tool grant, tool session or durable client was reached");
});

// ── Fail closed, one run at a time ──

test("SEC7-W08 fail closed for one run: no namespace, or no identity, refuses that run; the next run in the same tree succeeds", async () => {
    const sandbox = await sandboxModule();
    const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog: userTree() });
    sandbox.__setScriptSandboxProbeForTests(async () => ({ ok: false, reason: "test: network namespaces are off" }));
    try {
        const refused = runtimeErrorOf(await runScript(), "probe fails");
        assert.match(refused.message, NETWORK_UNAVAILABLE);
        assert.deepEqual(reached, [], "the refused run was not entered");
    } finally {
        sandbox.__setScriptSandboxProbeForTests(null);
    }
    assertScrubbed(succeeded(await runScript(), "after the probe is restored"), "after the probe is restored");

    let lookupFails = true;
    const flaky = { getSessionIdentity: async () => { if (lookupFails) throw new Error("catalog down"); return USER; } };
    const second = scriptActivity({ source: OBSERVE, catalog: flaky });
    const refused = runtimeErrorOf(await second.runScript(), "lookup throws");
    assert.match(refused.message, SANDBOX_UNAVAILABLE);
    assert.deepEqual(second.reached, [], "nothing past the identity check was reached");
    lookupFails = false;
    assertScrubbed(succeeded(await second.runScript(), "lookup recovers"), "lookup recovers");

    for (const [label, catalog] of [
        ["no getSessionIdentity", {}],
        ["unknown mode", { getSessionIdentity: async () => ({ mode: "service" }) }],
    ]) {
        const third = scriptActivity({ source: OBSERVE, catalog });
        const answer = runtimeErrorOf(await third.runScript(), label);
        assert.match(answer.message, SANDBOX_UNAVAILABLE, label);
        assert.deepEqual(third.reached, [], label);
    }
});

test("SEC7-W09 control: a managed session's script runs as before: loopback TCP endpoint, no namespace, no probe", async () => {
    const sandbox = await sandboxModule();
    // A failing probe changes nothing for a run that is not scrubbed.
    sandbox.__setScriptSandboxProbeForTests(async () => ({ ok: false, reason: "test: must not be consulted" }));
    try {
        // WO-DEV-8 (SEC8): an unknown (null) identity no longer runs as managed; identity-workflows-sec8 S01 covers its refusal.
        for (const [label, identity] of [["managed", MANAGED]]) {
            const source = `let credential;
try { await requestCredential("scope"); credential = "resolved"; } catch (error) { credential = error.message; }
await setResult("done", { keys: Object.keys(process.env).sort(), endpoint: process.env.PILOTSWARM_WORKFLOW_ENDPOINT, credential });`;
            const { runScript, reached } = scriptActivity({ source, catalog: { getSessionIdentity: async () => identity }, workflowSessionId: "wf-managed" });
            const output = succeeded(await runScript(), label);
            assert.match(output.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/, `${label}: the loopback endpoint, reachable only outside a namespace`);
            assert.ok(output.keys.includes("NO_COLOR"), `${label}: the unscrubbed environment as before`);
            assert.match(output.credential, /^CREDENTIAL_REQUEST_UNSUPPORTED: scripts cannot request credentials/, label);
            assert.ok(reached.includes("resolveToolBinding"), `${label}: its tool grant is read as before`);
        }
    } finally {
        sandbox.__setScriptSandboxProbeForTests(null);
    }
});

// ── Pure helpers ──

test("SEC7-W10 env denylist: a crafted scrubbed environment carrying a credential is refused", async () => {
    const { buildScrubbedScriptEnv, scrubbedEnvProblem } = await sandboxModule();
    const worker = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", AZURE_CLIENT_ID: "x", AZURE_FEDERATED_TOKEN_FILE: "/var/run/token", KUBECONFIG: "/kube/config",
        DATABASE_URL: "postgres://x", GITHUB_TOKEN: "x", PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgres://y" };
    const env = buildScrubbedScriptEnv({ workDir: "/tmp/pilotswarm-script-x", endpoint: "unix:/tmp/pilotswarm-script-x/pilotswarm.sock",
        token: "t", sessionId: "s", nodeId: "n" }, worker);
    assert.deepEqual(Object.keys(env).sort(), ["HOME", "LANG", "PATH", "PILOTSWARM_WORKFLOW_ENDPOINT", "PILOTSWARM_WORKFLOW_NODE_ID",
        "PILOTSWARM_WORKFLOW_SESSION_ID", "PILOTSWARM_WORKFLOW_TOKEN", "TEMP", "TMP", "TMPDIR"]);
    assert.equal(scrubbedEnvProblem(env, worker), null, "the built environment passes");
    for (const [label, extra] of [
        ["AZURE_X", { AZURE_X: "1" }], ["IDENTITY_ENDPOINT", { IDENTITY_ENDPOINT: "http://x" }], ["KUBECONFIG", { KUBECONFIG: "/k" }],
        ["PGPASSWORD", { PGPASSWORD: "p" }], ["DATABASE_URL", { DATABASE_URL: "postgres://x" }], ["MY_API_KEY", { MY_API_KEY: "k" }],
        ["SOME_SECRET", { SOME_SECRET: "s" }], ["lowercase github", { github_token: "g" }],
        ["another PILOTSWARM key", { PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgres://y" }], ["PILOTSWARM_OTHER", { PILOTSWARM_OTHER: "1" }],
        ["a value naming the token file", { HOME: "/var/run/token" }], ["a value naming the kubeconfig", { PATH: "/usr/bin:/kube/config" }],
    ]) {
        assert.notEqual(scrubbedEnvProblem({ ...env, ...extra }, worker), null, `${label} was not refused`);
    }
});

test("SEC7-W11 helpers: identity classification, credential-like tool names and the permission flags", async () => {
    const { classifyScriptIdentity, looksLikeCredentialTool, scrubbedPermissionProblem } = await sandboxModule();
    assert.equal((await classifyScriptIdentity({ getSessionIdentity: async () => MANAGED }, "s")).kind, "managed");
    assert.equal((await classifyScriptIdentity({ getSessionIdentity: async () => USER }, "s")).kind, "user");
    for (const catalog of [{}, null, { getSessionIdentity: async () => null }, { getSessionIdentity: async () => { throw new Error("down"); } }, { getSessionIdentity: async () => ({ mode: "service" }) }]) {
        const result = await classifyScriptIdentity(catalog, "s");
        assert.equal(result.kind, "refused");
        assert.match(result.message, SANDBOX_UNAVAILABLE);
    }
    for (const name of ["get_azure_token", "AzureCliCredential", "kubectl", "keyvault_get", "imds", "login", "get_access_token", "__pilotswarm_credential__"]) {
        assert.equal(looksLikeCredentialTool(name), true, name);
    }
    for (const name of ["store_fact", "read_canvas", "child_workflows"]) assert.equal(looksLikeCredentialTool(name), false, name);

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"));
    try {
        fs.writeFileSync(path.join(workDir, "script.mjs"), "");
        const good = ["--permission", `--allow-fs-read=${workDir}`, `--allow-fs-write=${workDir}`, path.join(workDir, "script.mjs")];
        assert.equal(scrubbedPermissionProblem(good, workDir, ["script.mjs"]), null);
        for (const flag of ["--allow-child-process", "--allow-worker", "--allow-addons", "--allow-wasi", "--allow-fs-read=/", `--allow-fs-read=${os.homedir()}`]) {
            assert.notEqual(scrubbedPermissionProblem([...good.slice(0, 3), flag, good[3]], workDir, ["script.mjs"]), null, flag);
        }
        assert.notEqual(scrubbedPermissionProblem(good.slice(1), workDir, ["script.mjs"]), null, "no --permission");
        fs.writeFileSync(path.join(workDir, "planted"), "");
        assert.notEqual(scrubbedPermissionProblem(good, workDir, ["script.mjs"]), null, "a folder that is not fresh");
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
    assert.notEqual(scrubbedPermissionProblem(["--permission"], "/etc", []), null, "a folder outside the temp folder");
});
