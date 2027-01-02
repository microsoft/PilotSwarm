import { normalizeSessionSortMode, normalizeSessionUsage, reconcileSessionSort } from "./session-sort.js";
import { normalizeMoa } from "./moa.js";
import { normalizeWorkflowLayouts, workflowLayoutsWith } from "./workflow-layouts.js";
import { SESSION_DEFINITION_READS_MAX, isWorkflowTestBench } from "./workflow-session-definitions.js";
import { workflowArrivalAutoOpen, workflowLifecycleObserve } from "./workflow-lifecycle.js";
import { normalizeThemeSound } from "./theme-sound.js";
import { DEFAULT_THEME_ID, getTheme } from "./themes/index.js";
import { normalizeCodeFont } from "./code-font.js";
import { retainSessionWarnings } from "./session-errors.js";
import { buildSessionTree, isManuallyOrderableSession } from "./session-tree.js";
import { TERMINAL_SESSION_STATUSES, isTerminalSession, isTerminatedRowId, isVirtualSessionRowId, terminatedRowParentId } from "./terminated-group.js";
import { FOCUS_REGIONS } from "./commands.js";
import { DEFAULT_HISTORY_EVENT_LIMIT, dedupeChatMessages } from "./history.js";
import { getPromptInputRows } from "./layout.js";
import { SYSTEM_OWNER_KEY, isSessionListed, ownerKeyForOwner, selectSessionRows } from "./selectors.js";
import { systemSessionSortOrder } from "./system-titles.js";
import { createMotdState, createMotdAdminState, canReadMotd, motdPrincipal } from "./motd.js";
import { positiveEventSeq } from "./canvas-actions.js";
import {
    normalizeWorkflowPanelHeights, normalizeWorkflowPanelWidths, selectWorkflowTabContext, WORKFLOW_SIDE_TAB, workflowAncestorOf, workflowDefinitionName, workflowNodeStateOfSession, workflowOwnerId,
    workflowSelectionTarget,
} from "./workflow-owner.js";
import {
    normalizeArtifactEntries,
    normalizeSessionOwnerFilter,
    normalizeSessionPause,
    normalizeStoredActiveSessionId,
    normalizeStoredCanvasPrefs,
    canvasKey,
    parseCanvasKey,
    canvasSlotOf,
    isCanvasSlot,
    CANVAS_SLOT_MAX,
    normalizeStoredCollapsedSessionIds,
    normalizeStoredOpenTerminatedSessionIds,
    normalizeStoredDesktopPanes,
    normalizeSidePaneTab,
    normalizeStoredLayoutAdjustments,
    normalizeStoredPinnedSessionIds,
    normalizeStoredSessionOrder,
    BUDGET_SERIES_DAYS,
    BUDGET_SERIES_RANGES,
    createInitialState,
    SESSION_VIEW_LAYOUT_KEYS,
    defaultSessionView,
    normalizeStoredSessionViews,
    normalizeChatReading,
} from "./state.js";

/**
 * Is this package detail/tree/changelog response for a selection the user has
 * already left? Responses carry the selectionSeq captured when their fetch
 * started; the NAME alone cannot tell two copies of a shadowed name apart
 * (scope shadowing: one name, two packages), so a name-only guard let a slow
 * response for one copy land on top of the other. Name-only actions (older
 * hosts) keep the historical name compare.
 */
function packageResponseIsStale(packages, action) {
    if (packages.selectedName !== action.name) return true;
    if (typeof action.seq === "number") return (packages.selectionSeq ?? 0) !== action.seq;
    return false;
}

function clearFeatureIdentity(features) {
    return { mode: "mine", userId: null, data: null, users: [], drafts: {}, loading: false, saving: false,
        error: null, generation: (features?.generation || 0) + 1, fetchedAt: null, userQuery: "" };
}

function featurePrincipalKey(principal) {
    return JSON.stringify([principal?.provider, principal?.subject]);
}

function motdForIdentity(state, auth = state.auth, profile = state.admin.profile) {
    const previous = motdPrincipal(state);
    const next = motdPrincipal({ auth, admin: { profile } });
    if (featurePrincipalKey(previous) !== featurePrincipalKey(next))
        return createMotdState((state.motd?.generation || 0) + 1, state.motd?.portalEnabled);
    const admin = (a, p) => a?.authorization?.role
        ? ["admin", "anonymous"].includes(a.authorization.role) && p?.isAdmin !== false : p?.isAdmin === true;
    if (admin(state.auth, state.admin.profile) !== admin(auth, profile))
        return { ...state.motd, generation: (state.motd?.generation || 0) + 1, preview: null, reading: false,
            images: Object.fromEntries(Object.entries(state.motd.images).map(([id, pictures]) =>
                [id, { ...pictures, attempted: {}, failures: {} }])) };
    return state.motd;
}

/** A provider name, or null. Names are cluster-unique and never blank. */
function normalizeProviderName(value) {
    const name = String(value ?? "").trim();
    return name ? name : null;
}

/** The Model Providers pane without its notice, which tells of one finished change only. */
function withoutProviderNotice(modelProviders) {
    const mutation = modelProviders?.mutation;
    if (mutation?.notice == null) return modelProviders;
    return { ...modelProviders, mutation: { ...mutation, notice: null } };
}

function cloneHistoryMap(historyMap) {
    return new Map(historyMap);
}

function cloneCollapsedIds(collapsedIds) {
    return new Set(collapsedIds);
}

function clonePinnedIds(pinnedIds) {
    return Array.isArray(pinnedIds) ? [...pinnedIds] : [];
}

function cloneSelectedIds(selectedIds) {
    return Array.isArray(selectedIds) ? [...selectedIds] : [];
}

const ROW_VISUAL_STATUS_HOLD_MS = 5000;

function pruneIdList(ids, byId) {
    const out = [];
    const seen = new Set();
    for (const id of ids || []) {
        if (!id || seen.has(id)) continue;
        if (!byId[id]) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

function sessionHasAncestor(byId, sessionId, ancestorId) {
    const visited = new Set();
    let cursor = byId[sessionId]?.parentSessionId || null;
    while (cursor && !visited.has(cursor)) {
        if (cursor === ancestorId) return true;
        visited.add(cursor);
        cursor = byId[cursor]?.parentSessionId || null;
    }
    return false;
}

function normalizeSessionSelection(ids, byId, preferredSessionId = null) {
    const pruned = pruneIdList(ids, byId).filter(id => !byId[id]?.isSystem && !byId[id]?.isGroup);
    const preferred = preferredSessionId ? String(preferredSessionId) : null;
    const ordered = preferred && pruned.includes(preferred)
        ? pruned.filter(id => id === preferred || (
            !sessionHasAncestor(byId, id, preferred) && !sessionHasAncestor(byId, preferred, id)))
        : pruned;
    const next = [];
    for (const id of ordered) {
        const related = next.filter(candidate => candidate !== id && (
            sessionHasAncestor(byId, id, candidate) || sessionHasAncestor(byId, candidate, id)));
        for (const remove of related) next.splice(next.indexOf(remove), 1);
        next.push(id);
    }
    return next;
}

function isPinnableSession(session) {
    return Boolean(
        session
        && !session.isSystem
        && (session.isGroup || (!session.parentSessionId && !session.groupId)),
    );
}

/**
 * Keep a pin unless the row is loaded AND demonstrably no longer pinnable.
 *
 * Same rule, and the same reasoning, as pruneCollapsedIds below: a row missing
 * from the current listing has NOT been unpinned. Not-loaded, filtered out,
 * on another page, or simply slower to arrive are indistinguishable from here,
 * and none of them is the user changing their mind.
 *
 * This ran unguarded on every `sessions/loaded`, so any listing that did not
 * happen to contain the pinned row dropped the pin — and because pinnedIds is
 * a dependency of the profile-save effect, the emptied list was then written
 * back to the server as the user's preference. That is a one-way ratchet: the
 * pin did not survive a restart, and the destroyed preference propagated to
 * every other device, which is why a pin set on the desktop never reached the
 * phone.
 *
 * A session that is genuinely present and NOT pinnable (moved into a group or
 * under a parent, or a system row) is a real signal, so that still drops.
 */
function computeHasWaitingSession(byId) {
    for (const session of Object.values(byId || {})) {
        if (session?.pendingQuestion?.question) return true;
    }
    return false;
}

function arraysEqualShallow(left, right) {
    if (left === right) return true;
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

function stabilizeCollapsedIds(next, previous) {
    return previous instanceof Set && setsEqual(next, previous) ? previous : next;
}

function prunePinnedIds(ids, byId) {
    if (!Array.isArray(ids)) return [];
    const out = [];
    const seen = new Set();
    let changed = false;
    for (const id of ids) {
        if (!id || seen.has(id)) {
            changed = true;
            continue;
        }
        seen.add(id);
        const session = byId?.[id];
        // Absent from this listing tells us nothing — keep it. A stale id
        // matches no row and hoists nothing; a wrongly dropped one costs the
        // user their pin permanently.
        if (!session || isPinnableSession(session)) out.push(id);
        else changed = true;
    }
    return changed ? out : ids;
}

/**
 * Fold a freshly applied profile's canvasPrefs over the local map. Two rules:
 *
 * - `lastViewedRev` merges by MAX. A poll snapshotted before a local view and
 *   applied after must not regress what this window has already seen — same
 *   monotonicity the revision counter itself keeps.
 * - Entries prune like pins: absent-from-listing proves nothing (the listing
 *   is paged), but a session PRESENT as a child or group can never have a
 *   canvas, and a default-valued entry ({optedOut:false, lastViewedRev:0})
 *   says nothing worth storing. Both drop, which is what keeps the map from
 *   growing one dead key per session forever.
 */
function mergeCanvasPrefs(local, stored, byId) {
    const out = {};
    const keys = new Set([...Object.keys(stored || {}), ...Object.keys(local || {})]);
    for (const sessionId of keys) {
        const storedEntry = (stored || {})[sessionId];
        const localEntry = (local || {})[sessionId];
        const merged = {
            // A local-only entry (viewed since the poll was snapshotted) must
            // survive the apply — dropping it un-views what this window saw.
            optedOut: storedEntry ? storedEntry.optedOut : Boolean(localEntry?.optedOut),
            lastViewedRev: Math.max(storedEntry?.lastViewedRev || 0, localEntry?.lastViewedRev || 0),
            lastViewedDataRev: Math.max(storedEntry?.lastViewedDataRev || 0, localEntry?.lastViewedDataRev || 0),
            // The Workflow panel's receipt (owner F4) merges by MAX like the canvas's.
            ...((storedEntry?.lastViewedWorkflowAt || localEntry?.lastViewedWorkflowAt)
                ? { lastViewedWorkflowAt: Math.max(storedEntry?.lastViewedWorkflowAt || 0, localEntry?.lastViewedWorkflowAt || 0) }
                : {}),
            // Latest write wins is unknowable here; the local value is the one
            // this window just dragged, so it outranks the poll.
            ...((localEntry?.zenRailPx || storedEntry?.zenRailPx)
                ? { zenRailPx: localEntry?.zenRailPx || storedEntry?.zenRailPx }
                : {}),
        };
        if (!merged.optedOut && merged.lastViewedRev === 0 && merged.lastViewedDataRev === 0 && !merged.zenRailPx && !merged.lastViewedWorkflowAt) continue;
        const session = byId?.[parseCanvasKey(sessionId).sessionId];
        if (session && session.isGroup) continue;
        out[sessionId] = merged;
    }
    return out;
}


/**
 * Keep a collapse flag unless the session is genuinely gone.
 *
 * "Collapsible" means the row is a folder OR has at least one LOADED child.
 * Sub-agent children arrive lazily, so a parent is routinely not collapsible
 * yet at the moment the profile is applied — dropping its flag there is why
 * parent/sub-agent expansion never survived a reload, while folders (whose
 * rows load with the listing) mostly did.
 *
 * So: a row we cannot currently see keeps its state. Not-loaded, filtered
 * out, on another page, or simply slower to arrive are all indistinguishable
 * from here, and none of them is the user changing their mind. The flag is a
 * preference about a row, not a fact about the current listing.
 *
 * Nothing prunes on deletion either, and deliberately: there is no signal
 * that means "deleted" as opposed to "not in this listing". A row missing
 * from sessions/loaded may have been filtered, paged out, or simply not
 * arrived yet, and treating that as deletion is precisely the bug above. A
 * stale id costs one string and orders nothing; a wrongly dropped one costs
 * the user's layout. If a session really is gone its id is inert, and if it
 * comes back it returns exactly as the user left it.
 *
 * What protects you when something vanishes UNDER you is separate and
 * already here: reconcileCollapsedIdsForActiveSession force-expands every
 * ancestor of the active session, so the row you are actually looking at can
 * never end up hidden inside a collapsed parent.
 */
function pruneCollapsedIds(collapsedIds) {
    // Keeps everything. "Loaded but not collapsible yet" is the common case
    // for a parent whose children have not arrived, so even that cannot be
    // used to drop a flag — which is what made this function's original
    // filter lose parent/sub-agent expansion on every reload.
    return cloneCollapsedIds(collapsedIds);
}


function collectSessionAncestorIds(sessionId, byId) {
    const ancestors = [];
    const seen = new Set([sessionId]);
    let session = byId?.[sessionId] || null;

    while (session) {
        let parentId = null;
        if (session.parentSessionId && byId?.[session.parentSessionId]) {
            parentId = session.parentSessionId;
        } else if (!session.isGroup && session.groupId && byId?.[`group:${session.groupId}`]) {
            parentId = `group:${session.groupId}`;
        }

        if (!parentId || seen.has(parentId)) break;
        ancestors.push(parentId);
        seen.add(parentId);
        session = byId[parentId] || null;
    }

    return ancestors;
}

function reconcileCollapsedIdsForActiveSession(collapsedIds, byId, activeSessionId) {
    const next = pruneCollapsedIds(collapsedIds, byId);
    if (!activeSessionId || !byId?.[activeSessionId]) return next;
    for (const ancestorId of collectSessionAncestorIds(activeSessionId, byId)) {
        next.delete(ancestorId);
    }
    return next;
}

/**
 * Plan 3 (R7): the members of this session's path (the session and its ancestors) that sit in a Terminated row, with
 * the row's parent. A child sits in its parent's Terminated row when it has ended and its parent is a loaded session
 * (folder members are never grouped), as buildSessionTree groups it. `path` lists, in order, every member the walk
 * reached (`visited` holds the same ids); `unresolvedId` is the last of them when its parent is not loaded.
 */
function terminatedPathMembers(byId, sessionId) {
    const members = [];
    const path = [];
    const visited = new Set();
    let unresolvedId = null;
    let session = sessionId ? byId?.[sessionId] || null : null;
    while (session && !visited.has(session.sessionId)) {
        visited.add(session.sessionId);
        path.push(session.sessionId);
        const parent = session.parentSessionId ? byId[session.parentSessionId] || null : null;
        if (!parent) {
            if (session.parentSessionId) unresolvedId = session.sessionId;
            break;
        }
        if (!parent.isGroup && isTerminalSession(session)) members.push({ sessionId: session.sessionId, parentSessionId: parent.sessionId });
        session = parent;
    }
    return { members, path, visited, unresolvedId };
}

/** `openIds` with these parents' Terminated rows open. Returns `openIds` itself when all are open; copies it at most once. */
function openTerminatedRows(openIds, members) {
    let next = null;
    for (const { parentSessionId } of members) {
        if ((next || openIds)?.has?.(parentSessionId)) continue;
        next ||= new Set(openIds || []);
        next.add(parentSessionId);
    }
    return next || openIds;
}

/**
 * Plan 3 (R7): every Terminated row that holds this session or one of its ancestors, open, so the session is not hidden
 * inside a closed one. Returns `openIds` itself when nothing opens. The set is copied at most once, however many rows
 * open (a deep path under many open rows stays linear).
 */
function revealOpenTerminatedIds(openIds, byId, sessionId) {
    return openTerminatedRows(openIds, terminatedPathMembers(byId, sessionId).members);
}

/**
 * Plan 3 (R7): the part of the selection's path the walk cannot reach, because the parent of its last member is not
 * loaded. Appends that parent to `path` and then, while the remembered path holds it (`knownAt`: id -> index in
 * `knownPath`), the ancestors remembered above it, as long as they stay one chain: a loaded ancestor whose parent is now
 * another session ends it, and so does a cycle.
 */
function carryUnresolvedAncestry(byId, { path, visited, unresolvedId }, knownPath, knownAt) {
    const knownParentOf = id => (knownAt.has(id) ? knownPath[knownAt.get(id) + 1] : undefined);
    let parentId = byId[unresolvedId].parentSessionId;
    while (parentId && !visited.has(parentId)) {
        path.push(parentId);
        visited.add(parentId);
        const childId = parentId;
        parentId = knownParentOf(childId);
        if (byId[childId] && byId[childId].parentSessionId !== parentId) return;
    }
}

// Plan 3 (R7): what the reveal still waits for on the selection's path (`terminatedRevealWatch`, id -> one of these).
// A member of the path found in a Terminated row while it is in the watch opens the rows that hold the session.
//   FINISH_PENDING: a finish not shown yet. The member was last seen running, or it was finished where no row could
//                   hold it (its parent was not loaded) when it finished or when the session was chosen.
//   NOT_REACHED:    a part of the path that the selection's own reveal (a) has not reached: it was not loaded when the
//                   path came to it. When the walk reaches it, the reveal goes on above it, as at the choice itself.
const FINISH_PENDING = "finish";
const NOT_REACHED = "unreached";

function sameWatch(a, b) {
    if (a === b) return true;
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [id, kind] of a) if (b.get(id) !== kind) return false;
    return true;
}

/**
 * Plan 3 (R7, amended 2026-11-17 after the owner's try-out): the Terminated rows that hold the session on screen (the
 * active session or the Workflow row the list highlights) open only when
 *   (a) the selection moves to it: a new selection key, or an explicit choice (`force`: a click, the keyboard, a link).
 *       A part of its path that is not loaded yet is revealed when it loads (NOT_REACHED);
 *   (b) it or an ancestor on its path finishes while it is the selection: a member of a Terminated row on the path that
 *       was running just before this update (`previousById`), or whose finish is still pending (FINISH_PENDING).
 * A change of the path alone (a member re-parented under a session that had already finished, one that leaves a
 * listing and comes back, a new session on the path) is neither, and any other listing, merge or status update leaves
 * the rows as they are, so a row the person closed stays closed.
 *
 * Remembered, per selection: its key (`terminatedRevealKey`), its path as last known (`terminatedRevealPath`, from the
 * session up) and the watch (`terminatedRevealWatch`, ids of that path only). They are the current path, not a history:
 * each update replaces them, and only the part above a parent that is not loaded is carried from what was known
 * (carryUnresolvedAncestry). Each update costs O(depth).
 * Returns { openTerminatedIds, key, path, watch }; `path` and `watch` are the remembered ones themselves when unchanged.
 */
function revealTerminatedRowsForSelection(sessions, sessionId, { force = false, previousById = null } = {}) {
    const byId = sessions.byId;
    const walk = terminatedPathMembers(byId, sessionId);
    const { members, path } = walk;
    const sameKey = sessions.terminatedRevealKey === sessionId;
    const chosen = force || !sameKey;
    const knownPath = chosen ? null : sessions.terminatedRevealPath;
    const known = chosen ? null : sessions.terminatedRevealWatch;
    const knownAt = new Map();
    (knownPath || []).forEach((id, at) => knownAt.set(id, at));
    const walked = path.length;
    if (walk.unresolvedId) carryUnresolvedAncestry(byId, walk, knownPath, knownAt);

    const watch = new Map();
    // Whether the selection's reveal is placing this part of the path: from the start at the choice (a), and above a
    // part it had not reached until now.
    let reaching = chosen;
    let opens = false;
    path.forEach((id, at) => {
        const session = byId[id] || null;
        const was = known?.get(id);
        const reachedNow = reaching && !knownAt.has(id);
        const ranBefore = Boolean(previousById?.[id]) && !isTerminalSession(previousById[id]);
        if (at < walked) {
            const parent = session.parentSessionId ? byId[session.parentSessionId] || null : null;
            if (parent && !parent.isGroup && isTerminalSession(session)) {
                // In a Terminated row now: (a) reaching it, or (b) a finish seen in this update or still pending.
                if (reachedNow || was || ranBefore) opens = true;
            } else if (!isTerminalSession(session)) {
                watch.set(id, FINISH_PENDING);
            } else if (session.parentSessionId && !parent && (reachedNow || was || ranBefore)) {
                watch.set(id, FINISH_PENDING);
            }
            if (was === NOT_REACHED) reaching = true;
        } else if (was) {
            watch.set(id, was);
        } else if (session ? !isTerminalSession(session) || ranBefore : reachedNow) {
            watch.set(id, session ? FINISH_PENDING : NOT_REACHED);
        }
    });
    const openTerminatedIds = opens ? openTerminatedRows(sessions.openTerminatedIds, members) : sessions.openTerminatedIds;
    const rememberedPath = sameKey ? sessions.terminatedRevealPath : null;
    const samePath = Array.isArray(rememberedPath) && rememberedPath.length === path.length && path.every((id, at) => rememberedPath[at] === id);
    return {
        openTerminatedIds,
        key: sessionId,
        path: samePath ? rememberedPath : path,
        watch: sameKey && sameWatch(watch, sessions.terminatedRevealWatch) ? sessions.terminatedRevealWatch : watch,
    };
}

/**
 * Today's ancestor expansion for the session the list must show, plus, with `terminated`, R7 for it
 * (revealTerminatedRowsForSelection; `terminated.force` for an explicit choice, `terminated.previousById` for the session
 * records before this update). Without `terminated` the Terminated rows stay as they are. Returns the sessions slice with
 * the collapsed and open sets, the remembered reveal and the tree updated, or the same slice when none of them changes.
 */
function revealSessionInList(sessions, sessionId, { terminated = null } = {}) {
    if (!sessionId || !sessions.byId?.[sessionId]) return sessions;
    const collapsedIds = reconcileCollapsedIdsForActiveSession(sessions.collapsedIds, sessions.byId, sessionId);
    const collapsedChanged = !setsEqual(collapsedIds, sessions.collapsedIds);
    const reveal = terminated
        ? revealTerminatedRowsForSelection(sessions, sessionId, { force: terminated.force === true, previousById: terminated.previousById || null })
        : null;
    const openTerminatedIds = reveal ? reveal.openTerminatedIds : sessions.openTerminatedIds;
    const treeChanged = collapsedChanged || openTerminatedIds !== sessions.openTerminatedIds;
    const revealChanged = Boolean(reveal) && (reveal.key !== sessions.terminatedRevealKey
        || reveal.path !== sessions.terminatedRevealPath || reveal.watch !== sessions.terminatedRevealWatch);
    if (!treeChanged && !revealChanged) return sessions;
    const nextCollapsedIds = collapsedChanged ? collapsedIds : sessions.collapsedIds;
    return {
        ...sessions,
        collapsedIds: nextCollapsedIds,
        openTerminatedIds,
        ...(revealChanged ? { terminatedRevealKey: reveal.key, terminatedRevealPath: reveal.path, terminatedRevealWatch: reveal.watch } : {}),
        flat: treeChanged
            ? buildSessionTree(Object.values(sessions.byId || {}), nextCollapsedIds, sessions.orderById, sessions.pinnedIds, sessions.manualOrder, { openTerminatedIds })
            : sessions.flat,
    };
}

/**
 * Plan 3 (R7): whether the active session is hidden only because the person closed a Terminated row that holds it: with
 * the rows on its path open it would be listed. Under a search every Terminated row already shows open (R9), so there a
 * closed row hides nothing. Only reached when a filter applies and the session is not listed; the extra tree is built
 * only when its path has a closed row.
 */
function hiddenOnlyByClosedTerminatedRows(state, sessionId) {
    const sessions = state.sessions;
    if (!sessionId || !sessions?.byId?.[sessionId] || String(sessions.filterQuery || "").trim()) return false;
    const openTerminatedIds = revealOpenTerminatedIds(sessions.openTerminatedIds, sessions.byId, sessionId);
    if (openTerminatedIds === sessions.openTerminatedIds) return false;
    const flat = buildSessionTree(Object.values(sessions.byId), sessions.collapsedIds, sessions.orderById, sessions.pinnedIds, sessions.manualOrder, { openTerminatedIds });
    return isSessionListed({ ...state, sessions: { ...sessions, openTerminatedIds, flat } }, sessionId);
}

/**
 * Plan 3 (R6): drop open Terminated rows whose parent is gone. A parent the server reported gone is dropped at once.
 * Once a session listing has arrived (the catalog is read in full, every page), a parent it does not hold is gone too;
 * before that, absence means only "not loaded yet", and the id is kept. Returns `openIds` itself when nothing drops.
 */
function pruneOpenTerminatedIds(openIds, byId, { listingSeen = false, goneIds = [] } = {}) {
    if (!(openIds instanceof Set) || openIds.size === 0) return openIds;
    const gone = new Set(goneIds || []);
    let next = null;
    for (const id of openIds) {
        if (gone.has(id) || (listingSeen && !byId?.[id])) {
            next = next || new Set(openIds);
            next.delete(id);
        }
    }
    return next || openIds;
}

/** The list's tree with the Terminated rows open that the sessions slice says are open (R6). */
function terminatedTreeOptions(sessions) {
    return { openTerminatedIds: sessions?.openTerminatedIds };
}

function setsEqual(left, right) {
    if (left === right) return true;
    if (!(left instanceof Set) || !(right instanceof Set)) return false;
    if (left.size !== right.size) return false;
    for (const value of left) {
        if (!right.has(value)) return false;
    }
    return true;
}

function cloneOrderById(orderById) {
    return { ...(orderById || {}) };
}

function cloneFilesBySessionId(bySessionId) {
    return { ...(bySessionId || {}) };
}

function cloneOutboxBySessionId(bySessionId) {
    return { ...(bySessionId || {}) };
}

function cloneOrchestrationBySessionId(bySessionId) {
    return { ...(bySessionId || {}) };
}

function normalizeFilesFilter(filter) {
    return {
        scope: filter?.scope === "allSessions" ? "allSessions" : "selectedSession",
        query: typeof filter?.query === "string" ? filter.query : "",
    };
}

function normalizeLogEntries(entries) {
    const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
    return list.slice(-1000);
}

function normalizeFullscreenPane(fullscreenPane) {
    return [
        FOCUS_REGIONS.SESSIONS,
        FOCUS_REGIONS.CHAT,
        FOCUS_REGIONS.INSPECTOR,
        FOCUS_REGIONS.ACTIVITY,
    ].includes(fullscreenPane)
        ? fullscreenPane
        : null;
}

function clampHistoryItems(items, maxItems) {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    const safeMax = Math.max(DEFAULT_HISTORY_EVENT_LIMIT, Number(maxItems) || DEFAULT_HISTORY_EVENT_LIMIT);
    return list.length > safeMax ? list.slice(-safeMax) : list;
}

function areStructuredValuesEqual(left, right) {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
            if (!areStructuredValuesEqual(left[index], right[index])) return false;
        }
        return true;
    }
    if (!left || !right || typeof left !== "object" || typeof right !== "object") {
        return false;
    }
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!areStructuredValuesEqual(left[key], right[key])) return false;
    }
    return true;
}

function sessionUpdateTimestampMs(session) {
    const value = session?.updatedAt;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (value instanceof Date) return value.getTime();
    const parsed = Date.parse(value || "");
    return Number.isFinite(parsed) ? parsed : 0;
}

// True when `nextSession` carries no newer information than what we already
// hold. Both timestamps must be present — an update with no `updatedAt` is
// treated as newer, because we cannot prove otherwise.
function isSameOrOlderSessionUpdate(previousSession, nextSession) {
    const previousAt = sessionUpdateTimestampMs(previousSession);
    const nextAt = sessionUpdateTimestampMs(nextSession);
    return previousAt > 0 && nextAt > 0 && nextAt <= previousAt;
}

function sessionStatusVersion(session) {
    const value = session?.statusVersion;
    if (value == null || value === "" || typeof value === "boolean") return null;
    const version = Number(value);
    return Number.isSafeInteger(version) && version > 0 ? version : null;
}

// List polls and detail requests can arrive out of order. Compare the server
// counter in both directions: an old running row must not revive an idle
// session, and an old idle row must not hide a running one. Keep the version
// with its status; accepting an older counter would let the next stale row win.
function shouldPreserveSessionStatus(previousSession, nextSession) {
    const previousVersion = sessionStatusVersion(previousSession);
    const nextVersion = sessionStatusVersion(nextSession);
    if (previousVersion != null && nextVersion != null) {
        if (nextVersion < previousVersion) return true;
        if (nextVersion > previousVersion) return false;
    }
    const previousStatus = previousSession?.status;
    const nextStatus = nextSession?.status;
    // Completion can come from orchestration metadata without another custom
    // status write. Allow it at the same version, but never at an older version.
    if (!previousStatus || !nextStatus || previousStatus === nextStatus
        || TERMINAL_SESSION_STATUSES.has(nextStatus)) return false;
    if (previousVersion != null && nextVersion != null) return true;
    // Legacy rows and live event patches may lack a counter. Do not guess
    // their order without timestamps. Preserve the terminal-status escape
    // hatch, since updatedAt also changes for non-status events.
    if (previousStatus === "running") return isSameOrOlderSessionUpdate(previousSession, nextSession);
    // An unversioned new turn may share its timestamp with the preceding idle
    // row. Equal timestamps alone are not evidence that a start is stale.
    const previousAt = sessionUpdateTimestampMs(previousSession);
    const nextAt = sessionUpdateTimestampMs(nextSession);
    return nextStatus === "running" && previousAt > 0 && nextAt > 0 && nextAt < previousAt;
}

// These values describe the same run as status. Mixing an old question or
// pause reason with a newer status can change composer routing and controls.
const SESSION_STATUS_FIELDS = new Set([
    "status", "statusVersion", "updatedAt", "orchestrationStatus",
    "pendingQuestion", "waitReason", "waitKind", "signalWait", "pauseState", "error", "result",
]);

const pendingQuestionOrigin = new WeakMap();
let nextSessionIncarnationId = 0;
const sessionRowIncarnation = new WeakMap();

export function getPendingQuestionOrigin(pendingQuestion) {
    return pendingQuestion && typeof pendingQuestion === "object"
        ? (pendingQuestionOrigin.get(pendingQuestion) || null)
        : null;
}

export function getSessionRowIncarnation(session) {
    return session && typeof session === "object"
        ? (sessionRowIncarnation.get(session) || 0)
        : 0;
}

export function isSameQuestionInstance(prevQ, nextQ, prevOrigin = null) {
    if (!prevQ || !nextQ) return false;
    if (normalizedPendingQuestionText(prevQ) !== normalizedPendingQuestionText(nextQ)) return false;
    if (prevQ.iteration != null && nextQ.iteration != null && prevQ.iteration !== nextQ.iteration) {
        return false;
    }
    const prevAsked = sessionUpdateTimestampMs({ updatedAt: prevQ.askedAt });
    const nextAsked = sessionUpdateTimestampMs({ updatedAt: nextQ.askedAt });
    if (prevAsked > 0 && nextAsked > 0 && prevAsked !== nextAsked) {
        return false;
    }
    if (nextAsked > 0 && prevOrigin?.updatedAt > 0 && nextAsked > prevOrigin.updatedAt && prevOrigin.statusVersion != null) {
        return false;
    }
    return true;
}

function isSnapshotOlderThanUnconfirmedQuestion(prevQ, prevOrigin, nextSession, candidateQuestion = null) {
    if (!prevQ || typeof prevQ !== "object") return false;
    if (prevOrigin?.statusVersion != null) return false;
    if (candidateQuestion && typeof candidateQuestion === "object") {
        if (prevQ.iteration != null && candidateQuestion.iteration != null) {
            if (candidateQuestion.iteration < prevQ.iteration) return true;
            if (candidateQuestion.iteration > prevQ.iteration) return false;
        }
    }
    const questionAt = sessionUpdateTimestampMs({ updatedAt: prevQ.askedAt }) || prevOrigin?.updatedAt || 0;
    const candidateAskedAt = candidateQuestion && typeof candidateQuestion === "object"
        ? sessionUpdateTimestampMs({ updatedAt: candidateQuestion.askedAt })
        : 0;
    const snapshotAt = Math.max(candidateAskedAt, sessionUpdateTimestampMs(nextSession));
    if (questionAt <= 0) return false;
    const isServerObservation = sessionStatusVersion(nextSession) != null || snapshotAt > 0;
    if (!isServerObservation) return false;
    if (candidateQuestion && typeof candidateQuestion === "object") {
        return snapshotAt <= 0 || snapshotAt < questionAt;
    }
    return snapshotAt <= questionAt;
}

export function confirmPendingQuestionOrigin(pendingQuestion, serverSession, fallbackSession = null) {
    if (!pendingQuestion || typeof pendingQuestion !== "object") return;
    const effectiveStatus = serverSession?.status ?? fallbackSession?.status;
    if (effectiveStatus !== "input_required") return;
    const serverQ = serverSession?.pendingQuestion;
    const existing = pendingQuestionOrigin.get(pendingQuestion) || null;
    if (serverQ && !isSameQuestionInstance(pendingQuestion, serverQ, existing)) return;
    const serverVersion = sessionStatusVersion(serverSession);
    const serverAtMs = sessionUpdateTimestampMs(serverSession);
    const askedAtMs = sessionUpdateTimestampMs({ updatedAt: pendingQuestion.askedAt });
    if (askedAtMs > 0 && serverAtMs > 0 && serverAtMs < askedAtMs) return;
    if (existing) {
        if (existing.statusVersion == null && serverVersion != null) {
            pendingQuestionOrigin.set(pendingQuestion, {
                statusVersion: serverVersion,
                updatedAt: Math.max(existing.updatedAt || 0, serverAtMs, askedAtMs),
            });
        }
        return;
    }
    pendingQuestionOrigin.set(pendingQuestion, {
        statusVersion: serverVersion,
        updatedAt: Math.max(askedAtMs, serverAtMs) || sessionUpdateTimestampMs(fallbackSession),
    });
}

function recordPendingQuestionOrigin(pendingQuestion, nextSession = null, fallbackSession = null) {
    if (!pendingQuestion || typeof pendingQuestion !== "object") return;
    const askedAtMs = sessionUpdateTimestampMs({ updatedAt: pendingQuestion.askedAt });
    const effectiveStatus = nextSession?.status ?? fallbackSession?.status;
    const nextAtCandidate = sessionUpdateTimestampMs(nextSession);
    const preQuestionSnapshot = askedAtMs > 0 && nextAtCandidate > 0 && nextAtCandidate < askedAtMs;
    const confirmedInInputRequired = effectiveStatus === "input_required"
        && Boolean(nextSession?.pendingQuestion)
        && !preQuestionSnapshot;
    const nextVersion = confirmedInInputRequired ? sessionStatusVersion(nextSession) : null;
    const nextAtMs = confirmedInInputRequired ? nextAtCandidate : 0;
    const fallbackAtMs = sessionUpdateTimestampMs(fallbackSession);
    const existing = pendingQuestionOrigin.get(pendingQuestion) || null;
    if (existing) {
        // Upgrade an unversioned live-event origin ONLY when a server snapshot
        // explicitly carrying pendingQuestion in input_required confirms it!
        if (existing.statusVersion == null && nextVersion != null) {
            pendingQuestionOrigin.set(pendingQuestion, {
                statusVersion: nextVersion,
                updatedAt: Math.max(existing.updatedAt || 0, nextAtMs, askedAtMs),
            });
        }
        return;
    }
    pendingQuestionOrigin.set(pendingQuestion, {
        statusVersion: nextVersion,
        updatedAt: Math.max(askedAtMs, nextAtMs) || fallbackAtMs,
    });
}

function isProvablyNewerThanQuestionOrigin(origin, nextSession) {
    if (!origin) return false;
    const originVersion = sessionStatusVersion(origin);
    const nextVersion = sessionStatusVersion(nextSession);
    if (originVersion != null && nextVersion != null) return nextVersion > originVersion;
    // When either the question origin (e.g. live input_required_started event)
    // or the incoming row lacks a server statusVersion, require strictly newer
    // timestamp proof relative to the question itself — never an older prior row.
    if (originVersion != null && nextVersion == null) return false;
    const originAt = sessionUpdateTimestampMs(origin);
    const nextAt = sessionUpdateTimestampMs(nextSession);
    return originAt > 0 && nextAt > 0 && nextAt > originAt;
}

function mergeDefinedSessionFields(previousSession = {}, nextSession = {}) {
    if (previousSession?.pendingQuestion && !pendingQuestionOrigin.has(previousSession.pendingQuestion)) {
        recordPendingQuestionOrigin(previousSession.pendingQuestion, previousSession, previousSession);
    }
    let merged = previousSession || {};
    const preserveStatus = shouldPreserveSessionStatus(previousSession, nextSession);
    const previousVersion = sessionStatusVersion(previousSession);
    const prevLiveQ = previousSession?.pendingQuestion || null;
    const prevLiveOrigin = prevLiveQ ? getPendingQuestionOrigin(prevLiveQ) : null;
    const isLocalQuestionResolution = Boolean(nextSession?.answeredPendingQuestion || nextSession?.resolvedInputQuestion);
    const protectUnconfirmedLiveQuestion = Boolean(
        prevLiveQ
        && !isLocalQuestionResolution
        && !TERMINAL_SESSION_STATUSES.has(nextSession?.status)
        && isSnapshotOlderThanUnconfirmedQuestion(prevLiveQ, prevLiveOrigin, nextSession, nextSession?.pendingQuestion),
    );
    for (const [key, value] of Object.entries(nextSession || {})) {
        if (value === undefined) continue;
        if (preserveStatus && SESSION_STATUS_FIELDS.has(key)) continue;
        if (protectUnconfirmedLiveQuestion && (key === "pendingQuestion" || key === "status")) continue;
        // Repeated snapshots of one server version cannot roll its timestamp
        // back and then admit an older unversioned running update.
        if (key === "updatedAt" && previousVersion != null
            && previousVersion === sessionStatusVersion(nextSession)
            && sessionUpdateTimestampMs(nextSession) < sessionUpdateTimestampMs(previousSession)) continue;
        // An absent/invalid counter must not erase the last known server version.
        if (key === "statusVersion" && previousVersion != null
            && sessionStatusVersion(nextSession) == null) continue;
        if (key === "pendingQuestion" && isAnsweredPendingQuestion(previousSession, value, nextSession)) {
            if (merged === previousSession) {
                merged = { ...(previousSession || {}) };
            }
            merged.pendingQuestion = null;
            continue;
        }
        if (key === "pendingQuestion" && value && typeof value === "object") {
            const prevQ = previousSession?.pendingQuestion;
            const prevOrigin = prevQ ? getPendingQuestionOrigin(prevQ) : null;
            const sameInstance = prevQ && isSameQuestionInstance(prevQ, value, prevOrigin);
            if (areStructuredValuesEqual(prevQ, value) && sameInstance) {
                // Retained object is unchanged by value, so upgrade its origin in place before continue (R3-1).
                recordPendingQuestionOrigin(prevQ, nextSession, previousSession);
                continue;
            }
            if (sameInstance && prevOrigin) {
                pendingQuestionOrigin.set(value, prevOrigin);
            }
            recordPendingQuestionOrigin(value, nextSession, previousSession);
        }
        if (areStructuredValuesEqual(previousSession?.[key], value)) continue;
        if (merged === previousSession) {
            merged = { ...(previousSession || {}) };
        }
        merged[key] = value;
    }
    if (!preserveStatus && nextSession?.status && nextSession.status !== "waiting"
        && (merged.waitKind !== undefined || merged.signalWait != null)) {
        if (merged === previousSession) merged = { ...(previousSession || {}) };
        merged.waitKind = undefined;
        merged.signalWait = null;
    }
    if (!preserveStatus && nextSession?.pendingQuestion === undefined && merged.pendingQuestion
        && nextSession?.status && nextSession.status !== "input_required") {
        const origin = getPendingQuestionOrigin(merged.pendingQuestion) || {
            statusVersion: sessionStatusVersion(previousSession),
            updatedAt: Math.max(
                sessionUpdateTimestampMs({ updatedAt: merged.pendingQuestion?.askedAt }),
                sessionUpdateTimestampMs(previousSession),
            ),
        };
        if (TERMINAL_SESSION_STATUSES.has(nextSession.status)
            || isProvablyNewerThanQuestionOrigin(origin, nextSession)) {
            if (merged === previousSession) merged = { ...(previousSession || {}) };
            merged.pendingQuestion = null;
        }
    }
    return merged;
}

// Mirrors selectors' getSessionVisualStatus — the two must agree or the row
// label (debounced, from here) and the summary label (immediate, from there)
// will disagree mid-turn.
function computeRawSessionVisualStatus(session) {
    if (!session) return "unknown";
    const status = session.status || "unknown";
    const dormant = status === "waiting" || status === "idle" || status === "unknown";
    // A budget pause outranks every other dormant reading. A session parked on
    // a limit is not "waiting" in the sense the list means it — nothing is
    // going to happen until a person changes a number — and the row is the
    // only place most people will ever find that out.
    if (dormant && normalizeSessionPause(session)) {
        return "budget_paused";
    }
    if (session.cronActive === true && dormant) {
        return "cron_waiting";
    }
    if (dormant && (Number(session.activeChildCount) || 0) > 0) {
        return "awaiting_children";
    }
    return status;
}

function mergeSessionRowVisualStatus(previousSession, nextSession, nowMs) {
    if (!nextSession?.sessionId || nextSession.isGroup) return nextSession;

    const desiredStatus = computeRawSessionVisualStatus(nextSession);
    const previousDisplayStatus = previousSession?.rowVisualStatus
        || computeRawSessionVisualStatus(previousSession || nextSession);

    if (!previousSession) {
        if (nextSession.rowVisualStatus === desiredStatus
            && nextSession.rowVisualStatusCandidate == null
            && nextSession.rowVisualStatusCandidateSince == null) {
            return nextSession;
        }
        return {
            ...nextSession,
            rowVisualStatus: desiredStatus,
            rowVisualStatusCandidate: undefined,
            rowVisualStatusCandidateSince: undefined,
        };
    }

    if (desiredStatus === previousDisplayStatus) {
        if (nextSession.rowVisualStatus === desiredStatus
            && nextSession.rowVisualStatusCandidate == null
            && nextSession.rowVisualStatusCandidateSince == null) {
            return nextSession;
        }
        return {
            ...nextSession,
            rowVisualStatus: desiredStatus,
            rowVisualStatusCandidate: undefined,
            rowVisualStatusCandidateSince: undefined,
        };
    }

    const previousCandidate = previousSession.rowVisualStatusCandidate;
    const candidateSince = previousCandidate === desiredStatus
        ? Number(previousSession.rowVisualStatusCandidateSince) || nowMs
        : nowMs;

    if (nowMs - candidateSince >= ROW_VISUAL_STATUS_HOLD_MS) {
        return {
            ...nextSession,
            rowVisualStatus: desiredStatus,
            rowVisualStatusCandidate: undefined,
            rowVisualStatusCandidateSince: undefined,
        };
    }

    if (nextSession.rowVisualStatus === previousDisplayStatus
        && nextSession.rowVisualStatusCandidate === desiredStatus
        && Number(nextSession.rowVisualStatusCandidateSince) === candidateSince) {
        return nextSession;
    }

    return {
        ...nextSession,
        rowVisualStatus: previousDisplayStatus,
        rowVisualStatusCandidate: desiredStatus,
        rowVisualStatusCandidateSince: candidateSince,
    };
}

// A sub-agent that finishes its task stays alive and IDLE waiting for follow-up
// (see managed-session's spawn_agent contract), so "has children" says nothing
// about whether work is still happening below. Only these two statuses mean the
// parent is genuinely blocked on someone else.
const ACTIVE_DESCENDANT_STATUSES = new Set(["running", "input_required"]);

/**
 * Stamp `activeChildCount` — the number of running/input_required descendants,
 * at any depth — onto every session that has one. selectors' visual-status
 * derivation reads it to distinguish "idle because it is waiting on its
 * children" from "idle because there is nothing to do".
 *
 * Counted transitively so the whole ancestor chain lights up: without that, a
 * parent whose direct child is itself only waiting on a grandchild would read
 * as plain idle and the delegation would look dead.
 *
 * Returns `byId` unchanged when nothing moved, so this stays free for the
 * common poll that changes nothing.
 */
function applyActiveDescendantCounts(byId) {
    const counts = new Map();
    for (const session of Object.values(byId || {})) {
        if (!session?.sessionId || session.isGroup) continue;
        if (!ACTIVE_DESCENDANT_STATUSES.has(session.status)) continue;
        // A malformed parent chain (self-parent, cycle) would spin forever;
        // `seen` bounds the walk to one visit per ancestor.
        const seen = new Set([session.sessionId]);
        let parentId = session.parentSessionId;
        while (parentId && byId[parentId] && !seen.has(parentId)) {
            seen.add(parentId);
            counts.set(parentId, (counts.get(parentId) || 0) + 1);
            parentId = byId[parentId].parentSessionId;
        }
    }

    let changed = false;
    const next = {};
    for (const [sessionId, session] of Object.entries(byId || {})) {
        const nextCount = counts.get(sessionId) || 0;
        const previousCount = Number(session?.activeChildCount) || 0;
        if (nextCount === previousCount) {
            next[sessionId] = session;
            continue;
        }
        changed = true;
        const cloned = nextCount > 0
            ? { ...session, activeChildCount: nextCount }
            : { ...session, activeChildCount: undefined };
        const inc = getSessionRowIncarnation(session);
        if (inc > 0) sessionRowIncarnation.set(cloned, inc);
        next[sessionId] = cloned;
    }
    return changed ? next : byId;
}

/**
 * Run the row-status debounce across a whole map. A session going running or
 * idle moves its ANCESTORS' visual status too (they gain or lose
 * awaiting_children), and those ancestors are not in the payload that caused
 * the change — so the debounce has to be re-evaluated for everyone, not just
 * the rows that arrived.
 */
function applyRowVisualStatuses(previousById = {}, nextById = {}, nowMs) {
    let changed = false;
    const out = {};
    for (const [sessionId, session] of Object.entries(nextById)) {
        const prevRow = previousById[sessionId];
        const merged = mergeSessionRowVisualStatus(prevRow, session, nowMs);
        const incarnation = prevRow
            ? (getSessionRowIncarnation(prevRow) || ++nextSessionIncarnationId)
            : ++nextSessionIncarnationId;
        sessionRowIncarnation.set(merged, incarnation);
        sessionRowIncarnation.set(session, incarnation);
        out[sessionId] = merged;
        if (merged !== session) changed = true;
    }
    return changed ? out : nextById;
}

function normalizedPendingQuestionText(pendingQuestion) {
    return String(pendingQuestion?.question || "").trim();
}

function isAnsweredPendingQuestion(previousSession, pendingQuestion, nextSession) {
    const incomingQuestion = normalizedPendingQuestionText(pendingQuestion);
    if (!incomingQuestion) return false;
    const incomingTime = sessionUpdateTimestampMs({ updatedAt: pendingQuestion?.askedAt })
        || sessionUpdateTimestampMs(nextSession);
    return [previousSession?.answeredPendingQuestion, previousSession?.resolvedInputQuestion].some(answered => {
        if (normalizedPendingQuestionText(answered) !== incomingQuestion) return false;
        const answeredAt = sessionUpdateTimestampMs({ updatedAt: answered?.answeredAt });
        // Preserve the answer fence across stale detail polls, but let a new
        // instance of the same question through when it was asked later.
        return !incomingTime || !answeredAt || incomingTime <= answeredAt;
    });
}

function pickDefaultActiveSessionId(sessions = []) {
    const mainSystem = (sessions || []).find((session) => session?.sessionId && session.isSystem && systemSessionSortOrder(session) === 0);
    if (mainSystem?.sessionId) return mainSystem.sessionId;
    const firstSession = (sessions || []).find((session) => session?.sessionId);
    return firstSession?.sessionId || null;
}

function collectDefaultCollapsedSessionIds(sessions = []) {
    const byId = new Set((sessions || []).map((session) => session?.sessionId).filter(Boolean));
    const collapsedIds = new Set();
    for (const session of sessions || []) {
        if (!session?.sessionId) continue;
        if (session.isGroup) collapsedIds.add(session.sessionId);
        const parentSessionId = session.parentSessionId;
        if (parentSessionId && byId.has(parentSessionId)) {
            collapsedIds.add(parentSessionId);
        }
    }
    return collapsedIds;
}

function hasSessionVisibilityFilter(sessions = {}) {
    const query = String(sessions?.filterQuery || "").trim();
    const ownerFilter = normalizeSessionOwnerFilter(sessions?.ownerFilter);
    return Boolean(query) || ownerFilter.all !== true;
}

function resolveVisibleActiveSessionId(state, fallbackSessions = []) {
    const visibleRows = selectSessionRows(state);
    const currentSessionId = state.sessions?.activeSessionId || null;
    if (currentSessionId && visibleRows.some((row) => row.sessionId === currentSessionId)) {
        return currentSessionId;
    }
    // A navigation intent (deep link) owns selection until it is cleared by
    // manual navigation or a filter change. While one exists — pending target
    // still loading, or failed — never fall back to a default selection.
    if (state.sessions?.navigationIntent) {
        return currentSessionId;
    }
    if (currentSessionId && state.sessions?.byId?.[currentSessionId] && !hasSessionVisibilityFilter(state.sessions)) {
        return currentSessionId;
    }
    // A selection restored from the profile names a session the listing has
    // not delivered yet — the folder listing routinely lands first, so the
    // restored id was judged "not visible" and replaced by the default, which
    // then got saved over it. Hold it until a sessions listing has actually
    // arrived; only then is absence evidence the session is gone.
    if (currentSessionId && !state.sessions?.listingSeen) {
        return currentSessionId;
    }
    // Plan 3 (R7): the person closed a Terminated row over the session on screen. The row stays closed and the chat
    // keeps its session; only a filter that hides the session itself moves the selection.
    if (currentSessionId && hasSessionVisibilityFilter(state.sessions) && hiddenOnlyByClosedTerminatedRows(state, currentSessionId)) {
        return currentSessionId;
    }
    if (hasSessionVisibilityFilter(state.sessions)) {
        return visibleRows[0]?.sessionId || null;
    }

    const visibleSessions = visibleRows.length > 0
        ? visibleRows
            .map((row) => state.sessions?.byId?.[row.sessionId] || null)
            .filter(Boolean)
        : fallbackSessions;

    return pickDefaultActiveSessionId(visibleSessions);
}

function updateUiForSessionSelection(state, nextActiveSessionId) {
    if (nextActiveSessionId === state.sessions.activeSessionId) {
        return state.ui;
    }
    return {
        ...state.ui,
        scroll: {
            ...state.ui.scroll,
            chat: 0,
            inspector: 0,
            activity: 0,
        },
        followBottom: {
            ...(state.ui.followBottom || {}),
            chat: true,
            inspector: true,
            activity: true,
        },
    };
}

// Add the linked session's owner to the owner filter when that is what hides
// it. Returns the next sessions slice, or null when the owner filter is not
// the reason (an `all` filter, a system or unowned session, an owner the
// filter already admits) so the caller falls back to the transient exception.
function admitLinkedSessionOwner(state, sessions, targetId) {
    const target = sessions.byId?.[targetId];
    if (!target || target.isGroup || target.isSystem) return null;
    const filter = normalizeSessionOwnerFilter(sessions.ownerFilter);
    if (filter.all === true) return null;
    const ownerKey = ownerKeyForOwner(target.owner);
    if (!ownerKey || ownerKey === SYSTEM_OWNER_KEY) return null;
    const viewerKey = ownerKeyForOwner(state.auth?.principal);
    if (viewerKey && ownerKey === viewerKey) return null;
    if (filter.includeShared || filter.ownerKeys.includes(ownerKey)) return null;
    const candidate = {
        ...sessions,
        ownerFilterExplicit: true,
        ownerFilter: { ...filter, ownerKeys: [...filter.ownerKeys, ownerKey] },
        ownerFilterAutoAdmitted: { sessionId: targetId, ownerKey },
    };
    // Prove it worked: a session hidden by something else as well (a text
    // filter, a collapsed ancestor) must not change the filter for nothing.
    const rows = selectSessionRows({ ...state, sessions: candidate });
    return rows.some((row) => row.sessionId === targetId) ? candidate : null;
}

function keepAdmittedOwner(filter, admitted) {
    const ownerKey = admitted?.ownerKey;
    if (!ownerKey || filter.all === true || filter.includeShared || filter.ownerKeys.includes(ownerKey)) return filter;
    return { ...filter, ownerKeys: [...filter.ownerKeys, ownerKey] };
}

/** The selection the list reveals: the selected Workflow row when it is loaded, else the active session. */
function listSelectionCandidateId(sessions) {
    return (sessions.workflowRowId && sessions.byId?.[sessions.workflowRowId] ? sessions.workflowRowId : null)
        || sessions.activeSessionId || null;
}

function applyVisibleSessionSelection(state, nextSessions) {
    let sessions = nextSessions;

    // Navigation intent (deep link) outranks in-memory selection and profile
    // activeSessionId: once its target session is present, latch the selection
    // onto it and mark the intent resolved.
    const intent = sessions.navigationIntent || null;
    const intentTargetId = intent && intent.status !== "failed" && sessions.byId?.[intent.sessionId]
        ? intent.sessionId
        : null;
    // A link followed now is a choice of its session (R7 a); once resolved, later updates do not count it again.
    const intentResolvesNow = Boolean(intentTargetId) && intent.status !== "resolved";
    if (intentTargetId) {
        // A link to a Workflow opens its session's chat with the Workflow in its tab (S8).
        const mapped = workflowSelectionTarget(sessions.byId, intentTargetId);
        sessions = {
            ...sessions,
            activeSessionId: mapped ? mapped.ownerId : intentTargetId,
            workflowRowId: mapped ? intentTargetId : null,
            listDeselected: false,
            navigationIntent: intent.status === "resolved"
                ? intent
                : { sessionId: intent.sessionId, status: "resolved" },
        };
    }

    // Expand ancestors BEFORE resolving visibility: a selected session inside
    // a collapsed group/parent is absent from the flat tree, so resolving
    // first would drop the selection instead of revealing it.
    // A selected Workflow row is revealed the same way (its session and their ancestors).
    // Plan 3 (R7): the Terminated rows that hold it open when the selection has moved to it (a new key, a link followed
    // now) or when it or an ancestor has just ended (judged against the records before this update); a row the person
    // closed otherwise stays closed.
    sessions = revealSessionInList(sessions, listSelectionCandidateId(sessions), {
        terminated: { force: intentResolvesNow, previousById: state.sessions?.byId || null },
    });

    // A resolved intent target excluded by the current filters. First choice:
    // when the only thing hiding it is that its owner is not in the owner
    // filter, ADD that owner to the filter. The filter persists with the
    // profile, so the linked session — and that person's other shared
    // sessions — stay listed after the link is gone. Without this the link
    // opened the chat but the row never appeared in the list. Fallback (no
    // human owner, or hidden for another reason): the transient exception,
    // never persisted, cleared on manual navigation or filter change.
    // Only a real session is ever recorded as the exception (R4, R9b): a folder link selects the folder, nothing more.
    if (intentTargetId && !isVirtualSessionRowId(intentTargetId) && sessions.filterExceptionId !== intentTargetId
        && sessions.ownerFilterAutoAdmitted?.sessionId !== intentTargetId) {
        const probeRows = selectSessionRows({ ...state, sessions });
        if (!probeRows.some((row) => row.sessionId === intentTargetId)) {
            const admitted = admitLinkedSessionOwner(state, sessions, intentTargetId);
            if (admitted) {
                sessions = admitted;
            } else {
                sessions = {
                    ...sessions,
                    filterExceptionId: intentTargetId,
                };
            }
        }
    }

    const nextState = {
        ...state,
        sessions,
    };
    const nextActiveSessionId = resolveVisibleActiveSessionId(nextState, Object.values(sessions.byId || {}));
    // The list chose another session (the one it had is gone or filtered out): a new selection, revealed as one (R7 a).
    const selectionMoved = nextActiveSessionId !== sessions.activeSessionId;
    const reconciledSessions = {
        ...revealSessionInList(sessions, nextActiveSessionId, selectionMoved ? { terminated: { force: true } } : {}),
        activeSessionId: nextActiveSessionId,
    };
    return {
        sessions: reconciledSessions,
        ui: updateUiForSessionSelection(state, nextActiveSessionId),
    };
}

/**
 * R11: the keyboard selection on a Terminated row lasts while that row is in the list, the list is not deselected and
 * the active session is the one it was chosen beside. Any action that ends one of these (its parent or an enclosing
 * Terminated row collapsed or closed, a search or the owner filter hiding it, no finished child left, an empty-space
 * deselect, another session chosen) ends it, so the list highlights the active session again and a later expand,
 * open or reselect never brings the old selection back. Checked after every action that changes the sessions or the
 * signed-in person, only while such a selection exists.
 */
function keepSelectedTerminatedRow(prev, next) {
    const sessions = next.sessions;
    const rowId = sessions?.selectedTerminatedRowId;
    if (!rowId || (sessions === prev.sessions && next.auth === prev.auth)) return next;
    const kept = !sessions.listDeselected
        && sessions.activeSessionId === prev.sessions?.activeSessionId
        && selectSessionRows(next).some((row) => row.sessionId === rowId);
    return kept ? next : { ...next, sessions: { ...sessions, selectedTerminatedRowId: null } };
}

function assignStableSessionOrder(previousOrderById = {}, nextOrderOrdinal = 0, sessions = []) {
    const orderById = cloneOrderById(previousOrderById);
    let orderOrdinal = Number.isFinite(nextOrderOrdinal) ? nextOrderOrdinal : 0;

    for (const session of sessions || []) {
        const sessionId = session?.sessionId;
        if (!sessionId) continue;
        if (typeof orderById[sessionId] === "number") continue;
        orderById[sessionId] = orderOrdinal;
        orderOrdinal += 1;
    }

    return {
        orderById,
        nextOrderOrdinal: orderOrdinal,
    };
}

function assignInitialSessionOrder(sessions = [], pinnedIds = []) {
    // Today's order, unbanded: every child list in plain sortSessions order
    // with no Terminated rows. The list's bands (live Workflows, live others,
    // Terminated) are stable partitions of these ranks, so a child keeps its
    // place relative to its siblings when it moves between bands.
    const expandedFlat = buildSessionTree(sessions, new Set(), {}, pinnedIds, null, { bands: false });
    const orderById = {};
    let orderOrdinal = 0;

    for (const entry of expandedFlat) {
        const sessionId = entry?.sessionId;
        if (!sessionId || typeof orderById[sessionId] === "number") continue;
        orderById[sessionId] = orderOrdinal;
        orderOrdinal += 1;
    }

    for (const session of sessions || []) {
        const sessionId = session?.sessionId;
        if (!sessionId || typeof orderById[sessionId] === "number") continue;
        orderById[sessionId] = orderOrdinal;
        orderOrdinal += 1;
    }

    return {
        orderById,
        nextOrderOrdinal: orderOrdinal,
    };
}

function clampPromptCursor(prompt, cursor, fallback = null) {
    const text = String(prompt || "");
    const preferred = Number.isFinite(cursor)
        ? cursor
        : (Number.isFinite(fallback) ? fallback : text.length);
    return Math.max(0, Math.min(preferred, text.length));
}

function normalizePromptAttachments(prompt, attachments) {
    const safePrompt = String(prompt || "");
    const list = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    return list.filter((attachment) => {
        // Image attachments are chip-managed (staged File objects, no inline
        // token in the prompt) — they live until sent or explicitly removed.
        if (attachment?.kind === "image") return true;
        const token = String(attachment?.token || "").trim();
        return token && safePrompt.includes(token);
    });
}

export function appReducer(state, action) {
    const next = appReducerStep(state, action);
    // Only a change to the sessions slice can make a stored Workflow row mappable; streamed history, canvas and the rest
    // leave it as it was (one reference comparison on that path).
    const mapped = next === state || next.sessions === state.sessions ? next : selectWorkflowOwnerOnceLoaded(next);
    return workflowLifecycleStep(state, keepSelectedTerminatedRow(state, mapped));
}

/**
 * OF-S2-4 (B, C, d): after a change to the sessions, the Workflows' read models, the session's definitions list, the profile
 * read or the receipts, the Workflow tab's session (selectWorkflowTabContext: also while an agent node's session is the active
 * session, review F2) has its Workflow keys recorded (their changes date the Workflow button's dot, workflow-lifecycle.js),
 * and a session whose panel was never on screen opens it once, by one rule, at once or on arrival (workflowArrivalAutoOpen).
 * It opens the desktop column and the phone layer, as a canvas's first draw does, and keeps full screen or zen. Every other
 * action leaves the state as it was (reference comparisons only).
 */
function workflowLifecycleStep(prev, next) {
    if (next === prev) return next;
    const sessionsChanged = next.sessions.byId !== prev.sessions.byId || next.sessions.activeSessionId !== prev.sessions.activeSessionId;
    const definitionsChanged = next.ui.sessionDefinitions !== prev.ui.sessionDefinitions;
    const profileChanged = next.ui.sessionViewsLoaded !== prev.ui.sessionViewsLoaded || next.canvas?.prefs !== prev.canvas?.prefs;
    if (!sessionsChanged && !definitionsChanged && !profileChanged && next.ui.workflowViews === prev.ui.workflowViews) return next;
    const ownerId = selectWorkflowTabContext(next).ownerId;
    if (!ownerId) return next;
    const entry = next.ui.sessionDefinitions?.[ownerId] ?? null;
    const lifecycle = workflowLifecycleObserve(next.ui.workflowLifecycle, next.sessions.byId, ownerId, next.ui.workflowViews, entry);
    const observed = lifecycle === next.ui.workflowLifecycle ? next : { ...next, ui: { ...next.ui, workflowLifecycle: lifecycle } };
    if (!workflowArrivalAutoOpen(observed, ownerId)) return observed;
    // Once in this page, whatever the receipt does next (the panel writes it when it shows).
    const marked = { ...observed, ui: { ...observed.ui, workflowAutoOpened: { ...(observed.ui.workflowAutoOpened || {}), [ownerId]: true } } };
    return openWorkflowTab(marked, { keepDisplayMode: true, auto: true });
}

/**
 * Usability re-test r3, C09: a Workflow row saved as the selection (the profile's activeSessionId is the highlighted row,
 * UI-8) and applied before the catalog answered could not be mapped to its session then, so it stayed the active session
 * itself: after a reload the Workflow showed alone in the middle, with no session, zen or full screen. A workflow child is
 * the active session only while its session is not loaded (selectWorkflowTabContext); once that session's row is
 * loaded, select its session with the Workflow row, as a click on the row or a link does, and apply that session's own view
 * (its columns and zen). A link still resolving maps itself. O(1): two lookups in the session map.
 */
function selectWorkflowOwnerOnceLoaded(state) {
    const sessions = state.sessions;
    const active = sessions?.activeSessionId ?? null;
    if (!active || sessions.workflowRowId || sessions.navigationIntent?.status === "pending") return state;
    const target = workflowSelectionTarget(sessions.byId, active);
    if (!target) return state;
    const remapped = { ...state, sessions: { ...sessions, activeSessionId: target.ownerId, workflowRowId: target.workflowId } };
    return rememberWorkflowRow(reconcileSessionView(state, remapped, { type: "sessions/workflowOwnerLoaded" }));
}

function appReducerStep(state, action) {
    const sessionId = action.sessionId ?? action.session?.sessionId;
    const contentUpdate = /^(history|files|canvas|orchestration|executionHistory|sessionStats|outbox)\//.test(action.type) || action.type === "sessions/merged";
    if (sessionId && contentUpdate && state.sessions?.goneIds?.includes(sessionId)) return state;
    // Workflow Simplified (S4, S8): selecting a Workflow row selects the session of the session that owns it and shows the
    // Workflow in that session's Workflow tab. Every way of selecting (a click, the keyboard, a deep link) arrives here.
    const workflowTarget = action.type === "sessions/selected" && !action.workflowRowId
        ? workflowSelectionTarget(state.sessions?.byId, action.sessionId) : null;
    const effective = workflowTarget ? { ...action, sessionId: workflowTarget.ownerId, workflowRowId: workflowTarget.workflowId } : action;
    const next = baseReducer(state, effective);
    if (next === state) return next;
    const reconciled = reconcileSessionView(state, reconcileSessionSort(state, next, effective), effective);
    // A link to a Workflow (S8, `?session=<workflow>`) opens its session's Workflow tab once, when the link resolves, on
    // that Workflow (remembered as a row selection is, so a later reload of the session keeps it).
    if (workflowLinkResolved(state, reconciled)) return openWorkflowTab(rememberWorkflowRow(reconciled));
    // OF-S2-3b: choosing a Workflow (the tab's pickers and list; in full screen or zen nothing else is in view) keeps the mode.
    if (workflowTarget) return openWorkflowTab(reconciled, { keepDisplayMode: true });
    // Review UI-9: selecting an agent node's session (or one of its sub-agents) is a choice of its Workflow and that node, made
    // now: the node is selected in its Workflow (a later click on the graph chooses again) and the Workflow tab opens.
    // Review UI-D2: in the same step, its owner's Workflow tab shows that Workflow's definition, the Workflows view and that
    // Workflow, whatever definition or view was chosen there before (a later choice in the tab chooses again).
    // A Terminated row selected by the keyboard chooses nothing (R11): the active session's tabs stay as they are.
    if (effective.type === "sessions/selected" && !isTerminatedRowId(effective.sessionId)) {
        const agentNode = agentNodeOfSelection(reconciled);
        if (agentNode) {
            const chosen = agentNode.nodeStateId
                ? baseReducer(reconciled, { type: "ui/workflowView", sessionId: agentNode.workflowId, view: { selectedNodeId: agentNode.nodeStateId } })
                : reconciled;
            return openWorkflowTab(showWorkflowInOwnerTab(chosen, agentNode.workflowId), { phone: false });
        }
    }
    return reconciled;
}

/** Review UI-D2: the owner's Workflow tab on this Workflow: its definition, the Workflows view and the Workflow. */
function showWorkflowInOwnerTab(state, workflowId) {
    const workflow = state.sessions?.byId?.[workflowId];
    const ownerId = workflow ? workflowOwnerId(workflow) : null;
    const key = ownerId || workflowId;
    const tabs = state.ui.workflowTabs || {};
    const previous = tabs[key] || {};
    // Review UI4-F2: a choice made in the tab before (Show it, a version) gives way to this Workflow.
    const tab = { ...withoutChosenVersion(previous), view: "workflows", workflowId,
        definition: workflowDefinitionName(workflow, state.ui.workflowViews?.[workflowId]) };
    const same = Object.keys(previous).length === Object.keys(tab).length && Object.entries(tab).every(([field, value]) => previous[field] === value);
    return same ? state : { ...state, ui: { ...state.ui, workflowTabs: { ...tabs, [key]: tab } } };
}

/** The Workflow and node of a selected agent node session or its sub-agent (S6): { workflowId, nodeStateId }, else null. */
function agentNodeOfSelection(state) {
    const byId = state.sessions?.byId || {};
    const activeId = state.sessions?.activeSessionId ?? null;
    const ancestor = activeId ? workflowAncestorOf(byId, activeId) : null;
    if (!ancestor) return null;
    return { workflowId: ancestor.workflowId, nodeStateId: workflowNodeStateOfSession(byId[ancestor.nodeSessionId]) };
}

/**
 * A Workflow tab's state without a version or definition child chosen in it (owner, 2026-11-07T00:03Z): a Workflow row
 * chosen shows its own. Review UI4-F2: that includes a child shown with Show it (`definitionChild`), and review UI4-F1 the
 * version chosen as a child (`versionChild`), so the picker and the Definition view describe the Workflow selected. Stage
 * 2.1b: and the revision of a session's definition chosen (`sessionRevision`), so the Definition view shows the revision it runs.
 */
function withoutChosenVersion(tab) {
    const { versionChild, definitionChild, sessionRevision, ...rest } = tab || {};
    return rest;
}

/** The session's Workflow tab on its selected Workflow row (S4, S5): the Workflows view of that Workflow. */
function rememberWorkflowRow(state) {
    const ownerId = state.sessions?.activeSessionId ?? null;
    const rowId = state.sessions?.workflowRowId ?? null;
    if (!ownerId || !rowId) return state;
    const tabs = state.ui.workflowTabs || {};
    return { ...state, ui: { ...state.ui, workflowTabs: { ...tabs, [ownerId]: { ...withoutChosenVersion(tabs[ownerId]), view: "workflows", workflowId: rowId,
        definition: workflowDefinitionName(state.sessions.byId?.[rowId], state.ui.workflowViews?.[rowId]) } } } };
}

/** Whether this action resolved a deep link to a Workflow row (the link's target is now the selected Workflow row). */
function workflowLinkResolved(before, after) {
    const was = before.sessions?.navigationIntent ?? null;
    const now = after.sessions?.navigationIntent ?? null;
    if (!now || now.status !== "resolved" || (was && was.status === "resolved" && was.sessionId === now.sessionId)) return false;
    return Boolean(after.sessions?.workflowRowId) && after.sessions.workflowRowId === now.sessionId;
}

// The right block shows the Workflow tab (L1, S4): the canvas column, on its Workflow side, recorded as the session's own
// view as a person's toggle is. `workflowOpenSeq` ticks so the phone brings its Workflow pane up, unless `phone` is false
// (an agent session chosen on the phone shows that session; its Workflow is one tap away). Review F7: a panel that opens by
// itself (`auto`, OF-S2-4d) ticks `workflowAutoOpenSeq` instead, which the phone shows without a hand-opening's effects.
function openWorkflowTab(state, { phone = true, keepDisplayMode = false, auto = false } = {}) {
    const ui = state.ui;
    const next = {
        ...state,
        // OF-S2-3b: a Workflow chosen while the tab is in full screen (its pickers, its list) keeps full screen, as zen is kept;
        // only the person's own exit control or Escape leaves it.
        ui: { ...ui, canvasOpen: true, rightPaneMode: "canvas", sidePaneTab: WORKFLOW_SIDE_TAB, sidePaneTabChosen: true,
            canvasMaximized: keepDisplayMode ? ui.canvasMaximized === true : false,
            workflowOpenSeq: (Number(ui.workflowOpenSeq) || 0) + (phone && !auto ? 1 : 0),
            workflowAutoOpenSeq: (Number(ui.workflowAutoOpenSeq) || 0) + (phone && auto ? 1 : 0) },
    };
    return reconcileSessionView(state, next, { type: "ui/workflowTabOpened" });
}

// Per-session desktop views, kept in step with the ui slice.
//
//   active session changed  → apply that session's stored view (or the
//                             default: no columns, even sizes)
//   profile settings applied → re-apply the active session's view, so the
//                             global desktopPanes/layoutAdjustments a poll
//                             carries never override a per-session choice
//   anything else changed a column toggle or a right-side size while the
//   session stayed the same → record it for that session
//
// Desktop only (the phone has no columns; its layout is untouched), and only
// once the profile has been read, so the defaults cannot be recorded over a
// stored view the tab has not seen yet.
//
// A column that the person opens or closes while no session is active yet (the
// list still loads) is kept in viewBeforeSession, and counts for the session
// that comes. Without it, that session's stored view undoes the click.
function reconcileSessionView(prev, next, action) {
    if (next.ui.sessionViewDevice !== "desktop") return next;
    const active = next.sessions.activeSessionId || null;
    if (!active) return keepViewBeforeSession(prev, next, action);
    if (next.sessions.byId?.[active]?.isGroup) return next;
    const ui = giveViewToSession(next.ui, active);
    const prevActive = prev.sessions.activeSessionId || null;
    // A profile read (the first one included) re-applies the active
    // session's view from the merged map. Local edits made before the read
    // were recorded below and win the merge, so a column opened while the
    // profile was still loading is not shut by the answer.
    if (action.type === "profileSettings/apply") {
        return { ...next, ui: applySessionViewToUi(ui, ui.sessionViews?.[active]?.desktop || defaultSessionView()) };
    }
    if (active !== prevActive) {
        // Before the read there is nothing to apply on a switch; the stored
        // view lands with the read.
        if (!ui.sessionViewsLoaded) return ui === next.ui ? next : { ...next, ui };
        return { ...next, ui: applySessionViewToUi(ui, ui.sessionViews?.[active]?.desktop || defaultSessionView()) };
    }
    const current = sessionViewFromUi(ui);
    const before = sessionViewFromUi(prev.ui);
    if (sessionViewsEqual(current, before)) return ui === next.ui ? next : { ...next, ui };
    if (!ui.sessionViewsLoaded && ui.viewBeforeSession?.sessionId === active) {
        return { ...next, ui: mergeViewBeforeSession(ui, before, current) };
    }
    const entry = { ...(ui.sessionViews?.[active] || {}), desktop: { ...current, at: Date.now() } };
    return {
        ...next,
        ui: {
            ...ui,
            sessionViews: { ...(ui.sessionViews || {}), [active]: entry },
        },
    };
}

function diffViewChanges(before, current, existing) {
    const changes = { ...(existing?.changes || {}) };
    let touched = false;
    for (const key of ["canvasOpen", "diagnosticsOpen", "zen"]) {
        if (current[key] !== before[key]) {
            changes[key] = current[key];
            touched = true;
        }
    }
    const layout = { ...(existing?.layout || {}) };
    for (const key of SESSION_VIEW_LAYOUT_KEYS) {
        if (current.layout[key] !== before.layout[key]) {
            layout[key] = current.layout[key];
            touched = true;
        }
    }
    if (!touched) return null;
    return { sessionId: existing?.sessionId ?? null, changes, layout, at: Date.now() };
}

function mergeViewBeforeSession(ui, before, current) {
    const updated = diffViewChanges(before, current, ui.viewBeforeSession);
    return updated ? { ...ui, viewBeforeSession: updated } : ui;
}

function keepViewBeforeSession(prev, next, action) {
    const current = sessionViewFromUi(next.ui);
    const kept = next.ui.viewBeforeSession;
    if (action.type === "profileSettings/apply") {
        if (!kept) return next;
        return { ...next, ui: applySessionViewToUi(next.ui, { ...current, ...kept.changes, layout: { ...current.layout, ...kept.layout } }) };
    }
    const before = sessionViewFromUi(prev.ui);
    const updated = diffViewChanges(before, current, kept);
    if (!updated) return next;
    return { ...next, ui: { ...next.ui, viewBeforeSession: updated } };
}

function giveViewToSession(ui, sessionId) {
    const kept = ui.viewBeforeSession;
    if (!kept) return ui;
    const target = kept.sessionId || sessionId;
    // Keep the partial override until the stored profile arrives, so untouched
    // stored columns and widths survive mergeSessionViews.
    if (!ui.sessionViewsLoaded) {
        return kept.sessionId ? ui : { ...ui, viewBeforeSession: { ...kept, sessionId: target } };
    }
    const stored = ui.sessionViews?.[target];
    const base = stored?.desktop || defaultSessionView();
    const desktop = {
        ...base,
        ...kept.changes,
        layout: { ...(base.layout || {}), ...(kept.layout || {}) },
        at: Math.max(Number(base.at) || 0, kept.at),
    };
    desktop.zen = desktop.canvasOpen === true && desktop.zen === true;
    return { ...ui, viewBeforeSession: null, sessionViews: { ...(ui.sessionViews || {}), [target]: { ...stored, desktop } } };
}

function sessionViewFromUi(ui) {
    const layout = {};
    for (const key of SESSION_VIEW_LAYOUT_KEYS) layout[key] = Number(ui.layout?.[key]) || 0;
    return {
        canvasOpen: ui.canvasOpen === true,
        diagnosticsOpen: ui.diagnosticsOpen === true,
        zen: ui.canvasOpen === true && ui.canvasZen === true,
        layout,
    };
}

function sessionViewsEqual(a, b) {
    if (a.canvasOpen !== b.canvasOpen || a.diagnosticsOpen !== b.diagnosticsOpen || a.zen !== b.zen) return false;
    for (const key of SESSION_VIEW_LAYOUT_KEYS) if (a.layout[key] !== b.layout[key]) return false;
    return true;
}

function applySessionViewToUi(ui, view) {
    const current = sessionViewFromUi(ui);
    const wanted = { canvasOpen: view.canvasOpen === true, diagnosticsOpen: view.diagnosticsOpen === true, zen: view.canvasOpen === true && view.zen === true, layout: view.layout || {} };
    if (sessionViewsEqual(current, { ...wanted, layout: { ...current.layout, ...wanted.layout } })) return ui;
    return {
        ...ui,
        canvasOpen: wanted.canvasOpen,
        diagnosticsOpen: wanted.diagnosticsOpen,
        canvasZen: wanted.zen,
        rightPaneMode: wanted.canvasOpen ? "canvas" : "panes",
        ...(wanted.canvasOpen ? {} : { canvasMaximized: false }),
        layout: { ...(ui.layout || {}), ...wanted.layout },
    };
}

// Newest wins, per session: every record carries the time it was made, so a
// local edit newer than the stored one survives the poll, and another
// desktop's later edit replaces this tab's older one. No "touched" set —
// one that never cleared made two desktops fight over the same session.
function mergeSessionViews(remote, local) {
    const out = { ...(remote || {}) };
    for (const [id, entry] of Object.entries(local || {})) {
        const localAt = Number(entry?.desktop?.at) || 0;
        const remoteAt = Number(out[id]?.desktop?.at) || 0;
        if (!out[id] || localAt > remoteAt) out[id] = entry;
    }
    return out;
}

function baseReducer(state, action) {
    switch (action.type) {
        case "connection/ready":
            return {
                ...state,
                connection: {
                    ...state.connection,
                    connected: true,
                    workersOnline: action.workersOnline ?? state.connection.workersOnline,
                    error: null,
                },
                ui: {
                    ...state.ui,
                    statusText: action.statusText ?? state.ui.statusText ?? "Ready",
                },
            };

        case "connection/error":
            return {
                ...state,
                connection: {
                    ...state.connection,
                    connected: false,
                    error: action.error,
                },
                ui: {
                    ...state.ui,
                    statusText: action.statusText || action.error || "Connection error",
                },
            };

        case "auth/context":
            return {
                ...state,
                admin: featurePrincipalKey(state.auth?.principal) !== featurePrincipalKey(action.principal)
                    || state.auth?.authorization?.role !== action.authorization?.role
                    ? { ...state.admin, features: clearFeatureIdentity(state.admin.features), motds: createMotdAdminState(),
                        ...(!action.principal && state.auth?.principal ? { profile: null } : {}) } : state.admin,
                motd: motdForIdentity(state, { principal: action.principal, authorization: action.authorization }),
                auth: {
                    principal: action.principal ?? null,
                    authorization: action.authorization ?? null,
                },
            };

        case "ui/status":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    statusText: action.text,
                    statusSeq: (state.ui.statusSeq || 0) + 1,
                },
            };

        case "ui/theme":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    themeId: action.themeId || state.ui.themeId,
                },
            };

        case "ui/sessionViewDevice": {
            const device = action.device === "desktop" || action.device === "mobile" ? action.device : null;
            if (device === state.ui.sessionViewDevice) return state;
            return { ...state, ui: { ...state.ui, sessionViewDevice: device } };
        }

        case "ui/touchScale":
            if (Boolean(action.enabled) === Boolean(state.ui.touchScale)) return state;
            return { ...state, ui: { ...state.ui, touchScale: Boolean(action.enabled) } };

        // Batch 6 (f-03): where the person moved one workflow's step boxes (`steps`: { stepId: [x, y] }), or null to
        // forget them (Reset layout). Kept in the profile settings (workflowLayouts), bounded by workflowLayoutsWith.
        case "ui/workflowLayout": {
            const next = workflowLayoutsWith(state.ui.workflowLayouts, action.key, action.steps ?? null, Number(action.at) || 0);
            if (next === state.ui.workflowLayouts) return state;
            return { ...state, ui: { ...state.ui, workflowLayouts: next } };
        }

        // The Workflow tab's bottom panel height for one device class (owner feedback 2026-11-06); null forgets it.
        case "ui/workflowPanelHeight": {
            const device = action.device === "phone" ? "phone" : "desktop";
            const current = normalizeWorkflowPanelHeights(state.ui.workflowPanelHeights);
            const next = { ...current };
            if (action.height === null) delete next[device];
            else next[device] = action.height;
            const normalized = normalizeWorkflowPanelHeights(next);
            if (normalized[device] === current[device]) return state;
            return { ...state, ui: { ...state.ui, workflowPanelHeights: normalized } };
        }

        // OF-S2-1: the side panel's width in full screen and zen (a desktop's); null forgets it.
        case "ui/workflowPanelWidth": {
            const current = normalizeWorkflowPanelWidths(state.ui.workflowPanelWidths);
            const normalized = normalizeWorkflowPanelWidths(action.width === null ? {} : { desktop: action.width });
            if (normalized.desktop === current.desktop) return state;
            return { ...state, ui: { ...state.ui, workflowPanelWidths: normalized } };
        }

        case "ui/themeSound": {
            // device "mobile" edits the phone's own setting; anything else the desktop's.
            const key = action.device === "mobile" ? "themeSoundMobile" : "themeSound";
            const next = normalizeThemeSound(action.themeSound);
            if (!next) return state;
            const current = state.ui[key];
            if (current && current.on === next.on && current.volume === next.volume) return state;
            return { ...state, ui: { ...state.ui, [key]: next } };
        }

        case "ui/codeFont": {
            const next = normalizeCodeFont(action.codeFont);
            if (!next || next === state.ui.codeFont) return state;
            return { ...state, ui: { ...state.ui, codeFont: next } };
        }

        case "ui/chatReading": {
            const next = normalizeChatReading(action.reading);
            if (!next) return state;
            const current = state.ui.chatReading;
            if (current
                && current.on === next.on
                && current.width === next.width
                && current.align === next.align
                && current.pad === next.pad) {
                return state;
            }
            return { ...state, ui: { ...state.ui, chatReading: next } };
        }

        case "ui/agentPickerUsage": {
            const usage = action.usage && typeof action.usage === "object" && !Array.isArray(action.usage)
                ? action.usage
                : {};
            return { ...state, ui: { ...state.ui, agentPickerUsage: usage } };
        }

        case "ui/sessionDetailCollapsed":
            if (Boolean(action.collapsed) === Boolean(state.ui.sessionDetailCollapsed)) return state;
            return { ...state, ui: { ...state.ui, sessionDetailCollapsed: Boolean(action.collapsed) } };

        case "ui/moaSaveStatus":
            return { ...state, ui: { ...state.ui, moaSaveStatus: action.status, moaDirty: action.status === "saved" && state.ui.moaRevision === action.revision ? false : state.ui.moaDirty } };
        case "ui/moa":
            return { ...state, ui: { ...state.ui, moa: normalizeMoa(action.value), moaDirty: true, moaRevision: (state.ui.moaRevision || 0) + 1 } };
        case "profileSettings/apply": {
            const settings = action.settings && typeof action.settings === "object" && !Array.isArray(action.settings)
                ? action.settings
                : {};
            const hasTheme = Object.prototype.hasOwnProperty.call(settings, "themeId")
                && typeof settings.themeId === "string"
                && settings.themeId.trim();
            const hasOwnerFilter = Object.prototype.hasOwnProperty.call(settings, "sessionOwnerFilter");
            const hasLayout = Object.prototype.hasOwnProperty.call(settings, "layoutAdjustments");
            // "rich" was retired as a view mode — stored profiles that still
            // say "rich" fall through to the transcript below.
            const hasTouchScale = Object.prototype.hasOwnProperty.call(settings, "touchScale")
                && typeof settings.touchScale === "boolean";
            const nextChatReading = Object.prototype.hasOwnProperty.call(settings, "chatReading")
                ? normalizeChatReading(settings.chatReading)
                : null;
            const nextThemeSound = Object.prototype.hasOwnProperty.call(settings, "themeSound")
                ? normalizeThemeSound(settings.themeSound)
                : null;
            const nextThemeSoundMobile = Object.prototype.hasOwnProperty.call(settings, "themeSoundMobile")
                ? normalizeThemeSound(settings.themeSoundMobile)
                : null;
            const nextCodeFont = Object.prototype.hasOwnProperty.call(settings, "codeFont")
                ? normalizeCodeFont(settings.codeFont)
                : null;
            const hasSessionDetailCollapsed = Object.prototype.hasOwnProperty.call(settings, "sessionDetailCollapsed")
                && typeof settings.sessionDetailCollapsed === "boolean";
            const hasWorkflowLayouts = Object.prototype.hasOwnProperty.call(settings, "workflowLayouts")
                && settings.workflowLayouts && typeof settings.workflowLayouts === "object"
                && !Array.isArray(settings.workflowLayouts);
            const hasAgentPickerUsage = Object.prototype.hasOwnProperty.call(settings, "agentPickerUsage")
                && settings.agentPickerUsage && typeof settings.agentPickerUsage === "object"
                && !Array.isArray(settings.agentPickerUsage);
            const hasRightPaneMode = Object.prototype.hasOwnProperty.call(settings, "rightPaneMode")
                && (settings.rightPaneMode === "canvas" || settings.rightPaneMode === "panes");
            // The two independent columns. A profile written by a build that
            // predates them carries only rightPaneMode, so fall back to
            // migrating that — see normalizeStoredDesktopPanes.
            const hasDesktopPanes = Object.prototype.hasOwnProperty.call(settings, "desktopPanes")
                && settings.desktopPanes && typeof settings.desktopPanes === "object";
            const hasSessionViews = Object.prototype.hasOwnProperty.call(settings, "sessionViews")
                && settings.sessionViews && typeof settings.sessionViews === "object";
            const nextSessionViews = hasSessionViews
                ? mergeSessionViews(normalizeStoredSessionViews(settings.sessionViews), state.ui.sessionViews)
                : state.ui.sessionViews;
            const nextDesktopPanes = (hasDesktopPanes || hasRightPaneMode)
                ? normalizeStoredDesktopPanes(
                    hasDesktopPanes ? settings.desktopPanes : null,
                    hasRightPaneMode ? settings.rightPaneMode : null,
                )
                : null;
            const hasCanvasPrefs = Object.prototype.hasOwnProperty.call(settings, "canvasPrefs");
            const hasPins = Object.prototype.hasOwnProperty.call(settings, "pinnedSessionIds");
            const hasCollapsed = Object.prototype.hasOwnProperty.call(settings, "collapsedSessionIds");
            const hasOpenTerminated = Object.prototype.hasOwnProperty.call(settings, "openTerminatedSessionIds");
            const hasSessionOrder = Object.prototype.hasOwnProperty.call(settings, "sessionOrder");
            // A pending/resolved deep-link intent outranks the profile's
            // persisted activeSessionId — a remote profile poll must not
            // yank selection away from the linked session.
            const navigationIntentLatched = Boolean(
                state.sessions.navigationIntent
                && state.sessions.navigationIntent.status !== "failed",
            );
            // Hydrate the saved tab once. After a local choice or an agent's
            // pop, profile polling must not replace the pane in front.
            const keepSideTab = state.ui.sidePaneTabChosen === true;
            // Saved selection is a boot preference. Once this tab navigates,
            // a slow profile read (or another device) must not navigate it back.
            const hasActive = Object.prototype.hasOwnProperty.call(settings, "activeSessionId")
                && !navigationIntentLatched
                && !state.sessions.localSelectionMade;
            const hasLoadedSessions = Object.keys(state.sessions.byId || {}).length > 0;
            const nextLayout = hasLayout
                ? {
                    ...(state.ui.layout || {}),
                    ...normalizeStoredLayoutAdjustments(settings.layoutAdjustments),
                }
                : state.ui.layout;
            const rawNextPinnedIds = hasPins
                ? (hasLoadedSessions
                    ? prunePinnedIds(normalizeStoredPinnedSessionIds(settings.pinnedSessionIds), state.sessions.byId)
                    : normalizeStoredPinnedSessionIds(settings.pinnedSessionIds))
                : state.sessions.pinnedIds;
            const nextPinnedIds = arraysEqualShallow(rawNextPinnedIds, state.sessions.pinnedIds)
                ? state.sessions.pinnedIds
                : rawNextPinnedIds;
            const nextCollapsedIds = hasCollapsed
                ? stabilizeCollapsedIds(
                    hasLoadedSessions
                        ? pruneCollapsedIds(normalizeStoredCollapsedSessionIds(settings.collapsedSessionIds), state.sessions.byId)
                        : normalizeStoredCollapsedSessionIds(settings.collapsedSessionIds),
                    state.sessions.collapsedIds,
                )
                : state.sessions.collapsedIds;
            // Plan 3 (R6): the open Terminated rows, pruned of parents a listing has shown to be gone.
            const nextOpenTerminatedIds = hasOpenTerminated
                ? pruneOpenTerminatedIds(normalizeStoredOpenTerminatedSessionIds(settings.openTerminatedSessionIds), state.sessions.byId, {
                    listingSeen: state.sessions.listingSeen === true,
                    goneIds: state.sessions.goneIds,
                })
                : state.sessions.openTerminatedIds;
            const nextManualOrder = hasSessionOrder
                ? normalizeStoredSessionOrder(settings.sessionOrder)
                : state.sessions.manualOrder;
            const storedActive = hasActive ? normalizeStoredActiveSessionId(settings.activeSessionId) : null;
            // Review UI-8: a saved Workflow selection selects its session with that Workflow row, as a click on the row does.
            const storedWorkflow = hasActive && storedActive ? workflowSelectionTarget(state.sessions.byId, storedActive) : null;
            const nextActiveSessionId = hasActive
                ? (storedWorkflow ? storedWorkflow.ownerId : storedActive)
                : state.sessions.activeSessionId;
            const remoteUsage = normalizeSessionUsage(settings.sessionUsedAt);
            const nextSessions = {
                ...state.sessions,
                ...(hasOwnerFilter
                    ? {
                        // A stored filter that predates a just-admitted owner
                        // (the first poll racing the deep link, or another
                        // device's save) must not drop that owner again.
                        ownerFilter: keepAdmittedOwner(
                            normalizeSessionOwnerFilter(settings.sessionOwnerFilter),
                            state.sessions.ownerFilterAutoAdmitted,
                        ),
                        ownerFilterExplicit: true,
                    }
                    : {}),
                pinnedIds: nextPinnedIds,
                manualOrder: nextManualOrder,
                sortMode: Object.hasOwn(settings, "sessionSortMode") ? normalizeSessionSortMode(settings.sessionSortMode) : state.sessions.sortMode,
                usedAt: Object.fromEntries([...new Set([...Object.keys(remoteUsage), ...Object.keys(state.sessions.usedAt || {})])]
                    .map(id => [id, Math.max(remoteUsage[id] || 0, state.sessions.usedAt?.[id] || 0)])),
                collapsedIds: nextCollapsedIds,
                collapsedIdsExplicit: hasCollapsed ? true : state.sessions.collapsedIdsExplicit,
                openTerminatedIds: nextOpenTerminatedIds,
                activeSessionId: nextActiveSessionId,
                ...(hasActive ? { workflowRowId: storedWorkflow ? storedWorkflow.workflowId : null } : {}),
                flat: (hasPins || hasCollapsed || hasOpenTerminated || hasSessionOrder)
                    ? buildSessionTree(Object.values(state.sessions.byId), nextCollapsedIds, state.sessions.orderById, nextPinnedIds, nextManualOrder,
                        { openTerminatedIds: nextOpenTerminatedIds })
                    : state.sessions.flat,
            };
            const selection = hasLoadedSessions && (hasOwnerFilter || hasPins || hasCollapsed || hasOpenTerminated || hasActive)
                ? applyVisibleSessionSelection(state, nextSessions)
                : { sessions: nextSessions, ui: state.ui };
            return {
                ...state,
                sessions: selection.sessions,
                ui: {
                    ...selection.ui,
                    moa: !state.ui.moaDirty && Object.prototype.hasOwnProperty.call(settings, "moa") ? normalizeMoa(settings.moa) : selection.ui.moa,
                    moaLoaded: true,
                    themeId: hasTheme ? (getTheme(settings.themeId.trim())?.id || DEFAULT_THEME_ID) : selection.ui.themeId,
                    touchScale: hasTouchScale ? settings.touchScale : selection.ui.touchScale,
                    chatReading: nextChatReading || selection.ui.chatReading,
                    themeSound: nextThemeSound || selection.ui.themeSound,
                    themeSoundMobile: nextThemeSoundMobile || selection.ui.themeSoundMobile,
                    codeFont: nextCodeFont || selection.ui.codeFont,
                    sessionDetailCollapsed: hasSessionDetailCollapsed
                        ? settings.sessionDetailCollapsed
                        : selection.ui.sessionDetailCollapsed,
                    agentPickerUsage: hasAgentPickerUsage
                        ? settings.agentPickerUsage
                        : selection.ui.agentPickerUsage,
                    workflowLayouts: hasWorkflowLayouts
                        ? normalizeWorkflowLayouts(settings.workflowLayouts)
                        : selection.ui.workflowLayouts,
                    workflowPanelHeights: Object.prototype.hasOwnProperty.call(settings, "workflowPanelHeights")
                        ? normalizeWorkflowPanelHeights(settings.workflowPanelHeights)
                        : selection.ui.workflowPanelHeights,
                    workflowPanelWidths: Object.prototype.hasOwnProperty.call(settings, "workflowPanelWidths")
                        ? normalizeWorkflowPanelWidths(settings.workflowPanelWidths)
                        : selection.ui.workflowPanelWidths,
                    rightPaneMode: hasRightPaneMode ? settings.rightPaneMode : selection.ui.rightPaneMode,
                    ...(nextDesktopPanes
                        ? { canvasOpen: nextDesktopPanes.canvasOpen, diagnosticsOpen: nextDesktopPanes.diagnosticsOpen, canvasZen: nextDesktopPanes.zen === true, sidePaneTab: keepSideTab ? state.ui.sidePaneTab : normalizeSidePaneTab(nextDesktopPanes.sideTab) }
                        : {}),
                    layout: nextLayout,
                    sessionViews: nextSessionViews,
                    // Read once is enough: from here on this tab records.
                    sessionViewsLoaded: true,
                },
                canvas: hasCanvasPrefs
                    ? { ...state.canvas, prefs: mergeCanvasPrefs(state.canvas.prefs, normalizeStoredCanvasPrefs(settings.canvasPrefs), hasLoadedSessions ? state.sessions.byId : null) }
                    : state.canvas,
            };
        }

        case "ui/modal":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    modal: action.modal ?? null,
                },
            };

        case "ui/viewport": {
            const currentWidth = state.ui.layout?.viewportWidth ?? 120;
            const currentHeight = state.ui.layout?.viewportHeight ?? 40;
            const nextWidth = Math.max(40, action.width ?? currentWidth);
            const nextHeight = Math.max(18, action.height ?? currentHeight);
            if (nextWidth === currentWidth && nextHeight === currentHeight) {
                return state;
            }
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        viewportWidth: nextWidth,
                        viewportHeight: nextHeight,
                    },
                },
            };
        }

        case "ui/paneAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        paneAdjust: Number(action.paneAdjust) || 0,
                    },
                },
            };

        case "ui/sessionPaneAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        sessionPaneAdjust: Number(action.sessionPaneAdjust) || 0,
                    },
                },
            };

        case "ui/portalSessionColumnAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        portalSessionColumnAdjust: Number(action.portalSessionColumnAdjust) || 0,
                    },
                },
            };

        // Where the canvas/diagnostics seam sits when both columns are open.
        // A pixel delta from an even split of the right side, like the other
        // adjusts. Closing a column is a separate action — see
        // CanvasDiagnosticsResizeHandle, which decides that on release.
        case "ui/canvasPaneAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        canvasPaneAdjust: Number(action.canvasPaneAdjust) || 0,
                    },
                },
            };

        // ── Budget screen: tab + the Cluster summary ─────────────────
        case "budget/tab": {
            const tab = ["summary", "agents"].includes(action.tab) ? action.tab : "providers";
            if (state.budget.tab === tab) return state;
            return { ...state, budget: { ...state.budget, tab } };
        }
        case "budget/summary/filter": {
            const prev = state.budget.summary;
            const days = [14, 30, 90].includes(Number(action.days)) ? Number(action.days) : prev.days;
            const providers = Array.isArray(action.providers)
                ? action.providers.map((p) => String(p ?? "").trim()).filter(Boolean)
                : prev.providers;
            const preset = ["all", "shared", "users", "custom"].includes(action.preset) ? action.preset
                : (Array.isArray(action.providers) ? "custom" : prev.preset);
            return { ...state, budget: { ...state.budget, summary: { ...prev, days, providers, preset } } };
        }
        case "budget/summary/loading":
            return { ...state, budget: { ...state.budget, summary: { ...state.budget.summary, loading: true } } };
        case "budget/summary/loaded":
            return {
                ...state,
                budget: {
                    ...state.budget,
                    summary: {
                        ...state.budget.summary,
                        loading: false,
                        error: null,
                        fetchedAt: Number(action.fetchedAt) || Date.now(),
                        data: action.data && typeof action.data === "object" ? action.data : null,
                    },
                },
            };
        case "agents/titles":
            return { ...state, agentTitles: action.agentTitles && typeof action.agentTitles === "object" ? action.agentTitles : null };
        case "budget/agents/loading":
            return { ...state, budget: { ...state.budget, agents: { ...state.budget.agents, loading: true } } };
        case "budget/agents/loaded":
            return {
                ...state,
                budget: {
                    ...state.budget,
                    agents: {
                        ...state.budget.agents,
                        loading: false,
                        error: null,
                        fetchedAt: Number(action.fetchedAt) || Date.now(),
                        data: action.data && typeof action.data === "object" ? action.data : null,
                    },
                },
            };
        case "budget/agents/failed":
            return {
                ...state,
                budget: {
                    ...state.budget,
                    agents: { ...state.budget.agents, loading: false, error: String(action.error || "The agent pivot could not be read.") },
                },
            };
        case "budget/summary/failed":
            // Keep the last answer on screen; say the read failed beside it.
            return {
                ...state,
                budget: {
                    ...state.budget,
                    summary: { ...state.budget.summary, loading: false, error: String(action.error || "The summary could not be read.") },
                },
            };

        case "ui/diagnosticsSplitAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        diagnosticsSplitAdjust: Number(action.diagnosticsSplitAdjust) || 0,
                    },
                },
            };

        case "ui/diagnosticsPaneAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        diagnosticsPaneAdjust: Number(action.diagnosticsPaneAdjust) || 0,
                    },
                },
            };

        case "ui/activityPaneAdjust":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    layout: {
                        ...(state.ui.layout || {}),
                        activityPaneAdjust: Number(action.activityPaneAdjust) || 0,
                    },
                },
            };

        case "ui/focus":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    focusRegion: action.focusRegion,
                    // The RAW region the caller asked for, before layout
                    // normalization. A workspace region (sessions/chat) with no
                    // slot in the current layout normalizes to the first
                    // focusable pane — inspector, on a phone — so the normalized
                    // value alone cannot tell "focus the inspector" from
                    // "sessions got rewritten to inspector". The mobile
                    // follow-focus pane switch reads this to avoid opening
                    // diagnostics when the user only asked for the workspace.
                    requestedFocusRegion: action.requestedFocusRegion ?? action.focusRegion,
                },
            };

        case "ui/sequenceExpandedTurns":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    sequenceExpandedTurns: Array.isArray(action.turns) ? action.turns : [],
                },
            };

        case "ui/sequenceSelectedTurn":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    sequenceSelectedTurn: action.turn == null ? null : Number(action.turn),
                },
            };

        case "sessions/filterQuery":
            {
                const nextSessions = {
                    ...state.sessions,
                    filterQuery: typeof action.query === "string" ? action.query : "",
                    // A filter change is an explicit user action: it releases
                    // the deep-link latch and its transient filter exception.
                    navigationIntent: null,
                    filterExceptionId: null,
                ownerFilterAutoAdmitted: null,
                };
                return {
                    ...state,
                    // Search filters the list, not the attached chat. Keeping
                    // the active session stable also prevents a keystroke in
                    // the search box from moving the list and main pane.
                    sessions: nextSessions,
                };
            }

        case "sessions/ownerFilter":
            {
                const nextSessions = {
                    ...state.sessions,
                    ownerFilterExplicit: true,
                    ownerFilter: normalizeSessionOwnerFilter(action.filter),
                    navigationIntent: null,
                    filterExceptionId: null,
                ownerFilterAutoAdmitted: null,
                };
                const selection = applyVisibleSessionSelection(state, nextSessions);
                return {
                    ...state,
                    sessions: selection.sessions,
                    ui: selection.ui,
                };
            }

        case "sessions/navigationIntent": {
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            if (isTerminatedRowId(sessionId)) {
                // A Terminated row is not a session (R4): a link to one names nothing to open, and the server is never
                // asked for it. It fails as not found; the selection and the filters stay as they are.
                return {
                    ...state,
                    sessions: {
                        ...state.sessions,
                        navigationIntent: { sessionId, status: "failed", errorKind: "not_found" },
                        filterExceptionId: null,
                        ownerFilterAutoAdmitted: null,
                    },
                };
            }
            const nextSessions = {
                ...state.sessions,
                // A deep link is explicit navigation. Keep the list highlight
                // aligned with the linked chat even if empty-space click had
                // previously deselected the session row.
                listDeselected: false,
                selectedTerminatedRowId: null,
                navigationIntent: { sessionId, status: "pending" },
                filterExceptionId: null,
                ownerFilterAutoAdmitted: null,
            };
            const selection = applyVisibleSessionSelection(state, nextSessions);
            return {
                ...state,
                sessions: selection.sessions,
                ui: selection.ui,
            };
        }

        case "sessions/navigationIntentFailed": {
            const intent = state.sessions.navigationIntent;
            const sessionId = String(action.sessionId || "").trim();
            if (!intent || (sessionId && intent.sessionId !== sessionId)) return state;
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    navigationIntent: {
                        sessionId: intent.sessionId,
                        status: "failed",
                        errorKind: action.errorKind === "not_found" ? "not_found" : "network",
                    },
                },
            };
        }

        case "ui/modalSelection": {
            const modal = state.ui.modal;
            if (!modal) return state;
            if (modal.type === "help") {
                // The help overlay has no `items`; the row-count upper bound is
                // clamped by selectHelpModal, so just track the scroll anchor.
                return {
                    ...state,
                    ui: {
                        ...state.ui,
                        modal: { ...modal, selectedIndex: Math.max(0, Number(action.index) || 0) },
                    },
                };
            }
            if (!Array.isArray(modal.items) || modal.items.length === 0) {
                return state;
            }
            const nextIndex = Math.max(0, Math.min(action.index ?? 0, modal.items.length - 1));
            const previewThemeId = modal.type === "themePicker" ? modal.items[nextIndex]?.id : null;
            return {
                ...state,
                ui: {
                    ...state.ui,
                    ...(previewThemeId ? { themeId: previewThemeId } : {}),
                    modal: {
                        ...modal,
                        selectedIndex: nextIndex,
                    },
                },
            };
        }

        case "ui/scroll":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    scroll: {
                        ...state.ui.scroll,
                        [action.pane]: Math.max(0, action.offset ?? 0),
                    },
                },
            };

        case "ui/inspectorVisible": {
            const next = action.visible !== false;
            if (state.ui.inspectorVisible === next) return state;
            return {
                ...state,
                ui: {
                    ...state.ui,
                    inspectorVisible: next,
                },
            };
        }

        case "ui/sessionListVisible": {
            const next = action.visible !== false;
            if (state.ui.sessionListVisible === next) return state;
            return {
                ...state,
                ui: {
                    ...state.ui,
                    sessionListVisible: next,
                },
            };
        }

        case "ui/followBottom": {
            if (action.pane !== "chat" && action.pane !== "inspector" && action.pane !== "activity") {
                return state;
            }
            const nextFollowBottom = Boolean(action.followBottom);
            const activeSessionId = state.sessions.activeSessionId;
            const clearChatAnchor = action.pane === "chat"
                && nextFollowBottom
                && Boolean(activeSessionId)
                && state.ui.chatScrollAnchorBySession?.[activeSessionId] != null;
            if (state.ui.followBottom?.[action.pane] === nextFollowBottom && !clearChatAnchor) {
                return state;
            }
            let nextChatAnchors = state.ui.chatScrollAnchorBySession;
            if (clearChatAnchor) {
                nextChatAnchors = { ...(state.ui.chatScrollAnchorBySession || {}) };
                delete nextChatAnchors[activeSessionId];
            }
            return {
                ...state,
                ui: {
                    ...state.ui,
                    ...(clearChatAnchor ? { chatScrollAnchorBySession: nextChatAnchors } : {}),
                    followBottom: {
                        ...(state.ui.followBottom || {}),
                        [action.pane]: nextFollowBottom,
                    },
                },
            };
        }

        case "ui/chatScrollAnchor": {
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            const current = state.ui.chatScrollAnchorBySession?.[sessionId] ?? null;
            const rawRatio = Number(action.anchor?.ratio);
            const rawBlockRatio = Number(action.anchor?.blockRatio);
            const next = action.anchor && typeof action.anchor === "object"
                ? {
                    key: String(action.anchor.key || ""),
                    occurrence: Math.max(0, Math.floor(Number(action.anchor.occurrence) || 0)),
                    leafIndex: Number.isInteger(Number(action.anchor.leafIndex)) ? Number(action.anchor.leafIndex) : -1,
                    offsetPx: Number.isFinite(Number(action.anchor.offsetPx)) ? Math.round(Number(action.anchor.offsetPx)) : 0,
                    ratio: Number.isFinite(rawRatio) ? Math.max(0, Math.min(1, Math.round(rawRatio * 1000) / 1000)) : 0,
                    blockOffsetPx: Number.isFinite(Number(action.anchor.blockOffsetPx))
                        ? Math.round(Number(action.anchor.blockOffsetPx))
                        : (Number.isFinite(Number(action.anchor.offsetPx)) ? Math.round(Number(action.anchor.offsetPx)) : 0),
                    blockRatio: Number.isFinite(rawBlockRatio) ? Math.max(0, Math.min(1, Math.round(rawBlockRatio * 1000) / 1000)) : 0,
                    scrollTop: Number.isFinite(Number(action.anchor.scrollTop)) ? Math.max(0, Math.round(Number(action.anchor.scrollTop))) : 0,
                }
                : null;
            if (
                current === next
                || (current && next
                    && current.key === next.key
                    && current.occurrence === next.occurrence
                    && current.leafIndex === next.leafIndex
                    && current.offsetPx === next.offsetPx
                    && current.ratio === next.ratio
                    && current.blockOffsetPx === next.blockOffsetPx
                    && current.blockRatio === next.blockRatio
                    && current.scrollTop === next.scrollTop)
            ) {
                return state;
            }
            const nextAnchors = { ...(state.ui.chatScrollAnchorBySession || {}) };
            if (next) nextAnchors[sessionId] = next;
            else delete nextAnchors[sessionId];
            return {
                ...state,
                ui: {
                    ...state.ui,
                    chatScrollAnchorBySession: nextAnchors,
                },
            };
        }

        case "ui/nodeMapSelect": {
            // Set, never toggle: a node is always selected while the Node Map
            // is up, and the remembered choice survives leaving the tab.
            if (!action.label) return state;
            return { ...state, ui: { ...state.ui, nodeMapSelectedNode: String(action.label) } };
        }
        case "ui/inspectorTab":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    inspectorTab: action.inspectorTab,
                    fullscreenPane: action.inspectorTab === "files" && state.ui.fullscreenPane === FOCUS_REGIONS.INSPECTOR
                        ? null
                        : state.ui.fullscreenPane,
                    scroll: {
                        ...state.ui.scroll,
                        inspector: 0,
                    },
                    followBottom: {
                        ...(state.ui.followBottom || {}),
                        inspector: true,
                    },
                },
                files: action.inspectorTab === "files"
                    ? state.files
                    : {
                        ...state.files,
                        fullscreen: false,
                    },
            };

        case "ui/statsViewMode":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    statsViewMode: ["session", "fleet", "users"].includes(action.statsViewMode)
                        ? action.statsViewMode
                        : "session",
                    scroll: {
                        ...state.ui.scroll,
                        inspector: 0,
                    },
                },
            };

        case "ui/prompt":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    prompt: action.prompt,
                    promptCursor: clampPromptCursor(action.prompt, action.promptCursor, state.ui.promptCursor),
                    promptRows: getPromptInputRows(action.prompt),
                    promptAttachments: normalizePromptAttachments(action.prompt, state.ui.promptAttachments),
                },
            };

        case "ui/promptEdit": {
            const restore = action.promptEdit == null && action.restoreDraft
                ? action.restoreDraft
                : null;
            const prompt = restore ? String(restore.prompt || "") : state.ui.prompt;
            return {
                ...state,
                ui: {
                    ...state.ui,
                    promptEdit: action.promptEdit ?? null,
                    ...(restore
                        ? {
                            prompt,
                            promptCursor: clampPromptCursor(prompt, restore.promptCursor, prompt.length),
                            promptRows: getPromptInputRows(prompt),
                            promptAttachments: normalizePromptAttachments(prompt, restore.attachments),
                        }
                        : {}),
                },
            };
        }

        case "ui/promptUpload":
        {
            const sessionId = action.upload?.sessionId || action.sessionId;
            const generation = action.upload?.generation || action.generation;
            if (!sessionId || !generation) return state;
            const promptUploads = { ...(state.ui.promptUploads || {}) };
            const current = promptUploads[sessionId] || { count: 0, generations: {} };
            const generations = { ...(current.generations || {}) };
            if (action.upload) {
                generations[generation] = {
                    count: Math.max(0, Number(action.upload.count) || 0),
                    kind: action.upload.kind || "attachment",
                };
            } else {
                if (!generations[generation]) return state;
                delete generations[generation];
            }
            const count = Object.values(generations)
                .reduce((total, entry) => total + (Number(entry?.count) || 0), 0);
            if (count > 0) promptUploads[sessionId] = { count, generations };
            else delete promptUploads[sessionId];
            return { ...state, ui: { ...state.ui, promptUploads } };
        }

        case "ui/promptDraft": {
            const sessionId = action.sessionId;
            if (!sessionId) return state;
            const prompt = String(action.prompt || "");
            const attachments = normalizePromptAttachments(prompt, action.attachments);
            if (state.sessions.activeSessionId === sessionId) {
                return {
                    ...state,
                    ui: {
                        ...state.ui,
                        prompt,
                        promptCursor: clampPromptCursor(prompt, action.promptCursor, prompt.length),
                        promptRows: getPromptInputRows(prompt),
                        promptAttachments: attachments,
                    },
                };
            }
            if (!prompt && attachments.length === 0) {
                const promptDraftBySession = { ...(state.ui.promptDraftBySession || {}) };
                delete promptDraftBySession[sessionId];
                return {
                    ...state,
                    ui: {
                        ...state.ui,
                        promptDraftBySession,
                    },
                };
            }
            return {
                ...state,
                ui: {
                    ...state.ui,
                    promptDraftBySession: {
                        ...(state.ui.promptDraftBySession || {}),
                        [sessionId]: {
                            prompt,
                            promptCursor: clampPromptCursor(prompt, action.promptCursor, prompt.length),
                            attachments,
                        },
                    },
                },
            };
        }

        case "ui/sessionStatus": {
            const sessionId = action.sessionId;
            if (!sessionId) return state;
            const text = String(action.text || "");
            const promptStatusBySession = { ...(state.ui.promptStatusBySession || {}) };
            if (text) promptStatusBySession[sessionId] = text;
            else delete promptStatusBySession[sessionId];
            return {
                ...state,
                ui: {
                    ...state.ui,
                    promptStatusBySession,
                    statusText: state.sessions.activeSessionId === sessionId
                        ? text
                        : state.ui.statusText,
                },
            };
        }

        case "ui/promptAttachments":
            return {
                ...state,
                ui: {
                    ...state.ui,
                    promptAttachments: normalizePromptAttachments(
                        state.ui.prompt,
                        action.attachments,
                    ),
                },
            };

        case "sessions/gone": {
            // Terminal eviction: the server answered 404 for this session (or
            // we just deleted it). Drop the row and release the active-session
            // latch so panes unbind and the data loops stop retrying — the
            // sessions/loaded active-session carve-out below would otherwise
            // resurrect the row forever.
            const goneId = action.sessionId;
            if (!goneId) return state;
            const hadRow = Boolean(state.sessions.byId[goneId]);
            const wasActive = state.sessions.activeSessionId === goneId;
            const hadContent = state.history.bySessionId.has(goneId)
                || [state.files, state.canvas, state.orchestration, state.executionHistory, state.outbox, state.sessionStats]
                    .some((slice) => Object.hasOwn(slice?.bySessionId || {}, goneId))
                || Object.hasOwn(state.ui.promptDraftBySession || {}, goneId)
                || Object.hasOwn(state.ui.promptStatusBySession || {}, goneId)
                || Object.hasOwn(state.ui.promptUploads || {}, goneId)
                || state.ui.promptEdit?.sessionId === goneId
                || (state.ui.promptAttachments || []).some((attachment) => attachment?.sessionId === goneId);
            if (!hadRow && !wasActive && !hadContent) return state;
            const evictedById = { ...state.sessions.byId };
            delete evictedById[goneId];
            // Re-derive: the evicted row may have been the running CHILD that
            // put an ancestor into awaiting_children, and that ancestor is not
            // named in this action. Without it the parent reads "waiting on 1"
            // with nothing left to wait for until the next poll.
            const byId = applyActiveDescendantCounts(evictedById);
            const selectedIds = Array.isArray(state.sessions.selectedIds)
                ? state.sessions.selectedIds.filter((id) => id !== goneId)
                : state.sessions.selectedIds;
            const history = new Map(state.history.bySessionId);
            history.delete(goneId);
            const openTerminatedIds = pruneOpenTerminatedIds(state.sessions.openTerminatedIds, byId, { goneIds: [goneId] });
            // Plan 3 (R4, R6): rebuild the list from what is left. Otherwise the old tree keeps the gone parent's
            // Terminated row (a virtual row is shown without a catalog entry) and its children where they were, and a
            // Terminated row whose last member went stays too.
            const flat = hadRow
                ? buildSessionTree(Object.values(byId), state.sessions.collapsedIds, state.sessions.orderById, state.sessions.pinnedIds, state.sessions.manualOrder, { openTerminatedIds })
                : state.sessions.flat;
            const discard = (slice) => {
                if (!slice?.bySessionId) return slice;
                const bySessionId = { ...slice.bySessionId };
                delete bySessionId[goneId];
                return { ...slice, bySessionId };
            };
            const promptDraftBySession = { ...(state.ui.promptDraftBySession || {}) };
            const promptStatusBySession = { ...(state.ui.promptStatusBySession || {}) };
            const promptUploads = { ...(state.ui.promptUploads || {}) };
            delete promptDraftBySession[goneId];
            delete promptStatusBySession[goneId];
            delete promptUploads[goneId];
            const promptAttachments = wasActive
                ? []
                : (state.ui.promptAttachments || []).filter((attachment) => attachment?.sessionId !== goneId);
            return {
                ...state,
                history: { ...state.history, bySessionId: history },
                files: discard(state.files),
                orchestration: discard(state.orchestration),
                executionHistory: discard(state.executionHistory),
                canvas: discard(state.canvas),
                outbox: discard(state.outbox),
                sessionStats: discard(state.sessionStats),
                ui: {
                    ...state.ui,
                    promptDraftBySession,
                    promptStatusBySession,
                    promptUploads,
                    prompt: wasActive ? "" : state.ui.prompt,
                    promptCursor: wasActive ? 0 : state.ui.promptCursor,
                    promptRows: wasActive ? 1 : state.ui.promptRows,
                    promptAttachments,
                    promptEdit: state.ui.promptEdit?.sessionId === goneId ? null : state.ui.promptEdit,
                    statusText: wasActive ? "" : state.ui.statusText,
                },
                sessions: {
                    ...state.sessions,
                    byId,
                    hasWaitingSession: computeHasWaitingSession(byId),
                    selectedIds,
                    openTerminatedIds,
                    flat,
                    activeSessionId: wasActive ? null : state.sessions.activeSessionId,
                    goneIds: [...new Set([...(state.sessions.goneIds || []), goneId])].slice(-1000),
                },
            };
        }
        case "sessions/initialPageSeed": {
            // Cold-boot fast seed from page 1 (+ optional deep-link target) while
            // pages 2..N drain in the background. Intentionally does NOT flip
            // listingSeen = true, prune openTerminatedIds/pinnedIds, or treat
            // rows as newly arrived against a baseline.
            const incoming = Array.isArray(action.sessions) ? action.sessions : [];
            if (incoming.length === 0) return state;
            const nowMs = Date.now();
            const byId = { ...state.sessions.byId };
            for (const groupRow of (state.sessions.groupRows || [])) {
                byId[groupRow.sessionId] = state.sessions.byId[groupRow.sessionId] || groupRow;
            }
            for (const session of incoming) {
                if (!session?.sessionId || isWorkflowTestBench(session)) continue;
                const previous = byId[session.sessionId];
                byId[session.sessionId] = retainSessionWarnings(previous, mergeDefinedSessionFields(previous, session),
                    state.history.bySessionId.get(session.sessionId)?.events, nowMs);
            }
            const countedById = applyActiveDescendantCounts(byId);
            const rowStatusById = applyRowVisualStatuses(state.sessions.byId, countedById, nowMs);
            const mergedSessions = Object.values(rowStatusById);
            const hasExistingOrder = Object.keys(state.sessions.orderById || {}).length > 0
                && state.sessions.listingSeen === true
                && !state.sessions.orderProvisional;
            const initialCollapsedIds = collectDefaultCollapsedSessionIds(mergedSessions);
            const previousCollapsedIdsExplicit = Boolean(state.sessions.collapsedIdsExplicit);
            const {
                orderById,
                nextOrderOrdinal,
            } = hasExistingOrder
                ? assignStableSessionOrder(
                    state.sessions.orderById,
                    state.sessions.nextOrderOrdinal,
                    mergedSessions,
                )
                : assignInitialSessionOrder(mergedSessions, state.sessions.pinnedIds);
            const collapsedIds = stabilizeCollapsedIds(
                previousCollapsedIdsExplicit
                    ? cloneCollapsedIds(state.sessions.collapsedIds)
                    : initialCollapsedIds,
                state.sessions.collapsedIds,
            );
            const flat = buildSessionTree(
                mergedSessions,
                collapsedIds,
                orderById,
                state.sessions.pinnedIds,
                state.sessions.manualOrder,
                terminatedTreeOptions(state.sessions),
            );
            const nextSessions = {
                ...state.sessions,
                byId: rowStatusById,
                hasWaitingSession: computeHasWaitingSession(rowStatusById),
                collapsedIds,
                flat,
                orderById,
                nextOrderOrdinal,
                orderProvisional: state.sessions.listingSeen !== true,
            };
            const selection = applyVisibleSessionSelection(state, nextSessions);
            return {
                ...state,
                sessions: selection.sessions,
                ui: selection.ui,
            };
        }
        case "sessions/deltaLoaded": {
            const incoming = Array.isArray(action.sessions) ? action.sessions : [];
            if (incoming.length === 0) return state;
            const nowMs = Date.now();
            const deletedIds = [];
            const upserts = [];
            for (const session of incoming) {
                if (!session?.sessionId) continue;
                if (session.deletedAt != null || session.deleted === true) {
                    if (!state.sessions.byId[session.sessionId]?.isGroup) {
                        deletedIds.push(session.sessionId);
                    }
                    continue;
                }
                if (isWorkflowTestBench(session)) continue;
                upserts.push(session);
            }
            if (deletedIds.length === 0 && upserts.length === 0) return state;

            const deletedSet = new Set(deletedIds);
            const nextMap = { ...state.sessions.byId };
            let anyDeleted = false;
            for (const deletedId of deletedSet) {
                if (Object.hasOwn(nextMap, deletedId)) {
                    delete nextMap[deletedId];
                    anyDeleted = true;
                }
            }
            for (const session of upserts) {
                if (deletedSet.has(session.sessionId)) continue;
                const previous = nextMap[session.sessionId];
                nextMap[session.sessionId] = retainSessionWarnings(previous, mergeDefinedSessionFields(previous, session),
                    state.history.bySessionId.get(session.sessionId)?.events, nowMs);
            }

            const countedById = applyActiveDescendantCounts(nextMap);
            const rowStatusById = applyRowVisualStatuses(state.sessions.byId, countedById, nowMs);
            let anyChanged = anyDeleted;
            if (!anyChanged) {
                for (const [sessionId, session] of Object.entries(rowStatusById)) {
                    if (session !== state.sessions.byId[sessionId]) { anyChanged = true; break; }
                }
            }
            if (!anyChanged) return state;

            const mergedSessions = Object.values(rowStatusById);
            const initialCollapsedIds = collectDefaultCollapsedSessionIds(mergedSessions);
            const previousCollapsedIdsExplicit = Boolean(state.sessions.collapsedIdsExplicit);
            const collapsedIds = previousCollapsedIdsExplicit
                ? cloneCollapsedIds(state.sessions.collapsedIds)
                : initialCollapsedIds;
            const hadBaseline = state.sessions.listingSeen === true;
            const previousDefaultCollapsedIds = hadBaseline ? collectDefaultCollapsedSessionIds(Object.values(state.sessions.byId)) : null;
            if (previousCollapsedIdsExplicit && hadBaseline) {
                for (const sessionId of initialCollapsedIds) {
                    if (!previousDefaultCollapsedIds.has(sessionId)) {
                        collapsedIds.add(sessionId);
                    }
                }
            }
            const activeId = state.sessions.activeSessionId;
            let collapsedIdsExplicit = previousCollapsedIdsExplicit;
            if (hadBaseline && activeId && !rowStatusById[activeId]?.isGroup
                && initialCollapsedIds.has(activeId) && !previousDefaultCollapsedIds.has(activeId)
                && !state.sessions.collapsedIds?.has?.(activeId)) {
                collapsedIds.delete(activeId);
                collapsedIdsExplicit = true;
            }

            const {
                orderById,
                nextOrderOrdinal,
            } = assignStableSessionOrder(
                state.sessions.orderById,
                state.sessions.nextOrderOrdinal,
                mergedSessions,
            );
            const survivingPins = prunePinnedIds(state.sessions.pinnedIds, rowStatusById);
            const survivingSelected = normalizeSessionSelection(state.sessions.selectedIds, rowStatusById);
            const openTerminatedIds = deletedIds.length > 0
                ? pruneOpenTerminatedIds(state.sessions.openTerminatedIds, rowStatusById, { goneIds: deletedIds })
                : state.sessions.openTerminatedIds;
            const stableCollapsedIds = stabilizeCollapsedIds(collapsedIds, state.sessions.collapsedIds);
            const flat = buildSessionTree(
                mergedSessions,
                stableCollapsedIds,
                orderById,
                survivingPins,
                state.sessions.manualOrder,
                { openTerminatedIds },
            );

            let history = state.history;
            let files = state.files;
            let orchestration = state.orchestration;
            let executionHistory = state.executionHistory;
            let canvas = state.canvas;
            let outbox = state.outbox;
            let sessionStats = state.sessionStats;
            let ui = state.ui;
            if (deletedIds.length > 0) {
                const nextHistoryMap = new Map(state.history.bySessionId);
                for (const id of deletedSet) nextHistoryMap.delete(id);
                history = { ...state.history, bySessionId: nextHistoryMap };
                const discardMany = (slice) => {
                    if (!slice?.bySessionId) return slice;
                    let touched = false;
                    const bySessionId = { ...slice.bySessionId };
                    for (const id of deletedSet) {
                        if (Object.hasOwn(bySessionId, id)) {
                            delete bySessionId[id];
                            touched = true;
                        }
                    }
                    return touched ? { ...slice, bySessionId } : slice;
                };
                files = discardMany(state.files);
                orchestration = discardMany(state.orchestration);
                executionHistory = discardMany(state.executionHistory);
                canvas = discardMany(state.canvas);
                outbox = discardMany(state.outbox);
                sessionStats = discardMany(state.sessionStats);
                const promptDraftBySession = { ...(state.ui.promptDraftBySession || {}) };
                const promptStatusBySession = { ...(state.ui.promptStatusBySession || {}) };
                const promptUploads = { ...(state.ui.promptUploads || {}) };
                for (const id of deletedSet) {
                    delete promptDraftBySession[id];
                    delete promptStatusBySession[id];
                    delete promptUploads[id];
                }
                ui = {
                    ...state.ui,
                    promptDraftBySession,
                    promptStatusBySession,
                    promptUploads,
                    promptAttachments: (state.ui.promptAttachments || []).filter((attachment) => !deletedSet.has(attachment?.sessionId)),
                    promptEdit: deletedSet.has(state.ui.promptEdit?.sessionId) ? null : state.ui.promptEdit,
                };
            }

            const upsertedIds = new Set(upserts.map((row) => row.sessionId));
            const nextGoneIds = [...new Set([
                ...(state.sessions.goneIds || []).filter((id) => !upsertedIds.has(id)),
                ...deletedIds,
            ])].slice(-1000);
            const nextActiveSessionId = deletedSet.has(state.sessions.activeSessionId)
                ? null
                : state.sessions.activeSessionId;

            const nextSessions = {
                ...state.sessions,
                byId: rowStatusById,
                hasWaitingSession: computeHasWaitingSession(rowStatusById),
                goneIds: nextGoneIds,
                collapsedIds: stableCollapsedIds,
                collapsedIdsExplicit,
                openTerminatedIds,
                pinnedIds: survivingPins,
                selectedIds: survivingSelected,
                selectMode: state.sessions.selectMode && survivingSelected.length > 0,
                flat,
                activeSessionId: nextActiveSessionId,
                orderById,
                nextOrderOrdinal,
            };
            const baseState = {
                ...state,
                history,
                files,
                orchestration,
                executionHistory,
                canvas,
                outbox,
                sessionStats,
                ui,
            };
            const selection = applyVisibleSessionSelection(baseState, nextSessions);
            return {
                ...baseState,
                sessions: selection.sessions,
                ui: selection.ui,
            };
        }
        case "sessions/loaded": {
            const byId = {};
            let anyChanged = false;
            const nowMs = Date.now();
            // Folders first: this case rebuilds byId from the payload, so a
            // session refresh that carries no groups would otherwise delete
            // every folder until the next group fetch — the "flickers in and
            // out" bug. They are re-seeded from their own slice and can only
            // be removed by sessions/groupsLoaded.
            for (const groupRow of (state.sessions.groupRows || [])) {
                byId[groupRow.sessionId] = state.sessions.byId[groupRow.sessionId] || groupRow;
            }
            for (const session of action.sessions) {
                // Stage 2.2: an agent's test bench is never a row (the server leaves it out of its lists too).
                if (isWorkflowTestBench(session)) continue;
                const previous = state.sessions.byId[session.sessionId];
                byId[session.sessionId] = retainSessionWarnings(previous, mergeDefinedSessionFields(previous, session),
                    state.history.bySessionId.get(session.sessionId)?.events, nowMs);
            }
            if (
                state.sessions.activeSessionId
                && state.sessions.byId[state.sessions.activeSessionId]
                && !state.sessions.byId[state.sessions.activeSessionId]?.isGroup
                && !byId[state.sessions.activeSessionId]
            ) {
                byId[state.sessions.activeSessionId] = {
                    ...state.sessions.byId[state.sessions.activeSessionId],
                };
                anyChanged = true;
            }
            // Descendant counts BEFORE row visual status: awaiting_children is
            // derived from activeChildCount, so stamping it after the debounce
            // ran would leave every parent one poll behind its own children.
            const countedById = applyActiveDescendantCounts(byId);
            const rowStatusById = applyRowVisualStatuses(state.sessions.byId, countedById, nowMs);
            for (const [sessionId, session] of Object.entries(rowStatusById)) {
                if (session !== state.sessions.byId[sessionId]) { anyChanged = true; break; }
            }
            // Check if session set changed (added/removed)
            const prevIds = Object.keys(state.sessions.byId);
            const nextIds = Object.keys(rowStatusById);
            if (prevIds.length !== nextIds.length) anyChanged = true;
            if (!anyChanged) {
                for (const id of nextIds) {
                    if (!state.sessions.byId[id]) { anyChanged = true; break; }
                }
            }
            if (!anyChanged && state.sessions.listingSeen === true && !state.sessions.orderProvisional) return state;
            const mergedSessions = Object.values(rowStatusById);
            const hasExistingOrder = Object.keys(state.sessions.orderById || {}).length > 0
                && state.sessions.listingSeen === true
                && !state.sessions.orderProvisional;
            const initialCollapsedIds = collectDefaultCollapsedSessionIds(mergedSessions);
            const previousCollapsedIdsExplicit = Boolean(state.sessions.collapsedIdsExplicit);
            const {
                orderById,
                nextOrderOrdinal,
            } = hasExistingOrder
                ? assignStableSessionOrder(
                    state.sessions.orderById,
                    state.sessions.nextOrderOrdinal,
                    mergedSessions,
                )
                : assignInitialSessionOrder(mergedSessions, state.sessions.pinnedIds);
            const collapsedIds = previousCollapsedIdsExplicit
                ? cloneCollapsedIds(state.sessions.collapsedIds)
                : initialCollapsedIds;
            // A row that ARRIVES while the app is open starts collapsed, even
            // for a user with explicit preferences — a new sub-tree should not
            // spill open on its own.
            //
            // "Arrives" is only meaningful against a baseline. On the FIRST
            // listing after a page load there is none (byId is empty), so
            // every row looked new and this force-collapsed the whole tree
            // over the profile that had just been restored. The save effect
            // then persisted that, and the next load read its own corruption
            // back as the user's preference — a one-way ratchet, which is why
            // one refresh looked fine and the one after it collapsed
            // everything. With no baseline we cannot tell new from
            // pre-existing, so we add nothing and trust the restored state.
            const hadBaseline = state.sessions.listingSeen === true;
            const previousDefaultCollapsedIds = hadBaseline ? collectDefaultCollapsedSessionIds(Object.values(state.sessions.byId)) : null;
            if (previousCollapsedIdsExplicit && hadBaseline) {
                for (const sessionId of initialCollapsedIds) {
                    if (!previousDefaultCollapsedIds.has(sessionId)) {
                        collapsedIds.add(sessionId);
                    }
                }
            }
            // Except under the session the person is looking at: when it gains its FIRST child (a workflow its session just
            // started, a sub-agent), the child shows at once instead of behind "[+1]". Background rows still start
            // collapsed, and a session that already had children keeps whatever the person chose. Same baseline rule as
            // above (no baseline, no change). A session that was already collapsed before this listing stays collapsed:
            // a restored profile can collapse a parent whose children have not loaded yet, and their arrival is not a
            // first child (the reload ratchet; collapse-stickiness "applied BEFORE its children load"). It is kept open as
            // an explicit choice: the defaults, recomputed from scratch on each listing while nothing is explicit, would
            // collapse it again.
            const activeId = state.sessions.activeSessionId;
            let collapsedIdsExplicit = previousCollapsedIdsExplicit;
            if (hadBaseline && activeId && !rowStatusById[activeId]?.isGroup
                && initialCollapsedIds.has(activeId) && !previousDefaultCollapsedIds.has(activeId)
                && !state.sessions.collapsedIds?.has?.(activeId)) {
                collapsedIds.delete(activeId);
                collapsedIdsExplicit = true;
            }
            // Drop pins/selection for sessions that no longer exist; only
            // keep pins on top-level rows (groups and ungrouped top-level
            // sessions). Sessions inside containers lose their pins.
            const survivingPins = prunePinnedIds(state.sessions.pinnedIds, rowStatusById);
            const survivingSelected = normalizeSessionSelection(state.sessions.selectedIds, rowStatusById);
            // Plan 3 (R6): this listing is the whole catalog, so an open Terminated row whose parent it lacks is gone.
            const openTerminatedIds = pruneOpenTerminatedIds(state.sessions.openTerminatedIds, rowStatusById, { listingSeen: true });
            const stableCollapsedIds = stabilizeCollapsedIds(collapsedIds, state.sessions.collapsedIds);
            const flat = buildSessionTree(mergedSessions, stableCollapsedIds, orderById, survivingPins, state.sessions.manualOrder, { openTerminatedIds });
            const nextSessions = {
                ...state.sessions,
                byId: rowStatusById,
                hasWaitingSession: computeHasWaitingSession(rowStatusById),
                goneIds: (state.sessions.goneIds || []).filter((id) => !action.sessions.some((row) => row.sessionId === id)),
                collapsedIds: stableCollapsedIds,
                collapsedIdsExplicit,
                openTerminatedIds,
                listingSeen: true,
                orderProvisional: false,
                pinnedIds: survivingPins,
                selectedIds: survivingSelected,
                selectMode: state.sessions.selectMode && survivingSelected.length > 0,
                flat,
                activeSessionId: state.sessions.activeSessionId,
                orderById,
                nextOrderOrdinal,
            };
            const selection = applyVisibleSessionSelection(state, nextSessions);
            return {
                ...state,
                sessions: selection.sessions,
                ui: selection.ui,
            };
        }

        case "sessions/groupsLoaded": {
            // The ONLY writer of folder rows. A successful fetch is the whole
            // truth: folders it omits are gone, folders it names are kept.
            const groups = Array.isArray(action.groups) ? action.groups : [];
            const byId = { ...state.sessions.byId };
            // A folder the fetch omits is gone — UNLESS a loaded session still
            // claims membership in it. Deleting one that is still referenced
            // was visibly destructive: the titled row was replaced by a
            // generic stand-in ("Group"), and because collapse state is keyed
            // by row id, the pruned entry took the group's COLLAPSED state
            // with it, so the whole group sprang open and dumped its members
            // into the list. One transient empty-but-successful listing did
            // all of that. Keep the row we already have; the stand-in stays
            // the last resort for a folder we have never seen.
            //
            // Judge that against the INCOMING catalog when the refresh sends
            // it: this action lands before sessions/loaded, so state still
            // holds the PREVIOUS membership, and a folder whose last member
            // had just moved out looked claimed by its own stale members and
            // survived its deletion forever.
            const claimSource = Array.isArray(action.sessions)
                ? action.sessions
                : Object.values(state.sessions.byId);
            const claimedByLoadedSessions = new Set(
                claimSource
                    .filter((session) => session && !session.isGroup && session.groupId && !session.parentSessionId)
                    .map((session) => `group:${session.groupId}`),
            );
            const keptRows = [];
            for (const key of Object.keys(byId)) {
                if (!byId[key]?.isGroup) continue;
                if (groups.some((row) => row.sessionId === key)) continue;
                if (claimedByLoadedSessions.has(key)) { keptRows.push(byId[key]); continue; }
                delete byId[key];
            }
            for (const row of groups) {
                byId[row.sessionId] = { ...(byId[row.sessionId] || {}), ...row };
            }
            const survivingPins = prunePinnedIds(state.sessions.pinnedIds, byId);
            const { orderById, nextOrderOrdinal } = assignStableSessionOrder(
                state.sessions.orderById,
                state.sessions.nextOrderOrdinal,
                Object.values(byId),
            );
            // A folder the state has not seen before starts COLLAPSED, exactly
            // as it does on first load — otherwise a folder that round-trips
            // (deleted by one listing, restored by the next) comes back open
            // and spills its members into the list.
            //
            // "Not seen before" needs something to have been seen. On a fresh
            // page load byId is empty, so every folder qualified and this
            // re-collapsed everything the user had left open, on top of the
            // profile that had just been restored. Same baseline rule as
            // sessions/loaded: with nothing to compare against, add nothing.
            //
            // (An earlier attempt keyed this off collapsedIdsExplicit, which
            // fixed the reload but also stopped a genuinely new folder —
            // created while the app is open — from starting collapsed. The
            // baseline test gets both right.)
            const hadGroupBaseline = state.sessions.groupsListingSeen === true;
            const rawNextCollapsedIds = cloneCollapsedIds(state.sessions.collapsedIds);
            for (const row of groups) {
                if (!hadGroupBaseline) continue;
                if (!state.sessions.byId[row.sessionId]) rawNextCollapsedIds.add(row.sessionId);
            }
            const nextCollapsedIds = stabilizeCollapsedIds(rawNextCollapsedIds, state.sessions.collapsedIds);
            const nextSessions = {
                ...state.sessions,
                // sessions/loaded re-seeds folders from this slice, so a kept
                // row has to live here too or the next session refresh drops it.
                groupRows: [...groups, ...keptRows],
                byId,
                hasWaitingSession: computeHasWaitingSession(byId),
                pinnedIds: survivingPins,
                orderById,
                nextOrderOrdinal,
                collapsedIds: nextCollapsedIds,
                groupsListingSeen: true,
                flat: buildSessionTree(Object.values(byId), nextCollapsedIds, orderById, survivingPins, state.sessions.manualOrder, terminatedTreeOptions(state.sessions)),
            };
            const groupSelection = applyVisibleSessionSelection(state, nextSessions);
            return { ...state, sessions: groupSelection.sessions, ui: groupSelection.ui };
        }
        case "sessions/merged": {
            if (!action.session?.sessionId) return state;
            const previousSession = state.sessions.byId[action.session.sessionId];
            const mergedSession = retainSessionWarnings(previousSession, mergeDefinedSessionFields(previousSession, action.session),
                state.history.bySessionId.get(action.session.sessionId)?.events);
            // Stage 2.2: an agent's test bench is never a row.
            if (isWorkflowTestBench(mergedSession)) return state;
            // A single session going running/idle changes its ANCESTORS' counts
            // and therefore their visual status, so both passes run over the
            // whole map rather than the one row. buildSessionTree below is
            // already an O(n) pass over the same map, so this adds no new
            // complexity class.
            const byId = applyRowVisualStatuses(
                state.sessions.byId,
                applyActiveDescendantCounts({
                    ...state.sessions.byId,
                    [action.session.sessionId]: mergedSession,
                }),
                Date.now(),
            );
            let anyRowChanged = false;
            for (const [sessionId, session] of Object.entries(byId)) {
                if (session !== state.sessions.byId[sessionId]) { anyRowChanged = true; break; }
            }
            if (!anyRowChanged) return state;
            const survivingPins = prunePinnedIds(state.sessions.pinnedIds, byId);
            const survivingSelection = normalizeSessionSelection(state.sessions.selectedIds, byId);
            const {
                orderById,
                nextOrderOrdinal,
            } = assignStableSessionOrder(
                state.sessions.orderById,
                state.sessions.nextOrderOrdinal,
                Object.values(byId),
            );
            const nextSessions = {
                ...state.sessions,
                byId,
                hasWaitingSession: computeHasWaitingSession(byId),
                pinnedIds: survivingPins,
                selectedIds: survivingSelection,
                selectMode: state.sessions.selectMode && survivingSelection.length > 0,
                flat: buildSessionTree(Object.values(byId), state.sessions.collapsedIds, orderById, survivingPins, state.sessions.manualOrder, terminatedTreeOptions(state.sessions)),
                activeSessionId: state.sessions.activeSessionId,
                orderById,
                nextOrderOrdinal,
            };
            const selection = applyVisibleSessionSelection(state, nextSessions);
            return {
                ...state,
                sessions: selection.sessions,
                ui: selection.ui,
            };
        }

        case "sessions/sortMode":
            return { ...state, sessions: { ...state.sessions, sortMode: normalizeSessionSortMode(action.mode) } };
        case "sessions/refreshSort":
            return { ...state, sessions: { ...state.sessions } };
        case "sessions/used":
            if (!action.sessionId) return state;
            return { ...state, sessions: { ...state.sessions, usedAt: { ...state.sessions.usedAt, [action.sessionId]: action.at || Date.now() } } };
        case "sessions/selected": {
            if (isTerminatedRowId(action.sessionId)) {
                // Plan 3 (R4, R11): the keyboard selection on a Terminated row. It is not a session: the active session,
                // its chat, drafts, usage and the deep-link latch stay; the list highlights the row.
                if (state.sessions.selectedTerminatedRowId === action.sessionId && !state.sessions.listDeselected) return state;
                return { ...state, sessions: { ...state.sessions, selectedTerminatedRowId: action.sessionId, listDeselected: false } };
            }
            state = { ...state, sessions: { ...state.sessions, listDeselected: false, localSelectionMade: true, usedAt: action.sessionId ? { ...state.sessions.usedAt, [action.sessionId]: Date.now() } : state.sessions.usedAt } };
            // Per-session chat scroll memory: stash both the outgoing offset
            // and whether it follows the bottom. A paused reading position
            // stays paused as new messages arrive and across session switches.
            const previousActiveId = state.sessions.activeSessionId;
            const savedChatScroll = { ...(state.ui.chatScrollBySession || {}) };
            const savedChatFollowBottom = { ...(state.ui.chatFollowBottomBySession || {}) };
            if (previousActiveId && previousActiveId !== action.sessionId) {
                savedChatScroll[previousActiveId] = Number(state.ui.scroll?.chat) || 0;
                savedChatFollowBottom[previousActiveId] = state.ui.followBottom?.chat !== false;
            }
            // Per-session prompt drafts: a half-written message belongs to the
            // session it was written in. Stash the outgoing draft (text +
            // staged attachments) and restore the incoming one, exactly like
            // the chat-scroll memory above. Exception: while editing a pending
            // outbox message the composer text lives in that outbox item, not
            // in a draft — leave the item alone, drop the edit latch, and give
            // the incoming session its own draft back.
            const switchingSession = previousActiveId !== action.sessionId;
            const savedDrafts = { ...(state.ui.promptDraftBySession || {}) };
            let nextPrompt = state.ui.prompt;
            let nextPromptCursor = state.ui.promptCursor;
            let nextPromptAttachments = state.ui.promptAttachments;
            let nextPromptEdit = state.ui.promptEdit ?? null;
            if (switchingSession) {
                const editingPending = Boolean(state.ui.promptEdit);
                if (!editingPending && previousActiveId) {
                    const outgoing = {
                        prompt: String(state.ui.prompt || ""),
                        promptCursor: state.ui.promptCursor,
                        attachments: Array.isArray(state.ui.promptAttachments) ? state.ui.promptAttachments : [],
                    };
                    if (outgoing.prompt || outgoing.attachments.length > 0) {
                        savedDrafts[previousActiveId] = outgoing;
                    } else {
                        delete savedDrafts[previousActiveId];
                    }
                }
                const incoming = action.sessionId ? savedDrafts[action.sessionId] : null;
                delete savedDrafts[action.sessionId];
                nextPrompt = incoming?.prompt || "";
                nextPromptCursor = clampPromptCursor(nextPrompt, incoming?.promptCursor, nextPrompt.length);
                nextPromptAttachments = Array.isArray(incoming?.attachments) ? incoming.attachments : [];
                nextPromptEdit = null;
            }
            // Manual navigation to a different session releases the deep-link
            // latch and its transient filter exception.
            const releasesNavigationLatch = Boolean(
                state.sessions.navigationIntent
                && state.sessions.navigationIntent.sessionId !== (action.workflowRowId ?? action.sessionId),
            );
            // Workflow Simplified (S4): the Workflow row chosen, and the session's Workflow tab on it.
            const workflowRowId = typeof action.workflowRowId === "string" && action.workflowRowId ? action.workflowRowId : null;
            const workflowTabs = workflowRowId && action.sessionId
                ? { ...(state.ui.workflowTabs || {}), [action.sessionId]: { ...withoutChosenVersion(state.ui.workflowTabs?.[action.sessionId]), view: "workflows",
                    workflowId: workflowRowId,
                    definition: workflowDefinitionName(state.sessions.byId?.[workflowRowId], state.ui.workflowViews?.[workflowRowId]) } }
                : state.ui.workflowTabs;
            return {
                ...state,
                // Plan 3 (R7 a): the chosen session (or its Workflow row) is shown, with the Terminated rows that hold it open,
                // also when it was already the selection and the person had closed one of them.
                sessions: revealSessionInList({
                    ...state.sessions,
                    activeSessionId: action.sessionId,
                    selectionRevision: (Number(state.sessions.selectionRevision) || 0) + (switchingSession ? 1 : 0),
                    workflowRowId,
                    selectedTerminatedRowId: null,
                    ...(releasesNavigationLatch
                        ? { navigationIntent: null, filterExceptionId: null, ownerFilterAutoAdmitted: null }
                        : {}),
                }, workflowRowId || action.sessionId, { terminated: { force: true } }),
                ui: {
                    ...state.ui,
                    workflowTabs,
                    chatScrollBySession: savedChatScroll,
                    chatFollowBottomBySession: savedChatFollowBottom,
                    promptDraftBySession: savedDrafts,
                    prompt: nextPrompt,
                    promptCursor: nextPromptCursor,
                    promptRows: getPromptInputRows(nextPrompt),
                    promptAttachments: nextPromptAttachments,
                    promptEdit: nextPromptEdit,
                    // Status notices are per-moment, usually per-session (send
                    // refusals, access hints) — a stale one must not follow the
                    // user to the next session.
                    statusText: previousActiveId !== action.sessionId
                        ? String(state.ui.promptStatusBySession?.[action.sessionId] || "")
                        : state.ui.statusText,
                    scroll: {
                        ...state.ui.scroll,
                        chat: Number(savedChatScroll[action.sessionId]) || 0,
                        inspector: 0,
                        activity: 0,
                    },
                    followBottom: {
                        ...(state.ui.followBottom || {}),
                        chat: savedChatFollowBottom[action.sessionId] !== false,
                        inspector: true,
                        activity: true,
                    },
                },
            };
        }

        case "ui/revealCreatedSession":
            return {
                ...state,
                files: { ...state.files, fullscreen: false, paneOpen: false },
                ui: { ...state.ui, revealedCreatedSessionId: action.sessionId, fullscreenPane: null },
            };

        case "ui/fullscreenPane": {
            const fullscreenPane = normalizeFullscreenPane(action.fullscreenPane);
            return {
                ...state,
                files: fullscreenPane
                    ? {
                        ...state.files,
                        fullscreen: false,
                    }
                    : state.files,
                ui: {
                    ...state.ui,
                    fullscreenPane,
                    focusRegion: fullscreenPane || state.ui.focusRegion,
                },
            };
        }

        case "sessions/collapse": {
            // A Terminated row's open state is not a collapse flag (R4): it closes the row instead.
            if (isTerminatedRowId(action.sessionId)) {
                return baseReducer(state, { type: "sessions/terminatedClose", parentSessionId: terminatedRowParentId(action.sessionId) });
            }
            const collapsedIds = cloneCollapsedIds(state.sessions.collapsedIds);
            collapsedIds.add(action.sessionId);
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    collapsedIds,
                    collapsedIdsExplicit: true,
                    flat: buildSessionTree(Object.values(state.sessions.byId), collapsedIds, state.sessions.orderById, state.sessions.pinnedIds, state.sessions.manualOrder, terminatedTreeOptions(state.sessions)),
                },
            };
        }

        case "sessions/expand": {
            if (isTerminatedRowId(action.sessionId)) {
                return baseReducer(state, { type: "sessions/terminatedOpen", parentSessionId: terminatedRowParentId(action.sessionId) });
            }
            const collapsedIds = cloneCollapsedIds(state.sessions.collapsedIds);
            collapsedIds.delete(action.sessionId);
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    collapsedIds,
                    collapsedIdsExplicit: true,
                    flat: buildSessionTree(Object.values(state.sessions.byId), collapsedIds, state.sessions.orderById, state.sessions.pinnedIds, state.sessions.manualOrder, terminatedTreeOptions(state.sessions)),
                },
            };
        }

        // Plan 3 (R6): open or close the Terminated row of one parent session. Every Terminated row starts closed; only
        // these actions (and R7's reveal of the selected session) open one. The set persists as openTerminatedSessionIds.
        case "sessions/terminatedOpen":
        case "sessions/terminatedClose": {
            const parentSessionId = String(action.parentSessionId ?? "").trim();
            if (!parentSessionId || isVirtualSessionRowId(parentSessionId)) return state;
            const open = action.type === "sessions/terminatedOpen";
            // Only a listed session has a Terminated row to open; a stale row of a gone parent cannot add it back.
            if (open && !state.sessions.byId?.[parentSessionId]) return state;
            const current = state.sessions.openTerminatedIds instanceof Set ? state.sessions.openTerminatedIds : new Set();
            if (current.has(parentSessionId) === open) return state;
            const openTerminatedIds = new Set(current);
            if (open) openTerminatedIds.add(parentSessionId);
            else openTerminatedIds.delete(parentSessionId);
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    openTerminatedIds,
                    flat: buildSessionTree(Object.values(state.sessions.byId), state.sessions.collapsedIds, state.sessions.orderById, state.sessions.pinnedIds, state.sessions.manualOrder, { openTerminatedIds }),
                },
            };
        }

        case "sessions/pinToggle": {
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            const session = state.sessions.byId[sessionId];
            // Pinning is a TOP-LEVEL-only concept. Groups and ungrouped
            // top-level sessions can be pinned; contained sessions cannot.
            if (!isPinnableSession(session)) return state;
            const current = clonePinnedIds(state.sessions.pinnedIds);
            const existingIndex = current.indexOf(sessionId);
            const nextPinned = existingIndex >= 0
                ? current.filter((id) => id !== sessionId)
                : [...current, sessionId];
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    pinnedIds: nextPinned,
                    flat: buildSessionTree(Object.values(state.sessions.byId), state.sessions.collapsedIds, state.sessions.orderById, nextPinned, state.sessions.manualOrder, terminatedTreeOptions(state.sessions)),
                },
            };
        }

        // Drop `sessionId` immediately before `beforeSessionId` in the user's
        // explicit order (beforeSessionId null ⇒ last among its siblings).
        //
        // The stored list spans every level; ordering only ever compares
        // siblings, so writing a global list is safe and keeps one array to
        // persist. The reducer is deliberately permissive about ids it does
        // not recognise — the desktop is the only writer, but a phone or host
        // may hold a narrower slice of the fleet, and dropping unknown ids
        // here would let the smaller surface erase the larger one's placements.
        case "sessions/reorder": {
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            const session = state.sessions.byId[sessionId];
            // The tree ignores placements for immovable rows; refusing here
            // too keeps the stored list free of entries that can never apply.
            if (!isManuallyOrderableSession(session)) return state;

            const beforeId = action.beforeSessionId == null
                ? null
                : String(action.beforeSessionId).trim() || null;
            if (beforeId === sessionId) return state;

            // Seed from the CURRENT rendered order so a first drag preserves
            // what the user is looking at. Without this, moving one row would
            // leave every other row unplaced and re-sorted underneath it.
            const seed = Array.isArray(state.sessions.manualOrder) && state.sessions.manualOrder.length > 0
                ? state.sessions.manualOrder
                : (state.sessions.flat || [])
                    .map((entry) => entry.sessionId)
                    .filter((id) => isManuallyOrderableSession(state.sessions.byId[id]));

            const without = seed.filter((id) => id !== sessionId);
            const insertAt = beforeId ? without.indexOf(beforeId) : -1;
            const nextManualOrder = insertAt >= 0
                ? [...without.slice(0, insertAt), sessionId, ...without.slice(insertAt)]
                : [...without, sessionId];

            const unchanged = nextManualOrder.length === (state.sessions.manualOrder || []).length
                && nextManualOrder.every((id, index) => id === state.sessions.manualOrder[index]);
            if (unchanged) return state;

            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    manualOrder: nextManualOrder,
                    flat: buildSessionTree(
                        Object.values(state.sessions.byId),
                        state.sessions.collapsedIds,
                        state.sessions.orderById,
                        state.sessions.pinnedIds,
                        nextManualOrder,
                        terminatedTreeOptions(state.sessions),
                    ),
                },
            };
        }

        case "sessions/selectMode": {
            const enabled = Boolean(action.enabled);
            if (enabled === Boolean(state.sessions.selectMode)
                && (enabled || state.sessions.selectedIds.length === 0)) {
                return state;
            }
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    selectMode: enabled,
                    selectedIds: enabled ? state.sessions.selectedIds : [],
                },
            };
        }

        case "sessions/selectToggle": {
            const sessionId = String(action.sessionId || "").trim();
            const session = sessionId ? state.sessions.byId[sessionId] : null;
            if (!session) return state;
            // System sessions (PilotSwarm, Sweeper, Resource Manager, etc.)
            // and synthetic group rows use dedicated action paths.
            if (session.isSystem || session.isGroup) return state;
            const current = cloneSelectedIds(state.sessions.selectedIds);
            const existingIndex = current.indexOf(sessionId);
            const nextSelected = existingIndex >= 0
                ? current.filter((id) => id !== sessionId)
                : normalizeSessionSelection([...current, sessionId], state.sessions.byId);
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    selectedIds: nextSelected,
                    selectMode: nextSelected.length > 0 ? true : state.sessions.selectMode,
                },
            };
        }

        case "sessions/selectSet": {
            const ids = Array.isArray(action.sessionIds) ? action.sessionIds : [];
            // System sessions and group rows are not selectable for bulk operations.
            const eligible = pruneIdList(ids, state.sessions.byId)
                .filter((id) => !state.sessions.byId[id]?.isSystem && !state.sessions.byId[id]?.isGroup);
            const next = normalizeSessionSelection(eligible, state.sessions.byId, action.preferredSessionId);
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    selectedIds: next,
                    selectMode: next.length > 0 ? true : state.sessions.selectMode,
                },
            };
        }

        // Re-arm the list highlight WITHOUT re-running session selection. A
        // plain click on the still-active row after an empty-space deselect
        // cannot go through loadSession (it short-circuits on the active id),
        // so without this the row could never be selected again.
        // It also takes the highlight back from a Terminated row the keyboard was on (R11).
        // Plan 3 (R7 a): bringing the highlight back to that row (a click, or the keyboard back from a Terminated row) is a
        // choice of it, so the Terminated rows that hold it open, as on sessions/selected. Only the list changes: the chat,
        // its scroll and the draft stay, and nothing loads.
        case "sessions/listReselect": {
            if (!state.sessions.listDeselected && !state.sessions.selectedTerminatedRowId) return state;
            const sessions = { ...state.sessions, listDeselected: false, selectedTerminatedRowId: null };
            return { ...state, sessions: revealSessionInList(sessions, listSelectionCandidateId(sessions), { terminated: { force: true } }) };
        }

        case "sessions/listDeselect": {
            // Purely a list affordance: activeSessionId is untouched so the
            // chat, inspector and activity panes carry on unchanged.
            // No row stays selected, a Terminated row the keyboard was on included (R11).
            return {
                ...state,
                sessions: { ...state.sessions, listDeselected: true, selectedIds: [], selectMode: false, selectedTerminatedRowId: null },
            };
        }
        case "sessions/selectClear": {
            if (state.sessions.selectedIds.length === 0 && !state.sessions.selectMode) return state;
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    selectedIds: [],
                    selectMode: false,
                },
            };
        }

        case "history/loadState": {
            // A gone-session response may already have evicted this entry.
            if (!state.sessions.byId[action.sessionId]) return state;
            const bySessionId = cloneHistoryMap(state.history.bySessionId);
            bySessionId.set(action.sessionId, {
                ...bySessionId.get(action.sessionId),
                loadState: action.loadState,
            });
            return { ...state, history: { ...state.history, bySessionId } };
        }

        case "history/set": {
            const previousHistory = state.history.bySessionId.get(action.sessionId) || null;
            const previousChat = previousHistory?.chat || [];
            const loadedEventLimit = Math.max(
                DEFAULT_HISTORY_EVENT_LIMIT,
                Number(action.history?.loadedEventLimit ?? previousHistory?.loadedEventLimit ?? DEFAULT_HISTORY_EVENT_LIMIT) || DEFAULT_HISTORY_EVENT_LIMIT,
            );
            const nextChat = clampHistoryItems(dedupeChatMessages(action.history?.chat || []), loadedEventLimit);
            const previousLastChatId = previousChat[previousChat.length - 1]?.id || null;
            const nextLastChatId = nextChat[nextChat.length - 1]?.id || null;
            const activeChatUpdated = action.sessionId === state.sessions.activeSessionId
                && nextLastChatId !== previousLastChatId;
            const nextHistory = cloneHistoryMap(state.history.bySessionId);
            nextHistory.set(action.sessionId, {
                ...(action.history || {}),
                chat: nextChat,
                activity: clampHistoryItems(action.history?.activity || [], loadedEventLimit),
                events: clampHistoryItems(action.history?.events || [], loadedEventLimit),
                loadedEventLimit,
            });
            return {
                ...state,
                history: {
                    ...state.history,
                    bySessionId: nextHistory,
                },
                ui: activeChatUpdated && state.ui.followBottom?.chat !== false
                    ? {
                        ...state.ui,
                        scroll: {
                            ...state.ui.scroll,
                            chat: 0,
                        },
                    }
                    : state.ui,
            };
        }

        case "history/evict": {
            const ids = Array.isArray(action.sessionIds) ? action.sessionIds : [];
            if (ids.length === 0) return state;
            const nextHistory = cloneHistoryMap(state.history.bySessionId);
            for (const id of ids) nextHistory.delete(id);
            const nextOutbox = cloneOutboxBySessionId(state.outbox?.bySessionId);
            for (const id of ids) delete nextOutbox[id];
            const nextChatScroll = { ...(state.ui.chatScrollBySession || {}) };
            for (const id of ids) delete nextChatScroll[id];
            const nextChatFollowBottom = { ...(state.ui.chatFollowBottomBySession || {}) };
            for (const id of ids) delete nextChatFollowBottom[id];
            const nextChatAnchors = { ...(state.ui.chatScrollAnchorBySession || {}) };
            for (const id of ids) delete nextChatAnchors[id];
            const nextDrafts = { ...(state.ui.promptDraftBySession || {}) };
            const nextStatuses = { ...(state.ui.promptStatusBySession || {}) };
            for (const id of ids) {
                delete nextDrafts[id];
                delete nextStatuses[id];
            }
            const evictsActive = ids.includes(state.sessions.activeSessionId);
            return {
                ...state,
                history: {
                    ...state.history,
                    bySessionId: nextHistory,
                },
                outbox: {
                    ...state.outbox,
                    bySessionId: nextOutbox,
                },
                ui: {
                    ...state.ui,
                    chatScrollBySession: nextChatScroll,
                    chatFollowBottomBySession: nextChatFollowBottom,
                    chatScrollAnchorBySession: nextChatAnchors,
                    promptDraftBySession: nextDrafts,
                    promptStatusBySession: nextStatuses,
                    // This is memory-pressure eviction, not terminal session
                    // removal. Keep live upload gates until their owner ends
                    // them; sessions/gone remains the terminal cleanup path.
                    promptUploads: state.ui.promptUploads,
                    promptEdit: ids.includes(state.ui.promptEdit?.sessionId) ? null : state.ui.promptEdit,
                    statusText: evictsActive ? "" : state.ui.statusText,
                },
            };
        }

        case "turnControl/steering": {
            const enabled = action.enabled === true;
            if ((state.turnControl?.steeringEnabled === true) === enabled) return state;
            return { ...state, turnControl: { ...(state.turnControl || { bySessionId: {} }), steeringEnabled: enabled } };
        }

        // patch keys: steer, stop (request or null), notice (or null).
        case "turnControl/session": {
            const sessionId = action.sessionId;
            if (!sessionId || !action.patch) return state;
            const bySessionId = { ...(state.turnControl?.bySessionId || {}) };
            const next = { ...(bySessionId[sessionId] || {}), ...action.patch };
            for (const key of Object.keys(next)) if (next[key] == null) delete next[key];
            if (Object.keys(next).length === 0) delete bySessionId[sessionId];
            else bySessionId[sessionId] = next;
            return { ...state, turnControl: { steeringEnabled: state.turnControl?.steeringEnabled === true, bySessionId } };
        }

        case "outbox/setSessionItems": {
            const sessionId = action.sessionId;
            if (!sessionId) return state;
            const items = Array.isArray(action.items) ? action.items.filter(Boolean) : [];
            const nextOutbox = cloneOutboxBySessionId(state.outbox?.bySessionId);
            if (items.length === 0) {
                delete nextOutbox[sessionId];
            } else {
                nextOutbox[sessionId] = items;
            }
            return {
                ...state,
                outbox: {
                    ...state.outbox,
                    bySessionId: nextOutbox,
                },
            };
        }

        case "orchestration/statsLoading": {
            const bySessionId = cloneOrchestrationBySessionId(state.orchestration.bySessionId);
            bySessionId[action.sessionId] = {
                ...(bySessionId[action.sessionId] || {}),
                loading: true,
                error: null,
            };
            return {
                ...state,
                orchestration: {
                    ...state.orchestration,
                    bySessionId,
                },
            };
        }

        case "orchestration/statsLoaded": {
            const bySessionId = cloneOrchestrationBySessionId(state.orchestration.bySessionId);
            bySessionId[action.sessionId] = {
                loading: false,
                error: null,
                fetchedAt: action.fetchedAt || Date.now(),
                stats: action.stats || null,
            };
            return {
                ...state,
                orchestration: {
                    ...state.orchestration,
                    bySessionId,
                },
            };
        }

        case "orchestration/statsError": {
            const bySessionId = cloneOrchestrationBySessionId(state.orchestration.bySessionId);
            bySessionId[action.sessionId] = {
                ...(bySessionId[action.sessionId] || {}),
                loading: false,
                error: action.error || "Failed to load orchestration stats",
                fetchedAt: action.fetchedAt || Date.now(),
            };
            return {
                ...state,
                orchestration: {
                    ...state.orchestration,
                    bySessionId,
                },
            };
        }

        case "orchestration/evict": {
            const ids = Array.isArray(action.sessionIds) ? action.sessionIds : [];
            if (ids.length === 0) return state;
            const bySessionId = cloneOrchestrationBySessionId(state.orchestration.bySessionId);
            for (const id of ids) delete bySessionId[id];
            return {
                ...state,
                orchestration: {
                    ...state.orchestration,
                    bySessionId,
                },
            };
        }

        case "executionHistory/loading": {
            const bySessionId = { ...(state.executionHistory?.bySessionId || {}) };
            bySessionId[action.sessionId] = {
                ...(bySessionId[action.sessionId] || {}),
                loading: true,
                error: null,
            };
            return {
                ...state,
                executionHistory: { ...state.executionHistory, bySessionId },
            };
        }

        case "executionHistory/loaded": {
            const bySessionId = { ...(state.executionHistory?.bySessionId || {}) };
            const rawEvents = action.events || [];
            const MAX_EXECUTION_HISTORY_EVENTS = 1000;
            const clampedEvents = rawEvents.length > MAX_EXECUTION_HISTORY_EVENTS
                ? rawEvents.slice(-MAX_EXECUTION_HISTORY_EVENTS)
                : rawEvents;
            bySessionId[action.sessionId] = {
                loading: false,
                error: null,
                fetchedAt: action.fetchedAt || Date.now(),
                events: clampedEvents,
            };
            return {
                ...state,
                executionHistory: { ...state.executionHistory, bySessionId },
            };
        }

        case "executionHistory/evict": {
            const ids = Array.isArray(action.sessionIds) ? action.sessionIds : [];
            if (ids.length === 0) return state;
            const bySessionId = { ...(state.executionHistory?.bySessionId || {}) };
            for (const id of ids) delete bySessionId[id];
            return {
                ...state,
                executionHistory: { ...state.executionHistory, bySessionId },
            };
        }

        case "executionHistory/error": {
            const bySessionId = { ...(state.executionHistory?.bySessionId || {}) };
            bySessionId[action.sessionId] = {
                ...(bySessionId[action.sessionId] || {}),
                loading: false,
                error: action.error || "Failed to load execution history",
                fetchedAt: action.fetchedAt || Date.now(),
            };
            return {
                ...state,
                executionHistory: { ...state.executionHistory, bySessionId },
            };
        }

        case "executionHistory/format": {
            return {
                ...state,
                executionHistory: {
                    ...state.executionHistory,
                    format: action.format || "pretty",
                },
            };
        }

        // ── Session Stats ────────────────────────────────────

        case "sessionStats/loading": {
            const bySessionId = { ...(state.sessionStats?.bySessionId || {}) };
            bySessionId[action.sessionId] = {
                ...(bySessionId[action.sessionId] || {}),
                loading: true,
            };
            return {
                ...state,
                sessionStats: { ...state.sessionStats, bySessionId },
            };
        }

        case "sessionStats/loaded": {
            const bySessionId = { ...(state.sessionStats?.bySessionId || {}) };
            bySessionId[action.sessionId] = {
                loading: false,
                fetchedAt: Date.now(),
                summary: action.summary || null,
                tokensByModel: Array.isArray(action.tokensByModel) ? action.tokensByModel : [],
                treeStats: action.treeStats || null,
                skillUsage: action.skillUsage || null,
                treeSkillUsage: action.treeSkillUsage || null,
                factsStats: action.factsStats || null,
                treeFactsStats: action.treeFactsStats || null,
                // Session workspaces: getSessionWorkspace's view, or null when unknown.
                workspace: action.workspace || null,
            };
            return {
                ...state,
                sessionStats: { ...state.sessionStats, bySessionId },
            };
        }

        case "fleetStats/loading": {
            return {
                ...state,
                fleetStats: {
                    ...state.fleetStats,
                    loading: true,
                },
            };
        }

        case "fleetStats/loaded": {
            return {
                ...state,
                fleetStats: {
                    loading: false,
                    data: action.data || null,
                    userStats: action.userStats || null,
                    skillUsage: action.skillUsage || null,
                    retrievalUsage: action.retrievalUsage || null,
                    sharedFactsStats: action.sharedFactsStats || null,
                    factsTombstoneStats: action.factsTombstoneStats || null,
                    fetchedAt: Date.now(),
                },
            };
        }

        case "admin/visibility": {
            const visible = Boolean(action.visible);
            if (state.admin.visible === visible && !(visible && state.ui.budgetOpen)) return state;
            return {
                ...state,
                // The admin console and the Providers & Budgets surface take
                // the SAME slot — the workspace under the header. Opening the
                // console therefore has to put the budget away, or the console
                // button reads active while the budget is still what is on
                // screen and the click looks dead. `ui/budgetOpen` closes the
                // console; this is the other direction.
                ui: visible && state.ui.budgetOpen ? { ...state.ui, budgetOpen: false } : state.ui,
                admin: {
                    ...state.admin,
                    visible,
                    // Closing the console resets any in-progress edit so the
                    // next open starts on the read-only view, not on a stale
                    // draft.
                    ghcpKey: visible
                        ? state.admin.ghcpKey
                        : { editing: false, draft: "", saving: false, error: null, lastSavedAt: state.admin.ghcpKey.lastSavedAt },
                    modelProviders: visible
                        ? state.admin.modelProviders
                        : {
                            ...state.admin.modelProviders,
                            create: {
                                ...state.admin.modelProviders.create,
                                editing: false,
                                draft: "",
                                cursorIndex: 0,
                                saving: false,
                                error: null,
                            },
                        },
                },
            };
        }
        case "admin/profile/loading": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    loading: true,
                    loadError: null,
                },
            };
        }
        case "admin/profile/loaded": {
            return {
                ...state,
                motd: motdForIdentity(state, state.auth, action.profile),
                admin: {
                    ...state.admin,
                    loading: false,
                    loadError: null,
                    profile: action.profile || null,
                    features: featurePrincipalKey(state.admin.profile) !== featurePrincipalKey(action.profile)
                        || Boolean(state.admin.profile?.isAdmin) !== Boolean(action.profile?.isAdmin)
                        ? clearFeatureIdentity(state.admin.features) : state.admin.features,
                    motds: featurePrincipalKey(state.admin.profile) !== featurePrincipalKey(action.profile)
                        || Boolean(state.admin.profile?.isAdmin) !== Boolean(action.profile?.isAdmin)
                        ? createMotdAdminState() : state.admin.motds,
                    ghcpKey: {
                        ...state.admin.ghcpKey,
                        // A successful load doesn't clobber an in-progress
                        // edit; the user may be in the middle of typing.
                        error: state.admin.ghcpKey.editing ? state.admin.ghcpKey.error : null,
                    },
                },
            };
        }
        case "admin/profile/loadFailed": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    loading: false,
                    loadError: action.error ? String(action.error) : "Failed to load profile",
                },
            };
        }
        case "admin/ghcpKey/beginEdit": {
            const draft = typeof action.draft === "string" ? action.draft : "";
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        editing: true,
                        draft,
                        cursorIndex: draft.length,
                        saving: false,
                        error: null,
                        lastSavedAt: state.admin.ghcpKey.lastSavedAt,
                        storeAsSystem: Boolean(state.admin.ghcpKey.storeAsSystem),
                    },
                },
            };
        }
        case "admin/ghcpKey/setDraft": {
            if (!state.admin.ghcpKey.editing) return state;
            const draft = typeof action.draft === "string" ? action.draft : "";
            const cursorRaw = Number.isFinite(action.cursorIndex) ? Number(action.cursorIndex) : draft.length;
            const cursorIndex = Math.max(0, Math.min(cursorRaw, draft.length));
            if (draft === state.admin.ghcpKey.draft && cursorIndex === state.admin.ghcpKey.cursorIndex) return state;
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        ...state.admin.ghcpKey,
                        draft,
                        cursorIndex,
                        error: null,
                    },
                },
            };
        }
        case "admin/ghcpKey/cancelEdit": {
            if (!state.admin.ghcpKey.editing && !state.admin.ghcpKey.draft) return state;
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        editing: false,
                        draft: "",
                        cursorIndex: 0,
                        saving: false,
                        error: null,
                        lastSavedAt: state.admin.ghcpKey.lastSavedAt,
                        storeAsSystem: Boolean(state.admin.ghcpKey.storeAsSystem),
                    },
                },
            };
        }
        case "admin/ghcpKey/saving": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        ...state.admin.ghcpKey,
                        saving: true,
                        error: null,
                    },
                },
            };
        }
        case "admin/ghcpKey/saveFailed": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        ...state.admin.ghcpKey,
                        saving: false,
                        error: action.error ? String(action.error) : "Failed to save key",
                    },
                },
            };
        }
        case "admin/ghcpKey/saved": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    profile: action.profile || state.admin.profile,
                    ghcpKey: {
                        editing: false,
                        draft: "",
                        cursorIndex: 0,
                        saving: false,
                        error: null,
                        lastSavedAt: Date.now(),
                        storeAsSystem: Boolean(state.admin.ghcpKey.storeAsSystem),
                    },
                },
            };
        }
        case "admin/ghcpKey/setSystemTarget": {
            const storeAsSystem = Boolean(action.value);
            if (Boolean(state.admin.ghcpKey.storeAsSystem) === storeAsSystem) return state;
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        ...state.admin.ghcpKey,
                        storeAsSystem,
                        error: null,
                    },
                },
            };
        }
        case "admin/systemGhcpKey/loading": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    systemGhcpKey: {
                        ...state.admin.systemGhcpKey,
                        loading: true,
                        error: null,
                    },
                },
            };
        }
        case "admin/systemGhcpKey/loaded": {
            const status = action.status || {};
            return {
                ...state,
                admin: {
                    ...state.admin,
                    systemGhcpKey: {
                        supported: true,
                        loading: false,
                        configured: Boolean(status.configured),
                        changedBy: status.changedBy || null,
                        changedAt: status.changedAt || null,
                        error: null,
                    },
                },
            };
        }
        case "admin/systemGhcpKey/loadFailed": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    systemGhcpKey: {
                        ...state.admin.systemGhcpKey,
                        loading: false,
                        error: action.error ? String(action.error) : "Failed to load System key status",
                    },
                },
            };
        }
        case "admin/modelProviders/loading": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...withoutProviderNotice(state.admin.modelProviders),
                        loading: true,
                        error: null,
                    },
                },
            };
        }
        case "admin/modelProviders/loaded": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        loading: false,
                        error: null,
                        providers: Array.isArray(action.providers) ? action.providers : [],
                        models: Array.isArray(action.models) ? action.models : [],
                        decisionModels: Array.isArray(action.decisionModels) ? action.decisionModels : [],
                        defaults: action.defaults || null,
                        fetchedAt: Date.now(),
                    },
                },
            };
        }
        case "admin/modelProviders/loadFailed": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        loading: false,
                        error: action.error ? String(action.error) : "Failed to load model providers",
                    },
                },
            };
        }
        case "admin/modelProviders/mutationPending": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        mutation: { pending: action.pending || "change", error: null },
                    },
                },
            };
        }
        case "admin/modelProviders/mutationDone": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        mutation: { pending: null, error: null },
                    },
                },
            };
        }
        case "admin/modelProviders/mutationFailed": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        mutation: {
                            pending: null,
                            error: action.error ? String(action.error) : "The provider change failed",
                        },
                    },
                },
            };
        }
        /**
         * What a finished change did, said once under the pane's heading (a
         * provider delete: sessions moved). A reload or the other page drops it.
         */
        case "admin/modelProviders/notice": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        mutation: {
                            ...(state.admin.modelProviders?.mutation || { pending: null, error: null }),
                            notice: action.notice ? String(action.notice) : null,
                        },
                    },
                },
            };
        }
        /**
         * Put the banner down.
         *
         * A failed mutation writes mutation.error, which the Model Providers
         * pane renders as a red band. Nothing cleared it except the NEXT
         * mutation, so cancelling a failed sheet left the band sitting there
         * over an unchanged list, and it survived until something else
         * succeeded. The sheet that raised it owns it; when that sheet goes,
         * so does this.
         */
        case "admin/modelProviders/mutationDismissed": {
            if (!state.admin?.modelProviders?.mutation?.error) return state;
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        mutation: { ...state.admin.modelProviders.mutation, error: null },
                    },
                },
            };
        }
        case "admin/modelProviders/select": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        selection: {
                            focus: action.focus === "agents" ? "agents" : "providers",
                            providerName: action.providerName ?? state.admin.modelProviders.selection?.providerName ?? null,
                            agentId: action.agentId ?? state.admin.modelProviders.selection?.agentId ?? null,
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/page": {
            const page = action.page === "shared" ? "shared" : "mine";
            if (page === state.admin.modelProviders.page) return state;
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...withoutProviderNotice(state.admin.modelProviders),
                        page,
                        selection: {
                            ...state.admin.modelProviders.selection,
                            focus: "providers",
                            providerName: null,
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/createBegin": {
            const draft = String(action.name || "");
            const update = action.mode === "update";
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: {
                            editing: true,
                            mode: update ? "update" : "create",
                            stage: update || action.stage === "credential" ? "credential" : "name",
                            name: update ? draft : "",
                            typeId: String(action.typeId || ""),
                            shared: action.shared === true,
                            draft: update ? "" : draft,
                            cursorIndex: update ? 0 : draft.length,
                            saving: false,
                            error: null,
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/createDraft": {
            const draft = String(action.draft || "").replace(/\r?\n/gu, "");
            const cursorIndex = Math.max(0, Math.min(Number(action.cursorIndex) || 0, draft.length));
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: { ...state.admin.modelProviders.create, draft, cursorIndex, error: null },
                    },
                },
            };
        }
        case "admin/modelProviders/createType": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: {
                            ...state.admin.modelProviders.create,
                            typeId: String(action.typeId || ""),
                            error: null,
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/createCredential": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: {
                            ...state.admin.modelProviders.create,
                            stage: "credential",
                            name: String(action.name || ""),
                            draft: "",
                            cursorIndex: 0,
                            error: null,
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/createSaving": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: {
                            ...state.admin.modelProviders.create,
                            draft: "",
                            cursorIndex: 0,
                            saving: true,
                            error: null,
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/createFailed": {
            const current = state.admin.modelProviders.create;
            const credentialStage = current.stage === "credential";
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: {
                            ...current,
                            draft: credentialStage ? "" : current.draft,
                            cursorIndex: credentialStage ? 0 : current.cursorIndex,
                            saving: false,
                            error: action.error ? String(action.error) : "The provider could not be created",
                        },
                    },
                },
            };
        }
        case "admin/modelProviders/createEnd": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    modelProviders: {
                        ...state.admin.modelProviders,
                        create: {
                            editing: false,
                            stage: "name",
                            name: "",
                            typeId: "",
                            shared: false,
                            draft: "",
                            cursorIndex: 0,
                            saving: false,
                            error: null,
                        },
                    },
                },
            };
        }
        case "admin/section": {
            const section = ["providers", "sandboxes", "packages", "workers", "features", "appearance", "webhooks", "motd", "ghcp"].includes(action.section) ? action.section : "ghcp";
            if (section === "motd" && !canReadMotd(state)) return state;
            return { ...state, admin: { ...state.admin, section } };
        }
        case "admin/sandboxes/patch": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    sandboxes: {
                        ...state.admin.sandboxes,
                        ...(action.patch || {}),
                    },
                },
            };
        }
        case "admin/sandboxes/contributionOp": {
            const opName = String(action.operation || "");
            if (!opName) return state;
            const prev = state.admin.sandboxes?.contributionData || {};
            return {
                ...state,
                admin: {
                    ...state.admin,
                    sandboxes: {
                        ...state.admin.sandboxes,
                        contributionData: {
                            ...prev,
                            [opName]: {
                                ...(prev[opName] || {}),
                                ...(action.patch || {}),
                            },
                        },
                    },
                },
            };
        }
        case "motd/patch":
            return { ...state, motd: { ...state.motd, ...action.patch } };
        case "motd/dismiss": {
            const id = action.motdId;
            return { ...state, motd: { ...state.motd, current: state.motd.current?.motdId === id ? null : state.motd.current,
                dismissed: [...new Set([...state.motd.dismissed, id])],
                pendingDismissals: [...new Set([...state.motd.pendingDismissals, id])] } };
        }
        case "admin/motds":
            return { ...state, admin: { ...state.admin, motds: { ...state.admin.motds, ...action.patch } } };
        case "admin/features":
            return { ...state, admin: { ...state.admin, features: { ...state.admin.features, ...action.patch } } };
        case "admin/workers/attempt": {
            const workers = state.admin.workers || {};
            return { ...state, admin: { ...state.admin, workers: { ...workers, attempts: (workers.attempts || 0) + 1, lastAttemptAt: Date.now(), lastSkip: action.skip || null } } };
        }
        case "admin/workers/loading": {
            return { ...state, admin: { ...state.admin, workers: { ...state.admin.workers, loading: true, error: null } } };
        }
        case "admin/workers/loaded": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    workers: {
                        loading: false,
                        error: null,
                        list: Array.isArray(action.list) ? action.list : [],
                        fetchedAt: Date.now(),
                    },
                },
            };
        }
        case "admin/workers/loadFailed": {
            return { ...state, admin: { ...state.admin, workers: { ...state.admin.workers, loading: false, error: action.error || "Failed to load workers" } } };
        }
        case "admin/packages/query": {
            const allowed = new Set(["all", "package", "agent", "author", "contributor"]);
            const current = state.admin.packages.queryField || "all";
            const field = action.field == null ? current : (allowed.has(action.field) ? action.field : current);
            return {
                ...state,
                admin: {
                    ...state.admin,
                    packages: {
                        ...state.admin.packages,
                        query: String(action.query ?? ""),
                        queryField: field,
                    },
                },
            };
        }
        case "admin/packages/loading": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, loading: true, error: null } } };
        }
        case "admin/packages/loaded": {
            const previous = state.admin.packages;
            const list = Array.isArray(action.list) ? action.list : [];
            // Keep the selection when the package still exists; otherwise clear
            // the dependent detail/workspace state with it.
            const selector = previous.selectedSelector;
            const stillThere = previous.selectedName && list.some((p) => p.name === previous.selectedName
                && (!selector?.scope || p.scope === selector.scope)
                && (!selector?.owner || (p.owner?.provider === selector.owner.provider && p.owner?.subject === selector.owner.subject)));
            return {
                ...state,
                admin: {
                    ...state.admin,
                    packages: {
                        ...previous,
                        loading: false,
                        error: null,
                        list,
                        workerState: Array.isArray(action.workerState) ? action.workerState : [],
                        fetchedAt: Date.now(),
                        selectedName: stillThere ? previous.selectedName : null,
                        selectedSelector: stillThere ? (previous.selectedSelector ?? null) : null,
                        ...(stillThere ? {} : { selectionSeq: (previous.selectionSeq ?? 0) + 1, detail: null, changelog: null,
                            workspace: { ...previous.workspace, tree: null, selectedPath: null, file: null } }),
                    },
                },
            };
        }
        case "admin/packages/loadFailed": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, loading: false, error: action.error || "Failed to load packages" } } };
        }
        case "admin/packages/select": {
            return {
                ...state,
                admin: {
                    ...state.admin,
                    section: "packages",
                    packages: {
                        ...state.admin.packages,
                        selectedName: action.name || null,
                        // WHICH copy of the name: {scope, owner} from the row
                        // the user clicked. One name can be two packages
                        // (scope shadowing) — without this every read and
                        // action fell back to "own copy first" and could
                        // target the row the user was NOT looking at.
                        selectedSelector: action.selector || null,
                        // Monotonic selection token. The stale-response guards
                        // below compare it, because comparing the NAME alone
                        // cannot tell two copies of a shadowed name apart — a
                        // slow response for the user copy could land on top of
                        // the shared copy the user just clicked.
                        selectionSeq: (state.admin.packages.selectionSeq ?? 0) + 1,
                        detail: null,
                        detailLoading: Boolean(action.name),
                        detailError: null,
                        // Cleared on every selection: showing the previous
                        // package's history under a new package is worse than
                        // showing none.
                        changelog: null,
                        action: { pending: null, error: null },
                        workspace: {
                            tree: null, treeLoading: Boolean(action.name), treeError: null,
                            expandedDirs: [], selectedPath: null,
                            file: null, fileLoading: false, fileError: null,
                        },
                    },
                },
            };
        }
        case "admin/packages/detail/loaded": {
            if (packageResponseIsStale(state.admin.packages, action)) return state;
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, detail: action.detail, detailLoading: false, detailError: null } } };
        }
        case "admin/packages/detail/loadFailed": {
            if (packageResponseIsStale(state.admin.packages, action)) return state;
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, detail: null, detailLoading: false, detailError: action.error || "Failed to load package" } } };
        }
        case "admin/packages/changelog/loaded": {
            // Stale-response guard, same as the tree: a slow changelog for a
            // previously-selected package must not surface under the current one.
            if (packageResponseIsStale(state.admin.packages, action)) return state;
            return {
                ...state,
                admin: {
                    ...state.admin,
                    packages: {
                        ...state.admin.packages,
                        changelog: action.content || null,
                    },
                },
            };
        }
        case "admin/packages/tree/loaded": {
            if (packageResponseIsStale(state.admin.packages, action)) return state;
            const topDirs = Array.isArray(action.tree?.dirs)
                ? action.tree.dirs.filter((dir) => !dir.includes("/"))
                : [];
            return {
                ...state,
                admin: {
                    ...state.admin,
                    packages: {
                        ...state.admin.packages,
                        workspace: {
                            ...state.admin.packages.workspace,
                            tree: action.tree,
                            treeLoading: false,
                            treeError: null,
                            // Top-level folders start expanded; deeper levels open on click.
                            expandedDirs: topDirs,
                        },
                    },
                },
            };
        }
        case "admin/packages/tree/loadFailed": {
            if (packageResponseIsStale(state.admin.packages, action)) return state;
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, workspace: { ...state.admin.packages.workspace, treeLoading: false, treeError: action.error || "Failed to load package files" } } } };
        }
        case "admin/packages/toggleDir": {
            const workspace = state.admin.packages.workspace;
            const expanded = new Set(workspace.expandedDirs);
            if (expanded.has(action.dir)) expanded.delete(action.dir);
            else expanded.add(action.dir);
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, workspace: { ...workspace, expandedDirs: [...expanded] } } } };
        }
        case "admin/packages/file/loading": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, workspace: { ...state.admin.packages.workspace, selectedPath: action.path, file: null, fileLoading: true, fileError: null } } } };
        }
        case "admin/packages/file/loaded": {
            // Path AND selection token: two copies of a shadowed name have the
            // SAME file paths (both ship plugin.json), so a slow preview for
            // the previously-selected copy would otherwise land under the
            // current one. The seq check tells the two copies apart.
            if (state.admin.packages.workspace.selectedPath !== action.file?.path) return state;
            if (typeof action.seq === "number" && (state.admin.packages.selectionSeq ?? 0) !== action.seq) return state;
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, workspace: { ...state.admin.packages.workspace, file: action.file, fileLoading: false, fileError: null } } } };
        }
        case "admin/packages/file/loadFailed": {
            if (state.admin.packages.workspace.selectedPath !== action.path) return state;
            if (typeof action.seq === "number" && (state.admin.packages.selectionSeq ?? 0) !== action.seq) return state;
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, workspace: { ...state.admin.packages.workspace, fileLoading: false, fileError: action.error || "Failed to load file" } } } };
        }
        case "admin/packages/action/pending": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, action: { pending: action.action, error: null } } } };
        }
        case "admin/packages/action/done": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, action: { pending: null, error: null } } } };
        }
        case "admin/packages/action/failed": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, action: { pending: null, error: action.error || "Action failed" } } } };
        }
        case "admin/packages/addDialog/open": {
            // Update mode reuses this dialog wholesale — the work is identical
            // (point at a repo folder, import it here, publish) and only the
            // destination is already decided.
            const seeded = {
                ...createInitialState().admin.packages.addDialog,
                open: true,
                updateName: action.updateName || null,
                scope: action.scope === "shared" ? "shared" : "user",
            };
            return { ...state, admin: { ...state.admin, section: "packages", packages: { ...state.admin.packages, addDialog: seeded } } };
        }
        case "admin/packages/addDialog/close": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, addDialog: { ...createInitialState().admin.packages.addDialog, open: false } } } };
        }
        case "admin/packages/addDialog/setField": {
            const dialog = state.admin.packages.addDialog;
            if (!(action.field in dialog)) return state;
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, addDialog: { ...dialog, [action.field]: action.value, error: null } } } };
        }
        case "admin/packages/addDialog/submitting": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, addDialog: { ...state.admin.packages.addDialog, submitting: true, progress: null, error: null } } } };
        }
        case "admin/packages/addDialog/progress": {
            // Client-side import is a multi-request walk (tree, then blobs) —
            // the dialog narrates it so a slow repo never looks hung.
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, addDialog: { ...state.admin.packages.addDialog, progress: action.message || null } } } };
        }
        case "admin/packages/addDialog/failed": {
            return { ...state, admin: { ...state.admin, packages: { ...state.admin.packages, addDialog: { ...state.admin.packages.addDialog, submitting: false, progress: null, error: action.error || "Failed to import package" } } } };
        }
        case "admin/systemGhcpKey/saved": {
            const status = action.status || {};
            return {
                ...state,
                admin: {
                    ...state.admin,
                    ghcpKey: {
                        editing: false,
                        draft: "",
                        cursorIndex: 0,
                        saving: false,
                        error: null,
                        lastSavedAt: Date.now(),
                        storeAsSystem: Boolean(state.admin.ghcpKey.storeAsSystem),
                    },
                    systemGhcpKey: {
                        supported: true,
                        loading: false,
                        configured: Boolean(status.configured),
                        changedBy: status.changedBy || null,
                        changedAt: status.changedAt || null,
                        error: null,
                    },
                },
            };
        }

        case "files/evictPreviews": {
            const ids = Array.isArray(action.sessionIds) ? action.sessionIds : [];
            if (ids.length === 0) return state;
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            for (const id of ids) {
                if (bySessionId[id]) {
                    // Keep entries list (lightweight), drop heavy preview content
                    bySessionId[id] = {
                        ...bySessionId[id],
                        previews: {},
                    };
                }
            }
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/invalidatePreview": {
            // One file's bytes changed: drop its cached preview so the next view reads it again.
            const current = state.files.bySessionId[action.sessionId];
            if (!current?.previews || !action.filename || !(action.filename in current.previews)) return state;
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const { [action.filename]: _dropped, ...previews } = current.previews;
            bySessionId[action.sessionId] = { ...current, previews };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/entryRefreshed": {
            // Fresh metadata for one file whose bytes changed: replace its row, keep the others.
            const fresh = normalizeArtifactEntries([action.entry])[0];
            const current = state.files.bySessionId[action.sessionId];
            if (!fresh || !Array.isArray(current?.entries)) return state;
            const entries = normalizeArtifactEntries(current.entries);
            const index = entries.findIndex((item) => item.filename === fresh.filename);
            if (index < 0) return state;
            entries[index] = { ...entries[index], ...fresh };
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            bySessionId[action.sessionId] = { ...current, entries };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/sessionLoading": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: null,
            };
            bySessionId[action.sessionId] = {
                ...current,
                loading: true,
                error: null,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/sessionLoaded": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                previews: {},
                downloads: {},
            };
            const entries = normalizeArtifactEntries(action.entries);
            // Stamped by the caller, never Date.now() here — reducers stay pure.
            const fetchedAt = Number(action.fetchedAt) || 0;
            const hasFilename = (filename) => entries.some((entry) => entry.filename === filename);
            const selectedFilename = current.selectedFilename && hasFilename(current.selectedFilename)
                ? current.selectedFilename
                : (action.selectedFilename && hasFilename(action.selectedFilename)
                    ? action.selectedFilename
                    : (entries[0]?.filename || null));
            bySessionId[action.sessionId] = {
                ...current,
                entries,
                selectedFilename,
                loading: false,
                loaded: true,
                // Stored, not just computed — without this the TTL guard read
                // undefined, treated every list as ancient, and refetched on
                // every poll cycle. That was the ~3s flicker.
                fetchedAt,
                error: null,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/sessionError": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: null,
            };
            bySessionId[action.sessionId] = {
                ...current,
                loading: false,
                loaded: true,
                error: action.error || "Failed to load files",
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/select": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: null,
            };
            bySessionId[action.sessionId] = {
                ...current,
                selectedFilename: action.filename || null,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                    selectedArtifactId: action.sessionId && action.filename
                        ? `${action.sessionId}/${action.filename}`
                        : state.files.selectedArtifactId,
                },
                ui: {
                    ...state.ui,
                    scroll: {
                        ...state.ui.scroll,
                        filePreview: 0,
                    },
                },
            };
        }

        case "files/toggleMark": {
            const id = String(action.artifactId || "");
            if (!id) return state;
            const marked = new Set(state.files.markedIds || []);
            if (marked.has(id)) marked.delete(id);
            else marked.add(id);
            return { ...state, files: { ...state.files, markedIds: [...marked] } };
        }

        case "files/setMarks":
            return {
                ...state,
                files: {
                    ...state.files,
                    markedIds: Array.isArray(action.artifactIds) ? [...new Set(action.artifactIds.map(String))] : [],
                },
            };

        case "files/previewOrigin":
            return {
                ...state,
                files: {
                    ...state.files,
                    previewOrigin: action.origin || null,
                    restoreArtifactId: action.origin === "chat"
                        ? (action.restoreArtifactId ?? state.files.restoreArtifactId ?? null)
                        : null,
                    restoreMobilePane: action.origin === "chat"
                        ? (action.restoreMobilePane ?? state.files.restoreMobilePane ?? null)
                        : null,
                    restoreInspectorTab: action.origin === "chat"
                        ? (action.restoreInspectorTab ?? state.files.restoreInspectorTab ?? null)
                        : null,
                },
            };

        // The artifact takeover pane. `restoresToHidden` is captured ONCE, on
        // the opening transition — reopening while already open must not
        // overwrite it with "the column is visible", which is trivially true
        // whenever the pane itself is showing and would strand a user who had
        // collapsed the column with an inspector they never asked for.
        case "files/pane":
            return {
                ...state,
                files: {
                    ...state.files,
                    paneOpen: Boolean(action.open),
                    paneRestoresToHidden: action.open
                        ? (state.files.paneOpen
                            ? state.files.paneRestoresToHidden
                            : Boolean(action.restoresToHidden))
                        : false,
                },
            };

        // ── Canvas ──────────────────────────────────────────────────────
        // The right column's mode plus the per-session attention state that
        // decides flip-vs-badge. Viewed-marking deliberately does NOT live in
        // these mode transitions: only the rendering surface knows what is
        // actually on screen, so `canvas/viewed` is dispatched by the canvas
        // pane when a revision really displays. Inferring "viewed" from mode
        // changes marked revs seen on a phone whose layout never showed the
        // pane, and left session-switches-while-in-canvas-mode unviewed.
        //   - entering canvas mode is always a user gesture → clears opt-out
        //   - a MANUAL switch away records the opt-out (future draws badge)
        //   - `canvas/flip` is the agent-driven variant: same mode change,
        //     plus a flipSeq tick that hosts with their own pane state (the
        //     phone's tab strip) listen to
        case "ui/rightPaneMode": {
            const mode = action.mode === "canvas" ? "canvas" : "panes";
            const sessionId = action.sessionId || state.sessions.activeSessionId || null;
            let prefs = state.canvas.prefs;
            if (sessionId) {
                const prev = prefs[sessionId] || { optedOut: false, lastViewedRev: 0 };
                if (mode === "canvas" && prev.optedOut) {
                    // Coming back by hand un-opts-out: the user has shown the
                    // canvas is welcome again, so future draws may flip.
                    prefs = { ...prefs, [sessionId]: { ...prev, optedOut: false } };
                } else if (mode === "panes" && action.manual && !prev.optedOut) {
                    prefs = { ...prefs, [sessionId]: { ...prev, optedOut: true } };
                }
            }
            return {
                ...state,
                ui: { ...state.ui, rightPaneMode: mode, canvasOpen: mode === "canvas" },
                canvas: { ...state.canvas, prefs },
            };
        }

        // Canvas as a column of its own. Same opt-out bookkeeping as the old
        // mode switch above — closing by hand still says "do not flip me back",
        // opening by hand still withdraws that — but closing the canvas no
        // longer implies showing anything else, because Diagnostics is now a
        // separate column with its own toggle.
        //
        // `open` may be omitted to mean "toggle".
        case "ui/workflowView": {
            const sessionId = action.sessionId;
            if (!sessionId || (state.sessions.byId[sessionId]?.sessionKind !== "workflow"
                && action.view?.readModel?.deleted !== true && action.view?.readModelAttempt === undefined)) return state;
            const previous = state.ui.workflowViews?.[sessionId] || {};
            return { ...state, ui: { ...state.ui, workflowViews: {
                ...state.ui.workflowViews,
                [sessionId]: { ...previous, ...action.view },
            } } };
        }

        // Review SF-D5: the server's word on workflow test mode (bootstrap); anything but true is off.
        case "ui/workflowTestMode": {
            const on = action.on === true;
            return state.ui.workflowTestMode === on ? state : { ...state, ui: { ...state.ui, workflowTestMode: on } };
        }

        case "ui/workflowDecision": {
            const decision = action.decision && typeof action.decision === "object" && !Array.isArray(action.decision)
                ? action.decision : { available: false, defaultModel: null, models: [], reason: "no_cluster_decision_default" };
            return JSON.stringify(state.ui.workflowDecision) === JSON.stringify(decision)
                ? state : { ...state, ui: { ...state.ui, workflowDecision: decision } };
        }

        // A session's input policy as the server reported it (workflow agent states' human-input denial). A session's
        // lineage never changes, so the policy read once is kept for it.
        case "ui/workflowInputPolicy": {
            const sessionId = action.sessionId;
            if (!sessionId || !action.policy || typeof action.policy !== "object") return state;
            return { ...state, ui: { ...state.ui, workflowInputPolicies: {
                ...state.ui.workflowInputPolicies,
                [sessionId]: action.policy,
            } } };
        }

        // That read in flight or failed (owner decision q18); null clears it.
        case "ui/workflowInputCheck": {
            const sessionId = action.sessionId;
            if (!sessionId) return state;
            const checks = { ...(state.ui.workflowInputChecks || {}) };
            if (action.phase === "checking" || action.phase === "failed") checks[sessionId] = action.phase;
            else if (Object.hasOwn(checks, sessionId)) delete checks[sessionId];
            else return state;
            return { ...state, ui: { ...state.ui, workflowInputChecks: checks } };
        }

        case "ui/canvasOpen": {
            const open = typeof action.open === "boolean" ? action.open : !state.ui.canvasOpen;
            const sessionId = action.sessionId || state.sessions.activeSessionId || null;
            let prefs = state.canvas.prefs;
            if (sessionId) {
                const prev = prefs[sessionId] || { optedOut: false, lastViewedRev: 0 };
                if (open && prev.optedOut) {
                    prefs = { ...prefs, [sessionId]: { ...prev, optedOut: false } };
                } else if (!open && action.manual && !prev.optedOut) {
                    prefs = { ...prefs, [sessionId]: { ...prev, optedOut: true } };
                }
            }
            return {
                ...state,
                // rightPaneMode is kept in step for anything still reading it.
                // Closing always drops full screen: otherwise the next open
                // comes back covering the workspace with no warning.
                ui: {
                    ...state.ui,
                    canvasOpen: open,
                    rightPaneMode: open ? "canvas" : "panes",
                    ...(open ? {} : { canvasMaximized: false, canvasZen: false }),
                },
                canvas: { ...state.canvas, prefs },
            };
        }

        // Diagnostics — today's Inspector + Activity, travelling as one column.
        // No canvas bookkeeping: it has nothing to do with the canvas, which is
        // the whole point of splitting the old enum in two.
        // Zen: sessions hidden, chat a narrow rail, canvas the workbench.
        // Turning it on opens the canvas; it means nothing without one.
        // The side pane's tab: the session's canvas, or its Workspace.
        case "ui/sidePaneTab": {
            const tab = normalizeSidePaneTab(action.tab);
            if (tab === normalizeSidePaneTab(state.ui.sidePaneTab)) return state.ui.sidePaneTabChosen ? state : { ...state, ui: { ...state.ui, sidePaneTabChosen: true } };
            return { ...state, ui: { ...state.ui, sidePaneTab: tab, sidePaneTabChosen: true } };
        }

        // Workflow Simplified: one session's Workflow tab (its definition, view, shown Workflow and bottom panel).
        case "ui/workflowTab": {
            const ownerId = typeof action.ownerId === "string" && action.ownerId ? action.ownerId : null;
            if (!ownerId || !action.patch || typeof action.patch !== "object") return state;
            const previous = state.ui.workflowTabs?.[ownerId] || {};
            if (Object.entries(action.patch).every(([key, value]) => previous[key] === value)) return state;
            return { ...state, ui: { ...state.ui, workflowTabs: { ...(state.ui.workflowTabs || {}), [ownerId]: { ...previous, ...action.patch } } } };
        }

        // Review ux-tester-fixes round 3 (B): what a session's Workflow tab rendered ({ screen, runId, definitionId,
        // revision }; workflowTabScreenOf), per owner, so the portal's Back and Forward key a place on what was shown.
        case "ui/workflowTabShown": {
            const ownerId = typeof action.ownerId === "string" && action.ownerId ? action.ownerId : null;
            const shown = action.shown && typeof action.shown === "object" ? action.shown : null;
            if (!ownerId || !shown) return state;
            const next = { screen: shown.screen ?? null, runId: shown.runId ?? null, definitionId: shown.definitionId ?? null, revision: shown.revision ?? null,
                field: shown.field ?? null };
            const previous = state.ui.workflowTabsShown?.[ownerId];
            if (previous && Object.keys(next).every(key => previous[key] === next[key])) return state;
            return { ...state, ui: { ...state.ui, workflowTabsShown: { ...(state.ui.workflowTabsShown || {}), [ownerId]: next } } };
        }

        // Stage 2.1b: a session's Workflow Definitions as last read ({ items, at, error, unsupported, loading }), per session.
        case "ui/sessionDefinitions": {
            const ownerId = typeof action.ownerId === "string" && action.ownerId ? action.ownerId : null;
            if (!ownerId || !action.patch || typeof action.patch !== "object") return state;
            const previous = state.ui.sessionDefinitions?.[ownerId] || {};
            if (Object.entries(action.patch).every(([key, value]) => previous[key] === value)) return state;
            return { ...state, ui: { ...state.ui, sessionDefinitions: { ...(state.ui.sessionDefinitions || {}), [ownerId]: { ...previous, ...action.patch } } } };
        }

        // Stage 2.1b: one revision of a session's definition as read ({ phase, value, error, at }), by `${definitionId}:${revision}`.
        // A revision never changes once saved, so a read is kept; the oldest reads past SESSION_DEFINITION_READS_MAX go.
        case "ui/sessionDefinitionRead": {
            const ownerId = typeof action.ownerId === "string" && action.ownerId ? action.ownerId : null;
            const key = typeof action.key === "string" && action.key ? action.key : null;
            if (!ownerId || !key || !action.entry || typeof action.entry !== "object") return state;
            const reads = state.ui.sessionDefinitionReads?.[ownerId] || {};
            const { [key]: _previous, ...others } = reads;
            // Review S2UI-F2: the reads on screen (the revision shown, Compare's two) are never the ones that go.
            const shown = new Set(Object.values(state.ui.sessionDefinitionShown?.[ownerId] || {}).filter(Boolean));
            const pinned = Object.entries(others).filter(([name]) => shown.has(name));
            const evictable = Object.entries(others).filter(([name]) => !shown.has(name))
                .sort(([, a], [, b]) => (Number(a?.at) || 0) - (Number(b?.at) || 0));
            const room = Math.max(0, SESSION_DEFINITION_READS_MAX - 1 - pinned.length);
            const kept = [...pinned, ...evictable.slice(Math.max(0, evictable.length - room))];
            return { ...state, ui: { ...state.ui, sessionDefinitionReads: { ...(state.ui.sessionDefinitionReads || {}),
                [ownerId]: { ...Object.fromEntries(kept), [key]: { ...action.entry, at: Number(action.entry.at) || Date.now() } } } } };
        }

        // Review S2UI-F2: which revision reads a session's Definition view has on screen ({ main, from, to }: read keys, or null),
        // so they are kept in the cache whatever else is read.
        case "ui/sessionDefinitionShown": {
            const ownerId = typeof action.ownerId === "string" && action.ownerId ? action.ownerId : null;
            const role = ["main", "from", "to"].includes(action.role) ? action.role : null;
            if (!ownerId || !role) return state;
            const key = typeof action.key === "string" && action.key ? action.key : null;
            const shown = state.ui.sessionDefinitionShown?.[ownerId] || {};
            if ((shown[role] ?? null) === key) return state;
            return { ...state, ui: { ...state.ui, sessionDefinitionShown: { ...(state.ui.sessionDefinitionShown || {}), [ownerId]: { ...shown, [role]: key } } } };
        }

        // A failed Workflow the person opened (O6): the Workflow badge stops counting it.
        case "ui/workflowSeen": {
            const id = action.sessionId;
            if (!id || state.ui.workflowSeen?.[id]) return state;
            return { ...state, ui: { ...state.ui, workflowSeen: { ...(state.ui.workflowSeen || {}), [id]: true } } };
        }

        case "ui/canvasZen": {
            const on = typeof action.on === "boolean" ? action.on : !state.ui.canvasZen;
            if (on === Boolean(state.ui.canvasZen)) return state;
            return {
                ...state,
                ui: { ...state.ui, canvasZen: on, ...(on ? { canvasOpen: true, rightPaneMode: "canvas" } : {}) },
            };
        }

        // The zen chat-rail width for one session. Clamped so a wild drag can
        // never wedge the rail off screen or crush the canvas.
        case "canvas/zenRail": {
            const sessionId = String(action.sessionId || "").trim();
            const px = Number(action.px);
            if (!sessionId || !Number.isFinite(px)) return state;
            const prev = state.canvas.prefs[sessionId] || { optedOut: false, lastViewedRev: 0 };
            const clamped = Math.max(260, Math.min(720, Math.round(px)));
            return {
                ...state,
                canvas: { ...state.canvas, prefs: { ...state.canvas.prefs, [sessionId]: { ...prev, zenRailPx: clamped } } },
            };
        }

        // Full-screen canvas. The header stays put and the canvas covers the
        // workspace below it, so there is always a way back.
        case "ui/canvasMaximized": {
            const on = typeof action.on === "boolean" ? action.on : !state.ui.canvasMaximized;
            if (on === Boolean(state.ui.canvasMaximized)) return state;
            return { ...state, ui: { ...state.ui, canvasMaximized: on } };
        }

        case "ui/diagnosticsOpen": {
            const open = typeof action.open === "boolean" ? action.open : !state.ui.diagnosticsOpen;
            if (open === state.ui.diagnosticsOpen) return state;
            return { ...state, ui: { ...state.ui, diagnosticsOpen: open } };
        }

        // ── Providers & Budgets ─────────────────────────────────────────
        // The surface itself. It takes the workspace under the header — the
        // same slot as the admin console — so opening it closes the console
        // rather than stacking two full-screen surfaces.
        //
        // `open` may be omitted to mean "toggle". `provider` lets one dispatch
        // open the surface AT a provider, which is what the paused line's link
        // needs: it names the provider that stopped the sessions.
        case "ui/budgetOpen": {
            const open = typeof action.open === "boolean" ? action.open : !state.ui.budgetOpen;
            const provider = action.provider === undefined ? undefined : normalizeProviderName(action.provider);
            const budget = (open && provider !== undefined)
                ? { ...state.budget, selectedProvider: provider }
                : state.budget;
            const closesConsole = open && state.admin.visible;
            if (open === state.ui.budgetOpen && budget === state.budget && !closesConsole) return state;
            return {
                ...state,
                ui: { ...state.ui, budgetOpen: open },
                admin: closesConsole ? { ...state.admin, visible: false } : state.admin,
                budget,
            };
        }

        case "budget/loading": {
            // A re-read while numbers are already on screen is a REFRESH: it
            // must not blank the report someone is reading. Only the very
            // first load gets to show an empty, loading surface.
            const refresh = action.refresh === true || state.budget.loaded === true;
            return {
                ...state,
                budget: {
                    ...state.budget,
                    loading: !refresh,
                    refreshing: refresh,
                    error: null,
                },
            };
        }

        // One successful read. Both payloads are optional so a narrower
        // re-read — the paused list alone, on the background poll — replaces
        // only what it actually fetched.
        case "budget/loaded": {
            const budget = state.budget;
            const hasGrid = Array.isArray(action.grid);
            const grid = hasGrid ? action.grid : budget.grid;
            const dropped = hasGrid
                // A provider that is gone cannot stay selected: its rows and
                // its chart would be a name with nothing behind it.
                && budget.selectedProvider
                && !action.grid.some((row) => row?.providerName === budget.selectedProvider);
            const selectedProvider = dropped ? null : budget.selectedProvider;
            // A per-model limit can go while its provider stays — someone
            // removes that one limit, and its row goes with it. The SCOPE has
            // to be dropped for the same reason the provider is: otherwise
            // the chart keeps that model's bars on screen under the
            // provider's heading and the provider's limit line, which is one
            // subject's numbers labelled as another's.
            const wasScope = budget.selectedScope || "*";
            const scopeGone = hasGrid && !dropped && wasScope !== "*"
                && !action.grid.some((row) => row?.providerName === budget.selectedProvider
                    && row?.rowKind === "model" && row?.scope === wasScope);
            const selectedScope = (dropped || scopeGone) ? "*" : wasScope;
            // But REMEMBER the name. A session stopped on a provider that no
            // longer exists sends its reader here by name, and clearing the
            // selection silently left them on a table with nothing selected
            // and no hint that the name they clicked is the missing thing.
            const missingProvider = dropped
                ? budget.selectedProvider
                : (hasGrid ? null : budget.missingProvider || null);
            return {
                ...state,
                budget: {
                    ...budget,
                    loading: false,
                    refreshing: false,
                    // `loaded` and `error` are claims about the TABLE, so only
                    // a read that carried the table may change them. The
                    // background poll reads the paused list alone; letting it
                    // set `loaded` would turn an unread namespace into "you
                    // have no providers", which is the one confusion this flag
                    // exists to prevent.
                    loaded: hasGrid ? true : budget.loaded,
                    error: hasGrid ? null : budget.error,
                    fetchedAt: hasGrid ? Date.now() : budget.fetchedAt,
                    grid,
                    paused: Array.isArray(action.paused) ? action.paused : budget.paused,
                    pausedError: Array.isArray(action.paused) ? null : budget.pausedError || null,
                    selectedProvider,
                    selectedScope,
                    missingProvider,
                    // The chart belongs to a row that is no longer there —
                    // either the provider or the one model limit under it.
                    series: (selectedProvider === budget.selectedProvider && selectedScope === wasScope)
                        ? budget.series
                        : {
                            provider: null, scope: "*", rangeDays: budget.rangeDays ?? BUDGET_SERIES_DAYS, days: [],
                            loading: false, loaded: false, error: null, fetchedAt: 0,
                        },
                    systemUsage: (selectedProvider === budget.selectedProvider && selectedScope === wasScope)
                        ? budget.systemUsage
                        : {
                            provider: null, scope: "*", rangeDays: budget.rangeDays ?? BUDGET_SERIES_DAYS,
                            totals: null, days: [], breakdown: [],
                            loading: false, loaded: false, error: null, fetchedAt: 0,
                        },
                },
            };
        }

        // Only the WAITING list failed. The table's own numbers were read
        // successfully in the same round, so nothing about them is stale and
        // nothing about them is marked — the waiting line is.
        case "budget/pausedFailed": {
            const message = action.error ? String(action.error?.message || action.error) : "";
            return {
                ...state,
                budget: {
                    ...state.budget,
                    loading: false,
                    refreshing: false,
                    pausedError: message || "Could not read what is waiting",
                },
            };
        }

        // A read that FAILED. Distinct from a read that came back empty:
        // "this provider has no limits" and "we could not find out what its
        // limits are" are different facts, and only one of them is safe to act
        // on. So `loaded` and the previous numbers stay exactly as they were
        // and the error rides alongside them — the view says the read failed
        // rather than drawing zeros.
        case "budget/loadFailed": {
            const message = action.error ? String(action.error?.message || action.error) : "";
            return {
                ...state,
                budget: {
                    ...state.budget,
                    loading: false,
                    refreshing: false,
                    // The server's own words. It writes them for a person and
                    // names the remedy, so passing them through beats any
                    // "something went wrong" this file could invent.
                    error: message || "Could not read providers and budgets",
                },
            };
        }

        // The "show overall usage" tick. It changes which pair of numbers the
        // table prints, never which numbers were read: both pairs are already
        // in `grid`, so this is a render choice and costs no request.
        case "budget/overall": {
            const overall = typeof action.overall === "boolean" ? action.overall : !state.budget.overall;
            if (overall === state.budget.overall) return state;
            return { ...state, budget: { ...state.budget, overall } };
        }

        case "budget/rangeDays": {
            const rangeDays = Number(action.rangeDays);
            if (!BUDGET_SERIES_RANGES.includes(rangeDays) || rangeDays === state.budget.rangeDays) return state;
            return {
                ...state,
                budget: {
                    ...state.budget,
                    rangeDays,
                    series: {
                        provider: null, scope: "*", rangeDays, days: [],
                        loading: false, loaded: false, error: null, fetchedAt: 0,
                    },
                    systemUsage: {
                        provider: null, scope: "*", rangeDays, totals: null, days: [], breakdown: [],
                        loading: false, loaded: false, error: null, fetchedAt: 0,
                    },
                },
            };
        }

        // Selecting a provider expands its model rows and opens its chart.
        // Selecting the one already selected clears the selection, which is
        // how a row collapses again.
        case "budget/selectProvider": {
            const provider = normalizeProviderName(action.provider);
            // '*' is the provider itself; anything else is one of its
            // model-scoped limits, which is a row you can stand on too — the
            // chart then shows that model alone.
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const was = state.budget.selectedProvider;
            const wasScope = state.budget.selectedScope || "*";
            // Clicking the row you are already on clears it: a provider row
            // collapses, a model row falls back to the provider above it.
            let selectedProvider = provider;
            let selectedScope = scope;
            if (provider === was && scope === wasScope) {
                if (scope === "*") { selectedProvider = null; selectedScope = "*"; }
                else { selectedScope = "*"; }
            }
            if (selectedProvider === was && selectedScope === wasScope) return state;
            return {
                ...state,
                budget: {
                    ...state.budget,
                    selectedProvider,
                    selectedScope,
                    // Choosing a row that exists answers the question the
                    // missing name raised, so the line about it goes.
                    missingProvider: null,
                    // The old chart described the old row. Leaving it up under
                    // a new name is the one way this screen could show one
                    // provider's spend labelled as another's — or a whole
                    // provider's spend labelled as one model's.
                    series: {
                        provider: null, scope: "*", rangeDays: state.budget.rangeDays ?? BUDGET_SERIES_DAYS, days: [],
                        loading: false, loaded: false, error: null, fetchedAt: 0,
                    },
                    systemUsage: {
                        provider: null, scope: "*", rangeDays: state.budget.rangeDays ?? BUDGET_SERIES_DAYS,
                        totals: null, days: [], breakdown: [],
                        loading: false, loaded: false, error: null, fetchedAt: 0,
                    },
                },
            };
        }

        case "budget/series/loading": {
            const provider = normalizeProviderName(action.provider);
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const rangeDays = Number(action.rangeDays) || state.budget.rangeDays || BUDGET_SERIES_DAYS;
            return {
                ...state,
                budget: {
                    ...state.budget,
                    series: { ...state.budget.series, provider, scope, rangeDays, loading: true, error: null },
                },
            };
        }

        // A response for a provider the reader has already left is dropped.
        // The table and the chart under it must always name the same provider.
        case "budget/series/loaded": {
            const provider = normalizeProviderName(action.provider);
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const rangeDays = action.rangeDays === undefined
                ? (state.budget.rangeDays || BUDGET_SERIES_DAYS)
                : Number(action.rangeDays);
            if (provider !== state.budget.selectedProvider) return state;
            // The SCOPE has to match too, or a provider-wide answer that was
            // already in flight paints itself under a model row's heading.
            if (scope !== (state.budget.selectedScope || "*")) return state;
            if (rangeDays !== (state.budget.rangeDays || BUDGET_SERIES_DAYS)) return state;
            return {
                ...state,
                budget: {
                    ...state.budget,
                    series: {
                        provider,
                        scope,
                        rangeDays,
                        days: Array.isArray(action.days) ? action.days : [],
                        loading: false,
                        loaded: true,
                        error: null,
                        fetchedAt: Date.now(),
                    },
                },
            };
        }

        case "budget/series/failed": {
            const provider = normalizeProviderName(action.provider);
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const rangeDays = action.rangeDays === undefined
                ? (state.budget.rangeDays || BUDGET_SERIES_DAYS)
                : Number(action.rangeDays);
            if (provider !== state.budget.selectedProvider) return state;
            if (scope !== (state.budget.selectedScope || "*")) return state;
            if (rangeDays !== (state.budget.rangeDays || BUDGET_SERIES_DAYS)) return state;
            const message = action.error ? String(action.error?.message || action.error) : "";
            return {
                ...state,
                budget: {
                    ...state.budget,
                    series: {
                        ...state.budget.series,
                        provider,
                        scope,
                        rangeDays,
                        loading: false,
                        // The numbers already drawn stay put and are marked
                        // old; a failed re-read is not a day with no usage.
                        error: message || "Could not read the daily usage",
                    },
                },
            };
        }

        case "budget/systemUsage/loading": {
            const provider = normalizeProviderName(action.provider);
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const rangeDays = Number(action.rangeDays) || state.budget.rangeDays || BUDGET_SERIES_DAYS;
            return {
                ...state,
                budget: {
                    ...state.budget,
                    systemUsage: { ...state.budget.systemUsage, provider, scope, rangeDays, loading: true, error: null },
                },
            };
        }

        case "budget/systemUsage/loaded": {
            const provider = normalizeProviderName(action.provider);
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const rangeDays = action.rangeDays === undefined
                ? (state.budget.rangeDays || BUDGET_SERIES_DAYS)
                : Number(action.rangeDays);
            if (provider !== state.budget.selectedProvider || scope !== (state.budget.selectedScope || "*")) return state;
            if (rangeDays !== (state.budget.rangeDays || BUDGET_SERIES_DAYS)) return state;
            const report = action.report || {};
            return {
                ...state,
                budget: {
                    ...state.budget,
                    systemUsage: {
                        provider,
                        scope,
                        rangeDays,
                        totals: report.totals || { tokensTotal: 0, turns: 0, sessions: 0 },
                        days: Array.isArray(report.daily) ? report.daily : [],
                        breakdown: Array.isArray(report.breakdown) ? report.breakdown : [],
                        loading: false,
                        loaded: true,
                        error: null,
                        fetchedAt: Date.now(),
                    },
                },
            };
        }

        case "budget/systemUsage/failed": {
            const provider = normalizeProviderName(action.provider);
            const scope = typeof action.scope === "string" && action.scope ? action.scope : "*";
            const rangeDays = action.rangeDays === undefined
                ? (state.budget.rangeDays || BUDGET_SERIES_DAYS)
                : Number(action.rangeDays);
            if (provider !== state.budget.selectedProvider || scope !== (state.budget.selectedScope || "*")) return state;
            if (rangeDays !== (state.budget.rangeDays || BUDGET_SERIES_DAYS)) return state;
            const message = action.error ? String(action.error?.message || action.error) : "";
            return {
                ...state,
                budget: {
                    ...state.budget,
                    systemUsage: {
                        ...state.budget.systemUsage,
                        provider,
                        scope,
                        rangeDays,
                        loading: false,
                        error: message || "Could not read system spend",
                    },
                },
            };
        }

        // The agent-driven flip. The guards (active session, freshness,
        // opt-out) live in the controller; by the time this dispatches the
        // flip is decided. flipSeq ticks even when the mode is already
        // "canvas" — a phone can be off the canvas tab while the persisted
        // mode still says canvas, and the tick is what brings its tab back.
        case "canvas/flip": {
            const slot = canvasSlotOf(action.slot);
            if (slot === null) return state;
            return {
                ...state,
                // Opens the canvas column ON THE SLOT THAT DREW; leaves
                // Diagnostics exactly as the user left it. An agent drawing
                // must not close their panels.
                ui: { ...state.ui, rightPaneMode: "canvas", canvasOpen: true, canvasSlot: slot,
                    sidePaneTab: "canvas", sidePaneTabChosen: true },
                canvas: { ...state.canvas, flipSeq: (state.canvas.flipSeq || 0) + 1 },
            };
        }

        // Which of the active session's canvases the pane shows. In-memory
        // only: a reload lands on slot 1 (or wherever the next flip points).
        case "ui/canvasSlot": {
            const slot = canvasSlotOf(action.slot);
            if (slot === null) return state;
            if (slot === (state.ui.canvasSlot || 1)) return state;
            return { ...state, ui: { ...state.ui, canvasSlot: slot } };
        }

        // The surface's receipt: revision `rev` (a draw) and/or `dataRev` (a
        // tick) actually rendered on screen. Both feed the unseen badge. The
        // Workflow panel's receipt (owner F4) is `workflowAt`: the newest
        // Workflow attention change it showed (workflowAttentionAt); it feeds
        // the Workflow button's dot the same way.
        case "canvas/viewed": {
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            const rev = Number(action.rev);
            const dataRev = Number(action.dataRev);
            const workflowAt = Number(action.workflowAt);
            if (canvasSlotOf(action.slot) === null) return state;
            const key = canvasKey(sessionId, action.slot);
            const prev = state.canvas.prefs[key] || { optedOut: false, lastViewedRev: 0, lastViewedDataRev: 0 };
            const nextRev = Number.isFinite(rev) && rev > (prev.lastViewedRev || 0) ? rev : (prev.lastViewedRev || 0);
            const nextDataRev = Number.isFinite(dataRev) && dataRev > (prev.lastViewedDataRev || 0) ? dataRev : (prev.lastViewedDataRev || 0);
            const nextWorkflowAt = Number.isFinite(workflowAt) && workflowAt > (prev.lastViewedWorkflowAt || 0)
                ? Math.floor(workflowAt) : (prev.lastViewedWorkflowAt || 0);
            if (nextRev === (prev.lastViewedRev || 0) && nextDataRev === (prev.lastViewedDataRev || 0)
                && nextWorkflowAt === (prev.lastViewedWorkflowAt || 0)) return state;
            return {
                ...state,
                canvas: {
                    ...state.canvas,
                    prefs: { ...state.canvas.prefs, [key]: { ...prev, lastViewedRev: nextRev, lastViewedDataRev: nextDataRev,
                        ...(nextWorkflowAt ? { lastViewedWorkflowAt: nextWorkflowAt } : {}) } },
                },
            };
        }

        // The sessions-list seed: rev+name per slot from session_canvases,
        // merged under the live entries. Never regresses a rev a live event
        // already delivered, never sets snapshotLoaded (the full snapshot —
        // note, contract, data replay — still loads on selection).
        case "canvas/seed": {
            const entries = Array.isArray(action.entries) ? action.entries : [];
            if (!entries.length) return state;
            let next = null;
            for (const e of entries) {
                const sessionId = String(e?.sessionId || "").trim();
                const rev = Number(e?.latestRev);
                const slotN = Number(e?.slot);
                if (!sessionId || !Number.isFinite(rev) || rev <= 0) continue;
                if (!isCanvasSlot(slotN)) continue;
                const key = canvasKey(sessionId, slotN);
                const existing = (next || state.canvas.bySessionId)[key] || {};
                if ((existing.latestRev || 0) >= rev && existing.name !== undefined) continue;
                next = next || { ...state.canvas.bySessionId };
                next[key] = {
                    ...existing,
                    slot: slotN,
                    latestRev: Math.max(existing.latestRev || 0, rev),
                    ...(typeof e.name === "string" && existing.name === undefined ? { name: e.name } : {}),
                    ...(existing.sizeBytes === undefined && e.sizeBytes !== undefined ? { sizeBytes: e.sizeBytes } : {}),
                };
            }
            if (!next) return state;
            return { ...state, canvas: { ...state.canvas, bySessionId: next } };
        }

        case "canvas/updated": {
            const sessionId = String(action.sessionId || "").trim();
            const rev = Number(action.rev);
            if (!sessionId || !Number.isFinite(rev) || rev <= 0) return state;
            const slot = canvasSlotOf(action.slot);
            if (slot === null) return state;
            const key = canvasKey(sessionId, slot);
            const existing = state.canvas.bySessionId[key] || {};
            // Monotonic: replays and out-of-order merges must never regress
            // the known revision (freshness gates the FLIP, never the data).
            const existingRev = existing.latestRev || 0;
            if (existingRev > rev) return state;
            const eventSeq = positiveEventSeq(action.eventSeq);
            const nextDrawEventSeq = eventSeq > 0
                ? Math.max(existing.drawEventSeq || 0, eventSeq)
                : (existing.drawEventSeq || 0);
            const clearStaleData = existing.dataPayload != null && (
                (eventSeq > 0 && (existing.dataEventSeq || 0) > 0 && existing.dataEventSeq <= eventSeq)
                || (!(existing.planeSeq > 0) && (!(existing.dataEventSeq > 0) || eventSeq === 0))
            );
            if (existingRev === rev) {
                if (eventSeq <= (existing.drawEventSeq || 0)) return state;
                return {
                    ...state,
                    canvas: {
                        ...state.canvas,
                        bySessionId: {
                            ...state.canvas.bySessionId,
                            [key]: {
                                ...existing,
                                drawEventSeq: nextDrawEventSeq,
                                ...(clearStaleData ? { dataPayload: null, dataPatch: null, dataEventSeq: 0 } : {}),
                            },
                        },
                    },
                };
            }
            return {
                ...state,
                canvas: {
                    ...state.canvas,
                    bySessionId: {
                        ...state.canvas.bySessionId,
                        [key]: {
                            ...existing,
                            slot,
                            ...(typeof action.name === "string" ? { name: action.name } : {}),
                            latestRev: rev,
                            ...(nextDrawEventSeq > 0 ? { drawEventSeq: nextDrawEventSeq } : {}),
                            ...(clearStaleData ? { dataPayload: null, dataPatch: null, dataEventSeq: 0 } : {}),
                            note: typeof action.note === "string" ? action.note : "",
                            sizeBytes: Number.isFinite(Number(action.sizeBytes)) ? Number(action.sizeBytes) : null,
                            // The contract belongs to the revision: a draw
                            // without one REVOKES interactivity (default
                            // closed), so no carry-over from the previous rev.
                            responseContract: action.responseContract && typeof action.responseContract === "object"
                                ? action.responseContract
                                : null,
                        },
                    },
                },
            };
        }

        // A data tick: content for the page, in place. Never flips (ticks do
        // not interrupt) — but it DOES count toward the unseen badge via
        // latestDataRev vs lastViewedDataRev. Monotonic like the draw rev.
        case "canvas/data": {
            const sessionId = String(action.sessionId || "").trim();
            const slot = canvasSlotOf(action.slot);
            if (slot === null) return state;
            const key = canvasKey(sessionId, slot);
            const dataRev = Number(action.dataRev);
            if (!sessionId || !Number.isFinite(dataRev) || dataRev <= 0) return state;
            const existing = state.canvas.bySessionId[key] || {};
            const planeSeq = Number(action.planeSeq);
            const isPlane = Number.isFinite(planeSeq) && planeSeq > 0;
            const durable = action.durable === true || !isPlane;
            const eventSeq = durable ? positiveEventSeq(action.eventSeq) : 0;
            if (durable && eventSeq > 0 && (existing.drawEventSeq || 0) > 0 && eventSeq <= existing.drawEventSeq) {
                return state;
            }
            const durableDataRev = durable ? Math.max(dataRev, existing.durableDataRev || 0) : (existing.durableDataRev || 0);
            // Shared sequences order both delivery paths. Older servers lack
            // that key: keep their durable counter separate from the plane's
            // doc+data counter, and prefer delivery over silently losing state.
            if (isPlane) {
                if (Math.max(existing.planeSeq || 0, existing.planeDocSeq || 0) >= planeSeq) {
                    const nextDataEventSeq = durable && eventSeq > 0 && existing.planeSeq === planeSeq
                        ? Math.max(existing.dataEventSeq || 0, eventSeq)
                        : (existing.dataEventSeq || 0);
                    if (durableDataRev === (existing.durableDataRev || 0)
                        && nextDataEventSeq === (existing.dataEventSeq || 0)) return state;
                    return { ...state, canvas: { ...state.canvas, bySessionId: {
                        ...state.canvas.bySessionId,
                        [key]: {
                            ...existing,
                            durableDataRev,
                            ...(nextDataEventSeq > 0 ? { dataEventSeq: nextDataEventSeq } : {}),
                        },
                    } } };
                }
            } else if ((existing.durableDataRev || 0) >= dataRev) {
                return state;
            }
            return {
                ...state,
                canvas: {
                    ...state.canvas,
                    bySessionId: {
                        ...state.canvas.bySessionId,
                        [key]: {
                            ...existing,
                            // The DISPLAYED tick number stays monotonic across
                            // the takeover: viewed-marking and badges compare
                            // against it, and a smaller number would replay
                            // as "already seen".
                            latestDataRev: Math.max(dataRev, existing.latestDataRev || 0),
                            ...(isPlane ? { planeSeq } : {}),
                            ...(durable ? { durableDataRev } : {}),
                            dataEventSeq: durable && eventSeq > 0 ? eventSeq : 0,
                            dataPayload: action.payload && typeof action.payload === "object" ? action.payload : null,
                            // The patch that produced this state, for pages
                            // that opt into targeted updates. Whole-state
                            // ticks clear it — there is no delta to hand out.
                            dataPatch: isPlane && action.patch && typeof action.patch === "object" ? action.patch : null,
                        },
                    },
                },
            };
        }

        case "canvas/planeDocument": {
            // A positive seq bounds a new document; zero releases a failover
            // lineage without clearing the last usable payload.
            const sessionId = String(action.sessionId || "").trim();
            const slot = Number(action.slot);
            const seq = Number(action.planeSeq);
            if (!sessionId || !isCanvasSlot(slot) || !Number.isFinite(seq) || seq < 0) return state;
            const key = canvasKey(sessionId, slot);
            const existing = state.canvas.bySessionId[key] || {};
            if (seq > 0 && Math.max(existing.planeSeq || 0, existing.planeDocSeq || 0) >= seq) return state;
            return { ...state, canvas: { ...state.canvas, bySessionId: {
                ...state.canvas.bySessionId,
                [key]: { ...existing, planeSeq: 0, planeDocSeq: seq,
                    ...(seq > 0 ? { dataPayload: null, dataPatch: null, dataEventSeq: 0 } : {}) },
            } } };
        }

        case "canvas/planeReleased": {
            // The plane died for this session: release the takeover on every
            // slot so durable ticks resume in a rebuilt lineage. The durable
            // counter survives, so stale legacy duplicates still drop.
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            let changed = false;
            const nextBySession = { ...state.canvas.bySessionId };
            for (let slot = 1; slot <= CANVAS_SLOT_MAX; slot++) {
                const key = canvasKey(sessionId, slot);
                const entry = nextBySession[key];
                if (entry && (entry.planeSeq || entry.planeDocSeq)) {
                    const { planeSeq: _released, planeDocSeq: _document, ...rest } = entry;
                    nextBySession[key] = rest;
                    changed = true;
                }
            }
            if (!changed) return state;
            return { ...state, canvas: { ...state.canvas, bySessionId: nextBySession } };
        }

        case "canvas/snapshot": {
            const sessionId = String(action.sessionId || "").trim();
            if (!sessionId) return state;
            const slot = canvasSlotOf(action.slot);
            if (slot === null) return state;
            const key = canvasKey(sessionId, slot);
            const existing = state.canvas.bySessionId[key] || {};
            const rev = Number(action.rev) || 0;
            const existingRev = existing.latestRev || 0;
            const eventSeq = positiveEventSeq(action.eventSeq);
            const nextDrawEventSeq = existingRev > rev
                ? (existing.drawEventSeq || 0)
                : (eventSeq > 0 ? Math.max(existing.drawEventSeq || 0, eventSeq) : (existing.drawEventSeq || 0));
            const hasMetadata = action.clearData !== true
                || action.note !== undefined
                || action.sizeBytes !== undefined
                || action.responseContract !== undefined;
            const clearStaleData = existing.dataPayload != null && existingRev <= rev && (
                action.clearData === true
                || (eventSeq > 0 && (existing.dataEventSeq || 0) > 0 && existing.dataEventSeq <= eventSeq)
                || (rev > existingRev && !(existing.planeSeq > 0) && (!(existing.dataEventSeq > 0) || eventSeq === 0))
            );
            return {
                ...state,
                canvas: {
                    ...state.canvas,
                    bySessionId: {
                        ...state.canvas.bySessionId,
                        [key]: {
                            ...existing,
                            slot,
                            ...(typeof action.name === "string" && (existingRev <= rev) ? { name: action.name } : {}),
                            // Events may have beaten the snapshot; never regress.
                            latestRev: Math.max(existingRev, rev),
                            ...(nextDrawEventSeq > 0 ? { drawEventSeq: nextDrawEventSeq } : {}),
                            ...(clearStaleData ? { dataPayload: null, dataPatch: null, dataEventSeq: 0 } : {}),
                            note: existingRev > rev || !hasMetadata ? existing.note : (typeof action.note === "string" ? action.note : existing.note || ""),
                            sizeBytes: existingRev > rev || !hasMetadata ? existing.sizeBytes : (Number.isFinite(Number(action.sizeBytes)) ? Number(action.sizeBytes) : existing.sizeBytes ?? null),
                            responseContract: existingRev > rev || !hasMetadata
                                ? (existing.responseContract ?? null)
                                : (action.responseContract && typeof action.responseContract === "object" ? action.responseContract : null),
                            snapshotLoaded: true,
                        },
                    },
                },
            };
        }

        // Continuity break (windowed bulk reload replaced gap-free replay):
        // the memoized snapshot can no longer be trusted — re-take on next need.
        case "canvas/snapshotInvalidate": {
            const sessionId = String(action.sessionId || "").trim();
            const existing = state.canvas.bySessionId[sessionId];
            if (!sessionId || !existing?.snapshotLoaded) return state;
            // Slots 2-10 of the same session invalidate with slot 1: the flag
            // that gates re-take lives on the slot-1 entry.
            return {
                ...state,
                canvas: {
                    ...state.canvas,
                    bySessionId: {
                        ...state.canvas.bySessionId,
                        [sessionId]: { ...existing, snapshotLoaded: false },
                    },
                },
            };
        }

        case "files/htmlViewMode":
            return {
                ...state,
                files: {
                    ...state.files,
                    htmlViewMode: action.mode === "source" ? "source" : "rendered",
                },
            };

        case "files/htmlFitWidth":
            return {
                ...state,
                files: {
                    ...state.files,
                    htmlFitWidth: Boolean(action.enabled),
                },
            };

        // Clamped here rather than at the call site so every entry point —
        // buttons, keyboard, a restored profile — lands in the same range.
        case "files/htmlZoom": {
            const requested = Number(action.zoom);
            const zoom = Number.isFinite(requested)
                ? Math.min(3, Math.max(0.5, Math.round(requested * 100) / 100))
                : 1;
            return { ...state, files: { ...state.files, htmlZoom: zoom } };
        }

        case "files/clearMarks":
            return { ...state, files: { ...state.files, markedIds: [] } };

        case "files/selectGlobal":
            return {
                ...state,
                files: {
                    ...state.files,
                    selectedArtifactId: action.artifactId || null,
                },
                ui: {
                    ...state.ui,
                    scroll: {
                        ...state.ui.scroll,
                        filePreview: 0,
                    },
                },
            };

        case "files/previewLoading": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: action.filename || null,
            };
            const previews = {
                ...(current.previews || {}),
                [action.filename]: {
                    ...(current.previews?.[action.filename] || {}),
                    loading: true,
                    error: null,
                },
            };
            bySessionId[action.sessionId] = {
                ...current,
                previews,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/previewLoaded": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: action.filename || null,
            };
            const previews = {
                ...(current.previews || {}),
                [action.filename]: {
                    loading: false,
                    error: null,
                    content: action.content || "",
                    contentType: action.contentType || "text/plain",
                    renderMode: action.renderMode || "text",
                    isBinary: action.isBinary === true,
                    sizeBytes: Number.isFinite(action.sizeBytes) ? action.sizeBytes : null,
                    uploadedAt: action.uploadedAt || "",
                    source: action.source || "agent",
                },
            };
            bySessionId[action.sessionId] = {
                ...current,
                previews,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/previewError": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: action.filename || null,
            };
            const previews = {
                ...(current.previews || {}),
                [action.filename]: {
                    ...(current.previews?.[action.filename] || {}),
                    loading: false,
                    error: action.error || "Failed to load file preview",
                },
            };
            bySessionId[action.sessionId] = {
                ...current,
                previews,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/downloaded": {
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: action.filename || null,
            };
            const downloads = {
                ...(current.downloads || {}),
                [action.filename]: {
                    localPath: action.localPath || null,
                    downloadedAt: action.downloadedAt || Date.now(),
                },
            };
            bySessionId[action.sessionId] = {
                ...current,
                downloads,
            };
            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                },
            };
        }

        case "files/deleted": {
            // Fall through to the existing handling, but drop the deleted id
            // from the marks first so a bulk delete cannot leave phantoms.
            state = {
                ...state,
                files: {
                    ...state.files,
                    markedIds: (state.files.markedIds || [])
                        .filter((id) => id !== `${action.sessionId}/${action.filename}`),
                },
            };
            const bySessionId = cloneFilesBySessionId(state.files.bySessionId);
            const current = bySessionId[action.sessionId] || {
                entries: [],
                previews: {},
                downloads: {},
                selectedFilename: null,
            };
            const entries = normalizeArtifactEntries(current.entries).filter((entry) => entry.filename !== action.filename);
            const nextSelectedFilename = current.selectedFilename === action.filename
                ? (entries[0]?.filename || null)
                : current.selectedFilename;
            const { [action.filename]: _deletedPreview, ...previews } = current.previews || {};
            const { [action.filename]: _deletedDownload, ...downloads } = current.downloads || {};
            const deletedArtifactId = action.sessionId && action.filename
                ? `${action.sessionId}/${action.filename}`
                : null;

            bySessionId[action.sessionId] = {
                ...current,
                entries,
                previews,
                downloads,
                selectedFilename: nextSelectedFilename,
            };

            return {
                ...state,
                files: {
                    ...state.files,
                    bySessionId,
                    selectedArtifactId: state.files.selectedArtifactId === deletedArtifactId
                        ? (nextSelectedFilename ? `${action.sessionId}/${nextSelectedFilename}` : null)
                        : state.files.selectedArtifactId,
                },
                ui: {
                    ...state.ui,
                    scroll: {
                        ...state.ui.scroll,
                        filePreview: 0,
                    },
                },
            };
        }

        case "files/fullscreen":
            return {
                ...state,
                files: {
                    ...state.files,
                    fullscreen: Boolean(action.fullscreen),
                },
                ui: Boolean(action.fullscreen)
                    ? {
                        ...state.ui,
                        focusRegion: "inspector",
                        fullscreenPane: null,
                    }
                    : state.ui,
            };

        case "files/filter":
            return {
                ...state,
                files: {
                    ...state.files,
                    filter: {
                        ...normalizeFilesFilter(state.files.filter),
                        ...normalizeFilesFilter(action.filter),
                    },
                    ...(normalizeFilesFilter(action.filter).scope === "selectedSession"
                        ? {}
                        : {
                            selectedArtifactId: state.files.selectedArtifactId || null,
                        }),
                },
                ui: {
                    ...state.ui,
                    scroll: {
                        ...state.ui.scroll,
                        filePreview: 0,
                    },
                },
            };

        case "logs/config":
            return {
                ...state,
                logs: {
                    ...state.logs,
                    available: Boolean(action.available),
                    availabilityReason: action.availabilityReason || state.logs.availabilityReason,
                },
            };

        case "logs/tailing":
            return {
                ...state,
                logs: {
                    ...state.logs,
                    tailing: Boolean(action.tailing),
                },
            };

        case "logs/filter":
            return {
                ...state,
                logs: {
                    ...state.logs,
                    filter: {
                        ...state.logs.filter,
                        ...(action.filter || {}),
                    },
                },
            };

        case "logs/set":
            return {
                ...state,
                logs: {
                    ...state.logs,
                    entries: normalizeLogEntries(action.entries),
                },
            };

        case "logs/append": {
            const newEntries = (Array.isArray(action.entries) ? action.entries : [action.entry]).filter(Boolean);
            if (newEntries.length === 0) return state;
            const combined = [...(state.logs.entries || []), ...newEntries];
            const capped = combined.length > 1000 ? combined.slice(-1000) : combined;
            return {
                ...state,
                logs: {
                    ...state.logs,
                    entries: capped,
                },
            };
        }

        default:
            return state;
    }
}
