import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkWorkspacePath, readWorkspaceFiles } from "../../dist/workspace-check.js";

const linuxOnly = process.platform !== "linux" && "the strict no-follow file reader needs Linux";

describe("S1 & d3m4: strict per-component O_NOFOLLOW confined reader for adoption scan & load_skill/load_agent", { skip: linuxOnly }, () => {
    it("strictNoFollow rejects EVERY symlink (even in-folder symlinks, .github dir symlinks, and /proc/self/environ) in checkWorkspacePath and collects instructionText + skillFiles for regular files", async () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-s1-reader-")));
        const root = path.join(tmp, "root");
        const folder = path.join(root, "users", "alice");
        const outside = path.join(tmp, "outside-secret.txt");
        fs.mkdirSync(path.join(folder, ".github", "skills", "good-skill"), { recursive: true });
        fs.mkdirSync(path.join(folder, ".github", "skills", "evil-skill"), { recursive: true });
        fs.mkdirSync(path.join(folder, ".github", "agents"), { recursive: true });
        fs.writeFileSync(outside, "OUTSIDE_CANARY_SECRET_S1\n");
        fs.writeFileSync(path.join(folder, "AGENTS.md"), "GOOD_REGULAR_AGENTS\n");
        fs.writeFileSync(path.join(folder, "GEMINI.md"), "GOOD_REGULAR_GEMINI\n");
        fs.symlinkSync(outside, path.join(folder, "CLAUDE.md"));
        fs.symlinkSync("/proc/self/environ", path.join(folder, ".github", "copilot-instructions.md"));
        fs.writeFileSync(path.join(folder, ".github", "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\ndescription: good\n---\nGOOD_SKILL_BODY\n");
        fs.symlinkSync(outside, path.join(folder, ".github", "skills", "evil-skill", "SKILL.md"));
        fs.writeFileSync(path.join(folder, ".github", "agents", "real.agent.md"), "---\nname: real\n---\nREAL_BODY\n");
        fs.symlinkSync(path.join(folder, ".github", "agents", "real.agent.md"), path.join(folder, ".github", "agents", "in-folder-link.agent.md"));

        try {
            const res = await checkWorkspacePath({
                rootName: "home",
                rootPath: root,
                path: folder,
                collect: {
                    agents: true,
                    skills: true,
                    instructions: true,
                    folder: true,
                    instructionText: true,
                    skillContent: true,
                    strictNoFollow: true,
                },
            });
            assert.equal(res.ok, true);
            const rawJson = JSON.stringify(res.repo);
            assert.equal(rawJson.includes("OUTSIDE_CANARY_SECRET_S1"), false, "outside symlink must never be read");
            assert.equal(res.repo.instructionText?.some((t) => t.file === "AGENTS.md" && t.content.includes("GOOD_REGULAR_AGENTS")), true);
            assert.equal(res.repo.instructionText?.some((t) => t.file === "GEMINI.md" && t.content.includes("GOOD_REGULAR_GEMINI")), true);
            assert.equal(res.repo.instructionText?.some((t) => t.file === "CLAUDE.md"), false, "symlinked CLAUDE.md must be skipped");
            assert.equal(res.repo.instructionText?.some((t) => t.file === ".github/copilot-instructions.md"), false, "symlinked copilot-instructions.md must be skipped");
            // Regular skill adopted with its snapshotted content; symlinked evil-skill skipped without poisoning good-skill!
            assert.deepEqual(res.repo.skills, ["good-skill"]);
            assert.ok(res.repo.skillFiles?.["good-skill"]?.some((f) => f.relPath === "SKILL.md" && f.content.includes("GOOD_SKILL_BODY")));
            assert.equal(res.repo.skillFiles?.["evil-skill"], undefined);
            // Even an in-folder symlink agent is skipped under strictNoFollow (zero realpath-then-read)
            assert.deepEqual(res.repo.agents.map((a) => a.file), [".github/agents/real.agent.md"]);
            assert.ok(res.repo.skipped.some((s) => s.file === ".github/agents/in-folder-link.agent.md"));
            assert.ok(res.repo.skipped.some((s) => s.file === ".github/skills/evil-skill" || s.file === ".github/skills/evil-skill/SKILL.md"));
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("d3m4: readWorkspaceFiles with strictNoFollow=true refuses any symlink (including in-folder symlinks) for load_skill and load_agent", async () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-d3m4-")));
        const folder = path.join(tmp, "work");
        const outside = path.join(tmp, "outside.txt");
        fs.mkdirSync(path.join(folder, "skills", "good"), { recursive: true });
        fs.mkdirSync(path.join(folder, "skills", "linkdir-target"), { recursive: true });
        fs.writeFileSync(outside, "SECRET_D3M4\n");
        fs.writeFileSync(path.join(folder, "a.agent.md"), "---\nname: a\n---\nA_BODY\n");
        fs.symlinkSync(path.join(folder, "a.agent.md"), path.join(folder, "in-link.agent.md"));
        fs.symlinkSync(outside, path.join(folder, "out-link.agent.md"));
        fs.writeFileSync(path.join(folder, "skills", "good", "SKILL.md"), "---\nname: good\n---\nGOOD\n");
        fs.writeFileSync(path.join(folder, "skills", "linkdir-target", "SKILL.md"), "---\nname: ld\n---\nLD\n");
        fs.symlinkSync(path.join(folder, "skills", "linkdir-target"), path.join(folder, "skills", "linkdir"));
        try {
            const results = await readWorkspaceFiles([
                { kind: "agent", path: path.join(folder, "a.agent.md"), within: folder },
                { kind: "agent", path: path.join(folder, "in-link.agent.md"), within: folder },
                { kind: "agent", path: path.join(folder, "out-link.agent.md"), within: folder },
                { kind: "skill", path: path.join(folder, "skills", "good"), within: folder },
                { kind: "skill", path: path.join(folder, "skills", "linkdir"), within: folder },
            ], { strictNoFollow: true });
            assert.equal(results[0].ok, true);
            assert.equal(results[1].ok, false, "strictNoFollow must refuse even in-folder symlink");
            assert.equal(results[2].ok, false, "strictNoFollow must refuse outside symlink");
            assert.equal(results[3].ok, true);
            assert.equal(results[4].ok, false, "strictNoFollow must refuse symlinked skill directory");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
