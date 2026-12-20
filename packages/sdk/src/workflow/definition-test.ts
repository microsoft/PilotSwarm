/**
 * Workflow Simplified stage 2.2: an agent's test of a revision, on request (spec "Agent-only test, on request"; the
 * coordinator's readings item 6). The session tests a revision of its definition only when the person asks; Start never needs
 * a test. One `workflow_definition` test call runs the revision to an end with prepared answers and returns a report.
 *
 * - The test bench: a workflow child of the session (service_kind workflow-test, test-bench.ts) whose draft is the revision's
 *   YAML, and one test run of it (startWorkflowTest, agent mode mocked): its scripts run for real (files, network), and
 *   what the framework brokers is intercepted (a script's tool calls, agent states, sends and requests).
 * - Prepared answers (fixtures, test-mode.ts) answer the intercepted calls; a fixture without arguments answers any call of
 *   its tool or state, and one with `visit` only that visit of its state (G2). A call no fixture answers fails the test,
 *   which names it and gives the fixture to add; the run is canceled. A script's call of a tool the session lacks is answered
 *   by its fixture too (no real call either way), and the report says a run needs that tool (G3). RLR-F5: when the session's
 *   grant (as the bench keeps it) cannot be read, the report says its tools were not checked; it never reads as "none missing".
 * - Messages (G1): a receive fixture (operation receive, the receive state, its message as the response's value) is given
 *   to its receive state as a real message is (sendTypedWorkflowInput, from the state's sender or the session), before the
 *   virtual clock moves on. A receive with no fixture and no deadline cannot go on (TEST_STUCK).
 * - Waits pass at once: whenever every open step only waits for its timer (wait states, and receive states with a
 *   deadline and no fixture), the run's virtual clock is moved to the next deadline; the report says how long they would take.
 * - Expected end (G4): `expect` names the terminal state or the outcome the test must end at (default: outcome succeeded).
 *   RLR-F6: it is part of the test's identity: the same call (operation id) with another expect is refused (WORKFLOW_EXISTS),
 *   and a repeat answers with the stored test and its stored expect, as a later read by test_id does.
 * - Never: wakes the session (the bench notifies nobody), shows as Workflow #N (no session pin) or appears in a session list.
 * - The call waits up to WORKFLOW_DEFINITION_TEST_WAIT_MS for the end (a turn with no event for 5 minutes is treated as
 *   lost, so the wait stays under that), then answers with the test's id; the session reads it again with that id.
 */
import { systemChildAgentUUID } from "../agent-loader.js";
import type { SessionOwnerInfo } from "../types.js";
import { admittedWorkflowToolGrant, readWorkflowToolBinding, type WorkflowToolBinding } from "./tool-policy.js";
import { canonicalJson, isJsonObject, jsonbSafeText, type JsonValue } from "./json.js";
import {
    WORKFLOW_TEST_ADVANCE_MAX_SECONDS, WORKFLOW_TEST_EPOCH, WorkflowStoreError,
    type WorkflowActor, type WorkflowNodeExecutionRow, type WorkflowRunRow, type WorkflowTestInterception,
} from "./store.js";
import {
    advanceWorkflowTest, controlWorkflowRun, createWorkflow, sendTypedWorkflowInput, startWorkflowTest, testBenchExpect,
    validateRunInputs, workflowRunPayloadTexts, workflowTestAgentModels, type WorkflowHost,
} from "./service.js";
import { requireWorkflowScripts } from "./scripts-gate.js";
import { requireWorkflowStepKinds } from "./step-kind-policy.js";
import { compileWorkflow, TERMINAL_OUTCOMES } from "./compiler.js";
import { definitionOf, requireSessionDefinitionsWritable } from "./session-definitions.js";
import { matchTestFixture, storedTestFixtures, testResultFor, WORKFLOW_TEST_NOTICE, WORKFLOW_TEST_SCRIPT_MAX_TOOL_CALLS, type WorkflowTestFixture } from "./test-mode.js";
import type { WorkflowIR, WorkflowIRNode } from "./compiler.js";
import { branchScopeNames, parseBranchScope } from "./parallel.js";
import { workflowErrorWords } from "./error-words.js";
import { isWorkflowTestBench } from "./test-bench.js";
import { workflowDecisionNodes, type WorkflowAgentModels } from "./agent-models.js";

/** How long one test call waits for the test to end before it answers with the test's id (under a turn's 5-minute guard). */
export const WORKFLOW_DEFINITION_TEST_WAIT_MS = 240_000;
/** How often the wait looks at the test run. */
export const WORKFLOW_DEFINITION_TEST_POLL_MS = 200;
/** How long an intercepted call may wait for its prepared answer before the test fails naming it. */
export const WORKFLOW_DEFINITION_TEST_ANSWER_GRACE_MS = 5_000;
/** The agent tests of a definition kept: older ended ones are deleted when a new one starts. */
export { WORKFLOW_DEFINITION_TESTS_KEPT } from "./session-definition-store.js";
import { WORKFLOW_DEFINITION_TESTS_KEPT } from "./session-definition-store.js";

const ACTIVE = new Set(["admitted", "running", "paused"]);
const STOPPING_REASON = "TEST_UNANSWERED";
/** Agent Smith 1.4.2 smoke (F-SM2): a call whose prepared answer has the wrong shape is refused, not "unanswered". */
const REFUSED_REASON = "TEST_ANSWER_REFUSED";
/** G1: a receive with no message prepared and no deadline cannot go on. */
const STUCK_REASON = "TEST_STUCK";
/** The most bytes of a step's input or a call's arguments a fixture skeleton (G5) repeats; above it, the skeleton gives none. */
const SKELETON_ARGUMENTS_MAX_BYTES = 2_000;
/** The most characters of a step's input the report's path shows (G5). */
const PATH_INPUT_PREVIEW_CHARS = 160;
/** The longest `expect` (a state id or an outcome; ids are at most 64 characters). */
export const WORKFLOW_DEFINITION_TEST_EXPECT_MAX_CHARS = 64;

/** G4: the end a test must reach: a terminal state of the revision, or a run outcome. */
export type DefinitionTestExpect = { state: string } | { outcome: string };

/**
 * The shape a prepared answer must have for a kind of call (as testResultFor checks it), with an example, and what a failure
 * looks like: said when a test refuses an answer, so the session can fix its fixture.
 */
export function testAnswerShapeWords(operation: string, outcomes: readonly string[] = []): string {
    const failure = ' A failure is { kind: "error", value: { code: "execution_failed", message: "..." } } (code: a runtime error code).';
    if (operation === "agent") {
        return `An agent step's answer is { kind: "success", value: { outcome: ${outcomes.length ? outcomes.map(item => `"${item}"`).join(" | ") : "<one of its outcomes>"}, `
            + "output: <its output, as its outputSchema says> } }." + failure;
    }
    if (operation === "decision") {
        return 'A Decision step\'s answer is { kind: "success", value: <the raw provider body in answers.decision, with its probability fields> }.' + failure;
    }
    if (operation === "request") {
        return 'A request step\'s answer is { kind: "success", value: { response: <the answer, as its contract\'s response schema says> } }, '
            + 'or { kind: "success", value: { decline: { reason: "..." } } } to decline it.' + failure;
    }
    if (operation === "spawn") {
        return 'A spawn step\'s answer is { kind: "success", value: { workflowId: "<id>", runId: "<id>", definition: "<name>", revision: 1 } }.' + failure;
    }
    if (operation === "send") return 'A send step\'s answer is { kind: "success", value: <any value> }.' + failure;
    if (operation === "receive") {
        return 'A receive step\'s message is a fixture { operation: "receive", state: "<the receive step>", response: { kind: "success", '
            + "value: <the message, or { contract, payload } for a multi-contract receive> } }.";
    }
    return 'A tool call\'s answer is { kind: "success", value: <what the tool returns> }.' + failure;
}

/** The words of an intercepted call: "tool call read_build in step poll", "agent step summarize", "send step notify". */
function callWords(interception: WorkflowTestInterception, stateId: string | null): string {
    if (interception.operation === "tool.call") return `tool call ${interception.tool ?? "?"}${stateId ? ` in step ${stateId}` : ""}`;
    const kind = interception.operation === "decision" ? "Decision" : interception.operation === "agent" ? "agent"
        : interception.operation === "spawn" ? "spawn" : interception.operation === "send" ? "send"
        : interception.operation === "approval" ? "approval" : "request";
    return `${kind} step ${stateId ?? "?"}`;
}

const preview = (value: JsonValue, max = 300): string => jsonbSafeText(canonicalJson(value), max);

export interface DefinitionTestReport {
    ok: true;
    operation: "test";
    testId: string;
    runId: string;
    definitionId: string;
    name: string;
    revision: number;
    status: "passed" | "failed" | "running";
    run: { status: string; outcome: string | null; terminalState: string | null; errorWords: string | null };
    /** G4: the end the test had to reach (null: outcome succeeded). */
    expect: DefinitionTestExpect | null;
    /**
     * Each step the run took. G5: `enteredBy`, the step it came from and the route it took (none for the first step);
     * `branch`, its parallel branch's name or "item N" of a For each; `input`, a preview of what it was given.
     */
    path: Array<{ step: string; visit: number; outcome: string | null; resultKind: string | null; mocked: boolean;
        enteredBy?: { step: string | null; route: string | null }; branch?: string; input?: string; output?: string; errorWords?: string }>;
    firstError: { step: string; words: string | null } | null;
    /**
     * A call no prepared answer answered (or a receive with no message), its arguments, the shape its answer needs and (G5)
     * the fixture to add, its value a placeholder to replace.
     */
    unanswered: { call: string; arguments: string; expected: string; fixture: { [key: string]: JsonValue } } | null;
    /** A call whose prepared answer the test refused (its shape), and why, with the shape it needs. */
    refused: { call: string; reason: string } | null;
    answeredCalls: Array<{ call: string; by: "prepared answer" | "parent" }>;
    /**
     * G3: calls a prepared answer answered of tools this session does not have: a run of the revision needs them granted.
     * RLR-F5: null when that could not be checked (the session's grant could not be read): `toolsUnchecked` says why.
     */
    needsToolAtRunTime: Array<{ call: string; tool: string }> | null;
    /** RLR-F5: why the tools the scripts called were not checked against the session's grant, and those tools; null when they were. */
    toolsUnchecked: { reason: string; tools: string[] } | null;
    waitedVirtualSeconds: number;
    tookSeconds: number;
    notice: string;
    message: string;
}

/** A test bench's test: its definition, name and revision, and (G4) the end it must reach. */
export interface DefinitionTestBench {
    testId: string;
    definitionId: string;
    name: string;
    revision: number;
    expect?: DefinitionTestExpect | null;
}

/**
 * G4: `expect` checked against the revision: a terminal state of it (its id), else a run outcome (succeeded, blocked,
 * failed, cancelled); anything else is refused with what it may name. Null without one.
 */
export function parseDefinitionTestExpect(value: unknown, ir: WorkflowIR | null): DefinitionTestExpect | null {
    if (value === undefined || value === null) return null;
    const terminals = ir ? Object.values(ir.nodes).filter(node => node.type === "terminal").map(node => node.id) : [];
    const refuse = () => new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "expect names the end the test must reach: a terminal state"
        + `${terminals.length ? ` (${terminals.slice(0, 20).join(", ")})` : ""} or an outcome (${TERMINAL_OUTCOMES.join(", ")}). Nothing was tested.`);
    if (typeof value !== "string") throw refuse();
    const text = value.trim();
    if (!text || text.length > WORKFLOW_DEFINITION_TEST_EXPECT_MAX_CHARS) throw refuse();
    if (terminals.includes(text)) return { state: text };
    if ((TERMINAL_OUTCOMES as readonly string[]).includes(text)) return { outcome: text };
    throw refuse();
}

const expectWords = (expect: DefinitionTestExpect): string => "state" in expect ? `state ${expect.state}` : `outcome ${expect.outcome}`;

/** Whether the run ended where `expect` says (with none: completed, outcome succeeded). */
function endedAsExpected(run: WorkflowRunRow, expect: DefinitionTestExpect | null): boolean {
    if (expect === null) return run.status === "completed" && run.terminalOutcome === "succeeded";
    if ("state" in expect) return run.terminalNodeId === expect.state && run.terminalOutcome !== null;
    return run.terminalOutcome === expect.outcome;
}

/** The arguments a fixture skeleton repeats: the value, unless it is too large to repeat (then none: any arguments). */
function skeletonArguments(value: JsonValue): { [key: string]: JsonValue } {
    try {
        return Buffer.byteLength(canonicalJson(value), "utf8") <= SKELETON_ARGUMENTS_MAX_BYTES ? { arguments: value } : {};
    } catch {
        return {};
    }
}

function decisionFixtureValue(state: WorkflowIRNode | null): JsonValue {
    if (state?.type !== "decision") return { answers: { decision: "<the raw provider answer for this question>" } };
    if (state.question.type === "choice") {
        const labels = Object.keys(state.question.criteria);
        const selection = labels[0] ?? "?";
        return { answers: { decision: { type: "choice", choice: selection,
            probabilities: Object.fromEntries(labels.map(label => [label, label === selection ? 1 : 0])) } } };
    }
    if (state.question.type === "noul") {
        return { answers: { decision: { type: "noul", noul: 1 } } };
    }
    return { answers: { decision: { type: "score", score: 0,
        probabilities: Object.fromEntries(state.question.criteria.map((_, index) => [String(index), index === 0 ? 1 : 0])) } } };
}

function scriptFixtureSelectors(call: { interceptionId?: string }, node: Pick<WorkflowNodeExecutionRow, "nodeId"> & { nodeType?: string } | null)
    : { state?: string; call?: number } {
    if (node?.nodeType !== "script") return {};
    // The suffix is the script-call identity produced by workflowTestInterceptionId.
    const number = Number(call.interceptionId?.match(/\/call-([1-9]\d*)$/)?.[1]);
    return { state: node.nodeId, ...(Number.isSafeInteger(number) && number <= WORKFLOW_TEST_SCRIPT_MAX_TOOL_CALLS ? { call: number } : {}) };
}

/**
 * G5: the fixture that answers an unanswered call: its operation, tool or state, arguments, selectors,
 * and a success whose value is a placeholder. Script selectors use the durable interception's call number.
 */
export function definitionTestFixtureSkeleton(call: { operation: string; tool?: string | null; arguments?: JsonValue; interceptionId?: string },
    node: Pick<WorkflowNodeExecutionRow, "nodeId" | "ordinal" | "input"> & { nodeType?: string } | null, state: WorkflowIRNode | null = null): { [key: string]: JsonValue } {
    const visit: { [key: string]: JsonValue } = node && node.ordinal > 1 ? { visit: node.ordinal } : {};
    if (call.operation === "tool.call") {
        return { operation: "tool.call", tool: call.tool ?? "?", ...skeletonArguments(call.arguments ?? null), ...visit, ...scriptFixtureSelectors(call, node),
            response: { kind: "success", value: "<what the tool returns>" } };
    }
    const value: JsonValue = call.operation === "agent"
        ? { outcome: state?.type === "agent" && state.outcomes.length ? `<one of: ${state.outcomes.join(", ")}>` : "<one of its outcomes>",
            output: "<its output, as its outputSchema says>" }
        : call.operation === "decision" ? decisionFixtureValue(state)
        : call.operation === "spawn" ? { workflowId: "test-child-workflow", runId: "test-child-run",
            definition: state?.type === "spawn" ? state.definition : "<definition>", revision: state?.type === "spawn" ? (state.revision ?? 1) : 1 }
        : call.operation === "request" ? { response: "<the answer, as its contract's response schema says>" }
            : call.operation === "receive"
                ? (state?.type === "messaging" && state.mode === "receive" && Array.isArray(state.contract)
                    ? { contract: state.contract[0], payload: "<the message, as the chosen contract's schema says>" }
                    : "<the message, as its contract's schema says>")
                : "<any value>";
    return { operation: call.operation, state: node?.nodeId ?? "?", ...(call.operation === "receive" ? {} : skeletonArguments(node?.input ?? null)),
        ...visit, response: { kind: "success", value } };
}

/** The test run of a test bench: its newest test run. */
async function testRunOf(host: Pick<WorkflowHost, "store">, benchId: string): Promise<WorkflowRunRow> {
    const runs = (await host.store.listRuns(benchId)).filter(run => run.mode === "test");
    const run = runs[runs.length - 1];
    if (!run) throw new WorkflowStoreError("TEST_NOT_FOUND", `Test ${benchId} has no test run.`);
    return run;
}

/** A fixture for an open interception (a tool call by its tool and arguments; another call by its state and input). */
function fixtureFor(fixtures: readonly WorkflowTestFixture[], interception: WorkflowTestInterception, node: WorkflowNodeExecutionRow | null)
    : WorkflowTestFixture | null {
    return interception.operation === "tool.call"
        ? matchTestFixture(fixtures, { operation: "tool.call", tool: interception.tool, state: null, argumentsSha256: interception.argumentsSha256,
            visit: node?.ordinal ?? null, ...scriptFixtureSelectors(interception, node) })
        : matchTestFixture(fixtures, { operation: interception.operation, tool: null, state: node?.nodeId ?? null, argumentsSha256: node?.inputSha256 ?? "",
            visit: node?.ordinal ?? null });
}

/**
 * RLR-F5: the session's tool grant as the test bench keeps it (null: the session had none), or, in words, why it could not be read:
 * a host that reads no creation configs, a read that fails or finds none, a stored grant that is not valid.
 */
async function benchToolGrant(host: Partial<Pick<WorkflowHost, "catalog">>, testId: string)
    : Promise<{ grant: WorkflowToolBinding | null } | { unchecked: string }> {
    if (!host.catalog?.getSessionCreationConfig) return { unchecked: "this host cannot read the session's tool grant" };
    let config: Record<string, unknown> | null;
    try {
        config = await host.catalog.getSessionCreationConfig(testId);
    } catch {
        return { unchecked: "the session's tool grant could not be read" };
    }
    if (!config) return { unchecked: "the session's tool grant could not be read" };
    try {
        return { grant: readWorkflowToolBinding(config.workflowToolBinding) };
    } catch {
        return { unchecked: "the session's tool grant, as the test keeps it, is not valid" };
    }
}

/**
 * The report of a test (its run as it is now): the path it took (each visit's outcome and output, and (G5) the step it came
 * from, its branch and its input), its first error, a call it had no answer for (with the fixture to add), the calls
 * answered, (G3) the tools a run would need that the session lacks, the virtual time its waits took and the time it took.
 * Passed: the run ended where the bench's `expect` says (G4; default: outcome succeeded) with nothing unanswered or refused.
 */
export async function definitionTestReport(host: Pick<WorkflowHost, "store"> & Partial<Pick<WorkflowHost, "catalog">>, bench: DefinitionTestBench,
    run: WorkflowRunRow): Promise<DefinitionTestReport> {
    const [nodes, interceptions] = await Promise.all([host.store.listNodeExecutions(run.runId, 500), host.store.listInterceptions(run.runId, 500)]);
    const stateOf = new Map(nodes.map(node => [node.nodeExecutionId, node.nodeId]));
    const nodeOf = new Map(nodes.map(node => [node.nodeExecutionId, node]));
    const expect = bench.expect ?? null;
    // The tested revision, for branch names and an agent step's outcomes; the report does without it when it cannot be read.
    let ir: WorkflowIR | null = null;
    try {
        ir = await host.store.readRevisionIr(run.workflowSessionId, run.revision, run.irSha256);
    } catch {
        ir = null;
    }
    // G5: each step's branch: a named branch's name (from its own fork), else "item N" of a For each (N from 1).
    const forks = new Map<string, WorkflowIRNode | undefined>(nodes.filter(node => node.nodeType === "parallel")
        .map(node => [node.nodeExecutionId, ir?.nodes[node.nodeId]]));
    const scopeIds = [...new Set(nodes.map(node => node.scopeId).filter((scopeId): scopeId is string => typeof scopeId === "string"))];
    const branchNames = branchScopeNames(scopeIds, forks);
    const branchOf = (scopeId: unknown): string | null => {
        if (typeof scopeId !== "string") return null;
        const scope = parseBranchScope(scopeId);
        return scope === null ? null : branchNames.get(scopeId) ?? `item ${scope.index + 1}`;
    };
    const path = nodes.map(node => {
        const branch = branchOf(node.scopeId);
        return {
            step: node.nodeId, visit: node.ordinal, outcome: node.outcome, resultKind: node.resultKind, mocked: node.winner === "test",
            ...(node.predecessorId ? { enteredBy: { step: nodeOf.get(node.predecessorId)?.nodeId ?? null, route: node.arrivalRoute ?? null } } : {}),
            ...(branch !== null ? { branch } : {}),
            ...(node.input !== null && node.input !== undefined ? { input: preview(node.input, PATH_INPUT_PREVIEW_CHARS) } : {}),
            ...(node.resultKind === "business" && node.state === "completed" ? { output: preview(node.output) } : {}),
            ...(node.resultKind === "runtime_error" ? { errorWords: workflowErrorWords(node.error) ?? undefined } : {}),
        };
    });
    const failed = nodes.find(node => node.resultKind === "runtime_error") ?? null;
    const waiting = interceptions.find(item => item.state === "awaiting_parent") ?? null;
    const ended = !ACTIVE.has(run.status);
    const endedWith = run.terminalError !== null && typeof (run.terminalError as { message?: unknown }).message === "string"
        ? (run.terminalError as { message: string }).message : "";
    // F-SM2: the call had a prepared answer, and the test refused it (its shape); the reason says why and the shape it needs.
    // G1: a receive's prepared message the receive refused (no interception: the call is named in the reason).
    const refusedReason = ended && endedWith.startsWith(`${REFUSED_REASON}: `) ? endedWith.slice(REFUSED_REASON.length + 2) : null;
    const refusedReceive = refusedReason !== null && !waiting ? /^the prepared answer for the receive step ([A-Za-z][A-Za-z0-9_-]*) was refused: /.exec(refusedReason) : null;
    const refused = refusedReason !== null && waiting ? { call: callWords(waiting, stateOf.get(waiting.nodeExecutionId) ?? null), reason: refusedReason }
        : refusedReceive ? { call: `receive step ${refusedReceive[1]}`, reason: refusedReason! } : null;
    const waitingCall = waiting ? callWords(waiting, stateOf.get(waiting.nodeExecutionId) ?? null) : "";
    const waitingNode = waiting ? nodeOf.get(waiting.nodeExecutionId) ?? null : null;
    // The shape the call's answer needs: as the cancel said it (with an agent step's outcomes), else by its kind.
    const unansweredLead = `${STOPPING_REASON}: no prepared answer for the ${waitingCall}. `;
    // G1: a receive with no message prepared and no deadline (TEST_STUCK) is unanswered too: its receive fixture is the answer.
    const stuck = !waiting && ended ? /^TEST_STUCK: no prepared answer for the receive step ([A-Za-z][A-Za-z0-9_-]*)\. ([\s\S]*)$/.exec(endedWith) : null;
    const stuckNode = stuck ? [...nodes].reverse().find(node => node.nodeId === stuck[1]) ?? null : null;
    const unanswered: DefinitionTestReport["unanswered"] = waiting && !refused && (ended || run.stop !== null)
        ? { call: waitingCall, arguments: preview(waiting.arguments, 500),
            expected: endedWith.startsWith(unansweredLead) && endedWith.length > unansweredLead.length ? endedWith.slice(unansweredLead.length)
                : testAnswerShapeWords(waiting.operation),
            fixture: definitionTestFixtureSkeleton(waiting, waitingNode, waitingNode ? ir?.nodes[waitingNode.nodeId] ?? null : null) }
        : stuck ? { call: `receive step ${stuck[1]}`, arguments: "null", expected: stuck[2],
            fixture: definitionTestFixtureSkeleton({ operation: "receive" }, stuckNode ?? { nodeId: stuck[1], ordinal: 1, input: null },
                ir?.nodes[stuck[1]] ?? null) }
            : null;
    // The step the test stopped at has the cancel's reason as its error (the cancel names the call, the visit says "canceled").
    const stoppedAt = refused || unanswered
        ? { step: waiting ? stateOf.get(waiting.nodeExecutionId) ?? waitingCall : refusedReceive?.[1] ?? stuck?.[1] ?? "?",
            words: refused ? refused.reason : `no prepared answer for the ${unanswered!.call}. ${unanswered!.expected}` } : null;
    const status: DefinitionTestReport["status"] = !ended ? "running" : endedAsExpected(run, expect) && !unanswered && !refused ? "passed" : "failed";
    // G3: a call answered by its fixture of a tool this session does not have (the bench holds the session's grant): a run needs it.
    // RLR-F5: a grant that cannot be read is said (null, and why), never an empty list; with no tool call nothing is read.
    const toolCalls = interceptions.filter((item): item is WorkflowTestInterception & { tool: string } =>
        item.operation === "tool.call" && typeof item.tool === "string" && item.tool !== "");
    let needsToolAtRunTime: DefinitionTestReport["needsToolAtRunTime"] = [];
    let toolsUnchecked: DefinitionTestReport["toolsUnchecked"] = null;
    if (toolCalls.length > 0) {
        const read = await benchToolGrant(host, bench.testId);
        if ("unchecked" in read) {
            needsToolAtRunTime = null;
            toolsUnchecked = { reason: read.unchecked, tools: [...new Set(toolCalls.map(item => item.tool))].slice(0, 20) };
        } else {
            const lacks = (tool: string): boolean => {
                try { admittedWorkflowToolGrant(tool, read.grant?.tools ?? [], read.grant?.excludedTools ?? []); return false; }
                catch { return true; }
            };
            const needed: Array<{ call: string; tool: string }> = [];
            for (const item of toolCalls) {
                if (!lacks(item.tool)) continue;
                const call = callWords(item, stateOf.get(item.nodeExecutionId) ?? null);
                if (needed.length < 20 && !needed.some(entry => entry.call === call)) needed.push({ call, tool: item.tool });
            }
            needsToolAtRunTime = needed;
        }
    }
    const virtualMs = run.virtualNow ? run.virtualNow.getTime() - Date.parse(WORKFLOW_TEST_EPOCH) : 0;
    const tookMs = (run.finishedAt ?? new Date()).getTime() - run.createdAt.getTime();
    const runWords = run.terminalError === null ? null : workflowErrorWords(run.terminalError);
    const which = `The test of ${bench.name} revision ${bench.revision}`;
    const needsWords = toolsUnchecked ? ` It could not check whether this session has the tools its scripts call (${toolsUnchecked.tools.join(", ")}): `
        + `${toolsUnchecked.reason}. The test answered those calls, but a run of this revision needs each of them; read this test again with `
        + `workflow_definition operation test and test_id ${bench.testId} to check them.`
        : needsToolAtRunTime?.length ? ` Its scripts call tools this session does not have (${[...new Set(needsToolAtRunTime.map(item => item.tool))].join(", ")}): `
            + "the test answered them, but a run of this revision needs them." : "";
    const failedWords = failed ? ` after ${failed.nodeId} failed: ${workflowErrorWords(failed.error) ?? failed.outcome ?? "an error"}` : runWords ? `: ${runWords}` : "";
    const what = status === "running" ? `${which} is still running. Read it again with `
        + `workflow_definition operation test and test_id ${bench.testId}; do not start another test meanwhile.`
        : status === "passed" ? (expect === null ? `${which} passed: it ended at ${run.terminalNodeId ?? "its end"} (succeeded).`
            : `${which} passed: it ended at ${run.terminalNodeId ?? "its end"} (${run.terminalOutcome ?? run.status}), as expected.`) + needsWords
            : refused ? `${which} failed: ${refused.reason} Fix that fixture and test again.`
            : unanswered ? `${which} failed: no prepared answer for the ${unanswered.call}. Add a fixture `
                + `for it (or fix the definition) and test again. ${unanswered.expected}`
                : expect !== null ? `${which} failed: it ended ${run.status}${run.terminalOutcome ? ` (${run.terminalOutcome})` : ""}`
                    + `${run.terminalNodeId ? ` at ${run.terminalNodeId}` : ""}, not at the expected ${expectWords(expect)}${failedWords}.`
                : `${which} failed: it ended ${run.status}${run.terminalOutcome ? ` (${run.terminalOutcome})` : ""}${failedWords}.`;
    return {
        ok: true, operation: "test", testId: bench.testId, runId: run.runId, definitionId: bench.definitionId, name: bench.name, revision: bench.revision,
        status, run: { status: run.status, outcome: run.terminalOutcome, terminalState: run.terminalNodeId, errorWords: runWords }, expect,
        path, firstError: stoppedAt ?? (failed ? { step: failed.nodeId, words: workflowErrorWords(failed.error) } : null), unanswered, refused,
        answeredCalls: interceptions.filter(item => item.response !== null).map(item => ({
            call: callWords(item, stateOf.get(item.nodeExecutionId) ?? null), by: item.response?.disposition === "fixture" ? "prepared answer" as const : "parent" as const })),
        needsToolAtRunTime, toolsUnchecked,
        waitedVirtualSeconds: Math.max(0, Math.round(virtualMs / 1000)), tookSeconds: Math.max(0, Math.round(tookMs / 1000)),
        notice: WORKFLOW_TEST_NOTICE, message: what,
    };
}

/**
 * Start a test of a revision of the session's definition (default its newest valid one) on a new test bench, with its
 * inputs, initial variables and prepared answers. Refused for a revision with errors, and, on a host that runs no scripts,
 * for a revision with a script node (before anything is made).
 * G4: `expect` (a terminal state of the revision or an outcome; parseDefinitionTestExpect) is checked before anything is made and
 * kept in the bench's creation config (agentTest.expect). A repeat uses the claim's pinned definition, revision and
 * expect, or refuses another identity (WORKFLOW_EXISTS). A claim alone is not a test admission.
 */
/** Preserve an old bench claim's grant; new benches never inherit a live checkout. */
export function definitionTestBinding(
    captured: WorkflowToolBinding | null,
    priorCreation: Record<string, unknown> | null,
): WorkflowToolBinding | null {
    const prior = readWorkflowToolBinding(priorCreation?.workflowToolBinding);
    if (prior) return prior;
    return captured ? {
        ...captured,
        config: { ...captured.config, workspace: undefined, workspaceDefaults: null, workingDirectory: undefined },
    } : null;
}

export async function startSessionWorkflowTest(host: WorkflowHost, request: {
    ownerSessionId: string;
    definition: { definitionId?: string | null; name?: string | null };
    revision?: number | null;
    inputs: JsonValue;
    vars?: { [key: string]: JsonValue } | null;
    fixtures: WorkflowTestFixture[];
    /** Explicit compatible model choices; mocked Agent choices are refused, while Decision choices are admitted below. */
    agentModels?: WorkflowAgentModels | null;
    /** G4: the end the test must reach (a terminal state id or an outcome); none: outcome succeeded. */
    expect?: unknown;
    operationId: string;
    actor: WorkflowActor;
    owner: () => Promise<SessionOwnerInfo | null>;
    binding: () => Promise<WorkflowToolBinding | null>;
}): Promise<DefinitionTestBench & { runId: string; expect: DefinitionTestExpect | null }> {
    await requireSessionDefinitionsWritable(host, request.ownerSessionId, { actor: request.actor });
    const benchId = systemChildAgentUUID(request.ownerSessionId, `workflow:test:${request.operationId}`);
    let storedBench: DefinitionTestBench | null = null;
    try {
        storedBench = await definitionTestBench(host, request.ownerSessionId, benchId, { operationReplay: true });
    } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== "TEST_NOT_FOUND") throw error;
    }
    const benchConflict = () => new WorkflowStoreError("WORKFLOW_EXISTS",
        `Test ${benchId} was started by a different request (another revision or expect) under this operation; nothing was tested. `
        + "Start another test for another expectation.");
    if (storedBench) {
        const { definitionId, name } = request.definition;
        if ((definitionId ? definitionId !== storedBench.definitionId : name && name !== storedBench.name)
            || (request.revision != null && request.revision !== storedBench.revision)) throw benchConflict();
    }

    let target: { definitionId: string; revision: number; definitionHash: string };
    const benchDefinition = storedBench ? await host.store.readDefinition(benchId) : null;
    if (storedBench && benchDefinition) {
        const benchRevision = await host.store.readRevision(benchId, benchDefinition.currentRevision);
        if (!benchRevision) {
            throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", `Test ${benchId} has no stored revision.`);
        }
        const ir = benchRevision.valid && benchRevision.irSha256
            ? await host.store.readRevisionIr(benchId, benchRevision.revision, benchRevision.irSha256) : compileWorkflow(benchRevision.yaml).ir;
        if (benchDefinition.state === "deleted" && !workflowDecisionNodes(ir).length) {
            throw new WorkflowStoreError("WORKFLOW_DELETED", "This workflow id was deleted and cannot be reused.");
        }
        requireWorkflowScripts(host, ir, "test");
        await requireWorkflowStepKinds(host, ir, request.ownerSessionId, "test");
        const expect = parseDefinitionTestExpect(request.expect, ir);
        if (canonicalJson(expect) !== canonicalJson(storedBench.expect)) throw benchConflict();
        target = { definitionId: storedBench.definitionId, revision: benchRevision.revision, definitionHash: benchRevision.yamlSha256 };
    } else {
        // A claim with no child definition is resumable. Use its pin, not the current default revision.
        const definition = await definitionOf(host, request.ownerSessionId,
            storedBench ? { definitionId: storedBench.definitionId } : request.definition);
        const revision = storedBench?.revision ?? request.revision
            ?? await host.store.sessionDefinitions.newestValidRevision(definition.definitionId);
        if (revision === null) throw new WorkflowStoreError("DEFINITION_INVALID", `${definition.name} has no valid revision yet, so it cannot be tested. Nothing was tested.`);
        if (!Number.isSafeInteger(revision) || revision < 1) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "revision must be a revision number.");
        const saved = await host.store.sessionDefinitions.readRevision(definition.definitionId, revision);
        if (!saved) throw new WorkflowStoreError("REVISION_NOT_FOUND", `${definition.name} has no revision ${revision}.`);
        if (!saved.valid) throw new WorkflowStoreError("DEFINITION_INVALID", `Revision ${revision} of ${definition.name} has errors, so it cannot be tested. Nothing was tested.`);
        // PRA-F1: recompile the source that will be installed on the bench before making anything.
        const again = compileWorkflow(saved.yaml);
        if (!again.valid || !again.ir) {
            const first = again.diagnostics.find(item => item.severity !== "warning");
            throw new WorkflowStoreError("DEFINITION_INVALID", `Revision ${revision} of ${definition.name} does not compile in this version`
                + `${first ? ` (${first.path}): ${first.message}` : "."} Save it again with that change. Nothing was tested.`, { revision });
        }
        requireWorkflowScripts(host, again.ir, "test");
        await requireWorkflowStepKinds(host, again.ir, request.ownerSessionId, "test");
        const expect = parseDefinitionTestExpect(request.expect, again.ir);
        if (storedBench && canonicalJson(expect) !== canonicalJson(storedBench.expect)) throw benchConflict();
        validateRunInputs(again.ir, again.irSha256, request.inputs);
        canonicalJson(request.fixtures);
        await workflowTestAgentModels(host, "mocked", request.agentModels, again.ir, `test of revision ${revision} of ${definition.name}`);
        workflowRunPayloadTexts(request.inputs, request.vars);
        const owner = await request.owner();
        const priorCreation = await host.catalog.getSessionCreationConfig?.(benchId) ?? null;
        const priorBinding = readWorkflowToolBinding(priorCreation?.workflowToolBinding);
        const capturedBinding = priorBinding ?? await request.binding();
        const binding = definitionTestBinding(capturedBinding, priorCreation);
        const created = await createWorkflow(host, {
            workflowSessionId: benchId, parentSessionId: request.ownerSessionId, ...(owner ? { owner } : {}), yaml: saved.yaml, actor: request.actor,
            operationId: `test-bench:${request.operationId}`, publish: false, notifyParent: false, ...(binding ? { binding } : {}),
            testBench: { definitionId: definition.definitionId, revision, ...(expect ? { expect } : {}) },
        });
        target = { definitionId: definition.definitionId, revision: created.receipt.revision, definitionHash: created.receipt.yamlSha256 };
    }

    const started = await startWorkflowTest(host, benchId, {
        expectedRevision: target.revision, definitionHash: target.definitionHash, inputs: request.inputs,
        ...(request.vars ? { vars: request.vars } : {}), agentMode: "mocked", fixtures: request.fixtures,
        ...(request.agentModels !== undefined && request.agentModels !== null ? { agentModels: request.agentModels } : {}),
    }, { actor: request.actor, operationId: `test-run:${request.operationId}`,
        bench: { ownerSessionId: request.ownerSessionId, definitionId: target.definitionId } });
    const runId = started.receipt.run?.runId;
    if (!runId) throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", `Test ${benchId} was admitted without its run.`);
    // RLR-F6: the test as stored (its expect as its bench keeps it), read as a later read by test_id reads it.
    const stored = storedBench ?? await definitionTestBench(host, request.ownerSessionId, benchId);
    if (!started.replayed) {
        // Best effort: older ended tests are retired after any new run, including one admitted on a pre-existing bench.
        await host.store.sessionDefinitions.retireTests(request.ownerSessionId, target.definitionId, WORKFLOW_DEFINITION_TESTS_KEPT).catch(() => undefined);
    }
    return { ...stored, runId, expect: stored.expect ?? null };
}

/** A session's test bench by its id: the session's own, or TEST_NOT_FOUND. Its definition, name and revision. */
export async function definitionTestBench(host: Pick<WorkflowHost, "catalog" | "store">, ownerSessionId: string, testId: string,
    options: { operationReplay?: boolean } = {}): Promise<DefinitionTestBench> {
    const [row, config] = await Promise.all([host.catalog.getSession(testId), host.catalog.getSessionCreationConfig?.(testId) ?? null]);
    const bench = config && typeof config.agentTest === "object" && config.agentTest !== null
        ? config.agentTest as { definitionId?: unknown; revision?: unknown; expect?: unknown } : null;
    let owned = !!row && !row.deletedAt && row.parentSessionId === ownerSessionId && isWorkflowTestBench(row);
    if (!owned && !row && bench && options.operationReplay) {
        // The catalog hides retired benches. Only a retry of the original operation can use their retained receipt.
        const definition = await host.store.readDefinition(testId);
        owned = definition?.state === "deleted" && definition.parentSessionId === ownerSessionId;
    }
    if (!owned || !bench || typeof bench.definitionId !== "string" || !Number.isSafeInteger(bench.revision)) {
        throw new WorkflowStoreError("TEST_NOT_FOUND", `This session has no test ${testId}.`);
    }
    const definition = await host.store.sessionDefinitions.readDefinition(bench.definitionId);
    return { testId, definitionId: bench.definitionId, name: definition?.name ?? "(deleted definition)", revision: bench.revision as number,
        expect: testBenchExpect(bench.expect) };
}

/**
 * Wait for a test to end (at most `waitMs`), giving its receive states their prepared messages (G1), moving its virtual
 * clock past its waits, and failing it when a call has no prepared answer; then its report (status running when it has
 * not ended yet).
 */
export async function waitSessionWorkflowTest(host: Pick<WorkflowHost, "catalog" | "store" | "duroxideClient">,
    bench: DefinitionTestBench,
    options: { waitMs?: number; pollMs?: number; graceMs?: number; actor: WorkflowActor; sleep?: (ms: number) => Promise<void> }): Promise<DefinitionTestReport> {
    const waitMs = options.waitMs ?? WORKFLOW_DEFINITION_TEST_WAIT_MS;
    const pollMs = options.pollMs ?? WORKFLOW_DEFINITION_TEST_POLL_MS;
    const graceMs = options.graceMs ?? WORKFLOW_DEFINITION_TEST_ANSWER_GRACE_MS;
    const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const deadline = Date.now() + waitMs;
    let run = await testRunOf(host, bench.testId);
    const fixtures = storedTestFixtures(await host.store.readTestFixtures(run.runId));
    const firstSeen = new Map<string, number>();
    // G1: the receive visits given their prepared message (each once), and when.
    const delivered = new Map<string, number>();
    // F-SM2: a prepared answer the test refuses (testResultFor, as the run checked it) fails the test at once, saying why.
    let tested: WorkflowIR | null = null;
    const testedIr = async (): Promise<WorkflowIR> => {
        tested ??= await host.store.readRevisionIr(run.workflowSessionId, run.revision, run.irSha256);
        return tested;
    };
    // An agent step's outcomes, for the shape its answer needs (none when its revision cannot be read).
    const outcomesOf = async (node: WorkflowNodeExecutionRow | null): Promise<string[]> => {
        if (!node) return [];
        try {
            const state = (await testedIr()).nodes[node.nodeId];
            return state?.type === "agent" ? [...state.outcomes] : [];
        } catch {
            return [];
        }
    };
    const refusalOf = async (item: WorkflowTestInterception, node: WorkflowNodeExecutionRow | null, fixture: WorkflowTestFixture)
        : Promise<{ message: string; outcomes: string[] } | null> => {
        if (item.operation === "tool.call" || !node) return null;
        try {
            const tested = await testedIr();
            const state = tested.nodes[node.nodeId];
            if (!state) return null;
            try {
                testResultFor(item, state, tested, run.irSha256, fixture.response);
                return null;
            } catch (error) {
                if (!(error instanceof WorkflowStoreError) || error.code !== "TEST_RESPONSE_INVALID") return null;
                return { message: error.message, outcomes: state.type === "agent" ? [...state.outcomes] : [] };
            }
        } catch {
            return null;
        }
    };
    for (;;) {
        run = (await host.store.readRun(run.runId)) ?? run;
        if (!ACTIVE.has(run.status) || run.stop !== null || Date.now() >= deadline) break;
        // A call without a prepared answer fails the test (its run is canceled), naming the call.
        const open = (await host.store.listOpenInterceptions(run.runId, 20)).rows;
        let unanswered: WorkflowTestInterception | null = null;
        let refusal: { message: string; outcomes: string[] } | null = null;
        for (const item of open) {
            const node = await host.store.readNodeExecution(item.nodeExecutionId);
            const seen = firstSeen.get(item.interceptionId) ?? Date.now();
            firstSeen.set(item.interceptionId, seen);
            const fixture = fixtureFor(fixtures, item, node);
            refusal = fixture ? await refusalOf(item, node, fixture) : null;
            if (!fixture || refusal || Date.now() - seen >= graceMs) { unanswered = item; break; }
        }
        if (unanswered) {
            const node = await host.store.readNodeExecution(unanswered.nodeExecutionId);
            const call = callWords(unanswered, node?.nodeId ?? null);
            const reason = refusal
                ? `${REFUSED_REASON}: the prepared answer for the ${call} was refused: ${jsonbSafeText(refusal.message, 600)} `
                    + testAnswerShapeWords(unanswered.operation, refusal.outcomes)
                : `${STOPPING_REASON}: no prepared answer for the ${call}. ${testAnswerShapeWords(unanswered.operation, await outcomesOf(node))}`;
            await controlWorkflowRun(host, bench.testId, { operation: "cancel", runId: run.runId, reason },
            { actor: options.actor, operationId: `test-unanswered:${run.runId}` }).catch(() => undefined);
            await sleep(pollMs);
            continue;
        }
        const pending = (await host.store.listOpenNodeExecutions(run.runId, 200)).rows.filter(node => node.nodeType !== "parallel");
        // G1: a receive state with a prepared message gets it now, as a real message comes (sendTypedWorkflowInput: the run's own
        // contract check and claim), from its sender (`from`) or else the session, once per visit (operation test-receive:<visit>,
        // so a retry is answered by its receipt); its clock does not move first. A message the receive refuses fails the test.
        let delivering = false;
        for (const node of pending) {
            if (node.nodeType !== "messaging" || node.receive === null || delivered.has(node.nodeExecutionId)) continue;
            const fixture = matchTestFixture(fixtures, { operation: "receive", tool: null, state: node.nodeId, argumentsSha256: null, visit: node.ordinal });
            if (!fixture) continue;
            delivered.set(node.nodeExecutionId, Date.now());
            delivering = true;
            try {
                const sender = node.receive.from ?? (await host.catalog.getSession(bench.testId))?.parentSessionId ?? null;
                if (!sender) throw new WorkflowStoreError("FORBIDDEN", "The test has no session to send its message from.");
                let contract: string;
                let payload: JsonValue;
                if (Array.isArray(node.receive.contract)) {
                    const val = fixture.response.value;
                    if (!isJsonObject(val) || typeof val.contract !== "string" || !Object.hasOwn(val, "payload")
                        || Object.keys(val).some(k => k !== "contract" && k !== "payload")) {
                        throw new WorkflowStoreError("TEST_RESPONSE_INVALID",
                            `A multi-contract receive fixture must give { contract, payload } where contract is one of ${node.receive.contract.join(", ")}.`);
                    }
                    if (!node.receive.contract.includes(val.contract)) {
                        throw new WorkflowStoreError("TEST_RESPONSE_INVALID",
                            `Contract '${val.contract}' is not accepted by receive state '${node.nodeId}'; expected one of ${node.receive.contract.join(", ")}.`);
                    }
                    contract = val.contract;
                    payload = val.payload;
                } else {
                    contract = node.receive.contract;
                    payload = fixture.response.value;
                }
                await sendTypedWorkflowInput(host, { workflowSessionId: bench.testId, senderSessionId: sender, runId: run.runId, contract,
                    correlation: node.receive.correlation, payload, operationId: `test-receive:${node.nodeExecutionId}` });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const details = error instanceof WorkflowStoreError && Array.isArray(error.details)
                    ? ` ${error.details.slice(0, 5).map(item => isJsonObject(item) ? `${String(item.path ?? "")} ${String(item.message ?? "")}`.trim() : canonicalJson(item)).join("; ")}.` : "";
                const reason = `${REFUSED_REASON}: the prepared answer for the receive step ${node.nodeId} was refused: `
                    + `${jsonbSafeText(`${message}${details}`, 600)} ${testAnswerShapeWords("receive")}`;
                await controlWorkflowRun(host, bench.testId, { operation: "cancel", runId: run.runId, reason },
                { actor: options.actor, operationId: `test-receive-refused:${run.runId}` }).catch(() => undefined);
                break;
            }
        }
        if (delivering) { await sleep(pollMs); continue; }
        // A receive given its message keeps its clock until the run takes it (a deadline must not pass first); after the
        // answer grace it is treated as any open receive.
        if (pending.some(node => Date.now() - (delivered.get(node.nodeExecutionId) ?? Number.NEGATIVE_INFINITY) < graceMs)) {
            await sleep(pollMs);
            continue;
        }
        // Waits pass at once: when every open step only waits for its timer, the clock moves to the next deadline.
        const timers = pending.filter(node => node.nodeType === "wait" || (node.nodeType === "messaging" && node.receive !== null));
        if (open.length === 0 && pending.length > 0 && timers.length === pending.length && run.virtualNow !== null) {
            const due = timers.map(node => node.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY).reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
            if (!Number.isFinite(due)) {
                // A receive with no deadline and no prepared message cannot go on: the test fails naming the message it needs.
                const stuck = timers.find(node => node.deadlineAt === null) ?? timers[0];
                await controlWorkflowRun(host, bench.testId, { operation: "cancel", runId: run.runId,
                    reason: `${STUCK_REASON}: no prepared answer for the receive step ${stuck.nodeId}. ${testAnswerShapeWords("receive")}` },
                { actor: options.actor, operationId: `test-stuck:${run.runId}` }).catch(() => undefined);
                await sleep(pollMs);
                continue;
            }
            const seconds = Math.min(WORKFLOW_TEST_ADVANCE_MAX_SECONDS, Math.max(1, Math.ceil((due - run.virtualNow.getTime()) / 1000)));
            // Named by the virtual time it moves from and how far, so a later read of the same test (test_id) never reuses
            // an earlier advance's id for another request, and a repeat of the same advance is answered by its receipt.
            await advanceWorkflowTest(host, bench.testId, { runId: run.runId, seconds },
                { actor: options.actor, operationId: `test-advance:${run.runId}:${run.virtualNow.getTime()}:${seconds}` }).catch(() => undefined);
        }
        await sleep(pollMs);
    }
    return definitionTestReport(host, bench, run);
}
