// The canvas comment script on common PilotSwarm canvas shapes, in a real
// browser, without the portal: a live dashboard that applies canvas-data
// ticks, and the canvas-apps grid shell whose middle row scrolls. A small
// harness page plays the portal, as in canvas-comment-script.spec.mjs.
//
// PS_TEST_BROWSER=firefox|webkit runs the same file on the other engines.
import { test, expect } from "@playwright/test";
import { CANVAS_COMMENT_SCRIPT, canvasCommentKit } from "../../../ui/react/src/canvas-comment-script.js";

const browserName = process.env.PS_TEST_BROWSER || "chromium";
test.use({ browserName });

const TEST_SCRIPT = CANVAS_COMMENT_SCRIPT.replace(").start(window);", ").start(window, { exposeForTests: true });");
const KIT = `<script>window.__kit=(${canvasCommentKit.toString()})();</script>`;
const withScript = (html) => html.replace(/^<!doctype html>/i, (m) => m + KIT + TEST_SCRIPT);

const HARNESS = `<!doctype html><html><head><style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head>
<body><iframe id="f" sandbox="allow-scripts"></iframe><script>
window.msgs = [];
addEventListener("message", (e) => { if (e.source === document.getElementById("f").contentWindow) msgs.push(e.data); });
window.post = (m) => document.getElementById("f").contentWindow.postMessage(m, "*");
</script></body></html>`;

async function openCanvas(page, html) {
    await page.setContent(HARNESS);
    await page.evaluate((src) => new Promise((resolve) => {
        const f = document.getElementById("f");
        f.onload = () => resolve();
        f.srcdoc = src;
    }), withScript(html));
    const frame = page.frames().find((f) => f !== page.mainFrame());
    await frame.waitForFunction(() => document.readyState === "complete" && !!window.__kit);
    return frame;
}

const post = (page, m) => page.evaluate((x) => window.post(x), m);
const sendState = (page, threads) => post(page, { type: "canvas-comments-state", gen: 1, docRev: 5, on: true, canWrite: true, clearedRev: 0, threads });
const capturePart = (frame, k) => frame.evaluate((key) => window.__kit.capturePart(document.querySelector(`[data-k="${key}"]`)), k);
const thread = (tid, cap) => ({ tid, anchor: cap.anchor, quote: cap.quote, rev: 5, count: 1, open: true });

async function lastResult(page, tid) {
    return page.evaluate((t) => {
        const all = window.msgs.filter((m) => m.type === "canvas-comment-resolved");
        const last = all[all.length - 1];
        return last ? last.results.find((r) => r.tid === t) || null : null;
    }, tid);
}

// The marker of one thread, in frame pixels (its overlay is a closed shadow root).
function marker(frame, tid) {
    return frame.evaluate((t) => {
        const root = window.__psCommentsTest.root();
        const b = root && Array.from(root.querySelectorAll("button")).find((x) => x.dataset.kind === "marker" && x.dataset.tids === t);
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
    }, tid);
}

const top = (frame, selector) => frame.evaluate((s) => document.querySelector(s).getBoundingClientRect().top, selector);

const DASHBOARD = `<!doctype html><html><head><style>
html,body{margin:0;background:#0d1117;color:#e6edf3;font:16px system-ui}
#alert{display:none;height:64px;margin:0;padding:0 16px;line-height:64px;background:#3d1d20}
#alert.on{display:block}
.tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:16px}
.tile{border:1px solid #30363d;border-radius:8px;padding:12px}
</style></head><body>
<h1>Fleet health</h1>
<p id="alert">Error rate above target</p>
<main class="tiles" id="kpis">
  <div class="tile" data-part="latency" data-k="latency"><span>p95 latency</span> <b>41 ms</b></div>
  <div class="tile" data-part="errors" data-k="errors"><span>Errors</span> <b id="err">0.2%</b></div>
</main>
<script>
addEventListener("message", (e) => {
  if (e.data?.type !== "canvas-data") return;
  document.getElementById("err").textContent = e.data.data.errors;
  document.getElementById("alert").classList.toggle("on", !!e.data.data.alert);
});
</script>
</body></html>`;

test("a canvas-data tick that changes another tile keeps the thread exact and moves its marker", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const frame = await openCanvas(page, DASHBOARD);
    const cap = await capturePart(frame, "latency");
    await sendState(page, [thread("tl", cap)]);
    await expect.poll(() => lastResult(page, "tl").then((r) => r && r.status)).toBe("exact");
    await expect.poll(() => marker(frame, "tl")).not.toBeNull();
    const before = await marker(frame, "tl");
    const tileBefore = await top(frame, '[data-k="latency"]');

    await post(page, { type: "canvas-data", data: { errors: "3.4%", alert: true }, dataRev: 1 });
    await expect.poll(() => frame.evaluate(() => document.getElementById("err").textContent)).toBe("3.4%");
    const shift = (await top(frame, '[data-k="latency"]')) - tileBefore;
    expect(shift).toBeGreaterThan(40);
    // The marker follows the tile, and the thread stays exact on it.
    await expect.poll(async () => Math.round((await marker(frame, "tl")).y - before.y)).toBe(Math.round(shift));
    expect(await lastResult(page, "tl")).toMatchObject({ status: "exact" });
    expect((await marker(frame, "tl")).x).toBeCloseTo(before.x, 0);
});

const SHELL = `<!doctype html><html><head><style>
html,body{margin:0;height:100%;background:#0d1117;color:#e6edf3;font:16px system-ui}
body{display:grid;grid-template-rows:auto 1fr auto;height:100dvh}
header,footer{padding:8px 16px;border-bottom:1px solid #30363d}
main{overflow-y:auto;min-height:0;padding:0 16px}
main p{margin:0;padding:12px 0;border-bottom:1px solid #21262d}
</style></head><body>
<header><h1 style="margin:0;font-size:20px">Run log</h1></header>
<main id="log">
${Array.from({ length: 40 }, (_, i) => `  <p id="e${i}" data-k="e${i}">Event ${i}: worker ${i % 5} finished step ${i * 3}.</p>`).join("\n")}
</main>
<footer>40 events</footer>
</body></html>`;

test("an inner scrolling container: a scroll inside it moves the marker with the part", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 600 });
    const frame = await openCanvas(page, SHELL);
    // The page itself does not scroll: only the middle row does.
    expect(await frame.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight + 1)).toBe(true);
    const cap = await capturePart(frame, "e6");
    await sendState(page, [thread("t6", cap)]);
    await expect.poll(() => lastResult(page, "t6").then((r) => r && r.status)).toBe("exact");
    await expect.poll(() => marker(frame, "t6")).not.toBeNull();
    const before = await marker(frame, "t6");
    const partBefore = await top(frame, "#e6");

    await frame.evaluate(() => { document.getElementById("log").scrollTop = 120; });
    await expect.poll(() => frame.evaluate(() => document.getElementById("log").scrollTop)).toBe(120);
    const moved = (await top(frame, "#e6")) - partBefore;
    expect(moved).toBeCloseTo(-120, 0);
    await expect.poll(async () => Math.round((await marker(frame, "t6")).y - before.y)).toBe(Math.round(moved));
});
