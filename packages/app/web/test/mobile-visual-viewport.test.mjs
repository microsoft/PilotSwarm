// Issue #567: visual-viewport reconciliation across standard iOS Safari pan,
// iOS 26 pan under-report (WebKit Bug 311821), Safari 27.3
// interactive-widget=resizes-content double-offset (WebKit Bug 332686),
// Dynamic Island post-keyboard residual drift (WebKit Bug 300523), and
// folding .portal-mobile-status under body.ps-kb-takeover.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CSS = readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8");

async function loadViewportModule() {
    return import("../src/lib/visual-viewport.js");
}

function makeSample(overrides = {}) {
    return {
        innerWidth: 393,
        innerHeight: 852,
        scrollY: 0,
        bodyTop: 0,
        vvWidth: 393,
        vvHeight: 852,
        vvOffsetTop: 0,
        vvPageTop: 0,
        vvScale: 1,
        editableFocused: false,
        ...overrides,
    };
}

test("standard iOS Safari shrink + pan honors offsetTop and/or pageTop", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rest = reconcileVisualViewport(null, makeSample({ innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 844 }));
    assert.deepEqual({ height: rest.height, top: rest.top }, { height: 844, top: 0 });

    const both = reconcileVisualViewport(rest.baseline, makeSample({
        innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 360,
        vvOffsetTop: 150, vvPageTop: 150, editableFocused: true,
    }));
    assert.deepEqual({ height: both.height, top: both.top }, { height: 360, top: 150 });

    const offsetOnly = reconcileVisualViewport(both.baseline, makeSample({
        innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 360,
        vvOffsetTop: 90, vvPageTop: 0, editableFocused: true,
    }));
    assert.deepEqual({ height: offsetOnly.height, top: offsetOnly.top }, { height: 360, top: 90 });

    const pageTopOnly = reconcileVisualViewport(offsetOnly.baseline, makeSample({
        innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 360,
        vvOffsetTop: 0, vvPageTop: 150, editableFocused: true,
    }));
    assert.deepEqual({ height: pageTopOnly.height, top: pageTopOnly.top }, { height: 360, top: 150 });
});

test("iOS 26 pan desync (WebKit Bug 311821): pageTop exceeding offsetTop reconciles --ps-app-top", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rest = reconcileVisualViewport(null, makeSample());
    const panned = reconcileVisualViewport(rest.baseline, makeSample({
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 368,
        bodyTop: 0,
        scrollY: 0,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(panned.height, 484);
    assert.equal(panned.top, 368);
});

test("iOS 26 pan desync (WebKit Bug 311821): -body.getBoundingClientRect().top exceeding offsetTop and pageTop", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rest = reconcileVisualViewport(null, makeSample());
    const byBodyTop = reconcileVisualViewport(rest.baseline, makeSample({
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 192,
        bodyTop: -368,
        scrollY: 0,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(byBodyTop.height, 484);
    assert.equal(byBodyTop.top, 368);

    // Non-zero document scrollY is subtracted from pageTop and -bodyTop so scrollY is not double-counted.
    const withScroll = reconcileVisualViewport(byBodyTop.baseline, makeSample({
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 388,
        bodyTop: -388,
        scrollY: 20,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(withScroll.height, 484);
    assert.equal(withScroll.top, 368);
});

test("Safari 27.3 interactive-widget=resizes-content (WebKit Bug 332686): layout shrink zeros stale offsetTop", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rest = reconcileVisualViewport(null, makeSample({ innerHeight: 852, vvHeight: 852 }));

    const shrunkExact = reconcileVisualViewport(rest.baseline, makeSample({
        innerHeight: 376,
        vvHeight: 376,
        vvOffsetTop: 98,
        vvPageTop: 98,
        bodyTop: -98,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(shrunkExact.height, 376);
    assert.equal(shrunkExact.top, 0);

    // Small subpixel/safe-area delta after a keyboard-sized layout shrink still zeros top.
    const shrunkNear = reconcileVisualViewport(rest.baseline, makeSample({
        innerHeight: 384,
        vvHeight: 376,
        vvOffsetTop: 98,
        vvPageTop: 98,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(shrunkNear.height, 376);
    assert.equal(shrunkNear.top, 0);

    // Booted directly with keyboard open (no prior taller baseline).
    const bootedShrunk = reconcileVisualViewport(null, makeSample({
        innerHeight: 376,
        vvHeight: 376,
        vvOffsetTop: 98,
        vvPageTop: 98,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(bootedShrunk.height, 376);
    assert.equal(bootedShrunk.top, 0);
});

test("iOS 26 Dynamic Island post-keyboard drift (WebKit Bug 300523): unfocused small drift restores innerHeight and top 0", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rest = reconcileVisualViewport(null, makeSample({ innerHeight: 852, vvHeight: 852 }));

    for (const drift of [24, 56, 80, 119]) {
        const res = reconcileVisualViewport(rest.baseline, makeSample({
            innerHeight: 852,
            vvHeight: 852 - drift,
            vvOffsetTop: 24,
            vvPageTop: drift,
            vvScale: 1,
            editableFocused: false,
        }));
        assert.equal(res.height, 852, `drift ${drift}px must restore innerHeight`);
        assert.equal(res.top, 0, `drift ${drift}px must restore top to 0`);
    }

    // Drift >= 120px is not cleared (could still be an open keyboard).
    const atThreshold = reconcileVisualViewport(rest.baseline, makeSample({
        innerHeight: 852,
        vvHeight: 732,
        vvOffsetTop: 0,
        vvScale: 1,
        editableFocused: false,
    }));
    assert.equal(atThreshold.height, 732);

    // Focused editable element keeps visualViewport.height even when delta < 120px.
    const focused = reconcileVisualViewport(rest.baseline, makeSample({
        innerHeight: 852,
        vvHeight: 796,
        vvOffsetTop: 10,
        vvPageTop: 10,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.equal(focused.height, 796);
    assert.equal(focused.top, 10);
});

test("pinch-zoom (scale !== 1) preserves raw visualViewport height and offsetTop", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rest = reconcileVisualViewport(null, makeSample());
    const zoomed = reconcileVisualViewport(rest.baseline, makeSample({
        innerHeight: 852,
        vvHeight: 796,
        vvOffsetTop: 40,
        vvPageTop: 160,
        bodyTop: -200,
        vvScale: 1.5,
        editableFocused: false,
    }));
    assert.equal(zoomed.height, 796);
    assert.equal(zoomed.top, 40);
});

test("rotation resets baseline and negative rubber-band offsets clamp to 0", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const portrait = reconcileVisualViewport(null, makeSample({ innerWidth: 393, innerHeight: 852, vvWidth: 393, vvHeight: 852 }));
    const landscape = reconcileVisualViewport(portrait.baseline, makeSample({
        innerWidth: 852, innerHeight: 393, vvWidth: 852, vvHeight: 393, vvOffsetTop: -12, vvPageTop: -12,
    }));
    assert.deepEqual(landscape.baseline, { width: 852, innerHeight: 393 });
    assert.deepEqual({ height: landscape.height, top: landscape.top }, { height: 393, top: 0 });

    // Missing visualViewport falls back to innerHeight and top 0.
    const noVv = reconcileVisualViewport(landscape.baseline, makeSample({
        innerWidth: 852, innerHeight: 393, vvWidth: null, vvHeight: null,
    }));
    assert.deepEqual({ height: noVv.height, top: noVv.top }, { height: 393, top: 0 });
});

test("isEditableElement classifies text inputs, textareas, and contenteditable accurately", async () => {
    const { isEditableElement } = await loadViewportModule();
    assert.equal(isEditableElement(null), false);
    assert.equal(isEditableElement({ tagName: "DIV" }), false);
    assert.equal(isEditableElement({ tagName: "TEXTAREA", disabled: false }), true);
    assert.equal(isEditableElement({ tagName: "TEXTAREA", disabled: true }), false);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "text", disabled: false }), true);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "search", disabled: false }), true);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "checkbox", disabled: false }), false);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "button", disabled: false }), false);
    assert.equal(isEditableElement({ tagName: "DIV", isContentEditable: true }), true);
});

test("body.ps-kb-takeover folds .portal-mobile-status alongside .portal-header and .ps-toolbar.is-mobile", () => {
    assert.match(
        CSS,
        /body\.ps-kb-takeover\s+\.portal-mobile-status[^{]*\{[^}]*display:\s*none\s*;/s,
        "index.css must hide .portal-mobile-status under body.ps-kb-takeover",
    );
});
