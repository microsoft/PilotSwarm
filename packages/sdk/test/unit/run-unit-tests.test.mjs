import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CHILD_PROCESS_TIMEOUT_MS, partitionUnitTests } from "../../scripts/run-unit-tests.mjs";

test("classifies direct and helper child_process imports separately from plain tests", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-unit-runner-"));
    try {
        fs.mkdirSync(path.join(root, "helpers"));
        fs.mkdirSync(path.join(root, "unit"));
        fs.writeFileSync(path.join(root, "helpers", "proc.mjs"), "import { spawn } from \"node:child_process\";\nexport const run = () => spawn;\n");
        const direct = path.join(root, "unit", "direct.test.mjs");
        const indirect = path.join(root, "unit", "indirect.test.mjs");
        const plain = path.join(root, "unit", "plain.test.mjs");
        fs.writeFileSync(direct, "import { spawnSync } from \"node:child_process\";\n");
        fs.writeFileSync(indirect, "import { run } from \"../helpers/proc.mjs\";\n");
        fs.writeFileSync(plain, "import assert from \"node:assert/strict\";\n");
        const result = partitionUnitTests([direct, indirect, plain], root);
        assert.equal(CHILD_PROCESS_TIMEOUT_MS, 12_000);
        assert.deepEqual(result.childProcess, [direct, indirect]);
        assert.deepEqual(result.regular, [plain]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
