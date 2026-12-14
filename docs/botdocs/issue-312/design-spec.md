# Issue 312: Harden Agent Package Staging Against Symlink Escapes

**Status:** Implemented design for `microsoft/PilotSwarm` issue 312.  
**Base commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`).

Manifest-mode staging currently checks listed paths only lexically and copies them with `fs.cpSync`.
If a parent directory is a symlink pointing outside the package, staging follows the link and copies external files into the archive.
This design blocks all symlinks along listed paths and inside recursively copied directories before any bytes enter staging.

## Glossary

| Term | Meaning |
|---|---|
| **Package root** | The directory passed to `stageAgentPackageDir`, containing `plugin.json`. |
| **Real root** | The canonical filesystem path returned by `fs.realpathSync` for the package root. |
| **Manifest layout** | A `plugin.json` that declares layout fields (`agents`, `skills`, `mcpConfig`, `mcpServers`, `tools`, `include`, `workflows`). |
| **Convention mode** | A package with no layout fields in `plugin.json`. It validates and packs directly from the package root without staging. |
| **Staging directory** | A temporary directory created by `stageAgentPackageDir` holding canonical copies of declared files before validation and packing. |

## Problem and Current Behavior

In convention mode, `walkPackageDir` inspects every entry with `fs.lstatSync` and rejects any symlink before packing.
In manifest mode, `stageAgentPackageDir` copies declared entries into a temporary staging directory first.
Validation then runs `walkPackageDir` on the staged directory rather than the source directory.

Because `place` uses only a lexical `path.resolve` prefix check, a symlinked parent directory passes validation.
`fs.cpSync` then resolves that parent symlink and writes the outside file into staging as a regular file.
The later symlink walk sees only regular files, so the external file is packed and uploaded.

For leaf symlinks and symlinks inside copied directories, `fs.cpSync` defaults to `dereference: false`.
Those links land in staging as symlinks, so `stageAgentPackageDir` succeeds before `walkPackageDir` later rejects them with code `symlink`.
Acceptance criterion 2 requires staging to reject them upfront with `invalid_layout_path` before anything reaches staging.

| Scenario | Current behavior | Target behavior |
|---|---|---|
| `docs -> /outside`, `include: ["docs/secret.txt"]` | Follows parent symlink, copies `/outside/secret.txt` as a regular file, and packs it. | Rejects with `invalid_layout_path` before copying. |
| `include: ["docs"]`, `docs/sub -> /outside` | Stages `docs/sub` as a symlink; `walkPackageDir` later fails with `symlink`. | Rejects with `invalid_layout_path` before copying. |
| `include: ["docs/link.txt"]` (leaf symlink or dangling link) | Stages leaf link (later `symlink`) or reports `layout_file_missing` for dangling parent. | Rejects with `invalid_layout_path` without following the link. |
| `plugin.json -> /outside/plugin.json` | Reads external manifest and writes a regular staged `plugin.json`. | Rejects with `symlink` before reading the target. |
| `CHANGELOG.md -> /outside/secret` (auto-staged) | Stages symlink (later `symlink`), or silently omits dangling `CHANGELOG.md`. | Rejects with `invalid_layout_path` before copying. |
| Ordinary in-tree manifest layout | Stages, validates, and packs canonically. | Unchanged; produces byte-identical archives. |

<svg viewBox="0 0 820 270" width="100%" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Staging symlink check flow">
  <rect width="820" height="270" rx="10" fill="#0d1117" stroke="#30363d"/>
  <text x="24" y="32" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="14" font-weight="bold">Manifest Staging Boundary (Before vs After)</text>
  <rect x="24" y="52" width="370" height="196" rx="8" fill="#161b22" stroke="#f85149"/>
  <text x="40" y="76" fill="#f85149" font-family="ui-monospace, monospace" font-size="13" font-weight="bold">Before (Vulnerable)</text>
  <text x="40" y="104" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">1. plugin.json lists include: ["docs/secret.txt"]</text>
  <text x="40" y="128" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">2. path.resolve(root, rel) passes lexical check</text>
  <text x="40" y="152" fill="#ffa657" font-family="ui-monospace, monospace" font-size="12">3. fs.cpSync follows docs -&gt; /outside/dir</text>
  <text x="40" y="176" fill="#f85149" font-family="ui-monospace, monospace" font-size="12">4. Outside bytes land as regular file in staging</text>
  <text x="40" y="200" fill="#8b949e" font-family="ui-monospace, monospace" font-size="12">5. walkPackageDir sees no symlinks -&gt; packed</text>
  <rect x="426" y="52" width="370" height="196" rx="8" fill="#161b22" stroke="#56d364"/>
  <text x="442" y="76" fill="#56d364" font-family="ui-monospace, monospace" font-size="13" font-weight="bold">After (Hardened)</text>
  <text x="442" y="104" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="12">1. lstatSync plugin.json; reject if symlink</text>
  <text x="442" y="128" fill="#79c0ff" font-family="ui-monospace, monospace" font-size="12">2. lstatSync each segment root -&gt; source</text>
  <text x="442" y="152" fill="#79c0ff" font-family="ui-monospace, monospace" font-size="12">3. realpathSync(source) must stay inside realRoot</text>
  <text x="442" y="176" fill="#79c0ff" font-family="ui-monospace, monospace" font-size="12">4. Pre-walk directories with lstatSync + realpath</text>
  <text x="442" y="200" fill="#56d364" font-family="ui-monospace, monospace" font-size="12">5. Copy files with O_NOFOLLOW; abort on any link</text>
</svg>

## Chosen Design

All staging security checks live in `stageAgentPackageDir` and its private helpers in `packages/sdk/src/agent-package-format.ts`.
Every publish, validation, and CLI upload path already routes through `stageAgentPackageDir`, so hardening this single boundary covers all callers.

1. **Reject NUL bytes in layout paths.**
   `normalizeLayoutPath` rejects strings containing `\0` with `invalid_layout_path` before any filesystem call runs.
2. **Guard `plugin.json` before reading it.**
   Before calling `fs.readFileSync`, `stageAgentPackageDir` calls `fs.lstatSync` on `plugin.json`.
   If `plugin.json` is a symlink, staging records issue `symlink` and returns without opening the target.
3. **Compute `realRoot` once.**
   After confirming manifest mode, staging computes `resolvedRoot = path.resolve(rootDir)` and `realRoot = fs.realpathSync(resolvedRoot)`.
   Computing `realRoot` allows legitimate packages inside symlinked parent directories on the host, such as `/var -> /private/var`.
4. **Walk every segment of each declared path with `fs.lstatSync`.**
   `place` splits `sourceRel` on `/` and inspects each prefix from `resolvedRoot` down to the target.
   If any segment is a symlink, `place` records `invalid_layout_path` and stops immediately.
   Walking segments before checking existence prevents an existence oracle against paths outside the package.
   If a segment fails with `ENOENT` or `ENOTDIR`, `place` records `layout_file_missing` as before.
5. **Enforce `fs.realpathSync` containment.**
   After all segments pass `lstatSync`, `place` resolves `fs.realpathSync(source)` and requires `isPathInsideRoot(realRoot, realSource)`.
   `isPathInsideRoot` uses `path.relative` and rejects empty paths, `..`, `../`, and absolute paths.
   This avoids prefix-collision bugs and handles root paths cleanly.
6. **Pre-validate directory subtrees before writing to staging.**
   When `source` is a directory, `collectSafeSubtree` recursively walks sorted directory entries with `fs.lstatSync`.
   If any descendant is a symlink, escapes `realRoot`, or is neither a file nor directory, staging records `invalid_layout_path`.
   The walk never descends into symlinks and copies nothing when any descendant fails.
7. **Replace `fs.cpSync` with `copyRegularFileNoFollow`.**
   Regular files are opened with `O_RDONLY | O_NOFOLLOW` when supported, verified with `fs.fstatSync(fd).isFile()`, and copied in chunks.
   Directories are created with `fs.mkdirSync(..., { recursive: true })` so empty subdirectories are preserved.
   If `ELOOP` occurs during copy due to a concurrent swap, `place` records `invalid_layout_path` and aborts staging.
8. **Detect auto-staged `CHANGELOG.md` with `fs.lstatSync`.**
   Auto-inclusion checks `lstatSync` rather than `existsSync` so even a dangling `CHANGELOG.md` symlink routes through `place` and fails loudly.

### Error Contract

| Condition | Issue code | Staged output |
|---|---|---|
| Symlinked parent directory in a layout entry | `invalid_layout_path` | None; temp dir cleaned up |
| Symlinked leaf file or directory in a layout entry | `invalid_layout_path` | None; temp dir cleaned up |
| Symlinked file or subdirectory inside a copied directory | `invalid_layout_path` | None; temp dir cleaned up |
| `realpathSync` resolves outside `realRoot` | `invalid_layout_path` | None; temp dir cleaned up |
| Non-file, non-directory special entry (FIFO, socket, device) | `invalid_layout_path` | None; temp dir cleaned up |
| Symlinked `CHANGELOG.md` (listed or auto-included) | `invalid_layout_path` | None; temp dir cleaned up |
| Symlinked `plugin.json` | `symlink` | None; target never read |
| Missing non-symlink file or directory | `layout_file_missing` | None; temp dir cleaned up |

## Rejected Alternatives

| Alternative | Why rejected |
|---|---|
| Run `fs.cpSync` with `verbatimSymlinks: true` and rely on later `walkPackageDir` | Still follows symlinked parent directories of listed paths and creates files in staging before rejection. |
| Check only `fs.realpathSync(source)` against `realRoot` | Allows in-tree symlinks to be dereferenced into regular files and creates an existence oracle on dangling external symlinks. |
| Reject every symlink anywhere in `rootDir` during manifest mode | Breaks valid manifest packages located in repositories that contain unrelated sibling symlinks, such as `node_modules/.bin/*`. |
| Add a flag allowing symlinks during staging | Unrequested knob and contradicts the canonical archive contract, which forbids symlinks completely. |

## Compatibility and Risks

- **API compatibility:** Zero changes to exported function signatures, return types, CLI flags, Web API routes, or error codes for valid packages.
- **Canonical archive stability:** Ordinary in-tree manifest packages produce byte-identical tarballs and SHA-256 hashes because `packAgentPackage` normalizes modes and timestamps.
- **Unlisted files:** Manifest mode continues to ignore unlisted files and unlisted sibling symlinks outside declared paths.
- **Symlinked workspace roots:** Packages under symlinked temp or workspace roots continue to work because segment checks begin inside `rootDir` and compare against `realRoot`.
- **Existing tests:** No existing test files or assertions require edits.
- **Residual risk:** A concurrent local process could swap a directory component between `lstatSync` and `openSync` on platforms without directory-fd traversal (`openat`). `O_NOFOLLOW` closes leaf races on POSIX; full `openat` directory-handle traversal is not exposed in Node.js `fs`.

## Source References

| Component | Repository path and lines (at `f7e250c36`) | Role |
|---|---|---|
| Path normalization | `packages/sdk/src/agent-package-format.ts:431-443` | Rejects empty strings, `..`, `.`, and absolute paths. |
| Manifest staging | `packages/sdk/src/agent-package-format.ts:522-615` | Copies declared entries with lexical check and `fs.cpSync`. |
| Auto-staged changelog | `packages/sdk/src/agent-package-format.ts:602-607` | Stages `CHANGELOG.md` when present on disk. |
| Package validation | `packages/sdk/src/agent-package-format.ts:762-840` | Stages manifest packages, then walks staged files for symlinks. |
| Directory walker | `packages/sdk/src/agent-package-format.ts:304-330` | Rejects symlinks during convention validation and packing. |
| Publish preparation | `packages/sdk/src/agent-package-service.ts:111-147` | Calls `stageAgentPackageDir`, validates, and packs. |
| CLI upload payload | `packages/app/cli/src/agents-cli.js:170-178` | Stages, validates, and collects upload files. |
