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
        runId: text(value.runId) };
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
/** The ui/workflowTab patch that shows a view's Workflow tab context again. */
export function workflowTabPatch(tab) {
    // Review ux-tester-fixes 2: a view taken before anything was chosen in the tab shows the screen it showed then.
    const view = tab.view ?? { definition: "definition", list: "list", run: "workflows" }[tab.screen] ?? null;
    // Round 3 (B): a Run shows the Workflow it rendered, also one shown from the session list with nothing kept in the tab.
    const workflowId = tab.screen === "run" && tab.runId ? tab.runId : tab.workflowId;
    return { workflowId, definition: tab.definition, sessionDefinitionId: tab.sessionDefinitionId ?? null, view,
        sessionRevision: tab.sessionRevision ?? null };
}
/**
 * Review UI-D3: after a reload, the Workflow tab context the tab's saved current view had, when that view is of the
 * session now active and its owner's tab has nothing chosen in this page yet: { ownerId, patch }; else null. Pure.
 */
export function workflowTabOnReload(entry, state) {
    const tab = entry && entry.mode === "workspace" ? cleanWorkflowTab(entry.workflowTab) : null;
    if (!tab || !entry.sessionId || entry.sessionId !== state?.sessions?.activeSessionId) return null;
    if (state.ui?.workflowTabs?.[tab.ownerId]) return null;
    // Nothing was chosen in it then: the tab decides again (review ux-tester-fixes 2: a view now names its screen).
    if (!tab.view && !tab.workflowId && !tab.definition && !tab.sessionDefinitionId && tab.sessionRevision === null) return null;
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
    };
}
/** Round 3 (B): the Workflow a place shows in its Run (the one rendered; a legacy place's remembered one), or null. */
export function workflowStopRunId(tab) {
    if (!tab) return null;
    return tab.runId ?? (workflowScreen(tab) === "run" ? tab.workflowId ?? null : null);
}
/** Round 3 (B): a place that can no longer be shown: its Run's Workflow, or the Workflow row it selected, is known gone. */
export function staleViewEntry(entry, goneIds) {
    if (!entry || entry.mode !== "workspace" || !Array.isArray(goneIds) || !goneIds.length) return false;
    const runId = workflowStopRunId(entry.workflowTab);
    return Boolean((runId && goneIds.includes(runId)) || (entry.workflowRowId && goneIds.includes(entry.workflowRowId)));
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
 * shown and merges places next to each other that are now the same, keeping the newest snapshot (`at`) and the current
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
    // Round 3 (B): when each place's snapshot was taken in this page (a count; places read from storage are the oldest), so a
    // merge keeps the newest. A snapshot the same as the place it refreshes keeps that place.
    let clock = 0;
    const taken = new WeakMap();
    const stamp = (view, prior = null) => {
        const next = cleanView(view);
        if (!next) return next;
        if (prior && JSON.stringify(next) === JSON.stringify(prior)) return prior;
        taken.set(next, ++clock);
        return next;
    };
    const age = entry => taken.get(entry) ?? 0;
    return {
        get entries() { return entries; }, get index() { return index; },
        get current() { return entries[index]; },
        /** When a place's snapshot was taken (0: read from storage). */
        takenAt(entry) { return age(entry); },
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
         * Review ux-tester-fixes 2, round 3 (B): drop the places that can no longer be shown (`stale(entry)`, e.g. a deleted
         * Workflow's Run), other than the current one (reconciled to what is shown before this), and merge places next to
         * each other that are now the same: the merged place keeps the newest snapshot, and the current place is the merged
         * one. True when it changed anything.
         */
        prune(stale) {
            const groups = [];
            entries.forEach((entry, position) => {
                const current = position === index;
                if (!current && stale(entry)) return;
                const last = groups.at(-1);
                if (last && viewKey(last.entry) === viewKey(entry)) {
                    // The current place is what is shown now (reconciled just before): the newest of all; else the newer.
                    if (current || (!last.current && age(entry) >= age(last.entry))) last.entry = entry;
                    last.current ||= current;
                    last.size += 1;
                    return;
                }
                groups.push({ entry, current, size: 1 });
            });
            if (groups.length === entries.length) return false;
            entries = groups.map(group => group.entry);
            index = Math.max(0, groups.findIndex(group => group.current));
            return true;
        },
        serialize() { return JSON.stringify({ version: 1, entries, index }); },
    };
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
