import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

test.use({ browserName: process.env.PS_TEST_BROWSER || "chromium" });
let stub, base;
test.beforeAll(async () => {
    stub = await startStubServer(0, { sessionCount: 1 });
    base = `http://127.0.0.1:${stub.port}`;
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "wait" }); });
test.afterAll(async () => { await new Promise(resolve => stub.server.close(resolve)); });

const sessionId = index => `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const sessions = [
    { title: "Default content", identityMode: "default", identityId: "default" },
    { title: "Permitted content", identityMode: "user", identityId: "personal" },
    { title: "Restricted content", identityMode: "user", identityId: "other" },
    { title: "Unresolved content" },
].map((row, index) => ({
    sessionId: sessionId(index), status: "idle", createdAt: 1785000000000 + index,
    owner: { provider: "dev", subject: "alice" }, ...row,
}));
const documentFor = (id, filename) => `<!doctype html>
<h1>${sessions.find(row => row.sessionId === id).title}: ${filename}</h1>
<button id="activate">Activate document</button><output id="result">Not executed</output>
<script>
document.getElementById("result").textContent = "Script executed";
document.getElementById("activate").onclick = () => { document.getElementById("result").textContent = "Interaction worked"; };
parent.postMessage({ type: "identity-content-proof", sessionId: "${id}", filename: "${filename}" }, "*");
</script>`;

async function fixture(page) {
    const state = { downloads: [], external: [] };
    await page.addInitScript(() => {
        if (window !== window.top) return;
        window.identityContentProof = [];
        window.addEventListener("message", event => {
            if (event.data?.type === "identity-content-proof") window.identityContentProof.push(event.data);
        });
    });
    await page.routeWebSocket("**/api/v1/ws", socket => { socket.onMessage(() => {}); });
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (url.origin !== base) {
            state.external.push(url.href);
            return route.abort("blockedbyclient");
        }
        const answer = result => route.fulfill({ json: { ok: true, result } });
        if (path === "/api/v1/bootstrap") return route.fulfill({ json: {
            ok: true, workflows: { schema: 1, enabled: true },
            auth: { principal: { provider: "dev", subject: "alice" }, authorization: { allowed: true, role: "user" } },
            userSessions: { canvasScriptIdentities: ["personal"] },
        } });
        if (path === "/api/v1/management/sessions") return answer({ sessions, hasMore: false, nextCursor: null });
        const detail = path.match(/^\/api\/v1\/sessions\/([^/]+)$/);
        if (detail) return answer({ ...sessions.find(row => row.sessionId === detail[1]), messages: [], events: [], pendingMessages: [] });
        const events = path.match(/^\/api\/v1\/management\/sessions\/([^/]+)\/events(?:-before)?$/);
        if (events) {
            if (url.search.includes("session.canvas_updated")) return answer([{
                seq: 1, eventType: "session.canvas_updated",
                data: { slot: 1, rev: 1, sizeBytes: 500, name: "Identity canvas" },
            }]);
            return answer([{
                seq: 2, timestamp: 1785000000001, eventType: "assistant.message",
                data: { content: sessions.map((row, index) => `[${row.title} report](artifact://${row.sessionId}/report-${index}.html)`).join("\n\n") },
            }]);
        }
        const artifact = path.match(/^\/api\/v1\/sessions\/([^/]+)\/artifacts\/([^/]+)\/(meta|text|download)$/);
        if (artifact) {
            const [, id, filename, operation] = artifact;
            const html = documentFor(id, filename);
            if (operation === "meta") return answer({ filename, contentType: "text/html", sizeBytes: html.length, isBinary: false });
            if (operation === "text") return answer(html);
            state.downloads.push({ id, filename });
            return route.fulfill({ contentType: "text/html", body: html });
        }
        const files = path.match(/^\/api\/v1\/sessions\/([^/]+)\/artifacts$/);
        if (files) {
            const index = sessions.findIndex(row => row.sessionId === files[1]);
            return answer([{
                filename: `report-${index}.html`, contentType: "text/html",
                sizeBytes: documentFor(files[1], `report-${index}.html`).length, isBinary: false,
            }]);
        }
        return route.continue();
    });
    await page.goto(`${base}/?session=${sessionId(0)}`);
    await expect(page.locator(".ps-prompt-input")).toBeVisible();
    return state;
}

async function selectSession(page, index) {
    await page.locator(`.ps-session-list-button[data-session-id="${sessionId(index)}"]`).click();
    await expect(page.locator(".ps-chat-panel")).toContainText(sessions[index].title);
}

async function showCanvas(page) {
    const show = page.getByRole("button", { name: "Show canvas", exact: true });
    if (await show.isVisible()) await show.click();
    const canvas = page.locator(".ps-canvas-layer:not(.is-hidden)");
    await expect(canvas).toBeVisible();
    return canvas;
}

async function expectRendered(pane, title) {
    const frame = pane.locator("iframe:not(.is-staging)").first();
    await expect(frame.contentFrame().getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
    await expect(frame.contentFrame().locator("#result")).toHaveText("Script executed");
    await frame.contentFrame().getByRole("button", { name: "Activate document", exact: true }).click();
    await expect(frame.contentFrame().locator("#result")).toHaveText("Interaction worked");
}

async function expectSource(pane, title) {
    await expect(pane.locator("pre code")).toContainText(`<h1>${title}</h1>`);
    await expect(pane.locator(".ps-identity-source-notice")).toContainText("page source");
    await expect(pane.locator("iframe")).toHaveCount(0);
    await expect(pane.getByRole("button", { name: "Activate document", exact: true })).toHaveCount(0);
}

test("mounted canvases follow each session's identity across allowed, denied and unresolved transitions", async ({ page }) => {
    const state = await fixture(page);
    for (const index of [0, 1, 2, 3, 0]) {
        if (index !== 0 || state.downloads.length) await selectSession(page, index);
        const canvas = await showCanvas(page);
        const title = `${sessions[index].title}: canvas.html`;
        if (index < 2) await expectRendered(canvas, title);
        else await expectSource(canvas, title);
    }
    const executed = await page.evaluate(() => window.identityContentProof);
    expect(executed.some(row => row.sessionId === sessionId(0))).toBe(true);
    expect(executed.some(row => row.sessionId === sessionId(1))).toBe(true);
    expect(executed.filter(row => [sessionId(2), sessionId(3)].includes(row.sessionId))).toEqual([]);
    expect(state.external).toEqual([]);
});

test("opening cross-session HTML artifacts follows the source session's identity policy", async ({ page }) => {
    const state = await fixture(page);
    const chat = page.locator(".ps-chat-panel");
    for (const index of [2, 1, 3, 0]) {
        await chat.getByTitle(`Open report-${index}.html`, { exact: true }).click();
        await expect(chat).toContainText(sessions[index].title);
        const title = `${sessions[index].title}: report-${index}.html`;
        if (index < 2) await expectRendered(page.locator(".ps-artifact-pane"), title);
        else await expectSource(page.locator(".ps-artifact-pane"), title);
    }
    const executed = await page.evaluate(() => window.identityContentProof);
    expect(executed.some(row => row.sessionId === sessionId(0) && row.filename === "report-0.html")).toBe(true);
    expect(executed.some(row => row.sessionId === sessionId(1) && row.filename === "report-1.html")).toBe(true);
    expect(executed.filter(row => [sessionId(2), sessionId(3)].includes(row.sessionId))).toEqual([]);
    expect(state.external).toEqual([]);
});
