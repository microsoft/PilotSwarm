// Identity-specific rollout constraints belong to an opt-in overlay. The
// reusable PilotSwarm manifests preserve their existing strategy by default.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const DEPLOYMENTS = [
    "deploy/providers/azure/gitops/worker/base/deployment.yaml",
    "deploy/providers/azure/gitops/portal/base/deployment.yaml",
    "deploy/k8s/worker-deployment.yaml",
    "deploy/k8s/portal-deployment.yaml",
];

for (const file of DEPLOYMENTS) {
    test(`${file} preserves the default rollout strategy`, () => {
        const yaml = readFileSync(join(REPO_ROOT, file), "utf8");
        assert.doesNotMatch(yaml, /type:\s*Recreate/);
    });
}
