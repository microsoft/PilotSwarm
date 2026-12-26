/**
 * What a session's stored events prove about a tool that a real model called.
 * A name in tool.execution_start, or the right word in the reply, proves
 * neither that the call worked nor that the model read its result. A request
 * for a timer does not prove that the timer ran.
 */

const textOf = (result) => (typeof result === "string" ? result : String(result?.content ?? ""));

/** The calls of a tool that ended with success: { seq, args, text }. */
export function successfulCalls(events, toolName) {
    return events
        .filter(({ eventType, data }) => eventType === "tool.execution_complete" && data?.toolName === toolName && data.success === true)
        .map(({ seq, data }) => ({ seq, args: data.arguments ?? {}, text: textOf(data.result) }));
}

/** The read_facts call that returned `key` with `value`, after a store_fact call that stored it. */
export function factReadBack(events, { key, value }) {
    const stored = successfulCalls(events, "store_fact").find(({ args, text }) => args.key === key && args.value === value && /"stored":\s*true/.test(text));
    if (!stored) return null;
    return successfulCalls(events, "read_facts").find(({ seq, text }) => {
        if (seq <= stored.seq) return false;
        try {
            return JSON.parse(text).facts.some((fact) => fact.key === key && fact.value === value);
        } catch {
            return false;
        }
    }) ?? null;
}

/** The check_agents call whose report has the child's id with a status under it. */
export function childStatusReport(events, childSessionId) {
    return successfulCalls(events, "check_agents").find(({ text }) => text.split(/^\s*- Agent /m).slice(1)
        .some((entry) => entry.startsWith(`session-${childSessionId}`) && /^\s*Status: \w+/m.test(entry))) ?? null;
}

/**
 * The tool names of an answer that is one JSON array of them, also in a code fence, sorted; null for any other answer. A
 * model may write the namespace that its provider puts before a name. The parallel wrapper is not a tool of the session.
 */
export function listedToolNames(answer) {
    try {
        const names = JSON.parse(answer.trim().replace(/^```(?:json)?\r?\n([^]*)\r?\n```$/, "$1"));
        return [...new Set(names.map((name) => name.replace(/^functions\./, "")))].filter((name) => !/^(multi_tool_use\.)?parallel$/.test(name)).sort();
    } catch {
        return null;
    }
}

/** How many repeats of a notice the model answered with nothing. `quietSoFar` counts the session's quiet answers after each notice, so a quiet first notice is none. */
export function quietRepeats(notices) {
    return notices.filter(({ repeat, quietSoFar }, index) => repeat && quietSoFar > (notices[index - 1]?.quietSoFar ?? 0)).length;
}

/** The first reply of the model after `seq` that `matches`. A text that the runtime wrote for a silent model has the mark `synthetic`. */
export function replyAfter(events, seq, matches) {
    return events.find((event) => event.eventType === "assistant.message" && event.seq > seq && event.data?.synthetic !== true
        && matches(String(event.data?.content ?? ""))) ?? null;
}

const firstAfter = (events, seq, eventType, matches = () => true) => events.find((event) => event.eventType === eventType && event.seq > seq && matches(event.data ?? {})) ?? null;

/**
 * The first timer that the runtime started, and its end: { started, completed }. A wait_started without `preserveAffinity`
 * is only the model's request. After an interrupt, `completed` names the seconds that were left.
 */
export function runtimeTimer(events, matches) {
    const started = firstAfter(events, 0, "session.wait_started", (data) => typeof data.preserveAffinity === "boolean" && matches(data));
    return { started, completed: started && firstAfter(events, started.seq, "session.wait_completed") };
}

/** The model's own reply to a person's message, given before the timer that the message interrupted ended. */
export function replyDuringTimer(events, prompt, matches) {
    const { started, completed } = runtimeTimer(events, matches);
    const asked = started && firstAfter(events, started.seq, "user.message", (data) => String(data.content ?? "").includes(prompt));
    const reply = asked && replyAfter(events, asked.seq, (text) => text.trim() !== "");
    return reply && completed && reply.seq < completed.seq ? reply : null;
}
