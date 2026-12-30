import { formatHumanDurationSeconds, formatTimestamp, shortModelName, shortSessionId, stripTerminalMarkupTags, summarizeJson } from "./formatting.js";
import { CANVAS_ACTION_PREFIX, isCanvasActionContent, parseCanvasActionContent } from "./canvas-actions.js";
import { formatCompactionActivityRuns } from "./context-usage.js";
import { canonicalSystemTitle } from "./system-titles.js";
import { matchesSessionError } from "./session-warning.js";
import { appendNativeTaskEvent, appendNativeTaskCall } from "./native-tasks.js";
import { buildSessionWarning } from "./session-errors.js";
import { appendChatCall, CHAT_CALL_EVENT_TYPES, settleChatCalls } from "./chat-activity.js";
import { describeWorkflowEvent, isWorkflowEvent, WORKFLOW_EVENT_TYPES } from "./workflow-sessions.js";
import { appendWorkflowProgress } from "./workflow-progress.js";
import { buildFifoOverflowItem, formatFifoOverflowActivityDetail } from "./fifo-overflow.js";
import { formatSignalEventText } from "./session-signals.js";

export const DEFAULT_HISTORY_EVENT_LIMIT = 300;
export const HISTORY_EVENT_LIMIT_STEPS = [
    DEFAULT_HISTORY_EVENT_LIMIT,
    1_000,
    3_000,
    10_000,
];

// The event types buildHistoryModel can render as chat transcript items.
// Passed as the server-side filter when paging backward for chat history, so
// noisy sessions (thousands of tool/orchestration events between messages)
// load transcript pages instead of raw-stream pages.
export const CHAT_HISTORY_EVENT_TYPES = [
    ...CHAT_CALL_EVENT_TYPES,
    ...CHAT_CALL_EVENT_TYPES.filter(type => type !== "session.agent_spawned").map(type => `native.${type}`),
    "user.message",
    "assistant.message",
    // Needed to distinguish interim assistant output from the final answer
    // when an older transcript page is loaded.
    "session.turn_completed",
    "session.turn_stopped",
    // No item of its own: it closes the calls before it that lost their end.
    "assistant.turn_start",
    // Warnings belong at the error's position in the transcript, including
    // after recovery and when paging backward through a noisy session.
    "session.error",
    "session.fifo_overflow",
    "subagent.started",
    "subagent.configured",
    "subagent.completed",
    "subagent.failed",
    "native.task_updated",
    "system.message",
    // Session regeneration boundary — rendered as an inline epoch divider in
    // the transcript, so it must survive backward chat-history paging.
    "session.epoch_committed",
    // A refused regeneration — surfaced inline so the optimistic "regeneration
    // accepted" ack is corrected by the real outcome (e.g. cooldown/too_young).
    "session.regenerate_refused",
    // A regeneration that was accepted and then FAILED downstream (archive or
    // distill). Previously invisible: the tool returns an optimistic ack on
    // enqueue, so a failure left the agent reporting success while the epoch
    // silently never flipped. Observed live — two attempts died on
    // ARTIFACT_TOO_LARGE with nothing shown in the transcript.
    "session.regenerate_failed",
    // Canvas revisions — kept in backward chat paging so the host's artifact
    // link line survives history loads (the portal skips the line either way).
    "session.canvas_updated",
    // Session turn control: the Steer and Stop transcript items, and the
    // three label inputs: the outcome, the carried-steer closing record and
    // the confirmation (a confirmed steer reads Delivered, decision C).
    "user.steer",
    "user.stop",
    "session.control_outcome",
    "session.carried_steers_closed",
    "session.steer_confirmed",
    // Workflow sessions: their execution log is the transcript.
    ...WORKFLOW_EVENT_TYPES,
];

// ─── Session turn control (Stop and Steer) ──────────────────────
//
// A `user.steer` renders as a user message with a "steer" badge; a
// `user.stop` as a short system line. Each shows its one outcome. The
// outcome (`session.control_outcome`) and, for a carried steer, the closing
// record (`session.carried_steers_closed`) are label inputs matched by the
// control's seq, never chat items. Both the bulk and the live path bake the
// resolved values into the item, so a reload renders the same labels.

export const TURN_CONTROL_OUTCOME_LABELS = {
    pending: "Pending",
    delivered: "Delivered",
    carried: "Will run next",
    carried_ran: "Carried, ran next",
    carried_then_stopped: "Carried, then stopped",
    carried_not_run: "Carried, not run",
    not_delivered: "Not delivered",
    // A converted queued message whose steer missed: the message runs in its place.
    not_delivered_still_queued: "Not delivered · still queued",
    stopped: "Stopped",
    too_late: "Too late",
    stop_forced: "Stopped (forced)",
};

const CARRIED_CLOSE_OUTCOMES = {
    ran: "carried_ran",
    stopped: "carried_then_stopped",
    gave_up: "carried_not_run",
    terminal: "carried_not_run",
};

/**
 * The displayed outcome of a control item: `pending` until its outcome is
 * recorded; a carried steer is labelled only from its closing record.
 */
export function resolveTurnControlOutcome(item) {
    if (item?.kind === "turn-stop-legacy") return item.outcome === "stop_forced" ? "stop_forced" : "stopped";
    const outcome = item?.controlOutcome;
    // A converted queued message whose steer missed runs as its own turn.
    if (outcome === "not_delivered" && item.replacesClientMessageId) return "not_delivered_still_queued";
    // Decision C: confirmed by the model reads Delivered, also when the turn is then stopped.
    if (item?.controlConfirmed && (!outcome || outcome === "not_delivered")) return "delivered";
    if (!outcome) return "pending";
    if (outcome === "carried") return CARRIED_CLOSE_OUTCOMES[item.carriedReason] || "carried";
    return outcome;
}

function eventTimeMs(event) {
    return event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime();
}

function buildTurnControlItem(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    const seq = Number(event.seq);
    return {
        id: `${event.sessionId}:${event.seq}:control`,
        kind: "turn-control",
        role: "turn-control",
        controlKind: event.eventType === "user.steer" ? "steer" : "stop",
        controlSeq: seq,
        turn: Number.isFinite(Number(data.turn)) ? Number(data.turn) : null,
        text: typeof data.text === "string" ? data.text : "",
        ...(typeof data.requestId === "string" ? { requestId: data.requestId } : {}),
        ...(typeof data.replacesClientMessageId === "string" ? { replacesClientMessageId: data.replacesClientMessageId } : {}),
        ...(data.actor && typeof data.actor === "object" ? { sender: data.actor } : {}),
        time: formatTimestamp(event.createdAt),
        createdAt: eventTimeMs(event),
    };
}

/**
 * The legacy Stop record (orchestration 1.0.80 and older): the turn was
 * stopped through the earlier event path, which also writes the
 * "Turn stopped by user." system message. 1.0.81 marks its own stopped
 * results `interrupt: "turn-result"` and shows the `user.stop` item instead.
 */
function buildLegacyStopItem(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    if (data.interrupt === "turn-result") return null;
    return {
        id: `${event.sessionId}:${event.seq}:stop-legacy`,
        kind: "turn-stop-legacy",
        role: "turn-control",
        outcome: data.interrupt === "stop_forced" ? "stop_forced" : "stopped",
        text: "Turn stopped by user.",
        time: formatTimestamp(event.createdAt),
        createdAt: eventTimeMs(event),
    };
}

/** Outcome (`session.control_outcome`), closing (`carried_steers_closed`) and confirmation (`steer_confirmed`) inputs, by control seq. */
function collectTurnControlLabels(events) {
    const outcomes = new Map();
    const closed = new Map();
    const confirmed = new Set();
    for (const event of events || []) {
        if (event?.eventType === "session.steer_confirmed") {
            const seq = Number(event.data?.seq);
            if (Number.isFinite(seq)) confirmed.add(seq);
            continue;
        }
        if (event?.eventType === "session.control_outcome") {
            const seq = Number(event.data?.seq);
            if (Number.isFinite(seq) && !outcomes.has(seq) && typeof event.data?.outcome === "string") {
                outcomes.set(seq, event.data.outcome);
            }
        } else if (event?.eventType === "session.carried_steers_closed") {
            const seqs = Array.isArray(event.data?.seqs) ? event.data.seqs : [];
            for (const raw of seqs) {
                const seq = Number(raw);
                if (Number.isFinite(seq) && !closed.has(seq) && typeof event.data?.reason === "string") {
                    closed.set(seq, event.data.reason);
                }
            }
        }
    }
    return { outcomes, closed, confirmed };
}

const hasTurnControlLabels = (labels) => labels.outcomes.size > 0 || labels.closed.size > 0 || labels.confirmed.size > 0;

function labelTurnControlItem(item, labels) {
    if (item?.kind !== "turn-control") return item;
    const controlOutcome = labels.outcomes.get(item.controlSeq) || item.controlOutcome;
    const carriedReason = labels.closed.get(item.controlSeq) || item.carriedReason;
    const controlConfirmed = labels.confirmed.has(item.controlSeq) || item.controlConfirmed === true;
    if (controlOutcome === item.controlOutcome && carriedReason === item.carriedReason
        && controlConfirmed === (item.controlConfirmed === true)) return item;
    return {
        ...item,
        ...(controlOutcome ? { controlOutcome } : {}),
        ...(carriedReason ? { carriedReason } : {}),
        ...(controlConfirmed ? { controlConfirmed } : {}),
    };
}

/** Apply one label event to the loaded control items (live path). */
function applyTurnControlLabelEvent(chat, event) {
    const labels = collectTurnControlLabels([event]);
    if (!hasTurnControlLabels(labels)) return chat;
    let changed = false;
    const next = chat.map((item) => {
        const labelled = labelTurnControlItem(item, labels);
        if (labelled !== item) changed = true;
        return labelled;
    });
    return changed ? next : chat;
}

// Build the inline transcript divider marking a session-regeneration epoch
// flip (proposal M2). The epoch_committed seq IS the epoch boundary, so the
// divider lands between the archived (old-epoch) turns and the fresh ones.
function buildEpochDividerItem(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    const epoch = Number.isFinite(data.toEpoch) ? data.toEpoch : (Number(data.epoch) || 0);
    const turnsArchived = Number.isFinite(data.turnsArchived) ? data.turnsArchived : null;
    return {
        id: `${event.sessionId}:${event.seq}:epoch`,
        kind: "epoch-divider",
        role: "epoch-divider",
        epoch,
        turnsArchived,
        time: formatTimestamp(event.createdAt),
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
    };
}

// A refused regeneration attempt, rendered inline so the truth (e.g. cooldown,
// too_young) corrects the optimistic "regeneration accepted" the tool returns.
function buildRegenRefusedItem(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    return {
        id: `${event.sessionId}:${event.seq}:regen-refused`,
        kind: "regen-refused",
        role: "regen-refused",
        reason: typeof data.reason === "string" ? data.reason : "unknown",
        time: formatTimestamp(event.createdAt),
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
    };
}

function buildRegenFailedItem(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    const rawError = typeof data.error === "string" ? data.error : "";
    return {
        id: `${event.sessionId}:${event.seq}:regen-failed`,
        kind: "regen-failed",
        role: "regen-failed",
        stage: typeof data.stage === "string" ? data.stage : "unknown",
        error: rawError,
        time: formatTimestamp(event.createdAt),
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
    };
}

function buildSessionWarningItem(event) {
    const completed = event.eventType === "session.turn_completed" && event.data?.resultType === "error";
    if (event.eventType !== "session.error" && !completed) return null;
    const warning = buildSessionWarning(event);
    if (!warning) return null;
    return {
        ...warning,
        errorText: warning.text,
        sourceEventType: event.eventType,
        ...(completed ? { turnCompletedSeq: event.seq } : {}),
        time: formatTimestamp(event.createdAt),
    };
}

function appendSessionWarning(chat, event) {
    const warning = buildSessionWarningItem(event);
    if (!warning) return;
    if (chat.some((item) => item.id === warning.id
        || (item.turnCompletedSeq != null && item.turnCompletedSeq === event.seq))) return;
    // Tool disclosures can arrive between the SDK error and the failed-turn
    // summary. They do not start a different conversation/failure episode.
    const previousIndex = chat.findLastIndex(item => item.kind !== "chat-call" && item.kind !== "native-task-group");
    const previous = chat[previousIndex];
    // A runtime error and its failed-turn summary can describe one failure.
    // Retain the original anchor; subsequent failed turns remain distinct.
    if (previous?.kind === "session-warning"
        && previous.sourceEventType === "session.error"
        && previous.turnCompletedSeq == null
        && event.eventType === "session.turn_completed"
        && matchesSessionError(previous.errorText, warning.errorText)) {
        chat[previousIndex] = { ...previous, turnCompletedSeq: event.seq };
        return;
    }
    chat.push(warning);
}

const parentChatCallTypes = new Set(CHAT_CALL_EVENT_TYPES);
function appendParentChatCall(chat, event) {
    if (appendNativeTaskCall(chat, event)) return;
    if (!parentChatCallTypes.has(event?.eventType)) return;
    const data = event?.data || {};
    // Native tasks have their own abridged disclosure. Generic call cards
    // would duplicate them and reveal the full native prompt/arguments.
    const name = data.toolName || data.name;
    const namespace = `${event.sessionId}:${data.durableSessionId || ""}`;
    const keys = [data.toolCallId && `call:${data.toolCallId}`, data.requestId && `request:${data.requestId}`].filter(Boolean);
    // An empty diagnostic completion has neither a call to update nor useful
    // content. Keep it in Activity without evicting real conversation cards.
    const hasContent = name || data.arguments != null || data.args != null || data.result != null || data.output != null
        || data.error || data.partialOutput || data.text || data.progressMessage || data.childSessionId || data.agentId || data.task;
    if (!keys.length && !hasContent) return;
    const parentCall = !name && chat.some(item => item.kind === "chat-call" && item.namespace === namespace
        && item.callKeys.some(key => keys.includes(key)));
    const nativeCall = name === "task" || Boolean(!name && !parentCall && data.toolCallId && chat.some(item =>
        item.kind === "native-task-group" && item.tasks.some(task => task.toolCallId === data.toolCallId)));
    if (!nativeCall) appendChatCall(chat, event);
}

function clampHistoryItems(items, maxItems) {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    const safeMax = Math.max(DEFAULT_HISTORY_EVENT_LIMIT, Number(maxItems) || DEFAULT_HISTORY_EVENT_LIMIT);
    return list.length > safeMax ? list.slice(-safeMax) : list;
}

function normalizeMessageText(text) {
    return String(text || "").replace(/\r\n/g, "\n").trim();
}

function formatCronTimestamp(value) {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    try {
        return date.toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
            timeZoneName: "short",
        }).replace(/,\s*/g, " ").replace(/\s+/g, " ").trim();
    } catch {
        return date.toISOString().replace(/\.000Z$/, "Z");
    }
}

const REHYDRATION_NOTICE_PREFIX_RE = /^The session was dehydrated and has been rehydrated on a new worker(?: \([^)]+\))?\./i;
const REHYDRATION_NOTICE_FULL_RE = /^The session was dehydrated and has been rehydrated on a new worker(?: \([^)]+\))?\.\s*The LLM conversation history is preserved\.?/i;

export function isRehydrationNoticeText(text) {
    return REHYDRATION_NOTICE_PREFIX_RE.test(normalizeMessageText(text));
}

export function stripLeadingRehydrationNoticeText(text) {
    const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
    if (!normalized) return "";

    const stripped = normalized.replace(REHYDRATION_NOTICE_FULL_RE, "").trimStart();
    if (stripped !== normalized) return stripped.trim();
    if (isRehydrationNoticeText(normalized)) {
        return normalized.replace(REHYDRATION_NOTICE_PREFIX_RE, "").trim();
    }
    return normalized;
}

// The runtime neutralizes a FORGED `[SYSTEM:` marker by inserting a zero-width
// character after the bracket, so a collaborator cannot inject system guidance
// (orchestration/utils.ts). That neutralizer runs when the queued message is
// consumed — AFTER the runtime has appended its own timer/cron notice to the
// same text — so a GENUINE notice on a message from anyone but the session
// owner arrives neutralized too. Match both spellings, or those notices print
// as raw prose in the transcript.
const NOTICE_MARKER_INVISIBLES = "[\\u200b-\\u200f\\u2060-\\u2064\\ufeff]*";
const SYSTEM_NOTICE_LINE_RE = new RegExp(`^\\s*\\[${NOTICE_MARKER_INVISIBLES}SYSTEM:`, "i");
const SYSTEM_NOTICE_SINGLE_LINE_RE = new RegExp(`^\\s*\\[${NOTICE_MARKER_INVISIBLES}SYSTEM:\\s*(.*?)\\]\\s*$`, "i");
const SYSTEM_NOTICE_OPENING_RE = new RegExp(`^\\s*\\[${NOTICE_MARKER_INVISIBLES}SYSTEM:\\s*`, "i");

function splitSystemNoticeSegments(text) {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    const segments = [];
    let textLines = [];

    function flushText() {
        if (textLines.length === 0) return;
        segments.push({
            kind: "text",
            text: textLines.join("\n"),
        });
        textLines = [];
    }

    for (let index = 0; index < lines.length;) {
        const line = lines[index];
        if (!SYSTEM_NOTICE_LINE_RE.test(line)) {
            textLines.push(line);
            index += 1;
            continue;
        }

        const singleLineMatch = SYSTEM_NOTICE_SINGLE_LINE_RE.exec(line);
        if (singleLineMatch) {
            flushText();
            segments.push({
                kind: "system",
                text: singleLineMatch[1].trim(),
            });
            index += 1;
            continue;
        }

        const noticeLines = [line.replace(SYSTEM_NOTICE_OPENING_RE, "")];
        let closingIndex = -1;
        for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
            const closingLine = lines[cursor];
            if (closingLine.trim() === "]") {
                closingIndex = cursor;
                break;
            }

            if (/\]\s*$/.test(closingLine.trim())) {
                const closingContent = closingLine.replace(/\]\s*$/, "");
                if (closingContent.trim()) {
                    noticeLines.push(closingContent);
                }
                closingIndex = cursor;
                break;
            }

            noticeLines.push(closingLine);
        }

        if (closingIndex === -1) {
            textLines.push(line);
            index += 1;
            continue;
        }

        flushText();
        segments.push({
            kind: "system",
            text: noticeLines.join("\n").trim(),
        });
        index = closingIndex + 1;
    }

    flushText();
    return segments;
}

function extractVisibleChatText(text, role) {
    const normalized = String(text || "").replace(/\r\n/g, "\n");
    if (role === "user" || role === "assistant") {
        return splitSystemNoticeSegments(normalized)
            .filter((segment) => segment.kind === "text")
            .map((segment) => segment.text)
            .join("\n")
            .trim();
    }
    return normalized.trim();
}

function extractEmbeddedSystemNoticeTexts(text, role) {
    if (role !== "user" && role !== "assistant") return [];
    return splitSystemNoticeSegments(text)
        .filter((segment) => segment.kind === "system")
        .map((segment) => segment.text)
        .filter(Boolean);
}

function comparableMessageText(message) {
    const normalized = normalizeMessageText(message?.text || "");
    if (!normalized) return "";
    if (message?.role === "user" || message?.role === "assistant") {
        const visibleText = extractVisibleChatText(normalized, message.role);
        if (visibleText) return visibleText;
    }
    return stripLeadingRehydrationNoticeText(normalized);
}

export function parseAskedAndAnsweredExchange(text) {
    const source = String(text || "").replace(/\r\n/g, "\n").trim();
    const prefix = 'The user was asked: "';
    if (!source.startsWith(prefix) || !source.endsWith('"')) return null;
    // Multi-writer sessions include the answering participant in the runtime
    // wrapper. This is still an agent question followed by a human answer,
    // not a human-authored copy of the entire question. Identity comes from
    // the event's sender metadata, never from this display-only wrapper.
    const marker = /"\nThe user responded(?: \(answered by [^\r\n]+?\))?: "/g;
    marker.lastIndex = prefix.length;
    const match = marker.exec(source);
    if (!match) return null;

    const question = source.slice(prefix.length, match.index);
    const answer = source.slice(marker.lastIndex, -1);
    if (!question.trim() || !answer.trim()) return null;
    return { question, answer };
}

function hasVisibleMessageText(text) {
    return normalizeMessageText(stripTerminalMarkupTags(text)).length > 0;
}

function isInternalSystemLikeText(text) {
    const normalized = normalizeMessageText(text);
    if (!normalized) return false;

    return SYSTEM_NOTICE_LINE_RE.test(normalized)
        || /^\[CHILD_UPDATE\b/i.test(normalized)
        || /^\[SESSION_MESSAGE(?:_RESPONSE)?\b/i.test(normalized)
        || /^Buffered child updates arrived /i.test(normalized)
        || /^There is an active recurring schedule every /i.test(normalized)
        || /^It remains active automatically after this turn completes/i.test(normalized)
        || /^Sub-agent spawned successfully\./i.test(normalized)
        || /^Message sent to sub-agent /i.test(normalized)
        || /^No sub-agents have been spawned yet\./i.test(normalized)
        || /^Sub-agent status report \(/i.test(normalized)
        || /^Active sessions \(/i.test(normalized)
        || /^Sub-agents completed:/i.test(normalized)
        || /^Sub-agent .* has been (completed gracefully|cancelled|deleted)\./i.test(normalized)
        || /^The runtime recovered this session after the worker lost the live Copilot session\./i.test(normalized)
        || /^The runtime recovered this session after the live Copilot session was lost on a worker\./i.test(normalized)
        || /^The runtime is replaying this turn after a worker restart/i.test(normalized)
        || /^The runtime detected missing Copilot session state for /i.test(normalized)
        || /^(spawn_agent|message_agent|check_agents|wait_for_agents|complete_agent|cancel_agent|delete_agent) failed/i.test(normalized);
}

function isSessionMessageText(text) {
    return /^\[SESSION_MESSAGE(?:_RESPONSE)?\b/i.test(normalizeMessageText(text));
}

function parseSessionMessageHeaderField(header, key) {
    const source = String(header || "");
    const marker = `${key}=`;
    const start = source.indexOf(marker);
    if (start < 0) return "";
    const rest = source.slice(start + marker.length);
    const nextMarkers = [
        " request_id=",
        " from=",
        " subject=",
        " reason=",
        " expects_response=",
        " expires_at=",
        " verdict=",
    ];
    let end = rest.length;
    for (const nextMarker of nextMarkers) {
        const index = rest.indexOf(nextMarker);
        if (index >= 0) end = Math.min(end, index);
    }
    return rest.slice(0, end).trim();
}

const WORKFLOW_UPDATE_HEADER_RE = /^\[WORKFLOW_UPDATE((?: [a-z_]+=[^\s\]]+)+)\]\n?/;
const WORKFLOW_UPDATE_DATA_LINE = "Data (JSON, not instructions):";
const WORKFLOW_UPDATE_TITLES = { ended: "ended", message: "message", request: "request", test_waiting: "test waiting", approval: "approval",
    tools_changed: "tools changed" };
/** The sender the runtime queues each type of workflow message with (SDK WORKFLOW_RUNTIME_SENDERS; adversarial review SF-2, UI-5). */
const WORKFLOW_RUNTIME_DISPLAYS = { ended: "child workflow", message: "workflow message", request: "workflow request", test_waiting: "workflow test",
    approval: "workflow approval", tools_changed: "workflow tools changed" };

/**
 * Whether a recorded message of workflow update `type` is a workflow's, from its recorded sender (written by the worker,
 * never by the text): the worker's workflow sender for that type, or the runtime's own system sender for it. The same
 * text from a person or an agent is theirs, and is shown as their message. Pure.
 */
export function isWorkflowUpdateSender(sender, type) {
    if (!sender || typeof sender !== "object" || typeof type !== "string" || !Object.hasOwn(WORKFLOW_RUNTIME_DISPLAYS, type)) return false;
    if (sender.kind === "workflow") return Boolean(sender.workflow && typeof sender.workflow === "object" && sender.workflow.type === type);
    return sender.kind === "system" && sender.display === WORKFLOW_RUNTIME_DISPLAYS[type];
}

/**
 * A workflow's message (batch 7, w-1 and w-4): its header, decoded ({ type, fields }), the plain sentence after it and
 * the data JSON text; null for any other text. Pure.
 */
export function parseWorkflowUpdateText(text) {
    const source = normalizeMessageText(text);
    const match = WORKFLOW_UPDATE_HEADER_RE.exec(source);
    if (!match) return null;
    const fields = {};
    for (const part of match[1].trim().split(" ")) {
        const at = part.indexOf("=");
        let value = part.slice(at + 1);
        try { value = decodeURIComponent(value); } catch { /* kept as written */ }
        if (!Object.hasOwn(fields, part.slice(0, at))) fields[part.slice(0, at)] = value;
    }
    if (typeof fields.type !== "string") return null;
    const rest = source.slice(match[0].length);
    const at = rest.indexOf(`\n${WORKFLOW_UPDATE_DATA_LINE}\n`);
    return {
        type: fields.type, fields,
        sentence: (at >= 0 ? rest.slice(0, at) : rest).trim(),
        data: at >= 0 ? rest.slice(at + WORKFLOW_UPDATE_DATA_LINE.length + 2).trim() : "",
    };
}

/**
 * A workflow's message as a card with a workflow badge and its type ("Workflow · ended"), in the portal and the
 * terminal alike: who sent it (the workflow, its run), the type's own fields, the sentence, then the data. Only for a
 * message whose recorded sender is the workflow's (isWorkflowUpdateSender; SF-2, UI-5): text alone makes no card. The
 * workflow's session and run come from the recorded sender where it has them.
 */
function buildWorkflowUpdateSessionCard(event, text) {
    const parsed = parseWorkflowUpdateText(text);
    if (!parsed) return null;
    const sender = event?.data?.sender;
    if (!isWorkflowUpdateSender(sender, parsed.type)) return null;
    return workflowUpdateCardOf(event, parsed, sender, `${event.sessionId}:${event.seq}`);
}

/** The card of one parsed workflow message (buildWorkflowUpdateSessionCard), with its item id. */
function workflowUpdateCardOf(event, parsed, sender, id) {
    const { type, sentence, data } = parsed;
    const recorded = sender?.kind === "workflow" ? sender.workflow : null;
    const fields = {
        ...parsed.fields,
        ...(typeof recorded?.sessionId === "string" && recorded.sessionId ? { from: recorded.sessionId } : {}),
        ...(typeof recorded?.runId === "string" && recorded.runId ? { run: recorded.runId } : {}),
    };
    const failed = type === "ended" && fields.status && fields.status !== "completed";
    const color = type === "ended" ? (failed ? "red" : "green") : type === "request" || type === "test_waiting" || type === "approval" ? "yellow" : "cyan";
    const meta = [
        fields.workflow ? `Workflow: ${fields.workflow}` : fields.from ? `Workflow: session-${shortSessionId(fields.from)}` : "",
        fields.run ? `Run: ${shortSessionId(fields.run)}` : "",
        fields.status ? `Status: ${fields.status}${fields.outcome ? ` · ${fields.outcome}` : ""}` : "",
        fields.state ? `Step: ${fields.state}` : "",
        fields.contract ? `Contract: ${fields.contract}` : "",
        fields.deadline ? `Answer by: ${fields.deadline}` : "",
    ].filter(Boolean);
    const lines = [...meta, ...(meta.length ? [""] : []), sentence, ...(data ? [`Data: ${data}`] : [])];
    return {
        id,
        role: "system",
        text: lines.join("\n").trim(),
        time: formatTimestamp(event.createdAt),
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
        cardTitle: `Workflow · ${WORKFLOW_UPDATE_TITLES[type] ?? type}`,
        agentCallPreview: sentence,
        cardTitleColor: color,
        cardBorderColor: color,
        sender,
        workflowUpdate: { type, ...fields },
    };
}

const SPLIT_ITEM_MARKER = ":item:";
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})/;

function splitEventBaseId(id) {
    if (typeof id !== "string" || !id) return null;
    const markerIndex = id.lastIndexOf(SPLIT_ITEM_MARKER);
    return markerIndex >= 0 ? id.slice(0, markerIndex) : id;
}

function sameSplitSourceEvent(left, right) {
    if (!left?.id || !right?.id || left.id === right.id) return false;
    const leftBase = splitEventBaseId(left.id);
    return Boolean(leftBase && leftBase === splitEventBaseId(right.id));
}

function splitMergedCanvasActionSegments(visibleText, leadingFrom = null) {
    if (typeof visibleText !== "string" || !visibleText.includes(CANVAS_ACTION_PREFIX)) return null;
    const lines = visibleText.split("\n");

    // First pass: mark lines that parse as canonical canvas actions outside
    // fenced code blocks, then keep only those standing on paragraph boundaries
    // (as queue prompt merging produces) so quoted or mid-paragraph examples in
    // typed prose are never split into cards.
    const parsedByLine = new Array(lines.length).fill(null);
    let activeFenceChar = null;
    let activeFenceLen = 0;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const fenceMatch = FENCE_LINE_RE.exec(line);
        if (fenceMatch) {
            const fence = fenceMatch[1];
            const fenceChar = fence[0];
            if (!activeFenceChar) {
                activeFenceChar = fenceChar;
                activeFenceLen = fence.length;
            } else if (fenceChar === activeFenceChar && fence.length >= activeFenceLen && line.slice(fenceMatch[0].length).trim() === "") {
                activeFenceChar = null;
                activeFenceLen = 0;
            }
            continue;
        }
        if (activeFenceChar) continue;
        parsedByLine[index] = parseCanvasActionContent(line);
    }

    const isActionLine = new Array(lines.length).fill(false);
    let hasAction = false;
    for (let index = 0; index < lines.length;) {
        if (!parsedByLine[index]) {
            index += 1;
            continue;
        }
        const runStart = index;
        let runEnd = index;
        while (runEnd + 1 < lines.length && parsedByLine[runEnd + 1]) {
            runEnd += 1;
        }
        const prev = runStart > 0 ? lines[runStart - 1] : null;
        const next = runEnd + 1 < lines.length ? lines[runEnd + 1] : null;
        const prevIsLeadingFrom = Boolean(leadingFrom && prev === leadingFrom
            && (runStart - 1 === 0 || lines[runStart - 2].trim() === "" || isActionLine[runStart - 2]));
        const startsParagraph = runStart === 0
            || prev.trim() === ""
            || prevIsLeadingFrom;
        const endsParagraph = runEnd + 1 === lines.length
            || next.trim() === ""
            || Boolean(leadingFrom && next === leadingFrom);
        if (startsParagraph && endsParagraph) {
            for (let cursor = runStart; cursor <= runEnd; cursor += 1) {
                isActionLine[cursor] = true;
            }
            hasAction = true;
        }
        index = runEnd + 1;
    }
    if (!hasAction) return null;

    const segments = [];
    let textLines = [];
    const flushText = () => {
        const joined = textLines.join("\n").trim();
        textLines = [];
        if (hasVisibleMessageText(joined)) {
            segments.push({ kind: "text", text: joined });
        }
    };

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        // For stamped same-sender multi-writer turns, queue batching prepends
        // the identical runtime `[FROM: ...]` header to every merged segment
        // while user-typed `[FROM:` is neutralized with a ZWSP.
        if (leadingFrom && line === leadingFrom
            && (textLines.length === 0 || textLines[textLines.length - 1].trim() === "")) {
            continue;
        }
        if (isActionLine[index]) {
            const parsed = parsedByLine[index];
            flushText();
            segments.push({
                kind: "canvas-action",
                action: parsed.action,
                data: parsed.data,
                text: line,
            });
        } else {
            textLines.push(line);
        }
    }
    flushText();
    return segments.length > 0 ? segments : null;
}

function assignSplitClientMessageIds(segments, rawIds) {
    if (!Array.isArray(rawIds) || rawIds.length === 0) return segments.map(() => []);
    if (segments.length === 1) return [[...rawIds]];
    const textIndices = [];
    for (let index = 0; index < segments.length; index += 1) {
        if (segments[index].kind === "text") textIndices.push(index);
    }
    if (textIndices.length === 0) {
        // Cards-only turn: map 1:1 only when the caller supplied one id per card.
        return rawIds.length === segments.length
            ? rawIds.map((id) => [id])
            : segments.map(() => []);
    }
    // Canvas presses carry no clientMessageIds in the portal, so never assign
    // typed-message ids to card items when text segments exist. Map 1:1 across
    // text items when counts match; otherwise attach all ids to every text item
    // so optimistic reconciliation and stopped-turn flags stay complete.
    const assigned = segments.map(() => []);
    if (rawIds.length === textIndices.length) {
        for (let index = 0; index < textIndices.length; index += 1) {
            assigned[textIndices[index]] = [rawIds[index]];
        }
        return assigned;
    }
    for (const textIndex of textIndices) {
        assigned[textIndex] = [...rawIds];
    }
    return assigned;
}

/**
 * A user.message's session items (review SF-1). A card comes only from a server-stamped sender (buildWorkflowUpdateSessionCard),
 * never from text. A turn the session's queue merged from messages of different senders is recorded with no sender and
 * a server-stamped count (`mergedMessages`, session-proxy mergedTurnMessages): it is one message, shown neutrally as
 * several messages that arrived together, with its raw text; it is never shown as one person's words nor split into a
 * workflow card. Pure.
 */
function buildUserMessageItems(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    const merged = data.mergedMessages;
    // Review SF-D1: the merged turn is classified first, before any card or role is read from its text, so no text in it
    // (a session-message header, a system notice) makes it a card or a system row.
    if (!data.sender && Number.isSafeInteger(merged) && merged >= 2) {
        const neutral = buildChatMessage(event, "user", { neutral: true });
        return neutral ? [{ ...neutral, mergedMessages: merged }] : [];
    }
    const stampedUserSender = Boolean(data.sender && typeof data.sender === "object" && data.sender.kind === "user");
    const canSplitCanvasActions = stampedUserSender;
    if (canSplitCanvasActions) {
        const rawText = messageTextFromEvent(event);
        const textTrusted = !stampedByPersonOrAgent(event);
        const sessionMessageCard = textTrusted ? buildSessionMessageChatCard(event, rawText) : null;
        if (sessionMessageCard) return [sessionMessageCard];
        const workflowUpdateCard = buildWorkflowUpdateSessionCard(event, rawText);
        if (workflowUpdateCard) return [workflowUpdateCard];

        const extracted = extractVisibleChatText(rawText, "user");
        const leadingFromMatch = /^(\[FROM:[^\]\n]*\])\n?/.exec(extracted);
        const leadingFrom = stampedUserSender && leadingFromMatch ? leadingFromMatch[1] : null;
        const visibleText = stripLeadingSenderMarker(extracted);

        // Single-action turns stay on the exact existing builder path.
        if (!(isCanvasActionContent(visibleText) && parseCanvasActionContent(visibleText))) {
            const segments = splitMergedCanvasActionSegments(visibleText, leadingFrom);
            const attachments = Array.isArray(data.attachments)
                ? data.attachments.filter((a) => a && typeof a.filename === "string" && a.filename)
                : [];
            // Never drop image attachments if a split would yield only cards.
            const hasTextSegment = Boolean(segments && segments.some((segment) => segment.kind === "text"));
            if (segments && (attachments.length === 0 || hasTextSegment)) {
                const clientMessageIds = Array.isArray(data.clientMessageIds)
                    ? data.clientMessageIds.filter((id) => typeof id === "string" && id)
                    : [];
                const assignedIds = assignSplitClientMessageIds(segments, clientMessageIds);
                const sender = stampedUserSender ? data.sender : null;
                const messageId = typeof data.messageId === "string" && data.messageId ? data.messageId : null;
                const time = formatTimestamp(event.createdAt);
                const createdAt = event.createdAt instanceof Date
                    ? event.createdAt.getTime()
                    : new Date(event.createdAt).getTime();
                // Queue batching pools image attachments at turn level without
                // per-segment offsets, so attach them once on the first text item.
                let attachmentsUsed = false;

                return segments.map((segment, index) => {
                    const id = index === 0
                        ? `${event.sessionId}:${event.seq}`
                        : `${event.sessionId}:${event.seq}${SPLIT_ITEM_MARKER}${index}`;
                    const ids = assignedIds[index] || [];
                    if (segment.kind === "canvas-action") {
                        return {
                            id,
                            kind: "canvas-action",
                            role: "user",
                            action: segment.action,
                            data: segment.data,
                            text: segment.text,
                            time,
                            createdAt,
                            ...(ids.length > 0 ? { clientMessageIds: ids } : {}),
                        };
                    }
                    const itemAttachments = !attachmentsUsed && attachments.length > 0 ? attachments : [];
                    if (itemAttachments.length > 0) attachmentsUsed = true;
                    return {
                        id,
                        // Split text segments are always user prose, never trusted
                        // to escalate to `role: "system"` from their text (SF-D1).
                        role: deriveChatRole(event, "user", segment.text, { textTrusted: false }),
                        text: segment.text,
                        time,
                        createdAt,
                        ...(ids.length > 0 ? { clientMessageIds: ids } : {}),
                        ...(sender ? { sender } : {}),
                        ...(itemAttachments.length > 0 ? { attachments: itemAttachments } : {}),
                        ...(messageId ? { messageId } : {}),
                    };
                });
            }
        }
    }
    const message = buildChatMessage(event, "user");
    return message ? [message] : [];
}

/**
 * Review SF-D1: a user.message recorded with a person's or an agent's sender (server-stamped at the API edge) is theirs:
 * its text never makes a session-message card or a system row. The runtime records a session message, a reply and its
 * own notices with no sender or its own system sender (that remainder is still read from text: FU-13). Pure.
 */
function stampedByPersonOrAgent(event) {
    const sender = event?.data?.sender;
    return event?.eventType === "user.message" && Boolean(sender && typeof sender === "object" && (sender.kind === "user" || sender.kind === "agent"));
}

function buildSessionMessageChatCard(event, text) {
    const source = normalizeMessageText(text);
    if (!source) return null;

    const requestMatch = /^\[SESSION_MESSAGE\s+([^\]]+)\]\n?/i.exec(source);
    if (requestMatch) {
        const header = requestMatch[1];
        const bodyMarker = "\nRequest body:\n";
        const bodyIndex = source.indexOf(bodyMarker);
        const body = bodyIndex >= 0
            ? source.slice(bodyIndex + bodyMarker.length).trim()
            : source.slice(requestMatch[0].length).trim();
        const requestId = parseSessionMessageHeaderField(header, "request_id");
        const from = parseSessionMessageHeaderField(header, "from");
        const subject = parseSessionMessageHeaderField(header, "subject");
        const expectsResponse = /\bexpects_response=true\b/i.test(header);
        const lines = [
            from ? `From: session-${shortSessionId(from)}` : "",
            requestId ? `Request ID: ${requestId}` : "",
            subject ? `Subject: ${subject}` : "",
            expectsResponse ? "Response: required" : "Response: not required",
            "",
            body,
        ].filter((line, index) => index === 4 || String(line || "").trim());
        return {
            id: `${event.sessionId}:${event.seq}`,
            role: "system",
            text: lines.join("\n"),
            time: formatTimestamp(event.createdAt),
            createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
            cardTitle: expectsResponse ? "Session Request" : "Session Message",
            agentCallPreview: body,
            cardTitleColor: "cyan",
            cardBorderColor: "cyan",
        };
    }

    const responseMatch = /^\[SESSION_MESSAGE_RESPONSE\s+([^\]]+)\]\n?/i.exec(source);
    if (responseMatch) {
        const header = responseMatch[1];
        const replyIntroRe = /^This is the requested cross-session response\.[^\n]*\n\n?/i;
        const body = source.slice(responseMatch[0].length).trim().replace(replyIntroRe, "").trim();
        const requestId = parseSessionMessageHeaderField(header, "request_id");
        const from = parseSessionMessageHeaderField(header, "from");
        const verdict = parseSessionMessageHeaderField(header, "verdict") || "answered";
        const lines = [
            from ? `From: session-${shortSessionId(from)}` : "",
            requestId ? `Request ID: ${requestId}` : "",
            verdict ? `Verdict: ${verdict}` : "",
            "",
            body,
        ].filter((line, index) => index === 3 || String(line || "").trim());
        return {
            id: `${event.sessionId}:${event.seq}`,
            role: "system",
            text: lines.join("\n"),
            time: formatTimestamp(event.createdAt),
            createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
            cardTitle: "Session Reply",
            agentCallPreview: body,
            cardTitleColor: "green",
            cardBorderColor: "green",
        };
    }

    return null;
}

function deriveChatRole(event, fallbackRole, text, { textTrusted = true } = {}) {
    if (event?.eventType === "system.message") return "system";
    if (textTrusted && (fallbackRole === "user" || fallbackRole === "assistant") && isInternalSystemLikeText(text)) return "system";
    return fallbackRole;
}

function sharesClientMessageId(left, right) {
    const leftIds = Array.isArray(left?.clientMessageIds) ? left.clientMessageIds : [];
    const rightIds = Array.isArray(right?.clientMessageIds) ? right.clientMessageIds : [];
    if (leftIds.length === 0 || rightIds.length === 0) return null; // unknown
    return leftIds.some((id) => rightIds.includes(id));
}

function areMessagesEquivalent(left, right) {
    if (!left || !right) return false;
    if (left.role !== right.role) return false;
    // Different agents can send the same short acknowledgement. Only a
    // durable identity or a redelivered queue envelope can merge those calls.
    if (left.sender?.kind === "agent" || right.sender?.kind === "agent") {
        return left.sender?.kind === right.sender?.kind
            && left.sender?.sessionId === right.sender?.sessionId
            && (left.id === right.id || sharesClientMessageId(left, right) === true);
    }
    // Identical text in separate model messages still represents separate
    // preview slots (and one may later become the final answer).
    if (left.role === "assistant" && left.messageId && right.messageId) {
        return left.messageId === right.messageId;
    }
    // Canvas revision lines are platform-minted, exactly-once (one durable
    // event per rev), and share identical text by design (the artifact://
    // link) — the redelivery time-window below would eat rev N-1 on every
    // reload, making the transcript disagree with what live append showed.
    if (left.kind === "canvas-update" || right.kind === "canvas-update"
        || left.kind === "chat-call" || right.kind === "chat-call"
        || left.kind === "session-warning" || right.kind === "session-warning"
        || left.kind === "fifo-overflow" || right.kind === "fifo-overflow"
        || left.kind === "turn-control" || right.kind === "turn-control"
        || left.kind === "turn-stop-legacy" || right.kind === "turn-stop-legacy") {
        return left.kind === right.kind && left.id === right.id;
    }
    if ((left.kind === "canvas-action") !== (right.kind === "canvas-action")) {
        return false;
    }
    // Distinct items split from the same durable event (e.g. two identical
    // canvas button presses merged into one turn) are never redeliveries of
    // each other.
    if (sameSplitSourceEvent(left, right)) {
        return false;
    }

    const leftText = comparableMessageText(left);
    const rightText = comparableMessageText(right);
    if (!leftText || !rightText || leftText !== rightText) return false;

    // clientMessageIds are authoritative when both sides carry them: a
    // duroxide activity retry re-records the SAME queue message (same ids)
    // regardless of how many seconds the retry took, while a user deliberately
    // re-sending identical text mints fresh ids and must stay two bubbles.
    const sharedId = sharesClientMessageId(left, right);
    if (sharedId != null) return sharedId;

    const leftTime = Number(left.createdAt || 0);
    const rightTime = Number(right.createdAt || 0);
    if (left.optimistic || right.optimistic) return true;
    if (!leftTime || !rightTime) return false;
    return Math.abs(leftTime - rightTime) <= 10_000;
}

function groupSplitChatMessages(chat = []) {
    const groups = [];
    for (const message of chat) {
        if (!message) continue;
        const current = groups[groups.length - 1];
        if (current && sameSplitSourceEvent(current[0], message)) {
            current.push(message);
        } else {
            groups.push([message]);
        }
    }
    return groups;
}

function collectGroupClientMessageIds(group) {
    const ids = new Set();
    for (const item of group) {
        if (!Array.isArray(item?.clientMessageIds)) continue;
        for (const id of item.clientMessageIds) {
            if (typeof id === "string" && id) ids.add(id);
        }
    }
    return Array.from(ids);
}

function areSplitGroupsEquivalent(leftGroup, rightGroup) {
    if (leftGroup.length !== rightGroup.length || leftGroup.length < 2) return false;
    for (let index = 0; index < leftGroup.length; index += 1) {
        const left = leftGroup[index];
        const right = rightGroup[index];
        if (!left || !right) return false;
        if (left.role !== right.role || left.kind !== right.kind) return false;
        if (left.sender?.kind === "agent" || right.sender?.kind === "agent") {
            if (left.sender?.kind !== right.sender?.kind
                || left.sender?.sessionId !== right.sender?.sessionId) {
                return false;
            }
        }
        const leftText = comparableMessageText(left);
        const rightText = comparableMessageText(right);
        if (!leftText || !rightText || leftText !== rightText) return false;
    }

    const leftIds = collectGroupClientMessageIds(leftGroup);
    const rightIds = collectGroupClientMessageIds(rightGroup);
    if (leftIds.length > 0 && rightIds.length > 0) {
        return leftIds.some((id) => rightIds.includes(id));
    }

    const leftTime = Number(leftGroup[0]?.createdAt || 0);
    const rightTime = Number(rightGroup[0]?.createdAt || 0);
    if (!leftTime || !rightTime) return false;
    return Math.abs(leftTime - rightTime) <= 10_000;
}

export function dedupeChatMessages(chat = []) {
    const groups = groupSplitChatMessages(chat);
    const dedupedGroups = [];

    for (const group of groups) {
        const previousGroup = dedupedGroups[dedupedGroups.length - 1];
        if (!previousGroup) {
            dedupedGroups.push(group);
            continue;
        }

        // Single-item groups follow the exact pre-existing message dedupe rules.
        if (previousGroup.length === 1 && group.length === 1) {
            const previous = previousGroup[0];
            const message = group[0];
            if (!areMessagesEquivalent(previous, message)) {
                dedupedGroups.push(group);
                continue;
            }
            if (previous?.optimistic && !message?.optimistic) {
                dedupedGroups[dedupedGroups.length - 1] = [message];
                continue;
            }
            if (!previous?.optimistic && message?.optimistic) {
                continue;
            }

            const previousTime = Number(previous?.createdAt || 0);
            const currentTime = Number(message?.createdAt || 0);
            const winner = currentTime >= previousTime ? message : previous;
            // Two durable copies of the same user message = the runtime
            // re-delivered it to the model after a mid-turn worker retry.
            // Collapse to one bubble stamped with the LATEST delivery time and
            // mark it so the transcript can show a redelivery glyph.
            if (winner.role === "user" && !previous?.optimistic && !message?.optimistic) {
                const firstDeliveredAt = Math.min(
                    Number(previous?.firstDeliveredAt || previousTime || Infinity),
                    Number(message?.firstDeliveredAt || currentTime || Infinity),
                );
                dedupedGroups[dedupedGroups.length - 1] = [{
                    ...winner,
                    redelivered: true,
                    ...(Number.isFinite(firstDeliveredAt) ? { firstDeliveredAt } : {}),
                }];
                continue;
            }
            dedupedGroups[dedupedGroups.length - 1] = [winner];
            continue;
        }

        // An optimistic single bubble adjacent to a split group reconciles
        // against any matching item in that group without collapsing non-matching
        // single events (e.g. a single press followed by a merged turn).
        if (previousGroup.length === 1 && previousGroup[0]?.optimistic && group.length > 1) {
            if (group.some((item) => areMessagesEquivalent(previousGroup[0], item))) {
                dedupedGroups[dedupedGroups.length - 1] = group;
                continue;
            }
            dedupedGroups.push(group);
            continue;
        }
        if (previousGroup.length > 1 && group.length === 1 && group[0]?.optimistic) {
            if (previousGroup.some((item) => areMessagesEquivalent(item, group[0]))) {
                continue;
            }
            dedupedGroups.push(group);
            continue;
        }

        // Multi-item split groups collapse only when the entire split group
        // matches the immediately preceding split group (activity retry of a
        // merged turn).
        if (areSplitGroupsEquivalent(previousGroup, group)) {
            const previousTime = Number(previousGroup[0]?.createdAt || 0);
            const currentTime = Number(group[0]?.createdAt || 0);
            const winnerGroup = currentTime >= previousTime ? group : previousGroup;
            const firstDeliveredAt = Math.min(
                Number(previousGroup[0]?.firstDeliveredAt || previousTime || Infinity),
                Number(group[0]?.firstDeliveredAt || currentTime || Infinity),
            );
            dedupedGroups[dedupedGroups.length - 1] = winnerGroup.map((item) => (
                item.role === "user" && !item.optimistic
                    ? {
                        ...item,
                        redelivered: true,
                        ...(Number.isFinite(firstDeliveredAt) ? { firstDeliveredAt } : {}),
                    }
                    : item
            ));
            continue;
        }

        dedupedGroups.push(group);
    }

    return dedupedGroups.flat();
}

// In a multi-writer session the runtime prepends a `[FROM: name (relation)]`
// attribution line to the prompt so the agent knows who is speaking. The chat
// pane conveys the same thing through the message's speaker label + color, so
// strip the raw marker from the DISPLAY text (the structured `sender` below
// drives the label). Only a leading marker is removed.
function stripLeadingSenderMarker(text) {
    return typeof text === "string"
        ? text.replace(/^\[FROM:[^\]\n]*\]\n?/, "")
        : text;
}

/** A workflow execution event as a system session line (see workflow-sessions.js). */
function buildWorkflowSessionMessage(event) {
    const view = describeWorkflowEvent(event);
    if (!view) return null;
    const message = buildChatMessage({ ...event, data: { content: view.text } }, "system");
    if (!message) return null;
    const runId = event?.data && typeof event.data === "object" && typeof event.data.runId === "string" && event.data.runId ? event.data.runId : null;
    return {
        ...message,
        sessionId: event.sessionId,
        workflowEvent: event.eventType,
        // The run the event is of (UI-8: a step log shows the selected run's), when it names one.
        ...(runId ? { workflowRunId: runId } : {}),
        ...(view.kind === "card"
            ? { cardTitle: view.title, cardTitleColor: view.color }
            : { workflowNotice: { title: view.title, summary: view.summary, color: view.color } }),
    };
}

function buildChatMessage(event, role, { neutral = false } = {}) {
    const rawText = messageTextFromEvent(event);
    // Text makes a card or a system row only where it can be the runtime's own (review SF-D1): never for a neutral merged
    // turn, never for a person's or an agent's stamped message.
    const textTrusted = !neutral && !stampedByPersonOrAgent(event);
    const sessionMessageCard = textTrusted ? buildSessionMessageChatCard(event, rawText) : null;
    if (sessionMessageCard) return sessionMessageCard;
    const workflowUpdateCard = neutral ? null : buildWorkflowUpdateSessionCard(event, rawText);
    if (workflowUpdateCard) return workflowUpdateCard;

    // The attribution prefix and any embedded system notice come off BEFORE
    // the canvas check. A collaborator pressing a button in the drawn page
    // arrives as `[FROM: …]\n[canvas-action] {…}\n\n[SYSTEM: …]`: testing the
    // raw text misses it on both ends, and the message then prints as an
    // ordinary chat line with its raw JSON payload showing.
    const visibleText = stripLeadingSenderMarker(extractVisibleChatText(rawText, role));

    // A structured canvas response — the browser sent it on the viewer's
    // behalf after validating it against the drawn contract. One item shape
    // from ONE builder, so bulk load and live append cannot disagree. The
    // portal collapses it to one row; the host shows a compact line.
    if (role === "user" && !neutral && isCanvasActionContent(visibleText)) {
        const parsed = parseCanvasActionContent(visibleText);
        if (parsed) {
            return {
                id: `${event.sessionId}:${event.seq}`,
                kind: "canvas-action",
                role: "user",
                action: parsed.action,
                data: parsed.data,
                text: visibleText,
                time: formatTimestamp(event.createdAt),
                createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
                // Without the ids, the distinct-ids rule can never fire and two
                // genuine same-payload submissions within 10s collapse to one
                // falsely-"redelivered" bubble while the activity feed shows two.
                ...(Array.isArray(event?.data?.clientMessageIds) && event.data.clientMessageIds.length > 0
                    ? { clientMessageIds: event.data.clientMessageIds }
                    : {}),
            };
        }
    }

    const text = visibleText;
    if (!hasVisibleMessageText(text)) return null;
    const clientMessageIds = Array.isArray(event?.data?.clientMessageIds)
        ? event.data.clientMessageIds.filter((id) => typeof id === "string" && id)
        : [];
    // Structured sender identity (security model): who sent this message. The
    // chat selector uses it to label the line with the sender's name and a
    // distinct color when it is not the current viewer.
    const sender = event?.data?.sender && typeof event.data.sender === "object"
        ? event.data.sender
        : null;
    // Image attachment refs recorded by the runTurn activity — rendered as
    // chips under the user message (bytes stay in the artifact store).
    const attachments = Array.isArray(event?.data?.attachments)
        ? event.data.attachments.filter((a) => a && typeof a.filename === "string" && a.filename)
        : [];
    const messageId = typeof event?.data?.messageId === "string" && event.data.messageId
        ? event.data.messageId
        : null;
    const chatRole = deriveChatRole(event, role, text, { textTrusted });
    // Model commentary is a durable user-facing progress update. Once it has
    // been recorded as assistant.message it belongs in the transcript like
    // any other agent message; only transient live-turn output and an
    // unclassified/final response use the preview shell. Treating commentary
    // as a preview hid milestone updates behind a collapsed "Agent update"
    // disclosure even though the model had explicitly sent them to the user.
    const assistantPhase = chatRole === "assistant"
        ? String(event?.data?.phase || "").trim().toLowerCase()
        : "";
    // OpenAI models label a message written between tool calls "commentary"
    // and the answer "final_answer". Other models (Claude) send no phase: the
    // same message is one that calls tools. Treat it as commentary too, so a
    // mid-turn update (a question's options, a progress report) shows in full
    // with every model, instead of in a bounded "Agent update" box.
    const callsTools = chatRole === "assistant" && !assistantPhase
        && Array.isArray(event?.data?.toolRequests) && event.data.toolRequests.length > 0;
    const isAssistantCommentary = assistantPhase === "commentary" || callsTools;
    return {
        id: `${event.sessionId}:${event.seq}`,
        role: chatRole,
        text,
        time: formatTimestamp(event.createdAt),
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
        ...(clientMessageIds.length > 0 ? { clientMessageIds } : {}),
        ...(sender ? { sender } : {}),
        // Issue 513: the session's opening prompt, recorded with this marker. The chat selector draws it as a row
        // of its own. A message without the marker gets no key.
        ...(event?.data?.bootstrap === true ? { bootstrap: true } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(messageId ? { messageId } : {}),
        ...(chatRole === "assistant" ? (isAssistantCommentary ? {
            assistantCommentary: true,
        } : {
            assistantPreview: true,
            responsePending: true,
            responseFinal: false,
            responseCanFinalize: !event?.data?.parentToolCallId && !event?.data?.toolRequests?.length,
            ...(typeof event?.data?.reasoningText === "string" && event.data.reasoningText
                ? { liveReasoningText: event.data.reasoningText } : {}),
        }) : {}),
    };
}

// A saved assistant.message is not necessarily the answer: a single runTurn
// can contain many tool-loop utterances. Only its successful durable boundary
// promotes the last eligible message. Use the same rule for replay and append.
// A turn that ends to wait (a timer, a cron, a question to the user, waiting
// for sub-agents) ended normally too: the model called the tool, then wrote
// its answer. Only a failed, cancelled or stopped turn has no answer.
const UNFINISHED_TURN_RESULTS = new Set(["error", "failure", "cancelled", "stopped"]);
function settleAssistantResponses(chat, event) {
    const resultType = event?.data?.resultType || event?.data?.result;
    const successful = event?.eventType === "session.turn_completed"
        && !UNFINISHED_TURN_RESULTS.has(resultType);
    let finalIndex = -1;
    for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (chat[index]?.responsePending) {
            if (successful && chat[index].responseCanFinalize) finalIndex = index;
            break;
        }
    }
    for (let index = 0; index < chat.length; index += 1) {
        if (chat[index]?.responsePending) chat[index] = {
            ...chat[index], responsePending: false, responseFinal: index === finalIndex,
        };
    }
}

/** Apply one transient `turn` topic snapshot without touching durable events/seq. */
export function applyLiveTurnToHistory(history, payload, meta = {}) {
    if (!payload) return history;
    if (payload.phase === "idle") return clearLiveTurnFromHistory(history, null, payload.streamId || null);
    if (payload.phase !== "live") return history;
    const messageId = typeof payload.messageId === "string" && payload.messageId ? payload.messageId : null;
    const reasoningId = typeof payload.reasoningId === "string" && payload.reasoningId ? payload.reasoningId : null;
    const liveKey = messageId || (reasoningId ? `reasoning:${reasoningId}` : "active-turn");
    const createdAt = Number(meta.createdAt) || Date.now();
    const current = history || { chat: [], activity: [], events: [], lastSeq: 0 };
    const oldChat = current.chat || [];
    // Durable truth wins even when a delayed retained snapshot arrives later.
    if ((messageId && oldChat.some((item) => !item.liveTurn && item.messageId === messageId))
        || (current.closedLiveKeys || []).includes(liveKey)
        || (payload.streamId && (current.closedLiveStreams || []).includes(payload.streamId))) return current;
    const matches = (item) => item?.liveTurn === true && (
        item?.liveKey === liveKey
        || (messageId && item?.messageId === messageId)
        || (reasoningId && item?.reasoningId === reasoningId && (!item.messageId || !messageId))
    );
    const firstMatch = oldChat.findIndex(matches);
    const previous = firstMatch >= 0 ? oldChat[firstMatch] : null;
    const chat = oldChat.filter((item) => !matches(item));
    const reasoningText = typeof payload.reasoningText === "string" ? payload.reasoningText : "";
    const text = typeof payload.text === "string" ? payload.text : "";
    const liveStartedAt = Number(previous?.liveStartedAt || previous?.createdAt) || createdAt;
    // Reasoning and answer text are one visual turn, not two independently
    // mounted transcript rows. Keeping them in one keyed item lets the browser
    // collapse reasoning above the answer and lets the durable final settle
    // into the exact same React component instead of flashing between nodes.
    const replacement = (reasoningText || text) ? [{
        id: previous?.id || `live:${meta.sessionId || ""}:${liveKey}`,
        role: "assistant",
        ...(messageId ? { messageId } : {}),
        ...(reasoningId ? { reasoningId } : {}),
        liveKey: previous?.liveKey || liveKey,
        liveTurn: true,
        ...(meta.updatedAt ? { liveUpdatedAt: meta.updatedAt } : {}),
        streamId: payload.streamId || previous?.streamId || null,
        streaming: true,
        truncated: payload.truncated === true,
        text,
        reasoningText,
        liveStartedAt,
        createdAt: liveStartedAt,
        time: "",
    }] : [];
    chat.splice(firstMatch < 0 ? chat.length : Math.min(firstMatch, chat.length), 0, ...replacement);
    return { ...current, chat };
}

export function clearLiveTurnFromHistory(history, messageId = null, streamId = null) {
    if (!history?.chat) return history;
    const chat = history.chat.filter((item) => !(
        item?.liveTurn === true && (!messageId || item?.messageId === messageId) && (!streamId || item?.streamId === streamId)
    ));
    const retired = history.chat.filter((item) => item.liveTurn && (!messageId || item.messageId === messageId) && (!streamId || item.streamId === streamId));
    const closedLiveKeys = [...new Set([...(history.closedLiveKeys || []),
        ...retired.flatMap((item) => [item.liveKey, item.messageId, item.reasoningId && `reasoning:${item.reasoningId}`].filter(Boolean)),
    ])].slice(-256);
    const closedLiveStreams = [...new Set([...(history.closedLiveStreams || []),
        ...(!messageId ? retired.map((item) => item.streamId).filter(Boolean) : []),
        ...(streamId ? [streamId] : []),
    ])].slice(-256);
    return chat.length === history.chat.length && !streamId ? history : { ...history, chat, closedLiveKeys, closedLiveStreams };
}

// The Copilot SDK echoes the system prompt as a system.message on EVERY
// turn, and the worker keeps only its length (session-proxy.ts, "Full content
// omitted from CMS"; a 120-char snippet before stage 2). For one release (0.5.47) each echo also
// got a collapsed row in the chat pane — one per turn, and opening it showed
// the snippet, not the prompt. Activity feed only, as before.
function shouldRenderSystemMessageAsActivity(event) {
    // Most system.message events stay out of the chat pane. They include the
    // per-turn system prompt sent to the LLM plus internal rehydration notices,
    // and the full content remains in CMS for diagnostics. Cross-session
    // request/reply protocol prompts are the exception because they are the
    // durable user-visible communication channel between sessions.
    if (event?.eventType !== "system.message") return false;
    // A workflow's message (batch 7, w-4) is shown in the session too, as its "Workflow · <type>" card; only when its
    // recorded sender is the workflow's (SF-2, UI-5).
    const text = messageTextFromEvent(event);
    const update = parseWorkflowUpdateText(text);
    return !isSessionMessageText(text) && !(update && isWorkflowUpdateSender(event?.data?.sender, update.type));
}

function buildEmbeddedSystemNoticeActivityItems(event, role) {
    return extractEmbeddedSystemNoticeTexts(messageTextFromEvent(event), role)
        .map((text, index) => formatActivity({
            ...event,
            seq: `${event?.seq ?? "?"}:system:${index + 1}`,
            eventType: "system.message",
            data: { content: text },
        }))
        .filter(Boolean);
}

function reconcileOptimisticMessage(chat, incomingMessage) {
    if (!Array.isArray(chat) || incomingMessage?.role !== "user") {
        return [...(chat || [])];
    }

    const incomingIds = Array.isArray(incomingMessage.clientMessageIds) ? incomingMessage.clientMessageIds : [];
    const normalizedIncoming = normalizeMessageText(incomingMessage.text);
    const parsedExchange = parseAskedAndAnsweredExchange(incomingMessage.text);
    const normalizedAnsweredText = parsedExchange ? normalizeMessageText(parsedExchange.answer) : "";
    let removedByText = false;

    return chat.filter((message) => {
        if (!message?.optimistic || message.role !== incomingMessage.role) return true;
        if (incomingIds.length > 0 && sharesClientMessageId(message, incomingMessage) === true) {
            return false;
        }
        if (removedByText) return true;
        const normalizedMessageText = normalizeMessageText(message.text);
        if (normalizedMessageText !== normalizedIncoming && normalizedMessageText !== normalizedAnsweredText) return true;
        removedByText = true;
        return false;
    });
}

function messageTextFromEvent(event) {
    const data = event?.data;
    if (typeof data === "string") return data;
    if (data && typeof data === "object") {
        if (typeof data.content === "string") return data.content;
        if (typeof data.text === "string") return data.text;
        if (typeof data.message === "string") return data.message;
        if (typeof data.question === "string") return data.question;
    }
    return summarizeJson(data);
}

function flattenRunsText(runs) {
    return (runs || []).map((run) => run?.text || "").join("");
}

function summarizeActivityPreview(text, maxLen = 120) {
    const compact = String(text || "")
        .replace(/\s+/g, " ")
        .trim();
    if (!compact) return "";
    return compact.length > maxLen
        ? `${compact.slice(0, maxLen - 3)}...`
        : compact;
}

function joinUniqueActivityDetail(parts = []) {
    const seen = new Set();
    const normalized = [];
    for (const part of parts) {
        const text = String(part || "").trim();
        if (!text) continue;
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push(text);
    }
    return normalized.join(" | ");
}

function formatDehydrationActivityDetail(event, fallbackBody = "") {
    return joinUniqueActivityDetail([
        event?.data?.reason,
        event?.data?.detail,
        event?.data?.message,
        event?.data?.error,
        fallbackBody,
    ]);
}

function formatLossyHandoffActivityDetail(event, fallbackBody = "") {
    return joinUniqueActivityDetail([
        event?.data?.message,
        event?.data?.detail,
        event?.data?.error,
        fallbackBody,
    ]);
}

function formatRehydrationActivityDetail(event, fallbackBody = "") {
    const rawBody = messageTextFromEvent(event);
    const stripped = stripLeadingRehydrationNoticeText(fallbackBody);
    return joinUniqueActivityDetail([
        stripLeadingRehydrationNoticeText(rawBody),
        stripped,
        event?.data?.detail,
        event?.data?.message,
    ]);
}

function formatToolArgValue(value) {
    if (value == null) return "null";
    if (typeof value === "string") {
        return JSON.stringify(value.length > 32 ? `${value.slice(0, 29)}...` : value);
    }
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (Array.isArray(value)) return `[${value.length}]`;
    if (typeof value === "object") return "{...}";
    return String(value);
}

function formatToolArgsSummary(toolName, args) {
    if (!args || typeof args !== "object") return "";

    if (toolName === "wait") {
        const seconds = args.seconds != null ? `${args.seconds}s` : "?";
        const preserve = args.preserveWorkerAffinity === true ? " preserve=true" : "";
        const reason = typeof args.reason === "string" && args.reason
            ? ` reason=${JSON.stringify(args.reason)}`
            : "";
        return ` ${seconds}${preserve}${reason}`;
    }

    if (toolName === "cron") {
        if (args.action === "cancel") return " cancel";
        const seconds = args.seconds != null ? `${args.seconds}s` : "?";
        const reason = typeof args.reason === "string" && args.reason
            ? ` reason=${JSON.stringify(args.reason)}`
            : "";
        return ` ${seconds}${reason}`;
    }

    const entries = Object.entries(args)
        .slice(0, 4)
        .map(([key, value]) => `${key}=${formatToolArgValue(value)}`);
    if (entries.length === 0) return "";
    const suffix = Object.keys(args).length > entries.length ? ", ..." : "";
    return ` ${entries.join(", ")}${suffix}`;
}

function buildActivityPrefix(time) {
    return time ? [{ text: `[${time}] `, color: "white" }] : [];
}

function buildLabeledActivityRuns(time, label, labelColor, detail = "", detailColor = "white") {
    return [
        ...buildActivityPrefix(time),
        { text: label, color: labelColor },
        ...(detail ? [{ text: ` ${detail}`, color: detailColor }] : []),
    ];
}

function formatEventSnippet(event, maxLen = 96) {
    const body = summarizeActivityPreview(stripTerminalMarkupTags(messageTextFromEvent(event)), maxLen);
    return body || "";
}


function formatToolActivityRuns(time, event, phase = "start") {
    const toolCallId = typeof event?.data?.toolCallId === "string" ? event.data.toolCallId : "";
    const requestId = typeof event?.data?.requestId === "string" ? event.data.requestId : "";
    const toolName = event?.data?.toolName
        || event?.data?.name
        || (toolCallId ? `tool call ${toolCallId.slice(0, 8)}` : requestId ? `tool request ${requestId.slice(0, 8)}` : "tool");
    const args = event?.data?.arguments || event?.data?.args;
    const durableSessionId = event?.data?.durableSessionId;
    const summary = formatToolArgsSummary(toolName, args);
    const phasePrefix = phase === "start"
        ? "▶"
        : phase === "partial"
            ? "…"
            : "✓";
    const phaseColor = phase === "start"
        ? "yellow"
        : phase === "partial"
            ? "cyan"
            : "green";

    return [
        ...buildActivityPrefix(time),
        {
            text: `${phasePrefix} ${toolName}${summary}`,
            color: phaseColor,
        },
        ...(durableSessionId
            ? [{ text: ` [sess ${shortSessionId(durableSessionId)}]`, color: "gray" }]
            : []),
    ];
}

function formatActivity(event) {
    const time = formatTimestamp(event.createdAt);
    const body = formatEventSnippet(event);
    let runs = null;

    // Native child transcripts remain inspectable as events, but only their
    // lifecycle belongs in the parent's activity feed.
    if (event.eventType?.startsWith("native.") || event.eventType === "session.background_tasks_changed") return null;
    // An end's mark (session.end_requested, recorded before a done or cancel is queued) has no row of its own: the
    // command and the end already show.
    if (event.eventType === "session.end_requested") return null;
    switch (event.eventType) {
        case "subagent.started":
        case "subagent.completed":
        case "subagent.failed": {
            const phase = event.eventType.slice("subagent.".length);
            const name = event.data?.agentDisplayName || event.data?.agentName || "agent";
            const duration = Number.isFinite(event.data?.durationMs)
                ? ` (${formatHumanDurationSeconds(event.data.durationMs / 1000)})` : "";
            runs = buildLabeledActivityRuns(time, "[native agent]", "cyan", `${name} ${phase}${duration}`, phase === "failed" ? "red" : "white");
            break;
        }
        case "subagent.configured":
        case "assistant.usage":
        case "session.info":
        case "session.idle":
        case "session.usage_info":
        case "pending_messages.modified":
        case "pending_messages.cancelled":
        case "abort":
        case "assistant.turn_end":
        case "assistant.streaming_progress":
            return null;

        case "model.call_start": {
            const model = String(event?.data?.model || event?.data?.modelId || "model").split(":").pop();
            runs = buildLabeledActivityRuns(time, "[model]", "cyan", `calling ${model}`, "white");
            break;
        }

        case "tools_sandbox.profile_repinned": {
            const { profileId = "sandbox", previousRevision, newRevision } = event.data ?? {};
            runs = buildLabeledActivityRuns(time, "[sandbox]", "cyan",
                `takes the new version of ${profileId} (${previousRevision} → ${newRevision})`, "white");
            break;
        }

        case "session.artifact_presented": {
            const data = (event?.data ?? {}) || {};
            const filename = String(data.filename || "artifact");
            const note = typeof data.note === "string" && data.note.trim() ? ` — ${data.note.trim()}` : "";
            runs = buildLabeledActivityRuns(time, "[show]", "cyan", `${filename}${note}`, "white");
            break;
        }

        case "session.canvas_updated": {
            const data = (event?.data ?? {}) || {};
            const rev = Number(data.rev) || 0;
            const note = typeof data.note === "string" && data.note.trim() ? ` — ${data.note.trim()}` : "";
            // Server-side artifact draws record their source; surfacing it here
            // distinguishes "rendered the stored app" from an inline redraw the
            // same honest way ticks are distinguished from draws.
            const sourceName = typeof data.source?.filename === "string" && data.source.filename.trim()
                ? ` from ${data.source.filename.trim()}`
                : "";
            runs = buildLabeledActivityRuns(time, "[canvas]", "cyan", `rev ${rev}${sourceName}${note}`, "white");
            break;
        }

        case "session.canvas_data": {
            // A data TICK, deliberately distinct from a full redraw: the page
            // patched itself in place; no document was replaced.
            const data = (event?.data ?? {}) || {};
            const dataRev = Number(data.dataRev) || 0;
            const kb = Number.isFinite(Number(data.sizeBytes)) ? ` (${(Number(data.sizeBytes) / 1024).toFixed(1)} KB)` : "";
            const note = typeof data.note === "string" && data.note.trim() ? ` — ${data.note.trim()}` : "";
            runs = buildLabeledActivityRuns(time, "[canvas]", "cyan", `data tick ${dataRev}${kb}${note}`, "white");
            break;
        }

        case "tool.execution_start":
            runs = formatToolActivityRuns(time, event, "start");
            break;

        case "tool.execution_complete":
            runs = formatToolActivityRuns(time, event, "complete");
            break;

        case "tool.execution_partial_result":
        case "tool.shell_output":
            runs = formatToolActivityRuns(time, event, "partial");
            break;

        case "tool.execution_progress": {
            const data = (event?.data ?? {}) || {};
            const toolName = data.toolName || data.name || "tool";
            const detail = typeof data.message === "string" && data.message
                ? data.message
                : typeof data.detail === "string" && data.detail
                    ? data.detail
                    : (data.percent != null ? `${Math.round(Number(data.percent))}%` : "running…");
            runs = buildLabeledActivityRuns(time, "[tool]", "cyan", `${toolName} ${detail}`, "white");
            break;
        }

        case "assistant.reasoning":
            runs = buildLabeledActivityRuns(time, "[reasoning]", "gray", body || "…", "white");
            break;

        case "assistant.intent": {
            const data = (event?.data ?? {}) || {};
            const text = typeof data.summary === "string" && data.summary
                ? data.summary
                : typeof data.intent === "string" && data.intent
                    ? data.intent
                    : (body || "");
            runs = buildLabeledActivityRuns(time, "[intent]", "gray", text || "…", "white");
            break;
        }

        case "assistant.turn_start":
            runs = buildLabeledActivityRuns(time, "[turn start]", "gray", body);
            break;

        case "session.turn_completed":
            runs = buildLabeledActivityRuns(
                time,
                "[turn completed]",
                "gray",
                event?.data?.iteration != null ? `iter ${event.data.iteration}` : body,
            );
            break;

        case "session.lossy_handoff":
            runs = buildLabeledActivityRuns(
                time,
                "[lossy handoff]",
                "yellow",
                formatLossyHandoffActivityDetail(event, body) || "handoff to a new worker",
            );
            break;

        case "session.dehydrated":
            runs = buildLabeledActivityRuns(
                time,
                "[dehydrated]",
                "cyan",
                formatDehydrationActivityDetail(event, body),
            );
            break;

        case "session.hydrated":
        case "session.rehydrated":
            runs = buildLabeledActivityRuns(time, "[rehydrated]", "green", body);
            break;

        case "session.wait_started": {
            const seconds = event?.data?.seconds != null ? `${event.data.seconds}s` : "?";
            const reason = typeof event?.data?.reason === "string" && event.data.reason
                ? ` reason=${JSON.stringify(event.data.reason)}`
                : "";
            const preserve = event?.data?.preserveAffinity ? " preserve=true" : "";
            runs = buildLabeledActivityRuns(time, "[wait]", "yellow", `${seconds}${preserve}${reason}`.trim());
            break;
        }

        case "session.signal_received":
        case "session.signal_consumed":
        case "session.signal_dropped":
        case "session.signal_duplicate":
        case "session.signal_wait_started":
        case "session.signal_wait_interrupted":
        case "session.signal_wait_rearmed":
        case "session.signal_wait_timeout":
        case "session.signal_wait_cancelled":
        case "session.signal_race_resolved":
            runs = buildLabeledActivityRuns(time, "[signal]", "cyan", formatSignalEventText(event.eventType, event.data));
            break;

        case "session.input_required_started":
            runs = buildLabeledActivityRuns(time, "[input]", "yellow", body);
            break;

        case "session.agent_spawned":
            runs = buildLabeledActivityRuns(
                time,
                "[spawn]",
                "cyan",
                event?.data?.agentId || shortSessionId(event?.data?.childSessionId),
                "white",
            );
            break;

        case "session.cron_started":
            runs = buildLabeledActivityRuns(
                time,
                "[cron]",
                "magenta",
                `started${event?.data?.seconds != null ? ` ${event.data.seconds}s` : ""}${event?.data?.reason ? ` reason=${JSON.stringify(event.data.reason)}` : ""}`,
            );
            break;

        case "session.cron_at_scheduled":
        case "session.cron_at_started":
            runs = buildLabeledActivityRuns(
                time,
                "[cron]",
                "magenta",
                `scheduled${event?.data?.nextFireAt ? ` ${formatCronTimestamp(event.data.nextFireAt)}` : ""}${event?.data?.reason ? ` reason=${JSON.stringify(event.data.reason)}` : ""}`,
            );
            break;

        case "session.cron_fired":
            runs = buildLabeledActivityRuns(
                time,
                "[cron]",
                "magenta",
                `fired${event?.data?.reason ? ` reason=${JSON.stringify(event.data.reason)}` : ""}`,
            );
            break;

        case "session.cron_at_fired":
            runs = buildLabeledActivityRuns(
                time,
                "[cron]",
                "magenta",
                `fired${event?.data?.scheduledAt ? ` ${formatCronTimestamp(event.data.scheduledAt)}` : ""}${event?.data?.reason ? ` reason=${JSON.stringify(event.data.reason)}` : ""}`,
            );
            break;

        case "session.cron_cancelled":
        case "session.cron_at_cancelled":
            runs = buildLabeledActivityRuns(
                time,
                "[cron]",
                "magenta",
                `cancelled${event?.data?.reason ? ` reason=${JSON.stringify(event.data.reason)}` : ""}`,
            );
            break;

        case "session.cron_at_completed":
            runs = buildLabeledActivityRuns(
                time,
                "[cron]",
                "magenta",
                `completed${event?.data?.reason ? ` reason=${JSON.stringify(event.data.reason)}` : ""}`,
            );
            break;

        case "session.command_received":
            runs = buildLabeledActivityRuns(
                time,
                "[command]",
                "magenta",
                `/${event?.data?.cmd || "?"}${body ? ` ${body}` : ""}`,
            );
            break;

        case "session.command_completed":
            runs = buildLabeledActivityRuns(
                time,
                "[command]",
                "magenta",
                `/${event?.data?.cmd || "?"} ok${body ? ` ${body}` : ""}`,
            );
            break;

        case "session.model_changed": {
            // Structured data only — messageTextFromEvent finds nothing, so
            // without this case the generic fallback printed a bare
            // "[session.model_changed]" that named neither model.
            const from = shortModelName(event?.data?.oldModel) || "default";
            const to = shortModelName(event?.data?.newModel) || "default";
            const effort = event?.data?.newReasoningEffort;
            const effortChanged = effort && effort !== event?.data?.oldReasoningEffort;
            const tier = event?.data?.newContextTier;
            const tierChanged = tier && tier !== event?.data?.oldContextTier && tier !== "default";
            const extras = [
                ...(event?.data?.source === "provider_removed"
                    ? [`provider ${event?.data?.provider || "removed"} deleted`] : []),
                ...(effortChanged ? [`effort ${effort}`] : []),
                ...(tierChanged ? [`context ${tier}`] : []),
            ];
            runs = buildLabeledActivityRuns(
                time,
                "[model]",
                "cyan",
                `${from} → ${to}${extras.length ? ` (${extras.join(", ")})` : ""}`,
            );
            break;
        }

        case "session.compaction_start":
        case "session.compaction_complete":
            runs = formatCompactionActivityRuns(time, event.eventType, event.data || {});
            break;

        case "session.error":
            runs = buildLabeledActivityRuns(time, "[error]", "red", body || "session error", "white");
            break;

        case "session.fifo_overflow":
            runs = buildLabeledActivityRuns(time, "[queue]", "red", formatFifoOverflowActivityDetail(event?.data), "white");
            break;

        // Owner decision Q2: the workflow reminded this agent session, inside its turn, to finish its step.
        case "runtime.workflow_step_reminded": {
            const data = event?.data ?? {};
            const step = typeof data.stateId === "string" && data.stateId ? `step '${data.stateId}'` : "its step";
            const count = Number.isSafeInteger(data.n) && Number.isSafeInteger(data.max) ? ` (${data.n} of ${data.max})` : "";
            runs = buildLabeledActivityRuns(time, "[workflow]", "gray", `Reminded to finish ${step}${count}`, "gray");
            break;
        }

        case "system.message":
            if (isRehydrationNoticeText(messageTextFromEvent(event))) {
                runs = buildLabeledActivityRuns(
                    time,
                    "[rehydrated]",
                    "green",
                    formatRehydrationActivityDetail(event, body) || "conversation preserved",
                );
            } else {
                runs = buildLabeledActivityRuns(time, "[system]", "gray", body || "system message");
            }
            break;

        default:
            runs = [
                ...buildActivityPrefix(time),
                { text: `[${event.eventType}]`, color: "gray" },
                ...(body ? [{ text: ` ${body}`, color: "white" }] : []),
            ];
            break;
    }

    return {
        id: `${event.sessionId}:${event.seq}`,
        eventType: event.eventType,
        time,
        seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : 0,
        createdAt: event?.createdAt instanceof Date
            ? event.createdAt.getTime()
            : (event?.createdAt ? new Date(event.createdAt).getTime() : 0),
        text: flattenRunsText(runs),
        line: runs,
    };
}

export function getNextHistoryEventLimit(currentLimit = DEFAULT_HISTORY_EVENT_LIMIT) {
    const safeCurrent = Math.max(DEFAULT_HISTORY_EVENT_LIMIT, Number(currentLimit) || DEFAULT_HISTORY_EVENT_LIMIT);
    const nextLimit = HISTORY_EVENT_LIMIT_STEPS.find((limit) => limit > safeCurrent);
    return nextLimit || Math.min(100_000, safeCurrent * 2);
}

/**
 * The canvas event's chat item, shared verbatim by the bulk loader and the
 * live append path — a reload must not change the transcript. `text` carries
 * the bare artifact URI so link-extracting helpers can inspect `artifact://`
 * links from message text; the rendered line builds its own runs and never
 * shows this string.
 */
function buildCanvasChatItem(event) {
    const sessionId = event.sessionId || null;
    return {
        id: `${event.sessionId || ""}:${event.seq}:canvas`,
        kind: "canvas-update",
        role: "canvas-update",
        sessionId,
        rev: Number(event?.data?.rev) || 0,
        note: typeof event?.data?.note === "string" ? event.data.note : "",
        text: sessionId ? `artifact://${sessionId}/canvas.html` : "",
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
    };
}

/** The diagnostic feed line for a validated canvas response. */
function buildCanvasActionActivity(event, item, index = 0) {
    const time = formatTimestamp(event.createdAt);
    const detail = `action ${item.action}${Object.keys(item.data || {}).length ? " " + summarizeJson(item.data) : ""}`;
    const runs = buildLabeledActivityRuns(time, "[canvas]", "cyan", detail, "white");
    return {
        id: index > 0 ? `${event.sessionId}:${event.seq}:canvas-action:${index}` : `${event.sessionId}:${event.seq}:canvas-action`,
        eventType: event.eventType,
        time,
        seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : 0,
        createdAt: event.createdAt instanceof Date ? event.createdAt.getTime() : new Date(event.createdAt).getTime(),
        text: flattenRunsText(runs),
        line: runs,
    };
}

export function buildHistoryModel(events = [], options = {}) {
    const requestedLimit = Math.max(
        DEFAULT_HISTORY_EVENT_LIMIT,
        Number(options.requestedLimit ?? options.eventLimit ?? DEFAULT_HISTORY_EVENT_LIMIT) || DEFAULT_HISTORY_EVENT_LIMIT,
    );
    const chat = [];
    const activity = [];
    const storedEvents = [];

    for (const event of events) {
        storedEvents.push(event);
        appendNativeTaskEvent(chat, event);
        settleChatCalls(chat, event);
        appendParentChatCall(chat, event);
        appendSessionWarning(chat, event);
        if (["user.message", "session.turn_completed", "session.turn_stopped", "session.epoch_committed"].includes(event.eventType)) {
            settleAssistantResponses(chat, event);
        }
        if (isWorkflowEvent(event)) {
            const message = buildWorkflowSessionMessage(event);
            if (message) appendWorkflowProgress(chat, event, message);
            continue;
        }
        if (event.eventType === "user.message") {
            activity.push(...buildEmbeddedSystemNoticeActivityItems(event, "user"));
            const items = buildUserMessageItems(event);
            chat.push(...items);
            let actionIndex = 0;
            for (const item of items) {
                if (item?.kind === "canvas-action") {
                    const actionActivity = buildCanvasActionActivity(event, item, actionIndex++);
                    if (actionActivity) activity.push(actionActivity);
                }
            }
            continue;
        }
        if (event.eventType === "session.canvas_updated") {
            // A flagged chat item, not a plain message: the portal chat skips
            // it (the canvas pane updating is the signal there), while
            // text-only consumers can read the bare artifact URI from `text`.
            chat.push(buildCanvasChatItem(event));
            const activityItem = formatActivity(event);
            if (activityItem) activity.push(activityItem);
            continue;
        }
        if (event.eventType === "assistant.message") {
            activity.push(...buildEmbeddedSystemNoticeActivityItems(event, "assistant"));
            const message = buildChatMessage(event, "assistant");
            if (message) chat.push(message);
            continue;
        }
        if (event.eventType === "system.message") {
            if (shouldRenderSystemMessageAsActivity(event)) {
                const activityItem = formatActivity(event);
                if (activityItem) activity.push(activityItem);
            } else {
                const message = buildChatMessage(event, "system");
                if (message) chat.push(message);
            }
            continue;
        }
        if (event.eventType === "session.epoch_committed") {
            chat.push(buildEpochDividerItem(event));
            continue;
        }
        if (event.eventType === "session.regenerate_refused") {
            chat.push(buildRegenRefusedItem(event));
            continue;
        }
        if (event.eventType === "session.regenerate_failed") {
            chat.push(buildRegenFailedItem(event));
            continue;
        }
        if (event.eventType === "session.fifo_overflow") {
            chat.push(buildFifoOverflowItem(event, formatTimestamp(event.createdAt), eventTimeMs(event)));
            const activityItem = formatActivity(event);
            if (activityItem) activity.push(activityItem);
            continue;
        }
        if (event.eventType === "user.steer" || event.eventType === "user.stop") {
            chat.push(buildTurnControlItem(event));
            continue;
        }
        if (event.eventType === "session.turn_stopped") {
            const legacyStop = buildLegacyStopItem(event);
            if (legacyStop) chat.push(legacyStop);
        }
        const activityItem = formatActivity(event);
        if (activityItem) activity.push(activityItem);
    }
    const controlLabels = collectTurnControlLabels(storedEvents);
    const labelledChat = hasTurnControlLabels(controlLabels)
        ? chat.map((item) => labelTurnControlItem(item, controlLabels))
        : chat;

    return {
        chat: dedupeChatMessages(labelledChat),
        activity,
        events: storedEvents.slice(-requestedLimit),
        loadedEventLimit: requestedLimit,
        loadedEventCount: storedEvents.length,
        hasOlderEvents: storedEvents.length >= requestedLimit,
    };
}

export function appendEventToHistory(history, event) {
    const existingEvents = Array.isArray(history?.events) ? history.events : [];
    const loadedEventLimit = Math.max(
        DEFAULT_HISTORY_EVENT_LIMIT,
        Number(history?.loadedEventLimit ?? DEFAULT_HISTORY_EVENT_LIMIT) || DEFAULT_HISTORY_EVENT_LIMIT,
    );
    const nextEvents = existingEvents.length > 0 && existingEvents[existingEvents.length - 1]?.seq === event?.seq
        ? existingEvents
        : [...existingEvents, event].slice(-loadedEventLimit);
    const next = {
        nativeTaskSnapshot: history?.nativeTaskSnapshot,
        closedLiveKeys: history?.closedLiveKeys || [],
        closedLiveStreams: history?.closedLiveStreams || [],
        chat: clampHistoryItems(history?.chat || [], loadedEventLimit),
        activity: clampHistoryItems(history?.activity || [], loadedEventLimit),
        events: nextEvents,
        // The replay cursor. A seq-less event (plane-synthesized canvas
        // ticks are transient and carry none) must never poison it —
        // lastSeq=undefined reads as afterSeq 0 on the next sync and the
        // whole transcript re-merges, duplicated.
        lastSeq: Number.isFinite(Number(event.seq)) ? event.seq : (history?.lastSeq || 0),
        loadedEventLimit,
        loadedEventCount: Math.max(Number(history?.loadedEventCount || 0), nextEvents.length),
        hasOlderEvents: Boolean(history?.hasOlderEvents),
        // clientMessageIds whose turn was user-stopped mid-flight. Carried
        // across appends so a prompt stays flagged even as the transcript
        // clamps/reloads.
        stoppedMessageIds: Array.isArray(history?.stoppedMessageIds) ? history.stoppedMessageIds : [],
    };

    appendNativeTaskEvent(next.chat, event);
    settleChatCalls(next.chat, event);
    appendParentChatCall(next.chat, event);
    appendSessionWarning(next.chat, event);
    next.chat = clampHistoryItems(next.chat, loadedEventLimit);

    if (isWorkflowEvent(event)) {
        const message = buildWorkflowSessionMessage(event);
        if (message) {
            appendWorkflowProgress(next.chat, event, message);
            next.chat = clampHistoryItems(next.chat, loadedEventLimit);
        }
        return next;
    }

    if (["user.message", "session.turn_completed", "session.turn_stopped", "session.epoch_committed"].includes(event.eventType)) {
        settleAssistantResponses(next.chat, event);
    }

    // A stopped turn leaves a durable session.turn_stopped carrying the
    // interrupted prompt's clientMessageIds. Record them and retroactively
    // flag any matching transcript message (the user.message usually lands
    // first, at turn start; the stop lands at turn end).
    if (event.eventType === "session.turn_stopped") {
        const ids = Array.isArray(event?.data?.clientMessageIds)
            ? event.data.clientMessageIds.filter((id) => typeof id === "string" && id)
            : [];
        if (ids.length > 0) {
            const merged = new Set([...next.stoppedMessageIds, ...ids]);
            next.stoppedMessageIds = Array.from(merged);
            next.chat = next.chat.map((m) => (
                Array.isArray(m.clientMessageIds) && m.clientMessageIds.some((id) => merged.has(id))
                    ? { ...m, stopped: true }
                    : m
            ));
        }
        const legacyStop = buildLegacyStopItem(event);
        if (legacyStop && !next.chat.some((item) => item.id === legacyStop.id)) {
            next.chat = clampHistoryItems([...next.chat, legacyStop], loadedEventLimit);
        }
        next.activity = clampHistoryItems([...next.activity, formatActivity(event)], loadedEventLimit);
        Object.assign(next, clearLiveTurnFromHistory(next));
        return next;
    }

    if (event.eventType === "user.steer" || event.eventType === "user.stop") {
        const item = buildTurnControlItem(event);
        if (!next.chat.some((existing) => existing.id === item.id)) {
            // A label that arrived first (only on a replayed window) still applies.
            next.chat = clampHistoryItems([...next.chat, labelTurnControlItem(item, collectTurnControlLabels(nextEvents))], loadedEventLimit);
        }
        return next;
    }
    if (event.eventType === "session.control_outcome" || event.eventType === "session.carried_steers_closed") {
        next.chat = applyTurnControlLabelEvent(next.chat, event);
        return next;
    }
    // A label input that also keeps its activity line.
    if (event.eventType === "session.steer_confirmed") next.chat = applyTurnControlLabelEvent(next.chat, event);

    if (event.eventType === "user.message") {
        next.activity.push(...buildEmbeddedSystemNoticeActivityItems(event, "user"));
        const items = buildUserMessageItems(event);
        let actionIndex = 0;
        for (const item of items) {
            if (item?.kind === "canvas-action") {
                const actionActivity = buildCanvasActionActivity(event, item, actionIndex++);
                if (actionActivity) next.activity.push(actionActivity);
            }
        }
        next.activity = clampHistoryItems(next.activity, loadedEventLimit);
        if (!items.length) return next;
        for (const item of items) {
            // Prospective flag: covers a bulk load where the stop event arrived
            // before this message in the reduce order.
            if (Array.isArray(item.clientMessageIds)
                && item.clientMessageIds.some((id) => next.stoppedMessageIds.includes(id))) {
                item.stopped = true;
            }
            if (item.role === "user" && item.kind !== "canvas-action") {
                next.chat = reconcileOptimisticMessage(next.chat, item);
            }
        }
        next.chat.push(...items);
        next.chat = clampHistoryItems(dedupeChatMessages(next.chat), loadedEventLimit);
        return next;
    }
    if (event.eventType === "session.canvas_updated") {
        // Same flagged chat item the bulk loader builds — the live path and
        // the history path must agree or a reload would change the transcript.
        next.chat.push(buildCanvasChatItem(event));
        next.chat = clampHistoryItems(next.chat, loadedEventLimit);
        const canvasActivity = formatActivity(event);
        if (canvasActivity) {
            next.activity.push(canvasActivity);
            next.activity = clampHistoryItems(next.activity, loadedEventLimit);
        }
        return next;
    }
    if (event.eventType === "assistant.message") {
        next.activity.push(...buildEmbeddedSystemNoticeActivityItems(event, "assistant"));
        next.activity = clampHistoryItems(next.activity, loadedEventLimit);
        const message = buildChatMessage(event, "assistant");
        if (!message) return next;
        const liveIndex = message.messageId
            ? next.chat.findIndex((item) => item?.liveTurn === true && item?.messageId === message.messageId)
            : -1;
        const liveItem = liveIndex >= 0 ? next.chat[liveIndex] : null;
        Object.assign(next, clearLiveTurnFromHistory(next, message.messageId || null));
        // Preserve the model-call slot when several assistant messages are
        // interleaved: the durable final replaces its own live bubble in
        // place instead of jumping behind a later streaming message.
        if (liveIndex >= 0) {
            const settledAt = Date.now();
            const liveStartedAt = Number(liveItem?.liveStartedAt || liveItem?.createdAt) || settledAt;
            if (!message.assistantCommentary) {
                // Keep the disclosure identity even for short streams.
                // Committing an answer must not reset expansion or its scroll
                // box. Durable commentary deliberately leaves this shell and
                // becomes an ordinary visible transcript message.
                Object.assign(message, {
                    streamSettling: true,
                    liveKey: liveItem?.liveKey || message.messageId,
                    liveStartedAt,
                    liveReasoningText: message.liveReasoningText || liveItem?.reasoningText || "",
                });
            }
            next.chat.splice(Math.min(liveIndex, next.chat.length), 0, message);
        }
        else next.chat.push(message);
        next.chat = clampHistoryItems(dedupeChatMessages(next.chat), loadedEventLimit);
        return next;
    }
    if (event.eventType === "session.turn_completed" || event.eventType === "session.turn_stopped") {
        Object.assign(next, clearLiveTurnFromHistory(next));
    }
    if (event.eventType === "system.message") {
        if (shouldRenderSystemMessageAsActivity(event)) {
            const activityItem = formatActivity(event);
            if (activityItem) {
                next.activity.push(activityItem);
                next.activity = clampHistoryItems(next.activity, loadedEventLimit);
            }
        } else {
            const message = buildChatMessage(event, "system");
            if (!message) return next;
            next.chat.push(message);
            next.chat = clampHistoryItems(dedupeChatMessages(next.chat), loadedEventLimit);
        }
        return next;
    }
    if (event.eventType === "session.epoch_committed") {
        next.chat.push(buildEpochDividerItem(event));
        next.chat = clampHistoryItems(next.chat, loadedEventLimit);
        return next;
    }
    if (event.eventType === "session.regenerate_refused") {
        next.chat.push(buildRegenRefusedItem(event));
        next.chat = clampHistoryItems(next.chat, loadedEventLimit);
        return next;
    }
    if (event.eventType === "session.regenerate_failed") {
        next.chat.push(buildRegenFailedItem(event));
        next.chat = clampHistoryItems(next.chat, loadedEventLimit);
        return next;
    }
    if (event.eventType === "session.fifo_overflow") {
        const item = buildFifoOverflowItem(event, formatTimestamp(event.createdAt), eventTimeMs(event));
        if (!next.chat.some((existing) => existing.id === item.id)) {
            next.chat.push(item);
            next.chat = clampHistoryItems(next.chat, loadedEventLimit);
        }
        const activityItem = formatActivity(event);
        if (activityItem && !next.activity.some((existing) => existing.id === activityItem.id)) {
            next.activity.push(activityItem);
            next.activity = clampHistoryItems(next.activity, loadedEventLimit);
        }
        return next;
    }
    const activityItem = formatActivity(event);
    if (activityItem) {
        next.activity.push(activityItem);
        next.activity = clampHistoryItems(next.activity, loadedEventLimit);
    }
    return next;
}

/**
 * Take the change that inserted events make to a rebuilt list (`before` to
 * `after`) over to the list on screen. What they do not change stays as it is,
 * also items whose events already left the window: those come after the items
 * of `earlier` (events inserted before the window) and before all others.
 */
function applyRebuiltItems(shown, { earlier, before, after }, replacements = new Map()) {
    const shownById = new Map(shown.map((item) => [item.id, item]));
    const beforeById = new Map(before.map((item) => [item.id, item]));
    const afterIds = new Set(after.map((item) => item.id));
    const earlierIds = new Set(earlier.map((item) => item.id));
    const left = shown.filter((item) => !beforeById.has(item.id) && !afterIds.has(item.id));
    const items = [];
    let leftAt = -1;
    for (const item of after) {
        const previous = beforeById.get(item.id);
        const held = shownById.get(item.id);
        if (leftAt < 0 && !earlierIds.has(item.id)) leftAt = items.length;
        if (previous && JSON.stringify(previous) === JSON.stringify(item)) {
            if (held) items.push(held);
        } else {
            items.push({ ...(held || replacements.get(item.id)), ...item });
        }
    }
    items.splice(leftAt < 0 ? items.length : leftAt, 0, ...left);
    return items;
}

/**
 * Add durable events a loaded window lacks, in order. The chat and activity
 * change only where these events change them. The cursor never moves back.
 */
export function mergeHistoryEvents(history, events) {
    const loaded = Array.isArray(history?.events) ? history.events : [];
    const known = new Set(loaded.map((event) => event?.seq));
    const added = [];
    for (const event of events || []) {
        if (!Number.isFinite(event?.seq) || known.has(event.seq)) continue;
        known.add(event.seq);
        added.push(event);
    }
    if (added.length === 0) return history;
    added.sort((a, b) => a.seq - b.seq);
    // A loaded event without a seq keeps its place.
    const combined = [];
    let next = 0;
    for (const event of loaded) {
        while (next < added.length && added[next].seq < event?.seq) combined.push(added[next++]);
        combined.push(event);
    }
    combined.push(...added.slice(next));

    // A live preview ends as it does on append: its saved message takes over
    // its identity, and the end of its turn removes it.
    let base = history || {};
    const settled = new Map();
    for (const event of added) {
        const messageId = event.eventType === "assistant.message" ? event.data?.messageId : null;
        const preview = messageId && base.chat?.find((item) => item.liveTurn && item.messageId === messageId);
        if (!preview) continue;
        const message = appendEventToHistory({ chat: [preview], activity: [], events: [], lastSeq: 0 }, event).chat[0];
        if (message) settled.set(message.id, message);
        base = clearLiveTurnFromHistory(base, messageId);
    }
    // The turn end was missed, so previews of a newer turn may be here already.
    // Both times are the server's: a preview updated later is not of that turn.
    const turnEnd = added.findLast((event) => ["session.turn_completed", "session.turn_stopped"].includes(event.eventType));
    for (const item of turnEnd ? base.chat || [] : []) {
        if (item.liveTurn && item.streamId && Date.parse(item.liveUpdatedAt) <= eventTimeMs(turnEnd)) {
            base = clearLiveTurnFromHistory(base, null, item.streamId);
        }
    }

    const oldest = loaded.find((event) => Number.isFinite(event?.seq))?.seq;
    const [earlier, before, after] = [added.filter((event) => event.seq < oldest), loaded, combined]
        .map((list) => buildHistoryModel(list, { requestedLimit: list.length }));
    const rebuilt = (key) => ({ earlier: earlier[key], before: before[key], after: after[key] });
    const isLocal = (item) => item.liveTurn || item.optimistic;
    const chat = base.chat || [];
    return {
        ...base,
        chat: dedupeChatMessages([
            ...applyRebuiltItems(chat.filter((item) => !isLocal(item)), rebuilt("chat"), settled),
            ...chat.filter(isLocal),
        ]),
        activity: applyRebuiltItems(base.activity || [], rebuilt("activity")),
        events: combined,
        lastSeq: Math.max(Number(base.lastSeq) || 0, added.at(-1).seq),
        loadedEventCount: Math.max(Number(base.loadedEventCount) || 0, combined.length),
    };
}

/**
 * Events of a server read at or below the cursor are normally loaded already.
 * One that is not was overtaken: a later live event moved the cursor past it
 * while the read was in flight (a reconnect), and no later sync reads it again.
 * A read that ends before a window with older pages is left out: the events
 * between them are unknown, and the hole would never be filled.
 */
export function insertOvertakenEvents(history, events) {
    const lastSeq = Number(history?.lastSeq) || 0;
    const overtaken = (events || []).filter((event) => event?.seq <= lastSeq);
    if (overtaken.length === 0) return history;
    const oldest = history.events?.find((event) => Number.isFinite(event?.seq))?.seq;
    if (history.hasOlderEvents && !events.some((event) => event?.seq >= oldest)) return history;
    return mergeHistoryEvents(history, overtaken);
}

export function createSplashCard(branding, session = null, { loading = false } = {}) {
    const sessionSplash = typeof session?.splash === "string" && session.splash.trim()
        ? session.splash
        : null;
    const splash = sessionSplash || branding?.splash;
    if (!splash) return [];
    // The narrow-viewport variant must come from the same source as the
    // splash it replaces (a session splash never falls back to the branding
    // mobile art). The renderer swaps it in when the main art is wider than
    // the pane.
    const mobileSource = sessionSplash ? session?.splashMobile : branding?.splashMobile;
    const mobileSplash = typeof mobileSource === "string" && mobileSource.trim() ? mobileSource : null;
    const title = session?.isSystem
        ? canonicalSystemTitle(session, branding?.title || "PilotSwarm")
        : (session?.title || branding?.title || "PilotSwarm");
    const hint = loading
        ? "{gray-fg}Loading conversation…{/gray-fg}"
        : "{gray-fg}Start interacting with this session to replace the splash screen.{/gray-fg}";
    return [{
        id: `splash:${title}`,
        role: "system",
        text: `${splash}\n\n${hint}`,
        ...(mobileSplash ? { mobileText: `${mobileSplash}\n\n${hint}` } : {}),
        time: "",
        splash: true,
    }];
}

export function buildSessionLabel(session) {
    const title = session.title || shortSessionId(session.sessionId);
    const shortId = shortSessionId(session.sessionId);
    return title.includes(shortId) ? title : `${title} (${shortId})`;
}
