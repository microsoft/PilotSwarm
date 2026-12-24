/**
 * Sub-agent test: check_agents returns child status. The model is scripted: the
 * case proves the runtime's report. runtime-paths-real-model.test.js proves that
 * a real model calls check_agents and reads the report.
 *
 * Run: npx vitest run test/local/sub-agents/check-agents.test.js
 */

import { describe, it, beforeAll } from "vitest";
import { createTestEnv, preflightChecks, useSuiteEnv } from "../../helpers/local-env.js";
import { withClient } from "../../helpers/local-workers.js";
import { validateSessionAfterTurn, createCatalog, getEvents } from "../../helpers/cms-helpers.js";
import { assert, assertEqual, assertIncludes } from "../../helpers/assertions.js";
import { answersFor, useScriptedModel } from "../../helpers/scripted-suite.mjs";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const model = useScriptedModel(import.meta.url, {
    respond: answersFor({
        // The answer repeats what check_agents returned to the model.
        "Check the status of all agents": [{ tools: [{ name: "check_agents" }] }, (_body, position) => ({ content: position.toolResults.join("\n") })],
        "Spawn a sub-agent": [{ tools: [{ name: "spawn_agent", args: { task: "Say hello" } }] }, { content: "Started." }],
        "CHILD_UPDATE": [{ content: "Noted." }],
        "Say hello": [{ content: "hello" }],
    }),
});

async function testCheckAgents(env) {
    const catalog = await createCatalog(env);

    try {
        await withClient(env, async (client) => {
            const session = await client.createSession();

            // Step 1: Spawn. The child exists before the parent's turn ends, so wait for that turn too.
            console.log("  Step 1: Spawn sub-agent...");
            const started = await session.sendAndWait(
                "Spawn a sub-agent with the task: 'Say hello'",
                TIMEOUT,
            );
            assertEqual(started, "Started.", "the turn that spawns the child");

            // Poll CMS until child session appears
            const deadline = Date.now() + TIMEOUT;
            let children = [];
            while (Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 3000));
                const allSessions = await catalog.listSessions();
                children = allSessions.filter(
                    s => s.parentSessionId === session.sessionId,
                );
                if (children.length >= 1) break;
                console.log(`  [poll] children so far: ${children.length}`);
            }
            assertEqual(children.length, 1, "one child was spawned");

            // Step 2: Check agents
            console.log("  Step 2: Check agents...");
            // The child's update can start a parent turn of its own. So take the report from the model request that
            // carries the result of check_agents, and wait for the reply to that request, not for the next reply.
            await session.send("Check the status of all agents");
            const replyTo = () => model().sessionRequests()
                .find((request) => request.position.lastUserText.includes("Check the status of all agents") && request.position.step === 1)?.answer?.content;
            const replied = async () => (await getEvents(catalog, session.sessionId))
                .some((event) => event.eventType === "assistant.message" && event.data?.content === replyTo());
            while (!(replyTo() && await replied())) {
                if (Date.now() > deadline) throw new Error(`no reply with the result of check_agents: ${replyTo() ?? "check_agents returned nothing to the model"}`);
                await new Promise(r => setTimeout(r, 500));
            }
            const checkResponse = replyTo();
            console.log(`  Check response: "${checkResponse}"`);
            assertIncludes(checkResponse, children[0].sessionId, "the report names the child");
            assert(/Status: \w+/.test(checkResponse), "the report gives the child's status");

            const v = await validateSessionAfterTurn(env, session.sessionId, { minIteration: 2 });
            console.log(`  [CMS] state=${v.cmsRow.state}, iter=${v.orchStatus.customStatus?.iteration}`);
        });
    } finally {
        await catalog.close();
    }
}

describe("Sub-Agent: Check Agents", () => {
    beforeAll(async () => { await preflightChecks(); });

    it("Check Agents Returns Status", { timeout: TIMEOUT * 2 }, async () => {
        await testCheckAgents(getEnv());
    });
});
