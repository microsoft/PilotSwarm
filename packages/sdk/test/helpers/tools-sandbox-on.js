/**
 * Import this file (no names needed) in a test of sandboxes: it turns the feature flag "Tool sandboxes"
 * on for the cluster of every schema that the test migrates, as an administrator would. The flag is off
 * after the migration; tools-sandbox-opt-in-pg.test.js covers that state and does not import this file.
 * A catalog never installs its own store, so an absent schema is installed first, as a store job would.
 */
import { PgSessionCatalog } from "../../src/cms.ts";
import { ensureTestCatalogSchema } from "./local-env.js";
import { PgSessionCatalog as BuiltPgSessionCatalog } from "../../dist/cms.js";

for (const Catalog of [PgSessionCatalog, BuiltPgSessionCatalog]) {
    const initialize = Catalog.prototype.initialize;
    Catalog.prototype.initialize = async function initializeWithToolSandboxesOn() {
        await ensureTestCatalogSchema(this.sql.schema, { store: this.pool.options.connectionString });
        await initialize.call(this);
        // Only the row as migration 0123 wrote it: a test's own setting stays.
        await this.pool.query(
            `UPDATE "${this.sql.schema}".feature_flag_settings SET enabled = true
              WHERE feature_key = 'sessions.tools_sandbox' AND scope = 'cluster' AND NOT enabled AND updated_by = 'migration:0123'`,
        );
    };
}
