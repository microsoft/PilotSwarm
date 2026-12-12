# Implementation Report: Run tini as PID 1 in Worker and Portal Images (Issue #188)

**Status:** Implemented and Approved  
**Issue:** `microsoft/PilotSwarm#188`  
**Branch:** `waldemort/issue-188-worker-and-portal-images-run-node-as-pid`  
**Base Commit:** `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

## What Changed and Why

Both production container images (`deploy/Dockerfile.worker` and `deploy/Dockerfile.portal`) ran `node` directly as PID 1. Node does not reap reparented grandchildren, so orphaned processes killed during shell cancellation or session teardown remained as zombies until pod restart.

This change installs Debian's `tini` package in each image's runtime stage and prefixes each `ENTRYPOINT` with `"tini", "--"`:

| File | Change |
|---|---|
| `deploy/Dockerfile.worker` | Added `tini` to the runtime-stage `apt-get install` line and prefixed `"tini", "--"` onto `ENTRYPOINT`. |
| `deploy/Dockerfile.portal` | Added `tini` to the runtime-stage `apt-get install` line and prefixed `"tini", "--"` onto `ENTRYPOINT`. |
| `docs/architecture/orchestration/design.md` | Replaced the deploy-image zombie caveat with the new `tini` PID 1 behavior and kept custom-container guidance. |
| `deploy/scripts/test/dockerfile-init.test.mjs` | Added new contract tests pinning runtime-stage `tini` installation and exact `ENTRYPOINT` for both images. |
| `deploy/scripts/test/worker-otel-contracts.test.mjs` | Updated line 25 under the owner's `existing-test-edit` relaxation to expect `"tini", "--"` while keeping the telemetry preload pin. |
| `package.json` | Appended `deploy/scripts/test/dockerfile-init.test.mjs` to `scripts["test:deploy-scripts"]` for `test-discovery.test.mjs`. |

## Deviations from the Specs

No product-code deviations occurred. During review, `docs/architecture/orchestration/design.md`, `design-spec.md`, `impl-spec.md`, and `test-spec.md` were tightened for wording, signal-behavior accuracy, and working manual verification commands (`</dev/null >/dev/null 2>&1` and `docker top`).

## Test Results

All automated tests ran on `pse-devws6-builder-0` with `/workspace/env.sh` sourced and ambient `PG*` and `AZURE_*` variables unset.

| Command | Result | Detail |
|---|---|---|
| `node --test deploy/scripts/test/dockerfile-init.test.mjs` (TDD RED, before Dockerfile fix) | Expected FAIL | 0 passed, 2 failed (neither Dockerfile installed `tini` or prefixed `ENTRYPOINT`). |
| `node --test deploy/scripts/test/worker-otel-contracts.test.mjs` (before relaxed line-25 edit) | Expected FAIL | 3 passed, 1 failed on line 25 (`ENTRYPOINT` regex without `tini`). |
| `node --test deploy/scripts/test/dockerfile-init.test.mjs deploy/scripts/test/worker-otel-contracts.test.mjs deploy/scripts/test/dockerfile-lockfile.test.mjs deploy/scripts/test/node-version.test.mjs deploy/scripts/test/test-discovery.test.mjs` | PASS | 18 passed, 0 failed, 0 skipped. |
| `npm run test:deploy-scripts` | PASS | 447 total: 404 passed, 0 failed, 43 skipped (`kubectl` not installed on builder pod). |
| `npm run check:privacy` | PASS | 3,298 indexed files, 0 findings. |
| Live orphan-kill script under `tini` (PID 1) on `pse-devws6-builder-0` | PASS | `elapsedMs: 203`, `ppidBefore: 1`, `stateBefore: 'S (sleeping)'`, `exists: false`, `stateAfter: 'reaped'`, exit `0`. |

### Base Image `tini` Package Verification

Both Dockerfiles use `FROM node:24.22.1-trixie-slim` (Debian 13 `trixie`). Package availability was verified against `https://deb.debian.org/debian/dists/trixie/main/binary-amd64/Packages.gz`, `binary-arm64/Packages.gz`, and `https://packages.debian.org/trixie/amd64/tini/filelist`:

- `amd64`: `tini 0.19.0-3+b8`, `Depends: libc6 (>= 2.38)`, installs `/usr/bin/tini`, SHA-256 `a443b12107331f67836a64cb6efe1dd92d2765e15568eb4567dccb409a8cd2a0`.
- `arm64`: `tini 0.19.0-3+b8`, `Depends: libc6 (>= 2.38)`, installs `/usr/bin/tini`, SHA-256 `442405a197deb2471fc881ef3ee66c399dab2a766280e9b935197f1d18d8d6e8`.

### Image Build and Live Container Runs (Not Done)

`pse-devws6-builder-0` has no container image builder (`docker`, `podman`, `buildah`, `kaniko`, `nerdctl`, `ctr`, and `skopeo` are absent). No Azure resources were created and no images were pushed. Therefore, **the Docker image builds and live container PID-1, zombie-reaping, and clean-stop runs were not done**. Run the exact commands in `docs/botdocs/issue-188/test-spec.md` on a host with Docker before deploying:

```bash
docker build -f deploy/Dockerfile.worker -t pilotswarm-worker:issue-188 .
docker build -f deploy/Dockerfile.portal -t pilotswarm-portal:issue-188 .
docker image inspect -f '{{json .Config.Entrypoint}}' pilotswarm-worker:issue-188
docker image inspect -f '{{json .Config.Entrypoint}}' pilotswarm-portal:issue-188
```

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| Round 1 | `changes_required` | 1 blocker, 4 minors — all fixed in commit `4bf429382`:<br>1. **Blocker (`test-spec.md`):** Redirected `sleep 30` stdio (`</dev/null >/dev/null 2>&1`), asserted `PPid == 1` and live state before `SIGKILL`, and verified live under `tini` on `pse-devws6-builder-0`.<br>2. **Minor (`design-spec.md`):** Clarified `tini` forwards all catchable signals and default kernel signal actions apply before `node` registers handlers.<br>3. **Minor (`design-spec.md`):** Corrected `dumb-init` rejected-alternative row to cite `#188`, `#377` review (`T-1` option A), and owner brief.<br>4. **Minor (`test-spec.md`):** Acknowledged `@ChrisKrawczyk`'s requested container test and added unmodified default-`ENTRYPOINT` checks.<br>5. **Minor (`design.md`):** Wrapped paragraph within 78 columns and rephrased `run it with docker run --init`. |
| Round 2 | `approved` | 0 blockers, 2 non-blocking notes — both fixed before publish:<br>1. **Important (`test-spec.md`):** Replaced `docker exec ... ps` with `docker top <container> -o pid,ppid,stat,comm` because `node:24.22.1-trixie-slim` portal image does not install `procps`.<br>2. **Minor (`impl-spec.md`):** Updated section 5 quote to match the final `design.md` paragraph. |

## Compatibility

No SDK export, API route, MCP tool, CLI flag, configuration key, event type, SQL migration, or orchestration version changed. `CHANGELOG.md` was not edited.

### Rules relaxed for this change

| Relaxed rule | Why needed | Exact change | Approval |
|---|---|---|---|
| `existing-test-edit` | Line 25 of `deploy/scripts/test/worker-otel-contracts.test.mjs` pins the exact worker `ENTRYPOINT` string without `tini`; prefixing `"tini", "--"` breaks that regex unless updated. | File: `deploy/scripts/test/worker-otel-contracts.test.mjs` line 25.<br>Old: `assert.match(read("deploy/Dockerfile.worker"), /ENTRYPOINT \["node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]/);`<br>New: `assert.match(read("deploy/Dockerfile.worker"), /ENTRYPOINT \["tini", "--", "node", "--import", "pilotswarm-sdk\/telemetry", "packages\/sdk\/examples\/worker\.js"\]/);`<br>No other assertion in the file changed. | Approved by owner Affan Dar on 2026-12-11 (PST) in the Blackfinger session that started this Workflow run (`input.relax.rules: ["existing-test-edit"]`). |

### Compatibility Audit Commands

Verified on the branch before publishing with:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- deploy/scripts/test/
```

Only one existing test line changed across all test folders (`deploy/scripts/test/worker-otel-contracts.test.mjs` line 25, shown above). The only other test-folder change is the new file `deploy/scripts/test/dockerfile-init.test.mjs`.

## Changelog entry

- **Deploy:** Install `tini` as PID 1 (`ENTRYPOINT ["tini", "--", "node", ...]`) in `deploy/Dockerfile.worker` and `deploy/Dockerfile.portal` so killed orphans are reaped (#188).

## Follow-ups

1. **Docker image build and runtime verification:** Run the build, PID-1 (`cat /proc/1/comm` and `docker top`), orphan-reaping, and `SIGTERM` checks in `docs/botdocs/issue-188/test-spec.md` on a Docker host.
2. **Automated container test in CI:** Add a container-enabled CI job (requested by `@ChrisKrawczyk`, comment `7149921437`). Boot the worker `ENTRYPOINT` under `tini`, tear down a session with a daemon, assert zero zombies, and compare against a run without an init.
3. **Command-override manifests:** `deploy/k8s/mcp-deployment.yaml` and `deploy/providers/azure/gitops/worker/components/workspaces/attacher.yaml` override `command` and bypass the image `ENTRYPOINT`; evaluate wrapping them with `tini --` if they spawn sub-processes that can orphan.
