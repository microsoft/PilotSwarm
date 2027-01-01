import React from "react";
import { browserDelegatedCredentialAdapter } from "pilotswarm/ui-core";
import { ApiClient, ApiError } from "pilotswarm-sdk/api";
import { createNoBrowserAuthProvider } from "./providers/none.js";
import { createDevBrowserAuthProvider } from "./providers/dev.js";

function buildInitialState(authConfig) {
    return {
        loading: true,
        provider: authConfig?.provider || "none",
        authEnabled: Boolean(authConfig?.enabled),
        signedIn: false,
        needsSignIn: false,
        forbidden: false,
        account: null,
        accessToken: null,
        principal: null,
        authorization: null,
        error: null,
        config: authConfig || null,
    };
}

async function createBrowserAuthProvider(authConfig) {
    const providerId = authConfig?.provider;
    if (!providerId || providerId === "none") return createNoBrowserAuthProvider();
    if (!authConfig.enabled) {
        throw new Error(`Portal auth provider "${providerId}" is selected but not fully configured.`);
    }
    if (providerId === "dev") return createDevBrowserAuthProvider();
    if (providerId === "entra") {
        const { createEntraBrowserAuthProvider } = await import("./providers/entra.js");
        return createEntraBrowserAuthProvider();
    }
    throw new Error(`Unsupported portal auth provider "${providerId}"`);
}

const renewalError = () => new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401 });

export function usePortalAuth(authConfig) {
    const [state, setState] = React.useState(() => buildInitialState(authConfig));

    React.useEffect(() => {
        if (!authConfig) {
            setState(buildInitialState(null));
            return;
        }

        let provider;
        let active = true;
        let generation = 0;
        let busy = false;
        let pendingSignIn = false;
        let admissionRetry;
        const reconnects = new Set();
        const initial = {
            ...buildInitialState(authConfig),
            authEnabled: Boolean(authConfig.provider && authConfig.provider !== "none"),
            loading: false,
            signIn,
            signOut,
        };
        let current = initial;

        function update(next) {
            if (!active) return;
            current = next;
            setState(next);
        }

        // These callbacks belong to the admitted workspace, not to a particular
        // token. Changing them would replace the transport and its controller.
        function workspaceActions() {
            const attached = () => active && current.getAccessToken === getAccessToken;
            async function getAccessToken(options) {
                if (!initial.authEnabled) return null;
                if (!attached() || current.needsSignIn) throw renewalError();
                const token = await provider.getAccessToken(options);
                if (!attached() || !token) throw renewalError();
                return token;
            }
            return {
                getAccessToken,
                getResourceToken: async resource => attached() ? provider.getResourceToken?.(resource) ?? null : null,
                /**
                 * Identity sessions: the delegated value for one target, for an identity session's tool call. Only the
                 * signed-in provider can produce it: a target owned by another provider refuses.
                 */
                async getDelegatedValue(target, options) {
                    const adapter = browserDelegatedCredentialAdapter(target?.provider);
                    if (adapter) return adapter(target, options);
                    if (!initial.authEnabled || !attached() || typeof provider.getDelegatedValue !== "function"
                        || !target?.provider || target.provider !== initial.provider) {
                        throw Object.assign(new Error("Sign-in is not enabled on this portal"), { errorCode: "sign_in_unavailable" });
                    }
                    return provider.getDelegatedValue(target, options);
                },
                handleUnauthorized(resume) {
                    if (!attached() || current.forbidden) return;
                    if (initial.provider !== "entra") {
                        update(initial);
                        return;
                    }
                    if (typeof resume === "function") reconnects.add(resume);
                    if (!current.needsSignIn) update({ ...current, needsSignIn: true, accessToken: null });
                },
                handleForbidden(error) {
                    if (!attached()) return;
                    update({ ...current, forbidden: true, principal: null, authorization: null, error });
                },
            };
        }

        async function authorize(load) {
            clearTimeout(admissionRetry);
            const attempt = ++generation;
            busy = true;
            let account;
            try {
                const result = await load();
                if (!active || attempt !== generation || result.redirected) return;
                account = result.account;
                let accessToken = result.accessToken;
                if (initial.authEnabled && (!account || !accessToken)) throw renewalError();

                // Use the same one-retry path as the workspace, but start with
                // the token just acquired by the provider, not another renewal.
                const api = new ApiClient({
                    apiUrl: window.location.origin,
                    getAccessToken: async (options) => {
                        if (!active || attempt !== generation) throw renewalError();
                        if (options?.forceRefresh) accessToken = await provider.getAccessToken(options);
                        return accessToken;
                    },
                });
                const { principal, authorization } = await api.request("GET", "/api/auth/me");
                if (!active || attempt !== generation) return;
                if (initial.authEnabled && (!principal?.subject || authorization?.allowed !== true)) throw renewalError();
                if (current.signedIn && current.principal?.subject !== principal?.subject) {
                    throw new ApiError("Sign in with the original account.", { code: "ACCOUNT_MISMATCH", status: 401 });
                }
                update({
                    ...(current.signedIn ? current : { ...initial, ...workspaceActions() }),
                    signedIn: true,
                    needsSignIn: false,
                    account, accessToken, principal, authorization,
                    error: null,
                });
                provider.notifySignIn?.(Boolean(result.interactive));
                for (const resume of reconnects) resume();
                reconnects.clear();
            } catch (error) {
                if (!active || attempt !== generation) return;
                if (error.status === 403) {
                    update({ ...initial, signedIn: Boolean(account), account, forbidden: true, error: error.message });
                } else if (current.signedIn) {
                    const message = error.code === "ACCOUNT_MISMATCH"
                        ? "Sign in with the original account." : "Sign-in did not finish. Try again.";
                    update({ ...current, needsSignIn: true, error: message });
                } else if (error.code === "SIGN_IN_NETWORK") {
                    // Before admission there is no controller polling for recovery.
                    update({ ...initial, error: "Could not connect. Retrying sign-in." });
                    admissionRetry = setTimeout(resumeSignIn, 4000);
                } else {
                    const message = provider && initial.provider === "entra" ? "Sign-in did not finish. Try again." : error.message;
                    update({ ...initial, error: error.status === 401 ? null : message });
                }
            } finally {
                if (active && attempt === generation) {
                    busy = false;
                    if (pendingSignIn) resumeSignIn();
                }
            }
        }

        function resumeSignIn() {
            pendingSignIn = busy;
            if (busy || !active || (current.signedIn && !current.needsSignIn)) return;
            return authorize(() => provider.resume(current.account));
        }

        async function signIn(arg) {
            if (!provider || busy || !initial.authEnabled) return;
            return authorize(() => provider.signIn(arg, current.account));
        }

        async function signOut() {
            clearTimeout(admissionRetry);
            generation++;
            busy = true;
            reconnects.clear();
            update(initial);
            try {
                await provider?.signOut();
            } finally {
                busy = false;
                pendingSignIn = false;
            }
        }

        authorize(async () => {
            provider = await createBrowserAuthProvider(authConfig);
            if (active) return provider.initialize(authConfig, resumeSignIn);
        });
        return () => {
            active = false;
            clearTimeout(admissionRetry);
            provider?.dispose?.();
        };
    }, [
        authConfig?.client?.authority,
        authConfig?.client?.clientId,
        authConfig?.client?.redirectUri,
        authConfig?.enabled,
        authConfig?.provider,
    ]);

    return state;
}
