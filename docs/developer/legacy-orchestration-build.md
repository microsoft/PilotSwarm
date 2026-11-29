# Legacy Orchestration Build Guide

**Status:** Active operator runbook  
**Archive branch:** `waldemort/archive-tui-and-legacy-orchestrations` (`bc55f44477827a28d739531d75fdca9a840d5473`)  
**Supported range on `main`:** `1.0.82`..`1.0.86`  
**Retired range on `main`:** `1.0.26`..`1.0.81`

PilotSwarm `main` retains only orchestration versions `1.0.82` through `1.0.86`. Sessions pinned to `1.0.26` through `1.0.81` fail fast with error code `ORCHESTRATION_VERSION_RETIRED` (HTTP `409`). Use this runbook to build a temporary legacy-enabled worker that drains pre-`1.0.82` sessions onto `1.0.86`.

---

## 1. Support Boundary

PilotSwarm enforces the `1.0.82` compatibility floor at four boundaries. Every retired session returns `ORCHESTRATION_VERSION_RETIRED` with the archive branch URL and this guide path.

| Surface | Retired Version (`1.0.26`..`1.0.81`) Behavior | Supported Version (`1.0.82`..`1.0.86`) Behavior |
|---|---|---|
| `PilotSwarmClient._startSessionsAt` | Throws `ORCHESTRATION_VERSION_RETIRED` (`409`). | Pins new test sessions to the requested version. |
| `PilotSwarmClient` `send` / `sendAndWait` | Rejects before CMS mutation or queue enqueue. | Starts or enqueues normally. |
| `PilotSwarmManagementClient` & Web API | Rejects wake/control ops with HTTP `409`. `deleteSession` still removes rows. | Enqueues messages, commands, answers, steers, and stops. |
| `PilotSwarmWorker` runtime | Sentinel fails execution in one turn with zero retries. | Replays on frozen handler and upgrades on continue-as-new. |

---

## 2. How the Legacy Graft Works

The graft script copies retired orchestration modules from the immutable archive branch into your local checkout. If `--min` is `1.0.57` or older, the script also restores three legacy lifecycle activities in `session-proxy.ts`.

<svg viewBox="0 0 820 210" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Legacy orchestration graft and drain pipeline">
  <rect x="0" y="0" width="820" height="210" rx="10" fill="#0d1117" stroke="#30363d" stroke-width="1.5"/>
  <rect x="24" y="34" width="210" height="140" rx="8" fill="#161b22" stroke="#79c0ff" stroke-width="1.5"/>
  <text x="129" y="64" fill="#79c0ff" font-family="ui-monospace, monospace" font-size="13" text-anchor="middle" font-weight="bold">Archive Branch</text>
  <text x="129" y="88" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">waldemort/archive-tui-</text>
  <text x="129" y="104" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">and-legacy-orchestrations</text>
  <text x="129" y="132" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">orchestration_1_0_26..81</text>
  <text x="129" y="150" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">legacy session-proxy blocks</text>

  <line x1="234" y1="104" x2="294" y2="104" stroke="#ffa657" stroke-width="2"/>
  <polygon points="294,104 285,99 285,109" fill="#ffa657"/>

  <rect x="298" y="34" width="224" height="140" rx="8" fill="#161b22" stroke="#ffa657" stroke-width="1.5"/>
  <text x="410" y="64" fill="#ffa657" font-family="ui-monospace, monospace" font-size="13" text-anchor="middle" font-weight="bold">Graft Script</text>
  <text x="410" y="88" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">enable-legacy-orchestrations.mjs</text>
  <text x="410" y="114" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">1. Extract 1.0.&lt;min&gt;..1.0.81</text>
  <text x="410" y="132" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">2. Restore &lt;=1.0.57 activities</text>
  <text x="410" y="150" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">3. Lower floor &amp; update registry</text>

  <line x1="522" y1="104" x2="582" y2="104" stroke="#56d364" stroke-width="2"/>
  <polygon points="582,104 573,99 573,109" fill="#56d364"/>

  <rect x="586" y="34" width="210" height="140" rx="8" fill="#161b22" stroke="#56d364" stroke-width="1.5"/>
  <text x="691" y="64" fill="#56d364" font-family="ui-monospace, monospace" font-size="13" text-anchor="middle" font-weight="bold">Legacy Worker</text>
  <text x="691" y="88" fill="#e6edf3" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">Replays 1.0.&lt;min&gt;..1.0.81</text>
  <text x="691" y="112" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">Executes pending turns</text>
  <text x="691" y="132" fill="#8b949e" font-family="ui-sans-serif, sans-serif" font-size="11" text-anchor="middle">Upgrades via continueAsNew</text>
  <text x="691" y="152" fill="#56d364" font-family="ui-monospace, monospace" font-size="11" text-anchor="middle">Target: 1.0.86</text>
</svg>

### Glossary

| Term | Meaning |
|---|---|
| Compatibility floor | Oldest version in `DURABLE_SESSION_ORCHESTRATION_REGISTRY` (`1.0.82` on `main`). |
| Retired sentinel | Step-zero handler registered for `1.0.26` through floor minus one that throws `ORCHESTRATION_VERSION_RETIRED`. |
| Legacy lifecycle activities | Three `<= 1.0.57` activities (`dehydrateSession`, `needsHydrationSession`, `checkpointSession`) restored only when `--min <= 1.0.57`. |
| Archive branch | Immutable branch `waldemort/archive-tui-and-legacy-orchestrations` pinned to the pre-retirement commit. |

---

## 3. Prerequisites

Confirm these three requirements before grafting legacy handlers into a build checkout.

1. Use Node `24.22.1` or newer and a clean `git` working tree on `main`.
2. Ensure the remote `origin` points to `microsoft/PilotSwarm` and holds the archive branch.
3. Run the build in a disposable worktree or container image, never as a commit to `main`.

---

## 4. Build a Legacy-Enabled Worker

Run these steps to restore retired versions, compile the SDK, and verify the registered range.

1. Fetch the immutable archive branch into your repository clone.

```bash
git fetch origin waldemort/archive-tui-and-legacy-orchestrations
```

2. Run the graft script with the oldest version present in your database.

```bash
node scripts/enable-legacy-orchestrations.mjs \
  --ref waldemort/archive-tui-and-legacy-orchestrations \
  --min 1.0.47
```

3. Build `pilotswarm-sdk` and the workspace packages.

```bash
npm run build --workspace=pilotswarm-sdk
npm run build
```

4. Confirm the compiled registry includes the restored range and lowers the compatibility floor.

```bash
node -e 'import("./packages/sdk/dist/index.js").then(m => console.log({ floor: m.DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION, active: m.DURABLE_SESSION_ORCHESTRATION_REGISTRY.map(r => r.version), sentinels: m.DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS.map(r => r.version) }))'
```

### CLI Options

| Flag | Default | Purpose |
|---|---|---|
| `--ref <git-ref>` | `waldemort/archive-tui-and-legacy-orchestrations` | Archive branch, tag, or commit SHA supplying retired files. Must not start with `-`. |
| `--min <1.0.N>` | `1.0.47` | Oldest version to restore (`1.0.26` through `1.0.81`). Restores continuously through `1.0.81`. |
| `--repo-root <path>` | Repo root above `scripts/` | Target checkout directory to modify. |
| `--dry-run` | `false` | Print planned extraction and floor changes without writing files. |

---

## 5. Deploy Ordering, Drain, and Return to Standard Main

Sentinel failure is irreversible. Once a standard `main` worker wakes a retired session, its Duroxide execution becomes `Failed` and cannot resume on a legacy worker.

Follow this strict rollout order whenever a database may contain running pre-`1.0.82` sessions:

1. Run the census query below **before** deploying any standard `main` worker onto the database.
2. If the census returns any rows, deploy the legacy-enabled worker image across **all** worker replicas.
3. Never mix standard `main` workers and legacy-enabled workers on the same database during drain.
4. Let active sessions cross a continue-as-new boundary, or run `set_model` to move them onto `1.0.86`.
5. Delete abandoned retired sessions with `managementClient.deleteSession(sessionId)`.
6. Re-run the census query and confirm zero running rows remain below `1.0.82`.
7. Roll out the standard `main` worker image and discard the temporary graft worktree.

The default Duroxide schema is `ps_duroxide` (`PILOTSWARM_DUROXIDE_SCHEMA`). Replace `ps_duroxide` with your configured schema name if customized.

```sql
SELECT i.instance_id, i.orchestration_version, e.status
FROM ps_duroxide.instances i
JOIN ps_duroxide.executions e
  ON e.instance_id = i.instance_id
 AND e.execution_id = i.current_execution_id
WHERE i.orchestration_name = 'durable-session-v2'
  AND e.status = 'Running'
  AND string_to_array(i.orchestration_version, '.')::int[] < ARRAY[1, 0, 82];
```

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Archive ref '...' was not found locally.` | The archive branch was not fetched into the local clone. | Run `git fetch origin waldemort/archive-tui-and-legacy-orchestrations`. |
| `TypeScript error: Property 'needsHydration' does not exist` | Files `<= 1.0.57` were copied manually without patching `session-proxy.ts`. | Re-run `scripts/enable-legacy-orchestrations.mjs --min 1.0.47`. |
| Session still fails with `ORCHESTRATION_VERSION_RETIRED` | The instance version is older than `--min`, or an older worker pod served it. | Lower `--min` to match the instance version and recycle standard worker pods. |
| Sentinel failed an instance before the graft deployed | A standard `main` worker woke the instance and ended its execution. | Start a new session, or delete the failed row with `deleteSession`. |

---

## 7. Source References

| Area | Repository | Path | Reference |
|---|---|---|---|
| Version constants & error factory | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration-version.ts` | `main` |
| Active registry & retired sentinels | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration-registry.ts` | `main` |
| Worker registration & capabilities | `microsoft/PilotSwarm` | `packages/sdk/src/worker.ts` | `main` |
| Client & management version guards | `microsoft/PilotSwarm` | `packages/sdk/src/client.ts`, `packages/sdk/src/management-client.ts` | `main` |
| Legacy graft CLI script | `microsoft/PilotSwarm` | `scripts/enable-legacy-orchestrations.mjs` | `main` |
| Archived `1.0.26`..`1.0.81` handlers | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration_1_0_*` | `bc55f44477827a28d739531d75fdca9a840d5473` |
