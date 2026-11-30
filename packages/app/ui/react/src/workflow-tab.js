import React from "react";
import { createPortal } from "react-dom";
import { useControllerSelector } from "./use-controller-state.js";
import {
    selectWorkflowViewSnapshotFor, workflowParentWorking, workflowReadModelView, workflowViewSnapshotEqual, formatSeconds,
    projectWorkflow, workflowLogEvents, workflowLogWindow, workflowLogWindowedActivity, workflowActivity, workflowBranchChoice, workflowBranchPickKey, workflowExecutionOfRow,
    workflowReplayBranchIndex, workflowReplayFrames, workflowReplayLabel, workflowSelectionAfterBranchChange,
    workflowSavedDefinitionRevision,
} from "../../core/src/workflow-view.js";
import {
    WORKFLOW_TEST_NEEDS_DRAFT_TEXT, workflowDefinitionControls, workflowDraftEditor, workflowJsonObjectDraft, workflowRunCommandNotice,
    workflowRunControls, workflowRunVariables, workflowSampleInputs, workflowTestControls, workflowTestModeListed, workflowTestResponder,
    workflowDrawableInput, workflowInputsShape, workflowRunInputs, workflowStartAnotherShape,
    workflowApprovalView,
} from "../../core/src/workflow-commands.js";
import { workflowModelFromKey, workflowRefusalText, workflowSessionModelKey, workflowShortTime, workflowStartModels, workflowTimeTitle,
} from "../../core/src/workflow-words.js";
import {
    normalizeWorkflowDecisionCapability, reconcileWorkflowDecisionOverrideSelection,
    workflowDecisionOverrideMap, workflowDecisionUnavailableText, workflowStartDecisionModels,
} from "../../core/src/workflow-decision.js";
import { AUTO_HISTORY_EVENT_SOFT_CAP, SESSION_NAV_SETTLE_MS } from "../../core/src/controller.js";
import { workflowNodeSummary } from "../../core/src/workflow-node-summary.js";
import { WORKFLOW_LIT_TRANSITIONS, workflowLitTransitions, workflowTransitions } from "../../core/src/workflow-transitions.js";
import {
    WORKFLOW_AGENT_LOG_VISITS, workflowAgentLogSessions, workflowAgentNodeLog, workflowBaseInstructionsMatch, workflowBaseInstructionsReadable,
} from "../../core/src/workflow-agent-log.js";
import {
    selectWorkflowTabContext, workflowChildModel, workflowDefinitionName, workflowDefinitionsOf, workflowElapsedText, workflowFailure,
    workflowPanelHeight, workflowPanelIsSide, workflowPanelWidth, workflowPickerFace, workflowPickerGroupLabel, workflowPickerOptionLabel, workflowRunTimes, workflowStarted,
    workflowStateOf, workflowChildDefinitionFacts, workflowDefinitionHeaderText, workflowDefinitionOptionLabel, workflowListVersionText,
    workflowUnstartedChildren, workflowUnstartedLine, workflowChosenVersion, workflowDefinitionVersions, workflowVersionFromOptionValue,
    workflowVersionOptionValue, workflowVersionChoice, workflowVersionChoicePatch, workflowPickerChoicePatch, workflowVersionDiscriminator, workflowVersionReadIds, workflowMadeNumbers, workflowMadeWords,
    workflowTabButtonTip, workflowTabContextEqual, WORKFLOW_DEFINITION_PANELS,
    WORKFLOW_GRAPH_MIN_WIDTH, WORKFLOW_PANEL_HEIGHT_MIN, WORKFLOW_PANEL_WIDTH_MIN, WORKFLOW_RUN_PANELS,
} from "../../core/src/workflow-owner.js";
import {
    WorkflowAgentLog, WorkflowDiagnostics, WorkflowDraftEditor, WorkflowFailureDetails, WorkflowNoGraph, WorkflowNodeSummary, WorkflowRevisionCompare,
    WorkflowRunCommandNotice, WorkflowVersionCompare,
    WorkflowRunPicker, WorkflowTestAnswer, WorkflowTestClock, WorkflowTestInterceptions, WorkflowTestPanel, WorkflowVariables,
    WorkflowYamlView, workflowNodeDetailsVisit,
} from "./workflow-panels.js";
import { WorkflowGraph } from "./workflow-graph.js";
import { workflowLifecycleAtOf } from "../../core/src/workflow-lifecycle.js";
import {
    workflowRerunButtonState, workflowRerunCanStart, workflowRerunChip, workflowRerunDraft, workflowRerunDraftChange, workflowRerunDraftOutput,
    workflowRerunLogRows, workflowRerunReruns, workflowRerunSelectionKey, workflowRerunSheet, workflowRerunStartRequest, workflowRerunSupplyFields,
    workflowRerunTimeline,
} from "../../core/src/workflow-rerun.js";
import { WORKFLOW_TOOL_GLYPHS, WorkflowToolButton } from "./workflow-tool-button.js";
import { workflowRecordedVisit } from "../../core/src/workflow-visit-io.js";
import { DecisionQuestionSection, NodeCodeSections } from "./workflow-code.js";
import { workflowDecisionDefinition } from "../../core/src/workflow-decision.js";
import { PHONE_MEDIA_QUERY, useMediaQuery } from "./use-media-query.js";
import { ModalDialog, dialogKey } from "./modal-dialog.js";
import { SessionWorkflowTab } from "./workflow-session-tab.js";
import { sessionDefinitionsLoaded, sessionDefinitionsModel, sessionDefinitionsStamp, sessionWorkflowTabKind } from "../../core/src/workflow-session-definitions.js";

const h = React.createElement;
const EMPTY = Object.freeze({});
const EMPTY_EVENTS = Object.freeze([]);
const EMPTY_NODES = Object.freeze([]);
export const LIST_READ_LIMIT = 10;
/** Stage 2.4 (FU-26): how long the timeline shows each visit while it plays. */
export const REPLAY_STEP_MS = 800;
/** Owner 2026-11-09: Play's words while the timeline is live (there is nothing to play: the live view already moves). */
export const TIMELINE_PLAY_LIVE_TITLE = "Play — step back first; live view already moves";

/**
 * Workflow Simplified, stage 1 (spec draft 3, sections 06–08, 11, 12): the Workflow tab. It shares the right block with
 * the canvas (L1) and shows the definitions of the session whose session is in the middle, or the Workflow of the agent
 * node session that is: a header row (the definition picker and the Definition | Workflows switch, L4), then the
 * definition's graph or its Workflows, and a bottom panel (L5), closed by default. On a phone the bottom panel is a
 * sheet with a visible way back (12).
 *
 * Each Workflow is a workflow child session; this tab reads it (ensureWorkflowDefinition, ensureWorkflowReadModel, the
 * session's events) and sends its commands (sendWorkflowRunCommand). Every command is the server's decision.
 */

/**
 * One workflow child's view parts, fresh for `sessionId` (a store change for another child is never paired with it).
 * `numberOf` (Phase 3 I7) numbers its definition's Workflows for a re-run's reused and supplied steps ("Reused from #2").
 */
function useWorkflowChild(controller, sessionId, numberOf = null) {
    const selected = useControllerSelector(controller, state => selectWorkflowViewSnapshotFor(state, sessionId), workflowViewSnapshotEqual);
    const snapshot = selected.sessionId === (sessionId ?? null) ? selected : selectWorkflowViewSnapshotFor(controller.getState(), sessionId);
    const { session, history, view, places } = snapshot;
    const events = history?.events || EMPTY_EVENTS;
    const selectedRunId = view.selectedRunId ?? null;
    const sessionUpdatedAt = session?.updatedAt ?? null;
    // New events, another run selection or a changed session row ask for the read model again (as the workflow screen did).
    React.useEffect(() => {
        if (sessionId) controller.ensureWorkflowDefinition(sessionId);
    }, [controller, sessionId, events, selectedRunId, sessionUpdatedAt]);
    const { readModel, readModelAfterSeq, workflowModel, error } = workflowReadModelView(view);
    const olderHistory = view.olderHistory ?? null;
    // OF-S2-7: the model of the session that owns the Workflow (its agent nodes use it unless their start chose one).
    const sessionModelKey = useControllerSelector(controller, state => workflowSessionModelKey(state.sessions.byId,
        state.sessions.byId?.[sessionId]?.parentSessionId ?? null));
    const sessionModel = React.useMemo(() => workflowModelFromKey(sessionModelKey), [sessionModelKey]);
    const projection = React.useMemo(() => {
        if (!view.definition && !readModel && !workflowModel) return null;
        return projectWorkflow({ definition: view.definition, readModel, workflowModel, selectedRunId, events, readModelAfterSeq, olderHistory, sessionModel, numberOf });
    }, [view.definition, readModel, workflowModel, selectedRunId, readModelAfterSeq, events, olderHistory, sessionModel, numberOf]);
    // Stage 2.4 (FU-26, the replay): the same projection as it stood at a moment (epoch milliseconds).
    const projectAt = React.useCallback(asOf => projectWorkflow({ definition: view.definition, readModel, workflowModel, selectedRunId, events,
        readModelAfterSeq, olderHistory, asOf, sessionModel, numberOf }),
    [view.definition, readModel, workflowModel, selectedRunId, readModelAfterSeq, events, olderHistory, sessionModel, numberOf]);
    return { sessionId, session, view, places, events, olderEvents: history?.hasOlderEvents === true, projection, projectAt, readModel, workflowModel, readError: error,
        definition: projection ? projection.definition : null, nodes: projection ? projection.nodes : EMPTY_NODES };
}

/** The definition's graph with no run on it (07): the same read model, without overlaying any run. */
function useDefinitionProjection(child) {
    const { view, workflowModel } = child;
    return React.useMemo(() => {
        if (!view.definition && !workflowModel) return null;
        return projectWorkflow({ definition: view.definition, readModel: null, workflowModel, selectedRunId: null, events: EMPTY_EVENTS });
    }, [view.definition, workflowModel]);
}

/** A time people read (D-W7, workflowShortTime): the clock alone when it is today, else the date too; local, no zone. */
export function shownTime(value) {
    return workflowShortTime(value);
}

/** A time's tooltip: the local date, clock and zone (workflowTimeTitle). */
export function shownTimeTitle(value) {
    return workflowTimeTitle(value);
}

/**
 * The tone class of a state chip. `text` replaces its label; `time` (a phone: the time taken) follows the label in a part
 * of its own that never gives way, so a narrow bar cuts the label, never the time (UX2D-F12); `title` says more on hover.
 */
export function StateChip({ state, className = "", text = null, title = null, time = null, glyph = false }) {
    if (!state) return null;
    // The phone's compact header (2026-11-29): a shape per state before the words ("● Running 4:08:25"); a narrow header
    // hides the words from sight only, so the shape and the time say the state and its name still says the word.
    const mark = glyph ? h("span", { className: "ps-wf-state-glyph", "aria-hidden": "true" }, workflowStateGlyph(state)) : null;
    return h("span", { className: `ps-wf-state is-${state.tone}${time ? " has-time" : ""}${glyph ? " has-glyph" : ""}${className ? ` ${className}` : ""}`,
        "data-state": state.key, title: title || state.title || undefined },
        mark,
        time ? h(React.Fragment, null, h("span", { className: "ps-wf-state-label" }, text ?? state.label),
            h("span", { className: "ps-wf-state-time" }, glyph ? ` ${time}` : ` · ${time}`))
            : glyph ? h("span", { className: "ps-wf-state-label" }, text ?? state.label) : text ?? state.label);
}

/**
 * Review F6: a shape of its own per state for the compact chip, so the state never rests on its colour alone: ● Running,
 * ○ Waiting, ◑ Pausing, ‖ Paused, □ Canceling, ■ Canceled, ✓ Completed, △ Completed with another outcome ("Completed ·
 * blocked"), ✕ Failed, ? Not certain. Pure.
 */
export function workflowStateGlyph(state) {
    if (state?.key === "completed" && state.outcome && state.outcome !== "succeeded") return "\u25B3";
    return STATE_GLYPHS[state?.key] ?? "?";
}
const STATE_GLYPHS = Object.freeze({
    running: "\u25CF", waiting: "\u25CB", pausing: "\u25D1", paused: "\u2016", canceling: "\u25A1", canceled: "\u25A0", stopped: "\u25A0",
    completed: "\u2713", failed: "\u2715",
});

/**
 * Review F4, F6 (phone's compact header): the state chip is a button. Its name is the whole state ("Running · 2:03:09");
 * a tap shows the whole state, its start and revision, and the Workflow's lineage ("Re-run of #2…", "Re-run as #3",
 * "Spawned by …"), which leaves the row so the actions and the time always fit. Escape or a tap outside closes it.
 */
function StateDisclosure({ chip, name, details = [], lineage = [], fullWords = null }) {
    const [open, setOpen] = React.useState(false);
    const id = `wf-state-${React.useId().replace(/:/g, "")}`;
    const wrap = React.useRef(null);
    const button = React.useRef(null);
    React.useEffect(() => {
        if (!open || typeof document === "undefined") return undefined;
        const dismiss = event => { if (!wrap.current?.contains(event.target)) setOpen(false); };
        document.addEventListener("pointerdown", dismiss, true);
        return () => document.removeEventListener("pointerdown", dismiss, true);
    }, [open]);
    const close = () => { setOpen(false); button.current?.focus(); };
    // Review F4: the details never run past the tab: their height is the room left under the row, and they scroll.
    const pop = React.useRef(null);
    React.useLayoutEffect(() => {
        if (!open || typeof window === "undefined") return undefined;
        const fit = () => {
            const box = pop.current, tab = box?.closest(".ps-wf-tab");
            if (!box || !tab) return;
            const bottom = Math.min(tab.getBoundingClientRect().bottom, window.visualViewport?.height ?? window.innerHeight);
            box.style.maxHeight = `${Math.max(88, Math.floor(bottom - box.getBoundingClientRect().top - 8))}px`;
        };
        fit();
        window.addEventListener("resize", fit);
        return () => window.removeEventListener("resize", fit);
    }, [open]);
    return h("span", { ref: wrap, className: "ps-wf-state-wrap",
        onKeyDown: event => { if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } } },
        // `fullWords`: a short line's words in full ("Rev 3": "Saved definition revision 3"), for the tooltip and its name.
        h("button", { ref: button, type: "button", className: "ps-wf-state-button", "aria-label": name,
            title: details.map(line => fullWords?.[line] ?? line).join(" · ") || undefined,
            "aria-expanded": open, "aria-controls": id,
            "data-action": "state-details", onClick: () => setOpen(current => !current) }, chip),
        // Review F4: the state's word, then the lineage, then the longer words (a failure's reason, the start, the revision).
        h("div", { ref: pop, id, className: "ps-wf-state-pop", role: "group", "aria-label": "Workflow state", hidden: !open || undefined },
            details.length ? h("p", { className: "ps-wf-state-pop-head" }, details[0]) : null,
            lineage.map(item => item.onOpen
                ? h("button", { key: item.key, type: "button", className: `ps-mini-button ps-wf-rerun-chip${item.supplied ? " is-supplied" : ""}`, ...item.data,
                    title: item.title ?? undefined, disabled: item.disabled || undefined, onClick: () => { close(); item.onOpen(); } }, item.text)
                : h("span", { key: item.key, className: "ps-wf-rerun-chip", ...item.data }, item.text)),
            details.slice(1).map((line, index) => h("p", { key: index, className: "ps-wf-muted" },
                fullWords?.[line] ? [h("span", { key: "short", "aria-hidden": "true" }, line), h("span", { key: "full", className: "ps-sr-only" }, fullWords[line])] : line))));
}

/**
 * The Workflow tab (06). `modeButtons`: zen and full screen (a phone: maximize), the canvas's own, at the right end of the
 * tab's header when the tab is in the right block (owner, 2026-11-06T06:28Z); none where it is shown in the middle.
 */
export function WorkflowTab(props) {
    const { controller } = props;
    const context = useControllerSelector(controller, selectWorkflowTabContext, workflowTabContextEqual);
    const ownerId = context.ownerId;
    // Stage 2.1b: the session's own definitions, read again when the session's row or its Workflows change.
    const stamp = useControllerSelector(controller, state => sessionDefinitionsStamp(state.sessions.byId, ownerId));
    const entry = useControllerSelector(controller, state => (ownerId ? state.ui.sessionDefinitions?.[ownerId] ?? null : null));
    // Read once the selection settles (the session list's own settle): with the tab open, moving through the list changes the
    // session per key, and a read per key put one request per row on the network.
    React.useEffect(() => {
        if (!ownerId) return undefined;
        const timer = setTimeout(() => { controller.ensureSessionWorkflowDefinitions?.(ownerId)?.catch?.(() => {}); }, SESSION_NAV_SETTLE_MS);
        return () => clearTimeout(timer);
    }, [controller, ownerId, stamp]);
    // UX2D-F6: a revision saved from another page changes neither the session's row nor its Workflows; the list is read again
    // when this page comes back (it is shown again, or the window takes focus), so the editor says a newer one was saved.
    React.useEffect(() => {
        if (!ownerId || typeof window === "undefined" || typeof document === "undefined") return undefined;
        const again = () => {
            if (document.visibilityState === "hidden") return;
            controller.ensureSessionWorkflowDefinitions?.(ownerId, { force: true })?.catch?.(() => {});
        };
        window.addEventListener("focus", again);
        document.addEventListener("visibilitychange", again);
        return () => {
            window.removeEventListener("focus", again);
            document.removeEventListener("visibilitychange", again);
        };
    }, [controller, ownerId]);
    const items = sessionDefinitionsLoaded(entry) ? entry.items : null;
    const definitions = React.useMemo(() => (items ? sessionDefinitionsModel(items) : null), [items]);
    // A connection without session definitions, a list not read yet, a Workflow shown that no definition lists, or (review
    // S2UI-F4) no definitions while the session has Workflow children: the session's Workflows grouped by name, as stage 1 shows them.
    const byId = useControllerSelector(controller, state => state.sessions.byId);
    if (sessionWorkflowTabKind(definitions, { ownerId, workflowId: context.workflowId, byId }) === "definitions") {
        return h(SessionWorkflowTab, { ...props, context, definitions, listError: entry?.error ?? null });
    }
    return h(StageOneWorkflowTab, props);
}

/** The stage 1 Workflow tab: a session's Workflows grouped by definition name, each version its own child. */
function StageOneWorkflowTab({ controller, mobile = false, modeButtons = null, displayMode = "normal" }) {
    // Owner, 2026-11-06T13:43Z: on a phone (600 px or less) the graph gets the height: two header rows, no meta line.
    const phone = useMediaQuery(PHONE_MEDIA_QUERY) && mobile;
    const context = useControllerSelector(controller, selectWorkflowTabContext, workflowTabContextEqual);
    // Owner, 2026-11-06T14:35Z (F4): this tab is mounted only while it is shown; it records what it showed, as the canvas
    // records the revision it rendered, and the Workflow button's dot clears. OF-S2-4 (C): every lifecycle change counts.
    const attentionAt = useControllerSelector(controller, state => workflowLifecycleAtOf(state, context.ownerId));
    React.useEffect(() => {
        // OF-S2-4d: shown once is a receipt even before any lifecycle change (1 ms: older than every change), so the panel
        // never opens by itself again for this session.
        if (context.ownerId) controller.dispatch({ type: "canvas/viewed", sessionId: context.ownerId, workflowAt: Math.max(attentionAt, 1) });
    }, [controller, context.ownerId, attentionAt]);
    const byId = useControllerSelector(controller, state => state.sessions.byId);
    const views = useControllerSelector(controller, state => state.ui.workflowViews);
    const tabs = useControllerSelector(controller, state => state.ui.workflowTabs);
    const goneIds = useControllerSelector(controller, state => state.sessions.goneIds);
    const ownerId = context.ownerId;
    const shownId = context.workflowId;
    const shownSession = shownId ? byId?.[shownId] ?? null : null;
    const key = ownerId ?? shownId;
    const tab = (key && tabs?.[key]) || EMPTY;
    const setTab = React.useCallback(patch => {
        if (key) controller.dispatch({ type: "ui/workflowTab", ownerId: key, patch });
    }, [controller, key]);
    const definitions = React.useMemo(() => {
        const owned = ownerId ? workflowDefinitionsOf(byId, ownerId, views) : [];
        if (owned.length || !shownSession) return owned;
        // A Workflow whose session is not loaded: its own definition alone.
        const view = views?.[shownId] ?? null;
        const started = workflowStarted(shownSession, view);
        return [{ name: workflowDefinitionName(shownSession, view), children: [shownId], workflows: started ? [{ sessionId: shownId, number: 1 }] : [],
            newestId: shownId, startable: !started }];
    }, [byId, ownerId, views, shownId, shownSession]);
    const shownName = shownSession ? workflowDefinitionName(shownSession, views?.[shownId] ?? null) : null;
    const definition = definitions.find(item => item.name === (tab.definition ?? shownName)) ?? definitions.find(item => item.name === shownName)
        ?? definitions[0] ?? null;
    // Owner, 2026-11-30T03:17Z: "list" is the Workflows icon (the list, the Workflow shown kept); "workflows" (a Workflow
    // row chosen, the Run icon) shows the Workflow when there is one, else the list.
    const listed = tab.view === "list";
    const view = tab.view === "definition" ? "definition" : listed || tab.view === "workflows" ? "workflows" : shownId ? "workflows" : "definition";
    const workflow = shownId && definition ? definition.workflows.find(item => item.sessionId === shownId) ?? null : null;
    // F9 (owner, 2026-11-06T19:40Z): the Definition view shows the definition's newest child, or one not started that the
    // person chose from the Workflows view (every child that has not started is reachable there).
    // Owner, 2026-11-07T00:03Z: versions are first-class. The picker lists each version of a name (review UI3-F9: and each
    // definition of one version, when children of that version hold different YAML); the Definition view, its YAML and
    // Start… follow the entry chosen there (its newest child). Review UI3-F9: with none chosen, the Definition view shows the
    // Workflow shown (or last shown) itself, never a sibling of the same version; else the definition's newest child.
    const versions = React.useMemo(() => (definition ? workflowDefinitionVersions(byId, definition, views) : []), [definition, byId, views]);
    const runShown = view === "workflows" && !listed && Boolean(workflow);
    // Review UI4-F2: while a Workflow is shown, the picker and the Definition view describe it, never a child shown before.
    const chosenChild = !runShown && definition && typeof tab.definitionChild === "string" && definition.children.includes(tab.definitionChild)
        ? tab.definitionChild : null;
    // Review UI4-F1: a version choice is stored as a child (versionChild), stable while that child is read or revised. A
    // chosen child that is gone shows the newest, and says so.
    const choice = runShown || !definition ? null : workflowVersionChoice(versions, tab, definition.children);
    const ownChild = runShown || !choice ? workflow?.sessionId ?? null : null;
    const chosenVersion = workflowChosenVersion(versions, { child: chosenChild ?? choice?.child ?? ownChild, workflowId: choice ? null : workflow?.sessionId ?? null,
        newestId: definition?.newestId ?? null });
    const choiceShown = choice?.child ? (chosenVersion?.children.includes(choice.child) ? chosenVersion.newestId : choice.child) : null;
    const shownChildId = definition ? chosenChild ?? choiceShown ?? ownChild ?? chosenVersion?.newestId ?? definition.newestId : null;
    // Review UI5-F1: the stored choice follows the child the view shows (a newer child of the same version and definition),
    // so a revision of that child keeps the view on it.
    const choicePatch = runShown || !definition ? null : workflowVersionChoicePatch(versions, tab, definition.children);
    const choicePatchKey = choicePatch ? JSON.stringify(choicePatch) : null;
    React.useEffect(() => {
        if (choicePatch) setTab(choicePatch);
    }, [setTab, choicePatchKey]);
    const shownDefinition = React.useMemo(() => {
        if (!definition) return definition;
        return shownChildId === definition.newestId ? definition
            : { ...definition, newestId: shownChildId, startable: !workflowStarted(byId?.[shownChildId], views?.[shownChildId] ?? null) };
    }, [definition, shownChildId, byId, views]);
    // F9: the definitions' newest children and the children not started are read, so the picker and the Workflows view can
    // say each one's version and whether it is a draft; then every other child not read yet, once, for its version (a
    // child's version never changes). At most LIST_READ_LIMIT at a time; a read of an unchanged one is skipped.
    // Review UI3-F3: the bound is taken after the children that need no read are left out (read for their row as it is, and
    // not failed), so the queue moves on as reads complete; one whose read failed is asked again after a pause.
    const toRead = React.useMemo(() => workflowVersionReadIds(definitions, byId, views, id => controller.workflowReadWanted?.(id) ?? true, LIST_READ_LIMIT),
        [controller, definitions, byId, views]);
    const readStamp = toRead.map(id => `${id}:${byId?.[id]?.updatedAt ?? ""}`).join(",");
    React.useEffect(() => {
        for (const id of toRead) controller.ensureWorkflowReadModel(id).catch(() => {});
    }, [controller, readStamp]);
    // A failed Workflow counts on the badge until it is opened (O6).
    const shownState = workflow ? workflowStateOf(shownSession, views?.[shownId] ?? null) : null;
    React.useEffect(() => {
        if (runShown && shownState?.key === "failed") controller.dispatch({ type: "ui/workflowSeen", sessionId: workflow.sessionId });
    }, [controller, workflow?.sessionId, runShown, shownState?.key]);
    // Opening one Workflow, here or in the session list, selects its row (W2).
    const openWorkflow = React.useCallback(id => {
        // Review header-two-rows F2: a Workflow known gone (deleted) is never stored, nor put over the one remembered.
        if (id && goneIds?.includes?.(id)) return;
        setTab({ view: "workflows", workflowId: id, definition: definition?.name ?? null, definitionChild: null, versionChild: null });
        const target = id ?? ownerId;
        if (target) controller.dispatch({ type: "sessions/selected", sessionId: target });
    }, [controller, setTab, ownerId, definition?.name, goneIds]);
    const askSession = React.useCallback(text => {
        controller.setPrompt(text, text.length);
        if (typeof document !== "undefined") document.querySelector(".ps-prompt-input")?.focus?.();
    }, [controller]);
    if (!definition) {
        // D8: nothing to show yet.
        return h("section", { className: "ps-wf-tab is-empty", "aria-label": "Workflow" },
            // The way back from full screen stays, even with nothing to show.
            modeButtons ? h("header", { className: "ps-wf-tab-head" }, h("span", { className: "ps-wf-tab-modes" }, modeButtons)) : null,
            h("div", { className: "ps-wf-empty" },
                h("p", { className: "ps-wf-empty-title" }, "No definitions yet."),
                h("p", null, "Ask the session to create one.")));
    }
    // Review F7: the phone's compact header here too: the Workflow picker ("#2/2") in a Workflow; the list's Start… in the
    // header; the Definition view's and the Workflow's own bars are the second row, with Panes.
    const compact = phone;
    const listShown = view === "workflows" && !runShown;
    const listStart = compact && listShown && definition.workflows.length > 0;
    const onListStart = () => setTab({ view: "definition", start: true, definitionChild: definition.newestId, versionChild: null });
    const onListAnother = () => setTab({ view: "definition", another: true, definitionChild: definition.newestId, versionChild: null });
    // Review header-two-rows F2: the Run icon's Workflow is the one shown (also while the list is), else the one opened
    // last while this definition still lists it and its session is loaded; never one known gone or of another definition.
    const rememberedId = workflow?.sessionId ?? (typeof tab.workflowId === "string" ? tab.workflowId : null);
    const runTarget = rememberedId && !goneIds?.includes?.(rememberedId) && byId?.[rememberedId]
        ? definition.workflows.find(item => item.sessionId === rememberedId) ?? null : null;
    const runSwitch = runTarget ? { number: runTarget.number, state: workflowStateOf(byId?.[runTarget.sessionId], views?.[runTarget.sessionId] ?? null) } : null;
    // The Workflows icon and the Workflow picker's "All Workflows": the list (the session's row selected, as "Back to
    // Workflows" did, W2); Run remembers the Workflow shown.
    const showList = () => {
        setTab({ view: "list", definition: definition.name, ...(workflow ? { workflowId: workflow.sessionId } : {}) });
        if (workflow && ownerId) controller.dispatch({ type: "sessions/selected", sessionId: ownerId });
    };
    const listStartButton = listStart ? (definition.startable
        ? h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start", tipAbove: true,
            title: workflowTabButtonTip("start", { number: definition.workflows.length + 1 }), onClick: onListStart })
        : h(WorkflowToolButton, { label: "Start another…", glyph: "start-another", "data-action": "start-another", tipAbove: true,
            title: workflowTabButtonTip("start-another", { name: definition.name, number: definition.workflows.length + 1 }), onClick: onListAnother }))
        : null;
    return h("section", { className: `ps-wf-tab${mobile ? " is-mobile" : ""}${phone ? " is-phone" : ""}${compact ? " is-compact" : ""}`, "aria-label": "Workflow",
        "data-view": view, "data-definition": definition.name, "data-version": chosenVersion?.version ?? undefined },
        h("header", { className: `ps-wf-tab-head${compact ? " is-compact" : ""}` },
            h(DefinitionPicker, { definitions, chosen: definition, versions, chosenVersion, byId, views, compact,
                onChoose: value => setTab(workflowPickerChoicePatch(value, { definitions, definition, versions, byId, views })) }),
            compact && runShown
                ? h(WorkflowNumberPicker, { controller, definition, chosen: workflow.sessionId, onOpen: openWorkflow, onAll: showList, phone, compact: true }) : null,
            // Owner, 2026-11-06T13:43Z (F1): icon toggles with tooltips; no count beside the definition (F2: it is in the
            // Workflow picker). Owner, 2026-11-30T03:17Z: Definition | Workflows | Run. Review header-two-rows F1: the icons
            // and the modes keep their place at the row's end in every view; a phone list's Start… is to their left.
            h("span", { className: "ps-wf-head-rest" }, listStartButton,
                // Review F3: Run opens the Workflow as its row in the list does (its row selected, a view of its own in Back).
                h(WorkflowViewSwitch, { view, runShown, run: runSwitch, onDefinition: () => setTab({ view: "definition" }), onList: showList,
                    onRun: () => (runTarget ? openWorkflow(runTarget.sessionId) : null) })),
            modeButtons ? h("span", { className: "ps-wf-tab-modes" }, modeButtons) : null),
        view === "definition"
            ? h(DefinitionView, { key: shownDefinition.newestId, controller, definition: shownDefinition, tab, setTab, mobile, displayMode, compact,
                // "Not the newest" only for a child the person chose that is not its entry's newest (one of the same definition).
                newestId: chosenChild ? chosenVersion?.newestId ?? definition.newestId : shownChildId,
                onShowNewest: () => setTab({ definitionChild: null, versionChild: chosenVersion?.newestId ?? null }),
                ownerTitle: byId?.[ownerId]?.title ?? null, gone: Boolean(choice?.gone) && !chosenChild,
                versions: versionSides(versions, views, byId, madeNumbersOf(byId, definition, views)), chosenVersion: chosenVersion?.key ?? null,
                ownerWorking: ownerId ? workflowParentWorking(byId?.[ownerId]) : false, onStarted: id => openWorkflow(id), askSession })
            : runShown
                ? h(WorkflowRunView, { key: workflow.sessionId, controller, definition, workflow, tab, setTab, mobile, phone, displayMode, onOpen: openWorkflow, onList: showList,
                    nodeStateId: context.nodeStateId, compactHead: compact })
                : h(WorkflowList, { controller, definition, byId, views, onOpen: openWorkflow, compact,
                    // The list is the whole name: its Start… and Start another… are the definition's newest child's.
                    onStart: () => setTab({ view: "definition", start: true, definitionChild: definition.newestId, versionChild: null }),
                    onAnother: () => setTab({ view: "definition", another: true, definitionChild: definition.newestId, versionChild: null }),
                    // F9: a child not started, shown in the Definition view (and its Start form opened, `start`).
                    onShowChild: (id, { start = false } = {}) => setTab({ view: "definition", definitionChild: id, ...(start ? { start: true } : {}) }) }));
}

/**
 * Owner, 2026-11-30T03:17Z: the view switch, three icons in this order: Definition (its graph), Workflows (ALWAYS the list
 * of its Workflows; the Workflow shown stays remembered) and Run (the Workflow shown, or the one shown last: `run`, its
 * { number, state } or null). Before any Workflow was opened, Run is off, not gone, so nothing beside it moves.
 */
export function WorkflowViewSwitch({ view, runShown, run, onDefinition, onList, onRun }) {
    const runName = run ? [`Workflow #${run.number}`, run.state?.label ?? null].filter(Boolean).join(" · ") : null;
    // UX2P-F3: the header's tooltips show above their buttons, so they never cover the lines under them.
    return h("div", { className: "ps-wf-switch is-icons", role: "group", "aria-label": "Definition, Workflows or Run" },
        h(WorkflowToolButton, { label: "Definition", glyph: "definition", title: workflowTabButtonTip("definition"), tipAbove: true,
            "aria-pressed": view === "definition", "data-action": "show-definition", onClick: onDefinition }),
        h(WorkflowToolButton, { label: "Workflows", glyph: "workflows", title: workflowTabButtonTip("workflows"), tipAbove: true,
            "aria-pressed": view === "workflows" && !runShown, "data-action": "show-workflows", onClick: onList }),
        h(WorkflowToolButton, { label: runName ?? "Workflow shown", glyph: "run", tipAbove: true, disabled: !run,
            title: run ? "show this Workflow; Workflows shows them all" : "Open a Workflow from the list", "aria-pressed": runShown, "data-action": "show-run", onClick: onRun }));
}

/**
 * D1: the session's definitions, each version its own option (owner, 2026-11-07T00:03Z: versions are first-class), highest
 * version first: "name · 1.1.0", "name · 1.0.0", with draft or not started where it applies. OF-S2-8 (owner, 2026-11-07T23:15Z): no
 * "ask the session" option; the empty tab says to ask the session.
 * No count of Workflows beside the definition (owner, 2026-11-06T13:43Z): the Workflow picker says how many. The chosen
 * definition's versions are `versions`; another definition's are worked out here from the same rows.
 */
function DefinitionPicker({ definitions, chosen, versions, chosenVersion, byId, views, onChoose, compact = false }) {
    const id = `wf-def-${React.useId().replace(/:/g, "")}`;
    const options = [];
    for (const definition of definitions) {
        const list = definition === chosen ? versions : workflowDefinitionVersions(byId, definition, views);
        const numbers = madeNumbersOf(byId, definition, views);
        for (const entry of list.length ? list : [{ key: null, version: null, newestId: definition.newestId, startable: definition.startable }]) {
            const facts = workflowChildDefinitionFacts(views?.[entry.newestId] ?? null);
            const made = byId?.[entry.newestId]?.createdAt != null ? shownTime(byId[entry.newestId].createdAt) : null;
            options.push({
                value: workflowVersionOptionValue({ name: definition.name, key: entry.key, newest: entry.newestId === definition.newestId }),
                label: workflowDefinitionOptionLabel({ name: definition.name, version: entry.version, state: facts.state, started: !entry.startable,
                    discriminator: workflowVersionDiscriminator(entry, made, numbers.get(entry.newestId) ?? null) }),
                chosen: definition === chosen && (chosenVersion ? entry.key === chosenVersion.key : entry.newestId === definition.newestId),
            });
        }
    }
    const value = options.find(option => option.chosen)?.value ?? chosen.name;
    // Review F7: a phone's compact header titles it as the session's own Definition picker: "Definition — <the option>".
    const label = options.find(option => option.value === value)?.label ?? chosen.name;
    return h("span", { className: "ps-wf-picker" },
        h("label", { htmlFor: id, className: "ps-sr-only" }, "Workflow definition"),
        h("select", { id, className: "ps-workflow-input ps-wf-picker-select", value, title: compact ? `Definition — ${label}` : undefined,
            onChange: event => onChoose(event.target.value) },
            options.map(option => h("option", { key: option.value, value: option.value }, option.label))));
}

/**
 * Review UI4-F4: the numbers that tell apart a definition's children not started that read alike (the same version, made in
 * the same shown second): workflowMadeNumbers, with each creation time as shown here.
 */
function madeNumbersOf(byId, definition, views) {
    return workflowMadeNumbers(workflowUnstartedChildren(byId, definition, views), item => (item.createdAt != null ? shownTime(item.createdAt) : null));
}

/**
 * Each entry's side for Compare (review UI3-F9: one per definition of a version): its key, its words ("1.1.3", or
 * "1.1.3 · #2, #4" when the version has more than one definition), its newest child, that child's current revision and its
 * read of that revision.
 */
function versionSides(versions, views, byId = {}, numbers = new Map()) {
    return versions.filter(entry => entry.version !== null).map(entry => {
        const view = views?.[entry.newestId] ?? null;
        const revision = workflowChildDefinitionFacts(view).revision;
        const made = byId?.[entry.newestId]?.createdAt != null ? shownTime(byId[entry.newestId].createdAt) : null;
        const discriminator = workflowVersionDiscriminator(entry, made, numbers.get(entry.newestId) ?? null);
        return { key: entry.key, version: entry.version, label: [entry.version, discriminator].filter(Boolean).join(" · "),
            sessionId: entry.newestId, revision, read: Number.isSafeInteger(revision) ? view?.definitionRevisions?.[revision] ?? null : null };
    });
}

/**
 * The definition's newest revision line (07, D3), when it is not valid: one line over the graph. While the session that
 * owns it is still working (its session is in a turn: it is writing the definition), the line is calm (owner batch 7, H1):
 * `{ text, calm }`, or null for a valid revision.
 */
export function revisionLine(model, { writing = false, writer = null } = {}) {
    const revision = model?.revision;
    if (!revision || !Number.isSafeInteger(revision.revision)) return null;
    if (revision.valid !== false) return null;
    const diagnostics = (Array.isArray(revision.diagnostics) ? revision.diagnostics : []).filter(item => item && item.severity !== "warning");
    const first = diagnostics[0] ?? null;
    const where = first && Number.isSafeInteger(first.line) ? `line ${first.line}: ` : "";
    const message = typeof first?.message === "string" ? first.message.trim() : "";
    const why = message ? ` · ${where}${message}` : "";
    // UXP-GEM-05: one full stop at the end; a message that already ends its sentence (". ! ? …") gets none (it read "once..").
    const stop = /[.!?…]$/u.test(why) ? "" : ".";
    const graphRevision = Number.isSafeInteger(model?.graph?.revision) && model.graph.revision !== revision.revision ? model.graph.revision : null;
    const showing = graphRevision ? ` Showing revision ${graphRevision}.` : "";
    if (writing) {
        const count = diagnostics.length;
        return { calm: true, text: `${writer ?? "The session"} is still writing this definition. Revision ${revision.revision} has `
            + `${count || "unlisted"} error${count === 1 ? "" : "s"} so far.${showing}` };
    }
    return { calm: false, text: `Revision ${revision.revision} not valid${why}${stop}${showing}` };
}

/**
 * The selected node in the Definition view (D9 Node; finding 7): what it does in one sentence, its input and time limit,
 * an agent node's session and what its agent is told, and where each outcome goes, in the words the run's Node panel uses
 * (workflowNodeSummary). No run: nothing about visits or results. A Decision node (owner 2026-11-20) also says its
 * confidence threshold and the model Start uses (`decision`: the Workflow capability, for the Cluster Decision Default),
 * and shows its whole question, closed until opened, as a script node shows its script.
 */
export function NodeFacts({ node, yaml = null, pending = false, hidden = null, decision = null }) {
    if (!node) return h("p", { className: "ps-wf-muted" }, "Select a node to see it.");
    const row = (label, value, title = null, fact = null) => value === null || value === undefined || value === "" ? null
        : h("div", { className: "ps-wf-fact", key: label, title: title ?? undefined, "data-fact": fact ?? undefined },
            h("span", null, label), h("strong", null, value));
    const summary = workflowNodeSummary(node, { execution: null });
    const question = node.kind === "decision" || node.type === "decision" ? workflowDecisionDefinition(node, { capability: decision }) : null;
    const input = node.input !== undefined ? JSON.stringify(node.input) : node.forEach ? (typeof node.forEach === "string" ? node.forEach : "its list") : null;
    return h("section", { className: "ps-wf-def-node", "aria-label": "Node" },
        h("p", { className: "ps-wf-node-head" }, h("strong", null, node.id), ` · ${node.typeWord ?? node.label ?? node.type}`),
        summary.what ? h("p", { className: "ps-wf-what", "data-node-what": "true" }, summary.what) : null,
        summary.notes ? h("section", { className: "ps-workflow-notes", "aria-label": "Notes" },
            h("h3", null, "Notes"), h("div", null, summary.notes)) : null,
        h("div", { className: "ps-wf-facts" },
            row("Input", input),
            row("Limit", Number.isFinite(node.timeoutSeconds) ? formatSeconds(node.timeoutSeconds) : null, "Time limit"),
            question?.confidence ? row("Confidence threshold", question.confidence.text, null, "decision-confidence-threshold") : null,
            question ? row("Model", question.model.text, question.model.title, "decision-model") : null,
            summary.agent ? row("Agent session", summary.agent.sessionMode) : null,
            summary.agent ? row("Tools", summary.agent.tools, summary.agent.toolsTitle) : null),
        summary.agent?.told ? h("details", { className: "ps-wf-told" }, h("summary", null, "Prompt"), h("pre", null, summary.agent.told))
            : summary.agent?.toldWords ? h("p", { className: "ps-wf-muted" }, summary.agent.toldWords) : null,
        question ? h(DecisionQuestionSection, { definition: question }) : null,
        // OF-S2-8 (owner, 2026-11-07T23:12Z): the script and sample input and output, each closed until opened.
        h(NodeCodeSections, { node, yaml, pending, hidden }),
        summary.next.lines.length || summary.next.failure ? h("div", { className: "ps-wf-next", "aria-label": "Next" },
            h("h3", null, "Next"),
            h("ul", null, summary.next.lines.map(line => h("li", { key: line.label, "data-route": line.label },
                line.text, line.notes ? h("div", { className: "ps-workflow-notes" }, line.notes) : null))),
            summary.next.failure ? h("p", { className: "ps-wf-muted" }, summary.next.failure) : null) : null);
}

/** How far one arrow key moves the bottom panel's edge, and Shift or Page Up/Down. */
const PANEL_STEP = 16;
const PANEL_BIG_STEP = 64;
/** What stays above the bottom panel: the graph's minimum (L5) and the bars over it. */
const PANEL_ROOM_ABOVE = 190;
/** Owner 2026-11-30T07:35Z: the least height the phone's graph keeps above its panes, and the panes' own least height. */
const PANES_GRAPH_MIN = 120;
const PANES_MIN_HEIGHT = 56;
/** Review panes-split F3: the least a failure keeps on a phone (its one line). */
const FAILURE_LINE_MIN = 44;

/**
 * The bottom panel (L5): one panel at a time, closed by default; a phone shows it as a sheet with a way back (12). Open,
 * it keeps ONE height whatever tab shows (owner feedback 2026-11-06: no jumping between Node, Log and Variables), and
 * its contents scroll inside. Its top edge is a handle: drag it, or focus it and use the arrow keys (Shift or Page
 * Up/Down for bigger steps, Home and End for the smallest and largest); a double-click puts the default back. The
 * height is remembered per device class in the profile settings (workflowPanelHeights). With `side` (OF-S2-1: a desktop
 * in full screen or zen, workflowPanelIsSide), the same panel is a column to the right of the graph instead (SidePanel).
 */
export function BottomPanel({ controller, panels, panel, onPanel, mobile, children, extra = null, side = false, panes = null }) {
    if (side && !mobile) return h(SidePanel, { controller, panels, panel, onPanel, extra }, children);
    return h(UnderPanel, { controller, panels, panel, onPanel, mobile, extra, panes }, children);
}

/**
 * The phone's compact header (owner, 2026-11-29): one button in place of the panel's tab row. Owner 2026-11-30T07:35Z: an
 * icon only, and a toggle: it opens the panes at the one shown last (Node first) and closes them (`onOpen` does both);
 * aria-expanded says which. The panes' × closes them too.
 */
export function PanesButton({ open = false, onOpen, panes = "Node, Log, Variables", buttonRef = null, controls = null }) {
    // Review panes-split F7: a tool button like its neighbours (a long-press shows its tooltip on a phone). `buttonRef` is
    // the button itself, where closing the panes puts the focus.
    const wrap = React.useRef(null);
    React.useLayoutEffect(() => { if (buttonRef) buttonRef.current = wrap.current?.querySelector("button") ?? null; });
    return h("span", { ref: wrap, className: "ps-wf-panes" },
        h(WorkflowToolButton, { label: `Panes — ${panes}`, glyph: "panes", "data-action": "panes", "aria-expanded": open,
            title: open ? "close the panes" : "open the panes at the one shown last",
            "aria-controls": open && controls ? controls : undefined, onClick: onOpen }));
}

/** The tab a keyboard or click activated, focused again once the panel's tabs are drawn anew (opening or closing the
 * panel draws them in another place, which dropped the focus to the page). */
let activatedPanelTab = null;

/**
 * The panel's tab buttons: one per panel; a second click on the shown one closes it (not on a phone, whose sheet has Back).
 * UX test 2026-11-30: the WAI-ARIA tabs keyboard pattern: one tab in the Tab order (a roving tabindex: the shown one, else
 * the first), the arrow keys move along the tabs (Left and Right; Up and Down when they stand in a column), Home and End
 * to the first and last; Enter or Space shows one, and the focus stays on it.
 */
function PanelTabs({ panels, panel, onPanel, mobile = false, vertical = false }) {
    const listRef = React.useRef(null);
    const [roving, setRoving] = React.useState(null);
    React.useEffect(() => setRoving(null), [panel]);
    const stop = panels.includes(roving) ? roving : panels.includes(panel) ? panel : panels[0];
    const tabOf = id => listRef.current?.querySelector(`[role="tab"][data-panel="${id}"]`) ?? null;
    React.useLayoutEffect(() => {
        if (!activatedPanelTab || typeof document === "undefined") return;
        const tab = tabOf(activatedPanelTab);
        if (!tab) return;
        activatedPanelTab = null;
        const active = document.activeElement;
        if (!active || active === document.body || !active.isConnected) tab.focus();
    });
    const steps = vertical ? { ArrowUp: -1, ArrowDown: 1 } : { ArrowLeft: -1, ArrowRight: 1 };
    const onKeyDown = event => {
        const tab = event.target?.closest?.('[role="tab"]');
        if (!tab || !listRef.current?.contains(tab)) return;
        const at = panels.indexOf(tab.dataset.panel);
        const next = event.key in steps ? (at + steps[event.key] + panels.length) % panels.length
            : event.key === "Home" ? 0 : event.key === "End" ? panels.length - 1 : null;
        if (next === null || at < 0) return;
        event.preventDefault();
        event.stopPropagation();
        setRoving(panels[next]);
        tabOf(panels[next])?.focus();
    };
    const onFocus = event => {
        const id = event.target?.closest?.('[role="tab"]')?.dataset.panel;
        if (panels.includes(id)) setRoving(id);
    };
    // Review ux-tester-fixes 7: leaving the tabs, the Tab stop goes back to the shown tab.
    const onBlur = event => { if (!listRef.current?.contains(event.relatedTarget)) setRoving(null); };
    // Owner 2026-11-30T04:30Z: icons (codicon style), each named by its word, its hint in the tooltip and the description.
    return h("div", { ref: listRef, className: "ps-wf-panel-tabs is-icons", role: "tablist", "aria-label": "Workflow panel", onKeyDown, onFocus, onBlur,
        ...(vertical ? { "aria-orientation": "vertical" } : {}) },
        panels.map(id => h(WorkflowToolButton, { key: id, label: WORKFLOW_PANEL_TABS[id].label, glyph: `pane-${id}`, title: WORKFLOW_PANEL_TABS[id].hint,
            role: "tab", "aria-selected": panel === id, "data-panel": id, tipAbove: !vertical, tabIndex: id === stop ? 0 : -1,
            onClick: event => {
                if (typeof document !== "undefined" && document.activeElement === event.currentTarget) {
                    activatedPanelTab = id;
                    setTimeout(() => { if (activatedPanelTab === id) activatedPanelTab = null; }, 0);
                }
                onPanel(panel === id && !mobile ? null : id);
            } })));
}

/** The panel tabs' words and hints (owner, 2026-11-30T04:30Z: icons with tooltips). */
export const WORKFLOW_PANEL_TABS = Object.freeze({
    node: { label: "Node", hint: "the selected node's details" },
    log: { label: "Log", hint: "what the Workflow did, line by line" },
    variables: { label: "Variables", hint: "the run's variables now" },
    revisions: { label: "Revisions", hint: "compare two revisions" },
    test: { label: "Test", hint: "test this definition" },
});

/**
 * The bottom panel, as it was (normal mode, and a phone's sheet). `panes` (the phone's compact header, 2026-11-29): closed,
 * it shows no tab row; the header's Panes button opens the sheet, whose tabs switch the pane. `panes.id` is the sheet's id
 * (the button's aria-controls); opening moves the focus to the sheet's shown tab, and closing puts it back on
 * `panes.returnRef` (review F5) when it was in the sheet.
 */
function UnderPanel({ controller, panels, panel, onPanel, mobile, children, extra = null, panes = null }) {
    const sheetRef = React.useRef(null);
    const device = mobile ? "phone" : "desktop";
    const stored = useControllerSelector(controller, state => state.ui.workflowPanelHeights?.[device] ?? null);
    const [dragHeight, setDragHeight] = React.useState(null);
    const [room, setRoom] = React.useState(Infinity);
    // The panel's container height bounds it: the graph keeps its minimum above it.
    React.useEffect(() => {
        const box = sheetRef.current?.parentElement;
        if (!box) return undefined;
        const measure = () => {
            const height = box.getBoundingClientRect().height;
            // Owner 2026-11-30T07:35Z: the phone's panes split the stage with the graph, which keeps PANES_GRAPH_MIN above
            // them, plus the timeline under it.
            let above = PANEL_ROOM_ABOVE;
            if (panes) {
                const graph = box.querySelector(":scope > .ps-wf-stage-graph");
                const main = graph?.querySelector(":scope > .ps-wf-main:not([hidden])");
                above = PANES_GRAPH_MIN + (graph && main ? graph.getBoundingClientRect().height - main.getBoundingClientRect().height : 0);
            }
            if (height > 0) setRoom(current => (current === height - above ? current : Math.max(WORKFLOW_PANEL_HEIGHT_MIN, height - above)));
        };
        measure();
        if (typeof ResizeObserver === "undefined") return undefined;
        const observer = new ResizeObserver(measure);
        // Review panes-split F5: the phone's panes also watch the graph's column and its parts (a timeline that mounts
        // later takes room from them).
        const column = panes ? box.querySelector(":scope > .ps-wf-stage-graph") : null;
        const watch = () => {
            observer.disconnect();
            observer.observe(box);
            if (column) for (const part of column.children) observer.observe(part);
            measure();
        };
        watch();
        const mounts = column && typeof MutationObserver !== "undefined" ? new MutationObserver(watch) : null;
        mounts?.observe(column, { childList: true });
        return () => { observer.disconnect(); mounts?.disconnect(); };
    }, [Boolean(panel)]);
    const height = workflowPanelHeight({ [device]: dragHeight ?? stored ?? undefined }, device, room);
    const keep = next => controller.dispatch({ type: "ui/workflowPanelHeight", device,
        height: next === null ? null : workflowPanelHeight({ [device]: next }, device, room) });
    // The phone's Back gesture closes the sheet first (12): the sheet adds one history entry while it is open.
    React.useEffect(() => {
        if (!mobile || !panel || typeof window === "undefined") return undefined;
        let closedByBack = false;
        const entry = { psWorkflowSheet: true };
        window.history.pushState(entry, "");
        const onPop = () => { closedByBack = true; onPanel(null); };
        window.addEventListener("popstate", onPop);
        return () => {
            window.removeEventListener("popstate", onPop);
            if (!closedByBack && window.history.state?.psWorkflowSheet) window.history.back();
        };
    }, [mobile, Boolean(panel)]);
    const opened = React.useRef(false);
    React.useLayoutEffect(() => {
        if (!panes) return;
        if (panel && !opened.current) sheetRef.current?.querySelector('[role="tab"][aria-selected="true"]')?.focus();
        // Review panes-split F2: every close (×, the Panes toggle, Back) puts the focus on Panes, wherever it was.
        if (!panel && opened.current && panes.returnRef?.current?.isConnected) panes.returnRef.current.focus();
        opened.current = Boolean(panel);
    }, [Boolean(panes), panel]);
    const tabs = h(PanelTabs, { panels, panel, onPanel, mobile });
    if (!panel) return panes ? null : h("div", { ref: sheetRef, className: "ps-wf-panel is-closed" }, tabs, extra);
    const onPointerDown = event => {
        if (event.button !== undefined && event.button !== 0) return;
        event.preventDefault();
        const startY = event.clientY;
        const startHeight = height;
        const target = event.currentTarget;
        target.setPointerCapture?.(event.pointerId);
        const move = next => setDragHeight(workflowPanelHeight({ [device]: startHeight - (next.clientY - startY) }, device, room));
        const up = next => {
            target.removeEventListener("pointermove", move);
            target.removeEventListener("pointerup", up);
            target.removeEventListener("pointercancel", up);
            keep(startHeight - (next.clientY - startY));
            setDragHeight(null);
        };
        target.addEventListener("pointermove", move);
        target.addEventListener("pointerup", up);
        target.addEventListener("pointercancel", up);
    };
    const onKeyDown = event => {
        const big = event.shiftKey ? PANEL_BIG_STEP : PANEL_STEP;
        const by = { ArrowUp: big, ArrowDown: -big, PageUp: PANEL_BIG_STEP, PageDown: -PANEL_BIG_STEP }[event.key];
        if (by !== undefined) { event.preventDefault(); keep(height + by); }
        else if (event.key === "Home") { event.preventDefault(); keep(WORKFLOW_PANEL_HEIGHT_MIN); }
        else if (event.key === "End") { event.preventDefault(); keep(Number.isFinite(room) ? room : height + PANEL_BIG_STEP * 4); }
    };
    // Owner 2026-11-30T07:35Z: the phone's panes (`panes`) are not a sheet over the graph but a split under it (beside it on
    // a phone held sideways, CSS): nothing is covered, so the graph, its controls and the timeline stay live.
    return h("div", { ref: sheetRef, id: panes?.id ?? undefined, className: `ps-wf-panel${panes ? " is-panes" : mobile ? " is-sheet" : ""}`, "data-panel": panel,
        style: { height: `${height}px` } },
        h("div", { className: "ps-wf-panel-resize", role: "separator", tabIndex: 0, "aria-orientation": "horizontal",
            "aria-label": "Resize the bottom panel", "aria-valuemin": WORKFLOW_PANEL_HEIGHT_MIN,
            "aria-valuemax": Number.isFinite(room) ? Math.round(room) : undefined, "aria-valuenow": Math.round(height),
            title: "Drag, or use the arrow keys, to resize. Double-click puts it back.",
            onPointerDown, onKeyDown, onDoubleClick: () => keep(null) }),
        // Owner 2026-11-30T07:35Z: no "← Graph": the tabs, then × at the bar's right end, as on a desktop.
        h("div", { className: "ps-wf-panel-bar" },
            tabs, extra,
            h("button", { type: "button", className: "ps-wf-panel-close", "aria-label": panes ? "Close panes" : "Close the panel",
                title: panes ? "Close panes" : "Close", onClick: () => onPanel(null) }, "✕")),
        h("div", { className: "ps-wf-panel-body" }, children));
}

/** How far one arrow key moves the side panel's edge, and Shift or Page Up/Down. */
const SIDE_PANEL_STEP = 16;
const SIDE_PANEL_BIG_STEP = 64;

/**
 * Owner, 2026-11-07T16:29Z (OF-S2-1): in full screen and zen on a desktop, the panel is a column to the right of the graph
 * (WorkflowStage), with the same tabs, content and open state as the bottom panel, so a mode change keeps what was open.
 * Open, it keeps ONE width whatever tab shows, and its contents scroll inside. Its left edge is a handle: drag it, or focus
 * it and use the arrow keys (Left widens, Right narrows; Shift or Page Up/Down for bigger steps, Home and End for the
 * narrowest and widest); a double-click puts the default back. The graph keeps WORKFLOW_GRAPH_MIN_WIDTH to its left. The
 * width is remembered in the profile settings (workflowPanelWidths). Closed, it is a slim strip at the right edge with
 * the tabs stacked, so one click opens it.
 */
function SidePanel({ controller, panels, panel, onPanel, children, extra = null }) {
    const columnRef = React.useRef(null);
    const stored = useControllerSelector(controller, state => state.ui.workflowPanelWidths?.desktop ?? null);
    const [dragWidth, setDragWidth] = React.useState(null);
    const [room, setRoom] = React.useState(Infinity);
    // The split's width bounds it: the graph keeps its minimum to its left.
    React.useEffect(() => {
        const box = columnRef.current?.parentElement;
        if (!box) return undefined;
        const measure = () => {
            const width = box.getBoundingClientRect().width;
            if (width > 0) setRoom(current => (current === width - WORKFLOW_GRAPH_MIN_WIDTH ? current : Math.max(WORKFLOW_PANEL_WIDTH_MIN, width - WORKFLOW_GRAPH_MIN_WIDTH)));
        };
        measure();
        if (typeof ResizeObserver === "undefined") return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(box);
        return () => observer.disconnect();
    }, [Boolean(panel)]);
    const width = workflowPanelWidth({ desktop: dragWidth ?? stored ?? undefined }, room);
    const keep = next => controller.dispatch({ type: "ui/workflowPanelWidth", width: next === null ? null : workflowPanelWidth({ desktop: next }, room) });
    if (!panel) {
        return h("div", { ref: columnRef, className: "ps-wf-panel is-side is-closed" }, h(PanelTabs, { panels, panel, onPanel, vertical: true }), extra);
    }
    const onPointerDown = event => {
        if (event.button !== undefined && event.button !== 0) return;
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = width;
        const target = event.currentTarget;
        target.setPointerCapture?.(event.pointerId);
        const move = next => setDragWidth(workflowPanelWidth({ desktop: startWidth - (next.clientX - startX) }, room));
        const up = next => {
            target.removeEventListener("pointermove", move);
            target.removeEventListener("pointerup", up);
            target.removeEventListener("pointercancel", up);
            keep(startWidth - (next.clientX - startX));
            setDragWidth(null);
        };
        target.addEventListener("pointermove", move);
        target.addEventListener("pointerup", up);
        target.addEventListener("pointercancel", up);
    };
    const onKeyDown = event => {
        const big = event.shiftKey ? SIDE_PANEL_BIG_STEP : SIDE_PANEL_STEP;
        const by = { ArrowLeft: big, ArrowRight: -big, PageUp: SIDE_PANEL_BIG_STEP, PageDown: -SIDE_PANEL_BIG_STEP }[event.key];
        if (by !== undefined) { event.preventDefault(); keep(width + by); }
        else if (event.key === "Home") { event.preventDefault(); keep(WORKFLOW_PANEL_WIDTH_MIN); }
        else if (event.key === "End") { event.preventDefault(); keep(Number.isFinite(room) ? room : width + SIDE_PANEL_BIG_STEP * 4); }
    };
    return h("div", { ref: columnRef, className: "ps-wf-panel is-side", "data-panel": panel, style: { width: `${width}px` } },
        h("div", { className: "ps-wf-panel-resize is-vertical", role: "separator", tabIndex: 0, "aria-orientation": "vertical",
            "aria-label": "Resize the side panel", "aria-valuemin": WORKFLOW_PANEL_WIDTH_MIN,
            "aria-valuemax": Number.isFinite(room) ? Math.round(room) : undefined, "aria-valuenow": Math.round(width),
            title: "Drag, or use the arrow keys, to resize. Double-click puts it back.",
            onPointerDown, onKeyDown, onDoubleClick: () => keep(null) }),
        h("div", { className: "ps-wf-panel-bar" },
            h(PanelTabs, { panels, panel, onPanel }), extra,
            h("button", { type: "button", className: "ps-wf-panel-close", "aria-label": "Close the panel", title: "Close", onClick: () => onPanel(null) }, "✕")),
        h("div", { className: "ps-wf-panel-body" }, children));
}

/**
 * The graph area and its panel (OF-S2-1). `side`: the panel is a column to the right of the graph, from below the header
 * bars to the bottom; the graph's own column keeps what goes with it (the YAML view, the replay timeline). Otherwise the
 * panel follows the graph, under it, exactly as before.
 */
export function WorkflowStage({ side, panel, children, sheet = false, covered = false }) {
    // Spread, not passed as one list, so the graph's parts keep their places (and need no keys) as before.
    const parts = Array.isArray(children) ? children : [children];
    // Owner 2026-11-30T07:35Z: on a compact phone (`sheet`) the graph and its timeline, then the panes, split the stage
    // (beside each other on a phone held sideways); nothing is covered, so nothing is inert. Elsewhere (a desktop, a tablet)
    // the parts are as before.
    if (sheet) return h("div", { className: `ps-wf-stage${covered ? " has-panes" : ""}` }, h("div", { className: "ps-wf-stage-graph" }, ...parts), panel);
    if (!side) return h(React.Fragment, null, ...parts, panel);
    return h("div", { className: "ps-wf-split", "data-panel-place": "side" }, h("div", { className: "ps-wf-split-graph" }, ...parts), panel);
}

/** The graph's display mode as it fits itself (F8): with a desktop's side panel, its opening and closing change the area
 * too, and an untouched graph fits it again. A phone's panes do not (UX test 2026-11-30: fitted into the 120 px left above
 * them, a 320 px phone's nodes were 10 x 3 px): the graph keeps its zoom and moves its focus node into view (WorkflowFlow). */
export function workflowGraphMode(displayMode, side, panelOpen) {
    return side ? `${displayMode}${panelOpen ? ":panel" : ""}` : displayMode;
}

/** The Definition view (07). `definition.newestId` is the workflow child whose definition it shows. */
function DefinitionView({ controller, definition, tab, setTab, mobile, onStarted, ownerTitle = null, ownerWorking = false, displayMode = "normal",
    newestId = null, onShowNewest = null, versions = [], chosenVersion = null, gone = false, compact = false }) {
    const child = useWorkflowChild(controller, definition.newestId);
    const { sessionId, session, view, workflowModel, places } = child;
    const projection = useDefinitionProjection(child);
    const graph = projection ? projection.definition : null;
    const decision = useControllerSelector(controller, state => state.ui.workflowDecision);
    const decisionStartModels = workflowStartModels(graph?.states, { decision }).filter(entry => entry.kind === "decision");
    const decisionBlocked = decisionStartModels.some(entry => entry.available !== true);
    const nodes = projection ? projection.nodes : EMPTY_NODES;
    const selected = nodes.find(node => node.id === view.selectedNodeId) || nodes.find(node => node.id === graph?.initial) || nodes[0] || null;
    const runCommand = view.runCommand ?? null;
    const publication = React.useMemo(() => workflowDefinitionControls(workflowModel, runCommand), [workflowModel, runCommand]);
    const editor = React.useMemo(() => {
        const made = workflowDraftEditor(workflowModel, runCommand);
        return made ? { ...made, sessionId } : null;
    }, [workflowModel, runCommand, sessionId]);
    const startControl = definition.startable && publication
        ? publication.controls.find(control => control.operation === "publish_and_start" || control.operation === "start") ?? null : null;
    const [mode, setMode] = React.useState("graph");
    const [starting, setStarting] = React.useState(false);
    // Run again (W8): another Workflow from this definition. On the tested engine the session starts it with the same YAML.
    const startedAlready = !definition.startable && definition.workflows.length > 0;
    const [asking, setAsking] = React.useState(false);
    // "Start…" from the Workflows list opens the Start form here once the definition's commands are read.
    React.useEffect(() => {
        if (!tab.start) return;
        if (startControl) {
            setTab({ start: false });
            if (startControl.enabled) setStarting(true);
        } else if (!definition.startable) setTab({ start: false });
    }, [tab.start, startControl?.enabled, definition.startable]);
    // "Start another…" from the Workflows list opens its form here.
    React.useEffect(() => {
        if (!tab.another) return;
        setTab({ another: false });
        if (startedAlready) setAsking(true);
    }, [tab.another, startedAlready]);
    // Test mode (spec 16): hidden unless the server lists a test operation for this workflow (PILOTSWARM_WORKFLOW_TEST_MODE=on).
    const testing = workflowTestModeListed(workflowModel);
    const panels = testing ? [...WORKFLOW_DEFINITION_PANELS, "test"] : WORKFLOW_DEFINITION_PANELS;
    const panel = panels.includes(tab.definitionPanel) ? tab.definitionPanel : null;
    // OF-S2-1: full screen and zen on a desktop put the panel beside the graph.
    const side = workflowPanelIsSide(displayMode, mobile);
    // Owner 2026-11-30T04:30Z: selecting a node (a click, a tap, a second tap, the keyboard) only selects it; the panel
    // opens from its own tabs (Panes on a phone), and an open Node panel shows the node selected.
    const select = id => controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedNodeId: id } });
    const onPanel = id => setTab(id ? { definitionPanel: id, definitionPanelLast: id } : { definitionPanel: null });
    const panesRef = React.useRef(null);
    const sheetId = `wf-panes-${React.useId().replace(/:/g, "")}`;
    const onPlaces = React.useCallback(steps => controller.dispatch({ type: "ui/workflowLayout", key: `session:${sessionId}`, steps, at: Date.now() }),
        [controller, sessionId]);
    const onGraphView = React.useCallback(graphView => controller.dispatch({ type: "ui/workflowView", sessionId, view: { graphView } }), [controller, sessionId]);
    const line = revisionLine(workflowModel, { writing: ownerWorking, writer: ownerTitle });
    const revision = Number.isSafeInteger(workflowModel?.revision?.revision) ? workflowModel.revision.revision : null;
    const notice = workflowRunCommandNotice(runCommand);
    const nextNumber = definition.workflows.length + 1;
    // F9 (owner, 2026-11-06T19:40Z): which definition this is: its version, and while it has not started, a draft (or not
    // started) and when it was made. A child not started that is not the newest says so, with the way to the newest.
    const facts = workflowChildDefinitionFacts(view);
    const headline = workflowDefinitionHeaderText({ revision, version: facts.version, state: facts.state, started: !definition.startable,
        made: session?.createdAt != null ? shownTime(session.createdAt) : null });
    const older = Boolean(newestId) && newestId !== sessionId;
    // OF-S2-8: the node's script and samples, from this definition's YAML (read when its panel shows a node).
    const nodeYaml = useWorkflowRevisionYaml(controller, sessionId, view, workflowModel, panel === "node" && Boolean(selected));
    const nodeCode = { yaml: nodeYaml.yaml, pending: nodeYaml.pending, hidden: nodeYaml.hidden };
    return h("div", { className: "ps-wf-body" },
        // Owner 2026-11-30T04:30Z: the Definition view's second row: its actions, then its words (muted; they give way with an
        // ellipsis, the whole in the tooltip); "Not the newest: show the newest" is an icon among the actions.
        h("div", { className: "ps-wf-bar is-def-actions is-stage-one" },
            // Owner, 2026-11-06T13:43Z (F1): icons; each keeps its words as its name and explains itself in its tooltip.
            h("span", { className: "ps-wf-head-actions" },
                older && onShowNewest ? h(WorkflowToolButton, { label: "Show the newest", glyph: "newest", "data-action": "show-newest",
                    title: "Not the newest: show the newest", onClick: onShowNewest }) : null,
                startControl ? h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start",
                    disabled: !startControl.enabled || decisionBlocked,
                    title: decisionBlocked ? "Decision nodes are unavailable for this definition" : startControl.enabled
                        ? workflowTabButtonTip("start", { number: nextNumber }) : startControl.title,
                    onClick: () => setStarting(true) }) : null,
                startedAlready ? h(WorkflowToolButton, { label: "Start another…", glyph: "start-another", "data-action": "start-another",
                    disabled: decisionBlocked,
                    title: decisionBlocked ? "Decision nodes are unavailable for this definition"
                        : workflowTabButtonTip("start-another", { name: definition.name, number: nextNumber }), onClick: () => setAsking(true) }) : null,
                h(WorkflowToolButton, { label: "YAML", glyph: "yaml", title: workflowTabButtonTip("yaml"), "aria-pressed": mode === "yaml",
                    onClick: () => setMode(mode === "yaml" ? "graph" : "yaml") }),
                h(WorkflowToolButton, { label: "Compare", glyph: "compare", title: workflowTabButtonTip("compare"), "aria-pressed": panel === "revisions",
                    onClick: () => onPanel(panel === "revisions" ? null : "revisions") })),
            h("span", { className: "ps-wf-bar-text is-info", "data-definition-child": sessionId, title: headline || undefined }, headline),
            // Review F7: the phone's compact header, its second row: Panes in place of the panel's tab row.
            compact ? h(PanesButton, { open: Boolean(panel), panes: panels.includes("test") ? "Node, Revisions, Test" : "Node, Revisions",
                buttonRef: panesRef, controls: sheetId,
                onOpen: () => onPanel(panel ? null : (panels.includes(tab.definitionPanelLast) ? tab.definitionPanelLast : "node")) }) : null),
        // Review UI4-F1: the version chosen was deleted; the view shows the newest instead, and says so.
        gone ? h("p", { className: "ps-wf-line is-quiet", role: "status", "data-choice": "gone" }, "The version you chose was deleted. Showing the newest.")
            : null,
        line ? h("p", { className: `ps-wf-line ${line.calm ? "is-quiet" : "is-error"}`, role: "status", "data-drafting": line.calm ? "true" : undefined },
            line.text) : null,
        h(DecisionAvailabilityNotice, { states: graph?.states, decision }),
        notice ? h(WorkflowRunCommandNotice, { controller, sessionId, notice }) : null,
        h(WorkflowStage, { side, sheet: compact, covered: Boolean(panel), panel: h(BottomPanel, { controller, panels, panel, mobile, side,
            panes: compact ? { id: sheetId, returnRef: panesRef } : null, onPanel },
            panel === "node" ? h(NodeFacts, { node: selected, ...nodeCode, decision })
                : panel === "test" ? h(TestPanel, { controller, child, runCommand })
                : panel === "revisions"
                    // Owner, 2026-11-07T00:03Z: two versions of the name (each its own child in stage 1), and this version's
                    // revisions when it has more than one.
                    ? (versions.length >= 2 || (revision !== null && revision >= 2)
                        ? h(React.Fragment, null,
                            versions.length >= 2 ? h(WorkflowVersionCompare, { controller, versions, chosen: chosenVersion }) : null,
                            revision !== null && revision >= 2
                                ? h(WorkflowRevisionCompare, { controller, sessionId, latest: revision, reads: view.definitionRevisions ?? null }) : null)
                        : h("p", { className: "ps-wf-muted" }, revision === null ? "Loading…" : "1 version · 1 revision"))
                    : null) },
        h("div", { className: "ps-wf-main", hidden: mode !== "graph" || undefined },
            graph ? h(WorkflowGraph, { definition: graph, nodes, selected, select, scope: sessionId, viewport: view.graphView ?? null, onViewport: onGraphView,
                places: places ?? null, onPlaces, mobile, mode: workflowGraphMode(displayMode, side, Boolean(panel)),
                anchor: view.selectedNodeId ?? null, panes: compact && Boolean(panel) })
                // No graph to draw: the line above says why; its errors are listed under it (folded while the session writes).
                : projection && line ? (line.calm
                    ? h("details", { className: "ps-wf-errors" }, h("summary", null, "Errors so far"), h(WorkflowDiagnostics, { diagnostics: projection.diagnostics }))
                    : h("div", { className: "ps-wf-errors" }, h(WorkflowDiagnostics, { diagnostics: projection.diagnostics })))
                : projection ? h(WorkflowNoGraph, { projection })
                : h("p", { className: "ps-wf-muted" }, view.error || "Loading the definition…")),
        mode === "yaml" ? h("div", { className: "ps-wf-main ps-wf-yaml" },
            editor ? h(WorkflowDraftEditor, { key: sessionId, controller, sessionId, model: editor, savedEdit: view.draftEdit ?? null })
                : h(WorkflowYamlView, { key: sessionId, controller, sessionId, model: workflowModel, reads: view.definitionRevisions ?? null })) : null),
        starting && startControl ? h(StartDialog, { controller, sessionId, publication, control: startControl, name: definition.name, number: nextNumber,
            decision, models: decisionStartModels,
            onClose: () => setStarting(false), onStarted: () => { setStarting(false); onStarted(sessionId); } }) : null,
        // Review UI-13: Start another repeats the definition's newest Workflow, filled with its own inputs when the read has them.
        asking ? h(StartDialog, { controller, sessionId, name: definition.name, number: nextNumber,
            source: { number: definition.workflows.find(item => item.sessionId === definition.newestId)?.number ?? null,
                inputs: workflowRunInputs(workflowModel) },
            publication: { inputsSchema: publication?.inputsSchema ?? graphInputsSchema(workflowModel), revision, publishedRevision: revision,
                state: "published", valid: true },
            decision, models: workflowStartModels(graph?.states, { decision, chosen: workflowModel?.run?.agentModels ?? null })
                .filter(entry => entry.kind === "decision"),
            onAsk: ({ inputs, vars, noInputs }) => controller.startAnotherWorkflow(sessionId, { inputs, vars, noInputs }),
            onClose: () => setAsking(false), onStarted: () => setAsking(false) }) : null);
}

/** The inputs schema of a definition's graph, when its read model has one; null otherwise. */
function graphInputsSchema(model) {
    const schema = model?.graph?.inputsSchema;
    return schema && typeof schema === "object" && !Array.isArray(schema) ? schema : null;
}

/**
 * The Test panel of the Definition view: test mode (spec 16), shown only when the server lists a test operation for the
 * workflow (the deployment sets PILOTSWARM_WORKFLOW_TEST_MODE=on). It is the old screen's test review, its test runs
 * and, for the test run chosen, its held calls, its virtual clock and the answer form, from the same components. Test
 * runs are not Workflows: they show here only.
 */
function TestPanel({ controller, child, runCommand }) {
    const { sessionId, session, view, readModel, workflowModel, readError } = child;
    const controls = React.useMemo(() => workflowTestControls(readModel ?? workflowModel, runCommand), [readModel, workflowModel, runCommand]);
    const responder = React.useMemo(() => workflowTestResponder(readModel, runCommand), [readModel, runCommand]);
    const run = readModel?.run && readModel.run.mode === "test" ? readModel.run : null;
    const answering = view.answeringInterceptionId ?? null;
    return h("div", { className: "ps-wf-test", "data-panel": "test" },
        controls ? h(WorkflowTestPanel, { controller, sessionId, model: controls })
            : h("p", { className: "ps-wf-muted" }, workflowModel?.definition?.state === "published" ? WORKFLOW_TEST_NEEDS_DRAFT_TEXT
                : "This workflow takes no test from people."),
        h(WorkflowRunPicker, { controller, sessionId, workflowModel, selectedRunId: view.selectedRunId ?? null, ownModelLoaded: readModel != null,
            error: readError }),
        run?.test ? h("div", { className: "ps-workflow-test-calls" },
            h(WorkflowTestInterceptions, { test: run.test, controller, sessionId, responder, answering, history: run.history ?? null,
                onLoadOlder: restart => controller.loadOlderWorkflowHistory(sessionId, { restart }), parentSessionId: session?.parentSessionId ?? null }),
            responder?.advance ? h(WorkflowTestClock, { controller, sessionId, responder }) : null,
            responder?.respond && answering
                ? h(WorkflowTestAnswer, { controller, sessionId, responder, interceptionId: answering, parentSessionId: session?.parentSessionId ?? null })
                : null) : null);
}

/** The Workflows list (08, W1): one row per Workflow of the definition, newest first. */
function WorkflowList({ controller, definition, byId, views, onOpen, onStart, onAnother, onShowChild = null, compact = false }) {
    const rows = [...definition.workflows].reverse();
    // F9 (owner, 2026-11-06T19:40Z): the definition's children that have not started (a session's new draft is one), newest
    // first: one line says so; each opens in the Definition view with its version and when it was made.
    const unstarted = workflowUnstartedChildren(byId, definition, views);
    const unstartedLine = rows.length || unstarted.length > 1 ? workflowUnstartedLine(unstarted) : null;
    // Review UI4-F4: two that would read alike (the same version, made in the same second) say their numbers.
    const numbers = workflowMadeNumbers(unstarted, item => (item.createdAt != null ? shownTime(item.createdAt) : null));
    const itemWords = item => [item.version ?? null, item.state === "draft" ? "draft" : "not started",
        workflowMadeWords(item.createdAt != null ? shownTime(item.createdAt) : null, numbers.get(item.sessionId) ?? null)].filter(Boolean).join(" · ");
    const ids = rows.map(row => row.sessionId);
    const histories = useControllerSelector(controller, state => state.history.bySessionId);
    const stamp = rows.map(row => `${row.sessionId}:${byId?.[row.sessionId]?.updatedAt ?? ""}`).join(",");
    // The newest Workflows' states, revisions and times come from their read models and events.
    React.useEffect(() => {
        for (const id of ids.slice(0, LIST_READ_LIMIT)) {
            controller.ensureSessionHistory(id).catch(() => {});
            controller.ensureWorkflowReadModel(id).catch(() => {});
        }
    }, [controller, stamp]);
    return h("div", { className: "ps-wf-body" },
        unstartedLine ? h("div", { className: "ps-wf-unstarted", role: "status", "data-count": unstarted.length },
            h("p", { className: "ps-wf-line" }, unstartedLine,
                unstarted.length === 1 && onShowChild ? h(React.Fragment, null, " ",
                    h("button", { type: "button", className: "ps-link-button", "data-action": "show-unstarted",
                        onClick: () => onShowChild(unstarted[0].sessionId) }, "Show it"), " ",
                    h("button", { type: "button", className: "ps-link-button", "data-action": "start-unstarted",
                        onClick: () => onShowChild(unstarted[0].sessionId, { start: true }) }, "Start…")) : null),
            unstarted.length > 1 ? h("ul", { className: "ps-wf-unstarted-list", "aria-label": "Not started" },
                unstarted.map(item => h("li", { key: item.sessionId, "data-session-id": item.sessionId },
                    h("span", null, itemWords(item)), " ",
                    onShowChild ? h("button", { type: "button", className: "ps-link-button", "data-action": "show-unstarted",
                        "aria-label": `Show ${itemWords(item)}`, onClick: () => onShowChild(item.sessionId) }, "Show it") : null))) : null) : null,
        rows.length === 0
            ? h("div", { className: "ps-wf-empty" }, h("p", null, "No Workflows yet."), definition.startable
                ? h("button", { type: "button", className: "ps-mini-button is-primary", onClick: onStart }, "Start…") : null)
            : h("div", { className: "ps-wf-list", role: "table", "aria-label": `Workflows of ${definition.name}` },
                h("div", { className: "ps-wf-list-row is-head", role: "row" },
                    ["#", "State", "Version", "Started", "Took"].map(label => h("span", { key: label, role: "columnheader" }, label))),
                rows.map(row => {
                    const session = byId?.[row.sessionId] ?? null;
                    const view = views?.[row.sessionId] ?? null;
                    const state = workflowStateOf(session, view);
                    const model = workflowChildModel(view);
                    const live = Array.isArray(model?.runs) ? model.runs.find(run => run?.mode === "live") ?? null : null;
                    const times = workflowRunTimes(histories?.get?.(row.sessionId)?.events, live?.runId ?? null);
                    const reason = state?.key === "failed" && model?.run && model.run.mode !== "test" ? workflowFailure(model.run)?.reason ?? null : null;
                    // Review UI-16: a real row with cells; its action is a named button in its first cell (a click anywhere on
                    // the row does the same).
                    return h("div", { key: row.sessionId, role: "row", className: "ps-wf-list-row is-action", "data-session-id": row.sessionId,
                        onClick: event => { if (!event.target.closest?.("button")) onOpen(row.sessionId); } },
                        h("span", { role: "cell", className: "ps-wf-list-number" },
                            h("button", { type: "button", className: "ps-link-button", "aria-label": `Open ${definition.name} #${row.number}`,
                                onClick: () => onOpen(row.sessionId) }, `#${row.number}`)),
                        h("span", { role: "cell", className: "ps-wf-list-state" }, h(StateChip, { state }),
                            reason ? h("span", { className: "ps-wf-list-reason" }, reason) : null),
                        // Owner, 2026-11-07T00:03Z: every Workflow says its version (and its revision when past 1).
                        h("span", { role: "cell", className: "ps-wf-list-version" }, workflowListVersionText({ revision: live?.revision ?? null,
                            version: workflowChildDefinitionFacts(view).version })),
                        h("span", { role: "cell", className: "ps-wf-list-started" }, times.started !== null ? shownTime(times.started) : "—"),
                        h("span", { role: "cell", className: "ps-wf-list-took" }, times.took !== null ? workflowElapsedText(times.took) : "—"));
                })),
        // A phone's compact header has this button in its row (owner, 2026-11-29: no row for one button).
        rows.length && !compact ? h("div", { className: "ps-wf-bar is-foot" },
            definition.startable
                ? h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start",
                    title: workflowTabButtonTip("start", { number: rows.length + 1 }), onClick: onStart })
                // Run again (W8): another Workflow from this definition, which the session starts with the same YAML.
                : h(WorkflowToolButton, { label: "Start another…", glyph: "start-another", "data-action": "start-another",
                    title: workflowTabButtonTip("start-another", { name: definition.name, number: rows.length + 1 }), onClick: onAnother })) : null);
}

/**
 * Owner 2026-11-30T04:30Z: Step re-run, the header's icon left of Full re-run (Run again…): Re-run from here… for the step
 * selected (`node`, its visit `visit`; in a replay, the step shown), as the "Re-run from <node> (visit n)…" sheet. `state`
 * says whether it may and why not.
 */
function StepRerunButton({ visit, node, frame, state, onRerun }) {
    const label = "Step re-run";
    const target = visit ? `Re-run from ${frame?.stateId ?? node?.id} (visit ${visit.ordinal})…` : null;
    return h(WorkflowToolButton, { label, glyph: "rerun-step", "data-action": "rerun-step", "data-execution": visit?.id,
        disabled: !state.enabled, title: state.enabled && target ? target : target && state.title ? `${target} ${state.title}` : state.title,
        onClick: () => onRerun(visit?.id ?? null, state.mode) });
}

/** One Workflow (08): its header, controls by state, its failure first, its graph and its bottom panel. */
export function WorkflowRunView({ controller, definition, workflow, tab, setTab, mobile, phone = false, onOpen, nodeStateId = null, displayMode = "normal",
    sessionRevision = null, extraActions = null, runAgain = null, rerun = null, compactHead = false, onList = null }) {
    // The phone's compact header (owner, 2026-11-29): the host's header row holds the Workflow picker; this bar is its
    // second row (the state with the time, the actions, Panes), and the panel shows no tab row.
    const compact = phone && compactHead;
    const panesRef = React.useRef(null);
    const sheetId = `wf-panes-${React.useId().replace(/:/g, "")}`;
    const child = useWorkflowChild(controller, workflow.sessionId, rerun?.numberOf ?? null);
    const { sessionId, session, view, places, events, projection, readModel, workflowModel, readError } = child;
    // Live while it is shown, also when its session's chat is the active session (the companion subscription).
    React.useEffect(() => controller.watchWorkflow(sessionId), [controller, sessionId]);
    // A Workflow is its live run: a test run chosen in the Definition view's Test panel (test mode) is not shown here.
    React.useEffect(() => {
        if (view.selectedRunId) controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedRunId: null } });
    }, [controller, sessionId, view.selectedRunId]);
    // Owner 2026-11-09T03:37Z (the timeline as a viewing mode; FU-26's replay folded into it): under the graph of every
    // run, running or ended, a timeline of its loaded visits. Its right end is Live: the graph as it is now, which
    // follows new visits. `replayId` is the visit shown in history (the graph as it stood when that visit began), or null
    // for Live. It is kept by visit, not by position, so new visits (the run keeps going) and older ones loaded later do not
    // move it, and history never returns to Live by itself; only Play does, at the right end.
    // UXP-TL-04 (owner, TEST at 09d98247): the loaded visits change at both ends while a long run runs (the read's newest
    // page and the events' window slide on as visits arrive; the Log reads older events while a visit shown in history is
    // older than its loaded lines), so the timeline keeps every visit of the run it has seen (workflowTimelineVisits): a
    // visit shown never leaves it, and a Step back can go on to the visits seen before it.
    // An older page read for this run is taken as it came, even when the run's newest page has moved on since and the read
    // view leaves it out until it joins again (workflowRunRows' gaps), so a Step back can always reach what it loaded.
    const seen = React.useRef(null);
    const olderRows = view.olderHistory?.runId === projection?.runId ? view.olderHistory?.sections?.executions?.items : null;
    const visits = React.useMemo(() => {
        const older = Array.isArray(olderRows) ? olderRows.map(workflowExecutionOfRow).filter(Boolean) : [];
        seen.current = workflowTimelineVisits(seen.current, projection?.runId ?? null, [...older, ...(projection?.allExecutions ?? [])]);
        return seen.current.list;
    }, [projection?.runId, projection?.allExecutions, olderRows]);
    const frames = React.useMemo(() => workflowReplayFrames(visits), [visits]);
    const transitions = React.useMemo(() => workflowTransitions(visits, child.definition), [visits, child.definition]);
    const [replayId, setReplayId] = React.useState(null);
    const [playing, setPlaying] = React.useState(false);
    React.useEffect(() => { setReplayId(null); setPlaying(false); }, [sessionId]);
    const timeline = projection !== null && projection !== undefined;
    const found = replayId === null ? -1 : frames.findIndex(item => item.nodeExecutionId === replayId);
    // R8: a visit shown in history that left the loaded window: the oldest loaded visit, never Live.
    const replayIndex = replayId === null || !timeline ? null : found >= 0 ? found : frames.length ? 0 : null;
    React.useEffect(() => {
        if (replayId !== null && found < 0 && frames.length) setReplayId(frames[0].nodeExecutionId);
    }, [replayId, found, frames]);
    const frame = replayIndex !== null ? frames[replayIndex] ?? null : null;
    const frameAt = frame ? frame.atMs : null;
    const replayed = React.useMemo(() => frameAt !== null ? child.projectAt(frameAt) : null, [frameAt, child.projectAt]);
    const newest = frames.length - 1;
    // Review header-two-rows R3-2: each navigation (a timeline control, Live, a node selected) takes a new intent; a slower
    // one still loading (Full rewind, a Step back that reads older visits) moves the view only while its intent is the last.
    const intent = React.useRef(0);
    // R3-7: the status is announced on a change of mode and after a step the person moved to (`deliberate`), not on Play's
    // steps or new live visits.
    const [deliberate, setDeliberate] = React.useState(0);
    // R3-1: a Full rewind that could not reach the run's start: the oldest loaded visit it showed and why.
    const [rewindShort, setRewindShort] = React.useState(null);
    // UX test 2026-11-30: a place on the track before the oldest visit loaded (onSeek): the moment sought, while it loads.
    const [seekTo, setSeekTo] = React.useState(null);
    const navigate = () => { intent.current += 1; setRewindShort(null); setSeekTo(null); return intent.current; };
    /** Show the visit at `index` (history), or Live for null and for the right end (timelineVisitAt). */
    // Review R3-3: the timeline never selects a node: a node the person selected stays selected; without one, the panel and
    // Step re-run follow the visit shown.
    const goTo = (index, { tick = false } = {}) => {
        const nextId = timelineVisitAt(frames, index);
        setReplayId(nextId);
        if (!tick) setDeliberate(count => count + 1);
        return nextId;
    };
    // Playing shows each next visit in turn, and rejoins Live at the right end (an ended run: Latest).
    React.useEffect(() => {
        if (!playing) return undefined;
        if (frame === null) { setPlaying(false); return undefined; }
        const timer = setTimeout(() => { if (goTo(replayIndex + 1, { tick: true }) === null) setPlaying(false); }, REPLAY_STEP_MS);
        return () => clearTimeout(timer);
    }, [playing, replayId, frames.length]);
    const ended = projection?.status?.ended === true;
    // R8: older visits can be loaded while the run runs too.
    const onOlder = projection && !projection.historyComplete && typeof controller.loadOlderWorkflowHistory === "function"
        ? () => controller.loadOlderWorkflowHistory(sessionId, { restart: Boolean(projection.historyStale) }).catch(() => {}) : null;
    // UXP-TL-04: a Step back from the oldest visit loaded while older ones exist loads them first, then shows the one before:
    // page after page older than the oldest page read (continueOlder), until one began before it, or none is left. Stale
    // history is read again from its start first, as Load older visits does (a narrow timeline shows no Load older visits).
    const [stepBackFrom, setStepBackFrom] = React.useState(null);
    // Review header-two-rows R4-1: the run shown (its session and run) scopes the older reads: when the view leaves it (a
    // run switch, the view closed), `life` changes, every intent is void and a rewind's wait ends, so a page already asked
    // for may still arrive but no further page is asked for that run.
    const runKey = projection?.runId ?? null;
    const life = React.useRef(0);
    const waiting = React.useRef(null);
    React.useEffect(() => () => {
        life.current += 1;
        intent.current += 1;
        const pending = waiting.current;
        waiting.current = null;
        if (pending) { clearTimeout(pending.timer); pending.resolve(); }
    }, [sessionId, runKey]);
    // Owner 2026-11-30T04:30Z: Full rewind loads every older visit (page after page, as many as TIMELINE_OLDER_PAGES_MAX),
    // then shows the first. Review R3-1: it reaches the start only when the server says no older page is left and the
    // timeline still keeps the first visit; otherwise it shows the oldest visit loaded and says why (workflowRewindShort).
    // R3-2: a newer navigation stops it (its pages still load, the view does not move); presses while it loads are one.
    const [rewind, setRewind] = React.useState(null);
    const rewinding = React.useRef(null);
    const [rewindingToken, setRewindingToken] = React.useState(null);
    // Review ux-tester-fixes 1: the one reader of older visits for every timeline control (Full rewind, a Step back, a place
    // sought on the track), under the intent that asked: page after page (as many as TIMELINE_OLDER_PAGES_MAX) until
    // `beforeMs` is reached (a visit loaded that began at or before it; none: every older page), and only while that
    // intent is the last. A read still loading for an earlier intent is waited for, then the pages go on.
    const loadOlder = React.useCallback(async (token, stale = false, beforeMs = null) => {
        let waits = 0;
        const reached = () => {
            if (beforeMs === null) return false;
            const rows = controller.getState().ui.workflowViews?.[sessionId]?.olderHistory?.sections?.executions?.items;
            return Array.isArray(rows) && rows.some(row => Date.parse(row?.enteredAt ?? "") <= beforeMs);
        };
        for (let page = 0; page < TIMELINE_OLDER_PAGES_MAX; page += 1) {
            if (intent.current !== token) return { outcome: "cancelled" };
            const result = await controller.loadOlderWorkflowHistory(sessionId, stale && page === 0 ? { restart: true } : { continueOlder: true })
                .catch(() => null);
            if (intent.current !== token) return { outcome: "cancelled" };
            if (result?.ok) {
                if (reached()) return { outcome: "reached" };
                // R4-2: the page just read was the last (no section has an older page): the start, even on the last page allowed.
                const sections = controller.getState().ui.workflowViews?.[sessionId]?.olderHistory?.sections;
                if (sections && typeof sections === "object" && Object.values(sections).every(section => !section?.nextCursor)) return { outcome: "start" };
                continue;
            }
            if (result?.reason === "none") return { outcome: "start" };
            // Another read of this run's older visits (a Step back's) is still loading: wait for it, then go on.
            if (result?.reason === "pending" && waits < TIMELINE_PENDING_WAITS_MAX) {
                waits += 1;
                page -= 1;
                await new Promise(resolve => {
                    waiting.current = { resolve, timer: setTimeout(() => { waiting.current = null; resolve(); }, TIMELINE_PENDING_WAIT_MS) };
                });
                continue;
            }
            return { outcome: "short", reason: result?.reason ?? "failed", error: result?.error ?? null };
        }
        return { outcome: "short", reason: "cap" };
    }, [controller, sessionId]);
    React.useEffect(() => {
        if (!rewind) return;
        setRewind(null);
        if (rewind.token !== intent.current || !frames.length) return;
        const reason = rewind.outcome === "start" ? (seen.current?.evicted ? "evicted" : null) : rewind.reason;
        goTo(0);
        setRewindShort(reason && frames.length > 1 ? { id: frames[0].nodeExecutionId, why: workflowRewindShort(reason, rewind.error) } : null);
    }, [rewind]);
    React.useEffect(() => {
        if (stepBackFrom === null) return;
        if (stepBackFrom.token !== intent.current) { setStepBackFrom(null); return; }
        const at = frames.findIndex(item => item.nodeExecutionId === stepBackFrom.id);
        if (at > 0) { setStepBackFrom(null); goTo(at - 1); } else if (at < 0 || !onOlder || stepBackFrom.done) setStepBackFrom(null);
    }, [stepBackFrom, frames]);
    // UXP-TL-04: the slider places each visit by when it began, between the run's start (its session's creation; the oldest
    // visit seen when that is later or not known) and the newest visit, so a visit keeps its place while older visits load.
    const createdMs = typeof session?.createdAt === "number" ? session.createdAt : Date.parse(session?.createdAt ?? "");
    const startMs = frames.length ? (Number.isFinite(createdMs) ? Math.min(createdMs, frames[0].atMs) : frames[0].atMs) : null;
    // UX test 2026-11-30 (a tap at the track's middle showed the first step): a place on the track before the oldest visit
    // loaded, while older ones exist, is a moment whose visit is not read yet. Review ux-tester-fixes 1: the view stays as
    // it was and the thumb waits at that place while the older pages load (loadOlder, under the seek's intent); then the
    // visit begun by then shows. A newer navigation (another place, Full forward, Live) ends it; the latest wins.
    React.useEffect(() => {
        if (seekTo === null) return;
        if (seekTo.token !== intent.current) { setSeekTo(null); return; }
        if (!frames.length || (frames[0].atMs > seekTo.value && onOlder && !seekTo.done)) return;
        setSeekTo(null);
        goTo(timelineIndexAt(frames, seekTo.value));
    }, [seekTo, frames]);
    const settle = (setter, token) => setter(current => (current?.token === token ? { ...current, done: true } : current));
    const replay = timeline ? {
        frames, index: frame ? replayIndex : null, playing, ended, startMs,
        onGo: index => {
            setPlaying(false);
            setStepBackFrom(null);
            const token = navigate();
            if (index < 0) {
                if (onOlder && frames.length) {
                    setStepBackFrom({ id: frames[0].nodeExecutionId, token, done: false });
                    loadOlder(token, Boolean(projection?.historyStale), frames[0].atMs - 1).catch(() => {}).finally(() => settle(setStepBackFrom, token));
                }
                return;
            }
            goTo(index);
        },
        onSeek: value => {
            setPlaying(false);
            setStepBackFrom(null);
            const token = navigate();
            if (!onOlder || !frames.length) { goTo(timelineIndexAt(frames, value)); return; }
            setSeekTo({ value, token, done: false });
            loadOlder(token, Boolean(projection?.historyStale), value).catch(() => {}).finally(() => settle(setSeekTo, token));
        },
        seeking: seekTo !== null && seekTo.token === intent.current ? seekTo.value : null,
        onPlay: () => { navigate(); if (frame !== null) setPlaying(true); },
        onPause: () => { navigate(); setPlaying(false); },
        canOlder: Boolean(onOlder),
        rewinding: rewindingToken !== null && rewindingToken === intent.current,
        short: rewindShort && frame?.nodeExecutionId === rewindShort.id ? rewindShort.why : null,
        onFirst: () => {
            setPlaying(false);
            setStepBackFrom(null);
            // R3-2: a press while this rewind still loads is the same rewind.
            if (rewinding.current && rewinding.current.token === intent.current) return rewinding.current.promise;
            const token = navigate();
            const prior = rewinding.current?.promise ?? null;
            const stale = Boolean(projection?.historyStale);
            const promise = (async () => {
                if (prior) await prior;
                if (intent.current !== token) return;
                const result = onOlder ? await loadOlder(token, stale) : { outcome: "start" };
                if (intent.current === token && result.outcome !== "cancelled") setRewind({ token, ...result });
            })().catch(() => {}).finally(() => {
                if (rewinding.current?.token === token) rewinding.current = null;
                setRewindingToken(current => (current === token ? null : current));
            });
            rewinding.current = { token, promise };
            setRewindingToken(token);
            return promise;
        },
    } : null;
    const graphStatus = replay ? workflowReplayStatus(frames, replay.index, ended, replay.short) : null;
    // Review R3-7: the status read aloud changes on a change of mode (Live, Latest, Replay) and after a step the person moved
    // to; Play's steps and new live visits change only what is shown.
    const [announced, setAnnounced] = React.useState(null);
    const announcedFor = React.useRef({ mode: null, deliberate: 0 });
    React.useEffect(() => {
        if (!graphStatus) return;
        const last = announcedFor.current;
        // The first visits arriving (no steps yet to Live) are not a change of mode to read aloud.
        const changed = (last.mode !== null && last.mode !== "empty" && last.mode !== graphStatus.mode) || last.deliberate !== deliberate;
        announcedFor.current = { mode: graphStatus.mode, deliberate };
        if (changed) setAnnounced(last => ({ text: graphStatus.title, seq: (last?.seq ?? 0) + 1 }));
    }, [graphStatus?.mode, graphStatus?.title, deliberate]);
    // The last four transitions up to the visit shown (Live: up to the newest), drawn on the graph.
    const shownIndex = replayIndex ?? newest;
    // Owner 2026-11-09T06:40Z: while the run is active (running, paused, stopping), in Live and in history, a soft light moves
    // along each lit edge (`flow`); an ended run's lit edges are still.
    const lit = React.useMemo(() => (timeline && frames.length
        ? { ...workflowLitTransitions(transitions, shownIndex, WORKFLOW_LIT_TRANSITIONS), flow: !ended } : null),
    [timeline, transitions, shownIndex, frames.length, ended]);
    const logReplay = React.useMemo(() => replay ? {
        visits: new Set(frames.map(item => item.nodeExecutionId)), current: frame?.nodeExecutionId ?? null,
        onVisit: id => { const index = frames.findIndex(item => item.nodeExecutionId === id); if (index >= 0) { setPlaying(false); navigate(); goTo(index); } },
        // Review S2UI-F7: the Workflow's older events, read while a visit's line shown in history is older than the loaded ones.
        older: { more: child.olderEvents, load: typeof controller.expandSessionHistory === "function" ? () => controller.expandSessionHistory(sessionId) : null },
    } : null, [Boolean(replay), frames, frame?.nodeExecutionId, child.olderEvents, controller, sessionId]);
    const nodes = replayed ? replayed.nodes : child.nodes;
    const graph = child.definition;
    // Review R3-3: the node the person selected (or the one a link opened) wins; without one, the visit shown in a replay.
    const explicitId = (nodeStateId && view.selectedNodeId == null ? nodeStateId : view.selectedNodeId) ?? null;
    const chosen = explicitId ?? frame?.stateId ?? null;
    const selected = nodes.find(node => node.id === chosen) || (projection ? nodes.find(node => node.pending) : null)
        || nodes.find(node => node.id === graph?.initial) || nodes[0] || null;
    const state = workflowStateOf(session, view);
    const runCommand = view.runCommand ?? null;
    const runControls = React.useMemo(() => workflowRunControls(readModel, runCommand), [readModel, runCommand]);
    const variables = React.useMemo(() => workflowRunVariables(readModel, runCommand), [readModel, runCommand]);
    const notice = workflowRunCommandNotice(runCommand);
    const runId = projection?.runId ?? readModel?.run?.runId ?? null;
    const [branchPick, setBranchPick] = React.useState(null);
    const branchKey = workflowBranchPickKey(sessionId, runId, selected);
    const branchIndex = branchPick?.key === branchKey ? branchPick.index : null;
    const times = workflowRunTimes(events, runId);
    // Stage 2.1b: a Workflow of a session's definition says the definition's revision it runs (its own copy is revision 1).
    const savedRevision = workflowSavedDefinitionRevision(readModel ?? workflowModel)
        ?? (Number.isSafeInteger(sessionRevision) ? sessionRevision : null);
    const revision = savedRevision
        ?? (Number.isSafeInteger(projection?.readModel?.runRevision) ? projection.readModel.runRevision : null);
    const revisionWords = savedRevision !== null ? `Saved definition revision ${savedRevision}` : revision !== null ? `revision ${revision}` : null;
    // Owner, 2026-11-30T03:17Z ("'Saved definition revision 3' could just be replaced by 'Rev 3'"): shown short; the
    // tooltip and the name keep the words.
    const revisionShort = revision !== null ? `Rev ${revision}` : null;
    // F6: a failed terminal's summary, from the run's end event, for a run whose failure route ended it with no error of its own.
    const endSummary = React.useMemo(() => {
        for (let at = events.length - 1; at >= 0; at -= 1) {
            const event = events[at];
            if (event?.eventType === "workflow.failed" && (!runId || event.data?.runId === runId)) return typeof event.data?.summary === "string" ? event.data.summary : null;
        }
        return null;
    }, [events, runId]);
    const failure = state?.key === "failed" && readModel?.run && readModel.run.mode !== "test" ? workflowFailure(readModel.run, { summary: endSummary }) : null;
    const [stopping, setStopping] = React.useState(false);
    // r3 (390 px): a phone shows the failure on one line beside Details; a tap on it shows all of it.
    const [failureOpen, setFailureOpen] = React.useState(false);
    // An agent node's Log shows its session (finding 8); "Whole Workflow" shows every line of this Workflow.
    const [logScope, setLogScope] = React.useState("node");
    // Phase 3 I7 (design §7.2): Re-run from here… for a Workflow of a session's definition (`rerun`: { ownerId, definitionId,
    // nextNumber, ownerStatus, locked, numberOf }), in the failure banner, the Node panel and, outside the mobile layout, the timeline's
    // history; `rerunFrom` is the open sheet's visit ({ executionId, mode }; a null visit: the server picks it).
    const [rerunFrom, setRerunFrom] = React.useState(null);
    const numberOf = rerun?.numberOf ?? null;
    const rerunnable = rerun && readModel?.run && readModel.run.mode !== "test" ? rerun : null;
    const rerunState = (visit = null, node = null) => {
        const state = workflowRerunButtonState({ runStatus: readModel?.run?.status ?? null, viewerAllowed: readModel?.personCommands?.viewer?.allowed !== false,
            ownerStatus: rerun?.ownerStatus ?? null, deleted: readModel?.deleted === true, visit, node });
        return state.enabled ? { ...state, title: workflowTabButtonTip("rerun", { number: rerun?.nextNumber ?? null }) } : state;
    };
    const openRerun = (executionId = null, mode = null) => setRerunFrom({ executionId, mode });
    const failureRerun = failure && rerunnable ? rerunState() : null;
    // The Node panel numbers the Workflows a reused or supplied visit came from (its Re-run from here… is the header's Step
    // re-run since owner 2026-11-30T04:30Z).
    const nodeRerun = rerun ? { numberOf, workflowNumber: workflow.number } : null;
    const rerunOf = readModel?.run?.rerunOf ?? null;
    const rerunChip = workflowRerunChip(rerunOf, { numberOf, phone });
    const rerunsChip = workflowRerunReruns(readModel?.reruns, { numberOf });
    const frameVisit = frame ? visits.find(item => item?.id === frame.nodeExecutionId) ?? null : null;
    const frameNode = frame ? child.nodes.find(node => node.id === frame.stateId) ?? null : null;
    const frameRerun = rerunnable && frame ? rerunState(frameVisit, frameNode) : null;
    const replayRerun = {
        band: rerunOf ? workflowRerunTimeline(frames, { sourceNumber: typeof numberOf === "function" ? numberOf(rerunOf.workflowId) : null }) : null,
    };
    // The graph highlights a default node even before a person selects one. Review R3-3: Step re-run is the node the person
    // selected, its visit as the Node panel shows it (in a replay: by the moment shown); only with none selected, the visit
    // shown in the replay.
    const shownNode = explicitId ? nodes.find(node => node.id === explicitId) ?? null : null;
    const fromFrame = !shownNode && frame !== null;
    const menuNode = fromFrame ? frameNode : shownNode ? child.nodes.find(node => node.id === shownNode.id) ?? shownNode : null;
    const menuVisit = fromFrame ? frameVisit : rerunnable && shownNode ? workflowNodeDetailsVisit(shownNode, {
        runId, selection: frame ? null : view.selectedExecution,
        branch: workflowBranchChoice(shownNode.branches, frame ? workflowReplayBranchIndex(shownNode, frame) : branchIndex),
    }) : null;
    // Owner 2026-11-30T04:30Z: Step re-run is the step selected (in a replay with none selected, the step shown); with no step,
    // it is off and says how to get one. The failure banner keeps its own Re-run from here….
    const menuState = menuVisit ? (fromFrame ? frameRerun : rerunState(workflowRecordedVisit(visits, menuVisit), menuNode)) : {
        enabled: false, title: menuNode ? "This node has no recorded visit." : "Select a step in the graph to re-run from it",
    };
    const controls = runControls?.controls ?? [];
    const has = operation => controls.find(control => control.operation === operation) ?? null;
    const pause = has("pause"), resume = has("resume"), stop = has("stop"), cancel = has("cancel");
    const panel = WORKFLOW_RUN_PANELS.includes(tab.runPanel) ? tab.runPanel : null;
    // OF-S2-1: full screen and zen on a desktop put the panel beside the graph.
    const side = workflowPanelIsSide(displayMode, mobile);
    // Owner 2026-11-30T04:30Z: selecting a node only selects it; the panel opens from its own tabs (Panes on a phone).
    // R3-2: it is a newer navigation than a rewind still loading.
    const select = id => { intent.current += 1; controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedNodeId: id } }); };
    const onPlaces = React.useCallback(steps => controller.dispatch({ type: "ui/workflowLayout", key: `session:${sessionId}`, steps, at: Date.now() }),
        [controller, sessionId]);
    const onGraphView = React.useCallback(graphView => controller.dispatch({ type: "ui/workflowView", sessionId, view: { graphView } }), [controller, sessionId]);
    const number = workflow.number;
    const started = times.started !== null ? shownTime(times.started) : null;
    const took = times.took !== null ? workflowElapsedText(times.took) : null;
    // Its words in full, for the header's tooltip: the start with its date and zone, and how long it ran.
    const headerTitle = [revisionWords, times.started !== null ? `started ${shownTimeTitle(times.started)}` : null,
        took ? `ran ${took}` : null].filter(Boolean).join(" · ");
    const runPanels = variables ? WORKFLOW_RUN_PANELS : WORKFLOW_RUN_PANELS.filter(id => id !== "variables");
    const onPanel = id => setTab(id ? { runPanel: id, runPanelLast: id } : { runPanel: null });
    // Review F4: a phone's compact header shows the lineage in the state's details, each with its own way there.
    const lineage = compact ? [
        rerunOf ? { key: "rerun-of", text: workflowRerunChip(rerunOf, { numberOf, phone: false }), supplied: rerunOf.mode === "supply",
            data: { "data-field": "rerun-of", "data-session": rerunOf.workflowId }, title: rerunOf.originGone ? "That Workflow was cleaned up." : "Open it",
            disabled: rerunOf.originGone === true || !numberOf?.(rerunOf.workflowId), onOpen: () => onOpen(rerunOf.workflowId) } : null,
        rerunsChip ? { key: "reruns", text: rerunsChip, data: { "data-field": "reruns" } } : null,
        child?.spawnedBy ? { key: "spawned-by", text: `Spawned by ${child.spawnedBy.stateId} #${child.spawnedBy.visit}`,
            data: { "data-field": "spawned-by", "data-session": child.spawnedBy.workflowId },
            onOpen: () => controller.loadSession(child.spawnedBy.workflowId).catch(() => {}) } : null,
    ].filter(Boolean) : [];
    // Review panes-split F3, ux-final-rebase F3: on a compact phone a long failure's open details scroll in a box whose height
    // is measured from the room this view really has (restored or maximized, panes open or not): what is left after its other
    // lines, the graph's fixed floor (PANES_GRAPH_MIN, never less), the timeline and, under the graph, the panes' least
    // height. Nothing it sets changes what it measures, so it settles at once.
    const bodyRef = React.useRef(null);
    const failureRef = React.useRef(null);
    const [failureMax, setFailureMax] = React.useState(null);
    // A tab too short for the graph's floor as well (a phone held sideways, restored): the failure keeps its one line, the
    // graph keeps its floor and the timeline its row, and the view scrolls (`cramped`: the stage's own height, in px).
    const [cramped, setCramped] = React.useState(null);
    React.useLayoutEffect(() => {
        const body = bodyRef.current;
        if (!compact || !failure || !body || typeof ResizeObserver === "undefined") { setFailureMax(null); setCramped(null); return undefined; }
        const measure = () => {
            const own = failureRef.current;
            if (!own) return;
            const stage = body.querySelector(":scope > .ps-wf-stage");
            let used = 0;
            for (const child of body.children) if (child !== own && child !== stage) used += child.getBoundingClientRect().height;
            const timeline = stage?.querySelector(".ps-wf-replay")?.getBoundingClientRect().height ?? 0;
            const panes = stage?.querySelector(":scope > .ps-wf-panel.is-panes");
            const under = panes && getComputedStyle(stage).flexDirection !== "row" ? PANES_MIN_HEIGHT : 0;
            const stageFloor = Math.ceil(PANES_GRAPH_MIN + timeline + under);
            const room = Math.floor(body.clientHeight - used - stageFloor);
            const next = Math.max(FAILURE_LINE_MIN, room);
            setFailureMax(current => (current === next ? current : next));
            const short = room < FAILURE_LINE_MIN ? stageFloor : null;
            setCramped(current => (current === short ? current : short));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(body);
        for (const child of body.children) observer.observe(child);
        return () => observer.disconnect();
    }, [compact, Boolean(failure), Boolean(panel)]);
    return h("div", { ref: bodyRef, className: `ps-wf-body${cramped !== null ? " is-cramped" : ""}`, "data-session-id": sessionId,
        style: cramped !== null ? { "--wf-stage-floor": `${cramped}px` } : undefined },
        h("div", { className: `ps-wf-bar is-run${compact ? " is-compact" : ""}` },
            compact ? null : h(WorkflowNumberPicker, { controller, definition, chosen: sessionId, onOpen, onAll: onList, phone }),
            // A phone's second header row: the time taken joins the state ("Running · 2:45"); its start and revision move to
            // the state's tooltip and the picker's options (owner, 2026-11-06T13:43Z: relocated, not removed).
            // Review header-two-rows F1: a phone's state and "Rev 3" share one lead; "Rev 3" shows only when the row has room
            // for it beside the whole state (CSS: it wraps out of sight first); the state's details always say it.
            compact
                ? h("span", { className: "ps-wf-bar-lead" },
                    h(StateDisclosure, { chip: h(StateChip, { state, time: took, glyph: true }),
                        name: [state.label, took].filter(Boolean).join(" · "),
                        details: [state.label, state.title, started ? `Started ${started}` : null, took ? `Took ${took}` : null, revisionShort].filter(Boolean),
                        fullWords: revisionShort && revisionWords ? { [revisionShort]: revisionWords } : null,
                        lineage: lineage }),
                    // Review N1: seen, not read (it may be out of sight): the state's button says the revision in its
                    // description (its title) and its details, once.
                    revisionShort ? h("span", { className: "ps-wf-bar-text is-rev", title: revisionWords || undefined, "aria-hidden": "true" },
                        h("span", { className: "ps-wf-bar-rev" }, revisionShort)) : null)
                : phone
                ? h(StateChip, { state, time: took,
                    title: [state.title, started ? `Started ${started}` : null, revisionWords].filter(Boolean).join(" · ") })
                : h(StateChip, { state }),
            // Phase 3 I7: what this Workflow re-ran ("Re-run of #2 from finish · visit 1"), and what re-ran it ("Re-run as #3").
            // A phone's compact header has them in the state's details (review F4).
            rerunChip && !compact ? h("button", { type: "button", className: `ps-mini-button ps-wf-rerun-chip${rerunOf.mode === "supply" ? " is-supplied" : ""}`,
                "data-field": "rerun-of", "data-session": rerunOf.workflowId, title: rerunOf.originGone ? "That Workflow was cleaned up." : "Open it",
                disabled: rerunOf.originGone === true || !numberOf?.(rerunOf.workflowId), onClick: () => onOpen(rerunOf.workflowId) }, rerunChip) : null,
            rerunsChip && !compact ? h("span", { className: "ps-wf-rerun-chip", "data-field": "reruns" }, rerunsChip) : null,
            // "Rev 3 · 19:11:33 · 0:19": the clock gives way first in a narrow header (CSS); Rev and the time taken stay.
            phone ? null : h("span", { className: "ps-wf-bar-text", title: headerTitle || undefined },
                revisionShort ? h("span", { className: "ps-wf-bar-rev" }, h("span", { "aria-hidden": "true" }, revisionShort),
                    h("span", { className: "ps-sr-only" }, revisionWords)) : null,
                // The separators' spaces are no-break: a flex item's leading space is not drawn.
                started ? h("span", { className: "ps-wf-bar-clock" }, `${revisionShort ? "\u00a0·\u00a0" : ""}${started}`) : null,
                took ? h("span", { className: "ps-wf-bar-took" }, `${revisionShort || started ? "\u00a0·\u00a0" : ""}${took}`) : null),
            child?.spawnedBy && !compact ? h("button", { type: "button", className: "ps-mini-button", "data-field": "spawned-by",
                "data-session": child.spawnedBy.workflowId,
                onClick: () => controller.loadSession(child.spawnedBy.workflowId).catch(() => {}) },
                `Spawned by ${child.spawnedBy.stateId} #${child.spawnedBy.visit}`) : null,
            // Owner, 2026-11-06T13:43Z (F1): icons; a refused or waiting control explains why in its tooltip.
            h("span", { className: "ps-wf-bar-actions" },
                pause ? h(WorkflowToolButton, { label: pause.label, glyph: "pause", "data-operation": "pause", disabled: !pause.enabled,
                    title: pause.enabled ? workflowTabButtonTip("pause") : pause.title,
                    onClick: () => controller.sendWorkflowRunCommand(sessionId, { operation: "pause", runId: runControls.runId }) }) : null,
                resume ? h(WorkflowToolButton, { label: resume.label, glyph: "resume", "data-operation": "resume", disabled: !resume.enabled,
                    title: resume.enabled ? workflowTabButtonTip("resume") : resume.title,
                    onClick: () => controller.sendWorkflowRunCommand(sessionId, { operation: "resume", runId: runControls.runId }) }) : null,
                stop || cancel ? h(WorkflowToolButton, { label: "Stop…", glyph: "stop", "data-action": "stop-dialog",
                    disabled: !(stop?.enabled || cancel?.enabled),
                    title: stop?.enabled || cancel?.enabled ? workflowTabButtonTip("stop") : (stop?.title ?? cancel?.title ?? null),
                    onClick: () => setStopping(true) }) : null,
                // Owner 2026-11-30T04:30Z (VS Code's debug toolbar): Step re-run, then Full re-run (Run again…) at the right end,
                // two icons in place of the Re-run split. Review D1/D4: Step re-run is drawn from the first paint and keeps its
                // place; off, and why: still reading, the read failed, the server found no such Workflow, or no run to re-run.
                rerun ? h(StepRerunButton, { key: sessionId, visit: menuVisit, node: menuNode, frame: fromFrame ? frame : null, onRerun: openRerun,
                    state: rerunnable ? menuState : { enabled: false, title: readError ? `This Workflow could not be read: ${readError}`
                        : readModel ? "This Workflow has no run to re-run."
                            : view.readModelUnavailable ? "This Workflow was not found, so it cannot be re-run." : "Reading this Workflow…" } }) : null,
                extraActions),
            compact ? h(PanesButton, { open: Boolean(panel), panes: runPanels.length === 3 ? "Node, Log, Variables" : "Node, Log",
                buttonRef: panesRef, controls: sheetId,
                onOpen: () => onPanel(panel ? null : (runPanels.includes(tab.runPanelLast) ? tab.runPanelLast : "node")) }) : null),
        // Failure first, in plain words; the error as it arrived is folded under it (coordinator 2026-11-06).
        failure ? h("div", { ref: failureRef, className: `ps-wf-failure${phone && failureOpen ? " is-open" : ""}`,
            style: failureMax !== null ? { maxHeight: `${failureMax}px` } : undefined },
            // On a phone the line is a button (Enter and Space too) that shows all of it; the status still reads it whole.
            h("p", { className: "ps-wf-line is-error", role: "status" },
                phone ? h("button", { type: "button", className: "ps-wf-failure-toggle", "aria-expanded": failureOpen, title: failure.headline,
                    onClick: () => setFailureOpen(open => !open) }, failure.headline) : failure.headline),
            h(WorkflowFailureDetails, { failure, runId, executionValues: view.executionValues ?? null,
                onReadWholeValue: executionId => { controller.loadWorkflowExecutionValue(sessionId, { runId, executionId }).catch(() => {}); } }),
            failureRerun ? h("button", { type: "button", className: "ps-mini-button ps-wf-rerun-button", "data-action": "rerun-from-failure",
                disabled: !failureRerun.enabled, title: failureRerun.title, onClick: () => openRerun(null, null) }, "Re-run from here…") : null) : null,
        readError ? h("p", { className: "ps-wf-line is-error", role: "alert" }, `This Workflow could not be read: ${readError} `,
            h("button", { type: "button", className: "ps-mini-button", onClick: () => controller.ensureWorkflowReadModel(sessionId, { force: true }) }, "Retry")) : null,
        notice ? h(WorkflowRunCommandNotice, { controller, sessionId, notice }) : null,
        h(WorkflowStage, { side, sheet: compact, covered: Boolean(panel), panel: h(BottomPanel, { controller, panels: runPanels, panel, mobile, side,
            panes: compact ? { id: sheetId, returnRef: panesRef } : null, onPanel },
            panel === "node" ? h(RunNodePanel, { controller, child: replayed ? { ...child, nodes } : child, selected, replayFrame: replayed ? frame : null,
                liveBranchIndex: branchIndex, onLiveBranch: index => setBranchPick({ key: branchKey, index }),
                visits, rerun: nodeRerun, onLog: () => { setLogScope("node"); onPanel("log"); } }) : null,
            panel === "log" ? h(RunLogPanel, { controller, workflowSessionId: sessionId, events, runId,
                runs: Array.isArray(readModel?.runs) ? readModel.runs : null, selected, scope: logScope, onScope: setLogScope,
                instructionsReadable: workflowBaseInstructionsReadable(readModel), replay: logReplay, numberOf }) : null,
            panel === "variables" ? (variables ? h(WorkflowVariables, { controller, sessionId, model: variables }) : h("p", { className: "ps-wf-muted" }, "No variables."))
                : null) },
        h("div", { className: "ps-wf-main" },
            graph ? h(WorkflowGraph, { definition: graph, nodes, selected, select, scope: sessionId, viewport: view.graphView ?? null, onViewport: onGraphView,
                places: places ?? null, onPlaces, mobile, mode: workflowGraphMode(displayMode, side, Boolean(panel)), lit,
                // Review ux-tester-fixes 3: what a phone keeps in view when its panes open or close: the node the person
                // chose, else the visit shown in a replay (else the latest step, the graph's lit current).
                anchor: explicitId ?? frame?.stateId ?? null, panes: compact && Boolean(panel),
                status: graphStatus ? { ...graphStatus, announce: announced } : null })
                : projection ? h(WorkflowNoGraph, { projection })
                : h("p", { className: "ps-wf-muted" }, view.error || "Loading the Workflow…")),
        // The timeline stays with the graph (OF-S2-1).
        graph && replay ? h(ReplayBar, { ...replay, rerun: replayRerun }) : null),
        stopping ? h(StopDialog, { controller, sessionId, runId: runControls?.runId ?? runId, title: `${definition.name} #${number}`, stop, cancel,
            onClose: () => setStopping(false) }) : null,
        rerunFrom && rerunnable ? h(RerunDialog, { controller, ownerId: rerunnable.ownerId, definitionId: rerunnable.definitionId, name: definition.name,
            sourceWorkflowId: sessionId, sourceNumber: number, nextNumber: rerunnable.nextNumber, sourceStartedAt: times.started,
            executionId: rerunFrom.executionId, mode: rerunFrom.mode, locked: rerunnable.locked === true, phone,
            onClose: () => setRerunFrom(null),
            onStarted: result => { setRerunFrom(null); onOpen(result?.receipt?.workflowId ?? null); } }) : null);
}

/**
 * UXP-TL-04: every visit of the shown run the timeline has seen, by id (the newest copy of each), as `seen` (from the last
 * call; a new run starts afresh) with `list`. The loaded visits change at both ends while a run runs; these do not lose one.
 * At most WORKFLOW_TIMELINE_VISITS_KEPT are kept (the oldest beginnings first to go). Pure but for reusing `seen`'s map.
 */
export function workflowTimelineVisits(seen, runId, executions) {
    const kept = seen && seen.runId === runId ? seen : { runId, byId: new Map(), list: [] };
    let changed = kept !== seen;
    for (const item of Array.isArray(executions) ? executions : []) {
        if (!item || typeof item.id !== "string") continue;
        if (kept.byId.get(item.id) !== item) { kept.byId.set(item.id, item); changed = true; }
    }
    let evicted = kept.evicted === true;
    if (kept.byId.size > WORKFLOW_TIMELINE_VISITS_KEPT) {
        const ms = item => { const at = Date.parse(item?.enteredAt ?? ""); return Number.isFinite(at) ? at : -Infinity; };
        const order = [...kept.byId.values()].sort((a, b) => ms(a) - ms(b));
        for (const item of order.slice(0, kept.byId.size - WORKFLOW_TIMELINE_VISITS_KEPT)) kept.byId.delete(item.id);
        changed = true;
        evicted = true;
    }
    // Review R3-1: `evicted` once a visit was let go, so the oldest kept may not be the run's first.
    return changed ? { runId, byId: kept.byId, list: [...kept.byId.values()], evicted } : kept;
}

/** UXP-TL-04: the most older pages one Step back (or one Full rewind) reads to find the visit before the oldest loaded. */
export const TIMELINE_OLDER_PAGES_MAX = 25;

/** Review R3-1: how long, and how often, a Full rewind waits for another read of older visits to finish. */
const TIMELINE_PENDING_WAIT_MS = 150;
const TIMELINE_PENDING_WAITS_MAX = 40;

/** UXP-TL-04: the most visits the timeline keeps of one run. */
export const WORKFLOW_TIMELINE_VISITS_KEPT = 20_000;

/**
 * UXP-TL-04: the timeline slider's scale, in epoch milliseconds: from `startMs` (the run's start, when known and not later
 * than its first visit seen) to the newest visit's start (the right end, Live). Never empty. Pure.
 */
export function timelineScale(frames, startMs = null) {
    const list = Array.isArray(frames) ? frames : [];
    if (!list.length) return { min: 0, max: 1 };
    const first = list[0].atMs;
    const min = Number.isFinite(startMs) ? Math.min(startMs, first) : first;
    const max = list.at(-1).atMs;
    return { min, max: max > min ? max : min + 1 };
}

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
 * Owner 2026-11-09 (the timeline): the visit a position on the timeline shows, its id, in history; null for Live: the right
 * end (the newest visit), a position past it, or no position (the slider's positions are the visits, 0 to newest). Pure.
 */
export function timelineVisitAt(frames, index) {
    const list = Array.isArray(frames) ? frames : [];
    return Number.isSafeInteger(index) && index >= 0 && index < list.length - 1 ? list[index].nodeExecutionId : null;
}

/**
 * Owner 2026-11-09T03:37Z (the timeline; FU-26's replay folded into it): under the graph of every run, a slider over the
 * run's loaded visits whose right end is Live (the newest visit; the graph as it is now, following new visits). Owner
 * 2026-11-30T04:30Z (VS Code's debug toolbar): five icons, then the slider, in one row: Full rewind (the first visit,
 * loading older ones as needed: `onFirst`), Step back (loads older visits at the start of what is loaded), Play or Pause
 * (one place), Step forward, and Full forward (Live; an ended run's Latest). No words beside the slider, no Latest, Older
 * or Re-run button: the graph's own status says Live, Latest or Replay, and the header's Step re-run re-runs. A control
 * that cannot act is off, never gone: Full rewind at the start, Step forward and Full forward at the newest. Play steps
 * on every REPLAY_STEP_MS in history and rejoins Live at the right end. With no visit yet every control is off.
 */
export function ReplayBar({ frames, index, playing, ended = false, startMs = null, onGo, onSeek = null, seeking = null, onPlay, onPause, onFirst = null, canOlder = false, rerun = null,
    rewinding = false, short = null }) {
    const id = `wf-replay-${React.useId().replace(/:/g, "")}`;
    const count = frames.length;
    const newest = count - 1;
    const live = index === null;
    const position = live ? Math.max(0, newest) : index;
    // UXP-TL-04: the slider's scale is time (timelineScale): each visit at its start, the right end the newest (Live).
    const scale = timelineScale(frames, startMs);
    // UX test 2026-11-30: a moment before the oldest visit loaded, while older ones exist, is sought (onSeek loads them).
    const slide = value => (canOlder && onSeek && count && value < frames[0].atMs ? onSeek(value) : onGo(timelineIndexAt(frames, value)));
    const keys = event => {
        const to = { ArrowLeft: position - 1, ArrowDown: position - 1, ArrowRight: position + 1, ArrowUp: position + 1,
            PageDown: Math.max(0, position - 10), PageUp: position + 10, Home: 0, End: newest }[event.key];
        if (to === undefined || !count) return;
        event.preventDefault();
        onGo(Math.min(to, newest));
    };
    const liveWord = ended ? "Latest" : "Live";
    const words = workflowReplayStatus(frames, index, ended, short).title;
    const range = h("input", { id, type: "range", className: "ps-wf-replay-range", min: scale.min, max: scale.max, step: "any",
        // Review ux-tester-fixes 1: while a place sought loads its visits, the thumb waits there (the scale does not change).
        value: seeking !== null ? seeking : count ? frames[position].atMs : scale.min, disabled: count === 0, "aria-valuetext": words,
        "aria-busy": seeking !== null ? "true" : undefined,
        title: count ? workflowTimeTitle(frames[position].atMs) ?? undefined : undefined,
        onChange: event => slide(Number(event.target.value)), onKeyDown: keys });
    // Phase 3 I7 (design §7.2): a re-run's reused and supplied visits as a hatched band to where the re-run starts, the
    // supplied visit marked in its accent; the band's words are its title (the Log and the Node panel say them too).
    const band = rerun?.band && count ? rerun.band : null;
    const at = value => `${Math.max(0, Math.min(100, scale.max > scale.min ? ((value - scale.min) / (scale.max - scale.min)) * 100 : 100))}%`;
    const track = h("span", { className: "ps-wf-replay-track" },
        band ? h("span", { className: "ps-wf-replay-band", "data-field": "rerun-band", title: band.label, "aria-hidden": "true",
            style: { width: at(frames[band.end].atMs) } }) : null,
        band && band.suppliedIndex !== null ? h("span", { className: "ps-wf-replay-supplied", "data-field": "rerun-supplied-marker", title: "Supplied", "aria-hidden": "true",
            style: { left: at(frames[band.suppliedIndex].atMs) } }) : null,
        band ? h("span", { className: "ps-wf-replay-start", "data-field": "rerun-start-marker", title: "Re-run starts", "aria-hidden": "true",
            style: { left: at(frames[band.end].atMs) } }) : null,
        range);
    const atStart = count === 0 || (position <= 0 && !canOlder);
    return h("div", { className: "ps-wf-replay", role: "group", "aria-label": "Timeline", "data-replaying": live ? "false" : "true",
        "data-mode": count === 0 ? "empty" : live ? "live" : "history" },
        // Review R3-1: while it loads older steps it says so; a press then is the same rewind (R3-2).
        h(WorkflowToolButton, { label: "Full rewind", glyph: "rewind-full", "data-action": "replay-first", disabled: atStart || !onFirst,
            "aria-busy": rewinding || undefined, "data-pending": rewinding ? "true" : undefined,
            title: atStart ? "Showing the first step" : rewinding ? "Loading the older steps…" : short ? "Try again to show the first step" : "Show the first step",
            onClick: () => onFirst?.() }),
        h(WorkflowToolButton, { label: "Step back", glyph: "replay-back", "data-action": "replay-back", disabled: count < 2 || (position <= 0 && !canOlder),
            title: live ? "Show the visit before the newest" : "Show the visit before", onClick: () => onGo(position - 1) }),
        playing
            ? h(WorkflowToolButton, { label: "Pause", glyph: "replay-pause", "data-action": "replay-pause", title: "Pause", onClick: onPause })
            : h(WorkflowToolButton, { label: "Play", glyph: "replay-play", "data-action": "replay-play", disabled: live,
                title: live ? TIMELINE_PLAY_LIVE_TITLE : `Show each visit in turn, then ${liveWord}`, onClick: onPlay }),
        h(WorkflowToolButton, { label: "Step forward", glyph: "replay-forward", "data-action": "replay-on", disabled: live,
            title: live ? `Showing ${liveWord.toLowerCase()}` : timelineVisitAt(frames, index + 1) === null ? `Back to ${liveWord}` : "Show the next visit",
            onClick: () => onGo(index + 1) }),
        h(WorkflowToolButton, { label: "Full forward", glyph: "forward-full", "data-action": "replay-live", disabled: live,
            title: live ? `Showing ${liveWord.toLowerCase()}` : `Back to ${liveWord}`, onClick: () => onGo(null) }),
        h("label", { htmlFor: id, className: "ps-sr-only" }, "Timeline position"),
        track,
        band ? h("span", { className: "ps-sr-only", "data-field": "rerun-band-words" }, band.label) : null);
}

/**
 * Owner 2026-11-30T04:30Z: the run's status on its graph: "● Live" (a running Workflow following new steps; the dot is
 * drawn), "Latest" (an ended run at its end), "Replay · 19:11:51 · pr_ready visit 1" (any earlier visit), and "No steps
 * yet". `text` is shown; `more` is read, not shown (the newest visit's moment in Live and Latest, how many are newer in a
 * replay); `title` is both. `mode` is live, latest, replay or empty. Pure.
 */
export function workflowReplayStatus(frames, index, ended = false, short = null) {
    const list = Array.isArray(frames) ? frames : [];
    const of = (mode, text, more = "") => ({ mode, text, more, title: `${text}${more}` });
    if (!list.length) return of("empty", ended ? "Latest" : "Live", " · No steps yet");
    if (index === null || index === undefined) return of(ended ? "latest" : "live", ended ? "Latest" : "Live", ` · ${workflowReplayLabel(list.at(-1))}`);
    // Review R3-1: a Full rewind that could not reach the start says so where it stopped, and why.
    if (short && index === 0) return of("replay", REWIND_SHORT_WORDS, ` · ${workflowReplayLabel(list[0])} · ${short} · ${list.length - 1} newer`);
    return of("replay", `Replay · ${workflowReplayLabel(list[index])}`, ` · ${list.length - 1 - index} newer`);
}

/** Review R3-1: the words of a Full rewind that stopped at the oldest visit loaded. */
export const REWIND_SHORT_WORDS = "Replay · oldest loaded step — the start could not be loaded";

/**
 * Review R3-1: why a Full rewind stopped short of the run's start, from its last read's reason ("cap": it read
 * TIMELINE_OLDER_PAGES_MAX pages; "evicted": the timeline keeps WORKFLOW_TIMELINE_VISITS_KEPT visits). Press it again to
 * go on. Pure.
 */
export function workflowRewindShort(reason, error = null) {
    if (reason === "cap") return `it read ${TIMELINE_OLDER_PAGES_MAX} pages of older steps; press Full rewind to read more`;
    if (reason === "evicted") return `the timeline keeps the newest ${WORKFLOW_TIMELINE_VISITS_KEPT.toLocaleString("en-US")} steps`;
    if (reason === "discarded") return "a newer read replaced the older steps read; press Full rewind to try again";
    if (reason === "pending") return "another read of older steps did not finish; press Full rewind to try again";
    return `older steps could not be read${error ? `: ${error}` : ""}; press Full rewind to try again`;
}

/**
 * "#7 of 7 ▾" (W3; owner, 2026-11-06T13:43Z, F2: the count is in this picker, not beside the definition): the definition's
 * Workflows, newest first, in one group that says how many ("7 Workflows"), each "#7 · Running · 05:38:01", then the list
 * of all of them. The closed picker is a face over the native select (the native list still opens, on a phone too); the
 * select keeps the name "Workflow" and its value. The newest Workflows' states and starts come from their read models
 * and events, read as the Workflows list reads them (the shown one by its own view).
 */
export function WorkflowNumberPicker({ controller, definition, chosen, onOpen, onAll = null, phone = false, compact = false }) {
    const id = `wf-number-${React.useId().replace(/:/g, "")}`;
    const byId = useControllerSelector(controller, state => state.sessions.byId);
    const views = useControllerSelector(controller, state => state.ui.workflowViews);
    const histories = useControllerSelector(controller, state => state.history.bySessionId);
    // Review header-two-rows F2: a Workflow known gone (deleted) is not offered, while the cached list still has it.
    const goneIds = useControllerSelector(controller, state => state.sessions.goneIds);
    const rows = definition.workflows.filter(row => !goneIds?.includes?.(row.sessionId)).reverse();
    const stamp = rows.map(row => `${row.sessionId}:${byId?.[row.sessionId]?.updatedAt ?? ""}`).join(",");
    // The shown Workflow is read by its own view; a second ask while that read is in flight would read it once more.
    React.useEffect(() => {
        for (const row of rows.slice(0, LIST_READ_LIMIT)) {
            if (row.sessionId === chosen) continue;
            controller.ensureSessionHistory(row.sessionId).catch(() => {});
            controller.ensureWorkflowReadModel(row.sessionId).catch(() => {});
        }
    }, [controller, stamp, chosen]);
    const count = rows.length;
    const shown = rows.find(row => row.sessionId === chosen) ?? null;
    const label = row => {
        const view = views?.[row.sessionId] ?? null;
        const model = workflowChildModel(view);
        const live = Array.isArray(model?.runs) ? model.runs.find(run => run?.mode === "live") ?? null : null;
        const times = workflowRunTimes(histories?.get?.(row.sessionId)?.events, live?.runId ?? null);
        const savedRevision = workflowSavedDefinitionRevision(model)
            ?? (definition.definitionId && Number.isSafeInteger(row.revision) ? row.revision : null);
        const words = workflowPickerOptionLabel({ number: row.number, version: workflowChildDefinitionFacts(view).version,
            state: workflowStateOf(byId?.[row.sessionId], view)?.label ?? null,
            started: times.started !== null ? shownTime(times.started) : null,
            revision: phone && savedRevision === null ? live?.revision ?? null : null });
        // Owner, 2026-11-30T03:17Z: "Rev 3", not "Saved definition revision 3".
        return phone && savedRevision !== null ? `${words} · Rev ${savedRevision}` : words;
    };
    // OF-S2-8 (owner, 2026-11-07T23:19Z): the picker says what it picks, "Workflow", in words beside it.
    // The phone's compact header (owner, 2026-11-29): "#2/2"; the word "Workflow" stays its name and is in its tooltip.
    const face = shown ? workflowPickerFace(shown.number, count) : "—";
    return h(FacedPicker, { id, label: "Workflow", kind: "is-number", group: "is-number", face: compact && shown ? `#${shown.number}/${count}` : face,
        faceTitle: compact ? `Workflow ${face}` : null, value: chosen,
        // Review header-two-rows F4: "All Workflows" is the Workflows icon's move (the Workflow shown stays remembered).
        onChange: event => (event.target.value !== "__all__" ? onOpen(event.target.value) : onAll ? onAll() : onOpen(null)) },
        h("optgroup", { label: workflowPickerGroupLabel(count) },
            rows.map(row => h("option", { key: row.sessionId, value: row.sessionId }, label(row)))),
        h("option", { value: "__all__" }, "All Workflows"));
}

/**
 * OF-S2-8 (owner, 2026-11-07T23:18Z): a picker with its name in words before it ("Definition", "Rev", "Workflow"; a real
 * label for it) and a short face: the face is drawn, the native select lies over it, transparent, and takes the clicks
 * and taps, so its open list (a phone's too) keeps each option's detail while the closed picker stays short.
 * `ariaLabel`: a fuller name when the words shown are short ("Rev": "Revision"); `faceTitle`: the face's tooltip.
 */
export function FacedPicker({ id, label, labelTitle = null, ariaLabel = null, kind = "", face, faceTitle = null, field = null, value, onChange, group = "",
    children }) {
    return h("span", { className: `ps-wf-picker-group${group ? ` ${group}` : ""}` },
        h("label", { htmlFor: id, className: "ps-wf-picker-label", title: labelTitle ?? undefined }, label),
        h("span", { className: `ps-wf-picker is-faced${kind ? ` ${kind}` : ""}` },
            h("span", { className: "ps-workflow-input ps-wf-picker-face", "aria-hidden": "true" }, h("span", { className: "ps-wf-picker-face-text" }, face)),
            h("select", { id, className: "ps-workflow-input ps-wf-picker-native", value, onChange, "data-field": field ?? undefined,
                "aria-label": ariaLabel ?? undefined, title: faceTitle ?? undefined }, children)));
}

/**
 * OF-S2-8: the YAML of the revision a workflow child shows (its published one, else its current one), read once when
 * `wanted` (kept in its view's definitionRevisions by the controller), for its Script and sample sections: { yaml, pending, hidden }. A person who may
 * read the Workflow but not change it is not given the YAML (hidden says so), as the YAML view does.
 */
export function useWorkflowRevisionYaml(controller, sessionId, view, model, wanted = true) {
    const definition = model && typeof model.definition === "object" ? model.definition : null;
    const revision = definition?.state === "published" ? definition.publishedRevision : definition?.currentRevision;
    const known = Number.isSafeInteger(revision) && revision >= 1;
    const denied = model?.personCommands?.viewer?.allowed === false;
    const entry = known ? view?.definitionRevisions?.[revision] ?? null : null;
    React.useEffect(() => {
        if (wanted && known && !denied && !entry) controller?.loadWorkflowDefinitionRevision?.(sessionId, revision)?.catch?.(() => {});
    }, [controller, sessionId, revision, known, denied, wanted, Boolean(entry)]);
    const yaml = typeof entry?.value?.definitionRevision?.yaml === "string" ? entry.value.definitionRevision.yaml : null;
    return {
        yaml,
        pending: !denied && yaml === null && entry?.phase !== "failed" && known,
        hidden: denied ? "The script is shown to people who can change this workflow."
            : entry?.phase === "failed" ? `The script could not be read: ${entry.error ?? "no reason given"}` : null,
    };
}

/**
 * The Node panel of a Workflow (W10; owner feedback 2026-11-06, finding 7): one view that says what the node does, where
 * it is now, how often it ran, its last result, an agent node's session and what its agent is told, and where each outcome
 * goes (WorkflowNodeSummary). No Details / Output / History tabs inside the panel's tab: the Log has the visits.
 * Owner 2026-11-20: its visit's Input and Output follow the timeline: the replayed visit (`replayFrame`) on its own node,
 * else the node's latest visit by then; `visits` (the timeline's, as recorded) give an output recorded after that moment.
 */
export function RunNodePanel({ controller, child, selected, onLog = null, replayFrame = null, visits = null, rerun = null,
    liveBranchIndex = null, onLiveBranch = null }) {
    const { sessionId, view, projection } = child;
    const sessionName = React.useCallback(id => {
        if (typeof child.sessionName === "function") return child.sessionName(id);
        const byId = typeof controller?.getState === "function" ? controller.getState()?.sessions?.byId : null;
        const title = byId?.[id]?.title;
        return typeof title === "string" && title.trim() ? title.trim() : null;
    }, [child.sessionName, controller]);
    // OF-S2-8: the script and samples come from the YAML of the revision this Workflow runs, read once, when allowed.
    const code = useWorkflowRevisionYaml(controller, sessionId, view, child.workflowModel ?? child.readModel ?? null, Boolean(selected));
    // Review S2UI-F5: while a visit is replayed, its step's details show that visit's branch. A branch chosen then holds
    // until the replay moves; the branch chosen for the Workflow as it is now is kept apart.
    const [replayPick, setReplayPick] = React.useState(null);
    const replayVisit = replayFrame?.nodeExecutionId ?? null;
    React.useEffect(() => { setReplayPick(null); }, [replayVisit]);
    if (!selected) return h("p", { className: "ps-wf-muted" }, "Select a node to see it.");
    const runId = projection?.runId ?? null;
    const pickKey = workflowBranchPickKey(sessionId, runId, selected);
    const replayKey = replayFrame ? JSON.stringify([replayFrame.nodeExecutionId, pickKey]) : null;
    const branchIndex = replayFrame
        ? (replayPick?.key === replayKey ? replayPick.index : workflowReplayBranchIndex(selected, replayFrame))
        : liveBranchIndex;
    return h("section", { className: "ps-wf-node", "aria-label": "Node details" },
        h("p", { className: "ps-wf-node-head" }, h("strong", null, selected.id), ` · ${selected.label}`),
        !replayFrame ? h(WorkflowApprovalDetails, { key: selected.current?.id ?? selected.id, controller, sessionId,
            approval: workflowApprovalView(child.workflowModel ?? child.readModel, selected.current) }) : null,
        h(WorkflowNodeSummary, {
            selected, nodes: child.nodes, runId, sessionName,
            // An agent node's visits, with its session, are in its Log (finding 8).
            onLog: selected.kind === "agent" ? onLog : null,
            sections: h(NodeCodeSections, { node: selected, yaml: code.yaml, pending: code.pending, hidden: code.hidden }),
            select: id => controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedNodeId: id } }),
            openSession: id => { controller.loadSession(id).catch(() => {}); },
            executionValues: view.executionValues ?? null,
            onReadWholeValue: executionId => { controller.loadWorkflowExecutionValue(sessionId, { runId, executionId }).catch(() => {}); },
            branchIndex,
            replay: replayFrame ? { frame: replayFrame, picked: replayPick?.key === replayKey } : null,
            visits: visits ?? projection?.allExecutions ?? null,
            selection: replayFrame ? null : view.selectedExecution ?? null,
            // Phase 3 I7: Re-run from here… for the visit shown.
            rerun,
            onBranch: index => {
                if (replayFrame) setReplayPick({ key: replayKey, index });
                else onLiveBranch?.(index);
                if (workflowSelectionAfterBranchChange(view.selectedExecution ?? null, selected.id) === null && view.selectedExecution) {
                    controller.selectWorkflowExecution(sessionId, null);
                }
            },
        }));
}

export function WorkflowApprovalDetails({ controller, sessionId, approval }) {
    const [reason, setReason] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [message, setMessage] = React.useState(null);
    React.useEffect(() => { setReason(""); setMessage(null); }, [approval?.approvalId, approval?.contextSha256]);
    if (!approval) return null;
    const answer = async decision => {
        if (busy || !approval.mayAnswer) return;
        if (decision === "rejected" && !reason.trim()) { setMessage("Enter a reason before rejecting."); return; }
        setBusy(true);
        const result = await controller.sendWorkflowRunCommand(sessionId, { operation: "approval_respond", runId: approval.runId,
            approvalId: approval.approvalId, contextSha256: approval.contextSha256, decision, reason: reason || null });
        setBusy(false);
        setMessage(result?.ok ? `Answer accepted: ${decision}.` : result?.reason === "unconfirmed"
            ? "Answer not confirmed. Retry the same answer to recover its receipt." : result?.error?.message ?? "No answer was accepted.");
    };
    return h("section", { className: "ps-wf-approval", "aria-label": "Owner approval" },
        h("h3", null, approval.status === "pending" ? "Approval needed" : `Approval: ${approval.status}`),
        h("p", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, approval.question),
        h("p", null, `Owner: ${approval.ownerLabel}`),
        h("p", null, `Answer before: ${workflowTimeTitle(approval.deadlineAt)}`),
        h("h4", null, "Proposal context"),
        h("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, JSON.stringify(approval.context, null, 2)),
        h("p", { className: "ps-wf-muted" }, "This answer applies only to this proposal. It grants no permission for later Azure, Git or Azure DevOps actions."),
        approval.decision ? h("p", null, `Answered by ${approval.decision.decidedBy?.name ?? approval.decision.decidedBy?.displayName ?? "Workflow owner"} at `
            + `${workflowTimeTitle(approval.decision.decidedAt)}${approval.decision.reason ? `: ${approval.decision.reason}` : ""}`) : null,
        approval.mayAnswer ? h("div", null,
            h("label", null, "Reason (required to reject)",
                h("textarea", { value: reason, maxLength: 2_000, rows: 3, style: { fontSize: "16px", width: "100%" },
                    onChange: event => setReason(event.target.value) })),
            h("div", { className: "ps-wf-actions" }, ["approved", "rejected"].map(decision => h("button", {
                key: decision, type: "button", className: "ps-mini-button", style: { minHeight: "44px" },
                "aria-disabled": busy || undefined, onClick: () => answer(decision),
            }, decision === "approved" ? "Approve" : "Reject"))))
            : h("p", { className: "ps-wf-muted" }, approval.answerReason),
        message ? h("p", { role: "status" }, message) : null);
}

/**
 * The Log panel (W10; finding 8). For an agent node: its own Log with its session (AgentNodeLog), or, switched, the whole
 * Workflow's. For any other node: the whole Workflow's, as before.
 */
function RunLogPanel({ controller, workflowSessionId = null, events, runId, runs = null, selected, scope, onScope, instructionsReadable = true, replay = null,
    numberOf = null }) {
    if (selected?.kind !== "agent") return h(WorkflowLog, { events, runId, runs, replay, numberOf });
    return h("div", { className: "ps-wf-log-panel" },
        h("div", { className: "ps-wf-switch is-log", role: "group", "aria-label": "Log of" },
            [["node", `Node ${selected.id}`], ["all", "Whole Workflow"]].map(([id, label]) => h("button", { key: id, type: "button",
                "aria-pressed": scope === id, className: scope === id ? "is-on" : "", onClick: () => onScope(id) }, label))),
        scope === "all" ? h(WorkflowLog, { events, runId, runs, replay, numberOf }) : h(AgentNodeLog, { controller, workflowSessionId, node: selected, events, runId, instructionsReadable }));
}

/**
 * An agent node's Log (finding 8): its visits with its session, read with the same history reads as any session. Each session
 * of the shown visits is read once; while the newest visit works, its session is read again every 5 s and at each new line
 * of the Workflow (a catch-up of the newer events only).
 */
function AgentNodeLog({ controller, workflowSessionId = null, node, events, runId, instructionsReadable = true }) {
    const [limit, setLimit] = React.useState(WORKFLOW_AGENT_LOG_VISITS);
    const agentSessionIds = React.useMemo(() => workflowAgentLogSessions(node, limit), [node, limit]);
    const agentSessionKey = agentSessionIds.join(",");
    const histories = useControllerSelector(controller, state => state.history.bySessionId);
    // r4 C04: each time the Log is shown it reads the lines its sessions got since they were loaded (a forced read of a loaded
    // session reads only the newer events): visits that ran while the Log was not shown are read too, not only a working one.
    React.useEffect(() => {
        for (const id of agentSessionIds) controller.ensureSessionHistory(id, { force: true }).catch(() => {});
    }, [controller, agentSessionKey]);
    const working = node.current?.status === "pending" ? node.current.agent?.childSessionId ?? null : null;
    const lines = Array.isArray(events) ? events.length : 0;
    React.useEffect(() => {
        if (!working) return undefined;
        const read = () => { controller.ensureSessionHistory(working, { force: true }).catch(() => {}); };
        read();
        const timer = setInterval(read, 5_000);
        return () => clearInterval(timer);
    }, [controller, working, lines]);
    const agentSessions = React.useMemo(() => new Map(agentSessionIds.map(id => [id, histories?.get?.(id)?.events])), [agentSessionKey, histories]);
    const failed = React.useMemo(() => new Set(agentSessionIds.filter(id => histories?.get?.(id)?.loadState === "failed")), [agentSessionKey, histories]);
    // Review UI-10: each session's coverage (older events exist), and Load older for one session or the run's older visits.
    // Review UI-D6: at the history window's limit Load older makes no progress, so the Log says so; a failed older-page
    // read is kept and shown, with Retry.
    const [olderAgentHistoryErrors, setOlderAgentHistoryErrors] = React.useState(() => new Map());
    const coverage = React.useMemo(() => new Map(agentSessionIds.map(id => {
        const history = histories?.get?.(id);
        const capped = history?.hasOlderEvents === true && Number(history?.loadedEventCount || 0) >= AUTO_HISTORY_EVENT_SOFT_CAP;
        return [id, { hasOlder: history?.hasOlderEvents === true, ...(capped ? { cap: AUTO_HISTORY_EVENT_SOFT_CAP } : {}),
            ...(olderAgentHistoryErrors.has(id) ? { error: olderAgentHistoryErrors.get(id) } : {}) }];
    })), [agentSessionKey, histories, olderAgentHistoryErrors]);
    const [olderAgentHistoryLoading, setOlderAgentHistoryLoading] = React.useState(() => new Set());
    const onOlderAgentHistory = agentSessionId => {
        setOlderAgentHistoryLoading(current => new Set([...current, agentSessionId]));
        setOlderAgentHistoryErrors(current => { if (!current.has(agentSessionId)) return current; const next = new Map(current); next.delete(agentSessionId); return next; });
        Promise.resolve(controller.expandSessionHistory(agentSessionId))
            .catch(error => setOlderAgentHistoryErrors(current => new Map(current).set(agentSessionId, String(error?.message || error || "the read failed"))))
            .finally(() => setOlderAgentHistoryLoading(current => { const next = new Set(current); next.delete(agentSessionId); return next; }));
    };
    const onOlderVisits = workflowSessionId && typeof controller.loadOlderWorkflowHistory === "function"
        ? () => { controller.loadOlderWorkflowHistory(workflowSessionId).catch(() => {}); } : null;
    // OF-S2-7: each session's model as its session row says it (what its visits used).
    const sessionModelsKey = useControllerSelector(controller, state => JSON.stringify(agentSessionIds.map(id => workflowSessionModelKey(state.sessions.byId, id))));
    const sessionModels = React.useMemo(() => new Map(JSON.parse(sessionModelsKey).map((key, index) => [agentSessionIds[index], workflowModelFromKey(key)])), [sessionModelsKey, agentSessionKey]);
    const log = React.useMemo(() => workflowAgentNodeLog({ node, events, agentSessions, coverage, runId, limit, sessionModels }),
        [node, events, agentSessions, coverage, runId, limit, sessionModels]);
    // The base instructions are read like any file of a session (the Workflow's), when a person opens their row; only by
    // the Workflow's owner (review SF-3): anyone else sees the summary row and is told so. The text read is shown only
    // when its sha256 is the recorded one (review SF-4); opened again, it is read again.
    const files = useControllerSelector(controller, state => state.files.bySessionId);
    const readInstructions = ref => {
        if (!instructionsReadable) return { ownerOnly: true };
        if (!ref?.sessionId) return null;
        const preview = files?.[ref.sessionId]?.previews?.[ref.artifact];
        if (!preview) return null;
        const text = typeof preview.content === "string" && !preview.loading ? preview.content : null;
        if (text !== null && !workflowBaseInstructionsMatch(ref, text)) return { changed: true };
        return { loading: Boolean(preview.loading), text, error: preview.error ?? null };
    };
    const onInstructions = instructionsReadable
        ? ref => { controller.ensureFilePreview(ref.sessionId, ref.artifact, { force: true }).catch(() => {}); } : null;
    return h(WorkflowAgentLog, { log, failed, nodeId: node.id, readInstructions, onInstructions, onOlderAgentHistory, olderAgentHistoryLoading, onOlderVisits,
        onMore: () => setLimit(limit + WORKFLOW_AGENT_LOG_VISITS), onOpenSession: id => { controller.loadSession(id).catch(() => {}); } });
}

/**
 * The Log panel (W10): this Workflow only, newest first, one sentence each. That is its live run's events and the
 * Workflow's own notices (no run id, such as a recovery request); a test run's events never show (test mode is hidden,
 * spec 16, and test runs are not Workflows): which runs are live is the server's word, its read model's runs
 * (workflowLogEvents; review SF-D5). Phase 3 I7: a re-run's reused lines fold into one ("15 steps reused from #2"; `numberOf`
 * numbers the Workflows); its supplied line stays its own.
 */
export function WorkflowLog({ events, runId, runs = null, replay = null, numberOf = null }) {
    const listRef = React.useRef(null);
    // Stage 2.4 (FU-26): the replay's visit is the marked line, kept in view as the replay moves. Review S2UI-F7: the Log
    // lists the lines around that visit when its line is older than the newest ones.
    const current = replay?.current ?? null;
    const shown = React.useMemo(() => workflowLogWindowedActivity(events, { runId, runs, current }), [events, runId, runs, current]);
    const rows = shown.rows;
    // Review S2UI-F7: a replayed visit whose line is older than the loaded events reads the Workflow's older events, page by
    // page, until its line is loaded or there are none left to read. It reads again only when a page added older events
    // (the oldest loaded event changed), so a read that adds none (the history's size cap, a failure) ends it.
    const missing = Boolean(current) && !shown.found;
    const older = replay?.older ?? null;
    const oldest = Array.isArray(events) && events.length ? events[0]?.seq ?? null : null;
    const [reading, setReading] = React.useState(false);
    React.useEffect(() => {
        if (!missing || older?.more !== true || typeof older.load !== "function") { setReading(false); return undefined; }
        let live = true;
        setReading(true);
        Promise.resolve().then(() => older.load()).catch(() => {}).finally(() => { if (live) setReading(false); });
        return () => { live = false; };
    }, [missing, older?.more, oldest]);
    React.useEffect(() => {
        if (!current) return;
        listRef.current?.querySelector?.('[aria-current="step"]')?.scrollIntoView?.({ block: "nearest" });
    }, [current, shown.found]);
    const items = React.useMemo(() => workflowRerunLogRows(rows, { numberOf }), [rows, numberOf]);
    if (!rows.length) return h("p", { className: "ps-wf-muted" }, "Nothing yet.");
    const visit = row => row.eventType === "workflow.state_started" && row.nodeExecutionId && replay?.visits?.has(row.nodeExecutionId) ? row.nodeExecutionId : null;
    const note = missing
        ? h("p", { className: "ps-wf-muted", role: "status", "data-log": "missing" }, reading
            ? "Reading older lines…" : "This visit's line is not loaded.")
        : shown.around ? h("p", { className: "ps-wf-muted", "data-log": "around" }, "Around the visit shown. Live shows the newest.")
        : null;
    return h(React.Fragment, null, note, h("ol", { className: "ps-wf-log", "aria-label": "Workflow log", ref: listRef },
        items.map((row, index) => {
            if (row.fold === "reused") {
                return h("li", { key: `reused-${row.seq ?? index}`, className: "ps-wf-log-fold", "data-log": "reused" },
                    h("details", null,
                        h("summary", null, row.at ? h("time", { title: row.atTitle ?? undefined }, row.at) : null, h("span", null, row.what)),
                        h("ol", { className: "ps-wf-log" }, row.rows.map((item, at) => h("li", { key: item.seq ?? at }, h("span", null, item.what))))));
            }
            const id = visit(row);
            const isCurrent = id !== null && id === current;
            const text = `${row.what}${row.who ? ` · ${row.who}` : ""}`;
            return h("li", { key: row.seq ?? index, "data-level": row.level, className: isCurrent ? "is-current" : undefined,
                "aria-current": isCurrent ? "step" : undefined, title: row.title ?? undefined },
                row.at ? h("time", { title: row.atTitle ?? undefined }, row.at) : null,
                id !== null
                    ? h("button", { type: "button", className: "ps-link-button", "data-action": "replay-visit", "data-visit": id,
                        title: "Show the graph as it was when this began", onClick: () => replay.onVisit(id) }, text)
                    : h("span", null, text));
        })));
}

/** A dialog in the portal's style, closed by Escape, by its ✕ and by the backdrop. */
export function Dialog({ title, onClose, children, footer, className = "" }) {
    const titleId = `wf-dialog-${React.useId().replace(/:/g, "")}`;
    const backdropRef = React.useRef(null);
    const closeRef = React.useRef(onClose);
    closeRef.current = onClose;
    // UX2D-F2: the keyboard keeps the dialog when focus has left it (a request that ended moved it to the page, behind the
    // backdrop): Escape still closes it, and Tab goes back into it. Keys from inside it are its own (the backdrop's
    // Escape, ModalDialog's Tab), and run as before.
    React.useEffect(() => {
        if (typeof document === "undefined") return undefined;
        const onKey = event => {
            const backdrop = backdropRef.current;
            if (!backdrop || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
            const active = document.activeElement;
            if (active && active !== document.body && backdrop.contains(active)) return;
            const dialog = backdrop.querySelector('[role="dialog"]');
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeRef.current();
            } else if (event.key === "Tab" && dialog) {
                event.stopPropagation();
                dialogKey(event, dialog);
            }
        };
        document.addEventListener("keydown", onKey, true);
        return () => document.removeEventListener("keydown", onKey, true);
    }, []);
    const body = h("div", { ref: backdropRef, className: "ps-modal-backdrop", onClick: onClose,
        onKeyDown: event => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onClose(); } } },
        h(ModalDialog, { className: `ps-modal is-narrow ps-wf-dialog${className ? ` ${className}` : ""}`, titleId },
            h("div", { className: "ps-modal-header" },
                h("div", { className: "ps-modal-title", id: titleId }, title),
                h("button", { type: "button", className: "ps-modal-close", onClick: onClose, "aria-label": "Close", title: "Close" }, "✕")),
            h("div", { className: "ps-modal-body ps-wf-dialog-body" }, children),
            footer ? h("div", { className: "ps-wf-dialog-foot" }, footer) : null));
    return typeof document === "undefined" ? body : createPortal(body, document.body);
}

/**
 * W9, O7: one Stop dialog. Let started nodes finish, then cancel (a graceful stop), or Cancel now; either way the Workflow
 * ends as Canceled (review 19:10Z, D-W11). The close button says Keep running.
 */
function StopDialog({ controller, sessionId, runId, title, stop, cancel, onClose }) {
    const [choice, setChoice] = React.useState(stop?.enabled ? "stop" : "cancel");
    const [busy, setBusy] = React.useState(false);
    const send = async () => {
        if (!runId || busy) return;
        setBusy(true);
        const result = await controller.sendWorkflowRunCommand(sessionId, { operation: choice, runId, confirmed: true });
        setBusy(false);
        if (result?.ok || result?.reason === "failed" || result?.reason === "unconfirmed") onClose();
    };
    const option = (value, label, note, control) => h("label", { className: `ps-wf-choice${control?.enabled ? "" : " is-disabled"}` },
        h("input", { type: "radio", name: "wf-stop", value, checked: choice === value, disabled: !control?.enabled, onChange: () => setChoice(value) }),
        h("span", null, h("strong", null, label), h("small", null, control?.enabled ? note : control?.title ?? "Not available for this Workflow.")));
    return h(Dialog, { title: `Stop ${title}`, onClose, className: "is-stop",
        footer: [
            h("button", { key: "keep", type: "button", className: "ps-mini-button", onClick: onClose }, "Keep running"),
            h("button", { key: "stop", type: "button", className: "ps-mini-button is-danger", "data-operation": choice, disabled: !runId,
                // UX2D-F2: busy is aria-disabled, not disabled, so the focused button keeps focus while the request runs.
                "aria-disabled": busy || undefined, onClick: send }, busy ? "Stopping…" : "Stop"),
        ] },
        h("div", { className: "ps-wf-choices", role: "radiogroup", "aria-label": "How to stop" },
            option("stop", "Let started nodes finish, then cancel", "No new node starts; started nodes get up to 60 s.", stop),
            option("cancel", "Cancel now", "Started nodes are canceled.", cancel)),
        h("p", { className: "ps-wf-muted" }, "Effects that already happened are not undone."));
}

/** One field of the supply editor's Fields view (workflowRerunSupplyFields): text, a number, yes or no, or one of a list. */
function RerunOutputField({ id, field, value, onChange, disabled }) {
    const inputId = `${id}-out-${field.name}`;
    const common = { id: inputId, className: "ps-workflow-input", "data-output-field": field.name, disabled, required: field.required || undefined };
    let control;
    if (field.type === "enum" || field.type === "boolean") {
        const options = field.type === "boolean" ? [true, false] : field.options;
        control = h("select", { ...common, value: value === undefined || value === null || value === "" ? "" : String(value),
            onChange: event => onChange(event.target.value === "" ? "" : options.find(option => String(option) === event.target.value)) },
        h("option", { value: "" }, field.required ? "Choose…" : "Not set"),
        options.map(option => h("option", { key: String(option), value: String(option) }, field.type === "boolean" ? (option ? "Yes" : "No") : String(option))));
    } else {
        control = h("input", { ...common, type: "text", inputMode: field.type === "integer" ? "numeric" : field.type === "number" ? "decimal" : undefined,
            value: value ?? "", spellCheck: false, onChange: event => onChange(event.target.value) });
    }
    return h("div", { className: "ps-wf-field" },
        h("label", { htmlFor: inputId }, h("span", null, field.label), h("small", { className: "ps-wf-muted" }, ` · ${field.hint}`)), control);
}

/**
 * Phase 3 I7 (design §7.2): "Re-run from here…", the confirm sheet of a re-run of ended Workflow `sourceWorkflowId`
 * (#`sourceNumber`) from one of its visits (`executionId`; null: the server picks it), in `mode` (null: the server's
 * default). A desktop dialog, or on a phone a bottom sheet. It reads the plan on open (the source revision preselected),
 * again when the mode, revision or outcome changes, a cleared outcome too (the outcome only, never the output: M6), and
 * starts #`nextNumber` with the sheet's own operation id, new whenever what it asks changes (N5). Start waits for the plan
 * read for the sheet's own choice: while it is on its way, or after it failed (with Try again), Start stays off. The supply
 * editor checks the output's syntax, size and depth here (R2-S4); Start's 422 problems show under it. `plan` gives the
 * first plan instead of reading it.
 */
export function RerunDialog({ controller, ownerId, definitionId = null, name, sourceWorkflowId, sourceNumber = null, nextNumber = null,
    sourceStartedAt = null, executionId = null, mode = null, locked = false, phone = false, plan: givenPlan = null, onClose, onStarted }) {
    const id = `wf-rerun-${React.useId().replace(/:/g, "")}`;
    const [plan, setPlan] = React.useState(givenPlan);
    const [draft, setDraft] = React.useState(() => (givenPlan ? workflowRerunDraft(givenPlan) : null));
    // The choice the plan shown was read for (workflowRerunSelectionKey).
    const [previewed, setPreviewed] = React.useState(() => (givenPlan && draft
        ? workflowRerunSelectionKey({ ...draft, executionId: givenPlan.from?.executionId }) : null));
    const [reading, setReading] = React.useState(!givenPlan);
    const [readError, setReadError] = React.useState(null);
    const [startError, setStartError] = React.useState(null);
    const [problems, setProblems] = React.useState([]);
    const [touched, setTouched] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [supplyNever, setSupplyNever] = React.useState(false);
    const asked = React.useRef(0);
    const read = async (query, { first = false } = {}) => {
        const ask = ++asked.current;
        setReading(true);
        let result = await controller.readWorkflowRerunPlan(sourceWorkflowId, query);
        // A reader's graph does not say supply: never; a first visit opened to be supplied then opens to be continued.
        if (first && !result.ok && result.code === "RERUN_SUPPLY_NOT_ALLOWED" && query.mode === "supply") {
            setSupplyNever(true);
            result = await controller.readWorkflowRerunPlan(sourceWorkflowId, { ...query, mode: "continue" });
        }
        if (ask !== asked.current) return;
        setReading(false);
        if (!result.ok) { setReadError(result.message); return; }
        setReadError(null);
        setPlan(result.plan);
        const opened = first ? workflowRerunDraft(result.plan) : null;
        if (opened) setDraft(opened);
        setPreviewed(workflowRerunSelectionKey(opened ? { ...opened, executionId: result.plan.from?.executionId } : query));
    };
    React.useEffect(() => { if (!givenPlan) read({ executionId, mode }, { first: true }); }, []);
    const change = patch => {
        setDraft(current => workflowRerunDraftChange(current, patch, { plan }));
        setProblems([]);
        setStartError(null);
    };
    const reread = patch => read({ executionId: plan.from.executionId, mode: draft.mode, revision: draft.revision, outcome: draft.outcome, ...patch });
    const retry = () => { if (!reading) reread({}); };
    const sheet = plan && draft ? workflowRerunSheet(plan, { draft, name, sourceNumber, nextNumber, sourceStartedAt, locked, supplyNever }) : null;
    const fields = plan ? workflowRerunSupplyFields(plan.supplyContract?.resolvedOutputSchema) : null;
    const supplying = Boolean(sheet && draft.mode === "supply" && plan.supplyContract);
    const output = supplying ? workflowRerunDraftOutput(draft, plan) : null;
    const shownProblems = [...(touched && output && !output.ok ? output.problems : []), ...problems];
    const can = workflowRerunCanStart(draft, plan, { previewed });
    const ready = Boolean(sheet) && !reading && !readError && can.ok;
    const editOutput = patch => { setTouched(true); change(patch); };
    const toJson = () => editOutput({ view: "json", outputText: output?.ok ? JSON.stringify(output.value, null, 2) : JSON.stringify(draft.values ?? {}, null, 2) });
    const toFields = () => {
        let values = draft.values;
        try {
            const parsed = JSON.parse(draft.outputText || "{}");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) values = parsed;
        } catch { /* the fields keep their own values */ }
        editOutput({ view: "fields", values });
    };
    const start = async () => {
        if (busy || !ready) return;
        setBusy(true);
        const result = await controller.startWorkflowRerun(ownerId, workflowRerunStartRequest(draft, { plan, definitionId }));
        setBusy(false);
        if (result?.ok) { onStarted?.(result); return; }
        setProblems(Array.isArray(result?.problems) ? result.problems : []);
        setStartError(result?.phase === "unconfirmed" && result?.message ? result.message
            : workflowRefusalText("Start refused", result?.message, "the Workflow was not started."));
    };
    const radio = (group, option, onPick) => h("label", { key: String(option.value), className: `ps-wf-choice${option.disabled ? " is-disabled" : ""}` },
        h("input", { type: "radio", name: `${id}-${group}`, value: String(option.value), checked: Boolean(option.checked), disabled: option.disabled || busy,
            onChange: () => onPick(option.value) }),
        h("span", null, option.label, option.reason ? h("small", null, option.reason) : null));
    const footer = [
        h("button", { key: "cancel", type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
        sheet?.blocked
            ? h("p", { key: "blocked", className: "ps-wf-line is-error", role: "alert", "data-field": "rerun-blocked" }, sheet.blocked)
            : h("button", { key: "start", type: "button", className: "ps-mini-button is-primary", "data-action": "rerun-start",
                disabled: !ready, "aria-disabled": busy || undefined,
                title: readError ? "The plan for this choice could not be read. Try again." : can.ok ? undefined : can.reason ?? undefined, onClick: start },
            busy ? "Starting…" : sheet?.start ?? "Start"),
    ];
    return h(Dialog, { title: sheet?.title ?? `Re-run ${name} from here`, onClose, className: `is-rerun${phone ? " is-sheet" : ""}`, footer },
        !sheet ? h("p", { className: readError ? "ps-wf-line is-error" : "ps-wf-muted", role: readError ? "alert" : "status" }, readError ?? "Reading the plan…") : h(React.Fragment, null,
            h("p", { className: "ps-wf-muted ps-wf-dialog-sub" }, sheet.sub),
            sheet.grantNote ? h("p", { className: "ps-wf-muted", "data-field": "rerun-grant" }, sheet.grantNote) : null,
            h("div", { className: "ps-wf-field" }, h("span", { className: "ps-wf-label" }, "From"), h("p", { "data-field": "rerun-from" }, sheet.from)),
            h("fieldset", { className: "ps-wf-rerun-group", "data-field": "rerun-revision" },
                h("legend", { className: "ps-wf-label" }, "Revision"),
                sheet.revisions.map(option => radio("revision", option, value => {
                    if (value === draft.revision) return;
                    change({ revision: value });
                    reread({ revision: value });
                })),
                sheet.revisionNote ? h("small", { className: "ps-wf-muted" }, sheet.revisionNote) : null),
            h("fieldset", { className: "ps-wf-rerun-group", "data-field": "rerun-mode" },
                h("legend", { className: "ps-wf-label" }, "Mode"),
                sheet.modes.map(option => radio("mode", option, value => {
                    if (value === draft.mode) return;
                    change({ mode: value });
                    reread({ mode: value, outcome: value === "supply" ? draft.outcome : null });
                })),
                sheet.supplyNote ? h("small", { className: "ps-wf-muted", "data-field": "rerun-supply-never" }, sheet.supplyNote) : null),
            supplying ? h("div", { className: "ps-wf-rerun-supply", "data-field": "rerun-supply" },
                h("div", { className: "ps-wf-field" },
                    h("label", { htmlFor: `${id}-outcome` }, "Outcome *"),
                    h("select", { id: `${id}-outcome`, className: "ps-workflow-input", "data-field": "rerun-outcome", value: draft.outcome ?? "", disabled: busy,
                        onChange: event => {
                            const outcome = event.target.value || null;
                            change({ outcome });
                            reread({ mode: "supply", outcome });
                        } },
                    h("option", { value: "" }, "Choose an outcome…"),
                    sheet.outcomes.map(option => h("option", { key: option.value, value: option.value }, option.label)))),
                plan.supplyContract.outcomeOnly ? null : h("div", { className: "ps-wf-field", "data-field": "rerun-output" },
                    h("div", { className: "ps-wf-rerun-output-head" },
                        h("span", { className: "ps-wf-label", id: `${id}-output` }, "Output"),
                        fields ? h("span", { className: "ps-wf-rerun-toggle", role: "group", "aria-label": "Edit the output as" },
                            h("button", { type: "button", className: "ps-link-button", "data-action": "rerun-output-fields", "aria-pressed": draft.view === "fields",
                                onClick: () => { if (draft.view !== "fields") toFields(); } }, "Fields"),
                            h("span", { "aria-hidden": "true" }, " | "),
                            h("button", { type: "button", className: "ps-link-button", "data-action": "rerun-output-json", "aria-pressed": draft.view === "json",
                                onClick: () => { if (draft.view !== "json") toJson(); } }, "JSON")) : null),
                    sheet.outputHint ? h("small", { className: "ps-wf-muted" }, sheet.outputHint) : null,
                    draft.view === "fields" && fields
                        ? fields.map(field => h(RerunOutputField, { key: field.name, id, field, value: draft.values?.[field.name], disabled: busy,
                            onChange: value => editOutput({ values: { ...draft.values, [field.name]: value } }) }))
                        : h("textarea", { className: "ps-workflow-input is-code", "data-field": "rerun-output-json", "aria-labelledby": `${id}-output`,
                            rows: Math.min(10, Math.max(3, String(draft.outputText ?? "").split("\n").length)), value: draft.outputText ?? "", spellCheck: false,
                            disabled: busy, onChange: event => editOutput({ outputText: event.target.value }) }),
                    plan.supplyContract.resolvedOutputSchema && !(draft.view === "fields" && fields)
                        ? h("details", { className: "ps-wf-rerun-schema", "data-field": "rerun-schema" }, h("summary", null, "Schema hint"),
                            h("pre", null, JSON.stringify(plan.supplyContract.resolvedOutputSchema, null, 2))) : null,
                    shownProblems.length ? h("ul", { className: "ps-wf-rerun-problems", role: "alert", "data-field": "rerun-output-problems" },
                        shownProblems.map((problem, at) => h("li", { key: at }, `${problem.path && problem.path !== "/output" ? `${problem.path}: ` : ""}${problem.message}`)))
                        : null),
                h("div", { className: "ps-wf-field" },
                    h("label", { htmlFor: `${id}-note` }, "Why *"),
                    h("textarea", { id: `${id}-note`, className: "ps-workflow-input", "data-field": "rerun-note", rows: 2, maxLength: 2000, required: true,
                        placeholder: "Why is this result supplied?", value: draft.note, disabled: busy, onChange: event => change({ note: event.target.value }) }))) : null,
            h("p", { className: `ps-wf-line${supplying ? " is-supplied" : ""}`, "data-field": "rerun-effect" }, sheet.effect),
            sheet.problems.length ? h("ul", { className: "ps-wf-rerun-problems", role: "alert", "data-field": "rerun-revision-problems" },
                sheet.problems.map((message, at) => h("li", { key: at }, message))) : null,
            sheet.warnings.length ? h("ul", { className: "ps-wf-rerun-warnings", "data-field": "rerun-warnings" },
                sheet.warnings.map((message, at) => h("li", { key: at }, message))) : null,
            h("details", { className: "ps-wf-rerun-reused", "data-field": "rerun-reused" },
                h("summary", null, sheet.reused.summary),
                sheet.reused.lines.length ? h("ul", null, sheet.reused.lines.map(line => h("li", { key: line }, line))) : null,
                sheet.reused.carried ? h("p", { "data-field": "rerun-carried" }, sheet.reused.carried) : null),
            h("p", { className: "ps-wf-muted", "data-field": "rerun-undo" },
                `Cannot be undone: ${sourceNumber ? `#${sourceNumber}` : "the Workflow"} stays as it is, and what its steps did stays done.`),
            readError ? h("div", { className: "ps-wf-field", "data-field": "rerun-read-error" },
                h("p", { className: "ps-wf-line is-error", role: "alert" }, readError),
                h("div", { className: "ps-wf-field-actions" },
                    h("button", { type: "button", className: "ps-mini-button", "data-action": "rerun-retry", "aria-disabled": reading || undefined,
                        onClick: retry }, "Try again"))) : null,
            startError ? h("p", { className: "ps-wf-line is-error", role: "alert", "data-field": "rerun-start-error" }, startError) : null));
}


/** Whether the Start form can draw a field for one input property (F-1); anything else is edited as JSON (F-4). */
const drawable = workflowDrawableInput;

/** What a field's type is called (F-1). */
function typeWords(property) {
    if (Array.isArray(property?.enum)) return "one of a list";
    if (property?.type === "array") return property.items?.type === "string" ? "list of text" : "list of numbers";
    return { string: "text", number: "number", integer: "number", boolean: "yes or no" }[property?.type] ?? "value";
}

/** A list input as chips with ✕, and an add box (F-1). */
function ChipsField({ value, onChange, numbers, label }) {
    const [draft, setDraft] = React.useState("");
    const items = Array.isArray(value) ? value : [];
    const add = () => {
        const text = draft.trim();
        if (!text) return;
        const item = numbers ? Number(text) : text;
        if (numbers && !Number.isFinite(item)) return;
        onChange([...items, item]);
        setDraft("");
    };
    return h("span", { className: "ps-wf-chips" },
        items.map((item, index) => h("span", { key: `${index}:${String(item)}`, className: "ps-wf-chip" }, String(item),
            h("button", { type: "button", "aria-label": `Remove ${String(item)}`, onClick: () => onChange(items.filter((_, at) => at !== index)) }, "✕"))),
        h("input", { className: "ps-workflow-input ps-wf-chip-input", value: draft, "aria-label": `Add to ${label}`, placeholder: "+ add",
            onChange: event => setDraft(event.target.value),
            onKeyDown: event => { if (event.key === "Enter") { event.preventDefault(); add(); } }, onBlur: add }));
}

/** One typed input field of the Start form (F-1). */
function InputField({ name, property, required, value, onChange }) {
    const id = `wf-in-${React.useId().replace(/:/g, "")}`;
    const head = [name, typeWords(property), required ? "required" : property?.default !== undefined ? `default ${JSON.stringify(property.default)}` : "optional"].join(" · ");
    let control;
    if (Array.isArray(property.enum)) {
        control = h("select", { id, className: "ps-workflow-input", value: JSON.stringify(value ?? null), onChange: event => onChange(JSON.parse(event.target.value)) },
            property.enum.map(option => h("option", { key: JSON.stringify(option), value: JSON.stringify(option) }, String(option))));
    } else if (property.type === "boolean") {
        control = h("input", { id, type: "checkbox", role: "switch", checked: value === true, onChange: event => onChange(event.target.checked) });
    } else if (property.type === "number" || property.type === "integer") {
        control = h("input", { id, type: "number", className: "ps-workflow-input", value: value ?? "",
            onChange: event => onChange(event.target.value === "" ? undefined : Number(event.target.value)) });
    } else if (property.type === "array") {
        control = h(ChipsField, { value, onChange, numbers: property.items?.type !== "string", label: name });
    } else {
        control = h("input", { id, type: "text", className: "ps-workflow-input", value: value ?? "", onChange: event => onChange(event.target.value) });
    }
    return h("div", { className: "ps-wf-field" }, h("label", { htmlFor: id }, head), control);
}

/** Actionable capability feedback beside a Definition or Start form that actually contains a Decision node. */
export function DecisionAvailabilityNotice({ states, decision, admin = false }) {
    const hasDecision = (Array.isArray(states) ? states : []).some(state => state?.type === "decision");
    const capability = normalizeWorkflowDecisionCapability(decision);
    if (!hasDecision || capability.available) return null;
    return h("p", { className: "ps-wf-line is-error", role: "alert", "data-field": "decision-availability" },
        workflowDecisionUnavailableText(capability, { admin }));
}

/**
 * F-1–F-7: Start asks only for what the definition needs, filled with sample values. With `onAsk` (Run again, W8) it is
 * the form for another Workflow of a started definition: the same fields, and its button asks the session to start it
 * (`onAsk({ inputs, vars })`, answering { ok, reason }); nothing is sent to the engine from here.
 *
 * Review UI-13: a schema the form cannot draw, or that asks for input without listing it, gets a JSON box, never "Takes
 * no inputs". Start another (`source`: the Workflow it repeats, its number and its inputs) is filled with that
 * Workflow's own inputs, never sample values; when the read does not have them it says so and asks the session to use the
 * same ones (inputs undefined), unless the person chooses to give others.
 */
export function StartDialog({ controller, sessionId, publication, control = null, name, number, onClose, onStarted, onAsk = null, source = null,
    startWith = null, models = null, decision = null }) {
    const schema = publication.inputsSchema && typeof publication.inputsSchema === "object" ? publication.inputsSchema : null;
    const properties = schema?.properties && typeof schema.properties === "object" ? schema.properties : {};
    const keys = Object.keys(properties);
    const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
    // Stage 2.1b: Run again (`startWith` with a `source`) starts the revision of the Workflow it repeats, filled with its inputs
    // when its read has them, else with sample values.
    const repeating = Boolean(onAsk) || Boolean(startWith && source);
    const repeated = repeating && source?.inputs && typeof source.inputs === "object" ? source.inputs : null;
    // Review UI-D8: Start another never erases the inputs its Workflow had: with no schema, its known inputs stay, as JSON.
    const shape = repeating ? workflowStartAnotherShape(schema, { schemaKnown: publication.inputsSchemaKnown === true }) : workflowInputsShape(schema);
    const sample = React.useMemo(() => (onAsk ? repeated ?? {} : repeated ?? workflowSampleInputs(schema) ?? {}),
        [JSON.stringify(schema ?? null), JSON.stringify(repeated)]);
    const [asJson, setAsJson] = React.useState(shape === "json");
    const [values, setValues] = React.useState(() => ({ ...sample }));
    const [jsonText, setJsonText] = React.useState(() => JSON.stringify(sample, null, 2));
    // Start another whose source inputs are not known: the same ones (the session has them) until the person gives others.
    const [sameInputs, setSameInputs] = React.useState(Boolean(onAsk) && repeated === null && shape !== "none");
    const [varsOpen, setVarsOpen] = React.useState(false);
    const [varsText, setVarsText] = React.useState("{}");
    const [error, setError] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const revision = publication.state === "draft" ? publication.revision : publication.publishedRevision;
    const decisionModels = Array.isArray(models) ? models.filter(entry => entry?.kind === "decision") : [];
    const decisionSelectionKey = JSON.stringify({
        revision,
        models: decisionModels.map(entry => ({
            id: entry.id, available: entry.available === true, selected: entry.selected ?? null,
            defaultModel: entry.defaultModel ?? null, choices: Array.isArray(entry.choices) ? entry.choices : [],
        })),
    });
    const [storedDecisionSelection, setStoredDecisionSelection] = React.useState(() =>
        reconcileWorkflowDecisionOverrideSelection(models, null, { revision }));
    const decisionSelection = reconcileWorkflowDecisionOverrideSelection(models, storedDecisionSelection, { revision });
    React.useEffect(() => {
        setStoredDecisionSelection(current => {
            const normalized = reconcileWorkflowDecisionOverrideSelection(models, current, { revision });
            return JSON.stringify(current) === JSON.stringify(normalized) ? current : normalized;
        });
    }, [decisionSelectionKey]);
    const decisionOverrides = decisionSelection.values;
    const decisionBlocked = decisionModels.some(entry => entry?.available !== true);
    const decisionModelBindings = workflowDecisionOverrideMap(models, decisionOverrides);
    const decisionCapability = normalizeWorkflowDecisionCapability(decision);
    const decisionUnavailableText = decisionModels.find(entry => entry?.available !== true)?.reason
        ?? workflowDecisionUnavailableText(decisionCapability);
    const decisionStaleModels = decisionModels.flatMap(entry => {
        const model = decisionSelection.stale[entry.id];
        return model ? [{ id: entry.id, model, defaultModel: entry.defaultModel ?? decisionCapability.defaultModel }] : [];
    });
    const chooseDecisionOverride = (id, value) => setStoredDecisionSelection(current => {
        const normalized = reconcileWorkflowDecisionOverrideSelection(models, current, { revision });
        const values = { ...normalized.values, [id]: value };
        const stale = { ...normalized.stale };
        delete stale[id];
        return { revision, values, stale };
    });
    const canOverrideDecisions = !source && !onAsk;
    const toJson = () => { setJsonText(JSON.stringify(values, null, 2)); setAsJson(true); };
    const send = async () => {
        if (busy || decisionBlocked) return;
        let inputs = values;
        if (shape === "none") inputs = {};
        else if (sameInputs) inputs = undefined;
        else if (asJson) {
            const parsed = workflowJsonObjectDraft(jsonText, { label: "Inputs" });
            if (!parsed.ok) { setError(parsed.error); return; }
            inputs = parsed.value;
        }
        let vars;
        if (varsOpen) {
            const parsed = workflowJsonObjectDraft(varsText, { label: "Variables", optional: true });
            if (!parsed.ok) { setError(parsed.error); return; }
            vars = parsed.value && Object.keys(parsed.value).length ? parsed.value : undefined;
        }
        setError(null);
        setBusy(true);
        if (startWith) {
            // Run again keeps the run's Decision models unless one is no longer eligible (then the dialog's reconciled map).
            const sentDecisions = workflowStartDecisionModels(models, decisionOverrides, { runAgain: Boolean(source) });
            const started = await startWith({ inputs: inputs ?? {}, vars, ...(sentDecisions ? { decisionModels: sentDecisions } : {}) });
            setBusy(false);
            if (started?.ok) onStarted(started);
            // Review 21:15Z: "Start refused: <why>"; an answer that never came keeps its own words (it may have started).
            else setError(started?.phase === "unconfirmed" && started?.message ? started.message
                : workflowRefusalText("Start refused", started?.message, "the Workflow was not started."));
            return;
        }
        if (onAsk) {
            const asked = await onAsk({ inputs, vars, noInputs: shape === "none" });
            setBusy(false);
            if (asked?.ok) onStarted();
            else setError(asked?.reason || "The message to the session was not sent.");
            return;
        }
        const command = control.operation === "start"
            ? { operation: "start", definitionHash: publication.publishedDefinitionHash, inputs, ...(vars ? { vars } : {}),
                ...(Object.keys(decisionModelBindings).length ? { decisionModels: decisionModelBindings } : {}) }
            : { operation: "publish_and_start", expectedRevision: publication.revision, definitionHash: publication.definitionHash, inputs, ...(vars ? { vars } : {}),
                ...(Object.keys(decisionModelBindings).length ? { decisionModels: decisionModelBindings } : {}) };
        const result = await controller.sendWorkflowRunCommand(sessionId, command);
        setBusy(false);
        if (result?.ok) onStarted();
        else if (result?.error) setError(workflowRefusalText("Start refused", result.error.message, "the Workflow was not started."));
    };
    return h(Dialog, { title: onAsk ? `Start another ${name}` : startWith && source ? `Run ${name} again` : `Start ${name}`, onClose, className: "is-start",
        footer: [
            startWith
                ? h("button", { key: "start", type: "button", className: "ps-mini-button is-primary", "data-action": source ? "run-again" : "start-revision",
                    disabled: busy || decisionBlocked, "aria-disabled": busy || decisionBlocked || undefined, onClick: send }, busy ? "Starting…" : `Start #${number}`)
                : onAsk
                ? h("button", { key: "start", type: "button", className: "ps-mini-button is-primary", "data-action": "ask-start-another",
                    disabled: busy || decisionBlocked, "aria-disabled": busy || decisionBlocked || undefined, onClick: send }, busy ? "Sending…" : `Ask the session to start #${number}`)
                : h("button", { key: "start", type: "button", className: "ps-mini-button is-primary", "data-operation": control.operation,
                    disabled: !control.enabled || busy || decisionBlocked, "aria-disabled": busy || decisionBlocked || undefined,
                    title: decisionBlocked ? "Decision nodes are unavailable for this definition" : control.enabled ? undefined : control.title, onClick: send },
                    busy ? "Starting…" : `Start #${number}`),
            // One way to leave without starting in words (the ✕ is the dialog's Close).
            h("button", { key: "cancel", type: "button", className: "ps-mini-button", onClick: onClose }, "Cancel"),
            h("span", { key: "note", className: "ps-wf-muted" }, onAsk
                ? `The session starts ${name} #${number} from the same definition.`
                : `Workflow #${number} runs revision ${revision ?? "—"}.`),
        ] },
        h("p", { className: "ps-wf-muted ps-wf-dialog-sub" }, `revision ${revision ?? "—"} · ${publication.valid ? "valid" : "not valid"}`),
        repeated && shape !== "none" ? h("p", { className: "ps-wf-muted", "data-field": "from-source" },
            `Filled with the inputs of ${source?.number ? `#${source.number}` : "the Workflow it repeats"}.`) : null,
        startWith && source && !repeated && shape !== "none" ? h("p", { className: "ps-wf-muted", "data-field": "source-unread" },
            `This screen cannot read the inputs of ${source?.number ? `#${source.number}` : "the Workflow it repeats"}, so it shows sample values.`) : null,
        shape === "none"
            ? h("div", { className: "ps-wf-field" }, h("span", { className: "ps-wf-label" }, "Inputs"), h("p", { "data-field": "no-inputs" }, "Takes no inputs."))
            : sameInputs
                ? h("div", { className: "ps-wf-field" }, h("span", { className: "ps-wf-label" }, "Inputs"),
                    h("p", { "data-field": "same-inputs" }, `The same as ${source?.number ? `#${source.number}` : "before"}. This screen cannot read them; `
                        + "the session uses the ones it started it with. ",
                    h("button", { type: "button", className: "ps-link-button", "data-action": "other-inputs", onClick: () => setSameInputs(false) }, "Give other inputs")))
            : asJson
                ? h("div", { className: "ps-wf-field" },
                    h("label", { htmlFor: `${sessionId}-inputs-json`, title: "JSON" }, "Inputs"),
                    h("textarea", { id: `${sessionId}-inputs-json`, className: "ps-workflow-input is-code", rows: Math.min(10, Math.max(3, jsonText.split("\n").length)),
                        value: jsonText, spellCheck: false, onChange: event => setJsonText(event.target.value) }))
                : h(React.Fragment, null,
                    h("div", { className: "ps-wf-field-actions" }, h("button", { type: "button", className: "ps-link-button", onClick: toJson }, "Edit as JSON")),
                    keys.map(key => h(InputField, { key, name: key, property: properties[key], required: required.has(key), value: values[key],
                        onChange: value => setValues(current => {
                            const next = { ...current };
                            if (value === undefined) delete next[key]; else next[key] = value;
                            return next;
                        }) }))),
        decisionBlocked ? h("p", { className: "ps-wf-line is-error", role: "alert", "data-field": "decision-availability" },
            decisionUnavailableText) : null,
        ...decisionStaleModels.map(({ id, model, defaultModel }) => h("p", {
            key: `decision-stale-${id}`, className: "ps-wf-line is-error", role: "status", "data-field": "decision-stale-model",
            "data-decision-node": id,
        }, `The saved Decision model ${model} for ${id} is no longer eligible. `
            + (defaultModel ? `It will use the current Cluster Decision Default (${defaultModel})${canOverrideDecisions ? " unless you choose another eligible model" : ""}.`
                : "Choose an eligible Cluster Decision Default before starting."))),
        // OF-S2-7: agent bindings stay read-only. Decision nodes additionally accept an override only from their eligible catalog.
        Array.isArray(models) && models.length ? h("div", { className: "ps-wf-field", "data-field": "models" },
            h("span", { className: "ps-wf-label" }, "Models"),
            h("ul", { className: "ps-wf-models" }, models.map(entry => entry.kind === "decision"
                ? h("li", { key: entry.id, className: "ps-wf-decision-model", "data-decision-node": entry.id },
                    h("label", null,
                        h("span", null, `${entry.id}: `),
                        canOverrideDecisions && entry.available
                            ? h("select", { className: "ps-workflow-input", value: decisionOverrides[entry.id] ?? "",
                                "aria-label": `Decision model for ${entry.id}`,
                                onChange: event => chooseDecisionOverride(entry.id, event.target.value) },
                            h("option", { value: "" }, `Use Cluster Decision Default (${entry.defaultModel ?? entry.model})`),
                            entry.choices.map(model => h("option", { key: model, value: model }, model)))
                            : entry.text))
                    : h("li", { key: entry.id }, entry.text)))) : null,
        h("div", { className: "ps-wf-field" },
            h("span", { className: "ps-wf-label" }, "Variables · optional"),
            varsOpen
                ? h("textarea", { className: "ps-workflow-input is-code", rows: 3, "aria-label": "Variables", title: "JSON", value: varsText, spellCheck: false,
                    onChange: event => setVarsText(event.target.value) })
                : h("p", null, "None. ", h("button", { type: "button", className: "ps-link-button", onClick: () => setVarsOpen(true) }, "Add"))),
        error ? h("p", { role: "alert", className: "ps-wf-line is-error" }, error) : null);
}

/**
 * The Workflow button's badge (L2, O6) for the session whose session is on screen: Workflows waiting for input, and failed
 * ones not yet opened.
 */
export { workflowBadgeCount } from "../../core/src/workflow-owner.js";
