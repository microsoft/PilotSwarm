import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { requireWorkflowSandboxScripts, type WorkflowSandboxScripts } from "./sandbox-scripts.js";
import { requireWorkflowScripts, workflowScriptNodes } from "./scripts-gate.js";
import { requireWorkflowStepKinds } from "./step-kind-policy.js";
import type { SystemWorkflowStartOption } from "./system-workflows.js";
import { sanitizeToolsSandboxCleanupError } from "../tools-sandbox-cleanup-sanitize.js";
import { WORKFLOW_TEST_BENCH_KIND } from "./test-bench.js";
import { PARENT_DELETED, resolveEffectiveSpawnOwner, SPAWN_IDENTITY_MISMATCH, type SessionCatalog, type WorkflowSpawnBinding } from "../cms.js";
import { boundSessionIdentity } from "../identity-sessions.js";
import { IDENTITY_BINDING_REQUIRED, IDENTITY_NOT_BINDABLE, identityBindError, identityRegistry, rootIdentityBinding, type RootIdentityBinding } from "../identity-registry.js";
import type { SessionOwnerInfo, WorkflowWorkspace } from "../types.js";
import type { ClusterDecisionCapability, RuntimeDecisionProviderBinding } from "../provider-catalog.js";
import { CapabilityGrantError } from "../tool-grant.js";
import { readWorkflowToolBinding, workflowChildBinding, workflowToolAliases, type WorkflowToolBinding } from "./tool-policy.js";
import { workflowParentNotifier } from "./parent-delivery.js";
import { requireWorkflowToolRequirements } from "./tool-requirements.js";
import {
    compileWorkflow, declaredSemver, WORKFLOW_API_VERSION, WORKFLOW_ENDED_CONTRACT, WORKFLOW_MAX_YAML_BYTES,
    type WorkflowCompileResult, type WorkflowIR, type WorkflowIRAgent,
} from "./compiler.js";
import type { WorkflowAgentDefinition } from "./agent-host.js";
import { workflowAgentToolOffer, type WorkflowAgentToolOffer } from "./agent-tools.js";
import { boundedCanonicalJson, canonicalJson, isJsonObject, isStorableText, jsonbSafeText, jsonSha256, sha256Hex, WorkflowJsonError, type JsonValue } from "./json.js";
import { TYPED_INPUT_REFUSALS, typedInputAuthority } from "./authority.js";
import { redactThenClip, redactWorkflowSecrets } from "./redact.js";
import { schemaSetFor, WorkflowSchemaError, type WorkflowSchemaSet } from "./schema.js";
import {
    correlationTextOf,
    WORKFLOW_CONTROLLER_NAME,
    WORKFLOW_CONTROLLER_VERSION,
    isWorkflowControllerVersion,
    WORKFLOW_MAX_CORRELATION_BYTES,
    WORKFLOW_NOTIFY_NAME,
    endWorkflowRunAgentSessions,
    workflowTurnStopOf,
    workflowRunEndRequester,
    WORKFLOW_NOTIFY_VERSION,
    workflowLiveControllerInstanceId,
    workflowNotifyInstanceId,
    workflowTestControllerInstanceId,
    type ControllerInput,
} from "./runtime.js";
import { testFixturesAdmissionText, testResultFor, workflowTestAnsweredProjection, type WorkflowTestFixture, type WorkflowTestResponse } from "./test-mode.js";
import { readWorkflowInterfaceExport, workflowInterfaceMismatches } from "./package-interface.js";
import type { PackageWorkflowSource } from "./session-packages.js";
import { agentModelsDigestPart, mergeWorkflowAgentModels, parseWorkflowAgentModels, parseWorkflowDecisionModels, readStoredAgentModels, readWorkflowDecisionCapability, requireAgentModelsForRevision,
    requireUsableAgentModels, usableWorkflowDecisionCapability, workflowAgentModelsText, workflowDecisionModelRequestDigest,
    workflowDecisionNodes, workflowDecisionProviderBindingsText, workflowDecisionPublishDiagnostics, workflowSaveCompilation, WORKFLOW_DECISION_MODEL_UNAVAILABLE,
    type WorkflowAgentModelCheck, type WorkflowAgentModels, type WorkflowDecisionProviderBindings } from "./agent-models.js";
import { requireBenchLiveLocked } from "./session-definition-store.js";
import { WORKFLOW_COMMAND_QUEUE } from "./commands.js";
import {
    assertSystemWorkflowPolicy,
    policyActorFromWorkflowActor,
    type SystemWorkflowPolicyActor,
} from "./system-workflow-policy.js";
import {
    ACTIVE_RUN_STATUSES,
    commandEndOf,
    diagnosticsJson,
    ADMITTING_RUN_STATUSES,
    checkedKvText,
    isKvKey,
    parseDefinitionReceipt,
    parseSessionCommandReceipt,
    runNotBegun,
    typedInputRequestSha256,
    WORKFLOW_INBOX_LIMITS, WORKFLOW_INPUT_TTL_SECONDS,
    WorkflowStoreError,
    type RerunAdmissionSpec,
    type RunAdmission,
    type SystemRunLifetimeFence,
    type SystemWorkflowStartAttestation,
    type StoredOperation,
    type WorkflowActor,
    type WorkflowDefinitionReceipt,
    type WorkflowInboxLimits,
    type WorkflowInputReceipt,
    type WorkflowOutboxMessage,
    type WorkflowRunCommandReceipt,
    type WorkflowRunRow,
    type WorkflowRunStatus,
    type WorkflowSessionCommandReceipt,
    type WorkflowStore,
    type WorkflowNodeExecutionRow,
    type WorkflowTestAdvanceReceipt,
    type WorkflowTestInterception,
    requirePublishable,
} from "./store.js";
import type { WorkflowRerunMode } from "./rerun.js";

export { WORKFLOW_INPUT_TTL_SECONDS } from "./store.js";

/**
 * Workflow commands shared by the agent tools, the SDK and (later) the
 * Web API. The caller supplies a host-derived actor; nothing here trusts an
 * actor claim from request JSON. Authorization of that actor against the
 * workflow container is the caller's adapter's job and is checked before
 * these functions run.
 */

export interface WorkflowHost {
    captureReadmission?: () => Promise<WorkflowToolBinding>;
    ownerConfirmation?: { provider: string; subject: string; pauseId: string };
    readPackagePins?: (workflowSessionId: string) => Promise<import("./package-pins.js").WorkflowPackagePin[]>;
    catalog: Pick<SessionCatalog, "getSession" | "getSessionCreationConfig" | "createWorkflowSession">
        & Partial<Pick<SessionCatalog, "getChildOutcome" | "softDeleteSession" | "getSessionCapabilities" | "getSessionIdentity">>;
    store: WorkflowStore;
    duroxideClient: {
        startOrchestrationVersioned(instanceId: string, name: string, input: unknown, version: string): Promise<void>;
        getStatus(instanceId: string): Promise<{ status: string; error?: string }>;
        enqueueEvent(instanceId: string, queueName: string, data: string): Promise<void>;
    };
    /**
     * Workflow test mode (spec 16; test-mode-switch.ts): whether this host takes the test operations (test,
     * test_respond, test_advance). Absent: the deployment flag PILOTSWARM_WORKFLOW_TEST_MODE, off
     * unless it is exactly `on`. Off, each is refused in words and stop stays.
     */
    testMode?: boolean;
    /**
     * Script nodes (stage 2.0, scripts-gate.ts): false on a host whose workers run no scripts
     * (PILOTSWARM_WORKFLOW_SCRIPTS off); a definition with a script node is then refused when it is saved and when it is
     * started, before anything is written (WORKFLOW_SCRIPTS_DISABLED, naming the setting). Absent: not known, no refusal.
     */
    scripts?: boolean;
    /** Whether the sandbox of a session can run scripts (sandbox-scripts.ts). Absent: not known, no refusal at Start. */
    sandboxScripts?: WorkflowSandboxScripts;
    /**
     * The deployment's step-kind policy (PILOTSWARM_WORKFLOW_STEP_KINDS, step-kind-policy.ts). A definition with a step
     * kind its session's mode may not run is refused when it is saved, tested or started (WORKFLOW_STEP_KIND_NOT_ALLOWED).
     * Absent or null: no policy, no refusal (the worker still checks each step before it starts).
     */
    stepKinds?: import("./step-kind-policy.js").WorkflowStepKindPolicy | null;
    /**
     * Resolve a named agent as an agent state's child would be bound to it
     *: the definition the caller's
     * owner sees by that name, among the agents of `packageName` when the
     * state names one, or null. When the host has it, publication pins every
     * named agent state of the published revision to what it returns
     * (WorkflowStore publication, migration 0088) and refuses one it cannot
     * resolve (AGENT_UNAVAILABLE), also when the resolution itself fails.
     * Every worker host resolves with agent-resolver.ts: a
     * package agent at the registry's exact revision.
     */
    resolveAgent?: (name: string, callerSessionId: string, packageName?: string | null) => Promise<WorkflowPublicationAgent | null>;
    /**
     * The test-run retention policy (design 05 cleanup; applied by a host
     * that runs tests): after each test admission, the workflow's
     * ended test runs beyond the newest `keep` that ended at least
     * `graceSeconds` ago, and whose controller has finished, are deleted
     * (WorkflowStore.pruneTestRun). Defaults: WORKFLOW_TEST_RUNS_RETAINED
     * and WORKFLOW_TEST_RUN_RETENTION_GRACE_SECONDS.
     */
    testRetention?: { keep?: number; graceSeconds?: number };
    /**
     * Workflow Simplified stage 2.3 (session-packages.ts): the agent registry's package Workflow Definitions, so a session can
     * attach and start one. Absent: a host that cannot read packages refuses them (PACKAGE_WORKFLOWS_UNAVAILABLE).
     */
    packageWorkflows?: PackageWorkflowSource;
    /**
     * OF-S2-7: whether the owner of the session that owns a Workflow (its agent nodes spend as them) may use an agent node's
     * chosen model (their catalog; agent-models.ts). Absent: the host refuses every agent model map (fail closed).
     */
    checkAgentModel?: WorkflowAgentModelCheck;
    /** Current eligible shared Decision models and Cluster Decision Default, read for every fresh save and Start. */
    decisionCapability?: () => Promise<ClusterDecisionCapability>;
    /** Resolve run-time shared Decision model references to immutable CMS provider incarnations. */
    resolveDecisionProviderBindings?: (models: string[]) => Promise<Record<string, RuntimeDecisionProviderBinding | null>>;
    /** Admission uses the same package-copy resolution and per-export filtering as a worker's agent turn. */
    describeAgentTools?: (node: WorkflowIRAgent, binding: WorkflowToolBinding | null, callerSessionId: string,
        agent: WorkflowAgentDefinition | null) => Promise<WorkflowAgentToolOffer>;
}

/** How many ended test runs a workflow keeps by default (design 05 cleanup; D07: a configurable default). */
export const WORKFLOW_TEST_RUNS_RETAINED = 20;
/** How long an ended test run is kept at least, so that its controller's notice and its effects settle first. */
export const WORKFLOW_TEST_RUN_RETENTION_GRACE_SECONDS = 300;

/** A named agent as the host resolves it at publication. */
export interface WorkflowPublicationAgent extends WorkflowAgentDefinition {
    name: string;
    system?: boolean;
    creatable?: boolean;
    packageId?: string;
    packageName?: string;
    packageVersion?: string;
    /** The content hash of the exact package version (R18): pinned with it, so a run keeps that revision after a republish. */
    packageRevision?: string;
    /**
     * The workflow interface the package agent exports at that revision, as
     * the agent registry keeps it (absent when it exports none). A state that
     * names an interface is published only when its contract matches it.
     */
    workflowInterface?: JsonValue;
    /**
     * The agent names Workflow Definitions to suggest to its session (its workflows list).
     */
    bringsWorkflows?: boolean;
}

export async function workflowAgentOffers(host: Pick<WorkflowHost, "resolveAgent" | "describeAgentTools">,
    ir: Pick<WorkflowIR, "nodes"> | null | undefined, binding: WorkflowToolBinding | null, callerSessionId: string, saving = false)
    : Promise<Record<string, WorkflowAgentToolOffer>> {
    const offers: Record<string, WorkflowAgentToolOffer> = {};
    for (const node of Object.values(ir?.nodes ?? {})) {
        if (node.type !== "agent") continue;
        try {
            const agent = "agent" in node.invoke && host.resolveAgent
                ? await host.resolveAgent(node.invoke.agent.name, callerSessionId, node.invoke.agent.package) : null;
            offers[node.id] = host.describeAgentTools ? await host.describeAgentTools(node, binding, callerSessionId, agent)
                : workflowAgentToolOffer(node, binding, [], (agent?.tools ?? []).map(name => ({ name })), {}, agent);
        } catch (error) {
            if (error instanceof CapabilityGrantError) {
                offers[node.id] = { ...workflowAgentToolOffer({ ...node, grant: "none" }, null, [], [], {}, null),
                    unchecked: saving, grantRefusal: error.message };
                continue;
            }
            const code = error && typeof error === "object" && "code" in error ? error.code : null;
            if (!saving || !["AGENT_UNAVAILABLE", "PACKAGE_TOOL_REQUIRES_BOUND_AGENT", "BOUND_AGENT_PACKAGE_UNAVAILABLE"].includes(String(code))) throw error;
            offers[node.id] = workflowAgentToolOffer(node, null, [], [], {}, null);
        }
    }
    return offers;
}

/** A2 (stage 2.3): the refusal of an agent state whose agent brings definitions. */
export function agentBringsWorkflowsRefusal(stateId: string, agentName: string, nothing: string): WorkflowStoreError {
    return new WorkflowStoreError("AGENT_HAS_WORKFLOWS", `State '${stateId}' uses agent "${agentName}", which names Workflow Definitions it can start. `
        + `An agent step cannot use an agent that brings definitions: use another agent, or a prompt. ${nothing}`, { stateId, agent: agentName });
}

/**
 * A2 at save (stage 2.3): each agent state whose agent this host resolves, and which brings definitions, refuses the save.
 * An agent that does not resolve here is not refused at save (Start pins every named agent and refuses it then).
 */
export async function requireNoAgentBringsWorkflows(_host: Pick<WorkflowHost, "resolveAgent">, _ir: WorkflowIR | null, _callerSessionId: string,
    _nothing: string): Promise<void> {
    // Issue #570 (Option A): AGENT_HAS_WORKFLOWS lifted so type: agent steps can invoke workflow-capable specialists directly.
    // Kept exported as a no-op for SDK API compatibility.
}

/**
 * The agent pins of a revision to publish (design 03, 02 publication;
 * T011, T018, T071, mock M17): for each agent state that names an agent,
 * what the host resolves it to for the workflow's parent (the agent states'
 * controlling agent), as the child's binding would: its agent, package,
 * package version and package id. A named agent that the host cannot
 * resolve, that is a worker-managed system agent, or that does not match
 * the package or version the state names refuses the publication
 * (AGENT_UNAVAILABLE); a generic agent is never substituted. A state that
 * names a workflow interface (`interface: name@version`) is pinned only
 * when the agent exports that interface at the resolved revision and the
 * state's outcomes and schemas are exactly the interface's
 * (package-interface.ts); otherwise the publication is refused
 * (CONTRACT_MISMATCH, with each problem), and on a match the pin also holds
 * the interface's name, version and digest. Null when the revision has no
 * named agent state or the host does not resolve agents (its children are
 * then bound when they are created, as before); such a host refuses a state
 * that names an interface (AGENT_UNAVAILABLE), since it cannot check it.
 */
async function publicationAgentPins(host: Pick<WorkflowHost, "resolveAgent">, ir: WorkflowIR | null, callerSessionId: string): Promise<string | null> {
    if (!ir) return null;
    if (!host.resolveAgent) {
        const unchecked = Object.values(ir.nodes).find(node => node.type === "agent" && "agent" in node.invoke && node.invoke.agent.interface !== undefined);
        if (unchecked) {
            throw new WorkflowStoreError("AGENT_UNAVAILABLE", `State '${unchecked.id}' names a workflow interface, and this host does not resolve `
                + "package agents, so it cannot check it. Nothing was changed.", { stateId: unchecked.id });
        }
        return null;
    }
    const pins: { [stateId: string]: JsonValue } = {};
    for (const node of Object.values(ir.nodes)) {
        if (node.type !== "agent" || !("agent" in node.invoke)) continue;
        const named = node.invoke.agent;
        const about = { stateId: node.id, agent: named.name, package: named.package, version: named.version };
        const refuse = (message: string): never => {
            throw new WorkflowStoreError("AGENT_UNAVAILABLE", message, about);
        };
        let resolved: WorkflowPublicationAgent | null;
        try {
            resolved = await host.resolveAgent(named.name, callerSessionId, named.package);
        } catch (error) {
            // The host's own refusal keeps its reason; any other failure (the agent registry could not be read) refuses
            // too. Either way nothing is written, and a retry of the same request may succeed.
            if (error instanceof WorkflowStoreError && error.code === "AGENT_UNAVAILABLE") {
                throw new WorkflowStoreError("AGENT_UNAVAILABLE", `State '${node.id}': ${error.message}`,
                    { ...(isJsonObject(error.details) ? error.details : {}), ...about });
            }
            throw new WorkflowStoreError("AGENT_UNAVAILABLE", `Agent "${named.name}" of state '${node.id}' could not be resolved: `
                + "the agent registry could not be read. Nothing was changed; try again.", { ...about, retryable: true });
        }
        if (!resolved) refuse(`Agent "${named.name}" of state '${node.id}' is not available to this workflow's owner; publication pins every named agent.`);
        else {
            if (resolved.system && resolved.creatable === false) refuse(`Agent "${named.name}" of state '${node.id}' is a worker-managed system agent; a workflow cannot run it.`);
            if (named.package !== null && resolved.packageName !== named.package) {
                refuse(`Agent "${named.name}" of state '${node.id}' is not available from package "${named.package}".`);
            }
            if (named.version !== null && resolved.packageVersion !== named.version) {
                refuse(`Agent "${named.name}" of state '${node.id}' is not available at version ${named.version} (it is at ${resolved.packageVersion ?? "no version"}).`);
            }
            let interfacePin: JsonValue | undefined;
            if (named.interface !== undefined) {
                const wanted = named.interface;
                const label = `${wanted.name}@${wanted.version}`;
                const problems = workflowInterfaceMismatches(node, ir, wanted, resolved.workflowInterface);
                const exported = problems.length === 0 ? readWorkflowInterfaceExport(resolved.workflowInterface) : null;
                if (exported === null) {
                    throw new WorkflowStoreError("CONTRACT_MISMATCH", `State '${node.id}' does not match the workflow interface ${label} of agent `
                        + `"${named.name}" of package "${named.package}" (version ${resolved.packageVersion ?? "unknown"}): `
                        + `${(problems.length > 0 ? problems : ["its interface could not be read"]).join("; ")}. Nothing was changed.`,
                    { ...about, interface: label, packageVersion: resolved.packageVersion ?? null, problems });
                }
                interfacePin = { name: exported.name, version: exported.version, digest: exported.digest };
            }
            pins[node.id] = {
                name: resolved.name, package: resolved.packageName ?? null, version: resolved.packageVersion ?? null, packageId: resolved.packageId ?? null,
                // The exact revision (R18), when the host knows it; a run of this publication then keeps it after a republish.
                ...(resolved.packageId && resolved.packageRevision ? { revision: resolved.packageRevision } : {}),
                // The interface the state matched at that revision (its digest covers its schemas and outcomes).
                ...(interfacePin !== undefined ? { interface: interfacePin } : {}),
            };
        }
    }
    return Object.keys(pins).length > 0 ? canonicalJson(pins) : null;
}

/**
 * The run's controller version when this build runs it (one of WORKFLOW_CONTROLLER_VERSIONS); otherwise
 * CONTROLLER_UNAVAILABLE before anything changes (design 02 compatibility). A run's first execution is started, and
 * recovered before it begins, only at the version it was admitted for; every continue-as-new then moves it to the latest
 * version (FB-064). The stored version remains the admission version.
 */
function requireRunsController(run: Pick<WorkflowRunRow, "runId" | "controllerVersion">): string {
    if (isWorkflowControllerVersion(run.controllerVersion)) return run.controllerVersion;
    throw new WorkflowStoreError("CONTROLLER_UNAVAILABLE",
        `Run ${run.runId} was admitted for workflow controller ${run.controllerVersion ?? "(none)"}, which this build does not run; a build that runs it starts or recovers it.`,
        { runId: run.runId, controllerVersion: run.controllerVersion, hostControllerVersion: WORKFLOW_CONTROLLER_VERSION });
}

export interface RerunClaimPin {
    sourceWorkflowId: string;
    sourceRunId: string;
    fromExecutionId: string;
    mode: WorkflowRerunMode;
    revision: number;
    reusedCount: number;
    grant?: "inherited";
    supplied?: { outcome: string; outputSha256: string; noteSha256: string; note: string; decisionQuestionType?: "choice" | "noul" | "score" };
}

export interface CreateWorkflowRequest {
    workflowSessionId: string;
    parentSessionId: string | null;
    /** Where the parent runs its tools, when the caller read it already. It saves a read and is not part of the request. */
    parentToolsSandboxKind?: "null" | "dedicated" | "shared";
    owner?: SessionOwnerInfo | null;
    yaml: string;
    actor: WorkflowActor;
    operationId: string;
    /** Publish revision 1 now (requires a valid definition). */
    publish?: boolean;
    /** Start the live run now (requires publish). */
    /**
     * inputs: static run inputs; vars: the initial open KV map (revision 1); agentModels (OF-S2-7): the agent nodes' models
     * chosen at start, by state id (agent-models.ts), checked against this revision and the owning session's catalog.
     */
    start?: { inputs: JsonValue; vars?: { [key: string]: JsonValue }; agentModels?: WorkflowAgentModels | null;
        /** Internal: choices read from a previous run for Run again may name every node. */
        agentModelsFromRunAgain?: boolean;
        /** Hashed raw model-request semantics for a Decision Workflow's keyed replay (not a persisted column). */
        modelRequest?: string;
        /** Phase 3 I7: pre-allocated runId matching mapped rerun execution IDs. */
        runId?: string;
        /** Phase 3 I7: atomic rerun copy + cut admission spec (null/undefined for ordinary Starts). */
        rerun?: RerunAdmissionSpec | null } | null;
    /** Phase 3 I7: claim-crash recovery pin written into creation_config.workflow.rerunPin. */
    rerunPin?: RerunClaimPin | null;
    notifyParent?: boolean;
    /** Host-captured tool grant for scripts; never from YAML or a public payload. */
    binding?: WorkflowToolBinding | null;
    /** One immutable workspace selection, resolved at Start and shared by scripts and every agent node. */
    workspace?: WorkflowWorkspace;
    /**
     * SEMVER_REUSED (WorkflowStore.requireVersionFree): refuse a new Workflow whose metadata.name and version another
     * Workflow of the same parent has with other YAML (or is being created with). Set by spawn_workflow; checked inside the
     * claim's transaction under a lock on (parent, name), and a refusal rolls the claim back.
     */
    refuseVersionReuse?: boolean;
    /**
     * S2RT-F3: a session Start counted toward the session's budget of running children: the session's row is locked exclusively and
     * the budget counted in the claim's transaction (a full one rolls the claim back: CHILD_LIMIT). A replay (its claim
     * exists) is not counted again: the claim is its reservation.
     */
    childBudget?: { max: number } | null;
    /**
     * Stage 2.1: the Workflow starts a session's definition at this revision (session-definitions.ts). Its own definition is that
     * revision's YAML, pinned (R1); the session, the definition and the revision are checked under their locks in the
     * transaction that admits the run (requireSessionStartLocked).
     */
    sessionPin?: { ownerSessionId: string; definitionId: string; revision: number } | null;
    /** Internal spawn mode: passes the spawning nodeExecutionId to lock the exact parent run and verify the visit. */
    spawn?: { nodeExecutionId: string } | null;
    /**
     * Internal spawn mode: the parent's binding as its stored run recorded it. The claim compares it with the live parent
     * and the run under the parent's lock before inserting the child; required with `spawn`.
     */
    spawnBinding?: WorkflowSpawnBinding | null;
    /**
     * Stage 2.2: the Workflow is an agent's test bench for this revision of a session's definition (definition-test.ts): a service
     * session (service_kind workflow-test; its definition and revision in its creation config) that no list shows, never a Workflow of the definition.
     * G4: `expect`, the end its test must reach (a terminal state or an outcome), kept with them for its report.
     */
    testBench?: { definitionId: string; revision: number; expect?: { state: string } | { outcome: string } | null } | null;
    /** Trusted internal start context for a locked system Workflow; never accepted from user/tool/portal/MCP input. */
    systemStart?: SystemWorkflowStartOption | null;
}

/** Operation ids are stored as TEXT and compared exactly; refuse text PostgreSQL would reject or rewrite. */
export function requireOperationId(operationId: string): void {
    if (typeof operationId !== "string" || !operationId.trim() || operationId.length > 256 || !isStorableText(operationId)) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID",
            "operation_id must be 1-256 characters of valid Unicode text without NUL characters.");
    }
}

/** A definition is stored as TEXT; NUL or lone surrogates cannot be stored exactly, even as a draft. */
function requireStorableYaml(yaml: string): void {
    if (typeof yaml !== "string" || !isStorableText(yaml)) {
        throw new WorkflowStoreError("WORKFLOW_YAML_INVALID", "Workflow YAML must be valid Unicode text without NUL characters.");
    }
    // Adversarial review R2-SF-5: a text over the limit is refused before it is read or anything is written (the compiler
    // only reports it, and a draft would still be saved with it); the workflow's revisions stay as they were. The store
    // refuses it too.
    if (Buffer.byteLength(yaml, "utf8") > WORKFLOW_MAX_YAML_BYTES) {
        throw new WorkflowStoreError("WORKFLOW_YAML_TOO_LARGE", `Workflow YAML must be at most ${WORKFLOW_MAX_YAML_BYTES.toLocaleString("en-US")} bytes `
            + "(256 KiB). Nothing was saved.");
    }
}

/**
 * A run's inputs checked against its revision's inputs.schema (`ir` and its hash; nothing to check without a schema).
 * A revision saved before workflow schemas refused `pattern` and `patternProperties` (owner decision Q1 (d)) does not
 * start: its schemas are refused here as WORKFLOW_SCHEMA_INVALID, inputs schema or not.
 */
export function validateRunInputs(ir: WorkflowIR | null, irSha256: string | null, inputs: JsonValue): void {
    if (!ir || !irSha256) return;
    let schemas: WorkflowSchemaSet;
    try {
        schemas = schemaSetFor(irSha256, ir.schemaDefs);
    } catch (error) {
        if (error instanceof WorkflowSchemaError) throw new WorkflowStoreError(error.code, error.message);
        throw error;
    }
    if (!ir.inputsSchema) return;
    const problems = schemas.validate(ir.inputsSchema, inputs);
    if (problems.length) {
        throw new WorkflowStoreError("WORKFLOW_INPUT_INVALID", "Workflow inputs do not match inputs.schema.",
            problems.map(problem => ({ path: problem.path, message: problem.message })));
    }
}

export function workflowRunPayloadTexts(inputs: JsonValue, vars: { [key: string]: JsonValue } | null | undefined) {
    return { inputsText: boundedCanonicalJson(inputs, "Workflow inputs"), kvText: checkedKvText(vars ?? {}) };
}

/** A live run's admission, at the controller version (stored with the run), with the agent nodes' models chosen at start, when any. */
function liveAdmission(workflowSessionId: string, inputs: JsonValue, vars: { [key: string]: JsonValue } | null,
    agentModels: WorkflowAgentModels | null = null,
    decisionProviderBindings: WorkflowDecisionProviderBindings | null = null,
    runId: string = randomUUID(),
    systemStart: SystemWorkflowStartAttestation | null = null): RunAdmission {
    const agentModelsText = workflowAgentModelsText(agentModels);
    const decisionProviderBindingsText = workflowDecisionProviderBindingsText(decisionProviderBindings);
    return {
        runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
        ...workflowRunPayloadTexts(inputs, vars), testAgentMode: null,
        controllerVersion: WORKFLOW_CONTROLLER_VERSION,
        ...(agentModelsText ? { agentModelsText } : {}),
        ...(decisionProviderBindingsText ? { decisionProviderBindingsText } : {}),
        ...(systemStart ? { systemStart } : {}),
    };
}

/**
 * OF-S2-7 review OF7-R1: the identity a Workflow's agent nodes spend as, and so the catalog a start's choices are checked
 * against: the effective owner of the Workflow (its own owner, else its lineage's: the owner of the session that owns it), as
 * the agent host resolves it at spawn. Never the caller's (a person or an administrator starting another owner's Workflow).
 * `workflowSessionId` when the Workflow exists; else its owner as it will be made (`owner`) or its parent session's.
 */
export async function workflowSpendingOwner(host: Pick<WorkflowHost, "catalog">, at: { workflowSessionId?: string | null;
    owner?: SessionOwnerInfo | null; parentSessionId?: string | null }): Promise<SessionOwnerInfo | null> {
    const getSession = (id: string) => host.catalog.getSession(id);
    if (at.workflowSessionId) {
        const existing = await host.catalog.getSession(at.workflowSessionId);
        if (existing) return resolveEffectiveSpawnOwner(getSession, at.workflowSessionId);
    }
    if (at.owner?.provider && at.owner.subject) return at.owner;
    return at.parentSessionId ? resolveEffectiveSpawnOwner(getSession, at.parentSessionId) : null;
}

function checkedStartAgentModels(given: unknown, ir: WorkflowIR | null, what: string, stored = false): WorkflowAgentModels | null {
    const models = parseWorkflowAgentModels(given, { stored });
    if (!ir) {
        if (models) throw new WorkflowStoreError("AGENT_MODELS_INVALID", `agentModels needs a valid revision to check against; ${what} has none.`);
        return null;
    }
    requireAgentModelsForRevision(models, ir, what);
    return models;
}

/**
 * A start's canonical model map. Agent choices retain the existing caller settings; every Decision in the exact revision
 * receives the current Cluster Decision Default unless the request or Run again supplied an eligible Decision override.
 */
async function startAgentModels(host: WorkflowHost, given: unknown, ir: WorkflowIR | null, what: string, stored = false): Promise<WorkflowAgentModels | null> {
    const models = checkedStartAgentModels(given, ir, what, stored);
    if (!ir) return null;
    const decisions = workflowDecisionNodes(ir);
    if (!decisions.length) return models;
    const capability = await readWorkflowDecisionCapability(host.decisionCapability);
    if (!usableWorkflowDecisionCapability(capability) || !capability.defaultModel) {
        throw new WorkflowStoreError(WORKFLOW_DECISION_MODEL_UNAVAILABLE,
            "Decision nodes are unavailable because no eligible Cluster Decision Default is configured. "
            + "Configure an eligible Decision model in Admin Settings, or replace the Decision node. Nothing was started.");
    }
    const effective: WorkflowAgentModels = { ...(models ?? {}) };
    for (const key of decisions) {
        const chosen = models?.[key]?.model ?? capability.defaultModel;
        if (!capability.models.includes(chosen)) {
            throw new WorkflowStoreError(WORKFLOW_DECISION_MODEL_UNAVAILABLE,
                `The Decision model chosen for ${key}, ${chosen}, is not an eligible shared Decision model now. `
                + "Choose one from the current Decision catalog, or leave the node out to use the Cluster Decision Default. Nothing was started.");
        }
        effective[key] = { model: chosen };
    }
    return Object.keys(effective).length ? effective : null;
}

/** Pin the exact shared provider incarnation for each Decision state in a live run. */
async function startDecisionProviderBindings(host: Pick<WorkflowHost, "resolveDecisionProviderBindings">,
    models: WorkflowAgentModels | null, ir: WorkflowIR | null): Promise<WorkflowDecisionProviderBindings | null> {
    const decisions = workflowDecisionNodes(ir);
    if (!decisions.length) return null;
    if (!host.resolveDecisionProviderBindings) {
        throw new WorkflowStoreError(WORKFLOW_DECISION_MODEL_UNAVAILABLE,
            "This host cannot pin the shared provider incarnation for a Decision node. Nothing was started.");
    }
    const choices = decisions.map(stateId => [stateId, models?.[stateId]?.model] as const);
    const qualifiedModels = [...new Set(choices.map(([, model]) => model).filter((model): model is string => Boolean(model)))];
    if (choices.some(([, model]) => !model)) {
        throw new WorkflowStoreError(WORKFLOW_DECISION_MODEL_UNAVAILABLE,
            "A Decision node has no materialized model binding. Nothing was started.");
    }
    const resolved = await host.resolveDecisionProviderBindings(qualifiedModels);
    const bindings: WorkflowDecisionProviderBindings = {};
    for (const [stateId, model] of choices) {
        const binding = model ? resolved[model] : null;
        if (!binding || binding.modelQualified !== model) {
            throw new WorkflowStoreError(WORKFLOW_DECISION_MODEL_UNAVAILABLE,
                `The shared provider incarnation for Decision state ${stateId} could not be pinned. Nothing was started.`);
        }
        bindings[stateId] = binding;
    }
    return bindings;
}

/**
 * A test run's model admission. Mocked agent states need no Agent model, but every Decision still receives an effective
 * run-bound model from the same current capability check as a live Start. A real-agent test may additionally take Agent
 * choices; the catalog check below remains Agent-only.
 */
export async function workflowTestAgentModels(host: WorkflowHost, agentMode: "mocked" | "real", given: unknown,
    ir: WorkflowIR | null, what: string): Promise<WorkflowAgentModels | null> {
    const models = checkedStartAgentModels(given, ir, what);
    if (agentMode === "mocked" && ir && models) {
        const agent = Object.keys(models).find(key => ir.nodes[key]?.type === "agent");
        if (agent) {
            throw new WorkflowStoreError("AGENT_MODELS_INVALID",
                `agentModels names ${agent}, an Agent node of ${what}; a mocked test spawns no Agent. `
                + "Use model choices only for a test with agent_mode real, or name only Decision nodes.");
        }
    }
    return startAgentModels(host, models, ir, what);
}

/** Only Agent choices go through the owning session's chat catalog; Decision eligibility is checked above. */
async function startCatalogCheck(host: Pick<WorkflowHost, "checkAgentModel">, models: WorkflowAgentModels | null,
    ir: WorkflowIR | null, spender: () => Promise<SessionOwnerInfo | null>): Promise<void> {
    if (!models || !ir) return;
    const agents = Object.fromEntries(Object.entries(models).filter(([key]) => ir.nodes[key]?.type === "agent"));
    if (!Object.keys(agents).length) return;
    await requireUsableAgentModels(agents, host.checkAgentModel, await spender());
}

/**
 * Initial KV as part of a request digest: absent when empty, so a request
 * without vars keeps the digest earlier builds recorded for it.
 */
function varsDigestPart(vars: { [key: string]: JsonValue } | null | undefined): { vars?: string } {
    return vars && Object.keys(vars).length > 0 ? { vars: canonicalJson(vars) } : {};
}

/**
 * A Decision retry identifies its original caller intent; Agent-only requests retain their compatibility bytes.
 * The old direct-operation hash used only effective choices. It cannot prove which ones the caller supplied.
 */
function modelRequestDigestPart(models: WorkflowAgentModels | null | undefined, modelRequest: string | undefined)
    : { agentModels?: string; modelRequest?: string } {
    return modelRequest ? { modelRequest } : agentModelsDigestPart(models);
}

/**
 * Start the controller of an admitted run named by a receipt. Both fresh admissions and exact receipt replays dispatch the
 * stored run controller id: duroxide makes that start idempotent, so a lost controller start can be retried without
 * re-running model or provider admission. A controller started for
 * a run that was cancelled or deleted meanwhile finds it inactive at begin,
 * under the session and run locks, and admits nothing.
 */
async function readSystemMarkerOfRun(store: WorkflowStore, run: WorkflowRunRow): Promise<string | null> {
    if (run.systemRef) return run.systemRef;
    if (run.sessionSystemRef !== undefined) return run.sessionSystemRef;
    if (store && typeof store === "object" && "readSessionSystemRef" in store && typeof store.readSessionSystemRef === "function") {
        return store.readSessionSystemRef(run.workflowSessionId);
    }
    return null;
}

export async function dispatchWorkflowRun(
    host: WorkflowHost,
    receipt: WorkflowDefinitionReceipt,
    options?: {
        policyActor?: SystemWorkflowPolicyActor | null;
        managerLifetimeId?: string | null;
        requireNotBegun?: boolean;
        onSkipped?: (run: WorkflowRunRow | null) => void;
    },
): Promise<void> {
    const admitted = receipt.run;
    if (!admitted) return;
    let run = await host.store.readRun(admitted.runId);
    if (!run || !ACTIVE_RUN_STATUSES.includes(run.status)) {
        options?.onSkipped?.(run);
        return;
    }
    if (run.workflowSessionId !== receipt.workflowSessionId || run.controllerInstanceId !== admitted.controllerInstanceId) {
        throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", "The stored run no longer matches its admission receipt.");
    }
    const marker = await readSystemMarkerOfRun(host.store, run);
    if (marker) {
        assertSystemWorkflowPolicy({
            marker,
            operation: "dispatch",
            actor: options?.policyActor ?? { kind: "system", name: "dispatch" },
        });
        if (options?.managerLifetimeId !== undefined) {
            const expectedLifetimeId =
                typeof options.managerLifetimeId === "string" && options.managerLifetimeId.trim().length > 0
                    ? options.managerLifetimeId.trim()
                    : null;
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla RedriveRun
            if (!expectedLifetimeId) {
                throw new WorkflowStoreError("STALE_MANAGER_LIFETIME", "System workflow dispatch requires a manager lifetime.");
            }
            const verified = await host.store.verifySystemRunForDispatch({
                runId: admitted.runId,
                workflowSessionId: receipt.workflowSessionId,
                controllerInstanceId: admitted.controllerInstanceId,
                fence: {
                    marker,
                    managerSessionId: options.policyActor?.kind === "manager_ensure" ? (options.policyActor.sessionId ?? null) : null,
                    managerLifetimeId: expectedLifetimeId,
                },
                requireNotBegun: options.requireNotBegun === true,
            });
            if (!verified.allowed || !verified.run) {
                options.onSkipped?.(verified.run);
                return;
            }
            run = verified.run;
        }
    }
    const input: ControllerInput = { v: 1, workflowSessionId: receipt.workflowSessionId, runId: admitted.runId };
    // At the version the run was admitted for (a replayed admission may reach a host that does not run it: refused).
    await host.duroxideClient.startOrchestrationVersioned(admitted.controllerInstanceId, WORKFLOW_CONTROLLER_NAME, input, requireRunsController(run));
}

/** duroxide statuses after which an orchestration does no more work. */
const ENDED_ORCHESTRATION_STATUSES: readonly string[] = ["Completed", "Failed", "Terminated"];

/** What a run's controller says about the run, without changing anything. */
export interface WorkflowControllerView {
    status: string;
    error: string | null;
    /**
     * The run is active but its controller can no longer end it (it ended,
     * or its instance is gone), or the run was admitted and never started.
     * update_workflow operation recover acts on it.
     */
    needsRecovery: boolean;
}

export async function inspectWorkflowController(host: Pick<WorkflowHost, "duroxideClient">, run: WorkflowRunRow): Promise<WorkflowControllerView> {
    const controller = await host.duroxideClient.getStatus(run.controllerInstanceId);
    const status = typeof controller?.status === "string" ? controller.status : "";
    const ended = status === "NotFound" || ENDED_ORCHESTRATION_STATUSES.includes(status);
    return {
        status,
        // SF-6 verification: a controller's error is shown in reads and stored in recover receipts with its secrets hidden.
        error: controller?.error === undefined ? null : jsonbSafeText(redactWorkflowSecrets(controller.error), 2_000),
        needsRecovery: ACTIVE_RUN_STATUSES.includes(run.status) && ended,
    };
}

/** The receipt of update_workflow operation recover. */
export interface WorkflowRecoverReceipt {
    runId: string;
    action: "none" | "dispatched" | "ended";
    status: WorkflowRunStatus;
    controller: WorkflowControllerView;
}

function recoverReceiptJson(receipt: WorkflowRecoverReceipt): JsonValue {
    return {
        runId: receipt.runId, action: receipt.action, status: receipt.status,
        controller: { status: receipt.controller.status, error: receipt.controller.error, needsRecovery: receipt.controller.needsRecovery },
    };
}

const RUN_STATUSES: readonly WorkflowRunStatus[] = [...ACTIVE_RUN_STATUSES, "completed", "failed", "cancelled", "stopped"];

function parseRecoverReceipt(value: JsonValue): WorkflowRecoverReceipt {
    const corrupt = () => new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", "Stored recover receipt has an invalid shape.");
    if (!isJsonObject(value)) throw corrupt();
    const { runId, action, status, controller } = value;
    const parsedAction = action === "none" || action === "dispatched" || action === "ended" ? action : null;
    const parsedStatus = RUN_STATUSES.find(item => item === status);
    if (typeof runId !== "string" || parsedAction === null || parsedStatus === undefined || !isJsonObject(controller)) throw corrupt();
    const { status: controllerStatus, error, needsRecovery } = controller;
    if (typeof controllerStatus !== "string" || typeof needsRecovery !== "boolean") throw corrupt();
    if (error !== null && typeof error !== "string") throw corrupt();
    return { runId, action: parsedAction, status: parsedStatus, controller: { status: controllerStatus, error, needsRecovery } };
}

/**
 * Deliver the run-end notice a terminal live run still owes its parent (adversarial review RT-4): a run whose end was
 * neither told to its parent nor recorded as not told (store.runNoticeRecorded), whose workflow has a parent, and whose
 * end was not the parent's own command (workflowRunEndRequester). That holds for a run a recover ended, and for any
 * other terminal run whose controller ended before telling the parent or whose notifier ran out of attempts. The
 * notifier orchestration runs the notification activity (at least once, stable client message id, skip semantics as
 * ever); it is started unless it is running. A notifier instance that already ended is not started again (duroxide
 * would ignore it): a recover starts one of its own, named for its operation id, so a repeat of that recover starts the
 * same one. The stored run is not changed.
 */
async function notifyRecoveredRun(host: Pick<WorkflowHost, "store" | "duroxideClient">, run: WorkflowRunRow, operationId: string): Promise<void> {
    if (run.mode !== "live" || ACTIVE_RUN_STATUSES.includes(run.status)) return;
    const definition = await host.store.readDefinition(run.workflowSessionId);
    // With notifications off the notifier records that the parent was not told (batch 7, n-2).
    if (!definition?.parentSessionId) return;
    const parentLink = await host.store.readSessionLink(definition.parentSessionId);
    if (parentLink?.sessionKind !== "workflow" && workflowRunEndRequester(run) === definition.parentSessionId) return;
    if (await host.store.runNoticeRecorded(run.workflowSessionId, run.runId)) return;
    // A controller still running reports its run's end itself.
    const controller = await host.duroxideClient.getStatus(run.controllerInstanceId);
    if (controller.status !== "NotFound" && !ENDED_ORCHESTRATION_STATUSES.includes(controller.status)) return;
    const base = workflowNotifyInstanceId(run.runId);
    const notifier = await host.duroxideClient.getStatus(base);
    if (!ENDED_ORCHESTRATION_STATUSES.includes(notifier.status) && notifier.status !== "NotFound") return;
    const instanceId = notifier.status === "NotFound" ? base : `${base}-recover-${jsonSha256({ operationId }).slice(0, 16)}`;
    await host.duroxideClient.startOrchestrationVersioned(instanceId, WORKFLOW_NOTIFY_NAME, { runId: run.runId }, WORKFLOW_NOTIFY_VERSION);
}

/**
 * Finish a run that a recover ended (or an earlier recover ended), whose controller can do nothing more (adversarial
 * review RT-3): end the children of its decided agent states whose end is still owed, for every run mode (a real-agent
 * test run's included), and make sure its parent's notification was started. Neither waits for the other: the
 * notification is started even when a child could not be ended yet, and then the recover fails, so a later recover
 * ends the children still owed (each end is recorded once, with a stable command id).
 */
async function finishRecoveredRun(host: Pick<WorkflowHost, "store" | "duroxideClient">
    & { catalog?: Partial<Pick<SessionCatalog, "turnControlAdd">> }, run: WorkflowRunRow, operationId: string): Promise<void> {
    if (ACTIVE_RUN_STATUSES.includes(run.status)) return;
    // Adversarial review R2-RT-2: the session row says the live run's end again, should a status read have written failed
    // over it after its controller failed.
    await host.store.repairEndedRunSessionRow(run.runId);
    let unended: unknown = null;
    try {
        // With the sessions that continued across visits (session: continue), which only a run's end ends.
        // Review G5: a child's running turn is stopped before its cancel (a session takes a command only between turns).
        const stopTurn = workflowTurnStopOf(host.catalog);
        await endWorkflowRunAgentSessions(host.store, host.duroxideClient, run.runId, stopTurn ? { stopTurn } : {});
    } catch (error) {
        unended = error;
    }
    await notifyRecoveredRun(host, run, operationId);
    if (unended !== null) throw unended;
}

/**
 * Start the controller of a run whose recover receipt says it was
 * dispatched, while its controller has not begun it. The
 * receipt was stored first, so a repeat of the request reaches this again
 * after an interruption; duroxide ignores a second start of an instance, and
 * the run's stored controller instance id never changes.
 */
async function dispatchRecoveredRun(host: Pick<WorkflowHost, "duroxideClient">, run: WorkflowRunRow): Promise<void> {
    if (!runNotBegun(run)) return;
    const input: ControllerInput = { v: 1, workflowSessionId: run.workflowSessionId, runId: run.runId };
    await host.duroxideClient.startOrchestrationVersioned(run.controllerInstanceId, WORKFLOW_CONTROLLER_NAME, input, requireRunsController(run));
}

/**
 * Report a run that this cancel request ended before it began (no controller
 * ran it), by the controller's rule: the parent is told unless it asked for
 * the cancel itself, through the notifier orchestration (stable client
 * message id, at least once). The requester is the one the run's end
 * records (or attributes, for an earlier build's cancel that begin ended);
 * a repeat sent by the parent itself is not reported to it either. A repeat
 * only makes sure the notifier was started; a run ended by anything else
 * is left alone. The begin activity starts the same notifier when the
 * run's controller starts (workflow-controller begin).
 */
async function notifyCancelledBeforeBegin(host: { store: WorkflowStore; duroxideClient: Pick<WorkflowHost["duroxideClient"], "startOrchestrationVersioned"> },
    run: WorkflowRunRow, operationId: string, callerSessionId: string | null): Promise<void> {
    const error = run.terminalError;
    const details = isJsonObject(error) && isJsonObject(error.details) ? error.details : null;
    if (run.mode !== "live" || run.status !== "cancelled" || !details || details.beforeBegin !== true || details.operationId !== operationId) return;
    const definition = await host.store.readDefinition(run.workflowSessionId);
    // With notifications off the notifier records that the parent was not told (batch 7, n-2).
    if (!definition?.parentSessionId) return;
    const parentLink = await host.store.readSessionLink(definition.parentSessionId);
    if (parentLink?.sessionKind !== "workflow" && (details.requestedBy === definition.parentSessionId || callerSessionId === definition.parentSessionId)) return;
    await host.duroxideClient.startOrchestrationVersioned(workflowNotifyInstanceId(run.runId), WORKFLOW_NOTIFY_NAME,
        { runId: run.runId }, WORKFLOW_NOTIFY_VERSION);
}

/**
 * Recover an active run whose controller can no longer end it, on an
 * explicit request (update_workflow operation recover):
 * - not begun (admitted, or paused before it began) with no controller
 *   instance (the dispatch after admission was lost): dispatch it again.
 *   The receipt and the workflow.recovered event are stored before the
 *   start, so the receipt of a request that started the controller always
 *   says dispatched; a repeat starts it again;
 * - the controller ended, or its instance is gone, while the run is still
 *   active (its finalization attempts ran out, or it was terminated): end the run as
 *   failed with the controller's state, and notify the parent of that end
 *   when the workflow asked for it. Pending node executions lose to that
 *   end, so a running script's liveness check stops it.
 * A run that is not active, or whose controller is still running, is left as
 * it is. The operation id makes the request idempotent: the first receipt
 * stored for it is returned to every repeat, and a repeat completes the
 * dispatch or the notification that receipt implies. The dispatch and the
 * notification are at least once, not exactly once.
 */
export async function recoverWorkflowRun(host: Pick<WorkflowHost, "store" | "duroxideClient">, runId: string,
    request: { requestedBy: string | null; operationId: string; policyActor?: SystemWorkflowPolicyActor | null; preservePaused?: boolean; managerLifetimeId?: string | null }): Promise<StoredOperation<WorkflowRecoverReceipt>> {
    requireOperationId(request.operationId);
    const run = await host.store.readRun(runId);
    if (!run) throw new WorkflowStoreError("RUN_NOT_FOUND", `Workflow run ${runId} does not exist.`);
    const workflowSessionId = run.workflowSessionId;
    const marker = await readSystemMarkerOfRun(host.store, run);
    let systemLifetimeFence: SystemRunLifetimeFence | null = null;
    if (marker) {
        const actor: SystemWorkflowPolicyActor = request.policyActor
            ?? (request.requestedBy ? { kind: "agent", sessionId: request.requestedBy } : { kind: "system", name: "recover" });
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla RunFails
        assertSystemWorkflowPolicy({ marker, operation: "recover", actor });
        if (request.managerLifetimeId !== undefined) {
            const expectedLifetimeId =
                typeof request.managerLifetimeId === "string" && request.managerLifetimeId.trim().length > 0
                    ? request.managerLifetimeId.trim()
                    : null;
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla RepairRun
            if (!expectedLifetimeId || !run.systemManagerLifetimeId || run.systemManagerLifetimeId !== expectedLifetimeId) {
                throw new WorkflowStoreError(
                    "STALE_MANAGER_LIFETIME",
                    "The marked run's manager lifetime attestation does not match the caller's lifetime.",
                );
            }
            systemLifetimeFence = {
                marker,
                managerSessionId:
                    request.policyActor?.kind === "manager_ensure"
                        ? (request.policyActor.sessionId ?? request.requestedBy)
                        : request.requestedBy,
                managerLifetimeId: expectedLifetimeId,
            };
        }
    }
    const preservePaused = request.preservePaused === true || Boolean(marker);
    const requestSha256 = jsonSha256({ kind: "recover", runId });
    const replay = async (stored: JsonValue): Promise<StoredOperation<WorkflowRecoverReceipt>> => {
        const receipt = parseRecoverReceipt(stored);
        const current = await host.store.readRun(runId);
        if (systemLifetimeFence) {
            const verified = await host.store.verifySystemRunForDispatch({
                runId,
                workflowSessionId,
                controllerInstanceId: current?.controllerInstanceId ?? run.controllerInstanceId,
                fence: systemLifetimeFence,
                requireNotBegun: receipt.action === "dispatched",
            });
            if (receipt.action === "dispatched" && verified.allowed && verified.run) {
                await dispatchRecoveredRun(host, verified.run);
            }
            if (verified.run) {
                await finishRecoveredRun(host, verified.run, request.operationId);
            }
        } else if (current) {
            if (receipt.action === "dispatched") await dispatchRecoveredRun(host, current);
            await finishRecoveredRun(host, current, request.operationId);
        }
        return { receipt, replayed: true };
    };
    /** The id was recorded meanwhile: a concurrent repeat (its receipt is returned) or another request (OPERATION_CONFLICT). */
    const recordedMeanwhile = async (error: unknown): Promise<StoredOperation<WorkflowRecoverReceipt>> => {
        if (!(error instanceof WorkflowStoreError) || error.code !== "OPERATION_CONFLICT") throw error;
        const stored = await host.store.readOperationReceipt(workflowSessionId, request.operationId, "recover", requestSha256);
        if (stored === null) throw error;
        return replay(stored);
    };
    const prior = await host.store.readOperationReceipt(workflowSessionId, request.operationId, "recover", requestSha256);
    if (prior !== null) return replay(prior);

    const rawController = await inspectWorkflowController(host, run);
    const controller: WorkflowControllerView = marker
        ? {
            ...rawController,
            error: rawController.error === null ? null : sanitizeToolsSandboxCleanupError(rawController.error).text,
        }
        : rawController;
    let receipt: WorkflowRecoverReceipt = { runId, action: "none", status: run.status, controller };
    if (preservePaused && !controller.needsRecovery) {
        // Marked/preservePaused recover: do not store a permanent "none" receipt under a fixed
        // operation id (e.g. ensure:<runId>:<lifetime>) when the second probe answered a non-ended
        // or unreadable status, so later ensure calls in the same lifetime can still repair.
        return { receipt, replayed: false };
    }
    if (controller.needsRecovery && controller.status === "NotFound" && runNotBegun(run)) {
        // Only a host that runs the run's controller version starts it; nothing is recorded otherwise.
        requireRunsController(run);
        const dispatching: WorkflowRecoverReceipt = { runId, action: "dispatched", status: run.status, controller };
        let intent: { recorded: boolean; run: WorkflowRunRow };
        try {
            intent = await host.store.recordRecoverDispatch({
                runId,
                receipt: { operationId: request.operationId, kind: "recover", requestSha256, value: recoverReceiptJson(dispatching) },
                projection: {
                    sessionId: workflowSessionId,
                    events: [{ eventType: "workflow.recovered", data: marker
                        ? { action: "dispatched", code: sanitizeToolsSandboxCleanupError("CONTROLLER_LOST").code }
                        : { runId, action: "dispatched", requestedBy: request.requestedBy, operationId: request.operationId } }],
                },
                ...(systemLifetimeFence ? { systemLifetimeFence } : {}),
            });
        } catch (error) {
            return recordedMeanwhile(error);
        }
        if (intent.recorded) {
            await dispatchRecoveredRun(host, intent.run);
            return { receipt: dispatching, replayed: false };
        }
        // Something began or ended the run meanwhile; this request changes nothing.
        receipt = { runId, action: "none", status: intent.run.status, controller };
    } else if (controller.needsRecovery) {
        if (preservePaused && run.status === "paused") {
            // Do not record a permanent receipt: once an admin resumes the run in the same lifetime,
            // the same ensure:<runId>:<lifetime> operation id must still be able to recover it.
            return { receipt: { runId, action: "none", status: "paused", controller }, replayed: false };
        }
        const message = controller.status === "NotFound"
            ? "The workflow controller no longer exists; the run cannot continue."
            : `The workflow controller ended (${controller.status}) without ending the run.`;
        const markedRecovery = marker ? sanitizeToolsSandboxCleanupError("CONTROLLER_LOST") : null;
        const markedControllerErrorCode = marker && rawController.error !== null
            ? sanitizeToolsSandboxCleanupError(rawController.error).code
            : null;
        const errorText = markedRecovery
            ? canonicalJson({
                code: markedRecovery.code,
                message: markedRecovery.text,
                details: {
                    controllerStatus: controller.status,
                    controllerErrorCode: markedControllerErrorCode,
                },
            })
            : canonicalJson({ code: "controller_ended", message,
                details: { controllerStatus: controller.status, controllerError: controller.error, requestedBy: request.requestedBy } });
        const failureEventData: { [key: string]: JsonValue } = markedRecovery
            ? {
                code: markedRecovery.code,
                controllerStatus: controller.status,
                controllerErrorCode: markedControllerErrorCode,
                error: markedRecovery.text,
            }
            : {
                runId, code: "controller_ended", controllerStatus: controller.status, error: message, requestedBy: request.requestedBy,
            };
        const ending: WorkflowRecoverReceipt = { runId, action: "ended", status: "failed", controller };
        let ended: { ended: boolean; run: WorkflowRunRow };
        try {
            ended = await host.store.finishRun({
                runId, status: "failed", terminalNodeId: null, terminalOutcome: null, outputText: null,
                errorText,
                endPending: { winner: "controller", message: "The workflow run ended before this state finished." },
                receipt: { operationId: request.operationId, kind: "recover", requestSha256, value: recoverReceiptJson(ending) },
                projection: {
                    sessionId: workflowSessionId,
                    events: [{ eventType: "workflow.failed", data: failureEventData }],
                    update: { state: "failed", lastError: markedRecovery ? markedRecovery.text : message, touch: true },
                },
                ...(preservePaused ? { skipIfPaused: true } : {}),
                ...(systemLifetimeFence ? { systemLifetimeFence } : {}),
            });
        } catch (error) {
            return recordedMeanwhile(error);
        }
        if (ended.ended) {
            await finishRecoveredRun(host, ended.run, request.operationId);
            return { receipt: ending, replayed: false };
        }
        if (preservePaused && ended.run.status === "paused") {
            // An admin paused the run during the controller probe. Preserve the pause
            // without recording a permanent receipt so recovery succeeds if the admin later resumes.
            return { receipt: { runId, action: "none", status: "paused", controller }, replayed: false };
        }
        receipt = { runId, action: "none", status: ended.run.status, controller };
    }
    const stored = await host.store.recordOperationReceipt(workflowSessionId, request.operationId, "recover", requestSha256, recoverReceiptJson(receipt));
    if (stored.replayed) return replay(stored.receipt);
    // A run an earlier recover ended: make sure its agent children were ended and its notification was started.
    await finishRecoveredRun(host, await host.store.readRun(runId) ?? run, request.operationId);
    return { receipt, replayed: false };
}

/**
 * The version of a creation request's digest, which its claim marker states: the request's content, parent,
 * notification, owner and tool grant. A claim marker or receipt is never rewritten; a retry is compared with the digest
 * its record used, and the stored owner, parent and first grant must match the request as well.
 */
export const WORKFLOW_CREATE_FINGERPRINT = 1;

/** Admission-derived snapshots are not part of a modern Decision caller's grant identity. */
function callerGrant(binding: CreateWorkflowRequest["binding"]): CreateWorkflowRequest["binding"] {
    if (!binding?.agentStepBindings) return binding;
    const { agentStepBindings: _snapshots, ...grant } = binding;
    return grant;
}

export function workflowCreateRequestSha256(request: CreateWorkflowRequest, yamlSha256: string, publish: boolean, startInputs: JsonValue): string {
    const modelPart = !request.start
        ? {}
        : modelRequestDigestPart(request.start.agentModels, request.start.modelRequest);
    const rerunPart = request.start?.rerun ? {
        rerun: {
            workflowId: request.start.rerun.sourceWorkflowSessionId,
            runId: request.start.rerun.sourceRunId,
            executionId: request.start.rerun.fromExecutionId,
            mode: request.start.rerun.mode,
            ...(request.start.rerun.supplied ? {
                supplied: {
                    outcome: request.start.rerun.supplied.outcome,
                    outputSha256: sha256Hex(request.start.rerun.supplied.outputText),
                    noteSha256: sha256Hex(request.start.rerun.supplied.note),
                },
            } : {}),
        },
    } : {};
    const content = {
        kind: "create", yamlSha256, publish,
        start: request.start ? { inputs: startInputs, ...varsDigestPart(request.start.vars), ...modelPart, ...rerunPart } : null,
        parentSessionId: request.parentSessionId, notifyParent: request.notifyParent !== false,
        ...(request.workspace !== undefined ? { workspace: request.workspace } : {}),
    };
    const owner = request.owner ? { provider: request.owner.provider, subject: request.owner.subject } : null;
    // The tool grant is part of the request: a retry with another grant is
    // another request, so it can never continue (or be told it created) this one.
    const binding = request.start?.modelRequest ? callerGrant(request.binding) : request.binding;
    const bindingSha256 = binding ? jsonSha256(JSON.parse(JSON.stringify(binding))) : null;
    return jsonSha256({ ...content, owner, binding: bindingSha256 });
}

/** The same tool grant: both absent, or the same JSON (the stored copy went through JSONB). */
function sameGrant(stored: unknown, requested: WorkflowToolBinding | null | undefined): boolean {
    const storedGrant = stored === undefined || stored === null ? null : canonicalJson(JSON.parse(JSON.stringify(stored)));
    const requestedGrant = requested ? canonicalJson(JSON.parse(JSON.stringify(requested))) : null;
    return storedGrant === requestedGrant;
}

/** Read only the exact caller-intent creation receipt. Historical effective-only hashes are mutable, so they are refused. */
export async function readWorkflowCreateReceipt(host: Pick<WorkflowHost, "store">, request: CreateWorkflowRequest,
    _yamlSha256: string, digest: string): Promise<JsonValue | null> {
    return host.store.readOperationReceipt(request.workflowSessionId, request.operationId, "create", digest);
}

/**
 * A test bench's expected end (G4), as stored in its creation config (agentTest.expect) or requested: { state } or
 * { outcome }; anything else is none, the default (outcome succeeded). definition-test.ts reads a bench's expect with it too.
 */
export function testBenchExpect(value: unknown): { state: string } | { outcome: string } | null {
    if (!isJsonObject(value)) return null;
    if (typeof value.state === "string" && value.state) return { state: value.state };
    if (typeof value.outcome === "string" && value.outcome) return { outcome: value.outcome };
    return null;
}

/**
 * RLR-F6: the same test bench: both none, or the same definition, revision and expected end (none on both: the default,
 * outcome succeeded). Its YAML is in the creation fingerprint; these are not, so a replay is compared with the stored ones.
 */
function sameTestBench(stored: unknown, requested: CreateWorkflowRequest["testBench"]): boolean {
    const identity = (bench: unknown): string | null => isJsonObject(bench)
        ? canonicalJson({ definitionId: typeof bench.definitionId === "string" ? bench.definitionId : null,
            revision: typeof bench.revision === "number" ? bench.revision : null, expect: testBenchExpect(bench.expect) })
        : null;
    return identity(stored) === identity(requested ? { definitionId: requested.definitionId, revision: requested.revision, expect: requested.expect ?? null } : null);
}

function sameOwner(stored: SessionOwnerInfo | null | undefined, requested: SessionOwnerInfo | null | undefined): boolean {
    if (!stored || !requested) return !stored && !requested;
    return stored.provider === requested.provider && stored.subject === requested.subject;
}

/**
 * Defense in depth after a spawn's claim: the child row, as stored, is a child of its parent Workflow with the parent's
 * identity, user and tree. Otherwise IDENTITY_STEP_MISMATCH, before any definition, run or queued work is written.
 */
async function requireSpawnedRow(host: Pick<WorkflowHost, "catalog">, sessionId: string, parentSessionId: string, expected: WorkflowSpawnBinding): Promise<void> {
    let row: { parentSessionId?: string | null } | null = null;
    let identity: Awaited<ReturnType<NonNullable<SessionCatalog["getSessionIdentity"]>>> | null = null;
    try {
        [row, identity] = await Promise.all([host.catalog.getSession(sessionId), host.catalog.getSessionIdentity?.(sessionId) ?? null]);
    } catch {
        row = null;
    }
    const root = identity?.rootSessionId ?? sessionId;
    const bound = identity ? boundSessionIdentity(identity) : null;
    if (!row || row.parentSessionId !== parentSessionId || !identity || !bound
        || (identity.identity ?? null) !== expected.identity || identity.mode !== expected.identityMode
        || (identity.binding ?? null) !== (expected.identityBinding ?? null)
        || (identity.provider ?? null) !== expected.identityProvider || (identity.subject ?? null) !== expected.identitySubject
        || (bound.ownerBound && root !== expected.rootSessionId)) {
        throw new WorkflowStoreError(SPAWN_IDENTITY_MISMATCH,
            `Session ${sessionId} is not a child Workflow of ${parentSessionId} in its identity tree; nothing was started.`);
    }
}

/**
 * The identity of a parentless Workflow root on a genuine omission (a create request has no selector): the registry's
 * default through the normal bind check, with its verified pin. An owner-bound result is not bindable here (an owner-bound
 * Workflow root is created through the SDK client's admitted create); a custom default has no pin storage accepts.
 */
function workflowRootIdentity(owner: SessionOwnerInfo | null): RootIdentityBinding {
    const principal = owner?.provider && owner?.subject ? { provider: String(owner.provider), subject: String(owner.subject) } : null;
    const chosen = identityRegistry().resolveCreate({}, principal, { surface: "sdk", route: "workflow" });
    if (chosen.ownerBound) throw identityBindError(IDENTITY_NOT_BINDABLE);
    const binding = rootIdentityBinding(chosen.id);
    if (!binding || !identityRegistry().bindingOf(binding.identityId, binding.identityPin)) throw identityBindError(IDENTITY_BINDING_REQUIRED);
    return binding;
}

/** Create a workflow child: a draft by default; optionally published and started atomically. */
export async function createWorkflow(host: WorkflowHost, request: CreateWorkflowRequest)
    : Promise<StoredOperation<WorkflowDefinitionReceipt>> {
    requireOperationId(request.operationId);
    requireStorableYaml(request.yaml);
    // A spawned child always names its parent and the binding its parent's run recorded: missing data is never a root.
    if (request.spawn && (typeof request.parentSessionId !== "string" || !request.parentSessionId || !request.spawnBinding)) {
        throw new WorkflowStoreError("INVALID_REQUEST", "A spawned Workflow must name its parent Workflow and that parent's run binding. Nothing was created.");
    }
    // BC14: a parentless Workflow is a new independent root request; its identity is resolved here, at the boundary, before
    // anything is read or written. A child passes none (it inherits).
    const rootIdentity = request.parentSessionId ? null : workflowRootIdentity(request.owner ?? null);
    const structuralCompiled = compileWorkflow(request.yaml);
    // Keep fresh refusals ahead of receipt lookup and model parsing.
    requireWorkflowScripts(
        host,
        structuralCompiled.ir,
        request.start ? "start" : "save",
        request.systemStart
            ? { systemStart: request.systemStart, yamlSha256: structuralCompiled.yamlSha256, version: structuralCompiled.version }
            : undefined,
    );
    await requireWorkflowStepKinds(host, structuralCompiled.ir, request.parentSessionId ?? null, request.start ? "start" : "save");
    const requestedPublish = request.publish === true || Boolean(request.start);
    requirePublishable(structuralCompiled, requestedPublish);
    const startInputs = request.start ? request.start.inputs : null;
    if (request.start) validateRunInputs(structuralCompiled.ir, structuralCompiled.irSha256, request.start.inputs);
    const tombstone = await host.store.readDefinition(request.workflowSessionId);
    const decisionStart = request.start && workflowDecisionNodes(structuralCompiled.ir).length > 0;
    const deleted = tombstone?.state === "deleted";
    if (deleted && !decisionStart) throw new WorkflowStoreError("WORKFLOW_DELETED", "This workflow id was deleted and cannot be reused.");
    const explicitModels = request.start?.agentModels !== undefined && request.start?.agentModels !== null;
    const storedAgentModels = request.start?.agentModelsFromRunAgain === true;
    const requestedModels = request.start ? parseWorkflowAgentModels(request.start.agentModels, { stored: storedAgentModels }) : null;
    const modelRequest = decisionStart && request.start
        ? request.start.modelRequest ?? workflowDecisionModelRequestDigest(structuralCompiled.ir, {
            explicit: explicitModels, models: requestedModels,
        })
        : undefined;
    if (request.start) {
        request = { ...request, start: { ...request.start, agentModels: requestedModels, modelRequest } };
    }
    let requestSha256 = workflowCreateRequestSha256(request, structuralCompiled.yamlSha256, requestedPublish, startInputs);
    if (tombstone && modelRequest) {
        const prior = await readWorkflowCreateReceipt(host, request, structuralCompiled.yamlSha256, requestSha256);
        if (prior) {
            if (structuralCompiled.ir) requireAgentModelsForRevision(requestedModels, structuralCompiled.ir, "this Workflow");
            const pin = request.sessionPin;
            const expectedPinParent = request.spawn ? request.parentSessionId : pin?.ownerSessionId ?? null;
            if (pin ? pin.definitionId !== tombstone.sessionDefinitionId || pin.revision !== tombstone.sessionRevision
                || expectedPinParent !== tombstone.parentSessionId : tombstone.sessionDefinitionId !== null) {
                throw new WorkflowStoreError("WORKFLOW_EXISTS",
                    `Workflow ${request.workflowSessionId} was created by a different request; use another key for another workflow.`);
            }
            const receipt = parseDefinitionReceipt(prior);
            await dispatchWorkflowRun(host, receipt, request.systemStart
                ? {
                    policyActor: { kind: "manager_ensure", marker: request.systemStart.ref, sessionId: request.parentSessionId ?? undefined },
                    managerLifetimeId: request.systemStart.managerLifetimeId,
                }
                : undefined);
            return { receipt, replayed: true };
        }
    }
    if (deleted) throw new WorkflowStoreError("WORKFLOW_DELETED", "This workflow id was deleted and cannot be reused.");
    // A Workflow that exists already is a repeat, answered from what it made. The SDK's own Workflows start no script process.
    if (request.start && !tombstone && !request.systemStart) {
        await requireWorkflowSandboxScripts(host, structuralCompiled.ir, { id: request.parentSessionId, workflow: "child", kind: request.parentToolsSandboxKind });
    }

    const compiled = !request.start && tombstone === null
        ? await workflowSaveCompilation(structuralCompiled, host.decisionCapability)
        : structuralCompiled;
    const publish = requestedPublish && compiled.valid;
    const modelWhat = request.sessionPin
        ? `revision ${request.sessionPin.revision} of ${compiled.name ?? "this definition"}`
        : compiled.name ?? "this Workflow";
    const agentModels = request.start
        ? tombstone
            ? checkedStartAgentModels(requestedModels, compiled.ir, modelWhat, storedAgentModels)
            : await startAgentModels(host, requestedModels, compiled.ir, modelWhat, storedAgentModels)
        : null;
    if (request.start) request = { ...request, start: { ...request.start, agentModels } };
    const decisionProviderBindings = request.start
        ? await startDecisionProviderBindings(host, agentModels, compiled.ir) : null;
    // Built before anything is written: inputs or vars over their limits refuse the request without a claim.
    const admission = request.start
        ? liveAdmission(request.workflowSessionId, request.start.inputs, request.start.vars ?? null,
            agentModels, decisionProviderBindings, request.start.runId, request.systemStart ?? null) : null;
    // A definition published at creation pins its named agents first: one that cannot be resolved refuses the request
    // before anything is written.
    const definitionOwnerId = request.sessionPin?.ownerSessionId ?? request.parentSessionId ?? request.workflowSessionId;
    const agentPinsText = publish && compiled.valid && tombstone === null
        ? await publicationAgentPins(host, compiled.ir, definitionOwnerId) : null;
    const delegationOffers = request.start
        ? await workflowAgentOffers(host, compiled.ir, request.binding ?? null, definitionOwnerId) : {};
    if (request.start && request.binding?.agentStepTools === "selections") {
        requireWorkflowToolRequirements(compiled.ir, request.binding, compiled.name ?? "this Workflow", delegationOffers);
    }
    if (request.start && request.binding?.agentStepTools === "selections" && !request.binding.agentStepBindings) {
        const snapshots = Object.fromEntries(Object.entries(delegationOffers).flatMap(([id, offer]) =>
            offer.binding ? [[id, offer.binding]] : []));
        if (Object.keys(snapshots).length) request = { ...request, binding: { ...request.binding, agentStepBindings: snapshots } };
    }
    if (!modelRequest) requestSha256 = workflowCreateRequestSha256(request, compiled.yamlSha256, requestedPublish, startInputs);
    // The catalog check (review D4): a Workflow that exists already is a repeat of this request (answered from what it made)
    // or another request (refused by the store); only a new one is checked.
    if (!tombstone) {
        await startCatalogCheck(host, agentModels, compiled.ir, () => workflowSpendingOwner(host, { workflowSessionId: request.workflowSessionId,
            owner: request.owner ?? null, parentSessionId: request.parentSessionId }));
    }
    // One name and version, one definition, among the parent's Workflows (SEMVER_REUSED): checked inside the claim's
    // transaction, once the row is claimed, under a lock on (parent, name). Two creations at the same moment are serialized,
    // and the later one sees the earlier one's claim; a refusal rolls its own claim back, so it binds no row and no key and
    // the corrected request may use the same id. A replay (the row exists) claims nothing and is not checked.
    const parentId = request.parentSessionId;
    const versionGuard = request.refuseVersionReuse === true && tombstone === null && parentId && compiled.name && compiled.version
        ? { parentSessionId: parentId, workflowSessionId: request.workflowSessionId, name: compiled.name, semver: compiled.version,
            yamlSha256: compiled.yamlSha256, irSha256: compiled.irSha256, nothingSaved: "Nothing was saved." }
        : null;
    const creationConfig: Record<string, unknown> = {
        // The name, version and hashes are what a concurrent creation's version check reads until the definition is stored.
        workflow: { apiVersion: WORKFLOW_API_VERSION, fingerprint: WORKFLOW_CREATE_FINGERPRINT, requestSha256, operationId: request.operationId,
            ...(compiled.name ? { name: compiled.name } : {}), ...(compiled.version ? { version: compiled.version } : {}),
            yamlSha256: compiled.yamlSha256, ...(compiled.irSha256 ? { irSha256: compiled.irSha256 } : {}),
            // S2RT-F5: a session Start's pin is part of its creation's identity: a replay continues only with this pin.
            ...(request.sessionPin ? { sessionPin: { ownerSessionId: request.sessionPin.ownerSessionId,
                definitionId: request.sessionPin.definitionId, revision: request.sessionPin.revision } } : {}),
            ...(request.rerunPin ? { rerunPin: request.rerunPin } : {}) },
        ...(request.binding ? { workflowToolBinding: request.binding } : {}),
        ...(request.workspace ? { workflowWorkspace: request.workspace } : {}),
        ...(request.testBench ? { agentTest: { definitionId: request.testBench.definitionId, revision: request.testBench.revision,
            ...(request.testBench.expect ? { expect: request.testBench.expect } : {}) } } : {}),
    };
    const dispatchOptions = request.systemStart
        ? {
            policyActor: { kind: "manager_ensure" as const, marker: request.systemStart.ref, sessionId: request.parentSessionId ?? undefined },
            managerLifetimeId: request.systemStart.managerLifetimeId,
        }
        : undefined;
    if (request.systemStart) {
        // Control-row lock first, then manager session lock, then marked shell + run
        // commit in one single transaction inside store.createDefinition.
        const stored = await host.store.createDefinition({
            workflowSessionId: request.workflowSessionId,
            parentSessionId: request.parentSessionId,
            notifyParent: request.notifyParent !== false,
            yaml: request.yaml,
            compiled,
            actor: request.actor,
            operationId: request.operationId,
            requestSha256,
            publish,
            start: admission,
            title: `Workflow: ${compiled.name ?? "draft"}`,
            ...(request.start ? { delegatedTools: Object.values(delegationOffers).map(offer => offer.delegated) } : {}),
            ...(agentPinsText !== null ? { agentPinsText } : {}),
            ...(request.sessionPin ? { sessionPin: request.sessionPin } : {}),
            systemStart: { attestation: request.systemStart, creationConfig },
        });
        await dispatchWorkflowRun(host, stored.receipt, dispatchOptions);
        return stored;
    }
    // The session row is claimed exclusively: an existing row of any kind,
    // or one a concurrent creator inserts first, is never modified here.
    if (!host.catalog.createWorkflowSession) throw new WorkflowStoreError("WORKFLOW_UNAVAILABLE", "This session catalog cannot create Workflows.");
    const claimed = host.catalog.createWorkflowSession(request.workflowSessionId, {
        parentSessionId: request.parentSessionId,
        ...(request.spawn && request.spawnBinding ? { expectedParent: request.spawnBinding } : {}),
        ...(rootIdentity ? { identity: { identityId: rootIdentity.identityId, identityPin: rootIdentity.identityPin } } : {}),
        owner: request.owner ?? null,
        ...(request.binding?.toolsSandbox?.kind === "null" ? { toolsSandbox: { kind: "null" as const } } : {}),
        creationConfig,
        // Parent ToolsSandbox inheritance is now enforced atomically inside
        // PgSessionCatalog.createWorkflowSession ; no duplicate afterClaim
        // `to_regclass` + parent-binding queries on Worker child Workflows.
        ...(versionGuard || (request.childBudget && parentId) || (request.testBench && parentId) ? { afterClaim: async (client: PoolClient) => {
            // S2RT-F6: a test bench is made only while its session is live and its definition is not deleted, under their locks.
            if (request.testBench && parentId) {
                await requireBenchLiveLocked(client, host.store.sessionDefinitions.schema, { ownerSessionId: parentId, definitionId: request.testBench.definitionId });
            }
            if (request.childBudget && parentId) await host.store.sessionDefinitions.requireChildBudgetLocked(client, parentId, request.workflowSessionId, request.childBudget.max);
            if (versionGuard) await host.store.requireVersionFreeLocked(client, versionGuard);
        } } : {}),
        // The bench's definition is its creation config's agentTest; service_of (a session's uuid) names no session here, and an
        // imported definition's id ('imported-…') is not a uuid (e26fbc12 run).
        ...(request.testBench ? { service: { kind: WORKFLOW_TEST_BENCH_KIND, of: null } } : {}),
    });
    // A spawn's refusals by the catalog (its parent was deleted, or is not the binding its run recorded) are definite: the
    // spawn state records them; they are never retried as transient.
    const claim = request.spawn ? await claimed.catch(error => {
        const code = (error as { code?: unknown })?.code;
        if (code === PARENT_DELETED || code === SPAWN_IDENTITY_MISMATCH || code === "IDENTITY_SESSION_DENIED") {
            throw new WorkflowStoreError(code === PARENT_DELETED ? PARENT_DELETED : SPAWN_IDENTITY_MISMATCH,
                error instanceof Error ? error.message : String(error));
        }
        throw error;
    }) : await claimed;
    if (request.spawn && request.spawnBinding) await requireSpawnedRow(host, request.workflowSessionId, request.parentSessionId!, request.spawnBinding);
    if (!claim.created) {
        // Only a retry of this exact creation (interrupted before its
        // definition or receipt) may continue on an existing row.
        const [row, creation] = await Promise.all([
            host.catalog.getSession(request.workflowSessionId),
            host.catalog.getSessionCreationConfig?.(request.workflowSessionId) ?? null,
        ]);
        const marker = creation?.workflow;
        if ((!row || row.deletedAt) && (request.start?.rerun || request.rerunPin)) {
            throw new WorkflowStoreError("WORKFLOW_DELETED",
                "The Workflow for this key was deleted before it started. Use a new key or operationId for another attempt.");
        }
        if (!row || row.deletedAt || row.sessionKind !== "workflow" || (row.parentSessionId ?? null) !== request.parentSessionId
            || !isJsonObject(marker)) {
            throw new WorkflowStoreError("SESSION_EXISTS",
                `Session ${request.workflowSessionId} already exists and is not this parent's Workflow; nothing was changed.`);
        }
        // Compare with the fingerprint the claim recorded; what it did not
        // cover (the owner, the first grant) must match the stored row.
        const grantMatches = sameGrant(creation?.workflowToolBinding, request.binding);
        // A creation that named no owner took its parent's (the claim inherits it): its replay is compared with that owner.
        const inherited = !request.owner && request.parentSessionId ? (await host.catalog.getSession(request.parentSessionId))?.owner ?? null : null;
        const ownerMatches = sameOwner(row.owner, request.owner ?? inherited);
        if (marker.fingerprint !== WORKFLOW_CREATE_FINGERPRINT) {
            throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", `Workflow ${request.workflowSessionId} has a creation record this build cannot read.`);
        }
        let sameRequest = marker.requestSha256 === requestSha256 && marker.operationId === request.operationId && grantMatches && ownerMatches;
        // S2RT-F5: a claim that recorded a session pin continues only with that pin (a claim of an earlier build records none).
        if (sameRequest && isJsonObject(marker.sessionPin) && (!request.sessionPin || marker.sessionPin.definitionId !== request.sessionPin.definitionId
            || marker.sessionPin.revision !== request.sessionPin.revision)) {
            sameRequest = false;
        }
        if (!sameRequest) {
            throw new WorkflowStoreError("WORKFLOW_EXISTS",
                `Workflow ${request.workflowSessionId} was created by a different request; use another key for another workflow.`);
        }
        // RLR-F6: a test bench's test (its definition, revision and expected end) is part of what was asked: a replay that
        // names another is another request, refused before anything else is made (no new run; the stored test is unchanged).
        if (!sameTestBench(creation?.agentTest, request.testBench)) {
            throw new WorkflowStoreError("WORKFLOW_EXISTS", `Test ${request.workflowSessionId} was started by a different request (another revision or `
                + "expect) under this operation; nothing was tested. Start another test for another expectation.");
        }
    }
    let stored;
    try {
        stored = await host.store.createDefinition({
            workflowSessionId: request.workflowSessionId,
            parentSessionId: request.parentSessionId,
            notifyParent: request.notifyParent !== false,
            yaml: request.yaml,
            compiled,
            actor: request.actor,
            operationId: request.operationId,
            requestSha256,
            publish,
            start: admission,
            title: `Workflow: ${compiled.name ?? "draft"}`,
            ...(request.start ? { delegatedTools: Object.values(delegationOffers).map(offer => offer.delegated) } : {}),
            ...(agentPinsText !== null ? { agentPinsText } : {}),
            // Review SDK3-F3: a resumed claim (this request found its row) was not checked when it was made, or was made by an
            // earlier build that records no version: its definition is checked when it is stored.
            ...(versionGuard && !claim.created ? { versionGuard: { ...versionGuard, nothingSaved: "Nothing was saved: the claim stays without a definition." } } : {}),
            ...(request.sessionPin ? { sessionPin: request.sessionPin } : {}),
            ...(request.spawn ? { spawn: request.spawn } : {}),
            ...(request.start?.rerun ? { rerun: request.start.rerun } : {}),
        });
    } catch (error) {
        // RR-4 (S5): a refused admission rolled back; this request's claim shell is removed in a transaction of its own, and
        // only while it is still bare (an admitted Workflow of a concurrent delivery, or another request's claim, is kept). A
        // re-run Start removes it after any refusal, whether it made the claim or resumed one; other creations after the
        // refusals that end their request. An error that is not a refusal (or a lost cleanup) leaves it to the retry or the Sweeper.
        const rerunStart = Boolean(request.start?.rerun || request.rerunPin);
        if (error instanceof WorkflowStoreError
            && (rerunStart || (claim.created && (error.code === "RUN_ENDED" || error.code.startsWith("RERUN_"))))) {
            try {
                await host.store.softDeleteRefusedClaimShell({ workflowSessionId: request.workflowSessionId, operationId: request.operationId, requestSha256 });
            } catch {
                // The refusal is the answer; a shell this could not remove is collected by the Sweeper after its grace period.
            }
        }
        throw error;
    }
    await dispatchWorkflowRun(host, stored.receipt);
    return stored;
}

export type WorkflowCommand =
    | { operation: "replace_definition"; yaml: string; expectedRevision: number }
    | { operation: "publish"; expectedRevision: number; definitionHash: string }
    | { operation: "publish_and_start"; expectedRevision: number; definitionHash: string; inputs: JsonValue; vars?: { [key: string]: JsonValue }; notifyParent?: boolean;
        /** OF7-R3: agent node models chosen at start (agent-models.ts), as given; checked like every start's. */
        agentModels?: unknown; decisionModels?: unknown }
    | { operation: "start"; definitionHash: string; inputs: JsonValue; vars?: { [key: string]: JsonValue }; notifyParent?: boolean;
        agentModels?: unknown; decisionModels?: unknown };

/** Parse both public aliases once, retaining an explicit empty map as request intent. */
function requestedWorkflowModels(request: { agentModels?: unknown; decisionModels?: unknown }): {
    models: WorkflowAgentModels | null; explicit: boolean;
} {
    const hasAgent = request.agentModels !== undefined && request.agentModels !== null;
    const hasDecision = request.decisionModels !== undefined && request.decisionModels !== null;
    return {
        models: mergeWorkflowAgentModels(parseWorkflowAgentModels(request.agentModels), parseWorkflowDecisionModels(request.decisionModels)),
        explicit: hasAgent || hasDecision,
    };
}

/**
 * Whether a live start tells the parent the run's result (batch 7, n-1): unless the start says false, a live start turns
 * the workflow's parent notification on (a draft spawned with it off included). Part of the request's digest only when
 * false, so a start without it keeps the digest earlier builds recorded for it.
 */
function notifyDigestPart(notifyParent: boolean | undefined): { notifyParent?: false } {
    return notifyParent === false ? { notifyParent: false } : {};
}

/** Apply one typed definition-lifecycle command with idempotency by operation id. */
export async function applyWorkflowUpdate(
    host: WorkflowHost,
    workflowSessionId: string,
    command: WorkflowCommand,
    context: { actor: WorkflowActor; operationId: string; refuseVersionReuse?: boolean },
): Promise<StoredOperation<WorkflowDefinitionReceipt>> {
    requireOperationId(context.operationId);
    let stored: StoredOperation<WorkflowDefinitionReceipt>;
    let modelRequest: string | undefined;
    if (command.operation === "replace_definition") {
        requireStorableYaml(command.yaml);
        const structuralCompiled = compileWorkflow(command.yaml);
        requireWorkflowScripts(host, structuralCompiled.ir, "save");
        await requireWorkflowStepKinds(host, structuralCompiled.ir, workflowSessionId, "save");
        const compiled = await workflowSaveCompilation(structuralCompiled, host.decisionCapability);
        stored = await host.store.replaceDraft({
            workflowSessionId, expectedRevision: command.expectedRevision, yaml: command.yaml, compiled,
            declaredSemver: compiled.version ?? declaredSemver(command.yaml), actor: context.actor, operationId: context.operationId,
            requestSha256: jsonSha256({ kind: "replace_definition", yamlSha256: compiled.yamlSha256, expectedRevision: command.expectedRevision }),
            title: `Workflow: ${compiled.name ?? "draft"}`,
            ...(context.refuseVersionReuse === true ? { refuseVersionReuse: true } : {}),
        });
        return stored;
    }
    if (command.operation === "publish" || command.operation === "publish_and_start") {
        // The operation decides whether a run starts; any JSON input, null included, is a value.
        const startInputs: { value: JsonValue } | null = command.operation === "publish_and_start" ? { value: command.inputs } : null;
        const revision = await host.store.readRevision(workflowSessionId, command.expectedRevision);
        const revisionIr = revision?.valid && revision.irSha256
            ? await host.store.readRevisionIr(workflowSessionId, command.expectedRevision, revision.irSha256) : null;
        requireWorkflowScripts(host, revisionIr, startInputs ? "start" : "save");
        await requireWorkflowStepKinds(host, revisionIr, workflowSessionId, startInputs ? "start" : "save");
        let requestedModels: WorkflowAgentModels | null = null;
        if (command.operation === "publish_and_start") {
            validateRunInputs(revisionIr, revision?.irSha256 ?? null, command.inputs);
            const requested = requestedWorkflowModels(command);
            requestedModels = requested.models;
            // Validate the request before any admission check runs.
            workflowRunPayloadTexts(command.inputs, command.vars);
            modelRequest = workflowDecisionModelRequestDigest(revisionIr, { explicit: requested.explicit, models: requestedModels });
        }
        const publishSha256 = jsonSha256({ kind: command.operation, expectedRevision: command.expectedRevision, definitionHash: command.definitionHash,
            ...(startInputs ? { inputs: canonicalJson(startInputs.value) } : {}),
            ...(command.operation === "publish_and_start" ? { ...varsDigestPart(command.vars), ...notifyDigestPart(command.notifyParent),
                ...modelRequestDigestPart(requestedModels, modelRequest) } : {}) });
        // Include plain publish (including a deleted Workflow) and requests naming a different/missing revision.
        const prior = await host.store.readOperationReceipt(workflowSessionId, context.operationId, command.operation, publishSha256);
        if (prior && (modelRequest || !startInputs)) {
            if (startInputs && revisionIr) requireAgentModelsForRevision(requestedModels, revisionIr, `revision ${command.expectedRevision}`);
            const receipt = parseDefinitionReceipt(prior);
            await dispatchWorkflowRun(host, receipt);
            return { receipt, replayed: true };
        }

        // Publication rechecks the saved structural IR against the current Decision catalog. An unavailable default
        // refuses publication without mutating the draft revision.
        const definition = revisionIr ? await host.store.readDefinition(workflowSessionId) : null;
        if (definition?.state === "deleted") {
            throw new WorkflowStoreError("WORKFLOW_DELETED", `Workflow session ${workflowSessionId} was deleted or does not exist.`);
        }
        // Check revision-specific choice shape after matching a prior receipt.
        if (startInputs && revisionIr) requireAgentModelsForRevision(requestedModels, revisionIr, `revision ${command.expectedRevision}`);
        if (prior) {
            const receipt = parseDefinitionReceipt(prior);
            await dispatchWorkflowRun(host, receipt);
            return { receipt, replayed: true };
        }
        if (revision && revisionIr && revision.irSha256) {
            const decisionDiagnostics = await workflowDecisionPublishDiagnostics(revisionIr, host.decisionCapability);
            if (decisionDiagnostics.length) {
                const diagnostics = [...(revision.diagnostics ?? []), ...decisionDiagnostics];
                const decision = decisionDiagnostics[0];
                throw new WorkflowStoreError(decision.code,
                    `${decision.message} Nothing was published${command.operation === "publish_and_start" ? " or started" : ""}.`,
                    { revision: revision.revision, diagnostics: diagnosticsJson(diagnostics) });
            }
        }
        if (startInputs) await requireWorkflowSandboxScripts(host, revisionIr, { id: workflowSessionId, workflow: "own", kind: definition?.toolsSandboxKind });
        // OF7-R3: a publish_and_start's agent models, against exactly the revision it publishes and the owning session's catalog.
        const agentModels = command.operation === "publish_and_start"
            ? await startAgentModels(host, requestedModels, revisionIr, `revision ${command.expectedRevision}`) : null;
        const agentPinsText = revisionIr && definition?.state === "draft"
            ? await publicationAgentPins(host, revisionIr, definition.parentSessionId ?? workflowSessionId) : null;
        if (agentModels) await startCatalogCheck(host, agentModels, revisionIr, () => workflowSpendingOwner(host, { workflowSessionId }));
        const decisionProviderBindings = startInputs
            ? await startDecisionProviderBindings(host, agentModels, revisionIr) : null;
        stored = await host.store.publish({
            workflowSessionId, expectedRevision: command.expectedRevision, definitionHash: command.definitionHash,
            operationId: context.operationId,
            requestSha256: publishSha256,
            start: startInputs ? liveAdmission(workflowSessionId, startInputs.value, command.operation === "publish_and_start" ? command.vars ?? null : null,
                agentModels, decisionProviderBindings) : null,
            ...(command.operation === "publish_and_start" ? { notifyParent: command.notifyParent !== false } : {}),
            ...(agentPinsText !== null ? { agentPinsText } : {}),
        });
    } else {
        const definition = await host.store.readDefinition(workflowSessionId);
        let publishedIr: WorkflowIR | null = null;
        // Deleting the child leaves the exact published revision and its receipt intact.
        if (definition?.publishedRevision != null && definition.publishedIrSha256) {
            publishedIr = await host.store.readRevisionIr(workflowSessionId, definition.publishedRevision, definition.publishedIrSha256);
        }
        if (definition?.state !== "deleted" && definition?.publishedIrSha256) {
            validateRunInputs(publishedIr, definition.publishedIrSha256, command.inputs);
            requireWorkflowScripts(host, publishedIr, "start");
            await requireWorkflowStepKinds(host, publishedIr, workflowSessionId, "start");
        }
        const hasDecision = workflowDecisionNodes(publishedIr).length > 0;
        const deleted = definition?.state === "deleted";
        const refuseDeleted = () => new WorkflowStoreError("WORKFLOW_DELETED", `Workflow session ${workflowSessionId} was deleted or does not exist.`);
        if (deleted && !hasDecision) throw refuseDeleted();
        const requested = requestedWorkflowModels(command);
        const requestedModels = requested.models;
        modelRequest = workflowDecisionModelRequestDigest(publishedIr, { explicit: requested.explicit, models: requestedModels });
        const startSha256 = jsonSha256({ kind: "start", definitionHash: command.definitionHash, inputs: canonicalJson(command.inputs),
            ...varsDigestPart(command.vars), ...notifyDigestPart(command.notifyParent),
            ...modelRequestDigestPart(requestedModels, modelRequest) });
        const prior = await host.store.readOperationReceipt(workflowSessionId, context.operationId, "start", startSha256);
        if (prior) {
            if (publishedIr) requireAgentModelsForRevision(requestedModels, publishedIr, `revision ${definition?.publishedRevision}`);
            const receipt = parseDefinitionReceipt(prior);
            await dispatchWorkflowRun(host, receipt);
            return { receipt, replayed: true };
        }
        if (deleted) throw refuseDeleted();
        await requireWorkflowSandboxScripts(host, publishedIr, { id: workflowSessionId, workflow: "own", kind: definition?.toolsSandboxKind });
        // OF7-R3: a start's agent models, against exactly the published revision and the owning session's catalog.
        const agentModels = await startAgentModels(host, requestedModels, publishedIr,
            `revision ${definition?.publishedRevision ?? "(none published)"}`);
        if (agentModels) await startCatalogCheck(host, agentModels, publishedIr, () => workflowSpendingOwner(host, { workflowSessionId }));
        const decisionProviderBindings = await startDecisionProviderBindings(host, agentModels, publishedIr);
        stored = await host.store.startLive({
            workflowSessionId, definitionHash: command.definitionHash, operationId: context.operationId,
            requestSha256: startSha256,
            start: liveAdmission(workflowSessionId, command.inputs, command.vars ?? null,
                agentModels, decisionProviderBindings),
            notifyParent: command.notifyParent !== false,
        });
    }
    await dispatchWorkflowRun(host, stored.receipt);
    return stored;
}

export type WorkflowRunCommand =
    | { operation: "set_vars"; runId: string | null; set: { [key: string]: JsonValue }; delete: string[]; expectedKvRevision: number }
    | { operation: "pause" | "resume" | "cancel"; runId: string | null; reason: string | null }
    /** A graceful stop: graceSeconds null is the default grace. */
    | { operation: "stop"; runId: string | null; reason: string | null; graceSeconds: number | null };

/** The grace a stop gives a run's admitted work to settle when the request names none (design D03; at most WORKFLOW_STOP_MAX_GRACE_SECONDS). */
export const WORKFLOW_STOP_DEFAULT_GRACE_SECONDS = 60;

/** A paused visit can change its call, not its input, routes, deadlines, agent identity or the completed prefix. */
function compatibleRevision(ir: WorkflowIR, stateId: string): string {
    const copy = structuredClone(ir);
    const step = copy.nodes[stateId];
    if (step?.type === "script") step.source = "";
    if (step?.type === "agent" && "prompt" in step.invoke) step.invoke.prompt = "";
    copy.version = "";
    return canonicalJson(copy);
}

export interface ReadmitCommand {
    operationId: string;
    pauseId: string;
    runId: string | null;
    reason: string;
    revision?: number;
    needsOwner?: boolean;
}

/** A portal command records consent. Only the coordinating session's worker may supply the new grant. */
export async function readmitWorkflow(host: WorkflowHost, workflowId: string, command: ReadmitCommand, actor: WorkflowActor,
    portalRequestId?: string): Promise<{ [key: string]: JsonValue }> {
    requireOperationId(command.operationId);
    const run = await commandRun(host, workflowId, command.runId);
    const marker = await readSystemMarkerOfRun(host.store, run);
    if (marker) assertSystemWorkflowPolicy({ marker, operation: "readmit", actor: policyActorFromWorkflowActor(actor) });
    const requestHash = jsonSha256({ actor, command, portalRequestId: portalRequestId ?? null });
    const receipt = await host.store.readOperationReceipt(workflowId, command.operationId, "readmit", requestHash);
    const definition = await host.store.readDefinition(workflowId);
    const creation = await host.catalog.getSessionCreationConfig?.(workflowId);
    const prior = readWorkflowToolBinding(creation?.workflowReadmissionBinding ?? creation?.workflowToolBinding);
    if (!prior || !definition?.parentSessionId || prior.parentSessionId !== definition.parentSessionId || prior.inMemory) {
        throw new WorkflowStoreError("FORBIDDEN", "This Workflow has no durable parent grant to refresh.");
    }
    const owner = prior.owner;
    let coordinator = prior.parentSessionId;
    const seen = new Set<string>();
    for (;;) {
        const session = await host.catalog.getSession(coordinator);
        if (seen.has(coordinator) || !session || session.deletedAt || session.isSystem || ["completed", "cancelled", "failed"].includes(session.state ?? "")
            || session.owner?.provider !== owner.provider || session.owner?.subject !== owner.subject) {
            throw new WorkflowStoreError("FORBIDDEN", "The original coordinating session is unavailable or its owner changed.");
        }
        if (session.sessionKind !== "workflow") break;
        seen.add(coordinator);
        if (!session.parentSessionId) throw new WorkflowStoreError("FORBIDDEN", "This Workflow has no coordinator.");
        coordinator = session.parentSessionId;
    }
    if (actor.kind === "system" || (actor.kind === "user" ? actor.provider !== owner.provider || actor.subject !== owner.subject
        : actor.sessionId !== coordinator)) throw new WorkflowStoreError("FORBIDDEN", "Only the owner or coordinator may readmit this run.");
    const wakeOwnerRequest = async () => {
        const result = await workflowParentNotifier(host.duroxideClient)(coordinator,
            "The owner requested Workflow readmission. Check the run before reporting its status.",
            { kind: "system", display: "workflow readmission" }, `workflow-readmit:${command.pauseId}:${sha256Hex(command.operationId)}`);
        if (!result.delivered) throw new WorkflowStoreError("WORKFLOW_PARENT_CONTEXT_UNAVAILABLE", "The coordinator cannot process this request now.");
    };
    if (isJsonObject(receipt)) {
        if (receipt.pending && isJsonObject(run.toolPause?.ownerRequest)
            && run.toolPause.ownerRequest.operationId === command.operationId) await wakeOwnerRequest();
        if (receipt.status === "running" && run.status === "running") await wakeRun(host, run, "readmit");
        return { ...receipt, replayed: true };
    }
    const pause = run.toolPause;
    if (run.mode !== "live" || run.stop || run.status !== "paused" || !pause || pause.pauseId !== command.pauseId
        || typeof pause.stateId !== "string") throw new WorkflowStoreError("RUN_NOT_PAUSED", "This tool pause is no longer active.");
    // TLA+: docs/formal/workflow/orchestration/WfToolReadmission.tla Approve, Probe
    const approval = host.ownerConfirmation;
    const approved = actor.kind === "user" || (approval?.pauseId === command.pauseId
        && approval.provider === owner.provider && approval.subject === owner.subject);
    if (pause.reason === "needs_owner" && (!approved || command.needsOwner)) {
        throw new WorkflowStoreError("FORBIDDEN", `Ask the owner to reply "approve readmit ${command.pauseId}" or use the portal.`);
    }
    const request = actor.kind === "user" && !portalRequestId;
    if (pause.reason === "needs_owner" && command.revision !== undefined && pause.revision !== command.revision) {
        throw new WorkflowStoreError("REVISION_CONFLICT", "The proposed revision does not match this approval.");
    }
    if (!request && isJsonObject(pause.ownerRequest) && pause.ownerRequest.operationId !== portalRequestId) {
        throw new WorkflowStoreError("OPERATION_CONFLICT", "A different owner request is pending for this pause.");
    }
    const original = await host.store.readRevisionIr(workflowId, run.revision, run.irSha256);
    let revision: { number: number; yaml: string; compiled: WorkflowCompileResult } | undefined;
    const target = command.revision ?? pause.revision;
    if (target != null) {
        if (typeof target !== "number" || !definition.sessionDefinitionId || !Number.isSafeInteger(target) || target <= (definition.sessionRevision ?? 0)) {
            throw new WorkflowStoreError("REVISION_CONFLICT", "Choose a newer revision of the same session definition.");
        }
        const saved = await host.store.sessionDefinitions.readRevision(definition.sessionDefinitionId, target);
        if (!saved?.valid || saved.package) throw new WorkflowStoreError("DEFINITION_INVALID", "Choose a valid, editable revision.");
        const compiled = compileWorkflow(saved.yaml);
        if (!compiled.valid || !compiled.ir || compiled.yamlSha256 !== saved.yamlSha256
            || compatibleRevision(original, pause.stateId) !== compatibleRevision(compiled.ir, pause.stateId)) {
            throw new WorkflowStoreError("REVISION_CONFLICT", "Only the paused step's script or inline prompt and the version label can change.");
        }
        revision = { number: target, yaml: saved.yaml, compiled };
    }
    const ir = revision?.compiled.ir ?? original;
    // The host of a request can be a portal, which need not know. The Worker that applies it asks again.
    if (!command.needsOwner) {
        await requireWorkflowSandboxScripts(host, ir, { id: workflowId, workflow: "own", kind: definition.toolsSandboxKind }, { paused: request ? "asks" : "goes on" });
    }
    let fresh: WorkflowToolBinding | undefined;
    let parentGrant: WorkflowToolBinding | undefined;
    if (!request && !command.needsOwner) {
        if (!host.captureReadmission) throw new WorkflowStoreError("WORKFLOW_PARENT_CONTEXT_UNAVAILABLE", "The parent tool catalog is not available.");
        const captured = await host.captureReadmission();
        if (captured.parentSessionId !== coordinator || captured.owner.provider !== owner.provider || captured.owner.subject !== owner.subject
            || captured.config.boundAgentPackageId !== prior.config.boundAgentPackageId || captured.config.boundAgentName !== prior.config.boundAgentName
            || captured.config.boundAgentSource !== prior.config.boundAgentSource || captured.inMemory
            || canonicalJson(captured.config.workspace ?? null) !== canonicalJson(prior.config.workspace ?? null)
            || canonicalJson(captured.config.workspaceDefaults ?? null) !== canonicalJson(prior.config.workspaceDefaults ?? null)) {
            throw new WorkflowStoreError("FORBIDDEN", "The owner, agent or workspace does not match Start.");
        }
        requireWorkflowScripts(host, ir, "start");
        validateRunInputs(ir, revision?.compiled.irSha256 ?? run.irSha256, run.inputs);
        const stored = readStoredAgentModels(run.agentModels);
        if ("error" in stored) throw new WorkflowStoreError("AGENT_MODELS_INVALID", stored.error);
        const models = await startAgentModels(host, stored.models, ir, "the paused revision", true);
        await startCatalogCheck(host, models, ir, async () => owner);
        const providers = await startDecisionProviderBindings(host, models, ir);
        if (workflowDecisionProviderBindingsText(providers) !== (run.decisionProviderBindings ?? null)
            || await publicationAgentPins(host, ir, coordinator) !== (definition.publishedAgentPins ? canonicalJson(definition.publishedAgentPins) : null)) {
            throw new WorkflowStoreError("REVISION_CONFLICT", "An agent or Decision pin changed.");
        }
        if ((await host.readPackagePins?.(workflowId))?.some(pin => pin.state === "unavailable")) {
            throw new WorkflowStoreError("WORKFLOW_TOOLS_UNAVAILABLE", "A pinned package is unavailable.");
        }
        fresh = { ...captured, parentSessionId: prior.parentSessionId, agentStepTools: "selections" };
        if (coordinator !== prior.parentSessionId) {
            // TLA+: docs/formal/workflow/orchestration/WfToolReadmission.tla Probe
            const parent = await host.catalog.getSessionCreationConfig?.(prior.parentSessionId);
            const held = readWorkflowToolBinding(parent?.workflowReadmissionBinding ?? parent?.workflowToolBinding);
            if (!held || held.inMemory || held.owner.provider !== owner.provider || held.owner.subject !== owner.subject) {
                throw new WorkflowStoreError("FORBIDDEN", "The parent Workflow grant is unavailable.");
            }
            parentGrant = held;
            // Inherit exactly as at spawn, refreshing only contracts still offered by the same provider.
            fresh = workflowChildBinding(held, prior.parentSessionId);
            fresh.agentStepTools = "selections";
            fresh.excludedTools = [...new Set([...held.excludedTools, ...captured.excludedTools])];
            const excluded = new Set(fresh.excludedTools);
            fresh.tools = captured.tools.filter(tool => !workflowToolAliases(tool).some(name => excluded.has(name))
                && held.tools.some(old => old.name === tool.name && old.namespacedName === tool.namespacedName
                    && old.mcpServerName === tool.mcpServerName && old.mcpToolName === tool.mcpToolName
                    && held.toolSources?.[old.name] === captured.toolSources?.[tool.name]));
            for (const [source, digest] of Object.entries(held.sourceRevisions)) {
                if (!source.startsWith("static:") && captured.sourceRevisions[source] !== digest) {
                    throw new WorkflowStoreError("WORKFLOW_TOOLS_UNAVAILABLE", "The parent Workflow package pin is unavailable.");
                }
            }
        }
        if (prior.workspace) fresh.workspace = prior.workspace;
        const offers = await workflowAgentOffers(host, ir, fresh, coordinator);
        requireWorkflowToolRequirements(ir, fresh, ir.name, offers);
        fresh.agentStepBindings = Object.fromEntries(Object.entries(offers).flatMap(([id, offer]) => offer.binding ? [[id, offer.binding]] : []));
        for (const [id, grant] of Object.entries({ ...prior.agentStepBindings, "": prior })) {
            const next = id ? fresh.agentStepBindings[id] : fresh;
            for (const [source, digest] of Object.entries(grant.sourceRevisions)) {
                if (!source.startsWith("static:") && next?.sourceRevisions[source] !== digest) {
                    throw new WorkflowStoreError("WORKFLOW_TOOLS_UNAVAILABLE", "Readmission cannot replace a pinned package.");
                }
            }
        }
    }
    const applied = await host.store.applyToolReadmission({ workflowId, runId: run.runId, pauseId: command.pauseId, actor, coordinator,
        reason: command.reason, operationId: command.operationId, requestHash, prior, fresh, parentGrant, revision, approved, portalRequestId,
        action: request ? "request" : command.needsOwner ? "escalate" : "readmit" });
    if (request) await wakeOwnerRequest();
    else await wakeRun(host, run, "readmit");
    return applied;
}

export async function processOwnerReadmission(host: WorkflowHost, sessionId: string, messageId: string): Promise<void> {
    const match = /^workflow-readmit:(nx-[a-f0-9]{40}):([a-f0-9]{64})$/.exec(messageId);
    if (!match) return;
    const node = await host.store.readNodeExecution(match[1]);
    const run = node && await host.store.readRun(node.runId);
    const request = run?.toolPause?.ownerRequest;
    if (!run || run.toolPause?.pauseId !== match[1] || !isJsonObject(request) || request.coordinator !== sessionId
        || typeof request.operationId !== "string" || sha256Hex(request.operationId) !== match[2] || typeof request.reason !== "string") return;
    const owner = (await host.catalog.getSession(sessionId))?.owner;
    if (!owner) throw new WorkflowStoreError("FORBIDDEN", "The coordinator no longer has an owner.");
    await readmitWorkflow(host, run.workflowSessionId, { operationId: `apply-${match[2]}`, pauseId: match[1], runId: run.runId,
        reason: request.reason, ...(typeof request.revision === "number" ? { revision: request.revision } : {}) },
    { kind: "user", provider: owner.provider, subject: owner.subject }, request.operationId);
}

/** The run a run command targets: the named run of this workflow, or its live run. */
async function commandRun(host: Pick<WorkflowHost, "store">, workflowSessionId: string, runId: string | null): Promise<WorkflowRunRow> {
    const runs = await host.store.listRuns(workflowSessionId);
    const run = runId ? runs.find(item => item.runId === runId) : runs.find(item => item.mode === "live");
    if (!run) throw new WorkflowStoreError("RUN_NOT_FOUND", runId ? `Run ${runId} is not a run of this workflow.` : "This workflow has no live run.");
    return run;
}

/**
 * Apply one run command with idempotency by operation id:
 * - set_vars: one atomic set/delete batch on the run's open KV at the
 *   expected revision (null is a value; deletion is explicit);
 * - pause / resume: stop or restart admitting node executions (admitted work
 *   finishes; a cancel, a deletion and KV updates still apply while paused).
 *   A resume in a sandbox needs a sure answer that it runs the scripts;
 * - cancel: send the run's controller its cancel command. The receipt says
 *   the command was accepted, not that the run has ended: the first
 *   run-ending transaction decides, and read_workflow shows the result;
 * - stop: a graceful
 *   stop. The store records it once, with its deadline
 *   (the store's clock plus the grace), for an active run
 *   (store.requestRunStop): the run admits no new state, its
 *   admitted work may settle until the deadline, and then its controller
 *   ends it stopped, cancelling what is still pending. The controller is
 *   told at once (a hint; its backstop collection finds the stop too). The
 *   receipt says the stop was accepted, not that the run has ended.
 */
export async function controlWorkflowRun(
    host: Pick<WorkflowHost, "store" | "duroxideClient" | "sandboxScripts">,
    workflowSessionId: string,
    command: WorkflowRunCommand,
    /** `aboveParent`: the agent caller is a session above the Workflow's parent (I2); its default cancel reason says so. */
    context: { actor: WorkflowActor; operationId: string; aboveParent?: boolean },
): Promise<StoredOperation<WorkflowRunCommandReceipt>> {
    requireOperationId(context.operationId);
    const run = await commandRun(host, workflowSessionId, command.runId);
    const marker = await readSystemMarkerOfRun(host.store, run);
    if (marker) {
        assertSystemWorkflowPolicy({
            marker,
            operation: command.operation,
            actor: policyActorFromWorkflowActor(context.actor),
        });
    }
    if (command.operation === "set_vars") {
        for (const key of [...Object.keys(command.set), ...command.delete]) {
            if (!isKvKey(key)) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "KV keys are 1-128 characters of valid text.");
        }
        if (new Set(command.delete).size !== command.delete.length || command.delete.some(key => Object.hasOwn(command.set, key))) {
            throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "delete must list distinct keys that set does not also name.");
        }
        return host.store.setRunVars({
            workflowSessionId, runId: run.runId, set: command.set, delete: command.delete, expectedRevision: command.expectedKvRevision,
            operationId: context.operationId, actor: context.actor,
            requestSha256: jsonSha256({ kind: "set_vars", runId: run.runId, set: canonicalJson(command.set), delete: [...command.delete].sort(),
                expectedRevision: command.expectedKvRevision }),
        });
    }
    if (command.operation === "stop") {
        const graceSeconds = command.graceSeconds ?? WORKFLOW_STOP_DEFAULT_GRACE_SECONDS;
        const stored = await host.store.requestRunStop({
            workflowSessionId, runId: run.runId, operationId: context.operationId, actor: context.actor, reason: command.reason, graceSeconds,
            requestSha256: jsonSha256({ kind: "stop", runId: run.runId, reason: command.reason, graceSeconds }),
        });
        // The stop is stored first, so a repeat of the request sends this hint again; a wake changes nothing by itself.
        if (ACTIVE_RUN_STATUSES.includes(stored.run.status)) {
            await host.duroxideClient.enqueueEvent(stored.run.controllerInstanceId, WORKFLOW_COMMAND_QUEUE,
                JSON.stringify({ type: "workflow-wake", runId: stored.run.runId, reason: "stop" }));
        }
        return { receipt: stored.receipt, replayed: stored.replayed };
    }
    const requestSha256 = jsonSha256({ kind: command.operation, runId: run.runId, reason: command.reason });
    if (command.operation === "cancel") {
        // Without a reason, the run's end names who cancelled it: its parent agent, a session above the parent (I2), a person
        // (updateWorkflow, R26), or an operator's own client (a management client without a principal). Chosen after the
        // request hash, so a retry of the same operation is a replay whoever cancelled.
        const reason = command.reason ?? (context.actor.kind === "agent"
            ? (context.aboveParent ? "Cancelled by a session above it" : "Cancelled by its parent")
            : context.actor.kind === "user" ? "Cancelled by a person" : "Cancelled by an operator");
        const requestedBy = context.actor.kind === "agent" ? context.actor.sessionId : null;
        const stored = await host.store.recordRunCancelRequest({ workflowSessionId, runId: run.runId, operationId: context.operationId, requestSha256,
            reason, requestedBy, actor: context.actor });
        // S7-DX2: the store ended a begun run as it accepted the cancel. Its controller is told at once (a repeat tells it
        // again): the command, as before, which it applies to the ended run (its post-end work) when it reads it; if this
        // message is late or lost, its next store call finds the run ended and does the same.
        if (ACTIVE_RUN_STATUSES.includes(stored.run.status) || commandEndOf(stored.run)?.operationId === context.operationId) {
            await host.duroxideClient.enqueueEvent(stored.run.controllerInstanceId, WORKFLOW_COMMAND_QUEUE, JSON.stringify({
                type: "cmd", cmd: "cancel", id: `cancel-${context.operationId}`, args: { reason }, requestedBy,
            }));
        } else {
            // The run has ended. When this request ended it before it began, its parent is told by the
            // controller's rule; for any other end this does nothing.
            await notifyCancelledBeforeBegin(host, stored.run, context.operationId, requestedBy);
        }
        return { receipt: stored.receipt, replayed: stored.replayed };
    }
    /** The run as it was when its sandbox was asked. Undefined: no question, because it has no sandbox or this request was done before. */
    const askSandbox = async (): Promise<{ status: WorkflowRunStatus; updatedAt: Date } | undefined> => {
        const seen = await host.store.readRun(run.runId);
        const kind = seen?.toolsSandboxKind;
        if (!seen || (kind !== "dedicated" && kind !== "shared")) return undefined;
        if (await host.store.readOperationReceipt(workflowSessionId, context.operationId, "resume", requestSha256)) return undefined;
        if (seen.status === "paused") {
            await requireWorkflowSandboxScripts(host, await host.store.readRevisionIr(workflowSessionId, seen.revision, seen.irSha256),
                { id: workflowSessionId, workflow: "own", kind }, { paused: "goes on" });
        }
        return { status: seen.status, updatedAt: seen.updatedAt };
    };
    let stored: StoredOperation<WorkflowRunCommandReceipt>;
    for (let tries = 1; ; tries += 1) {
        const asked = command.operation === "resume" ? await askSandbox() : undefined;
        try {
            stored = await host.store.setRunPaused({
                workflowSessionId, runId: run.runId, pause: command.operation === "pause", operationId: context.operationId,
                requestSha256, actor: context.actor, reason: command.reason, ...(asked ? { asked } : {}),
            });
            break;
        } catch (error) {
            if (!(error instanceof WorkflowStoreError) || error.code !== "RUN_CHANGED" || tries >= 3) throw error;
        }
    }
    // Store first, then wake for either transition; a retry resends this hint. A pause wakes only a begun run's controller:
    // a run that has not begun has no controller instance yet (or one that reads the pause at begin), and a message queued
    // to an instance that does not exist is dropped by the provider, leaving a stray execution row. A resume wakes as before.
    const current = await host.store.readRun(run.runId);
    const wake = current !== null && (command.operation === "resume"
        ? ADMITTING_RUN_STATUSES.includes(current.status)
        : ACTIVE_RUN_STATUSES.includes(current.status) && !runNotBegun(current));
    if (current && wake) {
        await host.duroxideClient.enqueueEvent(current.controllerInstanceId, WORKFLOW_COMMAND_QUEUE,
            JSON.stringify({ type: "workflow-wake", runId: current.runId, reason: command.operation }));
    }
    return stored;
}

/** The operation id prefix of a receipt that a parent session's lifecycle command stored. */
export const SESSION_COMMAND_OPERATION_PREFIX = "session-command:";

/** A lifecycle command a durable session sends to one of its children (cancel_agent, delete_agent, the shutdown cascade). */
function parseSessionLifecycleCommand(raw: unknown): { cmd: "cancel" | "done" | "delete"; id: string; reason: string | null; requestedBy: string | null } | null {
    if (!isJsonObject(raw) || raw.type !== "cmd") return null;
    const { cmd, id, args, requestedBy } = raw;
    if (cmd !== "cancel" && cmd !== "done" && cmd !== "delete") return null;
    if (typeof id !== "string" || !id.trim()) return null;
    const reason = isJsonObject(args) && typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : null;
    return { cmd, id, reason, requestedBy: typeof requestedBy === "string" && requestedBy ? requestedBy : null };
}

/**
 * A lifecycle command (cancel, done or delete) that a parent's durable
 * session sends to a child through the sendCommandToSession activity. The
 * command waits in the child orchestration's queue, but a workflow child
 * may have no controller to read it: its live run has not begun (duroxide
 * drops a queue message for an instance that has no start enqueued; a
 * message queued after a queued start is delivered with that start), or it
 * has no run. So, for a workflow child only:
 * - the caller is the session of the orchestration that runs the activity
 *   (its instance id `session-<id>`, set by the runtime), never the
 *   command's requestedBy alone; it must be the child's parent in both its
 *   session row and its definition, and a requestedBy must name it too;
 * - the store applies the command once per operation id
 *   (SESSION_COMMAND_OPERATION_PREFIX plus the command's id, which the
 *   orchestration derives deterministically), in one transaction
 *   (store.recordSessionCommand): delete always soft-deletes the child (the
 *   deletion trigger tombstones it and ends an active run in that
 *   transaction; a run that already ended keeps its result), then its facts
 *   are removed; cancel and done end an active run there (done keeps its
 *   "Stopped" meaning): one that has not begun as before, one that has
 *   begun as its controller's cancel would (S7-DX2), and then the caller
 *   queues the command for that controller, which finds the run ended and
 *   finishes (it stops cancelled effects, ends agent children, tells the
 *   parent unless the parent asked);
 * - a retry of the activity replays the receipt: it queues a cancel or done
 *   again for the run it ended (or, for a receipt an older build stored as
 *   queued, ends that run if it is still active), and applies an accepted
 *   delete whose child is still live, then the facts cleanup; another request
 *   with that id fails.
 * Every other target (an ordinary agent session) returns "enqueue": the
 * caller queues the command as before.
 */
export async function applySessionCommandToWorkflow(
    host: WorkflowLifecycleCommandHost,
    request: { callerInstanceId: string; targetSessionId: string; command: unknown },
): Promise<WorkflowLifecycleCommandResult> {
    return applyLifecycleCommandToWorkflow(host, { targetSessionId: request.targetSessionId, command: request.command, caller: { instanceId: request.callerInstanceId } });
}

/** The operation id prefix of a receipt that an operator's lifecycle command stored (applyOperatorCommandToWorkflow). */
export const OPERATOR_COMMAND_OPERATION_PREFIX = "operator-command:";

/**
 * A lifecycle command (cancel, done or delete) from an operator path that has authorized it itself: the management API's
 * cancelSession, completeSession and deleteSession, and the agent manager's manage_agent_session (S7-DX2 follow-up). For a
 * workflow it is applied in the store as a parent's is (applySessionCommandToWorkflow: delete deletes the workflow,
 * cancel and done end an active run), once per command id (OPERATOR_COMMAND_OPERATION_PREFIX), with no requester (the
 * parent is told of the end); the caller then queues the command only when the result says "enqueue". Any other session
 * (an agent) returns "enqueue": the caller queues the command as before.
 */
export async function applyOperatorCommandToWorkflow(
    host: WorkflowLifecycleCommandHost,
    request: { targetSessionId: string; command: unknown },
): Promise<WorkflowLifecycleCommandResult> {
    return applyLifecycleCommandToWorkflow(host, { targetSessionId: request.targetSessionId, command: request.command, caller: null });
}

/**
 * The store, how a deleted workflow session's facts are removed, and (an operator path) the durable client that tells
 * the parent of a run its command ended before the run began, for a lifecycle command.
 */
export interface WorkflowLifecycleCommandHost {
    store: WorkflowStore;
    deleteSessionFacts?: ((sessionId: string) => Promise<unknown>) | null;
    duroxideClient?: Pick<WorkflowHost["duroxideClient"], "startOrchestrationVersioned"> | null;
}

/** "enqueue": the caller queues the command; "applied": the store applied it, and nothing is queued. */
export type WorkflowLifecycleCommandResult = { action: "enqueue" } | { action: "applied"; receipt: WorkflowSessionCommandReceipt | null };

/** Deterministic command id prefix emitted only by orchestration/agents.ts beginGracefulShutdown for cancel/delete cascades. */
const OWNER_CASCADE_CANCEL_ID_RE = /^(?:cancel|delete)-cascade-/;

/**
 * applySessionCommandToWorkflow and applyOperatorCommandToWorkflow: `caller` is the parent's orchestration instance
 * (only the workflow's parent may send it, and a requestedBy must name it), or null for an operator path (no parent check,
 * no requester).
 */
async function applyLifecycleCommandToWorkflow(
    host: WorkflowLifecycleCommandHost,
    request: { targetSessionId: string; command: unknown; caller: { instanceId: string } | null },
): Promise<WorkflowLifecycleCommandResult> {
    const command = parseSessionLifecycleCommand(request.command);
    if (!command) return { action: "enqueue" };
    const link = await host.store.readSessionLink(request.targetSessionId);
    if (!link || link.sessionKind !== "workflow") return { action: "enqueue" };
    const definition = await host.store.readDefinition(request.targetSessionId);
    if (!definition) return { action: "enqueue" };
    let caller: string | null = null;
    if (request.caller !== null) {
        const instanceId = request.caller.instanceId;
        caller = instanceId.startsWith("session-") ? instanceId.slice("session-".length) : null;
        if (!caller || link.parentSessionId !== caller || definition.parentSessionId !== caller || (command.requestedBy !== null && command.requestedBy !== caller)) {
            throw new WorkflowStoreError("FORBIDDEN", `Only the session that created workflow ${request.targetSessionId} may send it ${command.cmd}.`);
        }
    }
    const workflowSessionId = request.targetSessionId;
    const operationId = `${request.caller === null ? OPERATOR_COMMAND_OPERATION_PREFIX : SESSION_COMMAND_OPERATION_PREFIX}${command.id}`;
    const requestSha256 = jsonSha256({ kind: `session-${command.cmd}`, reason: command.reason });
    /**
     * The child is deleted: found deleted, or deleted after the link was read
     * (by this command's own earlier attempt, a retry that overlapped it, or
     * another path) and seen when the store took its session lock. Both cases
     * take this one path. A receipt under this operation id for another
     * request is refused (OPERATION_CONFLICT). The child's run has ended (the
     * deletion ended it), which is what a cancel or done asks for; a delete
     * also removes the child's facts, as every deletion path does (it is
     * idempotent), so an attempt lost after its commit and before this
     * cleanup is completed here.
     */
    const deletedChild = async (): Promise<{ action: "applied"; receipt: WorkflowSessionCommandReceipt | null }> => {
        const prior = await host.store.readOperationReceipt(workflowSessionId, operationId, `session-${command.cmd}`, requestSha256);
        if (command.cmd === "delete" && host.deleteSessionFacts) await host.deleteSessionFacts(workflowSessionId);
        return { action: "applied", receipt: prior === null ? null : parseSessionCommandReceipt(prior) };
    };
    if (link.deleted) return deletedChild();
    // Only the parent's shutdown cascade (applySessionCommandToWorkflow with a cancel/delete cascade
    // command id) may present owner_cascade, and the store still verifies under transaction that the
    // owning parent session row is ended/archived before applying systemWorkflowPolicy.
    const ownerCascadeIfParentEnded = request.caller !== null
        && command.cmd === "cancel"
        && OWNER_CASCADE_CANCEL_ID_RE.test(command.id);
    let stored: Awaited<ReturnType<WorkflowStore["recordSessionCommand"]>>;
    try {
        stored = await host.store.recordSessionCommand({
            workflowSessionId, operationId, requestSha256, command: command.cmd,
            reason: command.reason ?? (command.cmd === "done" ? "Stopped" : command.cmd === "delete" ? "Deleted" : "Cancelled"), requestedBy: caller,
            // The parent check above is an unlocked read. Carry it into the transaction so the store can re-check it
            // under the session lock it already takes, rather than authorizing against a value another writer could
            // have changed in between. Null for an operator's command, which has no parent check and keeps none.
            expectedParentSessionId: caller,
            ...(ownerCascadeIfParentEnded ? { ownerCascadeIfParentEnded: true } : {}),
        });
    } catch (error) {
        if (error instanceof WorkflowStoreError && error.code === "WORKFLOW_DELETED") return deletedChild();
        throw error;
    }
    const { receipt, run } = stored;
    if (command.cmd === "delete") {
        // The store deleted the child in this call (or a repeat found an accepted delete and applied it): remove its facts.
        if (host.deleteSessionFacts) await host.deleteSessionFacts(workflowSessionId);
        return { action: "applied", receipt };
    }
    // S7-DX2: a cancel or done that ended a begun run in the store is queued for its controller too (a repeat queues it
    // again), which applies it to the ended run (its post-end work); a run still active (an older receipt the store could
    // not apply) keeps it queued as before. Marked system workflows refuse raw queue ingress, so an owner-ended cascade
    // applied in the store never falls through to raw enqueue.
    if (!run?.systemRef && (stored.wake || (receipt.applied === "queued" && run !== null && ACTIVE_RUN_STATUSES.includes(run.status)))) return { action: "enqueue" };
    // A run this command ended before it began has no controller to tell its parent: the parent is told here, unless the
    // parent sent it (an operator's command, with the durable client; a repeat tells it again, at least once).
    if (run !== null && host.duroxideClient) await notifyCancelledBeforeBegin({ store: host.store, duroxideClient: host.duroxideClient }, run, operationId, caller);
    return { action: "applied", receipt };
}

/**
 * Bounds on a run's inbox, proposed defaults (D07): unclaimed messages a run
 * holds, of them from one sender, and one sender's inputs to one workflow in
 * the rate window.
 */
export { WORKFLOW_INBOX_LIMITS } from "./store.js";

/**
 * send_workflow_input: give a run of a workflow one typed input (R07,
 * R08). The sender is the session the adapter names as the caller, never a
 * field of the request, and it must be allowed (authority.ts): the
 * workflow's live parent, or a live session of the same user as the
 * workflow (both owned by that user; unknown or system ownership grants
 * nothing). That is checked here on the catalog's rows, and a fresh input
 * again under the session locks when it is accepted, so a sender deleted
 * in between is refused; a repeat is answered only when the check here
 * allows its sender. The run is
 * the one named, or the live run. Its pinned definition must have a receive
 * state for the contract (an undeclared contract is refused as
 * UNSUPPORTED_CONTRACT), and the payload must satisfy the contract's schema
 * (INPUT_INVALID, nothing stored). The store accepts it once per (workflow,
 * sender, operation id) and a waiting receive takes it in the same
 * transaction (store.acceptInput); an input no receive waits for is kept,
 * in the run's order, until one takes it or it expires. The receipt is the
 * acceptance's, stored with the input: a repeat returns it unchanged. When a
 * receive took the input as it was accepted, the run's controller gets a
 * wake (a hint; its backstop timer finds the result too); a repeat of the
 * request sends the wake again.
 */
export async function sendTypedWorkflowInput(host: TypedInputHost, request: TypedInputRequest): Promise<StoredOperation<WorkflowInputReceipt>> {
    return acceptTypedInput(host, request, null);
}

/**
 * A person (or host-system) caller giving a Workflow run typed input over SDK, Web API, or MCP.
 * Skips session-to-session typedInputAuthority (the caller was authorized by the host/portal as owner/admin),
 * hides test runs when test mode is off, and refuses contracts accepted only by `from:`-bound receive steps.
 */
export async function sendTypedWorkflowInputForPerson(
    host: TypedInputHost,
    request: TypedInputRequest,
    options: { hideTestRuns?: boolean } = {},
): Promise<StoredOperation<WorkflowInputReceipt>> {
    return acceptTypedInput(host, request, null, { trustedPersonSender: true, hideTestRuns: options.hideTestRuns === true });
}

/**
 * A send state's message given to its workflow recipient as typed input,
 * from the sending workflow: send_workflow_input's checks and acceptance with
 * the message's frozen contract, correlation and payload, the exchange id as
 * the operation id, the recipient's live run and the default ttl. The
 * acceptance is bound to the send (store.acceptInput sendExchangeId): the
 * recipient takes no fresh input for a send decided first (SEND_DECIDED), and
 * a repeat of an acceptance made before is answered as any repeat. Only the
 * send's delivery calls this; no public request carries that binding.
 */
export async function acceptSendAsWorkflowInput(host: TypedInputHost, message: WorkflowOutboxMessage): Promise<StoredOperation<WorkflowInputReceipt>> {
    return acceptTypedInput(host, {
        workflowSessionId: message.recipientSessionId, senderSessionId: message.workflowSessionId, runId: null, contract: message.contract,
        correlation: message.correlation, payload: message.payload, ttlSeconds: null, operationId: message.exchangeId,
    }, message.exchangeId);
}

type TypedInputHost = { catalog: Pick<SessionCatalog, "getSession">; store: WorkflowStore; duroxideClient: Pick<WorkflowHost["duroxideClient"], "enqueueEvent"> };

interface TypedInputRequest {
    workflowSessionId: string;
    senderSessionId: string;
    runId?: string | null;
    contract: string;
    correlation?: JsonValue;
    payload: JsonValue;
    ttlSeconds?: number | null;
    operationId: string;
}

async function acceptTypedInput(
    host: TypedInputHost,
    request: TypedInputRequest,
    sendExchangeId: string | null,
    options: { trustedPersonSender?: boolean; hideTestRuns?: boolean } = {},
): Promise<StoredOperation<WorkflowInputReceipt>> {
    requireOperationId(request.operationId);
    const { workflowSessionId, senderSessionId } = request;
    const trustedPersonSender = options.trustedPersonSender === true;
    if (trustedPersonSender && !senderSessionId.startsWith("person:")) {
        throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", "trustedPersonSender requires a person: senderSessionId.");
    }
    const definition = await host.store.readDefinition(workflowSessionId);
    if (!definition) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `Session ${workflowSessionId} is not a durable Workflow.`);
    if (definition.state === "deleted") throw new WorkflowStoreError("WORKFLOW_DELETED", "This workflow was deleted.");
    // An earlier refusal on the catalog's rows; a fresh input is decided again
    // when it is accepted, under the session locks (store.acceptInput).
    if (!trustedPersonSender) {
        const authority = await typedInputAuthority(host.catalog, host.store, workflowSessionId, senderSessionId);
        if (authority !== "allowed") throw new WorkflowStoreError("FORBIDDEN", TYPED_INPUT_REFUSALS[authority]);
    }
    const allRuns = await host.store.listRuns(workflowSessionId);
    const runs = options.hideTestRuns === true ? allRuns.filter(item => item.mode !== "test") : allRuns;
    const run = request.runId ? runs.find(item => item.runId === request.runId) : runs.find(item => item.mode === "live");
    if (!run) throw new WorkflowStoreError("RUN_NOT_FOUND", request.runId ? `Run ${request.runId} is not a run of this workflow.` : "This workflow has no live run to give input to.");
    if (typeof request.contract !== "string") throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "contract must name a contract, such as BuildEvent@1.");
    // Reading the contracts runs nothing: a run of request or agent states takes input as any run.
    const ir = await host.store.readRevisionIr(workflowSessionId, run.revision, run.irSha256);
    const contract = ir.contracts[request.contract];
    const received = new Set(Object.values(ir.nodes).flatMap(node => node.type === "messaging" && node.mode === "receive" ? (Array.isArray(node.contract) ? node.contract : [node.contract]) : []));
    const openReceived = trustedPersonSender
        ? new Set(Object.values(ir.nodes).flatMap(node => node.type === "messaging" && node.mode === "receive" && node.from === null
            ? (Array.isArray(node.contract) ? node.contract : [node.contract]) : []))
        : received;
    const advertisedReceives = [...openReceived].filter(c => run.mode === "test" || c !== WORKFLOW_ENDED_CONTRACT).sort();
    const listReceived = new Set(Object.values(ir.nodes).flatMap(node => node.type === "messaging" && node.mode === "receive" && Array.isArray(node.contract) ? node.contract : []));
    if (request.contract === WORKFLOW_ENDED_CONTRACT && run.mode !== "test") {
        throw new WorkflowStoreError("UNSUPPORTED_CONTRACT", `Contract '${WORKFLOW_ENDED_CONTRACT}' is reserved for the runtime and cannot be sent directly.`,
            { receives: advertisedReceives });
    }
    const builtInEndedInTest = run.mode === "test" && request.contract === WORKFLOW_ENDED_CONTRACT && received.has(WORKFLOW_ENDED_CONTRACT);
    if ((!contract && !builtInEndedInTest) || !received.has(request.contract)) {
        throw new WorkflowStoreError("UNSUPPORTED_CONTRACT", `This workflow does not receive contract '${request.contract}'.`,
            { receives: trustedPersonSender ? advertisedReceives : [...received].sort() });
    }
    if (trustedPersonSender && !openReceived.has(request.contract)) {
        throw new WorkflowStoreError("UNSUPPORTED_CONTRACT",
            `Contract '${request.contract}' is only received from a bound session ('from:'), so a person cannot send it.`,
            { receives: advertisedReceives });
    }
    let payloadText: string;
    try { payloadText = boundedCanonicalJson(request.payload, "The input payload"); }
    catch (error) {
        if (error instanceof WorkflowJsonError) throw new WorkflowStoreError("INPUT_INVALID", error.message);
        throw error;
    }
    if (listReceived.has(request.contract)) {
        try {
            boundedCanonicalJson({ contract: request.contract, from: senderSessionId, payload: request.payload }, "The input payload");
        } catch (error) {
            if (error instanceof WorkflowJsonError) {
                const reason = /nesting exceeds/i.test(error.message) ? "too deep" : "too large";
                throw new WorkflowStoreError("INPUT_INVALID",
                    `The input payload is ${reason} for a list receive: ${error.message}`);
            }
            throw error;
        }
    }
    const problems = builtInEndedInTest
        ? (isJsonObject(request.payload) ? [] : [{ path: "/", message: "WorkflowEnded@1 payload must be a JSON object." }])
        : schemaSetFor(run.irSha256, ir.schemaDefs).validate(contract!.schema, request.payload);
    if (problems.length) {
        throw new WorkflowStoreError("INPUT_INVALID", `The payload does not match contract ${request.contract}.`,
            problems.map(problem => ({ path: problem.path, message: problem.message })));
    }
    const correlationText = correlationTextOf(request.correlation === undefined || request.correlation === null ? {} : request.correlation);
    if (correlationText === null) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `correlation must be a JSON object of at most ${WORKFLOW_MAX_CORRELATION_BYTES} bytes.`);
    }
    const ttlSeconds = request.ttlSeconds ?? WORKFLOW_INPUT_TTL_SECONDS;
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > WORKFLOW_INPUT_TTL_SECONDS) {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", `ttl_seconds must be an integer from 1 to ${WORKFLOW_INPUT_TTL_SECONDS}.`);
    }
    const requestSha256 = typedInputRequestSha256({ runId: run.runId, contract: request.contract, correlationText, payloadText, ttlSeconds });
    const stored = await host.store.acceptInput({
        workflowSessionId, runId: run.runId, messageId: randomUUID(), senderSessionId, operationId: request.operationId, requestSha256,
        contract: request.contract, correlationText, payloadText, ttlSeconds, limits: WORKFLOW_INBOX_LIMITS,
        ...(sendExchangeId !== null ? { sendExchangeId } : {}),
        ...(trustedPersonSender ? { trustedPersonSender: true } : {}),
    });
    if (stored.receipt.claimedBy && ACTIVE_RUN_STATUSES.includes(stored.run.status)) {
        await host.duroxideClient.enqueueEvent(stored.run.controllerInstanceId, WORKFLOW_COMMAND_QUEUE,
            JSON.stringify({ type: "workflow-wake", runId: stored.run.runId, reason: "input" }));
    }
    return { receipt: stored.receipt, replayed: stored.replayed };
}

// ─── Test runs (migration 0088; design 05 tool-mocked testing) ───

/** update_workflow operation test: a test run of the exact current revision. */
export interface WorkflowTestCommand {
    expectedRevision: number;
    definitionHash: string;
    inputs: JsonValue;
    vars?: { [key: string]: JsonValue };
    agentMode: "mocked" | "real";
    fixtures: WorkflowTestFixture[];
    /** The scenario the test run is for (migration 0088), kept with its results as evidence; null for none. */
    scenario?: string | null;
    /** A real-agent test's Agent choices and any test's Decision overrides; mocked tests take no Agent choices. */
    agentModels?: WorkflowAgentModels | null;
    /** Additive Decision-only overrides, accepted in either Agent mode. */
    decisionModels?: WorkflowAgentModels | null;
}

/** Tell a run's controller to collect at once (a hint; its backstop finds the change too). */
async function wakeRun(host: Pick<WorkflowHost, "duroxideClient">, run: Pick<WorkflowRunRow, "controllerInstanceId" | "runId">, reason: string): Promise<void> {
    await host.duroxideClient.enqueueEvent(run.controllerInstanceId, WORKFLOW_COMMAND_QUEUE, JSON.stringify({ type: "workflow-wake", runId: run.runId, reason }));
}

export async function respondWorkflowApproval(host: WorkflowHost, workflowSessionId: string,
    command: import("./approval.js").ApprovalCommand, actor: WorkflowActor, viaSessionId: string | null = null): Promise<{ [key: string]: JsonValue }> {
    const receipt = await host.store.approvals.respond(workflowSessionId, command, actor, viaSessionId);
    const run = await host.store.readRun(command.runId);
    if (run && ACTIVE_RUN_STATUSES.includes(run.status) && run.stop === null) await wakeRun(host, run, "approval");
    return receipt;
}

/**
 * A real-agent test run's agent pins (design 05: package identities are
 * pinned just as a live run's are; R18, R19): a test of the published
 * revision takes its publication's pins; a test of a draft is pinned as its
 * publication would be (publicationAgentPins, for the workflow's parent): a
 * named agent that the workflow's owner cannot use, a worker-managed system
 * agent, or a package or version that does not match refuses the test with
 * AGENT_UNAVAILABLE, and a workflow interface that does not match with
 * CONTRACT_MISMATCH, before anything is written, so a test never runs an
 * agent that its publication could not pin. Null when nothing is pinned (no named
 * agent state, or a host that does not resolve agents: its children are then
 * bound when they are created, by the same visibility rules).
 */
async function testAgentPins(host: Pick<WorkflowHost, "store" | "resolveAgent">, workflowSessionId: string, revision: number, ir: WorkflowIR | null)
    : Promise<string | null> {
    const definition = await host.store.readDefinition(workflowSessionId);
    if (!definition) return null;
    if (definition.publishedRevision === revision) return definition.publishedAgentPins === null ? null : canonicalJson(definition.publishedAgentPins);
    return publicationAgentPins(host, ir, definition.parentSessionId ?? workflowSessionId);
}

/**
 * The agent versions publishing would lock, shown before anyone publishes (owner decision q1; mock M03): for the
 * current revision, what each named agent state resolves to now, exactly as publication resolves it (publicationAgentPins,
 * for the workflow's parent): the agent, its package and version and the exact package revision, and a matched workflow
 * interface. Read only: nothing is written or locked, and a later republish of a package can still change what
 * publishing then locks (the publication receipt says what it locked). A state the publication would refuse is reported
 * as `problem` (AGENT_UNAVAILABLE or CONTRACT_MISMATCH, with its message and details), not thrown. An already published
 * current revision shows what its publication locked (`locked: true`). A host that does not resolve agents locks nothing
 * at publication (`resolves: false`; its agent states' children are bound when they are created). An invalid revision
 * has nothing to resolve (`agents: []`).
 */
export async function previewWorkflowAgentVersions(host: Pick<WorkflowHost, "store" | "resolveAgent">, workflowSessionId: string)
    : Promise<{ [key: string]: JsonValue }> {
    const definition = await host.store.readDefinition(workflowSessionId);
    if (!definition) throw new WorkflowStoreError("WORKFLOW_NOT_FOUND", `No Workflow ${workflowSessionId}.`);
    const revisionNumber = definition.currentRevision;
    const revision = await host.store.readRevision(workflowSessionId, revisionNumber);
    if (!revision) throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", "The current revision is missing.");
    const head = { workflowId: workflowSessionId, revision: revisionNumber, definitionHash: revision.yamlSha256, resolves: host.resolveAgent !== undefined };
    const listed = (pins: JsonValue): JsonValue[] => {
        if (!isJsonObject(pins)) return [];
        return Object.keys(pins).sort().map(stateId => {
            const pin = pins[stateId];
            return { stateId, ...(isJsonObject(pin) ? pin : {}) };
        });
    };
    if (definition.publishedRevision === revisionNumber) {
        return { ...head, locked: true, agents: listed(definition.publishedAgentPins), problem: null };
    }
    if (!revision.valid || !revision.irSha256 || !host.resolveAgent) return { ...head, locked: false, agents: [], problem: null };
    const ir = await host.store.readRevisionIr(workflowSessionId, revisionNumber, revision.irSha256);
    try {
        const pinsText = await publicationAgentPins(host, ir, definition.parentSessionId ?? workflowSessionId);
        return { ...head, locked: false, agents: pinsText === null ? [] : listed(JSON.parse(pinsText) as JsonValue), problem: null };
    } catch (error) {
        if (error instanceof WorkflowStoreError && (error.code === "AGENT_UNAVAILABLE" || error.code === "CONTRACT_MISMATCH")) {
            return { ...head, locked: false, agents: [],
                problem: { code: error.code, message: error.message.replace(/ Nothing was changed\.?$/, ""), details: (error.details ?? null) as JsonValue } };
        }
        throw error;
    }
}

/**
 * Start a test run (design 05; R19, R20): the exact current
 * revision the request names (expected_revision and definition_hash), draft
 * or published, with its inputs (checked against inputs.schema), its own
 * initial KV, and the fixtures it answers intercepted effects from. The run
 * runs under its own controller instance; its scripts
 * run normally, its framework effects are intercepted, and its deadlines run
 * on its virtual clock. It never changes the live run, and it is never
 * evidence that the definition is safe to run live.
 *
 * Agent mode mocked (the default): each agent state is intercepted, and the
 * parent (or a fixture) supplies its typed result. Agent mode real: each
 * agent state's child is an ordinary agent session, created and bound as a
 * live run's is (same owner, visibility, depth and system-agent rules, and
 * the package revision pinned at admission: testAgentPins), whose framework
 * tool calls are intercepted instead of running (test-agent-tools.ts). Its
 * deadline is on the run's virtual clock. Neither mode makes a package or a
 * tool available that a live run would not have, and nothing falls back to a
 * live call.
 */
export async function startWorkflowTest(host: WorkflowHost, workflowSessionId: string, command: WorkflowTestCommand,
    context: { actor: WorkflowActor; operationId: string; bench?: { ownerSessionId: string; definitionId: string } | null }): Promise<StoredOperation<WorkflowDefinitionReceipt>> {
    requireOperationId(context.operationId);
    if (command.agentMode !== "mocked" && command.agentMode !== "real") {
        throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "agent_mode must be mocked or real.");
    }
    const revision = await host.store.readRevision(workflowSessionId, command.expectedRevision);
    const ir = revision?.valid && revision.irSha256
        ? await host.store.readRevisionIr(workflowSessionId, command.expectedRevision, revision.irSha256) : null;
    requireWorkflowScripts(host, ir, "test");
    await requireWorkflowStepKinds(host, ir, workflowSessionId, "test");
    validateRunInputs(ir, revision?.irSha256 ?? null, command.inputs);
    const fixturesText = canonicalJson(command.fixtures);
    const requested = requestedWorkflowModels(command);
    const requestedModels = requested.models;
    const modelRequest = workflowDecisionModelRequestDigest(ir, { explicit: requested.explicit, models: requestedModels });
    const requestSha256 = jsonSha256({ kind: "test", expectedRevision: command.expectedRevision, definitionHash: command.definitionHash,
        inputs: canonicalJson(command.inputs), agentMode: command.agentMode, fixtures: fixturesText, ...varsDigestPart(command.vars),
        ...(command.scenario ? { scenario: command.scenario } : {}), ...modelRequestDigestPart(requestedModels, modelRequest) });
    const prior = await host.store.readOperationReceipt(workflowSessionId, context.operationId, "test", requestSha256);
    if (prior && modelRequest) {
        if (ir) requireAgentModelsForRevision(requestedModels, ir, `test of revision ${command.expectedRevision}`);
        const receipt = parseDefinitionReceipt(prior);
        await dispatchWorkflowRun(host, receipt);
        return { receipt, replayed: true };
    }
    if (modelRequest && (await host.store.readDefinition(workflowSessionId))?.state === "deleted") {
        throw new WorkflowStoreError("WORKFLOW_DELETED", `Workflow session ${workflowSessionId} was deleted or does not exist.`);
    }

    // A mocked Agent needs no model, but a Decision interception does: use the same current capability/default admission as a
    // live Start and store the resulting map with the test run. Agent choices retain the existing real-agent-test rules.
    const agentModels = await workflowTestAgentModels(host, command.agentMode, requestedModels, ir,
        `test of revision ${command.expectedRevision}`);
    const agentModelsText = workflowAgentModelsText(agentModels);
    // Preserve the Agent-only real-test pin/re-dispatch path; the store rechecks its receipt under its session lock.
    if (prior === null) await startCatalogCheck(host, agentModels, ir, () => workflowSpendingOwner(host, { workflowSessionId }));
    const testAgentPinsText = command.agentMode === "real" && prior === null
        ? await testAgentPins(host, workflowSessionId, command.expectedRevision, ir) : null;
    const runId = randomUUID();
    const stored = await host.store.startTest({
        workflowSessionId, expectedRevision: command.expectedRevision, definitionHash: command.definitionHash, operationId: context.operationId,
        requestSha256, ...(context.bench ? { bench: context.bench } : {}), runsScripts: workflowScriptNodes(ir).length > 0,
        start: {
            runId, mode: "test", controllerInstanceId: workflowTestControllerInstanceId(runId),
            ...workflowRunPayloadTexts(command.inputs, command.vars), testAgentMode: command.agentMode,
            controllerVersion: WORKFLOW_CONTROLLER_VERSION, fixturesText: testFixturesAdmissionText(command.fixtures),
            ...(command.scenario ? { testScenario: command.scenario } : {}),
            ...(testAgentPinsText !== null ? { testAgentPinsText } : {}),
            ...(agentModelsText ? { agentModelsText } : {}),
        },
    });
    await dispatchWorkflowRun(host, stored.receipt);
    if (!stored.replayed) await retainTestRuns(host, workflowSessionId);
    return stored;
}

/**
 * Apply the test-run retention policy (WorkflowHost.testRetention) after a
 * test admission: delete the ended test runs beyond the newest `keep` that
 * ended at least the grace ago and whose controller instance has finished
 * (an ended run's controller may still be telling its parent). Best effort:
 * a failure never refuses the test that was admitted; it is recorded as
 * workflow.test_retention_failed, and the next admission tries again.
 */
async function retainTestRuns(host: Pick<WorkflowHost, "store" | "duroxideClient" | "testRetention">, workflowSessionId: string): Promise<void> {
    const keep = host.testRetention?.keep ?? WORKFLOW_TEST_RUNS_RETAINED;
    const graceSeconds = host.testRetention?.graceSeconds ?? WORKFLOW_TEST_RUN_RETENTION_GRACE_SECONDS;
    try {
        for (const run of await host.store.listPrunableTestRuns(workflowSessionId, { keep, graceSeconds })) {
            const controller = await host.duroxideClient.getStatus(run.controllerInstanceId);
            if (!["Completed", "Failed", "Terminated", "NotFound"].includes(controller.status)) continue;
            await host.store.pruneTestRun(run.runId, {
                graceSeconds,
                projection: pruned => ({ sessionId: workflowSessionId, events: [{ eventType: "workflow.test_run_deleted", data: {
                    runId: pruned.runId, revision: pruned.revision, status: pruned.status, scenario: pruned.testScenario,
                    reason: "retention", keep, graceSeconds,
                } }] }),
            });
        }
    } catch (error) {
        await host.store.recordSessionEvents(workflowSessionId, [{ eventType: "workflow.test_retention_failed", data: {
            error: redactThenClip(error instanceof Error ? error.message : String(error), 1_000),
        } }]).catch(() => undefined);
    }
}

/** The test run a test command names (run_id is required: a test command never defaults to the live run). */
async function testRun(host: Pick<WorkflowHost, "store">, workflowSessionId: string, runId: string): Promise<WorkflowRunRow> {
    const run = await commandRun(host, workflowSessionId, runId);
    if (run.mode !== "test") throw new WorkflowStoreError("RUN_NOT_TEST", `Run ${run.runId} is not a test run.`);
    return run;
}

/**
 * Answer an intercepted effect of a test run by its interception id (design
 * 05; out of band: this answer is never itself intercepted): a tool call's
 * script receives it; an agent's, send's or request's state is decided by
 * it, checked as the live effect's result would be (testResultFor). An
 * invalid answer is refused with its field errors and the effect stays
 * open; the same answer again is idempotent, another is
 * TEST_RESPONSE_CONFLICT; an answer to an effect whose state was decided
 * otherwise (a virtual deadline, a cancel) is refused.
 */
export async function respondWorkflowTest(host: Pick<WorkflowHost, "store" | "duroxideClient">, workflowSessionId: string,
    command: { runId: string; interceptionId: string; response: WorkflowTestResponse }, context: { actor: WorkflowActor; operationId: string })
    : Promise<{ replayed: boolean; interception: WorkflowTestInterception; node: WorkflowNodeExecutionRow }> {
    requireOperationId(context.operationId);
    const run = await testRun(host, workflowSessionId, command.runId);
    const intercepted = await host.store.readInterception(command.interceptionId);
    if (!intercepted || intercepted.runId !== run.runId) {
        throw new WorkflowStoreError("INTERCEPTION_NOT_FOUND", `Interception ${command.interceptionId} is not one of test run ${run.runId}.`);
    }
    const executed = await host.store.readNodeExecution(intercepted.nodeExecutionId);
    if (!executed) throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", `Interception ${command.interceptionId} names no node execution.`);
    const ir = await host.store.readRevisionIr(workflowSessionId, run.revision, run.irSha256);
    const node = ir.nodes[executed.nodeId];
    if (!node) throw new WorkflowStoreError("WORKFLOW_STORE_CORRUPT", `The pinned definition has no state ${executed.nodeId}.`);
    const decide = testResultFor(intercepted, node, ir, run.irSha256, command.response);
    const answered = await host.store.respondInterception({
        workflowSessionId, runId: run.runId, interceptionId: command.interceptionId, kind: command.response.kind,
        valueText: canonicalJson(command.response.value), disposition: "parent", operationId: context.operationId, actor: context.actor, decide,
        projection: record => workflowTestAnsweredProjection(run, executed, record, decide),
    });
    if (decide !== null) await wakeRun(host, run, "test");
    return { replayed: answered.replayed, interception: answered.record, node: answered.node };
}

/**
 * Advance a test run's virtual clock (design 05 timer simulation), once per
 * operation id: what became due is decided in the same transaction, in
 * deadline order (store.advanceTestClock), and the controller is told.
 */
export async function advanceWorkflowTest(host: Pick<WorkflowHost, "store" | "duroxideClient">, workflowSessionId: string,
    command: { runId: string; seconds: number }, context: { actor: WorkflowActor; operationId: string }): Promise<StoredOperation<WorkflowTestAdvanceReceipt>> {
    requireOperationId(context.operationId);
    const run = await testRun(host, workflowSessionId, command.runId);
    const stored = await host.store.advanceTestClock({
        workflowSessionId, runId: run.runId, seconds: command.seconds, operationId: context.operationId,
        requestSha256: jsonSha256({ kind: "test_advance", runId: run.runId, seconds: command.seconds }),
        projection: receipt => ({
            sessionId: workflowSessionId,
            events: [
                { eventType: "workflow.test_clock_advanced", data: { runId: run.runId, seconds: receipt.seconds, from: receipt.from,
                    virtualNow: receipt.virtualNow, decidedCount: receipt.decided.length } },
                ...receipt.decided.slice(0, 100).map(item => ({
                    eventType: item.outcome === "timed_out" ? "workflow.state_failed" : "workflow.state_completed",
                    data: { runId: run.runId, nodeExecutionId: item.nodeExecutionId, stateId: item.stateId, outcome: item.outcome,
                        resultKind: item.outcome === "timed_out" ? "runtime_error" : "business", virtualNow: receipt.virtualNow },
                })),
            ],
            update: { touch: true },
        }),
    });
    await wakeRun(host, run, "test");
    return stored;
}

