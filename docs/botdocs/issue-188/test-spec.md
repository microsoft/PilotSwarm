# Test Specification: Run tini as PID 1 in Worker and Portal Images (Issue #188)

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#188`  
**Base Commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

This test plan lists the automated Dockerfile contract tests run on `pse-devws6-builder-0`. It also gives the manual image build and runtime checks for a host with a container builder.

## Targeted Automated Tests

Unset ambient `PG*` and `AZURE_*` variables and source `/workspace/env.sh` before running commands on `pse-devws6-builder-0`.

| Test | Purpose | Expected Before Fix | Expected After Fix | Exact Command |
|---|---|---|---|---|
| New init contract test | Pins runtime-stage `tini` install and exact `ENTRYPOINT` for worker and portal images. | FAIL (2 of 2 fail; no `tini` in runtime stage or `ENTRYPOINT`). | PASS (2 of 2 pass). | `node --test deploy/scripts/test/dockerfile-init.test.mjs` |
| Worker OTel contracts | Pins worker `ENTRYPOINT` telemetry preload with `"tini", "--"` prefix (relaxed line 25). | PASS before test edit; FAIL after test edit and before Dockerfile fix. | PASS (4 of 4 pass). | `node --test deploy/scripts/test/worker-otel-contracts.test.mjs` |
| Dockerfile lockfile contracts | Confirms `npm ci`, `git`, `nfs-common`, and `chmod u-s` pins still match both Dockerfiles. | PASS. | PASS. | `node --test deploy/scripts/test/dockerfile-lockfile.test.mjs` |
| Node version pin test | Confirms both Dockerfiles still pin `node:24.22.1-trixie-slim` in both stages. | PASS. | PASS. | `node --test deploy/scripts/test/node-version.test.mjs` |
| Test discovery guard | Confirms `dockerfile-init.test.mjs` is registered in `package.json#scripts.test:deploy-scripts`. | PASS. | PASS. | `node --test deploy/scripts/test/test-discovery.test.mjs` |
| Deploy scripts suite | Runs every deploy contract test in `deploy/scripts/test/*.test.mjs`. | PASS before new test. | PASS (0 failures). | `npm run test:deploy-scripts` |
| Repository privacy check | Confirms no internal hosts or secrets appear in the diff. | PASS. | PASS. | `npm run check:privacy` |

## Base Image `tini` Package Verification

Both Dockerfiles use `FROM node:24.22.1-trixie-slim` (Debian 13 `trixie`). Because `pse-devws6-builder-0` has no container builder, `tini` availability in Debian `trixie` was verified directly against the upstream Debian APT indices:

```bash
curl -fsSL https://deb.debian.org/debian/dists/trixie/main/binary-amd64/Packages.gz \
  | zcat | awk '/^Package: tini$/{flag=1} flag{print} flag && /^$/{exit}'
curl -fsSL https://deb.debian.org/debian/dists/trixie/main/binary-arm64/Packages.gz \
  | zcat | awk '/^Package: tini$/{flag=1} flag{print} flag && /^$/{exit}'
```

Observed results:

| Architecture | Package Version | Depends | Binary Path | SHA-256 |
|---|---|---|---|---|
| `amd64` | `0.19.0-3+b8` | `libc6 (>= 2.38)` | `/usr/bin/tini` (confirmed via `packages.debian.org/trixie/amd64/tini/filelist`) | `a443b12107331f67836a64cb6efe1dd92d2765e15568eb4567dccb409a8cd2a0` |
| `arm64` | `0.19.0-3+b8` | `libc6 (>= 2.38)` | `/usr/bin/tini` | `442405a197deb2471fc881ef3ee66c399dab2a766280e9b935197f1d18d8d6e8` |

## Image Build and Runtime Verification (Not Run on Dev Pod)

The dev builder pod `pse-devws6-builder-0` has no container image builder (`docker`, `podman`, `buildah`, `kaniko`, `nerdctl`, `ctr`, and `skopeo` are not installed). No Azure resources were created and no images were pushed. Therefore, **the image build and live container PID-1, zombie-reaping, and clean-stop runs were not done**.

In issue `#188` comment `7149921437`, `@ChrisKrawczyk` asked for an automated container test. That test would run the worker `ENTRYPOINT` under `tini`, leave a shell daemon behind, tear down the session, and assert zero zombies. It would also run once without the init to show the leak. That test is not automated in this PR. GitHub CI (`pr-checks.yml` and `deploy-scripts-tests.yml`) does not build or run Docker images, and the dev pod has no container builder. It is tracked as a follow-up for a container-enabled CI lane.

Run the following commands on a host with Docker to complete end-to-end image verification:

### 1. Build Both Images Locally

```bash
docker build -f deploy/Dockerfile.worker -t pilotswarm-worker:issue-188 .
docker build -f deploy/Dockerfile.portal -t pilotswarm-portal:issue-188 .
```

### 2. Verify Configured `ENTRYPOINT` and Live PID 1 Is `tini`

First inspect the baked `ENTRYPOINT` metadata on both images:

```bash
docker image inspect -f '{{json .Config.Entrypoint}}' pilotswarm-worker:issue-188
docker image inspect -f '{{json .Config.Entrypoint}}' pilotswarm-portal:issue-188
```

Expected output:

- Worker entrypoint: `["tini","--","node","--import","pilotswarm-sdk/telemetry","packages/sdk/examples/worker.js"]`
- Portal entrypoint: `["tini","--","node","packages/app/web/server.js"]`

Next start each container with its unmodified default `ENTRYPOINT` (no `--entrypoint` override) and confirm PID 1 is `tini` with `node` as its child. Supply a reachable `DATABASE_URL` so `worker.js` and `server.js` stay running during the `docker exec` check:

```bash
# Portal default ENTRYPOINT check (replace DATABASE_URL with a reachable PostgreSQL URL)
docker run -d --name test-portal-pid1 -e DATABASE_URL="$DATABASE_URL" pilotswarm-portal:issue-188
sleep 2
docker exec test-portal-pid1 cat /proc/1/comm
docker top test-portal-pid1 -o pid,ppid,stat,comm
docker rm -f test-portal-pid1

# Worker default ENTRYPOINT check (requires a reachable PostgreSQL DATABASE_URL)
docker run -d --name test-worker-pid1 -e DATABASE_URL="$DATABASE_URL" pilotswarm-worker:issue-188
sleep 2
docker exec test-worker-pid1 cat /proc/1/comm
docker top test-worker-pid1 -o pid,ppid,stat,comm
docker rm -f test-worker-pid1
```

Expected output for both containers: `/proc/1/comm` prints `tini`, and `docker top` lists `tini` as PID 1 and `node` as its child. Using `docker top` avoids requiring `procps` inside `node:24.22.1-trixie-slim`, which does not ship `ps` in the portal image.

### 3. Verify Killed Orphan Leaves No Zombie Under `tini`

The scripts below use `--entrypoint tini` (and `--entrypoint node` for the negative control) so they run without a live database. Redirecting `sleep 30`'s standard descriptors (`</dev/null >/dev/null 2>&1`) lets `sh` exit and close stdout immediately while `sleep 30` is still alive and reparented to PID 1. The script asserts `PPid == 1` and a non-zombie state before sending `SIGKILL`, then checks `/proc/<pid>/status` after `200 ms`.

```bash
for img in pilotswarm-worker:issue-188 pilotswarm-portal:issue-188; do
  echo "=== $img (with tini PID 1) ==="
  docker run --rm --entrypoint tini "$img" -- node -e '
    const { spawn } = require("child_process");
    const fs = require("fs");
    const c = spawn("sh", ["-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("close", () => {
      const pid = Number(out.trim());
      const before = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const stateBefore = before.match(/^State:\s*(.*)$/m)?.[1];
      const ppidBefore = Number(before.match(/^PPid:\s*(\d+)$/m)?.[1]);
      if (stateBefore?.startsWith("Z") || ppidBefore !== 1) {
        throw new Error(`expected live orphan under PID 1, got state=${stateBefore} ppid=${ppidBefore}`);
      }
      process.kill(pid, "SIGKILL");
      setTimeout(() => {
        const exists = fs.existsSync(`/proc/${pid}/status`);
        const stateAfter = exists
          ? fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/^State:\s*(.*)$/m)?.[1]
          : "reaped";
        console.log({ pid, ppidBefore, stateBefore, exists, stateAfter });
        if (exists) process.exit(1);
      }, 200);
    });
  '
done
```

Expected output: `{ pid: <n>, ppidBefore: 1, stateBefore: 'S (sleeping)', exists: false, stateAfter: 'reaped' }` with exit code `0` in under one second for both images. This script was validated live under `tini` (PID 1) on `pse-devws6-builder-0` (`elapsedMs: 203`, `stateAfter: 'reaped'`, exit `0`).

Negative control without `tini` (`--entrypoint node`) confirms a killed orphan stays a zombie when `node` is PID 1:

```bash
docker run --rm --entrypoint node pilotswarm-worker:issue-188 -e '
  const { spawn } = require("child_process");
  const fs = require("fs");
  const c = spawn("sh", ["-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  c.stdout.on("data", (d) => { out += d; });
  c.on("close", () => {
    const pid = Number(out.trim());
    const before = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const stateBefore = before.match(/^State:\s*(.*)$/m)?.[1];
    const ppidBefore = Number(before.match(/^PPid:\s*(\d+)$/m)?.[1]);
    if (stateBefore?.startsWith("Z") || ppidBefore !== 1) {
      throw new Error(`expected live orphan under PID 1, got state=${stateBefore} ppid=${ppidBefore}`);
    }
    process.kill(pid, "SIGKILL");
    setTimeout(() => {
      const after = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const stateAfter = after.match(/^State:\s*(.*)$/m)?.[1];
      const ppidAfter = Number(after.match(/^PPid:\s*(\d+)$/m)?.[1]);
      console.log({ pid, ppidBefore, stateBefore, ppidAfter, stateAfter });
      if (!stateAfter?.startsWith("Z")) process.exit(1);
    }, 200);
  });
'
```

Expected negative-control output: `{ pid: <n>, ppidBefore: 1, stateBefore: 'S (sleeping)', ppidAfter: 1, stateAfter: 'Z (zombie)' }` with exit code `0`.

### 4. Verify Clean `SIGTERM` Stop

```bash
for img in pilotswarm-worker:issue-188 pilotswarm-portal:issue-188; do
  name="test-stop-$(echo "$img" | tr ':/' '--')"
  docker run -d --name "$name" --entrypoint tini "$img" -- \
    node -e 'process.on("SIGTERM", () => { console.log("got SIGTERM"); process.exit(0); }); setInterval(() => {}, 1000);'
  sleep 1
  docker stop -t 5 "$name"
  code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
  docker logs "$name"
  docker rm "$name"
  echo "$img exit_code=$code"
  test "$code" = "0"
done
```

Expected output: `got SIGTERM` and `exit_code=0` for both images.

## Source References

| Item | Repository | Location | Commit |
|---|---|---|---|
| Existing worker `ENTRYPOINT` test | `pilotswarm` | `deploy/scripts/test/worker-otel-contracts.test.mjs:25` | `03c00d0d3` |
| Existing Dockerfile lockfile tests | `pilotswarm` | `deploy/scripts/test/dockerfile-lockfile.test.mjs:1-113` | `03c00d0d3` |
| Existing test discovery guard | `pilotswarm` | `deploy/scripts/test/test-discovery.test.mjs:16-31` | `03c00d0d3` |
| Deploy scripts test command | `pilotswarm` | `package.json:15` | `03c00d0d3` |
