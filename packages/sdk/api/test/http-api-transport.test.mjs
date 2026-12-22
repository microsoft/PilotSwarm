import test from "node:test";
import assert from "node:assert/strict";
import { HttpApiTransport } from "../src/http-api-transport.js";
import { API_PREFIX } from "../src/protocol.js";

function jsonResponse(payload, { status = 200 } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: String(status),
        json: async () => payload,
    };
}

function createTransport({ responses = [] } = {}) {
    const calls = [];
    const transport = new HttpApiTransport({
        apiUrl: "https://portal.example.com",
        fetchImpl: async (url, options) => {
            calls.push({ url, options });
            if (responses.length === 0) throw new Error("no scripted response left");
            return responses.shift();
        },
    });
    return { transport, calls };
}

test("session subscription hands the reconnect replay hook to the API client", () => {
    const { transport } = createTransport();
    let hook = null;
    transport.api.subscribeSession = (_sessionId, _handler, onResubscribe) => { hook = onResubscribe; return () => {}; };
    transport.api.subscribeCanvasLive = () => () => {};
    transport.api.subscribeLive = () => () => {};
    transport.getCanvasLive = async () => [];
    const replays = [];
    const off = transport.subscribeSession("s1", () => {}, () => replays.push("s1"));
    assert.equal(typeof hook, "function");
    hook();
    assert.deepEqual(replays, ["s1"]);
    off();
});

function canvasTransport(snapshot = async () => []) {
    const { transport } = createTransport();
    const handlers = {};
    transport.api.subscribeSession = (_sid, handler, onResubscribe) => {
        handlers.event = handler;
        handlers.reconnect = onResubscribe;
        return () => {};
    };
    transport.api.subscribeCanvasLive = (_sid, handler) => { handlers.ping = handler; return () => {}; };
    transport.api.subscribeLive = () => () => {};
    transport.getCanvasLive = snapshot;
    const events = [];
    const off = transport.subscribeSession("s1", event => events.push(event));
    const ticks = () => events.filter(event => event.eventType === "session.canvas_data");
    return { transport, handlers, events, ticks, off };
}
const durableTick = (planeSeq, dataRev = 1, payload = { x: 1 }) => ({
    eventType: "session.canvas_data", seq: 20 + dataRev, sessionId: "s1",
    data: { slot: 1, dataRev, payload, ...(planeSeq ? { planeSeq } : {}) },
});

test("a doc ping with no later data ping never suppresses the durable fallback", () => {
    const h = canvasTransport();
    h.handlers.ping({ slot: 1, seq: 1, kind: "doc" });
    const event = durableTick(2);
    h.handlers.event(event);
    assert.deepEqual(h.ticks(), [event]);
    h.off();
});

test("a failed data-pointer fetch retries, then its durable payload still reaches the consumer", async () => {
    let reads = 0;
    const h = canvasTransport(async () => { reads++; throw new Error("HTTP 500"); });
    h.handlers.ping({ slot: 1, seq: 1, kind: "doc" });
    h.handlers.ping({ slot: 1, seq: 2, kind: "data" });
    assert.equal(await h.transport._canvasMirror.prime("s1"), false);
    assert.equal(reads, 3);
    const event = durableTick(2);
    h.handlers.event(event);
    assert.deepEqual(h.ticks(), [event]);
    h.off();
});

test("applied plane sequences suppress duplicate and older durable ticks, not newer or legacy ones", () => {
    const h = canvasTransport();
    h.handlers.ping({ slot: 1, seq: 1, kind: "doc" });
    h.handlers.ping({ slot: 1, seq: 2, kind: "data", patch: { x: 1 } });
    h.handlers.event(durableTick(2));
    h.handlers.event(durableTick(1));
    assert.equal(h.ticks().length, 1, "the plane delivery is the only data event");
    const newer = durableTick(3, 2, { x: 2 });
    h.handlers.event(newer);
    assert.equal(h.ticks().at(-1), newer, "a missed later ping cannot freeze a plane-fed slot");
    const legacy = durableTick(undefined, 3, { x: 3 });
    h.handlers.event(legacy);
    assert.equal(h.ticks().at(-1), legacy, "different counters must never be compared");
    h.off();
});

test("reconnect re-primes subscribed canvas state even when no new ping follows", async () => {
    let reads = 0;
    const h = canvasTransport(async () => {
        reads++;
        return [{ slot: 1, seq: 3, payload: { x: 2 } }];
    });
    h.handlers.ping({ slot: 1, seq: 1, kind: "doc" });
    h.handlers.ping({ slot: 1, seq: 2, kind: "data", patch: { x: 1 } });
    h.handlers.reconnect();
    await h.transport._canvasMirror.prime("s1");
    assert.equal(reads, 1);
    assert.deepEqual(h.ticks().at(-1).data.payload, { x: 2 });
    assert.equal(h.ticks().at(-1).data.planeSeq, 3);
    h.off();
});

test("reconnect does not replay an unchanged applied tick into the canvas", async () => {
    const h = canvasTransport(async () => [{ slot: 1, seq: 2, payload: { x: 1 } }]);
    h.handlers.ping({ slot: 1, seq: 1, kind: "doc" });
    h.handlers.ping({ slot: 1, seq: 2, kind: "data", patch: { x: 1 } });
    h.handlers.reconnect();
    await h.transport._canvasMirror.prime("s1");
    h.handlers.event(durableTick(2));
    assert.equal(h.ticks().length, 1, "neither the resync nor the durable copy is a new application");
    h.off();
});

test("session subscription forwards native task snapshots transiently and releases both live topics", () => {
    const { transport } = createTransport();
    const callbacks = new Map();
    const released = [];
    transport.api.subscribeSession = () => () => released.push("events");
    transport.api.subscribeCanvasLive = () => () => released.push("canvas");
    transport.api.subscribeLive = (sessionId, topic, handler) => {
        assert.equal(sessionId, "s1");
        callbacks.set(topic, handler);
        return () => released.push(topic);
    };
    const events = [];
    const off = transport.subscribeSession("s1", event => events.push(event));
    assert.deepEqual([...callbacks.keys()], ["turn", "native-tasks"]);
    const payload = { ownerId: "owner", revision: 4, phase: "live", tasks: [{ id: "call", status: "running" }] };
    callbacks.get("native-tasks")({ kind: "snapshot", seq: 9, updatedAt: "2026-09-08T00:00:00Z", data: payload });
    callbacks.get("native-tasks")({ kind: "signal" });
    assert.deepEqual(events, [{ eventType: "session.native_tasks_tick", sessionId: "s1", transient: true,
        liveSeq: 9, liveUpdatedAt: "2026-09-08T00:00:00Z", data: payload }]);
    callbacks.get("native-tasks")({ kind: "unavailable" });
    assert.deepEqual(events.at(-1).data, { phase: "unavailable" });
    off();
    assert.deepEqual(released, ["events", "canvas", "turn", "native-tasks"]);
});

test("placeSessionsInGroup posts sessionIds + groupId to the place route", async () => {
    const results = [{ rootSessionId: "a", placed: true, reason: null }];
    const { transport, calls } = createTransport({
        responses: [jsonResponse({ ok: true, result: results })],
    });
    const returned = await transport.placeSessionsInGroup(["a", "b"], "g1");
    assert.deepEqual(returned, results);
    assert.equal(calls[0].url, `https://portal.example.com${API_PREFIX}/management/session-groups/place`);
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].options.body), { groupId: "g1", sessionIds: ["a", "b"] });
});

test("placeSessionsInGroup normalizes undefined groupId to null (ungroup)", async () => {
    const { transport, calls } = createTransport({
        responses: [jsonResponse({ ok: true, result: [] })],
    });
    await transport.placeSessionsInGroup(["a"]);
    assert.deepEqual(JSON.parse(calls[0].options.body), { groupId: null, sessionIds: ["a"] });
});

test("move/assign alias wrappers return the per-root result array", async () => {
    const results = [{ rootSessionId: "a", placed: false, reason: "not_found" }];
    const { transport } = createTransport({
        responses: [
            jsonResponse({ ok: true, result: results }),
            jsonResponse({ ok: true, result: results }),
        ],
    });
    assert.deepEqual(await transport.moveSessionsToGroup(null, ["a"]), results);
    assert.deepEqual(await transport.assignSessionsToGroup("g1", ["a"]), results);
});

test("Stop and Steer forward every option, including the request id, unchanged", async () => {
    const { transport, calls } = createTransport({ responses: [
        jsonResponse({ ok: true, result: { outcome: "accepted", steerId: 9, turn: 2 } }),
        jsonResponse({ ok: true, result: { outcome: "stopped", turnIndex: 2, controlSeq: 10 } }),
    ] });
    assert.deepEqual(await transport.steerSessionTurn("s1", { text: "go", requestId: "r-1" }), { outcome: "accepted", steerId: 9, turn: 2 });
    assert.deepEqual(await transport.stopSessionTurn("s1", { requestId: "r-2", reason: "enough", timeoutMs: 5000 }),
        { outcome: "stopped", turnIndex: 2, controlSeq: 10 });
    assert.equal(calls[0].url, `https://portal.example.com${API_PREFIX}/management/sessions/s1/steer`);
    assert.deepEqual(JSON.parse(calls[0].options.body), { options: { text: "go", requestId: "r-1" } });
    assert.equal(calls[1].url, `https://portal.example.com${API_PREFIX}/management/sessions/s1/stop-turn`);
    assert.deepEqual(JSON.parse(calls[1].options.body), { options: { requestId: "r-2", reason: "enough", timeoutMs: 5000 } });
});

test("readWorkflow reads GET /sessions/:sessionId/workflow; only an absent run is left out of the query", async () => {
    const view = { workflowId: "s1", run: null };
    const { transport, calls } = createTransport({ responses: [
        jsonResponse({ ok: true, result: view }),
        jsonResponse({ ok: true, result: view }),
        jsonResponse({ ok: true, result: view }),
        jsonResponse({ ok: false, error: { code: "INVALID_REQUEST", message: "runId must be a run id of 1 to 256 characters." } }, { status: 400 }),
        jsonResponse({ ok: false, error: { code: "WORKFLOW_NOT_FOUND", message: "This session is not a Workflow." } }, { status: 404 }),
    ] });
    assert.deepEqual(await transport.readWorkflow("s1"), view);
    assert.deepEqual(await transport.readWorkflow("s1", { runId: null }), view);
    assert.deepEqual(await transport.readWorkflow("s1", { runId: "run-1" }), view);
    // An explicit empty run is sent, so the server validates it (400) instead of reading the live run.
    await assert.rejects(transport.readWorkflow("s1", { runId: "" }), (error) => error.code === "INVALID_REQUEST" && error.status === 400);
    await assert.rejects(transport.readWorkflow("agent-1"), (error) => error.code === "WORKFLOW_NOT_FOUND" && error.status === 404);
    assert.equal(calls[0].url, `https://portal.example.com${API_PREFIX}/sessions/s1/workflow`);
    assert.equal(calls[0].options.method, "GET");
    assert.equal(calls[0].options.body, undefined);
    assert.equal(calls[1].url, `https://portal.example.com${API_PREFIX}/sessions/s1/workflow`);
    assert.equal(calls[2].url, `https://portal.example.com${API_PREFIX}/sessions/s1/workflow?runId=run-1`);
    assert.equal(calls[3].url, `https://portal.example.com${API_PREFIX}/sessions/s1/workflow?runId=`);
    assert.equal(calls[4].url, `https://portal.example.com${API_PREFIX}/sessions/agent-1/workflow`);
});

test("readWorkflow sends a section's cursor, an execution id and a limit only when given; the read's refusals keep their codes", async () => {
    const page = { workflowId: "s1", runId: "R", section: "inbox", order: "newest_first", limit: 5, items: [], nextCursor: null };
    const { transport, calls } = createTransport({ responses: [
        jsonResponse({ ok: true, result: page }),
        jsonResponse({ ok: false, error: { code: "EXECUTION_NOT_FOUND", message: "Execution nx-9 is not a node execution of run R." } }, { status: 404 }),
        jsonResponse({ ok: false, error: { code: "WORKFLOW_CURSOR_INVALID", message: "This cursor is for another workflow." } }, { status: 400 }),
    ] });
    const cursor = { v: 1, workflowId: "s1", runId: "R", section: "inbox", order: "newest_first", after: { seq: "3" } };
    assert.deepEqual(await transport.readWorkflow("s1", { runId: "R", cursor, limit: 5, executionId: null }), page);
    await assert.rejects(transport.readWorkflow("s1", { executionId: "nx-9" }), (error) => error.code === "EXECUTION_NOT_FOUND" && error.status === 404);
    await assert.rejects(transport.readWorkflow("s1", { cursor: { ...cursor, workflowId: "other" } }),
        (error) => error.code === "WORKFLOW_CURSOR_INVALID" && error.status === 400);
    const first = new URL(calls[0].url);
    assert.equal(first.pathname, `${API_PREFIX}/sessions/s1/workflow`);
    assert.deepEqual([first.searchParams.get("runId"), JSON.parse(first.searchParams.get("cursor")), first.searchParams.get("limit"), first.searchParams.has("executionId")],
        ["R", cursor, "5", false]);
    assert.equal(new URL(calls[1].url).search, "?executionId=nx-9");
});

test("artifact transport forwards create-only uploads without changing overwrite defaults", async () => {
    const { transport, calls } = createTransport({ responses: [
        jsonResponse({ ok: true, result: { filename: "new.md" } }),
        jsonResponse({ ok: true, result: { filename: "existing.md" } }),
        jsonResponse({ ok: false, error: { code: "ARTIFACT_ALREADY_EXISTS", message: "Artifact already exists: raced.md" } }, { status: 409 }),
    ] });
    await transport.uploadArtifactContent("s1", "new.md", "new", "text/markdown", undefined, true);
    await transport.uploadArtifactContent("s1", "existing.md", "replacement", "text/markdown");
    assert.equal(JSON.parse(calls[0].options.body).ifAbsent, true);
    assert.equal(JSON.parse(calls[1].options.body).ifAbsent, false);
    await assert.rejects(
        transport.uploadArtifactContent("s1", "raced.md", "new", "text/markdown", undefined, true),
        error => error.code === "ARTIFACT_ALREADY_EXISTS" && error.status === 409,
    );
});

// Review of be5d3faf, bug 1: the page's capability came only from the bootstrap taken at start.
test("refreshWorkflowCapabilities reads a new bootstrap and keeps its workflows field as the transport's copy", async () => {
    const decision = { available: true, defaultModel: "team:decision", models: ["team:decision"], reason: null };
    const { transport, calls } = createTransport({ responses: [
        jsonResponse({ ok: true, mode: "remote", workflows: { testMode: false, decision } }),
        jsonResponse({ ok: true, mode: "remote", workflows: null }),
    ] });
    transport.bootstrap = { mode: "remote", workerCount: 3, workflows: { testMode: false, decision: { available: false, reason: "no_cluster_decision_default" } } };
    assert.deepEqual(await transport.refreshWorkflowCapabilities(), { testMode: false, decision });
    assert.equal(calls[0].url, `https://portal.example.com${API_PREFIX}/bootstrap`);
    assert.equal(calls[0].options.method, "GET");
    assert.deepEqual(await transport.getWorkflowCapabilities(), { testMode: false, decision });
    assert.equal(transport.getWorkerCount(), 3, "only the workflows field is replaced");
    assert.equal(await transport.refreshWorkflowCapabilities(), null);
});

// ── Canvas comments ─────────────────────────────────────────────────────

test("getCanvasCommentsFeature reads the bootstrap advert and fails closed without it", async () => {
    const { transport } = createTransport();
    for (const [bootstrap, available] of [
        [{ canvasComments: true }, true],
        [{ canvasComments: false }, false],
        [{ canvasComments: "true" }, false],
        [{}, false],
        [null, false],
    ]) {
        transport.bootstrap = bootstrap;
        assert.deepEqual(await transport.getCanvasCommentsFeature(), { available }, JSON.stringify(bootstrap));
    }
});

test("canvasComments sends the request through the API client", async () => {
    const answer = { ok: true, thread: { tid: "t1" } };
    const { transport, calls } = createTransport({ responses: [jsonResponse(answer)] });
    assert.deepEqual(await transport.canvasComments("s1", { op: "get", slot: 1, tid: "t1" }), answer);
    assert.equal(calls[0].url, `https://portal.example.com${API_PREFIX}/sessions/s1/canvas-comments`);
});

test("the portal transport declares canvas-comments on its socket only to a server that advertises them", async () => {
    for (const [bootstrap, features] of [
        [{ canvasComments: true }, ["canvas-comments"]],
        [{ canvasComments: false }, []],
        [{}, []],
    ]) {
        const { transport } = createTransport({ responses: [jsonResponse(bootstrap)] });
        assert.deepEqual(transport.api.socketFeatures, [], "nothing before the bootstrap");
        await transport.start();
        assert.deepEqual(transport.api.socketFeatures, features, JSON.stringify(bootstrap));
    }
});

test("cm/ socket events reach consumers as invalidations without a value", () => {
    const { handlers, events, off } = canvasTransport();
    const kv = [];
    events.length = 0;
    handlers.ping({ kind: "kv", slot: 2, key: "cm/t/t1", rev: 9, op: "put", value: { v: "should not be here" } });
    handlers.ping({ kind: "kv", slot: 2, key: "app/a", rev: 3, op: "put", value: { v: 1 } });
    for (const event of events) if (event.eventType === "session.canvas_kv") kv.push(event.data);
    assert.deepEqual(kv, [
        { slot: 2, key: "cm/t/t1", rev: 9, op: "put" },
        { slot: 2, key: "app/a", rev: 3, op: "put", value: { v: 1 } },
    ]);
    off();
});

test("a canvas subscription ack becomes a transient comment resync event, not a canvas tick", () => {
    const { handlers, events, off } = canvasTransport();
    events.length = 0;
    handlers.ping({ kind: "subscribed", sessionId: "s1" });
    assert.deepEqual(events, [{ eventType: "session.canvas_comments_resync", sessionId: "s1", transient: true }]);
    off();
});
