/**
 * Canvas comments: the part of UI core's comment model that the portal needs
 * at start. It reads and formats the `[canvas-comments]` chat line, tells a
 * comment store key from an app key, and holds the empty slice and two plain
 * selectors. Everything else (the reducer, the views, the rights) is in
 * canvas-comments.js, which the portal loads on first use
 * (canvas-comments-model.js).
 */
import { canvasKey, isCanvasSlot } from "./state.js";

export const CANVAS_COMMENTS_PREFIX = "[canvas-comments] ";
export const CANVAS_COMMENT_KEY_PREFIX = "cm/";

/** Whether a canvas store key belongs to comments (never forwarded to a page). */
export function isCanvasCommentKey(key) {
    return typeof key === "string" && key.startsWith(CANVAS_COMMENT_KEY_PREFIX);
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

/** The empty `canvasComments` slice. */
export function createCanvasCommentsState() {
    return { available: false, bySlotKey: {} };
}

/** Whether a batch can still be changed by a queue event (reconcile targets). */
export function isCanvasCommentBatchOpen(batch) {
    return batch?.status === "claimed" || batch?.status === "queued";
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
