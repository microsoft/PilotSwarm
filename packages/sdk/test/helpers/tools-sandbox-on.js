/**
 * Import this file (no names needed) in a test of sandboxes: it turns the feature flag "Tool sandboxes"
 * on for the cluster of every schema that the test migrates, as an administrator would. The flag is off
 * after the migration; tools-sandbox-opt-in-pg.test.js covers that state and does not import this file.
 */
import { PgSessionCatalog } from "../../src/cms.ts";
import "./prepared-stores.js";
import { PgSessionCatalog as BuiltPgSessionCatalog } from "../../dist/cms.js";

for (const Catalog of [PgSessionCatalog, BuiltPgSessionCatalog]) {
    const initialize = Catalog.prototype.initialize;
    Catalog.prototype.initialize = async function initializeWithToolSandboxesOn() {
        await initialize.call(this);
        // Only the row as migration 0123 wrote it: a test's own setting stays.
        await this.pool.query(
            `UPDATE "${this.sql.schema}".feature_flag_settings SET enabled = true
              WHERE feature_key = 'sessions.tools_sandbox' AND scope = 'cluster' AND NOT enabled AND updated_by = 'migration:0123'`,
        );
    };
}
