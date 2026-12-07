#!/usr/bin/env node
/**
 * Read-only check of who can reach the fact tables, before an upgrade and
 * before reopening service.
 *
 * Prints every login, and every role with an open backend, with effective
 * access to the facts schema (table or column privileges through any role it
 * can become, EXECUTE on a SECURITY DEFINER routine by exact signature, schema
 * ownership, membership of the table owner), views or routines outside the
 * schema that depend on a fact table, and open backends. Exits 1 when any
 * role other than a superuser, the table owner, or a publisher holding only
 * facts_publish_skill_v2(text, jsonb, text[]) has access, when the runtime
 * login is a superuser or has BYPASSRLS, or when a backend of another role
 * that is a superuser or has access is still open. The last two checks run
 * with PILOTSWARM_IDENTITY_SESSIONS on, as in the store, which refuses to
 * start in each of these cases too.
 *
 * Usage:
 *   node scripts/facts-access-preflight.mjs
 *
 * Reads DATABASE_URL, PILOTSWARM_IDENTITY_SESSIONS and PILOTSWARM_FACTS_SCHEMA
 * (default pilotswarm_facts).
 * Needs a built SDK (npm run build).
 */
const url = process.env.DATABASE_URL;
if (!url) {
    console.error("DATABASE_URL is not set.");
    process.exit(2);
}
const schema = process.env.PILOTSWARM_FACTS_SCHEMA || "pilotswarm_facts";

const { FACTS_ACCESS_INVENTORY_SQL, FACTS_FENCE_VIOLATIONS_SQL, FACTS_DRAIN_SQL } = await import(
    new URL("../packages/sdk/dist/facts-migrations.js", import.meta.url).href
);
const { default: pg } = await import("pg");
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
    const { rows: inventory } = await client.query(FACTS_ACCESS_INVENTORY_SQL, [schema]);
    const { rows: violations } = await client.query(FACTS_FENCE_VIOLATIONS_SQL, [schema]);
    if (inventory.length === 0) console.log(`${schema}: no fact tables yet.`);
    for (const r of inventory) {
        const bad = violations.some((v) => v.role_name === r.role_name && v.access === r.access);
        console.log(`${bad ? "REFUSE" : "ok    "}  ${r.role_name}  ${r.access}  backends=[${r.backend_pids.join(",")}]`);
    }
    const identity = ["1", "true"].includes(String(process.env.PILOTSWARM_IDENTITY_SESSIONS ?? "").trim().toLowerCase());
    const { rows: undrained } = identity ? await client.query(FACTS_DRAIN_SQL, [schema]) : { rows: [] };
    for (const r of undrained) console.log(`REFUSE  ${r.role_name}  ${r.access}  backends=[${r.backend_pids.join(",")}]`);
    if (violations.length > 0 || undrained.length > 0) {
        console.log(`\n${violations.length + undrained.length} problem(s): revoke that access and end those backends before the upgrade or reopening.`);
        process.exitCode = 1;
    }
} finally {
    await client.end();
}
