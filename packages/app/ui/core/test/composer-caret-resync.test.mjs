// Issue #567: native iOS UIKit caret resync on focused .ps-prompt-input and
// shared IME composition tracking (replay skipped resync on compositionend,
// reset on focusout if compositionend is missed).
import test from "node:test";
import assert from "node:assert/strict";

const webAppMod = await import("../../react/src/web-app.js");

function makeMockTextarea({
    value = "",
    selectionStart = 0,
    selectionEnd = 0,
    selectionDirection = "none",
    scrollTop = 0,
    scrollLeft = 0,
    disabled = false,
    className = "ps-prompt-input",
} = {}) {
    const calls = [];
    let reflowReads = 0;
    return {
        tagName: "TEXTAREA",
        value,
        disabled,
        selectionStart,
        selectionEnd,
        selectionDirection,
        scrollTop,
        scrollLeft,
        get offsetHeight() {
            reflowReads += 1;
            return 44;
        },
        matches(selector) {
            return selector === ".ps-prompt-input" && className.split(/\s+/).includes("ps-prompt-input");
        },
        setSelectionRange(start, end, dir = "none") {
            calls.push([start, end, dir]);
            this.selectionStart = start;
            this.selectionEnd = end;
            this.selectionDirection = dir;
        },
        _calls: calls,
        _getReflowReads: () => reflowReads,
    };
}

function withActiveElement(el, fn) {
    const prevDoc = globalThis.document;
    globalThis.document = { activeElement: el };
    try {
        return fn();
    } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
    }
}

test("resyncComposerCaret nudges and restores collapsed caret without mutating value", () => {
    assert.equal(typeof webAppMod.resyncComposerCaret, "function", "resyncComposerCaret must be exported");
    for (const [value, pos] of [["hello world", 5], ["hello world", 11], ["hello world", 0], ["a", 0], ["a", 1]]) {
        const el = makeMockTextarea({ value, selectionStart: pos, selectionEnd: pos, selectionDirection: "forward" });
        const ok = withActiveElement(el, () => webAppMod.resyncComposerCaret(el));
        assert.equal(ok, true);
        assert.equal(el.value, value);
        assert.equal(el.selectionStart, pos);
        assert.equal(el.selectionEnd, pos);
        assert.equal(el.selectionDirection, "forward");
        assert.equal(el._calls.length, 2, `expected 2 setSelectionRange calls for "${value}"@${pos}`);
        assert.notEqual(el._calls[0][0], pos, "first call must move caret by 1 char to invalidate UIKit cache");
        assert.deepEqual(el._calls[1], [pos, pos, "forward"]);
        assert.ok(el._getReflowReads() >= 1, "must force a synchronous layout read");
    }
});

test("resyncComposerCaret preserves non-collapsed forward and backward selections and keeps selectionStart stable", () => {
    assert.equal(typeof webAppMod.resyncComposerCaret, "function", "resyncComposerCaret must be exported");
    for (const dir of ["forward", "backward"]) {
        const el = makeMockTextarea({
            value: "hello mobile caret",
            selectionStart: 6,
            selectionEnd: 12,
            selectionDirection: dir,
            scrollTop: 18,
            scrollLeft: 4,
        });
        const ok = withActiveElement(el, () => webAppMod.resyncComposerCaret(el));
        assert.equal(ok, true);
        assert.equal(el.value, "hello mobile caret");
        assert.equal(el.selectionStart, 6);
        assert.equal(el.selectionEnd, 12);
        assert.equal(el.selectionDirection, dir);
        assert.equal(el.scrollTop, 18);
        assert.equal(el.scrollLeft, 4);
        assert.equal(el._calls.length, 2);
        assert.equal(el._calls[0][0], 6, "intermediate nudge keeps selectionStart unchanged");
        assert.equal(el._calls[0][1], 11, "intermediate nudge steps selectionEnd by 1");
        assert.deepEqual(el._calls[1], [6, 12, dir]);
    }
});

test("resyncComposerCaret handles empty textarea via layout read and setSelectionRange(0, 0)", () => {
    assert.equal(typeof webAppMod.resyncComposerCaret, "function", "resyncComposerCaret must be exported");
    const el = makeMockTextarea({ value: "", selectionStart: 0, selectionEnd: 0 });
    const ok = withActiveElement(el, () => webAppMod.resyncComposerCaret(el));
    assert.equal(ok, true);
    assert.equal(el.value, "");
    assert.equal(el.selectionStart, 0);
    assert.equal(el.selectionEnd, 0);
    assert.deepEqual(el._calls, [[0, 0, "none"]]);
    assert.ok(el._getReflowReads() >= 1, "must perform a layout read");
});

test("resyncComposerCaret skips setSelectionRange while IME composition is active", () => {
    assert.equal(typeof webAppMod.resyncComposerCaret, "function", "resyncComposerCaret must be exported");
    const el = makeMockTextarea({ value: "nihon", selectionStart: 5, selectionEnd: 5 });
    const ok = withActiveElement(el, () => webAppMod.resyncComposerCaret(el, { isComposing: true }));
    assert.equal(ok, true);
    assert.deepEqual(el._calls, [], "must not call setSelectionRange during IME composition");
    assert.equal(el.value, "nihon");
    assert.equal(el.selectionStart, 5);
});

test("resyncComposerCaret is a safe no-op when element is unfocused, disabled, or non-matching", () => {
    assert.equal(typeof webAppMod.resyncComposerCaret, "function", "resyncComposerCaret must be exported");
    const unfocused = makeMockTextarea({ value: "abc", selectionStart: 1, selectionEnd: 1 });
    assert.equal(withActiveElement(null, () => webAppMod.resyncComposerCaret(unfocused)), false);
    assert.deepEqual(unfocused._calls, []);

    const disabled = makeMockTextarea({ value: "abc", disabled: true });
    assert.equal(withActiveElement(disabled, () => webAppMod.resyncComposerCaret(disabled)), false);
    assert.deepEqual(disabled._calls, []);

    const other = makeMockTextarea({ value: "abc", className: "ps-other-input" });
    assert.equal(withActiveElement(other, () => webAppMod.resyncComposerCaret(other)), false);
    assert.deepEqual(other._calls, []);
});

test("shared composition tracker replays skipped caret resync on compositionend and resets on focusout", () => {
    assert.equal(typeof webAppMod.attachComposerCompositionTracker, "function");
    assert.equal(typeof webAppMod.requestComposerCaretResync, "function");
    const win = new EventTarget();
    const detachA = webAppMod.attachComposerCompositionTracker(win);
    const detachB = webAppMod.attachComposerCompositionTracker(win);
    try {
        const el = makeMockTextarea({ value: "kana", selectionStart: 4, selectionEnd: 4 });
        withActiveElement(el, () => {
            win.dispatchEvent(new Event("compositionstart"));
            webAppMod.requestComposerCaretResync(el);
            assert.deepEqual(el._calls, [], "must skip setSelectionRange during active composition");

            win.dispatchEvent(new Event("compositionend"));
            assert.equal(el._calls.length, 2, "must replay the skipped caret resync once compositionend fires");
            assert.equal(el.selectionStart, 4);
            assert.equal(el.selectionEnd, 4);

            // If compositionend is missed (e.g. blur/unmount), focusout resets composition state.
            el._calls.length = 0;
            win.dispatchEvent(new Event("compositionstart"));
            webAppMod.requestComposerCaretResync(el);
            assert.deepEqual(el._calls, []);
            win.dispatchEvent(new Event("focusout"));
            // Subsequent resync works immediately without being stuck in composing=true.
            webAppMod.requestComposerCaretResync(el);
            assert.equal(el._calls.length, 2, "focusout must clear stuck composition state");
        });
    } finally {
        detachA();
        detachB();
    }
});
