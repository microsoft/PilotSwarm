// The canvas comment box (design "Comment Box and Keyboard", mock-up v2
// steps 4 and 6): a new comment, a reply, or an edit of one's own saved item.
// Loaded on first open, outside the startup bundle.
import React from "react";
import {
    COMMENT_MAX_TEXT, COMMENT_UNDO_MS, TIP_CONTENT, Tip, TrashGlyph, commentErrorText, commentKeyAction, mapCommentRect, placeCommentBox, principalName, submitCommentDraft,
} from "./canvas-comments-layer.js";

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

export function CommentBox({ ui, overlayRef }) {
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
        const outcome = await submitCommentDraft(controller, { ...current, text }, { send });
        if (!outcome.close) {
            update(outcome.draft);
            return;
        }
        ui.setDraft(null);
        if (outcome.toast) ui.showToast(outcome.toast);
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

