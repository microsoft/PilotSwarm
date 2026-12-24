/**
 * Pg pool factory — feature-switched between connection-string auth and
 * Microsoft Entra (AAD) token auth for the bicep-deploy flow on AKS with
 * workload identity. Used by the CMS + facts pg.Pool paths, and by the
 * portal's LISTEN connections through `buildSessionCatalogPgClientConfig`.
 *
 * The duroxide orchestration store has its own Entra path
 * (`PostgresProvider.connectWithSchemaAndEntra`, available in
 * duroxide-node >= 0.1.25) which uses duroxide's native credential chain
 * in Rust rather than the JS `DefaultAzureCredential` used here; see
 * `duroxide-provider-factory.ts`. URL parsing is shared between both
 * paths via `parsePostgresUrl` / `resolveAadPostgresUser` below.
 *
 * @internal
 */
import type { ClientConfig, PoolConfig } from "pg";
import type { TokenCredential } from "@azure/identity";
import { assertNoStampCredentialInIdentityTree } from "./identity-stamp-guard.js";
import { serviceCredential } from "./service-credential.js";
import {
    resolveSessionCatalogUrl,
    resolveStorageConfig,
    type StorageConfigLegacyOptions,
} from "./storage-config.js";

/**
 * AAD scope for Azure Database for PostgreSQL Flexible Server. Constant
 * across all Azure regions / clouds where the resource is offered.
 */
const POSTGRES_AAD_SCOPE = "https://ossrdbms-aad.database.windows.net/.default";
/** The Entra token scope for Azure Database for PostgreSQL (tests assert the exact audience). */
export { POSTGRES_AAD_SCOPE };

/**
 * Cache the AAD credential at module scope: the service credential
 * (`configureServiceCredential`), else `DefaultAzureCredential`, which
 * itself caches tokens (~5 min before expiry). pg invokes the
 * `password` callback only when opening a new physical connection, so
 * the actual `getToken` rate stays low.
 */
let cachedCredential: TokenCredential | null = null;
function getCredential(): TokenCredential {
    if (!cachedCredential) cachedCredential = serviceCredential("PostgreSQL AAD service credential");
    return cachedCredential;
}

/**
 * Replace the cached credential with a custom one. Tests pass a stub
 * here; production code should never call this.
 *
 * @internal
 */
export function _setPgAadCredentialForTests(cred: TokenCredential | null): void {
    cachedCredential = cred;
}

export interface PgPoolFactoryOptions {
    /**
     * Connection string. In MI mode this can be a passwordless URL like
     * `postgresql://<aad-role>@<host>:5432/<db>?sslmode=require`; the
     * password segment (if any) is ignored.
     */
    connectionString: string;
    /**
     * Opt into AAD token auth. When `true` the returned config has a
     * `password` callback that mints AAD tokens via the service
     * credential (`configureServiceCredential`, else
     * `DefaultAzureCredential`) instead of using the URL password.
     *
     * Defaults to `false` (legacy connection-string behaviour).
     */
    useManagedIdentity?: boolean;
    /**
     * Override the Postgres role name (`user` field) when in MI mode.
     * Defaults to the URL's `username` component. Required when the URL
     * encodes the bicep-bootstrap admin login but the worker should
     * authenticate as the federated UAMI's display name.
     */
    aadUser?: string;
    /** Forwarded to pg.Pool. Default 3 to match existing CMS / facts pools. */
    max?: number;
}

/**
 * Parsed components of a `postgres://` / `postgresql://` connection
 * string in the shape both the pg.Pool factory and the duroxide
 * provider factory need. Centralizes the sslmode-stripping and
 * default-port/database behaviour so the two paths stay aligned.
 *
 * @internal
 */
export interface ParsedPgUrl {
    host: string;
    /** Defaults to 5432 when the URL omits a port. */
    port: number;
    /** Defaults to `postgres` when the URL has no pathname. */
    database: string;
    /** Decoded URL `user@` segment, or empty string when absent. */
    urlUsername: string;
    /** True when sslmode is require/prefer/verify-ca/verify-full. */
    needsSsl: boolean;
    /** Connection string with `sslmode` stripped from the query. */
    sanitizedConnectionString: string;
}

/**
 * Parse a Postgres connection string into the parts both the pg.Pool
 * factory (for CMS/facts) and the duroxide provider factory need.
 *
 * @internal
 */
export function parsePostgresUrl(connectionString: string): ParsedPgUrl {
    const url = new URL(connectionString);

    // pg v8 treats sslmode=require as verify-full, which rejects Azure /
    // self-signed certs. Strip sslmode from URL and control SSL via
    // config object — same workaround the existing cms.ts / facts-store.ts
    // pools have used since well before the MI work.
    const needsSsl = ["require", "prefer", "verify-ca", "verify-full"]
        .includes(url.searchParams.get("sslmode") ?? "");
    url.searchParams.delete("sslmode");

    return {
        host: url.hostname,
        port: url.port ? Number(url.port) : 5432,
        database: decodeURIComponent(url.pathname.replace(/^\//, "")) || "postgres",
        urlUsername: url.username ? decodeURIComponent(url.username) : "",
        needsSsl,
        sanitizedConnectionString: url.toString(),
    };
}

/**
 * Resolve the Postgres role to use in managed-identity mode. Prefers
 * the caller-provided `aadUser` (typically the federated UAMI display
 * name), falling back to the URL's `user@` segment.
 *
 * Throws when neither is set so misconfigurations fail loudly at
 * startup rather than producing cryptic auth errors at first query.
 *
 * @internal
 */
export function resolveAadPostgresUser(parsed: ParsedPgUrl, aadUser?: string): string {
    const user = aadUser ?? parsed.urlUsername;
    if (!user) {
        throw new Error(
            "managed-identity mode requires a Postgres user " +
            "(either as the URL `user@` segment or via opts.aadUser). The user " +
            "must match the AAD principal name registered as a Postgres administrator.",
        );
    }
    return user;
}

/**
 * Build a `pg.PoolConfig` honouring the MI feature switch.
 *
 * Implementation note: pg accepts `password` as either `string` or a
 * function returning `string | Promise<string>` and invokes it on every
 * new physical connection. `DefaultAzureCredential` returns a cached
 * token until ~5 min before expiry, so the factory does not need its
 * own token cache.
 *
 * @internal
 */
export function buildPgPoolConfig(opts: PgPoolFactoryOptions): PoolConfig {
    const parsed = parsePostgresUrl(opts.connectionString);
    const sslConfig = parsed.needsSsl ? { ssl: { rejectUnauthorized: false } } : {};
    const max = opts.max ?? 3;

    if (!opts.useManagedIdentity) {
        return {
            connectionString: parsed.sanitizedConnectionString,
            max,
            ...sslConfig,
        };
    }

    // MI mode: discard the URL password entirely and authenticate via
    // AAD token. We pass discrete fields rather than `connectionString`
    // because pg's `password` callback only takes effect when there is
    // no password embedded in the connectionString — pg-protocol picks
    // up an empty URL password before consulting the callback.
    const user = resolveAadPostgresUser(parsed, opts.aadUser);
    const credential = getCredential();

    return {
        host: parsed.host,
        port: parsed.port,
        database: parsed.database,
        user,
        password: async () => {
            // The user-tree guard runs before every token request. It throws only inside an owner-bound tool call: the
            // worker's own connections never run there, and an owner-bound session cannot start on managed-identity
            // database auth (identityPlatformRefusal), so no legitimate connection reaches this refusal.
            assertNoStampCredentialInIdentityTree("PostgreSQL AAD service credential");
            const token = await credential.getToken(POSTGRES_AAD_SCOPE);
            if (!token?.token) {
                throw new Error(
                    "Failed to acquire AAD token for Postgres (the service credential's getToken returned no token). " +
                    "Verify workload identity is configured for this pod and the UAMI is registered as a Postgres administrator.",
                );
            }
            return token.token;
        },
        max,
        ...sslConfig,
    };
}

/**
 * Build the config for one `pg.Client` that connects to the session
 * catalog (CMS) database the same way the CMS pool does:
 *
 * 1. The same storage resolution picks the URL (`cmsFactsDatabaseUrl` or
 *    `PILOTSWARM_SESSION_CATALOG_URL` first, then the runtime URL).
 * 2. `buildPgPoolConfig` applies the sslmode fix and, in managed-identity
 *    mode, the AAD `password` callback. pg calls it on each new
 *    connection, so a reconnect gets a fresh token.
 * 3. Pool-only fields are dropped.
 *
 * The portal's LISTEN connections use this. NOTIFY from the CMS only
 * reaches listeners on the same database.
 *
 * Throws when the URL is not a PostgreSQL URL, or when managed identity
 * has no Postgres user. Error messages never include the URL.
 */
export function buildSessionCatalogPgClientConfig(
    options: StorageConfigLegacyOptions = {},
    env: Record<string, string | undefined> = process.env,
): ClientConfig {
    const storage = resolveStorageConfig({ env, options });
    const url = resolveSessionCatalogUrl(storage.runtime);
    if (!(url.startsWith("postgres://") || url.startsWith("postgresql://"))) {
        throw new Error("The session catalog URL is not a PostgreSQL URL.");
    }
    const config: PoolConfig = buildPgPoolConfig({
        connectionString: url,
        useManagedIdentity: storage.runtime.useManagedIdentity,
        aadUser: storage.runtime.aadDbUser,
    });
    delete config.max;
    return config;
}

/**
 * Read the `PILOTSWARM_USE_MANAGED_IDENTITY` env flag. Convenience
 * helper so callers don't reimplement the truthy-flag parsing.
 *
 * @internal
 */
export function readManagedIdentityFlag(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
    const v = (env.PILOTSWARM_USE_MANAGED_IDENTITY ?? "").trim().toLowerCase();
    return v === "1" || v === "true" || v === "yes" || v === "on";
}
