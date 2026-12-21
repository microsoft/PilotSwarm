# Durable Signals (`wait_for_signal` and `wait_for_any`)

PilotSwarm sessions (orchestration `1.0.89+`, capability tag `pilotswarm.signals.v1`) can durably wait on typed external signals without polling or consuming model turns.

## Typed Envelope (`SessionSignalV1`)

Signals travel on the existing Duroxide `messages` queue as `{ signal: SessionSignalV1 }` and buffer in O(1) per-slot KV keys (`signalbuf.index` + `signalbuf.<seq>`, bounded at 32 signals with `drop_oldest` overflow and `session.signal_dropped` events).

- **Name**: `/^[a-z0-9_-]{1,64}$/`
- **Deduplication**: `signalId` deduplicates against the last 128 accepted IDs plus currently buffered IDs (`session.signal_duplicate`).
- **Payload limits**: inline `data` <= 32 KiB, max depth 16, max 4,096 JSON nodes; larger payloads use `payloadRef`.
- **Untrusted-data framing**: resumed prompts fence signal payloads in an attributed system-framed JSON block marked as untrusted external data.
- **Gate safety**: `wake: true` signals stay durably buffered while a provider budget pause or workspace retry gate is active.

## Agent Control Tools

- `wait_for_signal({ names, timeout_seconds?, reason?, action? })` — consumes the oldest matching buffered signal immediately, or parks (timed or indefinite). User input interrupts for one turn and automatically re-arms with the original absolute deadline unless cancelled (`action: "cancel"`).
- `wait_for_any({ names, timeout_seconds?, reason?, action? })` — explicit first-winner race with deterministic replay precedence: **Stop/cancel > accepted user input > matching signal > timeout**. Returns one typed `SignalRaceOutcome` and tombstones losing timers while keeping unconsumed signals buffered.
- `create_signal_webhook({ signal_name, label?, expires_in_seconds?, max_uses?, wake? })` — opt-in tool (when `PILOTSWARM_WEBHOOKS_ENABLED=true`) that mints a revocable capability webhook URL for this session; raw tokens are returned once and redacted from stored session events.

## Raising & Inspecting Signals

| Surface | Operation / Tool |
|---|---|
| Direct SDK | `session.raiseSignal(name, opts)` / `mgmt.raiseSignal(sessionId, name, opts)` / `mgmt.getSessionSignalState(sessionId)` |
| Web API | `POST /api/v1/sessions/:sessionId/signals/:name` (`raiseSignal`), `GET /api/v1/sessions/:sessionId/signals` (`getSessionSignalState`) |
| MCP | `raise_signal`, `get_session_signals` |
| Agent Tuner | `read_session_signals` |
