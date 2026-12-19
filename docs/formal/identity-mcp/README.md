# MCP dispatch under per-method identity rows (`McpDispatch`)

A bounded TLC check, not a proof. The model covers the order of authorization, credential use and send for one
session's MCP calls:

- **STDIO** (design for the worker-owned host and relay): one host per (server, session), started lazily, with a
  concurrent first call joining the one start; a frame written only after the policy generation, the decision, Y and
  the host generation are rechecked; a grant per credentialed call (method, Y, host generation, policy generation),
  none for a public call; the relay honors a frame only under a live matching grant and sends with Y's credential
  itself; a grant ends at completion, cancellation, host teardown and every policy publication.
- **HTTP** (the gate in `packages/sdk/src/mcp-http-gate.ts`): authorize, await the token fetch or approval, then send
  only if the generation, the decision and Y are unchanged (`MCP_DISPATCH_STALE` otherwise); no credential switch.

`run-tlc.sh` writes each case's settings file, runs TLC (`TLA2TOOLS` = tla2tools.jar v1.7.4, sha256
`936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) and compares the result with the expectation.

| Case | Variant | Invariant | Expected |
|---|---|---|---|
| `main` | none | all safety rules | PASS |
| `nogrant`, `nogrant_order` | the relay honors any frame | `SendOnlyUnderLiveGrant`, `AuthorizationFirst` | VIOLATED |
| `keepgrant` | completion, cancellation, teardown and publication keep grants | `NoSendAfterEnd` | VIOLATED |
| `publicgrant` | a public call gets a grant | `PublicNoCredential` | VIOLATED |
| `norecheck`, `norecheck_http` | the frame write and the HTTP send use the authorization-time decision | `NoStaleForward`, `HttpNoStaleSend` | VIOLATED |
| `nocoalesce` | each first call spawns a host | `OneLiveHost` | VIOLATED |
| `witness_*` (7) | none | a reachability claim | VIOLATED (the state is reachable) |

## Correspondence

| Model | Code |
|---|---|
| `HttpAuthorize` | `mcp-http-gate.ts` `handle`: caller X, `mcpToolPolicyGeneration()`, published binding, `mcpToolIdentityDecision`, `mcpExecutorRoute` |
| `HttpFetch` | the provider `getToken` await, or the owner route's broker token and approval wait inside the user fetch |
| `HttpSend` recheck | `assertBeforeSend` (gate) — run right before `fetch`, and by the user fetch as its last step before the send (`identity-user-fetch.ts`, `init.assertBeforeSend`) |
| `Publish` | `publishMcpToolPolicy` and `validateToolIdentityDeclarations` (both move the generation); a changed binding closes the gate's endpoints |
| `Authorize`, `StartHost`, `JoinStart`, `HostUp` | `stdio-host.ts` `fromClient` (one decision per tools/call), `ensureStarted` / `startProc` (one start per key, joined while starting) |
| `Forward` recheck and grant | `stdio-host.ts` the frame write: host and policy generations, decision and executor read again (`MCP_DISPATCH_STALE`); `issueMcpCallGrant` only when the binding has a credential target (`mcp-call-grants.ts`) |
| `RelayFrame` (`Matches`) | `identity-mcp-relay.ts` `checkCall`: `liveMcpCallGrant` (session, server, method, target, policy generation), the owner, the caller's current row resolving the grant's Y; `assertBeforeSend` right before the send |
| `Finish`, `Cancel` | `endMcpCallGrant` on the call's response or error and on `notifications/cancelled` |
| `Teardown` | `closeSession` and `rebind` (`endMcpCallGrants`, epoch or host generation moved, process reaped once) |
| `Publish` ending grants | `mcp-call-grants.ts` publication listener (grants of an earlier generation end) |

Per the Developer's T5.10 ruling, a credential target is per server binding, so all methods of one STDIO host share one
runAs and one credential class; the model's mixed case (a credentialed `cA` and a public `cB` on one host) is the
abstract check, and `mcp-stdio-executor.test.mjs` covers the credentialed host and the public server's host separately.

## Results

2026-12-19, bound to `a71753d96` (HTTP) and the step-5 design (STDIO): 15 of 15 as expected; `main` PASS with
232,547 distinct states (`MaxGen = 2`, two calls on one host plus one HTTP call). The STDIO actions are bound to the
step-5 code (bites B7, B8) by the table above; the model is unchanged.
