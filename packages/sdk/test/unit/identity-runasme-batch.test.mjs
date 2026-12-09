/**
 * Run-as-me batch: facts inside the tree, Workflows refused clearly.
 *
 * Facts: on a fact store that keeps a tree's facts apart from shared facts
 * (supportsIdentityScoping), store_fact, read_facts and delete_fact work inside
 * the Run-as-me tree. Shared facts, intake/ keys and other trees are refused, and
 * reads ask the store to leave shared rows out. The crawler queue and operator
 * API reads never return a Run-as-me session's facts, and the operator API
 * cannot write or delete them. A store without the capability keeps facts off.
 *
 * Workflows: no Workflow can run as the user yet, so every Workflow tool refuses
 * with IDENTITY_TOOL_NOT_SUPPORTED and a next step, and runs nothing.
 *
 * Canvas: draw_canvas, update_canvas, read_canvas and show_canvas work on the
 * session's own canvas or an ancestor's in the same tree, display only. Any
 * other target or artifact source, an interactive contract, a manifest that
 * asks for workspace or KV access, and an identity lookup that fails are
 * refused before any read or write. canvas_kv, publish_canvas_app and
 * find_canvas_app refuse with IDENTITY_TOOL_NOT_SUPPORTED.
 *
 * Run: node --test test/unit/identity-runasme-batch.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as toolPolicy from "../../dist/identity-tool-policy.js";
import { withoutIdentitySessions } from "../helpers/identity-mode.mjs";
import * as identitySessions from "../../dist/identity-sessions.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { createGraphTools } from "../../dist/graph-tools.js";
import { SessionManager } from "../../dist/session-manager.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { createCanvasOperations, canvasTickKeyCount } from "../../dist/canvas-operations.js";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../dist/user-session-settings.js";

// These cases cover the isolated interaction setting; the unconfigured default is open.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: "isolated" }));

const DENIED = "IDENTITY_SESSION_DENIED";
const OFF = "IDENTITY_FACTS_DISABLED";
const NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE },
    "idb-root": { root: "idb-root", mode: "user", owner: ALICE },
    "m-alice": { root: "m-alice", mode: "managed", owner: ALICE },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root };
};
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ROWS[id].owner, rootSessionId: ROWS[id].root, state: "running", status: "running", isSystem: false } : null);
const catalog = (overrides = {}) => ({
    cmsSchema: "cms_batch",
    getSessionIdentity: async (id) => identityOf(id),
    getSessionIdentities: async (ids) => new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])),
    getSession: async (id) => rowOf(id),
    ...overrides,
});
const brokenCatalog = () => catalog({
    getSessionIdentity: async () => { throw new Error("lookup down"); },
    getSessionIdentities: async () => { throw new Error("lookup down"); },
});
const lineage = async (id) => (ROWS[id] ? Object.keys(ROWS).filter((sid) => ROWS[sid].root === ROWS[id].root) : []);

/** A store that records every call with its arguments. */
function recordingStore(extra = {}, rows = []) {
    const calls = [];
    const base = { capabilities: { search: true, embedder: true }, ...extra };
    const store = new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then") return undefined;
            return async (...args) => {
                calls.push({ method: prop, args });
                if (prop === "readFacts" || prop === "readUncrawledFacts") return { count: rows.length, facts: rows };
                if (prop === "storeFact") return Array.isArray(args[0]) ? { stored: args[0].length, facts: [] } : { key: args[0]?.key, shared: false };
                return { deleted: true, count: rows.length, facts: rows, mode: "lexical" };
            };
        },
    });
    return { store, calls };
}
const methods = (calls) => calls.map((call) => call.method);
const text = (value) => JSON.stringify(value ?? null);

function withFlag(t, value) {
    const before = process.env[FLAG];
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    t.after(() => {
        if (before === undefined) delete process.env[FLAG];
        else process.env[FLAG] = before;
    });
}

function treeTools(extra = {}) {
    const { store, calls } = recordingStore({ supportsIdentityScoping: true });
    const tools = createFactTools({ factStore: store, enhancedFactStore: store, catalog: catalog(), getLineageSessionIds: lineage,
        identityTree: true, ...extra });
    const tool = (name) => tools.find((t) => t.name === name);
    return { tools, tool, calls };
}

// ── Workflows ────────────────────────────────────────────────

const WORKFLOW_TOOL_NAMES = ["enable_workflows", "spawn_workflow", "update_workflow", "read_workflow", "send_workflow_input", "workflow_definition", "complete_workflow_node", "child_workflows", "respond_session_request"];

test("RB-W1 in a tree with Workflows on, every Workflow tool runs its own (tree-checked) handler", async () => {
    const names = WORKFLOW_TOOL_NAMES;
    for (const name of ["enable_workflows", "spawn_workflow", "send_workflow_input", "read_workflow", "update_workflow"]) {
        assert.ok(names.includes(name), `${name} is a Workflow tool`);
    }
    const ran = [];
    const guarded = identitySessions.guardIdentitySessionToolHandlers(
        names.map((name) => ({ name, handler: async () => { ran.push(name); return "ran"; } })),
        { treeFactsEnabled: true, treeWorkflowsEnabled: true });
    for (const tool of guarded) assert.equal(await tool.handler({ name: "x" }, { sessionId: "ida-root" }), "ran", tool.name);
    assert.deepEqual(ran, [...names], "each Workflow handler ran once");
});

test("RB-W1b without the tree Workflow flag (no Workflow store), every Workflow tool still refuses and runs nothing", async () => {
    const names = WORKFLOW_TOOL_NAMES;
    const ran = [];
    const guarded = identitySessions.guardIdentitySessionToolHandlers(
        names.map((name) => ({ name, handler: async () => { ran.push(name); return "ran"; } })), { treeFactsEnabled: true });
    for (const tool of guarded) {
        const result = await tool.handler({ name: "x" }, { sessionId: "ida-root" });
        assert.equal(result?.resultType, "failure", `${tool.name}: ${text(result)}`);
        assert.equal(result.code, NOT_SUPPORTED, `${tool.name} carries ${NOT_SUPPORTED}`);
        assert.match(String(result.textResultForLlm), /Nothing was started/, tool.name);
    }
    assert.deepEqual(ran, [], "no Workflow handler ran");
});

// ── Facts inside the tree ────────────────────────────────────

const TREE_FACT_TOOLS = ["store_fact", "read_facts", "delete_fact"];
const USER_AUTH = "IDENTITY_USER_AUTH_UNAVAILABLE";

test("RB-F1 the per-turn guard passes the three tree fact tools only when tree facts are on", async () => {
    const make = () => ["store_fact", "read_facts", "delete_fact", "facts_search", "bulk_store_facts"]
        .map((name) => ({ name, handler: async () => "ran" }));
    const on = identitySessions.guardIdentitySessionToolHandlers(make(), { treeFactsEnabled: true });
    for (const tool of on) {
        const result = await tool.handler({}, { sessionId: "ida-root" });
        if (TREE_FACT_TOOLS.includes(tool.name)) assert.equal(result, "ran", tool.name);
        else assert.equal(result?.code, USER_AUTH, `${tool.name} reaches shared data, so it is stamp: ${text(result)}`);
    }
    for (const tool of identitySessions.guardIdentitySessionToolHandlers(make())) {
        assert.equal((await tool.handler({}, { sessionId: "ida-root" }))?.code, TREE_FACT_TOOLS.includes(tool.name) ? OFF : USER_AUTH,
            `${tool.name} is off without the flag`);
    }
});

test("RB-F2 store_fact keeps a session fact in the tree; a shared or intake/ fact refuses the whole batch with no write", async () => {
    const { tool, calls } = treeTools();
    const ok = await tool("store_fact").handler({ key: "notes/a", value: 1 }, { sessionId: "ida-child" });
    assert.doesNotMatch(text(ok), /error/i, text(ok));
    assert.deepEqual(methods(calls), ["markIdentityPrivateSessions", "storeFact"], "the session is marked private before the write");
    assert.deepEqual(calls[0].args[0], ["ida-child"]);
    const [row] = [calls[1].args[0]].flat();
    assert.notEqual(row.shared, true, "stored as a session fact");
    assert.equal(row.sessionId, "ida-child");
    calls.length = 0;
    for (const args of [
        { key: "x", value: 1, shared: true },
        { key: "intake/topic/ida-child", value: 1 },
        { facts: [{ key: "ok", value: 1 }, { key: "y", value: 2, shared: true }] },
        { facts: [{ key: "ok", value: 1 }, { key: "intake/t/x", value: 2 }] },
    ]) {
        const result = await tool("store_fact").handler(args, { sessionId: "ida-child" });
        assert.equal(result?.code, DENIED, `${text(args)} refuses: ${text(result)}`);
        assert.match(String(result.error), /Nothing was written/);
    }
    assert.deepEqual(calls, [], "no refused write reached the store");
});

test("RB-F3 read_facts reads the tree without shared rows; shared/all scopes and other trees are refused alike", async () => {
    const { tool, calls } = treeTools();
    await tool("read_facts").handler({ key_pattern: "notes/%" }, { sessionId: "ida-child" });
    assert.deepEqual(methods(calls), ["readFacts"]);
    const access = calls[0].args[1];
    assert.equal(access.excludeShared, true, "shared rows are left out by the store");
    assert.equal(access.unrestricted, false);
    assert.equal(access.readerSessionId, "ida-child");
    assert.deepEqual([...access.grantedSessionIds].sort(), ["ida-root"], "the tree is granted, nothing else");
    calls.length = 0;
    await tool("read_facts").handler({ session_id: "session-ida-root" }, { sessionId: "ida-child" });
    assert.deepEqual(methods(calls), ["readFacts"], "a session of the same tree can be read");
    calls.length = 0;
    const refusals = [];
    for (const args of [{ scope: "shared" }, { scope: "all" }, { session_id: "idb-root" }, { session_id: "m-alice" }, { session_id: "no-such" }]) {
        const result = await tool("read_facts").handler(args, { sessionId: "ida-child" });
        assert.equal(result?.code, DENIED, `${text(args)}: ${text(result)}`);
        if (args.session_id) refusals.push(result.error);
    }
    assert.equal(new Set(refusals).size, 1, "another tree, a managed session and an unknown id get one answer");
    assert.doesNotMatch(refusals[0], /idb-root|m-alice|no-such/, "the refusal names no session");
    assert.deepEqual(calls, [], "no refused read reached the store");
});

test("RB-F4 delete_fact deletes only the session's own facts", async () => {
    const { tool, calls } = treeTools();
    await tool("delete_fact").handler({ key: "notes/a" }, { sessionId: "ida-child" });
    assert.deepEqual(methods(calls), ["deleteFact"]);
    assert.equal(calls[0].args[0].sessionId, "ida-child");
    assert.notEqual(calls[0].args[0].shared, true);
    calls.length = 0;
    for (const args of [{ key: "k", shared: true }, { key: "a/*", pattern: true, scope: "shared" }, { key: "a/*", pattern: true, scope: "all" }]) {
        const result = await tool("delete_fact").handler(args, { sessionId: "ida-child" });
        assert.equal(result?.code, DENIED, `${text(args)}: ${text(result)}`);
    }
    assert.deepEqual(calls, []);
});

test("RB-F5 every other fact tool stays off, and a call without a session is refused", async () => {
    const { tools, tool, calls } = treeTools({ agentIdentity: "facts-manager", isCrawler: true });
    assert.deepEqual(tools.slice(0, 3).map((t) => t.name), ["store_fact", "read_facts", "delete_fact"]);
    for (const t of tools.slice(3)) {
        const result = await t.handler({ query: "q", scopeKey: "session:ida-root:k", facts: [{ key: "a", value: 1 }] }, { sessionId: "ida-root" });
        assert.match(text(result), new RegExp(OFF), `${t.name} stays off: ${text(result)}`);
    }
    for (const name of ["store_fact", "read_facts", "delete_fact"]) {
        assert.equal((await tool(name).handler({ key: "k", value: 1 }, {}))?.code, DENIED, `${name} without a session`);
    }
    assert.deepEqual(calls, []);
});

function managerFixture(t, storeExtra) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-batch-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, {}, home);
    const facts = recordingStore(storeExtra);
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

test("RB-F6 an identity root and child on a scoping store get working tree facts; search and graph stay off", async (t) => {
    withFlag(t, "1");
    const { manager, configs, facts } = managerFixture(t, { supportsIdentityScoping: true });
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        for (const name of ["store_fact", "read_facts", "delete_fact"]) {
            assert.ok(config.availableTools.includes(name), `${id}: ${name} is offered`);
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: name }, { sessionId: id });
            assert.match(String(decision?.kind), /^approve/, `${id}: ${name} can be called`);
        }
        const before = facts.calls.length;
        const stored = await toolOf(config, "store_fact").handler({ key: "k", value: 1 }, { sessionId: id });
        assert.doesNotMatch(text(stored), new RegExp(`${OFF}|${DENIED}`), `${id}: ${text(stored)}`);
        const methods = facts.calls.slice(before).map((call) => call.method);
        assert.ok(methods.includes("storeFact"), `${id}: the fact is written`);
        assert.ok(methods.indexOf("markIdentityPrivateSessions") < methods.indexOf("storeFact"), `${id}: the session is marked private before the write`);
        const search = toolOf(config, "facts_search");
        if (search) assert.match(text(await search.handler({ query: "q" }, { sessionId: id })), new RegExp(OFF));
    }
});

test("RB-F7 a store without identity scoping keeps facts off in an identity tree", async (t) => {
    withFlag(t, "1");
    const { manager, configs, facts } = managerFixture(t, {});
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const result = await toolOf(configs.at(-1), "store_fact").handler({ key: "k", value: 1 }, { sessionId: "ida-root" });
    assert.match(text(result), new RegExp(OFF));
    assert.deepEqual(facts.calls, []);
});

test("RB-F8 the crawler queue never returns a Run-as-me session's facts, and fails closed when the lookup fails", async () => {
    const rows = [
        { key: "a", sessionId: "ida-root", scopeKey: "session:ida-root:a" },
        { key: "b", sessionId: "m-alice", scopeKey: "session:m-alice:b" },
        { key: "c", scopeKey: "shared:c", shared: true },
    ];
    const run = async (cat) => {
        const graph = recordingStore();
        const facts = recordingStore({}, rows);
        const tools = createGraphTools({ graphStore: graph.store, factStore: facts.store, agentIdentity: "crawler", isCrawler: true, catalog: cat });
        return tools.find((t) => t.name === "facts_read_uncrawled").handler({}, { sessionId: "crawler-1" });
    };
    const ok = await run(catalog());
    assert.deepEqual(ok.facts.map((f) => f.key), ["b", "c"]);
    const failed = await run(brokenCatalog());
    assert.match(text(failed), /identity check failed/);
    assert.doesNotMatch(text(failed), /"key":"a"/);
});

function apiClient(cat, rows = []) {
    const facts = recordingStore({}, rows);
    const client = Object.create(PilotSwarmManagementClient.prototype);
    Object.assign(client, { _started: true, _factStore: facts.store, _catalog: cat });
    return { client, calls: facts.calls };
}

test("RB-F9 operator API reads drop Run-as-me facts; writes and deletes aimed at a Run-as-me session are refused", async () => {
    const rows = [{ key: "a", sessionId: "ida-child" }, { key: "b", sessionId: "m-alice" }, { key: "c", shared: true }];
    const { client, calls } = apiClient(catalog(), rows);
    const read = await client.readFacts({}, { admin: true });
    assert.deepEqual(read.facts.map((f) => f.key), ["b", "c"]);
    assert.equal(read.count, 2);
    const search = await client.searchFacts("q", {}, { admin: true });
    assert.deepEqual(search.facts.map((f) => f.key), ["b", "c"]);
    calls.length = 0;
    await assert.rejects(client.storeFact({ key: "k", value: 1, sessionId: "ida-root" }), (err) => err.code === DENIED);
    await assert.rejects(client.storeFact([{ key: "k", value: 1, sessionId: "m-alice" }, { key: "j", value: 1, sessionId: "ida-child" }]),
        (err) => err.code === DENIED);
    await assert.rejects(client.deleteFact({ key: "k", sessionId: "ida-child" }), (err) => err.code === DENIED);
    assert.deepEqual(calls, [], "nothing reached the store");
    await client.storeFact({ key: "k", value: 1, sessionId: "m-alice" });
    await client.deleteFact({ key: "k", sessionId: "m-alice" });
    assert.deepEqual(methods(calls), ["storeFact", "deleteFact"], "a managed session is unchanged");
    const broken = apiClient(brokenCatalog(), rows);
    await assert.rejects(broken.client.readFacts({}, { admin: true }), (err) => err.code === "IDENTITY_LOOKUP_FAILED");
    await assert.rejects(broken.client.storeFact({ key: "k", value: 1, sessionId: "m-alice" }), (err) => err.code === "IDENTITY_LOOKUP_FAILED");
});

test("RB-F9b a non-admin shared read over the API drops Run-as-me facts the provider returned", async () => {
    const rows = [{ key: "a", sessionId: "ida-child", shared: true }, { key: "b", sessionId: "m-alice", shared: true }, { key: "c", shared: true }];
    const { client } = apiClient(catalog(), rows);
    const read = await client.readFacts({}, {});
    assert.deepEqual(read.facts.map((f) => f.key), ["b", "c"]);
    assert.equal(read.count, 2);
    const broken = apiClient(brokenCatalog(), rows);
    await assert.rejects(broken.client.readFacts({}, {}), (err) => err.code === "IDENTITY_LOOKUP_FAILED");
});

/** A store with no private-session registry (a search store, a legacy store): rows of unknown sessions are not vouched for. */
function plainStore(rows) {
    const calls = [];
    const record = (method) => async (...args) => { calls.push({ method, args }); return { count: rows.length, facts: rows }; };
    return { store: { capabilities: {}, readFacts: record("readFacts"), readUncrawledFacts: record("readUncrawledFacts"), searchFacts: record("searchFacts") }, calls };
}
/** A catalog that, like the CMS, hides soft-deleted sessions unless includeDeleted is asked for. */
const deletingCatalog = (deleted) => catalog({
    getSessionIdentity: async (id) => (deleted.includes(id) ? null : identityOf(id)),
    getSessionIdentities: async (ids, opts) => new Map(ids
        .filter((id) => ROWS[id] && (opts?.includeDeleted === true || !deleted.includes(id)))
        .map((id) => [id, identityOf(id)])),
});

test("RB-F10 a deleted Run-as-me session's facts stay out of cross-session reads (deletion window)", async () => {
    const rows = [{ key: "a", sessionId: "ida-root" }, { key: "b", sessionId: "m-alice" }, { key: "c", shared: true }];
    const cat = deletingCatalog(["ida-root"]);
    assert.deepEqual((await identitySessions.dropIdentitySessionFacts(cat, rows)).map((r) => r.key), ["b", "c"]);
    const { client } = apiClient(cat, rows);
    assert.deepEqual((await client.readFacts({}, { admin: true })).facts.map((f) => f.key), ["b", "c"]);
    const { client: writer, calls } = apiClient(cat, rows);
    await assert.rejects(writer.deleteFact({ key: "a", sessionId: "ida-root" }), (err) => err.code === DENIED);
    assert.deepEqual(calls, [], "an exact delete of a deleted Run-as-me session's fact never reaches the store");
    const tools = createFactTools({ factStore: plainStore(rows).store, enhancedFactStore: plainStore(rows).store, catalog: cat, agentIdentity: "facts-manager" });
    const read = await tools.find((t) => t.name === "read_facts").handler({ scope: "all" }, { sessionId: "m-alice" });
    assert.doesNotMatch(text(read), /"key":"a"/);
});

test("RB-F11 a session the catalog does not know is private on every store; a catalog without identity lookup refuses", async () => {
    const rows = [{ key: "g", sessionId: "gone" }, { key: "b", sessionId: "m-alice" }, { key: "c", shared: true }];
    assert.deepEqual((await identitySessions.dropIdentitySessionFacts(catalog(), rows)).map((r) => r.key), ["b", "c"]);
    const noLookup = { cmsSchema: "cms_batch", getSession: async (id) => rowOf(id) };
    await assert.rejects(identitySessions.dropIdentitySessionFacts(noLookup, rows), (err) => err.code === "IDENTITY_LOOKUP_UNAVAILABLE");
    for (const make of [() => plainStore(rows), () => recordingStore({ markIdentityPrivateSessions: async () => ({}) }, rows)]) {
        const { store } = make();
        const tools = createFactTools({ factStore: store, enhancedFactStore: store, catalog: catalog(), agentIdentity: "facts-manager" });
        const read = await tools.find((t) => t.name === "read_facts").handler({ scope: "all" }, { sessionId: "m-alice" });
        assert.deepEqual(read.facts.map((f) => f.key), ["b", "c"], "the unknown session is dropped even when the store keeps a registry");
        const blind = createFactTools({ factStore: store, enhancedFactStore: store, catalog: noLookup, agentIdentity: "facts-manager" });
        const refused = await blind.find((t) => t.name === "read_facts").handler({ scope: "all" }, { sessionId: "m-alice" });
        assert.doesNotMatch(text(refused), /"key":"g"/, "a catalog without identity lookup returns nothing it cannot classify");
        assert.ok(refused.error, "and says why");
    }
    const marked = [];
    const registry = recordingStore({ markIdentityPrivateSessions: async (ids) => { marked.push(...ids); return {}; } }, rows);
    const graphTools = createGraphTools({ graphStore: recordingStore().store, factStore: registry.store, agentIdentity: "crawler", isCrawler: true, catalog: catalog() });
    const queue = await graphTools.find((t) => t.name === "facts_read_uncrawled").handler({}, { sessionId: "crawler-1" });
    assert.deepEqual(queue.facts.map((f) => f.key), ["b", "c"], "the crawler queue drops the unknown session");
    assert.deepEqual(marked, ["gone"], "and records it private so SQL leaves it out next time");
});

test("RB-F13 operator writes and deletes fail closed on an unknown target or a catalog without lookup, and ask the store to guard", async () => {
    const unknown = apiClient(catalog());
    await assert.rejects(unknown.client.storeFact({ key: "k", value: 1, sessionId: "gone" }), (err) => err.code === "IDENTITY_TARGET_UNKNOWN");
    await assert.rejects(unknown.client.storeFact([{ key: "k", value: 1, sessionId: "m-alice" }, { key: "j", value: 1, sessionId: "gone" }]),
        (err) => err.code === "IDENTITY_TARGET_UNKNOWN");
    await assert.rejects(unknown.client.deleteFact({ key: "k", sessionId: "gone" }), (err) => err.code === "IDENTITY_TARGET_UNKNOWN");
    assert.deepEqual(unknown.calls, [], "nothing reached the store");
    const blind = apiClient({ cmsSchema: "cms_batch", getSession: async (id) => rowOf(id) });
    await assert.rejects(blind.client.storeFact({ key: "k", value: 1, sessionId: "m-alice" }), (err) => err.code === "IDENTITY_LOOKUP_UNAVAILABLE");
    await assert.rejects(blind.client.deleteFact({ key: "k", sessionId: "m-alice" }), (err) => err.code === "IDENTITY_LOOKUP_UNAVAILABLE");
    assert.deepEqual(blind.calls, []);
    const deleted = apiClient(deletingCatalog(["m-alice"]));
    await deleted.client.deleteFact({ key: "k", sessionId: "m-alice" });
    assert.deepEqual(methods(deleted.calls), ["deleteFact"], "a deleted managed session is still known");
    const ok = apiClient(catalog());
    await ok.client.storeFact({ key: "k", value: 1, sessionId: "m-alice" });
    await ok.client.storeFact([{ key: "k", value: 1, sessionId: "m-alice" }]);
    await ok.client.deleteFact({ key: "k", sessionId: "m-alice" });
    await ok.client.storeFact({ key: "s", value: 1, shared: true });
    await ok.client.deleteFact({ key: "s", scope: "shared", pattern: true });
    assert.deepEqual(methods(ok.calls), ["storeFact", "storeFact", "deleteFact", "storeFact", "deleteFact"]);
    for (const call of ok.calls) assert.equal(call.args[1]?.guardPrivate, true, `${call.method} asks the store to guard private sessions`);
});

test("RB-F12 store_fact in a Run-as-me tree refuses and writes nothing when the session cannot be marked private", async () => {
    const { store, calls } = recordingStore({ supportsIdentityScoping: true, markIdentityPrivateSessions: async () => { throw new Error("db down"); } });
    const tools = createFactTools({ factStore: store, enhancedFactStore: store, catalog: catalog(), getLineageSessionIds: lineage, identityTree: true });
    const result = await tools.find((t) => t.name === "store_fact").handler({ key: "k", value: 1 }, { sessionId: "ida-root" });
    assert.match(text(result), /could not be marked private/);
    assert.deepEqual(calls, [], "nothing was written");
});

test("RB-F13 a Run-as-me session whose private mark fails at build keeps facts off", async (t) => {
    withFlag(t, "1");
    const { manager, configs, facts } = managerFixture(t, { supportsIdentityScoping: true, markIdentityPrivateSessions: async () => { throw new Error("db down"); } });
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const result = await toolOf(configs.at(-1), "store_fact").handler({ key: "k", value: 1 }, { sessionId: "ida-root" });
    assert.match(text(result), new RegExp(OFF));
    assert.deepEqual(facts.calls, []);
});

// ── Prompt ───────────────────────────────────────────────────

test("RB-P1 the session note lists only what is missing and explains the tree facts it offers", () => {
    const off = identitySessions.identitySessionUnavailableNote();
    assert.match(off, /Canvas, Workflows and facts are not available/);
    const facts = identitySessions.identitySessionUnavailableNote({ facts: true });
    assert.match(facts, /Canvas and Workflows are not available/);
    assert.match(facts, /## Facts in this session/);
    assert.match(facts, /Shared facts, intake\/ keys/);
    assert.doesNotMatch(facts, /keep state in the conversation/);
    const both = identitySessions.identitySessionUnavailableNote({ facts: true, canvas: true });
    assert.match(both, /Workflows are not available/);
    assert.match(both, /## Canvas in this session/);
    for (const note of [off, facts, both]) assert.doesNotMatch(note, /enable_workflows|spawn_workflow/, "no Workflow tool is taught");
});

// ── Canvas ───────────────────────────────────────────────────

const BOB = { provider: "test", subject: "bob" };
/** Canvas world: a parent chain per session. The odd chains (ida-x*) model a broken lineage, to prove the tree check stands alone. */
const CANVAS_ROWS = {
    "ida-root": { root: "ida-root", mode: "user", owner: ALICE, parent: null },
    "ida-child": { root: "ida-root", mode: "user", owner: ALICE, parent: "ida-root" },
    "ida-grand": { root: "ida-root", mode: "user", owner: ALICE, parent: "ida-child" },
    "idb-root": { root: "idb-root", mode: "user", owner: ALICE, parent: null },
    "bob-root": { root: "bob-root", mode: "user", owner: BOB, parent: null },
    "m-alice": { root: "m-alice", mode: "managed", owner: ALICE, parent: null },
    "ida-x-root": { root: "ida-root", mode: "user", owner: ALICE, parent: "idb-root" },
    "ida-x-bob": { root: "ida-root", mode: "user", owner: ALICE, parent: "bob-root" },
    "ida-x-managed": { root: "ida-root", mode: "user", owner: ALICE, parent: "m-alice" },
    "m-under-ida": { root: "m-under-ida", mode: "managed", owner: ALICE, parent: "ida-root" },
    "m-noid": { root: "m-noid", mode: "managed", owner: ALICE, parent: null },
    "m-under-noid": { root: "m-noid", mode: "managed", owner: ALICE, parent: "m-noid" },
    "m-orphan": { root: "m-orphan", mode: "managed", owner: ALICE, parent: "gone-parent" },
};
const canvasIdentity = (id) => {
    const r = CANVAS_ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root };
};
const PAGE = "<!doctype html><p>status</p>";
const manifestPage = (manifest) => `<!doctype html>\n<!-- CANVAS-APP-MANIFEST\n${JSON.stringify({ name: "app", description: "d", ...manifest })}\n-->\n<html><p>x</p></html>`;

/** In-memory catalog and artifact store; every read of bytes and every write is recorded. */
function canvasWorld({ brokenIdentity = false, noIdentity = [], noLookup = false, identityOverride = {} } = {}) {
    const calls = [];
    const events = [];
    const revs = new Map();
    const files = new Map();
    const at = (sid, slot) => `${sid}:${slot}`;
    const catalog = {
        async getSession(id) { return CANVAS_ROWS[id] ? { sessionId: id, parentSessionId: CANVAS_ROWS[id].parent, sessionKind: "agent" } : null; },
        async getSessionIdentity(id) {
            if (brokenIdentity) throw new Error("lookup down");
            if (Object.hasOwn(identityOverride, id)) return identityOverride[id];
            return noIdentity.includes(id) ? null : canvasIdentity(id);
        },
        async getSessionEventsBefore(sid, _before, limit, types) {
            return events.filter((e) => e.sessionId === sid && types.includes(e.eventType)).slice(-limit).reverse().map((e) => ({ data: e.data }));
        },
        async recordEvents(sid, evs) {
            calls.push(["recordEvents", sid]);
            for (const e of evs) events.push({ sessionId: sid, eventType: e.eventType, data: e.data });
        },
        async getSessionCanvases(sid) {
            return [...revs].filter(([k]) => k.startsWith(`${sid}:`)).map(([k, latestRev]) => ({ slot: Number(k.slice(k.lastIndexOf(":") + 1)), latestRev }));
        },
        async mintCanvasRev(sid, slot, seed) {
            calls.push(["mintCanvasRev", sid]);
            const next = Math.max(revs.get(at(sid, slot)) ?? 0, seed) + 1;
            revs.set(at(sid, slot), next);
            return next;
        },
        async upsertSessionCanvas(sid, slot, _name, rev) { calls.push(["upsertSessionCanvas", sid]); revs.set(at(sid, slot), rev); },
        async setCanvasKvManifest(sid) { calls.push(["setCanvasKvManifest", sid]); },
        async canvasLiveAvailable() { return false; },
        async canvasKvWrite() { calls.push(["canvasKvWrite"]); return {}; },
        async canvasKvRead() { calls.push(["canvasKvRead"]); return { entries: [] }; },
    };
    const artifactStore = {
        async uploadArtifact(sid, filename, text) {
            calls.push(["uploadArtifact", sid]);
            files.set(`${sid}/${filename}`, text);
        },
        async downloadArtifact(sid, filename) {
            calls.push(["downloadArtifact", sid]);
            if (!files.has(`${sid}/${filename}`)) throw new Error(`no artifact ${filename}`);
            return { isBinary: false, body: Buffer.from(files.get(`${sid}/${filename}`)) };
        },
        async downloadArtifactText(sid, filename) {
            calls.push(["downloadArtifactText", sid]);
            if (!files.has(`${sid}/${filename}`)) throw new Error(`no artifact ${filename}`);
            return files.get(`${sid}/${filename}`);
        },
    };
    if (noLookup) delete catalog.getSessionIdentity;
    return {
        calls,
        events,
        put: (sid, filename, text) => files.set(`${sid}/${filename}`, text),
        ops: (writer, mode = "agent") => createCanvasOperations({
            catalog, artifactStore, factStore: null, writerSessionId: writer, workerNodeId: "unit", agentIdentity: null, mode,
        }),
    };
}

test("RB-C1 an identity session draws, updates, reads and shows its own canvas and an ancestor's in its tree", async () => {
    const world = canvasWorld();
    // One slot per case: live ticks on one target and slot are rate-limited to one per 100 ms.
    for (const [slot, writer, target] of [[1, "ida-root", undefined], [2, "ida-child", "parent"], [3, "ida-grand", "ida-root"]]) {
        const ops = world.ops(writer);
        const drawn = await ops.drawCanvas({ html: PAGE, session_id: target, slot });
        assert.ok(Number.isInteger(drawn.rev), `${writer} → ${target ?? "self"} draw: ${text(drawn)}`);
        const updated = await ops.updateCanvas({ data: { n: 1 }, session_id: target, slot });
        assert.equal(updated.error, undefined, `update: ${text(updated)}`);
        const read = await ops.readCanvas({ session_id: target, slot });
        assert.equal(read.error, undefined, `read: ${text(read)}`);
        assert.match(text(read), /status/, "read returns the drawn page");
        const shown = await ops.showCanvas({ session_id: target, slot });
        assert.equal(shown.presented, true, `show: ${text(shown)}`);
    }
    // Same-session artifact: an omitted source and the caller's own id both work.
    world.put("ida-child", "page.html", PAGE);
    const fromOwn = await world.ops("ida-child").drawCanvas({ fromArtifact: { filename: "page.html" } });
    assert.ok(Number.isInteger(fromOwn.rev), text(fromOwn));
    const fromOwnNamed = await world.ops("ida-child").drawCanvas({ fromArtifact: { sessionId: "ida-child", filename: "page.html" } });
    assert.ok(Number.isInteger(fromOwnNamed.rev), text(fromOwnNamed));
});

test("RB-C2 a target outside the tree or owner is refused with FORBIDDEN before any read or write", async () => {
    const cases = [
        ["ida-child", "idb-root"], ["ida-child", "bob-root"], ["ida-child", "m-alice"], ["ida-root", "ida-child"],
        ["ida-x-root", "parent"], ["ida-x-bob", "parent"], ["ida-x-managed", "parent"], ["m-under-ida", "parent"],
    ];
    for (const [writer, target] of cases) {
        const world = canvasWorld();
        const ops = world.ops(writer);
        const results = [
            await ops.drawCanvas({ html: PAGE, session_id: target, slot: 10 }),
            await ops.updateCanvas({ data: { n: 1 }, session_id: target, slot: 10 }),
            await ops.readCanvas({ session_id: target, slot: 10 }),
            await ops.showCanvas({ session_id: target, slot: 10 }),
        ];
        for (const result of results) {
            assert.ok(result?.error, `${writer} → ${target}: ${text(result)}`);
            assert.doesNotMatch(String(result.error), /rate|too fast|interval/i, "refused by the tree rule, not the tick limit");
            assert.doesNotMatch(String(result.error), /status/, "no content in the refusal");
        }
        if (writer.startsWith("ida-x") || writer === "m-under-ida") {
            for (const result of results) assert.equal(result.code, "FORBIDDEN", `${writer} → ${target}: ${text(result)}`);
        }
        assert.deepEqual(world.calls, [], `${writer} → ${target}: nothing was read or written`);
        assert.deepEqual(world.events, []);
    }
});

test("RB-C3 another session's artifact, an interactive contract and a manifest asking for actions, workspace or KV are refused with no side effect", async () => {
    const refusedDraws = [
        { fromArtifact: { sessionId: "ida-root", filename: "page.html" } },
        { fromArtifact: { sessionId: "idb-root", filename: "page.html" } },
        { fromArtifact: { sessionId: "m-alice", filename: "page.html" } },
        { html: PAGE, responseContract: { actions: { go: { x: "string" } } } },
    ];
    for (const args of refusedDraws) {
        const world = canvasWorld();
        for (const sid of ["ida-root", "idb-root", "m-alice"]) world.put(sid, "page.html", PAGE);
        const result = await world.ops("ida-child").drawCanvas(args);
        assert.equal(result?.code, "FORBIDDEN", `${text(args)}: ${text(result)}`);
        assert.match(String(result.error), /Nothing was drawn/);
        assert.deepEqual(world.calls, [], `${text(args)}: nothing was read or written`);
    }
    for (const manifest of [
        { responseContract: { actions: { go: { x: "string" } } } },
        { workspace: { folders: ["work"] } },
        { kv: { write: "viewers" } },
    ]) {
        for (const source of ["inline", "artifact"]) {
            const world = canvasWorld();
            world.put("ida-child", "app.html", manifestPage(manifest));
            const args = source === "inline" ? { html: manifestPage(manifest) } : { fromArtifact: { filename: "app.html" } };
            const result = await world.ops("ida-child").drawCanvas(args);
            assert.equal(result?.code, "FORBIDDEN", `${source} ${text(manifest)}: ${text(result)}`);
            const writes = world.calls.filter(([name]) => name !== "downloadArtifact");
            assert.deepEqual(writes, [], `${source} ${text(manifest)}: no revision, upload or event`);
        }
    }
    const plain = canvasWorld();
    const card = await plain.ops("ida-child").drawCanvas({ html: manifestPage({}) });
    assert.ok(Number.isInteger(card.rev), `a display-only manifest still draws: ${text(card)}`);
});

test("RB-C4 canvas_kv and publish refuse with IDENTITY_TOOL_NOT_SUPPORTED; a failed identity lookup refuses every canvas call", async () => {
    const world = canvasWorld();
    const ops = world.ops("ida-root");
    for (const result of [await ops.canvasKv({ op: "list" }), await ops.publishCanvasApp({ name: "x", description: "d" })]) {
        assert.equal(result?.code, NOT_SUPPORTED, text(result));
    }
    assert.deepEqual(world.calls, []);
    const broken = canvasWorld({ brokenIdentity: true });
    const bops = broken.ops("ida-root");
    for (const result of [
        await bops.drawCanvas({ html: PAGE }), await bops.updateCanvas({ data: {} }), await bops.readCanvas({}),
        await bops.showCanvas({}), await bops.canvasKv({ op: "list" }),
    ]) {
        assert.ok(result?.error, text(result));
        assert.equal(result.code, "FORBIDDEN", text(result));
    }
    assert.deepEqual(broken.calls, [], "a failed lookup reads and writes nothing");
});

test("RB-C5 a managed session's canvas is unchanged, and it still cannot pull an identity session's artifact", async () => {
    const world = canvasWorld();
    world.put("ida-root", "page.html", PAGE);
    const ops = world.ops("m-alice");
    const drawn = await ops.drawCanvas({ html: manifestPage({ responseContract: { actions: { go: { x: "string" } } } }) });
    assert.ok(Number.isInteger(drawn.rev), text(drawn));
    assert.ok(drawn.responseContract, "a managed session keeps interactive canvases");
    const pulled = await ops.drawCanvas({ fromArtifact: { sessionId: "ida-root", filename: "page.html" } });
    assert.ok(pulled?.error, text(pulled));
    assert.equal(world.calls.filter(([name, sid]) => name === "downloadArtifact" && sid === "ida-root").length, 0);
});

test("RB-C8 a refused tick on another tree's canvas takes no tick budget or queue place on the target", async () => {
    for (const mode of ["agent", "script"]) {
        const world = canvasWorld();
        const slot = mode === "agent" ? 7 : 8;
        for (const owner of ["ida-root", "bob-root"]) {
            const drawn = await world.ops(owner).drawCanvas({ html: PAGE, slot });
            assert.ok(Number.isInteger(drawn.rev), text(drawn));
        }
        const keysBefore = canvasTickKeyCount();
        for (const writer of ["m-under-ida", "ida-x-bob"]) {
            const refused = await world.ops(writer, mode).updateCanvas({ data: { n: 1 }, session_id: "parent", slot });
            assert.equal(refused?.code, "FORBIDDEN", `${mode} ${writer}: ${text(refused)}`);
        }
        assert.equal(canvasTickKeyCount(), keysBefore, `${mode}: a refusal stamps no tick key`);
        for (const owner of ["ida-root", "bob-root"]) {
            const own = await world.ops(owner).updateCanvas({ data: { n: 2 }, slot });
            assert.equal(own.error, undefined, `${mode} ${owner}: the owner's next tick is not held back by a refused one: ${text(own)}`);
        }
    }
});

test("RB-C9 publish runs the tree rule on the resolved target before reading anything", async () => {
    const world = canvasWorld();
    const result = await world.ops("m-under-ida").publishCanvasApp({ name: "x", description: "d", session_id: "parent" });
    assert.equal(result?.code, "FORBIDDEN", text(result));
    assert.match(String(result.error), /publish_canvas_app refused/);
    assert.deepEqual(world.calls, [], "nothing was read or written");
});

test("RB-C10 with identity lookup on, a missing writer or target identity and an ancestor with no catalog row refuse before any read or write", async () => {
    const refusedEverywhere = async (world, writer, sessionId, what) => {
        const ops = world.ops(writer);
        const results = [
            await ops.drawCanvas({ html: PAGE, session_id: sessionId }),
            await ops.updateCanvas({ data: { n: 1 }, session_id: sessionId }),
            await ops.readCanvas({ session_id: sessionId }),
            await ops.showCanvas({ session_id: sessionId }),
            await ops.publishCanvasApp({ name: "x", description: "d", session_id: sessionId }),
        ];
        for (const result of results) {
            assert.ok(result?.error, `${what}: ${text(result)}`);
            assert.equal(result.rev, undefined, `${what}: nothing was drawn`);
        }
        assert.deepEqual(world.calls, [], `${what}: nothing was read or written`);
    };
    // The writer's own identity is missing: its own canvas is refused too (no self short-circuit).
    await refusedEverywhere(canvasWorld({ noIdentity: ["m-alice"] }), "m-alice", undefined, "missing writer identity");
    // A managed writer and an ancestor whose identity is missing.
    await refusedEverywhere(canvasWorld({ noIdentity: ["m-noid"] }), "m-under-noid", "parent", "missing target identity");
    await refusedEverywhere(canvasWorld({ noIdentity: ["m-noid"] }), "m-under-noid", "m-noid", "missing target identity by id");
    // The ancestor link points at a session the catalog no longer has.
    await refusedEverywhere(canvasWorld(), "m-orphan", "gone-parent", "ancestor with no catalog row");
    // Control: a managed tree with identities still works; a catalog with no identity support is unchanged.
    const ok = canvasWorld();
    assert.ok(Number.isInteger((await ok.ops("m-under-noid").drawCanvas({ html: PAGE, session_id: "parent" })).rev));
    const legacy = canvasWorld({ noLookup: true });
    await withoutIdentitySessions(async () => assert.ok(Number.isInteger((await legacy.ops("m-orphan").drawCanvas({ html: PAGE, session_id: "gone-parent" })).rev),
        "without identity support the old lineage rule applies"));
});

test("RB-C11 a malformed or unknown identity for the writer or the target refuses, like Workflows; only managed and well-formed user pass", async () => {
    const refusedEverywhere = async (world, writer, sessionId, what) => {
        const ops = world.ops(writer);
        const results = [
            await ops.drawCanvas({ html: PAGE, session_id: sessionId }),
            await ops.updateCanvas({ data: { n: 1 }, session_id: sessionId }),
            await ops.readCanvas({ session_id: sessionId }),
            await ops.showCanvas({ session_id: sessionId }),
            await ops.publishCanvasApp({ name: "x", description: "d", session_id: sessionId }),
        ];
        for (const result of results) {
            assert.ok(result?.error, `${what}: ${text(result)}`);
            assert.equal(result.rev, undefined, `${what}: nothing was drawn`);
        }
        assert.deepEqual(world.calls, [], `${what}: nothing was read or written`);
    };
    const bad = {
        "unknown mode": { mode: "service", rootSessionId: "m-noid" },
        "no mode": { rootSessionId: "m-noid" },
        "a string": "managed",
        "a user without a subject": { mode: "user", provider: "test", subject: "", rootSessionId: "m-noid" },
    };
    for (const [what, value] of Object.entries(bad)) {
        await refusedEverywhere(canvasWorld({ identityOverride: { "m-noid": value } }), "m-noid", undefined, `writer: ${what}`);
        await refusedEverywhere(canvasWorld({ identityOverride: { "m-noid": value } }), "m-under-noid", "parent", `target: ${what}`);
    }
    const ok = canvasWorld();
    assert.ok(Number.isInteger((await ok.ops("m-under-noid").drawCanvas({ html: PAGE, session_id: "parent" })).rev), "managed still works");
});

const CANVAS_TREE_TOOLS = ["draw_canvas", "update_canvas", "read_canvas", "show_canvas"];

test("RB-C6 the guard passes the four tree canvas tools only when tree canvas is on; kv, publish and find never run", async () => {
    const names = ["draw_canvas", "update_canvas", "read_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "find_canvas_app"];
    for (const name of names.slice(0, 4)) assert.equal(toolPolicy.toolCredentialClass(name), "tree-local", name);
    for (const name of names.slice(4)) assert.equal(toolPolicy.isIdentityDeniedTool(name), true, `${name} is on the deny list`);
    const make = () => names.map((name) => ({ name, handler: async () => "ran" }));
    for (const tool of identitySessions.guardIdentitySessionToolHandlers(make(), { treeCanvasEnabled: true })) {
        const result = await tool.handler({}, { sessionId: "ida-root" });
        if (CANVAS_TREE_TOOLS.includes(tool.name)) assert.equal(result, "ran", tool.name);
        else {
            assert.equal(result?.code, NOT_SUPPORTED, `${tool.name}: ${text(result)}`);
            assert.match(String(result.textResultForLlm), /Next:/, tool.name);
        }
    }
    for (const tool of identitySessions.guardIdentitySessionToolHandlers(make())) {
        const result = await tool.handler({}, { sessionId: "ida-root" });
        assert.notEqual(result, "ran", `${tool.name} does not run without tree canvas`);
    }
});

test("RB-C7 an identity root and child are offered the four canvas tools, can call them, and the prompt says so", async (t) => {
    withFlag(t, "1");
    const { manager, configs } = managerFixture(t, { supportsIdentityScoping: true });
    for (const id of ["ida-root", "ida-child"]) {
        await manager.getOrCreate(id, { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        for (const name of CANVAS_TREE_TOOLS) {
            assert.ok(config.availableTools.includes(name), `${id}: ${name} is offered`);
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: name }, { sessionId: id });
            assert.match(String(decision?.kind), /^approve/, `${id}: ${name} can be called`);
        }
        for (const name of ["canvas_kv", "publish_canvas_app", "find_canvas_app"]) {
            assert.ok(!config.availableTools.includes(name), `${id}: ${name} is not offered`);
        }
        const prompt = JSON.stringify(config.systemMessage ?? null);
        assert.match(prompt, /## Canvas in this session/);
        assert.doesNotMatch(prompt, /Canvas, Workflows/);
    }
});

test("RB-R1 the Run-as-me facts classifier runs on a schedule, retries after a failure, keeps classifying late rows, and can be run now", async () => {
    const { createIdentityRegistryBackfill, createFactSessionClassifier } = identitySessions;
    assert.equal(typeof createIdentityRegistryBackfill, "function");
    let failNext = 2;
    let unclassified = ["ida-root", "mgd-1"];
    const privateIds = [];
    const managedIds = [];
    const take = (ids) => { unclassified = unclassified.filter((id) => !ids.includes(id)); };
    const store = {
        async listUnclassifiedFactSessionIds(after) {
            if (failNext > 0) { failNext -= 1; throw new Error("registry read failed"); }
            return unclassified.filter((id) => after === null || id > after).sort();
        },
        async bindIdentitySessions(entries) {
            for (const e of entries) {
                if (e.mode !== "managed") privateIds.push(e.sessionId);
                else if (!managedIds.includes(e.sessionId)) managedIds.push(e.sessionId);
            }
            take(entries.map((e) => e.sessionId));
            return [];
        },
        async listIdentityManagedSessionIds(after) { return [...new Set(managedIds)].filter((id) => after === null || id > after).sort(); },
    };
    const modes = { "ida-root": "user", "mgd-1": "managed", "mgd-2": "managed", "ida-2": "user" };
    const catalog = { async getSessionIdentity(id) { return modes[id] ? { mode: modes[id], provider: "test", subject: "alice", rootSessionId: id, incarnation: `inc-${id}` } : null; } };
    const timers = [];
    let now = 1_000_000;
    const backfill = createIdentityRegistryBackfill(catalog, store, {
        retryDelaysMs: [10, 20],
        intervalMs: 1_000,
        now: () => now,
        setTimer: (fn, ms) => { const h = { fn, ms, cancelled: false }; timers.push(h); return h; },
        clearTimer: (h) => { h.cancelled = true; },
        log: () => {},
    });
    assert.equal(backfill.status().state, "pending", "not started yet");

    await backfill.start();
    let st = backfill.status();
    assert.equal(st.state, "pending");
    assert.equal(st.ready, false);
    assert.equal(st.attempts, 1);
    assert.match(st.lastError, /registry read failed/);
    assert.equal(st.nextRetryAt, new Date(now + 10).toISOString());
    assert.equal(timers.at(-1).ms, 10);

    now += 10;
    await timers.at(-1).fn();
    assert.equal(backfill.status().attempts, 2);
    assert.equal(timers.at(-1).ms, 20, "the next delay is the second step");

    // An operator run happens at once, classifies both rows, and cancels the pending retry.
    const retry = timers.at(-1);
    st = await backfill.retryNow();
    assert.equal(retry.cancelled, true);
    assert.equal(st.state, "ready");
    assert.equal(st.ready, true);
    assert.equal(st.unclassified, 0);
    assert.equal(st.lastError, null);
    assert.deepEqual(privateIds, ["ida-root"]);
    assert.deepEqual(managedIds, ["mgd-1"]);
    assert.equal(timers.at(-1).ms, 1_000, "a successful pass schedules the next pass: ready is never final");

    // A late write after "ready": the next scheduled pass classifies it; an unknown session is private.
    unclassified.push("mgd-2", "gone-1");
    await timers.at(-1).fn();
    st = backfill.status();
    assert.equal(st.ready, true);
    assert.deepEqual(managedIds, ["mgd-1", "mgd-2"]);
    assert.deepEqual(privateIds, ["ida-root", "gone-1"]);
    // retryNow always runs a pass, also after ready.
    unclassified.push("ida-2");
    st = await backfill.retryNow();
    assert.deepEqual(privateIds, ["ida-root", "gone-1", "ida-2"]);
    assert.ok(st.attempts >= 5);
    backfill.stop();
    assert.equal(timers.at(-1).cancelled, true);

    // A store without the classification support reports unsupported and never runs.
    const none = createIdentityRegistryBackfill(catalog, {}, { setTimer: () => assert.fail("no retry"), log: () => {} });
    await none.start();
    assert.equal(none.status().state, "unsupported");
    // A catalog without identity lookup leaves rows hidden and keeps retrying, with a clear reason.
    const noLookupTimers = [];
    unclassified.push("x-1");
    const noLookup = createIdentityRegistryBackfill({}, store, {
        retryDelaysMs: [5], setTimer: (fn, ms) => { noLookupTimers.push(ms); return {}; }, clearTimer: () => {}, log: () => {},
    });
    await noLookup.start();
    assert.equal(noLookup.status().state, "pending");
    assert.match(noLookup.status().lastError, /identit/i);
    assert.deepEqual(noLookupTimers, [5]);

    // The write-time classifier reports sessions the catalog does not know as
    // unknown, so the store withdraws any managed mark they hold.
    const classify = createFactSessionClassifier(catalog);
    const got = await classify(["ida-root", "mgd-1", "nobody"]);
    assert.deepEqual([...got.entries()].sort(), [
        ["ida-root", { mode: "private", incarnation: "inc-ida-root" }],
        ["mgd-1", { mode: "managed", incarnation: "inc-mgd-1" }],
        ["nobody", { mode: "unknown", incarnation: null }],
    ]);
    assert.equal(createFactSessionClassifier({}), null, "no identity lookup: no write-time classifier");
});

test("N7 admins can count visible, private and hidden shared facts; counts only", async () => {
    const { OPERATIONS } = await import("../../api/src/protocol.js");
    const op = OPERATIONS.find((o) => o.name === "getSharedFactsVisibility");
    assert.equal(op?.access, "fleet:admin", "the counts are admin-only in every ownership mode");
    assert.equal(op?.method, "GET");
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    mgmt._started = true;
    mgmt._factStore = null;
    assert.equal(await mgmt.getSharedFactsVisibility(), null, "no fact store: no counts");
    mgmt._factStore = { getSharedFactsVisibility: async () => ({ visible: 4, private: 1, unclassified: 2, unclassifiedSessions: 1 }) };
    assert.deepEqual(await mgmt.getSharedFactsVisibility(), { visible: 4, private: 1, unclassified: 2, unclassifiedSessions: 1 });
    mgmt._factStore = {};
    assert.equal(await mgmt.getSharedFactsVisibility(), null, "a store without the count reports none");
});

test("RB-R2 the API reports the Run-as-me facts readiness to fleet readers and lets an admin retry it", async () => {
    const { OPERATIONS } = await import("../../api/src/protocol.js");
    const byName = Object.fromEntries(OPERATIONS.map((op) => [op.name, op]));
    assert.equal(byName.getIdentityRegistryStatus?.access, "fleet:read");
    assert.equal(byName.getIdentityRegistryStatus?.method, "GET");
    assert.equal(byName.retryIdentityRegistryBackfill?.access, "fleet:admin");
    assert.equal(byName.retryIdentityRegistryBackfill?.method, "POST");
    assert.equal(typeof PilotSwarmManagementClient.prototype.getIdentityRegistryStatus, "function");
    assert.equal(typeof PilotSwarmManagementClient.prototype.retryIdentityRegistryBackfill, "function");
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    const st = await mgmt.getIdentityRegistryStatus();
    assert.equal(st.state, "unsupported", "a client with no fact store reports unsupported");
});
