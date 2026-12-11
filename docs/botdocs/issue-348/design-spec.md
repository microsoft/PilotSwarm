# Design Spec — Resolve Canonical Temp Directory in Workflow Script Runner

**Status:** Proposed  
**Issue:** microsoft/PilotSwarm#348  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)  
**Target Package:** `pilotswarm-sdk` (`packages/sdk/src/workflow/runner.ts`)

Workflow script states fail before running line one on macOS because `os.tmpdir()` traverses `/var`, a symlink to `/private/var`. At startup, Node resolves the script path with `fs.realpathSync`, which stats `/var` outside the `--allow-fs-read` sandbox and exits with `ERR_ACCESS_DENIED`. Resolving the created temp directory with `fs.realpathSync` before deriving child paths and permission flags removes every symlink component and preserves the narrow sandbox.

## Glossary

| Term | Meaning |
|---|---|
| **Script runner** | `runScriptNode()` in `packages/sdk/src/workflow/runner.ts`, which runs one Workflow `script` state in a child Node process. |
| **Work directory** | Ephemeral directory created per script run (`pilotswarm-script-XXXXXX`) under `os.tmpdir()`. |
| **Canonical path** | Filesystem path with every symbolic link and junction resolved via `fs.realpathSync`. |
| **Script sandbox** | Node `--permission` flags restricting child reads and writes to `--allow-fs-read=<workDir>` and `--allow-fs-write=<workDir>`. |

## Problem Statement

On macOS, `os.tmpdir()` returns `/var/folders/...`, where `/var` is a symbolic link to `/private/var`. Any POSIX host with a symlinked `TMPDIR` (or a Windows host with a junction in `TEMP`) produces the same path shape.

| Aspect | Before Fix | After Fix |
|---|---|---|
| `workDir` value | `/var/folders/.../pilotswarm-script-XXXXXX` | `/private/var/folders/.../pilotswarm-script-XXXXXX` |
| Node startup `toRealPath(scriptPath)` | Hits symlink `/var`, calls `binding.stat('/var')`, throws `ERR_ACCESS_DENIED` | Walks real directories only, never stats an external symlink |
| Script execution on macOS | Exits with code `1`, `resultSource: "exit"`, before user code starts | Starts normally and executes user code |
| Sandbox boundary | Unresolved symlink path | Canonical path of the single ephemeral folder only |

## Current Behavior and Root Cause

In `runScriptNode()`, the runner starts its loopback RPC server and creates a temp directory with `fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"))`. It does not canonicalize the returned path.

It then passes that unresolved `workDir` into five places:
1. `scriptPath` (`path.join(workDir, "script.mjs")`).
2. Child environment variables (`HOME`, `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP`).
3. Permission flags (`--allow-fs-read=${workDir}`, `--allow-fs-write=${workDir}`).
4. Child working directory (`cwd: workDir`).
5. Cleanup in `finally` (`fs.rmSync(workDir, ...)`).

When Node 24 starts a main module under `--permission`, `resolveMainPath` calls `Module._findPath`, which calls `toRealPath`, which calls `fs.realpathSync(scriptPath)`. Inside Node's `fs.realpathSync`, each path prefix is checked with `binding.lstat`. Non-symlink directories pass `lstat` and continue. When `lstat` finds a symlink (`S_IFLNK`, such as `/var`), Node invokes `binding.stat(base, false, undefined, true)` and `binding.readlink(base)`. Because `/var` lies outside `--allow-fs-read=<workDir>`, Node throws `ERR_ACCESS_DENIED` (`permission: 'FileSystemRead'`, `resource: '/var'`).

### Worked Example

Suppose `os.tmpdir()` returns `/tmp/repro/var/folders/ab`, where `/tmp/repro/var` links to `/tmp/repro/private/var`.

1. `fs.mkdtempSync` creates `/tmp/repro/var/folders/ab/pilotswarm-script-5lNzTh`.
2. Runner spawns `node --permission --allow-fs-read=/tmp/repro/var/folders/ab/pilotswarm-script-5lNzTh --allow-fs-write=... .../script.mjs`.
3. Node's `realpathSync` inspects `/tmp/repro/var`, detects `S_IFLNK`, and calls `binding.stat('/tmp/repro/var')`.
4. The permission model rejects that `stat` call with `ERR_ACCESS_DENIED` on `/tmp/repro/var`.
5. Even without that error, resolving the link would yield `/tmp/repro/private/var/.../script.mjs`, which still falls outside the granted `/tmp/repro/var/...` prefix.

```html
<svg viewBox="0 0 760 210" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Before and after path resolution flow">
  <rect x="0" y="0" width="760" height="210" rx="10" fill="#0d1117" stroke="#30363d"/>
  <text x="20" y="28" fill="#e6edf3" font-family="monospace" font-size="13" font-weight="bold">Before: unresolved symlink path fails at Node startup</text>
  <rect x="20" y="40" width="210" height="44" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="32" y="58" fill="#79c0ff" font-family="monospace" font-size="11">mkdtempSync(os.tmpdir())</text>
  <text x="32" y="74" fill="#e6edf3" font-family="monospace" font-size="10">/var/folders/.../script-X</text>
  <line x1="230" y1="62" x2="262" y2="62" stroke="#8b949e" stroke-width="1.5"/>
  <rect x="262" y="40" width="235" height="44" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="274" y="58" fill="#ffa657" font-family="monospace" font-size="11">node --permission startup</text>
  <text x="274" y="74" fill="#e6edf3" font-family="monospace" font-size="10">toRealPath -> stat('/var')</text>
  <line x1="497" y1="62" x2="529" y2="62" stroke="#f85149" stroke-width="1.5"/>
  <rect x="529" y="40" width="211" height="44" rx="6" fill="#2d1215" stroke="#f85149"/>
  <text x="541" y="58" fill="#f85149" font-family="monospace" font-size="11">ERR_ACCESS_DENIED</text>
  <text x="541" y="74" fill="#e6edf3" font-family="monospace" font-size="10">resource: '/var' (exit 1)</text>

  <text x="20" y="120" fill="#e6edf3" font-family="monospace" font-size="13" font-weight="bold">After: fs.realpathSync canonicalizes workDir before launch</text>
  <rect x="20" y="132" width="210" height="54" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="32" y="150" fill="#79c0ff" font-family="monospace" font-size="11">mkdtempSync + realpathSync</text>
  <text x="32" y="166" fill="#56d364" font-family="monospace" font-size="10">/private/var/folders/...</text>
  <text x="32" y="180" fill="#8b949e" font-family="monospace" font-size="10">zero symlink components</text>
  <line x1="230" y1="159" x2="262" y2="159" stroke="#56d364" stroke-width="1.5"/>
  <rect x="262" y="132" width="235" height="54" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="274" y="150" fill="#79c0ff" font-family="monospace" font-size="11">node --permission startup</text>
  <text x="274" y="166" fill="#e6edf3" font-family="monospace" font-size="10">--allow-fs-read=workDir</text>
  <text x="274" y="180" fill="#8b949e" font-family="monospace" font-size="10">all ancestors are real dirs</text>
  <line x1="497" y1="159" x2="529" y2="159" stroke="#56d364" stroke-width="1.5"/>
  <rect x="529" y="132" width="211" height="54" rx="6" fill="#12261e" stroke="#56d364"/>
  <text x="541" y="152" fill="#56d364" font-family="monospace" font-size="11">Script starts cleanly</text>
  <text x="541" y="170" fill="#e6edf3" font-family="monospace" font-size="10">sandbox stays single folder</text>
</svg>
```

## Chosen Design

Move directory creation and canonicalization inside the existing `try ... finally` block after `server.listen()`:

```ts
    let cleanupDir: string | undefined;

    try {
        cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"));
        const workDir = fs.realpathSync(cleanupDir);
        cleanupDir = workDir;
        const scriptPath = path.join(workDir, "script.mjs");
        ...
    } finally {
        server.close();
        server.closeAllConnections?.();
        if (cleanupDir) fs.rmSync(cleanupDir, { recursive: true, force: true });
    }
```

Why this design fits every requirement:
- `workDir` holds the canonical path before `scriptPath`, child `env`, `cwd`, and `--allow-fs-read`/`--allow-fs-write` are built.
- Using `fs.realpathSync` matches the exact function Node's `toRealPath` calls during startup.
- Keeping `const args = ["--permission", \`--allow-fs-read=${workDir}\`, \`--allow-fs-write=${workDir}\`, ...NETWORK_GRANT, scriptPath];` unchanged preserves the static guardrail test in `workflow-script-guard.test.mjs`.
- Placing `fs.mkdtempSync` and `fs.realpathSync` inside `try` guarantees `finally` closes `server` and removes `cleanupDir` if either call throws.
- The sandbox never grants any parent directory (`/var`, `/private/var`, or `/tmp`).

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Add `--allow-fs-read=/var` or `--allow-fs-read=<os.tmpdir()>` | Widens the script sandbox to read unrelated files in shared temp directories and breaks the single-folder security guarantee. |
| Pass `--preserve-symlinks-main` to Node | Lets the main script start, but later `realpathSync` calls on `cwd`, `HOME`, or `TMPDIR` fail. Relative `import()` calls also stat the link and throw `ERR_ACCESS_DENIED`. |
| Use `fs.realpathSync.native` | On Windows, `GetFinalPathNameByHandleW` can produce extended-length or subst-resolved path forms that differ from `fs.realpathSync` used by Node's loader. |
| Canonicalize only `os.tmpdir()` before `mkdtempSync` | Produces the same path in practice, but canonicalizing `mkdtempSync`'s return value finishes in one step without extra assumptions about `mkdtempSync`. |

## Compatibility and Risks

| Area | Assessment |
|---|---|
| Public API and exports | Zero changes to SDK exports, types, arguments, return shapes, CLI flags, env vars, or stored state. |
| Existing tests | Zero edits to any existing test file; the exact `args` line assertion in `workflow-script-guard.test.mjs` remains satisfied. |
| Linux and Windows workers | On Linux where `/tmp` has no symlink, `fs.realpathSync` returns the identical path. On Windows, `fs.realpathSync` resolves junctions cleanly. |
| Node 24 and Node 26 | Both Node 24 and Node 26 permission models accept canonical paths in `--allow-fs-read` and `--allow-fs-write`. |
| Residual risk | If a script deliberately constructs a path through the original unresolved symlink prefix, Node denies it with `ERR_ACCESS_DENIED`. Scripts receive only the canonical `workDir` in `cwd`, `HOME`, and `TMPDIR`. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `server.listen` and unresolved `workDir` creation | `microsoft/PilotSwarm` | `packages/sdk/src/workflow/runner.ts:474-479` | `f7e250c36` |
| `scriptPath` and child env built from `workDir` | `microsoft/PilotSwarm` | `packages/sdk/src/workflow/runner.ts:481-499` | `f7e250c36` |
| `--permission` args and `spawn(..., { cwd: workDir })` | `microsoft/PilotSwarm` | `packages/sdk/src/workflow/runner.ts:512-523` | `f7e250c36` |
| `finally` server close and `fs.rmSync(workDir)` | `microsoft/PilotSwarm` | `packages/sdk/src/workflow/runner.ts:668-672` | `f7e250c36` |
| Static regex assertion on `args` in `runner.ts` | `microsoft/PilotSwarm` | `packages/sdk/test/unit/workflow-script-guard.test.mjs:29-35` | `f7e250c36` |
