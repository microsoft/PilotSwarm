/**
 * A credentialed STDIO MCP server whose identity relay cannot open (as on Windows, where the relay's owner-only Unix
 * socket cannot listen), through the worker's own dispatch entry: SessionManager.getOrCreate builds the CLI's session
 * configuration (relay open, server drop, STDIO host tickets, composed hooks), and the CLI is emulated only at its edge
 * (the pre-call hooks it runs, then the launch it was given). Real pieces: the session manager, the identity relay host
 * (its listen fails on its socket path, the platform failure), the worker's STDIO host registry, the launcher shim and a
 * relay-aware STDIO server. Fakes: the session catalog, the CLI client, the owner's send and the network (counted).
 *
 * During the attempted call to the credentialed server every effect is counted and must be 0: host claims, process
 * starts, grants, credential lookups and sends. A public server of the same session is the working control.
 *
 * Run: node --test test/unit/mcp-relay-unavailable-dispatch.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, FIXTURE_RESOURCE_KEY } from "../support/identity-token-fixture.mjs";
import * as grants from "../../dist/mcp-call-grants.js";
import { createIdentityMcpRelayHost } from "../../dist/identity-mcp-relay.js";
import { declareRunAsMeToolAccess, publishTestMcpCatalog, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";
import { shimClient } from "../helpers/stdio-shim-client.mjs";

useRunAsMeRegistry();
const { SessionManager } = await import("../../dist/session-manager.js");

const BOUNDED = Object.freeze({ timeout: 60_000 });
const SERVER = fileURLToPath(new URL("../helpers/stdio-relay-mcp.mjs", import.meta.url));
const ROOT = "id-root";
const TOKEN_RESOURCES = JSON.stringify({ [FIXTURE_RESOURCE_KEY]: { provider: "entra", displayName: "Example API", resource: FIXTURE_RESOURCE,
    hosts: [FIXTURE_RESOURCE_HOST] } });

/** The relay's listen fails on its socket path as it does on Windows (EACCES on a path that is not a named pipe). */
function relayCannotListen(t, relayDir) {
    const listen = net.Server.prototype.listen;
    const attempts = [];
    net.Server.prototype.listen = function (...args) {
        const p = typeof args[0] === "string" ? args[0] : args[0]?.path;
        if (typeof p === "string" && p.startsWith(relayDir)) {
            attempts.push(p);
            process.nextTick(() => this.emit("error", Object.assign(new Error(`listen EACCES: permission denied ${p}`), { code: "EACCES" })));
            return this;
        }
        return listen.apply(this, args);
    };
    t.after(() => { net.Server.prototype.listen = listen; });
    return attempts;
}

async function fixture(t) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ps-idrelay-dispatch-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const logs = { cred: path.join(home, "cred.log"), public: path.join(home, "public.log") };
    const definition = (name) => ({ type: "stdio", command: process.execPath, args: [SERVER, logs[name]], tools: ["fetch", "echo"],
        env: { FIXTURE_UPSTREAM_URL: `https://${FIXTURE_RESOURCE_HOST}/mcp` } });
    const servers = { cred: definition("cred"), public: definition("public") };
    declareRunAsMeToolAccess({ mcpServers: { cred: ["fetch", "echo"], public: ["fetch", "echo"] } });
    publishTestMcpCatalog(servers, { cred: FIXTURE_RESOURCE_KEY });

    const effects = { lookups: [], sends: [], networkSends: [] };
    const relayDir = path.join(home, "relay");
    const listenAttempts = relayCannotListen(t, relayDir);
    const realRelay = createIdentityMcpRelayHost({
        send: async (request) => { effects.lookups.push(request.url.href); request.assertBeforeSend?.(); effects.sends.push(request.url.href);
            return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); },
        fetch: async (url) => { effects.networkSends.push(String(url)); return new Response("{}", { status: 200 }); },
        callerIdentity: async () => "user",
        sessionOwner: async () => "test\u0001alice",
        env: { PILOTSWARM_IDENTITY_TOKEN_RESOURCES: TOKEN_RESOURCES },
        dir: relayDir, log: () => {},
    });
    const opens = [];
    const relay = { ...realRelay, open: async (request) => {
        opens.push(request);
        try { return await realRelay.open(request); } catch (error) { opens.at(-1).error = error?.code ?? String(error?.message ?? error); throw error; }
    } };
    t.after(() => realRelay.closeAll());

    const manager = new SessionManager(undefined, null, {
        baseMcpServers: servers,
        mcpIdentityContexts: new Map([["cred", new Set(["default", "user"])], ["public", new Set(["default", "user"])]]),
        mcpCredentialTargets: new Map([["cred", FIXTURE_RESOURCE_KEY]]),
        identityMcpRelay: () => relay,
    }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    const configs = [];
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(path.join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c), deleteSession: async () => {} });
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => id === ROOT ? { mode: "user", provider: "test", subject: "alice", rootSessionId: id, identity: "user", binding: "owner-token-broker" } : null,
        getSession: async (id) => id === ROOT ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null,
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        await manager.shutdown?.();
    });

    const serverLog = (name) => fs.existsSync(logs[name])
        ? fs.readFileSync(logs[name], "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const counts = (name) => ({
        hostClaims: manager.mcpStdioHosts().filter((h) => h.canonicalId === name).length,
        starts: serverLog(name).filter((e) => e.event === "start").length,
        grants: grants.mcpCallGrantsForTests().filter((g) => g.server === name).length,
        lookups: effects.lookups.length,
        sends: effects.sends.length + effects.networkSends.length,
    });
    return { manager, configs, opens, listenAttempts, serverLog, counts, effects };
}

/**
 * The CLI's side of one MCP call, as the runtime makes it: its pre-tool hook on the CLI tool name, its pre-MCP hook on
 * (server, method), then a tools/call through the launch its configuration holds for that server (none: it cannot call
 * it). Answers what stopped the call, or the server's reply.
 */
async function cliCall(t, config, server, tool, marker) {
    const pre = await config.hooks.onPreToolUse({ toolName: `${server}-${tool}`, toolCallId: marker, toolArgs: {} }, { sessionId: ROOT });
    if (pre?.permissionDecision === "deny") return { refusedBy: "onPreToolUse", reason: pre.permissionDecisionReason };
    try { await config.hooks.onPreMcpToolCall({ serverName: server, toolName: tool, toolCallId: marker }, { sessionId: ROOT }); }
    catch (error) { return { refusedBy: "onPreMcpToolCall", reason: String(error?.message ?? error) }; }
    const launch = config.mcpServers?.[server];
    if (!launch) return { refusedBy: "configuration", reason: `the CLI was given no launch for MCP server "${server}"` };
    const client = shimClient(t, launch);
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli", version: "1" } });
    client.notify("notifications/initialized");
    return { reply: await client.request("tools/call", { name: tool, arguments: { marker } }) };
}

test("a credentialed STDIO server whose relay cannot open, through the worker's dispatch: the attempted call is refused with 0 host claims, starts, grants, lookups and sends; a public server works", BOUNDED, async (t) => {
    const f = await fixture(t);
    await f.manager.getOrCreate(ROOT, { toolNames: [] }, { turnIndex: 0 });
    const config = f.configs.at(-1);
    assert.ok(config, "the worker created the CLI session");

    // The worker tried to open the relay for the credentialed server only, and the platform refused the listen.
    assert.deepEqual(f.opens.map((o) => [o.server, o.credentialTarget, o.error]), [["cred", FIXTURE_RESOURCE_KEY, "EACCES"]]);
    assert.equal(f.listenAttempts.length, 1, "one listen attempt on the relay's socket path");
    assert.deepEqual(Object.keys(config.mcpServers ?? {}).sort(), ["public"], "the CLI is given the public server only");

    // The attempted call to the credentialed server, every effect counted across it.
    const before = f.counts("cred");
    assert.deepEqual(before, { hostClaims: 0, starts: 0, grants: 0, lookups: 0, sends: 0 });
    const refused = await cliCall(t, config, "cred", "fetch", "mark-cred");
    assert.equal(refused.reply, undefined, `the call is refused: ${JSON.stringify(refused)}`);
    assert.ok(refused.refusedBy, "a refusal is reported");
    t.diagnostic(`credentialed call refused by ${refused.refusedBy}: ${refused.reason}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(f.counts("cred"), { hostClaims: 0, starts: 0, grants: 0, lookups: 0, sends: 0 },
        `0 host claims, starts, grants, lookups and sends during the refused call (${refused.refusedBy}: ${refused.reason})`);
    assert.deepEqual(f.serverLog("cred"), [], "the credentialed server never ran");

    // The working control: the public server of the same session runs through its own host, with no credential.
    const control = await cliCall(t, config, "public", "echo", "mark-public");
    assert.equal(control.refusedBy, undefined, JSON.stringify(control));
    assert.match(String(control.reply?.result?.content?.[0]?.text), /^echo:\d+:local$/, JSON.stringify(control.reply));
    assert.deepEqual(JSON.parse(control.reply.result.content[1].text), { marker: "mark-public", status: "local", response: "local-mark-public" });
    const pub = f.counts("public");
    assert.deepEqual([pub.hostClaims, pub.starts, pub.grants], [1, 1, 0], "one host claimed and started for the public server, no grant");
    assert.equal(f.serverLog("public").find((e) => e.event === "start").relay, false, "the public host holds no relay socket");
    assert.deepEqual([f.effects.lookups, f.effects.sends, f.effects.networkSends], [[], [], []], "0 credential use in the session");
    assert.deepEqual(f.counts("cred"), { hostClaims: 0, starts: 0, grants: 0, lookups: 0, sends: 0 }, "still nothing for the credentialed server");
});
