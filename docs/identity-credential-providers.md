# Delegated credential provider extensions

PilotSwarm core treats delegated targets, browser requests and stored credentials as provider-owned values. Identity
kinds remain the closed `managed` / `user` pair.

## Worker and portal registration

- A worker host registers each delegated provider in `delegatedCredentialProviders` before the worker starts.
- A portal host passes the same provider objects through
  `startServer({ identityCredentialProviders: registry })`.
- `PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS` is an explicit allow-list. If it is unset, no built-in delegated provider
  is registered.
- A portal provider must supply a `portal` half with `checkSettings` and `acceptHandoff`. A registered provider with no
  portal half fails closed with `IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED` (HTTP 503).

The provider owns target resolution, settings checks, browser text, handoff validation, credential recheck and applying
the credential to an outgoing request.

`checkConfig`, `recheck` and `portal.checkSettings` are synchronous policy checks: they return or throw. A check that
returns a promise or other thenable is refused with `IDENTITY_TOKEN_POLICY_ASYNC` before its result is used.

## Browser adapter modules

A deployment can keep the stock portal and supply trusted, single-file browser ESM bundles:

```js
import { startServer } from "pilotswarm/web";

await startServer({
  identityCredentialProviders: registry,
  browserDelegatedCredentialAdapterModules: {
    acme: "/opt/portal/acme.browser.mjs",
  },
});
```

The file's default export has this shape:

```js
export default async function adapter(target, options) {
  return acquireAcmeValue(target.request, options);
}
```

`target.request` is passed unchanged. The returned value is the opaque browser handoff string; it is not a sealed
envelope or an authorization decision. The module is trusted portal code: do not embed secrets in it. The portal
validates the provider IDs and readable regular files at startup, serves only those exact files at generated same-origin
URLs, and publishes IDs and URLs instead of server paths. The stock SPA imports and registers the module before it
initializes provider-specific sign-in. Omitted or empty options perform no bundle fetch and preserve existing behavior.

If a configured module fails to import, has no default export function, or collides with an adapter already registered
for its provider, that provider's delegated sign-in fails closed in the browser. The portal never falls back to its own
sign-in for that provider's targets. Ordinary portal sign-in and other providers are unaffected.

## Credential kinds and envelopes

`credentialKinds` names the provider's supported opaque credential kinds; omission means `["bearer"]`. The portal seals
the provider-returned credential, not the raw browser value. Envelope version, provider and kind are authenticated in
the encryption associated data. Legacy envelopes with no metadata (written before credentials named their provider) are
never decoded or shown to any provider: which target they were issued for cannot be proven. The worker drops such a
stored row and asks the owner to approve again; a legacy handoff is refused. A provider object that declares
`admitLegacyBearer` or `acceptsLegacyBearer` is refused at registration.

An approval is bound to its target: provider, key, resource, scope, provider request, audiences and relay hosts. A
change to any of them, including a new destination host, needs a fresh approval. The portal confirms the bound target
with the server before the browser acquires a credential and again before it submits one. The worker stores each
grant with the target it was approved for, authenticated in the encryption associated data. It does not use an
answered renewal whose target changed since it was asked, and it never serves a stored grant whose target differs from
the current one or is not recorded: it drops that row and asks the owner to approve afresh. A custom token store must
keep the envelope's `credentialTarget` field; a store that drops it gets a fresh approval on every use. Portal and
worker providers must
keep `provider.recheck` and `provider.apply` compatible with the credential shape they issue.

The `encodeDelegatedCredential`, `decodeDelegatedCredential` and `DELEGATED_CREDENTIAL_ENVELOPE_VERSION` root exports
are portal-host-only storage-format APIs. They are not browser-adapter or tool-author APIs.

## Example target

Each target explicitly names its provider:

```json
{
  "acme": {
    "provider": "acme",
    "displayName": "Acme API",
    "service": "payments"
  }
}
```

The remaining fields are defined by the `acme` provider's `resolveTarget` implementation.
