/** Vitest globalSetup of each suite project: one model gateway for all its files (model-gateway.mjs). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NATIVE_ROUTES, NATIVE_UPSTREAM, startModelGateway } from "./model-gateway.mjs";

export default async function setup(project) {
    const { PS_MODEL_PROVIDERS_PATH, PS_TEST_REAL_MODEL_STEP } = project.config.env;
    const catalogPath = resolve(project.config.root, PS_MODEL_PROVIDERS_PATH);
    let catalog;
    try {
        catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
    } catch (error) {
        // Never go on without the gateway: a worker would look for another catalog and reach its provider directly.
        throw new Error(`PS_MODEL_PROVIDERS_PATH names a model catalog that cannot be read (${catalogPath}): ${error.message}`);
    }
    const forward = PS_TEST_REAL_MODEL_STEP === "1";
    const upstreams = Object.fromEntries(Object.entries(NATIVE_ROUTES).map(([name, route]) => [route, process.env[name] || NATIVE_UPSTREAM]));
    catalog.providers.forEach((provider, index) => { upstreams[index] = provider.baseUrl ?? null; });
    const gateway = await startModelGateway({ upstreams, forward });
    project.provide("modelGateway", { url: gateway.url, catalog, forward, upstreams });
    return () => gateway.close();
}
