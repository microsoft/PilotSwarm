// ToolsSandbox Unit 1: verify that the public TypeScript contract compiles cleanly
// for an external consumer and enforces all expected @ts-expect-error rejections.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const fixture = fileURLToPath(new URL("../types/tools-sandbox.ts", import.meta.url));

test("the ToolsSandbox public types compile and enforce all negative contract cases", () => {
    const run = spawnSync(process.execPath, [
        tsc, "--noEmit", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext",
        "--strict", "--esModuleInterop", "--skipLibCheck", fixture,
    ], { encoding: "utf8" });
    assert.equal(run.status, 0, `tsc failed:\n${run.stdout}${run.stderr}`);
});
