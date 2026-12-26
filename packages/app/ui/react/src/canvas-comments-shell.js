// The part of the canvas comment layer that the portal loads at start. It
// decides when to load the layer (canvas-comments-layer.js), draws the
// surface around the canvas frame, and gives the pane a stand-in until the
// layer is there. The surface and the frame keep one element tree before and
// after the load, so the frame never remounts.
import React from "react";
import { useControllerSelector } from "./use-controller-state.js";

export const COMMENT_LIST_SIDE_MIN_PANE = 700;

/**
 * The comment script for the session canvas frame, loaded on first use: it
 * is large, and most portal starts never draw a canvas with comments.
 */
export function loadCanvasCommentScript() {
    return import("./canvas-comment-script.js").then((m) => m.CANVAS_COMMENT_SCRIPT);
}

let loadedLayer = null;
let loadingLayer = null;

/** The comment layer and UI core's comment model, loaded once. A failed load is tried again on the next call. */
export function loadCanvasCommentsLayer(controller) {
    if (loadedLayer) return Promise.resolve(loadedLayer);
    if (!loadingLayer) {
        const model = typeof controller?.ensureCanvasCommentsModel === "function" ? controller.ensureCanvasCommentsModel() : null;
        loadingLayer = Promise.all([import("./canvas-comments-layer.js"), model]).then(([layer]) => {
            loadedLayer = layer;
            return layer;
        }, (error) => {
            loadingLayer = null;
            throw error;
        });
    }
    return loadingLayer;
}

const NO_COMMENTS = Object.freeze({ available: false, threads: [], mySaved: [], batches: [] });

/**
 * The comment state of one canvas pane. The layer loads when a canvas is
 * shown and the server advertises canvas comments. Until then the pane gets a
 * stand-in with no comment controls. `inject` (the frame gets the comment
 * script) is decided here, so the frame's document does not change when the
 * layer arrives. Render `host` once in the pane: it runs the layer's state and
 * hands it back after each change.
 */
export function useCanvasCommentsPane({ controller, view, mobile = false, visible = true }) {
    const advertised = useControllerSelector(controller, (state) => state?.canvasComments?.available === true);
    const inject = advertised && Boolean(view?.sessionId) && view?.comments !== false;
    const [layer, setLayer] = React.useState(loadedLayer);
    const [hostUi, setHostUi] = React.useState(null);
    const wanted = inject && visible;
    React.useEffect(() => {
        if (layer || !wanted) return undefined;
        let current = true;
        loadCanvasCommentsLayer(controller).then((loaded) => { if (current) setLayer(loaded); }, () => {});
        return () => { current = false; };
    }, [controller, layer, wanted]);
    const ui = React.useMemo(() => (layer && hostUi
        ? { ...hostUi, layer, frame: { ...hostUi.frame, inject, Bridge: layer.CanvasCommentFrameBridge } }
        : { available: false, header: null, comments: NO_COMMENTS, listOpen: false, draft: null, layer: null, frame: { inject } }),
    [layer, hostUi, inject]);
    const host = layer ? React.createElement(layer.CanvasCommentsUiHost, { controller, view, mobile, visible, onUi: setHostUi }) : null;
    return { ui, host };
}

/** The header's comment control, from the layer; nothing until it loads. */
export function CanvasCommentsHeaderControl({ ui, variant = "bar" }) {
    return ui?.layer ? React.createElement(ui.layer.CanvasCommentsHeaderControl, { ui, variant }) : null;
}

/** "Send N saved", from the layer; nothing until it loads. */
export function CanvasCommentsSendChip({ ui }) {
    return ui?.layer ? React.createElement(ui.layer.CanvasCommentsSendChip, { ui }) : null;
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
 * tree is the same with comments on, off, unavailable or not loaded yet, so
 * the frame is never remounted by a change here.
 */
export function CanvasCommentsSurface({ ui, children }) {
    const rootRef = React.useRef(null);
    const overlayRef = React.useRef(null);
    const width = useWidth(rootRef);
    const layer = ui?.layer || null;
    const active = Boolean(ui?.available && layer);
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
                React.createElement(layer.CanvasCommentsOverlayContent, { ui, overlayRef }))
            : null,
        listShown && overlayList ? React.createElement(layer.CanvasCommentsListPanel, { ui, overlay: true }) : null),
    listShown && !overlayList ? React.createElement(layer.CanvasCommentsListPanel, { ui, overlay: false }) : null);
}
