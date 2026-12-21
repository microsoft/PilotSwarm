export const VISUAL_VIEWPORT_SCALE_EPSILON = 0.02;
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

function unwrapActiveElement(element) {
    let cur = element;
    let guard = 0;
    while (cur && cur.shadowRoot && cur.shadowRoot.activeElement && cur.shadowRoot.activeElement !== cur && guard < 8) {
        cur = cur.shadowRoot.activeElement;
        guard += 1;
    }
    return cur;
}

export function isEditableElement(element) {
    const target = unwrapActiveElement(element);
    if (!target || target.disabled) return false;
    const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") {
        const type = typeof target.type === "string" ? target.type.toLowerCase() : "text";
        return !NON_TEXT_INPUT_TYPES.has(type);
    }
    if (target.isContentEditable === true) return true;
    if (typeof target.getAttribute === "function") {
        const attr = target.getAttribute("contenteditable");
        if (attr === "" || attr === "true" || attr === "plaintext-only") return true;
    }
    return false;
}

/**
 * True when the focused element is editable or is an iframe whose inner focus
 * cannot be inspected from the host document (canvas / artifact frames).
 * Unfocused-only viewport recovery rules must not fire while this is true.
 */
export function mayHoldKeyboardFocus(element) {
    const target = unwrapActiveElement(element);
    if (!target) return false;
    const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
    if (tag === "IFRAME") return true;
    return isEditableElement(target);
}

/**
 * Reconcile mobile layout and visual viewport measurements into the fixed shell
 * rectangle { height, top, unscaled } for --ps-app-height and --ps-app-top.
 *
 * Uses `layoutHeight = Math.max(innerHeight, clientHeight)` as the fixed
 * positioning container height: on iOS Safari under default `resizes-visual`,
 * `position: fixed` is laid out against `layoutViewportRect`
 * (`documentElement.clientHeight`), whereas `window.innerHeight` can dip below
 * `clientHeight` while panning with the software keyboard open.
 *
 * Handles four mobile Safari/WKWebView states at scale === 1:
 *  1. Standard iOS visualViewport shrink + pan (offsetTop / pageTop).
 *  2. iOS 26 pan under-report (WebKit Bug 311821): pageTop or -bodyTop exceeds
 *     offsetTop; pick the largest pan signal net of document scrollY, clamped
 *     to [0, layoutHeight - vvHeight].
 *  3. Layout-viewport resize (resizes-content / WebKit Bug 332686): when both
 *     window.innerHeight and documentElement.clientHeight shrink to match
 *     visualViewport.height, the exact upper bound layoutHeight - vvHeight === 0
 *     zeroes stale offsetTop.
 *  4. Dynamic Island post-keyboard height drift (WebKit Bug 300523): when no
 *     editable element or iframe holds focus and 0 < layoutHeight - vvHeight < 120,
 *     restore layoutHeight and top 0.
 */
export function reconcileVisualViewport(sample) {
    const innerHeight = Math.max(0, finiteNumber(sample?.innerHeight, 0));
    const clientHeight = Math.max(0, finiteNumber(sample?.clientHeight, 0));
    const layoutHeight = Math.max(innerHeight, clientHeight);
    const vvHeight = finiteNumber(sample?.vvHeight, 0);
    const scale = finiteNumber(sample?.vvScale, 1);
    const unscaled = Math.abs(scale - 1) <= VISUAL_VIEWPORT_SCALE_EPSILON;

    if (!(vvHeight > 0)) {
        return {
            height: Math.round(layoutHeight),
            top: 0,
            unscaled,
        };
    }

    const rawOffsetTop = Math.max(0, finiteNumber(sample?.vvOffsetTop, 0));
    if (!unscaled) {
        return {
            height: Math.round(vvHeight),
            top: Math.round(rawOffsetTop),
            unscaled: false,
        };
    }

    const editableFocused = Boolean(sample?.editableFocused);
    const drift = layoutHeight - vvHeight;
    if (!editableFocused && layoutHeight > 0 && drift > 0 && drift < VISUAL_VIEWPORT_POST_KB_DRIFT_MAX_PX) {
        return {
            height: Math.round(layoutHeight),
            top: 0,
            unscaled: true,
        };
    }

    const scrollY = Math.max(0, finiteNumber(sample?.scrollY, 0));
    const pageTopPan = Math.max(0, finiteNumber(sample?.vvPageTop, 0) - scrollY);
    const bodyTop = finiteNumber(sample?.bodyTop, 0);
    const bodyPan = Math.max(0, -bodyTop - scrollY);
    const reconciledTop = Math.max(rawOffsetTop, pageTopPan, bodyPan);
    const maxTop = layoutHeight > 0 ? Math.max(0, layoutHeight - vvHeight) : reconciledTop;

    return {
        height: Math.round(vvHeight),
        top: Math.round(Math.min(reconciledTop, maxTop)),
        unscaled: true,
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
        clientHeight: doc?.documentElement?.clientHeight ?? 0,
        scrollY: win?.scrollY ?? win?.pageYOffset ?? 0,
        bodyTop,
        vvWidth: viewport?.width ?? null,
        vvHeight: viewport?.height ?? null,
        vvOffsetTop: viewport?.offsetTop ?? 0,
        vvPageTop: viewport?.pageTop ?? 0,
        vvScale: viewport?.scale ?? 1,
        editableFocused: mayHoldKeyboardFocus(doc?.activeElement || null),
    };
}
