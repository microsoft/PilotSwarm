/**
 * Durable release processor for `tools_sandbox_cleanup`.
 *
 * Executes provider `releaseSession`, `stop` and `release` and workspace
 * `releaseSandbox(...)` calls strictly outside database transactions and outside
 * replayable orchestration code. Retries `RELEASE_UNCONFIRMED` and transient
 * failures with bounded backoff until the host confirms permanent closure.
 */
import { randomUUID } from "node:crypto";
import { isEndedOrchestration } from "./session-status.js";
import {
    askSandbox,
    rowAfter, rowWithoutEnd,
    type CompleteManagedToolCallInput,
} from "./tools-sandbox-journal.js";
import {
    ToolsSandboxError,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    validateToolsSandboxAcquired,
    type ToolsSandboxAcquireRequest,
    type ToolsSandboxBinding,
    type ToolsSandboxCallRef,
    type ToolsSandboxManagedResult,
    type ToolsSandboxMember,
    type ToolsSandboxMemberIdentity,
    type ToolsSandboxMemberRole,
    type ToolsSandboxMode,
    type ToolsSandboxProvider,
    type ToolsSandboxIdentity,
    type ToolsSandboxWorkspace,
    type WorkspaceSandboxReleaseRequest,
    type WorkspaceSandboxReleaseResult,
} from "./tools-sandbox.js";
import { refuseManagedHomeSubFolder, workspaceFolderRefs } from "./tools-sandbox-workspace.js";
import type {
    ManagedSessionConfig,
    SessionOwnerInfo,
    SessionWorkspace,
    WorkspaceProvider,
} from "./types.js";

export type ToolsSandboxCleanupScope = "session" | "resource" | "workspace" | "sandbox";
export type ToolsSandboxCleanupStatus = "pending" | "in_progress" | "completed";

export interface ToolsSandboxCleanupPayload {
    binding?: ToolsSandboxBinding;
    member?: ToolsSandboxMemberIdentity;
    sandboxId?: string;
    owner?: SessionOwnerInfo;
    ownerId?: string;
    lifetime?: ToolsSandboxMode;
    workspaceRef?: string;
    reconcileInterruptedPreparing?: boolean;
    /** Random opaque reservation key minted at reservation; passed only on reconcile release, never logged. */
    reservationKey?: string;
    /** Of a sandbox that is over (scope `sandbox`). */
    sandbox?: ToolsSandboxIdentity;
}

export interface ToolsSandboxCleanupItem {
    cleanupId: number;
    scope: ToolsSandboxCleanupScope;
    sandboxId: string;
    sessionId: string | null;
    lifetimeId: string | null;
    allocationId: string | null;
    providerId: string | null;
    workspaceRef: string | null;
    releasePayload: ToolsSandboxCleanupPayload;
    status: ToolsSandboxCleanupStatus;
    attempts: number;
    nextAttemptAt: Date;
    leaseOwner: string | null;
    leaseExpiresAt: Date | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    /** The release of its pod is confirmed already. */
    podGone?: boolean;
    /** The root whose service keeps the folders of a Shared sandbox (scope `workspace`), if the provider named it. */
    keptBy?: string;
}

export interface ToolsSandboxCleanupFailureInfo {
    errorCode: string;
    errorMessage: string;
    /** Milliseconds until next attempt (computed against DB clock when nextAttemptAt is omitted). */
    retryDelayMs: number;
    /** Optional explicit timestamp (used when a deterministic test clock is injected). */
    nextAttemptAt?: Date;
    /** When true, this requeue is an ordering deferral and must not count as a failed attempt. */
    isDeferral?: boolean;
}

export interface ToolsSandboxCleanupSummary {
    pending: number;
    inProgress: number;
    completed: number;
    failing: number;
}

/** How a program ended. Null: it did not. One that ended never goes on. A missing one never started, or somebody removed it. */
export type EndOfProgram = "completed" | "failed" | "missing";

/** Asks the runtime for it. An error is no end: it goes to the caller. */
export const askForEndOfProgram = (client: { getStatus(orchestrationId: string): Promise<{ status: string }> }) =>
    async (orchestrationId: string): Promise<EndOfProgram | null> => {
        const { status } = await client.getStatus(orchestrationId);
        if (status === "NotFound") return "missing";
        return !isEndedOrchestration(status) ? null : status === "Completed" ? "completed" : "failed";
    };

/** A sandbox whose session can have ended. */
export interface ToolsSandboxToAskFor {
    /** The session with the sandbox. The search goes on after it. */
    readonly after: string;
    readonly memberLifetimeId: string;
    readonly sandboxId: string;
    readonly dedicated: boolean;
    /** The session whose program decides, and this program. Null: a Workflow without an active run needs no answer. */
    readonly sessionId: string;
    readonly lifetimeId: string;
    readonly programId: string | null;
    /** The row says the end, or it says "running" for long. Then a missing program has ended too. */
    readonly mayHaveEnded: boolean;
    /** The row says the end. */
    readonly saysEnded: boolean;
}

export interface ToolsSandboxObservableRunningJobCall {
    readonly sandboxId: string;
    readonly providerId: string;
    readonly sessionId: string;
    readonly lifetimeId: string;
    readonly role: ToolsSandboxMemberRole;
    readonly callId: string;
    readonly turnId: string | null;
    readonly sourceCallId: string;
    readonly toolName?: string;
    readonly inputHash: string;
    readonly effectiveAllocationId: string;
    readonly effectiveStartId: string;
    readonly effectiveLeaseEpoch: number;
    /** Left behind: a Workflow script, or a tool call of one, that is older than any script can be, a call of an ended member of a Shared sandbox, or a stopped one that nobody waits for. */
    readonly cancelRequested?: boolean;
    readonly orderedLongAgo?: boolean;
    readonly outcome?: { readonly end: string | null };
    readonly status?: "pending" | "completed" | "failed" | "cancelled";
    readonly jobTreeState?: "running" | "exited" | "unknown";
    readonly executionClass?: "read" | "write";
}

export interface ToolsSandboxObserveHandleTarget {
    readonly binding: ToolsSandboxBinding;
    readonly member: ToolsSandboxMember;
    readonly currentOwnerId: string | null;
}

export interface ToolsSandboxObserveBatchResult {
    observed: number;
    exited: number;
    lossReported: number;
}

export interface ToolsSandboxCleanupStore {
    /** The sandboxes of sessions that can have ended, with the program that decides. */
    listToolsSandboxesToAskFor?(opts: { providerIds: readonly string[]; limit: number; after: string | null }): Promise<readonly ToolsSandboxToAskFor[]>;
    /** Stops the pod when no command is open, or marks a stopped sandbox as over. Null: not now. `programId`: the one that has ended, or null when it is missing. */
    endToolsSandbox?(sandboxId: string, programId: string | null, now?: Date): Promise<"stopping" | "over" | null>;
    /** Orders the end of the commands of a session that has ended. */
    endCommandsOfSession?(session: { sessionId: string; lifetimeId: string }, programId: string | null, now?: Date): Promise<void>;
    recordEndOfProgram?(session: { sessionId: string; lifetimeId: string }, end: "completed" | "failed"): Promise<void>;
    /** True when it is time for a sweep, for one caller in the whole deployment. */
    claimToolsSandboxSweep?(providerIds: readonly string[]): Promise<Array<{ providerId: string; claim: string }>>;
    recordToolsSandboxSweep?(result: { providerId: string; claim: string; failed: boolean }): Promise<void>;
    /** The owner of a sandbox that is over, and the folders that its pods had. */
    getToolsSandbox?(sandboxId: string): Promise<{ ownerProvider?: string | null; ownerSubject?: string | null; workspaceSpec?: Record<string, unknown> | null } | null>;
    claimToolsSandboxCleanupBatch(opts: {
        sandboxId?: string;
        workerId: string;
        limit: number;
        leaseDurationMs: number;
        providerIds?: readonly string[];
        hasWorkspaceRelease?: boolean;
        workspaceRoots?: readonly string[];
        now?: Date;
    }): Promise<ToolsSandboxCleanupItem[]>;
    renewToolsSandboxCleanupLease?(
        cleanupId: number,
        workerId: string,
        leaseDurationMs: number,
        now?: Date,
    ): Promise<boolean>;
    toolsSandboxMemberStillSaves?(sandboxId: string, lifetimeId: string | null): Promise<boolean>;
    hasPendingToolsSandboxCleanupForSandbox(
        sandboxId: string,
        scopes: readonly ToolsSandboxCleanupScope[],
    ): Promise<boolean>;
    completeToolsSandboxCleanupItem(
        cleanupId: number,
        workerId: string,
        now?: Date,
        opts?: { readonly filesPreserved?: boolean },
    ): Promise<boolean>;
    failToolsSandboxCleanupItem(
        cleanupId: number,
        workerId: string,
        failure: ToolsSandboxCleanupFailureInfo,
    ): Promise<boolean | void>;
    sweepStoppableToolsSandboxes?(opts: {
        providerIds: readonly string[];
        profileIdleTimeouts?: ReadonlyArray<{
            providerId: string;
            profileId: string;
            idleTimeoutSeconds: number;
        }>;
        limit?: number;
        now?: Date;
    }): Promise<{ stoppedSandboxIds: string[] }>;
    /** Claim a bounded rate-limited batch of observable running background job calls. */
    claimObservableRunningManagedJobCalls?(opts: {
        providerIds: readonly string[];
        observeIntervalSeconds?: number;
        limit?: number;
        now?: Date;
    }): Promise<readonly ToolsSandboxObservableRunningJobCall[]>;
    /** Closes the row of a call that nobody waits for, and tells the portal its end. */
    completeManagedToolCall?(input: CompleteManagedToolCallInput): Promise<unknown>;
    /** Pure read-only lookup of the holder member's binding and CURRENT lease epoch (writes nothing). */
    readToolsSandboxObserveHandleTarget?(input: {
        sessionId: string;
        lifetimeId: string;
        role: ToolsSandboxMemberRole;
        expectedAllocationId: string;
        minLeaseEpoch: number;
    }): Promise<ToolsSandboxObserveHandleTarget | null>;
    /** Record proven job exit and settle member writer leases under the sandbox lock. */
    updateManagedToolCallJobTreeState?(
        key: { sandboxId: string; lifetimeId: string; role: ToolsSandboxMemberRole; callId: string },
        jobTreeState: "running" | "exited" | "unknown",
        opts?: {
            readonly expectedObserverFence?: {
                readonly allocationId: string;
                readonly startId: string;
            };
            readonly observedAt?: Date;
        },
    ): Promise<unknown>;
    /** Report confirmed cross-worker ALLOCATION_LOST fenced on the call's allocationId. */
    reportToolsSandboxAllocationLost?(input: {
        readonly sandboxId: string;
        readonly allocationId: string;
        readonly error?: unknown;
        readonly errorCode?: string;
    }): Promise<{ transitioned: boolean; cleanupEnqueued: boolean; sandbox: unknown }>;
}

export interface ToolsSandboxCleanupProcessorOptions {
    catalog: ToolsSandboxCleanupStore;
    getProvider: (providerId: string) => ToolsSandboxProvider | undefined;
    /** Local managed provider IDs registered on this worker so claims skip foreign providers. */
    listLocalProviderIds?: () => readonly string[];
    workspaceProvider?: WorkspaceProvider | null;
    /** Dynamic workspace provider accessor so providers attached after start() reach the cleanup loop. */
    getWorkspaceProvider?: () => WorkspaceProvider | null;
    workerId?: string;
    leaseDurationMs?: number;
    minBackoffMs?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    maxAttemptsBeforeAlert?: number;
    /** Per-call cross-worker observation rate-limit interval in ms (default 10,000 ms). */
    observeIntervalMs?: number;
    /** Per-observation timeout bound in ms so one unreachable pod cannot stall sweeps (default 5,000 ms). */
    observeCallTimeoutMs?: number;
    /** Per-item release timeout bound in ms so a hung release fails retryable and cannot stall the worker (default 60,000 ms). */
    releaseTimeoutMs?: number;
    /** Per-provider listProfiles() timeout bound in ms during idle sweeps (default 10,000 ms). */
    listProfilesTimeoutMs?: number;
    /** Whether a session program that has run has ended or is gone, so that no turn can come any more. Without it, a sandbox is over only when it is deleted. */
    endOfProgram?: (orchestrationId: string) => Promise<EndOfProgram | null>;
    /** Time limit in ms for the sweep of all providers together (default 60,000 ms). */
    sweepTimeoutMs?: number;
    /** Time limit in ms for the search for ended sessions (default 10,000 ms). */
    endSearchTimeoutMs?: number;
    onSessionReleased?: (item: ToolsSandboxCleanupItem) => Promise<void> | void;
    onPoisonItem?: (item: ToolsSandboxCleanupItem, error: { code: string; message: string }) => void;
    /** Callback for background loop claim/sweep errors so failures are never swallowed. */
    onError?: (error: unknown) => void;
    /** Optional deterministic clock override for unit tests; production uses PostgreSQL NOW(). */
    now?: () => Date;
}

export interface ToolsSandboxCleanupBatchResult {
    claimed: number;
    completed: number;
    failed: number;
    waiting: number;
    deferred: number;
    poisoned: number;
    observed: number;
    stopped: number;
}

const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_MIN_BACKOFF_MS = 250;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 16;
const DEFAULT_POISON_THRESHOLD = 10;
/** Default per-call cross-worker observation interval (10 s). */
const DEFAULT_OBSERVE_INTERVAL_MS = 10_000;
/** Default per-observation acquire+lookup timeout bound (5 s). */
const DEFAULT_OBSERVE_CALL_TIMEOUT_MS = 5_000;
/** Default per-item release timeout bound (60 s). */
const DEFAULT_RELEASE_TIMEOUT_MS = 60_000;
const DEFAULT_SWEEP_TIMEOUT_MS = 60_000;
const DEFAULT_END_SEARCH_TIMEOUT_MS = 10_000;
/** A combined provider waits up to 10 s for one that hangs, and then gives the roots of the others. So this must be clearly longer. */
const LIST_ROOTS_TIMEOUT_MS = 15_000;
/** Default per-provider listProfiles() timeout bound during idle sweeps (10 s). */
const DEFAULT_LIST_PROFILES_TIMEOUT_MS = 10_000;

/**
 * Race an async provider/workspace operation against an explicit timeout and/or AbortSignal.
 * - Always attaches rejection handlers to the underlying promise so an abandoned hung call
 *   can never trigger an unhandledRejection later.
 * - Always aborts the child signal on timeout or outer abort and clears all timers/listeners.
 */
function raceWithTimeoutAndSignal<T>(
    run: (childSignal: AbortSignal) => Promise<T>,
    opts: {
        timeoutMs?: number;
        signal?: AbortSignal;
        makeTimeoutError?: () => Error;
        makeAbortError?: (reason: unknown) => Error;
    },
): Promise<T> {
    const childAbort = new AbortController();
    const makeAbort = opts.makeAbortError ?? ((reason: unknown) =>
        reason instanceof Error ? reason : Object.assign(new Error(String(reason ?? "Operation aborted.")), { code: "ABORTED" }));

    if (opts.signal?.aborted) {
        const err = makeAbort(opts.signal.reason);
        childAbort.abort(err);
        return Promise.reject(err);
    }

    return new Promise<T>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (opts.signal) {
                opts.signal.removeEventListener("abort", onOuterAbort);
            }
        };

        const finishResolve = (val: T) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
        };

        const finishReject = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        const onOuterAbort = () => {
            const err = makeAbort(opts.signal?.reason);
            if (!childAbort.signal.aborted) childAbort.abort(err);
            finishReject(err);
        };

        if (opts.signal) {
            opts.signal.addEventListener("abort", onOuterAbort, { once: true });
        }

        if (typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
            timer = setTimeout(() => {
                const err = opts.makeTimeoutError
                    ? opts.makeTimeoutError()
                    : Object.assign(new Error(`Operation timed out after ${opts.timeoutMs} ms.`), { code: "OPERATION_TIMEOUT" });
                if (!childAbort.signal.aborted) childAbort.abort(err);
                finishReject(err);
            }, opts.timeoutMs);
            timer.unref?.();
        }

        let opPromise: Promise<T>;
        try {
            opPromise = Promise.resolve(run(childAbort.signal));
        } catch (syncErr) {
            finishReject(syncErr);
            return;
        }
        // Always consume both outcomes so an abandoned promise never causes unhandledRejection.
        opPromise.then(finishResolve, finishReject);
    });
}

function computeBackoffMs(
    attempts: number,
    minBackoffMs: number,
    baseBackoffMs: number,
    maxBackoffMs: number,
    retryAfterMs?: number,
): number {
    const floor = Math.max(1, Math.round(minBackoffMs));
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
        return Math.min(maxBackoffMs, Math.max(floor, Math.round(retryAfterMs)));
    }
    const exponent = Math.max(0, Math.min(10, attempts - 1));
    return Math.min(maxBackoffMs, Math.max(floor, baseBackoffMs * (2 ** exponent)));
}

function extractErrorDetails(err: unknown): { code: string; message: string; retryAfterMs?: number } {
    if (isToolsSandboxProviderError(err) || isToolsSandboxError(err)) {
        return {
            code: err.code,
            message: err.message,
            retryAfterMs: err.retryAfterMs,
        };
    }
    if (err && typeof err === "object") {
        const obj = err as { code?: unknown; message?: unknown; retryAfterMs?: unknown };
        return {
            code: typeof obj.code === "string" && obj.code.length > 0 ? obj.code : "CLEANUP_FAILED",
            message: typeof obj.message === "string" ? obj.message : String(err),
            retryAfterMs: typeof obj.retryAfterMs === "number" ? obj.retryAfterMs : undefined,
        };
    }
    return { code: "CLEANUP_FAILED", message: String(err) };
}

function isWaitingReleaseError(err: unknown, details: { code: string }): boolean {
    if (details.code !== "RELEASE_UNCONFIRMED") return false;
    if (isToolsSandboxProviderError(err) || isToolsSandboxError(err)) {
        return err.retryable === true;
    }
    if (err && typeof err === "object" && "retryable" in err) {
        return (err as { retryable?: unknown }).retryable === true;
    }
    return false;
}

export class ToolsSandboxCleanupProcessor {
    private readonly _catalog: ToolsSandboxCleanupStore;
    private readonly _getProvider: (providerId: string) => ToolsSandboxProvider | undefined;
    private readonly _listLocalProviderIds?: () => readonly string[];
    private readonly _workspaceProvider: WorkspaceProvider | null;
    private readonly _getWorkspaceProvider?: () => WorkspaceProvider | null;
    private readonly _workerId: string;
    private readonly _leaseDurationMs: number;
    private readonly _minBackoffMs: number;
    private readonly _baseBackoffMs: number;
    private readonly _maxBackoffMs: number;
    private readonly _maxAttemptsBeforeAlert: number;
    private readonly _observeIntervalMs: number;
    private readonly _observeCallTimeoutMs: number;
    private readonly _releaseTimeoutMs: number;
    private readonly _listProfilesTimeoutMs: number;
    private readonly _sweepTimeoutMs: number;
    private readonly _endSearchTimeoutMs: number;
    private readonly _endOfProgram?: (orchestrationId: string) => Promise<EndOfProgram | null>;
    /** The session up to which the search for ended programs has come. */
    private _askedUpTo = "";
    private readonly _onSessionReleased?: (item: ToolsSandboxCleanupItem) => Promise<void> | void;
    private readonly _onPoisonItem?: (item: ToolsSandboxCleanupItem, error: { code: string; message: string }) => void;
    private readonly _onError?: (error: unknown) => void;
    private readonly _now?: () => Date;
    /** Short-TTL per-provider cache for listProfiles() idle timeouts. */
    private readonly _profileIdleTimeoutCache = new Map<string, {
        expiresAtMs: number;
        entries: Array<{ providerId: string; profileId: string; idleTimeoutSeconds: number }>;
    }>();
    private readonly _profileCacheTtlMs = 30_000;

    constructor(options: ToolsSandboxCleanupProcessorOptions) {
        this._catalog = options.catalog;
        this._getProvider = options.getProvider;
        this._listLocalProviderIds = options.listLocalProviderIds;
        this._workspaceProvider = options.workspaceProvider ?? null;
        this._getWorkspaceProvider = options.getWorkspaceProvider;
        this._workerId = options.workerId ?? `cleanup-${randomUUID()}`;
        this._leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
        this._minBackoffMs = options.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
        this._baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
        this._maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
        this._maxAttemptsBeforeAlert = options.maxAttemptsBeforeAlert ?? DEFAULT_POISON_THRESHOLD;
        this._observeIntervalMs = Math.max(50, Math.round(options.observeIntervalMs ?? DEFAULT_OBSERVE_INTERVAL_MS));
        this._observeCallTimeoutMs = Math.max(50, Math.round(options.observeCallTimeoutMs ?? DEFAULT_OBSERVE_CALL_TIMEOUT_MS));
        this._releaseTimeoutMs = Math.max(20, Math.round(options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS));
        this._listProfilesTimeoutMs = Math.max(20, Math.round(options.listProfilesTimeoutMs ?? DEFAULT_LIST_PROFILES_TIMEOUT_MS));
        this._sweepTimeoutMs = Math.max(20, Math.round(options.sweepTimeoutMs ?? DEFAULT_SWEEP_TIMEOUT_MS));
        this._endSearchTimeoutMs = Math.max(20, Math.round(options.endSearchTimeoutMs ?? DEFAULT_END_SEARCH_TIMEOUT_MS));
        this._endOfProgram = options.endOfProgram;
        this._onSessionReleased = options.onSessionReleased;
        this._onPoisonItem = options.onPoisonItem;
        this._onError = options.onError;
        this._now = options.now;
    }

    private _currentWorkspaceProvider(): WorkspaceProvider | null {
        return this._getWorkspaceProvider ? (this._getWorkspaceProvider() ?? null) : this._workspaceProvider;
    }

    /**
     * Sweep idle and terminal-Dedicated running sandboxes belonging to locally
     * registered managed providers and transition eligible rows to `stopping`.
     * No-op when no local managed providers exist (zero polling on Worker-only stamps).
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla SweepStoppableToolsSandboxes
    async sweepIdleSandboxes(opts?: { limit?: number; now?: Date; signal?: AbortSignal }): Promise<{ stopped: number; stoppedSandboxIds: string[] }> {
        if (typeof this._catalog.sweepStoppableToolsSandboxes !== "function") {
            return { stopped: 0, stoppedSandboxIds: [] };
        }
        const localProviderIds = this._listLocalProviderIds
            ? [...this._listLocalProviderIds()].filter((id) => id && id !== "null")
            : [];
        if (localProviderIds.length === 0) {
            return { stopped: 0, stoppedSandboxIds: [] };
        }
        const signal = opts?.signal;
        if (signal?.aborted) {
            return { stopped: 0, stoppedSandboxIds: [] };
        }
        const nowMs = (opts?.now ?? (this._now ? this._now() : new Date())).getTime();
        const profileIdleTimeouts: Array<{ providerId: string; profileId: string; idleTimeoutSeconds: number }> = [];
        for (const providerId of localProviderIds) {
            if (signal?.aborted) break;
            const cached = this._profileIdleTimeoutCache.get(providerId);
            if (cached && nowMs < cached.expiresAtMs) {
                profileIdleTimeouts.push(...cached.entries);
                continue;
            }
            const provider = this._getProvider(providerId);
            if (!provider) continue;
            try {
                // Bound provider.listProfiles() so a hung provider only pauses idle
                // stop for that provider on this tick without blocking releases or other providers.
                const profiles = await raceWithTimeoutAndSignal(
                    () => provider.listProfiles(),
                    {
                        timeoutMs: this._listProfilesTimeoutMs,
                        signal,
                        makeTimeoutError: () => Object.assign(
                            new Error(`Provider "${providerId}" listProfiles() timed out after ${this._listProfilesTimeoutMs} ms.`),
                            { code: "LIST_PROFILES_TIMEOUT" },
                        ),
                    },
                );
                const entries: Array<{ providerId: string; profileId: string; idleTimeoutSeconds: number }> = [];
                for (const profile of profiles) {
                    // Enforce the >= 60 s idle timeout floor directly in the sweep because
                    // provider.listProfiles() returns raw provider objects without validateToolsSandboxProfile.
                    if (typeof profile.idleTimeoutSeconds === "number"
                        && Number.isInteger(profile.idleTimeoutSeconds)
                        && profile.idleTimeoutSeconds >= 60) {
                        entries.push({
                            providerId,
                            profileId: profile.profileId,
                            idleTimeoutSeconds: profile.idleTimeoutSeconds,
                        });
                    }
                }
                this._profileIdleTimeoutCache.set(providerId, {
                    expiresAtMs: nowMs + this._profileCacheTtlMs,
                    entries,
                });
                profileIdleTimeouts.push(...entries);
            } catch (err) {
                this._onError?.(err);
            }
        }
        if (signal?.aborted) {
            return { stopped: 0, stoppedSandboxIds: [] };
        }
        const explicitNow = opts?.now ?? (this._now ? this._now() : undefined);
        const res = await this._catalog.sweepStoppableToolsSandboxes({
            providerIds: localProviderIds,
            profileIdleTimeouts,
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
            ...(explicitNow ? { now: explicitNow } : {}),
        });
        return {
            stopped: res.stoppedSandboxIds.length,
            stoppedSandboxIds: res.stoppedSandboxIds,
        };
    }

    /**
     * Observe completed write calls whose background job tree may have exited
     * on its own (for idle, dehydrated, finished sub-agent, or completed Workflow-step
     * holders). Runs strictly outside every DB transaction and sandbox lock, only for
     * locally registered managed providers (0 SQL statements on Worker-only stamps).
     *
     * Uses a dedicated read-only observe path (never the dispatcher's reconcile acquire):
     *   - Reads the holder's CURRENT lease epoch without writing any epoch/owner change.
     *   - Calls `provider.acquire(..., intent: "reconcile")` at that exact epoch with no
     *     workspace and no expectedStartId, and never reports ALLOCATION_LOST or writes startId.
     *   - Any refusal/error means do nothing (keep row).
     *   - Proven startId mismatch marks the call unknown under the sandbox lock.
     *   - Proven exit (`completed`+`exited`, `unknown`+`exited`, or `notStarted`) calls
     *     `updateManagedToolCallJobTreeState(..., "exited")` with the stale-claim fence.
     *
     * Bounded wait: Cleanup run wait (2 s busy, 10 s idle) + `observeIntervalMs`.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla PassAsks
    async observeRunningJobs(opts?: {
        limit?: number;
        signal?: AbortSignal;
        now?: Date;
    }): Promise<ToolsSandboxObserveBatchResult> {
        const result: ToolsSandboxObserveBatchResult = { observed: 0, exited: 0, lossReported: 0 };
        if (typeof this._catalog.claimObservableRunningManagedJobCalls !== "function"
            || typeof this._catalog.readToolsSandboxObserveHandleTarget !== "function"
            || typeof this._catalog.updateManagedToolCallJobTreeState !== "function") {
            return result;
        }
        const localProviderIds = this._listLocalProviderIds
            ? [...this._listLocalProviderIds()].filter((id) => id && id !== "null")
            : [];
        if (localProviderIds.length === 0) {
            return result;
        }
        const signal = opts?.signal ?? new AbortController().signal;
        if (signal.aborted) return result;

        const explicitNow = opts?.now ?? (this._now ? this._now() : undefined);
        const claimed = await this._catalog.claimObservableRunningManagedJobCalls({
            providerIds: localProviderIds,
            observeIntervalSeconds: this._observeIntervalMs / 1_000,
            limit: opts?.limit ?? DEFAULT_BATCH_LIMIT,
            ...(explicitNow ? { now: explicitNow } : {}),
        });
        if (claimed.length === 0) return result;

        for (const call of claimed) {
            if (signal.aborted) break;
            const provider = this._getProvider(call.providerId);
            if (!provider) continue;

            // Read-only holder target check (writes NOTHING: no epoch advance, no owner change).
            let target: ToolsSandboxObserveHandleTarget | null = null;
            try {
                target = await this._catalog.readToolsSandboxObserveHandleTarget({
                    sessionId: call.sessionId,
                    lifetimeId: call.lifetimeId,
                    role: call.role,
                    expectedAllocationId: call.effectiveAllocationId,
                    minLeaseEpoch: call.effectiveLeaseEpoch,
                });
            } catch {
                continue;
            }
            if (!target) continue;

            // Bound each observation with a per-call timeout so one unreachable pod
            // cannot hold up idle stops or cleanup items.
            const callSignal = AbortSignal.any([signal, AbortSignal.timeout(this._observeCallTimeoutMs)]);

            // Only when the provider explicitly declares allocationLossVisibleFromAnyWorker === true
            // may the observer report an ALLOCATION_LOST answer for the call's own allocation through the
            // normal allocation-loss path (fenced on allocationId so a late answer for a superseded
            // allocation reports nothing). Providers omitting the flag (or setting false) stay untouched.
            const reportCrossWorkerAllocationLoss = async (err: unknown): Promise<boolean> => {
                if (provider.allocationLossVisibleFromAnyWorker !== true) return false;
                if (!isToolsSandboxProviderError(err) || err.code !== "ALLOCATION_LOST") return false;
                if (typeof this._catalog.reportToolsSandboxAllocationLost !== "function") return false;
                try {
                    const rep = await this._catalog.reportToolsSandboxAllocationLost({
                        sandboxId: call.sandboxId,
                        allocationId: call.effectiveAllocationId,
                        error: err,
                        errorCode: "ALLOCATION_LOST",
                    });
                    if (rep?.transitioned) {
                        result.lossReported += 1;
                        return true;
                    }
                } catch {
                    // Fenced on allocationId: stale/late loss for a superseded allocation -> do nothing.
                }
                return false;
            };

            // Dedicated read-only reconcile acquire at the holder's exact CURRENT epoch
            // (no workspace, no expectedStartId, no completeToolsSandboxAcquire).
            // Validate the acquired handle via validateToolsSandboxAcquired; validation error = do nothing.
            const acquireReq: ToolsSandboxAcquireRequest = {
                binding: target.binding,
                member: target.member,
                catalog: { ref: "", digest: "" },
                intent: "reconcile",
                signal: callSignal,
            };
            let acquired: ReturnType<typeof validateToolsSandboxAcquired> | null = null;
            try {
                const rawAcquired = await raceWithTimeoutAndSignal(
                    () => provider.acquire(acquireReq),
                    { signal: callSignal },
                );
                acquired = validateToolsSandboxAcquired(call.providerId, acquireReq, rawAcquired);
            } catch (acquireErr) {
                // Report ALLOCATION_LOST ONLY if provider declared allocationLossVisibleFromAnyWorker === true.
                await reportCrossWorkerAllocationLoss(acquireErr);
                // Every other refusal/error (STALE_EPOCH, PROVIDER_UNAVAILABLE, timeout, invalid handle) -> do nothing, until the order is old.
                if (!call.orderedLongAgo) continue;
            }
            if (acquired && acquired.kind !== "managed") continue;
            if (acquired) result.observed += 1;

            const ref: ToolsSandboxCallRef = {
                callId: call.callId,
                turnId: call.turnId,
                sourceCallId: call.sourceCallId,
                member: {
                    sessionId: call.sessionId,
                    lifetimeId: call.lifetimeId,
                    role: call.role,
                    leaseEpoch: call.effectiveLeaseEpoch,
                },
                allocationId: call.effectiveAllocationId,
                startId: call.effectiveStartId,
                inputHash: call.inputHash,
            };

            const fence = { allocationId: call.effectiveAllocationId, startId: call.effectiveStartId };
            const managed = acquired;
            const asked = !managed ? { failed: null } : await askSandbox<typeof managed>({
                callStartId: call.effectiveStartId,
                handle: managed,
                fresh: true,
                // With the epoch of the holder, so nobody loses a channel.
                ...(call.cancelRequested ? { cancel: ({ sandbox }) => raceWithTimeoutAndSignal(() => sandbox.cancel(ref, callSignal), { signal: callSignal }) } : {}),
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Answer
                look: ({ sandbox }) => raceWithTimeoutAndSignal(() => sandbox.lookup(ref, callSignal), { signal: callSignal }),
                takeFresh: async () => {
                    const again = validateToolsSandboxAcquired(call.providerId, acquireReq, await raceWithTimeoutAndSignal(() => provider.acquire(acquireReq), { signal: callSignal }));
                    if (again.kind !== "managed") throw new Error("The sandbox gave no managed channel.");
                    return again;
                },
            });
            if ("gone" in asked) await reportCrossWorkerAllocationLoss(asked.gone);
            const { sandboxId, lifetimeId, role, callId, executionClass = "write", status = "completed", jobTreeState = "running" } = call;
            const answer = "answer" in asked ? asked.answer : null;
            // The one who ordered the end of an open call of a turn did not close its row, so he died. Nobody waits for it any more.
            // Without an end the next pass asks again, but not for ever: the portal shows an open call as running. "It still runs" is no end.
            const gone = "gone" in asked;
            const row = (answer && rowAfter({ status, executionClass, jobTreeState, cancelRequested: call.cancelRequested, outcome: call.outcome }, answer))
                ?? (call.cancelRequested && (gone || call.orderedLongAgo) ? rowWithoutEnd({ ...call, status, executionClass }, answer?.tree ?? "unknown") : null);
            if (row === null) continue;
            const { tree, close } = row;
            const key = { sandboxId, lifetimeId, role, callId };
            try {
                const own = close?.status === "completed" ? close.outcome as ToolsSandboxManagedResult : null;
                const changed = close
                    ? await this._catalog.completeManagedToolCall?.({ ...key, executionClass, status: close.status, jobTreeState: tree, outcome: close.outcome, noActivity: !gone && !answer?.end,
                        exitCode: own?.exitCode ?? null, outputHandle: own?.outputHandle ?? null })
                    : await this._catalog.updateManagedToolCallJobTreeState(key, tree, { expectedObserverFence: fence, ...(explicitNow ? { observedAt: explicitNow } : {}) });
                if (changed && tree === "exited") result.exited += 1;
            } catch {
                // The database did not answer. The next sweep looks again.
            }
        }

        return result;
    }

    /**
     * Gives the sandboxes of sessions that are over back. Only the end of its program ends a session, because every message to it is
     * then refused. Its row can say "completed" while a schedule goes on, and it can miss the end. In a Shared sandbox, only the
     * commands of the session end. Gives the Dedicated sandboxes that can end now, each with its program.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxOver.tla EndSandbox, PassTakesPod
    private async _sandboxesOfEndedSessions(limit: number, signal: AbortSignal): Promise<Array<[sandboxId: string, programId: string | null]>> {
        const providerIds = this._listLocalProviderIds?.() ?? [], over: Array<[string, string | null]> = [];
        if (!this._endOfProgram || providerIds.length === 0 || signal.aborted) return over;
        await raceWithTimeoutAndSignal(async (within) => {
            const list = async (after: string | null) => await this._catalog.listToolsSandboxesToAskFor?.({ providerIds, limit, after }) ?? [];
            const others = await list(this._askedUpTo);
            this._askedUpTo = others.length < limit ? "" : others[others.length - 1].after;
            const looks = await Promise.allSettled([...await list(null), ...others].map(async (one) => {
                const end = one.programId === null ? "missing" : await this._endOfProgram!(one.programId);
                if (end === null || (end === "missing" && !one.mayHaveEnded) || within.aborted) return;
                if (end !== "missing" && !one.saysEnded) await this._catalog.recordEndOfProgram!(one, end);
                const programId = end === "missing" ? null : one.programId;
                await this._catalog.endCommandsOfSession!({ sessionId: one.after, lifetimeId: one.memberLifetimeId }, programId, this._now?.());
                if (one.dedicated) over.push([one.sandboxId, programId]);
            }));
            const failed = looks.find((look) => look.status === "rejected");
            if (failed) throw failed.reason;
        }, { timeoutMs: this._endSearchTimeoutMs, signal, makeTimeoutError: () => Object.assign(new Error("The search for ended sessions got no answer."), { code: "OPERATION_TIMEOUT" }) })
            .catch((err) => this._onError?.(err));
        return over;
    }

    /** Once a minute for each provider in the whole deployment, asks the providers of this Worker to look for compute that they lost. */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla ProviderSweep
    private async _sweepProviders(signal: AbortSignal): Promise<void> {
        const ids = (this._listLocalProviderIds?.() ?? []).filter((id) => typeof this._getProvider(id)?.sweep === "function");
        if (ids.length === 0) return;
        const due = await raceWithTimeoutAndSignal(async () => await this._catalog.claimToolsSandboxSweep?.(ids), { timeoutMs: this._endSearchTimeoutMs, signal }) ?? [];
        await Promise.all(due.map(async ({ providerId, claim }) => {
            let failed = false;
            await raceWithTimeoutAndSignal(async (sweepSignal) => await this._getProvider(providerId)!.sweep!({ signal: sweepSignal }), {
                timeoutMs: this._sweepTimeoutMs,
                signal,
                makeTimeoutError: () => Object.assign(new Error(`The sweep of provider "${providerId}" timed out.`), { code: "OPERATION_TIMEOUT" }),
            }).catch((err) => {
                failed = true;
                if (!signal.aborted) this._onError?.(err);
            });
            if (!signal.aborted) await this._catalog.recordToolsSandboxSweep?.({ providerId, claim, failed }).catch((err) => this._onError?.(err));
        }));
    }

    /**
     * Claim due cleanup items in a short transaction, execute each provider or
     * workspace release strictly outside any database transaction (with batch-wide
     * lease renewal), and commit completion or floored retry backoff in a separate
     * short transaction.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ClaimToolsSandboxCleanupBatch
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ReleaseAllocationWithoutDiscovery
    async processOnce(opts?: { limit?: number; signal?: AbortSignal; ownerToken?: string; /** Only the rows of this sandbox, without the sweeps. */ sandboxId?: string; /** Also ask the providers to sweep, if it is time. */ withSweep?: boolean }): Promise<ToolsSandboxCleanupBatchResult> {
        const signal = opts?.signal ?? new AbortController().signal;
        // Beside the queue, so that it does not take its time.
        const sweep = opts?.withSweep ? this._sweepProviders(signal).catch((err) => this._onError?.(err)) : undefined;
        try {
            return await this._processQueue(opts);
        } finally {
            await sweep;
        }
    }

    private async _processQueue(opts?: { limit?: number; signal?: AbortSignal; ownerToken?: string; sandboxId?: string }): Promise<ToolsSandboxCleanupBatchResult> {
        const explicitNow = this._now ? this._now() : undefined;
        const limit = opts?.limit ?? DEFAULT_BATCH_LIMIT;
        const signal = opts?.signal ?? new AbortController().signal;
        const rawOwnerToken = opts?.ownerToken !== undefined ? opts.ownerToken : this._workerId;
        if (typeof rawOwnerToken !== "string" || rawOwnerToken.trim().length === 0) {
            throw new ToolsSandboxError({
                code: "INVALID_INPUT",
                retryable: false,
                message: "ToolsSandboxCleanupProcessor.processOnce ownerToken must be a non-empty string.",
            });
        }
        const ownerToken = rawOwnerToken.trim();
        const localProviderIds = this._listLocalProviderIds ? [...this._listLocalProviderIds()] : undefined;
        const currentWorkspaceProvider = this._currentWorkspaceProvider();
        const hasWorkspaceRelease = typeof currentWorkspaceProvider?.releaseSandbox === "function";

        let observed = 0;
        let stopped = 0;
        // Before the look at the commands, which ends those of an ended session in this pass. The search has a short time limit of its own.
        const over = opts?.sandboxId ? [] : await this._sandboxesOfEndedSessions(limit, signal);

        // Observe completed write calls whose background job trees exited by themselves
        // BEFORE sweeping idle/terminal stops so freed sandboxes can stop in the very same sweep.
        if (!opts?.sandboxId && !signal.aborted && localProviderIds && localProviderIds.length > 0
            && typeof this._catalog.claimObservableRunningManagedJobCalls === "function") {
            try {
                const observeRes = await this.observeRunningJobs({ limit, signal, ...(explicitNow ? { now: explicitNow } : {}) });
                observed = observeRes.observed;
            } catch (err) {
                this._onError?.(err);
            }
        }

        if (!opts?.sandboxId && !signal.aborted && localProviderIds && localProviderIds.length > 0
            && typeof this._catalog.sweepStoppableToolsSandboxes === "function") {
            try {
                const sweepRes = await this.sweepIdleSandboxes({ limit, signal, ...(explicitNow ? { now: explicitNow } : {}) });
                stopped = sweepRes.stopped;
            } catch (err) {
                this._onError?.(err);
            }
        }

        // After the look at the commands: a pod that stops gives no result any more. Before the queue, which releases it.
        for (const [sandboxId, programId] of signal.aborted ? [] : over) {
            try {
                if (await this._catalog.endToolsSandbox!(sandboxId, programId, explicitNow) === "stopping") stopped += 1;
            } catch (err) {
                this._onError?.(err);
            }
        }

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Abort
        if (signal.aborted) {
            return {
                claimed: 0,
                completed: 0,
                failed: 0,
                waiting: 0,
                deferred: 0,
                poisoned: 0,
                observed,
                stopped,
            };
        }

        let workspaceRoots: string[] | undefined;
        if (hasWorkspaceRelease && typeof currentWorkspaceProvider?.listRoots === "function") {
            // Without an answer, folders wait for the next pass, or for another Worker.
            workspaceRoots = await raceWithTimeoutAndSignal(async () => (await currentWorkspaceProvider.listRoots()).map((root) => root.name), { timeoutMs: LIST_ROOTS_TIMEOUT_MS, signal })
                .catch((err) => { this._onError?.(err); return []; });
        }
        const items = await this._catalog.claimToolsSandboxCleanupBatch({
            workerId: ownerToken,
            limit,
            leaseDurationMs: this._leaseDurationMs,
            ...(localProviderIds !== undefined ? { providerIds: localProviderIds, hasWorkspaceRelease } : {}),
            ...(workspaceRoots ? { workspaceRoots } : {}),
            ...(opts?.sandboxId ? { sandboxId: opts.sandboxId } : {}),
            ...(explicitNow ? { now: explicitNow } : {}),
        });

        const summary: ToolsSandboxCleanupBatchResult = {
            claimed: items.length,
            completed: 0,
            failed: 0,
            waiting: 0,
            deferred: 0,
            poisoned: 0,
            observed,
            stopped,
        };

        if (items.length === 0) return summary;

        // Renew leases for ALL remaining claimed items in the batch, and abort
        // the currently executing item if its lease renewal returns false!
        const remainingIds = new Set<number>(items.map((i) => i.cleanupId));
        let activeItemId: number | null = null;
        let activeItemAbort: AbortController | null = null;
        let renewTimer: ReturnType<typeof setInterval> | null = null;

        if (typeof this._catalog.renewToolsSandboxCleanupLease === "function") {
            const renewEveryMs = Math.max(20, Math.floor(this._leaseDurationMs / 3));
            renewTimer = setInterval(() => {
                const rNow = this._now ? this._now() : undefined;
                for (const id of [...remainingIds]) {
                    void this._catalog.renewToolsSandboxCleanupLease!(
                        id,
                        ownerToken,
                        this._leaseDurationMs,
                        rNow,
                    ).then((ok) => {
                        if (!ok && activeItemId === id && activeItemAbort && !activeItemAbort.signal.aborted) {
                            activeItemAbort.abort(new Error(`Lost cleanup lease for item ${id}.`));
                        }
                    }).catch(() => {});
                }
            }, renewEveryMs);
            renewTimer.unref?.();
        }

        try {
            for (const item of items) {
                if (signal.aborted) break;

                // `resource` and `session` cleanups finish before `workspace` release, and a save outside the pod before the storage goes.
                const deferCode = await this._checkOrderingDependency(item);
                if (deferCode) {
                    const delayMs = computeBackoffMs(
                        item.attempts,
                        this._minBackoffMs,
                        this._baseBackoffMs,
                        this._maxBackoffMs,
                    );
                    const failureNow = this._now ? this._now() : undefined;
                    const didDefer = await this._catalog.failToolsSandboxCleanupItem(item.cleanupId, ownerToken, {
                        errorCode: deferCode,
                        errorMessage: `Cleanup item ${item.cleanupId} (${item.scope}) waiting for prerequisite cleanup on ${item.sandboxId}.`,
                        retryDelayMs: delayMs,
                        isDeferral: true,
                        ...(failureNow ? { nextAttemptAt: new Date(failureNow.getTime() + delayMs) } : {}),
                    });
                    remainingIds.delete(item.cleanupId);
                    if (didDefer !== false) {
                        summary.deferred += 1;
                    }
                    continue;
                }

                const itemAbort = new AbortController();
                const onOuterAbort = () => itemAbort.abort(signal.reason);
                signal.addEventListener("abort", onOuterAbort, { once: true });
                activeItemId = item.cleanupId;
                activeItemAbort = itemAbort;

                try {
                    // Bound every release item against releaseTimeoutMs AND itemAbort.signal
                    // (which aborts on processor stop() or lost cleanup lease). A hanging provider
                    // call is abandoned cleanly, stops renewing its lease, fails retryable with
                    // backoff, and never blocks the remaining items or graceful shutdown.
                    const releaseOutcome = await raceWithTimeoutAndSignal(
                        (timedSignal) => this._executeRelease(item, timedSignal),
                        {
                            timeoutMs: this._releaseTimeoutMs,
                            signal: itemAbort.signal,
                            makeTimeoutError: () => Object.assign(
                                new Error(`Cleanup item ${item.cleanupId} (${item.scope}) timed out after ${this._releaseTimeoutMs} ms.`),
                                { code: "RELEASE_TIMEOUT" },
                            ),
                        },
                    );
                    const doneNow = this._now ? this._now() : undefined;
                    const didComplete = await this._catalog.completeToolsSandboxCleanupItem(
                        item.cleanupId,
                        ownerToken,
                        doneNow,
                        releaseOutcome.filesPreserved ? { filesPreserved: true } : undefined,
                    );
                    if (didComplete) {
                        summary.completed += 1;
                    }
                } catch (err) {
                    // Stop renewing this item's lease immediately before recording failure or exiting.
                    remainingIds.delete(item.cleanupId);
                    if (signal.aborted) {
                        // Graceful shutdown aborted the in-flight item: abandon without recording a
                        // spurious retry failure so stop() returns promptly and another worker can claim it.
                        break;
                    }
                    const details = extractErrorDetails(err);
                    const delayMs = computeBackoffMs(
                        item.attempts,
                        this._minBackoffMs,
                        this._baseBackoffMs,
                        this._maxBackoffMs,
                        details.retryAfterMs,
                    );
                    const failNow = this._now ? this._now() : undefined;
                    const didFail = await this._catalog.failToolsSandboxCleanupItem(item.cleanupId, ownerToken, {
                        errorCode: details.code,
                        errorMessage: details.message,
                        retryDelayMs: delayMs,
                        ...(failNow ? { nextAttemptAt: new Date(failNow.getTime() + delayMs) } : {}),
                    });
                    if (didFail !== false) {
                        summary.failed += 1;
                        if (isWaitingReleaseError(err, details)) {
                            summary.waiting += 1;
                        }
                        if (item.attempts >= this._maxAttemptsBeforeAlert) {
                            summary.poisoned += 1;
                            this._onPoisonItem?.(item, { code: details.code, message: details.message });
                        }
                    }
                } finally {
                    signal.removeEventListener("abort", onOuterAbort);
                    activeItemId = null;
                    activeItemAbort = null;
                    remainingIds.delete(item.cleanupId);
                }
            }
        } finally {
            if (renewTimer) clearInterval(renewTimer);
        }

        return summary;
    }

    /**
     * Repeatedly process due cleanup items until none remain due or maxRounds is reached.
     * Intended for tests and bounded maintenance sweeps.
     */
    async drain(opts?: { maxRounds?: number; limit?: number; signal?: AbortSignal }): Promise<ToolsSandboxCleanupBatchResult> {
        const maxRounds = opts?.maxRounds ?? 32;
        const totals: ToolsSandboxCleanupBatchResult = {
            claimed: 0,
            completed: 0,
            failed: 0,
            waiting: 0,
            deferred: 0,
            poisoned: 0,
            observed: 0,
            stopped: 0,
        };

        for (let round = 0; round < maxRounds; round += 1) {
            const batch = await this.processOnce({ limit: opts?.limit, signal: opts?.signal });
            totals.claimed += batch.claimed;
            totals.completed += batch.completed;
            totals.failed += batch.failed;
            totals.waiting += batch.waiting;
            totals.deferred += batch.deferred;
            totals.poisoned += batch.poisoned;
            totals.observed += batch.observed;
            totals.stopped += batch.stopped;
            if (batch.claimed === 0 || (batch.completed === 0 && batch.deferred === 0)) {
                break;
            }
        }
        return totals;
    }

    /** The folders of a session that left. A save of it that still runs outside the sandbox keeps them, and no new one can begin. */
    private async _releaseFoldersOfSession(item: ToolsSandboxCleanupItem): Promise<void> {
        if (!this._onSessionReleased) return;
        if (await this._catalog.toolsSandboxMemberStillSaves?.(item.sandboxId, item.lifetimeId ?? null)) {
            throw new ToolsSandboxError({ code: "WORKSPACE_BUSY", retryable: true, message: "A file of the session that left is still being saved outside the sandbox." });
        }
        await this._onSessionReleased(item);
    }

    private async _checkOrderingDependency(item: ToolsSandboxCleanupItem): Promise<string | null> {
        // A pod does not wait for its members that leave: its end is also their end, and the only one when their release hangs.
        if (item.scope === "workspace") {
            const hasComputePending = await this._catalog.hasPendingToolsSandboxCleanupForSandbox(
                item.sandboxId,
                ["session", "resource"],
            );
            if (hasComputePending) return "WAITING_FOR_COMPUTE_CLEANUP";
        }
        // The storage of the sandbox stays while a save outside the pod can still write to it. No new one begins after the delete.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla Leave
        if ((item.scope === "workspace" || item.scope === "sandbox") && await this._catalog.toolsSandboxMemberStillSaves?.(item.sandboxId, null)) {
            return "WORKSPACE_BUSY";
        }
        return null;
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ProviderExecRelease
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla WorkspaceReleaseSandbox
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupPass.tla Release
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCatalogDiscovery.tla ReleaseAllocationWithoutDiscovery
    private async _executeRelease(item: ToolsSandboxCleanupItem, signal: AbortSignal): Promise<{ filesPreserved?: boolean }> {
        if (item.scope === "sandbox") {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxOver.tla ReleaseSandbox
            const provider = this._getProvider(item.providerId!);
            if (!provider) {
                throw Object.assign(new Error(`ToolsSandbox provider "${item.providerId}" is not registered.`), { code: "PROVIDER_UNAVAILABLE" });
            }
            await provider.release({ sandbox: item.releasePayload.sandbox! });
            if (item.releasePayload.sandbox!.lifetime === "dedicated") await this._giveFoldersBack(item.sandboxId, signal);
            return {};
        }
        if (item.scope === "session" || item.scope === "resource") {
            // A session cleanup row with allocationId === null represents a member
            // that held checkout writer leases before any compute allocation ever
            // started: no remote compute channel exists to release on the provider,
            // so completion clears those leases and finalizes revocation.
            if (item.scope === "session" && item.allocationId === null && !item.releasePayload?.binding) {
                await this._releaseFoldersOfSession(item);
                return {};
            }
            const providerId = item.providerId ?? item.releasePayload?.binding?.providerId;
            if (!providerId) {
                throw new Error(`Cleanup item ${item.cleanupId} is missing providerId.`);
            }
            const provider = this._getProvider(providerId);
            if (!provider) {
                throw Object.assign(new Error(`ToolsSandbox provider "${providerId}" is not registered.`), {
                    code: "PROVIDER_UNAVAILABLE",
                });
            }
            const binding = item.releasePayload?.binding;
            if (!binding) {
                throw new Error(`Cleanup item ${item.cleanupId} is missing release binding.`);
            }
            if (item.scope === "resource") {
                await provider.stop({ binding });
            } else if (!item.podGone) { // A pod that is proven gone took its members with it.
                await provider.releaseSession({ binding, member: item.releasePayload.member ?? { sessionId: item.sessionId!, lifetimeId: item.lifetimeId! } });
            }
            if (item.scope === "session") await this._releaseFoldersOfSession(item);
            return {};
        }

        // Workspace cleanup is a separate durable operation via WorkspaceProvider.releaseSandbox.
        const workspaceRef = item.workspaceRef ?? item.releasePayload?.workspaceRef ?? null;
        const reconcileInterruptedPreparing = Boolean(item.releasePayload?.reconcileInterruptedPreparing);
        if (!workspaceRef && !reconcileInterruptedPreparing) {
            return {};
        }
        const workspaceProvider = this._currentWorkspaceProvider();
        if (!workspaceProvider || typeof workspaceProvider.releaseSandbox !== "function") {
            throw Object.assign(new Error("WorkspaceProvider.releaseSandbox is not configured."), {
                code: "WORKSPACE_UNSUPPORTED",
            });
        }
        // Never invent an owner identity; refuse when authenticated owner metadata is absent.
        const owner = item.releasePayload?.owner;
        if (!owner || typeof owner.provider !== "string" || !owner.provider.trim()
            || typeof owner.subject !== "string" || !owner.subject.trim()) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Workspace cleanup item ${item.cleanupId} for sandbox "${item.sandboxId}" is missing authenticated owner metadata.`,
            });
        }
        // Interrupted preparing sends an explicit reconcile request
        // ({ workspaceRef: null, reconcile: true, reservationKey }), never an empty string reference
        // and never logging the reservationKey.
        const lifetime = item.releasePayload?.lifetime;
        const reservationKey = item.releasePayload?.reservationKey;
        const releaseReq: WorkspaceSandboxReleaseRequest = workspaceRef !== null
            ? {
                sandboxId: item.sandboxId,
                owner,
                workspaceRef,
                ...(lifetime ? { lifetime } : {}),
                ...(item.keptBy ? { root: item.keptBy } : {}),
                signal,
            }
            : {
                sandboxId: item.sandboxId,
                owner,
                workspaceRef: null,
                reconcile: true,
                ...(lifetime ? { lifetime } : {}),
                ...(reservationKey ? { reservationKey } : {}),
                signal,
            };
        const result = await workspaceProvider.releaseSandbox(releaseReq);
        if (!result || result.ok !== true) {
            const refusal = result as { code?: string; message?: string; retryAfterMs?: number } | undefined;
            throw Object.assign(
                new Error(refusal?.message ?? "Workspace release was not confirmed."),
                {
                    code: refusal?.code ?? "WORKSPACE_UNAVAILABLE",
                    retryAfterMs: refusal?.retryAfterMs,
                },
            );
        }
        // When the workspace provider preserved uncommitted or unpushed work,
        // emit one owner-free info log line and persist the preservation flag on the sandbox/cleanup row.
        if (result.preserved === true) {
            console.info(`sandbox ${item.sandboxId} files kept: uncommitted or unpushed work`);
            return { filesPreserved: true };
        }
        return {};
    }

    /** A Dedicated sandbox is over and its pod is gone: each folder provider can stop holding its clones. A final refusal of one changes nothing. */
    private async _giveFoldersBack(sandboxId: string, signal: AbortSignal): Promise<void> {
        const workspaceProvider = this._currentWorkspaceProvider();
        const sandbox = await this._catalog.getToolsSandbox?.(sandboxId);
        const held = (sandbox?.workspaceSpec as { _held?: NonNullable<ToolsSandboxWorkspace["heldBy"]> } | null | undefined)?._held ?? [];
        if (held.length === 0 || !sandbox?.ownerProvider || !sandbox.ownerSubject) return;
        if (typeof workspaceProvider?.releaseSandbox !== "function") {
            throw Object.assign(new Error("WorkspaceProvider.releaseSandbox is not configured."), { code: "WORKSPACE_UNSUPPORTED" });
        }
        let again: Extract<WorkspaceSandboxReleaseResult, { ok: false }> | undefined;
        for (const { workspaceRef, root } of held) {
            const result = await workspaceProvider.releaseSandbox({
                sandboxId, owner: { provider: sandbox.ownerProvider, subject: sandbox.ownerSubject }, workspaceRef, lifetime: "dedicated", ...(root ? { root } : {}), signal,
            });
            if (!result.ok && result.retryable) again ??= result;
        }
        if (again) throw Object.assign(new Error(again.message), { code: again.code, retryAfterMs: again.retryAfterMs });
    }
}

export interface CreateSharedToolsSandboxWithRetentionInput {
    catalog: {
        reserveSharedToolsSandbox(input: import("./cms.js").ReserveSharedToolsSandboxInput): Promise<import("./cms.js").ReserveSharedToolsSandboxResult>;
        completeSharedToolsSandboxRetention(input: {
            sandboxId: string;
            workspaceRef: string;
            workspaceRevision?: string | null;
            keptBy?: string;
        }): Promise<import("./cms.js").ToolsSandboxRow>;
        abortSharedToolsSandboxPreparation(sandboxId: string): Promise<import("./cms.js").ToolsSandboxRow | null>;
    };
    workspaceProvider: WorkspaceProvider;
    owner: SessionOwnerInfo;
    requestKey: string;
    inputHash: string;
    name: string;
    providerId: string;
    profileId: string;
    profileRevision: string;
    workspace: SessionWorkspace | null;
    defaults: NonNullable<ManagedSessionConfig["workspaceDefaults"]> | null;
    workspaceSpec?: Record<string, unknown> | null;
    signal: AbortSignal;
}

/**
 * End-to-end named sandbox creation + retention reconciliation:
 * reserves the sandbox in `preparing`, calls `workspaceProvider.retainForSandbox`
 * outside any transaction (including on idempotent `requestKey` replays whose
 * prior attempt crashed while still in `preparing`), and commits `stopped`
 * with the retained `workspaceRef`.
 */
export async function createSharedToolsSandboxWithRetention(
    input: CreateSharedToolsSandboxWithRetentionInput,
): Promise<import("./cms.js").ReserveSharedToolsSandboxResult> {
    if (typeof input.workspaceProvider?.retainForSandbox !== "function") {
        throw new ToolsSandboxError({
            code: "WORKSPACE_UNSUPPORTED",
            retryable: false,
            message: "WorkspaceProvider must implement retainForSandbox for shared sandboxes.",
        });
    }
    const homeRefusal = await refuseManagedHomeSubFolder(input.workspaceProvider,
        { sessionId: input.requestKey, owner: input.owner }, workspaceFolderRefs(input.workspace, input.defaults));
    if (homeRefusal) {
        throw new ToolsSandboxError({ code: homeRefusal.code, retryable: homeRefusal.retryable, message: homeRefusal.message });
    }
    const reserved = await input.catalog.reserveSharedToolsSandbox({
        owner: input.owner,
        requestKey: input.requestKey,
        inputHash: input.inputHash,
        name: input.name,
        providerId: input.providerId,
        profileId: input.profileId,
        profileRevision: input.profileRevision,
        workspaceSpec: input.workspaceSpec ?? null,
    });
    if (reserved.sandbox.computeState !== "preparing") {
        return reserved;
    }

    // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla WorkspaceRetainForSandbox
    const retainResult = await input.workspaceProvider.retainForSandbox({
        sandboxId: reserved.sandbox.sandboxId,
        owner: input.owner,
        providerId: reserved.sandbox.providerId,
        profileId: reserved.sandbox.profileId,
        profileRevision: reserved.sandbox.profileRevision,
        workspace: input.workspace,
        defaults: input.defaults,
        ...(reserved.sandbox.reservationKey ? { reservationKey: reserved.sandbox.reservationKey } : {}),
        signal: input.signal,
    });

    if (!retainResult.ok) {
        if (!retainResult.retryable) {
            await input.catalog.abortSharedToolsSandboxPreparation(reserved.sandbox.sandboxId);
        }
        throw new ToolsSandboxError({
            code: retainResult.code,
            retryable: retainResult.retryable,
            retryAfterMs: retainResult.retryAfterMs,
            message: retainResult.message,
        });
    }

    const ready = await input.catalog.completeSharedToolsSandboxRetention({
        sandboxId: reserved.sandbox.sandboxId,
        workspaceRef: retainResult.workspaceRef,
        workspaceRevision: retainResult.workspace?.revision ?? null,
        ...(retainResult.root ? { keptBy: retainResult.root } : {}),
    });
    return {
        replayed: reserved.replayed,
        sandbox: ready,
        receipt: reserved.receipt,
    };
}
