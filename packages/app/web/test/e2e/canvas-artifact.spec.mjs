// canvas-artifact in the browser: a canvas page reads its own session's text
// artifacts through the portal and hears when one changes. The server is a
// fake: page.route answers the artifact reads, and a routed WebSocket stands
// in for the live plane.
//
//   a read goes to the frame's own session, whatever session the page names
//   a missing file answers NOT_FOUND
//   a watch hears the known files and each later change
//   a redraw that does not watch releases the "artifacts" live topic
//   an unavailable live plane ends the watch, and a new watch subscribes again
//   a dropped socket reconnects with the watch alive: the page never watches again
//   a slow first read that answers after a newer one never replaces the newer text
//   follow() stays on A when the file changes to B and back to A before B's slow read answers
//   follow() reads a digest again after its read failed, and retries at once when it is uploaded again during that read
//   an image open in Files shows the new picture when it is written again under its name
//   a chat thumbnail shows the new picture when it is written again, and an error mark when it is deleted
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sessionId = "11111110-2222-3333-4444-555555555550";
const sha = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

// The helper agents paste, read from the skill itself so the two never drift.
const SKILL = fs.readFileSync(path.resolve(__dirname, "../../../../sdk/plugins/system/skills/canvas-apps/SKILL.md"), "utf8");
const HELPER = /```js\n(function CanvasArtifact\(\)[\s\S]*?)```/.exec(SKILL)[1];

const WATCHER = `<!doctype html><html><body>
<p id="text">…</p><p id="sha"></p><p id="changes">changes: 0</p><p id="err"></p><p id="missing"></p><p id="watching">no</p><p id="watchCalls">0</p>
<script>
${HELPER}
const art = CanvasArtifact();
const el = (id) => document.getElementById(id);
let changes = 0;
let watchCalls = 0;
const show = () => art.readLatest("doc.md").then((r) => { el("text").textContent = r.text; el("sha").textContent = r.sha256; });
// A page cannot name another session: the portal reads from the frame's own.
parent.postMessage({ type: "canvas-artifact", id: "forged", op: "read", filename: "doc.md", sessionId: "99999999-0000-0000-0000-000000000000" }, "*");
show();
art.readText("missing.md").then(() => { el("missing").textContent = "found"; }, (e) => { el("missing").textContent = e.code; });
const startWatch = () => (el("watchCalls").textContent = String(++watchCalls), art.watch()).then(() => { el("watching").textContent = "yes"; }, (e) => { el("watching").textContent = "error " + e.code; });
art.onChange((m) => {
  if (m.type === "canvas-artifact-error") { el("err").textContent = m.code; el("watching").textContent = "no"; setTimeout(startWatch, 100); return; }
  changes += 1;
  el("changes").textContent = "changes: " + changes;
  if (m.filename === "doc.md" && m.sha256 !== el("sha").textContent) show();
});
startWatch();
</script></body></html>`;

const READER = `<!doctype html><html><body><p id="rev2">revision two</p><p id="text">…</p><script>
${HELPER}
CanvasArtifact().readText("doc.md").then((r) => { document.getElementById("text").textContent = r.text; });
</script></body></html>`;

// The race-safe live reload from the skill: follow() reads, watches and renders, never older text.
const FOLLOWER = `<!doctype html><html><body>
<p id="text">…</p><p id="renders">0</p><p id="err"></p><p id="errors">0</p>
<script>
${HELPER}
let renders = 0, errors = 0;
CanvasArtifact().follow("doc.md", (doc) => {
  document.getElementById("text").textContent = doc.text;
  document.getElementById("renders").textContent = String(++renders);
}, (e) => { document.getElementById("err").textContent = e.code; document.getElementById("errors").textContent = String(++errors); });
</script></body></html>`;

/** A `width` x 1 RGB PNG of one colour. */
function png(width, rgb) {
    const table = Array.from({ length: 256 }, (_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        return c >>> 0;
    });
    const crc = (buf) => {
        let c = 0xffffffff;
        for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const sum = Buffer.alloc(4);
        sum.writeUInt32BE(crc(body));
        return Buffer.concat([length, body, sum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 2;
    const row = Buffer.from([0, ...Array.from({ length: width }, () => rgb).flat()]);
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IDAT", zlib.deflateSync(row)),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

async function drawWatcher(page, { holdReads = false, html = WATCHER, doc = "# Doc v1", artifacts = {}, query = "", events = null } = {}) {
    // holdReads: doc.md reads wait (with the text of when they were asked) until state.releaseReads().
    // state.gate: when set, a doc.md read asked now waits for that promise (with the text of when it was asked).
    // state.missing: when set, a doc.md read asked now answers NOT_FOUND (the file was deleted just then).
    // artifacts: more files, { [filename]: { contentType, body } }, listed and served by state.files.
    // doc: doc.md's text from the first read on, set before the page is opened.
    let releaseReads;
    const held = holdReads ? new Promise((resolve) => { releaseReads = resolve; }) : null;
    const state = { html, doc, missing: false, textReads: [], textAnswers: 0, sockets: [], liveMessages: [], holding: holdReads, releaseReads: () => releaseReads?.(), gate: null, files: { ...artifacts }, downloads: [] };
    const entry = (filename) => ({ filename, contentType: state.files[filename].contentType, sizeBytes: state.files[filename].body.length, uploadedAt: "2026-12-01T00:00:00.000Z", source: "agent", isBinary: false });
    await page.routeWebSocket("**/api/v1/ws", (socket) => {
        state.sockets.push(socket);
        socket.onMessage((raw) => {
            const message = JSON.parse(raw);
            if (message.type === "subscribeLive" || message.type === "unsubscribeLive") state.liveMessages.push(message);
        });
    });
    await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const answer = (result) => route.fulfill({ json: { ok: true, result } });
        if (url.pathname.endsWith("/events-before") && url.search.includes("session.canvas_updated")) {
            return answer([{ seq: 1, eventType: "session.canvas_updated", data: { slot: 1, rev: 1, sizeBytes: state.html.length, name: "artifact-test" } }]);
        }
        if (events && url.pathname.endsWith(`/sessions/${sessionId}/events`)) return answer(events);
        if (Object.keys(state.files).length > 0 && url.pathname.endsWith(`/sessions/${sessionId}/artifacts`)) {
            return answer(Object.keys(state.files).filter((name) => state.files[name] !== null).map(entry));
        }
        const fileMatch = /\/artifacts\/([^/]+)\/(meta|text|download)$/.exec(url.pathname);
        const fileName = fileMatch ? decodeURIComponent(fileMatch[1]) : null;
        if (fileName && fileName in state.files) {
            if (state.files[fileName] === null) {
                return route.fulfill({ status: 404, json: { ok: false, error: { code: "NOT_FOUND", message: `Artifact not found: ${fileName}` } } });
            }
            if (fileMatch[2] === "meta") return answer(entry(fileName));
            if (fileMatch[2] === "text") return answer(state.files[fileName].body);
            state.downloads.push(fileName);
            return route.fulfill({ contentType: state.files[fileName].contentType, body: state.files[fileName].body });
        }
        if (url.pathname.includes("/artifacts/") && url.pathname.includes("canvas.html")) {
            return route.fulfill({ contentType: "text/html", body: state.html });
        }
        if (url.pathname.endsWith("/artifacts/doc.md/text")) {
            state.textReads.push(url.pathname);
            const text = state.doc;
            const missing = state.missing;
            const gate = state.gate;
            if (state.holding) await held;
            if (gate) await gate;
            state.textAnswers += 1;
            if (missing) return route.fulfill({ status: 404, json: { ok: false, error: { code: "NOT_FOUND", message: "Artifact not found: doc.md" } } });
            return answer(text);
        }
        if (url.pathname.endsWith("/artifacts/missing.md/text")) {
            return route.fulfill({ status: 400, json: { ok: false, error: { code: "INVALID_REQUEST", message: "Artifact not found: missing.md" } } });
        }
        if (url.pathname.endsWith("/artifacts/missing.md/meta")) return answer(null);
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}${query}`);
    const show = page.getByRole("button", { name: "Show canvas", exact: true });
    await show.or(page.getByRole("button", { name: "Hide the canvas", exact: true })).first().waitFor();
    if (await show.isVisible()) await show.click();
    const frame = page.frameLocator(".ps-side-pane-layer:not(.is-parked) iframe.ps-html-preview-frame:not(.is-staging)");
    // The portal's current socket: after a reconnect, the newest one.
    const send = (message) => state.sockets.at(-1).send(JSON.stringify(message));
    // Whether the portal's live subscription for this session holds "artifacts" now: the last message about it wins.
    const subscribedToArtifacts = () => {
        const mine = state.liveMessages.filter((m) => m.sessionId === sessionId);
        const last = mine.at(-1);
        return Boolean(last && last.type === "subscribeLive" && last.topics.includes("artifacts"));
    };
    const artifactSubscribes = () => state.liveMessages.filter((m) => m.sessionId === sessionId && m.type === "subscribeLive" && m.topics.includes("artifacts")).length;
    return { state, frame, send, subscribedToArtifacts, artifactSubscribes };
}

test("a watching page reads its own session's artifacts, hears changes, and a redraw that does not watch releases the topic", async ({ page }) => {
    const { state, frame, send, subscribedToArtifacts } = await drawWatcher(page);
    await expect(frame.locator("#text")).toHaveText("# Doc v1");
    await expect(frame.locator("#missing")).toHaveText("NOT_FOUND");
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    // Every read, the forged one included, went to the frame's own session.
    await expect.poll(() => state.textReads.length).toBeGreaterThanOrEqual(2);
    for (const read of state.textReads) expect(read).toContain(`/sessions/${sessionId}/artifacts/doc.md/text`);

    // The live snapshot names the file the page already shows: it hears it, and reads nothing new.
    const readsBefore = state.textReads.length;
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v1") } });
    await expect(frame.locator("#changes")).toHaveText("changes: 1");
    expect(state.textReads.length).toBe(readsBefore);

    // A write changes the file: the page hears the new digest and reads it again.
    state.doc = "# Doc v2";
    send({ type: "live", sessionId, topic: "artifacts", seq: 2, kind: "patch", data: { "doc.md": sha("# Doc v2") } });
    await expect(frame.locator("#text")).toHaveText("# Doc v2");
    await expect(frame.locator("#changes")).toHaveText("changes: 2");

    // Revision two only reads: the old page's watch ends and the portal leaves the "artifacts" topic.
    state.html = READER;
    send({ type: "sessionEvent", sessionId, event: { seq: 2, sessionId, eventType: "session.canvas_updated", data: { slot: 1, rev: 2, sizeBytes: READER.length, name: "revision-two" } } });
    await expect(frame.locator("#rev2")).toHaveText("revision two");
    await expect(frame.locator("#text")).toHaveText("# Doc v2");
    await expect.poll(subscribedToArtifacts).toBe(false);
});

test("an unavailable live plane ends the watch with canvas-artifact-error, and the page's next watch subscribes again", async ({ page }) => {
    const { frame, send, subscribedToArtifacts, artifactSubscribes } = await drawWatcher(page);
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    const before = artifactSubscribes();
    send({ type: "error", scope: "live", sessionId, error: "live plane unavailable" });
    await expect(frame.locator("#err")).toHaveText("UNAVAILABLE");
    await expect.poll(artifactSubscribes).toBeGreaterThan(before);
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v1") } });
    await expect(frame.locator("#changes")).toHaveText("changes: 1");
});

test("a dropped socket reconnects with the watch alive: the page never watches again and hears what changed meanwhile", async ({ page }) => {
    const { state, frame, send, subscribedToArtifacts, artifactSubscribes } = await drawWatcher(page);
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v1") } });
    await expect(frame.locator("#changes")).toHaveText("changes: 1");
    const subscribesBefore = artifactSubscribes();

    // The connection drops; the file changes while the portal is away.
    state.sockets.at(-1).close({ code: 1006, reason: "network" });
    state.doc = "# Doc v3";
    // The portal reconnects on its own and resubscribes "artifacts"; the page did nothing.
    await expect.poll(() => state.sockets.length, { timeout: 10_000 }).toBe(2);
    await expect.poll(artifactSubscribes).toBeGreaterThan(subscribesBefore);
    // The reconnect snapshot restarts the sequence and names the new digest: the page hears it and reads again.
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v3") } });
    await expect(frame.locator("#text")).toHaveText("# Doc v3");
    await expect(frame.locator("#changes")).toHaveText("changes: 2");
    await expect(frame.locator("#watchCalls")).toHaveText("1");
    await expect(frame.locator("#err")).toHaveText("");
    await expect(frame.locator("#watching")).toHaveText("yes");
});

test("a slow first read that answers after a newer read never replaces the newer text", async ({ page }) => {
    const { state, frame, send, subscribedToArtifacts } = await drawWatcher(page, { holdReads: true });
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    // The first reads (the page's own and the forged one) were asked while the file held v1, and still wait.
    await expect.poll(() => state.textReads.length).toBeGreaterThanOrEqual(2);
    const slowReads = state.textReads.length;
    await expect(frame.locator("#text")).toHaveText("…");

    // v2 is written; the change makes the page read again, and that read answers at once.
    state.doc = "# Doc v2";
    state.holding = false;
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v2") } });
    await expect(frame.locator("#text")).toHaveText("# Doc v2");

    // Now the slow v1 reads answer: the page keeps v2.
    state.releaseReads();
    await expect.poll(() => state.textAnswers).toBe(state.textReads.length);
    expect(state.textReads.length).toBeGreaterThan(slowReads);
    await page.waitForTimeout(250);
    await expect(frame.locator("#text")).toHaveText("# Doc v2");
    await expect(frame.locator("#sha")).toHaveText(sha("# Doc v2"));
});

test("follow() stays on A when the file changes to B and back to A before B's slow read answers", async ({ page }) => {
    const { state, frame, send, subscribedToArtifacts } = await drawWatcher(page, { html: FOLLOWER, doc: "# A" });
    await expect(frame.locator("#text")).toHaveText("# A");
    await expect.poll(subscribedToArtifacts).toBe(true);
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# A") } });

    // B is written, and its read is held.
    let releaseB;
    state.gate = new Promise((resolve) => { releaseB = resolve; });
    state.doc = "# B";
    const readsBeforeB = state.textReads.length;
    send({ type: "live", sessionId, topic: "artifacts", seq: 2, kind: "patch", data: { "doc.md": sha("# B") } });
    await expect.poll(() => state.textReads.length).toBe(readsBeforeB + 1);

    // A is written back before B's read answers: the page shows A already, so it reads nothing.
    state.gate = null;
    state.doc = "# A";
    send({ type: "live", sessionId, topic: "artifacts", seq: 3, kind: "patch", data: { "doc.md": sha("# A") } });
    await page.waitForTimeout(250);
    expect(state.textReads.length).toBe(readsBeforeB + 1);

    // The slow B read answers last: the page stays on A, rendered once.
    releaseB();
    await expect.poll(() => state.textAnswers).toBe(state.textReads.length);
    await page.waitForTimeout(250);
    await expect(frame.locator("#text")).toHaveText("# A");
    await expect(frame.locator("#renders")).toHaveText("1");
    await expect(frame.locator("#err")).toHaveText("");

    // A real change still renders.
    state.doc = "# C";
    send({ type: "live", sessionId, topic: "artifacts", seq: 4, kind: "patch", data: { "doc.md": sha("# C") } });
    await expect(frame.locator("#text")).toHaveText("# C");
    await expect(frame.locator("#renders")).toHaveText("2");
});

test("follow() reads a digest again after its read failed, and retries at once when it is uploaded again during that read", async ({ page }) => {
    const { state, frame, send, subscribedToArtifacts } = await drawWatcher(page, { html: FOLLOWER, doc: "# A" });
    await expect(frame.locator("#text")).toHaveText("# A");
    await expect.poll(subscribedToArtifacts).toBe(true);
    let seq = 0;
    const live = (kind, value) => send({ type: "live", sessionId, topic: "artifacts", seq: ++seq, kind, data: { "doc.md": value } });
    live("snapshot", sha("# A"));
    const base = state.textReads.length;

    // (a) B is written and deleted before its read runs: the read answers NOT_FOUND, and A stays.
    state.doc = "# B";
    state.missing = true;
    live("patch", sha("# B"));
    await expect(frame.locator("#errors")).toHaveText("1");
    await expect(frame.locator("#err")).toHaveText("NOT_FOUND");
    expect(state.textReads.length).toBe(base + 1);
    await expect(frame.locator("#text")).toHaveText("# A");
    // The same B is uploaded again: the failed read left nothing behind, so the page reads B and shows it.
    state.missing = false;
    live("patch", null);
    live("patch", sha("# B"));
    await expect(frame.locator("#text")).toHaveText("# B");
    expect(state.textReads.length).toBe(base + 2);
    await expect(frame.locator("#renders")).toHaveText("2");

    // (b) C is written; its read is held and will answer NOT_FOUND. C is deleted and uploaded again meanwhile.
    let releaseC;
    state.gate = new Promise((resolve) => { releaseC = resolve; });
    state.doc = "# C";
    state.missing = true;
    live("patch", sha("# C"));
    await expect.poll(() => state.textReads.length).toBe(base + 3);
    state.gate = null;
    state.missing = false;
    live("patch", null);
    live("patch", sha("# C"));
    await page.waitForTimeout(250);
    expect(state.textReads.length, "the digest being read, heard again, waits for that read").toBe(base + 3);
    // The held read fails: the page retries at once and shows C.
    releaseC();
    await expect(frame.locator("#text")).toHaveText("# C");
    await expect(frame.locator("#errors")).toHaveText("2");
    expect(state.textReads.length).toBe(base + 4);
    await expect(frame.locator("#renders")).toHaveText("3");

    // C -> D (held, failing, uploaded again) -> C: the page stays on C, and D's read neither reports nor retries.
    let releaseD;
    state.gate = new Promise((resolve) => { releaseD = resolve; });
    state.doc = "# D";
    state.missing = true;
    live("patch", sha("# D"));
    await expect.poll(() => state.textReads.length).toBe(base + 5);
    state.gate = null;
    state.missing = false;
    live("patch", null);
    live("patch", sha("# D"));
    state.doc = "# C";
    live("patch", sha("# C"));
    await page.waitForTimeout(250);
    releaseD();
    await expect.poll(() => state.textAnswers).toBe(state.textReads.length);
    await page.waitForTimeout(250);
    expect(state.textReads.length).toBe(base + 5);
    await expect(frame.locator("#text")).toHaveText("# C");
    await expect(frame.locator("#renders")).toHaveText("3");
    await expect(frame.locator("#errors")).toHaveText("2");
});

test("an image open in Files shows the new picture when it is written again under its name", async ({ page }) => {
    const svg = (label, fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="${fill}"/><text y="15">${label}</text></svg>`;
    const dataUrl = (body) => `data:image/svg+xml;base64,${Buffer.from(body, "utf8").toString("base64")}`;
    const v1 = svg("v1", "#c00");
    const v2 = svg("v2", "#0c0");
    const { state, frame, send, subscribedToArtifacts } = await drawWatcher(page, {
        artifacts: { "pic.svg": { contentType: "image/svg+xml", body: v1 } },
        query: "&artifact=pic.svg",
    });
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    const image = page.locator("img.ps-binary-preview-image");
    await expect(image).toHaveAttribute("src", dataUrl(v1), { timeout: 15_000 });
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v1"), "pic.svg": sha(v1) } });
    await expect(image).toHaveAttribute("src", dataUrl(v1));

    // The agent writes the picture again under the same name: the open preview reads it again and shows it.
    const downloads = state.downloads.length;
    state.files["pic.svg"] = { contentType: "image/svg+xml", body: v2 };
    send({ type: "live", sessionId, topic: "artifacts", seq: 2, kind: "patch", data: { "pic.svg": sha(v2) } });
    await expect(image).toHaveAttribute("src", dataUrl(v2));
    expect(state.downloads.length).toBeGreaterThan(downloads);
});

test("a chat thumbnail shows the new picture when it is written again, and an error mark when it is deleted", async ({ page }) => {
    const v1 = png(1, [200, 0, 0]);
    const v2 = png(3, [0, 200, 0]);
    const { state, frame, send, subscribedToArtifacts } = await drawWatcher(page, {
        artifacts: { "chart.png": { contentType: "image/png", body: v1 } },
        events: [{
            seq: 1,
            sessionId,
            eventType: "user.message",
            createdAt: "2026-12-01T00:00:00.000Z",
            data: { content: "Here is the chart.", attachments: [{ filename: "chart.png", contentType: "image/png", sizeBytes: v1.length }] },
        }],
    });
    await expect(frame.locator("#watching")).toHaveText("yes");
    await expect.poll(subscribedToArtifacts).toBe(true);
    const thumb = page.locator('img.ps-chat-image-thumb[alt="chart.png"]');
    const width = () => thumb.evaluate((el) => (el.complete ? el.naturalWidth : 0)).catch(() => -1);
    await expect.poll(width, { timeout: 15_000 }).toBe(1);
    send({ type: "live", sessionId, topic: "artifacts", seq: 1, kind: "snapshot", data: { "doc.md": sha("# Doc v1"), "chart.png": sha(v1) } });
    await expect.poll(width).toBe(1);

    // Written again under the same name: the mounted thumbnail reads the new bytes.
    state.files["chart.png"] = { contentType: "image/png", body: v2 };
    send({ type: "live", sessionId, topic: "artifacts", seq: 2, kind: "patch", data: { "chart.png": sha(v2) } });
    await expect.poll(width).toBe(3);

    // Deleted: the thumbnail reads it again and shows the error mark instead of the old picture.
    state.files["chart.png"] = null;
    send({ type: "live", sessionId, topic: "artifacts", seq: 3, kind: "patch", data: { "chart.png": null } });
    await expect(page.locator(".ps-chat-image-thumb.is-error")).toHaveCount(1);
    await expect(thumb).toHaveCount(0);
});
