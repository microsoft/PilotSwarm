/**
 * T06: Script-effect SDK pass path, scripts gate bypass, and Start tool-grant skip
 * for locked system Workflows.
 *
 * Run: node --test test/unit/workflow-sdk-pass-path.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { selectRoute } from "../../dist/workflow/controller/runtime.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import {
    WORKFLOW_SCRIPTS_DISABLED,
    requireWorkflowScripts,
} from "../../dist/workflow/scripts-gate.js";
import { startSessionWorkflowDefinition } from "../../dist/workflow/session-definitions.js";
import {
    TOOLS_SANDBOX_CLEANUP_DESCRIPTOR,
    TOOLS_SANDBOX_CLEANUP_REF,
    loadSystemWorkflow,
} from "../../dist/workflow/system-workflows.js";

const LOADED_CLEANUP = loadSystemWorkflow(TOOLS_SANDBOX_CLEANUP_DESCRIPTOR);

const VALID_SYSTEM_START = Object.freeze({
    ref: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.ref,
    version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
    yamlSha256: LOADED_CLEANUP.yamlSha256,
    managerLifetimeId: "mgr-life-001",
});

function createRuntimeHarness({
    ir = LOADED_CLEANUP.ir,
    runOverrides = {},
    nodeOverrides = {},
    enabled = false,
    systemWorkflowPassHandlers,
    enterScriptImpl,
    isNodePendingImpl,
    livenessIntervalMs = 20,
} = {}) {
    const activities = new Map();
    const runtime = {
        registerOrchestrationVersioned() {},
        registerActivity(name, handler) {
            activities.set(name, handler);
        },
    };

    const enteredAt = nodeOverrides.enteredAt ?? new Date();
    const baseRun = {
        runId: "run-cleanup-1",
        workflowSessionId: "wf-cleanup-1",
        mode: "live",
        revision: 1,
        yamlSha256: LOADED_CLEANUP.yamlSha256,
        irSha256: LOADED_CLEANUP.irSha256,
        inputs: {},
        controllerInstanceId: "session-wf-cleanup-1",
        startOperationId: "start-op-1",
        status: "running",
        testAgentMode: null,
        terminalNodeId: null,
        terminalOutcome: null,
        terminalOutput: null,
        terminalError: null,
        createdAt: enteredAt,
        updatedAt: enteredAt,
        finishedAt: null,
        kv: {},
        kvRevision: 1,
        pausedFrom: null,
        controllerVersion: "1.3.0",
        stop: null,
        virtualNow: null,
        testScenario: null,
        deadlineAt: null,
        testAgentPins: null,
        agentModels: null,
        decisionProviderBindings: null,
        systemRef: TOOLS_SANDBOX_CLEANUP_REF,
        systemVersion: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
        systemYamlSha256: LOADED_CLEANUP.yamlSha256,
        systemManagerLifetimeId: "mgr-life-001",
        ...runOverrides,
    };

    const baseNode = {
        nodeExecutionId: "ne-pass-1",
        runId: baseRun.runId,
        scopeId: "root",
        nodeId: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.passStateId,
        ordinal: 1,
        nodeType: "script",
        predecessorId: null,
        arrivalRoute: null,
        input: {},
        inputSha256: "0".repeat(64),
        carrySnapshot: null,
        state: "pending",
        outcome: null,
        resultKind: null,
        output: null,
        error: null,
        hasOutput: false,
        winner: null,
        effectAttempts: 0,
        kvRevision: 1,
        deadlineAt: null,
        receive: null,
        enteredAt,
        completedAt: null,
        ...nodeOverrides,
    };

    let enterCalls = 0;
    let resolveBindingCalls = 0;
    let openToolExecutorCalls = 0;

    const store = {
        readNodeExecution: async (id) => (id === baseNode.nodeExecutionId ? { ...baseNode } : null),
        readRun: async (id) => (id === baseRun.runId ? { ...baseRun } : null),
        readRevisionIr: async () => ir,
        enterScript: async (nodeExecutionId, start) => {
            enterCalls += 1;
            if (enterScriptImpl) return enterScriptImpl(nodeExecutionId, start, enterCalls);
            start(enterCalls);
            return { entered: true, attempt: enterCalls };
        },
        isNodePending: async (nodeExecutionId) => {
            if (isNodePendingImpl) return isNodePendingImpl(nodeExecutionId);
            return true;
        },
    };

    registerWorkflow(runtime, {
        store,
        catalog: {
            getSession: async () => null,
            getSessionEvents: async () => [],
        },
        enabled: () => enabled,
        resolveToolBinding: async () => {
            resolveBindingCalls += 1;
            throw new Error("resolveToolBinding must not be called for SDK pass");
        },
        openToolExecutor: async () => {
            openToolExecutorCalls += 1;
            throw new Error("openToolExecutor must not be called for SDK pass");
        },
        authorizeParentNotification: async () => false,
        notifyParent: async () => {},
        deleteSession: async () => {},
        livenessIntervalMs,
        ...(systemWorkflowPassHandlers !== undefined ? { systemWorkflowPassHandlers } : {}),
    });

    const runScript = activities.get(WORKFLOW_ACTIVITIES.runScript);
    assert.equal(typeof runScript, "function", "runScript activity must be registered");

    let cancelled = false;
    const warnings = [];
    const actx = {
        isCancelled: () => cancelled,
        traceWarn: (msg) => warnings.push(msg),
        getClient: () => null,
    };

    return {
        run: baseRun,
        node: baseNode,
        warnings,
        cancel: () => { cancelled = true; },
        counters: () => ({ enterCalls, resolveBindingCalls, openToolExecutorCalls }),
        invoke: () => runScript(actx, {
            runId: baseRun.runId,
            nodeExecutionId: baseNode.nodeExecutionId,
            controllerInstanceId: baseRun.controllerInstanceId,
        }),
    };
}

test("marked run invokes the registered SDK pass handler with scripts disabled and starts no process", async () => {
    const received = [];
    const summary = {
        at: "2026-12-19T05:00:00.000Z",
        observed: 1,
        stopped: 0,
        claimed: 2,
        completed: 2,
        failed: 0,
        deferred: 0,
        workerHasProvider: true,
        openOver5m: 0,
        oldestOpenSeconds: null,
    };

    for (const expectedOutcome of ["busy", "idle", "retire"]) {
        received.length = 0;
        const enteredAt = new Date(Date.now() - 1_000);
        const harness = createRuntimeHarness({
            enabled: false,
            nodeOverrides: { enteredAt },
            systemWorkflowPassHandlers: {
                [TOOLS_SANDBOX_CLEANUP_REF]: async (ctx) => {
                    received.push({
                        runId: ctx.runId,
                        workflowSessionId: ctx.workflowSessionId,
                        marker: ctx.marker,
                        version: ctx.version,
                        yamlSha256: ctx.yamlSha256,
                        managerLifetimeId: ctx.managerLifetimeId,
                        nodeId: ctx.nodeId,
                        nodeExecutionId: ctx.nodeExecutionId,
                        attempt: ctx.attempt,
                        mode: ctx.mode,
                        runStatus: ctx.runStatus,
                        stopping: ctx.stopping,
                        enteredAtMs: ctx.enteredAt.getTime(),
                        deadlineAtMs: ctx.deadlineAt.getTime(),
                        abortedAtEntry: ctx.signal.aborted,
                    });
                    return { outcome: expectedOutcome, output: summary };
                },
            },
        });

        const res = await harness.invoke();
        assert.equal(res.kind, "result");
        assert.equal(res.result.outcome, expectedOutcome);
        assert.equal(res.result.resultKind, "business");
        assert.equal(res.result.winner, "effect");
        assert.deepEqual(JSON.parse(res.result.valueText), summary);

        assert.equal(received.length, 1);
        assert.deepEqual(received[0], {
            runId: "run-cleanup-1",
            workflowSessionId: "wf-cleanup-1",
            marker: TOOLS_SANDBOX_CLEANUP_REF,
            version: TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version,
            yamlSha256: LOADED_CLEANUP.yamlSha256,
            managerLifetimeId: "mgr-life-001",
            nodeId: "pass",
            nodeExecutionId: "ne-pass-1",
            attempt: 1,
            mode: "live",
            runStatus: "running",
            stopping: false,
            enteredAtMs: enteredAt.getTime(),
            deadlineAtMs: enteredAt.getTime() + 300_000,
            abortedAtEntry: false,
        });

        const counts = harness.counters();
        assert.equal(counts.enterCalls, 1, "must go through store.enterScript");
        assert.equal(counts.resolveBindingCalls, 0, "must never resolve script tool binding");
        assert.equal(counts.openToolExecutorCalls, 0, "must never open script tool executor");
    }
});

test("marked run recognition uses marker + pass state id, never YAML hash (V1 run on V2 Worker)", async () => {
    const v1Yaml = LOADED_CLEANUP.yaml.replace(`version: "${TOOLS_SANDBOX_CLEANUP_DESCRIPTOR.version}"`, 'version: "0.9.0"');
    const v1Compiled = compileWorkflow(v1Yaml);
    assert.equal(v1Compiled.valid, true);
    assert.notEqual(v1Compiled.yamlSha256, LOADED_CLEANUP.yamlSha256);

    let seen = null;
    const harness = createRuntimeHarness({
        ir: v1Compiled.ir,
        enabled: false,
        runOverrides: {
            yamlSha256: v1Compiled.yamlSha256,
            irSha256: v1Compiled.irSha256,
            systemRef: TOOLS_SANDBOX_CLEANUP_REF,
            systemVersion: "0.9.0",
            systemYamlSha256: v1Compiled.yamlSha256,
            systemManagerLifetimeId: "mgr-life-v1",
        },
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async (ctx) => {
                seen = ctx;
                return { outcome: "retire", output: { retired: true } };
            },
        },
    });

    const res = await harness.invoke();
    assert.equal(res.kind, "result");
    assert.equal(res.result.outcome, "retire");
    assert.equal(res.result.resultKind, "business");
    assert.equal(seen.marker, TOOLS_SANDBOX_CLEANUP_REF);
    assert.equal(seen.version, "0.9.0");
    assert.equal(seen.yamlSha256, v1Compiled.yamlSha256);
    assert.equal(seen.managerLifetimeId, "mgr-life-v1");
});

test("marked run with no registered handler returns execution_failed without running the inert script", async () => {
    for (const handlersOption of [undefined, {}]) {
        const harness = createRuntimeHarness({
            enabled: true, // even with scripts enabled, must NEVER run the inert script
            systemWorkflowPassHandlers: handlersOption,
        });

        const res = await harness.invoke();
        assert.equal(res.kind, "result");
        assert.equal(res.result.outcome, "execution_failed");
        assert.equal(res.result.resultKind, "runtime_error");
        assert.equal(res.result.winner, "effect");

        const payload = JSON.parse(res.result.valueText);
        assert.equal(payload.code, "execution_failed");
        assert.match(payload.message, /cannot run the SDK pass/);

        // Confirm the Cleanup Workflow's pass state routes this failure to idle_wait.
        const passNode = LOADED_CLEANUP.ir.nodes.pass;
        const route = selectRoute(passNode.next, res.result);
        assert.equal(route, "failure");
        assert.equal(passNode.next[route], "idle_wait");

        const counts = harness.counters();
        assert.equal(counts.resolveBindingCalls, 0);
        assert.equal(counts.openToolExecutorCalls, 0);
    }
});

test("marked run on a non-pass script state or unknown marker never reaches the script runner", async () => {
    const otherYaml = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: other, version: "1.0.0" }
initial: other_script
states:
  other_script:
    type: script
    timeoutSeconds: 30
    outcomes: [done]
    source: "await setResult('done', {});"
    transition: { next: { done: fin } }
  fin: { type: terminal, outcome: succeeded }
`;
    const otherCompiled = compileWorkflow(otherYaml);
    assert.equal(otherCompiled.valid, true);

    let handlerCalled = false;
    const wrongStateHarness = createRuntimeHarness({
        ir: otherCompiled.ir,
        enabled: true,
        nodeOverrides: { nodeId: "other_script" },
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async () => {
                handlerCalled = true;
                return { outcome: "idle", output: {} };
            },
        },
    });
    const wrongStateRes = await wrongStateHarness.invoke();
    assert.equal(handlerCalled, false);
    assert.equal(wrongStateRes.kind, "result");
    assert.equal(wrongStateRes.result.outcome, "execution_failed");
    assert.equal(wrongStateRes.result.resultKind, "runtime_error");
    assert.equal(wrongStateHarness.counters().resolveBindingCalls, 0);

    const unknownRefHarness = createRuntimeHarness({
        enabled: true,
        runOverrides: { systemRef: "pilotswarm/unknown-system-workflow" },
        systemWorkflowPassHandlers: {
            "pilotswarm/unknown-system-workflow": async () => {
                handlerCalled = true;
                return { outcome: "idle", output: {} };
            },
        },
    });
    const unknownRefRes = await unknownRefHarness.invoke();
    assert.equal(handlerCalled, false);
    assert.equal(unknownRefRes.kind, "result");
    assert.equal(unknownRefRes.result.outcome, "execution_failed");
    assert.equal(unknownRefRes.result.resultKind, "runtime_error");
    assert.equal(unknownRefHarness.counters().resolveBindingCalls, 0);
});

test("SDK pass handler errors, undeclared outcomes, entry skip, liveness abort, and deadline timeout", async () => {
    // 1. Handler returns sanitized error object
    const errObjHarness = createRuntimeHarness({
        enabled: false,
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async () => ({
                error: { code: "execution_failed", message: "VERSION_AHEAD" },
            }),
        },
    });
    const errObjRes = await errObjHarness.invoke();
    assert.equal(errObjRes.kind, "result");
    assert.equal(errObjRes.result.outcome, "execution_failed");
    assert.equal(errObjRes.result.resultKind, "runtime_error");
    assert.equal(JSON.parse(errObjRes.result.valueText).message, "VERSION_AHEAD");

    // 2. Handler returns undeclared outcome -> invalid_output
    const badOutcomeHarness = createRuntimeHarness({
        enabled: false,
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async () => ({ outcome: "bogus", output: {} }),
        },
    });
    const badOutcomeRes = await badOutcomeHarness.invoke();
    assert.equal(badOutcomeRes.kind, "result");
    assert.equal(badOutcomeRes.result.outcome, "invalid_output");
    assert.equal(badOutcomeRes.result.resultKind, "runtime_error");

    // 3. store.enterScript returns entered: false -> { kind: "completed" } without invoking handler
    let called = false;
    const notEnteredHarness = createRuntimeHarness({
        enabled: false,
        enterScriptImpl: async () => ({ entered: false, attempt: 0 }),
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async () => {
                called = true;
                return { outcome: "idle", output: {} };
            },
        },
    });
    const notEnteredRes = await notEnteredHarness.invoke();
    assert.deepEqual(notEnteredRes, { kind: "completed" });
    assert.equal(called, false);

    // 4. Liveness poll observes node is no longer pending -> aborts signal and returns { kind: "completed" }
    let pending = true;
    let sawAbort = false;
    const livenessHarness = createRuntimeHarness({
        enabled: false,
        livenessIntervalMs: 10,
        isNodePendingImpl: async () => pending,
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async (ctx) => {
                await new Promise((resolve) => {
                    ctx.signal.addEventListener("abort", () => {
                        sawAbort = true;
                        resolve();
                    }, { once: true });
                    setTimeout(() => { pending = false; }, 15);
                });
                return { outcome: "idle", output: {} };
            },
        },
    });
    const livenessRes = await livenessHarness.invoke();
    assert.equal(sawAbort, true);
    assert.deepEqual(livenessRes, { kind: "completed" });

    // 5. Expired deadline aborts signal and maps thrown error to timed_out
    let abortedBeforeClaim = false;
    const expiredHarness = createRuntimeHarness({
        enabled: false,
        nodeOverrides: { enteredAt: new Date(Date.now() - 301_000) },
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async (ctx) => {
                abortedBeforeClaim = ctx.signal.aborted;
                throw new Error("aborted due to deadline");
            },
        },
    });
    const expiredRes = await expiredHarness.invoke();
    assert.equal(abortedBeforeClaim, true);
    assert.equal(expiredRes.kind, "result");
    assert.equal(expiredRes.result.outcome, "timed_out");
    assert.equal(expiredRes.result.resultKind, "runtime_error");
});

test("unmarked run with copied Cleanup YAML never enters SDK pass handler and obeys scripts-disabled check", async () => {
    let handlerCalled = false;
    const harness = createRuntimeHarness({
        enabled: false,
        runOverrides: {
            systemRef: null,
            systemVersion: null,
            systemYamlSha256: null,
            systemManagerLifetimeId: null,
        },
        systemWorkflowPassHandlers: {
            [TOOLS_SANDBOX_CLEANUP_REF]: async () => {
                handlerCalled = true;
                return { outcome: "idle", output: {} };
            },
        },
    });

    const res = await harness.invoke();
    assert.equal(handlerCalled, false, "unmarked run must never call SDK pass handler");
    assert.equal(res.kind, "result");
    assert.equal(res.result.outcome, "unavailable");
    assert.equal(res.result.resultKind, "runtime_error");
    assert.match(JSON.parse(res.result.valueText).message, /PILOTSWARM_WORKFLOW_SCRIPTS=0/);
});

test("requireWorkflowScripts skips scripts-disabled check ONLY for trusted systemStart matching descriptor at start", () => {
    const ir = LOADED_CLEANUP.ir;
    const host = { scripts: false };

    // Without systemStart -> refused
    assert.throws(
        () => requireWorkflowScripts(host, ir, "start"),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );

    // Valid systemStart + matching descriptor at start -> allowed
    assert.doesNotThrow(() => requireWorkflowScripts(host, ir, "start", {
        systemStart: VALID_SYSTEM_START,
        yamlSha256: LOADED_CLEANUP.yamlSha256,
        version: LOADED_CLEANUP.descriptor.version,
    }));

    // save and test are NEVER skipped even with valid systemStart
    assert.throws(
        () => requireWorkflowScripts(host, ir, "save", {
            systemStart: VALID_SYSTEM_START,
            yamlSha256: LOADED_CLEANUP.yamlSha256,
            version: LOADED_CLEANUP.descriptor.version,
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );
    assert.throws(
        () => requireWorkflowScripts(host, ir, "test", {
            systemStart: VALID_SYSTEM_START,
            yamlSha256: LOADED_CLEANUP.yamlSha256,
            version: LOADED_CLEANUP.descriptor.version,
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );

    // Mismatched candidate YAML hash -> refused
    assert.throws(
        () => requireWorkflowScripts(host, ir, "start", {
            systemStart: VALID_SYSTEM_START,
            yamlSha256: "f".repeat(64),
            version: LOADED_CLEANUP.descriptor.version,
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );

    // Blank managerLifetimeId -> refused
    assert.throws(
        () => requireWorkflowScripts(host, ir, "start", {
            systemStart: { ...VALID_SYSTEM_START, managerLifetimeId: "   " },
            yamlSha256: LOADED_CLEANUP.yamlSha256,
            version: LOADED_CLEANUP.descriptor.version,
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );

    // Unknown ref -> refused
    assert.throws(
        () => requireWorkflowScripts(host, ir, "start", {
            systemStart: { ...VALID_SYSTEM_START, ref: "pilotswarm/other" },
            yamlSha256: LOADED_CLEANUP.yamlSha256,
            version: LOADED_CLEANUP.descriptor.version,
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );
});

function createSessionStartHost({ yaml, scripts, onCreateWorkflowSession }) {
    const compiled = compileWorkflow(yaml);
    assert.equal(compiled.valid, true, JSON.stringify(compiled.diagnostics));
    const definition = {
        definitionId: "def-cleanup-copy",
        ownerSessionId: "owner-sess-1",
        name: compiled.name ?? "tools-sandbox-cleanup",
        currentRevision: 1,
        deletedAt: null,
    };
    const revisionRow = {
        definitionId: definition.definitionId,
        revision: 1,
        yaml,
        yamlSha256: compiled.yamlSha256,
        valid: true,
        irSha256: compiled.irSha256,
    };

    const host = {
        scripts,
        catalog: {
            getSession: async (id) => ({
                sessionId: id,
                parentSessionId: null,
                sessionKind: "agent",
                deletedAt: null,
                owner: null,
                nestingLevel: 0,
            }),
            getSessionCreationConfig: async () => null,
            createWorkflowSession: async (workflowSessionId, opts) => {
                if (onCreateWorkflowSession) return onCreateWorkflowSession(workflowSessionId, opts);
                throw new Error("REACHED_CREATE_WORKFLOW_SESSION");
            },
        },
        store: {
            readWorkflowLineage: async () => ({ level: 1, hasWorkflow: false, agentRoot: null }),
            readDefinition: async () => null,
            createDefinition: async (input) => {
                if (onCreateWorkflowSession) {
                    return onCreateWorkflowSession(input.workflowSessionId, {
                        creationConfig: input.systemStart?.creationConfig ?? {},
                    });
                }
                throw new Error("REACHED_CREATE_WORKFLOW_SESSION");
            },
            sessionDefinitions: {
                readDefinitionByName: async () => definition,
                readDefinition: async () => definition,
                readRevision: async () => revisionRow,
                readRevisionIr: async () => compiled.ir,
                newestValidRevision: async () => 1,
                startBudget: async () => ({ running: 0 }),
            },
        },
        duroxideClient: {
            startOrchestrationVersioned: async () => {},
            getStatus: async () => ({ status: "NotFound" }),
            enqueueEvent: async () => {},
        },
    };

    return { host, compiled, definition };
}

test("copied Cleanup YAML in a session definition without systemStart is refused at Start with scripts off", async () => {
    const { host, definition } = createSessionStartHost({
        yaml: LOADED_CLEANUP.yaml,
        scripts: false,
    });

    await assert.rejects(
        () => startSessionWorkflowDefinition(host, {
            ownerSessionId: definition.ownerSessionId,
            definition: { definitionId: definition.definitionId },
            inputs: {},
            actor: { kind: "user", name: "test-user" },
            operationId: "op-copied-yaml-scripts-off",
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );
});

test("copied Cleanup YAML without systemStart still requires tool-grant capture at Start", async () => {
    const { host, definition } = createSessionStartHost({
        yaml: LOADED_CLEANUP.yaml,
        scripts: true,
    });
    let bindingCalls = 0;

    await assert.rejects(
        () => startSessionWorkflowDefinition(host, {
            ownerSessionId: definition.ownerSessionId,
            definition: { definitionId: definition.definitionId },
            inputs: {},
            actor: { kind: "system", name: "sandbox-manager" },
            operationId: "op-copied-yaml-grant-fail",
            binding: async () => {
                bindingCalls += 1;
                throw new Error("cannot capture tools for system session");
            },
        }),
        (err) => err?.code === "WORKFLOW_PARENT_CONTEXT_UNAVAILABLE",
    );
    assert.equal(bindingCalls, 1, "without systemStart, Start must attempt tool-grant capture");
});

test("trusted systemStart matching descriptor skips scripts gate and tool-grant capture at Start", async () => {
    let seenCreateOpts = null;
    const { host, definition } = createSessionStartHost({
        yaml: LOADED_CLEANUP.yaml,
        scripts: false,
        onCreateWorkflowSession: async (_id, opts) => {
            seenCreateOpts = opts;
            throw new Error("REACHED_CREATE_WORKFLOW_SESSION");
        },
    });
    let bindingCalls = 0;

    await assert.rejects(
        () => startSessionWorkflowDefinition(host, {
            ownerSessionId: definition.ownerSessionId,
            definition: { definitionId: definition.definitionId },
            inputs: {},
            actor: { kind: "system", name: "sandbox-manager" },
            operationId: "op-trusted-system-start",
            systemStart: VALID_SYSTEM_START,
            binding: async () => {
                bindingCalls += 1;
                throw new Error("must not capture tool grant for trusted systemStart");
            },
        }),
        /REACHED_CREATE_WORKFLOW_SESSION/,
    );
    assert.equal(bindingCalls, 0, "trusted systemStart must skip tool-grant capture");
    assert.ok(seenCreateOpts, "start must pass both session-definitions and createWorkflow script gates");
    assert.equal(seenCreateOpts.creationConfig.workflowToolBinding, undefined, "no tool binding attached");
});

test("systemStart with modified YAML not matching descriptor is still refused at Start with scripts off", async () => {
    const modifiedYaml = LOADED_CLEANUP.yaml.replace("seconds: 10", "seconds: 11");
    const { host, definition } = createSessionStartHost({
        yaml: modifiedYaml,
        scripts: false,
    });

    await assert.rejects(
        () => startSessionWorkflowDefinition(host, {
            ownerSessionId: definition.ownerSessionId,
            definition: { definitionId: definition.definitionId },
            inputs: {},
            actor: { kind: "system", name: "sandbox-manager" },
            operationId: "op-tampered-system-start",
            systemStart: VALID_SYSTEM_START,
        }),
        (err) => err?.code === WORKFLOW_SCRIPTS_DISABLED,
    );
});

test("resumed-claim replay with trusted systemStart also skips scripts gate and tool-grant capture", async () => {
    let seenCreateOpts = null;
    const { host, definition } = createSessionStartHost({
        yaml: LOADED_CLEANUP.yaml,
        scripts: false,
        onCreateWorkflowSession: async (_id, opts) => {
            seenCreateOpts = opts;
            throw new Error("REACHED_CREATE_WORKFLOW_SESSION_REPLAY");
        },
    });
    host.catalog.getSessionCreationConfig = async () => ({
        workflow: {
            sessionPin: {
                ownerSessionId: definition.ownerSessionId,
                definitionId: definition.definitionId,
                revision: 1,
            },
        },
    });
    let bindingCalls = 0;

    await assert.rejects(
        () => startSessionWorkflowDefinition(host, {
            ownerSessionId: definition.ownerSessionId,
            definition: { definitionId: definition.definitionId },
            inputs: {},
            actor: { kind: "system", name: "sandbox-manager" },
            operationId: "op-trusted-system-start-replay",
            systemStart: VALID_SYSTEM_START,
            binding: async () => {
                bindingCalls += 1;
                throw new Error("must not capture tool grant on resumed systemStart");
            },
        }),
        /REACHED_CREATE_WORKFLOW_SESSION_REPLAY/,
    );
    assert.equal(bindingCalls, 0);
    assert.ok(seenCreateOpts);
    assert.equal(seenCreateOpts.creationConfig.workflowToolBinding, undefined);
});
