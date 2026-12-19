// Run-as-me sessions attach deployment MCP servers that serve the "me" context through use_package, and nothing else
// (WO-M4-ATTACH). Before this, use_package was a stamp tool in a Run-as-me session and an identity session bound no
// capability selection, so a "me" server that is not a default (DeepWiki, IcM) could never reach the session.
//
// A selection in a Run-as-me session may name only MCP servers of a static (deployment) source whose
// identityContexts include "me"; never a package tool, never a cluster-only server, never a published package's server.
// Managed sessions are unchanged.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { capabilityRef } from "../../src/capability-catalog.ts";
import {
    identityRouteRefusal, identityToolRoute, identityUsePackageRefusal, toolCredentialClass,
} from "../../src/identity-tool-policy.ts";
import { guardIdentitySessionToolHandlers } from "../../src/identity-sessions.ts";
import {
    declaredToolIdentities, declaredToolIdentityBindings, declareMcpToolIdentities, declareToolIdentity, identityRegistry,
    mcpTransportBindingOf, publishMcpToolPolicy, resetIdentityRegistryForTests, validateToolIdentityDeclarations,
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
    validateToolIdentityDeclarations({
        builtins, tools: named("tool"),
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

function deploymentSource() {
    const stampTool = { name: "deploy_lookup", description: "Reads with the stamp credential", parameters: { type: "object" },
        handler: vi.fn(async () => "stamp-result") };
    return { id: "static:deploy", name: "deploy", source: "static", revision: "r1", scope: "shared", owner: null,
        artifacts: [
            { kind: "tool", name: stampTool.name, description: stampTool.description },
            { kind: "mcp", name: "public_me", description: "public, served to both contexts" },
            { kind: "mcp", name: "user_me", description: "acts as the signed-in user" },
            { kind: "mcp", name: "cluster_only", description: "uses the stamp credential" },
        ],
        tools: new Map([[stampTool.name, stampTool]]),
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
    return { id: "pkg-1", name: "kit", source: "published", revision: "sha-1", scope: "user", owner, packageId: "pkg-1",
        artifacts: [{ kind: "mcp", name: "pkg_mcp", description: "package server" }], tools: new Map(),
        mcpServers: { pkg_mcp: { type: "http", url: "https://pkg.example.test/mcp", tools: ["*"] } } };
}

async function fixture(mode, seed = { revision: 0, selections: [] }, extraSources = []) {
    useRunAsMeRegistry();
    // The deployment's stamp tool has a row (visible to both, runs as default); the Run-as-me service-credential refusal,
    // not the row, keeps it from the user session.
    declareToolIdentity("tool:deploy_lookup", { visibleTo: ["default", "user"], runAs: "default" });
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
    const catalog = {
        getSessionIdentity: async id => id === row.sessionId
            ? { mode, provider: mode === "user" ? "test" : null, subject: mode === "user" ? "alice" : null, rootSessionId: id } : null,
        getSession: async id => (id === row.sessionId ? row : null),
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
        turn: index => manager.getOrCreate(row.sessionId, { model: "gpt-test" }, { turnIndex: index }) };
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

    it("refuses a package tool, a cluster-only server and a published package's server, and changes nothing", async () => {
        const h = await fixture("user");
        const first = await h.turn(0);
        for (const request of [
            { source_ref: h.ref("static:deploy"), tools: ["deploy_lookup"] },
            { source_ref: h.ref("static:deploy"), tools: ["deploy_lookup"], mcp_servers: ["public_me"] },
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

    it("the argument check refuses any tool; a server-only selection or a remove passes", () => {
        expect(identityUsePackageRefusal({ action: "add", tools: ["x"], mcp_servers: ["s"] })?.code).toBe("IDENTITY_USER_AUTH_UNAVAILABLE");
        expect(identityUsePackageRefusal({ action: "add", tools: ["x"] })?.code).toBe("IDENTITY_USER_AUTH_UNAVAILABLE");
        expect(identityUsePackageRefusal({ tools: "x" })?.code).toBe("IDENTITY_USER_AUTH_UNAVAILABLE");
        expect(identityUsePackageRefusal({ action: "add", mcp_servers: ["s"] })).toBeNull();
        expect(identityUsePackageRefusal({ action: "add", tools: [], mcp_servers: ["s"] })).toBeNull();
        expect(identityUsePackageRefusal({ action: "remove", source_ref: "x" })).toBeNull();
    });

    it("the handler guard returns the refusal for a tool request without calling the handler", async () => {
        const handler = vi.fn(async () => "used");
        const [guarded] = guardIdentitySessionToolHandlers([{ name: "use_package", handler }], { durableSessionId: "attach-root" });
        const refused = await guarded.handler({ action: "add", source_ref: "x", tools: ["deploy_lookup"] }, {});
        expect(JSON.stringify(refused)).toMatch(/IDENTITY_USER_AUTH_UNAVAILABLE/);
        expect(handler).not.toHaveBeenCalled();
        await expect(guarded.handler({ action: "add", source_ref: "x", mcp_servers: ["public_me"] }, {})).resolves.toBe("used");
    });
});
