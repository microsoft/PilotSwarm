// Issue #529: both .ps-share-overlay dialogs (Manage session and Link copied)
// must portal to document.body, stack above MoA dialogs and below tooltips,
// and follow the phone visual viewport and top/bottom safe-area insets.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WEB_APP = readFileSync(fileURLToPath(new URL("../../ui/react/src/web-app.js", import.meta.url)), "utf8");
const APP = readFileSync(fileURLToPath(new URL("../src/App.jsx", import.meta.url)), "utf8");
const CSS = readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8");
const MOA_CSS = readFileSync(fileURLToPath(new URL("../src/moa/moa.css", import.meta.url)), "utf8");

function rulesFor(css, selector) {
    const out = [];
    const needle = selector + " {";
    for (let i = css.indexOf(needle); i !== -1; i = css.indexOf(needle, i + 1)) {
        const before = css[i - 1];
        if (before && /[\w.-]/.test(before)) continue;
        out.push(css.slice(i, css.indexOf("}", i) + 1));
    }
    return out;
}

function zIndexOf(css, selector) {
    const match = rulesFor(css, selector).map((body) => body.match(/z-index:\s*(\d+)/)).find(Boolean);
    assert.ok(match, `${selector} z-index not found`);
    return Number(match[1]);
}

function functionBody(source, name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start !== -1, `function ${name} not found`);
    let parenDepth = 0;
    let sigEnd = -1;
    for (let i = source.indexOf("(", start); i < source.length; i += 1) {
        if (source[i] === "(") parenDepth += 1;
        else if (source[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) { sigEnd = i; break; }
        }
    }
    assert.ok(sigEnd !== -1, `unterminated signature for ${name}`);
    const bodyStart = source.indexOf("{", sigEnd);
    assert.ok(bodyStart !== -1, `body not found for ${name}`);
    let depth = 0;
    for (let i = bodyStart; i < source.length; i += 1) {
        if (source[i] === "{") depth += 1;
        else if (source[i] === "}") {
            depth -= 1;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    assert.fail(`unterminated function ${name}`);
}

test("SessionLinkModal and SessionModifyModal portal .ps-share-overlay to document.body", () => {
    const helper = WEB_APP.includes("function portalShareOverlay(") ? functionBody(WEB_APP, "portalShareOverlay") : "";
    for (const fnName of ["SessionLinkModal", "SessionModifyModal"]) {
        const body = functionBody(WEB_APP, fnName);
        const directPortal = /createPortal\([^)]*,\s*document\.body\)/.test(body);
        const viaHelper = Boolean(helper) && /createPortal\([^)]*,\s*document\.body\)/.test(helper) && /portalShareOverlay\(/.test(body);
        assert.ok(directPortal || viaHelper, `${fnName} must portal its .ps-share-overlay to document.body`);
    }
});

test(".ps-share-overlay stacks above .ps-moa-backdrop and below .ps-icon-tooltip", () => {
    const shareZ = zIndexOf(CSS, ".ps-share-overlay");
    const moaZ = zIndexOf(MOA_CSS, ".ps-moa-backdrop");
    const tooltipZ = zIndexOf(CSS, ".ps-icon-tooltip");
    assert.ok(shareZ > moaZ, `expected .ps-share-overlay z-index (${shareZ}) > .ps-moa-backdrop (${moaZ})`);
    assert.ok(shareZ < tooltipZ, `expected .ps-share-overlay z-index (${shareZ}) < .ps-icon-tooltip (${tooltipZ})`);
});

test(".ps-share-overlay phone rule tracks --ps-app-top, --ps-app-height, and both safe-area insets", () => {
    const phoneRule = rulesFor(CSS, ".ps-share-overlay").find((body) => body.includes("env(safe-area-inset-bottom)"));
    assert.ok(phoneRule, "phone .ps-share-overlay rule not found");
    assert.match(phoneRule, /top:\s*var\(--ps-app-top/, "phone .ps-share-overlay must track --ps-app-top");
    assert.match(phoneRule, /height:\s*var\(--ps-app-height/, "phone .ps-share-overlay must track --ps-app-height");
    assert.match(phoneRule, /env\(safe-area-inset-top\)/, "phone .ps-share-overlay must respect safe-area-inset-top");
});

test("App mirrors --ps-app-height and --ps-app-top onto document.documentElement for portalled overlays", () => {
    const appBody = functionBody(APP, "App");
    assert.match(appBody, /document\.documentElement\.style/, "App must write visual-viewport properties to document.documentElement.style");
    assert.match(appBody, /setProperty\(["']--ps-app-height["']/, "App must mirror --ps-app-height onto :root");
    assert.match(appBody, /setProperty\(["']--ps-app-top["']/, "App must mirror --ps-app-top onto :root");
});
