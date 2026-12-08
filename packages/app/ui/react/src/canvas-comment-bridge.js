// Canvas comments at the canvas page bridge (design "Generic store path").
// The page never reads, writes or hears about canvas comment rows (cm/).
// The server hides cm/ from page list and get and refuses cm/ writes; the
// bridge also answers here, so a cm/ request never leaves the portal.

const CANVAS_COMMENT_KEY_PREFIX = "cm/";

/** Whether a canvas KV key is a canvas comment row. */
export function isCanvasCommentKey(key) {
    return typeof key === "string" && key.startsWith(CANVAS_COMMENT_KEY_PREFIX);
}

/**
 * The bridge's own answer to a page KV request, or null to pass it to the
 * server. A cm/ get is not found; a cm/ put or delete is refused with the
 * store's words. list and ready pass: the server leaves cm/ out of them.
 */
export function canvasKvBridgeLocalAnswer(op, key) {
    if (!isCanvasCommentKey(key)) return null;
    if (op === "get") return { ok: true, entry: null };
    if (op === "put" || op === "delete") {
        return { ok: false, code: "FORBIDDEN", error: "cm/* is reserved for canvas comments" };
    }
    return null;
}
