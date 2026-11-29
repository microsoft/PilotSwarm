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
        PORTAL_TUI_MODE: "remote",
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

async function seedRetiredSession({ env, catalog, duroxideClient, version, model, owner = ALICE, materializeRunning = false }) {
    const sessionId = randomUUID();
    const orchId = `session-${sessionId}`;
    await catalog.createSession(sessionId, { model, owner });
    await catalog.updateSession(sessionId, {
        orchestrationId: orchId,
        state: "idle",
        lastError: null,
    });
    if (materializeRunning) {
        // Simulate a real pre-upgrade session already materialized in Duroxide's
        // instances table and parked waiting on the messages queue.
        const seedProvider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        const seedRuntime = new Runtime(seedProvider, {
            dispatcherPollIntervalMs: 25,
            logLevel: "error",
        });
        seedRuntime.registerOrchestrationVersioned(
            DURABLE_SESSION_ORCHESTRATION_NAME,
            version,
            function* seedParked(ctx) {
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
                    if (info?.status === "Running" && info?.orchestrationVersion === version) break;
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

            // Boundary 2: PilotSwarmClient send / sendAndWait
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
                // 1.0.64 simulates a pre-upgrade session already materialized in
                // Duroxide and parked on dequeueEvent("messages"); 1.0.47 & 1.0.81
                // test freshly queued retired starts.
                const materializeRunning = version === "1.0.64";
                const entry = await seedRetiredSession({
                    env,
                    catalog,
                    duroxideClient,
                    version,
                    model: FIXTURE_QUALIFIED_MODEL,
                    materializeRunning,
                });
                if (materializeRunning) {
                    await duroxideClient.enqueueEvent(
                        entry.orchId,
                        "messages",
                        JSON.stringify({ prompt: "background wake on parked retired session" }),
                    );
                }
                seeded.push({ version, ...entry });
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
            ]);

            for (const { version, sessionId, orchId } of seeded) {
                const result = await duroxideClient.waitForOrchestration(orchId, 30_000);
                expect(result?.status, `${version} sentinel status`).toBe("Failed");
                const errorText = String(result?.error ?? "");
                expect(errorText, `${version} names version`).toContain(`retired orchestration version ${version}`);
                expect(errorText, `${version} names archive branch`).toContain(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH);
                expect(errorText, `${version} names build doc`).toContain(DURABLE_SESSION_LEGACY_BUILD_DOC);

                const executions = await duroxideClient.listExecutions(orchId);
                expect(executions, `${version} single execution`).toHaveLength(1);

                const history = await duroxideClient.readExecutionHistory(orchId, executions[0]);
                const scheduledActivities = history.filter((e) => e.kind === "ActivityScheduled");
                const scheduledTimers = history.filter((e) => e.kind === "TimerCreated");
                expect(scheduledActivities, `${version} zero activities`).toHaveLength(0);
                expect(scheduledTimers, `${version} zero retry timers`).toHaveLength(0);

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
        } finally {
            await worker?.stop?.();
            await mgmt?.stop?.();
            await client?.stop?.();
            await catalog?.close?.();
            await model.close();
        }
    });
});
