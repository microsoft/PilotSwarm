import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 2x measured runtime for all child-process unit test files together (5.5 s Windows / 5.6 s Linux).
export const CHILD_PROCESS_TIMEOUT_MS = 12_000;

const SDK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = path.join(SDK_DIR, "test");
const UNIT_DIR = path.join(TEST_DIR, "unit");
const CHILD_PROCESS_RE = /\bfrom\s+["'](?:node:)?child_process["']|\b(?:require|import)\s*\(\s*["'](?:node:)?child_process["']\s*\)/;
const RELATIVE_IMPORT_RE = /(?:from|import)\s+["'](\.[^"']+)["']|require\s*\(\s*["'](\.[^"']+)["']\s*\)/g;

export function usesChildProcess(filePath, rootDir = TEST_DIR, cache = new Map(), visiting = new Set()) {
    const resolved = path.resolve(filePath);
    if (cache.has(resolved)) return cache.get(resolved);
    if (visiting.has(resolved) || !fs.existsSync(resolved)) return false;
    visiting.add(resolved);
    const source = fs.readFileSync(resolved, "utf8");
    let found = CHILD_PROCESS_RE.test(source);
    if (!found) {
        for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
            const target = path.resolve(path.dirname(resolved), match[1] ?? match[2]);
            const rel = path.relative(rootDir, target);
            if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
            if (usesChildProcess(target, rootDir, cache, visiting)) { found = true; break; }
        }
    }
    visiting.delete(resolved);
    cache.set(resolved, found);
    return found;
}

export function partitionUnitTests(files, rootDir = TEST_DIR) {
    const cache = new Map(), childProcess = [], regular = [];
    for (const file of files) (usesChildProcess(file, rootDir, cache) ? childProcess : regular).push(file);
    return { childProcess, regular };
}

function runBatch(files, extraArgs = []) {
    if (files.length === 0) return 0;
    const rel = files.map((file) => path.relative(SDK_DIR, file));
    const result = spawnSync(process.execPath, ["--test", ...extraArgs, ...rel], { cwd: SDK_DIR, stdio: "inherit" });
    return result.status ?? 1;
}

function main() {
    const requested = process.argv.slice(2).map((arg) => path.resolve(SDK_DIR, arg));
    const all = requested.length > 0 ? requested : fs.readdirSync(UNIT_DIR).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => path.join(UNIT_DIR, name));
    const { childProcess, regular } = partitionUnitTests(all);
    const cpStatus = runBatch(childProcess, [`--test-timeout=${CHILD_PROCESS_TIMEOUT_MS}`]);
    const regularStatus = runBatch(regular);
    process.exitCode = cpStatus !== 0 ? cpStatus : regularStatus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
