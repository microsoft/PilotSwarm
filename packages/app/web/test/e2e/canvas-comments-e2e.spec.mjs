// Canvas comments end to end: the real portal server, the real SDK
// management client and worker, real PostgreSQL, and a scripted model in
// place of the LLM (canvas-comments-e2e-harness.mjs). The agent's turns call
// the real draw_canvas and canvas_comment tools; the people use the built
// portal in Chromium, at 1280, 820 and 390 pixels, with the mouse, touch and
// the keyboard.
//
//   writer flow: toggle (seen live by a second writer), row and cell buttons,
//     text selection, keyboard part picker, touch, Enter, Shift+Enter,
//     Alt+Enter, Ctrl+Enter, Esc and Undo, edit, delete, Send N saved (only my
//     items), queued then sent, one [canvas-comments] message per batch, agent
//     replies and resolves
//   queue faults: a cancelled message and a full queue return the items with
//     "Send again"; Send again delivers
//   redraws: an id kept, a part removed (Lost its anchor), re-anchor, clear
//   read-only viewer, Origin checks, share links over HTTP and sockets, the
//     page bridge, an interactive app, the Files preview and comments: false
//   send words ("Queued for the agent"), "Saved, not sent" when the session
//     refuses the send, and comment queue ids (cm:) refused in ordinary chat
//
// Needs PostgreSQL (see the harness). Screenshots go to PS_SHOTS_DIR when set.
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { test, expect } from "@playwright/test";
import { apiAs, PERSONAS, startStack } from "./canvas-comments-e2e-harness.mjs";
import { messageText } from "../../../../sdk/test/helpers/scripted-model.mjs";
import { collectPageErrors } from "./page-errors.mjs";

// One Playwright worker for this file: each stack (worker, client and portal
// pools) holds many database connections, and four parallel stacks exhaust
// PostgreSQL's default 100 ("sorry, too many clients already"). Each test makes
// its own session, so the order does not matter.
test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

const SHOTS = process.env.PS_SHOTS_DIR || "";
const FIXTURES = new URL("./fixtures/canvas-comments/", import.meta.url);
const RELEASE = fs.readFileSync(new URL("release.html", FIXTURES), "utf8");
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const SHORTCUT = `${MOD}+Alt+KeyM`;
const SEND_KEY = `${MOD}+Enter`;

// ── The agent's pages ─────────────────────────────────────────────────────

/** Release plan, redrawn with every id kept and one unrelated date changed. */
const RELEASE_KEPT = RELEASE.replace("<td>Jan 10</td>", "<td>Jan 12</td>");
/**
 * Release plan without the rollback paragraph (its section stays) and without
 * the paragraph that has no id and no section; the notes get a new paragraph
 * the agent can re-anchor to.
 */
const RELEASE_REMOVED = RELEASE
    .replace(/\s*<p id="rollback"[^<]*<\/p>/, "")
    .replace(/\s*<p data-k="loose">[^<]*<\/p>/, "")
    .replace('<section id="notes">', '<section id="notes">\n  <p id="recovery" data-k="recovery">Recovery: redeploy the December build from the release pipeline.</p>');

// A canvas app: its own clicks, keys, scroll and KV rows. It also probes the
// KV bridge for comment rows (the page must never see cm/).
const APP = `<!doctype html>
<!-- CANVAS-APP-MANIFEST
{ "manifestVersion": 1, "name": "Counter", "description": "A counter that keeps its count in the canvas store." }
-->
<html lang="en"><head><meta charset="utf-8"><title>Counter</title>
<style>body{font:15px system-ui,sans-serif;margin:16px;color:#1f2328;background:#fff}button{font:inherit;padding:6px 12px}#tall{height:2400px}</style></head>
<body>
<h1 data-k="title">Counter app</h1>
<p data-k="intro" id="intro">Click the button to count. The count is kept in the canvas store.</p>
<p><button id="inc" type="button">Count</button> <span id="count">0</span> <span id="stored"></span></p>
<p><label>Name <input id="name"></label></p>
<div id="tall"><p id="deep">A paragraph far down the page.</p></div>
<script>
function CanvasKV() {
  const waiting = new Map(); let n = 0; const listeners = [];
  const ask = (msg, retryMs) => new Promise((res, rej) => {
    const id = ++n; waiting.set(id, { res, rej });
    const send = () => parent.postMessage({ type: "canvas-kv", id, ...msg }, "*");
    send();
    if (retryMs) { const t = setInterval(() => waiting.has(id) ? send() : clearInterval(t), retryMs); }
  });
  window.addEventListener("message", (e) => {
    const m = e.data || {};
    if (m.type === "canvas-kv-change") { listeners.forEach((f) => f(m)); return; }
    if (m.type !== "canvas-kv-result" && m.type !== "canvas-kv-ready") return;
    const w = waiting.get(m.id); if (!w) return; waiting.delete(m.id);
    m.ok ? w.res(m) : w.rej(Object.assign(new Error(m.error || "failed"), { code: m.code, rev: m.rev }));
  });
  const listAll = async (prefix) => {
    let after = null, out = [];
    do { const r = await ask({ op: "list", prefix, after }); out = out.concat(r.entries); after = r.nextAfter; } while (after);
    return out;
  };
  return {
    ready: ask({ op: "ready" }, 500), listAll,
    get: (key) => ask({ op: "get", key }).then((r) => r.entry),
    put: (key, value, ifMatch) => ask({ op: "put", key, value, ifMatch }),
    onChange: (f) => listeners.push(f),
  };
}
window.kv = CanvasKV();
window.changes = [];
window.log = [];
window.kv.onChange((c) => window.changes.push(c.key));
let n = 0;
document.getElementById("inc").addEventListener("click", async () => {
  n++;
  document.getElementById("count").textContent = String(n);
  const r = await window.kv.put("app/count", n);
  document.getElementById("stored").textContent = "stored " + r.rev;
});
document.addEventListener("keydown", (e) => window.log.push("key:" + e.key));
window.probeComments = async () => {
  const all = await window.kv.listAll("");
  const cm = await window.kv.listAll("cm/");
  const mode = await window.kv.get("cm/mode");
  let put = null;
  try { await window.kv.put("cm/t/zzzzzzzzzz", { text: "forged" }); put = "accepted"; } catch (e) { put = e.code; }
  return { keys: all.map((e) => e.key), cm: cm.length, mode, put, changes: window.changes.slice() };
};
</script>
</body></html>`;

const OPT_OUT = `<!doctype html>
<!-- CANVAS-APP-MANIFEST
{ "manifestVersion": 1, "name": "Own comments", "description": "An app with its own comment system.", "comments": false }
-->
<html lang="en"><head><meta charset="utf-8"><title>Own comments</title></head>
<body style="font:15px system-ui;background:#fff;color:#111"><h1>Own comments app</h1><p>This app has its own comment system.</p></body></html>`;

const PAGES = { release: RELEASE, kept: RELEASE_KEPT, removed: RELEASE_REMOVED, app: APP, optout: OPT_OUT };

// ── The scripted agent ────────────────────────────────────────────────────

const COMMENTS_PREFIX = "[canvas-comments] ";
/**
 * The JSON of every [canvas-comments] line in a prompt. The runtime may merge
 * queued prompts into one turn; each comment message stays one whole line.
 */
function commentsMessages(text) {
    const out = [];
    for (const line of String(text).split("\n")) {
        const at = line.indexOf(COMMENTS_PREFIX);
        if (at < 0) continue;
        try { out.push(JSON.parse(line.slice(at + COMMENTS_PREFIX.length))); } catch { /* not one of ours */ }
    }
    return out;
}
const commentsMessage = (text) => commentsMessages(text)[0] ?? null;
/** The text of every user message since the last assistant message (a merged turn may carry several). */
function turnUserTexts(body) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    let start = messages.length;
    while (start > 0 && messages[start - 1]?.role !== "assistant") start -= 1;
    const turn = messages.slice(start).filter((m) => m?.role === "user").map(messageText);
    if (turn.length) return turn;
    // Inside a turn (after tool calls), the turn's user messages are before the first assistant message of the turn.
    const lastUser = messages.map((m) => m?.role).lastIndexOf("user");
    let first = lastUser;
    while (first > 0 && messages[first - 1]?.role === "user") first -= 1;
    return lastUser < 0 ? [] : messages.slice(first, lastUser + 1).map(messageText);
}
const tidOf = (item) => String(item.key || "").replace(/^cm\/t\//, "");
const agentReply = (text) => `Agent: noted "${String(text).split("\n")[0]}"`;

/**
 * One turn per command message (E2E-DRAW:<page>, E2E-CLEAR, E2E-BLOCK,
 * E2E-REANCHOR:<tid> <rev> <id>). A [canvas-comments] message gets one reply
 * per thread and resolves the items that say "#resolve".
 */
function respond(body, position) {
    const text = position.lastUserText;
    const batches = turnUserTexts(body).flatMap(commentsMessages);
    if (batches.length) {
        if (position.step > 0) return { content: "Replied to the comments." };
        const tools = [];
        const seen = new Set();
        for (const comments of batches) {
            for (const item of comments.items || []) {
                const tid = tidOf(item);
                if (seen.has(tid)) continue;
                seen.add(tid);
                tools.push({ name: "canvas_comment", args: { op: "reply", slot: comments.slot, tid, text: agentReply(item.text) } });
                if (/#resolve/.test(item.text || "")) tools.push({ name: "canvas_comment", args: { op: "resolve", slot: comments.slot, tid, resolved: true } });
            }
        }
        return tools.length ? { tools } : { content: "No comments." };
    }
    const command = text.match(/E2E-([A-Z]+)(?::(\S+))?(?: (\S+))?(?: (\S+))?/);
    if (!command) return { content: "ok" };
    if (position.step > 0) return { content: `done ${command[1]}` };
    const [, verb, arg, a2, a3] = command;
    if (verb === "DRAW") return { tools: [{ name: "draw_canvas", args: { html: PAGES[arg], slot: 1, name: arg } }] };
    if (verb === "CLEAR") return { tools: [{ name: "draw_canvas", args: { html: "", slot: 1 } }] };
    if (verb === "BLOCK") return { tools: [{ name: "e2e_block", args: {} }] };
    if (verb === "REANCHOR") {
        return { tools: [{ name: "canvas_comment", args: { op: "reanchor", slot: 1, tid: arg, rev: Number(a2), anchor: { kind: "part", target: { tag: "p", id: a3 } } } }] };
    }
    return { content: "unknown command" };
}

// ── Stack and helpers ─────────────────────────────────────────────────────

let stack;
test.beforeAll(async () => {
    test.setTimeout(180_000);
    stack = await startStack({ respond });
});
test.afterAll(async () => { await stack?.stop(); });

const events = (sid, type) => stack.catalog.getSessionEvents(sid).then((all) => all.filter((e) => e.eventType === type));
const canvasRevs = async (sid) => (await events(sid, "session.canvas_updated")).map((e) => Number(e.data?.rev));
const commentMessages = async (sid) => (await events(sid, "user.message"))
    .filter((e) => String(e.data?.content ?? "").includes(COMMENTS_PREFIX));

/** Send the agent one command and wait until its turn is over. */
async function agent(session, command, { wait = "idle" } = {}) {
    const before = (await events(session.sessionId, "session.turn_completed")).length;
    await session.send(command);
    if (wait !== "idle") return;
    await expect.poll(async () => (await events(session.sessionId, "session.turn_completed")).length, { timeout: 60_000 }).toBeGreaterThan(before);
}

/** Draw a page and return its canvas revision. */
async function draw(session, page) {
    const before = await canvasRevs(session.sessionId);
    await agent(session, `E2E-DRAW:${page}`);
    await expect.poll(async () => (await canvasRevs(session.sessionId)).length, { timeout: 30_000 }).toBeGreaterThan(before.length);
    return Math.max(...await canvasRevs(session.sessionId));
}

/** Wait until the session is idle and no turn ends for two seconds (the queue is empty). */
async function settled(sid, timeout = 180_000) {
    let last = -1;
    await expect.poll(async () => {
        const state = (await stack.catalog.getSession(sid))?.state;
        const turns = (await events(sid, "session.turn_completed")).length;
        const quiet = state === "idle" && turns === last;
        last = turns;
        return quiet;
    }, { timeout, intervals: [2_000] }).toBe(true);
}

const phoneWidth = (width) => width <= 600;

/** A browser context signed in as a dev persona, on the session, with the canvas shown. */
async function openAs(browser, personaId, sessionId, width, { url = null, canvas = true, touch = false } = {}) {
    const p = PERSONAS[personaId];
    const context = await browser.newContext({ viewport: { width, height: phoneWidth(width) ? 844 : 900 }, hasTouch: touch });
    await context.addInitScript((persona) => {
        // Only the portal document: the canvas frames are sandboxed and have no storage.
        if (window.top !== window) return;
        sessionStorage.setItem("pilotswarm.devAuth.persona", JSON.stringify(persona));
    }, { id: p.subject, displayName: p.displayName, email: p.email, role: p.role });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    await page.goto(url || `${stack.base}/?session=${sessionId}`);
    const phone = phoneWidth(width);
    const frameSel = phone
        ? ".ps-mobile-canvas-layer iframe.ps-html-preview-frame:not(.is-staging)"
        : ".ps-side-pane-layer:not(.is-parked) iframe.ps-html-preview-frame:not(.is-staging)";
    if (canvas) {
        if (phone) {
            await page.waitForFunction(() => Object.keys(sessionStorage).some((key) => key.startsWith("pilotswarm.view-history.v1:")), null, { timeout: 30_000 });
            await page.locator('.ps-toolbar.is-mobile button[aria-label*="anvas"]').first().click();
        } else {
            // The chat can show its own "Show canvas" buttons (one per draw): use the first, and only while hidden.
            const show = page.getByRole("button", { name: "Show canvas", exact: true }).first();
            const hide = page.getByRole("button", { name: "Hide the canvas", exact: true }).first();
            await show.or(hide).first().waitFor({ timeout: 30_000 });
            // The portal may still be settling its first view: click until the canvas frame is there.
            try {
                await expect(async () => {
                    if (!(await hide.isVisible()) && await show.isVisible()) await show.click();
                    await expect(page.locator(frameSel).first()).toBeAttached({ timeout: 3_000 });
                }).toPass({ timeout: 30_000 });
            } catch (error) {
                const frames = await page.evaluate(() => [...document.querySelectorAll("iframe")]
                    .map((f) => `${f.className} in ${f.closest("[class*='layer']")?.className ?? "(no layer)"}`));
                throw new Error(`no live canvas frame (${frameSel}); frames: ${JSON.stringify(frames)}`, { cause: error });
            }
        }
    }
    const frameEl = () => page.locator(frameSel).first();
    const frame = async () => (await frameEl().elementHandle()).contentFrame();
    return { context, page, errors, phone, frameEl, frame, frameSel };
}

async function shot(page, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

const box = (page) => page.getByTestId("canvas-comment-box");
const list = (page) => page.getByTestId("canvas-comments-list");
const toggle = (page) => page.getByTestId("canvas-comments-toggle");
const threadCard = (page, text) => list(page).getByTestId("canvas-comment-thread").filter({ hasText: text });

async function openList(page) {
    if (await list(page).isVisible()) return;
    const count = page.getByTestId("canvas-comments-count");
    if (await count.count()) await count.click();
    else await toggle(page).click();
    await expect(list(page)).toBeVisible();
}

/** Page coordinates of the script's round button for an element (closed shadow root, so computed). */
async function spotFor(view, selector, kind = "part") {
    const frame = await view.frame();
    const r = await frame.evaluate((sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { right: b.right, top: b.top, height: b.height, width: b.width, left: b.left }; }, selector);
    const fb = await view.frameEl().boundingBox();
    const vw = await frame.evaluate(() => innerWidth);
    let x; let y;
    if (kind === "cell") {
        x = r.right - 28 - 3;
        y = r.top + (r.height - 28) / 2;
    } else {
        x = r.right + 6;
        if (x + 28 > vw - 2) x = r.right - 28 - 2;
        y = r.top + Math.max(0, (Math.min(r.height, 40) - 28) / 2);
    }
    return { x: fb.x + x + 14, y: fb.y + y + 14, part: { x: fb.x + r.left + Math.min(20, r.width / 3), y: fb.y + r.top + r.height / 2 } };
}

async function selectText(view, needle) {
    await view.frameEl().evaluate((el) => el.focus());
    const frame = await view.frame();
    const ok = await frame.evaluate((text) => {
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
            const i = n.data.indexOf(text);
            if (i < 0) continue;
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + text.length);
            const s = getSelection();
            s.removeAllRanges();
            s.addRange(r);
            return true;
        }
        return false;
    }, needle);
    expect(ok).toBe(true);
}

/** The comment rows of a slot as the owner reads them through the real route. */
async function listComments(sessionId, personaId = "alice") {
    const answer = await apiAs(stack.base, personaId)("POST", `/api/v1/sessions/${sessionId}/canvas-comments`, { op: "list", slot: 1 });
    expect(answer.status).toBe(200);
    return answer.body;
}

/** Record every comment request a page sends. */
function recordComments(page) {
    const calls = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().includes("/canvas-comments")) calls.push(request.postDataJSON());
    });
    return calls;
}

async function turnOn(view) {
    await expect(toggle(view.page)).toBeVisible({ timeout: 20_000 });
    if ((await toggle(view.page).getAttribute("aria-pressed")) !== "true") await toggle(view.page).click();
    await expect(toggle(view.page)).toHaveAttribute("aria-pressed", "true");
    await expect.poll(async () => (await view.frame()).evaluate(() => !!document.querySelector("ps-comments")), { timeout: 10_000 }).toBe(true);
}


/**
 * Every delivered comment batch of a session: one entry per [canvas-comments]
 * line of a recorded user.message, with that message's queue ids. A merged
 * turn records several batches in one message, with all their ids.
 */
async function deliveredBatches(sessionId) {
    return (await commentMessages(sessionId)).flatMap((e) => commentsMessages(String(e.data.content))
        .map((body) => ({ ids: e.data.clientMessageIds, seq: e.seq, body })));
}

/** Each batch reached the agent exactly once, in a message that carries its queue id "cm:<slot>:<batch>". */
async function expectDeliveredOnce(sessionId, batchIds) {
    const delivered = await deliveredBatches(sessionId);
    for (const batch of batchIds) {
        const hits = delivered.filter((d) => d.body.batch === batch);
        expect(hits, `batch ${batch}`).toHaveLength(1);
        expect(hits[0].ids).toContain(`cm:${hits[0].body.slot}:${batch}`);
    }
    const ids = (await commentMessages(sessionId)).flatMap((e) => e.data.clientMessageIds || []);
    for (const batch of batchIds) expect(ids.filter((id) => id === `cm:1:${batch}`)).toHaveLength(1);
    return delivered;
}

const badges = (page, kind) => list(page).locator(`.ps-cmt-badge.is-${kind}`);
const saveButton = (page) => box(page).getByRole("button", { name: /^Save( for later)?/ });

/** Hover a part with the mouse, then click its round button (row, cell or part). */
async function clickHoverButton(view, hoverSelector, buttonSelector, kind) {
    // The button shows after the script's next layout; a busy machine may
    // need a second hover. A click lands only on the script's button: the
    // box opens from nothing else.
    await expect(async () => {
        await view.page.mouse.move(2, 2);
        const hover = await spotFor(view, hoverSelector);
        await view.page.mouse.move(hover.part.x, hover.part.y, { steps: 2 });
        await view.page.waitForTimeout(300);
        const spot = await spotFor(view, buttonSelector, kind);
        await view.page.mouse.move(spot.x, spot.y, { steps: 4 });
        await view.page.mouse.click(spot.x, spot.y);
        await expect(box(view.page)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
}

for (const width of [1280, 820, 390]) {
    test(`writer flow at ${width} px: mouse, keyboard and touch, save, edit, delete, send, agent reply`, async ({ browser }) => {
        const session = await stack.newSession();
        const sid = session.sessionId;
        const rev = await draw(session, "release");
        const alice = await openAs(browser, "alice", sid, width);
        const bob = await openAs(browser, "bob", sid, width, { touch: true });
        const aliceCalls = recordComments(alice.page);
        const bobCalls = recordComments(bob.page);
        await expect(alice.frameEl().contentFrame().locator("h1")).toHaveText("Release plan", { timeout: 30_000 });
        await expect(bob.frameEl().contentFrame().locator("h1")).toHaveText("Release plan", { timeout: 30_000 });

        // Toggle on: the toast, and the second writer sees it on, live.
        await expect(toggle(bob.page)).toHaveAttribute("aria-pressed", "false", { timeout: 20_000 });
        await turnOn(alice);
        await expect(alice.page.getByTestId("canvas-comments-toast")).toHaveText("Comments are on for everyone viewing this canvas");
        await expect(toggle(bob.page)).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
        await expect.poll(async () => (await bob.frame()).evaluate(() => !!document.querySelector("ps-comments")), { timeout: 10_000 }).toBe(true);
        await shot(alice.page, `${width}-1-on`);

        // Mouse, cell button: inside the cell's right edge.
        const cellSel = 'tr[data-k="canary"] td:nth-child(3)';
        await clickHoverButton(alice, cellSel, cellSel, "cell");
        await expect(box(alice.page)).toContainText("“Jan 6”");
        await expect(box(alice.page).locator("textarea")).toBeFocused();
        await box(alice.page).locator("textarea").pressSequentially("Cell: is Jan 6 firm?");
        await alice.page.keyboard.press("Enter");
        await expect(box(alice.page)).toHaveCount(0);
        const cellCreate = aliceCalls.filter((c) => c.op === "create").at(-1);
        expect(cellCreate).toMatchObject({ slot: 1, rev, text: "Cell: is Jan 6 firm?", anchor: { kind: "part", target: { tag: "td" } } });
        expect(cellCreate.send).toBeUndefined();

        // Mouse, row button: outside the row's right edge. Shift+Enter and Alt+Enter add lines.
        await clickHoverButton(alice, cellSel, 'tr[data-k="canary"]', "row");
        const text = box(alice.page).locator("textarea");
        await text.pressSequentially("Row: who owns canary?");
        await alice.page.keyboard.press("Shift+Enter");
        await text.pressSequentially("Name a person");
        await alice.page.keyboard.press("Alt+Enter");
        await expect(text).toHaveValue("Row: who owns canary?\nName a person\n");
        await text.press("Backspace");
        await shot(alice.page, `${width}-2-row-box`);
        await text.press("Enter");
        await expect(box(alice.page)).toHaveCount(0);
        expect(aliceCalls.filter((c) => c.op === "create").at(-1)).toMatchObject({ text: "Row: who owns canary?\nName a person", anchor: { kind: "part", target: { tag: "tr" } } });

        // Keyboard: the shortcut opens the part picker; arrows move it; Enter picks.
        await alice.frameEl().evaluate((el) => el.focus());
        await (await alice.frame()).evaluate(() => getSelection().removeAllRanges());
        await alice.page.keyboard.press(SHORTCUT);
        await alice.page.keyboard.press("ArrowDown");
        await alice.page.keyboard.press("ArrowDown");
        await alice.page.keyboard.press("Enter");
        await expect(box(alice.page)).toBeVisible();
        await box(alice.page).locator("textarea").fill("Picker note");
        // Esc discards the draft with an Undo.
        await alice.page.keyboard.press("Escape");
        await expect(box(alice.page)).toHaveCount(0);
        const toast = alice.page.getByTestId("canvas-comments-toast");
        await expect(toast).toContainText("Draft discarded");
        await toast.getByRole("button", { name: "Undo" }).click();
        await expect(box(alice.page).locator("textarea")).toHaveValue("Picker note");
        await box(alice.page).locator("textarea").press("Enter");
        await expect(box(alice.page)).toHaveCount(0);
        expect(aliceCalls.filter((c) => c.op === "create").at(-1)).toMatchObject({ text: "Picker note", anchor: { kind: "part" } });

        // The list, and a whole-canvas comment that the agent will resolve.
        await openList(alice.page);
        await list(alice.page).getByRole("button", { name: "Comment on the whole canvas" }).click();
        await expect(box(alice.page)).toContainText("Whole canvas");
        await box(alice.page).locator("textarea").fill("Whole: ship after the canary #resolve");
        await box(alice.page).locator("textarea").press("Enter");
        await expect(box(alice.page)).toHaveCount(0);

        // Edit my own saved comment.
        await threadCard(alice.page, "Cell: is Jan 6 firm?").getByRole("button", { name: "Edit" }).click();
        await expect(box(alice.page)).toContainText("Editing your saved comment");
        await box(alice.page).locator("textarea").fill("Cell: is Jan 6 firm? Ask ops.");
        await box(alice.page).locator("textarea").press("Enter");
        await expect(box(alice.page)).toHaveCount(0);
        await expect(threadCard(alice.page, "Cell: is Jan 6 firm? Ask ops.")).toHaveCount(1);
        // Delete my own saved comment: gone for both writers.
        await openList(bob.page);
        await expect(threadCard(bob.page, "Picker note")).toHaveCount(1, { timeout: 15_000 });
        await threadCard(alice.page, "Picker note").getByRole("button", { name: "Delete" }).click();
        await expect(threadCard(alice.page, "Picker note")).toHaveCount(0);
        await expect(threadCard(bob.page, "Picker note")).toHaveCount(0, { timeout: 15_000 });

        // Touch (Bob): a tap on a part shows its button; a tap on the button opens the box.
        await bob.page.getByRole("button", { name: "Close the comment list" }).click();
        const tap = await spotFor(bob, "#rollback");
        await bob.page.touchscreen.tap(tap.part.x, tap.part.y);
        await bob.page.waitForTimeout(300);
        await bob.page.touchscreen.tap(tap.x, tap.y);
        await expect(box(bob.page)).toBeVisible();
        await expect(box(bob.page)).toContainText("Rollback takes about 15 minutes");
        await box(bob.page).locator("textarea").fill("Bob: was rollback tested?");
        await saveButton(bob.page).tap();
        await expect(box(bob.page)).toHaveCount(0);
        expect(bobCalls.filter((c) => c.op === "create").at(-1)).toMatchObject({ text: "Bob: was rollback tested?", anchor: { kind: "part", target: { tag: "p" } } });
        await expect(threadCard(alice.page, "Bob: was rollback tested?")).toHaveCount(1, { timeout: 15_000 });

        // The agent is busy: what is sent now waits in the queue.
        stack.block.rearm();
        await agent(session, "E2E-BLOCK", { wait: "none" });
        await stack.block.started;

        // Keyboard: select text, the shortcut opens the box, Ctrl+Enter sends at once.
        await alice.page.getByRole("button", { name: "Close the comment list" }).click();
        await selectText(alice, "The old scheduler stays behind a flag for one train.");
        await alice.page.waitForTimeout(400);
        await alice.page.keyboard.press(SHORTCUT);
        await expect(box(alice.page)).toBeVisible();
        await expect(box(alice.page)).toContainText("“The old scheduler stays behind a flag for one train.”");
        await expect(box(alice.page)).toContainText(`Alice Anderson · on rev ${rev}`);
        await box(alice.page).locator("textarea").pressSequentially("Which flag?");
        await alice.page.keyboard.press(SEND_KEY);
        await expect(box(alice.page)).toHaveCount(0);
        await expect(toast).toHaveText("Queued for the agent");
        const sendNow = aliceCalls.filter((c) => c.op === "create").at(-1);
        expect(sendNow).toMatchObject({ text: "Which flag?", anchor: { kind: "text" }, quote: "The old scheduler stays behind a flag for one train." });
        expect(sendNow.send.batch).toMatch(/^b-[0-9a-z]+$/);

        // Send N saved: only my saved items; Bob's stays saved.
        await openList(alice.page);
        const chip = alice.page.getByTestId("canvas-comments-send-saved").first();
        await expect(chip).toHaveText(/^Send 3 saved/);
        await openList(bob.page);
        await expect(bob.page.getByTestId("canvas-comments-send-saved").first()).toHaveText(/^Send 1 saved/);
        await shot(alice.page, `${width}-3-list-saved`);
        await chip.click();
        await expect.poll(() => aliceCalls.filter((c) => c.op === "send").length).toBe(1);
        await expect(toast).toHaveText("Queued for the agent");
        const sendSaved = aliceCalls.find((c) => c.op === "send");
        expect(sendSaved.items).toHaveLength(3);
        const rows = await listComments(sid);
        const byTid = new Map(rows.threads.map((t) => [t.tid, t]));
        expect(sendSaved.items.every((item) => byTid.get(item.tid)?.author?.label === "Alice Anderson")).toBe(true);

        // Queued while the agent is busy; no message reached the agent yet.
        await expect(badges(alice.page, "queued")).toHaveCount(4, { timeout: 15_000 });
        await expect(threadCard(alice.page, "Bob: was rollback tested?").locator(".ps-cmt-badge.is-saved")).toHaveCount(1);
        await expect(bob.page.getByTestId("canvas-comments-send-saved").first()).toHaveText(/^Send 1 saved/);
        expect(await commentMessages(sid)).toHaveLength(0);
        await shot(alice.page, `${width}-4-queued`);

        // The agent's turn records each message; the items become sent, and the agent answers.
        stack.block.release();
        await expect.poll(async () => (await deliveredBatches(sid)).length, { timeout: 60_000 }).toBe(2);
        const delivered = await expectDeliveredOnce(sid, [sendNow.send.batch, sendSaved.batch]);
        for (const d of delivered) {
            expect(d.body.slot).toBe(1);
            expect(d.body.count).toBe(d.body.items.length);
            expect(d.body.items.every((item) => item.author === "Alice Anderson")).toBe(true);
        }
        expect(delivered.find((d) => d.body.batch === sendSaved.batch).body.items.map((i) => i.text).sort())
            .toEqual(["Cell: is Jan 6 firm? Ask ops.", "Row: who owns canary?\nName a person", "Whole: ship after the canary #resolve"]);
        // The model got the same messages as user turns.
        const seenByModel = () => new Set(stack.model.requests.filter((r) => r.session)
            .flatMap((r) => turnUserTexts(r.body).flatMap(commentsMessages).map((m) => m.batch)));
        await expect.poll(() => [sendNow.send.batch, sendSaved.batch].every((b) => seenByModel().has(b)), { timeout: 30_000 }).toBe(true);

        await expect(badges(alice.page, "sent")).toHaveCount(3, { timeout: 30_000 });
        await expect(badges(alice.page, "queued")).toHaveCount(0);
        await expect(threadCard(alice.page, "Which flag?")).toContainText(agentReply("Which flag?"), { timeout: 30_000 });
        await expect(threadCard(alice.page, "Row: who owns canary?")).toContainText(agentReply("Row: who owns canary?"));
        // The resolved thread moves under "1 resolved".
        await expect(list(alice.page).getByRole("button", { name: "1 resolved" })).toBeVisible({ timeout: 30_000 });
        await expect(threadCard(alice.page, "Whole: ship after the canary")).toHaveCount(0);
        // Bob sees the replies live, and his own comment is still saved.
        await expect(threadCard(bob.page, "Which flag?")).toContainText(agentReply("Which flag?"), { timeout: 30_000 });
        await expect(threadCard(bob.page, "Bob: was rollback tested?").locator(".ps-cmt-badge.is-saved")).toHaveCount(1);
        await shot(alice.page, `${width}-5-sent-replied`);
        await shot(bob.page, `${width}-6-bob`);

        // Exactly one delivery per batch, ever.
        await expectDeliveredOnce(sid, [sendNow.send.batch, sendSaved.batch]);
        expect(await deliveredBatches(sid)).toHaveLength(2);
        expect(alice.errors).toEqual([]);
        expect(bob.errors).toEqual([]);
        await alice.context.close();
        await bob.context.close();
    });
}

/** Save a whole-canvas comment from the list. */
async function saveWholeCanvas(view, text) {
    await openList(view.page);
    await list(view.page).getByRole("button", { name: "Comment on the whole canvas" }).click();
    await box(view.page).locator("textarea").fill(text);
    await box(view.page).locator("textarea").press("Enter");
    await expect(box(view.page)).toHaveCount(0);
    await expect(threadCard(view.page, text)).toHaveCount(1);
}

test("queue faults: a cancelled message and a full queue return the items with Send again", async ({ browser }) => {
    const session = await stack.newSession();
    const sid = session.sessionId;
    await draw(session, "release");
    const alice = await openAs(browser, "alice", sid, 1280);
    const calls = recordComments(alice.page);
    await turnOn(alice);
    await saveWholeCanvas(alice, "Cancel me");
    const chip = () => alice.page.getByTestId("canvas-comments-send-saved").first();

    // 1. A person cancels the queued message (the queue's own cancel).
    stack.block.rearm();
    await agent(session, "E2E-BLOCK", { wait: "none" });
    await stack.block.started;
    await chip().click();
    await expect.poll(() => calls.filter((c) => c.op === "send").length).toBe(1);
    const first = calls.find((c) => c.op === "send").batch;
    await expect(badges(alice.page, "queued")).toHaveCount(1, { timeout: 15_000 });
    await stack.client.cancelPendingMessage(sid, [`cm:1:${first}`]);
    // The queue applies the cancel when the busy turn ends, before the message would run.
    stack.block.release();
    await expect.poll(async () => (await events(sid, "pending_messages.cancelled")).some((e) => e.data?.clientMessageIds?.includes(`cm:1:${first}`)), { timeout: 60_000 }).toBe(true);
    const notice = list(alice.page).locator(".ps-cmt-batch");
    await expect(notice).toContainText("1 comment: Not delivered. Send again.", { timeout: 15_000 });
    await expect(threadCard(alice.page, "Cancel me").locator(".ps-cmt-badge.is-saved")).toHaveCount(1);
    await shot(alice.page, "1280-faults-cancelled");
    await settled(sid);
    expect(await commentMessages(sid)).toHaveLength(0);

    // Send again delivers it, once.
    await notice.getByRole("button", { name: "Send again" }).click();
    await expect.poll(async () => (await commentMessages(sid)).length, { timeout: 60_000 }).toBe(1);
    await expect(threadCard(alice.page, "Cancel me").locator(".ps-cmt-badge.is-sent")).toHaveCount(1, { timeout: 30_000 });
    await expect(notice).toHaveCount(0);
    await expect(threadCard(alice.page, "Cancel me")).toContainText(agentReply("Cancel me"), { timeout: 30_000 });
    const [again] = await deliveredBatches(sid);
    expect(again.ids).toHaveLength(1);
    expect(again.ids[0]).toMatch(/^cm:1:b-[0-9a-z]+$/);
    expect(again.body.items.map((i) => i.text)).toEqual(["Cancel me"]);

    // 2. The queue is full: large messages (one 14 KB bucket each, 20 buckets)
    // wait behind a busy turn, and the comment message comes after them.
    await saveWholeCanvas(alice, "Overflow me");
    stack.block.rearm();
    await agent(session, "E2E-BLOCK", { wait: "none" });
    await stack.block.started;
    const filler = "x".repeat(15_000);
    for (let i = 0; i < 22; i++) await session.send(`E2E-FILL:${i} ${filler}`);
    const sendsBefore = calls.filter((c) => c.op === "send").length;
    await chip().click();
    await expect.poll(() => calls.filter((c) => c.op === "send").length).toBe(sendsBefore + 1);
    const second = calls.filter((c) => c.op === "send").at(-1).batch;
    await expect(badges(alice.page, "queued")).toHaveCount(1, { timeout: 15_000 });
    stack.block.release();
    await expect.poll(async () => (await events(sid, "session.fifo_overflow")).some((e) => e.data?.clientMessageIds?.includes(`cm:1:${second}`)), { timeout: 60_000 }).toBe(true);
    await expect(notice).toContainText("1 comment: Not delivered. Send again.", { timeout: 15_000 });
    await expect(threadCard(alice.page, "Overflow me").locator(".ps-cmt-badge.is-saved")).toHaveCount(1);
    await shot(alice.page, "1280-faults-overflow");
    // The queue drains (the fillers are short turns), then Send again delivers.
    await settled(sid);
    await notice.getByRole("button", { name: "Send again" }).click();
    await expect.poll(async () => (await commentMessages(sid)).length, { timeout: 60_000 }).toBe(2);
    await expect(threadCard(alice.page, "Overflow me").locator(".ps-cmt-badge.is-sent")).toHaveCount(1, { timeout: 30_000 });
    expect((await deliveredBatches(sid))[1].body.items.map((i) => i.text)).toEqual(["Overflow me"]);
    expect(alice.errors).toEqual([]);
    await alice.context.close();
});

const note = (page, text) => threadCard(page, text).locator(".ps-cmt-note");

test("redraws at 820 px: ids kept, parts removed (moved, lost), re-anchor, clear", async ({ browser }) => {
    const session = await stack.newSession();
    const sid = session.sessionId;
    const rev1 = await draw(session, "release");
    const alice = await openAs(browser, "alice", sid, 820);
    const calls = recordComments(alice.page);
    await turnOn(alice);
    // A part thread on #rollback, a text thread in the first paragraph.
    await clickHoverButton(alice, "#rollback", "#rollback", "part");
    await box(alice.page).locator("textarea").fill("Rollback note");
    await box(alice.page).locator("textarea").press("Enter");
    const rollbackTid = calls.filter((c) => c.op === "create").at(-1).tid;
    await clickHoverButton(alice, 'p[data-k="loose"]', 'p[data-k="loose"]', "part");
    await box(alice.page).locator("textarea").fill("Loose note");
    await box(alice.page).locator("textarea").press("Enter");
    await expect(box(alice.page)).toHaveCount(0);
    const looseTid = calls.filter((c) => c.op === "create").at(-1).tid;
    await selectText(alice, "We ship the new scheduler in the January train.");
    await alice.page.waitForTimeout(400);
    await alice.page.keyboard.press(SHORTCUT);
    await box(alice.page).locator("textarea").fill("Ship note");
    await box(alice.page).locator("textarea").press("Enter");
    await expect(box(alice.page)).toHaveCount(0);
    await openList(alice.page);
    await expect(threadCard(alice.page, "Rollback note")).toHaveCount(1);
    await expect(note(alice.page, "Rollback note")).toHaveCount(0);

    // Redraw with every id kept: both threads stay exact.
    const rev2 = await draw(session, "kept");
    await expect(alice.frameEl().contentFrame().getByText("Jan 12")).toBeVisible({ timeout: 30_000 });
    await expect(toggle(alice.page)).toHaveAttribute("aria-pressed", "true");
    await alice.page.waitForTimeout(800);
    await expect(note(alice.page, "Rollback note")).toHaveCount(0);
    await expect(note(alice.page, "Loose note")).toHaveCount(0);
    await expect(note(alice.page, "Ship note")).toHaveCount(0);

    // Redraw without two paragraphs. The one whose section stays is placed on
    // the section ("Moved"); the one with no id and no section lost its anchor.
    const rev3 = await draw(session, "removed");
    expect(rev3).toBeGreaterThan(rev2);
    await expect(alice.frameEl().contentFrame().locator("#recovery")).toBeVisible({ timeout: 30_000 });
    await expect(note(alice.page, "Loose note")).toHaveText(`Lost its anchor (rev ${rev1})`, { timeout: 15_000 });
    await expect(note(alice.page, "Rollback note")).toHaveText(`Moved (rev ${rev1})`);
    await expect(note(alice.page, "Ship note")).toHaveCount(0);
    await shot(alice.page, "820-redraw-lost");

    // The agent re-anchors both to the new paragraph: placed again, exactly.
    await agent(session, `E2E-REANCHOR:${looseTid} ${rev3} recovery`);
    await agent(session, `E2E-REANCHOR:${rollbackTid} ${rev3} recovery`);
    for (const text of ["Loose note", "Rollback note"]) {
        await expect(note(alice.page, text)).toHaveCount(0, { timeout: 15_000 });
        await expect(threadCard(alice.page, text).locator(".ps-cmt-where")).toHaveText("Paragraph");
    }
    const reanchored = (await listComments(sid)).threads.find((t) => t.tid === looseTid);
    expect(reanchored.override).toMatchObject({ rev: rev3, anchor: { kind: "part", target: { tag: "p", id: "recovery" } }, by: { kind: "agent" } });

    // The agent clears the canvas: the threads stay, marked.
    const before = await canvasRevs(sid);
    await agent(session, "E2E-CLEAR");
    await expect.poll(async () => (await canvasRevs(sid)).length, { timeout: 30_000 }).toBeGreaterThan(before.length);
    const cleared = (await events(sid, "session.canvas_updated")).at(-1).data;
    expect(Number(cleared.clearedRev)).toBeGreaterThan(rev3);
    await openList(alice.page);
    await expect(note(alice.page, "Rollback note")).toHaveText(`Canvas cleared (rev ${cleared.clearedRev})`, { timeout: 15_000 });
    await expect(note(alice.page, "Ship note")).toHaveText(`Canvas cleared (rev ${cleared.clearedRev})`);
    await expect(note(alice.page, "Loose note")).toHaveText(`Canvas cleared (rev ${cleared.clearedRev})`);
    await shot(alice.page, "820-redraw-cleared");
    expect(alice.errors).toEqual([]);
    await alice.context.close();
});

/** A socket to the portal that records every canvasLive message. */
async function socket(url, { headers = {}, hello = false, sessionId = null } = {}) {
    const ws = new WebSocket(url, { headers });
    const messages = [];
    ws.on("message", (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    if (hello) ws.send(JSON.stringify({ type: "hello", features: ["canvas-comments"] }));
    ws.send(JSON.stringify({ type: "subscribeCanvas", ...(sessionId ? { sessionId } : {}) }));
    await expect.poll(() => messages.some((m) => m.type === "subscribedCanvas"), { timeout: 10_000 }).toBe(true);
    const kv = () => messages.filter((m) => m.type === "canvasLive" && m.kind === "kv");
    return { ws, messages, kv, close: () => ws.close() };
}

test("read-only viewer at 390 and 1280 px, Origin checks, share links over HTTP and sockets", async ({ browser }) => {
    const session = await stack.newSession();
    const sid = session.sessionId;
    await draw(session, "release");
    const alice = await openAs(browser, "alice", sid, 1280);
    await turnOn(alice);
    await saveWholeCanvas(alice, "Owner note");
    await alice.context.close();
    const route = `/api/v1/sessions/${sid}/canvas-comments`;
    const create = (tid, text) => ({ op: "create", slot: 1, tid, anchor: { kind: "canvas" }, quote: "", rev: 1, text });

    // The read-only viewer: threads, no buttons, no box.
    for (const width of [390, 1280]) {
        const carol = await openAs(browser, "carol", sid, width);
        const calls = recordComments(carol.page);
        const control = toggle(carol.page);
        await expect(control).toHaveClass(/is-readonly/, { timeout: 20_000 });
        await expect(control).not.toHaveAttribute("aria-pressed", /.*/);
        await control.click();
        await expect(list(carol.page)).toContainText("Read only");
        await expect(threadCard(carol.page, "Owner note")).toHaveCount(1);
        await expect(list(carol.page).getByRole("button", { name: "Comment on the whole canvas" })).toHaveCount(0);
        await expect(list(carol.page).getByText("Reply…")).toHaveCount(0);
        await expect(list(carol.page).getByRole("button", { name: /^(Edit|Delete|Resolve)$/ })).toHaveCount(0);
        await expect(carol.page.getByTestId("canvas-comments-send-saved")).toHaveCount(0);
        await shot(carol.page, `${width}-read-only`);
        await carol.page.getByRole("button", { name: "Close the comment list" }).click();
        await selectText(carol, "Rollback takes about 15 minutes");
        await carol.page.keyboard.press(SHORTCUT);
        await carol.page.waitForTimeout(400);
        await expect(box(carol.page)).toHaveCount(0);
        expect(calls.filter((c) => c.op !== "list" && c.op !== "get")).toEqual([]);
        expect(carol.errors).toEqual([]);
        await carol.context.close();
    }

    // The route: a read sharer cannot write; only the portal's own origin is heard.
    const carolApi = apiAs(stack.base, "carol");
    const read = await carolApi("POST", route, { op: "list", slot: 1 });
    expect(read).toMatchObject({ status: 200, body: { ok: true, me: { canComment: false } } });
    expect(read.body.threads.map((t) => t.text)).toEqual(["Owner note"]);
    expect(await carolApi("POST", route, create("carolxxxx1", "forged"))).toMatchObject({ status: 403, body: { ok: false, code: "FORBIDDEN" } });
    expect(await carolApi("POST", route, { op: "mode", slot: 1, on: false, rev: 1, expectRev: 0 })).toMatchObject({ status: 403, body: { code: "FORBIDDEN" } });
    for (const origin of ["null", "https://evil.example", false]) {
        const answer = await apiAs(stack.base, "alice", { origin })("POST", route, create("originxxx1", "from elsewhere"));
        expect(answer, `origin ${origin}`).toMatchObject({ status: 403, body: { ok: false, code: "FORBIDDEN" } });
    }
    expect((await listComments(sid)).threads.map((t) => t.text)).toEqual(["Owner note"]);

    // The generic store path hides comment rows from people.
    for (const who of ["alice", "carol"]) {
        const kv = await apiAs(stack.base, who)("GET", `/api/v1/management/sessions/${sid}/canvas-kv?slot=1&prefix=cm/`);
        expect(kv.status).toBe(200);
        expect(kv.body.result.entries).toEqual([]);
        const all = await apiAs(stack.base, who)("GET", `/api/v1/management/sessions/${sid}/canvas-kv?slot=1`);
        expect(all.body.result.entries.filter((e) => e.key.startsWith("cm/"))).toEqual([]);
        const one = await apiAs(stack.base, who)("GET", `/api/v1/management/sessions/${sid}/canvas-kv?slot=1&key=cm/mode`);
        expect(one.body.result.entries ?? []).toEqual([]);
    }

    // A share link (anyone with the link) gets no comment rows over HTTP.
    const minted = await apiAs(stack.base, "alice")("POST", `/api/v1/management/sessions/${sid}/canvas-share-link/reset`, { slot: 1 });
    expect(minted.status).toBe(200);
    const token = minted.body.result.token;
    expect(token).toBeTruthy();
    for (const query of ["", "&prefix=cm/", "&key=cm/mode", "&prefix=cm/t/"]) {
        const shared = await fetch(`${stack.base}/api/canvas-share/kv?t=${encodeURIComponent(token)}${query}`).then((r) => r.json());
        expect(shared.ok, query).toBe(true);
        expect(JSON.stringify(shared), query).not.toContain("cm/");
    }
    const live = await fetch(`${stack.base}/api/canvas-share/live?t=${encodeURIComponent(token)}`).then((r) => r.text());
    expect(live).not.toContain("cm/");

    // Sockets: the link, an old client without the hello, and the portal with it.
    const wsBase = stack.base.replace(/^http/, "ws");
    const share = await socket(`${wsBase}/api/v1/ws?canvasShare=${encodeURIComponent(token)}`);
    const old = await socket(`${wsBase}/api/v1/ws`, { headers: { authorization: "Bearer dev:alice", origin: stack.base }, sessionId: sid });
    const portal = await socket(`${wsBase}/api/v1/ws`, { headers: { authorization: "Bearer dev:alice", origin: stack.base }, hello: true, sessionId: sid });
    const carolWs = await socket(`${wsBase}/api/v1/ws`, { headers: { authorization: "Bearer dev:carol", origin: stack.base }, hello: true, sessionId: sid });
    const made = await apiAs(stack.base, "alice")("POST", route, create("sockettst1", "Socket note"));
    expect(made).toMatchObject({ status: 200, body: { ok: true } });
    // An app row is the positive control for the link and the old client.
    const appWrite = await apiAs(stack.base, "alice")("POST", `/api/v1/management/sessions/${sid}/canvas-kv`, { slot: 1, ops: [{ op: "put", key: "app/probe", value: 1 }] });
    expect(appWrite.status).toBe(200);
    await expect.poll(() => old.kv().some((m) => m.key === "app/probe"), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => share.kv().some((m) => m.key === "app/probe"), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => portal.kv().some((m) => m.key === "cm/t/sockettst1"), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => carolWs.kv().some((m) => m.key === "cm/t/sockettst1"), { timeout: 15_000 }).toBe(true);
    for (const m of [...portal.kv(), ...carolWs.kv()].filter((x) => String(x.key).startsWith("cm/"))) expect(m.value).toBeUndefined();
    expect(share.messages.filter((m) => JSON.stringify(m).includes("cm/"))).toEqual([]);
    expect(old.messages.filter((m) => JSON.stringify(m).includes("cm/"))).toEqual([]);
    for (const s of [share, old, portal, carolWs]) s.close();
});

test("an interactive app at 1280 px keeps working with comments on and off; the page cannot read comments", async ({ browser }) => {
    const session = await stack.newSession();
    const sid = session.sessionId;
    await draw(session, "app");
    const alice = await openAs(browser, "alice", sid, 1280);
    const app = alice.frameEl().contentFrame();
    await expect(app.locator("h1")).toHaveText("Counter app", { timeout: 30_000 });
    const storedCount = async () => (await apiAs(stack.base, "alice")("GET", `/api/v1/management/sessions/${sid}/canvas-kv?slot=1&key=app/count`)).body?.result?.entries?.[0]?.v;
    const clickCount = async (expected) => {
        await app.locator("#inc").click();
        await expect(app.locator("#count")).toHaveText(String(expected));
        await expect.poll(storedCount, { timeout: 15_000 }).toBe(expected);
        await expect(app.locator("#stored")).toHaveText(/^stored \d+$/);
    };
    await clickCount(1);

    // Comments on: the app's clicks, keys, scroll and store writes still work.
    const frame = await alice.frame();
    await frame.evaluate(() => window.scrollTo(0, 600));
    await turnOn(alice);
    expect(await (await alice.frame()).evaluate(() => window.scrollY)).toBe(600);
    await (await alice.frame()).evaluate(() => window.scrollTo(0, 0));
    await clickCount(2);
    await app.locator("#name").fill("");
    await app.locator("#name").pressSequentially("Ada");
    await expect(app.locator("#name")).toHaveValue("Ada");
    await app.locator("#name").press("Enter");
    expect(await (await alice.frame()).evaluate(() => window.log.includes("key:Enter"))).toBe(true);
    await saveWholeCanvas(alice, "App note");
    await alice.page.getByRole("button", { name: "Close the comment list" }).click();

    // The page script asks for comment rows through the bridge and gets none.
    const probe = await (await alice.frame()).evaluate(() => window.probeComments());
    expect(probe.keys.filter((k) => k.startsWith("cm/"))).toEqual([]);
    expect(probe.keys).toContain("app/count");
    expect(probe.cm).toBe(0);
    expect(probe.mode).toBeNull();
    expect(probe.put).toBe("FORBIDDEN");
    expect(probe.changes.filter((k) => String(k).startsWith("cm/"))).toEqual([]);
    expect((await listComments(sid)).threads.map((t) => t.text)).toEqual(["App note"]);

    // Comments off: still the same app.
    await toggle(alice.page).click();
    await expect(toggle(alice.page)).toHaveAttribute("aria-pressed", "false");
    await expect.poll(async () => (await alice.frame()).evaluate(() => !!document.querySelector("ps-comments"))).toBe(false);
    await clickCount(3);
    expect(await storedCount()).toBe(3);
    expect(alice.errors).toEqual([]);
    await alice.context.close();

    // The Files preview of the same document has no comment controls and no comment script.
    const files = await openAs(browser, "alice", sid, 1280, { url: `${stack.base}/?session=${sid}&artifact=canvas.html`, canvas: false });
    const preview = files.page.locator(".ps-artifact-layer");
    const previewFrame = ".ps-artifact-layer iframe.ps-html-preview-frame:not(.is-staging)";
    await expect(files.page.frameLocator(previewFrame).locator("h1")).toHaveText("Counter app", { timeout: 30_000 });
    await expect(preview.getByTestId("canvas-comments-toggle")).toHaveCount(0);
    await expect(preview.getByTestId("canvas-comments-count")).toHaveCount(0);
    const previewDoc = await (await files.page.locator(previewFrame).elementHandle()).contentFrame();
    expect(await previewDoc.evaluate(() => [...document.scripts].some((s) => s.textContent.includes("canvas-comments-state")))).toBe(false);
    expect(await previewDoc.evaluate(() => !!document.querySelector("ps-comments"))).toBe(false);
    await shot(files.page, "1280-files-preview");
    expect(files.errors).toEqual([]);
    await files.context.close();

    // A manifest with "comments": false: no control, no script.
    await draw(session, "optout");
    const optout = await openAs(browser, "alice", sid, 1280);
    await expect(optout.frameEl().contentFrame().locator("h1")).toHaveText("Own comments app", { timeout: 30_000 });
    await optout.page.waitForTimeout(1000);
    await expect(toggle(optout.page)).toHaveCount(0);
    expect(await (await optout.frame()).evaluate(() => [...document.scripts].some((s) => s.textContent.includes("canvas-comments-state")))).toBe(false);
    const record = (await events(sid, "session.canvas_updated")).at(-1).data;
    expect(record.comments).toBe(false);
    expect(optout.errors).toEqual([]);
    await optout.context.close();
});

test("send words, Saved, not sent, and comment queue ids refused in ordinary chat", async ({ browser }) => {
    const session = await stack.newSession();
    const sid = session.sessionId;
    await draw(session, "release");
    const alice = await openAs(browser, "alice", sid, 1280);
    await turnOn(alice);
    const toast = alice.page.getByTestId("canvas-comments-toast");

    // Send now while the agent is busy: queued for the agent, never called sent.
    stack.block.rearm();
    await agent(session, "E2E-BLOCK", { wait: "none" });
    await stack.block.started;
    await openList(alice.page);
    await list(alice.page).getByRole("button", { name: "Comment on the whole canvas" }).click();
    await box(alice.page).locator("textarea").fill("Queued words");
    await box(alice.page).locator("textarea").press(SEND_KEY);
    await expect(box(alice.page)).toHaveCount(0);
    await expect(toast).toHaveText("Queued for the agent");
    await expect(threadCard(alice.page, "Queued words").locator(".ps-cmt-badge.is-queued")).toHaveCount(1);
    await expect(alice.page.getByText("Sent to the agent")).toHaveCount(0);
    stack.block.release();
    await expect.poll(async () => (await deliveredBatches(sid)).length, { timeout: 60_000 }).toBe(1);
    await expect(threadCard(alice.page, "Queued words").locator(".ps-cmt-badge.is-sent")).toHaveCount(1, { timeout: 30_000 });
    await settled(sid);

    // Ordinary chat may not use a comment queue id, even with a comment line.
    const forged = `${COMMENTS_PREFIX}${JSON.stringify({ slot: 1, batch: "b-forged0001", count: 0, items: [] })}`;
    for (const who of ["alice", "bob"]) {
        const answer = await apiAs(stack.base, who)("POST", `/api/v1/sessions/${sid}/messages`, { prompt: forged, options: { clientMessageIds: ["cm:1:b-forged0001"] } });
        expect(answer.status, who).toBe(400);
        expect(answer.body.error).toMatchObject({ code: "INVALID_REQUEST" });
    }
    await alice.page.waitForTimeout(1500);
    expect((await events(sid, "user.message")).filter((e) => (e.data?.clientMessageIds || []).includes("cm:1:b-forged0001"))).toEqual([]);
    expect(await deliveredBatches(sid)).toHaveLength(1);

    // A send the session refuses (it was cancelled): the comment is saved, not sent, and the box says so.
    const cancelled = await apiAs(stack.base, "alice")("POST", `/api/v1/management/sessions/${sid}/cancel`, {});
    expect(cancelled.status).toBe(200);
    await expect.poll(async () => (await stack.catalog.getSession(sid))?.state, { timeout: 30_000 }).toMatch(/cancel|terminat|complet|fail/);
    await list(alice.page).getByRole("button", { name: "Comment on the whole canvas" }).click();
    await box(alice.page).locator("textarea").fill("Failed send");
    await box(alice.page).locator("textarea").press(SEND_KEY);
    await expect(box(alice.page)).toContainText("Saved, not sent", { timeout: 15_000 });
    await shot(alice.page, "1280-saved-not-sent");
    const failed = (await listComments(sid)).threads.find((t) => t.text === "Failed send");
    expect(failed).toMatchObject({ status: "saved", sent: 0 });
    await expect(threadCard(alice.page, "Failed send").locator(".ps-cmt-badge.is-saved")).toHaveCount(1);
    expect(await deliveredBatches(sid)).toHaveLength(1);
    expect(alice.errors).toEqual([]);
    await alice.context.close();
});
