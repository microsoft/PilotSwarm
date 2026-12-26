#!/usr/bin/env node
// Fails when the built portal is not self-consistent: dist/index.html must
// exist, load at least one assets/ script, and every assets/ file it names
// must exist in dist/assets/. References may be written /assets/, ./assets/
// or assets/. A dist that mixes files from two builds passes Vite but serves
// a blank page.
//
// Usage: node scripts/check-dist.mjs [distDir]   (default: ../dist)
// Installed package: pilotswarm-check-web-dist [distDir] checks the package's
// own web/dist by default; import { findMissingDistAssets } from
// "pilotswarm/web/check-dist" for a programmatic check.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ASSET_REF = /<(script|link)\b[^>]*?\b(?:src|href)\s*=\s*["'](?:\/|\.\/)?(assets\/[^"'?#]+)/gi;

const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

export function findMissingDistAssets(distDir) {
    const indexPath = path.join(distDir, "index.html");
    if (!isFile(indexPath)) {
        throw new Error(`${indexPath} is missing; run the web build first.`);
    }
    const html = fs.readFileSync(indexPath, "utf8");
    const matches = [...html.matchAll(ASSET_REF)];
    if (!matches.some((m) => m[1].toLowerCase() === "script")) {
        throw new Error(`${indexPath} loads no /assets/ script.`);
    }
    const refs = new Set(matches.map((m) => `/${m[2]}`));
    return [...refs].filter((ref) => !isFile(path.join(distDir, ref)));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const distDir = path.resolve(process.argv[2] ?? fileURLToPath(new URL("../dist", import.meta.url)));
    try {
        const missing = findMissingDistAssets(distDir);
        if (missing.length > 0) {
            console.error(`${distDir}/index.html names files that are not in the build:`);
            for (const ref of missing) console.error(`  ${ref}`);
            process.exit(1);
        }
    } catch (err) {
        console.error(err.message);
        process.exit(1);
    }
}
