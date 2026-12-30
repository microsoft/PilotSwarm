/**
 * In-process SDK pass handler for the locked ToolsSandbox Cleanup system Workflow
 * (`pilotswarm/tools-sandbox-cleanup`).
 *
 * Registered under `WorkflowRuntimeDeps.systemWorkflowPassHandlers` on every
 * Worker. Runs inside the released `runScript` activity — never as
 * an agent tool and never in a script subprocess.
 *
 * Every output payload and failure text carries only counts, ages, timestamps,
 * booleans, and allowlisted sanitized error codes — never UUIDs, session, run,
 * node, sandbox, allocation, or worker ids, and never actor names.
 */

import { randomUUID } from "node:crypto";
import { compareSemver, isValidSemver } from "./agent-package-format.js";
import type {
    SessionCatalog,
    SystemWorkflowFenceFailureReason,
    SystemWorkflowPassFence,
    ToolsSandboxCleanupPassSummary,
    WriteSystemWorkflowLastPassFencedResult,
} from "./cms.js";
import type {
    ToolsSandboxCleanupBatchResult,
    ToolsSandboxCleanupProcessor,
} from "./tools-sandbox-cleanup.js";
import {
    SANDBOX_MANAGER_SESSION_ID,
    formatOpenReleasesOver5mWarning,
} from "./tools-sandbox-cleanup-manager-tools.js";
import {
    ToolsSandboxCleanupSanitizedError,
    sanitizeToolsSandboxCleanupError,
    type SanitizedToolsSandboxCleanupError,
} from "./tools-sandbox-cleanup-sanitize.js";
import {
    SCRIPT_DEFAULT_TIMEOUT_SECONDS,
    type RuntimeErrorCode,
} from "./workflow/compiler.js";
import { raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import type { JsonValue } from "./workflow/json.js";
import type {
    SystemWorkflowPassContext,
    SystemWorkflowPassHandler,
    SystemWorkflowPassResult,
} from "./workflow/runtime.js";
import type {
    WorkflowNodeExecutionRow,
    WorkflowRunRow,
} from "./workflow/store.js";
import {
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    type SystemWorkflowDescriptor,
} from "./workflow/system-workflows.js";

const DEFAULT_BATCH_LIMIT = 16;
const DEFAULT_MAX_BUDGET_MS = SCRIPT_DEFAULT_TIMEOUT_SECONDS * 1_000;
const DEFAULT_OPEN_OVER_5M_WARN_INTERVAL_MS = 60_000;
/** One pass empties at most so many batches of finished commands. The next pass goes on. */
const EMPTY_BATCHES = 10;

export type ToolsSandboxCleanupPassOutcome = "busy" | "idle" | "retire";

export interface ToolsSandboxCleanupPassSessionMeta {
    readonly sessionKind: string | null;
    readonly parentSessionId: string | null;
    readonly systemRef: string | null;
    readonly lifetimeId: string | null;
    readonly deleted: boolean;
}

export interface ToolsSandboxCleanupPassWorkflowStore {
    readRun(runId: string): Promise<WorkflowRunRow | null>;
    readNodeExecution(nodeExecutionId: string): Promise<WorkflowNodeExecutionRow | null>;
    readSessionSystemMeta(sessionId: string): Promise<ToolsSandboxCleanupPassSessionMeta | null>;
}

export type ToolsSandboxCleanupPassCatalog = Pick<
    SessionCatalog,
    | "createSystemWorkflowControl"
    | "raiseSystemWorkflowFloor"
    | "writeSystemWorkflowLastPass"
    | "writeSystemWorkflowLastPassFenced"
    | "readToolsSandboxCleanupHealth"
    | "readSystemWorkflowControl"
    | "emptyToolsSandboxCalls"
> & {
    workflowStore?: () => ToolsSandboxCleanupPassWorkflowStore;
};

export interface ToolsSandboxCleanupPassHandlerDeps {
    /** Durable catalog for control-row floor/summary writes, cleanup health, and default workflowStore. */
    readonly catalog: ToolsSandboxCleanupPassCatalog;
    /** Optional WorkflowStore override; defaults to `catalog.workflowStore()`. */
    readonly workflowStore?: ToolsSandboxCleanupPassWorkflowStore;
    /** Local cleanup processor invoked on provider Workers (`processOnce`). */
    readonly processor?: Pick<ToolsSandboxCleanupProcessor, "processOnce"> | null;
    /** Optional custom pass runner (takes precedence over `processor.processOnce` when supplied). */
    readonly runProcessOnce?: (opts: {
        ownerToken: string;
        signal: AbortSignal;
        limit: number;
        withSweep?: boolean;
    }) => Promise<ToolsSandboxCleanupBatchResult>;
    /** Whether this Worker registers at least one non-null ToolsSandbox provider. */
    readonly hasProvider: boolean | (() => boolean);
    /** Worker identifier embedded in each pass's unique owner token (`pass:<workerNodeId>:<runId>:<nodeExecutionId>:<uuid>`). */
    readonly workerNodeId: string;
    /** Locked system workflow descriptor (defaults to `TOOLS_SANDBOX_CLEANUP_DESCRIPTOR`). */
    readonly descriptor?: SystemWorkflowDescriptor;
    /** Fixed durable session id of the Sandbox Manager (defaults to `SANDBOX_MANAGER_SESSION_ID`). */
    readonly sandboxManagerSessionId?: string;
    /** Clock for deadlines, summary timestamps, health snapshots, and warning rate limiting. */
    readonly now?: () => Date;
    /** UUID generator for per-invocation owner tokens (defaults to `crypto.randomUUID`). */
    readonly randomUuid?: () => string;
    /** Maximum cleanup items claimed per pass (defaults to 16). */
    readonly batchLimit?: number;
    /** Maximum monotonic budget in ms from durable visit start (defaults to 300_000 ms). */
    readonly maxBudgetMs?: number;
    /** Most time for the look for late releases before the work (default 10 s). */
    readonly lateLookTimeoutMs?: number;
    /** So long a finished command stays after its result is in a saved conversation. Absent: nothing is emptied. */
    readonly callRetentionSeconds?: number;
    /** Optional thresholds forwarded to `readToolsSandboxCleanupHealth`. */
    readonly failingThreshold?: number;
    readonly openOverSeconds?: number;
    /** Minimum interval between 5-minute open-release warning log lines on this Worker (defaults to 60_000 ms). */
    readonly openOver5mWarnIntervalMs?: number;
    /** Warning logger for 5-minute open-release alerts (defaults to `console.warn`). */
    readonly logWarn?: (line: string) => void;
    /** Error logger for sanitized pass failures (defaults to `console.error`). */
    readonly logError?: (line: string) => void;
}

/**
 * Format the per-invocation `lease_owner` token for a Cleanup Workflow pass:
 * `pass:<workerNodeId>:<runId>:<nodeExecutionId>:<uuid>`.
 */
export function formatToolsSandboxCleanupOwnerToken(parts: {
    workerNodeId: string;
    runId: string;
    nodeExecutionId: string;
    uuid?: string;
}): string {
    const workerNodeId = typeof parts.workerNodeId === "string" ? parts.workerNodeId.trim() : "";
    const runId = typeof parts.runId === "string" ? parts.runId.trim() : "";
    const nodeExecutionId = typeof parts.nodeExecutionId === "string" ? parts.nodeExecutionId.trim() : "";
    const rawUuid = parts.uuid !== undefined ? parts.uuid : randomUUID();
    const uuid = typeof rawUuid === "string" ? rawUuid.trim() : "";
    if (!workerNodeId || !runId || !nodeExecutionId || !uuid) {
        throw new ToolsSandboxCleanupSanitizedError("INVALID_INPUT");
    }
    return `pass:${workerNodeId}:${runId}:${nodeExecutionId}:${uuid}`;
}

function sanitizedFailureFromPair(
    sanitized: SanitizedToolsSandboxCleanupError,
    code: RuntimeErrorCode = "execution_failed",
): SystemWorkflowPassResult {
    return {
        error: {
            code,
            message: `${sanitized.code}: ${sanitized.text}`,
            details: { errorCode: sanitized.code },
        },
    };
}

function sanitizedFailure(
    err: unknown,
    code: RuntimeErrorCode = "execution_failed",
): SystemWorkflowPassResult {
    return sanitizedFailureFromPair(sanitizeToolsSandboxCleanupError(err), code);
}

function passOutput(summary: ToolsSandboxCleanupPassSummary): JsonValue {
    return {
        at: summary.at,
        observed: summary.observed,
        stopped: summary.stopped,
        claimed: summary.claimed,
        completed: summary.completed,
        failed: summary.failed,
        waiting: toSafeCount(summary.waiting),
        deferred: summary.deferred,
        workerHasProvider: summary.workerHasProvider,
        openOver5m: summary.openOver5m,
        oldestOpenSeconds: summary.oldestOpenSeconds,
    };
}

function zeroPassSummary(at: Date, workerHasProvider: boolean): ToolsSandboxCleanupPassSummary {
    return {
        at: at.toISOString(),
        observed: 0,
        stopped: 0,
        claimed: 0,
        completed: 0,
        failed: 0,
        waiting: 0,
        deferred: 0,
        workerHasProvider,
        openOver5m: 0,
        oldestOpenSeconds: null,
    };
}

function toSafeCount(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.trunc(n);
}

function passResultForFenceFailure(
    reason: SystemWorkflowFenceFailureReason,
    summary: ToolsSandboxCleanupPassSummary,
): SystemWorkflowPassResult {
    switch (reason) {
        case "run_paused":
        case "run_stopping":
            return { outcome: "idle", output: passOutput(summary) };
        case "stale_manager_lifetime":
            return sanitizedFailure("STALE_MANAGER_LIFETIME", "forbidden");
        case "run_ended":
        case "run_not_current":
            return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
        case "visit_not_pending":
            return sanitizedFailure("INVALID_INPUT", "invalid_input");
        case "control_missing":
        default:
            return sanitizedFailure("OTHER", "execution_failed");
    }
}

function racePassWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    isBudgetTimeout: () => boolean,
): Promise<T> {
    if (signal.aborted) {
        promise.catch(() => {});
        return Promise.reject(
            new ToolsSandboxCleanupSanitizedError(isBudgetTimeout() ? "OPERATION_TIMEOUT" : "ABORTED"),
        );
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            promise.catch(() => {});
            reject(
                new ToolsSandboxCleanupSanitizedError(isBudgetTimeout() ? "OPERATION_TIMEOUT" : "ABORTED"),
            );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            },
        );
    });
}

/**
 * Create the in-process SDK pass handler for `pilotswarm/tools-sandbox-cleanup`.
 * Register the returned handler under `WorkflowRuntimeDeps.systemWorkflowPassHandlers[TOOLS_SANDBOX_CLEANUP_REF]`.
 */
export function createToolsSandboxCleanupPassHandler(
    deps: ToolsSandboxCleanupPassHandlerDeps,
): SystemWorkflowPassHandler {
    const descriptor = deps.descriptor ?? TOOLS_SANDBOX_CLEANUP_DESCRIPTOR;
    const managerSessionId = deps.sandboxManagerSessionId ?? SANDBOX_MANAGER_SESSION_ID;
    const workerNodeId = typeof deps.workerNodeId === "string" ? deps.workerNodeId.trim() : "";
    const batchLimit = Math.max(1, Math.trunc(deps.batchLimit ?? DEFAULT_BATCH_LIMIT));
    const maxBudgetMs = Math.max(1, Math.trunc(deps.maxBudgetMs ?? DEFAULT_MAX_BUDGET_MS));
    const lateLookTimeoutMs = deps.lateLookTimeoutMs ?? 10_000;
    const warnIntervalMs = Math.max(0, Math.trunc(deps.openOver5mWarnIntervalMs ?? DEFAULT_OPEN_OVER_5M_WARN_INTERVAL_MS));
    const clock = deps.now ?? (() => new Date());
    const generateUuid = deps.randomUuid ?? randomUUID;
    const logWarn = deps.logWarn ?? ((line: string) => console.warn(line));
    const logError = deps.logError ?? ((line: string) => console.error(line));
    const safeLogWarn = (line: string): void => {
        try { logWarn(line); } catch {}
    };
    const safeLogError = (line: string): void => {
        try { logError(line); } catch {}
    };

    let lastOpenOver5mWarnAtMs: number | null = null;

    const emitOpenOver5mWarningIfDue = (now: Date, openOver5m: number, oldestOpenSeconds: number | null): void => {
        const line = formatOpenReleasesOver5mWarning(openOver5m, oldestOpenSeconds);
        if (!line) return;
        const nowMs = now.getTime();
        if (lastOpenOver5mWarnAtMs === null || nowMs - lastOpenOver5mWarnAtMs >= warnIntervalMs) {
            lastOpenOver5mWarnAtMs = nowMs;
            safeLogWarn(line);
        }
    };

    /** Removes the content of finished commands. A failure leaves them to the next pass and stops nothing else. */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Empties
    const emptyCalls = async (effectiveDeadlineMs: number, signal: AbortSignal): Promise<void> => {
        const { callRetentionSeconds: kept } = deps;
        if (kept === undefined || !deps.catalog.emptyToolsSandboxCalls) return;
        try {
            for (let batch = 0; batch < EMPTY_BATCHES && !signal.aborted && clock().getTime() < effectiveDeadlineMs; batch += 1) {
                if (await deps.catalog.emptyToolsSandboxCalls(kept) === 0) return;
            }
        } catch (err) {
            const sanitized = sanitizeToolsSandboxCleanupError(err);
            safeLogError(`[ToolsSandboxCleanup] Finished commands keep their content until the next pass (${sanitized.code}): ${sanitized.text}`);
        }
    };

    const checkDeadlineOrAbortBeforeOutcome = (
        effectiveDeadlineMs: number,
        signal: AbortSignal,
    ): SystemWorkflowPassResult | null => {
        const now = clock();
        if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
            return sanitizedFailure("INVALID_INPUT", "invalid_input");
        }
        if (now.getTime() >= effectiveDeadlineMs) {
            return sanitizedFailure("OPERATION_TIMEOUT", "timed_out");
        }
        if (signal.aborted) {
            return sanitizedFailure("ABORTED", "cancelled");
        }
        return null;
    };

    const writeLastPass = async (
        summary: ToolsSandboxCleanupPassSummary,
        workerHasProvider: boolean,
        fence: SystemWorkflowPassFence,
    ): Promise<WriteSystemWorkflowLastPassFencedResult> => {
        const { catalog } = deps;
        if (typeof catalog.writeSystemWorkflowLastPassFenced !== "function") {
            throw new ToolsSandboxCleanupSanitizedError("OTHER");
        }
        return catalog.writeSystemWorkflowLastPassFenced({
            ref: descriptor.ref,
            summary,
            incrementPassCount: true,
            incrementProviderlessCount: !workerHasProvider,
            fence,
            seed: {
                minVersion: descriptor.version,
                minVersionSha256: descriptor.sha256,
            },
        });
    };

    const readHealth = async (now: Date) => {
        const { catalog } = deps;
        if (typeof catalog.readToolsSandboxCleanupHealth !== "function") {
            throw new ToolsSandboxCleanupSanitizedError("OTHER");
        }
        return catalog.readToolsSandboxCleanupHealth({
            ...(deps.failingThreshold !== undefined ? { failingThreshold: deps.failingThreshold } : {}),
            ...(deps.openOverSeconds !== undefined ? { openOverSeconds: deps.openOverSeconds } : {}),
            now,
        });
    };

    return async (context: SystemWorkflowPassContext): Promise<SystemWorkflowPassResult> => {
        try {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla NativeEntry
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Dispatch
            const entryNow = clock();
            if (!(entryNow instanceof Date) || Number.isNaN(entryNow.getTime())) {
                return sanitizedFailure("INVALID_INPUT", "invalid_input");
            }

            if (!workerNodeId) {
                return sanitizedFailure("INVALID_INPUT", "invalid_input");
            }

            const workerHasProvider = Boolean(
                typeof deps.hasProvider === "function" ? deps.hasProvider() : deps.hasProvider,
            );

            // 1a. Marker & mode on context
            if (context.marker !== descriptor.ref) {
                return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
            }
            if (context.mode !== "live") {
                return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
            }
            if (context.nodeId !== descriptor.passStateId) {
                return sanitizedFailure("INVALID_INPUT", "invalid_input");
            }

            const workflowStore = deps.workflowStore ?? deps.catalog.workflowStore?.();
            if (!workflowStore) {
                return sanitizedFailure("OTHER", "execution_failed");
            }

            // Re-read durable run, workflow session, node execution, and manager session.
            const [run, wfSession, node, managerSession] = await Promise.all([
                workflowStore.readRun(context.runId),
                workflowStore.readSessionSystemMeta(context.workflowSessionId),
                workflowStore.readNodeExecution(context.nodeExecutionId),
                workflowStore.readSessionSystemMeta(managerSessionId),
            ]);

            // 1b. Durable marker on both the run and its Workflow session
            if (!run || run.workflowSessionId !== context.workflowSessionId || run.systemRef !== descriptor.ref) {
                return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
            }
            if (
                !wfSession
                || wfSession.deleted
                || wfSession.sessionKind !== "workflow"
                || wfSession.systemRef !== descriptor.ref
                || wfSession.parentSessionId !== managerSessionId
            ) {
                return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
            }

            // 1c. Live mode only (never test runs)
            if (run.mode !== "live") {
                return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
            }

            // 1d. Exact pending visit at the descriptor's pass state
            if (
                !node
                || node.runId !== run.runId
                || node.nodeId !== descriptor.passStateId
                || node.nodeType !== "script"
                || node.state !== "pending"
            ) {
                return sanitizedFailure("INVALID_INPUT", "invalid_input");
            }

            // 1e. Active run status (running or paused only; terminal/unbegun runs refused)
            const isValidStatus = (status: string): boolean => status === "running" || status === "paused";
            if (!isValidStatus(run.status) || !isValidStatus(context.runStatus)) {
                return sanitizedFailure("SYSTEM_WORKFLOW_LOCKED", "forbidden");
            }

            // 1f. Attested manager lifetime equals the Sandbox Manager's current live lifetime
            const attestedLifetime = run.systemManagerLifetimeId ?? null;
            if (
                !attestedLifetime
                || !attestedLifetime.trim()
                || (context.managerLifetimeId !== null && context.managerLifetimeId !== attestedLifetime)
                || !managerSession
                || managerSession.deleted
                || !managerSession.lifetimeId
                || managerSession.lifetimeId !== attestedLifetime
            ) {
                return sanitizedFailure("STALE_MANAGER_LIFETIME", "forbidden");
            }

            // 1g. Monotonic budget from durable visit start to state deadline (300 s)
            const nodeEnteredMs = node.enteredAt instanceof Date ? node.enteredAt.getTime() : Number.NaN;
            const ctxEnteredMs = context.enteredAt instanceof Date ? context.enteredAt.getTime() : Number.NaN;
            const ctxDeadlineMs = context.deadlineAt instanceof Date ? context.deadlineAt.getTime() : Number.NaN;
            if (Number.isNaN(nodeEnteredMs) || Number.isNaN(ctxEnteredMs) || Number.isNaN(ctxDeadlineMs)) {
                return sanitizedFailure("INVALID_INPUT", "invalid_input");
            }
            const durableEnteredMs = Math.min(nodeEnteredMs, ctxEnteredMs);
            const nodeDeadlineMs =
                node.deadlineAt instanceof Date && !Number.isNaN(node.deadlineAt.getTime())
                    ? node.deadlineAt.getTime()
                    : Number.POSITIVE_INFINITY;
            const effectiveDeadlineMs = Math.min(
                ctxDeadlineMs,
                nodeDeadlineMs,
                durableEnteredMs + maxBudgetMs,
            );
            const remainingMs = effectiveDeadlineMs - entryNow.getTime();
            if (remainingMs <= 0) {
                return sanitizedFailure("OPERATION_TIMEOUT", "timed_out");
            }

            // 1h. Abort before any work
            if (context.signal.aborted) {
                return sanitizedFailure("ABORTED", "cancelled");
            }

            // 1i. Pinned version & digest verification
            const pinnedVersion = run.systemVersion ?? null;
            if (
                !pinnedVersion
                || !isValidSemver(pinnedVersion)
                || (context.version !== null && context.version !== pinnedVersion)
            ) {
                return sanitizedFailure("INVALID_INPUT", "invalid_input");
            }

            const versionCmp = compareSemver(pinnedVersion, descriptor.version);
            if (versionCmp > 0) {
                return sanitizedFailure("VERSION_AHEAD", "execution_failed");
            }

            const fence: SystemWorkflowPassFence = {
                runId: run.runId,
                workflowSessionId: run.workflowSessionId,
                nodeExecutionId: node.nodeExecutionId,
                nodeId: descriptor.passStateId,
                managerSessionId,
                managerLifetimeId: attestedLifetime,
            };

            const pausedOrStopping =
                context.runStatus === "paused"
                || run.status === "paused"
                || context.stopping
                || run.stop !== null;

            if (versionCmp < 0) {
                // Paused or stopping runs settle as idle without raising the floor or retiring (PausePreserved).
                if (pausedOrStopping) {
                    return {
                        outcome: "idle",
                        output: passOutput(zeroPassSummary(entryNow, workerHasProvider)),
                    };
                }
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla UpdatePackage
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla RaiseFloor
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Retire
                if (typeof deps.catalog.raiseSystemWorkflowFloor !== "function") {
                    return sanitizedFailure("OTHER", "execution_failed");
                }
                const floorRes = await deps.catalog.raiseSystemWorkflowFloor({
                    ref: descriptor.ref,
                    version: descriptor.version,
                    sha256: descriptor.sha256,
                    fence,
                });
                if (floorRes.outcome === "digest_mismatch") {
                    return sanitizedFailure("DIGEST_MISMATCH", "execution_failed");
                }
                if (floorRes.outcome === "fenced") {
                    return passResultForFenceFailure(
                        floorRes.fenceReason,
                        zeroPassSummary(entryNow, workerHasProvider),
                    );
                }
                const preRetireAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
                if (preRetireAbort) return preRetireAbort;
                return {
                    outcome: "retire",
                    output: passOutput(zeroPassSummary(entryNow, workerHasProvider)),
                };
            }

            // Same version: digest must match descriptor exactly.
            const pinnedSha = run.systemYamlSha256 ?? null;
            if (
                pinnedSha !== descriptor.sha256
                || run.yamlSha256 !== descriptor.sha256
                || (context.yamlSha256 !== null && context.yamlSha256 !== descriptor.sha256)
            ) {
                return sanitizedFailure("DIGEST_MISMATCH", "execution_failed");
            }

            // 1j. Pause or stop on a same-version run settles as idle with zero counts and no work.
            if (pausedOrStopping) {
                const prePauseAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
                if (prePauseAbort) return prePauseAbort;
                return {
                    outcome: "idle",
                    output: passOutput(zeroPassSummary(entryNow, workerHasProvider)),
                };
            }

            // Look for late releases before any work: a provider that never answers uses up the time of the pass.
            // It is only a report, so without an answer the pass goes on.
            const lookedAt = clock();
            const late = await raceWithTimeoutAndSignal(() => readHealth(lookedAt), { timeoutMs: lateLookTimeoutMs, signal: context.signal,
                makeTimeoutError: () => Object.assign(new Error("The look for late releases got no answer."), { code: "OPERATION_TIMEOUT" }) }).catch((err) => {
                const sanitized = sanitizeToolsSandboxCleanupError(err);
                safeLogError(`[ToolsSandboxCleanup] Look for late releases failed, and the pass goes on (${sanitized.code}): ${sanitized.text}`);
                return null;
            });
            if (late) emitOpenOver5mWarningIfDue(lookedAt, toSafeCount(late.openOver5m), late.oldestOpenSeconds);

            // Step 2: Providerless Worker counts a providerless pass, claims nothing, and returns idle.
            if (!workerHasProvider) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla NoProvider
                const preProviderlessAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
                if (preProviderlessAbort) return preProviderlessAbort;
                await emptyCalls(effectiveDeadlineMs, context.signal);
                const health = late ?? await readHealth(lookedAt);
                const summary: ToolsSandboxCleanupPassSummary = {
                    at: lookedAt.toISOString(),
                    observed: 0,
                    stopped: 0,
                    claimed: 0,
                    completed: 0,
                    failed: 0,
                    waiting: 0,
                    deferred: 0,
                    workerHasProvider: false,
                    openOver5m: toSafeCount(health.openOver5m),
                    oldestOpenSeconds: health.oldestOpenSeconds,
                };
                const writeRes = await writeLastPass(summary, false, fence);
                if (!writeRes.applied) {
                    return passResultForFenceFailure(writeRes.fenceReason ?? "run_not_current", summary);
                }
                const postProviderlessAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
                if (postProviderlessAbort) return postProviderlessAbort;
                return { outcome: "idle", output: passOutput(summary) };
            }

            // Step 3: Provider Worker runs one local pass with a fresh owner token and the remaining budget.
            const runPass = deps.runProcessOnce
                ?? (deps.processor
                    ? (opts: { ownerToken: string; signal: AbortSignal; limit: number; withSweep?: boolean }) =>
                        deps.processor!.processOnce(opts)
                    : null);
            if (!runPass) {
                return sanitizedFailure("PROVIDER_UNAVAILABLE", "execution_failed");
            }

            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla RetryEffect
            const ownerToken = formatToolsSandboxCleanupOwnerToken({
                workerNodeId,
                runId: context.runId,
                nodeExecutionId: context.nodeExecutionId,
                uuid: generateUuid(),
            });

            const passAbort = new AbortController();
            let budgetTimedOut = false;
            const onContextAbort = () => {
                if (!passAbort.signal.aborted) {
                    passAbort.abort(context.signal.reason ?? new DOMException("Cleanup pass aborted.", "AbortError"));
                }
            };
            context.signal.addEventListener("abort", onContextAbort, { once: true });
            if (context.signal.aborted) {
                onContextAbort();
            }

            const budgetTimer = setTimeout(() => {
                budgetTimedOut = true;
                if (!passAbort.signal.aborted) {
                    passAbort.abort(new DOMException("Cleanup pass reached its monotonic budget.", "TimeoutError"));
                }
            }, Math.max(1, remainingMs - (clock().getTime() - entryNow.getTime())));
            budgetTimer.unref?.();

            let batch: ToolsSandboxCleanupBatchResult;
            try {
                if (passAbort.signal.aborted) {
                    return sanitizedFailure(
                        budgetTimedOut ? "OPERATION_TIMEOUT" : "ABORTED",
                        budgetTimedOut ? "timed_out" : "cancelled",
                    );
                }
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla Visit
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Visit
                batch = await racePassWithAbort(
                    runPass({
                        ownerToken,
                        signal: passAbort.signal,
                        limit: batchLimit,
                        withSweep: true,
                    }),
                    passAbort.signal,
                    () => budgetTimedOut,
                );
            } catch (err) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Crash
                const sanitized = sanitizeToolsSandboxCleanupError(
                    budgetTimedOut ? "OPERATION_TIMEOUT" : (passAbort.signal.aborted ? "ABORTED" : err),
                );
                const runtimeCode: RuntimeErrorCode =
                    budgetTimedOut
                        ? "timed_out"
                        : (passAbort.signal.aborted ? "cancelled" : "execution_failed");
                safeLogError(`[ToolsSandboxCleanup] Pass failed (${sanitized.code}): ${sanitized.text}`);
                return sanitizedFailureFromPair(sanitized, runtimeCode);
            } finally {
                clearTimeout(budgetTimer);
                context.signal.removeEventListener("abort", onContextAbort);
            }

            if (budgetTimedOut) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Crash
                return sanitizedFailure("OPERATION_TIMEOUT", "timed_out");
            }
            if (passAbort.signal.aborted || context.signal.aborted) {
                return sanitizedFailure("ABORTED", "cancelled");
            }

            await emptyCalls(effectiveDeadlineMs, context.signal);

            // Step 4: Write sanitized summary and counters to the control row.
            const finishedAt = clock();
            const preWriteAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
            if (preWriteAbort) return preWriteAbort;
            const health = await readHealth(finishedAt);
            if (!late) emitOpenOver5mWarningIfDue(finishedAt, toSafeCount(health.openOver5m), health.oldestOpenSeconds);
            const postHealthAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
            if (postHealthAbort) return postHealthAbort;
            const rawFailed = toSafeCount(batch.failed);
            const waiting = Math.min(rawFailed, toSafeCount(batch.waiting));
            const summary: ToolsSandboxCleanupPassSummary = {
                at: finishedAt.toISOString(),
                observed: toSafeCount(batch.observed),
                stopped: toSafeCount(batch.stopped),
                claimed: toSafeCount(batch.claimed),
                completed: toSafeCount(batch.completed),
                failed: rawFailed - waiting,
                waiting,
                deferred: toSafeCount(batch.deferred),
                workerHasProvider: true,
                openOver5m: toSafeCount(health.openOver5m),
                oldestOpenSeconds: health.oldestOpenSeconds,
            };
            const writeRes = await writeLastPass(summary, true, fence);
            if (!writeRes.applied) {
                return passResultForFenceFailure(writeRes.fenceReason ?? "run_not_current", summary);
            }

            // Step 5: Busy if the pass claimed or stopped work, else idle.
            const preOutcomeAbort = checkDeadlineOrAbortBeforeOutcome(effectiveDeadlineMs, context.signal);
            if (preOutcomeAbort) return preOutcomeAbort;
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla PassEnds
            const outcome: ToolsSandboxCleanupPassOutcome =
                summary.claimed > 0 || summary.stopped > 0 ? "busy" : "idle";
            return { outcome, output: passOutput(summary) };
        } catch (err) {
            const sanitized = sanitizeToolsSandboxCleanupError(err);
            safeLogError(`[ToolsSandboxCleanup] Pass failed (${sanitized.code}): ${sanitized.text}`);
            return sanitizedFailureFromPair(sanitized, "execution_failed");
        }
    };
}
