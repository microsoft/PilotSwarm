// HTML from a session that is not loaded or has no known identity mode is never
// parsed as a document in the browser. Canvases and HTML artifact previews show the page source as text, the way React
// renders a string child (a text node), so the browser never builds a DOM from it and nothing can load or navigate.
// The Chromium tests prove that on the first document and on a live update; a control run of the same document in the
// scripted sandbox proves the recorder sees egress when it happens. The source checks pin the portal paths to it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const moduleSource = readFileSync(fileURLToPath(new URL("../../ui/core/src/identity-canvas.js", import.meta.url)), "utf8")
    .replace(/^export /gm, "");
const web = readFileSync(fileURLToPath(new URL("../../ui/react/src/web-app.js", import.meta.url)), "utf8");

const HOSTILE = `<!doctype html>
<html><head>
<meta http-equiv="refresh" content="0;url=https://egress.invalid/refresh">
<base href="https://egress.invalid/base/">
<link rel="stylesheet" href="https://egress.invalid/sheet.css">
<link rel="dns-prefetch" href="https://egress.invalid/">
<link rel="preconnect" href="https://egress.invalid/">
<link rel="prefetch" href="https://egress.invalid/prefetch">
<style>@import url("https://egress.invalid/import.css"); @font-face { font-family: x; src: url(https://egress.invalid/font.woff); } body { font-family: x; background: url(https://egress.invalid/bg.png); }</style>
<script>fetch("https://egress.invalid/fetch"); new Image().src = "https://egress.invalid/script-img";</script>
</head><body>
<h1>Quarterly report</h1>
<p style="background-image:url('https://egress.invalid/inline.png')">Totals are below.</p>
<img src="https://egress.invalid/img.png" srcset="https://egress.invalid/img2.png 2x">
<img src="relative.png">
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="dot">
<picture><source srcset="https://egress.invalid/source.png"><img src="https://egress.invalid/picture.png"></picture>
<video poster="https://egress.invalid/poster.png" src="https://egress.invalid/video.mp4"></video>
<audio src="https://egress.invalid/audio.mp3" autoplay></audio>
<iframe src="https://egress.invalid/frame"></iframe>
<object data="https://egress.invalid/object"></object>
<embed src="https://egress.invalid/embed">
<a id="plain" href="https://egress.invalid/link" ping="https://egress.invalid/ping">plain link</a>
<a id="blank" href="https://egress.invalid/blank" target="_blank">new tab link</a>
<a id="rel" href="next.html">relative link</a>
<form id="f" action="https://egress.invalid/form" method="get"><input name="q" value="x"><button id="submit">Send</button></form>
<input type="image" src="https://egress.invalid/input.png">
<svg width="10" height="10"><image href="https://egress.invalid/svg.png" width="10" height="10"/>
<a id="svglink"><text x="0" y="10">svg</text><set attributeName="href" to="https://egress.invalid/smil"/></a>
<use href="https://egress.invalid/sprite.svg#x"/></svg>
<noscript><img src="https://egress.invalid/noscript.png"></noscript>
<div onclick="location='https://egress.invalid/onclick'">click me</div>
</body></html>`;

async function launch() {
    let chromium;
    try { ({ chromium } = await import("playwright")); } catch { return null; }
    try { return await chromium.launch(); } catch { return null; }
}

const browser = await launch();
const skip = browser ? false : "Chromium is not available here";

test.after(async () => { await browser?.close(); });

async function harness() {
    const context = await browser.newContext();
    const requests = [];
    await context.route("**/*", (route) => {
        const url = route.request().url();
        if (/^https?:/i.test(url)) requests.push(url);
        return route.abort();
    });
    const page = await context.newPage();
    page.on("popup", (popup) => requests.push(`popup:${popup.url()}`));
    await page.setContent("<!doctype html><html><body></body></html>");
    await page.addScriptTag({ content: moduleSource });
    return { context, page, requests };
}

// What the portal draws for a session: the scripted frame only when the policy renders, otherwise the notice and the
// source as one text node in <pre><code> (React's text child), replaced on each update.
async function show(page, html, { mode, ui }) {
    await page.evaluate(({ html, mode, ui }) => new Promise((resolve) => {
        const policy = canvasFramePolicy(mode === undefined ? { sessionId: "unknown" } : { identityMode: mode, identityId: "as-me" }, ui);
        document.body.replaceChildren();
        if (policy.rendered) {
            const frame = document.createElement("iframe");
            frame.setAttribute("sandbox", policy.sandbox);
            frame.onload = () => resolve();
            frame.src = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
            document.body.appendChild(frame);
            return;
        }
        const notice = document.createElement("p");
        notice.textContent = policy.notice ?? IDENTITY_HTML_SOURCE_NOTICE;
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.appendChild(document.createTextNode(html));
        pre.appendChild(code);
        document.body.append(notice, pre);
        resolve();
    }), { html, mode, ui });
}

async function settle(page) { await page.waitForTimeout(600); }

const SCRIPTED_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox";

// A user session renders scripted only when its own identity declares canvas scripts (state.ui.canvasScriptIdentities).
for (const { mode, ui } of [{ mode: "default" }, { mode: "user", ui: { canvasScriptIdentities: ["as-me"] } }]) {
    test(`control: a ${mode} session's document renders in the scripted sandbox and does reach the network`, { skip }, async () => {
        const { context, page, requests } = await harness();
        try {
            await show(page, HOSTILE, { mode, ui });
            await settle(page);
            assert.equal(await page.locator("body > iframe").getAttribute("sandbox"), SCRIPTED_SANDBOX);
            assert.equal(page.frames().length, 2, "a known identity mode renders in a frame");
            assert.ok(requests.length > 0, "the recorder saw no request; the harness cannot detect egress");
        } finally { await context.close(); }
    });
}

// Without that declaration (no list, an empty list, or only another identity listed) a user session's page is source text,
// as for an unknown session: no frame, no element from the page and no request, on the first display and on a live
// update. The notice says the preview is off for this session, not that the session is still loading.
for (const [label, ui] of [["absent", undefined], ["empty", { canvasScriptIdentities: [] }], ["declared only by another identity", { canvasScriptIdentities: ["helper"] }]]) {
    test(`a user session with the canvas-scripts permission ${label} shows source text: no frame, no element, no request (first and live update)`, { skip }, async () => {
        const { context, page, requests } = await harness();
        try {
            await show(page, HOSTILE, { mode: "user", ui });
            await settle(page);
            assert.equal(page.frames().length, 1, "no frame is created");
            assert.equal(await page.locator("iframe").count(), 0);
            assert.equal(await page.locator("pre code *").count(), 0, "the page source must not become elements");
            assert.match(await page.locator("pre code").textContent(), /<script>fetch\("https:\/\/egress\.invalid\/fetch"\)/);
            const notice = await page.locator("p").textContent();
            assert.match(notice, /page source/);
            assert.doesNotMatch(notice, /until this session is loaded/);
            assert.deepEqual(requests, [], `initial document reached the network: ${requests.join(", ")}`);

            await show(page, HOSTILE.replace("Quarterly report", "Quarterly report, rev 2"), { mode: "user", ui });
            await settle(page);
            assert.match(await page.locator("pre code").textContent(), /Quarterly report, rev 2/);
            assert.equal(page.frames().length, 1);
            assert.equal(await page.locator("pre code *").count(), 0);
            assert.deepEqual(requests, [], `live update reached the network: ${requests.join(", ")}`);
        } finally { await context.close(); }
    });
}

test("an unknown-mode canvas or HTML preview is source text: no frame, no element from the page, no request (first and live update)", { skip }, async () => {
    const { context, page, requests } = await harness();
    try {
        await show(page, HOSTILE, { mode: undefined });
        await settle(page);
        assert.equal(page.frames().length, 1, "no frame is created for an unknown-mode page");
        assert.equal(await page.locator("pre code *").count(), 0, "the page source must not become elements");
        assert.match(await page.locator("pre code").textContent(), /<script>fetch\("https:\/\/egress\.invalid\/fetch"\)/);
        assert.match(await page.locator("p").textContent(), /page source/);
        assert.deepEqual(requests, [], `initial document reached the network: ${requests.join(", ")}`);

        await show(page, HOSTILE.replace("Quarterly report", "Quarterly report, rev 2"), { mode: undefined });
        await settle(page);
        assert.match(await page.locator("pre code").textContent(), /Quarterly report, rev 2/);
        assert.equal(await page.locator("pre code *").count(), 0);
        assert.deepEqual(requests, [], `live update reached the network: ${requests.join(", ")}`);
    } finally { await context.close(); }
});

function slice(name) {
    const start = web.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    return web.slice(start, web.indexOf("\nfunction ", start + 10));
}

test("the portal has no still-render path: no sanitizer, no DOM parser, no restricted fetch (F1)", () => {
    assert.doesNotMatch(web, /sanitizeIdentityCanvasHtml|IDENTITY_CANVAS_CSP/);
    assert.doesNotMatch(web, /DOMParser|parseFromString|createHTMLDocument|createContextualFragment/);
    const fetcher = slice("fetchArtifactHtmlObjectUrl");
    assert.doesNotMatch(fetcher, /restricted/, "the HTML object URL is for the scripted, managed frame only");
    // Every iframe the portal draws takes its sandbox from a policy; no hard-coded scripted sandbox remains.
    assert.doesNotMatch(web, /sandbox: "allow-scripts/);
});

test("a canvas from a session with no known identity mode is drawn as source before any frame code runs", () => {
    const wrapper = slice("CanvasFrame");
    assert.match(wrapper, /canvasFramePolicy\(state\?\.sessions\?\.byId\?\.\[sessionId\], state\?\.ui\)/);
    assert.match(wrapper, /policy\.rendered\s*\?\s*React\.createElement\(ScriptedCanvasFrame, \{ \.\.\.props, framePolicy: policy \}\)\s*:\s*React\.createElement\(IdentityCanvasSource, props\)/);
    const source = slice("IdentityCanvasSource");
    assert.doesNotMatch(source, /iframe|fetchArtifactHtmlObjectUrl|createObjectURL|postMessage|subscribeCanvasKv/);
    assert.match(source, /React\.createElement\(HtmlSourceText/);
    assert.match(source, /\[controller, sessionId, slot, latestRev, dataRev\]/, "a live update reads the source again");
    assert.match(source, /canvasFramePolicy\(state\?\.sessions\?\.byId\?\.\[sessionId\], state\?\.ui\)\.notice/, "the notice comes from the session's policy");
    assert.match(source, /React\.createElement\(HtmlSourceText, \{ text, theme, notice \}\)/);
    const scripted = slice("ScriptedCanvasFrame");
    assert.doesNotMatch(scripted, /restricted/, "the scripted frame has no restricted branch left");
});

test("an HTML artifact preview from a session with no known identity mode shows source, never a frame (N1/F1)", () => {
    const panel = slice("HtmlArtifactPreviewPanel");
    assert.match(panel, /canvasFramePolicy\(state\?\.sessions\?\.byId\?\.\[sessionId\], state\?\.ui\)/, "classified by the artifact's source session");
    assert.match(panel, /const restricted = !framePolicy\.rendered;/);
    assert.match(panel, /const viewMode = restricted \? "source" : mode;/);
    assert.match(panel, /if \(viewMode !== "rendered"/, "no fetch for a frame unless it renders");
    assert.match(panel, /notice: restricted \? framePolicy\.notice : null/, "the notice comes from the policy that made it source");
    assert.match(panel, /!restricted \? React\.createElement\(HtmlViewModeToggle/, "no Rendered toggle for an unknown-mode file");
});
