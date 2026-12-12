# Implementation Specification: Run tini as PID 1 in Worker and Portal Images (Issue #188)

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#188`  
**Base Commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

This plan lists the exact files and ordered steps to install `tini` and run it as PID 1 in both the worker and portal images.

## Ordered Steps

| Step | File | Change |
|---|---|---|
| 1 | `deploy/scripts/test/dockerfile-init.test.mjs` | Create a new contract test pinning runtime-stage `tini` install and exact `ENTRYPOINT` for both `Dockerfile.worker` and `Dockerfile.portal`. |
| 2 | `package.json` | Append `deploy/scripts/test/dockerfile-init.test.mjs` to `scripts.test:deploy-scripts` so `test-discovery.test.mjs` stays green. |
| 3 | TDD RED check | Run `node --test deploy/scripts/test/dockerfile-init.test.mjs` and confirm both tests fail before changing product files. |
| 4 | `deploy/Dockerfile.worker` | Add `tini` to the runtime-stage `apt-get install` line and prefix `"tini", "--"` onto `ENTRYPOINT`. |
| 5 | `deploy/Dockerfile.portal` | Add `tini` to the runtime-stage `apt-get install` line and prefix `"tini", "--"` onto `ENTRYPOINT`. |
| 6 | `docs/architecture/orchestration/design.md` | Replace the deploy-image zombie caveat with the new `tini` PID 1 behavior while keeping the custom-container guidance. |
| 7 | `deploy/scripts/test/worker-otel-contracts.test.mjs` | Under the `existing-test-edit` relaxation, update line 25's regex to include `"tini", "--", ` before `"node"` and keep the rest unchanged. |
| 8 | TDD GREEN check | Run all targeted contract tests, `npm run test:deploy-scripts`, and `npm run check:privacy`. |

## Exact File Changes

### 1. New Test File: `deploy/scripts/test/dockerfile-init.test.mjs`

Add two focused `node:test` cases:

- `worker runtime stage installs tini and runs it as PID 1 in ENTRYPOINT`:
  - Split `deploy/Dockerfile.worker` on `/^FROM\b/m` and inspect the final (runtime) stage with comment lines stripped.
  - Assert that the runtime stage contains `apt-get install` including `\btini\b`.
  - Assert exact match on `ENTRYPOINT ["tini", "--", "node", "--import", "pilotswarm-sdk/telemetry", "packages/sdk/examples/worker.js"]`.
- `portal runtime stage installs tini and runs it as PID 1 in ENTRYPOINT`:
  - Split `deploy/Dockerfile.portal` on `/^FROM\b/m` and inspect the final (runtime) stage with comment lines stripped.
  - Assert that the runtime stage contains `apt-get install` including `\btini\b`.
  - Assert exact match on `ENTRYPOINT ["tini", "--", "node", "packages/app/web/server.js"]`.

### 2. Wire Test Discovery: `package.json`

Append `deploy/scripts/test/dockerfile-init.test.mjs` to `scripts["test:deploy-scripts"]`. Leave every existing entry untouched.

### 3. Worker Image: `deploy/Dockerfile.worker`

In the runtime stage (second `FROM node:24.22.1-trixie-slim`):

```dockerfile
# tini runs as PID 1 to reap orphaned child processes and forward signals to node.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git nfs-common tini \
    && rm -rf /var/lib/apt/lists/* \
    && chmod u-s /usr/sbin/mount.nfs
```

Replace the final `ENTRYPOINT` line:

```dockerfile
ENTRYPOINT ["tini", "--", "node", "--import", "pilotswarm-sdk/telemetry", "packages/sdk/examples/worker.js"]
```

Placing `tini` after `nfs-common` preserves the existing `dockerfile-lockfile.test.mjs` regex `/apt-get install[^\n]*\bgit\b[^\n]*\bnfs-common\b/`.

### 4. Portal Image: `deploy/Dockerfile.portal`

In the runtime stage (second `FROM node:24.22.1-trixie-slim`):

```dockerfile
# git: canvas apps run the git commands their manifest declares through the
# portal when PORTAL_CANVAS_COMMANDS_RUNNER=local (packages/sdk/src/canvas-workspace.ts).
# tini: PID 1 init to reap orphaned child processes and forward signals to node.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 make g++ git tini \
    && rm -rf /var/lib/apt/lists/*
```

Replace the final `ENTRYPOINT` line:

```dockerfile
ENTRYPOINT ["tini", "--", "node", "packages/app/web/server.js"]
```

Placing `tini` after `git` preserves the existing `dockerfile-lockfile.test.mjs` regex `/apt-get install(?:[^\r\n]*\\\r?\n)*[^\r\n]*\bgit\b/`.

### 5. Architecture Doc: `docs/architecture/orchestration/design.md`

Replace the four-line zombie caveat with:

```markdown
This also works when the worker runs as PID 1 of a custom container. The
deploy images (`deploy/Dockerfile.worker` and `deploy/Dockerfile.portal`)
install `tini` and run it as PID 1 (`ENTRYPOINT ["tini", "--", "node", ...]`),
so orphaned processes killed during teardown are reaped instead of staying as
zombies. In a custom container whose PID 1 does not reap, run it with
`docker run --init`, use a reaping init, or enable
`shareProcessNamespace: true`; otherwise a killed orphan stays a zombie and
holds only its PID slot.
```

### 6. Relaxed Existing Test Pin: `deploy/scripts/test/worker-otel-contracts.test.mjs`

Update only line 25 from:

```javascript
    assert.match(read("deploy/Dockerfile.worker"), /ENTRYPOINT \["node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]/);
```

to:

```javascript
    assert.match(read("deploy/Dockerfile.worker"), /ENTRYPOINT \["tini", "--", "node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]/);
```

## Source References

| File | Current Anchor | Commit |
|---|---|---|
| `deploy/Dockerfile.worker` | `deploy/Dockerfile.worker:49-54` and `deploy/Dockerfile.worker:94` | `03c00d0d3` |
| `deploy/Dockerfile.portal` | `deploy/Dockerfile.portal:56-62` and `deploy/Dockerfile.portal:124` | `03c00d0d3` |
| `docs/architecture/orchestration/design.md` | `docs/architecture/orchestration/design.md:951-954` | `03c00d0d3` |
| `deploy/scripts/test/worker-otel-contracts.test.mjs` | `deploy/scripts/test/worker-otel-contracts.test.mjs:24-31` | `03c00d0d3` |
| `package.json` | `package.json:15` (`scripts["test:deploy-scripts"]`) | `03c00d0d3` |
