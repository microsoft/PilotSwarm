/**
 * The Node panel's summary (owner feedback 2026-11-06, finding 7: "There isn't much useful information in this box. I
 * don't know what I'm looking at."): what a node does in one sentence, where it is now in one line, how often it ran,
 * its last result as readable text, what an agent node's agent is told and how its session works, and where each outcome
 * goes in words. One model for the portal and the TUI; plain words, no engine words ("runtime error route"), and no fact
 * said twice. Pure: `now` only decides whether a time shows its date.
 */
import { shortSessionId } from "./formatting.js";
import { compareWorkflowVisitRank, formatSeconds, workflowDoneWords, workflowEndWords, workflowVisitScope, workflowAgentSessionMode, workflowAgentTask, workflowAgentTools, workflowAgentToolsTitle, workflowRouteKind, workflowSenderText } from "./workflow-view.js";
import { workflowErrorLeavesOut, workflowServerErrorWords } from "./workflow-error-words.js";
import { workflowDecisionSummary } from "./workflow-decision.js";
import { workflowAskAnswerWords, workflowDuration, workflowErrorRouteWords, workflowFailureDetail, workflowOutcomeWord, workflowRunsText, workflowClock, workflowTimeTitle } from "./workflow-words.js";

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = value => (typeof value === "string" && value.trim() ? value.trim() : null);
const timeOf = value => (typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN);

/** A time as a node's status line says it: the reader's clock and zone, "21:37 PST" (workflowClock). */
export function workflowNodeClock(value, now = Date.now()) {
    const ms = timeOf(value);
    return Number.isFinite(ms) ? workflowClock(ms) : null;
}

/**
 * Review R5: an approval still waiting, in one line. "You or the session can answer" only for a viewer who can answer it;
 * anyone else (or a replay) reads a neutral line.
 */
export function workflowApprovalWaiting(deadline, { mayAnswer = false } = {}) {
    const due = deadline ? workflowClock(deadline) : null;
    return mayAnswer ? line("Waiting for you", due ? `due ${due}` : null, "You or the session can answer")
        : line("Waiting for an answer", due ? `due ${due}` : null);
}

/** Review R5: who answered, from the masked actor: "by a person · Ada", "by this session", "by another session". */
export function workflowApprovalBy(actor) {
    if (!isRecord(actor)) return null;
    if (actor.by === "this session") return "by this session";
    if (actor.by === "another session") return "by another session";
    if (actor.by === "system") return text(actor.name) ? `by the system · ${text(actor.name)}` : "by the system";
    const name = text(actor.name) ?? text(actor.displayName) ?? text(actor.display);
    return name ? `by a person · ${name}` : "by a person";
}

/**
 * Review R5: an ended approval, in one line: { verdict: "Approved", rest: "by a person · Ada · 19:33 PST", title, reason }.
 * Null while it waits. Its full time is the title.
 */
export function workflowApprovalAnswered(approval) {
    if (!isRecord(approval) || !text(approval.status) || approval.status === "pending") return null;
    const verdict = { approved: "Approved", rejected: "Rejected", timed_out: "Timed out", cancelled: "Canceled" }[approval.status]
        ?? approval.status.replace(/_/g, " ").replace(/^./, c => c.toUpperCase());
    const decision = isRecord(approval.decision) ? approval.decision : null;
    const at = decision?.decidedAt ?? null;
    return { verdict, rest: line(workflowApprovalBy(decision?.decidedBy), at ? workflowClock(at) : null),
        title: at ? workflowTimeTitle(at) : null, reason: text(decision?.reason) };
}

/** A duration (workflowDuration): "820 ms", "4 s", "2 min 5 s", "1 h 3 min". */
export const workflowNodeDuration = workflowDuration;

/** The first sentence of a prompt, on one line, at most `max` characters. */
export function workflowFirstSentence(value, max = 140) {
    const line = text(value)?.replace(/\s+/g, " ");
    if (!line) return null;
    const end = line.search(/[.!?](\s|$)/);
    const sentence = end >= 0 ? line.slice(0, end + 1) : line;
    return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

const party = value => (value === "parent" ? "the parent session" : value === null || value === undefined ? "any permitted sender"
    : typeof value === "string" && value.includes("${") ? `the session in ${value}` : `session ${shortSessionId(String(value))}`);
/** "a" or "an" before a word (a message type, read as written). */
const an = word => `${/^[aeiou]/i.test(String(word ?? "")) ? "an" : "a"} ${word}`;
const seconds = value => (typeof value === "number" ? formatSeconds(value) : value === undefined || value === null ? null : `the time in ${value}`);

/** The name of the named branch a step is in, or null (a For each's step, or a step outside a parallel step). */
const branchNameOf = node => (typeof node?.branchName === "string" && node.branchName ? node.branchName : null);

/** What a node does, in one sentence: the definition's own description when it has one, else from its kind and fields. */
export function workflowNodeWhat(node) {
    const described = text(node?.about?.description);
    if (described) return described;
    const kind = node?.kind ?? (node?.type === "messaging" ? node.mode : node?.type);
    switch (kind) {
        case "agent": {
            if (node.invoke?.source === "agent") return `Asks agent ${workflowAgentTask(node)} to do its task with the node's input.`;
            const first = workflowFirstSentence(node.about?.prompt);
            return first ? `Asks an agent: “${first}”` : "Asks an agent to do the task in its prompt.";
        }
        case "decision": {
            const first = workflowFirstSentence(node.question?.instructions);
            return first ? `Runs a Decision model: “${first}”` : "Runs a Decision model and routes its semantic result.";
        }
        case "spawn":
            return typeof node.definition === "string" && node.definition
                ? `Starts child Workflow ${node.definition}${Number.isSafeInteger(node.revision) ? ` (revision ${node.revision})` : ""}.`
                : "Starts a child Workflow.";
        case "script": return `Runs the script ${node.id}${Number.isFinite(node.timeoutSeconds) ? `, for at most ${formatSeconds(node.timeoutSeconds)}` : ""}.`;
        case "approval": return `Asks the Workflow owner: ${node.question ?? "Read the proposal and decide."}`;
        case "wait": return typeof node.seconds === "number" ? `Waits ${formatSeconds(node.seconds)}.`
            // Stage 2.4: a clock wait waits until a time of day, a weekday or a day of the month, in its time zone.
            : typeof node.until === "string" ? `Waits until ${node.until}.`
            : `Waits for ${seconds(node.seconds) ?? "a time"}.`;
        case "send": return `Sends ${an(node.contract)} message to ${party(node.recipient)}.`;
        case "request": {
            const limit = seconds(node.timeoutSeconds);
            return `Asks ${party(node.recipient)} ${an(node.contract)} question and waits${limit ? ` up to ${limit}` : ""} for the answer.`;
        }
        case "receive": {
            const limit = seconds(node.waitSeconds);
            const total = seconds(node.waitTotalSeconds);
            const target = Array.isArray(node.contract) ? node.contract.join(" or ") : an(node.contract);
            const budget = limit ? `, for at most ${limit}` : total ? `, for at most ${total} total` : "";
            return `Waits for ${target} message from ${party(node.from)}${budget}.`;
        }
        // Named branches by their names, and a named branch's end.
        case "parallel": return Array.isArray(node.namedBranches)
            ? `Runs its branches (${node.namedBranches.map(item => item.name).join(", ")}) ${node.concurrency >= node.namedBranches.length ? "all at once"
                : node.concurrency > 1 ? `up to ${node.concurrency} at a time` : "one at a time"}, then joins them.`
            : `Runs its nodes for each item, ${node.concurrency > 1 ? `up to ${node.concurrency} at a time` : "one at a time"}, then joins them.`;
        case "terminal": return `Ends ${typeof node.parallel !== "string" ? "the Workflow" : branchNameOf(node) ? `branch ${branchNameOf(node)}` : "the item"}: `
            + `${workflowOutcomeWord(node.outcome)}.`;
        default: return null;
    }
}

/**
 * What a node does, as its details show it (Portal and TUI alike): workflowNodeWhat, unless it only repeats the head
 * ("Waits 20 s.", "Sends a Note@1 message to …", "Ends the Workflow: failed."; review UX-A2, UX C2 ruling 12). An authored
 * description is always kept. Null when nothing is left to say.
 */
export function workflowNodeWhatShown(node) {
    const what = workflowNodeWhat(node);
    if (!what || text(node?.about?.description)) return what;
    const kind = node?.kind ?? (node?.type === "messaging" ? node.mode : node?.type);
    const stub = kind === "wait" || kind === "send" || (kind === "terminal" && /^Ends the Workflow: /.test(what));
    return stub ? null : what;
}

/**
 * A result preview as people read it (owner: "the fact text, not only 'produced'"): a string as itself; an object with
 * one text field as that text; a few plain fields as "name: value" lines; anything else as indented JSON. A preview that
 * was cut short is shown as it arrived and says so. Null for no value.
 */
export function workflowReadableValue(preview) {
    if (preview === undefined || preview === null || preview === "") return null;
    const raw = typeof preview === "string" ? preview : JSON.stringify(preview);
    let value;
    try { value = JSON.parse(raw); } catch { return { text: raw, truncated: raw.endsWith("…") }; }
    if (value === null) return null;
    if (typeof value === "string") return { text: value, truncated: false };
    if (typeof value !== "object") return { text: String(value), truncated: false };
    if (!Array.isArray(value)) {
        const entries = Object.entries(value);
        if (entries.length === 1 && typeof entries[0][1] === "string") return { text: entries[0][1], truncated: false };
        if (entries.length > 0 && entries.length <= 6 && entries.every(([, item]) => item === null || typeof item !== "object")) {
            return { text: entries.map(([key, item]) => `${key}: ${typeof item === "string" ? item : JSON.stringify(item)}`).join("\n"), truncated: false };
        }
    }
    return { text: JSON.stringify(value, null, 2), truncated: false };
}

/**
 * The visit whose result is shown (review UI-3): the given one when it ended; else the selected item's own latest ended
 * visit when the caller names it (`ended`, null: none yet); none for a step its item's visit has not reached; for a
 * For each step with no item chosen, the latest ended visit of the For each's shown visit (the view's `result`, never an
 * earlier visit's); else, for a step outside a For each, its latest ended visit (by visit number: they count in one scope).
 */
function lastEnded(node, execution, ended = undefined) {
    if (node?.notReached) return null;
    if (execution?.status === "completed") return execution;
    if (ended !== undefined) return ended?.status === "completed" ? ended : null;
    if (typeof node?.parallel === "string") return node.result?.status === "completed" ? node.result : null;
    const done = (Array.isArray(node?.executions) ? node.executions : []).filter(item => item?.status === "completed");
    return done.reduce((best, item) => (!best || compareWorkflowVisitRank(item, best) > 0 ? item : best), null);
}

/** Words joined as a Workflow value is: "Running · since 17:40 PST · due 17:41 PST" (an empty part is left out). */
const line = (...parts) => parts.filter(Boolean).join(" · ");

/**
 * The status line's tooltip, its times in full ("since 2026-11-28 17:40:04 PST · due …"), or null when it says no time.
 */
export function workflowNodeNowTitle(node, execution) {
    if (!execution || node?.notReached) return null;
    const full = value => (value ? workflowTimeTitle(value) : null);
    if (execution.status === "pending") {
        const due = execution.deadline ?? (node?.kind === "approval" ? execution.approval?.deadlineAt ?? null : null);
        return line(execution.enteredAt ? `since ${full(execution.enteredAt)}` : null, due ? `${node?.kind === "wait" ? "until" : "due"} ${full(due)}` : null) || null;
    }
    const at = node?.kind === "approval" ? execution.approval?.decision?.decidedAt ?? execution.endedAt : execution.endedAt;
    return at ? full(at) : null;
}

/**
 * UX C2 (ruling 19): whether `execution` is the visit that failed the run (`failure`, workflowRunFailure's), so its verdict
 * is the run's failure sentence: only the visit the run's error names as its cause (`causeExecutionId`); a failure that
 * names none (an execution limit before the next visit) stays the run's own. Pure.
 */
export function workflowIsRunFailureVisit(node, execution, failure) {
    if (!isRecord(failure) || !text(failure.words) || !isRecord(execution) || execution.resultKind !== "runtime_error") return false;
    const cause = text(failure.causeExecutionId);
    return failure.stateId === node?.id && Boolean(cause) && (cause === execution.id || cause === execution.nodeExecutionId);
}

/**
 * Where the node is now, in one line (OF-S2-2 part 2): its state in one word, then its one fact and its times: "Running ·
 * since 17:40 PST · due 17:41 PST", "Done · produced · 17:40:04", "Failed · time limit · 17:40:04". A failure's words are
 * the result's (workflowNodeResult), never said twice.
 */
export function workflowNodeNow(node, execution, now = Date.now(), { mayAnswer = false, failure = null } = {}) {
    if (node?.notReached) return "Not reached";
    if (!execution) return node?.runs ? null : "Not reached";
    const at = value => workflowNodeClock(value, now);
    const since = execution.enteredAt ? `since ${at(execution.enteredAt)}` : null;
    const limit = execution.deadline ? `due ${at(execution.deadline)}` : null;
    if (execution.status === "pending") {
        switch (node.kind) {
            // Review R5: "You or the session can answer" only for a viewer who can answer.
            case "approval": return workflowApprovalWaiting(execution.deadline ?? execution.approval?.deadlineAt ?? null, { mayAnswer });
            case "wait": return execution.deadline ? line("Waiting", `until ${at(execution.deadline)}`) : line("Waiting", since);
            // Review 2026-11-28 (UX-A9): what it waits for and who may send it.
            case "receive": {
                const types = Array.isArray(node.contract) ? node.contract.join(" or ") : text(node.contract);
                const from = node.from === null || node.from === undefined ? "a session or person can send it" : `from ${party(node.from)}`;
                return line(types ? `Waiting for ${types}` : "Waiting for a message", from, limit);
            }
            // Review 18:45Z: an Ask waits for its answer; a message queued at its recipient is sent (accepted, not read).
            case "request": return line(workflowAskAnswerWords(null, true), since, limit);
            case "send": return execution.outbox?.state === "delivered" ? line("Sent", "queued at recipient", since) : line("Sending", since);
            // A For each says how many of its items succeeded, as its card does.
            case "parallel": return line("Running", /^\d+\/\d+ ok$/.test(node.card?.fact ?? "") ? node.card.fact : null, since, limit);
            default: return line("Running", since, limit);
        }
    }
    const ended = execution.endedAt ? at(execution.endedAt) : null;
    // UX C2 (ruling 5): a supplied result did not run: "Supplied · <outcome> · <why>", its reason said here only.
    if (isRecord(execution.supplied)) return line("Supplied", text(execution.outcome) ? workflowOutcomeWord(execution.outcome) : null, text(execution.supplied.note));
    // Fix 2 (ruling 11): the terminal a failed run ended at, with no failed step of its own, says the run's failure sentence.
    // UX C2 (ruling 6): an end state reached is "Done" ("Failed", "Canceled" by its outcome), never "Reached".
    if (node.type === "terminal") return failure?.stateId === node.id ? line("Failed", failure.words, ended) : line(workflowEndWords(node.outcome), ended);
    // Review R5: an answered approval says its verdict, who and when, never "Done · approved".
    const answered = node.kind === "approval" && execution.resultKind !== "runtime_error"
        ? workflowApprovalAnswered(execution.approval ?? (text(execution.outcome) ? { status: execution.outcome, decision: null } : null)) : null;
    if (answered) return line(answered.verdict, answered.rest || ended);
    if (node.kind === "request" && workflowAskAnswerWords(execution.outcome)) return line(workflowAskAnswerWords(execution.outcome), ended);
    if (execution.resultKind === "runtime_error") {
        if (execution.outcome === "cancelled" || execution.outcome === "stopped") return line("Canceled", ended);
        // UX C2 (ruling 19): the visit that failed the run says the run's one failure sentence, as the banner and lists do.
        if (workflowIsRunFailureVisit(node, execution, failure)) return line("Failed", failure.words, ended);
        // The shortest reason; with no error words, what happened to its action.
        const reason = workflowFailureDetail(execution.outcome);
        const action = !execution.outcome && !workflowServerErrorWords(execution, "errorPreview", node.type) && execution.effectStatus ? `action ${execution.effectStatus}` : null;
        return line("Failed", action ?? reason, ended);
    }
    return line(workflowDoneWords(node, execution.outcome), ended);
}

/** How often the node ran, in numbers (OF-S2-2 part 2): "4 · last 4 s at 17:42:01"; "126+" when older runs are not loaded. */
export function workflowNodeRuns(node, execution, now = Date.now()) {
    const count = Number.isSafeInteger(node?.runs) ? node.runs : 0;
    if (!count) return null;
    const runs = workflowRunsText(count, Boolean(node.partial));
    // UX C2 (ruling 5): a supplied result did not run, so it has no duration.
    if (isRecord(execution?.supplied)) return `${runs} · did not run`;
    // A run at work: its start is in Now.
    if (execution?.status === "pending" || !execution?.enteredAt || !execution?.endedAt) return runs;
    const took = workflowNodeDuration(timeOf(execution.endedAt) - timeOf(execution.enteredAt));
    const start = workflowNodeClock(execution.enteredAt, now);
    return took && start ? `${runs} · last ${took} at ${start}` : runs;
}

/** The last result as readable text: a node's output, an error's message, a message it sent or took. */
export function workflowNodeResult(node, execution, { ended: itemEnded = undefined } = {}) {
    const ended = lastEnded(node, execution, itemEnded);
    if (!ended) return null;
    if (node?.kind === "decision" || node?.type === "decision") {
        const summary = workflowDecisionSummary(node, ended);
        return {
            label: ended.resultKind === "runtime_error" ? "Error" : "Decision result",
            text: summary.text,
            truncated: summary.needsWholeValue,
            summary: true,
            executionId: ended.id ?? null,
            error: ended.resultKind === "runtime_error",
            semantic: true,
        };
    }
    if (ended.resultKind === "runtime_error") {
        // In plain words (workflowErrorWords), the same sentence as the banner and the lists; the error's code is in the whole
        // error, read on request (review of 3b8103ae3, ruling 11). Review UI-D7: words that leave out recorded detail are a
        // summary, and the whole error stays readable (`truncated`, `summary`).
        const words = workflowServerErrorWords(ended, "errorPreview", node?.type ?? null);
        const leavesOut = words ? workflowErrorLeavesOut(ended.errorPreview, words) : false;
        const value = words ? { text: words, truncated: leavesOut,
            ...(leavesOut ? { summary: true } : {}) }
            : workflowReadableValue(ended.errorPreview);
        return value ? { label: ended.outcome === "cancelled" ? "Why canceled" : "Error", ...value, executionId: ended.id ?? null, error: true } : null;
    }
    const sent = node.kind === "send" ? ended.outbox?.payloadPreview : undefined;
    const taken = node.kind === "receive" ? ended.inbox?.payloadPreview : undefined;
    const value = workflowReadableValue(ended.outputPreview ?? sent ?? taken);
    if (!value) return null;
    return { label: sent !== undefined ? "Message sent" : taken !== undefined ? "Message taken" : "Result", ...value,
        executionId: ended.id ?? null, error: false };
}

/** What a For each step without a result of its own says (review UI-3); null elsewhere. */
function noResultText(node, execution, ended) {
    if (!node || node.notReached || node.type === "terminal") return null;
    if (lastEnded(node, execution, ended)) return null;
    if (ended !== undefined) return "No result yet";
    return typeof node.parallel === "string" && node.runs ? "No result yet" : null;
}

/** Its agent session: the one the shown visit uses, else the latest visit's. */
function chatOf(node, execution) {
    if (execution?.agent?.childSessionId) return execution.agent.childSessionId;
    const visits = (Array.isArray(node?.executions) ? node.executions : []).filter(item => item?.agent?.childSessionId);
    const latest = visits.reduce((best, item) => (!best || compareWorkflowVisitRank(item, best) > 0 ? item : best), null);
    return latest?.agent.childSessionId ?? null;
}

/**
 * Where each outcome goes, and what happens when it fails with no route for that (OF-S2-2 part 2): an outcome by its
 * name ("generated → send_joke"), an error route with the error mark the graph's edges use ("✕ limit → retry"),
 * then "✕ error → Workflow fails" ("✕ other errors → item ends" when some errors are routed).
 */
export function workflowNodeNext(node, taken = null) {
    if (!node || node.type === "terminal") return { lines: [], failure: null };
    const lines = Object.entries(isRecord(node.next) ? node.next : {}).map(([label, target]) => {
        const kind = workflowRouteKind(node, label);
        const words = kind === "outcome" ? label : workflowErrorRouteWords(label);
        // Review 2026-11-28 (UX-A3): ▶ marks the route the visit shown took.
        const isTaken = taken !== null && label === taken;
        return { label, target, kind, text: `${isTaken ? "▶ " : ""}${words} → ${target}`, ...(isTaken ? { taken: true } : {}),
            ...(typeof node.routeNotes?.[label] === "string" ? { notes: node.routeNotes[label] } : {}) };
    });
    const caught = Object.hasOwn(node.next ?? {}, "failure");
    const ends = typeof node.parallel !== "string" ? "Workflow fails" : branchNameOf(node) ? "branch ends" : "item ends";
    const failure = caught ? null : `✕ ${lines.some(entry => entry.kind === "error") ? "other errors" : "error"} → ${ends}`;
    return { lines, failure };
}

/**
 * Review 2026-11-28 (R2; fix rounds 2 and 3, ruling 1): the route `visit` took, from recorded evidence only, or null.
 * - Only a recorded successor visit: the one that names it as its predecessor (`predecessorId`, stored for every visit,
 *   a terminal's too) in the same run and scope, unless that successor was a catch-all's or a branch's entry, which no
 *   route leads to. UX C2 (ruling 15): a run's outcome proves a terminal was entered, not by which route (a catch-all
 *   terminal is entered by @catchAll), so until the terminal's own visit is loaded there is no ▶.
 * The route is the one the successor records it arrived by (`arrivalRoute`); a recorded route that no label to that step
 * names is no route. Without one, the visit's outcome when it is among the routes to that step, else the only route to
 * it. A visit still running took none. `visits`: the run's loaded visits; `atMs`: the moment the timeline shows. Pure.
 */
export function workflowRouteTaken(node, visit, visits, { atMs = null } = {}) {
    if (!isRecord(node) || !isRecord(node.next) || !isRecord(visit) || typeof visit.id !== "string") return null;
    if (visit.status === "pending" || visit.status === "running") return null;
    const by = Number.isFinite(atMs) ? atMs : Infinity;
    const scope = workflowVisitScope(visit);
    const sameRun = item => typeof item.runId !== "string" || typeof visit.runId !== "string" || item.runId === visit.runId;
    const all = (Array.isArray(visits) ? visits : []).filter(item => isRecord(item) && typeof item.id === "string"
        && item.id !== visit.id && typeof item.stateId === "string" && sameRun(item) && !(timeOf(item.enteredAt) > by));
    const others = all.filter(item => workflowVisitScope(item) === scope);
    const named = others.find(item => item.predecessorId === visit.id) ?? null;
    const next = named && named.catchAll !== true && named.arrivalRoute !== WORKFLOW_CATCH_ALL_ROUTE && named.arrivalRoute !== WORKFLOW_BRANCH_ROUTE
        ? named : null;
    if (!next) return null;
    const labels = Object.entries(node.next).filter(([, target]) => target === next.stateId).map(([label]) => label);
    if (typeof next.arrivalRoute === "string") return labels.includes(next.arrivalRoute) ? next.arrivalRoute : null;
    if (typeof visit.outcome === "string" && labels.includes(visit.outcome)) return visit.outcome;
    return labels.length === 1 ? labels[0] : null;
}

/** The engine's arrival routes that are not a route out of the step before (controller/runtime.ts). */
const WORKFLOW_CATCH_ALL_ROUTE = "@catchAll";
const WORKFLOW_BRANCH_ROUTE = "@branch";

/**
 * The whole summary of a node for the Node panel: { what, now, runs, result, agent, next }. `execution` is the visit
 * shown (a branch step's chosen branch, else the node's current visit); `taken`, the route it took (workflowRouteTaken), or null.
 */
export function workflowNodeSummary(node, { execution = node?.current ?? null, ended = undefined, now = Date.now(), sessionName = null, taken = null,
    mayAnswer = false, failure = null } = {}) {
    if (!node) return null;
    const agent = node.kind === "agent" ? {
        sessionMode: workflowAgentSessionMode(node),
        tools: workflowAgentTools(node),
        toolsTitle: workflowAgentToolsTitle(node),
        told: node.invoke?.source === "agent" ? null : text(node.about?.prompt),
        toldWords: node.invoke?.source === "agent"
            ? `Agent ${workflowAgentTask(node)} follows its own instructions, with the node's input.` : null,
        sessionId: chatOf(node, execution),
        // OF-S2-7: the model it uses ("azure:gpt-5 · low reasoning · chosen at start", or "… · from the session").
        model: node.model?.value ?? null,
    } : null;
    return {
        what: workflowNodeWhat(node), now: workflowNodeNow(node, execution, now, { mayAnswer, failure }), nowTitle: workflowNodeNowTitle(node, execution),
        runs: workflowNodeRuns(node, execution, now),
        ...(typeof node.about?.notes === "string" ? { notes: node.about.notes } : {}),
        ...(node.kind === "decision" || node.type === "decision" ? { decision: workflowDecisionSummary(node, execution, { taken }) } : {}),
        ...(node.kind === "spawn" || node.type === "spawn" ? {
            spawn: {
                definition: typeof node.definition === "string" ? node.definition : null,
                revision: Number.isSafeInteger(node.revision) ? node.revision : null,
                children: Array.isArray(node.children) ? node.children : [],
            },
        } : {}),
        ...(node.kind === "receive" ? {
            receive: (() => {
                const contracts = Array.isArray(node.contract) ? [...node.contract]
                    : typeof node.contract === "string" ? [node.contract] : [];
                const resolvedName = execution ? workflowSenderText(execution.sender ?? execution.inbox?.sender,
                    execution.senderSessionId ?? execution.inbox?.senderSessionId ?? null, sessionName) : null;
                const took = execution && execution.status === "completed" && execution.resultKind !== "runtime_error"
                    && execution.outcome !== "elapsed" && execution.outcome !== "exhausted"
                    ? {
                        contract: execution.contract || execution.inbox?.contract
                            || (execution.outcome && execution.outcome !== "received" ? execution.outcome : (contracts.length === 1 ? contracts[0] : null)),
                        senderName: resolvedName,
                    } : null;
                return { contracts, taken: took };
            })(),
        } : {}),
        runsTitle: node.partial && node.runs ? "Older visits not loaded" : null,
        result: workflowNodeResult(node, execution, { ended }), agent, next: workflowNodeNext(node, taken),
        // A chosen item (`ended` given) or a For each step that has no result of its own here says so (review UI-3).
        noResult: noResultText(node, execution, ended),
    };
}
