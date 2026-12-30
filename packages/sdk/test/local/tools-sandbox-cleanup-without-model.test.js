/**
 * The Sandbox Manager owns the Cleanup run, also when its model is away for a while: its first message is tried again until it
 * works, and its schedule goes on after wake-ups that failed. A run that works needs no model. Real Workers, PostgreSQL and Duroxide; the model is scripted.
 */
import "../helpers/tools-sandbox-on.js";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { isSessionRequest } from "../helpers/scripted-model.mjs";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { systemAgentUUID, systemChildAgentUUID } from "../../src/agent-loader.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { PilotSwarmWorker } from "../../src/worker.ts";
import { WorkflowStore } from "../../src/workflow/store.ts";
import { SANDBOX_MANAGER_AGENT_ID, TOOLS_SANDBOX_CLEANUP_REF } from "../../src/workflow/system-workflows.ts";
import { SANDBOX_MANAGER_SESSION_ID, TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME } from "../../src/tools-sandbox-cleanup-manager-tools.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000;
const soon = { timeout: 60_000, interval: 100 };
const later = { ...soon, timeout: 200_000 };
const PROVIDER = "prov-without-model";
const SWEEPER_SESSION_ID = systemChildAgentUUID(systemAgentUUID("pilotswarm"), "sweeper");

afterEach(() => { vi.restoreAllMocks(); });

const released = [];
let refusal = null;
const provider = () => ({
    id: PROVIDER,
    listProfiles: async () => [{ profileId: `${PROVIDER}-default`, revision: "r1", label: "Test", accessSummary: "Test workspace", modes: ["dedicated", "shared"],
        available: true, programs: ["bash"], supportsBackground: true }],
    acquire: async () => { throw new Error("unused"); },
    releaseSession: async () => {}, stop: async ({ binding }) => { if (refusal) throw refusal; released.push(binding.sandboxId); }, release: async () => {},
});

const read = (worker) => {
    const catalog = worker._catalog;
    const query = async (sql, args) => (await catalog.pool.query(sql.replaceAll("$S", `"${worker.config.cmsSchema}"`), args)).rows;
    return {
        query,
        run: () => catalog.workflowStore().readLatestMarkedRun(TOOLS_SANDBOX_CLEANUP_REF),
        runs: async () => (await query("SELECT count(*)::int AS n FROM $S.workflow_runs WHERE system_ref = $1 AND mode = 'live'", [TOOLS_SANDBOX_CLEANUP_REF]))[0].n,
        activeRuns: async () => await query("SELECT system_manager_lifetime_id AS lifetime FROM $S.workflow_runs WHERE system_ref = $1 AND status IN ('admitted', 'running', 'paused')", [TOOLS_SANDBOX_CLEANUP_REF]),
        /** A session with a sandbox of its own, which runs. */
        sessionWithSandbox: async () => {
            const id = randomUUID();
            await catalog.createSession(id, { owner: { provider: "test", subject: "ada" }, toolsSandbox: { kind: "dedicated", profileId: `${PROVIDER}-default` },
                resolvedToolsSandboxProfile: { providerId: PROVIDER, profileId: `${PROVIDER}-default`, profileRevision: "r1" } });
            const { lifetimeId } = await catalog.getSession(id);
            const { sandboxId } = await catalog.requireSessionSandboxBinding(id);
            const { member, binding } = await catalog.beginToolsSandboxAcquire({ sessionId: id, lifetimeId, role: "agent", ownerId: "test-worker" });
            await catalog.completeToolsSandboxAcquire({ sandboxId, sessionId: id, lifetimeId, role: "agent", leaseEpoch: member.leaseEpoch, allocationId: binding.allocationId,
                startId: "start-1", workspaceRevision: null });
            return { end: () => catalog.updateSession(id, { state: "completed" }), sandbox: async () => (await catalog.getToolsSandbox(sandboxId)).computeState };
        },
    };
};

/**
 * The scripted model. The manager does what its instructions say, with a shorter schedule. While `away` is set, nobody gets an answer.
 * `turns` counts the turns of the manager that got one, and `refused` its attempts that got none. In its first `forgets` answers it sets no schedule.
 */
function scriptedModel({ away = false, cronSeconds = 900, forgets = 0 } = {}) {
    const model = { away, turns: 0, refused: 0 };
    model.respond = (body, position) => {
        const manager = isSessionRequest(body) && body.tools.some((tool) => tool.function?.name === TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME);
        if (model.away) {
            if (manager) model.refused += 1;
            return { httpStatus: 400, message: "the model is not reachable" };
        }
        if (!manager) return { content: "ok" };
        if (position.step === 0) {
            model.turns += 1;
            return { tools: [{ name: TOOLS_SANDBOX_CLEANUP_ENSURE_TOOL_NAME, args: {} }] };
        }
        if (position.step === 1 && model.turns === 1 + forgets) return { tools: [{ name: "cron", args: { seconds: cronSeconds, reason: "check the ToolsSandbox Cleanup run" } }] };
        return { content: "done" };
    };
    return model;
}
const WORKER = { disableManagementAgents: false, toolsSandboxProviders: [provider()] };
const eventsOf = (worker, id, type) => worker._catalog.getSessionEvents(id, 0, 1000, [type]);

it("the first turns of the manager fail, because its model is not allowed yet: the run starts all the same, and manager and sweeper go on without an admin when it works", { timeout: TIMEOUT }, async () => {
    const model = scriptedModel({ away: true });
    await withScriptedModel(getEnv(), { respond: model.respond, worker: WORKER }, async ({ worker, modelProvidersPath }) => {
        const db = read(worker);
        // More than the three attempts of every other message.
        await vi.waitFor(async () => {
            for (const id of [SANDBOX_MANAGER_SESSION_ID, SWEEPER_SESSION_ID]) expect((await worker._catalog.getSession(id))?.lastError).toMatch(/attempt 3 failed, the next one starts at 20/);
        }, later);
        // Each Worker looks after the run, so it needs no turn of the manager.
        await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
        // What an operator sees in the list of system sessions.
        const env = getEnv();
        const management = new PilotSwarmManagementClient({ store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema, modelProvidersPath });
        await management.start();
        try {
            const row = (await management.listSessions()).find((session) => session.sessionId === SANDBOX_MANAGER_SESSION_ID);
            expect([row.isSystem, row.status]).toEqual([true, "error"]);
            expect(row.error).toMatch(/the model is not reachable.*the next one starts at 20\d\d-/);
        } finally {
            await management.stop();
        }
        model.away = false;
        await vi.waitFor(async () => {
            for (const id of [SANDBOX_MANAGER_SESSION_ID, SWEEPER_SESSION_ID]) expect((await worker._catalog.getSession(id)).state).not.toMatch(/error|running/);
        }, later);
        for (const id of [SANDBOX_MANAGER_SESSION_ID, SWEEPER_SESSION_ID]) {
            // The Copilot runtime writes one for each failed attempt, in every session. The one of the session program has `attempts`.
            const own = (await eventsOf(worker, id, "session.error")).filter((event) => event.data.attempts !== undefined);
            expect(own.map((event) => event.data.retriesExhausted)).toEqual([false]);
        }
        await vi.waitFor(async () => expect(await eventsOf(worker, SANDBOX_MANAGER_SESSION_ID, "session.cron_started")).not.toHaveLength(0), soon);
        expect([model.turns, await db.runs()]).toEqual([1, 1]);
    });
});

it("while the model is away, the run still releases sandboxes; when the run breaks then, a Worker repairs it without the model", { timeout: TIMEOUT }, async () => {
    const model = scriptedModel({ cronSeconds: 20 });
    await withScriptedModel(getEnv(), { respond: model.respond, worker: WORKER }, async ({ worker, client }) => {
        const db = read(worker);
        await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
        await vi.waitFor(async () => expect(await eventsOf(worker, SANDBOX_MANAGER_SESSION_ID, "session.cron_started")).not.toHaveLength(0), soon);
        model.away = true;
        const session = await db.sessionWithSandbox();
        const before = released.length;
        await session.end();
        await vi.waitFor(async () => expect(await session.sandbox()).toBe("stopped"), later);
        expect(released).toHaveLength(before + 1);

        const broken = await db.run();
        await client._getDuroxideClient().cancelInstance(broken.controllerInstanceId, "ended by the test");
        // One wake-up of the manager fails for good. Nobody writes a message to it.
        await vi.waitFor(async () => expect(await eventsOf(worker, SANDBOX_MANAGER_SESSION_ID, "session.error")).not.toHaveLength(0), later);
        await vi.waitFor(async () => {
            const run = await db.run();
            expect([run.runId === broken.runId, run.status]).toEqual([false, "running"]);
        }, later);
        expect([await db.runs(), (await db.activeRuns()).length]).toEqual([2, 1]);
    });
});

it("three hosts: one manager, one run, also when the manager forgets its timer in its first turn", { timeout: TIMEOUT }, async () => {
    const env = getEnv(), model = scriptedModel({ cronSeconds: 15, forgets: 2 });
    await withScriptedModel(env, { respond: model.respond, workers: 2, worker: WORKER }, async ({ workers, modelProvidersPath }) => {
        const third = new PilotSwarmWorker({ store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema, modelProvidersPath,
            ...WORKER, sessionStateDir: env.sessionStateDir, workerNodeId: "w-third", logLevel: "error" });
        await third.start();
        try {
            const db = read(workers[0]);
            await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
            await vi.waitFor(() => expect(model.turns).toBeGreaterThan(4), later);
            expect(await db.runs()).toBe(1);
        } finally {
            await third.stop();
        }
    });
});

it("an admin restarts the manager: the new one starts one run, and the old run is over", { timeout: TIMEOUT }, async () => {
    const env = getEnv(), model = scriptedModel();
    await withScriptedModel(env, { respond: model.respond, worker: WORKER }, async ({ worker, modelProvidersPath }) => {
        const db = read(worker);
        const management = new PilotSwarmManagementClient({ store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema,
            modelProvidersPath, workflowCommands: {} });
        await management.start();
        try {
            await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
            const first = (await db.activeRuns())[0].lifetime;
            // Also from the middle of the wait for its next attempt.
            model.away = true;
            await management.restartSystemSession(SANDBOX_MANAGER_AGENT_ID, { disposition: "terminate" });
            await vi.waitFor(() => expect(model.refused).toBeGreaterThan(1), later);
            await management.restartSystemSession(SANDBOX_MANAGER_AGENT_ID, { disposition: "terminate" });
            model.away = false;
            model.turns = 0;
            await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
            const active = await db.activeRuns();
            expect(active).toHaveLength(1);
            expect(active[0].lifetime).not.toBe(first);
            expect(active[0].lifetime).toBe((await worker._catalog.getSession(SANDBOX_MANAGER_SESSION_ID)).lifetimeId);
        } finally {
            await management.stop();
        }
    });
});

it("an admin restarts the manager twice while no worker runs: the next worker starts one that lives, and it has a run", { timeout: TIMEOUT }, async () => {
    const env = getEnv(), model = scriptedModel();
    await withScriptedModel(env, { respond: model.respond, worker: WORKER }, async ({ worker, modelProvidersPath }) => {
        const names = { store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema, modelProvidersPath };
        const management = new PilotSwarmManagementClient({ ...names, workflowCommands: {} });
        await management.start();
        const db = read({ _catalog: management._catalog, config: worker.config });
        let next;
        try {
            await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
            await worker.stop();
            // One archive meets a deadlock with the end of a turn. The restart goes on.
            vi.spyOn(management._catalog, "archiveSystemSessionForRestart").mockRejectedValueOnce(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
            for (let n = 0; n < 2; n++) await management.restartSystemSession(SANDBOX_MANAGER_AGENT_ID, { disposition: "terminate" });
            model.turns = 0;
            next = new PilotSwarmWorker({ ...names, ...WORKER, sessionStateDir: env.sessionStateDir, workerNodeId: "w-next", logLevel: "error" });
            await next.start();
            await vi.waitFor(() => expect(model.turns).toBeGreaterThan(0), soon);
            const { lifetimeId } = await management._catalog.getSession(SANDBOX_MANAGER_SESSION_ID);
            await vi.waitFor(async () => expect((await db.activeRuns()).map((run) => run.lifetime)).toEqual([lifetimeId]), soon);
        } finally {
            await next?.stop();
            await management.stop();
        }
    });
});

it("an admin restarts the manager while the first turn of the old one starts: the new one lives, and it has a run", { timeout: TIMEOUT }, async () => {
    const env = getEnv(), model = scriptedModel();
    await withScriptedModel(env, { respond: model.respond, worker: WORKER }, async ({ worker, modelProvidersPath }) => {
        const db = read(worker);
        const management = new PilotSwarmManagementClient({ store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema,
            modelProvidersPath, workflowCommands: {} });
        await management.start();
        const signal = () => { let give; const given = new Promise((resolve) => { give = resolve; }); return { give, given }; };
        try {
            await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
            // The turn reads its session after the archive, and goes on when the new manager has started.
            const turn = signal(), archived = signal(), seen = signal(), started = signal();
            const lineageOf = WorkflowStore.prototype.readWorkflowLineage;
            let held = false, deleted;
            vi.spyOn(WorkflowStore.prototype, "readWorkflowLineage").mockImplementation(async function (id) {
                if (id !== SANDBOX_MANAGER_SESSION_ID || held) return lineageOf.call(this, id);
                held = true;
                turn.give();
                await archived.given;
                const lineage = await lineageOf.call(this, id);
                deleted = lineage?.deleted;
                seen.give();
                await started.given;
                return lineage;
            });
            await management.restartSystemSession(SANDBOX_MANAGER_AGENT_ID, { disposition: "terminate" });
            await turn.given;
            model.turns = 0;
            const archive = management._archiveSystemSessionForRestart.bind(management);
            management._archiveSystemSessionForRestart = async (...args) => { await archive(...args); archived.give(); await seen.given; };
            await management.restartSystemSession(SANDBOX_MANAGER_AGENT_ID, { disposition: "terminate" });
            started.give();
            expect(deleted).toBe(true);
            await vi.waitFor(async () => expect(await eventsOf(worker, SANDBOX_MANAGER_SESSION_ID, "session.cron_started")).not.toHaveLength(0), soon);
            // What the old turn queued would come before this message.
            await management.sendMessage(SANDBOX_MANAGER_SESSION_ID, "look again");
            await vi.waitFor(() => expect(model.turns).toBe(2), soon);
            const manager = await worker._catalog.getSession(SANDBOX_MANAGER_SESSION_ID);
            await vi.waitFor(async () => expect((await db.activeRuns()).map((run) => run.lifetime)).toEqual([manager.lifetimeId]), soon);
        } finally {
            await management.stop();
        }
    });
});

it("warns about a release that failed ten times, with a safe code and no names", { timeout: TIMEOUT }, async () => {
    await withScriptedModel(getEnv(), { respond: scriptedModel().respond, worker: WORKER }, async ({ worker }) => {
        const db = read(worker);
        const said = vi.spyOn(console, "warn").mockImplementation(() => {});
        const warnings = () => said.mock.calls.flat().filter((text) => String(text).includes("release failed"));
        refusal = new Error("secret-name is broken");
        try {
            await vi.waitFor(async () => expect((await db.run())?.status).toBe("running"), later);
            const session = await db.sessionWithSandbox();
            await session.end();
            await vi.waitFor(async () => {
                await db.query("UPDATE $S.tools_sandbox_cleanup SET attempts = greatest(attempts, 9), next_attempt_at = now() WHERE status = 'pending'", []);
                expect(warnings()).not.toHaveLength(0);
            }, later);
            expect(warnings()).toEqual([expect.stringMatching(/^\[ToolsSandboxCleanup\] A (session|resource) release failed 1\d times, and is tried again\. Last error: [A-Z_]+: /)]);
            expect(warnings()[0]).not.toMatch(/secret-name|[0-9a-f]{8}-[0-9a-f]{4}/);
        } finally {
            refusal = null;
            said.mockRestore();
        }
    });
});
