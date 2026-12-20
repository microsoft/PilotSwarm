# Issue 569 — Implementation Specification

- **Status:** Proposed
- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` (`origin/main`)

## Overview

Implement skill-folder reporting across six files in small, ordered steps. Each step preserves existing tool schemas, test contracts, and tenant isolation.

## File Ownership

| Step | File | Functions / Symbols Changed |
|---|---|---|
| 1 | `packages/sdk/src/skills.ts` | Sort `loadSkillsSync` entries and set `hasSupportingFiles`; add `skillDirHasSupportingFiles`, `WORKER_DISK_READ_TOOLS`, `SKILL_FOLDER_CAPABILITY_NOTICE`, `formatSkillFolderNote`, `formatLoadSkillResult`, `sessionCanReadWorkerDisk`; update `composeDeclaredSkillsPrompt`. |
| 2 | `packages/sdk/src/types.ts` | Add runtime-only `canReadWorkerDisk?: boolean` on `ManagedSessionConfig`. |
| 3 | `packages/sdk/src/capability-catalog.ts` | Add `dir?: string` on `CapabilityArtifact`; update `CapabilityCatalog.load` to return `dir` and `notice` for disk-backed skills when `includeSkillDir !== false`. |
| 4 | `packages/sdk/src/worker.ts` | Attach `dir: skill.dir` on skill `CapabilityArtifact` entries; compose folder-free preloaded prompt variants in `_applyDeclaredAgentSkills` and expose them in `_finalizeAgentPromptLookup`. |
| 5 | `packages/sdk/src/session-manager.ts` | Add `promptWithoutSkillDirs?`/`baseV2PromptWithoutSkillDirs?` to `AgentCopyEntry`; compute `canReadWorkerDisk`; wire `capabilityCatalog.load`, `_skillCatalogForSession`, `loadedSkillCatalog`, and `_buildLastInstructionsSection`. |
| 6 | `packages/sdk/src/managed-session.ts` | Update `LOAD_SKILL_TOOL_SPEC.description`, widen `skillCatalog` and `loadedSkillCatalog` types to include `dir?: string`, update `load_skill` handler (`name` and `cap1.` branches), and sync `canReadWorkerDisk` in `updateConfig`. |
| 7 | `docs/building-agent-packages.md` | Document supporting files inside `skills/<name>/`, `load_skill` and preloaded prompt folder lines, multi-worker path uniformity, staleness refresh, and disk-restricted sessions in section 4. |

## Ordered Steps

### Step 1 — Formatting and disk-access helpers (`skills.ts`)

1. Export `WORKER_DISK_READ_TOOLS` as `["view", "bash", "powershell", "grep", "rg", "glob", "str_replace_editor"] as const`.
2. Export `SKILL_FOLDER_CAPABILITY_NOTICE` with the exact staleness guidance for `cap1.` JSON responses.
3. Export `formatSkillFolderNote(dir: string): string` returning:

```text
(Skill folder: <dir>. Relative paths in this skill start there. The folder can change when the package is updated or the session moves to another worker. Call load_skill again for the current path; do not store it.)
```

4. Export `skillDirHasSupportingFiles(skillDir: string): boolean` returning `true` when `skillDir` contains any entry other than `SKILL.md` and `tools.json`.
5. Export `formatLoadSkillResult(skill, options?)`:
   - Build `[SKILL: ${skill.name}]\n${skill.description ? `${skill.description}\n\n` : ""}${skill.prompt}`.
   - If `options?.includeSkillDir !== false`, `skill.hasSupportingFiles !== false`, and `skill.dir` is a non-empty string, append `\n\n${formatSkillFolderNote(skill.dir)}`.
   - Otherwise return the base string unchanged.
6. Export `sessionCanReadWorkerDisk(config?)`:
   - Read `excludedTools` and `allowlist` (`availableTools` when defined, else `workflowToolLimit`).
   - Treat a tool as excluded if `excludedTools` contains `*`, `builtin:*`, `<tool>`, or `builtin:<tool>`.
   - Treat a tool as allowed if `allowlist` is not an array, or contains `*`, `builtin:*`, `<tool>`, or `builtin:<tool>`.
   - Return `true` iff at least one entry in `WORKER_DISK_READ_TOOLS` is allowed and not excluded.
7. In `loadSkillsSync`, sort `entries` deterministically by `entry.name` using code-unit comparison and set `hasSupportingFiles: skillDirHasSupportingFiles(skillDir)` on each loaded `Skill`.
8. Update `composeDeclaredSkillsPrompt(agentPrompt, declaredSkillNames, skills, options?)`:
   - Accept optional `options?: { includeSkillDir?: boolean }` (defaults to `false` so existing SDK callers keep identical output).
   - When `includeSkillDir` is `true`, `skill.hasSupportingFiles !== false`, and `skill.dir` is a non-empty string, normalize `dir = path.resolve(skill.dir)` and append `\n\n${formatSkillFolderNote(dir)}` after `skill.prompt` inside `[PRELOADED SKILL: ${name}]`.
   - Otherwise emit `[PRELOADED SKILL: ${name}]\n${skill.prompt}` unchanged.

### Step 2 — Runtime config field (`types.ts`)

1. Add `canReadWorkerDisk?: boolean;` to `ManagedSessionConfig` as a runtime-only field.

### Step 3 — Capability artifact and `cap1.` load (`capability-catalog.ts`)

1. Import `SKILL_FOLDER_CAPABILITY_NOTICE` from `./skills.js`.
2. Add `dir?: string;` to `CapabilityArtifact`.
3. Confirm `ownedAndStaticCapabilityInventory` and `CapabilityCatalog.search` do not include `dir`.
4. Extend `CapabilityCatalog.load` with optional fifth parameter `options?: { includeSkillDir?: boolean }`:
   - Leave curated skill loads (`parsed.s.startsWith("curated:")`) unchanged.
   - Destructure `{ dir, ...artifactWithoutDir } = a`.
   - If `kind === "skill"`, `options?.includeSkillDir !== false`, and `dir` is a non-empty string, include `dir` and `notice: SKILL_FOLDER_CAPABILITY_NOTICE` in the returned object.
   - Keep the existing `kind === "agent"` notice unchanged.

### Step 4 — Preserve `skill.dir` and preloaded prompt variants (`worker.ts`)

1. In `_loadPluginDir`, `_loadSdkSkillDir`, and `_loadPlugins` Tier 5 (`this.config.skillDirectories`), add `...(skill.dir && skill.hasSupportingFiles !== false ? { dir: skill.dir } : {})` when pushing each skill artifact.
2. Compute static capability source revisions via a helper that strips `dir` before calling `capabilityHash`, keeping revisions content-only and unchanged across directory moves.
3. In `_applyDeclaredAgentSkills`, call `composeDeclaredSkillsPrompt(..., { includeSkillDir: true })` for `baseV2Prompt` and `prompt`, and default (`includeSkillDir: false`) for `baseV2PromptWithoutSkillDirs` and `promptWithoutSkillDirs`.
4. In `_finalizeAgentPromptLookup`, include `promptWithoutSkillDirs` and `baseV2PromptWithoutSkillDirs` on `AgentCopyEntry` whenever they differ from `prompt` / `baseV2Prompt`.

### Step 5 — Session manager wiring (`session-manager.ts`)

1. Import `sessionCanReadWorkerDisk` from `./skills.js`.
2. Add optional `promptWithoutSkillDirs?: string` and `baseV2PromptWithoutSkillDirs?: string` on `AgentCopyEntry`.
3. Add `"canReadWorkerDisk"` to the per-turn reset list in `getOrCreate`.
4. Compute `canReadWorkerDisk` in `getOrCreate` from `config.excludedTools` / `options?.workflowTools?.excludedTools` and `options?.workflowTools?.tools` / `workflowAgentToolAllowlist(config)`. Assign `config.canReadWorkerDisk = canReadWorkerDisk`.
5. In `config.capabilityServices.load`, pass `{ includeSkillDir: canReadWorkerDisk }` to `capabilityCatalog.load`.
6. Build `loadedSkillCatalog` from `resolvedLoads.skillCatalog` and `resolvedLoads.source?.skillFolders` without mutating `resolvedLoads.skillCatalog`, and pass it to `setLoadedSkillCatalog` on both warm and cold paths.
7. In `_skillCatalogForSession` (Base V2 branch), copy `...(artifact.dir ? { dir: artifact.dir } : {})` onto each catalog entry.
8. In `_buildLastInstructionsSection`, when `baseAgentPolicy?.version === "v2"` and `baseV2Prompt` exists, select `baseV2Prompt` (when readable) or `baseV2PromptWithoutSkillDirs ?? baseV2Prompt` (when restricted), never falling back to V1 `promptWithoutSkillDirs`.

### Step 6 — `load_skill` tool spec and handler (`managed-session.ts`)

1. Import `formatLoadSkillResult`, `sessionCanReadWorkerDisk`, and `SKILL_FOLDER_CAPABILITY_NOTICE` from `./skills.js`.
2. Update `LOAD_SKILL_TOOL_SPEC.description` so the repeat-call sentence reads:
   `"The body is returned once as this tool's result — do not call it again for the same skill in one session, except to get the current skill folder after a package update or worker move."`
   Verify the description does not contain the substring `path`.
3. Widen `skillCatalog`, `setSkillCatalog`, `loadedSkillCatalog`, and `setLoadedSkillCatalog` element types to include `dir?: string`.
4. In the `load_skill` handler:
   - Compute `includeSkillDir = this.config.canReadWorkerDisk ?? sessionCanReadWorkerDisk(this.config)`.
   - In the `cap1.` branch, if `!includeSkillDir` and the loaded result is a plain object, omit `dir` and strip `notice` when it equals `SKILL_FOLDER_CAPABILITY_NOTICE`.
   - In the `name` branch, return `formatLoadSkillResult(skill, { includeSkillDir })`.
5. In `updateConfig`, sync `canReadWorkerDisk` when provided (leave `excludedTools` and `workflowToolLimit` unchanged).

### Step 7 — Package authoring documentation (`docs/building-agent-packages.md`)

1. Update section 4 (`## 4. Skills — skills/<name>/SKILL.md`) to state:
   - A skill folder may hold supporting files alongside `SKILL.md` (reference guides, scripts, templates).
   - Both convention mode and manifest mode pack every regular file and subdirectory inside the skill folder (no symlinks).
   - `load_skill` returns the current absolute skill folder for sessions with worker disk access. Name loads append `(Skill folder: ...)`, and `cap1.` JSON loads include `dir`.
   - When an agent declares a skill in `skills:`, the `[PRELOADED SKILL: <name>]` block includes the same `(Skill folder: ...)` line for sessions with worker disk access. Every worker should use the same package cache and plugin paths so the composed prompt stays identical across workers.
   - Relative paths in `SKILL.md` start at that folder.
   - Sessions must call `load_skill` again for the current folder after a package update or worker move instead of storing the path.
   - Sessions without worker disk-read tools do not receive the folder path.
