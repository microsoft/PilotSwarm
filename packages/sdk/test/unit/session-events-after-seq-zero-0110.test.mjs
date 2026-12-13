/**
 * Unit tests for initial-cursor behavior in WebPilotSwarmSession._catchUp and
 * PilotSwarmSession._poll (pure, no database).
 * Migration 0110 shape assertions live in test/unit/cms-migrations-shape.test.mjs.
 *
 * Run: node --test packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WebPilotSwarmSession } from "../../dist/web/web-client.js";
import { PilotSwarmSession } from "../../dist/client.js";

async function waitFor(predicate, timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error(`waitFor timed out after ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, 5));
    }
}

test("WebPilotSwarmSession._catchUp omits afterSeq on first connect (lastSeenSeq = 0) and sends afterSeq on reconnect", async () => {
    const calls = [];
    let reconnectHandler = null;
    const api = {
        subscribeSession: (_sessionId, _onEvent, onReconnect) => {
            reconnectHandler = onReconnect;
            return () => {};
        },
        call: async (op, params) => {
            calls.push({ op, params });
            if (calls.length === 1) {
                return [
                    { seq: 99, sessionId: "s-web", eventType: "user.message", data: { content: "hi" }, createdAt: new Date() },
                    { seq: 100, sessionId: "s-web", eventType: "assistant.message", data: { content: "hello" }, createdAt: new Date() },
                ];
            }
            return [
                { seq: 101, sessionId: "s-web", eventType: "assistant.message", data: { content: "next" }, createdAt: new Date() },
            ];
        },
    };

    const session = new WebPilotSwarmSession("s-web", api);
    const seen = [];
    const off = session.on((ev) => seen.push(ev.seq));
    await waitFor(() => seen.length >= 2);

    assert.equal(calls.length, 1, "first connect must perform initial catch-up");
    assert.equal(calls[0].op, "getSessionEvents");
    assert.equal(calls[0].params.afterSeq, undefined, "initial catch-up must omit afterSeq instead of sending 0");
    assert.deepEqual(seen, [99, 100]);

    // Trigger reconnect catch-up now that lastSeenSeq = 100
    reconnectHandler();
    await waitFor(() => seen.length >= 3);

    assert.equal(calls.length, 2, "reconnect must perform delta catch-up");
    assert.equal(calls[1].params.afterSeq, 100, "reconnect catch-up must send positive lastSeenSeq");
    assert.deepEqual(seen, [99, 100, 101]);

    off();
});

test("PilotSwarmSession._poll passes undefined on first poll (lastSeenSeq = 0) and passes lastSeenSeq on subsequent polls", async () => {
    const calls = [];
    const catalog = {
        getSessionEvents: async (sessionId, afterSeq, limit) => {
            calls.push({ sessionId, afterSeq, limit });
            if (calls.length === 1) {
                return [
                    { seq: 81, sessionId, eventType: "user.message", data: {}, createdAt: new Date() },
                    { seq: 82, sessionId, eventType: "assistant.message", data: {}, createdAt: new Date() },
                ];
            }
            return [
                { seq: 83, sessionId, eventType: "assistant.message", data: {}, createdAt: new Date() },
            ];
        },
    };
    const fakeClient = {
        _getCatalog: () => catalog,
        _isLiveEventWakeConnected: () => true,
        _sessionEventHandle: (_id, s) => s,
    };

    const session = new PilotSwarmSession("s-direct", fakeClient);
    const seen = [];
    const off = session.on((ev) => seen.push(ev.seq));
    await waitFor(() => seen.length >= 2);

    assert.equal(calls.length, 1, "first poll must run on subscribe");
    assert.equal(calls[0].afterSeq, undefined, "initial poll must pass undefined instead of 0");
    assert.deepEqual(seen, [81, 82]);

    // Trigger a wake for seq 83
    session._wake(83);
    await waitFor(() => seen.length >= 3);

    assert.equal(calls.length, 2, "subsequent wake must poll forward");
    assert.equal(calls[1].afterSeq, 82, "subsequent poll must pass positive lastSeenSeq");
    assert.deepEqual(seen, [81, 82, 83]);

    off();
});
