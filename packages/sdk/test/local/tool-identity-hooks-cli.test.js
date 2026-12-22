// WO-TOOL-DECL gaps 4 and 5 through the real Copilot CLI: the tool-identity hooks (withToolIdentityDeny) are called by
// the runtime PilotSwarm ships, on every built-in call and every MCP call, and a refused call never runs.
// tool-identity-hooks.test.mjs calls the composed hooks itself; here the real SessionManager opens a real CLI session
// whose model is a local scripted endpoint (the only fake, with the session catalog), and a spy that wraps the composed
// hooks counts what the runtime actually invokes.
// - A reader session whose rows hide every CLI built-in (two model catalogs) is offered none of them; it names them
//   anyway (one of them twice), an MCP tool whose row admits it and one whose row does not: every built-in call is
//   refused (by the hook with TOOL_CALLER_DENIED, or by the runtime for a tool it did not offer) and leaves no trace;
//   the admitted MCP tool runs.
// - A default session (control) runs the same kinds of calls, and they take effect.
// - A cached approve-for-session does not skip the hook: after the CLI approved bash for the session, the session's
//   caller changes and the next bash and MCP calls are refused by the hook.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";

const NOTES_MCP = fileURLToPath(new URL("../helpers/native-task-mcp.mjs", import.meta.url));
// The two tool catalogs of runtime 1.0.112 (bash/view/create/edit/grep/glob, and bash/view/apply_patch/rg/glob).
const MODELS = ["fixture-model", "gpt-5.6-terra"];

const cleanup = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

/**
 * { default, reader }; each method of docs (read_note, write_note) visible to both, each of notes visible to default only
 * (one row per method, one runAs per STDIO server); every CLI built-in overridden to [default].
 */
function registerIdentities() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    declareNoInteractionPolicy();
    const rows = (visibleTo) => ({ tools: { read_note: { visibleTo, runAs: "inherit" }, write_note: { visibleTo, runAs: "inherit" } } });
    declareMcpToolIdentities({ docs: rows(["default", "reader"]), notes: rows(["default"]) });
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])],
        tools: [],
        toolScopeOverrides: Object.fromEntries(COPILOT_CLI_BUILTIN_TOOL_NAMES.map(name => [name, ["default"]])),
    });
    validateMcpToolIdentities({ docs: { transport: "stdio" }, notes: { transport: "stdio" } });
    cleanup.push(async () => resetIdentityRegistryForTests());
}

/**
 * The scripted model. A turn's prompt is "RUN <plan>"; the model makes the plan's calls one per step, then answers DONE.
 * A plan entry is { tool, args } with `tool` either a name or a predicate over the offered names; `before` runs first.
 * Every request is kept, so the offered tools and each call's result are read from what the CLI sent.
 */
async function scriptedModel(plans) {
    const provider = await createNativeCopilotProvider(async (body) => {
        const messages = body.messages ?? [];
        const text = (m) => typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
        const lastUser = messages.map(m => m.role).lastIndexOf("user");
        const prompt = lastUser >= 0 ? text(messages[lastUser]) : "";
        const planId = /RUN (\S+)/.exec(prompt)?.[1];
        const plan = planId ? plans.get(planId) : undefined;
        if (!plan || !Array.isArray(body.tools)) return { content: "DONE" };
        const step = messages.slice(lastUser + 1).filter(m => m.role === "assistant").length;
        const entry = plan[step];
        if (!entry) return { content: "DONE" };
        await entry.before?.();
        const offered = body.tools.map(t => t.function?.name ?? t.name ?? t.custom?.name);
        const name = typeof entry.tool === "function" ? offered.find(entry.tool) ?? `missing:${entry.label}` : entry.tool;
        return { tools: [{ name, args: entry.args }] };
    });
    cleanup.push(() => provider.close());
    return provider;
}

/** Tool calls and their results as the CLI reported them back to the model, in order. */
function toolCallsAndResults(requests) {
    const last = requests.findLast(r => Array.isArray(r.messages)) ?? { messages: [] };
    const results = new Map();
    for (const m of last.messages) if (m.role === "tool") results.set(m.tool_call_id, typeof m.content === "string" ? m.content : JSON.stringify(m.content));
    return last.messages.filter(m => m.role === "assistant").flatMap(m => m.tool_calls ?? [])
        .map(call => ({ id: call.id, name: call.function?.name ?? call.custom?.name ?? call.name, result: results.get(call.id) }));
}

/** The real SessionManager with the scripted provider; the catalog reports each root session's stored identity. */
function managerFixture(home, baseUrl, rows, nativeSubagents = "sync", { workerDefaults = {}, parents = {} } = {}) {
    const registry = new ModelProviderRegistry({ providers: [{
        id: "scripted", type: "openai", wireApi: "completions", baseUrl, apiKey: "local-fixture",
        models: MODELS.map(name => ({ name })),
    }] });
    const notesCalls = join(home, "notes-calls.log");
    const docsCalls = join(home, "docs-calls.log");
    const docsPids = join(home, "docs-pids.log");
    const servers = {
        docs: { type: "stdio", command: process.execPath, args: [NOTES_MCP, docsCalls, docsPids], tools: ["read_note", "write_note"] },
        notes: { type: "stdio", command: process.execPath, args: [NOTES_MCP, notesCalls], tools: ["read_note", "write_note"] },
    };
    // The worker's published catalog: the worker-owned STDIO hosts run these definitions.
    publishMcpToolPolicy({ catalog: Object.fromEntries(Object.entries(servers).map(([id, definition]) => [id, mcpTransportBindingOf(definition)])) });
    const manager = new SessionManager(undefined, null, {
        frameworkBasePrompt: "Tool identity hook test.",
        nativeSubagents,
        modelProviders: registry,
        baseMcpServers: servers,
        // Both servers list both registered identities (exact ids); the per-method rows decide each call.
        mcpIdentityContexts: new Map(Object.keys(servers).map((name) => [name, new Set(["default", "reader"])])),
        ...workerDefaults,
    }, join(home, "session-state"));
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }) });
    manager.setSessionCatalog({
        getSessionIdentity: async (id) => rows[id] ? { mode: "default", provider: null, subject: null, rootSessionId: parents[id] ?? id, identity: rows[id],
            // default and reader are both ambient: each row carries its name and that built-in pin.
            binding: "ambient" } : null,
        getSession: async (id) => rows[id] ? { sessionId: id, owner: { provider: "test", subject: "alice" }, state: "running",
            status: "running", isSystem: false, ...(parents[id] ? { parentSessionId: parents[id] } : {}) } : null,
    });
    // The spy wraps the hooks and permission handler the manager composed (withToolIdentityDeny outermost) and passes
    // every call through to them unchanged.
    const spy = { pre: [], mcp: [], permission: [] };
    const wrap = (config) => {
        const hooks = config.hooks;
        const permission = config.onPermissionRequest;
        return { ...config,
            hooks: { ...hooks,
                onPreToolUse: async (input, invocation) => {
                    const output = await hooks.onPreToolUse(input, invocation);
                    spy.pre.push({ toolName: input.toolName, toolCallId: input.toolCallId, sessionId: input.sessionId,
                        root: invocation?.sessionId, output });
                    return output;
                },
                onPreMcpToolCall: async (input, invocation) => {
                    const record = { serverName: input.serverName, toolName: input.toolName, toolCallId: input.toolCallId };
                    spy.mcp.push(record);
                    try { return await hooks.onPreMcpToolCall(input, invocation); }
                    catch (error) { record.error = String(error?.message ?? error); throw error; }
                },
            },
            onPermissionRequest: async (request, invocation) => {
                const decision = await permission(request, invocation);
                spy.permission.push({ kind: request?.kind, decision: decision?.kind });
                return decision;
            },
        };
    };
    const create = manager._createCopilotSession.bind(manager);
    const resume = manager._resumeCopilotSession.bind(manager);
    manager._createCopilotSession = (client, config) => create(client, wrap(config));
    manager._resumeCopilotSession = (client, id, config, ...rest) => resume(client, id, wrap(config), ...rest);
    cleanup.push(async () => { await manager.shutdown(); });
    return { manager, spy, notesCalls, docsCalls, docsPids };
}

const lines = (path) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
const isMcp = (server, method) => (name) => typeof name === "string" && name.startsWith(`${server}`) && name.endsWith(method);

/** Arguments a CLI built-in accepts, each naming something whose effect the test can see. */
function builtinArgs(name, work) {
    const file = join(work, "target.txt");
    switch (name) {
        case "bash": return { command: `echo BASH_RAN >> ${join(work, "bash.log")}`, description: "marker" };
        case "read_bash": case "stop_bash": return { shellId: "missing-shell", delay: 1 };
        case "write_bash": return { shellId: "missing-shell", input: "x", delay: 1 };
        case "list_bash": return {};
        case "view": return { path: file };
        case "create": return { path: join(work, "created.txt"), file_text: "CREATED\n" };
        case "edit": return { path: file, old_str: "ORIGINAL", new_str: "EDITED" };
        case "grep": case "rg": return { pattern: "ORIGINAL", path: work };
        case "glob": return { pattern: "*.txt", path: work };
        case "apply_patch": return { input: `*** Begin Patch\n*** Add File: ${join(work, "patched.txt")}\n+PATCHED\n*** End Patch\n` };
        // The runtime refuses a loopback fetch itself, so an admitted fetch shows as its "url" permission request.
        case "web_fetch": return { url: "http://127.0.0.1:9/f3-marker" };
        case "task": return { agent_type: "swarm-explore", name: "probe", description: "probe", prompt: "CHILD_PROBE", mode: "sync" };
        case "sql": return { query: "CREATE TABLE f3_probe (id TEXT)", description: "probe" };
        case "skill": return { skill: "f3-probe" };
        case "read_agent": return { agent_id: "f3-probe" };
        case "write_agent": return { agent_id: "f3-probe", message: "probe" };
        default: return {};
    }
}

function workdir(home) {
    const work = join(home, "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "target.txt"), "ORIGINAL\n");
    return work;
}

const denied = (record) => record?.output?.permissionDecision === "deny";
// A typed refusal: the hook's code, or the runtime's own refusal of a tool it did not offer.
const REFUSED = /TOOL_CALLER_DENIED|\b(?:tool|function)\b[^\n]*\b(?:not (?:found|available|offered|exist)|unknown|does not exist)\b/i;
// What a call that ran would return or leave: file contents and names, the shell marker, created or patched text.
const RAN = /ORIGINAL|EDITED|CREATED|PATCHED|BASH_RAN|target\.txt|f3_probe|CHILD_PROBE|NOTE_READ_RESULT/;

describe("the real Copilot CLI calls the tool-identity hooks (WO-TOOL-DECL gaps 4 and 5)", () => {
    // Native tasks on (the default) and off: the runtime offers a different set of its own tools in each.
    const READER_CASES = [["fixture-model", "sync"], ["gpt-5.6-terra", "sync"], ["fixture-model", "off"]];
    it.each(READER_CASES)("a reader is offered no CLI built-in its rows hide; each call named anyway is refused and never runs; a declared MCP tool runs (%s, native tasks %s)", { timeout: 180_000 }, async (model, native) => {
        registerIdentities();
        const home = mkdtempSync(join(tmpdir(), "ps-f3-reader-"));
        cleanup.push(async () => rmSync(home, { recursive: true, force: true }));
        const work = workdir(home);
        const plans = new Map([["offered", []]]);
        const provider = await scriptedModel(plans);
        const { manager, spy, notesCalls, docsCalls } = managerFixture(home, provider.baseUrl, { "r-root": "reader" }, native);

        const session = await manager.getOrCreate("r-root", { model: `scripted:${model}`, workingDirectory: work }, { turnIndex: 0 });
        expect((await session.runTurn("RUN offered")).type).toBe("completed");
        const offered = provider.requests.find(r => Array.isArray(r.tools)).tools.map(t => t.function?.name ?? t.name ?? t.custom?.name);
        // Every tool the runtime offers that is neither PilotSwarm's (guarded at its handler) nor an MCP server's.
        const pilotswarm = new Set(PILOTSWARM_BUILTIN_TOOL_NAMES);
        const mcpTool = (name) => name.startsWith("docs-") || name.startsWith("notes-");
        const cliBuiltins = offered.filter(name => !pilotswarm.has(name) && !mcpTool(name));
        console.log(`[f3] ${model}/${native} CLI tools offered to the reader: ${cliBuiltins.join(", ")}; MCP: ${offered.filter(mcpTool).join(", ")}`);
        expect(offered.some(n => n.startsWith("notes-")), "a server none of whose methods admits the reader is not offered").toBe(false);
        const cli = new Set(COPILOT_CLI_BUILTIN_TOOL_NAMES);
        expect(cliBuiltins.filter(name => cli.has(name)), "no CLI built-in hidden from the reader is offered").toEqual([]);

        // The registered hidden set: every CLI built-in (each overridden to [default]), the three agent tools included.
        const named = [...COPILOT_CLI_BUILTIN_TOOL_NAMES];
        const plan = [
            ...named.map(name => ({ tool: name, args: builtinArgs(name, work) })),
            { tool: "view", args: builtinArgs("view", work) },
            { tool: isMcp("docs", "read_note"), label: "docs read_note", args: {} },
            // Named anyway: the server was not offered to this session.
            { tool: "notes-read_note", args: {} },
        ];
        plans.set("calls", plan);
        const before = provider.requests.length;
        expect((await session.runTurn("RUN calls")).type).toBe("completed");
        const turn = provider.requests.slice(before);
        const calls = toolCallsAndResults(turn);
        expect(calls.map(c => c.name)).toEqual([...named, "view", "docs-read_note", "notes-read_note"]);

        // Every built-in call, the repeated view included, is refused: when the runtime passes it to the hook (at most
        // once), the hook refuses it with its code; otherwise the runtime refuses a tool it did not offer.
        for (const call of calls.filter(c => c.name !== "docs-read_note")) {
            const hooked = spy.pre.filter(p => p.toolCallId === call.id);
            expect(hooked.length, `${call.name}: the hook ran at most once`).toBeLessThanOrEqual(1);
            if (hooked.length === 1) {
                expect(denied(hooked[0]), `${call.name}: the hook refused`).toBe(true);
                expect(hooked[0].output.permissionDecisionReason, call.name).toMatch(/^TOOL_CALLER_DENIED: /);
                expect(call.result, `${call.name}: the model is told why`).toMatch(/TOOL_CALLER_DENIED/);
            } else {
                expect(call.result ?? "", `${call.name}: the runtime refused a tool it did not offer`).not.toBe("");
            }
            // Either way the model gets an explicit refusal, never the tool's own output (runtime 1.0.112 passes every
            // named call, offered or not, to the hook, which refuses it with TOOL_CALLER_DENIED).
            expect(call.result ?? "", `${call.name}: an explicit refusal`).toMatch(REFUSED);
            expect(call.result ?? "", `${call.name}: no content of a call that ran`).not.toMatch(RAN);
        }
        expect(calls.filter(c => c.name !== "docs-read_note").map(c => spy.pre.filter(p => p.toolCallId === c.id).length),
            "every named built-in call reached the hook once (runtime 1.0.112)").toEqual(calls.filter(c => c.name !== "docs-read_note").map(() => 1));
        // The three CLI agent tools: hidden on offers (above) and each refused when named.
        for (const name of ["read_agent", "list_agents", "write_agent"]) {
            const call = calls.find(c => c.name === name);
            expect(call?.result, `${name}: refused when named`).toMatch(/TOOL_CALLER_DENIED/);
        }
        // Nothing a refused call names happened: no file change, no shell, no permission request, no native task.
        expect(readFileSync(join(work, "target.txt"), "utf8")).toBe("ORIGINAL\n");
        for (const file of ["bash.log", "created.txt", "patched.txt"]) expect(existsSync(join(work, file)), file).toBe(false);
        expect(spy.permission.filter(p => p.kind !== "mcp"), "no refused call reached the permission handler").toEqual([]);
        const lastUser = (r) => JSON.stringify((r.messages ?? []).findLast(m => m.role === "user") ?? "");
        expect(turn.some(r => lastUser(r).includes("CHILD_PROBE")), "no native task started").toBe(false);

        // The declared server's tool: admitted by both hooks once, and the server ran it once.
        const docs = calls.find(c => c.name === "docs-read_note");
        expect(spy.pre.filter(p => p.toolCallId === docs.id).map(denied)).toEqual([false]);
        expect(spy.mcp.map(m => [m.serverName, m.toolCallId, m.error])).toEqual([["docs", docs.id, undefined]]);
        expect(docs.result).toBe("NOTE_READ_RESULT");
        expect(lines(docsCalls)).toEqual(["read_note"]);
        // The server whose rows refuse the reader: never started, never called.
        expect(lines(notesCalls)).toEqual([]);
    });

    it("control: a default session's same calls pass the hook once each and take effect", { timeout: 180_000 }, async () => {
        registerIdentities();
        const home = mkdtempSync(join(tmpdir(), "ps-f3-default-"));
        cleanup.push(async () => rmSync(home, { recursive: true, force: true }));
        const work = workdir(home);
        const plans = new Map();
        const provider = await scriptedModel(plans);
        const { manager, spy, notesCalls, docsCalls } = managerFixture(home, provider.baseUrl, { "d-root": "default" });
        const args = (name) => builtinArgs(name, work);
        const plan = [
            { tool: "view", args: args("view") }, { tool: "glob", args: args("glob") }, { tool: "grep", args: args("grep") },
            { tool: "create", args: args("create") }, { tool: "edit", args: args("edit") },
            { tool: "bash", args: args("bash") }, { tool: "bash", args: args("bash") },
            { tool: "list_agents", args: {} }, { tool: "web_fetch", args: args("web_fetch") },
            { tool: isMcp("docs", "read_note"), label: "docs read_note", args: {} },
            { tool: isMcp("notes", "read_note"), label: "notes read_note", args: {} },
        ];
        plans.set("calls", plan);
        const session = await manager.getOrCreate("d-root", { model: "scripted:fixture-model", workingDirectory: work }, { turnIndex: 0 });
        expect((await session.runTurn("RUN calls")).type).toBe("completed");
        const calls = toolCallsAndResults(provider.requests);
        expect(calls.map(c => c.name)).toEqual(["view", "glob", "grep", "create", "edit", "bash", "bash", "list_agents", "web_fetch",
            "docs-read_note", "notes-read_note"]);
        for (const call of calls) {
            const hooked = spy.pre.filter(p => p.toolCallId === call.id);
            expect(hooked.length, `${call.name}: the hook ran once`).toBe(1);
            expect(denied(hooked[0]), call.name).toBe(false);
            expect(call.result ?? "", call.name).not.toMatch(/TOOL_CALLER_DENIED/);
        }
        expect(readFileSync(join(work, "target.txt"), "utf8")).toBe("EDITED\n");
        expect(readFileSync(join(work, "created.txt"), "utf8")).toBe("CREATED\n");
        expect(lines(join(work, "bash.log"))).toEqual(["BASH_RAN", "BASH_RAN"]);
        expect(spy.permission.some(p => p.kind === "url"), "web_fetch passed the hook and asked for its URL").toBe(true);
        expect(spy.mcp.map(m => [m.serverName, m.error])).toEqual([["docs", undefined], ["notes", undefined]]);
        expect(lines(docsCalls)).toEqual(["read_note"]);
        expect(lines(notesCalls)).toEqual(["read_note"]);
    });

    it("a cached approve-for-session does not skip the hook: after the caller changes, edit, view and an MCP tool are refused", { timeout: 180_000 }, async () => {
        registerIdentities();
        const home = mkdtempSync(join(tmpdir(), "ps-f3-cached-"));
        cleanup.push(async () => rmSync(home, { recursive: true, force: true }));
        const work = workdir(home);
        const rows = { "c-root": "default" };
        const plans = new Map();
        const provider = await scriptedModel(plans);
        const { manager, spy, notesCalls } = managerFixture(home, provider.baseUrl, rows);
        const notes = { tool: isMcp("notes", "read_note"), label: "notes read_note", args: {} };
        // The session's stored identity changes after the approved calls; its cached caller is dropped, so the next
        // call reads it again (as a lost identity row is read in tool-identity-hooks.test.mjs).
        const becomeReader = () => { rows["c-root"] = "reader"; manager.toolCallerIdentities.delete("c-root"); };
        plans.set("calls", [
            { tool: "create", args: builtinArgs("create", work) },
            { tool: "edit", args: builtinArgs("edit", work) },
            notes, notes,
            { tool: "edit", args: { path: join(work, "target.txt"), old_str: "EDITED", new_str: "AGAIN" }, before: becomeReader },
            { tool: "view", args: builtinArgs("view", work) },
            notes,
        ]);
        const session = await manager.getOrCreate("c-root", { model: "scripted:fixture-model", workingDirectory: work }, { turnIndex: 0 });
        expect((await session.runTurn("RUN calls")).type).toBe("completed");
        const calls = toolCallsAndResults(provider.requests);
        expect(calls.map(c => c.name)).toEqual(["create", "edit", "notes-read_note", "notes-read_note", "edit", "view", "notes-read_note"]);
        for (const call of calls) expect(spy.pre.filter(p => p.toolCallId === call.id).length, `${call.name}: the hook ran once`).toBe(1);
        expect(calls.map(call => denied(spy.pre.find(p => p.toolCallId === call.id)))).toEqual([false, false, false, false, true, true, true]);
        for (const call of calls.slice(4)) {
            expect(spy.pre.find(p => p.toolCallId === call.id).output.permissionDecisionReason).toMatch(/^TOOL_CALLER_DENIED: /);
            expect(call.result).toMatch(/TOOL_CALLER_DENIED/);
        }
        // The runtime asked for write permission once: create's approve-for-session covered the first edit, so the
        // second edit had a cached approval, and the hook still ran first and refused it.
        expect(spy.permission.filter(p => p.kind === "write")).toEqual([{ kind: "write", decision: "approve-for-session" }]);
        expect(readFileSync(join(work, "target.txt"), "utf8")).toBe("EDITED\n");
        expect(lines(notesCalls)).toEqual(["read_note", "read_note"]);
        expect(spy.mcp.map(m => m.serverName)).toEqual(["notes", "notes"]);
    });
});
