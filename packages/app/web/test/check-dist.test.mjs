/**
 * The built portal must be self-consistent: every /assets/ file that
 * dist/index.html loads must exist in dist/assets/.
 *
 * A package once shipped an index.html from an older build next to newer
 * assets. Its entry script returned 404, the portal loaded blank, and
 * /api/health stayed 200. These tests pin the check that now runs after
 * every web build.
 *
 * Run: node --test test/check-dist.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { findMissingDistAssets } from "../scripts/check-dist.mjs";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeDist(html, assets = []) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-web-dist-"));
    fs.mkdirSync(path.join(dir, "assets"));
    if (html !== null) fs.writeFileSync(path.join(dir, "index.html"), html);
    for (const file of assets) fs.writeFileSync(path.join(dir, "assets", file), "");
    return dir;
}

const page = (script, css) => `<!doctype html><html><head>
<script type="module" crossorigin src="/assets/${script}"></script>
<link rel="modulepreload" crossorigin href="/assets/react-Bq1.js">
<link rel="stylesheet" crossorigin href="/assets/${css}">
</head><body><div id="root"></div></body></html>`;

test("a consistent dist passes", () => {
    const dir = makeDist(page("index-B0tkvDPl.js", "index-x.css"), ["index-B0tkvDPl.js", "react-Bq1.js", "index-x.css"]);
    assert.deepEqual(findMissingDistAssets(dir), []);
});

test("an index.html from another build is caught, naming the missing file", () => {
    const dir = makeDist(page("index-YHK-Pyfn.js", "index-x.css"), ["index-B0tkvDPl.js", "react-Bq1.js", "index-x.css"]);
    assert.deepEqual(findMissingDistAssets(dir), ["/assets/index-YHK-Pyfn.js"]);
});

test("a missing index.html, or one that loads no script, is an error", () => {
    assert.throws(() => findMissingDistAssets(makeDist(null)), /index\.html/);
    assert.throws(
        () => findMissingDistAssets(makeDist("<html><body></body></html>")),
        /no \/assets\/ script/,
    );
});

test("a missing preload or stylesheet is caught", () => {
    const dir = makeDist(page("index-B0tkvDPl.js", "index-x.css"), ["index-B0tkvDPl.js"]);
    assert.deepEqual(findMissingDistAssets(dir).sort(), ["/assets/index-x.css", "/assets/react-Bq1.js"]);
});

test("tag and attribute names match in any case", () => {
    const dir = makeDist('<SCRIPT type="module" SRC="/assets/index-A.js"></SCRIPT>', []);
    assert.deepEqual(findMissingDistAssets(dir), ["/assets/index-A.js"]);
});

test("a directory at an asset path is not the asset", () => {
    const dir = makeDist(page("index-B0tkvDPl.js", "index-x.css"), ["react-Bq1.js", "index-x.css"]);
    fs.mkdirSync(path.join(dir, "assets", "index-B0tkvDPl.js"));
    assert.deepEqual(findMissingDistAssets(dir), ["/assets/index-B0tkvDPl.js"]);
});

test("a script src of bare /assets/ is not an entry script", () => {
    assert.throws(
        () => findMissingDistAssets(makeDist('<script type="module" src="/assets/"></script>')),
        /no \/assets\/ script/,
    );
});

test("relative ./assets/ and assets/ references are checked like /assets/ ones", () => {
    const html = `<script type="module" src="./assets/index-A.js"></script>
<link rel="stylesheet" href="assets/index-x.css">`;
    assert.deepEqual(findMissingDistAssets(makeDist(html, ["index-A.js", "index-x.css"])), []);
    assert.deepEqual(findMissingDistAssets(makeDist(html, [])).sort(), ["/assets/index-A.js", "/assets/index-x.css"]);
});

test("a relative assets/ script counts as the entry script", () => {
    assert.deepEqual(findMissingDistAssets(makeDist('<script type="module" src="assets/index-A.js"></script>', ["index-A.js"])), []);
});

test("a path that only ends in assets/ is not an asset reference", () => {
    assert.throws(
        () => findMissingDistAssets(makeDist('<script type="module" src="/static/assets/index-A.js"></script>')),
        /no \/assets\/ script/,
    );
});

const script = path.join(webDir, "scripts/check-dist.mjs");
const run = (file, dir) => spawnSync(process.execPath, [file, dir], { encoding: "utf8" });

test("the CLI exits 1 and names the missing file, 0 for a good dist", () => {
    const bad = run(script, makeDist(page("index-YHK-Pyfn.js", "index-x.css"), ["react-Bq1.js", "index-x.css"]));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /\/assets\/index-YHK-Pyfn\.js/);
    const good = run(script, makeDist(page("index-A.js", "index-x.css"), ["index-A.js", "react-Bq1.js", "index-x.css"]));
    assert.equal(good.status, 0, good.stderr);
});

test("the CLI runs when invoked through a symlinked directory", () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ps-web-link-")), "scripts");
    fs.symlinkSync(path.dirname(script), link);
    const bad = run(path.join(link, "check-dist.mjs"), makeDist(page("index-Z.js", "index-x.css"), []));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /\/assets\/index-Z\.js/);
});

test("the web build runs the check", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(webDir, "../package.json"), "utf8"));
    assert.match(pkg.scripts["build:web"], /vite\.js build && node scripts\/check-dist\.mjs$/);
});

const appDir = path.resolve(webDir, "..");
const appPkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));

test("the published package ships the checker and exposes it", () => {
    assert.ok(appPkg.files.includes("web/scripts/check-dist.mjs"), "files lists web/scripts/check-dist.mjs");
    assert.equal(appPkg.bin["pilotswarm-check-web-dist"], "./web/scripts/check-dist.mjs");
    assert.equal(appPkg.exports["./web/check-dist"], "./web/scripts/check-dist.mjs");
});

test("npm pack includes the checker", () => {
    const packed = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: appDir, encoding: "utf8", shell: process.platform === "win32" });
    assert.equal(packed.status, 0, packed.stderr);
    const files = JSON.parse(packed.stdout)[0].files.map((f) => f.path);
    assert.ok(files.includes("web/scripts/check-dist.mjs"), "packed files include web/scripts/check-dist.mjs");
});

test("a consumer imports the checker by its package export", async () => {
    const mod = await import("pilotswarm/web/check-dist");
    assert.equal(mod.findMissingDistAssets, findMissingDistAssets);
});
