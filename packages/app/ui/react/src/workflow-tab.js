import React from "react";
import { createPortal } from "react-dom";
import { useControllerSelector } from "./use-controller-state.js";
import {
    selectWorkflowViewSnapshotFor, workflowParentWorking, workflowReadModelView, workflowViewSnapshotEqual, formatSeconds,
    projectWorkflow, workflowLogEvents, workflowLogWindow, workflowActivity, workflowBranchChoice, workflowBranchPickKey, workflowExecutionOfRow,
    workflowReplayBranchIndex, workflowReplayFrames, workflowReplayLabel, workflowSelectionAfterBranchChange,
    workflowSavedDefinitionRevision,
} from "../../core/src/workflow-view.js";
import {
    WORKFLOW_TEST_NEEDS_DRAFT_TEXT, workflowDefinitionControls, workflowDraftEditor, workflowJsonObjectDraft, workflowRunCommandNotice,
    workflowRunControls, workflowRunVariables, workflowSampleInputs, workflowTestControls, workflowTestModeListed, workflowTestResponder,
    workflowDrawableInput, workflowInputsShape, workflowRunInputs, workflowStartAnotherShape,
    workflowApprovalView,
} from "../../core/src/workflow-commands.js";
import { workflowModelFromKey, workflowRefusalText, workflowSessionModelKey, workflowShortTime, workflowStartModels, workflowTimeTitle, workflowClock, workflowTitledRowsZone, workflowZoneTime,
} from "../../core/src/workflow-words.js";
import {
    normalizeWorkflowDecisionCapability, reconcileWorkflowDecisionOverrideSelection,
    workflowDecisionModelName, workflowDecisionOverrideMap, workflowDecisionUnavailableText, workflowStartDecisionModels,
} from "../../core/src/workflow-decision.js";
import { AUTO_HISTORY_EVENT_SOFT_CAP, SESSION_NAV_SETTLE_MS } from "../../core/src/controller.js";
import { workflowApprovalAnswered, workflowApprovalWaiting, workflowNodeSummary } from "../../core/src/workflow-node-summary.js";
import { WORKFLOW_LIT_TRANSITIONS, workflowLitTransitions, workflowTransitions } from "../../core/src/workflow-transitions.js";
import {
    WORKFLOW_AGENT_LOG_VISITS, workflowAgentLogSessions, workflowAgentNodeLog, workflowBaseInstructionsMatch, workflowBaseInstructionsReadable,
} from "../../core/src/workflow-agent-log.js";
import {
    selectWorkflowTabContext, workflowChildModel, workflowDefinitionName, workflowDefinitionsOf, workflowElapsedText, workflowRunFailure,
    workflowPanelHeight, workflowPanelIsSide, workflowPanelWidth, workflowPickerFace, workflowPickerGroupLabel, workflowPickerOptionLabel, workflowPickerTitle, workflowSessionClock, workflowStarted,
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
    workflowRerunButtonState, workflowRerunCanStart, workflowRerunChip, workflowRerunChipTitle, workflowRerunDraft, workflowRerunDraftChange, workflowRerunDraftOutput,
    workflowRerunLogRows, workflowRerunRerunLinks, workflowRerunSelectionKey, workflowRerunSheet, workflowRerunStartRequest, workflowRerunSupplyFields,
    workflowRerunTimeline,
} from "../../core/src/workflow-rerun.js";
import { WorkflowToolButton } from "./workflow-tool-button.js";
import { workflowRecordedVisit, workflowVisitSteps } from "../../core/src/workflow-visit-io.js";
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
 * A Workflow's start as the run header, both lists and the picker say it, "17:37 PST" (workflowClock); runClockTitle, its
 * tooltip, has the date and seconds.
 */
export function runClock(value) {
    return workflowClock(value);
}

/** A run clock's tooltip: "2026-11-28 17:37:04 PST" (workflowTimeTitle). */
export function runClockTitle(value) {
    return workflowTimeTitle(value);
}

/**
 * The tone class of a state chip. `text` replaces its label; `time` (a phone: the time taken) follows the label in a part
 * of its own that never gives way, so a narrow bar cuts the label, never the time (UX2D-F12); `title` says more on hover.
 */
export function StateChip({ state, className = "", text = null, title = null, time = null }) {
    if (!state) return null;
    return h("span", { className: `ps-wf-state is-${state.tone}${time ? " has-time" : ""}${className ? ` ${className}` : ""}`, "data-state": state.key,
        title: title || state.title || undefined },
        time ? h(React.Fragment, null, h("span", { className: "ps-wf-state-label" }, text ?? state.label), h("span", { className: "ps-wf-state-time" }, ` · ${time}`))
            : text ?? state.label);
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
    const view = tab.view === "definition" || tab.view === "workflows" ? tab.view : shownId ? "workflows" : "definition";
    const workflow = shownId && definition ? definition.workflows.find(item => item.sessionId === shownId) ?? null : null;
    // F9 (owner, 2026-11-06T19:40Z): the Definition view shows the definition's newest child, or one not started that the
    // person chose from the Workflows view (every child that has not started is reachable there).
    // Owner, 2026-11-07T00:03Z: versions are first-class. The picker lists each version of a name (review UI3-F9: and each
    // definition of one version, when children of that version hold different YAML); the Definition view, its YAML and
    // Start… follow the entry chosen there (its newest child). Review UI3-F9: with none chosen, the Definition view shows the
    // Workflow shown (or last shown) itself, never a sibling of the same version; else the definition's newest child.
    const versions = React.useMemo(() => (definition ? workflowDefinitionVersions(byId, definition, views) : []), [definition, byId, views]);
    const runShown = view === "workflows" && Boolean(workflow);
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
        if (workflow && view === "workflows" && shownState?.key === "failed") controller.dispatch({ type: "ui/workflowSeen", sessionId: workflow.sessionId });
    }, [controller, workflow?.sessionId, view, shownState?.key]);
    // Opening one Workflow, here or in the session list, selects its row (W2); going back to the list selects the session.
    const openWorkflow = React.useCallback(id => {
        setTab({ view: "workflows", workflowId: id, definition: definition?.name ?? null, definitionChild: null, versionChild: null });
        const target = id ?? ownerId;
        if (target) controller.dispatch({ type: "sessions/selected", sessionId: target });
    }, [controller, setTab, ownerId, definition?.name]);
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
    return h("section", { className: `ps-wf-tab${mobile ? " is-mobile" : ""}${phone ? " is-phone" : ""}`, "aria-label": "Workflow", "data-view": view,
        "data-definition": definition.name, "data-version": chosenVersion?.version ?? undefined },
        h("header", { className: `ps-wf-tab-head${phone && runShown ? " has-run-picker" : ""}` },
            h(DefinitionPicker, { definitions, chosen: definition, versions, chosenVersion, byId, views,
                onChoose: value => setTab(workflowPickerChoicePatch(value, { definitions, definition, versions, byId, views })) }),
            phone && runShown ? h(WorkflowNumberPicker, { controller, definition, chosen: workflow.sessionId, onOpen: openWorkflow, phone }) : null,
            // Owner, 2026-11-06T13:43Z (F1): two icon toggles with tooltips; no count beside the definition (F2: it is in the
            // Workflow picker).
            h("div", { className: "ps-wf-switch is-icons", role: "group", "aria-label": "Definition or Workflows" },
                h(WorkflowToolButton, { label: "Definition", glyph: "definition", title: workflowTabButtonTip("definition"),
                    "aria-pressed": view === "definition", onClick: () => setTab({ view: "definition" }) }),
                h(WorkflowToolButton, { label: "Workflows", glyph: "workflows", title: workflowTabButtonTip("workflows"),
                    "aria-pressed": view === "workflows", onClick: () => setTab({ view: "workflows" }) })),
            modeButtons ? h("span", { className: "ps-wf-tab-modes" }, modeButtons) : null),
        view === "definition"
            ? h(DefinitionView, { key: shownDefinition.newestId, controller, definition: shownDefinition, tab, setTab, mobile, phone, displayMode,
                // "Not the newest" only for a child the person chose that is not its entry's newest (one of the same definition).
                newestId: chosenChild ? chosenVersion?.newestId ?? definition.newestId : shownChildId,
                onShowNewest: () => setTab({ definitionChild: null, versionChild: chosenVersion?.newestId ?? null }),
                ownerTitle: byId?.[ownerId]?.title ?? null, gone: Boolean(choice?.gone) && !chosenChild,
                versions: versionSides(versions, views, byId, madeNumbersOf(byId, definition, views)), chosenVersion: chosenVersion?.key ?? null,
                ownerWorking: ownerId ? workflowParentWorking(byId?.[ownerId]) : false, onStarted: id => openWorkflow(id), askSession })
            : workflow
                ? h(WorkflowRunView, { key: workflow.sessionId, controller, definition, workflow, tab, setTab, mobile, phone, displayMode, onOpen: openWorkflow,
                    nodeStateId: context.nodeStateId, pickerInHeader: phone })
                : h(WorkflowList, { controller, definition, byId, views, onOpen: openWorkflow,
                    // The list is the whole name: its Start… and Start another… are the definition's newest child's.
                    onStart: () => setTab({ view: "definition", start: true, definitionChild: definition.newestId, versionChild: null }),
                    onAnother: () => setTab({ view: "definition", another: true, definitionChild: definition.newestId, versionChild: null }),
                    // F9: a child not started, shown in the Definition view (and its Start form opened, `start`).
                    onShowChild: (id, { start = false } = {}) => setTab({ view: "definition", definitionChild: id, ...(start ? { start: true } : {}) }) }));
}

/**
 * D1: the session's definitions, each version its own option (owner, 2026-11-07T00:03Z: versions are first-class), highest
 * version first: "name · 1.1.0", "name · 1.0.0", with draft or not started where it applies. OF-S2-8 (owner, 2026-11-07T23:15Z): no
 * "ask the session" option; the empty tab says to ask the session.
 * No count of Workflows beside the definition (owner, 2026-11-06T13:43Z): the Workflow picker says how many. The chosen
 * definition's versions are `versions`; another definition's are worked out here from the same rows.
 */
function DefinitionPicker({ definitions, chosen, versions, chosenVersion, byId, views, onChoose }) {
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
    return h("span", { className: "ps-wf-picker" },
        h("label", { htmlFor: id, className: "ps-sr-only" }, "Workflow definition"),
        h("select", { id, className: "ps-workflow-input ps-wf-picker-select", value,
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

/**
 * The bottom panel (L5): one panel at a time, closed by default; a phone shows it as a sheet with a way back (12). Open,
 * it keeps ONE height whatever tab shows (owner feedback 2026-11-06: no jumping between Node, Log and Variables), and
 * its contents scroll inside. Its top edge is a handle: drag it, or focus it and use the arrow keys (Shift or Page
 * Up/Down for bigger steps, Home and End for the smallest and largest); a double-click puts the default back. The
 * height is remembered per device class in the profile settings (workflowPanelHeights). With `side` (OF-S2-1: a desktop
 * in full screen or zen, workflowPanelIsSide), the same panel is a column to the right of the graph instead (SidePanel).
 */
export function BottomPanel({ controller, panels, panel, onPanel, mobile, phone = false, children, extra = null, side = false, back = "← Graph" }) {
    if (side && !mobile) return h(SidePanel, { controller, panels, panel, onPanel, extra }, children);
    return h(UnderPanel, { controller, panels, panel, onPanel, mobile, phone, extra, back }, children);
}

/**
 * Ruling 5 (owner 2026-11-29): the phone sheet's Back is named for what it reveals: "← Nodes" while the graph shows its
 * Nodes list, else "← Graph". [label, onOutline]: pass onOutline to the WorkflowGraph.
 */
export function useSheetBack() {
    const [outline, setOutline] = React.useState(false);
    return [outline ? "← Nodes" : "← Graph", setOutline];
}

/** The panel's tab buttons: one per panel; a second click on the shown one closes it (not on a phone, whose sheet has Back). */
function PanelTabs({ panels, panel, onPanel, mobile = false, vertical = false }) {
    const labels = { node: "Node", log: "Log", variables: "Variables", revisions: "Revisions", test: "Test" };
    return h("div", { className: "ps-wf-panel-tabs", role: "tablist", "aria-label": "Workflow panel", ...(vertical ? { "aria-orientation": "vertical" } : {}) },
        panels.map(id => h("button", { key: id, type: "button", role: "tab", "aria-selected": panel === id, className: panel === id ? "is-on" : "",
            onClick: () => onPanel(panel === id && !mobile ? null : id) }, labels[id])));
}

/** The bottom panel, as it was (normal mode, and a phone's sheet). */
function UnderPanel({ controller, panels, panel, onPanel, mobile, phone, children, extra = null, back = "← Graph" }) {
    const sheetRef = React.useRef(null);
    const backRef = React.useRef(null);
    const returnFocus = React.useRef(null);
    const fullSheet = phone && panel === "node";
    const device = mobile ? "phone" : "desktop";
    const stored = useControllerSelector(controller, state => state.ui.workflowPanelHeights?.[device] ?? null);
    const [dragHeight, setDragHeight] = React.useState(null);
    const [room, setRoom] = React.useState(Infinity);
    React.useLayoutEffect(() => {
        if (fullSheet) {
            returnFocus.current = document.activeElement;
            backRef.current?.focus({ preventScroll: true });
        } else if (returnFocus.current) {
            returnFocus.current.focus({ preventScroll: true });
            returnFocus.current = null;
        }
    }, [fullSheet]);
    // The panel's container height bounds it: the graph keeps its minimum above it.
    React.useEffect(() => {
        const box = sheetRef.current?.parentElement;
        if (!box) return undefined;
        const measure = () => {
            const height = box.getBoundingClientRect().height;
            if (height > 0) setRoom(current => (current === height - PANEL_ROOM_ABOVE ? current : Math.max(WORKFLOW_PANEL_HEIGHT_MIN, height - PANEL_ROOM_ABOVE)));
        };
        measure();
        if (typeof ResizeObserver === "undefined") return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(box);
        return () => observer.disconnect();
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
    const tabs = h(PanelTabs, { panels, panel, onPanel, mobile });
    if (!panel) return h("div", { ref: sheetRef, className: "ps-wf-panel is-closed" }, tabs, extra);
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
    return h("div", { ref: sheetRef, className: `ps-wf-panel${mobile ? " is-sheet" : ""}${fullSheet ? " is-node-sheet" : ""}`,
        "data-panel": panel, style: fullSheet ? undefined : { height: `${height}px` },
        ...(fullSheet ? { role: "dialog", "aria-modal": true, "aria-label": "Node", onKeyDown: event => {
            if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                onPanel(null);
            } else if (event.key === "Tab") dialogKey(event, event.currentTarget);
        } } : {}) },
        fullSheet ? null : h("div", { className: "ps-wf-panel-resize", role: "separator", tabIndex: 0, "aria-orientation": "horizontal",
            "aria-label": "Resize the bottom panel", "aria-valuemin": WORKFLOW_PANEL_HEIGHT_MIN,
            "aria-valuemax": Number.isFinite(room) ? Math.round(room) : undefined, "aria-valuenow": Math.round(height),
            title: "Drag, or use the arrow keys, to resize. Double-click puts it back.",
            onPointerDown, onKeyDown, onDoubleClick: () => keep(null) }),
        h("div", { className: "ps-wf-panel-bar" },
            mobile ? h("button", { ref: backRef, type: "button", className: "ps-mini-button ps-wf-back", onClick: () => onPanel(null) }, back) : null,
            tabs, extra,
            mobile ? null : h("button", { type: "button", className: "ps-wf-panel-close", "aria-label": "Close the panel", title: "Close", onClick: () => onPanel(null) }, "✕")),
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
export function WorkflowStage({ side, panel, children }) {
    // Spread, not passed as one list, so the graph's parts keep their places (and need no keys) as before.
    const parts = Array.isArray(children) ? children : [children];
    if (!side) return h(React.Fragment, null, ...parts, panel);
    return h("div", { className: "ps-wf-split", "data-panel-place": "side" }, h("div", { className: "ps-wf-split-graph" }, ...parts), panel);
}

/** The graph's display mode as it fits itself (F8): with a side panel, its opening and closing change the area too. */
export function workflowGraphMode(displayMode, side, panelOpen) {
    return side ? `${displayMode}${panelOpen ? ":panel" : ""}` : displayMode;
}

/** The Definition view (07). `definition.newestId` is the workflow child whose definition it shows. */
function DefinitionView({ controller, definition, tab, setTab, mobile, phone, onStarted, ownerTitle = null, ownerWorking = false, displayMode = "normal",
    newestId = null, onShowNewest = null, versions = [], chosenVersion = null, gone = false }) {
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
    const [sheetBack, onOutline] = useSheetBack();
    const select = (id, { open = false } = {}) => {
        controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedNodeId: id } });
        // A desktop click opens the node's facts; a phone tap only selects, and a second tap opens them (12).
        if (open || !mobile || id === view.selectedNodeId) setTab({ definitionPanel: "node" });
    };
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
        h("div", { className: "ps-wf-bar" },
            h("span", { className: "ps-wf-bar-text", "data-definition-child": sessionId }, headline),
            older && onShowNewest ? h("button", { type: "button", className: "ps-link-button", "data-action": "show-newest", onClick: onShowNewest },
                "Not the newest: show the newest") : null,
            // Owner, 2026-11-06T13:43Z (F1): icons; each keeps its words as its name and explains itself in its tooltip.
            h("span", { className: "ps-wf-bar-actions" },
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
                    onClick: () => setTab({ definitionPanel: panel === "revisions" ? null : "revisions" }) }))),
        // Review UI4-F1: the version chosen was deleted; the view shows the newest instead, and says so.
        gone ? h("p", { className: "ps-wf-line is-quiet", role: "status", "data-choice": "gone" }, "The version you chose was deleted. Showing the newest.")
            : null,
        line ? h("p", { className: `ps-wf-line ${line.calm ? "is-quiet" : "is-error"}`, role: "status", "data-drafting": line.calm ? "true" : undefined },
            line.text) : null,
        h(DecisionAvailabilityNotice, { states: graph?.states, decision }),
        notice ? h(WorkflowRunCommandNotice, { controller, sessionId, notice }) : null,
        h(WorkflowStage, { side, panel: h(BottomPanel, { controller, panels, panel, mobile, phone, side, back: sheetBack, onPanel: id => setTab({ definitionPanel: id }) },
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
                places: places ?? null, onPlaces, phone, onOutline, mode: workflowGraphMode(displayMode, side, Boolean(panel)) })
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
function WorkflowList({ controller, definition, byId, views, onOpen, onStart, onAnother, onShowChild = null }) {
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
                    const state = workflowStateOf(session, view, histories?.get?.(row.sessionId)?.events);
                    const model = workflowChildModel(view);
                    const live = Array.isArray(model?.runs) ? model.runs.find(run => run?.mode === "live") ?? null : null;
                    const times = workflowSessionClock(session, view, histories?.get?.(row.sessionId)?.events);
                    const reason = state?.key === "failed" ? workflowRunFailure(model?.run ?? null, histories?.get?.(row.sessionId)?.events,
                        { runId: live?.runId ?? null, graph: model?.graph })?.headline ?? null : null;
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
                        h("span", { role: "cell", className: "ps-wf-list-started", title: times.started !== null ? runClockTitle(times.started) : undefined },
                            times.started !== null ? runClock(times.started) : "—"),
                        h("span", { role: "cell", className: "ps-wf-list-took" }, times.took !== null ? workflowElapsedText(times.took) : "—"));
                })),
        rows.length ? h("div", { className: "ps-wf-bar is-foot" },
            definition.startable
                ? h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start",
                    title: workflowTabButtonTip("start", { number: rows.length + 1 }), onClick: onStart })
                // Run again (W8): another Workflow from this definition, which the session starts with the same YAML.
                : h(WorkflowToolButton, { label: "Start another…", glyph: "start-another", "data-action": "start-another",
                    title: workflowTabButtonTip("start-another", { name: definition.name, number: rows.length + 1 }), onClick: onAnother })) : null);
}

function RunAgainSplit({ start, label, action, visit, state, onRerun }) {
    const [open, setOpen] = React.useState(false);
    const split = React.useRef(null);
    const item = React.useRef(null);
    const menuId = React.useId();
    const close = () => {
        split.current.querySelector('[data-action="run-again-menu"]').focus();
        setOpen(false);
    };
    React.useLayoutEffect(() => { if (open) item.current.focus(); }, [open]);
    React.useEffect(() => {
        if (!open) return undefined;
        const dismiss = event => { if (!split.current.contains(event.target)) setOpen(false); };
        document.addEventListener("pointerdown", dismiss, true);
        return () => document.removeEventListener("pointerdown", dismiss, true);
    }, [open]);
    return h("div", { className: `ps-wf-run-again${start ? " is-split" : ""}`, ref: split },
        start,
        h(WorkflowToolButton, { label: "Re-run options", glyph: "chevron-down", "aria-haspopup": "menu", "aria-expanded": open,
            "aria-controls": menuId, "data-action": "run-again-menu", onClick: () => setOpen(current => !current),
            onPointerDown: event => { if (open) event.preventDefault(); },
            onKeyDown: event => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); }
            } }),
        h("div", { id: menuId, role: "menu", "aria-label": "Re-run options", hidden: !open, className: "ps-steer-hold-menu ps-wf-rerun-menu",
            onBlur: event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); },
            onKeyDown: event => {
                if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
                if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) event.preventDefault();
            } },
            h("button", { ref: item, type: "button", role: "menuitem", tabIndex: -1, className: "ps-steer-hold-item",
                "data-action": action, "data-execution": visit?.id, "aria-disabled": !state.enabled, title: state.title,
                "aria-describedby": state.enabled ? undefined : `${menuId}-reason`,
                onClick: () => { if (state.enabled) { close(); onRerun(visit?.id ?? null, state.mode); } } },
            h("span", { className: "ps-steer-hold-title" }, label),
            !state.enabled ? h("span", { id: `${menuId}-reason`, className: "ps-steer-hold-sub", "aria-hidden": true }, state.title) : null)));
}

/** Meta parts (strings or elements) joined by " · ", the empty ones left out. */
function joinMeta(parts) {
    const kept = parts.filter(part => part !== null && part !== undefined && part !== false && part !== "");
    return kept.flatMap((part, index) => (index ? [" · ", part] : [part]));
}

/** One Workflow (08): its header, controls by state, its failure first, its graph and its bottom panel. */
export function WorkflowRunView({ controller, definition, workflow, tab, setTab, mobile, phone = false, onOpen, nodeStateId = null, displayMode = "normal",
    sessionRevision = null, extraActions = null, rerun = null, back = null, pickerInHeader = false }) {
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
    /** Show the visit at `index` (history), or Live for null and for the right end (timelineVisitAt). */
    const goTo = index => {
        const nextId = timelineVisitAt(frames, index);
        setReplayId(nextId);
        // A visit shown in history is the node selected (its panel says it as it stood then); Live never moves the selection.
        if (nextId !== null) controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedNodeId: frames[index].stateId } });
        return nextId;
    };
    // Playing shows each next visit in turn, and rejoins Live at the right end (an ended run: Latest).
    React.useEffect(() => {
        if (!playing) return undefined;
        if (frame === null) { setPlaying(false); return undefined; }
        const timer = setTimeout(() => { if (goTo(replayIndex + 1) === null) setPlaying(false); }, REPLAY_STEP_MS);
        return () => clearTimeout(timer);
    }, [playing, replayId, frames.length]);
    const ended = projection?.status?.ended === true;
    // R8: older visits can be loaded while the run runs too.
    const onOlder = projection && !projection.historyComplete && typeof controller.loadOlderWorkflowHistory === "function"
        ? () => controller.loadOlderWorkflowHistory(sessionId, { restart: Boolean(projection.historyStale) }).catch(() => {}) : null;
    // UXP-TL-04: a Step back from the oldest visit loaded while older ones exist loads them first, then shows the one before:
    // page after page older than the oldest page read (continueOlder), until one began before it, or none is left.
    const [stepBackFrom, setStepBackFrom] = React.useState(null);
    const loadBefore = React.useCallback(async (beforeMs) => {
        for (let page = 0; page < TIMELINE_OLDER_PAGES_MAX; page += 1) {
            const result = await controller.loadOlderWorkflowHistory(sessionId, { continueOlder: true }).catch(() => null);
            const rows = controller.getState().ui.workflowViews?.[sessionId]?.olderHistory?.sections?.executions?.items;
            if (Array.isArray(rows) && rows.some(row => Date.parse(row?.enteredAt ?? "") < beforeMs)) return;
            if (!result?.ok || !result.rows) return;
        }
    }, [controller, sessionId]);
    React.useEffect(() => {
        if (stepBackFrom === null) return;
        const at = frames.findIndex(item => item.nodeExecutionId === stepBackFrom);
        if (at > 0) { setStepBackFrom(null); goTo(at - 1); } else if (at < 0 || !onOlder) setStepBackFrom(null);
    }, [stepBackFrom, frames]);
    // UXP-TL-04: the slider places each visit by when it began, between the run's start (its session's creation; the oldest
    // visit seen when that is later or not known) and the newest visit, so a visit keeps its place while older visits load.
    const createdMs = typeof session?.createdAt === "number" ? session.createdAt : Date.parse(session?.createdAt ?? "");
    const startMs = frames.length ? (Number.isFinite(createdMs) ? Math.min(createdMs, frames[0].atMs) : frames[0].atMs) : null;
    const replay = timeline ? {
        frames, index: frame ? replayIndex : null, playing, ended, startMs,
        onGo: index => {
            setPlaying(false);
            setStepBackFrom(null);
            if (index < 0) {
                if (onOlder && frames.length) { setStepBackFrom(frames[0].nodeExecutionId); loadBefore(frames[0].atMs); }
                return;
            }
            goTo(index);
        },
        onPlay: () => { if (frame !== null) setPlaying(true); },
        onPause: () => setPlaying(false),
        onOlder: onOlder ? () => { onOlder(); } : null,
    } : null;
    // The last four transitions up to the visit shown (Live: up to the newest), drawn on the graph.
    const shownIndex = replayIndex ?? newest;
    // Owner 2026-11-09T06:40Z: while the run is active (running, paused, stopping), in Live and in history, a soft light moves
    // along each lit edge (`flow`); an ended run's lit edges are still.
    const lit = React.useMemo(() => (timeline && frames.length
        ? { ...workflowLitTransitions(transitions, shownIndex, WORKFLOW_LIT_TRANSITIONS), flow: !ended } : null),
    [timeline, transitions, shownIndex, frames.length, ended]);
    const logReplay = React.useMemo(() => replay ? {
        visits: new Set(frames.map(item => item.nodeExecutionId)), current: frame?.nodeExecutionId ?? null,
        onVisit: id => { const index = frames.findIndex(item => item.nodeExecutionId === id); if (index >= 0) { setPlaying(false); goTo(index); } },
        // Review S2UI-F7: the Workflow's older events, read while a visit's line shown in history is older than the loaded ones.
        older: { more: child.olderEvents, load: typeof controller.expandSessionHistory === "function" ? () => controller.expandSessionHistory(sessionId) : null },
    } : null, [Boolean(replay), frames, frame?.nodeExecutionId, child.olderEvents, controller, sessionId]);
    const nodes = replayed ? replayed.nodes : child.nodes;
    const graph = child.definition;
    const chosen = nodeStateId && view.selectedNodeId == null ? nodeStateId : view.selectedNodeId;
    const selected = nodes.find(node => node.id === chosen) || (projection ? nodes.find(node => node.pending) : null)
        || nodes.find(node => node.id === graph?.initial) || nodes[0] || null;
    const state = workflowStateOf(session, view, events);
    const runCommand = view.runCommand ?? null;
    const runControls = React.useMemo(() => workflowRunControls(readModel, runCommand), [readModel, runCommand]);
    const variables = React.useMemo(() => workflowRunVariables(readModel, runCommand), [readModel, runCommand]);
    const notice = workflowRunCommandNotice(runCommand);
    const runId = projection?.runId ?? readModel?.run?.runId ?? null;
    const [branchPick, setBranchPick] = React.useState(null);
    const branchKey = workflowBranchPickKey(sessionId, runId, selected);
    const branchIndex = branchPick?.key === branchKey ? branchPick.index : null;
    const times = workflowSessionClock(session, view, events);
    // Stage 2.1b: a Workflow of a session's definition says the definition's revision it runs (its own copy is revision 1).
    const savedRevision = workflowSavedDefinitionRevision(readModel ?? workflowModel)
        ?? (Number.isSafeInteger(sessionRevision) ? sessionRevision : null);
    const revision = savedRevision
        ?? (Number.isSafeInteger(projection?.readModel?.runRevision) ? projection.readModel.runRevision : null);
    const revisionWords = savedRevision !== null ? `rev ${savedRevision}` : revision !== null ? `rev ${revision}` : null;
    // Fix 2 (ruling 11): the run's one failure sentence (its read, else its own end event), shared by the banner, the Node
    // and both lists.
    const failure = React.useMemo(() => state?.key === "failed" ? workflowRunFailure(readModel?.run ?? null, events, { runId, graph: readModel?.graph }) : null,
        [state?.key, readModel?.run, readModel?.graph, events, runId]);
    const [stopping, setStopping] = React.useState(false);
    // r3 (390 px): a phone shows the failure on one line beside Details; a tap on it shows all of it.
    const [failureOpen, setFailureOpen] = React.useState(false);
    // An agent node's Log shows its session (finding 8); "Whole Workflow" shows every line of this Workflow.
    const [logScope, setLogScope] = React.useState("node");
    // Phase 3 I7 (design §7.2): Re-run from here… for a Workflow of a session's definition (`rerun`: { ownerId, definitionId,
    // nextNumber, ownerStatus, locked, numberOf }), in the failure banner, the Node panel and, on a desktop, the timeline's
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
    const nodeRerun = rerunnable ? { stateOf: rerunState, open: openRerun, numberOf, workflowNumber: workflow.number } : null;
    const rerunOf = readModel?.run?.rerunOf ?? null;
    const rerunChip = workflowRerunChip(rerunOf, { numberOf, phone });
    // UX C2 (ruling 7): "Re-run as #6, #5", each number a link to that Workflow, on a desktop and a phone.
    const rerunsLinks = workflowRerunRerunLinks(readModel?.reruns, { numberOf });
    const rerunsChip = rerunsLinks.length ? h(React.Fragment, null, "Re-run as ", ...rerunsLinks.flatMap((item, index) => [index ? ", " : null,
        h("button", { key: item.workflowId, type: "button", className: "ps-link-button", "data-action": "open-rerun", "data-session": item.workflowId,
            title: `Open ${item.label}`, onClick: () => onOpen(item.workflowId) }, item.label)])) : null;
    const rerunOpenable = rerunOf && rerunOf.originGone !== true && Boolean(numberOf?.(rerunOf.workflowId));
    const rerunClass = `ps-wf-rerun-of${rerunOf?.mode === "supply" ? " is-supplied" : ""}`;
    const rerunLink = rerunChip ? h(rerunOpenable ? "button" : "span", { key: "rerun-of",
        ...(rerunOpenable ? { type: "button", className: `ps-link-button ${rerunClass}`, onClick: () => onOpen(rerunOf.workflowId) } : { className: rerunClass }),
        "data-field": "rerun-of", "data-session": rerunOf.workflowId, "data-mode": rerunOf.mode ?? undefined,
        title: workflowRerunChipTitle(rerunOf, { numberOf }) }, rerunChip) : null;
    const frameVisit = frame ? visits.find(item => item?.id === frame.nodeExecutionId) ?? null : null;
    const frameNode = frame ? child.nodes.find(node => node.id === frame.stateId) ?? null : null;
    const frameRerun = rerunnable && frame ? rerunState(frameVisit, frameNode) : null;
    const replayRerun = {
        band: rerunOf ? workflowRerunTimeline(frames, { sourceNumber: typeof numberOf === "function" ? numberOf(rerunOf.workflowId) : null }) : null,
        button: frameRerun && !phone ? { ...frameRerun, open: () => openRerun(frame.nodeExecutionId, frameRerun.mode) } : null,
    };
    // The graph highlights a default node even before a person selects one.
    const menuNode = frame ? frameNode : nodes.find(node => node.id === chosen) ?? null;
    const menuVisit = frame ? frameVisit : rerunnable && menuNode ? workflowNodeDetailsVisit(menuNode, {
        runId, selection: view.selectedExecution, branch: workflowBranchChoice(menuNode.branches, branchIndex),
    }) : null;
    const menuFailure = !frame && !menuNode ? failureRerun : null;
    const menuState = menuVisit ? (frameRerun ?? rerunState(workflowRecordedVisit(visits, menuVisit), menuNode)) : menuFailure ?? {
        enabled: false, title: menuNode ? "This node has no recorded visit." : "Select a node on the graph first.",
    };
    const controls = runControls?.controls ?? [];
    const has = operation => controls.find(control => control.operation === operation) ?? null;
    const pause = has("pause"), resume = has("resume"), stop = has("stop"), cancel = has("cancel");
    const panel = WORKFLOW_RUN_PANELS.includes(tab.runPanel) ? tab.runPanel : null;
    // OF-S2-1: full screen and zen on a desktop put the panel beside the graph.
    const side = workflowPanelIsSide(displayMode, mobile);
    const [sheetBack, onOutline] = useSheetBack();
    const select = (id, { open = false } = {}) => {
        controller.dispatch({ type: "ui/workflowView", sessionId, view: { selectedNodeId: id } });
        // A tap selects; a second tap on the selected node, or a desktop click, opens its details (12).
        if (open || !mobile || id === view.selectedNodeId) setTab({ runPanel: "node" });
    };
    const onPlaces = React.useCallback(steps => controller.dispatch({ type: "ui/workflowLayout", key: `session:${sessionId}`, steps, at: Date.now() }),
        [controller, sessionId]);
    const onGraphView = React.useCallback(graphView => controller.dispatch({ type: "ui/workflowView", sessionId, view: { graphView } }), [controller, sessionId]);
    const number = workflow.number;
    const started = times.started !== null ? runClock(times.started) : null;
    // Review fixes, ruling 7: a replay shows the whole run's clock, so it says so ("run 7:22"), never a replay position.
    const took = times.took !== null ? `${frame ? "run " : ""}${workflowElapsedText(times.took)}` : null;
    // Its words in full, for the header's tooltip: the start with its date and zone, and how long it ran.
    const headerTitle = [revisionWords, times.started !== null ? `started ${runClockTitle(times.started)}` : null,
        took ? `ran ${took}` : null].filter(Boolean).join(" · ");
    // UX C2 (ruling 2): each part its own box, so the meta gives way in order (the re-run origin, then the start) and the
    // elapsed time and revision never do.
    const part = (name, words) => (words ? h("span", { key: name, "data-part": name }, words) : null);
    const meta = joinMeta([part("rev", revisionWords), rerunLink, rerunsChip ? h("span", { key: "reruns", "data-field": "reruns" }, rerunsChip) : null,
        part("started", started), part("took", took)]);
    return h("div", { className: "ps-wf-body", "data-session-id": sessionId },
        h("div", { className: "ps-wf-bar is-run", "data-wf-chrome": "run-row" },
            back,
            phone && !pickerInHeader ? h(WorkflowNumberPicker, { controller, definition, chosen: sessionId, onOpen, phone }) : null,
            // A phone's second header row: the time taken joins the state ("Running · 2:45"); its start and revision move to
            // the state's tooltip and the picker's options (owner, 2026-11-06T13:43Z: relocated, not removed).
            // Fix 2, ruling 8: the phone's state tooltip has the start in full (date, seconds, zone) and where a re-run started.
            phone
                ? h(StateChip, { state, time: took,
                    title: [state.title, times.started !== null ? `Started ${runClockTitle(times.started)}` : null, revisionWords,
                        workflowRerunChip(rerunOf)].filter(Boolean).join(" · ") })
                : null,
            phone ? (rerunLink ? h("span", { className: "ps-wf-bar-meta", "data-wf-chrome": "meta" }, rerunLink) : null)
                // Fix 2, ruling 9: a desktop's face, picker, state and meta, is one status group that never wraps, apart from the
                // controls: "#1 ▾ Running · rev 2 · re-run from X · 17:37 PST · 2:00:35"; only the re-run origin gives way.
                : h("span", { className: "ps-wf-bar-status", "data-wf-chrome": "status" },
                    pickerInHeader ? null : h(WorkflowNumberPicker, { controller, definition, chosen: sessionId, onOpen, phone }),
                    h(StateChip, { state }),
                    // Fix 3 (ruling 5): " · " between the state and its meta, as between the meta's own parts.
                    meta.length ? h("span", { className: "ps-wf-bar-sep", "aria-hidden": "true" }, "·") : null,
                    h("span", { className: "ps-wf-bar-text ps-wf-bar-meta", "data-wf-chrome": "meta", title: headerTitle || undefined }, ...meta)),
            phone && rerunsChip ? h("span", { className: "ps-wf-bar-meta", "data-field": "reruns" }, rerunsChip) : null,
            child?.spawnedBy ? h("button", { type: "button", className: "ps-mini-button", "data-field": "spawned-by",
                "data-session": child.spawnedBy.workflowId,
                onClick: () => controller.loadSession(child.spawnedBy.workflowId).catch(() => {}) },
                `Spawned by ${child.spawnedBy.stateId} #${child.spawnedBy.visit}`) : null,
            // Owner, 2026-11-06T13:43Z (F1): icons; a refused or waiting control explains why in its tooltip.
            h("span", { className: "ps-wf-bar-actions", "data-wf-chrome": "controls" },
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
                rerunnable ? h(RunAgainSplit, { key: sessionId, start: extraActions, visit: menuVisit, state: menuState, onRerun: openRerun,
                    action: menuFailure ? "run-again-rerun-failure" : "run-again-rerun",
                    label: menuVisit ? `Re-run from ${frame?.stateId ?? menuNode.id} · visit ${menuVisit.ordinal}…`
                        : menuFailure ? "Re-run from the failure…" : "Re-run from a node…" }) : extraActions)),
        // Failure first, in plain words; the error as it arrived is folded under it (coordinator 2026-11-06).
        failure ? h("div", { className: `ps-wf-failure${phone && failureOpen ? " is-open" : ""}` },
            // On a phone the line is a button (Enter and Space too) that shows all of it; the status still reads it whole.
            h("p", { className: "ps-wf-line is-error", role: "status" },
                phone ? h("button", { type: "button", className: "ps-wf-failure-toggle", "aria-expanded": failureOpen, title: failure.headline,
                    // Owner bug 5: the words are clamped in a span (a button's box never takes -webkit-box in Chromium).
                    onClick: () => setFailureOpen(open => !open) }, h("span", { className: "ps-wf-failure-toggle-text" }, failure.headline)) : failure.headline),
            h(WorkflowFailureDetails, { failure, runId, executionValues: view.executionValues ?? null,
                onReadWholeValue: executionId => { controller.loadWorkflowExecutionValue(sessionId, { runId, executionId }).catch(() => {}); } }),
            failureRerun ? h("button", { type: "button", className: "ps-mini-button ps-wf-rerun-button", "data-action": "rerun-from-failure",
                disabled: !failureRerun.enabled, title: failureRerun.title, onClick: () => openRerun(null, null) }, "Re-run from here…") : null,
            failureRerun && !failureRerun.enabled && failureRerun.title ? h("span", { className: "ps-wf-muted ps-wf-why", "data-field": "rerun-why" }, failureRerun.title) : null) : null,
        readError ? h("p", { className: "ps-wf-line is-error", role: "alert" }, `This Workflow could not be read: ${readError} `,
            h("button", { type: "button", className: "ps-mini-button", onClick: () => controller.ensureWorkflowReadModel(sessionId, { force: true }) }, "Retry")) : null,
        notice ? h(WorkflowRunCommandNotice, { controller, sessionId, notice }) : null,
        h(WorkflowStage, { side, panel: h(BottomPanel, { controller, panels: variables ? WORKFLOW_RUN_PANELS : WORKFLOW_RUN_PANELS.filter(id => id !== "variables"),
            panel, mobile, phone, side, back: sheetBack, onPanel: id => setTab({ runPanel: id }) },
            panel === "node" ? h(RunNodePanel, { controller, child: replayed ? { ...child, nodes } : child, selected, replayFrame: replayed ? frame : null,
                // Review R2: the run's failure only once the moment shown has its end (a replay before the end has none).
                failure: (replayed ?? projection)?.status?.terminalState ? failure : null,
                liveBranchIndex: branchIndex, onLiveBranch: index => setBranchPick({ key: branchKey, index }),
                visits, rerun: nodeRerun, onLog: () => { setLogScope("node"); setTab({ runPanel: "log" }); } }) : null,
            panel === "log" ? h(RunLogPanel, { controller, workflowSessionId: sessionId, events, runId,
                runs: Array.isArray(readModel?.runs) ? readModel.runs : null, selected, scope: logScope, onScope: setLogScope,
                instructionsReadable: workflowBaseInstructionsReadable(readModel), replay: logReplay, numberOf }) : null,
            panel === "variables" ? (variables ? h(WorkflowVariables, { controller, sessionId, model: variables }) : h("p", { className: "ps-wf-muted" }, "No variables."))
                : null) },
        h("div", { className: "ps-wf-main" },
            graph ? h(WorkflowGraph, { definition: graph, nodes, selected, select, scope: sessionId, viewport: view.graphView ?? null, onViewport: onGraphView,
                places: places ?? null, onPlaces, phone, onOutline, mode: workflowGraphMode(displayMode, side, Boolean(panel)), lit })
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
    if (kept.byId.size > WORKFLOW_TIMELINE_VISITS_KEPT) {
        const ms = item => { const at = Date.parse(item?.enteredAt ?? ""); return Number.isFinite(at) ? at : -Infinity; };
        const order = [...kept.byId.values()].sort((a, b) => ms(a) - ms(b));
        for (const item of order.slice(0, kept.byId.size - WORKFLOW_TIMELINE_VISITS_KEPT)) kept.byId.delete(item.id);
        changed = true;
    }
    return changed ? { runId, byId: kept.byId, list: [...kept.byId.values()] } : kept;
}

/** UXP-TL-04: the most older pages one Step back reads to find the visit before the oldest loaded. */
export const TIMELINE_OLDER_PAGES_MAX = 25;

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
 * Owner 2026-11-09T03:37Z (the timeline; FU-26's replay folded into it): under the graph of every run, Step back,
 * Play or Pause, Step on, a slider over the run's loaded visits whose right end is Live (the newest visit; the graph as it
 * is now, following new visits), the moment shown in words, Live (Latest once the run ended), and Load older visits while
 * older visits are not loaded. Step back from Live shows the visit before the newest; Step on from the visit before the
 * newest, or the slider at its right end, is Live again. Play steps on every REPLAY_STEP_MS in history and rejoins Live at
 * the right end; Live has nothing to play. With no visit yet every control is off ("No steps yet"). The Log's line for the
 * visit shown is marked, and a click on a visit's line shows it.
 */
export function ReplayBar({ frames, index, playing, ended = false, startMs = null, onGo, onPlay, onPause, onOlder = null, rerun = null }) {
    const id = `wf-replay-${React.useId().replace(/:/g, "")}`;
    const count = frames.length;
    const newest = count - 1;
    const live = index === null;
    const position = live ? Math.max(0, newest) : index;
    // UXP-TL-04: the slider's scale is time (timelineScale): each visit at its start, the right end the newest (Live).
    const scale = timelineScale(frames, startMs);
    const slide = value => onGo(timelineIndexAt(frames, value));
    const keys = event => {
        const to = { ArrowLeft: position - 1, ArrowDown: position - 1, ArrowRight: position + 1, ArrowUp: position + 1,
            PageDown: Math.max(0, position - 10), PageUp: position + 10, Home: 0, End: newest }[event.key];
        if (to === undefined || !count) return;
        event.preventDefault();
        onGo(Math.min(to, newest));
    };
    // Review 2026-11-28 (UX-A10): one name, Live, ended or not; Live shows the newest visit as "● Live 19:27:58 · signoff".
    const liveWord = "Live";
    // UX C2 (ruling 21): the Live control's one time says the reader's zone ("Live 23:21:47 PST · done").
    const liveWords = count ? `Live ${[workflowZoneTime(frames[newest].atMs), frames[newest].stateId].filter(Boolean).join(" · ")}` : "";
    const words = count === 0 ? "No steps yet"
        : live ? liveWords
            : `${workflowReplayLabel(frames[index])} · ${newest - index} newer`;
    const range = h("input", { id, type: "range", className: "ps-wf-replay-range", min: scale.min, max: scale.max, step: "any",
        value: count ? frames[position].atMs : scale.min, disabled: count === 0, "aria-valuetext": words,
        onChange: event => slide(Number(event.target.value)), onKeyDown: keys });
    // Phase 3 I7 (design §7.2): a re-run's reused and supplied visits as a hatched band to where the re-run starts, the
    // supplied visit marked in its accent; the band's words are its title (the Log and the Node panel say them too).
    const band = rerun?.band && count ? rerun.band : null;
    const at = value => `${Math.max(0, Math.min(100, scale.max > scale.min ? ((value - scale.min) / (scale.max - scale.min)) * 100 : 100))}%`;
    const track = band ? h("span", { className: "ps-wf-replay-track" },
        h("span", { className: "ps-wf-replay-band", "data-field": "rerun-band", title: band.label, "aria-hidden": "true",
            style: { width: at(frames[band.end].atMs) } }),
        band.suppliedIndex !== null ? h("span", { className: "ps-wf-replay-supplied", "data-field": "rerun-supplied-marker", title: "Supplied", "aria-hidden": "true",
            style: { left: at(frames[band.suppliedIndex].atMs) } }) : null,
        h("span", { className: "ps-wf-replay-start", "data-field": "rerun-start-marker", title: "Re-run starts", "aria-hidden": "true",
            style: { left: at(frames[band.end].atMs) } }),
        range) : range;
    const rerunButton = !live && rerun?.button ? rerun.button : null;
    // Owner bug 3 (build 4.2): the transport and the slider keep their place in Live and in history; what differs between
    // the two (the moment, Re-run from here…, Live) is in one slot whose width does not depend on its content.
    return h("div", { className: "ps-wf-replay", role: "group", "aria-label": "Timeline", "data-replaying": live ? "false" : "true",
        "data-mode": count === 0 ? "empty" : live ? "live" : "history" }, h("div", { className: "ps-wf-replay-row" },
        h(WorkflowToolButton, { label: "Step back", glyph: "step-back", "data-action": "replay-back", disabled: count < 2 || (position <= 0 && !onOlder),
            title: live ? "Show the visit before the newest" : "Show the visit before", onClick: () => onGo(position - 1) }),
        playing
            ? h(WorkflowToolButton, { label: "Pause", glyph: "pause", "data-action": "replay-pause", title: "Pause", onClick: onPause })
            : h(WorkflowToolButton, { label: "Play", glyph: "resume", "data-action": "replay-play", disabled: live,
                title: live ? TIMELINE_PLAY_LIVE_TITLE : `Show each visit in turn, then ${liveWord}`, onClick: onPlay }),
        h(WorkflowToolButton, { label: "Step on", glyph: "step-on", "data-action": "replay-on", disabled: live,
            title: !live && timelineVisitAt(frames, index + 1) === null ? `Back to ${liveWord}` : "Show the next visit", onClick: () => onGo(index + 1) }),
        h("label", { htmlFor: id, className: "ps-sr-only" }, "Timeline position"),
        track,
        h("span", { className: "ps-wf-replay-slot" },
        live && count > 0 ? null : h("span", { className: "ps-wf-replay-label", title: count === 0 ? undefined
            : [words, workflowTimeTitle(frames[index].atMs)].filter(Boolean).join("\n") }, words),
        band ? h("span", { className: "ps-sr-only", "data-field": "rerun-band-words" }, band.label) : null,
        rerunButton ? h("button", { type: "button", className: "ps-mini-button ps-wf-rerun-button", "data-action": "rerun-from-timeline",
            disabled: !rerunButton.enabled, title: rerunButton.title, onClick: rerunButton.open }, "Re-run from here…") : null,
        rerunButton && !rerunButton.enabled && rerunButton.title ? h("span", { className: "ps-wf-muted ps-wf-why", "data-field": "rerun-why" }, rerunButton.title) : null,
        // Live while the graph is live: pressed, and (UXFD-F15) off but still focusable, its title saying why.
        h("button", { type: "button", className: `ps-mini-button ps-wf-replay-live${live && count > 0 ? " is-on" : ""}${ended ? " is-ended" : ""}`, "data-action": "replay-live",
            "aria-label": liveWord, "aria-disabled": live ? "true" : undefined, "aria-pressed": live,
            title: live ? (count ? workflowTimeTitle(frames[newest].atMs) ?? "Showing live" : "Showing live") : `Back to ${liveWord}`,
            onClick: () => { if (!live) onGo(null); } },
        h("span", { className: "ps-wf-replay-dot", "aria-hidden": "true" }, "●"),
        live && count > 0 ? h("span", { className: "ps-wf-replay-label" }, liveWords) : liveWord),
        // On a phone the row stays one line: the button reads "Older" (its name is the same).
        onOlder ? h("button", { type: "button", className: "ps-mini-button", "data-action": "replay-older", "aria-label": "Load older visits", onClick: onOlder },
            h("span", { className: "ps-wf-replay-older-long" }, "Load older visits"), h("span", { className: "ps-wf-replay-older-short", "aria-hidden": "true" }, "Older"))
            : null)));
}

/**
 * "#7 of 7 ▾" (W3; owner, 2026-11-06T13:43Z, F2: the count is in this picker, not beside the definition): the definition's
 * Workflows, newest first, in one group that says how many ("7 Workflows"), each "#7 · Running · 05:38:01", then the list
 * of all of them. The closed picker is a face over the native select (the native list still opens, on a phone too); the
 * select keeps the name "Workflow" and its value. The newest Workflows' states and starts come from their read models
 * and events, read as the Workflows list reads them (the shown one by its own view).
 */
export function WorkflowNumberPicker({ controller, definition, chosen, onOpen, phone = false, onDefinition = null }) {
    const id = `wf-number-${React.useId().replace(/:/g, "")}`;
    const byId = useControllerSelector(controller, state => state.sessions.byId);
    const views = useControllerSelector(controller, state => state.ui.workflowViews);
    const histories = useControllerSelector(controller, state => state.history.bySessionId);
    const rows = [...definition.workflows].reverse();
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
        const times = workflowSessionClock(byId?.[row.sessionId] ?? null, view, histories?.get?.(row.sessionId)?.events);
        const savedRevision = workflowSavedDefinitionRevision(model)
            ?? (definition.definitionId && Number.isSafeInteger(row.revision) ? row.revision : null);
        const state = workflowStateOf(byId?.[row.sessionId], view, histories?.get?.(row.sessionId)?.events)?.label ?? null;
        const revision = savedRevision ?? live?.revision ?? null;
        // Fix 2, ruling 9: a phone's closed picker is "#1"; the open list names where a re-run started ("re-run from X").
        const origin = workflowRerunChip(model?.run?.rerunOf ?? null);
        return {
            words: workflowPickerOptionLabel({ number: row.number, version: workflowChildDefinitionFacts(view).version, state,
                started: times.started !== null ? runClock(times.started) : null,
                revision: phone ? revision : null, origin: phone ? origin : null }),
            // Fix 2, ruling 8: the full start (date, seconds, zone) is each option's tooltip and the face's.
            title: workflowPickerTitle({ number: row.number, state, revision, origin,
                started: times.started !== null ? runClockTitle(times.started) : null,
                took: times.took !== null ? workflowElapsedText(times.took) : null }),
        };
    };
    const labels = new Map(rows.map(row => [row.sessionId, label(row)]));
    // OF-S2-8 (owner, 2026-11-07T23:19Z): the picker says what it picks, "Workflow", in words beside it.
    return h(FacedPicker, { id, label: "Workflow", kind: "is-number", chrome: "run-picker", face: shown ? workflowPickerFace(shown.number) : "—", value: chosen,
        faceTitle: shown ? labels.get(shown.sessionId)?.title || null : null,
        onChange: event => (event.target.value === "__definition__" && onDefinition ? onDefinition()
            : onOpen(event.target.value === "__all__" ? null : event.target.value)) },
        h("optgroup", { label: workflowPickerGroupLabel(count) },
            rows.map(row => h("option", { key: row.sessionId, value: row.sessionId, title: labels.get(row.sessionId).title || undefined },
                labels.get(row.sessionId).words))),
        h("option", { value: "__all__" }, "All Workflows"),
        // UX C2 (#5): on a phone's one header row, the Definition view is in this picker.
        onDefinition ? h("option", { value: "__definition__" }, "Definition") : null);
}

/**
 * OF-S2-8 (owner, 2026-11-07T23:18Z): a picker with its name in words before it ("Definition", "Rev", "Workflow"; a real
 * label for it) and a short face: the face is drawn, the native select lies over it, transparent, and takes the clicks
 * and taps, so its open list (a phone's too) keeps each option's detail while the closed picker stays short.
 * `ariaLabel`: a fuller name when the words shown are short ("Rev": "Revision"); `faceTitle`: the face's tooltip.
 */
export function FacedPicker({ id, label, labelTitle = null, ariaLabel = null, kind = "", face, faceTitle = null, field = null, value, onChange, group = "",
    chrome = null, children }) {
    return h("span", { className: `ps-wf-picker-group${group ? ` ${group}` : ""}`, "data-wf-chrome": chrome ?? undefined },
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
    liveBranchIndex = null, onLiveBranch = null, failure = null }) {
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
    // Review of b44 (R1): the approval is the visit shown's. Only the current visit's can be answered; an older one reads its
    // question and its answer or status, with no Reason or buttons.
    const liveBranch = workflowBranchChoice(selected.branches, liveBranchIndex);
    const displayed = !replayFrame ? workflowNodeDetailsVisit(selected, { runId, selection: view.selectedExecution ?? null, branch: liveBranch }) : null;
    const shownApproval = displayed ? workflowApprovalView(child.workflowModel ?? child.readModel, displayed) : null;
    const historical = Boolean(shownApproval) && !liveBranch && displayed.id !== selected.current?.id;
    const approval = historical ? { ...shownApproval, mayAnswer: false, readOnly: true } : shownApproval;
    // Ruling 2 (owner 2026-11-29): live, ‹ › choose the visit shown (the selected execution, as the TUI's [ ] do), never the
    // timeline. At the end of the head row, which no visit changes, so they never move under the pointer.
    const shownVisit = !replayFrame && !liveBranch ? displayed : null;
    const steps = shownVisit ? workflowVisitSteps(selected, runId, shownVisit.id) : null;
    const step = (label, action, glyph, to) => h("button", { type: "button", className: "ps-mini-button", "data-action": action, "aria-label": label, title: label,
        disabled: to === undefined, onClick: () => controller.selectWorkflowExecution(sessionId, to) }, glyph);
    return h("section", { className: "ps-wf-node", "aria-label": "Node details" },
        h("div", { style: { display: "flex", alignItems: "flex-start", gap: 4 } },
            h("p", { className: "ps-wf-node-head", style: { flex: "1 1 auto", minWidth: 0 } }, h("strong", null, selected.id), ` · ${selected.label}`),
            steps ? h("span", { "data-field": "visit-nav", style: { display: "flex", gap: 4, flex: "none" } },
                step("Older visit", "older-visit", "‹", steps.older), step("Newer visit", "newer-visit", "›", steps.newer)) : null),
        approval ? h(WorkflowApprovalDetails, { key: displayed?.id ?? selected.id, controller, sessionId, approval }) : null,
        h(WorkflowNodeSummary, {
            selected, nodes: child.nodes, runId, sessionName,
            // The approval says its own status, due time or answer (UX-A1, review R5), once.
            hideNow: Boolean(approval),
            mayAnswer: approval?.mayAnswer === true,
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
            failure,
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
    const [needReason, setNeedReason] = React.useState(false);
    const [sent, setSent] = React.useState(null);
    const [contextOpen, setContextOpen] = React.useState(false);
    const reasonRef = React.useRef(null);
    React.useEffect(() => { setReason(""); setMessage(null); setNeedReason(false); setSent(null); }, [approval?.approvalId, approval?.contextSha256]);
    if (!approval) return null;
    const pending = approval.status === "pending";
    const canAnswer = pending && approval.mayAnswer === true && !sent && approval.readOnly !== true;
    const answer = async decision => {
        if (busy || !canAnswer) return;
        // Review R1: a reject without its reason moves focus to the reason.
        if (decision === "rejected" && !reason.trim()) { setNeedReason(true); reasonRef.current?.focus(); return; }
        setNeedReason(false);
        setBusy(true);
        const result = await controller.sendWorkflowRunCommand(sessionId, { operation: "approval_respond", runId: approval.runId,
            approvalId: approval.approvalId, contextSha256: approval.contextSha256, decision, reason: reason || null });
        setBusy(false);
        // Review R5: an accepted answer is the answered line, not a second "Answer accepted". Until the read catches up, the
        // line is the masked receipt's (who and when), worded as the read will word it.
        if (result?.ok) { setSent({ decision, receipt: result.receipt ?? null }); setMessage(null); return; }
        setMessage(result?.reason === "unconfirmed" ? "Answer not confirmed. Retry the same answer to recover its receipt."
            : result?.error?.message ?? "No answer was accepted.");
    };
    // Review R1, R5: pending, it reads the question, one due line, a labelled optional Reason, then Approve and Reject, which
    // stay in view while the Node panel scrolls; the context once, closed. Answered, it is one line.
    const answered = workflowApprovalAnswered(sent && pending ? { status: sent.decision, decision: sent.receipt } : approval);
    const context = JSON.stringify(approval.context ?? null, null, 2);
    const digest = workflowApprovalDigest(approval.context);
    const due = pending && approval.deadlineAt ? workflowApprovalWaiting(approval.deadlineAt, { mayAnswer: canAnswer }) : null;
    return h(React.Fragment, null,
        h("section", { className: "ps-wf-approval", "aria-label": "Owner approval", "data-status": approval.status },
            answered ? h("p", { className: "ps-wf-approval-answered", "data-field": "approval-answered", title: answered.title ?? undefined },
                h("strong", null, answered.verdict),
                answered.rest ? ` ${answered.rest}` : null,
                answered.reason ? h("span", { className: "ps-wf-muted" }, ` · ${answered.reason}`) : null) : null,
            h("p", { className: "ps-wf-approval-question", "data-field": "approval-question", style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } },
                approval.question),
            // UX C2 (ruling 1): the verdict line is the strongest text after the title, never muted.
            due && !sent ? h("p", { className: "ps-wf-status-line", "data-field": "approval-due", title: workflowTimeTitle(approval.deadlineAt) ?? undefined }, due) : null,
            canAnswer ? h("label", { className: "ps-wf-approval-reason" }, h("span", null, "Reason (optional)"),
                h("input", { ref: reasonRef, className: "ps-workflow-input", type: "text", value: reason, maxLength: 2_000, placeholder: "Required to reject", "data-field": "approval-reason",
                    "aria-invalid": needReason || undefined, "aria-describedby": needReason ? `ps-wf-approval-need-${approval.approvalId}` : undefined,
                    style: { fontSize: "16px", minHeight: 44 }, onChange: event => { setReason(event.target.value); if (event.target.value.trim()) setNeedReason(false); } })) : null,
            needReason && canAnswer ? h("p", { id: `ps-wf-approval-need-${approval.approvalId}`, className: "ps-wf-why", role: "alert" }, "A reject needs a reason.") : null,
            !approval.mayAnswer && pending && approval.readOnly !== true ? h("p", { className: "ps-wf-muted" }, approval.answerReason) : null),
        // A direct child of the Node panel's section, so it sticks for the whole panel, not just for this block.
        canAnswer ? h("div", { className: "ps-wf-approval-bar", "data-field": "approval-bar", role: "group", "aria-label": "Answer" },
            ["approved", "rejected"].map(decision => h("button", {
                key: decision, type: "button", className: `ps-mini-button ps-wf-approval-answer is-${decision}`, "data-action": `approval-${decision}`,
                title: decision === "approved" ? "This answer applies only to this proposal. It grants no permission for later Azure, Git or Azure DevOps actions."
                    : "Enter a reason to reject.",
                "aria-disabled": busy || undefined, onClick: () => answer(decision),
            }, decision === "approved" ? "Approve" : "Reject"))) : null,
        h("details", { className: "ps-wf-approval-context", "data-field": "approval-context", onToggle: event => setContextOpen(event.currentTarget.open) },
            h("summary", null, h("span", null, `Context ${contextOpen ? "▾" : "▸"}`), digest ? h("span", { className: "ps-wf-io-digest" }, digest) : null),
            h("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, context)),
        message ? h("p", { role: "status", className: "ps-wf-why" }, message) : null);
}

/** A proposal's context in one line: its first keys and short values ("change: Read this full context · secretless: …"). */
export function workflowApprovalDigest(context) {
    if (context === null || context === undefined) return null;
    // UX C2 (ruling 11): "key: value · key: value", never raw JSON: a JSON text is read as its value, and a nested object or
    // list is named by its shape ("{…}", "[3 items]"); the whole JSON shows when the Context opens.
    if (typeof context === "string" && /^\s*[{[]/.test(context)) {
        try { return workflowApprovalDigest(JSON.parse(context)); } catch { /* not whole JSON: shown as text */ }
    }
    if (typeof context !== "object") return String(context).slice(0, 80);
    if (Array.isArray(context)) return `${context.length} ${context.length === 1 ? "item" : "items"}`;
    const parts = Object.entries(context).slice(0, 3).map(([key, value]) => {
        const shown = typeof value === "string" ? value : Array.isArray(value) ? `[${value.length} ${value.length === 1 ? "item" : "items"}]`
            : value !== null && typeof value === "object" ? "{…}" : JSON.stringify(value);
        return `${key}: ${shown.length > 32 ? `${shown.slice(0, 31)}…` : shown}`;
    });
    const line = parts.join(" · ");
    return line.length > 90 ? `${line.slice(0, 89)}…` : line;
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
/** Review 2026-11-28 (UX-A11): "● x started" is plain text; only the node name `x` is the link. */
const LOG_VISIT = /^(● )(\S+)( started.*)$/u;
const logVisitNode = text => LOG_VISIT.exec(text)?.[2] ?? null;
function logVisitLine(text, link) {
    const parts = LOG_VISIT.exec(text);
    return parts ? h("span", null, parts[1], link, parts[3]) : link;
}

export function WorkflowLog({ events, runId, runs = null, replay = null, numberOf = null }) {
    const all = React.useMemo(() => workflowActivity(workflowLogEvents(events, { runId, runs }), { runId: null, limit: Infinity }), [events, runId, runs]);
    const listRef = React.useRef(null);
    // Stage 2.4 (FU-26): the replay's visit is the marked line, kept in view as the replay moves. Review S2UI-F7: the Log
    // lists the lines around that visit when its line is older than the newest ones.
    const current = replay?.current ?? null;
    const shown = React.useMemo(() => workflowLogWindow(all, current), [all, current]);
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
    // UX C2 (ruling 21; fix 1 E): the Log's times are the reader's; the zone is said once, in its caption, when every row
    // shown shares it; across a DST change each row says its own.
    const { caption: zone, zoneOf } = workflowTitledRowsZone(items);
    const timeOf = row => [row.at, zoneOf(row)].filter(Boolean).join(" ");
    return h(React.Fragment, null, note, zone ? h("p", { className: "ps-wf-log-zone", "data-field": "log-zone" }, `Times ${zone}`) : null,
        h("ol", { className: "ps-wf-log", "aria-label": zone ? `Workflow log, times ${zone}` : "Workflow log", ref: listRef },
        items.map((row, index) => {
            if (row.fold === "reused") {
                return h("li", { key: `reused-${row.seq ?? index}`, className: "ps-wf-log-fold", "data-log": "reused" },
                    h("details", null,
                        h("summary", null, row.at ? h("time", { title: row.atTitle ?? undefined }, timeOf(row)) : null, h("span", null, row.what)),
                        h("ol", { className: "ps-wf-log" }, row.rows.map((item, at) => h("li", { key: item.seq ?? at }, h("span", null, item.what))))));
            }
            const id = visit(row);
            const isCurrent = id !== null && id === current;
            const text = `${row.what}${row.who ? ` · ${row.who}` : ""}`;
            return h("li", { key: row.seq ?? index, "data-level": row.level, className: isCurrent ? "is-current" : undefined,
                "aria-current": isCurrent ? "step" : undefined, title: row.title ?? undefined },
                row.at ? h("time", { title: row.atTitle ?? undefined }, timeOf(row)) : null,
                id !== null ? logVisitLine(text, h("button", { type: "button", className: "ps-link-button", "data-action": "replay-visit", "data-visit": id,
                    "aria-label": text, title: "Show the graph as it was when this began", onClick: () => replay.onVisit(id) }, logVisitNode(text) ?? text))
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
                "aria-disabled": busy || undefined, onClick: send }, busy ? (choice === "cancel" ? "Cancelling…" : "Stopping…") : choice === "cancel" ? "Cancel now" : "Stop after current nodes"),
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
    // Review 2026-11-28 (UX-A8): a yes/no field's box sits beside its label, not centred under it.
    if (property.type === "boolean" && !Array.isArray(property.enum)) return h("div", { className: "ps-wf-field" }, h("label", { htmlFor: id, className: "ps-wf-check" }, control, head));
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
            onAsk ? h("span", { key: "note", className: "ps-wf-muted" }, `The session starts ${name} #${number} from the same definition.`) : null,
        ] },
        // Review UX-A8: one short line, "Rev 1 · inputs from #1" ("· not valid" only when it is not).
        h("p", { className: "ps-wf-muted ps-wf-dialog-sub", "data-field": "start-meta" },
            `Rev ${revision ?? "—"}${publication.valid ? "" : " · not valid"}`,
            repeated && shape !== "none" ? h("span", { "data-field": "from-source" },
                ` · inputs from ${source?.number ? `#${source.number}` : "the Workflow it repeats"}`) : null),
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
                        canOverrideDecisions && entry.available ? h("span", null, `${entry.id} · `) : null,
                        canOverrideDecisions && entry.available
                            ? h("select", { className: "ps-workflow-input", value: decisionOverrides[entry.id] ?? "",
                                "aria-label": `Decision model for ${entry.id}`,
                                onChange: event => chooseDecisionOverride(entry.id, event.target.value) },
                            // Ruling 10: the options read like the row ("ps-decision-1-1 · pinned"); their values stay qualified.
                            h("option", { value: "", title: entry.defaultModel ?? entry.model ?? undefined },
                                `${workflowDecisionModelName(entry.defaultModel ?? entry.model) ?? "—"} · default`),
                            entry.choices.map(model => h("option", { key: model, value: model, title: model },
                                `${workflowDecisionModelName(model)} · pinned`)))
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
