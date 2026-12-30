/** Which calls PilotSwarm names when a person's message moves the waiting commands of a turn to the background. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeToolsSandboxCatalogDigest, ToolsSandboxProviderRegistry } from "../../dist/index.js";
import { ToolsSandboxDispatcher } from "../../dist/tools-sandbox-journal.js";
import { InMemoryManagedToolCallJournalStore, InMemoryToolsSandboxWriterLeaseStore } from "../../dist/testing/index.js";

test("only the calls that this turn still waits for are named, and nobody is asked when there is none", async () => {
    const tools = [{ name: "view", inputSchema: { type: "object" } }];
    const catalog = { ref: "linux:1:1", digest: computeToolsSandboxCatalogDigest(tools), tools };
    const box = { sandboxId: "box", allocationId: "pod", providerId: "p", profileId: "linux", profileRevision: "1", ownerId: "dev:ana", lifetime: "dedicated" };
    const member = { sessionId: "s", lifetimeId: "life" };
    const waiting = new Map();
    const named = [];
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: "p",
        listProfiles: async () => [],
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        acquire: async (req) => ({
            kind: "managed", startId: "start", workspaceRevision: null, catalogDigest: req.catalog.digest,
            sandbox: {
                invoke: ({ callId, ref }) => new Promise((resolve) => waiting.set(callId, () => resolve({ callId, ref, result: {}, exitCode: 0, jobTreeState: "exited" }))),
                lookup: async () => ({ status: "notStarted" }),
                cancel: async () => {},
                readOutput: async () => new Uint8Array(),
                moveToBackground: async (callIds) => { named.push(callIds); },
            },
        }),
    });
    const dispatcher = new ToolsSandboxDispatcher({
        providers: providers.asReadOnlyView(),
        authority: {
            requireSessionSandboxBinding: async () => ({ ...member, kind: "dedicated", sandboxId: "box", membershipState: "active", agentLeaseEpoch: 1, controlLeaseEpoch: 0 }),
            getToolsSandbox: async () => ({ ...box, computeState: "running" }),
            beginToolsSandboxAcquire: async () => ({ binding: box, member: { ...member, role: "agent", leaseEpoch: 1 } }),
            completeToolsSandboxAcquire: async () => {},
            reportToolsSandboxAllocationLost: async () => {},
        },
        journal: new InMemoryManagedToolCallJournalStore(), writerLeases: new InMemoryToolsSandboxWriterLeaseStore(), ownerId: "worker",
    });
    const turn = new AbortController().signal;
    const call = (callId, signal, turnId) => dispatcher.invoke({
        sessionId: "s", role: "agent", callId, turnId, sourceCallId: callId, name: "view", arguments: {}, executionClass: "read", catalog, signal,
    });
    const move = () => dispatcher.moveWaitingCallsToBackground("s", "life", turn);
    const running = [call("one", turn, "7"), call("two", turn, "7"), call("other-turn", new AbortController().signal, "8"), call("script", undefined, null)];
    while (waiting.size < running.length) await new Promise((resolve) => setImmediate(resolve));

    await move();
    waiting.get("one")();
    await running[0];
    await move();
    waiting.get("two")();
    await running[1];
    await move();
    assert.deepEqual(named, [["one", "two"], ["two"]]);

    for (const end of waiting.values()) end();
    await Promise.all(running);
});
