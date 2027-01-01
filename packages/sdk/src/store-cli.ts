#!/usr/bin/env node
/**
 * pilotswarm-store: the operator entry points of the store lifecycle (store-lifecycle.ts), runnable as a Kubernetes Job
 * by any host from its own worker image and configuration. It reads the stores the way a worker does (DATABASE_URL,
 * PILOTSWARM_* storage settings, resolveStorageConfig).
 *
 *   pilotswarm-store status
 *   pilotswarm-store init        create a NEW store (every schema must be absent)
 *   pilotswarm-store migrate     the explicit migration of an existing store
 *       --approved-roles a,b     (or PILOTSWARM_STORE_APPROVED_ROLES) roles that may stay connected; required
 *       --denied-roles c,d       (or PILOTSWARM_STORE_DENIED_ROLES) roles that must be unable to log in or connect
 *       --identities <module>    (or PILOTSWARM_STORE_IDENTITIES) a module whose default export (or `register`) registers
 *                                the host's identities with the SDK; absent: no identity configuration (implicit default)
 *       --fencing-token <n>      (or PILOTSWARM_STORE_FENCING_TOKEN) the rollout job's lease generation; a resume needs a
 *                                newer one. Absent: the recorded token plus one (the database lock alone). A job that
 *                                holds an external lock (a cluster Lease) and must stop when it is lost calls
 *                                migrateStore with `lease: { token, assertHeld }` instead.
 *       --dry-run                check and report only
 *
 * Exit codes: 0 done or nothing to do; 2 refused (the fixed STORE_* or IDENTITY_* message is printed); 1 other error.
 *
 * @module
 */

import { pathToFileURL } from "node:url";
import { isAbsolute, resolve } from "node:path";
import { resolveSessionCatalogUrl, resolveStorageConfig } from "./storage-config.js";
import { initializeNewStore, migrateStore, storeStatus, type StoreDestinations } from "./store-lifecycle.js";
import { identityRegistry } from "./identity-registry.js";
import { realpathSync } from "node:fs";

function arg(argv: string[], name: string): string | undefined {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
}

const list = (value: string | undefined): string[] => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** @internal The stores a worker with this environment opens: its entry points pass these two settings as options. */
export function destinations(input: NodeJS.ProcessEnv): StoreDestinations {
    // A deployment writes this value for a setting it leaves unset; the worker removes it at its start too.
    const env = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== "__PS_UNSET__"));
    const storage = resolveStorageConfig({
        env,
        options: {
            cmsFactsDatabaseUrl: env.PILOTSWARM_CMS_FACTS_DATABASE_URL || undefined,
            aadDbUser: env.PILOTSWARM_DB_AAD_USER || undefined,
        },
    });
    if (storage.duroxide.provider !== "postgres") {
        throw Object.assign(new Error("STORE_MIGRATION_INVALID: pilotswarm-store handles a PostgreSQL queue only (queue provider "
            + `${storage.duroxide.provider}).`), { code: "STORE_MIGRATION_INVALID" });
    }
    // A HorizonDB runtime keeps its facts store on HorizonDB, which manages its own schema (not in this lifecycle yet).
    const pgFacts = storage.runtime.provider === "postgres";
    const mi = { useManagedIdentity: storage.runtime.useManagedIdentity, aadUser: storage.runtime.aadDbUser };
    return {
        cms: { connectionString: resolveSessionCatalogUrl(storage.runtime), schema: storage.runtime.cmsSchema!, ...mi },
        facts: pgFacts ? { connectionString: storage.runtime.factStoreUrl ?? storage.runtime.sessionCatalogUrl ?? storage.runtime.url, schema: storage.runtime.factsSchema!, ...mi } : null,
        queue: { connectionString: storage.duroxide.url, schema: storage.duroxide.schema!, useManagedIdentity: storage.duroxide.useManagedIdentity, aadUser: storage.duroxide.aadDbUser },
    };
}

async function loadIdentities(path: string | undefined): Promise<void> {
    if (!path) return;
    const mod = await import(pathToFileURL(isAbsolute(path) ? path : resolve(process.cwd(), path)).href);
    const register = typeof mod.default === "function" ? mod.default : mod.register;
    if (typeof register !== "function") throw new Error(`the identities module ${path} exports no default function or register()`);
    await register(await import("./index.js"));
}

export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const command = argv[0];
    try {
        if (command === "status") {
            console.log(JSON.stringify(await storeStatus(destinations(env)), null, 2));
            return 0;
        }
        if (command === "init") {
            const result = await initializeNewStore(destinations(env));
            console.log(JSON.stringify(result, null, 2));
            return 0;
        }
        if (command === "migrate") {
            await loadIdentities(arg(argv, "--identities") ?? env.PILOTSWARM_STORE_IDENTITIES);
            const registry = identityRegistry();
            const result = await migrateStore({
                ...destinations(env),
                approvedRoles: list(arg(argv, "--approved-roles") ?? env.PILOTSWARM_STORE_APPROVED_ROLES),
                deniedRoles: list(arg(argv, "--denied-roles") ?? env.PILOTSWARM_STORE_DENIED_ROLES),
                registry,
                ...((arg(argv, "--fencing-token") ?? env.PILOTSWARM_STORE_FENCING_TOKEN) !== undefined
                    ? { lease: { token: String(arg(argv, "--fencing-token") ?? env.PILOTSWARM_STORE_FENCING_TOKEN) } } : {}),
                dryRun: argv.includes("--dry-run"),
            });
            console.log(JSON.stringify(result, null, 2));
            return 0;
        }
        console.error("usage: pilotswarm-store status | init | migrate --approved-roles <roles> [--denied-roles <roles>] [--identities <module>] [--fencing-token <n>] [--dry-run]");
        return 1;
    } catch (error) {
        const code = String((error as { code?: unknown })?.code ?? "");
        console.error(String((error as Error)?.message ?? error));
        return /^(STORE_|IDENTITY_)/.test(code) ? 2 : 1;
    }
}

const invokedPath = (() => { try { return process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : ""; } catch { return ""; } })();
if (invokedPath && import.meta.url === invokedPath) {
    main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
}
