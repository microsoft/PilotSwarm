/**
 * A session that began on the last releases goes on: with a real Worker, PostgreSQL and a scripted model. It works on its old
 * version of the session program, moves to the newest one, and keeps its conversation, its fact and its place on the Worker.
 * `orchestration-older-versions-compat.test.js` has the versions before 1.0.88.
 */
import { expect, it } from "vitest";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { PilotSwarmManagementClient } from "../helpers/local-workers.js";
import { FIXTURE_PROVIDER, withScriptedModel } from "../helpers/scripted-workers.js";
import { sessionOrchestrationVersion } from "../helpers/pinned-start.mjs";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/index.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TURN = testTime.ms(120_000);
const NEW_MODEL = "fixture-model-v2";

/** The model says which of the earlier answers it still sees. */
const respond = ({ model, messages }, { step, lastUserText: said }) => {
    if (said.includes("wait is now complete")) return { content: "AFTER THE WAIT" };
    if (said.includes("FIRST")) return [{ tools: [{ name: "store_fact", args: { key: "kept", value: { ok: true } } }] },
        { tools: [{ name: "wait", args: { seconds: 1, reason: "a short wait" } }] }][step] ?? { content: "WAITS" };
    const seen = ["AFTER THE WAIT", "SECOND ANSWER"].filter((text) => messages.some(({ role, content }) => role === "assistant" && String(content).includes(text)));
    if (said.includes("SECOND")) return { content: `SECOND ANSWER, saw ${seen.length}` };
    if (said.includes("THIRD")) return { content: `THIRD ANSWER of ${model}, saw ${seen.length}` };
    return { content: `MOVED to ${model}` };
};

it.each(["1.0.88", "1.0.89", "1.0.90"])("a session of version %s goes on, moves to the newest version and keeps its conversation", { timeout: testTime.ms(300_000) }, async (version) => {
    const env = getEnv();
    await withScriptedModel(env, { extraModels: [NEW_MODEL], client: { waitThreshold: 0 }, respond }, async ({ client, modelProvidersPath, qualifiedModel }) => {
        const catalog = await createCatalog(env);
        const mgmt = new PilotSwarmManagementClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath });
        await mgmt.start();
        try {
            client._startSessionsAt(version);
            const session = await client.createSession({ model: qualifiedModel });
            const id = session.sessionId;
            const said = async () => (await catalog.getSessionEvents(id)).filter(({ eventType }) => eventType === "assistant.message").map(({ data }) => data?.content);

            expect(await session.sendAndWait("FIRST", TURN)).toBe("AFTER THE WAIT");
            expect(await session.sendAndWait("SECOND", TURN)).toBe("SECOND ANSWER, saw 1");
            expect(await sessionOrchestrationVersion(client, id)).toBe(version);

            // A new model ends the old run of the session program, and the next run has the newest version.
            await mgmt.setSessionModel(id, `${FIXTURE_PROVIDER}:${NEW_MODEL}`);
            await expect.poll(said, { timeout: TURN }).toContain(`MOVED to ${NEW_MODEL}`);
            await expect.poll(async () => (await catalog.getSession(id)).state, { timeout: TURN }).toBe("idle");
            expect(await sessionOrchestrationVersion(client, id)).toBe(DURABLE_SESSION_LATEST_VERSION);

            await session.send("THIRD");
            await expect.poll(said, { timeout: TURN }).toContain(`THIRD ANSWER of ${NEW_MODEL}, saw 2`);
            const facts = await mgmt.readFacts({ keyPattern: "kept", scope: "session", sessionId: id }, { admin: true });
            expect(facts.facts.map(({ value }) => value)).toEqual([{ ok: true }]);
            expect(await catalog.requireSessionSandboxBinding(id)).toMatchObject({ kind: "null" });
            const duroxide = client._getDuroxideClient();
            const failed = [];
            for (const run of await duroxide.listExecutions(`session-${id}`)) {
                failed.push(...(await duroxide.readExecutionHistory(`session-${id}`, run)).filter(({ kind, data }) => /^(Orchestration|Execution)\w*Failed$/.test(String(kind)) || /nondetermin/i.test(String(data))));
            }
            expect(failed).toEqual([]);
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    });
});
