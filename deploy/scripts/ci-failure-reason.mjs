#!/usr/bin/env node
// Print only a fixed diagnostic category from a deploy log. Action logs are
// visible to readers of the repository, while deploy logs contain resource
// names, endpoints, and potentially secret-bearing CLI output.
import { readFileSync } from "node:fs";

export function classifyFailure(log) {
  const lines = log.split(/\r?\n/);
  const failureIndex = lines.findLastIndex((line) => /Failed: [a-z-]+ [a-z-]+/.test(line));
  const stageIndex = lines.slice(0, failureIndex).findLastIndex((line) => /=== \[[a-z-]+\] [a-z-]+ ===/.test(line));
  const nearby = lines.slice(Math.max(0, stageIndex), failureIndex + 6).join("\n");
  if (/Unresolved overlay \.env keys/.test(nearby)) return "Diagnostic: unresolved overlay configuration.";
  if (/HorizonDB extension parameter group did not become active/.test(nearby)) {
    return "Diagnostic: HorizonDB settings group did not reach InSync in time.";
  }
  if (/syncStatus FailedToApply/.test(nearby)) return "Diagnostic: HorizonDB could not apply the settings group.";
  if (/ClusterNotReady/.test(nearby)) return "Diagnostic: HorizonDB cluster was busy with another operation.";
  if (/Cannot check whether the HorizonDB pool exists/.test(nearby)) return "Diagnostic: HorizonDB pool lookup failed.";
  if (/DEPLOYMENT_STORAGE_ACCOUNT_NAME must be set/.test(nearby)) return "Diagnostic: storage account output is missing.";
  if (/Could not obtain a fresh GitHub OIDC assertion|Azure OIDC refresh configuration is incomplete/.test(nearby)) {
    return "Diagnostic: GitHub OIDC refresh failed.";
  }
  if (/Fresh Azure OIDC login failed/.test(nearby)) return "Diagnostic: refreshed Azure login failed.";
  if (/ACR token (command failed|response)/.test(nearby)) {
    const reason = nearby.match(/ACR token command failed after 4 attempts \((authorization|authentication|connectivity|unknown)\)/)?.[1];
    return `Diagnostic: ACR token failure${reason ? ` (${reason})` : ""}.`;
  }
  if (/ORAS registry login failed/.test(nearby)) return "Diagnostic: ORAS registry login failed.";
  if (/oras cp .*exited [1-9]/.test(nearby)) return "Diagnostic: ORAS image upload failed.";
  // Older deploy scripts reported ENOBUFS as "Failed to spawn az: … ENOBUFS".
  if (/Output too large: az |Failed to spawn az: .*ENOBUFS/.test(nearby)) {
    return "Diagnostic: Azure CLI output exceeded the capture limit.";
  }
  if (/Failed to spawn az/.test(nearby)) return "Diagnostic: Azure CLI could not start.";
  // Checked before the authorization patterns: a policy denial can also carry a 403.
  // The denial names the refused resource's type. Print the type's setting
  // names only: the policy's own name and the resource name stay private.
  if (/RequestDisallowedByPolicy|failed because of policy violation/.test(nearby)) {
    if (/Microsoft\.CognitiveServices\/accounts/i.test(nearby)) {
      return "Diagnostic: Azure Policy refused the Foundry account (see FOUNDRY_AUTH_MODE and FOUNDRY_ACCOUNT_EXISTING).";
    }
    if (/Microsoft\.ContainerService\/managedClusters/i.test(nearby)) {
      return "Diagnostic: Azure Policy refused the AKS cluster (see AKS_ENTRA_ID_AUTH).";
    }
    return "Diagnostic: Azure Policy refused a resource in the deployment (AKS cluster: see AKS_ENTRA_ID_AUTH; Foundry account: see FOUNDRY_AUTH_MODE and FOUNDRY_ACCOUNT_EXISTING).";
  }
  if (/The signed-in identity has no access to the cluster/.test(nearby)) {
    return "Diagnostic: the deployment identity has no role on the cluster.";
  }
  if (/Cannot prepare sign-in to the cluster/.test(nearby)) return "Diagnostic: kubelogin could not prepare the cluster sign-in.";
  if (/AuthorizationPermissionMismatch|AuthorizationFailure|AuthorizationFailed|Forbidden|\b403\b/i.test(nearby)) {
    return "Diagnostic: Azure authorization failure.";
  }
  if (/ResourceNotFound|ContainerNotFound|\b404\b/i.test(nearby)) return "Diagnostic: Azure resource was not found.";
  if (/az storage blob upload-batch .*exited [1-9]/.test(nearby)) return "Diagnostic: blob upload CLI failed.";
  if (/az storage blob list .*exited [1-9]/.test(nearby)) return "Diagnostic: blob list CLI failed.";
  if (/az .*exited [1-9]/.test(nearby)) return "Diagnostic: Azure CLI failed.";
  if (/ENOENT/.test(nearby)) return "Diagnostic: required local file is missing.";
  return "Diagnostic: unclassified; inspect private runner log during a reproduction.";
}

if (process.argv[1]?.endsWith("ci-failure-reason.mjs")) {
  try {
    process.stdout.write(`${classifyFailure(readFileSync(process.argv[2], "utf8"))}\n`);
  } catch {
    process.stdout.write("Diagnostic: deploy log unavailable.\n");
  }
}
