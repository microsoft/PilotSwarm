/**
 * Unit tests for E05:
 * - HTTP 409 RERUN_HISTORY_PRUNED status mapping on all SDK surfaces
 * - rerun.ts C8 maxNodeExecutions compatibility on unlimited vs finite target revisions
 * - prepareRerunStart freezes the source run (freezeRerunSource) before claim / key reads
 * - readWorkflowRerunPlan refuses pruned runs with RERUN_HISTORY_PRUNED before reading keys
 * - readWorkflowModel exposes run.prunedExecutions (> 0 only), preserves keyset paging to the
 *   retention floor, and returns 404 EXECUTION_NOT_FOUND for pruned execution ids
 */
import test from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { workflowCommandStatus } from "../../dist/workflow/human-commands.js";
import { WORKFLOW_RERUN_READ_STATUS, workflowReadStatus } from "../../dist/workflow/read-pages.js";
import { checkRerunCompatibility } from "../../dist/workflow/rerun.js";
import { readWorkflowRerunPlan, startSessionWorkflowDefinition } from "../../dist/workflow/session-definitions.js";
import { nodeExecutionIdFor, WorkflowStoreError } from "../../dist/workflow/store.js";
import { readWorkflowModel } from "../../dist/workflow/tools.js";

function loopYaml(maxNodeExecutions) {
    return `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata:
  name: unlimited-surface-test
  version: "1.0.0"
limits:
  maxNodeExecutions: ${maxNodeExecutions}
initial: tick
states:
  tick:
    type: script
    runtime: node
    source: |
      export default async function () {
        return { outcome: "again", output: { step: 1 } };
      }
    outcomes: [again, done]
    transition:
      next:
        again: pause
        done: finish
  pause:
    type: wait
    seconds: 10
    transition:
      next:
        elapsed: tick
  finish:
    type: terminal
    outcome: succeeded
`.trim();
}

function mustCompile(yaml) {
    const res = compileWorkflow(yaml);
    assert.equal(res.valid, true, JSON.stringify(res.diagnostics));
    return res;
}

function makeKey(overrides) {
    const runId = overrides.runId ?? "run-src";
    const scopeId = overrides.scopeId ?? "root";
    const nodeId = overrides.nodeId ?? "tick";
    const ordinal = overrides.ordinal ?? 1;
    const nodeExecutionId = overrides.nodeExecutionId ?? nodeExecutionIdFor(runId, scopeId, nodeId, ordinal);
    return {
        nodeExecutionId,
        runId,
        scopeId,
        nodeId,
        ordinal,
        nodeType: nodeId === "pause" ? "wait" : "script",
        predecessorId: null,
        arrivalRoute: null,
        state: "completed",
        outcome: nodeId === "pause" ? "elapsed" : "again",
        resultKind: "business",
        winner: "effect",
        kvRevision: 1,
        enteredAt: new Date("2026-12-19T00:00:00.000Z"),
        completedAt: new Date("2026-12-19T00:00:01.000Z"),
        inputSha256: `in-${nodeId}-${ordinal}`,
        carrySha256: null,
        hasCarry: false,
        carryByteLength: 0,
        byteLength: 512,
        reusedFromExecutionId: null,
        reusedFromRunId: null,
        reusedFromWorkflowSessionId: null,
        suppliedFromExecutionId: null,
        suppliedFromRunId: null,
        suppliedFromWorkflowSessionId: null,
        suppliedNote: null,
        spawnChildWorkflowId: null,
        spawnChildCancelledBySourceEnd: false,
        spawnChildHasNotice: true,
        ...overrides,
    };
}

function chainKeys(specs, runId = "run-src") {
    const out = [];
    let prev = null;
    for (let i = 0; i < specs.length; i += 1) {
        const s = specs[i];
        const k = makeKey({
            runId,
            predecessorId: prev ? prev.nodeExecutionId : null,
            enteredAt: new Date(Date.parse("2026-12-19T00:00:00.000Z") + i * 10_000),
            completedAt: new Date(Date.parse("2026-12-19T00:00:01.000Z") + i * 10_000),
            ...s,
        });
        out.push(k);
        prev = k;
    }
    return out;
}

function makeRunRow(overrides = {}) {
    return {
        runId: "run-1",
        workflowSessionId: "wf-1",
        revision: 1,
        mode: "live",
        status: "stopped",
        controllerVersion: "1.3.0",
        controllerInstanceId: "ctrl-1",
        startOperationId: "start:op-1",
        inputs: {},
        kv: {},
        kvRevision: 1,
        terminalNodeId: null,
        terminalOutcome: null,
        terminalOutput: null,
        terminalError: null,
        pausedFrom: null,
        stop: null,
        deadlineAt: null,
        agentModels: null,
        rerunOfWorkflowSessionId: null,
        rerunOfRunId: null,
        rerunFromExecutionId: null,
        rerunMode: null,
        rerunResume: null,
        rerunResumedAt: null,
        prunedExecutions: 0,
        prunedOrdinalFloors: {},
        rerunFrozen: false,
        createdAt: new Date("2026-12-19T00:00:00.000Z"),
        updatedAt: new Date("2026-12-19T01:00:00.000Z"),
        finishedAt: new Date("2026-12-19T01:00:00.000Z"),
        ...overrides,
    };
}

function makeNodeRow(overrides = {}) {
    const runId = overrides.runId ?? "run-1";
    const nodeId = overrides.nodeId ?? "tick";
    const ordinal = overrides.ordinal ?? 1;
    return {
        nodeExecutionId: overrides.nodeExecutionId ?? nodeExecutionIdFor(runId, "root", nodeId, ordinal),
        runId,
        workflowSessionId: overrides.workflowSessionId ?? "wf-1",
        nodeId,
        nodeType: nodeId === "pause" ? "wait" : "script",
        scopeId: "root",
        ordinal,
        predecessorId: null,
        unlinkedPredecessorId: null,
        arrivalRoute: null,
        state: "completed",
        winner: "effect",
        outcome: nodeId === "pause" ? "elapsed" : "again",
        resultKind: "business",
        input: {},
        output: { step: ordinal },
        error: null,
        kvRevision: 1,
        effectAttempts: 1,
        deadlineAt: null,
        receive: null,
        enteredAt: new Date(Date.parse("2026-12-19T00:00:00.000Z") + ordinal * 1_000),
        completedAt: new Date(Date.parse("2026-12-19T00:00:00.500Z") + ordinal * 1_000),
        reusedFromExecutionId: null,
        reusedFromRunId: null,
        reusedFromWorkflowSessionId: null,
        suppliedFromExecutionId: null,
        suppliedFromRunId: null,
        suppliedFromWorkflowSessionId: null,
        suppliedNote: null,
        ...overrides,
    };
}

test("E05: RERUN_HISTORY_PRUNED maps to HTTP 409 on both read and command surfaces", () => {
    assert.equal(WORKFLOW_RERUN_READ_STATUS.RERUN_HISTORY_PRUNED, 409);
    assert.equal(workflowReadStatus("RERUN_HISTORY_PRUNED"), 409);
    assert.equal(workflowCommandStatus("RERUN_HISTORY_PRUNED"), 409);
});

test("E05: checkRerunCompatibility skips C8 pre-cut cap for unlimited targets and keeps it for finite targets", () => {
    const unlimitedIr = mustCompile(loopYaml("unlimited")).ir;
    const finiteLowIr = mustCompile(loopYaml(4)).ir;
    const finiteHighIr = mustCompile(loopYaml(10)).ir;

    const keys = chainKeys([
        { nodeId: "tick", ordinal: 1, arrivalRoute: null },
        { nodeId: "pause", ordinal: 1, arrivalRoute: "again" },
        { nodeId: "tick", ordinal: 2, arrivalRoute: "elapsed" },
        { nodeId: "pause", ordinal: 2, arrivalRoute: "again" },
        { nodeId: "tick", ordinal: 3, arrivalRoute: "elapsed", outcome: "timed_out", resultKind: "runtime_error" },
    ]);
    const reused = keys.slice(0, 4);
    const chosen = keys[4];

    // run_again: neededPreCut = 4. Unlimited target passes; finite(4) fails (4 >= 4); finite(10) passes.
    const toUnlimited = checkRerunCompatibility({
        sourceIr: unlimitedIr, targetIr: unlimitedIr, reused, reusedTop: reused, chosen, mode: "run_again", sourceControllerVersion: "1.3.0",
    });
    assert.equal(toUnlimited.fits, true, JSON.stringify(toUnlimited.problems));

    const toFiniteLow = checkRerunCompatibility({
        sourceIr: unlimitedIr, targetIr: finiteLowIr, reused, reusedTop: reused, chosen, mode: "run_again", sourceControllerVersion: "1.3.0",
    });
    assert.equal(toFiniteLow.fits, false);
    assert.ok(toFiniteLow.problems.some(p => p.code === "limit_too_low"), JSON.stringify(toFiniteLow.problems));

    const toFiniteHigh = checkRerunCompatibility({
        sourceIr: unlimitedIr, targetIr: finiteHighIr, reused, reusedTop: reused, chosen, mode: "run_again", sourceControllerVersion: "1.3.0",
    });
    assert.equal(toFiniteHigh.fits, true, JSON.stringify(toFiniteHigh.problems));

    // supply: neededPreCut = reused.length + 1 = 5. Unlimited passes; finite(5) fails; finite(6) passes.
    const finiteFiveIr = mustCompile(loopYaml(5)).ir;
    const finiteSixIr = mustCompile(loopYaml(6)).ir;
    assert.equal(checkRerunCompatibility({
        sourceIr: unlimitedIr, targetIr: unlimitedIr, reused, reusedTop: reused, chosen, mode: "supply", sourceControllerVersion: "1.3.0", suppliedOutcome: "done",
    }).fits, true);
    const supplyFiniteLow = checkRerunCompatibility({
        sourceIr: unlimitedIr, targetIr: finiteFiveIr, reused, reusedTop: reused, chosen, mode: "supply", sourceControllerVersion: "1.3.0", suppliedOutcome: "done",
    });
    assert.equal(supplyFiniteLow.fits, false);
    assert.ok(supplyFiniteLow.problems.some(p => p.code === "limit_too_low"));
    assert.equal(checkRerunCompatibility({
        sourceIr: unlimitedIr, targetIr: finiteSixIr, reused, reusedTop: reused, chosen, mode: "supply", sourceControllerVersion: "1.3.0", suppliedOutcome: "done",
    }).fits, true);
});

test("E05: readWorkflowRerunPlan refuses pruned runs with RERUN_HISTORY_PRUNED before reading keys", async () => {
    let listKeysCalled = false;
    const sourceRun = makeRunRow({ workflowSessionId: "wf-pruned", runId: "run-pruned", prunedExecutions: 120 });
    const host = {
        store: {
            readDefinition: async () => ({
                workflowSessionId: "wf-pruned",
                parentSessionId: "owner-1",
                state: "published",
                sessionDefinitionId: "def-1",
                sessionRevision: 1,
            }),
            listRuns: async () => [sourceRun],
            listRerunKeys: async () => { listKeysCalled = true; return []; },
            sessionDefinitions: {
                readDefinition: async () => ({ definitionId: "def-1", ownerSessionId: "owner-1", name: "unlimited-surface-test", deletedAt: null }),
            },
        },
        catalog: {
            getSession: async () => ({ sessionId: "wf-pruned", deletedAt: null }),
        },
    };
    await assert.rejects(
        readWorkflowRerunPlan(host, "wf-pruned", {}),
        err => err instanceof WorkflowStoreError
            && err.code === "RERUN_HISTORY_PRUNED"
            && err.details?.prunedExecutions === 120,
    );
    assert.equal(listKeysCalled, false, "must refuse pruned run before reading rerun keys");
});

test("E05: prepareRerunStart freezes the source run before reading keys or claiming a new session", async () => {
    const order = [];
    const yaml = loopYaml("unlimited");
    const compiled = mustCompile(yaml);
    const sourceRun = makeRunRow({ workflowSessionId: "wf-src", runId: "run-src", prunedExecutions: 0 });

    const makeHost = ({ freezeBehavior }) => ({
        store: {
            readWorkflowLineage: async () => null,
            readDefinition: async (id) => id === "wf-src" ? {
                workflowSessionId: "wf-src",
                parentSessionId: "owner-1",
                state: "published",
                sessionDefinitionId: "def-1",
                sessionRevision: 1,
            } : null,
            listRuns: async () => [sourceRun],
            freezeRerunSource: async (wfId, runId) => {
                order.push(`freeze:${wfId}:${runId}`);
                return freezeBehavior(wfId, runId);
            },
            listRerunKeys: async () => {
                order.push("listRerunKeys");
                throw new Error("STOP_AFTER_KEYS");
            },
            createDefinition: async () => {
                order.push("createDefinition");
                throw new Error("MUST_NOT_CREATE_DEFINITION");
            },
            sessionDefinitions: {
                readDefinition: async () => ({ definitionId: "def-1", ownerSessionId: "owner-1", name: "unlimited-surface-test", deletedAt: null }),
                readRevision: async () => ({
                    definitionId: "def-1", revision: 1, valid: true, yaml, yamlSha256: compiled.yamlSha256, irSha256: compiled.irSha256,
                }),
            },
        },
        catalog: {
            getSession: async (id) => ({ sessionId: id, deletedAt: null, isSystem: false, sessionKind: id === "owner-1" ? "chat" : "workflow", owner: { provider: "entra", subject: "alice" } }),
            getSessionCreationConfig: async () => null,
            createSession: async () => {
                order.push("claimSession");
                throw new Error("MUST_NOT_CLAIM_SESSION");
            },
        },
    });

    // Case 1: freezeRerunSource refuses pruned history -> RERUN_HISTORY_PRUNED before keys or session claim.
    await assert.rejects(
        startSessionWorkflowDefinition(makeHost({
            freezeBehavior: (wfId, runId) => {
                throw new WorkflowStoreError(
                    "RERUN_HISTORY_PRUNED",
                    "Older visits of the source Workflow were pruned, so step-level re-run is unavailable. Use Run again.",
                    { sourceWorkflowId: wfId, sourceRunId: runId, prunedExecutions: 25 },
                );
            },
        }), {
            ownerSessionId: "owner-1",
            definition: { definitionId: "def-1" },
            inputs: {},
            actor: { kind: "user", provider: "entra", subject: "alice" },
            operationId: "op-pruned",
            rerunFrom: { workflowId: "wf-src" },
        }),
        err => err instanceof WorkflowStoreError && err.code === "RERUN_HISTORY_PRUNED",
    );
    assert.deepEqual(order, ["freeze:wf-src:run-src"]);

    // Case 2: unpruned source -> freezeRerunSource is called BEFORE listRerunKeys and BEFORE any session claim.
    order.length = 0;
    await assert.rejects(
        startSessionWorkflowDefinition(makeHost({
            freezeBehavior: async () => ({ ...sourceRun, rerunFrozen: true }),
        }), {
            ownerSessionId: "owner-1",
            definition: { definitionId: "def-1" },
            inputs: {},
            actor: { kind: "user", provider: "entra", subject: "alice" },
            operationId: "op-unpruned",
            rerunFrom: { workflowId: "wf-src" },
        }),
        /STOP_AFTER_KEYS/,
    );
    assert.deepEqual(order, ["freeze:wf-src:run-src", "listRerunKeys"]);
});

test("E05: readWorkflowModel exposes prunedExecutions (>0 only), keyset-pages to the retention floor, and 404s pruned execution_id", async () => {
    const yaml = loopYaml("unlimited");
    const compiled = mustCompile(yaml);
    const retained = [
        makeNodeRow({ nodeId: "tick", ordinal: 501, enteredAt: new Date("2026-12-19T00:08:21.000Z") }),
        makeNodeRow({ nodeId: "pause", ordinal: 501, enteredAt: new Date("2026-12-19T00:08:22.000Z") }),
        makeNodeRow({ nodeId: "tick", ordinal: 502, enteredAt: new Date("2026-12-19T00:08:23.000Z") }),
        makeNodeRow({ nodeId: "pause", ordinal: 502, enteredAt: new Date("2026-12-19T00:08:24.000Z") }),
    ];
    // Newest-first order as store.pageNodeExecutions returns (UTC microseconds)
    const newestFirst = [...retained]
        .map(node => ({ node, enteredAt: node.enteredAt.toISOString().replace("Z", "000Z") }))
        .sort((a, b) => (b.enteredAt < a.enteredAt ? -1 : b.enteredAt > a.enteredAt ? 1 : (b.node.nodeExecutionId < a.node.nodeExecutionId ? -1 : 1)));

    function makeReadHost(prunedExecutions) {
        const run = makeRunRow({ workflowSessionId: "wf-1", runId: "run-1", prunedExecutions });
        return {
            store: {
                readDefinition: async () => ({
                    workflowSessionId: "wf-1",
                    parentSessionId: "owner-1",
                    state: "published",
                    semver: "1.0.0",
                    currentRevision: 1,
                    publishedRevision: 1,
                    publishedYamlSha256: compiled.yamlSha256,
                    publishedAgentPins: null,
                    notifyParent: true,
                    sessionDefinitionId: null,
                    sessionRevision: null,
                }),
                readRevision: async () => ({
                    revision: 1, yaml, yamlSha256: compiled.yamlSha256, valid: true, irSha256: compiled.irSha256, name: "unlimited-surface-test", diagnostics: [],
                }),
                readRevisionIr: async () => compiled.ir,
                listRuns: async () => [run],
                readRun: async (id) => (id === run.runId ? run : null),
                hasPendingNodes: async () => false,
                readLastRunControl: async () => null,
                readWorkflowToolsDelegated: async () => null,
                listWorkflowReruns: async () => [],
                listOpenNodeExecutions: async () => ({ rows: [], complete: true }),
                listOpenInbox: async () => ({ rows: [], complete: true }),
                listOpenOutbox: async () => ({ rows: [], complete: true }),
                pageNodeExecutions: async (_runId, limit, after) => {
                    const filtered = after
                        ? newestFirst.filter(r => r.enteredAt < after.enteredAt
                            || (r.enteredAt === after.enteredAt && r.node.nodeExecutionId < after.nodeExecutionId))
                        : newestFirst;
                    return { rows: filtered.slice(0, limit), more: filtered.length > limit };
                },
                pageInbox: async () => ({ rows: [], more: false }),
                pageOutbox: async () => ({ rows: [], more: false }),
                listAgentInvocationsFor: async () => [],
                listApprovalsFor: async () => [],
                readAgentSpawnedModels: async () => new Map(),
                readDecisionInferenceFor: async () => new Map(),
                readInputSenders: async () => new Map(),
                readIntakeOutcomes: async () => new Map(),
                readNodeExecution: async (id) => retained.find(n => n.nodeExecutionId === id) ?? null,
            },
            catalog: { getSession: async () => ({ sessionId: "wf-1", deletedAt: null }) },
        };
    }

    // Pruned run (> 0): run.prunedExecutions is exposed on overview.
    const prunedHost = makeReadHost(500);
    const overview = await readWorkflowModel(prunedHost, "wf-1", { limit: 2 }, "api");
    assert.equal(overview.run.prunedExecutions, 500);
    assert.equal(overview.run.nodeExecutions.length, 2);
    assert.ok(overview.run.pages.executions.nextCursor, "first page has nextCursor");

    // Keyset paging advances cleanly to the retention floor and terminates with nextCursor: null.
    const page2 = await readWorkflowModel(prunedHost, "wf-1", { cursor: overview.run.pages.executions.nextCursor, limit: 2 }, "api");
    assert.equal(page2.items.length, 2);
    assert.equal(page2.nextCursor, null);

    // A pruned execution_id returns EXECUTION_NOT_FOUND (mapped to 404 by workflowReadStatus).
    const prunedId = nodeExecutionIdFor("run-1", "root", "tick", 1);
    await assert.rejects(
        readWorkflowModel(prunedHost, "wf-1", { runId: "run-1", executionId: prunedId }, "api"),
        err => err instanceof WorkflowStoreError && err.code === "EXECUTION_NOT_FOUND" && workflowReadStatus(err.code) === 404,
    );

    // Unpruned run (0): prunedExecutions is omitted from view.run.
    const unprunedOverview = await readWorkflowModel(makeReadHost(0), "wf-1", { limit: 10 }, "api");
    assert.equal(Object.hasOwn(unprunedOverview.run, "prunedExecutions"), false);
});
