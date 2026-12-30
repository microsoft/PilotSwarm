/**
 * Real-database integration tests for retired session orchestration versions
 * (1.0.26..1.0.81) across all enforcement boundaries:
 *   - Boundary 2: PilotSwarmClient send / sendAndWait after resumeSession
 *   - Boundary 3: PilotSwarmManagementClient wake/control methods + Web API 409
 *                 (while deleteSession remains allowed for cleanup)
 *   - Boundary 4: PilotSwarmWorker Duroxide sentinel fails retired instances
 *                 in 1 turn with 0 retries, and worker capabilities advertise
 *                 only active versions (1.0.82..1.0.86).
 *
 * Runs against both PostgreSQL 16 and HorizonDB.
 * Run: npx vitest run test/local/orchestration-retired-versions.test.js
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { PilotSwarmClient, PilotSwarmManagementClient, PilotSwarmWorker } from "../helpers/local-workers.js";
import { FIXTURE_QUALIFIED_MODEL, registerScriptedProvider } from "../helpers/scripted-workers.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import {
    DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
    DURABLE_SESSION_LEGACY_ARCHIVE_URL,
    DURABLE_SESSION_LEGACY_BUILD_DOC,
    DURABLE_SESSION_ORCHESTRATION_NAME,
    ORCHESTRATION_VERSION_RETIRED_CODE,
} from "../../src/index.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const { PostgresProvider, Runtime } = createRequire(import.meta.url)("duroxide");

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const ALICE = { provider: "dev", subject: "alice", email: "alice@dev.local", displayName: "Alice Anderson" };

function portalEnv(env) {
    const values = {
        DATABASE_URL: env.store,
        PILOTSWARM_DUROXIDE_SCHEMA: env.duroxideSchema,
        PILOTSWARM_CMS_SCHEMA: env.cmsSchema,
        PILOTSWARM_FACTS_SCHEMA: env.factsSchema,
        PORTAL_MODE: "remote",
        WORKERS: "0",
        PORTAL_AUTH_PROVIDER: "dev",
        PORTAL_AUTH_DEV_ALLOW: "true",
        PORTAL_AUTH_DEV_USERS: "ada:admin,alice:user",
        PORTAL_AUTH_ALLOW_UNAUTHENTICATED: "false",
        AUTHZ_ENFORCE_OWNERSHIP: "true",
    };
    const saved = {};
    for (const [key, value] of Object.entries(values)) {
        saved[key] = process.env[key];
        process.env[key] = value;
    }
    for (const key of Object.keys(process.env).filter((k) => k.startsWith("PORTAL_AUTH_ENTRA_"))) {
        saved[key] = process.env[key];
        delete process.env[key];
    }
    return () => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

function persona(apiUrl, id) {
    return async (method, path, body) => {
        const response = await fetch(`${apiUrl}/api/v1${path}`, {
            method,
            headers: {
                authorization: `Bearer dev:${id}`,
                ...(body ? { "content-type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
}

async function seedRetiredSession({
    env,
    catalog,
    duroxideClient,
    version,
    model,
    owner = ALICE,
    materializeRunning = false,
    realisticHistory = false,
}) {
    const sessionId = randomUUID();
    const orchId = `session-${sessionId}`;
    await catalog.createSession(sessionId, { model, owner, ...rootBinding() });
    await catalog.updateSession(sessionId, {
        orchestrationId: orchId,
        state: "idle",
        lastError: null,
    });
    if (materializeRunning || realisticHistory) {
        // Simulate a real pre-upgrade session already materialized in Duroxide's
        // instances table. When realisticHistory=true, record a completed
        // activity plus a cancelled dequeue-vs-timer race breadcrumb before
        // parking on the next dequeue (matching PilotSwarm's real turn loop).
        const seedProvider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        const seedRuntime = new Runtime(seedProvider, {
            dispatcherPollIntervalMs: 25,
            logLevel: "error",
        });
        seedRuntime.registerActivity("seedRetiredTurn", async () => "ok");
        seedRuntime.registerOrchestrationVersioned(
            DURABLE_SESSION_ORCHESTRATION_NAME,
            version,
            function* seedParked(ctx) {
                if (realisticHistory) {
                    yield ctx.scheduleActivity("seedRetiredTurn", { sessionId });
                    // Race a short timer against dequeueEvent so the losing
                    // future records a real QueueSubscriptionCancelled breadcrumb.
                    yield ctx.race(ctx.dequeueEvent("messages"), ctx.scheduleTimer(50));
                }
                yield ctx.dequeueEvent("messages");
                return "";
            },
        );
        await seedRuntime.start();
        try {
            await duroxideClient.startOrchestrationVersioned(
                orchId,
                DURABLE_SESSION_ORCHESTRATION_NAME,
                {
                    sessionId,
                    config: { model },
                    sourceOrchestrationVersion: version,
                    iteration: 1,
                    blobEnabled: false,
                },
                version,
            );
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
                try {
                    const info = await duroxideClient.getInstanceInfo(orchId);
                    if (info?.status === "Running" && info?.orchestrationVersion === version) {
                        if (!realisticHistory) break;
                        const history = await duroxideClient.readExecutionHistory(orchId, 1);
                        const hasActivity = history.some((e) => e.kind === "ActivityCompleted");
                        const hasTimer = history.some((e) => e.kind === "TimerFired");
                        if (hasActivity && hasTimer) break;
                    }
                } catch {
                    // Wait until seedRuntime materializes the instance row
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
        } finally {
            await seedRuntime.shutdown(1_000);
        }
    } else {
        await duroxideClient.startOrchestrationVersioned(
            orchId,
            DURABLE_SESSION_ORCHESTRATION_NAME,
            {
                sessionId,
                config: { model },
                sourceOrchestrationVersion: version,
                iteration: 1,
                blobEnabled: false,
            },
            version,
        );
    }
    return { sessionId, orchId };
}

async function ensureSchemasReady(env, modelProvidersPath) {
    const bootstrapWorker = new PilotSwarmWorker({
        store: env.store,
        duroxideSchema: env.duroxideSchema,
        cmsSchema: env.cmsSchema,
        factsSchema: env.factsSchema,
        sessionStateDir: env.sessionStateDir,
        workerNodeId: "retired-schema-bootstrap",
        disableManagementAgents: true,
        logLevel: "error",
        modelProvidersPath,
    });
    await bootstrapWorker.start();
    await bootstrapWorker.stop();
}

describe("retired session orchestration versions (1.0.26..1.0.81)", () => {
    it("rejects client, management, and Web API calls immediately without mutating CMS or enqueueing, while allowing deleteSession", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const model = await startScriptedModel({ respond: () => ({ content: "unused" }) });
        let catalog;
        let client;
        let mgmt;
        let server;
        let restoreEnv;
        try {
            const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
            await ensureSchemasReady(env, modelProvidersPath);
            catalog = await createCatalog(env);

            client = new PilotSwarmClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
            });
            await client.start();

            mgmt = new PilotSwarmManagementClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
            });
            await mgmt.start();

            const duroxideClient = client._getDuroxideClient();
            const { sessionId, orchId } = await seedRetiredSession({
                env,
                catalog,
                duroxideClient,
                version: "1.0.64",
                model: FIXTURE_QUALIFIED_MODEL,
                materializeRunning: true,
            });

            const seededInfo = await duroxideClient.getInstanceInfo(orchId);
            expect(seededInfo?.orchestrationVersion).toBe("1.0.64");
            expect(seededInfo?.status).toBe("Running");

            // Boundary 2: PilotSwarmClient send / sendAndWait / sendEvent / cancelPendingMessage (I3)
            const resumed = await client.resumeSession(sessionId);
            await expect(resumed.send("hello retired")).rejects.toMatchObject({
                code: ORCHESTRATION_VERSION_RETIRED_CODE,
                statusCode: 409,
                version: "1.0.64",
                archiveBranch: DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
                archiveUrl: DURABLE_SESSION_LEGACY_ARCHIVE_URL,
                buildGuide: DURABLE_SESSION_LEGACY_BUILD_DOC,
            });
            await expect(resumed.sendAndWait("hello retired", 5_000)).rejects.toMatchObject({
                code: ORCHESTRATION_VERSION_RETIRED_CODE,
                statusCode: 409,
                version: "1.0.64",
            });
            await expect(resumed.sendEvent("messages", { prompt: "event on retired" })).rejects.toMatchObject({
                code: ORCHESTRATION_VERSION_RETIRED_CODE,
                statusCode: 409,
                version: "1.0.64",
            });
            await expect(resumed.cancelPendingMessage(["msg-1"])).rejects.toMatchObject({
                code: ORCHESTRATION_VERSION_RETIRED_CODE,
                statusCode: 409,
                version: "1.0.64",
            });
            await expect(client.cancelPendingMessage(sessionId, ["msg-1"])).rejects.toMatchObject({
                code: ORCHESTRATION_VERSION_RETIRED_CODE,
                statusCode: 409,
                version: "1.0.64",
            });

            // CMS state stays untouched ("idle") and 0 messages were enqueued.
            const rowAfterClient = await catalog.getSession(sessionId);
            expect(rowAfterClient?.state).toBe("idle");
            const statsAfterClient = await duroxideClient.getOrchestrationStats(orchId);
            expect(Number(statsAfterClient?.queuePendingCount ?? 0)).toBe(0);

            // Boundary 3: PilotSwarmManagementClient wake/control entrypoints
            const expectedRetired = {
                code: ORCHESTRATION_VERSION_RETIRED_CODE,
                statusCode: 409,
                version: "1.0.64",
                archiveBranch: DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
                buildGuide: DURABLE_SESSION_LEGACY_BUILD_DOC,
            };
            await expect(mgmt.sendMessage(sessionId, "mgmt hello")).rejects.toMatchObject(expectedRetired);
            await expect(mgmt.sendAnswer(sessionId, "mgmt answer")).rejects.toMatchObject(expectedRetired);
            await expect(mgmt.stopSessionTurn(sessionId)).rejects.toMatchObject(expectedRetired);
            await expect(
                mgmt.steerSessionTurn(sessionId, { text: "mgmt steer", requestId: randomUUID() }),
            ).rejects.toMatchObject(expectedRetired);
            await expect(mgmt.regenerateSession(sessionId)).rejects.toMatchObject(expectedRetired);

            const rowAfterMgmt = await catalog.getSession(sessionId);
            expect(rowAfterMgmt?.state).toBe("idle");
            const statsAfterMgmt = await duroxideClient.getOrchestrationStats(orchId);
            expect(Number(statsAfterMgmt?.queuePendingCount ?? 0)).toBe(0);

            // Boundary 3 (Web API): POST /api/v1/management/sessions/:id/messages -> HTTP 409
            restoreEnv = portalEnv(env);
            const { startServer } = await import("pilotswarm/web");
            server = await startServer({ port: 0 });
            const apiUrl = `http://127.0.0.1:${server.address().port}`;
            const alice = persona(apiUrl, "alice");
            expect((await alice("GET", "/me/profile")).status).toBe(200);

            const httpRes = await alice("POST", `/sessions/${sessionId}/messages`, {
                prompt: "web api hello",
            });
            expect(httpRes.status).toBe(409);
            expect(httpRes.body).toMatchObject({
                ok: false,
                error: {
                    code: ORCHESTRATION_VERSION_RETIRED_CODE,
                    details: {
                        version: "1.0.64",
                        archiveBranch: DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
                        archiveUrl: DURABLE_SESSION_LEGACY_ARCHIVE_URL,
                        buildGuide: DURABLE_SESSION_LEGACY_BUILD_DOC,
                    },
                },
            });
            expect(httpRes.body.error.message).toContain(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
            expect(httpRes.body.error.message).toContain(DURABLE_SESSION_LEGACY_BUILD_DOC);

            // Cleanup remains allowed: deleteSession removes the retired session cleanly.
            await mgmt.deleteSession(sessionId, "Retiring obsolete session");
            expect(await catalog.getSession(sessionId)).toBeNull();
        } finally {
            await server?.close?.();
            restoreEnv?.();
            await mgmt?.stop?.();
            await client?.stop?.();
            await catalog?.close?.();
            await model.close();
        }
    });

    it("fails retired worker sentinel wakes (1.0.47, 1.0.64, 1.0.81) in 1 turn with 0 retries and omits them from worker capabilities", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const model = await startScriptedModel({ respond: () => ({ content: "unused" }) });
        let catalog;
        let client;
        let mgmt;
        let worker;
        try {
            const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
            await ensureSchemasReady(env, modelProvidersPath);
            catalog = await createCatalog(env);

            client = new PilotSwarmClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
            });
            await client.start();

            mgmt = new PilotSwarmManagementClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                modelProvidersPath,
            });
            await mgmt.start();

            const duroxideClient = client._getDuroxideClient();
            const retiredVersions = ["1.0.47", "1.0.64", "1.0.81"];
            const seeded = [];
            for (const version of retiredVersions) {
                // 1.0.64 simulates a parked retired session; 1.0.81 simulates a
                // realistic pre-upgrade history with a completed activity + a
                // cancelled dequeue-vs-timer race breadcrumb (I1); 1.0.47 tests
                // a freshly queued retired start.
                const materializeRunning = version === "1.0.64";
                const realisticHistory = version === "1.0.81";
                const entry = await seedRetiredSession({
                    env,
                    catalog,
                    duroxideClient,
                    version,
                    model: FIXTURE_QUALIFIED_MODEL,
                    materializeRunning,
                    realisticHistory,
                });
                if (materializeRunning || realisticHistory) {
                    await duroxideClient.enqueueEvent(
                        entry.orchId,
                        "messages",
                        JSON.stringify({ prompt: `background wake on retired ${version}` }),
                    );
                }
                seeded.push({ version, realisticHistory, ...entry });
            }

            // Start the real worker with active 1.0.82..1.0.86 handlers + 1.0.26..1.0.81 sentinels.
            worker = new PilotSwarmWorker({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
                sessionStateDir: env.sessionStateDir,
                workerNodeId: "retired-sentinel-worker",
                disableManagementAgents: true,
                logLevel: "error",
                modelProvidersPath,
            });
            await worker.start();

            // Worker capabilities must advertise only active supported versions.
            const registrarInfo = worker._buildRegistrarInfo();
            expect(registrarInfo.orchestrationVersions).toEqual([
                "1.0.82",
                "1.0.83",
                "1.0.84",
                "1.0.85",
                "1.0.86",
                "1.0.87",
                "1.0.88",
                "1.0.89",
                "1.0.90",
                "1.0.91",
            ]);

            for (const { version, realisticHistory, sessionId, orchId } of seeded) {
                const result = await duroxideClient.waitForOrchestration(orchId, 30_000);
                expect(result?.status, `${version} sentinel status`).toBe("Failed");

                const executions = await duroxideClient.listExecutions(orchId);
                expect(executions, `${version} single execution`).toHaveLength(1);

                if (!realisticHistory) {
                    const errorText = String(result?.error ?? "");
                    expect(errorText, `${version} names version`).toContain(`retired orchestration version ${version}`);
                    expect(errorText, `${version} names archive branch`).toContain(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
                    expect(errorText, `${version} names build doc`).toContain(DURABLE_SESSION_LEGACY_BUILD_DOC);

                    const history = await duroxideClient.readExecutionHistory(orchId, executions[0]);
                    const scheduledActivities = history.filter((e) => e.kind === "ActivityScheduled");
                    const scheduledTimers = history.filter((e) => e.kind === "TimerCreated");
                    expect(scheduledActivities, `${version} zero activities`).toHaveLength(0);
                    expect(scheduledTimers, `${version} zero retry timers`).toHaveLength(0);
                }

                // I1: Regardless of whether Duroxide rewrites a cancelled-race replay
                // error, the worker sentinel persists the actionable retired error
                // durably to CMS (state="error", lastError, session.error event).
                await expect.poll(async () => {
                    const row = await catalog.getSession(sessionId);
                    return row?.state === "error" && String(row?.lastError ?? "").includes(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
                }, { timeout: 10_000 }).toBe(true);
                const cmsRow = await catalog.getSession(sessionId);
                expect(cmsRow?.lastError).toContain(`retired orchestration version ${version}`);
                expect(cmsRow?.lastError).toContain(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
                expect(cmsRow?.lastError).toContain(DURABLE_SESSION_LEGACY_BUILD_DOC);

                await expect.poll(async () => {
                    const evs = await catalog.getSessionEvents(sessionId);
                    return evs.some((e) => e.eventType === "session.error" && e.data?.code === ORCHESTRATION_VERSION_RETIRED_CODE);
                }, { timeout: 10_000 }).toBe(true);

                // Even after the sentinel fails the instance, client and management
                // sends still report ORCHESTRATION_VERSION_RETIRED (not generic terminal).
                const resumed = await client.resumeSession(sessionId);
                await expect(resumed.send("after sentinel fail")).rejects.toMatchObject({
                    code: ORCHESTRATION_VERSION_RETIRED_CODE,
                    statusCode: 409,
                    version,
                });
                await expect(mgmt.sendMessage(sessionId, "after sentinel fail")).rejects.toMatchObject({
                    code: ORCHESTRATION_VERSION_RETIRED_CODE,
                    statusCode: 409,
                    version,
                });
            }

            // I4: Worker cross-session activities (sendToSession / sendCommandToSession /
            // notifyParent) fail fast with ORCHESTRATION_VERSION_RETIRED on a retired target.
            const { registerActivities } = await import("../../src/session-proxy.ts");
            const handlers = {};
            registerActivities(
                { registerActivity: (name, fn) => { handlers[name] = fn; } },
                worker.sessionManager,
                worker.sessionStore,
                undefined,
                catalog,
                worker._provider,
                env.store,
                env.cmsSchema,
                {
                    duroxideSchema: env.duroxideSchema,
                    factsSchema: env.factsSchema,
                    modelProvidersPath,
                },
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                "retired-cross-session-test",
            );
            const retiredTarget = seeded[0];
            const stubActCtx = { traceInfo: () => {}, instanceId: "session-caller" };
            await expect(
                handlers.sendToSession(stubActCtx, { sessionId: retiredTarget.sessionId, message: "hello from peer" }),
            ).rejects.toMatchObject({ code: ORCHESTRATION_VERSION_RETIRED_CODE, statusCode: 409, version: retiredTarget.version });
            await expect(
                handlers.sendCommandToSession(stubActCtx, { sessionId: retiredTarget.sessionId, command: { type: "cmd", cmd: "get_info", id: "c1" } }),
            ).rejects.toMatchObject({ code: ORCHESTRATION_VERSION_RETIRED_CODE, statusCode: 409, version: retiredTarget.version });
            await expect(
                handlers.notifyParent(stubActCtx, {
                    parentOrchId: retiredTarget.orchId,
                    childOrchId: "session-child-1",
                    childSessionId: "child-1",
                    update: { type: "completed" },
                }),
            ).rejects.toMatchObject({ code: ORCHESTRATION_VERSION_RETIRED_CODE, statusCode: 409, version: retiredTarget.version });

            // N1: orchestration-level sendCommandToSession with cmd="delete"
            // routes retired targets to deleteSession so cleanup still works.
            await handlers.sendCommandToSession(stubActCtx, {
                sessionId: retiredTarget.sessionId,
                command: { type: "cmd", cmd: "delete", id: "del-retired-1", args: { reason: "cleanup" } },
            });
            expect(await catalog.getSession(retiredTarget.sessionId)).toBeNull();

            // N3: getSession read-time failed-status sync preserves an existing
            // retired lastError instead of overwriting it with stale customStatus.error.
            const targetN3 = seeded[1];
            const originalGetStatus = mgmt._duroxideClient.getStatus.bind(mgmt._duroxideClient);
            mgmt._duroxideClient.getStatus = async (id) => {
                if (id === targetN3.orchId) {
                    return {
                        status: "Failed",
                        customStatus: JSON.stringify({ status: "error", error: "older stale customStatus error" }),
                    };
                }
                return originalGetStatus(id);
            };
            try {
                const viewN3 = await mgmt.getSession(targetN3.sessionId);
                expect(viewN3?.error).toContain(`retired orchestration version ${targetN3.version}`);
                expect(viewN3?.error).toContain(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
                const rowAfterSync = await catalog.getSession(targetN3.sessionId);
                expect(rowAfterSync?.lastError).toContain(`retired orchestration version ${targetN3.version}`);
                expect(rowAfterSync?.lastError).not.toContain("older stale customStatus error");
            } finally {
                mgmt._duroxideClient.getStatus = originalGetStatus;
            }

            // N4: sentinel observer skips writing state="error" / session.error onto
            // a row that was already soft-deleted before the sentinel ran.
            const deletedSessionId = randomUUID();
            const deletedOrchId = `session-${deletedSessionId}`;
            await catalog.createSession(deletedSessionId, { model: FIXTURE_QUALIFIED_MODEL, owner: ALICE, ...rootBinding() });
            await catalog.updateSession(deletedSessionId, { orchestrationId: deletedOrchId, state: "idle" });
            await catalog.softDeleteSession(deletedSessionId);
            await duroxideClient.startOrchestrationVersioned(
                deletedOrchId,
                DURABLE_SESSION_ORCHESTRATION_NAME,
                {
                    sessionId: deletedSessionId,
                    config: { model: FIXTURE_QUALIFIED_MODEL },
                    sourceOrchestrationVersion: "1.0.64",
                    iteration: 1,
                    blobEnabled: false,
                },
                "1.0.64",
            );
            const deletedOutcome = await duroxideClient.waitForOrchestration(deletedOrchId, 30_000);
            expect(deletedOutcome?.status).toBe("Failed");
            await new Promise((resolve) => setTimeout(resolve, 400));
            expect(await catalog.getSession(deletedSessionId)).toBeNull();
            const deletedEvents = await catalog.getSessionEvents(deletedSessionId);
            expect(deletedEvents.filter((e) => e.eventType === "session.error")).toHaveLength(0);
        } finally {
            await worker?.stop?.();
            await mgmt?.stop?.();
            await client?.stop?.();
            await catalog?.close?.();
            await model.close();
        }
    });
});
