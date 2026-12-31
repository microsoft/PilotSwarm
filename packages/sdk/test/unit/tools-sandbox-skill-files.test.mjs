/**
 * The files of a skill in a session with a sandbox (tools-sandbox-skill-files.ts):
 * reading the folder, the commands that copy it (run here with a real bash), and
 * what the agent is told.
 *
 * Run: node --test packages/sdk/test/unit/tools-sandbox-skill-files.test.mjs
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    MAX_SKILL_BYTES, MAX_SKILL_FILES, copySkillFilesToSandbox, formatSandboxSkillNote, readSkillFiles, skillCopyCommands, writeFileToSandbox,
} from "../../dist/tools-sandbox-skill-files.js";
import { CapabilityCatalog, capabilityRef } from "../../dist/capability-catalog.js";
import { ManagedSession } from "../../dist/managed-session.js";
import { SessionManager } from "../../dist/session-manager.js";

const folders = [];
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const folder = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ps-skill-files-"));
    folders.push(dir);
    return dir;
};
function skill(files) {
    const dir = folder();
    for (const [name, content] of Object.entries({ "SKILL.md": "---\nname: demo\n---\nRun it.", ...files })) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), content);
    }
    return dir;
}
/**
 * A sandbox: a real shell with a temporary folder of its own. As the shell tool does, it answers the output of a
 * command that failed too, with its exit code.
 */
function sandbox(shell = ["bash", "-c"]) {
    const temp = folder();
    const commands = [];
    const run = (command) => new Promise((resolve) => {
        commands.push(command);
        execFile(shell[0], [...shell.slice(1), command], { env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp, TMP: temp, TEMP: temp } }, (error, stdout, stderr) =>
            resolve(`${stdout}${stderr}\n<shellId: 1 completed with exit code ${error ? error.code : 0}>`));
    });
    return { temp, commands, run, root: path.join(temp, "pilotswarm-skills") };
}
let call = 0;
const copy = async (dir, box, { os = "linux", callKey = `call-${call++}` } = {}) =>
    (await copySkillFilesToSandbox({ skillName: "demo skill/1", dir, os, callKey, run: box.run })).copiedTo;
/** Every file below a folder, with its content and whether it can run. */
function tree(dir, at = "") {
    return readdirSync(path.join(dir, at)).sort().flatMap((name) => {
        const file = path.join(at, name);
        const stat = lstatSync(path.join(dir, file));
        return stat.isDirectory() ? tree(dir, file) : [[file, readFileSync(path.join(dir, file)).toString("base64"), (stat.mode & 0o100) !== 0]];
    });
}

describe("reading a skill's folder", () => {
    it("has no files when only the text and the tool list are there", () => {
        assert.deepEqual(readSkillFiles(skill({ "tools.json": "{}" })), []);
    });

    it("refuses a link, too many files and too much data", () => {
        const linked = skill({ "a.txt": "a" });
        symlinkSync("/etc/hostname", path.join(linked, "z-link"));
        assert.throws(() => readSkillFiles(linked), /z-link is not a plain file/);
        assert.throws(() => readSkillFiles(skill({ "big.bin": Buffer.alloc(MAX_SKILL_BYTES) })), /larger than 2 MB/);
        assert.throws(() => readSkillFiles(skill(Object.fromEntries(Array.from({ length: MAX_SKILL_FILES }, (_, i) => [`f${i}`, ""])))), /more than 500 files/);
    });

    it("refuses a name that the checksum tools print in another form", { skip: process.platform === "win32" && "Windows has no such file names" }, () => {
        for (const name of ["a\nb", "a\\b"]) assert.throws(() => readSkillFiles(skill({ [name]: "a" })), /is not a file name that can be copied/);
    });

    it("never names the folder on the Worker in an error", () => {
        const gone = path.join(folder(), "gone");
        assert.throws(() => readSkillFiles(gone), (error) => error.message === "the folder of the skill cannot be read (ENOENT)");
    });
});

describe("copying a skill's folder into a Linux sandbox", { skip: process.platform === "win32" ? "needs bash" : false }, () => {
    const binary = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 31 + (i >> 8)) % 256));
    const awkward = "refs/it's $(touch pwned) \"q\" -n.md";

    it("copies every file as it is, also large, binary, empty and oddly named ones, and keeps what can run", async () => {
        const dir = skill({ "scripts/run.sh": "#!/bin/sh\necho \"hello from $(dirname \"$0\")\"\n", "data.bin": binary, "empty": "", [awkward]: "text without a line end" });
        chmodSync(path.join(dir, "scripts/run.sh"), 0o755);
        const box = sandbox();
        const at = await copy(dir, box);
        assert.match(at, new RegExp(`^${box.temp}/pilotswarm-skills/demo-skill-1-[0-9a-f]{16}$`));
        for (const file of readSkillFiles(dir)) assert.ok(readFileSync(path.join(at, file.path)).equals(file.content), file.path);
        assert.notEqual(statSync(path.join(at, "scripts/run.sh")).mode & 0o111, 0);
        assert.equal(statSync(path.join(at, "data.bin")).mode & 0o111, 0);
        assert.ok((await box.run(path.join(at, "scripts/run.sh"))).includes(`hello from ${at}/scripts`));
        assert.deepEqual(readdirSync(path.dirname(at)), [path.basename(at)]);
        // Linux takes at most 128 KiB in one argument.
        for (const command of box.commands) assert.ok(Buffer.byteLength(command) < 100_000);
        assert.equal(existsSync("pwned"), false);
    });

    it("does not copy a second time, copies a changed skill to a new folder, and copies again after the sandbox lost its files", async () => {
        const dir = skill({ "a.txt": "one" });
        const box = sandbox();
        const first = await copy(dir, box);
        assert.equal(box.commands.length, 2);
        assert.equal(await copy(dir, box), first);
        assert.equal(box.commands.length, 3);
        writeFileSync(path.join(dir, "a.txt"), "two");
        const second = await copy(dir, box);
        assert.notEqual(second, first);
        assert.equal(readFileSync(path.join(first, "a.txt"), "utf8"), "one");
        rmSync(box.root, { recursive: true });
        assert.equal(await copy(dir, box), second);
        assert.equal(readFileSync(path.join(second, "a.txt"), "utf8"), "two");
    });

    it("never uses a copy that somebody changed, leaves it as it is, and uses the new copy again", async () => {
        const dir = skill({ "scripts/run.sh": "#!/bin/sh\necho ok\n", "refs/a.txt": "one" });
        chmodSync(path.join(dir, "scripts/run.sh"), 0o755);
        for (const change of [
            (at) => writeFileSync(path.join(at, "refs/a.txt"), "ONE"),
            (at) => rmSync(path.join(at, "refs/a.txt")),
            (at) => writeFileSync(path.join(at, "refs/extra.txt"), "x"),
            (at) => chmodSync(path.join(at, "scripts/run.sh"), 0o644),
            (at) => { rmSync(path.join(at, "refs/a.txt")); writeFileSync(path.join(at, "../../same"), "one"); symlinkSync("../../../same", path.join(at, "refs/a.txt")); },
            (at) => rmSync(at, { recursive: true }) ?? writeFileSync(at, "a file"),
        ]) {
            const box = sandbox();
            const first = await copy(dir, box);
            change(first);
            const changed = lstatSync(first).isDirectory() ? tree(first) : null;
            const second = await copy(dir, box);
            assert.notEqual(second, first);
            assert.deepEqual(tree(second), tree(dir));
            if (changed) assert.deepEqual(tree(first), changed);
            assert.equal(await copy(dir, box), second);
            assert.deepEqual(readdirSync(box.root).sort(), [path.basename(first), path.basename(second)].sort());
        }
    });

    it("two copies at the same time are both complete", async () => {
        const dir = skill({ "data.bin": binary });
        const box = sandbox();
        for (const at of await Promise.all([copy(dir, box), copy(dir, box), copy(dir, box)])) assert.deepEqual(tree(at), tree(dir));
        assert.deepEqual(readdirSync(box.root).filter((name) => name.startsWith(".")), []);
    });

    it("the same call always makes the same commands, and another call other ones", () => {
        const files = readSkillFiles(skill({ "data.bin": binary }));
        const commands = (callKey) => skillCopyCommands("demo", files, "linux", callKey);
        assert.deepEqual(commands("call-1"), commands("call-1"));
        assert.notDeepEqual(commands("call-1"), commands("call-2"));
    });

    it("a step that fails ends the copy, whatever the tool says about its result, and leaves nothing behind", async () => {
        const dir = skill({ "data.bin": binary });
        const steps = skillCopyCommands("demo skill/1", readSkillFiles(dir), "linux", "x").length;
        assert.ok(steps > 4);
        for (let failing = 0; failing < steps; failing++) {
            const box = sandbox();
            let step = 0;
            const run = (command) => box.run(step++ === failing ? `base64() { echo "no space left" >&2; return 1; }; sha256sum() { echo broken; }\n${command}` : command);
            // The first step only looks: a broken look finds nothing, and the copy is then made.
            if (failing === 0) { assert.deepEqual(tree(await copy(dir, { run })), tree(dir)); continue; }
            await assert.rejects(copy(dir, { run }), new RegExp(`^Error: step ${failing + 1} of ${steps} of the copy failed: `));
            assert.equal(step, failing + 1);
            assert.deepEqual(existsSync(box.root) ? readdirSync(box.root) : [], []);
        }
    });

    it("a step without its last line, a lost sandbox between two steps and a missing piece are failures", async () => {
        const dir = skill({ "data.bin": binary });
        const box = sandbox();
        await assert.rejects(copy(dir, { run: async () => "still running" }), /step 1 of \d+ of the copy failed: still running/);
        let step = 0;
        await assert.rejects(copy(dir, { run: async (command) => {
            if (step++ === 3) rmSync(box.root, { recursive: true });
            return box.run(command);
        } }), /step 4 of \d+ of the copy failed: the files of the steps before are gone/);
        step = 0;
        await assert.rejects(copy(dir, { run: async (command) => (step++ === 2 ? "PILOTSWARM_SKILL_STEP=2" : box.run(command)) }),
            /the copy failed: the copy is not equal to the skill/);
        assert.deepEqual(readdirSync(box.root), []);
    });

    it("without a shell tool it starts nothing and says so, and a skill without files needs none", async () => {
        const ask = (dir) => copySkillFilesToSandbox({ skillName: "demo", dir, os: "linux", callKey: "c", run: null });
        assert.deepEqual(await ask(skill({ "a.txt": "a" })), { noShell: true });
        assert.equal(await ask(skill({})), null);
    });
});

describe("writing one file into a Linux sandbox", { skip: process.platform === "win32" ? "needs bash" : false }, () => {
    const large = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 31 + (i >> 8)) % 256));
    const write = (box, file, content, options = {}) =>
        writeFileToSandbox({ path: file, content: Buffer.from(content), os: "linux", callKey: `call-${call++}`, run: box.run, ...options });
    const link = /only a plain file can be replaced/;

    it("writes a small, an empty and a 2 MB file, makes missing folders, and refuses a larger one", async () => {
        const box = sandbox();
        for (const [name, content] of [["a/b/small", "one\n"], ["empty", ""], ["2mb", Buffer.alloc(MAX_SKILL_BYTES, large)]]) {
            await write(box, path.join(box.temp, name), content);
            assert.ok(readFileSync(path.join(box.temp, name)).equals(Buffer.from(content)), name);
        }
        for (const command of box.commands) assert.ok(Buffer.byteLength(command) < 100_000);
        const before = box.commands.length;
        await assert.rejects(write(box, path.join(box.temp, "big"), Buffer.alloc(MAX_SKILL_BYTES + 1)), /larger than 2 MB/);
        await assert.rejects(write(box, "/tmp/x", "x", { os: "windows" }), /only be written into a Linux sandbox/);
        for (const name of ["relative", "/ends/", "/", "/a\0b"]) await assert.rejects(write(box, name, "x"), /must be a complete path/);
        assert.equal(box.commands.length, before);
        assert.deepEqual(readdirSync(box.temp).sort(), ["2mb", "a", "empty"]);
    });

    it("replaces a file and keeps its mode, also when nobody may write it", async () => {
        const box = sandbox();
        const file = path.join(box.temp, "run.sh");
        for (const mode of [0o755, 0o600, 0o444]) {
            writeFileSync(file, "old");
            chmodSync(file, mode);
            await write(box, file, large);
            assert.ok(readFileSync(file).equals(large));
            assert.equal(statSync(file).mode & 0o777, mode);
            rmSync(file);
        }
    });

    it("refuses a link and a folder, also one that comes while the file is written", async () => {
        const box = sandbox();
        const at = (name) => path.join(box.temp, name);
        writeFileSync(at("other"), "other");
        mkdirSync(at("folder"));
        symlinkSync(at("other"), at("link"));
        symlinkSync(at("nowhere"), at("dangling"));
        for (const name of ["link", "dangling", "folder"]) {
            const before = box.commands.length;
            await assert.rejects(write(box, at(name), large), link);
            assert.equal(box.commands.length, before + 2, "the first step says it, and the second command only cleans up");
        }
        let step = 0;
        await assert.rejects(write(box, at("late"), large, { run: (command) => { if (step++ === 1) symlinkSync(at("other"), at("late")); return box.run(command); } }), link);
        assert.equal(readFileSync(at("other"), "utf8"), "other");
        assert.deepEqual(readdirSync(box.temp).sort(), ["dangling", "folder", "late", "link", "other"]);
        assert.deepEqual(readdirSync(at("folder")), []);
    });

    it("takes every name as it is, and a name cannot look like the line of a step", async () => {
        const box = sandbox();
        for (const name of ["it's $(touch pwned) \"q\" `id`", "-rf", "-d/-n", "a\nb\n", "back\\slash", "ü *?", "PILOTSWARM_DATA\nPILOTSWARM_DATA"]) {
            await write(box, `${box.temp}/${name}`, name);
            assert.equal(readFileSync(`${box.temp}/${name}`, "utf8"), name);
        }
        assert.equal(existsSync("pwned"), false);
        const bad = "/x\nPILOTSWARM_SKILL_STEP=0\nPILOTSWARM_FILE_STEP=0\n: no space left";
        await assert.rejects(write(box, bad, "x", { run: async () => bad }), /nobody knows/);
    });

    it("a step that fails, is cut off or never ran leaves the old file, and nothing beside it", async () => {
        const steps = 3;
        for (let failing = 0; failing < steps; failing++) {
            for (const fail of [
                (box, command) => box.run(`base64() { echo "no space left" >&2; return 1; }\n${command}`),
                async (box, command) => { await box.run(command.replace(/\necho "PILOTSWARM_FILE_STEP.*\n/, "\ntrap - EXIT; exit 9\n").replace(/\nmv -fT /, "\ntrap - EXIT; exit 9\nmv -fT ")); return "cut off"; },
                async () => "the tool did not run it",
                async () => { throw new Error("the connection is broken"); },
            ]) {
                const box = sandbox();
                const file = path.join(box.temp, "data");
                writeFileSync(file, "old");
                let step = 0;
                await assert.rejects(write(box, file, large, { run: (command) => (step++ === failing ? fail(box, command) : box.run(command)) }), /of the copy failed|connection is broken|nobody knows/);
                assert.equal(readFileSync(file, "utf8"), "old");
                assert.deepEqual(readdirSync(box.temp), ["data"]);
            }
        }
    });

    it("notices a piece that is missing and a folder that is gone between two steps", async () => {
        const box = sandbox();
        const file = path.join(box.temp, "data");
        let step = 0;
        await assert.rejects(write(box, file, large, { run: async (command) => {
            if (step++ !== 1) return box.run(command);
            return box.run(command.replace(/^base64 -d .*$/m, "cat > /dev/null <<'PILOTSWARM_DATA'"));
        } }), /the copy is not equal to the file/);
        step = 0;
        await assert.rejects(write(box, file, large, { run: async (command) => {
            if (step++ === 1) for (const name of readdirSync(box.temp)) rmSync(path.join(box.temp, name), { recursive: true });
            return box.run(command);
        } }), /the files of the steps before are gone/);
        assert.deepEqual(readdirSync(box.temp), []);
    });

    it("the same call always makes the same commands, and another call other ones", async () => {
        const box = sandbox();
        const commands = async (callKey) => {
            const from = box.commands.length;
            await write(box, path.join(box.temp, "data"), large, { callKey });
            return box.commands.slice(from);
        };
        const first = await commands("call-1");
        assert.equal(first.length, 3);
        assert.deepEqual(await commands("call-1"), first);
        assert.notDeepEqual(await commands("call-2"), first);
    });

    it("a lost answer of the last step: written when the content is there, else nobody knows", async () => {
        const box = sandbox();
        const file = path.join(box.temp, "data");
        let step = 0;
        await write(box, file, large, { run: async (command) => { const said = await box.run(command); return step++ === 2 ? "the answer is lost" : said; } });
        assert.ok(readFileSync(file).equals(large));
        const unknown = (error) => /nobody knows if the file was written/.test(error.message) && !/fail/.test(error.message);
        await assert.rejects(write(box, file, "other", { run: async () => { throw new Error("the connection is broken"); } }), unknown);
        step = 0;
        await assert.rejects(write(box, file, "third", { run: async (command) => (step++ === 0 ? "no answer" : box.run(command)) }), unknown);
        assert.deepEqual(readdirSync(box.temp), ["data"]);
    });

    it("the folder of the target sees only the last command, and a new file gets the usual mode", async () => {
        const box = sandbox();
        const dir = path.join(box.temp, "deep/er");
        let step = 0;
        await write(box, path.join(dir, "data"), large, { run: async (command) => { if (step++ > 0) assert.equal(existsSync(dir), false); return box.run(command); } });
        assert.deepEqual(readdirSync(dir), ["data"]);
        assert.equal(statSync(path.join(dir, "data")).mode & 0o777, 0o666 & ~process.umask());
    });

    it("never uses or removes a folder that somebody else made, and goes on after a cut with its own", async () => {
        const box = sandbox();
        const file = path.join(box.temp, "data");
        let step = 0;
        await assert.rejects(write(box, file, large, { callKey: "same", run: (command) => { if (step++ > 0) return "cut off"; return box.run(command); } }));
        const [part] = readdirSync(box.temp);
        assert.match(part, /^\.pilotswarm-file-/);
        await write(box, file, large, { callKey: "same" });
        assert.deepEqual(readdirSync(box.temp), ["data"]);
        const at = path.join(box.temp, part), aim = path.join(box.temp, "aim");
        for (const make of [() => mkdirSync(at), () => { mkdirSync(aim); symlinkSync(aim, at); }]) {
            make();
            writeFileSync(path.join(at, "theirs"), "x");
            await assert.rejects(write(box, file, "new", { callKey: "same" }), /something else has the name/);
            assert.equal(readFileSync(path.join(at, "theirs"), "utf8"), "x");
            rmSync(at, { recursive: true });
        }
        assert.ok(readFileSync(file).equals(large));
    });
});

describe("the commands for a Windows sandbox", () => {
    const content = Buffer.from(Array.from({ length: 50_000 }, (_, i) => (i * 7) % 256));

    it("stay under the length of a Windows command line, and hold every byte in order", () => {
        const files = [{ path: "empty", content: Buffer.alloc(0), executable: true }, { path: "scripts/it's.ps1", content, executable: false }];
        const commands = skillCopyCommands("demo", files, "windows", "call-1");
        for (const command of commands) assert.ok(command.length < 32_000);
        const written = { "scripts/it''s.ps1": [], empty: [] };
        for (const [, name, data] of commands.join("\n").matchAll(/Combine\(\$part, '(.+?)'\); .*?FromBase64String\('(.*?)'\)/g)) written[name].push(Buffer.from(data, "base64"));
        assert.equal(Buffer.concat(written["scripts/it''s.ps1"]).equals(content), true);
        assert.equal(Buffer.concat(written.empty).length, 0);
    });

    // PowerShell runs on Linux too: the same commands, with "/" between the folders.
    const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "1"]).status === 0;
    it("copy, compare and use a copy again in a real PowerShell", { skip: pwsh ? false : "needs pwsh" }, async () => {
        const dir = skill({ "scripts/it's.ps1": content.subarray(0, 20_000), "empty": "", "B.txt": "b", "a-ü.txt": "a" });
        const box = sandbox(["pwsh", "-NoProfile", "-Command"]);
        const go = (options) => copy(dir, box, { os: "windows", ...options });
        const first = await go();
        assert.deepEqual(tree(first), tree(dir));
        const made = box.commands.length;
        assert.equal(await go(), first);
        assert.equal(box.commands.length, made + 1);
        writeFileSync(path.join(first, "B.txt"), "changed");
        const second = await go();
        assert.notEqual(second, first);
        assert.deepEqual(tree(second), tree(dir));
        assert.equal(readFileSync(path.join(first, "B.txt"), "utf8"), "changed");
        assert.equal(await go(), second);
        rmSync(box.root, { recursive: true });
        let step = 0;
        const broken = { run: (command) => box.run(step++ === 2 ? command.replace("FromBase64String('", "FromBase64String('?") : command) };
        await assert.rejects(copy(dir, broken, { os: "windows" }), /step 3 of \d+ of the copy failed/);
        assert.deepEqual(readdirSync(box.root), []);
    });
});

describe("what the agent is told", () => {
    it("names the folder, or says that the files are missing and why", () => {
        assert.match(formatSandboxSkillNote({ copiedTo: "/tmp/x" }), /in \/tmp\/x\. .*goes away when the sandbox stops; then call load_skill again/);
        assert.ok((formatSandboxSkillNote({ inWorkspace: "/w/.github/skills/x" })).includes("Skill folder: /w/.github/skills/x."));
        assert.match(formatSandboxSkillNote({ problem: "no space" }), /not in the sandbox: no space\. Do not guess/);
        assert.match(formatSandboxSkillNote({ noShell: true }), /you have no shell tool here.* Do not guess/);
    });
});

describe("load_skill in a session with a sandbox", () => {
    const WORKER_DIR = "/worker/skills/deploy-check";
    function loadSkill({ copySkillFiles, skills = {} }) {
        const catalog = new CapabilityCatalog(() => [{
            id: "static:deploy", name: "deploy", source: "static", revision: "r1", scope: "shared", tools: new Map(), mcpServers: {},
            artifacts: [{ kind: "skill", name: "deploy-check", description: "Checks", body: "BODY", dir: WORKER_DIR }],
        }]);
        const copilot = { sessionId: "s", rpc: { tasks: { list: async () => ({ tasks: [] }) } } };
        const session = new ManagedSession("s", copilot, {
            model: "test:model", canReadWorkerDisk: false, isManagedToolsSandbox: true, toolsSandboxManaged: { copySkillFiles },
            capabilityServices: { load: async (ref, kind) => catalog.load(null, "s", ref, kind) },
        });
        session.setSkillCatalog([{ name: "deploy-check", description: "Checks", prompt: "BODY", dir: WORKER_DIR }]);
        session.setLoadedSkillCatalog(skills.loaded ?? []);
        session.setAdoptedSkillCatalog(skills.adopted ?? []);
        const tool = session.buildToolHandlers({ pendingActions: [], queuedActions: [], session: copilot, waitThreshold: 30 }, { turnIndex: 4 })
            .find((candidate) => candidate.name === "load_skill");
        return (name) => tool.handler({ name }, { toolCallId: "call-1" });
    }
    const byRef = capabilityRef("static:deploy", "r1", "skill", "skill:0:deploy-check");

    it("asks for a copy, by name and by reference, and never shows the folder on the Worker", async () => {
        const asked = [];
        const load = loadSkill({ copySkillFiles: async (skillToCopy, invocation) => { asked.push([skillToCopy, invocation.toolCallId, invocation.turnIndex]); return "(NOTE)"; } });
        assert.equal(await load("deploy-check"), "(NOTE)\n\n[SKILL: deploy-check]\nChecks\n\nBODY");
        const text = await load(byRef);
        // First in both answers: a long text is cut at its end.
        assert.ok(text.startsWith('{"notice":"(NOTE)",'));
        const loaded = JSON.parse(text);
        assert.equal(loaded.notice, "(NOTE)");
        assert.equal("dir" in loaded, false);
        assert.deepEqual(asked, [1, 2].map(() => [{ name: "deploy-check", dir: WORKER_DIR }, "call-1", 4]));
    });

    it("adds nothing when the skill has no files", async () => {
        const load = loadSkill({ copySkillFiles: async () => null });
        assert.equal(await load("deploy-check"), "[SKILL: deploy-check]\nChecks\n\nBODY");
        assert.equal("notice" in JSON.parse(await load(byRef)), false);
    });

    it("names the folder of a skill that the sandbox has in its workspace, and copies nothing", async () => {
        const inWorkspace = (name, workspacePath) => ({ name, description: "", prompt: "BODY", workspacePath });
        const load = loadSkill({
            copySkillFiles: async () => assert.fail("no copy"),
            skills: { loaded: [inWorkspace("mine", "/ws/home/skills/mine")], adopted: [inWorkspace("repo-skill", "C:\\ws\\app\\.github\\skills\\repo-skill")] },
        });
        assert.ok((await load("mine")).startsWith("(Skill folder: /ws/home/skills/mine. Relative paths in this skill start there.)\n\n"));
        assert.ok((await load("repo-skill")).includes("(Skill folder: C:\\ws\\app\\.github\\skills\\repo-skill."));
    });
});

describe("the prompt of an agent whose own skills have files", () => {
    it("tells the agent to call load_skill first, only in a session with a sandbox and only when a skill has files", async () => {
        const manager = new SessionManager(undefined, null, {}, folder());
        const text = async (version, config, copyOfAgent) => {
            const full = { baseAgentPolicy: { version }, boundAgentName: "a", canReadWorkerDisk: false, ...config };
            manager.sessionConfigs.set("s", full);
            return manager._buildLastInstructionsSection("s", full, copyOfAgent).action("");
        };
        const withFiles = { prompt: "P /worker/x", promptWithoutSkillDirs: "P", baseV2Prompt: "P /worker/x", baseV2PromptWithoutSkillDirs: "P" };
        const said = /Call load_skill with the name of the skill before you use such a file/;
        try {
            for (const version of ["v1", "v2"]) {
                const inSandbox = await text(version, { isManagedToolsSandbox: true }, withFiles);
                assert.match(inSandbox, said);
                assert.ok(!inSandbox.includes("/worker/x"));
                assert.doesNotMatch(await text(version, { isManagedToolsSandbox: true }, { prompt: "P", baseV2Prompt: "P" }), said);
                assert.doesNotMatch(await text(version, {}, withFiles), said);
            }
        } finally { await manager.shutdown(); }
    });
});
