// GitOps manifest staging (Phase 4).
//
// Mirrors deploy/providers/azure/gitops/<service>/ into <staging>/gitops/<service>/ verbatim
// (base + overlays/<variant> directory tree), then overlays the substituted .env
// produced by substitute-env.mjs.
//
// Overlay-variant selection per service (kept in lock-step with each service's
// FluxConfig `kustomizationPath` in the corresponding bicep):
//
//   worker, cert-manager, cert-manager-issuers
//     → single `default` overlay (per-env values flow in via the staged .env
//       so a per-env directory split adds no value)
//   portal (Phase 2)
//     → combo-keyed: `${EDGE_MODE}-${TLS_SOURCE simplified}`
//       (`afd-letsencrypt`, `afd-akv`, `private-akv`; `akv-selfsigned`
//       collapses to `akv` because it shares the `private-akv` overlay)

import { cpSync, existsSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT, log } from "./common.mjs";
import { substituteOverlayEnv } from "./substitute-env.mjs";
import { computeSpcKeysHash } from "./spc-keys-hash.mjs";
import { DATABASE_ENV_DEFAULTS, validateDatabaseConfig } from "./database-env.mjs";
import { databaseOverlayOmittedKeys } from "./overlay-contracts.mjs";
import { stageDatabaseSecrets } from "./database-secrets.mjs";
import { stageWorkspacesComponent } from "./workspaces.mjs";
import { WORKER_ENV_DEFAULTS, workerTelemetryOmittedKeys } from "./worker-env.mjs";

// Files inside the staged GitOps tree that contain `__PLACEHOLDER__`-style
// tokens which need substitution against the env map. Each entry maps a
// service-relative path → array of placeholder→envKey rules.
//
// Why an allow-list (not blanket scan): GitOps base files are otherwise
// passed through verbatim (yaml/json/toml). A targeted list keeps the
// substitution surface explicit and grep-able. To extend, add a new entry
// here and a `__PLACEHOLDER__` token in the matching base file.
//
// Empty / unset env values are tolerated: the placeholder stays unresolved
// in the staged file, the catalog provider that references the missing
// env var fails its own load at runtime, and the stamp degrades to its
// remaining providers. This matches the worker's `env:VAR` resolver
// semantics (a referenced-but-unset env var disables the provider).
const PLACEHOLDER_FILES = {
  worker: [
    {
      relPath: "base/model_providers.json",
      requiredWhenFoundryEnabled: true,
      tokens: [
        // Foundry data-plane endpoint, emitted by base-infra (see
        // foundry.bicep / FOUNDRY_ENDPOINT alias). Empty when the stamp
        // has foundryEnabled=false → token stays in the file → catalog
        // load skips the Foundry providers at runtime. Trailing slash
        // safety: Foundry's `endpoint` output ends in `/`, the catalog
        // appends `/openai/v1` → we collapse `//` to `/` after
        // substitution.
        { placeholder: "__FOUNDRY_ENDPOINT__", envKey: "FOUNDRY_ENDPOINT" },
      ],
    },
  ],
  // Portal mirrors worker's catalog: stage-manifests copies the same
  // model_providers.json from worker/base into portal staging tree so
  // PilotSwarmManagementClient.listModels() in the portal returns the
  // same set of models. The Foundry endpoint substitution applies the
  // same way.
  portal: [
    {
      relPath: "base/model_providers.json",
      requiredWhenFoundryEnabled: true,
      tokens: [
        { placeholder: "__FOUNDRY_ENDPOINT__", envKey: "FOUNDRY_ENDPOINT" },
      ],
    },
    // FR-013: Substitute the portal TLS cert name into the tls-akv +
    // edge-appgw components. Source of truth is the `portalTlsCertName`
    // bicep param → FR-022 OUTPUT_ALIAS (`portalTlsCertName: "PORTAL_TLS_CERT_NAME"`)
    // → env map. Defaulted to `pilotswarm-portal-tls` in stageManifests()
    // below for kustomize-build-only paths that never invoke bicep.
    {
      relPath: "components/tls-akv/secret-provider-class-tls.yaml",
      tokens: [
        { placeholder: "__PORTAL_TLS_CERT_NAME__", envKey: "PORTAL_TLS_CERT_NAME" },
      ],
    },
    {
      relPath: "components/tls-akv/kustomization.yaml",
      tokens: [
        { placeholder: "__PORTAL_TLS_CERT_NAME__", envKey: "PORTAL_TLS_CERT_NAME" },
      ],
    },
    {
      relPath: "components/edge-appgw/kustomization.yaml",
      tokens: [
        { placeholder: "__PORTAL_TLS_CERT_NAME__", envKey: "PORTAL_TLS_CERT_NAME" },
      ],
    },
  ],
};

function applyPlaceholderRules({ service, stagedServiceRoot, env }) {
  const rules = PLACEHOLDER_FILES[service];
  if (!rules || rules.length === 0) return;
  for (const fileRule of rules) {
    const abs = join(stagedServiceRoot, fileRule.relPath);
    if (!existsSync(abs)) {
      // Skip silently — the base layout may legitimately omit a file in
      // some configurations (e.g. portal not yet wired with a catalog).
      continue;
    }
    let body = readFileSync(abs, "utf8");
    let resolved = 0;
    let unresolved = 0;
    for (const { placeholder, envKey } of fileRule.tokens) {
      if (!body.includes(placeholder)) continue;
      const raw = env[envKey];
      const value = raw == null ? "" : String(raw);
      if (value === "") {
        unresolved++;
        continue;
      }
      // Strip trailing slash so `<endpoint>/openai/v1` stays clean.
      const normalized = value.endsWith("/") ? value.slice(0, -1) : value;
      body = body.split(placeholder).join(normalized);
      resolved++;
    }
    writeFileSync(abs, body);
    const required = fileRule.required ||
      (fileRule.requiredWhenFoundryEnabled &&
        String(env.FOUNDRY_ENABLED ?? "").toLowerCase() === "true");
    if (required && unresolved > 0) {
      const missing = fileRule.tokens
        .filter(({ placeholder, envKey }) => body.includes(placeholder) && !env[envKey])
        .map(({ envKey }) => envKey);
      throw new Error(
        `[stage-manifests] ${service}/${fileRule.relPath} requires: ${missing.join(", ")}.`,
      );
    }
    log(
      "info",
      `[stage-manifests] ${fileRule.relPath}: substituted ${resolved} placeholder(s)` +
        (unresolved > 0 ? `, ${unresolved} left unresolved (env values empty/unset)` : ""),
    );
  }
}

const FOUNDRY_KEY_SENTINEL = "env:AZURE_OAI_KEY";
const FOUNDRY_CATALOG_SERVICES = new Set(["worker", "portal"]);

function applyFoundryAuthModeTransform({ service, stagedServiceRoot, env }) {
  if (String(env.FOUNDRY_ENABLED ?? "").toLowerCase() !== "true") return;
  const authMode = String(env.FOUNDRY_AUTH_MODE ?? "key").trim().toLowerCase();
  if (!["key", "entra"].includes(authMode)) {
    throw new Error(
      `[stage-manifests] FOUNDRY_AUTH_MODE must be 'key' or 'entra'; ` +
        `received '${env.FOUNDRY_AUTH_MODE}'.`,
    );
  }
  if (authMode === "key") return;
  if (!FOUNDRY_CATALOG_SERVICES.has(service)) return;

  const abs = join(stagedServiceRoot, "base", "model_providers.json");
  if (!existsSync(abs)) return;

  const catalog = JSON.parse(readFileSync(abs, "utf8"));
  const providers = Array.isArray(catalog) ? catalog : catalog.providers;
  if (!Array.isArray(providers)) return;

  let rewritten = 0;
  for (const provider of providers) {
    if (provider?.apiKey !== FOUNDRY_KEY_SENTINEL) continue;
    provider.type = "foundry-wif";
    delete provider.apiKey;
    rewritten++;
  }
  if (rewritten === 0) return;

  writeFileSync(abs, `${JSON.stringify(catalog, null, 2)}\n`);
  log(
    "info",
    `[stage-manifests] ${service}/base/model_providers.json: ` +
      `rewrote ${rewritten} Foundry provider(s) to workload identity`,
  );
}

// Resolve which overlay directory under deploy/providers/azure/gitops/<service>/overlays/
// the deploy script should substitute + stage. Mirrors the bicep
// `kustomizationPath` for each service. Exported for testability.
export function resolveOverlayName({ service, envName, env }) {
  if (service === "portal") {
    // Hard-fail when EDGE_MODE or TLS_SOURCE is missing from the env Map.
    // The silent default was a footgun — operators got an unexpected
    // overlay when they forgot to scaffold the env. The pre-deploy
    // contract gate in deploy.mjs (overlay-contracts validateRequiredEnv)
    // catches the same class of error for the deploy path, but stage-
    // manifests can also be called from rendering paths that bypass
    // deploy (e.g. CI scaffolds), so we keep an independent guard here.
    // See deploy/scripts/lib/overlay-contracts.mjs for the per-overlay
    // roster of inputs.
    if (!env.EDGE_MODE || !env.TLS_SOURCE) {
      const missing = [
        !env.EDGE_MODE ? "EDGE_MODE" : null,
        !env.TLS_SOURCE ? "TLS_SOURCE" : null,
      ].filter(Boolean).join(", ");
      throw new Error(
        `[stage-manifests] ${missing} must be set in deploy/envs/local/${envName}/.env ` +
          `for the portal overlay. The previous silent default ` +
          `(EDGE_MODE=afd, TLS_SOURCE=letsencrypt) has been removed ` +
          `(see deploy/scripts/lib/overlay-contracts.mjs for the per-overlay roster).`,
      );
    }
    const edgeMode = env.EDGE_MODE.toLowerCase();
    const rawTls = env.TLS_SOURCE.toLowerCase();
    // akv-selfsigned shares the private-akv overlay (the only delta is
    // the AKV issuer name, set by Portal bicep — kustomize sees nothing
    // different). Keep this in lock-step with Portal/bicep/main.bicep
    // `kustomizationPath`.
    const tlsSource = rawTls === "akv-selfsigned" ? "akv" : rawTls;
    return `${edgeMode}-${tlsSource}`;
  }
  // worker, cert-manager, cert-manager-issuers all use a single overlay.
  // envName is unused but retained in the signature for symmetry / future use.
  return "default";
}

// Stage <service> into <stagingDir>/gitops/<service>/. Returns the absolute
// path to the staged service tree (which is what publish-manifests uploads).
export function stageManifests({ service, envName, env, stagingDir }) {
  const runtimeService = service === "worker" || service === "portal";
  if (runtimeService) validateDatabaseConfig(env, { requireVersions: true });
  const srcRoot = join(REPO_ROOT, "deploy", "providers", "azure", "gitops", service);
  if (!existsSync(srcRoot)) {
    throw new Error(`GitOps tree missing for service '${service}': ${srcRoot}`);
  }

  const stagedServiceRoot = join(stagingDir, "gitops", service);

  // Deterministic regeneration (EC-9): wipe the prior staged tree.
  if (existsSync(stagedServiceRoot)) rmSync(stagedServiceRoot, { recursive: true, force: true });
  mkdirSync(stagedServiceRoot, { recursive: true });

  // Copy verbatim (Node 20+ stdlib).
  cpSync(srcRoot, stagedServiceRoot, { recursive: true });
  log("info", `Staged ${srcRoot} → ${stagedServiceRoot}`);

  // A stamp may supply its own metadata-only provider catalog. This lets a
  // Foundry-only stamp select its deployed models without changing the
  // shared catalog used by other Azure environments.
  const catalogOverride = String(env.MODEL_PROVIDERS_FILE || "").trim();
  if (runtimeService && catalogOverride) {
    const catalogPath = resolve(REPO_ROOT, catalogOverride);
    if (!existsSync(catalogPath)) {
      throw new Error(`MODEL_PROVIDERS_FILE does not exist: ${catalogPath}`);
    }
    let catalog;
    try {
      catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
    } catch (error) {
      throw new Error(`MODEL_PROVIDERS_FILE is not valid JSON: ${error.message}`);
    }
    if (!Array.isArray(catalog.providers) || !catalog.defaultModel) {
      throw new Error("MODEL_PROVIDERS_FILE must define providers[] and defaultModel.");
    }
    const [defaultProviderId, defaultModelName] = String(catalog.defaultModel).split(":");
    const defaultProvider = catalog.providers.find((provider) => provider.id === defaultProviderId);
    if (!defaultProvider || !defaultProvider.models?.some((model) => model.name === defaultModelName)) {
      throw new Error("MODEL_PROVIDERS_FILE defaultModel must name a model in providers[].");
    }
    if (defaultProvider.baseUrl?.includes("__FOUNDRY_ENDPOINT__") && !env.FOUNDRY_ENDPOINT) {
      throw new Error("MODEL_PROVIDERS_FILE default model requires FOUNDRY_ENDPOINT from a prior BaseInfra Bicep step.");
    }
    cpSync(catalogPath, join(stagedServiceRoot, "base", "model_providers.json"));
    log("info", `Staged stamp model provider catalog for ${service}.`);
  }

  // Portal needs the same model catalog as the worker so its
  // PilotSwarmManagementClient.listModels() returns the same set. Single
  // source of truth lives at deploy/providers/azure/gitops/worker/base/model_providers.json;
  // we copy it into the portal staging tree before kustomize runs. The
  // portal/base/kustomization.yaml configMapGenerator references this
  // file. Local `kustomize build` on the source tree will fail (file
  // intentionally absent) — all real builds go through deploy.mjs →
  // stage-manifests first.
  if (service === "portal") {
    const workerCatalog = catalogOverride
      ? resolve(REPO_ROOT, catalogOverride)
      : join(REPO_ROOT, "deploy", "providers", "azure", "gitops", "worker", "base", "model_providers.json");
    const portalCatalog = join(stagedServiceRoot, "base", "model_providers.json");
    if (!existsSync(workerCatalog)) {
      throw new Error(
        `Cannot stage portal: worker catalog missing at ${workerCatalog}. ` +
          `Portal model_providers.json is sourced from the worker base.`,
      );
    }
    cpSync(workerCatalog, portalCatalog);
    log("info", `Staged worker model_providers.json → portal/base/model_providers.json`);
  }

  // Substitute the per-service overlay .env in place inside the staged
  // tree. See `resolveOverlayName` above for the per-service rule.
  const overlayName = resolveOverlayName({ service, envName, env });
  const overlaySrc = join(srcRoot, "overlays", overlayName, ".env");
  const overlayDst = join(stagedServiceRoot, "overlays", overlayName, ".env");
  if (!existsSync(overlaySrc)) {
    throw new Error(
      `Overlay .env missing for ${service}/${overlayName}: ${overlaySrc}\n` +
        `(env '${envName}' resolved overlay='${overlayName}' for service '${service}'` +
        (service === "portal"
          ? `; derived from EDGE_MODE='${env.EDGE_MODE || "afd"}' + TLS_SOURCE='${env.TLS_SOURCE || "letsencrypt"}'`
          : "") +
        `)`,
    );
  }
  // Stamp the SPC-keys hash into the env map for services that have a
  // SecretProviderClass + envFrom pattern. The kustomize replacements
  // component reads `data.SPC_KEYS_HASH` from the generated env ConfigMap
  // and writes it into the Deployment pod-template annotation, forcing
  // a rolling update whenever the SPC's projected key set changes. See
  // deploy/scripts/lib/spc-keys-hash.mjs for the full rationale.
  if (service === "worker" || service === "portal") {
    env.SPC_KEYS_HASH = computeSpcKeysHash({ service });
  }

  // FR-013: Default PORTAL_TLS_CERT_NAME so kustomize-build-only paths
  // (gitops-build tests, local renders, deploys that skip --steps=bicep)
  // still produce a coherent SPC + Ingress. Production deploys override
  // this from the portal bicep `portalTlsCertName` param via FR-022
  // OUTPUT_ALIAS (`portalTlsCertName: "PORTAL_TLS_CERT_NAME"`).
  if (service === "portal" && !env.PORTAL_TLS_CERT_NAME) {
    env.PORTAL_TLS_CERT_NAME = "pilotswarm-portal-tls";
  }

  // The cp above already produced a copy at overlayDst; we now overwrite it
  // with the substituted version.
  const { substituted } = substituteOverlayEnv({
    srcPath: overlaySrc,
    dstPath: overlayDst,
    envMap: {
      ...DATABASE_ENV_DEFAULTS,
      HORIZON_EMBED_PROVIDER: "http",
      HORIZON_EMBED_ALIAS: "__PS_UNSET__",
      HORIZON_EMBED_TPM_BUDGET: "__PS_UNSET__",
      HORIZON_EMBED_URL: "__PS_UNSET__",
      // composeDerivedEnv sets the model and dim; unset here, the runtime
      // uses its own defaults and guards (a custom managed alias needs both).
      HORIZON_EMBED_MODEL: "__PS_UNSET__",
      HORIZON_EMBED_DIM: "__PS_UNSET__",
      HORIZON_EMBED_API_KEY_HEADER: "api-key",
      // Preserve runtime defaults for older stamps that omit optional policy.
      AUTHZ_ENFORCE_OWNERSHIP: "__PS_UNSET__",
      AUTHZ_ADMIN_SCOPE: "__PS_UNSET__",
      SESSIONS_DEFAULT_VISIBILITY: "__PS_UNSET__",
      SESSIONS_SYSTEM_VISIBILITY: "__PS_UNSET__",
      ...WORKER_ENV_DEFAULTS,
      ...env,
      // This optional public JSON string must also work for older stamps and
      // explicitly blank inputs without loosening substitute-env's general gate.
      PORTAL_API_CORS_ALLOWED_ORIGINS: String(env.PORTAL_API_CORS_ALLOWED_ORIGINS ?? "").trim() || "__PS_UNSET__",
      // Empty means the copilot.sdk_v2 flag decides; the worker reads the sentinel as unset.
      PILOTSWARM_COPILOT_SDK_V2: String(env.PILOTSWARM_COPILOT_SDK_V2 ?? "").trim() || "__PS_UNSET__",
    },
    omittedKeys: [
      ...(runtimeService ? databaseOverlayOmittedKeys(env) : []),
      ...(service === "worker" ? workerTelemetryOmittedKeys(env) : []),
    ],
  });
  log("ok", `Substituted ${substituted.length} overlay .env keys → ${overlayDst}`);
  if (runtimeService) stageDatabaseSecrets({ service, env, stagedServiceRoot, overlayName });
  // WORKSPACES_ENABLED=true: the worker and portal overlays get the
  // workspaces component (see workspaces.mjs).
  if (stageWorkspacesComponent({ service, env, stagedServiceRoot, overlayName })) {
    log("info", `[stage-manifests] WORKSPACES_ENABLED=true: added the workspaces component to ${service}/${overlayName}.`);
  }

  // Apply placeholder substitution to allow-listed base files (e.g.
  // model_providers.json's __FOUNDRY_ENDPOINT__).
  applyPlaceholderRules({ service, stagedServiceRoot, env });
  applyFoundryAuthModeTransform({ service, stagedServiceRoot, env });

  return stagedServiceRoot;
}
