import test from "node:test";
import assert from "node:assert/strict";
import { createSessionManagerProxy } from "../../dist/session-proxy.js";
import { sessionTimestampMillis, formatSessionTimestamp } from "../../dist/session-list-timestamps.js";

test("legacy listSessions proxy inputs are unchanged on the wire", () => {
    const manager = createSessionManagerProxy({
        scheduleActivity: (name, input) => ({ name, input: JSON.stringify(input) }),
    });
    assert.deepEqual(manager.listSessions(), { name: "listSessions", input: "{}" });
    assert.deepEqual(manager.listSessions({ includeSystem: true, ownerQuery: "Alice", ownerKind: undefined }), {
        name: "listSessions", input: '{"includeSystem":true,"ownerQuery":"Alice"}',
    });
    assert.deepEqual(manager.listSessions({ includeTimestamps: true }), {
        name: "listSessions", input: '{"includeTimestamps":true}',
    });
});

test("timestamp conversion uses milliseconds and normalizes ISO offsets to UTC", () => {
    assert.equal(formatSessionTimestamp(1789680000123), "2026-09-17T21:20:00.123Z");
    assert.equal(formatSessionTimestamp(0), "1970-01-01T00:00:00.000Z");
    assert.equal(formatSessionTimestamp("2026-09-17T10:32:04+01:00"), "2026-09-17T09:32:04.000Z");
    assert.equal(sessionTimestampMillis("1970-01-01T00:00:00Z"), 0);
});

test("invalid or absent times cannot invent an epoch or fail an entire result", () => {
    for (const value of [undefined, null, "", "invalid", "0", "123", "2026-09-17T10:32:04", NaN, Infinity, -Infinity, 1e20, {}, true]) {
        assert.equal(formatSessionTimestamp(value), "unknown");
        assert.ok(Number.isNaN(sessionTimestampMillis(value)));
    }
});
