// Run-as-me rollback floor: a worker or portal image built from a commit that
// predates the identity fences would serve user-mode sessions with the cluster
// identity, so the deploy script refuses to publish one. The proof is the
// registry image itself (its digest and the source revision in its config),
// never the tag name or a local build.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  IDENTITY_ROLLBACK_FLOOR_MARKER,
  IMAGE_REVISION_LABEL,
  identityRollbackFloorEnabled,
  parsePushedDigest,
  verifyDeployImage,
} from "../lib/rollback-floor.mjs";
import {
  BELOW_FLOOR_SHA,
  DOCKER_IMAGE_TYPE,
  DOCKER_LIST_TYPE,
  IMAGE_TYPE,
  INDEX_TYPE,
  ROLLBACK_FLOOR_REJECTIONS,
  childManifest as child,
} from "./rollback-floor-rejections.mjs";

const REPO = "test.azurecr.io/pilotswarm-worker";
const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;
const FLOOR_SHA = "1".repeat(40);

test("rollback floor is off by default and opt-in for worker or portal identity deployments", () => {
  assert.equal(identityRollbackFloorEnabled("worker", {}), false);
  assert.equal(identityRollbackFloorEnabled("portal", { PILOTSWARM_IDENTITY_SESSIONS: "0" }), false);
  assert.equal(identityRollbackFloorEnabled("repo-cache", { PILOTSWARM_IDENTITY_SESSIONS: "1" }), false);
  assert.equal(identityRollbackFloorEnabled("worker", { PILOTSWARM_IDENTITY_SESSIONS: "1" }), true);
  assert.equal(identityRollbackFloorEnabled("portal", { PILOTSWARM_IDENTITY_SESSIONS: "true" }), true);
});

const imageBody = (mediaType = IMAGE_TYPE) => ({
  schemaVersion: 2, mediaType,
  config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: OTHER, size: 1 }, layers: [],
});

function registry({ digest = DIGEST, revision = FLOOR_SHA, mediaType = IMAGE_TYPE, body } = {}) {
  const calls = [];
  return {
    calls,
    descriptor(ref) { calls.push(["descriptor", ref]); return { mediaType, digest, size: 1 }; },
    manifest(ref) { calls.push(["manifest", ref]); return body ?? imageBody(mediaType); },
    config(ref) {
      calls.push(["config", ref]);
      return { config: { Labels: revision ? { [IMAGE_REVISION_LABEL]: revision } : {} } };
    },
  };
}
const atFloor = (sha, path) => sha === FLOOR_SHA && path === IDENTITY_ROLLBACK_FLOOR_MARKER;
const readsConfig = (reg) => reg.calls.some(([op]) => op === "config");

// The checks below do not depend on which floor-covered service is deployed,
// so they run once, as the worker. Both services are covered by the
// per-service tests that follow.
const verify = (reg, { imageTag = "prod-abc1234", built = false, pushedDigest = null } = {}) => verifyDeployImage({
  service: "worker", repository: REPO, imageTag, built, pushedDigest, registry: reg, hasMarker: atFloor,
});

test("parsePushedDigest reads the digest the registry reported for the upload", () => {
  assert.equal(parsePushedDigest(`Copied [oci-layout] x => [registry] y\nDigest: ${DIGEST}\n`), DIGEST);
  assert.equal(parsePushedDigest("Copied without a digest"), null);
});

for (const service of ["worker", "portal"]) {
  test(`${service}: a local build that was not pushed in the same run is refused`, () => {
    const reg = registry();
    assert.throws(() => verifyDeployImage({
      service, repository: REPO, imageTag: "prod-abc1234", built: true, pushedDigest: null,
      registry: reg, hasMarker: atFloor,
    }), /built in this run but not pushed/);
    assert.deepEqual(reg.calls, []);
  });

  test(`${service}: a pushed image is pinned to the exact digest the push reported`, () => {
    const reg = registry();
    const image = verifyDeployImage({
      service, repository: REPO, imageTag: "prod-abc1234", built: true, pushedDigest: DIGEST,
      registry: reg, hasMarker: atFloor,
    });
    assert.equal(image, `${REPO}:prod-abc1234@${DIGEST}`);
    assert.deepEqual(reg.calls, [
      ["descriptor", `${REPO}:prod-abc1234`], ["manifest", `${REPO}@${DIGEST}`], ["config", `${REPO}@${DIGEST}`],
    ]);
  });

  test(`${service}: an image below the floor is refused`, () => {
    assert.throws(() => verifyDeployImage({
      service, repository: REPO, imageTag: "prod-abc1234", built: false, pushedDigest: null,
      registry: registry({ revision: BELOW_FLOOR_SHA }), hasMarker: atFloor,
    }), new RegExp(`below the Run-as-me rollback floor[\\s\\S]*An older ${service}`));
  });
}

test("a tag that no longer points at the pushed digest is refused", () => {
  assert.throws(() => verify(registry({ digest: OTHER }), { built: true, pushedDigest: DIGEST }), /not the digest this run pushed/);
});

test("a reused image is judged by its registry revision, not by its tag", () => {
  // The tag names a commit at the floor, but the registry image was built from an older one.
  assert.throws(() => verify(registry({ revision: BELOW_FLOOR_SHA }), { imageTag: `prod-${FLOOR_SHA.slice(0, 7)}` }),
    /below the Run-as-me rollback floor/);
  assert.equal(verify(registry(), { imageTag: "latest" }), `${REPO}:latest@${DIGEST}`);
});

test("an image with no registry digest is refused", () => {
  assert.throws(() => verify(registry({ digest: "" })), /registry digest/);
});

for (const { label, registry: shape, error, readsConfig: configRead } of ROLLBACK_FLOOR_REJECTIONS) {
  test(`${label} is refused${configRead ? "" : " before its config is read"}`, () => {
    const reg = registry(shape);
    assert.throws(() => verify(reg), error);
    if (!configRead) assert.ok(!readsConfig(reg));
  });
}

test("services that never serve sessions are not checked", () => {
  for (const service of ["repo-cache", "base-infra", "global-infra"]) {
    const reg = registry();
    assert.equal(verifyDeployImage({
      service, repository: REPO, imageTag: "latest", built: true, pushedDigest: null,
      registry: reg, hasMarker: () => { throw new Error("not called"); },
    }), null);
    assert.deepEqual(reg.calls, []);
  }
});

// Only a single-platform image manifest is accepted. An index, even one whose
// own platform image is at the floor, lets a runtime select another child
// that was never checked. These extend the shared rejections above.
test("a Docker manifest list is refused before its config is read", () => {
  const reg = registry({
    mediaType: DOCKER_LIST_TYPE,
    body: { schemaVersion: 2, mediaType: DOCKER_LIST_TYPE, manifests: [child(DOCKER_IMAGE_TYPE)] },
  });
  assert.throws(() => verify(reg), /Run-as-me rollback floor.*single-platform image manifest/);
  assert.ok(!readsConfig(reg));
});

test("other manifest bodies that do not match their descriptor media type are refused before the config is read", () => {
  for (const body of [
    imageBody(DOCKER_IMAGE_TYPE),
    { schemaVersion: 2, manifests: [child(IMAGE_TYPE)] },
  ]) {
    const reg = registry({ body });
    assert.throws(() => verify(reg), /Run-as-me rollback floor.*media type/);
    assert.ok(!readsConfig(reg));
  }
});

test("an image manifest with no image config, or with child manifests, is refused", () => {
  for (const body of [
    { schemaVersion: 2, mediaType: IMAGE_TYPE, layers: [] },
    { ...imageBody(), manifests: [child(IMAGE_TYPE)] },
    { ...imageBody(), config: { mediaType: "application/vnd.in-toto+json", digest: OTHER, size: 1 } },
  ]) {
    assert.throws(() => verify(registry({ body })), /Run-as-me rollback floor/);
  }
});

test("a Docker image manifest at the floor is accepted", () => {
  const body = { ...imageBody(DOCKER_IMAGE_TYPE), config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: OTHER, size: 1 } };
  assert.equal(verify(registry({ mediaType: DOCKER_IMAGE_TYPE, body })), `${REPO}:prod-abc1234@${DIGEST}`);
});
