export function createStore(reducer, initialState) {
    let state = initialState;
    const listeners = new Set();
    let batchDepth = 0;
    let batchStartState = null;
    let lastBatchAction = null;

    const notify = (action) => {
        // One failing listener must not starve the rest (outbox
        // reconciliation, renderers); its error is still reported.
        for (const listener of listeners) {
            try {
                listener(state, action);
            } catch (error) {
                console.error("[store] listener failed", error);
            }
        }
    };

    return {
        getState() {
            return state;
        },
        dispatch(action) {
            const nextState = reducer(state, action);
            if (Object.is(nextState, state)) {
                return action;
            }
            state = nextState;
            if (batchDepth > 0) {
                lastBatchAction = action;
                return action;
            }
            notify(action);
            return action;
        },
        batch(fn) {
            if (typeof fn !== "function") return undefined;
            if (batchDepth === 0) {
                batchStartState = state;
                lastBatchAction = null;
            }
            batchDepth += 1;
            try {
                return fn();
            } finally {
                batchDepth -= 1;
                if (batchDepth === 0) {
                    const changed = !Object.is(state, batchStartState);
                    const action = lastBatchAction;
                    batchStartState = null;
                    lastBatchAction = null;
                    if (changed) {
                        notify(action);
                    }
                }
            }
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}
