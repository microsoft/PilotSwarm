import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiClient } from "pilotswarm-sdk/api";

/**
 * Bearer-token supplier for the MCP server's Web API (`--api-url`) mode.
 *
 * The MCP server is headless (launched by an MCP host), so it cannot run the
 * interactive browser sign-in the host uses. Two credential paths, discovered
 * from the deployment's public `GET /api/v1/auth/config`:
 *
 *   - **no-auth deployments** → no token.
 *   - **Entra deployments** →
 *       1. `PILOTSWARM_API_TOKEN` (static bearer — service principal / CI), else
 *       2. the cached user token the host writes at
 *          `~/.config/pilotswarm/auth/<origin>.json` — run `pilotswarm auth
 *          login --api-url <url>` once, and the MCP server acquires silently
 *          from that cache (dev convenience).
 */

const AUTH_CACHE_DIR = path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "pilotswarm",
    "auth",
);

function cacheFileForOrigin(apiUrl: string): string {
    const origin = new URL(apiUrl).origin.replace(/[^\w.-]+/g, "_");
    return path.join(AUTH_CACHE_DIR, `${origin}.json`);
}

/** A personal token source bound to one account (REQ16 Finding 1). */
export interface PinnedAccountTokenProvider {
    getAccessToken: () => Promise<string | null>;
    /** The pinned account's key (MSAL homeAccountId, oid.tid) while the cache still holds it; null otherwise. */
    accountKey: () => Promise<string | null>;
}

/**
 * Pin the first cached account and take every token from that account only. Once it leaves the cache there is no
 * token at all: the provider never follows the cache to another account, so nothing is ever sent as someone else.
 */
export function pinnedAccountTokenProvider(cache: {
    getAllAccounts: () => Promise<Array<{ homeAccountId?: string }>>;
    acquire: (account: any) => Promise<string | null>;
}): PinnedAccountTokenProvider {
    let pinned: string | null = null;
    const find = async (): Promise<any | null> => {
        const accounts = await cache.getAllAccounts();
        if (pinned === null) {
            const first = accounts[0]?.homeAccountId;
            if (typeof first !== "string" || first === "") return null;
            pinned = first;
        }
        return accounts.find((account) => account?.homeAccountId === pinned) ?? null;
    };
    return {
        getAccessToken: async () => {
            const account = await find();
            if (!account) return null;
            try { return (await cache.acquire(account)) || null; } catch { return null; }
        },
        accountKey: async () => {
            if (pinned === null) return null;
            const accounts = await cache.getAllAccounts();
            return accounts.some((account) => account?.homeAccountId === pinned) ? pinned : null;
        },
    };
}

async function silentTokenProviderFromCache(apiUrl: string, client: { clientId: string; authority: string }): Promise<PinnedAccountTokenProvider | null> {
    let msal: any;
    try {
        msal = await import("@azure/msal-node");
    } catch {
        return null;
    }
    const cacheFile = cacheFileForOrigin(apiUrl);
    const app = new msal.PublicClientApplication({
        auth: { clientId: client.clientId, authority: client.authority },
        cache: {
            cachePlugin: {
                beforeCacheAccess: async (ctx: any) => {
                    try {
                        ctx.tokenCache.deserialize(await fs.promises.readFile(cacheFile, "utf8"));
                    } catch {}
                },
                afterCacheAccess: async (ctx: any) => {
                    if (!ctx.cacheHasChanged) return;
                    await fs.promises.mkdir(AUTH_CACHE_DIR, { recursive: true, mode: 0o700 });
                    await fs.promises.writeFile(cacheFile, ctx.tokenCache.serialize(), { mode: 0o600 });
                },
            },
        },
    });
    const scopes = [`${client.clientId}/.default`];
    return pinnedAccountTokenProvider({
        getAllAccounts: () => app.getTokenCache().getAllAccounts(),
        acquire: async (account) => (await app.acquireTokenSilent({ account, scopes }))?.accessToken || null,
    });
}

/**
 * Resolve a `getAccessToken` callback for a Web API deployment, or null when
 * the deployment needs no auth. Throws with actionable guidance when an Entra
 * deployment has no usable credential.
 */
export async function createApiTokenProvider(apiUrl: string): Promise<(() => Promise<string | null>) | null> {
    return (await createApiCredential(apiUrl)).getAccessToken;
}

/**
 * The Web API credential and which path it came from. `personalLogin` is true only for the cached user token of
 * `pilotswarm auth login` (REQ16 section M): a static PILOTSWARM_API_TOKEN wins first and is never personal, whatever
 * its claims, and a no-auth deployment has no person. `deps` is for tests.
 */
export async function createApiCredential(
    apiUrl: string,
    deps: { silentTokenProviderFromCache?: typeof silentTokenProviderFromCache } = {},
): Promise<{ getAccessToken: (() => Promise<string | null>) | null; personalLogin: boolean; accountKey?: () => Promise<string | null> }> {
    const api = new ApiClient({ apiUrl });
    const authConfig: any = await api.getAuthConfig();

    if (!authConfig?.enabled || authConfig?.provider === "none") {
        return { getAccessToken: null, personalLogin: false };
    }

    // A static bearer is provider-agnostic: it must win before the provider
    // gate, or the binary cannot target dev-auth deployments at all.
    const staticToken = String(process.env.PILOTSWARM_API_TOKEN || "").trim();
    if (staticToken) {
        return { getAccessToken: async () => staticToken, personalLogin: false };
    }

    if (authConfig.provider !== "entra") {
        throw new Error(`Unsupported auth provider '${authConfig.provider}' reported by ${apiUrl}.`);
    }

    const client = authConfig.client;
    if (client?.clientId && client?.authority) {
        const provider = await (deps.silentTokenProviderFromCache ?? silentTokenProviderFromCache)(apiUrl, client);
        if (provider) {
            // Verify the cache actually yields a token; fail fast otherwise.
            const token = await provider.getAccessToken();
            if (token) return { getAccessToken: provider.getAccessToken, personalLogin: true, accountKey: provider.accountKey };
        }
    }

    throw new Error(
        `${apiUrl} requires Entra auth but no credential is available. Set PILOTSWARM_API_TOKEN `
        + `(service principal / CI), or run: pilotswarm auth login --api-url ${apiUrl}`,
    );
}
