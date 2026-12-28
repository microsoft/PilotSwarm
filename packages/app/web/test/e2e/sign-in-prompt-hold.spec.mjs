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
window.__entraControl = {
    get: readState,
    set: writeState,
};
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
                window.location.reload();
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

async function setupEntraPortal(page, { profile = null, dropFirstSend = false } = {}) {
    const events = { [SID_A]: [], [SID_B]: [] };
    const sends = [];
    const sockets = [];
    const subscriptions = [];
    const validTokens = new Set(["tok-user-a-1", "tok-user-a-2", "tok-user-a-redirect", "tok-user-b"]);
    let droppedOnce = false;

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
        const send = /\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
        if (send) {
            const body = request.postDataJSON();
            sends.push({ sessionId: send[1], token, ...body });
            if (dropFirstSend && !droppedOnce) {
                droppedOnce = true;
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
        sends,
        subscribed: (sessionId) => subscriptions.includes(sessionId),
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

    // Step 1: Quiet renewal fails; workspace stays open and sign-in bar shows.
    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();

    // Step 2 & 3: Send a prompt while the bar shows -> held as "waiting for sign-in", zero HTTP sends.
    await page.getByTestId("composer-input").fill("check the deploy");
    await page.getByTestId("composer-input").press("Enter");
    await expect(page.getByTestId("composer-input")).toHaveValue("");
    await expect(outboxStrip(page)).toContainText("check the deploy");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");
    expect(portal.sends).toHaveLength(0);

    // Step 4: Stay > 6 s while bar shows -> still on screen, zero send attempts, zero extra storage writes.
    const writesBefore = await storageWrites(page);
    await page.waitForTimeout(6500);
    await expect(outboxStrip(page)).toContainText("check the deploy");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");
    expect(portal.sends).toHaveLength(0);
    expect(await storageWrites(page)).toBe(writesBefore);

    // Step 5: Sign in again -> prompt sends once without another press.
    await signInBarButton(page).click();
    await expect(signInBarButton(page)).toHaveCount(0);
    await expect.poll(() => portal.sends.length).toBe(1);
    expect(portal.sends[0].prompt).toBe("check the deploy");
    portal.recordReceipt(portal.sends[0]);
    portal.dropSockets();
    await expect(outboxStrip(page)).toHaveCount(0);
    await expect(page.getByText("check the deploy")).toHaveCount(1);
    expect(portal.sends).toHaveLength(1);
});

test("lost answer then failed renewal then new prompt: both prompts run once without merging", async ({ page }) => {
    const portal = await setupEntraPortal(page, { dropFirstSend: true });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    // Expire token right after the first send's answer drops so its retry hits failed renewal.
    await page.getByTestId("composer-input").fill("first prompt");
    await page.getByTestId("composer-input").press("Enter");
    await expect.poll(() => portal.sends.length).toBe(1);
    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();
    await expect(outboxStrip(page)).toContainText("first prompt");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");

    // Send a second prompt while the bar shows: both appear separately, never merged.
    const sendsBeforeSecond = portal.sends.length;
    await page.getByTestId("composer-input").fill("second prompt");
    await page.getByTestId("composer-input").press("Enter");
    await expect(outboxStrip(page)).toContainText("second prompt");
    await expect(page.getByTestId("queued-item")).toHaveCount(2);
    expect(portal.sends.length).toBe(sendsBeforeSecond);

    // Sign in again: first prompt retries alone, second prompt sends alone.
    await signInBarButton(page).click();
    await expect(signInBarButton(page)).toHaveCount(0);
    await expect.poll(() => portal.sends.length).toBe(sendsBeforeSecond + 2);
    const resumed = portal.sends.slice(sendsBeforeSecond).map((s) => s.prompt);
    expect(resumed).toEqual(["first prompt", "second prompt"]);
});

test("MoA split pane next to main view holds prompt with zero retries while bar shows and sends once on sign-in", async ({ page }) => {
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

    // Send a prompt from pane A (main view's session) and from pane B (separate session).
    await panelA.click();
    await expect(panelAInput).toBeVisible();
    await panelAInput.fill("main session prompt");
    await panelAInput.press("Enter");
    await expect(panelA).toContainText("main session prompt");
    await expect(panelA).toContainText("waiting for sign-in");

    await panelB.click();
    await expect(panelBInput).toBeVisible();
    await panelBInput.fill("pane prompt");
    await panelBInput.press("Enter");
    await expect(panelB).toContainText("pane prompt");
    await expect(panelB).toContainText("waiting for sign-in");
    expect(portal.sends).toHaveLength(0);

    const writesBefore = await storageWrites(page);
    await page.waitForTimeout(2500);
    expect(portal.sends).toHaveLength(0);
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

test("phone full-page redirect reload sends attempted: false once", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const portal = await setupEntraPortal(page);
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();
    await page.evaluate(() => window.__entraControl.set({ signInAction: "redirect" }));
    await page.getByTestId("composer-input").fill("phone unsent prompt");
    await page.getByTestId("composer-input").press("Enter");
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");
    expect(portal.sends).toHaveLength(0);

    await Promise.all([page.waitForNavigation(), signInBarButton(page).click()]);
    await expect.poll(() => portal.sends.length).toBe(1);
    expect(portal.sends[0].prompt).toBe("phone unsent prompt");
    portal.recordReceipt(portal.sends[0]);
    portal.dropSockets();
    await expect(outboxStrip(page)).toHaveCount(0);
});

test("phone full-page redirect reload keeps attempted: true prompt unconfirmed without resending", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const portal = await setupEntraPortal(page, { dropFirstSend: true });
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect.poll(() => portal.subscribed(SID_A)).toBe(true);

    await page.getByTestId("composer-input").fill("phone attempted prompt");
    await page.getByTestId("composer-input").press("Enter");
    await expect.poll(() => portal.sends.length).toBe(1);
    await portal.expireSignIn();
    await expect(signInBarButton(page)).toBeVisible();
    await expect(outboxStrip(page)).toContainText("waiting for sign-in");

    await page.evaluate(() => window.__entraControl.set({ signInAction: "redirect" }));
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

    // Edit first held prompt and cancel second held prompt while bar shows.
    await page.getByTestId("queued-item").first().click();
    await page.getByTestId("composer-input").fill("first held edited");
    await page.getByTestId("composer-input").press("Enter");
    await expect(outboxStrip(page)).toContainText("first held edited");

    await page.getByTestId("queued-item").nth(1).click();
    await page.getByRole("button", { name: "Cancel selected pending prompt", exact: true }).click();
    await expect(page.getByTestId("queued-item")).toHaveCount(1);
    expect(portal.sends).toHaveLength(0);

    // Wrong account attempt -> ACCOUNT_MISMATCH -> nothing sent.
    await page.evaluate(() => window.__entraControl.set({ signInAction: "wrong-account" }));
    await signInBarButton(page).click();
    await expect(page.getByRole("alert")).toContainText("Sign in with the original account.");
    await page.waitForTimeout(500);
    expect(portal.sends).toHaveLength(0);

    // Sign out from the header -> workspace closes, nothing sent.
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByTestId("composer-input")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(portal.sends).toHaveLength(0);

    // Full redirect reload as a different user -> stored prompt under user-a is NOT sent for user-b.
    await page.evaluate(() => window.__entraControl.set({
        mode: "valid",
        token: "tok-user-b",
        account: { homeAccountId: "h-b", localAccountId: "user-b", tenantId: "t1", username: "userb" },
    }));
    await page.goto(`http://127.0.0.1:${stub.port}/?session=${SID_A}`);
    await expect(page.getByTestId("composer-input")).toBeVisible();
    await page.waitForTimeout(1000);
    expect(portal.sends).toHaveLength(0);
    await expect(outboxStrip(page)).toHaveCount(0);
});
