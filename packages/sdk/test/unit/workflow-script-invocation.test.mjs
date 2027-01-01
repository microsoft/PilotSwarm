import test from "node:test";
import assert from "node:assert/strict";
import { ManagedSession } from "../../dist/managed-session.js";
import { SessionManager } from "../../dist/session-manager.js";
import { createWorkflowToolExecutor } from "../../dist/workflow/tool-executor.js";
import { captureWorkflowTools } from "../../dist/workflow/tool-policy.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import { declareToolIdentity } from "../../dist/identity-registry.js";

// The deployment declares its tool (a tool without a declaration is refused for every caller): visible to every
// configured identity, run as the caller.
declareToolIdentity("tool:observe", { runAs: "inherit" });

const provenance = (node = "node-1") => ({
    kind: "script", workflowSessionId: "workflow", runId: "run-1", nodeExecutionId: node, stateId: "publish",
});
function fixture(onObserve) {
    const seen = [];
    const observe = { name: "observe", description: "Observe trusted host context", parameters: { type: "object" },
        handler: async (args, ctx) => {
            seen.push({ args, ctx, signalAbortedAtEntry: ctx.turnSignal?.aborted });
            await onObserve?.(args, ctx);
            return { resultType: "success", textResultForLlm: "ok" };
        } };
    const session = { abort: async () => {}, on: () => () => {} };
    const managed = new ManagedSession("workflow", session, { tools: [observe] });
    const handler = managed.buildToolHandlers({ session, pendingActions: [], queuedActions: [] }).find(t => t.name === "observe").handler;
    const metadata = [{ name: "observe", description: observe.description, input_schema: observe.parameters }];
    let registered = new Map([["observe", handler]]);
    session.registerTools = tools => { registered = new Map(tools.map(tool => [tool.name, tool.handler])); };
    session.rpc = { tools: {
        initializeAndValidate: async () => ({}),
        getCurrentMetadata: async () => ({ tools: metadata }),
        execute: async call => registered.get(call.name)(call.arguments,
            { toolCallId: call.toolCallId, workflowScriptInvocation: { runId: "forged" } }),
    } };
    const executor = (p, prefix, signal) => createWorkflowToolExecutor({
        session, grants: captureWorkflowTools(metadata), invocationPrefix: prefix,
        authorize: async () => {}, dispose: async () => {},
        bindInvocation: (id, name) => managed.bindWorkflowToolInvocation(id, name, p, signal),
    });
    return { managed, handler, seen, session, executor, metadata };
}

test("exact host provenance crosses RPC without reading identity from arguments or invocation fields", async () => {
    const f = fixture();
    const p = provenance();
    const first = await f.executor(p, "first");
    const second = await f.executor(provenance("node-2"), "second");
    await first.call("observe", { workflowScriptInvocation: { runId: "model-selected" } });
    await second.call("observe", {});
    await first.call("observe", {});
    assert.deepEqual(f.seen.map(s => s.ctx.workflowScriptInvocation.nodeExecutionId), ["node-1", "node-2", "node-1"]);
    assert.deepEqual(f.seen[0].ctx.workflowScriptInvocation, p);
    assert.ok(Object.isFrozen(f.seen[0].ctx.workflowScriptInvocation));
    assert.equal(f.seen[0].ctx.durableSessionId, "workflow");
    await first.close();
    await second.close();
});

test("missing, replayed, wrong-tool and native-task bindings never gain script authority", async () => {
    const f = fixture();
    const call = (id, extra = {}) => f.handler({ workflowScriptInvocation: provenance() },
        { toolCallId: id, workflowScriptInvocation: provenance(), ...extra });
    await call("unbound");
    const release = f.managed.bindWorkflowToolInvocation("bound", "observe", provenance());
    await call("bound");
    await call("bound");
    release();
    f.managed.bindWorkflowToolInvocation("wrong-tool", "different", provenance());
    await call("wrong-tool");
    f.managed.bindWorkflowToolInvocation("native", "observe", provenance());
    await call("native", { nativeTaskName: "child" });
    assert.deepEqual(f.seen.map(s => Boolean(s.ctx.workflowScriptInvocation)), [false, true, false, false, false]);
    assert.throws(() => f.managed.bindWorkflowToolInvocation("x", "observe", { ...provenance(), workflowSessionId: "other" }), /Invalid/);
    assert.throws(() => f.managed.bindWorkflowToolInvocation("x", "observe", { ...provenance(), kind: "agent" }), /Invalid/);
});

test("a failed RPC revokes an unused binding and cannot leak it to a later call", async () => {
    const f = fixture();
    f.session.rpc.tools.execute = async () => { throw new Error("transport lost"); };
    const executor = await f.executor(provenance(), "failed");
    await assert.rejects(executor.call("observe", {}), /transport lost/);
    await f.handler({}, { toolCallId: "failed/1", workflowScriptInvocation: provenance() });
    assert.equal(f.seen[0].ctx.workflowScriptInvocation, undefined);
    await executor.close();
});

test("script cancellation remains visible inside a running handler and blocks late admission", async () => {
    const f = fixture();
    const stop = new AbortController();
    f.managed.bindWorkflowToolInvocation("running", "observe", provenance(), stop.signal);
    await f.handler({}, { toolCallId: "running" });
    assert.equal(f.seen[0].ctx.turnSignal.aborted, false);
    stop.abort();
    assert.equal(f.seen[0].ctx.turnSignal.aborted, true);
    f.managed.bindWorkflowToolInvocation("late", "observe", provenance(), stop.signal);
    await f.handler({}, { toolCallId: "late" });
    assert.equal(f.seen[1].ctx.workflowScriptInvocation, undefined);
    assert.equal(f.seen[1].ctx.turnSignal.aborted, true, "a matched cancelled callback retains its aborted signal");
});

for (const termination of ["runtime exit", "RPC rejection", "independent close"]) {
    test(`${termination} cancels a consumed binding before its handler resumes`, async () => {
        const entered = Promise.withResolvers(), gate = Promise.withResolvers(), abortGate = Promise.withResolvers();
        let effect = false, handlerWork, closing;
        const f = fixture(async (_args, ctx) => {
            entered.resolve();
            await gate.promise;
            if (!ctx.turnSignal.aborted) effect = true;
        });
        const listeners = new Set();
        let exit = null;
        f.managed.bindRuntimeWatch({
            bound: true, exit: () => exit,
            onExit: listener => {
                if (exit) listener(exit);
                else listeners.add(listener);
                return () => listeners.delete(listener);
            },
        });
        const baselineListeners = listeners.size;
        const stop = new AbortController();
        const originalExecute = f.session.rpc.tools.execute;
        f.session.rpc.tools.execute = async call => {
            handlerWork = originalExecute(call);
            if (termination === "RPC rejection") {
                await entered.promise;
                throw new Error("transport lost");
            }
            return handlerWork;
        };
        if (termination === "independent close") f.session.abort = () => abortGate.promise;
        const executor = await f.executor(provenance(), "lifetime", stop.signal);
        const call = executor.call("observe", {}).then(value => ({ value }), error => ({ error }));
        try {
            await Promise.race([entered.promise, call.then(() => assert.fail("handler did not enter"))]);
            assert.equal(f.seen[0].ctx.turnSignal.aborted, false);
            if (termination === "runtime exit") {
                exit = { pid: null, code: null, signal: "SIGKILL", requested: false, duringStartup: false };
                for (const listener of [...listeners]) listener(exit);
                listeners.clear();
            } else if (termination === "RPC rejection") {
                assert.match((await call).error.message, /transport lost/);
            } else {
                closing = executor.close();
            }
            assert.equal(f.seen[0].ctx.turnSignal.aborted, true, "no RPC settlement or handler release is needed");
            assert.equal(stop.signal.aborted, false, "the call must not abort its caller");
        } finally {
            abortGate.resolve();
            gate.resolve();
            await handlerWork;
            await call;
            await (closing ?? executor.close());
        }
        assert.equal(effect, false);
        assert.equal(listeners.size, termination === "runtime exit" ? 0 : baselineListeners);
    });
}

test("call release cleans listeners, preserves fresh bindings and isolates later business calls", async () => {
    const f = fixture(args => { if (args.fail) throw new Error("business refusal"); });
    const listeners = new Set();
    f.managed.bindRuntimeWatch({
        bound: true, exit: () => null,
        onExit: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    });
    const baseline = listeners.size;
    const stop = new AbortController();
    const executor = await f.executor(provenance(), "business", stop.signal);
    try {
        await assert.rejects(executor.call("observe", { fail: true }), /business refusal/);
        assert.equal(f.seen[0].signalAbortedAtEntry, false);
        assert.equal(f.seen[0].ctx.turnSignal.aborted, true);
        assert.equal(stop.signal.aborted, false);
        assert.equal(listeners.size, baseline);
        await executor.call("observe", {});
        assert.equal(f.seen[1].signalAbortedAtEntry, false);
        assert.deepEqual(f.seen[1].ctx.workflowScriptInvocation, provenance());
        assert.equal(listeners.size, baseline);
        const old = f.managed.bindWorkflowToolInvocation("reused", "observe", provenance());
        await f.handler({}, { toolCallId: "reused" });
        const fresh = f.managed.bindWorkflowToolInvocation("reused", "observe", provenance("fresh"));
        old();
        old();
        await f.handler({}, { toolCallId: "reused" });
        assert.equal(f.seen.at(-1).ctx.workflowScriptInvocation.nodeExecutionId, "fresh");
        fresh();
        assert.equal(listeners.size, baseline);
    } finally { await executor.close(); }
});

test("an already exited runtime denies provenance, while wrong-origin callbacks receive no Workflow signal", async () => {
    const f = fixture();
    const exit = { pid: null, code: 1, signal: null, requested: false, duringStartup: false };
    f.managed.bindRuntimeWatch({
        bound: true, exit: () => exit, onExit: listener => { listener(exit); return () => {}; },
    });
    for (const [id, name, extra] of [
        ["late", "observe", {}],
        ["wrong", "other", {}],
        ["native", "observe", { nativeTaskName: "child" }],
    ]) {
        const release = f.managed.bindWorkflowToolInvocation(id, name, provenance());
        await f.handler({}, { toolCallId: id, ...extra });
        assert.equal(f.seen.at(-1).ctx.workflowScriptInvocation, undefined);
        assert.equal(f.seen.at(-1).ctx.turnSignal?.aborted, id === "late" ? true : undefined);
        release();
    }
});

for (const termination of ["RPC rejection", "executor close"]) {
    test(`prepared handler rejects callback entry after ${termination} releases admission`, async () => {
        const dispatched = Promise.withResolvers(), callbackGate = Promise.withResolvers();
        const f = fixture();
        await f.managed.prepareWorkflowTools(new Set(["observe"]), new Map());
        const originalExecute = f.session.rpc.tools.execute;
        let callback;
        f.session.rpc.tools.execute = call => {
            callback = callbackGate.promise.then(() => originalExecute(call));
            dispatched.resolve();
            return termination === "RPC rejection" ? Promise.reject(new Error("transport lost")) : callback;
        };
        const executor = await f.executor(provenance(), "late");
        const call = executor.call("observe", {}).then(value => ({ value }), error => ({ error }));
        let closing;
        try {
            await dispatched.promise;
            if (termination === "RPC rejection") assert.match((await call).error.message, /transport lost/);
            else closing = executor.close();
            callbackGate.resolve();
            const result = await callback;
            assert.notEqual(result.resultType, "success");
            assert.match(result.textResultForLlm ?? result.error, /no live invocation binding/);
            assert.equal(f.seen.length, 0, "the custom handler never starts after release");
        } finally {
            callbackGate.resolve();
            await call;
            await (closing ?? executor.close());
        }
    });
}

test("prepared handlers reject replay and admit the next callback with its own binding", async () => {
    const f = fixture();
    await f.managed.prepareWorkflowTools(new Set(["observe"]), new Map());
    const call = id => f.session.rpc.tools.execute({ name: "observe", arguments: {}, toolCallId: id });
    const release = f.managed.bindWorkflowToolInvocation("one", "observe", provenance());
    assert.equal((await call("one")).resultType, "success");
    assert.notEqual((await call("one")).resultType, "success");
    release();
    const next = f.managed.bindWorkflowToolInvocation("two", "observe", undefined);
    assert.equal((await call("two")).resultType, "success");
    assert.equal(f.seen.at(-1).ctx.workflowScriptInvocation, undefined);
    assert.equal(f.seen.at(-1).signalAbortedAtEntry, false);
    next();
    assert.equal(f.seen.length, 2);
});

test("manager preserves provenance and in-flight cancellation through prepared handlers and queued siblings", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const f = fixture(async args => {
        if (args.label === "first") {
            entered.resolve();
            await release.promise;
        }
    });
    const manager = new SessionManager(undefined, null, {});
    manager.sessionCatalog = { getSession: async () => ({ rootSessionId: "parent" }) };
    manager.authorizeWorkflowTools = async () => {};
    manager.getOrCreate = async () => f.managed;
    manager.releaseWorkspace = async () => ({ released: false, cancelled: 0 });
    f.managed.activeBackgroundTasks = async () => [];
    f.managed.cancelBackgroundTasks = async () => {};
    f.managed.destroy = async () => {};
    const binding = { config: {}, tools: captureWorkflowTools(f.metadata), excludedTools: [] };
    const firstStop = new AbortController(), secondStop = new AbortController();
    const executors = [];
    let firstCall, secondCall;
    try {
        const first = await manager.openWorkflowToolExecutor("workflow", binding, 1,
            { invocation: provenance(), signal: firstStop.signal });
        executors.push(first);
        const second = await manager.openWorkflowToolExecutor("workflow", binding, 2,
            { invocation: provenance("node-2"), signal: secondStop.signal });
        executors.push(second);
        firstCall = first.call("observe", { label: "first", workflowScriptInvocation: { runId: "model-selected" } });
        await Promise.race([entered.promise, firstCall.then(() => assert.fail("handler did not reach its gate"))]);
        secondCall = second.call("observe", { label: "second" });
        assert.equal(f.seen.length, 1, "the sibling must wait for the first call");
        assert.deepEqual(f.seen[0].ctx.workflowScriptInvocation, provenance());
        assert.ok(Object.isFrozen(f.seen[0].ctx.workflowScriptInvocation));
        assert.equal(f.seen[0].ctx.durableSessionId, "workflow");
        assert.equal(f.seen[0].signalAbortedAtEntry, false);
        firstStop.abort();
        assert.equal(f.seen[0].ctx.turnSignal.aborted, true, "abort is visible before the handler returns");
        assert.equal(secondStop.signal.aborted, false);
        release.resolve();
        await Promise.all([firstCall, secondCall]);
        assert.deepEqual(f.seen[1].ctx.workflowScriptInvocation, provenance("node-2"));
        assert.equal(f.seen[1].signalAbortedAtEntry, false, "the sibling starts with its own live signal");
        assert.equal(secondStop.signal.aborted, false);
        const unbound = await manager.openWorkflowToolExecutor("workflow", binding, 3);
        executors.push(unbound);
        await unbound.call("observe", {});
        assert.equal(f.seen[2].ctx.workflowScriptInvocation, undefined, "the RPC's forged field grants no authority");
    } finally {
        release.resolve();
        await Promise.allSettled([firstCall, secondCall].filter(Boolean));
        for (const executor of executors) await executor.close();
    }
});

test("runtime supplies the stored run and exact script execution, never script inputs or visit ordinal", async () => {
    for (const mode of ["live", "test"]) {
        const activities = new Map(), opened = [];
        const run = { runId: "stored-run", workflowSessionId: "workflow", mode, status: "running", revision: 1,
            irSha256: "a".repeat(64), inputs: { runId: "forged", nodeExecutionId: "forged" } };
        const node = { id: "publish", type: "script", outcomes: ["done"], timeoutSeconds: 10,
            source: 'await callTool("observe", context.inputs); await setResult("done", {});' };
        const executed = { nodeExecutionId: "stored-execution", runId: run.runId, nodeId: node.id, ordinal: 17,
            nodeType: "script", state: "pending", scopeId: "root", kvRevision: null, input: {} };
        const store = {
            readNodeExecution: async () => executed, readRun: async () => run,
            readRevisionIr: async () => ({ name: "test", version: "1", nodes: { publish: node }, schemaDefs: {} }),
            readDefinition: async () => ({ parentSessionId: "parent" }),
            readTestFixtures: async () => [],
            recordSessionEvents: async () => {},
            isNodePending: async () => true,
            enterScript: async (_id, start) => { start(1); return { entered: true }; },
        };
        registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
            // The worker's catalog answers each session's identity (managed outside a Run-as-me tree); a script runs only on that answer.
            store, catalog: { getSessionIdentity: async (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }) }, enabled: () => true,
            resolveToolBinding: async () => ({ tools: captureWorkflowTools([
                { name: "observe", description: "Observe host context", input_schema: { type: "object" } },
            ]) }),
            openToolExecutor: async (id, _binding, ordinal, options) => {
                opened.push({ id, ordinal, invocation: options.invocation, signal: options.signal });
                return { call: async () => ({}), close: async () => {} };
            },
        });
        const result = await activities.get(WORKFLOW_ACTIVITIES.runScript)(
            { isCancelled: () => false, traceWarn: () => {} },
            { runId: run.runId, nodeExecutionId: executed.nodeExecutionId, controllerInstanceId: "controller" },
        );
        if (mode === "live") {
            assert.equal(result.result.outcome, "done", JSON.stringify(result));
            assert.equal(opened.length, 1);
            assert.ok(opened[0].signal instanceof AbortSignal);
            assert.equal(opened[0].signal.aborted, true, "script completion cancels its executor lifetime");
            assert.deepEqual(opened.map(({ signal, ...call }) => call), [{ id: "workflow", ordinal: 17, invocation: {
                kind: "script", workflowSessionId: "workflow", runId: "stored-run",
                nodeExecutionId: "stored-execution", stateId: "publish",
            } }]);
        } else {
            assert.equal(result.result.resultKind, "runtime_error");
            assert.deepEqual(opened, [], "test interception never opens a live executor");
        }
    }
});
