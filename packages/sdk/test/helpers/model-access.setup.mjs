/**
 * Vitest setup file of each suite project: the test file's requests to a real
 * model go to the project's gateway (model-gateway.mjs). Its model catalog
 * names the gateway in place of each provider that has a base URL, and
 * COPILOT_API_URL does the same for the Copilot runtime's own requests to
 * GitHub Copilot. A test whose model request was refused fails and names the
 * refusal, also when its own checks passed. A test that failed while its
 * requests waited for the provider's token limit says that too.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, afterEach, expect, inject } from "vitest";
import { behindGateway, catalogBehindGateway, NATIVE_ROUTES } from "./model-gateway.mjs";

/**
 * Not fetch(): it keeps the connection and a timer in the test process, and a test may count timers or replace fetch.
 */
const readJson = (url) => new Promise((resolve, reject) => {
    get(url, { agent: false }, async (response) => {
        try {
            const chunks = [];
            for await (const chunk of response) chunks.push(chunk);
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
            reject(error);
        }
    }).on("error", reject);
});

const gateway = inject("modelGateway");
const file = relative("test/local", expect.getState().testPath).replace(/\.test\.js$/, "").replace(/[^A-Za-z0-9_-]+/g, "_");
const dir = mkdtempSync(join(tmpdir(), "ps-model-access-"));
const catalogPath = join(dir, "model-providers.json");
writeFileSync(catalogPath, JSON.stringify(catalogBehindGateway(gateway.catalog, { ...gateway, file })), { mode: 0o600 });
process.env.PS_MODEL_PROVIDERS_PATH = catalogPath;
process.env.MODEL_PROVIDERS_PATH = catalogPath;
process.env.PS_TEST_MODEL_GATEWAY_URL = gateway.url;
for (const [name, route] of Object.entries(NATIVE_ROUTES)) {
    process.env[name] = behindGateway(gateway.url, file, route, gateway.upstreams[route]);
}

const LONG_WAIT_MS = 10_000;

afterEach(async ({ task }) => {
    const { refusals, longestWaitMs } = await readJson(`${gateway.url}/report/${file}`);
    if (refusals.length === 0) {
        if (task.result?.state !== "fail" || longestWaitMs < LONG_WAIT_MS) return;
        throw new Error(`MODEL REQUEST WAITED: while this test ran, one of its requests waited ${Math.round(longestWaitMs / 1000)} seconds for room in the provider's token limit.`);
    }
    const reasons = [...new Set(refusals.map(({ status, message }) => `${status ?? "no status"}: ${message}`))];
    throw new Error(`MODEL REQUEST REFUSED (${refusals.length} while this test ran). ${reasons.join(" | ")}`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
