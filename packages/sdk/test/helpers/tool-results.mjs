/**
 * What a session's stored events prove about a tool that a real model called.
 * A name in tool.execution_start, or the right word in the reply, proves
 * neither that the call worked nor that the model read its result.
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

/** The first reply after `seq` that `matches`. */
export function replyAfter(events, seq, matches) {
    return events.find((event) => event.eventType === "assistant.message" && event.seq > seq && matches(String(event.data?.content ?? ""))) ?? null;
}
