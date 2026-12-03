/**
 * `pilotswarm identity …` — owner-only identity-session admin operations (WO-SEC-14).
 *
 *   pilotswarm identity rotate-facts-store --facts-schema <schema> --cms-schema <schema> [--store <postgres-url>] [--json]
 *   pilotswarm identity set-deployment --facts-schema <schema> --cms-schema <schema> --flag on|off [--pin <entry>] [--store <postgres-url>]
 *   pilotswarm identity reconcile --facts-schema <schema> [--store <postgres-url>] [--json]
 *   pilotswarm identity classify-never-held --facts-schema <schema> [--store <postgres-url>]
 *
 * Rotates the facts store identity: a new store id bound to the live server, every readiness row
 * pending, and the configured catalog (--cms-schema, WO-SEC-16) rebound; other catalogs stay
 * refused. Run it after every clone or restore of the facts
 * database, before serving traffic (docs/developer/deploy/identity-store-rotation.md).
 *
 * Direct mode only: the operator's own database connection (--store or DATABASE_URL). The database
 * role decides (WO-SEC-15): only the owner of the identity tables or a member of the
 * pilotswarm_identity_admin role may rotate; any other role is refused (IDENTITY_ADMIN_REQUIRED).
 * There is no Web API path; --api-url / PILOTSWARM_API_URL is refused. The new deployment pin
 * (PILOTSWARM_IDENTITY_FACTS_STORE_PIN entry) is printed: facts reads stay closed until it is set.
 */

import {
    rotateIdentityFactsStore,
    setIdentityFactsDeployment,
    reconcileIdentityFacts,
    classifyIdentityFactsNeverHeld,
    IDENTITY_ADMIN_REQUIRED,
} from "pilotswarm-sdk";

const HELP = `
pilotswarm identity — owner-only identity-session administration

USAGE
  pilotswarm identity rotate-facts-store --facts-schema <schema> --cms-schema <schema> [--store <postgres-url>] [--json]

  Writes a new facts store id bound to this server, moves every identity readiness row to
  pending and rebinds the configured session catalog (--cms-schema) only; other catalogs keep
  their old binding and stay refused until their own rotation. Reads and identity admission stay
  closed until each facts store reconciles again. Run it after every clone or restore of the
  facts database, before serving traffic, then set the printed pin entry in
  PILOTSWARM_IDENTITY_FACTS_STORE_PIN (deployment config) for every worker and portal.

  pilotswarm identity set-deployment --facts-schema <schema> --cms-schema <schema> --flag on|off [--pin <entry>] [--store <postgres-url>]

  Records the trusted deployment binding of the facts store (WO-SEC-17): the identity flag, the
  one approved session catalog and the pin entry (PILOTSWARM_IDENTITY_FACTS_STORE_PIN format; it
  must match the live store). Every facts statement checks it; without it every facts statement
  refuses (IDENTITY_FACTS_DEPLOYMENT_UNSET).

  pilotswarm identity reconcile --facts-schema <schema> [--store <postgres-url>] [--json]

  Reconciles the approved pair and marks its readiness in one trusted transaction, using the
  catalog, pin and flag of the stored deployment binding. Workers never reconcile.

  pilotswarm identity classify-never-held --facts-schema <schema> [--store <postgres-url>]

  Records, once, that the facts store never held identity data. Until then it counts as held:
  flag-off managed reads refuse (IDENTITY_FACTS_STORE_UNCLASSIFIED). The database refuses a store
  with any trace of identity data (IDENTITY_FACTS_STORE_HELD).

  Direct mode only: --store <postgres-url> or DATABASE_URL, connecting as the owner of the
  identity tables or a member of the pilotswarm_identity_admin role. The Web API cannot rotate.
`.trim();

function parseArgs(argv) {
    const flags = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--facts-schema") flags.factsSchema = argv[++i];
        else if (arg === "--cms-schema") flags.cmsSchema = argv[++i];
        else if (arg === "--store") flags.store = argv[++i];
        else if (arg === "--flag") flags.flag = argv[++i];
        else if (arg === "--pin") flags.pin = argv[++i];
        else if (arg === "--api-url") flags.apiUrl = argv[++i];
        else if (arg === "--json") flags.json = true;
        else if (arg === "--help" || arg === "-h") flags.help = true;
        else positional.push(arg);
    }
    return { flags, positional };
}

const MAINTENANCE_COMMANDS = new Set(["rotate-facts-store", "set-deployment", "reconcile", "classify-never-held"]);

export async function runIdentityCommand(argv) {
    const { flags, positional } = parseArgs(argv);
    const sub = positional[0];
    if (!sub || flags.help) {
        console.log(HELP);
        return sub || flags.help ? 0 : 1;
    }
    if (!MAINTENANCE_COMMANDS.has(sub)) {
        console.error(`[pilotswarm] Unknown identity command: ${sub}\n`);
        console.error(HELP);
        return 1;
    }
    const store = String(flags.store || "").trim();
    const apiUrl = String(flags.apiUrl || process.env.PILOTSWARM_API_URL || "").trim();
    if (!store && apiUrl) {
        console.error(`[pilotswarm] ${IDENTITY_ADMIN_REQUIRED}: ${sub} is owner-only and runs only with a direct `
            + "database connection; remote rotation is not available through the Web API");
        return 1;
    }
    const factsSchema = String(flags.factsSchema || "").trim();
    if (!factsSchema) {
        console.error(`[pilotswarm] ${sub} needs --facts-schema <schema>`);
        return 1;
    }
    const connectionString = store || String(process.env.DATABASE_URL || "").trim();
    if (!connectionString) {
        console.error(`[pilotswarm] ${IDENTITY_ADMIN_REQUIRED}: ${sub} needs --store <postgres-url> or DATABASE_URL`);
        return 1;
    }
    if (sub === "classify-never-held") {
        const state = await classifyIdentityFactsNeverHeld({ connectionString, factsSchema });
        console.log(`Facts store "${factsSchema}" classified: ${state}.`);
        return 0;
    }
    if (sub === "reconcile") {
        const state = await reconcileIdentityFacts({ connectionString, factsSchema });
        console.log(flags.json ? JSON.stringify({ state }) : `Facts store "${factsSchema}" readiness: ${state}.`);
        return state === "ready" ? 0 : 1;
    }
    const cmsSchema = String(flags.cmsSchema || "").trim();
    if (!cmsSchema) {
        console.error(`[pilotswarm] ${sub} needs --cms-schema <schema> (the configured session catalog)`);
        return 1;
    }
    if (sub === "set-deployment") {
        const flag = String(flags.flag || "").trim().toLowerCase();
        if (flag !== "on" && flag !== "off") {
            console.error("[pilotswarm] set-deployment needs --flag on|off");
            return 1;
        }
        const pin = String(flags.pin || "").trim() || null;
        await setIdentityFactsDeployment({ connectionString, factsSchema, cmsSchema, pin, flag: flag === "on" });
        console.log(`Recorded the deployment binding of facts store "${factsSchema}": catalog ${cmsSchema}, `
            + `identity flag ${flag}, ${pin ? "pinned" : "no pin"}.`);
        return 0;
    }
    // The operator's direct database connection; its database role is the authority.
    const result = await rotateIdentityFactsStore({ isAdmin: true }, { connectionString, factsSchema, cmsSchema });
    if (flags.json) {
        console.log(JSON.stringify(result));
    } else {
        console.log(`Rotated facts store "${factsSchema}": new store id ${result.storeId}; `
            + `${result.pending} readiness row(s) pending a fresh reconcile; `
            + `catalogs rebound: ${result.rebound.length ? result.rebound.join(", ") : "none"}.`);
        if (result.pin) {
            console.log(`Set this entry in PILOTSWARM_IDENTITY_FACTS_STORE_PIN (replacing the old entry for "${factsSchema}") `
                + `before serving traffic:\n  ${result.pin}`);
        } else {
            console.log("The pin could not be computed over this connection (no server address); compute it over TCP "
                + "with identityFactsStorePin() and set it in PILOTSWARM_IDENTITY_FACTS_STORE_PIN before serving traffic.");
        }
    }
    return 0;
}
