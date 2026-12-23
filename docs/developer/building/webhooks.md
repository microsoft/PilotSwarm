# Authenticated Webhooks & Connectors

PilotSwarm provides opt-in public webhook ingress (`/hooks/...`, disabled by default) for both per-session capability endpoints and authenticated GitHub / Azure DevOps connectors.

## Configuration

Set in `.env` / deployment environment:

- `PILOTSWARM_WEBHOOKS_ENABLED=true` — enables `/hooks/s/:token` and `/hooks/c/:connectorId` and starts the outbox router.
- `PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN=https://portal.example.com` — public HTTPS origin used when minting capability URLs.
- `PILOTSWARM_WEBHOOK_TRUSTED_PROXIES=10.0.0.1` — optional comma-separated reverse-proxy IPs/CIDRs trusted for `X-Forwarded-For` and `X-Forwarded-Proto`. Trusted proxies MUST overwrite or append the verified outer scheme as the rightmost `X-Forwarded-Proto` entry; redact `/hooks/s/*` paths from reverse-proxy access logs so capability tokens are never logged.
- `PILOTSWARM_WEBHOOK_ALLOW_LOOPBACK_HTTP=true` — local development only (direct loopback HTTP without a reverse proxy).
- `PILOTSWARM_WEBHOOK_SECRET_<REF>=...` — default env-backed `WebhookSecretResolver` mapping secret reference names (`[A-Z0-9_]{1,64}`) to HMAC or Basic credentials. Plaintext secrets are never stored in the database.

## Ingress Paths

1. **Generic capability endpoint** (`POST /hooks/s/:token`): SHA-256 hashed bearer token, uniform `404` on unknown/revoked/expired/exhausted tokens, optional admin-only `X-Signature-256` HMAC-SHA256 verification over exact raw bytes, `Idempotency-Key` deduplication, `410` on terminal/deleted target sessions, sliding-window rate limits, and `202 { "accepted": true }` after durable acceptance.
2. **Provider connectors** (`POST /hooks/c/:connectorId`):
   - **GitHub**: `X-Hub-Signature-256` over exact raw body (`ping`, `workflow_run`, `check_run`, `pull_request`).
   - **Azure DevOps**: HTTP Basic constant-time auth over HTTPS (`build.complete`, `git.pullrequest.created|updated|merged`).
   - Normalized onto a fixed 14-field allowlist; filters evaluate equality/array membership only (no arbitrary code or JSONPath).
   - Trusted bindings execute one fixed action (`create_session` from an admin-approved template, `raise_signal`, or `enqueue_prompt` from a server-owned template), re-authorized on every delivery.
   - Optional `repository_pull_request` coalescing pre-assigns a single `session_id` under an atomic row lock so creator retries are idempotent and concurrent followers defer without burning retry attempts.

## Operations, Receipts & Retention

- Receipt lifecycle: `received -> authenticated -> normalized -> matched -> routed -> queued -> consumed` (plus terminal error/dedupe/rate-limit/dead-letter states).
- Manage connectors, approved templates, bindings, dry-run binding tests, signal endpoints, redacted receipt timelines, confirmed dead-letter replay (`confirm: true`), and retention policy through `PilotSwarmManagementClient`, Web API `/api/v1/webhooks/*`, MCP tools, or Portal **Settings → Webhooks**.
