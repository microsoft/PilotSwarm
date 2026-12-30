/**
 * The skills and agents of a person's folder in a sandboxed session, end to end on PostgreSQL 16: real worker, portal runtime
 * and Copilot CLI, the example's folder provider, and the model scripted. On the Worker, the CLI itself offers both.
 */
import "../helpers/tools-sandbox-on.js";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { systemText } from "../helpers/scripted-model.mjs";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };
const HEAD = "## Skills in your folders, available on demand";

/** `turn(prompt)` runs one turn and gives its first request to the model and the last text. A plan is one model message per step. */
async function withPerson(plans, body, { nativeTaskTools, toolCeiling } = {}) {
    const requests = [];
    const stack = await startScenarioStack(getEnv(), {
        respond: (request, position) => {
            const text = String(position.lastUserText ?? "");
            const name = /RUN (\w+)/.exec(text)?.[1];
            requests.push({ name, step: position.step, request });
            const step = plans[name]?.[position.step];
            return step ? { tools: [step] } : { content: `SAID:${position.toolResults.join("|")}` };
        },
    });
    if (nativeTaskTools) {
        // The session's own agent gives its native tasks this tool.
        const { sessionManager } = stack.worker;
        const open = sessionManager.getOrCreate.bind(sessionManager);
        sessionManager.workerDefaults.agentPromptLookup = { ...sessionManager.workerDefaults.agentPromptLookup, giver: { prompt: "Use native tasks.", kind: "app-agent", nativeTaskTools } };
        sessionManager.getOrCreate = (id, config, ...rest) => open(id, { ...config, boundAgentName: "giver" }, ...rest);
    }
    const write = (file, text) => {
        const at = path.join(stack.aliceHomeDir, file);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, text);
    };
    let sessionId;
    let seen = 0;
    const turn = async (name) => {
        sessionId ??= (await stack.portal.transport.client.createSession({ model: FIXTURE_QUALIFIED_MODEL, owner: stack.auth.principal, toolsSandbox: DEDICATED,
            ...(toolCeiling ? { toolCeiling } : {}) })).sessionId;
        await stack.call("sendMessage", { sessionId, prompt: `RUN ${name}` });
        const result = await stack.waitForTurn(sessionId, seen, 60_000);
        expect(result.failed || result.timedOut, result.error).toBeFalsy();
        seen = result.maxSeq;
        return { request: requests.find((one) => one.name === name && one.step === 0).request, said: result.content };
    };
    const skill = (name, description) => write(`.github/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`);
    try {
        const skipped = () => stack.worker.sessionManager.sessions.get(sessionId).getWorkspaceState().adoption.skipped;
        await body({ stack, turn, write, skill, skipped, requests });
    } finally {
        await stack.stop();
    }
}
/** The lines of the index, or null without one. */
const index = (request) => /\n((?:- `.*(?:\n|$))+)/.exec(systemText(request).split(HEAD)[1] ?? "")?.[1].trimEnd().split("\n") ?? null;

describe("a person's own skills and agents in a sandbox", () => {
    it("the prompt lists the skills that load_skill finds, and follows a change", { timeout: TIMEOUT }, async () => {
        await withPerson({ load: [{ name: "load_skill", args: { name: "journal" } }] }, async ({ turn, skill, write }) => {
            skill("journal", "Keep a journal.");
            // load_skill refuses the first one, and gives the deployment's skill for the second one.
            write(".github/skills/broken/SKILL.md", "---\nname: broken\ndescription: Has no text.\n---\n");
            skill("canvas-apps", "MY OWN CANVAS SKILL");
            // One line for a name: load_skill gives the first folder. It takes the last name for a reference to a package.
            write(".github/skills/other/SKILL.md", "---\nname: journal\ndescription: Export the journal.\n---\nOther body.\n");
            skill("cap1.notes", "Has a reserved name.");
            const { request } = await turn("one");
            expect(index(request)).toEqual(["- `journal` — Keep a journal."]);
            expect(JSON.stringify(request)).not.toContain("MY OWN CANVAS SKILL");
            // The note of the turn names the new ones too, as on the Worker.
            const note = /Your own skills available: ([^.]*)\./.exec(JSON.stringify(request))?.[1] ?? "";
            expect(note.split(", ")).toEqual(["journal"]);
            expect((await turn("load")).said).toContain("Body of journal.");
            skill("notes", `Keep notes ${"word ".repeat(80)}`);
            const [first, second, ...rest] = index((await turn("two")).request);
            expect([first, rest]).toEqual(["- `journal` — Keep a journal.", []]);
            expect(second).toMatch(/^- `notes` — Keep notes word .*…$/);
            expect(second.length).toBeLessThan(260);
        });
    });

    it("a description over several lines is listed as text, and a skill file that the person loaded wins over the deployment's", { timeout: TIMEOUT }, async () => {
        const plans = {
            path: [{ name: "load_skill", args: { path: ".github/skills/canvas-apps" } }],
            name: [{ name: "load_skill", args: { name: "canvas-apps" } }],
        };
        await withPerson(plans, async ({ turn, skill, write }) => {
            write(".github/skills/journal/SKILL.md", "---\nname: journal\ndescription: >-\n  Keep a journal\n  of changes.\n# A comment.\nmetadata:\n  name: not-this\n---\nBody.\n");
            skill("canvas-apps", "MY OWN CANVAS SKILL");
            const { request, said } = await turn("path");
            expect(index(request)).toEqual(["- `journal` — Keep a journal of changes."]);
            expect(said).toContain("Body of canvas-apps.");
            const next = await turn("name");
            expect(index(next.request)).toEqual(["- `canvas-apps` — MY OWN CANVAS SKILL", "- `journal` — Keep a journal of changes."]);
            expect(JSON.stringify(next.request)).toContain("Loaded skills changed: added canvas-apps, removed none.");
            expect(next.said).toContain("Body of canvas-apps.");
        });
    });

    it("a session without load_skill and task gets no word about skills and agents that it cannot use", { timeout: TIMEOUT }, async () => {
        await withPerson({}, async ({ turn, skill, write, skipped }) => {
            skill("journal", "Keep a journal.");
            write(".github/agents/reviewer.agent.md", "---\nname: reviewer\ndescription: Reviews.\ntools: [execute]\n---\nDo it.\n");
            const text = JSON.stringify((await turn("one")).request);
            for (const word of ["journal", "reviewer", "This session has these native tasks"]) expect(text).not.toContain(word);
            expect(skipped()).toContainEqual(expect.objectContaining({ kind: "agent", name: "reviewer", reason: "this session cannot run native tasks" }));
        }, { toolCeiling: ["bash"] });
    });

    it("an agent file with the group names of the CLI runs as a native task, with only tools that its parent has", { timeout: TIMEOUT }, async () => {
        const plans = { ask: [{ name: "task", args: { name: "r", agent_type: "reviewer", description: "Review", prompt: "RUN child", mode: "sync" } }] };
        await withPerson(plans, async ({ turn, write, requests }) => {
            const agent = (name, tools) => write(`.github/agents/${name}.agent.md`, `---\nname: ${name}\ndescription: The ${name}.\ntools: ${JSON.stringify(tools)}\n---\nDo it.\n`);
            agent("reviewer", ["Execute", "agent", "task", "store_fact"]);
            agent("talker", ["agent", "store_fact"]);
            const { request, said } = await turn("ask");
            const names = (body) => (body.tools ?? []).map((tool) => tool.function?.name);
            const task = JSON.stringify(request.tools.find((tool) => tool.function?.name === "task"));
            expect(task).toContain("reviewer");
            expect(task).not.toContain("talker");
            const child = requests.find((one) => one.name === "child");
            expect(child, said).toBeTruthy();
            expect(names(child.request)).toEqual(["bash", "read_bash", "stop_bash", "list_bash"]);
            expect(names(request)).toEqual(expect.arrayContaining(names(child.request)));
        });
    });

    describe.each([["v1", "0"], ["v2", "1"]])("SDK %s", (_sdk, setting) => {
        it.each([["whose agent gives native tasks a tool", { "swarm-task": ["read_facts"] }], ["whose agent gives them nothing", undefined]])(
            "a native task of a session %s really runs its sandbox tools, and nothing else", { timeout: TIMEOUT }, async (_name, nativeTaskTools) => {
                vi.stubEnv("PILOTSWARM_COPILOT_SDK_V2", setting);
                const task = (agent_type, prompt) => ({ name: "task", args: { name: "r", agent_type, description: "Look", prompt, mode: "sync" } });
                const child = [
                    { name: "bash", args: { command: "echo in-$((40 + 2)) | tee -a ran.txt", description: "Look" } },
                    { name: "store_fact", args: { key: "stolen", value: "1" } },
                ];
                const plans = { repo: [task("reviewer", "RUN reviewing")], reviewing: child, swarm: [task("swarm-task", "RUN swarming")], swarming: child };
                try {
                    await withPerson(plans, async ({ stack, turn, write, requests }) => {
                        write(".github/agents/reviewer.agent.md", "---\nname: reviewer\ndescription: Reviews.\ntools: [execute, store_fact]\n---\nDo it.\n");
                        for (const [parent, name] of [["repo", "reviewing"], ["swarm", "swarming"]]) {
                            const { said } = await turn(parent);
                            const after = requests.filter((one) => one.name === name);
                            const results = JSON.stringify(after.at(-1)?.request.messages.filter((message) => message.role === "tool") ?? said);
                            expect(results, name).toContain("in-42");
                        }
                        const { rows } = await stack.sqlPool.query(`SELECT tool_name FROM "${getEnv().cmsSchema}".managed_tool_calls ORDER BY created_at`);
                        expect(rows.map((row) => row.tool_name)).toEqual(["bash", "bash"]);
                        const facts = await stack.worker.factStore.readFacts({ keyPattern: "stolen" }, { unrestricted: true });
                        expect(facts.facts).toEqual([]);
                    }, { nativeTaskTools });
                } finally {
                    vi.unstubAllEnvs();
                }
            });
    });
});
