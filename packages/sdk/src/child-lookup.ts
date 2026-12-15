// A turn's tools borrow the worker's storage pools. Limit reads across calls,
// not per tool. Only leaf reads take a slot, never a caller waiting on them.
const MAX_CHILD_READS = 8;

export function childReadLimit() {
    let active = 0;
    const waiting: Array<() => void> = [];
    // TLA+: docs/formal/child-lookup/ChildLookup.tla Acquire, Release
    return async function limit<T>(read: () => Promise<T>): Promise<T> {
        if (active < MAX_CHILD_READS) active++;
        else await new Promise<void>(resolve => waiting.push(resolve));
        try {
            return await read();
        } finally {
            const next = waiting.shift();
            if (next) next(); // Hand the occupied slot directly to the next reader.
            else active--;
        }
    };
}

// TLA+: docs/formal/child-lookup/ChildLookup.tla Request, Settle
export function sharePending<K, T>(read: (key: K) => Promise<T>) {
    const pending = new Map<K, Promise<T>>();
    return (key: K) => {
        const existing = pending.get(key);
        if (existing) return existing;
        const result = read(key).finally(() => pending.delete(key));
        pending.set(key, result);
        return result;
    };
}

// Drain started reads before the activity closes its client on failure.
export async function mapChildren<T, R>(children: T[], read: (child: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    for (let i = 0; i < children.length; i += MAX_CHILD_READS) {
        const batch = await Promise.allSettled(children.slice(i, i + MAX_CHILD_READS).map(read));
        for (const entry of batch) {
            if (entry.status === "rejected") throw entry.reason;
            results.push(entry.value);
        }
    }
    return results;
}
