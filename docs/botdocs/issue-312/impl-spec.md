# Issue 312: Implementation Plan

**Target commit base:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`).

This plan changes one product source file and adds two focused unit test files.
No existing test files are modified, and no schemas, APIs, or CLI flags change.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/src/agent-package-format.ts` | Modify | Harden `normalizeLayoutPath` and `stageAgentPackageDir` against symlink escapes. |
| `packages/sdk/test/unit/agent-package-staging-symlink.test.mjs` | Create | Regression and positive-control tests for SDK staging, validation, packing, and publish preparation. |
| `packages/app/cli/test/agents-cli-staging-symlink.test.mjs` | Create | Regression and positive-control tests for CLI `buildUploadPayload`. |

## Ordered Steps

### Step 1: Add failing regression tests (TDD Red)

1. Create `packages/sdk/test/unit/agent-package-staging-symlink.test.mjs` covering:
   - Manifest `include`, `agents`, `skills`, `mcpConfig`, `mcpServers`, `tools`, and `workflows` entries under symlinked parent directories pointing outside.
   - Direct symlinked files and directories (pointing outside, pointing inside, and dangling).
   - Recursively copied directories containing symlinked subdirectories or files (pointing outside, pointing inside, and dangling).
   - Auto-staged `CHANGELOG.md` symlinks and symlinked `plugin.json`.
   - End-to-end checks on `stageAgentPackageDir`, `validateAgentPackageDir`, and `prepareAgentPackageDir`.
   - Positive controls for in-tree manifest layouts, empty subdirectories, unlisted sibling symlinks, and symlinked `rootDir`.
2. Create `packages/app/cli/test/agents-cli-staging-symlink.test.mjs` covering `buildUploadPayload` with symlinked parent directories, recursive symlinked subdirectories, and valid manifest layouts.
3. Run both test files against unmodified `origin/main` and confirm every negative regression test fails for the expected reason.

### Step 2: Add path-containment and no-follow copy helpers

In `packages/sdk/src/agent-package-format.ts`, add three small private helpers near `stageAgentPackageDir`:

```ts
function isPathInsideRoot(rootDir: string, targetPath: string): boolean
function copyRegularFileNoFollow(srcAbs: string, destAbs: string): void
function collectSafeSubtree(
    dirAbs: string,
    dirRel: string,
    subPrefix: string,
    realRoot: string,
    field: string,
    sourceRel: string,
    issues: AgentPackageIssue[],
    entries: Array<{ srcAbs: string; subRel: string; isDir: boolean }>,
): boolean
```

- `isPathInsideRoot` checks `path.relative(rootDir, targetPath)` is non-empty, not `..`, does not start with `..` plus `path.sep`, and is not absolute.
- `copyRegularFileNoFollow` opens `srcAbs` with `O_RDONLY | O_NOFOLLOW` (when `O_NOFOLLOW` exists), verifies `fstatSync(fd).isFile()`, creates parent directories, and streams chunks into `destAbs`.
- `collectSafeSubtree` reads sorted directory names and inspects each entry with `lstatSync`.
- It rejects symlinks and non-regular, non-directory entries with `invalid_layout_path`.
- It verifies `realpathSync(childAbs)` stays inside `realRoot`, and recurses only into regular subdirectories.

### Step 3: Guard NUL bytes in `normalizeLayoutPath`

In `normalizeLayoutPath`:
- Reject any string containing `\0` with `invalid_layout_path` and `file: "plugin.json"`.

### Step 4: Harden `stageAgentPackageDir`

In `stageAgentPackageDir`:

1. Compute `resolvedRoot = path.resolve(rootDir)`.
2. Inspect `path.join(resolvedRoot, "plugin.json")` with `fs.lstatSync` before reading it.
   - If `lstatSync` throws, return `noop` so validation reports missing `plugin.json`.
   - If `isSymbolicLink()` is true, push `{ code: "symlink", message: "symlinks are not allowed in agent packages: plugin.json", file: "plugin.json" }` and return `{ ...noop, issues }`.
3. Parse `plugin.json` and call `parseAgentPackageLayout`. Return `noop` if convention mode or if layout parsing emitted issues.
4. Resolve `realRoot = fs.realpathSync(resolvedRoot)`. Also confirm `isPathInsideRoot(realRoot, fs.realpathSync(pluginJsonPath))`.
5. Update `place(sourceRel, destRel, opts)`:
   - Check lexical containment with `isPathInsideRoot(resolvedRoot, source)`.
   - Split `sourceRel` on `/` (filtering empty segments) and `lstatSync` each cumulative path from `resolvedRoot`.
   - On `ENOENT` or `ENOTDIR`, push `layout_file_missing` and return `false`.
   - On `isSymbolicLink()`, push `invalid_layout_path` naming the symlink segment and return `false`.
   - Resolve `realSource = fs.realpathSync(source)` and require `isPathInsideRoot(realRoot, realSource)`, else push `invalid_layout_path` and return `false`.
   - Run existing `opts.dir` directory/file checks and verify `leafStat.isDirectory() || leafStat.isFile()`.
   - Run existing `placed.has(destRel)` collision check.
   - If `isDir`, run `collectSafeSubtree` over the entire directory before creating anything in `stagingDir`. If any error occurs, return `false`.
   - Copy verified directories via `fs.mkdirSync` and files via `copyRegularFileNoFollow`. Catch `ELOOP` and report `invalid_layout_path`.
6. For auto-staged `CHANGELOG.md`, detect presence with `fs.lstatSync` instead of `fs.existsSync` so symlinked or dangling `CHANGELOG.md` entries route through `place` and fail with `invalid_layout_path`.

### Step 5: Build and run targeted verification (TDD Green)

1. Build `pilotswarm-sdk` (`npm run build --workspace=pilotswarm-sdk`).
2. Run typecheck (`npm run lint --workspace=pilotswarm-sdk`).
3. Run the new regression tests and existing package unit tests listed in `test-spec.md`.
4. Run `node scripts/check-repository-privacy.mjs`.

### Step 6: Commit and prepare review diff

1. Verify `git diff origin/main...HEAD` touches only the expected product, doc, and new test files.
2. Verify git author and committer match the bot identity.
3. Seal the diff artifact for review.
