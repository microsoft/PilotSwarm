// Packs each published package exactly as npm would and checks that the packed output is self-contained: every
// relative import, every self-reference through the package's own exports, and every exports/bin/main target must
// resolve to a file inside the tarball. Unit tests run from the source tree, so a module missing from "files" is
// otherwise only found when a deployed image fails to start.
// Run after `npm run build`: node --test scripts/test/package-relative-imports.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

const PACKAGES = [
    { dir: "packages/sdk", required: ["dist/index.js", "api/index.js"] },
    { dir: "packages/horizon-store", required: ["dist/src/index.js"] },
    { dir: "packages/app", required: ["web/server.js", "web/runtime.js", "web/dist/index.html", "mcp/dist/bin/pilotswarm-mcp.js"] },
];

const SCANNED = /\.(?:js|mjs|cjs)$/;
const CANDIDATE_SUFFIXES = ["", ".js", ".mjs", ".cjs", ".json", "/index.js", "/index.mjs"];
const SPECIFIER_PATTERNS = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
    /\bimport\s*(['"])([^'"\n]+)\1/g,
    /\bimport\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g,
];

// Whole-line comments only: stripping /* ... */ spans would also eat code between glob strings such as "dist/**/*".
function withoutComments(source) {
    return source.replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, "");
}

export function importSpecifiers(source) {
    const text = withoutComments(source);
    const found = new Set();
    for (const pattern of SPECIFIER_PATTERNS) {
        for (const match of text.matchAll(pattern)) found.add(match[2]);
    }
    return [...found];
}

function isFile(candidate) {
    return existsSync(candidate) && statSync(candidate).isFile();
}

function inside(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function resolvesInside(root, fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier.split(/[?#]/)[0]);
    if (!inside(root, base)) return false;
    return CANDIDATE_SUFFIXES.some(suffix => isFile(base + suffix));
}

function exportTarget(entry) {
    if (typeof entry === "string") return entry;
    if (entry && typeof entry === "object") {
        for (const condition of ["import", "node", "default", "require"]) {
            const target = exportTarget(entry[condition]);
            if (target) return target;
        }
    }
    return null;
}

function exportsMap(manifest) {
    const { exports } = manifest;
    if (!exports) return manifest.main ? { ".": manifest.main } : {};
    if (typeof exports === "string" || Object.keys(exports).every(key => !key.startsWith("."))) return { ".": exports };
    return exports;
}

function selfReferenceTarget(manifest, specifier) {
    const subpath = specifier === manifest.name ? "." : "." + specifier.slice(manifest.name.length);
    return exportTarget(exportsMap(manifest)[subpath]);
}

async function listFiles(root, current = root) {
    const files = [];
    for (const entry of await readdir(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) files.push(...await listFiles(root, full));
        else if (entry.isFile()) files.push(full);
    }
    return files;
}

export async function packedOutputProblems(root) {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    const problems = [];
    const declared = [];
    for (const [subpath, entry] of Object.entries(exportsMap(manifest))) declared.push([`exports ${subpath}`, exportTarget(entry)]);
    const bin = typeof manifest.bin === "string" ? { [manifest.name]: manifest.bin } : manifest.bin || {};
    for (const [name, target] of Object.entries(bin)) declared.push([`bin ${name}`, target]);
    if (manifest.main) declared.push(["main", manifest.main]);
    for (const [label, target] of declared) {
        if (!target || !isFile(path.resolve(root, target))) problems.push(`${label} -> ${target}`);
    }
    for (const file of await listFiles(root)) {
        if (!SCANNED.test(file)) continue;
        const relativeFile = path.relative(root, file).split(path.sep).join("/");
        for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
            if (specifier.startsWith("./") || specifier.startsWith("../")) {
                if (!resolvesInside(root, file, specifier)) problems.push(`${relativeFile} -> ${specifier}`);
            } else if (specifier === manifest.name || specifier.startsWith(manifest.name + "/")) {
                const target = selfReferenceTarget(manifest, specifier);
                if (!target || !isFile(path.resolve(root, target))) problems.push(`${relativeFile} -> ${specifier}`);
            }
        }
    }
    return problems.sort();
}

async function packAndExtract(packageDir, destination) {
    const { stdout } = await execute("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", destination], {
        cwd: packageDir, maxBuffer: 16_000_000,
    });
    const [{ filename }] = JSON.parse(stdout);
    const extracted = path.join(destination, "extracted");
    await mkdir(extracted);
    await execute("tar", ["-xzf", path.join(destination, path.basename(filename)), "-C", extracted]);
    return path.join(extracted, "package");
}

for (const { dir, required } of PACKAGES) {
    test(`packed ${dir} resolves every relative import, self-reference and entry point inside the tarball`, { timeout: 120_000 }, async t => {
        const destination = await mkdtemp(path.join(os.tmpdir(), "pilotswarm-pack-imports-"));
        t.after(() => rm(destination, { recursive: true, force: true }));
        const root = await packAndExtract(path.join(repoRoot, dir), destination);
        const missingBuild = required.filter(file => !isFile(path.join(root, file)));
        assert.deepEqual(missingBuild, [], `the packed output lacks required files; run npm run build first`);
        assert.deepEqual(await packedOutputProblems(root), []);
    });
}

test("the import scanner finds static, re-export, side-effect, dynamic and require specifiers and ignores comments", () => {
    const source = [
        "import { a } from \"./a.js\";",
        "import {\n  b,\n  c,\n} from './b.js';",
        "export { d } from \"../d.js\";",
        "import \"./side-effect.js\";",
        "const e = await import(\"./e.js\");",
        "const f = require('./f.cjs');",
        "// import { g } from \"./commented.js\";",
        "/* import \"./block.js\" */",
        "const url = \"https://example.invalid/x\"; import { h } from \"./h.js\";",
    ].join("\n");
    assert.deepEqual(importSpecifiers(source).sort(), ["../d.js", "./a.js", "./b.js", "./e.js", "./f.cjs", "./h.js", "./side-effect.js"]);
});
