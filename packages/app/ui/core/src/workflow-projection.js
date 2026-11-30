import { workflowNodeSessionTitle } from "./workflow-owner.js";
import { WORKFLOW_STATE_MARKS, workflowRunStateWord, workflowSessionModel } from "./workflow-words.js";
import {
    layoutWorkflowGraph, workflowReadModelView, projectWorkflow, workflowRouteKind, workflowShownExecution,
} from "./workflow-view.js";
import { workflowRunPickerModel } from "./workflow-run-picker.js";
import {
    normalizeWorkflowDecisionCapability, reconcileWorkflowDecisionOverrideSelection, workflowDecisionOverrideMap,
    workflowDecisionStartModels, workflowDecisionUnavailableText,
} from "./workflow-decision.js";
import {
    WORKFLOW_TEST_NOTICE_TEXT, WORKFLOW_TEST_NEEDS_DRAFT_TEXT, WORKFLOW_TEST_REAL_AGENT_NOTICE_TEXT,
    workflowDefinitionControls, workflowDraftEdit, workflowDraftEditor, workflowRestrictionText,
    workflowRunCommandNotice, workflowRunControls, workflowRunVariables, workflowTestControls,
    workflowTestResponder, workflowTestRunsShown,
} from "./workflow-commands.js";

const EMPTY_EVENTS = Object.freeze([]);
const STATE_GLYPHS = {
    running: WORKFLOW_STATE_MARKS.running.glyph,
    done: WORKFLOW_STATE_MARKS.done.glyph,
    failed: WORKFLOW_STATE_MARKS.failed.glyph,
    cancelled: WORKFLOW_STATE_MARKS.cancelled.glyph,
    idle: "○",
};
const RUN_CONTROL_LABELS = { pause: "Pause", resume: "Resume", stop: "Stop", cancel: "Cancel" };
const ENDED_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "stopped"]);
const CONFIRM_JSON_LIMIT = 160;
const CONFIRM_SCENARIO_LIMIT = 60;

const isPlainRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

const bounded = (value, limit) => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

function jsonPreview(value) {
    let text;
    try { text = JSON.stringify(value); } catch { text = String(value); }
    text = typeof text === "string" ? text : String(value);
    return text.length > CONFIRM_JSON_LIMIT ? `${text.slice(0, CONFIRM_JSON_LIMIT - 1)}…` : text;
}

/**
 * A loaded session's name as its list row says it: an agent node's session "review · agent", a Workflow without its "Workflow: "
 * prefix, else its title; null when it is not loaded or has none. Pure.
 */
function sessionTitle(byId, sessionId) {
    const row = isPlainRecord(byId) && typeof sessionId === "string" && sessionId && Object.hasOwn(byId, sessionId) ? byId[sessionId] : null;
    if (!row) return null;
    const agentSession = workflowNodeSessionTitle(byId, row);
    if (agentSession) return agentSession;
    const title = typeof row.title === "string" ? row.title.replace(/^Workflow: /, "").trim() : "";
    return title || null;
}

/**
 * A person's edit of the draft's YAML as the editor holds it: the view's kept edit (`draftEdit`: `base`, the revision
 * it started from and that revision's YAML, its `text` and its `cursor`), or the current revision untouched.
 * Null without an editor (no draft a person may change). Pure.
 */
export function workflowDraftBuffer(edit, editor) {
    if (!editor) return null;
    const fresh = cursor => ({
        base: { revision: editor.revision, yaml: editor.yaml },
        text: editor.yaml,
        cursor: Math.max(0, Math.min(Number(cursor) || 0, editor.yaml.length)),
    });
    if (!isPlainRecord(edit) || !isPlainRecord(edit.base) || !Number.isSafeInteger(edit.base.revision) || typeof edit.base.yaml !== "string"
        || typeof edit.text !== "string") return fresh(0);
    const cursor = Math.max(0, Math.min(Number(edit.cursor) || 0, edit.text.length));
    if (edit.base.revision < editor.revision && (edit.text === edit.base.yaml || edit.text === editor.yaml)) return fresh(cursor);
    return { base: { revision: edit.base.revision, yaml: edit.base.yaml }, text: edit.text, cursor };
}

/**
 * What the portal's workflow pane shows for one session, from the state the controller loaded: its definition, node
 * views (the projection), status and read problems. Pure; never throws.
 */
export function workflowSessionProjection({ session = null, events = EMPTY_EVENTS, view = {}, sessionsById = null } = {}) {
    const safeView = view && typeof view === "object" ? view : {};
    const list = Array.isArray(events) ? events : EMPTY_EVENTS;
    const { readModel, readModelAfterSeq, workflowModel, error, selectedRunId } = workflowReadModelView(safeView);
    const sessionName = id => sessionTitle(sessionsById, id);
    let flow = null;
    if (safeView.definition || readModel || workflowModel) {
        const sessionModel = workflowSessionModel(sessionsById?.[session?.parentSessionId] ?? null);
        flow = projectWorkflow({
            definition: safeView.definition,
            readModel,
            workflowModel,
            selectedRunId,
            events: list,
            readModelAfterSeq,
            olderHistory: safeView.olderHistory ?? null,
            sessionName,
            sessionModel,
        });
    }
    const definition = flow ? flow.definition : null;
    const nodes = flow ? flow.nodes : [];
    const terminal = list.findLast(event => ["workflow.completed", "workflow.failed", "workflow.cancelled"].includes(event?.eventType));
    const status = flow ? flow.status.label : workflowRunStateWord(terminal?.eventType.slice("workflow.".length)
        || (["completed", "failed", "cancelled"].includes(session?.status) ? session.status : session?.status || "running"));
    const runPicker = flow ? workflowRunPickerModel({
        workflowModel,
        selectedRunId,
        ownModelLoaded: readModel != null,
        error,
        tests: workflowTestRunsShown(readModel ?? workflowModel),
    }) : null;
    const runCommand = safeView.runCommand ?? null;
    const runControls = flow ? workflowRunControls(readModel, runCommand) : null;
    const runNotice = flow ? workflowRunCommandNotice(runCommand) : null;
    const runVariables = flow ? workflowRunVariables(readModel, runCommand) : null;
    const draftEditor = flow ? workflowDraftEditor(readModel ?? workflowModel, runCommand) : null;
    const draftBuffer = workflowDraftBuffer(safeView.draftEdit, draftEditor);
    const draftEdit = draftBuffer ? workflowDraftEdit(draftBuffer.base, draftBuffer.text,
        draftBuffer.base.revision > draftEditor.revision ? { ...draftEditor, revision: draftBuffer.base.revision } : draftEditor) : null;
    const publication = flow ? workflowDefinitionControls(readModel ?? workflowModel, runCommand) : null;
    const testControls = flow ? workflowTestControls(readModel ?? workflowModel, runCommand) : null;
    const testResponder = flow ? workflowTestResponder(readModel, runCommand) : null;
    return {
        definition, nodes, flow, status, runPicker, sessionName, runControls, runCommand: flow ? runCommand : null, runNotice, runVariables,
        runReadModel: flow ? readModel ?? null : null,
        draftEditor, draftBuffer, draftEdit, publication, testControls, testResponder, definitionModel: flow ? readModel ?? workflowModel ?? null : null,
        selectedExecution: isPlainRecord(safeView.selectedExecution) ? safeView.selectedExecution : null,
        executionValues: isPlainRecord(safeView.executionValues) ? safeView.executionValues : null,
        kvRevisions: isPlainRecord(safeView.kvRevisions) ? safeView.kvRevisions : null,
        kvCompare: isPlainRecord(safeView.kvCompare) ? safeView.kvCompare : null,
        revisionCompare: isPlainRecord(safeView.revisionCompare) ? safeView.revisionCompare : null,
        definitionRevisions: isPlainRecord(safeView.definitionRevisions) ? safeView.definitionRevisions : null,
        name: definition?.name || String(session?.title || "").replace(/^Workflow: /, "") || "Workflow",
        spawnedBy: flow?.spawnedBy ?? null,
        banners: flow?.banners || [],
        readError: error,
        loading: Boolean(safeView.loading) && !definition,
        error: typeof safeView.error === "string" && safeView.error ? safeView.error : null,
        noGraph: Boolean(flow && !flow.definition),
        events: list,
    };
}

/**
 * The states in graph order: by layer, as the portal lays the graph out (a loop is one layer), then by position in a
 * layer, each with its layer. Pure; an empty list without a definition.
 */
export function workflowGraphOrder(definition) {
    const states = Array.isArray(definition?.states) ? definition.states : [];
    if (!states.length) return [];
    let positions;
    try { positions = layoutWorkflowGraph(definition, 640).positions; } catch { positions = null; }
    if (!positions) return states.map((node, index) => ({ id: node.id, layer: index }));
    const rows = [...new Set(states.map(node => positions.get(node.id)?.y ?? 0))].sort((a, b) => a - b);
    return states
        .map((node, index) => ({ id: node.id, index, box: positions.get(node.id) || { x: 0, y: 0 } }))
        .sort((a, b) => (a.box.y - b.box.y) || (a.box.x - b.box.x) || (a.index - b.index))
        .map(item => ({ id: item.id, layer: rows.indexOf(item.box.y) }));
}

function transitionsOf(node, layers) {
    const routes = Object.entries(node.next || {}).map(([label, target]) => ({
        label, target, kind: workflowRouteKind(node, label),
        loop: layers.has(target) && layers.has(node.id) && layers.get(target) <= layers.get(node.id),
    }));
    if (node.type === "parallel" && Array.isArray(node.namedBranches)) {
        for (const branch of node.namedBranches) {
            if (typeof branch?.initial === "string") routes.push({ label: branch.name, target: branch.initial, kind: "branch", lane: branch.name, loop: false });
        }
    } else if (node.type === "parallel" && typeof node.body?.initial === "string") {
        routes.push({ label: "each item", target: node.body.initial, kind: "branch", loop: false });
    }
    return routes;
}

function occurrencesOf(node) {
    if (node.kind !== "agent" || !Array.isArray(node.executions)) return [];
    return node.executions
        .filter(execution => typeof execution?.agent?.childSessionId === "string" && execution.agent.childSessionId)
        .map(execution => ({
            ordinal: execution.ordinal ?? null,
            status: execution.status ?? null,
            outcome: execution.outcome ?? null,
            resultKind: execution.resultKind ?? null,
            childSessionId: execution.agent.childSessionId,
        }));
}

function groupedOrder(entries) {
    const ids = new Set(entries.map(entry => entry.id));
    const bodies = new Map();
    for (const entry of entries) {
        const parallel = entry.node?.parallel;
        if (typeof parallel !== "string" || parallel === entry.id || !ids.has(parallel)) continue;
        if (!bodies.has(parallel)) bodies.set(parallel, []);
        bodies.get(parallel).push(entry);
    }
    if (!bodies.size) return entries;
    for (const [parallel, list] of bodies) {
        const lanes = entries.find(entry => entry.id === parallel)?.node?.namedBranches;
        if (!Array.isArray(lanes)) continue;
        const rank = new Map(lanes.map((lane, index) => [lane.name, index]));
        list.sort((a, b) => (rank.get(a.node.branchName) ?? lanes.length) - (rank.get(b.node.branchName) ?? lanes.length));
    }
    const out = [];
    for (const entry of entries) {
        if (typeof entry.node?.parallel === "string" && bodies.has(entry.node.parallel)) continue;
        out.push(entry);
        if (bodies.has(entry.id)) out.push(...bodies.get(entry.id));
    }
    return out;
}

/**
 * The workflow states in graph order, with a parallel step's branch steps grouped directly after it. Pure.
 */
export function workflowViewNodes(projection) {
    const order = workflowGraphOrder(projection?.definition);
    const layers = new Map(order.map(item => [item.id, item.layer]));
    const byId = new Map((projection?.nodes || []).map(node => [node.id, node]));
    const nodes = [];
    for (const { id, layer } of order) {
        const node = byId.get(id);
        if (!node) continue;
        nodes.push({
            id, layer, node,
            initial: id === projection.definition?.initial,
            label: node.label,
            stateLabel: node.stateLabel,
            state: STATE_GLYPHS[node.state] ? node.state : "idle",
            runs: Number(node.runs) || 0,
            partial: Boolean(node.partial),
            transitions: transitionsOf(node, layers),
            occurrences: occurrencesOf(node),
        });
    }
    return groupedOrder(nodes);
}

/** The state shown first: the pending state, else the initial state, else the first. */
export function workflowViewDefaultNode(projection, nodes) {
    const ids = new Set(nodes.map(entry => entry.id));
    const pending = nodes.find(entry => entry.node.pending);
    return (pending && pending.id) || (ids.has(projection?.definition?.initial) ? projection.definition.initial : nodes[0]?.id ?? null);
}

/** The session's projection from the state the controller loaded (its events and workflow view). */
export function workflowViewProjectionFor(state, sessionId) {
    const session = sessionId ? state?.sessions?.byId?.[sessionId] || null : null;
    const history = sessionId ? state?.history?.bySessionId?.get?.(sessionId) || null : null;
    return workflowSessionProjection({
        session,
        events: history?.events || EMPTY_EVENTS,
        view: state?.ui?.workflowViews?.[sessionId] || {},
        sessionsById: state?.sessions?.byId ?? null,
    });
}

/**
 * Where the open workflow view stands: its session's projection, the states in order, the selected state and the
 * chosen occurrence of an agent state (its child session). Null unless the workflow view is open. Pure.
 */
export function selectWorkflowViewSelection(state) {
    const modal = state?.ui?.modal;
    if (!modal || modal.type !== "workflowView") return null;
    const projection = workflowViewProjectionFor(state, modal.sessionId);
    const nodes = workflowViewNodes(projection);
    const selectedId = nodes.some(entry => entry.id === modal.selectedNodeId) ? modal.selectedNodeId : workflowViewDefaultNode(projection, nodes);
    const selectedIndex = Math.max(0, nodes.findIndex(entry => entry.id === selectedId));
    const selected = nodes[selectedIndex] || null;
    const occurrences = selected?.occurrences || [];
    const occurrenceIndex = occurrences.length ? Math.max(0, Math.min(Number(modal.occurrenceIndex) || 0, occurrences.length - 1)) : 0;
    return {
        modal, projection, nodes, selectedIndex, selected, occurrences, occurrenceIndex,
        occurrence: occurrences[occurrenceIndex] || null,
        sessionsById: state?.sessions?.byId ?? null,
    };
}

function runControlAbsentReason(model, controls, operation) {
    if (!isPlainRecord(model)) return "The shown Workflow is not loaded yet.";
    if (!isPlainRecord(model.run)) return "No Workflow is shown.";
    if (!isPlainRecord(model.personCommands)) return "This deployment takes no Workflow commands from people.";
    const offered = Array.isArray(model.personCommands.operations) && model.personCommands.operations.includes(operation);
    if (!offered) return controls?.restriction ?? "This Workflow does not take it from people.";
    const status = typeof model.run.status === "string" ? model.run.status : null;
    if (ENDED_RUN_STATUSES.has(status)) return `This Workflow has ended: ${workflowRunStateWord(status)}.`;
    if (isPlainRecord(model.run.stop)) return "This Workflow is canceling; only cancel applies.";
    if (operation === "resume") return "This Workflow is not paused.";
    if (operation === "pause" && status === "paused") return "This Workflow is already paused.";
    return `This Workflow is ${workflowRunStateWord(status) ?? "Not certain"}.`;
}

export function workflowViewRunControlFor(selection, operation) {
    const label = Object.hasOwn(RUN_CONTROL_LABELS, operation) ? RUN_CONTROL_LABELS[operation] : null;
    if (!label) return { ok: false, reason: "That is not a control." };
    const projection = selection?.projection ?? null;
    const controls = projection?.runControls ?? null;
    const control = controls?.controls.find(item => item.operation === operation) ?? null;
    if (control?.enabled) return { ok: true, operation, runId: controls.runId };
    if (control) return { ok: false, reason: `${label} is not available now. ${control.title}` };
    return { ok: false, reason: `${label} is not available for this Workflow. ${runControlAbsentReason(projection?.runReadModel ?? null, controls, operation)}` };
}

export function workflowViewVariablesFor(selection) {
    const projection = selection?.projection ?? null;
    const variables = projection?.runVariables ?? null;
    if (!variables) {
        const model = projection?.runReadModel ?? null;
        const why = !isPlainRecord(model) ? "The shown Workflow is not loaded yet." : !isPlainRecord(model.run) ? "No Workflow is shown."
            : !isPlainRecord(model.personCommands) ? "This deployment takes no Workflow commands from people." : "The shown Workflow's status is not known.";
        return { ok: false, reason: `Variables not saved: ${why}` };
    }
    if (!variables.editable) return { ok: false, reason: `Variables not saved: ${variables.reason}` };
    if (variables.busy) return { ok: false, reason: "Variables not saved: another command for this Workflow is being sent." };
    return { ok: true, runId: variables.runId };
}

export function workflowViewDraftRefusal(selection) {
    const projection = selection?.projection ?? null;
    if (projection?.draftEditor) return null;
    const model = projection?.definitionModel ?? null;
    const commands = isPlainRecord(model?.personCommands) ? model.personCommands : null;
    const offered = Array.isArray(commands?.operations) && commands.operations.includes("replace_definition");
    const viewer = isPlainRecord(commands?.viewer) ? commands.viewer : null;
    const why = !isPlainRecord(model) ? "The Workflow is not loaded yet."
        : !commands ? "This deployment takes no Workflow commands from people."
            : model.definition?.state === "published" ? "The definition no longer changes. A new version needs a new Workflow."
                : model.definition?.state !== "draft" ? "The definition no longer changes."
                    : !offered ? workflowRestrictionText(commands) ?? "This Workflow takes no YAML changes from people."
                        : viewer?.allowed === false ? (typeof viewer.reason === "string" && viewer.reason ? viewer.reason : "You cannot command this Workflow.")
                            : "Its YAML is not given to you.";
    return `Draft not saved: ${why}`;
}

export const WORKFLOW_PUBLICATION_KEYS = Object.freeze({ publish_and_start: "ctrl-r", start: "ctrl-r" });
const startControls = controls => (Array.isArray(controls) ? controls.filter(control => control?.operation !== "publish") : []);

function workflowPublicationChosenModels(projection) {
    const candidates = [
        projection?.definitionModel?.run?.agentModels,
        projection?.runReadModel?.run?.agentModels,
        projection?.definitionModel?.agentModels,
    ];
    for (const candidate of candidates) if (isPlainRecord(candidate)) return candidate;
    const fromNodes = {};
    for (const node of Array.isArray(projection?.nodes) ? projection.nodes : []) {
        const model = node?.kind === "decision" ? node?.model?.qualified : null;
        if (typeof node?.id === "string" && typeof model === "string" && model) fromNodes[node.id] = { model };
    }
    return Object.keys(fromNodes).length ? fromNodes : null;
}

export function workflowPublicationDecision(projection, capability = null, previous = null, { revision = null } = {}) {
    const chosen = previous === null ? workflowPublicationChosenModels(projection) : null;
    const models = workflowDecisionStartModels(projection?.definition?.states, { capability, chosen });
    const selection = reconcileWorkflowDecisionOverrideSelection(models, previous, { revision });
    const bindings = workflowDecisionOverrideMap(models, selection.values);
    const normalized = normalizeWorkflowDecisionCapability(capability);
    const unavailable = models.find(entry => entry.available !== true) ?? null;
    const reason = unavailable
        ? unavailable.reason ?? workflowDecisionUnavailableText(normalized)
        : null;
    return {
        models,
        selection,
        bindings,
        available: unavailable === null,
        reason,
        stale: models.flatMap(entry => selection.stale[entry.id]
            ? [{ id: entry.id, model: selection.stale[entry.id], defaultModel: entry.defaultModel ?? normalized.defaultModel }]
            : []),
    };
}

export function workflowPublicationPin(publication) {
    if (!isPlainRecord(publication)) return null;
    return publication.state === "draft"
        ? { state: "draft", revision: publication.revision ?? null, definitionHash: publication.definitionHash ?? null }
        : { state: "published", revision: publication.publishedRevision ?? null, definitionHash: publication.publishedDefinitionHash ?? null };
}

function samePin(a, b) {
    return isPlainRecord(a) && isPlainRecord(b) && a.state === b.state && a.revision === b.revision && a.definitionHash === b.definitionHash;
}

export function workflowPublicationChange(pin, publication) {
    const current = workflowPublicationPin(publication);
    if (samePin(pin, current)) return null;
    const was = `revision ${pin?.revision ?? "not known"}`;
    if (!current) return "The Workflow can no longer be started here, so nothing is sent. Esc goes back.";
    if (pin?.state === "draft" && current.state === "published") {
        return `Someone else made ${was} final meanwhile, so nothing is sent for this form. ctrl-l shows the Workflow as it is now.`;
    }
    return `The Workflow now shows revision ${current.revision ?? "not known"}; this review is of ${was}, so nothing is sent for it. ctrl-l reviews revision ${current.revision ?? "not known"}.`;
}

export function workflowPublicationConfirm(operation, pin, publication, args = {}) {
    const name = [publication?.name, publication?.semver].filter(Boolean).join(" ") || "this Workflow";
    const what = `revision ${pin?.revision ?? "not known"} of ${name}`;
    const given = ` with inputs ${jsonPreview(args?.inputs ?? {})}${args?.vars !== undefined ? ` and initial variables ${jsonPreview(args.vars)}` : ""}`;
    if (operation === "publish") {
        return {
            title: `Publish Revision ${pin?.revision ?? ""}`.trim(),
            confirmLabel: "Publish",
            message: `Publish ${what}? It no longer changes afterwards, and it does not start. Publication approves no repository write and grants no tool.`,
        };
    }
    if (operation === "publish_and_start") {
        return {
            title: `Start Revision ${pin?.revision ?? ""}`.trim(),
            confirmLabel: "Start",
            message: `Start ${what}${given}? This revision no longer changes after it starts, and its effects are real.`,
        };
    }
    return {
        title: `Start Revision ${pin?.revision ?? ""}`.trim(),
        confirmLabel: "Start",
        message: `Start ${what}${given}? Its effects are real.`,
    };
}

export function workflowViewPublicationRefusal(selection, capability = null) {
    const projection = selection?.projection ?? null;
    const publication = projection?.publication ?? null;
    if (startControls(publication?.controls).length) {
        const revision = publication.state === "draft" ? publication.revision : publication.publishedRevision;
        const decision = workflowPublicationDecision(projection, capability, null, { revision });
        return decision.available ? null : `Start refused: ${decision.reason}`;
    }
    const model = projection?.definitionModel ?? null;
    const why = !isPlainRecord(model) ? "The Workflow is not loaded yet."
        : !isPlainRecord(model.personCommands) ? "This deployment takes no Workflow commands from people."
            : !publication ? `The definition is ${typeof model.definition?.state === "string" && model.definition.state ? model.definition.state : "in no known state"}.`
                : publication.note ?? "This Workflow takes no Start from people.";
    return `Start refused: ${why}`;
}

export function workflowTestPin(tests) {
    if (!isPlainRecord(tests)) return null;
    return { state: tests.state, revision: tests.revision ?? null, definitionHash: tests.definitionHash ?? null };
}

export function workflowTestChange(pin, tests) {
    const current = workflowTestPin(tests);
    if (current && isPlainRecord(pin) && current.revision === pin.revision && current.definitionHash === pin.definitionHash) return null;
    if (!current) return "The Workflow can no longer be tested here, so nothing is sent. Esc goes back.";
    return `The Workflow now shows revision ${current.revision ?? "not known"}; this review is of `
        + `revision ${pin?.revision ?? "not known"}, so nothing is sent for it. ctrl-l reviews revision ${current.revision ?? "not known"}.`;
}

export function workflowTestConfirm(pin, tests, args = {}) {
    const name = [tests?.name, tests?.semver].filter(Boolean).join(" ") || "this Workflow";
    const real = args?.agentMode === "real";
    const what = `${pin?.state === "draft" ? "draft " : ""}revision ${pin?.revision ?? "not known"} of ${name}`;
    const scenario = typeof args?.scenario === "string"
        ? `, scenario '${args.scenario.length > CONFIRM_SCENARIO_LIMIT ? `${args.scenario.slice(0, CONFIRM_SCENARIO_LIMIT - 1)}…` : args.scenario}'` : "";
    const given = `inputs ${jsonPreview(args?.inputs ?? {})}${args?.vars !== undefined ? `, initial variables ${jsonPreview(args.vars)}` : ""}${scenario}`;
    return {
        title: "Start Test Run",
        confirmLabel: "Start Test",
        message: `Start a test of ${what} with ${real ? "real agents, which spend model tokens" : "mocked agents: the parent answers for each agent node"}; `
            + `${given}? ${WORKFLOW_TEST_NOTICE_TEXT}${real ? ` ${WORKFLOW_TEST_REAL_AGENT_NOTICE_TEXT}` : ""} The Workflow is not changed.`,
    };
}

export function workflowViewTestRefusal(selection) {
    const projection = selection?.projection ?? null;
    if (projection?.testControls) return null;
    const model = projection?.definitionModel ?? null;
    const commands = isPlainRecord(model?.personCommands) ? model.personCommands : null;
    const offered = Array.isArray(commands?.operations) && commands.operations.includes("test");
    const why = !isPlainRecord(model) ? "The Workflow is not loaded yet."
        : !commands ? "This deployment takes no Workflow commands from people."
            : model.definition?.state === "published" ? WORKFLOW_TEST_NEEDS_DRAFT_TEXT
                : !offered ? workflowRestrictionText(commands) ?? "This Workflow takes no test from people."
                    : `The definition is ${typeof model.definition?.state === "string" && model.definition.state ? model.definition.state : "in no known state"}.`;
    return `Test not started: ${why}`;
}

export const WORKFLOW_TEST_ANSWER_KINDS = Object.freeze(["success", "error", "cancel"]);

function testRunAbsentReason(projection, what) {
    const responder = projection?.testResponder ?? null;
    if (responder) {
        if (responder.reason) return responder.reason;
        if (what === "answer" && responder.respond) return "No call of this test waits for an answer.";
        return what === "answer" ? "This Workflow takes no test answers from people." : "This Workflow takes no clock advances from people.";
    }
    const model = projection?.runReadModel ?? null;
    if (!isPlainRecord(model)) return "The shown Workflow is not loaded yet.";
    if (!isPlainRecord(model.run)) return "Nothing is shown; ←→ chooses a test.";
    if (model.run.mode !== "test") return "The Workflow is shown, not a test; ←→ chooses a test.";
    if (!isPlainRecord(model.personCommands)) return "This deployment takes no Workflow commands from people.";
    return workflowRestrictionText(model.personCommands) ?? "This Workflow takes no test answers or clock advances from people.";
}

export function workflowViewTestAnswerRefusal(selection) {
    const responder = selection?.projection?.testResponder ?? null;
    if (responder?.respond && responder.waiting.length) return null;
    return `Test answer refused: ${testRunAbsentReason(selection?.projection ?? null, "answer")}`;
}

export function workflowViewTestClockRefusal(selection) {
    const responder = selection?.projection?.testResponder ?? null;
    if (responder?.advance) return null;
    return `Clock advance refused: ${testRunAbsentReason(selection?.projection ?? null, "clock")}`;
}

function visitPlace(node, execution) {
    const place = typeof execution?.id === "string" ? node?.where?.[execution.id] : null;
    return place && typeof place.label === "string" ? ` · ${place.label}` : "";
}

export function workflowViewExecutionStep(selection, delta) {
    const node = selection?.selected?.node ?? null;
    if (!node) return { ok: false, selection: null, status: "This node's visits have no results of their own here" };
    const executions = Array.isArray(node.executions) ? node.executions : [];
    if (!executions.length) return { ok: false, selection: null, status: "No visit of this node is loaded" };
    const runId = selection.projection.flow?.runId ?? null;
    const shown = workflowShownExecution(node, runId, selection.projection.selectedExecution);
    const target = shown.index + (delta > 0 ? 1 : -1);
    if (delta < 0 && target < 0) {
        return shown.chosen ? { ok: true, selection: null, status: "Showing the latest result again" } : { ok: false, selection: null, status: "No newer visit" };
    }
    if (target >= executions.length) return { ok: false, selection: null, status: "No older visit loaded" };
    const execution = executions[target];
    if (typeof execution?.id !== "string" || !execution.id) return { ok: false, selection: null, status: "That visit cannot be shown" };
    const bound = typeof node.parallel === "string" ? { parallelExecutionId: node.parallelVisitId ?? null } : {};
    return {
        ok: true,
        selection: { runId, stateId: node.id, executionId: execution.id, ...bound },
        status: `Showing visit ${Number.isSafeInteger(execution.ordinal) ? execution.ordinal : "—"}${visitPlace(node, execution)}`,
    };
}

/** The child session id opened on the currently selected node (agent occurrence or newest spawned child). */
export function workflowViewChildSessionId(selection) {
    return selection?.occurrence?.childSessionId
        ?? (selection?.selected?.node?.kind === "spawn" ? selection.selected.node.children?.[0]?.workflowId ?? null : null);
}

/**
 * The note a read-only composer shows when the session's input policy (normalizeWorkflowInputPolicy) refuses prompts
 * and the server sent no reason.
 */
export const WORKFLOW_INPUT_DENIED_TEXT = "This session runs a node of a Workflow. People cannot send it prompts, answers or instructions. Message the parent agent instead.";

export function workflowInputNoteText(reason, _controllingSessionId, ownerTitle = null) {
    const title = typeof ownerTitle === "string" && ownerTitle.trim() ? ownerTitle.trim() : null;
    const given = typeof reason === "string" && reason.trim() ? reason.trim() : null;
    if (title) return given ? `${given} To change this, message ${bounded(title, 60)}.` : `Read-only. To change this, message ${bounded(title, 60)}.`;
    return given ?? WORKFLOW_INPUT_DENIED_TEXT;
}

/**
 * What a person may send to a session, as the server reports it: getWorkflowInputPolicy's answer (direct
 * transport), or the session access the Web API reports (canSendPrompt, canAnswer, canSteer and workflowInput, present
 * only when refused). Anything else is null (unknown: the composer stays, and the server refuses what it must). Pure.
 */
export function normalizeWorkflowInputPolicy(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const detail = value.workflowInput && typeof value.workflowInput === "object" ? value.workflowInput : value;
    const text = field => typeof field === "string" && field ? field : null;
    return {
        canSendPrompt: value.canSendPrompt !== false,
        canAnswer: value.canAnswer !== false,
        canSteer: value.canSteer !== false,
        reason: text(detail.reason),
        workflowSessionId: text(detail.workflowSessionId),
        controllingSessionId: text(detail.controllingSessionId),
    };
}

export function workflowInputPolicyApplies(state, sessionId) {
    const byId = state?.sessions?.byId || {};
    const session = sessionId ? byId[sessionId] : null;
    if (!session || session.isGroup || session.sessionKind === "workflow" || !session.parentSessionId) return false;
    const seen = new Set([sessionId]);
    let parentId = session.parentSessionId;
    for (let hops = 0; parentId && hops < 32; hops++) {
        if (seen.has(parentId)) return true;
        seen.add(parentId);
        const parent = byId[parentId];
        if (!parent) return true;
        if (parent.sessionKind === "workflow") return true;
        parentId = parent.parentSessionId || null;
    }
    return Boolean(parentId);
}

/** The read-only composer's note for a session whose recorded input policy refuses prompts, or null. Pure. */
export function selectWorkflowInputNote(state, sessionId) {
    const policy = sessionId ? state?.ui?.workflowInputPolicies?.[sessionId] : null;
    if (!policy || policy.canSendPrompt !== false) return null;
    const owner = policy.controllingSessionId ? state?.sessions?.byId?.[policy.controllingSessionId] ?? null : null;
    return workflowInputNoteText(policy.reason, policy.controllingSessionId, owner?.title ?? null);
}

export const WORKFLOW_INPUT_CHECKING_TEXT = "Checking whether you can send messages here…";
export const WORKFLOW_INPUT_CHECK_FAILED_TEXT = "Could not check whether you can send messages here.";

export function selectWorkflowInputCheck(state, sessionId) {
    if (!sessionId || state?.ui?.workflowInputPolicies?.[sessionId]) return null;
    const phase = state?.ui?.workflowInputChecks?.[sessionId];
    return phase === "checking" || phase === "failed" ? phase : null;
}
