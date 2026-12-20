# Issue 569 — Implementation Report

- **Status:** Implemented and reviewed (approved in Round 4)
- **Repository:** `microsoft/PilotSwarm`
- **Issue:** `#569`
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Reviewed code head:** `967e88d290207532a1df36386337b672edca0146`

## Summary of Changes

This change exposes the absolute skill folder path when a skill ships supporting files alongside `SKILL.md`. It covers `load_skill` by name, `cap1.` capability references, and preloaded agent skills (`skills:` frontmatter). Sessions without worker disk-read tools omit the folder path, and user-scope package skill isolation stays unchanged.

| File | Summary of change |
|---|---|
| `packages/sdk/src/skills.ts` | Added `WORKER_DISK_READ_TOOLS`, `SKILL_FOLDER_CAPABILITY_NOTICE`, `skillDirHasSupportingFiles`, `formatSkillFolderNote`, `formatLoadSkillResult`, and `sessionCanReadWorkerDisk`. Sorted `loadSkillsSync` entries by directory name and populated `Skill.hasSupportingFiles`. Extended `composeDeclaredSkillsPrompt` with opt-in `options?.includeSkillDir` (default `false`). |
| `packages/sdk/src/types.ts` | Added runtime-only `canReadWorkerDisk?: boolean` on `ManagedSessionConfig`. |
| `packages/sdk/src/capability-catalog.ts` | Added `dir?: string` on `CapabilityArtifact`. Updated `CapabilityCatalog.load` with `options?: { includeSkillDir?: boolean }` to return `dir` and `notice` for disk-backed skills with supporting files while leaving curated skills and agents unchanged. |
| `packages/sdk/src/worker.ts` | Preserved `dir` on skill `CapabilityArtifact` entries when `hasSupportingFiles !== false`. Added `_staticCapabilityRevision` excluding `dir` from static source hashes. Passed `{ includeSkillDir: true }` in `_applyDeclaredAgentSkills` and stored folder-free prompt variants on `AgentCopyEntry`. |
| `packages/sdk/src/session-manager.ts` | Computed `canReadWorkerDisk` in `getOrCreate` and passed `{ includeSkillDir }` to `capabilityCatalog.load`. Carried `dir` in Base V2 `_skillCatalogForSession` and `loadedSkillCatalog`. Selected folder-free preloaded prompt variants without falling back to V1 on restricted V2 sessions. |
| `packages/sdk/src/managed-session.ts` | Updated `LOAD_SKILL_TOOL_SPEC.description` with the folder-refresh exception (keeping `/path/` absent), widened skill catalog types, updated `load_skill` (`name` and `cap1.` branches), and synced `canReadWorkerDisk` in `updateConfig`. |
| `docs/building-agent-packages.md` | Documented supporting files inside `skills/<name>/` and folder notes on `load_skill`, `cap1.`, and preloaded skills in section 4. Added the 300-byte / 20 KiB budget note, metadata-only omission, multi-worker uniformity, and restricted-session rules. |
| `packages/sdk/test/unit/load-skill-folder.test.mjs` | Added 11 unit regression tests (`U1`–`U11`). |
| `packages/sdk/test/local/load-skill-folder.test.js` | Added 3 PostgreSQL 16 integration test suites covering `I1`–`I6`. |

## Deviations from Initial Specs

| Area | Deviation and reason |
|---|---|
| Preloaded declared skills | Added after the owner expanded issue `#569` to cover `composeDeclaredSkillsPrompt`. All three specs were updated before sealing Round 1. |
| Metadata-only folders (`SKILL.md` + `tools.json`) | Added in Round 3 after Gate F1 showed the 305-byte footer pushed 20 KiB bundled workflow skills over Copilot CLI's inline cap. |
| Path-loaded skills | Kept zero-I/O `dir ? { ...skill, dir } : skill` mapping in `SessionManager.getOrCreate` (Round 4) to avoid synchronous `fs.readdirSync` on attached workspace mounts; path-loaded skills always carry their folder note. |
| Optional `file` parameter on `load_skill` | Intentionally left out (disclosed in `design-spec.md` and PR body) to preserve tool schemas, existing declaration tests, and disk-exclusion boundaries. |

## Test Results

All tests ran on a Linux x86_64 builder environment with local PostgreSQL 16 (`max_connections = 2000`) and ambient `PG*`/`AZURE_*` variables unset.

| Command | Result | Counts / Evidence |
|---|---|---|
| `npm run build && npm run lint` | Passed | All workspace builds (`pilotswarm-sdk`, `pilotswarm-horizon-store`, `pilotswarm`) and `tsc --noEmit` succeeded with 0 errors. |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,493 indexed files, 0 findings. |
| `node --test packages/sdk/test/unit/load-skill-folder.test.mjs ...` (7 targeted unit files) | Passed | 87 passed, 0 failed (`U1`–`U11` + existing skill/capability/workspace unit suites). |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/load-skill-folder.test.js ...` (6 targeted PG16 files) | Passed | 6 files, 43 passed, 0 failed (`I1`–`I6`, published package E2E, Base V2 adversarial, worker install, splash/declared skills, workspace loads). |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-default-worker-agent-real-model.test.js -t "load the Workflow authoring skill"` | Passed | 1 passed, 0 failed on live model after Round 3 `hasSupportingFiles` fix. |
| `./scripts/run-tests.sh` (Gate F1 on `967e88d29`) — unit & app phases | Passed | SDK API 405/405 (43 skipped), SDK unit 3,496/3,496 (1 skipped), horizon-store 42/42, host 41/41, CLI 19/19, web 360/360, UI core 2,187/2,187, MCP unit 100% passed. |
| `./scripts/run-tests.sh` (Gate F1 on `967e88d29`) — local PG16 vitest phase | 488/502 passed (6 failed files accounted below) | 5,146 passed, 4 expected fail, 27 skipped, 8 failed across 6 files. `workflow-default-worker-agent-real-model.test.js` passed inside the full run. |
| Isolated re-run on `967e88d29`: `test/local/workflow-definition-test.test.js` | Passed (`RC=0`) | Parallel suite load flake; passed cleanly alone. |
| Isolated re-run on `967e88d29`: `test/local/workflow-definition-delete-real-model.test.js` | Passed (`RC=0`) | Live-model variance under parallel load; passed cleanly alone. |
| Isolated re-run on `967e88d29`: `test/local/workflow-release-features-real-model.test.js` | Passed (`RC=0`) | Shared model pool HTTP 429 during parallel run; passed cleanly alone. |
| Isolated re-run on `967e88d29`: `test/local/fault-injection-live.test.js` | Passed (`RC=0`) | Parallel CPU/timing load during 6-way run; passed cleanly alone. |
| Isolated re-run on `967e88d29`: `test/local/model-catalog-truth.test.js` | Failed (`RC=1`, env) | Builder model config provides only OpenAI models (`gpt-5.6-terra`, `gpt-6.1-sol`); no Claude model configured. |
| Isolated re-run on `967e88d29`: `test/local/model-selection.test.js` | Failed (`RC=1`, env) | Same missing Claude provider (`ModelUnresolvedError: No usable provider serves model "claude-sonnet-5"`). |

## Review Rounds

| Round | Head SHA | Verdict | Findings and resolution |
|---|---|---|---|
| Round 1 | `b5c225e03` | Changes required | 3 blockers, 2 important, 2 minor. Fixed restricted Base V2 fallback (`U9`, `I6`) and excluded `dir` from static revisions (`U10`). Reverted Base V1 warm-turn refresh and made `composeDeclaredSkillsPrompt` `includeSkillDir` opt-in. Removed unneeded `updateConfig` syncs, tested sorted duplicate names (`U8`), and asserted Base V2 in `I1`–`I6`. |
| Round 2 | `fe0338fa0` | Approved | 0 blockers, 2 minor doc notes. Gate F1 on merged `origin/main` (`187f4d3b3`) then caught a real 20 KiB spill regression on `workflow-authoring`; sealed Round 3 after product fix instead of publishing. |
| Round 3 | `238e6bffb` | Changes required | 1 blocker, 2 minor. Fixed blocker by removing synchronous `fs.readdirSync` (`skillDirHasSupportingFiles`) from `SessionManager.getOrCreate` for path-loaded skills (avoiding main-thread I/O on attached workspace mounts). Clarified `tools.json` metadata omission and the 300-byte / 20 KiB budget note in `docs/building-agent-packages.md`. |
| Round 4 | `967e88d29` | Approved | 0 blockers, 1 minor spec-wording note (path-loaded skills always carry their folder note; recorded in Deviations above). |

## Compatibility

No existing test file, fixture, snapshot, or test helper was edited or deleted, and no existing public surface was broken. Verification commands on `origin/main...HEAD` (`187f4d3b3...967e88d29`):

```text
$ git diff --name-status origin/main...HEAD -- packages/sdk/test packages/app
A	packages/sdk/test/local/load-skill-folder.test.js
A	packages/sdk/test/unit/load-skill-folder.test.mjs
```

- `git diff --stat origin/main...HEAD` shows 12 changed files (`1704 insertions(+), 31 deletions(-)`): 6 SDK source files, 1 documentation guide, 3 spec documents (plus this report), and 2 newly added test files.
- `load_skill` parameter schemas and `required` arrays are unchanged.
- `composeDeclaredSkillsPrompt` defaults `includeSkillDir` to `false`, preserving prior output for external SDK callers.
- No SQL migration, stored-procedure change, orchestration version bump, or `CHANGELOG.md` edit was introduced.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (PG16) | Passed (env-scoped) | `./scripts/run-tests.sh` on `967e88d29`: all unit/app suites 100% green; 488/502 local PG16 files passed, 4 parallel-load flakes passed on isolated re-run, 2 Claude-provider tests fail for missing `claude-sonnet-5` in builder config. |
| F2 — No existing test edited | Passed | `git diff --name-status origin/main...HEAD -- packages/sdk/test packages/app` shows only `A` (new) files. |
| F3 — No workaround | Passed | Root-cause fix in `skills.ts`, `capability-catalog.ts`, `worker.ts`, `session-manager.ts`, and `managed-session.ts`; no rules relaxed. |
| F4 — Component formal model | Not applicable | No distributed lease, orchestration replay, or Workflow state-machine protocol changed (`TLA+:` annotations untouched). |
| F5 — Independent review | Passed | Approved in Round 4 (`967e88d29`) after fixing all Round 1–3 blockers and verifying the final code diff. |
| F6 — What this adds | Passed | Complete inventory of exports, fields, parameters, and output additions listed in `design-spec.md` and the PR body. |
| F7 — No personal email address | Passed | Checked `git diff`, `git log --format='%an %ae %cn %ce'`, and PR body; only `@affandar` and GitHub noreply bot addresses appear. |

## Changelog entry

- **SDK (`pilotswarm-sdk`):** `load_skill` (by name and `cap1.` reference) and preloaded declared agent skills (`skills:` frontmatter) now return the skill directory path when supporting files exist. Sessions with worker disk access can open reference guides, scripts, and templates inside skill folders.

## Follow-ups

- Optional future enhancement: if a path-loaded skill folder ever needs metadata-only suppression, return `hasSupportingFiles` from the out-of-process `readWorkspaceFiles` helper rather than calling `fs.readdirSync` in `SessionManager.getOrCreate`.
- Optional future wording update: add a parenthetical note in `design-spec.md` stating that path-loaded skills always carry their folder note without probing supporting files.
