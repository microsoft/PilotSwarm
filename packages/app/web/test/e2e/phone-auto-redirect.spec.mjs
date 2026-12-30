import { test, expect } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { startStubServer } from "./stub-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENTRA_PATH = path.resolve(__dirname, "../../src/auth/providers/entra.js");
const API_INDEX_PATH = path.resolve(__dirname, "../../../../sdk/api/index.js");

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const CLIENT_ID = "portal-e2e";
const LAST_ACCOUNT_KEY = `pilotswarm.portal.lastAccount:${CLIENT_ID}`;
const REDIRECT_MARK_KEY = `pilotswarm.portal.autoRedirect:${CLIENT_ID}`;
const TARGET_SESSION_ID = "11111112-2222-3333-4444-555555555552";

// Bundle the REAL entra.js with a browser stand-in for @azure/msal-browser so
// the real built portal page (App.jsx, use-portal-auth.js, deep-link.js) runs
// unmodified against a controlled Entra stand-in.
async function buildEntraWithMsalStandIn() {
    const msalStandIn = `
        export const BrowserAuthErrorCodes = {
            noNetworkConnectivity: "no_network_connectivity",
            postRequestFailed: "post_request_failed",
            getRequestFailed: "get_request_failed",
            monitorWindowTimeout: "monitor_window_timeout",
            timedOut: "timed_out",
        };
        export class InteractionRequiredAuthError extends Error {
            constructor(errorCode = "interaction_required") {
                super(errorCode);
                this.errorCode = errorCode;
            }
        }
        export const UrlString = {
            hashContainsKnownProperties(hash) {
                return /(?:^|[#&])(?:code|error|id_token|access_token|state)=/.test(String(hash || ""));
            },
        };
        export class PublicClientApplication {
            constructor(cfg) {
                return window.__msalStandIn(cfg, { InteractionRequiredAuthError, BrowserAuthErrorCodes });
            }
        }
    `;
    const result = await esbuild.build({
        entryPoints: [ENTRA_PATH],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
            name: "msal-stand-in",
            setup(build) {
                build.onResolve({ filter: /^@azure\/msal-browser$/ }, () => ({
                    path: "@azure/msal-browser",
                    namespace: "msal-stand-in",
                }));
                build.onLoad({ filter: /.*/, namespace: "msal-stand-in" }, () => ({
                    contents: msalStandIn,
                    loader: "js",
                }));
                build.onResolve({ filter: /^pilotswarm-sdk\/api$/ }, () => ({
                    path: API_INDEX_PATH,
                }));
            },
        }],
    });
    return result.outputFiles[0].text;
}

let stub;
let entraBundle;

test.beforeAll(async () => {
    stub = await startStubServer(0, { sessionCount: 3 });
    entraBundle = await buildEntraWithMsalStandIn();
});

test.afterAll(async () => {
    await new Promise(resolve => stub.server.close(resolve));
});

test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    userAgent: IPHONE_UA,
});

async function attachPortalRoutes(page) {
    await page.route("**/assets/entra-*.js", route => route.fulfill({
        status: 200,
        contentType: "text/javascript; charset=utf-8",
        body: entraBundle,
    }));
    await page.route("**/api/portal-config", route => route.fulfill({
        json: {
            ok: true,
            portal: { branding: { title: "PilotSwarm", pageTitle: "PilotSwarm" } },
            auth: {
                enabled: true,
                provider: "entra",
                client: {
                    clientId: CLIENT_ID,
                    authority: "https://login.microsoftonline.com/common",
                    redirectUri: `http://127.0.0.1:${stub.port}/`,
                },
            },
        },
    }));
    await page.route("**/api/auth/me", route => route.fulfill({
        json: {
            ok: true,
            principal: { provider: "entra", subject: "local-a", displayName: "Alice", email: "alice@example.com" },
            authorization: { allowed: true, role: "user" },
        },
    }));
}

test("phone page load auto-redirects once with loginHint and reopens the linked session on return", async ({ page }) => {
    const errors = [];
    const requestedSessions = [];
    page.on("pageerror", err => errors.push(err.message));
    page.on("request", req => {
        const m = req.url().match(/\/sessions\/([^/?]+)/);
        if (m) requestedSessions.push(m[1]);
    });
    await attachPortalRoutes(page);

    await page.addInitScript(({ lastAccountKey, baseUrl }) => {
        if (!localStorage.getItem("__seeded")) {
            localStorage.setItem("__seeded", "1");
            localStorage.setItem(lastAccountKey, "alice@example.com");
            sessionStorage.setItem("__redirectCount", "0");
            sessionStorage.setItem("__redirectLog", "[]");
        }
        window.__msalStandIn = (_cfg, { InteractionRequiredAuthError }) => ({
            async initialize() {},
            async handleRedirectPromise() {
                if (sessionStorage.getItem("__returning") === "1") {
                    sessionStorage.removeItem("__returning");
                    sessionStorage.setItem("__signedIn", "1");
                    return {
                        account: { homeAccountId: "home-a", localAccountId: "local-a", tenantId: "tenant", username: "alice@example.com" },
                        accessToken: "fresh-redirect-token",
                    };
                }
                return null;
            },
            getAllAccounts() {
                return [{ homeAccountId: "home-a", localAccountId: "local-a", tenantId: "tenant", username: "alice@example.com" }];
            },
            setActiveAccount() {},
            async acquireTokenSilent() {
                if (sessionStorage.getItem("__signedIn") === "1") {
                    return {
                        account: { homeAccountId: "home-a", localAccountId: "local-a", tenantId: "tenant", username: "alice@example.com" },
                        accessToken: "fresh-redirect-token",
                    };
                }
                throw new InteractionRequiredAuthError("invalid_grant");
            },
            async ssoSilent() { throw new InteractionRequiredAuthError("login_required"); },
            async loginRedirect(request) {
                const count = Number(sessionStorage.getItem("__redirectCount") || "0") + 1;
                sessionStorage.setItem("__redirectCount", String(count));
                const log = JSON.parse(sessionStorage.getItem("__redirectLog") || "[]");
                log.push(request);
                sessionStorage.setItem("__redirectLog", JSON.stringify(log));
                sessionStorage.setItem("__returning", "1");
                // Simulate Entra returning to the bare redirectUri (query string stripped).
                window.location.assign(`${baseUrl}/`);
            },
        });
    }, { lastAccountKey: LAST_ACCOUNT_KEY, baseUrl: `http://127.0.0.1:${stub.port}` });

    await page.goto(`http://127.0.0.1:${stub.port}/?session=${TARGET_SESSION_ID}`);

    // Wait for the portal to return to the bare URI, sign in, and open Session 2.
    await expect(page).toHaveURL(`http://127.0.0.1:${stub.port}/`);
    await expect(page.getByText("Session 2").first()).toBeVisible({ timeout: 10_000 });

    const state = await page.evaluate(({ lastAccountKey, redirectMarkKey }) => ({
        redirectCount: Number(sessionStorage.getItem("__redirectCount") || "0"),
        redirectLog: JSON.parse(sessionStorage.getItem("__redirectLog") || "[]"),
        mark: sessionStorage.getItem(redirectMarkKey),
        lastAccount: localStorage.getItem(lastAccountKey),
    }), { lastAccountKey: LAST_ACCOUNT_KEY, redirectMarkKey: REDIRECT_MARK_KEY });

    expect(state.redirectCount).toBe(1);
    expect(state.redirectLog[0].loginHint).toBe("alice@example.com");
    expect(state.mark).toBeNull();
    expect(state.lastAccount).toBe("alice@example.com");
    expect(requestedSessions).toContain(TARGET_SESSION_ID);
    expect(errors).toEqual([]);
});

test("phone page load returning empty from redirect shows Sign In and starts no second redirect", async ({ page }) => {
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await attachPortalRoutes(page);

    await page.addInitScript(({ lastAccountKey, baseUrl }) => {
        if (!localStorage.getItem("__seeded_empty")) {
            localStorage.setItem("__seeded_empty", "1");
            localStorage.setItem(lastAccountKey, "alice@example.com");
            sessionStorage.setItem("__redirectCount", "0");
        }
        window.__msalStandIn = (_cfg, { InteractionRequiredAuthError }) => ({
            async initialize() {},
            async handleRedirectPromise() { return null; },
            getAllAccounts() {
                return [{ homeAccountId: "home-a", localAccountId: "local-a", tenantId: "tenant", username: "alice@example.com" }];
            },
            async acquireTokenSilent() { throw new InteractionRequiredAuthError("invalid_grant"); },
            async ssoSilent() { throw new InteractionRequiredAuthError("login_required"); },
            async loginRedirect() {
                const count = Number(sessionStorage.getItem("__redirectCount") || "0") + 1;
                sessionStorage.setItem("__redirectCount", String(count));
                window.location.assign(`${baseUrl}/`);
            },
        });
    }, { lastAccountKey: LAST_ACCOUNT_KEY, baseUrl: `http://127.0.0.1:${stub.port}` });

    await page.goto(`http://127.0.0.1:${stub.port}/`);

    // Must land on the Sign In screen after exactly one redirect and clear the loop-guard mark.
    await expect(page.getByRole("button", { name: "Sign In" })).toBeVisible({ timeout: 10_000 });

    const state = await page.evaluate(({ redirectMarkKey }) => ({
        redirectCount: Number(sessionStorage.getItem("__redirectCount") || "0"),
        mark: sessionStorage.getItem(redirectMarkKey),
    }), { redirectMarkKey: REDIRECT_MARK_KEY });

    expect(state.redirectCount).toBe(1);
    expect(state.mark).toBeNull();
    expect(errors).toEqual([]);
});
