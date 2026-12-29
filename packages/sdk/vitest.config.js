import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { placePass } from "./test/helpers/place/plugin.mjs";
import { runtimeProviderFromEnv, vitestTimeouts } from "./test/helpers/time-scale.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configuredWorkers = Number(process.env.PS_TEST_MAX_WORKERS || "8");
const maxWorkers = Number.isInteger(configuredWorkers) && configuredWorkers > 0 ? configuredWorkers : 8;
// HorizonDB is about ten times slower than local PostgreSQL and its connects can stall, so its limits grow by the time scale.
const { testTimeout, hookTimeout } = vitestTimeouts(runtimeProviderFromEnv());
const testModelProvidersPath = path.join(__dirname, "test/fixtures/model-providers.test.json");

// PS_TEST_PLACE: every session that names no place runs its tools in a sandbox.
const { plugins, setupFiles } = placePass();

export default defineConfig({
    plugins,
    test: {
        setupFiles,
        include: ["test/local/**/*.test.js"],
        pool: "forks",
        maxWorkers,
        fileParallelism: true,
        testTimeout,
        hookTimeout,
        env: {
            RUST_LOG: "error",
            PS_MODEL_PROVIDERS_PATH: process.env.PS_MODEL_PROVIDERS_PATH || testModelProvidersPath,
            // Cap per-worker Postgres pool sizes for the test fleet. Production
            // defaults (duroxide 10 + cms 3 + facts 3 = 16 conns/worker) are sized
            // for throughput, but integration suites run many forks in parallel
            // (maxWorkers above), and the restart-heavy suites (chaos/reliability)
            // transiently hold old + new workers plus standalone validation
            // catalogs at once. At full parallelism that peak blows past Postgres'
            // connection ceiling → "sorry, too many clients already". Tests are
            // low-throughput against isolated schemas, so small pools are ample and
            // keep worst-case demand (≈ forks × workers × pool) well under the
            // server limit. Override by exporting these before running if needed.
            DUROXIDE_PG_POOL_MAX: process.env.DUROXIDE_PG_POOL_MAX || "6",
            PILOTSWARM_CMS_PG_POOL_MAX: process.env.PILOTSWARM_CMS_PG_POOL_MAX || "2",
            PILOTSWARM_FACTS_PG_POOL_MAX: process.env.PILOTSWARM_FACTS_PG_POOL_MAX || "2",
            // Workflow test mode is hidden unless PILOTSWARM_WORKFLOW_TEST_MODE=on (Workflow Simplified, spec 16). Its code
            // stays, and its tests keep running with the flag on; a deployment leaves it off.
            PILOTSWARM_WORKFLOW_TEST_MODE: process.env.PILOTSWARM_WORKFLOW_TEST_MODE || "on",
        },
    },
});
