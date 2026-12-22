// Run-as-me sessions attach deployment MCP servers that serve the "me" context through use_package, and nothing else
// (WO-M4-ATTACH). Before this, use_package was a stamp tool in a Run-as-me session and an identity session bound no
// capability selection, so a "me" server that is not a default (DeepWiki, IcM) could never reach the session.
//
// A selection in a Run-as-me session may name only MCP servers of a static (deployment) source whose
// identityContexts include "me"; never a package tool, never a cluster-only server, never a published package's server.
// Managed sessions are unchanged.
//
// ASME-ATTACH: a tool (deployment or package) is decided by the one manifest rule for the session's caller. Discovery
// (search_capabilities, list_session_capabilities) never returns a tool hidden from the caller; use_package of a tool the
// caller cannot see or cannot run is refused TOOL_CALLER_DENIED (nothing attached, revision unchanged), in the parent and
// in an inherited Run-as-me child; a visible tool that runs as the caller attaches as in any session.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { capabilityRef } from "../../src/capability-catalog.ts";
import {
    identityRouteRefusal, identityToolRoute, registerDelegatedTool, toolCredentialClass,
} from "../../src/identity-tool-policy.ts";
import { guardIdentitySessionToolHandlers } from "../../src/identity-sessions.ts";
import {
    declaredToolIdentities, declaredToolIdentityBindings, declareMcpToolIdentities, declareToolIdentity, identityRegistry,
    markPackageTool, mcpTransportBindingOf, publishMcpToolPolicy, resetIdentityRegistryForTests, validateToolIdentityDeclarations,
} from "../../src/identity-registry.ts";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../src/builtin-tool-names.ts";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";
import { cliMcpView } from "../helpers/mcp-launch.mjs";

const owner = { provider: "test", subject: "alice", email: null, displayName: null };
// The deployment registers user (Run-as-me). This suite runs the SDK from src, so it sets src's registry (the shared
// helper in ../helpers/identity-registry.mjs drives dist's): { default, user } when on, { default } otherwise.
function useRunAsMeRegistry(on = true) { resetIdentityRegistryForTests(); if (on) registerRunAsMeIdentities(); }
// src's copy of declareRunAsMeToolAccess({ mcpServers }) in ../helpers/identity-registry.mjs: mcpServers is
// { <server>: [<method>, ...] }, one row per method, callable from default and user and run as the caller; the tool rows
// are validated as the worker validates at startup. A method without a row is offered to nobody, so a session is
// offered only the methods declared here (and by declareDefaultOnlyMcp).
function declareRunAsMeMcpAccess(mcpServers) {
    if (!identityRegistry().get("user")) throw new Error("declareRunAsMeMcpAccess needs the { default, user } registry");
    if (Array.isArray(mcpServers)) throw new Error("declareRunAsMeMcpAccess: mcpServers is { <server>: [<method>, ...] } (one row per method)");
    declareMcpToolIdentities(Object.fromEntries(Object.entries(mcpServers).map(([server, methods]) => [server, {
        tools: Object.fromEntries(methods.map(method => [method, { visibleTo: ["default", "user"], runAs: "inherit" }])),
    }])));
    // The inventory a worker would register: every declared tool row's name (bound or not yet), and the built-ins.
    const known = [...new Set([...declaredToolIdentities().keys(), ...declaredToolIdentityBindings()])];
    const named = origin => known.filter(key => key.startsWith(`${origin}:`)).map(key => key.slice(origin.length + 1));
    const builtins = [...new Set([...named("builtin"), ...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
    const packageTools = {};
    for (const entry of named("package")) {
        const [pkg, name] = entry.split("/");
        (packageTools[pkg] ??= []).push(name);
    }
    validateToolIdentityDeclarations({
        builtins, tools: named("tool"), packageTools,
        toolScopeOverrides: Object.fromEntries(builtins.map(name => [name, ["default", "user"]])),
    });
}
// The servers that, before per-method rows, were undeclared and so admitted the default identity only: the same, as rows.
function declareDefaultOnlyMcp(servers) {
    declareMcpToolIdentities(Object.fromEntries(Object.entries(servers).map(([server, methods]) => [server, {
        tools: Object.fromEntries(methods.map(method => [method, { visibleTo: ["default"], runAs: "inherit" }])),
    }])));
}
const cleanup = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

// ASME-ATTACH tools. infra_lookup is default-only (a deployment's infrastructure reader); me_lookup is visible to Run-as-me and
// runs with the user's delegated credential (a delegated reader). The package's two tools are the same pair as package rows.
registerDelegatedTool("me_lookup");
registerDelegatedTool("pkg_me");
const INFRA_SECRET_TEXT = "Reads the stamp infrastructure configuration";
function deploymentSource() {
    const stampTool = { name: "deploy_lookup", description: "Reads with the stamp credential", parameters: { type: "object" },
        handler: vi.fn(async () => "stamp-result") };
    const infraTool = { name: "infra_lookup", description: INFRA_SECRET_TEXT, parameters: { type: "object" },
        handler: vi.fn(async () => "infra-result") };
    const meTool = { name: "me_lookup", description: "Reads as the signed-in user", parameters: { type: "object" },
        handler: vi.fn(async () => "me-result") };
    return { id: "static:deploy", name: "deploy", source: "static", revision: "r1", scope: "shared", owner: null,
        artifacts: [
            { kind: "tool", name: stampTool.name, description: stampTool.description },
            { kind: "tool", name: infraTool.name, description: infraTool.description },
            { kind: "tool", name: meTool.name, description: meTool.description },
            { kind: "agent", name: "lookup-agent", description: "an agent that uses the lookup tools", tools: ["infra_lookup", "me_lookup"] },
            { kind: "mcp", name: "public_me", description: "public, served to both contexts" },
            { kind: "mcp", name: "user_me", description: "acts as the signed-in user" },
            { kind: "mcp", name: "cluster_only", description: "uses the stamp credential" },
        ],
        tools: new Map([[stampTool.name, stampTool], [infraTool.name, infraTool], [meTool.name, meTool]]),
        mcpServers: {
            public_me: { type: "http", url: "https://public.example.test/mcp", tools: ["*"] },
            user_me: { type: "http", url: "https://user.example.test/mcp", tools: ["*"] },
            cluster_only: { type: "http", url: "https://cluster.example.test/mcp", tools: ["*"] },
        } };
}

/**
 * Two deployment sources that export the same server name (ATTACH-01): one declares it for Run-as-me, the other is a
 * cluster-only definition with its own URL. The worker keeps one identityContexts entry per name, so approving the name
 * could hand the cluster-only definition to a Run-as-me session.
 */
function twinSources() {
    const twin = (id, url) => ({ id, name: id, source: "static", revision: `${id}-r1`, scope: "shared", owner: null,
        artifacts: [{ kind: "mcp", name: "twin", description: "same name, different definition" }], tools: new Map(),
        mcpServers: { twin: { type: "http", url, tools: ["*"] } } });
    return [twin("static:cluster-twin", "https://cluster-twin.example.test/mcp"), twin("static:me-twin", "https://me-twin.example.test/mcp")];
}

function publishedSource() {
    const hidden = markPackageTool({ name: "pkg_hidden", description: "package tool for the cluster only", parameters: { type: "object" },
        handler: vi.fn(async () => "pkg-hidden") }, "pkg-1");
    const me = markPackageTool({ name: "pkg_me", description: "package tool as the user", parameters: { type: "object" },
        handler: vi.fn(async () => "pkg-me") }, "pkg-1");
    return { id: "pkg-1", name: "kit", source: "published", revision: "sha-1", scope: "user", owner, packageId: "pkg-1",
        artifacts: [{ kind: "mcp", name: "pkg_mcp", description: "package server" },
            { kind: "tool", name: hidden.name, description: hidden.description }, { kind: "tool", name: me.name, description: me.description }],
        tools: new Map([[hidden.name, hidden], [me.name, me]]),
        mcpServers: { pkg_mcp: { type: "http", url: "https://pkg.example.test/mcp", tools: ["*"] } } };
}

async function fixture(mode, seed = { revision: 0, selections: [] }, extraSources = []) {
    useRunAsMeRegistry();
    // The deployment's stamp tool has a row (visible to both, runs as default); the Run-as-me service-credential refusal,
    // not the row, keeps it from the user session.
    declareToolIdentity("tool:deploy_lookup", { visibleTo: ["default", "user"], runAs: "default" });
    declareToolIdentity("tool:infra_lookup", { visibleTo: ["default"], runAs: "inherit" });
    declareToolIdentity("tool:me_lookup", { visibleTo: ["default", "user"], runAs: "inherit" });
    declareToolIdentity("package:pkg-1/pkg_hidden", { visibleTo: ["default"], runAs: "inherit" });
    declareToolIdentity("package:pkg-1/pkg_me", { visibleTo: ["default", "user"], runAs: "inherit" });
    // Every fixture server offers "*"; the one method each session may call is "query".
    declareDefaultOnlyMcp({ cluster_only: ["query"], twin: ["query"], pkg_mcp: ["query"] });
    declareRunAsMeMcpAccess({ public_me: ["query"], user_me: ["query"] });
    // The worker's published catalog: the deployment servers, the loaded package server and one "twin" entry (the worker
    // keeps one definition per name).
    const servers = { ...deploymentSource().mcpServers, ...publishedSource().mcpServers, ...twinSources()[0].mcpServers };
    publishMcpToolPolicy({ catalog: Object.fromEntries(Object.entries(servers).map(([id, definition]) => [id, mcpTransportBindingOf(definition)])) });
    const dir = mkdtempSync(join(tmpdir(), "ps-identity-attach-"));
    const sources = [deploymentSource(), publishedSource(), ...extraSources];
    let state = structuredClone(seed);
    const row = { sessionId: "attach-root", owner, isSystem: false, parentSessionId: null, rootSessionId: "attach-root" };
    // An inherited child of the same tree (same identity, same owner).
    const child = { sessionId: "attach-child", owner, isSystem: false, parentSessionId: "attach-root", rootSessionId: "attach-root" };
    const rows = new Map([[row.sessionId, row], [child.sessionId, child]]);
    const catalog = {
        getSessionIdentity: async id => rows.has(id)
            ? { mode, provider: mode === "user" ? "test" : null, subject: mode === "user" ? "alice" : null, rootSessionId: row.sessionId,
                // The tree's registered name and its built-in pin: user on the owner-token broker, default ambient.
                identity: mode, binding: mode === "user" ? "owner-token-broker" : "ambient" } : null,
        getSession: async id => rows.get(id) ?? null,
        getUserRole: async () => ({ role: "user", seenAt: new Date() }),
        recordEvents: async () => {},
        getSessionCapabilities: async () => structuredClone(state),
        saveSessionCapabilities: async (_id, expected, next) => {
            if (state.revision !== expected) return false;
            state = structuredClone(next);
            return true;
        },
    };
    const manager = new SessionManager(undefined, null, {
        frameworkBasePrompt: "base", nativeSubagents: "off", getCapabilitySources: () => sources,
        // One entry per name, as the worker keeps it: "twin" is approved for me by the me-twin's declaration.
        mcpIdentityContexts: new Map([["public_me", new Set(["default", "user"])], ["user_me", new Set(["user"])], ["twin", new Set(["user"])]]),
    }, dir);
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    const opened = [];
    manager.ensureClient = async () => ({
        createSession: async config => { mkdirSync(join(dir, config.sessionId), { recursive: true }); opened.push(config); return handle(config); },
        resumeSession: async (_id, config) => { opened.push(config); return handle(config); },
        deleteSession: async () => {},
    });
    const handle = config => ({ sessionId: config.sessionId, disconnect: vi.fn(async () => {}), registerTools: vi.fn(),
        rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } } });
    cleanup.push(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        rmSync(dir, { recursive: true, force: true });
        useRunAsMeRegistry(false);
    });
    const ref = id => capabilityRef(id, sources.find(s => s.id === id).revision, "source");
    return { manager, opened, ref, get state() { return state; },
        // What each CLI server stands for: a gate endpoint is mapped back to its upstream definition.
        view: config => JSON.stringify({ ...config, mcpServers: cliMcpView(manager, config?.mcpServers ?? {}) }),
        turn: index => manager.getOrCreate(row.sessionId, { model: "gpt-test" }, { turnIndex: index }),
        childTurn: index => manager.getOrCreate(child.sessionId, { model: "gpt-test" }, { turnIndex: index }) };
}

describe("use_package in a Run-as-me session", () => {
    it("attaches a deployment server that serves the me context, and the next turn has it", async () => {
        const h = await fixture("user");
        const first = await h.turn(0);
        expect(Object.keys(h.opened[0].mcpServers ?? {})).not.toContain("public_me");
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("static:deploy"),
            mcp_servers: ["public_me", "user_me"], expected_revision: 0, request_id: "attach-1" })).resolves.toEqual({ changed: true, revision: 1 });
        await h.manager.dropWarmSession("attach-root");
        await h.turn(1);
        const mcp = Object.keys(h.opened.at(-1).mcpServers ?? {});
        expect(mcp).toEqual(expect.arrayContaining(["public_me", "user_me"]));
        expect(mcp).not.toContain("cluster_only");
    });

    it("refuses a stamp tool (TOOL_CALLER_DENIED), a cluster-only server and a published package's server, and changes nothing", async () => {
        const h = await fixture("user");
        const first = await h.turn(0);
        // A tool the caller sees but cannot run as itself (the service-credential refusal) is refused by the manifest rule.
        for (const request of [
            { source_ref: h.ref("static:deploy"), tools: ["deploy_lookup"] },
            { source_ref: h.ref("static:deploy"), tools: ["deploy_lookup"], mcp_servers: ["public_me"] },
        ]) {
            await expect(first.config.capabilityServices.use({ action: "add", expected_revision: 0, request_id: `stamp-${JSON.stringify(request).length}`, ...request }))
                .rejects.toThrow(/^TOOL_CALLER_DENIED: Identity 'user' cannot call 'deploy_lookup'\.$/);
        }
        for (const request of [
            { source_ref: h.ref("static:deploy"), mcp_servers: ["cluster_only"] },
            { source_ref: h.ref("static:deploy"), mcp_servers: ["public_me", "cluster_only"] },
            { source_ref: h.ref("pkg-1"), mcp_servers: ["pkg_mcp"] },
        ]) {
            await expect(first.config.capabilityServices.use({ action: "add", expected_revision: 0, request_id: `bad-${JSON.stringify(request).length}`, ...request }))
                .rejects.toThrow(/IDENTITY_USER_AUTH_UNAVAILABLE/);
        }
        expect(h.state).toEqual({ revision: 0, selections: [] });
    });

    it("binds no tool and no cluster-only server even when the stored selections name them", async () => {
        const h = await fixture("user", { revision: 3, selections: [
            { sourceId: "static:deploy", tools: ["deploy_lookup"], mcpServers: ["cluster_only", "public_me"] },
            { sourceId: "pkg-1", tools: [], mcpServers: ["pkg_mcp"] },
        ] });
        await h.turn(0);
        const config = h.opened.at(-1);
        expect(Object.keys(config.mcpServers ?? {})).toEqual(["public_me"]);
        expect((config.tools ?? []).map(tool => tool.name)).not.toContain("deploy_lookup");
    });

    it("ATTACH-01: a server name two deployment sources export is refused on add, from either source", async () => {
        const h = await fixture("user", undefined, twinSources());
        const first = await h.turn(0);
        for (const id of ["static:cluster-twin", "static:me-twin"]) {
            await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref(id), mcp_servers: ["twin"],
                expected_revision: 0, request_id: `twin-${id}` })).rejects.toThrow(/IDENTITY_USER_AUTH_UNAVAILABLE/);
        }
        expect(h.state).toEqual({ revision: 0, selections: [] });
        expect(h.view(h.opened.at(-1))).not.toMatch(/twin\.example/);
    });

    it("ATTACH-01: restored selections of an ambiguous server name bind neither definition", async () => {
        const h = await fixture("user", { revision: 2, selections: [
            { sourceId: "static:cluster-twin", tools: [], mcpServers: ["twin"] },
            { sourceId: "static:me-twin", tools: [], mcpServers: ["twin"] },
        ] }, twinSources());
        await h.turn(0);
        const config = h.opened.at(-1);
        expect(Object.keys(config.mcpServers ?? {})).not.toContain("twin");
        expect(h.view(config)).not.toMatch(/twin\.example/);
    });

    it("ATTACH-01: a single restored selection of the cluster-only twin never reaches the session", async () => {
        const h = await fixture("user", { revision: 1, selections: [
            { sourceId: "static:cluster-twin", tools: [], mcpServers: ["twin"] },
        ] }, twinSources());
        await h.turn(0);
        expect(h.view(h.opened.at(-1))).not.toMatch(/cluster-twin\.example\.test/);
    });

    it("a managed session still attaches tools and servers as before", async () => {
        const h = await fixture("default");
        const first = await h.turn(0);
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("static:deploy"), tools: ["deploy_lookup"],
            mcp_servers: ["cluster_only"], expected_revision: 0, request_id: "managed-1" })).resolves.toEqual({ changed: true, revision: 1 });
        await h.manager.dropWarmSession("attach-root");
        await h.turn(1);
        const config = h.opened.at(-1);
        expect(Object.keys(config.mcpServers ?? {})).toContain("cluster_only");
        expect((config.tools ?? []).map(tool => tool.name)).toContain("deploy_lookup");
    });
});

describe("the identity tool policy for use_package", () => {
    const flags = { canvas: false, facts: false, workflows: false, delegatedApp: true };

    it("runs in agent contexts behind an argument check, and stays refused in a script step", () => {
        expect(toolCredentialClass("use_package")).toBe("tree-local");
        for (const context of ["root", "sub-agent", "workflow-agent-step"]) expect(identityToolRoute("use_package", context, flags)).toBe("run");
        expect(identityRouteRefusal("use_package", identityToolRoute("use_package", "script-step", flags))?.code).toBe("IDENTITY_TOOL_DENIED");
    });

    it("ASME-ATTACH: the handler guard has no blanket tool refusal; the session's manifest decision decides each tool", async () => {
        const handler = vi.fn(async () => "used");
        const [guarded] = guardIdentitySessionToolHandlers([{ name: "use_package", handler }], { durableSessionId: "attach-root" });
        await expect(guarded.handler({ action: "add", source_ref: "x", tools: ["me_lookup"] }, {})).resolves.toBe("used");
        await expect(guarded.handler({ action: "add", source_ref: "x", mcp_servers: ["public_me"] }, {})).resolves.toBe("used");
        expect(handler).toHaveBeenCalledTimes(2);
    });
});

describe("ASME-ATTACH: discovery and use_package of tools follow the manifest rule for the caller", () => {
    const toolNames = result => result.capabilities.filter(hit => hit.kind === "tool").map(hit => hit.name).sort();

    it("(a)(e) Run-as-me discovery omits default-only deployment and package tools and shows the visible ones", async () => {
        const h = await fixture("user", { revision: 2, selections: [
            { sourceId: "static:deploy", tools: ["infra_lookup", "me_lookup"], mcpServers: [] },
            { sourceId: "pkg-1", tools: ["pkg_hidden", "pkg_me"], mcpServers: [] },
        ] });
        const first = await h.turn(0);
        const services = first.config.capabilityServices;
        const deploy = await services.search({ query: "lookup", kinds: ["tool"], sources: ["static"], limit: 30 });
        expect(toolNames(deploy)).toEqual(["deploy_lookup", "me_lookup"]);
        const pkg = await services.search({ query: "package tool", kinds: ["tool"], sources: ["published"], limit: 30 });
        expect(toolNames(pkg)).toEqual(["pkg_me"]);
        const agents = await services.search({ query: "lookup agent", kinds: ["agent"], sources: ["static"], limit: 30 });
        expect(agents.capabilities.find(hit => hit.name === "lookup-agent")?.tools).toEqual(["me_lookup"]);
        // Neither the name nor the description of a hidden tool is returned, by any discovery call.
        const everything = JSON.stringify([deploy, pkg, agents,
            await services.search({ query: "infra_lookup stamp infrastructure configuration pkg_hidden cluster", limit: 30 }),
            await services.list()]);
        for (const hidden of ["infra_lookup", INFRA_SECRET_TEXT, "pkg_hidden", "package tool for the cluster only"]) {
            expect(everything).not.toContain(hidden);
        }
        expect(JSON.stringify(await services.list())).toContain("me_lookup");
        expect(JSON.stringify(await services.list())).toContain("pkg_me");
    });

    it("(b)(e) use_package of a default-only tool is TOOL_CALLER_DENIED in the parent: nothing attached, revision unchanged", async () => {
        const h = await fixture("user");
        const first = await h.turn(0);
        const cases = [
            [h.ref("static:deploy"), ["infra_lookup"], "infra_lookup"],
            [h.ref("static:deploy"), ["me_lookup", "infra_lookup"], "infra_lookup"],
            [h.ref("static:deploy"), ["no_such_tool"], "no_such_tool"],
            [h.ref("pkg-1"), ["pkg_hidden"], "pkg_hidden"],
        ];
        for (const [source_ref, tools, denied] of cases) {
            await expect(first.config.capabilityServices.use({ action: "add", source_ref, tools, expected_revision: 0,
                request_id: `deny-${tools.join("-")}` })).rejects.toThrow(new RegExp(`^TOOL_CALLER_DENIED: Identity 'user' cannot call '${denied}'\\.$`));
        }
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("static:deploy"), tools: ["infra_lookup"],
            mcp_servers: ["public_me"], expected_revision: 0, request_id: "deny-mixed" })).rejects.toThrow(/^TOOL_CALLER_DENIED: /);
        expect(h.state).toEqual({ revision: 0, selections: [] });
        expect((await first.config.capabilityServices.list()).revision).toBe(0);
    });

    it("(b) the same refusal in an inherited Run-as-me child, never IDENTITY_USER_AUTH_UNAVAILABLE", async () => {
        const h = await fixture("user");
        const child = await h.childTurn(0);
        for (const [source_ref, tool] of [[h.ref("static:deploy"), "infra_lookup"], [h.ref("pkg-1"), "pkg_hidden"]]) {
            const attempt = child.config.capabilityServices.use({ action: "add", source_ref, tools: [tool], expected_revision: 0,
                request_id: `child-${tool}` });
            await expect(attempt).rejects.toThrow(new RegExp(`^TOOL_CALLER_DENIED: Identity 'user' cannot call '${tool}'\\.$`));
        }
        expect(h.state).toEqual({ revision: 0, selections: [] });
    });

    it("(c)(e) use_package of a tool visible to Run-as-me attaches, and the next turn binds it", async () => {
        const h = await fixture("user");
        const first = await h.turn(0);
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("static:deploy"), tools: ["me_lookup"],
            expected_revision: 0, request_id: "me-1" })).resolves.toEqual({ changed: true, revision: 1 });
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("pkg-1"), tools: ["pkg_me"],
            expected_revision: 1, request_id: "me-2" })).resolves.toEqual({ changed: true, revision: 2 });
        await h.manager.dropWarmSession("attach-root");
        await h.turn(1);
        const names = (h.opened.at(-1).tools ?? []).map(tool => tool.name);
        expect(names).toEqual(expect.arrayContaining(["me_lookup", "pkg_me"]));
        expect(names).not.toContain("infra_lookup");
        expect(names).not.toContain("pkg_hidden");
    });

    it("(c) restored selections bind only the tools the caller may run", async () => {
        const h = await fixture("user", { revision: 4, selections: [
            { sourceId: "static:deploy", tools: ["infra_lookup", "me_lookup", "deploy_lookup"], mcpServers: [] },
            { sourceId: "pkg-1", tools: ["pkg_hidden", "pkg_me"], mcpServers: [] },
        ] });
        await h.turn(0);
        const names = (h.opened.at(-1).tools ?? []).map(tool => tool.name);
        expect(names).toEqual(expect.arrayContaining(["me_lookup", "pkg_me"]));
        for (const hidden of ["infra_lookup", "deploy_lookup", "pkg_hidden"]) expect(names).not.toContain(hidden);
    });

    it("(d) a default session is unchanged: it discovers and attaches the default-only tools", async () => {
        const h = await fixture("default");
        const first = await h.turn(0);
        const deploy = await first.config.capabilityServices.search({ query: "lookup", kinds: ["tool"], sources: ["static"], limit: 30 });
        expect(toolNames(deploy)).toEqual(["deploy_lookup", "infra_lookup", "me_lookup"]);
        const pkg = await first.config.capabilityServices.search({ query: "package tool", kinds: ["tool"], sources: ["published"], limit: 30 });
        expect(toolNames(pkg)).toEqual(["pkg_hidden", "pkg_me"]);
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("static:deploy"), tools: ["infra_lookup"],
            expected_revision: 0, request_id: "default-1" })).resolves.toEqual({ changed: true, revision: 1 });
        await expect(first.config.capabilityServices.use({ action: "add", source_ref: h.ref("pkg-1"), tools: ["pkg_hidden"],
            expected_revision: 1, request_id: "default-2" })).resolves.toEqual({ changed: true, revision: 2 });
        await h.manager.dropWarmSession("attach-root");
        await h.turn(1);
        expect((h.opened.at(-1).tools ?? []).map(tool => tool.name)).toEqual(expect.arrayContaining(["infra_lookup", "pkg_hidden"]));
    });
});
