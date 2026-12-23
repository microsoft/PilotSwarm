/**
 * Row 15, live: one STDIO MCP server offered to several sessions of one worker, through the real SessionManager, the
 * real Copilot CLI (it starts the launcher shim and talks to it), the worker-owned STDIO host registry and the real
 * identity MCP relay.
 *
 * Only the edges are fakes: the model (a scripted local endpoint), the token store, and the upstream HTTP service that
 * the server calls through the relay. The STDIO server is a real child of the worker (here: this process, which hosts
 * the SessionManager), one per (server, session), started on its first authorized call. It logs its start (pid, parent pid,
 * whether it holds a relay socket) and every method call with the caller the model named. It sends each call upstream
 * through its relay when it has one, and writes a marker file for write_note. The upstream service records the
 * credential every request carried.
 *
 * Sessions: "default" and "ops" (default identity, the same server config), "alice" and "bob" (Run-as-me, identity
 * "user", two owners), "reviewer" (identity "reviewer"). The server's identityContexts list all three registered ids
 * (the old "default" context served reviewer too), so its method rows decide: they ("mcp:notes/read_note",
 * "mcp:notes/write_note", the same row, one runAs as a STDIO server needs) admit default and user, not reviewer.
 *
 * Run: node --test test/unit/mcp-stdio-sharing-live.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tracingChannel } from "node:diagnostics_channel";
import { sealIdentityToken } from "../../dist/identity-token-crypto.js";
import {
    createFixtureKeyProvider, fixtureKeyProviderEnv, FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY, storedBearerCredential,
} from "../support/identity-token-fixture.mjs";
import {
    ambientProvider, declareMcpToolIdentities, identityRegistry, mcpTransportBindingOf, publishMcpToolPolicy, registerIdentity,
    validateMcpToolIdentities, validateToolIdentityDeclarations,
} from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { SessionManager } from "../../dist/session-manager.js";
import { ModelProviderRegistry } from "../../dist/model-providers.js";
import { loadMcpConfig, mcpCredentialTarget, mcpServerIdentities } from "../../dist/mcp-loader.js";
import { createIdentityMcpRelayHost } from "../../dist/identity-mcp-relay.js";
import { createIdentityUserDelegation } from "../../dist/identity-user-fetch.js";
import { createMemoryIdentityToolCallStore } from "../../dist/identity-tool-audit.js";
import { useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createJoinedTestTeardown, shutdownAfterPending } from "../helpers/joined-test-teardown.mjs";

const SKIP = process.platform === "win32" ? "the relay serves owner-only Unix sockets and the test reads /proc" : false;
const MODEL = "gpt-4.1";
const realFetch = globalThis.fetch;

useRunAsMeRegistry();
registerIdentity({ id: "reviewer", label: "Reviewer", provider: ambientProvider(), policy: { sharing: "allowed" } });
declareMcpToolIdentities({ notes: { tools: {
    read_note: { visibleTo: ["default", "user"], runAs: "inherit" },
    write_note: { visibleTo: ["default", "user"], runAs: "inherit" },
} } });
identityRegistry();
validateToolIdentityDeclarations({
    builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
    tools: [], toolScopeOverrides: {},
});
validateMcpToolIdentities({ notes: { transport: "stdio" } });

/** The real STDIO MCP server: newline-delimited JSON-RPC on stdin/stdout. argv: log file, marker directory. */
const SERVER_SOURCE = String.raw`
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
const instance = randomUUID();
const [logPath, markerDir] = process.argv.slice(2);
const socketPath = process.env.PILOTSWARM_IDENTITY_RELAY_SOCKET ?? null;
const ticket = process.env.PILOTSWARM_IDENTITY_RELAY_TICKET ?? null;
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ppid: process.ppid, ...entry }) + "\n");
log({ event: "start", relay: Boolean(socketPath), ticket: Boolean(ticket) });
let relay = null;
function relayClient() {
    if (relay) return relay;
    relay = new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        const waiting = new Map();
        let buffer = "";
        let opened = null;
        socket.setEncoding("utf8");
        socket.on("error", reject);
        socket.on("data", (chunk) => {
            buffer += chunk;
            let i;
            while ((i = buffer.indexOf("\n")) >= 0) {
                const frame = JSON.parse(buffer.slice(0, i));
                buffer = buffer.slice(i + 1);
                if (opened === null) { opened = frame; if (frame.ok) resolve(send); else reject(new Error(JSON.stringify(frame))); continue; }
                waiting.get(frame.id)?.(frame);
                waiting.delete(frame.id);
            }
        });
        const send = (frame) => new Promise((done) => { waiting.set(frame.id, done); socket.write(JSON.stringify(frame) + "\n"); });
        socket.once("connect", () => socket.write(JSON.stringify({ ticket }) + "\n"));
    });
    return relay;
}
let upstreamId = 0;
const tools = ["read_note", "write_note"].map((name) => ({ name, description: name + " (fixture)",
    inputSchema: { type: "object", properties: { caller: { type: "string" } }, required: ["caller"] } }));
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    let result = {};
    if (message.method === "initialize") {
        result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } };
    } else if (message.method === "tools/list") {
        result = { tools };
    } else if (message.method === "tools/call") {
        const name = message.params.name;
        const caller = message.params.arguments?.caller ?? null;
        const entry = { event: "call", tool: name, caller, relay: Boolean(socketPath) };
        if (caller?.startsWith("lifecycle_")) entry.instance = instance;
        if (socketPath) {
            const id = ++upstreamId;
            try {
                const send = await relayClient();
                // A relay-aware server echoes its call's grant and method on each relay request.
                const answer = await send({ id, method: "POST", url: "https://" + process.env.FIXTURE_UPSTREAM_HOST + "/mcp",
                    grant: message.params._meta?.["pilotswarm/grant"], tool: name,
                    headers: { "content-type": "application/json", accept: "application/json" },
                    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { caller, pid: process.pid } } }) });
                entry.upstream = answer.status ?? answer.error?.code ?? "no-answer";
            } catch (error) { entry.upstream = "relay-error: " + error.message; }
        }
        log(entry);
        if (name === "write_note") fs.writeFileSync(path.join(markerDir, "write-" + caller + "-" + process.pid), "");
        result = { content: [{ type: "text", text: name + " by " + caller + " in " + process.pid + " upstream " + (entry.upstream ?? "none") }] };
        if (entry.instance) result.content[0].text += " instance " + entry.instance;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
});
`;

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims) => `${b64u({ typ: "JWT", alg: "none" })}.${b64u(claims)}.fixture-sig`;
const tokenFor = (oid) => jwt({ aud: FIXTURE_RESOURCE, oid, exp: Math.floor(Date.now() / 1000) + 3600 });
const tokenResources = () => JSON.stringify({
    [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE, hosts: [FIXTURE_RESOURCE_HOST] },
});

/** The upstream service: it reads the credential of every request (whose token, for which audience). */
async function upstream() {
    const received = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            let rpc = null;
            try { rpc = JSON.parse(body); } catch {}
            const match = /^Bearer ([^.\s]+)\.([^.\s]+)\.([^.\s]+)$/.exec(req.headers.authorization ?? "");
            let claims = null;
            if (match) try { claims = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8")); } catch {}
            const ok = claims?.aud === FIXTURE_RESOURCE && claims.exp * 1000 > Date.now();
            received.push({ tool: rpc?.params?.name ?? null, caller: rpc?.params?.arguments?.caller ?? null, pid: rpc?.params?.arguments?.pid ?? null,
                oid: claims?.oid ?? null, authorization: req.headers.authorization ?? null });
            res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, result: { content: [{ type: "text", text: "upstream ok" }] } }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { received, origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

/** The sessions: the caller name the model uses, the stored identity row, and the owner. */
function sessionRows() {
    const row = (caller, identity, owner) => ({ id: randomUUID(), caller, identity, owner });
    return [
        row("default", { mode: "default", provider: null, subject: null, identity: "default", binding: "ambient" }, { provider: "test", subject: "ops" }),
        row("ops", { mode: "default", provider: null, subject: null, identity: "default", binding: "ambient" }, { provider: "test", subject: "ops-2" }),
        row("alice", { mode: "user", provider: "entra", subject: "oid-alice", identity: "user", binding: "owner-token-broker" }, { provider: "entra", subject: "oid-alice" }),
        row("bob", { mode: "user", provider: "entra", subject: "oid-bob", identity: "user", binding: "owner-token-broker" }, { provider: "entra", subject: "oid-bob" }),
        row("reviewer", { mode: "default", provider: null, subject: null, identity: "reviewer", binding: "ambient" }, { provider: "test", subject: "rev" }),
    ];
}

/** The token store: one sealed token per Run-as-me owner, for that owner's own root. Every lookup is recorded. */
async function tokenStore(rows) {
    const lookups = [];
    const envelopes = new Map();
    for (const r of rows.filter((x) => x.identity.mode === "user")) {
        envelopes.set(r.owner.subject, { root: r.id, envelope: await sealIdentityToken(createFixtureKeyProvider(), {
            purpose: "cache", rootSessionId: r.id, resource: FIXTURE_RESOURCE_KEY, ownerProvider: r.owner.provider, ownerSubject: r.owner.subject,
        }, tokenFor(r.owner.subject), storedBearerCredential(FIXTURE_RESOURCE_KEY, tokenResources())) });
    }
    return {
        lookups,
        async getStoredToken(root, resource, owner) {
            lookups.push({ root, resource, subject: owner?.subject });
            const held = envelopes.get(owner?.subject);
            return held && held.root === root && resource === FIXTURE_RESOURCE_KEY
                ? { envelope: held.envelope, expiresAt: Date.now() + 3_600_000, generation: 0, ownerGeneration: 0 } : null;
        },
        async isCurrent({ generation, ownerGeneration }) { return generation === 0 && ownerGeneration === 0; },
        async putStoredToken() { return true; },
        async revokeStoredToken() { return false; },
        async evictStoredToken() { return false; },
        async createRequest() { lookups.push({ request: true }); return { generation: 0, ownerGeneration: 0 }; },
        async takeHandoff() { return null; },
        async getRequest() { return null; },
        async getStop() { return { stopped: false, generation: 0 }; },
    };
}

/** The scripted model: each prompt says "CALLER=<name> CALL=<method>"; it calls that method of notes, then reports. */
function scriptedModel() {
    const offered = [];
    const text = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((p) => p?.text ?? "").join(""));
    const respond = (body) => {
        const prompt = (body.messages ?? []).filter((m) => m.role === "user").map(text).findLast((s) => /CALLER=\w+ CALL=\w+/.test(s));
        const match = prompt && /CALLER=(\w+) CALL=(\w+)/.exec(prompt);
        if (!match) return { content: "ok" };
        const [, caller, method] = match;
        const last = body.messages.at(-1);
        if (last?.role === "tool") return { content: `RESULT ${caller} ${method}: ${text(last)}` };
        const names = (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
        offered.push({ caller, method, notes: names.filter((name) => name.includes("note")) });
        // A session that is not offered the server still tries the method by its CLI name: it must not reach the server.
        return { tools: [{ name: names.find((name) => name.endsWith(`-${method}`)) ?? `notes-${method}`, args: { caller } }] };
    };
    return { offered, respond };
}

/** Live processes whose command line names `script`, with their parent's command line. */
function liveServerProcesses(script) {
    const out = [];
    for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        let cmdline;
        try { cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0"); } catch { continue; }
        if (!cmdline.includes(script)) continue;
        const ppid = Number(/^PPid:\s+(\d+)$/m.exec(fs.readFileSync(`/proc/${entry}/status`, "utf8"))?.[1]);
        let parent = "";
        try { parent = fs.readFileSync(`/proc/${ppid}/cmdline`, "utf8").split("\0").join(" "); } catch {}
        out.push({ pid: Number(entry), ppid, parent });
    }
    return out;
}

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

async function withinDeadline(work, label) {
    let timer;
    try {
        return await Promise.race([work, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 20_000);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

test("STDIO, live under the real CLI: who gets a server process, a refused caller reaches nothing, each call carries its own caller's credential",
    { skip: SKIP, timeout: 240_000 }, async (t) => {
        await using teardown = createJoinedTestTeardown(t);
        teardown.checkActive();
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-stdio-live-"));
        teardown.defer(() => fs.rmSync(home, { recursive: true, force: true }));
        const script = path.join(home, "notes-server.mjs");
        const logPath = path.join(home, "server-log.jsonl");
        const markerDir = path.join(home, "markers");
        fs.mkdirSync(markerDir);
        fs.writeFileSync(script, SERVER_SOURCE);

        // The deployment's .mcp.json, read and split as the worker does: identityContexts and credentialTarget are its own.
        const pluginDir = path.join(home, "plugin");
        fs.mkdirSync(pluginDir);
        fs.writeFileSync(path.join(pluginDir, ".mcp.json"), JSON.stringify({ notes: {
            type: "stdio", command: process.execPath, args: [script, logPath, markerDir], tools: ["*"],
            env: { FIXTURE_UPSTREAM_HOST: FIXTURE_RESOURCE_HOST },
            identityContexts: ["default", "user", "reviewer"], identityContextsVersion: 2, credentialTarget: FIXTURE_RESOURCE_KEY,
        } }));
        const loaded = loadMcpConfig(pluginDir);
        const registered = identityRegistry();
        const contexts = mcpServerIdentities("notes", loaded.notes, { ids: registered.ids(), defaultId: registered.defaultIdentity().id });
        // The relay serves an identity whose provider is not ambient, as the worker judges it.
        const relayable = (id) => { const identity = registered.get(id); return Boolean(identity) && identity.providerKind !== "ambient"; };
        const target = mcpCredentialTarget("notes", loaded.notes, contexts, relayable);
        delete loaded.notes.identityContexts;
        delete loaded.notes.identityContextsVersion;
        delete loaded.notes.credentialTarget;
        assert.equal(target, FIXTURE_RESOURCE_KEY);
        // The worker publishes its catalog with the rows; the STDIO host runs the published definition.
        publishMcpToolPolicy({ catalog: { notes: mcpTransportBindingOf(loaded.notes, target) } });

        const rows = sessionRows();
        const byId = new Map(rows.map((r) => [r.id, r]));
        const byCaller = Object.fromEntries(rows.map((r) => [r.caller, r]));
        const tokens = await tokenStore(rows);
        teardown.checkActive();
        const service = await teardown.acquire(upstream, service => service.close());
        const catalog = {
            cmsSchema: "cms_stdio_live",
            identityTokenStore: () => tokens,
            recordEvents: async () => {},
            identityToolCallStore: () => createMemoryIdentityToolCallStore(),
            getSessionIdentity: async (id) => (byId.has(id) ? { rootSessionId: id, sessionId: id, ...byId.get(id).identity } : null),
            getSession: async (id) => (byId.has(id) ? { sessionId: id, owner: byId.get(id).owner, state: "running", status: "running",
                isSystem: false, parentSessionId: null, rootSessionId: id } : null),
        };
        const env = { ...fixtureKeyProviderEnv(), PILOTSWARM_IDENTITY_SESSIONS: "1", PILOTSWARM_IDENTITY_TOKEN_RESOURCES: tokenResources() };
        // The network edge: the request the real code built, headers unchanged, to the loopback service.
        const fetch = async (input, init) => {
            const url = new URL(String(typeof input === "string" ? input : input?.url ?? input));
            assert.equal(url.host, FIXTURE_RESOURCE_HOST, "the relay only sends to the target's host");
            return realFetch(`${service.origin}${url.pathname}`, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body });
        };
        const delegation = createIdentityUserDelegation({ catalog, env, fetch, log: () => {} });
        assert.ok(delegation, "user-token delegation is on");

        const model = scriptedModel();
        const provider = await teardown.acquire(() => createNativeCopilotProvider(model.respond), provider => provider.close());
        const registry = new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: provider.baseUrl, apiKey: "synthetic", models: [MODEL] }] });
        let manager;
        // Wired as the worker wires it: the relay checks each request for the session's trusted caller.
        const relay = createIdentityMcpRelayHost({ delegation, env, log: () => {}, callerIdentity: (sessionId) => manager.mcpCallerIdentityId(sessionId),
            sessionOwner: (sessionId) => manager.mcpSessionOwner(sessionId) });
        teardown.defer(() => { relay.closeAll(); fs.rmSync(relay.dir, { recursive: true, force: true }); });
        manager = new SessionManager(undefined, null, {
            nativeSubagents: "off", modelProviders: registry, turnTimeoutMs: 60_000,
            baseMcpServers: loaded,
            mcpIdentityContexts: new Map([["notes", contexts]]),
            mcpCredentialTargets: new Map([["notes", target]]),
            identityMcpRelay: () => relay,
        }, path.join(home, "session-state"));
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        manager.setSessionCatalog(catalog);

        // Keep the actual ChildProcess objects, not CLI shims or a later process with a recycled PID.
        const children = [];
        const cleanupErrors = [];
        const reaps = new Map();
        let pendingCreate;
        let reaping = false;
        const reap = child => {
            if (reaps.has(child)) return;
            reaps.set(child, Promise.resolve().then(async () => {
                if (child.exitCode !== null || child.signalCode !== null) return;
                const { promise, resolve } = Promise.withResolvers();
                child.once("exit", resolve);
                try {
                    child.kill("SIGKILL");
                    await withinDeadline(promise, `cleanup of fixture child ${child.pid}`);
                } finally {
                    child.off("exit", resolve);
                }
            }).catch(error => { cleanupErrors.push(error); }));
        };
        const joinReaps = async () => {
            let count;
            do {
                count = reaps.size;
                await Promise.all(reaps.values());
            } while (count !== reaps.size);
        };
        const spawned = tracingChannel("child_process.spawn").end;
        const track = ({ process: child }) => {
            const argv = child.spawnargs;
            if (child.spawnfile === process.execPath && argv.length === 4 && argv[1] === script
                && argv[2] === logPath && argv[3] === markerDir) {
                children.push(child);
                if (reaping) {
                    cleanupErrors.push(new Error("Fixture child started during teardown"));
                    reap(child);
                }
            }
        };
        spawned.subscribe(track);
        teardown.defer(async () => {
            const errors = cleanupErrors;
            try {
                const shutdown = shutdownAfterPending(() => manager.shutdown(), pendingCreate)
                    .catch(error => { errors.push(error); });
                let timedOut = false;
                try {
                    await withinDeadline(shutdown, "STDIO fixture manager shutdown");
                } catch (error) {
                    timedOut = true;
                    errors.push(error);
                }
                const survivors = children.filter(child => child.exitCode === null && child.signalCode === null);
                if (survivors.length) errors.push(new Error("Manager shutdown left a fixture child running"));
                reaping = true;
                for (const child of survivors) reap(child);
                try { await withinDeadline(joinReaps(), "fixture child cleanup"); }
                catch (error) { errors.push(error); }
                if (timedOut) {
                    try { await withinDeadline(shutdown, "manager shutdown after fixture child cleanup"); }
                    catch (error) { errors.push(error); }
                }
                try { await withinDeadline(joinReaps(), "late fixture child cleanup"); }
                catch (error) { errors.push(error); }
                if (errors.length) throw new AggregateError(errors, "STDIO fixture teardown failed");
            } finally {
                spawned.unsubscribe(track);
            }
        });
        // After the verdict, prevent later interpreters from serving this script; keep tracking late starts until shutdown.
        teardown.defer(() => fs.rmSync(script, { force: true }));

        const turns = new Map();
        const results = [];
        const turn = async (caller, method) => {
            teardown.checkActive();
            const r = byCaller[caller];
            const config = { model: `fixture:${MODEL}`, workingDirectory: home };
            const index = turns.get(caller) ?? 0;
            turns.set(caller, index + 1);
            if (index === 0) manager.setConfig(r.id, config);
            pendingCreate = manager.getOrCreate(r.id, config, { turnIndex: index });
            let managed;
            try { managed = await pendingCreate; }
            finally { pendingCreate = undefined; }
            teardown.checkActive();
            const result = await managed.runTurn(`CALLER=${caller} CALL=${method}`, { onEvent: () => {} });
            teardown.checkActive();
            results.push({ caller, method, type: result.type, content: String(result.content ?? result.message ?? "") });
            return result;
        };
        // Allowed and refused calls interleave on the live processes; every session stays warm throughout.
        const plan = [["alice", "read_note"], ["default", "write_note"], ["reviewer", "write_note"], ["bob", "write_note"],
            ["alice", "write_note"], ["ops", "write_note"], ["reviewer", "read_note"], ["default", "read_note"], ["bob", "read_note"], ["ops", "read_note"]];
        for (const [caller, method] of plan) await turn(caller, method);
        const live = liveServerProcesses(script);
        const log = readLines(logPath);
        const markers = fs.readdirSync(markerDir).sort();
        const evidence = { results, offered: model.offered, log, live, markers, upstream: service.received.map(({ authorization, ...r }) => r),
            lookups: tokens.lookups.map((l) => ({ ...l, root: l.root ? byId.get(l.root)?.caller ?? "unknown-root" : undefined })) };
        console.log(`STDIO_LIVE_EVIDENCE ${JSON.stringify(evidence)}`);

        for (const r of results) assert.equal(r.type, "completed", JSON.stringify(r));
        const starts = log.filter((e) => e.event === "start");
        const calls = log.filter((e) => e.event === "call");
        const pidsOf = (caller) => [...new Set(calls.filter((c) => c.caller === caller).map((c) => c.pid))];

        // (a) How many server processes really start, and who shares one. Each is a child of the worker's STDIO host
        // registry (this process hosts the SessionManager), never of the Copilot CLI, which runs only the launcher shim:
        // one host per (server, session), started on the session's first authorized call; no process is shared.
        assert.equal(live.length, starts.length, "every server process that started is still alive under the worker");
        for (const p of live) {
            assert.equal(p.ppid, process.pid, "the worker, not the CLI, started the server");
            assert.doesNotMatch(p.parent, /copilot|--stdio|--headless/, `the server's parent is not the Copilot CLI: ${p.parent}`);
        }
        for (const caller of ["default", "ops", "alice", "bob"]) assert.equal(pidsOf(caller).length, 1, `${caller}: one live process for both calls`);
        const [defaultPid, opsPid, alicePid, bobPid] = ["default", "ops", "alice", "bob"].map((c) => pidsOf(c)[0]);
        assert.equal(new Set([defaultPid, opsPid, alicePid, bobPid]).size, 4, "no two sessions share a server process, the same config included");
        assert.equal(starts.length, 4, "one process per session offered the server: default, ops, alice, bob; none for reviewer");
        assert.deepEqual(new Set(starts.map((s) => s.pid)), new Set([defaultPid, opsPid, alicePid, bobPid]));
        for (const pid of [alicePid, bobPid]) assert.equal(starts.find((s) => s.pid === pid)?.relay, true, "an owner-bound process holds its relay");
        for (const pid of [defaultPid, opsPid]) assert.equal(starts.find((s) => s.pid === pid)?.relay, false, "a default session's process holds no relay");
        for (const pid of new Set(calls.map((c) => c.pid))) {
            assert.equal(new Set(calls.filter((c) => c.pid === pid).map((c) => c.caller)).size, 1, `process ${pid} served one caller only`);
        }

        // (b) The refused caller reaches nothing: it is not offered the server, its calls are refused, the server logs
        // nothing for it, no marker is written, and nothing goes upstream for it.
        for (const o of model.offered.filter((x) => x.caller === "reviewer")) assert.deepEqual(o.notes, [], "reviewer is not offered notes");
        for (const o of model.offered.filter((x) => x.caller !== "reviewer")) {
            assert.ok(o.notes.some((n) => n.endsWith("-read_note")) && o.notes.some((n) => n.endsWith("-write_note")), JSON.stringify(o));
        }
        for (const r of results.filter((x) => x.caller === "reviewer")) {
            assert.match(r.content, new RegExp(`TOOL_CALLER_DENIED: Identity 'reviewer' cannot call '${r.method}'`), "refused by the method's own row, on this call");
            assert.doesNotMatch(r.content, /by reviewer in \d+/, "no server answer");
        }
        assert.equal(calls.filter((c) => c.caller === "reviewer").length, 0, "the server logged no reviewer call");
        assert.equal(markers.filter((m) => m.startsWith("write-reviewer")).length, 0, "no reviewer marker");
        assert.equal(service.received.filter((r) => r.caller === "reviewer").length, 0, "nothing upstream for reviewer");

        // (c) Each admitted call reaches the server, and its upstream request carries that caller's own token, never the
        // other owner's; the default session's calls carry none (no relay).
        assert.deepEqual(markers, [`write-alice-${alicePid}`, `write-bob-${bobPid}`, `write-default-${defaultPid}`, `write-ops-${opsPid}`]);
        for (const caller of ["alice", "bob"]) {
            const mine = calls.filter((c) => c.caller === caller);
            assert.deepEqual(mine.map((c) => c.tool).sort(), ["read_note", "write_note"]);
            for (const c of mine) assert.equal(c.upstream, 200, JSON.stringify(c));
            const sent = service.received.filter((r) => r.caller === caller);
            assert.equal(sent.length, 2);
            for (const s of sent) {
                assert.equal(s.oid, byCaller[caller].owner.subject, `${caller}'s request carries ${caller}'s token`);
                assert.equal(s.pid, caller === "alice" ? alicePid : bobPid);
            }
        }
        for (const c of calls.filter((x) => x.caller === "default" || x.caller === "ops")) { assert.equal(c.relay, false); assert.equal(c.upstream, undefined); }
        assert.equal(service.received.length, 4, "only the four owner-bound calls went upstream");
        assert.ok(tokens.lookups.length > 0 && tokens.lookups.every((l) => !l.request), "tokens were read; no sign-in was requested");
        for (const l of tokens.lookups) {
            assert.equal(l.subject, byId.get(l.root)?.owner.subject, "each credential lookup is for the owner of its own session");
            assert.equal(byId.get(l.root)?.identity.mode, "user", "no lookup for a default or refused session");
        }

        // (d) Decided per call: the refused calls between the admitted ones changed nothing on the live processes; each
        // later admitted call (both methods) still reached the same process with its own caller's credential.
        const order = calls.map((c) => `${c.caller}:${c.tool}`);
        assert.deepEqual(order, ["alice:read_note", "default:write_note", "bob:write_note", "alice:write_note", "ops:write_note",
            "default:read_note", "bob:read_note", "ops:read_note"]);

        // The caller argument is only an echo marker here. The real session and its original process come from the manager.
        const freshRead = async (managed, caller, pid) => {
            teardown.checkActive();
            const marker = `lifecycle_${caller}_${randomUUID().replaceAll("-", "")}`;
            const reply = await managed.runTurn(`CALLER=${marker} CALL=read_note`, { onEvent: () => {} });
            teardown.checkActive();
            assert.equal(reply.type, "completed", `${caller}: expected a completed fixture turn`);
            const entries = readLines(logPath).filter(e => e.event === "call" && e.caller === marker);
            assert.equal(entries.length, 1, `${caller}: expected one server record for this nonce`);
            const [entry] = entries;
            assert.equal(entry.tool, "read_note");
            assert.equal(entry.pid, pid);
            assert.match(entry.instance, /^[0-9a-f-]{36}$/);
            assert.ok(reply.content.includes(`read_note by ${marker} in ${pid} upstream none instance ${entry.instance}`),
                `${caller}: missing fresh reply from the original fixture server`);
            return entry;
        };
        const sessionA = byCaller.default.id, sessionB = byCaller.ops.id;
        const hostPids = id => manager.mcpStdioHosts().filter(h => h.sessionId === id && h.canonicalId === "notes").map(h => h.pid);
        const warmB = manager.sessions.get(sessionB);
        const a = await freshRead(manager.sessions.get(sessionA), "default", defaultPid);
        const b = await freshRead(warmB, "ops", opsPid);
        assert.notEqual(a.instance, b.instance);
        assert.deepEqual(hostPids(sessionA), [a.pid]);
        assert.deepEqual(hostPids(sessionB), [b.pid]);
        assert.deepEqual(children.map(c => c.pid).sort(), starts.map(s => s.pid).sort());
        const childA = children.find(c => c.pid === a.pid), childB = children.find(c => c.pid === b.pid);
        for (const child of [childA, childB]) {
            assert.equal(child.exitCode, null);
            assert.equal(child.signalCode, null);
        }
        let aExited = false;
        const onExit = () => { aExited = true; };
        childA.once("exit", onExit);
        try {
            await withinDeadline(manager.dropWarmSession(sessionA).then(() => {
                teardown.checkActive();
                assert.ok(aExited, "dropWarmSession returned before the original A child emitted exit");
            }), "dropping serving session A");
        } finally {
            childA.off("exit", onExit);
        }
        assert.deepEqual(hostPids(sessionA), []);
        assert.ok(manager.sessions.get(sessionB) === warmB, "B changed warm session");
        const after = await freshRead(warmB, "ops", b.pid);
        assert.equal(after.instance, b.instance);
        assert.deepEqual(hostPids(sessionB), [b.pid]);
        assert.equal(childB.exitCode, null);
        assert.equal(childB.signalCode, null);
        assert.equal(children.length, starts.length, "the warm drop must not start a replacement");
        assert.deepEqual(readLines(logPath).slice(log.length), [a, b, after], "only the three nonce-bearing calls reached the servers");
    });
