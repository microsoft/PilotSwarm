/**
 * Canvas comments: NodeSdkTransport's comment calls. The portal runtime names
 * the signed-in principal; the host's direct mode names none, and its own
 * user is the caller. The management client decides everything else.
 *
 * Run: node --test host/test/canvas-comments-transport.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";

function transportWith(mgmt, currentUser = { provider: "test", subject: "local-user", displayName: "Local User" }) {
    return {
        currentUser,
        mgmt,
        canvasComments: NodeSdkTransport.prototype.canvasComments,
        canvasCommentsAvailable: NodeSdkTransport.prototype.canvasCommentsAvailable,
        getCanvasCommentsFeature: NodeSdkTransport.prototype.getCanvasCommentsFeature,
    };
}

test("passes the session, the request and the portal's principal to the management client", async () => {
    const calls = [];
    const transport = transportWith({ canvasComments: async (...args) => { calls.push(args); return { ok: true }; } });
    const principal = { kind: "user", provider: "dev", subject: "alice", isAdmin: false, label: "Alice" };
    assert.deepEqual(await transport.canvasComments("s1", { op: "list", slot: 1 }, principal), { ok: true });
    assert.deepEqual(calls[0].slice(0, 3), ["s1", { op: "list", slot: 1 }, principal]);
    assert.equal(typeof calls[0][3].enqueue, "function", "the start-aware sender rides every call");
    const sender = { kind: "user", provider: "dev", subject: "alice", display: "Alice", relation: "owner", origin: "portal" };
    await transport.canvasComments("s1", { op: "send", slot: 1, batch: "b-1", items: [] }, principal, { sender });
    assert.equal(calls[1][3].sender, sender, "the stamped sender reaches the management client");
});

test("without a principal, the host's own user is the caller", async () => {
    const calls = [];
    const transport = transportWith({ canvasComments: async (...args) => { calls.push(args); return { ok: true }; } });
    await transport.canvasComments("s1", { op: "list", slot: 1 });
    assert.deepEqual(calls[0][2], { kind: "user", provider: "test", subject: "local-user", isAdmin: false, label: "Local User" });
});

test("the feature is available only when the management client has comment operations", async () => {
    const yes = transportWith({ canvasComments: async () => ({ ok: true }) });
    assert.equal(yes.canvasCommentsAvailable(), true);
    assert.deepEqual(await yes.getCanvasCommentsFeature(), { available: true });
    const no = transportWith({});
    assert.equal(no.canvasCommentsAvailable(), false);
    assert.deepEqual(await no.getCanvasCommentsFeature(), { available: false });
    await assert.rejects(no.canvasComments("s1", { op: "list", slot: 1 }), (error) => error.code === "UNAVAILABLE");
});

test("IC-1: the host's sendMessage refuses a canvas comment queue id before it reads the session", async () => {
    const reads = [];
    const transport = { mgmt: { getSession: async (id) => { reads.push(id); return null; } }, sendMessage: NodeSdkTransport.prototype.sendMessage };
    await assert.rejects(transport.sendMessage("s1", "hi", { clientMessageIds: ["cm:1:b-0000000001"] }),
        (error) => error.code === "INVALID_REQUEST");
    assert.deepEqual(reads, []);
});

function sendingTransport({ session = { sessionId: "s1", status: "idle" }, send } = {}) {
    const handleSends = [];
    const mgmtCalls = [];
    const transport = {
        mode: "local",
        currentUser: { provider: "test", subject: "local-user", displayName: "Local User" },
        mgmt: {
            getSession: async () => session,
            sendMessage: async () => { throw new Error("the management enqueue must not be used"); },
            canvasComments: async (sessionId, request, principal, options) => {
                mgmtCalls.push({ sessionId, request, principal, options });
                return options.enqueue("[canvas-comments] {}", { clientMessageIds: ["cm:1:b-0000000001"] }).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
            },
        },
        sessionHandles: new Map([["s1", { send: async (prompt, options) => { handleSends.push({ prompt, options }); if (send) await send(); } }]]),
        getSessionHandle: NodeSdkTransport.prototype.getSessionHandle,
        sendMessage: NodeSdkTransport.prototype.sendMessage,
        _deliverMessage: NodeSdkTransport.prototype._deliverMessage,
        canvasComments: NodeSdkTransport.prototype.canvasComments,
        canvasCommentsAvailable: NodeSdkTransport.prototype.canvasCommentsAvailable,
    };
    return { transport, handleSends, mgmtCalls };
}

test("IC-7: a comment send goes through the session handle, as portal chat does, with its queue id and sender", async () => {
    const { transport, handleSends, mgmtCalls } = sendingTransport();
    const sender = { kind: "user", provider: "dev", subject: "alice", display: "Alice", relation: "owner", origin: "portal" };
    const principal = { kind: "user", provider: "dev", subject: "alice", isAdmin: false, label: "Alice" };
    assert.deepEqual(await transport.canvasComments("s1", { op: "send", slot: 1, batch: "b-0000000001", items: [] }, principal, { sender }), { ok: true });
    assert.equal(mgmtCalls[0].options.sender, sender);
    assert.deepEqual(handleSends, [{ prompt: "[canvas-comments] {}", options: { clientMessageIds: ["cm:1:b-0000000001"], sender } }]);
});

test("IC-7: a refusal before the queue write is definite; a failed queue write keeps its unknown outcome", async () => {
    const ended = sendingTransport({ session: { sessionId: "s1", status: "failed" } });
    const refused = await ended.transport.canvasComments("s1", { op: "send", slot: 1, batch: "b-0000000001", items: [] });
    assert.equal(refused.ok, false);
    assert.notEqual(refused.error.enqueueOutcomeUnknown, true);
    assert.equal(ended.handleSends.length, 0);
    const lost = sendingTransport({ send: async () => { throw Object.assign(new Error("connection reset"), { enqueueOutcomeUnknown: true }); } });
    const unknown = await lost.transport.canvasComments("s1", { op: "send", slot: 1, batch: "b-0000000001", items: [] });
    assert.equal(unknown.error.enqueueOutcomeUnknown, true);
});
