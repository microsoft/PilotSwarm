/**
 * Store-owned remote state: the opt-in `statePolicy: "store-owned"` of a compute target. Provider neutral.
 *
 * DEFAULT UNCHANGED. Nothing here runs unless a worker is configured with a `computeTargets` entry whose `statePolicy` is `"store-owned"` AND a session names it as its compute target. A worker without
 * them, and every ordinary session, behave exactly as before.
 *
 * WHAT IT IS. The session store and CMS own the authoritative session state under `store-wins`; the remote sandbox is a DISPOSABLE WARM CACHE that runs the Copilot CLI behind
 * the worker-side model broker (compute-runtime.ts). For each durable turn the worker:
 *   1. probes the store (metadata only);
 *   2. answers an already-committed turn key from the worker-owned turn record, with ZERO sandbox contact;
 *   3. opens a lease, telling the executor the stored head `(version, contentHash)` and giving it a lazy `readArchive()`: a sandbox that already holds that head skips the
 *      download; anything else (cold start, cache miss, a replaced or evicted sandbox) hydrates from the stored archive;
 *   4. checks that the sandbox holds exactly the stored head, then runs the ordinary turn on the lease's client (no model key reaches the host);
 *   5. asks the host to dehydrate ONE opaque archive and commits it with the conditional `store-wins` write, pinned to the exact head the turn started from, together with the
 *      worker-owned turn record (a stopped turn, a cancelled attempt, also one whose cancellation is read just before the write, or one that lost its Copilot
 *      runtime connection, flagged or in the connection-closed words, commits nothing and is reported unpublished: "stopped", "cancelled", "transport_loss");
 *   6. on a `store-wins` conflict does NOT brick the session: it invalidates the warm cache, reports the turn unpublished with reason "conflict", and returns the turn's
 *      outcome, so the next turn rehydrates whatever won;
 *   7. always closes the lease.
 * The lease's own calls (`invalidateWarmCache`, `acknowledgeCommit`, `close`) are bounded (STORE_OWNED_LEASE_CALL_MAX_MS); one that does not answer is traced and never
 * replaces the turn's outcome. A lease that reports a warm sandbox it cannot drop (no `invalidateWarmCache`) is refused.
 *
 * WHAT IT IS NOT. The worker never unpacks, parses or lists the archive: it is bytes between the host and the store, hashed with SHA-256 and capped (16 MiB, lower if
 * configured). Sandbox state is never authoritative: any turn that does not commit invalidates the warm cache, so a diverged sandbox is never mistaken for the stored head.
 */
import type { CopilotClient } from "@github/copilot-sdk";
import type { RemoteRuntimeRequestHandler } from "./compute-runtime.js";
import { parseComputeTarget, type ComputeProvider, type ComputeTarget } from "./compute-target.js";
import { isConnectionClosedMessage } from "./copilot-runtime-monitor.js";
import type { RemoteRuntimeBindOptions, RemoteRuntimeBinding } from "./remote-runtime.js";
import type { SnapshotCodec } from "./session-store.js";
import {
    OpaqueArchiveError,
    REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES,
    SnapshotConflictError,
    fitTurnCommit,
    isOpaqueArchiveError,
    isOpaqueSessionId,
    supportsOpaqueArchives,
    type OpaqueArchiveProbe,
    type SnapshotArchiveRead,
    type SnapshotCommitResult,
    type TrustedTurnCommit,
    type VersionedSnapshotStore,
} from "./snapshot-protocol.js";

// ─── Errors ────────────────────────────────────────────────────────────────

export type StoreOwnedErrorCode =
    | "STORE_OWNED_INVALID"
    | "STORE_OWNED_SESSION_ID_UNSUPPORTED"
    | "STORE_OWNED_STORE_UNSUPPORTED"
    | "STORE_OWNED_EXECUTOR_UNAVAILABLE"
    | "STORE_OWNED_PROTOCOL_REQUIRED"
    | "STORE_OWNED_UNSUPPORTED"
    | "STORE_OWNED_CHAIN_CONFLICT"
    | "STORE_OWNED_STATE_MISSING"
    | "STORE_OWNED_RESULT_UNAVAILABLE"
    | "STORE_OWNED_TURN_ALREADY_COMMITTED"
    | "STORE_OWNED_OPEN_FAILED"
    | "STORE_OWNED_LEASE_INVALID"
    | "STORE_OWNED_HYDRATE_MISMATCH"
    | "STORE_OWNED_DEHYDRATE_FAILED"
    | "STORE_OWNED_DEADLINE"
    | "STORE_OWNED_ABORTED"
    | "STORE_OWNED_SESSION_UNAVAILABLE"
    | "STORE_OWNED_BROKER_REFUSED"
    | "STORE_OWNED_CATALOG_UNAVAILABLE"
    | "STORE_OWNED_LOCK_TIMEOUT";

/**
 * A typed refusal with fixed text. `terminal`: repeating the turn cannot help (or must not happen on its own). A non-terminal error is safe to retry: the stored head stands and
 * the next attempt starts from it.
 */
export class StoreOwnedError extends Error {
    readonly code: StoreOwnedErrorCode;
    readonly terminal: boolean;

    constructor(code: StoreOwnedErrorCode, message: string, options: { terminal?: boolean; cause?: unknown } = {}) {
        super(`${code}: ${message}`);
        this.name = "StoreOwnedError";
        this.code = code;
        this.terminal = options.terminal !== false;
        if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
    }
}

export function isStoreOwnedError(error: unknown): error is StoreOwnedError {
    return error instanceof StoreOwnedError
        || (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "StoreOwnedError");
}

// ─── Targets ───────────────────────────────────────────────────────────────

/** How long each phase of a store-owned turn may take before it is abandoned (the turn body has its own timeouts). */
export interface StoreOwnedDeadlinesMs {
    /**
     * The provider's `openStoreOwned`, with any hydrate read it makes, until it returns the lease. It never covers the native create or resume on the lease's client:
     * that follows the open, under the session manager's own deadline for a remote create or resume (60 s), which these settings do not change.
     */
    open: number;
    read: number;
    dehydrate: number;
    commit: number;
}

/**
 * The defaults. `open` is the session manager's deadline for the native create or resume that follows it (60 s): the turn holds the session lock through both, and
 * each is half of what a caller waits for that lock, so a retry queued behind either hung open still gets it.
 */
export const STORE_OWNED_DEFAULT_DEADLINES_MS: Readonly<StoreOwnedDeadlinesMs> = Object.freeze({
    open: 60_000,
    read: 60_000,
    dehydrate: 120_000,
    commit: 60_000,
});
const MAX_DEADLINE_MS = 60 * 60 * 1000;

/**
 * The bound on each of the lease's own calls (`invalidateWarmCache`, `acknowledgeCommit`, `close`): the session manager's bound on a remote disconnect (5 s), or the
 * target's `open` deadline when that is lower. A call past it is abandoned and traced (it may still settle later); it never replaces the turn's outcome, and a `close`
 * past it is reported as `leaseCloseFailed`.
 */
export const STORE_OWNED_LEASE_CALL_MAX_MS = 5_000;

/** A target's `storeOwned` settings block: optional bounds that are only ever lower than the defaults' hard limits. */
export interface StoreOwnedTargetSettings {
    /** A lower cap on the opaque archive size, in bytes (1 to 16 MiB). */
    maxArchiveBytes?: number;
    /** Per-phase deadlines, in milliseconds (1 ms to 1 h). */
    deadlinesMs?: Partial<StoreOwnedDeadlinesMs>;
}

/** A validated, frozen compute target configured with `statePolicy: "store-owned"`, with its bounds resolved. */
export interface StoreOwnedTarget {
    readonly target: Readonly<ComputeTarget>;
    /** The archive cap for this target: the 16 MiB hard cap, or a lower configured one. */
    readonly maxArchiveBytes: number;
    readonly deadlinesMs: Readonly<StoreOwnedDeadlinesMs>;
}

function invalid(message: string, cause?: unknown): StoreOwnedError {
    return new StoreOwnedError("STORE_OWNED_INVALID", message, cause === undefined ? {} : { cause });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/**
 * Validate a trusted compute target for `statePolicy: "store-owned"`: enabled, and its `storeOwned` settings (if any) within their bounds. The worker calls this for
 * every enabled store-owned target when it starts, so a bad setting stops the start; each turn calls it again on the frozen target.
 */
export function parseStoreOwnedTarget(target: ComputeTarget): Readonly<StoreOwnedTarget> {
    let parsed: Readonly<ComputeTarget>;
    try {
        parsed = parseComputeTarget(target);
    } catch (cause) {
        throw invalid(cause instanceof Error ? cause.message : "invalid store-owned compute target", cause);
    }
    if (parsed.statePolicy !== "store-owned" || parsed.enabled !== true) {
        throw invalid("the target must be enabled and opt in to statePolicy store-owned");
    }
    let maxArchiveBytes = REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES;
    const deadlinesMs: StoreOwnedDeadlinesMs = { ...STORE_OWNED_DEFAULT_DEADLINES_MS };
    const settings = parsed.storeOwned;
    if (settings !== undefined) {
        if (Object.keys(settings).some((key) => key !== "maxArchiveBytes" && key !== "deadlinesMs")) {
            throw invalid("storeOwned is exactly { maxArchiveBytes?, deadlinesMs? }");
        }
        const cap = settings.maxArchiveBytes;
        if (cap !== undefined) {
            if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES) {
                throw invalid(`storeOwned.maxArchiveBytes must be an integer from 1 to ${REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES}`);
            }
            maxArchiveBytes = cap;
        }
        const deadlines = settings.deadlinesMs;
        if (deadlines !== undefined) {
            if (!isPlainObject(deadlines) || Object.keys(deadlines).some((key) => !Object.hasOwn(deadlinesMs, key))) {
                throw invalid("storeOwned.deadlinesMs holds only open, read, dehydrate and commit");
            }
            for (const key of Object.keys(deadlines) as Array<keyof StoreOwnedDeadlinesMs>) {
                const ms = deadlines[key];
                if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1 || ms > MAX_DEADLINE_MS) {
                    throw invalid(`the ${key} deadline is an integer from 1 to ${MAX_DEADLINE_MS} milliseconds`);
                }
                deadlinesMs[key] = ms;
            }
        }
    }
    return Object.freeze({ target: parsed, maxArchiveBytes, deadlinesMs: Object.freeze(deadlinesMs) });
}

// ─── The store-owned lease contract a ComputeProvider implements ───────────

/** The head the store holds, as a provider can compare it with what its sandbox holds. */
export interface RemoteStoreOwnedHead {
    version: number;
    contentHash: string;
}

export interface RemoteStoreOwnedOpenRequest {
    readonly sessionId: string;
    readonly epoch: number;
    readonly target: Readonly<StoreOwnedTarget>;
    readonly turnKey: string;
    /**
     * The worker's model broker for this turn. Create this turn's Copilot client with it unchanged; no model key is ever sent to the host. It serves only the
     * binding this turn makes: the worker pins it to that binding when it binds the lease's client, so a client kept from an earlier turn (whether or not it
     * ever made a request) cannot serve this one. It refuses every request before that bind and after the turn ends, so the client of an open that failed,
     * was abandoned or never bound serves nothing.
     */
    readonly requestHandler: RemoteRuntimeRequestHandler;
    /** The stored head, or null when the session has none yet. A sandbox that already holds exactly this `(version, contentHash)` needs no download. */
    readonly expectedHead: RemoteStoreOwnedHead | null;
    /**
     * Lazily reads the stored archive (size and hash checked, never unpacked by the worker). Call it only to hydrate, while the open runs: it is bounded by the
     * `read` deadline and aborted with the open, and refuses a call once the open has settled. At most one read per turn; it refuses when the stored head is not
     * `expectedHead` any more.
     */
    readonly readArchive: () => Promise<SnapshotArchiveRead | null>;
    /** Aborted when the open's deadline passes or the turn is cancelled (a lost activity lock, a cancel, a delete, or a worker drain). */
    readonly signal?: AbortSignal;
}

export interface RemoteStoreOwnedDehydrateRequest {
    readonly sessionId: string;
    readonly epoch: number;
    readonly signal?: AbortSignal;
}

export interface RemoteStoreOwnedArchive {
    archiveBytes: Uint8Array;
    codec: SnapshotCodec;
    rawSizeBytes?: number;
}

/**
 * One turn's connection to a remote sandbox. `client` is a STARTED Copilot CLI client created for this turn of this session, with the request handler the worker gave to this
 * `openStoreOwned`. The worker binds it to the session for the turn: a client serves one session at a time, so one still bound to another session's turn is refused (a
 * retryable REMOTE_RUNTIME_BOUND) and the lease is closed. A provider that runs several sessions on one sandbox host gives each session's lease a client of its own, and a
 * warm sandbox is reused across turns, never the client: an earlier turn's client holds that turn's request handler. `hydratedHead` is the stored head the sandbox's state
 * corresponds to when the turn starts: equal to the request's `expectedHead` after a cache hit or a hydrate, null only for a fresh sandbox when the store has no head.
 * `close` ends the worker's connection for this turn; it does not destroy the sandbox.
 *
 * A sandbox serves at most one open lease: an open for a session whose sandbox is leased gets a fresh sandbox or fails (the worker retries). The sandbox's head label
 * is cleared when a lease opens and set again only by `acknowledgeCommit`, so a sandbox a discarded or still-running attempt changed is never reported warm. A call of
 * an earlier lease that settles late changes nothing, and an `acknowledgeCommit` that settles after its own lease's `invalidateWarmCache` labels nothing. A lease
 * that reports `reusedWarm` must implement `invalidateWarmCache`, or it is refused (STORE_OWNED_LEASE_INVALID).
 */
export interface RemoteStoreOwnedLease {
    readonly client: CopilotClient;
    readonly hostId: string;
    readonly reusedWarm: boolean;
    readonly hydratedHead: RemoteStoreOwnedHead | null;
    /**
     * Packs the sandbox's state into one archive of at most the target's `maxArchiveBytes`. A sandbox that will not pack more than that throws an error with code
     * `ARCHIVE_TOO_LARGE` (an `OpaqueArchiveError`, or any error carrying that code): the turn then ends without a retry, nothing stored, as for a returned archive
     * over the cap. Any other failure is retried (STORE_OWNED_DEHYDRATE_FAILED).
     */
    dehydrateArchive(request: RemoteStoreOwnedDehydrateRequest): Promise<RemoteStoreOwnedArchive>;
    /**
     * Drop the sandbox's warm cache: its state may differ from the stored head, so the next open must hydrate. It also fences this lease's own `acknowledgeCommit`:
     * one that settles after this call (the worker stopped waiting for it) must not label the sandbox.
     */
    invalidateWarmCache?(reason: string): Promise<void> | void;
    /** The archive this lease dehydrated was accepted as this head, so the sandbox may label its warm cache with it, unless this lease has invalidated its cache. */
    acknowledgeCommit?(head: RemoteStoreOwnedHead): Promise<void> | void;
    close(): Promise<void>;
}

function isHead(value: unknown): value is RemoteStoreOwnedHead {
    const head = value as Partial<RemoteStoreOwnedHead> | null;
    return !!head && typeof head === "object" && Number.isInteger(head.version) && (head.version as number) >= 0
        && typeof head.contentHash === "string" && head.contentHash.length > 0;
}

/** A lease checked for the shape the worker needs; anything else is refused. */
export function assertStoreOwnedLease(value: unknown): RemoteStoreOwnedLease {
    const lease = value as Partial<RemoteStoreOwnedLease> | null;
    const client = lease?.client as { createSession?: unknown; resumeSession?: unknown } | null | undefined;
    const optionalFunction = (member: unknown) => member === undefined || typeof member === "function";
    if (!lease || typeof lease !== "object" || !client || typeof client !== "object" || typeof client.createSession !== "function" || typeof client.resumeSession !== "function"
        || typeof lease.hostId !== "string" || lease.hostId.length === 0 || typeof lease.reusedWarm !== "boolean"
        || !(lease.hydratedHead === null || isHead(lease.hydratedHead))
        || typeof lease.dehydrateArchive !== "function" || typeof lease.close !== "function"
        || !optionalFunction(lease.invalidateWarmCache) || !optionalFunction(lease.acknowledgeCommit)) {
        throw new StoreOwnedError("STORE_OWNED_LEASE_INVALID", "the store-owned executor did not return a usable runtime lease");
    }
    // A warm sandbox whose cache cannot be dropped may still hold a discarded turn's state under the stored head's label.
    if (lease.reusedWarm && typeof lease.invalidateWarmCache !== "function") {
        throw new StoreOwnedError("STORE_OWNED_LEASE_INVALID", "the store-owned executor reused a warm sandbox it cannot invalidate (no invalidateWarmCache); the lease was refused");
    }
    return lease as RemoteStoreOwnedLease;
}

/** A provider's refusal to pack an archive over the cap: an `OpaqueArchiveError("ARCHIVE_TOO_LARGE")`, or any error object carrying that code. */
function isArchiveTooLarge(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ARCHIVE_TOO_LARGE";
}

function sameHead(a: RemoteStoreOwnedHead | null, b: RemoteStoreOwnedHead | null): boolean {
    if (a === null || b === null) return a === b;
    return a.version === b.version && a.contentHash === b.contentHash;
}

// ─── Deadlines ─────────────────────────────────────────────────────────────

/**
 * Runs one phase under the turn's signal and the phase's own deadline. The phase function gets a signal that aborts on either. A phase that outlives its deadline is abandoned
 * (a store call cannot be cancelled, so it may still land; the turn key makes a repeat of the turn answer from the stored record). `late` receives a value that arrives after
 * the phase was abandoned, so a lease opened too late can still be closed.
 */
async function runPhase<T>(
    phase: "open" | "read" | "dehydrate" | "commit" | "invalidate" | "acknowledge" | "close",
    ms: number,
    parent: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
    late?: (value: T) => void,
): Promise<T> {
    if (parent?.aborted) throw new StoreOwnedError("STORE_OWNED_ABORTED", `the turn was cancelled before ${phase}`, { terminal: false });
    const controller = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onParentAbort: (() => void) | undefined;
    const abandoned = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new StoreOwnedError("STORE_OWNED_DEADLINE", `the ${phase} phase did not finish within ${ms} ms`, { terminal: false }));
        }, ms);
        if (parent) {
            onParentAbort = () => {
                controller.abort();
                reject(new StoreOwnedError("STORE_OWNED_ABORTED", `the turn was cancelled during ${phase}`, { terminal: false }));
            };
            parent.addEventListener("abort", onParentAbort, { once: true });
        }
    });
    abandoned.catch(() => undefined);
    const work = Promise.resolve().then(() => fn(controller.signal));
    work.then(
        (value) => { if (settled && late) { try { late(value); } catch { /* a late value is only cleaned up */ } } },
        () => undefined,
    );
    try {
        return await Promise.race([work, abandoned]);
    } finally {
        settled = true;
        if (timer) clearTimeout(timer);
        if (parent && onParentAbort) parent.removeEventListener("abort", onParentAbort);
    }
}

// ─── The store, at the start of a turn ─────────────────────────────────────

function requireText(value: unknown, what: string, max = 512): string {
    if (typeof value !== "string" || value.length === 0 || value.length > max) throw new StoreOwnedError("STORE_OWNED_INVALID", `${what} must be a non-empty string of bounded length`);
    return value;
}

/**
 * The session id of a store-owned session: the store keeps its state under names that carry the id, so it is 1 to 128 letters, digits, `-` or `_`
 * (`isOpaqueSessionId`). Any other id is refused for good, before the store is read or a sandbox opened.
 */
export function requireStoreOwnedSessionId(value: unknown): string {
    if (!isOpaqueSessionId(value)) {
        throw new StoreOwnedError("STORE_OWNED_SESSION_ID_UNSUPPORTED", "a store-owned session's id must be 1 to 128 letters, digits, '-' or '_'; nothing was opened or stored");
    }
    return value;
}

function requireEpoch(value: unknown): number {
    if (!Number.isInteger(value) || (value as number) < 0) throw new StoreOwnedError("STORE_OWNED_INVALID", "the transcript epoch must be a non-negative integer");
    return value as number;
}

type OpaqueStore = VersionedSnapshotStore & Required<Pick<VersionedSnapshotStore, "probeSnapshotArchive" | "commitSnapshotArchive" | "readSnapshotArchive" | "readTrustedTurnCommit">>;

function requireOpaqueStore(store: unknown): OpaqueStore {
    if (!supportsOpaqueArchives(store)) {
        throw new StoreOwnedError("STORE_OWNED_STORE_UNSUPPORTED", "the session store cannot keep opaque archives with a conditional write and a worker-owned turn record; nothing was done");
    }
    return store as OpaqueStore;
}

function headOf(probe: OpaqueArchiveProbe): RemoteStoreOwnedHead | null {
    if (!probe.exists) return null;
    if (!probe.contentHash) throw new StoreOwnedError("STORE_OWNED_CHAIN_CONFLICT", "the stored archive head carries no content hash; it is never replaced");
    // A commit on an existing head pins it by its ETag (required above base 0); a store that gives none cannot serve the turn, so no sandbox is opened.
    if (!probe.etag) throw new StoreOwnedError("STORE_OWNED_STORE_UNSUPPORTED", "the session store's archive head carries no ETag to pin a commit to; nothing was done");
    return { version: probe.version, contentHash: probe.contentHash };
}

export type StoreOwnedStartCheck =
    /** The turn key is already committed: its stored result, read from the worker-owned record. No sandbox is needed. */
    | { readonly kind: "stored"; readonly version: number; readonly result: unknown }
    /** The turn has not been committed: `baseVersion` is the stored head's version (0 when none). */
    | { readonly kind: "open"; readonly baseVersion: number };

/**
 * The read-only start of a store-owned turn: the stored head, and the result of a turn key it already carries. Touches the store only: no sandbox, no local directory. Refuses a
 * session that also has a local tar chain (it was not created as a store-owned session). The store reads run under the `read` deadline (`readMs`, default 60 s) and `signal`.
 */
export async function checkStoreOwnedTurn(input: { store: unknown; sessionId: string; epoch: number; turnKey: string; readMs?: number; signal?: AbortSignal }): Promise<StoreOwnedStartCheck> {
    const sessionId = requireStoreOwnedSessionId(input.sessionId);
    const turnKey = requireText(input.turnKey, "the turn key");
    const epoch = requireEpoch(input.epoch);
    const store = requireOpaqueStore(input.store);
    return await runPhase("read", input.readMs ?? STORE_OWNED_DEFAULT_DEADLINES_MS.read, input.signal, async () => {
        const local = await store.probeSnapshot(sessionId, epoch);
        if (local.exists) {
            throw new StoreOwnedError("STORE_OWNED_CHAIN_CONFLICT", "this session also has a local snapshot chain, so it was not created as a store-owned session; it is never replaced");
        }
        const probe = await store.probeSnapshotArchive(sessionId, epoch);
        headOf(probe);
        if (probe.exists && probe.turnKey === turnKey) {
            const stored = await store.readTrustedTurnCommit(sessionId, epoch);
            if (stored && stored.turnKey === turnKey) return Object.freeze({ kind: "stored" as const, version: probe.version, result: stored.result });
            throw new StoreOwnedError("STORE_OWNED_RESULT_UNAVAILABLE", "this turn was already committed but its result record is missing; the turn is not run again");
        }
        return Object.freeze({ kind: "open" as const, baseVersion: probe.exists ? probe.version : 0 });
    });
}

// ─── The turn ──────────────────────────────────────────────────────────────

export interface StoreOwnedTurnRequest {
    readonly sessionId: string;
    /** 0 for the legacy chain, 1 and later for a regenerated chain. */
    readonly epoch: number;
    readonly turnKey: string;
    readonly target: Readonly<StoreOwnedTarget>;
    /** The worker's session store: it must implement the opaque-archive methods. */
    readonly store: unknown;
    readonly provider: Pick<ComputeProvider, "openStoreOwned">;
    readonly requestHandler: RemoteRuntimeRequestHandler;
    /** A turn after the first needs a stored head: without one the turn is held instead of starting an empty conversation. */
    readonly requireHead?: boolean;
    /**
     * Runs the ordinary turn on the opened lease and returns its result. `resume`: whether the sandbox holds the session's native session, which is so exactly when
     * the store holds a head in this epoch (the sandbox was checked to hold it).
     */
    readonly runBody: (lease: RemoteStoreOwnedLease, context: { baseVersion: number; resume: boolean }) => Promise<unknown>;
    /** The turn's cancellation: a lost activity lock, a cancel, a delete or a worker drain. Every phase and the provider's open and dehydrate see it. */
    readonly signal?: AbortSignal;
    /**
     * The same cancellation, read live: called synchronously just before the conditional write, so a cut that `signal` has not seen yet (its poll had not run)
     * commits nothing. The turn is then unpublished, reason "cancelled".
     */
    readonly isCancelled?: () => boolean;
    /** Where a lease call past its bound, or one that failed, is reported. */
    readonly trace?: (message: string) => void;
}

export type StoreOwnedTurnOutcome =
    /** The turn key was already committed: its stored result is returned and no sandbox ran the turn. */
    | { readonly status: "stored"; readonly version: number; readonly result: unknown; readonly sandboxContacted: boolean }
    | {
        readonly status: "committed";
        readonly version: number;
        readonly contentHash: string;
        readonly sizeBytes: number;
        readonly rawSizeBytes?: number;
        readonly result: unknown;
        readonly hostId: string;
        readonly reusedWarm: boolean;
        readonly hydratedHead: RemoteStoreOwnedHead | null;
        readonly turnRecord: "stored" | "compacted";
        readonly leaseCloseFailed: boolean;
    }
    /** Not published: the turn's state is NOT the stored head (`store-wins`). The warm cache was invalidated; the next turn rehydrates the head. */
    | {
        readonly status: "unpublished";
        readonly unpublishedReason: "conflict" | "stopped" | "cancelled" | "transport_loss";
        readonly version: number;
        readonly storedTurnKey?: string;
        readonly result: unknown;
        readonly leaseCloseFailed: boolean;
    };

/** A plain JSON copy, taken once before any later await: a body that mutates its result afterwards cannot change what is committed or returned. */
function jsonSnapshot(value: unknown): unknown {
    let text: string | undefined;
    try {
        text = JSON.stringify(value === undefined ? null : value);
    } catch (cause) {
        throw new StoreOwnedError("STORE_OWNED_INVALID", "the turn result is not JSON data", { cause });
    }
    if (text === undefined) throw new StoreOwnedError("STORE_OWNED_INVALID", "the turn result is not JSON data");
    return JSON.parse(text) as unknown;
}

/**
 * Runs one durable turn against a store-owned session (see the module comment). Refusals are `StoreOwnedError` or `OpaqueArchiveError`; any other store or executor error that
 * escapes a phase is wrapped or propagates unchanged. A lease that was opened is always closed, and the warm cache is invalidated on every path that does not commit.
 */
export async function runStoreOwnedRemoteTurn(request: StoreOwnedTurnRequest): Promise<StoreOwnedTurnOutcome> {
    const sessionId = requireStoreOwnedSessionId(request.sessionId);
    const turnKey = requireText(request.turnKey, "the turn key");
    const epoch = requireEpoch(request.epoch);
    const store = requireOpaqueStore(request.store);
    const openStoreOwned = request.provider?.openStoreOwned;
    if (typeof openStoreOwned !== "function") throw new StoreOwnedError("STORE_OWNED_EXECUTOR_UNAVAILABLE", "a store-owned turn needs a compute provider implementing openStoreOwned", { terminal: false });
    const handler = request.requestHandler;
    if (handler === null || (typeof handler !== "object" && typeof handler !== "function")) {
        throw new StoreOwnedError("STORE_OWNED_INVALID", "a store-owned turn needs the worker's model-broker request handler");
    }
    const cap = request.target.maxArchiveBytes;
    const deadlines = request.target.deadlinesMs;
    const trace = request.trace ?? (() => undefined);
    // The lease's own calls are bounded and never fail the turn: their outcome is "ok", or what is traced.
    const leaseCallMs = Math.min(STORE_OWNED_LEASE_CALL_MAX_MS, deadlines.open);
    const leaseCall = async (phase: "invalidate" | "acknowledge" | "close", fn: () => unknown): Promise<"ok" | "failed" | "timeout"> => {
        try {
            await runPhase(phase, leaseCallMs, undefined, async () => { await fn(); });
            return "ok";
        } catch (error) {
            const timeout = isStoreOwnedError(error) && error.code === "STORE_OWNED_DEADLINE";
            trace(`session=${sessionId} store-owned lease ${phase} ${timeout ? `did not answer within ${leaseCallMs} ms` : "failed"}; the turn's outcome stands`);
            return timeout ? "timeout" : "failed";
        }
    };

    // 1. The store's head, metadata only. Its ETag (or content hash) pins the commit to this exact head.
    const probe = await runPhase("read", deadlines.read, request.signal, () => store.probeSnapshotArchive(sessionId, epoch));
    const expectedHead = headOf(probe);
    const baseVersion = probe.exists ? probe.version : 0;

    // 2. A turn key the head already carries: its result comes from the worker-owned record. No sandbox is contacted.
    if (probe.exists && probe.turnKey === turnKey) {
        const stored = await runPhase("read", deadlines.read, request.signal, () => store.readTrustedTurnCommit(sessionId, epoch));
        if (stored && stored.turnKey === turnKey) return Object.freeze({ status: "stored" as const, version: probe.version, result: stored.result, sandboxContacted: false });
        throw new StoreOwnedError("STORE_OWNED_RESULT_UNAVAILABLE", "this turn was already committed but its result record is missing; the turn is not run again");
    }
    if (request.requireHead === true && expectedHead === null) {
        throw new StoreOwnedError("STORE_OWNED_STATE_MISSING", "a later turn of this session found no stored state; the turn is held instead of starting an empty conversation");
    }

    // 3. The lease. The archive is read at most once, only if the executor asks while the open runs (under the open's signal), and only while the stored head is
    // still the one this turn started from.
    let openSignal: AbortSignal | undefined;
    let openSettled = false;
    let pendingRead: Promise<SnapshotArchiveRead | null> | null = null;
    const readArchive = (): Promise<SnapshotArchiveRead | null> => {
        if (openSettled || !openSignal) {
            return Promise.reject(new StoreOwnedError("STORE_OWNED_INVALID", "the stored archive is read only while the lease opens; this read was refused"));
        }
        const signal = openSignal;
        pendingRead ??= (async () => {
            const archive = await runPhase("read", deadlines.read, signal, () => store.readSnapshotArchive(sessionId, epoch, { maxBytes: cap }));
            const got = archive === null ? null : { version: archive.version, contentHash: archive.contentHash };
            if (!sameHead(got, expectedHead)) {
                throw new StoreOwnedError("STORE_OWNED_HYDRATE_MISMATCH", "the stored head changed while this turn was opening; the turn may be retried from the stored head", { terminal: false });
            }
            return archive;
        })();
        return pendingRead;
    };
    // A lease returned after the open was abandoned is closed in the background, under the lease calls' bound and traced as they are; the open's outcome stands.
    const closeLate = (value: unknown) => {
        const lateClose = (value as { close?: unknown } | null)?.close;
        if (typeof lateClose !== "function") return;
        trace(`session=${sessionId} store-owned lease returned after its open was abandoned; closing it`);
        void leaseCall("close", () => Reflect.apply(lateClose, value, []));
    };
    let opened: unknown;
    try {
        opened = await runPhase("open", deadlines.open, request.signal, (signal) => {
            openSignal = signal;
            return openStoreOwned.call(request.provider, {
                sessionId,
                epoch,
                target: request.target,
                turnKey,
                requestHandler: handler,
                expectedHead,
                readArchive,
                signal,
            });
        }, closeLate);
    } catch (cause) {
        if (isStoreOwnedError(cause) || isOpaqueArchiveError(cause)) throw cause;
        throw new StoreOwnedError("STORE_OWNED_OPEN_FAILED", "the executor could not open a runtime for this turn; nothing was committed and the turn may be retried", { terminal: false, cause });
    } finally {
        openSettled = true;
    }
    let lease: RemoteStoreOwnedLease;
    try {
        lease = assertStoreOwnedLease(opened);
    } catch (error) {
        const refusedClose = (opened as { close?: unknown } | null)?.close;
        if (typeof refusedClose === "function") await leaseCall("close", () => Reflect.apply(refusedClose, opened, []));
        throw error;
    }

    let closing: Promise<{ readonly failed: boolean }> | null = null;
    const close = (): Promise<{ readonly failed: boolean }> => (closing ??= leaseCall("close", () => lease.close()).then((outcome) => ({ failed: outcome !== "ok" })));
    // An invalidation that fails or does not answer cannot be repaired here: the next open compares `(version, contentHash)`, the provider cleared the sandbox's
    // label when this lease opened, and the cache is still only a cache.
    const invalidate = async (reason: string): Promise<void> => {
        if (typeof lease.invalidateWarmCache !== "function") return;
        await leaseCall("invalidate", () => lease.invalidateWarmCache!(reason));
    };

    try {
        // The sandbox must hold exactly the stored head, or nothing when the store holds nothing: anything else would be committed over the head.
        if (!sameHead(lease.hydratedHead, expectedHead) || (lease.reusedWarm && expectedHead === null)) {
            await invalidate("hydrate-mismatch");
            throw new StoreOwnedError(
                "STORE_OWNED_HYDRATE_MISMATCH",
                "the sandbox's state is not the stored head; the turn was not run",
                { terminal: typeof lease.invalidateWarmCache !== "function" },
            );
        }

        // 4. The ordinary turn.
        let produced: unknown;
        try {
            // The sandbox holds exactly the stored head (checked above), kept warm or hydrated from the archive, so the native session is there whenever the store has
            // a head: the turn resumes it. Only a session with no head in this epoch creates one (turn 0 or the first turn of an epoch; a later turn without one was
            // held above). So no turn of a session whose conversation the store holds is bound with `resume: false`, which past turn 0 means the remote lost it.
            produced = await request.runBody(lease, { baseVersion, resume: expectedHead !== null });
        } catch (error) {
            await invalidate("turn-failed");
            throw error;
        }
        let result: unknown;
        try {
            result = jsonSnapshot(produced);
        } catch (error) {
            await invalidate("result-invalid");
            throw error;
        }
        if ((result as { type?: unknown } | null)?.type === "cancelled") {
            // A cancelled attempt (a lost activity lock, a cancel or a delete) is never committed, as for a local session: a stored cancelled result under
            // its turn key would end the retry without running the turn. Its sandbox state is not the head; a lost lock's retry runs the turn from the stored head.
            await invalidate("turn-cancelled");
            const end = await close();
            return Object.freeze({ status: "unpublished" as const, unpublishedReason: "cancelled" as const, version: baseVersion, result, leaseCloseFailed: end.failed });
        }
        if ((result as { type?: unknown } | null)?.type === "stopped") {
            // A stopped turn is discarded: its sandbox state is not the head.
            await invalidate("turn-stopped");
            const end = await close();
            return Object.freeze({ status: "unpublished" as const, unpublishedReason: "stopped" as const, version: baseVersion, result, leaseCloseFailed: end.failed });
        }
        const failed = result as { type?: unknown; transportLoss?: unknown; message?: unknown } | null;
        if (failed?.type === "error" && (failed.transportLoss === true || isConnectionClosedMessage(failed.message))) {
            // The turn lost its Copilot runtime connection: the sandbox may hold a torn conversation. Nothing is committed; the retry starts from the stored head.
            // A result in the connection-closed words without the transport-loss flag (the inactivity watchdog, a session error) too, as for any remote turn
            // (runTurn's remote guard).
            await invalidate("transport-loss");
            const end = await close();
            return Object.freeze({ status: "unpublished" as const, unpublishedReason: "transport_loss" as const, version: baseVersion, result, leaseCloseFailed: end.failed });
        }

        // 5. One opaque archive, bounded before the store sees it.
        let archive: RemoteStoreOwnedArchive;
        try {
            archive = await runPhase("dehydrate", deadlines.dehydrate, request.signal, (signal) => lease.dehydrateArchive({ sessionId, epoch, signal }));
        } catch (cause) {
            // A cancel or a phase deadline (a StoreOwnedError of runPhase) stays what it was, and is checked first.
            if (!isStoreOwnedError(cause) && isArchiveTooLarge(cause)) {
                // The sandbox will not pack an archive within the cap: settled as a returned archive over the cap is, since a retry cannot make it fit.
                await invalidate("archive-rejected");
                const tooLarge = new OpaqueArchiveError("ARCHIVE_TOO_LARGE", `the sandbox reported its archive is over the ${cap}-byte cap; nothing was stored`);
                (tooLarge as { cause?: unknown }).cause = cause;
                throw tooLarge;
            }
            await invalidate("dehydrate-failed");
            if (isStoreOwnedError(cause)) throw cause;
            throw new StoreOwnedError("STORE_OWNED_DEHYDRATE_FAILED", "the sandbox could not produce its archive; the turn was not committed and may be retried from the stored head", { terminal: false, cause });
        }
        const size = archive?.archiveBytes instanceof Uint8Array ? archive.archiveBytes.byteLength : -1;
        if (size < 1 || size > cap) {
            await invalidate("archive-rejected");
            throw size < 1
                ? new OpaqueArchiveError("ARCHIVE_INVALID", "the sandbox returned no archive bytes; nothing was stored")
                : new OpaqueArchiveError("ARCHIVE_TOO_LARGE", `the archive is ${size} bytes, over the ${cap}-byte cap; nothing was stored`);
        }
        let fit: ReturnType<typeof fitTurnCommit>;
        try {
            fit = fitTurnCommit(turnKey, result);
        } catch (error) {
            // The result does not fit its record even with its display text cut (`ARCHIVE_TOO_LARGE`): nothing is stored.
            await invalidate("result-too-large");
            throw error;
        }
        // The turn's cancellation, read live: a cut (a lost lock, a cancel, a drain) since the signal last saw it commits nothing, as a cancelled attempt.
        const cut = () => request.signal?.aborted === true || request.isCancelled?.() === true;
        const cancelledBeforeWrite = async () => {
            await invalidate("turn-cancelled");
            const end = await close();
            return Object.freeze({ status: "unpublished" as const, unpublishedReason: "cancelled" as const, version: baseVersion, result, leaseCloseFailed: end.failed });
        };
        if (cut()) return await cancelledBeforeWrite();
        let cutAtWrite = false;
        let committed: SnapshotCommitResult;
        try {
            committed = await runPhase("commit", deadlines.commit, request.signal, () => {
                // Read synchronously, with nothing awaited between it and the write.
                if (cut()) {
                    cutAtWrite = true;
                    throw new StoreOwnedError("STORE_OWNED_ABORTED", "the turn was cancelled before its commit", { terminal: false });
                }
                return store.commitSnapshotArchive(sessionId, {
                    baseVersion,
                    turnKey,
                    archiveBytes: archive.archiveBytes,
                    codec: archive.codec,
                    ...(archive.rawSizeBytes !== undefined ? { rawSizeBytes: archive.rawSizeBytes } : {}),
                    ...(probe.etag ? { expectedEtag: probe.etag } : {}),
                    maxArchiveBytes: cap,
                    turnCommit: fit.turnCommit,
                }, epoch);
            });
        } catch (error) {
            if (cutAtWrite) return await cancelledBeforeWrite();
            await invalidate(error instanceof SnapshotConflictError ? "snapshot-conflict" : "commit-failed");
            if (error instanceof SnapshotConflictError) {
                // store-wins: another writer advanced the head. The session is not bricked; the next turn rehydrates what won.
                const end = await close();
                return Object.freeze({
                    status: "unpublished" as const,
                    unpublishedReason: "conflict" as const,
                    version: error.storedVersion,
                    ...(error.storedTurnKey ? { storedTurnKey: error.storedTurnKey } : {}),
                    result,
                    leaseCloseFailed: end.failed,
                });
            }
            throw error;
        }

        if (committed.alreadyCommitted) {
            // A racing attempt of this same turn won; this sandbox's state is not its bytes. Its result is the one that counts.
            await invalidate("already-committed");
            const winner: TrustedTurnCommit | null = await runPhase("read", deadlines.read, request.signal, () => store.readTrustedTurnCommit(sessionId, epoch));
            if (winner && winner.turnKey === turnKey) {
                await close();
                return Object.freeze({ status: "stored" as const, version: committed.version, result: winner.result, sandboxContacted: true });
            }
            throw new StoreOwnedError("STORE_OWNED_RESULT_UNAVAILABLE", "a racing attempt of this turn committed first and its result record is missing; the turn is not run again");
        }
        if (typeof lease.acknowledgeCommit === "function"
            && await leaseCall("acknowledge", () => lease.acknowledgeCommit!({ version: committed.version, contentHash: committed.contentHash })) !== "ok") {
            // The acknowledgement may still land later, on this same lease: the provider fences it with this invalidation, so it labels nothing.
            await invalidate("acknowledge-failed");
        }
        const end = await close();
        return Object.freeze({
            status: "committed" as const,
            version: committed.version,
            contentHash: committed.contentHash,
            sizeBytes: committed.sizeBytes ?? size,
            ...(committed.rawSizeBytes !== undefined ? { rawSizeBytes: committed.rawSizeBytes } : {}),
            result,
            hostId: lease.hostId,
            reusedWarm: lease.reusedWarm,
            hydratedHead: lease.hydratedHead,
            turnRecord: fit.record,
            leaseCloseFailed: end.failed,
        });
    } finally {
        await close();
    }
}

// ─── The bridge between the durable runTurn activity and the turn ──────────

/**
 * What the durable turn sees of one started store-owned turn: it is waiting at its body, with the lease's client bound for `getOrCreate`. `quiesce` drops the worker's native
 * session before the archive is taken; `commit` hands the result over (archive, conditional commit, close); `abort` ends a turn that did not reach its commit.
 */
export interface StoreOwnedTurnPolicy {
    readonly kind: "store-owned";
    readonly sessionId: string;
    readonly transcriptEpoch: number;
    readonly turnKey: string;
    /** The stored head's version the turn started from (0 when none): the turn's base for telemetry. */
    readonly baseVersion: number;
    /**
     * Whether the turn's binding resumes the native session the sandbox holds (the store holds a head in this epoch) rather than creating one (it holds none: turn 0 or
     * the first turn of an epoch).
     */
    readonly resume: boolean;
    quiesce(): Promise<void>;
    commit(result: unknown): Promise<StoreOwnedTurnOutcome>;
    /**
     * Ends a turn that did not reach its commit: the warm cache is invalidated and the lease closed. It never throws and never replaces the error that ended the turn (a body
     * failure, a terminal refusal, or the cut a worker drain makes); the caller keeps that error. Idempotent.
     */
    abort(cause: unknown): Promise<void>;
}

export interface StoreOwnedTurnStartInput {
    readonly sessionId: string;
    readonly transcriptEpoch: number;
    readonly turnKey: string;
    readonly target: Readonly<StoreOwnedTarget>;
    readonly provider: Pick<ComputeProvider, "openStoreOwned"> | null;
    readonly store: unknown;
    readonly requestHandler: RemoteRuntimeRequestHandler;
    readonly requireHead?: boolean;
    /**
     * Binds the turn's native client for `getOrCreate`, for the turn's compute target (`options.targetId`, the target's id); `options.resume` says whether the sandbox
     * already holds the native session (a stored head) or must create it. Throws, and the lease is closed, when the client is still bound to another session.
     */
    readonly bindRuntime: (binding: RemoteRuntimeBinding, options: RemoteRuntimeBindOptions) => void;
    /** Drops the worker's native session and releases the turn's binding; idempotent. It does not close the lease: the turn does. */
    readonly releaseRuntime: () => Promise<void>;
    readonly trace: (message: string) => void;
    /** The turn's cancellation (a lost activity lock, a cancel, a delete or a worker drain), for every phase and the provider. */
    readonly signal?: AbortSignal;
    /** The same cancellation, read live just before the conditional write (StoreOwnedTurnRequest.isCancelled). */
    readonly isCancelled?: () => boolean;
}

/**
 * Starts one store-owned turn: the probe, the lease and its hydrate check. Returns once the turn is ready to run on the bound native client (it is waiting at its body). A refusal
 * is a typed error and nothing was committed. A turn key that was committed in the meantime is a non-terminal refusal: the repeat answers from the stored record at its start.
 */
export async function beginStoreOwnedTurn(input: StoreOwnedTurnStartInput): Promise<StoreOwnedTurnPolicy> {
    const sessionId = requireStoreOwnedSessionId(input.sessionId);
    const turnKey = requireText(input.turnKey, "the turn key");
    const epoch = requireEpoch(input.transcriptEpoch);
    const provider = input.provider;
    if (!provider || typeof provider.openStoreOwned !== "function") {
        throw new StoreOwnedError("STORE_OWNED_EXECUTOR_UNAVAILABLE", "this worker has no compute provider implementing openStoreOwned for this target; the turn is held and no local session is started", { terminal: false });
    }

    let bodyEntered = false;
    let finished = false;
    let baseVersion = 0;
    let resume = false;
    let resolveBody!: (value: unknown) => void;
    let rejectBody!: (reason: unknown) => void;
    const bodyResult = new Promise<unknown>((resolve, reject) => { resolveBody = resolve; rejectBody = reject; });
    bodyResult.catch(() => undefined);
    let signalStart!: () => void;
    let failStart!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { signalStart = resolve; failStart = reject; });
    started.catch(() => undefined);

    const run = runStoreOwnedRemoteTurn({
        sessionId,
        epoch,
        turnKey,
        target: input.target,
        store: input.store,
        provider,
        requestHandler: input.requestHandler,
        ...(input.requireHead ? { requireHead: true } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.isCancelled ? { isCancelled: input.isCancelled } : {}),
        trace: input.trace,
        runBody: async (lease, context) => {
            baseVersion = context.baseVersion;
            resume = context.resume;
            // The session manager binds the lease's client for this turn. The turn, not the manager, closes the lease.
            input.bindRuntime(Object.freeze({ client: lease.client }), Object.freeze({ targetId: input.target.target.id, resume }));
            bodyEntered = true;
            signalStart();
            return await bodyResult;
        },
    }).then(
        (outcome) => {
            if (!bodyEntered) {
                failStart(outcome.status === "stored"
                    ? new StoreOwnedError("STORE_OWNED_TURN_ALREADY_COMMITTED", "this turn was committed while it was starting; a repeat of the turn returns its stored result", { terminal: false })
                    : new StoreOwnedError("STORE_OWNED_ABORTED", "the store-owned turn ended without running its body", { terminal: false }));
            }
            return outcome;
        },
        (error: unknown) => {
            if (!bodyEntered) failStart(error);
            throw error;
        },
    );
    run.catch(() => undefined);

    await started;
    input.trace(`session=${sessionId} store-owned turn ${turnKey} ready on the bound runtime (base v${baseVersion}, ${resume ? "resume" : "create"})`);

    return Object.freeze({
        kind: "store-owned" as const,
        sessionId,
        transcriptEpoch: epoch,
        turnKey,
        baseVersion,
        resume,
        quiesce: () => input.releaseRuntime(),
        commit: async (result: unknown): Promise<StoreOwnedTurnOutcome> => {
            if (finished) throw new StoreOwnedError("STORE_OWNED_ABORTED", "this store-owned turn was already completed or aborted; it is not committed again");
            finished = true;
            resolveBody(result);
            return await run;
        },
        abort: async (cause: unknown): Promise<void> => {
            if (finished) return;
            finished = true;
            if (bodyEntered) rejectBody(cause ?? new Error("the turn ended before its commit"));
            // The body's rejection makes the runner invalidate the warm cache and close the lease; its own error is the caller's, not ours.
            await run.then(() => undefined, () => undefined);
        },
    });
}

// ─── Failures of the native session on the remote runtime ──────────────────

const PERMANENT_BROKER_REFUSAL = /refusing a model (?:request|WebSocket)/i;
// The broker's refusals of a binding or grant that ended or belongs to an earlier turn (compute-runtime.ts RemoteRuntimeRequestHandler): a later attempt binds again, so
// they are retried, never settled. A request that names another session stays permanent.
const TRANSIENT_BROKER_REFUSAL = /refusing a model request: (?:this session holds no model grant|this runtime was bound for an earlier turn|this session's model grant ended|this runtime's turn has not bound it|this runtime's turn ended)/i;
const PERMANENT_TOOL_REFUSAL = /duplicate\s+(?:tool|custom\s+tool)|tool\s+\S+\s+(?:is\s+)?already\s+(?:registered|defined|exists)/i;

function messageOf(value: unknown): string {
    return value instanceof Error ? value.message : typeof value === "string" ? value : "";
}

/**
 * The refusal `message` reports, if any: one the worker's own broker made (permanent, or retryable when the turn's binding or grant ended), or tool declarations the runtime
 * refused as a duplicate (permanent). The text may come from the remote runtime, which can echo it: a runtime that does so only ends or retries its own turn.
 */
function refusalOf(message: string, cause: unknown): StoreOwnedError | undefined {
    if (PERMANENT_BROKER_REFUSAL.test(message) && TRANSIENT_BROKER_REFUSAL.test(message)) {
        return new StoreOwnedError("STORE_OWNED_BROKER_REFUSED", "the worker's model broker refused a request of the remote runtime because the turn's binding or model grant ended; the turn may be retried from the stored head", { terminal: false, cause });
    }
    if (PERMANENT_BROKER_REFUSAL.test(message)) {
        return new StoreOwnedError("STORE_OWNED_BROKER_REFUSED", "the worker's model broker refused a request of the remote runtime; the session's model provider configuration cannot be served remotely", { cause });
    }
    if (PERMANENT_TOOL_REFUSAL.test(message)) {
        return new StoreOwnedError("STORE_OWNED_SESSION_UNAVAILABLE", "the remote runtime refused the session's tool declarations as a duplicate; the session's tool configuration is what must change", { cause });
    }
    return undefined;
}

/**
 * What a failure to create or resume the native session on the remote runtime, or a session error the model run reported, means for the turn. A typed error is kept. A refusal the
 * worker's own broker made, or a tool declaration the runtime refuses as a duplicate, is permanent (the configuration is what is wrong, so repeating the turn cannot help), also when
 * it is the cause of the retryable RemoteRuntimeError a failed remote create or resume becomes (SessionManager.getOrCreate); a broker refusal because the turn's binding or grant
 * ended is a retryable STORE_OWNED_BROKER_REFUSED. Anything else is a cache problem: the sandbox is invalidated, and the turn may be retried from the stored head. The text is
 * the error's, which a remote runtime can echo (see refusalOf).
 */
export function classifyStoreOwnedSessionFailure(error: unknown, text?: string): unknown {
    if (isStoreOwnedError(error) || isOpaqueArchiveError(error)) return error;
    const typed = error as { name?: unknown; terminal?: unknown; cause?: unknown } | null;
    if (typed?.name === "RemoteRuntimeError" || typed?.name === "ComputeTargetError") {
        const refusal = typed.name === "RemoteRuntimeError" && typed.terminal === false ? refusalOf(messageOf(typed.cause), typed.cause) : undefined;
        return refusal?.terminal ? refusal : error;
    }
    return refusalOf(text ?? messageOf(error), error)
        ?? new StoreOwnedError("STORE_OWNED_SESSION_UNAVAILABLE", "the native session could not be created or resumed on the remote sandbox; the turn may be retried from the stored head", { terminal: false, cause: error });
}
