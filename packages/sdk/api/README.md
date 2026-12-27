# pilotswarm-sdk/api

Isomorphic protocol client for the [PilotSwarm Web API](../../docs/api/reference.md)
(`/api/v1` + `/api/v1/ws`). Runs in browsers and Node (≥22) with zero
dependencies — `fetch` and `WebSocket` come from the environment and are
injectable for tests.

This package is the transport layer under everything that talks to a
PilotSwarm deployment remotely: the browser portal, the portal's API mode, and
the SDK's web provider (`new PilotSwarmClient({ apiUrl })`). Most applications
should use the [SDK](../sdk/README.md) rather than this package directly.

```js
import { ApiClient } from "pilotswarm-sdk/api";

const api = new ApiClient({
  apiUrl: "https://portal.example.com",
  getAccessToken, // optional; omit for no-auth deployments
});

const session = await api.call("createSession", { model: "anthropic:claude-sonnet-4-6" });
await api.call("sendMessage", { sessionId: session.sessionId, prompt: "hello" });
const unsubscribe = api.subscribeSession(session.sessionId, (event) => console.log(event));
const unsubscribeLive = api.subscribeLive(session.sessionId, "turn", (update) => console.log(update));
```

`subscribeLive` carries ephemeral last-value topics such as in-progress turn
text. It resubscribes automatically, ignores duplicate sequence values, and
refetches a topic snapshot with `getLive` after a sequence gap. Live values
are never part of the durable session event log.

## Modules

- `src/protocol.js` — the **operations table**: every JSON operation's name,
  HTTP method, path template, and parameter placement. This is the single
  source of truth shared with the portal server (which generates its routes
  from it) and the API reference doc.
- `src/api-client.js` — `ApiClient`: request building, `{ ok, result }`
  envelope handling, 401/403 callbacks, and the `/api/v1/ws` WebSocket with
  automatic resubscribe + backoff.
- `src/http-api-transport.js` — `HttpApiTransport`: the shared-UI transport
  surface (`pilotswarm/ui-core`) over `ApiClient`. Environment conveniences
  (save-to-disk, open-in-app) are injected by the host (browser portal, portal).

## Auth

`getAccessToken` is called before every request and WebSocket connect, with
`{ forceRefresh: true }` on a forced renewal retry. On HTTP 401 with a
renewable Bearer token, the client forces renewal and retries the request once;
if that retry still fails with 401 (or token renewal fails with 401), it
invokes `onUnauthorized`. On WebSocket close code 4401 with a renewable token
(when not already a forced-refresh attempt), the client tries once more to
reconnect after a forced token renewal; if that retry fails or the token is not
renewable, it invokes `onUnauthorized(resumeSocket)` and suppresses automatic
reconnection. HTTP 403 and WebSocket close code 4403 invoke `onForbidden` (and
4403 suppresses reconnection without retrying). Deployment auth mode is
discovered from the public `GET /api/v1/auth/config` (`api.getAuthConfig()`).
