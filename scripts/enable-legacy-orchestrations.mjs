#!/usr/bin/env node
/**
 * Extract retired session orchestration handlers (1.0.26..1.0.81) from the
 * immutable archive branch and activate them in packages/sdk so operators can
 * build a one-off legacy-enabled worker image to drain pre-1.0.82 sessions.
 *
 * Usage:
 *   node scripts/enable-legacy-orchestrations.mjs [options]
 *
 * Options:
 *   --ref <git-ref>      Archive branch, tag, or commit SHA
 *                        (default: waldemort/archive-tui-and-legacy-orchestrations)
 *   --min <1.0.N>        Oldest orchestration version to restore (default: 1.0.47, min: 1.0.26)
 *   --max <1.0.N>        Newest retired version to restore (default: 1.0.81, max: 1.0.81)
 *   --repo-root <path>   Repository root to modify (default: parent of scripts/)
 *   --dry-run            Print planned changes without modifying files
 *   --help, -h           Show this help message
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ARCHIVE_REF = "waldemort/archive-tui-and-legacy-orchestrations";
const DEFAULT_MIN_VERSION = "1.0.47";
const DEFAULT_MAX_VERSION = "1.0.81";
const MIN_ARCHIVE_PATCH = 26;
const MAX_ARCHIVE_PATCH = 81;
const LEGACY_LIFECYCLE_ACTIVITY_MAX_PATCH = 57;
const VERSION_RE = /^1\.0\.(0|[1-9]\d*)$/;

function printHelp() {
    console.log(`Usage:
  node scripts/enable-legacy-orchestrations.mjs [options]

Options:
  --ref <git-ref>      Archive ref (default: ${DEFAULT_ARCHIVE_REF})
  --min <1.0.N>        Oldest version to restore (default: ${DEFAULT_MIN_VERSION}, min: 1.0.${MIN_ARCHIVE_PATCH})
  --max <1.0.N>        Newest retired version to restore (default: ${DEFAULT_MAX_VERSION}, max: 1.0.${MAX_ARCHIVE_PATCH})
  --repo-root <path>   Repository root (default: auto-detected from script path)
  --dry-run            Show planned changes without writing files
  --help, -h           Show help

Next steps after running:
  npm run build --workspace=pilotswarm-sdk
  npm run build
`);
}

function parsePatch(label, value) {
    const match = VERSION_RE.exec(String(value || "").trim());
    if (!match) {
        throw new Error(`Invalid ${label} version '${value}': expected 1.0.<N> (e.g. 1.0.47).`);
    }
    const patch = Number(match[1]);
    if (!Number.isSafeInteger(patch) || patch < MIN_ARCHIVE_PATCH || patch > MAX_ARCHIVE_PATCH) {
        throw new Error(
            `Out-of-range ${label} version '${value}': supported archive range is 1.0.${MIN_ARCHIVE_PATCH}..1.0.${MAX_ARCHIVE_PATCH}.`,
        );
    }
    return patch;
}

function parseArgs(argv) {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const opts = {
        ref: DEFAULT_ARCHIVE_REF,
        min: DEFAULT_MIN_VERSION,
        max: DEFAULT_MAX_VERSION,
        repoRoot: path.resolve(scriptDir, ".."),
        dryRun: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") {
            opts.help = true;
        } else if (arg === "--dry-run") {
            opts.dryRun = true;
        } else if (arg === "--ref" && argv[i + 1]) {
            opts.ref = argv[++i];
        } else if (arg.startsWith("--ref=")) {
            opts.ref = arg.slice("--ref=".length);
        } else if (arg === "--min" && argv[i + 1]) {
            opts.min = argv[++i];
        } else if (arg.startsWith("--min=")) {
            opts.min = arg.slice("--min=".length);
        } else if (arg === "--max" && argv[i + 1]) {
            opts.max = argv[++i];
        } else if (arg.startsWith("--max=")) {
            opts.max = arg.slice("--max=".length);
        } else if (arg === "--repo-root" && argv[i + 1]) {
            opts.repoRoot = path.resolve(argv[++i]);
        } else if (arg.startsWith("--repo-root=")) {
            opts.repoRoot = path.resolve(arg.slice("--repo-root=".length));
        } else {
            throw new Error(`Unknown or incomplete argument: ${arg}`);
        }
    }
    return opts;
}

function git(repoRoot, args, encoding = "utf8") {
    return execFileSync("git", args, {
        cwd: repoRoot,
        encoding,
        stdio: ["ignore", "pipe", "pipe"],
    });
}

function resolveArchiveCommit(repoRoot, ref) {
    const candidates = [ref, `refs/heads/${ref}`, `refs/remotes/origin/${ref}`];
    for (const candidate of candidates) {
        try {
            const sha = git(repoRoot, ["rev-parse", "--verify", `${candidate}^{commit}`]).trim();
            if (sha) return { sha, resolvedRef: candidate };
        } catch {
            // Try next candidate
        }
    }
    throw new Error(
        `Archive ref '${ref}' was not found locally. Fetch it first with:\n` +
        `  git fetch origin ${ref}`,
    );
}

function listArchiveFilesForPatch(repoRoot, sha, patch) {
    const singleFile = `packages/sdk/src/orchestration_1_0_${patch}.ts`;
    const dirPath = `packages/sdk/src/orchestration_1_0_${patch}`;
    const listed = git(repoRoot, ["ls-tree", "-r", "--name-only", sha, singleFile, dirPath])
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (listed.length === 0) {
        throw new Error(`Archive commit ${sha} does not contain orchestration 1.0.${patch} (${singleFile} or ${dirPath}/).`);
    }
    const isDirectory = listed.some((file) => file.startsWith(`${dirPath}/`));
    return { files: listed, isDirectory };
}

function extractBetween(text, startMarker, endMarker, label) {
    const start = text.indexOf(startMarker);
    if (start < 0) throw new Error(`Could not locate start marker for ${label} in archive session-proxy.ts.`);
    const end = text.indexOf(endMarker, start);
    if (end < 0) throw new Error(`Could not locate end marker for ${label} in archive session-proxy.ts.`);
    return text.slice(start, end);
}

function patchSessionProxyForLegacyActivities(repoRoot, sha, dryRun) {
    const proxyRel = "packages/sdk/src/session-proxy.ts";
    const proxyAbs = path.join(repoRoot, proxyRel);
    let current = fs.readFileSync(proxyAbs, "utf8");

    if (
        current.includes('runtime.registerActivity("dehydrateSession"')
        && current.includes('runtime.registerActivity("needsHydrationSession"')
        && current.includes('runtime.registerActivity("checkpointSession"')
    ) {
        return { changed: false, note: "legacy lifecycle activities already present" };
    }

    const archived = git(repoRoot, ["show", `${sha}:${proxyRel}`]);

    // 1. Restore helper functions required by dehydrateSession and checkpointSession
    if (!current.includes("function isMissingDehydrateSnapshotErrorMessage(")) {
        const helper = extractBetween(
            archived,
            "function isMissingDehydrateSnapshotErrorMessage(",
            "function buildUnrecoverableSessionLossMessage(",
            "isMissingDehydrateSnapshotErrorMessage",
        );
        const anchor = "function buildUnrecoverableSessionLossMessage(";
        if (!current.includes(anchor)) {
            throw new Error(`Missing anchor '${anchor}' in ${proxyRel}.`);
        }
        current = current.replace(anchor, `${helper}${anchor}`);
    }

    if (!current.includes("async function tryReadSnapshotSizeBytes(")) {
        const helper = extractBetween(
            archived,
            "async function tryReadSnapshotSizeBytes(",
            "// ─── SessionProxy",
            "tryReadSnapshotSizeBytes",
        );
        const anchor = "// ─── SessionProxy";
        if (!current.includes(anchor)) {
            throw new Error(`Missing anchor '${anchor}' in ${proxyRel}.`);
        }
        current = current.replace(anchor, `${helper}${anchor}`);
    }

    // 2. Restore proxy methods dehydrate(), needsHydration(), checkpoint() on createSessionProxy
    if (!current.includes('dehydrate(reason: string, eventData?: Record<string, unknown>)')) {
        const dehydrateMethod = extractBetween(
            archived,
            "        dehydrate(reason: string, eventData?: Record<string, unknown>) {",
            "        hydrate() {",
            "SessionProxy.dehydrate",
        );
        const hydrateAnchor = "        hydrate() {";
        if (!current.includes(hydrateAnchor)) {
            throw new Error(`Missing anchor '${hydrateAnchor}' in ${proxyRel}.`);
        }
        current = current.replace(hydrateAnchor, `${dehydrateMethod}${hydrateAnchor}`);
    }

    if (!current.includes("        needsHydration() {")) {
        const needsHydrationMethod = extractBetween(
            archived,
            "        needsHydration() {",
            "        destroy() {",
            "SessionProxy.needsHydration",
        );
        const destroyAnchor = "        destroy() {";
        if (!current.includes(destroyAnchor)) {
            throw new Error(`Missing anchor '${destroyAnchor}' in ${proxyRel}.`);
        }
        current = current.replace(destroyAnchor, `${needsHydrationMethod}${destroyAnchor}`);
    }

    if (!current.includes("        checkpoint() {")) {
        const checkpointMethod = extractBetween(
            archived,
            "        checkpoint() {",
            "        /**\n         * Stop-turn fast-path interrupt:",
            "SessionProxy.checkpoint",
        );
        const abortAnchor = "        /**\n         * Stop-turn fast-path interrupt:";
        if (!current.includes(abortAnchor)) {
            throw new Error(`Missing anchor for SessionProxy.checkpoint in ${proxyRel}.`);
        }
        current = current.replace(abortAnchor, `${checkpointMethod}${abortAnchor}`);
    }

    // 3. Restore dehydrateSession and needsHydrationSession registrations before hydrateSession
    if (!current.includes('runtime.registerActivity("dehydrateSession"')) {
        const dehydrateAndNeedsBlock = extractBetween(
            archived,
            "    // ── dehydrateSession ────────────────────────────────────",
            "    // ── hydrateSession ──────────────────────────────────────",
            "dehydrateSession/needsHydrationSession activities",
        );
        const hydrateRegAnchor = "    // ── hydrateSession ──────────────────────────────────────";
        if (!current.includes(hydrateRegAnchor)) {
            throw new Error(`Missing anchor '${hydrateRegAnchor}' in ${proxyRel}.`);
        }
        current = current.replace(hydrateRegAnchor, `${dehydrateAndNeedsBlock}${hydrateRegAnchor}`);
    }

    // 4. Restore checkpointSession registration before listModels
    if (!current.includes('runtime.registerActivity("checkpointSession"')) {
        const checkpointBlock = extractBetween(
            archived,
            "    // ── checkpointSession ───────────────────────────────────",
            "    // ── listModels ──────────────────────────────────────────",
            "checkpointSession activity",
        );
        const listModelsAnchor = "    // ── listModels ──────────────────────────────────────────";
        if (!current.includes(listModelsAnchor)) {
            throw new Error(`Missing anchor '${listModelsAnchor}' in ${proxyRel}.`);
        }
        current = current.replace(listModelsAnchor, `${checkpointBlock}${listModelsAnchor}`);
    }

    if (!dryRun) {
        fs.writeFileSync(proxyAbs, current, "utf8");
    }
    return { changed: true, note: "restored dehydrateSession, needsHydrationSession, checkpointSession" };
}

function updateOrchestrationVersionFloor(repoRoot, minPatch, dryRun) {
    const versionRel = "packages/sdk/src/orchestration-version.ts";
    const versionAbs = path.join(repoRoot, versionRel);
    const current = fs.readFileSync(versionAbs, "utf8");
    const floorRe = /^export const DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION = "1\.0\.\d+";$/m;
    if (!floorRe.test(current)) {
        throw new Error(`Could not find DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION in ${versionRel}.`);
    }
    const updated = current.replace(
        floorRe,
        `export const DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION = "1.0.${minPatch}";`,
    );
    if (!dryRun) {
        fs.writeFileSync(versionAbs, updated, "utf8");
    }
    return `1.0.${minPatch}`;
}

function rewriteOrchestrationRegistry(repoRoot, restoredVersions, dryRun) {
    const registryRel = "packages/sdk/src/orchestration-registry.ts";
    const registryAbs = path.join(repoRoot, registryRel);
    const current = fs.readFileSync(registryAbs, "utf8");

    // Preserve the existing retained (>= 1.0.82) imports & entries and sentinel tail.
    const latestImportMatch = current.match(
        /import \{ durableSessionOrchestration_1_0_(\d+) \} from "\.\/orchestration\/index\.js";/,
    );
    if (!latestImportMatch) {
        throw new Error(`Could not detect latest handler import in ${registryRel}.`);
    }
    const latestPatch = Number(latestImportMatch[1]);

    // Collect already-retained directory versions >= 82 up to latestPatch - 1
    const retainedEntries = [];
    for (let p = 82; p < latestPatch; p += 1) {
        const dirPath = path.join(repoRoot, `packages/sdk/src/orchestration_1_0_${p}/index.ts`);
        if (fs.existsSync(dirPath)) {
            retainedEntries.push({ patch: p, isDirectory: true });
        }
    }

    const byPatch = new Map();
    for (const item of restoredVersions) byPatch.set(item.patch, item);
    for (const item of retainedEntries) byPatch.set(item.patch, item);
    const ordered = [...byPatch.values()].sort((a, b) => a.patch - b.patch);

    const imports = ordered.map(({ patch, isDirectory }) => {
        const specifier = isDirectory
            ? `./orchestration_1_0_${patch}/index.js`
            : `./orchestration_1_0_${patch}.js`;
        return `import { durableSessionOrchestration_1_0_${patch} } from "${specifier}";`;
    });

    const registryLines = ordered.map(
        ({ patch }) => `    { version: "1.0.${patch}", handler: durableSessionOrchestration_1_0_${patch} },`,
    );

    const sentinelTailStart = current.indexOf("function createRetiredOrchestrationSentinel(");
    if (sentinelTailStart < 0) {
        throw new Error(`Could not locate sentinel builder in ${registryRel}.`);
    }
    const sentinelTail = current.slice(sentinelTailStart);

    const nextRegistry = [
        "import {",
        "    DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION,",
        "    DURABLE_SESSION_LATEST_VERSION,",
        "    DURABLE_SESSION_RETIRED_MIN_VERSION,",
        "    parseSessionOrchestrationPatch,",
        "    retiredSessionOrchestrationError,",
        '} from "./orchestration-version.js";',
        ...imports,
        `import { durableSessionOrchestration_1_0_${latestPatch} } from "./orchestration/index.js";`,
        "",
        'export const DURABLE_SESSION_ORCHESTRATION_NAME = "durable-session-v2";',
        'export { DURABLE_SESSION_LATEST_VERSION } from "./orchestration-version.js";',
        "",
        "export const DURABLE_SESSION_ORCHESTRATION_REGISTRY: ReadonlyArray<{",
        "    version: string;",
        "    handler: any;",
        "}> = [",
        ...registryLines,
        `    { version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_${latestPatch} },`,
        "];",
        "",
        sentinelTail,
    ].join("\n");

    if (!dryRun) {
        fs.writeFileSync(registryAbs, nextRegistry, "utf8");
    }
    return ordered.length + 1;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }

    const minPatch = parsePatch("--min", opts.min);
    const maxPatch = parsePatch("--max", opts.max);
    if (minPatch > maxPatch) {
        throw new Error(`--min (1.0.${minPatch}) must be <= --max (1.0.${maxPatch}).`);
    }

    const { sha, resolvedRef } = resolveArchiveCommit(opts.repoRoot, opts.ref);
    const restoredVersions = [];
    let extractedFileCount = 0;

    for (let patch = minPatch; patch <= maxPatch; patch += 1) {
        const { files, isDirectory } = listArchiveFilesForPatch(opts.repoRoot, sha, patch);
        restoredVersions.push({ patch, isDirectory });
        for (const relPath of files) {
            extractedFileCount += 1;
            if (!opts.dryRun) {
                const absPath = path.join(opts.repoRoot, relPath);
                fs.mkdirSync(path.dirname(absPath), { recursive: true });
                const content = git(opts.repoRoot, ["show", `${sha}:${relPath}`], "buffer");
                fs.writeFileSync(absPath, content);
            }
        }
    }

    let proxyResult = { changed: false, note: "not required for --min >= 1.0.58" };
    if (minPatch <= LEGACY_LIFECYCLE_ACTIVITY_MAX_PATCH) {
        proxyResult = patchSessionProxyForLegacyActivities(opts.repoRoot, sha, opts.dryRun);
    }

    const floorVersion = updateOrchestrationVersionFloor(opts.repoRoot, minPatch, opts.dryRun);
    const totalRegistered = rewriteOrchestrationRegistry(opts.repoRoot, restoredVersions, opts.dryRun);

    const mode = opts.dryRun ? "[dry-run] " : "";
    console.log(`${mode}Legacy orchestrations enabled from ${resolvedRef} (${sha.slice(0, 12)}):`);
    console.log(`  Restored range:      1.0.${minPatch}..1.0.${maxPatch} (${restoredVersions.length} versions, ${extractedFileCount} files)`);
    console.log(`  Compatibility floor: ${floorVersion}`);
    console.log(`  Active registry:     ${totalRegistered} registered versions`);
    console.log(`  Session proxy:       ${proxyResult.note}`);
    if (!opts.dryRun) {
        console.log("\nNext steps:");
        console.log("  npm run build --workspace=pilotswarm-sdk");
        console.log("  npm run build");
    }
}

try {
    main();
} catch (err) {
    console.error(`ERROR: ${err?.message || String(err)}`);
    process.exit(1);
}
