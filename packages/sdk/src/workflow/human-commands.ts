import { WORKFLOW_API_VERSION } from "./compiler.js";
import type { ClusterDecisionCapability } from "../provider-catalog.js";
import { sessionInsideWorkflow, WORKFLOW_DEFINITION_TOOLS_REFUSAL_TEXT, WORKFLOW_DEFINITION_TOOLS_REFUSED, workflowHumanInputError } from "./input-policy.js";
import { jsonbSafeText, type JsonValue } from "./json.js";
import { WORKFLOW_CONTROLLER_VERSION } from "./runtime.js";
import { requireOperationId, respondWorkflowApproval, sendTypedWorkflowInputForPerson, type WorkflowHost } from "./service.js";
import { WorkflowStoreError, type WorkflowActor, type WorkflowStore } from "./store.js";
import { inputJsonArg, optionalString, requiredString, UPDATE_WORKFLOW_OPERATIONS, operationWords, runUpdateWorkflowCommand, workflowTestModeAbsentError } from "./tools.js";
import { resolveWorkflowTestMode, WORKFLOW_TEST_MODE_OPERATIONS } from "./test-mode-switch.js";
import { parseApprovalCommand } from "./approval.js";

/**
 * Workflow: a person's command to a workflow session (design 04 REST/SDK/MCP
 * mapping: `updateWorkflow`, POST /sessions/{id}/workflow/commands; R26, D11).
 * A management client takes one unless it was created with
 * `workflowCommands: null`.
 *
 * The command is the update_workflow tool's command (same operations, same
 * arguments, same receipts), run by the same implementation
 * (runUpdateWorkflowCommand) after a person's checks instead of the agent
 * tool's parent check:
 * - The caller's access to the workflow session is decided before this runs
 *   (the portal's session gate; a direct management client is trusted). Its
 *   actor is the caller's principal as the host stamps it: a user, or the
 *   host itself (system); a command never names its actor, and an agent's
 *   actor is refused here (an agent uses its tool).
 * - The command targets the session it is sent to: a workflow_id, when given,
 *   must be that session. It must be a durable Workflow that exists and is
 *   not deleted (WORKFLOW_NOT_FOUND).
 * - recover stays an agent's (and an operator's) path: it is refused here.
 * - Human input to a workflow agent state's subtree (design 03; R13, R14): a
 *   workflow session in such a subtree takes only a person's brakes (pause,
 *   stop, cancel); anything else that changes or drives it is refused with
 *   403 WORKFLOW_HUMAN_INPUT_DENIED, naming its controlling agent. Every other
 *   workflow takes every command the host takes.
 * - The milestone operations (stop, test, test_respond, test_advance): the
 *   test operations only while workflow test mode is on (spec 16), as for the
 *   tool: while it is off, a test operation answers as an operation that does
 *   not exist.
 */

/** A person's brakes: the lifecycle controls a workflow in an agent state's subtree still takes (design 03). */
export const WORKFLOW_HUMAN_BRAKE_OPERATIONS: readonly string[] = ["pause", "stop", "cancel"];

/** A person's operations on every host: the update_workflow tool's, without recover (the agent's path). */
export const WORKFLOW_HUMAN_OPERATIONS: readonly string[] = [...UPDATE_WORKFLOW_OPERATIONS.definition, ...UPDATE_WORKFLOW_OPERATIONS.run,
    ...UPDATE_WORKFLOW_OPERATIONS.approval, ...UPDATE_WORKFLOW_OPERATIONS.readmission];

/** A person's further operations: stop and the test operations. */
export const WORKFLOW_HUMAN_MILESTONE_OPERATIONS: readonly string[] = [...UPDATE_WORKFLOW_OPERATIONS.milestone];

/**
 * A person's further operations as workflow test mode decides them (spec 16; test-mode-switch.ts): stop, and the test
 * operations only while it is on.
 */
export function workflowHumanMilestoneOperations(testMode: boolean): string[] {
    return WORKFLOW_HUMAN_MILESTONE_OPERATIONS.filter(operation => testMode || !WORKFLOW_TEST_MODE_OPERATIONS.includes(operation));
}

/** The shape version of workflowCapabilities' answer; a client that does not know a version ignores the field. */
export const WORKFLOW_CAPABILITIES_SCHEMA = 1;

/**
 * Workflow support as a server advertises it in its bootstrap (design 04
 * "Advertise capability/version in bootstrap"; D11), so a client gates its
 * workflow surface before a call is refused. It reports what the host was
 * configured with and changes nothing: no controller or orchestration version
 * is served or activated by it, and the server decides every read and command
 * again.
 * - enabled: always true. Workflows are always on (owner 2026-11-08T08:03Z).
 * - apiVersion: the workflow document version this build compiles.
 * - read: readWorkflow (GET /sessions/{id}/workflow) reads workflows; false where the host has no workflow store (each
 *   read is then WORKFLOW_NOT_FOUND).
 * - rerun: always true. Start takes rerunFrom and the read takes rerunPlan (Phase 3 I7).
 * - create: false. A person creates no workflow directly over this API; the workflow's parent agent or session
 *   workflow_definition flow does.
 * - input: true when both read and commands are enabled; a person can send typed input to a workflow waiting at an
 *   open receive step (sendWorkflowInput, POST /sessions/{id}/workflow/inputs). False when the host has no workflow
 *   store or workflowCommands is null.
 * - commands: a person's commands (updateWorkflow, POST /sessions/{id}/workflow/commands). On unless the host has no
 *   workflowCommands (a management client created with `workflowCommands: null`): then it names the refusal every
 *   command gets (501 WORKFLOW_COMMANDS_UNAVAILABLE). On: the controller version the runs they start run at, and the
 *   operations they take (a workflow in a workflow agent state's subtree takes fewer; its read model's personCommands
 *   names them).
 * - The test operations are listed only while workflow test mode is on (`commands.testMode`, or else the deployment
 *   flag; spec 16): off, a client offers no test control and shows no test run. `testMode: true` says it is on (absent
 *   when off), with or without commands (review SF-D5).
 */
export function workflowCapabilities(options: {
    read: boolean; commands: { testMode?: boolean } | null | undefined; decision?: ClusterDecisionCapability;
}): { [key: string]: JsonValue } {
    const commands = options.commands ?? null;
    const decision: ClusterDecisionCapability = options.decision
        ?? { available: false, defaultModel: null, models: [], reason: "no_cluster_decision_default" };
    return {
        schema: WORKFLOW_CAPABILITIES_SCHEMA,
        enabled: true,
        decision: { ...decision, models: [...decision.models] },
        apiVersion: WORKFLOW_API_VERSION,
        read: options.read === true,
        validate: true,
        skills: true,
        card: options.read === true,
        // Phase 3 I7 (R2-N9, M1): Start takes rerunFrom and the read takes rerunPlan. A client fails closed on a server that does
        // not say so: an older server would start a fresh run from step 1 instead.
        rerun: true,
        // Review SF-D5: the server's word that workflow test mode is on, only then, so a client shows stored test notices (a
        // parent session's "test waiting" card) only while it is; absent: hidden.
        ...(resolveWorkflowTestMode(commands?.testMode) ? { testMode: true } : {}),
        create: false,
        input: options.read === true && Boolean(commands),
        commands: commands
            ? {
                available: true,
                controllerVersion: WORKFLOW_CONTROLLER_VERSION,
                operations: [...WORKFLOW_HUMAN_OPERATIONS, ...workflowHumanMilestoneOperations(resolveWorkflowTestMode(commands.testMode))],
            }
            : { available: false, refusal: { code: "WORKFLOW_COMMANDS_UNAVAILABLE", status: 501 } },
    };
}

/**
 * The commands a workflow session takes from a person (design 04; R26, R13),
 * as its read model reports them (`personCommands`; the management client
 * adds it whenever it takes a person's commands, as it does by default), so a screen offers
 * only commands the workflow would take. It decides nothing:
 * updateWorkflowForPerson decides each command again, and the caller's access
 * to the session is decided where the read model is served (the portal adds
 * the signed-in caller's own decision as `viewer`).
 * - `operations`: every operation the host takes from a person, or, for a
 *   workflow in a workflow agent state's subtree, only a person's brakes,
 *   which `restriction` then explains, naming the workflow that holds the
 *   agent state and its controlling agent.
 * - `run`: for the run the read model shows (`runId`), whether it takes a
 *   graceful stop (offered); null when no run is shown.
 * - `draft` (only for a draft, `draftRevision`, that a person may change:
 *   replace_definition offered): the current revision's number, definition
 *   hash and YAML, the text a person edits. The human read omits the YAML
 *   (it holds the scripts and prompts the graph does not show); a server that
 *   serves the read to callers who may not command the workflow leaves it out
 *   for them (the portal does).
 */
export async function workflowCommandsForPerson(
    store: Pick<WorkflowStore, "readWorkflowLineage" | "readRun" | "readRevision"> & Partial<Pick<WorkflowStore, "readDefinition">>, workflowSessionId: string,
    options: { runId: string | null; draftRevision?: number | null; published?: boolean; testMode?: boolean; callerIsOwner?: boolean }): Promise<{ [key: string]: JsonValue }> {
    // The test operations only while workflow test mode is on (spec 16): off, a screen offers no test control and no test run.
    const testMode = resolveWorkflowTestMode(options.testMode);
    const offered = [...WORKFLOW_HUMAN_OPERATIONS, ...workflowHumanMilestoneOperations(testMode)];
    const [lineage, run, definition] = await Promise.all([store.readWorkflowLineage(workflowSessionId), options.runId ? store.readRun(options.runId) : null,
        typeof store.readDefinition === "function" ? store.readDefinition(workflowSessionId) : null]);
    const root = lineage?.agentRoot ?? null;
    // Code check G1: a copy of a session revision takes no stage 1 definition operation (the store refuses each, PINNED_TO_SESSION_REVISION);
    // it is changed by saving a revision of its definition and started by a session Start.
    const pinned = typeof definition?.sessionDefinitionId === "string";
    // of-06: only a draft is tested. A published workflow offers no new test; the answers and clock of a test run that
    // began while it was a draft stay offered, so that run can finish.
    const operations = (root ? WORKFLOW_HUMAN_BRAKE_OPERATIONS.filter(operation => offered.includes(operation)) : offered)
        .filter(operation => operation !== "readmit" || (options.callerIsOwner && run?.workflowSessionId === workflowSessionId
            && run.mode === "live" && run.status === "paused" && !run.stop && Boolean(run.toolPause)))
        .filter(operation => operation !== "resume" || !run?.toolPause)
        .filter(operation => !(options.published === true && operation === "test"))
        .filter(operation => !(pinned && (UPDATE_WORKFLOW_OPERATIONS.definition as readonly string[]).includes(operation)));
    const shown = run !== null && run.workflowSessionId === workflowSessionId ? run : null;
    const draftRevision = options.draftRevision ?? null;
    const revision = draftRevision !== null && operations.includes("replace_definition") ? await store.readRevision(workflowSessionId, draftRevision) : null;
    return {
        operations,
        restriction: root ? {
            reason: `This workflow was started by an agent step of another workflow: people can ${operationWords(operations)} it; only its controlling agent ${testMode ? "changes, resumes or tests" : "changes or resumes"} it.`,
            workflowSessionId: root.workflowSessionId, controllingSessionId: root.controllingSessionId,
        } : null,
        run: shown ? { runId: shown.runId, stop: operations.includes("stop") } : null,
        ...(revision ? { draft: { revision: revision.revision, definitionHash: revision.yamlSha256, yaml: jsonbSafeText(revision.yaml) } } : {}),
    };
}

const NOT_FOUND = new Set(["WORKFLOW_NOT_FOUND", "WORKFLOW_DELETED", "RUN_NOT_FOUND", "NODE_NOT_FOUND", "INTERCEPTION_NOT_FOUND", "AGENT_NODE_NOT_FOUND",
    "APPROVAL_NOT_FOUND",
    // Stage 2.1: a session's Workflow Definitions.
    "DEFINITION_NOT_FOUND", "REVISION_NOT_FOUND", "SESSION_NOT_FOUND",
    // Stage 2.3: a package's Workflow Definition.
    "PACKAGE_WORKFLOW_NOT_FOUND",
    // Phase 4: Workflow skills over management / Web API / MCP.
    "WORKFLOW_SKILL_NOT_FOUND",
    // Phase 3 I7 (design §6.3): a re-run's chosen visit that is not one of the source run's.
    "RERUN_VISIT_NOT_FOUND"]);
const INVALID = new Set(["WORKFLOW_COMMAND_INVALID", "WORKFLOW_YAML_INVALID", "WORKFLOW_YAML_TOO_LARGE", "INPUT_INVALID", "WORKFLOW_NAME_MISMATCH",
    // OF-S2-7: a start's agent node models that do not name agent nodes of the revision, or are not shaped as one.
    "AGENT_MODELS_INVALID",
    // Phase 3 I7: re-run arguments that cannot go together, and an auto-pick that needs a named visit.
    "RERUN_ARGUMENT_REFUSED", "RERUN_VISIT_REQUIRED"]);
const UNPROCESSABLE = new Set(["WORKFLOW_INPUT_INVALID", "DEFINITION_INVALID", "TEST_RESPONSE_INVALID", "RESPONSE_INVALID", "KV_LIMIT", "WORKFLOW_SCRIPTS_DISABLED",
    "WORKFLOW_SCRIPTS_NOT_IN_SANDBOX",
    // Stage 2.3: a package definition this host cannot run, and A2.
    "PACKAGE_WORKFLOW_UNSUPPORTED", "AGENT_HAS_WORKFLOWS",
    // OF-S2-7: a model the starter cannot use.
    "AGENT_MODEL_UNAVAILABLE",
    // Phase 3 I7 (design §6.3): a re-run its source, revision or chosen visit cannot take.
    "RERUN_NOT_A_WORKFLOW", "RERUN_VISIT_NOT_ALLOWED", "RERUN_SUPPLY_NOT_ALLOWED", "RERUN_SUPPLIED_RESULT_INVALID", "RERUN_INCOMPATIBLE",
    "RERUN_TOO_LARGE"]);
const LIMITED = new Set(["OPERATION_LIMIT", "TEST_INTERCEPTION_LIMIT", "INBOX_FULL", "INBOX_RATE_LIMITED", "WORKFLOW_REVISION_LIMIT", "REVISION_LIMIT",
    // Stage 2.4: Start keeps spawn_agent's budget of running children.
    "CHILD_LIMIT"]);

/**
 * The HTTP status of a refused workflow command: 404 for what does not exist,
 * 403 forbidden, 400 an invalid command, 422 a value its contract refuses, 429
 * a limit, 500 a corrupt store, 503 a store not available now, and 409 for a command that conflicts with the
 * workflow's current state (a revision, hash, operation id, run or answer; a re-run's source still active, cleaned up, or pruned,
 * RERUN_SOURCE_ACTIVE, RERUN_SOURCE_GONE and RERUN_HISTORY_PRUNED, and a tool grant a Start cannot hand over, WORKFLOW_TOOLS_UNAVAILABLE).
 */
export function workflowCommandStatus(code: string): number {
    if (NOT_FOUND.has(code)) return 404;
    if (code === "FORBIDDEN" || code === "WORKFLOW_HUMAN_INPUT_DENIED" || code === WORKFLOW_DEFINITION_TOOLS_REFUSED
        || code === "RERUN_APPROVAL_REUSED" || code === "SYSTEM_WORKFLOW_LOCKED") return 403;
    if (INVALID.has(code)) return 400;
    if (UNPROCESSABLE.has(code)) return 422;
    if (LIMITED.has(code)) return 429;
    if (code === "WORKFLOW_STORE_CORRUPT") return 500;
    if (code === "WORKFLOW_STORE_UNAVAILABLE" || code === "WORKFLOW_SANDBOX_UNKNOWN" || code === "WORKFLOW_DECISION_CAPABILITY_UNREADABLE"
        || code === "PACKAGE_UNAVAILABLE" || code === "PACKAGE_WORKFLOWS_UNAVAILABLE") return 503;
    return 409;
}

/**
 * A1 for a person's command (review SF-2): a command that names the session it comes from (`originatingSessionId`: a
 * management client, the Web API or MCP passing it on for an agent's call) is refused a definition operation
 * (replace_definition, publish, publish_and_start, start) when that session is inside a Workflow, by its stored
 * lineage, as that session's own definition tools are (403 WORKFLOW_DEFINITION_TOOLS_REFUSED). A lineage that cannot be
 * read refuses the command (it throws). Run, brake and read commands are not definition operations. A caller that holds a
 * person's credential and names no session is that person: this cannot tell (the receipt's known limit).
 */
export async function refuseDefinitionFromInsideWorkflow(store: Pick<WorkflowStore, "readWorkflowLineage">, operation: unknown,
    originatingSessionId: unknown): Promise<void> {
    if (originatingSessionId === undefined || originatingSessionId === null) return;
    if (typeof originatingSessionId !== "string" || !originatingSessionId.trim() || originatingSessionId.length > 256) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "originatingSessionId, when given, must be a session id of 1 to 256 characters.");
    }
    if (typeof operation !== "string" || !(UPDATE_WORKFLOW_OPERATIONS.definition as readonly string[]).includes(operation)) return;
    if (await sessionInsideWorkflow(store, originatingSessionId)) {
        throw new WorkflowStoreError(WORKFLOW_DEFINITION_TOOLS_REFUSED, WORKFLOW_DEFINITION_TOOLS_REFUSAL_TEXT);
    }
}

/**
 * Run a person's command on workflow session `workflowSessionId` (see the
 * module's comment). Returns the receipt's JSON, as the tool's answer without
 * its `ok`; throws the refusal (a WorkflowStoreError, or the human-input
 * denial with its 403). `originatingSessionId`: the session the command comes
 * from, when its caller names one (refuseDefinitionFromInsideWorkflow).
 */
export async function updateWorkflowForPerson(command: unknown,
    context: { host: WorkflowHost; workflowSessionId: string; actor: WorkflowActor; originatingSessionId?: string | null })
    : Promise<{ [key: string]: JsonValue }> {
    const { host, workflowSessionId, actor } = context;
    if (actor.kind === "agent") {
        throw new WorkflowStoreError("FORBIDDEN", "An agent changes a workflow with its update_workflow tool, not with a person's command.");
    }
    if (command === null || typeof command !== "object" || Array.isArray(command)) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "The command must be a JSON object with an operation and an operation_id.");
    }
    const args = command as Record<string, unknown>;
    if (Object.hasOwn(args, "workflow_id") && args.workflow_id !== workflowSessionId) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "workflow_id, when given, must be the workflow session the command is sent to.");
    }
    if (args.operation === "recover") {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "recover is not a person's command; the workflow's parent agent recovers a run.");
    }
    await refuseDefinitionFromInsideWorkflow(host.store, args.operation, context.originatingSessionId);
    // Test mode hidden (spec 16; owner answer Q3): while it is off, a test operation answers as an operation that does
    // not exist: the same checks as any unknown operation, then the same refusal, with no word of testing.
    const absent = workflowTestModeAbsentError(args.operation, host);
    const [row, definition] = await Promise.all([host.catalog.getSession(workflowSessionId), host.store.readDefinition(workflowSessionId)]);
    if (!row || row.deletedAt || row.sessionKind !== "workflow" || !definition) {
        throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `Session ${workflowSessionId} is not a durable Workflow.`);
    }
    if (typeof args.operation !== "string" || !WORKFLOW_HUMAN_BRAKE_OPERATIONS.includes(args.operation)) {
        const lineage = await host.store.readWorkflowLineage(workflowSessionId);
        if (lineage?.agentRoot) throw workflowHumanInputError(workflowSessionId, "workflow", lineage);
    }
    if (absent) throw absent;
    if (args.operation === "readmit" && (actor.kind !== "user" || context.originatingSessionId != null || args.needs_owner !== undefined
        || row.owner?.provider !== actor.provider || row.owner?.subject !== actor.subject)) {
        throw new WorkflowStoreError("FORBIDDEN", "Only the owner can request readmission in person.");
    }
    if (args.operation === "approval_respond") {
        // Parsed first, so a malformed answer is WORKFLOW_COMMAND_INVALID on every surface. A caller-supplied originating
        // session is not verified here: only the agent's update_workflow records viaSessionId.
        const parsed = parseApprovalCommand(args);
        if (actor.kind !== "user") throw new WorkflowStoreError("FORBIDDEN", "Only the owner can answer this approval.");
        return respondWorkflowApproval(host, workflowSessionId, parsed, actor);
    }
    return await runUpdateWorkflowCommand({ ...args, workflow_id: workflowSessionId }, host, actor, async () => {});
}

export interface SendWorkflowInputRequest {
    contract: string;
    payload: unknown;
    correlation?: Record<string, unknown> | null;
    operationId: string;
    ttlSeconds?: number;
    runId?: string;
}

export interface WorkflowInputSendReceipt {
    replayed: boolean;
    workflowId: string;
    runId: string;
    messageId: string;
    senderSessionId: string;
    operationId: string;
    contract: string;
    requestSha256: string;
    payloadSha256: string;
    acceptedAt: string;
    expiresAt: string;
    claimedBy: { nodeExecutionId: string; stateId: string } | null;
}

function encodeSenderPart(value: string, label: string): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `${label} must be a non-empty string.`);
    }
    try {
        return encodeURIComponent(value);
    } catch {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `${label} must be valid Unicode text.`);
    }
}

export const PERSON_SENDER_PREFIX = "person:";
const MAX_PERSON_SENDER_ID_CHARS = 512;

/** Canonical unforgeable inbox senderSessionId for a person or host-system caller. */
export function personSenderId(actor: WorkflowActor): string {
    if (actor.kind === "agent") {
        throw new WorkflowStoreError("FORBIDDEN",
            "Agent sessions must send typed Workflow input with their native send_workflow_input tool so session sender identity is preserved.");
    }
    const id = actor.kind === "user"
        ? `${PERSON_SENDER_PREFIX}user:${encodeSenderPart(actor.provider, "actor.provider")}:${encodeSenderPart(actor.subject, "actor.subject")}`
        : `${PERSON_SENDER_PREFIX}system:${encodeSenderPart(actor.name, "actor.name")}`;
    if (id.length > MAX_PERSON_SENDER_ID_CHARS) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID",
            `Encoded person sender identity exceeds ${MAX_PERSON_SENDER_ID_CHARS} characters.`);
    }
    return id;
}

export interface ParsedPersonWorkflowInput {
    contract: string;
    payload: JsonValue;
    correlation: JsonValue | undefined;
    operationId: string;
    ttlSeconds: number | null;
    runId: string | null;
}

/** Validate camelCase fields for a person's typed Workflow input request, sharing field semantics with sendWorkflowInputFromTool. */
export function parsePersonWorkflowInput(rawInput: unknown): ParsedPersonWorkflowInput {
    if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "The workflow input request must be a JSON object.");
    }
    const args = rawInput as Record<string, unknown>;
    const contract = requiredString(args, "contract");
    if (typeof args.operationId !== "string") {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "operationId is required.");
    }
    requireOperationId(args.operationId);
    if (!Object.hasOwn(args, "payload") || args.payload === undefined) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "payload is required.");
    }
    const payload = inputJsonArg(args.payload, "payload");
    const correlation = args.correlation === undefined || args.correlation === null ? undefined : inputJsonArg(args.correlation, "correlation");
    const ttl = args.ttlSeconds;
    if (ttl !== undefined && ttl !== null && typeof ttl !== "number") {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "ttlSeconds must be an integer.");
    }
    const runId = optionalString(args, "runId");
    return {
        contract,
        payload,
        correlation,
        operationId: args.operationId,
        ttlSeconds: typeof ttl === "number" ? ttl : null,
        runId,
    };
}

/**
 * Deliver a typed message to a Workflow waiting at an open receive step on behalf of a person or host-system caller.
 * Refuses agent actors and agent-originated calls (originatingSessionId), enforces agent-subtree isolation,
 * and delegates to acceptTypedInput/store.acceptInput with canonical `person:*` senderSessionId.
 */
export async function sendWorkflowInputForPerson(
    rawInput: unknown,
    context: { host: WorkflowHost; workflowSessionId: string; actor: WorkflowActor; originatingSessionId?: string | null },
): Promise<WorkflowInputSendReceipt> {
    const { host, workflowSessionId, actor, originatingSessionId } = context;
    const senderSessionId = personSenderId(actor);
    if (originatingSessionId !== undefined && originatingSessionId !== null) {
        if (typeof originatingSessionId !== "string" || !originatingSessionId.trim() || originatingSessionId.length > 256) {
            throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "originatingSessionId, when given, must be a session id of 1 to 256 characters.");
        }
        throw new WorkflowStoreError("FORBIDDEN",
            "Agent sessions must send typed Workflow input with their native send_workflow_input tool so session sender identity is preserved.");
    }
    const parsed = parsePersonWorkflowInput(rawInput);
    const [row, definition] = await Promise.all([host.catalog.getSession(workflowSessionId), host.store.readDefinition(workflowSessionId)]);
    if (!row || row.deletedAt || row.sessionKind !== "workflow" || !definition || definition.state === "deleted") {
        throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `Session ${workflowSessionId} is not a durable Workflow.`);
    }
    const lineage = await host.store.readWorkflowLineage(workflowSessionId);
    if (lineage?.agentRoot) throw workflowHumanInputError(workflowSessionId, "workflow", lineage);
    const sent = await sendTypedWorkflowInputForPerson(host, {
        workflowSessionId,
        senderSessionId,
        runId: parsed.runId,
        contract: parsed.contract,
        correlation: parsed.correlation,
        payload: parsed.payload,
        ttlSeconds: parsed.ttlSeconds,
        operationId: parsed.operationId,
    }, { hideTestRuns: !resolveWorkflowTestMode(host.testMode) });
    const receipt = sent.receipt;
    return {
        replayed: sent.replayed,
        workflowId: receipt.workflowSessionId,
        runId: receipt.runId,
        messageId: receipt.messageId,
        senderSessionId: receipt.senderSessionId,
        operationId: receipt.operationId,
        contract: receipt.contract,
        requestSha256: receipt.requestSha256,
        payloadSha256: receipt.payloadSha256,
        acceptedAt: receipt.acceptedAt,
        expiresAt: receipt.expiresAt,
        claimedBy: receipt.claimedBy ? { nodeExecutionId: receipt.claimedBy.nodeExecutionId, stateId: receipt.claimedBy.stateId } : null,
    };
}
