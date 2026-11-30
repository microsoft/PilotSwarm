import test from "node:test";
import assert from "node:assert/strict";
import {
    WORKFLOW_LOG_LIMIT,
    workflowActivity,
    workflowLogEvents,
    workflowLogWindow,
    workflowLogWindowedActivity,
} from "../src/workflow-view.js";

function makeEvents(count = 500, { runId = "run-live", testRunId = "run-test" } = {}) {
    const events = [];
    const baseMs = Date.UTC(2026, 10, 29, 12, 0, 0);
    events.push({
        seq: 1,
        eventType: "workflow.started",
        createdAt: new Date(baseMs).toISOString(),
        data: { runId, mode: "live", definitionName: "deploy", version: 1 },
    });
    events.push({
        seq: 2,
        eventType: "workflow.started",
        createdAt: new Date(baseMs + 1000).toISOString(),
        data: { runId: testRunId, mode: "test", definitionName: "deploy", version: 1 },
    });
    let seq = 3;
    for (let i = 0; i < count; i += 1) {
        const execId = `exec-${i}`;
        events.push({
            seq: seq++,
            eventType: "workflow.state_started",
            createdAt: new Date(baseMs + seq * 1000).toISOString(),
            data: { runId, nodeExecutionId: execId, stateId: `step_${i % 10}`, ordinal: i + 1 },
        });
        if (i % 5 === 0) {
            events.push({
                seq: seq++,
                eventType: "workflow.state_reused",
                createdAt: new Date(baseMs + seq * 1000).toISOString(),
                data: { runId, nodeExecutionId: execId, stateId: `step_${i % 10}`, reusedFrom: { workflowId: "wf-prev" } },
            });
        }
        if (i % 17 === 0) {
            // Test-run noise that must be filtered out
            events.push({
                seq: seq++,
                eventType: "workflow.state_started",
                createdAt: new Date(baseMs + seq * 1000).toISOString(),
                data: { runId: testRunId, nodeExecutionId: `test-exec-${i}`, stateId: "test_step", ordinal: 1 },
            });
        }
        if (i % 25 === 0) {
            // Unscoped workflow notice (runId null)
            events.push({
                seq: seq++,
                eventType: "workflow.paused",
                createdAt: new Date(baseMs + seq * 1000).toISOString(),
                data: { reason: "operator pause", actor: { name: "Ada" } },
            });
        }
        // Unrelated non-workflow event
        events.push({
            seq: seq++,
            eventType: "assistant.message",
            createdAt: new Date(baseMs + seq * 1000).toISOString(),
            data: { content: "ignored" },
        });
    }
    return events;
}

test("workflowLogWindowedActivity matches legacy workflowLogWindow(workflowActivity(workflowLogEvents(...))) bit-for-bit", () => {
    const events = makeEvents(320);
    const runs = [{ runId: "run-live", mode: "live" }];

    const checkParity = (opts) => {
        const expected = workflowLogWindow(
            workflowActivity(workflowLogEvents(events, { runId: opts.runId, runs: opts.runs }), { runId: null, limit: Infinity }),
            opts.current,
            opts.limit ?? WORKFLOW_LOG_LIMIT,
        );
        const actual = workflowLogWindowedActivity(events, opts);
        assert.deepEqual(actual, expected);
    };

    checkParity({ runId: "run-live", runs, current: null });
    checkParity({ runId: "run-live", runs, current: "exec-315" });
    checkParity({ runId: "run-live", runs, current: "exec-50" });
    checkParity({ runId: "run-live", runs, current: "exec-0" });
    checkParity({ runId: "run-live", runs, current: "exec-missing" });
    checkParity({ runId: "run-live", runs: null, current: "exec-40" });
    checkParity({ runId: "run-test", runs: null, current: null });
    checkParity({ runId: "run-live", runs, current: "exec-100", limit: 25 });
});

test("workflowLogWindowedActivity slices 5,000 events in O(limit) formatting time", () => {
    const events = makeEvents(2500); // > 5,000 raw events including state_reused/notices
    const runs = [{ runId: "run-live", mode: "live" }];

    const t0 = performance.now();
    const res = workflowLogWindowedActivity(events, { runId: "run-live", runs, current: null, limit: WORKFLOW_LOG_LIMIT });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.rows.length, WORKFLOW_LOG_LIMIT);
    assert.equal(res.found, false);
    assert.equal(res.around, false);
    assert.ok(elapsedMs < 60, `Expected windowed workflow log over 5,000+ events in < 60ms, got ${elapsedMs.toFixed(1)}ms`);
});
