# Issue 569 — Return the Skill Folder from `load_skill` and Preloaded Skills

- **Status:** Proposed
- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` (`origin/main`)
- **Issue:** `#569`

## Summary

A skill directory can ship supporting files such as reference guides, scripts, and templates alongside `SKILL.md`. Today, `load_skill` and preloaded agent skills return only `SKILL.md` text, so sessions cannot find those files. This change returns the absolute skill folder path for sessions with worker disk access and omits it when disk access is blocked.

## Background

PilotSwarm unpacks published packages into deterministic cache folders on each worker and loads deployment skills from local plugin or skill directories. Sessions load skills on demand with `load_skill`, or receive them inlined when a bound agent declares `skills:` in frontmatter.

| Name | Meaning |
|---|---|
| `Skill.dir` | Absolute path to one skill directory on the current worker. |
| `CapabilityArtifact` | Catalog record for one skill, agent, tool, or MCP server in a source. |
| `load_skill` | Built-in tool that returns a skill's instructions by name, `cap1.` reference, or workspace path. |
| `composeDeclaredSkillsPrompt` | Helper that appends `[PRELOADED SKILL: <name>]` sections into a named agent's prompt. |
| `sessionCanReadWorkerDisk` | Check that returns true when the session holds at least one native file-read or shell tool. |

## Repro

A package author publishes `ops-kit@1.2.0` containing `skills/deploy-check/SKILL.md` and `skills/deploy-check/references/guide.md`. The `SKILL.md` text tells the session to read `references/guide.md`.

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Worker installs `ops-kit@1.2.0` into `/cache/ops-kit@1.2.0.a1b2c3d4e5f6/`. | `loadSkillsSync` sets `Skill.dir` to `/cache/ops-kit@1.2.0.a1b2c3d4e5f6/skills/deploy-check`. |
| 2 | Worker builds `CapabilitySource.artifacts` for `ops-kit`. | The skill artifact stores `name`, `description`, `body`, and `tools`, with no `dir`. |
| 3 | Base V2 session calls `load_skill({ name: "deploy-check" })`. | `ManagedSession` reads its skill catalog entry, which has no `dir`. |
| 4 | `load_skill` formats the result string. | Returns `[SKILL: deploy-check]\n...\nRead references/guide.md.` with no folder path. |
| 5 | Session tries to open `references/guide.md`. | The session cannot resolve the unpacked path and fails to read the file. |

The caller observes the `SKILL.md` text but has no supported way to open `references/guide.md`. The same gap hits an agent declaring `skills: [deploy-check]` because its prompt receives `[PRELOADED SKILL: deploy-check]` without any folder path and never calls `load_skill`.

## Why it happens

The worker already computes the absolute directory path for every disk-backed skill, but four layers drop it before a session sees the skill.

1. In `worker.ts`, all three skill-loading sites (`_loadPluginDir`, `_loadSdkSkillDir`, and inline `skillDirectories`) push `CapabilityArtifact` objects without copying `skill.dir`.
2. In `session-manager.ts`, the Base V2 branch of `_skillCatalogForSession` builds catalog entries with only `name`, `description`, and `prompt`. The path-loaded skill catalog passed to `setLoadedSkillCatalog` also omits folder paths.
3. In `managed-session.ts`, the `name` branch of `load_skill` returns only the header, description, and prompt, ignoring `skill.dir`. The tool description also tells sessions never to call `load_skill` twice for one skill, even when a stored path goes stale.
4. In `skills.ts`, `composeDeclaredSkillsPrompt` writes `[PRELOADED SKILL: ${name}]\n${skill.prompt}` and ignores `skill.dir`. In addition, `loadSkillsSync` iterates `fs.readdirSync` without sorting, which can pick different directories across workers when two subdirectories share a skill name.

## The fix

Carry `dir` from `loadSkillsSync` through `CapabilityArtifact`, session skill catalogs, and `composeDeclaredSkillsPrompt` whenever a skill directory contains supporting files alongside `SKILL.md` and `tools.json`. Omit the folder note when a folder holds only `SKILL.md` (and optional `tools.json`) so 20 KiB bundled skills stay under Copilot CLI's inline cap. Also omit it for sessions without worker disk access. Sort skill directories deterministically in `loadSkillsSync` and normalize `Skill.dir` with `path.resolve` so every worker with the same cache and plugin layout produces byte-identical agent prompts. Add an exception to the `load_skill` tool description allowing a repeat call to refresh the current skill folder after a package update or worker move.

### Trace 1 — Session with disk-read tools (same repro)

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Worker installs `ops-kit@1.2.0` into `/cache/ops-kit@1.2.0.a1b2c3d4e5f6/`. | `loadSkillsSync` sets `Skill.dir` to `/cache/ops-kit@1.2.0.a1b2c3d4e5f6/skills/deploy-check`. |
| 2 | **Worker builds `CapabilitySource.artifacts` for `ops-kit`.** | **The skill artifact carries `dir: "/cache/ops-kit@1.2.0.a1b2c3d4e5f6/skills/deploy-check"`.** |
| 3 | **Session builds its catalog and calls `load_skill({ name: "deploy-check" })`.** | **Catalog entry keeps `dir`; `sessionCanReadWorkerDisk` returns `true`.** |
| 4 | **`load_skill` formats the result via `formatLoadSkillResult`.** | **Appends `(Skill folder: /cache/ops-kit@1.2.0.a1b2c3d4e5f6/skills/deploy-check. Relative paths in this skill start there. ...)`** |
| 5 | **Session joins the returned folder with `references/guide.md` and reads it.** | **Reads the exact `guide.md` content from the active package directory.** |

When the session loads the same skill via a `cap1.` reference, `CapabilityCatalog.load` returns `dir` and `notice: SKILL_FOLDER_CAPABILITY_NOTICE` in the JSON payload.

### Trace 2 — Preloaded agent skill (`skills:` frontmatter)

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Package `ops-kit@1.2.0` ships `agents/deploy-runner.agent.md` declaring `skills: [deploy-check]`. | Both workers unpack to `<cacheDir>/ops-kit@1.2.0.a1b2c3d4e5f6/`. |
| 2 | **`loadSkillsSync` walks sorted subdirectories and `composeDeclaredSkillsPrompt` composes the prompt.** | **Appends `(Skill folder: <cacheDir>/ops-kit@1.2.0.a1b2c3d4e5f6/skills/deploy-check. ...)` after `SKILL.md` text.** |
| 3 | **Worker also composes folder-free prompt variants for disk-restricted sessions.** | **`AgentCopyEntry` stores `promptWithoutSkillDirs` / `baseV2PromptWithoutSkillDirs`.** |
| 4 | **Normal session binds to `deploy-runner` and renders `last_instructions`.** | **Prompt contains the deterministic folder line; session reads `references/guide.md` through it.** |
| 5 | **Restricted session (`excludedTools: ["builtin:*"]`) binds to `deploy-runner`.** | **`_buildLastInstructionsSection` picks the folder-free variant; no worker path appears.** |

### Trace 3 — Session without worker disk-read tools (`load_skill`)

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Session runs with `excludedTools: ["builtin:*"]` or `workflowToolLimit: ["load_skill", "read_facts"]`. | `sessionCanReadWorkerDisk` returns `false`. |
| 2 | Session calls `load_skill({ name: "deploy-check" })`. | `formatLoadSkillResult` receives `includeSkillDir: false` and omits the `(Skill folder: ...)` footer. |
| 3 | Session calls `load_skill({ name: "cap1...." })`. | `CapabilityCatalog.load` omits `dir` and the skill folder `notice` from the JSON response. |

### Trace 4 — User-scope skill isolation

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | Alice publishes a user-scope package with skill `alice-ops` and `references/guide.md`. | Worker marks the source `scope: "user"` with owner Alice. |
| 2 | Bob's session calls `load_skill({ name: "alice-ops" })` or `capabilityServices.load` with a forged `cap1.` ref. | `_skillCatalogForSession` excludes Alice's source; `resolveCapabilitySource` rejects Bob with unavailable/inaccessible. |

Bob receives neither the skill body nor its folder path.

## What the fix does not cover

| Case | Behavior | Example |
|---|---|---|
| Optional `file` argument on `load_skill` | Left out intentionally. Sessions without disk tools do not get a new file-read surface. | A session with `workflowToolLimit: ["load_skill"]` receives `SKILL.md` text only and cannot pass `file: "references/guide.md"`. |
| Metadata-only skill folders (`SKILL.md` and optional `tools.json`) | No supporting files exist in the folder, so no folder line or `dir` field is returned. | `workflow-authoring` ships only `SKILL.md` (20,387 bytes) and stays inline under the 20 KiB tool-output limit. |
| Curated skills in the facts store | No folder exists on disk, so no folder line or `dir` field is returned. | Loading `cap1.` for `skills/shared-lesson` returns `{ ref, source: "curated", revision, skill }` with no `dir`. |
| Heterogeneous worker cache directories | Workers configured with different `cacheDir` or `pluginDirs` paths emit their own local paths in preloaded prompts. | Keep `SESSION_STATE_DIR`, `agentPackages.cacheDir`, and `pluginDirs` uniform across workers in a fleet so preloaded prompts stay identical. |
| Sessions with custom non-native disk tools | `sessionCanReadWorkerDisk` inspects only built-in Copilot disk/shell tool names. | A session that disables all built-in tools but adds a custom worker tool receives no folder line. |

The optional `file` argument offered as an alternative in issue `#569` item 3 is omitted for two reasons. First, existing unit test `workspace-loads.test.mjs` asserts that `load_skill` exposes only `["name"]` (or `["name", "path", "unload"]` with workspace tools). Second, omitting the folder line avoids opening an indirect file-reading channel in sessions whose policy explicitly removed disk-reading tools.

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Add an optional `file` parameter to `load_skill` | Changes the `load_skill` tool schema, conflicts with existing declaration tests, and bypasses disk-tool exclusions. |
| Include `dir` in `search_capabilities` or the system prompt index | Leaks worker filesystem paths before load and freezes stale paths into long-lived prompts across worker moves. |
| Always emit `(Skill folder: ...)` regardless of session tool policy | Gives restricted sessions an unusable local path, violating item 3 of issue `#569`. |
| Mutate `resolveWorkspaceLoads().skillCatalog` entries to add `dir` | Breaks existing `assert.deepEqual` assertions in `workspace-loads.test.mjs`; mapping `source.skillFolders` in `SessionManager` keeps the contract intact. |

## Compatibility and risks

| Area | Guarantee and mitigation |
|---|---|
| Tool schema | `LOAD_SKILL_TOOL_SPEC` and `LOAD_SKILL_WITH_PATH_TOOL_SPEC` keep identical parameter keys and `required` lists. The description avoids the word `path`. |
| Additive result shape | `load_skill({ name })` keeps `[SKILL: <name>]` and body unchanged, appending one parenthetical note when readable. `CapabilityCatalog.load` adds optional `dir` and `notice` only for readable disk-backed skills. |
| Public SDK exports | `composeDeclaredSkillsPrompt` defaults `includeSkillDir` to `false`, preserving existing output for external callers. `loadSkillsSync` sorts subdirectories by folder name for cross-worker determinism. |
| Staleness | Both the folder footer and the `load_skill` description tell sessions not to store the folder. Warm Base V2 turns refresh the catalog on every turn. |
| Static revision stability | Static source revisions exclude `dir` from `capabilityHash`, so directory moves never change revisions. A multi-skill static source whose prior disk order differed from name order can compute one deterministic revision change at upgrade. |
| Tenant isolation | `dir` never appears in `search_capabilities` or prompt indexes. Disk-restricted Base V2 sessions never fall back to V1 preloaded prompt compositions. |

## What this adds

| Kind | Addition | Notes |
|---|---|---|
| Export (`skills.ts`) | `WORKER_DISK_READ_TOOLS` | Constant list of native Copilot disk/shell read tool names. |
| Export (`skills.ts`) | `SKILL_FOLDER_CAPABILITY_NOTICE` | Staleness and relative-path notice for `cap1.` skill loads. |
| Export (`skills.ts`) | `skillDirHasSupportingFiles(dir)` | Returns true when a skill folder holds files or subdirectories besides `SKILL.md` and `tools.json`. |
| Export (`skills.ts`) | `formatSkillFolderNote(dir)` | Formats the parenthetical `(Skill folder: ...)` footer. |
| Export (`skills.ts`) | `formatLoadSkillResult(skill, options?)` | Formats `load_skill` text with optional folder footer. |
| Export (`skills.ts`) | `sessionCanReadWorkerDisk(config?)` | Checks whether a session retains any native disk-read tool. |
| Behavior (`skills.ts`) | Deterministic sort in `loadSkillsSync` | Sorts skill subdirectories by folder name for cross-worker determinism. |
| Field (`Skill`) | `hasSupportingFiles?: boolean` | Populated by `loadSkillsSync`; omits folder notes when only `SKILL.md` (and optional `tools.json`) are present. |
| Field (`CapabilityArtifact`) | `dir?: string` | Absolute skill directory path for skills with supporting files (excluded from static revision hashes). |
| Field (`ManagedSessionConfig`) | `canReadWorkerDisk?: boolean` | Runtime-only flag computed per turn in `SessionManager.getOrCreate`. |
| Fields (`AgentCopyEntry`) | `promptWithoutSkillDirs?`, `baseV2PromptWithoutSkillDirs?` | Preloaded-skill prompt variants without folder lines for disk-restricted sessions. |
| Parameter (`composeDeclaredSkillsPrompt`) | `options?: { includeSkillDir?: boolean }` | Optional fourth parameter (defaults to `false`; worker passes `true` for preloaded prompts). |
| Parameter (`CapabilityCatalog.load`) | `options?: { includeSkillDir?: boolean }` | Optional fifth parameter (defaults to `true`). |
| Output field (`CapabilityCatalog.load`) | `dir`, `notice` (for disk-backed skills) | Present when `kind === "skill"`, `artifact.dir` is set, and `includeSkillDir !== false`. |
| Output footer (`load_skill`, preloaded skills) | `(Skill folder: <dir>. ...)` | Appended on `name` loads and `[PRELOADED SKILL: ...]` blocks when `skill.dir` is set and the session can read disk. |
| Events / DB columns / flags | None | No SQL migration, event type, or feature flag added. |

## Rules relaxed for this change

None.

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `Skill.dir`, `loadSkillsSync`, `composeDeclaredSkillsPrompt` | `microsoft/PilotSwarm` | `packages/sdk/src/skills.ts:39-40,144-207` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| `load_skill` tool spec and `name`/`path`/`cap1.` handler | `microsoft/PilotSwarm` | `packages/sdk/src/managed-session.ts:379-413,3112-3144` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| `CapabilityArtifact` and `CapabilityCatalog.load` | `microsoft/PilotSwarm` | `packages/sdk/src/capability-catalog.ts:6-12,315-336` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| Worker skill loading and `_applyDeclaredAgentSkills` | `microsoft/PilotSwarm` | `packages/sdk/src/worker.ts:2123-2131,2460-2550,2655-2704` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| Session skill catalog, `capabilityServices.load`, `_buildLastInstructionsSection` | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:4057,4514-4517,4653-4654,6955-6980,7321-7361` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| Deterministic package cache layout | `microsoft/PilotSwarm` | `packages/sdk/src/agent-package-installer.ts:64-70` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| Existing `load_skill` schema and description assertions | `microsoft/PilotSwarm` | `packages/sdk/test/unit/workspace-loads.test.mjs:231,250-266` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| Package skill staging preserves nested files | `microsoft/PilotSwarm` | `packages/sdk/src/agent-package-format.ts:294-354,812-815` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
| Package authoring docs for skills | `microsoft/PilotSwarm` | `docs/building-agent-packages.md:208-231` | `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` |
