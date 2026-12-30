// The complete local suite in two steps (scripts/run-tests.sh). First the files that need no real model, eight at a time.
// Then the files of test/real-model-files.json, a few at a time, because they share one provider's token limit.
// A direct `vitest run <file>` uses vitest.config.js and needs neither step.
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { placePass } from "./test/helpers/place/plugin.mjs";
import base from "./vitest.config.js";

/** How many files of the real-model step run at once. */
export const REAL_MODEL_WORKERS = 2;
export const realModelFiles = JSON.parse(readFileSync(new URL("./test/real-model-files.json", import.meta.url), "utf8")).files;

const step = (name, groupOrder, overrides) => ({
    plugins: base.plugins,
    test: {
        ...base.test,
        name,
        sequence: { groupOrder },
        globalSetup: ["./test/helpers/model-access.global.mjs"],
        setupFiles: ["./test/helpers/model-access.setup.mjs", ...base.test.setupFiles],
        ...overrides,
        env: { ...base.test.env, ...overrides.env },
    },
});

export default defineConfig({
    test: {
        projects: [
            step("local", 0, { exclude: [...realModelFiles, ...placePass().exclude], env: { PS_TEST_REAL_MODEL_STEP: "0" } }),
            step("real-model", 1, {
                include: realModelFiles,
                exclude: placePass().exclude,
                maxWorkers: Math.min(REAL_MODEL_WORKERS, base.test.maxWorkers),
                env: { PS_TEST_REAL_MODEL_STEP: "1" },
            }),
        ],
    },
});
