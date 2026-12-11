# Implementation Spec — Resolve Canonical Temp Directory in Workflow Script Runner

**Status:** Proposed  
**Issue:** microsoft/PilotSwarm#348  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This plan makes one localized change in `runScriptNode()` and adds one standalone unit test file. No existing test file, public export, schema, or orchestration version changes.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` | Create | Regression tests for symlinked and chained `os.tmpdir()` paths and sandbox enforcement. |
| `packages/sdk/src/workflow/runner.ts:478-482,668-672` | Modify | Move `mkdtempSync` into `try`, resolve `workDir` with `fs.realpathSync`, and guard cleanup in `finally`. |

## Ordered Implementation Steps

1. Create `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs` with three regression tests.
2. Run the new unit test file before changing `runner.ts` to confirm all three tests fail with `ERR_ACCESS_DENIED`.
3. Edit `runScriptNode()` in `packages/sdk/src/workflow/runner.ts` to resolve `workDir` with `fs.realpathSync`.
4. Build `pilotswarm-sdk` with `npm run build --workspace=pilotswarm-sdk` and run `npm run lint --workspace=pilotswarm-sdk`.
5. Run the targeted unit and local tests listed in `test-spec.md` until every test passes.
6. Run `node scripts/check-repository-privacy.mjs` to confirm zero privacy findings.

## Exact Change in `runScriptNode()`

Replace the temp-directory setup right after `server.listen()`:

```ts
    const port = (server.address() as AddressInfo).port;
    let cleanupDir: string | undefined;

    try {
        cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"));
        // Resolve symlinks (such as /var -> /private/var on macOS) before building
        // scriptPath, child env, cwd, and --allow-fs-read/--allow-fs-write flags.
        const workDir = fs.realpathSync(cleanupDir);
        cleanupDir = workDir;
        const scriptPath = path.join(workDir, "script.mjs");
```

Update the `finally` block at the bottom of `runScriptNode()`:

```ts
    } finally {
        server.close();
        server.closeAllConnections?.();
        if (cleanupDir) fs.rmSync(cleanupDir, { recursive: true, force: true });
    }
```

## Guardrails Preserved

| Invariant | How Preserved |
|---|---|
| `args` line in `runner.ts` | `const args = ["--permission", \`--allow-fs-read=${workDir}\`, \`--allow-fs-write=${workDir}\`, ...NETWORK_GRANT, scriptPath];` stays unchanged. |
| Single-folder sandbox | Only `workDir` is granted read and write permissions; parent directories remain denied. |
| No resource leak on failure | If `mkdtempSync` or `realpathSync` throws, `finally` closes `server` and removes `cleanupDir` when present. |
| Clean cross-platform tests | New test helper uses `"junction"` on `win32` and `"dir"` on POSIX, restoring `TMPDIR`, `TEMP`, and `TMP` in `finally`. |
