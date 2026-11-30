import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadExtensionModules } from "pilotswarm-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");

test("examples/devops-command-center worker modules conform to loadExtensionModules register(worker)", async () => {
    for (const rel of [
        "./examples/devops-command-center/worker-module.js",
        "./examples/devops-command-center/worker.js",
    ]) {
        const registered = [];
        const fakeWorker = {
            workerNodeId: "test-worker-0",
            registerTools(tools) {
                registered.push(...tools);
            },
        };
        const loaded = await loadExtensionModules(fakeWorker, [rel], { cwd: repoRoot });
        assert.deepEqual(loaded, [rel]);
        assert.ok(registered.length > 0, `${rel} must register DevOps tools`);
    }
});
