// Run-as-me rollback floor.
//
// A worker or portal built before the identity fences has no Run-as-me guard:
// it would serve user-mode sessions with the cluster identity, and its
// migrator does not reject a newer schema. Old images cannot be changed, so
// the deploy script refuses to publish a worker or portal image unless the
// registry image itself proves it is at or above the floor:
//
//   - the manifests pin the image by registry digest, never by a mutable tag;
//   - an image built in this run must also be pushed in this run, and the tag
//     must still resolve to the digest that push reported;
//   - the image config must carry IMAGE_REVISION_LABEL (set by the build), and
//     that source commit must contain IDENTITY_ROLLBACK_FLOOR_MARKER.
//
// The tag name and a local build are never proof. Only a single-platform
// image manifest is accepted: an index or manifest list could let a runtime
// select a child image that was never checked.
//
// The push step uploads the archive to a unique staging tag, runs this same
// registry check on that staging digest, and only then points the requested
// tag at the verified digest. A refused image never replaces a tag that an
// older, tag-only deployment may pull.

import { run } from "./common.mjs";

export const IDENTITY_ROLLBACK_FLOOR_MARKER = "deploy/identity-rollback-floor-agents";
export const IMAGE_REVISION_LABEL = "org.opencontainers.image.revision";

const FLOOR_SERVICES = new Set(["worker", "portal"]);
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FLOOR = "Run-as-me rollback floor";
// Image manifest media type -> the image config media type it must carry.
const IMAGE_MANIFESTS = new Map([
  ["application/vnd.oci.image.manifest.v1+json", "application/vnd.oci.image.config.v1+json"],
  ["application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.container.image.v1+json"],
]);

export function isFloorService(service) {
  return FLOOR_SERVICES.has(service);
}

export function identityRollbackFloorEnabled(service, env = {}) {
  const value = String(env.PILOTSWARM_IDENTITY_SESSIONS ?? "").trim().toLowerCase();
  return isFloorService(service) && (value === "1" || value === "true");
}

export function gitHasPath(sha, path) {
  return run("git", ["cat-file", "-e", `${sha}:${path}`], { capture: true, allowFail: true }).status === 0;
}

export function parsePushedDigest(output) {
  const match = /^Digest:\s*(sha256:[0-9a-f]{64})\s*$/m.exec(String(output ?? ""));
  return match ? match[1] : null;
}

// Registry reads through ORAS, with a registry config written by the caller.
export function orasRegistry(registryConfig) {
  const oras = (args) => run("oras", [...args, "--registry-config", registryConfig], { capture: true }).stdout;
  return {
    descriptor: (ref) => JSON.parse(oras(["manifest", "fetch", "--descriptor", ref])),
    manifest: (ref) => JSON.parse(oras(["manifest", "fetch", ref])),
    config: (ref) => JSON.parse(oras(["manifest", "fetch-config", ref])),
  };
}

// Returns the digest-pinned image reference for the manifests, or null for a
// service the floor does not cover. Throws when the image is not proven.
export function verifyDeployImage({
  service, repository, imageTag, built, pushedDigest, registry, hasMarker = gitHasPath,
}) {
  if (!FLOOR_SERVICES.has(service)) return null;
  if (built && !pushedDigest) {
    throw new Error(
      `${FLOOR}: ${service}:${imageTag} was built in this run but not pushed. A local build does not prove `
      + "which registry image the manifests deploy. Run the push step in the same run.",
    );
  }
  const tagRef = `${repository}:${imageTag}`;
  const digest = verifyRegistryImage({ service, ref: tagRef, repository, registry, hasMarker });
  if (pushedDigest && digest !== pushedDigest) {
    throw new Error(`${FLOOR}: ${tagRef} now resolves to ${digest}, not the digest this run pushed (${pushedDigest}).`);
  }
  return `${tagRef}@${digest}`;
}

// Checks the image the registry holds at ref and returns its digest. The
// image must be one single-platform image manifest whose body matches its
// descriptor, and its config must prove the floor. Throws otherwise.
export function verifyRegistryImage({ service, ref, repository, registry, hasMarker = gitHasPath }) {
  const descriptor = registry.descriptor(ref);
  const digest = descriptor?.digest;
  if (!DIGEST.test(String(digest ?? ""))) {
    throw new Error(`${FLOOR}: could not read the registry digest of ${ref}.`);
  }
  const pinned = `${ref}@${digest}`;
  const configType = IMAGE_MANIFESTS.get(descriptor.mediaType);
  if (!configType) {
    throw new Error(
      `${FLOOR}: ${pinned} is ${descriptor.mediaType ?? "an unknown media type"}, not a single-platform image `
      + "manifest. Image indexes and manifest lists are refused. Build a single-platform image with no attestations.",
    );
  }
  const body = registry.manifest(`${repository}@${digest}`);
  if (body?.mediaType !== descriptor.mediaType) {
    throw new Error(`${FLOOR}: the manifest body of ${pinned} does not match its descriptor media type ${descriptor.mediaType}.`);
  }
  if (body.manifests !== undefined || body.config?.mediaType !== configType || !DIGEST.test(String(body.config?.digest ?? ""))) {
    throw new Error(`${FLOOR}: ${pinned} is not a single-platform image manifest with an image config.`);
  }
  const labels = registry.config(`${repository}@${digest}`)?.config?.Labels ?? {};
  requireFloorRevision({ service, image: pinned, labels, hasMarker });
  return digest;
}

function requireFloorRevision({ service, image, labels, hasMarker }) {
  const sha = labels?.[IMAGE_REVISION_LABEL];
  if (!/^[0-9a-f]{40}$/.test(String(sha ?? ""))) {
    throw new Error(
      `${FLOOR}: ${image} has no source revision (${IMAGE_REVISION_LABEL}). `
      + "Deploy an image built by this deploy script at or above the floor.",
    );
  }
  if (!hasMarker(sha, IDENTITY_ROLLBACK_FLOOR_MARKER)) {
    throw new Error(
      `Image ${image} is below the ${FLOOR}: its source commit ${sha} does not contain `
      + `${IDENTITY_ROLLBACK_FLOOR_MARKER}. An older ${service} would serve Run-as-me sessions with the `
      + "cluster identity. Deploy an image built from a commit at or above the floor.",
    );
  }
}
