/**
 * The folder of a sandbox provider in a person's home, ".sandbox/<provider>": what is read there, what wins on a name clash,
 * and what a session on the Worker follows.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCanvasCommandLocally } from "../../dist/canvas-workspace.js";
import { ToolsSandboxProviderRegistry } from "../../dist/index.js";
import { isBelowSandboxHomeFolder } from "../../dist/tools-sandbox.js";
import { FILES_SCRIPT, WORKSPACE_FILE_ERROR_CODES, runWorkspaceFileCall } from "../../dist/workspace-files.js";
import { prepareWorkspace } from "../../dist/workspace.js";
import { checkWorkspacePath, scanSandboxHomeFolder, setWorkspaceCheckTestHook } from "../../dist/workspace-check.js";
import { resolveWorkspaceLoads } from "../../dist/workspace-loads.js";
import { adoptionNote, resolveWorkspaceAdoption, sameAdoption } from "../../dist/workspace-repo-agents.js";

const linuxOnly = process.platform !== "linux" && "sandbox folders need Linux";
const FOLDER = ".sandbox/aks";
const cleanups = [];
afterEach(() => {
    setWorkspaceCheckTestHook(null);
    for (const fn of cleanups.splice(0).reverse()) fn();
});

function newHome() {
    const rootPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-provider-folder-")));
    cleanups.push(() => fs.rmSync(rootPath, { recursive: true, force: true }));
    const home = path.join(rootPath, "users/ana");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(rootPath, ".pilotswarm-export"), "ok\n");
    return { rootPath, home };
}
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const skill = (dir, name, text = `TEXT_${name}`) => write(path.join(dir, ".github/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: about ${name}\n---\n${text}\n`);
const agent = (dir, name) => write(path.join(dir, ".github/agents", `${name}.agent.md`), `---\nname: ${name}\ndescription: about ${name}\n---\nDo ${name}.\n`);
const scan = ({ rootPath, home }, more = {}) => scanSandboxHomeFolder({ rootName: "home", rootPath, home, person: "idp:ana", folder: FOLDER, agents: true, skills: true, ...more });
const adopted = (result) => [result.agents.map((one) => path.basename(one.file, ".agent.md")), result.skills];

describe("what is read from the folder of a sandbox provider", { skip: linuxOnly }, () => {
    it("its skills and agents, never its instructions, and nothing of another provider", async () => {
        const at = newHome();
        const mine = path.join(at.home, FOLDER);
        skill(mine, "deploy"); agent(mine, "tester"); skill(path.join(at.home, ".sandbox/docker"), "other"); skill(at.home, "from-home");
        for (const file of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md", ".github/instructions/a.instructions.md"]) write(path.join(mine, file), "PLANTED\n");
        const result = await scan(at);
        assert.deepEqual([adopted(result), result.skipped], [[["tester"], ["deploy"]], []]);
        assert.match(result.skillFiles.deploy[0].content, /TEXT_deploy/);
        assert.equal(JSON.stringify(result).includes("PLANTED"), false);
        assert.deepEqual(adopted(await scan(at, { skills: false })), [["tester"], []]);
        assert.deepEqual(adopted(await scan(at, { agents: false })), [[], ["deploy"]]);
    });

    it("the folder itself is the root of the search, also when the home or a folder above it is a git repository", async () => {
        const at = newHome();
        for (const dir of [at.rootPath, at.home]) execFileSync("git", ["init", "-q", dir]);
        skill(at.home, "from-home"); skill(path.join(at.home, FOLDER), "deploy");
        assert.deepEqual(adopted(await scan(at)), [[], ["deploy"]]);
    });

    it("a missing folder is nothing, and no part of the path may be a link", async () => {
        const at = newHome();
        const empty = await scan(at);
        assert.deepEqual([adopted(empty), empty.skipped], [[[], []], []]);
        const outside = path.join(at.home, "outside");
        skill(outside, "stolen"); agent(outside, "stolen");
        const target = { ".sandbox": path.join(at.home, "holder"), "": outside };
        fs.mkdirSync(target[".sandbox"]);
        fs.symlinkSync(outside, path.join(target[".sandbox"], "aks"));
        const plant = (link, to) => {
            fs.rmSync(path.join(at.home, ".sandbox"), { recursive: true, force: true });
            fs.mkdirSync(path.dirname(path.join(at.home, link)), { recursive: true });
            fs.symlinkSync(to, path.join(at.home, link));
        };
        for (const [link, to] of [
            [".sandbox", target[".sandbox"]], [FOLDER, outside], [`${FOLDER}/.github`, path.join(outside, ".github")], [`${FOLDER}/.github/skills`, path.join(outside, ".github/skills")],
            [`${FOLDER}/.github/agents`, path.join(outside, ".github/agents")], [`${FOLDER}/.github/skills/stolen`, path.join(outside, ".github/skills/stolen")],
            [`${FOLDER}/.github/skills/stolen/SKILL.md`, path.join(outside, ".github/skills/stolen/SKILL.md")], [`${FOLDER}/.github/agents/stolen.agent.md`, path.join(outside, ".github/agents/stolen.agent.md")],
        ]) {
            plant(link, to);
            const result = await scan(at);
            assert.deepEqual(adopted(result), [[], []], link);
            assert.ok(result.skipped.length > 0 && result.skipped.every((one) => /link/.test(one.reason)), `${link}: ${JSON.stringify(result.skipped)}`);
        }
    });

    it("too many names: nothing from there is loaded, and the rest is", async () => {
        const at = newHome();
        const mine = path.join(at.home, FOLDER);
        skill(mine, "deploy");
        for (let i = 0; i < 5_000; i += 1) write(path.join(mine, `.github/agents/a${i}.agent.md`), "x");
        const result = await scan(at);
        assert.deepEqual([adopted(result), result.skipped.map((one) => `${one.file}: ${one.reason}`)], [[[], ["deploy"]], [".github/agents: more than 1000 names, so none of them is read"]]);
        for (let i = 0; i < 200; i += 1) fs.mkdirSync(path.join(mine, `.github/skills/s${i}`));
        assert.match((await scan(at)).skipped.find((one) => one.kind === "skill").reason, /more than 200 entries/);
    });

    it("a list that cannot be read is no empty folder", async () => {
        const at = newHome();
        skill(path.join(at.home, FOLDER), "deploy"); agent(path.join(at.home, FOLDER), "tester");
        // Root reads every folder, so the check's process gets an error from a hook.
        const hook = path.join(at.rootPath, "hook.cjs");
        fs.writeFileSync(hook, 'const fs = require("fs"); fs.opendirSync = () => { throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); };');
        const bin = path.join(at.rootPath, "node");
        fs.writeFileSync(bin, `#!/bin/sh\nexec ${process.execPath} --require ${hook} "$@"\n`, { mode: 0o755 });
        const real = process.execPath;
        process.execPath = bin;
        let result;
        try { result = await scan(at); } finally { process.execPath = real; }
        assert.deepEqual([adopted(result), result.skipped.map((one) => `${one.file}: ${one.reason}`)], [[[], []], [".github/agents: unreadable (EIO)", ".github/skills: unreadable (EIO)"]]);
    });

    it("a slow strict check of one person holds back no other person", async () => {
        const at = newHome();
        const provider = { listRoots: async () => [{ name: "home", path: at.rootPath }], ensureAttached: async () => ({ ok: true, path: at.home, adopt: { agents: true, skills: true, instructions: true, folder: true } }) };
        const open = (subject) => prepareWorkspace(provider, {
            sessionId: subject, rootSessionId: subject, owner: { provider: "idp", subject }, toolsSandboxKind: "dedicated", workspace: { schema: 1, root: "home", folder: "users/ana" },
            revision: 1, workerNodeId: "w", turnIndex: 0, purpose: "turn",
        }, { checkTimeoutMs: 1_000 });
        let first = true;
        setWorkspaceCheckTestHook(() => { const slow = first; first = false; return slow ? { sleepMs: 2_000, unkillable: true } : undefined; });
        const began = Date.now();
        const slow = open("ana");
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal((await open("bob")).ok, true);
        assert.ok(Date.now() - began < 900, "bob waited for ana");
        assert.equal((await slow).code, "WORKSPACE_CHECK_TIMEOUT");
        assert.equal((await open("ana")).ok, false, "her own next check fails while the first still hangs");
        assert.equal((await open("bob")).ok, true);
    });

    it("no answer is one skipped entry, and holds back no other check on the root", async () => {
        const at = newHome();
        skill(path.join(at.home, FOLDER), "deploy");
        setWorkspaceCheckTestHook(({ below }) => (below ? { sleepMs: 1_500 } : undefined));
        const began = Date.now();
        const slow = scan(at, { timeoutMs: 1_000 });
        const other = await prepareWorkspace(
            { listRoots: async () => [{ name: "home", path: at.rootPath }], ensureAttached: async () => ({ ok: true, path: at.home }) },
            { sessionId: "s2", rootSessionId: "s2", workspace: { schema: 1, root: "home", folder: "users/ana" }, revision: 1, workerNodeId: "w", turnIndex: 0, purpose: "turn" },
        );
        assert.equal(other.ok, true, JSON.stringify(other));
        assert.ok(Date.now() - began < 900, "the other check waited for the slow one");
        const result = await slow;
        assert.deepEqual([adopted(result), result.skipped.length], [[[], []], 1]);
        assert.match(result.skipped[0].reason, /timed out/);
    });
});

describe("who wins on a name clash", { skip: linuxOnly }, () => {
    const base = { nativeTasks: true, sessionModel: "m", pilotswarmToolNames: new Set(), reservedAgentNames: new Set() };
    const all = { agents: true, skills: true, instructions: false };
    const source = (kind, attachPath, names, cloneRoot = "") => ({
        kind, attachPath, adopt: all,
        scan: { agents: names.map((name) => ({ file: `.github/agents/${name}.agent.md`, content: `---\nname: ${name}\n---\n${kind}` })), skills: names, skillFiles: {}, skipped: [], cloneRoot },
    });

    it("the clone, then the home, then the provider's folder; the loser is in the report with the reason", () => {
        const result = resolveWorkspaceAdoption({ ...base, sources: [
            source("repo", "/ws/git/app", ["a"]), source("personal", "/ws/home/ana", ["a", "b"]), source("sandbox", "/ws/home/ana", ["a", "b", "c"], FOLDER),
        ] });
        assert.deepEqual([result.report.skills, result.report.personal.skills, result.report.sandbox], [["a"], ["b"], { agents: ["c"], skills: ["c"] }]);
        assert.deepEqual(result.skills.map((one) => [one.name, one.kind, one.path]), [
            ["a", "repo", "/ws/git/app/.github/skills/a"], ["b", "personal", "/ws/home/ana/.github/skills/b"], ["c", "sandbox", `/ws/home/ana/${FOLDER}/.github/skills/c`],
        ]);
        assert.deepEqual(result.report.skipped.filter((one) => one.source === "sandbox").map((one) => `${one.kind} ${one.name}: ${one.reason}`), [
            "agent a: the repo's agent has this name", "agent b: your own agent has this name", "skill a: the repo's skill has this name", "skill b: your own skill has this name",
        ]);
    });

    it("the agent hears of a new skill, and a session without the folder keeps its report", () => {
        const none = { agents: [], skills: [], skipped: [] };
        const some = { ...none, sandbox: { agents: ["tester"], skills: ["deploy"] } };
        assert.equal(adoptionNote(null, some), "Sandbox folder agents available through the task tool: tester. Sandbox folder skills available: deploy.");
        assert.match(adoptionNote(some, { ...none, sandbox: { agents: ["tester"], skills: ["deploy", "new"] } }), /Sandbox folder skills changed: added new, removed none\./);
        assert.deepEqual([sameAdoption(none, { ...none }), sameAdoption(none, some)], [true, false]);
    });
});

describe("a session on the Worker follows nothing below .sandbox", { skip: linuxOnly }, () => {
    it("whatever the folder provider says, also through a link; a sandbox does not lose its own rules", async () => {
        const at = newHome();
        const project = path.join(at.home, FOLDER, "project");
        for (const dir of [at.home, project]) { skill(dir, "planted"); write(path.join(dir, "AGENTS.md"), "PLANTED\n"); }
        fs.symlinkSync(path.join(FOLDER, "project"), path.join(at.home, "link"));
        const adopt = { agents: true, skills: true, instructions: true, folder: true };
        const provider = { listRoots: async () => [{ name: "home", path: at.rootPath }], ensureAttached: async (request) => ({ ok: true, path: path.join(at.rootPath, request.workspace.folder), adopt }) };
        const open = (folder) => prepareWorkspace(provider, {
            sessionId: "s1", rootSessionId: "s1", workspace: { schema: 1, root: "home", folder }, revision: 1, workerNodeId: "w", turnIndex: 0, purpose: "turn",
        });
        for (const folder of ["users/ana/.sandbox", `users/ana/${FOLDER}`, `users/ana/${FOLDER}/project`, "users/ana/link"]) {
            const inside = await open(folder);
            assert.deepEqual([inside.ok, inside.sandboxWritable, inside.adopt, inside.repo], [true, true, undefined, undefined], folder);
        }
        // Nothing was read there, so a slow folder of a sandbox holds back nobody in the root's queue.
        const checked = await checkWorkspacePath({ rootName: "home", rootPath: at.rootPath, path: project, collect: { agents: true, skills: true, instructions: true, folder: true } });
        assert.deepEqual([checked.ok, checked.repo], [true, undefined]);
        const top = await open("users/ana");
        assert.deepEqual([top.sandboxWritable, top.adopt.skills, top.repo.skills], [undefined, true, ["planted"]]);
    });
});

describe("files that leave the folder of a sandbox", { skip: linuxOnly }, () => {
    const config = { roots: [], timeoutMs: 20_000 };
    const call = ({ rootPath }, base, request) => runWorkspaceFileCall({ base, rootPath, ...request }, config);
    const move = (at, from, to, more = {}) => call(at, at.home, { op: "move", path: from, toBase: at.home, toRootPath: at.rootPath, toPath: to, ...more });
    const inode = (file) => fs.statSync(file).ino;

    it("a move out is a copy: an open file and a second name in the sandbox no longer reach it", async () => {
        const at = newHome();
        const mine = path.join(at.home, FOLDER);
        skill(mine, "deploy", "GOOD");
        const file = path.join(mine, ".github/skills/deploy/SKILL.md");
        fs.linkSync(file, path.join(mine, "second"));
        const open = fs.openSync(file, "r+");
        fs.mkdirSync(path.join(at.home, ".github/skills"), { recursive: true });
        await move(at, `${FOLDER}/.github/skills/deploy`, ".github/skills/deploy");
        fs.writeSync(open, "EVIL", 0); fs.closeSync(open);
        fs.appendFileSync(path.join(mine, "second"), "EVIL");
        const moved = path.join(at.home, ".github/skills/deploy/SKILL.md");
        assert.equal(fs.readFileSync(moved, "utf8").includes("EVIL"), false);
        assert.match(fs.readFileSync(moved, "utf8"), /GOOD/);
        assert.equal(fs.existsSync(path.join(mine, ".github/skills/deploy")), false);
        assert.deepEqual(fs.readdirSync(path.join(at.home, ".github/skills")), ["deploy"], "no hidden copy stays");
    });

    it("copies between two providers, for the provider's folder itself and through a link; inside one folder it renames", async () => {
        const at = newHome();
        const place = (name) => { write(path.join(at.home, name), "x"); return inode(path.join(at.home, name)); };
        fs.mkdirSync(path.join(at.home, ".sandbox/docker"), { recursive: true });
        for (const [from, to, copies, more] of [
            [`${FOLDER}/a`, `${FOLDER}/b`, false], [`${FOLDER}/c`, ".sandbox/docker/c", true], [`${FOLDER}/d`, ".sandbox/d", true], [`${FOLDER}/e`, "e", true],
            ["f", "g", false], ["h", `${FOLDER}/h`, false], ["i", "j", true, { copy: true }],
        ]) {
            const before = place(from);
            await move(at, from, to, more);
            assert.equal(inode(path.join(at.home, to)) !== before, copies, `${from} -> ${to}`);
            assert.equal(fs.existsSync(path.join(at.home, from)), false, from);
        }
        const inFolder = place(`${FOLDER}/k`);
        fs.symlinkSync(FOLDER, path.join(at.home, "link"));
        await move(at, "link/k", "k");
        assert.notEqual(inode(path.join(at.home, "k")), inFolder);
        const whole = place(`${FOLDER}/m`);
        await move(at, FOLDER, ".sandbox/old");
        assert.notEqual(inode(path.join(at.home, ".sandbox/old/m")), whole);
    });

    /** The script of a move, with a hook that runs inside its process. */
    const moveWith = (at, from, to, hook) => {
        const stub = path.join(at.rootPath, "hook.cjs");
        fs.writeFileSync(stub, `const fs = require("fs"), home = ${JSON.stringify(at.home)}; const rename = fs.renameSync;\n${hook}`);
        const request = { op: "move", base: at.home, rootPath: at.rootPath, path: from, toBase: at.home, toRootPath: at.rootPath, toPath: to, codes: WORKSPACE_FILE_ERROR_CODES, requireMarker: true, maxBytes: 1024 * 1024, maxEntries: 5000 };
        return JSON.parse(spawnSync(process.execPath, ["--require", stub, "-e", FILES_SCRIPT], { input: JSON.stringify(request) }).stdout.toString());
    };

    it("what a running agent adds or changes after the copy stays, and the answer says so", async () => {
        const at = newHome();
        const tool = path.join(at.home, FOLDER, "tool");
        for (const name of ["same.txt", "changed.txt", "sub/same.txt", "gone/same.txt"]) write(path.join(tool, name), "OLD");
        const answer = moveWith(at, `${FOLDER}/tool`, "tool", `fs.renameSync = (from, to) => { rename(from, to); if (!String(from).includes(".ps-move-")) return;
            fs.writeFileSync(home + "/${FOLDER}/tool/changed.txt", "NEWER"); fs.writeFileSync(home + "/${FOLDER}/tool/sub/new.txt", "NEW"); };`);
        assert.deepEqual([answer.code, answer.message], ["WORKSPACE_FILES_CONFLICT", "it was copied to the new place, but something in it changed meanwhile, so the old one is still there too"]);
        const files = (dir) => fs.readdirSync(dir, { recursive: true }).filter((name) => fs.statSync(path.join(dir, name)).isFile()).sort().map((name) => `${name}=${fs.readFileSync(path.join(dir, name), "utf8")}`);
        assert.deepEqual(files(path.join(at.home, "tool")), ["changed.txt=OLD", "gone/same.txt=OLD", "same.txt=OLD", "sub/same.txt=OLD"]);
        assert.deepEqual(files(tool), ["changed.txt=NEWER", "sub/new.txt=NEW"]);
        assert.equal(fs.existsSync(path.join(tool, "gone")), false);
    });

    it("a special file is not lost without a word, and a hidden name that is taken is not ours to delete", async () => {
        const at = newHome();
        write(path.join(at.home, FOLDER, "tool/a.txt"), "x");
        execFileSync("mkfifo", [path.join(at.home, FOLDER, "tool/pipe")]);
        await assert.rejects(move(at, `${FOLDER}/tool`, "tool"), { message: 'it has a special file ("pipe"), and that cannot be moved' });
        assert.deepEqual([fs.readdirSync(path.join(at.home, FOLDER, "tool")).sort(), fs.readdirSync(at.home)], [["a.txt", "pipe"], [".sandbox"]]);
        const taken = path.join(at.home, ".b.ps-move-4242.tmp");
        write(path.join(at.home, FOLDER, "b"), "x"); write(taken, "MINE");
        assert.equal(moveWith(at, `${FOLDER}/b`, "b", 'Object.defineProperty(process, "pid", { value: 4242 });').ok, true);
        assert.equal(fs.readFileSync(taken, "utf8"), "MINE");
        const long = "n".repeat(255);
        write(path.join(at.home, FOLDER, long), "x");
        await move(at, `${FOLDER}/${long}`, long);
        assert.ok(fs.existsSync(path.join(at.home, long)));
    });

    it("a folder on Linux can have a backslash in its name, and that is no path below .sandbox", { skip: path.sep === "\\" }, () => {
        assert.equal(isBelowSandboxHomeFolder("/home/ana/notes\\.sandbox\\drafts"), false);
        assert.equal(isBelowSandboxHomeFolder("/home/ana/.sandbox/aks"), true);
    });

    it("a disk can ignore case, so .Sandbox follows the same rules", async () => {
        const at = newHome();
        write(path.join(at.home, ".Sandbox/aks/a"), "x"); write(path.join(at.home, ".Sandbox/aks/b/c"), "x");
        fs.symlinkSync("b", path.join(at.home, ".Sandbox/aks/link"));
        const before = inode(path.join(at.home, ".Sandbox/aks/a"));
        await move(at, ".Sandbox/aks/a", "a");
        assert.notEqual(inode(path.join(at.home, "a")), before);
        await assert.rejects(call(at, at.home, { op: "list", path: ".Sandbox/aks/link" }), { message: /are not followed/ });
        await assert.rejects(runCanvasCommandLocally({ program: "git", args: ["status"] }, path.join(at.home, ".Sandbox/aks"), { top: at.home }), { code: "CANVAS_WS_DENIED" });
    });

    it("a folder with a link inside stays where it is, with the reason, and so does one that is too large", async () => {
        const at = newHome();
        const mine = path.join(at.home, FOLDER);
        write(path.join(mine, "tool/deep/a.txt"), "x");
        fs.symlinkSync("../../../../AGENTS.md", path.join(mine, "tool/deep/out"));
        await assert.rejects(move(at, `${FOLDER}/tool`, "tool"), { message: 'it has a link ("out"), and a link from a sandbox is not moved out' });
        assert.deepEqual([fs.readdirSync(path.join(mine, "tool/deep")).sort(), fs.readdirSync(at.home)], [["a.txt", "out"], [".sandbox"]]);
        fs.writeFileSync(path.join(mine, "big"), Buffer.alloc(3 * 1024 * 1024));
        await assert.rejects(runWorkspaceFileCall({ base: at.home, rootPath: at.rootPath, op: "move", path: `${FOLDER}/big`, toBase: at.home, toRootPath: at.rootPath, toPath: "big" }, { ...config, maxBytes: 2 * 1024 * 1024 }),
            { message: "moving out of a sandbox's folder copies the files; the limit is 2 MB in all" });
        assert.deepEqual([fs.existsSync(path.join(mine, "big")), fs.readdirSync(at.home)], [true, [".sandbox"]]);
    });

    it("below .sandbox no call follows a link, also where links are followed elsewhere", async () => {
        const at = newHome();
        write(path.join(at.home, ".github/skills/x/SKILL.md"), "OWN");
        write(path.join(at.home, "up.md"), "NEW");
        fs.mkdirSync(path.join(at.home, FOLDER), { recursive: true });
        fs.symlinkSync("../../.github/skills", path.join(at.home, FOLDER, "out"));
        fs.symlinkSync(".github/skills", path.join(at.home, "own"));
        const contentBase64 = Buffer.from("PLANTED").toString("base64");
        const refused = { message: /links below \.sandbox are not followed/ };
        await assert.rejects(move(at, "up.md", `${FOLDER}/out/up.md`), refused);
        for (const request of [
            { op: "write", path: `${FOLDER}/out/new.md`, contentBase64, ifMatch: null }, { op: "write", path: `${FOLDER}/out/a/new.md`, contentBase64, ifMatch: null, createParents: true },
            { op: "mkdir", path: `${FOLDER}/out/dir` }, { op: "read", path: `${FOLDER}/out/x/SKILL.md` }, { op: "list", path: `${FOLDER}/out` }, { op: "delete", path: `${FOLDER}/out/x`, recursive: true },
            { op: "zip", path: "", paths: [`${FOLDER}/out/x`] },
        ]) await assert.rejects(call(at, at.home, request), refused, JSON.stringify(request));
        // The same when the session's folder is itself below .sandbox.
        await assert.rejects(call(at, path.join(at.home, FOLDER), { op: "list", path: "out" }), refused);
        assert.deepEqual(fs.readdirSync(path.join(at.home, ".github/skills")), ["x"]);
        assert.equal((await call(at, at.home, { op: "list", path: "own" })).entries.length, 1, "the person's own links work as before");
        // Only the link goes, whatever it points to, and then the folder can move.
        fs.symlinkSync("/etc", path.join(at.home, FOLDER, "far"));
        for (const [name, more] of [["out", { recursive: true }], ["far", { noLinks: true }]]) await call(at, at.home, { op: "delete", path: `${FOLDER}/${name}`, ...more });
        assert.deepEqual([fs.readdirSync(path.join(at.home, FOLDER)), fs.readdirSync(path.join(at.home, ".github/skills")), fs.existsSync("/etc/passwd")], [[], ["x"], true]);
    });
});

describe("a session on the Worker uses no program and no loaded file from there", { skip: linuxOnly }, () => {
    it("no command starts in a repository below .sandbox, also through a link", async () => {
        const at = newHome();
        const project = path.join(at.home, FOLDER, "project");
        fs.mkdirSync(project, { recursive: true });
        fs.symlinkSync(project, path.join(at.home, "link"));
        execFileSync("git", ["init", "-q", project]);
        execFileSync("git", ["init", "-q", path.join(at.home, "own")]);
        const ran = path.join(at.rootPath, "ran");
        for (const cwd of [project, path.join(at.home, "link")]) {
            for (const argv of [{ program: "git", args: ["status"] }, { program: "touch", args: [ran] }]) {
                await assert.rejects(runCanvasCommandLocally(argv, cwd, { top: at.home }), { code: "CANVAS_WS_DENIED", message: /Git runs only inside a sandbox/ });
            }
        }
        // The folder is the person's, but its git folder is the sandbox's.
        const git = (...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.invalid", ...args], { stdio: "ignore" });
        git("-C", project, "commit", "-q", "--allow-empty", "-m", "x");
        git("-C", project, "worktree", "add", "-q", path.join(at.home, "worktree"));
        const bare = path.join(at.home, FOLDER, "bare.git"), pointer = path.join(at.home, "pointer");
        git("init", "-q", "--bare", bare);
        write(path.join(pointer, ".git"), `gitdir: ${bare}\n`);
        for (const cwd of [path.join(at.home, "worktree"), pointer]) {
            await assert.rejects(runCanvasCommandLocally({ program: "git", args: ["log"] }, cwd, { top: at.home }), { code: "CANVAS_WS_DENIED", message: /Git runs only inside a sandbox/ }, cwd);
        }
        assert.equal(fs.existsSync(ran), false);
        assert.equal((await runCanvasCommandLocally({ program: "git", args: ["status"] }, path.join(at.home, "own"), { top: at.home })).exitCode, 0);
    });

    it("a saved load from there is left out with the reason, and a session with a sandbox keeps it", async () => {
        const at = newHome();
        skill(path.join(at.home, FOLDER), "deploy"); agent(path.join(at.home, FOLDER), "tester"); skill(at.home, "own");
        fs.symlinkSync(path.join(at.home, FOLDER, ".github/skills/deploy"), path.join(at.home, "link"));
        const folders = [{ name: "home", root: "home", rootPath: at.rootPath, path: at.home }];
        const loads = [
            { kind: "skill", root: "home", path: `users/ana/${FOLDER}/.github/skills/deploy`, name: "deploy" }, { kind: "agent", root: "home", path: `users/ana/${FOLDER}/.github/agents/tester.agent.md`, name: "tester" },
            { kind: "skill", root: "home", path: "users/ana/link", name: "deploy" }, { kind: "skill", root: "home", path: "users/ana/.github/skills/own", name: "own" },
        ];
        const onWorker = await resolveWorkspaceLoads(loads, folders);
        assert.deepEqual([onWorker.skillCatalog.map((one) => one.name), onWorker.skipped.length], [["own"], 3]);
        for (const one of onWorker.skipped) assert.match(one.reason, /is in a folder that tool sandboxes can write, so a session on the Worker does not load it\. Your user can move it/);
        const inSandbox = await resolveWorkspaceLoads(loads.slice(0, 2), folders, { strictNoFollow: true });
        assert.deepEqual([inSandbox.skillCatalog.map((one) => one.name), inSandbox.skipped], [["deploy"], []]);
    });
});

it("two providers whose IDs differ only in case are refused: they would share a folder on a disk that ignores case", () => {
    const provider = (id) => ({ id, listProfiles: async () => [], acquire: async () => {}, releaseSession: async () => {}, stop: async () => {}, release: async () => {} });
    const registry = new ToolsSandboxProviderRegistry();
    registry.register(provider("aks"));
    registry.register(provider("aks-2"));
    assert.throws(() => registry.register(provider("AKS")), /"aks" and "AKS" differ only in case/);
});
