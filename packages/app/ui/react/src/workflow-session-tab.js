import React from "react";
import { useControllerSelector } from "./use-controller-state.js";
import {
    workflowParentWorking, projectWorkflow,
} from "../../core/src/workflow-view.js";
import { workflowDraftMarks, workflowRunInputs } from "../../core/src/workflow-commands.js";
import {
    workflowChildModel, workflowElapsedText, workflowFailure, workflowRunTimes, workflowStateOf, workflowTabButtonTip,
    WORKFLOW_DEFINITION_PANELS, workflowPanelIsSide, workflowTabScreenOf,
} from "../../core/src/workflow-owner.js";
import {
    sessionDefinitionDefault, sessionDefinitionOfWorkflow, sessionDefinitionOptionLabel, sessionLatestWorkflow, sessionDefinitionReadKey, sessionNextWorkflowNumber, sessionReadAccess,
    sessionCopiedFromWords, sessionDefinitionChangeControls, sessionDefinitionChoice, sessionDeleteWords, sessionEditorAfterSave, sessionLastTestWords, sessionPackageDefinitionWords, sessionRevisionCompare, sessionRevisionOptionLabel, sessionRevisionReadModel, sessionShownRevision, sessionStartControl,
    sessionRevisionFace, sessionRevisionInfoWords,
} from "../../core/src/workflow-session-definitions.js";
import { CompareView, WorkflowDiagnostics, WorkflowNoGraph, WorkflowYamlBox } from "./workflow-panels.js";
import { WorkflowGraph } from "./workflow-graph.js";
import { workflowLifecycleAtOf } from "../../core/src/workflow-lifecycle.js";
import { workflowRerunNumbers } from "../../core/src/workflow-rerun.js";
import { WorkflowToolButton } from "./workflow-tool-button.js";
import { PHONE_MEDIA_QUERY, useMediaQuery } from "./use-media-query.js";
import { WORKFLOW_RUN_STATE_WORDS, workflowModelFromKey, workflowRefusalText, workflowSessionModelKey, workflowStartModels } from "../../core/src/workflow-words.js";
import {
    BottomPanel, DecisionAvailabilityNotice, Dialog, FacedPicker, LIST_READ_LIMIT, NodeFacts, PanesButton, StartDialog, StateChip, WorkflowNumberPicker, WorkflowRunView,
    WorkflowStage, WorkflowViewSwitch, revisionLine, shownTime, shownTimeTitle, useWorkflowTabShown, workflowGraphMode,
} from "./workflow-tab.js";

const h = React.createElement;
const EMPTY = Object.freeze({});
const EMPTY_EVENTS = Object.freeze([]);

/**
 * Review 21:15Z: a refused save, copy, update or delete begins with what was not done ("Revision not saved: …", "Copy
 * refused: …"). An answer that never came says so in its own words: it may have happened, so it is not called refused.
 */
const sessionRefusal = (label, result, fallback) => (result?.phase === "unconfirmed" && result?.message
    ? result.message : workflowRefusalText(label, result?.message, fallback));

/**
 * Workflow Simplified stage 2.1b: the Workflow tab on a session's own Workflow Definitions (spec "definitions" R1, R4–R6;
 * "editing" E2-1..E2-8; the coordinator's 2.1 readings Q1–Q10). A definition belongs to the session and has revisions 1, 2,
 * 3; each Workflow runs the revision it started with (R1). The header picks a definition (one option each; the stage 1
 * version picker is gone: revisions, not versions, order the history); the Definition view picks a revision and shows its
 * graph, its YAML (editable, with Save, for the session's owner or an admin when the deployment takes a person's commands),
 * Compare (any two revisions) and Start…; Delete… asks first. The Workflows view lists its Workflows, each with the revision
 * it runs, and a Workflow's own view adds Run again… (the same revision). Every save, start and delete is the server's
 * decision, in its words. Stage 2.3 (E2-7, P5, P6): a package's definition says "From <package> <version> · locked", its
 * YAML is read-only, Make a copy makes an editable one, and a newer package version is offered for the next Workflow.
 */
export function SessionWorkflowTab({ controller, mobile = false, modeButtons = null, displayMode = "normal", context, definitions, listError = null }) {
    const phone = useMediaQuery(PHONE_MEDIA_QUERY) && mobile;
    const ownerId = context.ownerId;
    const shownId = context.workflowId;
    // F4 (stage 1): this tab records what it showed; the Workflow button's dot clears. OF-S2-4 (C): every lifecycle change counts.
    const attentionAt = useControllerSelector(controller, state => workflowLifecycleAtOf(state, ownerId));
    React.useEffect(() => {
        // OF-S2-4d: shown once is a receipt even before any lifecycle change (1 ms: older than every change).
        if (ownerId) controller.dispatch({ type: "canvas/viewed", sessionId: ownerId, workflowAt: Math.max(attentionAt, 1) });
    }, [controller, ownerId, attentionAt]);
    const byId = useControllerSelector(controller, state => state.sessions.byId);
    const views = useControllerSelector(controller, state => state.ui.workflowViews);
    const tabs = useControllerSelector(controller, state => state.ui.workflowTabs);
    const goneIds = useControllerSelector(controller, state => state.sessions.goneIds);
    const key = ownerId ?? shownId;
    const tab = (key && tabs?.[key]) || EMPTY;
    const setTab = React.useCallback(patch => {
        if (key) controller.dispatch({ type: "ui/workflowTab", ownerId: key, patch });
    }, [controller, key]);
    const found = sessionDefinitionOfWorkflow(definitions, shownId);
    // A Workflow shown is its definition's; else the definition chosen here; else the one saved most recently.
    const definition = found?.definition ?? definitions.find(item => item.definitionId === tab.sessionDefinitionId) ?? sessionDefinitionDefault(definitions);
    const workflow = found?.workflow ?? null;
    // Owner, 2026-11-30T03:17Z: "list" is the Workflows icon (the list, the Workflow shown kept); "workflows" (a Workflow
    // row chosen, the Run icon) shows the Workflow when there is one, else the list.
    // Review ux-tester-fixes round 3 (B): the one rule for what the tab shows (workflowTabScreenOf), also for Back and Forward.
    const shownScreen = workflowTabScreenOf({ tabView: tab.view ?? null, runId: workflow?.sessionId ?? null });
    const listed = shownScreen.listed;
    const view = shownScreen.view;
    const runShown = shownScreen.screen === "run";
    // The Definition view shows the revision chosen ("newest" follows the newest); with none chosen, the revision of the
    // Workflow shown (stage 1 UI4-F2: the view describes the Workflow selected), else the newest.
    const revision = definition ? sessionShownRevision(definition, tab.sessionRevision === "newest" ? definition.currentRevision
        : Number.isSafeInteger(tab.sessionRevision) ? tab.sessionRevision : found?.workflow?.revision ?? found?.draft?.revision ?? null) : null;
    useWorkflowTabShown(controller, key, { screen: shownScreen.screen, runId: shownScreen.runId, definitionId: definition?.definitionId ?? null,
        revision: Number.isSafeInteger(revision) ? revision : null, field: "sessionDefinitionId" });
    const openWorkflow = React.useCallback(id => {
        // Review header-two-rows F2: a Workflow known gone (deleted) is never stored, nor put over the one remembered.
        if (id && goneIds?.includes?.(id)) return;
        setTab({ view: "workflows", workflowId: id ?? null, sessionRevision: null });
        // Opening one selects its row (W2); one whose row is not loaded yet (just started) is shown once it is.
        const target = id && byId?.[id] ? id : ownerId;
        if (target) controller.dispatch({ type: "sessions/selected", sessionId: target });
    }, [controller, setTab, ownerId, byId, goneIds]);
    // Review S2UI-F3: the picker's choice and Make a copy's new definition take the same move (sessionDefinitionChoice).
    const chooseDefinition = React.useCallback((definitionId, view = null) => {
        const choice = sessionDefinitionChoice(definitionId, { workflowShown: Boolean(shownId), view });
        setTab(choice.patch);
        if (choice.selectOwner && ownerId) controller.dispatch({ type: "sessions/selected", sessionId: ownerId });
    }, [controller, setTab, shownId, ownerId]);
    const shownState = workflow ? workflowStateOf(byId?.[workflow.sessionId], views?.[workflow.sessionId] ?? null) : null;
    React.useEffect(() => {
        if (runShown && shownState?.key === "failed") controller.dispatch({ type: "ui/workflowSeen", sessionId: workflow.sessionId });
    }, [controller, workflow?.sessionId, runShown, shownState?.key]);
    const listLine = listError ? h("p", { className: "ps-wf-line is-error", role: "alert", "data-session-definitions": "error" },
        `The definitions could not be read again: ${listError} `,
        h("button", { type: "button", className: "ps-mini-button", onClick: () => controller.ensureSessionWorkflowDefinitions(ownerId, { force: true }) }, "Retry"))
        : null;
    if (!definition) {
        return h("section", { className: "ps-wf-tab is-empty", "aria-label": "Workflow", "data-session-definitions": "true" },
            modeButtons ? h("header", { className: "ps-wf-tab-head" }, h("span", { className: "ps-wf-tab-modes" }, modeButtons)) : null,
            listLine,
            h("div", { className: "ps-wf-empty" },
                h("p", { className: "ps-wf-empty-title" }, "No definitions yet."),
                h("p", null, "Ask the session to create one.")));
    }
    const ownerSession = ownerId ? byId?.[ownerId] ?? null : null;
    // UX2R-F1: the tab opened on the Definition view by itself (no view chosen, no Workflow shown) after a Workflow ran: its
    // newest Workflow and its state, one click away.
    const latest = view === "definition" && !tab.view && !workflow ? sessionLatestWorkflow(definition, byId, views) : null;
    // Owner, 2026-11-30T03:17Z (on the phone's compact header of 2026-11-29): two rows in every view and layout. Row one
    // is the tab's, the same element in every view (a picker or an icon keeps the focus when the view changes): the
    // Definition picker; on a phone in a Workflow, the Workflow picker ("#2/2"); the view icons; the modes. Row two is the
    // view's own: a Workflow's picker (not on a phone), state, "Rev 3 · time · elapsed" and actions; the Definition view's
    // Rev picker, YAML, Compare, Start… and Delete…; on a phone, Panes. A phone's list has its Start… in row one (no row
    // for one button). The words "Definition", "Rev", "Workflow" stay as the pickers' names.
    const compact = phone;
    const listStart = compact && view === "workflows" && !runShown && definition.workflows.length > 0
        && !definition.deleted && Number.isSafeInteger(definition.newestValidRevision);
    const onListStart = () => setTab({ view: "definition", sessionRevision: definition.newestValidRevision ?? null, definitionStart: true });
    const modes = modeButtons ? h("span", { className: "ps-wf-tab-modes" }, modeButtons) : null;
    // Review header-two-rows F2: the Run icon's Workflow is the one shown (also while the list is), else the one opened
    // last, while this definition still lists it; never one known gone (deleted) or one of another definition. A row the
    // catalog has not loaded yet (just started) says its listed state.
    const rememberedId = workflow?.sessionId ?? (typeof tab.workflowId === "string" ? tab.workflowId : null);
    const runTarget = rememberedId && !goneIds?.includes?.(rememberedId)
        ? definition.workflows.find(item => item.sessionId === rememberedId) ?? null : null;
    const runSwitch = runTarget ? { number: runTarget.number, state: byId?.[runTarget.sessionId]
        ? workflowStateOf(byId[runTarget.sessionId], views?.[runTarget.sessionId] ?? null) : listedState(runTarget.runStatus) } : null;
    // The Workflows icon and the Workflow picker's "All Workflows": the list of this definition's Workflows, the session's,
    // as "Back to Workflows" was (W2): its row is selected; Run remembers the Workflow shown.
    const showList = () => {
        setTab({ view: "list", sessionDefinitionId: definition.definitionId, ...(workflow ? { workflowId: workflow.sessionId } : {}) });
        if (workflow && ownerId) controller.dispatch({ type: "sessions/selected", sessionId: ownerId });
    };
    // Owner, 2026-11-30T03:17Z: row one is the Definition picker, the view icons (Definition | Workflows | Run) and the
    // modes; the Definition view's Rev picker, YAML, Compare, Start… and Delete… are its second row. Review header-two-rows
    // F1: the icons and the modes keep their place at the row's end in every view; what a view adds (a phone list's
    // Start…) is to their left.
    const rest = h("span", { className: "ps-wf-head-rest" },
        listStart ? h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start", tipAbove: true,
            title: `start Workflow #${sessionNextWorkflowNumber(definition)} from revision ${definition.newestValidRevision}`, onClick: onListStart }) : null,
        // Review F3: Run opens the Workflow as its row in the list does (its row selected, a view of its own in Back).
        h(WorkflowViewSwitch, { view, runShown, run: runSwitch, onDefinition: () => setTab({ view: "definition" }), onList: showList,
            onRun: () => (runTarget ? openWorkflow(runTarget.sessionId) : null) }));
    return h("section", { className: `ps-wf-tab${mobile ? " is-mobile" : ""}${phone ? " is-phone" : ""}${compact ? " is-compact" : ""}`, "aria-label": "Workflow",
        "data-view": view, "data-definition": definition.name, "data-definition-id": definition.definitionId, "data-revision": revision ?? undefined,
        "data-session-definitions": "true" },
        h("header", { className: `ps-wf-tab-head is-pickers${compact ? " is-compact" : ""}` },
            h(SessionDefinitionPicker, { definitions, chosen: definition, onChoose: chooseDefinition, compact }),
            compact && runShown ? h(WorkflowNumberPicker, { controller, definition, chosen: workflow.sessionId, onOpen: openWorkflow, onAll: showList, phone, compact: true }) : null,
            // Review header-two-rows R3-4: a phone's Definition view has its Rev picker in row one, where a Workflow has its
            // picker ("#2/2"), so row two keeps every action at 44 px.
            compact && view === "definition" ? h(SessionRevisionPicker, { definition, revision,
                onChoose: number => setTab({ sessionRevision: number === definition.currentRevision ? "newest" : number }) }) : null,
            rest,
            modes),
        listLine,
        view === "definition"
            ? h(SessionDefinitionView, { key: definition.definitionId, controller, ownerId, definition, revision, tab, setTab, mobile, phone, displayMode,
                ownerTitle: ownerSession?.title ?? null, ownerWorking: ownerSession ? workflowParentWorking(ownerSession) : false,
                latest, onOpenLatest: openWorkflow,
                onStarted: openWorkflow, onDeleted: () => setTab({ sessionDefinitionId: null, sessionRevision: null, definitionPanel: null }),
                onChooseDefinition: chooseDefinition, compact })
            : runShown
                ? h(SessionRunView, { key: workflow.sessionId, controller, ownerId, definition, workflow, tab, setTab, mobile, phone, displayMode,
                    onOpen: openWorkflow, onList: showList, nodeStateId: context.nodeStateId, compact })
                : h(SessionWorkflowList, { controller, definition, byId, views, onOpen: openWorkflow, onStart: onListStart, compact,
                    onShowRevision: number => setTab({ view: "definition", sessionRevision: number }) }));
}

/**
 * The session's definitions, one option each (by name; a package's says "locked", a deleted one that still has Workflows
 * says so). OF-S2-8 (owner, 2026-11-07T23:15Z, 23:18Z): labelled "Definition"; closed, it shows the name alone; no "ask
 * the session" option (the empty tab says to ask the session).
 */
function SessionDefinitionPicker({ definitions, chosen, onChoose, compact = false }) {
    const id = `wf-session-def-${React.useId().replace(/:/g, "")}`;
    // The phone's compact header hides the word "Definition" from sight; its tooltip says it.
    return h(FacedPicker, { id, label: "Definition", kind: "is-definition", group: "is-definition", face: chosen.name,
        faceTitle: compact ? `Definition — ${sessionDefinitionOptionLabel(chosen)}` : sessionDefinitionOptionLabel(chosen),
        value: chosen.definitionId, onChange: event => onChoose(event.target.value) },
        definitions.map(item => h("option", { key: item.definitionId, value: item.definitionId }, sessionDefinitionOptionLabel(item))));
}

/** One revision of a definition as read (useSessionRevisionRead): asks for it when it is not read, and once more after a failure on Retry. */
function useSessionRevisionRead(controller, ownerId, definitionId, revision, role = "main") {
    const key = Number.isSafeInteger(revision) ? sessionDefinitionReadKey(definitionId, revision) : null;
    const read = useControllerSelector(controller, state => (key ? state.ui.sessionDefinitionReads?.[ownerId]?.[key] ?? null : null));
    // Review S2UI-F2: the read on screen is kept in the cache, and read again should it go anyway.
    React.useEffect(() => {
        if (ownerId) controller.dispatch({ type: "ui/sessionDefinitionShown", ownerId, role, key });
        return () => { if (ownerId) controller.dispatch({ type: "ui/sessionDefinitionShown", ownerId, role, key: null }); };
    }, [controller, ownerId, role, key]);
    const missing = !read;
    React.useEffect(() => {
        if (key && missing) controller.readSessionWorkflowRevision?.(ownerId, definitionId, revision)?.catch?.(() => {});
    }, [controller, ownerId, key, missing]);
    const retry = React.useCallback(() => controller.readSessionWorkflowRevision?.(ownerId, definitionId, revision, { force: true })?.catch?.(() => {}),
        [controller, ownerId, definitionId, revision]);
    return { read, retry };
}

/**
 * The Definition view's YAML, Compare and Start… for the revision shown (`read`): in the header row on a desktop, in the
 * phone's second header row (with Delete… as `children`).
 */
function DefinitionActions({ definition, revision, read, yamlAccess, decisionBlocked, tab, setTab, children = null }) {
    const start = startControlOf(definition, revision, read);
    const yaml = yamlAccess && tab.sessionYaml === true;
    const compare = tab.definitionPanel === "revisions";
    return h("span", { className: "ps-wf-head-actions" },
        h(WorkflowToolButton, { label: "YAML", glyph: "yaml", disabled: !yamlAccess,
            title: yamlAccess ? workflowTabButtonTip("yaml") : "Only this session's owner or an admin can read the YAML.",
            "aria-pressed": yaml, tipAbove: true,
            onClick: () => setTab({ sessionYaml: !yaml }) }),
        h(WorkflowToolButton, { label: "Compare", glyph: "compare", title: "compare any two revisions side by side", "aria-pressed": compare,
            tipAbove: true, onClick: () => setTab(compare ? { definitionPanel: null } : { definitionPanel: "revisions", definitionPanelLast: "revisions" }) }),
        // Start… asks the Definition view to open the Start form (as Start… in the Workflows view does).
        h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start",
            disabled: !start.enabled || decisionBlocked, tipAbove: true,
            title: decisionBlocked ? "Decision nodes are unavailable for this definition"
                : start.enabled ? `start Workflow #${sessionNextWorkflowNumber(definition)} from revision ${revision}` : start.title,
            onClick: () => setTab({ definitionStart: true }) }),
        children);
}

/** Start for the revision shown, once its read says who may: { enabled, revision, title }. */
function startControlOf(definition, revision, read) {
    if (!Number.isSafeInteger(revision)) return { enabled: false, revision: null, title: "Nothing to start yet." };
    if (read?.phase !== "ready") return { enabled: false, revision, title: `Reading revision ${revision}…` };
    const control = sessionStartControl(definition, revision, sessionReadAccess(read.value));
    const other = definition.newestValidRevision;
    if (!control.enabled && Number.isSafeInteger(other) && other !== revision && /has errors/.test(control.title ?? "")) {
        return { ...control, title: `${control.title} Revision ${other} can: choose it in the revision list.` };
    }
    return control;
}

/** The Definition view of a session's definition: the revision picker, its graph or YAML, Compare, Start… and Delete…. */
function SessionDefinitionView({ controller, ownerId, definition, revision, tab, setTab, mobile, phone = false, displayMode = "normal", ownerTitle = null, ownerWorking = false,
    latest = null, onOpenLatest = null, onStarted, onDeleted, onChooseDefinition = null, compact = false }) {
    const { read, retry } = useSessionRevisionRead(controller, ownerId, definition.definitionId, revision);
    const value = read?.value ?? null;
    const model = React.useMemo(() => sessionRevisionReadModel(definition, value), [definition.definitionId, definition.name, value]);
    const projection = React.useMemo(() => (model
        ? projectWorkflow({ definition: null, readModel: null, workflowModel: model, selectedRunId: null, events: EMPTY_EVENTS }) : null), [model]);
    const graph = projection?.definition ?? null;
    const nodes = projection?.nodes ?? [];
    const [selectedId, setSelectedId] = React.useState(null);
    const [graphView, setGraphView] = React.useState(null);
    const selected = nodes.find(node => node.id === selectedId) || nodes.find(node => node.id === graph?.initial) || nodes[0] || null;
    const placesKey = `session:${definition.definitionId}`;
    const places = useControllerSelector(controller, state => state.ui?.workflowLayouts?.[placesKey]?.steps ?? null);
    const onPlaces = React.useCallback(steps => controller.dispatch({ type: "ui/workflowLayout", key: placesKey, steps, at: Date.now() }),
        [controller, placesKey]);
    const access = sessionReadAccess(value);
    // Who may change the session's definitions is the session's, not a revision's: the last read that said so stands while
    // another revision is read (the editor stays open through a save and its refusal).
    const knownAccess = React.useRef({ ownerId: null, access: null });
    if (knownAccess.current.ownerId !== ownerId) knownAccess.current = { ownerId, access: null };
    if (read?.phase === "ready") knownAccess.current = { ownerId, access };
    const changeAccess = read?.phase === "ready" ? access : knownAccess.current.access;
    const yamlAccess = read?.phase !== "failed" && Boolean(changeAccess && changeAccess.yaml !== null);
    const start = startControlOf(definition, revision, read);
    const mode = yamlAccess && tab.sessionYaml === true ? "yaml" : "graph";
    const [starting, setStarting] = React.useState(false);
    const sessionModelKey = useControllerSelector(controller, state => workflowSessionModelKey(state.sessions.byId, ownerId));
    const sessionModel = React.useMemo(() => workflowModelFromKey(sessionModelKey), [sessionModelKey]);
    const decision = useControllerSelector(controller, state => state.ui.workflowDecision);
    const startModels = workflowStartModels(model?.graph?.states, { sessionModel, decision });
    const decisionBlocked = startModels.some(entry => entry.kind === "decision" && entry.available !== true);
    const [deleting, setDeleting] = React.useState(false);
    // Start… from the Workflows view opens the Start form here once the revision is read.
    React.useEffect(() => {
        if (!tab.definitionStart || (read?.phase !== "ready" && read?.phase !== "failed")) return;
        setTab({ definitionStart: false });
        if (start.enabled && !decisionBlocked) setStarting(true);
    }, [tab.definitionStart, read?.phase, start.enabled, decisionBlocked]);
    const panels = WORKFLOW_DEFINITION_PANELS;
    const panel = panels.includes(tab.definitionPanel) ? tab.definitionPanel : null;
    // OF-S2-1: full screen and zen on a desktop put the panel beside the graph.
    const side = workflowPanelIsSide(displayMode, mobile);
    const onPanel = id => setTab(id ? { definitionPanel: id, definitionPanelLast: id } : { definitionPanel: null });
    const panesRef = React.useRef(null);
    const sheetId = `wf-panes-${React.useId().replace(/:/g, "")}`;
    // Owner 2026-11-30T04:30Z: selecting a node only selects it; the panel opens from its own tabs (Panes on a phone).
    const select = id => setSelectedId(id);
    const line = revisionLine(model, { writing: ownerWorking && revision === definition.currentRevision, writer: ownerTitle });
    const nextNumber = sessionNextWorkflowNumber(definition);
    // CO-1: the change controls follow the last read that said who may change the session's definitions (changeAccess).
    const { commands, mayChange, deleteEnabled, deleteTitle } = sessionDefinitionChangeControls(definition, changeAccess);
    const shownRevision = definition.revisions.find(item => item.revision === revision) ?? null;
    const lastTest = sessionLastTestWords(shownRevision);
    // Stage 2.3: a package's locked definition (E2-7, P5, P6).
    const packageWords = sessionPackageDefinitionWords(definition, revision);
    const copiedWords = sessionCopiedFromWords(definition);
    const [packageBusy, setPackageBusy] = React.useState(null);
    const [packageNotice, setPackageNotice] = React.useState(null);
    const copy = async () => {
        setPackageBusy("copy");
        setPackageNotice(null);
        const result = await controller.copySessionWorkflowDefinition(ownerId, { definitionId: definition.definitionId, revision });
        setPackageBusy(null);
        if (result?.ok && result.receipt?.definitionId) {
            // S2UI-F3: as the picker chooses it, so a selected or remembered Workflow does not keep the locked one on screen.
            if (onChooseDefinition) onChooseDefinition(result.receipt.definitionId, "definition");
            else setTab(sessionDefinitionChoice(result.receipt.definitionId, { view: "definition" }).patch);
            return true;
        }
        setPackageNotice(sessionRefusal("Copy refused", result, "no copy was made."));
        return false;
    };
    const useNewer = async () => {
        setPackageBusy("update");
        setPackageNotice(null);
        const result = await controller.updateSessionWorkflowPackage(ownerId, { definitionId: definition.definitionId });
        setPackageBusy(null);
        if (result?.ok) {
            setTab({ sessionRevision: "newest" });
            return true;
        }
        setPackageNotice(sessionRefusal("Update refused", result, "the newer version was not taken."));
        return false;
    };
    // Review R4-3, R5-1, R6-1, R6-2: this row owns the focus after a package action (Make a copy, Use it for the next
    // Workflow; from Package on a phone, a button of its own elsewhere). The action captures its initiating control before
    // awaiting and completes the handoff on the committed render where that control leaves the DOM, only if every condition holds:
    //   the row          | still mounted and connected, for the ticket's definition     | else: cancelled
    //   its revision     | fromRevision or expectedRevision                              | else: cancelled
    //   the focus        | none, the body, or a removed element (Package, Use newer)     | on any connected element: left alone
    // and then goes to the first of Package, Make a copy, Use newer, the Rev picker that is in this row. The ticket is
    // cancelled on refusal, unmount, superseding action, an intentional focus move, or a change to another definition/revision.
    const rowRef = React.useRef(null);
    const handoff = React.useRef(null);
    const shownNow = React.useRef(null);
    shownNow.current = { definitionId: definition.definitionId, revision };
    const cancelHandoff = React.useCallback(() => {
        const pending = handoff.current;
        handoff.current = null;
        pending?.cleanup?.();
    }, []);
    const completeHandoff = React.useCallback(() => {
        const ticket = handoff.current;
        if (!ticket?.settled || typeof document === "undefined") return;
        const row = rowRef.current;
        const shown = shownNow.current;
        if (!row?.isConnected || shown.definitionId !== ticket.definitionId) { cancelHandoff(); return; }
        if (shown.revision !== ticket.fromRevision && shown.revision !== ticket.expectedRevision) { cancelHandoff(); return; }
        const active = document.activeElement;
        if (active && active !== document.body && active.isConnected && active !== ticket.initiating) { cancelHandoff(); return; }
        if (ticket.initiating?.isConnected) {
            if (ticket.expectedRevision !== ticket.fromRevision && shown.revision === ticket.expectedRevision) cancelHandoff();
            return;
        }
        cancelHandoff();
        if (active && active !== document.body && active.isConnected) return;
        const target = ["[data-action='package']", "[data-action='copy']", "[data-action='use-newer']", ".ps-wf-picker.is-revision select"]
            .map(selector => row.querySelector(`${selector}:not([hidden] *)`)).find(Boolean);
        target?.focus();
    }, [cancelHandoff]);
    React.useEffect(() => cancelHandoff, [cancelHandoff]);
    React.useLayoutEffect(() => {
        const pending = handoff.current;
        if (!pending) return;
        if (pending.definitionId !== definition.definitionId
            || (revision !== pending.fromRevision && revision !== pending.expectedRevision)) {
            cancelHandoff();
            return;
        }
        if (pending.settled) completeHandoff();
    });
    const runPackageAction = async (action, expectedRevision = revision, actionName = null, trigger = null) => {
        cancelHandoff();
        const row = rowRef.current;
        const active = typeof document !== "undefined" ? document.activeElement : null;
        const initiating = active && active !== document.body && row?.contains(active)
            ? active
            : (trigger && row?.contains(trigger) ? trigger
                : (actionName ? row?.querySelector(`[data-action='package'], [data-action='${actionName}']`) ?? null : null));
        const ticket = { definitionId: definition.definitionId, fromRevision: revision, expectedRevision, initiating, settled: false, cleanup: null };
        if (typeof document !== "undefined") {
            const onFocusIn = event => {
                if (handoff.current !== ticket) return;
                const target = event.target;
                if (target && target !== document.body && target !== ticket.initiating) cancelHandoff();
            };
            document.addEventListener("focusin", onFocusIn, true);
            ticket.cleanup = () => document.removeEventListener("focusin", onFocusIn, true);
        }
        handoff.current = ticket;
        let ok = false;
        try {
            ok = Boolean(await action());
        } finally {
            if (handoff.current === ticket && !ok) cancelHandoff();
        }
        if (handoff.current !== ticket) return;
        ticket.settled = true;
        completeHandoff();
    };
    // Use it for the next Workflow adds the definition's next revision.
    const newerRevision = definition.revisions.reduce((top, item) => Math.max(top, item.revision ?? 0), 0) + 1;
    const packageActions = [
        packageWords && mayChange ? { action: "copy", label: "Make a copy", glyph: "copy", disabled: packageBusy !== null,
            onClick: event => runPackageAction(copy, revision, "copy", event?.currentTarget),
            title: packageBusy === "copy" ? "Making a copy…" : `make an editable copy of ${definition.name} in this session, at revision 1` } : null,
        packageWords?.update && mayChange ? { action: "use-newer", label: "Use it for the next Workflow", glyph: "use-newer", disabled: packageBusy !== null,
            onClick: event => runPackageAction(useNewer, newerRevision, "use-newer", event?.currentTarget), title: packageBusy === "update" ? "Taking it…"
                : `${packageWords.update}: Workflows already started keep the version they started with` } : null,
    ].filter(Boolean);
    const removeButton = commands ? h(WorkflowToolButton, { label: "Delete…", glyph: "delete", "data-action": "delete", disabled: !deleteEnabled, title: deleteTitle,
        onClick: () => setDeleting(true) }) : null;
    return h("div", { className: "ps-wf-body", "data-session-revision": revision ?? undefined },
        // The phone's compact header, its second row (owner, 2026-11-29): YAML, Compare, Start…, Delete… and Panes, in
        // place of Delete… on the lines below and of the panel's tab row.
        // Owner, 2026-11-30T03:17Z: every layout's second row: the Rev picker, YAML, Compare, Start… and Delete….
        // Stage 2.3: a package's locked definition marks its row (its words, Make a copy, Use it for the next Workflow).
        h("div", { ref: rowRef, className: "ps-wf-bar is-def-actions", "data-session-definition": packageWords ? "locked" : undefined },
            // Review R3-4: a phone has it in row one.
            compact ? null : h(SessionRevisionPicker, { definition, revision,
                onChoose: number => setTab({ sessionRevision: number === definition.currentRevision ? "newest" : number }) }),
            // Owner 2026-11-30T04:30Z: the old info line's links are icons here, shown only when they apply: Make a copy (a
            // package's locked definition) and Use it for the next Workflow (its newer version). Review R3-4: a phone with
            // both has one Package icon that opens them (seven 44 px targets do not fit a 320 px phone's row).
            h(DefinitionActions, { definition, revision, read, yamlAccess, decisionBlocked, tab, setTab },
                compact && packageActions.length > 1 ? h(PackageMenu, { items: packageActions })
                    : packageActions.map(item => h(WorkflowToolButton, { key: item.action, label: item.label, glyph: item.glyph, "data-action": item.action,
                        disabled: item.disabled, title: item.title, onClick: item.onClick })),
                removeButton),
            // OF-S2-8: who saved the revision shown, when, its version, newest; a package's words, a copy's origin, its last test.
            h(SessionRevisionInfo, { definition, revision, lastTest: lastTest ? { words: lastTest, verdict: shownRevision.lastTest.verdict } : null,
                update: packageWords?.update ?? null, copied: copiedWords }),
            compact ? h(PanesButton, { open: Boolean(panel), panes: "Node, Revisions", buttonRef: panesRef, controls: sheetId,
                onOpen: () => onPanel(panel ? null : (panels.includes(tab.definitionPanelLast) ? tab.definitionPanelLast : "node")) }) : null),
        latest ? h("div", { className: "ps-wf-line ps-wf-latest", role: "status", "data-field": "latest-workflow" },
            h("span", { className: "ps-wf-latest-text" },
                `${latest.text} · `,
                h("button", { type: "button", className: "ps-link-button", "data-action": "view-latest", "aria-label": `View Workflow #${latest.number}`,
                    onClick: () => onOpenLatest?.(latest.sessionId) }, "View it")),
            null) : null,
        packageNotice ? h("p", { className: "ps-wf-line is-error", role: "alert", "data-field": "package-notice" }, packageNotice) : null,
        definition.deleted ? h("p", { className: "ps-wf-line is-quiet", role: "status", "data-session-definition": "deleted" },
            `${definition.name} was deleted${definition.deletedAt ? ` ${shownTime(definition.deletedAt)}` : ""}. Its finished Workflows keep their copies.`) : null,
        read?.phase === "failed" ? h("p", { className: "ps-wf-line is-error", role: "alert" }, `Revision ${revision} could not be read: ${read.error ?? "no reason given"} `,
            h("button", { type: "button", className: "ps-mini-button", onClick: retry }, "Retry")) : null,
        line ? h("p", { className: `ps-wf-line ${line.calm ? "is-quiet" : "is-error"}`, role: "status", "data-drafting": line.calm ? "true" : undefined }, line.text) : null,
        h(DecisionAvailabilityNotice, { states: model?.graph?.states, decision }),
        h(WorkflowStage, { side, sheet: compact, covered: Boolean(panel), panel: h(BottomPanel, { controller, panels, panel, mobile, side, panes: compact ? { id: sheetId, returnRef: panesRef } : null, onPanel },
            // OF-S2-8: the node's script and samples come from the revision's YAML, for those who may read it.
            panel === "node" ? h(NodeFacts, { node: selected, yaml: read?.phase === "ready" ? access.yaml : null, pending: read?.phase !== "ready" && read?.phase !== "failed",
                hidden: read?.phase === "failed" ? `The script could not be read: ${read.error ?? "no reason given"}`
                    : "Only this session's owner or an admin can read the script.", decision })
                : panel === "revisions" ? h(SessionCompare, { key: definition.definitionId, controller, ownerId, definition, shown: revision })
                : null) },
        h("div", { className: "ps-wf-main", hidden: mode !== "graph" || undefined },
            graph ? h(WorkflowGraph, { definition: graph, nodes, selected, select, scope: placesKey, viewport: graphView, onViewport: setGraphView,
                places, onPlaces, mobile, mode: workflowGraphMode(displayMode, side, Boolean(panel)), anchor: selectedId, panes: compact && Boolean(panel) })
                : projection && line ? h("div", { className: "ps-wf-errors" }, h(WorkflowDiagnostics, { diagnostics: projection.diagnostics }))
                : projection ? h(WorkflowNoGraph, { projection })
                : h("p", { className: "ps-wf-muted" }, Number.isSafeInteger(revision) ? `Reading revision ${revision}…` : "No revisions yet.")),
        mode === "yaml" ? h("div", { className: "ps-wf-main ps-wf-yaml" },
            h(SessionYamlPanel, { controller, ownerId, definition, revision, read, access, changeAccess, tab, setTab, retry })) : null),
        starting ? h(StartDialog, { controller, sessionId: definition.definitionId, name: definition.name, number: nextNumber,
            publication: { inputsSchema: model?.graph?.inputsSchema ?? null, revision, publishedRevision: revision, state: "published", valid: true },
            // OF-S2-7: agent nodes use the session's model; Decision nodes use the eligible Cluster Decision Default or override.
            decision, models: startModels,
            control: { operation: "start", enabled: !decisionBlocked },
            startWith: ({ inputs, vars, agentModels, decisionModels }) => controller.startSessionWorkflowDefinition(ownerId, {
                definitionId: definition.definitionId, revision, inputs, vars,
                ...(agentModels ? { agentModels } : {}), ...(decisionModels ? { decisionModels } : {}),
            }),
            onClose: () => setStarting(false),
            onStarted: result => { setStarting(false); onStarted(result?.receipt?.workflowId ?? null); } }) : null,
        deleting ? h(SessionDeleteDialog, { controller, ownerId, definition, onClose: () => setDeleting(false), onDeleted: () => { setDeleting(false); onDeleted(); } })
            : null);
}

/**
 * Review header-two-rows R3-4: a phone's Package icon, for a package's locked definition with a newer version: it opens a
 * small group under the row with Make a copy and Use it for the next Workflow (`items`: { action, label, glyph, title,
 * disabled, onClick }), each two taps away. Escape, a tap outside or a choice closes it; Escape returns to the icon.
 * Review R4-3: a choice returns the focus to Package at once; the Definition row hands it on once the action settles
 * (its runPackageAction).
 */
function PackageMenu({ items }) {
    const [open, setOpen] = React.useState(false);
    const id = `wf-package-${React.useId().replace(/:/g, "")}`;
    const wrap = React.useRef(null);
    const pop = React.useRef(null);
    React.useEffect(() => {
        if (!open || typeof document === "undefined") return undefined;
        pop.current?.querySelector("button:not([disabled])")?.focus();
        const dismiss = event => { if (!wrap.current?.contains(event.target)) setOpen(false); };
        document.addEventListener("pointerdown", dismiss, true);
        return () => document.removeEventListener("pointerdown", dismiss, true);
    }, [open]);
    const close = () => { setOpen(false); wrap.current?.querySelector("[data-action='package']")?.focus(); };
    const choose = item => { close(); item.onClick(); };
    return h("span", { ref: wrap, className: "ps-wf-package",
        onKeyDown: event => { if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } } },
        h(WorkflowToolButton, { label: "Package", glyph: "package", "data-action": "package", "aria-expanded": open, "aria-controls": id,
            title: items.map(item => item.label).join(" or "), onClick: () => setOpen(current => !current) }),
        h("div", { ref: pop, id, className: "ps-wf-state-pop ps-wf-package-pop", role: "group", "aria-label": "Package", hidden: !open || undefined },
            items.map(item => h("button", { key: item.action, type: "button", className: "ps-mini-button ps-wf-package-item", "data-action": item.action,
                title: item.title ?? undefined, disabled: item.disabled || undefined, onClick: () => choose(item) }, item.label))));
}

/**
 * The revisions of a definition, newest first. OF-S2-8 (owner, 2026-11-07T23:18Z): labelled "Rev" (its name read aloud is
 * "Revision"); closed, it shows the number alone ("6"); its open list keeps each revision's detail: "Revision 6 · newest ·
 * by the session · 09:41 · not valid · version 1.2.0". The line under the row says the shown one's detail.
 */
function SessionRevisionPicker({ definition, revision, onChoose }) {
    const id = `wf-session-rev-${React.useId().replace(/:/g, "")}`;
    if (!definition.revisions.length) return h("span", { className: "ps-wf-bar-text" }, "No revisions yet.");
    const value = revision ?? definition.currentRevision;
    const label = item => sessionRevisionOptionLabel(item, { time: item.createdAt ? shownTime(item.createdAt) : null, current: item.revision === definition.currentRevision });
    const shown = definition.revisions.find(item => item.revision === value) ?? null;
    return h(FacedPicker, { id, label: "Rev", labelTitle: "Revision", ariaLabel: "Revision", kind: "is-revision", group: "is-revision", field: "revision",
        face: sessionRevisionFace(value), faceTitle: shown ? label(shown) : null, value, onChange: event => onChoose(Number(event.target.value)) },
        definition.revisions.map(item => h("option", { key: item.revision, value: item.revision }, label(item))));
}

/**
 * OF-S2-8 (owner, 2026-11-07T23:18Z): the revision shown in words: "by Ada Admin · 11:08 · version 0.2.0 · newest", "not
 * valid" when it is, a package's "from loop-lab 0.2.0 · locked" and its newer version, a copy's origin, and the last
 * agent test. Owner 2026-11-30T04:30Z: muted words at the end of the Definition view's second row (no line of their
 * own); when the room runs out they give way in order: who saved it, then the version, then the time; "newest" or
 * "older" last. The whole is the words' tooltip, and a screen reader reads every word.
 */
const INFO_GIVE_WAY = Object.freeze({ author: 1000, "copied-from": 300, version: 100, time: 10, test: 5, update: 5, package: 2, "not-valid": 0, newest: 1, older: 1 });

/**
 * UX test 2026-11-30 (390 px: "· … · newe…"): the words give way as whole parts, never cut: in INFO_GIVE_WAY's order, a
 * part that does not fit leaves (seen no more, still read), and the first part left has no " · " before it. Only "not
 * valid", which never gives way, may end in an ellipsis. Set on the elements, so a measure never renders again.
 */
function fitInfoParts(box) {
    if (!box || getComputedStyle(box).display !== "flex") return;
    const parts = [...box.children];
    for (const part of parts) { part.removeAttribute("data-gone"); part.removeAttribute("data-lead"); }
    box.classList.add("is-measuring");
    const width = part => part.getBoundingClientRect().width;
    const dot = part => { const mark = part.querySelector(":scope > .ps-wf-info-dot"); return mark ? width(mark) : 0; };
    const sizes = new Map(parts.map(part => [part, { whole: width(part), dot: dot(part) }]));
    box.classList.remove("is-measuring");
    const room = box.clientWidth;
    const shown = new Set(parts);
    const used = () => {
        const left = parts.filter(part => shown.has(part));
        return left.reduce((sum, part) => sum + sizes.get(part).whole, 0) - (left.length ? sizes.get(left[0]).dot : 0);
    };
    const order = parts.filter(part => Number(part.dataset.giveWay) > 0)
        .sort((a, b) => Number(b.dataset.giveWay) - Number(a.dataset.giveWay) || parts.indexOf(b) - parts.indexOf(a));
    for (const part of order) {
        if (used() <= room + 0.5) break;
        shown.delete(part);
        part.setAttribute("data-gone", "");
    }
    parts.find(part => shown.has(part))?.setAttribute("data-lead", "");
}

function SessionRevisionInfo({ definition, revision, lastTest = null, update = null, copied = null }) {
    const infoRef = React.useRef(null);
    React.useLayoutEffect(() => fitInfoParts(infoRef.current));
    React.useEffect(() => {
        const box = infoRef.current;
        if (!box || typeof ResizeObserver === "undefined") return undefined;
        const observer = new ResizeObserver(() => fitInfoParts(box));
        observer.observe(box);
        return () => observer.disconnect();
    }, [Boolean(infoRef.current)]);
    const created = definition.revisions.find(item => item.revision === revision)?.createdAt ?? null;
    const parts = sessionRevisionInfoWords(definition, revision, { time: created ? shownTime(created) : null, timeTitle: created ? shownTimeTitle(created) : null });
    if (parts.length && Number.isSafeInteger(revision) && revision !== definition.currentRevision && !parts.some(part => part.key === "newest")) {
        parts.push({ key: "older", text: "older" });
    }
    if (update) parts.push({ key: "package-update", text: update });
    if (copied) parts.push({ key: "copied-from", text: copied });
    if (lastTest) parts.push({ key: "test", text: lastTest.words, verdict: lastTest.verdict,
        title: "The session tests a revision only when you ask it to. A test is not a Workflow." });
    if (!parts.length) return null;
    // "not valid" leads and never gives way: it says why Start is off.
    parts.sort((a, b) => (b.key === "not-valid") - (a.key === "not-valid"));
    const whole = parts.map(part => part.text).join(" · ");
    return h("span", { ref: infoRef, className: "ps-wf-bar-text is-info ps-wf-info", role: "status", "data-field": "revision-info", title: whole },
        // Each part with the " · " before it gives way as one (fitInfoParts).
        parts.map((part, at) => h("span", { key: part.key, className: "ps-wf-info-part",
            "data-give-way": INFO_GIVE_WAY[part.key === "package-update" ? "update" : part.key] ?? 1 },
            at ? h("span", { className: "ps-wf-info-dot", "aria-hidden": "true" }, " · ") : null,
            h("span", { "data-field": part.key,
                className: [part.key === "not-valid" ? "ps-wf-info-error" : null, part.key === "test" ? `ps-wf-last-test is-${part.verdict}` : null]
                    .filter(Boolean).join(" ") || undefined,
                "data-last-test": part.key === "test" ? part.verdict : undefined, title: part.title ?? undefined }, part.text))));
}

/**
 * The YAML of the revision shown (E2-1, E2-5). For the session's owner or an admin, when the deployment takes a person's
 * commands, the newest revision is edited here and saved as the next one; an older one is shown as it was saved, with the
 * way to the newest. Anyone else who can read the session sees no YAML.
 */
function SessionYamlPanel({ controller, ownerId, definition, revision, read, access, changeAccess, tab, setTab, retry }) {
    if (!Number.isSafeInteger(revision)) return h("p", { className: "ps-wf-muted" }, "No revisions yet.");
    // The newest revision, for one who may change it: the editor, kept open while that revision is (re)read, so an edit and
    // a save's answer stay on screen when the list moves on.
    if (changeAccess?.allowed && changeAccess.personCommands && !definition.deleted && !definition.locked && revision === definition.currentRevision
        && read?.phase !== "failed") {
        const ready = read?.phase === "ready" ? read.value : null;
        return h(SessionYamlEditor, { key: definition.definitionId, controller, ownerId, definition, newest: revision,
            newestYaml: ready ? access.yaml : null,
            diagnostics: Array.isArray(ready?.revision?.diagnostics) ? ready.revision.diagnostics : [],
            saved: tab.sessionDraft?.definitionId === definition.definitionId ? tab.sessionDraft : null,
            keep: draft => setTab({ sessionDraft: draft }), onSaved: () => setTab({ sessionRevision: "newest" }) });
    }
    if (!read || (read.phase === "loading" && !read.value)) return h("p", { className: "ps-wf-muted" }, `Reading revision ${revision}…`);
    if (read.phase === "failed" && !read.value) {
        return h("p", { className: "ps-wf-line is-error", role: "alert" }, `Revision ${revision} could not be read: ${read.error ?? "no reason given"} `,
            h("button", { type: "button", className: "ps-mini-button", onClick: retry }, "Retry"));
    }
    if (access.yaml === null) {
        return h("p", { className: "ps-wf-muted", "data-field": "yaml-hidden" }, "Only this session's owner or an admin can read this definition's YAML.");
    }
    const diagnostics = Array.isArray(read.value?.revision?.diagnostics) ? read.value.revision.diagnostics : [];
    const editable = access.allowed && access.personCommands && !definition.deleted && !definition.locked;
    const why = definition.deleted ? `${definition.name} was deleted, so it cannot change.`
        // Stage 2.3 (E2-7): a package's definition is locked; Make a copy (above) makes an editable one.
        : definition.locked ? `${definition.name} comes from the package ${definition.packageName ?? ""} and is locked: it cannot be changed here. `
            + "Make a copy to change it."
        : !access.personCommands ? "This deployment does not take Workflow changes from people; ask the session to change it."
            : !access.allowed ? access.reason ?? "Only this session's owner or an admin can change it."
                : `This is revision ${revision}, as it was saved. Edits start from the newest revision, ${definition.currentRevision}.`;
    return h(React.Fragment, null,
        h("p", { className: "ps-wf-muted", "data-field": "yaml-read-only" }, why, " ",
            editable ? h("button", { type: "button", className: "ps-link-button", "data-action": "edit-newest", onClick: () => setTab({ sessionRevision: "newest" }) },
                "Edit the newest revision") : null),
        h(WorkflowYamlBox, { value: access.yaml, readOnly: true, marks: workflowDraftMarks(diagnostics), changed: false }));
}

/**
 * The editor of a definition's newest revision (E2-1..E2-5). Save sends the text as the next revision, naming the revision
 * it was based on; a newer one saved meanwhile refuses it, in words that say who saved it and when (E2-3), and Reload then
 * shows the newest (the edit is replaced). An edit not saved survives showing another revision or view (kept in the tab).
 * The errors marked are the saved revision's; a revision with errors is saved with them, and Start refuses it.
 */
function SessionYamlEditor({ controller, ownerId, definition, newest, newestYaml, diagnostics, saved, keep, onSaved }) {
    const [draft, setDraft] = React.useState(() => (saved?.dirty ? { base: saved.base, text: saved.text, dirty: true }
        : { base: newestYaml === null ? null : newest, text: newestYaml, dirty: false }));
    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState(null);
    // While nothing is changed here, the editor follows the newest revision (the session may save one meanwhile).
    React.useEffect(() => {
        // A save just made is newer than the list read before it: the editor waits for the list to catch up.
        if (!draft.dirty && newestYaml !== null && (draft.base === null || newest >= draft.base) && (draft.base !== newest || draft.text !== newestYaml)) {
            setDraft({ base: newest, text: newestYaml, dirty: false });
        }
    }, [draft.dirty, newest, newestYaml]);
    const latest = React.useRef(draft);
    latest.current = draft;
    React.useEffect(() => () => keep(latest.current.dirty ? { definitionId: definition.definitionId, ...latest.current } : null), []);
    const save = async () => {
        setBusy(true);
        setNotice(null);
        // S2UI-F1: what is sent; text typed while the save (and the list read after it) is pending is not lost.
        const submitted = draft.text;
        const result = await controller.saveSessionWorkflowDefinition(ownerId, { definitionId: definition.definitionId, name: definition.name, yaml: submitted,
            expectedRevision: draft.base });
        setBusy(false);
        if (result?.ok) {
            const revision = Number.isSafeInteger(result.receipt?.revision) ? result.receipt.revision : draft.base;
            setDraft(current => sessionEditorAfterSave(current, submitted, revision));
            setNotice(result.receipt?.valid === false
                ? { level: "error", text: `Saved revision ${revision}. It has errors, so it cannot start until they are fixed.` }
                : { level: "quiet", text: `Saved revision ${revision}.` });
            onSaved();
        } else {
            setNotice({ level: "error", text: sessionRefusal("Revision not saved", result, "it was not saved."), stale: result?.stale ?? null,
                unconfirmed: result?.phase === "unconfirmed" });
        }
    };
    const reload = () => {
        setNotice(null);
        setDraft(current => ({ ...current, dirty: false }));
    };
    if (draft.text === null) return h("p", { className: "ps-wf-muted" }, `Reading revision ${newest}…`);
    const behind = draft.dirty && draft.base !== newest;
    const marks = draft.base === newest ? workflowDraftMarks(diagnostics) : { lines: [], unplaced: 0 };
    return h("div", { className: "ps-wf-session-editor", "data-base-revision": draft.base },
        h("div", { className: "ps-wf-bar is-yaml" },
            h("span", { className: "ps-wf-bar-text" }, draft.dirty ? `Editing revision ${draft.base} · not saved` : `Revision ${draft.base}`),
            h("span", { className: "ps-wf-bar-actions" },
                h(WorkflowToolButton, { label: "Save", glyph: "save", "data-action": "save", disabled: !draft.dirty || busy,
                    title: workflowTabButtonTip("save", { revision: draft.base }), onClick: () => { save(); } }),
                h(WorkflowToolButton, { label: "Discard", glyph: "discard", "data-action": "discard", disabled: !draft.dirty || busy,
                    title: workflowTabButtonTip("discard"), onClick: reload }))),
        behind && !notice ? h("p", { className: "ps-wf-line is-quiet", role: "status", "data-field": "newer-revision" },
            `Revision ${newest} was saved after the one you are editing. Saving will be refused. Reload shows it and replaces your edit. `,
            h("button", { type: "button", className: "ps-mini-button", "data-action": "reload", onClick: reload }, "Reload")) : null,
        notice ? h("p", { className: `ps-wf-line ${notice.level === "error" ? "is-error" : "is-quiet"}`, role: notice.level === "error" ? "alert" : "status",
            "data-field": "save-notice", "data-stale": notice.stale ?? undefined }, notice.text, " ",
            notice.stale ? h("button", { type: "button", className: "ps-mini-button", "data-action": "reload", onClick: reload }, "Reload")
                : notice.unconfirmed ? h("button", { type: "button", className: "ps-mini-button", "data-action": "save-again", onClick: () => { save(); } }, "Try again")
                    : null) : null,
        h(WorkflowYamlBox, { value: draft.text ?? "", marks, changed: draft.dirty,
            onChange: text => setDraft(current => ({ ...current, text, dirty: true })) }));
}

/** Compare (E2-8): any two revisions of the definition side by side; by default the one shown and the one before it. */
function SessionCompare({ controller, ownerId, definition, shown }) {
    const numbers = definition.revisions.map(item => item.revision);
    const to0 = Number.isSafeInteger(shown) && numbers.includes(shown) ? shown : numbers[0] ?? null;
    const from0 = numbers.find(number => number < (to0 ?? 0)) ?? numbers.find(number => number !== to0) ?? null;
    const [choice, setChoice] = React.useState({ from: null, to: null });
    const from = numbers.includes(choice.from) ? choice.from : from0;
    const to = numbers.includes(choice.to) ? choice.to : to0;
    const reads = useControllerSelector(controller, state => state.ui.sessionDefinitionReads?.[ownerId] ?? null);
    // Review S2UI-F2: Compare's two reads are kept in the cache while shown, and read again should one go anyway.
    const fromKey = Number.isSafeInteger(from) ? sessionDefinitionReadKey(definition.definitionId, from) : null;
    const toKey = Number.isSafeInteger(to) ? sessionDefinitionReadKey(definition.definitionId, to) : null;
    React.useEffect(() => {
        if (!ownerId) return undefined;
        controller.dispatch({ type: "ui/sessionDefinitionShown", ownerId, role: "from", key: fromKey });
        controller.dispatch({ type: "ui/sessionDefinitionShown", ownerId, role: "to", key: toKey });
        return () => {
            controller.dispatch({ type: "ui/sessionDefinitionShown", ownerId, role: "from", key: null });
            controller.dispatch({ type: "ui/sessionDefinitionShown", ownerId, role: "to", key: null });
        };
    }, [controller, ownerId, fromKey, toKey]);
    const fromMissing = Boolean(fromKey && !reads?.[fromKey]);
    const toMissing = Boolean(toKey && !reads?.[toKey]);
    React.useEffect(() => {
        for (const number of [from, to]) {
            if (Number.isSafeInteger(number)) controller.readSessionWorkflowRevision?.(ownerId, definition.definitionId, number)?.catch?.(() => {});
        }
    }, [controller, ownerId, definition.definitionId, from, to, fromMissing, toMissing]);
    if (numbers.length < 2) return h("p", { className: "ps-wf-muted" }, "One revision so far.");
    const read = number => (Number.isSafeInteger(number) ? reads?.[sessionDefinitionReadKey(definition.definitionId, number)] ?? null : null);
    const compared = sessionRevisionCompare(read(from), read(to), from, to);
    const pick = (label, value, onChange, field) => h("label", { style: { display: "inline-flex", alignItems: "center", gap: 4 } }, label,
        h("select", { className: "ps-workflow-input ps-wf-compare-select", value: value ?? "", "data-field": field, onChange: event => onChange(Number(event.target.value)) },
            definition.revisions.map(item => h("option", { key: item.revision, value: item.revision },
                `Revision ${item.revision}${item.revision === definition.currentRevision ? " · newest" : ""}`))));
    return h(CompareView, { label: "Compare revisions", from, to, compared, kind: "revisions",
        pickers: [pick("From", from, value => setChoice(current => ({ ...current, from: value })), "compare-from"),
            pick("To", to, value => setChoice(current => ({ ...current, to: value })), "compare-to")],
        unparsed: "" });
}

/** Delete… (Q8, R6): asks first; refused while one of the definition's Workflows runs, in the server's words. */
function SessionDeleteDialog({ controller, ownerId, definition, onClose, onDeleted }) {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);
    const send = async () => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const result = await controller.deleteSessionWorkflowDefinition(ownerId, { definitionId: definition.definitionId });
        setBusy(false);
        if (result?.ok) onDeleted();
        else setError(sessionRefusal("Delete refused", result, "it was not deleted."));
    };
    const words = sessionDeleteWords(definition);
    return h(Dialog, { title: `Delete ${definition.name}`, onClose, className: "is-delete",
        footer: [
            h("button", { key: "keep", type: "button", className: "ps-mini-button", onClick: onClose }, "Keep it"),
            h("button", { key: "delete", type: "button", className: "ps-mini-button is-danger", "data-action": "confirm-delete",
                // UX2D-F2: busy is aria-disabled, not disabled, so the focused button keeps focus while the request runs.
                "aria-disabled": busy || undefined, onClick: send },
                busy ? "Deleting…" : "Delete"),
        ] },
        // UX2D-F10: in agreeing number, and the running rule only when one runs.
        h("p", null, words.what),
        h("p", { className: "ps-wf-muted", "data-field": "delete-keep" }, words.keep),
        error ? h("p", { role: "alert", className: "ps-wf-line is-error" }, error) : null);
}

/** The state chip of a Workflow whose row is not loaded: its run's status as the list read it. */
export function listedState(runStatus) {
    if (!runStatus) return null;
    // OF-S2-2 part 2 (D-W9): the words module's one word per state; admitted (accepted, not begun) is Running, as everywhere.
    // Review 18:45Z (D-W1): a stop either way reads Canceled; the tooltip says which.
    const key = { admitted: "running", running: "running", paused: "paused", completed: "completed", failed: "failed", cancelled: "canceled", stopped: "canceled" }[runStatus];
    // Review 19:10Z: every stored status has its words; one this portal does not know reads "Not certain", the stored value in
    // the tooltip only.
    const title = runStatus === "stopped" ? "Canceled after started nodes finished" : runStatus === "cancelled" ? "Canceled at once"
        : key ? null : `Status not known here: ${runStatus}`;
    return { key: key ?? "not-certain", label: key ? WORKFLOW_RUN_STATE_WORDS[key] : WORKFLOW_RUN_STATE_WORDS.notCertain, title,
        tone: runStatus === "failed" ? "failed" : runStatus === "running" ? "running" : "quiet" };
}

/** The Workflows view: one row per Workflow of the definition, newest first, each with the revision it runs (R1). */
function SessionWorkflowList({ controller, definition, byId, views, onOpen, onStart, onShowRevision, compact = false }) {
    // Review header-two-rows F2: a Workflow known gone (deleted) leaves the list at once, while the cached list still has it.
    const goneIds = useControllerSelector(controller, state => state.sessions.goneIds);
    const rows = definition.workflows.filter(row => !goneIds?.includes?.(row.sessionId)).reverse();
    const histories = useControllerSelector(controller, state => state.history.bySessionId);
    const stamp = rows.map(row => `${row.sessionId}:${byId?.[row.sessionId]?.updatedAt ?? ""}`).join(",");
    React.useEffect(() => {
        for (const row of rows.slice(0, LIST_READ_LIMIT)) {
            if (!byId?.[row.sessionId]) continue;
            controller.ensureSessionHistory(row.sessionId).catch(() => {});
            controller.ensureWorkflowReadModel(row.sessionId).catch(() => {});
        }
    }, [controller, stamp]);
    const startable = !definition.deleted && Number.isSafeInteger(definition.newestValidRevision);
    const drafts = definition.drafts;
    return h("div", { className: "ps-wf-body" },
        // Q5: a stage 1 Workflow that never started was imported as a revision; it is shown as that revision.
        // Review 19:10Z: the " · " pattern in plain words; where they came from is the tooltip.
        drafts.length ? h("p", { className: "ps-wf-line is-quiet", role: "status", "data-field": "imported-drafts",
            title: "Made before definitions had revisions, and never started" },
            `Not started · imported · ${drafts.length === 1 ? "revision" : "revisions"} ${drafts.map(item => item.revision).join(", ")} `,
            h("button", { type: "button", className: "ps-link-button", "data-action": "show-imported", onClick: () => onShowRevision(drafts[drafts.length - 1].revision) },
                "Show it")) : null,
        rows.length === 0
            ? h("div", { className: "ps-wf-empty" }, h("p", null, "No Workflows yet."), startable
                ? h("button", { type: "button", className: "ps-mini-button is-primary", "data-action": "start", onClick: onStart }, "Start…") : null)
            : h("div", { className: "ps-wf-list", role: "table", "aria-label": `Workflows of ${definition.name}` },
                h("div", { className: "ps-wf-list-row is-head", role: "row" },
                    ["#", "State", "Revision", "Started", "Took"].map(label => h("span", { key: label, role: "columnheader" }, label))),
                rows.map(row => {
                    const session = byId?.[row.sessionId] ?? null;
                    const view = views?.[row.sessionId] ?? null;
                    const state = session ? workflowStateOf(session, view) : listedState(row.runStatus);
                    const model = workflowChildModel(view);
                    const live = Array.isArray(model?.runs) ? model.runs.find(run => run?.mode === "live") ?? null : null;
                    const times = workflowRunTimes(histories?.get?.(row.sessionId)?.events, live?.runId ?? null);
                    const reason = state?.key === "failed" && model?.run && model.run.mode !== "test" ? workflowFailure(model.run)?.reason ?? null : null;
                    const started = times.started !== null ? shownTime(times.started) : row.createdAt ? shownTime(row.createdAt) : null;
                    return h("div", { key: row.sessionId, role: "row", className: "ps-wf-list-row is-action", "data-session-id": row.sessionId,
                        "data-revision": row.revision ?? undefined, onClick: event => { if (!event.target.closest?.("button")) onOpen(row.sessionId); } },
                        h("span", { role: "cell", className: "ps-wf-list-number" },
                            h("button", { type: "button", className: "ps-link-button", "aria-label": `Open ${definition.name} #${row.number}`,
                                onClick: () => onOpen(row.sessionId) }, `#${row.number}`)),
                        h("span", { role: "cell", className: "ps-wf-list-state" }, h(StateChip, { state }),
                            reason ? h("span", { className: "ps-wf-list-reason" }, reason) : null),
                        h("span", { role: "cell", className: "ps-wf-list-version" }, Number.isSafeInteger(row.revision) ? `revision ${row.revision}` : "—"),
                        h("span", { role: "cell", className: "ps-wf-list-started" }, started ?? "—"),
                        h("span", { role: "cell", className: "ps-wf-list-took" }, times.took !== null ? workflowElapsedText(times.took) : "—"));
                })),
        // The phone's compact header has this Start… in its row (owner, 2026-11-29: no row for one button).
        rows.length && startable && !compact ? h("div", { className: "ps-wf-bar is-foot" },
            h(WorkflowToolButton, { label: "Start…", glyph: "start", "data-action": "start",
                title: `start Workflow #${sessionNextWorkflowNumber(definition)} from revision ${definition.newestValidRevision}`, onClick: onStart })) : null);
}

/** One Workflow of a session's definition: the stage 1 Workflow view, with the revision it runs and Run again… (the same revision, Q10). */
function SessionRunView({ controller, ownerId, definition, workflow, tab, setTab, mobile, phone, displayMode, onOpen, onList = null, nodeStateId, compact = false }) {
    const revision = workflow.revision;
    const { read } = useSessionRevisionRead(controller, ownerId, definition.definitionId, revision);
    const control = startControlOf(definition, revision, read);
    const view = useControllerSelector(controller, state => state.ui.workflowViews?.[workflow.sessionId] ?? null);
    const sessionModelKey = useControllerSelector(controller, state => workflowSessionModelKey(state.sessions.byId, ownerId));
    const sessionModel = React.useMemo(() => workflowModelFromKey(sessionModelKey), [sessionModelKey]);
    const decision = useControllerSelector(controller, state => state.ui.workflowDecision);
    const againModels = workflowStartModels(read?.value?.graph?.states, {
        chosen: workflowChildModel(view)?.run?.agentModels ?? null, sessionModel, decision,
    });
    const decisionBlocked = againModels.some(entry => entry.kind === "decision" && entry.available !== true);
    const [again, setAgain] = React.useState(false);
    const nextNumber = sessionNextWorkflowNumber(definition);
    // Phase 3 I7: Re-run from here… (its sheet starts #nextNumber), the definition's Workflows by number, and whether the
    // owning session has ended. A deleted definition starts nothing.
    const numbersKey = JSON.stringify(definition.workflows.map(item => [item.sessionId, item.number]));
    const numberOf = React.useMemo(() => workflowRerunNumbers(definition), [numbersKey]);
    const ownerStatus = useControllerSelector(controller, state => state.sessions.byId?.[ownerId]?.status ?? null);
    const rerun = definition.deleted ? null
        : { ownerId, definitionId: definition.definitionId, nextNumber, ownerStatus, locked: definition.locked === true, numberOf };
    // Owner 2026-11-30T04:30Z: Full re-run, VS Code's Restart, in the theme's success colour, at the row's right end.
    const extraActions = h(WorkflowToolButton, { label: "Run again…", glyph: "rerun-full", "data-action": "run-again-dialog", "data-tone": "success",
        disabled: !control.enabled || decisionBlocked,
        title: decisionBlocked ? "Decision nodes are unavailable for this definition"
            : control.enabled ? `start Workflow #${nextNumber} from revision ${revision}, the revision #${workflow.number} ran` : control.title,
        onClick: () => setAgain(true) });
    return h(React.Fragment, null,
        h(WorkflowRunView, { controller, definition, workflow, tab, setTab, mobile, phone, displayMode, onOpen, onList, nodeStateId, sessionRevision: revision, extraActions,
            runAgain: { label: "Run again…", disabled: !control.enabled || decisionBlocked,
                title: decisionBlocked ? "Decision nodes are unavailable for this definition"
                    : control.enabled ? `start Workflow #${nextNumber} from revision ${revision}, the revision #${workflow.number} ran` : control.title,
                onClick: () => setAgain(true) },
            rerun, compactHead: compact }),
        again ? h(StartDialog, { controller, sessionId: definition.definitionId, name: definition.name, number: nextNumber,
            source: { number: workflow.number, inputs: workflowRunInputs(workflowChildModel(view)) },
            // UX2D-F9: once its revision is read, its schema is the contract (none: it takes no inputs), as Start's is.
            publication: { inputsSchema: read?.value?.graph?.inputsSchema ?? null, inputsSchemaKnown: read?.phase === "ready" && Boolean(read?.value?.graph),
                revision, publishedRevision: revision, state: "published", valid: true },
            // Run again reuses the prior effective per-node map; a pinned Decision model that is no longer eligible uses the
            // current Cluster Decision Default, as the dialog says. It never falls back to a chat model.
            decision, models: againModels,
            control: { operation: "start", enabled: !decisionBlocked },
            // A Decision map comes only when a pinned model is no longer eligible: the stale node then uses the default shown.
            startWith: ({ inputs, vars, decisionModels }) => controller.startSessionWorkflowDefinition(ownerId, { definitionId: definition.definitionId,
                runAgainOf: workflow.sessionId, inputs, vars, ...(decisionModels ? { decisionModels } : {}) }),
            onClose: () => setAgain(false),
            onStarted: result => { setAgain(false); onOpen(result?.receipt?.workflowId ?? null); } }) : null);
}
