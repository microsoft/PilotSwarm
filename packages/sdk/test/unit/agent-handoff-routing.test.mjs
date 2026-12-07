import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createSessionManagerProxy, createSessionProxy } from "../../dist/session-proxy.js";
import { routeHandoffActivity, AGENT_HANDOFF_CAPABILITY, WORKSPACE_CAPABILITY } from "../../dist/activity-routing.js";
import { SIGNAL_ACTIVITY_CAPABILITY } from "../../dist/session-signals.js";
import { DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
const { OrchestrationContext } = createRequire(import.meta.url)("duroxide");
const context = () => new OrchestrationContext({ instanceId: "parent", executionId: "1", orchestrationName: "test", orchestrationVersion: "1.0.82" });
const wire = (value) => JSON.parse(JSON.stringify(value));

test("registry retains 1.0.82 through 1.0.86 separately and activates 1.0.87 as latest", () => {
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.equal(latest.handler.name, `durableSessionOrchestration_${latest.version.replaceAll(".", "_")}`);
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.find(r => r.version === "1.0.82").handler.name, "durableSessionOrchestration_1_0_82");
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.find(r => r.version === "1.0.83").handler.name, "durableSessionOrchestration_1_0_83");
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.find(r => r.version === "1.0.84").handler.name, "durableSessionOrchestration_1_0_84");
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.find(r => r.version === "1.0.85").handler.name, "durableSessionOrchestration_1_0_85");
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.find(r => r.version === "1.0.86").handler.name, "durableSessionOrchestration_1_0_86");
    assert.equal(latest.version, "1.0.87");
});

test("legacy proxy descriptors retain their serialized names, inputs and affinity, without tags", () => {
    const ctx = context();
    const manager = createSessionManagerProxy(ctx);
    const proxy = createSessionProxy(ctx, "child", "affinity", { model: "test" });
    assert.deepEqual(wire(manager.resolveAgentConfig("analyst")), {
        type: "activity", name: "resolveAgentConfig", input: '{"agentName":"analyst","callerSessionId":"parent"}',
    });
    assert.deepEqual(wire(manager.resolveAgentForRequiredTool("lookup")), {
        type: "activity", name: "resolveAgentForRequiredTool", input: '{"requiredTool":"lookup","callerSessionId":"parent"}',
    });
    assert.deepEqual(wire(manager.spawnChildSession("parent", {}, "work", 1, false)), {
        type: "activity", name: "spawnChildSession", input: '{"parentSessionId":"parent","config":{},"task":"work","nestingLevel":1,"isSystem":false}',
    });
    for (const historical of [manager, createSessionManagerProxy(ctx, "agent-handoff-v2")]) {
        assert.deepEqual(wire(historical.getSessionStatus("child")), {
            type: "activity", name: "getSessionStatus", input: '{"sessionId":"child"}',
        });
        assert.deepEqual(wire(historical.listChildSessions("parent")), {
            type: "activity", name: "listChildSessions", input: '{"parentSessionId":"parent"}',
        });
    }
    assert.deepEqual(wire(proxy.runTurn("work", false, 2)), {
        type: "activity", name: "runTurn", input: '{"sessionId":"child","prompt":"work","config":{"model":"test"},"turnIndex":2}', sessionId: "affinity",
    });
    assert.deepEqual(wire(proxy.runTurn("work", true, 0, { epochStart: true, requiredTool: "initialize" })), {
        type: "activity", name: "runTurn2", input: '{"sessionId":"child","prompt":"work","config":{"model":"test"},"bootstrap":true,"turnIndex":0,"requiredTool":"initialize","epochStart":true}', sessionId: "affinity",
    });
});

test("1.0.78 status activities opt into result provenance and capability routing", () => {
    const manager = createSessionManagerProxy(context(), "agent-handoff-v2", { childResultProvenance: true });
    assert.deepEqual(wire(manager.getSessionStatus("child")), {
        type: "activity", name: "getSessionStatusV2", input: '{"sessionId":"child"}', tag: AGENT_HANDOFF_CAPABILITY,
    });
    assert.deepEqual(wire(manager.listChildSessions("parent")), {
        type: "activity", name: "listChildSessionsV2", input: '{"parentSessionId":"parent"}', tag: AGENT_HANDOFF_CAPABILITY,
    });
});

test("new handoff proxies route every critical activity with the capability tag", () => {
    const ctx = context();
    const manager = createSessionManagerProxy(ctx, "agent-handoff-v2");
    const proxy = createSessionProxy(ctx, "child", "affinity", {}, "agent-handoff-v2");
    const tasks = [manager.resolveAgentConfig("analyst"), manager.resolveAgentForRequiredTool("lookup"), manager.spawnChildSession("parent", {}, "work"), proxy.runTurn("work"), proxy.runTurn("work", true, 0, { epochStart: true })];
    assert.deepEqual(tasks.map(t => t.name), ["resolveAgentConfigV2", "resolveAgentForRequiredToolV2", "spawnChildSessionV2", "runTurnV3", "runTurnEpochV3"]);
    for (const task of tasks) assert.equal(task.tag, AGENT_HANDOFF_CAPABILITY);
    assert.equal(tasks[3].sessionId, "affinity");
    assert.equal(tasks[4].sessionId, "affinity");
    assert.equal(manager.listModels().tag, undefined, "unrelated activities retain their existing routing");
});

test("routing fails closed if the SDK cannot express capability tags", () => {
    const descriptor = { type: "activity", name: "turn" };
    assert.equal(routeHandoffActivity(descriptor), descriptor, "legacy descriptors need no new SDK API");
    assert.throws(() => routeHandoffActivity(descriptor, "agent-handoff-v2"), /tag routing support/);
});

test("a workspace session's turns and workspace activities go only to workers that know workspaces", () => {
    const ctx = context();
    const workspace = { schema: 1, root: "a", folder: "repo-x" };
    const proxy = createSessionProxy(ctx, "child", "affinity", { workspace }, "agent-handoff-v2");
    const turns = [proxy.runTurn("work", false, 1, { workspaceRevision: 1 }), proxy.runTurn("work", true, 0, { epochStart: true, workspaceRevision: 1 })];
    assert.deepEqual(turns.map((t) => [t.name, t.tag, t.sessionId]), [
        ["runTurnV3", WORKSPACE_CAPABILITY, "affinity"],
        ["runTurnEpochV3", WORKSPACE_CAPABILITY, "affinity"],
    ]);
    // After a clear the revision still goes out, and so does the tag.
    const cleared = createSessionProxy(ctx, "child", "affinity", { model: "m" }, "agent-handoff-v2");
    assert.equal(cleared.runTurn("work", false, 2, { workspaceRevision: 2 }).tag, WORKSPACE_CAPABILITY);
    for (const task of [
        proxy.checkWorkspace({ workspace, revision: 2, turnIndex: 1 }),
        proxy.releaseWorkspace({ reason: "idle", revision: 1, turnIndex: 1 }),
    ]) {
        assert.equal(task.tag, WORKSPACE_CAPABILITY);
        assert.equal(task.sessionId, "affinity");
    }
    // A session that never had a workspace keeps the handoff tag.
    const plain = createSessionProxy(ctx, "child", "affinity", { model: "m" }, "agent-handoff-v2");
    assert.equal(plain.runTurn("work", false, 1).tag, AGENT_HANDOFF_CAPABILITY);
});

test("signal-capable workspace turns cannot be claimed by workspace-only workers", () => {
    const workspace = { schema: 1, root: "a", folder: "repo-x" };
    for (const config of [{ durableSignals: true, workspace }, { durableSignals: true }]) {
        const proxy = createSessionProxy(context(), "child", "affinity", config, "signals-v1");
        for (const epochStart of [false, true]) {
            const task = wire(proxy.runTurn("work", false, 2, { epochStart, workspaceRevision: 2 }));
            assert.equal(task.name, epochStart ? "runTurnSignalsEpochV1" : "runTurnSignalsV1");
            assert.equal(task.tag, SIGNAL_ACTIVITY_CAPABILITY);
            assert.equal(task.sessionId, "affinity");
            assert.equal(JSON.parse(task.input).workspaceRevision, 2);
            assert.deepEqual(JSON.parse(task.input).config, config);
        }
        assert.equal(proxy.releaseWorkspace({ reason: "idle", revision: 2, turnIndex: 2 }).tag, WORKSPACE_CAPABILITY);
    }
});

test("historical turn contracts ignore caller-supplied signal configuration", () => {
    for (const [contract, name] of [["workflow-intake-v1", "runTurnV5"], ["tool-composition-v1", "runTurnV6"]]) {
        const proxy = createSessionProxy(context(), "child", "affinity", { durableSignals: true }, contract);
        assert.equal(wire(proxy.runTurn("work", false, 2, {})).name, name);
    }
});
