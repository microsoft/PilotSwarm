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
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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

async function drawWatcher(page, { holdReads = false } = {}) {
    // holdReads: doc.md reads wait (with the text of when they were asked) until state.releaseReads().
    let releaseReads;
    const held = holdReads ? new Promise((resolve) => { releaseReads = resolve; }) : null;
    const state = { html: WATCHER, doc: "# Doc v1", textReads: [], textAnswers: 0, sockets: [], liveMessages: [], holding: holdReads, releaseReads: () => releaseReads?.() };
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
            return answer([{ seq: 1, eventType: "session.canvas_updated", data: { slot: 1, rev: 1, sizeBytes: WATCHER.length, name: "artifact-test" } }]);
        }
        if (url.pathname.includes("/artifacts/") && url.pathname.includes("canvas.html")) {
            return route.fulfill({ contentType: "text/html", body: state.html });
        }
        if (url.pathname.endsWith("/artifacts/doc.md/text")) {
            state.textReads.push(url.pathname);
            const text = state.doc;
            if (state.holding) await held;
            state.textAnswers += 1;
            return answer(text);
        }
        if (url.pathname.endsWith("/artifacts/missing.md/text")) {
            return route.fulfill({ status: 400, json: { ok: false, error: { code: "INVALID_REQUEST", message: "Artifact not found: missing.md" } } });
        }
        if (url.pathname.endsWith("/artifacts/missing.md/meta")) return answer(null);
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${sessionId}`);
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
