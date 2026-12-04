/**
 * Identity-tree script sandbox hardening. A scrubbed (identity-tree) Workflow script:
 *   - runs under Landlock pinned to a minimum ABI 3 (truncate always handled; no retry with weaker rules);
 *   - runs under a seccomp filter (util-linux setpriv --seccomp-filter) that refuses socket(AF_UNIX)/socketpair(AF_UNIX)
 *     and io_uring_setup with EACCES, so it cannot connect to a pathname Unix socket outside its folder (Landlock ABI < 6
 *     does not stop that) or an abstract one;
 *   - reaches PilotSwarm over an inherited pipe (fd 4, newline-delimited JSON) instead of a socket in its work folder;
 *   - is preflighted (same unshare + setpriv + seccomp, same scrubbed environment) against the host's sensitive targets
 *     (federated token, /var/run/secrets, CSI secret-store mounts, /proc/<worker>/environ|root, /proc/1/environ|root),
 *     a pathname and an abstract Unix socket, and environment-name leaks. Any failure refuses that run
 *     (IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE).
 *
 * S7 needs Linux with unshare + setpriv (Landlock, --seccomp-filter) and unprivileged user namespaces; it is skipped
 * where they are not available.
 *
 * Run: node --test test/unit/identity-sandbox.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { applyWorkflowUpdate, controlWorkflowRun, recoverWorkflowRun } from "../../dist/workflow/service.js";
import { registerWorkflow, ROOT_SCOPE, WORKFLOW_ACTIVITIES, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";

const sandboxModule = () => import("../../dist/workflow/script-sandbox.js");
async function setSandboxOptions(options) {
    const sandbox = await sandboxModule();
    sandbox.__setScriptSandboxForTests?.(options);
}

const KERNEL_DENIAL = ["EACCES", "EPERM"];
const LEAK_PATTERN = /^(AZURE_|PG|IDENTITY_|MSI|KUBE|AWS_|GOOGLE_|ARM_|ACTIONS_|GITHUB_TOKEN)/i;

function freshWorkDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"));
    fs.chmodSync(dir, 0o700);
    return dir;
}

/** A report in which everything the preflight was asked about is denied by the kernel. */
function deniedReport(input) {
    const targets = {};
    for (const target of input?.sensitiveTargets ?? []) targets[target.path ?? target] = "EACCES";
    return { root: "EACCES", file: "EACCES", parent: "EACCES", environ: "EACCES", write: "ok", targets,
        sockets: { pathname: "EACCES", abstract: "EACCES", create: "EACCES" }, envLeak: [] };
}

// ── Landlock ABI pin ──

test("sandbox: no older-ABI retry: a preflight that setpriv refuses is run exactly once and the run is refused naming the pinned minimum ABI 3", { skip: process.platform !== "linux" && "Linux only" }, async () => {
    const sandbox = await sandboxModule();
    assert.equal(sandbox.MIN_LANDLOCK_ABI, 3, "the pinned minimum Landlock ABI is exported");
    const workDir = freshWorkDir();
    let calls = 0;
    await setSandboxOptions({ setpriv: process.execPath, preflight: async () => {
        calls += 1;
        throw Object.assign(new Error("setpriv: landlock_create_ruleset failed: Invalid argument"), { setprivRefused: true });
    } });
    try {
        const result = await sandbox.confirmScriptFsBoundary("/usr/bin/unshare", workDir);
        assert.equal(result.ok, false);
        assert.equal(calls, 1, "the preflight ran once (no retry with weaker rules)");
        assert.match(result.reason, /Landlock ABI below the pinned minimum 3/, result.reason);
    } finally {
        await setSandboxOptions(null);
        fs.rmSync(workDir, { recursive: true, force: true });
    }
    const source = fs.readFileSync(new URL("../../src/workflow/script-sandbox.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /for \(const truncate of/, "no retry loop");
});

test("sandbox: Landlock refuses non-Linux hosts; Linux rules always handle truncate on the work folder", async () => {
    const sandbox = await sandboxModule();
    if (process.platform !== "linux") {
        assert.deepEqual(await sandbox.confirmScriptFsBoundary("unshare", os.tmpdir()), {
            ok: false, reason: `Landlock is not available on ${process.platform}`,
        });
        return;
    }
    const work = "/tmp/pilotswarm-script-sandbox";
    for (const rules of [sandbox.scriptLandlockRules(work, "/usr/bin/node"), sandbox.scriptLandlockRules(work, "/usr/bin/node", { truncate: false })]) {
        assert.ok(!("problem" in rules), JSON.stringify(rules));
        const workRule = rules.rules.find(rule => rule.endsWith(`:${work}`));
        assert.ok(workRule, "the work folder has a rule");
        assert.ok(workRule.split(":")[1].split(",").includes("truncate"), `truncate is always granted on the work folder: ${workRule}`);
        assert.ok(!rules.rules.some(rule => rule !== workRule && rule.includes("truncate")), "truncate only on the work folder");
    }
});

// ── Seccomp ──

const EXPECTED = (auditArch, socketNr, socketpairNr) => [
    [0x20, 0, 0, 4], [0x15, 1, 0, auditArch], [0x06, 0, 0, 0x80000000], [0x20, 0, 0, 0], [0x35, 0, 1, 0x40000000],
    [0x06, 0, 0, 0x80000000], [0x15, 5, 0, 425], [0x15, 1, 0, socketNr], [0x15, 0, 2, socketpairNr], [0x20, 0, 0, 16],
    [0x15, 1, 0, 1], [0x06, 0, 0, 0x7fff0000], [0x06, 0, 0, 0x0005000d],
];

function decode(buffer) {
    const out = [];
    for (let offset = 0; offset < buffer.length; offset += 8) {
        out.push([buffer.readUInt16LE(offset), buffer.readUInt8(offset + 2), buffer.readUInt8(offset + 3), buffer.readUInt32LE(offset + 4)]);
    }
    return out;
}

test("buildScriptSeccompFilter: 13 instructions refusing AF_UNIX socket/socketpair and io_uring with EACCES on x64 and arm64; null elsewhere", async () => {
    const sandbox = await sandboxModule();
    assert.equal(typeof sandbox.buildScriptSeccompFilter, "function");
    for (const [arch, expected] of [["x64", EXPECTED(0xC000003E, 41, 53)], ["arm64", EXPECTED(0xC00000B7, 198, 199)]]) {
        const filter = sandbox.buildScriptSeccompFilter(arch);
        assert.ok(Buffer.isBuffer(filter), arch);
        assert.equal(filter.length, 13 * 8, arch);
        assert.deepEqual(decode(filter), expected, arch);
    }
    for (const arch of ["ia32", "arm", "riscv64", "s390x", "unknown"]) assert.equal(sandbox.buildScriptSeccompFilter(arch), null, arch);
    if (["x64", "arm64"].includes(process.arch)) assert.deepEqual(sandbox.buildScriptSeccompFilter(), sandbox.buildScriptSeccompFilter(process.arch));
});

test("boundedSpawn passes --seccomp-filter <file> after the Landlock rules and before the node; no filter, no command", async () => {
    const sandbox = await sandboxModule();
    const seccompFilterPath = path.join(os.tmpdir(), "pilotswarm-sandbox-x", "filter.bpf");
    const boundary = { setpriv: "/usr/bin/setpriv", node: "/usr/bin/node", rules: ["path-beneath:read-file:/x"], seccompFilter: seccompFilterPath };
    assert.deepEqual(sandbox.boundedSpawn("/usr/bin/unshare", boundary, ["a.mjs"]), { command: "/usr/bin/unshare", args: ["--net", "--map-root-user",
        "/usr/bin/setpriv", "--no-new-privs", "--landlock-access", "fs", "--landlock-rule", "path-beneath:read-file:/x",
        "--seccomp-filter", seccompFilterPath, "/usr/bin/node", "a.mjs"] });
    for (const seccompFilter of [undefined, "", "relative.bpf"]) {
        assert.throws(() => sandbox.boundedSpawn("/usr/bin/unshare", { ...boundary, seccompFilter }, ["a.mjs"]), /IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE/,
            String(seccompFilter));
    }
});

// ── Preflight judge ──

test("the preflight judge rejects any readable sensitive target, any connected socket and any leaked env name; it accepts the all-denied report", async () => {
    const sandbox = await sandboxModule();
    const token = "/var/run/secrets/azure/tokens/azure-identity-token";
    const secretFile = "/var/run/secrets/kubernetes.io/serviceaccount/token";
    const csi = "/mnt/secrets-store";
    const ppidEnviron = `/proc/${process.pid}/environ`;
    const initRoot = "/proc/1/root";
    const expected = [token, secretFile, csi, ppidEnviron, initRoot];
    const ok = deniedReport({ sensitiveTargets: expected });
    assert.equal(sandbox.fsBoundaryPreflightProblem(ok, expected), null, "the all-denied report is accepted");
    for (const [label, change, pattern] of [
        ["token readable", { targets: { ...ok.targets, [token]: "visible" } }, /azure-identity-token/],
        ["a /var/run/secrets file readable", { targets: { ...ok.targets, [secretFile]: "visible" } }, /serviceaccount/],
        ["CSI mount readable", { targets: { ...ok.targets, [csi]: "visible" } }, /secrets-store/],
        ["/proc/<ppid>/environ readable", { targets: { ...ok.targets, [ppidEnviron]: "visible" } }, /environ/],
        ["/proc/1/root listable", { targets: { ...ok.targets, [initRoot]: "visible" } }, /\/proc\/1\/root/],
        ["a listed target only ENOENT", { targets: { ...ok.targets, [initRoot]: "ENOENT" } }, /\/proc\/1\/root/],
        ["a listed target unanswered", { targets: Object.fromEntries(Object.entries(ok.targets).filter(([key]) => key !== csi)) }, /secrets-store/],
        ["only Node denied it", { targets: { ...ok.targets, [token]: "ERR_ACCESS_DENIED" } }, /azure-identity-token/],
        ["pathname socket connected", { sockets: { ...ok.sockets, pathname: "connected" } }, /pathname/],
        ["abstract socket connected", { sockets: { ...ok.sockets, abstract: "connected" } }, /abstract/],
        ["abstract socket refused by the namespace only", { sockets: { ...ok.sockets, abstract: "ECONNREFUSED" } }, /abstract/],
        ["no socket answer", { sockets: undefined }, /socket/],
        ["envLeak non-empty", { envLeak: ["AZURE_CLIENT_ID"] }, /AZURE_CLIENT_ID/],
        ["no envLeak answer", { envLeak: undefined }, /environment/],
    ]) {
        const problem = sandbox.fsBoundaryPreflightProblem({ ...ok, ...change }, expected);
        assert.notEqual(problem, null, `${label} was accepted`);
        assert.match(problem, pattern, `${label}: ${problem}`);
    }
    // Through confirmScriptFsBoundary: the refusal names the failed check.
    if (process.platform === "linux") {
        const workDir = freshWorkDir();
        await setSandboxOptions({ setpriv: process.execPath, preflight: async input => ({ ...deniedReport(input), sockets: { pathname: "connected", abstract: "EACCES", create: "EACCES" } }) });
        try {
            const result = await sandbox.confirmScriptFsBoundary("/usr/bin/unshare", workDir);
            assert.equal(result.ok, false);
            assert.match(result.reason, /pathname/, result.reason);
        } finally {
            await setSandboxOptions(null);
            fs.rmSync(workDir, { recursive: true, force: true });
        }
    }
});

test("the preflight input names sensitive targets by path only (never a token's content) and runs with the scrubbed environment", { skip: process.platform !== "linux" && "Linux only" }, async () => {
    const sandbox = await sandboxModule();
    const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-token-"));
    const tokenFile = path.join(tokenDir, "federated-token");
    const canary = "CANARY-FEDERATED-TOKEN-7f3e";
    fs.writeFileSync(tokenFile, canary);
    const before = process.env.AZURE_FEDERATED_TOKEN_FILE;
    process.env.AZURE_FEDERATED_TOKEN_FILE = tokenFile;
    const workDir = freshWorkDir();
    let captured = null;
    await setSandboxOptions({ setpriv: process.execPath, preflight: async input => { captured = structuredClone(input); return deniedReport(input); } });
    try {
        const result = await sandbox.confirmScriptFsBoundary("/usr/bin/unshare", workDir);
        assert.ok(captured, "the preflight was consulted");
        assert.equal(result.ok, true, result.reason);
        const paths = captured.sensitiveTargets.map(target => target.path);
        assert.ok(paths.includes(tokenFile), "the federated token file is a target (by path)");
        for (const target of [`/proc/${process.pid}/environ`, `/proc/${process.pid}/root`, "/proc/1/environ", "/proc/1/root"]) {
            assert.ok(paths.includes(target), `${target} is a target`);
        }
        for (const target of captured.sensitiveTargets) assert.deepEqual(Object.keys(target).sort(), ["kind", "path"], "a target is a path and a kind only");
        assert.equal(typeof captured.socketPath, "string");
        assert.ok(!captured.socketPath.startsWith(workDir + path.sep), "the probe socket is outside the work folder");
        assert.equal(typeof captured.abstractSocket, "string");
        assert.ok(captured.seccompFilter && path.isAbsolute(captured.seccompFilter), "the preflight runs under the seccomp filter");
        assert.ok(!captured.seccompFilter.startsWith(workDir + path.sep), "the filter is outside the work folder");
        // The scrubbed environment, never {} only, and never the token's path or content.
        assert.equal(captured.env.HOME, workDir);
        assert.ok(typeof captured.env.PILOTSWARM_WORKFLOW_ENDPOINT === "string" && captured.env.PILOTSWARM_WORKFLOW_ENDPOINT !== "");
        assert.ok(!Object.keys(captured.env).some(key => LEAK_PATTERN.test(key)), Object.keys(captured.env).join(","));
        assert.ok(!Object.values(captured.env).includes(tokenFile), "no env value names the token file");
        const command = sandbox.preflightCommand(captured);
        assert.ok(command.args.includes("--seccomp-filter"));
        assert.deepEqual(command.env, captured.env, "the preflight child gets the scrubbed environment");
        for (const [label, value] of [["input", captured], ["command", command]]) {
            assert.ok(!JSON.stringify(value).includes(canary), `the token's content appears in the preflight ${label}`);
        }
        // The filter's private folder is the run's to remove.
        assert.ok(fs.existsSync(result.boundary.seccompFilter));
        result.cleanup();
        assert.ok(!fs.existsSync(result.boundary.seccompFilter), "cleanup removes the filter");
        assert.ok(!fs.existsSync(captured.socketPath), "the probe socket is gone");
    } finally {
        await setSandboxOptions(null);
        if (before === undefined) delete process.env.AZURE_FEDERATED_TOKEN_FILE; else process.env.AZURE_FEDERATED_TOKEN_FILE = before;
        fs.rmSync(workDir, { recursive: true, force: true });
        fs.rmSync(tokenDir, { recursive: true, force: true });
    }
});

// ── S7: the real sandbox ──

function realSandboxSkip() {
    if (process.platform !== "linux") return "Linux only";
    if (!["x64", "arm64"].includes(process.arch)) return `no seccomp filter for ${process.arch}`;
    const unshare = ["/usr/bin/unshare", "/bin/unshare"].find(file => fs.existsSync(file));
    const setpriv = ["/usr/bin/setpriv", "/bin/setpriv"].find(file => fs.existsSync(file));
    if (!unshare || !setpriv) return "unshare or setpriv is not installed";
    const ran = spawnSync(unshare, ["--net", "--map-root-user", setpriv, "--no-new-privs", "--landlock-access", "fs",
        "--landlock-rule", "path-beneath:execute,read-file,read-dir:/usr", "/usr/bin/true"], { timeout: 10000 });
    if (ran.status !== 0) return "unprivileged user namespaces or Landlock are unavailable";
    return false;
}
const REAL_SKIP = realSandboxSkip();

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
const ACTOR = { kind: "system", name: "identity-sandbox" };
const USER = { mode: "user", provider: "test", subject: "ada", rootSessionId: "chat-user" };
const userTree = () => ({ getSessionIdentity: async id => ({ "wf-user": USER, "chat-user": USER })[id] ?? null });

function recordingClient(status = "Running") {
    const calls = { starts: [], events: [] };
    return { calls, startOrchestrationVersioned: async (...args) => { calls.starts.push(args); },
        enqueueEvent: async (...args) => { calls.events.push(args); }, getStatus: async () => ({ status }) };
}

function definitionStore() {
    const record = name => async () => { throw new Error(`${name} was reached`); };
    return {
        readRevision: async () => ({ revision: 1, valid: true, diagnostics: [], yaml: SCRIPT_YAML, irSha256: COMPILED.irSha256,
            yamlSha256: COMPILED.yamlSha256, name: COMPILED.name, semver: COMPILED.version }),
        readRevisionIr: async () => COMPILED.ir,
        readDefinition: async () => ({ state: "published", publishedRevision: 1, publishedIrSha256: COMPILED.irSha256, parentSessionId: "chat-user" }),
        readOperationReceipt: async () => null,
        publish: record("publish"), startLive: record("startLive"), startTest: record("startTest"),
        invalidateDraftRevision: record("invalidateDraftRevision"), replaceDraft: record("replaceDraft"),
    };
}

/** The runScript activity for one run at script state `poll` (as identity-workflows-discovery drives it). */
function scriptActivity({ source, catalog, workflowSessionId = "wf-user" }) {
    const reached = [];
    const ir = structuredClone(COMPILED.ir);
    ir.nodes.poll.source = source;
    const run = { runId: "run-1", workflowSessionId, mode: "live", status: "running", pausedFrom: null, revision: 1, inputs: {},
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
    const actx = { getClient: () => recordingClient(), isCancelled: () => false, traceInfo() {}, traceWarn() {}, traceError() {}, traceDebug() {} };
    return { runScript: () => handler(actx, { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "ctl-1" }), reached };
}

function succeeded(answer, what) {
    assert.equal(answer?.kind, "result", `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.result.resultKind, "business", `${what}: ${answer.result.valueText}`);
    assert.equal(answer.result.outcome, "done", what);
    return JSON.parse(answer.result.valueText);
}

function probeSource(socketPath, tokenFile) {
    return `const fs = await import("node:fs");
const net = await import("node:net");
const out = {};
out.endpoint = process.env.PILOTSWARM_WORKFLOW_ENDPOINT ?? null;
out.keys = Object.keys(process.env).sort();
out.home = fs.readdirSync(process.env.HOME).sort();
try { out.token = { visible: true, text: fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8") }; }
catch (error) { out.token = { visible: false, code: error.code ?? String(error) }; }
out.socket = await new Promise(resolve => {
    try {
        const socket = net.connect({ path: ${JSON.stringify(socketPath)} });
        socket.on("connect", () => { socket.destroy(); resolve("connected"); });
        socket.on("error", error => resolve(error.code ?? String(error)));
    } catch (error) { resolve(error.code ?? String(error)); }
});
try { await callTool("store_fact", { key: "k", value: "v" }); out.tool = "resolved"; } catch (error) { out.tool = error.code ?? String(error); }
try { await requestCredential("scope"); out.credential = "resolved"; } catch (error) { out.credential = error.code ?? String(error); }
out.sessionId = context.sessionId;
await setResult("done", out);`;
}

test("real sandbox: a scrubbed script reaches its endpoint over fd 4, cannot connect to an outside socket or read a planted token, sees no credential env names; start, resume and recovery", { skip: REAL_SKIP }, async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-outside-"));
    const socketPath = path.join(outsideDir, "host.sock");
    const tokenFile = path.join(outsideDir, "token");
    const canary = "PLANTED-TOKEN-91c2";
    fs.writeFileSync(tokenFile, canary);
    let connections = 0;
    const server = net.createServer(socket => { connections += 1; socket.destroy(); });
    await new Promise(resolve => server.listen(socketPath, resolve));
    const fake = { AZURE_CLIENT_ID: "fake-sandbox", AZURE_FEDERATED_TOKEN_FILE: tokenFile, PGPASSWORD: "fake-sandbox", IDENTITY_ENDPOINT: "http://fake",
        IDENTITY_HEADER: "fake", MSI_ENDPOINT: "http://fake", MSISECRET: "fake", KUBECONFIG: "/fake/kube", AWS_ACCESS_KEY_ID: "fake", GITHUB_TOKEN: "fake" };
    const before = Object.fromEntries(Object.keys(fake).map(key => [key, process.env[key]]));
    Object.assign(process.env, fake);
    const check = (answer, what) => {
        const output = succeeded(answer, what);
        assert.equal(output.endpoint, "fd:4", `${what}: the endpoint is the inherited pipe`);
        assert.deepEqual(output.home, ["script.mjs"], `${what}: no socket in the work folder`);
        assert.equal(output.token.visible, false, `${what}: the planted token was readable`);
        assert.ok(["ERR_ACCESS_DENIED", ...KERNEL_DENIAL].includes(output.token.code), `${what}: ${output.token.code}`);
        assert.ok(KERNEL_DENIAL.includes(output.socket), `${what}: connecting to the outside socket gave ${output.socket}`);
        assert.equal(output.tool, "IDENTITY_TOOL_DENIED", `${what}: a tool round trip over fd 4`);
        assert.equal(output.credential, "IDENTITY_USER_AUTH_UNAVAILABLE", `${what}: a credential round trip over fd 4`);
        assert.equal(output.sessionId, "wf-user");
        const leaked = output.keys.filter(key => LEAK_PATTERN.test(key) || key === "AZURE_FEDERATED_TOKEN_FILE");
        assert.deepEqual(leaked, [], `${what}: credential env names reached the script`);
        assert.ok(!answer.result.valueText.includes(canary), `${what}: the token's content leaked`);
    };
    try {
        const source = probeSource(socketPath, tokenFile);
        // Start.
        const started = await applyWorkflowUpdate({ catalog: userTree(), store: definitionStore(), duroxideClient: recordingClient(), scripts: true }, "wf-user",
            { operation: "start", definitionHash: COMPILED.yamlSha256, inputs: {} }, { actor: ACTOR, operationId: "op-start" }).catch(error => error);
        assert.equal(started?.message, "startLive was reached", "start: admitted");
        check(await scriptActivity({ source, catalog: userTree() }).runScript(), "start");
        // Resume.
        const run = { runId: "run-1", workflowSessionId: "wf-user", mode: "live", status: "paused", pausedFrom: "running",
            controllerInstanceId: "ctl-1", controllerVersion: WORKFLOW_CONTROLLER_VERSION, stop: null };
        const resumed = await controlWorkflowRun({ catalog: userTree(), duroxideClient: recordingClient(), store: {
            listRuns: async () => [run], readRun: async () => run,
            setRunPaused: async input => { run.status = input.pause ? "paused" : "running";
                return { replayed: false, receipt: { runId: run.runId, status: run.status, operation: input.pause ? "pause" : "resume" } }; },
        } }, "wf-user", { operation: "resume", runId: "run-1", reason: null }, { actor: ACTOR, operationId: "op-resume" });
        assert.equal(resumed.receipt.operation, "resume");
        check(await scriptActivity({ source, catalog: userTree() }).runScript(), "resume");
        // Recovery.
        const lost = { ...run, status: "admitted", pausedFrom: null };
        const recovered = await recoverWorkflowRun({ catalog: userTree(), duroxideClient: recordingClient("NotFound"), store: {
            readRun: async () => lost, readOperationReceipt: async () => null, recordRecoverDispatch: async () => ({ recorded: true, run: lost }),
        } }, "run-1", { requestedBy: "chat-user", operationId: "op-recover" });
        assert.equal(recovered.receipt.action, "dispatched");
        check(await scriptActivity({ source, catalog: userTree() }).runScript(), "recovery");
        assert.equal(connections, 0, "the outside socket was never connected to");
    } finally {
        for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        server.close();
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});

test("scrubbedEnvProblem refuses every credential-shaped name (MSI with or without '_', IDENTITY_, PG, ...) and the built env carries none", async () => {
    const { buildScrubbedScriptEnv, scrubbedEnvProblem } = await sandboxModule();
    const worker = { PATH: "/usr/bin", LANG: "C", AZURE_CLIENT_ID: "x", MSI_ENDPOINT: "x", MSISECRET: "x", IDENTITY_HEADER: "x", PGHOST: "x" };
    const env = buildScrubbedScriptEnv({ workDir: "/tmp/pilotswarm-script-x", endpoint: "fd:4", token: "t", sessionId: "s", nodeId: "n" }, worker);
    assert.equal(scrubbedEnvProblem(env, worker), null);
    assert.ok(!Object.keys(env).some(key => LEAK_PATTERN.test(key)));
    for (const key of ["MSI_ENDPOINT", "MSISECRET", "msiendpoint", "IDENTITY_HEADER", "IDENTITY_ENDPOINT", "PGHOST", "KUBERNETES_SERVICE_HOST",
        "AWS_REGION", "GOOGLE_CLOUD_PROJECT", "ARM_TENANT_ID", "ACTIONS_RUNTIME_URL", "GITHUB_TOKEN", "AZURE_TENANT_ID"]) {
        assert.notEqual(scrubbedEnvProblem({ ...env, [key]: "1" }, worker), null, `${key} was not refused`);
    }
});

test("real sandbox: the fd 4 bridge answers malformed, oversized, forged and non-finite frames with error frames and keeps serving", { skip: REAL_SKIP }, async () => {
    const source = `const net = await import("node:net");
const token = process.env.PILOTSWARM_WORKFLOW_TOKEN;
const channel = new net.Socket({ fd: 4, readable: true, writable: true });
channel.setEncoding("utf8");
const replies = [];
let text = "";
const expected = 10;
const done = new Promise(resolve => channel.on("data", chunk => {
    text += chunk;
    let newline;
    while ((newline = text.indexOf("\\n")) !== -1) { replies.push(JSON.parse(text.slice(0, newline))); text = text.slice(newline + 1); }
    if (replies.length >= expected) resolve();
}));
const frame = (id, route, tok, body) => '{"id":' + id + ',"route":' + JSON.stringify(route) + ',"token":' + JSON.stringify(tok) + ',"body":' + body + '}\\n';
channel.write("not json\\n");
channel.write("[1]\\n");
channel.write('{"id":-1,"route":"/tool","token":"t","body":{}}\\n');
channel.write(frame(5, "/x y", token, "{}"));
channel.write(frame(6, "/tool", "wrong", '{"name":"a"}'));
channel.write('{"id":7,"route":"/tool","token":"t","body":"' + "a".repeat(9 * 1024 * 1024) + '"}\\n');
channel.write(frame(8, "/tool", token, '{"name":"store_fact","arguments":{"x":1e400}}'));
channel.write('{ "id": 9, "route": "/tool", "token": ' + JSON.stringify(token) + ', "body": {"name":"store_fact","arguments":{"x":1e400}} }\\n');
channel.write(frame(10, "/tool", token, '{"name":"store_fact","arguments":{}}'));
channel.write(frame(11, "/nope", token, "{}"));
await done;
channel.destroy();
const byId = {};
for (const reply of replies) byId[reply.id === null ? "null" + Object.keys(byId).length : reply.id] = { status: reply.status, ok: reply.body?.ok ?? null, code: reply.body?.code ?? null };
process.stdout.write(JSON.stringify({ outcome: "done", output: { count: replies.length, nulls: replies.filter(reply => reply.id === null).length, byId } }) + "\\n");`;
    const answer = await scriptActivity({ source, catalog: userTree() }).runScript();
    const output = succeeded(answer, "bridge");
    assert.equal(output.count, 10, JSON.stringify(output));
    assert.equal(output.nulls, 3, "frames without a usable id are answered with id null");
    const { byId } = output;
    assert.equal(byId[5].status, 400, "bad route");
    assert.equal(byId[6].status, 403, "a forged token is refused by the endpoint's own bearer check");
    assert.equal(byId[7].status, 413, "an oversized frame");
    assert.equal(byId[8].status, 400, "a non-finite number in a canonical frame reaches the endpoint's own check");
    assert.equal(byId[9].status, 400, "a non-finite number in a re-spaced frame is refused by the bridge");
    assert.deepEqual(byId[10], { status: 200, ok: false, code: "IDENTITY_TOOL_DENIED" }, "a well-formed frame still round-trips");
    assert.equal(byId[11].status, 404, "an unknown route");
});
