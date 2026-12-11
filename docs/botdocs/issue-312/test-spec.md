# Issue 312: Targeted Test Plan

**Target commit base:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`).

This plan specifies the new regression tests and existing unit tests that verify the staging symlink fix.
All commands run on the assigned builder pod with Node `24.22.1` and ambient `PG*` and `AZURE_*` variables unset.

## New Regression Tests

Each negative test below fails on unpatched `origin/main` before the fix and passes after the fix.

### File 1: `packages/sdk/test/unit/agent-package-staging-symlink.test.mjs`

| Case | Setup | Expected failure before fix | Expected behavior after fix |
|---|---|---|---|
| Symlinked parent in `include` | `docs -> /outside`, `include: ["docs/secret.txt"]` | Stages, validates `ok: true`, and packs outside secret bytes. | `stageAgentPackageDir`, `validateAgentPackageDir`, and `prepareAgentPackageDir` reject with `invalid_layout_path`; outside file never reaches staging or tar. |
| Symlinked parent across all layout fields | Symlinked parent directory used in `agents`, `skills`, `mcpConfig`, `mcpServers`, `tools`, and `workflows`. | Follows parent symlink and stages external files (`staged: true`). | Each field rejects with `invalid_layout_path`. |
| Direct symlinked file pointing outside | `docs/secret.txt -> /outside/secret.txt`, `include: ["docs/secret.txt"]`. | Stages symlink with `cpSync` (`dereference: false`); later walk fails with `symlink`, not `invalid_layout_path`. | Rejects at staging with `invalid_layout_path`. |
| Direct symlinked directory pointing outside | `kb/ops -> /outside/ops`, `skills: ["kb/ops"]`. | Stages symlink with `cpSync`; later walk fails with `symlink`, not `invalid_layout_path`. | Rejects at staging with `invalid_layout_path`. |
| Recursively copied directory with symlinked subdirectory pointing outside | `include: ["docs"]`, `docs/nested/sub -> /outside/dir`. | `stageAgentPackageDir` returns `staged: true` and places symlink in staging; later walk fails with `symlink`. | Rejects at staging with `invalid_layout_path`; nothing reaches staging or tar. |
| Recursively copied directory with symlinked file pointing outside | `skills: ["kb/ops"]`, `kb/ops/leak.txt -> /outside/secret.txt`. | Stages symlink into staged skill directory; later walk fails with `symlink`. | Rejects at staging with `invalid_layout_path`. |
| In-tree symlink in path and in copied directory | `docs -> real-docs` (inside root) and `docs/in-link.txt -> ../real.txt`. | Parent alias dereferences and validates `ok: true`; nested link fails later with `symlink`. | Rejects both at staging with `invalid_layout_path`. |
| Dangling symlink in path and in copied directory | `docs -> /nonexistent/outside`, `include: ["docs/secret.txt"]`; and `docs/broken -> /nonexistent`. | Parent reports `layout_file_missing`; nested link stages then fails with `symlink`. | Rejects both with `invalid_layout_path` (no existence oracle). |
| Auto-staged symlinked `CHANGELOG.md` | `CHANGELOG.md -> /outside/secret.txt` (or dangling), unlisted in `include`. | Live link stages then fails with `symlink`; dangling link is silently omitted. | Rejects both at staging with `invalid_layout_path`. |
| Symlinked `plugin.json` in manifest mode | `plugin.json -> /outside/plugin.json`. | Reads external `plugin.json` and writes regular staged copy (`staged: true`). | Rejects with `symlink` without reading target. |
| Positive control: ordinary in-tree manifest layout | Normal files, nested subdirectories, empty subdirectory, unlisted sibling symlink, and package accessed through a symlinked root directory. | Passes before fix (control). | Passes after fix with identical packed file list and deterministic SHA-256. |

### File 2: `packages/app/cli/test/agents-cli-staging-symlink.test.mjs`

| Case | Setup | Expected failure before fix | Expected behavior after fix |
|---|---|---|---|
| CLI `buildUploadPayload` with symlinked parent | `docs -> /outside`, `include: ["docs/secret.txt"]`. | Returns upload payload containing outside file bytes. | Rejects with `AgentPackageValidationError` containing `invalid_layout_path`. |
| CLI `buildUploadPayload` with recursive symlinked subdir | `include: ["docs"]`, `docs/sub -> /outside`. | Stages symlink and rejects later with code `symlink` instead of `invalid_layout_path`. | Rejects with `AgentPackageValidationError` containing `invalid_layout_path`. |
| CLI `buildUploadPayload` positive control | Ordinary in-tree manifest layout with unlisted sibling symlink. | Passes before fix (control). | Returns expected canonical upload files only. |

## Existing Tests Covering Touched Code

| Test file | Coverage |
|---|---|
| `packages/sdk/test/unit/agent-package-format.test.mjs` | Canonical packing, tar reader safety, validation rules, manifest layout staging, and `CHANGELOG.md` auto-inclusion. |
| `packages/sdk/test/unit/agent-package-extraction.test.mjs` | Archive extraction and path traversal guards. |
| `packages/app/cli/test/agents-cli-package-reads.test.mjs` | CLI `buildUploadPayload`, `collectUploadFiles`, and staged-vs-raw upload scope. |

## Exact Commands

Run inside `/workspace/tasks/pilotswarm-issue-312` on `pse-devws4`:

```bash
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"

# 1. Build and typecheck SDK
npm run build --workspace=pilotswarm-sdk
npm run lint --workspace=pilotswarm-sdk

# 2. Targeted SDK unit tests (new + existing)
node --test \
  packages/sdk/test/unit/agent-package-staging-symlink.test.mjs \
  packages/sdk/test/unit/agent-package-format.test.mjs \
  packages/sdk/test/unit/agent-package-extraction.test.mjs

# 3. Targeted CLI unit tests (new + existing)
node --test \
  packages/app/cli/test/agents-cli-staging-symlink.test.mjs \
  packages/app/cli/test/agents-cli-package-reads.test.mjs

# 4. Repository privacy check
node scripts/check-repository-privacy.mjs
```
