// The canvas comment script in a real browser, without the portal. A small
// harness page plays the portal: it holds the canvas in a sandboxed iframe
// (scripts allowed, no same origin), adds the script after the doctype as the
// portal does, sends "canvas-comments-state" and records what the page posts.
//
// Anchor cases capture an anchor on one document, load the next document (a
// redraw), and resolve the thread there. Interaction cases drive real mouse,
// touch and keyboard input at 1280, 820 and 390 pixels.
//
// PS_TEST_BROWSER=firefox|webkit runs the same file on the other engines.
import fs from "node:fs";
import { test, expect } from "@playwright/test";
import { CANVAS_COMMENT_SCRIPT, canvasCommentKit } from "../../../ui/react/src/canvas-comment-script.js";

const browserName = process.env.PS_TEST_BROWSER || "chromium";
test.use({ browserName });

const FIXTURES = new URL("./fixtures/canvas-comments/", import.meta.url);
const fixture = (name) => fs.readFileSync(new URL(name, FIXTURES), "utf8");
const edit = (html, ...pairs) => pairs.reduce((h, [from, to]) => {
    if (!h.includes(from)) throw new Error("fixture edit not found: " + from);
    return h.replace(from, to);
}, html);

// The production string, with one switch that lets the test reach the closed
// shadow root. The kit beside it gives direct access to capture and resolve.
const TEST_SCRIPT = CANVAS_COMMENT_SCRIPT.replace(").start(window);", ").start(window, { exposeForTests: true });");
const KIT = `<script>window.__kit=(${canvasCommentKit.toString()})();</script>`;

function withScript(html, script = TEST_SCRIPT) {
    const prolog = /^(?:\uFEFF|\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0] || "";
    return prolog + KIT + script + html.slice(prolog.length);
}

const HARNESS = `<!doctype html><html><head><style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head>
<body><iframe id="f" sandbox="allow-scripts"></iframe><script>
window.msgs = [];
addEventListener("message", (e) => { if (e.source === document.getElementById("f").contentWindow) msgs.push(e.data); });
window.sendState = (s) => document.getElementById("f").contentWindow.postMessage(Object.assign({ type: "canvas-comments-state" }, s), "*");
</script></body></html>`;

async function openCanvas(page, html, { script } = {}) {
    if (!page.__harness) {
        await page.setContent(HARNESS);
        page.__harness = true;
    }
    await page.evaluate((src) => new Promise((resolve) => {
        const f = document.getElementById("f");
        f.onload = () => resolve();
        f.srcdoc = src;
    }), withScript(html, script));
    const frame = page.frames().find((f) => f !== page.mainFrame());
    await frame.waitForFunction(() => document.readyState === "complete" && !!window.__kit);
    await page.evaluate(() => { window.msgs = []; });
    return frame;
}

const sendState = (page, s) => page.evaluate((x) => window.sendState(x), s);
const messages = (page, type) => page.evaluate((t) => window.msgs.filter((m) => !t || m.type === t), type);

function state(threads = [], extra = {}) {
    return { gen: 1, docRev: 5, on: true, canWrite: true, clearedRev: 0, threads, ...extra };
}

function thread(tid, cap, extra = {}) {
    return { tid, anchor: cap.anchor, quote: cap.quote, rev: 5, count: 1, open: true, ...extra };
}

// Capture a part anchor by data-k.
const capturePart = (frame, k) => frame.evaluate((key) => window.__kit.capturePart(document.querySelector(`[data-k="${key}"]`)), k);

// Capture a text anchor from one substring to another (document order or not).
function captureText(frame, from, to, { backward = false } = {}) {
    return frame.evaluate(({ from, to, backward }) => {
        const find = (needle, end) => {
            const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            for (let n = w.nextNode(); n; n = w.nextNode()) {
                const i = n.data.indexOf(needle);
                if (i >= 0) return [n, end ? i + needle.length : i];
            }
            throw new Error("text not found: " + needle);
        };
        const [sn, so] = find(from, false);
        const [en, eo] = find(to, true);
        const sel = getSelection();
        if (backward) sel.setBaseAndExtent(en, eo, sn, so);
        else sel.setBaseAndExtent(sn, so, en, eo);
        const r = sel.getRangeAt(0);
        const cap = window.__kit.captureRange(r);
        sel.removeAllRanges();
        return cap;
    }, { from, to, backward });
}

function resolveIn(frame, t, ctx = { clearedRev: 0, docRev: 5 }) {
    return frame.evaluate(({ t, ctx }) => {
        window.__kit.invalidate();
        const r = window.__kit.resolveThread(document, t, ctx);
        const el = r.el;
        return {
            status: r.status,
            reason: r.reason || null,
            k: el ? (el.getAttribute("data-k") || el.id || el.localName) : null,
            text: r.range ? r.range.toString().replace(/\s+/g, " ").trim() : null,
            override: !!r.override,
        };
    }, { t, ctx });
}

// Shadow buttons with their frame rectangles (frame = page coordinates here).
function shadowButtons(frame) {
    return frame.evaluate(() => {
        const root = window.__psCommentsTest.root();
        if (!root) return [];
        return Array.from(root.querySelectorAll("button")).map((b) => {
            const r = b.getBoundingClientRect();
            return { kind: b.dataset.kind, tids: b.dataset.tids || null, text: b.textContent, x: r.left, y: r.top, w: r.width, h: r.height, label: b.getAttribute("aria-label") };
        });
    });
}

async function waitButtons(frame, pred = () => true, timeout = 3000) {
    let last = [];
    await expect.poll(async () => { last = await shadowButtons(frame); return last.filter(pred).length; }, { timeout }).toBeGreaterThan(0);
    return last.filter(pred);
}

const center = (b) => [b.x + b.w / 2, b.y + b.h / 2];
const insideView = (b, vw, vh) => b.x >= 0 && b.y >= 0 && b.x + b.w <= vw && b.y + b.h <= vh;

async function rectOf(frame, selector) {
    return frame.evaluate((s) => {
        const r = document.querySelector(s).getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
    }, selector);
}

// ---------------------------------------------------------------- anchors ---

test.describe("anchors", () => {
    test("a part is exact on the same and on a reordered document", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const cap = await capturePart(frame, "loose");
        expect(cap.anchor.kind).toBe("part");
        expect(cap.anchor.target).toMatchObject({ tag: "p", same: { count: 1, index: 0 } });
        expect(cap.anchor.target.hash).toMatch(/^[0-9a-f]{64}$/);
        expect(cap.quote).toBe("This paragraph has no id and no scope around it.");
        expect(await resolveIn(frame, thread("t1", cap))).toMatchObject({ status: "exact", k: "loose" });
        // A new part next to it: one neighbour stays, so it is still exact.
        frame = await openCanvas(page, edit(base, [`<table id="stages">`, `<p data-k="new">A new paragraph.</p><table id="stages">`]));
        expect(await resolveIn(frame, thread("t1", cap))).toMatchObject({ status: "exact", k: "loose" });
        // Moved between other parts with no id or scope to vouch for it: not exact.
        frame = await openCanvas(page, edit(base,
            [`<p data-k="loose">This paragraph has no id and no scope around it.</p>\n`, ""],
            [`<h1 data-k="title">`, `<p data-k="loose">This paragraph has no id and no scope around it.</p><h1 data-k="title">`]));
        expect((await resolveIn(frame, thread("t1", cap))).status).not.toBe("exact");
    });

    test("approximate when an id part changes or a scoped part moves; lost without either", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const withId = await capturePart(frame, "rollback");
        const scoped = await capturePart(frame, "ship");
        const loose = await capturePart(frame, "loose");
        expect(scoped.anchor.target.scope).toEqual({ id: "intro", path: "p:0" });
        frame = await openCanvas(page, edit(base,
            ["Rollback takes about 15 minutes", "Rollback takes about 20 minutes"],
            ["The old scheduler stays behind a flag for one train.", "Flag sched.v1 keeps the old one."],
            ["no id and no scope around it.", "no id and no scope near it."]));
        expect(await resolveIn(frame, thread("a", withId))).toMatchObject({ status: "approximate", reason: "text-changed", k: "rollback" });
        // "Moved" points at the scope, never at whatever sits at the old path.
        expect(await resolveIn(frame, thread("b", scoped))).toMatchObject({ status: "approximate", reason: "moved", k: "intro" });
        expect(await resolveIn(frame, thread("c", loose))).toMatchObject({ status: "lost", reason: "lost", k: null });
    });

    test("a long part changed in the middle is not exact, though its first and last 500 characters match", async ({ page }) => {
        const head = "Alpha ".repeat(100);
        const tail = " Omega".repeat(100);
        const page1 = `<!doctype html><html><body><p id="long" data-k="long">${head}middle one${tail}</p><p data-k="plain">${head}middle one${tail}</p></body></html>`;
        let frame = await openCanvas(page, page1);
        const withId = await capturePart(frame, "long");
        expect(withId.anchor.target.text.length).toBe(1001);
        expect(withId.anchor.target.text).toContain("\u2026");
        frame = await openCanvas(page, page1.replaceAll("middle one", "middle two"));
        expect(await resolveIn(frame, thread("a", withId))).toMatchObject({ status: "approximate", reason: "text-changed", k: "long" });
        const plain = await capturePart(await openCanvas(page, page1), "plain");
        frame = await openCanvas(page, page1.replaceAll("middle one", "middle two"));
        expect(await resolveIn(frame, thread("b", plain))).toMatchObject({ status: "lost" });
    });

    test("a quote left in another section does not pull the thread there", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const cap = await captureText(frame, "The old scheduler", "for one train.");
        expect(cap.quote).toBe("The old scheduler stays behind a flag for one train.");
        expect(cap.anchor.start.target.tag).toBe("p");
        frame = await openCanvas(page, edit(base,
            [" The old scheduler stays behind a flag for one train.</p>", "</p>"],
            [`<li data-k="note-a">`, `<li data-k="moved-quote">The old scheduler stays behind a flag for one train.</li><li data-k="note-a">`]));
        const r = await resolveIn(frame, thread("q", cap));
        expect(r.status).not.toBe("exact");
        expect(r).toMatchObject({ status: "approximate", reason: "moved", k: "intro" });
    });

    test("a short unique paragraph that reappears in another section is not exact", async ({ page }) => {
        const base = `<!doctype html><html><body><section id="deploy"><h2>Deploy</h2><p data-k="ready">Ready</p><p>Then wait.</p></section>
<section id="rollback"><h2>Rollback</h2><p>Stop traffic.</p><p>Restore.</p></section></body></html>`;
        let frame = await openCanvas(page, base);
        const cap = await capturePart(frame, "ready");
        frame = await openCanvas(page, edit(base, [`<p data-k="ready">Ready</p>`, ""], [`<p>Restore.</p>`, `<p>Restore.</p><p data-k="new-ready">Ready</p>`]));
        const r = await resolveIn(frame, thread("r", cap));
        expect(r.status).not.toBe("exact");
        expect(r.k).not.toBe("new-ready");
        expect(r).toMatchObject({ status: "approximate", reason: "moved", k: "deploy" });
        // Moved within its own section: the scope vouches for it.
        frame = await openCanvas(page, edit(base, [`<p data-k="ready">Ready</p><p>Then wait.</p>`, `<p>Then wait.</p><p>Later.</p><p data-k="ready">Ready</p>`]));
        expect(await resolveIn(frame, thread("r", cap))).toMatchObject({ status: "exact", k: "ready" });
    });

    test("deleted and reordered duplicate rows never move a thread to the twin row", async ({ page }) => {
        const base = fixture("duplicate-rows.html");
        let frame = await openCanvas(page, base);
        const second = await capturePart(frame, "r2");
        const alerts = await capturePart(frame, "r3");
        expect(second.anchor.target.same).toMatchObject({ count: 2, index: 1 });
        expect(second.anchor.target.table.cells).toEqual(["Dashboards", "Dana"]);
        expect(await resolveIn(frame, thread("s", second))).toMatchObject({ status: "exact", k: "r2" });

        const r1 = `<tr data-k="r1"><td>Dashboards</td><td>Dana</td></tr>`;
        const r2 = `<tr data-k="r2"><td>Dashboards</td><td>Dana</td></tr>`;
        const r3 = `<tr data-k="r3"><td>Alerts</td><td>Ravi</td></tr>`;
        for (const [name, html] of [
            ["first twin deleted", edit(base, [r1, ""])],
            ["commented twin deleted", edit(base, [r2, ""])],
            ["twins split by a reorder", edit(base, [r2, ""], [r3, r3 + r2])],
        ]) {
            frame = await openCanvas(page, html);
            const r = await resolveIn(frame, thread("s", second));
            expect(r.status, name).not.toBe("exact");
            expect(["r1", "r2"].includes(r.k) && r.status === "exact", name).toBe(false);
            // The unique row stays exact through every change.
            expect(await resolveIn(frame, thread("a", alerts)), name).toMatchObject({ status: "exact", k: "r3" });
        }
    });

    test("two equal paragraphs: delete the commented one and the thread stays off the survivor", async ({ page }) => {
        const base = fixture("equal-paragraphs.html");
        let frame = await openCanvas(page, base);
        const cap = await capturePart(frame, "eq2");
        const text = await captureText(frame, "old scheduler", "one train", {});
        expect(cap.anchor.target.same).toMatchObject({ count: 2, index: 1 });
        frame = await openCanvas(page, edit(base, [`<p data-k="eq2">Keep the old scheduler for one train.</p>\n`, ""]));
        const r = await resolveIn(frame, thread("p", cap));
        expect(r.status).not.toBe("exact");
        expect(r.k).not.toBe("eq1");
        // Deleting the other one is just as ambiguous.
        frame = await openCanvas(page, edit(base, [`<p data-k="eq1">Keep the old scheduler for one train.</p>\n`, ""]));
        expect((await resolveIn(frame, thread("p", cap))).status).not.toBe("exact");
        expect((await resolveIn(frame, thread("t", text))).status).not.toBe("exact");
    });

    test("repeated cell values resolve by their row, and follow the row when it moves", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const cell = await capturePart(frame, "canary-ready");
        expect(cell.anchor.target).toMatchObject({ tag: "td", table: { key: "#stages", col: 3, cells: ["Canary", "West US 3", "Jan 6", "yes"], header: ["Stage", "Region", "Date", "Ready"] } });
        expect(cell.anchor.target.same.count).toBe(1);
        const canary = `<tr data-k="canary"><td>Canary</td><td>West US 3</td><td>Jan 6</td><td data-k="canary-ready">yes</td></tr>`;
        const w2 = `<tr data-k="w2"><td>Wave 2</td><td>North Europe</td><td>Jan 10</td><td data-k="w2-ready">yes</td></tr>`;
        frame = await openCanvas(page, edit(base, [canary, ""], [w2, w2 + canary]));
        expect(await resolveIn(frame, thread("c", cell))).toMatchObject({ status: "exact", k: "canary-ready" });
        frame = await openCanvas(page, edit(base, [canary, ""]));
        const r = await resolveIn(frame, thread("c", cell));
        expect(r.status).not.toBe("exact");
        expect(["w1-ready", "w2-ready"]).not.toContain(r.k);
        // The header at the column must match too.
        frame = await openCanvas(page, edit(base, ["<th>Ready</th>", "<th>Done</th>"]));
        expect((await resolveIn(frame, thread("c", cell))).status).not.toBe("exact");
    });

    test("cell headers follow column spans, and a reused id with the same text is not 'text changed'", async ({ page }) => {
        const base = `<!doctype html><html><body><table id="t"><tr><th colspan="2">Region</th><th>Status</th></tr>
<tr><td>US</td><td>West</td><td id="s1" data-k="s1">yes</td></tr><tr><td>EU</td><td>North</td><td data-k="s2">yes</td></tr></table></body></html>`;
        let frame = await openCanvas(page, base);
        const cap = await capturePart(frame, "s1");
        expect(cap.anchor.target.table).toMatchObject({ col: 2, header: ["Region", "Region", "Status"] });
        frame = await openCanvas(page, edit(base, ["<th>Status</th>", "<th>State</th>"]));
        expect((await resolveIn(frame, thread("c", cap))).status).not.toBe("exact");
        // The id moved to the EU row; its text is the same, its row is not.
        frame = await openCanvas(page, edit(base, [`<td id="s1" data-k="s1">yes</td>`, `<td data-k="s1">no</td>`], [`<td data-k="s2">yes</td>`, `<td id="s1" data-k="s2">yes</td>`]));
        const r = await resolveIn(frame, thread("c", cap));
        expect(r.status).not.toBe("exact");
        expect(r.reason).not.toBe("text-changed");
    });

    test("a selection with element boundaries maps inward; disjoint selections are declined", async ({ page }) => {
        const frame = await openCanvas(page, fixture("release.html"));
        const r = await frame.evaluate(() => {
            const sec = document.getElementById("intro");
            const range = document.createRange();
            range.setStart(sec, 0);
            range.setEnd(sec, sec.childNodes.length);
            const cap = window.__kit.captureRange(range);
            return cap && { quote: cap.quote, s: cap.anchor.start.target.tag, so: cap.anchor.start.offset, e: cap.anchor.end.target.id };
        });
        expect(r).toMatchObject({ s: "p", so: 0, e: "rollback" });
        expect(r.quote.startsWith("We ship")).toBe(true);
        expect(r.quote.endsWith("no data migration.")).toBe(true);
        // Two ranges at once (Firefox supports it): no button.
        await sendState(page, state());
        const ranges = await frame.evaluate(() => {
            const sel = getSelection();
            sel.removeAllRanges();
            const a = document.createRange(); a.selectNodeContents(document.querySelector("[data-k=ship]"));
            const b = document.createRange(); b.selectNodeContents(document.querySelector("[data-k=loose]"));
            sel.addRange(a); sel.addRange(b);
            return sel.rangeCount;
        });
        await page.waitForTimeout(400);
        if (ranges > 1) expect((await shadowButtons(frame)).filter((x) => x.kind === "sel")).toEqual([]);
        else expect((await shadowButtons(frame)).filter((x) => x.kind === "sel").length).toBe(1);
    });

    test("svg data-part anchors follow the part name", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const ready = await capturePart(frame, "ready");
        expect(ready.anchor.target).toMatchObject({ tag: "text", part: { svg: "#flow", name: "ready" } });
        const draft = await capturePart(frame, "draft");
        expect(draft.anchor.target).toMatchObject({ tag: "rect", part: { svg: "#flow", name: "draft" } });
        // Reordered parts stay exact.
        const rect = `<rect data-part="draft" data-k="draft" x="4" y="4" width="90" height="40" fill="#eee" stroke="#999"/>`;
        frame = await openCanvas(page, edit(base, [rect, ""], [`</svg>`, rect + "</svg>"]));
        expect(await resolveIn(frame, thread("r", ready))).toMatchObject({ status: "exact", k: "ready" });
        expect(await resolveIn(frame, thread("d", draft))).toMatchObject({ status: "exact", k: "draft" });
        // Changed text: approximate on the same part. A same-text part with
        // another name never takes the thread.
        frame = await openCanvas(page, edit(base, [`x="130" y="30">Ready</text>`, `x="130" y="30">Ready now</text><text data-part="other" x="10" y="60">Ready</text>`]));
        expect(await resolveIn(frame, thread("r", ready))).toMatchObject({ status: "approximate", reason: "text-changed", k: "ready" });
        frame = await openCanvas(page, edit(base, [`data-part="ready" data-k="ready"`, `data-part="go" data-k="go"`]));
        expect((await resolveIn(frame, thread("r", ready))).status).not.toBe("exact");
    });

    test("an anonymous svg is not identified by its position on the page", async ({ page }) => {
        const chart = (k) => `<svg width="100" height="40"><rect data-part="bar" data-k="${k}" x="0" y="0" width="40" height="20"/><text data-part="label" x="50" y="15">Q1</text></svg>`;
        const base = `<!doctype html><html><body><p>Chart:</p>${chart("old")}</body></html>`;
        let frame = await openCanvas(page, base);
        const cap = await capturePart(frame, "old");
        expect(cap.anchor.target.part.svg.startsWith("@")).toBe(false);
        frame = await openCanvas(page, edit(base, [`<p>Chart:</p>`, `<p>Chart:</p>${chart("new")}`]));
        const r = await resolveIn(frame, thread("b", cap));
        expect(r.status === "exact" && r.k === "new").toBe(false);
        expect(r.k).not.toBe("new");
        // A text change inside the same chart stays on its part.
        frame = await openCanvas(page, edit(base, [`y="15">Q1</text>`, `y="15">Q2</text>`]));
        expect(await resolveIn(frame, thread("b", cap))).toMatchObject({ status: "exact", k: "old" });
    });

    test("multi-part, backward and multi-line selections are stored in document order", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const multi = await captureText(frame, "flag for one train", "15 minutes");
        expect(multi.anchor.start.target.tag).toBe("p");
        expect(multi.anchor.end.target.id).toBe("rollback");
        expect(multi.quote).toBe("flag for one train. Rollback takes about 15 minutes");
        const back = await captureText(frame, "flag for one train", "15 minutes", { backward: true });
        expect(back.anchor).toEqual(multi.anchor);
        const lines = await captureText(frame, "--train jan", "--wait");
        expect(lines.quote).toBe("--train jan --wave canary --wait");
        expect(lines.anchor.start.target.tag).toBe("pre");
        expect(lines.anchor.start.offset).toBeLessThan(lines.anchor.end.offset);
        // A redraw that keeps the parts keeps all three exact.
        frame = await openCanvas(page, edit(base, [`<h1 data-k="title">Release plan</h1>`, `<h1 data-k="title">Release plan, v2</h1>`]));
        expect(await resolveIn(frame, thread("m", multi))).toMatchObject({ status: "exact", text: multi.quote });
        expect(await resolveIn(frame, thread("b", back))).toMatchObject({ status: "exact" });
        expect(await resolveIn(frame, thread("l", lines))).toMatchObject({ status: "exact", text: "--train jan --wave canary --wait" });
        // The end part changed: approximate on the start part, never exact.
        frame = await openCanvas(page, edit(base, ["Rollback takes about 15 minutes", "Rollback takes 15 minutes"]));
        expect(await resolveIn(frame, thread("m", multi))).toMatchObject({ status: "approximate", reason: "text-changed", k: "ship" });
    });

    test("a long selection records the hash of its full text, so a middle edit is not exact", async ({ page }) => {
        const mid = "middle words ".repeat(120).trim();
        const base = `<!doctype html><html><body><p id="a">Start of the range here.</p><p data-k="mid">${mid}</p><p id="b">End of the range here.</p></body></html>`;
        let frame = await openCanvas(page, base);
        const cap = await captureText(frame, "of the range", "End of the");
        expect(cap.quote.length).toBeLessThanOrEqual(1000);
        expect(cap.anchor.qhash).toMatch(/^[0-9a-f]{64}$/);
        expect(cap.anchor.qhash).not.toBe(cap.anchor.start.target.hash);
        expect(await resolveIn(frame, thread("q", cap))).toMatchObject({ status: "exact" });
        // Only the middle changes; both ends and the shown quote stay the same.
        frame = await openCanvas(page, edit(base, [`${mid}</p>`, `${mid.slice(0, -5)}wards</p>`]));
        expect(await resolveIn(frame, thread("q", cap))).toMatchObject({ status: "approximate", reason: "text-changed", k: "a" });
        // Without the hash, a stored text anchor is never exact.
        const bare = JSON.parse(JSON.stringify(cap));
        delete bare.anchor.qhash;
        frame = await openCanvas(page, base);
        expect((await resolveIn(frame, thread("q", bare))).status).not.toBe("exact");
    });

    test("an agent override with table evidence places the thread; without it, the original rules apply", async ({ page }) => {
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const row = await capturePart(frame, "canary");
        const canary = `<tr data-k="canary"><td>Canary</td><td>West US 3</td><td>Jan 6</td><td data-k="canary-ready">yes</td></tr>`;
        const edited = `<tr data-k="canary2"><td>Canary</td><td>West US 3</td><td>Jan 6–7</td><td data-k="canary2-ready">yes</td></tr>`;
        frame = await openCanvas(page, edit(base, [canary, edited]));
        const ctx = { clearedRev: 0, docRev: 6 };
        expect((await resolveIn(frame, thread("o", row), ctx)).status).not.toBe("exact");
        const key = row.anchor.target.table.key;
        const rowOverride = { rev: 6, anchor: { kind: "part", target: { tag: "tr", table: { key, cells: ["Canary", "West US 3", "Jan 6–7", "yes"] } } } };
        expect(await resolveIn(frame, thread("o", row, { override: rowOverride }), ctx)).toMatchObject({ status: "exact", k: "canary2", override: true });
        const cellOverride = { rev: 6, anchor: { kind: "part", target: { tag: "td", table: { key, cells: ["Canary", "West US 3", "Jan 6–7", "yes"], col: 3 } } } };
        expect(await resolveIn(frame, thread("o", row, { override: cellOverride }), ctx)).toMatchObject({ status: "exact", k: "canary2-ready" });
        // Without table evidence, or with a cell missing, the override does not count.
        const bare = { rev: 6, anchor: { kind: "part", target: { tag: "tr" } } };
        expect((await resolveIn(frame, thread("o", row, { override: bare }), ctx)).override).toBe(false);
        const partial = { rev: 6, anchor: { kind: "part", target: { tag: "tr", table: { key, cells: ["Canary", "West US 3"] } } } };
        expect((await resolveIn(frame, thread("o", row, { override: partial }), ctx)).override).toBe(false);
        // Not yet committed in this document: ignored.
        expect((await resolveIn(frame, thread("o", row, { override: rowOverride }), { clearedRev: 0, docRev: 5 })).override).toBe(false);
        // A text override needs its quote exactly once in the named part.
        const once = { rev: 6, anchor: { kind: "text", quote: "15 minutes", target: { tag: "p", id: "rollback" } } };
        expect(await resolveIn(frame, thread("x", row, { override: once }), ctx)).toMatchObject({ status: "exact", k: "rollback", text: "15 minutes" });
        const twice = { rev: 6, anchor: { kind: "text", quote: "e", target: { tag: "p", id: "rollback" } } };
        // Bad offsets in a stored anchor never build a range.
        const textCap = await captureText(await openCanvas(page, base), "Rollback", "15 minutes");
        frame = await openCanvas(page, base);
        for (const [so, eo] of [[1.5, 4], [-1, 4], [4, 999], [9, 2]]) {
            const t = JSON.parse(JSON.stringify(textCap));
            t.anchor.start.offset = so; t.anchor.end.offset = eo;
            expect((await resolveIn(frame, thread("b", t))).status, `${so}-${eo}`).not.toBe("exact");
        }
        frame = await openCanvas(page, edit(base, [canary, edited]));
        expect((await resolveIn(frame, thread("x", row, { override: twice }), ctx)).override).toBe(false);
    });

    test("threads before clearedRev are cleared unless a later override places them", async ({ page }) => {
        const base = fixture("release.html");
        const frame = await openCanvas(page, base);
        const cap = await capturePart(frame, "rollback");
        expect(await resolveIn(frame, thread("c", cap, { rev: 5 }), { clearedRev: 7, docRev: 8 })).toMatchObject({ status: "lost", reason: "cleared" });
        expect(await resolveIn(frame, thread("c", cap, { rev: 7 }), { clearedRev: 7, docRev: 8 })).toMatchObject({ status: "exact" });
        const override = { rev: 8, anchor: { kind: "part", target: { tag: "p", id: "rollback" } } };
        expect(await resolveIn(frame, thread("c", cap, { rev: 5, override }), { clearedRev: 7, docRev: 8 })).toMatchObject({ status: "exact", override: true });
        const early = { rev: 6, anchor: override.anchor };
        expect(await resolveIn(frame, thread("c", cap, { rev: 5, override: early }), { clearedRev: 7, docRev: 8 })).toMatchObject({ status: "lost", reason: "cleared" });
    });

    test("the page channel posts resolutions with the generation, and markers open their thread", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const base = fixture("release.html");
        let frame = await openCanvas(page, base);
        const a = await capturePart(frame, "rollback");
        const b = await captureText(frame, "The old scheduler", "flag");
        const gone = await capturePart(frame, "loose");
        frame = await openCanvas(page, edit(base, ["no id and no scope around it.", "changed."]));
        await sendState(page, state([thread("ta", a), thread("tb", b), thread("tc", gone), { tid: "td", anchor: { kind: "canvas" }, rev: 5, count: 1, open: true }], { gen: 41 }));
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).length).toBeGreaterThan(0);
        const [msg] = (await messages(page, "canvas-comment-resolved")).slice(-1);
        expect(msg.gen).toBe(41);
        const by = Object.fromEntries(msg.results.map((r) => [r.tid, r]));
        expect(by.ta).toMatchObject({ status: "exact" });
        expect(by.tb).toMatchObject({ status: "exact" });
        expect(by.tc).toMatchObject({ status: "lost", reason: "lost", rect: null });
        expect(by.td).toMatchObject({ status: "exact", rect: null });
        for (const r of [by.ta.rect, by.tb.rect]) {
            expect(Object.values(r).every(Number.isFinite)).toBe(true);
            expect(r.x + r.width).toBeLessThanOrEqual(1280);
        }
        // One marker per anchored place; a click posts canvas-comment-open.
        const markers = await waitButtons(frame, (x) => x.kind === "marker");
        expect(markers.map((m) => m.tids).sort()).toEqual(["ta", "tb"]);
        expect(markers.every((m) => m.text === "1")).toBe(true);
        const ta = markers.find((m) => m.tids === "ta");
        await page.mouse.click(...center(ta));
        await expect.poll(async () => (await messages(page, "canvas-comment-open")).map((m) => [m.gen, m.tid])).toEqual([[41, "ta"]]);
        // Exact text is highlighted with the CSS Highlight API where it exists,
        // or with tinted rectangles.
        const paint = await frame.evaluate(() => ({
            api: !!(window.CSS && CSS.highlights && window.Highlight),
            size: window.CSS && CSS.highlights && CSS.highlights.get("ps-comments") ? CSS.highlights.get("ps-comments").size : 0,
            tints: window.__psCommentsTest.root().querySelectorAll(".tint").length,
        }));
        if (paint.api) expect(paint.size).toBe(2);
        else expect(paint.tints).toBeGreaterThan(0);
        // A new state with new threads never posts results of the old list.
        await page.evaluate(() => { window.msgs = []; });
        await sendState(page, state([thread("tz", gone)], { gen: 41 }));
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).length).toBeGreaterThan(0);
        for (const m of await messages(page, "canvas-comment-resolved")) expect(m.results.map((x) => x.tid)).toEqual(["tz"]);
        await sendState(page, state([thread("ta", a), thread("tb", b), thread("tc", gone)], { gen: 41 }));
        await waitButtons(frame, (x) => x.kind === "marker" && x.tids === "ta");
        // A resolved thread keeps no marker.
        await sendState(page, state([thread("ta", a, { open: false }), thread("tb", b)], { gen: 42 }));
        await expect.poll(async () => (await shadowButtons(frame)).filter((x) => x.kind === "marker").map((m) => m.tids)).toEqual(["tb"]);
    });

    test("an anchor never goes over 8 KB, and a quote never over 1,000 characters", async ({ page }) => {
        const cells = Array.from({ length: 24 }, (_, i) => `<td>${("cell " + i + " ").repeat(40)}</td>`).join("");
        const html = `<!doctype html><html><body><table id="wide"><tr>${cells}</tr></table><p data-k="big">${"word ".repeat(600)}</p></body></html>`;
        const frame = await openCanvas(page, html);
        const sizes = await frame.evaluate(() => {
            const td = document.querySelector("td");
            const cap = window.__kit.capturePart(td);
            const p = window.__kit.capturePart(document.querySelector("[data-k=big]"));
            const bytes = (x) => new TextEncoder().encode(JSON.stringify(x)).length;
            window.__kit.invalidate();
            const back = window.__kit.resolveThread(document, { tid: "w", anchor: cap.anchor, quote: cap.quote, rev: 5 }, { clearedRev: 0 });
            return { cell: bytes(cap.anchor), quote: p.quote.length, status: back.status };
        });
        expect(sizes.cell).toBeLessThanOrEqual(8192);
        expect(sizes.quote).toBeLessThanOrEqual(1000);
        expect(sizes.status).toBe("exact");
    });
});

// --------------------------------------------------------------- diagrams ---

// The part an element or text node belongs to, by its data-k.
const partKOf = (frame, k, { text = false } = {}) => frame.evaluate(({ k, text }) => {
    const el = document.querySelector(`[data-k="${k}"]`);
    const p = window.__kit.partOf(text ? el.firstChild : el);
    return p ? (p.getAttribute("data-k") || p.localName) : null;
}, { k, text });

test.describe("diagrams", () => {
    test("an anonymous svg: each label and the whole svg are parts; a redraw never moves a thread to another box", async ({ page }) => {
        const base = fixture("diagram-anonymous.html");
        let frame = await openCanvas(page, base);
        // Innermost wins: a label is its own part; a bare shape belongs to the svg.
        expect(await partKOf(frame, "orch-label", { text: true })).toBe("orch-label");
        expect(await partKOf(frame, "orch-rect")).toBe("diagram");
        const label = await capturePart(frame, "orch-label");
        expect(label.anchor.target).toMatchObject({ tag: "text", same: { count: 1, index: 0 } });
        expect(label.anchor.target.part).toBeUndefined();
        expect(label.quote).toBe("Orchestrator");
        const worker = await capturePart(frame, "worker-label");
        const sub = await capturePart(frame, "worker-sub");
        const whole = await capturePart(frame, "diagram");
        expect(whole.anchor.target).toMatchObject({ tag: "svg", same: { count: 1, index: 0 } });
        expect(whole.anchor.target.id).toBeUndefined();
        expect(whole.quote).toBe("Operator · submits request · Orchestrator · routes durable work · Worker · executes the turn · Checkpoint · persist or schedule");
        const sel = await captureText(frame, "Orchestrator", "Orchestrator");
        expect(sel).toMatchObject({ quote: "Orchestrator", anchor: { kind: "text", start: { target: { tag: "text" }, offset: 0 }, end: { target: { tag: "text" }, offset: 12 } } });
        // A selection over two labels is clipped to the first label.
        const two = await captureText(frame, "Orch", "routes durable");
        expect(two.quote).toBe("Orchestrator");
        expect(two.anchor.end.target).toEqual(two.anchor.start.target);
        expect(two.anchor.end.offset).toBe(12);
        const all = { label, worker, sub, whole, sel, two };
        const own = { label: "orch-label", worker: "worker-label", sub: "worker-sub", whole: "diagram", sel: "orch-label", two: "orch-label" };
        for (const [k, cap] of Object.entries(all)) expect(await resolveIn(frame, thread(k, cap))).toMatchObject({ status: "exact", k: own[k] });
        // A redraw that changes one label.
        frame = await openCanvas(page, edit(base, [">executes the turn<", ">runs the turn<"]));
        for (const k of ["label", "worker", "sel", "two"]) expect(await resolveIn(frame, thread(k, all[k]))).toMatchObject({ status: "exact", k: own[k] });
        expect(await resolveIn(frame, thread("sub", sub))).toMatchObject({ status: "lost", k: null });
        expect(await resolveIn(frame, thread("whole", whole))).toMatchObject({ status: "lost", k: null });
        // Two equal labels: a new twin makes a unique label ambiguous, and
        // deleting the commented twin never moves the thread to the other one.
        frame = await openCanvas(page, edit(base, [">Checkpoint<", ">Orchestrator<"]));
        expect(await resolveIn(frame, thread("label", label))).toMatchObject({ status: "lost", k: null });
        const first = await capturePart(frame, "orch-label");
        expect(first.anchor.target.same).toMatchObject({ count: 2, index: 0 });
        frame = await openCanvas(page, edit(base, [">Orchestrator<", "><"], [">Checkpoint<", ">Orchestrator<"]));
        expect(await resolveIn(frame, thread("first", first))).toMatchObject({ status: "lost", k: null });
        // With an svg id, a changed diagram stays on itself as "text changed".
        const withId = edit(base, [`<svg data-k="diagram"`, `<svg id="flow" data-k="diagram"`]);
        frame = await openCanvas(page, withId);
        const named = await capturePart(frame, "diagram");
        expect(named.anchor.target).toMatchObject({ tag: "svg", id: "flow" });
        frame = await openCanvas(page, edit(withId, [">executes the turn<", ">runs the turn<"]));
        expect(await resolveIn(frame, thread("named", named))).toMatchObject({ status: "approximate", reason: "text-changed", k: "diagram" });
    });

    test("a grouped svg: a <g id data-part> box is a part, and a changed label stays in its box", async ({ page }) => {
        const base = fixture("diagram-grouped.html");
        let frame = await openCanvas(page, base);
        expect(await partKOf(frame, "orch-rect")).toBe("orch");
        expect(await partKOf(frame, "orch-label", { text: true })).toBe("orch-label");
        const box = await capturePart(frame, "orch");
        expect(box.anchor.target).toMatchObject({ tag: "g", id: "n-orch", part: { svg: "#lifecycle", name: "orch" } });
        expect(box.quote).toBe("Orchestrator · routes durable work");
        const sub = await capturePart(frame, "orch-sub");
        expect(sub.anchor.target.scope).toEqual({ id: "n-orch", path: "text:1" });
        const other = await capturePart(frame, "worker");
        const whole = await capturePart(frame, "diagram");
        expect(whole.anchor.target).toMatchObject({ tag: "svg", id: "lifecycle" });
        // Boxes drawn in another order stay exact. The whole svg reads its
        // text in a new order, so it is "text changed", on itself.
        const workerG = /<g id="n-worker"[\s\S]*?<\/g>\n/.exec(base)[0];
        frame = await openCanvas(page, edit(base, [workerG, ""], [`<g id="n-operator"`, workerG + `<g id="n-operator"`]));
        for (const [k, cap, own] of [["b", box, "orch"], ["s", sub, "orch-sub"], ["o", other, "worker"]]) {
            expect(await resolveIn(frame, thread(k, cap))).toMatchObject({ status: "exact", k: own });
        }
        expect(await resolveIn(frame, thread("w", whole))).toMatchObject({ status: "approximate", reason: "text-changed", k: "diagram" });
        frame = await openCanvas(page, edit(base, [">routes durable work<", ">routes all durable work<"]));
        expect(await resolveIn(frame, thread("b", box))).toMatchObject({ status: "approximate", reason: "text-changed", k: "orch" });
        expect(await resolveIn(frame, thread("s", sub))).toMatchObject({ status: "approximate", reason: "moved", k: "orch" });
        expect(await resolveIn(frame, thread("o", other))).toMatchObject({ status: "exact", k: "worker" });
        expect(await resolveIn(frame, thread("w", whole))).toMatchObject({ status: "approximate", reason: "text-changed", k: "diagram" });
    });

    test("HTML boxes with data-part are parts, named within their nearest id", async ({ page }) => {
        const base = fixture("diagram-html.html");
        let frame = await openCanvas(page, base);
        expect(await partKOf(frame, "orch-label", { text: true })).toBe("orch");
        const box = await capturePart(frame, "orch");
        expect(box.anchor.target).toMatchObject({ tag: "div", part: { svg: "html#flow", name: "orch" } });
        expect(box.quote).toBe("Orchestrator routes durable work");
        frame = await openCanvas(page, edit(base, [">routes durable work<", ">routes work<"]));
        expect(await resolveIn(frame, thread("b", box))).toMatchObject({ status: "approximate", reason: "text-changed", k: "orch" });
        // Another box with the old text but another name never takes the thread.
        frame = await openCanvas(page, edit(base, [`data-part="orch"`, `data-part="router"`]));
        const r = await resolveIn(frame, thread("b", box));
        expect(r.status).not.toBe("exact");
        expect(r.k).not.toBe("orch");
    });

    test("threads on a label, a selection and the whole svg get markers", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("diagram-anonymous.html"));
        const threads = [
            thread("t-svg", await capturePart(frame, "diagram")),
            thread("t-label", await capturePart(frame, "worker-label")),
            thread("t-sel", await captureText(frame, "Orchestrator", "Orchestrator")),
        ];
        await sendState(page, state(threads));
        await expect.poll(async () => (await shadowButtons(frame)).filter((b) => b.kind === "marker").map((b) => b.tids).sort()).toEqual(["t-label", "t-sel", "t-svg"]);
        await expect.poll(async () => {
            const res = (await messages(page, "canvas-comment-resolved")).at(-1);
            return res ? res.results.map((x) => x.status + ":" + !!x.rect) : [];
        }).toEqual(["exact:true", "exact:true", "exact:true"]);
    });

    for (const width of [1280, 390]) {
        test(`at ${width} px: hover a label, a bare shape, a group, an HTML box; select a label`, async ({ page }) => {
            await page.setViewportSize({ width, height: 800 });
            let frame = await openCanvas(page, fixture("diagram-anonymous.html"));
            await sendState(page, state());
            const clickButton = async (pred, n) => {
                const [b] = await waitButtons(frame, pred);
                expect(insideView(b, width, 800)).toBe(true);
                await page.mouse.move(...center(b), { steps: 4 });
                await page.mouse.click(...center(b));
                await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(n);
                return (await messages(page, "canvas-comment-target"))[n - 1];
            };
            // A label: the button is for the label, and the way to it crosses the box.
            const label = await rectOf(frame, `[data-k="orch-label"]`);
            await page.mouse.move(label.x + label.w / 2, label.y + label.h / 2);
            let t = await clickButton((b) => b.kind === "part" && Math.abs(b.x - (label.right + 6)) < 3, 1);
            expect(t).toMatchObject({ quote: "Orchestrator", anchor: { kind: "part", target: { tag: "text" } } });
            // A bare shape: the button is for the whole svg.
            const svg = await rectOf(frame, `[data-k="diagram"]`);
            const box = await rectOf(frame, `[data-k="worker-rect"]`);
            await page.mouse.move(box.x + box.w / 2, box.y + box.h * 0.93);
            t = await clickButton((b) => b.kind === "part" && Math.abs(b.x - (svg.right + 6)) < 3, 2);
            expect(t.anchor.target.tag).toBe("svg");
            // A label selection.
            await frame.evaluate(() => {
                const n = document.querySelector(`[data-k="orch-label"]`).firstChild;
                getSelection().setBaseAndExtent(n, 0, n, 12);
            });
            t = await clickButton((b) => b.kind === "sel", 3);
            expect(t).toMatchObject({ quote: "Orchestrator", anchor: { kind: "text", start: { target: { tag: "text" } } } });
            // A group box.
            frame = await openCanvas(page, fixture("diagram-grouped.html"));
            await sendState(page, state());
            const g = await rectOf(frame, `[data-k="orch"]`);
            await page.mouse.move(g.x + g.w / 2, g.y + g.h * 0.93);
            t = await clickButton((b) => b.kind === "part" && Math.abs(b.x - (g.right + 6)) < 3, 1);
            expect(t.anchor.target).toMatchObject({ tag: "g", id: "n-orch", part: { name: "orch" } });
            // An HTML box, hovered on its label.
            frame = await openCanvas(page, fixture("diagram-html.html"));
            await sendState(page, state());
            const hl = await rectOf(frame, `[data-k="orch-label"]`);
            await page.mouse.move(hl.x + hl.w / 2, hl.y + hl.h / 2);
            t = await clickButton((b) => b.kind === "part", 1);
            expect(t.anchor.target).toMatchObject({ tag: "div", part: { svg: "html#flow", name: "orch" } });
        });
    }
});

// ------------------------------------------------------------ leaf blocks ---

// Is the element with this data-k a part, and which parts are there, by data-k.
const isPartK = (frame, k) => frame.evaluate((key) => window.__kit.isPart(document.querySelector(`[data-k="${key}"]`)), k);
const partKeys = (frame) => frame.evaluate(() => { window.__kit.invalidate(); return window.__kit.allParts(document).map((el) => el.getAttribute("data-k") || el.localName); });
const kpi = () => fixture("kpi.html");
const CARDS = ["sat", "nps", "sat2", "users", "uptime"];
// The same page with an id on every card.
const kpiWithIds = () => CARDS.reduce((h, k) => edit(h, [`data-k="${k}"><strong`, `id="kpi-${k}" data-k="${k}"><strong`]), kpi());
const card = (k) => new RegExp(`<div class="kpi"[^>]*data-k="${k}">[\\s\\S]*?</div>\\n`);
const cardHtml = (html, k) => card(k).exec(html)[0];

async function noPartButton(frame, ms = 450) {
    await new Promise((r) => setTimeout(r, ms));
    return (await shadowButtons(frame)).filter((b) => b.kind === "part");
}

test.describe("leaf blocks", () => {
    test("KPI cards are parts, the wrapper is not, the innermost part wins, at every width", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        let frame = await openCanvas(page, kpi());
        for (const k of CARDS) expect(await isPartK(frame, k), k).toBe(true);
        expect(await isPartK(frame, "grid")).toBe(false);
        expect(await isPartK(frame, "metrics")).toBe(true);
        expect(await partKOf(frame, "sat-value", { text: true })).toBe("sat");
        expect(await partKOf(frame, "grid")).toBe("metrics");
        const sat = await capturePart(frame, "sat");
        expect(sat.quote).toBe("4.7 / 5 Satisfaction");
        expect(sat.anchor.target).toMatchObject({ tag: "div", classes: "kpi", same: { count: 2, index: 0 } });
        expect((await capturePart(frame, "sat2")).anchor.target.same).toMatchObject({ count: 2, index: 1 });
        const region = await capturePart(frame, "metrics");
        expect(region.anchor.target).toMatchObject({ tag: "section", label: "Key metrics" });
        expect(region.quote.startsWith("4.7 / 5 Satisfaction")).toBe(true);
        const wide = await partKeys(frame);
        expect(wide).toContain("note");
        await page.setViewportSize({ width: 390, height: 800 });
        frame = await openCanvas(page, kpi());
        expect(await partKeys(frame)).toEqual(wide);
    });

    test("a redraw that changes one card: lost without ids, text changed with ids; the others stay exact", async ({ page }) => {
        for (const [name, base] of [["no ids", kpi()], ["ids", kpiWithIds()]]) {
            let frame = await openCanvas(page, base);
            const caps = {};
            for (const k of CARDS) caps[k] = await capturePart(frame, k);
            frame = await openCanvas(page, edit(base, ["99.95%", "99.90%"]));
            for (const k of CARDS.filter((x) => x !== "uptime")) expect(await resolveIn(frame, thread(k, caps[k])), name + " " + k).toMatchObject({ status: "exact", k });
            const r = await resolveIn(frame, thread("u", caps.uptime));
            if (name === "ids") expect(r).toMatchObject({ status: "approximate", reason: "text-changed", k: "uptime" });
            else expect(r).toMatchObject({ status: "lost", k: null });
        }
    });

    test("reordered cards: exact with ids; without ids the equal twins are never swapped", async ({ page }) => {
        let base = kpiWithIds();
        let frame = await openCanvas(page, base);
        let caps = {};
        for (const k of CARDS) caps[k] = await capturePart(frame, k);
        const moved = edit(base, [cardHtml(base, "sat2"), ""], [cardHtml(base, "sat"), cardHtml(base, "sat2") + cardHtml(base, "sat")]);
        frame = await openCanvas(page, edit(moved, [cardHtml(moved, "users"), ""], [cardHtml(moved, "sat2"), cardHtml(moved, "users") + cardHtml(moved, "sat2")]));
        for (const k of CARDS) expect(await resolveIn(frame, thread(k, caps[k])), k).toMatchObject({ status: "exact", k });
        base = kpi();
        frame = await openCanvas(page, base);
        caps = {};
        for (const k of CARDS) caps[k] = await capturePart(frame, k);
        // users moves to the front: both twins get new neighbours.
        frame = await openCanvas(page, edit(base, [cardHtml(base, "users"), ""], [cardHtml(base, "sat"), cardHtml(base, "users") + cardHtml(base, "sat")]));
        for (const [k, other] of [["sat", "sat2"], ["sat2", "sat"]]) {
            const r = await resolveIn(frame, thread(k, caps[k]));
            expect(r.status, k).not.toBe("exact");
            expect(r.k, k).not.toBe(other);
        }
        // A unique card with new neighbours and no scope or label to vouch for it: lost, as a paragraph is.
        expect(await resolveIn(frame, thread("users", caps.users))).toMatchObject({ status: "lost", k: null });
        // The last card keeps only its missing next neighbour, which never vouches (F-1).
        expect(await resolveIn(frame, thread("uptime", caps.uptime))).toMatchObject({ status: "lost", k: null });
        // The first twin is deleted: its thread does not move to the survivor.
        frame = await openCanvas(page, edit(base, [cardHtml(base, "sat"), ""]));
        expect(await resolveIn(frame, thread("sat", caps.sat))).toMatchObject({ status: "lost", k: null });
        expect((await resolveIn(frame, thread("sat2", caps.sat2))).status).not.toBe("exact");
    });

    test("a card takes its own comment; a named region gives none in its gaps; a link and a button keep their clicks", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, kpi());
        await sendState(page, state());
        const click = async (pred, n) => {
            const [b] = await waitButtons(frame, pred);
            expect(insideView(b, 1280, 800)).toBe(true);
            await page.mouse.move(...center(b), { steps: 3 });
            await page.mouse.click(...center(b));
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(n);
            return (await messages(page, "canvas-comment-target"))[n - 1];
        };
        // The value inside a card gives the card button.
        const v = await rectOf(frame, `[data-k="sat-value"]`);
        const sat = await rectOf(frame, `[data-k="sat"]`);
        await page.mouse.move(v.x + 5, v.y + v.h / 2);
        let t = await click((b) => b.kind === "part" && Math.abs(b.x - (sat.right + 6)) < 3, 1);
        expect(t).toMatchObject({ quote: "4.7 / 5 Satisfaction", anchor: { kind: "part", target: { tag: "div", classes: "kpi" } } });
        // The gap between cards is not the region's own text: no region button there. The picker offers the region.
        const region = await rectOf(frame, `[data-k="metrics"]`);
        await page.mouse.move(sat.right + 8, sat.y + sat.h / 2);
        expect(await noPartButton(frame)).toEqual([]);
        expect(region.w).toBeGreaterThan(0);
        // A link and a button in a card get no comment button and keep their clicks.
        await page.mouse.move(5, 5);
        for (const k of ["uptime-link", "uptime-btn"]) {
            const r = await rectOf(frame, `[data-k="${k}"]`);
            await page.mouse.move(r.x + r.w / 2, r.y + r.h / 2);
            expect(await noPartButton(frame), k).toEqual([]);
            await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
        }
        expect(await frame.evaluate(() => window.log.slice())).toEqual(["link:false", "refresh:false"]);
    });

    test("L-1: a card that gains nested content keeps its thread only by its key, never on a new leaf", async ({ page }) => {
        const trend = (h, k) => edit(h, [cardHtml(h, k), cardHtml(h, k).replace("</div>", `<div class="trend" data-k="trend"><p data-k="trend-p">Up 3% this week</p></div></div>`)]);
        const wrap = (h, k) => edit(h, [cardHtml(h, k), cardHtml(h, k).replace("><strong", `><div class="body" data-k="${k}-body"><strong`).replace("</div>", "</div></div>")]);
        // With ids: approximate on the card itself.
        let base = kpiWithIds();
        let frame = await openCanvas(page, base);
        const users = await capturePart(frame, "users");
        const sat = await capturePart(frame, "sat");
        frame = await openCanvas(page, trend(base, "users"));
        expect(await isPartK(frame, "users")).toBe(false);
        expect(await partKOf(frame, "trend-p", { text: true })).toBe("trend-p");
        expect(await resolveIn(frame, thread("u", users))).toMatchObject({ status: "approximate", reason: "text-changed", k: "users" });
        frame = await openCanvas(page, wrap(base, "sat"));
        expect(await isPartK(frame, "sat-body")).toBe(true);
        expect(await resolveIn(frame, thread("s", sat))).toMatchObject({ status: "approximate", reason: "text-changed", k: "sat" });
        // Without ids: lost, never the new inner leaf or the twin.
        base = kpi();
        frame = await openCanvas(page, base);
        const users2 = await capturePart(frame, "users");
        const sat2 = await capturePart(frame, "sat");
        frame = await openCanvas(page, trend(base, "users"));
        expect(await capturePart(frame, "users")).toBeNull();
        expect(await resolveIn(frame, thread("u", users2))).toMatchObject({ status: "lost", k: null });
        frame = await openCanvas(page, wrap(base, "sat"));
        expect(await resolveIn(frame, thread("s", sat2))).toMatchObject({ status: "lost", k: null });
    });

    test("L-2: a missing or duplicated key never falls back to anonymous matching", async ({ page }) => {
        const base = kpiWithIds();
        let frame = await openCanvas(page, base);
        const users = await capturePart(frame, "users");
        // Ids gone, text the same: no anonymous match.
        frame = await openCanvas(page, CARDS.reduce((h, k) => edit(h, [`id="kpi-${k}" `, ""]), base));
        expect(await resolveIn(frame, thread("u", users))).toMatchObject({ status: "lost", k: null });
        // The id on two cards.
        frame = await openCanvas(page, edit(base, [`id="kpi-nps"`, `id="kpi-users"`]));
        expect(await resolveIn(frame, thread("u", users))).toMatchObject({ status: "lost", k: null });
        // A scoped data-part name on two cards: the scope, never a card.
        const parts = edit(kpi(), [`<div class="grid" data-k="grid">`, `<div class="grid" id="board" data-k="grid">`],
            [`class="kpi" data-k="users"`, `class="kpi" data-part="users" data-k="users"`]);
        frame = await openCanvas(page, parts);
        const named = await capturePart(frame, "users");
        expect(named.anchor.target.part).toEqual({ svg: "html#board", name: "users" });
        frame = await openCanvas(page, edit(parts, [`class="kpi" data-k="nps"`, `class="kpi" data-part="users" data-k="nps"`]));
        expect(await resolveIn(frame, thread("n", named))).toMatchObject({ status: "approximate", reason: "moved", k: "grid" });
    });

    test("L-3: hidden copies stay in the identity index; no button on them; their threads never move to a visible twin", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const base = `<!doctype html><html><body style="padding:16px 56px 16px 16px">
<div class="kpi" data-k="hid" hidden><strong>4.7 / 5</strong><span>Satisfaction</span></div>
<div class="kpi" data-k="vis"><strong>4.7 / 5</strong><span>Satisfaction</span></div>
<div class="kpi" data-k="deco" aria-hidden="true"><strong>Decor</strong><span>only</span></div>
<p data-k="end">End.</p></body></html>`;
        let frame = await openCanvas(page, base);
        expect(await isPartK(frame, "hid")).toBe(true);
        const hid = await capturePart(frame, "hid");
        expect(hid.anchor.target.same).toMatchObject({ count: 2, index: 0 });
        frame = await openCanvas(page, edit(base, [`<div class="kpi" data-k="hid" hidden><strong>4.7 / 5</strong><span>Satisfaction</span></div>\n`, ""]));
        const r = await resolveIn(frame, thread("h", hid));
        expect(r.status).not.toBe("exact");
        expect(r.k).not.toBe("vis");
        frame = await openCanvas(page, base);
        await sendState(page, state());
        const deco = await rectOf(frame, `[data-k="deco"]`);
        await page.mouse.move(deco.x + 5, deco.y + deco.h / 2);
        expect(await noPartButton(frame)).toEqual([]);
        const vis = await rectOf(frame, `[data-k="vis"]`);
        await page.mouse.move(vis.x + 5, vis.y + vis.h / 2);
        await waitButtons(frame, (b) => b.kind === "part");
    });

    test("L-4: role, label and classes support anonymous matches and never block keyed ones", async ({ page }) => {
        // Keyed: a class change does not matter.
        let base = edit(kpiWithIds(), [`class="kpi" id="kpi-sat"`, `class="selected kpi" id="kpi-sat"`]);
        let frame = await openCanvas(page, base);
        const sat = await capturePart(frame, "sat");
        expect(sat.anchor.target.classes).toBe("kpi selected");
        frame = await openCanvas(page, edit(base, [`class="selected kpi" id="kpi-sat"`, `class="kpi" id="kpi-sat"`]));
        expect(await resolveIn(frame, thread("s", sat))).toMatchObject({ status: "exact", k: "sat" });
        // Anonymous: a class change with the same neighbours stays exact.
        base = kpi();
        frame = await openCanvas(page, base);
        const users = await capturePart(frame, "users");
        const region = await capturePart(frame, "metrics");
        frame = await openCanvas(page, edit(base, [`class="kpi" data-k="users"`, `class="kpi selected" data-k="users"`], [`aria-label="Key metrics"`, `aria-label="Indicateurs clés"`]));
        expect(await resolveIn(frame, thread("u", users))).toMatchObject({ status: "exact", k: "users" });
        // A translated label: the region still matches by its text.
        expect(await resolveIn(frame, thread("r", region))).toMatchObject({ status: "exact", k: "metrics" });
        // A unique label vouches for a unique card whose neighbours both changed.
        base = edit(kpi(), [`class="kpi" data-k="users"`, `class="kpi" aria-label="Users now" data-k="users"`]);
        frame = await openCanvas(page, base);
        const lab = await capturePart(frame, "users");
        expect(lab.anchor.target.label).toBe("Users now");
        frame = await openCanvas(page, edit(base, [cardHtml(base, "users"), ""], [cardHtml(base, "sat"), cardHtml(base, "users") + cardHtml(base, "sat")]));
        expect(await resolveIn(frame, thread("l", lab))).toMatchObject({ status: "exact", k: "users" });
        // A label is never a key: moved to the equal twin, it does not pull the thread there.
        base = edit(kpi(), [`class="kpi" data-k="sat"`, `class="kpi" aria-label="CSAT US" data-k="sat"`]);
        frame = await openCanvas(page, base);
        const us = await capturePart(frame, "sat");
        frame = await openCanvas(page, edit(base, [`class="kpi" aria-label="CSAT US" data-k="sat"`, `class="kpi" data-k="sat"`], [`class="kpi" data-k="sat2"`, `class="kpi" aria-label="CSAT US" data-k="sat2"`]));
        const moved = await resolveIn(frame, thread("m", us));
        expect(moved.k).not.toBe("sat2");
        // A label that is not unique is not recorded.
        frame = await openCanvas(page, edit(base, [`class="kpi" data-k="sat2"`, `class="kpi" aria-label="CSAT US" data-k="sat2"`]));
        expect((await capturePart(frame, "sat")).anchor.target.label).toBeUndefined();
    });

    test("L-5: controls, custom controls and editable areas stop the hover; the picker reaches summary and custom controls", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const html = `<!doctype html><html><body style="padding:16px 80px 16px 16px;font:15px system-ui">
<details open><summary data-k="sum">More detail</summary><p data-k="body">Body text.</p></details>
<div role="button" tabindex="0" data-k="custom">Open report</div>
<div contenteditable="true" data-k="ed">Editable notes</div>
<a href="#x" data-k="cardlink"><div data-k="inlink">Linked card</div></a>
<div class="card" data-k="card"><span data-k="card-text">Card text</span> <button type="button" data-k="go">Go</button></div>
<div style="visibility:hidden" data-k="vh">Secret</div>
</body></html>`;
        const frame = await openCanvas(page, html);
        expect(await isPartK(frame, "sum")).toBe(true);
        expect(await isPartK(frame, "custom")).toBe(true);
        expect(await isPartK(frame, "ed")).toBe(false);
        expect(await isPartK(frame, "inlink")).toBe(false);
        expect(await isPartK(frame, "card")).toBe(true);
        await sendState(page, state());
        for (const k of ["sum", "custom", "ed", "inlink", "go"]) {
            const r = await rectOf(frame, `[data-k="${k}"]`);
            await page.mouse.move(r.x + 3, r.y + r.h / 2);
            expect(await noPartButton(frame), k).toEqual([]);
        }
        const c = await rectOf(frame, `[data-k="card-text"]`);
        await page.mouse.move(c.x + 3, c.y + c.h / 2);
        await waitButtons(frame, (b) => b.kind === "part");
        await page.mouse.click(2, 2);
        await page.keyboard.press("Control+Alt+KeyM");
        await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.pickerKeys().length)).toBeGreaterThan(0);
        const keys = await frame.evaluate(() => window.__psCommentsTest.pickerKeys());
        expect(keys).toEqual(expect.arrayContaining(["sum", "custom", "card", "body"]));
        expect(keys).not.toContain("ed");
        expect(keys).not.toContain("inlink");
        expect(keys).not.toContain("vh");
    });

    test("L-6: an id alone does not make a region; one hover button holds its target on the way", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const html = `<!doctype html><html><body style="margin:0;padding:16px 80px 16px 16px;font:15px system-ui">
<div id="app" data-k="app" style="padding:30px"><div class="grid" style="display:flex;gap:30px">
<div class="kpi" data-k="a" style="padding:10px;border:1px solid #999">Alpha card</div><div class="kpi" data-k="b" style="padding:10px;border:1px solid #999">Beta card</div></div>
<h2 id="t2" data-k="t2">Totals</h2><div aria-labelledby="t2" data-k="named"><p>One.</p><p>Two.</p></div>
<nav role="navigation" data-k="nav"><p>Home</p><p>Docs</p></nav></div></body></html>`;
        const frame = await openCanvas(page, html);
        expect(await isPartK(frame, "app")).toBe(false);
        expect(await isPartK(frame, "named")).toBe(true);
        expect(await isPartK(frame, "nav")).toBe(false);
        await sendState(page, state());
        await page.mouse.move(20, 20);
        expect(await noPartButton(frame)).toEqual([]);
        // Card A's button sits over card B; the pointer crosses B on its way.
        const a = await rectOf(frame, `[data-k="a"]`);
        const b = await rectOf(frame, `[data-k="b"]`);
        await page.mouse.move(a.x + 5, a.y + a.h / 2);
        const [btn] = await waitButtons(frame, (x) => x.kind === "part" && Math.abs(x.x - (a.right + 6)) < 3);
        await page.mouse.move(b.x + 4, b.y + b.h / 2);
        await page.mouse.move(...center(btn), { steps: 2 });
        await page.mouse.click(...center(btn));
        await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
        expect((await messages(page, "canvas-comment-target"))[0].quote).toBe("Alpha card");
    });

    test("L-7: one index per page change, none on resize or hover; the picker is capped, resolution is not", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const items = Array.from({ length: 1200 }, (_, i) => `<li data-k="i${i}">Item ${i}</li>`).join("");
        const html = edit(kpi(), [`<p data-k="note"`, `<ul>${items}</ul><p data-k="note"`]);
        const frame = await openCanvas(page, html);
        const far = await capturePart(frame, "i1150");
        await sendState(page, state([thread("far", far)]));
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).length).toBeGreaterThan(0);
        await page.waitForTimeout(400);
        const builds = await frame.evaluate(() => window.__psCommentsTest.indexBuilds());
        expect(builds).toBeGreaterThan(0);
        await page.setViewportSize({ width: 390, height: 800 });
        await page.waitForTimeout(150);
        await page.setViewportSize({ width: 1280, height: 800 });
        for (const k of CARDS) {
            const r = await rectOf(frame, `[data-k="${k}"]`);
            await page.mouse.move(r.x + 5, r.y + 5);
        }
        await page.waitForTimeout(400);
        expect(await frame.evaluate(() => window.__psCommentsTest.indexBuilds())).toBe(builds);
        await frame.evaluate(() => { document.querySelector("[data-k=title]").textContent = "Service health now"; });
        await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.indexBuilds())).toBeGreaterThan(builds);
        expect((await messages(page, "canvas-comment-resolved")).at(-1).results[0].status).toBe("exact");
        await page.waitForTimeout(400);
        const before = await frame.evaluate(() => window.__psCommentsTest.indexBuilds());
        await page.mouse.click(2, 2);
        await page.keyboard.press("Control+Alt+KeyM");
        await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.pickerKeys().length)).toBe(1000);
        // Opening the picker on an unchanged page reuses the index.
        expect(await frame.evaluate(() => window.__psCommentsTest.indexBuilds())).toBe(before);
    });

    test("review: class is not identity, a grown card is not a part, keys are counted everywhere", async ({ page }) => {
        // A unique card with the same class, moved to another section: not exact.
        let base = `<!doctype html><html><body><section id="a"><h2>A</h2><div class="k" data-k="x">Revenue 12</div><p>a1</p></section><section id="b"><h2>B</h2><p>b1</p></section></body></html>`;
        let frame = await openCanvas(page, base);
        const card = await capturePart(frame, "x");
        frame = await openCanvas(page, edit(base, [`<div class="k" data-k="x">Revenue 12</div>`, ""], [`<p>b1</p>`, `<p>b1</p><div class="k" data-k="x2">Revenue 12</div>`]));
        expect(await resolveIn(frame, thread("c", card))).toMatchObject({ status: "approximate", reason: "moved", k: "a" });
        // A card that grew into a container with the same text: not exact on the container.
        base = `<!doctype html><html><body><section id="s"><div data-k="g">Alpha</div></section></body></html>`;
        frame = await openCanvas(page, base);
        const grown = await capturePart(frame, "g");
        frame = await openCanvas(page, edit(base, [`<div data-k="g">Alpha</div>`, `<div data-k="g"><p data-k="gp">Alpha</p></div>`]));
        expect(await resolveIn(frame, thread("g", grown))).toMatchObject({ status: "approximate", reason: "moved", k: "s" });
        // An id that a skipped element also holds is duplicated.
        base = `<!doctype html><html><body><div id="kk" data-k="kk">Alpha</div><p>x</p></body></html>`;
        frame = await openCanvas(page, base);
        const keyed = await capturePart(frame, "kk");
        frame = await openCanvas(page, edit(base, [`<p>x</p>`, `<p>x</p><template id="kk"></template>`]));
        expect(await resolveIn(frame, thread("k", keyed))).toMatchObject({ status: "lost", k: null });
        // An agent override that names a duplicated id is not placed.
        const short = { tid: "o", anchor: keyed.anchor, quote: keyed.quote, rev: 5, count: 1, open: true, override: { rev: 5, anchor: { kind: "part", target: { tag: "div", id: "kk" } } } };
        frame = await openCanvas(page, edit(base, [`<p>x</p>`, `<p>x</p><div id="kk" data-k="kk2">Alpha</div>`]));
        expect((await resolveIn(frame, short)).override).toBe(false);
        // Text inside a control does not make its wrapper a leaf; all menu roles are controls.
        frame = await openCanvas(page, `<!doctype html><html><body><div data-k="w"><button>Buy</button></div><div role="menuitemcheckbox" data-k="m">Bold</div></body></html>`);
        expect(await isPartK(frame, "w")).toBe(false);
        expect(await frame.evaluate(() => window.__kit.hoverPartOf(document.querySelector("[data-k=m]").firstChild))).toBeNull();
    });

    test("F-1: an anonymous part stays in its scope; equal twins go to the scope; empty neighbours never vouch", async ({ page }) => {
        const c = (k, t) => `<div class="kpi" data-k="${k}">${t}</div>`;
        const two = (n, s, ids = false) => `<!doctype html><html><body><section ${ids ? `id="north" ` : ""}aria-label="North" data-k="north"><div class="grid">${n}</div></section>`
            + `<section ${ids ? `id="south" ` : ""}aria-label="South" data-k="south"><div class="grid">${s}</div></section></body></html>`;
        // A KPI replaced in North does not pass its thread to an equal KPI in South.
        for (const ids of [false, true]) {
            let frame = await openCanvas(page, two(c("rev", "Revenue 12") + c("u1", "Users 5"), c("cost", "Cost 3") + c("u2", "Users 5"), ids));
            const rev = await capturePart(frame, "rev");
            expect(await resolveIn(frame, thread("r", rev)), String(ids)).toMatchObject({ status: "exact", k: "rev" });
            frame = await openCanvas(page, two(c("rev", "Revenue 15") + c("u1", "Users 5"), c("rev2", "Revenue 12") + c("u2", "Users 5"), ids));
            expect(await resolveIn(frame, thread("r", rev)), String(ids)).toMatchObject(ids ? { status: "approximate", reason: "moved", k: "north" } : { status: "lost", k: null });
        }
        // Two equal cards with the same neighbours: the thread stays on the scope, before and after they swap.
        const board = (keys) => `<!doctype html><html><body><div id="board" data-k="board">${keys.map((k) => c(k, k[0] === "a" ? "Alpha" : "Beta")).join("")}</div></body></html>`;
        let frame = await openCanvas(page, board(["b1", "a1", "b2", "a2", "b3"]));
        const a1 = await capturePart(frame, "a1");
        expect(a1.anchor.target.same).toMatchObject({ count: 2, index: 0 });
        expect(await resolveIn(frame, thread("a", a1))).toMatchObject({ status: "approximate", reason: "moved", k: "board" });
        frame = await openCanvas(page, board(["b1", "a2", "b2", "a1", "b3"]));
        expect(await resolveIn(frame, thread("a", a1))).toMatchObject({ status: "approximate", reason: "moved", k: "board" });
        // The last card keeps no neighbour after it: that empty side does not vouch for it.
        const grid = (cards) => `<!doctype html><html><body><h1>Board</h1><div class="grid">${cards}</div></body></html>`;
        frame = await openCanvas(page, grid(c("u", "Users 5") + c("c", "Cost 3") + c("r", "Revenue 12")));
        const r = await capturePart(frame, "r");
        expect(await resolveIn(frame, thread("r", r))).toMatchObject({ status: "exact", k: "r" });
        frame = await openCanvas(page, grid(c("c", "Cost 9") + c("r", "Revenue 12")));
        expect(await resolveIn(frame, thread("r", r))).toMatchObject({ status: "lost", k: null });
        // An only child in the same place stays exact.
        frame = await openCanvas(page, grid(`<div class="card"><p data-k="only">Hello there</p></div>`));
        const only = await capturePart(frame, "only");
        expect(await resolveIn(frame, thread("o", only))).toMatchObject({ status: "exact", k: "only" });
    });

    test("F-2: the comment button never covers an app control; a control clears the hover at once; a region needs its own text", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const html = `<!doctype html><html><body style="margin:0;padding:8px;font:15px system-ui">
<div class="card" data-k="card" style="position:relative;padding:12px 60px 12px 12px;border:1px solid #999"><span data-k="card-text">Quarterly revenue is up</span>
<button type="button" data-k="close" style="position:absolute;top:0;right:0;width:44px;height:40px">X</button></div>
<section aria-label="Totals" data-k="totals" style="margin-top:20px;padding:10px 10px 10px 10px"><span data-k="own">Totals for the year</span><p data-k="t1">One</p><p data-k="t2">Two</p></section>
<script>window.log = []; document.querySelector("[data-k=close]").addEventListener("click", (e) => log.push("close:" + e.defaultPrevented));</script>
</body></html>`;
        const frame = await openCanvas(page, edit(html, [`<span data-k="own">Totals for the year</span>`, `Totals for the year`]));
        await sendState(page, state());
        const text = await rectOf(frame, `[data-k="card-text"]`);
        const close = await rectOf(frame, `[data-k="close"]`);
        await page.mouse.move(text.x + 5, text.y + text.h / 2);
        const [b] = await waitButtons(frame, (x) => x.kind === "part");
        const covers = b.x < close.right && b.x + b.w > close.x && b.y < close.bottom && b.y + b.h > close.y;
        expect(covers, JSON.stringify({ b, close })).toBe(false);
        // Onto the app button: the comment button goes at once, and the app gets its click.
        await page.mouse.move(close.x + close.w / 2, close.y + close.h / 2);
        await page.waitForTimeout(120);
        expect((await shadowButtons(frame)).filter((x) => x.kind === "part")).toEqual([]);
        await page.mouse.click(close.x + close.w / 2, close.y + close.h / 2);
        expect(await frame.evaluate(() => window.log.slice())).toEqual(["close:false"]);
        expect(await messages(page, "canvas-comment-target")).toEqual([]);
        // A named region: its own text gives its button; its padding and its child parts do not.
        const totals = await rectOf(frame, `[data-k="totals"]`);
        await page.mouse.move(totals.right - 20, totals.y + 4);
        expect(await noPartButton(frame)).toEqual([]);
        const own = await frame.evaluate(() => {
            const n = document.querySelector("[data-k=totals]").firstChild;
            const r = document.createRange();
            r.selectNodeContents(n);
            const q = r.getBoundingClientRect();
            return { x: q.left, y: q.top, w: q.width, h: q.height };
        });
        const commentOn = async (x, y, n) => {
            await page.mouse.move(x, y);
            const [btn] = await waitButtons(frame, (b) => b.kind === "part");
            await page.mouse.move(...center(btn), { steps: 2 });
            await page.mouse.click(...center(btn));
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(n);
            return (await messages(page, "canvas-comment-target"))[n - 1].anchor.target;
        };
        expect(await commentOn(own.x + own.w / 2, own.y + own.h / 2, 1)).toMatchObject({ tag: "section", label: "Totals" });
        await page.mouse.move(2, 2);
        expect(await noPartButton(frame)).toEqual([]);
        const t1 = await rectOf(frame, `[data-k="t1"]`);
        expect(await commentOn(t1.x + 3, t1.y + t1.h / 2, 2)).toMatchObject({ tag: "p", text: "One" });
    });

    test("F-3: hidden twins get no marker or highlight; selections in controls get no button; commits check the part again", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const html = `<!doctype html><html><head><style>
body{margin:0;padding:16px 60px 16px 16px;font:15px system-ui}
.narrow{visibility:hidden} @media (max-width:600px){.wide{visibility:hidden}.narrow{visibility:visible}}
.stack{position:relative;height:60px}.stack>div{position:absolute;inset:0;padding:8px;border:1px solid #999}
</style></head><body><h1>Plan</h1><div class="stack"><div class="wide" data-k="wide">Ship on Friday</div><div class="narrow" data-k="narrow">Ship on Friday</div></div>
<p data-k="end">End of the plan.</p><div role="button" tabindex="0" data-k="rb">Open the report</div><p data-k="lp">Before <a href="#x">link text</a> after.</p>
<div class="kpi" data-k="card">Revenue 12</div></body></html>`;
        const frame = await openCanvas(page, html);
        const wide = await capturePart(frame, "wide");
        const sel = await captureText(frame, "Ship", "Friday");
        expect(sel.anchor.start.target.same).toMatchObject({ count: 2, index: 0 });
        await sendState(page, state([thread("w", wide), thread("s", sel)]));
        const marks = async () => (await shadowButtons(frame)).filter((b) => b.kind === "marker").length;
        const painted = () => frame.evaluate(() => (window.CSS && CSS.highlights ? (CSS.highlights.get("ps-comments")?.size || 0)
            : window.__psCommentsTest.root().querySelectorAll(".tint").length));
        await expect.poll(marks).toBeGreaterThan(0);
        await expect.poll(painted).toBeGreaterThan(0);
        await page.setViewportSize({ width: 390, height: 800 });
        expect(await frame.evaluate(() => getComputedStyle(document.querySelector("[data-k=wide]")).visibility)).toBe("hidden");
        await expect.poll(marks).toBe(0);
        await expect.poll(painted).toBe(0);
        // The threads stay on the hidden twin: identity does not follow visibility.
        expect((await messages(page, "canvas-comment-resolved")).at(-1).results.map((r) => r.status)).toEqual(["exact", "exact"]);
        await page.setViewportSize({ width: 1280, height: 800 });
        await expect.poll(marks).toBeGreaterThan(0);
        // A selection inside or starting in a control is not captured.
        expect(await captureText(frame, "Open the", "report")).toBeNull();
        expect(await captureText(frame, "link text", "after")).toBeNull();
        expect(await captureText(frame, "End of", "plan")).not.toBeNull();
        // The hover button and the picker check the part again when used.
        await sendState(page, state());
        const card = await rectOf(frame, `[data-k="card"]`);
        await page.mouse.move(card.x + 5, card.y + card.h / 2);
        const [b] = await waitButtons(frame, (x) => x.kind === "part");
        await frame.evaluate(() => { document.querySelector("[data-k=card]").style.visibility = "hidden"; });
        await page.mouse.click(...center(b));
        await page.waitForTimeout(150);
        expect(await messages(page, "canvas-comment-target")).toEqual([]);
        await frame.evaluate(() => { document.querySelector("[data-k=card]").style.visibility = ""; });
        await page.mouse.click(2, 2);
        await page.keyboard.press("Control+Alt+KeyM");
        await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.pickerKeys().length)).toBeGreaterThan(0);
        await frame.evaluate(() => { for (const el of document.querySelectorAll("h1,p,div")) el.style.display = "none"; });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(150);
        expect(await messages(page, "canvas-comment-target")).toEqual([]);
    });

    test("F-2: a small icon button in the part is never covered, wherever it sits under the comment button", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const html = `<!doctype html><html><body style="margin:0;padding:16px 80px;font:15px system-ui">
<div class="kpi" data-k="card" style="width:300px;padding:8px;border:1px solid #999">Revenue 12</div>
<script>window.log = []; addEventListener("click", (e) => { if (e.target.dataset && e.target.dataset.k === "icon") log.push("icon"); });</script>
</body></html>`;
        const frame = await openCanvas(page, html);
        await sendState(page, state());
        const card = await rectOf(frame, `[data-k="card"]`);
        await page.mouse.move(card.x + 5, card.y + card.h / 2);
        const [b] = await waitButtons(frame, (x) => x.kind === "part");
        // A 6x6 icon in the card, under the comment button but between its
        // centre and its corners.
        const icon = { x: Math.round(b.x + b.w / 2 + 2), y: Math.round(b.y + 5), w: 6, h: 6 };
        await frame.evaluate((q) => {
            const i = document.createElement("button");
            i.type = "button";
            i.dataset.k = "icon";
            i.setAttribute("aria-label", "Pin");
            i.style.cssText = `position:fixed;left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px;padding:0;border:0;min-width:0;min-height:0;background:#c00`;
            document.querySelector("[data-k=card]").appendChild(i);
        }, icon);
        const real = await rectOf(frame, `[data-k="icon"]`);
        const covers = (x) => x.x < real.right && x.x + x.w > real.x && x.y < real.bottom && x.y + x.h > real.y;
        await page.waitForTimeout(400);
        const after = (await shadowButtons(frame)).filter((x) => x.kind === "part");
        expect(after.filter(covers), JSON.stringify({ after, real })).toEqual([]);
        // The other side is free, so the button moves there.
        expect(after.length).toBe(1);
        await page.mouse.click(real.x + real.w / 2, real.y + real.h / 2);
        expect(await frame.evaluate(() => window.log.slice())).toEqual(["icon"]);
        expect(await messages(page, "canvas-comment-target")).toEqual([]);
    });

    test("F-3: an inline style or a finished transition updates markers and highlights within one frame, with no resize", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const html = `<!doctype html><html><head><style>
body{margin:0;padding:16px 60px 16px 16px;font:15px system-ui}
.kpi{padding:8px;border:1px solid #999;margin:8px 0}
.fade{transition:visibility 0s linear 0.6s}.fade.gone{visibility:hidden}
</style></head><body><div class="kpi" data-k="a">Revenue 12 this quarter</div><div class="kpi fade" data-k="b">Costs 7 this quarter</div></body></html>`;
        const frame = await openCanvas(page, html);
        const a = await capturePart(frame, "a");
        const sel = await captureText(frame, "Revenue", "12");
        const bPart = await capturePart(frame, "b");
        await sendState(page, state([thread("a", a), thread("s", sel), thread("b", bPart)]));
        const counts = () => frame.evaluate(() => {
            const root = window.__psCommentsTest.root();
            const tids = Array.from(root.querySelectorAll("button[data-kind=marker]")).map((m) => m.dataset.tids).join(" ").split(" ").filter(Boolean).sort();
            const hl = window.CSS && CSS.highlights ? (CSS.highlights.get("ps-comments")?.size || 0) : root.querySelectorAll(".tint").length;
            return { tids, hl, parts: root.querySelectorAll(".part").length };
        });
        await expect.poll(async () => (await counts()).tids.join(",")).toBe("a,b,s");
        const before = await counts();
        expect(before.hl).toBeGreaterThan(0);
        expect(before.parts).toBe(2);
        // An inline style hides card a: no resize, no class or tree change.
        const inFrame = await frame.evaluate(async () => {
            const sizeBefore = document.documentElement.getBoundingClientRect().height;
            document.querySelector("[data-k=a]").style.visibility = "hidden";
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((r) => requestAnimationFrame(r));
            const root = window.__psCommentsTest.root();
            const tids = Array.from(root.querySelectorAll("button[data-kind=marker]")).map((m) => m.dataset.tids).join(" ").split(" ").filter(Boolean).sort();
            const hl = window.CSS && CSS.highlights ? (CSS.highlights.get("ps-comments")?.size || 0) : root.querySelectorAll(".tint").length;
            return { tids, hl, parts: root.querySelectorAll(".part").length, resized: document.documentElement.getBoundingClientRect().height !== sizeBefore };
        });
        expect(inFrame).toEqual({ tids: ["b"], hl: 0, parts: 1, resized: false });
        // A class starts a delayed transition; when it ends, card b is hidden.
        const ended = await frame.evaluate(async () => {
            const b = document.querySelector("[data-k=b]");
            const done = new Promise((r) => b.addEventListener("transitionend", r, { once: true }));
            b.classList.add("gone");
            await done;
            await new Promise((r) => requestAnimationFrame(r));
            const root = window.__psCommentsTest.root();
            return { markers: root.querySelectorAll("button[data-kind=marker]").length, parts: root.querySelectorAll(".part").length };
        });
        expect(ended).toEqual({ markers: 0, parts: 0 });
        // A script animation that writes styles every frame gets at most one layout per frame.
        const bound = await frame.evaluate(async () => {
            const els = Array.from(document.querySelectorAll(".kpi"));
            const start = window.__psCommentsTest.layouts();
            let frames = 0;
            await new Promise((r) => {
                const step = () => {
                    for (let i = 0; i < 20; i++) for (const el of els) el.style.opacity = String(0.5 + Math.random() / 2);
                    if (++frames < 20) requestAnimationFrame(step); else r();
                };
                requestAnimationFrame(step);
            });
            await new Promise((r) => requestAnimationFrame(r));
            return { frames, layouts: window.__psCommentsTest.layouts() - start };
        });
        expect(bound.layouts).toBeGreaterThan(0);
        expect(bound.layouts).toBeLessThanOrEqual(bound.frames + 2);
    });

    test("F-4: a hover comment reuses the index; capture on a deep page stays within budget", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const wrap = (s, n) => (n ? `<div class="w">${wrap(s, n - 1)}</div>` : s);
        const cards = Array.from({ length: 200 }, (_, i) => wrap(`<div class="kpi" data-k="c${i}"><strong>${i}.${i % 10}</strong> <span>Metric ${i}</span></div>`, 8)).join("");
        const html = `<!doctype html><html><body style="margin:0;padding:16px 60px 16px 16px;font:14px system-ui"><main id="root">${wrap(`<div class="grid">${cards}</div>`, 8)}</main></body></html>`;
        const frame = await openCanvas(page, html);
        const perf = await frame.evaluate(() => {
            const kit = window.__kit;
            kit.invalidate();
            kit.allParts(document);
            const times = [];
            const threads = [];
            for (let i = 0; i < 200; i += 10) {
                const el = document.querySelector(`[data-k="c${i}"]`);
                const t0 = performance.now();
                const cap = kit.capturePart(el);
                times.push(performance.now() - t0);
                threads.push({ tid: "t" + i, anchor: cap.anchor, quote: cap.quote, rev: 5, count: 1, open: true });
            }
            let exact = 0;
            kit.invalidate();
            for (const t of threads) if (kit.resolveThread(document, t, { clearedRev: 0, docRev: 5 }).status === "exact") exact++;
            return { elements: document.getElementsByTagName("*").length, first: times[0], max: Math.max(...times), exact, same: threads[1].anchor.target.same };
        });
        console.log(`PERF capture ${browserName} ${JSON.stringify(perf)}`);
        test.info().annotations.push({ type: "perf", description: JSON.stringify(perf) });
        expect(perf.elements).toBeGreaterThan(2000);
        expect(perf.same).toMatchObject({ count: 9, index: 8 });
        expect(perf.exact).toBe(20);
        expect(perf.max).toBeLessThan(browserName === "chromium" ? 30 : 60);
        // A hover comment on an unchanged page does not build the index again.
        await sendState(page, state());
        const c3 = await rectOf(frame, `[data-k="c3"] span`);
        await page.mouse.move(c3.x + 3, c3.y + c3.h / 2);
        const [b] = await waitButtons(frame, (x) => x.kind === "part");
        const builds = await frame.evaluate(() => window.__psCommentsTest.indexBuilds());
        await page.mouse.move(...center(b), { steps: 2 });
        await page.mouse.click(...center(b));
        await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
        expect((await messages(page, "canvas-comment-target"))[0].quote).toBe("3.3 Metric 3");
        expect(await frame.evaluate(() => window.__psCommentsTest.indexBuilds())).toBe(builds);
    });

    test("a page change while comments are off is seen when they turn on", async ({ page }) => {
        const frame = await openCanvas(page, kpi());
        const users = await capturePart(frame, "users");
        await sendState(page, state([thread("u", users)], { on: false }));
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).at(-1)?.results[0].status).toBe("exact");
        await frame.evaluate(() => { document.querySelector("[data-k=users] strong").textContent = "13,001"; });
        await sendState(page, state([thread("u", users)], { gen: 2 }));
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).filter((m) => m.gen === 2).at(-1)?.results[0].status).toBe("lost");
    });

    test("a dense dashboard of 2,000 elements resolves within budget", async ({ page }) => {
        const cards = Array.from({ length: 500 }, (_, i) => `<div class="kpi" data-k="c${i}"><strong>${(i * 37) % 1000}.${i % 10}</strong><span>Metric ${i}</span><small>${i % 7 ? "steady" : "rising"}</small></div>`).join("");
        const html = `<!doctype html><html><body><h1>Dense</h1><section aria-label="All metrics"><div class="grid">${cards}</div></section></body></html>`;
        const frame = await openCanvas(page, html);
        const perf = await frame.evaluate(() => {
            const kit = window.__kit;
            const n = document.getElementsByTagName("*").length;
            const threads = [];
            for (let i = 0; i < 50; i++) {
                const cap = kit.capturePart(document.querySelector(`[data-k="c${i * 10}"]`));
                threads.push({ tid: "t" + i, anchor: cap.anchor, quote: cap.quote, rev: 5, count: 1, open: true });
            }
            const ctx = { clearedRev: 0, docRev: 5 };
            const run = () => {
                kit.invalidate();
                const t0 = performance.now();
                let exact = 0;
                for (const t of threads) if (kit.resolveThread(document, t, ctx).status === "exact") exact++;
                return { ms: performance.now() - t0, exact };
            };
            const cold = run();
            const warm = [];
            for (let i = 0; i < 9; i++) warm.push(run().ms);
            warm.sort((a, b) => a - b);
            // Hover: the part under the pointer for every element, from a fresh index.
            const els = Array.from(document.querySelectorAll("strong,span,small"));
            kit.invalidate();
            const h0 = performance.now();
            for (const el of els) kit.hoverPartOf(el.firstChild);
            const hoverMs = performance.now() - h0;
            const h1 = performance.now();
            for (const el of els) kit.hoverPartOf(el.firstChild);
            const hoverWarm = (performance.now() - h1) / els.length;
            return { elements: n, cold: cold.ms, exact: cold.exact, warmMedian: warm[4], warmMax: warm[8], hoverFirstMs: hoverMs, hoverPerCallMs: hoverWarm };
        });
        console.log(`PERF ${browserName} ${JSON.stringify(perf)}`);
        test.info().annotations.push({ type: "perf", description: JSON.stringify(perf) });
        expect(perf.elements).toBeGreaterThanOrEqual(2000);
        expect(perf.exact).toBe(50);
        if (browserName === "chromium") {
            expect(perf.warmMedian).toBeLessThan(30);
            expect(perf.cold).toBeLessThan(60);
            expect(perf.hoverPerCallMs).toBeLessThan(0.5);
        }
    });
});

// ------------------------------------------------------------ interaction ---

for (const width of [1280, 820, 390]) {
    test.describe(`buttons at ${width} px`, () => {
        test.beforeEach(async ({ page }) => { await page.setViewportSize({ width, height: 800 }); });

        test("mouse hover shows the part button; a table cell shows a row and a cell button", async ({ page }) => {
            const frame = await openCanvas(page, fixture("release.html"));
            await sendState(page, state());
            const p = await rectOf(frame, "#rollback");
            await page.mouse.move(p.x + 10, p.y + p.h / 2);
            const [btn] = await waitButtons(frame, (x) => x.kind === "part");
            expect(insideView(btn, width, 800)).toBe(true);
            expect(Math.abs(btn.y + btn.h / 2 - (p.y + Math.min(p.h, 40) / 2))).toBeLessThan(20);
            await page.mouse.move(...center(btn), { steps: 4 });
            await page.mouse.click(...center(btn));
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
            const [target] = await messages(page, "canvas-comment-target");
            expect(target).toMatchObject({ gen: 1, quote: "Rollback takes about 15 minutes and needs no data migration.", anchor: { kind: "part", target: { tag: "p", id: "rollback" } } });
            expect(Object.values(target.rect).every(Number.isFinite)).toBe(true);

            const cell = await rectOf(frame, `[data-k="canary-ready"]`);
            await page.mouse.move(cell.x + 4, cell.y + cell.h / 2);
            const pair = await waitButtons(frame, (x) => x.kind === "row" || x.kind === "cell");
            await expect.poll(async () => (await shadowButtons(frame)).filter((x) => x.kind === "row" || x.kind === "cell").length).toBe(2);
            const both = (await shadowButtons(frame)).filter((x) => x.kind === "row" || x.kind === "cell");
            void pair;
            const row = both.find((x) => x.kind === "row");
            const cb = both.find((x) => x.kind === "cell");
            for (const b of both) expect(insideView(b, width, 800)).toBe(true);
            expect(Math.abs(row.x - cb.x) >= 28 || Math.abs(row.y - cb.y) >= 28).toBe(true);
            // The cell button sits inside the cell.
            expect(cb.x >= cell.x - 1 && cb.x + cb.w <= cell.right + 1).toBe(true);
            await page.mouse.move(...center(cb), { steps: 4 });
            await page.mouse.click(...center(cb));
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(2);
            const cellTarget = (await messages(page, "canvas-comment-target"))[1];
            expect(cellTarget.anchor.target).toMatchObject({ tag: "td", table: { col: 3 } });
            await page.mouse.move(cell.x + 4, cell.y + cell.h / 2);
            const rowBtn = (await waitButtons(frame, (x) => x.kind === "row"))[0];
            await page.mouse.move(...center(rowBtn), { steps: 4 });
            await page.mouse.click(...center(rowBtn));
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(3);
            expect((await messages(page, "canvas-comment-target"))[2].anchor.target.tag).toBe("tr");
        });

        test("a mouse selection gets the button above its end, and the selection survives the click", async ({ page }) => {
            const frame = await openCanvas(page, fixture("release.html"));
            await sendState(page, state());
            // Select backwards with the mouse, across two paragraphs.
            const end = await rectOf(frame, "#rollback");
            const start = await rectOf(frame, `[data-k="ship"]`);
            // Start inside the first line: a press exactly on a line boundary
            // makes no selection in Chromium, with or without the script.
            await page.mouse.move(end.x + 60, end.y + 10);
            await page.mouse.down();
            await page.mouse.move(start.x + 30, start.y + 6, { steps: 8 });
            await page.mouse.up();
            const [sel] = await waitButtons(frame, (x) => x.kind === "sel");
            const selText = await frame.evaluate(() => getSelection().toString());
            expect(selText.length).toBeGreaterThan(10);
            expect(insideView(sel, width, 800)).toBe(true);
            await page.mouse.move(...center(sel), { steps: 3 });
            await page.mouse.click(...center(sel));
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
            const [t] = await messages(page, "canvas-comment-target");
            expect(t.anchor.kind).toBe("text");
            expect(t.anchor.start.target.tag).toBe("p");
            expect(t.anchor.end.target.id).toBe("rollback");
            expect(t.quote).toBe(selText.replace(/\s+/g, " ").trim());
            expect(await frame.evaluate(() => getSelection().toString())).toBe(selText);
        });

        test("keyboard: the shortcut comments on a selection, or opens the part picker", async ({ page }) => {
            const frame = await openCanvas(page, fixture("release.html"));
            await sendState(page, state());
            await frame.evaluate(() => { window.__keys = []; addEventListener("keydown", (e) => { if (e.code === "KeyM") window.__keys.push(e.defaultPrevented); }); });
            const p = await rectOf(frame, `[data-k="title"]`);
            await page.mouse.click(p.x + 2, p.y + 2);
            await page.keyboard.press("Control+Alt+KeyM");
            await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.root().querySelectorAll(".ring").length)).toBe(1);
            await page.keyboard.press("ArrowDown");
            await page.keyboard.press("Enter");
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
            const [first] = await messages(page, "canvas-comment-target");
            expect(first.anchor.kind).toBe("part");
            expect(first.anchor.target.tag).toBe("p");
            expect(first.quote).toContain("We ship the new scheduler");
            // Esc leaves the picker without a target.
            await page.keyboard.press("Control+Alt+KeyM");
            await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.root().querySelectorAll(".ring").length)).toBe(1);
            await page.keyboard.press("Escape");
            await expect.poll(() => frame.evaluate(() => window.__psCommentsTest.root().querySelectorAll(".ring").length)).toBe(0);
            // With a selection, the shortcut targets it.
            await frame.evaluate(() => {
                const t = document.querySelector("#rollback").firstChild;
                getSelection().setBaseAndExtent(t, 0, t, 8);
            });
            await page.keyboard.press("Control+Alt+KeyM");
            await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(2);
            const second = (await messages(page, "canvas-comment-target"))[1];
            // The shortcut itself reaches the page untouched.
            expect(await frame.evaluate(() => window.__keys || [])).toEqual([false, false, false]);
            expect(second).toMatchObject({ quote: "Rollback", anchor: { kind: "text" } });
            expect(await frame.evaluate(() => document.querySelectorAll("[tabindex]").length)).toBe(0);
        });

        test("touch: a tap shows the part button, and a selection gets its button below the end", async ({ browser }) => {
            const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true });
            const page = await context.newPage();
            try {
                const frame = await openCanvas(page, fixture("release.html"));
                await sendState(page, state());
                const p = await rectOf(frame, "#rollback");
                await page.touchscreen.tap(p.x + 20, p.y + p.h / 2);
                const [btn] = await waitButtons(frame, (x) => x.kind === "part");
                expect(insideView(btn, width, 800)).toBe(true);
                await page.touchscreen.tap(...center(btn));
                await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
                expect((await messages(page, "canvas-comment-target"))[0].anchor.target.id).toBe("rollback");
                await frame.evaluate(() => {
                    const t = document.querySelector("#rollback").firstChild;
                    getSelection().setBaseAndExtent(t, 0, t, 16);
                });
                const [sel] = await waitButtons(frame, (x) => x.kind === "sel");
                const end = await frame.evaluate(() => { const r = getSelection().getRangeAt(0).getClientRects(); const q = r[r.length - 1]; return { top: q.top, bottom: q.bottom }; });
                expect(sel.y).toBeGreaterThanOrEqual(end.bottom);
                await page.touchscreen.tap(...center(sel));
                await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(2);
                expect((await messages(page, "canvas-comment-target"))[1].quote).toBe("Rollback takes a");
            } finally {
                await context.close();
            }
        });
    });
}

test.describe("page safety", () => {
    test("an interactive page keeps its clicks, keys and focus, on and off", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("interactive.html"));
        for (const on of [true, false]) {
            await sendState(page, state([], { on }));
            await page.waitForTimeout(100);
            const before = Number(await frame.locator("#count").textContent());
            const b = await rectOf(frame, "#inc");
            await page.mouse.move(b.x + 5, b.y + 5);
            await page.mouse.click(b.x + 5, b.y + 5);
            await expect(frame.locator("#count")).toHaveText(String(before + 1));
            await frame.locator("#name").click();
            await page.keyboard.type("Ada");
            await page.keyboard.press("Enter");
            await expect(frame.locator("#name")).toHaveValue(on ? "Ada" : "AdaAda");
            const card = await rectOf(frame, "#card");
            await page.mouse.click(card.x + 5, card.y + 5);
            const log = await frame.evaluate(() => window.log.slice());
            expect(log).toContain("card:false");
            expect(log).toContain("enter:false");
            expect(log.filter((x) => x.startsWith("mousedown:")).every((x) => x !== "mousedown:ps-comments")).toBe(true);
        }
        // Off: the host and its style are gone, and hover shows nothing.
        expect(await frame.evaluate(() => ({ host: !!document.querySelector("ps-comments"), style: !!document.querySelector("style[data-ps-comments]") }))).toEqual({ host: false, style: false });
        const card = await rectOf(frame, "#card");
        await page.mouse.move(card.x + 8, card.y + 8);
        await page.waitForTimeout(300);
        expect(await shadowButtons(frame)).toEqual([]);
    });

    test("read-only viewers get markers but no comment buttons", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("release.html"));
        const cap = await capturePart(frame, "rollback");
        await sendState(page, state([thread("r1", cap)], { canWrite: false }));
        await waitButtons(frame, (x) => x.kind === "marker");
        const p = await rectOf(frame, `[data-k="ship"]`);
        await page.mouse.move(p.x + 10, p.y + 5);
        await page.waitForTimeout(300);
        expect((await shadowButtons(frame)).map((x) => x.kind)).toEqual(["marker"]);
        await page.keyboard.press("Control+Alt+KeyM");
        await page.waitForTimeout(200);
        expect(await frame.evaluate(() => window.__psCommentsTest.root().querySelectorAll(".ring").length)).toBe(0);
    });

    test("selections inside inputs and editable text get no button", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, `<!doctype html><html><body><p data-k="p">Plain text here.</p><p contenteditable="true" data-k="ed">Editable words here.</p><textarea>Text area words</textarea></body></html>`);
        await sendState(page, state());
        await frame.evaluate(() => { const t = document.querySelector("[data-k=ed]").firstChild; getSelection().setBaseAndExtent(t, 0, t, 8); });
        await page.waitForTimeout(400);
        expect((await shadowButtons(frame)).filter((x) => x.kind === "sel")).toEqual([]);
        await frame.locator("textarea").focus();
        await frame.evaluate(() => document.querySelector("textarea").setSelectionRange(0, 8));
        await page.waitForTimeout(400);
        expect((await shadowButtons(frame)).filter((x) => x.kind === "sel")).toEqual([]);
    });

    test("a removed head takes the highlight style with it, and the style comes back", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("release.html"));
        await sendState(page, state());
        await expect.poll(() => frame.evaluate(() => !!document.querySelector("style[data-ps-comments]"))).toBe(true);
        await frame.evaluate(() => document.head.remove());
        await expect.poll(() => frame.evaluate(() => !!document.querySelector("style[data-ps-comments]")), { timeout: 3000 }).toBe(true);
    });

    test("a page cannot drive the script with a state that is not from the portal", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("release.html"));
        await frame.evaluate(() => window.dispatchEvent(new MessageEvent("message", { data: { type: "canvas-comments-state", gen: 9, on: true, canWrite: true, threads: [] } })));
        await page.waitForTimeout(300);
        expect(await frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(false);
    });

    test("the selection button posts the text as it is when clicked", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, `<!doctype html><html><body><p id="a">Alpha <b>beta</b> gamma delta.</p></body></html>`);
        await sendState(page, state());
        await frame.evaluate(() => { const p = document.getElementById("a"); getSelection().setBaseAndExtent(p.firstChild, 0, p.lastChild, 6); });
        await waitButtons(frame, (x) => x.kind === "sel");
        await frame.evaluate(() => { document.querySelector("b").firstChild.data = "BETA"; });
        const [sel] = await waitButtons(frame, (x) => x.kind === "sel");
        await page.mouse.click(...center(sel));
        await expect.poll(async () => (await messages(page, "canvas-comment-target")).length).toBe(1);
        expect((await messages(page, "canvas-comment-target"))[0].quote).toBe("Alpha BETA gamma");
    });

    test("a removed host comes back at most once a second and at most five times", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("release.html"));
        await sendState(page, state());
        await expect.poll(() => frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(true);
        const times = await frame.evaluate(async () => {
            const back = [];
            const t0 = performance.now();
            for (let i = 0; i < 7; i++) {
                document.querySelector("ps-comments")?.remove();
                const start = performance.now();
                while (!document.querySelector("ps-comments") && performance.now() - start < 1600) await new Promise((r) => setTimeout(r, 20));
                if (!document.querySelector("ps-comments")) break;
                back.push(Math.round(performance.now() - t0));
            }
            return { back, repairs: window.__psCommentsTest.repairs() };
        });
        expect(times.repairs).toBe(5);
        expect(times.back.length).toBe(5);
        // A later state does not reattach the host outside the budget.
        await sendState(page, state([], { gen: 2 }));
        await page.waitForTimeout(1300);
        expect(await frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(false);
        for (let i = 1; i < times.back.length; i++) expect(times.back[i] - times.back[i - 1]).toBeGreaterThanOrEqual(950);
        expect(await frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(false);
    });

    test("its own nodes do not wake the resolver, and page changes do, within the rate limit", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const frame = await openCanvas(page, fixture("release.html"));
        const cap = await capturePart(frame, "loose");
        const kept = await capturePart(frame, "rollback");
        await sendState(page, state([thread("x", cap), thread("y", kept)]));
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).length).toBeGreaterThan(0);
        await page.waitForTimeout(800);
        const idle = (await messages(page, "canvas-comment-resolved")).length;
        await page.mouse.move(200, 200);
        await page.mouse.move(400, 300, { steps: 10 });
        await page.waitForTimeout(600);
        expect((await messages(page, "canvas-comment-resolved")).length).toBe(idle);
        await frame.evaluate(() => { document.querySelector("[data-k=loose]").textContent = "Now changed."; });
        await expect.poll(async () => (await messages(page, "canvas-comment-resolved")).slice(-1)[0].results[0].status).toBe("lost");
        // Fast page churn and scrolling stay under 20 messages a second.
        await page.evaluate(() => { window.msgs = []; });
        await frame.evaluate(async () => {
            document.body.style.height = "4000px";
            for (let i = 0; i < 60; i++) {
                document.querySelector("[data-k=title]").textContent = "Release plan " + i;
                window.scrollTo(0, i * 10);
                await new Promise((r) => setTimeout(r, 16));
            }
        });
        await page.waitForTimeout(300);
        const count = (await messages(page)).length;
        expect(count).toBeLessThanOrEqual(25);
    });
});
