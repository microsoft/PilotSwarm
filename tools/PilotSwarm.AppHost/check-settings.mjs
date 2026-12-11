#!/usr/bin/env node
// The AppHost's `settings` resource: checks the values entered for the Aspire
// parameters before the workers and portal start. Fix a value in the dashboard
// (or with `aspire secret set Parameters:<name> <value>`), then restart the AppHost.
import { validateParameters } from "./database-mode.mjs";

const errors = validateParameters(process.argv[2] === "remote" ? {
    machineName: process.env.PS_MACHINE_NAME ?? "",
    remoteDatabaseUrl: process.env.PS_REMOTE_DATABASE_URL ?? "",
    auth: process.env.PS_REMOTE_AUTH,
    duroxideDatabaseUrl: process.env.PS_DUROXIDE_DATABASE_URL,
} : { localDatabaseUrl: process.env.PS_LOCAL_DATABASE_URL ?? "" });
if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exit(1);
}
console.log("Settings are valid.");
