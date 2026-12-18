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
const row = (identity, root) => ({ mode: "default", provider: null, subject: null, rootSessionId: root, identity });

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
    const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.89" }),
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
        const duroxideClient = { getStatus: async () => ({ status: "Running" }), getInstanceInfo: async () => ({ orchestrationVersion: "1.0.89" }),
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
