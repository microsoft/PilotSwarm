// NB5: compile packages/sdk/test/types/tools-sandbox-ui-fixtures.ts against
// the built public SDK entry point (dist/index.d.ts) so any UI fixture drift
// from the canonical ToolsSandbox contract fails the unit test suite.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const fixture = fileURLToPath(new URL("../types/tools-sandbox-ui-fixtures.ts", import.meta.url));

test("ToolsSandbox UI contract fixtures compile cleanly against built SDK types", () => {
    const run = spawnSync(process.execPath, [
        tsc, "--noEmit", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext",
        "--strict", "--esModuleInterop", "--skipLibCheck", fixture,
    ], { encoding: "utf8" });
    assert.equal(run.status, 0, `tsc failed:\n${run.stdout}${run.stderr}`);
});
