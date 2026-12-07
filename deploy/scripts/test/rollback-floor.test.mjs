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
  parsePushedDigest,
  verifyDeployImage,
} from "../lib/rollback-floor.mjs";

const REPO = "test.azurecr.io/pilotswarm-worker";
const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;
const FLOOR_SHA = "1".repeat(40);
const OLD_SHA = "2".repeat(40);

const IMAGE_TYPE = "application/vnd.oci.image.manifest.v1+json";
const DOCKER_IMAGE_TYPE = "application/vnd.docker.distribution.manifest.v2+json";
const INDEX_TYPE = "application/vnd.oci.image.index.v1+json";
const DOCKER_LIST_TYPE = "application/vnd.docker.distribution.manifest.list.v2+json";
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

  test(`${service}: a tag that no longer points at the pushed digest is refused`, () => {
    assert.throws(() => verifyDeployImage({
      service, repository: REPO, imageTag: "prod-abc1234", built: true, pushedDigest: DIGEST,
      registry: registry({ digest: OTHER }), hasMarker: atFloor,
    }), /not the digest this run pushed/);
  });

  test(`${service}: a reused image is judged by its registry revision, not by its tag`, () => {
    // The tag names a commit at the floor, but the registry image was built from an older one.
    assert.throws(() => verifyDeployImage({
      service, repository: REPO, imageTag: `prod-${FLOOR_SHA.slice(0, 7)}`, built: false, pushedDigest: null,
      registry: registry({ revision: OLD_SHA }), hasMarker: atFloor,
    }), /below the Run-as-me rollback floor/);
    const image = verifyDeployImage({
      service, repository: REPO, imageTag: "latest", built: false, pushedDigest: null,
      registry: registry(), hasMarker: atFloor,
    });
    assert.equal(image, `${REPO}:latest@${DIGEST}`);
  });

  test(`${service}: an image with no source revision label, or no digest, is refused`, () => {
    assert.throws(() => verifyDeployImage({
      service, repository: REPO, imageTag: "prod-abc1234", built: false, pushedDigest: null,
      registry: registry({ revision: null }), hasMarker: atFloor,
    }), /no source revision/);
    assert.throws(() => verifyDeployImage({
      service, repository: REPO, imageTag: "prod-abc1234", built: false, pushedDigest: null,
      registry: registry({ digest: "" }), hasMarker: atFloor,
    }), /registry digest/);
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
// that was never checked.
for (const service of ["worker", "portal"]) {
  const verify = (reg) => verifyDeployImage({
    service, repository: REPO, imageTag: "prod-abc1234", built: false, pushedDigest: null,
    registry: reg, hasMarker: atFloor,
  });
  const child = (mediaType, os = "linux") => ({ mediaType, digest: OTHER, size: 1, platform: { architecture: "amd64", os } });

  test(`${service}: an image index or manifest list is refused before its config is read`, () => {
    for (const [mediaType, manifests] of [
      [INDEX_TYPE, [child(IMAGE_TYPE)]],
      [INDEX_TYPE, [child(INDEX_TYPE)]],
      [DOCKER_LIST_TYPE, [child(DOCKER_IMAGE_TYPE)]],
    ]) {
      const reg = registry({ mediaType, body: { schemaVersion: 2, mediaType, manifests } });
      assert.throws(() => verify(reg), /Run-as-me rollback floor.*single-platform image manifest/);
      assert.ok(!reg.calls.some(([op]) => op === "config"));
    }
  });

  test(`${service}: a manifest whose body does not match its descriptor media type is refused`, () => {
    for (const body of [
      imageBody(DOCKER_IMAGE_TYPE),
      { schemaVersion: 2, manifests: [child(IMAGE_TYPE)] },
      { schemaVersion: 2, mediaType: INDEX_TYPE, manifests: [child(INDEX_TYPE)] },
    ]) {
      const reg = registry({ body });
      assert.throws(() => verify(reg), /Run-as-me rollback floor.*media type/);
      assert.ok(!reg.calls.some(([op]) => op === "config"));
    }
  });

  test(`${service}: an image manifest with no image config, or with child manifests, is refused`, () => {
    for (const body of [
      { schemaVersion: 2, mediaType: IMAGE_TYPE, layers: [] },
      { ...imageBody(), manifests: [child(IMAGE_TYPE)] },
      { ...imageBody(), config: { mediaType: "application/vnd.in-toto+json", digest: OTHER, size: 1 } },
    ]) {
      assert.throws(() => verify(registry({ body })), /Run-as-me rollback floor/);
    }
  });

  test(`${service}: a Docker image manifest at the floor is accepted`, () => {
    const body = { ...imageBody(DOCKER_IMAGE_TYPE), config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: OTHER, size: 1 } };
    assert.equal(verify(registry({ mediaType: DOCKER_IMAGE_TYPE, body })), `${REPO}:prod-abc1234@${DIGEST}`);
  });
}
