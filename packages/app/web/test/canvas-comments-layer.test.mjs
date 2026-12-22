// The portal's canvas comment layer (design "Comment Mode", "Comment Script"
// page channel and geometry, "Comment Box and Keyboard"; mock-up v2).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    CanvasCommentsHeaderControl, CanvasCommentsSendChip, CanvasCommentsSurface, commentErrorText, commentHeaderModel,
    commentKeyAction, commentResolutionNote, commentWhere, createCommentRateLimiter, mapCommentRect, placeCommentBox,
    validateCommentFrameMessage, commentSendOutcomeText, commentSendSavedText, submitCommentDraft,
} from "../../ui/react/src/canvas-comments-layer.js";
import * as layer from "../../ui/react/src/canvas-comments-layer.js";
import * as shell from "../../ui/react/src/canvas-comments-shell.js";
import { CommentList } from "../../ui/react/src/canvas-comments-list.js";
import { createInitialState } from "../../ui/core/src/state.js";
import { appReducer } from "../../ui/core/src/reducer.js";
import { selectCanvasComments } from "../../ui/core/src/canvas-comments.js";

const APP = readFileSync(fileURLToPath(new URL("../../ui/react/src/web-app.js", import.meta.url)), "utf8");
const bounds = { width: 600, height: 400 };
const target = (over = {}) => ({ type: "canvas-comment-target", gen: 3, anchor: { kind: "part", target: { tag: "p", text: "x", hash: "h" } }, quote: "x", rect: { x: 10, y: 20, width: 100, height: 18 }, ...over });

test("page messages: known types with the loaded document's generation only", () => {
    assert.ok(validateCommentFrameMessage(target(), { gen: 3, bounds }));
    assert.equal(validateCommentFrameMessage(target(), { gen: 4, bounds }), null, "an older document");
    assert.equal(validateCommentFrameMessage(target({ gen: "3" }), { gen: 3, bounds }), null);
    assert.equal(validateCommentFrameMessage({ ...target(), type: "canvas-comment-put" }, { gen: 3, bounds }), null);
    assert.deepEqual(validateCommentFrameMessage({ type: "canvas-comment-open", gen: 3, tid: "lq3k9x2a7f" }, { gen: 3, bounds }),
        { type: "canvas-comment-open", tid: "lq3k9x2a7f" });
    assert.equal(validateCommentFrameMessage({ type: "canvas-comment-open", gen: 3, tid: "<b>" }, { gen: 3, bounds }), null);
});

test("page messages: anchor at most 8 KB, quote at most 1,000 characters, known anchor kinds", () => {
    const big = { kind: "part", target: { tag: "p", text: "é".repeat(4100), hash: "h" } };
    assert.equal(validateCommentFrameMessage(target({ anchor: big }), { gen: 3, bounds }), null, "UTF-8 bytes count");
    assert.equal(validateCommentFrameMessage(target({ quote: "q".repeat(1001) }), { gen: 3, bounds }), null);
    assert.ok(validateCommentFrameMessage(target({ quote: "q".repeat(1000) }), { gen: 3, bounds }));
    assert.equal(validateCommentFrameMessage(target({ anchor: { kind: "html" } }), { gen: 3, bounds }), null);
    assert.equal(validateCommentFrameMessage(target({ quote: 7 }), { gen: 3, bounds }), null);
    // Each anchor kind carries its own parts.
    assert.equal(validateCommentFrameMessage(target({ anchor: { kind: "part" } }), { gen: 3, bounds }), null);
    assert.equal(validateCommentFrameMessage(target({ anchor: { kind: "text", start: { target: { tag: "p" }, offset: 0 } } }), { gen: 3, bounds }), null);
    const point = (offset) => ({ target: { tag: "p", hash: "h" }, offset });
    assert.ok(validateCommentFrameMessage(target({ anchor: { kind: "text", start: point(0), end: point(4), prefix: "", suffix: "" } }), { gen: 3, bounds }));
    assert.equal(validateCommentFrameMessage(target({ anchor: { kind: "text", start: point(-1), end: point(4) } }), { gen: 3, bounds }), null);
});

test("page messages: rectangles are finite and inside the frame", () => {
    for (const rect of [{ x: NaN, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: Infinity, height: 1 }, { x: -1, y: 0, width: 1, height: 1 },
        { x: 550, y: 0, width: 60, height: 1 }, { x: 0, y: 390, width: 1, height: 20 }, { x: "1", y: 0, width: 1, height: 1 }]) {
        assert.equal(validateCommentFrameMessage(target({ rect }), { gen: 3, bounds }), null, JSON.stringify(rect));
    }
    assert.ok(validateCommentFrameMessage(target({ rect: { x: 500, y: 382, width: 100, height: 18 } }), { gen: 3, bounds }));
    const resolved = { type: "canvas-comment-resolved", gen: 3, results: [{ tid: "a1", status: "lost", reason: "lost", rect: null }, { tid: "a2", status: "exact", rect: { x: 1, y: 1, width: 5, height: 5 } }] };
    assert.equal(validateCommentFrameMessage(resolved, { gen: 3, bounds }).results.length, 2);
    assert.equal(validateCommentFrameMessage({ ...resolved, results: [{ tid: "a1", status: "gone" }] }, { gen: 3, bounds }), null);
    assert.equal(validateCommentFrameMessage({ ...resolved, results: [{ tid: "a1", status: "exact", rect: { x: 0, y: 0, width: 900, height: 1 } }] }, { gen: 3, bounds }), null);
});

test("at most 20 page messages a second", () => {
    let now = 1000;
    const allow = createCommentRateLimiter(20, () => now);
    let accepted = 0;
    for (let i = 0; i < 30; i++) if (allow()) accepted++;
    assert.equal(accepted, 20);
    now += 1000;
    assert.equal(allow(), true);
});

test("geometry: frame pixels map through zoom and pinch once", () => {
    // Zoom 2 makes the frame's layout 300 px wide and its box 600 px; a pinch of 1.5 makes it 900 px.
    const mapped = mapCommentRect({ x: 10, y: 20, width: 30, height: 10 }, {
        frameBox: { left: 100, top: 50, width: 900, height: 600 }, frameWidth: 300, overlayBox: { left: 80, top: 40 },
    });
    assert.deepEqual(mapped, { x: 20 + 30, y: 10 + 60, width: 90, height: 30, scale: 3 });
    assert.equal(mapCommentRect(null, { frameBox: {}, frameWidth: 1, overlayBox: {} }), null);
});

test("the box goes below its target, above it when there is no room, and stays inside", () => {
    const size = { width: 800, height: 600, boxWidth: 310, boxHeight: 180 };
    assert.deepEqual(placeCommentBox({ x: 40, y: 100, width: 50, height: 20 }, size), { left: 40, top: 128 });
    assert.deepEqual(placeCommentBox({ x: 40, y: 500, width: 50, height: 20 }, size), { left: 40, top: 312 });
    assert.equal(placeCommentBox({ x: 700, y: 10, width: 50, height: 20 }, size).left, 800 - 310 - 8);
    assert.deepEqual(placeCommentBox(null, size), { left: 245, top: 12 });
});

test("keyboard option A", () => {
    const k = (key, mods = {}, opts) => commentKeyAction({ key, ...mods }, opts);
    assert.equal(k("Enter"), "save");
    assert.equal(k("Enter", { shiftKey: true }), "newline-native");
    assert.equal(k("Enter", { altKey: true }), "newline");
    assert.equal(k("Enter", { ctrlKey: true }), "send");
    assert.equal(k("Enter", { metaKey: true }), "send");
    assert.equal(k("Escape"), "cancel");
    assert.equal(k("Enter", { isComposing: true }), null, "an input method is composing");
    assert.equal(k("Enter", { keyCode: 229 }), null);
    assert.equal(k("Enter", {}, { touch: true }), "newline-native", "touch keyboard Return adds a line");
    assert.equal(k("Enter", { ctrlKey: true }, { touch: true }), "send");
    assert.equal(k("a"), null);
});

test("refusals read as the design words", () => {
    assert.equal(commentErrorText({ ok: false, code: "QUOTA" }), "This canvas has too many comments. Delete some to add more.");
    assert.equal(commentErrorText({ ok: false, code: "TOO_LARGE" }), "This thread is too long. Start a new thread.");
    assert.equal(commentErrorText({ ok: false, code: "NOT_FOUND" }, { kind: "reply" }), "This thread was deleted.");
    assert.equal(commentErrorText({ ok: true }), null);
    assert.equal(commentErrorText({ ok: false, code: "CONFLICT", error: "changed while sending. Send again" }), "This comment changed while it was being sent. Send again.");
});

test("where a thread points, and its notes", () => {
    assert.equal(commentWhere({ anchor: { kind: "canvas" } }).label, "Whole canvas");
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "tr", table: { cells: ["Canary", "West US 3", "Jan 6"] } } } }).label, "Row: Canary · West US 3");
    assert.deepEqual(commentWhere({ anchor: { kind: "text" }, quote: "stays behind a flag" }), { label: "Text", quote: "stays behind a flag" });
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "svg", id: "lifecycle" } } }).label, "Diagram");
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "text" } } }).label, "Diagram label");
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "dd" } } }).label, "Value");
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "section", id: "kpis" } } }).label, "Section");
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "g", id: "n-orch", part: { svg: "#lifecycle", name: "orchestrator" } } } }).label, "Part: orchestrator");
    assert.equal(commentWhere({ anchor: { kind: "part", target: { tag: "marquee" } } }).label, "Part");
    assert.equal(commentResolutionNote({ rev: 5 }, { status: "lost" }), "Lost its anchor (rev 5)");
    assert.equal(commentResolutionNote({ rev: 5 }, { status: "approximate", reason: "moved" }), "Moved (rev 5)");
    assert.equal(commentResolutionNote({ rev: 5 }, { status: "approximate", reason: "text-changed" }), "Text changed (rev 5)");
    assert.equal(commentResolutionNote({ rev: 3, cleared: true }, null), "Canvas cleared (rev 3)");
    assert.equal(commentResolutionNote({ rev: 3, cleared: true }, null, { clearedRev: 7 }), "Canvas cleared (rev 7)", "the clear's revision");
    assert.equal(commentResolutionNote({ rev: 5 }, { status: "exact" }), null);
});

// ── rendering ──────────────────────────────────────────────────────────────

const person = (id) => ({ kind: "user", id, label: id });
function threadRow(tid, over = {}) {
    return { tid, krev: 1, v: 1, anchor: { kind: "text" }, quote: "stays behind a flag", rev: 5, createdAt: `2026-12-08T00:00:0${tid.at(-1)}Z`,
        author: person("Alexey"), text: "Which flag?", sent: 0, replies: [], resolved: false, canEdit: true, canDelete: true, ...over };
}

function commentsFor(threads, { canComment = true, on = true, available = true, batches = [] } = {}) {
    let state = createInitialState();
    if (available) state = appReducer(state, { type: "canvasComments/available", available: true });
    state = appReducer(state, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads, me: { canComment }, mode: { on, setRev: 5, krev: 2 }, batches, replace: true });
    return selectCanvasComments(state, "s1", 1);
}

function fakeUi(comments, over = {}) {
    const header = commentHeaderModel(comments, over);
    return { comments, header, layer, writer: comments.rights.canComment && !over.refused, refused: false, listOpen: false, results: {}, view: { exists: true },
        mobile: false, sessionId: "s1", slot: 1, available: comments.available, draft: null, focusTid: null, toast: null, frameRef: { current: { gen: 1 } },
        toggleMode() {}, openList() {}, setListOpen() {}, editItem() {}, deleteItem() {}, replyTo() {}, resolve() {}, newWholeCanvas() {}, sendSaved() {}, sendBatchAgain() {},
        ...over };
}

const render = (el) => renderToStaticMarkup(el);

test("header model: no advert or an opted-out draw shows nothing", () => {
    assert.equal(commentHeaderModel(commentsFor([], { available: false })), null);
    assert.equal(commentHeaderModel(commentsFor([]), { optedOut: true }), null);
    assert.equal(commentHeaderModel(commentsFor([]), { refused: true }), null, "a Workflow-run session with no threads");
    const refused = commentHeaderModel(commentsFor([threadRow("aaaaaa0001")]), { refused: true });
    assert.equal(refused.writer, false);
    assert.match(refused.tip, /Workflow/);
});

test("header: a writer gets the blue split toggle with the count", () => {
    const html = render(React.createElement(CanvasCommentsHeaderControl, { ui: fakeUi(commentsFor([threadRow("aaaaaa0001"), threadRow("aaaaaa0002")])) }));
    assert.match(html, /aria-pressed="true"/);
    assert.match(html, /ps-cmt-control is-bar is-on/);
    assert.match(html, /data-testid="canvas-comments-count"[^>]*>2</);
    assert.match(html, /Turn comments off/);
    const off = render(React.createElement(CanvasCommentsHeaderControl, { ui: fakeUi(commentsFor([], { on: false })) }));
    assert.match(off, /aria-pressed="false"/);
    assert.doesNotMatch(off, /canvas-comments-count/, "nothing to count while off and empty");
    assert.match(off, /Turn comments on — for everyone who views this canvas/);
});

test("header: a read-only viewer gets one grey button with 'Read only'", () => {
    const html = render(React.createElement(CanvasCommentsHeaderControl, { ui: fakeUi(commentsFor([threadRow("aaaaaa0001", { canEdit: false, canDelete: false })], { canComment: false })) }));
    assert.match(html, /is-readonly/);
    assert.doesNotMatch(html, /aria-pressed/);
    assert.match(html, /1 open comment\. Read only: you can view this session but not write to it\./);
});

test("Send N saved counts only my saved items", () => {
    const comments = commentsFor([
        threadRow("aaaaaa0001"),
        threadRow("aaaaaa0002"),
        threadRow("aaaaaa0003", { canEdit: false, author: person("Dana") }),
        threadRow("aaaaaa0004", { sent: 1, status: "sent" }),
    ]);
    assert.match(render(React.createElement(CanvasCommentsSendChip, { ui: fakeUi(comments) })), />Send 2 saved</);
    assert.equal(render(React.createElement(CanvasCommentsSendChip, { ui: fakeUi(commentsFor([threadRow("aaaaaa0001", { canEdit: false })])) })), "");
});

test("F-5: Send N saved names at most 300, and the rest wait for the next send", () => {
    const many = commentsFor(Array.from({ length: 305 }, (_, i) => threadRow(`t${String(i).padStart(9, "0")}`)));
    assert.equal(many.mySaved.length, 305);
    const html = render(React.createElement(CanvasCommentsSendChip, { ui: fakeUi(many) }));
    assert.match(html, />Send 300 saved</);
    assert.match(html, /5 more stay saved/);
    assert.equal(commentSendSavedText({ ok: true, remaining: 5, batchView: { status: "queued" } }), "Queued for the agent. 5 more saved; send again.");
    assert.equal(commentSendSavedText({ ok: true, remaining: 0, batchView: { status: "queued" } }), "Queued for the agent");
});

test("the list: counts, badges, pencil only on my saved items, whole-canvas entry, Read only", () => {
    const comments = commentsFor([
        threadRow("aaaaaa0001"),
        threadRow("aaaaaa0002", { status: "queued" }),
        threadRow("aaaaaa0003", { sent: 1, status: "sent", canEdit: false, canDelete: false, author: person("Dana"),
            replies: [{ rid: "bbbbbb0001", author: { kind: "agent", id: "agent", label: null }, createdAt: "x", rev: 5, text: "Added owner column.", sent: 1 }] }),
        threadRow("aaaaaa0004", { resolved: true }),
    ]);
    const html = render(React.createElement(CommentList, { ui: fakeUi(comments, { listOpen: true }), overlay: false }));
    assert.match(html, /<b>3 open<\/b>/);
    assert.match(html, />1 resolved</);
    assert.match(html, /Comment on the whole canvas/);
    assert.equal((html.match(/aria-label="Edit"/g) || []).length, 1, "only the saved item: queued and sent are never edited");
    for (const badge of ["is-saved", "is-queued", "is-sent"]) assert.match(html, new RegExp(badge));
    assert.match(html, /class="ps-cmt-agent">Agent</);
    assert.match(html, /Reply…/);
    assert.doesNotMatch(html, /Read only/);

    const readOnly = render(React.createElement(CommentList, { ui: fakeUi(commentsFor([threadRow("aaaaaa0001", { canEdit: false, canDelete: false })], { canComment: false }), { listOpen: true }) }));
    assert.match(readOnly, />Read only</);
    assert.doesNotMatch(readOnly, /Comment on the whole canvas|Reply…|Resolve/);
});

test("the list notes a lost thread with its original quote, and a returned batch offers Send again", () => {
    const comments = commentsFor([threadRow("aaaaaa0001", { status: "saved" })],
        { batches: [{ batch: "b-x", createdAt: "x", items: ["aaaaaa0001"], status: "returned", stale: false }] });
    const html = render(React.createElement(CommentList, {
        ui: fakeUi(comments, { listOpen: true, results: { aaaaaa0001: { tid: "aaaaaa0001", status: "lost", reason: "lost" } } }),
    }));
    assert.match(html, /Whole canvas<span class="ps-cmt-note">Lost its anchor \(rev 5\)<\/span>/);
    assert.match(html, /ps-cmt-qq is-lost">“stays behind a flag”/);
    assert.match(html, /1 comment: Not delivered\. Send again\./);
    assert.match(html, />Send again</);
});

test("the surface keeps one element tree, so the frame never remounts when comments switch", () => {
    const on = render(React.createElement(CanvasCommentsSurface, { ui: fakeUi(commentsFor([])) }, React.createElement("i", null)));
    const off = render(React.createElement(CanvasCommentsSurface, { ui: fakeUi(commentsFor([], { available: false })) }, React.createElement("i", null)));
    const shape = (h) => h.replace(/<div class="ps-cmt-overlay">.*?<\/div><\/div>$/, "</div></div>");
    assert.match(on, /^<div class="ps-cmt-surface"><div class="ps-cmt-frame-area"><i><\/i>/);
    assert.match(off, /^<div class="ps-cmt-surface"><div class="ps-cmt-frame-area"><i><\/i>/);
    assert.equal(shape(off), "<div class=\"ps-cmt-surface\"><div class=\"ps-cmt-frame-area\"><i></i></div></div>");
    assert.match(on, /<div class="ps-cmt-overlay">/, "the loaded layer draws the overlay");
    // Before the layer loads, the pane's stand-in draws the same tree with no overlay and no controls.
    const standIn = { available: false, header: null, layer: null, listOpen: false, draft: null, frame: { inject: true } };
    assert.equal(render(React.createElement(shell.CanvasCommentsSurface, { ui: standIn }, React.createElement("i", null))), shape(off));
    assert.equal(render(React.createElement(shell.CanvasCommentsHeaderControl, { ui: standIn })), "");
    assert.equal(render(React.createElement(shell.CanvasCommentsSendChip, { ui: standIn })), "");
    assert.equal(shell.CanvasCommentsSurface, layer.CanvasCommentsSurface, "one surface for the pane and the layer");
});

test("web-app adds the comment script only on the canvas path, and wires all three headers", () => {
    assert.match(APP, /const commentScriptText = linkGuard && commentScript \? loadCanvasCommentScript\(\) : Promise\.resolve\(""\);/);
    assert.match(APP, /linkGuard \? CANVAS_ANSWER_PORT \+ CANVAS_LINK_GUARD \+ CANVAS_PINCH_BRIDGE \+ \(await commentScriptText\) : ""/);
    const calls = [...APP.matchAll(/fetchArtifactHtmlObjectUrl\(controller, [^;]*?\)\n?/g)].map((m) => m[0]);
    const withComments = calls.filter((c) => /commentInject/.test(c));
    assert.equal(withComments.length, 1, "only the session canvas frame passes the comment flag");
    assert.match(withComments[0], /panelKeys, true, false, commentInject\)/);
    assert.equal((APP.match(/CanvasCommentsHeaderControl, \{ ui: commentsUi, variant: "(bar|strip|toolbar)" \}/g) || []).length, 3);
    assert.match(APP, /comments: commentsUi\.frame/);
    // The layer loads on first use: the pane gets its state from useCanvasCommentsPane, and the frame bridge is a child of CanvasFrame.
    assert.match(APP, /from "\.\/canvas-comments-shell\.js";/);
    assert.doesNotMatch(APP, /canvas-comments-layer\.js";/, "web-app never imports the layer itself");
    assert.match(APP, /const \{ ui: commentsUi, host: commentsHost \} = useCanvasCommentsPane\(/);
    assert.match(APP, /React\.createElement\(CommentBridge, \{ comments, live, liveIframeElRef, postToCanvas, sessionId, slot, visible \}\)/);
});

// ── integrated code review fixes ───────────────────────────────────────────

test("IC-4: send results read as their status; queued is never called sent", () => {
    assert.equal(commentSendOutcomeText("claimed"), "Not confirmed yet");
    assert.equal(commentSendOutcomeText("queued"), "Queued for the agent");
    assert.equal(commentSendOutcomeText("delivered"), "Sent to the agent");
    assert.equal(commentSendOutcomeText("returned"), "Not delivered. Send again.");
    assert.equal(commentSendOutcomeText(undefined), "Not confirmed yet", "no batch view is not a confirmation");
    for (const status of ["claimed", "queued", "returned", undefined]) assert.doesNotMatch(commentSendOutcomeText(status), /\bsent\b/i, String(status));
});

function fakeCommentController(answers) {
    const calls = [];
    const answer = (name, args) => { calls.push({ name, args }); return answers[name](args, calls.length); };
    return {
        calls,
        createCanvasComment: async (sessionId, slot, args) => answer("create", args),
        replyCanvasComment: async (sessionId, slot, args) => answer("reply", args),
        editCanvasComment: async (sessionId, slot, args) => answer("edit", args),
        sendCanvasComments: async (sessionId, slot, args) => answer("send", args),
    };
}

test("IC-5: saved but not sent keeps the box on the saved item; Send again sends it and never creates it again", async () => {
    const saved = { tid: "aaaaaa0001", krev: 4, text: "Name the flag.", status: "saved" };
    const controller = fakeCommentController({
        create: (args) => ({ ok: false, code: "CONFLICT", error: "Not sent: the session has ended", tid: args.tid, thread: saved }),
        send: () => ({ ok: true, batch: "b-aaaaaaaaa1", batchView: { batch: "b-aaaaaaaaa1", status: "queued" } }),
        edit: () => { throw new Error("no edit: the text did not change"); },
    });
    const draft = { kind: "new", sessionId: "s1", slot: 1, tid: "aaaaaa0001", anchor: { kind: "canvas" }, quote: "", rev: 5, text: "Name the flag." };
    const first = await submitCommentDraft(controller, draft, { send: true });
    assert.equal(first.close, false);
    assert.equal(first.draft.kind, "edit", "the box now edits the saved item");
    assert.equal(first.draft.tid, "aaaaaa0001");
    assert.equal(first.draft.expectRev, 4);
    assert.equal(first.draft.error, "Saved, not sent: the session has ended");
    const again = await submitCommentDraft(controller, { ...draft, ...first.draft }, { send: true });
    assert.equal(again.close, true);
    assert.equal(again.toast, "Queued for the agent");
    assert.deepEqual(controller.calls.map((c) => c.name), ["create", "send"]);
    assert.deepEqual(controller.calls[1].args, { items: [{ tid: "aaaaaa0001", rid: null }] });
});

test("IC-5: a reply saved but not sent keeps its reply id; an unsaved failure keeps the old words", async () => {
    const controller = fakeCommentController({
        reply: (args) => ({ ok: false, code: "QUOTA", error: "Too many sends are waiting for the agent.", tid: args.tid, rid: "bbbbbb0001",
            thread: { tid: args.tid, krev: 7, replies: [{ rid: "bbbbbb0001", text: "More." }] } }),
        create: () => ({ ok: false, code: "QUOTA", error: "too many" }),
    });
    const r = await submitCommentDraft(controller, { kind: "reply", sessionId: "s1", slot: 1, tid: "aaaaaa0001", rid: "bbbbbb0001", rev: 5, text: "More." }, { send: true });
    assert.equal(r.draft.kind, "edit");
    assert.equal(r.draft.rid, "bbbbbb0001");
    assert.equal(r.draft.error, "Saved, not sent: Too many sends are waiting for the agent.");
    const unsaved = await submitCommentDraft(controller, { kind: "new", sessionId: "s1", slot: 1, tid: "aaaaaa0002", anchor: { kind: "canvas" }, quote: "", rev: 5, text: "x" }, { send: true });
    assert.equal(unsaved.draft.kind, undefined, "no saved item: the box stays a new comment");
    assert.equal(unsaved.draft.error, "This canvas has too many comments. Delete some to add more.");
});

test("IC-6: a delivered send with items edited after it says so, and the list offers to send them again while they stay saved", () => {
    const delivered = { batch: "b-x", createdAt: "x", items: ["aaaaaa0001", "aaaaaa0002", "aaaaaa0003"], status: "delivered", stale: false, edited: ["aaaaaa0002", "aaaaaa0003"] };
    assert.equal(commentSendOutcomeText(delivered), "Sent to the agent, except 2 edited after send — send again");
    assert.equal(commentSendOutcomeText({ ...delivered, edited: ["aaaaaa0002"] }), "Sent to the agent, except 1 edited after send — send again");
    assert.equal(commentSendOutcomeText({ ...delivered, edited: [] }), "Sent to the agent");
    assert.equal(commentSendOutcomeText({ ...delivered, status: "queued", edited: [] }), "Queued for the agent");
    const comments = commentsFor([
        threadRow("aaaaaa0001", { sent: 1, status: "sent", canEdit: false }),
        threadRow("aaaaaa0002", { status: "queued", canEdit: false }),
        threadRow("aaaaaa0003", { status: "queued", canEdit: false }),
    ], { batches: [delivered] });
    assert.deepEqual(comments.threads.map((t) => t.status), ["sent", "saved", "saved"], "the edited items stay saved");
    const html = render(React.createElement(CommentList, { ui: fakeUi(comments, { listOpen: true }) }));
    assert.match(html, /Sent to the agent, except 2 edited after send — send again/);
    assert.match(html, />Send again</);
    // Once those items are sent again, the notice goes.
    const later = commentsFor([
        threadRow("aaaaaa0001", { sent: 1, status: "sent", canEdit: false }),
        threadRow("aaaaaa0002", { sent: 1, status: "sent", canEdit: false }),
        threadRow("aaaaaa0003", { sent: 1, status: "sent", canEdit: false }),
    ], { batches: [delivered] });
    assert.doesNotMatch(render(React.createElement(CommentList, { ui: fakeUi(later, { listOpen: true }) })), /edited after send/);
});
