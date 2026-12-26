// The canvas comment model (canvas-comments.js) for UI core. Node hosts and
// tests import it at once; the portal's browser build replaces this file
// with canvas-comments-model.browser.js, which loads the model on first use.
import * as model from "./canvas-comments.js";

/** The loaded model, or null while it loads (never null here). */
export function canvasCommentsModel() {
    return model;
}

/** The model, loaded if needed. */
export function loadCanvasCommentsModel() {
    return Promise.resolve(model);
}
