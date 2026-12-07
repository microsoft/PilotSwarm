// The portal and worker never run an old and a new pod side by side: each
// Deployment stops its old pods before it starts new ones, so an older build
// never serves Run-as-me token traffic while a newer one migrates.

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
    test(`${file} uses the Recreate strategy`, () => {
        const yaml = readFileSync(join(REPO_ROOT, file), "utf8");
        assert.match(yaml, /^kind: Deployment\n(?:.*\n)*?^spec:\n(?:  .*\n)*?  strategy:\n    type: Recreate\n/m);
        assert.doesNotMatch(yaml, /rollingUpdate/);
    });
}
