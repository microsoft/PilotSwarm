/**
 * `pilotswarm identity …` — owner-only identity-session admin operations (WO-SEC-14).
 *
 *   pilotswarm identity rotate-facts-store --facts-schema <schema> [--store <postgres-url>] [--json]
 *
 * Rotates the facts store identity: a new store id bound to the live server, every readiness row
 * pending, and every registered catalog rebound. Run it after every clone or restore of the facts
 * database, before serving traffic (docs/developer/deploy/identity-store-rotation.md).
 *
 * Direct mode only: the operator's own database connection (--store or DATABASE_URL) is the owner
 * credential. There is no Web API path; --api-url / PILOTSWARM_API_URL is refused.
 */

import { rotateIdentityFactsStore, IDENTITY_ADMIN_REQUIRED } from "pilotswarm-sdk";

const HELP = `
pilotswarm identity — owner-only identity-session administration

USAGE
  pilotswarm identity rotate-facts-store --facts-schema <schema> [--store <postgres-url>] [--json]

  Writes a new facts store id bound to this server, moves every identity readiness row to
  pending and rebinds the registered session catalogs. Reads and identity admission stay
  closed until each facts store reconciles again. Run it after every clone or restore of the
  facts database, before serving traffic.

  Direct mode only: --store <postgres-url> or DATABASE_URL. The Web API cannot rotate.
`.trim();

function parseArgs(argv) {
    const flags = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--facts-schema") flags.factsSchema = argv[++i];
        else if (arg === "--store") flags.store = argv[++i];
        else if (arg === "--api-url") flags.apiUrl = argv[++i];
        else if (arg === "--json") flags.json = true;
        else if (arg === "--help" || arg === "-h") flags.help = true;
        else positional.push(arg);
    }
    return { flags, positional };
}

export async function runIdentityCommand(argv) {
    const { flags, positional } = parseArgs(argv);
    const sub = positional[0];
    if (!sub || flags.help) {
        console.log(HELP);
        return sub || flags.help ? 0 : 1;
    }
    if (sub !== "rotate-facts-store") {
        console.error(`[pilotswarm] Unknown identity command: ${sub}\n`);
        console.error(HELP);
        return 1;
    }
    const store = String(flags.store || "").trim();
    const apiUrl = String(flags.apiUrl || process.env.PILOTSWARM_API_URL || "").trim();
    if (!store && apiUrl) {
        console.error(`[pilotswarm] ${IDENTITY_ADMIN_REQUIRED}: rotate-facts-store is owner-only and runs only with a direct `
            + "database connection; remote rotation is not available through the Web API");
        return 1;
    }
    const factsSchema = String(flags.factsSchema || "").trim();
    if (!factsSchema) {
        console.error("[pilotswarm] rotate-facts-store needs --facts-schema <schema>");
        return 1;
    }
    const connectionString = store || String(process.env.DATABASE_URL || "").trim();
    if (!connectionString) {
        console.error(`[pilotswarm] ${IDENTITY_ADMIN_REQUIRED}: rotate-facts-store needs --store <postgres-url> or DATABASE_URL`);
        return 1;
    }
    // The operator's direct database connection is the owner credential.
    const result = await rotateIdentityFactsStore({ isAdmin: true }, { connectionString, factsSchema });
    if (flags.json) {
        console.log(JSON.stringify(result));
    } else {
        console.log(`Rotated facts store "${factsSchema}": new store id ${result.storeId}; `
            + `${result.pending} readiness row(s) pending a fresh reconcile; `
            + `catalogs rebound: ${result.rebound.length ? result.rebound.join(", ") : "none"}.`);
    }
    return 0;
}
