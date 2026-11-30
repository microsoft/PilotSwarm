// Only navigation references are persisted: never drafts, transcripts or file contents.
import { isCanvasSlot } from "pilotswarm/ui-core";
export const VIEW_HISTORY_LIMIT = 10;
export const MOBILE_PANES = ["workspace", "inspector", "activity", "canvas"];
const text = value => typeof value === "string" && value.length <= 1024 ? value : null;
const SIDE_TABS = ["canvas", "workspace", "workflow"];
const WORKFLOW_TAB_VIEWS = ["definition", "workflows", "list"];
const WORKFLOW_SCREENS = ["definition", "list", "run"];
/**
 * Review UI-D3: the Workflow tab's context of a view (the session that owns its Workflows, the Workflow it shows, its
 * definition and Definition | Workflows | Run view), kept apart from the highlighted row. References only; null without an owner.
 */
function cleanWorkflowTab(value) {
    const ownerId = value && typeof value === "object" ? text(value.ownerId) : null;
    if (!ownerId) return null;
    // Review header-two-rows F5: and the session definition chosen (a list's definition, with no Workflow remembered).
    // Review ux-tester-fixes 8: and the revision chosen in its Definition view. 2: and the screen it showed (workflowScreen).
    const revision = value.sessionRevision === "newest" || Number.isSafeInteger(value.sessionRevision) ? value.sessionRevision : null;
    return { ownerId, workflowId: text(value.workflowId), definition: text(value.definition), sessionDefinitionId: text(value.sessionDefinitionId),
        view: WORKFLOW_TAB_VIEWS.includes(value.view) ? value.view : null, sessionRevision: revision,
        screen: WORKFLOW_SCREENS.includes(value.screen) ? value.screen : null,
        // Review ux-tester-fixes round 3 (B): the Workflow the tab rendered (its Run), apart from the one it remembers.
        runId: text(value.runId),
        // Round 5 (B): the first stage's Definition view: the child (a version or a draft) it showed.
        definitionChild: text(value.definitionChild) };
}
/**
 * Review UI-F2: the session a reload's startup view can be taken for: the active session once its row is loaded and no deep
 * link is still resolving; else null. A stored profile can select a session before the catalog answers, and a view taken
 * then has no Workflow tab context (that needs the session's row). Pure.
 */
export function reloadReadySessionId(state) {
    const sessions = state?.sessions;
    const id = sessions?.activeSessionId ?? null;
    if (!id || !sessions.byId?.[id]) return null;
    return sessions.navigationIntent?.status === "pending" ? null : id;
}
/**
 * Review ux-tester-fixes round 4 (B): the Workflow tab's context a place keeps: the tab's own state (`tab`, what it
 * remembers), with the screen and Run it rendered and the definition and revision it RESOLVED and displayed (`shown`, as
 * its renderer reported them: `field` names the tab field the definition is kept in), so Back shows that definition even
 * if another one has become the default since. Pure.
 */
export function workflowTabSnapshot({ ownerId, tab = null, shown = null }) {
    if (!ownerId) return null;
    // The view is the one its screen shows (as workflowTabPatch restores it), so a place restored and taken again is the same.
    const view = { definition: "definition", list: "list", run: "workflows" }[shown?.screen] ?? tab?.view ?? null;
    const snapshot = { ownerId, workflowId: tab?.workflowId ?? null, definition: tab?.definition ?? null,
        sessionDefinitionId: tab?.sessionDefinitionId ?? null, view, sessionRevision: tab?.sessionRevision ?? null,
        screen: shown?.screen ?? null, runId: shown?.runId ?? null, definitionChild: null };
    if (typeof shown?.definitionId === "string" && shown.definitionId) {
        if (shown.field === "sessionDefinitionId") {
            snapshot.sessionDefinitionId = shown.definitionId;
            if (Number.isSafeInteger(shown.revision)) snapshot.sessionRevision = shown.revision;
        } else if (shown.field === "definition") {
            snapshot.definition = shown.definitionId;
            // Round 5 (B): and the child (the version or draft) its Definition view showed.
            if (typeof shown.child === "string" && shown.child) snapshot.definitionChild = shown.child;
        }
    }
    return snapshot;
}
/** The ui/workflowTab patch that shows a view's Workflow tab context again. */
export function workflowTabPatch(tab) {
    // Review ux-tester-fixes 2, round 4 (B): the screen the place showed wins over the tab's own view then (a list shown
    // because its Run was not found stays a list, even once that Workflow is found); a place with no screen (older) keeps
    // its view.
    const view = { definition: "definition", list: "list", run: "workflows" }[tab.screen] ?? tab.view ?? null;
    // Round 3 (B): a Run shows the Workflow it rendered, also one shown from the session list with nothing kept in the tab.
    const workflowId = tab.screen === "run" && tab.runId ? tab.runId : tab.workflowId;
    // Round 5 (B): the first stage's child shown (a version or a draft) is shown again; its version choice follows it.
    const child = tab.definitionChild ? { definitionChild: tab.definitionChild, versionChild: null } : {};
    return { workflowId, definition: tab.definition, sessionDefinitionId: tab.sessionDefinitionId ?? null, view,
        sessionRevision: tab.sessionRevision ?? null, ...child };
}
/**
 * Review UI-D3: after a reload, the Workflow tab context the tab's saved current view had, when that view is of the
 * session now active and its owner's tab has nothing chosen in this page yet: { ownerId, patch }; else null. Pure.
 */
export function workflowTabOnReload(entry, state) {
    const tab = entry && entry.mode === "workspace" ? cleanWorkflowTab(entry.workflowTab) : null;
    if (!tab || !entry.sessionId || entry.sessionId !== state?.sessions?.activeSessionId) return null;
    if (state.ui?.workflowTabs?.[tab.ownerId]) return null;
    // Nothing was chosen or shown in it then: the tab decides again (review ux-tester-fixes 2 and round 4 B: the screen and
    // Run it showed count, as for Back).
    if (!tab.screen && !tab.runId && !tab.view && !tab.workflowId && !tab.definition && !tab.sessionDefinitionId && tab.sessionRevision === null) return null;
    return { ownerId: tab.ownerId, patch: workflowTabPatch(tab) };
}
export function cleanView(value) {
    if (!value || !["workspace", "moa", "admin", "budget"].includes(value.mode)) return null;
    return {
        mode: value.mode, sessionId: text(value.sessionId),
        dashboardId: text(value.dashboardId), panelId: text(value.panelId),
        moaZen: value.moaZen === true,
        canvasOpen: value.canvasOpen === true, canvasMaximized: value.canvasMaximized === true,
        canvasZen: value.canvasZen === true,
        canvasSlot: isCanvasSlot(value.canvasSlot) ? value.canvasSlot : 1,
        diagnosticsOpen: value.diagnosticsOpen === true,
        artifactSessionId: text(value.artifactSessionId), artifactFilename: text(value.artifactFilename),
        // Workflow Simplified (review UI-8): the Workflow row selected under its session, and the right block's tab.
        workflowRowId: text(value.workflowRowId),
        sidePaneTab: SIDE_TABS.includes(value.sidePaneTab) ? value.sidePaneTab : "canvas",
        // Review UI-D3: the Workflow tab's context, restored with the view (choosing in the tab is not a visit).
        workflowTab: cleanWorkflowTab(value.workflowTab),
        // A phone's full-screen artifact preview; false for the desktop pane.
        artifactFullscreen: value.artifactFullscreen === true,
        // The phone's screen within the workspace; null on the desktop.
        mobilePane: MOBILE_PANES.includes(value.mobilePane) ? value.mobilePane : null,
        // Review ux-tester-fixes round 4 (B): when the place's snapshot was taken (createViewHistory's count, kept in storage
        // so a reload still knows the newest); null until a history takes it.
        seq: Number.isSafeInteger(value.seq) && value.seq > 0 ? value.seq : null,
    };
}
/** Round 3 (B): the Workflow a place shows in its Run (the one rendered; a legacy place's remembered one), or null. */
export function workflowStopRunId(tab) {
    if (!tab) return null;
    return tab.runId ?? (workflowScreen(tab) === "run" ? tab.workflowId ?? null : null);
}
/**
 * Round 4 (B): a place once some Workflows are known gone: null for a Run whose Workflow is gone (it cannot be shown); any
 * other place stays, under its owner, without the gone Workflow's row or remembered Run (a new object); else the place.
 */
export function reviseViewEntry(entry, goneIds) {
    if (!entry || entry.mode !== "workspace" || !Array.isArray(goneIds) || !goneIds.length) return entry;
    const tab = entry.workflowTab;
    const gone = id => Boolean(id) && goneIds.includes(id);
    if (tab && workflowScreen(tab) === "run" && gone(workflowStopRunId(tab))) return null;
    if (!gone(entry.workflowRowId) && !gone(tab?.workflowId) && !gone(tab?.runId)) return entry;
    return { ...entry, workflowRowId: gone(entry.workflowRowId) ? null : entry.workflowRowId,
        workflowTab: tab ? { ...tab, workflowId: gone(tab.workflowId) ? null : tab.workflowId, runId: gone(tab.runId) ? null : tab.runId } : tab };
}
/**
 * The Workflow tab's screen in a view: "definition", "list" (the Workflows list) or "run" (a Workflow), as the tab shows
 * it; null without a tab context. UX test 2026-11-30: each screen is a place of its own for Back and Forward, while a
 * choice within one screen (another definition, another Workflow) is not.
 */
export function workflowScreen(tab) {
    if (!tab) return null;
    // Review ux-tester-fixes 2: the screen the person saw, as the view took it (the tab's own state may say nothing).
    if (WORKFLOW_SCREENS.includes(tab.screen)) return tab.screen;
    if (tab.view === "definition") return "definition";
    if (tab.view === "list") return "list";
    if (tab.view === "workflows") return tab.workflowId ? "run" : "list";
    return tab.workflowId ? "run" : "definition";
}
export function viewKey(view) {
    if (view.mode === "moa") return JSON.stringify([view.mode, view.dashboardId, view.moaZen]);
    if (view.mode !== "workspace") return view.mode;
    return JSON.stringify([view.mode, view.sessionId, view.canvasOpen,
        view.canvasOpen ? view.canvasSlot : null, view.canvasMaximized, view.canvasZen,
        view.diagnosticsOpen, view.artifactSessionId, view.artifactFilename,
        view.workflowRowId ?? null, view.canvasOpen ? view.sidePaneTab ?? "canvas" : null,
        // A phone's full-screen preview covers the screen under it: the same
        // preview over chat or over the Files tab is one place.
        view.artifactFullscreen === true ? null : view.mobilePane || null,
        view.artifactFullscreen === true, workflowScreen(view.workflowTab)]);
}
/**
 * The portal's Back and Forward places (at most VIEW_HISTORY_LIMIT), each a view (cleanView) keyed by viewKey. Round 3 (B):
 * a visit adds a place only when its key differs from the current one (else it refreshes the current snapshot);
 * `replace` refreshes the current place (reconcile: what is shown now); `prune` drops the places that can no longer be
 * shown and merges places next to each other that are now the same, keeping the newest snapshot (`seq`) and the current
 * place on the merged one. Pure apart from its own state.
 */
export function createViewHistory(saved) {
    let entries = [], index = -1;
    try {
        const parsed = JSON.parse(saved);
        if (parsed?.version === 1 && Array.isArray(parsed.entries) && parsed.entries.length <= VIEW_HISTORY_LIMIT
            && Number.isInteger(parsed.index) && parsed.index >= 0 && parsed.index < parsed.entries.length) {
            const cleaned = parsed.entries.map(cleanView);
            if (cleaned.every(Boolean)) { entries = cleaned; index = parsed.index; }
        }
    } catch { /* Bad or unavailable storage starts with an empty history. */ }
    // Round 4 (B): when each place's snapshot was taken (`seq`, a count kept in storage), so a merge keeps the newest after a
    // reload too. Places stored before it had one are taken in their order. A snapshot the same as the place it refreshes
    // keeps that place (and its count).
    entries = entries.map((entry, position) => (entry.seq === null ? { ...entry, seq: position + 1 } : entry));
    let clock = entries.reduce((most, entry) => Math.max(most, entry.seq), 0);
    const content = entry => JSON.stringify({ ...entry, seq: null });
    const stamp = (view, prior = null) => {
        const next = cleanView(view);
        if (!next) return next;
        if (prior && content(next) === content(prior)) return prior;
        return { ...next, seq: ++clock };
    };
    return {
        get entries() { return entries; }, get index() { return index; },
        get current() { return entries[index]; },
        /** When a place's snapshot was taken (its count). */
        takenAt(entry) { return entry?.seq ?? 0; },
        destination(delta) { return entries[index + delta] || null; },
        replace(view) {
            if (index < 0) return false;
            const next = stamp(view, entries[index]);
            if (!next || next === entries[index]) return false;
            entries[index] = next;
            return true;
        },
        visit(view) {
            const prior = entries[index] ?? null;
            const next = stamp(view, prior); if (!next) return false;
            if (prior && viewKey(prior) === viewKey(next)) { entries[index] = next; return false; }
            entries = [...entries.slice(0, index + 1), next].slice(-VIEW_HISTORY_LIMIT);
            index = entries.length - 1; return true;
        },
        move(delta) { if (![-1, 1].includes(delta) || !entries[index + delta]) return null; index += delta; return entries[index]; },
        /**
         * Review ux-tester-fixes 2, rounds 3 and 4 (B): each place as `revise(entry)` says (null: it can no longer be shown,
         * e.g. a deleted Workflow's Run; a new object: it stays, changed), other than the current one, which is never
         * dropped (it was reconciled to what is shown before this); then places next to each other that are now the same
         * merge. Round 5: the merged place is the newest snapshot (the highest count), wherever the current place was; the
         * current place is the merged one. True when it changed anything.
         */
        prune(revise) {
            const groups = [];
            let changed = false;
            entries.forEach((entry, position) => {
                const current = position === index;
                let next = revise(entry);
                if (next === null && !current) { changed = true; return; }
                if (next === null) next = entry;
                if (next !== entry) changed = true;
                const last = groups.at(-1);
                if (last && viewKey(last.entry) === viewKey(next)) {
                    // Round 5 (B): the payload is the newest snapshot, wherever the cursor is; the cursor only says
                    // which merged place is current.
                    if (next.seq > last.entry.seq) last.entry = next;
                    last.current ||= current;
                    changed = true;
                    return;
                }
                groups.push({ entry: next, current });
            });
            if (!changed) return false;
            entries = groups.map(group => group.entry);
            index = Math.max(0, groups.findIndex(group => group.current));
            return true;
        },
        serialize() { return JSON.stringify({ version: 1, entries, index }); },
    };
}

/**
 * Rounds 3 and 4 (B), before Back and Forward are offered or used: the current place is reconciled to what is shown
 * (`shown`; `whole`: always refreshed, as before a move; else only when the screen changed, so a reload's fresh tab state
 * does not overwrite the place it restored), then the places are revised for the Workflows known gone and merged
 * (prune). True when anything changed.
 */
export function settleViewHistory(history, shown, goneIds, { whole = false } = {}) {
    let changed = false;
    if (shown && history.current && (whole || viewKey(shown) !== viewKey(history.current))) changed = history.replace(shown);
    return history.prune(entry => reviseViewEntry(entry, goneIds)) || changed;
}

/**
 * Round 5 (B): the startup view (a reload, a deep link) over the saved current place. When it is that place but for the
 * Workflow tab, the saved tab context stands (it was just restored; the tab's renderer may still report what it showed
 * before the restore) and only the rest of the view is refreshed; the settle reconciles the screen if the restore could
 * not show it. So a reload never drops Forward, nor keeps a report from before the restore. Anything else is a visit.
 * True when it added a place or changed the current one.
 */
export function recordStartupView(history, view) {
    const current = history.current;
    if (current && view && viewKey({ ...view, workflowTab: current.workflowTab }) === viewKey(current)) {
        return history.replace({ ...view, workflowTab: current.workflowTab });
    }
    return history.visit(view);
}

export function navigationShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.repeat || event.isComposing
        || event.getModifierState?.("AltGraph")) return 0;
    const target = event.target;
    // The composer keeps a draft per session, so navigation is safe while it
    // is focused. Other editors (search, settings, etc.) retain native input.
    if (!target?.matches?.('textarea.ps-prompt-input')
        && (target?.isContentEditable || target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]'))) return 0;
    // Option changes event.key on macOS; code keeps the physical +/- keys
    // usable. Accept the unshifted = key as well as Shift+= and the numpad.
    if (["Minus", "NumpadSubtract"].includes(event.code) || event.key === "-") return -1;
    if (["Equal", "NumpadAdd"].includes(event.code) || event.key === "+" || event.key === "=") return 1;
    return 0;
}
