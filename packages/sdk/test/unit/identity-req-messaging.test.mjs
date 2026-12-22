/**
 * Row 10, unit: the cross-tree rule is directed. A deployment that lets default sessions message x sessions across
 * trees does not thereby let x answer; a reply is decided over its own (reversed) endpoints, at entry and at release.
 *
 * Run: node --test test/unit/identity-req-messaging.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    parseSessionMessageAdmission, recheckQueuedSessionMessage, replyInternalSessionMessage, resetSessionMessageRateLimitsForTests,
    sendInternalSessionMessage,
} from "../../dist/session-messages.js";
import {
    ambientProvider, registerIdentity, registerInteractionPolicy, resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../dist/identity-registry.js";

const D = "dddddddd-0000-4000-8000-000000000001";
const X = "xxxxxxxx-0000-4000-8000-000000000002";
// Every identity these tests register is on the ambient provider: a row stores its built-in pin "ambient".
const row = (identity, root, binding = "ambient") => ({ mode: "default", provider: null, subject: null, rootSessionId: root, identity, binding });

test("Direction matters on replies", async (t) => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "req-direction-1",
        canMessage: ({ senderIdentityId, targetIdentityId }) => senderIdentityId === "default" && targetIdentityId === "x" });
    sealIdentityRegistry({ env: {} });
    t.after(resetIdentityRegistryForTests);
    const live = { [D]: row("default", D), [X]: row("x", X) };
    const catalog = {
        getSessionIdentity: async (id) => live[id] ?? null,
        getSession: async (id) => (live[id] ? { sessionId: id, title: id.slice(0, 4), state: "running", sessionKind: "agent" } : null),
        recordEvents: async () => {},
    };
    const enqueued = [];
    const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.90" }),
        enqueueEvent: async (_id, _q, payload) => { enqueued.push(JSON.parse(payload)); } };
    const runtime = { catalog, duroxideClient };

    resetSessionMessageRateLimitsForTests();
    await sendInternalSessionMessage(runtime, { fromSessionId: D, toSessionId: X, subject: "s", body: "b", expectsResponse: true });
    assert.equal(enqueued.length, 1, "default -> x across trees: queued once (one wake)");
    const request = { recipientSessionId: X, senderSessionId: D, admission: parseSessionMessageAdmission(enqueued[0].clientMessageIds[0]), legacy: null };
    assert.equal(await recheckQueuedSessionMessage(catalog, request), null, "and released");

    resetSessionMessageRateLimitsForTests();
    await assert.rejects(replyInternalSessionMessage(runtime, { requestId: "r1", fromSessionId: X, toSessionId: D, body: "answer" }));
    await assert.rejects(sendInternalSessionMessage(runtime, { fromSessionId: X, toSessionId: D, subject: "s", body: "b" }));
    assert.equal(enqueued.length, 1, "x -> default: neither the reply nor a send is queued; no wake");
});

test("A failed persisted root lookup gets no sessionless default", async (t) => {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "req-root-1" });
    sealIdentityRegistry({ env: {} });
    t.after(resetIdentityRegistryForTests);
    const D2 = "dddddddd-0000-4000-8000-000000000003";
    // Without a configured canMessage only default -> default crosses trees: a sessionless default caller would pass.
    const run = async (live, failFor = null) => {
        const enqueued = [];
        const catalog = {
            getSessionIdentity: async (id) => { if (id === failFor) throw new Error("lookup down"); return live[id] ?? null; },
            getSession: async (id) => ({ sessionId: id, title: id.slice(0, 4), state: "running", sessionKind: "agent" }),
            recordEvents: async () => {},
        };
        const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.90" }),
            enqueueEvent: async (_id, _q, payload) => { enqueued.push(JSON.parse(payload)); } };
        resetSessionMessageRateLimitsForTests();
        let error = null;
        try { await sendInternalSessionMessage({ catalog, duroxideClient }, { fromSessionId: D, toSessionId: D2, subject: "s", body: "b" }); }
        catch (e) { error = e; }
        return { error, enqueued: enqueued.length };
    };
    // Control: both rows readable, default -> default across trees, queued once.
    const ok = await run({ [D]: row("default", D), [D2]: row("default", D2) });
    assert.equal(ok.error, null);
    assert.equal(ok.enqueued, 1);
    // The sender's row is gone, or its lookup fails: refused, nothing queued (it is not treated as a sessionless default).
    for (const [label, live, failFor] of [["row missing", { [D2]: row("default", D2) }, null], ["lookup throws", { [D]: row("default", D), [D2]: row("default", D2) }, D]]) {
        const out = await run(live, failFor);
        assert.ok(out.error, label);
        assert.equal(out.enqueued, 0, label);
    }
});

test("Session-backed messaging resolves both identities before any enqueue or wake (High 2)", async (t) => {
    const { checkSessionInteraction, setLegacyIdentityPins } = await import("../../dist/identity-sessions.js");
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed" } });
    // Permissive on purpose: every pair and every cross-tree message is allowed, so only the identity resolution refuses.
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "req-both-1", canMessage: () => true });
    sealIdentityRegistry({ env: {} });
    t.after(() => { setLegacyIdentityPins(null); resetIdentityRegistryForTests(); });
    const A = "aaaaaaaa-0000-4000-8000-000000000011";
    const B = "bbbbbbbb-0000-4000-8000-000000000012";
    const C = "cccccccc-0000-4000-8000-000000000013"; // a child in A's tree
    const valid = () => ({ [A]: row("default", A), [B]: row("x", B), [C]: row("default", A) });
    const run = async (op, from, to, { live = valid(), failFor = null, noLookup = false } = {}) => {
        const writes = { enqueue: 0, beforeEnqueue: 0, events: 0 };
        const catalog = {
            ...(noLookup ? {} : { getSessionIdentity: async (id) => { if (id === failFor) throw new Error("lookup down"); return live[id] ?? null; } }),
            // Every session exists: an identity that does not resolve is a missing binding, not a missing session.
            getSession: async (id) => ({ sessionId: id, title: id.slice(0, 4), state: "running", sessionKind: "agent" }),
            recordEvents: async () => { writes.events++; },
        };
        const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.90" }),
            enqueueEvent: async () => { writes.enqueue++; } };
        const runtime = { catalog, duroxideClient, beforeEnqueue: () => { writes.beforeEnqueue++; } };
        resetSessionMessageRateLimitsForTests();
        let error = null;
        try {
            if (op === "reply") await replyInternalSessionMessage(runtime, { requestId: "r1", fromSessionId: from, toSessionId: to, body: "answer" });
            else await sendInternalSessionMessage(runtime, { fromSessionId: from, toSessionId: to, subject: "s", body: "b", expectsResponse: op === "request" });
        } catch (e) { error = e; }
        return { error, ...writes };
    };
    const refusedCases = [
        ["missing target identity", A, B, { live: { [A]: row("default", A) } }],
        ["unreadable target identity (removed name)", A, B, { live: { [A]: row("default", A), [B]: row("removed", B) } }],
        ["target lookup throws", A, B, { failFor: B }],
        ["lookup support unavailable", A, B, { noLookup: true }],
        ["missing sender/replier identity", A, B, { live: { [B]: row("x", B) } }],
        ["unreadable sender/replier identity", A, B, { live: { [A]: row("removed", A), [B]: row("x", B) } }],
        ["sender lookup throws", A, B, { failFor: A }],
        // A legacy sentinel row resolves to nothing, even with the CMS's recorded legacy pins set.
        ["legacy pin", A, B, { live: { [A]: row("@legacy-default", A, "legacy:ambient"), [B]: row("x", B) } }],
    ];
    for (const op of ["send", "request", "reply"]) {
        for (const [label, from, to, opts] of refusedCases) {
            if (label === "legacy pin") setLegacyIdentityPins({ "@legacy-default": "default" });
            const out = await run(op, from, to, opts);
            setLegacyIdentityPins(null);
            assert.ok(out.error, `${op}: ${label}: refused`);
            assert.match(String(out.error?.message), /refused/, `${op}: ${label}: an identity refusal, got ${out.error?.message}`);
            const code = label === "lookup support unavailable" ? "IDENTITY_LOOKUP_UNAVAILABLE" : "IDENTITY_SESSION_DENIED";
            assert.equal(out.error?.code, code, `${op}: ${label}: refusal code`);
            assert.deepEqual([out.enqueue, out.beforeEnqueue, out.events], [0, 0, 0], `${op}: ${label}: zero queue writes and zero wakes`);
        }
        // Positive controls: valid cross-tree (permissive rule) and valid same-tree.
        for (const [label, from, to, opts] of [
            ["valid default -> x across trees", A, B, {}],
            ["valid same tree", A, C, {}],
        ]) {
            const out = await run(op, from, to, opts);
            assert.equal(out.error, null, `${op}: ${label}: ${out.error?.message}`);
            assert.equal(out.enqueue, 1, `${op}: ${label}: queued once`);
        }
    }
    const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? "no-code"; } };
    // The shared check: lookup support unavailable refuses a session caller with a code, even without failClosed.
    assert.equal(await codeOf(checkSessionInteraction({ getSession: async () => ({}) }, A, B, { kind: "send" })), "IDENTITY_LOOKUP_UNAVAILABLE");
    const catalog = { getSessionIdentity: async (id) => valid()[id] ?? null, getSession: async (id) => (valid()[id] ? { sessionId: id } : null) };
    // A genuinely sessionless (trusted host/system) caller keeps its access, also without failClosed.
    assert.equal(await codeOf(checkSessionInteraction(catalog, null, A, { kind: "send" })), null, "sessionless caller");
    // A target that does not exist is left to the caller's not-found path.
    assert.equal(await codeOf(checkSessionInteraction(catalog, A, "dddddddd-0000-4000-8000-00000000dead", { kind: "send" })), null, "missing session");
    // The Workflow bridge: an existing Workflow session whose identity cannot be resolved refuses input.
    const wf = "eeeeeeee-0000-4000-8000-000000000014";
    const wfCatalog = { getSessionIdentity: async (id) => valid()[id] ?? null, getSession: async (id) => ({ sessionId: id, sessionKind: id === wf ? "workflow" : "agent" }) };
    const wfRefusal = await checkSessionInteraction(wfCatalog, A, wf, { workflow: true, kind: "input" }).then(() => null, (e) => e);
    assert.equal(wfRefusal?.code, "IDENTITY_SESSION_DENIED", "Workflow input to an unresolved Workflow");
    assert.match(String(wfRefusal?.message), /the Workflow's identity could not be established/);
});
