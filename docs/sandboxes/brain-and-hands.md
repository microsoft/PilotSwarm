# Brain and Hands: Autonomy Inside Guardrails

**Agents need broad freedom to finish real work. A multi-tenant platform must still enforce security, privacy, and predictable cost.** PilotSwarm runs session turns densely on shared **Workers**, and a session can move to another compatible Worker. In managed sessions, open-ended commands and tools run inside isolated **Tool Sandboxes** bounded by explicit host guardrails.

This page introduces the security and cost model, then guides users, operators, provider authors, and contributors to the detailed specs.

---

## 1. Autonomy Inside Guardrails: From Brain & Hands to PilotSwarm

Ana and Ben are two tenants on one agent platform. Ana's agent runs `npm install`, triggers builds, and runs tests; Ben's agent compiles another repository. Neither tenant can list those shell commands in advance.

Two naive multi-tenant designs fail in opposite ways:

- **Vetted-tool allowlists kill autonomy.** Restricting agents to a short list of pre-approved multi-tenant tools prevents them from running real shells, package managers, or CLIs.
- **Shared shells break isolation.** Running `npm install` directly on a shared worker exposes platform credentials and lets runaway tests starve Ben's session.

Instead, give the agent full freedom inside a sandbox bounded by four host-enforced guardrails. Guardrails do not depend on intent: a malicious package, a prompt injection, and a misdirected model stop at the same wall. They protect other tenants, the platform, and external systems outside the sandbox. Tools can still edit Ana's writable folders and use permissions granted to her sandbox.

| Guardrail | What the host bounds | Concrete example |
|---|---|---|
| **Network** | Outbound destinations and internal endpoints | Allow package registries; block the database, cluster API, and instance metadata |
| **Disk** | Mounted folders and write scope | Mount only the sandbox's authorized folders (commands can still edit writable files there); never mount Ben's folders |
| **Resources** | Local compute budgets and external systems a tool touches | Cap at 2 vCPUs, 2 GiB RAM, and 30 idle minutes; limit external reach to Ana's build pipeline and test storage account |
| **Identity** | Credentials and permissions protecting those external resources | Exclude platform and model keys; bind a scoped identity (or proxy) that authorizes only Ana's allowed resources |

**Resources mean more than CPU and RAM.** During normal work, tools touch external systems such as a build pipeline, a storage account, or a repository. Network rules bound *where* packets can travel; **Identity** protects those external resources. PilotSwarm passes no database or model keys into sandboxes. Hosts exclude platform credentials so sandboxes access only the external resources the job needs.

### Mapping Anthropic's Brain-and-Hands Model to PilotSwarm

This design builds on Anthropic's [Scaling Managed Agents with stable interfaces](https://www.anthropic.com/research/managed-agents) (8 April 2026). Narrow interfaces decouple three parts so each *"could fail or be replaced independently"*:

- **Brains** run trusted harness code and spend most of their time waiting on model I/O, while a session can move to another worker.
- **Hands** are ephemeral, per-tenant sandboxes where commands run and edit files; in Anthropic's model, platform *"tokens are never reachable from the sandbox"*.
- **State** (session logs, snapshots, and files) lives outside both, so that a brain or a hand can be replaced at any time.

PilotSwarm maps those concepts directly onto concrete runtime primitives—used throughout the rest of this page and documentation set:

| General concept | PilotSwarm primitive | Role in PilotSwarm |
|---|---|---|
| **Brain** | **`PilotSwarmWorker`** | Shared process driving model turns. Saved snapshots in a shared `SessionStateStore` let another compatible Worker restore the last committed state |
| **Session** | **Durable Session** | Duroxide history and CMS catalog in PostgreSQL, plus session snapshots (shared Blob or custom store across nodes, or local disk on one node) |
| **Hands** | **Tool Sandbox** | Isolated compute (`Dedicated` to one session, or `Shared` across one owner's sessions) driven via `ToolsSandboxProvider` |
| **Files** | **Workspace Folders** | Live folders from a `WorkspaceProvider`, mounted per sandbox and shown in the owner's Workspace pane when the portal is configured to serve that root |
| **Isolation tier** | **Profile** | Host-defined sandbox bundle (image, CPU/RAM, kernel/VM runtime, network, identity, optional idle timeout)—for example `linux`, `kata`, or `windows` |

<picture><source media="(prefers-color-scheme: dark)" srcset="./images/brain-and-hands/system-dark.svg"><source media="(prefers-color-scheme: light)" srcset="./images/brain-and-hands/system-light.svg"><img src="./images/brain-and-hands/system-light.svg" alt="Brain-and-hands mapped to PilotSwarm: shared Workers above the trust boundary, per-tenant Sandboxes below it, and durable Session State and Workspace Folders outside both" width="520"></picture>

In the diagram above, Ana, Ben, and Carol share two Workers. Ana and Ben have running sandboxes; Carol has no running sandbox pod (either before her first command or after her profile's idle timeout stopped it), while her folders stay intact.

---

## 2. PilotSwarm Trust Domains

PilotSwarm divides execution into three trust domains:

<picture><source media="(prefers-color-scheme: dark)" srcset="./images/brain-and-hands/trust-dark.svg"><source media="(prefers-color-scheme: light)" srcset="./images/brain-and-hands/trust-light.svg"><img src="./images/brain-and-hands/trust-light.svg" alt="PilotSwarm trust domains: 1 Trusted Platform (Operator), 2 Admin Workloads (System Agents on shared Workers), and 3 User Workloads (Session Turn on shared Workers invoking per-tenant Tool Sandbox)" width="520"></picture>

**Trusted platform.** Workers, portal, database, and in-process providers or extensions access needed credentials and identities. All code is trusted; audit access like production.

**Administrative workloads.** Workers start enabled deployment-supplied definitions when CMS and an eligible model exist. Bundled: `pilotswarm`, `sweeper`, `resourcemgr`, `facts-manager`, `token-manager`, and—with a non-Worker provider—`sandbox-manager`. Users and agents cannot spawn them; portal admins configure, monitor, and request restarts, without code or tool editing.

**User workloads.** User turns share Workers; managed-session commands run inside a sandbox behind the four guardrails.

**Privacy.** With ownership checks on (Section 7), PilotSwarm enforces selected visibility; new user sessions default to private unless configured or created otherwise. Shared-sandbox sessions accept read-sharing grants and reject write-sharing grants. Cluster-admin scope grants no direct access to another user's private content; ordinary ownership and sharing rules apply, and Workspace files stay owner-only.

---

## 3. Two Tool Classes: In-Tool vs. Sandbox Guardrails

Qualifying every agent tool for multi-tenant execution on a shared Worker would shrink the available toolset to a short vetted list. That trade-off undermines agent autonomy.

Instead, PilotSwarm separates tools by where their guardrails live:

<picture><source media="(prefers-color-scheme: dark)" srcset="./images/brain-and-hands/tools-dark.svg"><source media="(prefers-color-scheme: light)" srcset="./images/brain-and-hands/tools-light.svg"><img src="./images/brain-and-hands/tools-light.svg" alt="Two tool classes: platform tools run on the shared Worker and enforce caller scope in code, while open-ended tools cross into Ana's sandbox" width="520"></picture>

- **Worker-side control tools** stay on the Worker: built-in platform tools plus any static host tools explicitly marked trusted. Built-in tools enforce caller scope in code; custom host controls must enforce their own authorization.
- **Managed sandbox tools** never fall back to Worker execution. Shell commands, sandbox file edits, admitted MCP calls, and supported Workflow scripts route through the sandbox provider, while Worker-side CLI MCP configs are stripped.

| Worker-side tool family | Scope enforced inside built-in tools |
|---|---|
| **Facts** | Ordinary agents read spawn-tree and permitted `shared` facts (`intake/`, `config/facts-manager/`, `tools/`, and host prefixes are restricted; `facts-manager` and crawlers read broader scopes) |
| **Sub-agents** | Controls direct children (plus messaging a controlled Workflow's agent-step subtree) and inspects descendant events. Effective delegation depth is at most 2, with a 100-child budget per parent; system-agent spawns are refused |
| **Canvas** | Writes or reads only the caller's canvas or a non-Workflow ancestor's canvas (up to 8 hops); `publish_canvas_app` publishes shared app cards |
| **Timers & signals** | Schedules wakes and signal waits or webhooks (`wait`, `wait_on_worker`, `cron`, `cron_at`, `wait_for_signal`, `wait_for_any`, `create_signal_webhook`) strictly on the caller's session |
| **Workflows** | Restricts saves and starts to the starter session; live same-owner ancestors inspect or control, agent-step subtrees inspect, and live parent or same-user sessions send declared inputs |
| **Workspaces** | Attaches only folders accepted by the `WorkspaceProvider`; Shared-sandbox sessions and sessions inside a Workflow cannot swap folders |
| **Artifacts & sessions** | Writes ordinary artifacts only to the caller's session and blocks protected Workflow base instructions; metadata listings, ordinary artifact reads by ID, `list_sessions`, and rate-limited messages span the deployment |

---

## 4. What PilotSwarm Provides vs. What Providers Provide

PilotSwarm decides what runs and remembers what ran; the host's provider creates compute and builds walls:

<picture><source media="(prefers-color-scheme: dark)" srcset="./images/brain-and-hands/ownership-dark.svg"><source media="(prefers-color-scheme: light)" srcset="./images/brain-and-hands/ownership-light.svg"><img src="./images/brain-and-hands/ownership-light.svg" alt="Ownership split: PilotSwarm sandbox core provides session orchestration, call journaling, cleanup workflow, and provider test suite across narrow TypeScript contracts, while host providers supply compute, tool executor, live mounts, and concrete guardrails" width="520"></picture>

**Every command is written down first.** PilotSwarm stores each call and never sends it twice. If a Worker is lost, the next Worker asks how the call ended; models or restarted scripts can still order it again.

**An old Worker is refused.** Each takeover raises a number; Workers with an older number can no longer use the sandbox.

**Files outlive sandboxes.** Folders stay when sandboxes stop, Dedicated sessions end, or Shared sandboxes retire. Deleting a Shared sandbox preserves its checkout if it contains uncommitted changes, untracked files, or unpushed commits. Each provider also has a folder in a person's home, such as `.sandbox/aks`. Skills saved there load in that person's later sandboxes of the same provider, but never on a Worker.

**One Workflow cleans up.** When sandboxes are set up, it stops idle sandboxes and releases unused ones without a model; only its owner, Sandbox Manager, needs one to start.

Providers must pass PilotSwarm's test suite (the conformance suite); see the [implementation design](./internals.md).

---

## 5. Lifecycle, Latency, and Cost Across a Workday

When compute is stopped, the next command that needs the sandbox starts it—Worker-side tools and portal file reads do not. Anthropic reported ~60% lower p50 time-to-first-token and >90% lower p95 from lazy provisioning. Between commands, compute stays running unless the profile sets an idle timeout (30 minutes in the Dedicated example below). A running background build keeps the sandbox awake even after its tool call returned, and the idle timer starts when PilotSwarm sees the build end:

<picture><source media="(prefers-color-scheme: dark)" srcset="./images/brain-and-hands/day-dark.svg"><source media="(prefers-color-scheme: light)" srcset="./images/brain-and-hands/day-light.svg"><img src="./images/brain-and-hands/day-light.svg" alt="Timeline of Ana's Dedicated session: Workers run turns, Sandbox compute runs during commands plus the profile's 30-minute idle window, and State persists throughout" width="520"></picture>

At 09:20, replacing Worker 1 on the **same version** leaves Ana's tests running; Worker 2 restores saved state and collects the result. A release that changes sandboxes or their clean-up requires stopping all Workers and host processes ([Operator guide](./operator-guide.md)). *(Cluster nodes still cost money while idle unless the sandbox pool scales to zero.)*

---

## 6. Example Sandbox Providers and Topologies

One deployment can register multiple **profiles** side by side so each workload picks the isolation-vs-cost point it needs. Full manifests and code recipes live in separate documents:

| Provider / topology | Isolation wall | Cold command | Best fit & key trade-offs | Detailed guide |
|---|---|---|---|---|
| **Local supervised process** *(test stand-in in repo)* | None — child process under Worker UID | ~0 s | Local provider development and running the conformance suite; never for untrusted users | [Provider guide](./provider-guide.md) |
| **Stock AKS Linux pods** *(same cluster)* | Container namespaces; shared Linux node kernel | ~5 s | Trusted internal teams; requires NetworkPolicy engine, IMDS block, and shared live folder storage (such as Azure Files NFS) | [AKS examples: Stock AKS](./aks-examples.md#stock-aks) |
| **AKS Pod Sandboxing (Kata microVMs)** | Dedicated Hyper-V / Azure Linux guest kernel per pod (`kata-vm-isolation`) | ~10 s | Untrusted code; adds ~600 MiB RAM per pod, and POSIX `flock`/SQLite locks do not cross VMs | [AKS examples: Kata](./aks-examples.md#aks-with-kata) |
| **AKS Windows Server 2025 pods** | Windows process-isolated container; shared kernel | ~25 s | Trusted .NET Framework / MSBuild workloads alongside Linux Workers; uses SMB shares, no Kata on Windows | [AKS examples: Windows](./aks-examples.md#aks-with-windows) |
| **Dedicated AKS sandbox cluster** | Separate cluster, VNet/NSGs, Workload Identity, and private gateway (overlay) or routable pod IPs | ~5 s | Multi-team production fleets; container escape lands outside the Worker and database cluster | [Product spec: own cluster](./product-spec.md#stock-aks-in-a-cluster-of-its-own) |
| **Untested sandbox backends** *(ACA Sandboxes, ACI Sandboxes, gVisor on K8s)* | Per-sandbox microVM or userspace kernel | Platform-dependent | Untested candidates; each must prove compute lifecycle, command recovery, live mounts, and Worker connectivity | [Product spec: other platforms](./product-spec.md#other-platforms) |

*(AKS cold-command timings above were measured in December 2026 with pre-pulled images; node scale-from-zero or fresh image pulls add minutes.)*

---

## 7. Version 1 Boundaries and Host Responsibilities

PilotSwarm ships the sandbox contract, command journal, cleanup Workflow, UI controls, and conformance suite. Reaching full multi-tenant isolation in version 1 requires explicit host configuration:

| Area | Version 1 behavior | What the host must configure or supply |
|---|---|---|
| **Default mode** | Sandboxes are off by default (flag `sessions.tools_sandbox`), so open-ended commands run on the Worker. Turning the flag on or setting a default still leaves `Worker` selectable | Enforce sandbox selection in admission policy when isolation is mandatory |
| **Cluster provider** | No production cluster provider ships in this repository | Build and test a provider with the [provider guide](./provider-guide.md) and [AKS examples](./aks-examples.md) |
| **Sandbox walls** | PilotSwarm checks `accessSummary` as text only and cannot verify kernel, network, or mount rules. Commands can still change their sandbox's writable folders | Enforce network rules, IMDS blocks, per-sandbox mounts (Shared members share retained folders), compute limits, and user quotas |
| **External resources & extensions** | No credential proxy ships yet; admitted MCP calls go through the provider. In-process Worker extensions inherit the Worker's environment | Scope identities narrowly or add an external proxy. Audit installed Worker extensions as trusted code |
| **Ownership & admin scope** | `AUTHZ_ENFORCE_OWNERSHIP` defaults to off, and `AUTHZ_ADMIN_SCOPE` defaults to `unrestricted` (break-glass reads). In `cluster` mode, spend and flag views still show user identities, and admins can still send prompts to system sessions in v1. SDK sessions can lack an owner; system sessions default to user-readable | Require sign-in, and set `AUTHZ_ENFORCE_OWNERSHIP=true` and `AUTHZ_ADMIN_SCOPE=cluster`. Configure auth roles, and set `SESSIONS_SYSTEM_VISIBILITY=admin` if needed |
| **Cross-session reads** | Artifact metadata listings, ordinary artifact reads by ID, `list_sessions`, rate-limited messages, and `shared=true` facts span one deployment | Treat one deployment as one organization boundary. Run separate deployments for hard tenant separation |
| **Audit & upgrades** | Flag edits log in the transaction; break-glass reads (throttled), sharing, and portal provider edits are best-effort. Retire and system restarts write state only; sandbox or clean-up upgrades need a full stop | Send Web API, cluster, and database logs to your SIEM. Follow the full-stop upgrade steps when sandboxes or clean-up change |

---

## 8. Where to Read Next

| Reader role | Reading order | What you get |
|---|---|---|
| **End user** *(portal, CLI, SDK, or MCP)* | [Product spec](./product-spec.md) → [User guide](./user-guide.md) → [Access, sharing & security](../user-guide/security-and-sharing.md) | Choosing `Worker`, `Dedicated`, or `Shared` sandboxes, picking profiles, live folder rules, background jobs, and Restart/Stop |
| **Sandbox provider author / platform engineer** | [Product spec (topologies)](./product-spec.md#6-topologies-where-sandboxes-run) → [Provider guide](./provider-guide.md) → [Provider reference](./provider-reference.md) → [AKS examples](./aks-examples.md) | Complete `ToolsSandboxProvider` contract, private KV storage, conformance suite, and cluster-check manifests for AKS, Kata, and Windows (pair with your executor image) |
| **PilotSwarm core developer** | [Architecture HLD](./architecture.md) → [Implementation design](./internals.md) → [CMS schema](../architecture/internals/cms-schema.md#tool-sandboxes-migrations-0115-to-0128) → [Tests](./tests.md) → [Formal models](../formal/tools-sandbox/promises.md) | Layering, PostgreSQL migrations `0115`, `0117`–`0125` and `0128`, growing epoch numbers, routing/journaling/cleanup algorithms, sequence diagrams, and TLA+ invariants |
| **Cluster operator** | [Operator guide](./operator-guide.md) → [AKS deployment](../developer/deploy/aks.md) → [Entra app roles](../developer/deploy/entra-app-roles.md) | Feature-flag rollout, deployment defaults, `AUTHZ_ENFORCE_OWNERSHIP`, admin scopes, sandbox upgrade rules, and troubleshooting |
