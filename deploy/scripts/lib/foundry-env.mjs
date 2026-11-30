// Foundry settings from the env map, for base-infra's parameters.
//
//   FOUNDRY_ACCOUNT_EXISTING   true: the Foundry account already exists and
//                              the stamp never creates or updates it. Its
//                              SKU, region, network and local-auth settings
//                              stay as they are. The stamp still manages the
//                              model deployments, the Key Vault key secret
//                              and the data-plane role. Use it for an account
//                              the stamp does not own, or one whose settings
//                              must not be sent again. Older env files
//                              without the key keep the stamp-owned account
//                              (false).
//
// No I/O; no import of common.mjs (it imports this).

export const FOUNDRY_ENV_DEFAULTS = Object.freeze({ FOUNDRY_ACCOUNT_EXISTING: "false" });

export function foundryAccountExisting(env) {
  const raw = env?.FOUNDRY_ACCOUNT_EXISTING;
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false" || value === "") return false;
  throw new Error(`FOUNDRY_ACCOUNT_EXISTING must be true or false, not '${raw}'.`);
}
