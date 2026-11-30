import React from "react";
import { useControllerSelector } from "pilotswarm/ui-react";
import {
    activeMoaDashboard, normalizeMoa, moaLeaves, selectArtifactPaneShown, selectWorkflowTabContext, sessionDisplayTitle, updateMoaDashboard,
    workflowHighlightedSessionId, workflowRowTitle, workflowTabScreenOf,
} from "pilotswarm/ui-core";
import {
    cleanView, createViewHistory, navigationShortcut, recordStartupView, reloadReadySessionId, settleViewHistory, viewKey, workflowTabOnReload,
    workflowTabPatch,
    workflowTabSnapshot,
} from "./view-history.js";

function capture(controller, moa) {
    const s = controller.getState(), dashboard = activeMoaDashboard(normalizeMoa(s.ui.moa));
    // A desktop artifact opens in the right pane; a phone shows it full screen
    // over everything, and that is a destination of its own too.
    const paneShown = selectArtifactPaneShown(s);
    const fullscreenShown = !paneShown && Boolean(s.files.fullscreen && s.files.selectedArtifactId);
    const artifact = paneShown || fullscreenShown ? s.files.selectedArtifactId : null;
    const separator = artifact?.indexOf("/") ?? -1;
    return cleanView({
        mode: moa.active ? "moa" : s.admin.visible ? "admin" : s.ui.budgetOpen ? "budget" : "workspace",
        sessionId: s.sessions.activeSessionId, dashboardId: dashboard.id, panelId: dashboard.focusedPanelId,
        moaZen: moa.zen, canvasOpen: s.ui.canvasOpen, canvasSlot: s.ui.canvasSlot || 1,
        canvasMaximized: s.ui.canvasMaximized, canvasZen: s.ui.canvasZen, diagnosticsOpen: s.ui.diagnosticsOpen,
        artifactSessionId: separator >= 0 ? artifact.slice(0, separator) : null,
        artifactFilename: separator >= 0 ? artifact.slice(separator + 1) : null,
        artifactFullscreen: fullscreenShown,
        mobilePane: controller.mobileView?.get() || null,
        // Review UI-8: a Workflow selected under its session is its own view, as is the right block's tab.
        workflowRowId: workflowRowOf(s), sidePaneTab: s.ui.sidePaneTab,
        // Review UI-D3: the Workflow tab's context (the Workflow it shows, its definition and view), apart from the row.
        workflowTab: workflowTabOf(s),
    });
}
/**
 * The Workflow tab's context for the active session: its owner's tab state (what it remembers) and the place it shows.
 * Review ux-tester-fixes round 3 (B): the place is what the tab rendered (ui/workflowTabShown: its screen, the Workflow its
 * Run shows, its definition and revision), by the same rule (workflowTabScreenOf); a tab not rendered yet is resolved by
 * that rule from its context (a Workflow shown from the session list, not known gone). Null without an owner.
 */
function workflowTabOf(state) {
    const context = selectWorkflowTabContext(state);
    const ownerId = context.ownerId;
    if (!ownerId) return null;
    const tab = state.ui.workflowTabs?.[ownerId] ?? null;
    const gone = state.sessions.goneIds ?? [];
    const contextRun = context.workflowId && !gone.includes(context.workflowId) ? context.workflowId : null;
    const shown = state.ui.workflowTabsShown?.[ownerId] ?? workflowTabScreenOf({ tabView: tab?.view ?? null, runId: contextRun });
    // Round 4 (B): with the definition and revision the tab resolved and displayed.
    return workflowTabSnapshot({ ownerId, tab, shown });
}
/** The Workflow row selected under the active session, or null. */
function workflowRowOf(state) {
    const id = workflowHighlightedSessionId(state.sessions);
    return id && id !== state.sessions.activeSessionId ? id : null;
}
const PHONE_PANE_LABELS = { inspector: "Diagnostics", activity: "Activity", canvas: "Canvas" };
function label(view, state) {
    if (!view) return "";
    if (view.mode === "moa") return normalizeMoa(state.ui.moa).dashboards.find(d => d.id === view.dashboardId)?.name || "Unavailable dashboard";
    if (view.mode === "admin") return "Settings";
    if (view.mode === "budget") return "Budget";
    const session = state.sessions.byId[view.sessionId];
    const title = (session && sessionDisplayTitle(session, state.agentTitles)) || "Session";
    if (view.artifactFullscreen && view.artifactFilename) return `${title} · ${view.artifactFilename}`;
    if (view.mobilePane && PHONE_PANE_LABELS[view.mobilePane]) return `${title} · ${PHONE_PANE_LABELS[view.mobilePane]}`;
    // Review UI-8: a Workflow view is named as one, never "Canvas N".
    const workflow = view.workflowRowId && state.sessions.byId[view.workflowRowId]
        ? workflowRowTitle(state.sessions.byId, state.sessions.byId[view.workflowRowId], state.ui.workflowViews) : null;
    if (workflow) return `${title} · Workflow ${workflow}`;
    if (view.artifactFilename) return `${title} · ${view.artifactFilename}`;
    if (view.canvasOpen && view.sidePaneTab === "workflow") return `${title} · Workflows`;
    if (view.canvasOpen && view.sidePaneTab === "workspace") return `${title} · Workspace`;
    return view.canvasOpen ? `${title} · Canvas ${view.canvasSlot}` : title;
}

export function useViewNavigation(controller, moa) {
    const latest = React.useRef(moa); latest.current = moa;
    const scope = useControllerSelector(controller, s => {
        const p = s.auth?.principal;
        return p && (p.subject || p.email) && s.ui.moaLoaded ? JSON.stringify([p.provider || "", p.subject || p.email]) : null;
    });
    const data = React.useRef(null), generation = React.useRef(0), gesture = React.useRef(null);
    // Review UI-F2: the saved current view of a reload, kept until the initial session is resolved (selected, its row loaded,
    // no deep link still resolving; the catalog may answer after the profile), then applied once for that session unless a
    // choice made meanwhile supersedes it.
    const reloadCandidate = React.useRef(null);
    // Round 5 (B): the startup view (a reload, a deep link) is taken in the layout effect of the commit after its Workflow
    // tab context is restored, once the tab (rendered under this hook) has reported the screen it now shows; never from
    // its report of before the restore (a different screen would be taken as a visit and drop Forward).
    const startup = React.useRef(false);
    const [, redraw] = React.useReducer(n => n + 1, 0);
    const createdSessionId = useControllerSelector(controller, s => s.ui.revealedCreatedSessionId);
    const readySessionId = useControllerSelector(controller, reloadReadySessionId);
    // Round 3 (B): what the Workflow tab rendered, and the Workflows known gone, settle the places (below) when they change.
    useControllerSelector(controller, s => s.ui.workflowTabsShown);
    useControllerSelector(controller, s => s.sessions.goneIds);
    const publish = React.useCallback(() => {
        const current = data.current;
        if (!current) return;
        try { sessionStorage.setItem(current.key, current.history.serialize()); } catch { /* In-memory navigation still works. */ }
        redraw();
    }, []);
    React.useEffect(() => {
        if (!scope) { data.current = null; return; }
        const key = `pilotswarm.view-history.v1:${scope}`;
        let saved; try { saved = sessionStorage.getItem(key); } catch {}
        const history = createViewHistory(saved);
        // A reload, or a link into the portal, lands in steps: first a
        // workspace with no session (or the one the profile last saved),
        // then the linked session, then its artifact or canvas. None of the
        // steps is a place: recording one would push the saved history on.
        // With a saved history, a deep link's view is recorded once it has
        // landed; it refreshes the saved stop when it is the same place.
        //
        // Review UI-D3 and UI-F2: the saved current view also brings back the Workflow tab context it had, for the session
        // the page opens on; that waits until the initial session is resolved (reloadReadySessionId), and the startup view
        // is recorded only then.
        const savedEntry = history.current ?? null;
        const reloadTab = () => {
            const reloaded = workflowTabOnReload(savedEntry, controller.getState());
            if (reloaded) controller.dispatch({ type: "ui/workflowTab", ownerId: reloaded.ownerId, patch: reloaded.patch });
        };
        const first = capture(controller, latest.current);
        const landing = history.current ? controller.deepLinkLanding : null;
        let cancelled = false;
        if (landing) {
            // Two frames after landing: a phone shows its canvas pane from
            // a render that follows the canvas flip.
            landing.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).then(() => {
                if (cancelled || !data.current || data.current.history !== history) return;
                reloadTab();
                startup.current = true; publish();
            });
        } else if (reloadReadySessionId(controller.getState())) {
            reloadTab();
            startup.current = true;
        } else if (history.current && first.mode === "workspace") {
            // The initial session is not resolved yet: none is selected (a deep link waits for the catalog), or the profile
            // selected one whose row is not loaded (its Workflow tab context cannot be taken). Keep the saved view as the
            // reload candidate, and record no unready startup step over it; the effect below finishes.
            reloadCandidate.current = { entry: savedEntry };
        } else {
            history.visit(first);
        }
        data.current = { key, history }; publish();
        return () => { cancelled = true; generation.current++; data.current = null; reloadCandidate.current = null; startup.current = false; };
    }, [controller, scope, publish]);

    // Review UI-F2: the initial session is resolved: apply the reload candidate once, for that session only, and only while
    // its Workflow tab has nothing chosen yet (workflowTabOnReload); then record the startup view.
    React.useEffect(() => {
        const current = data.current, pending = reloadCandidate.current;
        if (!current || !pending || !readySessionId) return;
        reloadCandidate.current = null;
        const reloaded = workflowTabOnReload(pending.entry, controller.getState());
        if (reloaded) controller.dispatch({ type: "ui/workflowTab", ownerId: reloaded.ownerId, patch: reloaded.patch });
        startup.current = true;
        publish();
    }, [readySessionId, controller, publish, scope]);

    React.useEffect(() => {
        if (!createdSessionId) return;
        // Session creation is an explicit navigation whose completion can
        // arrive after the initiating click (and after leaving its dialog).
        const timer = setTimeout(() => {
            if (!data.current || controller.getState().sessions.activeSessionId !== createdSessionId) return;
            data.current.history.visit(capture(controller, latest.current)); publish();
        }, 0);
        return () => clearTimeout(timer);
    }, [createdSessionId, controller, publish]);

    const restore = React.useCallback(view => {
        const request = ++generation.current, currentMoa = latest.current;
        const ownsView = () => request === generation.current;
        const unavailable = () => { if (ownsView()) controller.setStatus("This view is unavailable or access has changed. Use Back or Forward to return."); };
        if (view.mode === "moa") {
            const value = normalizeMoa(controller.getState().ui.moa);
            const dashboard = value.dashboards.find(d => d.id === view.dashboardId);
            if (!dashboard) { unavailable(); return; }
            const panelExists = moaLeaves(dashboard.tree).some(n => n.id === view.panelId);
            currentMoa.update({ ...updateMoaDashboard(value, dashboard.id, panelExists ? { focusedPanelId: view.panelId } : {}), activeDashboardId: dashboard.id });
            controller.openWorkspace();
            controller.dispatch({ type: "ui/canvasMaximized", on: false });
            currentMoa.open(); currentMoa.setZen(view.moaZen);
            return;
        }
        const wasMoa = currentMoa.active;
        currentMoa.leave();
        if (wasMoa) currentMoa.setReturnTo(true);
        if (view.mode === "admin") { controller.openAdminConsole().catch(unavailable); return; }
        if (view.mode === "budget") { controller.openBudget().catch(unavailable); return; }
        controller.openWorkspace();
        controller.dispatch({ type: "files/pane", open: false });
        controller.dispatch({ type: "files/fullscreen", fullscreen: false });
        // Review UI-8: a Workflow view selects that Workflow (its session in the middle, the Workflow in the right block).
        // Round 4 (B): a Workflow known gone is never selected again; its place shows under its owner.
        const known = controller.getState().sessions;
        const target = view.workflowRowId && known.byId[view.workflowRowId] && !known.goneIds?.includes?.(view.workflowRowId)
            ? view.workflowRowId : view.sessionId;
        if (target) {
            controller.loadSession(target).catch(unavailable);
            controller.dispatch({ type: "sessions/navigationIntent", sessionId: target });
            if (wasMoa && view.sessionId) currentMoa.restoreSessionDraft(view.sessionId);
        }
        controller.dispatch({ type: "ui/canvasOpen", open: view.canvasOpen, manual: true });
        if (view.canvasOpen) controller.dispatch({ type: "ui/sidePaneTab", tab: view.sidePaneTab ?? "canvas" });
        // Review UI-D3: the Workflow tab shows what it showed in that view (its Workflow, definition and view).
        if (view.workflowTab) controller.dispatch({ type: "ui/workflowTab", ownerId: view.workflowTab.ownerId, patch: workflowTabPatch(view.workflowTab) });
        controller.dispatch({ type: "ui/canvasSlot", slot: view.canvasSlot });
        controller.dispatch({ type: "ui/canvasMaximized", on: view.canvasMaximized });
        controller.dispatch({ type: "ui/canvasZen", on: view.canvasZen });
        controller.dispatch({ type: "ui/diagnosticsOpen", open: view.diagnosticsOpen });
        // On a phone, put the same screen back: chat, diagnostics or canvas.
        if (controller.mobileView) controller.mobileView.set(view.mobilePane || (view.canvasOpen ? "canvas" : "workspace"));
        if (view.artifactFullscreen && view.artifactFilename && view.artifactSessionId) {
            // The phone's full-screen preview, over the screen restored above.
            // Preserve list origin when returning via history onto a preview
            // opened from the Files tab so closing stays on the Files list.
            controller.revealArtifact(view.artifactSessionId, view.artifactFilename, {
                fullscreen: true,
                preserveSession: true,
                origin: view.mobilePane === "inspector" ? "list" : "chat",
            })
                .then((shown) => { if (shown === false) unavailable(); })
                .catch(unavailable);
        } else if (view.artifactFilename && view.artifactSessionId) {
            // Selection happens before the fetch; a late response only warms
            // the cache and can never open a pane over a newer destination.
            controller.dispatch({ type: "files/select", sessionId: view.artifactSessionId, filename: view.artifactFilename });
            controller.dispatch({ type: "files/pane", open: true });
            Promise.all([controller.ensureFilesForSession(view.artifactSessionId, { force: true }),
                controller.ensureFilePreview(view.artifactSessionId, view.artifactFilename, { force: true })]).catch(unavailable);
        }
    }, [controller]);
    React.useEffect(() => {
        const previous = controller.openChatArtifact;
        controller.openChatArtifact = (sessionId, filename) => {
            if (!latest.current.desktop) return controller.revealArtifact(sessionId, filename, { fullscreen: true, preserveSession: true });
            const name = String(filename || "").trim();
            if (!sessionId || !name) return Promise.resolve(false);
            const state = controller.getState();
            controller.dispatch({ type: "files/previewOrigin", origin: "chat", restoreArtifactId: state.files.selectedArtifactId });
            if (state.sessions.activeSessionId !== sessionId) controller.loadSession(sessionId).catch(() => {});
            const wasHidden = Boolean(controller.getCurrentLayout()?.rightHidden);
            if (wasHidden) controller.expandRightColumn();
            controller.dispatch({ type: "files/select", sessionId, filename: name });
            controller.dispatch({ type: "files/pane", open: true, restoresToHidden: wasHidden });
            return Promise.all([controller.ensureFilesForSession(sessionId, { force: true }),
                controller.ensureFilePreview(sessionId, name, { force: true })]);
        };
        return () => { if (previous) controller.openChatArtifact = previous; else delete controller.openChatArtifact; };
    }, [controller]);

    // Round 3 (B), before Back and Forward are offered or used: the current place is what is shown now (reconciled), places
    // that can no longer be shown are dropped, and places next to each other that are now the same are merged (the newest
    // snapshot kept, the current place on the merged one).
    const settle = React.useCallback((history, state, whole) => {
        // Before a move, the whole current view; else the Workflow tab's place in the current view, when it is the active
        // session's (settleViewHistory reconciles only a change of screen then).
        const shown = whole ? capture(controller, latest.current)
            : history.current?.mode === "workspace" && history.current.sessionId === state.sessions.activeSessionId
                ? { ...history.current, workflowTab: workflowTabOf(state), workflowRowId: workflowRowOf(state) } : null;
        return settleViewHistory(history, shown, state.sessions.goneIds, { whole });
    }, [controller]);
    const move = React.useCallback(delta => {
        const history = data.current?.history;
        if (!history) return;
        gesture.current = null;
        settle(history, controller.getState(), true);
        if (!history.destination(delta)) { publish(); return; }
        const destination = history.move(delta); publish(); restore(destination);
    }, [controller, publish, restore]);

    React.useEffect(() => {
        let timer;
        // Observe user gestures, not store subscriptions: polling, streamed
        // messages, agent canvas presentations and resize never add entries.
        // Wait for React's event batch so entering/leaving MoA is one visit.
        const begin = event => {
            if (!data.current || event.repeat || event.isComposing) return;
            if (event.type === "keydown") {
                // Keyboard shortcuts are the desktop's; a phone moves by swipe.
                const direction = latest.current.desktop ? navigationShortcut(event) : 0;
                if (direction && !document.querySelector('.ps-modal-backdrop, .ps-moa-dialog, .ps-share-overlay')) {
                    event.preventDefault(); event.stopPropagation(); move(direction); return;
                }
                if (!["Enter", " ", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Tab", "j", "k"].includes(event.key)) return;
            }
            clearTimeout(timer);
            const before = capture(controller, latest.current);
            const token = {}; gesture.current = token;
            timer = setTimeout(() => {
                if (gesture.current !== token || !data.current) return;
                gesture.current = null;
                const after = capture(controller, latest.current), history = data.current.history;
                // Remember the focused MoA panel without turning panel clicks
                // into visits. Background state becomes the current view only.
                history.replace(before);
                if (viewKey(before) !== viewKey(after)) generation.current++;
                history.visit(after); publish();
            }, 0);
        };
        document.addEventListener("click", begin, true);
        window.addEventListener("keydown", begin, true);
        // Review header-two-rows F5: a picker's choice (a select's change, which a click may not bring) is kept in the
        // current view at once, so a reload right after it shows it. Only a select's: a text box's change (it fires when the
        // box loses the focus after typing) is not a navigation.
        const picked = event => { if (event.target?.tagName === "SELECT") begin(event); };
        document.addEventListener("change", picked, true);
        return () => {
            clearTimeout(timer); gesture.current = null;
            document.removeEventListener("click", begin, true); window.removeEventListener("keydown", begin, true); document.removeEventListener("change", picked, true);
        };
    }, [controller, move, publish]);

    // Round 3 (B): after each commit (once the Workflow tab has said what it rendered: its layout effects run before this
    // one's), the current place is reconciled and the places settled; Back and Forward are offered from the result. Not
    // while a reload's saved place waits, or a gesture is being taken.
    React.useLayoutEffect(() => {
        const history = data.current?.history;
        if (!history || reloadCandidate.current || gesture.current) return;
        // Round 5 (B): the startup view, from this commit's report of the restored Workflow tab.
        if (startup.current) {
            startup.current = false;
            recordStartupView(history, capture(controller, latest.current));
            settle(history, controller.getState(), false);
            publish();
            return;
        }
        if (settle(history, controller.getState(), false)) publish();
    });
    const state = controller.getState(), history = data.current?.history;
    const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "Option" : "Alt";
    return {
        back: () => move(-1), forward: () => move(1),
        canBack: Boolean(history?.destination(-1)), canForward: Boolean(history?.destination(1)),
        backTitle: history?.destination(-1) ? label(history.destination(-1), state) : "",
        forwardTitle: history?.destination(1) ? label(history.destination(1), state) : "",
        backLabel: `Back${history?.destination(-1) ? ` to ${label(history.destination(-1), state)}` : ""} (${modifier}+−)`,
        forwardLabel: `Forward${history?.destination(1) ? ` to ${label(history.destination(1), state)}` : ""} (${modifier}++)`,
    };
}
