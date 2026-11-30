// Tests for render-params.mjs.
//
// Run: node --test deploy/scripts/test/render-params.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderParams } from "../lib/render-params.mjs";
import { parseEnvFile, templateEnvPath, REPO_ROOT } from "../lib/common.mjs";

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "render-params-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("substitutes ${VAR} placeholders against the env map", () => {
  withTmp((dir) => {
    const tpl = join(dir, "T.params.template.json");
    writeFileSync(
      tpl,
      JSON.stringify({
        $schema: "x",
        contentVersion: "1",
        parameters: {
          name: { value: "${RESOURCE_PREFIX}" },
          loc: { value: "${LOCATION}" },
        },
      }),
    );
    const r = renderParams({
      module: "T",
      templatePath: tpl,
      envMap: { RESOURCE_PREFIX: "psfoo", LOCATION: "westus3" },
      outDir: dir,
    });

    const json = JSON.parse(readFileSync(r.renderedPath, "utf8"));
    assert.equal(json.parameters.name.value, "psfoo");
    assert.equal(json.parameters.loc.value, "westus3");
    assert.deepEqual(r.substituted.sort(), ["LOCATION", "RESOURCE_PREFIX"]);
  });
});

test("empty string is a legitimate value, not unresolved (OSS-path SSL_CERT_DOMAIN_SUFFIX case)", () => {
  withTmp((dir) => {
    const tpl = join(dir, "T.params.template.json");
    writeFileSync(
      tpl,
      JSON.stringify({
        $schema: "x",
        contentVersion: "1",
        parameters: {
          suffix: { value: "${SSL_CERT_DOMAIN_SUFFIX}" },
        },
      }),
    );
    const r = renderParams({
      module: "T",
      templatePath: tpl,
      envMap: { SSL_CERT_DOMAIN_SUFFIX: "" },
      outDir: dir,
    });
    const json = JSON.parse(readFileSync(r.renderedPath, "utf8"));
    assert.equal(json.parameters.suffix.value, "");
  });
});

test("undefined / missing key is reported as unresolved", () => {
  withTmp((dir) => {
    const tpl = join(dir, "T.params.template.json");
    writeFileSync(
      tpl,
      JSON.stringify({
        $schema: "x",
        contentVersion: "1",
        parameters: { foo: { value: "${UNSET_KEY}" } },
      }),
    );
    assert.throws(
      () => renderParams({ module: "T", templatePath: tpl, envMap: {}, outDir: dir }),
      /unresolved placeholders: UNSET_KEY/,
    );
  });
});

test("real base-infra template renders a boolean for new, legacy, and pre-key envs", () => {
  withTmp((dir) => {
    const templatePath = join(REPO_ROOT, "deploy/providers/azure/services/base-infra/bicep/base-infra.params.template.json");
    for (const [flag, expected] of [
      ["true", true], ["false", false], ["1", true], ["0", false],
      [" FALSE ", false], [false, false], [true, true], [undefined, true],
    ]) {
      const envMap = {
        ...parseEnvFile(templateEnvPath()),
        FRONT_DOOR_ID: "fixture-front-door",
        FRONT_DOOR_PROFILE_NAME: "fixture-profile",
        FRONT_DOOR_PROFILE_RESOURCE_GROUP: "fixture-global-rg",
      };
      if (flag === undefined) delete envMap.DEPLOY_POSTGRES;
      else envMap.DEPLOY_POSTGRES = flag;
      const { renderedPath } = renderParams({ module: "base-infra", templatePath, envMap, outDir: dir });
      const params = JSON.parse(readFileSync(renderedPath, "utf8"));
      assert.equal(typeof params.parameters.deployPostgres.value, "boolean");
      assert.equal(params.parameters.deployPostgres.value, expected);
    }
  });
});

test("invalid DEPLOY_POSTGRES cannot render as a number or bypass validation", () => {
  withTmp((dir) => {
    const templatePath = join(dir, "bool.json");
    writeFileSync(templatePath, '{"parameters":{"deployPostgres":{"value":${DEPLOY_POSTGRES}}}}');
    for (const flag of ["", "2", "no"]) {
      assert.throws(
        () => renderParams({ module: "base-infra", templatePath, envMap: { DEPLOY_POSTGRES: flag }, outDir: dir }),
        /DEPLOY_POSTGRES must be true or false/,
      );
    }
  });
});

test("real base-infra template renders the node-pool settings: the repocache pool follows WORKSPACES_ENABLED", () => {
  withTmp((dir) => {
    const templatePath = join(REPO_ROOT, "deploy/providers/azure/services/base-infra/bicep/base-infra.params.template.json");
    const base = {
      ...parseEnvFile(templateEnvPath()),
      FRONT_DOOR_ID: "fixture-front-door",
      FRONT_DOOR_PROFILE_NAME: "fixture-profile",
      FRONT_DOOR_PROFILE_RESOURCE_GROUP: "fixture-global-rg",
    };
    const render = (extra) => {
      const envMap = { ...base, ...extra };
      for (const [key, value] of Object.entries(extra)) if (value === undefined) delete envMap[key];
      const { renderedPath } = renderParams({ module: "base-infra", templatePath, envMap, outDir: dir });
      return JSON.parse(readFileSync(renderedPath, "utf8")).parameters;
    };
    // The template's defaults: no pool, minimum 1.
    assert.equal(render({}).repoCachePoolEnabled.value, false);
    assert.equal(render({}).userPoolMinCount.value, 1);
    for (const [flag, expected] of [["true", true], [" TRUE ", true], ["false", false], ["", false], [undefined, false]]) {
      const params = render({ WORKSPACES_ENABLED: flag });
      assert.equal(params.repoCachePoolEnabled.value, expected, `WORKSPACES_ENABLED=${flag}`);
    }
    for (const [count, expected] of [["2", 2], [" 10 ", 10], ["", 1], [undefined, 1]]) {
      const params = render({ USER_POOL_MIN_COUNT: count });
      assert.equal(params.userPoolMinCount.value, expected, `USER_POOL_MIN_COUNT=${count}`);
    }
    for (const flag of ["yes", "1"]) {
      assert.throws(() => render({ WORKSPACES_ENABLED: flag }), /WORKSPACES_ENABLED must be true or false/);
    }
    // Cluster sign-in with Microsoft Entra ID: on for a new stamp (the template), off for an env file without the key.
    assert.equal(render({}).aksEntraIdAuthEnabled.value, true);
    for (const [flag, expected] of [["true", true], [" TRUE ", true], ["false", false], ["", false], [undefined, false]]) {
      assert.equal(render({ AKS_ENTRA_ID_AUTH: flag }).aksEntraIdAuthEnabled.value, expected, `AKS_ENTRA_ID_AUTH=${flag}`);
    }
    for (const flag of ["yes", "1"]) {
      assert.throws(() => render({ AKS_ENTRA_ID_AUTH: flag }), /AKS_ENTRA_ID_AUTH must be true or false/);
    }
    for (const count of ["0", "11", "2x", "-1"]) {
      assert.throws(() => render({ USER_POOL_MIN_COUNT: count }), /USER_POOL_MIN_COUNT must be a whole number from 1 to 10/);
    }
    // An existing Foundry account: off in the template and for an env file without the key.
    assert.equal(render({}).foundryAccountExisting.value, false);
    for (const [flag, expected] of [["true", true], [" TRUE ", true], ["false", false], ["", false], [undefined, false]]) {
      assert.equal(render({ FOUNDRY_ACCOUNT_EXISTING: flag }).foundryAccountExisting.value, expected, `FOUNDRY_ACCOUNT_EXISTING=${flag}`);
    }
    for (const flag of ["yes", "1"]) {
      assert.throws(() => render({ FOUNDRY_ACCOUNT_EXISTING: flag }), /FOUNDRY_ACCOUNT_EXISTING must be true or false/);
    }
  });
});
