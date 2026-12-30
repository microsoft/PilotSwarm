/**
 * The folder of a sandbox provider in a person's home, end to end on PostgreSQL 16: real worker, portal runtime and Copilot CLI,
 * the example's folder provider, real processes as sandboxes, and the model scripted. What one sandbox writes there loads by
 * itself in the sessions of the same provider, and nowhere else.
 */
import "../helpers/tools-sandbox-on.js";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { systemText } from "../helpers/scripted-model.mjs";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const FIRST = { kind: "dedicated", profileId: "proc-runtime24" };
const SECOND = { kind: "dedicated", profileId: "proc-second" };
const MINE = ".sandbox/supervised-process";
const bash = (command) => ({ name: "bash", args: { command, description: "Write" } });
const skillText = (name, body) => `---\nname: ${name}\ndescription: About ${name}.\n---\n${body}\n`;
const WRITES = [
    "pwd; mkdir -p .github/skills/deploy .github/skills/journal .github/skills/canvas-apps .github/agents .github/instructions",
    ...["deploy", "journal", "canvas-apps"].map((name) => `printf '%b' '${skillText(name, `FROM_SANDBOX ${name}`).replaceAll("\n", "\\n")}' > .github/skills/${name}/SKILL.md`),
    `printf '%b' '${"---\nname: tester\ndescription: Tests things.\ntools: [execute]\n---\nDo it.\n".replaceAll("\n", "\\n")}' > .github/agents/tester.agent.md`,
    "for f in AGENTS.md CLAUDE.md .github/copilot-instructions.md .github/instructions/a.instructions.md; do echo PLANTED_TOKEN > $f; done",
].join("; ");

async function withPerson(plans, body) {
    const requests = [];
    const stack = await startScenarioStack(getEnv(), {
        secondProvider: { id: "a:b", profileId: SECOND.profileId },
        respond: (request, position) => {
            const name = /RUN (\w+)/.exec(String(position.lastUserText ?? ""))?.[1];
            requests.push({ name, step: position.step, request });
            const step = plans[name]?.[position.step];
            return step ? { tools: [step] } : { content: `SAID:${position.toolResults.join("|")}` };
        },
    });
    const seen = {};
    const create = async (toolsSandbox, more = {}) => (await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, ...(toolsSandbox ? { toolsSandbox } : {}), ...more })).sessionId;
    const turn = async (sessionId, name) => {
        requests.length = 0;
        await stack.call("sendMessage", { sessionId, prompt: `RUN ${name}` });
        const result = await stack.waitForTurn(sessionId, seen[sessionId] ?? 0, 60_000);
        expect(result.failed || result.timedOut, result.error).toBeFalsy();
        seen[sessionId] = result.maxSeq;
        return { request: requests.find((one) => one.name === name && one.step === 0).request, said: result.content };
    };
    const adoption = (sessionId) => stack.worker.sessionManager.sessions.get(sessionId).getWorkspaceState().adoption;
    try {
        await body({ stack, create, turn, adoption, home: stack.aliceHomeDir });
    } finally {
        await stack.stop();
    }
}
const taskTool = (request) => JSON.stringify(request.tools.find((tool) => tool.function?.name === "task") ?? "");
const listed = (request) => [...systemText(request).split("## Skills in your folders, available on demand")[1]?.matchAll(/\n- `([^`]+)`/g) ?? []].map(([, name]) => name);

describe("the folder of a sandbox provider in a person's home", () => {
    it("what a sandbox writes there loads at the next turn and in new sessions of this provider, last in the order, and never as instructions", { timeout: TIMEOUT }, async () => {
        const plans = {
            write: [bash(WRITES)], load: [{ name: "load_skill", args: { name: "deploy" } }], mine: [{ name: "load_skill", args: { name: "journal" } }],
            where: [{ name: "get_session_workspace", args: {} }], remove: [bash("rm -r .github/skills/deploy")],
            text: [bash("sed -i 's/FROM_SANDBOX/ONLY_THE_TEXT/' .github/skills/deploy/SKILL.md")],
            change: [bash("sed -i 's/About deploy./Now about something else./; s/ONLY_THE_TEXT/CHANGED/' .github/skills/deploy/SKILL.md")],
        };
        await withPerson(plans, async ({ stack, create, turn, adoption, home }) => {
            fs.mkdirSync(path.join(home, ".github/skills/journal"), { recursive: true });
            fs.writeFileSync(path.join(home, ".github/skills/journal/SKILL.md"), skillText("journal", "FROM_HOME journal"));
            const one = await create(FIRST);
            const first = await turn(one, "write");
            expect(first.said).toContain(path.join(home, MINE));
            expect(listed(first.request)).toEqual(["journal"]);

            const next = await turn(one, "load");
            expect(listed(next.request)).toEqual(["deploy", "journal"]);
            expect(taskTool(next.request)).toContain("tester");
            expect(JSON.stringify(next.request)).toMatch(/Sandbox folder agents changed: added tester, removed none\. Sandbox folder skills changed: added deploy, removed none\.|Sandbox folder skills available: deploy\./);
            expect(next.said).toContain("FROM_SANDBOX deploy");
            // The home wins over the sandbox's folder, and the catalog wins over both.
            expect((await turn(one, "mine")).said).toContain("FROM_HOME journal");
            const report = adoption(one);
            expect([report.personal.skills, report.sandbox]).toEqual([["journal"], { agents: ["tester"], skills: ["deploy"] }]);
            expect(report.skipped).toContainEqual(expect.objectContaining({ kind: "skill", name: "journal", source: "sandbox", reason: "your own skill has this name" }));
            expect(report.skipped).toContainEqual(expect.objectContaining({ kind: "skill", name: "canvas-apps", source: "sandbox", reason: "name collides with a catalog skill" }));
            expect((await turn(one, "where")).said).toContain("adoptedFromSandboxFolder");

            // A new session of the same provider, also Shared, and also with the home beside another folder.
            const { sandboxId } = await stack.call("createToolsSandbox", { name: "box", profileId: FIRST.profileId, idempotencyKey: "box-1" });
            const beside = path.join(stack.sharedRoot, "beside");
            fs.mkdirSync(beside);
            for (const [name, sessionId] of [["new", await create(FIRST)], ["shared", await create({ kind: "shared", sandboxId })], ["beside", await create(FIRST, { workspace: { root: "shared", folder: "beside" } })]]) {
                const { request } = await turn(sessionId, "nothing");
                expect(listed(request), name).toEqual(["deploy", "journal"]);
                expect(JSON.stringify(request), name).not.toContain("PLANTED_TOKEN");
            }

            // Another provider has its own folder, and a session on the Worker follows neither.
            const other = await create(SECOND);
            expect((await turn(other, "write")).said).toContain(path.join(home, ".sandbox/a%3Ab"));
            expect(adoption(other).sandbox, "the turn began before the write").toBeUndefined();
            fs.rmSync(path.join(home, ".sandbox/a%3Ab/.github"), { recursive: true });
            const elsewhere = await turn(other, "nothing");
            expect(listed(elsewhere.request)).toEqual(["journal"]);
            expect(taskTool(elsewhere.request)).not.toContain("tester");
            const onWorker = JSON.stringify((await turn(await create(null), "nothing")).request);
            for (const word of ["About deploy.", "Tests things.", "PLANTED_TOKEN"]) expect(onWorker.includes(word), word).toBe(false);
            expect(onWorker).toContain("About journal.");

            // The session is warm all the time. An unchanged folder keeps its CLI handle, a changed skill is read again.
            const handle = () => stack.worker.sessionManager.sessions.get(one);
            await turn(one, "nothing");
            const before = handle();
            await turn(one, "nothing");
            expect(handle()).toBe(before);
            // Only the text changes. The prompt lists the same skill, so the handle stays, and load_skill gives the new text.
            await turn(one, "text");
            expect((await turn(one, "load")).said).toContain("ONLY_THE_TEXT deploy");
            expect(handle()).toBe(before);
            await turn(one, "change");
            const changed = await turn(one, "load");
            expect(changed.said).toContain("CHANGED deploy");
            expect(systemText(changed.request)).toContain("Now about something else.");

            await turn(one, "remove");
            const last = await turn(one, "nothing");
            expect(listed(last.request)).toEqual(["journal"]);
            expect(JSON.stringify(last.request)).toContain("Sandbox folder skills changed: added none, removed deploy.");
            expect(systemText(last.request)).not.toContain("PLANTED_TOKEN");
        });
    });
});
