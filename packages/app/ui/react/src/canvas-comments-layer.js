// The canvas comment layer of the portal (design "Comment Mode", "Comment Box
// and Keyboard", "Sending to the Agent"): the header toggle with its count, the
// comment box the portal draws over the frame, the thread list, and the page
// channel to the comment script inside the session canvas frame.
//
// The page is untrusted. Its messages are hints: a target only opens the box,
// and the portal saves nothing until the person types and presses a button.
// The page learns anchors, quotes, counts and open state, never comment text.
import React from "react";
import {
    canvasCommentBatchAction, canvasCommentPageState, newCanvasCommentId, selectCanvasComments, selectCanvasCommentSlot,
} from "../../core/src/canvas-comments.js";
import { selectWorkflowInputNote } from "../../core/src/workflow-projection.js";
import { useControllerSelector } from "./use-controller-state.js";

/**
 * A store read that follows its selector at once. useControllerSelector
 * re-reads only on the next store change, so after a slot switch it would
 * keep the previous slot's comments until something else changed.
 */
function useFreshSelector(controller, selector) {
    const cache = React.useRef({ state: undefined, selector: undefined, value: undefined });
    const subscribe = React.useCallback((callback) => controller.subscribe(() => callback()), [controller]);
    const read = () => {
        const state = controller.getState();
        const held = cache.current;
        if (held.state === state && held.selector === selector) return held.value;
        const value = selector(state);
        cache.current = { state, selector, value };
        return value;
    };
    return React.useSyncExternalStore(subscribe, read, read);
}

/**
 * The comment script for the session canvas frame, loaded on first use: it
 * is large, and most portal starts never draw a canvas with comments.
 */
export function loadCanvasCommentScript() {
    return import("./canvas-comment-script.js").then((m) => m.CANVAS_COMMENT_SCRIPT);
}

export const COMMENT_MAX_ANCHOR_BYTES = 8192;
export const COMMENT_MAX_QUOTE = 1000;
export const COMMENT_MAX_TEXT = 4000;
export const COMMENT_MESSAGES_PER_SECOND = 20;
export const COMMENT_LIST_SIDE_MIN_PANE = 700;
export const COMMENT_UNDO_MS = 6000;
export const COMMENT_TOAST_MS = 3500;
const MAX_RESULTS = 500;
const RESULT_STATUSES = new Set(["exact", "approximate", "lost"]);
const RESULT_REASONS = new Set(["text-changed", "moved", "lost", "cleared"]);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const COMMENT_TIPS = {
    save: "Enter. Keeps the comment. The agent gets it when you send your saved comments.",
    send: "Ctrl+Enter (⌘+Enter on Mac). Saves the comment and sends it to the agent.",
    cancel: "Esc",
    on: "Turn comments on — for everyone who views this canvas",
    off: "Turn comments off — for everyone who views this canvas",
    readOnly: "Read only: you can view this session but not write to it. The session owner can give you write access.",
    workflow: "Read only: this session takes no messages from people while a Workflow runs it.",
};

// ── pure helpers (tested in Node) ────────────────────────────────────────────

function finite(value) {
    return typeof value === "number" && Number.isFinite(value);
}

function utf8Bytes(text) {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
    return unescape(encodeURIComponent(text)).length;
}

/**
 * A page rectangle in frame CSS pixels: finite, not negative, and inside the
 * frame's untransformed size (one pixel of rounding allowed). Null otherwise.
 */
export function validCommentRect(rect, bounds) {
    if (!rect || typeof rect !== "object") return null;
    const { x, y, width, height } = rect;
    if (![x, y, width, height].every(finite)) return null;
    if (x < 0 || y < 0 || width < 0 || height < 0) return null;
    const w = Number(bounds?.width) || 0;
    const h = Number(bounds?.height) || 0;
    if (!(w > 0 && h > 0)) return null;
    if (x + width > w + 1 || y + height > h + 1) return null;
    return { x, y, width, height };
}

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const validTarget = (t) => isObject(t) && typeof t.tag === "string" && t.tag.length > 0 && t.tag.length <= 32;
const validPoint = (p) => isObject(p) && validTarget(p.target) && Number.isSafeInteger(p.offset) && p.offset >= 0;

function validAnchor(anchor) {
    if (!isObject(anchor)) return false;
    if (anchor.kind === "part") { if (!validTarget(anchor.target)) return false; }
    else if (anchor.kind === "text") { if (!validPoint(anchor.start) || !validPoint(anchor.end)) return false; }
    else if (anchor.kind !== "canvas") return false;
    let json;
    try { json = JSON.stringify(anchor); } catch { return false; }
    return typeof json === "string" && utf8Bytes(json) <= COMMENT_MAX_ANCHOR_BYTES;
}

/**
 * Validate one page message of the comment script (design "Page channel").
 * Known types only; `gen` equal to the loaded document's generation; anchor
 * at most 8 KB; quote at most 1,000 characters; finite rectangles inside the
 * frame. Returns a clean copy or null.
 */
export function validateCommentFrameMessage(payload, { gen, bounds } = {}) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.gen !== gen) return null;
    if (payload.type === "canvas-comment-target") {
        if (!validAnchor(payload.anchor)) return null;
        if (typeof payload.quote !== "string" || payload.quote.length > COMMENT_MAX_QUOTE) return null;
        const rect = payload.rect == null ? null : validCommentRect(payload.rect, bounds);
        if (payload.rect != null && !rect) return null;
        return { type: payload.type, anchor: payload.anchor, quote: payload.quote, rect };
    }
    if (payload.type === "canvas-comment-open") {
        if (typeof payload.tid !== "string" || !ID_RE.test(payload.tid)) return null;
        return { type: payload.type, tid: payload.tid };
    }
    if (payload.type === "canvas-comment-resolved") {
        if (!Array.isArray(payload.results) || payload.results.length > MAX_RESULTS) return null;
        const results = [];
        for (const item of payload.results) {
            if (!item || typeof item !== "object" || typeof item.tid !== "string" || !ID_RE.test(item.tid)) return null;
            if (!RESULT_STATUSES.has(item.status)) return null;
            if (item.reason != null && !RESULT_REASONS.has(item.reason)) return null;
            const rect = item.rect == null ? null : validCommentRect(item.rect, bounds);
            if (item.rect != null && !rect) return null;
            results.push({ tid: item.tid, status: item.status, reason: item.reason ?? null, rect });
        }
        return { type: payload.type, results };
    }
    return null;
}

/** A sliding one-second window: at most `limit` accepted calls. */
export function createCommentRateLimiter(limit = COMMENT_MESSAGES_PER_SECOND, now = () => Date.now()) {
    const times = [];
    return () => {
        const t = now();
        while (times.length && t - times[0] >= 1000) times.shift();
        if (times.length >= limit) return false;
        times.push(t);
        return true;
    };
}

/**
 * Frame CSS pixels to overlay pixels. The scale is the live iframe's
 * transformed bounding width over its untransformed width, so the zoom
 * setting and a pinch count once.
 */
export function mapCommentRect(rect, { frameBox, frameWidth, overlayBox }) {
    if (!rect || !frameBox || !overlayBox || !(frameWidth > 0)) return null;
    const scale = frameBox.width / frameWidth;
    if (!finite(scale) || scale <= 0) return null;
    return {
        x: frameBox.left - overlayBox.left + rect.x * scale,
        y: frameBox.top - overlayBox.top + rect.y * scale,
        width: rect.width * scale,
        height: rect.height * scale,
        scale,
    };
}

/**
 * Where the box goes: below the target, or above it when there is no room,
 * kept inside the overlay. Without a target: centred near the top.
 */
export function placeCommentBox(target, { width, height, boxWidth, boxHeight, gap = 8 }) {
    const maxLeft = Math.max(gap, width - boxWidth - gap);
    if (!target) return { left: Math.max(gap, Math.round((width - boxWidth) / 2)), top: 12 };
    const left = Math.min(maxLeft, Math.max(gap, Math.round(target.x)));
    const below = target.y + target.height + gap;
    const above = target.y - gap - boxHeight;
    let top = below;
    if (below + boxHeight > height - gap && above >= gap) top = above;
    top = Math.min(Math.max(gap, Math.round(top)), Math.max(gap, height - boxHeight - gap));
    return { left, top };
}

/**
 * What a key in the comment box does (owner-accepted option A).
 * Enter saves for later; Shift+Enter and Alt+Enter add a line; Ctrl+Enter and
 * ⌘+Enter send now; Esc cancels. Nothing while an input method composes. On a
 * touch keyboard Return adds a line.
 */
export function commentKeyAction(event, { touch = false } = {}) {
    if (!event || event.isComposing || event.keyCode === 229) return null;
    if (event.key === "Escape") return "cancel";
    if (event.key !== "Enter") return null;
    if (event.ctrlKey || event.metaKey) return "send";
    if (event.shiftKey) return "newline-native";
    if (event.altKey) return "newline";
    if (touch) return "newline-native";
    return "save";
}

/** The person-facing words for a refused comment request. */
export function commentErrorText(result, { kind = "new" } = {}) {
    if (!result || result.ok) return null;
    switch (result.code) {
        case "QUOTA": return "This canvas has too many comments. Delete some to add more.";
        case "TOO_LARGE": return "This thread is too long. Start a new thread.";
        case "NOT_FOUND": return kind === "new" ? "This canvas is no longer there." : "This thread was deleted.";
        case "CONFLICT": if (/sending/i.test(String(result.error || ""))) return "This comment changed while it was being sent. Send again.";
            return kind === "edit" ? "This comment changed in another tab. Your text is kept." : (result.error || "Someone changed this at the same time. Try again.");
        case "OPTED_OUT": return "This canvas does not take comments.";
        case "FORBIDDEN": return "You cannot comment on this session.";
        case "UNAVAILABLE": return "This server does not support canvas comments.";
        case "NETWORK": return "The server did not confirm the comment. Your text is kept. Try again.";
        default: return result.error || "The comment was not saved. Try again.";
    }
}

function personName(person) {
    if (!person || typeof person !== "object") return "Someone";
    if (person.kind === "agent") return "Agent";
    return typeof person.label === "string" && person.label ? person.label : "Someone";
}

const TAG_LABELS = { tr: "Row", td: "Cell", th: "Cell", li: "List item", pre: "Code", blockquote: "Quote", figure: "Figure",
    p: "Paragraph", h1: "Heading", h2: "Heading", h3: "Heading", h4: "Heading", h5: "Heading", h6: "Heading" };

/** Where a thread points, in a few words: "Row: Canary · West US 3", a quote, or "Whole canvas". */
export function commentWhere(thread) {
    const anchor = thread?.effectiveAnchor ?? thread?.anchor;
    if (!anchor || anchor.kind === "canvas") return { label: "Whole canvas", quote: "" };
    const quote = typeof thread.quote === "string" ? thread.quote : "";
    if (anchor.kind === "part") {
        const target = anchor.target || {};
        const label = TAG_LABELS[target.tag] || "Part";
        const cells = Array.isArray(target.table?.cells) ? target.table.cells.filter(Boolean) : [];
        if (target.tag === "tr" && cells.length) return { label: `Row: ${cells.slice(0, 2).join(" · ")}`, quote: "" };
        return { label, quote };
    }
    return { label: "Text", quote };
}

/** The note a thread's page result earns: "Lost its anchor (rev 5)" and so on. */
export function commentResolutionNote(thread, result, { clearedRev = 0 } = {}) {
    const rev = Number(thread?.effectiveRev ?? thread?.rev) || 0;
    if (thread?.cleared || result?.reason === "cleared") return `Canvas cleared (rev ${Number(clearedRev) || rev})`;
    if (!result) return null;
    if (result.status === "lost") return `Lost its anchor (rev ${rev})`;
    if (result.status === "approximate") return result.reason === "moved" ? `Moved (rev ${rev})` : `Text changed (rev ${rev})`;
    return null;
}

/**
 * The header control's model. `null`: show nothing (no advert, opted out, or
 * nothing to read). A comment writer gets the bubble toggle and the count; a
 * read-only viewer gets one grey button that opens the list.
 */
export function commentHeaderModel(comments, { refused = false, optedOut = false } = {}) {
    if (!comments?.available || optedOut) return null;
    const count = comments.openCount || 0;
    const writer = comments.rights?.canComment === true && !refused;
    const on = comments.mode?.on === true;
    const known = Boolean(comments.loaded && !comments.loading) || Boolean(comments.error);
    if (refused && count === 0) return null;
    if (!known && count === 0) return { writer: false, on: false, count: 0, pending: true, tip: "Loading comments…" };
    if (writer) {
        return { writer: true, on, count, pending: false, showCount: on || count > 0, tip: on ? COMMENT_TIPS.off : COMMENT_TIPS.on };
    }
    const opening = count === 1 ? "1 open comment. " : `${count} open comments. `;
    return { writer: false, on, count, pending: false, showCount: count > 0,
        tip: comments.error && count === 0 ? "Comments could not be loaded." : opening + (refused ? COMMENT_TIPS.workflow : COMMENT_TIPS.readOnly) };
}

// ── glyphs ──────────────────────────────────────────────────────────────────

const svg = (viewBox, children, props = {}) => React.createElement("svg", { viewBox, "aria-hidden": "true", focusable: "false", ...props }, children);
export function CommentBubbleGlyph() {
    return svg("0 0 20 20", React.createElement("path", { d: "M3.5 4.5h13a1 1 0 011 1v7.5a1 1 0 01-1 1H9l-3.5 3v-3h-2a1 1 0 01-1-1V5.5a1 1 0 011-1z", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinejoin: "round" }));
}
function PenGlyph() {
    return svg("0 0 20 20", React.createElement("path", { d: "M13.5 3.5l3 3L7 16H4v-3z", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinejoin: "round" }));
}
function TrashGlyph() {
    return svg("0 0 20 20", React.createElement("path", { d: "M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" }));
}
function EyeGlyph() {
    return svg("0 0 20 20", React.createElement("g", { fill: "none", stroke: "currentColor", strokeWidth: 1.7 },
        React.createElement("path", { d: "M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" }),
        React.createElement("circle", { cx: 10, cy: 10, r: 2.3 })));
}
function CloseGlyph() {
    return svg("0 0 20 20", React.createElement("path", { d: "M5 5l10 10M15 5L5 15", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" }));
}

function Kbd({ children }) {
    return React.createElement("kbd", { className: "ps-cmt-kbd" }, children);
}

const TIP_CONTENT = {
    save: () => [React.createElement("b", { key: "b" }, "Save for later"), " — ", React.createElement(Kbd, { key: "k" }, "Enter"), ". Keeps the comment. The agent gets it when you send your saved comments."],
    send: () => [React.createElement("b", { key: "b" }, "Send now"), " — ", React.createElement(Kbd, { key: "k1" }, "Ctrl"), "+", React.createElement(Kbd, { key: "k2" }, "Enter"),
        " (", React.createElement(Kbd, { key: "k3" }, "⌘"), "+", React.createElement(Kbd, { key: "k4" }, "Enter"), " on Mac). Saves the comment and sends it to the agent."],
    cancel: () => [React.createElement("b", { key: "b" }, "Cancel"), " — ", React.createElement(Kbd, { key: "k" }, "Esc")],
};

function Tip({ children, up = false, align = "right" }) {
    return React.createElement("span", { className: `ps-cmt-tip${up ? " is-up" : ""}${align === "left" ? " is-left" : ""}`, role: "tooltip" }, children);
}

// ── the UI state of one canvas pane ─────────────────────────────────────────

function isTouchScreen() {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

function principalName(principal) {
    if (!principal || typeof principal !== "object") return "You";
    return principal.displayName || principal.name || principal.email || "You";
}

/**
 * The comment state of one canvas pane: what the header, the frame, the box
 * and the list share. Comment rows live in UI core; this holds only the box,
 * the list toggle, the toast and the page's latest resolution hints.
 */
export function useCanvasCommentsUi({ controller, view, mobile = false, visible = true }) {
    const sessionId = view?.sessionId || null;
    const slot = Number(view?.slot) || 1;
    const comments = useFreshSelector(controller, React.useCallback((state) => selectCanvasComments(state, sessionId, slot), [sessionId, slot]));
    const entry = useFreshSelector(controller, React.useCallback((state) => selectCanvasCommentSlot(state, sessionId, slot), [sessionId, slot]));
    const refused = useFreshSelector(controller, React.useCallback((state) => Boolean(sessionId && selectWorkflowInputNote(state, sessionId)), [sessionId]));
    const principal = useControllerSelector(controller, (state) => state?.auth?.principal || null);
    const optedOut = view?.comments === false;
    const available = comments.available === true && Boolean(sessionId) && !optedOut;
    const writer = available && comments.rights.canComment && !refused;

    const [listOpen, setListOpen] = React.useState(false);
    const [focusTid, setFocusTid] = React.useState(null);
    const [draft, setDraftState] = React.useState(null);
    const draftRef = React.useRef(null);
    const setDraft = React.useCallback((next) => {
        draftRef.current = typeof next === "function" ? next(draftRef.current) : next;
        setDraftState(draftRef.current);
    }, []);
    const [toast, setToast] = React.useState(null);
    const [results, setResults] = React.useState({ key: null, byTid: {} });
    const frameRef = React.useRef({ gen: 0, rev: 0, slot: 0, sessionId: null, getFrame: () => null });
    // The revision on screen for this slot: the promoted frame's, never a
    // newer one that is still loading.
    const shownRev = () => {
        const f = frameRef.current;
        return f.sessionId === sessionId && f.slot === slot && f.rev ? f.rev : 0;
    };

    // Load each slot's comments once it is shown; reconnects re-list in UI core.
    const loadedRef = React.useRef(new Set());
    React.useEffect(() => {
        if (!available || !visible || !controller?.loadCanvasComments) return;
        const key = `${sessionId}\u0000${slot}`;
        if (loadedRef.current.has(key)) return;
        loadedRef.current.add(key);
        controller.loadCanvasComments(sessionId, slot).catch(() => {});
    }, [available, visible, controller, sessionId, slot]);

    React.useEffect(() => {
        if (!toast) return undefined;
        const timer = setTimeout(() => setToast((current) => (current === toast ? null : current)), toast.ms || COMMENT_TOAST_MS);
        return () => clearTimeout(timer);
    }, [toast]);

    const showToast = React.useCallback((text, action = null, ms = COMMENT_TOAST_MS) => setToast({ text, action, ms, id: Math.random() }), []);

    const openDraft = React.useCallback((next) => {
        const current = draftRef.current;
        if (current?.busy) {
            showToast("Wait until the open comment is saved.");
            return false;
        }
        if (current && current.text.trim()) {
            showToast("Finish or cancel the open comment first.");
            return false;
        }
        setDraft({ text: "", error: null, busy: false, ...next });
        return true;
    }, [setDraft, showToast]);

    const resultKey = `${sessionId}\u0000${slot}\u0000${frameRef.current.gen}`;
    // A session that refuses people's input (a Workflow runs it) gets no
    // write control at all, whatever the item flags say.
    const rights = refused ? { ...comments.rights, canComment: false, canToggleMode: false, canResolve: false, canSend: false,
        canEditItem: () => false, canDeleteItem: () => false } : comments.rights;
    const ui = {
        controller, view, sessionId, slot, mobile, comments, entry, refused, optedOut, available, writer, rights, shownRev,
        principalName: principalName(principal),
        header: commentHeaderModel(comments, { refused, optedOut }),
        listOpen, setListOpen, focusTid, setFocusTid,
        draft, setDraft, draftRef, openDraft,
        toast, setToast, showToast,
        results: results.key === resultKey ? results.byTid : {},
        frameRef,
        // A touch keyboard's Return adds a line; a phone-sized window with a
        // hardware keyboard keeps option A.
        touch: isTouchScreen(),
    };

    ui.toggleMode = async () => {
        if (!writer) { setListOpen((open) => !open); return; }
        const on = !(comments.mode?.on === true);
        const rev = shownRev();
        if (!rev) { showToast("Wait until the canvas is on screen."); return; }
        const result = await controller.setCanvasCommentMode(sessionId, slot, { on, rev });
        if (result?.ok) {
            if (on) showToast("Comments are on for everyone viewing this canvas");
        } else {
            showToast(result?.code === "CONFLICT" ? "Someone else changed comments just now. Try again." : commentErrorText(result) || "Comments could not be changed.");
        }
    };
    ui.openList = () => {
        if (comments.error && !comments.threads.length) controller.loadCanvasComments(sessionId, slot).catch(() => {});
        setListOpen((open) => !open);
    };
    ui.sendSaved = async () => {
        const count = comments.mySaved.length;
        if (!count) return;
        const result = await controller.sendCanvasComments(sessionId, slot);
        if (!result?.ok) showToast(commentErrorText(result) || "Not sent.");
        else if (result.batchView?.status === "returned") showToast("Not delivered. Send again.");
        else if (result.batchView?.status === "claimed") showToast("Not confirmed yet. The comments show as queued until the agent gets them.");
        else showToast(count === 1 ? "1 comment sent to the agent" : `${count} comments sent to the agent`);
    };
    ui.sendBatchAgain = async (batch) => {
        const result = await controller.sendCanvasComments(sessionId, slot, { batch });
        if (!result?.ok) showToast(commentErrorText(result) || "Not sent.");
        else if (result.batchView?.status === "returned") showToast("Not delivered. Send again.");
    };
    ui.newWholeCanvas = () => {
        if (!writer) return;
        const rev = shownRev();
        if (!rev) { showToast("Wait until the canvas is on screen."); return; }
        openDraft({ kind: "new", sessionId, slot, tid: newCanvasCommentId(), anchor: { kind: "canvas" }, quote: "", rev, rect: null, gen: null });
    };
    ui.editItem = (thread, reply = null) => {
        if (!rights.canEditItem(thread, reply)) return;
        const item = reply || thread;
        openDraft({ kind: "edit", sessionId, slot, tid: thread.tid, rid: reply?.rid ?? null, text: item.text || "", original: item.text || "",
            expectRev: Number(thread.krev) || 0, quote: thread.quote || "", rev: Number(item.rev ?? thread.rev) || 0, rect: null, gen: null });
    };
    ui.replyTo = (thread) => {
        if (!writer) return;
        // A reply records the revision on screen; with none (a cleared canvas) the thread's own.
        openDraft({ kind: "reply", sessionId, slot, tid: thread.tid, rid: newCanvasCommentId(), quote: thread.quote || "", rev: shownRev() || Number(thread.rev) || 0, rect: null, gen: null });
    };
    ui.deleteItem = async (thread, reply = null) => {
        const result = await controller.deleteCanvasComment(sessionId, slot, { tid: thread.tid, rid: reply?.rid ?? null, expectRev: Number(thread.krev) || 0 });
        if (!result?.ok) showToast(commentErrorText(result, { kind: "edit" }) || "Not deleted.");
        return result;
    };
    ui.resolve = async (thread, resolved) => {
        const result = await controller.resolveCanvasComment(sessionId, slot, { tid: thread.tid, resolved });
        if (!result?.ok) showToast(commentErrorText(result, { kind: "edit" }) || "Not changed.");
    };

    // The page channel, from the live frame only (CanvasFrame checks the source).
    ui.onFrameMessage = (message) => {
        if (message.type === "canvas-comment-target") {
            if (!writer || comments.mode?.on !== true) return;
            const rev = shownRev();
            if (!rev) return;
            openDraft({ kind: "new", sessionId, slot, tid: newCanvasCommentId(), anchor: message.anchor, quote: message.quote,
                rev, rect: message.rect, gen: frameRef.current.gen });
            return;
        }
        if (message.type === "canvas-comment-open") {
            // Only a thread this slot holds.
            if (!comments.threads.some((t) => t.tid === message.tid)) return;
            setListOpen(true);
            setFocusTid(message.tid);
            return;
        }
        if (message.type === "canvas-comment-resolved") {
            const byTid = {};
            const known = new Set(comments.threads.map((t) => t.tid));
            for (const item of message.results) if (known.has(item.tid)) byTid[item.tid] = item;
            setResults({ key: `${sessionId}\u0000${slot}\u0000${frameRef.current.gen}`, byTid });
        }
    };

    // The state the page gets: anchors and counts, never text.
    const pageState = React.useMemo(() => {
        if (!available) return null;
        const state = canvasCommentPageState(entry, { gen: 0, docRev: 0, clearedRev: comments.clearedRev, available: true });
        return { on: state.on, canWrite: state.canWrite && !refused, clearedRev: state.clearedRev, threads: state.threads };
    }, [available, entry, comments.clearedRev, refused]);
    ui.frame = { inject: available, pageState, ref: frameRef, onMessage: ui.onFrameMessage, sessionId, slot };
    return ui;
}

// ── the frame bridge (runs inside CanvasFrame) ──────────────────────────────

/**
 * The comment half of the canvas frame bridge. It posts
 * `canvas-comments-state` into each newly promoted document with a new
 * generation, and accepts the script's three message types only from the live
 * frame of this session, with that generation, valid shapes and sizes, at
 * most 20 a second.
 */
export function useCanvasCommentFrameBridge({ comments, live, liveIframeElRef, postToCanvas, sessionId, slot = 1, visible = true }) {
    const genRef = React.useRef(0);
    const lastPostRef = React.useRef(null);
    const commentsRef = React.useRef(comments);
    commentsRef.current = comments;
    const visibleRef = React.useRef(visible);
    visibleRef.current = visible;
    const limiter = React.useMemo(() => createCommentRateLimiter(), []);

    React.useEffect(() => {
        if (!live) return;
        genRef.current += 1;
        lastPostRef.current = null;
        const ref = commentsRef.current?.ref;
        if (ref) {
            ref.current.gen = genRef.current;
            ref.current.rev = Number(live.rev) || 0;
            ref.current.slot = Number(slot) || 1;
            ref.current.sessionId = sessionId;
            ref.current.getFrame = () => liveIframeElRef.current;
        }
    }, [live, liveIframeElRef, sessionId, slot]);

    const pageState = comments?.inject ? comments.pageState : null;
    React.useEffect(() => {
        if (!live || !pageState) return;
        // The state must be this frame's: same session and slot.
        if (comments.sessionId !== sessionId || Number(comments.slot) !== Number(slot)) return;
        const frameEl = liveIframeElRef.current;
        if (!frameEl || frameEl.dataset.leftPage || frameEl.dataset.session !== sessionId || !frameEl.contentWindow) return;
        const message = { type: "canvas-comments-state", gen: genRef.current, docRev: Number(live.rev) || 0, ...pageState };
        const key = JSON.stringify(message);
        if (key === lastPostRef.current) return;
        lastPostRef.current = key;
        postToCanvas(frameEl.contentWindow, message);
    }, [live, pageState, liveIframeElRef, postToCanvas, sessionId, slot, comments?.sessionId, comments?.slot]);

    React.useEffect(() => {
        if (!comments?.inject || typeof window === "undefined") return undefined;
        const onMessage = (event) => {
            const payload = event.data;
            if (!payload || typeof payload !== "object" || typeof payload.type !== "string" || !payload.type.startsWith("canvas-comment-")) return;
            const frameEl = liveIframeElRef.current;
            if (!frameEl || event.source !== frameEl.contentWindow || frameEl.dataset.session !== sessionId || frameEl.dataset.leftPage) return;
            if (!visibleRef.current || !limiter()) return;
            const message = validateCommentFrameMessage(payload, { gen: genRef.current, bounds: { width: frameEl.offsetWidth, height: frameEl.offsetHeight } });
            const current = commentsRef.current;
            if (message && current?.sessionId === sessionId && Number(current?.slot) === Number(slot)) current.onMessage?.(message);
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, [comments?.inject, liveIframeElRef, sessionId, slot, limiter]);
}

// ── header ──────────────────────────────────────────────────────────────────

/** The split control: the bubble toggles the mode (writers); the count opens the list (everyone). */
export function CanvasCommentsHeaderControl({ ui, variant = "bar" }) {
    const model = ui?.header;
    if (!model) return null;
    const btn = variant === "strip" ? "ps-canvas-max-btn ps-cmt-strip-btn" : "ps-artifact-pane-btn";
    const countLabel = model.count === 1 ? "1 open comment" : `${model.count} open comments`;
    if (!model.writer) {
        return React.createElement("span", { className: `ps-cmt-control is-${variant}` },
            React.createElement("button", {
                type: "button",
                className: `${btn} ps-cmt-toggle is-readonly${ui.listOpen ? " is-open" : ""}`,
                onClick: model.pending ? undefined : ui.openList,
                disabled: model.pending,
                "aria-label": model.pending ? "Comments loading" : `Comments: ${countLabel}, read only`,
                "aria-expanded": ui.listOpen ? "true" : "false",
                "data-testid": "canvas-comments-toggle",
            }, React.createElement(CommentBubbleGlyph), model.showCount ? React.createElement("span", { className: "ps-cmt-count" }, model.count) : null,
            React.createElement(Tip, null, model.tip)));
    }
    return React.createElement("span", { className: `ps-cmt-control is-${variant}${model.on ? " is-on" : ""}` },
        React.createElement("button", {
            type: "button",
            className: `${btn} ps-cmt-toggle${model.on ? " is-on" : ""}`,
            onClick: () => { ui.toggleMode(); },
            "aria-pressed": model.on ? "true" : "false",
            "aria-label": model.on ? "Turn comments off for everyone" : "Turn comments on for everyone",
            "data-testid": "canvas-comments-toggle",
        }, React.createElement(CommentBubbleGlyph), React.createElement(Tip, null, model.tip)),
        model.showCount
            ? React.createElement("button", {
                type: "button",
                className: `${btn} ps-cmt-countbtn${model.on ? " is-on" : ""}${ui.listOpen ? " is-open" : ""}`,
                onClick: ui.openList,
                "aria-label": `${countLabel} — show the list`,
                "aria-expanded": ui.listOpen ? "true" : "false",
                "data-testid": "canvas-comments-count",
            }, model.count, React.createElement(Tip, null, `${countLabel}. Show the list.`))
            : null);
}

/** "Send N saved": sends only the signed-in person's saved comments on this slot. */
export function CanvasCommentsSendChip({ ui }) {
    const count = ui?.writer ? ui.comments.mySaved.length : 0;
    if (!count) return null;
    return React.createElement("button", {
        type: "button",
        className: "ps-cmt-chip",
        onClick: () => { ui.sendSaved(); },
        "data-testid": "canvas-comments-send-saved",
    }, `Send ${count} saved`, React.createElement(Tip, null, `Sends your ${count === 1 ? "saved comment" : `${count} saved comments`} to the agent in one message. Other people send theirs.`));
}

// ── the box ─────────────────────────────────────────────────────────────────

function useOverlayPlacement(ui, boxRef, overlayRef) {
    const [place, setPlace] = React.useState(null);
    const draft = ui.draft;
    React.useEffect(() => {
        if (!draft || ui.mobile || typeof window === "undefined") return undefined;
        let raf = 0;
        let last = "";
        const tick = () => {
            raf = requestAnimationFrame(tick);
            const overlay = overlayRef.current;
            const box = boxRef.current;
            if (!overlay || !box) return;
            const overlayBox = overlay.getBoundingClientRect();
            let target = null;
            if (draft.rect && draft.gen === ui.frameRef.current.gen && draft.slot === ui.slot) {
                const frameEl = ui.frameRef.current.getFrame?.();
                if (frameEl) target = mapCommentRect(draft.rect, { frameBox: frameEl.getBoundingClientRect(), frameWidth: frameEl.offsetWidth, overlayBox });
            }
            const next = placeCommentBox(target, { width: overlayBox.width, height: overlayBox.height, boxWidth: box.offsetWidth, boxHeight: box.offsetHeight });
            const key = `${next.left}:${next.top}`;
            if (key !== last) { last = key; setPlace(next); }
        };
        tick();
        return () => cancelAnimationFrame(raf);
    }, [draft?.rect, draft?.gen, draft?.slot, draft?.kind, draft?.tid, ui.mobile, ui.slot, !draft]);
    return place;
}

function CommentBox({ ui, overlayRef }) {
    const draft = ui.draft;
    const boxRef = React.useRef(null);
    const textRef = React.useRef(null);
    const place = useOverlayPlacement(ui, boxRef, overlayRef);
    React.useEffect(() => {
        if (!draft) return undefined;
        const focus = () => { try { textRef.current?.focus({ preventScroll: true }); } catch { /* best effort */ } };
        focus();
        // A click in the canvas frame can move focus into the frame after the
        // box opened; take it back once.
        const timer = setTimeout(() => { if (document.activeElement?.tagName === "IFRAME") focus(); }, 60);
        return () => clearTimeout(timer);
    }, [draft?.tid, draft?.rid, draft?.kind]);

    // A click outside: an empty box closes, a box with text stays.
    React.useEffect(() => {
        if (!draft || typeof document === "undefined") return undefined;
        const onDown = (event) => {
            const current = ui.draftRef.current;
            if (!current || current.text.trim() || current.busy) return;
            if (boxRef.current && boxRef.current.contains(event.target)) return;
            ui.setDraft(null);
        };
        // A click inside the canvas frame never reaches this document; the
        // window loses focus to the frame instead.
        const onBlur = () => setTimeout(() => {
            const current = ui.draftRef.current;
            if (!current || current.text.trim() || current.busy) return;
            if (document.activeElement?.tagName === "IFRAME") ui.setDraft(null);
        }, 0);
        document.addEventListener("pointerdown", onDown, true);
        window.addEventListener("blur", onBlur);
        return () => {
            document.removeEventListener("pointerdown", onDown, true);
            window.removeEventListener("blur", onBlur);
        };
    }, [Boolean(draft)]);

    if (!draft || draft.sessionId !== ui.sessionId) return null;
    const { controller } = ui;
    const kind = draft.kind;
    const update = (patch) => ui.setDraft((current) => (current ? { ...current, ...patch } : current));
    const cancel = () => {
        const current = ui.draftRef.current;
        if (current?.busy) return;
        ui.setDraft(null);
        if (current && current.kind !== "edit" && current.text.trim()) {
            ui.showToast("Draft discarded", { label: "Undo", run: () => { if (!ui.draftRef.current) ui.setDraft({ ...current, busy: false, error: null }); } }, COMMENT_UNDO_MS);
        }
    };
    const submit = async (send) => {
        const current = ui.draftRef.current;
        if (!current || current.busy) return;
        if (ui.refused) { update({ error: "This session takes no messages from people while a Workflow runs it. Your text is kept." }); return; }
        const text = current.text.trim();
        if (!text) { update({ error: "Write a comment first." }); return; }
        if (text.length > COMMENT_MAX_TEXT) { update({ error: `A comment is at most ${COMMENT_MAX_TEXT.toLocaleString()} characters.` }); return; }
        update({ busy: true, error: null });
        let result;
        let sent = send;
        if (current.kind === "new") {
            result = await controller.createCanvasComment(current.sessionId, current.slot, { tid: current.tid, anchor: current.anchor, quote: current.quote, rev: current.rev, text, send });
        } else if (current.kind === "reply") {
            result = await controller.replyCanvasComment(current.sessionId, current.slot, { tid: current.tid, rid: current.rid, rev: current.rev, text, send });
        } else {
            if (text !== (current.original || "").trim()) {
                result = await controller.editCanvasComment(current.sessionId, current.slot, { tid: current.tid, rid: current.rid, text, expectRev: current.expectRev });
                // The edit is saved: a retry of a failed send must not edit again.
                if (result?.ok) update({ original: text, expectRev: Number(result.thread?.krev) || current.expectRev });
            } else result = { ok: true };
            if (result.ok && send) {
                result = await controller.sendCanvasComments(current.sessionId, current.slot, { items: [{ tid: current.tid, rid: current.rid }] });
            }
            sent = send;
        }
        if (!result?.ok) {
            update({ busy: false, error: commentErrorText(result, { kind: current.kind }) });
            return;
        }
        ui.setDraft(null);
        const batch = result.batchView || null;
        if (sent && batch?.status === "returned") ui.showToast("Not delivered. Send again.");
        else if (sent && batch?.status === "claimed") ui.showToast("Not confirmed yet. The comment shows as queued until the agent gets it.");
        else if (sent) ui.showToast("Sent to the agent");
    };
    const remove = async () => {
        const current = ui.draftRef.current;
        if (!current || current.busy) return;
        update({ busy: true, error: null });
        const result = await controller.deleteCanvasComment(current.sessionId, current.slot, { tid: current.tid, rid: current.rid, expectRev: current.expectRev });
        if (!result?.ok) { update({ busy: false, error: commentErrorText(result, { kind: "edit" }) }); return; }
        ui.setDraft(null);
        ui.showToast("Comment deleted");
    };
    const onKeyDown = (event) => {
        const action = commentKeyAction(event.nativeEvent || event, { touch: ui.touch });
        if (!action || action === "newline-native") return;
        event.preventDefault();
        event.stopPropagation();
        if (action === "cancel") cancel();
        else if (action === "save") submit(false);
        else if (action === "send") submit(true);
        else if (action === "newline") {
            const el = event.currentTarget;
            const start = el.selectionStart ?? el.value.length;
            const end = el.selectionEnd ?? start;
            const value = el.value.slice(0, start) + "\n" + el.value.slice(end);
            update({ text: value });
            requestAnimationFrame(() => { try { el.selectionStart = el.selectionEnd = start + 1; } catch { /* gone */ } });
        }
    };
    const phone = ui.mobile;
    const who = kind === "edit" ? `Editing your saved ${draft.rid ? "reply" : "comment"} · rev ${draft.rev}`
        : kind === "reply" ? `${ui.principalName} · reply · rev ${draft.rev}`
            : `${ui.principalName} · on rev ${draft.rev}`;
    const slotNote = draft.slot !== ui.slot ? ` · canvas ${draft.slot}` : "";
    const quote = draft.quote ? `“${draft.quote}”` : kind === "new" ? "Whole canvas" : "";
    const button = (cls, label, onClick, tip, extra = {}) => React.createElement("button", {
        type: "button", className: cls, onClick, ...extra, disabled: draft.busy || extra.disabled === true,
    }, label, tip ? React.createElement(Tip, { up: true }, TIP_CONTENT[tip]()) : null);
    const refusedNote = ui.refused ? React.createElement("div", { className: "ps-cmt-error", role: "status" }, "This session takes no messages from people while a Workflow runs it.") : null;
    const body = React.createElement("div", {
        ref: boxRef,
        className: `ps-cmt-box${phone ? " is-sheet" : ""}`,
        role: "dialog",
        "aria-label": kind === "edit" ? "Edit comment" : kind === "reply" ? "Reply" : "New comment",
        "data-testid": "canvas-comment-box",
        // Until the first placement the box is transparent, not hidden: a
        // hidden textarea cannot take focus.
        style: phone ? undefined : place ? { left: `${place.left}px`, top: `${place.top}px` } : { opacity: 0 },
        onKeyDown: (event) => {
            if (event.key !== "Escape" || event.target?.tagName === "TEXTAREA") return;
            event.preventDefault();
            event.stopPropagation();
            cancel();
        },
    },
    phone ? React.createElement("div", { className: "ps-cmt-grab", "aria-hidden": "true" }) : null,
    React.createElement("div", { className: "ps-cmt-who" }, who + slotNote),
    quote ? React.createElement("div", { className: "ps-cmt-quote" }, quote) : null,
    React.createElement("textarea", {
        ref: textRef,
        className: "ps-cmt-text",
        value: draft.text,
        readOnly: draft.busy,
        rows: 3,
        maxLength: COMMENT_MAX_TEXT,
        placeholder: kind === "reply" ? "Reply…" : "Comment…",
        "aria-label": kind === "reply" ? "Reply text" : "Comment text",
        enterKeyHint: phone ? "enter" : undefined,
        onChange: (event) => update({ text: event.target.value, error: null }),
        onKeyDown,
    }),
    draft.error ? React.createElement("div", { className: "ps-cmt-error", role: "alert" }, draft.error) : refusedNote,
    React.createElement("div", { className: "ps-cmt-row" },
        button("ps-cmt-link", "Cancel", cancel, "cancel"),
        kind === "edit"
            ? React.createElement("button", { type: "button", className: "ps-cmt-del", onClick: remove, disabled: draft.busy, "aria-label": "Delete comment", title: "Delete" }, React.createElement(TrashGlyph))
            : null,
        React.createElement("span", { className: "ps-cmt-spacer" }),
        button("ps-cmt-btn", kind === "edit" || phone ? "Save" : "Save for later", () => submit(false), "save", ui.refused ? { disabled: true } : {}),
        button("ps-cmt-btn is-primary", "Send now", () => submit(true), "send", ui.refused ? { disabled: true } : {})));
    return body;
}

// ── the list ────────────────────────────────────────────────────────────────

function StatusBadge({ status }) {
    if (status === "sent") return React.createElement("span", { className: "ps-cmt-badge is-sent" }, "sent");
    if (status === "queued") return React.createElement("span", { className: "ps-cmt-badge is-queued" }, "queued");
    return React.createElement("span", { className: "ps-cmt-badge is-saved" }, "saved");
}

function ItemActions({ ui, thread, reply = null }) {
    const [confirm, setConfirm] = React.useState(false);
    const rights = ui.rights || ui.comments.rights;
    const canEdit = rights.canEditItem(thread, reply);
    const canDelete = rights.canDeleteItem(thread, reply);
    if (!canEdit && !canDelete) return null;
    const own = canEdit;
    if (confirm) {
        return React.createElement("span", { className: "ps-cmt-act is-confirm" },
            React.createElement("button", { type: "button", className: "ps-cmt-link is-danger", onClick: () => { setConfirm(false); ui.deleteItem(thread, reply); } }, reply ? "Delete reply" : "Delete thread"),
            React.createElement("button", { type: "button", className: "ps-cmt-link", onClick: () => setConfirm(false) }, "Keep"));
    }
    return React.createElement("span", { className: "ps-cmt-act" },
        canEdit ? React.createElement("button", { type: "button", className: "ps-cmt-ic", onClick: () => ui.editItem(thread, reply), "aria-label": "Edit", title: "Edit" }, React.createElement(PenGlyph)) : null,
        canDelete ? React.createElement("button", {
            type: "button", className: "ps-cmt-ic", "aria-label": "Delete", title: "Delete",
            onClick: () => { if (own) ui.deleteItem(thread, reply); else setConfirm(true); },
        }, React.createElement(TrashGlyph)) : null);
}

function ThreadCard({ ui, thread, focused }) {
    const ref = React.useRef(null);
    React.useEffect(() => {
        if (focused && ref.current?.scrollIntoView) ref.current.scrollIntoView({ block: "nearest" });
    }, [focused]);
    const result = ui.results[thread.tid] || null;
    const note = commentResolutionNote(thread, result, { clearedRev: ui.comments.clearedRev });
    const lost = thread.cleared || result?.status === "lost";
    const where = lost ? { label: "Whole canvas", quote: thread.quote || "" } : commentWhere(thread);
    const rights = ui.rights || ui.comments.rights;
    const writer = ui.writer;
    const editRoot = rights.canEditItem(thread);
    return React.createElement("article", {
        ref,
        className: `ps-cmt-thread${focused ? " is-focused" : ""}${thread.open ? "" : " is-resolved"}`,
        "data-tid": thread.tid,
        "data-testid": "canvas-comment-thread",
    },
    React.createElement("div", { className: "ps-cmt-meta" },
        React.createElement("span", { className: "ps-cmt-author" }, personName(thread.author)),
        " · ", React.createElement(StatusBadge, { status: thread.status }),
        React.createElement(ItemActions, { ui, thread })),
    React.createElement("div", { className: "ps-cmt-where" }, where.label,
        note ? React.createElement("span", { className: "ps-cmt-note" }, note) : null),
    where.quote ? React.createElement("div", { className: `ps-cmt-qq${lost ? " is-lost" : ""}` }, `“${where.quote}”`) : null,
    React.createElement("div", {
        className: `ps-cmt-body${editRoot ? " is-editable" : ""}`,
        ...(editRoot ? { role: "button", tabIndex: 0, onClick: () => ui.editItem(thread), onKeyDown: (e) => { if (e.key === "Enter") ui.editItem(thread); } } : {}),
    }, thread.text || ""),
    thread.replies.map((reply) => React.createElement("div", { key: reply.rid, className: "ps-cmt-reply", "data-rid": reply.rid },
        React.createElement("div", { className: "ps-cmt-meta" },
            React.createElement("span", { className: reply.author?.kind === "agent" ? "ps-cmt-agent" : "ps-cmt-author" }, personName(reply.author)),
            ` · rev ${Number(reply.rev) || 0}`,
            reply.author?.kind === "agent" ? null : [" · ", React.createElement(StatusBadge, { key: "s", status: reply.status })],
            React.createElement(ItemActions, { ui, thread, reply })),
        React.createElement("div", {
            className: `ps-cmt-body${rights.canEditItem(thread, reply) ? " is-editable" : ""}`,
            ...(rights.canEditItem(thread, reply) ? { role: "button", tabIndex: 0, onClick: () => ui.editItem(thread, reply) } : {}),
        }, reply.text || ""))),
    writer
        ? React.createElement("div", { className: "ps-cmt-foot" },
            thread.open ? React.createElement("button", { type: "button", className: "ps-cmt-link", onClick: () => ui.replyTo(thread) }, "Reply…") : null,
            React.createElement("button", { type: "button", className: "ps-cmt-link", onClick: () => ui.resolve(thread, thread.open) }, thread.open ? "Resolve" : "Reopen"))
        : null);
}

function BatchNotices({ ui }) {
    const notices = [];
    for (const batch of ui.comments.batches) {
        const action = canvasCommentBatchAction(batch);
        if (!action) continue;
        const n = Array.isArray(batch.items) ? batch.items.length : 0;
        const what = n === 1 ? "1 comment" : `${n} comments`;
        notices.push(React.createElement("div", { key: batch.batch, className: "ps-cmt-batch", role: "status" },
            React.createElement("span", null, action === "send-again-new" ? `${what}: Not delivered. Send again.` : `${what}: Not confirmed.`),
            ui.writer ? React.createElement("button", { type: "button", className: "ps-cmt-link", onClick: () => ui.sendBatchAgain(batch.batch) }, "Send again") : null));
    }
    return notices.length ? React.createElement("div", { className: "ps-cmt-batches" }, notices) : null;
}

function CommentList({ ui, overlay }) {
    const [showResolved, setShowResolved] = React.useState(false);
    const threads = ui.comments.threads;
    const open = threads.filter((t) => t.open);
    const resolved = threads.filter((t) => !t.open);
    React.useEffect(() => {
        if (ui.focusTid && resolved.some((t) => t.tid === ui.focusTid)) setShowResolved(true);
    }, [ui.focusTid]);
    const readOnly = !ui.writer;
    return React.createElement("aside", {
        className: `ps-cmt-list${overlay ? " is-overlay" : ""}`,
        "aria-label": "Canvas comments",
        "data-testid": "canvas-comments-list",
    },
    React.createElement("div", { className: "ps-cmt-list-head" },
        React.createElement("b", null, `${open.length} open`),
        resolved.length
            ? React.createElement("button", { type: "button", className: "ps-cmt-link", onClick: () => setShowResolved((v) => !v), "aria-expanded": showResolved ? "true" : "false" }, `${resolved.length} resolved`)
            : null,
        readOnly ? React.createElement("span", { className: "ps-cmt-ro", title: ui.refused ? COMMENT_TIPS.workflow : COMMENT_TIPS.readOnly }, React.createElement(EyeGlyph), "Read only") : null,
        React.createElement("span", { className: "ps-cmt-spacer" }),
        ui.mobile ? React.createElement(CanvasCommentsSendChip, { ui }) : null,
        React.createElement("button", { type: "button", className: "ps-cmt-ic", onClick: () => ui.setListOpen(false), "aria-label": "Close the comment list", title: "Close" }, React.createElement(CloseGlyph))),
    React.createElement("div", { className: "ps-cmt-list-body" },
        ui.writer && ui.view?.exists
            ? React.createElement("button", { type: "button", className: "ps-cmt-whole", onClick: ui.newWholeCanvas }, "Comment on the whole canvas")
            : null,
        React.createElement(BatchNotices, { ui }),
        ui.comments.error ? React.createElement("div", { className: "ps-cmt-error", role: "alert" }, ui.comments.error) : null,
        open.length === 0 && !ui.comments.loading && !ui.comments.error
            ? React.createElement("p", { className: "ps-cmt-empty" }, ui.writer
                ? (ui.comments.mode?.on ? "No open comments. Point at a part of the canvas or select text to comment." : "No open comments. Turn comments on to comment on parts of the canvas.")
                : "No open comments.")
            : null,
        open.map((thread) => React.createElement(ThreadCard, { key: thread.tid, ui, thread, focused: ui.focusTid === thread.tid })),
        resolved.length && showResolved
            ? React.createElement(React.Fragment, null,
                React.createElement("div", { className: "ps-cmt-section" }, "Resolved"),
                resolved.map((thread) => React.createElement(ThreadCard, { key: thread.tid, ui, thread, focused: ui.focusTid === thread.tid })))
            : null));
}

function CommentToast({ ui }) {
    const toast = ui.toast;
    if (!toast) return null;
    return React.createElement("div", { className: "ps-cmt-toast", role: "status", "data-testid": "canvas-comments-toast" },
        React.createElement("span", null, toast.text),
        toast.action
            ? React.createElement("button", { type: "button", className: "ps-cmt-toast-action", onClick: () => { ui.setToast(null); toast.action.run(); } }, toast.action.label)
            : null);
}

function useWidth(ref) {
    const [width, setWidth] = React.useState(0);
    React.useEffect(() => {
        const el = ref.current;
        if (!el || typeof ResizeObserver === "undefined") return undefined;
        const observer = new ResizeObserver(() => setWidth(el.getBoundingClientRect().width));
        observer.observe(el);
        setWidth(el.getBoundingClientRect().width);
        return () => observer.disconnect();
    }, [ref]);
    return width;
}

/**
 * Wraps the canvas frame (or the blank canvas): the frame area with the box
 * and the toast over it, and the thread list beside it — a 250-pixel side
 * panel, or an overlay when the pane is narrower than 700 pixels. The element
 * tree is the same with comments on, off or unavailable, so the frame is never
 * remounted by a change here.
 */
export function CanvasCommentsSurface({ ui, children }) {
    const rootRef = React.useRef(null);
    const overlayRef = React.useRef(null);
    const width = useWidth(rootRef);
    const active = Boolean(ui?.available);
    const overlayList = width > 0 && width < COMMENT_LIST_SIDE_MIN_PANE;
    const listShown = active && ui.listOpen;
    return React.createElement("div", {
        ref: rootRef,
        className: `ps-cmt-surface${listShown && !overlayList ? " has-side-list" : ""}`,
    },
    React.createElement("div", { className: "ps-cmt-frame-area" },
        children,
        active
            ? React.createElement("div", { ref: overlayRef, className: "ps-cmt-overlay" },
                React.createElement(CommentBox, { ui, overlayRef }),
                React.createElement(CommentToast, { ui }))
            : null,
        listShown && overlayList ? React.createElement(CommentList, { ui, overlay: true }) : null),
    listShown && !overlayList ? React.createElement(CommentList, { ui, overlay: false }) : null);
}
