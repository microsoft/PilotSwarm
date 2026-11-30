/**
 * Review ux-tester-fixes, round 3 (A): the timeline's one model for a moment whose visit is not loaded yet. A tap on the
 * track before the oldest visit loaded, Full rewind (the run's start, SEEK_START) and a Step back from the oldest visit
 * loaded (the moment before it) are each a seek: `{ target, token, kind }`, or null. One loader reads older visits while
 * a seek wants a page (timelineSeekWantsPage); the view does not move while it loads, and the thumb shows the target.
 *
 * - A newer seek replaces the target (the loader keeps going); only the latest target ever moves the view.
 * - Once the target is covered (a visit loaded at or before it, or no older page is left), the step says where to go
 *   (`go`) and the seek ends.
 * - A read that fails (or the page cap) ends the seek where the view is, and says why (`short`).
 * - A cancel (Full forward, Live, Play, a step or a node chosen, a run switch, unmount) ends it; later pages only load.
 *
 * Pure: the run view keeps the state and does what a step says.
 */
export const SEEK_START = -Infinity;

const settled = seek => ({ seek, go: null, short: null });

/**
 * One step of the model. Events: { type: "seek", target, token, kind? }, { type: "cancel" }, { type: "loaded", oldestMs,
 * more } (what is loaded now: the oldest visit's start, null with none, and whether an older page is left), and
 * { type: "failed", reason, error? }. Returns { seek, go: { target, kind, token } | null, short: { reason, error, kind } | null }.
 */
export function timelineSeekStep(seek, event) {
    switch (event?.type) {
        case "seek":
            return settled({ target: event.target, token: event.token, kind: event.kind ?? "seek" });
        case "cancel":
            return settled(null);
        case "loaded": {
            if (!seek) return settled(null);
            const covered = !event.more || (event.oldestMs !== null && event.oldestMs !== undefined && event.oldestMs <= seek.target);
            return covered ? { seek: null, go: { target: seek.target, kind: seek.kind, token: seek.token }, short: null } : settled(seek);
        }
        case "failed":
            return seek ? { seek: null, go: null, short: { reason: event.reason ?? "failed", error: event.error ?? null, kind: seek.kind } } : settled(null);
        default:
            return settled(seek ?? null);
    }
}

/** Whether a seek still needs an older page: it exists, an older page is left, and no loaded visit began by its target. */
export function timelineSeekWantsPage(seek, { oldestMs = null, more = false } = {}) {
    return Boolean(seek) && Boolean(more) && (oldestMs === null || oldestMs > seek.target);
}

/** Full forward is on with a visit in history, and while a seek loads (from Live or Latest too: it cancels the seek). */
export function timelineFullForwardOn({ count = 0, live = true, seeking = false } = {}) {
    return count > 0 && (!live || Boolean(seeking));
}
