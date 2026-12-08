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

test("the web build runs the check", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(webDir, "../package.json"), "utf8"));
    assert.match(pkg.scripts["build:web"], /vite\.js build && node scripts\/check-dist\.mjs$/);
});
