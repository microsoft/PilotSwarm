#!/usr/bin/env node
// Fails when the built portal is not self-consistent: dist/index.html must
// exist, load at least one /assets/ script, and every /assets/ file it names
// must exist in dist/assets/. A dist that mixes files from two builds passes
// Vite but serves a blank page.
//
// Usage: node scripts/check-dist.mjs [distDir]   (default: ../dist)

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ASSET_REF = /\b(?:src|href)\s*=\s*["'](\/assets\/[^"'?#]+)/gi;
const ASSET_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["']\/assets\//i;

export function findMissingDistAssets(distDir) {
    const indexPath = path.join(distDir, "index.html");
    if (!fs.existsSync(indexPath)) {
        throw new Error(`${indexPath} is missing; run the web build first.`);
    }
    const html = fs.readFileSync(indexPath, "utf8");
    if (!ASSET_SCRIPT.test(html)) {
        throw new Error(`${indexPath} loads no /assets/ script.`);
    }
    const refs = new Set([...html.matchAll(ASSET_REF)].map((m) => m[1]));
    return [...refs].filter((ref) => !fs.existsSync(path.join(distDir, ref)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
