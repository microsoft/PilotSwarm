export const VISUAL_VIEWPORT_SCALE_EPSILON = 0.02;
export const VISUAL_VIEWPORT_WIDTH_TOLERANCE_PX = 2;
export const VISUAL_VIEWPORT_LAYOUT_MATCH_TOLERANCE_PX = 4;
export const VISUAL_VIEWPORT_LAYOUT_SHRINK_TOLERANCE_PX = 16;
export const VISUAL_VIEWPORT_LAYOUT_SHRINK_MIN_PX = 100;
export const VISUAL_VIEWPORT_POST_KB_DRIFT_MAX_PX = 120;

const NON_TEXT_INPUT_TYPES = new Set([
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
]);

function finiteNumber(value, fallback = 0) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function isEditableElement(element) {
    if (!element || element.disabled) return false;
    const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") {
        const type = typeof element.type === "string" ? element.type.toLowerCase() : "text";
        return !NON_TEXT_INPUT_TYPES.has(type);
    }
    if (element.isContentEditable === true) return true;
    if (typeof element.getAttribute === "function") {
        const attr = element.getAttribute("contenteditable");
        if (attr === "" || attr === "true" || attr === "plaintext-only") return true;
    }
    return false;
}

/**
 * Reconcile mobile layout and visual viewport measurements into the fixed shell
 * rectangle { baseline, height, top } for --ps-app-height and --ps-app-top.
 *
 * Handles four mobile Safari/WKWebView states at scale === 1:
 *  1. Standard iOS visualViewport shrink + pan (offsetTop / pageTop).
 *  2. iOS 26 pan under-report (WebKit Bug 311821): pageTop or -bodyTop exceeds
 *     offsetTop; pick the largest pan signal net of document scrollY.
 *  3. Safari 27.3 interactive-widget=resizes-content (WebKit Bug 332686): when
 *     window.innerHeight shrinks to match visualViewport.height, zero stale top.
 *  4. Dynamic Island post-keyboard height drift (WebKit Bug 300523): when no
 *     editable element is focused and 0 < innerHeight - vvHeight < 120, restore
 *     innerHeight and top 0.
 */
export function reconcileVisualViewport(baseline, sample) {
    const innerWidth = Math.max(0, finiteNumber(sample?.innerWidth, 0));
    const innerHeight = Math.max(0, finiteNumber(sample?.innerHeight, 0));
    const vvWidth = finiteNumber(sample?.vvWidth, 0);
    const vvHeight = finiteNumber(sample?.vvHeight, 0);
    const width = innerWidth > 0 ? innerWidth : vvWidth;

    let nextBaseline = baseline;
    if (!baseline || Math.abs(width - baseline.width) > VISUAL_VIEWPORT_WIDTH_TOLERANCE_PX) {
        nextBaseline = { width, innerHeight };
    } else if (innerHeight > baseline.innerHeight) {
        nextBaseline = { width: baseline.width, innerHeight };
    }

    if (!(vvHeight > 0)) {
        return {
            baseline: nextBaseline,
            height: Math.round(innerHeight),
            top: 0,
        };
    }

    const scale = finiteNumber(sample?.vvScale, 1);
    const unscaled = Math.abs(scale - 1) <= VISUAL_VIEWPORT_SCALE_EPSILON;
    const rawOffsetTop = Math.max(0, finiteNumber(sample?.vvOffsetTop, 0));

    if (!unscaled) {
        return {
            baseline: nextBaseline,
            height: Math.round(vvHeight),
            top: Math.round(rawOffsetTop),
        };
    }

    const editableFocused = Boolean(sample?.editableFocused);
    const drift = innerHeight - vvHeight;
    if (!editableFocused && innerHeight > 0 && drift > 0 && drift < VISUAL_VIEWPORT_POST_KB_DRIFT_MAX_PX) {
        return {
            baseline: nextBaseline,
            height: Math.round(innerHeight),
            top: 0,
        };
    }

    const layoutShrunk = (nextBaseline.innerHeight - innerHeight) >= VISUAL_VIEWPORT_LAYOUT_SHRINK_MIN_PX;
    const layoutDiff = Math.abs(innerHeight - vvHeight);
    if (
        innerHeight > 0
        && (
            layoutDiff <= VISUAL_VIEWPORT_LAYOUT_MATCH_TOLERANCE_PX
            || (layoutShrunk && layoutDiff <= VISUAL_VIEWPORT_LAYOUT_SHRINK_TOLERANCE_PX)
        )
    ) {
        return {
            baseline: nextBaseline,
            height: Math.round(vvHeight),
            top: 0,
        };
    }

    const scrollY = Math.max(0, finiteNumber(sample?.scrollY, 0));
    const pageTopPan = Math.max(0, finiteNumber(sample?.vvPageTop, 0) - scrollY);
    const bodyTop = finiteNumber(sample?.bodyTop, 0);
    const bodyPan = Math.max(0, -bodyTop - scrollY);
    const reconciledTop = Math.max(rawOffsetTop, pageTopPan, bodyPan);

    return {
        baseline: nextBaseline,
        height: Math.round(vvHeight),
        top: Math.round(reconciledTop),
    };
}

export function readBrowserViewportSample(win, doc) {
    const viewport = win?.visualViewport || null;
    const bodyTop = typeof doc?.body?.getBoundingClientRect === "function"
        ? doc.body.getBoundingClientRect().top
        : 0;
    return {
        innerWidth: win?.innerWidth ?? 0,
        innerHeight: win?.innerHeight ?? 0,
        scrollY: win?.scrollY ?? win?.pageYOffset ?? 0,
        bodyTop,
        vvWidth: viewport?.width ?? null,
        vvHeight: viewport?.height ?? null,
        vvOffsetTop: viewport?.offsetTop ?? 0,
        vvPageTop: viewport?.pageTop ?? 0,
        vvScale: viewport?.scale ?? 1,
        editableFocused: isEditableElement(doc?.activeElement || null),
    };
}
