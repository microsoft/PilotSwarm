const eventsOf = (controller, sessionId) => controller.getState().history.bySessionId.get(sessionId)?.events || [];

/** The number of the event that shows this prompt in the controller's transcript. */
function receiptSeq(controller, sessionId, item) {
    return eventsOf(controller, sessionId).find((event) => (
        (event.eventType === "user.message" || event.eventType === "system.message")
        && [event.data?.clientMessageIds, event.data?.clientMessageId].flat().some((id) => id && item.clientMessageIds?.includes(id))
    ))?.seq;
}

/** Whether the transcript holds this event, or starts after it. */
function reaches(controller, sessionId, seq) {
    const events = eventsOf(controller, sessionId);
    return events.some((event) => event.seq === seq) || events[0]?.seq > seq;
}

// Each panel has its own controller, but queued prompts belong to the session.
// Mirror the parent controller's outbox so the main chat and every panel show
// the same envelopes (and therefore preserve their deduplication IDs).
export function linkSessionOutbox(parent, child, sessionId) {
    const setChildItems = child.setSessionOutboxItems.bind(child);
    const readParentItems = () => parent.getState().outbox?.bySessionId?.[sessionId] || null;
    // Prompts kept across a reload belong to the parent alone; a session open
    // only in a panel gets them here.
    parent.restoreSentPrompts(sessionId);
    let parentItems = readParentItems();
    // Prompts the parent's transcript shows and the panel's does not yet. Each
    // transcript is read on its own, so the panel keeps them until it has them.
    const awaited = new Map();
    const show = () => setChildItems(sessionId, [...[...awaited.values()].map(({ item }) => item), ...(parentItems || [])]);
    show();
    const offParent = parent.subscribe(() => {
        const current = readParentItems();
        if (current === parentItems) return;
        const before = awaited.size;
        for (const item of parentItems || []) {
            if (current?.some((candidate) => candidate.id === item.id)) continue;
            const seq = receiptSeq(parent, sessionId, item);
            if (seq !== undefined && !reaches(child, sessionId, seq)) awaited.set(item.id, { item, seq });
        }
        parentItems = current;
        show();
        if (awaited.size > before) child.syncSessionEvents(sessionId).catch(() => {});
    });
    const offChild = child.subscribe(() => {
        const before = awaited.size;
        for (const [id, { seq }] of awaited) if (reaches(child, sessionId, seq)) awaited.delete(id);
        if (awaited.size !== before) show();
    });
    const mirroredSet = (targetSessionId, items) => {
        if (targetSessionId === sessionId) parent.setSessionOutboxItems(sessionId, items.filter((item) => !awaited.has(item.id)));
        else setChildItems(targetSessionId, items);
    };
    child.setSessionOutboxItems = mirroredSet;
    // The panel loaded its history before it held these items: a receipt in
    // that history must still clear the parent's queued item.
    for (const event of eventsOf(child, sessionId)) {
        child.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
    }
    let linked = true;
    return () => {
        if (!linked) return;
        linked = false;
        offParent();
        offChild();
        if (child.setSessionOutboxItems === mirroredSet) child.setSessionOutboxItems = setChildItems;
    };
}
