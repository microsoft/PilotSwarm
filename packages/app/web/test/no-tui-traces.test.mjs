import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");

const SELF_PATH = "packages/app/web/test/no-tui-traces.test.mjs";
const ARCHIVE_BRANCH_REF = /waldemort\\?\/archive-tui-and-legacy-orchestrations/g;

function isExemptPath(relPath) {
    if (relPath === SELF_PATH) return true;
    if (relPath === "CHANGELOG.md") return true;
    if (relPath === "package-lock.json") return true;
    if (relPath === "packages/sdk/src/cms-migrations.ts") return true;
    if (relPath.startsWith("packages/sdk/src/migrations/")) return true;
    if (relPath.startsWith("packages/sdk/src/orchestration_1_0_")) return true;
    return false;
}

function isLikelyBinary(buf) {
    const len = Math.min(buf.length, 4096);
    for (let i = 0; i < len; i++) {
        if (buf[i] === 0) return true;
    }
    return false;
}

function listTrackedFiles() {
    const out = execFileSync("git", ["ls-files", "-z"], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
    });
    return out.split("\0").filter(Boolean);
}

test("repository has zero tracked file paths matching /tui/i", () => {
    const files = listTrackedFiles().filter((f) => f !== SELF_PATH);
    const matchingPaths = files.filter((f) => /tui/i.test(f));
    assert.deepEqual(
        matchingPaths,
        [],
        `Found tracked file paths matching /tui/i:\n${matchingPaths.join("\n")}`,
    );
});

test("repository has zero TUI token traces outside exempted historical files", () => {
    const files = listTrackedFiles().filter((f) => !isExemptPath(f));
    // Case-insensitive token/word/phrase check plus case-sensitive camelCase (e.g. resolveTuiColor, startTuiApp) and retired Ink/CLI/SSH/doc traces.
    const forbiddenCI = /(?:^|[^a-z])tui(?![a-z])|TUI_|terminal[\s-]+ui|PORTAL_TUI_MODE|startTuiApp|pilotswarm-tui\.sh|ssh\s+-p\s+2222|:2222\b|sshd_config|sshd\.log|SSH-launched\s+portal|\.\/(?:scripts\/)?run\.sh\b|PILOTSWARM_SSH_PASSWORD|807cdf40-b228-41c1-bfe2-8100230544c9|palette\.js|marked-terminal|_screenDirty|keybindings\.md|\bshipped\s+UIs\b|\b(?:browser\s+|web\s+)?portal\s+(?:and|or|\+|\/)\s+(?:the\s+)?(?:browser\s+|web\s+)?portal\b/i;
    const forbiddenCS = /(?<=[a-z])Tui|\bInk\b|\bpilotswarm\s+(?:local|remote)\b/;
    const hits = [];

    for (const relPath of files) {
        const fullPath = path.join(repoRoot, relPath);
        if (!fs.existsSync(fullPath)) continue;
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        const buf = fs.readFileSync(fullPath);
        if (isLikelyBinary(buf)) continue;
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
            const sanitized = lines[idx].replace(ARCHIVE_BRANCH_REF, "");
            if (forbiddenCI.test(sanitized) || forbiddenCS.test(sanitized)) {
                hits.push(`${relPath}:${idx + 1}: ${lines[idx].trim().slice(0, 140)}`);
                if (hits.length >= 100) break;
            }
        }
        if (hits.length >= 100) break;
    }

    assert.deepEqual(
        hits,
        [],
        `Found forbidden TUI traces (showing up to 100):\n${hits.join("\n")}`,
    );
});

test("ink is removed from packages/app/package.json and package-lock.json", () => {
    const appPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/app/package.json"), "utf8"));
    assert.equal(appPkg.dependencies?.ink, undefined, "packages/app/package.json dependencies must not contain ink");
    assert.equal(appPkg.devDependencies?.ink, undefined, "packages/app/package.json devDependencies must not contain ink");

    const lockfile = JSON.parse(fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
    assert.equal(
        lockfile.packages?.["node_modules/ink"],
        undefined,
        "package-lock.json must not contain node_modules/ink",
    );
    assert.equal(
        lockfile.packages?.["packages/app"]?.dependencies?.ink,
        undefined,
        "package-lock.json packages/app entry must not depend on ink",
    );
});
