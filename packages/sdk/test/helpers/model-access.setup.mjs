/**
 * Vitest setup file of each suite project: the test file's model catalog names
 * the project's gateway (model-gateway.mjs) in place of each provider that has
 * a base URL. A test whose model request was refused fails and names the
 * refusal, also when its own checks passed.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, afterEach, expect, inject } from "vitest";

const gateway = inject("modelGateway");
if (gateway) {
    const file = relative("test/local", expect.getState().testPath).replace(/\.test\.js$/, "").replace(/[^A-Za-z0-9_-]+/g, "_");
    const dir = mkdtempSync(join(tmpdir(), "ps-model-access-"));
    const catalogPath = join(dir, "model-providers.json");
    writeFileSync(catalogPath, JSON.stringify({
        ...gateway.catalog,
        providers: gateway.catalog.providers.map((provider, index) => (provider.baseUrl
            ? { ...provider, baseUrl: `${gateway.url}/m/${file}/${index}` } : provider)),
    }), { mode: 0o600 });
    process.env.PS_MODEL_PROVIDERS_PATH = catalogPath;
    process.env.MODEL_PROVIDERS_PATH = catalogPath;

    afterEach(async () => {
        const refusals = await (await fetch(`${gateway.url}/refusals/${file}`)).json();
        if (refusals.length === 0) return;
        const reasons = [...new Set(refusals.map(({ status, message }) => `${status ?? "no status"}: ${message}`))];
        throw new Error(`MODEL REQUEST REFUSED (${refusals.length} while this test ran). ${reasons.join(" | ")}`);
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
}
