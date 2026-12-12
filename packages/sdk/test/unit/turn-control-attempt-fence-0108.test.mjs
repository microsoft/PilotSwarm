/**
 * Unit tests for CMS migration 0108 (attempt-scoped turn-control writeback fence)
 * and PgSessionCatalog SQL parameter dispatch. Pure, no database.
 *
 * Run: node --test packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import { PgSessionCatalog } from "../../dist/cms.js";

test("migration 0108 is registered after 0107, escapes quoted schemas, and keeps attempt args optional", () => {
    const migrations = CMS_MIGRATIONS('pilot"swarm');
    const versions = migrations.map((m) => m.version);
    const m0108 = migrations.find((m) => m.version === "0108");
    assert.ok(m0108, "migration 0108 must be registered");
    assert.equal(m0108.name, "turn_control_attempt_fence");
    assert.equal(versions.indexOf("0108"), versions.indexOf("0107") + 1, "0108 must directly follow 0107");

    const sql = m0108.sql ?? m0108.steps?.join("\n") ?? "";
    assert.ok(sql.includes('"pilot""swarm".'), "0108 must escape double quotes in schema names");
    assert.ok(!sql.includes('"pilot"swarm"'), "0108 must not leave schema names unescaped");
    assert.match(sql, /ADD COLUMN IF NOT EXISTS active_turn_attempt TEXT/i);
    assert.match(sql, /p_attempt\s+TEXT\s+DEFAULT\s+NULL/i);
    assert.match(sql, /p_attempt_id\s+TEXT\s+DEFAULT\s+NULL/i);
    assert.match(sql, /cms_turn_lifetime_reset/i);
    assert.match(sql, /cms_archive_system_session_for_restart/i);
});

test("PgSessionCatalog.turnStart sends 4 args when attemptId is omitted and 5 args when supplied", async () => {
    const catalog = Object.create(PgSessionCatalog.prototype);
    catalog.sql = { fn: { turnStart: "x.cms_turn_start" } };
    const seen = [];
    catalog.pool = {
        query: async (text, values) => {
            seen.push({ text, values });
            return { rows: [{ r: { stopped: false, controls: [] } }] };
        },
    };

    await catalog.turnStart("s1", 5, [], "w1");
    await catalog.turnStart("s1", 5, [], "w1", "att-a");

    assert.equal(seen[0].values.length, 4);
    assert.doesNotMatch(seen[0].text, /\$5/);
    assert.equal(seen[1].values.length, 5);
    assert.equal(seen[1].values[4], "att-a");
    assert.match(seen[1].text, /\$5::text/);
});

test("PgSessionCatalog.completeTurnWriteback sends 23 args when attemptId is omitted and 24 args when supplied", async () => {
    const catalog = Object.create(PgSessionCatalog.prototype);
    catalog.sql = { fn: { completeTurnWriteback: "x.cms_complete_turn_writeback" } };
    const seen = [];
    catalog.pool = {
        query: async (text, values) => {
            seen.push({ text, values });
            return { rows: [{ has_controls: false }] };
        },
    };

    const base = {
        sessionId: "s1",
        agentId: null,
        model: "m",
        reasoningEffort: null,
        turnIndex: 5,
        startedAt: new Date(),
        endedAt: new Date(),
        durationMs: 1,
        tokensInput: 0,
        tokensOutput: 0,
        tokensCacheRead: 0,
        tokensCacheWrite: 0,
        toolCalls: 0,
        toolErrors: 0,
        toolNames: [],
        resultType: "completed",
        errorMessage: null,
        workerNodeId: "w1",
        state: "idle",
        lastActiveAt: new Date(),
        lastError: null,
        waitReason: null,
        currentIteration: 5,
    };

    await catalog.completeTurnWriteback(base);
    await catalog.completeTurnWriteback({ ...base, attemptId: "att-a" });

    assert.equal(seen[0].values.length, 23);
    assert.doesNotMatch(seen[0].text, /\$24/);
    assert.equal(seen[1].values.length, 24);
    assert.equal(seen[1].values[23], "att-a");
    assert.match(seen[1].text, /\$24::text/);
});
