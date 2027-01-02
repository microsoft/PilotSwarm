const eventsOf = (controller, sessionId) => controller.getState().history.bySessionId.get(sessionId)?.events;

/** The event that shows this prompt in the controller's transcript. */
function receiptOf(controller, sessionId, item) {
    return eventsOf(controller, sessionId)?.find((event) => (
        (event.eventType === "user.message" || event.eventType === "system.message")
        && [event.data?.clientMessageIds, event.data?.clientMessageId].flat().some((id) => id && item.clientMessageIds?.includes(id))
    ));
}

const without = (items, others) => items.filter((item) => !others?.some((other) => other.id === item.id));

// Receipts a panel hands to the other panels while it removes the prompts, by
// prompt id. The parent may hold no transcript of the session to pass them on.
const handedOver = new Map();

// Each panel has its own controller, but queued prompts belong to the session.
// Mirror the parent controller's outbox so the main chat and every panel show
// the same envelopes (and therefore preserve their deduplication IDs).
// Each has its own transcript, too: the first one that shows a prompt gives its
// receipt to the others, so the prompt does not disappear from them.
export function linkSessionOutbox(parent, child, sessionId) {
    const setChildItems = child.setSessionOutboxItems.bind(child);
    const ownFlushes = child.outboxFlushPromises;
    if (ownFlushes?.has(sessionId)) {
        if (!parent.outboxFlushPromises.has(sessionId)) parent.outboxFlushPromises.set(sessionId, ownFlushes.get(sessionId));
        ownFlushes.delete(sessionId);
    }
    const scopedFlushes = {
        get: (id) => (id === sessionId ? parent.outboxFlushPromises : ownFlushes).get(id),
        has: (id) => (id === sessionId ? parent.outboxFlushPromises : ownFlushes).has(id),
        set: (id, p) => (id === sessionId ? parent.outboxFlushPromises : ownFlushes).set(id, p),
        delete: (id) => (id === sessionId ? parent.outboxFlushPromises : ownFlushes).delete(id),
        values: () => {
            const active = parent.outboxFlushPromises.get(sessionId);
            return active ? [active, ...ownFlushes.values()] : [...ownFlushes.values()];
        },
    };
    child.outboxFlushPromises = scopedFlushes;
    // One timer and one waiting time for the session, whichever view failed.
    // The parent holds them, so a try that waits outlives the panel. This stays
    // after the unlink: a hidden panel that still reads starts no timer of its own.
    child._outboxWaits = parent._outboxWaits;
    const scheduleOwn = Object.getPrototypeOf(child).scheduleOutboxDispatch;
    child.scheduleOutboxDispatch = (id, wait) => (id === sessionId ? parent.scheduleOutboxDispatch(id, wait) : scheduleOwn.call(child, id, wait));
    const readParentItems = () => parent.getState().outbox?.bySessionId?.[sessionId] || null;
    // Prompts kept across a reload belong to the parent alone; a session open
    // only in a panel gets them here.
    parent.restoreSentPrompts(sessionId);
    let parentItems = readParentItems();
    setChildItems(sessionId, parentItems || []);
    const unsubscribe = parent.subscribe(() => {
        const current = readParentItems();
        if (current === parentItems) return;
        const receipts = without(parentItems || [], current)
            .map((item) => receiptOf(parent, sessionId, item) || handedOver.get(item.id)).filter(Boolean);
        parentItems = current;
        child.batch(() => {
            child.showReceipts(sessionId, receipts);
            setChildItems(sessionId, current || []);
        });
    });
    const mirroredSet = (targetSessionId, items) => {
        if (targetSessionId !== sessionId) {
            setChildItems(targetSessionId, items);
            return;
        }
        const shown = without(child.getSessionOutbox(sessionId), items)
            .map((item) => [item.id, receiptOf(child, sessionId, item)]).filter(([, receipt]) => receipt);
        for (const [id, receipt] of shown) handedOver.set(id, receipt);
        parent.batch(() => {
            if (eventsOf(parent, sessionId)) parent.showReceipts(sessionId, shown.map(([, receipt]) => receipt));
            parent.setSessionOutboxItems(sessionId, items);
        });
        for (const [id] of shown) handedOver.delete(id);
    };
    child.setSessionOutboxItems = mirroredSet;
    // The panel loaded its history before it held these items: a receipt in
    // that history must still clear the parent's queued item.
    for (const event of eventsOf(child, sessionId) || []) {
        child.reconcileOutboxAgainstEvent(sessionId, event, { exact: true });
    }
    let linked = true;
    return () => {
        if (!linked) return;
        linked = false;
        unsubscribe();
        if (child.setSessionOutboxItems === mirroredSet) child.setSessionOutboxItems = setChildItems;
        if (child.outboxFlushPromises === scopedFlushes) child.outboxFlushPromises = ownFlushes;
        setChildItems(sessionId, []);
        if (readParentItems()?.some((i) => i?.authHold)) parent._onAuthResume?.();
        else if (parent.getPendingOutboxItems(sessionId).length > 0) parent.scheduleOutboxDispatch(sessionId);
    };
}
