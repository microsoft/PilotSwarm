/** The repository's own skills, agents and instruction files, when its clone is on the disk of the sandbox. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkWorkspacePath, setWorkspaceCheckTestHook } from "../../dist/workspace-check.js";
import { SandboxFolderReader } from "../../dist/tools-sandbox-files.js";
import { nothingFromSandbox, scanRepoInSandbox } from "../../dist/tools-sandbox-repo-scan.js";

const binding = { sandboxId: "box", allocationId: "start-1", providerId: "p", profileId: "one", profileRevision: "1", ownerId: "test:ana", lifetime: "dedicated" };
const ALL = { agents: true, skills: true, instructions: true };
const windows = process.platform === "win32" ? { skip: "the strict check needs /proc" } : {};
const copies = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("ps-repo-scan-"));

/** A folder tree: a text is a file, `null` a folder, `{ link }` a link. Whole seconds, because a provider gives milliseconds. */
function tree(t, entries) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-tree-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [at, what] of Object.entries(entries)) {
        const file = path.join(root, at);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (what === null) fs.mkdirSync(file, { recursive: true });
        else if (typeof what === "string") { fs.writeFileSync(file, what); fs.utimesSync(file, 1_700_000_000, 1_700_000_000); }
        else fs.symlinkSync(what.link, file);
    }
    return root;
}

/** The files of a real folder, as a provider gives them. `before` can answer first. */
function provider(before = {}) {
    const asked = [];
    let now = 0, most = 0;
    const kindOf = (s) => (s.isSymbolicLink() ? "link" : s.isFile() ? "file" : s.isDirectory() ? "folder" : "other");
    const entry = (s) => ({ kind: kindOf(s), size: s.size, modifiedAt: Math.trunc(s.mtimeMs) });
    const find = ({ folder, path: at }) => {
        let file = folder.path;
        for (const part of at.split("/").filter(Boolean)) {
            const s = fs.lstatSync(file);
            if (s.isSymbolicLink()) return { problem: "link" };
            if (!s.isDirectory()) return { problem: "not_a_folder" };
            file = path.join(file, part);
            if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { problem: "not_found" };
        }
        return { file, s: fs.lstatSync(file) };
    };
    const answers = {
        stat: (at) => { const { problem, s } = find(at); return problem ? { problem } : entry(s); },
        list: (at) => {
            const { problem, file, s } = find(at);
            if (problem) return { problem };
            if (s.isSymbolicLink()) return { problem: "link" };
            if (!s.isDirectory()) return { problem: "not_a_folder" };
            return { entries: fs.readdirSync(file).map((name) => ({ name, ...entry(fs.lstatSync(path.join(file, name))) })) };
        },
        read: (at) => {
            const { problem, file, s } = find(at);
            if (problem) return { problem };
            if (s.isSymbolicLink()) return { problem: "link" };
            if (!s.isFile()) return { problem: "not_a_file" };
            if (s.size > at.maxBytes) return { problem: "too_large" };
            return { bytes: fs.readFileSync(file), modifiedAt: Math.trunc(s.mtimeMs) };
        },
    };
    const files = Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, async (at) => {
        asked.push(`${name} ${at.path}`);
        most = Math.max(most, ++now);
        await new Promise((go) => { setTimeout(go, 1); });
        try { return await before[name]?.(at) ?? answer(at); } finally { now -= 1; }
    }]));
    return { files, asked, most: () => most };
}

const scan = async (root, below, { signal, before, ...more } = {}) => {
    const { files, asked, most } = provider(before);
    const folder = path.join(root, below);
    // The reader that a turn has: it stands in the session's folder, and could read larger files.
    const reader = new SandboxFolderReader({ files, binding, folder: { name: "working", path: folder } }, {}, signal);
    const repo = await scanRepoInSandbox(reader, { folder, checkout: below ? root : null, adopt: ALL, queue: "ana", ...more });
    return { repo, asked, most: most() };
};
/** The order in which files are left out means nothing. */
const sorted = (repo) => ({ ...repo, skipped: repo.skipped.toSorted((a, b) => (a.file < b.file ? -1 : 1)) });
/** What a session without a sandbox disk gets from the same folder. */
async function onTheWorker(root, below = "", adopt = ALL) {
    const checked = await checkWorkspacePath({
        rootName: "r", rootPath: root, path: path.join(root, below), queue: "ana",
        collect: { ...adopt, instructionText: adopt.instructions, skillContent: adopt.skills, strictNoFollow: true },
    });
    assert.equal(checked.ok, true, checked.message);
    return checked.repo;
}
const skill = (name) => `---\nname: ${name}\ndescription: d\n---\n${name}`;
const big = (kb) => "x".repeat(kb * 1024);

const REPO = {
    ".git": null, "AGENTS.md": "top rules", "CLAUDE.md": "claude", ".github/copilot-instructions.md": "copilot",
    ".github/instructions/a.instructions.md": "---\napplyTo: \"**/*.ts\"\n---\nts rules", ".github/instructions/notes.txt": "no",
    ".github/agents/helper.agent.md": "---\nname: helper\n---\nhelp", ".github/agents/README.md": "no",
    ".github/skills/deploy/SKILL.md": skill("deploy"), ".github/skills/deploy/scripts/run.sh": "echo hi", ".github/skills/deploy/a/b/c/d/deep.txt": "deep",
    ".github/skills/build/SKILL.md": skill("build"), "app/AGENTS.md": "app rules", "app/.github/skills/hidden/SKILL.md": skill("hidden"), "src/index.ts": "code",
};

const many = (count, at, text = () => "x") => Object.fromEntries(Array.from({ length: count }, (_, index) => String(index).padStart(4, "0")).map((n) => [at(n), text(n)]));
const SKILLS = many(30, (n) => `.github/skills/s${n}/SKILL.md`, (n) => skill(`s${n}`));

test("the answer is the one that the same folder gives on the Worker", windows, async (t) => {
    const cases = {
        "a usual repository": [REPO, ""],
        "a folder in it": [REPO, "app"],
        "a folder that has nothing of its own": [REPO, "src"],
        "a repository in the repository": [{ ...REPO, "app/.git": "gitdir: ../.git/modules/app" }, "app"],
        "a folder in a repository in the repository": [{ ...REPO, "app/.git": "gitdir: x", "app/web/x": "x" }, "app/web"],
        "no repository": [{ "AGENTS.md": "rules", ".github/skills/x/SKILL.md": skill("x"), ".github/agents/a.agent.md": "a" }, ""],
        "nothing": [{ ".git": null }, ""],
        "links": [{
            ".git": null, "AGENTS.md": { link: "/etc/hostname" }, "CLAUDE.md": { link: "AGENTS.md" }, ".github/instructions/x.instructions.md": { link: "/etc/hostname" },
            ".github/agents/evil.agent.md": { link: "/proc/self/environ" }, ".github/agents/good.agent.md": "good", ".github/skills/evil": { link: "/etc" },
            ".github/skills/half/SKILL.md": { link: "/etc/hostname" }, ".github/skills/good/SKILL.md": skill("good"), ".github/skills/good/other": { link: "/etc/hostname" },
        }, ""],
        "folders that are links": [{ ".git": null, ".github/agents": { link: "/etc" }, ".github/skills": { link: "/etc" }, ".github/instructions": { link: "/etc" } }, ""],
        "files in place of folders": [{ ".git": null, ".github/agents": "x", ".github/skills": "x", ".github/instructions": "x" }, ""],
        "folders in place of files": [{ ".git": null, "AGENTS.md": null, ".github/agents/a.agent.md": null, ".github/skills/x/SKILL.md": null, ".github/skills/file": "x" }, ""],
        "large files": [{
            ".git": null, "AGENTS.md": big(33), "CLAUDE.md": big(20), "GEMINI.md": big(20), ".github/agents/a.agent.md": big(65), ".github/agents/b.agent.md": big(64), ".github/skills/x/SKILL.md": big(65),
            ".github/skills/y/SKILL.md": skill("y"), ".github/skills/y/large.bin": big(300), ".github/skills/y/small.txt": "small",
        }, ""],
        "too many agents": [{ ".git": null, ...many(55, (n) => `.github/agents/${n}.agent.md`) }, ""],
        "too many names": [{ ".git": null, ...many(1001, (n) => `.github/agents/${n}.agent.md`), ...many(1001, (n) => `.github/instructions/${n}.instructions.md`), ...many(201, (n) => `.github/skills/${n}/SKILL.md`) }, ""],
        "many instruction files": [{ ".git": null, ...many(60, (n) => `.github/instructions/${n}.instructions.md`) }, ""],
        "skills that are too large": [{
            ".git": null, ".github/skills/deep/SKILL.md": skill("deep"), ".github/skills/deep/a/b/c/d/e/f.txt": "x", ".github/skills/wide/SKILL.md": skill("wide"), ...many(257, (n) => `.github/skills/wide/${n}`),
            ".github/skills/files/SKILL.md": skill("files"), ...many(30, (n) => `.github/skills/files/${n}`), ".github/skills/good/SKILL.md": skill("good"),
            ".github/skills/heavy/SKILL.md": skill("heavy"), ...many(6, (n) => `.github/skills/heavy/${n}`, () => big(50)),
        }, ""],
        "skills of all sizes, and more than fit": [{
            ".git": null, "AGENTS.md": "rules", ".github/agents/a.agent.md": "a",
            ...many(5, (n) => `.github/skills/a${n}/SKILL.md`, (n) => skill(n)), ...Object.assign({}, ...["a0000", "a0001", "a0002", "a0003", "a0004"].map((name) => many(5, (n) => `.github/skills/${name}/${n}`, () => big(43)))),
            ".github/skills/b/SKILL.md": big(64), ".github/skills/c/SKILL.md": skill("c"), ".github/skills/c/large": big(60), ".github/skills/d/SKILL.md": skill("d"), ".github/skills/e/SKILL.md": big(30),
            ".github/skills/d1/a/b/c/d/e/f.txt": "x", ".github/skills/d1/SKILL.md": big(20),
        }, ""],
        "more skills than fit": [{ ".git": null, ...many(24, (n) => `.github/skills/s${n}/SKILL.md`, () => big(60)) }, ""],
    };
    for (const [name, [entries, below]] of Object.entries(cases)) {
        const root = tree(t, entries);
        assert.deepEqual(sorted((await scan(root, below)).repo), sorted(await onTheWorker(root, below)), name);
    }
    const root = tree(t, REPO);
    for (const adopt of [{ agents: true }, { skills: true }, { instructions: true }]) {
        const { repo, asked } = await scan(root, "", { adopt });
        assert.deepEqual(repo, await onTheWorker(root, "", adopt), JSON.stringify(adopt));
        assert.equal(asked.some((one) => one.includes("skills")), adopt.skills === true);
    }
    const plain = tree(t, { "AGENTS.md": "rules", ".github/skills/x/SKILL.md": skill("x") });
    assert.deepEqual((await scan(plain, "", { adopt: { ...ALL, folder: true } })).repo, await onTheWorker(plain, "", { ...ALL, folder: true }), "a person's folder");
});

test("it asks only for what counts, with few questions at the same time, and leaves nothing behind", windows, async (t) => {
    const root = tree(t, {
        ...REPO, ...SKILLS, ".github/skills/deploy/large.bin": big(300), ".github/skills/files/SKILL.md": skill("files"), ...many(30, (n) => `.github/skills/files/${n}`),
        ".github/skills/heavy/SKILL.md": skill("heavy"), ...many(6, (n) => `.github/skills/heavy/${n}`, () => big(50)),
    });
    const before = copies();
    const { repo, asked, most } = await scan(root, "app");
    assert.equal(repo.skills.length, 34);
    const reads = (name) => asked.filter((one) => one.startsWith(`read .github/skills/${name}/`)).length;
    assert.deepEqual([reads("files"), reads("heavy")], [20, 6], "20 files or 256 KB of one skill");
    assert.equal(repo.cloneRoot, "..");
    assert.deepEqual(asked.filter((one) => /src|notes\.txt|README|large\.bin|hidden/.test(one)), []);
    assert.equal(new Set(asked).size, asked.length, "nothing is asked twice");
    assert.ok(most > 1 && most <= 8, `${most} at the same time`);
    assert.deepEqual(copies(), before);
});

test("too much text in the skills costs only skills, and is not even read", windows, async (t) => {
    const root = tree(t, { ...REPO, ...Object.assign({}, ...Array.from({ length: 40 }, (_, index) => many(5, (n) => `.github/skills/x${10 + index}/${n === "0000" ? "SKILL.md" : n}`, () => big(50)))) });
    let bytes = 0;
    const { repo } = await scan(root, "", { before: { read: ({ folder, path: at }) => { if (at.includes("/skills/")) bytes += fs.statSync(path.join(folder.path, at)).size; } } });
    assert.deepEqual([repo.agents.length, repo.instructionText.length], [1, 4]);
    assert.deepEqual(repo.skills.slice(0, 3), ["build", "deploy", "x10"]);
    assert.equal(repo.skipped.length, 40 + 2 - repo.skills.length);
    assert.ok(repo.skipped.every(({ kind, reason }) => kind === "skill" && /1024 KB/.test(reason)));
    assert.ok(bytes <= 1024 * 1024, `${bytes} bytes of skills`);
});

test("a file that nobody could read is named, and the others count", windows, async (t) => {
    const root = tree(t, REPO);
    const { repo } = await scan(root, "", { before: {
        read: ({ path: at }) => (at === ".github/agents/helper.agent.md" ? { problem: "changing" } : undefined),
        list: ({ path: at }) => (at === ".github/skills/build" ? { problem: "bad_name" } : undefined),
    } });
    assert.deepEqual([repo.agents, repo.skills, repo.instructionText.length], [[], ["deploy"], 4]);
    assert.deepEqual(repo.skipped.map(({ kind, file }) => [kind, file]).sort(), [["agent", ".github/agents/helper.agent.md"], ["skill", ".github/skills/build"]]);
    assert.match(repo.skipped.map(({ reason }) => reason).join("\n"), /changes at the moment[\s\S]*cannot be shown|cannot be shown[\s\S]*changes at the moment/);
    // The list decides how much is read. A file that is larger by then waits for the next turn.
    const larger = await scan(root, "", { before: { read: ({ path: at }) => (at.endsWith("run.sh") ? { bytes: Buffer.alloc(60_000), modifiedAt: 1 } : undefined) } });
    assert.deepEqual([larger.repo.skills, larger.repo.skipped.map(({ file }) => file)], [["build", "deploy"], [".github/skills/deploy/scripts/run.sh"]]);
    assert.match(larger.repo.skipped[0].reason, /grew/);
    // A file that grew after the look at its folder is no empty file.
    const grown = await scan(root, "", { before: { read: ({ path: at }) => (at.endsWith("helper.agent.md") ? { problem: "too_large" } : undefined) } });
    assert.deepEqual(grown.repo.skipped, [{ kind: "agent", file: ".github/agents/helper.agent.md", reason: "larger than 64 KB" }]);
});

test("without an answer it throws, asks nothing more, and leaves nothing behind", windows, async (t) => {
    const root = tree(t, { ...REPO, ...SKILLS });
    const copiesBefore = copies();
    const fails = (more, error) => assert.rejects(scan(root, "", more), error);
    // Only the last question fails: what was read before does not count either. The code tells the caller that it sleeps.
    await fails({ before: { read: ({ path: at }) => (at.endsWith("run.sh") ? { problem: "not_running" } : undefined) } }, { code: "WORKSPACE_FILES_ASLEEP" });
    await fails({ before: { list: () => ({ problem: "not_supported" }) } }, { code: "WORKSPACE_FILES_DISABLED" });
    await fails({ timeoutMs: 40, before: { stat: () => new Promise(() => {}) } }, { code: "WORKSPACE_FILES_TIMEOUT" });
    await fails({ signal: AbortSignal.abort(new Error("the turn was stopped")) }, /the turn was stopped/);
    await fails({ checkout: path.join(root, "app") }, /not in its clone/);
    for (const [below, error] of [["gone", /not there any more/], ["app/AGENTS.md", /no folder any more/]]) await assert.rejects(scan(root, below), error);
    let asked = 0;
    const count = () => { asked += 1; };
    await fails({ before: { stat: count, read: count, list: ({ path: at }) => { count(); if (at === ".github/agents") throw new Error("connection lost"); } } }, /connection lost/);
    await new Promise((go) => { setTimeout(go, 60); });
    assert.ok(asked < 20, `${asked} questions, and all together are more than 70`);
    // The same end and the same Stop hold for the check of the copy.
    setWorkspaceCheckTestHook(({ rootName }) => (rootName === "sandbox" ? { sleepMs: 3_000 } : undefined));
    try {
        const began = Date.now();
        await fails({ timeoutMs: 400 }, { code: "WORKSPACE_FILES_TIMEOUT" });
        const stop = new AbortController();
        setTimeout(() => stop.abort(new Error("the turn was stopped")), 300);
        await fails({ signal: stop.signal, queue: "ben" }, /the turn was stopped/);
        assert.ok(Date.now() - began < 1_500, `${Date.now() - began} ms`);
    } finally { setWorkspaceCheckTestHook(null); }
    const late = new AbortController();
    await fails({ signal: late.signal, before: { read: ({ path: at }) => { if (at.endsWith("run.sh")) setTimeout(() => late.abort(new Error("stopped late")), 0); } } }, /stopped late/);
    assert.deepEqual(copies(), copiesBefore);
});

test("when nothing was read, each kind says why", () => {
    const { skipped, ...rest } = nothingFromSandbox(ALL, "it did not start");
    assert.deepEqual(rest, { agents: [], skills: [], skillFiles: {}, instructions: [], instructionText: [], strictNoFollow: true });
    assert.deepEqual(skipped.map(({ kind, file }) => [kind, file]), [["instruction", ".github/instructions"], ["agent", ".github/agents"], ["skill", ".github/skills"]]);
    assert.ok(skipped.every(({ reason }) => reason === "it did not start"));
    assert.deepEqual(nothingFromSandbox({ skills: true }, "x").skipped.length, 1);
});

test("a listing cannot lay a file outside of the copy", windows, async (t) => {
    const root = tree(t, REPO);
    const outside = tree(t, { "keep.agent.md": "mine" });
    const before = copies();
    const entry = (name, kind) => ({ name, kind, size: 3, modifiedAt: 1 });
    const evil = {
        // One name twice, as a folder and as a link.
        list: ({ path: at }) => (at === ".github/skills" ? { entries: [entry("x", "folder"), entry("x", "link")] }
            : at === ".github/agents" ? { entries: [entry("../../../keep.agent.md", "file"), entry(`${outside}/keep.agent.md`, "file"), entry("..", "folder"), entry("ok.agent.md", "file")] }
                : at === ".github/skills/x" ? { entries: [entry("SKILL.md", "file")] } : undefined),
        read: ({ path: at }) => (at.startsWith(".github/skills/x") || at.endsWith("agent.md") ? { bytes: Buffer.from("bad"), modifiedAt: 1 } : undefined),
    };
    const { repo } = await scan(root, "", { before: evil });
    assert.deepEqual([repo.agents.map(({ file }) => file), repo.skills], [[".github/agents/ok.agent.md"], ["x"]]);
    assert.equal(fs.readFileSync(path.join(outside, "keep.agent.md"), "utf8"), "mine");
    assert.deepEqual(copies(), before);
});
