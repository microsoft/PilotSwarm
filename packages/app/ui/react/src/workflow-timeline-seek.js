/**
 * Review ux-tester-fixes, rounds 3 and 4 (A): the timeline's one model for a moment whose visit is not loaded yet, and its
 * one loader of older visits. A seek is `{ target, token, kind, anchorId }`:
 *
 * - "seek": a place on the track before the oldest visit loaded (`target`, epoch ms);
 * - "rewind": Full rewind (the run's start, SEEK_START);
 * - "step": a Step back from the oldest visit loaded: the visit sorted just before `anchorId` (the replay frames' order:
 *   time, then visit number, then id), never a time, so visits begun in the same millisecond are not skipped.
 *
 * Rules:
 * - A newer seek replaces the one loading; the read under way goes on for it. Only the current seek moves the view.
 * - Coverage is read from the RETAINED frames only (timelineSeekResolve), by the loader and by the view alike. A target in
 *   a range the timeline let go (WORKFLOW_TIMELINE_VISITS_KEPT) settles at once at the oldest visit kept, short "evicted".
 * - One read at a time (`flight`, a generation): a read answered for an older generation (a run switch, unmount) is
 *   ignored, and a new seek after a reset owns a new read at once.
 * - A failed read, or TIMELINE_OLDER_PAGES_MAX pages read for one seek, ends the seek where the view is, with `short`.
 * - A cancel (Full forward, Live, Play, a step, a node chosen) ends the seek; a read under way only loads.
 *
 * Events: { type: "seek", target, token, kind, anchorId? }, { type: "cancel" }, { type: "reset" } (run switch, unmount),
 * { type: "settled", generation, ok, reason?, error? } (a read answered), and { type: "coverage", frames, evicted, more }
 * (what the timeline keeps now, after each render). A step returns `{ state, effects }`; effects are
 * { type: "read", generation, first } (first: the seek's first read), { type: "go", index, token, kind } and
 * { type: "short", reason, error, kind }. Pure.
 */
export const SEEK_START = -Infinity;

/** UXP-TL-04: the most older pages one seek (a place, a Step back, a Full rewind) reads. */
export const TIMELINE_OLDER_PAGES_MAX = 25;

/**
 * UXP-TL-04: the visit a slider value (epoch milliseconds) shows: the last visit that began at or before it (the first
 * when it is before every one); the right end (the newest visit, or past it) is Live, as timelineVisitAt reads it. Pure.
 */
export function timelineIndexAt(frames, value) {
    const list = Array.isArray(frames) ? frames : [];
    if (!list.length || !Number.isFinite(value)) return list.length - 1;
    let at = 0;
    for (let index = 0; index < list.length; index += 1) if (list[index].atMs <= value) at = index;
    return at;
}

export function timelineSeekInitial() {
    return { seek: null, flight: null, generation: 0, pages: 0 };
}

/**
 * Where a seek lands over what the timeline keeps (`frames`, oldest first; `evicted`: the oldest were let go; `more`: an
 * older page is left): null while it needs an older page, else `{ index, short }`. Every visit begun in a millisecond
 * is loaded once a visit of an earlier millisecond is (pages are newest first by entry time), so a target is covered when
 * a kept visit began before it, when no older page is left, or when the visits before the oldest kept were let go.
 */
export function timelineSeekResolve(seek, { frames = [], evicted = false, more = false } = {}) {
    const list = Array.isArray(frames) ? frames : [];
    if (!list.length) return more ? null : { index: 0, short: null };
    const oldest = list[0].atMs;
    if (seek.kind === "rewind") {
        if (more && !evicted) return null;
        return { index: 0, short: evicted && list.length > 1 ? "evicted" : null };
    }
    if (more && !evicted && !(oldest < seek.target)) return null;
    if (seek.kind === "step") {
        const at = list.findIndex(frame => frame.nodeExecutionId === seek.anchorId);
        if (at > 0) return { index: at - 1, short: null };
        if (evicted) return { index: 0, short: "evicted" };
        return { index: at === 0 ? 0 : timelineIndexAt(list, seek.target - 1), short: null };
    }
    if (evicted && oldest > seek.target) return { index: 0, short: "evicted" };
    return { index: timelineIndexAt(list, seek.target), short: null };
}

const result = (state, effects = []) => ({ state, effects });

export function timelineSeekReduce(state, event) {
    const now = state ?? timelineSeekInitial();
    switch (event?.type) {
        case "seek":
            return result({ ...now, pages: 0,
                seek: { target: event.target, token: event.token, kind: event.kind ?? "seek", anchorId: event.anchorId ?? null } });
        case "cancel":
            return result(now.seek ? { ...now, seek: null } : now);
        case "reset":
            return result({ ...now, seek: null, flight: null, pages: 0 });
        case "settled": {
            if (event.generation !== now.flight) return result(now);
            const next = { ...now, flight: null };
            if (event.ok || !next.seek) return result(next);
            return result({ ...next, seek: null },
                [{ type: "short", reason: event.reason ?? "failed", error: event.error ?? null, kind: now.seek.kind }]);
        }
        case "coverage": {
            const seek = now.seek;
            if (!seek) return result(now);
            const landed = timelineSeekResolve(seek, event);
            if (landed) {
                const effects = [{ type: "go", index: landed.index, token: seek.token, kind: seek.kind }];
                if (landed.short) effects.push({ type: "short", reason: landed.short, error: null, kind: seek.kind });
                return result({ ...now, seek: null }, effects);
            }
            if (now.flight !== null) return result(now);
            if (now.pages >= TIMELINE_OLDER_PAGES_MAX) return result({ ...now, seek: null }, [{ type: "short", reason: "cap", error: null, kind: seek.kind }]);
            const generation = now.generation + 1;
            return result({ ...now, flight: generation, generation, pages: now.pages + 1 }, [{ type: "read", generation, first: now.pages === 0 }]);
        }
        default:
            return result(now);
    }
}

/** Full forward is on with a visit in history, and while a seek loads (from Live or Latest too: it cancels the seek). */
export function timelineFullForwardOn({ count = 0, live = true, seeking = false } = {}) {
    return count > 0 && (!live || Boolean(seeking));
}
