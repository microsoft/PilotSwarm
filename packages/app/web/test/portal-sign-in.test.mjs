import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { InteractionRequiredAuthError } from "@azure/msal-browser";
import { PilotSwarmUiController } from "pilotswarm/ui-core";
import { PilotSwarmWebApp } from "pilotswarm/ui-react";
import { BrowserPortalTransport } from "../src/browser-transport.js";
import { usePortalAuth } from "../src/auth/use-portal-auth.js";

// Replace just the MSAL client. Keep the actual error class, provider, hook and transport.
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

const config = { enabled: true, provider: "entra", client: { clientId: "portal" } };
const account = { homeAccountId: "home", localAccountId: "local", tenantId: "tenant", username: "example" };
const grant = { account, accessToken: "valid" };
const context = { principal: { subject: "local" }, authorization: { allowed: true, role: "user" } };
const failed = async () => { throw Object.assign(new Error("private detail"), { errorCode: "expired", subError: "retry" }); };

test.after(() => {
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

function browser(t, overrides) {
    const channels = new Set();
    const messages = [];
    class Channel {
        constructor(name) { this.name = name; channels.add(this); }
        postMessage(data) {
            messages.push(data);
            for (const peer of channels) {
                if (peer !== this && peer.name === this.name) peer.onmessage({ data });
            }
        }
        close() { channels.delete(this); }
    }
    globalThis.window = {
        HTMLIFrameElement: class {},
        location: { origin: "https://portal.example.com" },
        navigator: { userAgent: "desktop" },
        BroadcastChannel: Channel,
    };
    window.parent = window;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    msal = {
        initialize: async () => {},
        handleRedirectPromise: async () => null,
        getAllAccounts: () => [account],
        acquireTokenSilent: async () => grant,
        ssoSilent: failed,
        loginPopup: assert.fail,
        logoutPopup: async () => {},
        ...overrides,
    };
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args));
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(context));
    return { channels, messages, fetch, warnings };
}

// React owns effects, memoization and unmount. The probe has no host DOM output.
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

test("a shared quiet renewal logs each failure once, then uses the account hint without a popup", async (t) => {
    const { fetch, warnings } = browser(t);
    const tab = await mount(t);
    const steps = [];
    msal.acquireTokenSilent = async (request) => {
        steps.push(request.forceRefresh ? "forceRefresh" : "silent");
        return failed();
    };
    msal.ssoSilent = async (request) => {
        steps.push("ssoSilent");
        assert.deepEqual(request.scopes, ["portal/.default"]);
        assert.equal(request.loginHint, account.username);
        return { ...grant, accessToken: "renewed" };
    };
    await Promise.all([tab.transport.api.getBootstrap(), tab.transport.api.downloadAgentPackageResponse("example")]);
    assert.deepEqual(steps, ["silent", "forceRefresh", "ssoSilent"]);
    assert.deepEqual(warnings, steps.slice(0, 2).map(step => ["Portal sign-in", { step, errorCode: "expired", subError: "retry" }]));
    assert.equal(tab.auth.signedIn, true);
    for (const call of fetch.mock.calls.slice(1)) assert.equal(call.arguments[1].headers.authorization, "Bearer renewed");
});

test("interaction required skips forced refresh; a rejected admission token instead starts with a forced refresh", async (t) => {
    const steps = [];
    const { fetch } = browser(t, {
        acquireTokenSilent: async (request) => {
            steps.push(request.forceRefresh ? "forceRefresh" : "silent");
            if (!request.forceRefresh) throw new InteractionRequiredAuthError("interaction_required");
            return { ...grant, accessToken: "new" };
        },
        ssoSilent: async () => { steps.push("ssoSilent"); return grant; },
    });
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }));
    const tab = await mount(t);
    assert.deepEqual(steps, ["silent", "ssoSilent", "forceRefresh"]);
    assert.equal(fetch.mock.calls.length, 2);
    assert.equal(new Headers(fetch.mock.calls[1].arguments[1].headers).get("authorization"), "Bearer new");
    assert.equal(tab.auth.signedIn, true);
    assert.equal(tab.auth.accessToken, "new");
});

test("a cached account without an accepted token never opens a new workspace", async (t) => {
    const { fetch } = browser(t, { acquireTokenSilent: failed });
    const empty = await mount(t);
    assert.equal(empty.auth.signedIn, false);
    assert.equal(fetch.mock.calls.length, 0);
    msal.acquireTokenSilent = async () => grant;
    fetch.mock.mockImplementation(async () => new Response(null, { status: 401 }));
    const rejected = await mount(t);
    assert.equal(rejected.auth.signedIn, false);
    assert.equal(fetch.mock.calls.length, 2);
    fetch.mock.mockImplementation(async () => Response.json({}));
    assert.equal((await mount(t)).auth.signedIn, false);
    fetch.mock.mockImplementation(async () => new Response(null, { status: 403 }));
    assert.equal((await mount(t)).auth.forbidden, true);
    assert.equal(fetch.mock.calls.length, 4);
});

test("empty-cache SSO needs no hint and does not run recursively inside its own frame", async (t) => {
    const requests = [];
    const { fetch } = browser(t, {
        getAllAccounts: () => [],
        ssoSilent: async (request) => { requests.push(request); return grant; },
    });
    const tab = await mount(t);
    assert.equal(tab.auth.signedIn, true);
    assert.equal(tab.auth.account.homeAccountId, account.homeAccountId);
    window.parent = {};
    window.location.hash = "#code=example&state=callback";
    await mount(t);
    assert.deepEqual(requests, [{ scopes: ["portal/.default"] }]);
    assert.equal(fetch.mock.calls.length, 1);
});

test("a click restores the mounted transport and a waiting tab rechecks the cache and server", async (t) => {
    let accounts = [];
    let clicks = 0;
    const { fetch, messages, channels } = browser(t, {
        getAllAccounts: () => accounts,
        loginPopup: async () => {
            clicks++;
            accounts = [account];
            msal.acquireTokenSilent = async () => grant;
            return grant;
        },
    });
    const waiting = await mount(t);
    assert.equal(waiting.auth.signedIn, false);
    accounts = [account];
    const tab = await mount(t);
    const transport = tab.transport;
    msal.acquireTokenSilent = failed;
    await act(async () => {
        await assert.rejects(transport.api.getBootstrap(), /could not renew sign-in/);
    });
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(clicks, 0);
    assert.equal(tab.auth.signedIn, true);
    assert.equal(tab.transport, transport);
    assert.equal(tab.auth.needsSignIn, true);
    const { SignInAgainBar } = await import("../src/auth/sign-in-again.js");
    const bar = SignInAgainBar({ auth: tab.auth });
    const html = renderToStaticMarkup(bar);
    assert.match(html, /role="alert"/);
    assert.match(html, /<button[^>]*>Sign in again<\/button>/);
    await act(async () => bar.props.children.find(child => child.type === "button").props.onClick());
    assert.equal(clicks, 1);
    assert.equal(tab.transport, transport);
    assert.equal(tab.auth.needsSignIn, false);
    assert.equal(waiting.auth.signedIn, true);
    assert.equal(fetch.mock.calls.length, 3);
    assert.deepEqual(messages, ["signed-in"]);
    await waiting.unmount();
    assert.equal(channels.size, 1);
});

test("an unrelated SSO account cannot replace the open workspace", async (t) => {
    const { fetch } = browser(t);
    const tab = await mount(t);
    msal.acquireTokenSilent = failed;
    msal.ssoSilent = async () => ({ ...grant, account: { ...account, homeAccountId: "other" } });
    await act(async () => {
        await assert.rejects(tab.transport.api.getBootstrap(), /could not renew sign-in/);
    });
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(tab.auth.account.homeAccountId, account.homeAccountId);
    assert.equal(tab.auth.needsSignIn, true);
});

test("a failed socket refresh waits for sign-in, then restores the original subscriptions", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    browser(t, { loginPopup: async () => grant });
    const tab = await mount(t);
    const sockets = [];
    const sent = [];
    const api = tab.transport.api;
    api.WebSocketImpl = class extends EventTarget {
        static OPEN = 1;
        constructor() { super(); sockets.push(this); }
        open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
        close(code) { this.readyState = 3; this.dispatchEvent(Object.assign(new Event("close"), { code })); }
        send(message) { sent.push(JSON.parse(message).type); }
    };
    api.subscribeLogs(() => {});
    await new Promise(resolve => setImmediate(resolve));
    sockets[0].open();
    await api.ensureSocket();
    msal.acquireTokenSilent = failed;
    await act(async () => sockets[0].close(4401));
    assert.equal(tab.auth.needsSignIn, true);
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, 1);
    msal.acquireTokenSilent = async () => grant;
    await act(async () => tab.auth.signIn());
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    sockets[1].open();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, ["subscribeLogs", "subscribeLogs"]);
    await api.stop();
});

test("a late admission reply cannot undo sign-out", async (t) => {
    const { fetch } = browser(t, { loginPopup: async () => grant });
    const tab = await mount(t);
    await act(async () => tab.auth.handleUnauthorized());
    const probe = Promise.withResolvers();
    fetch.mock.mockImplementation(() => probe.promise);
    await act(async () => {
        const signingIn = tab.auth.signIn();
        await new Promise(resolve => setImmediate(resolve));
        await tab.auth.signOut();
        probe.resolve(Response.json(context));
        await signingIn;
    });
    assert.equal(tab.auth.signedIn, false);
    assert.equal(tab.auth.account, null);
});

test("a 401 overlapping a normal acquisition upgrades the flight rather than reusing its cached result", async (t) => {
    browser(t);
    const provider = createEntraBrowserAuthProvider();
    await provider.initialize(config);
    const cached = Promise.withResolvers();
    const steps = [];
    msal.acquireTokenSilent = async (request) => {
        steps.push(Boolean(request.forceRefresh));
        return request.forceRefresh ? { ...grant, accessToken: "new" } : cached.promise;
    };
    const normal = provider.getAccessToken();
    const forced = provider.getAccessToken({ forceRefresh: true });
    assert.deepEqual(steps, [false]);
    cached.resolve(grant);
    assert.deepEqual(await Promise.all([normal, forced]), ["new", "new"]);
    assert.deepEqual(steps, [false, true]);
    provider.dispose();
});

test("a single deadline covers all quiet steps and sign-out invalidates late results", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    browser(t);
    const provider = createEntraBrowserAuthProvider();
    await provider.initialize(config);
    const cached = Promise.withResolvers();
    const refresh = Promise.withResolvers();
    msal.acquireTokenSilent = ({ forceRefresh }) => forceRefresh ? refresh.promise : cached.promise;
    const request = provider.getAccessToken();
    t.mock.timers.tick(20_000);
    cached.reject(new Error("retry"));
    await new Promise(resolve => setImmediate(resolve));
    const late = provider.getAccessToken();
    t.mock.timers.tick(10_000);
    await Promise.all([request, late].map(p => assert.rejects(p, /could not renew sign-in/)));
    const sso = Promise.withResolvers();
    msal.acquireTokenSilent = failed;
    msal.ssoSilent = () => sso.promise;
    const next = provider.getAccessToken();
    await new Promise(resolve => setImmediate(resolve));
    await provider.signOut();
    refresh.resolve(grant);
    sso.resolve(grant);
    assert.equal(await next, null);
    assert.equal(provider.getAccount(), null);
    assert.equal(await provider.getAccessToken(), null);
    provider.dispose();
});

test("the bar survives a different popup account and rejected server credentials", async (t) => {
    const { fetch, warnings, messages } = browser(t);
    const tab = await mount(t);
    const transport = tab.transport;
    msal.acquireTokenSilent = failed;
    await act(async () => {
        await assert.rejects(transport.api.getBootstrap(), /could not renew sign-in/);
    });
    assert.deepEqual(warnings.map(([, entry]) => entry.step), ["silent", "forceRefresh", "ssoSilent"]);
    msal.loginPopup = async () => ({ ...grant, account: { ...account, localAccountId: "other" } });
    await act(async () => tab.auth.signIn());
    assert.equal(tab.auth.needsSignIn, true);
    assert.equal(fetch.mock.calls.length, 1);
    msal.loginPopup = msal.acquireTokenSilent = async () => grant;
    fetch.mock.mockImplementation(async () => new Response(null, { status: 401 }));
    await act(async () => tab.auth.signIn());
    assert.equal(fetch.mock.calls.length, 3);
    assert.equal(tab.auth.needsSignIn, true);
    assert.equal(tab.auth.signedIn, true);
    assert.equal(tab.transport, transport);
    assert.deepEqual(messages, []);
});

test("a dev persona remains tab-local and uses no MSAL sign-in or token retry", async (t) => {
    const { fetch, channels } = browser(t);
    const data = new Map();
    globalThis.sessionStorage = {
        getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
    };
    t.after(() => { delete globalThis.sessionStorage; });
    const tab = await mount(t, { enabled: true, provider: "dev", client: { users: [{ id: "guest" }] } });
    assert.equal(tab.auth.signedIn, false);
    await act(async () => tab.auth.signIn("guest"));
    assert.equal(await tab.auth.getAccessToken(), "dev:guest");
    assert.equal(channels.size, 0);
    fetch.mock.mockImplementation(async () => new Response(null, { status: 401 }));
    await act(async () => {
        await assert.rejects(tab.transport.api.getBootstrap(), { status: 401 });
    });
    assert.equal(fetch.mock.calls.length, 2);
    assert.equal(tab.auth.signedIn, false);
});

test("a successful mobile redirect brings a waiting tab back through its own admission check", async (t) => {
    const { messages, fetch } = browser(t, { getAllAccounts: () => [] });
    const waiting = await mount(t);
    assert.equal(waiting.auth.signedIn, false);
    window.navigator.userAgent = "iPhone";
    msal.handleRedirectPromise = async () => grant;
    msal.getAllAccounts = () => [account];
    const returning = await mount(t);
    assert.equal(returning.auth.signedIn, true);
    assert.equal(waiting.auth.signedIn, true);
    assert.deepEqual(messages, ["signed-in"]);
    assert.equal(fetch.mock.calls.length, 2);
});

test("mobile sign-in uses a redirect, and none still authorizes without a token", async (t) => {
    let redirected = false;
    const { fetch } = browser(t, { getAllAccounts: () => [], loginRedirect: async () => { redirected = true; } });
    window.navigator.userAgent = "iPhone";
    const tab = await mount(t);
    assert.equal(redirected, false);
    await act(async () => tab.auth.signIn());
    assert.equal(redirected, true);
    assert.equal(fetch.mock.calls.length, 0);
    const anon = await mount(t, { enabled: false, provider: "none" });
    assert.equal(anon.auth.signedIn, true);
    assert.equal(await anon.auth.getAccessToken(), null);
    assert.equal(new Headers(fetch.mock.calls[0].arguments[1].headers).has("authorization"), false);
});

test("an embedded portal can use its cache and sign in, but an MSAL error frame does neither", async (t) => {
    const { fetch } = browser(t, { loginPopup: async () => grant });
    window.parent = {};
    window.location.hash = "#workspace";
    const tab = await mount(t);
    assert.equal(tab.auth.signedIn, true);
    await act(async () => tab.auth.handleUnauthorized());
    await act(async () => tab.auth.signIn());
    assert.equal(tab.auth.needsSignIn, false);
    assert.equal(fetch.mock.calls.length, 2);
    window.location.hash = "#error=login_required&state=callback";
    await mount(t);
    assert.equal(fetch.mock.calls.length, 2);
});

function rejectWith(errorCode) {
    return async () => { throw Object.assign(new Error("private detail"), { errorCode }); };
}

for (const forced of [false, true]) {
    test(`a network failure during ${forced ? "forced" : "normal"} renewal leaves the next request free to recover`, async (t) => {
        const { fetch, warnings } = browser(t);
        const tab = await mount(t);
        const offline = rejectWith(forced ? "post_request_failed" : "no_network_connectivity");
        msal.acquireTokenSilent = request => forced && !request.forceRefresh ? grant : offline();
        msal.ssoSilent = rejectWith("monitor_window_timeout");
        if (forced) fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }));
        await act(async () => {
            await assert.rejects(tab.transport.api.getBootstrap(), { status: 503, message: "could not renew sign-in" });
        });
        assert.equal(fetch.mock.calls.length, forced ? 2 : 1);
        assert.equal(tab.auth.needsSignIn, false);
        assert.equal(tab.auth.signedIn, true);
        assert.deepEqual(warnings.map(([, entry]) => entry.step),
            forced ? ["forceRefresh", "ssoSilent"] : ["silent", "forceRefresh", "ssoSilent"]);
        msal.acquireTokenSilent = async () => grant;
        await tab.transport.api.getBootstrap();
        assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.authorization, "Bearer valid");
    });
}

test("a definite sign-in requirement overrides an earlier network error", async (t) => {
    browser(t);
    const tab = await mount(t);
    msal.acquireTokenSilent = rejectWith("no_network_connectivity");
    msal.ssoSilent = async () => { throw new InteractionRequiredAuthError("login_required"); };
    await act(async () => {
        await assert.rejects(tab.transport.api.getBootstrap(), { status: 401 });
    });
    assert.equal(tab.auth.needsSignIn, true);
});

test("network recovery before admission still requires a token and a server check", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { fetch } = browser(t, {
        acquireTokenSilent: rejectWith("no_network_connectivity"),
        ssoSilent: rejectWith("monitor_window_timeout"),
    });
    const tab = await mount(t);
    assert.equal(tab.auth.signedIn, false);
    assert.equal(fetch.mock.calls.length, 0);
    msal.acquireTokenSilent = async () => grant;
    await act(async () => t.mock.timers.tick(5000));
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(fetch.mock.calls[0].arguments[1].headers.authorization, "Bearer valid");
    assert.equal(tab.auth.signedIn, true);
});

test("only a verified identity mismatch asks for the original account", async (t) => {
    const { fetch } = browser(t);
    const tab = await mount(t);
    await act(async () => tab.auth.handleUnauthorized());
    msal.loginPopup = rejectWith("user_cancelled");
    await act(async () => tab.auth.signIn());
    assert.match(tab.auth.error, /try again/i);
    assert.doesNotMatch(tab.auth.error, /original account|private detail|user_cancelled/i);
    msal.loginPopup = async () => grant;
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 500 }));
    await act(async () => tab.auth.signIn());
    assert.doesNotMatch(tab.auth.error, /original account/i);
    msal.loginPopup = async () => ({ ...grant, account: { ...account, homeAccountId: "other" } });
    await act(async () => tab.auth.signIn());
    assert.match(tab.auth.error, /original account/i);
    assert.equal(tab.auth.needsSignIn, true);
});

test("a 4401 after open uses MSAL forceRefresh and restores subscriptions without a popup", async (t) => {
    browser(t);
    const tab = await mount(t);
    const api = tab.transport.api;
    const sockets = [];
    const sent = [];
    const requests = [];
    msal.acquireTokenSilent = async options => {
        requests.push(options.forceRefresh);
        return { ...grant, accessToken: options.forceRefresh ? "fresh" : "cached" };
    };
    api.WebSocketImpl = class extends EventTarget {
        static OPEN = 1;
        constructor(_, protocols) { super(); this.protocols = protocols; sockets.push(this); }
        open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
        close(code) { this.readyState = 3; this.dispatchEvent(Object.assign(new Event("close"), { code })); }
        send(message) { sent.push(JSON.parse(message).type); }
    };
    api.subscribeLogs(() => {});
    await new Promise(resolve => setImmediate(resolve));
    sockets[0].open();
    await new Promise(resolve => setImmediate(resolve));
    sockets[0].close(4401);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [false, true]);
    assert.deepEqual(sockets[1].protocols, ["access_token", "fresh"]);
    sockets[1].open();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, ["subscribeLogs", "subscribeLogs"]);
    assert.equal(tab.auth.needsSignIn, false);
    await api.stop();
});

// App.jsx uses createElement, not JSX syntax. Load it without Vite and isolate
// the navigation, version and dashboard imports from this sign-in test.
export const useMoa = () => ({});
export const useViewNavigation = () => null;
export const CompactViewNavigation = () => null;
export const PILOTSWARM_PORTAL_VERSION_LABEL = "test";

async function mountApp(t) {
    const appUrl = new URL("../src/App.jsx", import.meta.url).href;
    const stubs = ["./navigation/use-view-navigation.js", "./navigation/CompactViewNavigation.jsx", "./moa/use-moa.js", "./version.js"];
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (context.parentURL === appUrl && stubs.includes(specifier)) return { url: import.meta.url, shortCircuit: true };
            return next(specifier, context);
        },
        load(url, context, next) {
            if (url === appUrl) return { format: "module", source: readFileSync(new URL(url), "utf8"), shortCircuit: true };
            return next(url, context);
        },
    });
    const { default: App } = await import(appUrl).finally(() => hooks.deregister());
    const events = new EventTarget();
    window.addEventListener = events.addEventListener.bind(events);
    window.removeEventListener = events.removeEventListener.bind(events);
    const view = { pages: [] };
    function Page({ controller }) {
        React.useEffect(() => {
            view.pages.push(controller);
            view.controller = controller;
            return () => { view.controller = null; };
        }, [controller]);
        return null;
    }
    function Button({ onClick }) {
        React.useEffect(() => {
            view.click = onClick;
            return () => { view.click = null; };
        }, [onClick]);
        return null;
    }
    // Keep App, PortalWorkspace, the controller, transport and sign-in bar real.
    // Render host elements as fragments and observe the mounted page and button.
    const element = React.createElement;
    t.mock.method(React, "createElement", (type, props, ...children) => {
        if (type === PilotSwarmWebApp) return element(Page, props);
        if (type?.name === "PortalHeader") return null;
        if (typeof type !== "string") return element(type, props, ...children);
        if (type === "button" && children[0] === "Sign in again") return element(Button, props);
        return element(React.Fragment, null, ...children.map(child => React.isValidElement(child) ? child : null));
    });
    t.mock.method(PilotSwarmUiController.prototype, "refreshSessions", async () => {});
    t.mock.method(PilotSwarmUiController.prototype, "loadAgentTitles", async () => {});
    const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: { addEventListener() {} }, addEventListener() {} });
    t.after(async () => { await act(() => root.unmount()); });
    await act(async () => root.render(element(App)));
    return view;
}

test("the mounted portal resumes rejected bootstrap and keeps the draft across a later renewal failure", async (t) => {
    const { fetch } = browser(t, { loginPopup: async () => grant });
    let bootstraps = 0;
    fetch.mock.mockImplementation(async url => {
        if (url === "/api/portal-config") return Response.json({ auth: config });
        if (url.endsWith("/auth/me")) return Response.json(context);
        assert.ok(url.endsWith("/bootstrap"));
        return ++bootstraps <= 2 ? new Response(null, { status: 401 }) : Response.json({ auth: context });
    });
    const view = await mountApp(t);
    const controller = view.controller;
    assert.equal(bootstraps, 2);
    assert.equal(typeof view.click, "function");
    await act(async () => view.click());
    assert.equal(bootstraps, 3);
    assert.equal(view.click, null);
    await act(async () => controller.dispatch({ type: "ui/prompt", prompt: "unsent draft" }));
    msal.acquireTokenSilent = failed;
    await act(async () => {
        await assert.rejects(controller.transport.api.getBootstrap(), { status: 401 });
    });
    assert.equal(view.controller, controller);
    assert.equal(typeof view.click, "function");
    msal.acquireTokenSilent = async () => grant;
    await act(async () => view.click());
    assert.equal(view.click, null);
    assert.equal(view.controller, controller);
    assert.equal(view.pages.length, 1);
    assert.equal(controller.getState().ui.prompt, "unsent draft");
    assert.equal(bootstraps, 3, "do not restart an already running controller");
});

test("interrupted startup retries a transient token failure without requiring a click", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { fetch } = browser(t, { ssoSilent: rejectWith("monitor_window_timeout") });
    let bootstraps = 0;
    fetch.mock.mockImplementation(async url => {
        if (url === "/api/portal-config") return Response.json({ auth: config });
        if (url.endsWith("/auth/me")) {
            msal.acquireTokenSilent = rejectWith("no_network_connectivity");
            return Response.json(context);
        }
        assert.ok(url.endsWith("/bootstrap"));
        bootstraps++;
        return Response.json({ auth: context });
    });
    const view = await mountApp(t);
    assert.equal(bootstraps, 0);
    assert.ok(!view.click);
    msal.acquireTokenSilent = async () => grant;
    await act(async () => t.mock.timers.tick(5000));
    assert.equal(bootstraps, 1);
    assert.equal(view.pages.length, 1);
});
