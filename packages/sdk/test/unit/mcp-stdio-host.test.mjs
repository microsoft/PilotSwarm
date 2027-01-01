/**
 * IDENT-MANIFEST step 5 (bite B7): the worker-owned STDIO host registry, with real processes: the launcher shim the CLI
 * starts, the worker-side registry and a real STDIO MCP server child. Only the session lookups (caller X, owner) are
 * stubs.
 * - T5.1/T5.2 the STDIO common-runAs rule counts only enabled rows: a [] row with another runAs passes while disabled
 *   and is rejected when a reload enables it; inherit + exact and exact A + exact B are rejected at load and reload.
 * - T5.3 one host per (server, sessionId): two sessions of the same identity get distinct PIDs; a later shim of a
 *   session attaches to its live host.
 * - T5.4 lazy start: no process at shim launch, initialize, tools/list or a refused call; concurrent first calls give
 *   one PID.
 * - T5.5 every tools/call is one worker decision on the current row, warm host included; a hidden method gets 0 frames
 *   to the process; tools/list from a live host is narrowed to the caller's methods.
 * - T5.7 a host that runs as the default identity keeps exactly the four workload variables; any other host none, and
 *   no other credential variable reaches any host.
 * - T5.8 teardown reaps once, leaves other sessions alone; a stale ticket starts nothing; a frame after teardown is
 *   refused.
 * - T5.13 a reload of the same key to owner-bound execution reaps the old process before reuse; in-flight work of the
 *   old generation is refused; the next call gets a fresh PID without the workload variables.
 * - T5.14 disabling the last enabled method leaves no host; the next call is refused with 0 spawns.
 *
 * Run: node --test test/unit/mcp-stdio-host.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as registry from "../../dist/identity-registry.js";
import * as hostModule from "../../dist/stdio-host.js";
import { shimClient } from "../helpers/stdio-shim-client.mjs";

const createStdioHostRegistry = hostModule.createStdioHostRegistry ?? (() => assert.fail("stdio-host does not export createStdioHostRegistry"));
// Every test here is bounded: a host, relay or gate that cannot answer fails the test instead of holding the run open.
const BOUNDED = Object.freeze({ timeout: 60_000 });
const SERVER = fileURLToPath(new URL("../helpers/stdio-host-mcp.mjs", import.meta.url));
const METHODS = ["read_note", "write_note", "slow", "crash", "env"];
const WORKLOAD = { AZURE_CLIENT_ID: "fixture-client-id", AZURE_TENANT_ID: "fixture-tenant", AZURE_FEDERATED_TOKEN_FILE: "/var/run/fixture/token",
    AZURE_AUTHORITY_HOST: "https://login.fixture.test/" };
const WORKER_ENV = { PATH: process.env.PATH, ...WORKLOAD, GITHUB_TOKEN: "ghp_fixture-not-a-token", PG_PASSWORD: "fixture-db-password",
    PILOTSWARM_FIXTURE_SECRET: "fixture-secret-value" };

function rows({ runAs = "inherit", writeVisible = ["reader"], locked = { runAs: "default", visibleTo: [] } } = {}) {
    return {
        notes: { tools: {
            read_note: { runAs }, write_note: { runAs, visibleTo: writeVisible }, slow: { runAs }, crash: { runAs }, env: { runAs },
            locked,
        } },
        other: { tools: { read_note: { runAs: "inherit" } } },
    };
}

function catalog(logFile) {
    const spec = { transport: "stdio", command: process.execPath, args: [SERVER, logFile],
        env: { NOTES_MODE: "fixture", GITHUB_TOKEN: "ghp_fixture-not-a-token", AZURE_CLIENT_ID: "spec-cannot-set-it" } };
    return { notes: spec, other: { ...spec, args: [SERVER, `${logFile}.other`] } };
}

function fixture(t, callers = {}) {
    registry.resetIdentityRegistryForTests();
    registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true });
    registry.registerIdentity({ id: "reader", label: "Reader", provider: registry.ambientProvider() });
    registry.registerIdentity({ id: "user", label: "Me", provider: registry.ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registry.declareNoInteractionPolicy();
    registry.sealIdentityRegistry({ env: {} });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-idm-host-"));
    const logFile = path.join(dir, "server.log");
    registry.publishMcpToolPolicy({ rows: rows(), catalog: catalog(logFile) });
    const spawned = [];
    const exited = [];
    const refused = [];
    const decisions = [];
    const identities = { s1: "default", s2: "default", s3: "reader", ...callers };
    const reg = createStdioHostRegistry({
        callerIdentity: async (sessionId) => identities[sessionId] ?? null,
        sessionOwner: async () => null,
        dir: path.join(dir, "sock"),
        killGraceMs: 500,
        workerEnv: WORKER_ENV,
        onSpawn: (info) => spawned.push(info),
        onExit: (info) => exited.push(info),
        onRefuse: (info) => refused.push(info),
        onDecision: (info) => decisions.push(info),
    });
    t.after(async () => { await reg.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
    const serverLog = (file = logFile) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { reg, spawned, exited, refused, decisions, identities, serverLog, logFile };
}

/** The launcher shim exactly as the CLI would start it (command, args and env from issue()), as a JSON-RPC client. */
const shim = (t, launch) => shimClient(t, launch, { env: { GITHUB_TOKEN: "cli-env-token" } });

const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
async function open(t, f, sessionId, server = "notes") {
    const client = shim(t, f.reg.issue({ sessionId, server, canonicalId: server }));
    const init = await client.request("initialize", INIT);
    client.notify("notifications/initialized");
    return { client, init };
}
const call = (client, name) => client.request("tools/call", { name, arguments: {} });
const pidOf = (reply) => Number(String(reply.result?.content?.[0]?.text ?? "").split(":")[1]);
const code = (reply) => reply.error?.data?.code ?? String(reply.error?.message ?? "").split(":")[0];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (predicate, label, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) { if (Date.now() > deadline) assert.fail(`timed out: ${label}`); await new Promise((r) => setTimeout(r, 10)); }
};

test("T5.1/T5.2: the common runAs counts enabled rows; a [] row passes while disabled and is rejected once a reload enables it", BOUNDED, (t) => {
    const f = fixture(t);
    const conflict = (fn) => { try { fn(); } catch (error) { return error.code; } return null; };
    // Valid now: the [] row "locked" declares runAs default while every enabled row is inherit.
    assert.equal(registry.mcpStdioRunAsConflict("notes"), null);
    const before = registry.mcpToolPolicyGeneration();
    const cat = catalog(f.logFile);
    assert.equal(conflict(() => registry.publishMcpToolPolicy({ rows: rows({ locked: { runAs: "default" } }), catalog: cat })),
        "MCP_STDIO_RUN_AS_CONFLICT", "enabling the [] row with another runAs is rejected");
    assert.equal(conflict(() => registry.publishMcpToolPolicy({ rows: { ...rows(), notes: { tools: { a: { runAs: "default" }, b: { runAs: "reader" } } } }, catalog: cat })),
        "MCP_STDIO_RUN_AS_CONFLICT", "exact A + exact B");
    assert.equal(conflict(() => registry.publishMcpToolPolicy({ rows: { ...rows(), notes: { tools: { a: { runAs: "inherit" }, b: { runAs: "reader" } } } }, catalog: cat })),
        "MCP_STDIO_RUN_AS_CONFLICT", "inherit + exact");
    assert.equal(registry.mcpToolPolicyGeneration(), before, "nothing published");
    assert.equal(registry.mcpToolIdentityDeclaration("notes", "locked").visibleTo.length, 0, "the old rows stay");
});

test("T5.3/T5.4: lazy start, one host per (server, session): concurrent first calls give one PID; sessions never share", BOUNDED, async (t) => {
    const f = fixture(t);
    const a = await open(t, f, "s1");
    const b = await open(t, f, "s1");
    assert.deepEqual((await a.client.request("tools/list")).result.tools.map((tool) => tool.name).sort(), ["crash", "env", "read_note", "slow"],
        "discovery from the declared rows, narrowed to the caller (write_note and locked hidden)");
    refusedEquals(await call(a.client, "write_note"), "TOOL_CALLER_DENIED");
    assert.equal(f.spawned.length, 0, "no process at launch, initialize, tools/list or a refused call");
    assert.equal(f.serverLog().length, 0);
    const [ra, rb] = await Promise.all([call(a.client, "slow"), call(b.client, "read_note")]);
    assert.equal(f.spawned.length, 1, "one start for two concurrent first calls");
    assert.equal(pidOf(ra), pidOf(rb));
    const other = await open(t, f, "s2");
    const rc = await call(other.client, "read_note");
    assert.equal(f.spawned.length, 2);
    assert.notEqual(pidOf(rc), pidOf(ra), "another session of the same identity: another process");
    assert.deepEqual(new Set(f.spawned.map((h) => h.sessionId)), new Set(["s1", "s2"]));
    assert.equal(f.serverLog().filter((e) => e.method === "initialize").length, 2, "each process initialized once, by the registry");
});

test("T5.5: every tools/call is one worker decision, warm host included; a hidden method sends 0 frames; tools/list is narrowed live", BOUNDED, async (t) => {
    const f = fixture(t);
    const { client } = await open(t, f, "s1");
    await call(client, "read_note");
    const framesBefore = f.serverLog().filter((e) => e.method === "tools/call").length;
    const decisionsBefore = f.decisions.length;
    await call(client, "read_note");
    refusedEquals(await call(client, "write_note"), "TOOL_CALLER_DENIED");
    refusedEquals(await call(client, "locked"), "TOOL_CALLER_DENIED");
    refusedEquals(await call(client, "not_declared"), "MCP_TOOL_UNDECLARED");
    assert.equal(f.decisions.length - decisionsBefore, 4, "one decision per call");
    assert.equal(f.serverLog().filter((e) => e.method === "tools/call").length - framesBefore, 1, "only the admitted call reached the process");
    const listed = await client.request("tools/list");
    assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), ["crash", "env", "read_note", "slow"], "live listing narrowed");
    const reader = await open(t, f, "s3");
    assert.ok((await call(reader.client, "write_note")).result, "reader may call write_note");
});

test("T5.7: a default host keeps exactly the four workload variables; no other credential reaches a host", BOUNDED, async (t) => {
    const f = fixture(t);
    const { client } = await open(t, f, "s1");
    const reply = await call(client, "env");
    const { env, argv } = JSON.parse(reply.result.content[0].text);
    for (const [key, value] of Object.entries(WORKLOAD)) assert.equal(env[key], value, `${key} from the worker`);
    for (const key of ["GITHUB_TOKEN", "PG_PASSWORD", "PILOTSWARM_FIXTURE_SECRET"]) assert.equal(env[key], undefined, key);
    assert.equal(env.NOTES_MODE, "fixture", "the server's declared env");
    const text = JSON.stringify({ env, argv });
    for (const secret of ["ghp_fixture-not-a-token", "cli-env-token", "fixture-db-password", "fixture-secret-value", "spec-cannot-set-it"]) {
        assert.doesNotMatch(text, new RegExp(secret), `${secret} reached the host`);
    }
});

test("T5.8: teardown reaps once and leaves other sessions alone; a stale ticket starts nothing", BOUNDED, async (t) => {
    const f = fixture(t);
    const one = await open(t, f, "s1");
    const two = await open(t, f, "s2");
    const p1 = pidOf(await call(one.client, "read_note"));
    const p2 = pidOf(await call(two.client, "read_note"));
    const stale = f.reg.issue({ sessionId: "s1", server: "notes", canonicalId: "notes" });
    await f.reg.closeSession("s1");
    await f.reg.closeSession("s1");
    assert.equal(alive(p1), false);
    assert.equal(f.exited.filter((e) => e.pid === p1).length, 1, "reaped exactly once");
    assert.ok(alive(p2), "the other session's host lives");
    assert.equal(pidOf(await call(two.client, "read_note")), p2);
    const late = shim(t, stale);
    assert.notEqual(await late.exit, 0, "a ticket issued before the teardown is refused");
    assert.match(late.stderr(), /STDIO_HOST_TICKET_STALE|STDIO_HOST_TICKET_REFUSED/);
    assert.equal(f.spawned.filter((h) => h.sessionId === "s1").length, 1, "nothing started for s1 after its teardown");
});

test("T5.13: a reload to owner-bound execution reaps the old host before reuse; old in-flight work is refused; fresh PID without workload variables", BOUNDED, async (t) => {
    const f = fixture(t);
    const { client } = await open(t, f, "s1");
    const oldPid = pidOf(await call(client, "read_note"));
    const inflight = call(client, "slow");
    await until(() => f.serverLog().some((e) => e.tool === "slow"), "the slow call reached the process");
    registry.publishMcpToolPolicy({ rows: rows({ runAs: "user", locked: { runAs: "user", visibleTo: [] } }) });
    assert.equal(code(await inflight), "MCP_DISPATCH_STALE", "in-flight work of the old generation is refused");
    await until(() => !alive(oldPid), "the old process is reaped");
    const reply = await call(client, "env");
    const { env } = JSON.parse(reply.result.content[0].text);
    const fresh = f.spawned.at(-1).pid;
    assert.notEqual(fresh, oldPid);
    for (const key of Object.keys(WORKLOAD)) assert.equal(env[key], undefined, `${key} is not kept by an owner-bound host`);
    assert.equal(f.spawned.length, 2);
});

test("T5.14: disabling the last enabled method leaves no host; the next call is refused with 0 spawns", BOUNDED, async (t) => {
    const f = fixture(t);
    const { client } = await open(t, f, "s1");
    const pid = pidOf(await call(client, "read_note"));
    const disabled = Object.fromEntries([...METHODS, "locked"].map((name) => [name, { runAs: "inherit", visibleTo: [] }]));
    registry.publishMcpToolPolicy({ rows: { ...rows(), notes: { tools: disabled } } });
    await until(() => !alive(pid), "the host is reaped");
    refusedEquals(await call(client, "read_note"), "TOOL_CALLER_DENIED");
    assert.equal(f.spawned.length, 1, "no new process");
    assert.equal(f.reg.hosts().filter((h) => h.sessionId === "s1" && h.pid !== null && alive(h.pid)).length, 0);
});

// Security review of 20a304c4a, finding 2: a call waiting on its host's start across a policy change. The host writes a
// frame only after its final recheck and never retries a refused call: nothing reaches any process, under the old or the
// new executor, even once the old rows return; no further process starts for it.
test("T5.13 pending startup wait across a policy change: the waiting call is refused, written to no process, never retried", BOUNDED, async (t) => {
    const changes = [
        ["executor changed", () => rows({ runAs: "user", locked: { runAs: "user", visibleTo: [] } })],
        ["caller removed", () => ({ ...rows(), notes: { tools: { ...rows().notes.tools, read_note: { runAs: "inherit", visibleTo: ["reader"] } } } })],
    ];
    for (const [label, changed] of changes) {
        const f = fixture(t);
        const slowStart = catalog(f.logFile);
        slowStart.notes = { ...slowStart.notes, env: { ...slowStart.notes.env, NOTES_INIT_DELAY_MS: "600" } };
        registry.publishMcpToolPolicy({ rows: rows(), catalog: slowStart });
        const { client } = await open(t, f, "s1");
        const pending = call(client, "read_note");
        await until(() => f.serverLog().some((e) => e.method === "initialize"), `${label}: the host is starting`);
        assert.equal(f.spawned.length, 0, `${label}: the start has not finished`);
        registry.publishMcpToolPolicy({ rows: changed() });
        const reply = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve({ unanswered: true }), 5_000))]);
        assert.notDeepEqual(reply, { unanswered: true }, `${label}: the waiting call is answered (not left waiting on a start that was reaped)`);
        assert.match(code(reply), /^(MCP_DISPATCH_STALE|STDIO_HOST_CLOSED|STDIO_HOST_START_FAILED|TOOL_CALLER_DENIED)$/, `${label}: ${JSON.stringify(reply)}`);
        registry.publishMcpToolPolicy({ rows: rows() });
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        assert.equal(f.serverLog().filter((e) => e.method === "tools/call").length, 0, `${label}: the call reached no process`);
        assert.equal(f.serverLog().filter((e) => e.event === "start").length, 1, `${label}: no process started for it after the change`);
    }
});

function refusedEquals(reply, expected) {
    assert.equal(code(reply), expected, JSON.stringify(reply));
}

// Windows CI hang (IDENT-MANIFEST CI fix): the host listens where the platform can (a Unix socket on POSIX, a named pipe on
// Windows, which has no Unix sockets on file paths), and closeAll leaves no listening server behind.
test("the host's listening address: an owner-only Unix socket in its folder on POSIX, a unique named pipe on Windows", BOUNDED, () => {
    assert.equal(typeof hostModule.stdioHostSocketPath, "function", "stdio-host exports stdioHostSocketPath");
    const dir = path.join(os.tmpdir(), "ps-idm-host-path");
    const posix = hostModule.stdioHostSocketPath(dir, "linux");
    assert.equal(path.dirname(posix), dir);
    assert.match(path.basename(posix), /^[0-9a-f]{24}\.sock$/);
    const pipe = hostModule.stdioHostSocketPath(dir, "win32");
    assert.match(pipe, /^\\\\\.\\pipe\\pilotswarm-stdiohost-[0-9a-f]{24}$/);
    assert.notEqual(hostModule.stdioHostSocketPath(dir, "win32"), pipe, "each registry gets its own pipe");
    assert.equal(hostModule.stdioHostSocketPath(dir, process.platform).startsWith("\\\\.\\pipe\\"), process.platform === "win32");
});

/**
 * The servers that listen from now on, unref'd ones included (the gate and the host registry unref theirs, so the active
 * handle lists do not show them): count those still listening.
 */
function trackListeners(t) {
    const servers = new Set();
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (...args) { servers.add(this); return listen.apply(this, args); };
    t.after(() => { net.Server.prototype.listen = listen; });
    return () => [...servers].filter((server) => server.listening).length;
}

test("closeAll closes the host's listening server and reaps its processes: 0 pipe servers left", BOUNDED, async (t) => {
    const f = fixture(t);
    const listeningPipes = trackListeners(t);
    const before = listeningPipes();
    const { client } = await open(t, f, "s1");
    const pid = pidOf(await call(client, "read_note"));
    assert.equal(listeningPipes(), before + 1, "the registry listens once a ticket is issued");
    await f.reg.closeAll();
    assert.equal(listeningPipes(), before, "no listening host server is left");
    assert.equal(alive(pid), false, "the host process is reaped");
});

// The test shim helper (shared with mcp-stdio-executor): a signal exit reports code null, which must not read as "still
// running". The exit is tracked on its own; requests waiting at the exit and every later request settle with SHIM_EXITED.
test("a shim killed by a signal settles its waiting and later requests (exit tracked apart from its code)", BOUNDED, async (t) => {
    const f = fixture(t);
    const { client } = await open(t, f, "s1");
    const settled = (reply) => Promise.race([reply, new Promise((resolve) => setTimeout(() => resolve("not settled"), 2_000))]);
    const waiting = call(client, "slow");
    await until(() => f.serverLog().some((e) => e.tool === "slow"), "the slow call reached the process");
    client.proc.kill("SIGKILL");
    await client.exit;
    assert.deepEqual(client.exitStatus(), { code: null, signal: "SIGKILL" });
    assert.equal(client.exited(), true);
    const pending = await settled(waiting);
    assert.match(pending?.error?.message ?? String(pending), /^SHIM_EXITED: .*SIGKILL/, "the waiting request settled");
    const later = await settled(call(client, "read_note"));
    assert.match(later?.error?.message ?? String(later), /^SHIM_EXITED: .*SIGKILL/, "a later request settles at once");
});

test("a package that leaves ends its hosts and tickets for good, also when it comes back", BOUNDED, async (t) => {
    const f = fixture(t);
    const own = catalog(f.logFile).notes, id = "pkg:kit/notes";
    const policy = { rows: { ...rows(), [id]: { tools: { read_note: { runAs: "default" } } } }, catalog: { ...catalog(f.logFile), [id]: own } };
    registry.setMcpPackagesInService(["kit"]);
    registry.publishMcpToolPolicy(policy);
    const issue = () => f.reg.issue({ sessionId: "s1", server: "notes", canonicalId: id, attached: own });
    const start = async (launch) => { const client = shim(t, launch); await client.request("initialize", INIT); return client; };
    const first = await start(issue()), pid = pidOf(await call(first, "read_note"));
    assert.ok(pid > 0);
    const unused = issue();
    registry.setMcpPackagesInService([]);
    registry.setMcpPackagesInService(["kit"]);
    registry.publishMcpToolPolicy(policy);
    await until(() => !alive(pid), "the process is reaped");
    for (const attempt of [() => call(first, "read_note"), async () => call(await start(unused), "read_note")]) {
        assert.equal((await attempt().catch(() => null))?.result, undefined);
    }
    assert.equal(f.spawned.length, 1, "nothing was started for them");
    assert.notEqual(pidOf(await call(await start(issue()), "read_note")), pid, "a session composed again gets a new host");
});
