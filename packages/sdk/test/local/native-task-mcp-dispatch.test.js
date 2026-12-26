// Product finding P1 (IDENT-MANIFEST S4) with Security's containment (T3): a native task's MCP access crosses the
// worker's dispatch, and a native task gets no STDIO MCP at all. The real SessionManager opens a real CLI session whose
// model is a local scripted endpoint; the parent starts native tasks (swarm-explore) whose MCP tools come from the agent's
// nativeTaskTools (docs/read_note, a STDIO server; web/search, an HTTP server the parent may also call web/fetch on; an
// SSE server that never dispatches). Checked through the real runtime:
// (a) native STDIO is absent from the task's configuration and offer; named anyway it never runs, and a direct claim with
//     the parent's spent ticket is refused: 0 host claims, process starts, grants and sends, while the parent's host is
//     live;
// (b) the parent's STDIO server works in the same session (its host, a worker grant, the scrubbed environment);
// (c) native HTTP works only through a worker-issued gate endpoint of its own (not the parent's), bound to the published
//     binding, for repeated calls in two tasks;
// (d) a parent-only method of the shared HTTP server (web/fetch) is denied to the native task: not offered, and refused at
//     its gate endpoint with 0 upstream sends;
// (e) no deployment secret, configured header or upstream URL in any native entry; the undispatched SSE server is absent;
//     the native servers are a subset of the parent's dispatched servers; the identity hooks run for native calls.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ambientProvider, declareMcpToolIdentities, declareNoInteractionPolicy, registerIdentity, resetIdentityRegistryForTests,
    mcpTransportBindingOf, publishMcpToolPolicy, sealIdentityRegistry, validateMcpToolIdentities, validateToolIdentityDeclarations,
} from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";
import { mcpCallGrantsForTests, resetMcpCallGrantsForTests } from "../../src/mcp-call-grants.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";

const NOTES_MCP = fileURLToPath(new URL("../helpers/native-task-mcp.mjs", import.meta.url));
const SECRET = "Bearer DEPLOYMENT-SECRET-native-fixture";
const CANARY = "canary-not-a-credential";
const cleanup = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

const lines = (path) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

function registerIdentities() {
    resetIdentityRegistryForTests();
    resetMcpCallGrantsForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    declareMcpToolIdentities({
        docs: { tools: { read_note: { runAs: "inherit" }, write_note: { runAs: "inherit" } } },
        orphan: { tools: { read_note: { runAs: "inherit" } } },
        web: { tools: { search: { runAs: "default" }, fetch: { runAs: "default" } } },
    });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])], tools: [],
        toolScopeOverrides: Object.fromEntries(COPILOT_CLI_BUILTIN_TOOL_NAMES.map(name => [name, ["default"]])),
    });
    validateMcpToolIdentities({ docs: { transport: "stdio" }, orphan: { transport: "http" }, web: { transport: "http" } });
    cleanup.push(async () => { resetIdentityRegistryForTests(); resetMcpCallGrantsForTests(); });
}

/** A local HTTP MCP server (JSON responses): every request it sees, with its Authorization header. */
async function httpUpstream() {
    const seen = [];
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            if (req.method !== "POST") { res.writeHead(405).end(); return; }
            const message = JSON.parse(body || "{}");
            seen.push({ url: req.url, method: message.method, tool: message.params?.name ?? null, authorization: req.headers.authorization ?? null });
            if (message.id === undefined) { res.writeHead(202).end(); return; }
            const result = message.method === "initialize"
                ? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "web", version: "1" } }
                : message.method === "tools/list" ? { tools: ["search", "fetch"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) }
                : message.method === "tools/call" ? { content: [{ type: "text", text: `HTTP_${String(message.params?.name).toUpperCase()}_RESULT` }] } : {};
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise((resolve) => server.close(resolve)));
    return { url: `http://127.0.0.1:${server.address().port}/mcp`, seen };
}

/** The scripted model: a request whose last user message holds "RUN <plan>" makes that plan's calls, one per step. */
async function scriptedModel(plans) {
    const provider = await createNativeCopilotProvider(async (body) => {
        const messages = body.messages ?? [];
        const text = (m) => typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
        const lastUser = messages.map(m => m.role).lastIndexOf("user");
        const planId = /RUN (\S+)/.exec(lastUser >= 0 ? text(messages[lastUser]) : "")?.[1];
        const plan = planId ? plans.get(planId) : undefined;
        if (!plan || !Array.isArray(body.tools)) return { content: "DONE" };
        const step = messages.slice(lastUser + 1).filter(m => m.role === "assistant").length;
        const entry = plan[step];
        if (!entry) return { content: "DONE" };
        const offered = body.tools.map(t => t.function?.name ?? t.name ?? t.custom?.name);
        const name = typeof entry.tool === "function" ? offered.find(entry.tool) ?? `missing-${entry.label}` : entry.tool;
        return { tools: [{ name, args: entry.args ?? {} }] };
    });
    cleanup.push(() => provider.close());
    return provider;
}

/** Each conversation's tool calls and results, keyed by the plan named in its last user message. */
function conversations(requests) {
    const byPlan = new Map();
    for (const r of requests) {
        const users = (r.messages ?? []).filter(m => m.role === "user");
        const content = users.at(-1)?.content;
        const plan = /RUN (\S+)/.exec(typeof content === "string" ? content : JSON.stringify(content ?? ""))?.[1];
        if (plan) byPlan.set(plan, r);
    }
    const out = new Map();
    for (const [plan, r] of byPlan) {
        const results = new Map((r.messages ?? []).filter(m => m.role === "tool").map(m => [m.tool_call_id, typeof m.content === "string" ? m.content : JSON.stringify(m.content)]));
        out.set(plan, {
            offered: (r.tools ?? []).map(t => t.function?.name ?? t.name ?? t.custom?.name),
            calls: (r.messages ?? []).filter(m => m.role === "assistant").flatMap(m => m.tool_calls ?? [])
                .map(c => ({ id: c.id, name: c.function?.name ?? c.name, result: results.get(c.id) })),
        });
    }
    return out;
}

describe("a native task's MCP access crosses the worker's dispatch; native tasks have no STDIO MCP (P1, T3 containment)", () => {
    it("native STDIO absent and refused while the parent's host is live; parent STDIO works; native HTTP only through its own gate endpoint; a parent-only method denied", { timeout: 240_000 }, async () => {
        registerIdentities();
        const home = mkdtempSync(join(tmpdir(), "ps-native-dispatch-"));
        cleanup.push(async () => rmSync(home, { recursive: true, force: true }));
        const previousCanary = process.env.PS_NATIVE_CANARY;
        process.env.PS_NATIVE_CANARY = CANARY;
        cleanup.push(async () => { if (previousCanary === undefined) delete process.env.PS_NATIVE_CANARY; else process.env.PS_NATIVE_CANARY = previousCanary; });
        const up = await httpUpstream();
        const docsCalls = join(home, "docs-calls.log");
        const docsProcs = join(home, "docs-procs.log");
        const servers = {
            docs: { type: "stdio", command: process.execPath, args: [NOTES_MCP, docsCalls, docsProcs], tools: ["read_note", "write_note"] },
            orphan: { type: "sse", url: `${up.url}?orphan=1`, headers: { authorization: SECRET }, tools: ["read_note"] },
            // The CLI-side definition names ?via=raw; the worker's published binding names ?via=gate. A request the gate
            // forwards reaches ?via=gate; one sent from a raw copy reaches ?via=raw.
            web: { type: "http", url: `${up.url}?via=raw`, headers: { authorization: SECRET }, tools: ["search", "fetch"] },
        };
        // The worker's published catalog: docs (with a credential target, so each call carries a grant), web and orphan
        // (legacy SSE: the gate cannot front it, so it never dispatches).
        const published = { ...servers, web: { ...servers.web, url: `${up.url}?via=gate` } };
        publishMcpToolPolicy({ catalog: Object.fromEntries(Object.entries(published).map(([id, d]) => [id, mcpTransportBindingOf(d, id === "docs" ? "example-api" : undefined)])) });
        const plans = new Map();
        const provider = await scriptedModel(plans);
        const registry = new ModelProviderRegistry({ providers: [{ id: "scripted", type: "openai", wireApi: "completions", baseUrl: provider.baseUrl,
            apiKey: "local-fixture", models: [{ name: "fixture-model" }] }] });
        const manager = new SessionManager(undefined, null, {
            frameworkBasePrompt: "Native dispatch test.", nativeSubagents: "sync", modelProviders: registry, baseMcpServers: servers,
            agentPromptLookup: { fixture: { kind: "app-agent", prompt: "Use native tasks",
                nativeTaskTools: { "swarm-explore": ["docs/read_note", "web/search", "orphan/read_note"] } } },
        }, join(home, "session-state"));
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        manager.setSessionCatalog({
            getSessionIdentity: async (id) => id === "n-root" ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" } : null,
            getSession: async (id) => id === "n-root" ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running", status: "running", isSystem: false } : null,
        });
        const configs = [];
        const mcpHook = [];
        const create = manager._createCopilotSession.bind(manager);
        manager._createCopilotSession = (client, config) => {
            configs.push(config);
            const hooks = config.hooks;
            return create(client, { ...config, hooks: { ...hooks, onPreMcpToolCall: async (input, invocation) => {
                const record = { server: input.serverName, tool: input.toolName };
                mcpHook.push(record);
                try { return await hooks.onPreMcpToolCall(input, invocation); } catch (error) { record.error = String(error?.message ?? error); throw error; }
            } } });
        };
        cleanup.push(async () => { await manager.shutdown(); });

        const named = (server, method) => ({ tool: (n) => n === `${server}-${method}`, label: `${server}-${method}` });
        const task = (plan) => ({ tool: "task", args: { name: plan, agent_type: "swarm-explore", description: "Search", prompt: `RUN ${plan}`, mode: "sync" } });
        plans.set("parent", [named("docs", "read_note"), named("web", "fetch"), task("child1"), task("child2")]);
        plans.set("child1", [named("web", "search"), named("web", "search"), { tool: "web-fetch" }, { tool: "docs-read_note" }, { tool: "orphan-read_note" }]);
        plans.set("child2", [named("web", "search")]);
        const session = await manager.getOrCreate("n-root", { model: "scripted:fixture-model", workingDirectory: home, boundAgentName: "fixture" }, { turnIndex: 0 });
        expect((await session.runTurn("RUN parent")).type).toBe("completed");
        const talk = conversations(provider.requests);
        // Every check below is reported (soft), so a run lists each that fails.
        const config = configs.at(-1);
        const parentServers = Object.keys(config.mcpServers ?? {});
        const nativeAgents = (config.customAgents ?? []).filter(a => a.name === "swarm-explore");
        expect(nativeAgents.length).toBe(1);
        const nativeServers = nativeAgents[0].mcpServers ?? {};
        const child1 = talk.get("child1");
        const child2 = talk.get("child2");
        expect(child1, "the first native task ran").toBeTruthy();
        expect(child2, "the second native task ran").toBeTruthy();
        const callsNamed = (conv, prefix) => conv.calls.filter(c => c.name.startsWith(prefix));
        const docsHosts = () => manager.mcpStdioHosts().filter(h => h.canonicalId === "docs");

        // (b) The parent's STDIO server works: its call ran in the session's worker-owned host, with a grant and the
        // scrubbed environment.
        expect.soft(parentServers.sort()).toEqual(["docs", "web"]);
        const parentConv = talk.get("parent");
        expect.soft(callsNamed(parentConv, "docs").map(c => c.result), "the parent's docs call ran").toEqual(["NOTE_READ_RESULT"]);
        expect.soft(docsHosts().map(h => [h.sessionId, h.clients]), "one host, one client: the parent's").toEqual([["n-root", 1]]);
        const procs = lines(docsProcs).map(line => line.split(" "));
        expect.soft(procs.map(([pid, ppid, method, grant, canary]) => [Number(pid), Number(ppid), method, grant, canary]),
            "one docs call in all, the parent's, in the session host started by the worker").toEqual([[docsHosts()[0]?.pid, process.pid, "read_note", "grant=1", "canary=0"]]);

        // (a) Native STDIO: absent from the task's configuration and offer; named anyway it never runs.
        expect.soft(Object.keys(nativeServers).sort(), "only the native HTTP server").toEqual(["web"]);
        expect.soft(Object.values(nativeServers).filter(cfg => typeof cfg?.command === "string"), "no native entry is a STDIO launch").toEqual([]);
        for (const conv of [child1, child2]) expect.soft(conv.offered.filter(n => n.startsWith("docs")), "docs is not offered to a native task").toEqual([]);
        const nativeDocs = callsNamed(child1, "docs");
        expect.soft(nativeDocs.length).toBe(1);
        expect.soft(nativeDocs[0]?.result ?? "", "the native docs call is refused").not.toMatch(/NOTE_READ_RESULT/);
        expect.soft(lines(docsCalls), "the docs server ran the parent's call only").toEqual(["read_note"]);
        expect.soft(mcpCallGrantsForTests().filter(g => g.server === "docs").length, "one grant: the parent's call").toBe(1);
        // A direct claim on the live host with the parent's (spent) launch: refused; no host claim, start, grant or send.
        const parentLaunch = config.mcpServers.docs;
        const direct = spawn(parentLaunch.command, parentLaunch.args, { env: { ...process.env, ...parentLaunch.env }, stdio: ["pipe", "pipe", "pipe"] });
        let directErr = "";
        direct.stderr.on("data", (c) => { directErr += c; });
        const directExit = await new Promise((resolve) => direct.once("exit", resolve));
        expect.soft(directExit, "the parent's ticket admits no second connection").not.toBe(0);
        expect.soft(directErr).toMatch(/STDIO_HOST_TICKET_REFUSED/);
        expect.soft(docsHosts().map(h => [h.sessionId, h.clients, h.pid]), "the live host is unchanged").toEqual([["n-root", 1, Number(procs[0]?.[0])]]);
        expect.soft(lines(docsProcs).length, "no other docs call or process").toBe(1);
        expect.soft(mcpCallGrantsForTests().filter(g => g.server === "docs").length, "no new grant").toBe(1);

        // (c) Native HTTP: its own worker-issued gate endpoint, bound to the published binding, for repeated calls in two tasks.
        const nativeWeb = nativeServers.web;
        const described = manager.describeMcpLaunch(nativeWeb);
        expect.soft([described?.canonicalId, described?.url], "a gate endpoint of this worker for the published binding").toEqual(["web", `${up.url}?via=gate`]);
        expect.soft(nativeWeb?.url, "its own endpoint, not the parent's").not.toBe(config.mcpServers.web.url);
        expect.soft(new URL(nativeWeb?.url ?? "http://x/").origin, "the gate's listener").toBe(new URL(config.mcpServers.web.url).origin);
        expect.soft(nativeWeb?.tools, "the task's exact methods").toEqual(["search"]);
        for (const [conv, n] of [[child1, 2], [child2, 1]]) {
            expect.soft(callsNamed(conv, "web-search").map(c => c.result), "native search succeeds").toEqual(Array(n).fill("HTTP_SEARCH_RESULT"));
        }
        const upstreamCalls = up.seen.filter(s => s.method === "tools/call" && !s.url.includes("orphan"));
        expect.soft(upstreamCalls.map(s => [s.url, s.tool, s.authorization]), "every call forwarded by the gate with the configured header").toEqual([
            ["/mcp?via=gate", "fetch", SECRET], ["/mcp?via=gate", "search", SECRET], ["/mcp?via=gate", "search", SECRET], ["/mcp?via=gate", "search", SECRET]]);
        expect.soft(up.seen.filter(s => s.url.includes("via=raw")), "nothing from a raw copy").toEqual([]);

        // (d) The parent-only method: not offered to the native task, refused when named, and refused at its endpoint.
        expect.soft(child1.offered.filter(n => n.startsWith("web")), "the native task is offered search only").toEqual(["web-search"]);
        expect.soft(callsNamed(child1, "web-fetch")[0]?.result ?? "", "the native fetch is refused").not.toMatch(/HTTP_FETCH_RESULT/);
        const sendsBefore = up.seen.length;
        const res = await fetch(nativeWeb.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "fetch", arguments: {} } }) });
        const body = await res.json();
        expect.soft(body.error?.data?.code ?? body, "the native endpoint refuses the parent-only method").toBe("TOOL_CALLER_DENIED");
        expect.soft(up.seen.length - sendsBefore, "0 upstream sends for it").toBe(0);

        // (e) No upstream settings in any native entry; the undispatched server is absent; a subset of the parent's; hooks ran.
        const agentsJson = JSON.stringify(config.customAgents ?? []);
        expect.soft(agentsJson, "no deployment secret in any native agent").not.toContain("DEPLOYMENT-SECRET");
        expect.soft(agentsJson, "no upstream URL in any native agent").not.toContain(up.url);
        expect.soft(nativeWeb?.headers ?? {}, "no configured header").toEqual({});
        expect.soft(child1.offered.filter(n => n.startsWith("orphan")), "orphan is not offered").toEqual([]);
        expect.soft(up.seen.filter(s => s.url.includes("orphan")), "the orphan server was never contacted").toEqual([]);
        for (const name of Object.keys(nativeServers)) expect.soft(parentServers, `${name}: dispatched for the parent`).toContain(name);
        expect.soft(mcpHook.filter(m => m.server === "web" && m.tool === "search" && !m.error).length, "the hooks ran for each native search").toBe(3);
    });
});
