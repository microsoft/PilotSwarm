/**
 * Canvas comment operations: the one server path that reads and writes canvas comment rows (`cm/` in the canvas
 * KV store). People call it through the comment route; the agent calls it through the `canvas_comment` tool. The
 * generic canvas KV doors refuse `cm/` (canvas-kv.ts).
 *
 * Rows of one canvas slot:
 *
 *   cm/mode          { on, setRev }                  the shared comment mode toggle
 *   cm/t/<tid>       ThreadRow                        one thread: the root comment and its replies
 *   cm/b/<batch>     BatchRow                         one send to the agent; the commit point of the send
 *
 * Every row carries the envelope marker `src: "cm"`. A `cm/` row without it (written by an app before comments
 * existed) is treated as absent: it is never listed and never read as a comment. When an operation must write such a
 * key (`cm/mode`), it overwrites it at its current revision.
 *
 * Writes are compare-and-set on the row revision (`krev`). The send protocol is claim (batch row `claimed`),
 * enqueue (one `[canvas-comments]` user message with the server-owned queue id `cm:<slot>:<batch>`), queue
 * (`claimed` -> `queued`).
 * The outcome comes from one session event: `user.message` delivers (the items get `sent: 1`, one write per
 * thread, then the batch row is deleted); `session.fifo_overflow` or `pending_messages.cancelled` returns the
 * items. Thread rows never change during a send.
 */

import { createHash, randomBytes } from "node:crypto";
import {
    CANVAS_COMMENT_PREFIX, CANVAS_KV_LIST_PAGE, CanvasKvError, principalBy, resolveCanvasKvViewer, validateCanvasKvSlot,
    writeCanvasCommentRow,
    type CanvasKvBy, type CanvasKvPrincipal, type CanvasKvStore, type CanvasKvWriteResult,
} from "./canvas-kv.js";
import type { CanvasCommentSettings, SessionEvent } from "./cms.js";
import { eventSlot, latestCanvasEventData } from "./canvas-support.js";
import { CANVAS_EVENT_WINDOW, CANVAS_SLOT_ERROR } from "../api/src/canvas-slots.js";

// ─── Limits ──────────────────────────────────────────────────────

export const CANVAS_COMMENTS_MESSAGE_PREFIX = "[canvas-comments] ";
export const CANVAS_COMMENT_TEXT_MAX = 4000;
export const CANVAS_COMMENT_QUOTE_MAX = 1000;
export const CANVAS_COMMENT_ANCHOR_MAX_BYTES = 8 * 1024;
export const CANVAS_COMMENT_REPLIES_MAX = 50;
export const CANVAS_COMMENT_SEND_MAX_ITEMS = 300;
export const CANVAS_COMMENT_LIVE_BATCHES_MAX = 50;
/** The final queued record (prompt, ids and sender) in UTF-8 bytes. Over it, the message carries references. */
export const CANVAS_COMMENT_MESSAGE_MAX_BYTES = 32 * 1024;
/** A `claimed` batch older than this is shown as "Not confirmed" and may be sent again with the same id. */
export const CANVAS_COMMENT_BATCH_STALE_MS = 2 * 60 * 1000;
/** The list scan reads events in pages of this size, at most CANVAS_COMMENT_SCAN_MAX_PAGES pages. */
export const CANVAS_COMMENT_SCAN_PAGE = 200;
export const CANVAS_COMMENT_SCAN_MAX_PAGES = 10;
/** The list scan never moves its cursor over an event younger than this: a later commit may fill a lower seq. */
export const CANVAS_COMMENT_SCAN_SAFETY_MS = 60 * 1000;
/** A settled (`delivered` or `returned`) batch row is a receipt; its author's list drops it after this long. */
export const CANVAS_COMMENT_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The client message id prefix of comment sends. Every public send path refuses it (pilotswarm-sdk/api
 * reservedClientMessageId), so only a comment send carries one.
 */
export const CANVAS_COMMENT_QUEUE_ID_PREFIX = "cm:";

/** The queue id of a send: owned by the server and scoped to the slot, so a client batch id names one send only. */
export function canvasCommentQueueId(slot: number, batch: string): string {
    return `${CANVAS_COMMENT_QUEUE_ID_PREFIX}${slot}:${batch}`;
}
const RETRIES = 3;
/** The most deleted reply ids a thread remembers. */
const DELETED_RIDS_MAX = 50;
const MODE_KEY = "cm/mode";
const THREAD_PREFIX = "cm/t/";
const BATCH_PREFIX = "cm/b/";
const ID_RE = /^[0-9a-z]{10}$/;
const BATCH_RE = /^b-[0-9a-z]{10}$/;
const OUTCOME_EVENTS = ["user.message", "session.fifo_overflow", "pending_messages.cancelled"];
const TABLE_TAGS = new Set(["tr", "td", "th"]);

// ─── Shapes ──────────────────────────────────────────────────────

export type Person = { kind: "user" | "agent"; id: string; label: string | null };

export type CommentTarget = {
    tag: string;
    id?: string;
    /** The nearest ancestor with an id and the path from it; id "" when no ancestor has one (path from the root). */
    scope?: { id: string; path: string };
    part?: { svg: string; name: string };
    /** Supporting evidence for an anonymous part: its role, an aria-label unique in its scope, and its sorted class names. */
    role?: string;
    label?: string;
    classes?: string;
    text: string;
    hash: string;
    same?: { count: number; index: number; prev: string; next: string };
    table?: { key: string; cells: string[]; header?: string[]; col?: number; [k: string]: unknown };
};

export type Anchor =
    | { kind: "canvas" }
    | { kind: "part"; target: CommentTarget }
    | {
        kind: "text"; start: { target: CommentTarget; offset: number }; end: { target: CommentTarget; offset: number }; prefix: string; suffix: string;
        /** The SHA-256 of the whole normalized selected text (the quote keeps at most 1,000 characters). */
        qhash?: string;
    };

/** What the agent sends to re-anchor: a part named by `id`, an svg `part`, or table evidence, and an optional quote. */
export type ShortTarget = { tag: string; id?: string; part?: { svg: string; name: string }; table?: { key: string; cells: string[]; col?: number } };
export type ShortAnchor =
    | { kind: "canvas" }
    | { kind: "part"; target: ShortTarget }
    | { kind: "text"; quote: string; target: ShortTarget };

export type Reply = { rid: string; author: Person; createdAt: string; rev: number; text: string; sent: 0 | 1 };

export type ThreadRow = {
    v: 1;
    anchor: Anchor;
    quote: string;
    rev: number;
    createdAt: string;
    author: Person;
    text: string;
    sent: 0 | 1;
    replies: Reply[];
    resolved: boolean;
    override?: { anchor: ShortAnchor; rev: number; by: Person };
    /** Ids of deleted replies, newest last, so a reply id is never used twice. */
    deletedRids?: string[];
};

export type ItemStatus = "saved" | "queued" | "sent";
export type ReplyView = Reply & { status: ItemStatus; canEdit: boolean; canDelete: boolean };
export type ThreadView = Omit<ThreadRow, "replies"> & {
    tid: string; krev: number; status: ItemStatus; canEdit: boolean; canDelete: boolean; replies: ReplyView[];
};

export type BatchRow = {
    v: 1;
    author: Person;
    createdAt: string;
    /**
     * `"<tid>/<rid or ->@<krev>#<hash>"`: the item, the thread row revision it was claimed at, and the first 8 hex
     * characters of the SHA-256 of the item text it sent. 300 items with 7-digit revisions are about 14 KB of the
     * 16 KB control row cap.
     */
    items: string[];
    status: "claimed" | "queued" | "returned" | "delivered";
    /** When the outcome was settled (delivered or returned). */
    settledAt?: string;
    /** Items that were not marked sent at delivery, because they were deleted or edited after the send (at most 20). */
    notes?: string[];
    /**
     * At delivery: the indexes in `items` of the items edited after the send, which stayed saved. Indexes keep the
     * largest receipt (300 items, all edited) under the 16 KB control row cap.
     */
    edited?: number[];
    /** The sequence of the user.message that delivered it, while its thread writes are not all done. */
    deliveredSeq?: number;
    /** The last session event sequence before the enqueue. */
    afterSeq: number;
    /** The last event sequence that a list scan has read. */
    scanSeq: number;
};

export type BatchView = {
    batch: string;
    createdAt: string;
    /** `"<tid>"` for a root comment, `"<tid>/<rid>"` for a reply. */
    items: string[];
    status: "claimed" | "queued" | "returned" | "delivered";
    stale: boolean;
    /** Delivered only: the items (keys as in `items`) edited after the send. They stayed saved and were not sent. */
    edited: string[];
};

export type CommentRequest =
    | { op: "list"; slot: number; after?: string; batch?: string; limit?: number }
    | { op: "get"; slot: number; tid: string }
    | { op: "create"; slot: number; tid: string; anchor: Anchor; quote: string; rev: number; text: string; send?: { batch: string } }
    | { op: "reply"; slot: number; tid: string; rid?: string; rev?: number; text: string; send?: { batch: string } }
    | { op: "edit"; slot: number; tid: string; rid?: string; text: string; expectRev: number }
    | { op: "delete"; slot: number; tid: string; rid?: string; expectRev: number }
    | { op: "resolve"; slot: number; tid: string; resolved: boolean }
    | { op: "mode"; slot: number; on: boolean; rev: number; expectRev: number }
    | { op: "send"; slot: number; batch: string; items: Array<{ tid: string; rid: string | null }> }
    | { op: "reconcile"; slot: number; batch: string; seq: number }
    | { op: "reanchor"; slot: number; tid: string; anchor: ShortAnchor; rev: number };

export type CommentErrorCode = "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "INVALID_REQUEST" | "QUOTA" | "TOO_LARGE" | "OPTED_OUT";

export type CommentResult =
    | {
        ok: true; thread?: ThreadView; threads?: ThreadView[]; nextAfter?: string | null;
        mode?: { on: boolean; setRev: number; krev: number }; me?: { canComment: boolean };
        batches?: BatchView[]; batch?: BatchView; krev?: number;
    }
    | { ok: false; code: CommentErrorCode; error: string; changed?: string[]; krev?: number; thread?: ThreadView };

/** The store calls comment operations need: the canvas KV store, the session events and the canvas record. */
export interface CanvasCommentStore extends CanvasKvStore {
    getSessionEvents(sessionId: string, afterSeq?: number, limit?: number, eventTypes?: string[]): Promise<SessionEvent[]>;
    getSessionEventsBefore(sessionId: string, beforeSeq: number, limit?: number, eventTypes?: string[]): Promise<SessionEvent[]>;
    getCanvasCommentSettings?(sessionId: string, slot: number): Promise<CanvasCommentSettings | null>;
    setCanvasCommentSettings?(sessionId: string, slot: number, settings: { rev: number; comments: boolean; clearedRev: number }): Promise<void>;
}

export interface CanvasCommentDeps {
    store: CanvasCommentStore;
    sessionId: string;
    /** Enqueue one user message on the session (the send step 2). Without it, `send` is refused. */
    enqueue?: (prompt: string, options: { clientMessageIds: string[] }) => Promise<void>;
    /** The sender the queue stores with the message; part of the measured record. */
    sender?: unknown;
    /** True for an agent in a Workflow agent step's subtree: no comment rights, no comment rows. */
    agentStep?: boolean;
    /** Runs synchronously right before each store write; a throw stops the operation (a turn's fence). */
    beforeWrite?: (step: string) => void;
    /** The clock, in epoch milliseconds. */
    now?: () => number;
    /** Test seams: run at the named point of a send. A throw stops the send there, as a stopped server does. */
    hooks?: {
        beforeClaim?: () => void | Promise<void>;
        afterClaim?: () => void | Promise<void>;
        afterEnqueue?: () => void | Promise<void>;
    };
}

// ─── Small helpers ───────────────────────────────────────────────

type Fail = Extract<CommentResult, { ok: false }>;
const fail = (code: CommentErrorCode, error: string, extra: Partial<Fail> = {}): Fail => ({ ok: false, code, error, ...extra });
const invalid = (error: string): Fail => fail("INVALID_REQUEST", error);
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v: unknown, min = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const samePerson = (a: Person | undefined | null, b: Person | undefined | null): boolean =>
    Boolean(a && b && a.kind === b.kind && a.id === b.id);

function unknownKeys(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) return key;
    return null;
}

const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";
/** A thread or reply id: 6 base-36 characters of time (seconds) and 4 random. */
export function newCanvasCommentId(nowMs: number = Date.now()): string {
    const time = Math.max(0, Math.floor(nowMs / 1000)).toString(36).padStart(6, "0").slice(-6);
    const bytes = randomBytes(4);
    let rand = "";
    for (const b of bytes) rand += ID_CHARS[b % 36];
    return time + rand;
}

function itemKey(tid: string, rid: string | null): string {
    return rid ? `${tid}/${rid}` : tid;
}

function parseBatchItem(raw: string): { tid: string; rid: string | null; krev: number; hash: string | null } | null {
    const m = /^([0-9a-z]{10})\/([0-9a-z]{10}|-)@(\d+)(?:#([0-9a-f]{8}))?$/.exec(String(raw));
    return m ? { tid: m[1], rid: m[2] === "-" ? null : m[2], krev: Number(m[3]), hash: m[4] ?? null } : null;
}

/** The text hash a batch records per item: the first 8 hex characters of the SHA-256 of the text. */
function textHash(text: unknown): string {
    return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 8);
}

function batchItemRef(tid: string, rid: string | null, krev: number, text: unknown): string {
    return `${tid}/${rid ?? "-"}@${krev}#${textHash(text)}`;
}

// ─── Validation ──────────────────────────────────────────────────

function checkText(text: unknown): string | null {
    if (typeof text !== "string" || !text.trim()) return "text is required";
    if (text.length > CANVAS_COMMENT_TEXT_MAX) return `text is at most ${CANVAS_COMMENT_TEXT_MAX} characters`;
    return null;
}

function checkStrings(v: unknown, max: number): boolean {
    return Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === "string" && x.length <= max);
}

function checkTarget(t: unknown): string | null {
    if (!isPlainObject(t)) return "target must be an object";
    const extra = unknownKeys(t, ["tag", "id", "scope", "part", "role", "label", "classes", "text", "hash", "same", "table"]);
    if (extra) return `target has an unknown field ${extra}`;
    if (typeof t.tag !== "string" || !t.tag || t.tag.length > 32) return "target.tag is required";
    if (t.id !== undefined && (typeof t.id !== "string" || t.id.length > 200)) return "target.id must be a string";
    if (t.scope !== undefined && (!isPlainObject(t.scope) || unknownKeys(t.scope, ["id", "path"]) || typeof t.scope.id !== "string" || typeof t.scope.path !== "string")) return "target.scope must be { id, path }";
    if (t.part !== undefined && (!isPlainObject(t.part) || unknownKeys(t.part, ["svg", "name"]) || typeof t.part.svg !== "string" || typeof t.part.name !== "string")) return "target.part must be { svg, name }";
    if (t.role !== undefined && (typeof t.role !== "string" || t.role.length > 64)) return "target.role must be a string of at most 64 characters";
    if (t.label !== undefined && (typeof t.label !== "string" || t.label.length > 500)) return "target.label must be a string of at most 500 characters";
    if (t.classes !== undefined && (typeof t.classes !== "string" || t.classes.length > 512)) return "target.classes must be a string of at most 512 characters";
    if (typeof t.text !== "string") return "target.text is required";
    if (typeof t.hash !== "string" || !t.hash || t.hash.length > 128) return "target.hash is required";
    if (t.same !== undefined) {
        const s = t.same;
        if (!isPlainObject(s) || unknownKeys(s, ["count", "index", "prev", "next"]) || !isInt(s.count) || !isInt(s.index, -1) || typeof s.prev !== "string" || typeof s.next !== "string") {
            return "target.same must be { count, index, prev, next }";
        }
    }
    if (t.table !== undefined) {
        const tb = t.table;
        if (!isPlainObject(tb) || unknownKeys(tb, ["key", "cells", "header", "col"]) || typeof tb.key !== "string" || !checkStrings(tb.cells, 4000)) return "target.table must be { key, cells, header?, col? }";
        if (tb.header !== undefined && !checkStrings(tb.header, 4000)) return "target.table.header must be a list of strings";
        if (tb.col !== undefined && !isInt(tb.col)) return "target.table.col must be a cell index";
    }
    return null;
}

function checkPoint(p: unknown): string | null {
    if (!isPlainObject(p)) return "a text anchor needs start and end";
    const extra = unknownKeys(p, ["target", "offset"]);
    if (extra) return `a text anchor point has an unknown field ${extra}`;
    if (!isInt(p.offset)) return "a text anchor point needs an offset";
    return checkTarget(p.target);
}

export function validateCanvasCommentAnchor(anchor: unknown): string | null {
    if (!isPlainObject(anchor)) return "anchor must be an object";
    let bad: string | null;
    switch (anchor.kind) {
        case "canvas":
            bad = unknownKeys(anchor, ["kind"]) ? "a canvas anchor has only kind" : null;
            break;
        case "part":
            bad = unknownKeys(anchor, ["kind", "target"]) ? "a part anchor has kind and target" : checkTarget(anchor.target);
            break;
        case "text":
            bad = unknownKeys(anchor, ["kind", "start", "end", "prefix", "suffix", "qhash"])
                ? "a text anchor has kind, start, end, prefix, suffix and qhash"
                : checkPoint(anchor.start) ?? checkPoint(anchor.end)
                    ?? (typeof anchor.prefix === "string" && typeof anchor.suffix === "string" ? null : "a text anchor needs prefix and suffix")
                    ?? (anchor.qhash === undefined || (typeof anchor.qhash === "string" && anchor.qhash.length > 0 && anchor.qhash.length <= 128)
                        ? null : "a text anchor qhash must be a hash string");
            break;
        default:
            return "anchor.kind must be canvas, part or text";
    }
    if (bad) return bad;
    if (utf8Bytes(JSON.stringify(anchor)) > CANVAS_COMMENT_ANCHOR_MAX_BYTES) return `anchor is over ${CANVAS_COMMENT_ANCHOR_MAX_BYTES} bytes`;
    return null;
}

export function validateCanvasCommentShortAnchor(anchor: unknown): string | null {
    if (!isPlainObject(anchor)) return "anchor must be an object";
    if (anchor.kind === "canvas") return unknownKeys(anchor, ["kind"]) ? "a canvas anchor has only kind" : null;
    if (anchor.kind !== "part" && anchor.kind !== "text") return "anchor.kind must be canvas, part or text";
    const extra = unknownKeys(anchor, anchor.kind === "text" ? ["kind", "quote", "target"] : ["kind", "target"]);
    if (extra) return `anchor has an unknown field ${extra}`;
    if (anchor.kind === "text" && (typeof anchor.quote !== "string" || !anchor.quote.trim() || anchor.quote.length > CANVAS_COMMENT_QUOTE_MAX)) {
        return `a text anchor needs a quote of 1 to ${CANVAS_COMMENT_QUOTE_MAX} characters that occurs once in the part`;
    }
    const t = anchor.target;
    if (!isPlainObject(t)) return "anchor.target is required";
    const tExtra = unknownKeys(t, ["tag", "id", "part", "table"]);
    if (tExtra) return `anchor.target has an unknown field ${tExtra}; name the part by id, part or table evidence only`;
    if (typeof t.tag !== "string" || !t.tag || t.tag.length > 32) return "anchor.target.tag is required";
    if (t.id !== undefined && (typeof t.id !== "string" || !t.id || t.id.length > 200)) return "anchor.target.id must be a non-empty string";
    if (t.part !== undefined && (!isPlainObject(t.part) || unknownKeys(t.part, ["svg", "name"]) || typeof t.part.svg !== "string" || typeof t.part.name !== "string" || !t.part.name)) {
        return "anchor.target.part must be { svg, name }";
    }
    const isTable = TABLE_TAGS.has(t.tag);
    if (t.table !== undefined) {
        const tb = t.table;
        if (!isPlainObject(tb) || unknownKeys(tb, ["key", "cells", "col"]) || typeof tb.key !== "string" || !tb.key || !checkStrings(tb.cells, 4000) || (tb.cells as string[]).length === 0) {
            return "anchor.target.table must be { key, cells, col? } with every cell of the row";
        }
        if (tb.col !== undefined && (!isInt(tb.col) || (tb.col as number) >= (tb.cells as string[]).length)) return "anchor.target.table.col must index a cell of the row";
    }
    if (isTable) {
        const tb = t.table as Record<string, unknown> | undefined;
        if (!tb) return `a ${t.tag} anchor must give table evidence: the table key and every cell of the row`;
        if (t.tag !== "tr" && tb.col === undefined) return `a ${t.tag} anchor must give table.col, the index of the cell`;
    } else if (t.id === undefined && t.part === undefined) {
        return "anchor.target must name the part by id or by svg part";
    }
    if (utf8Bytes(JSON.stringify(anchor)) > CANVAS_COMMENT_ANCHOR_MAX_BYTES) return `anchor is over ${CANVAS_COMMENT_ANCHOR_MAX_BYTES} bytes`;
    return null;
}

const REQUEST_FIELDS: Record<string, readonly string[]> = {
    list: ["op", "slot", "after", "batch", "limit"],
    get: ["op", "slot", "tid"],
    create: ["op", "slot", "tid", "anchor", "quote", "rev", "text", "send"],
    reply: ["op", "slot", "tid", "rid", "rev", "text", "send"],
    edit: ["op", "slot", "tid", "rid", "text", "expectRev"],
    delete: ["op", "slot", "tid", "rid", "expectRev"],
    resolve: ["op", "slot", "tid", "resolved"],
    mode: ["op", "slot", "on", "rev", "expectRev"],
    send: ["op", "slot", "batch", "items"],
    reconcile: ["op", "slot", "batch", "seq"],
    reanchor: ["op", "slot", "tid", "anchor", "rev"],
};

// ─── Who is asking ───────────────────────────────────────────────

interface Who {
    kind: "user" | "agent";
    person: Person;
    by: CanvasKvBy;
    /** A comment writer: effective session write access (a person), or the agent. */
    writer: boolean;
    isOwner: boolean;
    isAdmin: boolean;
}

async function whoIs(deps: CanvasCommentDeps, principal: CanvasKvPrincipal): Promise<Who | Fail> {
    if (!principal || typeof principal !== "object") return fail("FORBIDDEN", "no principal");
    if (principal.kind === "link") return fail("FORBIDDEN", "share links do not see canvas comments");
    if (principal.kind === "agent") {
        if (deps.agentStep) return fail("FORBIDDEN", "a Workflow agent step has no comment rights and sees no comments");
        const by = principalBy(principal);
        return { kind: "agent", person: { kind: "agent", id: by.id, label: by.label }, by, writer: true, isOwner: false, isAdmin: false };
    }
    if (principal.kind !== "user") return fail("FORBIDDEN", "unknown principal");
    const snapshot = await deps.store.getSessionAccess(deps.sessionId, { provider: principal.provider, subject: principal.subject });
    if (!snapshot) return fail("NOT_FOUND", "session not found");
    const visible = snapshot.viewerIsOwner || principal.isAdmin || snapshot.viewerShareAccess != null
        || snapshot.visibility === "shared_read" || snapshot.visibility === "shared_write";
    if (!visible) return fail("FORBIDDEN", "you cannot see this session");
    // The same effective-access decision as canvas_kv: targeted grants first, then the session's general level.
    // App-row access (canWrite) is not used: an app policy can admit readers to app rows.
    const viewer = resolveCanvasKvViewer(principal, snapshot, null);
    const by = principalBy(principal);
    return {
        kind: "user", person: { kind: "user", id: by.id, label: by.label }, by,
        writer: viewer.privileged, isOwner: snapshot.viewerIsOwner === true, isAdmin: principal.isAdmin === true,
    };
}

// ─── The operation context ───────────────────────────────────────

interface Row<T> { value: T; krev: number; updatedAt: string; by?: CanvasKvBy }
interface RawRow { marked: boolean; value: unknown; krev: number; updatedAt: string; by?: CanvasKvBy }

class Ctx {
    readonly store: CanvasCommentStore;
    readonly sid: string;
    constructor(readonly deps: CanvasCommentDeps, readonly slot: number, readonly who: Who) {
        this.store = deps.store;
        this.sid = deps.sessionId;
    }

    now(): number { return this.deps.now ? this.deps.now() : Date.now(); }
    iso(): string { return new Date(this.now()).toISOString(); }

    async raw(key: string): Promise<RawRow | null> {
        const row = await this.store.canvasKvGet(this.sid, this.slot, key);
        if (!row) return null;
        const env = isPlainObject(row.value) ? row.value : {};
        const by = isPlainObject(env.by) ? env.by as unknown as CanvasKvBy : undefined;
        return { marked: env.src === "cm", value: env.v, krev: Number(row.rev) || 0, updatedAt: String(row.updatedAt ?? ""), by };
    }

    async thread(tid: string): Promise<Row<ThreadRow> | null> {
        const raw = await this.raw(THREAD_PREFIX + tid);
        return raw && raw.marked && isPlainObject(raw.value) ? { value: normalizeThread(raw.value), krev: raw.krev, updatedAt: raw.updatedAt, by: raw.by } : null;
    }

    async batchRow(batch: string): Promise<Row<BatchRow> | null> {
        const raw = await this.raw(BATCH_PREFIX + batch);
        return raw && raw.marked && isPlainObject(raw.value) ? { value: raw.value as BatchRow, krev: raw.krev, updatedAt: raw.updatedAt } : null;
    }

    /** The current revision of a key, live or deleted (0 when it never existed). Writes nothing. */
    async probeRev(key: string): Promise<number> {
        const r = await this.store.canvasKvWrite(this.sid, this.slot, key, null, Number.MAX_SAFE_INTEGER, { maxKeys: 0, maxBytes: 0, maxValueBytes: 0 });
        return Number(r.rev) || 0;
    }

    /** `by` keeps an envelope's writer (a write that must not change the row size). Default: the caller. */
    async put(key: string, value: unknown | null, ifMatch: number | null, step: string, by: CanvasKvBy = this.who.by): Promise<CanvasKvWriteResult> {
        this.deps.beforeWrite?.(step);
        return writeCanvasCommentRow(this.store, this.sid, this.slot, key, value, ifMatch, by);
    }

    /** The match for a control key write: its live revision, or no check over a tombstone (a create-only write would fail there). */
    async controlMatch(key: string, liveRev: number): Promise<number | null> {
        if (liveRev > 0) return liveRev;
        return (await this.probeRev(key)) > 0 ? null : 0;
    }

    async listRows(prefix: string, limit: number, after: string | null): Promise<Array<{ key: string; value: any; rev: number; updatedAt: string }>> {
        return this.store.canvasKvList(this.sid, this.slot, prefix, limit, after, null);
    }

    /** Every batch row of this slot, oldest claim first. */
    async batches(): Promise<Array<{ batch: string } & Row<BatchRow>>> {
        const out: Array<{ batch: string } & Row<BatchRow>> = [];
        let after: string | null = null;
        for (;;) {
            const rows = await this.listRows(BATCH_PREFIX, CANVAS_KV_LIST_PAGE, after);
            for (const r of rows) {
                const env = isPlainObject(r.value) ? r.value : {};
                if (env.src !== "cm" || !isPlainObject(env.v)) continue;
                out.push({ batch: r.key.slice(BATCH_PREFIX.length), value: env.v as BatchRow, krev: Number(r.rev) || 0, updatedAt: String(r.updatedAt ?? "") });
            }
            if (rows.length < CANVAS_KV_LIST_PAGE) break;
            after = rows[rows.length - 1].key;
        }
        return out.sort(claimOrder);
    }

    async heldItems(): Promise<Map<string, string>> {
        const held = new Map<string, string>();
        for (const b of await this.batches()) {
            if (!isLive(b.value)) continue;
            for (const raw of b.value.items || []) {
                const item = parseBatchItem(raw);
                if (item) held.set(itemKey(item.tid, item.rid), b.batch);
            }
        }
        return held;
    }

    /** The canvas record: the latest committed draw, its opt-out and the latest clear. */
    async canvas(): Promise<CanvasCommentSettings> {
        let record: CanvasCommentSettings | null = null;
        try {
            record = (await this.store.getCanvasCommentSettings?.(this.sid, this.slot)) ?? null;
        } catch { record = null; }
        // The record is current when no revision was minted after its draw. Otherwise (no record, a draw before
        // migration 0107, or a record write that failed after its event) the latest draw event decides.
        if (record && record.drawnRev > 0 && (record.latestRev === undefined || record.latestRev <= record.drawnRev)) return record;
        const latest = await latestCanvasEventData(this.store, this.sid, this.slot);
        if (record && record.drawnRev >= latest.rev && record.drawnRev > 0) return record;
        // The committed draw event is the authority; the record is its cache. Repair it (non-fatal).
        const data = (latest.data ?? {}) as Record<string, unknown>;
        const fromEvent = {
            comments: data.comments !== false,
            clearedRev: Math.max(record?.clearedRev ?? 0, Number(data.clearedRev) || 0, await canvasCommentClearedRevFromEvents(this.store, this.sid, this.slot)),
            drawnRev: latest.rev,
        };
        if (latest.rev > 0) {
            try {
                await this.store.setCanvasCommentSettings?.(this.sid, this.slot, { rev: latest.rev, comments: fromEvent.comments, clearedRev: fromEvent.clearedRev });
            } catch { /* the next read repairs it */ }
        }
        return fromEvent;
    }

    async latestSeq(): Promise<number> {
        const rows = await this.store.getSessionEventsBefore(this.sid, Number.MAX_SAFE_INTEGER, 1);
        return rows.length ? Number(rows[rows.length - 1].seq) || 0 : 0;
    }

    async mode(): Promise<{ on: boolean; setRev: number; krev: number; rawRev: number }> {
        const raw = await this.raw(MODE_KEY);
        if (!raw) return { on: false, setRev: 0, krev: 0, rawRev: 0 };
        if (!raw.marked || !isPlainObject(raw.value)) return { on: false, setRev: 0, krev: 0, rawRev: raw.krev };
        return { on: raw.value.on === true, setRev: Number(raw.value.setRev) || 0, krev: raw.krev, rawRev: raw.krev };
    }

    viewThread(tid: string, row: ThreadRow, krev: number, held: Map<string, string>): ThreadView {
        const who = this.who;
        const person = who.kind === "user" && who.writer;
        const status = (sent: number, key: string): ItemStatus => (sent === 1 ? "sent" : held.has(key) ? "queued" : "saved");
        const rootStatus = status(row.sent, itemKey(tid, null));
        const mine = samePerson(row.author, who.person);
        return {
            ...row,
            tid, krev, status: rootStatus,
            canEdit: person && mine && rootStatus === "saved",
            canDelete: person && (mine || who.isOwner || who.isAdmin),
            replies: row.replies.map((r) => {
                const s = status(r.sent, itemKey(tid, r.rid));
                const own = person && samePerson(r.author, who.person);
                return { ...r, status: s, canEdit: own && s === "saved", canDelete: own && s === "saved" };
            }),
        };
    }

    batchView(batch: string, row: BatchRow, statusOverride?: BatchView["status"]): BatchView {
        const items = (row.items || []).map(parseBatchItem).filter((x): x is NonNullable<typeof x> => x !== null).map((x) => itemKey(x.tid, x.rid));
        const edited: string[] = [];
        for (const i of Array.isArray(row.edited) ? row.edited : []) {
            const p = Number.isInteger(i) ? parseBatchItem(String(row.items?.[i] ?? "")) : null;
            if (p) edited.push(itemKey(p.tid, p.rid));
        }
        const created = Date.parse(row.createdAt);
        return {
            batch, createdAt: row.createdAt, items, edited,
            status: statusOverride ?? row.status,
            stale: !statusOverride && row.status === "claimed" && Number.isFinite(created) && this.now() - created > CANVAS_COMMENT_BATCH_STALE_MS,
        };
    }

    /** Fresh views of the threads that hold these items. */
    async viewsOf(tids: Iterable<string>): Promise<ThreadView[]> {
        const held = await this.heldItems();
        const out: ThreadView[] = [];
        for (const tid of new Set(tids)) {
            const t = await this.thread(tid);
            if (t) out.push(this.viewThread(tid, t.value, t.krev, held));
        }
        return out;
    }
}

function normalizeThread(v: Record<string, unknown>): ThreadRow {
    const row = v as unknown as ThreadRow;
    return { ...row, replies: Array.isArray(row.replies) ? row.replies : [], resolved: row.resolved === true, sent: row.sent === 1 ? 1 : 0 };
}

function isLive(row: BatchRow): boolean {
    return row.status === "claimed" || row.status === "queued";
}

/**
 * Claim order: the claim time, then the batch id. The fence write of each thread (fenceAndEnqueue) is what keeps
 * two overlapping claims from both enqueueing; this order only decides which one stops first.
 */
function claimOrder(a: { batch: string; value: BatchRow }, b: { batch: string; value: BatchRow }): number {
    const ta = Date.parse(a.value.createdAt); const tb = Date.parse(b.value.createdAt);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return a.batch < b.batch ? -1 : a.batch > b.batch ? 1 : 0;
}

function writeFail(r: CanvasKvWriteResult, what: "thread" | "control"): Fail {
    switch (r.code) {
        case "QUOTA": return fail("QUOTA", "This canvas has too many comments. Delete some to add more.");
        case "TOO_LARGE": return fail("TOO_LARGE", what === "thread" ? "This thread is too long. Start a new thread." : String(r.error ?? "too large"));
        case "CONFLICT": return fail("CONFLICT", "This changed while you worked. Reload it.", { krev: r.rev });
        default: return fail(r.code === "FORBIDDEN" ? "FORBIDDEN" : "INVALID_REQUEST", String(r.error ?? "the write was refused"));
    }
}

// ─── The message to the agent ────────────────────────────────────

const TAG_NAMES: Record<string, string> = {
    p: "paragraph", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
    li: "list item", tr: "table row", td: "table cell", th: "table header cell", pre: "code block",
    blockquote: "quote", figure: "figure", figcaption: "caption", dt: "term", dd: "value", summary: "summary",
    svg: "diagram", text: "diagram label", g: "diagram box",
    div: "box", section: "section", article: "article", aside: "side panel", header: "header", footer: "footer",
    main: "main area", nav: "navigation",
};

function describeTarget(t: { tag?: unknown; id?: unknown; part?: unknown; label?: unknown } | undefined): string {
    if (!t) return "a part";
    const tag = String(t.tag ?? "");
    const name = TAG_NAMES[tag] ?? (tag ? `${tag} element` : "part");
    const part = isPlainObject(t.part) && typeof t.part.name === "string" && t.part.name ? ` (Part: ${t.part.name})` : "";
    if (typeof t.id === "string" && t.id) return `${name} #${t.id}${part}`;
    if (part) return name + part;
    if (typeof t.label === "string" && t.label) return `${name} ${JSON.stringify(t.label.slice(0, 80))}`;
    return name;
}

export function describeCanvasCommentAnchor(anchor: Anchor | ShortAnchor | undefined): string {
    if (!anchor || anchor.kind === "canvas") return "the whole canvas";
    if (anchor.kind === "part") return describeTarget(anchor.target);
    if ("start" in anchor) return `text in ${describeTarget(anchor.start?.target)}`;
    return `text in ${describeTarget((anchor as { target?: ShortTarget }).target)}`;
}

function buildMessage(slot: number, batch: string, items: Array<{ tid: string; rid: string | null; thread: ThreadRow; reply: Reply | null }>, sender: unknown): string {
    const full = {
        slot, batch, count: items.length,
        items: items.map(({ tid, rid, thread, reply }) => {
            const anchor = thread.override?.anchor ?? thread.anchor;
            const author = (reply ?? thread).author;
            return {
                key: THREAD_PREFIX + tid, rid, rev: (reply ?? thread).rev,
                author: author?.label || (author?.kind === "agent" ? "agent" : "someone"),
                where: describeCanvasCommentAnchor(anchor),
                quote: thread.quote,
                text: (reply ?? thread).text,
            };
        }),
    };
    const measure = (prompt: string) => utf8Bytes(JSON.stringify({ prompt, clientMessageIds: [canvasCommentQueueId(slot, batch)], ...(sender ? { sender } : {}) }));
    const prompt = CANVAS_COMMENTS_MESSAGE_PREFIX + JSON.stringify(full);
    if (measure(prompt) <= CANVAS_COMMENT_MESSAGE_MAX_BYTES) return prompt;
    const refs = {
        slot, batch, count: items.length,
        items: items.map(({ tid, rid }) => ({ key: THREAD_PREFIX + tid, rid })),
        note: `Too large to include. Read the whole batch with one call: canvas_comment({ op: "list", slot: ${slot}, batch: "${batch}" }).`,
    };
    return CANVAS_COMMENTS_MESSAGE_PREFIX + JSON.stringify(refs);
}

// ─── Operations ──────────────────────────────────────────────────

const PERSON_ONLY = new Set(["create", "edit", "delete", "mode", "send", "reconcile"]);
const AGENT_OPS = new Set(["list", "get", "reply", "resolve", "reanchor"]);

/**
 * One comment operation for one principal. Returns a CommentResult; a store failure throws.
 * People: list, get, create, reply, edit, delete, resolve, mode, send, reconcile.
 * The agent: list, get, reply, resolve, reanchor.
 */
export async function canvasCommentOp(deps: CanvasCommentDeps, principal: CanvasKvPrincipal, request: unknown): Promise<CommentResult> {
    try {
        if (!isPlainObject(request) || typeof request.op !== "string" || !Object.hasOwn(REQUEST_FIELDS, request.op)) {
            return invalid("op must be list, get, create, reply, edit, delete, resolve, mode, send, reconcile or reanchor");
        }
        const extra = unknownKeys(request, REQUEST_FIELDS[request.op]);
        if (extra) return invalid(`unknown field ${extra}`);
        const slot = validateCanvasKvSlot(request.slot);
        if (slot === null) return invalid(CANVAS_SLOT_ERROR);
        const who = await whoIs(deps, principal);
        if ("ok" in who) return who;
        const op = request.op;
        if (who.kind === "agent" && !AGENT_OPS.has(op)) return fail("FORBIDDEN", `the agent cannot ${op} comments`);
        if (who.kind === "user" && op === "reanchor") return fail("FORBIDDEN", "only the agent re-anchors a thread");
        if (who.kind === "user" && !who.writer && op !== "list" && op !== "get" && (PERSON_ONLY.has(op) || op === "reply" || op === "resolve")) {
            return fail("FORBIDDEN", "only people who can write this session can comment");
        }
        const ctx = new Ctx(deps, slot, who);
        const r = request as Record<string, any>;
        switch (op) {
            case "list": return await opList(ctx, r);
            case "get": return await opGet(ctx, r);
            case "create": return await opCreate(ctx, r);
            case "reply": return await opReply(ctx, r);
            case "edit": return await opEdit(ctx, r);
            case "delete": return await opDelete(ctx, r);
            case "resolve": return await opResolve(ctx, r);
            case "mode": return await opMode(ctx, r);
            case "send": return await opSend(ctx, r);
            case "reconcile": return await opReconcile(ctx, r);
            case "reanchor": return await opReanchor(ctx, r);
        }
        return invalid("unknown op");
    } catch (error) {
        if (error instanceof CanvasKvError) {
            const code = error.code === "INVALID_KEY" ? "INVALID_REQUEST" : error.code;
            if (["FORBIDDEN", "NOT_FOUND", "CONFLICT", "INVALID_REQUEST", "QUOTA", "TOO_LARGE"].includes(code)) {
                return fail(code as CommentErrorCode, error.message);
            }
        }
        throw error;
    }
}

async function notFound(ctx: Ctx, tid: string, error = "This thread was deleted."): Promise<Fail> {
    const raw = await ctx.raw(THREAD_PREFIX + tid);
    if (raw) return fail("NOT_FOUND", error);
    const krev = await ctx.probeRev(THREAD_PREFIX + tid);
    return fail("NOT_FOUND", error, krev > 0 ? { krev } : {});
}

async function opGet(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    const t = await ctx.thread(r.tid);
    if (!t) return notFound(ctx, r.tid);
    const m = await ctx.mode();
    return {
        ok: true, thread: ctx.viewThread(r.tid, t.value, t.krev, await ctx.heldItems()),
        mode: { on: m.on, setRev: m.setRev, krev: m.krev }, me: { canComment: ctx.who.kind === "user" && ctx.who.writer },
    };
}

async function opList(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (r.after !== undefined && (typeof r.after !== "string" || !ID_RE.test(r.after))) return invalid("after must be a thread id");
    const defaultLimit = ctx.who.kind === "agent" ? 25 : CANVAS_KV_LIST_PAGE;
    if (r.limit !== undefined && !isInt(r.limit, 1)) return invalid("limit must be a positive integer");
    const limit = Math.min(CANVAS_KV_LIST_PAGE, r.limit ?? defaultLimit);
    if (r.batch !== undefined) {
        if (typeof r.batch !== "string" || !BATCH_RE.test(r.batch)) return invalid("batch must be b- and 10 characters a-z0-9");
        const b = await ctx.batchRow(r.batch);
        if (!b || (ctx.who.kind === "user" && !samePerson(b.value.author, ctx.who.person))) return fail("NOT_FOUND", "This send is not known.");
        const tids = (b.value.items || []).map(parseBatchItem).filter((x): x is NonNullable<typeof x> => x !== null).map((x) => x.tid);
        return { ok: true, batch: ctx.batchView(r.batch, b.value), threads: await ctx.viewsOf(tids) };
    }
    const first = r.after === undefined;
    let batches: BatchView[] | undefined;
    if (first && ctx.who.kind === "user") batches = await reconcileMine(ctx);
    const held = await ctx.heldItems();
    const rows = await ctx.listRows(THREAD_PREFIX, limit, first ? null : THREAD_PREFIX + r.after);
    const threads: ThreadView[] = [];
    for (const row of rows) {
        const env = isPlainObject(row.value) ? row.value : {};
        if (env.src !== "cm" || !isPlainObject(env.v)) continue;
        const tid = row.key.slice(THREAD_PREFIX.length);
        threads.push(ctx.viewThread(tid, normalizeThread(env.v), Number(row.rev) || 0, held));
    }
    const nextAfter = rows.length === limit ? rows[rows.length - 1].key.slice(THREAD_PREFIX.length) : null;
    const out: CommentResult = { ok: true, threads, nextAfter };
    if (first) {
        const m = await ctx.mode();
        out.mode = { on: m.on, setRev: m.setRev, krev: m.krev };
        out.me = { canComment: ctx.who.kind === "user" && ctx.who.writer };
        if (batches) out.batches = batches;
    }
    return out;
}

async function checkRev(ctx: Ctx, rev: unknown, canvas: CanvasCommentSettings): Promise<string | null> {
    if (!isInt(rev)) return "rev must be a canvas revision";
    if (rev > canvas.drawnRev) {
        const latest = await latestCanvasEventData(ctx.store, ctx.sid, ctx.slot);
        if (rev > latest.rev) return `rev ${rev} is not a drawn canvas revision (latest ${Math.max(canvas.drawnRev, latest.rev)})`;
    }
    return null;
}

async function opCreate(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    const bad = checkText(r.text) ?? validateCanvasCommentAnchor(r.anchor)
        ?? (typeof r.quote === "string" && r.quote.length <= CANVAS_COMMENT_QUOTE_MAX ? null : `quote is a string of at most ${CANVAS_COMMENT_QUOTE_MAX} characters`)
        ?? checkSend(r.send);
    if (bad) return invalid(bad);
    const canvas = await ctx.canvas();
    if (!canvas.comments) return fail("OPTED_OUT", "This canvas turned comments off.");
    const badRev = await checkRev(ctx, r.rev, canvas);
    if (badRev) return invalid(badRev);
    const key = THREAD_PREFIX + r.tid;
    const replay = async (): Promise<CommentResult | null> => {
        const raw = await ctx.raw(key);
        if (!raw) return null;
        const t = raw.marked && isPlainObject(raw.value) ? normalizeThread(raw.value) : null;
        if (!t || !samePerson(t.author, ctx.who.person) || t.text !== r.text) return fail("CONFLICT", "This comment id is already used.");
        return withSend(ctx, { ok: true, thread: ctx.viewThread(r.tid, t, raw.krev, await ctx.heldItems()) }, r.send, [{ tid: r.tid, rid: null }]);
    };
    const existing = await replay();
    if (existing) return existing;
    const row: ThreadRow = {
        v: 1, anchor: r.anchor, quote: r.quote, rev: r.rev, createdAt: ctx.iso(), author: ctx.who.person,
        text: r.text, sent: 0, replies: [], resolved: false,
    };
    const w = await ctx.put(key, row, 0, "creating the comment");
    if (!w.ok) {
        if (w.code === "CONFLICT") return (await replay()) ?? fail("CONFLICT", "This comment id was used before.");
        return writeFail(w, "thread");
    }
    return withSend(ctx, { ok: true, thread: ctx.viewThread(r.tid, row, w.rev ?? 0, await ctx.heldItems()) }, r.send, [{ tid: r.tid, rid: null }]);
}

function checkSend(send: unknown): string | null {
    if (send === undefined) return null;
    if (!isPlainObject(send) || unknownKeys(send, ["batch"]) || typeof send.batch !== "string" || !BATCH_RE.test(send.batch)) {
        return "send must be { batch } with a batch id b- and 10 characters a-z0-9";
    }
    return null;
}

/** Saved, then sent at once. A refused send leaves the item saved; the answer says so and carries the thread. */
async function withSend(ctx: Ctx, saved: Extract<CommentResult, { ok: true }>, send: unknown, items: Array<{ tid: string; rid: string | null }>): Promise<CommentResult> {
    if (!isPlainObject(send)) return saved;
    const sent = await sendItems(ctx, String(send.batch), items);
    if (!sent.ok) {
        // The failed send may have fenced the thread: answer its current revision.
        const tid = saved.thread?.tid;
        const fresh = tid ? (await ctx.viewsOf([tid]))[0] : undefined;
        return { ...sent, ...(fresh ?? saved.thread ? { thread: fresh ?? saved.thread } : {}) };
    }
    const thread = sent.threads?.find((t) => t.tid === saved.thread?.tid) ?? saved.thread;
    return { ok: true, thread, batch: sent.batch, ...(sent.threads ? { threads: sent.threads } : {}) };
}

async function opReply(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    const isAgent = ctx.who.kind === "agent";
    if (isAgent && r.send !== undefined) return invalid("the agent's replies are sent already");
    const rid = r.rid === undefined && isAgent ? newCanvasCommentId(ctx.now()) : r.rid;
    if (typeof rid !== "string" || !ID_RE.test(rid)) return invalid("rid must be 10 characters a-z0-9");
    const bad = checkText(r.text) ?? checkSend(r.send);
    if (bad) return invalid(bad);
    const canvas = await ctx.canvas();
    if (!canvas.comments) return fail("OPTED_OUT", "This canvas turned comments off.");
    const rev = r.rev === undefined && isAgent ? canvas.drawnRev : r.rev;
    const badRev = await checkRev(ctx, rev, canvas);
    if (badRev) return invalid(badRev);
    const key = THREAD_PREFIX + r.tid;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
        const t = await ctx.thread(r.tid);
        if (!t) return notFound(ctx, r.tid);
        if ((t.value.deletedRids ?? []).includes(rid)) return fail("CONFLICT", "This reply id was used before.");
        const existing = t.value.replies.find((x) => x.rid === rid);
        if (existing) {
            if (!samePerson(existing.author, ctx.who.person) || existing.text !== r.text) return fail("CONFLICT", "This reply id is already used.");
            return withSend(ctx, { ok: true, thread: ctx.viewThread(r.tid, t.value, t.krev, await ctx.heldItems()) }, r.send, [{ tid: r.tid, rid }]);
        }
        if (t.value.replies.length >= CANVAS_COMMENT_REPLIES_MAX) {
            return fail("TOO_LARGE", `This thread has ${CANVAS_COMMENT_REPLIES_MAX} replies. Start a new thread.`);
        }
        const reply: Reply = { rid, author: ctx.who.person, createdAt: ctx.iso(), rev, text: r.text, sent: isAgent ? 1 : 0 };
        const row: ThreadRow = { ...t.value, replies: [...t.value.replies, reply] };
        const w = await ctx.put(key, row, t.krev, "adding the reply");
        if (w.ok) {
            return withSend(ctx, { ok: true, thread: ctx.viewThread(r.tid, row, w.rev ?? 0, await ctx.heldItems()) }, r.send, [{ tid: r.tid, rid }]);
        }
        if (w.code !== "CONFLICT") return writeFail(w, "thread");
    }
    return fail("CONFLICT", "The thread changed too often. Try again.");
}

async function opEdit(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    if (r.rid !== undefined && (typeof r.rid !== "string" || !ID_RE.test(r.rid))) return invalid("rid must be 10 characters a-z0-9");
    const bad = checkText(r.text) ?? (isInt(r.expectRev) ? null : "expectRev is required");
    if (bad) return invalid(bad);
    const t = await ctx.thread(r.tid);
    if (!t) return notFound(ctx, r.tid);
    if (t.krev !== r.expectRev) return fail("CONFLICT", "This comment changed. Reload it.", { krev: t.krev });
    const reply = r.rid ? t.value.replies.find((x) => x.rid === r.rid) : null;
    if (r.rid && !reply) return fail("NOT_FOUND", "This reply was deleted.");
    const item = reply ?? t.value;
    if (!samePerson(item.author, ctx.who.person)) return fail("FORBIDDEN", "Only the author can edit this comment.");
    if (item.sent === 1) return fail("CONFLICT", "This comment was sent. Add a reply instead.");
    const held = await ctx.heldItems();
    if (held.has(itemKey(r.tid, r.rid ?? null))) return fail("CONFLICT", "This comment is being sent. Wait for the outcome.");
    if (item.text === r.text) return { ok: true, thread: ctx.viewThread(r.tid, t.value, t.krev, held) };
    const row: ThreadRow = reply
        ? { ...t.value, replies: t.value.replies.map((x) => (x.rid === r.rid ? { ...x, text: r.text } : x)) }
        : { ...t.value, text: r.text };
    const w = await ctx.put(THREAD_PREFIX + r.tid, row, t.krev, "editing the comment");
    if (!w.ok) return w.code === "CONFLICT" ? fail("CONFLICT", "This comment changed. Reload it.", { krev: w.rev }) : writeFail(w, "thread");
    return { ok: true, thread: ctx.viewThread(r.tid, row, w.rev ?? 0, held) };
}

async function opDelete(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    if (r.rid !== undefined && (typeof r.rid !== "string" || !ID_RE.test(r.rid))) return invalid("rid must be 10 characters a-z0-9");
    if (!isInt(r.expectRev)) return invalid("expectRev is required");
    const t = await ctx.thread(r.tid);
    if (!t) return notFound(ctx, r.tid);
    if (t.krev !== r.expectRev) return fail("CONFLICT", "This comment changed. Reload it.", { krev: t.krev });
    const key = THREAD_PREFIX + r.tid;
    if (r.rid) {
        const reply = t.value.replies.find((x) => x.rid === r.rid);
        if (!reply) return fail("NOT_FOUND", "This reply was deleted.");
        if (!samePerson(reply.author, ctx.who.person)) return fail("FORBIDDEN", "Only the author can delete this reply.");
        if (reply.sent === 1) return fail("CONFLICT", "This reply was sent. It cannot be deleted.");
        const held = await ctx.heldItems();
        if (held.has(itemKey(r.tid, r.rid))) return fail("CONFLICT", "This reply is being sent. Wait for the outcome.");
        const deletedRids = [...(t.value.deletedRids ?? []), r.rid].slice(-DELETED_RIDS_MAX);
        const row: ThreadRow = { ...t.value, replies: t.value.replies.filter((x) => x.rid !== r.rid), deletedRids };
        const w = await ctx.put(key, row, t.krev, "deleting the reply");
        if (!w.ok) return w.code === "CONFLICT" ? fail("CONFLICT", "This comment changed. Reload it.", { krev: w.rev }) : writeFail(w, "thread");
        return { ok: true, thread: ctx.viewThread(r.tid, row, w.rev ?? 0, held) };
    }
    const who = ctx.who;
    if (!(samePerson(t.value.author, who.person) || who.isOwner || who.isAdmin)) {
        return fail("FORBIDDEN", "Only the author, the session owner or an admin can delete this thread.");
    }
    const w = await ctx.put(key, null, t.krev, "deleting the thread");
    if (!w.ok) return w.code === "CONFLICT" ? fail("CONFLICT", "This comment changed. Reload it.", { krev: w.rev }) : writeFail(w, "thread");
    return { ok: true, krev: w.rev ?? 0 };
}

async function opResolve(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    if (typeof r.resolved !== "boolean") return invalid("resolved must be true or false");
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
        const t = await ctx.thread(r.tid);
        if (!t) return notFound(ctx, r.tid);
        if (t.value.resolved === r.resolved) return { ok: true, thread: ctx.viewThread(r.tid, t.value, t.krev, await ctx.heldItems()) };
        const row: ThreadRow = { ...t.value, resolved: r.resolved };
        const w = await ctx.put(THREAD_PREFIX + r.tid, row, t.krev, r.resolved ? "resolving the thread" : "reopening the thread");
        if (w.ok) return { ok: true, thread: ctx.viewThread(r.tid, row, w.rev ?? 0, await ctx.heldItems()) };
        if (w.code !== "CONFLICT") return writeFail(w, "thread");
    }
    return fail("CONFLICT", "The thread changed too often. Try again.");
}

async function opMode(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.on !== "boolean") return invalid("on must be true or false");
    if (!isInt(r.expectRev)) return invalid("expectRev is required");
    const canvas = await ctx.canvas();
    const badRev = await checkRev(ctx, r.rev, canvas);
    if (badRev) return invalid(badRev);
    const m = await ctx.mode();
    if (m.krev !== r.expectRev) return fail("CONFLICT", "Someone changed comment mode. It was reloaded.", { krev: m.krev });
    if (r.rev < m.setRev) return fail("CONFLICT", `Comment mode was set for a newer canvas (rev ${m.setRev}). It was reloaded.`, { krev: m.krev });
    const w = await ctx.put(MODE_KEY, { on: r.on, setRev: r.rev }, await ctx.controlMatch(MODE_KEY, m.rawRev), "setting comment mode");
    if (!w.ok) return w.code === "CONFLICT" ? fail("CONFLICT", "Someone changed comment mode. It was reloaded.", { krev: w.rev }) : writeFail(w, "control");
    return { ok: true, mode: { on: r.on, setRev: r.rev, krev: w.rev ?? 0 } };
}

/** True when a `session.canvas_updated` event of this slot records `rev` as a draw that is not a clear. */
async function committedDraw(ctx: Ctx, rev: number): Promise<boolean> {
    // Page back through the draw events of every slot until this slot's revisions are older than `rev`.
    let before = Number.MAX_SAFE_INTEGER;
    for (let page = 0; page < 10; page++) {
        const rows = await ctx.store.getSessionEventsBefore(ctx.sid, before, CANVAS_EVENT_WINDOW, ["session.canvas_updated"]);
        if (!rows?.length) return false;
        let older = false;
        for (const row of rows) {
            const data = (row?.data ?? {}) as Record<string, unknown>;
            if (eventSlot(row) !== ctx.slot) continue;
            if (Number(data.rev) === rev) return Number(data.clearedRev) !== rev;
            if (Number(data.rev) < rev) older = true;
        }
        if (older || rows.length < CANVAS_EVENT_WINDOW) return false;
        before = Math.min(...rows.map((row) => Number(row.seq) || 0));
    }
    return false;
}

/** The highest clear revision any recent draw of this slot records (a clear whose record write failed counts). */
export async function canvasCommentClearedRevFromEvents(store: Pick<CanvasCommentStore, "getSessionEventsBefore">, sessionId: string, slot: number): Promise<number> {
    const rows = await store.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, CANVAS_EVENT_WINDOW, ["session.canvas_updated"]);
    let cleared = 0;
    for (const row of rows || []) {
        if (eventSlot(row) !== slot) continue;
        cleared = Math.max(cleared, Number(((row?.data ?? {}) as Record<string, unknown>).clearedRev) || 0);
    }
    return cleared;
}

async function opReanchor(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.tid !== "string" || !ID_RE.test(r.tid)) return invalid("tid must be 10 characters a-z0-9");
    const bad = validateCanvasCommentShortAnchor(r.anchor);
    if (bad) return invalid(bad);
    const canvas = await ctx.canvas();
    const badRev = await checkRev(ctx, r.rev, canvas);
    if (badRev) return invalid(badRev);
    if (r.rev < 1 || r.rev <= canvas.clearedRev) return invalid(`rev must be a drawn canvas revision after the last clear (rev ${canvas.clearedRev})`);
    if (!(await committedDraw(ctx, r.rev))) return invalid(`rev ${r.rev} is not a committed, non-empty draw of slot ${ctx.slot}`);
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
        const t = await ctx.thread(r.tid);
        if (!t) return notFound(ctx, r.tid, "This thread was deleted: the person withdrew it.");
        const row: ThreadRow = { ...t.value, override: { anchor: r.anchor, rev: r.rev, by: ctx.who.person } };
        const w = await ctx.put(THREAD_PREFIX + r.tid, row, t.krev, "re-anchoring the thread");
        if (w.ok) return { ok: true, thread: ctx.viewThread(r.tid, row, w.rev ?? 0, await ctx.heldItems()) };
        if (w.code !== "CONFLICT") return writeFail(w, "thread");
    }
    return fail("CONFLICT", "The thread changed too often. Try again.");
}

// ─── Send ────────────────────────────────────────────────────────

async function opSend(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.batch !== "string" || !BATCH_RE.test(r.batch)) return invalid("batch must be b- and 10 characters a-z0-9");
    if (!Array.isArray(r.items) || r.items.length === 0 || r.items.length > CANVAS_COMMENT_SEND_MAX_ITEMS) {
        return invalid(`items must list 1 to ${CANVAS_COMMENT_SEND_MAX_ITEMS} comments`);
    }
    const items: Array<{ tid: string; rid: string | null }> = [];
    const seen = new Set<string>();
    for (const item of r.items) {
        if (!isPlainObject(item) || unknownKeys(item, ["tid", "rid"]) || typeof item.tid !== "string" || !ID_RE.test(item.tid)
            || !(item.rid === null || item.rid === undefined || (typeof item.rid === "string" && ID_RE.test(item.rid)))) {
            return invalid("each item is { tid, rid } with 10-character ids; rid is null for a root comment");
        }
        const rid = (item.rid as string | null | undefined) ?? null;
        const key = itemKey(item.tid as string, rid);
        if (seen.has(key)) return invalid(`item ${key} is listed twice`);
        seen.add(key);
        items.push({ tid: item.tid as string, rid });
    }
    return sendItems(ctx, r.batch, items);
}

function itemKeysOf(row: BatchRow): string[] {
    return (row.items || []).map(parseBatchItem).filter((x): x is NonNullable<typeof x> => x !== null).map((x) => itemKey(x.tid, x.rid));
}

async function sendItems(ctx: Ctx, batch: string, items: Array<{ tid: string; rid: string | null }>): Promise<CommentResult> {
    const canvas = await ctx.canvas();
    if (!canvas.comments) return fail("OPTED_OUT", "This canvas turned comments off.");
    if (!ctx.deps.enqueue) return invalid("sending comments is not available here");
    const batchKey = BATCH_PREFIX + batch;
    const wanted = items.map((x) => itemKey(x.tid, x.rid));
    const existing = await ctx.raw(batchKey);
    if (existing) {
        if (!existing.marked || !isPlainObject(existing.value)) return fail("CONFLICT", "This send id is already used.");
        const row = existing.value as BatchRow;
        if (!samePerson(row.author, ctx.who.person)) return fail("CONFLICT", "This send id is already used.");
        const view = ctx.batchView(batch, row);
        if ([...view.items].sort().join(",") !== [...wanted].sort().join(",")) return fail("CONFLICT", "This send id was used for other comments.");
        if (row.status === "claimed" && view.stale) {
            return fenceAndEnqueue(ctx, batch, { value: row, krev: existing.krev, updatedAt: existing.updatedAt }, false);
        }
        return { ok: true, batch: view, threads: await ctx.viewsOf(view.items.map((k) => k.split("/")[0])) };
    }
    // Step 1: the caller's saved items, and the live batches.
    const threads = new Map<string, Row<ThreadRow>>();
    for (const { tid } of items) {
        if (!threads.has(tid)) {
            const t = await ctx.thread(tid);
            if (t) threads.set(tid, t);
        }
    }
    const all = await ctx.batches();
    const held = new Map<string, string>();
    for (const b of all) {
        if (!isLive(b.value)) continue;
        for (const key of itemKeysOf(b.value)) held.set(key, b.batch);
    }
    const changed: string[] = [];
    const refs: string[] = [];
    for (const { tid, rid } of items) {
        const t = threads.get(tid);
        const item = t ? (rid ? t.value.replies.find((x) => x.rid === rid) : t.value) : null;
        const key = itemKey(tid, rid);
        if (!t || !item || !samePerson(item.author, ctx.who.person) || item.sent === 1 || held.has(key)) {
            changed.push(key);
            continue;
        }
        refs.push(batchItemRef(tid, rid, t.krev, item.text));
    }
    if (changed.length) return fail("CONFLICT", "Some comments cannot be sent: they changed, were sent, or are being sent.", { changed });
    if (all.filter((b) => isLive(b.value)).length >= CANVAS_COMMENT_LIVE_BATCHES_MAX) {
        return fail("QUOTA", "Too many sends are waiting for the agent. Wait for them to finish.");
    }
    const afterSeq = await ctx.latestSeq();
    const row: BatchRow = { v: 1, author: ctx.who.person, createdAt: ctx.iso(), items: refs, status: "claimed", afterSeq, scanSeq: afterSeq };
    await ctx.deps.hooks?.beforeClaim?.();
    // Step 1, claim.
    const claim = await ctx.put(batchKey, row, 0, "claiming the send");
    if (!claim.ok) return claim.code === "CONFLICT" ? fail("CONFLICT", "This send id was used before.") : writeFail(claim, "control");
    await ctx.deps.hooks?.afterClaim?.();
    const me = await ctx.batchRow(batch);
    if (!me) return fail("CONFLICT", "This send was withdrawn.");
    return fenceAndEnqueue(ctx, batch, me, true);
}

/**
 * After a claim: check it still may send, fence the threads, then enqueue. `first` is true for a new claim (no
 * attempt of this batch can have reached the queue) and false for "Send again" of a stale claim.
 *
 * New claim:
 * 1. An older live batch that holds one of the items stops it; a later claim stops itself when it reads this one.
 * 2. Each thread is written again with the same content at the revision step 1 read (a fence). If any write
 *    conflicts, something changed after step 1 (an edit, a reply, another batch's fence): the claim is withdrawn.
 *    Two claims of one item read the same revision, so at most one fence succeeds; a claim that reads after a fence
 *    sees the other claim in step 1. An edit that read before the fence fails; one that reads after it is refused.
 * 3. Every item must still be the caller's and unsent. Items deleted before the fence leave the batch row.
 * 4. A proven refusal of the enqueue withdraws the claim; an unknown outcome keeps it.
 *
 * Stale claim sent again: an earlier attempt may have reached the queue, so the claim is never withdrawn here. Its
 * own outcome is looked for first; an item already marked sent can only be this batch's (partial) delivery.
 */
async function fenceAndEnqueue(ctx: Ctx, batch: string, me: Row<BatchRow>, first: boolean): Promise<CommentResult> {
    const batchKey = BATCH_PREFIX + batch;
    const mine = new Set(itemKeysOf(me.value));
    const withdraw = async (result: Fail): Promise<Fail> => {
        if (first) await deleteBatch(ctx, batch, "withdrawing the send");
        return result;
    };
    if (!first) {
        const { found } = await scanOutcomes(ctx, [{ batch, ...me }], (b) => Math.max(Number(b.value.afterSeq) || 0, Number(b.value.scanSeq) || 0));
        const outcome = found.get(batch);
        if (outcome) return applyOutcome(ctx, batch, me, outcome.kind, outcome.seq);
    }
    const clash: string[] = [];
    for (const b of await ctx.batches()) {
        if (b.batch === batch || !isLive(b.value)) continue;
        // Only an older live batch stops mine; a later claim stops itself when it reads mine.
        if (claimOrder(b, { batch, value: me.value }) > 0) continue;
        for (const key of itemKeysOf(b.value)) if (mine.has(key)) clash.push(key);
    }
    if (clash.length) return withdraw(fail("CONFLICT", "Another send already holds these comments.", { changed: [...new Set(clash)] }));
    const parsed = (me.value.items || []).map(parseBatchItem).filter((x): x is NonNullable<typeof x> => x !== null);
    const byThread = new Map<string, { krev: number; rids: Array<string | null> }>();
    for (const it of parsed) {
        if (!byThread.has(it.tid)) byThread.set(it.tid, { krev: it.krev, rids: [] });
        byThread.get(it.tid)!.rids.push(it.rid);
    }
    const parts: Array<{ tid: string; rid: string | null; thread: ThreadRow; reply: Reply | null; krev: number }> = [];
    const changed: string[] = [];
    let partlySent = false;
    for (const [tid, { krev, rids }] of byThread) {
        const t = await ctx.thread(tid);
        if (!t) continue; // withdrawn by its author, the owner or an admin
        let fencedKrev = t.krev;
        if (first) {
            const w = await ctx.put(THREAD_PREFIX + tid, t.value, krev, "fencing the thread", t.by ?? ctx.who.by);
            if (!w.ok) {
                return withdraw(w.code === "CONFLICT"
                    ? fail("CONFLICT", "These comments changed while sending. Send again.", { changed: rids.map((rid) => itemKey(tid, rid)) })
                    : writeFail(w, "thread"));
            }
            fencedKrev = w.rev ?? t.krev;
        }
        for (const rid of rids) {
            const reply = rid ? t.value.replies.find((x) => x.rid === rid) ?? null : null;
            if (rid && !reply) continue; // withdrawn
            const item = reply ?? t.value;
            if (!samePerson(item.author, ctx.who.person)) { changed.push(itemKey(tid, rid)); continue; }
            if (item.sent === 1) { if (first) changed.push(itemKey(tid, rid)); else partlySent = true; continue; }
            parts.push({ tid, rid, thread: t.value, reply, krev: fencedKrev });
        }
    }
    if (partlySent) return applyOutcome(ctx, batch, me, "delivered", null);
    if (changed.length) return withdraw(fail("CONFLICT", "Some comments cannot be sent: they changed or were sent.", { changed }));
    const tids = [...byThread.keys()];
    if (parts.length === 0) {
        if (first) return withdraw(fail("NOT_FOUND", "Every comment of this send was deleted."));
        return applyOutcome(ctx, batch, me, "returned", null);
    }
    if (first && parts.length !== parsed.length) {
        // Keep only what is sent, so settlement and the receipt name the real membership.
        const row: BatchRow = { ...me.value, items: parts.map((p) => batchItemRef(p.tid, p.rid, p.krev, (p.reply ?? p.thread).text)) };
        const w = await ctx.put(batchKey, row, me.krev, "recording the sent items");
        if (!w.ok) return withdraw(fail("CONFLICT", "This send changed. Send again."));
        me = { ...me, value: row, krev: w.rev ?? me.krev };
    }
    const prompt = buildMessage(ctx.slot, batch, parts, ctx.deps.sender);
    // Step 2, enqueue.
    try {
        await ctx.deps.enqueue!(prompt, { clientMessageIds: [canvasCommentQueueId(ctx.slot, batch)] });
    } catch (error: any) {
        if (error?.enqueueOutcomeUnknown === true || !first) {
            // The queue may have taken it. The claim stays: an event settles it, or "Send again" after 2 minutes
            // enqueues the same id, which the queue drops while the first copy is pending or recent.
            const cur = await ctx.batchRow(batch);
            return { ok: true, batch: ctx.batchView(batch, (cur ?? me).value), threads: await ctx.viewsOf(tids) };
        }
        await deleteBatch(ctx, batch, "dropping the unsent send");
        const code = ["FORBIDDEN", "NOT_FOUND", "CONFLICT", "INVALID_REQUEST"].includes(error?.code) ? error.code as CommentErrorCode : "CONFLICT";
        return fail(code, `Not sent: ${error?.message || String(error)}`, { changed: parts.map((p) => itemKey(p.tid, p.rid)) });
    }
    await ctx.deps.hooks?.afterEnqueue?.();
    // Step 3, queue. A reconcile may already have settled the batch.
    for (let attempt = 0; attempt <= RETRIES + 2; attempt++) {
        const cur = await ctx.batchRow(batch);
        if (!cur) return { ok: true, batch: { ...ctx.batchView(batch, me.value, "delivered") }, threads: await ctx.viewsOf(tids) };
        if (cur.value.status !== "claimed") return { ok: true, batch: ctx.batchView(batch, cur.value), threads: await ctx.viewsOf(tids) };
        const row: BatchRow = { ...cur.value, status: "queued" };
        const w = await ctx.put(batchKey, row, cur.krev, "queueing the send");
        if (w.ok) {
            await dropReturnedHolding(ctx, batch, row);
            return { ok: true, batch: ctx.batchView(batch, row), threads: await ctx.viewsOf(tids) };
        }
        if (w.code !== "CONFLICT") return writeFail(w, "control");
    }
    const last = await ctx.batchRow(batch);
    return last
        ? { ok: true, batch: ctx.batchView(batch, last.value), threads: await ctx.viewsOf(tids) }
        : { ok: true, batch: ctx.batchView(batch, me.value, "delivered"), threads: await ctx.viewsOf(tids) };
}

async function deleteBatch(ctx: Ctx, batch: string, step: string): Promise<void> {
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
        const cur = await ctx.batchRow(batch);
        if (!cur) return;
        const w = await ctx.put(BATCH_PREFIX + batch, null, cur.krev, step);
        if (w.ok || w.code !== "CONFLICT") return;
    }
}

/** The caller's returned batches whose items this send holds again are done with. */
async function dropReturnedHolding(ctx: Ctx, batch: string, row: BatchRow): Promise<void> {
    const mine = new Set((row.items || []).map(parseBatchItem).filter((x): x is NonNullable<typeof x> => x !== null).map((x) => itemKey(x.tid, x.rid)));
    for (const b of await ctx.batches()) {
        if (b.batch === batch || b.value.status !== "returned" || !samePerson(b.value.author, ctx.who.person)) continue;
        const overlaps = (b.value.items || []).some((raw) => { const p = parseBatchItem(raw); return p && mine.has(itemKey(p.tid, p.rid)); });
        if (overlaps) await ctx.put(BATCH_PREFIX + b.batch, null, b.krev, "dropping the returned send").catch(() => undefined);
    }
}

// ─── Reconcile ───────────────────────────────────────────────────

/**
 * The outcome one event gives a batch, matched on the server-owned queue id `cm:<slot>:<batch>` (an exact id in
 * `clientMessageIds`; every public send path refuses the `cm:` prefix): `session.fifo_overflow` or
 * `pending_messages.cancelled` returns. A `user.message` delivers only when its content also carries this send's
 * comment line: a line that starts with `[canvas-comments] ` whose JSON names this slot and batch. The line may follow
 * a sender attribution line (a shared session) or other merged messages, so every line is checked.
 */
function outcomeOf(ev: SessionEvent | undefined, slot: number, batch: string): "delivered" | "returned" | null {
    const data = ev?.data as { clientMessageIds?: unknown; content?: unknown } | undefined;
    const ids = data?.clientMessageIds;
    if (!ev || !OUTCOME_EVENTS.includes(ev.eventType) || !Array.isArray(ids) || !ids.includes(canvasCommentQueueId(slot, batch))) return null;
    if (ev.eventType !== "user.message") return "returned";
    return carriesCommentLine(data?.content, slot, batch) ? "delivered" : null;
}

function carriesCommentLine(content: unknown, slot: number, batch: string): boolean {
    if (typeof content !== "string") return false;
    for (const line of content.split("\n")) {
        if (!line.startsWith(CANVAS_COMMENTS_MESSAGE_PREFIX)) continue;
        try {
            const body = JSON.parse(line.slice(CANVAS_COMMENTS_MESSAGE_PREFIX.length));
            if (isPlainObject(body) && body.slot === slot && body.batch === batch) return true;
        } catch { /* not a comment line */ }
    }
    return false;
}

async function opReconcile(ctx: Ctx, r: Record<string, any>): Promise<CommentResult> {
    if (typeof r.batch !== "string" || !BATCH_RE.test(r.batch)) return invalid("batch must be b- and 10 characters a-z0-9");
    if (!isInt(r.seq, 1)) return invalid("seq must be a session event sequence");
    const events = await ctx.store.getSessionEvents(ctx.sid, r.seq - 1, 1);
    const ev = events.find((e) => Number(e.seq) === r.seq);
    const outcome = outcomeOf(ev, ctx.slot, r.batch);
    const cur = await ctx.batchRow(r.batch);
    if (!cur) {
        if (outcome === "delivered") return { ok: true, batch: { batch: r.batch, createdAt: "", items: [], status: "delivered", stale: false, edited: [] }, threads: [] };
        return fail("NOT_FOUND", "This send is not known.");
    }
    if (!samePerson(cur.value.author, ctx.who.person)) return fail("FORBIDDEN", "Only the person who sent it reconciles a send.");
    if (isLive(cur.value) && Number(cur.value.deliveredSeq) > 0) return applyOutcome(ctx, r.batch, cur, "delivered", Number(cur.value.deliveredSeq));
    if (!isLive(cur.value) || !outcome || r.seq <= (Number(cur.value.afterSeq) || 0)) {
        return { ok: true, batch: ctx.batchView(r.batch, cur.value), threads: await ctx.viewsOf(batchTids(cur.value)) };
    }
    return applyOutcome(ctx, r.batch, cur, outcome, r.seq);
}

function batchTids(row: BatchRow): string[] {
    return (row.items || []).map(parseBatchItem).filter((x): x is NonNullable<typeof x> => x !== null).map((x) => x.tid);
}

async function applyOutcome(ctx: Ctx, batch: string, start: Row<BatchRow>, outcome: "delivered" | "returned", seq: number | null): Promise<Extract<CommentResult, { ok: true }>> {
    const batchKey = BATCH_PREFIX + batch;
    const tids = batchTids(start.value);
    if (outcome === "returned") {
        let cur: Row<BatchRow> | null = start;
        for (let attempt = 0; attempt <= RETRIES + 2 && cur && isLive(cur.value); attempt++) {
            const row: BatchRow = { ...cur.value, status: "returned", settledAt: ctx.iso() };
            const w = await ctx.put(batchKey, row, cur.krev, "returning the send");
            if (w.ok) return { ok: true, batch: ctx.batchView(batch, row), threads: await ctx.viewsOf(tids) };
            if (w.code !== "CONFLICT") break;
            cur = await ctx.batchRow(batch);
        }
        return cur
            ? { ok: true, batch: ctx.batchView(batch, cur.value), threads: await ctx.viewsOf(tids) }
            : { ok: true, batch: ctx.batchView(batch, start.value, "delivered"), threads: await ctx.viewsOf(tids) };
    }
    // Delivered: one write per thread sets sent 1 on the items that still exist. The flag has a fixed width and the
    // envelope keeps its writer, so the row size does not change. The batch row is deleted only when every thread
    // is done; otherwise it stays live, its items stay queued, and the next reconcile or list tries again.
    // Each item is marked only while its text is the one the claim recorded (its hash): an item edited after the
    // claim stays saved, and the receipt names it. Other changes to the thread (replies, resolve, fences) do not
    // matter, because the check is per item, not per thread row revision.
    const byThread = new Map<string, Map<string | null, string | null>>();
    for (const raw of start.value.items || []) {
        const p = parseBatchItem(raw);
        if (!p) continue;
        if (!byThread.has(p.tid)) byThread.set(p.tid, new Map());
        byThread.get(p.tid)!.set(p.rid, p.hash);
    }
    let complete = true;
    const notes: string[] = [];
    const editedKeys = new Set<string>();
    const sentText = (rids: Map<string | null, string | null>, rid: string | null, text: unknown): boolean => {
        const hash = rids.get(rid);
        return hash === null || hash === undefined || hash === textHash(text);
    };
    for (const [tid, rids] of byThread) {
        let done = false;
        for (let attempt = 0; attempt <= RETRIES + 2; attempt++) {
            const t = await ctx.thread(tid);
            if (!t) { done = true; notes.push(`${tid}: deleted after send`); break; } // withdrawn
            const edited: string[] = [];
            const editedNow: string[] = [];
            for (const rid of rids.keys()) if (rid && !t.value.replies.some((x) => x.rid === rid)) notes.push(`${tid}/${rid}: deleted after send`);
            let changed = false;
            const row: ThreadRow = { ...t.value };
            if (rids.has(null) && row.sent !== 1) {
                if (sentText(rids, null, row.text)) { row.sent = 1; changed = true; } else { edited.push(`${tid}: edited after send`); editedNow.push(itemKey(tid, null)); }
            }
            row.replies = row.replies.map((x) => {
                if (!rids.has(x.rid) || x.sent === 1) return x;
                if (!sentText(rids, x.rid, x.text)) { edited.push(`${tid}/${x.rid}: edited after send`); editedNow.push(itemKey(tid, x.rid)); return x; }
                changed = true;
                return { ...x, sent: 1 };
            });
            if (!changed) { done = true; notes.push(...edited); editedNow.forEach((k) => editedKeys.add(k)); break; }
            const w = await ctx.put(THREAD_PREFIX + tid, row, t.krev, "marking the comments sent", t.by ?? ctx.who.by);
            if (w.ok) { done = true; notes.push(...edited); editedNow.forEach((k) => editedKeys.add(k)); break; }
            if (w.code !== "CONFLICT") break;
        }
        if (!done) complete = false;
    }
    if (!complete) {
        // Remember the delivery, so the next list settles it without finding the event again.
        let cur = await ctx.batchRow(batch);
        if (cur && seq !== null && isLive(cur.value) && cur.value.deliveredSeq !== seq) {
            const row: BatchRow = { ...cur.value, deliveredSeq: seq };
            const w = await ctx.put(batchKey, row, cur.krev, "recording the delivery event");
            if (w.ok) cur = { ...cur, value: row, krev: w.rev ?? cur.krev };
        }
        return { ok: true, batch: ctx.batchView(batch, (cur ?? start).value), threads: await ctx.viewsOf(tids) };
    }
    // The batch stays as a receipt the agent can still list by batch id; the author's list prunes it later.
    // Delivered is reported only once the receipt is stored.
    for (let attempt = 0; attempt <= RETRIES + 2; attempt++) {
        const cur = await ctx.batchRow(batch);
        if (!cur || cur.value.status === "delivered") {
            return { ok: true, batch: ctx.batchView(batch, (cur ?? start).value, "delivered"), threads: await ctx.viewsOf(tids) };
        }
        const { deliveredSeq: _done, ...rest } = cur.value;
        const kept = [...new Set(notes)];
        const editedIdx: number[] = [];
        (rest.items || []).forEach((raw, i) => {
            const p = parseBatchItem(raw);
            if (p && editedKeys.has(itemKey(p.tid, p.rid))) editedIdx.push(i);
        });
        const row: BatchRow = {
            ...rest, status: "delivered", settledAt: ctx.iso(),
            ...(kept.length ? { notes: kept.length > 20 ? [...kept.slice(0, 19), `${kept.length - 19} more deleted or edited after send`] : kept } : {}),
            ...(editedIdx.length ? { edited: editedIdx } : {}),
        };
        const w = await ctx.put(batchKey, row, cur.krev, "recording the delivery");
        if (w.ok) return { ok: true, batch: ctx.batchView(batch, row), threads: await ctx.viewsOf(tids) };
        if (w.code !== "CONFLICT") break;
    }
    const cur = await ctx.batchRow(batch);
    return { ok: true, batch: ctx.batchView(batch, (cur ?? start).value), threads: await ctx.viewsOf(tids) };
}

/**
 * Scan the outcome events after the lowest cursor of these batches, in pages, up to CANVAS_COMMENT_SCAN_MAX_PAGES.
 * Returns the outcomes found and the highest sequence older than the safety lag (a cursor a batch may store).
 */
async function scanOutcomes(ctx: Ctx, batches: Array<{ batch: string } & Row<BatchRow>>, cursor: (b: Row<BatchRow>) => number):
    Promise<{ found: Map<string, { kind: "delivered" | "returned"; seq: number }>; safe: number }> {
    const now = ctx.now();
    let after = Math.min(...batches.map(cursor));
    const found = new Map<string, { kind: "delivered" | "returned"; seq: number }>();
    let safe = after;
    let young = false;
    for (let page = 0; page < CANVAS_COMMENT_SCAN_MAX_PAGES && found.size < batches.length; page++) {
        const events = await ctx.store.getSessionEvents(ctx.sid, after, CANVAS_COMMENT_SCAN_PAGE, OUTCOME_EVENTS);
        for (const ev of events) {
            const seq = Number(ev.seq) || 0;
            for (const b of batches) {
                if (found.has(b.batch) || seq <= cursor(b)) continue;
                const outcome = outcomeOf(ev, ctx.slot, b.batch);
                if (outcome) found.set(b.batch, { kind: outcome, seq });
            }
            const at = ev.createdAt instanceof Date ? ev.createdAt.getTime() : Date.parse(String(ev.createdAt));
            if (!young && Number.isFinite(at) && now - at >= CANVAS_COMMENT_SCAN_SAFETY_MS) safe = Math.max(safe, seq);
            else young = true;
            after = Math.max(after, seq);
        }
        if (events.length < CANVAS_COMMENT_SCAN_PAGE) break;
    }
    return { found, safe };
}

/**
 * The list-time reconcile of the caller's batches. Settled receipts older than CANVAS_COMMENT_RECEIPT_TTL_MS are
 * dropped. Live batches (claimed or queued) are settled from one scan of the outcome events; each one that found no
 * outcome stores the scan's commit-safe cursor (scanSeq), so progress persists across lists. A delivered batch whose
 * thread writes did not all land is tried again here.
 */
async function reconcileMine(ctx: Ctx): Promise<BatchView[]> {
    const now = ctx.now();
    const mine = (await ctx.batches()).filter((b) => samePerson(b.value.author, ctx.who.person));
    for (const b of mine) {
        if (isLive(b.value)) continue;
        const settled = Date.parse(b.value.settledAt ?? b.value.createdAt);
        if (Number.isFinite(settled) && now - settled > CANVAS_COMMENT_RECEIPT_TTL_MS) {
            await ctx.put(BATCH_PREFIX + b.batch, null, b.krev, "dropping the old receipt").catch(() => undefined);
        }
    }
    const cursor = (b: Row<BatchRow>) => Math.max(Number(b.value.afterSeq) || 0, Number(b.value.scanSeq) || 0);
    // A delivery found before, whose thread writes did not all land, settles without another scan.
    for (const b of mine) {
        if (isLive(b.value) && Number(b.value.deliveredSeq) > 0) await applyOutcome(ctx, b.batch, b, "delivered", Number(b.value.deliveredSeq));
    }
    const live = mine.filter((b) => isLive(b.value) && !(Number(b.value.deliveredSeq) > 0));
    if (live.length > 0) {
        const { found, safe } = await scanOutcomes(ctx, live, cursor);
        for (const b of live) {
            const outcome = found.get(b.batch);
            if (outcome) {
                await applyOutcome(ctx, b.batch, b, outcome.kind, outcome.seq);
            } else if (safe > cursor(b)) {
                await ctx.put(BATCH_PREFIX + b.batch, { ...b.value, scanSeq: safe }, b.krev, "storing the scan cursor").catch(() => undefined);
            }
        }
    }
    // A delivered receipt stays listed while it names items edited after the send, so the author can send them again.
    return (await ctx.batches())
        .filter((b) => samePerson(b.value.author, ctx.who.person))
        .map((b) => ctx.batchView(b.batch, b.value))
        .filter((v) => v.status !== "delivered" || v.edited.length > 0);
}

// ─── Auto-on after a draw ────────────────────────────────────────

/**
 * After a committed non-empty draw: turn comment mode on with setRev = rev, when open threads exist and the mode
 * row's setRev is below rev. Writes nothing otherwise. A conflicting write is re-read and tried once more.
 */
export async function canvasCommentAutoOn(store: CanvasCommentStore | CanvasKvStore, sessionId: string, slot: number, rev: number, by?: CanvasKvBy): Promise<{ written: boolean }> {
    let open = false;
    let after: string | null = null;
    while (!open) {
        const rows = await store.canvasKvList(sessionId, slot, THREAD_PREFIX, CANVAS_KV_LIST_PAGE, after, null);
        open = rows.some((row) => {
            const env = isPlainObject(row.value) ? row.value : {};
            return env.src === "cm" && isPlainObject(env.v) && env.v.resolved !== true;
        });
        if (rows.length < CANVAS_KV_LIST_PAGE) break;
        after = rows[rows.length - 1].key;
    }
    if (!open) return { written: false };
    for (let attempt = 0; attempt < 2; attempt++) {
        const row = await store.canvasKvGet(sessionId, slot, MODE_KEY);
        const env = row && isPlainObject(row.value) ? row.value : null;
        const marked = env?.src === "cm" && isPlainObject(env.v);
        const setRev = marked ? Number((env!.v as any).setRev) || 0 : 0;
        if (setRev >= rev) return { written: false };
        let match: number | null = row ? Number(row.rev) : 0;
        if (!row) {
            // Over a tombstone a create-only write fails: write without a check.
            const probe = await store.canvasKvWrite(sessionId, slot, MODE_KEY, null, Number.MAX_SAFE_INTEGER, { maxKeys: 0, maxBytes: 0, maxValueBytes: 0 });
            if ((Number(probe.rev) || 0) > 0) match = null;
        }
        const w = await writeCanvasCommentRow(store, sessionId, slot, MODE_KEY, { on: true, setRev: rev }, match, by);
        if (w.ok) return { written: true };
        if (w.code !== "CONFLICT") return { written: false };
    }
    return { written: false };
}

/** A thread as a share link would see it (phase 2): every Person loses id and label. */
export function canvasCommentLinkProjection(thread: ThreadView): ThreadView {
    const strip = (p: Person): Person => ({ kind: p.kind, id: "", label: null });
    return {
        ...thread,
        author: strip(thread.author),
        replies: thread.replies.map((r) => ({ ...r, author: strip(r.author) })),
        ...(thread.override ? { override: { ...thread.override, by: strip(thread.override.by) } } : {}),
        canEdit: false, canDelete: false,
    };
}

export { CANVAS_COMMENT_PREFIX };
