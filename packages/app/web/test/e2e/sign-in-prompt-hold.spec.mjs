// Portal sign-in prompt hold (issue #619):
// A prompt sent while Entra needs a new sign-in is held as "waiting for sign-in",
// is never dropped after 6 seconds, triggers no retry timers or extra storage writes
// while the sign-in bar shows, and sends once when the same person signs in again.
import { test, expect } from "@playwright/test";
import { startStubServer } from "./stub-server.mjs";

const SID_A = "11111110-2222-3333-4444-555555555550";
const SID_B = "11111111-2222-3333-4444-555555555551";

let stub;
test.beforeAll(async () => { stub = await startStubServer(0, { sessionCount: 2 }); });
test.afterAll(async () => { await new Promise((resolve) => stub.server.close(resolve)); });

// Stand-in ESM module replacing the lazy-loaded Entra auth chunk.
// Controlled per page via window.__entraControl (persisted across reloads in localStorage).
const ENTRA_MOCK_MODULE = `
const KEY = "__ps_e2e_entra_state__";
function readState() {
    try { return JSON.parse(localStorage.getItem(KEY) || "null") || {}; } catch { return {}; }
}
function writeState(patch) {
    const next = { ...readState(), ...patch };
    localStorage.setItem(KEY, JSON.stringify(next));
    return next;
}
window.__entraControl = { get: readState, set: writeState };
export function createEntraBrowserAuthProvider() {
    let account = null;
    return {
        async initialize() {
            const st = readState();
            account = st.account || { homeAccountId: "h-a", localAccountId: "user-a", tenantId: "t1", username: "usera" };
            if (st.mode === "expired") return { account, accessToken: null };
            return { account, accessToken: st.token || "tok-user-a-1", interactive: Boolean(st.fromRedirect) };
        },
        async resume() {
            const st = readState();
            if (st.mode === "expired") return { account, accessToken: null };
            return { account, accessToken: st.token || "tok-user-a-2" };
        },
        notifySignIn() {},
        dispose() { account = null; },
        async signIn() {
            const st = readState();
            if (st.signInAction === "wrong-account") {
                const other = { homeAccountId: "h-b", localAccountId: "user-b", tenantId: "t1", username: "userb" };
                return { account: other, accessToken: "tok-user-b", interactive: true };
            }
            if (st.signInAction === "redirect") {
                writeState({
                    mode: "valid",
                    token: st.nextToken || "tok-user-a-redirect",
                    account: st.nextAccount || account,
                    fromRedirect: true,
                    signInAction: "popup",
                });
                if (st.redirectUrl) window.location.assign(st.redirectUrl);
                else window.location.reload();
                return { account: null, accessToken: null, redirected: true };
            }
            const nextToken = st.nextToken || "tok-user-a-2";
            writeState({ mode: "valid", token: nextToken });
            return { account, accessToken: nextToken, interactive: true };
        },
        async signOut() {
            writeState({ mode: "expired" });
            account = null;
            return { account: null, accessToken: null };
        },
        async getAccessToken({ forceRefresh } = {}) {
            const st = readState();
            if (st.mode === "expired" || (forceRefresh && st.failRefresh)) return null;
            return st.token || "tok-user-a-1";
        },
        getAccount() { return account; },
    };
}
`;

async function setupEntraPortal(page, { profile = null, holdFirstSendForDrop = false } = {}) {
    const events = { [SID_A]: [], [SID_B]: [] };
    const rawSendRequests = [];
    const sends = [];
    const acceptedIds = new Set();
    const acceptedPrompts = [];
    const sockets = [];
    const subscriptions = [];
    const validTokens = new Set(["tok-user-a-1", "tok-user-a-2", "tok-user-a-redirect", "tok-user-b"]);
    let heldFirstSend = false;
    let releaseFirstSendDrop = null;

    // Count sessionStorage writes for sent prompts without modifying product code.
    await page.addInitScript(() => {
        window.__sentPromptWrites = 0;
        const orig = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
            if (this === window.sessionStorage && typeof key === "string" && key.startsWith("pilotswarm.sent-prompt:")) {
                window.__sentPromptWrites += 1;
            }
            return orig.call(this, key, value);
        };
    });

    await page.route("**/assets/entra-*.js", (route) => route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: ENTRA_MOCK_MODULE,
    }));

    await page.routeWebSocket("**/api/v1/ws", (ws) => {
        sockets.push(ws);
        ws.onMessage((raw) => {
            const message = JSON.parse(raw);
            if (message.type === "subscribeSession") subscriptions.push(message.sessionId);
        });
    });

    await page.route("**/api/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const answer = (result) => route.fulfill({ json: { ok: true, result } });

        if (url.pathname === "/api/portal-config") {
            return route.fulfill({
                json: {
                    ok: true,
                    portal: { branding: { title: "PilotSwarm", pageTitle: "PilotSwarm" } },
                    auth: { enabled: true, provider: "entra", client: { clientId: "portal" } },
                },
            });
        }
        if (url.pathname === "/api/auth-config" || url.pathname === "/api/v1/auth/config") {
            return route.fulfill({
                json: { enabled: true, provider: "entra", client: { clientId: "portal" } },
            });
        }
        if (url.pathname === "/api/health" || url.pathname === "/api/v1/health") {
            return route.fallback();
        }
        // Count every HTTP /messages attempt BEFORE token validation so even unauthenticated POSTs are observed.
        const send = /\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
        if (send) {
            rawSendRequests.push({ sessionId: send[1], body: request.postDataJSON() });
        }
        const authHeader = request.headers().authorization || "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
        if (!validTokens.has(token)) {
            return route.fulfill({ status: 401, json: { ok: false, error: { code: "UNAUTHORIZED", message: "Unauthorized" } } });
        }
        const subject = token === "tok-user-b" ? "user-b" : "user-a";
        const authInfo = {
            principal: { provider: "entra", subject, displayName: subject },
            authorization: { allowed: true, role: "user" },
        };
        if (url.pathname === "/api/auth/me" || url.pathname === "/api/v1/auth/me") {
            return route.fulfill({ json: { ok: true, ...authInfo } });
        }
        if (url.pathname === "/api/v1/bootstrap") {
            const orig = await route.fetch();
            const json = await orig.json();
            json.auth = authInfo;
            return route.fulfill({ json });
        }
        if (profile && url.pathname.endsWith("/me/profile/settings")) return answer({ profileSettings: request.postDataJSON().settings });
        if (profile && url.pathname.endsWith("/me/profile")) return answer({ isAdmin: false, profileSettings: profile });
        if (send) {
            const body = request.postDataJSON();
            const ids = body?.options?.clientMessageIds || [];
            sends.push({ sessionId: send[1], token, ...body });
            // Simulate server deduplication by clientMessageIds before responding (or dropping the response).
            if (!ids.some((id) => acceptedIds.has(id))) {
                for (const id of ids) acceptedIds.add(id);
                acceptedPrompts.push({ sessionId: send[1], prompt: body.prompt, clientMessageIds: [...ids] });
            }
            if (holdFirstSendForDrop && !heldFirstSend) {
                heldFirstSend = true;
                await new Promise((resolve) => { releaseFirstSendDrop = resolve; });
                return route.abort("failed");
            }
            return answer({ queued: true });
        }
        const receipts = /\/management\/sessions\/([^/]+)\/events-before$/.exec(url.pathname);
        if (receipts && events[receipts[1]]) {
            const types = JSON.parse(url.searchParams.get("eventTypes") || "null");
            return answer(events[receipts[1]].filter((event) => !types || types.includes(event.eventType)));
        }
        const read = /\/management\/sessions\/([^/]+)\/events$/.exec(url.pathname);
        if (read && events[read[1]]) {
            const after = Number(url.searchParams.get("afterSeq") || 0);
            return answer(events[read[1]].filter((event) => event.seq > after));
        }
        return route.fallback();
    });

    return {
        rawSendRequests,
        sends,
        acceptedPrompts,
        subscribed: (sessionId) => subscriptions.includes(sessionId),
        hasHeldFirstSend: () => Boolean(releaseFirstSendDrop),
        dropHeldFirstSend() {
            const fn = releaseFirstSendDrop;
            releaseFirstSendDrop = null;
            fn?.();
        },
        async expireSignIn() {
            validTokens.delete("tok-user-a-1");
            await page.evaluate(() => window.__entraControl.set({ mode: "expired", failRefresh: true }));
            for (const ws of sockets.splice(0)) ws.close({ code: 4401, reason: "expired" });
        },
        recordReceipt(sendEntry) {
            const { sessionId, prompt, options } = sendEntry;
            events[sessionId].push({
                sessionId,
                seq: 100 + events[sessionId].length,
                eventType: "user.message",
                createdAt: new Date().toISOString(),
                data: { content: prompt, clientMessageIds: options.clientMessageIds },
            });
        },
        dropSockets() { for (const ws of sockets.splice(0)) ws.close(); },
    };
}

const signInBarButton = (page) => page.getByRole("button", { name: "Sign in again", exact: true });
const outboxStrip = (page) => page.getByTestId("queued-actions");
const storageWrites = (page) => page.evaluate(() => window.__sentPromptWrites);

test("5-step example: prompt sent while sign-in bar shows is held past 6 s with zero retries/writes and sends once after sign-in", async ({ page }) => {
    const portal = await setupEntraPortal(page);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();

    await page.getByTestId("composer-input").fill("check the deploy");
    await page.getByTestId("composer-input").press("Enter");
    await expect(page.getByTestId("composer-input")).toHaveValue("");
    await expect(outboxStrip(page)).toContainText("check the deploy");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");
    expect(portal.rawSendRequests).toHaveLength(0);

    const writesBefore = await storageWrites(page);
    await page.waitForTimeout(6500);
    await expect(outboxStrip(page)).toContainText("check the deploy");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");
    expect(portal.rawSendRequests).toHaveLength(0);
    expect(await storageWrites(page)).toBe(writesBefore);

    await signInBarButton(page).click();
    await expect(signInBarButton(page)).toHaveCount(0);
    await expect.poll(() => portal.sends.length).toBe(1);
    expect(portal.sends[0].prompt).toBe("check the deploy");
    portal.recordReceipt(portal.sends[0]);
    portal.dropSockets();
    await expect(outboxStrip(page)).toHaveCount(0);
    await expect(page.getByText("check the deploy")).toHaveCount(1);
    expect(portal.acceptedPrompts.map((p) => p.prompt)).toEqual(["check the deploy"]);
});

test("lost answer then failed renewal then new prompt: reuses original IDs, keeps attempted row read-only, and runs both prompts once", async ({ page }) => {
    const portal = await setupEntraPortal(page, { holdFirstSendForDrop: true });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    await page.getByTestId("composer-input").fill("first prompt");
    await page.getByTestId("composer-input").press("Enter");
    // Wait until server recorded acceptance, expire auth BEFORE releasing the dropped response (no 10 ms race).
    await expect.poll(() => portal.hasHeldFirstSend()).toBe(true);
    expect(portal.acceptedPrompts).toHaveLength(1);
    const firstIds = portal.sends[0].options.clientMessageIds;
    await portal.expireSignIn();
    portal.dropHeldFirstSend();

    await expect(signInBarButton(page)).toBeVisible();
    await expect(outboxStrip(page)).toContainText("first prompt");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");

    // Selecting an attempted held prompt makes the composer explicitly read-only (never silently discards edits).
    await page.getByTestId("queued-item").first().click();
    await expect(page.getByTestId("composer-input")).toHaveAttribute("readonly", "");
    await page.getByTestId("composer-input").press("Escape");
    await expect(page.getByTestId("composer-input")).not.toHaveAttribute("readonly", "");

    // Send a second prompt while the bar shows: both stay separate, zero raw HTTP attempts.
    const rawBeforeSecond = portal.rawSendRequests.length;
    await page.getByTestId("composer-input").fill("second prompt");
    await page.getByTestId("composer-input").press("Enter");
    await expect(outboxStrip(page)).toContainText("second prompt");
    await expect(page.getByTestId("queued-item")).toHaveCount(2);
    expect(portal.rawSendRequests.length).toBe(rawBeforeSecond);

    // Sign in again: first prompt retries with its exact original IDs (server deduplicates), second sends with distinct IDs.
    const sendsBeforeResume = portal.sends.length;
    await signInBarButton(page).click();
    await expect(signInBarButton(page)).toHaveCount(0);
    await expect.poll(() => portal.sends.length).toBe(sendsBeforeResume + 2);
    const resumed = portal.sends.slice(sendsBeforeResume);
    expect(resumed[0].prompt).toBe("first prompt");
    expect(resumed[0].options.clientMessageIds).toEqual(firstIds);
    expect(resumed[1].prompt).toBe("second prompt");
    expect(resumed[1].options.clientMessageIds.every((id) => !firstIds.includes(id))).toBe(true);
    expect(portal.acceptedPrompts.map((p) => p.prompt)).toEqual(["first prompt", "second prompt"]);
});

test("MoA split pane next to main view holds prompts with zero retries while bar shows and sends each once on sign-in", async ({ page }) => {
    const profile = {
        themeId: "terminal-green",
        moa: {
            version: 2,
            aspectRatio: 2,
            composerMode: "per-chat",
            tree: {
                id: "split",
                type: "split",
                direction: "row",
                ratio: 50,
                first: { id: "pa", type: "chat", sessionId: SID_A },
                second: { id: "pb", type: "chat", sessionId: SID_B },
            },
        },
    };
    const portal = await setupEntraPortal(page, { profile });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);
    await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
    const panelA = page.locator('[data-moa-panel="pa"]');
    const panelAInput = panelA.getByTestId("composer-input");
    const panelB = page.locator('[data-moa-panel="pb"]');
    const panelBInput = panelB.getByTestId("composer-input");
    await expect(panelA).toBeVisible();
    await expect(panelB).toBeVisible();
    await panelA.click();
    await expect(panelAInput).toBeVisible();
    await panelB.click();
    await expect(panelBInput).toBeVisible();

    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();

    await panelA.click();
    await panelAInput.fill("main session prompt");
    await panelAInput.press("Enter");
    await expect(panelA).toContainText("waiting for sign-in");

    await panelB.click();
    await panelBInput.fill("pane prompt");
    await panelBInput.press("Enter");
    await expect(panelB).toContainText("waiting for sign-in");
    expect(portal.rawSendRequests).toHaveLength(0);

    const writesBefore = await storageWrites(page);
    await page.waitForTimeout(2500);
    expect(portal.rawSendRequests).toHaveLength(0);
    expect(await storageWrites(page)).toBe(writesBefore);

    await signInBarButton(page).click();
    await expect(signInBarButton(page)).toHaveCount(0);
    await expect.poll(() => portal.sends.length).toBe(2);
    const bySession = new Map(portal.sends.map((s) => [s.sessionId, s.prompt]));
    expect(bySession.get(SID_A)).toBe("main session prompt");
    expect(bySession.get(SID_B)).toBe("pane prompt");
    await page.waitForTimeout(500);
    expect(portal.sends).toHaveLength(2);
});

// The bubble stands at the end of the transcript, so its label has to be in view. On a phone a notice at the top goes away
// after 3.2 seconds; the sign-in bar must not.
for (const place of ["on a phone", "in a Master of Agents pane"]) {
    test(`${place}, the bubble of a held prompt says "waiting for sign-in", and the sign-in bar stays`, async ({ page }) => {
        const chat = (id, sessionId) => ({ id, type: "chat", sessionId });
        const portal = await setupEntraPortal(page, { profile: { themeId: "terminal-green", moa: { version: 2, aspectRatio: 2, composerMode: "per-chat",
            tree: { id: "split", type: "split", direction: "row", ratio: 50, first: chat("pa", SID_A), second: chat("pb", SID_B) } } } });
        if (place === "on a phone") await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
        await expect.poll(() => portal.subscribed(SID_A)).toBe(true);
        let view = page;
        if (place !== "on a phone") {
            await page.getByRole("button", { name: "Master of Agents", exact: true }).click();
            view = page.locator('[data-moa-panel="pb"]');
            await view.click();
        }
        await expect(view.getByTestId("composer-input")).toBeVisible();
        await page.waitForLoadState("networkidle");
        await portal.expireSignIn();
        await expect(signInBarButton(page)).toBeVisible();
        await view.getByTestId("composer-input").fill("check the deploy");
        await view.getByTestId("composer-input").press("Enter");
        const bubble = view.getByTestId("queued-item");
        const label = bubble.getByText("waiting for sign-in", { exact: true });
        await expect(bubble).toContainText("check the deploy");
        await expect(label).toBeInViewport({ ratio: 1 });
        await page.waitForTimeout(4_500);
        await expect(label).toBeInViewport({ ratio: 1 });
        await expect(signInBarButton(page)).toBeInViewport({ ratio: 1 });
        expect(portal.rawSendRequests).toHaveLength(0);
        await signInBarButton(page).click();
        await expect.poll(() => portal.sends.map((send) => send.prompt)).toEqual(["check the deploy"]);
        await expect(label).toHaveCount(0);
    });
}

test("phone full-page redirect onto session A sends held never-attempted prompt for session B without reopening B", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const portal = await setupEntraPortal(page);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_B}`);
    await expect.poll(() => portal.subscribed(SID_B)).toBe(true);

    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();
    await page.evaluate((redirectUrl) => window.__entraControl.set({ signInAction: "redirect", redirectUrl }), `http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await page.getByTestId("composer-input").fill("phone unsent prompt on B");
    await page.getByTestId("composer-input").press("Enter");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");
    expect(portal.rawSendRequests).toHaveLength(0);

    // Redirect lands on session A (different chat); B's never-attempted prompt still sends once automatically.
    await Promise.all([page.waitForNavigation(), signInBarButton(page).click()]);
    await expect.poll(() => portal.sends.length).toBe(1);
    expect(portal.sends[0].sessionId).toBe(SID_B);
    expect(portal.sends[0].prompt).toBe("phone unsent prompt on B");
    expect(portal.acceptedPrompts).toHaveLength(1);
});

test("phone full-page redirect keeps attempted: true prompt unconfirmed without resending", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const portal = await setupEntraPortal(page, { holdFirstSendForDrop: true });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    await page.getByTestId("composer-input").fill("phone attempted prompt");
    await page.getByTestId("composer-input").press("Enter");
    await expect.poll(() => portal.hasHeldFirstSend()).toBe(true);
    await portal.expireSignIn();
    portal.dropHeldFirstSend();

    await expect(signInBarButton(page)).toBeVisible();
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");

    await page.evaluate(() => window.__entraControl.set({ signInAction: "redirect", redirectUrl: null }));
    const sendsBeforeReload = portal.sends.length;
    await Promise.all([page.waitForNavigation(), signInBarButton(page).click()]);
    await expect(outboxStrip(page)).toContainText("phone attempted prompt");
    await expect(outboxStrip(page)).toContainText("The page reloaded before the server answered");
    await page.waitForTimeout(1000);
    expect(portal.sends.length).toBe(sendsBeforeReload);
});

test("wrong account (ACCOUNT_MISMATCH) and sign-out send nothing; edit and cancel work while held", async ({ page }) => {
    const portal = await setupEntraPortal(page);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();

    await page.getByTestId("composer-input").fill("first held");
    await page.getByTestId("composer-input").press("Enter");
    await page.getByTestId("composer-input").fill("cancel held");
    await page.getByTestId("composer-input").press("Enter");
    await expect(page.getByTestId("queued-item")).toHaveCount(2);

    await page.getByTestId("queued-item").first().click();
    await page.getByTestId("composer-input").fill("first held edited");
    await page.getByTestId("composer-input").press("Enter");
    await expect(outboxStrip(page)).toContainText("first held edited");

    await page.getByTestId("queued-item").nth(1).click();
    await page.getByRole("button", { name: "Cancel selected pending prompt", exact: true }).click();
    await expect(page.getByTestId("queued-item")).toHaveCount(1);
    expect(portal.rawSendRequests).toHaveLength(0);

    await page.evaluate(() => window.__entraControl.set({ signInAction: "wrong-account" }));
    await signInBarButton(page).click();
    await expect(page.getByRole("alert")).toContainText("Sign in with the original account.");
    await page.waitForTimeout(500);
    expect(portal.rawSendRequests).toHaveLength(0);

    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByTestId("composer-input")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(portal.rawSendRequests).toHaveLength(0);

    await page.evaluate(() => window.__entraControl.set({
        mode: "valid",
        token: "tok-user-b",
        account: { homeAccountId: "h-b", localAccountId: "user-b", tenantId: "t1", username: "userb" },
    }));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect(page.getByTestId("composer-input")).toBeVisible();
    await page.waitForTimeout(1000);
    expect(portal.rawSendRequests).toHaveLength(0);
    await expect(outboxStrip(page)).toHaveCount(0);
});
