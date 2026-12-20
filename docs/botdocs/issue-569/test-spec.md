# Issue 569 — Test Specification

- **Status:** Proposed
- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `ca8b5fd5aabbf51371b35c304e1d660cbc17d2fe` (`origin/main`)

## Test Strategy

Every new regression test must fail before the fix (RED) and pass after the fix (GREEN). No existing test file is edited.

## New Regression Tests

### 1. Unit tests — `packages/sdk/test/unit/load-skill-folder.test.mjs`

| Case | What it verifies | Expected RED failure before fix |
|---|---|---|
| U1 | `LOAD_SKILL_TOOL_SPEC.description` states the repeat-call exception for refreshing the skill folder and does not match `/path/`. | Description lacks the exception clause. |
| U2 | `formatLoadSkillResult` appends the exact `(Skill folder: <dir>. ...)` note when `dir` is set and `includeSkillDir` is true; omits it when `dir` is missing or `includeSkillDir` is false. | Helper does not exist. |
| U3 | `sessionCanReadWorkerDisk` returns `true` for default sessions and `workflowToolLimit: ["load_skill", "view"]`, and `false` for `excludedTools: ["builtin:*"]`, `excludedTools: ["*"]`, all disk tools excluded (bare or `builtin:`), `workflowToolLimit: ["load_skill", "read_facts"]`, `workflowToolLimit: []`, and `workflowToolLimit: ["view"]` + `excludedTools: ["builtin:view"]`. | Helper does not exist. |
| U4 | Worker deployment plugin dir and inline `skillDirectories` populate `CapabilityArtifact.dir`; Base V2 `_skillCatalogForSession` returns `dir`; `CapabilityCatalog.load` returns `dir` and `notice`; `CapabilityCatalog.search` and `ownedAndStaticCapabilityInventory` do not expose `dir`. | `artifact.dir` and `catalog[i].dir` are `undefined`. |
| U5 | `CapabilityCatalog.load(..., { includeSkillDir: false })` strips `dir` and `notice`; curated skills and agents remain unaffected. | `load` ignores `includeSkillDir` and returns no `dir`/`notice`. |
| U6 | User-scope package skill: owner gets `dir` via Base V1 `_skillCatalogForSession`, Base V2 `_skillCatalogForSession`, and `CapabilityCatalog.load`; another user, system session, and ownerless session get neither the skill nor its `dir` and are rejected on `cap1.` load. | Base V2 catalog entry and `CapabilityCatalog.load` omit `dir`. |
| U7 | Deployment skill directory: invoking the `load_skill` tool handler by name returns `(Skill folder: <dir>. ...)` and reading `path.join(folder, "references/guide.md")` returns the file content; with disk tools excluded, the footer is omitted. | Handler output lacks `(Skill folder: ...)`. |
| U8 | `composeDeclaredSkillsPrompt` defaults to no folder line and appends `(Skill folder: <resolved dir>. ...)` when `includeSkillDir: true`. `loadSkillsSync` returns deterministic sorted order including duplicate frontmatter names. Two workers produce byte-identical prompts. | Composed prompt lacks `(Skill folder: ...)` when opted in. |
| U9 | `SessionManager._buildLastInstructionsSection` includes the preloaded skill folder line for normal sessions and omits it when `canReadWorkerDisk` is false. Restricted Base V2 sessions never fall back to a foreign V1 skill. | Rendered prompt lacks `(Skill folder: ...)` or leaks foreign V1 skill into restricted V2. |
| U10 | Static capability source revisions exclude `dir`, staying identical when the same plugin or inline skill directory sits at two different absolute paths. | Revisions differ between the two directory paths. |
| U11 | `SKILL.md`-only folders (including bundled `workflow-authoring`) set `hasSupportingFiles: false` and omit the folder footer and `cap1.` `dir`. Bundled 20 KiB skills stay under Copilot CLI's inline cap. | `workflow-authoring` exceeds 20,480 bytes or emits a folder note with no supporting files. |

### 2. Local integration test — `packages/sdk/test/local/load-skill-folder.test.js`

Uses real local PostgreSQL 16, `publishAgentPackageDir`, `FilesystemArtifactStore`, and `PilotSwarmWorker` with a real package cache directory.

| Case | What it verifies | Expected RED failure before fix |
|---|---|---|
| I1 | Publish a shared package with `skills/ops-guide/SKILL.md` and `skills/ops-guide/references/guide.md` in convention and manifest modes. Install on a worker, call `load_skill({ name: "ops-guide" })`, and read `references/guide.md` via the returned folder. Also verify `cap1.` load returns the same `dir` and `notice`. | `load_skill` returns no `(Skill folder: ...)` line and `cap1.` load has no `dir`. |
| I2 | Load a skill with `references/guide.md` from a deployment skill directory (`pluginDirs` and inline `skillDirectories`), invoke `load_skill({ name })`, and read `references/guide.md` through the returned folder. | `load_skill` returns no `(Skill folder: ...)` line. |
| I3 | Publish a user-scope package owned by Alice with `skills/alice-guide/SKILL.md` and `skills/alice-guide/references/secret.md`. Alice's session gets the folder and reads `references/secret.md`. Bob's session calling `load_skill({ name: "alice-guide" })` gets a miss error with no path, and Bob's `cap1.` load is rejected. | Alice's Base V2 `load_skill` returns no `(Skill folder: ...)` line. |
| I4 | Session with `excludedTools: ["builtin:*"]` and session with `workflowToolLimit: ["load_skill", "read_facts"]` call `load_skill({ name: "ops-guide" })` and `cap1.` load: both return the `SKILL.md` body with no folder path and no folder notice. | Not applicable until I1–I3 exist; verified alongside I1–I3. |
| I5 | Package update from `1.0.0` to `1.1.0` changes the unpacked folder hash; after worker refresh, a warm session calling `load_skill({ name: "ops-guide" })` again gets the new folder path and reads the updated `references/guide.md`. | `load_skill` returns no `(Skill folder: ...)` line. |
| I6 | Package and deployment agents declaring `skills:` include `(Skill folder: ...)` in Base V2 prompts and match across workers. Restricted sessions omit the line and never fall back to a foreign publisher's shared skill. | Rendered preloaded prompt lacks `(Skill folder: ...)` or leaks foreign skill. |

## Targeted Test Commands

Run from the repository root on the Linux x86_64 builder environment with ambient `PG*` and `AZURE_*` variables unset:

```bash
# Build SDK
npm run build --workspace=pilotswarm-sdk

# New unit regression test
node --test packages/sdk/test/unit/load-skill-folder.test.mjs

# Existing unit tests covering touched code
node --test \
  packages/sdk/test/unit/skills-index.test.mjs \
  packages/sdk/test/unit/workspace-loads.test.mjs \
  packages/sdk/test/unit/workflow-skills-load-skill.test.mjs \
  packages/sdk/test/unit/capability-catalog-adversarial.test.mjs \
  packages/sdk/test/unit/capability-worker-registry-adversarial.test.mjs \
  packages/sdk/test/unit/skill-frontmatter-block-scalar.test.mjs

# New + existing local PostgreSQL 16 integration tests
./scripts/run-tests.sh \
  test/local/load-skill-folder.test.js \
  test/local/capability-published-package-e2e.test.js \
  test/local/base-agent-policy-adversarial.test.js

# Privacy / hygiene check
node scripts/check-repository-privacy.mjs
```
