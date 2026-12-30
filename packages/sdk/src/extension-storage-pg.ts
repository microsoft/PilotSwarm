/** The storage of extensions in the PostgreSQL schema of PilotSwarm (migration 0125). */
import {
    createExtensionStorage,
    type ExtensionStorage,
    type ExtensionStorageBackend,
} from "./extension-storage.js";
import { raceWithTimeoutAndSignal, type ToolsSandboxProviderRegistry } from "./null-tools-sandbox.js";
import { ToolsSandboxError, ToolsSandboxProviderError, isValidToolsSandboxIdentifier } from "./tools-sandbox.js";

const CALL_TIMEOUT_MS = 10_000;

/** @internal Settings for a pool of its own: a slow query elsewhere in PilotSwarm must not cost an extension its lock. */
export const EXTENSION_STORAGE_POOL = Object.freeze({
    application_name: "pilotswarm-extension-storage",
    max: 2,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: CALL_TIMEOUT_MS,
    allowExitOnIdle: true,
});

/** @internal `getPool` gives the pool at each call. `extension` says whose entries these are, and no caller of the storage can change it. */
export function createPgExtensionStorage(getPool: () => Promise<any>, schema: string, extension: string): ExtensionStorage {
    const s = `"${schema.replace(/"/g, '""')}"`;
    const query = async (text: string, values: unknown[]): Promise<any[]> => {
        try {
            return await raceWithTimeoutAndSignal(async () => {
                const pool = await getPool();
                return (await pool.query({ text, values: [extension, ...values], query_timeout: CALL_TIMEOUT_MS })).rows;
            }, { timeoutMs: CALL_TIMEOUT_MS });
        } catch (error) {
            const missing = ["3F000", "42P01", "42883"].includes((error as any)?.code);
            throw Object.assign(new ToolsSandboxProviderError({
                code: "PROVIDER_UNAVAILABLE",
                retryable: true,
                message: missing
                    ? "The database has no storage for extensions yet. Start a Worker of this version first."
                    : "The storage did not answer. If this was a commit, it is not known whether it was written: send the same commit again.",
            }), { cause: error });
        }
    };
    const there = "extension = $1 AND (expires_at IS NULL OR expires_at > statement_timestamp())";
    const columns = "key, value::text AS json, version::text AS version";
    const backend: ExtensionStorageBackend = {
        read: async (keys) => await query(`SELECT ${columns} FROM ${s}.extension_storage WHERE ${there} AND key = ANY($2::text[]) ORDER BY key`, [keys]),
        list: async (prefix, after, limit) => await query(
            `SELECT ${columns} FROM ${s}.extension_storage
              WHERE ${there} AND key >= $2 AND key < $2 || chr(127) AND ($3::text IS NULL OR key > $3) ORDER BY key LIMIT $4`,
            [prefix, after, limit],
        ),
        commit: async (change) => {
            const [{ result }] = await query(
                `SELECT ${s}.cms_extension_storage_commit($1, $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::bigint[]) AS result`,
                [
                    change.check.map(({ key }) => key), change.check.map(({ version }) => version),
                    change.put.map(({ key }) => key), change.put.map(({ json }) => json), change.put.map(({ expiresInMs }) => expiresInMs),
                    change.delete,
                    change.extend.map(({ key }) => key), change.extend.map(({ expiresInMs }) => expiresInMs),
                ],
            );
            return result.failed ? { ok: false, failed: result.failed } : { ok: true, version: result.version };
        },
    };
    return createExtensionStorage(backend);
}

/** What a session catalog in PostgreSQL has (PgSessionCatalog). */
interface ExtensionStorageCatalog {
    openExtensionStorage?(extension: string): ExtensionStorage;
}

const extensionOfProvider = (providerId: string): string => `tools-sandbox:${providerId}`;

/** @internal For each start of a Worker, a portal and a client: gives the sandbox providers their storage, and waits for their `init`. */
export async function startToolsSandboxProviders(registry: ToolsSandboxProviderRegistry, catalog: unknown): Promise<void> {
    await registry.startProviders((providerId) => {
        const open = (catalog as ExtensionStorageCatalog | null)?.openExtensionStorage;
        if (typeof open !== "function") throw new Error("This session catalog has no storage for extensions.");
        return open.call(catalog, extensionOfProvider(providerId));
    });
}

/**
 * Opens the storage of a sandbox provider without a Worker, for a script of the operator. It changes no database: the table
 * must be there, and a Worker of this version makes it. Call `close` at the end.
 */
export async function openToolsSandboxProviderStorage(options: {
    databaseUrl: string;
    providerId: string;
    cmsSchema?: string;
    useManagedIdentity?: boolean;
    aadUser?: string;
}): Promise<{ storage: ExtensionStorage; close(): Promise<void> }> {
    if (!isValidToolsSandboxIdentifier(options.providerId)) {
        throw new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message: "providerId must be a valid identifier." });
    }
    const { PgSessionCatalog } = await import("./cms.js");
    const catalog = await PgSessionCatalog.create(options.databaseUrl, options.cmsSchema, { useManagedIdentity: options.useManagedIdentity, aadUser: options.aadUser });
    return {
        storage: catalog.openExtensionStorage(extensionOfProvider(options.providerId)),
        async close() {
            await catalog.closeExtensionStorage();
            await catalog.close();
        },
    };
}
