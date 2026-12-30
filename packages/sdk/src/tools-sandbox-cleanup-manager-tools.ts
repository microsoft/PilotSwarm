/**
 * Sandbox Manager tools for the locked ToolsSandbox Cleanup system Workflow.
 *
 * This module owns:
 * - The pure Sandbox Manager caller identity check (`isSandboxManagerCaller`,
 *   `assertSandboxManagerCaller`) reused by both tools.
 * - Shared sanitized result types and helpers for status and ensure.
 * - The read-only `tools_sandbox_cleanup_status` tool and its handler.
 * - The `tools_sandbox_cleanup_ensure` tool and its handler (guarded admission,
 *   lost-dispatch re-drive, fenced recovery, and pause preservation).
 * - The `createToolsSandboxCleanupManagerTools` factory wired into `worker.ts`.
 *
 * Every payload and failure text carries only counts, ages, and sanitized
 * error codes — never UUIDs, session/run/sandbox/worker ids, or actor names.
 */

import { declareBuiltinToolIdentities } from "./identity-registry.js";
import { defineTool } from "@github/copilot-sdk";
import type { Tool } from "@github/copilot-sdk";
import { systemAgentUUID, systemChildAgentUUID } from "./agent-loader.js";
import { compareSemver, isValidSemver } from "./agent-package-format.js";
import {
    isSystemWorkflowHeldForLifetime,
    type SessionCatalog,
    type SystemWorkflowControlRow,
    type SystemWorkflowHoldKind,
    type ToolsSandboxCleanupErrorCodeCount,
    type ToolsSandboxCleanupPassSummary,
} from "./cms.js";
import type { WorkflowCompileResult } from "./workflow/compiler.js";
import { jsonSha256, type JsonValue } from "./workflow/json.js";
import {
    dispatchWorkflowRun,
    inspectWorkflowController,
    recoverWorkflowRun,
    type WorkflowControllerView,
    type WorkflowHost,
} from "./workflow/service.js";
import { startSessionWorkflowDefinition } from "./workflow/session-definitions.js";
import {
    ACTIVE_RUN_STATUSES,
    WorkflowStore,
    WorkflowStoreError,
    runNotBegun,
    type WorkflowDefinitionReceipt,
    type WorkflowRunRow,
    type WorkflowRunStatus,
} from "./workflow/store.js";
import type { SystemWorkflowPolicyActor } from "./workflow/system-workflow-policy.js";
import {
    SANDBOX_MANAGER_AGENT_ID,
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    loadSystemWorkflow,
    type SystemWorkflowDescriptor,
} from "./workflow/system-workflows.js";
import {
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
    ToolsSandboxCleanupSanitizedError,
    sanitizeToolsSandboxCleanupError,
    sanitizeToolsSandboxCleanupErrorCode,
    toToolsSandboxCleanupSanitizedError,
    type SanitizedToolsSandboxCleanupError,
    type ToolsSandboxCleanupSanitizedErrorCode,
} from "./tools-sandbox-cleanup-sanitize.js";

export {
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
    ToolsSandboxCleanupSanitizedError,
    sanitizeToolsSandboxCleanupError,
    sanitizeToolsSandboxCleanupErrorCode,
    toToolsSandboxCleanupSanitizedError,
    type SanitizedToolsSandboxCleanupError,
    type ToolsSandboxCleanupPassSummary,
    type ToolsSandboxCleanupSanitizedErrorCode,
};

export const TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME = "tools_sandbox_cleanup_status" as const;
export const TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME = "tools_sandbox_cleanup_ensure" as const;
export const SANDBOX_MANAGER_ROOT_AGENT_ID = "pilotswarm" as const;

/** Derive the fixed session id of the Sandbox Manager system agent. */
export function resolveSandboxManagerSessionId(rootAgentId: string = SANDBOX_MANAGER_ROOT_AGENT_ID): string {
    return systemChildAgentUUID(systemAgentUUID(rootAgentId), SANDBOX_MANAGER_AGENT_ID);
}

/** Fixed durable session id of the default Sandbox Manager (`parent: pilotswarm`, `id: sandbox-manager`). */
export const SANDBOX_MANAGER_SESSION_ID = resolveSandboxManagerSessionId();

// ─── Caller check (reused by both status and ensure) ─────────────────────────

/** Caller identity carried on tool invocations (`managed-session.ts` supplies `lifetimeId`). */
export interface SandboxManagerCallerIdentity {
    durableSessionId?: string | null;
    lifetimeId?: string | null;
}

/** Pure check: true only when the caller is the Sandbox Manager's fixed session id. */
export function isSandboxManagerCaller(
    caller: SandboxManagerCallerIdentity | null | undefined,
    expectedSessionId: string = SANDBOX_MANAGER_SESSION_ID,
): boolean {
    return typeof caller?.durableSessionId === "string"
        && caller.durableSessionId.length > 0
        && caller.durableSessionId === expectedSessionId;
}

/**
 * Pure caller gate for Sandbox Manager-only tools. Returns the verified
 * manager session id or throws a sanitized `SANDBOX_MANAGER_ONLY` error
 * containing no session ids. Ensure adds the lifetime check inside
 * its admission transaction.
 */
export function assertSandboxManagerCaller(
    caller: SandboxManagerCallerIdentity | null | undefined,
    expectedSessionId: string = SANDBOX_MANAGER_SESSION_ID,
): string {
    if (!isSandboxManagerCaller(caller, expectedSessionId)) {
        throw new ToolsSandboxCleanupSanitizedError("SANDBOX_MANAGER_ONLY");
    }
    return expectedSessionId;
}

// ─── Shared sanitized result types (design rev 3) ────────────────────────────

export type ToolsSandboxCleanupRunState = "admitted" | "running" | "paused" | "ended";

export interface ToolsSandboxCleanupRunSummary {
    state: ToolsSandboxCleanupRunState;
    version: string;
    startedAt: string;
}

export interface ToolsSandboxCleanupHoldSummary {
    kind: SystemWorkflowHoldKind;
    at: string;
}

export type ToolsSandboxCleanupEnsureAction = "none" | "started" | "redriven" | "recovered";
export type ToolsSandboxCleanupEnsureReason = "active" | "paused" | "held" | "deferred" | "unreadable";

export interface ToolsSandboxCleanupEnsureResult {
    action: ToolsSandboxCleanupEnsureAction;
    reason?: ToolsSandboxCleanupEnsureReason;
    run?: ToolsSandboxCleanupRunSummary;
    hold?: ToolsSandboxCleanupHoldSummary;
    floor: string;
    fleetNonUniform: boolean;
    lastPass?: ToolsSandboxCleanupPassSummary;
    /** When the providers last looked for lost compute, and how many of them failed. */
    lastSweep?: { at: string; failed: number };
    passCount: number;
    providerlessPassCount: number;
}

export interface ToolsSandboxCleanupQueueStatus {
    pending: number;
    inProgress: number;
    failing: number;
    oldestOpenSeconds: number | null;
    openOver5m: number;
    topErrorCodes: ToolsSandboxCleanupErrorCodeCount[];
}

export type ToolsSandboxCleanupStatusResult = ToolsSandboxCleanupEnsureResult & {
    queue: ToolsSandboxCleanupQueueStatus;
};

/** Read-only projection of the newest marked Cleanup run (injected until WorkflowStore exposes its reader). */
export interface ToolsSandboxCleanupMarkedRunSnapshot {
    status: WorkflowRunStatus;
    version: string;
    startedAt: Date | string;
    controllerInstanceId?: string | null;
    pausedFrom?: "admitted" | "running" | null;
    managerLifetimeId?: string | null;
}

export type ToolsSandboxCleanupStatusCatalog = Pick<
    SessionCatalog,
    | "getSession"
    | "readSystemWorkflowControl"
    | "readToolsSandboxCleanupHealth"
    | "readToolsSandboxWorkerFleetStatus"
>;

export interface ToolsSandboxCleanupStatusDeps {
    catalog: ToolsSandboxCleanupStatusCatalog;
    /** Optional reader for the newest marked run in `workflow_runs` for `descriptor.ref`. */
    readLatestMarkedRun?: (ref: string) => Promise<ToolsSandboxCleanupMarkedRunSnapshot | null>;
    /** Optional controller status probe (takes precedence over `duroxideClient`). */
    readControllerStatus?: (controllerInstanceId: string) => Promise<string | null>;
    /** Optional Duroxide client fallback for controller status reads. */
    duroxideClient?: { getStatus(instanceId: string): Promise<{ status?: string } | null> } | null;
    /** Locked system workflow descriptor (defaults to `TOOLS_SANDBOX_CLEANUP_DESCRIPTOR`). */
    descriptor?: SystemWorkflowDescriptor;
    /** Override the expected Sandbox Manager session id (defaults to `SANDBOX_MANAGER_SESSION_ID`). */
    sandboxManagerSessionId?: string;
    /** Warning logger invoked once per status call when `openOver5m > 0` (defaults to `console.warn`). */
    log?: (line: string) => void;
    /** Optional clock for deterministic health/fleet reads in tests. */
    now?: () => Date;
    failingThreshold?: number;
    openOverSeconds?: number;
    topErrorCodesLimit?: number;
    fleetLiveWindowMs?: number;
    fleetPool?: string;
}

export type ToolsSandboxCleanupEnsureHost = Pick<
    WorkflowHost,
    "catalog" | "store" | "duroxideClient" | "scripts"
>;

export interface ToolsSandboxCleanupEnsureDeps extends ToolsSandboxCleanupStatusDeps {
    /**
     * Workflow host providing `store`, `catalog`, `duroxideClient`, and `scripts`.
     * May be omitted when `store` (or `catalog.workflowStore`) and a full
     * `duroxideClient` are supplied directly on the options object.
     */
    workflowHost?: ToolsSandboxCleanupEnsureHost;
    /** Optional WorkflowStore when not passing `workflowHost` directly. */
    store?: WorkflowStore;
    /** Scripts-enabled flag when deriving `workflowHost` from `store` + `catalog` + `duroxideClient` (default `false`). */
    scripts?: boolean;
    /** Optional test-only asset loader overrides (never pass `sdkRoot` or `compile` from `worker.ts`). */
    loaderOptions?: {
        sdkRoot?: string;
        compile?: (yaml: string) => WorkflowCompileResult;
    };
}

/** Options for `createToolsSandboxCleanupManagerTools`. Without a workflow host there is only the status, and it does not show the run. */
export interface ToolsSandboxCleanupManagerToolsOptions extends ToolsSandboxCleanupEnsureDeps {}

// ─── Shared sanitized helpers & warning formatter ────────────────────────────

const ACTIVE_RUN_STATUS_SET: ReadonlySet<string> = new Set<string>(ACTIVE_RUN_STATUSES);
const ENDED_CONTROLLER_STATUS_SET: ReadonlySet<string> = new Set<string>([
    "Completed",
    "Failed",
    "Terminated",
]);

/**
 * Format the warning log line emitted when open releases exceed 5 minutes.
 * Shared by `tools_sandbox_cleanup_status` (once per call) and the pass handler
 * (at most once a minute per Worker). Returns `null` when `openOver5m <= 0`.
 */
export function formatOpenReleasesOver5mWarning(
    openOver5m: number,
    oldestOpenSeconds: number | null,
): string | null {
    if (!Number.isFinite(openOver5m) || openOver5m <= 0) return null;
    const count = Math.trunc(openOver5m);
    if (count <= 0) return null;
    const oldest =
        oldestOpenSeconds !== null && Number.isFinite(oldestOpenSeconds)
            ? Math.max(0, Math.trunc(oldestOpenSeconds))
            : 0;
    return `[ToolsSandboxCleanup] ${count} release(s) open more than 5 min, oldest ${oldest} s`;
}

export function mapWorkflowRunStatusToSummaryState(status: WorkflowRunStatus): ToolsSandboxCleanupRunState {
    if (status === "admitted" || status === "running" || status === "paused") {
        return status;
    }
    return "ended";
}

function toIsoStringSafe(value: Date | string): string {
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

export function buildSanitizedRunSummary(
    run: Pick<ToolsSandboxCleanupMarkedRunSnapshot, "status" | "version" | "startedAt">,
): ToolsSandboxCleanupRunSummary {
    const version = typeof run.version === "string" && isValidSemver(run.version.trim())
        ? run.version.trim()
        : "0.0.0";
    return {
        state: mapWorkflowRunStatusToSummaryState(run.status),
        version,
        startedAt: toIsoStringSafe(run.startedAt),
    };
}

export function buildSanitizedHoldSummary(
    controlRow: SystemWorkflowControlRow | null,
    managerLifetimeId: string | null,
): ToolsSandboxCleanupHoldSummary | undefined {
    if (!controlRow?.hold) return undefined;
    if (managerLifetimeId !== null && !isSystemWorkflowHeldForLifetime(controlRow, managerLifetimeId)) {
        return undefined;
    }
    return {
        kind: controlRow.hold.kind,
        at: toIsoStringSafe(controlRow.hold.at),
    };
}

const lastSweepOf = (control: SystemWorkflowControlRow | null | undefined): Pick<ToolsSandboxCleanupEnsureResult, "lastSweep"> =>
    control?.lastSweep ? { lastSweep: { at: control.lastSweep.at.toISOString(), failed: control.lastSweep.failed } } : {};

export function buildSanitizedPassSummary(
    summary: ToolsSandboxCleanupPassSummary,
): ToolsSandboxCleanupPassSummary {
    return {
        at: toIsoStringSafe(summary.at),
        observed: Math.max(0, Math.trunc(Number(summary.observed) || 0)),
        stopped: Math.max(0, Math.trunc(Number(summary.stopped) || 0)),
        claimed: Math.max(0, Math.trunc(Number(summary.claimed) || 0)),
        completed: Math.max(0, Math.trunc(Number(summary.completed) || 0)),
        failed: Math.max(0, Math.trunc(Number(summary.failed) || 0)),
        waiting: Math.max(0, Math.trunc(Number(summary.waiting) || 0)),
        deferred: Math.max(0, Math.trunc(Number(summary.deferred) || 0)),
        workerHasProvider: Boolean(summary.workerHasProvider),
        openOver5m: Math.max(0, Math.trunc(Number(summary.openOver5m) || 0)),
        oldestOpenSeconds:
            summary.oldestOpenSeconds === null || summary.oldestOpenSeconds === undefined
                ? null
                : Math.max(0, Math.trunc(Number(summary.oldestOpenSeconds) || 0)),
    };
}

type ControllerProbeState = "not_probed" | "alive" | "missing" | "ended" | "unreadable";

async function probeControllerState(
    deps: ToolsSandboxCleanupStatusDeps,
    controllerInstanceId: string | null | undefined,
): Promise<ControllerProbeState> {
    if (!controllerInstanceId) return "not_probed";
    const probe = deps.readControllerStatus
        ?? (deps.duroxideClient
            ? async (id: string) => {
                const st = await deps.duroxideClient!.getStatus(id);
                return typeof st?.status === "string" && st.status.length > 0 ? st.status : null;
            }
            : null);
    if (!probe) return "not_probed";

    try {
        const status = await probe(controllerInstanceId);
        if (typeof status !== "string" || status.trim().length === 0 || status.trim() === "Unknown") {
            return "unreadable";
        }
        const trimmed = status.trim();
        if (trimmed === "NotFound") return "missing";
        if (ENDED_CONTROLLER_STATUS_SET.has(trimmed)) return "ended";
        return "alive";
    } catch {
        // Unreadable never throws and never counts as missing.
        return "unreadable";
    }
}

function classifyReadOnlyReason(params: {
    latestRun: ToolsSandboxCleanupMarkedRunSnapshot | null;
    controllerState: ControllerProbeState;
    hold: ToolsSandboxCleanupHoldSummary | undefined;
    workerVersion: string;
    floor: string;
}): ToolsSandboxCleanupEnsureReason | undefined {
    const { latestRun, controllerState, hold, workerVersion, floor } = params;
    if (latestRun && ACTIVE_RUN_STATUS_SET.has(latestRun.status)) {
        if (controllerState === "unreadable") {
            return "unreadable";
        }
        if (latestRun.status === "paused") {
            return "paused";
        }
        if (controllerState === "alive" || controllerState === "not_probed") {
            return "active";
        }
        if (controllerState === "missing" && runNotBegun({ status: latestRun.status, pausedFrom: latestRun.pausedFrom ?? null })) {
            return undefined;
        }
        return hold ? "held" : undefined;
    }

    if (hold) return "held";
    if (isValidSemver(workerVersion) && isValidSemver(floor) && compareSemver(workerVersion, floor) < 0) {
        return "deferred";
    }
    return undefined;
}

// ─── Status handler & tool definition (read-only) ────────────────────────────

/**
 * Execute the read-only `tools_sandbox_cleanup_status` operation.
 * Enforces the Sandbox Manager caller check, reads the control/health/fleet
 * APIs (plus optional latest marked run and controller status), logs once if
 * any open release exceeds 5 minutes, and returns a strictly sanitized result.
 */
export async function readToolsSandboxCleanupStatus(
    deps: ToolsSandboxCleanupStatusDeps,
    caller: SandboxManagerCallerIdentity | null | undefined,
): Promise<ToolsSandboxCleanupStatusResult> {
    const expectedSessionId = deps.sandboxManagerSessionId ?? SANDBOX_MANAGER_SESSION_ID;
    assertSandboxManagerCaller(caller, expectedSessionId);

    const descriptor = deps.descriptor ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR;

    try {
        const now = deps.now ? deps.now() : undefined;
        const { catalog } = deps;
        if (
            typeof catalog.readSystemWorkflowControl !== "function"
            || typeof catalog.readToolsSandboxCleanupHealth !== "function"
            || typeof catalog.readToolsSandboxWorkerFleetStatus !== "function"
        ) {
            throw new ToolsSandboxCleanupSanitizedError("OTHER");
        }

        const [controlRow, health, fleetStatus, managerSession, latestRun] = await Promise.all([
            catalog.readSystemWorkflowControl(descriptor.ref),
            catalog.readToolsSandboxCleanupHealth({
                ...(deps.failingThreshold !== undefined ? { failingThreshold: deps.failingThreshold } : {}),
                ...(deps.openOverSeconds !== undefined ? { openOverSeconds: deps.openOverSeconds } : {}),
                ...(deps.topErrorCodesLimit !== undefined ? { topErrorCodesLimit: deps.topErrorCodesLimit } : {}),
                ...(now !== undefined ? { now } : {}),
            }),
            catalog.readToolsSandboxWorkerFleetStatus({
                ...(deps.fleetLiveWindowMs !== undefined ? { liveWindowMs: deps.fleetLiveWindowMs } : {}),
                ...(deps.fleetPool !== undefined ? { pool: deps.fleetPool } : {}),
                ...(now !== undefined ? { now } : {}),
            }),
            catalog.getSession(expectedSessionId),
            deps.readLatestMarkedRun ? deps.readLatestMarkedRun(descriptor.ref) : Promise.resolve(null),
        ]);

        const controllerState: ControllerProbeState =
            latestRun && ACTIVE_RUN_STATUS_SET.has(latestRun.status)
                ? await probeControllerState(deps, latestRun.controllerInstanceId)
                : "not_probed";

        const floor =
            controlRow?.minVersion && isValidSemver(controlRow.minVersion)
                ? controlRow.minVersion
                : descriptor.version;

        const effectiveLifetimeId = managerSession?.lifetimeId ?? caller?.lifetimeId ?? null;
        const hold = buildSanitizedHoldSummary(controlRow, effectiveLifetimeId);
        const run = latestRun ? buildSanitizedRunSummary(latestRun) : undefined;
        const lastPass = controlRow?.lastPass ? buildSanitizedPassSummary(controlRow.lastPass) : undefined;

        const reason = classifyReadOnlyReason({
            latestRun,
            controllerState,
            hold,
            workerVersion: descriptor.version,
            floor,
        });

        const queue: ToolsSandboxCleanupQueueStatus = {
            pending: Math.max(0, Math.trunc(Number(health.pending) || 0)),
            inProgress: Math.max(0, Math.trunc(Number(health.inProgress) || 0)),
            failing: Math.max(0, Math.trunc(Number(health.failing) || 0)),
            oldestOpenSeconds:
                health.oldestOpenSeconds === null || health.oldestOpenSeconds === undefined
                    ? null
                    : Math.max(0, Math.trunc(Number(health.oldestOpenSeconds) || 0)),
            openOver5m: Math.max(0, Math.trunc(Number(health.openOver5m) || 0)),
            topErrorCodes: (Array.isArray(health.topErrorCodes) ? health.topErrorCodes : [])
                .slice(0, 5)
                .map((entry) => ({
                    code: sanitizeToolsSandboxCleanupErrorCode(entry?.code),
                    count: Math.max(0, Math.trunc(Number(entry?.count) || 0)),
                })),
        };

        const warningLine = formatOpenReleasesOver5mWarning(queue.openOver5m, queue.oldestOpenSeconds);
        if (warningLine !== null) {
            const log = deps.log ?? ((line: string) => console.warn(line));
            log(warningLine);
        }

        return {
            action: "none",
            ...(reason !== undefined ? { reason } : {}),
            ...(run !== undefined ? { run } : {}),
            ...(hold !== undefined ? { hold } : {}),
            floor,
            fleetNonUniform: Boolean(fleetStatus.fleetNonUniform),
            ...(lastPass !== undefined ? { lastPass } : {}),
            ...lastSweepOf(controlRow),
            passCount: Math.max(0, Math.trunc(Number(controlRow?.passCount) || 0)),
            providerlessPassCount: Math.max(0, Math.trunc(Number(controlRow?.providerlessPassCount) || 0)),
            queue,
        };
    } catch (err) {
        throw toToolsSandboxCleanupSanitizedError(err);
    }
}

/** Build the read-only `tools_sandbox_cleanup_status` tool definition. */
export function createToolsSandboxCleanupStatusTool(
    deps: ToolsSandboxCleanupStatusDeps,
): Tool<any> {
    return defineTool(TOOLS_SANDBOX_CLEANUP_STATUS_TOOL_NAME, {
        description:
            "Sandbox Manager ONLY (read-only): read the ToolsSandbox Cleanup Workflow status, version floor, "
            + "admin hold, fleet uniformity, pass counters, latest pass summary, last provider sweep, and sanitized cleanup queue health "
            + "(counts, ages, and sanitized error codes only; no ids or actor names).",
        parameters: {
            type: "object" as const,
            properties: {},
            additionalProperties: false,
        },
        handler: async (_args: Record<string, unknown>, context: any) => {
            return readToolsSandboxCleanupStatus(deps, context);
        },
    });
}

// ─── Ensure handler & tool definition ────────────────

function snapshotFromRunRow(run: WorkflowRunRow): ToolsSandboxCleanupMarkedRunSnapshot {
    return {
        status: run.status,
        version: typeof run.systemVersion === "string" && run.systemVersion.trim().length > 0
            ? run.systemVersion.trim()
            : "0.0.0",
        startedAt: run.createdAt,
        controllerInstanceId: run.controllerInstanceId,
        pausedFrom: run.pausedFrom ?? null,
        managerLifetimeId: run.systemManagerLifetimeId ?? null,
    };
}

function receiptForRedrive(run: WorkflowRunRow): WorkflowDefinitionReceipt {
    return {
        workflowSessionId: run.workflowSessionId,
        operation: "start",
        state: "published",
        revision: run.revision,
        yamlSha256: run.yamlSha256,
        valid: true,
        irSha256: run.irSha256,
        diagnostics: [],
        publishedRevision: run.revision,
        run: {
            runId: run.runId,
            mode: run.mode,
            controllerInstanceId: run.controllerInstanceId,
            revision: run.revision,
            irSha256: run.irSha256,
        },
    };
}

function isFullDuroxideClient(
    client: unknown,
): client is WorkflowHost["duroxideClient"] {
    if (!client || typeof client !== "object") return false;
    const c = client as Record<string, unknown>;
    return typeof c.startOrchestrationVersioned === "function"
        && typeof c.getStatus === "function"
        && typeof c.enqueueEvent === "function";
}

function resolveEnsureWorkflowHost(deps: ToolsSandboxCleanupEnsureDeps): WorkflowHost | null {
    if (deps.workflowHost) {
        return deps.workflowHost as WorkflowHost;
    }
    const catalogAny = deps.catalog as SessionCatalog & { workflowStore?: () => WorkflowStore };
    const store = deps.store ?? (typeof catalogAny?.workflowStore === "function" ? catalogAny.workflowStore() : null);
    if (!store || !isFullDuroxideClient(deps.duroxideClient)) {
        return null;
    }
    return {
        catalog: deps.catalog as WorkflowHost["catalog"],
        store,
        duroxideClient: deps.duroxideClient,
        scripts: deps.scripts ?? false,
    };
}

function buildEnsureResult(params: {
    action: ToolsSandboxCleanupEnsureAction;
    reason?: ToolsSandboxCleanupEnsureReason;
    run?: WorkflowRunRow | null;
    controlRow: SystemWorkflowControlRow | null;
    managerLifetimeId: string;
    descriptorVersion: string;
    fleetNonUniform: boolean;
    includeHold?: boolean;
}): ToolsSandboxCleanupEnsureResult {
    const floor =
        params.controlRow?.minVersion && isValidSemver(params.controlRow.minVersion)
            ? params.controlRow.minVersion
            : params.descriptorVersion;
    const hold = params.includeHold !== false
        ? buildSanitizedHoldSummary(params.controlRow, params.managerLifetimeId)
        : undefined;
    const run = params.run ? buildSanitizedRunSummary(snapshotFromRunRow(params.run)) : undefined;
    const lastPass = params.controlRow?.lastPass ? buildSanitizedPassSummary(params.controlRow.lastPass) : undefined;
    return {
        action: params.action,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        ...(run !== undefined ? { run } : {}),
        ...(hold !== undefined ? { hold } : {}),
        floor,
        fleetNonUniform: params.fleetNonUniform,
        ...(lastPass !== undefined ? { lastPass } : {}),
        ...lastSweepOf(params.controlRow),
        passCount: Math.max(0, Math.trunc(Number(params.controlRow?.passCount) || 0)),
        providerlessPassCount: Math.max(0, Math.trunc(Number(params.controlRow?.providerlessPassCount) || 0)),
    };
}

async function ensureSystemDefinitionAttached(params: {
    store: WorkflowStore;
    managerSessionId: string;
    lifetimeId: string;
    descriptor: SystemWorkflowDescriptor;
    loaded: ReturnType<typeof loadSystemWorkflow>;
}): Promise<{ definitionId: string; revision: number }> {
    const { store, managerSessionId, lifetimeId, descriptor, loaded } = params;
    const existing = await store.sessionDefinitions.readDefinitionByName(managerSessionId, descriptor.ref);
    if (existing && existing.deletedAt === null && existing.locked && existing.currentRevision >= 1) {
        const currentRev = await store.sessionDefinitions.readRevision(existing.definitionId, existing.currentRevision);
        if (currentRev && currentRev.valid && currentRev.yamlSha256 === loaded.yamlSha256 && currentRev.semver === descriptor.version) {
            return { definitionId: existing.definitionId, revision: existing.currentRevision };
        }
    }
    // The definition-save gate refuses script YAML when scripts are off; install via the internal attach path.
    const operationId = `tools-sandbox-cleanup:attach:${lifetimeId}:${descriptor.version}:${loaded.yamlSha256.slice(0, 16)}`;
    const attached = await store.sessionDefinitions.attachPackage({
        ownerSessionId: managerSessionId,
        name: descriptor.ref,
        yaml: loaded.yaml,
        compiled: loaded.compiled,
        package: {
            packageId: "sdk-mgmt",
            packageName: "pilotswarm",
            semver: descriptor.version,
            sha256: loaded.yamlSha256,
            cardDigest: loaded.cardDigest,
        },
        card: loaded.card as unknown as JsonValue,
        actor: { kind: "system", name: descriptor.ownerAgentId },
        operationId,
        requestSha256: jsonSha256({
            kind: "system_workflow_attach",
            ref: descriptor.ref,
            version: descriptor.version,
            yamlSha256: loaded.yamlSha256,
            cardDigest: loaded.cardDigest,
        }),
        seenBySession: false,
        internalSystemAttach: {
            marker: descriptor.ref,
            managerSessionId,
            managerLifetimeId: lifetimeId,
        },
    });
    return {
        definitionId: attached.receipt.definitionId,
        revision: attached.receipt.revision,
    };
}

/**
 * Execute `tools_sandbox_cleanup_ensure` (design rev 3, Algorithm steps 1–13).
 *
 * Enforces Sandbox Manager caller identity and lifetime, probes an active
 * marked run's controller (never treating unreadable as missing), re-drives a
 * lost dispatch before begin (preserving pre-begin pause), recovers a dead
 * non-paused controller under the fenced lock (rechecking pause under the lock),
 * and admits at most one new run through guarded admission.
 */
export async function ensureToolsSandboxCleanup(
    deps: ToolsSandboxCleanupEnsureDeps,
    caller: SandboxManagerCallerIdentity | null | undefined,
): Promise<ToolsSandboxCleanupEnsureResult> {
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Ensure
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla ManagerRestart
    const expectedSessionId = deps.sandboxManagerSessionId ?? SANDBOX_MANAGER_SESSION_ID;
    assertSandboxManagerCaller(caller, expectedSessionId);

    const descriptor = deps.descriptor ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR;

    try {
        const invocationLifetimeId =
            typeof caller?.lifetimeId === "string" && caller.lifetimeId.trim().length > 0
                ? caller.lifetimeId.trim()
                : null;
        if (!invocationLifetimeId) {
            throw new ToolsSandboxCleanupSanitizedError("STALE_MANAGER_LIFETIME");
        }

        const workflowHost = resolveEnsureWorkflowHost(deps);
        const { catalog } = deps;
        if (
            !workflowHost
            || typeof catalog.getSession !== "function"
            || typeof catalog.readSystemWorkflowControl !== "function"
            || typeof catalog.readToolsSandboxWorkerFleetStatus !== "function"
        ) {
            throw new ToolsSandboxCleanupSanitizedError("OTHER");
        }

        const now = deps.now ? deps.now() : undefined;
        const [managerSession, fleetStatus, initialControlRow, latestRun] = await Promise.all([
            catalog.getSession(expectedSessionId),
            catalog.readToolsSandboxWorkerFleetStatus({
                ...(deps.fleetLiveWindowMs !== undefined ? { liveWindowMs: deps.fleetLiveWindowMs } : {}),
                ...(deps.fleetPool !== undefined ? { pool: deps.fleetPool } : {}),
                ...(now !== undefined ? { now } : {}),
            }),
            catalog.readSystemWorkflowControl(descriptor.ref),
            workflowHost.store.readLatestMarkedRun(descriptor.ref),
        ]);

        const fleetNonUniform = Boolean(fleetStatus.fleetNonUniform);
        const currentLifetimeId =
            typeof managerSession?.lifetimeId === "string" && managerSession.lifetimeId.trim().length > 0
                ? managerSession.lifetimeId.trim()
                : null;
        if (!currentLifetimeId || currentLifetimeId !== invocationLifetimeId) {
            throw new ToolsSandboxCleanupSanitizedError("STALE_MANAGER_LIFETIME");
        }

        const ensurePolicyActor: SystemWorkflowPolicyActor = {
            kind: "manager_ensure",
            marker: descriptor.ref,
            sessionId: expectedSessionId,
        };

        let controlRow = initialControlRow;
        let previousRun: WorkflowRunRow | null = latestRun;
        let didRecover = false;

        // Steps 2–7: inspect and (if needed) re-drive or recover an active marked run.
        if (latestRun && ACTIVE_RUN_STATUS_SET.has(latestRun.status)) {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla ManagerRestart
            if (!latestRun.systemManagerLifetimeId || latestRun.systemManagerLifetimeId !== invocationLifetimeId) {
                throw new ToolsSandboxCleanupSanitizedError("STALE_MANAGER_LIFETIME");
            }
            let controller: WorkflowControllerView;
            try {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Probe
                controller = await inspectWorkflowController(workflowHost, latestRun);
            } catch {
                // Step 3: unreadable status never counts as missing.
                return buildEnsureResult({
                    action: "none",
                    reason: "unreadable",
                    run: latestRun,
                    controlRow,
                    managerLifetimeId: invocationLifetimeId,
                    descriptorVersion: descriptor.version,
                    fleetNonUniform,
                });
            }

            const controllerStatus = typeof controller?.status === "string" ? controller.status.trim() : "";
            if (!controllerStatus || controllerStatus === "Unknown") {
                return buildEnsureResult({
                    action: "none",
                    reason: "unreadable",
                    run: latestRun,
                    controlRow,
                    managerLifetimeId: invocationLifetimeId,
                    descriptorVersion: descriptor.version,
                    fleetNonUniform,
                });
            }

            // Step 5: run has not begun (admitted or paused before begin) and controller is NotFound -> re-drive exact dispatch.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Begin
            if (runNotBegun(latestRun) && controllerStatus === "NotFound") {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Dispatch
                let redriven = true;
                let skippedRun: WorkflowRunRow | null = null;
                await dispatchWorkflowRun(workflowHost, receiptForRedrive(latestRun), {
                    policyActor: ensurePolicyActor,
                    managerLifetimeId: invocationLifetimeId,
                    requireNotBegun: true,
                    onSkipped: (current) => {
                        redriven = false;
                        skippedRun = current;
                    },
                });
                if (redriven) {
                    const afterRedrive = await workflowHost.store.readRun(latestRun.runId) ?? latestRun;
                    return buildEnsureResult({
                        action: "redriven",
                        ...(afterRedrive.status === "paused" ? { reason: "paused" as const } : {}),
                        run: afterRedrive,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }
                const currentRun = skippedRun ?? await workflowHost.store.readRun(latestRun.runId) ?? latestRun;
                if (currentRun.status === "paused") {
                    return buildEnsureResult({
                        action: "none",
                        reason: "paused",
                        run: currentRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }
                if (ACTIVE_RUN_STATUS_SET.has(currentRun.status)) {
                    return buildEnsureResult({
                        action: "none",
                        reason: "active",
                        run: currentRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }
                controlRow = await catalog.readSystemWorkflowControl(descriptor.ref);
                previousRun = currentRun;
            } else {
                // Step 4: paused run is never repaired, replaced, or resumed by ensure.
                if (latestRun.status === "paused") {
                    return buildEnsureResult({
                        action: "none",
                        reason: "paused",
                        run: latestRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }

                // Step 6: controller is alive.
                if (!controller.needsRecovery) {
                    return buildEnsureResult({
                        action: "none",
                        reason: "active",
                        run: latestRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }

                // Step 7: controller ended while non-paused run is still active -> fenced recovery.
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla ControllerDies
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Recover
                const recoverOpId = `ensure:${latestRun.runId}:${invocationLifetimeId}`;
                const recovered = await recoverWorkflowRun(workflowHost, latestRun.runId, {
                    requestedBy: expectedSessionId,
                    operationId: recoverOpId,
                    policyActor: ensurePolicyActor,
                    preservePaused: true,
                    managerLifetimeId: invocationLifetimeId,
                });
                const [afterRecover, refreshedControl] = await Promise.all([
                    workflowHost.store.readRun(latestRun.runId),
                    catalog.readSystemWorkflowControl(descriptor.ref),
                ]);
                controlRow = refreshedControl;
                const currentRun = afterRecover ?? latestRun;

                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla RunFails
                if (recovered.receipt.status === "paused" || currentRun.status === "paused") {
                    // A pause accepted during the controller probe was preserved under the recovery lock.
                    return buildEnsureResult({
                        action: "none",
                        reason: "paused",
                        run: currentRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }
                if (recovered.receipt.action === "dispatched") {
                    return buildEnsureResult({
                        action: "redriven",
                        run: currentRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }
                if (ACTIVE_RUN_STATUS_SET.has(recovered.receipt.status)) {
                    const recoveredControllerStatus =
                        typeof recovered.receipt.controller?.status === "string"
                            ? recovered.receipt.controller.status.trim()
                            : "";
                    const activeReason: ToolsSandboxCleanupEnsureReason =
                        !recoveredControllerStatus || recoveredControllerStatus === "Unknown"
                            ? "unreadable"
                            : "active";
                    return buildEnsureResult({
                        action: "none",
                        reason: activeReason,
                        run: currentRun,
                        controlRow,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }

                didRecover = recovered.receipt.action === "ended" || recovered.receipt.status === "failed";
                previousRun = currentRun;
            }
        }

        // Steps 8–13: no active run left -> verify descriptor/asset, check hold/floor, attach definition, and admit.
        // Compare the version and digest we are about to attest against this process's shipped descriptor.
        if (
            descriptor.ref !== TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.ref
            || descriptor.version !== TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version
            || descriptor.sha256 !== TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256
        ) {
            throw new ToolsSandboxCleanupSanitizedError("DIGEST_MISMATCH");
        }

        const loaded = loadSystemWorkflow(descriptor, deps.loaderOptions);
        if (
            loaded.yamlSha256 !== TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.sha256
            || loaded.compiled.version !== TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version
        ) {
            throw new ToolsSandboxCleanupSanitizedError("DIGEST_MISMATCH");
        }

        // Pre-check immutable/monotonic control-row refusal states before mutating session_workflow_definitions via attach.
        if (controlRow && isSystemWorkflowHeldForLifetime(controlRow, invocationLifetimeId)) {
            const latestMgr = await catalog.getSession(expectedSessionId);
            if (!latestMgr?.lifetimeId || latestMgr.lifetimeId !== invocationLifetimeId) {
                throw new ToolsSandboxCleanupSanitizedError("STALE_MANAGER_LIFETIME");
            }
            return buildEnsureResult({
                action: didRecover ? "recovered" : "none",
                reason: "held",
                run: previousRun,
                controlRow,
                managerLifetimeId: invocationLifetimeId,
                descriptorVersion: descriptor.version,
                fleetNonUniform,
            });
        }
        if (controlRow && isValidSemver(controlRow.minVersion)) {
            const cmp = compareSemver(descriptor.version, controlRow.minVersion);
            if (cmp < 0) {
                const latestMgr = await catalog.getSession(expectedSessionId);
                if (!latestMgr?.lifetimeId || latestMgr.lifetimeId !== invocationLifetimeId) {
                    throw new ToolsSandboxCleanupSanitizedError("STALE_MANAGER_LIFETIME");
                }
                return buildEnsureResult({
                    action: didRecover ? "recovered" : "none",
                    reason: "deferred",
                    run: previousRun,
                    controlRow,
                    managerLifetimeId: invocationLifetimeId,
                    descriptorVersion: descriptor.version,
                    fleetNonUniform,
                });
            }
            if (cmp === 0 && controlRow.minVersionSha256 !== loaded.yamlSha256) {
                throw new ToolsSandboxCleanupSanitizedError("DIGEST_MISMATCH");
            }
        }

        const { definitionId, revision: definitionRevision } = await ensureSystemDefinitionAttached({
            store: workflowHost.store,
            managerSessionId: expectedSessionId,
            lifetimeId: invocationLifetimeId,
            descriptor,
            loaded,
        });

        // Read the monotonic control-row run_generation right before building the start key;
        // admission re-reads and increments it under the control-row FOR UPDATE lock so the key
        // never depends on clock-ordered runs and a concurrent ensure cannot reuse a generation.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla GenerationKey, Start
        controlRow = await catalog.readSystemWorkflowControl(descriptor.ref);
        const nextGeneration = (controlRow?.runGeneration ?? 0) + 1;
        const startKey = `tools-sandbox-cleanup:${invocationLifetimeId}:${nextGeneration}`;
        let started;
        try {
            started = await startSessionWorkflowDefinition(workflowHost, {
                ownerSessionId: expectedSessionId,
                definition: { definitionId, name: descriptor.ref },
                revision: definitionRevision,
                inputs: {},
                notifyParent: true,
                actor: { kind: "system", name: descriptor.ownerAgentId },
                operationId: startKey,
                key: startKey,
                systemStart: {
                    ref: descriptor.ref,
                    version: descriptor.version,
                    yamlSha256: loaded.yamlSha256,
                    managerLifetimeId: invocationLifetimeId,
                    expectedGeneration: nextGeneration,
                },
            });
        } catch (err) {
            if (err instanceof WorkflowStoreError) {
                if (err.code === "SYSTEM_WORKFLOW_HELD") {
                    const freshControl = await catalog.readSystemWorkflowControl(descriptor.ref);
                    return buildEnsureResult({
                        action: didRecover ? "recovered" : "none",
                        reason: "held",
                        run: previousRun,
                        controlRow: freshControl,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                    });
                }
                if (err.code === "SYSTEM_WORKFLOW_DEFERRED") {
                    const freshControl = await catalog.readSystemWorkflowControl(descriptor.ref);
                    return buildEnsureResult({
                        action: didRecover ? "recovered" : "none",
                        reason: "deferred",
                        run: previousRun,
                        controlRow: freshControl,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                    });
                }
                if (err.code === "SYSTEM_WORKFLOW_ACTIVE_RUN_EXISTS") {
                    const [winnerRun, freshControl] = await Promise.all([
                        workflowHost.store.readLatestMarkedRun(descriptor.ref),
                        catalog.readSystemWorkflowControl(descriptor.ref),
                    ]);
                    return buildEnsureResult({
                        action: "none",
                        reason: winnerRun?.status === "paused" ? "paused" : "active",
                        run: winnerRun,
                        controlRow: freshControl,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: false,
                    });
                }
                if (err.code === "SYSTEM_WORKFLOW_STALE_GENERATION") {
                    const [winnerRun, freshControl] = await Promise.all([
                        workflowHost.store.readLatestMarkedRun(descriptor.ref),
                        catalog.readSystemWorkflowControl(descriptor.ref),
                    ]);
                    const reason: ToolsSandboxCleanupEnsureReason | undefined =
                        winnerRun && ACTIVE_RUN_STATUS_SET.has(winnerRun.status)
                            ? (winnerRun.status === "paused" ? "paused" : "active")
                            : (freshControl && isSystemWorkflowHeldForLifetime(freshControl, invocationLifetimeId)
                                ? "held"
                                : undefined);
                    return buildEnsureResult({
                        action: didRecover ? "recovered" : "none",
                        ...(reason !== undefined ? { reason } : {}),
                        run: winnerRun,
                        controlRow: freshControl,
                        managerLifetimeId: invocationLifetimeId,
                        descriptorVersion: descriptor.version,
                        fleetNonUniform,
                        includeHold: reason === "held",
                    });
                }
            }
            throw err;
        }

        const [admittedRun, freshControl] = await Promise.all([
            started.runId
                ? workflowHost.store.readRun(started.runId)
                : workflowHost.store.readLatestMarkedRun(descriptor.ref),
            catalog.readSystemWorkflowControl(descriptor.ref),
        ]);

        if (didRecover) {
            return buildEnsureResult({
                action: "recovered",
                run: admittedRun,
                controlRow: freshControl,
                managerLifetimeId: invocationLifetimeId,
                descriptorVersion: descriptor.version,
                fleetNonUniform,
                includeHold: false,
            });
        }
        if (started.replayed) {
            const reportRun =
                admittedRun && ACTIVE_RUN_STATUS_SET.has(admittedRun.status)
                    ? admittedRun
                    : (await workflowHost.store.readLatestMarkedRun(descriptor.ref)) ?? admittedRun;
            const reason: ToolsSandboxCleanupEnsureReason | undefined =
                reportRun && ACTIVE_RUN_STATUS_SET.has(reportRun.status)
                    ? (reportRun.status === "paused" ? "paused" : "active")
                    : (freshControl && isSystemWorkflowHeldForLifetime(freshControl, invocationLifetimeId)
                        ? "held"
                        : undefined);
            return buildEnsureResult({
                action: "none",
                ...(reason !== undefined ? { reason } : {}),
                run: reportRun,
                controlRow: freshControl,
                managerLifetimeId: invocationLifetimeId,
                descriptorVersion: descriptor.version,
                fleetNonUniform,
                includeHold: reason === "held",
            });
        }
        return buildEnsureResult({
            action: "started",
            run: admittedRun,
            controlRow: freshControl,
            managerLifetimeId: invocationLifetimeId,
            descriptorVersion: descriptor.version,
            fleetNonUniform,
            includeHold: false,
        });
    } catch (err) {
        const safe = toToolsSandboxCleanupSanitizedError(err);
        const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
        const cause = typeof code === "string" ? code : name;
        // The log of the Worker names the code of an error that the manager reads as OTHER. A code has no name of a person or a thing.
        if (safe.code === "OTHER" && safe !== err && typeof cause === "string" && /^\w{3,64}$/.test(cause)) {
            console.warn(`[ToolsSandboxCleanup] The Cleanup run could not be ensured: ${cause}`);
        }
        throw safe;
    }
}

/** Build the `tools_sandbox_cleanup_ensure` tool definition (Sandbox Manager only). */
export function createToolsSandboxCleanupEnsureTool(deps: ToolsSandboxCleanupEnsureDeps): Tool<any> {
    return defineTool(TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME, {
        description:
            "Sandbox Manager ONLY: ensure at most one active ToolsSandbox Cleanup Workflow run exists, "
            + "re-driving a lost pre-begin dispatch or recovering a dead non-paused controller, while "
            + "preserving admin pauses and holds (sanitized counts, ages, and codes only; no ids or actor names).",
        parameters: { type: "object" as const, properties: {}, additionalProperties: false },
        handler: async (_args: Record<string, unknown>, context: any) => ensureToolsSandboxCleanup(deps, context),
    });
}

/** The tools of the Sandbox Manager. */
export function createToolsSandboxCleanupManagerTools(...args: Parameters<typeof createToolsSandboxCleanupManagerToolsUnscoped>): Tool<any>[] {
    return declareBuiltinToolIdentities(createToolsSandboxCleanupManagerToolsUnscoped(...args));
}

function createToolsSandboxCleanupManagerToolsUnscoped(
    options: ToolsSandboxCleanupManagerToolsOptions,
): Tool<any>[] {
    const workflowHost = resolveEnsureWorkflowHost(options);
    const statusDeps: ToolsSandboxCleanupStatusDeps = {
        ...options,
        ...(options.readLatestMarkedRun === undefined && workflowHost
            ? {
                readLatestMarkedRun: async (ref: string) => {
                    const row = await workflowHost.store.readLatestMarkedRun(ref);
                    return row ? snapshotFromRunRow(row) : null;
                },
            }
            : {}),
        ...(options.duroxideClient === undefined && workflowHost
            ? { duroxideClient: workflowHost.duroxideClient }
            : {}),
    };
    return [createToolsSandboxCleanupStatusTool(statusDeps), ...(workflowHost ? [createToolsSandboxCleanupEnsureTool({ ...options, workflowHost })] : [])];
}
