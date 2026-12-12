import { test } from "node:test";
import assert from "node:assert/strict";

import { dockerBuildInvocation } from "../lib/build-image.mjs";

const baseInput = {
  localTag: "example-worker:test",
  dockerfileAbs: "C:\\repo\\deploy\\Dockerfile.worker",
};

test("docker build uses the Dockerfile registry default when no override is configured", () => {
  const invocation = dockerBuildInvocation(baseInput);

  assert.equal(invocation.args.includes("--build-arg"), false);
  assert.deepEqual(invocation.envOverrides, {});
});

test("docker build forwards an optional npm registry without placing its URL in arguments", () => {
  const registry = "https://registry.example.test/npm/";
  const invocation = dockerBuildInvocation({
    ...baseInput,
    npmRegistry: `  ${registry}  `,
  });

  assert.deepEqual(
    invocation.args.slice(-3),
    ["--build-arg", "NPM_REGISTRY", invocation.args.at(-1)],
  );
  assert.equal(invocation.args.includes(registry), false);
  assert.deepEqual(invocation.envOverrides, { NPM_REGISTRY: registry });
});

test("docker build labels the image with its source commit", () => {
  const revision = "c".repeat(40);
  const { args } = dockerBuildInvocation({ ...baseInput, revision, identityRollbackFloor: true });
  const at = args.indexOf("--label");
  assert.equal(args[at + 1], `org.opencontainers.image.revision=${revision}`);
});

test("docker build keeps the main attestation defaults without the identity rollback floor", () => {
  const { args } = dockerBuildInvocation(baseInput);
  assert.equal(args.includes("--provenance=false"), false);
  assert.equal(args.includes("--sbom=false"), false);
  assert.equal(args.includes("--label"), false);
});

test("docker build produces a single-platform image with no attestations for the identity rollback floor", () => {
  const { args } = dockerBuildInvocation({ ...baseInput, identityRollbackFloor: true });
  assert.ok(args.includes("--provenance=false"));
  assert.ok(args.includes("--sbom=false"));
});
