import test from "node:test";
import assert from "node:assert/strict";
import * as api from "../index.js";
import { HttpApiTransport } from "../src/http-api-transport.js";

function createTransport() {
    return new HttpApiTransport({
        apiUrl: "https://portal.example.com",
        fetchImpl: async () => {
            throw new Error("unexpected fetch");
        },
    });
}

test("isReservedCanvasArtifact matches canvas.html and canvas2.html..canvas10.html case-insensitively", () => {
    assert.equal(typeof api.isReservedCanvasArtifact, "function");
    for (const reserved of [
        "canvas.html",
        "canvas2.html",
        "canvas3.html",
        "canvas9.html",
        "canvas10.html",
        "CANVAS.HTML",
        "Canvas10.HTML",
        " canvas4.html ",
        "nested/canvas.html",
        "nested\\canvas2.html",
    ]) {
        assert.equal(api.isReservedCanvasArtifact(reserved), true, `expected reserved: ${reserved}`);
    }
    for (const allowed of [
        "canvas1.html",
        "canvas11.html",
        "my-canvas.html",
        "app-canvas.html",
        "canvas.htm",
        "report.md",
        "",
        null,
        undefined,
        42,
    ]) {
        assert.equal(api.isReservedCanvasArtifact(allowed), false, `expected allowed: ${String(allowed)}`);
    }
});

test("HttpApiTransport.subscribeArtifactUpdates subscribes on demand without altering subscribeSession", () => {
    const transport = createTransport();
    const calls = [];
    const handlers = new Map();
    const released = [];

    transport.api.subscribeSession = () => () => released.push("events");
    transport.api.subscribeCanvasLive = () => () => released.push("canvas");
    transport.api.subscribeLive = (sessionId, topic, handler) => {
        calls.push({ sessionId, topic });
        handlers.set(`${sessionId}:${topic}`, handler);
        return () => released.push(`${sessionId}:${topic}`);
    };

    const offSession = transport.subscribeSession("s1", () => {});
    assert.deepEqual(
        calls.map((c) => c.topic),
        ["turn", "native-tasks"],
        "subscribeSession must not open an artifacts subscription",
    );

    const seen = [];
    const offArtifacts = transport.subscribeArtifactUpdates("s1", (update) => seen.push(update));
    assert.deepEqual(calls.at(-1), { sessionId: "s1", topic: "artifacts" });

    const liveHandler = handlers.get("s1:artifacts");
    assert.equal(typeof liveHandler, "function");

    liveHandler({ kind: "signal" });
    liveHandler({ kind: "unavailable" });
    liveHandler({ kind: "snapshot", seq: 1, data: null });
    liveHandler({ kind: "snapshot", seq: 2, updatedAt: "2026-12-17T00:00:00Z", data: { "a.md": "sha1" } });
    liveHandler({ kind: "patch", seq: 3, updatedAt: "2026-12-17T00:00:01Z", data: { "b.md": "sha2" } });

    assert.deepEqual(seen, [
        { sessionId: "s1", kind: "unavailable", seq: 0, data: null },
        { sessionId: "s1", kind: "snapshot", seq: 2, updatedAt: "2026-12-17T00:00:00Z", data: { "a.md": "sha1" } },
        { sessionId: "s1", kind: "patch", seq: 3, updatedAt: "2026-12-17T00:00:01Z", data: { "b.md": "sha2" } },
    ]);

    offArtifacts();
    assert.ok(released.includes("s1:artifacts"), "unsubscribe releases the artifacts live topic");
    offSession();
});

test("HttpApiTransport.subscribeArtifactUpdates returns a no-op unsubscriber on invalid args", () => {
    const transport = createTransport();
    let called = false;
    transport.api.subscribeLive = () => {
        called = true;
        return () => {};
    };
    const off1 = transport.subscribeArtifactUpdates("", () => {});
    const off2 = transport.subscribeArtifactUpdates("s1", null);
    off1();
    off2();
    assert.equal(called, false);
});

// ── The "artifacts" watch across socket drops, with the real ApiClient ──────

class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];

    constructor(url, protocols) {
        this.url = url;
        this.protocols = protocols;
        this.readyState = FakeWebSocket.CONNECTING;
        this.sent = [];
        this.listeners = new Map();
        FakeWebSocket.instances.push(this);
    }

    addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(handler);
    }

    emit(type, event = {}) {
        for (const handler of this.listeners.get(type) || []) handler(event);
    }

    open() {
        this.readyState = FakeWebSocket.OPEN;
        this.emit("open", {});
    }

    send(data) {
        this.sent.push(JSON.parse(data));
    }

    message(payload) {
        this.emit("message", { data: JSON.stringify(payload) });
    }

    close(code = 1000, reason = "") {
        this.readyState = FakeWebSocket.CLOSED;
        this.emit("close", { code, reason });
    }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function createSocketTransport(overrides = {}) {
    FakeWebSocket.instances = [];
    return new HttpApiTransport({
        apiUrl: "https://portal.example.com",
        getAccessToken: async () => null,
        fetchImpl: async () => { throw new Error("unexpected fetch"); },
        WebSocketImpl: FakeWebSocket,
        // No features hello: these tests check the artifacts frames only (http-api-transport tests cover the hello).
        socketFeatures: [],
        ...overrides,
    });
}

async function openArtifactWatch(transport, seen) {
    const off = transport.subscribeArtifactUpdates("s1", (update) => seen.push(update));
    await settle();
    const socket = FakeWebSocket.instances.at(-1);
    socket.open();
    await settle();
    assert.deepEqual(socket.sent, [{ type: "subscribeLive", sessionId: "s1", topics: ["artifacts"] }]);
    socket.message({ type: "live", sessionId: "s1", topic: "artifacts", seq: 4, kind: "snapshot", data: { "a.md": "sha-a1" } });
    await settle();
    return { off, socket };
}

test("an artifacts watch survives a dropped socket: the reconnect resubscribes and its snapshot is delivered", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const transport = createSocketTransport();
    const seen = [];
    const { off, socket: first } = await openArtifactWatch(transport, seen);
    assert.deepEqual(seen.map((u) => [u.kind, u.seq, u.data]), [["snapshot", 4, { "a.md": "sha-a1" }]]);

    first.close(1006, "network");
    await settle();
    assert.deepEqual(seen.map((u) => u.kind), ["snapshot"], "a recoverable drop is not reported as unavailable");

    t.mock.timers.tick(2000);
    await settle();
    const second = FakeWebSocket.instances[1];
    assert.ok(second, "the client reconnects");
    second.open();
    await settle();
    assert.deepEqual(second.sent, [{ type: "subscribeLive", sessionId: "s1", topics: ["artifacts"] }],
        "the reconnect resubscribes the artifacts topic without a new watch");

    // The server restarted its sequence: the reconnect burst is accepted, and a file changed meanwhile is in it.
    second.message({ type: "live", sessionId: "s1", topic: "artifacts", seq: 1, kind: "snapshot", data: { "a.md": "sha-a2" } });
    await settle();
    second.message({ type: "live", sessionId: "s1", topic: "artifacts", seq: 2, kind: "patch", data: { "a.md": null } });
    await settle();
    assert.deepEqual(seen.map((u) => [u.kind, u.seq, u.data]), [
        ["snapshot", 4, { "a.md": "sha-a1" }],
        ["snapshot", 1, { "a.md": "sha-a2" }],
        ["patch", 2, { "a.md": null }],
    ]);
    off();
    await transport.stop();
});

test("a server relay restart marked reconnecting keeps the watch; its following snapshot is delivered", async () => {
    const transport = createSocketTransport();
    const seen = [];
    const { off, socket } = await openArtifactWatch(transport, seen);
    socket.message({ type: "live", sessionId: "s1", topic: "artifacts", kind: "unavailable", reconnecting: true });
    await settle();
    socket.message({ type: "live", sessionId: "s1", topic: "artifacts", seq: 4, kind: "snapshot", data: { "a.md": "sha-a1", "b.md": "sha-b1" } });
    await settle();
    assert.deepEqual(seen.map((u) => [u.kind, u.seq]), [["snapshot", 4], ["snapshot", 4]]);
    off();
    await transport.stop();
});

test("a terminal end of the artifacts subscription is still delivered as unavailable", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const terminal = [
        ["a live-scope error (no live plane)", (socket) => socket.message({ type: "error", scope: "live", sessionId: "s1", error: "live plane unavailable" })],
        ["ACCESS_REVOKED", (socket) => socket.message({ type: "error", scope: "live", sessionId: "s1", code: "ACCESS_REVOKED", error: "Session not found." })],
        ["a 4403 close", (socket) => socket.close(4403, "Forbidden")],
        ["a 4401 close", (socket) => socket.close(4401, "Unauthorized")],
    ];
    for (const [label, end] of terminal) {
        let forbidden = 0;
        let unauthorized = 0;
        const transport = createSocketTransport({ onForbidden: () => { forbidden += 1; }, onUnauthorized: () => { unauthorized += 1; } });
        const seen = [];
        const { off, socket } = await openArtifactWatch(transport, seen);
        end(socket);
        await settle();
        assert.deepEqual(seen.at(-1), { sessionId: "s1", kind: "unavailable", seq: 0, data: null }, label);
        assert.equal(seen.filter((u) => u.kind === "unavailable").length, 1, label);
        if (label.includes("close")) {
            t.mock.timers.tick(2000);
            await settle();
            assert.equal(FakeWebSocket.instances.length, 1, `${label}: no reconnect`);
            assert.equal(forbidden + unauthorized, 1, label);
        }
        off();
        await transport.stop();
    }
});
