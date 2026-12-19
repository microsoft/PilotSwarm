// Issue #567: native iOS UIKit caret resync on focused .ps-prompt-input across
// keyboard takeover and visual-viewport shifts, plus synchronous useLayoutEffect
// application of body.ps-kb-takeover.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const webAppMod = await import("../../react/src/web-app.js");
const WEB_APP_SOURCE = readFileSync(fileURLToPath(new URL("../../react/src/web-app.js", import.meta.url)), "utf8");

function makeMockTextarea({
    value = "",
    selectionStart = 0,
    selectionEnd = 0,
    selectionDirection = "none",
    scrollTop = 0,
    scrollLeft = 0,
    transform = "",
    disabled = false,
    className = "ps-prompt-input",
} = {}) {
    const calls = [];
    const transformHistory = [];
    let reflowReads = 0;
    const style = {
        _transform: transform,
        get transform() { return this._transform; },
        set transform(v) {
            this._transform = v;
            transformHistory.push(v);
        },
    };
    const el = {
        tagName: "TEXTAREA",
        value,
        disabled,
        selectionStart,
        selectionEnd,
        selectionDirection,
        scrollTop,
        scrollLeft,
        style,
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
        _transformHistory: transformHistory,
        _getReflowReads: () => reflowReads,
    };
    return el;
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
        assert.equal(el.style.transform, "");
        assert.ok(el._getReflowReads() >= 1, "must force a synchronous layout reflow");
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

test("resyncComposerCaret handles empty textarea via reflow/transform nudge and setSelectionRange(0, 0)", () => {
    assert.equal(typeof webAppMod.resyncComposerCaret, "function", "resyncComposerCaret must be exported");
    const el = makeMockTextarea({ value: "", selectionStart: 0, selectionEnd: 0, transform: "" });
    const ok = withActiveElement(el, () => webAppMod.resyncComposerCaret(el));
    assert.equal(ok, true);
    assert.equal(el.value, "");
    assert.equal(el.selectionStart, 0);
    assert.equal(el.selectionEnd, 0);
    assert.deepEqual(el._calls, [[0, 0, "none"]]);
    assert.ok(el._transformHistory.includes("translate3d(0, 0, 0)"), "must trigger a layer reflow nudge");
    assert.equal(el.style.transform, "", "must restore original transform");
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

test("useKeyboardTakeover and body.ps-kb-takeover toggle run in useLayoutEffect", () => {
    const hookIdx = WEB_APP_SOURCE.indexOf("function useKeyboardTakeover(");
    assert.ok(hookIdx !== -1, "useKeyboardTakeover not found");
    const hookSlice = WEB_APP_SOURCE.slice(hookIdx, hookIdx + 1200);
    assert.match(hookSlice, /React\.useLayoutEffect\(/, "useKeyboardTakeover must use React.useLayoutEffect");

    const toggleIdx = WEB_APP_SOURCE.indexOf('document.body.classList.toggle("ps-kb-takeover"');
    assert.ok(toggleIdx !== -1, "ps-kb-takeover toggle not found");
    const beforeToggle = WEB_APP_SOURCE.slice(Math.max(0, toggleIdx - 260), toggleIdx);
    assert.match(beforeToggle, /React\.useLayoutEffect\(/, "body.ps-kb-takeover must toggle inside React.useLayoutEffect");
    assert.doesNotMatch(beforeToggle, /React\.useEffect\(/, "body.ps-kb-takeover must not toggle inside React.useEffect");
});
