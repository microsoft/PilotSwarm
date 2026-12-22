// The portal's canvas comment model (canvas-comments.js), loaded on first
// use so that it is not in the startup bundle. The controller waits for it
// before any comment work (ensureCanvasCommentsModel); the reducer holds a
// comment action that comes earlier until it loads.
let model = null;
let loading = null;

/** The loaded model, or null while it is not loaded. */
export function canvasCommentsModel() {
    return model;
}

/** The model, loaded if needed. A failed load is tried again on the next call. */
export function loadCanvasCommentsModel() {
    if (model) return Promise.resolve(model);
    if (!loading) {
        loading = import("./canvas-comments.js").then((loaded) => {
            model = loaded;
            return loaded;
        }, (error) => {
            loading = null;
            throw error;
        });
    }
    return loading;
}
