# Architecture

Read in this order — each doc assumes the ones above it:

1. **[Brain and Hands: Autonomy Inside Guardrails](../sandboxes/brain-and-hands.md)** —
   the security and cost overview: relocatable Workers vs. per-tenant sandboxes,
   three trust domains, in-tool vs. sandbox guardrails, and the provider split.
2. **[Layering — One Way In](./layering.md)** — the map. Every user-facing
   surface (portal, MCP, SDK apps) rides the Web API; only the portal
   server, workers, and tests touch the datastore directly. Start here; it
   orients everything else.
3. **[Architecture deep dive](./system.md)** — the durable runtime: worker,
   client, CMS catalog, duroxide orchestration store, and how a turn actually
   executes.
4. **[Orchestration design](./orchestration/design.md)** — the durable session
   orchestration in full: drain/decide, TurnResult dispatch, sub-agents,
   hydration, replay invariants. ([Short orientation](./orchestration/loop.md)
   first if you're new.)
5. **[System reference](./system-reference.md)** — file map, session
   lifecycle, CMS schema, invariants. The lookup doc.

Focused designs:

- [Cloud and deployment provider boundaries](./provider-boundary-audit.md) —
  required separation, current violations and provider extraction plan
- [Tool sandboxes](../sandboxes/architecture.md) — the tools of a session can run away
  from the worker: the three places, one command from start to end, who starts
  and stops a sandbox, and how a provider gets in
  ([implementation](../sandboxes/internals.md))
- [Session canvas](./canvas.md) — the standing visual surface: draw/tick/read
  tools, interactive contracts, reusable canvas apps, gating and caps
- [Facts store](./facts.md) — the memory subsystem's design spec
- [Session creation policy](./session-creation-policy.md) — who may create what
- [Component interactions](./component-interactions.md) — message-flow diagrams
- [Internals](./internals/README.md) — CMS schema and SessionManager, for
  contributors working in those files
