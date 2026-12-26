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

    // 1,870,000: main was at 1,845,393 bytes when canvas comments landed. Comments add about 14 KB of startup code that
    // must load eagerly (the controller's comment operations, the socket and route plumbing, and the pane shell); the
    // comment layer and UI core's comment model are lazy chunks.
    assert.ok(
        totalRawBytes < 1_870_000,
        `Expected eager startup JS raw bytes < 1,870,000 (down from 2,528,196 baseline; main 1,845,393 plus about 14 KB of eager canvas comment code), got ${totalRawBytes} (${eagerFiles.join(", ")})`,
    );
});
