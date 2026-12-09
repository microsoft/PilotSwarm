// The canvas comment layer in the built portal (mock-up v2), against the e2e
// stub server and a fake comment route. The real route and operations have
// their own tests; here the fake answers like the contract (plan "Comment
// operations") and records what the portal asked.
//
//   the speech-bubble toggle turns comments on, with the toast
//   hover and selection show the page's round button; a target opens the box
//   keyboard option A: Enter saves, Shift+Enter adds a line, Ctrl+Enter sends, Esc cancels with Undo
//   the list: open and resolved counts, badges, pencil only on my saved items, Send N saved
//   a read-only viewer gets the grey control and the list, and no box
//
// Screenshots at 1280, 820 and 390 pixels go to PS_SHOTS_DIR when it is set.
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";
import { collectPageErrors } from "./page-errors.mjs";

const SESSION = "11111110-2222-3333-4444-555555555550";
const SHOTS = process.env.PS_SHOTS_DIR || "";
const PAGE = fs.readFileSync(new URL("./fixtures/canvas-comments/release.html", import.meta.url), "utf8");
const ME = { kind: "user", id: "dev:me", label: "Test User" };
const DANA = { kind: "user", id: "dev:dana", label: "Dana" };
const AGENT = { kind: "agent", id: "agent", label: null };

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 1 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

// A fake of the comment operations, in memory.
function fakeComments({ canComment = true, on = false, seed = true } = {}) {
    let krev = 10;
    const calls = [];
    const threads = new Map();
    let mode = { on, setRev: 5, krev: 2 };
    const at = (n) => `2026-12-08T01:0${n}:00.000Z`;
    if (seed) {
        threads.set("lq3k9x0001", { tid: "lq3k9x0001", krev: 3, v: 1, anchor: { kind: "part", target: { tag: "tr", text: "Canary West US 3 Jan 6 yes", hash: "x", same: { count: 1, index: 0, prev: "", next: "" }, table: { key: "stages", cells: ["Canary", "West US 3", "Jan 6", "yes"], header: [] } } },
            quote: "Canary West US 3 Jan 6 yes", rev: 5, createdAt: at(1), author: DANA, text: "Add the on-call owner.", sent: 1, resolved: false,
            replies: [{ rid: "lq3k9y0001", author: AGENT, createdAt: at(2), rev: 5, text: "Added owner column.", sent: 1 }] });
        threads.set("lq3k9x0002", { tid: "lq3k9x0002", krev: 4, v: 1, anchor: { kind: "canvas" }, quote: "", rev: 4, createdAt: at(0), author: DANA, text: "Looks good overall.", sent: 1, resolved: true, replies: [] });
    }
    const viewOf = (t) => {
        const mine = t.author.id === ME.id;
        const item = (x) => ({ ...x, status: x.sent ? "sent" : "saved", canEdit: canComment && mine && !x.sent, canDelete: canComment && (mine && !x.sent) });
        return { ...item(t), replies: t.replies.map((r) => ({ ...item(r), canEdit: canComment && r.author.id === ME.id && !r.sent, canDelete: canComment && r.author.id === ME.id && !r.sent })),
            canDelete: canComment && mine };
    };
    const handle = (req) => {
        calls.push(req);
        const deny = () => ({ ok: false, code: "FORBIDDEN", error: "You cannot comment on this session." });
        switch (req.op) {
            case "list": return { ok: true, threads: [...threads.values()].map(viewOf), nextAfter: null, mode, me: { canComment }, batches: [] };
            case "get": return threads.has(req.tid) ? { ok: true, thread: viewOf(threads.get(req.tid)) } : { ok: false, code: "NOT_FOUND", error: "not found", krev };
            case "mode":
                if (!canComment) return deny();
                mode = { on: req.on, setRev: req.rev, krev: ++krev };
                return { ok: true, mode };
            case "create": {
                if (!canComment) return deny();
                const t = { tid: req.tid, krev: ++krev, v: 1, anchor: req.anchor, quote: req.quote, rev: req.rev, createdAt: new Date().toISOString(), author: ME, text: req.text, sent: req.send ? 1 : 0, resolved: false, replies: [] };
                threads.set(req.tid, t);
                return { ok: true, thread: viewOf(t), ...(req.send ? { batch: { batch: req.send.batch, createdAt: t.createdAt, items: [req.tid], status: "delivered", stale: false } } : {}) };
            }
            case "reply": {
                const t = threads.get(req.tid);
                if (!t) return { ok: false, code: "NOT_FOUND", error: "This thread was deleted." };
                t.replies.push({ rid: req.rid, author: ME, createdAt: new Date().toISOString(), rev: req.rev, text: req.text, sent: req.send ? 1 : 0 });
                t.krev = ++krev;
                return { ok: true, thread: viewOf(t) };
            }
            case "edit": {
                const t = threads.get(req.tid);
                if (!t || t.krev !== req.expectRev) return { ok: false, code: "CONFLICT", error: "changed" };
                t.text = req.text;
                t.krev = ++krev;
                return { ok: true, thread: viewOf(t) };
            }
            case "delete": {
                threads.delete(req.tid);
                return { ok: true, krev: ++krev };
            }
            case "resolve": {
                const t = threads.get(req.tid);
                t.resolved = req.resolved;
                t.krev = ++krev;
                return { ok: true, thread: viewOf(t) };
            }
            case "send": {
                const changed = [];
                for (const item of req.items) {
                    const t = threads.get(item.tid);
                    if (!t) continue;
                    if (item.rid) { const r = t.replies.find((x) => x.rid === item.rid); if (r) r.sent = 1; } else t.sent = 1;
                    t.krev = ++krev;
                    changed.push(viewOf(t));
                }
                return { ok: true, threads: changed, batch: { batch: req.batch, createdAt: new Date().toISOString(), items: req.items.map((i) => (i.rid ? `${i.tid}/${i.rid}` : i.tid)), status: "delivered", stale: false } };
            }
            default: return { ok: false, code: "INVALID_REQUEST", error: `unknown op ${req.op}` };
        }
    };
    return { calls, handle, threads };
}

async function openPortal(page, { width, height = width <= 600 ? 844 : 900, phone = width <= 600, fake, advert = true, optOut = false }) {
    const errors = [];
    page.on("pageerror", collectPageErrors(errors));
    await page.setViewportSize({ width, height });
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname.endsWith("/bootstrap")) {
            return route.fulfill({ json: { ok: true, result: { ...(advert ? { canvasComments: true } : {}),
                auth: { principal: { provider: "dev", subject: "me", email: "me@example.com", displayName: "Test User" }, authorization: { allowed: true, role: "user" } } } } });
        }
        if (url.pathname.endsWith("/events-before") && url.search.includes("session.canvas_updated")) {
            return route.fulfill({ json: { ok: true, result: [{ seq: 1, eventType: "session.canvas_updated", data: { slot: 1, rev: 5, sizeBytes: PAGE.length, name: "Release plan", ...(optOut ? { comments: false } : {}) } }] } });
        }
        if (url.pathname.includes("/artifacts/") && url.pathname.includes("canvas.html")) return route.fulfill({ contentType: "text/html", body: PAGE });
        if (url.pathname.endsWith(`/sessions/${SESSION}/canvas-comments`) && request.method() === "POST") {
            return route.fulfill({ json: fake.handle(request.postDataJSON()) });
        }
        return route.fallback();
    });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SESSION}`);
    if (phone) {
        await page.waitForFunction(() => Object.keys(sessionStorage).some((key) => key.startsWith("pilotswarm.view-history.v1:")));
        await page.locator('.ps-toolbar.is-mobile button[aria-label*="anvas"]').first().click();
    } else {
        const show = page.getByRole("button", { name: "Show canvas", exact: true });
        await show.or(page.getByRole("button", { name: "Hide the canvas", exact: true })).first().waitFor();
        if (await show.isVisible()) await show.click();
    }
    const frameSel = phone
        ? ".ps-mobile-canvas-layer iframe.ps-html-preview-frame:not(.is-staging)"
        : ".ps-side-pane-layer:not(.is-parked) iframe.ps-html-preview-frame:not(.is-staging)";
    const frameEl = page.locator(frameSel);
    await expect(page.frameLocator(frameSel).locator("h1")).toHaveText("Release plan", { timeout: 15_000 });
    const frame = await (await frameEl.elementHandle()).contentFrame();
    // The script is in the page: its host appears when comments are on.
    return { frame, frameEl, errors, phone };
}

async function shot(page, width, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${width}-${name}.png`) });
}

// Page coordinates of the round button the script draws beside a part (its
// overlay is a closed shadow root, so the test computes where it is: 6 px
// outside the part's right edge, 28 px round).
async function buttonSpot(frame, frameEl, selector) {
    const r = await frame.evaluate((sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { right: b.right, top: b.top, height: b.height, width: b.width, left: b.left }; }, selector);
    const box = await frameEl.boundingBox();
    const vw = await frame.evaluate(() => innerWidth);
    let x = r.right + 6;
    if (x + 28 > vw - 2) x = r.right - 28 - 2;
    return { x: box.x + x + 14, y: box.y + r.top + Math.max(0, (Math.min(r.height, 40) - 28) / 2) + 14, part: { x: box.x + r.left + Math.min(40, r.width / 2), y: box.y + r.top + r.height / 2 } };
}

async function selectText(frame, frameEl, needle) {
    await frameEl.evaluate((el) => el.focus());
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

const commentCalls = (fake, op) => fake.calls.filter((c) => c.op === op);
const box = (page) => page.getByTestId("canvas-comment-box");
const shortcut = process.platform === "darwin" ? "Meta+Alt+KeyM" : "Control+Alt+KeyM";

for (const width of [1280, 820, 390]) {
    test.describe(`canvas comments at ${width} px`, () => {
        test("writer: toggle, hover, selection, box keys, Undo, list, Send N saved", async ({ page }) => {
            const fake = fakeComments();
            const { frame, frameEl, errors, phone } = await openPortal(page, { width, fake });
            const toggle = page.getByTestId("canvas-comments-toggle");
            await expect(toggle).toBeVisible();
            await expect(toggle).toHaveAttribute("aria-pressed", "false");
            // A writer with a thread already open sees its count even while off.
            await expect(page.getByTestId("canvas-comments-count")).toHaveText(/^1/);
            if (!phone) await toggle.hover();
            await shot(page, width, "1-comments-off");

            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-pressed", "true");
            expect(commentCalls(fake, "mode")).toEqual([{ op: "mode", slot: 1, on: true, rev: 5, expectRev: 2 }]);
            await expect(page.getByTestId("canvas-comments-toast")).toHaveText("Comments are on for everyone viewing this canvas");
            await expect.poll(() => frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(true);

            // Hover a paragraph: the round button shows at its right edge; a click opens the box.
            const spot = await buttonSpot(frame, frameEl, '[data-k="rollback"]');
            await page.mouse.move(spot.part.x, spot.part.y);
            await page.waitForTimeout(250);
            await shot(page, width, "2-on-hover");
            await page.mouse.move(spot.x, spot.y, { steps: 4 });
            await page.mouse.click(spot.x, spot.y);
            await expect(box(page)).toBeVisible();
            await expect(box(page)).toContainText("“Rollback takes about 15 minutes and needs no data migration.”");
            await expect(box(page).locator("textarea")).toBeFocused();
            // Esc on an empty box closes it without an Undo.
            await page.keyboard.press("Escape");
            await expect(box(page)).toHaveCount(0);
            await expect(page.getByTestId("canvas-comments-toast")).not.toContainText("Draft discarded");

            // Select text: the round button sits above the selection's end.
            await selectText(frame, frameEl, "The old scheduler stays behind a flag for one train.");
            await page.waitForTimeout(400);
            await shot(page, width, "3-selection");
            await page.keyboard.press(shortcut);
            await expect(box(page)).toBeVisible();
            await expect(box(page)).toContainText("“The old scheduler stays behind a flag for one train.”");
            await expect(box(page)).toContainText("Test User · on rev 5");
            const text = box(page).locator("textarea");
            await expect(text).toBeFocused();
            expect(await text.evaluate((el) => getComputedStyle(el).fontSize)).toBe("16px");
            await text.pressSequentially("Which flag?");
            await page.keyboard.press("Shift+Enter");
            await text.pressSequentially("Name it");
            await page.keyboard.press("Alt+Enter");
            await expect(text).toHaveValue("Which flag?\nName it\n");
            await text.press("Backspace");
            // The phone layout (the portal uses it below 900 px) draws a bottom sheet with "Save".
            const sheet = await box(page).evaluate((el) => el.classList.contains("is-sheet"));
            await expect(box(page).getByRole("button", { name: sheet ? /^Save$/ : /^Save for later/ })).toBeVisible();
            await box(page).getByRole("button", { name: /^Send now/ }).hover();
            await expect(box(page).locator(".ps-cmt-tip", { hasText: "Saves the comment and sends it to the agent." })).toBeVisible();
            await shot(page, width, "4-composer-tooltip");
            // Enter saves for later: no send.
            await text.press("Enter");
            await expect(box(page)).toHaveCount(0);
            const created = commentCalls(fake, "create");
            expect(created).toHaveLength(1);
            expect(created[0]).toMatchObject({ slot: 1, rev: 5, text: "Which flag?\nName it", quote: "The old scheduler stays behind a flag for one train." });
            expect(created[0].anchor.kind).toBe("text");
            expect(created[0].send).toBeUndefined();
            expect(created[0].tid).toMatch(/^[0-9a-z]{10}$/);

            // The list: open it from the count.
            await page.getByTestId("canvas-comments-count").click();
            const list = page.getByTestId("canvas-comments-list");
            await expect(list).toBeVisible();
            const surfaceWidth = (await page.locator(".ps-cmt-surface").first().boundingBox()).width;
            if (surfaceWidth >= 700) {
                // A side panel 250 px wide, beside the frame (not over it).
                const lb = await list.boundingBox();
                const fb = await frameEl.boundingBox();
                expect(Math.round(lb.width)).toBe(250);
                expect(fb.x + fb.width).toBeLessThanOrEqual(lb.x + 1);
            } else {
                await expect(list).toHaveClass(/is-overlay/);
            }

            // Undo: a new draft with text, cancelled, comes back.
            await list.getByRole("button", { name: "Comment on the whole canvas" }).click();
            await expect(box(page)).toContainText("Whole canvas");
            await box(page).locator("textarea").fill("Canary should be 2 days, not 1.");
            await page.keyboard.press("Escape");
            await expect(box(page)).toHaveCount(0);
            const toast = page.getByTestId("canvas-comments-toast");
            await expect(toast).toContainText("Draft discarded");
            await toast.getByRole("button", { name: "Undo" }).click();
            await expect(box(page).locator("textarea")).toHaveValue("Canary should be 2 days, not 1.");
            // A click outside keeps a box that has text.
            await page.locator(".ps-canvas-pane .ps-artifact-pane-type").first().click();
            await expect(box(page)).toBeVisible();
            await box(page).locator("textarea").press("Enter");
            await expect(box(page)).toHaveCount(0);
            expect(commentCalls(fake, "create")).toHaveLength(2);

            // Ctrl+Enter sends at once.
            await list.getByRole("button", { name: "Comment on the whole canvas" }).click();
            await box(page).locator("textarea").fill("Ship it after the canary.");
            await box(page).locator("textarea").press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
            await expect(box(page)).toHaveCount(0);
            const sent = commentCalls(fake, "create")[2];
            expect(sent.send.batch).toMatch(/^b-[0-9a-z]{10}$/);

            await expect(list.locator("b")).toHaveText("4 open");
            await expect(list.getByText("1 resolved")).toBeVisible();
            await expect(list.locator(".ps-cmt-badge.is-saved")).toHaveCount(2);
            await expect(list.locator(".ps-cmt-badge.is-sent")).toHaveCount(2);
            await expect(list.getByRole("button", { name: "Edit" })).toHaveCount(2);
            const chip = page.getByTestId("canvas-comments-send-saved").first();
            await expect(chip).toHaveText(/^Send 2 saved/);
            await page.mouse.move(2, 2);
            await shot(page, width, "5-list-saved");

            // Edit a saved comment; Esc keeps the saved text.
            await list.getByRole("button", { name: "Edit" }).first().click();
            await expect(box(page)).toContainText("Editing your saved comment");
            await box(page).locator("textarea").fill("changed");
            await page.keyboard.press("Escape");
            await expect(box(page)).toHaveCount(0);
            expect(commentCalls(fake, "edit")).toHaveLength(0);
            await expect(page.getByTestId("canvas-comments-toast")).not.toContainText("Draft discarded");

            // Send N saved sends only my two saved items.
            await chip.click();
            await expect.poll(() => commentCalls(fake, "send").length).toBe(1);
            const send = commentCalls(fake, "send")[0];
            expect(send.items).toHaveLength(2);
            expect(send.items.every((i) => fake.threads.get(i.tid).author.id === ME.id)).toBe(true);
            await expect(list.locator(".ps-cmt-badge.is-sent")).toHaveCount(4);
            await expect(page.getByTestId("canvas-comments-send-saved")).toHaveCount(0);

            // Turning comments off removes the page's buttons; the list stays.
            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-pressed", "false");
            await expect.poll(() => frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(false);
            expect(errors).toEqual([]);
        });

        test("read-only viewer: grey control, list with Read only, no box", async ({ page }) => {
            const fake = fakeComments({ canComment: false, on: true });
            const { frame, frameEl, errors, phone } = await openPortal(page, { width, fake });
            const toggle = page.getByTestId("canvas-comments-toggle");
            await expect(toggle).toHaveClass(/is-readonly/);
            await expect(toggle).not.toHaveAttribute("aria-pressed", /.*/);
            await expect(toggle).toContainText("1");
            if (!phone) {
                await toggle.hover();
                await expect(toggle.locator(".ps-cmt-tip")).toContainText("Read only: you can view this session but not write to it.");
            }
            await toggle.click();
            const list = page.getByTestId("canvas-comments-list");
            await expect(list).toContainText("Read only");
            await expect(list.getByRole("button", { name: "Comment on the whole canvas" })).toHaveCount(0);
            await expect(list.getByText("Reply…")).toHaveCount(0);
            await page.mouse.move(2, 2);
            await shot(page, width, "6-read-only");
            await selectText(frame, frameEl, "Rollback takes about 15 minutes");
            await page.keyboard.press(shortcut);
            await page.waitForTimeout(300);
            await expect(box(page)).toHaveCount(0);
            expect(commentCalls(fake, "create")).toHaveLength(0);
            expect(errors).toEqual([]);
        });
    });
}

test("no feature advert: no control, and the page gets no comment script", async ({ page }) => {
    const fake = fakeComments();
    const { frame, errors } = await openPortal(page, { width: 1280, fake, advert: false });
    await expect(page.getByTestId("canvas-comments-toggle")).toHaveCount(0);
    expect(await frame.evaluate(() => [...document.scripts].some((s) => s.textContent.includes("canvas-comments-state")))).toBe(false);
    expect(fake.calls).toHaveLength(0);
    expect(errors).toEqual([]);
});

test("a draw with comments: false shows no control and gets no comment script", async ({ page }) => {
    const fake = fakeComments();
    const { frame, errors } = await openPortal(page, { width: 1280, fake, optOut: true });
    await expect(page.getByTestId("canvas-comments-toggle")).toHaveCount(0);
    expect(await frame.evaluate(() => [...document.scripts].some((s) => s.textContent.includes("canvas-comments-state")))).toBe(false);
    expect(errors).toEqual([]);
});

test("with the advert, the session canvas frame gets the comment script", async ({ page }) => {
    const fake = fakeComments();
    const { frame } = await openPortal(page, { width: 1280, fake });
    expect(await frame.evaluate(() => [...document.scripts].some((s) => s.textContent.includes("canvas-comments-state")))).toBe(true);
});

test("at 125% canvas zoom, the round button and the comment box sit at the zoomed part", async ({ page }) => {
    const fake = fakeComments();
    const { frame, frameEl, errors } = await openPortal(page, { width: 1280, fake });
    await page.getByTestId("canvas-comments-toggle").click();
    await expect.poll(() => frame.evaluate(() => !!document.querySelector("ps-comments"))).toBe(true);
    const zoomIn = page.locator(".ps-canvas-pane").getByRole("button", { name: "Zoom in" }).first();
    await zoomIn.click();
    await zoomIn.click();
    await expect(page.locator(".ps-canvas-pane").getByRole("button", { name: /^Zoom 125 percent/ }).first()).toBeVisible();
    await expect.poll(async () => {
        const fb = await frameEl.boundingBox();
        return Math.round((fb.width / await frameEl.evaluate((el) => el.offsetWidth)) * 100);
    }).toBe(125);
    // Frame pixels times the zoom, from the frame's corner: where the part is on the page.
    const fb = await frameEl.boundingBox();
    const scale = fb.width / await frameEl.evaluate((el) => el.offsetWidth);
    const r = await frame.evaluate(() => { const b = document.querySelector('[data-k="rollback"]').getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, height: b.height }; });
    const vw = await frame.evaluate(() => innerWidth);
    const part = { left: fb.x + r.left * scale, top: fb.y + r.top * scale, bottom: fb.y + r.bottom * scale };
    let bx = r.right + 6;
    if (bx + 28 > vw - 2) bx = r.right - 28 - 2;
    const spot = { x: fb.x + (bx + 14) * scale, y: fb.y + (r.top + Math.max(0, (Math.min(r.height, 40) - 28) / 2) + 14) * scale };
    await page.mouse.move(part.left + 20, (part.top + part.bottom) / 2);
    await page.waitForTimeout(250);
    await page.mouse.move(spot.x, spot.y, { steps: 4 });
    await page.mouse.click(spot.x, spot.y);
    await expect(box(page)).toBeVisible();
    await expect(box(page)).toContainText("Rollback takes about 15 minutes");
    // The box opens 8 px under the zoomed part, at its left edge (or above it when there is no room below).
    await expect.poll(async () => {
        const b = await box(page).boundingBox();
        const under = Math.abs(b.y - (part.bottom + 8)) <= 2;
        const over = Math.abs(b.y + b.height - (part.top - 8)) <= 2;
        return { left: Math.abs(b.x - part.left) <= 2, placed: under || over };
    }).toEqual({ left: true, placed: true });
    await page.keyboard.press("Escape");
    expect(errors).toEqual([]);
});

test.describe("phone held sideways", () => {
    test.use({ hasTouch: true, isMobile: true });

    test("the folded controls stay open while the comment list is open, and fold after it closes", async ({ page }) => {
        const fake = fakeComments({ on: true });
        await openPortal(page, { width: 844, height: 390, phone: true, fake });
        const layer = page.locator(".ps-mobile-canvas-layer");
        await expect(layer).toHaveClass(/is-maximized/);
        const handle = layer.getByRole("button", { name: "Canvas controls" });
        const restore = layer.getByRole("button", { name: "Restore canvas" });
        await handle.tap();
        await expect(restore).toBeVisible();
        await layer.getByTestId("canvas-comments-count").tap();
        const list = page.getByTestId("canvas-comments-list");
        await expect(list).toBeVisible();
        // Longer than the fold delay (4 s): the controls stay open under the list.
        await page.waitForTimeout(5_500);
        await expect(restore).toBeVisible();
        // The list's head is below the controls, so its own buttons stay reachable.
        const close = list.getByRole("button", { name: "Close the comment list" });
        const strip = await layer.locator(".ps-artifact-pane-bar.is-rev-strip").boundingBox();
        expect((await close.boundingBox()).y).toBeGreaterThanOrEqual(strip.y + strip.height);
        await close.tap();
        await expect(list).toHaveCount(0);
        await expect(restore).toHaveCount(0, { timeout: 7_000 });
        await expect(handle).toBeVisible();
    });
});
