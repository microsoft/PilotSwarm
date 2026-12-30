# Internals

Implementation-detail docs. The high-level architecture is in
[../architecture.md](../system.md); the orchestration design is in
[../orchestration-design.md](../orchestration/design.md). These files are the
worker- and storage-side specifics.

| File | Topic |
|---|---|
| [session-manager.md](./session-manager.md) | `SessionManager` singleton + `ManagedSession` per-session class. Turn execution, event subscription, dehydrate/hydrate, registration |
| [cms-schema.md](./cms-schema.md) | `copilot_sessions` PostgreSQL schema and the client-side CMS reader |
| [tools-sandbox.md](../../sandboxes/internals.md) | Tool sandboxes: the source files, tables, states, one command from the model to the pod and back, turns that start again, the end of a pod, locks, and where to start for a change |
