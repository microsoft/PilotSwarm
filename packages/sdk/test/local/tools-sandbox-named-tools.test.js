/**
 * What the model of a sandboxed session reads fits the tools that it has: real worker, portal runtime and Copilot CLI on
 * PostgreSQL 16, with the model scripted. The texts that all sessions share name tools of PilotSwarm, and they tell where
 * native tasks run.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";
import { sandboxNativeTaskGuidance } from "../../src/native-subagents.ts";
import { MANAGED_KNOWN_BUILT_IN_TOOL_NAMES } from "../../src/tools-sandbox-routing.ts";

const getEnv = useSuiteEnv(import.meta.url);
const textOf = (request) => request.messages.filter(({ role }) => role === "system").map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)).join("\n");
const namesOf = (request) => request.tools.map((tool) => tool.function.name);

describe("the texts of a sandboxed session", () => {
    it("name only tools that the session has, and say where its native tasks run", { timeout: 180_000 }, async () => {
        const first = {};
        let place;
        const stack = await startScenarioStack(getEnv(), {
            respond: (request, position) => {
                if (request.tools?.length) first[place] ??= request;
                return position.step === 0 ? { tools: [{ name: "ps_list_agents", args: {} }] } : { content: `SAID:${position.toolResults.join("|")}` };
            },
        });
        try {
            for (const [name, toolsSandbox] of [["worker", { kind: "null" }], ["sandbox", { kind: "dedicated", profileId: "proc-runtime24" }]]) {
                place = name;
                const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox });
                await stack.call("sendMessage", { sessionId, prompt: "Which agents are there?" });
                const turn = await stack.waitForTurn(sessionId, 0, 60_000);
                expect(turn.failed, turn.error).not.toBe(true);
                expect(turn.content, name).toContain('"agents"');
            }
        } finally {
            await stack.stop();
        }
        const read = `${textOf(first.sandbox)}\n${JSON.stringify(first.sandbox.tools)}`;
        // The profile decides about the tools of the Copilot CLI, and another note names its file and shell tools.
        const own = namesOf(first.worker).filter((name) => !MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(name));
        const named = own.filter((name) => new RegExp(`\\b${name}\\b`).test(read));
        expect(named).toContain("ps_list_agents");
        expect(named.filter((name) => !namesOf(first.sandbox).includes(name)), "named, but not there").toEqual([]);
        expect(read).not.toContain("Missing tools");

        expect(textOf(first.worker)).toContain('task(agent_type="swarm-explore", mode="sync")');
        expect(textOf(first.worker)).toContain("Native tasks run on the immediate parent's worker");
        expect(namesOf(first.sandbox)).toContain("task");
        expect(textOf(first.sandbox)).toContain('- task(agent_type="swarm-task", mode="sync") performs bounded commands or builds.');
        expect(textOf(first.sandbox)).toContain("A native task runs in this session's sandbox");
        expect(textOf(first.sandbox)).not.toContain("swarm-explore");
        expect(textOf(first.sandbox)).not.toContain("parent's worker");
    });

    it("name the native tasks that the sandbox admits: none, and without a shell", () => {
        expect(sandboxNativeTaskGuidance(new Map())).toBeNull();
        const text = sandboxNativeTaskGuidance(new Map([["swarm-explore", new Set(["view"])], ["swarm-task", new Set(["view", "read_notes"])], ["reviewer", new Set(["view"])]]));
        expect(text).toContain('- task(agent_type="swarm-explore", mode="sync") performs bounded investigation.');
        expect(text).toContain('- task(agent_type="swarm-task", mode="sync") performs bounded work with files, without a shell, also with read_notes.');
        expect(text).toContain('- task(agent_type="reviewer", mode="sync").');
    });
});
