/**
 * A skill with files in a session with a sandbox, with the real Copilot CLI
 * (SDK v1 and v2) and a scripted model endpoint. The sandbox is a real bash
 * with a temporary folder of its own.
 *
 * `load_skill` answers the skill's text and copies its files into the sandbox;
 * the agent then runs the skill's own script there. The folder on the Worker is
 * never shown to the agent.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXECUTOR_BUILTINS, createScriptedSandboxSessions } from "../helpers/tools-sandbox-scripted-session.mjs";

const TIMEOUT = 120_000;
const MODEL = "gpt-5.6-terra";
const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function folder(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
function skill(name, files) {
    const dir = join(folder("ps-worker-skill-"), name);
    for (const [file, content] of Object.entries({ "SKILL.md": `---\nname: ${name}\n---\nBODY OF ${name}`, ...files })) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), content);
    }
    return { name, description: `About ${name}`, prompt: `BODY OF ${name}`, dir, hasSupportingFiles: Object.keys(files).length > 0 };
}
/** Runs the commands of the shell tool in a real bash, as a sandbox does. */
function shellSandbox() {
    const temp = folder("ps-sandbox-tmp-");
    return { temp, execute: (call) => new Promise((resolve) => {
        if (call.name !== "bash") { resolve({ result: `SANDBOX_RAN:${call.name}`, exitCode: 0 }); return; }
        execFile("bash", ["-c", call.arguments.command], { env: { PATH: process.env.PATH, TMPDIR: temp } }, (error, stdout, stderr) => resolve({
            result: `${stdout}${stderr}\n<shellId: 1 completed with exit code ${error ? error.code : 0}>`, exitCode: error ? error.code : 0,
        }));
    }) };
}
const toolAnswers = (body) => body.messages.filter((message) => message.role === "tool").map((message) => String(message.content));

describe("a skill with files in a session with a sandbox", () => {
    for (const sdkVersion of ["v1", "v2"]) {
        it(`SDK ${sdkVersion}: load_skill copies the files, and the skill's own script runs in the sandbox`, { timeout: TIMEOUT }, async () => {
            const demo = skill("demo", { "scripts/hello.sh": "#!/bin/sh\ncat \"$(dirname \"$0\")/../refs/who.txt\"\n", "refs/who.txt": "hello from the skill\n" });
            const box = shellSandbox();
            const ctx = await createScriptedSandboxSessions({
                cleanups, models: [MODEL], execute: box.execute, workerDefaults: { skills: [demo] },
                next: (body, index) => {
                    if (index === 1 || index === 3) return { name: "load_skill", args: { name: "demo" } };
                    const at = /in (\S+)\. Relative paths/.exec(toolAnswers(body)[0])?.[1];
                    if (index === 2) return { name: "bash", args: { command: `sh ${at}/scripts/hello.sh`, description: "run it" } };
                    return null;
                },
            });
            const { session } = await ctx.open({ sandbox: true, model: MODEL, sdkVersion });
            expect(ctx.calls).toEqual([]);
            const result = await session.runTurn("Use the demo skill", { turnIndex: 0 });
            expect(result.type).toBe("completed");

            const [loaded, ran, again] = toolAnswers(ctx.endpoint.requests.at(-1).body);
            // The folder comes first: a long text is cut at its end.
            expect(loaded.startsWith(`(The files of this skill are in the sandbox, in ${box.temp}/pilotswarm-skills/demo-`)).toBe(true);
            expect(loaded.endsWith("\n\n[SKILL: demo]\nAbout demo\n\nBODY OF demo")).toBe(true);
            expect(ran).toContain("hello from the skill");
            expect(again).toBe(loaded);
            // Look, copy, the agent's own command, and only a look for the second load.
            expect(ctx.calls.map((call) => call.name)).toEqual(["bash", "bash", "bash", "bash"]);
            expect(readdirSync(join(box.temp, "pilotswarm-skills"))).toHaveLength(1);
            expect(JSON.stringify(ctx.endpoint.requests)).not.toContain(demo.dir);
            // The journal keeps the agent's own command, and only checksums of the commands with the files.
            const kept = [...ctx.journal._rows.values()].map((record) => record.argumentsCanonical);
            expect(kept.filter((text) => /^\{"inputSha256":"[0-9a-f]{64}"\}$/.test(text))).toHaveLength(3);
            expect(kept.filter((text) => text.includes("scripts/hello.sh"))).toHaveLength(1);
            expect(kept.join()).not.toContain(Buffer.from("hello from the skill\n").toString("base64"));
        });

        it(`SDK ${sdkVersion}: a session whose limits take the shell away copies nothing, and the agent is told`, { timeout: TIMEOUT }, async () => {
            const demo = skill("demo", { "a.txt": "a" });
            const ctx = await createScriptedSandboxSessions({
                cleanups, models: [MODEL], workerDefaults: { skills: [demo] },
                next: (body) => (toolAnswers(body).length === 0 ? { name: "load_skill", args: { name: "demo" } } : null),
            });
            // The sandbox has bash in each case.
            for (const config of [{ excludedTools: ["bash"] }, { workflowToolLimit: ["view", "load_skill"] }]) {
                const { session, toolNames } = await ctx.open({ sandbox: true, model: MODEL, sdkVersion, config });
                expect(toolNames).toContain("load_skill");
                expect(toolNames).not.toContain("bash");
                await session.runTurn("go", { turnIndex: 0 });
                const [answer] = toolAnswers(ctx.endpoint.requests.at(-1).body);
                expect(answer).toContain("you have no shell tool here");
                expect(answer).toContain("BODY OF demo");
                expect(ctx.calls).toEqual([]);
            }
        });
    }

    it("a Workflow without the shell tool, and a read-only task of a session that has it, copy nothing", { timeout: TIMEOUT }, async () => {
        const demo = skill("demo", { "a.txt": "a" });
        const box = shellSandbox();
        const ctx = await createScriptedSandboxSessions({ cleanups, models: [MODEL], execute: box.execute, workerDefaults: { nativeSubagents: "sync" }, features: { "copilot.native_tasks": true } });
        ctx.manager.authorizeWorkflowTools = async () => null;
        const copy = ({ session }, invocation) => session.config.toolsSandboxManaged.copySkillFiles(demo, { toolCallId: "call-1", turnIndex: 0, ...invocation });
        const limited = await ctx.open({ sandbox: true, model: MODEL, sdkVersion: "v2", options: { workflowTools: {
            tools: ["view", "load_skill"].map((name) => ({ name, source: "custom", description: name })), excludedTools: [], capabilities: { revision: 0, selections: [] },
        } } });
        expect(await copy(limited)).toContain("you have no shell tool here");
        const whole = await ctx.open({ sandbox: true, model: MODEL, sdkVersion: "v2" });
        expect(await copy(whole, { nativeTaskName: "swarm-explore" })).toContain("you have no shell tool here");
        expect(ctx.calls).toEqual([]);
        expect(await copy(whole)).toContain(`in ${box.temp}/pilotswarm-skills/demo-`);
        expect(await copy(whole, { nativeTaskName: "swarm-task", toolCallId: "call-2" })).toContain(`in ${box.temp}/pilotswarm-skills/demo-`);
    });

    it("a long or unusual name of the call that loads the skill: each command keeps the mark of a copy", { timeout: TIMEOUT }, async () => {
        const demo = skill("demo", { "a.txt": "a" });
        const box = shellSandbox();
        const ctx = await createScriptedSandboxSessions({ cleanups, models: [MODEL], execute: box.execute });
        const { session } = await ctx.open({ sandbox: true, model: MODEL, sdkVersion: "v2" });
        // The last ones are short enough alone, and too long with the mark.
        for (const toolCallId of ["call-1", "c".repeat(300), `${"c".repeat(299)}d`, "call|2 =", "e".repeat(186), "f".repeat(200)]) {
            expect(await session.config.toolsSandboxManaged.copySkillFiles(demo, { toolCallId, turnIndex: 0 })).toContain("/pilotswarm-skills/demo-");
        }
        const names = [...ctx.journal._rows.values()].map((record) => record.sourceCallId);
        expect(names.filter((name) => !/:skill-files:\d+$/.test(name))).toEqual([]);
        // The first load looks and copies, each other one only looks: seven commands, each with a name of its own.
        expect(new Set(names).size).toBe(7);
        expect(names.slice(0, 2)).toEqual(["call-1:skill-files:0", "call-1:skill-files:1"]);
    });

    it("a skill without files starts nothing in the sandbox", { timeout: TIMEOUT }, async () => {
        const ctx = await createScriptedSandboxSessions({
            cleanups, models: [MODEL], workerDefaults: { skills: [skill("plain", {})] },
            next: (_body, index) => (index === 1 ? { name: "load_skill", args: { name: "plain" } } : null),
        });
        const { session } = await ctx.open({ sandbox: true, model: MODEL, sdkVersion: "v1" });
        await session.runTurn("go", { turnIndex: 0 });
        expect(toolAnswers(ctx.endpoint.requests.at(-1).body)).toEqual(["[SKILL: plain]\nAbout plain\n\nBODY OF plain"]);
        expect(ctx.calls).toEqual([]);
    });

    it("without a shell, or when the copy fails, the agent gets the text and is told that the files are missing", { timeout: TIMEOUT }, async () => {
        const gone = skill("demo", {});
        rmSync(gone.dir, { recursive: true });
        for (const [demo, options, reason] of [
            [skill("demo", { "a.txt": "a" }), { tools: EXECUTOR_BUILTINS.filter((name) => !name.includes("bash")) }, "because you have no shell tool here"],
            [skill("demo", { "a.txt": "a" }), { execute: async () => ({ result: { textResultForLlm: "no space left", resultType: "failure" }, exitCode: 1 }) }, "no space left"],
            [skill("demo", { "a.txt": "a" }), { execute: async () => ({ result: "no space left", exitCode: 1 }) }, "no space left"],
            [gone, {}, "the folder of the skill cannot be read (ENOENT)"],
        ]) {
            const ctx = await createScriptedSandboxSessions({
                cleanups, models: [MODEL], workerDefaults: { skills: [demo] }, ...options,
                next: (_body, index) => (index === 1 ? { name: "load_skill", args: { name: "demo" } } : null),
            });
            const { session } = await ctx.open({ sandbox: true, model: MODEL, sdkVersion: "v1" });
            await session.runTurn("go", { turnIndex: 0 });
            const [answer] = toolAnswers(ctx.endpoint.requests.at(-1).body);
            expect(answer).toContain("BODY OF demo");
            expect(answer).toMatch(/^\(This skill has files of its own/);
            expect(answer).toContain(reason);
            expect(answer).not.toContain(demo.dir);
        }
    });

    it("a Worker session still gets the folder on the Worker, and copies nothing", { timeout: TIMEOUT }, async () => {
        const demo = skill("demo", { "a.txt": "a" });
        const ctx = await createScriptedSandboxSessions({
            cleanups, models: [MODEL], workerDefaults: { skills: [demo] },
            next: (_body, index) => (index === 1 ? { name: "load_skill", args: { name: "demo" } } : null),
        });
        const { session } = await ctx.open({ sandbox: false, model: MODEL, sdkVersion: "v1" });
        await session.runTurn("go", { turnIndex: 0 });
        expect(toolAnswers(ctx.endpoint.requests.at(-1).body)[0]).toContain(`(Skill folder: ${demo.dir}.`);
        expect(ctx.calls).toEqual([]);
    });
});
