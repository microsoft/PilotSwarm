/**
 * Unit tests for CMS migration 0110 (session_events_after_seq_zero) and
 * initial-cursor behavior in WebPilotSwarmSession and PilotSwarmSession.
 * Pure, no database.
 *
 * Run: node --test packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { WebPilotSwarmSession } from "../../dist/web/web-client.js";
import { PilotSwarmSession } from "../../dist/client.js";

test("migration 0110 is registered after 0109, escapes quoted schemas, and replaces both cms_get_session_events overloads", () => {
    const migrations = CMS_MIGRATIONS("pilot\"swarm");
    const versions = migrations.map((m) => m.version);
    const m0110 = migrations.find((m) => m.version === "0110");
    assert.ok(m0110, "migration 0110 must be registered");
    assert.equal(m0110.name, "session_events_after_seq_zero");
    assert.equal(versions.indexOf("0110"), versions.indexOf("0109") + 1, "0110 must directly follow 0109");

    const sql = m0110.sql ?? m0110.steps?.join("\n") ?? "";
    assert.ok(sql.includes("\"pilot\"\"swarm\"."), "0110 must escape double quotes in schema names");
    assert.ok(!sql.includes("\"pilot\"swarm\""), "0110 must not leave schema names unescaped");

    // Both 3-arg and 4-arg overloads must use CREATE OR REPLACE with p_after_seq >= 0
    assert.match(sql, /CREATE OR REPLACE FUNCTION "pilot""swarm"\.cms_get_session_events\(\s*p_session_id\s+TEXT,\s*p_after_seq\s+BIGINT,\s*p_limit\s+INT\s*\)\s*RETURNS SETOF "pilot""swarm"\.session_events/i);
    assert.match(sql, /CREATE OR REPLACE FUNCTION "pilot""swarm"\.cms_get_session_events\(\s*p_session_id\s+TEXT,\s*p_after_seq\s+BIGINT,\s*p_limit\s+INT,\s*p_event_types\s+TEXT\[\]\s*\)\s*RETURNS SETOF "pilot""swarm"\.session_events/i);
    const geMatches = sql.match(/IF\s+p_after_seq\s+IS\s+NOT\s+NULL\s+AND\s+p_after_seq\s*>=\s*0\s+THEN/gi) || [];
    assert.equal(geMatches.length, 2, "both 3-arg and 4-arg overloads must check p_after_seq >= 0");
    assert.doesNotMatch(sql, /DROP FUNCTION/i, "0110 must preserve signatures without dropping functions");
});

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
    // Allow initial _catchUp() to complete
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(calls.length, 1, "first connect must perform initial catch-up");
    assert.equal(calls[0].op, "getSessionEvents");
    assert.equal(calls[0].params.afterSeq, undefined, "initial catch-up must omit afterSeq instead of sending 0");
    assert.deepEqual(seen, [99, 100]);

    // Trigger reconnect catch-up now that lastSeenSeq = 100
    reconnectHandler();
    await new Promise((r) => setTimeout(r, 20));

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
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(calls.length, 1, "first poll must run on subscribe");
    assert.equal(calls[0].afterSeq, undefined, "initial poll must pass undefined instead of 0");
    assert.deepEqual(seen, [81, 82]);

    // Trigger a wake for seq 83
    session._wake(83);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(calls.length, 2, "subsequent wake must poll forward");
    assert.equal(calls[1].afterSeq, 82, "subsequent poll must pass positive lastSeenSeq");
    assert.deepEqual(seen, [81, 82, 83]);

    off();
});
