// Image push component (Phase 2, FR-007).
//
// In-process zlib.createGunzip() decompresses <staging>/<repo>.tar.gz to
// <staging>/<repo>.tar (no host `gunzip` CLI required), then passes the .tar
// directly to `oras cp --from-oci-layout <tar>:<tag> <acr>/<repo>:<tag>`
// (matches deploy/providers/azure/services/common/scripts/UploadContainer.sh:31 reference shape).
//
// Uses a short-lived ACR refresh token from Azure CLI to authenticate ORAS
// directly. This avoids `az acr login` calling Docker's credential helper,
// which can fail or hang on unattended runners. EC-7: aborts with a
// copy-pasteable hint if the prerequisite tarball is missing.
//
// Run-as-me rollback floor (worker and portal): the archive is uploaded to a
// unique staging tag, never to the requested tag. The registry image at that
// staging tag is checked with the same verifier the manifests step uses, and
// only that verified digest is then tagged with the requested tag. A refused
// image leaves the requested tag unchanged. The staging tag is removed in
// every case (best effort).

import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { run, resolveCli, log } from "./common.mjs";
import { SERVICE_IMAGE_INFO } from "./service-info.mjs";
import { identityRollbackFloorEnabled, orasRegistry, parsePushedDigest, verifyRegistryImage } from "./rollback-floor.mjs";

export async function pushImage({ service, envName, imageTag, env, stagingDir: stage }) {
  const info = SERVICE_IMAGE_INFO[service];
  if (!info) {
    throw new Error(
      `Service '${service}' has no image to push (only worker/portal have container images).`,
    );
  }
  const { dockerImageRepo } = info;

  const acrName = env.ACR_NAME;
  const acrLoginServer = env.ACR_LOGIN_SERVER;
  if (!acrName || !acrLoginServer) {
    throw new Error(
      "ACR_NAME and ACR_LOGIN_SERVER must be set in the env map.\n" +
        "Either run --steps bicep first (BaseInfra outputs populate them), or seed them\n" +
        "in deploy/envs/local/<env>/.env (FR-021).",
    );
  }

  const gzPath = join(stage, `${dockerImageRepo}.tar.gz`);
  if (!existsSync(gzPath)) {
    // EC-7: missing prerequisite tarball.
    throw new Error(
      `Image tarball not found at ${gzPath}.\n` +
        `Run --steps build first:\n` +
        `  npm run deploy -- ${service} ${envName} --steps build,push`,
    );
  }
  const tarPath = join(stage, `${dockerImageRepo}.tar`);

  log("info", `zlib gunzip → ${tarPath}`);
  await gunzipFile(gzPath, tarPath);

  const repository = `${acrLoginServer}/${dockerImageRepo}`;
  const dest = `${repository}:${imageTag}`;
  const floor = identityRollbackFloorEnabled(service, env);
  const stagingTag = `staging-${randomBytes(12).toString("hex")}`;
  const uploadRef = floor ? `${repository}:${stagingTag}` : dest;
  const digest = await withAcrRegistryConfig(env, "registry push", (authFile) => {
    try {
      log("info", `oras cp --from-oci-layout ${tarPath}:${imageTag} → ${uploadRef}`);
      const copied = run("oras", ["cp", "--from-oci-layout", `${tarPath}:${imageTag}`, "--to-registry-config", authFile, uploadRef], { capture: true });
      if (copied.stdout) process.stdout.write(copied.stdout);
      if (!floor) return null;
      const pushed = parsePushedDigest(copied.stdout);
      if (!pushed) throw new Error(`ORAS did not report the digest it pushed to ${uploadRef}.`);

      const verified = verifyRegistryImage({
        service, ref: uploadRef, repository, registry: orasRegistry(authFile),
      });
      if (verified !== pushed) {
        throw new Error(`Run-as-me rollback floor: ${uploadRef} resolves to ${verified}, not the pushed digest ${pushed}.`);
      }
      log("info", `oras tag ${repository}@${verified} ${imageTag}`);
      run("oras", ["tag", "--registry-config", authFile, `${repository}@${verified}`, imageTag]);
      return verified;
    } finally {
      if (floor) untagStaging(env, `${dockerImageRepo}:${stagingTag}`);
    }
  });
  log("ok", `Pushed ${dest}${digest ? `@${digest}` : ""}`);
  return digest;
}

// Removes only the staging tag; the manifest stays while the requested tag
// (or any other tag) points at it. `oras manifest delete` would delete the
// manifest itself, so it is not used here.
function untagStaging(env, image) {
  const args = ["acr", "repository", "untag", "--name", env.ACR_NAME, "--image", image];
  if (env.SUBSCRIPTION_ID) args.push("--subscription", env.SUBSCRIPTION_ID);
  let result;
  try {
    result = run("az", args, { capture: true, allowFail: true });
  } catch {
    result = null;
  }
  if (result?.status !== 0) log("warn", `Could not remove the staging tag ${image}; remove it by hand.`);
}

// Run fn(registryConfigPath) with a short-lived ORAS login to the deployment
// registry. The credential stays outside Docker's global config and is
// removed even when fn throws.
export async function withAcrRegistryConfig(env, reason, fn) {
  const acrName = env.ACR_NAME;
  const acrLoginServer = env.ACR_LOGIN_SERVER;
  if (!acrName || !acrLoginServer) throw new Error("ACR_NAME and ACR_LOGIN_SERVER must be set in the env map.");

  // The OIDC assertion used by the workflow's initial azure/login step can
  // expire while AKS, HorizonDB and GitOps resources are provisioning. ACR
  // asks Azure CLI for a different audience token, so obtain a fresh GitHub
  // assertion and log in immediately before that request.
  await refreshAzureOidcLogin(env, reason);

  log("info", "Requesting ACR refresh token for ORAS.");
  let auth;
  let lastLoginError;
  const tokenArgs = ["acr", "login", "--name", acrName, "--expose-token", "--output", "json"];
  if (env.SUBSCRIPTION_ID) tokenArgs.push("--subscription", env.SUBSCRIPTION_ID);
  for (const [attempt, delayMs] of [0, 5000, 15000, 30000].entries()) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    let response;
    try {
      response = run("az", tokenArgs, { capture: true });
    } catch (error) {
      lastLoginError = error;
      log("warn", `ACR token command failed on attempt ${attempt + 1}/4.`);
      continue;
    }
    try {
      auth = JSON.parse(response.stdout);
    } catch {
      throw new Error("ACR token response was not valid JSON.");
    }
    if (!auth.accessToken) throw new Error("ACR token response did not contain a token.");
    if (auth.loginServer?.toLowerCase() !== acrLoginServer.toLowerCase()) {
      throw new Error("ACR token response registry did not match the deployment output.");
    }
    break;
  }
  if (!auth) {
    const message = lastLoginError?.message ?? "";
    const failure = /\b403\b|Forbidden|AuthorizationPermissionMismatch/i.test(message)
      ? "authorization"
      : /\b401\b|Unauthorized|AuthenticationFailed|AADSTS\d+/i.test(message)
        ? "authentication"
        : /timed? out|connect|network|DNS/i.test(message)
          ? "connectivity"
          : "unknown";
    throw new Error(`ACR token command failed after 4 attempts (${failure}).`);
  }

  const authDir = mkdtempSync(join(tmpdir(), "pilotswarm-oras-"));
  const authFile = join(authDir, "config.json");
  try {
    const login = spawnSync(resolveCli("oras"), [
      "login", "--username", "00000000-0000-0000-0000-000000000000",
      "--password-stdin", "--registry-config", authFile, acrLoginServer,
    ], { input: auth.accessToken, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    if (login.error || login.status !== 0) throw new Error("ORAS registry login failed.");
    return await fn(authFile);
  } finally {
    rmSync(authDir, { recursive: true, force: true });
  }
}

export async function refreshAzureOidcLogin(env, reason = "registry push") {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  if (!requestUrl) return; // Interactive/local deploy keeps its existing az login.
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const clientId = process.env.AZURE_CLIENT_ID;
  const tenantId = process.env.AZURE_TENANT_ID;
  const subscriptionId = env.SUBSCRIPTION_ID;
  if (!requestToken || !clientId || !tenantId || !subscriptionId) {
    throw new Error("Azure OIDC refresh configuration is incomplete.");
  }

  let assertion;
  try {
    const url = new URL(requestUrl);
    url.searchParams.set("audience", "api://AzureADTokenExchange");
    const response = await fetch(url, {
      headers: { Authorization: `bearer ${requestToken}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("GitHub OIDC request failed");
    assertion = (await response.json()).value;
    if (!assertion) throw new Error("GitHub OIDC response was empty");
  } catch {
    throw new Error("Could not obtain a fresh GitHub OIDC assertion.");
  }

  const login = spawnSync(resolveCli("az"), [
    "login", "--service-principal", "--username", clientId,
    "--tenant", tenantId, "--federated-token", assertion,
    "--subscription", subscriptionId, "--output", "none",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (login.error || login.status !== 0) {
    throw new Error("Fresh Azure OIDC login failed.");
  }
  log("info", `Refreshed Azure OIDC login before ${reason}.`);
}

// In-process gunzip: avoids any host `gunzip` CLI (matches CodeResearch §7).
function gunzipFile(srcPath, dstPath) {
  return new Promise((resolve, reject) => {
    const src = createReadStream(srcPath);
    const dst = createWriteStream(dstPath);
    const gz = createGunzip();
    src.on("error", reject);
    gz.on("error", reject);
    dst.on("error", reject);
    dst.on("finish", resolve);
    src.pipe(gz).pipe(dst);
  });
}
