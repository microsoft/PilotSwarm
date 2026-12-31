/**
 * Queueing a workflow's message for its parent session: a live run's end notice.
 *
 * The message is queued only while the parent's session orchestration runs (adversarial review WFO-3). For a parent
 * whose orchestration ended, or does not exist, nothing is queued and the caller is told that it was not delivered (the
 * notice then records the parent as not told). The parent can still end between the status read and the queueing:
 * duroxide then keeps the message for an instance that no longer runs, nobody reads it, and the caller records the
 * parent as told (a documented limit; verification D-T6).
 */

/** The duroxide client calls the delivery needs. */
export interface WorkflowParentQueue {
    getStatus(instanceId: string): Promise<{ status: string }>;
    enqueueEvent(instanceId: string, queueName: string, data: string): Promise<void>;
}

/** Optional lifetime fence for marked system Workflow notices. */
export interface WorkflowParentDeliveryOptions {
    /** When present, enqueue only if the parent session's live lifetime still matches. */
    expectedLifetimeId?: string | null;
    /** Fresh reader for the parent session's current lifetime id, invoked right before enqueue. */
    readCurrentLifetimeId?: () => Promise<string | null>;
}

export interface WorkflowParentDeliveryResult {
    delivered: boolean;
    notStarted?: boolean;
    lifetimeMismatch?: boolean;
}

const ENDED_PARENT_STATUSES = ["Completed", "Failed", "Terminated"];

/**
 * The worker's parent delivery over `client` (the Workflow runtime's notifyParent). Deployed check DS-2: a parent with
 * no session orchestration (a session made without a first message starts its orchestration only with that message) is not
 * delivered to, and says `notStarted`: the caller may keep the message for that session's first turn (a run's end notice
 * keeps it as a session note); an ended one is not delivered to. When `options.expectedLifetimeId` is provided (marked
 * system Workflow runs), the parent's current lifetime is re-verified immediately before enqueueing and mismatches are
 * refused without enqueueing.
 */
export function workflowParentNotifier(client: WorkflowParentQueue) {
    return async (
        parentSessionId: string,
        prompt: string,
        sender: { kind: "system"; display: string },
        clientMessageId?: string,
        options?: WorkflowParentDeliveryOptions,
    ): Promise<WorkflowParentDeliveryResult> => {
        const instanceId = `session-${parentSessionId}`;
        const status = (await client.getStatus(instanceId)).status;
        if (status === "NotFound") return { delivered: false, notStarted: true };
        if (ENDED_PARENT_STATUSES.includes(status)) return { delivered: false };
        if (options && options.expectedLifetimeId !== undefined) {
            const expected = typeof options.expectedLifetimeId === "string" ? options.expectedLifetimeId.trim() : "";
            if (!expected || typeof options.readCurrentLifetimeId !== "function") {
                return { delivered: false, lifetimeMismatch: true };
            }
            const current = await options.readCurrentLifetimeId();
            if (current !== expected) {
                return { delivered: false, lifetimeMismatch: true };
            }
        }
        await client.enqueueEvent(
            instanceId,
            "messages",
            JSON.stringify({ prompt, sender, ...(clientMessageId ? { clientMessageIds: [clientMessageId] } : {}) }),
        );
        return { delivered: true };
    };
}
