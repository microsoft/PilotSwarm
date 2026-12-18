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
