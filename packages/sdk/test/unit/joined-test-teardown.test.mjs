import test from "node:test";
import assert from "node:assert/strict";
import { createJoinedTestTeardown } from "../helpers/joined-test-teardown.mjs";

for (const firstPath of ["lexical", "after-hook"]) {
    test(`teardown joins in-flight cleanup when ${firstPath} disposal starts first`, async () => {
        let after;
        const scope = createJoinedTestTeardown({ signal: new AbortController().signal, after: (fn) => { after = fn; } });
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const events = [];
        scope.defer(() => { events.push("dependencies closed"); });
        scope.defer(async () => {
            events.push("shutdown");
            entered.resolve();
            await release.promise;
            events.push("reaped");
        });
        const first = firstPath === "lexical" ? scope[Symbol.asyncDispose]() : after();
        await entered.promise;
        const second = firstPath === "lexical" ? after() : scope[Symbol.asyncDispose]();
        try {
            assert.ok(first === second, "both disposal paths must await the same cleanup promise");
            assert.deepEqual(events, ["shutdown"]);
        } finally {
            release.resolve();
            await Promise.all([first, second]);
        }
        assert.deepEqual(events, ["shutdown", "reaped", "dependencies closed"]);
    });
}

test("abort stops resumed acquisition and joins its late resource before releasing dependencies", async () => {
    const controller = new AbortController();
    let after;
    const scope = createJoinedTestTeardown({ signal: controller.signal, after: (fn) => { after = fn; } });
    const started = Promise.withResolvers();
    const acquired = Promise.withResolvers();
    const releasing = Promise.withResolvers();
    const released = Promise.withResolvers();
    const events = [];
    scope.defer(() => { events.push("dependencies closed"); });
    const acquisition = scope.acquire(() => {
        started.resolve();
        return acquired.promise;
    }, async (resource) => {
        assert.equal(resource, "owned");
        events.push("resource closing");
        releasing.resolve();
        await released.promise;
        events.push("resource closed");
    });
    await started.promise;
    const abort = new Error("runner aborted");
    controller.abort(abort);
    const cleanup = after();
    const rejected = assert.rejects(acquisition, error => error === abort);
    let startedAgain = false;
    await assert.rejects(scope.acquire(() => { startedAgain = true; }, () => {}), error => error === abort);
    assert.equal(startedAgain, false);
    assert.throws(() => scope.checkActive(), error => error === abort);
    acquired.resolve("owned");
    await releasing.promise;
    try {
        assert.deepEqual(events, ["resource closing"]);
        assert.ok(scope[Symbol.asyncDispose]() === cleanup);
    } finally {
        released.resolve();
        await Promise.all([cleanup, rejected]);
    }
    assert.deepEqual(events, ["resource closing", "resource closed", "dependencies closed"]);
});

test("normal cleanup also fences new work and preserves both body and cleanup errors", async () => {
    let after;
    const scope = createJoinedTestTeardown({ signal: new AbortController().signal, after: (fn) => { after = fn; } });
    const bodyError = new Error("body failed");
    const cleanupError = new Error("reap failed");
    let dependentClosed = false;
    scope.defer(() => { dependentClosed = true; });
    scope.defer(() => { throw cleanupError; });
    await assert.rejects(async () => {
        await using teardown = scope;
        throw bodyError;
    }, error => error instanceof SuppressedError && error.error === cleanupError && error.suppressed === bodyError);
    assert.equal(dependentClosed, true);
    assert.throws(() => scope.checkActive(), /Fixture teardown has started/);
    assert.throws(() => scope.defer(() => {}), /Fixture teardown has started/);
    await assert.rejects(scope.acquire(() => assert.fail("must not acquire"), () => {}), /Fixture teardown has started/);
    await assert.rejects(after(), error => error === cleanupError);
});

test("failed acquisition preserves its error without releasing an unacquired resource", async (t) => {
    await using scope = createJoinedTestTeardown(t);
    const failure = new Error("acquire failed");
    await assert.rejects(scope.acquire(() => { throw failure; }, () => assert.fail("no resource was acquired")),
        error => error === failure);
});
