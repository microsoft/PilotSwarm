/**
 * "Most restrictive wins" for identity-tree Workflow scripts:
 *   (a) only an explicit, successful { mode: "default" } identity answer runs a script normally; a lookup that is missing,
 *       throws, answers null/undefined or anything unknown refuses that run (IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE:
 *       IDENTITY_LOOKUP_FAILED) before it is entered, never with the worker's authority;
 *   (b) a scrubbed (identity-tree) script runs under a kernel-enforced file boundary: Landlock via util-linux setpriv inside
 *       the unshare'd user+network namespace, confirmed per run by a preflight child (no Node --permission) that must be
 *       denied EACCES/EPERM for /, a system file and the work folder's parent, and must write+read its work folder. No
 *       setpriv, no Landlock, or anything visible refuses the run (IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE); no fallback;
 *   (c) start, resume and recovery of a no-auth script in an identity tree still succeed under that boundary.
 * Landlock ABI >= 3 is pinned (no weaker retry), a seccomp filter refuses AF_UNIX sockets,
 * and the endpoint is the inherited pipe fd 4 ("fd:4"), not a socket in the work folder.
 *
 * Harness: the runScript activity (registerWorkflow) over a fake store whose enterScript really starts the script (the
 * real runner), as identity-workflows-isolation does. "reached" records enterScript, so [] proves no script was spawned.
 *
 * Needs Linux with unshare + setpriv (util-linux, with --landlock-*) and unprivileged user namespaces + Landlock: without
 * them S04 and S06 FAIL (by design: the sandbox refuses).
 *
 * Run: node --test test/unit/identity-workflows-discovery.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { applyWorkflowUpdate, controlWorkflowRun, recoverWorkflowRun } from "../../dist/workflow/service.js";
import { registerWorkflow, ROOT_SCOPE, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";

// These trees are bound to identities the deployment lists; an unlisted one is refused before any script runs.
registerRunAsMeIdentities();

// Loaded on use, so the behavior tests below fail on behavior (not on a missing export) where the code does not exist yet.
const sandboxModule = () => import("../../dist/workflow/script-sandbox.js");
/** Set the sandbox's test knobs, where the code has them (on older code this is a no-op, and the test fails on behavior). */
async function setSandboxOptions(options) {
    const sandbox = await sandboxModule();
    sandbox.__setScriptSandboxForTests?.(options);
}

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

const ACTOR = { kind: "system", name: "identity-workflows-discovery" };
const USER = { mode: "user", provider: "test", subject: "ada", rootSessionId: "chat-user", identity: "user", binding: "owner-token-broker" };
const MANAGED = { mode: "default", provider: null, subject: null, rootSessionId: "chat-managed", identity: "default", binding: "ambient" };

const SANDBOX_UNAVAILABLE = /^IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE:/;
const LOOKUP_FAILED = /^IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE: IDENTITY_LOOKUP_FAILED: /;
const FS_BOUNDARY_UNAVAILABLE = /^IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE: cannot confirm a kernel-enforced file boundary for the script/;
const KERNEL_DENIAL = ["EACCES", "EPERM"];

const OBSERVE = `await setResult("done", { keys: Object.keys(process.env).sort(), endpoint: process.env.PILOTSWARM_WORKFLOW_ENDPOINT ?? null,
    sessionId: context.sessionId, home: process.env.HOME ?? null });`;

/** A no-auth script that also uses its own folder (write, read back). */
const NO_AUTH = `const { writeFileSync, readFileSync } = await import("node:fs");
const file = process.env.HOME + "/note.txt";
writeFileSync(file, "kept");
await setResult("done", { endpoint: process.env.PILOTSWARM_WORKFLOW_ENDPOINT ?? null, home: process.env.HOME ?? null,
    note: readFileSync(file, "utf8"), sessionId: context.sessionId });`;

function identityCatalog(identities) {
    return { getSessionIdentity: async id => identities[id] ?? null };
}
const userTree = () => identityCatalog({ "wf-user": USER, "chat-user": USER });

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

/** The runScript activity with one run of `workflowSessionId` at script state `poll` (source `source`). */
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

function succeeded(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.resultKind, "business", `${what}: ${answer.result.valueText}`);
    assert.equal(answer.result.outcome, "done", what);
    return JSON.parse(answer.result.valueText);
}

function runtimeErrorOf(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.resultKind, "runtime_error", `${what}: ${answer.result.valueText}`);
    return JSON.parse(answer.result.valueText);
}

function assertScrubbedEndpoint(output, what) {
    // The endpoint is the inherited pipe (fd 4), never a socket in (or reachable from) the script's folder.
    assert.equal(output.endpoint, "fd:4", `${what}: the endpoint is the inherited pipe (${output.endpoint})`);
    assert.ok(typeof output.home === "string" && output.home.length > 0, `${what}: the script has its own folder`);
}

// ── (a) Identity lookup: most restrictive wins ──

test("a missing identity (lookup answers undefined or null) refuses the run; no script is spawned", async () => {
    for (const [label, catalog] of [
        ["undefined", { getSessionIdentity: async () => undefined }],
        ["null", { getSessionIdentity: async () => null }],
    ]) {
        const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog, workflowSessionId: "wf-missing" });
        const refused = runtimeErrorOf(await runScript(), label);
        assert.match(refused.message, LOOKUP_FAILED, label);
        assert.deepEqual(reached, [], `${label}: no tool grant was read and no script was entered or spawned`);
    }
    const { classifyScriptIdentity } = await sandboxModule();
    for (const answer of [undefined, null, 7, "managed", {}, { mode: "service" }]) {
        const result = await classifyScriptIdentity({ getSessionIdentity: async () => answer }, "s");
        assert.equal(result.kind, "refused", JSON.stringify(answer));
        assert.match(result.message, LOOKUP_FAILED, JSON.stringify(answer));
    }
});

test("a failed identity lookup (throws, or no lookup at all) refuses the run with IDENTITY_LOOKUP_FAILED; no script is spawned", async () => {
    for (const [label, catalog] of [
        ["throws", { getSessionIdentity: async () => { throw new Error("catalog down"); } }],
        ["throws synchronously", { getSessionIdentity: () => { throw new Error("catalog down"); } }],
        ["no lookup", {}],
    ]) {
        const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog, workflowSessionId: "wf-failed" });
        const refused = runtimeErrorOf(await runScript(), label);
        assert.match(refused.message, LOOKUP_FAILED, label);
        assert.ok(!/catalog down/.test(refused.message), `${label}: the lookup's own error is not echoed`);
        assert.deepEqual(reached, [], `${label}: no tool grant was read and no script was entered or spawned`);
    }
});

test("regression: an explicit managed identity still runs managed (loopback TCP, no namespace, no boundary consulted)", async () => {
    const sandbox = await sandboxModule();
    sandbox.__setScriptSandboxProbeForTests(async () => ({ ok: false, reason: "test: must not be consulted" }));
    await setSandboxOptions({ setpriv: "/nonexistent/setpriv", preflight: async () => { throw new Error("test: must not be consulted"); } });
    try {
        const { runScript, reached } = scriptActivity({ source: `let credential;
try { await requestCredential("scope"); credential = "resolved"; } catch (error) { credential = error.message; }
await setResult("done", { keys: Object.keys(process.env).sort(), endpoint: process.env.PILOTSWARM_WORKFLOW_ENDPOINT, credential });`,
            catalog: identityCatalog({ "wf-managed": MANAGED }), workflowSessionId: "wf-managed" });
        const output = succeeded(await runScript(), "default");
        assert.match(output.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/, "the loopback endpoint, as before");
        assert.ok(output.keys.includes("NO_COLOR"), "the unscrubbed environment, as before");
        assert.match(output.credential, /^CREDENTIAL_REQUEST_UNSUPPORTED: scripts cannot request credentials/, "a credential request is still refused");
        assert.ok(reached.includes("resolveToolBinding"), "its tool grant is read, as before");
        assert.ok(reached.includes("enterScript"));
    } finally {
        sandbox.__setScriptSandboxProbeForTests(null);
        await setSandboxOptions(null);
    }
});

// ── (b) The kernel file boundary ──

/** A script that reads `outside`, /proc/self/environ and lists /, and reports each error code; and uses its own folder. */
function boundarySource(outside) {
    return `const fs = await import("node:fs");
const results = {};
const attempt = (name, fn) => { try { results[name] = { visible: true, value: String(fn()).slice(0, 200) }; }
    catch (error) { results[name] = { visible: false, code: error.code ?? String(error) }; } };
attempt("outside", () => fs.readFileSync(${JSON.stringify(outside)}, "utf8"));
attempt("environ", () => fs.readFileSync("/proc/self/environ", "utf8"));
attempt("root", () => fs.readdirSync("/").join(","));
attempt("etc", () => fs.readFileSync(fs.existsSync("/etc/passwd") ? "/etc/passwd" : "/etc/hostname", "utf8"));
fs.writeFileSync(process.env.HOME + "/own.txt", "mine");
results.own = fs.readFileSync(process.env.HOME + "/own.txt", "utf8");
await setResult("done", results);`;
}

/** A plain ES module (no PilotSwarm prelude) that makes the same reads as boundarySource and uses its own folder. */
function kernelProbeSource(outside, ownFile) {
    return `import fs from "node:fs";
const results = {};
const attempt = (name, fn) => { try { results[name] = { visible: true, value: String(fn()).slice(0, 200) }; }
    catch (error) { results[name] = { visible: false, code: error.code ?? String(error) }; } };
attempt("outside", () => fs.readFileSync(${JSON.stringify(outside)}, "utf8"));
attempt("environ", () => fs.readFileSync("/proc/self/environ", "utf8"));
attempt("root", () => fs.readdirSync("/").join(","));
attempt("etc", () => fs.readFileSync(fs.existsSync("/etc/passwd") ? "/etc/passwd" : "/etc/hostname", "utf8"));
try {
    fs.writeFileSync(${JSON.stringify(ownFile)}, "mine");
    results.own = fs.readFileSync(${JSON.stringify(ownFile)}, "utf8");
} catch (error) { results.own = "failed: " + (error.code ?? String(error)); }
process.stdout.write(JSON.stringify(results) + "\\n");
`;
}

test("an identity script cannot read outside its folder at the OS level (kernel EACCES/EPERM, not Node's ERR_ACCESS_DENIED); the kernel-alone proof runs the same bounded command directly, without --permission", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idtest8-outside-"));
    const outside = path.join(dir, "worker-secret.txt");
    const secret = "FAKE-OUTSIDE-SECRET-idtest8-5a4b3c";
    fs.writeFileSync(outside, secret);
    // The kernel boundary alone: the confirmed unshare + setpriv Landlock command the runner uses, run directly on a plain
    // script WITHOUT Node's --permission (no production switch turns the permission model off), so any denial is the kernel's.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "idtest8-kernel-"));
    let confirmed = null;
    try {
        fs.chmodSync(workDir, 0o700);
        const { spawnSync } = await import("node:child_process");
        const { scriptSandboxAvailable, confirmScriptFsBoundary, boundedSpawn } = await sandboxModule();
        assert.equal(process.platform, "linux", "the kernel boundary needs Linux (by design this test fails elsewhere)");
        const available = await scriptSandboxAvailable();
        assert.ok(available.ok, `the network sandbox is unavailable: ${available.reason}`);
        confirmed = await confirmScriptFsBoundary(available.unshare, workDir);
        assert.ok(confirmed.ok, `the file boundary was not confirmed: ${confirmed.reason}`);
        const probePath = path.join(workDir, "probe.mjs");
        fs.writeFileSync(probePath, kernelProbeSource(outside, path.join(workDir, "own.txt")), { mode: 0o600 });
        const { command, args } = boundedSpawn(available.unshare, confirmed.boundary, [probePath]);
        assert.ok(!args.includes("--permission"), "the kernel-alone run has no Node permission model");
        const ran = spawnSync(command, args, { cwd: workDir, env: { PATH: process.env.PATH }, timeout: 20000, encoding: "utf8" });
        assert.equal(ran.status, 0, `the bounded probe failed (status ${ran.status}, signal ${ran.signal}): ${String(ran.stderr).slice(0, 300)}`);
        const lines = String(ran.stdout).trim().split("\n");
        const output = JSON.parse(lines[lines.length - 1]);
        for (const target of ["outside", "environ", "root", "etc"]) {
            assert.equal(output[target]?.visible, false, `${target} was visible: ${JSON.stringify(output[target])}`);
            assert.ok(KERNEL_DENIAL.includes(output[target].code), `${target}: ${output[target].code} is not a kernel denial`);
        }
        assert.equal(output.own, "mine", "the script's own folder is readable and writable");
        assert.ok(!String(ran.stdout).includes(secret), "the outside file's content did not leak");
    } finally {
        if (confirmed?.ok) confirmed.cleanup(); // removes the seccomp filter's private folder
        fs.rmSync(workDir, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }

    // With Node's permission model on as well (the default), the same reads are still refused.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "idtest8-outside-"));
    const outside2 = path.join(dir2, "worker-secret.txt");
    fs.writeFileSync(outside2, secret);
    try {
        const { runScript } = scriptActivity({ source: boundarySource(outside2), catalog: userTree() });
        const answer = await runScript();
        const output = succeeded(answer, "both boundaries");
        for (const target of ["outside", "environ", "root", "etc"]) assert.equal(output[target]?.visible, false, target);
        assert.ok(!answer.result.valueText.includes(secret), "the outside file's content did not leak");
    } finally {
        fs.rmSync(dir2, { recursive: true, force: true });
    }
});

test("a boundary that cannot be confirmed refuses the run (IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE); the script is not executed", async () => {
    const preflightInputs = [];
    const report = overrides => async input => { preflightInputs.push(input); return { root: "EACCES", file: "EACCES", parent: "EACCES",
        environ: "EACCES", write: "ok", targets: Object.fromEntries(input.sensitiveTargets.map(target => [target.path, "EACCES"])),
        sockets: { pathname: "EACCES", abstract: "EACCES", create: "EACCES" }, envLeak: [], ...overrides }; };
    for (const [label, options, reasonPattern] of [
        ["no setpriv", { setpriv: "/nonexistent/idtest8/setpriv" }, /setpriv/],
        ["/ is visible", { preflight: report({ root: "visible" }) }, /listing \//],
        ["only Node denied /", { preflight: report({ root: "ERR_ACCESS_DENIED" }) }, /listing \//],
        ["a system file is readable", { preflight: report({ file: "visible" }) }, /system file/],
        ["the parent is listable", { preflight: report({ parent: "visible" }) }, /parent/],
        ["the folder is not writable", { preflight: report({ write: "EACCES" }) }, /writable/],
        ["the preflight fails", { preflight: async () => { throw new Error("landlock_create_ruleset: not supported"); } }, /preflight failed/],
        ["no report", { preflight: async () => null }, /no report/],
    ]) {
        await setSandboxOptions(options);
        try {
            const { runScript, reached } = scriptActivity({ source: OBSERVE, catalog: userTree() });
            const refused = runtimeErrorOf(await runScript(), label);
            assert.match(refused.message, SANDBOX_UNAVAILABLE, label);
            assert.match(refused.message, FS_BOUNDARY_UNAVAILABLE, label);
            assert.match(refused.message, reasonPattern, `${label}: ${refused.message}`);
            assert.deepEqual(reached, [], `${label}: the script was not entered or spawned`);
        } finally {
            await setSandboxOptions(null);
        }
    }
    // The preflight is asked about this run's own work folder, under rules that never grant / or the temp folder itself.
    assert.ok(preflightInputs.length >= 1, "the preflight was consulted");
    for (const input of preflightInputs) {
        assert.match(path.basename(input.workDir), /^pilotswarm-script-/);
        assert.ok(input.rules.some(rule => rule.endsWith(`:${input.workDir}`) && rule.includes("write-file")), "the work folder is writable");
        for (const rule of input.rules) {
            const target = rule.split(":").slice(2).join(":");
            assert.ok(![ "/", os.tmpdir(), "/etc", "/proc", "/var", "/home", "/root"].includes(target), `rule ${rule} is too broad`);
            if (target !== input.workDir) assert.ok(!/write-file|make-|remove-/.test(rule) || target === "/dev/null", `rule ${rule} grants writes`);
        }
    }
    const folders = new Set(preflightInputs.map(input => input.workDir));
    assert.equal(folders.size, preflightInputs.length, "each run is preflighted on its own fresh folder (no caching)");

    // One run at a time: with the knobs cleared, the next run in the same tree succeeds under the real boundary.
    const { runScript } = scriptActivity({ source: OBSERVE, catalog: userTree() });
    assertScrubbedEndpoint(succeeded(await runScript(), "after the knobs are cleared"), "after the knobs are cleared");
});

test("helpers: Landlock rules refuse a work folder with ':' or ',', and the preflight judge wants kernel denials", async () => {
    const sandbox = await sandboxModule();
    assert.equal(typeof sandbox.scriptLandlockRules, "function");
    assert.equal(typeof sandbox.fsBoundaryPreflightProblem, "function");
    for (const bad of ["/tmp/pilotswarm-script-a:b", "/tmp/pilotswarm-script-a,b", "relative/dir"]) {
        assert.ok("problem" in sandbox.scriptLandlockRules(bad, process.execPath), bad);
    }
    const good = sandbox.scriptLandlockRules("/tmp/pilotswarm-script-x", "/usr/bin/node");
    assert.ok(!("problem" in good));
    assert.ok(good.rules.includes("path-beneath:execute,read-file,read-dir:/usr"));
    assert.ok(good.rules.some(rule => rule.startsWith("path-beneath:read-file,read-dir,write-file,") && rule.endsWith(":/tmp/pilotswarm-script-x")));
    // Landlock ABI >= 3 is pinned, so truncate is always handled on the work folder (no option drops it).
    assert.ok(good.rules.some(rule => rule.endsWith(":/tmp/pilotswarm-script-x") && rule.split(":")[1].split(",").includes("truncate")));
    const ok = { root: "EACCES", file: "EPERM", parent: "EACCES", environ: "EACCES", write: "ok", targets: {},
        sockets: { pathname: "EACCES", abstract: "EACCES", create: "EACCES" }, envLeak: [] };
    assert.equal(sandbox.fsBoundaryPreflightProblem(ok), null);
    for (const change of [{ root: "visible" }, { root: "ERR_ACCESS_DENIED" }, { file: "ENOENT" }, { parent: undefined }, { environ: "visible" }, { write: "EACCES" }]) {
        assert.notEqual(sandbox.fsBoundaryPreflightProblem({ ...ok, ...change }), null, JSON.stringify(change));
    }
    const spawned = sandbox.boundedSpawn("/usr/bin/unshare", { setpriv: "/usr/bin/setpriv", node: "/usr/bin/node", rules: ["path-beneath:read-file:/x"],
        seccompFilter: "/tmp/pilotswarm-sandbox-x/filter.bpf" }, ["a.mjs"]);
    assert.deepEqual(spawned, { command: "/usr/bin/unshare", args: ["--net", "--map-root-user", "/usr/bin/setpriv", "--no-new-privs",
        "--landlock-access", "fs", "--landlock-rule", "path-beneath:read-file:/x", "--seccomp-filter", "/tmp/pilotswarm-sandbox-x/filter.bpf",
        "/usr/bin/node", "a.mjs"] });
});

// ── (c) Start, resume, recovery of a no-auth script still succeed ──

function assertNoAuthRan(output, what) {
    assertScrubbedEndpoint(output, what);
    assert.equal(output.note, "kept", `${what}: the script used its own folder`);
    assert.equal(output.sessionId, "wf-user", what);
}

test("start, resume and recovery of a no-auth script in an identity tree still succeed under the file boundary", async () => {
    // Start (admitted to its store write), then the script runs.
    const store = definitionStore({ published: true });
    const started = await refusal(applyWorkflowUpdate({ catalog: userTree(), store, duroxideClient: recordingClient(), scripts: true }, "wf-user",
        { operation: "start", definitionHash: COMPILED.yamlSha256, inputs: {} }, { actor: ACTOR, operationId: "op-start" }));
    assert.equal(started?.message, "startLive was reached", `start: admitted (${started?.message})`);
    const first = scriptActivity({ source: NO_AUTH, catalog: userTree() });
    assertNoAuthRan(succeeded(await first.runScript(), "start"), "start");
    assert.deepEqual(first.reached, ["enterScript"]);

    // Resume (a paused run is resumed and woken), then the script runs again (a fresh folder, preflighted again).
    const run = { runId: "run-1", workflowSessionId: "wf-user", mode: "live", status: "paused", pausedFrom: "running",
        controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
    const client = recordingClient();
    const resumed = await controlWorkflowRun({ catalog: userTree(), duroxideClient: client, store: {
        listRuns: async () => [run], readRun: async () => run,
        setRunPaused: async input => { run.status = input.pause ? "paused" : "running";
            return { replayed: false, receipt: { runId: run.runId, status: run.status, operation: input.pause ? "pause" : "resume" } }; },
    } }, "wf-user", { operation: "resume", runId: "run-1", reason: null }, { actor: ACTOR, operationId: "op-resume" });
    assert.equal(resumed.receipt.operation, "resume");
    assert.equal(client.calls.events.length, 1, "the controller was woken");
    const second = scriptActivity({ source: NO_AUTH, catalog: userTree() });
    assertNoAuthRan(succeeded(await second.runScript(), "resume"), "resume");

    // Recovery (a lost run is dispatched again), then the script runs.
    const lost = { ...run, status: "admitted", pausedFrom: null };
    const recoverClient = recordingClient("NotFound");
    const recovered = await recoverWorkflowRun({ catalog: userTree(), duroxideClient: recoverClient, store: {
        readRun: async () => lost, readOperationReceipt: async () => null,
        recordRecoverDispatch: async () => ({ recorded: true, run: lost }),
    } }, "run-1", { requestedBy: "chat-user", operationId: "op-recover" });
    assert.equal(recovered.receipt.action, "dispatched");
    assert.equal(recoverClient.calls.starts.length, 1, "the controller was started again");
    const third = scriptActivity({ source: NO_AUTH, catalog: userTree() });
    assertNoAuthRan(succeeded(await third.runScript(), "recovery"), "recovery");
});
