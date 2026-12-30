/**
 * The repository's own skills, agents and AGENTS.md in a session whose clone is on the disk of its sandbox. Real sessions: worker,
 * portal runtime and Copilot CLI on PostgreSQL 16, with the model scripted. The provider reads `disk`, and the folder with the
 * same path on this host has an older version.
 */
import "../helpers/tools-sandbox-on.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 120_000 };
const put = (root, version) => {
    const files = {
        "AGENTS.md": `Rules of the ${version}`, "app/AGENTS.md": `App rules of the ${version}`,
        ".github/skills/deploy/SKILL.md": `---\nname: deploy\ndescription: Deploy as the ${version} says\n---\nSteps of the ${version}`,
        ".github/agents/helper.agent.md": `---\nname: helper\ndescription: Helper of the ${version}\n---\nYou help the ${version}`,
    };
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); }
};

/** `turn` answers with everything that the model was told. `inSandbox: false`: the sandbox has the same folder as this host. */
async function withStack(body, { inSandbox = true, folder = "" } = {}) {
    let told = [], failStart = false;
    const stack = await startScenarioStack(getEnv(), {
        beforeAcquire: async () => { if (failStart) throw new Error("no machine is free"); },
        respond: (request, { step, lastUserText }) => {
            told.push(JSON.stringify(request));
            return step === 0 && String(lastUserText).includes("USE THE SHELL") ? { tools: [{ name: "bash", args: { command: "echo ran", description: "Work" } }] } : { content: "Done." };
        },
    });
    try {
        const attach = stack.workspaceProvider.ensureAttached.bind(stack.workspaceProvider);
        stack.workspaceProvider.ensureAttached = async (request) => {
            const attached = await attach(request);
            return attached.ok && request.workspace.root === "git" ? { ...attached, adopt: { agents: true, skills: true, instructions: true } } : attached;
        };
        const { provider } = stack, sessionId = crypto.randomUUID(), { workspace } = await stack.createRepoClone(sessionId), s = `"${getEnv().cmsSchema}"`;
        const usual = path.join(stack.gitRoot, workspace.folder), disk = path.join(stack.gitRoot, "disk-of-the-sandbox"), asked = [];
        put(usual, "host");
        put(disk, "agent");
        fs.mkdirSync(path.join(disk, ".git"));
        const look = (act) => async (place) => {
            asked.push(place.path);
            const file = path.join(place.folder.path.replace(usual, disk), place.path);
            const info = fs.lstatSync(file, { throwIfNoEntry: false });
            return info ? act(file, info) : { problem: "not_found" };
        };
        const entry = (info) => ({ kind: info.isDirectory() ? "folder" : "file", size: info.size, modifiedAt: info.mtimeMs });
        provider.files = {
            ...(inSandbox ? { workspaceRoots: ["git"] } : {}),
            list: look((file) => ({ entries: fs.readdirSync(file).map((name) => ({ name, ...entry(fs.lstatSync(path.join(file, name))) })) })),
            stat: look((_file, info) => entry(info)),
            read: look((file, info) => ({ bytes: fs.readFileSync(file), modifiedAt: info.mtimeMs })),
        };
        await stack.portal.transport.client.createSession({
            model: FIXTURE_QUALIFIED_MODEL, owner: stack.auth.principal, sessionId, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            workspace: { schema: 1, ...workspace, ...(folder ? { folder: `${workspace.folder}/${folder}` } : {}) },
        });
        let seen = 0;
        const box = async () => (await stack.sqlPool.query(`SELECT t.* FROM ${s}.tools_sandboxes t JOIN ${s}.session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1`, [sessionId])).rows[0];
        await body({
            stack, provider, usual, disk, asked, box,
            turn: async (prompt = "Hello") => {
                told = [];
                await stack.call("sendMessage", { sessionId, prompt });
                const turn = await stack.waitForTurn(sessionId, seen, 90_000);
                expect(turn.failed || turn.timedOut, turn.error).toBeFalsy();
                seen = turn.maxSeq;
                return told[0];
            },
            sleep: async () => {
                const { sandbox_id: sandboxId, version } = await box();
                await stack.call("stopToolsSandboxCompute", { sandboxId, version: Number(version) });
                await expect.poll(async () => (await box()).compute_state, { timeout: 20_000 }).toBe("stopped");
            },
            failStarts: () => { failStart = true; },
            skipped: async () => (await stack.call("getSessionWorkspace", { sessionId })).adopted?.skipped ?? [],
        });
    } finally { await stack.stop(); }
}
const OF_HOST = [/Rules of the host/, /Deploy as the host says/, /Helper of the host/];
const OF_AGENT = [/Rules of the agent/, /Deploy as the agent says/, /Helper of the agent/];
const has = (told, wanted, others) => {
    for (const one of wanted) expect(told).toMatch(one);
    for (const one of others) expect(told).not.toMatch(one);
};

describe("a repository's own skills, agents and AGENTS.md, when its clone is on the disk of the sandbox", () => {
    it("they are those of the agent, also after a change, and also after the sandbox slept", TIMEOUT, () => withStack(async ({ turn, sleep, box, disk }) => {
        has(await turn("USE THE SHELL"), OF_HOST, OF_AGENT);   // Nothing ran before, so the shared clone is the agent's version.
        has(await turn(), OF_AGENT, OF_HOST);
        fs.mkdirSync(path.join(disk, ".github/skills/mine"));
        fs.writeFileSync(path.join(disk, ".github/skills/mine/SKILL.md"), "---\nname: mine\ndescription: A skill that the agent just wrote\n---\nSteps");
        fs.writeFileSync(path.join(disk, "AGENTS.md"), "New rules by the agent");
        await sleep();
        has(await turn(), [/New rules by the agent/, /A skill that the agent just wrote/, OF_AGENT[1]], [...OF_HOST, OF_AGENT[0]]);
        expect((await box()).compute_state).toBe("running");
    }));

    it("a session in a folder of the clone has the rules of both places", TIMEOUT, () => withStack(async ({ turn, usual }) => {
        await turn("USE THE SHELL");
        fs.writeFileSync(path.join(usual, "app/.git"), "gitdir: ../elsewhere");   // Only on this host, the folder is a repository of its own.
        has(await turn(), [...OF_AGENT, /App rules of the agent/], [...OF_HOST, /App rules of the host/]);
    }, { folder: "app" }));

    it("the sandbox cannot start, or does not answer: the turn goes on without them, and says why", { timeout: 200_000 }, () => withStack(async ({ turn, sleep, failStarts, skipped, provider }) => {
        await turn("USE THE SHELL");
        const { read } = provider.files;
        provider.files.read = async () => { throw new Error("the disk is away"); };
        has(await turn(), [], [...OF_HOST, ...OF_AGENT]);
        const kinds = ["agent", "instruction", "skill"];
        let why = await skipped();
        expect(why.map(({ kind }) => kind).sort()).toEqual(kinds);
        for (const { reason } of why) expect(reason).toMatch(/only in the sandbox.*the disk is away/);
        provider.files.read = read;
        has(await turn(), OF_AGENT, OF_HOST);
        await sleep();
        failStarts();
        has(await turn(), [], [...OF_HOST, ...OF_AGENT]);
        why = await skipped();
        expect(why.map(({ kind }) => kind).sort()).toEqual(kinds);
        for (const { reason } of why) expect(reason).toMatch(/only in the sandbox.*could not be read/);
    }));

    it("a folder that the sandbox mounts: those of this host, as before", TIMEOUT, () => withStack(async ({ turn, asked, provider }) => {
        await turn("USE THE SHELL");
        has(await turn(), OF_HOST, OF_AGENT);
        expect(asked).toEqual([]);
        provider.listProfiles = async () => { throw new Error("the provider is away"); };
        has(await turn(), OF_HOST, OF_AGENT);
    }, { inSandbox: false }));
});
