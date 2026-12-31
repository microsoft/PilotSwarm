/**
 * The pod of a Shared sandbox is replaced while a worker looks at the background commands of its session (PostgreSQL). The
 * release of the old pod wrote the end of them. So nobody else has the channel, and the turn begins. A real other worker still
 * stops it. The provider here is a small one without processes; the stop goes through the real clean-up.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createCatalog } from "../helpers/cms-helpers.js";
import { useSuiteEnv } from "../helpers/local-env.js";
import { ToolsSandboxProviderRegistry } from "../../src/null-tools-sandbox.ts";
import { ToolsSandboxCleanupProcessor } from "../../src/tools-sandbox-cleanup.ts";
import { ToolsSandboxDispatcher, createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../src/tools-sandbox-journal.ts";
import { computeToolsSandboxCatalogDigest } from "../../src/tools-sandbox.ts";

const getEnv = useSuiteEnv(import.meta.url);
const owner = { provider: "test", subject: "replaced-pod-owner" };
const tools = [{ name: "bash", inputSchema: { type: "object" } }];
const catalogOfTools = { ref: "p:r1:agent", digest: computeToolsSandboxCatalogDigest(tools), tools };
const profile = { profileId: "p", revision: "r1", label: "P", accessSummary: "none", modes: ["shared"], available: true, programs: ["bash"], supportsBackground: true };
const ended = { blocked: false, resolved: [], runningCalls: [] };

/** `during`: when the pod is replaced or taken. `run` gets the worker whose session left two commands in the pod. */
async function withLeftCommands(during, happens, run) {
    const catalog = await createCatalog(getEnv());
    const hooks = {};
    let failed;
    const once = async (name) => {
        const hook = hooks[name];
        delete hooks[name];
        await hook?.().catch((err) => { failed = err; });
        return Boolean(hook);
    };
    const provider = {
        id: "small", listProfiles: async () => [profile], getExecutorCapabilities: async () => ({ tools, mcpServers: [] }), releaseSession: async () => {}, release: async () => {}, stop: async () => {},
        acquire: async ({ binding, catalog: offered, intent }) => ({ kind: "managed", startId: `start-${binding.allocationId}`, workspaceRevision: null, catalogDigest: intent === "reconcile" ? null : offered.digest, sandbox: {
            invoke: async (call) => ({ callId: call.callId, ref: call.ref, result: "started", exitCode: 0, jobTreeState: "running" }),
            // It does not know the call, so the worker asks for a fresh channel.
            lookup: async () => (await once("question") ? { status: "unknown", jobTreeState: "unknown" } : { status: "unknown", jobTreeState: "running" }),
            cancel: async () => {}, readOutput: async () => new Uint8Array(),
        } }),
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const authority = createCmsToolsSandboxAuthorityStore(catalog);
    const worker = (ownerId, more = {}) => new ToolsSandboxDispatcher({ providers, authority: { ...authority, ...more }, journal: createCmsManagedToolCallJournalStore(catalog),
        writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId, stopPollMaxMs: 200, lookupPollIntervalMs: 20 });
    try {
        const reserved = await catalog.reserveSharedToolsSandbox({ requestKey: randomUUID(), owner, name: `box-${randomUUID()}`, inputHash: "h", providerId: provider.id, profileId: "p", profileRevision: "r1" });
        const { sandboxId } = await catalog.completeSharedToolsSandboxRetention({ sandboxId: reserved.sandbox.sandboxId, workspaceRef: `ws:${randomUUID()}`, workspaceRevision: null });
        const [mine, sibling] = [randomUUID(), randomUUID()];
        for (const id of [mine, sibling]) await catalog.createSession(id, { owner, toolsSandbox: { kind: "shared", sandboxId } });
        const start = (one, sessionId, callId) => one.invoke({ sessionId, role: "agent", callId, turnId: "turn", sourceCallId: callId, name: "bash", arguments: {}, executionClass: "write", catalog: catalogOfTools });
        const one = worker("one", { beginToolsSandboxAcquire: async (input) => { if (input.intent === "reconcile") await once("channel"); return await authority.beginToolsSandboxAcquire(input); } });
        for (const callId of ["first", "second"]) await start(one, mine, callId);
        const { lifetimeId } = await catalog.requireSessionSandboxBinding(mine);
        one.drainChannel(mine, lifetimeId, "agent");

        const stopPod = async () => {
            const sandbox = await catalog.getToolsSandbox(sandboxId);
            await catalog.requestToolsSandboxComputeStop({ sandboxId, expectedVersion: Number(sandbox.version), ownerId: sandbox.ownerId });
            return sandbox;
        };
        const replacePod = async () => {
            const sandbox = await stopPod();
            const pass = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => provider, listLocalProviderIds: () => [provider.id] });
            expect(await pass.processOnce({ sandboxId })).toMatchObject({ completed: 1 });
            await start(worker("sibling"), sibling, `next-${randomUUID()}`);
            expect((await catalog.getToolsSandbox(sandboxId)).allocationId).not.toBe(sandbox.allocationId);
        };
        const otherWorker = () => start(worker("two"), mine, `other-${randomUUID()}`);
        hooks[during] = () => happens({ stopPod, replacePod, otherWorker });
        await run({ one, mine, ask: { sessionId: mine, role: "agent", catalog: catalogOfTools } });
        if (failed) throw failed;
        expect(hooks).toEqual({});
    } finally {
        await catalog.close();
    }
}

for (const during of ["channel", "question"]) {
    it(`the pod is replaced before the ${during}: its commands have ended, and the turn begins`, { timeout: 60_000 }, async () => {
        await withLeftCommands(during, ({ replacePod }) => replacePod(), async ({ one, ask }) => {
            expect(await one.reconcileOutstandingCalls(ask)).toEqual(ended);
        });
        await withLeftCommands(during, ({ replacePod }) => replacePod(), async ({ one, ask }) => {
            expect(await one.reconcileRunningJobs(ask)).toEqual({ releasedCallIds: ["first", "second"], stillRunningCallIds: [] });
        });
    });

    it(`the pod is replaced before the ${during}: whoever ends the commands gets no error, and nothing is left`, { timeout: 60_000 }, async () => {
        await withLeftCommands(during, ({ replacePod }) => replacePod(), async ({ one, mine }) => {
            expect(await one.endCalls({ sessionId: mine, which: () => true, catalog: catalogOfTools })).toMatchObject({ left: [] });
        });
    });
}

it("the pod begins to stop at the question: its commands may still run, and the turn begins", { timeout: 60_000 }, async () => {
    await withLeftCommands("question", ({ stopPod }) => stopPod(), async ({ one, ask }) => {
        expect(await one.reconcileRunningJobs(ask)).toEqual({ releasedCallIds: [], stillRunningCallIds: ["first", "second"] });
    });
});

it.each([["the same pod", ({ otherWorker }) => otherWorker()], ["a new pod", async ({ replacePod, otherWorker }) => { await replacePod(); await otherWorker(); }]])(
    "another worker has the channel to %s: this one starts no turn", { timeout: 60_000 }, async (_pod, happens) => {
        await withLeftCommands("question", happens, async ({ one, ask }) => {
            expect(await one.reconcileOutstandingCalls(ask)).toMatchObject({ blocked: true, code: "STALE_EPOCH" });
        });
    });
