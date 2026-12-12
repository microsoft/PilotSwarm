/**
 * Run-as-me emergency stop (migration 0112).
 *
 * One operator flag, read from the catalog, closes user-token intake and ends calls made as users without a restart:
 * - every gate reads it and fails closed: the broker at the start of getToken and on every poll of a wait for the
 *   owner's answer, the dispatch check before a call is sent (the same query as the revoke generations), and the
 *   portal before it seals or writes a handoff, and the token store again in the transaction that writes an approval
 *   (serialized with setStop: the approval holds the stop row FOR SHARE);
 * - each worker polls it (PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS, default 15 s) and, once it reads a new stop, aborts
 *   every user-token call and broker wait in flight in this process and closes its MCP relays.
 * Resume clears the flag. A stop deletes and revokes nothing: stored tokens stay as they are.
 *
 * Stop support is mandatory: a token store or portal transport that cannot read the flag serves no user token and takes
 * no approved handoff, and a worker whose token store cannot read it enables no user-token delegation.
 */
import { IdentitySessionError } from "./identity-sessions.js";

export const IDENTITY_TOKEN_STOPPED = "IDENTITY_TOKEN_STOPPED";
/** The stop cannot be read (no reader, no row, or a failed read): every gate that needs it refuses. */
export const IDENTITY_TOKEN_STOP_UNAVAILABLE = "IDENTITY_TOKEN_STOP_UNAVAILABLE";
export const IDENTITY_TOKEN_STOP_POLL_MS_ENV = "PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS";
export const IDENTITY_TOKEN_STOP_POLL_DEFAULT_MS = 15_000;
export const IDENTITY_TOKEN_STOP_POLL_MIN_MS = 1_000;
export const IDENTITY_TOKEN_STOP_REASON_MAX = 200;

export interface IdentityTokenStopActor { provider: string; subject: string }

/** The stop flag as the catalog holds it. `generation` moves on with every change; times are epoch ms. */
export interface IdentityTokenStopState {
    stopped: boolean;
    generation: number;
    changedAt: number | null;
    changedBy: IdentityTokenStopActor | null;
    reason: string | null;
}

export interface IdentityTokenStopInput {
    stopped: boolean;
    /** The signed-in admin who changed it (the portal refuses every caller who is not one). */
    by?: IdentityTokenStopActor | null;
    reason?: string | null;
}

export interface IdentityTokenStopStore {
    /** Throws when the flag cannot be read; every caller then fails closed. */
    getStop(): Promise<IdentityTokenStopState>;
    /** Set or clear the flag; the generation moves on. Answers the new state. */
    setStop(input: IdentityTokenStopInput): Promise<IdentityTokenStopState>;
}

/** True when a token store can read the operator's stop. Live delegation and approved intake need it. */
export function identityTokenStopReadable(store: unknown): store is Pick<IdentityTokenStopStore, "getStop"> {
    return typeof store === "object" && store !== null && typeof (store as { getStop?: unknown }).getStop === "function";
}

/**
 * The worker's decision: user-token delegation is kept only when the catalog's token store can read the operator's
 * stop. Otherwise the stop could not be checked, so the delegation is dropped (fail closed: as-me tools refuse as they do
 * without delegation, and no MCP relay or stop watcher starts) and one fixed line is logged. Answers the delegation to
 * use and the store the stop watcher reads (both null when refused or when delegation is not configured).
 */
export function identityDelegationStopSupport<T>(
    delegation: T | null | undefined,
    catalog: { identityTokenStore?(): unknown } | null | undefined,
    log: (line: string) => void = (line) => console.warn(line),
): { delegation: T | null; stopStore: Pick<IdentityTokenStopStore, "getStop"> | null } {
    if (!delegation) return { delegation: null, stopStore: null };
    let store: unknown = null;
    try {
        const read = catalog && typeof catalog.identityTokenStore === "function" ? catalog.identityTokenStore : null;
        store = read ? read.call(catalog) : null;
    } catch {
        store = null;
    }
    if (!identityTokenStopReadable(store)) {
        log(`[identity] user-token delegation not enabled: ${IDENTITY_TOKEN_STOP_UNAVAILABLE}`);
        return { delegation: null, stopStore: null };
    }
    return { delegation, stopStore: store };
}

/** The refusal every gate answers while the stop is on. Fixed text. */
export function identityTokenStoppedError(): IdentitySessionError {
    return new IdentitySessionError("Calls made as users are stopped by an administrator.", IDENTITY_TOKEN_STOPPED, 503);
}

/** A stop request with a malformed field. */
function invalidStop(message: string): IdentitySessionError {
    return new IdentitySessionError(message, "INVALID_REQUEST", 400);
}

/** The reason as stored: control characters folded, trimmed and clipped; null when empty. */
export function cleanIdentityTokenStopReason(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
    return text ? text.slice(0, IDENTITY_TOKEN_STOP_REASON_MAX) : null;
}

/** The changer as stored: both fields or nothing. */
export function identityTokenStopActor(by: unknown): IdentityTokenStopActor | null {
    const provider = typeof (by as any)?.provider === "string" ? (by as any).provider.trim() : "";
    const subject = typeof (by as any)?.subject === "string" ? (by as any).subject.trim() : "";
    return provider && subject ? { provider, subject } : null;
}

/** Check a stop change before it is written. */
export function assertIdentityTokenStopInput(input: unknown): IdentityTokenStopInput {
    if (typeof (input as any)?.stopped !== "boolean") throw invalidStop("stopped must be true or false.");
    return input as IdentityTokenStopInput;
}

/** The watcher's poll interval: the setting in milliseconds, at least one second; unset or invalid gives 15 s. */
export function identityTokenStopPollMs(env: Record<string, string | undefined> = process.env): number {
    const raw = String(env?.[IDENTITY_TOKEN_STOP_POLL_MS_ENV] ?? "").trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value)) return IDENTITY_TOKEN_STOP_POLL_DEFAULT_MS;
    return Math.max(IDENTITY_TOKEN_STOP_POLL_MIN_MS, value);
}

/** In memory, with the catalog store's contract (tests and single-process hosts). */
export function createMemoryIdentityTokenStopStore(initial: Partial<IdentityTokenStopState> = {}): IdentityTokenStopStore & { readonly state: IdentityTokenStopState } {
    let state: IdentityTokenStopState = {
        stopped: initial.stopped === true,
        generation: Number.isSafeInteger(initial.generation) ? initial.generation as number : 0,
        changedAt: initial.changedAt ?? null,
        changedBy: identityTokenStopActor(initial.changedBy),
        reason: cleanIdentityTokenStopReason(initial.reason),
    };
    const copy = (s: IdentityTokenStopState): IdentityTokenStopState => ({ ...s, changedBy: s.changedBy ? { ...s.changedBy } : null });
    return {
        get state() { return copy(state); },
        async getStop() { return copy(state); },
        async setStop(input) {
            const checked = assertIdentityTokenStopInput(input);
            state = {
                stopped: checked.stopped,
                generation: state.generation + 1,
                changedAt: Date.now(),
                changedBy: identityTokenStopActor(checked.by),
                reason: cleanIdentityTokenStopReason(checked.reason),
            };
            return copy(state);
        },
    };
}

// The user-token calls and broker waits in flight in this process. A stop aborts them all.
const inFlight = new Set<AbortController>();

/** Register one call's controller until the returned release runs. */
export function trackIdentityTokenCall(controller: AbortController): () => void {
    inFlight.add(controller);
    return () => { inFlight.delete(controller); };
}

/** How many calls and waits are registered now. */
export function identityTokenCallsInFlight(): number {
    return inFlight.size;
}

/** Abort every registered call and wait with IDENTITY_TOKEN_STOPPED. Answers how many were aborted. */
export function abortIdentityTokenCalls(): number {
    const controllers = [...inFlight];
    inFlight.clear();
    for (const controller of controllers) {
        try { controller.abort(identityTokenStoppedError()); } catch { /* an abort listener's failure never stops the rest */ }
    }
    return controllers.length;
}

/** True when the signal was aborted by a stop. */
export function identityTokenStopAborted(signal: AbortSignal | null | undefined): boolean {
    return signal?.aborted === true && (signal.reason as { code?: unknown } | undefined)?.code === IDENTITY_TOKEN_STOPPED;
}

export interface IdentityTokenStopWatcher {
    readonly pollMs: number;
    /** One read of the flag, applied. Never throws. */
    poll(): Promise<void>;
    /** End the polling. */
    stop(): void;
}

/**
 * Poll the stop flag. On a stop with a generation this watcher has not acted on yet: abort every registered call and
 * wait, and close the MCP relays. A failed read is logged and changes nothing; the per-call gates fail closed.
 */
export function startIdentityTokenStopWatcher(options: {
    store: Pick<IdentityTokenStopStore, "getStop">;
    /** Defaults to PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS. */
    pollMs?: number;
    env?: Record<string, string | undefined>;
    /** The MCP relay host to close on a stop, read at that moment. */
    relays?: () => { closeAll(): void } | null | undefined;
    log?: (line: string) => void;
    /** Runs `fn` every `ms` and answers a cancel function (default: an unref'd setInterval). */
    schedule?: (fn: () => void, ms: number) => () => void;
}): IdentityTokenStopWatcher {
    const store = options.store;
    const log = options.log ?? ((line: string) => console.warn(line));
    const pollMs = typeof options.pollMs === "number" && Number.isFinite(options.pollMs) && options.pollMs > 0
        ? Math.max(IDENTITY_TOKEN_STOP_POLL_MIN_MS, Math.trunc(options.pollMs))
        : identityTokenStopPollMs(options.env ?? process.env);
    const schedule = options.schedule ?? ((fn: () => void, ms: number) => {
        const timer = setInterval(fn, ms);
        (timer as { unref?: () => void }).unref?.();
        return () => clearInterval(timer);
    });
    let applied: number | null = null;
    let running: Promise<void> | null = null;
    let ended = false;

    const readAndApply = async () => {
        let state: IdentityTokenStopState;
        try {
            state = await store.getStop();
        } catch {
            log("[identity] the user-token stop flag could not be read; nothing was aborted (every call still checks it).");
            return;
        }
        if (state?.stopped !== true) {
            applied = null;
            return;
        }
        const generation = Number.isSafeInteger(state.generation) ? state.generation : -1;
        if (applied === generation) return;
        applied = generation;
        const aborted = abortIdentityTokenCalls();
        let relaysClosed = false;
        try {
            const relays = options.relays?.();
            if (relays) { relays.closeAll(); relaysClosed = true; }
        } catch { /* the relays' own calls were aborted above */ }
        log(JSON.stringify({ event: "identity_token_stop_applied", generation, aborted, relaysClosed }));
    };

    const poll = (): Promise<void> => {
        if (ended) return Promise.resolve();
        if (!running) running = readAndApply().finally(() => { running = null; });
        return running ?? Promise.resolve();
    };
    const cancel = schedule(() => { void poll(); }, pollMs);
    return {
        pollMs,
        poll,
        stop() {
            ended = true;
            cancel();
        },
    };
}
