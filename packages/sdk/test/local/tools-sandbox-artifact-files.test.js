/**
 * `write_artifact({ fromFile })`, `read_artifact({ toFile })`, `load_skill({ path })` and `load_agent({ path })` in a session whose files are on the disk of its sandbox. Real
 * sessions: worker, portal runtime and Copilot CLI on PostgreSQL 16, with the model scripted. The provider reads `disk`, and the
 * folder with the same path on this host is another one.
 */
import "../helpers/tools-sandbox-on.js";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL } from "../helpers/scripted-workers.js";
import { startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = { timeout: 120_000 };
const DEDICATED = { kind: "dedicated", profileId: "proc-runtime24" };

/** The agent makes the calls that the message names, one after the other. `inSandbox: false`: the sandbox has the same folder as this host. */
async function withStack(body, { inSandbox = true, toolsSandbox = DEDICATED, toolCeiling, standsIn } = {}) {
    const calls = new Map(), answers = new Map();
    const stack = await startScenarioStack(getEnv(), { respond: (request, { step, lastUserText, toolResults }) => {
        const name = /RUN (\w+)/.exec(String(lastUserText ?? ""))?.[1], now = calls.get(name)?.[step];
        if (step > 0) answers.get(name)[step - 1] = toolResults[0];
        else if (answers.has(name)) answers.get(name).request = JSON.stringify(request);
        return now ? { tools: [now] } : { content: "done" };
    } });
    try {
        const { provider } = stack, sessionId = crypto.randomUUID(), { workspace } = await stack.createRepoClone(sessionId), s = `"${getEnv().cmsSchema}"`;
        const usual = path.join(stack.gitRoot, workspace.folder), disk = path.join(stack.gitRoot, "disk-of-the-sandbox"), own = path.join(stack.gitRoot, "own-disk"), asked = [], state = { act: null };
        for (const dir of [disk, own]) fs.mkdirSync(dir);
        // The session stands in a folder of the clone, and another one is beside it.
        if (standsIn) for (const root of [usual, disk]) for (const dir of ["one", "two"]) fs.mkdirSync(path.join(root, dir));
        fs.writeFileSync(path.join(usual, "report.txt"), "old, of this host\n");
        const at = (place) => path.join(place.folder.path.startsWith(usual) ? disk + place.folder.path.slice(usual.length) : place.folder.path, place.path);
        const look = (act) => async (place) => {
            asked.push(place.path);
            const info = fs.lstatSync(at(place), { throwIfNoEntry: false });
            const answer = !info ? { problem: "not_found" } : info.isSymbolicLink() ? { problem: "link" } : act(at(place), info, place);
            await state.act?.();
            return answer;
        };
        // The shell of the sandbox works on `disk` too, and answers with text, as a real one does.
        const acquire = provider.acquire.bind(provider);
        provider.acquire = async (request) => {
            const handle = await acquire(request);
            return { ...handle, sandbox: Object.assign(Object.create(handle.sandbox), { invoke: async (call, signal) => {
                if (call.name !== "bash" || !inSandbox) return handle.sandbox.invoke(call, signal);
                const ran = spawnSync("bash", ["-c", call.arguments.command.replaceAll(usual, disk)], { cwd: disk, encoding: "utf8" });
                return { callId: call.ref.callId, ref: call.ref, result: `${ran.stdout}${ran.stderr}`, exitCode: ran.status ?? 1, jobTreeState: "exited" };
            } }) };
        };
        const listProfiles = provider.listProfiles.bind(provider);
        provider.listProfiles = async () => (await listProfiles()).map((one) => ({ ...one, ownFolders: [{ name: "work", path: own }] }));
        provider.files = {
            ...(inSandbox ? { workspaceRoots: ["git"] } : {}),
            list: look(() => ({ entries: [] })), stat: look((_file, info) => ({ kind: info.isDirectory() ? "folder" : "file", size: info.size, modifiedAt: info.mtimeMs })),
            read: look((file, info, { maxBytes }) => (!info.isFile() ? { problem: "not_a_file" } : info.size > Math.min(maxBytes, 1_000_000) ? { problem: "too_large" } : { bytes: fs.readFileSync(file), modifiedAt: info.mtimeMs })),
        };
        await stack.portal.transport.client.createSession({ model: FIXTURE_QUALIFIED_MODEL, owner: stack.auth.principal, workspace: { schema: 1, ...workspace, ...(standsIn ? { folder: `${workspace.folder}/${standsIn}` } : {}) }, sessionId, ...(toolsSandbox ? { toolsSandbox } : {}), ...(toolCeiling ? { toolCeiling } : {}) });
        let seen = 0;
        const run = async (...tools) => {
            const name = `r${crypto.randomBytes(4).toString("hex")}`;
            calls.set(name, tools);
            answers.set(name, []);
            await stack.call("sendMessage", { sessionId, prompt: `RUN ${name}` });
            const turn = await stack.waitForTurn(sessionId, seen, 60_000);
            expect(turn.failed || turn.timedOut, turn.error).toBeFalsy();
            seen = turn.maxSeq;
            expect(answers.get(name).length, "each call has its answer").toBe(tools.length);
            return answers.get(name).map((one) => { try { return JSON.parse(one); } catch { return one; } });
        };
        const box = async () => (await stack.sqlPool.query(`SELECT t.* FROM ${s}.tools_sandboxes t JOIN ${s}.session_sandbox_bindings b USING (sandbox_id) WHERE b.session_id = $1`, [sessionId])).rows[0];
        const text = async (filename) => (await stack.worker.artifactStore.downloadArtifact(sessionId, filename)).body.toString();
        await body({
            stack, sessionId, folder: workspace.folder, usual, disk, own, asked, state, run, box, text, s,
            /** What the model gets at the start of a turn. */
            start: async () => { await run(); return [...answers.values()].at(-1).request; },
            save: async (file, more = {}) => (await run({ name: "write_artifact", args: { fromFile: file, ...more } }))[0],
            sleep: async () => {
                const { sandbox_id: sandboxId, version } = await box();
                await stack.call("stopToolsSandboxCompute", { sandboxId, version: Number(version) });
                await expect.poll(async () => (await box()).compute_state, { timeout: 20_000 }).toBe("stopped");
            },
        });
    } finally { await stack.stop(); }
}
const bash = (command) => ({ name: "bash", args: { command, description: "Work" } });

describe("artifacts from files that are only in the sandbox", () => {
    it("a new file, a changed file and a file of an own folder come from the sandbox, never from this host", TIMEOUT, () => withStack(async ({ run, save, text, usual, disk, own, stack, sessionId }) => {
        fs.writeFileSync(path.join(disk, "new.bin"), Buffer.from([0, 255, 1]));
        fs.writeFileSync(path.join(disk, "report.txt"), "new, of the agent\n");
        fs.writeFileSync(path.join(own, "log.txt"), "own disk\n");
        await run(bash("echo ran"));
        expect(await save(`${usual}/new.bin`)).toMatchObject({ success: true, filename: "new.bin", sizeBytes: 3, source: "file" });
        expect((await stack.worker.artifactStore.downloadArtifact(sessionId, "new.bin")).body).toEqual(Buffer.from([0, 255, 1]));
        expect(await save(`${usual}/report.txt`, { filename: "named.txt", pin: true }), "the old text of this host must not be saved without a word").toMatchObject({ success: true, filename: "named.txt", pinned: true });
        expect(await text("named.txt")).toBe("new, of the agent\n");
        expect(await save(`${own}/log.txt`)).toMatchObject({ success: true });
        expect(await text("log.txt")).toBe("own disk\n");
    }));

    it("one clear sentence for each file that cannot be saved, and the file of this host never takes its place", TIMEOUT, () => withStack(async ({ run, save, usual, disk, stack, sessionId }) => {
        await run(bash("echo ran"));
        expect(await save(`${usual}/report.txt`), "only this host has it").toMatchObject({ error: "WORKSPACE_FILES_NOT_FOUND", message: `File not found in the sandbox: ${usual}/report.txt` });
        fs.symlinkSync("/etc/hostname", path.join(disk, "link.txt"));
        expect(await save(`${usual}/link.txt`)).toMatchObject({ error: "WORKSPACE_FILES_OUTSIDE", message: expect.stringMatching(/is a link/) });
        fs.mkdirSync(path.join(disk, "folder"));
        expect(await save(`${usual}/folder`)).toMatchObject({ error: "WORKSPACE_FILES_NOT_A_FILE", message: expect.stringMatching(/tar/) });
        fs.writeFileSync(path.join(disk, "big.bin"), Buffer.alloc(1_000_001));
        expect(await save(`${usual}/big.bin`)).toMatchObject({ error: "WORKSPACE_FILES_TOO_LARGE", message: expect.stringMatching(/at most 20 MB.*some sandboxes less.*[Cc]ompress/) });
        stack.provider.files.read = async () => { throw new Error("the provider is away"); };
        expect((await save(`${usual}/report.txt`)).error).toBeTruthy();
        expect(await stack.worker.artifactStore.listArtifacts(sessionId)).toEqual([]);
    }));

    it("asleep: the sandbox wakes, the file is saved, and the agent does not see the step", TIMEOUT, () => withStack(async ({ run, save, sleep, box, text, usual, disk, stack, sessionId }) => {
        await run(bash("echo ran"));
        fs.writeFileSync(path.join(disk, "report.txt"), "kept on the disk\n");
        await sleep();
        const starts = stack.provider.observedAcquires.length;
        expect(await save(`${usual}/report.txt`)).toMatchObject({ success: true });
        expect(await text("report.txt")).toBe("kept on the disk\n");
        expect([(await box()).compute_state, stack.provider.observedAcquires.length > starts]).toEqual(["running", true]);
        const events = JSON.stringify(await stack.portal.transport.mgmt.getSessionEvents(sessionId, 0, 500));
        expect(events).not.toContain("artifact-files");
        // The first command after it still says that the sandbox was restarted.
        expect(JSON.stringify(await run(bash("echo again")))).toMatch(/again/);
    }));

    it("the session is another one after the read: nothing is saved", TIMEOUT, () => withStack(async ({ run, save, state, usual, disk, stack, sessionId, s }) => {
        await run(bash("echo ran"));
        fs.writeFileSync(path.join(disk, "report.txt"), "of the old start\n");
        state.act = async () => { state.act = null; await stack.sqlPool.query(`UPDATE ${s}.tools_sandboxes SET allocation_id = 'alloc-of-another-start' WHERE sandbox_id = (SELECT sandbox_id FROM ${s}.session_sandbox_bindings WHERE session_id = $1)`, [sessionId]); };
        expect(await save(`${usual}/report.txt`)).toMatchObject({ error: "WORKSPACE_FILES_BUSY", message: expect.stringMatching(/started again/) });
        expect(await stack.worker.artifactStore.listArtifacts(sessionId)).toEqual([]);
    }));

    it("read_artifact writes such a file with the shell of the agent, and says so when it cannot", TIMEOUT, () => withStack(async ({ run, sleep, box, usual, disk, own, stack, sessionId, s }) => {
        const store = stack.worker.artifactStore, large = crypto.randomBytes(100_000);
        const to = (filename, toFile) => ({ name: "read_artifact", args: { sessionId, filename, toFile } });
        await store.uploadArtifact(sessionId, "a.bin", large, "application/octet-stream");
        await store.uploadArtifact(sessionId, "big.bin", Buffer.alloc(2 * 1024 * 1024 + 1), "application/octet-stream");
        await run(bash("echo ran"));
        await sleep();
        expect(await run(to("a.bin", `${usual}/docs/fresh.bin`), to("a.bin", `${own}/fresh.bin`))).toEqual([`${usual}/docs/fresh.bin`, `${own}/fresh.bin`].map((file) => expect.objectContaining({ success: true, path: file, sizeBytes: 100_000 })));
        for (const root of [`${disk}/docs`, own]) expect(fs.readFileSync(path.join(root, "fresh.bin")).equals(large)).toBe(true);
        expect(fs.existsSync(path.join(usual, "docs")), "nothing on this host").toBe(false);
        expect((await box()).compute_state, "the first command woke the sandbox").toBe("running");
        const steps = (await stack.sqlPool.query(`SELECT source_call_id FROM ${s}.managed_tool_calls WHERE session_id = $1 AND source_call_id LIKE '%:skill-files:%'`, [sessionId])).rows;
        expect(steps.length, "two files of 100,000 bytes in pieces of 36 KB").toBe(6);
        expect(JSON.stringify(await stack.portal.transport.mgmt.getSessionEvents(sessionId, 0, 500)), "the person sees no step").not.toContain("skill-files");
        fs.symlinkSync(path.join(usual, "report.txt"), path.join(own, "link.txt"));
        const [link, big] = await run(to("a.bin", `${own}/link.txt`), to("big.bin", `${own}/big.bin`));
        expect(link).toMatchObject({ error: "WORKSPACE_FILES_IO", message: expect.stringMatching(/into the sandbox:.*link/) });
        expect(big).toMatchObject({ error: "WORKSPACE_FILES_TOO_LARGE", message: expect.stringMatching(/at most 2 MB.*Nothing was written/) });
        expect([fs.readFileSync(path.join(usual, "report.txt"), "utf8"), fs.readdirSync(own).sort()]).toEqual(["old, of this host\n", ["fresh.bin", "link.txt"]]);
    }));

    it("without a shell tool the sandbox wakes too: no command runs for it", TIMEOUT, () => withStack(async ({ run, save, text, usual, disk, stack, sessionId, s }) => {
        fs.writeFileSync(path.join(disk, "report.txt"), "of the agent\n");
        expect(await save(`${usual}/report.txt`)).toMatchObject({ success: true });
        expect(await text("report.txt")).toBe("of the agent\n");
        expect((await stack.sqlPool.query(`SELECT call_id FROM ${s}.managed_tool_calls WHERE session_id = $1`, [sessionId])).rows).toEqual([]);
        const to = { name: "read_artifact", args: { sessionId, filename: "report.txt", toFile: `${usual}/report.txt` } };
        expect((await run(to))[0]).toMatchObject({ error: "WORKSPACE_FILES_READ_ONLY", message: expect.stringMatching(/no shell tool.*Nothing was written/) });
        expect(fs.readFileSync(path.join(usual, "report.txt"), "utf8")).toBe("old, of this host\n");
    }, { toolCeiling: ["write_artifact", "read_artifact"] }));

    it("a folder that the session gets while it is warm can be used in the next turn, and one that it lost cannot", TIMEOUT, () => withStack(async ({ run, save, text, usual, folder }) => {
        await run(bash("echo ran"));
        fs.writeFileSync(path.join(usual, "two/plan.txt"), "of the second folder\n");
        const extra = async (two) => expect(JSON.stringify(await run({ name: "set_session_workspace", args: { extra: { two } } }))).not.toMatch(/error/i);
        expect(await save(`${usual}/two/plan.txt`)).toMatchObject({ error: "PATH_OUTSIDE_WORKDIR" });
        await extra({ root: "git", folder: `${folder}/two` });
        expect(await save(`${usual}/two/plan.txt`)).toMatchObject({ success: true });
        expect(await text("plan.txt")).toBe("of the second folder\n");
        await extra(null);
        expect(await save(`${usual}/two/plan.txt`, { filename: "again.txt" })).toMatchObject({ error: "PATH_OUTSIDE_WORKDIR" });
    }, { inSandbox: false, standsIn: "one" }));

    it("a skill and an agent by path are the agent's own version, in the same turn and in each later one", TIMEOUT, () => withStack(async ({ run, start, sleep, box, state, usual, disk, stack }) => {
        const write = (root, file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
        const skill = (words) => `---\nname: plan\ndescription: Plans ${words}.\n---\nText ${words}.\n`, agent = (words) => `---\nname: helper\ndescription: Helps ${words}.\n---\nDo it.\n`;
        for (const [root, words] of [[usual, "OLD-WORDS"], [disk, "FIRST"]]) { write(root, "skills/plan/SKILL.md", skill(words)); write(root, "helper.agent.md", agent(words)); }
        write(disk, "skills/fresh/SKILL.md", "---\nname: fresh\ndescription: Is new.\n---\nText of a new one.\n");
        const load = (name, file) => ({ name, args: { path: `${usual}/${file}` } });
        const [plan, fresh, gone] = await run(load("load_skill", "skills/plan"), load("load_skill", "skills/fresh/SKILL.md"), load("load_skill", "skills/gone"));
        expect(plan).toMatch(/^\[SKILL: plan\]\nPlans FIRST\.\n\nText FIRST\./);
        expect(fresh).toContain("Text of a new one.");
        expect(gone).toMatch(/^Error: cannot load .*no such file or folder/);
        expect((await run(load("load_agent", "helper.agent.md")))[0]).toMatch(/^Loaded agent "helper"/);
        const expectWords = (request, words) => { for (const one of [`Plans ${words}.`, `Helps ${words}.`]) expect(request).toContain(one); expect(request).not.toMatch(/OLD-WORDS/); };
        expectWords(await start(), "FIRST");
        for (const [file, text] of [["skills/plan/SKILL.md", skill("SECOND")], ["helper.agent.md", agent("SECOND")]]) write(disk, file, text);
        expectWords(await start(), "SECOND");
        for (const [file, text] of [["skills/plan/SKILL.md", skill("THIRD")], ["helper.agent.md", agent("THIRD")]]) write(disk, file, text);
        await sleep();
        const starts = stack.provider.observedAcquires.length;
        expectWords(await start(), "THIRD");
        expect([(await box()).compute_state, stack.provider.observedAcquires.length - starts], "one start for all files").toEqual(["running", 1]);
        // No answer from the sandbox: without the files, and never the version of this host.
        state.act = async () => { throw new Error("no answer"); };
        const without = await start();
        for (const word of ["OLD-WORDS", "Plans THIRD", "Helps THIRD"]) expect(without).not.toContain(word);
        const [workspace] = await run({ name: "get_session_workspace", args: {} });
        expect(JSON.stringify(workspace)).toMatch(/only in the sandbox, and could not be read there/);
    }));

    it("a saved skill in a clone that the session comes back to: the sandbox starts with the clone of now, and the skill comes from there", TIMEOUT, () => withStack(async ({ run, start, box, usual, disk, folder, stack, sessionId }) => {
        const skill = (words) => `---\nname: plan\ndescription: Plans ${words}.\n---\nText.\n`;
        for (const [root, words] of [[usual, "OLD-WORDS"], [disk, "FIRST"]]) { fs.mkdirSync(path.join(root, "plan")); fs.writeFileSync(path.join(root, "plan/SKILL.md"), skill(words)); }
        expect((await run({ name: "load_skill", args: { path: `${usual}/plan` } }))[0]).toContain("Plans FIRST.");
        const move = async (to) => stack.call("setSessionWorkspace", { sessionId, expectedRevision: (await stack.call("getSessionWorkspace", { sessionId })).revision, workspace: to });
        const hasClone = async () => (await box()).workspace_spec._pod.workspace.folders.some((one) => one.name === "work");
        expect(await hasClone()).toBe(true);
        // Without a folder of its own, the session stands in the home of the person.
        await move(null);
        await run(bash("echo ran"));
        expect(await hasClone()).toBe(false);
        await move({ root: "git", folder });
        fs.writeFileSync(path.join(disk, "plan/SKILL.md"), skill("SECOND"));
        const request = await start();
        expect(request).toContain("Plans SECOND.");
        expect(request).not.toContain("OLD-WORDS");
        expect(await hasClone(), "the start of the turn gave the sandbox this clone again").toBe(true);
    }));

    for (const [what, options] of [["a folder that the sandbox mounts", { inSandbox: false }], ["a session without a sandbox", { toolsSandbox: null }]]) {
        it(`${what}: files are read and written here, and a skill by path too, as before`, TIMEOUT, () => withStack(async ({ run, save, text, usual, asked, sessionId }) => {
            expect(await save(`${usual}/report.txt`)).toMatchObject({ success: true });
            expect(await text("report.txt")).toBe("old, of this host\n");
            expect((await run({ name: "read_artifact", args: { sessionId, filename: "report.txt", toFile: `${usual}/copy.txt` } }))[0]).toMatchObject({ success: true });
            fs.mkdirSync(path.join(usual, "plan"));
            fs.writeFileSync(path.join(usual, "plan/SKILL.md"), "---\nname: plan\ndescription: Plans.\n---\nWords.\n");
            expect((await run({ name: "load_skill", args: { path: `${usual}/plan` } }))[0]).toMatch(/^\[SKILL: plan\]\nPlans\./);
            expect([fs.readFileSync(path.join(usual, "copy.txt"), "utf8"), asked]).toEqual(["old, of this host\n", []]);
        }, options));
    }
});
