/**
 * START-ID (item 6), T12, ruling R2 = A: a child session never selects an identity. spawn_agent and spawn_workflow
 * refuse any explicit selector — the parent's own name, null and undefined included — on their raw arguments, before
 * any stripping or dispatch, with the existing failed tool result: IDENTITY_SELECTOR_INVALID, "Child sessions inherit
 * their parent’s identity.", fix "Omit the identity parameter.". The turn stays alive; no child is created, nothing is
 * queued and nothing is retried. Every other child path (PilotSwarmClient.createSession with a parent, which the
 * session-proxy spawns and the Workflow agent host reach) throws the same refusal, typed, before any catalog write.
 *
 * Run: node --test test/unit/identity-child-selector.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ManagedSession } from "../../dist/managed-session.js";
import { PilotSwarmClient } from "../../dist/client.js";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider, ownerTokenBrokerProvider,
} from "../../dist/identity-registry.js";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

const CHILD = { code: "IDENTITY_SELECTOR_INVALID", error: "Child sessions inherit their parent’s identity.", fix: "Omit the identity parameter." };
const SELECTORS = [
    ["identity, the parent's own name", { identity: "cluster" }],
    ["identity null", { identity: null }],
    ["identity undefined", { identity: undefined }],
    ["identityId", { identityId: "cluster" }],
    ["identity_id", { identity_id: "user" }],
    ["identityMode", { identityMode: "default" }],
    ["identity_mode", { identity_mode: "user" }],
    ["logicalIdentity", { logicalIdentity: "user" }],
    ["an unsupported spelling", { identityName: "user" }],
    ["an owner override", { owner: { provider: "p", subject: "s" } }],
    ["a credential override", { runAs: "user" }],
];

function harness(config = {}) {
    const bridgeCalls = [];
    const session = { abort() {} };
    const managed = new ManagedSession("t12-parent", session, { workflowMilestoneTurn: true, ...config });
    const state = { session, pendingActions: [], queuedActions: [], subAgents: [], waitThreshold: 0 };
    const controlToolBridge = {
        spawnAgent: async (...a) => { bridgeCalls.push(["spawnAgent", a]); return JSON.stringify({ ok: true, agent_id: "child-1" }); },
        spawnWorkflow: async (...a) => { bridgeCalls.push(["spawnWorkflow", a]); return JSON.stringify({ ok: true }); },
    };
    const handlers = managed.buildToolHandlers(state, { controlToolBridge });
    const call = (name, args, invocation = { toolCallId: `tc-${Math.random()}` }) => {
        const tool = handlers.find((entry) => entry.name === name);
        if (!tool) throw new Error(`Tool not registered: ${name}`);
        return tool.handler(args, invocation);
    };
    return { call, state, bridgeCalls };
}

const refusalOf = (result) => {
    assert.equal(result?.resultType, "failure", `a failed tool result, not ${JSON.stringify(result)}`);
    return JSON.parse(result.textResultForLlm);
};

test("T12 spawn_agent refuses every explicit selector with the existing failed tool result; nothing is dispatched or queued; the turn goes on", async () => {
    for (const [label, selector] of SELECTORS) {
        const { call, state, bridgeCalls } = harness();
        const result = await call("spawn_agent", { task: "do the thing", ...selector });
        assert.deepEqual(refusalOf(result), { ok: false, ...CHILD }, label);
        assert.equal(result.error, CHILD.error, label);
        assert.deepEqual(bridgeCalls, [], `${label}: no child created`);
        assert.deepEqual(state.pendingActions, [], `${label}: nothing queued`);
        assert.deepEqual(state.queuedActions, [], `${label}: nothing queued`);
        // The turn stays alive: the next call in the same turn runs.
        const next = await call("spawn_agent", { task: "do the thing" });
        assert.notEqual(next?.resultType, "failure", `${label}: the next spawn in the turn runs (${JSON.stringify(next)})`);
        assert.equal(bridgeCalls.length, 1, `${label}: exactly one dispatch, the selector-free one; no automatic retry`);
    }
});

test("T12 spawn_workflow refuses every explicit selector before the bridge; the turn goes on", async () => {
    const yaml = "apiVersion: pilotswarm.dev/v1\nkind: Workflow\nmetadata: { name: w }\ninitial: done\nstates:\n  done: { type: terminal, outcome: succeeded }\n";
    for (const [label, selector] of SELECTORS) {
        const { call, bridgeCalls } = harness();
        const result = await call("spawn_workflow", { yaml, state: "published", start: true, ...selector });
        assert.deepEqual(refusalOf(result), { ok: false, ...CHILD }, label);
        assert.deepEqual(bridgeCalls, [], `${label}: nothing reached the bridge`);
        await call("spawn_workflow", { yaml, state: "published", start: true });
        assert.equal(bridgeCalls.length, 1, `${label}: the selector-free call still runs`);
    }
});

// ─── The typed refusal on PilotSwarmClient.createSession for a child ────────────────────────────────────────────

function deployment(t) {
    resetIdentityRegistryForTests();
    t.after(resetIdentityRegistryForTests);
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: process.env });
}

function recordingCatalog() {
    const writes = [];
    const reads = [];
    const root = { sessionId: "root", sessionKind: "agent", parentSessionId: null, state: "pending", isSystem: false, owner: null, identityMode: "default" };
    return {
        writes, reads,
        identitySchemaAvailable: () => true,
        identityTokenStore() { throw new Error("no token store read"); },
        ...NO_SANDBOX,
        async createSession(id, opts) { writes.push({ id, opts }); },
        async getSession(id) { reads.push(id); return id === "root" ? { ...root } : null; },
        async getSessionCreationConfig() { return null; },
        async getSessionIdentity(id) { reads.push(id); return id === "root" ? { mode: "default", provider: null, subject: null, rootSessionId: "root", identity: "cluster", binding: "ambient" } : null; },
        async updateSession() {},
        async recordEvents() {},
    };
}

test("T12 a child create with any explicit selector throws the typed child refusal before any catalog write — the parent's own name included", async (t) => {
    deployment(t);
    // An in-process host call carries a trusted owner (the Workflow agent host does); overrides are a public-input rule.
    for (const [label, selector] of SELECTORS.filter(([, sel]) => !("owner" in sel) && !("runAs" in sel))) {
        const catalog = recordingCatalog();
        const c = new PilotSwarmClient({});
        c._catalog = catalog;
        let thrown = null;
        try { await c.createSession({ sessionId: "kid", parentSessionId: "root", identityAccess: { sessionId: "root" }, ...selector }); } catch (error) { thrown = error; }
        assert.ok(thrown, `${label}: refused`);
        assert.deepEqual({ code: thrown.code, error: thrown.message, fix: thrown.fix, status: thrown.status }, { ...CHILD, status: 400 }, label);
        assert.equal(thrown.name, "IdentitySessionError", label);
        assert.equal(catalog.writes.length, 0, `${label}: nothing written`);
    }
    // Omission inherits: the child is written with no selector of its own.
    const catalog = recordingCatalog();
    const c = new PilotSwarmClient({});
    c._catalog = catalog;
    await c.createSession({ sessionId: "kid", parentSessionId: "root", identityAccess: { sessionId: "root" } });
    assert.equal(catalog.writes.length, 1);
    assert.equal(catalog.writes[0].opts.identityId, undefined, "a child never asks for a name: the trigger copies its parent's");
});
