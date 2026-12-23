/**
 * read_agent_events: the `toolCall` object of shortened tool records, and
 * which events a page over 64 KB keeps (issue #592).
 *
 * The JSONB key order that causes the loss is covered through a real store in
 * test/local/read-agent-events-tool-call.test.js.
 *
 * Run: node --test test/unit/read-agent-events-tool-call.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createInspectTools } from "../../dist/inspect-tools.js";

const LONG = "x".repeat(5000);

/** A reader over in-memory `events`, numbered 1, 2, 3 and so on. */
function reader(events) {
    const rows = events.map((event, i) => ({ seq: i + 1, sessionId: "child", createdAt: new Date(0), ...event }));
    const catalog = {
        async getDescendantSessionIds() { return ["child"]; },
        async getSession() { return { sessionId: "child", isSystem: false }; },
        async getSessionEventsBefore(_id, before, limit) { return rows.filter((r) => r.seq < before).slice(-limit); },
    };
    const tool = createInspectTools({ catalog }).find((t) => t.name === "read_agent_events");
    return (args = {}) => tool.handler({ agent_id: "child", ...args }, { sessionId: "parent" });
}

test("a value the record does not hold is null, never guessed", async () => {
    const lookalike = { toolName: "fake", toolCallId: "call_fake", durableSessionId: "fake", success: true };
    const { events } = await reader([
        // The cut text holds the look-alike fields here, as real JSON keys.
        { eventType: "tool.execution_complete", data: { result: { a: lookalike, content: LONG } } },
        // A stored value of another type is returned as stored.
        { eventType: "tool.execution_complete", data: { result: LONG, toolName: { a: 1 }, toolCallId: 7, success: "true" } },
        { eventType: "tool.execution_complete", data: LONG },
        { eventType: "tool.execution_complete", data: [LONG] },
        { eventType: "tool.execution_start", data: { arguments: LONG } },
    ])();
    assert.match(events[0].data, /"toolName":"fake"/);
    const none = { toolName: null, toolCallId: null, durableSessionId: null };
    assert.deepEqual(events.map((e) => e.toolCall), [
        { ...none, success: null },
        { toolName: { a: 1 }, toolCallId: 7, durableSessionId: null, success: "true" },
        { ...none, success: null },
        { ...none, success: null },
        { ...none, omittedFields: ["arguments"] },
    ]);
});

test("the size limit applies to the identifying fields too", async () => {
    const [event] = (await reader([{
        eventType: "tool.execution_complete",
        data: { toolName: "bash", toolCallId: "i".repeat(70_000), durableSessionId: "child", success: true },
    }])()).events;
    assert.deepEqual(event.toolCall, {
        toolName: "bash", toolCallId: null, durableSessionId: "child", success: true, omittedFields: ["toolCallId"],
    });
});

test("every stored field up to 2,048 characters is returned whole, a longer one is named, and result is left out", async () => {
    // A JSON string is its text plus two quotes.
    const atLimit = "x".repeat(2046);
    const small = {
        rte: false,
        turnId: "7",
        sandboxed: null,
        causalDependencies: ["call_0"],
        error: { code: "failure", message: "exit 1" },
        toolTelemetry: { note: "a \"quoted\" value" },
        arguments: atLimit,
        aFieldAddedLater: 3,
    };
    const identity = { toolName: "bash", toolCallId: "call_1", durableSessionId: "child", success: false };
    const [event] = (await reader([{
        eventType: "tool.execution_complete",
        data: { ...identity, ...small, fileEdits: `${atLimit}x`, mcpMeta: { text: LONG }, result: { content: "ok" } },
    }])()).events;
    assert.equal(event._truncated, true);
    assert.deepEqual(event.toolCall, { ...identity, ...small, omittedFields: ["fileEdits", "mcpMeta"] });
});

test("a page over 64 KB keeps the newest events, and prevCursor is the oldest one returned", async () => {
    const read = reader(Array.from({ length: 20 }, () => ({ eventType: "assistant.message", data: { content: LONG } })));

    const first = await read();
    assert.deepEqual(first.events.map((e) => e.seq), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    assert.equal(first.prevCursor, 6);
    assert.equal(first.hasMore, true);

    const second = await read({ cursor: first.prevCursor });
    assert.deepEqual(second.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
    assert.equal(second.prevCursor, null);
    assert.equal(second.hasMore, false);
});

test("toolCall counts toward the 64 KB limit, and an event over it is returned alone", async () => {
    const wide = (fields) => ({
        eventType: "tool.execution_complete",
        data: { result: LONG, ...Object.fromEntries(Array.from({ length: fields }, (_, i) => [`field${i}`, "y".repeat(2000)])) },
    });
    const page = await reader(Array.from({ length: 20 }, () => wide(3)))();
    const size = page.events.reduce((sum, e) => sum + JSON.stringify(e).length, 0);
    assert.ok(size <= 64 * 1024, `the events hold ${size} characters`);
    assert.equal(page.prevCursor, page.events[0].seq);

    const read = reader([wide(1), wide(40)]);
    const first = await read();
    assert.deepEqual(first.events.map((e) => e.seq), [2]);
    assert.equal(first.prevCursor, 2);
    assert.deepEqual((await read({ cursor: 2 })).events.map((e) => e.seq), [1]);
});

test("a full page with no matching event still moves the cursor", async () => {
    const read = reader([
        { eventType: "tool.execution_start", data: { toolName: "bash" } },
        ...Array.from({ length: 3 }, () => ({ eventType: "assistant.message", data: { content: "hi" } })),
    ]);
    const page = await read({ limit: 3, event_types: ["tool.execution_start"] });
    assert.deepEqual(page.events, []);
    assert.equal(page.prevCursor, 2);
    assert.equal(page.hasMore, true);
});

test("tool events that are not shortened, and other shortened events, are unchanged", async () => {
    const short = { toolName: "bash", toolCallId: "call_1", success: true, result: { content: "ok" } };
    const { events } = await reader([
        { eventType: "tool.execution_complete", data: short },
        { eventType: "assistant.message", data: { toolName: "bash", content: LONG } },
        { eventType: "tool.execution_partial_result", data: { toolCallId: "call_1", partialOutput: LONG } },
    ])();
    const createdAt = new Date(0).toISOString();
    assert.deepEqual(events[0], { seq: 1, eventType: "tool.execution_complete", createdAt, data: short });
    assert.deepEqual(events.slice(1).map((e) => Object.keys(e)), [
        ["seq", "eventType", "createdAt", "data", "_truncated"],
        ["seq", "eventType", "createdAt", "data", "_truncated"],
    ]);
});
