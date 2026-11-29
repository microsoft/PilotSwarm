// Workflow Simplified stage 2.1c, FU-19: the screens say a failed step's words as the server made them from the whole
// stored error (`errorWords` on a read's visit, a failed run and a `workflow.state_failed` event), and read them from the
// error preview only for a read or an event of an earlier build. HN #2's shape: a preview cut before the script's error
// line still reads in the server's words.
//
// Run: node --test packages/app/ui/core/test/workflow-server-error-words.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { workflowServerErrorWords, workflowErrorWords } from "../src/workflow-error-words.js";
import { workflowFailure } from "../src/workflow-owner.js";
import { workflowNodeNow, workflowNodeResult } from "../src/workflow-node-summary.js";
import { projectWorkflow } from "../src/workflow-view.js";
import { readModel } from "./workflow-fixtures.mjs";

process.env.TZ = "UTC";

const WORDS = "the script stopped with an error: Unknown model: gpt-imaginary";
// Review 2026-11-28 (UX-A7): an earlier server's words keep their lead; one error says one string, without it.
const SAID = "Unknown model: gpt-imaginary";
// A preview cut at 500 characters before the error line (keys in sorted order: details.stderr first, its stack first).
const CUT = JSON.stringify(JSON.stringify({ code: "execution_failed", details: { exitCode: 1, stderr: `${"    at frame (file:///x.mjs:1:1)\n".repeat(30)}Error: Unknown model: gpt-imaginary` },
    message: "The script exited with code 1." })).slice(0, 499) + "…";

test("the server's words first; the preview's only without them", () => {
    assert.equal(workflowServerErrorWords({ errorWords: WORDS, errorPreview: CUT }, "errorPreview", "script"), SAID);
    assert.notEqual(workflowErrorWords(CUT), WORDS, "the cut preview alone cannot say the line");
    assert.equal(workflowServerErrorWords({ errorPreview: "\"{\\\"code\\\":\\\"timed_out\\\",\\\"message\\\":\\\"Too slow.\\\"}\"" }), "Too slow.");
    assert.equal(workflowServerErrorWords({ errorWords: WORDS, error: JSON.stringify({ code: "execution_failed", message: "x",
        details: { exitCode: 1, stderr: "Error: x" } }) }, "error", "script"), SAID);
    assert.equal(workflowServerErrorWords({ error: "the feed did not answer" }, "error"), "the feed did not answer");
    assert.equal(workflowServerErrorWords(null), null);
});

test("a failed run's headline and the Node panel's result say the server's words; Now says the shortest reason (OF-S2-2)", () => {
    const states = [
        { id: "poll", type: "script", outcomes: ["ok"], next: { ok: "done" } },
        { id: "done", type: "terminal", outcome: "succeeded" },
    ];
    const visit = { nodeExecutionId: "nx-poll-1", stateId: "poll", ordinal: 1, state: "completed", outcome: "execution_failed", resultKind: "runtime_error",
        winner: "effect", attempts: 0, kvRevision: 1, enteredAt: "2026-11-07T05:00:00.000Z", endedAt: "2026-11-07T05:00:02.000Z", errorPreview: CUT, errorWords: WORDS };
    const run = { runId: "run-1", mode: "live", status: "failed", outcome: null, terminalState: null, output: null, kvRevision: 1, kv: "{}",
        error: JSON.stringify({ code: "execution_failed", message: "State poll failed.", details: { nodeExecutionId: "nx-poll-1" } }),
        errorWords: "State poll failed.", nodeExecutions: [visit], inbox: [], outbox: [] };
    const failure = workflowFailure(run, { graph: { states } });
    assert.equal(failure.headline, `poll failed: ${SAID}`);
    assert.equal(failure.executionId, "nx-poll-1");
    const model = readModel({ graph: { revision: 1, initial: "poll", states }, runs: [{ runId: "run-1", mode: "live", status: "failed", revision: 1, outcome: null }], run });
    const node = projectWorkflow({ readModel: model }).nodes.find(item => item.id === "poll");
    assert.equal(node.current?.errorWords ?? node.executions?.at(-1)?.errorWords, WORDS);
    // The words are said once, in the result; Now says the shortest reason and the time.
    assert.match(workflowNodeNow(node, node.current ?? node.executions.at(-1)), /^Failed · execution failed · \S/);
    assert.match(workflowNodeResult(node, node.current ?? node.executions.at(-1)).text, new RegExp(`^${SAID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("a step's failure event carries its words to the graph before its read", () => {
    const states = [
        { id: "poll", type: "script", outcomes: ["ok"], next: { ok: "done" } },
        { id: "done", type: "terminal", outcome: "succeeded" },
    ];
    const at = "2026-11-07T05:00:00.000Z";
    const events = [
        { seq: 1, eventType: "workflow.started", createdAt: at, data: { runId: "run-1", mode: "live", revision: 1, definitionHash: "h", name: "n", version: "1.0.0",
            initial: "poll", states } },
        { seq: 2, eventType: "workflow.state_started", createdAt: at, data: { runId: "run-1", nodeExecutionId: "nx-poll-1", stateId: "poll", step: 1 } },
        { seq: 3, eventType: "workflow.state_failed", createdAt: at, data: { runId: "run-1", nodeExecutionId: "nx-poll-1", stateId: "poll", step: 1,
            outcome: "execution_failed", resultKind: "runtime_error", error: CUT, errorWords: WORDS } },
    ];
    const projection = projectWorkflow({ definition: { initial: "poll", states }, events });
    const node = projection.nodes.find(item => item.id === "poll");
    const execution = node.current ?? node.executions?.at(-1);
    assert.equal(execution?.errorWords, WORDS);
});

// Review of 3b8103ae3 (ruling 11): one authoritative sentence. The legacy script lead is dropped only from a proven script
// error; the error's code is never in the main text (it stays in the whole error); a terminal-only failure says its end
// event's summary wherever its events are passed (banner, both lists, TUI).
test("ruling 11: the legacy lead goes only from a proven script error, and the code stays out of the main text", () => {
    const lead = "the script stopped with an error: not a script";
    assert.equal(workflowServerErrorWords({ errorWords: lead, errorPreview: JSON.stringify({ code: "tool_failed", message: "m" }) }), lead,
        "a non-script error keeps its own words");
    assert.equal(workflowServerErrorWords({ errorWords: lead, errorPreview: JSON.stringify({ code: "execution_failed", message: "m",
        details: { exitCode: 1, stderr: "Error: not a script" } }) }, "errorPreview", "script"), "not a script", "a script's error loses the lead");
    // Fix 2 (ruling 10): an agent or effect also fails execution_failed; without a script's exit code or stderr it keeps its words.
    assert.equal(workflowServerErrorWords({ errorWords: lead, errorPreview: JSON.stringify({ code: "execution_failed", message: "m" }) }), lead,
        "a non-script execution_failed keeps its own words");
    assert.equal(workflowServerErrorWords({ errorWords: lead, errorPreview: JSON.stringify({ code: "execution_failed", message: "m",
        details: { childSessionId: "s-1" } }) }), lead, "an agent's execution_failed keeps its own words");
    const node = { id: "notify", type: "send", runs: 1 };
    const visit = { id: "nx-1", status: "completed", resultKind: "runtime_error", outcome: "send_failed",
        errorPreview: JSON.stringify({ code: "send_failed", message: "The parent session is gone." }) };
    const result = workflowNodeResult(node, visit);
    assert.equal(result.text, "The parent session is gone.");
    assert.ok(!result.text.includes("send_failed"), "no code in the sentence");
});

test("ruling 11: a terminal-only failure reads its end event's summary with events, the same for every screen", async () => {
    const { workflowFailedSummary } = await import("../src/workflow-owner.js");
    const run = { runId: "run-9", status: "failed", terminalState: "gave_up", outcome: "failed", nodeExecutions: [] };
    const events = [
        { eventType: "workflow.failed", data: { runId: "run-8", summary: "older run" } },
        { eventType: "workflow.failed", data: { runId: "run-9", summary: "check failed: The input asked for a failure." } },
    ];
    assert.equal(workflowFailedSummary(events, "run-9"), "check failed: The input asked for a failure.");
    const banner = workflowFailure(run, { summary: workflowFailedSummary(events, "run-9") }).headline;
    assert.equal(workflowFailure(run, { events }).headline, banner);
    assert.equal(banner, "check failed: The input asked for a failure.");
    assert.equal(workflowFailure(run).headline, "Ended at gave_up · failed", "without events it says what is known");
});

// Fix 3 (ruling 3): the lead goes only when the definition says the step is a script. An agent's execution_failed may carry
// a child process's stderr and exit code (its details are free-form), and keeps its words.
test("fix 3 R3: an agent's execution_failed with stderr and an exit code keeps its words; a script's loses the lead", () => {
    const lead = "the script stopped with an error: The model refused the request.";
    const error = JSON.stringify({ code: "execution_failed", message: "The agent's tool failed.",
        details: { exitCode: 1, stderr: "Error: The model refused the request." } });
    const states = [
        { id: "review", type: "agent", next: { ok: "build" } },
        { id: "build", type: "script", outcomes: ["ok"], next: { ok: "done" } },
        { id: "done", type: "terminal", outcome: "succeeded" },
    ];
    const visit = stateId => ({ id: `nx-${stateId}-1`, nodeExecutionId: `nx-${stateId}-1`, stateId, status: "completed", state: "completed",
        resultKind: "runtime_error", outcome: "execution_failed", errorPreview: error, errorWords: lead });
    const failedAt = stateId => ({ runId: "run-1", status: "failed", terminalState: stateId, outcome: null, nodeExecutions: [visit(stateId)],
        error: JSON.stringify({ code: "execution_failed", message: "m", details: { nodeExecutionId: `nx-${stateId}-1` } }) });
    // The agent: the Node's result and the run's sentence keep the words as the server made them.
    assert.equal(workflowServerErrorWords(visit("review"), "errorPreview", "agent"), lead);
    assert.equal(workflowNodeResult({ id: "review", type: "agent", kind: "agent" }, visit("review")).text, lead);
    assert.equal(workflowFailure(failedAt("review"), { graph: { states } }).headline, `review failed: ${lead}`);
    // The script: the lead goes, on the Node and in the run's sentence.
    assert.equal(workflowNodeResult({ id: "build", type: "script", kind: "script" }, visit("build")).text, "The model refused the request.");
    assert.equal(workflowFailure(failedAt("build"), { graph: { states } }).headline, "build failed: The model refused the request.");
});
