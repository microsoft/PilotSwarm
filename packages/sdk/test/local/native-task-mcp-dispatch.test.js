// Product finding P1 (IDENT-MANIFEST S4): a native task's MCP calls must cross the worker's dispatch like the parent's.
// The real SessionManager opens a real CLI session whose model is a local scripted endpoint; the parent starts native
// tasks (swarm-explore) whose MCP tools come from the agent's nativeTaskTools. Checked, through the real runtime:
// (a) a native task's STDIO call runs in the session's worker-owned host (the host registry's one host, its PID, the
//     worker as its parent process), with the scrubbed environment and a worker grant per call; two native tasks and a
//     repeated call inside one task all succeed through that host;
// (b) an HTTP server reaches a native task only as the worker's gate endpoint: no configured header, deployment secret
//     or upstream URL in its entry; its call crosses the gate (the configured header is added there) once;
// (c) a server that does not dispatch (a legacy SSE server, which the gate cannot front) is absent from the native task's offer, and a call that
//     names it anyway is refused and never runs;
// (d) the native task's servers are a subset of the parent's dispatched servers, and the identity hooks run for its calls.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
        web: { tools: { search: { runAs: "default" } } },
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
                : message.method === "tools/list" ? { tools: [{ name: "search", description: "search", inputSchema: { type: "object", properties: {} } }] }
                : message.method === "tools/call" ? { content: [{ type: "text", text: "HTTP_SEARCH_RESULT" }] } : {};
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

describe("a native task's MCP calls cross the worker's dispatch (P1)", () => {
    it("STDIO in the session's host with a grant and a scrubbed env, HTTP through the gate, undispatched servers absent; two tasks and a repeated call succeed", { timeout: 240_000 }, async () => {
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
            // forwards reaches ?via=gate; one the CLI sends from a raw copy reaches ?via=raw.
            web: { type: "http", url: `${up.url}?via=raw`, headers: { authorization: SECRET }, tools: ["search"] },
        };
        // The worker's published catalog: docs (with a credential target, so each call carries a grant), web and orphan. orphan
        // is a legacy SSE server: the gate cannot front it, so it never dispatches.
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
            getSessionIdentity: async (id) => id === "n-root" ? { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default" } : null,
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

        const docsRead = { tool: (n) => n.startsWith("docs") && n.endsWith("read_note"), label: "docs-read_note" };
        const webSearch = { tool: (n) => n.startsWith("web") && n.endsWith("search"), label: "web-search" };
        const task = (plan) => ({ tool: "task", args: { name: plan, agent_type: "swarm-explore", description: "Read the notes", prompt: `RUN ${plan}`, mode: "sync" } });
        plans.set("parent", [docsRead, task("child1"), task("child2")]);
        plans.set("child1", [docsRead, docsRead, webSearch, { tool: "orphan-read_note" }]);
        plans.set("child2", [docsRead]);
        const session = await manager.getOrCreate("n-root", { model: "scripted:fixture-model", workingDirectory: home, boundAgentName: "fixture" }, { turnIndex: 0 });
        expect((await session.runTurn("RUN parent")).type).toBe("completed");
        const talk = conversations(provider.requests);
        // Every check below is reported (soft), so a run lists each of (a) to (d) that fails.
        const config = configs.at(-1);

        // (d) The native task's servers are a subset of the parent's dispatched servers.
        const parentServers = Object.keys(config.mcpServers ?? {});
        expect.soft(parentServers.sort()).toEqual(["docs", "web"]);
        const nativeAgents = (config.customAgents ?? []).filter(a => a.name === "swarm-explore");
        expect(nativeAgents.length).toBe(1);
        const nativeServers = nativeAgents[0].mcpServers ?? {};
        for (const name of Object.keys(nativeServers)) expect.soft(parentServers, `${name}: dispatched for the parent`).toContain(name);

        // (b) An HTTP server reaches the native task only as a gate endpoint of this worker.
        const agentsJson = JSON.stringify(config.customAgents ?? []);
        expect.soft(agentsJson, "no deployment secret in any native agent").not.toContain("DEPLOYMENT-SECRET");
        expect.soft(agentsJson, "no upstream URL in any native agent").not.toContain(up.url);
        expect.soft(nativeServers.web?.headers ?? {}, "no configured header").toEqual({});
        expect.soft(manager.describeMcpLaunch(nativeServers.web)?.canonicalId, "the native web entry is a gate endpoint").toBe("web");

        // (c) The undispatched server is not offered to the native task; named anyway it is refused and never runs.
        const child1 = talk.get("child1");
        expect(child1, "the first native task ran").toBeTruthy();
        expect.soft(child1.offered.filter(n => n.startsWith("orphan")), "orphan is not offered").toEqual([]);
        const orphan = child1.calls.find(c => c.name === "orphan-read_note");
        expect.soft(orphan?.result ?? "", "the orphan call is refused").not.toMatch(/NOTE_READ_RESULT/);
        expect.soft(up.seen.filter(s => s.url.includes("orphan")), "the orphan server was never contacted").toEqual([]);

        // (a) Every docs call, the parent's, two native tasks' and a repeated one, ran in the session's one worker host.
        expect.soft(lines(docsCalls)).toEqual(["read_note", "read_note", "read_note", "read_note"]);
        const hosts = manager.mcpStdioHosts().filter(h => h.canonicalId === "docs");
        expect.soft(hosts.map(h => h.sessionId), "one worker-owned host, the session's").toEqual(["n-root"]);
        const procs = lines(docsProcs).map(line => line.split(" "));
        expect.soft(procs.length).toBe(4);
        for (const [pid, ppid, method, grant, canary] of procs) {
            expect.soft([Number(pid), Number(ppid), method], "the session host's process, started by the worker").toEqual([hosts[0].pid, process.pid, "read_note"]);
            expect.soft(grant, "a worker grant for the call").toBe("grant=1");
            expect.soft(canary, "the scrubbed environment").toBe("canary=0");
        }
        for (const plan of ["child1", "child2"]) {
            for (const call of talk.get(plan).calls.filter(c => c.name.startsWith("docs"))) expect.soft(call.result, `${plan}: succeeded`).toBe("NOTE_READ_RESULT");
        }
        expect.soft(mcpCallGrantsForTests().filter(g => g.server === "docs").length, "one grant per docs call").toBe(4);

        // (b) The native web call crossed the gate once: the gate added the configured header.
        const webCalls = up.seen.filter(s => s.method === "tools/call" && !s.url.includes("orphan"));
        expect.soft(webCalls.map(s => [s.url, s.tool, s.authorization]), "one call, forwarded by the gate with the configured header").toEqual([["/mcp?via=gate", "search", SECRET]]);
        expect.soft(up.seen.filter(s => s.url.includes("via=raw")), "nothing reached the server from a raw copy").toEqual([]);
        expect.soft(child1.calls.find(c => c.name.startsWith("web"))?.result).toBe("HTTP_SEARCH_RESULT");

        // (d) The identity hooks ran for the native calls.
        expect.soft(mcpHook.filter(m => m.server === "docs" && !m.error).length).toBe(4);
        expect.soft(mcpHook.filter(m => m.server === "web" && !m.error).length).toBe(1);
    });
});
