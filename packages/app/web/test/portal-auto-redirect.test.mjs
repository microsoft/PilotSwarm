import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { InteractionRequiredAuthError } from "@azure/msal-browser";
import { BrowserPortalTransport } from "../src/browser-transport.js";
import { usePortalAuth } from "../src/auth/use-portal-auth.js";
import { DEEP_LINK_SESSION_STORAGE_KEY, parseStashedDeepLinkTarget } from "../src/lib/deep-link.js";

// Replace only @azure/msal-browser; keep real entra.js, use-portal-auth.js, deep-link.js, and transport.
export { InteractionRequiredAuthError };
export { BrowserAuthErrorCodes, UrlString } from "@azure/msal-browser";
let msal;
export class PublicClientApplication {
    constructor() { return msal; }
}

let createEntraBrowserAuthProvider;
test.before(async () => {
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "@azure/msal-browser") return { url: import.meta.url, shortCircuit: true };
            return next(specifier, context);
        },
    });
    ({ createEntraBrowserAuthProvider } = await import("../src/auth/providers/entra.js"));
    hooks.deregister();
});

const CLIENT_ID = "portal";
const LAST_ACCOUNT_KEY = `pilotswarm.portal.lastAccount:${CLIENT_ID}`;
const REDIRECT_MARK_KEY = `pilotswarm.portal.autoRedirect:${CLIENT_ID}`;

const UA_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const UA_MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const UA_DESKTOP_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA_DESKTOP_EDGE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

const config = { enabled: true, provider: "entra", client: { clientId: CLIENT_ID } };
const alice = { homeAccountId: "home-a", localAccountId: "local-a", tenantId: "tenant", username: "alice@example.com" };
const bob = { homeAccountId: "home-b", localAccountId: "local-b", tenantId: "tenant", username: "bob@example.com" };
const grantFor = (acct, accessToken = "valid-token") => ({ account: acct, accessToken });
const admissionFor = (acct) => ({ principal: { subject: acct.localAccountId }, authorization: { allowed: true, role: "user" } });
const expiredRefresh = async () => { throw new InteractionRequiredAuthError("invalid_grant"); };
const loginRequired = async () => { throw new InteractionRequiredAuthError("login_required"); };
const rejectWith = (errorCode) => async () => { throw Object.assign(new Error("private detail"), { errorCode }); };

function makeStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        map,
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: (key) => { map.delete(key); },
    };
}

test.after(() => {
    delete globalThis.window;
    delete globalThis.localStorage;
    delete globalThis.sessionStorage;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

function setupBrowser(t, {
    userAgent = UA_IPHONE,
    onLine = true,
    search = "",
    hash = "",
    framed = false,
    localStorage = makeStorage(),
    sessionStorage = makeStorage(),
    msalOverrides = {},
    admittedAccount = alice,
} = {}) {
    const channels = new Set();
    class Channel {
        constructor(name) { this.name = name; channels.add(this); }
        postMessage(data) {
            for (const peer of channels) {
                if (peer !== this && peer.name === this.name) peer.onmessage({ data });
            }
        }
        close() { channels.delete(this); }
    }
    const redirects = [];
    const popups = [];
    const logouts = [];
    globalThis.window = {
        HTMLIFrameElement: class {},
        location: { origin: "https://portal.example.com", search, hash },
        navigator: { userAgent, onLine },
        BroadcastChannel: Channel,
        localStorage,
        sessionStorage,
    };
    window.parent = framed ? {} : window;
    window.top = framed ? {} : window;
    globalThis.localStorage = localStorage;
    globalThis.sessionStorage = sessionStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    msal = {
        initialize: async () => {},
        handleRedirectPromise: async () => null,
        getAllAccounts: () => [alice],
        acquireTokenSilent: expiredRefresh,
        ssoSilent: loginRequired,
        loginRedirect: async (req) => { redirects.push(req); },
        loginPopup: async (req) => { popups.push(req); return grantFor(admittedAccount); },
        logoutRedirect: async (req) => { logouts.push(req); },
        logoutPopup: async (req) => { logouts.push(req); },
        ...msalOverrides,
    };
    t.mock.method(console, "warn", () => {});
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(admissionFor(admittedAccount)));
    return { redirects, popups, logouts, fetch, localStorage, sessionStorage };
}

async function mount(t, authConfig = config) {
    const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: { addEventListener() {} }, addEventListener() {} });
    const tab = {};
    function Probe() {
        tab.auth = usePortalAuth(authConfig);
        tab.transport = React.useMemo(() => new BrowserPortalTransport({
            getAccessToken: tab.auth.getAccessToken,
            onUnauthorized: tab.auth.handleUnauthorized,
            onForbidden: tab.auth.handleForbidden,
        }), [tab.auth.getAccessToken, tab.auth.handleUnauthorized, tab.auth.handleForbidden]);
        return null;
    }
    await act(async () => root.render(React.createElement(Probe)));
    tab.unmount = async () => {
        await act(() => root.unmount());
        tab.unmount = () => {};
    };
    t.after(() => tab.unmount());
    return tab;
}

// Positive control paired with every negative guard test so no guard test passes vacuously.
async function assertEligibleControlRedirects(t, overrides = {}) {
    const env = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        ...overrides,
    });
    const control = await mount(t);
    assert.equal(env.redirects.length, 1, "eligible control load must redirect");
    await control.unmount();
}

test("expired refresh token on a phone starts exactly one redirect at page load with no tap", async (t) => {
    const { redirects, sessionStorage } = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
    });
    const tab = await mount(t);
    assert.equal(redirects.length, 1);
    assert.deepEqual(redirects[0], { scopes: ["portal/.default"], loginHint: alice.username });
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), "1");
    assert.equal(tab.auth.signedIn, false);
});

test("empty MSAL cache with a remembered name starts one redirect on login_required, not on inconclusive server errors", async (t) => {
    // Eligible control: definite login_required redirects once.
    const positive = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        msalOverrides: { getAllAccounts: () => [], ssoSilent: loginRequired },
    });
    const control = await mount(t);
    assert.equal(positive.redirects.length, 1);
    assert.deepEqual(positive.redirects[0], { scopes: ["portal/.default"], loginHint: alice.username });
    await control.unmount();

    // Inconclusive failures must not trigger an automatic redirect.
    for (const errorCode of ["server_error", "temporarily_unavailable"]) {
        const negative = setupBrowser(t, {
            localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
            msalOverrides: { getAllAccounts: () => [], ssoSilent: rejectWith(errorCode) },
        });
        const tab = await mount(t);
        assert.equal(negative.redirects.length, 0, `${errorCode} must not auto-redirect`);
        assert.equal(tab.auth.signedIn, false);
        await tab.unmount();
    }
});

test("shared storage across page loads: an empty return stops after one redirect, clears mark, and skips quiet renewal", async (t) => {
    const localStorage = makeStorage({ [LAST_ACCOUNT_KEY]: alice.username });
    const sessionStorage = makeStorage();
    const redirects = [];

    // Page load 1: expired refresh token triggers automatic redirect and writes mark.
    setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: { loginRedirect: async (req) => { redirects.push(req); } },
    });
    const load1 = await mount(t);
    assert.equal(redirects.length, 1);
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), "1");
    await load1.unmount();

    // Page load 2: returns empty even when MSAL has a usable cached grant -> shows Sign in, skips renewal, clears mark.
    let quietCalls = 0;
    setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: {
            handleRedirectPromise: async () => null,
            acquireTokenSilent: async () => { quietCalls++; return grantFor(alice); },
            ssoSilent: async () => { quietCalls++; return grantFor(alice); },
            loginRedirect: async (req) => { redirects.push(req); },
        },
    });
    const load2 = await mount(t);
    assert.equal(redirects.length, 1);
    assert.equal(quietCalls, 0);
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), null);
    assert.equal(load2.auth.loading, false);
    assert.equal(load2.auth.signedIn, false);
    await load2.unmount();
});

test("shared storage across page loads: mark is consumed even when renewal after a redirect fails", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const localStorage = makeStorage({ [LAST_ACCOUNT_KEY]: alice.username });
    const sessionStorage = makeStorage({ [REDIRECT_MARK_KEY]: "1" });

    // Return has an account without a token and subsequent acquireToken fails with network error.
    const failedReturn = setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: {
            handleRedirectPromise: async () => ({ account: alice, accessToken: "" }),
            acquireTokenSilent: rejectWith("no_network_connectivity"),
            ssoSilent: rejectWith("monitor_window_timeout"),
        },
    });
    const load1 = await mount(t);
    assert.equal(failedReturn.redirects.length, 0);
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), null, "mark must be removed even when renewal rejects");
    await load1.unmount();

    // Next fresh eligible load is not suppressed by a leftover mark.
    const nextLoad = setupBrowser(t, { localStorage, sessionStorage });
    const load2 = await mount(t);
    assert.equal(nextLoad.redirects.length, 1);
    await load2.unmount();
});

test("shared storage across page loads: successful return clears mark so the next morning can redirect once again", async (t) => {
    const localStorage = makeStorage({ [LAST_ACCOUNT_KEY]: alice.username });
    const sessionStorage = makeStorage();
    const redirects = [];

    setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: { loginRedirect: async (req) => { redirects.push(req); } },
    });
    const load1 = await mount(t);
    assert.equal(redirects.length, 1);
    await load1.unmount();

    setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: {
            handleRedirectPromise: async () => grantFor(alice, "fresh-token"),
            loginRedirect: async (req) => { redirects.push(req); },
        },
    });
    const load2 = await mount(t);
    assert.equal(load2.auth.signedIn, true);
    assert.equal(redirects.length, 1);
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), null);
    assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), alice.username);
    await load2.unmount();

    setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: { loginRedirect: async (req) => { redirects.push(req); } },
    });
    const load3 = await mount(t);
    assert.equal(redirects.length, 2);
    await load3.unmount();

    setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: { loginRedirect: async (req) => { redirects.push(req); } },
    });
    const load4 = await mount(t);
    assert.equal(redirects.length, 2);
    assert.equal(load4.auth.signedIn, false);
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), null);
    await load4.unmount();
});

test("return with an error in query or hash never redirects or runs quiet renewal, even without the mark", async (t) => {
    await assertEligibleControlRedirects(t);

    for (const loc of [{ search: "?error=access_denied&error_description=cancelled" }, { hash: "#error=login_required&state=abc" }]) {
        let quietCalls = 0;
        const { redirects } = setupBrowser(t, {
            ...loc,
            localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
            sessionStorage: makeStorage(),
            msalOverrides: {
                acquireTokenSilent: async () => { quietCalls++; return grantFor(alice); },
                ssoSilent: async () => { quietCalls++; return grantFor(alice); },
            },
        });
        const tab = await mount(t);
        assert.equal(redirects.length, 0);
        assert.equal(quietCalls, 0);
        assert.equal(tab.auth.loading, false);
        assert.equal(tab.auth.signedIn, false);
        await tab.unmount();
    }
});

test("handleRedirectPromise throwing clears the mark and shows the sign-in screen without redirecting", async (t) => {
    const sessionStorage = makeStorage({ [REDIRECT_MARK_KEY]: "1" });
    const { redirects } = setupBrowser(t, {
        hash: "#error=interaction_required",
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        sessionStorage,
        msalOverrides: {
            handleRedirectPromise: async () => { throw new InteractionRequiredAuthError("interaction_required"); },
        },
    });
    const tab = await mount(t);
    assert.equal(redirects.length, 0);
    assert.equal(sessionStorage.getItem(REDIRECT_MARK_KEY), null);
    assert.equal(tab.auth.signedIn, false);
    assert.match(tab.auth.error, /try again/i);
});

test("unwritable sessionStorage mark blocks automatic redirect (paired with writable control)", async (t) => {
    await assertEligibleControlRedirects(t);

    const throwingStorage = {
        getItem: () => null,
        setItem: () => { throw new Error("QuotaExceededError"); },
        removeItem: () => {},
    };
    const { redirects: r1 } = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        sessionStorage: throwingStorage,
    });
    const tab1 = await mount(t);
    assert.equal(r1.length, 0);
    assert.equal(tab1.auth.signedIn, false);
    await tab1.unmount();

    const noopStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    const { redirects: r2 } = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        sessionStorage: noopStorage,
    });
    const tab2 = await mount(t);
    assert.equal(r2.length, 0);
    assert.equal(tab2.auth.signedIn, false);
    await tab2.unmount();
});

test("no automatic redirect inside a frame (paired with top-level control)", async (t) => {
    await assertEligibleControlRedirects(t, { framed: false });

    const { redirects } = setupBrowser(t, {
        framed: true,
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
    });
    const tab = await mount(t);
    assert.equal(redirects.length, 0);
    assert.equal(tab.auth.signedIn, false);
});

test("no automatic redirect while the network is down or after a timeout (paired with online control)", async (t) => {
    await assertEligibleControlRedirects(t, { onLine: true });

    // 1. Offline flag
    const offline = setupBrowser(t, {
        onLine: false,
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
    });
    const tab1 = await mount(t);
    assert.equal(offline.redirects.length, 0);
    assert.equal(tab1.auth.signedIn, false);
    await tab1.unmount();

    // 2. Network failure from MSAL (SIGN_IN_NETWORK)
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const netFail = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        msalOverrides: {
            acquireTokenSilent: rejectWith("no_network_connectivity"),
            ssoSilent: rejectWith("monitor_window_timeout"),
        },
    });
    const tab2 = await mount(t);
    assert.equal(netFail.redirects.length, 0);
    assert.equal(tab2.auth.signedIn, false);
    await tab2.unmount();

    // 3. Hidden iframe timeout alone (monitor_window_timeout)
    const iframeTimeout = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        msalOverrides: {
            acquireTokenSilent: expiredRefresh,
            ssoSilent: rejectWith("monitor_window_timeout"),
        },
    });
    const tab3 = await mount(t);
    assert.equal(iframeTimeout.redirects.length, 0);
    assert.equal(tab3.auth.signedIn, false);
    await tab3.unmount();

    // 4. 30-second renewal deadline timeout
    const pending = Promise.withResolvers();
    const hardTimeout = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        msalOverrides: { acquireTokenSilent: () => pending.promise },
    });
    const provider = createEntraBrowserAuthProvider();
    const initPromise = provider.initialize(config);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(30_000);
    await assert.rejects(initPromise, { code: "SIGN_IN_TIMEOUT" });
    assert.equal(hardTimeout.redirects.length, 0);
    provider.dispose();
});

for (const bobRenewable of [false, true]) {
    test(`after Sign out with two cached accounts (Bob ${bobRenewable ? "renewable" : "expired"}), signOut clears remaining accounts and next load stays signed out`, async (t) => {
        const localStorage = makeStorage();
        const sessionStorage = makeStorage();
        let seenDuringLogout = "unchanged";
        const cleared = [];
        let accounts = [alice, bob];

        setupBrowser(t, {
            localStorage,
            sessionStorage,
            admittedAccount: alice,
            msalOverrides: {
                getAllAccounts: () => accounts,
                acquireTokenSilent: async () => grantFor(alice),
                clearCache: async ({ account: target }) => {
                    cleared.push(target?.username);
                    accounts = accounts.filter(item => item.homeAccountId !== target?.homeAccountId);
                },
                logoutRedirect: async ({ account: target }) => {
                    seenDuringLogout = localStorage.getItem(LAST_ACCOUNT_KEY);
                    assert.equal(target?.homeAccountId, alice.homeAccountId);
                    accounts = accounts.filter(item => item.homeAccountId !== target?.homeAccountId);
                },
            },
        });
        const tab = await mount(t);
        assert.equal(tab.auth.signedIn, true);
        assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), alice.username);

        await act(async () => tab.auth.signOut());
        assert.equal(seenDuringLogout, null, "Sign out deletes the remembered name before calling logoutRedirect");
        assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), null);
        assert.deepEqual(cleared, [bob.username], "other cached accounts are cleared while Alice stays for logoutRedirect");
        assert.deepEqual(accounts, []);
        await tab.unmount();

        const { redirects } = setupBrowser(t, {
            localStorage,
            sessionStorage,
            admittedAccount: bob,
            msalOverrides: {
                getAllAccounts: () => accounts,
                acquireTokenSilent: bobRenewable ? async () => grantFor(bob) : expiredRefresh,
            },
        });
        const afterOut = await mount(t);
        assert.equal(redirects.length, 0);
        assert.equal(afterOut.auth.signedIn, false);
        assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), null);
    });
}

test("open workspace never redirects when token renewal fails; the Sign in again bar path stays intact", async (t) => {
    await assertEligibleControlRedirects(t);

    const { redirects } = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        msalOverrides: { acquireTokenSilent: async () => grantFor(alice) },
    });
    const tab = await mount(t);
    assert.equal(tab.auth.signedIn, true);
    assert.equal(redirects.length, 0);

    msal.acquireTokenSilent = expiredRefresh;
    msal.ssoSilent = loginRequired;
    await act(async () => {
        await assert.rejects(tab.transport.api.getBootstrap(), { status: 401 });
    });
    assert.equal(redirects.length, 0);
    assert.equal(tab.auth.signedIn, true);
    assert.equal(tab.auth.needsSignIn, true);
});

test("a session link is stashed before automatic redirect, and a failed deep-link write cancels redirect and clears mark", async (t) => {
    // 1. Storage accepts mark but rejects the larger deep-link target -> cancels redirect and removes mark.
    const partialMap = new Map();
    const partialSessionStorage = {
        getItem: (key) => (partialMap.has(key) ? partialMap.get(key) : null),
        setItem: (key, value) => {
            if (key === DEEP_LINK_SESSION_STORAGE_KEY) throw new Error("QuotaExceededError");
            partialMap.set(key, String(value));
        },
        removeItem: (key) => { partialMap.delete(key); },
    };
    const failedStash = setupBrowser(t, {
        search: "?session=sess-42&view=canvas&slot=2",
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        sessionStorage: partialSessionStorage,
    });
    const blocked = await mount(t);
    assert.equal(failedStash.redirects.length, 0);
    assert.equal(partialSessionStorage.getItem(REDIRECT_MARK_KEY), null);
    assert.equal(blocked.auth.signedIn, false);
    await blocked.unmount();

    // 2. Writable storage stashes target and redirects; target survives return to bare redirect URI.
    const localStorage = makeStorage({ [LAST_ACCOUNT_KEY]: alice.username });
    const sessionStorage = makeStorage();
    const { redirects } = setupBrowser(t, {
        search: "?session=sess-42&view=canvas&slot=2&show_chrome=false",
        localStorage,
        sessionStorage,
    });
    const load1 = await mount(t);
    assert.equal(redirects.length, 1);
    const stashed = parseStashedDeepLinkTarget(sessionStorage.getItem(DEEP_LINK_SESSION_STORAGE_KEY));
    assert.deepEqual(stashed, {
        sessionId: "sess-42",
        artifact: null,
        canvas: true,
        fullscreen: false,
        max: false,
        slot: 2,
        hideChrome: true,
    });
    await load1.unmount();

    setupBrowser(t, {
        search: "",
        localStorage,
        sessionStorage,
        msalOverrides: { handleRedirectPromise: async () => grantFor(alice, "returned-token") },
    });
    const load2 = await mount(t);
    assert.equal(load2.auth.signedIn, true);
    assert.equal(parseStashedDeepLinkTarget(sessionStorage.getItem(DEEP_LINK_SESSION_STORAGE_KEY)).sessionId, "sess-42");
});

test("example 2: after network failure, login_required from ssoSilent retries the refresh token once inside the same deadline", async (t) => {
    const { fetch } = setupBrowser(t, {
        msalOverrides: { acquireTokenSilent: async () => grantFor(alice) },
    });
    const tab = await mount(t);
    assert.equal(tab.auth.signedIn, true);

    const steps = [];
    let networkRecovered = false;
    msal.acquireTokenSilent = async (req) => {
        steps.push(req.forceRefresh ? "forceRefresh" : "silent");
        if (!networkRecovered) throw Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" });
        return grantFor(alice, "recovered-refresh-token");
    };
    msal.ssoSilent = async () => {
        steps.push("ssoSilent");
        networkRecovered = true;
        throw new InteractionRequiredAuthError("login_required");
    };

    await act(async () => { await tab.transport.api.getBootstrap(); });
    assert.deepEqual(steps, ["silent", "forceRefresh", "ssoSilent", "forceRefresh"]);
    assert.equal(tab.auth.needsSignIn, false);
    assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.authorization, "Bearer recovered-refresh-token");
});

test("example 2: an intervening interaction error during forceRefresh still runs one final refresh retry after an earlier network error", async (t) => {
    const { fetch } = setupBrowser(t, {
        msalOverrides: { acquireTokenSilent: async () => grantFor(alice) },
    });
    const tab = await mount(t);
    const steps = [];
    let calls = 0;
    msal.acquireTokenSilent = async (req) => {
        steps.push(req.forceRefresh ? "forceRefresh" : "silent");
        calls++;
        if (calls === 1) throw Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" });
        if (calls === 2) throw new InteractionRequiredAuthError("interaction_required");
        return grantFor(alice, "mixed-recovered-token");
    };
    msal.ssoSilent = async () => {
        steps.push("ssoSilent");
        throw new InteractionRequiredAuthError("login_required");
    };

    await act(async () => { await tab.transport.api.getBootstrap(); });
    assert.deepEqual(steps, ["silent", "forceRefresh", "ssoSilent", "forceRefresh"]);
    assert.equal(tab.auth.needsSignIn, false);
    assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.authorization, "Bearer mixed-recovered-token");
});

test("example 2: if the refresh token retry hangs past the shared deadline, open workspace still shows the Sign in again bar and page load does not redirect", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    // 1. Open workspace: stalled retryRefresh expires against the original 30s deadline -> 401 and Sign in again bar.
    setupBrowser(t, { msalOverrides: { acquireTokenSilent: async () => grantFor(alice) } });
    const tab = await mount(t);
    const steps = [];
    let calls = 0;
    const hungRetry = Promise.withResolvers();
    msal.acquireTokenSilent = async (req) => {
        steps.push(req.forceRefresh ? "forceRefresh" : "silent");
        calls++;
        if (calls <= 2) throw Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" });
        return hungRetry.promise;
    };
    msal.ssoSilent = async () => {
        steps.push("ssoSilent");
        throw new InteractionRequiredAuthError("login_required");
    };

    // Advance 20s before retryRefresh hangs to prove it shares the original deadline,
    // not a fresh timer, and resolves to 401 before ApiClient's 30s 408 timeout.
    const firstStep = Promise.withResolvers();
    msal.acquireTokenSilent = async (req) => {
        steps.push(req.forceRefresh ? "forceRefresh" : "silent");
        calls++;
        if (calls === 1) return firstStep.promise;
        if (calls === 2) throw Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" });
        return hungRetry.promise;
    };
    let bootstrapPromise;
    await act(async () => {
        bootstrapPromise = tab.transport.api.getBootstrap();
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(20_000);
        firstStep.reject(Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" }));
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(9_500);
        await assert.rejects(bootstrapPromise, { status: 401 });
    });
    assert.deepEqual(steps, ["silent", "forceRefresh", "ssoSilent", "forceRefresh"]);
    assert.equal(tab.auth.needsSignIn, true);
    await tab.unmount();

    // 2. Page load: stalled retryRefresh expires against the 30s deadline -> returns null with zero auto-redirects.
    let pageCalls = 0;
    const hungPageRetry = Promise.withResolvers();
    const pageEnv = setupBrowser(t, {
        localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        msalOverrides: {
            acquireTokenSilent: async () => {
                pageCalls++;
                if (pageCalls <= 2) throw Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" });
                return hungPageRetry.promise;
            },
            ssoSilent: loginRequired,
        },
    });
    const provider = createEntraBrowserAuthProvider();
    const initPromise = provider.initialize(config);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(30_000);
    const result = await initPromise;
    assert.equal(result.accessToken, null);
    assert.equal(result.redirected, undefined);
    assert.equal(pageEnv.redirects.length, 0);
    provider.dispose();
});

test("all browsers share one 29,500 ms renewal deadline: succeeds before 29,500 ms and times out at 29,500 ms", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { fetch } = setupBrowser(t, {
        userAgent: UA_DESKTOP_CHROME,
        msalOverrides: { acquireTokenSilent: async () => grantFor(alice) },
    });
    const tab = await mount(t);
    const slowGrant = Promise.withResolvers();
    msal.acquireTokenSilent = () => slowGrant.promise;
    await act(async () => {
        const req = tab.transport.api.getBootstrap();
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(29_400);
        slowGrant.resolve(grantFor(alice, "within-29500"));
        await req;
    });
    assert.equal(tab.auth.needsSignIn, false);
    assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.authorization, "Bearer within-29500");

    const hung = Promise.withResolvers();
    msal.acquireTokenSilent = () => hung.promise;
    await act(async () => {
        const req = tab.transport.api.getBootstrap();
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(29_500);
        await assert.rejects(req, { code: "SIGN_IN_TIMEOUT" });
    });
});

test("page-load retryRefresh redirects only when retryRefresh ends in InteractionRequiredAuthError, not on network or inconclusive errors", async (t) => {
    const cases = [
        { name: "InteractionRequiredAuthError", err: () => new InteractionRequiredAuthError("invalid_grant"), expectRedirect: 1 },
        { name: "no_network_connectivity", err: () => Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" }), expectRedirect: 0 },
        { name: "server_error", err: () => Object.assign(new Error("srv"), { errorCode: "server_error" }), expectRedirect: 0 },
    ];
    for (const c of cases) {
        let calls = 0;
        const env = setupBrowser(t, {
            localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
            msalOverrides: {
                acquireTokenSilent: async () => {
                    calls++;
                    if (calls <= 2) throw Object.assign(new Error("offline"), { errorCode: "no_network_connectivity" });
                    throw c.err();
                },
                ssoSilent: loginRequired,
            },
        });
        const tab = await mount(t);
        assert.equal(calls, 3, `${c.name}: must run silent, forceRefresh, and retryRefresh`);
        assert.equal(env.redirects.length, c.expectRedirect, `${c.name}: unexpected redirect count`);
        assert.equal(tab.auth.signedIn, false);
        await tab.unmount();
    }
});

test("desktop Chrome and Edge never auto-redirect, keep popup sign-in, and preserve getAllAccounts()[0] selection", async (t) => {
    await assertEligibleControlRedirects(t, { userAgent: UA_IPHONE });

    for (const userAgent of [UA_DESKTOP_CHROME, UA_DESKTOP_EDGE]) {
        const { redirects, popups } = setupBrowser(t, {
            userAgent,
            localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: alice.username }),
        });
        const tab = await mount(t);
        assert.equal(redirects.length, 0);
        assert.equal(tab.auth.signedIn, false);
        await act(async () => tab.auth.signIn());
        assert.equal(redirects.length, 0);
        assert.equal(popups.length, 1);
        assert.equal(tab.auth.signedIn, true);
        await tab.unmount();

        // Two-account desktop compatibility: [alice, bob], bob active & remembered, only alice renewable -> opens alice.
        const seenAccounts = [];
        const twoAcct = setupBrowser(t, {
            userAgent,
            admittedAccount: alice,
            localStorage: makeStorage({ [LAST_ACCOUNT_KEY]: bob.username }),
            msalOverrides: {
                getAllAccounts: () => [alice, bob],
                getActiveAccount: () => bob,
                acquireTokenSilent: async (req) => {
                    seenAccounts.push(req.account?.username);
                    if (req.account?.homeAccountId === alice.homeAccountId) return grantFor(alice);
                    return expiredRefresh();
                },
            },
        });
        const desktopTab = await mount(t);
        assert.equal(twoAcct.redirects.length, 0);
        assert.equal(desktopTab.auth.signedIn, true);
        assert.equal(desktopTab.auth.account.homeAccountId, alice.homeAccountId);
        assert.deepEqual(seenAccounts, [alice.username]);

        // Two-account desktop Sign out: logs out only Alice and does NOT clear Bob from MSAL cache.
        const clearedDesktop = [];
        let desktopAccounts = [alice, bob];
        msal.getAllAccounts = () => desktopAccounts;
        msal.clearCache = async ({ account: target }) => { clearedDesktop.push(target?.username); };
        msal.logoutPopup = async ({ account: target }) => {
            assert.equal(target?.homeAccountId, alice.homeAccountId);
            desktopAccounts = desktopAccounts.filter(item => item.homeAccountId !== target?.homeAccountId);
        };
        await act(async () => desktopTab.auth.signOut());
        assert.deepEqual(clearedDesktop, [], "desktop Chrome/Edge sign-out must not clear unrelated cached accounts");
        assert.deepEqual(desktopAccounts, [bob]);
        await desktopTab.unmount();
    }
});

test("Mac Safari (and iPad calling itself Mac) auto-redirects at page load only; click on Sign in stays a popup", async (t) => {
    const localStorage = makeStorage({ [LAST_ACCOUNT_KEY]: alice.username });
    const sessionStorage = makeStorage();
    const { redirects, popups } = setupBrowser(t, {
        userAgent: UA_MAC_SAFARI,
        localStorage,
        sessionStorage,
    });
    const load1 = await mount(t);
    assert.equal(redirects.length, 1);
    assert.equal(popups.length, 0);
    await load1.unmount();

    const second = setupBrowser(t, {
        userAgent: UA_MAC_SAFARI,
        localStorage,
        sessionStorage,
    });
    const load2 = await mount(t);
    assert.equal(second.redirects.length, 0);
    assert.equal(load2.auth.signedIn, false);
    await act(async () => load2.auth.signIn());
    assert.equal(second.popups.length, 1);
    assert.equal(second.redirects.length, 0);
    assert.equal(load2.auth.signedIn, true);
});

test("phone without a remembered name starts no redirect with empty MSAL cache or an expired MSAL account (paired with control)", async (t) => {
    await assertEligibleControlRedirects(t);

    // 1. Empty MSAL cache, no remembered name -> zero redirects.
    const empty = setupBrowser(t, {
        localStorage: makeStorage(),
        msalOverrides: { getAllAccounts: () => [] },
    });
    const tab1 = await mount(t);
    assert.equal(empty.redirects.length, 0);
    assert.equal(tab1.auth.signedIn, false);
    await tab1.unmount();

    // 2. Expired MSAL account present, no remembered name -> shows Sign in screen (zero redirects).
    const expiredOnly = setupBrowser(t, {
        localStorage: makeStorage(),
        msalOverrides: { getAllAccounts: () => [alice] },
    });
    const tab2 = await mount(t);
    assert.equal(expiredOnly.redirects.length, 0);
    assert.equal(tab2.auth.signedIn, false);
    await tab2.unmount();
});

test("quiet renewal without a remembered name writes the name only after server admission, enabling one automatic redirect on a later expired load", async (t) => {
    const localStorage = makeStorage();
    const sessionStorage = makeStorage();
    const admission = Promise.withResolvers();

    const env1 = setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: {
            getAllAccounts: () => [alice],
            acquireTokenSilent: async () => grantFor(alice, "quiet-token"),
        },
    });
    env1.fetch.mock.mockImplementationOnce(() => admission.promise);

    // Mount while /api/auth/me is still pending: name must NOT be stored before server admission.
    const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: { addEventListener() {} }, addEventListener() {} });
    const tab1 = {};
    function Probe() { tab1.auth = usePortalAuth(config); return null; }
    await act(async () => {
        root.render(React.createElement(Probe));
        await new Promise(resolve => setImmediate(resolve));
    });
    assert.equal(env1.fetch.mock.calls.length, 1);
    assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), null, "name stays absent until server admits");
    assert.equal(tab1.auth.signedIn, false);

    // Server admits the quiet renewal -> name is now written to localStorage.
    await act(async () => {
        admission.resolve(Response.json(admissionFor(alice)));
        await new Promise(resolve => setImmediate(resolve));
    });
    assert.equal(tab1.auth.signedIn, true);
    assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), alice.username);
    assert.equal(env1.redirects.length, 0);
    await act(() => root.unmount());

    // Later page load with the same storage and an expired sign-in -> redirects exactly once with the saved hint.
    const env2 = setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: { getAllAccounts: () => [alice] },
    });
    const tab2 = await mount(t);
    assert.equal(env2.redirects.length, 1);
    assert.deepEqual(env2.redirects[0], { scopes: ["portal/.default"], loginHint: alice.username });
    await tab2.unmount();
});

test("phone with two accounts remembers only the last server-admitted username per clientId, renews that account, and uses it as loginHint", async (t) => {
    const localStorage = makeStorage();
    const sessionStorage = makeStorage();

    // Admit bob (the second account in MSAL's list).
    setupBrowser(t, {
        localStorage,
        sessionStorage,
        admittedAccount: bob,
        msalOverrides: {
            getAllAccounts: () => [alice, bob],
            handleRedirectPromise: async () => grantFor(bob, "secret-access-token"),
        },
    });
    const load1 = await mount(t);
    assert.equal(load1.auth.signedIn, true);
    assert.equal(localStorage.getItem(LAST_ACCOUNT_KEY), bob.username);
    for (const [k, v] of localStorage.map.entries()) {
        assert.equal(k, LAST_ACCOUNT_KEY);
        assert.equal(v, bob.username);
        assert.doesNotMatch(v, /secret-access-token/);
    }
    await load1.unmount();

    // Next load: both accounts cached, refresh expired -> selects bob for acquireTokenSilent AND passes bob as loginHint.
    const renewalAccounts = [];
    const { redirects } = setupBrowser(t, {
        localStorage,
        sessionStorage,
        admittedAccount: bob,
        msalOverrides: {
            getAllAccounts: () => [alice, bob],
            acquireTokenSilent: async (req) => {
                renewalAccounts.push(req.account?.username);
                return expiredRefresh();
            },
        },
    });
    const load2 = await mount(t);
    assert.deepEqual(renewalAccounts, [bob.username]);
    assert.equal(redirects.length, 1);
    assert.equal(redirects[0].loginHint, bob.username);
    await load2.unmount();

    // A different clientId does not read portal's remembered username.
    const otherClient = setupBrowser(t, {
        localStorage,
        sessionStorage,
        msalOverrides: { getAllAccounts: () => [] },
    });
    const load3 = await mount(t, { enabled: true, provider: "entra", client: { clientId: "other-app" } });
    assert.equal(otherClient.redirects.length, 0);
    assert.equal(load3.auth.signedIn, false);
});
