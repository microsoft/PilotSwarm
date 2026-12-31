import { isMap, isNode, isScalar, parseDocument, visit } from "yaml";
import { workflowActorView, workflowInputSenderView, workflowPublicValueText, workflowPublicValueView, workflowTerminalErrorView } from "./actor-view.js";
import {
    assertJsonValue, canonicalJson, isJsonObject, isStorableText, jsonbSafeText, parseStoredJson, previewJson, sha256Hex, utf8ByteLength, WORKFLOW_PAYLOAD_MAX_BYTES,
    WorkflowJsonError,
    type JsonObject,
    type JsonValue,
} from "./json.js";
import { compileWorkflow, type WorkflowIR } from "./compiler.js";
import { schemaWithoutLiterals } from "./schema.js";
import { workflowResolvedInputsSchema } from "./resolved-schema.js";
import { parseBindingExpression, WorkflowBindingError, type BindingExpression } from "./bindings.js";
import {
    parseWorkflowReadCursor, WORKFLOW_READ_OPEN_MAX, WORKFLOW_READ_PAGE_MAX, workflowReadCursor, workflowReadLimit,
    type WorkflowReadCursor, type WorkflowReadSection,
} from "./read-pages.js";
import { describeWorkflowStates, parseBranchScope, ROOT_SCOPE } from "./runtime.js";
import { workflowAgentSessionContinues } from "./agent-ids.js";
import {
    authorizeWorkflowAccess, decideWorkflowAccess, mayReadRetainedWorkflow, WORKFLOW_ACCESS_REFUSALS,
    type WorkflowAccess, type WorkflowAccessDecision, type WorkflowRelation,
} from "./access.js";
import { workflowStoreFailure } from "./failure.js";
import { redactWorkflowErrorValue } from "./redact.js";
import { workflowErrorWords } from "./error-words.js";
import { mergeWorkflowAgentModels, parseWorkflowAgentModels, parseWorkflowDecisionModels, readStoredAgentModels } from "./agent-models.js";
import { parseTestFixtures, parseTestResponse, WORKFLOW_TEST_NOTICE, WORKFLOW_TEST_REAL_AGENT_NOTICE } from "./test-mode.js";
import { resolveWorkflowTestMode } from "./test-mode-switch.js";
import { resolveEffectiveSpawnOwner } from "../cms.js";
import { parseApprovalCommand } from "./approval.js";
import {
    advanceWorkflowTest,
    controlWorkflowRun,
    readmitWorkflow,
    inspectWorkflowController,
    previewWorkflowAgentVersions,
    recoverWorkflowRun,
    respondWorkflowApproval,
    respondWorkflowTest,
    sendTypedWorkflowInput,
    startWorkflowTest,
    applyWorkflowUpdate,
    type WorkflowCommand,
    type WorkflowHost,
    type WorkflowRunCommand,
} from "./service.js";
import {
    ACTIVE_RUN_STATUSES,
    diagnosticsJson,
    WORKFLOW_STOP_MAX_GRACE_SECONDS,
    WORKFLOW_TEST_ADVANCE_MAX_SECONDS,
    WORKFLOW_KV_LIMITS,
    WORKFLOW_TEST_EPOCH,
    WorkflowStoreError,
    type WorkflowActor,
    type WorkflowDefinitionReceipt,
    type WorkflowRunCommandReceipt,
    type WorkflowRunControl,
    type WorkflowStore,
    type WorkflowAgentInvocation,
    type WorkflowAgentMemoryLoss,
    type WorkflowDecisionInferenceSummary,
    type WorkflowInboxMessage,
    type WorkflowNodeExecutionRow,
    type WorkflowOutboxMessage,
    type WorkflowRunRow,
    type WorkflowTestInterception,
} from "./store.js";

/**
 * Agent tool adapters for workflow. Each returns one JSON payload; the
 * calling agent's session id comes from the host, never from arguments.
 */

/**
 * update_workflow's operations, declared once (design 04): the definition commands, the run commands, recover (the
 * parent agent's only; a person's adapter refuses it), the milestone operations (stop, then the test operations;
 * declared on a turn of session orchestration 1.0.83), and approval_respond (a controlling session answers for the
 * owner, as the owner's own command does; declared on a 1.0.83 turn). The tool's operation enums, a person's lists
 * (human-commands.ts), the dispatch below and its refusals are made from these.
 */
export const UPDATE_WORKFLOW_OPERATIONS = {
    definition: ["replace_definition", "publish", "publish_and_start", "start"],
    run: ["set_vars", "pause", "resume", "cancel"],
    agent: ["recover"],
    milestone: ["stop", "test", "test_respond", "test_advance"],
    approval: ["approval_respond"],
    readmission: ["readmit"],
} as const;

/** Operations as a sentence names them: "a, b or c". */
export function operationWords(operations: readonly string[]): string {
    return operations.length < 2 ? operations.join("") : `${operations.slice(0, -1).join(", ")} or ${operations.at(-1)}`;
}

/**
 * The workflow tools' declarations carry their contract only (owner 2026-11-08T16:55Z); the workflow-tools skill has
 * every argument and the operations' details. update_workflow on a frozen 1.0.82 turn: its run operations and recover.
 * The definition operations (UPDATE_WORKFLOW_OPERATIONS.definition: replace_definition, publish, publish_and_start, start)
 * and their arguments are not declared: workflow_definition changes and starts definitions. Their handlers stay
 * (runUpdateWorkflowCommand): a person's commands use them.
 */
function updateWorkflowDescription(options: { stop: boolean; test: boolean }): string {
    return "Control one of your Workflows, or a child Workflow below one (started by its spawn steps, at any depth): workflow_id, operation, and a new operation_id for each change (a retry reuses it). "
        + "pause, resume, cancel; "
        + (options.stop ? "stop (grace_seconds 0 to 3600, default 60: nothing new starts, started work may finish); "
            + "approval_respond for owner; readmit on tool pause; " : "")
        + "set_vars (set, delete, and expected_kv_revision from read_workflow: one atomic change to the run's variables); recover (when "
        + "read_workflow shows needsRecovery). "
        + (options.test ? "test, test_respond and test_advance run and answer a draft's test run (call load_skill with name workflow-testing). " : "")
        + "run_id defaults to the live run. To change or start a definition use workflow_definition. "
        + "Call load_skill with name workflow-tools for every argument. Returns JSON.";
}

/** The operations every update_workflow declaration names: the run operations and recover. */
const UPDATE_WORKFLOW_DECLARED_OPERATIONS = [...UPDATE_WORKFLOW_OPERATIONS.run, ...UPDATE_WORKFLOW_OPERATIONS.agent];

export const UPDATE_WORKFLOW_TOOL_SPEC = {
    description: updateWorkflowDescription({ stop: false, test: false }),
    parameters: {
        type: "object",
        properties: {
            workflow_id: { type: "string" },
            operation: { type: "string", enum: UPDATE_WORKFLOW_DECLARED_OPERATIONS },
            operation_id: { type: "string", description: "Idempotency id for this change." },
            set: { type: "object", description: "set_vars: keys to set." },
            delete: { type: "array", items: { type: "string" }, description: "set_vars: keys to delete." },
            expected_kv_revision: { type: "integer", description: "set_vars: the kvRevision you read." },
            reason: { type: "string" },
            run_id: { type: "string" },
        },
        required: ["workflow_id", "operation", "operation_id"],
    },
} as const;

/** read_workflow's sentence on recover: only where update_workflow is declared (readWorkflowToolSpec). */
const READ_WORKFLOW_RECOVER_WORDS = " A run that shows needsRecovery needs update_workflow recover.";

export const READ_WORKFLOW_TOOL_SPEC = {
    description:
        "Read one of your Workflows, or a child Workflow below one (started by its spawn steps, at any depth; an agent step reads its own); "
        + "reading changes nothing. Returns JSON: its definition, graph and runs, and one run (run_id, default the "
        + "live run) with its step executions, variables (kv, kvRevision), the inputs it received (inbox) and the messages it sent (outbox). "
        + "Its lastControl says who last paused, resumed, stopped or cancelled it or set its variables, and when. "
        + `Use it, not list_sessions, for a Workflow's status.${READ_WORKFLOW_RECOVER_WORDS}`,
    parameters: {
        type: "object",
        properties: {
            workflow_id: { type: "string" },
            run_id: { type: "string" },
            include_yaml: { type: "boolean", description: "Include the current revision's YAML." },
        },
        required: ["workflow_id"],
    },
} as const;

/** The operations update_workflow declares only on a 1.0.83 turn (a workflow request turn); its handler always takes them. */
export const UPDATE_WORKFLOW_MILESTONE_OPERATIONS = UPDATE_WORKFLOW_OPERATIONS.milestone;

/** update_workflow on a 1.0.83 turn while workflow test mode is off (spec 16, E1/O2): stop and approval_respond, and no test operation. */
export const UPDATE_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC = {
    description: updateWorkflowDescription({ stop: true, test: false }),
    parameters: {
        type: "object",
        properties: {
            ...UPDATE_WORKFLOW_TOOL_SPEC.parameters.properties,
            operation: { type: "string", enum: [...UPDATE_WORKFLOW_DECLARED_OPERATIONS, "stop", ...UPDATE_WORKFLOW_OPERATIONS.approval,
                ...UPDATE_WORKFLOW_OPERATIONS.readmission] },
            pause_id: { type: "string" },
            revision: { type: "integer" },
            needs_owner: { type: "boolean" },
            grace_seconds: { type: "integer" },
            // approval_respond: each read_workflow approval row's mayAnswer (the workflow-tools skill).
            approval_id: { type: "string" },
            context_sha256: { type: "string" },
            decision: { type: "string", enum: ["approved", "rejected"] },
        },
        required: ["workflow_id", "operation", "operation_id"],
    },
} as const;

/** update_workflow on a 1.0.83 turn with workflow test mode on: stop, approval_respond and the test operations (the workflow-testing skill). */
export const UPDATE_WORKFLOW_MILESTONE_TOOL_SPEC = {
    description: updateWorkflowDescription({ stop: true, test: true }),
    parameters: {
        type: "object",
        properties: {
            ...UPDATE_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC.parameters.properties,
            operation: { type: "string", enum: [...UPDATE_WORKFLOW_DECLARED_OPERATIONS, ...UPDATE_WORKFLOW_MILESTONE_OPERATIONS,
                ...UPDATE_WORKFLOW_OPERATIONS.approval, ...UPDATE_WORKFLOW_OPERATIONS.readmission] },
            // test: the draft's revision and hash (read_workflow), its inputs and initial variables (the workflow-testing skill).
            expected_revision: { type: "integer" },
            definition_hash: { type: "string" },
            inputs: { type: "object" },
            vars: { type: "object" },
            agent_mode: { type: "string", enum: ["mocked", "real"] },
            fixtures: { type: "array", items: { type: "object" } },
            scenario: { type: "string" },
            agent_models: { type: "object" },
            decision_models: { type: "object" },
            interception_id: { type: "string" },
            response: { type: "object" },
            seconds: { type: "integer" },
        },
        required: ["workflow_id", "operation", "operation_id"],
    },
} as const;

const READ_MILESTONE_WORDS = " It also shows a run's stop, each agent step's session and each branch. Each section holds its newest rows, open "
    + "rows listed apart; limit and cursor (from run.pages) page older rows. execution_id, kv_revision with kv_key, agent_versions, "
    + "definition_revision and step_input are separate reads (call load_skill with name workflow-tools for each). rerun_plan, alone, "
    + "previews a re-run of an ended Workflow from a step (call load_skill with name workflow-rerun).";

/** read_workflow on a 1.0.83 turn while workflow test mode is off: paging and the separate reads (design 04; R01; mock M10). */
export const READ_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC = {
    description: `${READ_WORKFLOW_TOOL_SPEC.description}${READ_MILESTONE_WORDS}`,
    parameters: {
        type: "object",
        properties: {
            ...READ_WORKFLOW_TOOL_SPEC.parameters.properties,
            limit: { type: "integer", description: `Rows per page, 1 to ${WORKFLOW_READ_PAGE_MAX}.` },
            cursor: { type: "object" },
            execution_id: { type: "string" },
            kv_revision: { type: "integer" },
            kv_key: { type: "string" },
            agent_versions: { type: "boolean" },
            definition_revision: { type: "integer" },
            step_input: { type: "object" },
            rerun_plan: { type: "object", description: "{ execution_id?, mode?: run_again | continue | supply, revision?, outcome? }; never output.",
                properties: { execution_id: { type: "string" }, mode: { type: "string", enum: ["run_again", "continue", "supply"] },
                    revision: { type: "integer" }, outcome: { type: "string" } },
                additionalProperties: false },
        },
        required: ["workflow_id"],
    },
} as const;

/** read_workflow on a 1.0.83 turn with workflow test mode on: a test run's run.test too. */
export const READ_WORKFLOW_MILESTONE_TOOL_SPEC = {
    description: `${READ_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC.description} A test run (its run_id) shows run.test.`,
    parameters: READ_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC.parameters,
} as const;

/** The update_workflow declaration of a turn: a frozen 1.0.82 turn's, or a 1.0.83 turn's with or without test operations. */
export function updateWorkflowToolSpec(options: { milestone: boolean; testMode: boolean }) {
    if (!options.milestone) return UPDATE_WORKFLOW_TOOL_SPEC;
    return options.testMode ? UPDATE_WORKFLOW_MILESTONE_TOOL_SPEC : UPDATE_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC;
}

/**
 * The read_workflow declaration of a turn, chosen as updateWorkflowToolSpec chooses. `updateWorkflow: false` (a session
 * inside a Workflow, declared no update_workflow): without the sentence that sends a reader to update_workflow recover.
 */
export function readWorkflowToolSpec(options: { milestone: boolean; testMode: boolean; updateWorkflow?: boolean }) {
    const spec = !options.milestone ? READ_WORKFLOW_TOOL_SPEC
        : options.testMode ? READ_WORKFLOW_MILESTONE_TOOL_SPEC : READ_WORKFLOW_MILESTONE_NO_TEST_TOOL_SPEC;
    if (options.updateWorkflow !== false) return spec;
    return { ...spec, description: spec.description.replace(READ_WORKFLOW_RECOVER_WORDS, "") };
}

export const SEND_WORKFLOW_INPUT_TOOL_SPEC = {
    description:
        "Give a run of a Workflow one typed input for its receive steps. contract is the message type a receive step accepts (Name@version); "
        + "payload must match its schema; correlation must equal the receive's correlate values; run_id defaults to the live run. It is "
        + "accepted once per operation_id (a repeat returns the same receipt) and waits, in order, until a receive step takes it or "
        + "ttl_seconds pass (default and most 86400). Accepted is not processed: read_workflow shows what the run did. You may send to your "
        + "own Workflows and your user's. Returns the receipt as JSON.",
    parameters: {
        type: "object",
        properties: {
            workflow_id: { type: "string" },
            contract: { type: "string" },
            payload: { description: "A JSON value." },
            correlation: { type: "object" },
            run_id: { type: "string" },
            ttl_seconds: { type: "integer" },
            operation_id: { type: "string", description: "Idempotency id for this input." },
        },
        required: ["workflow_id", "contract", "payload", "operation_id"],
    },
} as const;

export type WorkflowToolHost = WorkflowHost;

function payload(value: { [key: string]: JsonValue }): string {
    return JSON.stringify(value);
}

/**
 * A workflow tool's refusal or failure as its JSON answer (batch 7, n-3): always a code and a message that is safe to
 * show (failure.ts): a refusal's own code, WORKFLOW_STORE_UNAVAILABLE for a store that cannot be reached or has no room
 * now, else WORKFLOW_ERROR. Never a bare "Tool execution failed".
 */
function errorPayload(error: unknown): string {
    const failure = workflowStoreFailure(error);
    return payload({ ok: false, error: { code: failure.code, message: jsonbSafeText(failure.message, 2_000),
        ...(error instanceof WorkflowStoreError ? { details: failure.details } : {}) } });
}

/** The same answer for a failure met before a workflow tool's own handler ran (its host could not be made, for example). */
export function workflowToolErrorPayload(error: unknown): string {
    return errorPayload(error);
}

function receiptJson(receipt: WorkflowDefinitionReceipt, replayed: boolean): { [key: string]: JsonValue } {
    return {
        workflowId: receipt.workflowSessionId, operation: receipt.operation, replayed, state: receipt.state,
        revision: receipt.revision, definitionHash: receipt.yamlSha256, valid: receipt.valid, irSha256: receipt.irSha256,
        diagnostics: diagnosticsJson(receipt.diagnostics), publishedRevision: receipt.publishedRevision,
        run: receipt.run ? { runId: receipt.run.runId, mode: receipt.run.mode, revision: receipt.run.revision } : null,
    };
}

/**
 * I2: control of a Workflow for the session that asks, by the access rule (access.ts). A test run belongs to the work on its
 * definition, so only the parent controls one: a session above the parent that names a test run is refused.
 */
async function authorizeRunControl(host: WorkflowToolHost, workflowSessionId: string, callerSessionId: string, runId: string | null)
    : Promise<WorkflowRelation> {
    const relation = await authorizeWorkflowAccess(host, workflowSessionId, callerSessionId, "control");
    if (relation === "ancestor" && runId !== null) {
        const run = await host.store.readRun(runId);
        if (run?.workflowSessionId === workflowSessionId && run.mode === "test") {
            throw new WorkflowStoreError("FORBIDDEN", WORKFLOW_ACCESS_REFUSALS.definition);
        }
    }
    return relation;
}

export function optionalString(args: Record<string, unknown>, name: string): string | null {
    const value = args[name];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || !value.trim()) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `${name} must be a non-empty string.`);
    return value;
}

function retainedResultOf(row: { outcomeType?: "agent" | "workflow" | null; resultJson: Record<string, unknown> | null }): Record<string, unknown> | null {
    const current = isJsonObject(row.resultJson) && isJsonObject(row.resultJson.current) ? row.resultJson.current : null;
    return row.outcomeType === "workflow" && current?.kind === "workflow" ? current : null;
}

function retainedResultView<T extends Record<string, unknown>>(value: T): T {
    const outputText = typeof value.outputText === "string" ? workflowPublicValueText(value.outputText) : value.outputText;
    const error = value.status === "stopped" && typeof value.errorText === "string" ? parseStoredJson(value.errorText) : null;
    const view = workflowTerminalErrorView(error);
    const errorText = error === view ? value.errorText : canonicalJson(view);
    return outputText === value.outputText && errorText === value.errorText ? value : { ...value, outputText, errorText };
}

/** A deleted Workflow's owner-scoped terminal result, shaped as the ordinary read model enough for agent and portal readers. */
export function retainedWorkflowReadModel(workflowSessionId: string, row: { outcomeType?: "agent" | "workflow" | null; resultJson: Record<string, unknown> | null },
    options: Record<string, unknown> = {}): { [key: string]: JsonValue } {
    const stored = retainedResultOf(row);
    if (!stored) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No retained result exists for Workflow ${workflowSessionId}.`);
    const current = retainedResultView(stored);
    const runId = typeof current.runId === "string" ? current.runId : workflowSessionId;
    const requestedRunValue = options.run_id ?? options.runId;
    const requestedRun = optionalString({ value: requestedRunValue }, "value");
    if (requestedRun && requestedRun !== runId) throw new WorkflowStoreError("RUN_NOT_FOUND", `Run ${requestedRun} is not a run of this workflow.`);
    // Phase 3 I7 (design §6.3): a cleaned-up Workflow cannot be re-run from a step; only its result is kept.
    if ((options.rerun_plan ?? options.rerunPlan) !== undefined && (options.rerun_plan ?? options.rerunPlan) !== null) {
        throw new WorkflowStoreError("RERUN_SOURCE_GONE", `Workflow ${workflowSessionId} was cleaned up. Only its result is kept. Use Run again.`, {
            workflowId: workflowSessionId, runId, status: typeof current.status === "string" ? current.status : null, outcome: current.outcome ?? null,
            completedAt: typeof current.completedAt === "string" ? current.completedAt : null,
        } as JsonValue);
    }
    const unsupported = ["execution_id", "executionId", "cursor", "limit", "kv_revision", "kvRevision", "kv_key", "kvKey",
        "agent_versions", "agentVersions", "definition_revision", "definitionRevision", "step_input", "stepInput"]
        .filter(key => options[key] !== undefined && options[key] !== null);
    if (unsupported.length) throw new WorkflowStoreError("WORKFLOW_READ_INVALID",
        `A retained Workflow has only its whole terminal result; ${unsupported[0]} is unavailable after cleanup.`);
    const revision = typeof current.revision === "number" ? current.revision : 1;
    const status = typeof current.status === "string" ? current.status : "completed";
    const completedAt = typeof current.completedAt === "string" ? current.completedAt : null;
    const run: Record<string, unknown> = {
        runId, mode: "live", revision, status, outcome: current.outcome ?? null,
        terminalState: current.stateId ?? null, output: current.outputText ?? null, error: current.errorText ?? null,
        createdAt: completedAt, updatedAt: completedAt, finishedAt: completedAt,
        kvRevision: 0, kv: {}, nodeExecutions: [], inbox: [], outbox: [], openExecutions: [], openInbox: [], openOutbox: [],
        pages: { executions: { order: "newest_first", limit: 0, nextCursor: null, openComplete: true },
            inbox: { order: "newest_first", limit: 0, nextCursor: null, openComplete: true },
            outbox: { order: "newest_first", limit: 0, nextCursor: null, openComplete: true } },
    };
    const revisions = row.resultJson?.revisions;
    const retainedOutcome = {
        ...row.resultJson, ...(current === stored ? {} : { current }), ...(Array.isArray(revisions) ? { revisions: revisions.map(item =>
            isJsonObject(item) && isJsonObject(item.result) ? { ...item, result: retainedResultView(item.result) } : item) } : {}),
    };
    return {
        workflowId: workflowSessionId, deleted: true, retainedOutcome: retainedOutcome as JsonValue,
        definition: { state: "deleted", currentRevision: revision, publishedRevision: revision,
            semver: typeof current.version === "string" ? current.version : null },
        revision: { revision, valid: true, name: typeof current.name === "string" ? current.name : null,
            semver: typeof current.version === "string" ? current.version : null, definitionHash: null, irSha256: null, diagnostics: [] },
        graph: null, runs: [{ runId, mode: "live", revision, status, outcome: current.outcome ?? null }], run,
    } as { [key: string]: JsonValue };
}

export function requiredString(args: Record<string, unknown>, name: string): string {
    const value = optionalString(args, name);
    if (value === null) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `${name} is required.`);
    return value;
}

function revisionArg(args: Record<string, unknown>): number {
    const value = args.expected_revision;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "expected_revision must be a positive integer.");
    }
    return value;
}

/** A JSON argument of typed input; anything that is not plain JSON is INPUT_INVALID. */
export function inputJsonArg(value: unknown, name: string): JsonValue {
    try {
        assertJsonValue(value, name);
        return value;
    } catch (error) {
        if (error instanceof WorkflowJsonError) throw new WorkflowStoreError("INPUT_INVALID", error.message);
        throw error;
    }
}

function inputsArg(args: Record<string, unknown>): JsonValue {
    const value = args.inputs === undefined ? {} : args.inputs;
    if (!isJsonObject(value)) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "inputs must be a JSON object.");
    assertJsonValue(value, "inputs");
    return value;
}

/** An optional JSON object of open KV entries (vars, set). */
function kvObjectArg(args: Record<string, unknown>, name: string): { [key: string]: JsonValue } | null {
    const value = args[name];
    if (value === undefined || value === null) return null;
    if (!isJsonObject(value)) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `${name} must be a JSON object.`);
    assertJsonValue(value, name);
    return value;
}

function kvRevisionArg(args: Record<string, unknown>): number {
    const value = args.expected_kv_revision;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "expected_kv_revision must be a positive integer (the run's kvRevision from read_workflow).");
    }
    return value;
}

function deleteKeysArg(args: Record<string, unknown>): string[] {
    const value = args.delete;
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some(key => typeof key !== "string")) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "delete must be a list of keys.");
    }
    return value.map(String);
}

/**
 * Whether a live start tells the parent the run's result (batch 7, n-1): notify_on_completion, true unless it is false.
 * Given with any other operation it is refused, as vars is.
 */
function notifyOnCompletionArg(args: Record<string, unknown>, operation: unknown): boolean {
    const value = args.notify_on_completion;
    if (value === undefined || value === null) return true;
    if (typeof value !== "boolean") throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "notify_on_completion must be true or false.");
    if (operation !== "publish_and_start" && operation !== "start") {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "notify_on_completion applies to publish_and_start and start only.");
    }
    return value;
}

/**
 * Review D3: agent node models belong to a start (start, publish_and_start, a real-agent test); any other operation that is
 * given them refuses them, never ignores them.
 */
function refuseAgentModelsArg(args: Record<string, unknown>, operation: unknown): void {
    const named = args.agent_models !== undefined && args.agent_models !== null ? "agent_models"
        : args.decision_models !== undefined && args.decision_models !== null ? "decision_models" : null;
    if (named) {
        const allowed = named === "agent_models"
            ? "publish_and_start, start and a test with agent_mode real"
            : "publish_and_start, start and a test";
        throw new WorkflowStoreError("AGENT_MODELS_INVALID", `${named} applies to ${allowed}, `
            + `not to ${typeof operation === "string" ? operation : "this operation"}.`);
    }
}

/** Parse update_workflow arguments into a typed command. */
export function parseUpdateWorkflowArgs(args: Record<string, unknown>, options: { milestone?: boolean; testing?: boolean } = {})
    : { workflowSessionId: string; operationId: string; command: WorkflowCommand } {
    const workflowSessionId = requiredString(args, "workflow_id");
    const operationId = requiredString(args, "operation_id");
    const operation = args.operation;
    let command: WorkflowCommand;
    const vars = kvObjectArg(args, "vars");
    if (vars !== null && operation !== "publish_and_start" && operation !== "start") {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "vars applies to publish_and_start and start only; use set_vars on a run.");
    }
    const notifyParent = notifyOnCompletionArg(args, operation);
    // Model aliases are parsed and checked for overlap here, then parsed again by the service admission boundary. Any
    // other operation refuses them: a map is never ignored.
    const hasAgentModels = args.agent_models !== undefined && args.agent_models !== null;
    const hasDecisionModels = args.decision_models !== undefined && args.decision_models !== null;
    if ((hasAgentModels || hasDecisionModels) && operation !== "publish_and_start" && operation !== "start") {
        const alias = hasAgentModels ? "agent_models" : "decision_models";
        throw new WorkflowStoreError("AGENT_MODELS_INVALID", `${alias} applies to publish_and_start and start only.`);
    }
    const agentModels = hasAgentModels ? args.agent_models : undefined;
    const decisionModels = hasDecisionModels ? args.decision_models : undefined;
    if (hasAgentModels || hasDecisionModels) {
        mergeWorkflowAgentModels(parseWorkflowAgentModels(agentModels), parseWorkflowDecisionModels(decisionModels));
    }
    const modelArgs = { ...(hasAgentModels ? { agentModels } : {}), ...(hasDecisionModels ? { decisionModels } : {}) };
    if (operation === "replace_definition") command = { operation, yaml: requiredString(args, "yaml"), expectedRevision: revisionArg(args) };
    else if (operation === "publish") command = { operation, expectedRevision: revisionArg(args), definitionHash: requiredString(args, "definition_hash") };
    else if (operation === "publish_and_start") {
        command = { operation, expectedRevision: revisionArg(args), definitionHash: requiredString(args, "definition_hash"), inputs: inputsArg(args),
            ...(vars !== null ? { vars } : {}), notifyParent, ...modelArgs };
    } else if (operation === "start") {
        command = { operation, definitionHash: requiredString(args, "definition_hash"), inputs: inputsArg(args), ...(vars !== null ? { vars } : {}), notifyParent,
            ...modelArgs };
    } else {
        throw unknownOperationError(operation, options);
    }
    return { workflowSessionId, operationId, command };
}

/**
 * The refusal of an operation this host does not take. A host that takes the milestone operations names them too, as
 * its tool description does: stop, and the test operations only while workflow test mode is on (test-mode-switch.ts).
 * A test operation while it is off gets this same refusal, with no word of testing (review SF-7).
 */
function unknownOperationError(_operation: unknown, options: { milestone?: boolean; testing?: boolean }): WorkflowStoreError {
    const { definition, run, agent, milestone } = UPDATE_WORKFLOW_OPERATIONS;
    const extra = options.milestone !== true ? [] : options.testing === false ? milestone.filter(item => !TEST_OPERATIONS.has(item)) : milestone;
    return new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `operation must be ${operationWords([...definition, ...run, ...agent, ...extra])}.`);
}

const RUN_COMMANDS: ReadonlySet<string> = new Set(UPDATE_WORKFLOW_OPERATIONS.run);

/**
 * The test operations of update_workflow (design 05): test (start a
 * test run of the exact current revision), test_respond (answer an
 * intercepted effect by its interception id) and test_advance (move a test
 * run's virtual clock). Taken only while workflow test mode is on
 * (test-mode-switch.ts; hidden by default, spec 16); otherwise they are
 * refused. The tool's published description and operation enum are unchanged.
 */
const TEST_OPERATIONS: ReadonlySet<string> = new Set(UPDATE_WORKFLOW_OPERATIONS.milestone.filter(operation => operation !== "stop"));

/**
 * The refusal of a test operation while workflow test mode is off (spec 16; test-mode-switch.ts), before any workflow is
 * read: the refusal an unknown operation gets, with no word of testing (review SF-7). Null for every other operation.
 */
export function workflowTestModeRefusal(operation: unknown, host: Pick<WorkflowToolHost, "testMode">): WorkflowStoreError | null {
    if (typeof operation !== "string" || !TEST_OPERATIONS.has(operation) || resolveWorkflowTestMode(host.testMode)) return null;
    return unknownOperationError(operation, { milestone: true, testing: false });
}

/**
 * A person's command (Web API, MCP) of a test operation while workflow test mode is off answers as an operation that
 * does not exist (spec 16; owner answer Q3): the refusal any unknown operation gets on this host, with no word of
 * testing. Null for every other operation and host.
 */
export function workflowTestModeAbsentError(operation: unknown, host: Pick<WorkflowToolHost, "testMode">): WorkflowStoreError | null {
    return workflowTestModeRefusal(operation, host) ? unknownOperationError(null, { milestone: true, testing: false }) : null;
}

async function testOperation(args: Record<string, unknown>, host: WorkflowToolHost, actor: WorkflowActor, authorize: (workflowSessionId: string) => Promise<unknown>)
    : Promise<{ [key: string]: JsonValue }> {
    const workflowSessionId = requiredString(args, "workflow_id");
    const operationId = requiredString(args, "operation_id");
    // Review D3: only a test takes agent models; test_advance and test_respond refuse them, before anything is read.
    if (args.operation !== "test") refuseAgentModelsArg(args, args.operation);
    await authorize(workflowSessionId);
    if (args.operation === "test") {
        const vars = kvObjectArg(args, "vars");
        const agentMode = optionalString(args, "agent_mode") ?? "mocked";
        if (agentMode !== "mocked" && agentMode !== "real") throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "agent_mode must be mocked or real.");
        const scenario = optionalString(args, "scenario");
        if (scenario !== null && (scenario.length > 128 || !isStorableText(scenario))) {
            throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "scenario must be a name of at most 128 characters.");
        }
        const hasAgentModels = args.agent_models !== undefined && args.agent_models !== null;
        const hasDecisionModels = args.decision_models !== undefined && args.decision_models !== null;
        const agentModels = parseWorkflowAgentModels(args.agent_models);
        const decisionModels = parseWorkflowDecisionModels(args.decision_models);
        if (hasAgentModels || hasDecisionModels) mergeWorkflowAgentModels(agentModels, decisionModels);
        const stored = await startWorkflowTest(host, workflowSessionId, {
            expectedRevision: revisionArg(args), definitionHash: requiredString(args, "definition_hash"), inputs: inputsArg(args),
            ...(vars !== null ? { vars } : {}), agentMode, fixtures: parseTestFixtures(args.fixtures), scenario,
            ...(hasAgentModels ? { agentModels: agentModels ?? {} } : {}),
            ...(hasDecisionModels ? { decisionModels: decisionModels ?? {} } : {}),
        }, { actor, operationId });
        return { ...receiptJson(stored.receipt, stored.replayed), test: { agentMode, scenario, notice: WORKFLOW_TEST_NOTICE,
            ...(agentMode === "real" ? { agentNotice: WORKFLOW_TEST_REAL_AGENT_NOTICE } : {}) } };
    }
    const runId = requiredString(args, "run_id");
    if (args.operation === "test_advance") {
        const seconds = args.seconds;
        if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > WORKFLOW_TEST_ADVANCE_MAX_SECONDS) {
            throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `seconds must be an integer from 1 to ${WORKFLOW_TEST_ADVANCE_MAX_SECONDS}.`);
        }
        const stored = await advanceWorkflowTest(host, workflowSessionId, { runId, seconds }, { actor, operationId });
        const receipt = stored.receipt;
        return {
            workflowId: workflowSessionId, operation: "test_advance", replayed: stored.replayed, runId: receipt.runId, seconds: receipt.seconds,
            from: receipt.from, virtualNow: receipt.virtualNow, decided: receipt.decided,
        };
    }
    const interceptionId = requiredString(args, "interception_id");
    const answered = await respondWorkflowTest(host, workflowSessionId, { runId, interceptionId, response: parseTestResponse(args.response) },
        { actor, operationId });
    return {
        workflowId: workflowSessionId, operation: "test_respond", replayed: answered.replayed, runId, interceptionId,
        interception: { operation: answered.interception.operation, state: answered.interception.state },
        node: { nodeExecutionId: answered.node.nodeExecutionId, stateId: answered.node.nodeId, state: answered.node.state, outcome: answered.node.outcome },
    };
}

function graceSecondsArg(args: Record<string, unknown>): number | null {
    const value = args.grace_seconds;
    if (value === undefined || value === null) return null;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > WORKFLOW_STOP_MAX_GRACE_SECONDS) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `grace_seconds must be an integer from 0 to ${WORKFLOW_STOP_MAX_GRACE_SECONDS}.`);
    }
    return value;
}

/**
 * Parse the update_workflow arguments of a run command. `stop` (a graceful
 * stop: optional reason and grace_seconds) only when `options.stop`.
 */
export function parseRunCommandArgs(args: Record<string, unknown>, options: { stop?: boolean } = {}): { workflowSessionId: string; operationId: string; command: WorkflowRunCommand } {
    const workflowSessionId = requiredString(args, "workflow_id");
    const operationId = requiredString(args, "operation_id");
    const runId = optionalString(args, "run_id");
    const operation = args.operation;
    // Batch 7 (n-1): whether the parent is told belongs to a live start; a run command that names it is refused, not ignored.
    if (args.notify_on_completion !== undefined && args.notify_on_completion !== null) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "notify_on_completion applies to publish_and_start and start only.");
    }
    refuseAgentModelsArg(args, operation);
    if (operation === "set_vars") {
        const set: { [key: string]: JsonValue } = kvObjectArg(args, "set") ?? {};
        const keys = deleteKeysArg(args);
        if (Object.keys(set).length === 0 && keys.length === 0) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "set_vars needs set or delete.");
        return { workflowSessionId, operationId, command: { operation, runId, set, delete: keys, expectedKvRevision: kvRevisionArg(args) } };
    }
    if (operation === "pause" || operation === "resume" || operation === "cancel" || (operation === "stop" && options.stop === true)) {
        const reason = optionalString(args, "reason");
        if (reason !== null && reason.length > 500) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "reason must be at most 500 characters.");
        if (operation === "stop") return { workflowSessionId, operationId, command: { operation, runId, reason, graceSeconds: graceSecondsArg(args) } };
        return { workflowSessionId, operationId, command: { operation, runId, reason } };
    }
    throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID",
        `operation must be ${operationWords([...UPDATE_WORKFLOW_OPERATIONS.run, ...(options.stop === true ? ["stop"] : [])])}.`);
}

function runCommandJson(receipt: WorkflowRunCommandReceipt, replayed: boolean): { [key: string]: JsonValue } {
    return { workflowId: receipt.workflowSessionId, operation: receipt.operation, replayed, runId: receipt.runId,
        status: receipt.status, kvRevision: receipt.kvRevision };
}

/** update_workflow operation recover: act on a run that read_workflow shows as needing recovery. */
async function recoverWorkflowFromTool(args: Record<string, unknown>, context: { callerSessionId: string; host: WorkflowToolHost }): Promise<string> {
    const workflowSessionId = requiredString(args, "workflow_id");
    const operationId = requiredString(args, "operation_id");
    refuseAgentModelsArg(args, "recover");
    const requested = optionalString(args, "run_id");
    await authorizeRunControl(context.host, workflowSessionId, context.callerSessionId, requested);
    const runs = await context.host.store.listRuns(workflowSessionId);
    const run = requested ? runs.find(item => item.runId === requested) : runs.find(item => item.mode === "live");
    if (!run) throw new WorkflowStoreError("RUN_NOT_FOUND", requested ? `Run ${requested} is not a run of this workflow.` : "This workflow has no live run.");
    const recovered = await recoverWorkflowRun(context.host, run.runId, { requestedBy: context.callerSessionId, operationId });
    const receipt = recovered.receipt;
    return payload({
        ok: true, workflowId: workflowSessionId, operation: "recover", replayed: recovered.replayed,
        runId: receipt.runId, action: receipt.action, status: receipt.status,
        controller: { status: receipt.controller.status, error: receipt.controller.error, needsRecovery: receipt.controller.needsRecovery },
    });
}

/**
 * An update_workflow command once its caller is known (design 04: one
 * implementation backs the agent tool and a person's command): the test
 * operations (on a host that runs tests), a run command (set_vars, pause,
 * resume, cancel, and stop on a host that stops), or a definition command
 * (replace_definition, publish, publish_and_start, start). `authorize` is
 * called with the workflow named, after its arguments are parsed as each
 * command parses them, before anything changes; `actor` is the caller as
 * its host stamped it, never an argument. Returns the receipt's JSON;
 * throws the refusal.
 */
export async function runUpdateWorkflowCommand(args: Record<string, unknown>, host: WorkflowToolHost, actor: WorkflowActor,
    authorize: (workflowSessionId: string) => Promise<WorkflowRelation | void>): Promise<{ [key: string]: JsonValue }> {
    // Stop, and the test operations while workflow test mode is on (WorkflowHost.testMode, or else the deployment flag;
    // test-mode-switch.ts).
    const testing = resolveWorkflowTestMode(host.testMode);
    const refusal = workflowTestModeRefusal(args.operation, host);
    if (refusal) throw refusal;
    if (args.operation === "readmit") {
        const workflowId = requiredString(args, "workflow_id");
        const reason = requiredString(args, "reason");
        const allowed = new Set(["operation", "operation_id", "workflow_id", "run_id", "pause_id", "reason", "needs_owner", "revision"]);
        if (Object.keys(args).some(key => !allowed.has(key))) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "Unexpected readmit argument.");
        if (reason.length > 500 || (args.needs_owner !== undefined && typeof args.needs_owner !== "boolean")
            || (args.revision !== undefined && (typeof args.revision !== "number" || !Number.isSafeInteger(args.revision) || args.revision < 1))) {
            throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "Use a reason up to 500 characters, a boolean needs_owner and a positive revision.");
        }
        await authorize(workflowId);
        return readmitWorkflow(host, workflowId, { operationId: requiredString(args, "operation_id"), runId: optionalString(args, "run_id"),
            pauseId: requiredString(args, "pause_id"), reason, ...(args.needs_owner ? { needsOwner: true } : {}),
            ...(typeof args.revision === "number" ? { revision: args.revision } : {}) }, actor);
    }
    if (typeof args.operation === "string" && TEST_OPERATIONS.has(args.operation) && testing) {
        return await testOperation(args, host, actor, authorize);
    }
    if (typeof args.operation === "string" && (RUN_COMMANDS.has(args.operation) || args.operation === "stop")) {
        const { workflowSessionId, operationId, command } = parseRunCommandArgs(args, { stop: true });
        const relation = await authorize(workflowSessionId);
        const stored = await controlWorkflowRun(host, workflowSessionId, command,
            { actor, operationId, ...(relation === "ancestor" ? { aboveParent: true } : {}) });
        return runCommandJson(stored.receipt, stored.replayed);
    }
    const { workflowSessionId, operationId, command } = parseUpdateWorkflowArgs(args, { milestone: true, testing });
    await authorize(workflowSessionId);
    // SEMVER_REUSED: an agent's or a person's draft replacement keeps one definition per name and version among the
    // parent's Workflows (WorkflowStore.requireVersionFree).
    const stored = await applyWorkflowUpdate(host, workflowSessionId, command, { actor, operationId, refuseVersionReuse: true });
    return receiptJson(stored.receipt, stored.replayed);
}

/**
 * update_workflow operation approval_respond: a session that controls the Workflow answers its approval for the owner. It
 * answers as its own session's owner, so approvals.respond() applies the owner's checks unchanged (only the Workflow's and
 * the approval's pinned owner answers; the first committed answer wins); the receipt names the session (viaSessionId).
 */
async function approvalFromTool(args: Record<string, unknown>, context: { callerSessionId: string; host: WorkflowToolHost }): Promise<string> {
    const workflowSessionId = requiredString(args, "workflow_id");
    const callerLineage = await context.host.store.readWorkflowLineage(context.callerSessionId);
    if (callerLineage?.agentRoot) {
        throw new WorkflowStoreError("FORBIDDEN", "Sessions inside a Workflow cannot answer approval states.");
    }
    await authorizeRunControl(context.host, workflowSessionId, context.callerSessionId, optionalString(args, "run_id"));
    const owner = await resolveEffectiveSpawnOwner(id => context.host.catalog.getSession(id), context.callerSessionId);
    const actor: WorkflowActor = owner ? { kind: "user", provider: owner.provider, subject: owner.subject }
        : { kind: "agent", sessionId: context.callerSessionId };
    // The receipt is every surface's (approvalReceiptView): the owner shows as a person, never the provider or subject.
    return payload({ ok: true, ...await respondWorkflowApproval(context.host, workflowSessionId, parseApprovalCommand(args), actor, context.callerSessionId) });
}

export async function updateWorkflowFromTool(args: Record<string, unknown>, context: { callerSessionId: string; host: WorkflowToolHost }): Promise<string> {
    try {
        if (args.operation === "recover") return await recoverWorkflowFromTool(args, context);
        if (args.operation === "approval_respond") return await approvalFromTool(args, context);
        const actor: WorkflowActor = { kind: "agent", sessionId: context.callerSessionId };
        // I2: a run command (pause, resume, stop, cancel, set_vars) is control, which every session above the Workflow has; the
        // definition and test operations stay with its parent.
        const operation = typeof args.operation === "string" ? args.operation : "";
        const access: WorkflowAccess = RUN_COMMANDS.has(operation) || operation === "stop" || operation === "readmit" ? "control" : "definition";
        // A cancel by a session above the parent says so, unless it gives its own reason: the relation the authorization
        // returns picks the default after the request is hashed (controlWorkflowRun's aboveParent).
        const runId = typeof args.run_id === "string" ? args.run_id : null;
        const result = await runUpdateWorkflowCommand(args, context.host, actor, async workflowSessionId =>
            access === "control" ? await authorizeRunControl(context.host, workflowSessionId, context.callerSessionId, runId)
                : await authorizeWorkflowAccess(context.host, workflowSessionId, context.callerSessionId, access));
        return payload({ ok: true, ...result });
    } catch (error) {
        return errorPayload(error);
    }
}

/** What a read of a workflow child asks for (design 04 read_workflow; R01 history; mock M04, M10). */
export interface WorkflowViewReadOptions {
    /** The run read (default: the live run). */
    runId?: string | null;
    /** The current revision's YAML; the view only. */
    includeYaml?: boolean;
    /** The next page of one section: a nextCursor a read returned, given back as it was (read-pages.ts). */
    cursor?: unknown;
    /** One node execution of the run: its whole input and its whole output or error. */
    executionId?: unknown;
    /** The rows of each page, 1 to WORKFLOW_READ_PAGE_MAX; by default each section's own (WORKFLOW_READ_PAGE_DEFAULTS). */
    limit?: unknown;
    /** One revision of the run's open KV map (1 to the run's kvRevision): its variables (mock M15 "Inspect update", "Compare snapshots"). */
    kvRevision?: unknown;
    /** With kvRevision: one variable of that revision, whole. */
    kvKey?: unknown;
    /**
     * Test mode is off (review SF-5): a test run (one kept from while it was on) is not a run of this workflow to this read.
     * The view lists none and selects none; a test run's id, as a run, a cursor's run, an execution's or a KV revision's,
     * is refused as an unknown run is. readWorkflowModel sets it from its host's test mode.
     */
    hideTestRuns?: boolean;
    /**
     * Review PRA-F3: who reads, for the run's lastControl: the session whose read_workflow this is (its own actions read "this
     * session"); null for a management, Web API or MCP read (an agent's action reads "another session" with its id).
     */
    callerSessionId?: string | null;
    approvalViewer?: Extract<WorkflowActor, { kind: "user" }>;
}

/** The runs a read may show: all of them, or, with test mode off (`hide`), the live ones (review SF-5). */
const readableRuns = <T extends { mode: string }>(runs: readonly T[], hide: boolean | undefined): T[] =>
    (hide ? runs.filter(run => run.mode !== "test") : [...runs]);

const readInvalid = (message: string): WorkflowStoreError => new WorkflowStoreError("WORKFLOW_READ_INVALID", message);

/** A read's options as an adapter received them (read_workflow's arguments, or readWorkflow's options), for readWorkflowModel. */
export interface WorkflowReadRequest extends Omit<WorkflowViewReadOptions, "includeYaml" | "hideTestRuns" | "callerSessionId" | "approvalViewer"> {
    includeYaml?: unknown; agentVersions?: unknown; definitionRevision?: unknown; stepInput?: unknown;
    /** Phase 3 I7: a re-run plan (readWorkflowRerunPlan), a read of its own. */
    rerunPlan?: unknown;
}

/** Each read option as read_workflow spells it, in the order a refusal names them; readWorkflow's refusals use the option's own name. */
const READ_TOOL_NAMES: { readonly [K in keyof Required<WorkflowReadRequest>]: string } = {
    runId: "run_id", includeYaml: "include_yaml", cursor: "cursor", limit: "limit", executionId: "execution_id", kvRevision: "kv_revision",
    kvKey: "kv_key", agentVersions: "agent_versions", definitionRevision: "definition_revision", stepInput: "step_input", rerunPlan: "rerun_plan",
};

/** Whether a read option is given: an absent or null one is not, nor include_yaml false (the view's default). */
const readOptionGiven = (request: WorkflowReadRequest, key: keyof WorkflowReadRequest): boolean =>
    request[key] !== undefined && request[key] !== null && !(key === "includeYaml" && request[key] === false);

/**
 * The read of its own asked for, the first given of agent versions (q1), a definition revision (q4), a step's inputs (q6)
 * and a re-run plan (I7); else null. Pure.
 */
export function workflowExclusiveRead(request: WorkflowReadRequest): "agentVersions" | "definitionRevision" | "stepInput" | "rerunPlan" | null {
    return (["agentVersions", "definitionRevision", "stepInput", "rerunPlan"] as const).find(key => readOptionGiven(request, key)) ?? null;
}

/**
 * Who reads, for a re-run plan's `allowed` and `grantSource` (session-definitions.ts readWorkflowRerunPlan): the session whose
 * read_workflow this is, or a person's or system caller's actor and the session its call comes from (M3).
 */
export interface WorkflowModelReader {
    callerSessionId?: string | null;
    actor?: WorkflowActor | null;
    originatingSessionId?: string | null;
    /** The person a session's read_workflow answers approvals for: its owner. */
    approvalViewer?: Extract<WorkflowActor, { kind: "user" }> | null;
}

/**
 * One read of a workflow child, as both adapters dispatch it (read_workflow: `names` "tool"; readWorkflow: "api"): a read
 * of its own, any other given option refused by the caller's name for it, or the view, a page or a value. Who may read
 * is decided before this, and what an adapter adds to the view, after it.
 */
export async function readWorkflowModel(host: Pick<WorkflowHost, "store" | "resolveAgent" | "readPackagePins"> & Partial<Pick<WorkflowHost, "catalog">>
    & { testMode?: boolean },
    workflowSessionId: string, request: WorkflowReadRequest, names: "tool" | "api", reader: WorkflowModelReader = {})
    : Promise<{ [key: string]: JsonValue }> {
    const own = workflowExclusiveRead(request);
    const extra = (Object.keys(READ_TOOL_NAMES) as (keyof WorkflowReadRequest)[])
        .filter(key => key !== own && readOptionGiven(request, key)).map(key => (names === "tool" ? READ_TOOL_NAMES[key] : key));
    if (own === "agentVersions") return readWorkflowAgentVersions(host, workflowSessionId, request.agentVersions, extra);
    if (own === "definitionRevision") return readWorkflowDefinitionRevision(host.store, workflowSessionId, request.definitionRevision, extra);
    if (own === "stepInput") return readWorkflowStepInput(host, workflowSessionId, request.stepInput, extra);
    if (own === "rerunPlan") {
        readAlone("A re-run plan is a read of its own", extra);
        if (!host.catalog) throw readInvalid("This host cannot read a re-run plan.");
        // Loaded at call time: session-definitions.ts imports this module.
        const { readWorkflowRerunPlan } = await import("./session-definitions.js");
        return readWorkflowRerunPlan({ store: host.store, catalog: host.catalog }, workflowSessionId, request.rerunPlan, reader);
    }
    // With test mode off (the host's, or else the deployment flag), test runs are not shown and not found (review SF-5).
    const view = await readWorkflowView(host.store, workflowSessionId, { ...request, runId: request.runId ?? null, includeYaml: request.includeYaml === true,
        hideTestRuns: !resolveWorkflowTestMode(host.testMode), callerSessionId: reader.callerSessionId ?? null,
        approvalViewer: reader.approvalViewer ?? (reader.actor?.kind === "user" ? reader.actor : undefined) });
    if (host.readPackagePins && !(["cursor", "executionId", "kvRevision", "kvKey"] as const)
        .some(key => readOptionGiven(request, key))) {
        view.pins = (await host.readPackagePins(workflowSessionId)).map(pin => ({ ...pin }));
    }
    return view;
}

/** A read of its own given with other read options (`extra`, by the caller's names): WORKFLOW_READ_INVALID naming them. */
const readAlone = (what: string, extra: readonly string[]): void => {
    if (extra.length) throw readInvalid(`${what}; leave out ${extra.join(", ")}.`);
};

/**
 * The agent versions publishing the current revision would lock, before anyone publishes (owner decision q1;
 * previewWorkflowAgentVersions): `agent_versions: true` on the tool, `agentVersions: true` on the API. A read of its
 * own: any other read argument given with it (`extra`, by its name as the caller wrote it) is WORKFLOW_READ_INVALID.
 */
export async function readWorkflowAgentVersions(host: Pick<WorkflowHost, "store" | "resolveAgent">, workflowSessionId: string,
    value: unknown, extra: readonly string[] = []): Promise<{ [key: string]: JsonValue }> {
    if (value !== true) throw readInvalid("agent_versions (agentVersions) must be true: it reads the agent versions that publishing would lock.");
    readAlone("The agent versions are a read of their own", extra);
    return previewWorkflowAgentVersions(host, workflowSessionId);
}

/**
 * A definition revision's YAML, to compare two versions of a draft (owner decision q4; mocks M01, M02, M20 "Compare
 * revision"): `definition_revision` on the tool, `definitionRevision` on the API, a read of its own (`extra`: the other
 * read options given with it). The YAML as it was
 * saved (`yaml`) and properly formatted (`formatted`: block style, two-space indent, its comments kept, so a draft written
 * as JSON compares as YAML; null when the text does not parse), with the revision's hash, validity, diagnostics and
 * whether it is the current or the published one. A revision the workflow does not have is DEFINITION_REVISION_NOT_FOUND.
 * Reading changes nothing. Who may read the YAML is the caller's gate (the agent tool: the workflow's parent; the portal:
 * a person who may change the workflow).
 */
export async function readWorkflowDefinitionRevision(store: WorkflowStore, workflowSessionId: string, value: unknown,
    extra: readonly string[] = []): Promise<{ [key: string]: JsonValue }> {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw readInvalid("definition_revision (definitionRevision) must be a positive integer.");
    readAlone("A definition revision is a read of its own", extra);
    const definition = await store.readDefinition(workflowSessionId);
    if (!definition) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    const revision = value <= definition.currentRevision ? await store.readRevision(workflowSessionId, value) : null;
    if (!revision) {
        throw new WorkflowStoreError("DEFINITION_REVISION_NOT_FOUND", `Workflow ${workflowSessionId} has revisions 1 to ${definition.currentRevision}, not ${value}.`);
    }
    return { workflowId: workflowSessionId, definitionRevision: {
        revision: revision.revision, definitionHash: revision.yamlSha256, valid: revision.valid, diagnostics: diagnosticsJson(revision.diagnostics),
        current: revision.revision === definition.currentRevision, published: revision.revision === definition.publishedRevision,
        yaml: revision.yaml, formatted: formattedWorkflowYaml(revision.yaml),
    } };
}

/**
 * YAML properly formatted for reading and comparing: every mapping and list in block style and every string unquoted
 * where it reads the same unquoted, its comments kept; null when it does not parse.
 */
export function formattedWorkflowYaml(source: string): string | null {
    try {
        const document = parseDocument(source);
        if (document.errors.length) return null;
        visit(document, {
            Map(_key, node) { node.flow = false; },
            Seq(_key, node) { node.flow = false; },
            // The stringifier quotes again any string that would read differently plain.
            Scalar(_key, node) { if (node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE") node.type = undefined; },
        });
        return document.toString({ indent: 2, lineWidth: 0 });
    } catch {
        return null;
    }
}

/** Where one input field of an agent step takes its value from (owner decision q6), as the step-input read names it. */
export const WORKFLOW_STEP_INPUT_SOURCES = ["run_input", "previous_step", "variable", "fixed", "keep"] as const;
const BINDING_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;
const YAML_PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const YAML_PLAIN_BINDING = /^\$\{[A-Za-z0-9_$.[\]-]+\}$/;
const STEP_INPUT_FIELD_MAX = 128;

/** `${inputs.name}` or `${kv.name}`, with a name that is not an identifier in brackets as a JSON string. */
function namedBinding(root: "inputs" | "kv", name: string): string {
    return BINDING_NAME.test(name) ? `\${${root}.${name}}` : `\${${root}[${JSON.stringify(name)}]}`;
}

/**
 * What an input field's value is, for the step-input editor: a run input (`${inputs.x}`), a field of what the previous
 * step gave (`${input.path}`, the whole of it for an empty path), a variable (`${kv.x}`), a fixed value (JSON with no
 * expression), or anything else (a default with `??`, a branch value, a value built of several expressions), which the
 * editor keeps as it is written (`keep`, with its text). Expressions are read with the compiler's own parser.
 */
function stepInputBinding(value: JsonValue): { [key: string]: JsonValue } {
    if (typeof value === "string" && value.includes("${")) {
        const parsed = simpleBinding(value);
        const [name] = parsed?.segments ?? [];
        if ((parsed?.root === "inputs" || parsed?.root === "kv") && parsed.segments.length === 1 && typeof name === "string") {
            return { source: parsed.root === "inputs" ? "run_input" : "variable", name };
        }
        // The path as written, so a field left as it is is written back the same.
        if (parsed?.root === "input" && value.startsWith("${input")) return { source: "previous_step", path: value.slice("${input".length, -1).replace(/^\./, "") };
        return { source: "keep", text: value };
    }
    if (typeof value !== "string" && canonicalJson(value).includes("${")) return { source: "keep", text: canonicalJson(value) };
    return { source: "fixed", value };
}

/** `text` as one simple expression (the whole string, no default), or null: another value, or one the grammar refuses. */
function simpleBinding(text: string): BindingExpression | null {
    try {
        const parsed = parseBindingExpression(text, "input");
        return parsed && !parsed.hasDefault && text.trim() === text ? parsed : null;
    } catch (error) {
        if (error instanceof WorkflowBindingError) return null;
        throw error;
    }
}

/** A schema field of a definition as written: inline, or `{ $ref: "#/schemas/<name>" }` resolved in its schemas. */
function writtenSchema(raw: unknown, schemas: unknown): Record<string, unknown> | null {
    if (!isJsonObject(raw)) return null;
    if (Object.keys(raw).length === 1 && typeof raw.$ref === "string" && raw.$ref.startsWith("#/schemas/")) {
        const named = isJsonObject(schemas) ? schemas[raw.$ref.slice("#/schemas/".length)] : undefined;
        return isJsonObject(named) ? named : null;
    }
    return raw;
}

/** The value one field of the new input mapping takes, from the editor's choice for it (`spec`); `current` is its value as written. */
function stepInputValue(field: string, spec: unknown, current: JsonValue | undefined): JsonValue {
    const at = `stepInput.input.${field}`;
    if (!isJsonObject(spec) || typeof spec.source !== "string" || !(WORKFLOW_STEP_INPUT_SOURCES as readonly string[]).includes(spec.source)) {
        throw readInvalid(`${at} must be { source: ${WORKFLOW_STEP_INPUT_SOURCES.join(" | ")}, ... }.`);
    }
    const named = typeof spec.name === "string" && spec.name && spec.name.length <= STEP_INPUT_FIELD_MAX && !/[\u0000-\u001f]/.test(spec.name)
        ? spec.name : null;
    const name = (): string => {
        if (named === null) {
            throw readInvalid(`${at}.name must name a ${spec.source === "run_input" ? "run input" : "variable"} (1 to ${STEP_INPUT_FIELD_MAX} characters).`);
        }
        return named;
    };
    switch (spec.source) {
        case "run_input": return namedBinding("inputs", name());
        case "variable": return namedBinding("kv", name());
        case "previous_step": {
            const path = spec.path ?? "";
            const text = typeof path !== "string" || path.length > 512 ? null : path === "" ? "${input}" : path.startsWith("[") ? `\${input${path}}` : `\${input.${path}}`;
            if (text === null || simpleBinding(text)?.root !== "input") {
                throw readInvalid(`${at}.path must be a field path of the previous step's result, such as review.summary or items[0] (empty: all of it).`);
            }
            return text;
        }
        case "fixed": {
            try { assertJsonValue(spec.value, `${at}.value`); } catch (error) {
                throw readInvalid(error instanceof Error ? error.message : `${at}.value must be a JSON value.`);
            }
            if (canonicalJson(spec.value).includes("${")) throw readInvalid(`${at}.value cannot contain \${: choose where the value comes from instead.`);
            return spec.value as JsonValue;
        }
        default:
            if (current === undefined) throw readInvalid(`${at}: the step has no value written for '${field}' to keep.`);
            return current;
    }
}

/** One mapping value as YAML text on one line: a simple expression plain, any other string, number, list or object as JSON. */
function yamlInline(value: JsonValue): string {
    return typeof value === "string" && YAML_PLAIN_BINDING.test(value) ? value : JSON.stringify(value);
}

/**
 * The definition's text with only step `state`'s input mapping replaced by `input` (its lines, at the step's
 * indentation), or added after the step's last field when it has none; every other line stays as written. A step that is
 * not a block mapping is refused: its inputs are changed in the YAML editor.
 */
function spliceStepInput(source: string, document: ReturnType<typeof parseDocument>, state: string, input: Record<string, JsonValue>): string {
    const step = document.getIn(["states", state], true);
    const refused = () => readInvalid(`Step '${state}' is not written as a block mapping (one field per line), so its inputs are changed in the YAML editor.`);
    if (!isMap(step) || step.flow || !step.items.length) throw refused();
    const keyStart = (key: unknown): number => {
        if (!isScalar(key) || !key.range) throw refused();
        return key.range[0];
    };
    const valueEnd = (pair: { key: unknown; value: unknown }): number => {
        if (isNode(pair.value) && pair.value.range) return pair.value.range[1];
        if (isScalar(pair.key) && pair.key.range) return pair.key.range[1];
        throw refused();
    };
    const lineStart = (offset: number): number => source.lastIndexOf("\n", offset - 1) + 1;
    const lineEnd = (offset: number): number => { const at = source.indexOf("\n", offset); return at === -1 ? source.length : at; };
    // Where a value's own text ends: a block value's range can reach past its last line's newline, onto the next line.
    const textEnd = (offset: number): number => { let at = offset; while (at > 0 && /\s/.test(source[at - 1])) at -= 1; return at; };
    const first = keyStart(step.items[0].key);
    const pad = source.slice(lineStart(first), first);
    if (!/^ *$/.test(pad)) throw refused();
    const entries = Object.entries(input);
    const rendered = [`${pad}input:${entries.length ? "" : " {}"}`,
        ...entries.map(([key, value]) => `${pad}  ${YAML_PLAIN_KEY.test(key) ? key : JSON.stringify(key)}: ${yamlInline(value)}`)].join("\n");
    const current = step.items.find(item => isScalar(item.key) && item.key.value === "input");
    if (current) {
        const start = keyStart(current.key);
        if (lineStart(start) !== start - pad.length) throw refused();
        return `${source.slice(0, lineStart(start))}${rendered}${source.slice(lineEnd(textEnd(valueEnd(current))))}`;
    }
    const at = lineEnd(textEnd(valueEnd(step.items[step.items.length - 1])));
    return `${source.slice(0, at)}\n${rendered}${source.slice(at)}`;
}

/**
 * An agent step's inputs in the current draft, for the step-input editor (owner decision q6): `step_input` on the tool,
 * `stepInput` on the API, `{ state, input? }`, a read of its own. It gives the step's input fields (the properties of
 * its inputSchema, with their required flag, type and description, then any field its input mapping writes that the
 * schema does not name), where each takes its value from now (stepInputBinding), and the run inputs the definition
 * declares. With `input` (field -> { source, name | path | value }; a field left out is removed), it also gives the
 * draft's YAML with only that step's input mapping changed (`proposed.yaml`; every other line as written) and what
 * compiling it says, so the editor shows the change and saves it as a new draft version with replace_definition at
 * `revision` (a changed draft is refused). Reading changes nothing. Only a draft's agent step, written as a block
 * mapping, is edited here; anything else is WORKFLOW_READ_INVALID with what to do instead.
 */
export async function readWorkflowStepInput(host: Pick<WorkflowHost, "store">, workflowSessionId: string, value: unknown,
    extra: readonly string[] = []): Promise<{ [key: string]: JsonValue }> {
    if (!isJsonObject(value) || typeof value.state !== "string" || !value.state) throw readInvalid("step_input (stepInput) must be { state, input? }.");
    readAlone("A step's inputs are a read of their own", extra);
    if (value.input !== undefined && !isJsonObject(value.input)) throw readInvalid("stepInput.input must map each input field to where its value comes from.");
    const state = value.state;
    const definition = await host.store.readDefinition(workflowSessionId);
    if (!definition) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    if (definition.state !== "draft") throw readInvalid("Only a draft's step inputs are edited; a published workflow does not change.");
    const revision = await host.store.readRevision(workflowSessionId, definition.currentRevision);
    if (!revision) throw new WorkflowStoreError("DEFINITION_REVISION_NOT_FOUND", `Workflow ${workflowSessionId} has no revision ${definition.currentRevision}.`);
    const document = parseDocument(revision.yaml);
    let root: unknown = null;
    try { if (!document.errors.length) root = document.toJS(); } catch { root = null; }
    if (!isJsonObject(root)) throw readInvalid(`Revision ${revision.revision} does not parse as YAML, so its steps are changed in the YAML editor.`);
    const step = isJsonObject(root.states) ? root.states[state] : undefined;
    if (!isJsonObject(step)) throw readInvalid(`Revision ${revision.revision} has no step '${state}'.`);
    if (step.type !== "agent") throw readInvalid(`Step '${state}' is a ${String(step.type)} step; only an agent step's inputs are edited here.`);
    const schema = writtenSchema(step.inputSchema, root.schemas);
    const rawProperties = schema?.properties;
    const properties: JsonObject = isJsonObject(rawProperties) ? rawProperties : {};
    const rawRequired = schema?.required;
    const required = Array.isArray(rawRequired) ? rawRequired.filter((name): name is string => typeof name === "string") : [];
    const mapping = isJsonObject(step.input) ? step.input as Record<string, JsonValue> : null;
    const fields: JsonValue[] = [];
    for (const [name, raw] of Object.entries(properties)) {
        const property = writtenSchema(raw, root.schemas) ?? {};
        const type = typeof property.type === "string" ? property.type
            : Array.isArray(property.type) ? property.type.filter(item => typeof item === "string").join(" or ") : null;
        fields.push({ name, declared: true, required: required.includes(name), type,
            description: typeof property.description === "string" ? property.description : null,
            current: mapping && Object.hasOwn(mapping, name) ? stepInputBinding(mapping[name]) : null });
    }
    for (const [name, written] of Object.entries(mapping ?? {})) {
        if (!Object.hasOwn(properties, name)) fields.push({ name, declared: false, required: false, type: null, description: null, current: stepInputBinding(written) });
    }
    const inputsSchema = writtenSchema(isJsonObject(root.inputs) ? root.inputs.schema : undefined, root.schemas);
    const inputProperties = inputsSchema?.properties;
    const stepInput: { [key: string]: JsonValue } = {
        state, revision: revision.revision, definitionHash: revision.yamlSha256, schemaDeclared: schema !== null, fields,
        runInputs: Object.keys(isJsonObject(inputProperties) ? inputProperties : {}),
        inputShape: mapping ? "fields" : step.input === undefined ? "none" : "expression",
        inputText: mapping || step.input === undefined ? null : canonicalJson(step.input),
    };
    if (isJsonObject(value.input)) {
        const built: Record<string, JsonValue> = {};
        for (const [field, spec] of Object.entries(value.input)) {
            if (!field || field.length > STEP_INPUT_FIELD_MAX || /[\u0000-\u001f]/.test(field)) {
                throw readInvalid(`An input field name has 1 to ${STEP_INPUT_FIELD_MAX} characters.`);
            }
            built[field] = stepInputValue(field, spec, mapping?.[field]);
        }
        const yaml = spliceStepInput(revision.yaml, document, state, built);
        // The change is checked where it lands: the new text's step reads exactly the mapping built, or nothing is offered.
        let written: unknown = undefined;
        try {
            const after = parseDocument(yaml);
            written = after.errors.length ? undefined : (after.toJS() as { states?: Record<string, { input?: unknown }> })?.states?.[state]?.input;
        } catch { written = undefined; }
        if (written === undefined || canonicalJson(written) !== canonicalJson(built)) {
            throw readInvalid(`Step '${state}''s inputs could not be written safely into its YAML; change them in the YAML editor.`);
        }
        const compiled = compileWorkflow(yaml);
        stepInput.proposed = { yaml, changed: yaml !== revision.yaml, valid: compiled.valid, diagnostics: diagnosticsJson(compiled.diagnostics) };
    }
    return { workflowId: workflowSessionId, stepInput };
}

/**
 * A bounded JSON read of a workflow child for tools and clients; reading changes nothing. One of three reads:
 * - the view (no cursor, no execution id): the definition, its current revision, graph and runs, and one run (default
 *   the live run) with the newest page of each of its sections (node executions, inbox, outbox and, for a test run, its
 *   intercepted effects), each page's rows oldest first; the rows still open that a page does not hold, however old
 *   (openExecutions, openInbox, openOutbox, test.openInterceptions; at most WORKFLOW_READ_OPEN_MAX each); and how each
 *   section pages on (run.pages: its limit, its nextCursor, null when no older row exists, and whether every open row
 *   is listed). A run of at most `limit` rows per section reads as before: the same rows in the same order.
 * - a section's next page (`cursor`): its rows, oldest first within the page, and the cursor of the page after it.
 * - one node execution of the run (`executionId`; default the live run): its whole input and its whole output or error as
 *   stored, within WORKFLOW_PAYLOAD_MAX_BYTES.
 * Refusals: WORKFLOW_READ_INVALID (the reads mixed, an invalid limit or execution id), WORKFLOW_CURSOR_INVALID (a cursor
 * that is not one a read of this workflow returned, or that names another run than the one named), EXECUTION_NOT_FOUND
 * (an execution that is not one of the run's), and as before WORKFLOW_NOT_FOUND and RUN_NOT_FOUND.
 */
export async function readWorkflowView(store: WorkflowStore, workflowSessionId: string, options: WorkflowViewReadOptions = {}): Promise<{ [key: string]: JsonValue }> {
    const given = (value: unknown) => value !== undefined && value !== null;
    const paging = given(options.cursor);
    const execution = given(options.executionId);
    const kv = given(options.kvRevision);
    if ([paging, execution, kv].filter(Boolean).length > 1) {
        throw readInvalid("A read takes one of a cursor (the next page of a section), an execution id (one execution's whole value) or a KV revision.");
    }
    if (given(options.kvKey) && !kv) throw readInvalid("kv_key names a variable of a KV revision: give kv_revision with it.");
    if ((paging || execution || kv) && options.includeYaml === true) throw readInvalid("include_yaml belongs to the workflow's view, not to a page or to a value.");
    if ((execution || kv) && given(options.limit)) throw readInvalid("limit belongs to the view and its pages, not to a value.");
    if (execution) return readExecution(store, workflowSessionId, options.runId ?? null, options.executionId, options.hideTestRuns, options.approvalViewer);
    if (kv) return readKvRevision(store, workflowSessionId, options.runId ?? null, options.kvRevision, options.kvKey, options);
    if (paging) return readSectionPage(store, workflowSessionId, options.runId ?? null, options.cursor, options.limit, options.hideTestRuns, options.approvalViewer);
    return readOverview(store, workflowSessionId, options);
}

/** A KV snapshot's whole map is sent when its canonical text is at most this many bytes; otherwise each value's preview. */
const KV_WHOLE_MAX_BYTES = WORKFLOW_PAYLOAD_MAX_BYTES;
/** The characters of each value's preview when a snapshot is too large to send whole. */
const KV_ENTRY_PREVIEW_CHARS = 200;

/**
 * One revision of a run's open KV map (default the live run; design 02 open KV, every revision kept; R04, R05; mock M15
 * "Inspect update", "Compare snapshots"): `revision`, the run's accepted revision now (`acceptedRevision`), and its
 * variables sorted by name, each with its size and its sha256 (of its canonical JSON, so two snapshots compare exactly)
 * and its whole value when the map's canonical text is at most 256 KiB, otherwise a 200-character preview (`whole`
 * says which). With `kvKey`, one variable of that revision, whole (a value is at most 256 KiB, the KV limit), or that
 * it is not set. A revision the run does not have is KV_REVISION_NOT_FOUND. Reading changes nothing.
 */
async function readKvRevision(store: WorkflowStore, workflowSessionId: string, runId: string | null, revisionValue: unknown, keyValue: unknown,
    options: Pick<WorkflowViewReadOptions, "hideTestRuns" | "callerSessionId">): Promise<{ [key: string]: JsonValue }> {
    if (typeof revisionValue !== "number" || !Number.isSafeInteger(revisionValue) || revisionValue < 1) {
        throw readInvalid("kv_revision must be a positive integer.");
    }
    const key = keyValue === undefined || keyValue === null ? null : keyValue;
    if (key !== null && (typeof key !== "string" || !key || key.length > WORKFLOW_KV_LIMITS.maxKeyLength || !isStorableText(key))) {
        throw readInvalid(`kv_key must be a variable name of 1 to ${WORKFLOW_KV_LIMITS.maxKeyLength} characters.`);
    }
    if (!await store.readDefinition(workflowSessionId)) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    const runs = readableRuns(await store.listRuns(workflowSessionId), options.hideTestRuns);
    const run = runId ? runs.find(item => item.runId === runId) : runs.find(item => item.mode === "live");
    if (!run) {
        throw new WorkflowStoreError("RUN_NOT_FOUND", runId ? `Run ${runId} is not a run of this workflow.`
            : "This workflow has no live run; name the run whose variables to read (run_id).");
    }
    if (revisionValue > run.kvRevision) {
        throw new WorkflowStoreError("KV_REVISION_NOT_FOUND", `Run ${run.runId} has KV revisions 1 to ${run.kvRevision}, not ${revisionValue}.`);
    }
    const map = await store.readKv(run.runId, revisionValue);
    const change = revisionValue > 1 ? await store.readKvRevisionChange(workflowSessionId, run.runId, revisionValue) : null;
    const revision = { revision: revisionValue, acceptedRevision: run.kvRevision,
        ...(change ? { change: runControlView(change, options.callerSessionId ?? null) } : {}) };
    const values: { [key: string]: JsonValue } = isJsonObject(map) ? map : {};
    const head = { workflowId: workflowSessionId, runId: run.runId };
    if (key !== null) {
        const present = Object.hasOwn(values, key);
        const text = present ? canonicalJson(values[key]) : null;
        return { ...head, kv: { ...revision, key, present,
            ...(text !== null ? { bytes: utf8ByteLength(text), value: workflowPublicValueView(values[key], text) } : {}) } };
    }
    const names = Object.keys(values).sort();
    const bytes = utf8ByteLength(canonicalJson(values));
    const whole = bytes <= KV_WHOLE_MAX_BYTES;
    const entries = names.map(name => {
        const text = canonicalJson(values[name]);
        const view = workflowPublicValueView(values[name], text);
        return { key: name, bytes: utf8ByteLength(text), sha256: sha256Hex(text),
            ...(whole ? { value: view } : { preview: jsonbSafeText(view === values[name] ? text : canonicalJson(view), KV_ENTRY_PREVIEW_CHARS) }) };
    });
    return { ...head, kv: { ...revision, keys: names.length, bytes, whole, entries } };
}

export { workflowResolvedInputsSchema };

/**
 * The workflow view as a person who may read the workflow session but not change the workflow sees it (adversarial
 * review R2-SF-2), as that person cannot read its YAML either: the input schema keeps its shape without the values and
 * notes its author wrote (schemaWithoutLiterals), and each diagnostic keeps its severity and code, with a fixed sentence
 * instead of its path, line and message (which can quote the definition). An agent state's inline prompt
 * (`graph.states[].about.prompt`, withStateAbout) is left out too (stage 2 review S2SF-F1): it is the model's input, as
 * private as a script, and only the YAML's readers may read it. A state's `about.description` stays: the author wrote it
 * to say on the graph what the state does, for everyone who can see the graph. The rest is as read; a page or one value
 * (without a graph or a revision) is unchanged. The portal applies it for such a person, over its GET routes (a
 * Workflow's read and a session definition's read) and so for the MCP server's web mode; whoever may change the workflow
 * gets the whole view.
 */
export function workflowReaderView<T>(view: T): T {
    if (!isJsonObject(view)) return view;
    const out: JsonObject = { ...view };
    if (isJsonObject(out.graph) && out.graph.inputsSchema !== undefined && out.graph.inputsSchema !== null) {
        out.graph = { ...out.graph, inputsSchema: schemaWithoutLiterals(out.graph.inputsSchema) };
    }
    if (isJsonObject(out.graph) && Array.isArray(out.graph.states)) {
        out.graph = { ...out.graph, states: out.graph.states.map(stateWithoutPrompt) };
    }
    if (isJsonObject(out.revision) && Array.isArray(out.revision.diagnostics)) {
        out.revision = { ...out.revision, diagnostics: out.revision.diagnostics.map(item => {
            const severity = isJsonObject(item) && item.severity === "warning" ? "warning" : "error";
            const code = isJsonObject(item) && typeof item.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(item.code) ? item.code : "WORKFLOW_DIAGNOSTIC";
            return { severity, code, message: `This version has ${severity === "warning" ? "a warning" : "an error"}. `
                + "People who can change this workflow see where and why." };
        }) };
    }
    return out as T;
}

/** A graph state as a reader is shown it: its `about` without the inline prompt (S2SF-F1); `about` goes when nothing is left. */
function stateWithoutPrompt(state: JsonValue): JsonValue {
    if (!isJsonObject(state) || !isJsonObject(state.about) || !("prompt" in state.about)) return state;
    const { prompt: _prompt, ...about } = state.about;
    const { about: _about, ...rest } = state;
    return Object.keys(about).length > 0 ? { ...rest, about } : rest;
}

/**
 * A valid revision's graph as the screens draw it: its revision, initial state, states (each with what it is for,
 * withStateAbout) and its input schema with its references resolved (null without one). A Workflow's view and a session
 * definition revision's read (stage 2.1) both show it.
 */
export function workflowGraphJson(ir: WorkflowIR, revision: number): { [key: string]: JsonValue } {
    return { revision, initial: ir.initial, ...(ir.notes !== undefined ? { notes: ir.notes } : {}),
        states: describeWorkflowStates(ir).map(state => withStateAbout(state, ir)),
        inputsSchema: workflowResolvedInputsSchema(ir) };
}

async function readOverview(store: WorkflowStore, workflowSessionId: string, options: WorkflowViewReadOptions): Promise<{ [key: string]: JsonValue }> {
    const definition = await store.readDefinition(workflowSessionId);
    if (!definition) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    // Each section's page size, checked before anything else is read.
    const limits: Record<WorkflowReadSection, number> = {
        executions: workflowReadLimit(options.limit, "executions"), inbox: workflowReadLimit(options.limit, "inbox"),
        outbox: workflowReadLimit(options.limit, "outbox"), interceptions: workflowReadLimit(options.limit, "interceptions"),
    };
    const revision = await store.readRevision(workflowSessionId, definition.currentRevision);
    if (!revision) throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", "The current revision is missing.");
    const graphRevision = definition.publishedRevision ?? definition.currentRevision;
    const graphRow = graphRevision === revision.revision ? revision : await store.readRevision(workflowSessionId, graphRevision);
    // Reading shows any stored graph, request and agent states included; it runs nothing.
    const ir = graphRow?.valid && graphRow.irSha256
        ? await store.readRevisionIr(workflowSessionId, graphRow.revision, graphRow.irSha256) : null;
    const runs = readableRuns(await store.listRuns(workflowSessionId), options.hideTestRuns);
    const selected = options.runId ? runs.find(run => run.runId === options.runId) : runs.find(run => run.mode === "live");
    if (options.runId && !selected) throw new WorkflowStoreError("RUN_NOT_FOUND", `Run ${options.runId} is not a run of this workflow.`);
    const sections = selected ? await runSectionsOf(store, selected, limits, options.approvalViewer) : null;
    // A paused run has settled once no state it admitted is still running; so has a stopping run (migration 0088).
    const pauseSettled = selected?.status === "paused" ? !await store.hasPendingNodes(selected.runId) : null;
    const stopping = selected?.stop && ACTIVE_RUN_STATUSES.includes(selected.status) ? selected.stop : null;
    const stopSettled = stopping !== null ? !await store.hasPendingNodes(selected!.runId) : null;
    // A test run (migration 0088): its notice, virtual clock, interceptions and coverage.
    const test = selected && sections && selected.mode === "test"
        ? await testViewOf(store, workflowSessionId, selected, definition.currentRevision, [...sections.executions.rows, ...sections.openExecutions], limits.interceptions)
        : null;
    // UXP-AD-01, review PRA-F3: who took the run's latest control action, on every read of the view (the session's tool, the
    // management client, the Web API and MCP), as `options.callerSessionId` reads it.
    const control = selected ? await store.readLastRunControl(workflowSessionId, selected.runId) : null;
    const delegated = await store.readWorkflowToolsDelegated(workflowSessionId);
    let spawnedBy: { workflowId: string; stateId: string; visit: number } | null = null;
    if (selected?.startOperationId?.startsWith("spawn:") && definition.parentSessionId) {
        const spawnExec = await store.readNodeExecution(selected.startOperationId.slice("spawn:".length));
        if (spawnExec) spawnedBy = { workflowId: definition.parentSessionId, stateId: spawnExec.nodeId, visit: spawnExec.ordinal };
    }
    const spawnChildrenByExec = new Map<string, JsonValue>();
    let spawnChildrenList: JsonValue[] | null = null;
    if (selected && sections && ir && Object.values(ir.nodes).some(n => n.type === "spawn")) {
        const spawnOpIds = [...new Set(
            [...sections.openExecutions, ...sections.executions.rows]
                .filter(e => e.nodeType === "spawn")
                .map(e => `spawn:${e.nodeExecutionId}`),
        )];
        const children = await store.listSpawnChildrenByExecutions(workflowSessionId, spawnOpIds);
        spawnChildrenList = [];
        for (const child of children) {
            const entry: JsonObject = {
                workflowId: child.workflowSessionId,
                runId: child.runId,
                definition: child.definitionName,
                revision: child.revision,
                status: child.status,
                outcome: child.terminalOutcome,
                stateId: child.stateId,
                visit: child.visit,
                startedAt: child.startedAt,
                endedAt: child.endedAt,
            };
            spawnChildrenList.push(entry);
            spawnChildrenByExec.set(child.nodeExecutionId, entry);
        }
    }
    // Phase 3 I7: where reused and supplied visits came from, and this Workflow's re-runs (a store without re-runs has none).
    const gone = selected && sections
        ? await goneRerunOriginsOf(store, [...sections.executions.rows, ...sections.openExecutions], selected) : new Set<string>();
    const reruns = typeof store.listWorkflowReruns === "function" ? await store.listWorkflowReruns(workflowSessionId) : [];
    const number = definition.sessionDefinitionId
        ? await store.sessionDefinitions.readWorkflowNumber(workflowSessionId)
        : null;
    return {
        workflowId: workflowSessionId, number,
        ...(spawnedBy ? { spawnedBy } : {}),
        ...(delegated !== null ? { delegated } : {}),
        definition: {
            state: definition.state, semver: definition.semver, currentRevision: definition.currentRevision,
            publishedRevision: definition.publishedRevision, publishedDefinitionHash: definition.publishedYamlSha256,
            source: definition.sessionDefinitionId && definition.sessionRevision !== null ? {
                ownerSessionId: definition.parentSessionId, definitionId: definition.sessionDefinitionId, revision: definition.sessionRevision,
            } : null,
            // Whether the parent agent is told when the live run ends (batch 7, n-1): spawn_workflow sets it, a live start sets it again.
            notifyOnCompletion: definition.notifyParent,
            // What publication pinned each named agent state to (migration 0088; R18, R28); only a definition with any shows it.
            ...(definition.publishedAgentPins !== null ? { publishedAgentPins: definition.publishedAgentPins } : {}),
        },
        revision: {
            revision: revision.revision, definitionHash: revision.yamlSha256, valid: revision.valid, irSha256: revision.irSha256,
            name: revision.name, diagnostics: diagnosticsJson(revision.diagnostics),
            ...(options.includeYaml ? { yaml: jsonbSafeText(revision.yaml) } : {}),
        },
        // With the input schema of that revision, its references resolved (batch 7, f-05; null without one).
        graph: ir ? workflowGraphJson(ir, graphRevision) : null,
        runs: runs.map(run => ({ runId: run.runId, mode: run.mode, status: run.status, revision: run.revision, outcome: run.terminalOutcome,
            ...runTimesView(run) })),
        ...(reruns.length ? { reruns: reruns.map(item => ({ workflowId: item.workflowSessionId, runId: item.runId, mode: item.mode,
            fromExecutionId: item.fromExecutionId, status: item.status, createdAt: item.createdAt.toISOString() })) } : {}),
        // Review UI-5: whether test runs are shown (the deployment's test mode is on), said explicitly and only then;
        // a screen shows test runs only where it reads this (absent: hidden), whatever commands the reader may send.
        ...(options.hideTestRuns === false ? { testMode: true } : {}),
        run: selected && sections ? {
            runId: selected.runId, mode: selected.mode, status: selected.status, outcome: selected.terminalOutcome, ...runTimesView(selected),
            ...(selected.toolPause ? { pauseReason: selected.toolPause.reason, toolPause: selected.toolPause } : {}),
            ...(selected.toolAudit ? { toolAudit: selected.toolAudit } : {}),
            ...(selected.prunedExecutions > 0 ? { prunedExecutions: selected.prunedExecutions } : {}),
            ...rerunOfView(selected, gone),
            ...(selected.pausedFrom !== null ? { pausedFrom: selected.pausedFrom, pauseSettled } : {}),
            // A graceful stop (only such a run has one): when it was accepted, its deadline, and while the run is
            // still active, whether its admitted work has settled.
            ...(selected.stop !== null ? { stop: {
                requestedAt: selected.stop.requestedAt.toISOString(), deadline: selected.stop.deadlineAt.toISOString(),
                graceSeconds: selected.stop.graceSeconds, reason: selected.stop.reason,
                ...(stopping !== null ? { settled: stopSettled } : {}),
            } } : {}),
            ...(control ? { lastControl: runControlView(control, options.callerSessionId ?? null) } : {}),
            ...(test !== null ? { test: test.view } : {}),
            // A run deadline (migration 0088; limits.timeoutSeconds): only a run with one shows it (a test
            // run's is on its virtual clock).
            ...(selected.deadlineAt ? { deadline: selected.deadlineAt.toISOString() } : {}),
            terminalState: selected.terminalNodeId,
            output: selected.terminalOutput === null ? null : previewJson(workflowPublicValueView(selected.terminalOutput), 2_000),
            error: selected.terminalError === null ? null : previewJson(selected.status === "stopped"
                ? workflowTerminalErrorView(selected.terminalError) : selected.terminalError, 2_000),
            ...(selected.terminalError === null ? {} : errorWordsView(selected.terminalError)),
            kvRevision: selected.kvRevision,
            kv: previewJson(workflowPublicValueView(selected.kv), 4_000),
            // The run's inputs as it started with them (review UI-13: Start another fills its form with them), bounded as
            // the variables are; a cut preview is not JSON, and a screen then says it cannot read them.
            inputs: previewJson(workflowPublicValueView(selected.inputs), 4_000),
            // OF-S2-7: the agent node models its start chose (by state id); only a run with any shows them, and every other
            // agent node uses its session's model.
            ...(agentModelsView(selected.agentModels)),
            ...(spawnChildrenList ? { spawnChildren: spawnChildrenList } : {}),
            nodeExecutions: sections.executions.rows.map(node => nodeExecutionViewOf(
                node, sections.agents, sections.approvals, sections.decisionInference, sections.agentModels.get(node.nodeExecutionId), spawnChildrenByExec, gone)),
            openExecutions: sections.openExecutions.map(node => nodeExecutionViewOf(
                node, sections.agents, sections.approvals, sections.decisionInference, sections.agentModels.get(node.nodeExecutionId), spawnChildrenByExec, gone)),
            inbox: sections.inbox.rows.map(message => inboxViewOf(message, sections.inputSenders)),
            openInbox: sections.openInbox.map(message => inboxViewOf(message, sections.inputSenders)),
            outbox: sections.outbox.rows.map(message => outboxViewOf(message, sections.intakeOutcomes)),
            openOutbox: sections.openOutbox.map(message => outboxViewOf(message, sections.intakeOutcomes)),
            pages: {
                executions: pageViewOf(limits.executions, sections.executions.nextCursor, sections.openExecutionsComplete),
                inbox: pageViewOf(limits.inbox, sections.inbox.nextCursor, sections.openInboxComplete),
                outbox: pageViewOf(limits.outbox, sections.outbox.nextCursor, sections.openOutboxComplete),
                ...(test !== null ? { interceptions: test.page } : {}),
            },
        } : null,
    };
}

/** How a section pages on, as the view shows it in run.pages. */
function pageViewOf(limit: number, nextCursor: WorkflowReadCursor | null, openComplete: boolean): { [key: string]: JsonValue } {
    return { order: "newest_first", limit, nextCursor, openComplete };
}

/** One page of rows (oldest first within the page) and the cursor of the page after it (null when none is older). */
interface RowPage<T> {
    rows: T[];
    nextCursor: WorkflowReadCursor | null;
}

async function executionsPageOf(store: WorkflowStore, run: WorkflowRunRow, limit: number, after: { enteredAt: string; nodeExecutionId: string } | null)
    : Promise<RowPage<WorkflowNodeExecutionRow>> {
    const page = await store.pageNodeExecutions(run.runId, limit, after);
    const last = page.rows.at(-1);
    return {
        rows: page.rows.map(row => row.node).reverse(),
        nextCursor: page.more && last ? workflowReadCursor(run.workflowSessionId, run.runId, "executions", { enteredAt: last.enteredAt, nodeExecutionId: last.node.nodeExecutionId }) : null,
    };
}

async function inboxPageOf(store: WorkflowStore, run: WorkflowRunRow, limit: number, afterSeq: string | null): Promise<RowPage<WorkflowInboxMessage>> {
    const page = await store.pageInbox(run.runId, limit, afterSeq);
    const last = page.rows.at(-1);
    return {
        rows: [...page.rows].reverse(),
        nextCursor: page.more && last ? workflowReadCursor(run.workflowSessionId, run.runId, "inbox", { seq: String(last.seq) }) : null,
    };
}

async function outboxPageOf(store: WorkflowStore, run: WorkflowRunRow, limit: number, after: { createdAt: string; exchangeId: string } | null)
    : Promise<RowPage<WorkflowOutboxMessage>> {
    const page = await store.pageOutbox(run.runId, limit, after);
    const last = page.rows.at(-1);
    return {
        rows: [...page.rows].reverse(),
        nextCursor: page.more && last ? workflowReadCursor(run.workflowSessionId, run.runId, "outbox", { createdAt: last.createdAt, exchangeId: last.exchangeId }) : null,
    };
}

async function interceptionsPageOf(store: WorkflowStore, run: WorkflowRunRow, limit: number, afterSeq: string | null): Promise<RowPage<WorkflowTestInterception>> {
    const page = await store.pageInterceptions(run.runId, limit, afterSeq);
    const last = page.rows.at(-1);
    return {
        rows: [...page.rows].reverse(),
        nextCursor: page.more && last ? workflowReadCursor(run.workflowSessionId, run.runId, "interceptions", { seq: String(last.seq) }) : null,
    };
}

/** The open rows a page does not hold (each section's rows by its own id). */
function openNotPaged<T>(open: readonly T[], paged: readonly T[], id: (row: T) => string): T[] {
    const shown = new Set(paged.map(id));
    return open.filter(row => !shown.has(id(row)));
}

/** An agent visit as a read shows it: its invocation and, issue I1 review D-2, whether its conversation was lost after its report. */
type AgentVisitRead = WorkflowAgentInvocation & { memoryLost?: WorkflowAgentMemoryLoss };

function runTimesView(run: WorkflowRunRow) {
    return { createdAt: run.createdAt.toISOString(), finishedAt: run.finishedAt?.toISOString() ?? null };
}

async function agentModelsOf(store: WorkflowStore, run: WorkflowRunRow, nodes: readonly WorkflowNodeExecutionRow[]) {
    const groups = new Map<string, { workflowId: string; runId: string; visits: Map<string, string> }>();
    for (const node of nodes) {
        if (node.nodeType !== "agent") continue;
        // Re-run insertion flattens provenance to the original visit, even for successive re-runs.
        const workflowId = node.reusedFromWorkflowSessionId ?? run.workflowSessionId;
        const runId = node.reusedFromRunId ?? run.runId;
        const key = JSON.stringify([workflowId, runId]);
        const group = groups.get(key) ?? { workflowId, runId, visits: new Map<string, string>() };
        group.visits.set(node.nodeExecutionId, node.reusedFromExecutionId ?? node.nodeExecutionId);
        groups.set(key, group);
    }
    const result = new Map<string, JsonValue>();
    await Promise.all([...groups.values()].map(async ({ workflowId, runId, visits }) => {
        const models = await store.readAgentSpawnedModels(workflowId, runId, [...new Set(visits.values())]);
        for (const [visit, source] of visits) {
            const model = models.get(source);
            if (model) result.set(visit, model);
        }
    }));
    return result;
}

/** An agent state's child session and its lifecycle, by node execution id: read only for the agent states shown. */
async function agentInvocationsOf(store: WorkflowStore, runId: string, nodes: readonly WorkflowNodeExecutionRow[]): Promise<Map<string, AgentVisitRead>> {
    const ids = nodes.filter(node => node.nodeType === "agent").map(node => node.nodeExecutionId);
    if (ids.length === 0) return new Map();
    const invocations = await store.listAgentInvocationsFor(runId, ids);
    const continued = invocations.find(invocation => workflowAgentSessionContinues(invocation));
    const lost = continued ? await store.readAgentCycleMemoryLost(continued.workflowSessionId) : new Map<string, WorkflowAgentMemoryLoss>();
    return new Map(invocations.map(invocation => {
        const memoryLost = lost.get(invocation.nodeExecutionId);
        return [invocation.nodeExecutionId, memoryLost ? { ...invocation, memoryLost } : invocation] as const;
    }));
}

async function decisionInferenceOf(store: WorkflowStore, runId: string, nodes: readonly WorkflowNodeExecutionRow[])
    : Promise<Map<string, WorkflowDecisionInferenceSummary[]>> {
    const ids = nodes.filter(node => node.nodeType === "decision").map(node => node.nodeExecutionId);
    if (ids.length === 0) return new Map();
    const byNode = new Map<string, WorkflowDecisionInferenceSummary[]>();
    for (const item of await store.listDecisionInferenceForNodes(runId, ids)) {
        const rows = byNode.get(item.nodeExecutionId) ?? [];
        rows.push(item);
        byNode.set(item.nodeExecutionId, rows);
    }
    return byNode;
}

/**
 * A recipient's later intake refusal of each delivered message shown (design 5.6), by exchange id, shown beside the
 * delivery, which it never rewrites: looked up for exactly the messages shown.
 */
async function intakeOutcomesOf(store: WorkflowStore, runId: string, messages: readonly WorkflowOutboxMessage[])
    : Promise<Map<string, { intakeOutcome: string; intakeOutcomeAt: string }>> {
    return messages.length > 0 ? await store.listOutboxIntakeOutcomes(runId, messages.map(message => message.exchangeId)) : new Map();
}

/**
 * A run's sections as the view shows them: the newest page of each, and its open rows that the page does not hold
 * (each read apart, at most WORKFLOW_READ_OPEN_MAX), with the agent children and delivery outcomes of the rows shown.
 */
async function runSectionsOf(store: WorkflowStore, run: WorkflowRunRow, limits: Record<WorkflowReadSection, number>,
    viewer: WorkflowViewReadOptions["approvalViewer"]) {
    const executions = await executionsPageOf(store, run, limits.executions, null);
    const openNodes = await store.listOpenNodeExecutions(run.runId, WORKFLOW_READ_OPEN_MAX);
    const openExecutions = openNotPaged(openNodes.rows, executions.rows, node => node.nodeExecutionId);
    const shownNodes = [...executions.rows, ...openExecutions];
    const [agents, agentModels] = await Promise.all([agentInvocationsOf(store, run.runId, shownNodes), agentModelsOf(store, run, shownNodes)]);
    const approvals = await approvalViewsOf(store, run, shownNodes, viewer);
    const decisionInference = await decisionInferenceOf(store, run.runId, shownNodes);
    const inbox = await inboxPageOf(store, run, limits.inbox, null);
    const openInputs = await store.listOpenInbox(run.runId, WORKFLOW_READ_OPEN_MAX);
    const openInbox = openNotPaged(openInputs.rows, inbox.rows, message => message.messageId);
    const inputSenders = await inputSendersOf(store, [...inbox.rows, ...openInbox]);
    const outbox = await outboxPageOf(store, run, limits.outbox, null);
    const openSent = await store.listOpenOutbox(run.runId, WORKFLOW_READ_OPEN_MAX);
    const openOutbox = openNotPaged(openSent.rows, outbox.rows, message => message.exchangeId);
    const intakeOutcomes = await intakeOutcomesOf(store, run.runId, [...outbox.rows, ...openOutbox]);
    return {
        executions, openExecutions, openExecutionsComplete: !openNodes.more, agents, agentModels, approvals, decisionInference,
        inbox, openInbox, inputSenders, openInboxComplete: !openInputs.more,
        outbox, openOutbox, openOutboxComplete: !openSent.more, intakeOutcomes,
    };
}

/**
 * What a state is for, beside its graph entry (owner feedback 2026-11-06, finding 7: the Node panel says what a node does
 * in a sentence and what its agent is told): `about.description`, the definition's own description of the state, and an
 * agent state's inline prompt (`about.prompt`; at most 4,000 characters here, its agent session shows it whole). Only a state
 * with either gets `about`; the graph entry is otherwise as before.
 */
function withStateAbout(state: { [key: string]: JsonValue }, ir: WorkflowIR): { [key: string]: JsonValue } {
    const node = typeof state.id === "string" ? ir.nodes[state.id] : undefined;
    if (!node) return state;
    const written = (node as { description?: unknown }).description;
    const description = typeof written === "string" && written.trim() ? jsonbSafeText(written.trim(), 1_000) : null;
    const prompt = node.type === "agent" && "prompt" in node.invoke && node.invoke.prompt.trim() ? jsonbSafeText(node.invoke.prompt.trim(), 4_000) : null;
    const routeNotes = node.type !== "terminal" ? node.routeNotes : undefined;
    const annotated = { ...state, ...(routeNotes !== undefined ? { routeNotes } : {}) };
    if (description === null && prompt === null && node.notes === undefined) return annotated;
    return { ...annotated, about: { ...(description !== null ? { description } : {}), ...(prompt !== null ? { prompt } : {}),
        ...(node.notes !== undefined ? { notes: node.notes } : {}) } };
}

/**
 * OF-S2-7: a run's chosen agent node models as a read shows them ({ agentModels } with any, else nothing); stored choices
 * that cannot be read are said so (agentModelsUnreadable), and the read itself never fails on them (DEV at fed7e7ac).
 */
function agentModelsView(stored: string | null): { agentModels?: JsonValue; agentModelsUnreadable?: true } {
    const read = readStoredAgentModels(stored);
    if ("error" in read) return { agentModelsUnreadable: true };
    return read.models ? { agentModels: read.models as unknown as JsonValue } : {};
}

/** One node execution as a read shows it: its result as bounded previews (an execution read gives the whole value). */
async function approvalViewsOf(store: WorkflowStore, run: WorkflowRunRow, nodes: readonly WorkflowNodeExecutionRow[],
    viewer?: WorkflowViewReadOptions["approvalViewer"]): Promise<Map<string, JsonValue>> {
    const ids = run.mode === "live" ? [...new Set(nodes.filter(node => node.nodeType === "approval").map(node => node.nodeExecutionId))] : [];
    return ids.length > 0 ? store.approvals.readMany(ids, viewer) : new Map();
}

const DECISION_READ_SUMMARY_MAX_BYTES = 4 * 1024;
const DECISION_READ_SUMMARY_TEXT_CHARS = 160;

type WorkflowDecisionReadProbability = { label: string; probability: number };
type WorkflowDecisionReadPolicy = { minimumProbability: number | null; uncertain: boolean };

/** The allow-listed semantic Decision fields a bounded Workflow read may expose. */
export type WorkflowDecisionReadSummary = {
    questionType: "choice" | "noul" | "score";
    outcome: string;
    selection: string | null;
    confidence: number | null;
    score: number | null;
    probabilities: WorkflowDecisionReadProbability[];
    levels: WorkflowDecisionReadProbability[];
    policy: WorkflowDecisionReadPolicy | null;
    model: string;
    truncated: boolean;
};

type WorkflowDecisionReadSummaryValue = Omit<WorkflowDecisionReadSummary, "truncated">;

function decisionReadText(value: unknown): string | null {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

function decisionReadProbability(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function decisionReadProbabilities(value: unknown): WorkflowDecisionReadProbability[] | null {
    if (!isJsonObject(value)) return null;
    const entries = Object.entries(value).map(([label, probability]) => ({ label: label.trim(), probability }));
    return entries.length > 0 && entries.every(entry => entry.label && decisionReadProbability(entry.probability))
        ? entries as WorkflowDecisionReadProbability[] : null;
}

function decisionReadLevelEntries(value: unknown): WorkflowDecisionReadProbability[] | null {
    if (!Array.isArray(value)) return null;
    const entries = value.map(item => isJsonObject(item) ? { label: decisionReadText(item.label), probability: item.probability } : null);
    return entries.length > 0 && entries.every((entry): entry is WorkflowDecisionReadProbability =>
        entry !== null && entry.label !== null && decisionReadProbability(entry.probability)) ? entries : null;
}

function decisionReadPolicy(value: unknown): WorkflowDecisionReadPolicy | null | undefined {
    if (!isJsonObject(value)) return undefined;
    const minimumProbability = value.minimumProbability;
    if ((minimumProbability !== null && !decisionReadProbability(minimumProbability)) || typeof value.uncertain !== "boolean") return undefined;
    return { minimumProbability: minimumProbability as number | null, uncertain: value.uncertain };
}

function decisionReadSummaryValue(output: JsonValue): WorkflowDecisionReadSummaryValue | null {
    if (!isJsonObject(output)) return null;
    const questionType = output.questionType;
    const outcome = decisionReadText(output.outcome);
    const rawModel = output.model;
    const model = isJsonObject(rawModel) ? decisionReadText(rawModel.qualified) : decisionReadText(rawModel);
    if ((questionType !== "choice" && questionType !== "noul" && questionType !== "score") || !outcome || !model) return null;

    if (questionType === "score") {
        const levels = decisionReadLevelEntries(output.levels);
        if (outcome !== "scored" || typeof output.score !== "number" || !Number.isFinite(output.score) || !levels) return null;
        return { questionType, outcome, selection: null, confidence: null, score: output.score,
            probabilities: [], levels, policy: null, model };
    }

    const selection = decisionReadText(output.selection);
    const probabilities = decisionReadProbabilities(output.probabilities);
    const policy = decisionReadPolicy(output.policy);
    if (!selection || !decisionReadProbability(output.confidence) || !probabilities || policy === undefined || policy === null) return null;
    if (questionType === "noul" && (selection !== "yes" && selection !== "no" || !["yes", "no"].every(key => Object.hasOwn(output.probabilities as JsonObject, key)))) return null;
    return { questionType, outcome, selection, confidence: output.confidence, score: null, probabilities, levels: [], policy, model };
}

function decisionReadSummaryBytes(summary: WorkflowDecisionReadSummaryValue, truncated: boolean): number {
    return utf8ByteLength(canonicalJson({ ...summary, truncated } as unknown as JsonValue));
}

/**
 * A transport-neutral, bounded Decision summary for list/page reads. The original semantic output remains available
 * through execution_id; a bounded summary reports truncation instead of forcing UI code to parse a cut JSON preview.
 */
export function workflowDecisionReadSummary(output: JsonValue,
    maxBytes = DECISION_READ_SUMMARY_MAX_BYTES): WorkflowDecisionReadSummary | null {
    const full = decisionReadSummaryValue(output);
    if (!full) return null;
    if (decisionReadSummaryBytes(full, false) <= maxBytes) return { ...full, truncated: false };

    const bounded: WorkflowDecisionReadSummaryValue = {
        ...full,
        outcome: jsonbSafeText(full.outcome, DECISION_READ_SUMMARY_TEXT_CHARS),
        selection: full.selection === null ? null : jsonbSafeText(full.selection, DECISION_READ_SUMMARY_TEXT_CHARS),
        model: jsonbSafeText(full.model, DECISION_READ_SUMMARY_TEXT_CHARS),
        probabilities: [], levels: [],
    };
    const append = (field: "probabilities" | "levels", entries: WorkflowDecisionReadProbability[]) => {
        for (const entry of entries) {
            const candidate = { ...bounded, [field]: [...bounded[field], entry] } as WorkflowDecisionReadSummaryValue;
            if (decisionReadSummaryBytes(candidate, true) <= maxBytes) {
                bounded[field].push(entry);
                continue;
            }
            const clipped = { ...entry, label: jsonbSafeText(entry.label, DECISION_READ_SUMMARY_TEXT_CHARS) };
            const clippedCandidate = { ...bounded, [field]: [...bounded[field], clipped] } as WorkflowDecisionReadSummaryValue;
            if (decisionReadSummaryBytes(clippedCandidate, true) > maxBytes) break;
            bounded[field].push(clipped);
        }
    };
    append("probabilities", full.probabilities);
    append("levels", full.levels);
    return { ...bounded, truncated: true };
}

function decisionInferenceReadView(node: WorkflowNodeExecutionRow, rows: readonly WorkflowDecisionInferenceSummary[]) {
    return rows.map(item => ({
        nodeExecutionId: item.nodeExecutionId,
        attempt: item.attempt,
        usageKnown: item.usageKnown,
        usageState: item.usageKnown === true ? "known"
            : item.usageKnown === false ? "not_reported"
                : node.state === "completed" ? "settlement_incomplete" : "pending",
        latencyMs: item.latencyMs ?? null,
    }));
}

export function workflowDecisionExecutionReadSummary(node: Pick<WorkflowNodeExecutionRow,
    "nodeType" | "resultKind" | "outcome" | "output" | "suppliedFromExecutionId" | "suppliedNote">) {
    if (node.nodeType !== "decision" || node.resultKind !== "business") return null;
    if (!node.suppliedFromExecutionId) return workflowDecisionReadSummary(node.output);
    const outcome = decisionReadText(node.outcome);
    if (!outcome) return null;
    const note = decisionReadText(node.suppliedNote)?.replace(/\s+/g, " ");
    const summarize = (outcome: string, note?: string) => ({
        supplied: true as const, outcome, text: `Supplied · ${outcome}${note ? ` · ${note}` : ""}`,
    });
    const summary = summarize(outcome, note);
    return utf8ByteLength(canonicalJson(summary)) <= DECISION_READ_SUMMARY_MAX_BYTES ? summary
        : summarize(jsonbSafeText(outcome, DECISION_READ_SUMMARY_TEXT_CHARS),
            note && jsonbSafeText(note, DECISION_READ_SUMMARY_TEXT_CHARS));
}

/** Phase 3 I7: the origin Workflows of these visits (and of a re-run's source) that were cleaned up since, for originGone. */
async function goneRerunOriginsOf(store: WorkflowStore, nodes: readonly WorkflowNodeExecutionRow[], run?: WorkflowRunRow | null)
    : Promise<ReadonlySet<string>> {
    const ids = [...nodes.flatMap(node => [node.reusedFromWorkflowSessionId, node.suppliedFromWorkflowSessionId]), run?.rerunOfWorkflowSessionId]
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    return ids.length ? store.listGoneSessions(ids) : new Set();
}

/** A supplied result's actor as a read shows it: who, never a person's account ids. */
/**
 * Phase 3 I7 (design §6.4): where a visit of a re-run came from: `reused` (copied from an earlier run) and `supplied` (a
 * result given at Start, never run), each only on such a visit; `originGone` when the Workflow it came from was cleaned up.
 */
function rerunProvenanceOf(node: WorkflowNodeExecutionRow, gone: ReadonlySet<string>): { [key: string]: JsonValue } {
    const originOf = (workflowId: string | null | undefined, runId: string | null | undefined, executionId: string) => ({
        workflowId: workflowId ?? null, runId: runId ?? null, executionId, ...(workflowId && gone.has(workflowId) ? { originGone: true } : {}),
    });
    return {
        ...(node.reusedFromExecutionId ? { reused: {
            ...originOf(node.reusedFromWorkflowSessionId, node.reusedFromRunId, node.reusedFromExecutionId),
            reusedAt: node.reusedAt ? node.reusedAt.toISOString() : null,
        } } : {}),
        ...(node.suppliedFromExecutionId ? { supplied: {
            from: originOf(node.suppliedFromWorkflowSessionId, node.suppliedFromRunId, node.suppliedFromExecutionId),
            by: workflowActorView(node.suppliedActor), note: node.suppliedNote ?? null, at: node.suppliedAt ? node.suppliedAt.toISOString() : null,
        } } : {}),
    };
}

/** Phase 3 I7: a re-run's source as its run shows it (run.rerunOf); nothing for a run that is not a re-run. */
function rerunOfView(run: WorkflowRunRow, gone: ReadonlySet<string>): { rerunOf?: JsonValue } {
    if (!run.rerunOfWorkflowSessionId || !run.rerunOfRunId) return {};
    const resume = run.rerunResume ?? null;
    return { rerunOf: {
        workflowId: run.rerunOfWorkflowSessionId, runId: run.rerunOfRunId, executionId: run.rerunFromExecutionId ?? null, mode: run.rerunMode ?? null,
        stateId: resume?.fromStateId ?? null, visit: resume?.fromVisit ?? null, revision: resume?.sourceRevision ?? null,
        ...(resume?.supplied ? { supplied: { outcome: resume.supplied.outcome, note: resume.supplied.note, at: resume.supplied.at } } : {}),
        ...(gone.has(run.rerunOfWorkflowSessionId) ? { originGone: true } : {}),
    } };
}

function nodeExecutionViewOf(node: WorkflowNodeExecutionRow, agents: ReadonlyMap<string, AgentVisitRead>,
    approvals: ReadonlyMap<string, JsonValue>, decisionInference: ReadonlyMap<string, WorkflowDecisionInferenceSummary[]>,
    agentModel?: JsonValue, spawnChildren?: ReadonlyMap<string, JsonValue>, gone: ReadonlySet<string> = new Set())
    : { [key: string]: JsonValue } {
    const agent = agents.get(node.nodeExecutionId);
    const inference = decisionInference.get(node.nodeExecutionId);
    const decisionSummary = workflowDecisionExecutionReadSummary(node);
    return {
        nodeExecutionId: node.nodeExecutionId, stateId: node.nodeId, ordinal: node.ordinal, state: node.state,
        outcome: node.outcome, resultKind: node.resultKind, winner: node.winner, attempts: node.effectAttempts, kvRevision: node.kvRevision,
        approval: approvals.get(node.nodeExecutionId) ?? null,
        ...(inference?.length ? { decisionInference: decisionInferenceReadView(node, inference) } : {}),
        ...(decisionSummary ? { decisionSummary } : {}),
        // When the visit started and ended (owner feedback 2026-11-06, finding 7: the Node panel's Now and Runs lines).
        enteredAt: node.enteredAt.toISOString(), ...(node.completedAt !== null ? { endedAt: node.completedAt.toISOString() } : {}),
        // A parallel branch's state: its branch's parallel state execution and index, and the state before
        // it in its branch (its last state is the one no other names; owner decision join-k-of-n, review J1-R1).
        ...(node.scopeId !== ROOT_SCOPE ? { scopeId: node.scopeId, ...branchViewOf(node.scopeId), predecessorId: node.predecessorId } : {}),
        ...(node.nodeType === "parallel" && Array.isArray(node.input) ? { branches: node.input.length } : {}),
        // When a parallel state or a branch state ended (J1c): a success counts only when stored by the time limit.
        ...((node.nodeType === "parallel" || node.scopeId !== ROOT_SCOPE) && node.completedAt !== null ? { completedAt: node.completedAt.toISOString() } : {}),
        ...(node.deadlineAt !== null ? { deadline: node.deadlineAt.toISOString() } : {}),
        ...(node.receive !== null ? { receive: { contract: node.receive.contract, from: node.receive.from, correlation: node.receive.correlation } } : {}),
        ...(agent !== undefined ? { agent: agentViewOf(agent) } : {}),
        ...(agentModel !== undefined ? { agentModel } : {}),
        ...(spawnChildren?.has(node.nodeExecutionId) ? { spawnChild: spawnChildren.get(node.nodeExecutionId)! } : {}),
        ...rerunProvenanceOf(node, gone),
        // The visit's input as it was entered (owner 2026-11-20: a node's details show each visit's input and output), bounded
        // as its output is; an execution read (execution_id) gives it whole. Readers of the output read it under the same gate.
        inputPreview: previewJson(workflowPublicValueView(node.input), 500),
        ...(node.resultKind === "business" ? { outputPreview: previewJson(executionOutputView(node), 500) } : {}),
        ...(node.resultKind === "runtime_error" ? { errorPreview: previewJson(node.error, 500), ...errorWordsView(node.error) } : {}),
    };
}

/** FU-19: a failed visit's or run's error in short plain words, from the whole stored error (error-words.ts); nothing when it says none. */
function errorWordsView(error: JsonValue): { errorWords?: string } {
    const words = workflowErrorWords(error);
    return words ? { errorWords: words } : {};
}

/** One typed input of a run's inbox, as a read shows it. */
async function inputSendersOf(store: WorkflowStore, messages: readonly WorkflowInboxMessage[]) {
    return messages.some(message => message.senderSessionId.startsWith("person:user:"))
        ? store.readInputSenderViews(messages) : new Map<string, JsonValue>();
}

function inboxViewOf(message: WorkflowInboxMessage, senders: ReadonlyMap<string, JsonValue>): { [key: string]: JsonValue } {
    const sender = senders.get(message.senderSessionId) ?? workflowInputSenderView(message.senderSessionId);
    return {
        messageId: message.messageId, contract: message.contract, senderSessionId: sender ? null : message.senderSessionId,
        ...(sender ? { sender } : {}),
        correlation: message.correlation, acceptedAt: message.acceptedAt, expiresAt: message.expiresAt,
        claimedBy: message.consumedBy, claimedAt: message.consumedAt, payloadPreview: previewJson(workflowPublicValueView(message.payload), 300),
    };
}

/** One message a run sent, as a read shows it, with the recipient's later intake refusal when there is one. */
function outboxViewOf(message: WorkflowOutboxMessage, intakeOutcomes: ReadonlyMap<string, { intakeOutcome: string; intakeOutcomeAt: string }>)
    : { [key: string]: JsonValue } {
    const intake = intakeOutcomes.get(message.exchangeId);
    return {
        exchangeId: message.exchangeId, nodeExecutionId: message.nodeExecutionId, recipientSessionId: message.recipientSessionId,
        recipientKind: message.recipientKind, contract: message.contract, state: message.state, attempts: message.attempts,
        createdAt: message.createdAt, deliveredAt: message.receipt?.deliveredAt ?? null, payloadPreview: previewJson(workflowPublicValueView(message.payload), 300),
        ...(message.receipt?.input ? { inputMessageId: message.receipt.input.messageId, claimedBy: message.receipt.input.claimedBy?.nodeExecutionId ?? null } : {}),
        ...(message.error !== null ? { errorPreview: previewJson(message.error, 500) } : {}),
        ...(intake !== undefined ? { ...intake } : {}),
    };
}

/** The next page of one section of a run (read-pages.ts): its rows, oldest first, and the cursor of the page after it. */
async function readSectionPage(store: WorkflowStore, workflowSessionId: string, runId: string | null, cursorValue: unknown, limitValue: unknown,
    hideTestRuns?: boolean, viewer?: WorkflowViewReadOptions["approvalViewer"]): Promise<{ [key: string]: JsonValue }> {
    if (!await store.readDefinition(workflowSessionId)) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    const cursor = parseWorkflowReadCursor(cursorValue, workflowSessionId, runId);
    const limit = workflowReadLimit(limitValue, cursor.section);
    const run = await store.readRun(cursor.runId);
    if (!run || run.workflowSessionId !== workflowSessionId || (hideTestRuns && run.mode === "test")) {
        throw new WorkflowStoreError("WORKFLOW_CURSOR_INVALID", "This cursor names a run that is not a run of this workflow.");
    }
    const page = (items: JsonValue[], nextCursor: WorkflowReadCursor | null): { [key: string]: JsonValue } => ({
        workflowId: workflowSessionId, runId: run.runId, section: cursor.section, order: "newest_first", limit, items, nextCursor,
    });
    const after = cursor.after;
    if (cursor.section === "executions" && "enteredAt" in after) {
        const read = await executionsPageOf(store, run, limit, after);
        const [agents, agentModels] = await Promise.all([agentInvocationsOf(store, run.runId, read.rows), agentModelsOf(store, run, read.rows)]);
        const approvals = await approvalViewsOf(store, run, read.rows, viewer);
        const decisionInference = await decisionInferenceOf(store, run.runId, read.rows);
        const gone = await goneRerunOriginsOf(store, read.rows);
        return page(read.rows.map(node => nodeExecutionViewOf(
            node, agents, approvals, decisionInference, agentModels.get(node.nodeExecutionId), undefined, gone)), read.nextCursor);
    }
    if (cursor.section === "outbox" && "createdAt" in after) {
        const read = await outboxPageOf(store, run, limit, after);
        const intakeOutcomes = await intakeOutcomesOf(store, run.runId, read.rows);
        return page(read.rows.map(message => outboxViewOf(message, intakeOutcomes)), read.nextCursor);
    }
    if (cursor.section === "inbox" && "seq" in after) {
        const read = await inboxPageOf(store, run, limit, after.seq);
        const senders = await inputSendersOf(store, read.rows);
        return page(read.rows.map(message => inboxViewOf(message, senders)), read.nextCursor);
    }
    if (cursor.section === "interceptions" && "seq" in after) {
        if (run.mode !== "test") throw new WorkflowStoreError("WORKFLOW_CURSOR_INVALID", "Only a test run has intercepted effects to page.");
        const read = await interceptionsPageOf(store, run, limit, after.seq);
        const nodes = await interceptedNodesOf(store, run.runId, read.rows, []);
        return page(read.rows.map(item => interceptionViewOf(item, nodes.get(item.nodeExecutionId))), read.nextCursor);
    }
    // parseWorkflowReadCursor gives each section its own position; anything else is not a cursor a read returned.
    throw new WorkflowStoreError("WORKFLOW_CURSOR_INVALID", "This cursor's position is not one of its section's.");
}

/**
 * One node execution of a run (default the live run) with its whole input and its whole output or error as stored (design
 * 04 read_workflow; mock M10 "Inspect typed output"; D07): `input` is the input the visit was entered with (its size and
 * value, as `result` gives them); `result` is null while it is pending; otherwise its kind (output for a
 * business result, error for a runtime error), its size in bytes (UTF-8 canonical JSON) and the value itself. The
 * runtime stores no larger value than WORKFLOW_PAYLOAD_MAX_BYTES; a larger one (none is written) is not sent whole: its
 * bounded preview is, marked whole: false. Only an execution of the run read is shown (EXECUTION_NOT_FOUND otherwise),
 * whatever workflow or run the id belongs to.
 */
async function readExecution(store: WorkflowStore, workflowSessionId: string, runId: string | null, executionIdValue: unknown,
    hideTestRuns?: boolean, viewer?: WorkflowViewReadOptions["approvalViewer"]): Promise<{ [key: string]: JsonValue }> {
    if (typeof executionIdValue !== "string" || !executionIdValue.trim() || executionIdValue.length > 256) {
        throw readInvalid("execution_id must be a node execution id of 1 to 256 characters.");
    }
    const definition = await store.readDefinition(workflowSessionId);
    if (!definition) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    const runs = readableRuns(await store.listRuns(workflowSessionId), hideTestRuns);
    const run = runId ? runs.find(item => item.runId === runId) : runs.find(item => item.mode === "live");
    if (runId && !run) throw new WorkflowStoreError("RUN_NOT_FOUND", `Run ${runId} is not a run of this workflow.`);
    const node = run ? await store.readNodeExecution(executionIdValue) : null;
    if (!run || !node || node.runId !== run.runId) {
        throw new WorkflowStoreError("EXECUTION_NOT_FOUND", run
            ? `Execution ${executionIdValue} is not a node execution of run ${run.runId}.`
            : "This workflow has no live run; name the run whose execution to read (run_id).");
    }
    const inference = (await decisionInferenceOf(store, run.runId, [node])).get(node.nodeExecutionId);
    const agentModel = (await agentModelsOf(store, run, [node])).get(node.nodeExecutionId);
    const decisionSummary = workflowDecisionExecutionReadSummary(node);
    return {
        workflowId: workflowSessionId,
        runId: run.runId,
        execution: {
            nodeExecutionId: node.nodeExecutionId, stateId: node.nodeId, ordinal: node.ordinal, state: node.state,
            ...(node.toolChange ? { toolChange: node.toolChange } : {}),
            outcome: node.outcome, resultKind: node.resultKind, winner: node.winner, attempts: node.effectAttempts,
            approval: (await approvalViewsOf(store, run, [node], viewer)).get(node.nodeExecutionId) ?? null,
            ...(agentModel !== undefined ? { agentModel } : {}),
            ...(inference?.length ? { decisionInference: decisionInferenceReadView(node, inference) } : {}),
            ...(decisionSummary ? { decisionSummary } : {}),
            ...(node.scopeId !== ROOT_SCOPE ? { scopeId: node.scopeId, ...branchViewOf(node.scopeId) } : {}),
            enteredAt: node.enteredAt.toISOString(), completedAt: node.completedAt === null ? null : node.completedAt.toISOString(),
            ...rerunProvenanceOf(node, await goneRerunOriginsOf(store, [node])),
            input: storedValueOf(workflowPublicValueView(node.input)),
            result: executionResultOf(node),
        },
    };
}

/**
 * A stored value as an execution read gives it: its size in bytes (UTF-8 canonical JSON) and the value, whole within
 * WORKFLOW_PAYLOAD_MAX_BYTES; a larger one (none is written) is its bounded preview, marked whole: false.
 */
function storedValueOf(value: JsonValue): { [key: string]: JsonValue } {
    const bytes = utf8ByteLength(canonicalJson(value));
    return bytes <= WORKFLOW_PAYLOAD_MAX_BYTES
        ? { bytes, whole: true, value }
        : { bytes, whole: false, limitBytes: WORKFLOW_PAYLOAD_MAX_BYTES, preview: previewJson(value, 4_000) };
}

/** An execution's stored result, whole within WORKFLOW_PAYLOAD_MAX_BYTES; null while it is pending. */
function executionResultOf(node: WorkflowNodeExecutionRow): { [key: string]: JsonValue } | null {
    if (node.state !== "completed" || node.resultKind === null) return null;
    const kind = node.resultKind === "business" ? "output" : "error";
    return { kind, ...storedValueOf(node.resultKind === "business" ? executionOutputView(node) : node.error) };
}

function executionOutputView(node: WorkflowNodeExecutionRow): JsonValue {
    const output = node.output;
    if (!isJsonObject(output)) return workflowPublicValueView(output);
    if (node.nodeType === "approval" && Object.hasOwn(output, "decidedBy")) {
        return workflowPublicValueView({ ...output, decidedBy: workflowActorView(output.decidedBy) });
    }
    if (Array.isArray(node.receive?.contract) && typeof output.from === "string") {
        const sender = workflowInputSenderView(output.from);
        if (sender) return workflowPublicValueView({ ...output, from: sender });
    }
    return workflowPublicValueView(output);
}

/**
 * A test run as read_workflow shows it (design 05; R28): the permanent notice
 * (scripts run normally; framework tools are mocked), its agent mode, the
 * revision it tested and whether a newer one makes its result stale, its
 * virtual clock, the newest page of its intercepted effects and those still
 * waiting for an answer that the page does not hold (each with its
 * arguments, the schema an answer must match and its answer: kind,
 * disposition, value), and its coverage over all its node executions: the
 * states it entered and did not, the routes it took, each state's outcomes,
 * and the effects still waiting for an answer. Bounded; reading changes
 * nothing. `known` are node executions already read (the others an
 * interception names are read by id).
 */
async function testViewOf(store: WorkflowStore, workflowSessionId: string, run: WorkflowRunRow, currentRevision: number,
    known: readonly WorkflowNodeExecutionRow[], limit: number): Promise<{ view: { [key: string]: JsonValue }; page: { [key: string]: JsonValue } }> {
    const page = await interceptionsPageOf(store, run, limit, null);
    const open = await store.listOpenInterceptions(run.runId, WORKFLOW_READ_OPEN_MAX);
    const openApart = openNotPaged(open.rows, page.rows, item => item.interceptionId);
    const nodes = await interceptedNodesOf(store, run.runId, [...page.rows, ...openApart], known);
    const ir = await store.readRevisionIr(workflowSessionId, run.revision, run.irSha256);
    const coverage = await store.testCoverage(run.runId);
    const entered = new Set(coverage.entered);
    const outcomes = new Map<string, Set<string>>();
    for (const { stateId, outcome } of coverage.outcomes) outcomes.set(stateId, (outcomes.get(stateId) ?? new Set<string>()).add(outcome));
    const virtualSeconds = run.virtualNow === null ? null : Math.round((run.virtualNow.getTime() - Date.parse(WORKFLOW_TEST_EPOCH)) / 1000);
    return {
        view: {
            notice: WORKFLOW_TEST_NOTICE,
            agentMode: run.testAgentMode,
            // What a real-agent test pinned its named agents to when it was admitted (migration 0088; R18, R28).
            ...(run.testAgentMode === "real" ? { agentNotice: WORKFLOW_TEST_REAL_AGENT_NOTICE, agentPins: run.testAgentPins } : {}),
            scenario: run.testScenario,
            testedRevision: run.revision,
            stale: run.revision !== currentRevision,
            virtualClock: run.virtualNow === null ? null : { now: run.virtualNow.toISOString(), elapsedSeconds: virtualSeconds },
            interceptions: page.rows.map(item => interceptionViewOf(item, nodes.get(item.nodeExecutionId))),
            openInterceptions: openApart.map(item => interceptionViewOf(item, nodes.get(item.nodeExecutionId))),
            coverage: {
                // Counted over every node execution of the run (store.testCoverage), however long its history.
                complete: true,
                entered: [...entered].sort(),
                notEntered: Object.keys(ir.nodes).filter(id => !entered.has(id)).sort(),
                routes: [...coverage.routes].sort((a, b) => canonicalKey(a.from, a.route, a.to).localeCompare(canonicalKey(b.from, b.route, b.to))),
                outcomes: Object.fromEntries([...outcomes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, seen]) => [id, [...seen].sort()])),
                // Every effect still waiting (at most WORKFLOW_READ_OPEN_MAX; run.pages.interceptions.openComplete says whether all).
                unanswered: open.rows.map(item => item.interceptionId),
            },
        },
        page: pageViewOf(limit, page.nextCursor, !open.more),
    };
}

/** The node executions of the given intercepted effects, by id: those already read, and the others read now by id. */
async function interceptedNodesOf(store: WorkflowStore, runId: string, items: readonly WorkflowTestInterception[], known: readonly WorkflowNodeExecutionRow[])
    : Promise<Map<string, WorkflowNodeExecutionRow>> {
    const byId = new Map(known.map(node => [node.nodeExecutionId, node] as const));
    const missing = [...new Set(items.map(item => item.nodeExecutionId))].filter(id => !byId.has(id));
    if (missing.length > 0) for (const node of await store.listNodeExecutionsByIds(runId, missing)) byId.set(node.nodeExecutionId, node);
    return byId;
}

function canonicalKey(...parts: string[]): string {
    return JSON.stringify(parts);
}

/**
 * One intercepted effect of a test run, as read_workflow shows it. An error answer is an error (S6-SF2 verification): its
 * secrets are hidden, as the state's own error is, before its preview is cut; any other answer is shown as given.
 */
function interceptionViewOf(item: WorkflowTestInterception, node: WorkflowNodeExecutionRow | undefined): { [key: string]: JsonValue } {
    return {
        interceptionId: item.interceptionId, operation: item.operation, tool: item.tool, nodeExecutionId: item.nodeExecutionId,
        stateId: node?.nodeId ?? null, state: item.state, arguments: previewJson(item.arguments, 1_000), argumentsSha256: item.argumentsSha256,
        responseSchema: item.responseSchema, virtualAt: item.virtualAt.toISOString(),
        response: item.response === null ? null : {
            kind: item.response.kind, disposition: item.response.disposition,
            value: previewJson(item.response.kind === "error" ? redactWorkflowErrorValue(item.response.value) : item.response.value, 1_000),
            sha256: item.response.sha256, respondedAt: item.response.respondedAt.toISOString(),
        },
    };
}

/** A parallel branch's state, as read_workflow shows it: the parallel state execution its branch belongs to, and its index. */
function branchViewOf(scopeId: string): { [key: string]: JsonValue } {
    const scope = parseBranchScope(scopeId);
    return scope === null ? {} : { branch: { parallelNodeExecutionId: scope.parallelNodeExecutionId, index: scope.index } };
}

/**
 * An agent state's child, as read_workflow shows it: the session to open for its session, and where its lifecycle is; and,
 * issue I1 review D-2, `memoryLost` ({ cycle, reason, at }) when a continued visit's conversation was lost after its report.
 */
function agentViewOf(invocation: AgentVisitRead): { [key: string]: JsonValue } {
    return {
        childSessionId: invocation.childSessionId,
        task: invocation.task.source === "prompt" ? { source: "prompt" }
            : { source: "agent", name: invocation.task.name, package: invocation.task.package, version: invocation.task.version,
                // The exact package revision the child runs (R18), when the publication pinned one.
                ...(invocation.task.packageId && invocation.task.revision ? { packageId: invocation.task.packageId, revision: invocation.task.revision } : {}) },
        controllingSessionId: invocation.controllingSessionId,
        spawned: invocation.spawnedAt !== null,
        spawnAttempts: invocation.spawnAttempts,
        end: invocation.endRequested,
        endSent: invocation.endSentAt !== null,
        ...(invocation.endChildStatus !== null ? { endChildStatus: invocation.endChildStatus } : {}),
        ...(invocation.memoryLost ? { memoryLost: { cycle: invocation.memoryLost.cycle, reason: invocation.memoryLost.reason, at: invocation.memoryLost.at } } : {}),
    };
}

/**
 * UXP-AD-01: a run's latest control action as read_workflow shows it to `callerSessionId`: what it was, who took it and
 * when, and its reason when it had one. Who: "this session" (the calling session), "another session" (with its sessionId), "a
 * person" (with the name the portal knows them by, when it has one; never their sign-in identity) or "system" (with its
 * name). Pure.
 */
export function runControlView(control: WorkflowRunControl, callerSessionId: string | null): { [key: string]: JsonValue } {
    const by = workflowActorView(control.actor, callerSessionId, control.displayName);
    return { operation: control.operation, ...by, at: control.at.toISOString(), ...(control.reason ? { reason: control.reason } : {}) };
}

/**
 * What workflowApprovalAnswers checks besides the read itself, judged by PostgreSQL's clock as approvals.respond() judges it:
 * the run, whether each listed approval's deadline has passed (`due`), and whether each branch parent is open (`parents`;
 * a missing parent is closed).
 */
export interface WorkflowApprovalState {
    run?: { runId: string; mode: string; status: string; stop: boolean } | null;
    due?: Record<string, boolean>;
    parents?: Record<string, boolean>;
}

/** The approval rows a read shows: an overview's executions, a page's items, or one execution. */
function approvalExecutionsOf(view: Record<string, unknown>): JsonObject[] {
    const run = isJsonObject(view.run) ? view.run : null;
    const list = (value: unknown): JsonValue[] => (Array.isArray(value) ? value as JsonValue[] : []);
    const all = run ? [...list(run.nodeExecutions), ...list(run.openExecutions)] : [...list(view.items), view.execution as JsonValue];
    return all.filter((item): item is JsonObject => isJsonObject(item) && isJsonObject(item.approval) && typeof item.approval.approvalId === "string");
}

const branchParentOf = (execution: JsonObject): string | null =>
    isJsonObject(execution.branch) && typeof execution.branch.parallelNodeExecutionId === "string" ? execution.branch.parallelNodeExecutionId : null;

/** The run and branch parents behind a read's approval rows, for workflowApprovalAnswers; null when it shows none. */
export async function workflowApprovalState(store: WorkflowStore, view: Record<string, unknown>): Promise<WorkflowApprovalState | null> {
    const executions = approvalExecutionsOf(view);
    const runId = isJsonObject(view.run) && typeof view.run.runId === "string" ? view.run.runId : typeof view.runId === "string" ? view.runId : null;
    if (executions.length === 0 || runId === null) return null;
    const run = await store.readRun(runId);
    const approvalIds = executions.map(execution => (execution.approval as JsonObject).approvalId as string);
    const parentIds = executions.map(branchParentOf).filter((id): id is string => id !== null);
    const nodes = await store.readNodeDeadlines([...new Set([...approvalIds, ...parentIds])]);
    const due: Record<string, boolean> = {};
    for (const id of approvalIds) due[id] = nodes.get(id)?.due !== false;
    const parents: Record<string, boolean> = {};
    for (const id of parentIds) parents[id] = nodes.get(id)?.state === "pending" && nodes.get(id)?.due !== true;
    return { run: run ? { runId: run.runId, mode: run.mode, status: run.status, stop: run.stop !== null } : null, due, parents };
}

/**
 * Whether each approval a read shows takes an answer now from the caller (approval_respond), by the rules
 * approvals.respond() applies: the Workflow takes the answer (`acceptsAnswer`); the caller is the Workflow's current owner
 * (`callerIsOwner`; for a session, its owner), may control it (`mayControl`) and is the approval's pinned owner (the row's
 * `viewerIsPinnedOwner`); the live run and the approval's branch are open; and the deadline has not passed. The run, branch
 * and deadline come from `state` (workflowApprovalState: PostgreSQL's clock, never this host's). It sets each row's `mayAnswer`
 * and, when false, `answerReason`: the one field every surface reads. It only lowers: a row already false stays so, and
 * without `state` (a surface over a read already answered, such as the Portal) a row keeps its own run, branch and deadline answer.
 */
export function workflowApprovalAnswers(view: Record<string, unknown>, options: {
    callerIsOwner: boolean; mayControl?: boolean; acceptsAnswer?: boolean; state?: WorkflowApprovalState | null }): void {
    const overview = isJsonObject(view.run) ? view.run : null;
    const state = options.state ?? null;
    const closed = (execution: JsonObject): boolean => {
        const run = state?.run ?? null;
        const branch = branchParentOf(execution);
        return !run || run.mode !== "live" || run.stop || !["admitted", "running", "paused"].includes(run.status)
            || (branch !== null && state?.parents?.[branch] !== true);
    };
    const annotate = (execution: JsonValue): JsonValue => {
        if (!isJsonObject(execution) || !isJsonObject(execution.approval) || typeof execution.approval.approvalId !== "string") return execution;
        const approval = execution.approval;
        if (approval.mayAnswer === false) return execution;
        let reason: string | null = null;
        if (options.acceptsAnswer === false) reason = "This Workflow does not accept a person's approval answer.";
        else if (!options.callerIsOwner || options.mayControl === false || approval.viewerIsPinnedOwner !== true) reason = "Only the pinned owner, while still the Workflow's owner, can answer.";
        else if (approval.status !== "pending" || (state === null ? approval.mayAnswer !== true : closed(execution))) {
            reason = "This approval no longer accepts a new answer.";
        } else if (state !== null && state.due?.[String(approval.approvalId)] !== false) {
            reason = "The approval deadline has passed.";
        }
        return { ...execution, approval: { ...approval, mayAnswer: reason === null, answerReason: reason } };
    };
    if (overview) {
        view.run = { ...overview, ...(Array.isArray(overview.nodeExecutions) ? { nodeExecutions: overview.nodeExecutions.map(annotate) } : {}),
            ...(Array.isArray(overview.openExecutions) ? { openExecutions: overview.openExecutions.map(annotate) } : {}) };
        return;
    }
    if (Array.isArray(view.items)) view.items = view.items.map(item => annotate(item as JsonValue));
    if (isJsonObject(view.execution)) view.execution = annotate(view.execution);
}

export async function readWorkflowFromTool(args: Record<string, unknown>, context: { callerSessionId: string; host: WorkflowToolHost }): Promise<string> {
    try {
        const workflowSessionId = requiredString(args, "workflow_id");
        try {
            await authorizeWorkflowAccess(context.host, workflowSessionId, context.callerSessionId, "read");
        } catch (error) {
            if (!(error instanceof WorkflowStoreError) || error.code !== "WORKFLOW_NOT_FOUND"
                || typeof context.host.catalog.getChildOutcome !== "function") throw error;
            // A cleaned-up Workflow: its outcome kept with its parent, for the parent and every session above it (I2).
            const retained = await context.host.catalog.getChildOutcome(workflowSessionId);
            if (!retained?.parentSessionId || !await mayReadRetainedWorkflow(context.host, retained.parentSessionId, context.callerSessionId)) {
                throw error;
            }
            return payload({ ok: true, ...retainedWorkflowReadModel(workflowSessionId, retained, args) });
        }
        // A session answers approvals as its owner (approvalFromTool), so it reads them as its owner.
        const owner = await resolveEffectiveSpawnOwner(id => context.host.catalog.getSession(id), context.callerSessionId);
        const approvalViewer = owner ? { kind: "user" as const, provider: owner.provider, subject: owner.subject } : null;
        // cursor, limit and execution_id are passed as they came: the read checks them (WORKFLOW_CURSOR_INVALID, WORKFLOW_READ_INVALID).
        const view = await readWorkflowModel(context.host, workflowSessionId, {
            runId: optionalString(args, "run_id"), includeYaml: args.include_yaml, cursor: args.cursor, limit: args.limit,
            executionId: args.execution_id, kvRevision: args.kv_revision, kvKey: args.kv_key, agentVersions: args.agent_versions,
            definitionRevision: args.definition_revision, stepInput: args.step_input, rerunPlan: args.rerun_plan,
        }, "tool", { callerSessionId: context.callerSessionId, approvalViewer });
        // Report (never change) whether an active run's controller can still end it; the view only (a page, an execution's value
        // or a read of its own has no run object).
        const shown = isJsonObject(view.run) && typeof view.run.runId === "string" ? await context.host.store.readRun(view.run.runId) : null;
        if (shown && isJsonObject(view.run) && ACTIVE_RUN_STATUSES.includes(shown.status)) {
            const controller = await inspectWorkflowController(context.host, shown);
            view.run = { ...view.run, controller: { status: controller.status, error: controller.error, needsRecovery: controller.needsRecovery } };
        }
        // Each approval row's mayAnswer, on an overview, a page and one execution alike.
        const state = await workflowApprovalState(context.host.store, view);
        if (state) {
            const workflowOwner = (await context.host.catalog.getSession(workflowSessionId))?.owner;
            const runId = state.run?.runId ?? (isJsonObject(view.run) ? view.run.runId : view.runId) as string;
            const callerInsideWorkflow = Boolean((await context.host.store.readWorkflowLineage(context.callerSessionId))?.agentRoot);
            const mayControl = !callerInsideWorkflow && await authorizeRunControl(context.host, workflowSessionId, context.callerSessionId, runId)
                .then(() => true, () => false);
            workflowApprovalAnswers(view, { mayControl, state, callerIsOwner: !!approvalViewer && !!workflowOwner
                && workflowOwner.provider === approvalViewer.provider && workflowOwner.subject === approvalViewer.subject });
        }
        return payload({ ok: true, ...view });
    } catch (error) {
        return errorPayload(error);
    }
}

/**
 * send_workflow_input: the calling session (from the host) gives a run typed
 * input. Its rule is the typed-input rule (authority.ts), which the store
 * decides again under its locks: the parent, or a live session owned by the
 * same user as the workflow; unknown or system ownership allows nothing. So
 * every session above a Workflow in a user's tree may send to it (I2), as it
 * may read and control it.
 */
export async function sendWorkflowInputFromTool(args: Record<string, unknown>, context: { callerSessionId: string; host: WorkflowToolHost }): Promise<string> {
    try {
        const workflowSessionId = requiredString(args, "workflow_id");
        const contract = requiredString(args, "contract");
        const operationId = requiredString(args, "operation_id");
        if (!Object.hasOwn(args, "payload")) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "payload is required.");
        const payloadValue = inputJsonArg(args.payload, "payload");
        const correlation = args.correlation === undefined || args.correlation === null ? undefined : inputJsonArg(args.correlation, "correlation");
        const ttl = args.ttl_seconds;
        if (ttl !== undefined && ttl !== null && typeof ttl !== "number") throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "ttl_seconds must be an integer.");
        const sent = await sendTypedWorkflowInput(context.host, {
            workflowSessionId, senderSessionId: context.callerSessionId, runId: optionalString(args, "run_id"), contract,
            correlation, payload: payloadValue, ttlSeconds: typeof ttl === "number" ? ttl : null, operationId,
        });
        const receipt = sent.receipt;
        return payload({
            ok: true, replayed: sent.replayed, workflowId: receipt.workflowSessionId, runId: receipt.runId, messageId: receipt.messageId,
            senderSessionId: receipt.senderSessionId, operationId: receipt.operationId, contract: receipt.contract,
            requestSha256: receipt.requestSha256, payloadSha256: receipt.payloadSha256, acceptedAt: receipt.acceptedAt, expiresAt: receipt.expiresAt,
            claimedBy: receipt.claimedBy ? { nodeExecutionId: receipt.claimedBy.nodeExecutionId, stateId: receipt.claimedBy.stateId } : null,
        });
    } catch (error) {
        return errorPayload(error);
    }
}

export const WORKFLOW_CHILD_WORKFLOWS_TOOL = "child_workflows";

export const CHILD_WORKFLOWS_TOOL_SPEC = {
    description: "List, read, stop, or cancel child Workflows started by this Workflow. Only reaches child Workflows whose parent is this Workflow.",
    parameters: {
        type: "object",
        properties: {
            operation: { type: "string", enum: ["list", "read", "stop", "cancel"], description: "Operation to perform." },
            status: { type: "string", enum: ["active", "ended", "all"], description: "For list: filter by child run status (default: active)." },
            definition: { type: "string", description: "For list: optional definition name filter." },
            limit: { type: "number", description: "For list: max rows 1..100 (default: 50)." },
            cursor: { type: "string", description: "For list: pagination cursor from a previous call." },
            workflow_id: { type: "string", description: "For read/stop/cancel: child Workflow session id." },
            full_output: { type: "boolean", description: "For read: only the child's result, run.output its whole output (JSON text), not a preview." },
            operation_id: { type: "string", description: "For stop/cancel: stable idempotency key." },
            grace_seconds: { type: "number", description: "For stop: grace period 0..3600 seconds (default: 60)." },
            reason: { type: "string", description: "For stop/cancel: optional reason." },
        },
        required: ["operation"],
    },
} as const;

const childNotFound = (workflowSessionId: string): WorkflowStoreError =>
    new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No child Workflow ${workflowSessionId} belongs to this Workflow.`);

/**
 * child_workflows reaches the calling Workflow's own children only: the parent relation of the Workflow access rule
 * (access.ts). Anything else, a grandchild included, answers WORKFLOW_NOT_FOUND.
 */
async function authorizeChildOfWorkflow(host: WorkflowToolHost, workflowSessionId: string, callerWorkflowSessionId: string): Promise<void> {
    const decision = await decideWorkflowAccess(host, workflowSessionId, callerWorkflowSessionId).catch(error => {
        if (error instanceof WorkflowStoreError && error.code === "WORKFLOW_NOT_FOUND") throw childNotFound(workflowSessionId);
        throw error;
    });
    if (!decision.allowed || decision.relation !== "parent") throw childNotFound(workflowSessionId);
}

/**
 * child_workflows read with `full_output` (I6): the child's result only, so the answer stays small whatever its graph and
 * history: `run.output` is the whole output as its stored canonical JSON text (at most 256 KiB, the most a run's output may
 * be; JSON null is the text "null", no output is null), once.
 */
function childResultView(workflowSessionId: string, deleted: boolean, run: { [key: string]: JsonValue }, outputText: string | null)
    : { [key: string]: JsonValue } {
    return {
        workflowId: workflowSessionId, ...(deleted ? { deleted: true } : {}),
        run: { runId: run.runId ?? null, status: run.status ?? null, outcome: run.outcome ?? null, terminalState: run.terminalState ?? null,
            output: outputText, error: run.error ?? null },
    };
}

function fullOutputArg(args: Record<string, unknown>): boolean {
    const value = args.full_output;
    if (value === undefined || value === null) return false;
    if (typeof value !== "boolean") throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "full_output must be true or false.");
    return value;
}

/**
 * child_workflows tool: list, read, stop, and cancel child Workflows owned by callerWorkflowSessionId.
 * Exposed only to a Workflow's script states and direct agent steps.
 */
export async function childWorkflowsFromTool(
    args: Record<string, unknown>,
    context: { callerWorkflowSessionId: string; host: WorkflowToolHost },
): Promise<string> {
    try {
        const op = typeof args.operation === "string" ? args.operation : "";
        if (op === "list") {
            const status = args.status === undefined ? "active" : args.status;
            if (status !== "active" && status !== "ended" && status !== "all") {
                throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "status must be active, ended, or all.");
            }
            const definitionFilter = optionalString(args, "definition");
            let limit = 50;
            if (args.limit !== undefined) {
                if (typeof args.limit !== "number" || !Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100) {
                    throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "limit must be an integer from 1 to 100.");
                }
                limit = args.limit;
            }
            let offset = 0;
            if (args.cursor !== undefined && args.cursor !== null) {
                if (typeof args.cursor !== "string" || !/^o:[0-9]+$/.test(args.cursor)) {
                    throw new WorkflowStoreError("WORKFLOW_CURSOR_INVALID", "cursor is invalid.");
                }
                offset = Number(args.cursor.slice(2));
            }
            const rows = await context.host.store.listChildWorkflows(context.callerWorkflowSessionId, {
                status,
                definition: definitionFilter,
                limit: limit + 1,
                offset,
                includeDeleted: false,
                // The parent relation of the access rule: the child's session row and its definition both name this Workflow.
                requireDefinitionParent: true,
            });
            const hasMore = rows.length > limit;
            const slice = hasMore ? rows.slice(0, limit) : rows;
            const nextCursor = hasMore ? `o:${offset + limit}` : null;
            const children = await Promise.all(slice.map(async row => {
                let spawnedBy: { stateId: string; visit: number } | null = null;
                if (row.startOperationId?.startsWith("spawn:")) {
                    const exec = await context.host.store.readNodeExecution(row.startOperationId.slice("spawn:".length));
                    if (exec) spawnedBy = { stateId: exec.nodeId, visit: exec.ordinal };
                }
                return {
                    workflowId: row.workflowSessionId,
                    definition: row.definitionName,
                    revision: row.revision,
                    status: row.status,
                    stateId: row.currentStateId,
                    stateType: row.currentStateType,
                    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
                    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
                    outcome: row.terminalOutcome,
                    spawnedBy,
                };
            }));
            return payload({ ok: true, children, nextCursor });
        }
        if (op === "read") {
            const workflowSessionId = requiredString(args, "workflow_id");
            const fullOutput = fullOutputArg(args);
            // Null: the Workflow is gone (deleted or missing). Only then is its kept outcome read; a live Workflow that this one
            // may not read stays not found (review r1).
            let decision: WorkflowAccessDecision | null;
            try {
                decision = await decideWorkflowAccess(context.host, workflowSessionId, context.callerWorkflowSessionId);
            } catch (error) {
                if (!(error instanceof WorkflowStoreError) || error.code !== "WORKFLOW_NOT_FOUND") throw error;
                decision = null;
            }
            if (decision !== null && (!decision.allowed || decision.relation !== "parent")) throw childNotFound(workflowSessionId);
            if (decision === null) {
                // I6: a cleaned-up child, through the outcome kept with this Workflow, as read_workflow reads one.
                const retained = typeof context.host.catalog.getChildOutcome === "function"
                    ? await context.host.catalog.getChildOutcome(workflowSessionId) : null;
                if (!retained || retained.parentSessionId !== context.callerWorkflowSessionId) throw childNotFound(workflowSessionId);
                const kept = retainedWorkflowReadModel(workflowSessionId, retained);
                const keptRun = isJsonObject(kept.run) ? kept.run : {};
                const outputText = typeof keptRun.output === "string" ? keptRun.output : null;
                if (fullOutput) return payload({ ok: true, ...childResultView(workflowSessionId, true, keptRun, outputText) });
                // The preview carries no whole copy: the kept outcome's own record is left out.
                const view: { [key: string]: JsonValue } = { ...kept, run: { ...keptRun, output: outputText === null ? null : jsonbSafeText(outputText, 2_000) } };
                delete view.retainedOutcome;
                return payload({ ok: true, ...view });
            }
            if (fullOutput) {
                const run = await context.host.store.readLiveRunResult(workflowSessionId);
                if (!run) throw new WorkflowStoreError("RUN_NOT_FOUND", "This workflow has no live run.");
                return payload({ ok: true, ...childResultView(workflowSessionId, false, {
                    runId: run.runId, status: run.status, outcome: run.outcome, terminalState: run.terminalState,
                    error: run.error === null ? null : previewJson(workflowTerminalErrorView(run.error), 2_000),
                }, workflowPublicValueText(run.outputText)) });
            }
            const view = await readWorkflowModel(context.host, workflowSessionId, {}, "tool", {
                callerSessionId: context.callerWorkflowSessionId,
            });
            // A Workflow never answers an approval: every approval row it reads says so.
            workflowApprovalAnswers(view, { callerIsOwner: false, state: null });
            return payload({ ok: true, ...view });
        }
        if (op === "stop" || op === "cancel") {
            const workflowSessionId = requiredString(args, "workflow_id");
            await authorizeChildOfWorkflow(context.host, workflowSessionId, context.callerWorkflowSessionId);
            const actor: WorkflowActor = { kind: "agent", sessionId: context.callerWorkflowSessionId };
            const cmdArgs: Record<string, unknown> = {
                operation: op,
                workflow_id: workflowSessionId,
                operation_id: args.operation_id,
                ...(args.reason !== undefined ? { reason: args.reason } : {}),
                ...(op === "stop" ? { grace_seconds: args.grace_seconds ?? 60 } : {}),
            };
            const result = await runUpdateWorkflowCommand(cmdArgs, context.host, actor, async () => {});
            return payload({ ok: true, ...result });
        }
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "child_workflows supports only list, read, stop, and cancel.");
    } catch (error) {
        return errorPayload(error);
    }
}
