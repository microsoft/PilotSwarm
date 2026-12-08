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
    assert.deepEqual(calls, [["s1", { op: "list", slot: 1 }, principal, undefined]]);
    const sender = { kind: "user", provider: "dev", subject: "alice", display: "Alice", relation: "owner", origin: "portal" };
    await transport.canvasComments("s1", { op: "send", slot: 1, batch: "b-1", items: [] }, principal, { sender });
    assert.deepEqual(calls[1][3], { sender }, "the stamped sender reaches the management client");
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
