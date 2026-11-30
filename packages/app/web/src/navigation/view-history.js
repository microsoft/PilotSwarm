// Only navigation references are persisted: never drafts, transcripts or file contents.
import { isCanvasSlot } from "pilotswarm/ui-core";
export const VIEW_HISTORY_LIMIT = 10;
export const MOBILE_PANES = ["workspace", "inspector", "activity", "canvas"];
const text = value => typeof value === "string" && value.length <= 1024 ? value : null;
const SIDE_TABS = ["canvas", "workspace", "workflow"];
const WORKFLOW_TAB_VIEWS = ["definition", "workflows", "list"];
/**
 * Review UI-D3: the Workflow tab's context of a view (the session that owns its Workflows, the Workflow it shows, its
 * definition and Definition | Workflows | Run view), kept apart from the highlighted row. References only; null without an owner.
 */
function cleanWorkflowTab(value) {
    const ownerId = value && typeof value === "object" ? text(value.ownerId) : null;
    if (!ownerId) return null;
    // Review header-two-rows F5: and the session definition chosen (a list's definition, with no Workflow remembered).
    return { ownerId, workflowId: text(value.workflowId), definition: text(value.definition), sessionDefinitionId: text(value.sessionDefinitionId),
        view: WORKFLOW_TAB_VIEWS.includes(value.view) ? value.view : null };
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
    return { workflowId: tab.workflowId, definition: tab.definition, sessionDefinitionId: tab.sessionDefinitionId ?? null, view: tab.view };
}
/**
 * Review UI-D3: after a reload, the Workflow tab context the tab's saved current view had, when that view is of the
 * session now active and its owner's tab has nothing chosen in this page yet: { ownerId, patch }; else null. Pure.
 */
export function workflowTabOnReload(entry, state) {
    const tab = entry && entry.mode === "workspace" ? cleanWorkflowTab(entry.workflowTab) : null;
    if (!tab || !entry.sessionId || entry.sessionId !== state?.sessions?.activeSessionId) return null;
    if (state.ui?.workflowTabs?.[tab.ownerId]) return null;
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
/**
 * The Workflow tab's screen in a view: "definition", "list" (the Workflows list) or "run" (a Workflow), as the tab shows
 * it; null without a tab context. UX test 2026-11-30: each screen is a place of its own for Back and Forward, while a
 * choice within one screen (another definition, another Workflow) is not.
 */
export function workflowScreen(tab) {
    if (!tab) return null;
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
    return {
        get entries() { return entries; }, get index() { return index; },
        get current() { return entries[index]; },
        destination(delta) { return entries[index + delta] || null; },
        replace(view) { if (index >= 0) entries[index] = cleanView(view); },
        visit(view) {
            const next = cleanView(view); if (!next) return false;
            if (entries[index] && viewKey(entries[index]) === viewKey(next)) { entries[index] = next; return false; }
            entries = [...entries.slice(0, index + 1), next].slice(-VIEW_HISTORY_LIMIT);
            index = entries.length - 1; return true;
        },
        move(delta) { if (![-1, 1].includes(delta) || !entries[index + delta]) return null; index += delta; return entries[index]; },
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
