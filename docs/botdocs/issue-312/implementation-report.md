# Issue 312: Implementation Report

**Issue:** `microsoft/PilotSwarm` issue 312 — Agent package staging can copy files from outside the package through a symlinked parent directory.  
**Branch:** `waldemort/issue-312-agent-package-staging-can-copy-files-fro`  
**Base commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This report summarizes the staging hardening change, verification results, independent review outcome, compatibility audit, proposed changelog entry, and follow-up items.

## What Changed and Why

In manifest layout mode, `stageAgentPackageDir` previously checked declared paths only with a lexical `path.resolve` prefix check before calling `fs.cpSync`.
A symlinked parent directory passed that lexical check, so `fs.cpSync` followed it and wrote outside bytes into staging as ordinary files.
The post-staging `walkPackageDir` saw only ordinary files and allowed packing and upload.

| File | Change |
|---|---|
| `packages/sdk/src/agent-package-format.ts` | Reject NUL bytes in `normalizeLayoutPath` with `invalid_layout_path`. |
| `packages/sdk/src/agent-package-format.ts` | Check `plugin.json` with `lstatSync` before reading and reject symlinked `plugin.json` with `symlink`. |
| `packages/sdk/src/agent-package-format.ts` | Resolve `realRoot` once and verify every segment of each declared path with `lstatSync` before checking existence. |
| `packages/sdk/src/agent-package-format.ts` | Require `fs.realpathSync(source)` to stay inside `realRoot` via `isPathInsideRoot`. |
| `packages/sdk/src/agent-package-format.ts` | Pre-walk copied directories with `collectSafeSubtree` (`lstatSync` and `realpathSync`) before copying any bytes. |
| `packages/sdk/src/agent-package-format.ts` | Replace `fs.cpSync` with `copyRegularFileNoFollow` (`O_RDONLY | O_NOFOLLOW` plus `fstatSync(fd).isFile()`). |
| `packages/sdk/src/agent-package-format.ts` | Detect auto-staged `CHANGELOG.md` via `lstatSync` and wrap staging in `try/catch` cleanup. |
| `packages/sdk/test/unit/agent-package-staging-symlink.test.mjs` | Add 10 SDK tests (9 negative regression cases and 1 positive control). |
| `packages/app/cli/test/agents-cli-staging-symlink.test.mjs` | Add 3 CLI `buildUploadPayload` tests (2 negative regression cases and 1 positive control). |

## Deviations from the Specs

| Area | Deviation | Reason |
|---|---|---|
| Temp directory cleanup | Added `try/catch` around the staging loop in `stageAgentPackageDir`. | Prevents leaking temporary staging directories if an unexpected I/O error throws. |
| Spec accuracy | Corrected `design-spec.md` and `test-spec.md` pre-fix behavior tables during publish. | Review round 1 noted `fs.cpSync` uses `dereference: false`. Leaf and nested links failed later with `symlink` instead of leaking bytes. |

## Test Results

### TDD Red (before fix, on `f7e250c36`)

| Command | Result | Detail |
|---|---|---|
| `node --test packages/sdk/test/unit/agent-package-staging-symlink.test.mjs` | 1 passed, 9 failed | All 9 negative regression cases failed; positive control passed. |
| `node --test packages/app/cli/test/agents-cli-staging-symlink.test.mjs` | 1 passed, 2 failed | Both negative CLI cases failed; positive control passed. |

### Post-Fix and Post-Merge Verification

| Command | Result | Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` exited 0. |
| `npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc --noEmit` exited 0. |
| `node --test packages/sdk/test/unit/agent-package-staging-symlink.test.mjs packages/sdk/test/unit/agent-package-format.test.mjs packages/sdk/test/unit/agent-package-extraction.test.mjs` | Passed | 60 passed, 0 failed (10 new + 47 existing format + 3 existing extraction). |
| `node --test packages/app/cli/test/agents-cli-staging-symlink.test.mjs packages/app/cli/test/agents-cli-package-reads.test.mjs` | Passed | 9 passed, 0 failed (3 new + 6 existing CLI tests). |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,221 indexed files, 0 findings. |

## Review Rounds

### Round 1 — Approved (reviewed `6c6db3195`)

No blockers were raised. Five non-blocking findings were reported:

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | Important | `design-spec.md` and `test-spec.md` overstated pre-fix leaks for leaf and nested symlinks (`fs.cpSync` uses `dereference: false`). | Fixed: updated both spec tables to accurately describe pre-fix `symlink` vs leak behavior. |
| 2 | Important | `collectSafeSubtree` does not skip `PACK_IGNORES` (`.git`, `.DS_Store`, `.pilotswarm-meta.json`), so a symlink inside a nested `.git` of a listed directory now fails staging. | Recorded as a follow-up to avoid unreviewed product code edits during publish. |
| 3 | Minor | A dangling auto-staged `CHANGELOG.md` symlink now fails publish instead of being silently omitted. | Intended behavior; documented explicitly in the PR description. |
| 4 | Minor | A symlinked `plugin.json` in convention mode now returns only the `symlink` error instead of also walking the rest of the package. | Intended early-stop security behavior so the symlink target is never read. |
| 5 | Minor | Some defensive checks are redundant (`normalizeLayoutPath` NUL guard, `realPluginJson` check, per-entry `realpathSync`), and NUL/FIFO branches have no dedicated unit tests. | Recorded as a follow-up for optional cleanup and unit coverage. |

## Compatibility

- **Existing tests:** No existing test file, assertion, fixture, snapshot, or helper was edited or deleted.
- **Public surfaces:** No exported SDK functions, return shapes, error codes for valid packages, CLI flags, Web API routes, MCP tools, or stored schemas changed.
- **Migrations and orchestrations:** Zero SQL migrations and zero orchestration version changes.
- **Behavior note:** A dangling auto-staged `CHANGELOG.md` symlink now fails staging with `invalid_layout_path` instead of being silently omitted, matching the rule that agent packages forbid symlinks.

Verification commands run against `origin/main`:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/sdk/test packages/app/cli/test
git diff origin/main...HEAD -- packages/sdk/test/unit/agent-package-format.test.mjs packages/sdk/test/unit/agent-package-extraction.test.mjs packages/app/cli/test/agents-cli-package-reads.test.mjs
```

The test-folder diff shows only two newly added files (`A`) and zero modifications or deletions of existing test files.

## Changelog entry

- **Security / SDK:** Harden manifest-mode agent package staging (`stageAgentPackageDir`) against symlink escapes (#312). Reject symlinks in declared paths, copied directories, `plugin.json`, and auto-staged `CHANGELOG.md`, enforce `realpath` root containment, and copy files with `O_NOFOLLOW`.

## Follow-ups

1. Consider filtering `PACK_IGNORES` (`.git`, `.DS_Store`, `.pilotswarm-meta.json`) inside `collectSafeSubtree` if a manifest-listed directory legitimately embeds a `.git` directory with symlinked hooks.
2. Add focused unit tests for the NUL-byte layout path guard and non-regular file (FIFO) rejection branch, or trim redundant defensive checks in a future cleanup.
