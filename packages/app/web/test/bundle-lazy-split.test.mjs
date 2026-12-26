import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../dist");
const indexPath = path.join(distDir, "index.html");

function collectEagerJsFiles(html) {
    const files = new Set();
    for (const m of html.matchAll(/<script\b[^>]*\bsrc="\/assets\/([^"]+\.js)"/gi)) {
        files.add(m[1]);
    }
    for (const m of html.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="\/assets\/([^"]+\.js)"/gi)) {
        files.add(m[1]);
    }
    return [...files];
}

test("built index.html splits heavy lazy surfaces out of eager startup chunks", () => {
    assert.ok(fs.existsSync(indexPath), `Missing built ${indexPath} — run npm run build:web --workspace=pilotswarm first`);
    const html = fs.readFileSync(indexPath, "utf8");
    const eagerFiles = collectEagerJsFiles(html);
    assert.ok(eagerFiles.length > 0, "Expected at least one eager JS asset in dist/index.html");

    for (const forbidden of ["msal", "dagre", "marked", "dompurify"]) {
        assert.ok(
            !html.toLowerCase().includes(forbidden),
            `dist/index.html must not eagerly reference ${forbidden} chunk`,
        );
    }

    let totalRawBytes = 0;
    for (const file of eagerFiles) {
        const fullPath = path.join(distDir, "assets", file);
        assert.ok(fs.existsSync(fullPath), `Missing eager asset ${fullPath}`);
        const content = fs.readFileSync(fullPath, "utf8");
        totalRawBytes += Buffer.byteLength(content, "utf8");
        assert.ok(
            !content.includes("PublicClientApplication"),
            `Eager asset ${file} must not bundle @azure/msal-browser (PublicClientApplication)`,
        );
        assert.ok(
            !content.includes("DOMPurify"),
            `Eager asset ${file} must not bundle DOMPurify`,
        );
    }

    assert.ok(
        totalRawBytes < 1_925_000,
        `Expected eager startup JS raw bytes < 1,925,000 (down from 2,528,196 baseline; raised from 1,850,000 for the Run-as-me identity UI and the webhooks admin UI), got ${totalRawBytes} (${eagerFiles.join(", ")})`,
    );
});
