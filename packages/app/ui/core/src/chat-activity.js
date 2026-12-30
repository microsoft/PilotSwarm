import { formatTimestamp } from "./formatting.js";

// Only user-relevant calls belong in the conversation. Diagnostics (including
// empty-response notices) remain in Activity. These types also survive paging.
export const CHAT_CALL_EVENT_TYPES = [
    "tool.execution_start", "tool.execution_complete",
    "tool.execution_partial_result", "tool.shell_output", "tool.execution_progress",
    "external_tool.requested", "external_tool.completed",
    "session.agent_spawned",
];
const callTypes = new Set(CHAT_CALL_EVENT_TYPES);
const agentTools = /(?:^|[.:/])(?:spawn_agent|message_agent|send_message|send_session_message|reply_session_message|wait_for_agents|check_agents|complete_agent|cancel_agent|stop_agent_turn|delete_agent|list_agents)$/;

export function callText(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function firstCallLine(value) {
    return callText(value).split(/\r?\n/).find(line => line.trim())?.trim() || "";
}

function argumentPreview(args) {
    if (!args || typeof args !== "object") return firstCallLine(args);
    // Prefer the human instruction/command over JSON's opening brace.
    for (const key of ["command", "cmd", "task", "message", "prompt", "subject", "body", "query", "path", "reason", "agent_ids", "agent_id"]) {
        if (args[key] != null) return firstCallLine(typeof args[key] === "object" ? JSON.stringify(args[key]) : args[key]);
    }
    return Object.entries(args).map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`).join(" · ").split(/\r?\n/)[0];
}

/** Update one disclosure in place; never coalesce distinct calls by text. */
export function appendChatCall(chat, event) {
    if (!callTypes.has(event?.eventType)) return false;
    const data = event.data || {};
    const namespace = `${event.sessionId}:${data.durableSessionId || ""}`;
    const keys = [data.toolCallId && `call:${data.toolCallId}`, data.requestId && `request:${data.requestId}`].filter(Boolean);
    const spawned = event.eventType === "session.agent_spawned";
    if (spawned) keys.push(`spawn:${event.seq}`);
    const index = keys.length ? chat.findIndex(item => item.kind === "chat-call" && item.namespace === namespace && item.callKeys.some(key => keys.includes(key))) : -1;
    const previous = index >= 0 ? chat[index] : null;
    // SDK external completion only dismisses its request UI. Without the
    // request or execution event there is no meaningful call to display.
    if (!previous && event.eventType === "external_tool.completed") return true;
    const name = spawned ? "Agent started" : data.toolName || data.name || previous?.name || "Tool call";
    const args = data.arguments ?? data.args ?? previous?.arguments;
    const complete = event.eventType === "tool.execution_complete";
    const failed = complete && (data.success === false || Boolean(data.error));
    const item = {
        ...previous,
        id: previous?.id || `${namespace}:tool:${keys[0] || `event:${event.seq}`}`,
        kind: "chat-call", role: "tool", namespace,
        callKeys: [...new Set([...(previous?.callKeys || []), ...keys])],
        name, arguments: args,
        category: spawned || agentTools.test(name) ? "Agent" : "Tool",
        text: spawned ? firstCallLine(data.task) : argumentPreview(args) || previous?.text || "",
        time: previous?.time || formatTimestamp(event.createdAt),
        createdAt: previous?.createdAt || new Date(event.createdAt).getTime(),
        status: complete ? (failed ? "Failed" : "Done") : previous?.status || (spawned ? "Started" : "Called"),
    };
    if (!("launch" in item) && args && /^read_(bash|powershell)$/.test(name)) item.launch = launchOf(chat, item);
    if (complete) {
        item.result = data.result ?? data.output;
        item.error = data.error;
        item.partial = "";
        item.progress = "";
        delete item.shellStreamed;
    } else if (item.status === "Called") {
        if (event.eventType === "tool.execution_partial_result" && !previous?.shellStreamed
            && (event.seq == null || previous?.lastPartialSeq !== event.seq)) {
            item.partial = `${previous?.partial || ""}${data.partialOutput || ""}`;
            if (event.seq != null) item.lastPartialSeq = event.seq;
        } else if (event.eventType === "tool.shell_output") {
            const shellToken = data.sequence != null ? `seq:${data.sequence}` : (event.seq != null ? `evt:${event.seq}` : null);
            if (shellToken == null || previous?.lastPartialSeq !== shellToken) {
                item.partial = `${previous?.partial || ""}${data.text || ""}`;
                if (shellToken != null) item.lastPartialSeq = shellToken;
            }
            item.shellStreamed = true;
        }
        if (data.progressMessage) item.progress = data.progressMessage;
    }
    if (spawned) item.result = { childSessionId: data.childSessionId, agentId: data.agentId, task: data.task };
    if (index >= 0) chat[index] = item;
    else chat.push(item);
    return true;
}

export function chatCallLine(item) {
    const sections = [
        item.arguments !== undefined ? `Arguments\n${callText(item.arguments)}` : "",
        item.progress ? `Progress\n${item.progress}` : "",
        item.partial ? `Output\n${item.partial}` : "",
        item.result !== undefined ? `Result\n${callText(item.result)}` : "",
        item.error ? `Error\n${callText(item.error)}` : "",
    ].filter(Boolean);
    return {
        kind: "chatCall", callKey: item.id, category: item.category,
        text: `${item.name}${item.text ? ` — ${item.text}` : ""}`,
        body: sections.join("\n\n") || "Call recorded; no output has been recorded yet.",
        status: item.status, time: item.time, item,
    };
}

/**
 * An open call is over when its turn has ended, and when the agent begins its next step: it does that only after all calls
 * before. Such a call never says "Done", because nobody saw its end. If its end comes later, it wins.
 */
export function settleChatCalls(chat, event) {
    if (!["assistant.turn_start", "session.turn_completed", "session.turn_stopped"].includes(event?.eventType)) return;
    const status = event.eventType === "session.turn_stopped" ? "Interrupted" : "End unknown";
    chat.forEach((item, i) => { if (item?.kind === "chat-call" && item.status === "Called") chat[i] = { ...item, status }; });
}

/** What a call does, in the words of the agent. Only shells and helper tasks have such words. All other arguments stay in the disclosure. */
const wordsOf = (call) => (/^(bash|powershell|task)$/.test(call?.name) ? firstCallLine(call.arguments?.description) : "");

/** The command for which a call waits (read_bash): the last one before it in the same kind of shell with the same ID. */
function launchOf(chat, { name, namespace, arguments: args }) {
    const shellOf = ({ arguments: given, result }) => given?.shellId ?? result?.shellId
        ?? callText(result?.content ?? result).trimEnd().split("\n").at(-1).match(/^<.*\bshellId: ([\w.-]+)/)?.[1];
    const call = args?.shellId && chat.findLast((one) => one.kind === "chat-call" && one.namespace === namespace && one.name === name.slice(5) && shellOf(one) === args.shellId);
    return call ? { text: wordsOf(call), time: call.time, createdAt: call.createdAt } : undefined;
}

/** The oldest call that still runs, or null. A call that only waits for a shell has the words and the start of the command in it. */
export function runningCall(calls) {
    const call = calls.find((one) => one?.status === "Called");
    if (!call) return null;
    return { call, text: call.launch?.text || wordsOf(call) || (/^read_(bash|powershell)$/.test(call.name) ? "waits for a command" : ""), from: call.launch || call };
}

/**
 * The header of a group of calls in the session (one collapsed run of tool or agent calls): what it counts, the latest
 * call's name, and its state. A failed state is never shown beside the name of a call that succeeded: a group of more
 * than one call in which some failed says how many ("1 of 3 failed"), whichever call came last; a single failed call
 * says "Failed". While a call runs it says "Working" and names that call, also when later ones have ended; when none
 * failed, "Done", or "Interrupted" and "End unknown" (settleChatCalls). `since` is the start of the running call to the
 * minute, in the time zone of the person, and empty when none runs. `failedNames` lists the names of the calls that failed (for a tooltip).
 */
export function chatActivityRunHeader(calls) {
    const list = Array.isArray(calls) ? calls : [];
    const last = list[list.length - 1] || {};
    const running = runningCall(list.map((line) => line?.item || line));
    const latest = running ? list.find((line) => (line?.item || line) === running.call) : last;
    const active = Boolean(running) || last.status === "Started";
    const failedCalls = list.filter((call) => call?.status === "Failed");
    const failed = failedCalls.length > 0;
    const categories = new Set(list.map((call) => call?.category || "Tool"));
    const countLabel = categories.size === 1 && categories.has("Tool")
        ? `${list.length} tool ${list.length === 1 ? "call" : "calls"}`
        : categories.size === 1 && categories.has("Agent")
            ? `${list.length} agent ${list.length === 1 ? "activity" : "activities"}`
            : `${list.length} activities`;
    const nameOf = (call) => String(call?.text || call?.category || "activity").split(" — ")[0];
    const status = active ? "Working"
        : !failed ? list.find((call) => /^(Interrupted|End unknown)$/.test(call?.status))?.status || "Done"
            : list.length === 1 ? "Failed"
                : `${failedCalls.length} of ${list.length} failed`;
    return { countLabel, latestName: running?.text || nameOf(latest), latestTitle: latest.text || "", active, failed, status,
        since: running?.from.time?.slice(0, -3) || "",
        failedNames: [...new Set(failedCalls.map(nameOf))] };
}
