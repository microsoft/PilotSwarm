/** Vitest globalSetup of each suite project: one model gateway for all its files (model-gateway.mjs). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { startModelGateway } from "./model-gateway.mjs";

export default async function setup(project) {
    const { PS_MODEL_PROVIDERS_PATH, PS_TEST_REAL_MODEL_STEP } = project.config.env;
    let catalog;
    try {
        catalog = JSON.parse(readFileSync(resolve(project.config.root, PS_MODEL_PROVIDERS_PATH), "utf8"));
    } catch {
        return undefined; // Without a catalog no test can call a model; preflightChecks reports that.
    }
    const upstreams = catalog.providers.map(provider => provider.baseUrl ?? null);
    const gateway = await startModelGateway({ upstreams, forward: PS_TEST_REAL_MODEL_STEP === "1" });
    project.provide("modelGateway", { url: gateway.url, catalog });
    return () => gateway.close();
}
