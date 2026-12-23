export function createJoinedTestTeardown(t) {
    const stack = new AsyncDisposableStack();
    let cleanup;
    const checkActive = () => {
        t.signal.throwIfAborted();
        if (cleanup) throw new Error("Fixture teardown has started");
    };
    // AsyncDisposableStack's second disposeAsync call does not join its first call.
    const dispose = () => cleanup ??= Promise.resolve().then(() => stack.disposeAsync());
    t.after(dispose);
    return {
        checkActive,
        defer(cleanup) {
            checkActive();
            stack.defer(cleanup);
        },
        async acquire(start, release) {
            checkActive();
            const pending = Promise.resolve().then(() => { checkActive(); return start(); });
            // Register before awaiting: timeout cleanup must own a resource that arrives late.
            stack.defer(async () => {
                let resource;
                try { resource = await pending; }
                catch { return; } // Failed acquisition is reported by the body; there is no resource to release.
                await release(resource);
            });
            const resource = await pending;
            checkActive();
            return resource;
        },
        dispose,
        [Symbol.asyncDispose]: dispose,
    };
}
