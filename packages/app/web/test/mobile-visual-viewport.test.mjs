// Issue #567: visual-viewport reconciliation across standard iOS Safari pan,
// iOS 26 pan under-report (WebKit Bug 311821), Safari 27.3
// interactive-widget=resizes-content double-offset (WebKit Bug 332686),
// Dynamic Island post-keyboard residual drift (WebKit Bug 300523), iframe/shadow
// focus safety, and folding .portal-mobile-status under body.ps-kb-takeover.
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
    const rest = reconcileVisualViewport(makeSample({ innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 844 }));
    assert.deepEqual(rest, { height: 844, top: 0, unscaled: true });

    const both = reconcileVisualViewport(makeSample({
        innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 360,
        vvOffsetTop: 150, vvPageTop: 150, editableFocused: true,
    }));
    assert.deepEqual(both, { height: 360, top: 150, unscaled: true });

    const offsetOnly = reconcileVisualViewport(makeSample({
        innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 360,
        vvOffsetTop: 90, vvPageTop: 0, editableFocused: true,
    }));
    assert.deepEqual(offsetOnly, { height: 360, top: 90, unscaled: true });

    const pageTopOnly = reconcileVisualViewport(makeSample({
        innerWidth: 390, innerHeight: 844, vvWidth: 390, vvHeight: 360,
        vvOffsetTop: 0, vvPageTop: 150, editableFocused: true,
    }));
    assert.deepEqual(pageTopOnly, { height: 360, top: 150, unscaled: true });
});

test("iOS 26 pan desync (WebKit Bug 311821): reconciles pageTop and -bodyTop and clamps to innerHeight - vvHeight", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();

    const byPageTop = reconcileVisualViewport(makeSample({
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 368,
        bodyTop: 0,
        scrollY: 0,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(byPageTop, { height: 484, top: 368, unscaled: true });

    const byBodyTop = reconcileVisualViewport(makeSample({
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 192,
        bodyTop: -368,
        scrollY: 0,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(byBodyTop, { height: 484, top: 368, unscaled: true });

    // Non-zero document scrollY is subtracted from pageTop and -bodyTop so scrollY is not double-counted.
    const withScroll = reconcileVisualViewport(makeSample({
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 388,
        bodyTop: -388,
        scrollY: 20,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(withScroll, { height: 484, top: 368, unscaled: true });

    // Over-reported pan signal cannot push the shell past innerHeight - vvHeight (368).
    const overReported = reconcileVisualViewport(makeSample({
        innerHeight: 852,
        vvHeight: 484,
        vvOffsetTop: 192,
        vvPageTop: 420,
        bodyTop: -420,
        scrollY: 0,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(overReported, { height: 484, top: 368, unscaled: true });
});

test("Safari 27.3 interactive-widget=resizes-content (WebKit Bug 332686): exact [0, innerHeight - vvHeight] clamp zeros stale offsetTop while preserving valid offsets", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();

    // Layout viewport shrunk to match visualViewport (376 === 376): stale 98px offsetTop clamps to 0.
    const shrunkExact = reconcileVisualViewport(makeSample({
        innerHeight: 376,
        vvHeight: 376,
        vvOffsetTop: 98,
        vvPageTop: 98,
        bodyTop: -98,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(shrunkExact, { height: 376, top: 0, unscaled: true });

    // Geometrically valid 12px offsetTop inside a 12px taller layout viewport is preserved (not zeroed).
    const validSmallOffset = reconcileVisualViewport(makeSample({
        innerHeight: 388,
        vvHeight: 376,
        vvOffsetTop: 12,
        vvPageTop: 12,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(validSmallOffset, { height: 376, top: 12, unscaled: true });

    // Stale 98px offsetTop with 4px difference clamps to 4px so shell bottom stays <= innerHeight.
    const partialClamp = reconcileVisualViewport(makeSample({
        innerHeight: 380,
        vvHeight: 376,
        vvOffsetTop: 98,
        vvPageTop: 98,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(partialClamp, { height: 376, top: 4, unscaled: true });
});

test("iOS 26 Dynamic Island post-keyboard drift (WebKit Bug 300523): unfocused small drift restores innerHeight and top 0", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();

    for (const drift of [24, 56, 80, 119]) {
        const res = reconcileVisualViewport(makeSample({
            innerHeight: 852,
            vvHeight: 852 - drift,
            vvOffsetTop: 24,
            vvPageTop: drift,
            vvScale: 1,
            editableFocused: false,
        }));
        assert.deepEqual(res, { height: 852, top: 0, unscaled: true }, `drift ${drift}px must restore innerHeight and top 0`);
    }

    // Drift >= 120px is not cleared (could still be an open keyboard).
    const atThreshold = reconcileVisualViewport(makeSample({
        innerHeight: 852,
        vvHeight: 732,
        vvOffsetTop: 0,
        vvScale: 1,
        editableFocused: false,
    }));
    assert.equal(atThreshold.height, 732);

    // Focused editable element (or iframe) keeps visualViewport.height even when delta < 120px.
    const focused = reconcileVisualViewport(makeSample({
        innerHeight: 852,
        vvHeight: 792,
        vvOffsetTop: 10,
        vvPageTop: 10,
        vvScale: 1,
        editableFocused: true,
    }));
    assert.deepEqual(focused, { height: 792, top: 10, unscaled: true });
});

test("pinch-zoom (scale !== 1) preserves raw visualViewport height and offsetTop and marks unscaled false", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const zoomed = reconcileVisualViewport(makeSample({
        innerHeight: 852,
        vvHeight: 796,
        vvOffsetTop: 40,
        vvPageTop: 160,
        bodyTop: -200,
        vvScale: 1.5,
        editableFocused: false,
    }));
    assert.deepEqual(zoomed, { height: 796, top: 40, unscaled: false });
});

test("negative rubber-band offsets clamp to 0 and missing visualViewport falls back to innerHeight", async () => {
    const { reconcileVisualViewport } = await loadViewportModule();
    const rubberBand = reconcileVisualViewport(makeSample({
        innerWidth: 852, innerHeight: 393, vvWidth: 852, vvHeight: 393, vvOffsetTop: -12, vvPageTop: -12,
    }));
    assert.deepEqual(rubberBand, { height: 393, top: 0, unscaled: true });

    const noVv = reconcileVisualViewport(makeSample({
        innerWidth: 852, innerHeight: 393, vvWidth: null, vvHeight: null,
    }));
    assert.deepEqual(noVv, { height: 393, top: 0, unscaled: true });
});

test("isEditableElement and mayHoldKeyboardFocus handle inputs, shadow hosts, and iframes", async () => {
    const { isEditableElement, mayHoldKeyboardFocus } = await loadViewportModule();
    assert.equal(isEditableElement(null), false);
    assert.equal(isEditableElement({ tagName: "DIV" }), false);
    assert.equal(isEditableElement({ tagName: "TEXTAREA", disabled: false }), true);
    assert.equal(isEditableElement({ tagName: "TEXTAREA", disabled: true }), false);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "text", disabled: false }), true);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "search", disabled: false }), true);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "checkbox", disabled: false }), false);
    assert.equal(isEditableElement({ tagName: "INPUT", type: "button", disabled: false }), false);
    assert.equal(isEditableElement({ tagName: "DIV", isContentEditable: true }), true);

    const shadowHost = { tagName: "CUSTOM-BOX", shadowRoot: { activeElement: { tagName: "TEXTAREA", disabled: false } } };
    assert.equal(isEditableElement(shadowHost), true);
    assert.equal(mayHoldKeyboardFocus(shadowHost), true);

    // Focused canvas/artifact iframe may hold an inner input; unfocused-only rules must not fire.
    const iframe = { tagName: "IFRAME" };
    assert.equal(isEditableElement(iframe), false);
    assert.equal(mayHoldKeyboardFocus(iframe), true);
});

test("body.ps-kb-takeover folds .portal-mobile-status alongside .portal-header and .ps-toolbar.is-mobile", () => {
    assert.match(
        CSS,
        /body\.ps-kb-takeover\s+\.portal-mobile-status[^{]*\{[^}]*display:\s*none\s*;/s,
        "index.css must hide .portal-mobile-status under body.ps-kb-takeover",
    );
});

test("portal index.html viewport meta omits interactive-widget=resizes-content (WebKit Bug 332686)", () => {
    const html = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");
    const match = html.match(/<meta\s+name="viewport"\s+content="([^"]+)"\s*\/?>/i);
    assert.ok(match, "index.html must define a viewport meta tag");
    const content = match[1];
    assert.match(content, /\bviewport-fit=cover\b/);
    assert.doesNotMatch(
        content,
        /\binteractive-widget\s*=\s*resizes-content\b/i,
        "viewport meta must not set interactive-widget=resizes-content (Safari 27.3 WebKit Bug 332686)",
    );
});

test("iOS resizes-visual: layoutHeight = max(innerHeight, clientHeight) preserves full pan, post-keyboard drift restore, and fallback when innerHeight dips below clientHeight", async () => {
    const { reconcileVisualViewport, readBrowserViewportSample } = await loadViewportModule();

    // Safari 27.3 resizes-visual: innerHeight dips to 611 while documentElement.clientHeight stays 793.
    const dippedPan = reconcileVisualViewport(makeSample({
        clientHeight: 793,
        innerHeight: 611,
        vvHeight: 429,
        vvOffsetTop: 364,
        vvPageTop: 364,
        editableFocused: true,
    }));
    assert.deepEqual(dippedPan, { height: 429, top: 364, unscaled: true });

    // Unfocused post-keyboard Dynamic Island drift restores clientHeight (852) even if innerHeight dipped (796).
    const dippedDrift = reconcileVisualViewport(makeSample({
        clientHeight: 852,
        innerHeight: 796,
        vvHeight: 796,
        vvOffsetTop: 24,
        vvPageTop: 56,
        editableFocused: false,
    }));
    assert.deepEqual(dippedDrift, { height: 852, top: 0, unscaled: true });

    // Missing visualViewport falls back to layoutHeight = max(innerHeight, clientHeight).
    const dippedFallback = reconcileVisualViewport(makeSample({
        clientHeight: 852,
        innerHeight: 611,
        vvWidth: null,
        vvHeight: null,
        editableFocused: false,
    }));
    assert.deepEqual(dippedFallback, { height: 852, top: 0, unscaled: true });

    // readBrowserViewportSample reads doc.documentElement.clientHeight and feeds reconcileVisualViewport.
    const sample = readBrowserViewportSample(
        {
            innerWidth: 393,
            innerHeight: 611,
            scrollY: 0,
            visualViewport: {
                width: 393,
                height: 429,
                offsetTop: 364,
                pageTop: 364,
                scale: 1,
            },
        },
        {
            documentElement: { clientHeight: 793 },
            body: { getBoundingClientRect: () => ({ top: 0 }) },
            activeElement: { tagName: "TEXTAREA", disabled: false },
        },
    );
    assert.equal(sample.clientHeight, 793);
    assert.deepEqual(reconcileVisualViewport(sample), { height: 429, top: 364, unscaled: true });

    // Missing documentElement.clientHeight defaults to 0.
    const missingClientHeight = readBrowserViewportSample(
        { innerWidth: 393, innerHeight: 852, scrollY: 0, visualViewport: null },
        { body: { getBoundingClientRect: () => ({ top: 0 }) }, activeElement: null },
    );
    assert.equal(missingClientHeight.clientHeight, 0);
});
