# Design Specification: Run tini as PID 1 in Worker and Portal Images (Issue #188)

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#188`  
**Base Commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

## Summary

The worker and portal container images start Node directly as PID 1, and Node does not reap orphaned child processes. When a container kills a detached shell or background process, each exited orphan stays in the process table as a zombie until the pod restarts. This fix installs `tini` in both runtime images, prefixes each `ENTRYPOINT` with `tini --`, and updates the orchestration design document.

## Background

`deploy/Dockerfile.worker` and `deploy/Dockerfile.portal` build the production container images for PilotSwarm workers and the web portal. Kubernetes and Docker start each container using its image `ENTRYPOINT` as PID 1 unless a manifest overrides `command`.

| Term | Meaning |
|---|---|
| `PID 1` | The first process in a container namespace; Linux reparents orphans to it and expects it to reap them. |
| `tini` | A minimal container init (`/usr/bin/tini`) that runs as PID 1, reaps exited orphans, and forwards signals. |
| `ENTRYPOINT` | The Dockerfile directive that sets the container's PID 1 command when no deployment override exists. |
| `Zombie (State: Z)` | An exited process not yet reaped by its parent; it uses no CPU or memory but holds a PID slot. |
| `SIGTERM` | The stop signal Kubernetes and Docker send to PID 1 for graceful shutdown. |

## Repro

A worker container starts from `deploy/Dockerfile.worker` on `origin/main` with `node` as PID 1. During a session, an agent shell spawns a detached background process, and then the session dehydrates.

| Step | What happens | Process table state |
|---|---|---|
| 1 | Container starts `ENTRYPOINT ["node", "--import", "pilotswarm-sdk/telemetry", "packages/sdk/examples/worker.js"]`. | PID 1 is `node`. |
| 2 | A tool shell starts as PID 42 in its own process session (`setsid`) and spawns a detached daemon (`sleep 300`, PID 43). | PID 42 (`sh`), PID 43 (`sleep`, `PPid: 42`). |
| 3 | The session dehydrates; teardown kills PID 42 and PID 43 with `SIGKILL`. | PID 42 exits; Linux reparents PID 43 to PID 1 (`node`). |
| 4 | PID 43 terminates from `SIGKILL` and waits for PID 1 to call `waitpid`. | PID 43 enters `State: Z (zombie)` with `PPid: 1`. |
| 5 | `node` never calls `waitpid(-1)` on reparented orphans. | PID 43 remains a zombie until the container restarts. |

**What the operator observes:** Reading `/proc/43/status` inside the worker pod shows `State: Z (zombie)` and `PPid: 1`. Across normal session churn, zombies accumulate and hold PID table slots until the pod restarts. The portal image shows the same behavior when local canvas commands or embedded processes leave orphans.

## Why it happens

Linux expects PID 1 in a PID namespace to reap every reparented child process that exits. Node only waits on children that Node itself spawned via `child_process`, never on grandchildren reparented to PID 1.

Both production Dockerfiles omit an init process in their runtime stages and run `node` directly as PID 1:

- `deploy/Dockerfile.worker` installs `ca-certificates git nfs-common` in its runtime stage and ends with `ENTRYPOINT ["node", "--import", "pilotswarm-sdk/telemetry", "packages/sdk/examples/worker.js"]`.
- `deploy/Dockerfile.portal` installs `ca-certificates python3 make g++ git` in its runtime stage and ends with `ENTRYPOINT ["node", "packages/app/web/server.js"]`.
- Neither the worker nor portal Kubernetes deployment overrides `command`, so both pods execute the image `ENTRYPOINT` as PID 1.
- PR `#377` fixed process-tree teardown kills and zombie-aware liveness checks in `process-tree.ts`, leaving PID 1 reaping as the open gap.

<svg viewBox="0 0 820 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="PID 1 before and after adding tini">
  <rect width="820" height="220" rx="8" fill="#0d1117" stroke="#30363d"/>
  <text x="205" y="28" fill="#ffa657" font-size="13" font-weight="bold" text-anchor="middle" font-family="sans-serif">Before: node is PID 1 (leaks zombies)</text>
  <rect x="30" y="44" width="350" height="154" rx="6" fill="#161b22" stroke="#30363d"/>
  <rect x="130" y="60" width="150" height="40" rx="5" fill="#0d1117" stroke="#ffa657"/>
  <text x="205" y="84" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="sans-serif">PID 1: node</text>
  <line x1="205" y1="100" x2="205" y2="132" stroke="#ffa657" stroke-width="2"/>
  <rect x="85" y="132" width="240" height="46" rx="5" fill="#0d1117" stroke="#ffa657"/>
  <text x="205" y="152" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="sans-serif">PID 43: sleep (reparented)</text>
  <text x="205" y="169" fill="#ffa657" font-size="11" text-anchor="middle" font-family="sans-serif">State: Z (zombie) — never reaped</text>

  <text x="615" y="28" fill="#56d364" font-size="13" font-weight="bold" text-anchor="middle" font-family="sans-serif">After: tini is PID 1 (reaps orphans)</text>
  <rect x="440" y="44" width="350" height="154" rx="6" fill="#161b22" stroke="#30363d"/>
  <rect x="540" y="56" width="150" height="36" rx="5" fill="#0d1117" stroke="#56d364"/>
  <text x="615" y="79" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="sans-serif">PID 1: tini --</text>
  <line x1="575" y1="92" x2="535" y2="132" stroke="#79c0ff" stroke-width="2"/>
  <line x1="655" y1="92" x2="695" y2="132" stroke="#56d364" stroke-width="2"/>
  <rect x="460" y="132" width="145" height="46" rx="5" fill="#0d1117" stroke="#79c0ff"/>
  <text x="532" y="152" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="sans-serif">PID 7: node</text>
  <text x="532" y="169" fill="#8b949e" font-size="11" text-anchor="middle" font-family="sans-serif">receives SIGTERM</text>
  <rect x="620" y="132" width="155" height="46" rx="5" fill="#0d1117" stroke="#56d364"/>
  <text x="697" y="152" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="sans-serif">PID 43: reparented</text>
  <text x="697" y="169" fill="#56d364" font-size="11" text-anchor="middle" font-family="sans-serif">reaped by tini; gone</text>
</svg>

## The fix

Install Debian's `tini` package in the runtime stage of both `deploy/Dockerfile.worker` and `deploy/Dockerfile.portal`, and place `"tini", "--"` before `"node"` in each `ENTRYPOINT`. Replace the outdated deploy-image zombie caveat in `docs/architecture/orchestration/design.md` with the new behavior.

Package availability on the base image (`node:24.22.1-trixie-slim`, Debian 13 `trixie`) was verified against the live Debian `trixie` APT index (`deb.debian.org/debian/dists/trixie/main/binary-amd64/Packages.gz` and `binary-arm64/Packages.gz`) and `packages.debian.org/trixie/amd64/tini/filelist`. Both architectures ship `tini` `0.19.0-3+b8` (`Depends: libc6 (>= 2.38)`) installing `/usr/bin/tini` on the default `PATH`.

### Same repro with the fix

| Step | What happens | Process table state |
|---|---|---|
| 1 | **Changed:** Container starts `ENTRYPOINT ["tini", "--", "node", "--import", "pilotswarm-sdk/telemetry", "packages/sdk/examples/worker.js"]`. | PID 1 is `tini`; PID 7 is `node`. |
| 2 | A tool shell starts as PID 42 in its own session and spawns a detached daemon (`sleep 300`, PID 43). | PID 42 (`sh`), PID 43 (`sleep`, `PPid: 42`). |
| 3 | The session dehydrates; teardown kills PID 42 and PID 43 with `SIGKILL`. | PID 42 exits; Linux reparents PID 43 to PID 1 (`tini`). |
| 4 | **Changed:** PID 43 exits; `tini` handles `SIGCHLD` and reaps PID 43 with `waitpid`. | PID 43 disappears from `/proc`. |
| 5 | **Changed:** Process table contains no zombies. | Zero `State: Z` processes remain. |

### Graceful stop trace (`SIGTERM`)

| Step | What happens | Exit state |
|---|---|---|
| 1 | Kubernetes or Docker sends `SIGTERM` to PID 1 (`tini`). | `tini` forwards `SIGTERM` to child `node`. |
| 2 | `worker.js` drains sessions and flushes telemetry; `server.js` runs `createPortalShutdown`. | `node` exits with code `0`. |
| 3 | `tini` reaps `node` and exits with the child's status. | Container exits cleanly with code `0`. |

## What the fix does not cover

| Uncovered case | Concrete example |
|---|---|
| Deployments that override `command` | `deploy/k8s/mcp-deployment.yaml` sets `command: ["/bin/sh", "-c", ...]` and `attacher.yaml` sets `command: ["node", "..."]`, bypassing the image `ENTRYPOINT`. |
| Other images in `deploy/` | `deploy/Dockerfile.starter` (`start-starter.sh`) and `deploy/Dockerfile.repo-cache` (`repo-service.mjs`) are outside issue `#188`. |
| Custom user containers | A custom image that runs `node` directly as PID 1 still needs `docker run --init`, a reaping init, or `shareProcessNamespace: true`. |
| Unlisted teardown orphans | Processes listed under "Not covered" in `docs/architecture/orchestration/design.md`, such as a shell started between shutdown listing and stop. |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Document `--init` or `shareProcessNamespace: true` only | Shifts zombie protection onto every deployer and leaves default `docker run` and AKS manifests vulnerable. |
| Use `dumb-init` instead of `tini` | Issue `#188` proposed either `tini` or `dumb-init`. The `#377` review (`T-1` option A) and the owner brief chose `tini`. |
| Install `tini` in the `AS build` stage too | Unneeded bloat; only the final runtime stage executes `ENTRYPOINT`. |

## Compatibility and risks

- **Public surface:** No SDK, API, CLI, MCP, event, config, or stored-state surface changes.
- **Argument forwarding:** Both `ENTRYPOINT` directives stay in JSON exec form, so any container `args` still append after `worker.js` or `server.js`.
- **Signal and exit-code behavior:** `tini` forwards every catchable signal to `node` and returns `node`'s exit status. Because `node` is no longer PID 1, the kernel applies default signal actions before handlers register. A `SIGTERM` during startup or migrations now ends `node` immediately with status `143` instead of waiting for `SIGKILL`. Unhandled `SIGHUP` and `SIGUSR2` now terminate `node` too.
- **Image footprint:** Installing `tini` with `--no-install-recommends` adds about 765 KB installed on `amd64` (728 KB on `arm64`) and requires only `libc6`, already present in `node:24.22.1-trixie-slim`.
- **Verification caveat:** The dev builder pod (`pse-devws6-builder-0`) has no container image builder. Local image builds and runtime PID-1 checks are listed in `test-spec.md` as manual follow-up commands.

## Rules relaxed for this change

| Relaxed rule | Why needed | Exact change | Approval |
|---|---|---|---|
| `existing-test-edit` | Line 25 of `deploy/scripts/test/worker-otel-contracts.test.mjs` pins the exact worker `ENTRYPOINT` string without `tini`; prefixing `"tini", "--"` breaks that regex unless updated. | File: `deploy/scripts/test/worker-otel-contracts.test.mjs` line 25.<br>Old: `assert.match(read("deploy/Dockerfile.worker"), /ENTRYPOINT \["node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]/);`<br>New: `assert.match(read("deploy/Dockerfile.worker"), /ENTRYPOINT \["tini", "--", "node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]/);`<br>No other assertion in the file changed. | Approved by owner Affan Dar on 2026-12-11 (PST) in the Blackfinger session that started this Workflow run (`input.relax.rules: ["existing-test-edit"]`). |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| Worker runtime stage `apt-get install` | `pilotswarm` | `deploy/Dockerfile.worker:49-54` | `03c00d0d3` |
| Worker `ENTRYPOINT` runs `node` as PID 1 | `pilotswarm` | `deploy/Dockerfile.worker:94` | `03c00d0d3` |
| Portal runtime stage `apt-get install` | `pilotswarm` | `deploy/Dockerfile.portal:56-62` | `03c00d0d3` |
| Portal `ENTRYPOINT` runs `node` as PID 1 | `pilotswarm` | `deploy/Dockerfile.portal:124` | `03c00d0d3` |
| Existing worker `ENTRYPOINT` regex pin | `pilotswarm` | `deploy/scripts/test/worker-otel-contracts.test.mjs:25` | `03c00d0d3` |
| Existing Dockerfile package contract checks | `pilotswarm` | `deploy/scripts/test/dockerfile-lockfile.test.mjs:97-108` | `03c00d0d3` |
| Deploy-scripts test discovery guard | `pilotswarm` | `deploy/scripts/test/test-discovery.test.mjs:16-31` | `03c00d0d3` |
| Orchestration doc PID-1 zombie caveat | `pilotswarm` | `docs/architecture/orchestration/design.md:951-954` | `03c00d0d3` |
| Worker `SIGTERM` / `SIGINT` graceful shutdown | `pilotswarm` | `packages/sdk/examples/worker.js:177-188` | `03c00d0d3` |
| Portal `SIGTERM` / `SIGINT` graceful shutdown | `pilotswarm` | `packages/app/web/server.js:413-444` | `03c00d0d3` |
| K8s worker deployment uses image `ENTRYPOINT` | `pilotswarm` | `deploy/k8s/worker-deployment.yaml:46-52` | `03c00d0d3` |
| GitOps worker deployment uses image `ENTRYPOINT` | `pilotswarm` | `deploy/providers/azure/gitops/worker/base/deployment.yaml:54-60` | `03c00d0d3` |
| K8s portal deployment uses image `ENTRYPOINT` | `pilotswarm` | `deploy/k8s/portal-deployment.yaml:70-76` | `03c00d0d3` |
| GitOps portal deployment uses image `ENTRYPOINT` | `pilotswarm` | `deploy/providers/azure/gitops/portal/base/deployment.yaml:32-39` | `03c00d0d3` |
| MCP deployment overrides `command` | `pilotswarm` | `deploy/k8s/mcp-deployment.yaml:34-41` | `03c00d0d3` |
| Workspace attacher overrides `command` | `pilotswarm` | `deploy/providers/azure/gitops/worker/components/workspaces/attacher.yaml:45-49` | `03c00d0d3` |
