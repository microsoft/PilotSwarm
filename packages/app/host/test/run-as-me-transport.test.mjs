/**
 * Run-as-me for named agents in the host transport: the copy a create would start is the copy the
 * eligibility check reads (baked first, then the viewer's own or shared package copy, never another owner's), the
 * worker fence reads the worker registry, and an agent create as you forwards identityMode.
 *
 * Run: node --test host/test/run-as-me-transport.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";

const ALICE = { provider: "dev", subject: "alice" };
const BOB = { provider: "dev", subject: "bob" };
const pkg = (packageId, scope, owner, agentName) => ({ packageId, name: `p-${packageId}`, scope, owner, enabled: true,
    active: { semver: "1.0.0", manifest: { agents: [{ name: agentName }] } } });

function makeTransport({ workers = [] } = {}) {
    const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode: "local" });
    transport.creatableAgents = [{ name: "reader" }];
    const calls = [];
    transport.mgmt = {
        listAgentPackages: async () => [pkg("pa", "user", ALICE, "helper"), pkg("ps", "shared", null, "shared-helper")],
        listWorkers: async () => workers,
        getSession: async () => null,
    };
    transport.client = { createSessionForAgent: async (name, opts) => { calls.push([name, opts]); return { sessionId: "s1" }; } };
    return { transport, calls };
}

test("the copy key is the baked agent, else the viewer's own or a shared package copy; another owner's copy reads as unknown", async () => {
    const { transport } = makeTransport();
    assert.equal(await transport.runAsMeCopyKey("reader", ALICE, false), "deployment:reader");
    assert.equal(await transport.runAsMeCopyKey("helper", ALICE, false), "package:pa:helper");
    assert.equal(await transport.runAsMeCopyKey("shared-helper", BOB, false), "package:ps:shared-helper");
    assert.equal(await transport.runAsMeCopyKey("helper", BOB, false), null, "Bob cannot see Alice's copy");
    assert.equal(await transport.runAsMeCopyKey("helper", BOB, true), null, "not even an admin starts another owner's copy");
    assert.equal(await transport.runAsMeCopyKey("nobody", ALICE, false), null);
});

test("the fence reads the worker registry: a live worker without the check closes it", async () => {
    const now = Date.now();
    const fresh = new Date(now - 5000);
    const ok = makeTransport({ workers: [{ workerNodeId: "w1", phase: "ready", updatedAt: fresh, info: { runAsMeAgentCheck: 1 } }] });
    assert.equal((await ok.transport.runAsMeWorkerFence()).ok, true);
    const mixed = makeTransport({ workers: [{ workerNodeId: "w1", phase: "ready", updatedAt: fresh, info: { runAsMeAgentCheck: 1 } },
        { workerNodeId: "old", phase: "ready", updatedAt: fresh, info: {} }] });
    const out = await mixed.transport.runAsMeWorkerFence();
    assert.equal(out.ok, false);
    assert.deepEqual(out.blockingWorkers, ["old"]);
    const broken = makeTransport();
    broken.transport.mgmt.listWorkers = async () => { throw new Error("registry unavailable"); };
    assert.equal((await broken.transport.runAsMeWorkerFence()).ok, false, "an unreadable registry fails closed");
});

test("an agent create as you forwards identityMode user to the SDK client", async () => {
    const { transport, calls } = makeTransport();
    transport.allowedAgentNames = ["reader"];
    await transport.createSessionForAgent("reader", { owner: ALICE, identityMode: "user", visibility: "private" });
    assert.equal(calls[0][1].identityMode, "user");
    await transport.createSessionForAgent("reader", { owner: ALICE });
    assert.equal(calls[1][1].identityMode, undefined);
});
