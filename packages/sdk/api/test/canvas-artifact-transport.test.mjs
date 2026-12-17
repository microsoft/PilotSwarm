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
