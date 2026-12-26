// Canvas comments on the live channels (design "Generic store path"):
// - the share socket drops cm/ events;
// - a signed-in socket sends cm/ events only to a client that declared
//   { type: "hello", features: ["canvas-comments"] }, as invalidations with
//   key and revision only, never the value;
// - an old client (no hello) gets none, so it cannot forward them to a page.
// App-row events are unchanged for every client.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createConnectionHandler } from "../api/ws.js";
import { createCanvasPlane } from "../api/canvas-plane.js";

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.OPEN = 1;
    ws.sent = [];
    ws.closed = null;
    ws.send = (raw) => ws.sent.push(JSON.parse(raw));
    ws.close = (code, reason) => { ws.closed = { code, reason }; ws.emit("close"); };
    return ws;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

// A browser on the portal's own origin (bearer or proxy deployment).
const PORTAL_REQ = { headers: { host: "portal.example.com", origin: "http://portal.example.com" }, url: "/api/v1/ws" };

function planeRuntime(extra = {}) {
    let planeCb = null;
    const runtime = {
        start: async () => {},
        noteSignInRole: () => {},
        authorizeSessionSubscribe: async () => {},
        mayReadCanvasComments: async () => true,
        canvasPlane: {
            available: true,
            subscribe: (_sessionId, cb) => {
                planeCb = cb;
                return () => { planeCb = null; };
            },
        },
        ...extra,
    };
    return { runtime, emit: (update) => planeCb?.(update) };
}

const APP_ROW = { slot: 1, kind: "kv", key: "app/item", rev: 3, op: "put", value: { v: 1, by: { kind: "user" } } };
const THREAD_ROW = { slot: 1, kind: "kv", key: "cm/t/th1", rev: 7, op: "put", value: { v: { text: "secret" }, src: "cm" } };
const MODE_ROW = { slot: 1, kind: "kv", key: "cm/mode", rev: 2, op: "delete" };

async function signedIn({ hello, runtime = {}, req = PORTAL_REQ } = {}) {
    const h = planeRuntime(runtime);
    const ws = fakeSocket();
    await createConnectionHandler(h.runtime)(ws, req);
    if (hello) ws.emit("message", JSON.stringify(hello));
    ws.emit("message", JSON.stringify({ type: "subscribeCanvas", sessionId: "s1" }));
    await tick();
    assert.ok(ws.sent.some((m) => m.type === "subscribedCanvas"), "subscribed");
    return { ws, emit: h.emit };
}

const kvEvents = (ws) => ws.sent.filter((m) => m.type === "canvasLive" && m.kind === "kv");

test("an old signed-in client (no hello) gets app-row events but no cm/ events", async () => {
    const { ws, emit } = await signedIn();
    emit(APP_ROW);
    emit(THREAD_ROW);
    emit(MODE_ROW);
    const events = kvEvents(ws);
    assert.deepEqual(events.map((m) => m.key), ["app/item"]);
    assert.deepEqual(events[0].value, APP_ROW.value, "app rows keep their value");
});

test("a client that declared canvas-comments gets cm/ events as invalidations without a value", async () => {
    const { ws, emit } = await signedIn({ hello: { type: "hello", features: ["canvas-comments"] } });
    emit(APP_ROW);
    emit(THREAD_ROW);
    emit(MODE_ROW);
    const events = kvEvents(ws);
    assert.deepEqual(events.map((m) => m.key), ["app/item", "cm/t/th1", "cm/mode"]);
    assert.deepEqual(events[1], { type: "canvasLive", sessionId: "s1", slot: 1, kind: "kv", key: "cm/t/th1", rev: 7, op: "put" });
    assert.equal(Object.hasOwn(events[1], "value"), false, "never the value");
    assert.deepEqual(events[2], { type: "canvasLive", sessionId: "s1", slot: 1, kind: "kv", key: "cm/mode", rev: 2, op: "delete" });
    assert.deepEqual(events[0].value, APP_ROW.value);
});

test("a hello with other features, or a malformed hello, does not enable cm/ events", async () => {
    for (const hello of [
        { type: "hello", features: ["something-else"] },
        { type: "hello", features: "canvas-comments" },
        { type: "hello" },
        { type: "hello", features: [{ name: "canvas-comments" }] },
    ]) {
        const { ws, emit } = await signedIn({ hello });
        emit(THREAD_ROW);
        assert.equal(kvEvents(ws).length, 0, JSON.stringify(hello));
    }
});

test("a hello sent while authentication is still resolving is kept", async () => {
    const h = planeRuntime();
    const ws = fakeSocket();
    const pending = createConnectionHandler(h.runtime)(ws, PORTAL_REQ);
    ws.emit("message", JSON.stringify({ type: "hello", features: ["canvas-comments"] }));
    ws.emit("message", JSON.stringify({ type: "subscribeCanvas", sessionId: "s1" }));
    await pending;
    await tick();
    h.emit(THREAD_ROW);
    assert.deepEqual(kvEvents(ws).map((m) => m.key), ["cm/t/th1"]);
});

test("doc and data pings are unchanged for every client", async () => {
    const { ws, emit } = await signedIn();
    emit({ slot: 1, seq: 4, kind: "data", patch: { a: 1 } });
    emit({ slot: 1, seq: 5, kind: "doc" });
    const live = ws.sent.filter((m) => m.type === "canvasLive");
    assert.deepEqual(live.map((m) => m.seq), [4, 5]);
});

test("the share socket drops cm/ events, even after a hello", async () => {
    let planeCb = null;
    const runtime = {
        resolveCanvasShareToken: async () => ({ sessionId: "sess-9", slot: 1 }),
        canvasPlane: { available: true, subscribe: (_id, cb) => { planeCb = cb; return () => { planeCb = null; }; } },
        noteSignInRole: () => { throw new Error("share bearers never register sign-in roles"); },
    };
    const ws = fakeSocket();
    await createConnectionHandler(runtime)(ws, { headers: {}, url: "/api/v1/ws?canvasShare=tok" });
    ws.emit("message", JSON.stringify({ type: "hello", features: ["canvas-comments"] }));
    ws.emit("message", JSON.stringify({ type: "subscribeCanvas" }));
    await tick();
    assert.ok(planeCb, "subscribed");
    planeCb(APP_ROW);
    planeCb(THREAD_ROW);
    planeCb(MODE_ROW);
    planeCb({ slot: 1, seq: 2, kind: "data" });
    const live = ws.sent.filter((m) => m.type === "canvasLive");
    assert.deepEqual(live.map((m) => m.key ?? `seq:${m.seq}`), ["app/item", "seq:2"]);
});

const HELLO = { type: "hello", features: ["canvas-comments"] };

test("a caller who may not read the session's comments gets no cm/ events, even with a hello", async () => {
    // Ownership dark launch: the socket subscribe passes, but the comment rule is enforced.
    const seen = [];
    const { ws, emit } = await signedIn({ hello: HELLO, runtime: { mayReadCanvasComments: async (id) => { seen.push(id); return false; } } });
    emit(APP_ROW);
    emit(THREAD_ROW);
    assert.deepEqual(kvEvents(ws).map((m) => m.key), ["app/item"]);
    assert.deepEqual(seen, ["s1"], "the comment read rule is asked for the subscribed session");
});

test("a hello after the subscription asks the comment read rule then", async () => {
    let allowed = true;
    const h = planeRuntime({ mayReadCanvasComments: async () => allowed });
    const ws = fakeSocket();
    await createConnectionHandler(h.runtime)(ws, PORTAL_REQ);
    ws.emit("message", JSON.stringify({ type: "subscribeCanvas", sessionId: "s1" }));
    await tick();
    h.emit(THREAD_ROW);
    ws.emit("message", JSON.stringify(HELLO));
    await tick();
    h.emit(THREAD_ROW);
    assert.equal(kvEvents(ws).length, 1, "only after the hello");
});

test("comment read access is checked again on an interval, and a revoked caller stops getting cm/ events", async () => {
    const previous = process.env.PILOTSWARM_SESSION_REVALIDATE_MS;
    process.env.PILOTSWARM_SESSION_REVALIDATE_MS = "10";
    try {
        let allowed = true;
        const { ws, emit } = await signedIn({ hello: HELLO, runtime: { mayReadCanvasComments: async () => allowed } });
        emit(THREAD_ROW);
        allowed = false;
        await new Promise((resolve) => setTimeout(resolve, 60));
        emit(THREAD_ROW);
        emit(APP_ROW);
        assert.deepEqual(kvEvents(ws).map((m) => m.key), ["cm/t/th1", "app/item"]);
        ws.emit("close");
    } finally {
        if (previous == null) delete process.env.PILOTSWARM_SESSION_REVALIDATE_MS; else process.env.PILOTSWARM_SESSION_REVALIDATE_MS = previous;
    }
});

test("ambient identity from another site cannot declare canvas comments; an explicit token can", async () => {
    for (const headers of [
        { host: "portal.example.com", origin: "https://evil.example.com" },
        { host: "portal.example.com", origin: "null" },
        { host: "portal.example.com" },
    ]) {
        const { ws, emit } = await signedIn({ hello: HELLO, req: { headers, url: "/api/v1/ws" } });
        emit(THREAD_ROW);
        assert.equal(kvEvents(ws).length, 0, JSON.stringify(headers));
    }
    const native = await signedIn({ hello: HELLO, req: { headers: { "sec-websocket-protocol": "access_token, tok" }, url: "/api/v1/ws" } });
    native.emit(THREAD_ROW);
    assert.equal(kvEvents(native.ws).length, 1, "a native client with a token");
});

test("IC-2: a comment ping from the comment channel reaches only signed-in clients that declared canvas-comments", async () => {
    const clients = [];
    const createClient = () => {
        const client = new EventEmitter();
        client.connect = async () => {};
        client.query = async () => {};
        client.end = async () => {};
        clients.push(client);
        return client;
    };
    const plane = createCanvasPlane({ connection: { connectionString: "postgres://db.example.test/cms" }, schema: "test", createClient });
    await plane.start();
    try {
        const runtime = {
            start: async () => {}, noteSignInRole: () => {}, authorizeSessionSubscribe: async () => {},
            mayReadCanvasComments: async () => true, canvasPlane: plane,
            resolveCanvasShareToken: async () => ({ sessionId: "s1", slot: 1 }),
        };
        const capable = fakeSocket();
        const old = fakeSocket();
        const share = fakeSocket();
        await createConnectionHandler(runtime)(capable, PORTAL_REQ);
        await createConnectionHandler(runtime)(old, PORTAL_REQ);
        await createConnectionHandler(runtime)(share, { headers: {}, url: "/api/v1/ws?canvasShare=tok" });
        capable.emit("message", JSON.stringify(HELLO));
        share.emit("message", JSON.stringify(HELLO));
        for (const ws of [capable, old]) ws.emit("message", JSON.stringify({ type: "subscribeCanvas", sessionId: "s1" }));
        share.emit("message", JSON.stringify({ type: "subscribeCanvas" }));
        await tick();
        const ping = (channel, key) => clients[0].emit("notification", { channel, payload: JSON.stringify({ schema: "test", sessionId: "s1", slot: 1, kind: "kv", key, rev: 4, op: "put" }) });
        ping("pilotswarm_canvas_comments", "cm/t/aaaaaa0001");
        ping("pilotswarm_canvas_live", "cm/t/aaaaaa0002");
        ping("pilotswarm_canvas_live", "app/item");
        assert.deepEqual(kvEvents(capable).map((m) => m.key), ["cm/t/aaaaaa0001", "app/item"]);
        assert.deepEqual(kvEvents(old).map((m) => m.key), ["app/item"]);
        assert.deepEqual(share.sent.filter((m) => m.type === "canvasLive").map((m) => m.key), ["app/item"]);
    } finally {
        await plane.stop();
    }
});
