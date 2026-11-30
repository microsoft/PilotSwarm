/**
 * End-to-end multi-version compatibility and upgrade tests for every retained
 * older session orchestration version: 1.0.82, 1.0.83, 1.0.84, and 1.0.85.
 *
 * For each version v in [1.0.82, 1.0.83, 1.0.84, 1.0.85], this suite runs a
 * real PilotSwarmWorker + PilotSwarmClient + PilotSwarmManagementClient against
 * real PostgreSQL / HorizonDB + Duroxide + a scripted model and proves:
 *   1. Session starts pinned at v (orchestrationVersion === v).
 *   2. Turn 1 executes a custom tool call, stores a durable fact, and completes
 *      a durable wait on v with zero Nondeterminism errors.
 *   3. Turn 2 replays cleanly on v with conversation history preserved.
 *   4. A setSessionModel command triggers versionedContinueAsNew from v onto
 *      DURABLE_SESSION_LATEST_VERSION (1.0.86) and Turn 3 runs on 1.0.86 while
 *      preserving conversation history, facts, and CMS state.
 *
 * Run: npx vitest run test/local/orchestration-older-versions-compat.test.js
 */
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { PilotSwarmManagementClient, defineTool } from "../helpers/local-workers.js";
import { FIXTURE_PROVIDER, withScriptedModel } from "../helpers/scripted-workers.js";
import { sessionOrchestrationVersion } from "../helpers/pinned-start.mjs";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/index.ts";

const TIMEOUT = 300_000;
const TURN_TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);
const RETAINED_OLDER_VERSIONS = ["1.0.82", "1.0.83", "1.0.84", "1.0.85"];
const UPGRADED_MODEL_NAME = "fixture-model-v2";
const UPGRADED_QUALIFIED_MODEL = `${FIXTURE_PROVIDER}:${UPGRADED_MODEL_NAME}`;

async function waitForCondition(check, timeoutMs = 60_000, intervalMs = 250) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) return value;
        } catch (err) {
            lastError = err;
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    if (lastError) throw lastError;
    throw new Error(`Condition did not become truthy within ${timeoutMs}ms`);
}

describe("retained older orchestration versions (1.0.82..1.0.85 -> 1.0.86)", () => {
    it("replays tools, waits, and multi-turn history on each older version and upgrades cleanly to 1.0.86", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const markerCalls = [];
        const markerTool = defineTool("record_compat_marker", {
            description: "Record a version compatibility marker.",
            parameters: {
                type: "object",
                properties: {
                    version: { type: "string" },
                    phase: { type: "string" },
                },
                required: ["version", "phase"],
            },
            handler: async (args) => {
                markerCalls.push({ version: args.version, phase: args.phase });
                return `MARKER_OK:${args.version}:${args.phase}`;
            },
        });

        const respond = (body, position) => {
            const prompt = position.lastUserText || "";
            const versionMatch = prompt.match(/COMPAT_V=(1\.0\.\d+)/);
            const version = versionMatch ? versionMatch[1] : "unknown";

            // Check wait-resume FIRST because <system_context> echoes the original task text.
            if (prompt.includes("The 1 second wait is now complete") || prompt.includes("compat-wait-")) {
                const waitMatch = prompt.match(/compat-wait-(1\.0\.\d+)/);
                const waitedVersion = waitMatch ? waitMatch[1] : version;
                return { content: `TURN1_AFTER_WAIT:${waitedVersion}` };
            }

            if (prompt.includes("TURN1_COMPAT")) {
                if (position.step === 0) {
                    return {
                        tools: [
                            { name: "record_compat_marker", args: { version, phase: "turn1" } },
                            { name: "store_fact", args: { key: `compat/${version}`, value: { startedOn: version, ok: true } } },
                        ],
                    };
                }
                if (position.step === 1) {
                    return {
                        tools: [
                            { name: "wait", args: { seconds: 1, reason: `compat-wait-${version}` } },
                        ],
                    };
                }
                return { content: `TURN1_DONE:${version}` };
            }

            if (prompt.includes("TURN2_COMPAT")) {
                const sawTurn1 = body.messages.some(
                    (m) => typeof m.content === "string" && m.content.includes(`TURN1_AFTER_WAIT:${version}`),
                );
                return { content: `TURN2_DONE:${version}:history=${sawTurn1}` };
            }

            if (prompt.includes(`Continue on ${UPGRADED_QUALIFIED_MODEL}`)) {
                return { content: `MODEL_SWITCH_ACK:${body.model}` };
            }

            if (prompt.includes("TURN3_AFTER_UPGRADE")) {
                const sawPrior = body.messages.some(
                    (m) => typeof m.content === "string" && m.content.includes(`TURN2_DONE:${version}`),
                );
                return { content: `TURN3_UPGRADED:${version}:model=${body.model}:history=${sawPrior}` };
            }

            return { content: `FALLBACK:${prompt.slice(0, 40)}` };
        };

        await withScriptedModel(
            env,
            {
                tools: [markerTool],
                extraModels: [UPGRADED_MODEL_NAME],
                client: { waitThreshold: 0 },
                respond,
            },
            async ({ client, modelProvidersPath, qualifiedModel }) => {
                const catalog = await createCatalog(env);
                const mgmt = new PilotSwarmManagementClient({
                    store: env.store,
                    duroxideSchema: env.duroxideSchema,
                    cmsSchema: env.cmsSchema,
                    factsSchema: env.factsSchema,
                    modelProvidersPath,
                });
                await mgmt.start();
                try {
                    const duroxideClient = client._getDuroxideClient();

                    for (const version of RETAINED_OLDER_VERSIONS) {
                        client._startSessionsAt(version);
                        const session = await client.createSession({
                            model: qualifiedModel,
                            toolNames: ["record_compat_marker"],
                        });
                        const orchId = `session-${session.sessionId}`;

                        // Turn 1: tool call + durable fact + 1s durable wait on version v
                        const turn1 = await session.sendAndWait(
                            `TURN1_COMPAT COMPAT_V=${version}`,
                            TURN_TIMEOUT,
                        );
                        expect(turn1, `${version} turn 1 answer`).toBe(`TURN1_AFTER_WAIT:${version}`);
                        expect(
                            await sessionOrchestrationVersion(client, session.sessionId),
                            `${version} stays on ${version} during Turn 1`,
                        ).toBe(version);
                        expect(
                            markerCalls.filter((c) => c.version === version && c.phase === "turn1"),
                            `${version} tool ran once without replay duplication`,
                        ).toHaveLength(1);

                        // Turn 2: multi-turn replay on version v
                        const turn2 = await session.sendAndWait(
                            `TURN2_COMPAT COMPAT_V=${version}`,
                            TURN_TIMEOUT,
                        );
                        expect(turn2, `${version} turn 2 answer`).toBe(`TURN2_DONE:${version}:history=true`);
                        expect(
                            await sessionOrchestrationVersion(client, session.sessionId),
                            `${version} still on ${version} after Turn 2`,
                        ).toBe(version);

                        // Upgrade handoff: setSessionModel triggers versionedContinueAsNew -> 1.0.86.
                        // The new execution first runs a "Continue on <model>." turn. Wait until its
                        // reply is published, or Turn 3's sendAndWait takes that reply as its own.
                        await mgmt.setSessionModel(session.sessionId, UPGRADED_QUALIFIED_MODEL);

                        await waitForCondition(async () => {
                            const currentVersion = await sessionOrchestrationVersion(client, session.sessionId);
                            if (currentVersion !== DURABLE_SESSION_LATEST_VERSION) return false;
                            // Read the reply before the status. An idle read first could be the switch's
                            // own idle, from before the "Continue on" turn started.
                            const events = await catalog.getSessionEvents(session.sessionId);
                            if (!events.some(
                                (ev) => ev.eventType === "assistant.message"
                                    && String(ev.data?.content ?? "").includes(`MODEL_SWITCH_ACK:${UPGRADED_MODEL_NAME}`),
                            )) {
                                return false;
                            }
                            const row = await catalog.getSession(session.sessionId);
                            return row?.model === UPGRADED_QUALIFIED_MODEL
                                && row?.state === "idle"
                                && (await session.getInfo())?.status === "idle";
                        }, 90_000, 300);

                        const executions = await duroxideClient.listExecutions(orchId);
                        expect(executions.length, `${version} crossed continue-as-new boundary`).toBeGreaterThanOrEqual(2);

                        // Turn 3: runs on 1.0.86 with history, facts, and CMS state intact
                        const turn3 = await session.sendAndWait(
                            `TURN3_AFTER_UPGRADE COMPAT_V=${version}`,
                            TURN_TIMEOUT,
                        );
                        expect(turn3, `${version} turn 3 answer after upgrade`).toBe(
                            `TURN3_UPGRADED:${version}:model=${UPGRADED_MODEL_NAME}:history=true`,
                        );
                        expect(await sessionOrchestrationVersion(client, session.sessionId)).toBe(
                            DURABLE_SESSION_LATEST_VERSION,
                        );

                        // M4: explicitly verify zero Nondeterminism or failed executions across every execution.
                        for (const execId of await duroxideClient.listExecutions(orchId)) {
                            const history = await duroxideClient.readExecutionHistory(orchId, execId);
                            const failures = history.filter(
                                (event) => /^(Orchestration|Execution)\w*Failed$/.test(String(event.kind ?? ""))
                                    || /nondetermin/i.test(String(event.data ?? "")),
                            );
                            expect(failures, `${version} exec ${execId} zero failures/nondeterminism`).toEqual([]);
                        }

                        const row = await catalog.getSession(session.sessionId);
                        expect(row?.model).toBe(UPGRADED_QUALIFIED_MODEL);
                        expect(row?.state).not.toBe("error");
                        expect(row?.state).not.toBe("failed");

                        const events = await catalog.getSessionEvents(session.sessionId);
                        const nondeterminismEvents = events.filter(
                            (e) => /nondetermin/i.test(JSON.stringify(e.data ?? "")),
                        );
                        expect(nondeterminismEvents, `${version} zero CMS nondeterminism events`).toEqual([]);
                        const assistantTexts = events
                            .filter((e) => e.eventType === "assistant.message")
                            .map((e) => String(e.data?.content ?? ""));
                        expect(assistantTexts.some((t) => t.includes(`TURN1_AFTER_WAIT:${version}`))).toBe(true);
                        expect(assistantTexts.some((t) => t.includes(`TURN2_DONE:${version}`))).toBe(true);
                        expect(assistantTexts.some((t) => t.includes(`TURN3_UPGRADED:${version}`))).toBe(true);

                        const storedFacts = await mgmt.readFacts(
                            { keyPattern: `compat/${version}`, scope: "session", sessionId: session.sessionId },
                            { admin: true },
                        );
                        expect(storedFacts.facts).toHaveLength(1);
                        expect(storedFacts.facts[0].value).toEqual({ startedOn: version, ok: true });
                    }
                } finally {
                    await mgmt.stop();
                    await catalog.close();
                }
            },
        );
    });
});
