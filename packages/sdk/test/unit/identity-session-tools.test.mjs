/**
 * Identity sessions — agent tool channels (failing-first).
 *
 * An identity session (identity_mode='user') can only be reached from its own
 * spawn tree. Every tool that takes a foreign session id must refuse a target
 * in another tree when either side is an identity session
 * (checkSessionInteraction, packages/sdk/src/identity-sessions.ts).
 *
 * Tools that read another session take a `catalog` (with getSessionIdentity /
 * getSessionIdentities) so they can run the tree check.
 *
 * Run: node --test test/unit/identity-session-tools.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
    IDENTITY_SESSION_DENIED,
    IDENTITY_SESSIONS_DISABLED,
    IdentitySessionError,
    identitySessionsEnabled,
    checkSessionInteraction,
    filterIdentityVisibleSessions,
} from "../../dist/index.js";
import { sendInternalSessionMessage, replyInternalSessionMessage, resetSessionMessageRateLimitsForTests } from "../../dist/session-messages.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { createCanvasOperations } from "../../dist/canvas-operations.js";
import { createInspectTools } from "../../dist/inspect-tools.js";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../dist/user-session-settings.js";
import { useRunAsMeRegistry, withIdentityRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

// These cases cover the isolated interaction setting; the unconfigured default is open.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: "isolated" }));

// Trees: alice's identity tree (ida-root > ida-child), bob's identity root,
// a managed tree (m-root > m-child), an unrelated managed root, and alice's
// own cluster-identity (managed) root.
const ROWS = {
    "ida-root": { parent: null, root: "ida-root", mode: "user", provider: "dev", subject: "alice" },
    "ida-child": { parent: "ida-root", root: "ida-root", mode: "user", provider: "dev", subject: "alice" },
    "idb-root": { parent: null, root: "idb-root", mode: "user", provider: "dev", subject: "bob" },
    "m-root": { parent: null, root: "m-root", mode: "default", provider: null, subject: null },
    "m-child": { parent: "m-root", root: "m-root", mode: "default", provider: null, subject: null },
    "m-other": { parent: null, root: "m-other", mode: "default", provider: null, subject: null },
    "m-alice": { parent: null, root: "m-alice", mode: "default", provider: "dev", subject: "alice" },
};

// Each row names the identity its mode stood for, with that identity's built-in provider pin.
const PIN = { user: "owner-token-broker", default: "ambient" };
const identityOf = (id) => {
    const r = ROWS[id];
    return r ? { mode: r.mode, provider: r.provider, subject: r.subject, rootSessionId: r.root, identity: r.mode, binding: PIN[r.mode] } : null;
};

function fakeCatalog() {
    const calls = [];
    return {
        calls,
        async getSessionIdentity(id) { return identityOf(id); },
        async getSessionIdentities(ids) { return new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])); },
        async getSession(id) {
            const r = ROWS[id];
            if (!r) return null;
            return {
                sessionId: id, parentSessionId: r.parent, rootSessionId: r.root, state: "running", sessionKind: "agent",
                isSystem: false, agentId: null, owner: r.subject ? { provider: r.provider, subject: r.subject } : null,
                identityMode: r.mode, identityId: r.mode, identityBinding: PIN[r.mode],
            };
        },
        async getDescendantSessionIds(id) { return Object.keys(ROWS).filter((k) => ROWS[k].parent === id); },
        async getSessionAccess(id) {
            const r = ROWS[id];
            return r ? { rootSessionId: r.root, isSystem: false, visibility: "private", viewerIsOwner: false, owner: null, viewerShareAccess: null, identityMode: r.mode } : null;
        },
        async getSessionEventsBefore(id) { calls.push(["getSessionEventsBefore", id]); return []; },
        async getSessionEvents(id) { calls.push(["getSessionEvents", id]); return []; },
        async recordEvents(id) { calls.push(["recordEvents", id]); },
    };
}

function fakeBlobStore() {
    const calls = [];
    const meta = (sessionId, filename) => ({ sessionId, filename, sizeBytes: 5, contentType: "text/plain", sha256: "0".repeat(64), uploadedAt: new Date().toISOString(), pinned: false });
    return {
        calls,
        async downloadArtifact(s, f) { calls.push(["downloadArtifact", s, f]); return { body: Buffer.from("hello"), isBinary: false, contentType: "text/plain", sizeBytes: 5 }; },
        async downloadArtifactText(s, f) { calls.push(["downloadArtifactText", s, f]); return "hello"; },
        async statArtifact(s, f) { calls.push(["statArtifact", s, f]); return meta(s, f); },
        async listArtifacts(s) { calls.push(["listArtifacts", s]); return []; },
        async copyArtifact(fs, ff, ts, tf) { calls.push(["copyArtifact", fs, ff, ts, tf]); return meta(ts, tf); },
        async uploadArtifact(s, f) { calls.push(["uploadArtifact", s, f]); return meta(s, f); },
    };
}

async function outcome(fn) {
    try { return { value: await fn() }; } catch (error) { return { error }; }
}

/** Refused: a thrown IdentitySessionError, or a tool result naming the identity refusal. */
function assertRefused(o, what) {
    if (o.error) {
        assert.ok(o.error.code === IDENTITY_SESSION_DENIED || /identity session/i.test(String(o.error.message)),
            `${what}: unexpected error ${o.error.message}`);
        return;
    }
    let v = o.value;
    if (typeof v === "string") { try { v = JSON.parse(v); } catch { /* text */ } }
    const text = typeof v === "string" ? v : JSON.stringify(v);
    assert.match(text, /IDENTITY_SESSION|identity session/i, `${what} must be refused, got: ${String(text).slice(0, 200)}`);
}

const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));
const sessionIdsOf = (result) => (result?.facts ?? []).map((f) => f.sessionId ?? String(f.scopeKey || "").split(":")[1] ?? null);

test("K00 module surface: gate, error, legacy catalog doubles", async () => {
    assert.equal(IDENTITY_SESSION_DENIED, "IDENTITY_SESSION_DENIED");
    assert.equal(IDENTITY_SESSIONS_DISABLED, "IDENTITY_SESSIONS_DISABLED");
    assert.equal(withIdentityRegistry(false, () => identitySessionsEnabled({})), false);
    assert.equal(withIdentityRegistry(true, () => identitySessionsEnabled({ PILOTSWARM_IDENTITY_SESSIONS: "1" })), true);
    assert.equal(withIdentityRegistry(true, () => identitySessionsEnabled({ PILOTSWARM_IDENTITY_SESSIONS: "true" })), true);
    assert.equal(withIdentityRegistry(false, () => identitySessionsEnabled({ PILOTSWARM_IDENTITY_SESSIONS: "0" })), false);
    const err = new IdentitySessionError("x");
    assert.ok(err instanceof Error);
    assert.equal(err.code, IDENTITY_SESSION_DENIED);
    assert.equal(err.status, 403);
    // A catalog without getSessionIdentity (legacy doubles) is not refused.
    await checkSessionInteraction({}, "m-root", "ida-root");
    // Missing target: no refusal from this helper.
    await checkSessionInteraction(fakeCatalog(), "m-root", "nope");
    await assert.rejects(checkSessionInteraction(fakeCatalog(), "m-root", "ida-root"), { code: IDENTITY_SESSION_DENIED });
    await assert.rejects(checkSessionInteraction(fakeCatalog(), "ida-root", "idb-root"), { code: IDENTITY_SESSION_DENIED });
    await checkSessionInteraction(fakeCatalog(), "ida-child", "ida-root");
    await checkSessionInteraction(fakeCatalog(), "m-root", "m-other");
});

test("C01b RESUME-01 a catalog that cannot report identities gives no handle, whatever this process's identity setting", async () => {
    const legacy = {};
    const identityBearing = { getSession: async () => ({ sessionId: "s-1", identityMode: "user", identity: { provider: "entra", subject: "oid-a" } }) };
    const failingGetter = Object.defineProperty({}, "getSessionIdentity", { get() { throw new Error("skewed catalog"); } });
    const notCallable = { getSessionIdentity: "yes" };
    const managedOnly = { getSessionIdentity: async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }) };
    const resume = (catalog, access = null) => checkSessionInteraction(catalog, { access }, "s-1", { action: "Resume session" });
    try {
        for (const flag of [undefined, "0", "1"]) {
            useRunAsMeRegistry(flag === "1");
            // A process flag does not prove what the store holds: a missing, broken or unusable lookup refuses.
            for (const catalog of [legacy, identityBearing, failingGetter, notCallable]) {
                await assert.rejects(resume(catalog), { code: "IDENTITY_TRANSPORT_INCOMPATIBLE" }, String(flag));
                await assert.rejects(resume(catalog, undefined), { code: "IDENTITY_TRANSPORT_INCOMPATIBLE" }, String(flag));
                for (const access of [{ owner: { provider: "entra", subject: "oid-a" } }, { sessionId: "ida-child" }]) {
                    await assert.rejects(resume(catalog, access), { code: "IDENTITY_TRANSPORT_INCOMPATIBLE" }, String(flag));
                }
            }
            // Storage that establishes the target is managed (every built-in catalog, including one without the identity
            // columns) resumes as on main.
            await resume(managedOnly);
            // Workflow and explicit fail-closed checks stay strict.
            await assert.rejects(checkSessionInteraction(legacy, { access: null }, "s-1", { workflow: true }), { code: IDENTITY_SESSION_DENIED });
            await assert.rejects(checkSessionInteraction(legacy, { access: null }, "s-1", { failClosed: true }), { code: "IDENTITY_TRANSPORT_INCOMPATIBLE" });
        }
    } finally {
        useRunAsMeRegistry();
    }
});


test("K01 send_session_message to an identity session from another tree is refused", async () => {
    const enqueued = [];
    const runtime = {
        catalog: fakeCatalog(),
        duroxideClient: {
            async getStatus() { return { status: "Running" }; },
            async getInstanceInfo() { return { orchestrationVersion: "1.0.90" }; },
            async enqueueEvent(...args) { enqueued.push(args); },
        },
    };
    const msg = (from, to) => outcome(() => sendInternalSessionMessage(runtime, { fromSessionId: from, toSessionId: to, subject: "s", body: "b" }));
    resetSessionMessageRateLimitsForTests();
    assertRefused(await msg("m-root", "ida-root"), "managed -> identity");
    assertRefused(await msg("idb-root", "ida-child"), "identity -> other identity tree");
    assertRefused(await msg("ida-child", "m-other"), "identity -> managed outside tree");
    assert.equal(enqueued.length, 0, "nothing enqueued for refused messages");
    const same = await msg("ida-child", "ida-root");
    assert.ok(!same.error, `same identity tree is allowed: ${same.error?.message}`);
    const managed = await msg("m-root", "m-other");
    assert.ok(!managed.error, `managed -> managed unchanged: ${managed.error?.message}`);
    assert.equal(enqueued.length, 2);
});

test("K01b no session message or reply crosses between a Run-as-me tree and a cluster tree", async () => {
    const enqueued = [];
    const runtime = {
        catalog: fakeCatalog(),
        duroxideClient: {
            async getStatus() { return { status: "Running" }; },
            async getInstanceInfo() { return { orchestrationVersion: "1.0.90" }; },
            async enqueueEvent(...args) { enqueued.push(args); },
        },
    };
    const msg = (from, to) => outcome(() => sendInternalSessionMessage(runtime, { fromSessionId: from, toSessionId: to, subject: "s", body: "b" }));
    const reply = (from, to) => outcome(() => replyInternalSessionMessage(runtime, { requestId: "r1", fromSessionId: from, toSessionId: to, body: "b" }));
    resetSessionMessageRateLimitsForTests();
    // m-alice is alice's own cluster session: the same person still cannot bridge the two trees.
    assertRefused(await msg("ida-child", "m-alice"), "send identity child -> same person's managed root");
    assertRefused(await msg("m-alice", "ida-root"), "send same person's managed root -> identity root");
    assertRefused(await msg("m-child", "ida-child"), "send managed child -> identity child");
    assertRefused(await reply("ida-root", "m-alice"), "reply identity root -> same person's managed root");
    assertRefused(await reply("m-alice", "ida-child"), "reply same person's managed root -> identity child");
    assert.equal(enqueued.length, 0, "nothing enqueued for refused messages or replies");

    const allowed = [
        await msg("ida-child", "ida-root"), await msg("ida-root", "ida-child"),
        await reply("ida-child", "ida-root"), await reply("ida-root", "ida-child"),
        await msg("m-root", "m-other"), await msg("m-other", "m-root"),
        await reply("m-root", "m-other"), await reply("m-other", "m-root"),
    ];
    for (const o of allowed) assert.ok(!o.error, `in-tree / managed control must be allowed: ${o.error?.message}`);
    assert.equal(enqueued.length, allowed.length);
    const targets = enqueued.map(([orch]) => orch);
    assert.ok(!targets.includes("session-m-alice"), "nothing reached m-alice");
});

test("K02 list_sessions filter hides identity rows outside the caller's tree", () => {
    const rows = Object.keys(ROWS).map((id) => ({ sessionId: id, rootSessionId: ROWS[id].root, identityMode: ROWS[id].mode,
        identityId: ROWS[id].mode, identityBinding: PIN[ROWS[id].mode] }));
    const ids = (caller) => filterIdentityVisibleSessions(rows, caller).map((r) => r.sessionId).sort();
    // Managed caller: every identity row hidden.
    assert.deepEqual(ids(identityOf("m-root")), ["m-alice", "m-child", "m-other", "m-root"]);
    assert.deepEqual(ids(null), ["m-alice", "m-child", "m-other", "m-root"]);
    // Identity caller: only its own tree.
    assert.deepEqual(ids(identityOf("ida-child")), ["ida-child", "ida-root"]);
});

test("K03 read_artifact / list_artifacts on another tree's identity session are refused", async () => {
    const blob = fakeBlobStore();
    const tools = byName(createArtifactTools({ blobStore: blob, catalog: fakeCatalog() }));
    const ctx = { durableSessionId: "m-root" };
    assertRefused(await outcome(() => tools.read_artifact.handler({ sessionId: "ida-root", filename: "a.md" }, ctx)), "read_artifact");
    assertRefused(await outcome(() => tools.read_artifact.handler({ sessionId: "ida-root", filename: "a.md", metaOnly: true }, ctx)), "read_artifact metaOnly");
    assertRefused(await outcome(() => tools.list_artifacts.handler({ sessionId: "ida-root" }, ctx)), "list_artifacts");
    assertRefused(await outcome(() => tools.list_artifacts.handler({ sessionId: "m-other" }, { durableSessionId: "ida-child" })), "identity -> managed list");
    assert.deepEqual(blob.calls, [], "no store read for a refused target");
    const own = await outcome(() => tools.list_artifacts.handler({ sessionId: "ida-root" }, { durableSessionId: "ida-child" }));
    assert.ok(!own.error && !/identity session/i.test(String(own.value)), "same tree may list");
});

test("K04 write_artifact fromArtifact of another tree's identity session is refused", async () => {
    const blob = fakeBlobStore();
    const tools = byName(createArtifactTools({ blobStore: blob, catalog: fakeCatalog() }));
    const o = await outcome(() => tools.write_artifact.handler({ fromArtifact: { sessionId: "ida-root", filename: "a.md" } }, { durableSessionId: "m-root" }));
    assertRefused(o, "write_artifact fromArtifact");
    assert.equal(blob.calls.filter(([op]) => op === "copyArtifact").length, 0);
});

test("K05 bulk_store_facts from.session_id of another tree's identity session is refused", async () => {
    const blob = fakeBlobStore();
    const stored = [];
    const factStore = { async storeFact(i) { stored.push(i); return { stored: 0, facts: [] }; } };
    const tools = byName(createFactTools({ factStore, artifactStore: blob, catalog: fakeCatalog(), agentIdentity: "t" }));
    const o = await outcome(() => tools.bulk_store_facts.handler({ from: { filename: "facts.json", session_id: "ida-root" } }, { sessionId: "m-root" }));
    assertRefused(o, "bulk_store_facts from");
    assert.deepEqual(blob.calls, []);
    assert.deepEqual(stored, []);
});

function factWorld(agentIdentity, catalog = fakeCatalog()) {
    const facts = [
        { key: "k1", scopeKey: "session:ida-root:k1", sessionId: "ida-root", shared: false, value: 1 },
        { key: "k2", scopeKey: "session:m-other:k2", sessionId: "m-other", shared: false, value: 2 },
        { key: "k3", scopeKey: "shared:k3", sessionId: null, shared: true, value: 3 },
        { key: "k4", scopeKey: "session:idb-root:k4", sessionId: "idb-root", shared: false, value: 4 },
    ];
    const stored = [];
    const store = {
        capabilities: { search: true, semantic: false },
        async readFacts(q) { const f = q?.sessionId ? facts.filter((x) => x.sessionId === q.sessionId) : facts; return { count: f.length, facts: f }; },
        async storeFact(input) { const i = Array.isArray(input) ? input : [input]; stored.push(...i); return { stored: i.length, facts: i.map((x) => ({ key: x.key, shared: x.shared === true, stored: true })) }; },
        async searchFacts() { return { count: facts.length, mode: "lexical", facts: facts.map((f) => ({ ...f, score: 1 })) }; },
        async similarFacts() { return { count: 0, mode: "semantic", facts: [] }; },
        async configureEmbedder() {}, async startEmbedder() {}, async stopEmbedder() {}, async getEmbedderStatus() { return { running: false }; },
    };
    const tools = byName(createFactTools({ factStore: store, enhancedFactStore: store, catalog, agentIdentity, getLineageSessionIds: async () => [] }));
    return { tools, stored };
}

test("K06 read_facts scope=all / session_id never returns another tree's identity facts", async () => {
    const { tools } = factWorld("agent-tuner");
    const all = await tools.read_facts.handler({ scope: "all" }, { sessionId: "m-root" });
    const seen = sessionIdsOf(all);
    assert.ok(!seen.includes("ida-root") && !seen.includes("idb-root"), `identity facts leaked: ${seen}`);
    assert.ok(seen.includes("m-other"), "managed facts still readable by the tuner");
    const direct = await outcome(() => tools.read_facts.handler({ session_id: "ida-root" }, { sessionId: "m-root" }));
    if (!direct.error && !/identity session/i.test(JSON.stringify(direct.value))) {
        assert.ok(!sessionIdsOf(direct.value).includes("ida-root"), "session_id of a foreign identity session yields nothing");
    }
});

test("K07 facts_search results drop another tree's identity facts", async () => {
    const { tools } = factWorld("agent-tuner");
    assert.ok(tools.facts_search, "facts_search registered");
    const res = await tools.facts_search.handler({ query: "k", mode: "lexical" }, { sessionId: "m-root" });
    const seen = sessionIdsOf(res);
    assert.ok(!seen.includes("ida-root") && !seen.includes("idb-root"), `identity facts leaked: ${seen}`);
    // From alice's identity tree: her own facts stay, bob's are dropped.
    const fromA = sessionIdsOf(await tools.facts_search.handler({ query: "k", mode: "lexical" }, { sessionId: "ida-child" }));
    assert.ok(!fromA.includes("idb-root"), `other identity tree leaked: ${fromA}`);
});

test("K08 draw_canvas fromArtifact of another tree's identity session is refused", async () => {
    const blob = fakeBlobStore();
    const ops = createCanvasOperations({
        catalog: fakeCatalog(), artifactStore: blob, factStore: null, writerSessionId: "m-root",
        workerNodeId: "w1", agentIdentity: null, mode: "agent",
    });
    const o = await outcome(() => ops.drawCanvas({ fromArtifact: { sessionId: "ida-root", filename: "page.html" } }));
    assertRefused(o, "drawCanvas fromArtifact");
    assert.deepEqual(blob.calls.filter(([op]) => op === "downloadArtifact"), []);
});

test("K09 read_agent_events (tuner path) on an identity session outside the tree is refused", async () => {
    const catalog = fakeCatalog();
    const tools = byName(createInspectTools({
        catalog, agentIdentity: "agent-tuner",
        resolveViewer: () => ({ provider: "", subject: "", isAdmin: true, isSystemPrincipal: true }),
    }));
    const res = await tools.read_agent_events.handler({ agent_id: "ida-root" }, { sessionId: "m-root" });
    assert.ok(res?.error, "refused");
    assert.match(res.error, /identity|not found/i);
    assert.deepEqual(catalog.calls.filter(([op]) => op.startsWith("getSessionEvents")), [], "no events read");
});

test("K10 regression: parent->child stays allowed; managed messaging unaffected", async () => {
    // spawn_agent/message_agent act on direct children only (orchestration-level, closed on base); the tree check
    // they would hit must keep parent->child in one identity tree open.
    await checkSessionInteraction(fakeCatalog(), "ida-root", "ida-child");
    await checkSessionInteraction(fakeCatalog(), "m-root", "m-child");
    await assert.rejects(checkSessionInteraction(fakeCatalog(), "m-root", "ida-child"), { code: IDENTITY_SESSION_DENIED });
});

test("K11 an identity tree cannot write shared facts", async () => {
    const { tools, stored } = factWorld("t");
    assertRefused(await outcome(() => tools.store_fact.handler({ key: "notes/x", value: 1, shared: true }, { sessionId: "ida-child" })), "store_fact shared");
    assertRefused(await outcome(() => tools.store_fact.handler({ facts: [{ key: "notes/y", value: 1, shared: true }] }, { sessionId: "ida-root" })), "store_fact batch shared");
    assert.deepEqual(stored, [], "nothing written");
    const priv = await outcome(() => tools.store_fact.handler({ key: "notes/z", value: 1 }, { sessionId: "ida-child" }));
    assert.ok(!priv.error, "private session facts still allowed");
    const managed = await outcome(() => tools.store_fact.handler({ key: "notes/w", value: 1, shared: true }, { sessionId: "m-root" }));
    assert.ok(!managed.error, "managed shared write unchanged");
});
