// Tests for env name policy + loadEnv resolution rules.
//
// Run: node --test deploy/scripts/test/local-env.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  loadEnv,
  envFilePath,
  templateEnvPath,
  validateLocalEnvName,
  RESERVED_ENV_NAMES,
  REPO_ROOT,
} from "../lib/common.mjs";
import { composeDerivedEnv } from "../lib/compose-env.mjs";
import { DATABASE_URL_KEYS } from "../lib/database-env.mjs";
import { WORKER_ENV_DEFAULTS, copilotSdkV2Setting, nativeSubagentsSetting } from "../lib/worker-env.mjs";

const ENV_DIR = join(REPO_ROOT, "deploy", "envs");
const LOCAL_DIR = join(ENV_DIR, "local");

// Use a deterministic test name; clean up before/after.
const TEST_NAME = "tstenv";
const TEST_FILE = join(LOCAL_DIR, TEST_NAME, ".env");

function cleanup() {
  const dir = join(LOCAL_DIR, TEST_NAME);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

test("validateLocalEnvName accepts valid names", () => {
  for (const ok of ["a", "foo", "sandbox", "abc123", "x12345678901", "example-test"]) {
    assert.doesNotThrow(() => validateLocalEnvName(ok));
  }
});

test("validateLocalEnvName rejects invalid names", () => {
  for (const bad of ["", "1abc", "ABC", "foo_bar", "foo-", "foo--bar", "x123456789012345", "Foo"]) {
    assert.throws(() => validateLocalEnvName(bad), /Invalid env name/);
  }
});

test("validateLocalEnvName rejects reserved names", () => {
  for (const r of RESERVED_ENV_NAMES) {
    assert.throws(() => validateLocalEnvName(r), /reserved env name/);
  }
});

test("envFilePath resolves local names to deploy/envs/local/<name>/.env", () => {
  assert.equal(envFilePath("foo"), join(ENV_DIR, "local", "foo", ".env"));
});

test("envFilePath rejects reserved names", () => {
  for (const r of RESERVED_ENV_NAMES) {
    assert.throws(() => envFilePath(r), /reserved env name/);
  }
});

test("templateEnvPath points at deploy/providers/azure/envs/template.env", () => {
  assert.equal(templateEnvPath(), join(REPO_ROOT, "deploy", "providers", "azure", "envs", "template.env"));
});

test("loadEnv reads the local env file standalone (no template cascade)", () => {
  cleanup();
  try {
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(
      TEST_FILE,
      [
        "SUBSCRIPTION_ID=00000000-0000-0000-0000-000000000000",
        `RESOURCE_PREFIX=ps${TEST_NAME}`,
        `RESOURCE_GROUP=ps${TEST_NAME}-wus3-rg`,
        "NAMESPACE=pilotswarm",
        "LOCATION=westus3",
        "",
      ].join("\n"),
      "utf8",
    );

    const { env, sources } = loadEnv(TEST_NAME);
    assert.equal(env.RESOURCE_PREFIX, `ps${TEST_NAME}`);
    assert.equal(env.RESOURCE_GROUP, `ps${TEST_NAME}-wus3-rg`);
    assert.equal(env.SUBSCRIPTION_ID, "00000000-0000-0000-0000-000000000000");
    assert.equal(env.NAMESPACE, "pilotswarm");
    assert.equal(env.LOCATION, "westus3");
    assert.equal(env.DEPLOY_PROVIDER, "azure");
    // Sources reflect the standalone read.
    assert.equal(sources.base, null);
    assert.equal(sources.local, TEST_FILE);
  } finally {
    cleanup();
  }
});

test("loadEnv does NOT cascade values from template.env", () => {
  cleanup();
  try {
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    // Write a deliberately sparse local file. Keys present only in
    // template.env (NAMESPACE, AZURE_TENANT_ID, etc.) must NOT leak in.
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=ps" + TEST_NAME + "\n", "utf8");
    const { env } = loadEnv(TEST_NAME);
    assert.equal(env.RESOURCE_PREFIX, `ps${TEST_NAME}`);
    assert.equal(env.NAMESPACE, undefined);
    assert.equal(env.AZURE_TENANT_ID, undefined);
    assert.equal(env.EDGE_MODE, undefined);
    assert.equal(env.DEPLOY_POSTGRES, "true", "only explicit compatibility defaults are added");
    assert.equal(env.PILOTSWARM_BLOB_USE_MANAGED_IDENTITY, "1");
  } finally {
    cleanup();
  }
});

test("a process variable can configure the optional image-build registry", () => {
  cleanup();
  const before = process.env.NPM_REGISTRY;
  try {
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\n", "utf8");
    process.env.NPM_REGISTRY = "https://registry.example.test/npm/";

    const { env } = loadEnv(TEST_NAME);

    assert.equal(env.NPM_REGISTRY, process.env.NPM_REGISTRY);
  } finally {
    if (before === undefined) delete process.env.NPM_REGISTRY;
    else process.env.NPM_REGISTRY = before;
    cleanup();
  }
});

test("old local env accepts a process override for newly introduced database keys", () => {
  cleanup();
  const keys = ["DEPLOY_POSTGRES", "DATABASE_URL_SECRET_NAME", "PILOTSWARM_BLOB_USE_MANAGED_IDENTITY", ...DATABASE_URL_KEYS];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\n");
    process.env.DEPLOY_POSTGRES = " 0 ";
    process.env.DATABASE_URL_SECRET_NAME = "shared-runtime-url";
    process.env.PILOTSWARM_BLOB_USE_MANAGED_IDENTITY = "true";
    for (const key of DATABASE_URL_KEYS) process.env[key] = "postgresql://u:ambient-fixture-password@external.invalid/app";
    const { env } = loadEnv(TEST_NAME);
    assert.equal(env.DEPLOY_POSTGRES, "false");
    assert.equal(env.DATABASE_URL_SECRET_NAME, "shared-runtime-url");
    assert.equal(env.PILOTSWARM_BLOB_USE_MANAGED_IDENTITY, "true");
    for (const key of DATABASE_URL_KEYS) assert.equal(env[key], process.env[key]);
    assert.equal(env.NAMESPACE, undefined);
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    cleanup();
  }
});

test("an old local env without the node-pool and workspaces keys gets their defaults", () => {
  cleanup();
  const keys = ["WORKSPACES_ENABLED", "USER_POOL_MIN_COUNT"];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\n");
    const { env } = loadEnv(TEST_NAME);
    assert.equal(env.WORKSPACES_ENABLED, "false");
    assert.equal(env.USER_POOL_MIN_COUNT, "1");
    // A value in the file wins over the default.
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\nWORKSPACES_ENABLED=true\nUSER_POOL_MIN_COUNT=2\n");
    const loaded = loadEnv(TEST_NAME).env;
    assert.equal(loaded.WORKSPACES_ENABLED, "true");
    assert.equal(loaded.USER_POOL_MIN_COUNT, "2");
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    cleanup();
  }
});

test("a process variable sets the workspaces and node-pool keys over the file (how the deploy workflows pass GitHub variables)", () => {
  cleanup();
  const keys = ["WORKSPACES_ENABLED", "USER_POOL_MIN_COUNT"];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\nWORKSPACES_ENABLED=false\n");
    process.env.WORKSPACES_ENABLED = "true";
    process.env.USER_POOL_MIN_COUNT = "2";
    const { env } = loadEnv(TEST_NAME);
    assert.equal(env.WORKSPACES_ENABLED, "true");
    assert.equal(env.USER_POOL_MIN_COUNT, "2");
    // An unset GitHub variable arrives empty and changes nothing.
    process.env.WORKSPACES_ENABLED = "";
    process.env.USER_POOL_MIN_COUNT = "";
    const unset = loadEnv(TEST_NAME).env;
    assert.equal(unset.WORKSPACES_ENABLED, "false");
    assert.equal(unset.USER_POOL_MIN_COUNT, "1");
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    cleanup();
  }
});

test("PILOTSWARM_NATIVE_SUBAGENTS: always on (sync by default and for an older off), anything else refused", () => {
  cleanup();
  const before = process.env.PILOTSWARM_NATIVE_SUBAGENTS;
  try {
    delete process.env.PILOTSWARM_NATIVE_SUBAGENTS;
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\n");
    assert.equal(loadEnv(TEST_NAME).env.PILOTSWARM_NATIVE_SUBAGENTS, "sync");
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\nPILOTSWARM_NATIVE_SUBAGENTS= SYNC \n");
    assert.equal(loadEnv(TEST_NAME).env.PILOTSWARM_NATIVE_SUBAGENTS, "sync");
    // An older env file's off is deployed as sync: native tasks are always on.
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\nPILOTSWARM_NATIVE_SUBAGENTS=off\n");
    assert.equal(loadEnv(TEST_NAME).env.PILOTSWARM_NATIVE_SUBAGENTS, "sync");
    writeFileSync(TEST_FILE, "RESOURCE_PREFIX=pststenv\n");
    process.env.PILOTSWARM_NATIVE_SUBAGENTS = "sync";
    assert.equal(loadEnv(TEST_NAME).env.PILOTSWARM_NATIVE_SUBAGENTS, "sync");
    // A bad value would crash every worker at start; the deploy refuses it first.
    process.env.PILOTSWARM_NATIVE_SUBAGENTS = "on";
    assert.throws(() => loadEnv(TEST_NAME), /PILOTSWARM_NATIVE_SUBAGENTS must be off or sync/);
  } finally {
    if (before === undefined) delete process.env.PILOTSWARM_NATIVE_SUBAGENTS;
    else process.env.PILOTSWARM_NATIVE_SUBAGENTS = before;
    cleanup();
  }
});

test("worker-env: the native tasks default is sync; off and unset deploy sync; other values are refused", () => {
  assert.equal(WORKER_ENV_DEFAULTS.PILOTSWARM_NATIVE_SUBAGENTS, "sync");
  for (const value of [undefined, "", " ", "off", "OFF", "sync", " Sync "]) {
    assert.equal(nativeSubagentsSetting({ PILOTSWARM_NATIVE_SUBAGENTS: value }), "sync", String(value));
  }
  assert.equal(nativeSubagentsSetting({}), "sync");
  for (const value of ["on", "true", "async"]) {
    assert.throws(() => nativeSubagentsSetting({ PILOTSWARM_NATIVE_SUBAGENTS: value }), /must be off or sync/);
  }
});

test("worker-env: the Copilot SDK override is empty by default (the flag decides) and accepts only v1 or v2", () => {
  assert.equal(WORKER_ENV_DEFAULTS.PILOTSWARM_COPILOT_SDK_V2, "");
  for (const value of [undefined, "", " ", "__PS_UNSET__"]) assert.equal(copilotSdkV2Setting({ PILOTSWARM_COPILOT_SDK_V2: value }), "");
  for (const value of ["v2", "V2", "true", "1"]) assert.equal(copilotSdkV2Setting({ PILOTSWARM_COPILOT_SDK_V2: value }), "v2", value);
  for (const value of ["v1", "false", "0"]) assert.equal(copilotSdkV2Setting({ PILOTSWARM_COPILOT_SDK_V2: value }), "v1", value);
  for (const value of ["on", "flag", "force", "2"]) {
    assert.throws(() => copilotSdkV2Setting({ PILOTSWARM_COPILOT_SDK_V2: value }), /must be empty, v1 or v2/);
  }
});

test("loadEnv() throws helpful message when local env is missing", () => {
  cleanup();
  assert.throws(
    () => loadEnv(TEST_NAME),
    new RegExp(`deploy:new-env -- ${TEST_NAME}`),
  );
});

test("loadEnv('foo') with invalid name throws name-validation error", () => {
  assert.throws(() => loadEnv("Foo"), /Invalid env name/);
  assert.throws(() => loadEnv("foo--bar"), /Invalid env name/);
});

test("loadEnv() rejects reserved env names", () => {
  for (const r of RESERVED_ENV_NAMES) {
    assert.throws(() => loadEnv(r), /reserved env name/);
  }
});

for (const blankUrlKeys of [false, true]) {
  test(`provisioned env ignores ambient URLs (${blankUrlKeys ? "blank file keys" : "absent file keys"})`, (t) => {
    cleanup();
    const keys = ["DEPLOY_POSTGRES", ...DATABASE_URL_KEYS];
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    t.after(() => {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
      cleanup();
    });
    mkdirSync(dirname(TEST_FILE), { recursive: true });
    writeFileSync(TEST_FILE, [
      "RESOURCE_PREFIX=pststenv",
      ...(blankUrlKeys ? DATABASE_URL_KEYS.map((key) => `${key}=`) : []),
      "",
    ].join("\n"));
    process.env.DEPLOY_POSTGRES = "true";
    for (const key of DATABASE_URL_KEYS) process.env[key] = "postgresql://u:ambient-fixture-password@external.invalid/app";
    const { env } = loadEnv(TEST_NAME);
    for (const key of DATABASE_URL_KEYS) assert.equal(env[key], blankUrlKeys ? "" : undefined);
    Object.assign(env, {
      POSTGRES_FQDN: "stamp.invalid", POSTGRES_AAD_ADMIN_PRINCIPAL_NAME: "stamp-uami",
      PILOTSWARM_USE_MANAGED_IDENTITY: "1",
    });
    composeDerivedEnv(env);
    for (const key of DATABASE_URL_KEYS) assert.equal(new URL(env[key]).hostname, "stamp.invalid");
  });
}

test("provisioned env preserves explicit file URLs instead of ambient overrides", (t) => {
  cleanup();
  const keys = ["DEPLOY_POSTGRES", ...DATABASE_URL_KEYS];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    cleanup();
  });
  const fileUrl = "postgresql://file-user@file-host.invalid/app";
  mkdirSync(dirname(TEST_FILE), { recursive: true });
  writeFileSync(TEST_FILE, DATABASE_URL_KEYS.map((key) => `${key}=${fileUrl}`).join("\n"));
  process.env.DEPLOY_POSTGRES = "true";
  for (const key of DATABASE_URL_KEYS) process.env[key] = "postgresql://u:ambient-fixture-password@external.invalid/app";
  const { env } = loadEnv(TEST_NAME);
  for (const key of DATABASE_URL_KEYS) assert.equal(env[key], fileUrl);
});
