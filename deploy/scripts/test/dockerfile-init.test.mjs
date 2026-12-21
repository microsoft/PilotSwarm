// Regression test for issue #188: the worker and portal production images must
// install tini in their runtime stage and run it as PID 1 in ENTRYPOINT so
// killed orphaned processes are reaped instead of accumulating as zombies.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readRuntimeStage(name) {
  const raw = readFileSync(join(REPO_ROOT, "deploy", name), "utf8");
  const withoutComments = raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const stages = withoutComments.split(/^FROM\s+/m).slice(1);
  assert.ok(stages.length >= 1, `${name} must declare at least one FROM stage`);
  return stages[stages.length - 1];
}

function collapseLineContinuations(src) {
  return src.replace(/\\\r?\n/g, " ");
}

test("Dockerfile.worker installs tini in the runtime stage and runs it as PID 1", () => {
  const runtime = readRuntimeStage("Dockerfile.worker");
  assert.match(
    collapseLineContinuations(runtime),
    /(?:^|&&)\s*apt-get\s+install\b[^&\n]*\btini\b/m,
    "Dockerfile.worker runtime stage must install tini",
  );
  assert.match(
    runtime,
    /^ENTRYPOINT \["tini", "--", "node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]$/m,
    "Dockerfile.worker ENTRYPOINT must run node under tini -- with telemetry preload",
  );
});

test("Dockerfile.portal installs tini in the runtime stage and runs it as PID 1", () => {
  const runtime = readRuntimeStage("Dockerfile.portal");
  assert.match(
    collapseLineContinuations(runtime),
    /(?:^|&&)\s*apt-get\s+install\b[^&\n]*\btini\b/m,
    "Dockerfile.portal runtime stage must install tini",
  );
  assert.match(
    runtime,
    /^ENTRYPOINT \["tini", "--", "node", "packages\/app\/web\/server\.js"\]$/m,
    "Dockerfile.portal ENTRYPOINT must run node packages/app/web/server.js under tini --",
  );
});
