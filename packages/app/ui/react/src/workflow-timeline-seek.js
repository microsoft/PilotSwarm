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

/**
 * Whether a place on the track (`value`, epoch ms) is sought rather than shown at once: an older page is left (`canOlder`)
 * and the place is at or before the oldest visit loaded (round 5: on its millisecond too, whose other visits may be on the
 * next page). Pure.
 */
export function timelineTapSeeks(frames, value, { canOlder = false } = {}) {
    const list = Array.isArray(frames) ? frames : [];
    return Boolean(canOlder) && list.length > 0 && Number.isFinite(value) && value <= list[0].atMs;
}

export function timelineSeekInitial() {
    return { seek: null, flight: null, generation: 0, pages: 0 };
}

/**
 * Where a seek lands over what the timeline keeps (`frames`, oldest first; `evicted`: the oldest were let go; `more`: an
 * older page is left): null while it needs an older page, else `{ index, short }` (index null: it stays where it is).
 *
 * Visits begun in the same millisecond are ordered by visit number and id, but the server pages them by time and a hashed
 * id, so a millisecond's visits can be split across pages. Where a seek lands is decided by one millisecond's visits (the
 * Step back's anchor's, or the latest one kept at or before the target), and that group is whole only once a visit of an
 * earlier millisecond is kept, or every visit is loaded and kept. Round 5: when visits were let go and the group may not
 * be whole, the seek ends where the view is ("evicted") rather than pick a visit of it; a target older than every visit
 * kept lands on the oldest kept ("evicted").
 */
export function timelineSeekResolve(seek, { frames = [], evicted = false, more = false } = {}) {
    const list = Array.isArray(frames) ? frames : [];
    if (!list.length) return more ? null : { index: 0, short: null };
    const oldest = list[0].atMs;
    const whole = !more && !evicted;
    if (seek.kind === "rewind") {
        if (more && !evicted) return null;
        return { index: 0, short: evicted && list.length > 1 ? "evicted" : null };
    }
    const stay = { index: null, short: "evicted" };
    if (seek.kind === "step") {
        const at = list.findIndex(frame => frame.nodeExecutionId === seek.anchorId);
        const ms = at >= 0 ? list[at].atMs : seek.target;
        if (!(oldest < ms) && !whole) return evicted ? stay : null;
        if (at > 0) {
            // The predecessor's millisecond must be whole too: a later visit of it may still be on an older page.
            const before = list[at - 1].atMs;
            if (before < ms && !(oldest < before) && !whole) return evicted ? stay : null;
            return { index: at - 1, short: null };
        }
        return { index: at === 0 ? 0 : timelineIndexAt(list, ms - 1), short: null };
    }
    let group = -1;
    for (let index = 0; index < list.length; index += 1) if (list[index].atMs <= seek.target) group = index;
    if (group < 0) {
        if (whole) return { index: 0, short: null };
        return evicted ? { index: 0, short: "evicted" } : null;
    }
    if (!(oldest < list[group].atMs) && !whole) return evicted ? stay : null;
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
                const effects = landed.index === null ? [] : [{ type: "go", index: landed.index, token: seek.token, kind: seek.kind }];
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
