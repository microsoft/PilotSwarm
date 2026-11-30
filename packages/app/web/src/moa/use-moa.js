import React from "react";
import { useControllerSelector } from "pilotswarm/ui-react";
import { normalizeMoa, MOBILE_MEDIA_QUERY, matchesMobileViewport } from "pilotswarm/ui-core";
import { emptySessionPanes } from "./pane-layout.js";

// Only an explicit terminal signal clears bindings; catalog absence is not deletion.
export function clearSessionPanes(controller, sessionIds) {
    const current = normalizeMoa(controller.getState().ui.moa);
    const next = emptySessionPanes(current, sessionIds);
    if (next !== current) controller.dispatch({ type: "ui/moa", value: next });
}

export const draftListeners = new WeakMap();
export const restoringDraft = new WeakSet();

export function createRefreshScheduler(limit = 2) {
    const queue = []; let running = 0, queued = false;
    const pump = () => {
        queued = false;
        queue.sort((a, b) => a.priority - b.priority || a.order - b.order);
        while (running < limit && queue.length) {
            const item = queue.shift(); running++;
            Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => { running--; pump(); });
        }
    };
    let order = 0;
    return (task, priority = 1) => new Promise((resolve, reject) => {
        queue.push({ task, priority, order: order++, resolve, reject });
        if (!queued) { queued = true; queueMicrotask(pump); }
    });
}

export const sameDraft = (a, b) => a?.prompt === b?.prompt && (a?.attachments || []).length === (b?.attachments || []).length && (a?.attachments || []).every((item, i) => item === b.attachments[i]);

export function publishDraft(store, key, draft) {
    if (sameDraft(store.get(key), draft)) return;
    store.set(key, draft);
    for (const listener of draftListeners.get(store) || []) listener(key, draft);
}

export function restoreDraft(controller, draft) {
    if (!draft) return;
    restoringDraft.add(controller);
    try {
        controller.dispatch({ type: "ui/prompt", prompt: draft.prompt });
        controller.dispatch({ type: "ui/promptAttachments", attachments: draft.attachments });
    } finally { restoringDraft.delete(controller); }
}

function useDesktop() {
    const [desktop, setDesktop] = React.useState(() => !matchesMobileViewport());
    React.useEffect(() => {
        const media = window.matchMedia(MOBILE_MEDIA_QUERY);
        const update = () => setDesktop(!media.matches); update();
        media.addEventListener("change", update); return () => media.removeEventListener("change", update);
    }, []);
    return desktop;
}

export function useMoa(controller) {
    const desktop = useDesktop();
    const stored = useControllerSelector(controller, s => s.ui.moa);
    const loaded = useControllerSelector(controller, s => s.ui.moaLoaded === true);
    const goneIds = useControllerSelector(controller, s => s.sessions.goneIds);
    React.useEffect(() => {
        if (loaded && goneIds?.length) clearSessionPanes(controller, goneIds);
    }, [controller, loaded, goneIds, stored]);
    const saveStatus = useControllerSelector(controller, s => s.ui.moaSaveStatus);
    const value = React.useMemo(() => normalizeMoa(stored), [stored]);
    const [active, setActive] = React.useState(false), [zen, setZen] = React.useState(false), [returnTo, setReturnTo] = React.useState(false);
    React.useEffect(() => { try { sessionStorage.removeItem("pilotswarm.moa.shared"); } catch {} }, []);
    const drafts = React.useRef(new Map());
    const panels = React.useRef(new Map());
    const zenDrafts = React.useRef(new Map());
    const refreshScheduler = React.useMemo(() => createRefreshScheduler(2), []);
    const update = React.useCallback(next => controller.dispatch({ type: "ui/moa", value: next }), [controller]);
    const [mobileZen, setMobileZen] = React.useState(false);
    React.useEffect(() => { if (desktop) setMobileZen(false); }, [desktop]);
    const open = () => { if (loaded) {
        if (!active) {
            const state = controller.getState(), sessionId = state.sessions.activeSessionId;
            if (sessionId) publishDraft(drafts.current, sessionId, { prompt: state.ui.prompt, attachments: state.ui.promptAttachments || [] });
        }
        controller.navigationGeneration = (controller.navigationGeneration || 0) + 1;
        setMobileZen(false); setActive(true); setReturnTo(false);
    } };
    const leave = () => { setActive(false); setZen(false); };
    const openMobileZen = () => { if (!desktop) { leave(); setMobileZen(true); } };
    return { desktop, loaded, value, update, saveStatus, active, zen: active && zen, setZen, open, leave, returnTo, setReturnTo, drafts, panels, restoreSessionDraft: sessionId => restoreDraft(controller, drafts.current.get(sessionId)), zenDrafts, refreshScheduler, mobileZen: !desktop && mobileZen, openMobileZen, closeMobileZen: () => setMobileZen(false) };
}
