import type { CommandMessage, OrchestrationInput, TurnResult } from "../types.js";
import { sanitizePromptAttachmentRefs, ATTACHMENTS_MAX_COUNT } from "../types.js";
import { messageSenderKey, normalizeMessageSender, systemSender } from "../message-sender.js";
import { CARRIED_STEERS_WAKE_PROMPT } from "../turn-control-contract.js";
import {
    applyChildUpdate,
    childStatusNeededNow,
    deferChildStatusLookup,
    forgetDeferredChildStatusLookup,
    lookUpDeferredChildStatuses,
    markDigestReadyIfAllAgentsSettled,
    maybeResolveAgentWaitCompletion,
    parseChildUpdate,
} from "./agents.js";
import {
    bufferChildUpdate,
    childUpdateRank,
    drainLeadingQueuedScheduleActions,
    flushPendingChildDigestIntoPrompt,
    handleCommand,
    promptIdsIntersectCancellation,
    publishStatus,
    queueFollowup,
    dropCancelledPrompt,
    restorePendingChildDigest,
    wrapWithResumeContext,
} from "./lifecycle.js";
import { shouldWakeParentForChildDigest } from "../child-notifications.js";
import { pendingChildDigestHasError } from "./lifecycle.js";
import {
    CHILD_UPDATE_BATCH_MS,
    CHILD_DIGEST_COALESCE_MS,
    childUpdateBatchMs,
    FIFO_BUCKET_COUNT,
    MAX_BUCKET_BYTES,
    MAX_FIFO_ITEM_BYTES,
    MAX_DRAIN_PER_TURN,
    MAX_PREDISPATCH_SWEEP,
    NON_BLOCKING_TIMER_MS,
    OLDER_CARRY_WAKE_PROMPT,
    PREDISPATCH_CANCEL_SWEEP_MS,
    addCancelledMessageIds,
    gateHoldsTurn,
    touchRecentClientMessageIds,
    timerGate,
    type ActiveTimer,
    type DurableSessionRuntime,
    type PendingChildDigest,
    type ReleasedTimerRecord,
} from "./state.js";
import { handleTurnResult, processPrompt, processTimer } from "./turn.js";
import { validClientMessageIds , noteMessageSender, applySenderAttribution, maybeQueueSharedPreamble } from "./utils.js";
import { intakeDueAtMs } from "./intake-machine.js";
import { intakeArrival, intakeOwnTurn, intakeOwnTurnPrompt, intakeWantsTurn, latchIntakeTombstones, runIntakeWake } from "./intake-wiring.js";
import { sessionMessageCheckNeeded } from "../session-message-admission.js";
import { recheckQueuedSessionMessageItem, releaseOlderCarriedMessage, releaseQueuedMessage } from "./session-message-gate.js";
import {
    hasReadySignal,
    interruptSignalWait,
    receiveSignalMessage,
    resolveSignalRaceForUser,
    takeReadySignal,
} from "./signals.js";
import { formatSignalRaceUserWinNote } from "../session-signals.js";

// ─── KV FIFO bucket primitives ──────────────────────────────

function fifoBucketKey(index: number): string {
    return `fifo.${index}`;
}

function readFifoBucket(ctx: any, index: number): any[] {
    const raw = ctx.getValue(fifoBucketKey(index));
    if (!raw) return [];
    try { return JSON.parse(raw); } catch { return []; }
}

function writeFifoBucket(ctx: any, index: number, items: any[]): void {
    if (items.length === 0) {
        ctx.clearValue(fifoBucketKey(index));
    } else {
        ctx.setValue(fifoBucketKey(index), JSON.stringify(items));
    }
}

function fitsInBucket(bucket: any[]): boolean {
    return JSON.stringify(bucket).length <= MAX_BUCKET_BYTES;
}

/**
 * 1.0.82 (defect E): an item too large to store even in a bucket of its own.
 * Measured in UTF-8 bytes, as the runtime measures KV values.
 */
export function isFifoItemTooLarge(item: any): boolean {
    return Buffer.byteLength(JSON.stringify([item]), "utf8") > MAX_FIFO_ITEM_BYTES;
}

/** A queued timer's reason is display text; this much of it is kept in a compact timer item. */
const COMPACT_TIMER_REASON_CHARS = 2_000;

/**
 * 1.0.82 (defect E): the fields a queued timer item needs to run. A fired
 * timer is copied from the armed one, which may carry the whole turn's text
 * (a wait's `content`) or an input question and its choices; running the
 * item reads none of them. A timer item is the only copy of a fire the
 * session owes, so it is not refused for its size: when it is too large,
 * this compact copy is stored instead. The compact copy of a valid timer is
 * a few kilobytes at most; it is refused as too large only if it is not.
 * Like any item, it can still be refused because the FIFO is full (R8).
 * Timer items that fit are stored unchanged.
 */
function compactTimerItem(item: any): any {
    const timer = item?.timer ?? {};
    return {
        kind: "timer",
        timer: {
            type: timer.type,
            deadlineMs: timer.deadlineMs,
            originalDurationMs: timer.originalDurationMs,
            reason: typeof timer.reason === "string" ? timer.reason.slice(0, COMPACT_TIMER_REASON_CHARS) : timer.reason,
            ...(timer.shouldRehydrate ? { shouldRehydrate: true } : {}),
            ...(timer.gate ? { gate: timer.gate } : {}),
            ...(timer.budget ? { budget: true } : {}),
        },
        firedAtMs: item?.firedAtMs,
    };
}

function lastNonEmptyFifoBucket(ctx: any): number {
    for (let i = FIFO_BUCKET_COUNT - 1; i >= 0; i--) {
        if (readFifoBucket(ctx, i).length > 0) return i;
    }
    return 0;
}

/**
 * 1.0.82 (issue 192): re-pack every queued item from bucket 0, in order.
 *
 * Appends go after the last non-empty bucket and pops come from the first,
 * so while the FIFO is never empty the write position only moves forward.
 * Before 1.0.82 an append that reached a full last bucket was dropped, even
 * with every earlier bucket empty. Packing greedily from bucket 0 never needs
 * more buckets than the items already used, and it keeps their order.
 */
function compactFifo(runtime: DurableSessionRuntime): void {
    const { ctx } = runtime;
    const before: any[][] = [];
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) before.push(readFifoBucket(ctx, i));
    const packed: any[][] = [];
    let current: any[] = [];
    for (const item of before.flat()) {
        current.push(item);
        if (current.length > 1 && !fitsInBucket(current)) {
            current.pop();
            packed.push(current);
            current = [item];
        }
    }
    if (current.length > 0) packed.push(current);
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        const next = packed[i] ?? [];
        if (JSON.stringify(next) !== JSON.stringify(before[i])) writeFifoBucket(ctx, i, next);
    }
    ctx.traceInfo(`[fifo] compacted ${before.flat().length} item(s) into ${packed.length} bucket(s) from bucket 0`);
}

/** Why an item was not stored: over the item cap, no room even after compaction, or the session was told to end (issue 594). */
export type FifoRefusalReason = "too-large" | "full" | "session-ending";

/** The form an item is stored in: a timer item too large to queue is stored compact (defect E). */
function fifoStoredForm(item: any): any {
    return item?.kind === "timer" && isFifoItemTooLarge(item) ? compactTimerItem(item) : item;
}

/**
 * Append items in order. Returns the items that were not stored, in order,
 * as passed in: empty unless an item is too large for any bucket (defect E:
 * the runtime would fail the orchestration on the write) or all
 * FIFO_BUCKET_COUNT buckets are full even after compaction (1.0.82). When
 * `reasons` is given, it receives each returned item's reason, in the same
 * order. An item larger than a bucket but within MAX_FIFO_ITEM_BYTES still
 * gets a bucket of its own, as before.
 */
export function appendToFifo(runtime: DurableSessionRuntime, newItems: any[], reasons?: FifoRefusalReason[]): any[] {
    const { ctx } = runtime;
    let writeBucketIdx = lastNonEmptyFifoBucket(ctx);
    let compacted = false;
    const notStored: any[] = [];
    const refuse = (original: any, reason: FifoRefusalReason) => {
        notStored.push(original);
        reasons?.push(reason);
    };
    for (let n = 0; n < newItems.length; n++) {
        const original = newItems[n];
        const item = fifoStoredForm(original);
        if (isFifoItemTooLarge(item)) {
            refuse(original, "too-large");
            continue;
        }
        const bucket = readFifoBucket(ctx, writeBucketIdx);
        bucket.push(item);
        let stored = false;
        if (bucket.length === 1 || fitsInBucket(bucket)) {
            writeFifoBucket(ctx, writeBucketIdx, bucket);
            stored = true;
        } else if (writeBucketIdx + 1 < FIFO_BUCKET_COUNT) {
            writeBucketIdx++;
            writeFifoBucket(ctx, writeBucketIdx, [item]);
            stored = true;
        } else if (!compacted) {
            compacted = true;
            compactFifo(runtime);
            writeBucketIdx = lastNonEmptyFifoBucket(ctx);
            n--;
            continue;
        }
        if (stored) {
            if (item !== original) ctx.traceInfo(`[fifo] a ${item.timer.type} timer item was too large to queue; queued its compact form`);
            continue;
        }
        for (const rest of newItems.slice(n)) refuse(rest, isFifoItemTooLarge(fifoStoredForm(rest)) ? "too-large" : "full");
        return notStored;
    }
    return notStored;
}

function popFifoItem(runtime: DurableSessionRuntime): any | null {
    const { ctx } = runtime;
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        const items = readFifoBucket(ctx, i);
        if (items.length > 0) {
            const [first, ...rest] = items;
            writeFifoBucket(ctx, i, rest);
            return first;
        }
    }
    return null;
}

function isInteractiveFifoItem(item: any): boolean {
    return item?.kind === "prompt" || item?.kind === "answer";
}

/**
 * Pop the next item to dispatch: the first prompt or answer anywhere in the
 * FIFO, else the head. `before` is how many queued items preceded it; they
 * are all non-interactive, and the merge scan starts right after them.
 */
function popNextDispatchFifoItem(runtime: DurableSessionRuntime): { item: any; before: number } | null {
    const { ctx } = runtime;
    let before = 0;
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        const items = readFifoBucket(ctx, i);
        const index = items.findIndex(isInteractiveFifoItem);
        if (index >= 0) {
            const [item] = items.splice(index, 1);
            writeFifoBucket(ctx, i, items);
            if (before + index > 0) ctx.traceInfo(`[fifo] dispatching interactive ${item.kind} before queued timers`);
            return { item, before: before + index };
        }
        before += items.length;
    }
    const head = popFifoItem(runtime);
    return head ? { item: head, before: 0 } : null;
}

/**
 * 1.0.83 (formal finding so4b F2): the item popNextDispatchFifoItem would
 * pop next, read without removing it.
 */
function peekNextDispatchFifoItem(runtime: DurableSessionRuntime): any | null {
    let head: any = null;
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        const items = readFifoBucket(runtime.ctx, i);
        const interactive = items.find(isInteractiveFifoItem);
        if (interactive) return interactive;
        head ??= items[0] ?? null;
    }
    return head;
}

/** Every queued item, in order. */
function queuedFifoItems(runtime: DurableSessionRuntime): any[] {
    const items: any[] = [];
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) items.push(...readFifoBucket(runtime.ctx, i));
    return items;
}

/** Timer items of one kind are interchangeable: one fire runs the schedule once. */
function timerItemKind(item: any): string | null {
    if (item?.kind !== "timer" || !item.timer) return null;
    return `${item.timer.type}|${timerGate(item.timer) ?? ""}`;
}

/** 1.0.82 (R5): running a timer item removes the other queued items of its kind. */
export function removeQueuedTimerItemsOfKind(runtime: DurableSessionRuntime, kind: string): number {
    const { ctx } = runtime;
    let removed = 0;
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        const items = readFifoBucket(ctx, i);
        const kept = items.filter((item) => timerItemKind(item) !== kind);
        if (kept.length !== items.length) {
            removed += items.length - kept.length;
            writeFifoBucket(ctx, i, kept);
        }
    }
    if (removed > 0) ctx.traceInfo(`[fifo] coalesced ${removed} queued ${kind.split("|")[0]} timer item(s) into the one now running`);
    return removed;
}

function queuedTimerItemKinds(runtime: DurableSessionRuntime): Set<string> {
    const kinds = new Set<string>();
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        for (const item of readFifoBucket(runtime.ctx, i)) {
            const kind = timerItemKind(item);
            if (kind) kinds.add(kind);
        }
    }
    return kinds;
}

function fifoHasInteractiveItems(runtime: DurableSessionRuntime): boolean {
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        if (readFifoBucket(runtime.ctx, i).some(isInteractiveFifoItem)) return true;
    }
    return false;
}

function hasFifoItems(runtime: DurableSessionRuntime): boolean {
    const { ctx } = runtime;
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) {
        if (readFifoBucket(ctx, i).length > 0) return true;
    }
    return false;
}

/**
 * 1.0.82 (R8, defect E): report items that were not stored, with an error
 * trace and one session.fifo_overflow event naming each item's reason
 * (`too-large`, `full` or `session-ending`). Their ids are not marked as seen, so a resend runs.
 */
function* reportUnstoredItems(runtime: DurableSessionRuntime, lostItems: any[], reasons: string[]): Generator<any, void, any> {
    const { ctx } = runtime;
    if (lostItems.length === 0) return;
    const lostIds = lostItems.flatMap((item) => validClientMessageIds(item?.clientMessageIds));
    const tooLarge = reasons.filter((reason) => reason === "too-large").length;
    const ending = reasons.filter((reason) => reason === "session-ending").length;
    const message = `[fifo] ${lostItems.length} item(s) not stored: ` +
        [
            tooLarge > 0 ? `${tooLarge} over the ${MAX_FIFO_ITEM_BYTES}-byte item limit` : "",
            ending > 0 ? `${ending} because the session is ending` : "",
            tooLarge + ending < lostItems.length ? `${lostItems.length - tooLarge - ending} because the FIFO is full` : "",
        ].filter(Boolean).join(", ") +
        (lostIds.length > 0 ? ` (clientMessageIds=${lostIds.join(",")})` : "");
    // R8: an item that is really lost is an error, not a warning.
    if (typeof ctx.traceError === "function") ctx.traceError(message);
    else ctx.traceInfo(message);
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.fifo_overflow",
        data: {
            lostCount: lostItems.length,
            clientMessageIds: lostIds,
            kinds: lostItems.map((item) => item?.kind ?? "unknown"),
            reasons,
            maxItemBytes: MAX_FIFO_ITEM_BYTES,
        },
    }]);
}

/**
 * Move a drain stash into the FIFO. Returns the stash items that were not
 * stored, so a caller can forget their ids as pending and give back the
 * owed work they carried.
 *
 * 1.0.82: a timer item whose kind is already queued is not added (R5); a
 * single fire runs the schedule once. Items that do not fit even after
 * compaction are reported, with their client message ids, instead of being
 * dropped with an info line; their ids are not marked as seen, so a resend
 * runs (R8).
 */
function* appendPromptStashToFifo(runtime: DurableSessionRuntime, stash: any[]): Generator<any, any[], any> {
    const { ctx, state } = runtime;
    const kinds = queuedTimerItemKinds(runtime);
    const items = stash.filter((item) => {
        const kind = timerItemKind(item);
        if (!kind) return true;
        if (kinds.has(kind)) {
            ctx.traceInfo(`[fifo] a ${item.timer.type} timer item is already queued; not queueing another`);
            return false;
        }
        kinds.add(kind);
        return true;
    });
    const reasons: FifoRefusalReason[] = [];
    const lostItems = appendToFifo(runtime, items, reasons);
    const lost = new Set(lostItems);
    for (const item of items) {
        if (item?.kind !== "prompt" || lost.has(item)) continue;
        touchRecentClientMessageIds(state, validClientMessageIds(item.clientMessageIds));
    }
    if (lostItems.length === 0) return [];
    yield* reportUnstoredItems(runtime, lostItems, reasons);
    return lostItems;
}

/**
 * 1.0.82 (issue 192, defect E review): owed work that a stashed prompt took
 * into its text. When the prompt is not queued after all (the FIFO is full,
 * or it is cancelled in the same pass), the work is given back.
 */
interface CarriedWork {
    digest?: PendingChildDigest;
    rehydrationMessage?: string;
}

/**
 * 1.0.83 (formal finding so4b, same-pass order): what a later prompt carries
 * is left to it, as at a late give-back (giveBackDroppedPromptWork). `stash`
 * is the pass's prompts in order; the ones after a given-back prompt that are
 * not given back too will be queued after it, so their entries are newer: a
 * child's entry is not given back when one of them carries an entry for that
 * child of the same or a higher rank. The notice is not given back when one
 * of them, or a prompt already queued (its marker), carries one. Queued
 * prompts came before this pass's, so their entries are older and never
 * count for the digest.
 */
function giveBackCarriedWork(
    runtime: DurableSessionRuntime,
    carriedByItem: Map<any, CarriedWork>,
    items: any[],
    chronology: (entry: PendingChildDigest["updates"][number]) => number,
    stash: readonly any[],
): void {
    const { ctx, state } = runtime;
    const queuedNotice = queuedFifoItems(runtime).some((other) => other?.kind === "prompt" && typeof other.carriedRehydrationMessage === "string");
    for (const item of items) {
        const carried = carriedByItem.get(item);
        if (!carried) continue;
        const index = stash.indexOf(item);
        const laterWork = (index < 0 ? [] : stash.slice(index + 1))
            .filter((other) => !items.includes(other))
            .map((other) => carriedByItem.get(other))
            .filter((work): work is CarriedWork => work !== undefined);
        carriedByItem.delete(item);
        if (carried.digest) {
            const laterEntries = laterWork.flatMap((work) => work.digest?.updates ?? []);
            const kept = carried.digest.updates.filter((entry) => !laterEntries.some((next) =>
                next.sessionId === entry.sessionId && childUpdateRank(next.updateType) >= childUpdateRank(entry.updateType)));
            if (kept.length > 0) restorePendingChildDigest(runtime, { ...carried.digest, updates: kept }, chronology);
            ctx.traceInfo(`[drain] a prompt that was not queued gave back the child digest it carried (${kept.length} update(s); ${carried.digest.updates.length - kept.length} a later prompt carries)`);
        }
        if (carried.rehydrationMessage !== undefined && state.pendingRehydrationMessage === undefined) {
            if (queuedNotice || laterWork.some((work) => work.rehydrationMessage !== undefined)) {
                ctx.traceInfo(`[drain] a prompt that was not queued left its rehydration notice to a later or queued prompt that carries one`);
            } else {
                state.pendingRehydrationMessage = carried.rehydrationMessage;
            }
        }
    }
}

/**
 * 1.0.83 (late cancel; formal finding rn.late-cancel): the owed work a queued
 * prompt took rides on its FIFO item too, so a cancel that drops the prompt
 * at dispatch, after the pass that queued it, still gives it back. The
 * markers only add to the item's size: when they would make it too large to
 * store, the digest's marker goes first, then the notice's, and the prompt is
 * queued as before (only that late give-back is lost).
 */
function markCarriedWork(runtime: DurableSessionRuntime, item: any, carried: CarriedWork): void {
    if (carried.rehydrationMessage !== undefined) item.carriedRehydrationMessage = carried.rehydrationMessage;
    if (carried.digest) item.carriedChildDigest = carried.digest;
    if (item.carriedChildDigest && isFifoItemTooLarge(item)) {
        delete item.carriedChildDigest;
        runtime.ctx.traceInfo(`[drain] the queued prompt is too large to also carry its child digest for a late cancel; queued it without`);
    }
    if (item.carriedRehydrationMessage !== undefined && isFifoItemTooLarge(item)) {
        delete item.carriedRehydrationMessage;
        runtime.ctx.traceInfo(`[drain] the queued prompt is too large to also carry its rehydration notice for a late cancel; queued it without`);
    }
}

/** A child digest as a FIFO item carries it (read back from its JSON); null when the item carries none or a malformed one. */
function carriedChildDigestOf(value: unknown): PendingChildDigest | null {
    if (!value || typeof value !== "object") return null;
    const digest = value as PendingChildDigest;
    return typeof digest.startedAtMs === "number" && Array.isArray(digest.updates) && digest.updates.length > 0
        && digest.updates.every(entry => entry && typeof entry === "object" && typeof entry.sessionId === "string")
        ? digest : null;
}

/**
 * 1.0.83 (formal finding so4b F1a): when a child update was observed
 * (bufferChildUpdate sets observedAtMs on every entry; carriedChildDigestOf
 * does not check it). An entry without a time counts as older than every
 * timed one. On an equal time the pending entry counts as newer
 * (restorePendingChildDigest's >=), as before.
 */
function observedChronology(entry: PendingChildDigest["updates"][number]): number {
    return typeof entry?.observedAtMs === "number" && Number.isFinite(entry.observedAtMs) ? entry.observedAtMs : 0;
}

/**
 * 1.0.83 (late cancel): a queued prompt that a cancel drops at dispatch never
 * ran, so the owed work it carries (markCarriedWork) is given back, under the
 * rule giveBackCarriedWork applies to a prompt that was never queued: the
 * rehydration notice only while none is pending (never a second copy), and
 * the child digest merged with the pending one by when each update was
 * observed (so4b F1a). `later` are the items queued after the dropped one
 * (so4b F1b): a prompt among them that carries the notice delivers it, so it
 * is not given back; and a child's entry is not given back when a prompt
 * among them carries a later entry for that child of the same or a higher
 * rank (a lifecycle update is never dropped for a later progress note).
 * `runningNow` are the prompts of the turn being dispatched (decide-merge:
 * the dispatched one and those merged into it so far): their notice is
 * delivered now, so the dropped prompt's is not given back either. A prompt
 * whose marker was dropped for its size shows nothing, so the work is given
 * back.
 */
function giveBackDroppedPromptWork(runtime: DurableSessionRuntime, item: any, where: string, later: readonly any[],
    runningNow: readonly any[] = []): void {
    const { ctx, state } = runtime;
    const laterPrompts = later.filter((other) => other?.kind === "prompt");
    const laterEntries = laterPrompts.flatMap((other) => carriedChildDigestOf(other.carriedChildDigest)?.updates ?? []);
    const digest = carriedChildDigestOf(item?.carriedChildDigest);
    if (digest) {
        const kept = digest.updates.filter((entry) => !laterEntries.some((next) =>
            next.sessionId === entry.sessionId && childUpdateRank(next.updateType) >= childUpdateRank(entry.updateType)));
        if (kept.length > 0) restorePendingChildDigest(runtime, { ...digest, updates: kept }, observedChronology);
        ctx.traceInfo(`[${where}] a queued prompt dropped by a cancel gave back the child digest it carried (${kept.length} update(s); ${digest.updates.length - kept.length} a later queued prompt carries)`);
    }
    if (typeof item?.carriedRehydrationMessage === "string" && state.pendingRehydrationMessage === undefined) {
        if ([...laterPrompts, ...runningNow].some((other) => typeof other?.carriedRehydrationMessage === "string")) {
            ctx.traceInfo(`[${where}] a queued prompt dropped by a cancel left its rehydration notice to a prompt that carries one and runs now or later`);
        } else {
            state.pendingRehydrationMessage = item.carriedRehydrationMessage;
            ctx.traceInfo(`[${where}] a queued prompt dropped by a cancel gave back the rehydration notice it carried`);
        }
    }
}

function duplicateClientMessageIds(
    runtime: DurableSessionRuntime,
    ids: string[],
    pendingIds: Set<string>,
): string[] {
    if (ids.length === 0) return [];
    const recent = new Set(runtime.state.recentClientMessageIds);
    return ids.filter((id) => recent.has(id) || pendingIds.has(id));
}

function* recordDuplicatePrompt(
    runtime: DurableSessionRuntime,
    ids: string[],
    duplicateIds: string[],
    source: string,
): Generator<any, void, any> {
    const recent = new Set(runtime.state.recentClientMessageIds);
    touchRecentClientMessageIds(runtime.state, duplicateIds.filter((id) => recent.has(id)));
    runtime.ctx.traceInfo(`[${source}] suppressing duplicate prompt (duplicateIds=${duplicateIds.join(",")})`);
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.message_duplicate_suppressed",
        data: {
            clientMessageIds: ids,
            duplicateClientMessageIds: duplicateIds,
            windowSize: 20,
            source,
        },
    }]);
}

// ─── Timer race candidate selection ─────────────────────────

/** Timer types whose expiry runs a turn — the only ones a child digest can ride into. */
const TURN_RUNNING_TIMER_TYPES: ReadonlySet<ActiveTimer["type"]> = new Set(["wait", "cron", "cron_at"]);

function nextTimerCandidate(
    activeTimer: ActiveTimer | null,
    pendingChildDigest: PendingChildDigest | null,
    now: number,
    opts: { batchMs?: number; digestHasError?: boolean } = {},
): { kind: "active" | "child-digest"; remainingMs: number; timer?: ActiveTimer } | null {
    const candidates: Array<{ kind: "active" | "child-digest"; remainingMs: number; timer?: ActiveTimer }> = [];
    if (activeTimer) {
        candidates.push({
            kind: "active",
            remainingMs: Math.max(0, activeTimer.deadlineMs - now),
            timer: activeTimer,
        });
    }
    if (pendingChildDigest && !pendingChildDigest.ready && pendingChildDigest.updates.length > 0) {
        // ≥1.0.71: if the parent's own wait/cron fires within the coalesce
        // window anyway, the digest waits for that turn and rides into its
        // prompt (processTimer flushes it) instead of waking the parent on
        // its own. A child failure or cancellation still wakes at once.
        // Idle / agent-poll / input-grace timers do not run a turn on expiry,
        // so they never count as "will wake anyway".
        const holdForTimer = Boolean(
            activeTimer
            && TURN_RUNNING_TIMER_TYPES.has(activeTimer.type)
            && activeTimer.deadlineMs - now <= CHILD_DIGEST_COALESCE_MS
            && !opts.digestHasError,
        );
        if (!holdForTimer) {
            const batchMs = opts.batchMs ?? CHILD_UPDATE_BATCH_MS;
            candidates.push({
                kind: "child-digest",
                remainingMs: Math.max(0, pendingChildDigest.startedAtMs + batchMs - now),
            });
        }
    }
    if (candidates.length === 0) return null;
    candidates.sort((left, right) => left.remainingMs - right.remainingMs);
    return candidates[0];
}

// ─── drain: greedily move queue events + timer fires into KV FIFO ──

function hasReadyPendingChildDigest(runtime: DurableSessionRuntime): boolean {
    const digest = runtime.state.pendingChildDigest;
    return Boolean(digest?.ready && digest.updates.length > 0);
}

function needsBlockingDequeue(runtime: DurableSessionRuntime): boolean {
    const { state } = runtime;
    return (
        state.legacyPendingMessage === undefined &&
        !state.activeTimer &&
        !hasReadyPendingChildDigest(runtime) &&
        state.pendingToolActions.length === 0 &&
        !state.pendingPrompt &&
        !hasFifoItems(runtime) &&
        !hasReadySignal(runtime) &&
        // 1.0.83 (design 5.4, N2): a due intake write is raced, never blocked on.
        intakeDueAtMs(state.intake) === null &&
        // 1.0.83 (design 5.5): nor is a turn the intake wants; decide starts it.
        !intakeWantsTurn(runtime)
    );
}

/**
 * 1.0.83 (design 5.4, N2): whether the intake's earliest due store write is
 * the third deadline that drain races before the armed timer and the
 * child-digest window, that is earlier than both. They keep their own race
 * when they come first or at the same time. The deadlines are compared as
 * absolute times, so deciding reads no clock.
 */
function intakeDeadlineFirst(runtime: DurableSessionRuntime): boolean {
    const { state } = runtime;
    const dueAtMs = intakeDueAtMs(state.intake);
    if (dueAtMs === null) return false;
    const other = nextTimerCandidate(state.activeTimer, state.pendingChildDigest, dueAtMs, {
        batchMs: childUpdateBatchMs(state.subAgents?.length ?? 0),
        digestHasError: pendingChildDigestHasError(runtime),
    });
    return other === null || other.remainingMs > 0;
}

/**
 * 1.0.82 (issue 192, R3): queued work runs at once instead of waiting for the
 * armed timer, the next message or the digest window to close.
 *
 * A queued prompt or answer never waits for a timer: a person's message goes
 * right after the previous turn, in the order it arrived. A queued timer item
 * (a fired cron, wait or idle timer) runs at once under idle, cron, cron_at or
 * an ungated wait; behind a gate, input-grace or an agent wait it waits as
 * before. With no timer armed and only a digest window open, timer items keep
 * the window's deadline. Nothing changes during a graceful shutdown.
 */
function shouldRunQueuedWorkNow(runtime: DurableSessionRuntime, stash: any[]): boolean {
    const { state } = runtime;
    // What is queued behind a system agent's first message waits for that turn. An arrival has started its next attempt already.
    if (state.pendingShutdown || gateHoldsTurn(state)) return false;
    const timer = state.activeTimer;
    const digestOpen = Boolean(state.pendingChildDigest && !state.pendingChildDigest.ready);
    if (!timer && !digestOpen) return false;
    if (stash.some(isInteractiveFifoItem) || fifoHasInteractiveItems(runtime)) return true;
    // 1.0.89: a ready signal wakes immediately unless a budget or workspace gate timer is active.
    if (!timerGate(timer) && hasReadySignal(runtime)) return true;
    // 1.0.83 (design 5.5, 6.2): a turn the intake wants runs now, as queued work does; it takes the timer note and the digest.
    if (intakeWantsTurn(runtime)) return true;
    if (!timer || (stash.length === 0 && !hasFifoItems(runtime))) return false;
    return timer.type === "idle" || timer.type === "cron" || timer.type === "cron_at"
        || (timer.type === "wait" && !timerGate(timer));
}

/**
 * Release the armed timer for queued work, exactly as a newly arrived message
 * releases it in drain below, but without adding text to any prompt: a cron or
 * wait keeps its remaining time and is re-armed after the turn; a cron_at keeps
 * its next fire; idle is armed again after the turn; an agent wait ends; a gate
 * is asked again by the turn. New in 1.0.82: input-grace ends early, and the
 * question stays open.
 *
 * A due cron, cron_at or plain wait is a fire the session still owes, so it
 * becomes a timer item that runs after the waiting work. Any other released
 * timer is recorded, and armed again as it was if no turn runs
 * (settleQueuedWorkAfterDecide): the queued prompt can be cancelled, or the
 * queued timer item can be one that runs no turn.
 */
function* releaseTimerForQueuedWork(runtime: DurableSessionRuntime, stash: any[]): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const timer = state.activeTimer;
    if (!timer) return;
    const now: number = yield ctx.utcNow();
    const remainingMs = Math.max(0, timer.deadlineMs - now);
    const interactive = stash.some(isInteractiveFifoItem) || fifoHasInteractiveItems(runtime);
    state.activeTimer = null;
    // A wait with under half a second left would be saved as 0 s and never
    // resumed (schedulePostTurnContinuation needs remainingSec > 0), so it
    // counts as due.
    const due = remainingMs === 0 || (timer.type === "wait" && Math.round(remainingMs / 1000) === 0);
    const owedFire = timer.type === "cron" || timer.type === "cron_at" || (timer.type === "wait" && !timerGate(timer));
    if (due && owedFire) {
        stash.push({ kind: "timer", timer: { ...timer }, firedAtMs: now });
        ctx.traceInfo(`[drain] ${timer.type} timer was due; queued it after the waiting work`);
        return;
    }
    const released: ReleasedTimerRecord = {
        timer: { ...timer },
        priorInterruptedWait: state.interruptedWaitTimer,
        priorInterruptedCron: state.interruptedCronTimer,
        waitingForAgentIds: state.waitingForAgentIds,
    };
    if (!due && timer.type === "wait") {
        state.interruptedWaitTimer = {
            remainingSec: Math.round(remainingMs / 1000),
            reason: timer.reason,
            shouldRehydrate: timer.shouldRehydrate ?? false,
            waitPlan: timer.waitPlan,
            interruptKind: interactive ? "user" : "child",
            budget: timer.budget === true,
            ...(timerGate(timer) ? { gate: timerGate(timer) } : {}),
        };
        released.savedInterruptedWait = state.interruptedWaitTimer;
    } else if (!due && timer.type === "cron") {
        state.interruptedCronTimer = {
            remainingMs,
            reason: timer.reason,
            originalDurationMs: timer.originalDurationMs,
            ...(timer.shouldRehydrate ? { shouldRehydrate: true } : {}),
        };
        released.savedInterruptedCron = state.interruptedCronTimer;
    }
    // Queued work ends an agent wait whether or not its poll is already due;
    // a due poll is not queued, so it cannot revive the wait after the turn.
    if (timer.type === "agent-poll") state.waitingForAgentIds = null;
    runtime.releasedForQueuedWork = released;
    ctx.traceInfo(`[drain] queued ${interactive ? "prompts" : "timer items"} released the ${timer.type} timer, ${Math.round(remainingMs / 1000)}s remained`);
}

/** Turns processPrompt has started in this execution (see DurableSessionRuntime.turnsStarted). */
export function turnsStarted(runtime: DurableSessionRuntime): number {
    return runtime.turnsStarted ?? 0;
}

/**
 * 1.0.83 (ordinary retry ownership; review Q-W2-7): release the armed timer
 * for the owed retry, which decide sends next, as for queued work
 * (releaseTimerForQueuedWork: a due fire is queued after it, a wait's or a
 * cron's remaining time resumes after its turn, a cron_at keeps its next
 * fire, idle is armed again, and that turn asks a gate again), with one
 * difference: an agent wait is kept. Its poll is queued after the retry and
 * runs as a fired poll, which resolves the wait or arms its next poll.
 */
function* releaseTimerForOwnedRetry(runtime: DurableSessionRuntime, stash: any[]): Generator<any, void, any> {
    const ownedRetryPoll = runtime.state.activeTimer?.type === "agent-poll" ? runtime.state.activeTimer : null;
    if (ownedRetryPoll === null) return yield* releaseTimerForQueuedWork(runtime, stash);
    const ownedRetryPollAt: number = yield runtime.ctx.utcNow();
    stash.push({ kind: "timer", timer: { ...ownedRetryPoll }, firedAtMs: ownedRetryPollAt });
    runtime.state.activeTimer = null;
    runtime.ctx.traceInfo("[drain] ownedRetry: the owed retry goes first; the agent wait is kept, and its poll runs after it");
}

/** Timer items whose only effect is on the hold window; they run no turn. */
const HOLD_TIMER_TYPES = new Set(["idle", "input-grace"]);

/**
 * 1.0.82: whether a queued timer item is stale while a live timer is released
 * for it. Idle and input-grace items only act on the hold window, which the
 * live timer owns. An agent-poll item is stale only when no agent wait is
 * live: while one is, the poll is what resolves it or arms its next poll.
 */
function isStaleWhileReleased(runtime: DurableSessionRuntime, item: any): boolean {
    const type = item?.timer?.type;
    if (HOLD_TIMER_TYPES.has(type)) return true;
    return type === "agent-poll" && !runtime.state.waitingForAgentIds;
}

/**
 * 1.0.82 (issue 192): called by the run loop after every decide, and before
 * each regeneration stage (which bypasses decide).
 *
 * When a turn was attempted (whatever its outcome), the turn path owns the
 * timers: the record is dropped, and queued idle and input-grace items are
 * removed, because the turn restarted the hold window and running them would
 * release the worker or replace the timer the turn armed.
 *
 * When no turn was attempted:
 * - if work that will run a turn next is now pending (a follow-up the agent
 *   wait does not hold, or queued tool actions), the record is kept, so that
 *   work runs at once and its turn re-arms the timer as usual;
 * - otherwise, unless something armed a newer timer, the released timer is
 *   armed again exactly as it was and what the release saved is undone, so a
 *   schedule, a wait or a gate retry is never stranded (a cancelled prompt, a
 *   timer item that ran no turn).
 */
export function settleQueuedWorkAfterDecide(runtime: DurableSessionRuntime, turnsBefore: number): void {
    const { ctx, state } = runtime;
    const released = runtime.releasedForQueuedWork;
    if (turnsStarted(runtime) !== turnsBefore) {
        runtime.releasedForQueuedWork = undefined;
        removeQueuedTimerItemsOfKind(runtime, "idle|");
        removeQueuedTimerItemsOfKind(runtime, "input-grace|");
        return;
    }
    if (!released) return;
    if (state.activeTimer) {
        // Something armed a newer timer without a turn; it stands.
        runtime.releasedForQueuedWork = undefined;
        return;
    }
    const waitingAfterRestore = state.waitingForAgentIds
        ?? (released.timer.type === "agent-poll" ? released.waitingForAgentIds : null);
    if (state.pendingToolActions.length > 0 || (state.pendingPrompt && !waitingAfterRestore)) {
        ctx.traceInfo(`[orch] queued work left a follow-up to run; the ${released.timer.type} timer stays released for it`);
        return;
    }
    runtime.releasedForQueuedWork = undefined;
    state.activeTimer = released.timer;
    if (released.savedInterruptedWait && state.interruptedWaitTimer === released.savedInterruptedWait) {
        state.interruptedWaitTimer = released.priorInterruptedWait;
    }
    if (released.savedInterruptedCron && state.interruptedCronTimer === released.savedInterruptedCron) {
        state.interruptedCronTimer = released.priorInterruptedCron;
    }
    if (released.timer.type === "agent-poll" && !state.waitingForAgentIds && released.waitingForAgentIds) {
        state.waitingForAgentIds = released.waitingForAgentIds;
    }
    ctx.traceInfo(`[orch] no turn ran for the queued work; the ${released.timer.type} timer is armed again`);
}

/**
 * Issue 594: whether decide must run a shutdown's poll before another message is taken: the poll is due, or a model switch
 * cleared its timer. So neither a stream of messages nor an earlier intake write can hold the deadline back.
 */
// TLA+: docs/formal/session-orchestration/OwnedRetry.tla TakesMessage, ShutdownPoll
function* shutdownPollGoesFirst(runtime: DurableSessionRuntime): Generator<any, boolean, any> {
    const { state } = runtime;
    if (!state.pendingShutdown) return false;
    if (state.activeTimer?.type === "agent-poll") {
        const now: number = yield runtime.ctx.utcNow();
        if (now < state.activeTimer.deadlineMs) return false;
        state.activeTimer = null;
    }
    return true;
}

export function* drain(runtime: DurableSessionRuntime): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const stash: any[] = [];
    const seenChildUpdates = new Set<string>();
    const cancelledThisDrain = new Set<string>();
    const pendingClientMessageIds = new Set<string>();
    // 1.0.82 (defect E): a prompt or answer refused on arrival collected
    // nothing, but the pass goes on sweeping for the messages behind it.
    let refusedThisPass = false;
    // 1.0.82 (defect E review): the owed work each stashed prompt carries,
    // and for each child update, the n-th digest a prompt first took it in
    // this pass. Every take clears the pending digest, so that order is the
    // updates' arrival order, and an update no prompt has taken is newer
    // than every taken one: giving back several digests keeps each child's
    // newest update.
    const carriedByItem = new Map<any, CarriedWork>();
    const digestTakenAt = new WeakMap<object, number>();
    let digestsTaken = 0;
    const updateChronology = (entry: object) => digestTakenAt.get(entry) ?? Number.MAX_SAFE_INTEGER;
    let drainedIterations = 0;

    for (let i = 0; i < MAX_DRAIN_PER_TURN; i++) {
        drainedIterations = i + 1;
        let msg: any = null;

        // 1.0.82 (issue 192 review F4): lookups put off behind user work that
        // is gone (cancelled in this pass or at dispatch, or refused) are
        // done before this pass can wait for anything, so a digest or an
        // agent wait sees the real statuses at once. Issue 594: queued work never
        // runs during a shutdown, so a shutdown does them at once too.
        if ((state.deferredChildProbes?.length ?? 0) > 0
            && (state.pendingShutdown || (!stash.some(isInteractiveFifoItem) && !fifoHasInteractiveItems(runtime)))) {
            yield* lookUpDeferredChildStatuses(runtime);
            // The lookups can settle an agent wait that a pending shutdown is
            // waiting on, which ends the session (review F5).
            if (state.orchestrationResult !== null) return;
        }

        if (yield* shutdownPollGoesFirst(runtime)) break;

        if (state.legacyPendingMessage !== undefined) {
            msg = state.legacyPendingMessage;
            state.legacyPendingMessage = undefined;

        } else if (state.regen && !state.pendingShutdown) {
            // Session regeneration: while a pipeline is pending, drain does a
            // SINGLE non-blocking sweep for a pre-empting control cmd
            // (cancel_regen / cancel / delete) and then yields to the run loop
            // to advance the next stage. It must never park on the session's
            // armed idle/affinity/cron timer (up to 30 min) or on a blocking
            // dequeue — either would stall the flip indefinitely.
            const msgTask = ctx.dequeueEvent("messages");
            const timerTask = ctx.scheduleTimer(NON_BLOCKING_TIMER_MS);
            const race: any = yield ctx.race(msgTask, timerTask);
            if (race.index === 1) break;
            msg = typeof race.value === "string" ? JSON.parse(race.value) : race.value;

        } else if (state.ownedRetry !== null && !state.pendingShutdown && !gateHoldsTurn(state)) {
            // 1.0.83 (ordinary retry ownership; review Q-W2-7): decide sends
            // the owed retry next, so drain never waits for an armed timer or
            // the digest window: it sweeps the queue once, commands first,
            // and yields at once when it is empty. The armed timer is released
            // for it as for queued work, but an agent wait is kept, and its
            // poll runs after the retry (releaseTimerForOwnedRetry).
            yield* releaseTimerForOwnedRetry(runtime, stash);
            const ownedRetrySweep: any = yield ctx.race(ctx.dequeueEvent("messages"), ctx.scheduleTimer(NON_BLOCKING_TIMER_MS));
            if (ownedRetrySweep.index === 1) break;
            msg = typeof ownedRetrySweep.value === "string" ? JSON.parse(ownedRetrySweep.value) : ownedRetrySweep.value;

        } else if (shouldRunQueuedWorkNow(runtime, stash)) {
            // 1.0.82 (R3, R4): queued work goes now; the armed timer is
            // released as a new message would release it. This comes before
            // the carried-steers branch, so queued work that carries steers
            // also keeps its timer's time (issue 192 review).
            yield* releaseTimerForQueuedWork(runtime, stash);
            const raced: any = yield ctx.race(
                ctx.dequeueEvent("messages"),
                ctx.scheduleTimer(NON_BLOCKING_TIMER_MS),
            );
            if (raced.index === 1) break;
            msg = typeof raced.value === "string" ? JSON.parse(raced.value) : raced.value;

        } else if (state.carriedSteers.length > 0 && !state.pendingInputQuestion && !state.pendingShutdown && !timerGate(state.activeTimer)) {
            // A follow-up held by an agent wait is pending work that decide
            // will not dispatch. End the wait as a new message would, and let
            // the follow-up carry the steers; breaking with it still held
            // made the run loop spin without yielding.
            if (state.pendingPrompt && state.waitingForAgentIds) {
                ctx.traceInfo(`[drain] carried steers interrupted agent wait`);
                state.waitingForAgentIds = null;
                if (state.activeTimer?.type === "agent-poll") state.activeTimer = null;
            }
            // Give already-pending work priority. Otherwise the carry enters
            // the same timer-interrupt path as a newly arrived message.
            if (state.pendingPrompt || state.pendingToolActions.length > 0) break;
            const raced: any = yield ctx.race(
                ctx.dequeueEvent("messages"),
                ctx.scheduleTimer(NON_BLOCKING_TIMER_MS),
            );
            if (raced.index === 1) {
                // 1.0.82 (R10): queued or collected work carries the steers;
                // the wake marker is only for a session with nothing else.
                if (stash.length > 0 || hasFifoItems(runtime)) break;
                msg = { prompt: CARRIED_STEERS_WAKE_PROMPT, bootstrap: true, carriedSteersWake: true };
            } else {
                msg = typeof raced.value === "string" ? JSON.parse(raced.value) : raced.value;
            }

        } else if (intakeDeadlineFirst(runtime)) {
            // 1.0.83 (design 5.4, N2; review of b92ff04b, P2-3): the intake's
            // due write is the earliest deadline. Drain races the queue for
            // it, for a moment at least, and each wake makes at most one
            // intake activity call, so a queued message, a command first,
            // waits for one store write at most. The armed timer stays armed.
            const now: number = yield ctx.utcNow();
            const intakeWaitMs = Math.max(NON_BLOCKING_TIMER_MS, (intakeDueAtMs(state.intake) ?? now) - now);
            const intakeRace: any = yield ctx.race(ctx.dequeueEvent("messages"), ctx.scheduleTimer(intakeWaitMs));
            if (intakeRace.index === 1) {
                yield* runIntakeWake(runtime, now + intakeWaitMs);
                continue;
            }
            msg = typeof intakeRace.value === "string" ? JSON.parse(intakeRace.value) : intakeRace.value;

        } else if (state.activeTimer || (state.pendingChildDigest && !state.pendingChildDigest.ready)) {
            const now: number = yield ctx.utcNow();
            const candidate = nextTimerCandidate(state.activeTimer, state.pendingChildDigest, now, {
                batchMs: childUpdateBatchMs(state.subAgents?.length ?? 0),
                digestHasError: pendingChildDigestHasError(runtime),
            });
            if (!candidate) continue;

            if (candidate.remainingMs === 0) {
                if (candidate.kind === "active" && candidate.timer) {
                    // 1.0.89 precedence: never commit signal-timeout without first checking
                    // for already-queued Stop/cancel, user input, or matching signals.
                    if (candidate.timer.type === "signal-timeout") {
                        const sweepRace: any = yield ctx.race(
                            ctx.dequeueEvent("messages"),
                            ctx.scheduleTimer(NON_BLOCKING_TIMER_MS),
                        );
                        if (sweepRace.index === 0) {
                            msg = typeof sweepRace.value === "string" ? JSON.parse(sweepRace.value) : sweepRace.value;
                        } else {
                            stash.push({ kind: "timer", timer: { ...candidate.timer }, firedAtMs: now });
                            state.activeTimer = null;
                            continue;
                        }
                    } else {
                        // Issue 594: decide runs a shutdown's poll itself, so it is not queued (here and below).
                        // Nor is the pause of a first message: its attempt is owed, and needs no wake.
                        if (!state.pendingShutdown && !gateHoldsTurn(state)) stash.push({ kind: "timer", timer: { ...candidate.timer }, firedAtMs: now });
                        state.activeTimer = null;
                        continue;
                    }
                } else if (state.pendingChildDigest && state.pendingChildDigest.updates.length > 0) {
                    state.pendingChildDigest.ready = true;
                    break;
                } else {
                    continue;
                }
            } else {
                const msgTask = ctx.dequeueEvent("messages");
                const timerTask = ctx.scheduleTimer(candidate.remainingMs);
                const race: any = yield ctx.race(msgTask, timerTask);

                if (race.index === 1) {
                    if (candidate.kind === "active" && candidate.timer) {
                        const firedAt: number = yield ctx.utcNow();
                        if (!state.pendingShutdown && !gateHoldsTurn(state)) stash.push({ kind: "timer", timer: { ...candidate.timer }, firedAtMs: firedAt });
                        state.activeTimer = null;
                    } else if (state.pendingChildDigest && state.pendingChildDigest.updates.length > 0) {
                        state.pendingChildDigest.ready = true;
                        break;
                    }
                    continue;
                }

                msg = typeof race.value === "string" ? JSON.parse(race.value) : race.value;
            }

        } else if (!state.regen && needsBlockingDequeue(runtime) && !stash.some((item) => item.kind !== "timer")
            && !(refusedThisPass && stash.length === 0)) {
            // 1.0.82 (R10): once this pass has collected a message, the
            // 10 ms sweep below keeps collecting until the queue is empty, so
            // messages that arrived during one turn run together in the next.
            // A fired timer alone still runs at once, at its scheduled time.
            // A refusal with nothing collected yet also sweeps (defect E).
            if (i > 0) break;
            if (state.pendingInputQuestion) {
                publishStatus(runtime, "input_required");
            } else if (state.pendingSignalWait && !state.signalWaitInterrupted) {
                publishStatus(runtime, "waiting", {
                    waitKind: state.pendingSignalWait.mode === "any" ? "race" : "signal",
                    waitReason: state.pendingSignalWait.reason,
                    signalWait: { ...state.pendingSignalWait, names: [...state.pendingSignalWait.names] },
                });
            } else if (state.blockedError) {
                publishStatus(runtime, "error", {
                    error: state.blockedError.message,
                    retriesExhausted: true,
                    ...(state.blockedError.authFailure ? { authFailure: true } : {}),
                });
            } else {
                publishStatus(runtime, "idle");
            }
            const rawMsg: any = yield ctx.dequeueEvent("messages");
            msg = typeof rawMsg === "string" ? JSON.parse(rawMsg) : rawMsg;

        } else {
            const msgTask = ctx.dequeueEvent("messages");
            const timerTask = ctx.scheduleTimer(NON_BLOCKING_TIMER_MS);
            const race: any = yield ctx.race(msgTask, timerTask);
            if (race.index === 1) break;
            msg = typeof race.value === "string" ? JSON.parse(race.value) : race.value;
        }

        if (!msg) continue;

        if (msg && Array.isArray(msg.cancelPending) && msg.cancelPending.length > 0) {
            const validCancelIds: string[] = [];
            for (const id of msg.cancelPending) {
                if (typeof id === "string" && id) {
                    validCancelIds.push(id);
                    cancelledThisDrain.add(id);
                }
            }
            // 1.0.83 (design 5.5; review of b92ff04b, P2-1): latched on every
            // intake copy these ids name before the bounded cancel set can
            // evict them or a stashed prompt can consume them.
            latchIntakeTombstones(runtime, validCancelIds);
            addCancelledMessageIds(state, validCancelIds);
            if (validCancelIds.length > 0) {
                ctx.traceInfo(`[drain] received cancel tombstone (ids=${validCancelIds.join(",")})`);
            }
            for (let s = stash.length - 1; s >= 0; s--) {
                const item = stash[s];
                if (item?.kind !== "prompt") continue;
                const ids: string[] = Array.isArray(item.clientMessageIds) ? item.clientMessageIds : [];
                if (ids.some((id) => cancelledThisDrain.has(id))) {
                    ctx.traceInfo(`[drain] dropping stashed prompt cancelled by tombstone (ids=${ids.join(",")})`);
                    yield* dropCancelledPrompt(runtime, ids, "drain-stash");
                    giveBackCarriedWork(runtime, carriedByItem, [item], updateChronology, stash);
                    stash.splice(s, 1);
                }
            }
            continue;
        }

        if (msg.type === "cmd") {
            if (stash.length > 0) {
                // 1.0.82 (R8): an id that was not stored is not pending, so a
                // resend later in this pass is not taken for a duplicate; the
                // owed work a refused prompt carried is given back.
                const lostItems: any[] = yield* appendPromptStashToFifo(runtime, stash);
                giveBackCarriedWork(runtime, carriedByItem, lostItems, updateChronology, stash);
                for (const item of lostItems) {
                    for (const id of validClientMessageIds(item?.clientMessageIds)) pendingClientMessageIds.delete(id);
                }
                carriedByItem.clear();
                stash.length = 0;
            }
            yield* handleCommand(runtime, msg as CommandMessage);
            if (state.orchestrationResult !== null) return;
            // Session regeneration: a pending pipeline is advanced by the run
            // loop — return control instead of draining on (a blocking
            // dequeue here would park the session with the regen never
            // starting). Later cmds still pre-empt: the loop re-enters drain
            // between stages and this pass is non-blocking while regen is set.
            if (state.regen) return;
            continue;
        }

        if (Object.hasOwn(msg, "workflowIntake")) {
            // 1.0.83 (design 3, 5.3): an enveloped copy takes the intake path
            // only; it is never a prompt, an answer or a child update.
            yield* intakeArrival(runtime, msg.workflowIntake, "drain");
            continue;
        }

        if (Object.hasOwn(msg, "signal") && msg.signal !== undefined) {
            yield* receiveSignalMessage(runtime, msg.signal);
            continue;
        }

        const childUpdate = parseChildUpdate(msg.prompt);
        if (childUpdate) {
            const key = JSON.stringify(childUpdate);
            if (!seenChildUpdates.has(key)) {
                seenChildUpdates.add(key);
                const wasExpectingReport = state.subAgents.find(
                    (agent) => agent.sessionId === childUpdate.sessionId,
                )?.expectsReport === true;
                // 1.0.82 (issue 192): an update behind user work collected in
                // this pass, or queued in the FIFO, is recorded at once and its
                // status lookup is settled after that work's turn: one lookup
                // activity per update delayed the turn by seconds in a busy
                // coordinator. A live or queued agent wait, or a shutdown,
                // still needs the lookup now.
                const lookupStatus = childStatusNeededNow(runtime)
                    || !(stash.some(isInteractiveFifoItem) || fifoHasInteractiveItems(runtime));
                const tracked = yield* applyChildUpdate(runtime, childUpdate, { lookupStatus });
                if (tracked && !childUpdate.state && !lookupStatus) {
                    deferChildStatusLookup(runtime, childUpdate.sessionId, childUpdate.updateType, wasExpectingReport);
                } else if (tracked) {
                    forgetDeferredChildStatusLookup(runtime, childUpdate.sessionId);
                }
                if (tracked && !state.pendingShutdown) {
                    const childObservedAt: number = yield ctx.utcNow();
                    bufferChildUpdate(runtime, childUpdate, childObservedAt);
                    // Fast-path only on a FIRST report from a child spawned with
                    // an outstanding expectation — routine later updates keep
                    // the normal batch window.
                    if (wasExpectingReport) markDigestReadyIfAllAgentsSettled(runtime);
                }
                if (tracked && state.waitingForAgentIds) {
                    yield* maybeResolveAgentWaitCompletion(runtime);
                    // Issue 594: the last update of a shutdown ends the session; no later command of this pass may run.
                    // TLA+: docs/formal/session-orchestration/OwnedRetry.tla LastUpdate
                    if (state.orchestrationResult !== null) return;
                }
            }
            continue;
        }

        if (msg.answer !== undefined) {
            const answerItem = { kind: "answer", expectedQuestion: msg.expectedQuestion !== undefined ? msg.expectedQuestion : state.pendingInputQuestion ? { question: state.pendingInputQuestion.question, iteration: state.pendingInputQuestion.iteration ?? state.iteration } : null, answer: msg.answer, wasFreeform: msg.wasFreeform, ...(msg.sender && typeof msg.sender === "object" ? { sender: msg.sender } : {}) };
            // 1.0.82 (defect E): an answer too large to queue is refused
            // before anything changes: the question stays open and its hold
            // timer keeps running.
            // Issue 594: a session that was told to end takes no message.
            if (state.pendingShutdown || isFifoItemTooLarge(answerItem)) {
                // TLA+: docs/formal/session-orchestration/OwnedRetry.tla MessageDropped
                yield* reportUnstoredItems(runtime, [answerItem], [state.pendingShutdown ? "session-ending" : "too-large"]);
                refusedThisPass = true;
                continue;
            }
            const interruptsInputHold = Boolean(state.pendingInputQuestion)
                && (state.activeTimer?.type === "input-grace" || state.activeTimer?.type === "idle");
            if (interruptsInputHold) {
                ctx.traceInfo(`[drain] answer interrupted ${state.activeTimer!.type} timer`);
                // 1.0.82: an answer that runs no turn (not stored because the
                // FIFO is full) gets its hold timer back after decide, as a
                // prompt does.
                if (!runtime.releasedForQueuedWork) {
                    runtime.releasedForQueuedWork = {
                        timer: { ...state.activeTimer! },
                        priorInterruptedWait: state.interruptedWaitTimer,
                        priorInterruptedCron: state.interruptedCronTimer,
                        waitingForAgentIds: state.waitingForAgentIds,
                    };
                }
                state.activeTimer = null;
            }
            stash.push(answerItem);
            if (interruptsInputHold) break;
            continue;
        }

        if (msg.prompt) {
            const incomingClientMessageIds: string[] = validClientMessageIds(msg.clientMessageIds);
            if (promptIdsIntersectCancellation(runtime, incomingClientMessageIds)) {
                ctx.traceInfo(`[drain] dropping incoming prompt cancelled by tombstone (ids=${incomingClientMessageIds.join(",")})`);
                yield* dropCancelledPrompt(runtime, incomingClientMessageIds, "drain-incoming");
                continue;
            }

            // 1.0.91: a session or Workflow message is rechecked on arrival, before anything is taken or attached for it,
            // and before duplicate suppression: a refused one (a redelivery too) leaves nothing on this session, not
            // even its ids in the duplicate window. TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Arrive
            if (sessionMessageCheckNeeded(msg, runtime.input.sessionId)
                && !(yield* recheckQueuedSessionMessageItem(runtime, msg, "arrival", false))) {
                continue;
            }
            const duplicateIds = duplicateClientMessageIds(runtime, incomingClientMessageIds, pendingClientMessageIds);
            if (duplicateIds.length > 0) {
                yield* recordDuplicatePrompt(runtime, incomingClientMessageIds, duplicateIds, "drain");
                continue;
            }

            // The item as it is queued; drain may add a timer note and the
            // buffered child digest to its prompt below.
            const incomingAttachments = sanitizePromptAttachmentRefs(msg.attachments);
            const baseItem = {
                kind: "prompt",
                prompt: msg.prompt,
                bootstrap: Boolean(msg.bootstrap),
                ...(msg.carriedSteersWake === true ? { carriedSteersWake: true } : {}),
                ...(msg.requiredTool ? { requiredTool: msg.requiredTool } : {}),
                ...(incomingClientMessageIds.length > 0 ? { clientMessageIds: incomingClientMessageIds } : {}),
                ...(msg.sender && typeof msg.sender === "object" ? { sender: msg.sender } : {}),
                ...(incomingAttachments.length > 0 ? { attachments: incomingAttachments } : {}),
            };
            // 1.0.82 (defect E): a prompt too large to queue is refused before
            // anything changes: no timer is released, no child digest is
            // taken, and its id is not pending, so a resend that fits runs.
            // Issue 594: a session that was told to end takes no message.
            if (state.pendingShutdown || isFifoItemTooLarge(baseItem)) {
                // TLA+: docs/formal/session-orchestration/OwnedRetry.tla MessageDropped
                yield* reportUnstoredItems(runtime, [baseItem], [state.pendingShutdown ? "session-ending" : "too-large"]);
                refusedThisPass = true;
                continue;
            }
            const rehydrationMessageBefore = state.pendingRehydrationMessage;

            let userPrompt = msg.prompt;
            state.blockedError = undefined;
            state.failureTold = false;
            // 1.0.82: remember the timer this message releases, so that it is
            // armed again if the message is cancelled before its turn runs
            // (settleQueuedWorkAfterDecide).
            const releasing = runtime.releasedForQueuedWork ? null : state.activeTimer;
            const priorInterruptedWait = state.interruptedWaitTimer;
            const priorInterruptedCron = state.interruptedCronTimer;
            const priorWaitingForAgentIds = state.waitingForAgentIds;

            if (gateHoldsTurn(state)) {
                // The message goes behind a system agent's first message, whose next attempt starts now.
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "wait") {
                const now: number = yield ctx.utcNow();
                const remainingMs = Math.max(0, state.activeTimer.deadlineMs - now);
                const remainingSec = Math.round(remainingMs / 1000);
                const elapsedMs = state.activeTimer.originalDurationMs - remainingMs;
                const elapsedSec = Math.round(elapsedMs / 1000);
                const totalSec = Math.round(state.activeTimer.originalDurationMs / 1000);
                ctx.traceInfo(`[drain] user prompt interrupted wait timer, ${remainingSec}s remain — orchestration will auto-resume`);

                state.interruptedWaitTimer = {
                    remainingSec,
                    reason: state.activeTimer.reason,
                    shouldRehydrate: state.activeTimer.shouldRehydrate ?? false,
                    waitPlan: state.activeTimer.waitPlan,
                    interruptKind: "user",
                    budget: state.activeTimer.budget === true,
                    ...(timerGate(state.activeTimer) ? { gate: timerGate(state.activeTimer) } : {}),
                };

                if (state.activeTimer.shouldRehydrate && userPrompt) {
                    userPrompt = wrapWithResumeContext(
                        runtime,
                        userPrompt,
                        `Your ${totalSec}s timer (reason: "${state.activeTimer.reason}") was interrupted by the above message. ` +
                        `${elapsedSec}s elapsed, ${remainingSec}s remain. ` +
                        `Reply to the message. The timer will be automatically resumed after your reply.`,
                    );
                } else if (userPrompt) {
                    userPrompt = `${userPrompt}\n\n` +
                        `[SYSTEM: The above is a message that interrupted your ${totalSec}s timer (reason: "${state.activeTimer.reason}"). ` +
                        `${elapsedSec}s elapsed, ${remainingSec}s remain. ` +
                        `Reply to the message. The timer will be automatically resumed after your reply.]`;
                }
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "cron") {
                const activeCron = state.cronSchedule;
                const now: number = yield ctx.utcNow();
                const remainingMs = Math.max(0, state.activeTimer.deadlineMs - now);
                state.interruptedCronTimer = {
                    remainingMs,
                    reason: state.activeTimer.reason,
                    originalDurationMs: state.activeTimer.originalDurationMs,
                    ...(state.activeTimer.shouldRehydrate ? { shouldRehydrate: true } : {}),
                };
                const cronResumeNote =
                    `This is an internal recurring schedule, not a new user prompt. ` +
                    `There is an active recurring schedule every ${activeCron?.intervalSeconds ?? "?"} seconds for "${activeCron?.reason ?? state.activeTimer.reason}". ` +
                    `The next cron wake-up will keep the original schedule and resume after the remaining ${Math.round(remainingMs / 1000)} seconds unless you explicitly reset cron. ` +
                    `Do NOT call wait() just to keep the recurring loop alive. ` +
                    `Call cron(action="cancel") only if you need to stop it.`;
                if (state.activeTimer.shouldRehydrate && userPrompt) {
                    userPrompt = wrapWithResumeContext(runtime, userPrompt, cronResumeNote);
                } else if (userPrompt) {
                    userPrompt = `${userPrompt}\n\n[SYSTEM: ${cronResumeNote}]`;
                }
                ctx.traceInfo(`[drain] user prompt interrupted cron timer`);
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "cron_at") {
                const activeCronAt = state.cronAtSchedule;
                const now: number = yield ctx.utcNow();
                const remainingMs = Math.max(0, state.activeTimer.deadlineMs - now);
                const scheduledAt = activeCronAt?.nextFireAtMs ? new Date(activeCronAt.nextFireAtMs).toISOString() : "unknown";
                const cronAtResumeNote =
                    `This is an internal wall-clock recurring schedule, not a new user prompt. ` +
                    `There is an active wall-clock schedule for "${activeCronAt?.reason ?? state.activeTimer.reason}". ` +
                    `The pending scheduled fire (${scheduledAt}) is preserved and will run after this turn completes; ` +
                    `if the scheduled time passes while you respond, it will fire immediately afterward unless you explicitly cancel or reset the schedule. ` +
                    `Do NOT call wait() just to keep the recurring loop alive. ` +
                    `Call cron_at(action="cancel") only if you need to stop it.`;
                if (state.activeTimer.shouldRehydrate && userPrompt) {
                    userPrompt = wrapWithResumeContext(runtime, userPrompt, cronAtResumeNote);
                } else if (userPrompt) {
                    userPrompt = `${userPrompt}\n\n[SYSTEM: ${cronAtResumeNote}]`;
                }
                ctx.traceInfo(`[drain] user prompt interrupted cron_at timer (${Math.round(remainingMs / 1000)}s remain)`);
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "idle") {
                ctx.traceInfo(`[drain] user prompt within idle window, cancelling idle timer`);
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "agent-poll") {
                ctx.traceInfo(`[drain] user prompt interrupted agent wait`);
                state.waitingForAgentIds = null;
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "workspace_retry") {
                // Session workspaces: the message's own turn is the next
                // attempt. A gate wait is never re-armed (test F9); if the
                // workspace is still unavailable, that turn holds again.
                ctx.traceInfo(`[drain] user prompt interrupted a workspace wait; the next turn attempts the workspace`);
                state.activeTimer = null;
            } else if (state.activeTimer?.type === "signal-timeout") {
                ctx.traceInfo(`[drain] user prompt released signal-timeout timer`);
                state.activeTimer = null;
            }
            if (releasing && !state.activeTimer) {
                runtime.releasedForQueuedWork = {
                    timer: { ...releasing },
                    priorInterruptedWait,
                    priorInterruptedCron,
                    waitingForAgentIds: priorWaitingForAgentIds,
                    ...(state.interruptedWaitTimer !== priorInterruptedWait && state.interruptedWaitTimer
                        ? { savedInterruptedWait: state.interruptedWaitTimer } : {}),
                    ...(state.interruptedCronTimer !== priorInterruptedCron && state.interruptedCronTimer
                        ? { savedInterruptedCron: state.interruptedCronTimer } : {}),
                };
            }

            // 1.0.91 (Security round 6): nothing is added to a session or Workflow message's text, so its recheck decides
            // the whole item and a refusal drops nothing independent. The timer note stays out (the released timer keeps
            // its saved time, as for a prompt too large for its note), the resume note stays pending, and the child
            // digest stays buffered for a later turn. TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla KeepWake
            const queuedMessage = sessionMessageCheckNeeded(msg, runtime.input.sessionId);
            if (queuedMessage && userPrompt !== msg.prompt) {
                userPrompt = msg.prompt;
                state.pendingRehydrationMessage = rehydrationMessageBefore;
            }
            // 1.0.82 (defect E): a timer note must not push a prompt that fits
            // over the item cap. Without the note the prompt is queued as
            // sent; the released timer keeps its saved time either way.
            if (userPrompt !== msg.prompt && isFifoItemTooLarge({ ...baseItem, prompt: userPrompt })) {
                ctx.traceInfo(`[drain] the timer note would make the prompt too large to queue; queued it without the note`);
                userPrompt = msg.prompt;
                state.pendingRehydrationMessage = rehydrationMessageBefore;
            }

            let carriedDigest: PendingChildDigest | undefined;
            if (!queuedMessage && state.pendingChildDigest?.updates.length) {
                const digestBefore = state.pendingChildDigest;
                let withDigest: string;
                if (msg.carriedSteersWake === true) {
                    // The wake marker is itself a [SYSTEM: ...] text; merging
                    // the digest into it would dissolve the marker. Merge the
                    // digest into the notes after it instead.
                    const notes = flushPendingChildDigestIntoPrompt(
                        runtime,
                        userPrompt.slice(CARRIED_STEERS_WAKE_PROMPT.length).trim() || undefined,
                    );
                    withDigest = notes ? `${CARRIED_STEERS_WAKE_PROMPT}\n\n${notes}` : CARRIED_STEERS_WAKE_PROMPT;
                } else {
                    withDigest = flushPendingChildDigestIntoPrompt(runtime, userPrompt) ?? userPrompt;
                }
                if (isFifoItemTooLarge({ ...baseItem, prompt: withDigest })) {
                    // 1.0.82 (defect E): the digest stays buffered for a later
                    // turn rather than making this prompt too large to queue.
                    ctx.traceInfo(`[drain] the child digest would make the prompt too large to queue; kept the digest buffered`);
                    state.pendingChildDigest = digestBefore;
                } else {
                    userPrompt = withDigest;
                    carriedDigest = digestBefore;
                    // An entry keeps the number of the first take: a restored
                    // digest taken again is no newer than it was.
                    digestsTaken += 1;
                    for (const entry of digestBefore.updates) {
                        if (!digestTakenAt.has(entry)) digestTakenAt.set(entry, digestsTaken);
                    }
                }
            }

            const stashedPrompt = { ...baseItem, prompt: userPrompt };
            stash.push(stashedPrompt);
            // 1.0.82 (defect E review): remember the owed work this prompt
            // took, so a refusal or a same-pass cancel gives it back.
            const carriedRehydration = typeof rehydrationMessageBefore === "string"
                && state.pendingRehydrationMessage === undefined ? rehydrationMessageBefore : undefined;
            if (carriedDigest || carriedRehydration !== undefined) {
                carriedByItem.set(stashedPrompt, {
                    ...(carriedDigest ? { digest: carriedDigest } : {}),
                    ...(carriedRehydration !== undefined ? { rehydrationMessage: carriedRehydration } : {}),
                });
                // 1.0.83 (late cancel): and on the item, for a cancel at dispatch.
                markCarriedWork(runtime, stashedPrompt, carriedByItem.get(stashedPrompt)!);
            }
            for (const id of incomingClientMessageIds) pendingClientMessageIds.add(id);
            continue;
        }

        ctx.traceInfo(`[drain] skipping unknown: ${JSON.stringify(msg).slice(0, 120)}`);
    }

    if (stash.length > 0) {
        const lostItems: any[] = yield* appendPromptStashToFifo(runtime, stash);
        giveBackCarriedWork(runtime, carriedByItem, lostItems, updateChronology, stash);
    }
    // 1.0.89: if drain() hit MAX_DRAIN_PER_TURN while a signal wait/race is active,
    // re-drain before dispatching so a queued Stop/cancel_signal_wait command behind
    // >50 signals still maintains #1 precedence.
    if (drainedIterations >= MAX_DRAIN_PER_TURN && state.pendingSignalWait && !state.signalWaitInterrupted) {
        runtime.signalDrainPending = true;
    }
    // 1.0.82 (issue 192): lookups put off behind user work are settled after
    // its turn. When no such work is left (it was cancelled or refused), no
    // turn is coming to settle them: do them now.
    if ((state.deferredChildProbes?.length ?? 0) > 0 && !fifoHasInteractiveItems(runtime)) {
        yield* lookUpDeferredChildStatuses(runtime);
    }
}

// ─── Pre-dispatch sweep: grab any pending cancel tombstone ──

function* sweepMessagesBeforePromptDispatch(runtime: DurableSessionRuntime): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const stash: any[] = [];
    const seenChildUpdates = new Set<string>();
    const pendingClientMessageIds = new Set<string>();

    for (let i = 0; i < MAX_PREDISPATCH_SWEEP; i++) {
        // The command can come in this sweep.
        if (yield* shutdownPollGoesFirst(runtime)) break;
        const msgTask = ctx.dequeueEvent("messages");
        const timerTask = ctx.scheduleTimer(PREDISPATCH_CANCEL_SWEEP_MS);
        const race: any = yield ctx.race(msgTask, timerTask);
        if (race.index === 1) break;

        const msg = typeof race.value === "string" ? JSON.parse(race.value) : race.value;
        if (!msg) continue;

        if (msg && Array.isArray(msg.cancelPending) && msg.cancelPending.length > 0) {
            const validCancelIds = validClientMessageIds(msg.cancelPending);
            // 1.0.83 (design 5.5; review of b92ff04b, P2-1): latched on every
            // intake copy these ids name before the bounded cancel set can
            // evict them or a stashed prompt can consume them.
            latchIntakeTombstones(runtime, validCancelIds);
            addCancelledMessageIds(state, validCancelIds);
            if (validCancelIds.length > 0) {
                ctx.traceInfo(`[predispatch] received cancel tombstone (ids=${validCancelIds.join(",")})`);
                for (let s = stash.length - 1; s >= 0; s--) {
                    const item = stash[s];
                    if (item?.kind !== "prompt") continue;
                    const ids: string[] = Array.isArray(item.clientMessageIds) ? item.clientMessageIds : [];
                    if (ids.some((id) => validCancelIds.includes(id))) {
                        ctx.traceInfo(`[predispatch] dropping stashed prompt cancelled by tombstone (ids=${ids.join(",")})`);
                        yield* dropCancelledPrompt(runtime, ids, "predispatch-stash");
                        stash.splice(s, 1);
                    }
                }
            }
            continue;
        }

        if (msg.type === "cmd") {
            if (stash.length > 0) {
                // 1.0.82 (R8): an id that was not stored is not pending, so a
                // resend later in this pass is not taken for a duplicate.
                const lostItems: any[] = yield* appendPromptStashToFifo(runtime, stash);
                for (const item of lostItems) {
                    for (const id of validClientMessageIds(item?.clientMessageIds)) pendingClientMessageIds.delete(id);
                }
                stash.length = 0;
            }
            yield* handleCommand(runtime, msg as CommandMessage);
            if (state.orchestrationResult !== null) return;
            // Session regeneration: a pending pipeline is advanced by the run
            // loop — return control instead of draining on (a blocking
            // dequeue here would park the session with the regen never
            // starting). Later cmds still pre-empt: the loop re-enters drain
            // between stages and this pass is non-blocking while regen is set.
            if (state.regen) return;
            continue;
        }

        if (Object.hasOwn(msg, "workflowIntake")) {
            // 1.0.83 (design 5.3, 6.2): the sweep's intake path: claim before
            // any cancel, no timer release, no note, no digest taken.
            yield* intakeArrival(runtime, msg.workflowIntake, "sweep");
            continue;
        }

        if (Object.hasOwn(msg, "signal") && msg.signal !== undefined) {
            yield* receiveSignalMessage(runtime, msg.signal);
            continue;
        }

        const childUpdate = parseChildUpdate(msg.prompt);
        if (childUpdate) {
            const key = JSON.stringify(childUpdate);
            if (!seenChildUpdates.has(key)) {
                seenChildUpdates.add(key);
                const wasExpectingReport = state.subAgents.find(
                    (agent) => agent.sessionId === childUpdate.sessionId,
                )?.expectsReport === true;
                // 1.0.82 (issue 192): this sweep runs right before a prompt is
                // dispatched, so its updates are recorded at once and their
                // status lookups are settled after the prompt's turn, unless
                // a live or queued agent wait, or a shutdown, needs them now.
                const lookupStatus = childStatusNeededNow(runtime);
                const tracked = yield* applyChildUpdate(runtime, childUpdate, { lookupStatus });
                if (tracked && !childUpdate.state && !lookupStatus) {
                    deferChildStatusLookup(runtime, childUpdate.sessionId, childUpdate.updateType, wasExpectingReport);
                } else if (tracked) {
                    forgetDeferredChildStatusLookup(runtime, childUpdate.sessionId);
                }
                if (tracked && !state.pendingShutdown) {
                    const childObservedAt: number = yield ctx.utcNow();
                    bufferChildUpdate(runtime, childUpdate, childObservedAt);
                    // Fast-path only on a FIRST report from a child spawned with
                    // an outstanding expectation — routine later updates keep
                    // the normal batch window.
                    if (wasExpectingReport) markDigestReadyIfAllAgentsSettled(runtime);
                }
                if (tracked && state.waitingForAgentIds) {
                    yield* maybeResolveAgentWaitCompletion(runtime);
                    // Issue 594: the last update of a shutdown ends the session; no later command of this pass may run.
                    // TLA+: docs/formal/session-orchestration/OwnedRetry.tla LastUpdate
                    if (state.orchestrationResult !== null) return;
                }
            }
            continue;
        }

        if (msg.answer !== undefined) {
            const answerItem = { kind: "answer", expectedQuestion: msg.expectedQuestion !== undefined ? msg.expectedQuestion : state.pendingInputQuestion ? { question: state.pendingInputQuestion.question, iteration: state.pendingInputQuestion.iteration ?? state.iteration } : null, answer: msg.answer, wasFreeform: msg.wasFreeform, ...(msg.sender && typeof msg.sender === "object" ? { sender: msg.sender } : {}) };
            // 1.0.82 (defect E): refused at arrival, as in drain.
            // Issue 594: a session that was told to end takes no message.
            if (state.pendingShutdown || isFifoItemTooLarge(answerItem)) {
                // TLA+: docs/formal/session-orchestration/OwnedRetry.tla MessageDropped
                yield* reportUnstoredItems(runtime, [answerItem], [state.pendingShutdown ? "session-ending" : "too-large"]);
                continue;
            }
            stash.push(answerItem);
            continue;
        }

        if (msg.prompt) {
            const incomingClientMessageIds = validClientMessageIds(msg.clientMessageIds);
            if (promptIdsIntersectCancellation(runtime, incomingClientMessageIds)) {
                ctx.traceInfo(`[predispatch] dropping incoming prompt cancelled by tombstone (ids=${incomingClientMessageIds.join(",")})`);
                yield* dropCancelledPrompt(runtime, incomingClientMessageIds, "predispatch-incoming");
                continue;
            }
            // 1.0.91: the sweep's arrival recheck, as drain's (before duplicate suppression).
            // TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Arrive
            if (sessionMessageCheckNeeded(msg, runtime.input.sessionId)
                && !(yield* recheckQueuedSessionMessageItem(runtime, msg, "arrival", false))) {
                continue;
            }
            const duplicateIds = duplicateClientMessageIds(runtime, incomingClientMessageIds, pendingClientMessageIds);
            if (duplicateIds.length > 0) {
                yield* recordDuplicatePrompt(runtime, incomingClientMessageIds, duplicateIds, "predispatch");
                continue;
            }
            const sweepAttachments = sanitizePromptAttachmentRefs(msg.attachments);
            const sweepItem = {
                kind: "prompt",
                prompt: msg.prompt,
                bootstrap: Boolean(msg.bootstrap),
                ...(msg.requiredTool ? { requiredTool: msg.requiredTool } : {}),
                ...(incomingClientMessageIds.length > 0 ? { clientMessageIds: incomingClientMessageIds } : {}),
                ...(msg.sender && typeof msg.sender === "object" ? { sender: msg.sender } : {}),
                ...(sweepAttachments.length > 0 ? { attachments: sweepAttachments } : {}),
            };
            // 1.0.82 (defect E): refused at arrival, as in drain, so its id is
            // never pending and a resend that fits runs.
            // Issue 594: a session that was told to end takes no message.
            if (state.pendingShutdown || isFifoItemTooLarge(sweepItem)) {
                // TLA+: docs/formal/session-orchestration/OwnedRetry.tla MessageDropped
                yield* reportUnstoredItems(runtime, [sweepItem], [state.pendingShutdown ? "session-ending" : "too-large"]);
                continue;
            }
            stash.push(sweepItem);
            for (const id of incomingClientMessageIds) pendingClientMessageIds.add(id);
            continue;
        }

        ctx.traceInfo(`[predispatch] skipping unknown: ${JSON.stringify(msg).slice(0, 120)}`);
    }

    if (stash.length > 0) yield* appendPromptStashToFifo(runtime, stash);
}

// ─── decide: pop and process one item from FIFO ─────────────

function* processAnswer(runtime: DurableSessionRuntime, answerItem: any): Generator<any, void, any> {
    const pending = runtime.state.pendingInputQuestion?.question;
    // New callers bind to the question they observed at enqueue. Queue-drain
    // snapshots cover older callers; old persisted FIFO entries remain valid.
    const expected = answerItem.expectedQuestion;
    const matchesQuestion = expected === undefined || (expected !== null
        && expected.question === pending
        && (expected.iteration === undefined
            || expected.iteration === (runtime.state.pendingInputQuestion?.iteration ?? runtime.state.iteration)));
    const question = matchesQuestion ? pending : undefined;
    if (matchesQuestion) runtime.state.pendingInputQuestion = null;
    // Any writer may answer (security model); attribution shows who did.
    const sender = noteMessageSender(runtime, answerItem.sender);
    const answeredBy = runtime.state.multiWriter && sender?.display ? ` (answered by ${sender.display})` : "";
    // Another writer can already have answered, or a reconnecting client can
    // send against stale question state. Preserve that message as ordinary
    // input instead of inventing a question the agent never asked.
    const answerPrompt = question
        ? `The user was asked: "${question}"\nThe user responded${answeredBy}: "${answerItem.answer}"`
        : String(answerItem.answer);
    maybeQueueSharedPreamble(runtime);
    runtime.intakeStimulus = "message";
    yield* processPrompt(runtime, answerPrompt, false, undefined, undefined, undefined, sender);
}

/**
 * The runtime's own prompt headers. 1.0.82 stamped no sender on the runtime's prompts, so one queued before the upgrade
 * and drained on 1.0.83 is told apart by its header (review RLR-F2).
 */
const RUNTIME_PROMPT_HEADER = /^\[(?:SYSTEM:|SESSION_MESSAGE(?:_RESPONSE)?\b|WORKFLOW_UPDATE\b|CHILD_UPDATE\b|FACTS_INTAKE\b)/;

/**
 * FU-9: whose words a queued prompt is, for the merge. A stamped sender decides: kind `agent` or `system` is not a
 * person's, any other is. Every prompt the runtime enqueues itself carries one of these (message-sender.ts agentSender
 * and systemSender; test/unit/fu9-sender-stamps.test.mjs checks every enqueue site), and a client's custom event cannot
 * claim one (client.ts sendEvent). A prompt with none (a client that names no sender, or a prompt queued on 1.0.82) that
 * starts with a runtime header (RUNTIME_PROMPT_HEADER) is unknown: a runtime prompt queued on 1.0.82 and a person's words
 * that quote a header look the same (review RLR-F2). Without a header it is a person's (known limit: a parent agent's
 * plain message queued on 1.0.82 counts as a person's).
 */
function promptAuthorClass(item: any): "person" | "non-person" | "unknown" {
    const sender = normalizeMessageSender(item?.sender);
    if (sender) return sender.kind !== "agent" && sender.kind !== "system" ? "person" : "non-person";
    return typeof item?.prompt === "string" && RUNTIME_PROMPT_HEADER.test(item.prompt) ? "unknown" : "person";
}

/**
 * The prompts that merge into the turn of `first`, in arrival order, removed
 * from the FIFO. Scans from position `start` (the items before it were queued
 * ahead of `first` and are all non-interactive) without moving anything:
 * timer items and agents-done items (an older version's queued follow-up)
 * are stepped over and stay, as dispatch already runs prompts ahead of them;
 * an answer or any other item kind ends the scan; so does a carried-steers
 * wake, whose marker must stay the whole prompt. Cancelled prompts on the way
 * are dropped and recorded, as before.
 *
 * Never merge an agent's bootstrap kickoff with a person's words (1.0.70).
 * Bootstrap is what the record keys on: the normal path records a bootstrap
 * prompt only as a session's opening prompt, with its sender and a marker
 * (issue 513), and the budget stash stamps one as machine-authored, so a
 * merged prompt hid the person's message. A kickoff and a person's prompt run
 * as two turns, in order.
 *
 * FU-9 (1.0.83, option b): never merge a person's words with a non-person
 * prompt either (an agent's or the runtime's: a workflow message, another
 * session's message). The merge stops unless both are of the same known class
 * (promptAuthorClass), so they run as two turns, in order; an unknown prompt
 * merges with nothing. Two persons' prompts still merge, and so do two
 * non-person prompts; child updates are batched apart (the child digest) and
 * are not prompts here.
 *
 * Before 1.0.82 the merge popped the FIFO head to peek and put a non-mergeable
 * item back at the head. A timer item at the head therefore stopped every
 * merge and never moved: one prompt per wake (issue 192). Reading in place
 * removes the put-back, so nothing can be reordered or dropped by it.
 */
function* collectMergeablePrompts(
    runtime: DurableSessionRuntime,
    first: any,
    start: number,
): Generator<any, any[], any> {
    const { ctx } = runtime;
    const buckets: any[][] = [];
    for (let i = 0; i < FIFO_BUCKET_COUNT; i++) buckets.push(readFifoBucket(ctx, i));
    const flat: Array<{ bucket: number; index: number; item: any }> = [];
    buckets.forEach((items, bucket) => items.forEach((item, index) => flat.push({ bucket, index, item })));

    const taken: any[] = [];
    const removed = new Set<string>();
    let stepped = 0;
    for (let k = start; k < flat.length; k++) {
        const { bucket, index, item: peek } = flat[k];
        if (peek?.kind === "timer" || peek?.kind === "agents-done") { stepped++; continue; }
        if (peek?.kind !== "prompt") break;
        const peekIds = validClientMessageIds(peek.clientMessageIds);
        if (promptIdsIntersectCancellation(runtime, peekIds)) {
            ctx.traceInfo(`[decide] dropping merged FIFO prompt cancelled by tombstone (ids=${peekIds.join(",")})`);
            removed.add(`${bucket}:${index}`);
            yield* dropCancelledPrompt(runtime, peekIds, "decide-merge");
            giveBackDroppedPromptWork(runtime, peek, "decide-merge", flat.slice(k + 1).map((entry) => entry.item), [first, ...taken]);
            continue;
        }
        // 1.0.91: a session message runs as its own turn, so a refusal at its release drops only it.
        if (sessionMessageCheckNeeded(first, runtime.input.sessionId) || sessionMessageCheckNeeded(peek, runtime.input.sessionId)) break;
        if (first.carriedSteersWake === true || peek.carriedSteersWake === true
            || Boolean(peek.bootstrap) !== Boolean(first.bootstrap)
            || promptAuthorClass(peek) === "unknown" || promptAuthorClass(peek) !== promptAuthorClass(first)) {
            break;
        }
        removed.add(`${bucket}:${index}`);
        taken.push(peek);
    }
    if (removed.size > 0) {
        buckets.forEach((items, bucket) => {
            const kept = items.filter((_, index) => !removed.has(`${bucket}:${index}`));
            if (kept.length !== items.length) writeFifoBucket(ctx, bucket, kept);
        });
    }
    if (taken.length > 0 && stepped > 0) {
        ctx.traceInfo(`[decide] merged ${taken.length} queued prompt(s) past ${stepped} queued timer or follow-up item(s)`);
    }
    return taken;
}

export function* decide(runtime: DurableSessionRuntime): Generator<any, boolean, any> {
    const { ctx, state } = runtime;

    // Priority 0 (1.0.89): drain hit MAX_DRAIN_PER_TURN during an active signal
    // wait/race; re-drain before dispatching so Stop/cancel_signal_wait wins.
    if (runtime.signalDrainPending) {
        runtime.signalDrainPending = false;
        return true;
    }

    // Issue 594: no turn starts while a shutdown is pending. Only its poll runs, also when no timer is armed for it.
    // TLA+: docs/formal/session-orchestration/OwnedRetry.tla ShutdownPoll
    if (state.pendingShutdown) {
        if (state.activeTimer?.type !== "agent-poll") yield* processTimer(runtime, { kind: "timer", timer: { type: "agent-poll" } });
        return true;
    }

    // Priority 1: pending tool actions (in-memory, replay carry-forward).
    yield* drainLeadingQueuedScheduleActions(runtime);
    if (state.pendingToolActions.length > 0) {
        const action = state.pendingToolActions.shift()!;
        ctx.traceInfo(`[orch] replaying queued action: ${action.type} remaining=${state.pendingToolActions.length}`);
        yield* handleTurnResult(runtime, action as unknown as TurnResult, "");
        return true;
    }

    // A system agent's first message waits for its next attempt, and nothing starts before it.
    if (gateHoldsTurn(state)) return false;

    // Priority 2a (1.0.83, ordinary retry ownership; reviews D-W2-1, Q-W2-7):
    // the owed retry of a failed turn goes before any other turn, held by no
    // agent wait (drain keeps the wait and queues its poll), and never during
    // a graceful shutdown (above). Only this dispatch takes the retry's own prompt
    // contract, its count and thrown-turn key and the intake's retry marker
    // (intakeBeforeAttempt); the pending prompt and its fields stay the
    // follow-ups', which go after it.
    const ownedRetry = state.ownedRetry;
    if (ownedRetry !== null) {
        state.ownedRetry = null;
        // 1.0.91: every attempt of a session message is rechecked; a retry never reuses an earlier allow.
        // TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Retry
        const retried = { prompt: ownedRetry.prompt, sender: ownedRetry.sender ?? undefined, clientMessageIds: ownedRetry.clientMessageIds };
        if (!(yield* releaseQueuedMessage(runtime, retried))) return true;
        runtime.ownedRetryAttempt = { retryCount: ownedRetry.retryCount, thrownTurnKey: ownedRetry.thrownTurnKey,
            ...(ownedRetry.turnName ? { turnName: ownedRetry.turnName } : {}) };
        yield* processPrompt(
            runtime,
            ownedRetry.prompt,
            ownedRetry.bootstrap,
            ownedRetry.requiredTool ?? undefined,
            ownedRetry.clientMessageIds,
            ownedRetry.cycleOrigin ?? undefined,
            ownedRetry.sender ?? undefined,
            ownedRetry.attachments.length > 0 ? ownedRetry.attachments : undefined,
            ownedRetry.promptRecorded === true,
        );
        return true;
    }

    // Priority 2: pending prompt (CAN carry-forward or queueFollowup).
    // Hold while waiting for agents — let confirmations accumulate and merge
    // with the agents-done summary for one combined LLM turn.
    if (state.pendingPrompt && !state.waitingForAgentIds) {
        const prompt = state.pendingPrompt;
        const isBootstrap = state.bootstrapPrompt;
        const requiredTool = state.pendingRequiredTool;
        const cycleOrigin = state.pendingCycleOrigin;
        const pendingAttachments = state.pendingAttachments;
        const pendingClientMessageIds = state.pendingClientMessageIds;
        const pendingSender = state.pendingSender;
        const pendingOlderCarry = state.pendingPromptOlderCarry === true;
        state.pendingPromptOlderCarry = false;
        state.pendingPrompt = undefined;
        state.bootstrapPrompt = false;
        state.pendingRequiredTool = undefined;
        state.pendingCycleOrigin = undefined;
        state.pendingAttachments = undefined;
        state.pendingClientMessageIds = undefined;
        state.pendingSender = undefined;
        // 1.0.91 (Security round 6, limit 4): a queued message an older execution carried as its pending prompt may hold
        // follow-ups merged into it, and cannot be split. Between two sessions of the ambient default identity (all an
        // older execution knew) it is released whole; otherwise it is quarantined, never released, and one fixed wake
        // runs in its place (from trusted state: no text of it). TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla
        // ReleasePending (OlderComposite, DefaultPair)
        if (pendingOlderCarry && sessionMessageCheckNeeded({ prompt, sender: pendingSender, clientMessageIds: pendingClientMessageIds }, runtime.input.sessionId)
            && !(yield* releaseOlderCarriedMessage(runtime, { prompt, sender: pendingSender, clientMessageIds: pendingClientMessageIds }))) {
            ctx.traceInfo("[decide] an older execution's carried queued message was quarantined; one wake runs in its place");
            yield* processPrompt(runtime, OLDER_CARRY_WAKE_PROMPT, true, requiredTool);
            return true;
        }
        // 1.0.91: a carried session message is rechecked by processPrompt's final release, after its last wait. A follow-up
        // queued behind it is kept apart (lifecycle queueFollowup: pendingSystemPrompt), so a refusal drops only the
        // message's own text and the turn still runs for the follow-up.
        // TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla ReleasePending, KeepWake
        yield* processPrompt(
            runtime,
            prompt,
            isBootstrap,
            requiredTool,
            pendingClientMessageIds,
            cycleOrigin,
            pendingSender,
            pendingAttachments && pendingAttachments.length > 0 ? pendingAttachments : undefined,
        );
        return true;
    }

    // Priority 3: FIFO — next item in arrival order, with prompt batching.
    // 1.0.89 precedence: interactive user input > matching external signal > timer.
    const next = peekNextDispatchFifoItem(runtime);
    const nextIsInteractiveUser = Boolean(
        next && isInteractiveFifoItem(next)
        && !(state.pendingSignalWait?.mode === "any" && next.kind === "prompt"
            && (next.bootstrap === true || promptAuthorClass(next) === "non-person")),
    );
    if (!nextIsInteractiveUser && hasReadySignal(runtime)) {
        const taken = yield* takeReadySignal(runtime);
        if (taken) {
            removeQueuedTimerItemsOfKind(runtime, "signal-timeout|");
            yield* processPrompt(
                runtime,
                taken.prompt,
                true,
                undefined,
                undefined,
                undefined,
                systemSender("signal"),
            );
            return true;
        }
    }
    if (next?.kind === "prompt" && Array.isArray(next.clientMessageIds) && next.clientMessageIds.length > 0) {
        yield* sweepMessagesBeforePromptDispatch(runtime);
        if (state.orchestrationResult !== null || state.pendingShutdown) return true;
    }
    const picked = popNextDispatchFifoItem(runtime);
    // The sweep only appends behind the peeked item, and only queue.ts writes
    // the FIFO, so the item taken is the one peeked; traced if it ever is not.
    if (next && picked && JSON.stringify(picked.item) !== JSON.stringify(next)) {
        ctx.traceWarn(`[decide] the dispatched FIFO item (${picked.item?.kind}) is not the one the pre-dispatch sweep ran for (${next.kind})`);
    }
    if (picked) {
        const item = picked.item;
        switch (item.kind) {
            case "prompt": {
                const ids: string[] = Array.isArray(item.clientMessageIds) ? item.clientMessageIds : [];
                if (promptIdsIntersectCancellation(runtime, ids)) {
                    ctx.traceInfo(`[decide] dropping FIFO prompt cancelled by tombstone (ids=${ids.join(",")})`);
                    yield* dropCancelledPrompt(runtime, ids, "decide-fifo");
                    // Every queued prompt is behind it: it was the first prompt or answer.
                    giveBackDroppedPromptWork(runtime, item, "decide-fifo", queuedFifoItems(runtime));
                    return true;
                }
                // 1.0.91: rechecked again at its release, immediately before its text enters this session's prompt. An item
                // without an admission in the FIFO was carried by an older execution (every arrival without one is
                // refused at this version). TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Take
                if (!(yield* releaseQueuedMessage(runtime, item))) {
                    giveBackDroppedPromptWork(runtime, item, "decide-session-message", queuedFifoItems(runtime));
                    return true;
                }

                // Batch consecutive prompt FIFO items into a single Copilot turn.
                // Multi-writer attribution: note each item's sender (may flip
                // the session to multi-writer), prefix segments with [FROM:]
                // once flipped, and keep a single turn-level sender only when
                // every merged segment came from the same identity.
                const firstSender = noteMessageSender(runtime, item.sender);
                let mergedPrompt = item.carriedSteersWake === true
                    ? String(item.prompt || "")
                    : applySenderAttribution(runtime, firstSender, String(item.prompt || ""));
                const mergedBootstrap = item.bootstrap ?? false;
                let mergedRequiredTool = item.requiredTool;
                const mergedClientMessageIds: string[] = [...ids];
                const mergedAttachments = sanitizePromptAttachmentRefs(item.attachments);
                let turnSender = firstSender;
                let mixedSenders = false;
                // 1.0.82 (R1, R2, R7): scan forward from where the dispatched
                // prompt stood, reading without moving anything. Timer items
                // are stepped over and stay where they are; an answer or any
                // other item kind stops the merge; so do a kickoff next to a
                // person's words and a carried-steers wake. There is no size
                // limit. Only the merged and cancelled prompts are removed.
                const merged = yield* collectMergeablePrompts(runtime, item, picked.before);
                for (const peek of merged) {
                    const peekIds: string[] = Array.isArray(peek.clientMessageIds) ? peek.clientMessageIds : [];
                    const peekSender = noteMessageSender(runtime, peek.sender);
                    if (messageSenderKey(peekSender ?? null) !== messageSenderKey(turnSender ?? null)) {
                        mixedSenders = true;
                    }
                    mergedPrompt = `${mergedPrompt}\n\n${applySenderAttribution(runtime, peekSender, String(peek.prompt || ""))}`;
                    if (!mergedRequiredTool && peek.requiredTool) mergedRequiredTool = peek.requiredTool;
                    for (const id of peekIds) mergedClientMessageIds.push(id);
                    // Merged messages pool their image attachments in arrival
                    // order, bounded by the per-turn cap (overflow is dropped
                    // here deterministically rather than failing the turn).
                    for (const ref of sanitizePromptAttachmentRefs(peek.attachments)) {
                        if (mergedAttachments.length >= ATTACHMENTS_MAX_COUNT) break;
                        mergedAttachments.push(ref);
                    }
                }
                maybeQueueSharedPreamble(runtime);
                // 1.0.89: interactive user prompt resolves wait_for_any (winner="user")
                // or interrupts wait_for_signal (re-arms with original deadline after turn).
                if (state.pendingSignalWait && !state.signalWaitInterrupted) {
                    if (state.pendingSignalWait.mode === "any") {
                        if (!mergedBootstrap && promptAuthorClass(item) !== "non-person") {
                            const raceOutcome = yield* resolveSignalRaceForUser(runtime);
                            removeQueuedTimerItemsOfKind(runtime, "signal-timeout|");
                            if (raceOutcome) {
                                const raceNote = formatSignalRaceUserWinNote(raceOutcome);
                                state.pendingSystemPrompt = state.pendingSystemPrompt
                                    ? `${state.pendingSystemPrompt}\n\n${raceNote}`
                                    : raceNote;
                            }
                        }
                    } else if (state.pendingSignalWait.mode === "signal") {
                        const interruptNote = yield* interruptSignalWait(runtime);
                        if (interruptNote) {
                            state.pendingSystemPrompt = state.pendingSystemPrompt
                                ? `${state.pendingSystemPrompt}\n\n${interruptNote}`
                                : interruptNote;
                        }
                    }
                }
                // Top-level named-agent metadata is translated into the same
                // pending turn field as every other requiredTool. An explicit
                // requirement on the queued prompt still wins.
                mergedRequiredTool ??= state.pendingRequiredTool;
                state.pendingRequiredTool = undefined;
                runtime.intakeStimulus = "message";
                yield* processPrompt(
                    runtime,
                    mergedPrompt,
                    mergedBootstrap,
                    mergedRequiredTool,
                    mergedClientMessageIds.length > 0 ? mergedClientMessageIds : undefined,
                    undefined,
                    mixedSenders ? undefined : turnSender,
                    mergedAttachments.length > 0 ? mergedAttachments : undefined,
                );
                break;
            }
            case "answer":
                yield* processAnswer(runtime, item);
                break;
            case "timer": {
                const kind = timerItemKind(item);
                if (kind) removeQueuedTimerItemsOfKind(runtime, kind);
                // 1.0.82: an idle or input-grace item, or an agent-poll item
                // with no live agent wait, that runs while a live timer is
                // released for it is stale: it would release the worker or arm
                // its own timer in place of the live one. The live timer is
                // armed again after decide.
                if (runtime.releasedForQueuedWork && isStaleWhileReleased(runtime, item)) {
                    ctx.traceInfo(`[decide] a queued ${item.timer.type} item is stale while the ${runtime.releasedForQueuedWork.timer.type} timer is live; dropped it`);
                    break;
                }
                yield* processTimer(runtime, item);
                break;
            }
            case "agents-done":
                queueFollowup(runtime, item.summary);
                break;
            default:
                ctx.traceInfo(`[decide] unknown FIFO item kind: ${item.kind}`);
        }
        return true;
    }

    // Priority 4: buffered child digest — only after user/FIFO work is drained.
    // Session workspaces: not while a workspace retry is pending. A digest is
    // [SYSTEM:] traffic, which a refused turn does not hold, so it would be
    // lost; it runs after the workspace is back.
    if (state.pendingChildDigest?.ready && state.pendingChildDigest.updates.length > 0 && !state.waitingForAgentIds
        && state.activeTimer?.type !== "workspace_retry") {
        yield* processPendingChildDigest(runtime);
        return true;
    }

    // 1.0.83 (design 5.5): with nothing else to dispatch, a ready invocation, or a parked one (not a gate's) that a newly
    // claimed item resumes, starts a turn of its own on the internal system-turn prompt, with the timer note and digest (6.2).
    // Never while a timer is armed: drain releases it first, as for queued work, so the intake's turn takes its note.
    if (!state.activeTimer && (yield* intakeOwnTurn(runtime))) {
        yield* processPrompt(runtime, intakeOwnTurnPrompt(runtime), true);
        return true;
    }

    return false;
}

// ─── pending child digest dispatch (timer-aware) ────────────

import {
    buildPendingChildDigestSystemPrompt,
    clearPendingChildDigest,
} from "./lifecycle.js";



function* processPendingChildDigest(runtime: DurableSessionRuntime): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const digestPrompt = buildPendingChildDigestSystemPrompt(runtime);
    if (!digestPrompt) {
        clearPendingChildDigest(runtime);
        return;
    }

    const digestDecision = shouldWakeParentForChildDigest(
        state.pendingChildDigest!.updates.map((update) => {
            const agent = state.subAgents.find((entry) => entry.sessionId === update.sessionId);
            return {
                update: {
                    kind: update.updateType === "wait"
                        ? "wait"
                        : update.updateType === "failed"
                            ? "error"
                            : update.updateType === "cancelled" || update.updateType === "deleted"
                                ? "cancelled"
                                : update.updateType === "completed"
                                    ? "completed"
                                    : "progress",
                    summary: update.summary || update.content,
                    ...(update.cycleOrigin ? { cyclic: true, childIdle: update.state === "idle" } : {}),
                    ...(update.cycleStatus === "material" || update.cycleStatus === "blocked"
                        ? { material: true }
                        : update.cycleStatus === "quiet"
                            ? { material: false }
                            : {}),
                            ...(update.verdict ? { result: { verdict: update.verdict } } : update.cycleStatus === "blocked" ? { result: { verdict: "blocked" as const } } : {}),
                },
                contract: agent?.contract,
            } as const;
        }),
    );
    if (!digestDecision.wake) {
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.child_update_suppressed",
            data: {
                reason: digestDecision.reason,
                policy: digestDecision.policy,
                classification: digestDecision.classification,
                updateCount: state.pendingChildDigest!.updates.length,
            },
        }]);
        clearPendingChildDigest(runtime);
        return;
    }

    // 1.0.83 (design 5.5): every path below starts the digest's turn; a child update is a message from a session.
    runtime.intakeStimulus = "message";
    if (state.activeTimer?.type === "wait") {
        const now: number = yield ctx.utcNow();
        const remainingMs = Math.max(0, state.activeTimer.deadlineMs - now);
        const remainingSec = Math.round(remainingMs / 1000);
        const elapsedMs = state.activeTimer.originalDurationMs - remainingMs;
        const elapsedSec = Math.round(elapsedMs / 1000);
        const totalSec = Math.round(state.activeTimer.originalDurationMs / 1000);
        state.interruptedWaitTimer = {
            remainingSec,
            reason: state.activeTimer.reason,
            shouldRehydrate: state.activeTimer.shouldRehydrate ?? false,
            waitPlan: state.activeTimer.waitPlan,
            interruptKind: "child",
            ...(timerGate(state.activeTimer) ? { gate: timerGate(state.activeTimer), budget: timerGate(state.activeTimer) === "budget" } : {}),
        };
        state.activeTimer = null;
        clearPendingChildDigest(runtime);
        yield* processPrompt(
            runtime,
            `[SYSTEM: Buffered child updates interrupted your ${totalSec}s timer (reason: "${state.interruptedWaitTimer.reason}"). ` +
                `${elapsedSec}s elapsed, ${remainingSec}s remain. ` +
                `Review the updates and continue your task now. The remaining wait will be resumed automatically after this turn completes.\n\n${digestPrompt}]`,
            true,
        );
        return;
    }

    if (state.activeTimer?.type === "cron") {
        const activeCron = state.cronSchedule;
        const now: number = yield ctx.utcNow();
        const remainingMs = Math.max(0, state.activeTimer.deadlineMs - now);
        state.interruptedCronTimer = {
            remainingMs,
            reason: state.activeTimer.reason,
            originalDurationMs: state.activeTimer.originalDurationMs,
            ...(state.activeTimer.shouldRehydrate ? { shouldRehydrate: true } : {}),
        };
        state.activeTimer = null;
        clearPendingChildDigest(runtime);
        yield* processPrompt(
            runtime,
            `[SYSTEM: This is an internal orchestration wake-up caused by child session updates; the user did not send a new message. ` +
                `Buffered child updates arrived while your recurring schedule was waiting for the next wake-up${activeCron ? ` ("${activeCron.reason}")` : ""}. ` +
                `Review the updates and continue your task now. The recurring cron schedule remains active and will be re-armed automatically after this turn completes.\n\n${digestPrompt}]`,
            true,
        );
        return;
    }

    if (state.activeTimer?.type === "cron_at") {
        const activeCronAt = state.cronAtSchedule;
        const scheduledAt = activeCronAt?.nextFireAtMs ? new Date(activeCronAt.nextFireAtMs).toISOString() : "unknown";
        state.activeTimer = null;
        clearPendingChildDigest(runtime);
        yield* processPrompt(
            runtime,
            `[SYSTEM: This is an internal orchestration wake-up caused by child session updates; the user did not send a new message. ` +
                `Buffered child updates arrived while your wall-clock schedule was waiting for its next fire${activeCronAt ? ` ("${activeCronAt.reason}", scheduled ${scheduledAt})` : ""}. ` +
                `Review the updates and continue your task now. The wall-clock cron schedule remains active and will be re-armed automatically after this turn completes.\n\n${digestPrompt}]`,
            true,
        );
        return;
    }

    if (state.activeTimer?.type === "idle" || state.activeTimer?.type === "signal-timeout") {
        state.activeTimer = null;
    } else if (state.activeTimer?.type === "agent-poll") {
        state.waitingForAgentIds = null;
        state.activeTimer = null;
    }

    clearPendingChildDigest(runtime);
    yield* processPrompt(runtime, `[SYSTEM: ${digestPrompt}]`, true);
}

// Re-export for any external consumers (e.g. legacy compat shims).
export { OrchestrationInput };
