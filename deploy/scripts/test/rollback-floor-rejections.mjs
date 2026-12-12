// The five registry images the Run-as-me rollback floor refuses, shared by the
// verifier unit tests (rollback-floor.test.mjs) and the deploy CLI tests
// (deploy-database.test.mjs). Each entry carries:
//   ambient   - the environment that makes the deploy CLI's simulated registry
//               and git serve this image;
//   registry  - the shape of the in-memory registry the verifier unit tests use;
//   error     - what the verifier's refusal says;
//   readsConfig - whether the verifier gets as far as the image config.

export const IMAGE_TYPE = "application/vnd.oci.image.manifest.v1+json";
export const DOCKER_IMAGE_TYPE = "application/vnd.docker.distribution.manifest.v2+json";
export const INDEX_TYPE = "application/vnd.oci.image.index.v1+json";
export const DOCKER_LIST_TYPE = "application/vnd.docker.distribution.manifest.list.v2+json";

// A source commit that does not contain the floor marker.
export const BELOW_FLOOR_SHA = "2".repeat(40);

export const childManifest = (mediaType, os = "linux") => ({
  mediaType, digest: `sha256:${"c".repeat(64)}`, size: 1, platform: { architecture: "amd64", os },
});

export const ROLLBACK_FLOOR_REJECTIONS = Object.freeze([
  {
    label: "an image with no source revision label",
    ambient: { FIXTURE_NO_REVISION: "1" },
    registry: { revision: null },
    error: /Run-as-me rollback floor.*no source revision/,
    readsConfig: true,
  },
  {
    label: "an image below the rollback floor",
    ambient: { FLOOR_MISSING: "1" },
    registry: { revision: BELOW_FLOOR_SHA },
    error: /below the Run-as-me rollback floor/,
    readsConfig: true,
  },
  {
    label: "an image index",
    ambient: { FIXTURE_IMAGE_KIND: "index" },
    registry: { mediaType: INDEX_TYPE, body: { schemaVersion: 2, mediaType: INDEX_TYPE, manifests: [childManifest(IMAGE_TYPE)] } },
    error: /Run-as-me rollback floor.*single-platform image manifest/,
    readsConfig: false,
  },
  {
    label: "an index with a nested index",
    ambient: { FIXTURE_IMAGE_KIND: "nested-index" },
    registry: { mediaType: INDEX_TYPE, body: { schemaVersion: 2, mediaType: INDEX_TYPE, manifests: [childManifest(INDEX_TYPE)] } },
    error: /Run-as-me rollback floor.*single-platform image manifest/,
    readsConfig: false,
  },
  {
    label: "a manifest whose body does not match its media type",
    ambient: { FIXTURE_IMAGE_KIND: "media-type-mismatch" },
    registry: { mediaType: IMAGE_TYPE, body: { schemaVersion: 2, mediaType: INDEX_TYPE, manifests: [childManifest(INDEX_TYPE)] } },
    error: /Run-as-me rollback floor.*media type/,
    readsConfig: false,
  },
].map(Object.freeze));
