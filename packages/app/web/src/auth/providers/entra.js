import { BrowserAuthErrorCodes, InteractionRequiredAuthError, PublicClientApplication, UrlString } from "@azure/msal-browser";
import { ApiError } from "pilotswarm-sdk/api";
import { DEEP_LINK_SESSION_STORAGE_KEY, readDeepLinkTargetFromUrl } from "../../lib/deep-link.js";

const networkErrors = new Set([
    BrowserAuthErrorCodes.noNetworkConnectivity,
    BrowserAuthErrorCodes.postRequestFailed,
    BrowserAuthErrorCodes.getRequestFailed,
]);

const timeoutErrors = new Set([
    BrowserAuthErrorCodes.monitorWindowTimeout,
    BrowserAuthErrorCodes.timedOut,
]);

function isMobileBrowser() {
    return /Mobi|Android|iPhone|iPad|iPod/i.test(window.navigator.userAgent || "");
}

function usesAutoRedirect() {
    const ua = window.navigator.userAgent || "";
    return isMobileBrowser()
        || (/Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS|Android/i.test(ua));
}

function hasAddressError() {
    const hasParam = (raw) => {
        const text = raw?.startsWith("?") || raw?.startsWith("#") ? raw.slice(1) : raw;
        return Boolean(text && new URLSearchParams(text).get("error"));
    };
    return hasParam(window.location?.search) || hasParam(window.location?.hash);
}

function getStorage(kind) {
    try { return (window && kind in window ? window[kind] : globalThis?.[kind]) || null; } catch { return null; }
}

function readKey(kind, key) {
    try { return key ? getStorage(kind)?.getItem(key)?.trim() || null : null; } catch { return null; }
}

function writeKey(kind, key, value) {
    const store = key ? getStorage(kind) : null;
    if (!store) return false;
    try {
        store.setItem(key, value);
        return store.getItem(key) === value;
    } catch {
        return false;
    }
}

function removeKey(kind, key) {
    try { if (key) getStorage(kind)?.removeItem(key); } catch { /* ignore */ }
}

export function createEntraBrowserAuthProvider() {
    let msal = null;
    let clientId = "";
    let scopes;
    let account = null;
    let renewal = null;
    let generation = 0;
    let channel;

    const lastAccountKey = () => clientId ? `pilotswarm.portal.lastAccount:${clientId}` : "";
    const redirectMarkKey = () => clientId ? `pilotswarm.portal.autoRedirect:${clientId}` : "";

    function sameAccount(expected, actual) {
        if (!expected || !actual) return Boolean(actual);
        return expected.homeAccountId === actual.homeAccountId
            && expected.tenantId === actual.tenantId && expected.localAccountId === actual.localAccountId
            && (Boolean(expected.homeAccountId || expected.localAccountId) || expected.username === actual.username);
    }

    function invalidate() {
        generation++;
        renewal?.cancel();
        renewal = null;
    }

    async function renew(flight, candidate) {
        let timer;
        const timeout = Object.assign(new Error("could not renew sign-in"), { code: "SIGN_IN_TIMEOUT" });
        const deadline = new Promise((resolve, reject) => {
            flight.cancel = resolve;
            // Stay 500 ms inside ApiClient's 30 s request limit so a stalled retryRefresh yields 401.
            timer = setTimeout(() => reject(timeout), 29_500);
        });
        // One deadline for the whole sequence, including callers that join late.
        try {
            let interactionRequired = false;
            let networkFailure = false;
            let hadNetworkFailure = false;
            let definiteNoSignIn = false;
            const steps = ["silent", "forceRefresh", "ssoSilent"];
            for (let i = 0; i < steps.length; i++) {
                const step = steps[i];
                if (step === "silent" && (flight.forceRefresh || !candidate)) continue;
                if (step === "forceRefresh" && (interactionRequired || !candidate)) continue;
                try {
                    const request = step === "ssoSilent"
                        ? msal.ssoSilent({ scopes, ...(candidate?.username ? { loginHint: candidate.username } : {}) })
                        : msal.acquireTokenSilent({ scopes, account: candidate, forceRefresh: step !== "silent" });
                    const response = await Promise.race([request, deadline]);
                    if (renewal !== flight) return null;
                    // A 401/4401 can arrive while MSAL is reading its cache.
                    if (step === "silent" && flight.forceRefresh) continue;
                    if (!response?.accessToken || !sameAccount(candidate, response.account)) {
                        throw Object.assign(new Error("No matching account and access token"), { errorCode: "invalid_response" });
                    }
                    account = response.account;
                    return response.accessToken;
                } catch (error) {
                    if (renewal !== flight) return null;
                    const code = value => typeof value === "string" && /^[\w-]{1,80}$/.test(value) ? value : "";
                    console.warn("Portal sign-in", {
                        step,
                        errorCode: error === timeout ? "timeout" : code(error?.errorCode),
                        subError: code(error?.subError),
                    });
                    if (error === timeout) {
                        if (step === "retryRefresh") {
                            flight.definiteNoSignIn = false;
                            return null;
                        }
                        throw error;
                    }
                    const isInteraction = error instanceof InteractionRequiredAuthError;
                    if (step === "ssoSilent" && isInteraction && error?.errorCode === "login_required"
                        && hadNetworkFailure && candidate) {
                        steps.push("retryRefresh");
                    }
                    interactionRequired ||= isInteraction;
                    definiteNoSignIn = isInteraction;
                    // An iframe timeout alone is ambiguous. After a failed
                    // network request it is not evidence that sign-in expired.
                    if (!timeoutErrors.has(error?.errorCode)) {
                        networkFailure = networkErrors.has(error?.errorCode);
                        hadNetworkFailure ||= networkFailure;
                    }
                }
            }
            flight.definiteNoSignIn = definiteNoSignIn;
            if (networkFailure && !interactionRequired) {
                throw new ApiError("could not renew sign-in", { code: "SIGN_IN_NETWORK", status: 503 });
            }
            return null;
        } finally {
            clearTimeout(timer);
            if (renewal === flight) renewal = null;
        }
    }

    function acquireToken(candidate, forceRefresh = false) {
        if (!renewal) {
            const flight = { forceRefresh, definiteNoSignIn: false };
            renewal = flight;
            flight.promise = renew(flight, candidate);
            return flight.promise;
        }
        if (forceRefresh) renewal.forceRefresh = true;
        return renewal.promise;
    }

    return {
        async initialize(authConfig, onSignIn) {
            // The redirect URI serves this same app inside MSAL's hidden frame.
            if (window.parent !== window && UrlString.hashContainsKnownProperties(window.location.hash)) {
                return { account: null, accessToken: null };
            }
            const current = generation;
            const clientConfig = authConfig?.client || {};
            clientId = clientConfig.clientId || "";
            scopes = [`${clientId}/.default`];
            const hadRedirectMark = Boolean(readKey("sessionStorage", redirectMarkKey()));
            const hadAddressError = hasAddressError();
            msal = new PublicClientApplication({
                auth: {
                    clientId: clientConfig.clientId,
                    authority: clientConfig.authority,
                    redirectUri: clientConfig.redirectUri,
                },
                cache: {
                    // Share MSAL's cache across tabs. In MSAL 4 its encryption
                    // key normally lasts only for the browser session (except KMSI).
                    cacheLocation: "localStorage",
                    storeAuthStateInCookie: true,
                },
            });
            if (onSignIn && window.BroadcastChannel) {
                channel = new window.BroadcastChannel(`portal-sign-in:${clientConfig.clientId}`);
                channel.onmessage = ({ data }) => {
                    if (data === "signed-in") onSignIn();
                };
            }
            await msal.initialize();
            if (current !== generation) return {};
            let redirectResult;
            try {
                redirectResult = await msal.handleRedirectPromise();
            } finally {
                if (hadRedirectMark && current === generation) removeKey("sessionStorage", redirectMarkKey());
            }
            if (current !== generation) return {};
            if (!redirectResult && (hadRedirectMark || hadAddressError)) {
                return { account: null, accessToken: null, interactive: false };
            }
            const autoRedirect = usesAutoRedirect();
            const remembered = autoRedirect ? readKey("localStorage", lastAccountKey()) : null;
            const accounts = msal.getAllAccounts();
            const matched = remembered ? accounts.find(item => item?.username === remembered) : null;
            account = redirectResult?.account || matched || accounts[0] || null;
            let flight = null;
            let accessToken = redirectResult?.accessToken || null;
            if (!accessToken) {
                const promise = acquireToken(account);
                flight = renewal;
                accessToken = await promise;
            }
            if (current !== generation) return {};
            const topLevel = window.parent === window && (!window.top || window.top === window);
            if (!accessToken && !redirectResult && !hadRedirectMark && !hadAddressError
                && flight?.definiteNoSignIn
                && topLevel && window.navigator?.onLine !== false
                && autoRedirect && remembered
                && writeKey("sessionStorage", redirectMarkKey(), "1")) {
                const target = readDeepLinkTargetFromUrl();
                if (target && !writeKey("sessionStorage", DEEP_LINK_SESSION_STORAGE_KEY, JSON.stringify(target))) {
                    removeKey("sessionStorage", redirectMarkKey());
                    return { account, accessToken, interactive: false };
                }
                await msal.loginRedirect({ scopes, loginHint: remembered });
                return { account: null, accessToken: null, redirected: true };
            }
            return { account, accessToken, interactive: Boolean(redirectResult?.account) };
        },
        async resume(workspaceAccount) {
            const candidate = workspaceAccount || msal.getActiveAccount?.() || msal.getAllAccounts()[0];
            const accessToken = await acquireToken(candidate);
            return { account, accessToken };
        },
        notifySignIn(interactive) {
            removeKey("sessionStorage", redirectMarkKey());
            const username = typeof account?.username === "string" ? account.username.trim() : "";
            if (username) writeKey("localStorage", lastAccountKey(), username);
            if (interactive === false) return;
            msal?.setActiveAccount?.(account);
            channel?.postMessage("signed-in");
        },
        dispose() {
            invalidate();
            channel?.close();
            account = null;
        },
        async signIn(_, workspaceAccount) {
            invalidate();
            const current = generation;
            const request = { scopes, ...(workspaceAccount?.username ? { loginHint: workspaceAccount.username } : {}) };
            if (isMobileBrowser()) {
                await msal.loginRedirect(request);
                return { account: null, accessToken: null, redirected: true };
            }

            const result = await msal.loginPopup(request);
            if (generation !== current || !result?.account) return {};
            if (!sameAccount(workspaceAccount, result.account)) {
                throw new ApiError("Sign in with the original account.", { code: "ACCOUNT_MISMATCH", status: 401 });
            }
            account = result.account;
            return { account, accessToken: result.accessToken || await acquireToken(account), interactive: true };
        },
        async signOut() {
            removeKey("localStorage", lastAccountKey());
            removeKey("sessionStorage", redirectMarkKey());
            invalidate();
            const currentAccount = account;
            account = null;
            if (!msal) return { account, accessToken: null };
            if (usesAutoRedirect() && typeof msal.clearCache === "function") {
                for (const cached of msal.getAllAccounts() || []) {
                    if (!currentAccount || !sameAccount(currentAccount, cached)) {
                        try { await msal.clearCache({ account: cached }); } catch { /* ignore */ }
                    }
                }
            }
            if (isMobileBrowser()) {
                await msal.logoutRedirect({ account: currentAccount || undefined });
                return { account: null, accessToken: null, redirected: true };
            }
            await msal.logoutPopup({ account: currentAccount || undefined });
            return { account, accessToken: null };
        },
        /**
         * Token for ANOTHER resource (e.g. Azure DevOps) so the browser can
         * read a repo as the signed-in user. Unlike getAccessToken this MAY
         * go interactive: it only runs from an explicit user action (importing
         * a package), where a consent popup is expected rather than surprising.
         */
        async getResourceToken(resource) {
            if (!msal || !account) return null;
            const scopes = [`${String(resource || "").replace(/\/+$/u, "")}/.default`];
            try {
                const response = await msal.acquireTokenSilent({ scopes, account });
                return response.accessToken || null;
            } catch {
                try {
                    const response = await msal.acquireTokenPopup({ scopes, account });
                    return response.accessToken || null;
                } catch (error) {
                    throw new Error(
                        `could not get an access token for this resource (${error?.errorCode || error?.message || "consent required"})`
                        + " — an admin may need to grant the portal app delegated access, or paste a PAT instead",
                    );
                }
            }
        },
        /**
         * Identity sessions: an access token for the configured resource,
         * requested as "<resource>/.default" (the app registration's consent
         * decides its scopes), handed to the portal for an identity
         * session after the owner allows it. Silent first; the popup only when
         * interactive (an explicit Allow). forceRefresh (after the portal
         * refused a cached token) skips the cache and signs in in a popup.
         * Only the access token leaves MSAL.
         */
        async getDelegatedValue(target, options) {
            return this.getScopedToken(target?.request?.scope, options);
        },
        async getScopedToken(scope, { interactive = false, forceRefresh = false } = {}) {
            if (!msal || !account) throw Object.assign(new Error("not signed in"), { errorCode: "no_account" });
            const scopes = String(scope || "").split(/\s+/).filter(Boolean);
            if (!scopes.length) throw Object.assign(new Error("no scope"), { errorCode: "no_scope" });
            if (forceRefresh && interactive) {
                const response = await msal.acquireTokenPopup({ scopes, account, prompt: "select_account" });
                if (!response.accessToken) throw Object.assign(new Error("no access token"), { errorCode: "no_access_token" });
                return response.accessToken;
            }
            try {
                const response = await msal.acquireTokenSilent({ scopes, account });
                if (response.accessToken) return response.accessToken;
            } catch (error) {
                if (!interactive) throw error;
            }
            if (!interactive) throw Object.assign(new Error("interaction required"), { errorCode: "interaction_required" });
            const response = await msal.acquireTokenPopup({ scopes, account });
            if (!response.accessToken) throw Object.assign(new Error("no access token"), { errorCode: "no_access_token" });
            return response.accessToken;
        },
        async getAccessToken({ forceRefresh } = {}) {
            if (!account && !renewal) return null;
            return acquireToken(account, forceRefresh);
        },
        getAccount() {
            return account;
        },
    };
}
