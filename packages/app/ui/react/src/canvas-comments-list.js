// The canvas comment thread list (design "Comment Box and Keyboard",
// mock-up v2 step 5): open and resolved counts, badges, edit and delete for
// one's own saved items, replies, resolve, and "Send again" for a batch the
// queue refused or for items edited after a delivered send. Loaded on first
// open, outside the startup bundle.
import React from "react";
import { canvasCommentBatchAction, canvasCommentBatchEdited, canvasCommentItemKey } from "../../core/src/canvas-comments.js";
import {
    CanvasCommentsSendChip, CloseGlyph, COMMENT_TIPS, commentResolutionNote, commentSendOutcomeText, commentWhere, EyeGlyph, PenGlyph, personName, TrashGlyph,
} from "./canvas-comments-layer.js";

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
    // Item key -> shown status, for the items edited after a delivered send that are still saved.
    const statusOf = new Map();
    for (const thread of ui.comments.threads) {
        statusOf.set(canvasCommentItemKey(thread.tid), thread.status);
        for (const reply of thread.replies) statusOf.set(canvasCommentItemKey(thread.tid, reply.rid), reply.status);
    }
    for (const batch of ui.comments.batches) {
        const action = canvasCommentBatchAction(batch);
        if (!action) continue;
        let text;
        if (action === "send-again-edited") {
            const edited = canvasCommentBatchEdited(batch).filter((key) => statusOf.get(key) === "saved");
            if (!edited.length) continue;
            text = commentSendOutcomeText({ status: "delivered", edited });
        } else {
            const n = Array.isArray(batch.items) ? batch.items.length : 0;
            const what = n === 1 ? "1 comment" : `${n} comments`;
            text = action === "send-again-new" ? `${what}: Not delivered. Send again.` : `${what}: Not confirmed.`;
        }
        notices.push(React.createElement("div", { key: batch.batch, className: "ps-cmt-batch", role: "status" },
            React.createElement("span", null, text),
            ui.writer ? React.createElement("button", { type: "button", className: "ps-cmt-link", onClick: () => ui.sendBatchAgain(batch.batch) }, "Send again") : null));
    }
    return notices.length ? React.createElement("div", { className: "ps-cmt-batches" }, notices) : null;
}

export function CommentList({ ui, overlay }) {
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
