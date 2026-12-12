#!/usr/bin/env node
// The AppHost's `build` resource: runs `npm run build` from the repository
// root when the build outputs are missing or a package source file changed
// since the last successful build, and otherwise exits at once.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BUILD_OUTPUTS = ["packages/sdk/dist/index.js", "packages/sdk/dist/telemetry.js", "packages/horizon-store/dist/src/index.js", "packages/app/web/dist/index.html"];
const STAMP = ".tmp/aspire/build-stamp";

export function sourceStamp(inputs, stat) {
    const hash = createHash("sha256");
    for (const file of inputs.sort()) {
        const info = stat(file);
        if (info) hash.update(JSON.stringify([file, info.size, info.mtimeMs]));
    }
    return hash.digest("hex");
}

/** Tracked and new, non-ignored package sources; `undefined` without git. */
export function sourceFiles(root) {
    const result = spawnSync("git", ["ls-files", "-zco", "--exclude-standard", "--", "packages", "package.json", "package-lock.json"],
        { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) return undefined;
    return result.stdout.split("\0").filter((file) => file && !/(^|\/)(test|docs)\//.test(file) && !file.endsWith(".md"));
}

function main() {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const stamp = path.join(root, STAMP);
    const inputs = sourceFiles(root);
    const signature = inputs && sourceStamp(inputs, file => statSync(path.join(root, file), { throwIfNoEntry: false }));
    if (signature && existsSync(stamp) && readFileSync(stamp, "utf8") === signature
        && BUILD_OUTPUTS.every(file => existsSync(path.join(root, file)))) {
        console.log("The build is current.");
        return;
    }
    console.log("Building PilotSwarm.");
    const result = spawnSync("npm run build", { cwd: root, stdio: "inherit", shell: true });
    if (result.status !== 0) process.exit(result.status ?? 1);
    if (!BUILD_OUTPUTS.every((file) => existsSync(path.join(root, file)))) {
        console.error(`The build finished without ${BUILD_OUTPUTS.join(" and ")}. Run npm ci first.`);
        process.exit(1);
    }
    if (signature) {
        mkdirSync(path.dirname(stamp), { recursive: true });
        writeFileSync(stamp, signature);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
