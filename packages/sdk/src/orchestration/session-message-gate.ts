import { hasSessionMessageAdmission, SESSION_MESSAGE_REFUSALS, sessionMessageCheckNeeded } from "../session-message-admission.js";
import type { DurableSessionRuntime } from "./state.js";
import { validClientMessageIds } from "./utils.js";

/**
 * 1.0.90: recheck one queued session message or Workflow message for this session, now (a fresh activity call: an
 * earlier answer is never reused). True releases it. A refusal or a failed check drops it, with nothing recorded on
 * this session and nothing entered in its duplicate window (the activity records the fixed reason on the sender's when
 * one is known). `provenOlder`: an item without an admission that an older execution carried (in the FIFO, the pending
 * prompt, the owed retry or the budget stash); every arrival without one at this version is refused.
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Arrive, Take, Dispatch, ReleaseStash, Retry
 */
export function* recheckQueuedSessionMessageItem(
    runtime: DurableSessionRuntime,
    item: { prompt?: unknown; sender?: unknown; clientMessageIds?: unknown },
    stage: "arrival" | "release",
    provenOlder: boolean,
): Generator<any, boolean, any> {
    const ids = validClientMessageIds(item.clientMessageIds);
    let answer: any = null;
    try {
        answer = yield runtime.manager.recheckSessionMessage({
            recipientSessionId: runtime.input.sessionId, stage, clientMessageIds: ids,
            sender: item.sender && typeof item.sender === "object" ? item.sender : null,
            prompt: typeof item.prompt === "string" ? item.prompt : null, provenOlder,
        });
    } catch {
        answer = null;
    }
    if (answer?.allow === true) return true;
    const reason = typeof answer?.reason === "string" ? answer.reason : SESSION_MESSAGE_REFUSALS.CHECK_UNAVAILABLE;
    runtime.ctx.traceInfo(`[session-message] ${stage}: a queued message was refused (${reason}) and dropped`);
    return false;
}

/**
 * An item an execution before 1.0.90 carried, which may hold follow-ups merged into it: released only between two
 * sessions of the ambient default identity (session-messages.ts bothAmbientDefault), otherwise quarantined.
 * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla ReleasePending (OlderComposite, DefaultPair)
 */
export function* releaseOlderCarriedMessage(
    runtime: DurableSessionRuntime,
    item: { prompt?: unknown; sender?: unknown; clientMessageIds?: unknown },
): Generator<any, boolean, any> {
    try {
        const answer: any = yield runtime.manager.releaseSessionMessages({
            recipientSessionId: runtime.input.sessionId,
            items: [{ clientMessageIds: validClientMessageIds(item.clientMessageIds), sender: item.sender && typeof item.sender === "object" ? item.sender : null,
                prompt: typeof item.prompt === "string" ? item.prompt : null, provenOlder: true, olderCarry: true }],
        });
        return answer?.decisions?.[0]?.allow === true;
    } catch {
        return false;
    }
}

/** At a release: whether an item that needs the recheck passes it now (an item that needs none passes). */
export function* releaseQueuedMessage(
    runtime: DurableSessionRuntime,
    item: { prompt?: unknown; sender?: unknown; clientMessageIds?: unknown },
): Generator<any, boolean, any> {
    if (!sessionMessageCheckNeeded(item, runtime.input.sessionId)) return true;
    return yield* recheckQueuedSessionMessageItem(runtime, item, "release", !hasSessionMessageAdmission(item.clientMessageIds));
}
