// Exercise the supported CLI with real loading, cache, Bicep rendering,
// secret seeding and manifest staging. Only external CLIs are simulated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, dirname, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { REPO_ROOT, parseEnvFile, templateEnvPath } from "../lib/common.mjs";
import { ALL_SEQUENCE } from "../lib/service-info.mjs";
import { renderLocalEnv } from "../new-env.mjs";
import { DATABASE_INPUT_KEYS } from "../lib/database-env.mjs";
import { gzipSync } from "node:zlib";
import { ROLLBACK_FLOOR_REJECTIONS } from "./rollback-floor-rejections.mjs";

// The release runner signs in to Azure with GitHub's OIDC, so its job has
// these settings. A fixture deploy must not use them: the sign-in refresh
// before the bicep, seed-secrets and rollout steps would reach the real
// token service. Tests of the refresh pass their own through `ambient`.
const OIDC_KEYS = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "AZURE_CLIENT_ID", "AZURE_TENANT_ID"];

const passwordUrl = "postgresql://u:cli-fixture-password@shared.invalid/testenv?sslmode=require";
let sequence = 0;

function fixture(t, overrides = {}, { omitFlag = false, staleCache = false, kvValues = {} } = {}) {
  const name = `byo${process.pid.toString(36)}${sequence++}`;
  const dir = mkdtempSync(join(tmpdir(), "ps-deploy-byo-"));
  const local = join(REPO_ROOT, "deploy/envs/local", name);
  mkdirSync(local, { recursive: true });
  const env = {
    ...parseEnvFile(templateEnvPath()),
    SUBSCRIPTION_ID: "fixture-subscription",
    AZURE_TENANT_ID: "22222222-2222-2222-2222-222222222222",
    RESOURCE_PREFIX: "psfixture", RESOURCE_GROUP: "psfixture-rg",
    GLOBAL_RESOURCE_PREFIX: "psfixtureglobal", GLOBAL_RESOURCE_GROUP: "psfixtureglobal-rg",
    PORTAL_RESOURCE_NAME: "psfixture-portal", ACME_EMAIL: "test@example.invalid",
    DEPLOY_POSTGRES: "false", PILOTSWARM_USE_MANAGED_IDENTITY: "0",
    KV_NAME: "test-vault", ACR_NAME: "test", ACR_LOGIN_SERVER: "test.azurecr.io",
    WORKLOAD_IDENTITY_CLIENT_ID: "00000000-0000-0000-0000-000000000001",
    AZURE_STORAGE_ACCOUNT_URL: "https://test.blob.core.windows.net",
    DEPLOYMENT_STORAGE_ACCOUNT_NAME: "teststorage",
    ...overrides,
  };
  for (const service of ALL_SEQUENCE) {
    const path = join(REPO_ROOT, `deploy/providers/azure/services/${service}/bicep/${service}.params.template.json`);
    for (const match of readFileSync(path, "utf8").matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)) {
      if (!(match[1] in env)) env[match[1]] = "fixture-output";
    }
  }
  if (omitFlag) delete env.DEPLOY_POSTGRES;
  const scaffolded = renderLocalEnv({ name, targets: env });
  writeFileSync(join(local, ".env"), omitFlag
    ? scaffolded.replace(/^DEPLOY_POSTGRES=.*\n/m, "")
    : scaffolded);
  if (staleCache) {
    const path = join(REPO_ROOT, "deploy/.tmp", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "bicep-outputs.cache.json"), JSON.stringify({
      POSTGRES_FQDN: "old-server.invalid", POSTGRES_AAD_ADMIN_PRINCIPAL_NAME: "old-role",
    }));
  }
  const cli = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const tool = path.basename(process.argv[1]);
const option = key => args[args.indexOf(key) + 1];
const safe = args.map((a, i) => args[i - 1] === "--value" ? "<redacted>" : a);
fs.appendFileSync(process.env.BYO_CALLS, JSON.stringify({tool, args: safe}) + "\\n");
if (tool === "docker" && process.env.FIXTURE_DOCKER_OK !== "1") { console.error("fixture-build-preflight"); process.exit(45); }
if (tool === "docker" || tool === "npm") process.exit(0);
if (tool === "oras") {
  // A small registry: tags map to digests; FIXTURE_IMAGE_KIND shapes every manifest.
  const reg = JSON.parse(fs.readFileSync(process.env.BYO_REGISTRY, "utf8"));
  const save = () => fs.writeFileSync(process.env.BYO_REGISTRY, JSON.stringify(reg));
  const pos = args.filter((a, i) => !a.startsWith("--") && !["--registry-config", "--to-registry-config"].includes(args[i - 1]));
  const IMAGE = "application/vnd.oci.image.manifest.v1+json", INDEX = "application/vnd.oci.image.index.v1+json";
  const child = mediaType => ({ mediaType, digest: "sha256:" + "c".repeat(64), size: 1, platform: { architecture: "amd64", os: "linux" } });
  const [mediaType, body] = {
    image: [IMAGE, { schemaVersion: 2, mediaType: IMAGE, config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: "sha256:" + "d".repeat(64), size: 1 }, layers: [] }],
    index: [INDEX, { schemaVersion: 2, mediaType: INDEX, manifests: [child(IMAGE)] }],
    "nested-index": [INDEX, { schemaVersion: 2, mediaType: INDEX, manifests: [child(INDEX)] }],
    "media-type-mismatch": [IMAGE, { schemaVersion: 2, mediaType: INDEX, manifests: [child(INDEX)] }],
  }[process.env.FIXTURE_IMAGE_KIND || "image"];
  const pushed = process.env.FIXTURE_PUSH_DIGEST || "sha256:" + "a".repeat(64);
  if (pos[0] === "cp") {
    reg.tags[pos[2]] = pushed; save();
    if (process.env.FIXTURE_OMIT_PUSH_DIGEST !== "1") console.log("Digest: " + pushed);
    process.exit(0);
  }
  if (pos[0] === "tag") { const [repo, digest] = pos[1].split("@"); reg.tags[repo + ":" + pos[2]] = digest; save(); process.exit(0); }
  if (pos[0] === "manifest" && pos[1] === "fetch" && args.includes("--descriptor")) {
    console.log(JSON.stringify({ mediaType, digest: reg.tags[pos[2]] || "sha256:" + "a".repeat(64), size: 1 })); process.exit(0);
  }
  if (pos[0] === "manifest" && pos[1] === "fetch") { console.log(JSON.stringify(body)); process.exit(0); }
  if (pos[0] === "manifest" && pos[1] === "fetch-config") {
    const Labels = process.env.FIXTURE_NO_REVISION === "1" ? {} : { "org.opencontainers.image.revision": "0123abc".padEnd(40, "0") };
    console.log(JSON.stringify({ config: { Labels } })); process.exit(0);
  }
  if (pos[0] === "version") { console.log("fixture"); process.exit(0); }
  process.exit(0);
}
if (args[0] === "acr" && args[1] === "login") { console.log(JSON.stringify({ accessToken: "fixture-token", loginServer: "test.azurecr.io" })); process.exit(0); }
if (args[0] === "--version") { console.log("fixture"); process.exit(0); }
if (args[0] === "cat-file") process.exit(process.env.FLOOR_MISSING === "1" ? 128 : 0);
if (args[0] === "account") { console.log("fixture-subscription"); process.exit(0); }
if (args[0] === "ad") process.exit(1);
if (args[0] === "group" && args[1] === "exists") { console.log("true"); process.exit(0); }
if (args[0] === "deployment" && args[2] === "show") {
  const value = x => ({type:"String", value:x});
  console.log(JSON.stringify({
    postgresFqdn: value(""), postgresAadAdminPrincipalName: value(""),
    keyVaultName: value("test-vault"), acrLoginServer: value("test.azurecr.io"),
    csiIdentityClientId: value("00000000-0000-0000-0000-000000000001"),
    blobContainerEndpoint: value("https://test.blob.core.windows.net"),
    deploymentStorageAccountName: value("teststorage"), backendHostName: value("portal.example.invalid")
  })); process.exit(0);
}
if (args[0] === "keyvault") {
  const name = option("--name");
  const values = JSON.parse(fs.readFileSync(process.env.BYO_KV, "utf8"));
  const supplied = args.includes("--file") ? fs.readFileSync(option("--file"), "utf8") : option("--value");
  if (args[2] === "set" && name === "database-url" && process.env.BYO_FAIL_SECRET_SET === "1") {
    console.log(supplied); console.error(supplied); process.exit(43);
  }
  if (args[2] === "set" && (args.includes("--value") || args.includes("--file"))) {
    values[name] = supplied;
    fs.writeFileSync(process.env.BYO_KV, JSON.stringify(values));
  }
  if (args[2] === "show" && !Object.hasOwn(values, name)) {
    console.error("fixture-secret-not-found"); process.exit(44);
  }
  if (args[2] === "show" && args.includes("--version") && option("--version") !== "a".repeat(32)) {
    console.error("fixture-secret-version-not-found"); process.exit(44);
  }
  if (args[2] === "set" && ["database-url","pilotswarm-cms-facts-database-url"].includes(option("--name"))) {
    fs.appendFileSync(process.env.BYO_VALUES, JSON.stringify({name:option("--name"), value:supplied}) + "\\n");
  }
  if (args.includes("--query")) {
    const version = args.includes("--version") ? option("--version") : "a".repeat(32);
    const id = "https://test-vault.vault.azure.net/secrets/" + name + "/" + version;
    console.log(option("--query") === "{id:id,value:value}" ? JSON.stringify({id, value:values[name]}) : id);
  }
  process.exit(0);
}
`;
  for (const tool of ["az", "git", "docker", "oras", "npm"]) {
    writeFileSync(join(dir, tool), cli, { mode: 0o755 });
  }
  const callsFile = join(dir, "calls.jsonl");
  const valuesFile = join(dir, "values.jsonl");
  const kvFile = join(dir, "kv.json");
  const registryFile = join(dir, "registry.json");
  writeFileSync(registryFile, JSON.stringify({ tags: {} }));
  writeFileSync(callsFile, "");
  writeFileSync(valuesFile, "");
  writeFileSync(kvFile, JSON.stringify(kvValues));
  t.after(() => {
    rmSync(local, { recursive: true, force: true });
    rmSync(join(REPO_ROOT, "deploy/.tmp", name), { recursive: true, force: true });
    for (const service of ALL_SEQUENCE) rmSync(join(REPO_ROOT, "deploy/.tmp", `${service}-${name}`), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    name,
    run(service, steps, ambient = {}, tag = "fixture-0123abc") {
      // The full release runner exports its real integration-test database.
      // Keep fixture configuration independent of that shell; tests exercising
      // supported process overrides provide them explicitly via `ambient`.
      const childEnv = { ...process.env };
      for (const key of new Set([...Object.keys(env), ...DATABASE_INPUT_KEYS, ...OIDC_KEYS])) delete childEnv[key];
      return spawnSync(process.execPath, [
        join(REPO_ROOT, "deploy/scripts/deploy.mjs"), service, name,
        "--steps", steps, "--image-tag", tag,
      ], {
        cwd: REPO_ROOT, encoding: "utf8",
        env: {
          ...childEnv, ...ambient, PATH: `${dir}${delimiter}${process.env.PATH}`,
          BYO_CALLS: callsFile, BYO_VALUES: valuesFile, BYO_KV: kvFile, BYO_REGISTRY: registryFile,
        },
      });
    },
    calls: () => readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse),
    values: () => readFileSync(valuesFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse),
    stage: service => join(REPO_ROOT, "deploy/.tmp", `${service}-${name}`),
    registry: () => JSON.parse(readFileSync(registryFile, "utf8")).tags,
    seedTag: (ref, digest) => writeFileSync(registryFile, JSON.stringify({ tags: { [ref]: digest } })),
  };
}

test("build-only dispatch reaches build preflight without database settings", (t) => {
  const f = fixture(t);
  const result = f.run("worker", "build");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /=== \[worker\] build ===/);
  assert.match(result.stderr, /Required CLI not found or not runnable: docker/);
  assert.doesNotMatch(result.stderr, /requires DATABASE_URL|PILOTSWARM_DB_AAD_USER/);
});

for (const service of ["global-infra", "base-infra"]) {
  test(`${service} --steps bicep does not require BYO runtime credentials`, (t) => {
    const f = fixture(t);
    const result = f.run(service, "bicep");
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!f.calls().some(({ args }) => args[0] === "keyvault"));
    if (service === "base-infra") {
      const params = JSON.parse(readFileSync(join(f.stage(service), "base-infra.params.json"), "utf8"));
      assert.equal(params.parameters.deployPostgres.value, false);
    }
  });
}

test("old env without DEPLOY_POSTGRES reaches Bicep with a true boolean", (t) => {
  const f = fixture(t, {}, { omitFlag: true });
  const result = f.run("base-infra", "bicep");
  assert.equal(result.status, 0, result.stderr);
  const params = JSON.parse(readFileSync(join(f.stage("base-infra"), "base-infra.params.json"), "utf8"));
  assert.equal(params.parameters.deployPostgres.value, true);
});

test("runtime manifests reject absent BYO settings before publishing", (t) => {
  const f = fixture(t);
  const result = f.run("worker", "manifests");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires DATABASE_URL and PILOTSWARM_CMS_FACTS_DATABASE_URL/);
  assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch")));
});

for (const staleCache of [false, true]) {
  test(`supported all path seeds and stages BYO through real modules (${staleCache ? "stale cache" : "fresh"})`, (t) => {
    const f = fixture(t, {
      DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl,
    }, { staleCache });
    const result = f.run("all", "bicep,seed-secrets,manifests");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.values().map(({ value }) => value), [passwordUrl, passwordUrl]);
    assert.ok(!`${result.stdout}${result.stderr}`.includes("cli-fixture-password"));
    for (const [service, overlay] of [["worker", "default"], ["portal", "afd-letsencrypt"]]) {
      const root = join(f.stage(service), "gitops", service);
      const env = readFileSync(join(root, "overlays", overlay, ".env"), "utf8");
      assert.doesNotMatch(env, /^(DATABASE_URL|PILOTSWARM_CMS_FACTS_DATABASE_URL|PILOTSWARM_DB_AAD_USER)=/m);
      assert.match(env, /^PILOTSWARM_BLOB_USE_MANAGED_IDENTITY=1$/m);
      const component = readFileSync(join(root, "components/database-secrets/kustomization.yaml"), "utf8");
      assert.ok(!component.includes("cli-fixture-password"));
      assert.match(component, /secretKeyRef/);
    }
    const cache = readFileSync(join(REPO_ROOT, "deploy/.tmp", f.name, "bicep-outputs.cache.json"), "utf8");
    assert.ok(!cache.includes("old-server.invalid") && !cache.includes("cli-fixture-password"));
  });
}

// Runtime manifests with database secrets already in Key Vault.
function preseededFixture(t) {
  return fixture(t, {
    DATABASE_URL_SECRET_NAME: "preseeded-runtime", PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_NAME: "preseeded-cms",
    PILOTSWARM_IDENTITY_SESSIONS: "1",
  }, {
    kvValues: { "preseeded-runtime": passwordUrl, "preseeded-cms": passwordUrl },
  });
}

const identityOn = (extra = {}) => ({ PILOTSWARM_IDENTITY_SESSIONS: "1", ...extra });

// Each refused image kind is verified in rollback-floor.test.mjs. Here every
// service and CLI path is checked to refuse once, rotating through the shared
// rejections so each kind still reaches the CLI's registry and git adapters.
const REFUSAL_PATHS = ["manifests", "push", "push,manifests"];
const FLOOR_SERVICES = ["worker", "portal"];
const rejectionFor = (service, steps) => ROLLBACK_FLOOR_REJECTIONS[
  (FLOOR_SERVICES.indexOf(service) * REFUSAL_PATHS.length + REFUSAL_PATHS.indexOf(steps)) % ROLLBACK_FLOOR_REJECTIONS.length
];

const BUILD_SKIP = existsSync(join(REPO_ROOT, "node_modules", "typescript", "package.json"))
  ? false : "needs the TypeScript devDependency (npm ci); the refusal is covered by rollback-floor.test.mjs";

for (const service of FLOOR_SERVICES) {
  const { label, ambient, error } = rejectionFor(service, "manifests");
  test(`${service} manifests-only refuses ${label} before publishing`, (t) => {
    const f = preseededFixture(t);
    const result = f.run(service, "manifests", identityOn(ambient));
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch")));
  });

  // The build step checks the real TypeScript devDependency before it calls the faked npm and docker. The
  // deploy-scripts CI job installs no dependencies, so there this end-to-end case skips; rollback-floor.test.mjs
  // covers the same refusal ("built in this run but not pushed") without a build.
  test(`${service} manifests after a local build with no push are refused`, { skip: BUILD_SKIP }, (t) => {
    const f = preseededFixture(t);
    const result = f.run(service, "build,manifests", identityOn({ FIXTURE_DOCKER_OK: "1" }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, new RegExp(`=== \\[${service}\\] build ===`));
    assert.match(result.stderr, /built in this run but not pushed/);
    assert.ok(!f.calls().some(({ tool, args }) => tool === "oras" && args[0] === "manifest"));
    assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch")));
  });

  // The archive goes to a unique staging tag. Only a registry image that
  // passes the floor check is promoted, by digest, to the requested tag, so a
  // tag-only deployment never pulls an unchecked image.
  const live = `test.azurecr.io/pilotswarm-${service}:fixture-0123abc`;
  const previous = `sha256:${"e".repeat(64)}`;
  const pushed = `sha256:${"b".repeat(64)}`;
  const stageArchive = (f) => {
    mkdirSync(f.stage(service), { recursive: true });
    writeFileSync(join(f.stage(service), `pilotswarm-${service}.tar.gz`), gzipSync("fixture-archive"));
    f.seedTag(live, previous);
  };
  const oras = (f, op) => f.calls().filter(({ tool, args }) => tool === "oras" && args[0] === op);
  const stagingRef = new RegExp(`^test\\.azurecr\\.io/pilotswarm-${service}:staging-[0-9a-f]{24}$`);
  const untags = f => f.calls().filter(({ tool, args }) => tool === "az" && args.includes("untag"));
  test(`${service} legacy push succeeds when ORAS omits its digest line`, (t) => {
    const f = fixture(t);
    stageArchive(f);
    const result = f.run(service, "push", { FIXTURE_OMIT_PUSH_DIGEST: "1" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.registry()[live], "sha256:" + "a".repeat(64));
    assert.equal(oras(f, "cp").length, 1);
    assert.deepEqual(oras(f, "tag"), []);
    assert.equal(untags(f).length, 0);
  });
  for (const steps of ["push", "push,manifests"]) {
    const { label, ambient, error } = rejectionFor(service, steps);
    test(`${service} --steps ${steps} leaves the requested tag unchanged for a staged image: ${label}`, (t) => {
      const f = preseededFixture(t);
      stageArchive(f);
      const result = f.run(service, steps, identityOn({ ...ambient, FIXTURE_PUSH_DIGEST: pushed }));
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
      assert.equal(f.registry()[live], previous);
      const copies = oras(f, "cp");
      assert.equal(copies.length, 1);
      assert.match(copies[0].args.at(-1), stagingRef);
      assert.deepEqual(oras(f, "tag"), []);
      assert.equal(untags(f).length, 1);
      assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch")));
    });

    test(`${service} --steps ${steps} promotes only the verified staging digest to the requested tag`, (t) => {
      const f = preseededFixture(t);
      stageArchive(f);
      const result = f.run(service, steps, identityOn({ FIXTURE_PUSH_DIGEST: pushed }));
      assert.equal(result.status, 0, result.stderr);
      const [copy] = oras(f, "cp");
      assert.match(copy.args.at(-1), stagingRef);
      const tags = oras(f, "tag");
      assert.equal(tags.length, 1);
      assert.deepEqual(tags[0].args.slice(-2), [`test.azurecr.io/pilotswarm-${service}@${pushed}`, "fixture-0123abc"]);
      assert.equal(f.registry()[live], pushed);
      assert.equal(untags(f).length, 1);
      if (steps === "push,manifests") {
        const overlay = service === "worker" ? "default" : "afd-letsencrypt";
        const env = readFileSync(join(f.stage(service), "gitops", service, "overlays", overlay, ".env"), "utf8");
        assert.match(env, new RegExp(`^IMAGE=test\\.azurecr\\.io/[^:]+:fixture-0123abc@${pushed}$`, "m"));
      }
    });
  }

  test(`${service} manifests pin the image to its verified registry digest`, (t) => {
    const f = preseededFixture(t);
    const result = f.run(service, "manifests", identityOn());
    assert.equal(result.status, 0, result.stderr);
    const overlay = service === "worker" ? "default" : "afd-letsencrypt";
    const env = readFileSync(join(f.stage(service), "gitops", service, "overlays", overlay, ".env"), "utf8");
    assert.match(env, new RegExp(`^IMAGE=test\\.azurecr\\.io/[^:]+:fixture-0123abc@sha256:${"a".repeat(64)}$`, "m"));
  });
}

test("manifests-only resolves preseeded secret versions without seeding or exporting values", (t) => {
  const f = fixture(t, {
    DATABASE_URL_SECRET_NAME: "preseeded-runtime", PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_NAME: "preseeded-cms",
  }, {
    kvValues: { "preseeded-runtime": passwordUrl, "preseeded-cms": passwordUrl },
  });
  const result = f.run("worker", "manifests");
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls().filter(({ args }) => args[0] === "keyvault");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ args }) => args[2] === "show" && args[args.indexOf("--query") + 1] === "id"));
  assert.equal(f.values().length, 0);
});

test("BYO deployment honors explicit ambient database URLs without logging credentials", (t) => {
  const f = fixture(t);
  const result = f.run("all", "seed-secrets,manifests", {
    DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.values().map(({ value }) => value), [passwordUrl, passwordUrl]);
  assert.match(result.stdout, /Using process.env.DATABASE_URL for the BYO database/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /cli-fixture-password/);
});

test("provisioned manifests use stamp URLs, not ambient shell credentials", (t) => {
  const f = fixture(t, {
    DEPLOY_POSTGRES: "true", PILOTSWARM_USE_MANAGED_IDENTITY: "1",
    POSTGRES_FQDN: "stamp.invalid", POSTGRES_AAD_ADMIN_PRINCIPAL_NAME: "stamp-uami",
  });
  const ambient = "postgresql://u:ambient-fixture-password@wrong-database.invalid/app";
  const result = f.run("worker", "manifests", {
    DATABASE_URL: ambient, PILOTSWARM_CMS_FACTS_DATABASE_URL: ambient,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Ignoring process.env.DATABASE_URL while DEPLOY_POSTGRES=true/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /ambient-fixture-password/);
  const env = parseEnvFile(join(f.stage("worker"), "gitops/worker/overlays/default/.env"));
  assert.equal(new URL(env.DATABASE_URL).hostname, "stamp.invalid");
  assert.equal(new URL(env.PILOTSWARM_CMS_FACTS_DATABASE_URL).hostname, "stamp.invalid");
  assert.equal(env.PILOTSWARM_DB_AAD_USER, "stamp-uami");
});

test("manifests-only verifies unchanged raw URLs without seeding again", (t) => {
  const f = fixture(t, {
    DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl,
  }, {
    kvValues: { "database-url": passwordUrl, "pilotswarm-cms-facts-database-url": passwordUrl },
  });
  const result = f.run("worker", "manifests");
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls().filter(({ args }) => args[0] === "keyvault");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ args }) => args[2] === "show" && args[args.indexOf("--query") + 1] === "{id:id,value:value}"));
  assert.equal(f.values().length, 0);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /cli-fixture-password/);
});

test("changed raw URLs fail manifests-only before publishing stale references", (t) => {
  const old = "postgresql://u:older-fixture-password@shared.invalid/testenv?sslmode=require";
  const f = fixture(t, {
    DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl,
  }, {
    kvValues: { "database-url": old, "pilotswarm-cms-facts-database-url": old },
  });
  const result = f.run("worker", "manifests");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /differs from its Key Vault secret; run --steps seed-secrets/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /cli-fixture-password|older-fixture-password/);
  assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch") || args[2] === "set"));
  assert.equal(f.values().length, 0);
});

test("failed CLI seeding hides secret output and deletes its private input file", (t) => {
  const f = fixture(t, { DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl });
  const result = f.run("all", "seed-secrets,manifests", { BYO_FAIL_SECRET_SET: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot seed DATABASE_URL/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /cli-fixture-password|postgresql:/);
  const call = f.calls().find(({ args }) => args[2] === "set" && args.includes("--file"));
  assert.ok(call);
  assert.ok(!call.args.includes("--value") && !call.args.includes(passwordUrl));
  assert.ok(!existsSync(dirname(call.args[call.args.indexOf("--file") + 1])));
  assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch")));
});

for (const service of ["worker", "portal"]) {
  test(`${service} manifests verify explicit pinned references without exporting values`, (t) => {
    const f = fixture(t, {
      DATABASE_URL_SECRET_NAME: "runtime", PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_NAME: "cms",
      DATABASE_URL_SECRET_VERSION: "a".repeat(32), PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_VERSION: "a".repeat(32),
    }, { kvValues: { runtime: passwordUrl, cms: passwordUrl } });
    const result = f.run(service, "manifests");
    assert.equal(result.status, 0, result.stderr);
    const calls = f.calls().filter(({ args }) => args[0] === "keyvault");
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ args }) => args[2] === "show" &&
      args[args.indexOf("--version") + 1] === "a".repeat(32) &&
      args[args.indexOf("--query") + 1] === "id"));
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /cli-fixture-password/);
  });

  for (const missing of ["name", "version"]) {
    test(`${service} manifests reject a missing pinned ${missing} before publishing`, (t) => {
      const f = fixture(t, {
        DATABASE_URL_SECRET_NAME: "runtime", PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_NAME: missing === "name" ? "absent" : "cms",
        DATABASE_URL_SECRET_VERSION: "a".repeat(32),
        PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_VERSION: (missing === "version" ? "b" : "a").repeat(32),
      }, { kvValues: { runtime: passwordUrl, cms: passwordUrl } });
      const result = f.run(service, "manifests");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Cannot resolve PILOTSWARM_CMS_FACTS_DATABASE_URL from Key Vault/);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /cli-fixture-password/);
      assert.ok(!f.calls().some(({ args }) => args.includes("upload-batch") || args[2] === "set"));
    });
  }
}

// Session workspaces (lib/workspaces.mjs), through the same harness: the
// switch decides whether the repo-cache service runs and whether the staged
// worker and portal overlays get the workspaces component.
for (const enabled of [false, true]) {
  test(`all path with WORKSPACES_ENABLED=${enabled}: repo-cache ${enabled ? "runs after worker" : "is skipped"}, and the component follows the switch`, (t) => {
    const f = fixture(t, {
      DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl,
      ...(enabled ? { WORKSPACES_ENABLED: "true" } : {}),
    });
    const result = f.run("all", "bicep,seed-secrets,manifests");
    assert.equal(result.status, 0, result.stderr);
    const sequence = result.stdout.split("\n").find((line) => line.includes("Bring-up sequence")) ?? "";
    assert.equal(sequence.includes("worker → repo-cache → portal"), enabled, sequence);
    assert.equal(sequence.includes("repo-cache"), enabled, sequence);
    const uploads = f.calls().filter(({ args }) => args.includes("upload-batch"));
    assert.equal(uploads.some(({ args }) => args.includes("repo-cache-manifests")), enabled);
    for (const [service, overlay] of [["worker", "default"], ["portal", "afd-letsencrypt"]]) {
      const kustomization = readFileSync(join(f.stage(service), "gitops", service, "overlays", overlay, "kustomization.yaml"), "utf8");
      assert.equal(kustomization.includes("  - ../../components/workspaces"), enabled, service);
    }
    const repoCacheEnv = join(f.stage("repo-cache"), "gitops/repo-cache/overlays/default/.env");
    if (enabled) {
      assert.match(readFileSync(repoCacheEnv, "utf8"), /^IMAGE=test\.azurecr\.io\/pilotswarm-repo-cache:fixture-0123abc$/m);
    } else {
      assert.equal(existsSync(repoCacheEnv), false);
    }
  });
}

test("repo-cache on its own does nothing until WORKSPACES_ENABLED=true", (t) => {
  const f = fixture(t);
  const result = f.run("repo-cache", "bicep");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /WORKSPACES_ENABLED=false — 'repo-cache' is not deployed/);
  assert.ok(!f.calls().some(({ args }) => args[0] === "deployment"), "no Bicep deployment ran");
});

// A GitHub Actions run signs in to Azure once, with an OIDC assertion that
// expires within minutes. Uploads need a storage token, so every manifest
// publish signs in again first; an infra service like cert-manager has no
// image push (whose refresh would otherwise cover it). Found on the stamp:
// a base-infra run that changed AKS took long enough for the upload to fail.
test("a GitHub Actions run signs in to Azure again right before each manifest upload", async (t) => {
  const { spawn } = await import("node:child_process");
  // The token endpoint runs in its own process: the harness blocks this one.
  const server = spawn(process.execPath, ["-e", `
    const http = require("node:http");
    const s = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: "fixture-oidc-assertion" }));
    });
    s.listen(0, "127.0.0.1", () => console.log(s.address().port));
  `], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill());
  const port = await new Promise((resolve, reject) => {
    server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    server.once("error", reject);
  });
  const f = fixture(t);
  const result = f.run("cert-manager", "manifests", {
    ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${port}/token`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-token",
    AZURE_CLIENT_ID: "00000000-0000-0000-0000-000000000002",
    AZURE_TENANT_ID: "22222222-2222-2222-2222-222222222222",
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls().filter(({ tool }) => tool === "az");
  const upload = calls.findIndex(({ args }) => args.includes("upload-batch"));
  assert.ok(upload > 0, "the manifests were uploaded");
  const login = calls.slice(0, upload).findLastIndex(({ args }) => args[0] === "login");
  assert.ok(login >= 0, "a login came before the upload");
  assert.ok(calls[login].args.includes("--federated-token") && calls[login].args.includes("fixture-oidc-assertion"));
});

// The same expiry hit seed-secrets on the stamp (2026-09-28): the base-infra
// bicep step took 10 minutes, and the first Key Vault write after it failed.
test("a GitHub Actions run signs in to Azure again right before seed-secrets writes to Key Vault", async (t) => {
  const { spawn } = await import("node:child_process");
  const server = spawn(process.execPath, ["-e", `
    const http = require("node:http");
    const s = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: "fixture-oidc-assertion" }));
    });
    s.listen(0, "127.0.0.1", () => console.log(s.address().port));
  `], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill());
  const port = await new Promise((resolve, reject) => {
    server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    server.once("error", reject);
  });
  const f = fixture(t);
  const result = f.run("base-infra", "seed-secrets", {
    DATABASE_URL: passwordUrl, PILOTSWARM_CMS_FACTS_DATABASE_URL: passwordUrl,
    ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${port}/token`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-token",
    AZURE_CLIENT_ID: "00000000-0000-0000-0000-000000000002",
    AZURE_TENANT_ID: "22222222-2222-2222-2222-222222222222",
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls().filter(({ tool }) => tool === "az");
  const firstWrite = calls.findIndex(({ args }) => args[0] === "keyvault" && args[1] === "secret" && args[2] === "set");
  assert.ok(firstWrite > 0, "seed-secrets wrote to Key Vault");
  const login = calls.slice(0, firstWrite).findLastIndex(({ args }) => args[0] === "login");
  assert.ok(login >= 0, "a login came before the first Key Vault write");
  assert.ok(calls[login].args.includes("--federated-token") && calls[login].args.includes("fixture-oidc-assertion"));
});
