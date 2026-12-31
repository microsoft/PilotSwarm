/** The call of a Workflow script in the journal: the observer of background jobs, and what a script left behind (PostgreSQL). */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptHost } from "../helpers/script-sandbox.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";
import { PgSessionCatalog, ToolsSandboxCleanupProcessor, ToolsSandboxDispatcher, ToolsSandboxProviderRegistry, computeToolsSandboxCatalogDigest,
    createCmsCheckoutWriterLeaseStore, createCmsManagedToolCallJournalStore, createCmsToolsSandboxAuthorityStore } from "../../dist/index.js";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "leftover-owner" };
const MINUTE = 60_000;

/** A process can need more than a second for its start. */
const soon = { timeout: 10_000, interval: 50 };

/** One sandbox (real processes) with its journal, one worker, and the observer. */
async function withSandbox(run) {
    const env = getEnv();
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const processes = new SupervisedProcessToolsSandboxProvider();
    const provider = withScriptHost(processes);
    const sessionId = randomUUID();
    const worker = ownerId => {
        const it = { dead: false };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(Object.assign(Object.create(provider), { acquire: async request => {
            const handle = await provider.acquire(request);
            return { ...handle, sandbox: { ...handle.sandbox, invoke: async (...args) => {
                // A dead worker hears no answer.
                try { return await handle.sandbox.invoke(...args); } finally { if (it.dead) await new Promise(() => {}); }
            } } };
        } }));
        return Object.assign(it, { dispatcher: new ToolsSandboxDispatcher({ providers, authority: createCmsToolsSandboxAuthorityStore(catalog),
            journal: createCmsManagedToolCallJournalStore(catalog), writerLeases: createCmsCheckoutWriterLeaseStore(catalog), ownerId }) });
    };
    const first = worker("first"), second = worker("second");
    const tools = [{ name: "spawn_tree", inputSchema: { type: "object" } }];
    const invoke = (callId, { by = first, ...more }) => by.dispatcher.invoke({ sessionId, role: "agent", callId, turnId: null, sourceCallId: callId, executionClass: "write",
        catalog: { ref: "proc-runtime24:r1:agent", digest: computeToolsSandboxCatalogDigest(tools), tools }, ...more });
    const job = (callId, jobTag, more, by) => invoke(callId, { by, name: "spawn_tree", arguments: { mode: "leader_exit", jobTag, ...more } });
    let now = Date.now();
    /** What the pod answers the observer about a call, instead of the truth. It confirms no end then. */
    const pod = { says: null };
    const observed = Object.assign(Object.create(provider), { acquire: async request => {
        const handle = await provider.acquire(request);
        return { ...handle, sandbox: { ...handle.sandbox,
            cancel: async (...args) => { if (pod.says) throw new Error("not confirmed"); await handle.sandbox.cancel(...args); },
            lookup: async (...args) => pod.says ?? await handle.sandbox.lookup(...args) } };
    } });
    const observer = new ToolsSandboxCleanupProcessor({ catalog, getProvider: () => observed, listLocalProviderIds: () => [provider.id], observeIntervalMs: 1_000, now: () => new Date(now) });
    const rows = async () => Object.fromEntries((await catalog.pool.query(`SELECT call_id, status, job_tree_state FROM "${env.cmsSchema}".managed_tool_calls WHERE session_id = $1`,
        [sessionId])).rows.map(row => [row.call_id, `${row.status}, ${row.job_tree_state}`]));
    try {
        await catalog.createSession(sessionId, { owner: OWNER, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            resolvedToolsSandboxProfile: { providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1" } });
        await run({ provider, processes, first, second, invoke, job, rows, sessionId, pod, observe: async minutes => { now += minutes * MINUTE; return await observer.observeRunningJobs(); },
            columns: async callId => (await catalog.pool.query(`SELECT exit_code, output_handle FROM "${env.cmsSchema}".managed_tool_calls WHERE call_id = $1`, [callId])).rows[0],
            allocation: async () => (await catalog.pool.query(`SELECT allocation_id FROM "${env.cmsSchema}".tools_sandboxes`)).rows[0].allocation_id });
    } finally {
        await Promise.all([...provider.hosts.values()].map(each => each.close()));
        await processes.shutdownAll();
        await catalog.close();
    }
}

it("a waiting script hides no finished job, and what is older than any script ends only with proof", { timeout: 120_000 }, async () => {
    await withSandbox(async ({ provider, processes, invoke, job, rows, sessionId, observe }) => {
        invoke("wfs:1.1:left", { name: "workflow_script", arguments: {}, executionClass: "read", checksumOnlyArguments: true }).catch(() => {});
        const host = provider.hostOf(sessionId);
        await vi.waitFor(() => expect(host.scripts.size).toBe(1), soon);
        await job("wf:1.1:short", "short", { durationMs: 200 });
        await job("wf:1.2:serve", "serve");
        await vi.waitFor(async () => expect(await processes.observeJobTreeAlive("short")).toBe(false), soon);

        await observe(5);
        expect(await rows()).toEqual({ "wfs:1.1:left": "pending, running", "wf:1.1:short": "completed, exited", "wf:1.2:serve": "completed, running" });

        host.unproven = true;
        await observe(70);
        expect(await rows()).toMatchObject({ "wfs:1.1:left": "pending, running", "wf:1.2:serve": "completed, exited" });
        expect(await processes.observeJobTreeAlive("serve")).toBe(false);

        host.unproven = false;
        await observe(1);
        expect((await rows())["wfs:1.1:left"]).toMatch(/^(cancelled|completed), exited$/);
        expect(host.scripts.get("wfs:1.1:left").state).toBe("ended");
    });
});

/** A write whose worker is gone, before its result. `restarted`: the program in the pod started again since then, and no process is left. */
const withOpenWrite = (restarted, run) => withSandbox(async box => {
    box.job("wf:1.1:write", "write", { mode: "block" }).catch(() => {});
    await vi.waitFor(async () => expect(await box.processes.observeJobStarted("write")).toBe(true), soon);
    box.first.dead = true;
    if (restarted) await box.processes.simulateChannelRestart(await box.allocation(), { confirmPriorStartsExited: true });
    await run(box);
    expect(await box.processes.observeJobTreeAlive("write")).toBe(false);
});

for (const [restarted, row] of [[true, "cancelled, exited"], [false, "completed, exited"]]) {
    it(`the clean-up of a step ends an open write of a script (the pod started again: ${restarted}): ${row}`, { timeout: 120_000 }, async () => {
        await withOpenWrite(restarted, async ({ second, rows, job, sessionId }) => {
            const callIds = await second.dispatcher.liveWorkflowCalls(sessionId, callId => callId.startsWith("wf:"));
            expect(callIds).toEqual(["wf:1.1:write"]);
            const end = () => second.dispatcher.endCalls({ sessionId, which: call => callIds.includes(call.callId), catalog: { ref: "proc-runtime24:r1:agent", digest: "a".repeat(64) } });
            expect(await end()).toMatchObject({ left: [], leaseEpoch: 2 });
            expect(await rows()).toEqual({ "wf:1.1:write": row });
            await job("wf:2.1:next", "next", { durationMs: 1 }, second);
        });
    });

    it(`the observer ends an open write that is older than any script (the pod started again: ${restarted}): ${row}`, { timeout: 120_000 }, async () => {
        await withOpenWrite(restarted, async ({ rows, observe }) => {
            await observe(60);
            expect(await rows()).toEqual({ "wf:1.1:write": "pending, running" });
            await observe(15);
            expect(await rows()).toEqual({ "wf:1.1:write": row });
        });
    });
}

it("the observer keeps the row of a write while its process runs, and asks again", { timeout: 120_000 }, async () => {
    await withOpenWrite(false, async ({ rows, observe, pod }) => {
        pod.says = { status: "unknown", jobTreeState: "running" };
        for (const minutes of [75, 5]) {
            expect(await observe(minutes)).toMatchObject({ observed: 1, exited: 0 });
            expect(await rows()).toEqual({ "wf:1.1:write": "pending, running" });
        }
        pod.says = null;
        expect(await observe(5)).toMatchObject({ exited: 1 });
        expect(await rows()).toEqual({ "wf:1.1:write": "completed, exited" });
    });
});

it("the observer gives up a write only when the pod cannot say what became of it", { timeout: 120_000 }, async () => {
    await withOpenWrite(true, async ({ rows, observe, pod }) => {
        pod.says = { status: "unknown", jobTreeState: "unknown" };
        expect(await observe(75)).toMatchObject({ exited: 0 });
        expect(await rows()).toEqual({ "wf:1.1:write": "cancelled, unknown" });
    });
});

it("the observer stores the exit code and the output of a call that it completes", { timeout: 120_000 }, async () => {
    await withOpenWrite(true, async ({ rows, observe, pod, columns }) => {
        pod.says = { status: "completed", outcome: { result: "text", exitCode: 4, outputHandle: "out-1", jobTreeState: "exited" } };
        expect(await observe(75)).toMatchObject({ exited: 1 });
        expect(await rows()).toEqual({ "wf:1.1:write": "completed, exited" });
        expect(await columns("wf:1.1:write")).toEqual({ exit_code: 4, output_handle: "out-1" });
    });
});
