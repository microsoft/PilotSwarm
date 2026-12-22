/**
 * The fact store is OFF in identity sessions with PILOTSWARM_USER_SESSION_FACTS=off (on by default; this suite sets it off).
 *
 * In an identity session tree every fact, graph and skill-search tool refuses with
 * IDENTITY_FACTS_DISABLED and never touches the fact or graph store. The refusal is
 * built into the tool factories, the per-turn guard and the invocation facts
 * accessor, from the tree's bound mode (children inherit it). Static and published
 * skills still load by name. A managed session is unchanged.
 *
 * Run: node --test test/unit/identity-facts-off.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as toolPolicy from "../../dist/identity-tool-policy.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { createGraphTools } from "../../dist/graph-tools.js";
import { createToolFactsAccessor } from "../../dist/tool-facts-accessor.js";
import { capabilityRef } from "../../dist/capability-catalog.js";
import { SessionManager } from "../../dist/session-manager.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../dist/user-session-settings.js";
import { identityRegistryFor } from "../helpers/identity-registry.mjs";

// These cases cover facts off; the unconfigured default is on.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_FACTS: "off" }));

const CODE = "IDENTITY_FACTS_DISABLED";
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE },
    "m-alice": { root: "m-alice", mode: "default", owner: ALICE },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root,
        identity: r.mode, binding: r.mode === "user" ? "owner-token-broker" : "ambient" };
};
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ROWS[id].owner, rootSessionId: ROWS[id].root, state: "running", status: "running", isSystem: false } : null);
const catalog = () => ({
    cmsSchema: "cms_off",
    getSessionIdentity: async (id) => identityOf(id),
    getSessionIdentities: async (ids) => new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])),
    getSession: async (id) => rowOf(id),
});

/** A store that answers every method and logs each call. */
function loggingStore(extra = {}) {
    const calls = [];
    const base = {
        capabilities: { search: true, embedder: true },
        ...extra,
    };
    const store = new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then") return undefined;
            return async (...args) => { calls.push(prop); return { count: 0, facts: [], nodes: [], edges: [], stored: 1, deleted: true }; };
        },
    });
    return { store, calls };
}
const refusal = (value) => JSON.stringify(value ?? null);
const isFactsDisabled = (err) => err?.code === CODE;

function withFlag(t, value) {
    identityRegistryFor(t, value === "1" || value === "true");
}

test("OFF-01 with tree facts off, the facts group refuses with IDENTITY_FACTS_DISABLED; with facts on it runs (class setting)", () => {
    assert.equal(identitySessions.IDENTITY_FACTS_DISABLED, CODE);
    const off = { canvas: true, facts: false, workflows: true, delegatedApp: true };
    for (const name of ["store_fact", "read_facts", "delete_fact"]) {
        assert.equal(toolPolicy.toolCredentialClass(name), "setting", name);
        assert.equal(toolPolicy.identityToolRoute(name, "root", off), "refuse-flag-facts", `${name} is a facts-off tool`);
    }
    for (const name of ["bulk_store_facts", "facts_search", "facts_similar", "search_skills", "manage_embedder", "facts_read_uncrawled",
        "graph_search_nodes", "graph_upsert_node", "graph_upsert_edge", "graph_neighbourhood", "graph_list_namespaces", "graph_delete_node"]) {
        assert.equal(toolPolicy.toolCredentialClass(name), "setting", `${name} reaches shared data: the facts setting decides`);
        assert.equal(toolPolicy.identityToolRoute(name, "root", { ...off, facts: true }), "run", `${name} runs with facts on`);
    }
    for (const name of ["load_skill", "spawn_agent", "wait"]) assert.equal(toolPolicy.identityToolRoute(name, "root", off), "run", `${name} runs`);
});

test("OFF-02 no fact tool is on the deny list: a Run-as-me session is offered what a regular session is offered", () => {
    for (const name of ["store_fact", "read_facts", "delete_fact", "load_skill"]) assert.equal(toolPolicy.isIdentityDeniedTool(name), false, name);
    assert.deepEqual(toolPolicy.identityToolPolicy(["store_fact", "load_skill", "publish_agent_package"], "root",
        { canvas: true, facts: false, workflows: false, delegatedApp: false }), ["store_fact", "load_skill"]);
});

test("OFF-03 the per-turn guard refuses every facts-off tool with IDENTITY_FACTS_DISABLED and runs none", async () => {
    const ran = [];
    const names = ["store_fact", "read_facts", "delete_fact", "bulk_store_facts", "facts_search", "facts_similar", "search_skills",
        "graph_search_nodes", "graph_upsert_edge", "bash", "load_skill"];
    // load_skill and bash are not facts tools: they run (bash is a shell tool, no identity-only shell exclusion).
    const guarded = identitySessions.guardIdentitySessionToolHandlers(names.map((name) => ({ name, handler: async () => { ran.push(name); return "ok"; } })));
    // a refusal is a failure tool result carrying the code, not a throw the SDK would hide.
    const settle = async (promise) => { try { return await promise; } catch (err) { return { thrown: String(err?.code || err) }; } };
    for (const tool of guarded) {
        if (tool.name === "load_skill" || tool.name === "bash") {
            assert.equal(await tool.handler({}), "ok");
            continue;
        }
        const code = CODE;
        const result = await settle(tool.handler({}));
        assert.equal(result?.resultType, "failure", `${tool.name} returns a failure result: ${JSON.stringify(result)}`);
        assert.equal(result.code, code, `${tool.name} carries ${code}`);
        assert.ok(String(result.textResultForLlm).startsWith(`${code}:`), `${tool.name} shows ${code} to the model`);
    }
    assert.deepEqual(ran, ["bash", "load_skill"], "no facts-off handler ran");
});

test("OFF-04 createFactTools({factsDisabled}) refuses every tool and never touches the store", async () => {
    const { store, calls } = loggingStore();
    const tools = createFactTools({ factStore: store, enhancedFactStore: store, catalog: catalog(), agentIdentity: "facts-manager",
        isCrawler: true, factsDisabled: true });
    assert.ok(tools.length >= 7, `all fact tools are built: ${tools.map((t) => t.name)}`);
    for (const tool of tools) {
        const result = await tool.handler({ key: "k", value: 1, query: "q", scopeKey: "session:ida-root:k", facts: [{ key: "a", value: 1 }] }, { sessionId: "ida-root" });
        assert.match(refusal(result), new RegExp(CODE), `${tool.name} refuses: ${refusal(result)}`);
    }
    assert.deepEqual(calls, [], "the fact store was never called");
});

test("OFF-05 createGraphTools({factsDisabled}) refuses every graph tool and never touches either store", async () => {
    const graph = loggingStore();
    const facts = loggingStore();
    const tools = createGraphTools({ graphStore: graph.store, factStore: facts.store, agentIdentity: "facts-manager", isCrawler: true,
        catalog: catalog(), factsDisabled: true });
    assert.ok(tools.length >= 5, "graph tools are built");
    for (const tool of tools) {
        const result = await tool.handler({ nodeKey: "n", depth: 1, kind: "k", name: "n", fromKey: "a", toKey: "b", predicate: "p", namespace: "x",
            frontmatter: { description: "d" } }, { sessionId: "ida-root" });
        assert.match(refusal(result), new RegExp(CODE), `${tool.name} refuses: ${refusal(result)}`);
    }
    assert.deepEqual(graph.calls, [], "the graph store was never called");
    assert.deepEqual(facts.calls, [], "the fact store was never called");
});

test("OFF-06 a facts-disabled invocation facts accessor refuses read, store and delete", async () => {
    const { store, calls } = loggingStore();
    const accessor = createToolFactsAccessor({ factStore: store, durableSessionId: "ida-root", factsDisabled: true });
    await assert.rejects(accessor.read("k"), isFactsDisabled);
    await assert.rejects(accessor.store("k", 1), isFactsDisabled);
    await assert.rejects(accessor.delete("k"), isFactsDisabled);
    assert.deepEqual(calls, []);
});

test("OFF-07 load_skill in an identity session: names load, curated refs refuse with IDENTITY_FACTS_DISABLED", () => {
    const check = identitySessions.identityLoadSkillRefusal;
    assert.equal(typeof check, "function");
    assert.equal(check("canvas-apps"), null, "a static/published skill by name loads");
    const curated = capabilityRef("curated:shared:skills/x", "1", "skill", "skills/x");
    assert.equal(check(curated)?.code, CODE, "a curated (fact-store) skill refuses");
    assert.equal(check(capabilityRef("pkg-1", "r1", "skill", "s"))?.code, "IDENTITY_SESSION_DENIED", "capability refs stay off");
});

function managerFixture(t, storeExtra) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-off-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, {}, home);
    const facts = loggingStore(storeExtra);
    manager.setFactStore(facts.store);
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    manager.setSessionCatalog(catalog());
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, facts };
}
const toolOf = (config, name) => (config.tools ?? []).find((tool) => tool.name === name);

test("OFF-08 an identity root and child are offered the fact tools only as refusals; the store is never called", async (t) => {
    withFlag(t, "1");
    // With or without the store's identity-scoping marker, facts stay off in an identity tree.
    for (const storeExtra of [{}, { supportsIdentityScoping: true }]) {
        const label = JSON.stringify(storeExtra);
        const { manager, configs, facts } = managerFixture(t, storeExtra);
        for (const id of ["ida-root", "ida-child"]) {
            await manager.getOrCreate(id, { toolNames: [] }, { turnIndex: 0 });
            const config = configs.at(-1);
            assert.ok(config.availableTools.includes("load_skill"), `${label} ${id}: load_skill is offered`);
            for (const name of ["store_fact", "read_facts", "delete_fact"]) {
                const tool = toolOf(config, name);
                assert.ok(tool, `${label} ${id}: ${name} is declared so the model gets the clear code`);
                assert.ok(config.availableTools.includes(name), `${label} ${id}: ${name} is offered`);
                const result = await tool.handler({ key: "k", value: 1 }, { sessionId: id });
                assert.equal(result?.code, CODE, `${label} ${id}: ${name} refuses with the exact code`);
                assert.match(refusal(result), new RegExp(CODE), `${label} ${id}: ${name} refuses in the visible text`);
            }
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: "store_fact" }, { sessionId: id });
            assert.match(String(decision?.kind), /^approve/, `${label} ${id}: the declared refusal can be called`);
        }
        assert.deepEqual(facts.calls, [], `${label}: no identity call reached the fact store`);
    }
});

test("OFF-09 a managed session keeps working fact tools", async (t) => {
    withFlag(t, "1");
    const { manager, configs, facts } = managerFixture(t);
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    const result = await toolOf(configs.at(-1), "store_fact").handler({ key: "k", value: 1 }, { sessionId: "m-alice" });
    assert.doesNotMatch(refusal(result), new RegExp(CODE));
    assert.ok(facts.calls.includes("storeFact"), "the managed store_fact reached the store");
});

test("OFF-10 the knowledge index activity reads nothing for an identity session", async () => {
    const handlers = new Map();
    const { store, calls } = loggingStore();
    const args = [{ registerActivity: (name, fn) => handlers.set(name, fn) }, { resolveDefaultProvider: () => null }, null, undefined, catalog()];
    while (args.length < 13) args.push(undefined);
    args.push(store);
    registerActivities(...args);
    const run = handlers.get("loadKnowledgeIndex");
    assert.equal(typeof run, "function");
    const ctx = (instanceId) => ({ instanceId, traceInfo() {}, traceWarn() {} });
    assert.deepEqual(await run(ctx("session-ida-child"), { cap: 50 }), { skills: [], asks: [] });
    assert.deepEqual(calls, [], "no read for an identity session");
    assert.deepEqual(await run(ctx("session-unknown"), { cap: 50 }), { skills: [], asks: [] });
    assert.deepEqual(calls, [], "no read for an unknown session");
    await run(ctx("session-m-alice"), { cap: 50 });
    assert.ok(calls.length > 0, "a managed session still reads its knowledge index");
});

test("OFF-11 an identity session's prompt carries no knowledge-tool section", async (t) => {
    withFlag(t, "1");
    const { manager } = managerFixture(t);
    const section = manager._buildKnowledgeToolInstructionsSection("ida-root", undefined, { identityRestricted: true });
    assert.equal(section, undefined);
    assert.notEqual(manager._buildKnowledgeToolInstructionsSection("m-alice", undefined, { identityRestricted: false }), undefined);
});

test("an identity session's instructions say plainly that canvas, Workflows and facts are unavailable, and do not teach them", () => {
    const legacy = fs.readFileSync(new URL("../../plugins/system/agents/default.agent.md", import.meta.url), "utf8")
        .replace(/^---[\s\S]*?\n---\n/, "");
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: legacy });
    for (const version of ["v1", "v2"]) {
        const policy = { version, fingerprint: "test", revision: null };
        const identity = JSON.stringify(manager._buildSystemMessage(`ida-${version}`, { baseAgentPolicy: policy, identityRestricted: true }));
        const managed = JSON.stringify(manager._buildSystemMessage(`m-${version}`, { baseAgentPolicy: policy }));
        for (const heading of ["## Visuals and the Canvas", "## Facts Table", "## Shared Knowledge Pipeline", "## Workflows"]) {
            assert.ok(managed.includes(heading), `${version} managed keeps ${heading}`);
            assert.ok(!identity.includes(heading), `${version} identity drops ${heading}`);
        }
        for (const taught of ["draw_canvas(html", "enable_workflows", "store_fact(\\n"]) {
            assert.ok(!identity.includes(taught), `${version} identity does not teach ${taught}`);
        }
        assert.match(identity, /Canvas, Workflows and facts are not available in this Run-as-me session/, version);
        assert.match(identity, /Do not offer, promise or plan to use them/, version);
    }
});
