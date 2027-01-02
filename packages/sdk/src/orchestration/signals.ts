/**
 * Orchestration 1.0.89 durable signal engine:
 * - O(1) KV signal buffer (`signalbuf.index` + `signalbuf.<seq>`, bounded at 32)
 * - Bounded signalId deduplication (`state.recentSignalIds`, cap 128)
 * - `wait_for_signal` (timed or indefinite, interrupt + exact-deadline re-arm)
 * - `wait_for_any` (explicit first-winner race: Stop/cancel > user > signal > timer)
 * - Gate-safe timer interaction (never bypasses budget or workspace retry gates)
 *
 * @internal
 */
import {
    SIGNAL_BUFFER_INDEX_KV_KEY,
    SIGNAL_BUFFER_LIMIT,
    SIGNAL_BUFFER_SLOT_PREFIX,
    SIGNAL_DEDUP_LIMIT,
    SIGNAL_STATE_KV_KEY,
    formatSignalInterruptNote,
    formatSignalResumePrompt,
    formatSignalTimeoutPrompt,
    sanitizeSignalEnvelope,
    sanitizeSignalWaitReason,
    validateSignalWaitNames,
    validateSignalWaitTimeout,
    type PendingSignalWait,
    type SessionSignalStateView,
    type SessionSignalV1,
    type SignalBufferEntryMeta,
    type SignalBufferIndex,
    type SignalRaceLosers,
    type SignalRaceOutcome,
    type SignalRaceWinner,
    type SignalWaitMode,
} from "../session-signals.js";
import { planHoldRelease } from "../wait-affinity.js";
import { publishStatus, releaseAffinity, writeBoundedKvJson } from "./lifecycle.js";
import { DUROXIDE_MAX_KV_VALUE_BYTES, jsonBytes } from "../kv-bounds.js";
import { timerGate, type DurableSessionRuntime } from "./state.js";

// ─── O(1) KV Signal Buffer Primitives ───────────────────────

function signalSlotKey(seq: number): string {
    return `${SIGNAL_BUFFER_SLOT_PREFIX}${seq}`;
}

export function readSignalBufferIndex(ctx: any): SignalBufferIndex {
    const raw = ctx.getValue(SIGNAL_BUFFER_INDEX_KV_KEY);
    if (!raw) return { nextSeq: 1, items: [] };
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return { nextSeq: 1, items: [] };
        const nextSeq = Number.isSafeInteger(parsed.nextSeq) && parsed.nextSeq >= 1 ? parsed.nextSeq : 1;
        const items: SignalBufferEntryMeta[] = Array.isArray(parsed.items) ? parsed.items : [];
        return { nextSeq, items };
    } catch {
        return { nextSeq: 1, items: [] };
    }
}

function writeSignalBufferIndex(ctx: any, index: SignalBufferIndex): void {
    if (index.items.length === 0) {
        ctx.clearValue(SIGNAL_BUFFER_INDEX_KV_KEY);
    } else {
        writeBoundedKvJson(ctx, SIGNAL_BUFFER_INDEX_KV_KEY, index);
    }
}

function readSignalSlot(ctx: any, seq: number): SessionSignalV1 | null {
    const raw = ctx.getValue(signalSlotKey(seq));
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        const sanitized = sanitizeSignalEnvelope(parsed);
        return sanitized ? sanitized.envelope : null;
    } catch {
        return null;
    }
}

export function buildSignalStateView(runtime: DurableSessionRuntime, index?: SignalBufferIndex): SessionSignalStateView {
    const { ctx, state } = runtime;
    const idx = index ?? readSignalBufferIndex(ctx);
    return {
        version: 1,
        pendingWait: state.pendingSignalWait ? { ...state.pendingSignalWait, names: [...state.pendingSignalWait.names] } : null,
        interrupted: state.signalWaitInterrupted === true,
        bufferedCount: idx.items.length,
        bufferLimit: SIGNAL_BUFFER_LIMIT,
        buffered: idx.items.map(({ seq: _seq, ...meta }) => meta),
        lastRaceOutcome: state.lastSignalRaceOutcome
            ? {
                ...state.lastSignalRaceOutcome,
                losers: { ...state.lastSignalRaceOutcome.losers },
            }
            : null,
    };
}

export function publishSignalState(runtime: DurableSessionRuntime, index?: SignalBufferIndex): void {
    const view = buildSignalStateView(runtime, index);
    writeBoundedKvJson(runtime.ctx, SIGNAL_STATE_KV_KEY, view);
}

function rememberSignalId(runtime: DurableSessionRuntime, signalId: string): void {
    const ids = runtime.state.recentSignalIds;
    if (ids.includes(signalId)) return;
    ids.push(signalId);
    while (ids.length > SIGNAL_DEDUP_LIMIT) {
        ids.shift();
    }
}

function isDuplicateSignalId(runtime: DurableSessionRuntime, signalId: string, index: SignalBufferIndex): boolean {
    if (runtime.state.recentSignalIds.includes(signalId)) return true;
    return index.items.some((entry) => entry.signalId === signalId);
}

// ─── Signal Arrival (Buffer + Dedupe + Overflow) ────────────

// TLA+: docs/formal/session-signals/SignalWait.tla ReceiveSignal
export function* receiveSignalMessage(
    runtime: DurableSessionRuntime,
    rawSignal: unknown,
): Generator<any, boolean, any> {
    const { ctx } = runtime;
    const nowMs: number = yield ctx.utcNow();
    const sanitized = sanitizeSignalEnvelope(rawSignal, new Date(nowMs).toISOString());
    if (!sanitized) {
        ctx.traceInfo(`[signal] ignoring malformed signal envelope`);
        return false;
    }
    const { envelope, dataBytes } = sanitized;
    const index = readSignalBufferIndex(ctx);

    if (isDuplicateSignalId(runtime, envelope.signalId, index)) {
        ctx.traceInfo(`[signal] duplicate signalId=${envelope.signalId} name=${envelope.name}`);
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.signal_duplicate",
            data: {
                signalId: envelope.signalId,
                name: envelope.name,
                source: envelope.source,
                raisedAt: envelope.raisedAt,
            },
        }]);
        return false;
    }

    rememberSignalId(runtime, envelope.signalId);

    const events: Array<{ eventType: string; data: unknown }> = [];
    if (index.items.length >= SIGNAL_BUFFER_LIMIT) {
        const dropped = index.items.shift()!;
        ctx.clearValue(signalSlotKey(dropped.seq));
        ctx.traceInfo(`[signal] buffer full (${SIGNAL_BUFFER_LIMIT}); dropping oldest signalId=${dropped.signalId} name=${dropped.name}`);
        events.push({
            eventType: "session.signal_dropped",
            data: {
                signalId: dropped.signalId,
                name: dropped.name,
                source: dropped.source,
                raisedAt: dropped.raisedAt,
                policy: "drop_oldest",
                bufferLimit: SIGNAL_BUFFER_LIMIT,
            },
        });
    }

    const seq = index.nextSeq++;
    writeBoundedKvJson(ctx, signalSlotKey(seq), envelope);
    index.items.push({
        seq,
        signalId: envelope.signalId,
        name: envelope.name,
        source: envelope.source,
        raisedAt: envelope.raisedAt,
        wake: envelope.wake,
        dataBytes,
        ...(envelope.payloadRef ? { payloadRef: envelope.payloadRef } : {}),
    });
    // TLA+: docs/formal/session-signals/SignalWait.tla ReceiveSignal
    while (index.items.length > 1
        && (jsonBytes(index) > DUROXIDE_MAX_KV_VALUE_BYTES || jsonBytes(buildSignalStateView(runtime, index)) > DUROXIDE_MAX_KV_VALUE_BYTES)) {
        const dropped = index.items.shift()!;
        ctx.clearValue(signalSlotKey(dropped.seq));
        events.push({
            eventType: "session.signal_dropped",
            data: { signalId: dropped.signalId, name: dropped.name, source: dropped.source, raisedAt: dropped.raisedAt, policy: "drop_oldest", bufferLimit: SIGNAL_BUFFER_LIMIT },
        });
    }
    writeSignalBufferIndex(ctx, index);
    publishSignalState(runtime, index);

    events.push({
        eventType: "session.signal_received",
        data: {
            signalId: envelope.signalId,
            name: envelope.name,
            source: envelope.source,
            raisedAt: envelope.raisedAt,
            wake: envelope.wake,
            dataBytes,
            ...(envelope.payloadRef ? { payloadRef: envelope.payloadRef } : {}),
            bufferedCount: index.items.length,
        },
    });

    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, events);
    return true;
}

// ─── Signal Readiness & O(1) Consumption ────────────────────

/**
 * Returns the index inside `index.items` of the next signal that should wake/resume
 * the session right now, or -1 if none is ready.
 *
 * Gate safety: when a budget or workspace gate timer is active, signals stay durably
 * buffered until the gate clears — NEVER bypassing the gate.
 * Interrupt safety: while `signalWaitInterrupted` is true (an interrupting turn is
 * in progress or stashed), never consume a `wake: false` signal early; the wait will
 * re-arm or consume once the interrupting turn finishes (`rearmSignalWaitAfterTurn`).
 */
export function readySignalBufferIndex(runtime: DurableSessionRuntime, index?: SignalBufferIndex): number {
    const { ctx, state } = runtime;
    if (state.pendingShutdown || state.regen || state.pendingInputQuestion) return -1;
    // TLA+: docs/formal/session-signals/SignalWait.tla Inv_GateNotBypassedBySignal
    if (timerGate(state.activeTimer)) return -1;
    const idx = index ?? readSignalBufferIndex(ctx);
    if (idx.items.length === 0) return -1;

    if (state.pendingSignalWait && !state.signalWaitInterrupted) {
        const names = state.pendingSignalWait.names;
        const matchIdx = idx.items.findIndex((item) => names.includes(item.name));
        if (matchIdx >= 0) return matchIdx;
    }

    // Without an active wait (or if none matched the wait), only wake:true signals
    // start a turn on their own (and not while a signal wait is mid-interruption).
    if (!state.pendingSignalWait) {
        return idx.items.findIndex((item) => item.wake === true);
    }

    return -1;
}

export function hasReadySignal(runtime: DurableSessionRuntime): boolean {
    return readySignalBufferIndex(runtime) >= 0;
}

export function hasMatchingBufferedSignal(runtime: DurableSessionRuntime, names: string[]): boolean {
    const idx = readSignalBufferIndex(runtime.ctx);
    return idx.items.some((item) => names.includes(item.name));
}

function buildRaceLosers(
    wait: PendingSignalWait,
    timerDisposition: SignalRaceLosers["timer"],
): SignalRaceLosers {
    return {
        unconsumedSignals: "buffered",
        otherUserInput: "queued",
        timer: typeof wait.deadlineMs === "number" ? timerDisposition : "not_scheduled",
    };
}

// TLA+: docs/formal/session-signals/SignalWait.tla ConsumeSignal
export function* takeReadySignal(
    runtime: DurableSessionRuntime,
): Generator<any, { prompt: string; signal: SessionSignalV1; raceOutcome: SignalRaceOutcome | null } | null, any> {
    const { ctx, state } = runtime;
    const index = readSignalBufferIndex(ctx);
    const pos = readySignalBufferIndex(runtime, index);
    if (pos < 0) return null;

    const [entry] = index.items.splice(pos, 1);
    const signal = readSignalSlot(ctx, entry.seq);
    ctx.clearValue(signalSlotKey(entry.seq));
    writeSignalBufferIndex(ctx, index);

    if (!signal) {
        publishSignalState(runtime, index);
        return null;
    }

    const wait = state.pendingSignalWait;
    const matchedWait = Boolean(wait && !state.signalWaitInterrupted && wait.names.includes(signal.name));
    let raceOutcome: SignalRaceOutcome | null = null;
    const nowMs: number = yield ctx.utcNow();
    const resolvedAt = new Date(nowMs).toISOString();

    if (matchedWait && wait) {
        if (wait.mode === "any") {
            raceOutcome = {
                waitId: wait.waitId,
                mode: "any",
                winner: "signal",
                signalName: signal.name,
                signalId: signal.signalId,
                ...(wait.deadline ? { deadline: wait.deadline } : {}),
                resolvedAt,
                losers: buildRaceLosers(wait, "tombstoned"),
            };
            state.lastSignalRaceOutcome = raceOutcome;
        }
        state.pendingSignalWait = null;
        state.signalWaitInterrupted = false;
        if (state.activeTimer?.type === "signal-timeout") {
            state.activeTimer = null;
        }
    } else if (state.activeTimer && !timerGate(state.activeTimer) && state.activeTimer.type === "idle") {
        state.activeTimer = null;
    }

    publishSignalState(runtime, index);

    const events: Array<{ eventType: string; data: unknown }> = [{
        eventType: "session.signal_consumed",
        data: {
            signalId: signal.signalId,
            name: signal.name,
            source: signal.source,
            raisedAt: signal.raisedAt,
            consumedAt: resolvedAt,
            dataBytes: entry.dataBytes,
            ...(signal.payloadRef ? { payloadRef: signal.payloadRef } : {}),
            ...(matchedWait && wait ? { waitId: wait.waitId, waitMode: wait.mode } : { wake: true }),
        },
    }];
    if (raceOutcome) {
        events.push({
            eventType: "session.signal_race_resolved",
            data: raceOutcome,
        });
    }
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, events);

    const prompt = formatSignalResumePrompt(signal, {
        wait: matchedWait ? wait : null,
        raceOutcome,
    });
    return { prompt, signal, raceOutcome };
}

// ─── Wait Arming, Restoration, Interrupt, Re-Arm, Timeout, Cancel ──

export function* armSignalWait(
    runtime: DurableSessionRuntime,
    spec: {
        mode: SignalWaitMode;
        names: string[];
        timeoutSeconds?: number;
        reason?: string;
        existingWait?: PendingSignalWait;
    },
): Generator<any, void, any> {
    const { ctx, state, options } = runtime;
    const nowMs: number = yield ctx.utcNow();

    let wait: PendingSignalWait;
    if (spec.existingWait) {
        wait = {
            ...spec.existingWait,
            names: [...spec.existingWait.names],
        };
    } else {
        const names = validateSignalWaitNames(spec.names);
        const timeoutSeconds = validateSignalWaitTimeout(spec.timeoutSeconds);
        const reason = sanitizeSignalWaitReason(spec.reason, `waiting for signal: ${names.join(", ")}`);
        const waitId: string = yield ctx.newGuid();
        const deadlineMs = timeoutSeconds !== undefined ? nowMs + timeoutSeconds * 1000 : undefined;
        wait = {
            waitId,
            mode: spec.mode,
            names,
            reason,
            startedAt: new Date(nowMs).toISOString(),
            ...(deadlineMs !== undefined ? { deadline: new Date(deadlineMs).toISOString(), deadlineMs, timeoutSeconds } : {}),
        };
    }

    state.pendingSignalWait = wait;
    state.signalWaitInterrupted = false;

    const index = readSignalBufferIndex(ctx);
    publishSignalState(runtime, index);

    // Raise-before-wait: if a matching signal is already buffered, do NOT park or dehydrate;
    // the next loop iteration's decide() will consume it immediately in FIFO order.
    if (index.items.some((item) => wait.names.includes(item.name))) {
        ctx.traceInfo(`[signal] buffered match already present for waitId=${wait.waitId} names=${wait.names.join(",")}`);
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: spec.existingWait ? "session.signal_wait_rearmed" : "session.signal_wait_started",
            data: {
                waitId: wait.waitId,
                mode: wait.mode,
                names: wait.names,
                reason: wait.reason,
                ...(wait.deadline ? { deadline: wait.deadline, timeoutSeconds: wait.timeoutSeconds } : { indefinite: true }),
                immediateMatch: true,
            },
        }]);
        return;
    }

    const remainingMs = typeof wait.deadlineMs === "number" ? Math.max(0, wait.deadlineMs - nowMs) : null;
    const remainingSec = remainingMs === null ? null : Math.ceil(remainingMs / 1000);

    // Dehydrate / release affinity for indefinite waits or waits exceeding the hold window.
    if (remainingSec === null) {
        if (state.blobEnabled && options.idleTimeout >= 0) {
            yield* releaseAffinity(runtime, "signal_wait");
        }
    } else if (remainingSec > 0) {
        const waitPlan = planHoldRelease({
            blobEnabled: state.blobEnabled,
            seconds: remainingSec,
            holdWindowSeconds: options.idleTimeout,
        });
        if (waitPlan.shouldRelease) {
            yield* releaseAffinity(runtime, "signal_wait");
        }
    }

    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: spec.existingWait ? "session.signal_wait_rearmed" : "session.signal_wait_started",
        data: {
            waitId: wait.waitId,
            mode: wait.mode,
            names: wait.names,
            reason: wait.reason,
            ...(wait.deadline ? { deadline: wait.deadline, timeoutSeconds: wait.timeoutSeconds, remainingSeconds: remainingSec } : { indefinite: true }),
        },
    }]);

    publishStatus(runtime, "waiting", {
        waitKind: wait.mode === "any" ? "race" : "signal",
        waitReason: wait.reason,
        waitStartedAt: nowMs,
        ...(remainingSec !== null ? { waitSeconds: remainingSec } : {}),
        signalWait: { ...wait, names: [...wait.names] },
    });

    if (typeof wait.deadlineMs === "number") {
        state.activeTimer = {
            deadlineMs: wait.deadlineMs,
            originalDurationMs: (wait.timeoutSeconds ?? remainingSec ?? 0) * 1000,
            reason: wait.reason,
            type: "signal-timeout",
            waitId: wait.waitId,
        };
    } else {
        // Indefinite wait: no timer armed; drain() will block on dequeueEvent("messages").
        if (state.activeTimer?.type === "signal-timeout" || state.activeTimer?.type === "idle") {
            state.activeTimer = null;
        }
    }
}

/**
 * Reconstruct `signal-timeout` activeTimer from `pendingSignalWait.deadlineMs`
 * after continue-as-new so absolute deadlines never drift.
 */
export function restoreSignalWaitTimer(runtime: DurableSessionRuntime): void {
    const { state } = runtime;
    const wait = state.pendingSignalWait;
    if (!wait || state.signalWaitInterrupted) return;
    if (state.activeTimer) return;
    if (typeof wait.deadlineMs !== "number") return;
    state.activeTimer = {
        deadlineMs: wait.deadlineMs,
        originalDurationMs: (wait.timeoutSeconds ?? 0) * 1000,
        reason: wait.reason,
        type: "signal-timeout",
        waitId: wait.waitId,
    };
}

/**
 * Called when an interactive user prompt runs during `wait_for_any`:
 * resolves the race with `winner: "user"` and tombstones any signal timeout timer.
 */
// TLA+: docs/formal/session-signals/SignalWait.tla UserWinsRace
export function* resolveSignalRaceForUser(
    runtime: DurableSessionRuntime,
): Generator<any, SignalRaceOutcome | null, any> {
    const { ctx, state } = runtime;
    const wait = state.pendingSignalWait;
    if (!wait || wait.mode !== "any") return null;

    const nowMs: number = yield ctx.utcNow();
    const outcome: SignalRaceOutcome = {
        waitId: wait.waitId,
        mode: "any",
        winner: "user",
        ...(wait.deadline ? { deadline: wait.deadline } : {}),
        resolvedAt: new Date(nowMs).toISOString(),
        losers: buildRaceLosers(wait, "tombstoned"),
    };
    state.pendingSignalWait = null;
    state.signalWaitInterrupted = false;
    state.lastSignalRaceOutcome = outcome;
    if (state.activeTimer?.type === "signal-timeout") {
        state.activeTimer = null;
    }
    publishSignalState(runtime);
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.signal_race_resolved",
        data: outcome,
    }]);
    return outcome;
}

/**
 * Called when an interrupting turn starts while `wait_for_signal` (`mode === "signal"`)
 * is parked. Suspends the wait and returns a system note telling the model the wait
 * will re-arm with its original deadline unless cancelled.
 *
 * NEVER called for `mode === "any"` (races are resolved, not interrupted-and-rearmed).
 */
// TLA+: docs/formal/session-signals/SignalWait.tla InterruptWait
export function* interruptSignalWait(
    runtime: DurableSessionRuntime,
): Generator<any, string | null, any> {
    const { ctx, state } = runtime;
    const wait = state.pendingSignalWait;
    if (!wait || wait.mode !== "signal" || state.signalWaitInterrupted) return null;

    const nowMs: number = yield ctx.utcNow();
    state.signalWaitInterrupted = true;
    if (state.activeTimer?.type === "signal-timeout") {
        state.activeTimer = null;
    }
    publishSignalState(runtime);
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.signal_wait_interrupted",
        data: {
            waitId: wait.waitId,
            names: wait.names,
            reason: wait.reason,
            ...(wait.deadline ? { deadline: wait.deadline } : {}),
        },
    }]);
    return formatSignalInterruptNote(wait, nowMs);
}

/**
 * Called from `schedulePostTurnContinuation` after a normal turn completes.
 * Re-arms any active `pendingSignalWait` (interrupted `wait_for_signal`, OR a
 * `wait_for_signal`/`wait_for_any` whose `signal-timeout` was released by a
 * non-interrupting child digest / non-person / bootstrap turn) with its exact
 * original deadline so a timed wait can NEVER silently become indefinite.
 * Returns true if it took ownership of post-turn continuation.
 */
// TLA+: docs/formal/session-signals/SignalWait.tla RearmWait, Inv_TimedWaitKeepsTimeout
export function* rearmSignalWaitAfterTurn(
    runtime: DurableSessionRuntime,
): Generator<any, boolean, any> {
    const { ctx, state } = runtime;
    const wait = state.pendingSignalWait;
    if (!wait) return false;

    const nowMs: number = yield ctx.utcNow();
    // If a matching signal already arrived during the intervening turn, prefer
    // delivering it immediately (signal > timeout precedence).
    if (hasMatchingBufferedSignal(runtime, wait.names)) {
        state.signalWaitInterrupted = false;
        publishSignalState(runtime);
        return true;
    }

    if (typeof wait.deadlineMs === "number" && nowMs >= wait.deadlineMs) {
        // Deadline elapsed while interrupted/intervened: arm a 0ms signal-timeout timer so drain()
        // performs the non-blocking dequeue sweep first (ensuring queued Stop/user/signal still wins).
        state.signalWaitInterrupted = false;
        state.activeTimer = {
            deadlineMs: wait.deadlineMs,
            originalDurationMs: (wait.timeoutSeconds ?? 0) * 1000,
            reason: wait.reason,
            type: "signal-timeout",
            waitId: wait.waitId,
        };
        publishSignalState(runtime);
        return true;
    }

    yield* armSignalWait(runtime, {
        mode: wait.mode,
        names: wait.names,
        existingWait: wait,
    });
    return true;
}

// TLA+: docs/formal/session-signals/SignalWait.tla TimeoutWait
export function* resolveSignalWaitTimeout(
    runtime: DurableSessionRuntime,
    firedAtMs: number,
    timerWaitId?: string,
): Generator<any, string | null, any> {
    const { ctx, state } = runtime;
    const wait = state.pendingSignalWait;
    if (!wait || state.signalWaitInterrupted) return null;
    if (timerWaitId && wait.waitId !== timerWaitId) {
        ctx.traceInfo(`[signal] ignoring stale signal-timeout for waitId=${timerWaitId} (active=${wait.waitId})`);
        return null;
    }

    const resolvedAt = new Date(firedAtMs).toISOString();
    let raceOutcome: SignalRaceOutcome | null = null;
    if (wait.mode === "any") {
        raceOutcome = {
            waitId: wait.waitId,
            mode: "any",
            winner: "timeout",
            ...(wait.deadline ? { deadline: wait.deadline } : {}),
            resolvedAt,
            losers: buildRaceLosers(wait, "elapsed"),
        };
        state.lastSignalRaceOutcome = raceOutcome;
    }

    state.pendingSignalWait = null;
    state.signalWaitInterrupted = false;
    if (state.activeTimer?.type === "signal-timeout") {
        state.activeTimer = null;
    }
    publishSignalState(runtime);

    const events: Array<{ eventType: string; data: unknown }> = [{
        eventType: "session.signal_wait_timeout",
        data: {
            waitId: wait.waitId,
            mode: wait.mode,
            names: wait.names,
            reason: wait.reason,
            ...(wait.deadline ? { deadline: wait.deadline, timeoutSeconds: wait.timeoutSeconds } : {}),
            timedOutAt: resolvedAt,
        },
    }];
    if (raceOutcome) {
        events.push({
            eventType: "session.signal_race_resolved",
            data: raceOutcome,
        });
    }
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, events);

    return formatSignalTimeoutPrompt(wait, raceOutcome);
}

// TLA+: docs/formal/session-signals/SignalWait.tla CancelWait
export function* cancelSignalWait(
    runtime: DurableSessionRuntime,
    opts: {
        winner: Extract<SignalRaceWinner, "stop" | "cancel">;
        reason?: string;
        expectedWaitId?: string;
        publishIdle?: boolean;
    },
): Generator<any, { cancelled: boolean; waitId?: string; raceOutcome?: SignalRaceOutcome | null }, any> {
    const { ctx, state } = runtime;
    const wait = state.pendingSignalWait;
    if (!wait) return { cancelled: false };
    if (opts.expectedWaitId && wait.waitId !== opts.expectedWaitId) {
        ctx.traceInfo(`[signal] ignoring cancel_signal_wait for stale waitId=${opts.expectedWaitId} (active=${wait.waitId})`);
        return { cancelled: false };
    }

    const nowMs: number = yield ctx.utcNow();
    const resolvedAt = new Date(nowMs).toISOString();
    let raceOutcome: SignalRaceOutcome | null = null;
    if (wait.mode === "any") {
        raceOutcome = {
            waitId: wait.waitId,
            mode: "any",
            winner: opts.winner,
            ...(wait.deadline ? { deadline: wait.deadline } : {}),
            resolvedAt,
            losers: buildRaceLosers(wait, "tombstoned"),
        };
        state.lastSignalRaceOutcome = raceOutcome;
    }

    state.pendingSignalWait = null;
    state.signalWaitInterrupted = false;
    if (state.activeTimer?.type === "signal-timeout") {
        state.activeTimer = null;
    }
    publishSignalState(runtime);

    const events: Array<{ eventType: string; data: unknown }> = [{
        eventType: "session.signal_wait_cancelled",
        data: {
            waitId: wait.waitId,
            mode: wait.mode,
            names: wait.names,
            reason: opts.reason ?? (opts.winner === "stop" ? "Stopped by user" : "Cancelled"),
            winner: opts.winner,
            cancelledAt: resolvedAt,
        },
    }];
    if (raceOutcome) {
        events.push({
            eventType: "session.signal_race_resolved",
            data: raceOutcome,
        });
    }
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, events);

    if (opts.publishIdle !== false) {
        publishStatus(runtime, "idle");
        yield runtime.manager.updateCmsState(runtime.input.sessionId, "idle");
    }
    return { cancelled: true, waitId: wait.waitId, raceOutcome };
}
