/**
 * `set_session_workspace` with a folder that is only in the sandbox: the files of the clone are on the disk of the sandbox, and the
 * folder with the same path on this host is another one. Real sessions: worker, portal runtime and Copilot CLI on PostgreSQL 16, with
 * the model scripted. The provider and the shell of the sandbox work on `disk`.
 */
import "../helpers/tools-sandbox-on.js";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 120_000 };

/** `run` sends one message, and the agent makes these calls, one after the other. The answer is of the last one. `starts: false`: the session does not have the clone yet. */
async function withStack(body, { inSandbox = true, starts = true } = {}) {
    const calls = new Map(), answers = new Map();
    const stack = await startScenarioStack(getEnv(), { respond: (_request, { step, lastUserText, toolResults }) => {
        const name = /RUN (\w+)/.exec(String(lastUserText ?? ""))?.[1];
        if (step > 0) answers.set(name, toolResults.at(-1));
        const call = calls.get(name)?.[step];
        return call ? { tools: [call] } : { content: "done" };
    } });
    try {
        const { provider } = stack, sessionId = crypto.randomUUID(), { workspace } = await stack.createRepoClone(sessionId), schema = `"${getEnv().cmsSchema}"`;
        const usual = path.join(stack.gitRoot, workspace.folder), disk = path.join(stack.gitRoot, "disk-of-the-sandbox"), asked = [];
        fs.mkdirSync(disk);
        fs.writeFileSync(path.join(usual, "report.txt"), "old, of this host\n");
        const none = async () => ({ problem: "not_supported" });
        provider.files = {
            ...(inSandbox ? { workspaceRoots: ["git"] } : {}), list: none, read: none,
            stat: async ({ folder, path: below }) => {
                asked.push(below);
                const info = fs.lstatSync(path.join(disk + folder.path.slice(usual.length), below), { throwIfNoEntry: false });
                return !info ? { problem: "not_found" } : info.isSymbolicLink() ? { problem: "link" } : { kind: info.isDirectory() ? "folder" : "file", size: info.size, modifiedAt: info.mtimeMs };
            },
        };
        const acquire = provider.acquire.bind(provider);
        if (inSandbox && starts) provider.acquire = async (request) => {
            const handle = await acquire(request);
            return { ...handle, sandbox: Object.assign(Object.create(handle.sandbox), { invoke: async (call, signal) => {
                if (call.name !== "bash") return handle.sandbox.invoke(call, signal);
                const ran = spawnSync("bash", ["-c", call.arguments.command], { cwd: path.join(disk, request.workspace.workingDirectory.relativePath), encoding: "utf8" });
                return { callId: call.ref.callId, ref: call.ref, result: `${ran.stdout}${ran.stderr}`, exitCode: ran.status ?? 1, jobTreeState: "exited" };
            } }) };
        };
        await stack.portal.transport.client.createSession({ model: FIXTURE_QUALIFIED_MODEL, owner: stack.auth.principal, sessionId, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" },
            ...(starts ? { workspace: { schema: 1, ...workspace } } : {}) });
        let seen = 0;
        const run = async (...each) => {
            const name = `r${crypto.randomBytes(4).toString("hex")}`;
            calls.set(name, each);
            await stack.call("sendMessage", { sessionId, prompt: `RUN ${name}` });
            const turn = await stack.waitForTurn(sessionId, seen, 60_000);
            expect(turn.failed || turn.timedOut, turn.error).toBeFalsy();
            seen = turn.maxSeq;
            return String(answers.get(name));
        };
        const box = async () => (await stack.sqlPool.query(`SELECT t.* FROM ${schema}.tools_sandboxes t JOIN ${schema}.session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1`, [sessionId])).rows[0];
        await body({ stack, folder: workspace.folder, usual, disk, asked, run, sleep: async () => {
            const { sandbox_id: sandboxId, version } = await box();
            await stack.call("stopToolsSandboxCompute", { sandboxId, version: Number(version) });
            await expect.poll(async () => (await box()).compute_state, { timeout: 20_000 }).toBe("stopped");
        } });
    } finally { await stack.stop(); }
}
const bash = (command) => ({ name: "bash", args: { command, description: "Work" } });

describe("set_session_workspace with a folder that is only in the sandbox", () => {
    const to = (folder, more = {}) => ({ name: "set_session_workspace", args: { root: "git", folder, ...more } });
    const extra = (folder) => ({ name: "set_session_workspace", args: { extra: { lib: { root: "git", folder } } } });
    const git = (usual) => execFileSync("git", ["-C", usual, "status", "--porcelain", "--untracked-files=normal"], { encoding: "utf8" }).split("\n").filter((line) => line && !line.endsWith("report.txt")).join();

    it("a new folder: the next turn starts in it, the shared clone stays clean, and from there the next new folder works too", TIMEOUT, () => withStack(async ({ run, folder, usual, disk }) => {
        fs.mkdirSync(path.join(disk, "packages/new"), { recursive: true });
        await run(bash("echo ran"));
        expect(await run(to(`${folder}/packages/new`))).toMatch(/^Workspace change accepted/);
        expect(await run(bash("pwd"))).toContain(`${disk}/packages/new`);
        expect([fs.readdirSync(path.join(usual, "packages/new")), git(usual)]).toEqual([[], ""]);
        fs.mkdirSync(path.join(disk, "tools"));
        expect(await run(to(`${folder}/tools`)), "the session is in a folder of the clone now").toMatch(/^Workspace change accepted/);
        expect(await run(bash("pwd"))).toContain(`${disk}/tools`);
    }));

    it("only the sandbox says if the folder is there: a folder that is only in the shared clone is refused, and a refusal makes nothing", TIMEOUT, () => withStack(async ({ run, folder, usual, disk, stack }) => {
        await run(bash("echo ran"));
        fs.mkdirSync(path.join(usual, "deleted-by-the-agent"));
        for (const name of ["deleted-by-the-agent", "nowhere"]) expect(await run(to(`${folder}/${name}`))).toBe(`Error: WORKSPACE_FOLDER_MISSING: folder does not exist: ${usual}/${name}`);
        fs.writeFileSync(path.join(disk, "file"), "text");
        fs.symlinkSync("/etc", path.join(disk, "link"));
        for (const name of ["file", "link"]) expect(await run(to(`${folder}/${name}`))).toMatch(/^Error: WORKSPACE_FOLDER_MISSING: not a folder/);
        fs.mkdirSync(path.join(disk, "away"));
        stack.provider.files.stat = async () => { throw new Error("the provider is away"); };
        expect(await run(to(`${folder}/away`))).toBe("Error: WORKSPACE_UNAVAILABLE: the provider is away");
        for (const name of ["nowhere", "file", "link", "away"]) expect(fs.existsSync(path.join(usual, name)), name).toBe(false);
    }));

    it("a file or a link of the shared clone in its place: one sentence, and nobody follows the link", TIMEOUT, () => withStack(async ({ run, folder, usual, disk, stack }) => {
        const own = path.join(stack.gitRoot, "elsewhere");
        fs.mkdirSync(own);
        await run(bash("echo ran"));
        for (const name of ["report.txt", "linked/below"]) fs.mkdirSync(path.join(disk, name), { recursive: true });
        fs.symlinkSync(own, path.join(usual, "linked"));
        for (const name of ["report.txt", "linked/below"]) expect(await run(to(`${folder}/${name}`))).toMatch(/^Error: WORKSPACE_PATH_INVALID: .*is a folder in your sandbox, but the shared clone has a file or a link in its place/);
        expect([fs.readdirSync(own), fs.readFileSync(path.join(usual, "report.txt"), "utf8")]).toEqual([[], "old, of this host\n"]);
    }));

    it("asleep: the sandbox wakes for the look", TIMEOUT, () => withStack(async ({ run, folder, disk, sleep }) => {
        await run(bash("echo ran"));
        fs.mkdirSync(path.join(disk, "fresh"));
        await sleep();
        expect(await run(to(`${folder}/fresh`))).toMatch(/^Workspace change accepted/);
        expect(await run(bash("pwd"))).toContain(`${disk}/fresh`);
    }));

    it("an extra folder has the same rules", TIMEOUT, () => withStack(async ({ run, folder, usual, disk }) => {
        await run(bash("mkdir app"));
        await run(to(`${folder}/app`));
        expect(await run(extra(`${folder}/lib`))).toBe(`Error: WORKSPACE_FOLDER_MISSING: extra folder "lib": folder does not exist: ${usual}/lib`);
        fs.mkdirSync(path.join(disk, "lib"));
        const both = { extra: { lib: { root: "git", folder: `${folder}/lib` }, docs: { root: "git", folder: `${folder}/docs` } } };
        expect(await run({ name: "set_session_workspace", args: both })).toContain('extra folder "docs": folder does not exist');
        expect(fs.existsSync(path.join(usual, "lib")), "all or none").toBe(false);
        expect(await run(extra(`${folder}/lib`))).toContain(`Added: lib at ${usual}/lib`);
    }));

    it("a clone that an open session got as an extra folder: its new folders are found too", TIMEOUT, () => withStack(async ({ run, folder, usual, disk, stack }) => {
        fs.mkdirSync(path.join(stack.sharedRoot, "logs"));
        await run({ name: "set_session_workspace", args: { root: "shared", folder: "logs" } });
        await run(bash("echo ran"));
        expect(await run(extra(folder))).toContain(`Added: lib at ${usual}`);
        fs.mkdirSync(path.join(disk, "fresh"));
        expect(await run(bash("echo ran"), to(`${folder}/fresh`, { extra: { lib: null } }))).toMatch(/^Workspace change accepted/);
        expect([fs.readdirSync(path.join(usual, "fresh")), git(usual)]).toEqual([[], ""]);
    }, { starts: false }));

    for (const [what, options] of [["a clone that is not in the sandbox yet", { starts: false }], ["a sandbox that mounts the clone", { inSandbox: false }]]) {
        it(`${what}: this host is asked, as before`, TIMEOUT, () => withStack(async ({ run, folder, usual, asked }) => {
            await run(bash("echo ran"));
            expect(await run(to(`${folder}/fresh`))).toMatch(/^Error: WORKSPACE_FOLDER_MISSING/);
            fs.mkdirSync(path.join(usual, "fresh"));
            expect(await run(to(`${folder}/fresh`))).toMatch(/^Workspace change accepted/);
            expect(asked).toEqual([]);
        }, options));
    }
});
