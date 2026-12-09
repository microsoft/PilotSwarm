/**
 * Canvas comments: the pure model of UI core.
 *
 * People comment on parts of a drawn canvas. The comments are rows in the
 * slot's canvas store under `cm/`, read and written only through the comment
 * operations route (`transport.canvasComments`). This module holds what the
 * portal and the terminal need without I/O:
 *
 *   - id generation (thread, reply and batch ids are made by the client)
 *   - the reducer slice `state.canvasComments.bySlotKey[canvasKey(sid, slot)]`
 *   - derived views: thread views, my saved items, open count, rights
 *   - the chat line text `[canvas-comments] {json}` and its parser
 *   - the page-channel state (anchors and counts only, never text)
 *
 * Every merge keeps the newer row revision (`krev`). A removed thread keeps
 * its deletion revision, so an older snapshot cannot revive it.
 */
import { canvasKey, isCanvasSlot } from "./state.js";

export const CANVAS_COMMENTS_PREFIX = "[canvas-comments] ";
export const CANVAS_COMMENT_KEY_PREFIX = "cm/";
const THREAD_KEY_PREFIX = "cm/t/";
const BATCH_KEY_PREFIX = "cm/b/";
const MODE_KEY = "cm/mode";
const ID_RANDOM_CHARS = 4;
const ID_TIME_CHARS = 6;

// ── ids ─────────────────────────────────────────────────────────────────────

function randomBase36(count, random) {
    const values = new Uint8Array(count);
    if (!random && typeof globalThis.crypto?.getRandomValues === "function") globalThis.crypto.getRandomValues(values);
    else for (let i = 0; i < count; i += 1) values[i] = Math.floor((random || Math.random)() * 256);
    let out = "";
    for (const value of values) out += (value % 36).toString(36);
    return out;
}

/**
 * A thread or reply id: 10 base-36 characters, 6 of time (seconds) and 4
 * random. Later ids sort after earlier ones. `random` is for tests.
 */
export function newCanvasCommentId(now = Date.now(), random = null) {
    const seconds = Math.max(0, Math.floor(Number(now) / 1000) || 0);
    const time = seconds.toString(36).padStart(ID_TIME_CHARS, "0").slice(-ID_TIME_CHARS);
    return time + randomBase36(ID_RANDOM_CHARS, random);
}

/** A send batch id: "b-" and 10 characters. Every send attempt gets a new one. */
export function newCanvasCommentBatchId(now = Date.now(), random = null) {
    return `b-${newCanvasCommentId(now, random)}`;
}

/** The thread id a store key "cm/t/<tid>" names, or null. */
export function canvasCommentTidOfKey(key) {
    if (typeof key !== "string" || !key.startsWith(THREAD_KEY_PREFIX)) return null;
    const match = /^[0-9a-z]+/.exec(key.slice(THREAD_KEY_PREFIX.length));
    return match ? match[0] : null;
}

/** Whether a canvas store key belongs to comments (never forwarded to a page). */
export function isCanvasCommentKey(key) {
    return typeof key === "string" && key.startsWith(CANVAS_COMMENT_KEY_PREFIX);
}

/** What a live `cm/` key invalidates: a thread, the mode row or a batch row. */
export function canvasCommentKeyKind(key) {
    if (!isCanvasCommentKey(key)) return null;
    if (key === MODE_KEY) return { kind: "mode" };
    const tid = canvasCommentTidOfKey(key);
    if (tid) return { kind: "thread", tid };
    if (key.startsWith(BATCH_KEY_PREFIX) && key.length > BATCH_KEY_PREFIX.length) return { kind: "batch", batch: key.slice(BATCH_KEY_PREFIX.length) };
    return { kind: "other" };
}

// ── chat line ───────────────────────────────────────────────────────────────

export function isCanvasCommentsContent(content) {
    return typeof content === "string" && content.startsWith(CANVAS_COMMENTS_PREFIX);
}

/**
 * Parse `[canvas-comments] {json}`. The JSON is one object with a numeric
 * `count`. `items` is the item list; a send over 32 KB carries item keys only.
 * Returns `{ slot, batch, count, items }` or null when malformed.
 */
export function parseCanvasCommentsContent(content) {
    if (!isCanvasCommentsContent(content)) return null;
    let parsed;
    try {
        parsed = JSON.parse(content.slice(CANVAS_COMMENTS_PREFIX.length));
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const count = Number.isSafeInteger(parsed.count) && parsed.count >= 0 ? parsed.count : null;
    if (count === null) return null;
    return {
        slot: isCanvasSlot(parsed.slot) ? parsed.slot : null,
        batch: typeof parsed.batch === "string" ? parsed.batch : null,
        count,
        items,
    };
}

/** "1 comment sent", "2 comments sent". */
export function formatCanvasCommentsSent(count) {
    const n = Number(count) || 0;
    return `${n} ${n === 1 ? "comment" : "comments"} sent`;
}

/** The readable body of the collapsed notice: one block per item. */
export function formatCanvasCommentsItems(items) {
    if (!Array.isArray(items)) return "";
    return items.map((item) => {
        if (typeof item === "string") return item;
        if (!item || typeof item !== "object") return "";
        const head = [item.author, item.where].filter((v) => typeof v === "string" && v).join(" · ");
        const quote = typeof item.quote === "string" && item.quote ? `"${item.quote}"` : "";
        const text = typeof item.text === "string" ? item.text : "";
        return [head, quote, text].filter(Boolean).join("\n");
    }).filter(Boolean).join("\n\n");
}

// ── reducer slice ───────────────────────────────────────────────────────────

export function createCanvasCommentsState() {
    return { available: false, bySlotKey: {} };
}

/** One slot's comment state. `removed` maps a deleted tid to its deletion krev. */
export function emptyCanvasCommentSlot() {
    return { threads: {}, mode: null, me: null, batches: {}, loading: false, error: null, removed: {}, touched: {}, seq: 0 };
}

const REMOVED_FOREVER = Number.MAX_SAFE_INTEGER;

function krevOf(value) {
    const n = Number(value?.krev);
    return Number.isFinite(n) ? n : 0;
}

function batchIdOf(value) {
    if (typeof value === "string") return value;
    return typeof value?.batch === "string" && value.batch ? value.batch : null;
}

function isThreadView(value) {
    return Boolean(value && typeof value === "object" && typeof value.tid === "string" && value.tid);
}

/** Whether two views of one thread revision answer the same status and rights for every item. */
function sameItemFlags(a, b) {
    const flags = (item) => `${item?.status}|${item?.canEdit === true}|${item?.canDelete === true}`;
    if (flags(a) !== flags(b)) return false;
    const replies = new Map(replyList(a).map((r) => [r.rid, flags(r)]));
    const other = replyList(b);
    return other.length === replies.size && other.every((r) => replies.get(r.rid) === flags(r));
}

/**
 * Merge one thread view; returns the same entry when nothing changes. A view
 * at the same revision replaces the held one only with `refresh` (a complete
 * list that started after the held view arrived): the thread row did not
 * change, but item status and rights can (a send returned).
 */
function mergeThread(entry, view, { refresh = false } = {}) {
    if (!isThreadView(view)) return entry;
    const removedKrev = entry.removed[view.tid];
    if (removedKrev !== undefined && krevOf(view) <= removedKrev) return entry;
    const existing = entry.threads[view.tid];
    if (existing && krevOf(existing) > krevOf(view)) return entry;
    if (existing && krevOf(existing) === krevOf(view) && (!refresh || sameItemFlags(existing, view))) return entry;
    const seq = entry.seq + 1;
    return {
        ...entry,
        seq,
        threads: { ...entry.threads, [view.tid]: view },
        touched: { ...entry.touched, [view.tid]: seq },
    };
}

function removeThread(entry, tid, krev) {
    if (typeof tid !== "string" || !tid) return entry;
    const n = Number(krev);
    const deletionKrev = Number.isFinite(n) && n > 0 ? n : REMOVED_FOREVER;
    const existing = entry.threads[tid];
    // A removal older than the thread we hold is stale (the row came back
    // under a newer revision, which a tombstone never allows; keep the row).
    if (existing && krevOf(existing) > deletionKrev) return entry;
    if (!existing && (entry.removed[tid] ?? -1) >= deletionKrev) return entry;
    const { [tid]: _gone, ...threads } = entry.threads;
    const { [tid]: _touched, ...touched } = entry.touched;
    return {
        ...entry,
        seq: entry.seq + 1,
        threads,
        touched,
        removed: { ...entry.removed, [tid]: Math.max(entry.removed[tid] ?? 0, deletionKrev) },
    };
}

function mergeMode(entry, mode) {
    if (!mode || typeof mode !== "object") return entry;
    const next = { on: mode.on === true, setRev: Number(mode.setRev) || 0, krev: krevOf(mode) };
    const prev = entry.mode;
    if (prev && prev.krev > next.krev) return entry;
    if (prev && prev.krev === next.krev && prev.on === next.on && prev.setRev === next.setRev) return entry;
    return { ...entry, mode: next };
}

/** A batch's status moves one way: claimed, then queued, then returned or delivered. */
const BATCH_STATUS_RANK = { claimed: 0, queued: 1, returned: 2, delivered: 2 };

function batchRank(batch) {
    return BATCH_STATUS_RANK[batch?.status] ?? -1;
}

/** The newer of two answers for one batch: a lower status is an older answer and never replaces a higher one. */
function newerBatch(existing, incoming) {
    return existing && batchRank(existing) > batchRank(incoming) ? existing : incoming;
}

function mergeBatch(entry, batch) {
    const id = batchIdOf(batch);
    if (!id || typeof batch !== "object") return entry;
    const next = newerBatch(entry.batches[id], batch);
    if (next === entry.batches[id]) return entry;
    return { ...entry, batches: { ...entry.batches, [id]: next } };
}

function removeBatch(entry, id) {
    if (!id || !entry.batches[id]) return entry;
    const { [id]: _gone, ...batches } = entry.batches;
    return { ...entry, batches };
}

function applyLoaded(entry, action) {
    if (action.status === "loading") return entry.loading && entry.error === null ? entry : { ...entry, loading: true, error: null };
    if (action.status === "error") {
        return { ...entry, loading: false, error: typeof action.error === "string" && action.error ? action.error : "Comments could not be loaded." };
    }
    let next = { ...entry, loading: false, error: null };
    const threads = Array.isArray(action.threads) ? action.threads.filter(isThreadView) : [];
    const since = Number.isFinite(Number(action.sinceSeq)) ? Number(action.sinceSeq) : Infinity;
    if (action.replace === true) {
        // A complete list: drop what it does not name, unless a live update
        // brought it in after the list started (sinceSeq).
        const named = new Set(threads.map((t) => t.tid));
        const kept = {};
        const touched = {};
        for (const [tid, view] of Object.entries(next.threads)) {
            if (named.has(tid) || (next.touched[tid] || 0) > since) {
                kept[tid] = view;
                touched[tid] = next.touched[tid] || 0;
            }
        }
        next = { ...next, threads: kept, touched };
    }
    for (const view of threads) {
        // A complete list started after this thread's last update: its view is at least as new, also for item status.
        const refresh = action.replace === true && (next.touched[view.tid] || 0) <= since;
        next = mergeThread(next, view, { refresh });
    }
    if (action.mode) next = mergeMode(next, action.mode);
    if (action.me && typeof action.me === "object") next = { ...next, me: action.me };
    if (Array.isArray(action.batches)) {
        // A complete list replaces the batch set, but a batch it names keeps a higher status that an answer
        // brought in after the list started.
        if (action.replace === true) {
            const batches = {};
            for (const batch of action.batches) {
                const id = batchIdOf(batch);
                if (id && typeof batch === "object") batches[id] = newerBatch(entry.batches[id], batch);
            }
            next = { ...next, batches };
        } else {
            for (const batch of action.batches) next = mergeBatch(next, batch);
        }
    }
    return next;
}

/**
 * The `canvasComments` slice reducer. Actions: `canvasComments/available`,
 * `canvasComments/loaded` (with `status: "loading" | "error"` for the load
 * state), `canvasComments/threadUpdated`, `canvasComments/threadRemoved`,
 * `canvasComments/modeUpdated`, `canvasComments/batchUpdated`.
 */
export function reduceCanvasComments(slice = createCanvasCommentsState(), action) {
    if (action?.type === "canvasComments/available") {
        const available = action.available === true;
        return slice.available === available ? slice : { ...slice, available };
    }
    const sessionId = String(action?.sessionId || "").trim();
    if (!sessionId || !isCanvasSlot(Number(action?.slot))) return slice;
    const key = canvasKey(sessionId, Number(action.slot));
    const entry = slice.bySlotKey[key] || emptyCanvasCommentSlot();
    let next = entry;
    switch (action.type) {
        case "canvasComments/loaded":
            next = applyLoaded(entry, action);
            break;
        case "canvasComments/threadUpdated":
            next = mergeThread(entry, action.thread);
            break;
        case "canvasComments/threadRemoved":
            next = removeThread(entry, action.tid, action.krev);
            break;
        case "canvasComments/modeUpdated":
            next = mergeMode(entry, action.mode);
            break;
        case "canvasComments/batchUpdated":
            next = action.removed === true
                ? removeBatch(entry, batchIdOf(action.batchId ?? action.batch))
                : mergeBatch(entry, action.batch);
            break;
        default:
            return slice;
    }
    if (next === entry && slice.bySlotKey[key]) return slice;
    return { ...slice, bySlotKey: { ...slice.bySlotKey, [key]: next } };
}

// ── derived views ───────────────────────────────────────────────────────────

function replyList(thread) {
    return Array.isArray(thread?.replies) ? thread.replies.filter((r) => r && typeof r === "object") : [];
}

function threadOrder(a, b) {
    const at = String(a.createdAt || "");
    const bt = String(b.createdAt || "");
    if (at !== bt) return at < bt ? -1 : 1;
    return a.tid < b.tid ? -1 : a.tid > b.tid ? 1 : 0;
}

/**
 * The slot's threads for display, oldest first. Each view adds `count`
 * (thread plus replies), `open`, the effective anchor and revision (an agent
 * re-anchor wins), and `cleared` (it saw a revision before the last clear).
 */
export function canvasCommentThreadViews(entry, { clearedRev = 0 } = {}) {
    if (!entry?.threads) return [];
    const cleared = Number(clearedRev) || 0;
    const batches = entry.batches || null;
    // Status and the author's rights follow the slot's batches, so a batch change shows at once, whatever the thread
    // revision. An item one of my batches names is mine (only the author sends an item).
    const ownStatus = (item, key) => {
        const status = canvasCommentItemStatus(item, { key, batches });
        const mine = batchesName(batches, key);
        return {
            status,
            canEdit: status === "saved" && (item.canEdit === true || mine),
            mine,
        };
    };
    return Object.values(entry.threads).filter(isThreadView).sort(threadOrder).map((thread) => {
        const replies = replyList(thread).map((reply) => {
            const own = ownStatus(reply, canvasCommentItemKey(thread.tid, reply.rid));
            return { ...reply, status: own.status, canEdit: own.canEdit, canDelete: own.status === "saved" && (reply.canDelete === true || own.mine) };
        });
        const root = ownStatus(thread, canvasCommentItemKey(thread.tid));
        const override = thread.override && typeof thread.override === "object" ? thread.override : null;
        const effectiveRev = override && Number.isFinite(Number(override.rev)) ? Number(override.rev) : Number(thread.rev) || 0;
        return {
            ...thread,
            status: root.status,
            canEdit: root.canEdit,
            replies,
            count: 1 + replies.length,
            open: thread.resolved !== true,
            effectiveAnchor: override?.anchor ?? thread.anchor ?? null,
            effectiveRev,
            cleared: cleared > 0 && effectiveRev < cleared,
        };
    });
}

export function canvasCommentOpenCount(entry) {
    if (!entry?.threads) return 0;
    let n = 0;
    for (const thread of Object.values(entry.threads)) if (isThreadView(thread) && thread.resolved !== true) n += 1;
    return n;
}

const ITEM_STATUSES = new Set(["saved", "queued", "sent"]);

function batchesName(batches, key) {
    if (!key || !batches) return false;
    for (const batch of Object.values(batches)) if (Array.isArray(batch?.items) && batch.items.includes(key)) return true;
    return false;
}

/**
 * An item's status: "sent" when `sent` is 1. Otherwise the batches this tab
 * knows decide (`key`: the batch item key, "<tid>" or "<tid>/<rid>"):
 * "queued" while an open batch (claimed or queued) holds the item, "saved"
 * when only settled batches (returned or delivered) name it. The thread
 * revision does not change when a batch settles, so a batch decides at once.
 * Only for an item no known batch names (another person's send) does the
 * server's `status` decide; without one it is "saved". Queued items show
 * like queued chat messages.
 */
export function canvasCommentItemStatus(item, { key = null, batches = null } = {}) {
    if (item?.sent === 1) return "sent";
    if (key && batches) {
        let named = false;
        for (const batch of Object.values(batches)) {
            if (!Array.isArray(batch?.items) || !batch.items.includes(key)) continue;
            if (isCanvasCommentBatchOpen(batch)) return "queued";
            named = true;
        }
        if (named) return "saved";
    }
    if (ITEM_STATUSES.has(item?.status)) return item.status;
    return "saved";
}

/**
 * What "Send again" means for a batch, from the server's status only:
 * a stale `claimed` batch is sent again with the SAME id; a `returned`
 * batch is a new send with a new id; a `delivered` batch with items edited
 * after the send is a new send of those items. Anything else offers no action.
 */
export function canvasCommentBatchAction(batch) {
    if (batch?.status === "claimed" && batch.stale === true) return "send-again-same";
    if (batch?.status === "returned") return "send-again-new";
    if (batch?.status === "delivered" && canvasCommentBatchEdited(batch).length > 0) return "send-again-edited";
    return null;
}

/** The items of a delivered batch that were edited after the send and stayed saved (`edited`, item keys). */
export function canvasCommentBatchEdited(batch) {
    return Array.isArray(batch?.edited) ? batch.edited.filter((key) => typeof key === "string" && key) : [];
}

/** Whether a batch can still be changed by a queue event (reconcile targets). */
export function isCanvasCommentBatchOpen(batch) {
    return batch?.status === "claimed" || batch?.status === "queued";
}

/** A batch item key: "<tid>" for a thread's root comment, "<tid>/<rid>" for a reply. */
export function canvasCommentItemKey(tid, rid = null) {
    return rid ? `${tid}/${rid}` : tid;
}

/** A batch's item keys as send items. */
export function canvasCommentBatchItems(batch) {
    const items = [];
    for (const key of Array.isArray(batch?.items) ? batch.items : []) {
        if (typeof key !== "string") continue;
        const [tid, rid, extra] = key.split("/");
        if (!tid || extra !== undefined || rid === "") continue;
        items.push({ tid, rid: rid ?? null });
    }
    return items;
}

/**
 * My saved items, in display order: saved items the server lets me edit.
 * Only the author may edit a saved item, so `canEdit` marks mine.
 */
export function myCanvasCommentSavedItems(entry) {
    const items = [];
    for (const thread of canvasCommentThreadViews(entry)) {
        if (thread.status === "saved" && thread.canEdit === true) items.push({ tid: thread.tid, rid: null });
        for (const reply of thread.replies) {
            if (reply.status === "saved" && reply.canEdit === true && typeof reply.rid === "string") items.push({ tid: thread.tid, rid: reply.rid });
        }
    }
    return items;
}

/** The most items one send carries; the server refuses more. */
export const CANVAS_COMMENT_SEND_MAX = 300;

/** My saved items in send order: oldest first by creation time, then display order. */
export function myCanvasCommentSendOrder(entry) {
    const items = [];
    for (const thread of canvasCommentThreadViews(entry)) {
        if (thread.status === "saved" && thread.canEdit === true) items.push({ tid: thread.tid, rid: null, at: String(thread.createdAt || "") });
        for (const reply of thread.replies) {
            if (reply.status === "saved" && reply.canEdit === true && typeof reply.rid === "string") {
                items.push({ tid: thread.tid, rid: reply.rid, at: String(reply.createdAt || "") });
            }
        }
    }
    return items
        .map((item, n) => ({ ...item, n }))
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.n - b.n))
        .map(({ tid, rid }) => ({ tid, rid }));
}

/**
 * Effective rights. `canComment` comes from the server's `me`; per-item edit
 * and delete come from the item's own `canEdit` / `canDelete`. Without `me`,
 * or without the feature advert (`available: false`), there are no rights.
 */
export function canvasCommentRights(entry, { available = true } = {}) {
    const canComment = available === true && entry?.me?.canComment === true;
    const itemOf = (thread, reply) => (reply ? reply : thread);
    return {
        canComment,
        canToggleMode: canComment,
        canResolve: canComment,
        canSend: canComment && myCanvasCommentSavedItems(entry).length > 0,
        // Queued and sent items are never edited, whatever the flag says.
        canEditItem: (thread, reply = null) => canComment && itemOf(thread, reply)?.canEdit === true
            && canvasCommentItemStatus(itemOf(thread, reply)) === "saved",
        canDeleteItem: (thread, reply = null) => available === true && itemOf(thread, reply)?.canDelete === true,
    };
}

/**
 * The `canvas-comments-state` message for the page. Anchors, quotes,
 * overrides, counts, open state and revisions only: never comment text,
 * replies, authors, batch ids or drafts.
 */
export function canvasCommentPageState(entry, { gen = 0, docRev = 0, clearedRev = 0, available = true } = {}) {
    const threads = canvasCommentThreadViews(entry, { clearedRev }).map((thread) => ({
        tid: thread.tid,
        anchor: thread.anchor ?? null,
        quote: typeof thread.quote === "string" ? thread.quote : "",
        rev: Number(thread.rev) || 0,
        override: thread.override && typeof thread.override === "object"
            ? { anchor: thread.override.anchor ?? null, rev: Number(thread.override.rev) || 0 }
            : null,
        count: thread.count,
        open: thread.open,
    }));
    return {
        gen,
        docRev: Number(docRev) || 0,
        on: entry?.mode?.on === true,
        canWrite: canvasCommentRights(entry, { available }).canComment,
        clearedRev: Number(clearedRev) || 0,
        threads,
    };
}

/** Whether the server advertised canvas comments. Fails closed. */
export function selectCanvasCommentsAvailable(state) {
    return state?.canvasComments?.available === true;
}

/** The raw slot entry, or null. */
export function selectCanvasCommentSlot(state, sessionId, slot) {
    if (!sessionId || !isCanvasSlot(Number(slot))) return null;
    return state?.canvasComments?.bySlotKey?.[canvasKey(sessionId, Number(slot))] || null;
}

const selectCache = new WeakMap();

/**
 * One slot's comments for a host: thread views, open count, my saved items,
 * rights, mode, batches and load state. Without the feature advert,
 * `available` is false and every right is off. Memoized per slot entry.
 */
export function selectCanvasComments(state, sessionId, slot) {
    const available = selectCanvasCommentsAvailable(state);
    const entry = selectCanvasCommentSlot(state, sessionId, slot);
    const canvasEntry = sessionId && isCanvasSlot(Number(slot)) ? state?.canvas?.bySessionId?.[canvasKey(sessionId, Number(slot))] : null;
    const clearedRev = Number(canvasEntry?.clearedRev) || 0;
    const cacheKey = entry || state?.canvasComments || selectCache;
    const cached = selectCache.get(cacheKey);
    if (cached && cached.available === available && cached.clearedRev === clearedRev
        && cached.sessionId === sessionId && cached.slot === slot) return cached.view;
    const view = {
        available,
        sessionId: sessionId || null,
        slot: Number(slot) || 1,
        threads: canvasCommentThreadViews(entry, { clearedRev }),
        openCount: canvasCommentOpenCount(entry),
        mySaved: available ? myCanvasCommentSavedItems(entry) : [],
        rights: canvasCommentRights(entry, { available }),
        mode: entry?.mode || null,
        batches: Object.values(entry?.batches || {}),
        loading: entry?.loading === true,
        error: entry?.error || null,
        loaded: Boolean(entry),
        clearedRev,
    };
    selectCache.set(cacheKey, { available, clearedRev, sessionId, slot, view });
    return view;
}
