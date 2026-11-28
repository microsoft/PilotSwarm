// Review 2026-11-28 (R2): ▶ in Next and "took" in a Decision's verdict mark only the route the visit shown took, from
// evidence: the visit that followed it in its own scope, or the run's terminal step for the last root visit. One helper
// (workflowRouteTaken) gives both, for the portal and the TUI.
//
// Run: node --test packages/app/ui/core/test/workflow-route-taken.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { workflowNodeNext, workflowRouteTaken } from "../src/workflow-node-summary.js";
import { workflowDecisionSummary } from "../src/workflow-decision.js";

const at = minute => `2026-11-28T19:${String(minute).padStart(2, "0")}:00.000Z`;
const visit = (id, stateId, minute, extra = {}) => ({ id, stateId, status: "completed", enteredAt: at(minute), completedAt: at(minute), ...extra });
const DECISION = { id: "route", type: "decision", kind: "decision", question: { type: "choice" }, confidence: { minimumProbability: 0.8 },
    next: { engineering: "fix", billing: "refund", uncertain: "human", failure: "recover" } };
const UNCERTAIN = JSON.stringify({ questionType: "choice", outcome: "uncertain", selection: "engineering", confidence: 0.67,
    probabilities: { engineering: 0.67, billing: 0.33 }, policy: { minimumProbability: 0.8, uncertain: true }, model: { qualified: "p:ps-decision-1-1" } });

test("R2: a supplied or reused re-run visit took the route its successor shows", () => {
    const supplied = visit("d1", "route", 1, { outcome: "billing", supplied: { by: "person" } });
    const reused = visit("d2", "route", 1, { outcome: "engineering", reused: { fromRunId: "r1" } });
    assert.equal(workflowRouteTaken(DECISION, supplied, [supplied, visit("n1", "refund", 2)]), "billing");
    assert.equal(workflowRouteTaken(DECISION, reused, [reused, visit("n1", "fix", 2, { predecessorId: "d2" })]), "engineering");
    // A successor that names another visit as its predecessor is no evidence for this one.
    assert.equal(workflowRouteTaken(DECISION, reused, [reused, visit("n1", "fix", 2, { predecessorId: "other" })]), null);
});

test("R2: a failure's fallback edge is the route taken, and Next marks it", () => {
    const failed = visit("d1", "route", 1, { resultKind: "runtime_error", outcome: null });
    const taken = workflowRouteTaken(DECISION, failed, [failed, visit("n1", "recover", 2)]);
    assert.equal(taken, "failure");
    const next = workflowNodeNext(DECISION, taken);
    assert.deepEqual(next.lines.filter(line => line.taken).map(line => line.label), ["failure"]);
    assert.ok(next.lines.find(line => line.label === "failure").text.startsWith("▶ "));
});

test("R2: a completed run that did not advance shows no ▶ and no took", () => {
    const ended = visit("d1", "route", 1, { resultKind: "business", outcome: "uncertain", outputPreview: UNCERTAIN });
    const taken = workflowRouteTaken(DECISION, ended, [ended]);
    assert.equal(taken, null);
    assert.equal(workflowNodeNext(DECISION, taken).lines.some(line => line.taken || line.text.startsWith("▶")), false);
    assert.doesNotMatch(workflowDecisionSummary(DECISION, ended, { taken }).text, /took/);
    // The run ended at a terminal step one route names: that is the evidence, for "took" and ▶ alike.
    const end = workflowRouteTaken(DECISION, ended, [ended], { terminalState: "human" });
    assert.equal(end, "uncertain");
    assert.match(workflowDecisionSummary(DECISION, ended, { taken: end }).text, /^Uncertain · took human \(engineering 67%, needs 80%\)/);
    // A visit read without times is still the root's last when it is its only visit; not when another root visit exists.
    const untimed = { id: "d1", stateId: "route", status: "completed", outcome: "uncertain" };
    assert.equal(workflowRouteTaken(DECISION, untimed, [untimed], { terminalState: "human" }), "uncertain");
    assert.equal(workflowRouteTaken(DECISION, untimed, [untimed, { id: "x", stateId: "fix", status: "completed" }], { terminalState: "human" }), null);
    // A visit still running took none.
    assert.equal(workflowRouteTaken(DECISION, { ...ended, status: "pending" }, [ended, visit("n1", "human", 2)]), null);
});

test("R2: in a multi-visit replay, each visit's route is its own, as the moment shown has it", () => {
    const first = visit("d1", "route", 1, { outcome: "engineering" });
    const fix = visit("f1", "fix", 2);
    const second = visit("d2", "route", 3, { outcome: "billing" });
    const refund = visit("r1", "refund", 4);
    const visits = [first, fix, second, refund];
    assert.equal(workflowRouteTaken(DECISION, first, visits), "engineering");
    assert.equal(workflowRouteTaken(DECISION, second, visits), "billing");
    // Replayed before the second visit's successor was entered: not yet taken, even with the run's end known.
    assert.equal(workflowRouteTaken(DECISION, second, visits, { atMs: Date.parse(at(3)) }), null);
    // A visit in another scope (a branch) is not the root visit's successor.
    const branchVisit = visit("b1", "refund", 2, { branch: { parallelNodeExecutionId: "p1", index: 0 } });
    assert.equal(workflowRouteTaken(DECISION, first, [first, branchVisit]), null);
});
