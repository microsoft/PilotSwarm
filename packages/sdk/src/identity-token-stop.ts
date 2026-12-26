/**
 * Owner-bound emergency stop (migration 0115).
 *
 * One operator flag, read from the catalog, closes user-token intake and ends calls made as users without a restart:
 * - every gate reads it and fails closed: the broker at the start of getToken and on every poll of a wait for the
 *   owner's answer, the dispatch check before a call is sent (the same query as the revoke generations), and the
 *   portal before it seals or writes a handoff, and the token store again in the transaction that writes an approval
 *   (serialized with setStop: the approval holds the stop row FOR SHARE);
 * - each worker polls it (PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS, default 15 s) and, once it reads a new stop, aborts
 *   every user-token call and broker call in flight in this process and closes its MCP relays. The flag keeps the
 *   generation of the last stop, so a stop and resume between two reads is acted on too;
 * - a worker that cannot verify the flag (failed or slow reads, each bounded) for longer than
 *   PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS (default three polls) ends the same work with
 *   IDENTITY_TOKEN_STOP_UNAVAILABLE until a read succeeds again;
 * - once a watcher is installed, no call made as a user is admitted (and the worker opens no MCP relay) until its first
 *   read succeeds (the baseline): before that every admission refuses with IDENTITY_TOKEN_STOP_UNAVAILABLE;
 * - each admitted call is bound to the last-stop generation it was admitted under, and the dispatch check refuses it
 *   with IDENTITY_TOKEN_STOPPED when the row's last stop has moved on since, even when that stop is already resumed.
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
/** How long a worker's active owner-token work may go on without a successful read of the flag (default: three polls). */
export const IDENTITY_TOKEN_STOP_UNVERIFIED_MS_ENV = "PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS";
export const IDENTITY_TOKEN_STOP_UNVERIFIED_POLLS = 3;
/** Each read of the flag by the watcher gives up after the poll interval, and never later than this. */
export const IDENTITY_TOKEN_STOP_READ_TIMEOUT_MAX_MS = 10_000;
export const IDENTITY_TOKEN_STOP_REASON_MAX = 200;

export interface IdentityTokenStopActor { provider: string; subject: string }

/**
 * The stop flag as the catalog holds it. `generation` moves on with every change; `lastStopGeneration` is the generation
 * of the last stop (0 before any), kept through a resume; times are epoch ms.
 */
export interface IdentityTokenStopState {
    stopped: boolean;
    generation: number;
    lastStopGeneration: number;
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
 * stop. Otherwise the stop could not be checked, so the delegation is dropped (fail closed: owner-token tools refuse as they do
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

/** The refusal when this worker could not verify the stop for too long (the watcher's bound). Fixed text. */
export function identityTokenStopUnavailableError(): IdentitySessionError {
    return new IdentitySessionError("The stop state of user tokens is unavailable.", IDENTITY_TOKEN_STOP_UNAVAILABLE, 503);
}

/** A fresh refusal for a call the stop watcher aborted: unavailable when that was the reason, otherwise stopped. */
export function identityTokenAbortError(reason: unknown): IdentitySessionError {
    return (reason as { code?: unknown } | null | undefined)?.code === IDENTITY_TOKEN_STOP_UNAVAILABLE
        ? identityTokenStopUnavailableError() : identityTokenStoppedError();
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

/**
 * The watcher's bound on unverified running time: the setting in milliseconds, at least one poll; unset or invalid gives
 * three polls (45 s with the default poll).
 */
export function identityTokenStopUnverifiedMs(env: Record<string, string | undefined> = process.env, pollMs: number = identityTokenStopPollMs(env)): number {
    const raw = String(env?.[IDENTITY_TOKEN_STOP_UNVERIFIED_MS_ENV] ?? "").trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value)) return IDENTITY_TOKEN_STOP_UNVERIFIED_POLLS * pollMs;
    return Math.max(pollMs, value);
}

/** In memory, with the catalog store's contract (tests and single-process hosts). */
export function createMemoryIdentityTokenStopStore(initial: Partial<IdentityTokenStopState> = {}): IdentityTokenStopStore & { readonly state: IdentityTokenStopState } {
    const generation = Number.isSafeInteger(initial.generation) ? initial.generation as number : 0;
    let state: IdentityTokenStopState = {
        stopped: initial.stopped === true,
        generation,
        lastStopGeneration: Number.isSafeInteger(initial.lastStopGeneration) ? initial.lastStopGeneration as number
            : initial.stopped === true ? generation : 0,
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
            const next = state.generation + 1;
            state = {
                stopped: checked.stopped,
                generation: next,
                // A resume keeps the last stop's generation, so a watcher that reads only the resumed state still acts.
                lastStopGeneration: checked.stopped ? next : state.lastStopGeneration,
                changedAt: Date.now(),
                changedBy: identityTokenStopActor(checked.by),
                reason: cleanIdentityTokenStopReason(checked.reason),
            };
            return copy(state);
        },
    };
}

// The user-token calls and broker calls in flight in this process. A stop aborts them all.
const inFlight = new Set<AbortController>();

// One entry per stop watcher running in this process: ready once its first read of the flag succeeded (the baseline).
// Admission is open while every watcher has a baseline, so a process without a watcher (the portal, a broker alone) is
// not gated. A stopped watcher's entry is removed.
const admissionGates = new Set<{ ready: boolean }>();

/** True unless a stop watcher is installed in this process and has not read the flag successfully yet. */
export function identityTokenStopAdmissionOpen(): boolean {
    for (const gate of admissionGates) if (!gate.ready) return false;
    return true;
}

/**
 * The admission gate of every call made as a user (userFetch, broker getToken): while an installed stop watcher has no
 * baseline, the call is refused with IDENTITY_TOKEN_STOP_UNAVAILABLE before any credential read, handoff take, request
 * or send.
 */
export function assertIdentityTokenStopAdmission(): void {
    if (!identityTokenStopAdmissionOpen()) throw identityTokenStopUnavailableError();
}

/**
 * A getter that creates its value with `create` the first time it is asked while admission is open (the stop baseline
 * exists), and answers null whenever admission is closed. The worker creates its MCP relay host through it.
 */
export function afterIdentityTokenStopBaseline<T>(create: () => T): () => T | null {
    let created = false;
    let value: T | null = null;
    return () => {
        if (!identityTokenStopAdmissionOpen()) return null;
        if (!created) {
            value = create();
            created = true;
        }
        return value;
    };
}

/** Register one call's controller until the returned release runs. */
export function trackIdentityTokenCall(controller: AbortController): () => void {
    inFlight.add(controller);
    return () => { inFlight.delete(controller); };
}

/** How many calls and waits are registered now. */
export function identityTokenCallsInFlight(): number {
    return inFlight.size;
}

/** True when `signal` belongs to a call registered now (so a stop aborts it). */
export function identityTokenCallTracked(signal: AbortSignal | null | undefined): boolean {
    if (!signal) return false;
    for (const controller of inFlight) if (controller.signal === signal) return true;
    return false;
}

/**
 * Abort every registered call and wait: with IDENTITY_TOKEN_STOPPED (a stop), or with IDENTITY_TOKEN_STOP_UNAVAILABLE
 * ("unavailable": the stop could not be verified for too long). Answers how many were aborted.
 */
export function abortIdentityTokenCalls(reason: "stopped" | "unavailable" = "stopped"): number {
    const controllers = [...inFlight];
    inFlight.clear();
    for (const controller of controllers) {
        const error = reason === "unavailable" ? identityTokenStopUnavailableError() : identityTokenStoppedError();
        try { controller.abort(error); } catch { /* an abort listener's failure never stops the rest */ }
    }
    return controllers.length;
}

/** The code a stop abort carried (IDENTITY_TOKEN_STOPPED or IDENTITY_TOKEN_STOP_UNAVAILABLE), or null. */
export function identityTokenStopAbortCode(signal: AbortSignal | null | undefined): string | null {
    if (signal?.aborted !== true) return null;
    const code = (signal.reason as { code?: unknown } | undefined)?.code;
    return code === IDENTITY_TOKEN_STOPPED || code === IDENTITY_TOKEN_STOP_UNAVAILABLE ? code : null;
}

/** True when the signal was aborted by the stop watcher (a stop, or a stop it could not verify). */
export function identityTokenStopAborted(signal: AbortSignal | null | undefined): boolean {
    return identityTokenStopAbortCode(signal) !== null;
}

export interface IdentityTokenStopWatcher {
    readonly pollMs: number;
    /** Active work ends once the flag has not been read successfully for this long. */
    readonly unverifiedMs: number;
    /** Each read gives up after this long and counts as failed. */
    readonly readTimeoutMs: number;
    /** One read of the flag, applied. Never throws, and settles within the read timeout. */
    poll(): Promise<void>;
    /** True once a read of the flag has succeeded (the baseline); until then this process admits no call made as a user. */
    baselineReady(): boolean;
    /** Settles when the first read succeeds; never rejects. */
    readonly ready: Promise<void>;
    /** The last-stop generation this watcher has handled; null before the baseline. */
    lastStopGeneration(): number | null;
    /** End the polling. */
    stop(): void;
}

/**
 * Poll the stop flag and act on it:
 * - a stop with a generation this watcher has not acted on yet, or a last-stop generation above the one it has acted
 *   on (a stop and resume between two reads): abort every registered call and wait with IDENTITY_TOKEN_STOPPED and
 *   close the MCP relays. The first successful read takes the last stop as already handled, so a worker that starts
 *   after a stop is over aborts nothing for it; that read is also the baseline: until it, this process admits no call
 *   made as a user (assertIdentityTokenStopAdmission), so no call can predate it;
 * - a read that fails or does not answer within the read timeout is logged without its cause. Once no read has
 *   succeeded for the unverified limit (since the last good read, or since the start), every poll aborts the registered
 *   calls and waits with IDENTITY_TOKEN_STOP_UNAVAILABLE and closes the relays, until a read succeeds again. Each change
 *   between verified and unverified is logged once. The per-call gates refuse new work on their own.
 */
export function startIdentityTokenStopWatcher(options: {
    store: Pick<IdentityTokenStopStore, "getStop">;
    /** Defaults to PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS. */
    pollMs?: number;
    /** Defaults to PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS (three polls); never below one poll. */
    unverifiedMs?: number;
    /** Defaults to the poll interval, at most 10 s. */
    readTimeoutMs?: number;
    env?: Record<string, string | undefined>;
    /** The MCP relay host to close on a stop, read at that moment. */
    relays?: () => { closeAll(): void } | null | undefined;
    log?: (line: string) => void;
    /** Runs `fn` every `ms` and answers a cancel function (default: an unref'd setInterval). */
    schedule?: (fn: () => void, ms: number) => () => void;
    /** The clock for the unverified bound (default Date.now). */
    now?: () => number;
    /** Runs `fn` once after `ms` and answers a cancel function (default: an unref'd setTimeout); bounds each read. */
    setTimer?: (fn: () => void, ms: number) => () => void;
}): IdentityTokenStopWatcher {
    const store = options.store;
    const env = options.env ?? process.env;
    const log = options.log ?? ((line: string) => console.warn(line));
    const now = options.now ?? (() => Date.now());
    const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
    const pollMs = positive(options.pollMs)
        ? Math.max(IDENTITY_TOKEN_STOP_POLL_MIN_MS, Math.trunc(options.pollMs))
        : identityTokenStopPollMs(env);
    const unverifiedMs = positive(options.unverifiedMs)
        ? Math.max(pollMs, Math.trunc(options.unverifiedMs))
        : identityTokenStopUnverifiedMs(env, pollMs);
    const readTimeoutMs = positive(options.readTimeoutMs)
        ? options.readTimeoutMs
        : Math.min(pollMs, IDENTITY_TOKEN_STOP_READ_TIMEOUT_MAX_MS);
    const schedule = options.schedule ?? ((fn: () => void, ms: number) => {
        const timer = setInterval(fn, ms);
        (timer as { unref?: () => void }).unref?.();
        return () => clearInterval(timer);
    });
    const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms);
        (timer as { unref?: () => void }).unref?.();
        return () => clearTimeout(timer);
    });
    // The stop generation acted on while it is on (null while running).
    let applied: number | null = null;
    // The last-stop generation already handled; null until the first successful read.
    let appliedLastStop: number | null = null;
    // When the flag was last read successfully (the start of that read); the start of the watcher before any.
    let lastVerified = now();
    let unverified = false;
    let running: Promise<void> | null = null;
    let ended = false;
    // No call made as a user is admitted in this process until this watcher's first good read.
    const gate = { ready: false };
    admissionGates.add(gate);
    let markReady = () => {};
    const ready = new Promise<void>((resolve) => { markReady = () => resolve(); });

    const closeRelays = (): boolean => {
        try {
            const relays = options.relays?.();
            if (relays) { relays.closeAll(); return true; }
        } catch { /* the relays' own calls were aborted already */ }
        return false;
    };

    /** One bounded read: the state, or null when the read failed, answered nothing usable or did not answer in time. */
    const readOnce = async (): Promise<IdentityTokenStopState | null> => {
        let cancel = () => {};
        const timedOut = new Promise<null>((resolve) => { cancel = setTimer(() => resolve(null), readTimeoutMs); });
        try {
            const read = Promise.resolve().then(() => store.getStop());
            read.catch(() => {});
            const state = await Promise.race([read, timedOut]);
            return state && typeof state === "object" && typeof state.stopped === "boolean" ? state : null;
        } catch {
            return null;
        } finally {
            cancel();
        }
    };

    const readAndApply = async () => {
        const startedAt = now();
        const state = await readOnce();
        if (!state) {
            log("[identity] the user-token stop flag could not be read in time (every call still checks it).");
            const since = now() - lastVerified;
            if (since <= unverifiedMs) return;
            const aborted = abortIdentityTokenCalls("unavailable");
            const relaysClosed = closeRelays();
            if (!unverified) {
                unverified = true;
                log(JSON.stringify({ event: "identity_token_stop_unverified", unverifiedMs: since, aborted, relaysClosed }));
            }
            return;
        }
        lastVerified = startedAt;
        if (!gate.ready) {
            // The baseline: admission opens. The state is applied below in the same step, with nothing awaited between.
            gate.ready = true;
            markReady();
        }
        if (unverified) {
            unverified = false;
            log(JSON.stringify({ event: "identity_token_stop_verified", stopped: state.stopped }));
        }
        const generation = Number.isSafeInteger(state.generation) ? state.generation : -1;
        const lastStop = Number.isSafeInteger(state.lastStopGeneration) ? state.lastStopGeneration : null;
        if (state.stopped === true) {
            const handled = lastStop ?? generation;
            appliedLastStop = appliedLastStop === null ? handled : Math.max(appliedLastStop, handled);
            if (applied === generation) return;
            applied = generation;
            const aborted = abortIdentityTokenCalls("stopped");
            const relaysClosed = closeRelays();
            log(JSON.stringify({ event: "identity_token_stop_applied", generation, aborted, relaysClosed }));
            return;
        }
        applied = null;
        if (lastStop === null) return;
        if (appliedLastStop === null || lastStop <= appliedLastStop) {
            // The first read: a stop already over when this watcher started is not acted on.
            if (appliedLastStop === null) appliedLastStop = lastStop;
            return;
        }
        // A stop and a resume between two reads: the work admitted before the stop ends now.
        appliedLastStop = lastStop;
        const aborted = abortIdentityTokenCalls("stopped");
        const relaysClosed = closeRelays();
        log(JSON.stringify({ event: "identity_token_stop_applied", generation: lastStop, resumed: true, aborted, relaysClosed }));
    };

    const poll = (): Promise<void> => {
        if (ended) return Promise.resolve();
        if (!running) running = readAndApply().catch(() => {}).finally(() => { running = null; });
        return running ?? Promise.resolve();
    };
    const cancel = schedule(() => { void poll(); }, pollMs);
    return {
        pollMs,
        unverifiedMs,
        readTimeoutMs,
        poll,
        baselineReady: () => gate.ready,
        ready,
        lastStopGeneration: () => appliedLastStop,
        stop() {
            ended = true;
            admissionGates.delete(gate);
            cancel();
        },
    };
}
