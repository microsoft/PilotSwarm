// Tests for placeholder-substitution inside the staged GitOps tree.
// Covers the worker `model_providers.json` __FOUNDRY_ENDPOINT__ rule that
// wires the bicep-emitted FOUNDRY_ENDPOINT env value into the catalog the
// worker pod consumes.
//
// Run: node --test deploy/scripts/test/foundry-substitute.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stageManifests } from "../lib/stage-manifests.mjs";
import { REPO_ROOT, parseEnvFile, templateEnvPath } from "../lib/common.mjs";
import { FOUNDRY_ENV_DEFAULTS, foundryAccountExisting } from "../lib/foundry-env.mjs";

// Helper: copy the real worker base/* into a fixture root, swap out
// model_providers.json with a known shape, drop a minimal overlay so
// stageManifests doesn't fail on the .env step.
function buildFixtureWorkerTree(stagingDir, modelProvidersBody) {
  // We use the real `deploy/providers/azure/gitops/worker` tree (it already has overlays/default/.env)
  // but replace its base/model_providers.json with a controlled fixture body for
  // assertion stability. stageManifests cp's from REPO_ROOT, so we instead point
  // the test at staging post-cp and inspect the result.
  const stageRoot = join(stagingDir, "gitops", "worker");
  return stageRoot;
}

test("__FOUNDRY_ENDPOINT__ in model_providers.json is substituted from FOUNDRY_ENDPOINT", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ps-foundry-sub-"));
  try {
    const env = {
      // Provide every key the worker overlay .env needs so the substitute
      // step doesn't fail-closed before we reach the placeholder rules.
      KV_NAME: "kvtest",
      WORKLOAD_IDENTITY_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
      AZURE_TENANT_ID: "tenanttest",
      DATABASE_URL: "postgres://test",
      AZURE_STORAGE_ACCOUNT_URL: "https://example.blob.core.windows.net",
      AZURE_STORAGE_CONTAINER: "copilot-sessions",
      DEPLOYMENT_STORAGE_ACCOUNT_NAME: "satest",
      DEPLOYMENT_STORAGE_CONTAINER_NAME: "worker-manifests",
      ACR_LOGIN_SERVER: "acrtest.azurecr.io",
      NAMESPACE: "pilotswarm",
      RESOURCE_PREFIX: "pstest",
      AKS_CLUSTER_NAME: "pstest-aks",
      WORKER_IMAGE_TAG: "test",
      IMAGE: "acrtest.azurecr.io/pilotswarm-worker:test",
      PILOTSWARM_USE_MANAGED_IDENTITY: "1",
      PILOTSWARM_TURN_TIMEOUT_MS: "1200000",
      PILOTSWARM_LIVE_TURN: "0",
      PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgres://test/cms",
      PILOTSWARM_DB_AAD_USER: "uami",
      LOCATION: "westus3",
      FOUNDRY_ENDPOINT: "https://pstest-aif.cognitiveservices.azure.com/",
    };
    const stagedRoot = stageManifests({
      service: "worker",
      envName: "test",
      env,
      stagingDir: tmp,
    });
    const catalog = readFileSync(join(stagedRoot, "base", "model_providers.json"), "utf8");
    assert.ok(
      !catalog.includes("__FOUNDRY_ENDPOINT__"),
      "placeholder must be substituted out when FOUNDRY_ENDPOINT is set",
    );
    assert.ok(
      catalog.includes("https://pstest-aif.cognitiveservices.azure.com/openai/v1"),
      "endpoint should be present with /openai/v1 suffix and no double slash",
    );
    assert.ok(
      !catalog.includes(".azure.com//openai/v1"),
      "trailing slash on endpoint should be collapsed",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("__FOUNDRY_ENDPOINT__ stays unresolved when FOUNDRY_ENDPOINT is empty/unset", () => {
  // When the stamp has foundryEnabled=false, the bicep emits an empty
  // string for FOUNDRY_ENDPOINT. We let the placeholder remain in the
  // staged file so the catalog provider load skips at runtime (env:VAR
  // resolves to undefined → provider not loaded). This must NOT throw.
  const tmp = mkdtempSync(join(tmpdir(), "ps-foundry-sub-disabled-"));
  try {
    const env = {
      KV_NAME: "kvtest",
      WORKLOAD_IDENTITY_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
      AZURE_TENANT_ID: "tenanttest",
      DATABASE_URL: "postgres://test",
      AZURE_STORAGE_ACCOUNT_URL: "https://example.blob.core.windows.net",
      AZURE_STORAGE_CONTAINER: "copilot-sessions",
      DEPLOYMENT_STORAGE_ACCOUNT_NAME: "satest",
      DEPLOYMENT_STORAGE_CONTAINER_NAME: "worker-manifests",
      ACR_LOGIN_SERVER: "acrtest.azurecr.io",
      NAMESPACE: "pilotswarm",
      RESOURCE_PREFIX: "pstest",
      AKS_CLUSTER_NAME: "pstest-aks",
      WORKER_IMAGE_TAG: "test",
      IMAGE: "acrtest.azurecr.io/pilotswarm-worker:test",
      PILOTSWARM_USE_MANAGED_IDENTITY: "1",
      PILOTSWARM_TURN_TIMEOUT_MS: "1200000",
      PILOTSWARM_LIVE_TURN: "0",
      PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgres://test/cms",
      PILOTSWARM_DB_AAD_USER: "uami",
      LOCATION: "westus3",
      FOUNDRY_ENDPOINT: "",
    };
    const stagedRoot = stageManifests({
      service: "worker",
      envName: "test",
      env,
      stagingDir: tmp,
    });
    const catalog = readFileSync(join(stagedRoot, "base", "model_providers.json"), "utf8");
    assert.ok(
      catalog.includes("__FOUNDRY_ENDPOINT__"),
      "placeholder must remain when FOUNDRY_ENDPOINT is empty (graceful degrade)",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function workerBaseEnv(overrides = {}) {
  return {
    KV_NAME: "kvtest",
    WORKLOAD_IDENTITY_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
    AZURE_TENANT_ID: "tenanttest",
    DATABASE_URL: "postgres://test",
    AZURE_STORAGE_ACCOUNT_URL: "https://example.blob.core.windows.net",
    AZURE_STORAGE_CONTAINER: "copilot-sessions",
    DEPLOYMENT_STORAGE_ACCOUNT_NAME: "satest",
    DEPLOYMENT_STORAGE_CONTAINER_NAME: "worker-manifests",
    ACR_LOGIN_SERVER: "acrtest.azurecr.io",
    NAMESPACE: "pilotswarm",
    RESOURCE_PREFIX: "pstest",
    AKS_CLUSTER_NAME: "pstest-aks",
    WORKER_IMAGE_TAG: "test",
    IMAGE: "acrtest.azurecr.io/pilotswarm-worker:test",
    PILOTSWARM_USE_MANAGED_IDENTITY: "1",
    PILOTSWARM_TURN_TIMEOUT_MS: "1200000",
    PILOTSWARM_LIVE_TURN: "0",
    PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgres://test/cms",
    PILOTSWARM_DB_AAD_USER: "uami",
    LOCATION: "westus2",
    FOUNDRY_ENDPOINT: "https://example-foundry.cognitiveservices.azure.com/",
    ...overrides,
  };
}

function stagedFoundryProviders(env) {
  const tmp = mkdtempSync(join(tmpdir(), "ps-foundry-auth-"));
  try {
    const stagedRoot = stageManifests({
      service: "worker",
      envName: "test",
      env,
      stagingDir: tmp,
    });
    const catalog = JSON.parse(
      readFileSync(join(stagedRoot, "base", "model_providers.json"), "utf8"),
    );
    const providers = Array.isArray(catalog) ? catalog : catalog.providers;
    return providers.filter((provider) =>
      provider.baseUrl?.includes("example-foundry.cognitiveservices.azure.com/openai/v1") ||
      provider.apiKey === "env:AZURE_OAI_KEY"
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("FOUNDRY_AUTH_MODE=entra rewrites Foundry providers to foundry-wif", () => {
  const providers = stagedFoundryProviders(
    workerBaseEnv({ FOUNDRY_ENABLED: "true", FOUNDRY_AUTH_MODE: "entra" }),
  );
  assert.ok(providers.length > 0);
  for (const provider of providers) {
    assert.equal(provider.type, "foundry-wif");
    assert.ok(!("apiKey" in provider));
  }
});

test("Foundry auth defaults to key when FOUNDRY_AUTH_MODE is unset", () => {
  const providers = stagedFoundryProviders(
    workerBaseEnv({ FOUNDRY_ENABLED: "true" }),
  );
  assert.ok(providers.length > 0);
  for (const provider of providers) {
    assert.equal(provider.type, "openai");
    assert.equal(provider.apiKey, "env:AZURE_OAI_KEY");
  }
});

test("FOUNDRY_AUTH_MODE=key preserves the legacy key-auth catalog", () => {
  const providers = stagedFoundryProviders(
    workerBaseEnv({ FOUNDRY_ENABLED: "true", FOUNDRY_AUTH_MODE: "key" }),
  );
  assert.ok(providers.length > 0);
  for (const provider of providers) {
    assert.equal(provider.type, "openai");
    assert.equal(provider.apiKey, "env:AZURE_OAI_KEY");
  }
});

test("Foundry-disabled stamps preserve the key-auth catalog shape", () => {
  const providers = stagedFoundryProviders(
    workerBaseEnv({ FOUNDRY_ENDPOINT: "" }),
  );
  assert.ok(providers.length > 0);
  for (const provider of providers) {
    assert.equal(provider.type, "openai");
    assert.equal(provider.apiKey, "env:AZURE_OAI_KEY");
  }
});

test("Foundry-enabled staging rejects an unsupported auth mode", () => {
  assert.throws(
    () => stagedFoundryProviders(
      workerBaseEnv({ FOUNDRY_ENABLED: "true", FOUNDRY_AUTH_MODE: "invalid" }),
    ),
    /FOUNDRY_AUTH_MODE must be 'key' or 'entra'/,
  );
});

test("Foundry-enabled staging fails when the Bicep endpoint is unavailable", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ps-foundry-endpoint-"));
  try {
    assert.throws(
      () => stageManifests({
        service: "worker",
        envName: "test",
        env: workerBaseEnv({ FOUNDRY_ENABLED: "true", FOUNDRY_ENDPOINT: "" }),
        stagingDir: tmp,
      }),
      /requires: FOUNDRY_ENDPOINT/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Foundry deployment wiring configures workload identity auth", () => {
  const bicepRoot = join(
    REPO_ROOT,
    "deploy",
    "providers",
    "azure",
    "services",
    "base-infra",
    "bicep",
  );
  const foundry = readFileSync(join(bicepRoot, "foundry.bicep"), "utf8");
  const foundryAccount = readFileSync(join(bicepRoot, "foundry-account.bicep"), "utf8");
  const main = readFileSync(join(bicepRoot, "main.bicep"), "utf8");
  const params = readFileSync(join(bicepRoot, "base-infra.params.template.json"), "utf8");
  const deploy = readFileSync(
    join(REPO_ROOT, "deploy", "scripts", "lib", "deploy-bicep.mjs"),
    "utf8",
  );
  const templateEnv = readFileSync(
    join(REPO_ROOT, "deploy", "providers", "azure", "envs", "template.env"),
    "utf8",
  );
  assert.match(foundryAccount, /disableLocalAuth:\s*authMode == 'entra'/);
  assert.match(foundryAccount, /param authMode string = 'key'/);
  assert.match(foundry, /Cognitive Services OpenAI User/);
  assert.match(foundry, /workloadIdentityPrincipalId/);
  assert.match(foundry, /authMode == 'entra' \? keyVaultUnsetSentinel : account\.listKeys\(\)\.key1/);
  assert.match(main, /authMode: foundryAuthMode/);
  assert.match(main, /param foundryAuthMode string = 'key'/);
  assert.match(foundry, /param authMode string = 'key'/);
  assert.match(main, /workloadIdentityPrincipalId: Uami\.outputs\.csiIdentityPrincipalId/);
  assert.match(params, /"foundryAuthMode"[\s\S]*"\$\{FOUNDRY_AUTH_MODE\}"/);
  assert.match(deploy, /FOUNDRY_AUTH_MODE \?\? "key"/);
  assert.match(deploy, /FOUNDRY_AUTH_MODE must be 'key' or 'entra'/);
  assert.match(templateEnv, /^FOUNDRY_AUTH_MODE=key$/m);
});

test("Foundry location can be overridden independently from the stamp region", () => {
  const bicepRoot = join(
    REPO_ROOT,
    "deploy",
    "providers",
    "azure",
    "services",
    "base-infra",
    "bicep",
  );
  const main = readFileSync(join(bicepRoot, "main.bicep"), "utf8");
  const params = readFileSync(join(bicepRoot, "base-infra.params.template.json"), "utf8");
  const deploy = readFileSync(
    join(REPO_ROOT, "deploy", "scripts", "lib", "deploy-bicep.mjs"),
    "utf8",
  );

  assert.match(main, /param foundryLocation string = ''/);
  assert.match(main, /empty\(foundryLocation\) \? location : toLower\(foundryLocation\)/);
  assert.match(params, /"foundryLocation"[\s\S]*"\$\{FOUNDRY_LOCATION\}"/);
  assert.match(deploy, /env\.FOUNDRY_LOCATION \|\| env\.LOCATION/);
});

test("FOUNDRY_ACCOUNT_EXISTING is off by default and refuses values other than true or false", () => {
  assert.equal(FOUNDRY_ENV_DEFAULTS.FOUNDRY_ACCOUNT_EXISTING, "false");
  assert.equal(parseEnvFile(templateEnvPath()).FOUNDRY_ACCOUNT_EXISTING, "false");
  for (const [value, expected] of [["true", true], [" True ", true], ["false", false], ["", false], [undefined, false]]) {
    assert.equal(foundryAccountExisting({ FOUNDRY_ACCOUNT_EXISTING: value }), expected, String(value));
  }
  assert.equal(foundryAccountExisting(undefined), false);
  for (const value of ["yes", "1", "on"]) {
    assert.throws(() => foundryAccountExisting({ FOUNDRY_ACCOUNT_EXISTING: value }), /FOUNDRY_ACCOUNT_EXISTING must be true or false/);
  }
});

test("an existing Foundry account is never created or updated by the stamp", () => {
  const read = (path) => readFileSync(join(REPO_ROOT, path), "utf8");
  const bicep = (name) => read(`deploy/providers/azure/services/base-infra/bicep/${name}`);
  const accountResource = /resource account 'Microsoft\.CognitiveServices\/accounts@[^']+' = \{/;
  const existingAccount = /resource account 'Microsoft\.CognitiveServices\/accounts@[^']+' existing = \{\s+name: accountName\s+\}/;

  // Only foundry-account.bicep declares the account. foundry.bicep reads it as
  // an existing resource, so deploying foundry.bicep alone sends no create or
  // update for the account.
  const foundryAccount = bicep("foundry-account.bicep");
  const foundry = bicep("foundry.bicep");
  assert.match(foundryAccount, accountResource);
  assert.doesNotMatch(foundry, accountResource);
  assert.match(foundry, existingAccount);
  for (const param of ["location", "sku"]) assert.doesNotMatch(foundry, new RegExp(`^param ${param} `, "m"));
  // What the stamp still manages on an existing account.
  assert.match(foundry, /resource modelDeployments 'Microsoft\.CognitiveServices\/accounts\/deployments@/);
  assert.match(foundry, /resource azureOaiKeySecret /);
  assert.match(foundry, /resource foundryDataPlaneRole /);

  // main.bicep skips the account file when the switch is on, and always
  // deploys the contents after it.
  const main = bicep("main.bicep");
  assert.match(main, /^param foundryAccountExisting bool = false$/m);
  assert.match(main, /module FoundryAccount '\.\/foundry-account\.bicep' = if \(foundryEnabled && !foundryAccountExisting\) \{/);
  assert.match(main, /module Foundry '\.\/foundry\.bicep' = if \(foundryEnabled\) \{\s+name: [^\n]+\s+dependsOn: \[\s+FoundryAccount\s+\]/);
  assert.match(bicep("base-infra.params.template.json"), /"foundryAccountExisting": \{\s+"value": \$\{FOUNDRY_ACCOUNT_EXISTING\}\s+\}/);

  // The workflows pass the switch from the deploy environment's variables.
  for (const workflow of ["deploy-azure.yml", "release-tarballs.yml"]) {
    assert.match(read(`.github/workflows/${workflow}`), /^ {10}FOUNDRY_ACCOUNT_EXISTING: \$\{\{ vars\.FOUNDRY_ACCOUNT_EXISTING \}\}$/m, workflow);
  }
});
