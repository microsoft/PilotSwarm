/**
 * The write of `read_artifact` with `toFile` into a folder of a sandbox. It runs in a process of its own, as a file save of the portal
 * does (runWorkspaceFileCall): a drive that hangs must not hold the Worker, and only a process can be killed and watched until its end.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { verifyWindowsSandboxDirFdCase } from "./tools-sandbox-windows-path.js";
import { SANDBOX_FILE_CALL_LIMITS, WORKSPACE_FILE_ERROR_CODES, runWorkspaceFileCall } from "./workspace-files.js";

export const PROC_SELF_FD_DIR = "/proc/self/fd";
export const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
export const O_DIRECTORY = (fs.constants as Record<string, number>).O_DIRECTORY;
export const O_NOFOLLOW = (fs.constants as Record<string, number>).O_NOFOLLOW;
export const O_NONBLOCK = (fs.constants as Record<string, number>).O_NONBLOCK ?? 0;
export const O_PATH = (fs.constants as Record<string, number>).O_PATH || (process.platform === "linux" ? 0o10000000 : 0);

export interface ManagedRootMatch {
    readonly rootPath: string;
    readonly mountRoot: string | null;
    readonly folderName: string | null;
    readonly logicalPath: string;
    readonly parts: readonly string[];
}

export function closeQuiet(fd: number): void {
    if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
    }
}

// Exact file identity. Read with { bigint: true }: a JavaScript number loses precision at and above
// 2^53, so two distinct 64-bit server fileids could compare equal.
type FileIdentity = { dev: bigint; ino: bigint };
function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
    return a.dev === b.dev && a.ino === b.ino;
}

// Fresh (dev, ino) of a directory entry. open() goes to the server (SMB2 CREATE, NFS close-to-open);
// lstat() can be answered from a client attribute or negative-dentry cache. Returns null when the name
// is absent, "other" for a symlink (O_NOFOLLOW), and throws on any other error (unknown outcome).
// TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla EexistFreshOpen, EexistFreshStat, EexistFreshClose
function freshEntryIdentity(p: string): FileIdentity | null | "other" {
    let fd: number;
    try {
        fd = fs.openSync(p, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK | O_CLOEXEC);
    } catch (err: any) {
        if (err?.code === "ENOENT") return null;
        if (err?.code === "ELOOP") return "other";
        throw err;
    }
    try {
        const st = fs.fstatSync(fd, { bigint: true });
        return { dev: st.dev, ino: st.ino };
    } finally {
        closeQuiet(fd);
    }
}

/** What says if somebody changed the file: null when there is none. By open(), for the reason of freshEntryIdentity. */
function fileVersion(p: string): string | null {
    const show = (st: fs.BigIntStats) => `${st.ino} ${st.size} ${st.mtimeNs}`;
    let fd = -1;
    try {
        fd = fs.openSync(p, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
        return show(fs.fstatSync(fd, { bigint: true }));
    } catch (err: any) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
        return show(fs.lstatSync(p, { bigint: true }));
    } finally {
        closeQuiet(fd);
    }
}

export function fdRealPath(fd: number): string | null {
    try {
        const p = fs.readlinkSync(`${PROC_SELF_FD_DIR}/${fd}`);
        return p.startsWith("/") ? p : null;
    } catch {
        return null;
    }
}

export function isInsideRoot(candidate: string, root: string): boolean {
    const rel = path.relative(root, candidate);
    return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

/**
 * Open a managed folder root by walking from its fixed mount root (or `/` when
 * no mount root is supplied) one component at a time with
 * `O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`. Refuses any symlink at or
 * above the root, and verifies the opened descriptor's real path matches the
 * expected path under the mount root.
 */
export function openManagedRootNoFollow(
    rootPath: string,
    mountRoot: string | null,
): { fd?: number; realRoot?: string; error?: string; code?: string } {
    if (!fs.existsSync(PROC_SELF_FD_DIR) || !O_NOFOLLOW || !O_DIRECTORY || !O_PATH) {
        return {
            code: "PATH_OUTSIDE_WORKDIR",
            error: "Open-time per-component O_NOFOLLOW confinement requires /proc/self/fd, O_NOFOLLOW, O_DIRECTORY, and O_PATH on managed sessions.",
        };
    }
    const resolvedRoot = path.resolve(rootPath);
    let anchorPath: string;
    let walkParts: string[];
    let relFromAnchor = "";
    if (mountRoot) {
        const resolvedMount = path.resolve(mountRoot);
        if (!isInsideRoot(resolvedRoot, resolvedMount)) {
            return {
                code: "PATH_OUTSIDE_WORKDIR",
                error: `Authorized root lies outside its mount root: ${resolvedRoot}`,
            };
        }
        anchorPath = resolvedMount;
        relFromAnchor = path.relative(resolvedMount, resolvedRoot);
        walkParts = relFromAnchor ? relFromAnchor.split(path.sep).filter(Boolean) : [];
    } else {
        anchorPath = path.sep;
        walkParts = resolvedRoot.split(path.sep).filter(Boolean);
    }

    let dirFd: number;
    try {
        dirFd = fs.openSync(anchorPath, O_PATH | O_DIRECTORY | O_CLOEXEC);
    } catch (err: any) {
        return {
            code: "PATH_OUTSIDE_WORKDIR",
            error: `Authorized root is not accessible: ${err?.message ?? err}`,
        };
    }
    try {
        const realAnchor = fdRealPath(dirFd);
        if (!realAnchor) {
            closeQuiet(dirFd);
            return { code: "PATH_OUTSIDE_WORKDIR", error: `Authorized root could not be verified: ${resolvedRoot}` };
        }
        for (const seg of walkParts) {
            let nextFd: number;
            try {
                nextFd = fs.openSync(
                    `${PROC_SELF_FD_DIR}/${dirFd}/${seg}`,
                    O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                );
            } catch (err: any) {
                closeQuiet(dirFd);
                if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
                    return {
                        code: "PATH_OUTSIDE_WORKDIR",
                        error: `Authorized root traverses a symlink or non-directory component "${seg}": ${resolvedRoot}`,
                    };
                }
                return {
                    code: "PATH_OUTSIDE_WORKDIR",
                    error: `Authorized root is not accessible: ${err?.message ?? err}`,
                };
            }
            closeQuiet(dirFd);
            dirFd = nextFd;
        }
        const realRoot = fdRealPath(dirFd);
        const expectedReal = mountRoot
            ? (relFromAnchor ? path.join(realAnchor, relFromAnchor) : realAnchor)
            : resolvedRoot;
        if (!realRoot || realRoot !== expectedReal) {
            closeQuiet(dirFd);
            return {
                code: "PATH_OUTSIDE_WORKDIR",
                error: `Authorized root resolved outside its expected path: ${resolvedRoot}`,
            };
        }
        return { fd: dirFd, realRoot };
    } catch (err: any) {
        closeQuiet(dirFd);
        return {
            code: "PATH_OUTSIDE_WORKDIR",
            error: `Authorized root is not accessible: ${err?.message ?? err}`,
        };
    }
}

/**
 * Atomically write a file inside an authorized root by walking from the root's
 * fixed mount root and then EVERY directory component through
 * `/proc/self/fd/<dirFd>/<component>` with `O_NOFOLLOW`, creating missing
 * parent directories one component at a time and re-opening each with
 * `O_PATH | O_DIRECTORY | O_NOFOLLOW`, writing a temp file via
 * `O_CREAT | O_EXCL | O_NOFOLLOW`, rejecting symlink destinations, and renaming
 * inside the pinned parent `dirFd`.
 *
 * When `opts.windowsCaseCheck` is true, verifies case-exactness and
 * ambiguity inside the SAME `dirFd`-by-`dirFd` walk (never a separate pre-pass)
 * and re-checks the pinned parent `dirFd` after directory creation and after
 * the atomic rename. Rollback unlink verifies `(dev, ino)` identity against the
 * renamed temp file before removing anything; if the destination existed before
 * rename or was replaced by another writer, it is left untouched and reported
 * as committed-but-ambiguous.
 * @internal
 */
export async function writeManagedFileAtomicNoFollow(
    match: ManagedRootMatch,
    body: Buffer,
    beforeCommit?: () => Promise<void>,
    opts?: {
        readonly windowsCaseCheck?: boolean;
        /** The version that the file had when the request began (`managedFileVersion`). A file that changed since then stays. */
        readonly expected?: string | null;
        /** @internal Test hook invoked after renameSync and before post-create case re-check. */
        readonly afterRename?: () => void | Promise<void>;
        /** @internal Test hook invoked after mkdirSync of a newly created parent directory. */
        readonly afterMkdir?: (seg: string) => void | Promise<void>;
    },
): Promise<{
    error?: string;
    code?: string;
    writeCommitted?: boolean;
    commitFenceRejected?: boolean;
    tempUnlinkFailed?: boolean;
    tempUnlinkError?: string;
}> {
    const openedRoot = openManagedRootNoFollow(match.rootPath, match.mountRoot);
    if (openedRoot.error || openedRoot.fd === undefined || !openedRoot.realRoot) {
        return { code: openedRoot.code || "PATH_OUTSIDE_WORKDIR", error: openedRoot.error || "Authorized root is not accessible." };
    }
    let dirFd = openedRoot.fd;
    const realRoot = openedRoot.realRoot;
    const checkCase = opts?.windowsCaseCheck === true;
    let currentDirLabel = match.rootPath;
    try {
        for (let i = 0; i < match.parts.length - 1; i++) {
            const seg = match.parts[i];
            if (checkCase) {
                const caseRes = verifyWindowsSandboxDirFdCase(dirFd, seg, currentDirLabel);
                if (!caseRes.ok) {
                    return { code: "PATH_OUTSIDE_WORKDIR", error: caseRes.error };
                }
            }
            const segPath = `${PROC_SELF_FD_DIR}/${dirFd}/${seg}`;
            let nextFd: number;
            let createdDir = false;
            try {
                nextFd = fs.openSync(segPath, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            } catch (err: any) {
                if (err?.code === "ENOENT") {
                    try {
                        fs.mkdirSync(segPath, { mode: 0o755 });
                        createdDir = true;
                    } catch (mkErr: any) {
                        if (mkErr?.code !== "EEXIST") {
                            return { code: "ARTIFACT_READ_FAILED", error: `Failed to create parent directory "${seg}": ${mkErr?.message ?? mkErr}` };
                        }
                    }
                    try {
                        nextFd = fs.openSync(segPath, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
                    } catch (reopenErr: any) {
                        if (reopenErr?.code === "ELOOP" || reopenErr?.code === "ENOTDIR") {
                            return { code: "PATH_OUTSIDE_WORKDIR", error: `Parent component "${seg}" is a symlink or non-directory: ${match.logicalPath}` };
                        }
                        return { code: "ARTIFACT_READ_FAILED", error: `Failed to open directory "${seg}": ${reopenErr?.message ?? reopenErr}` };
                    }
                } else if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
                    return { code: "PATH_OUTSIDE_WORKDIR", error: `Path traverses a symlink or non-directory component "${seg}": ${match.logicalPath}` };
                } else {
                    return { code: "ARTIFACT_READ_FAILED", error: `Failed to open parent directory "${seg}": ${err?.message ?? err}` };
                }
            }
            if (checkCase && createdDir) {
                let createdDirStat: fs.BigIntStats | null = null;
                try { createdDirStat = fs.fstatSync(nextFd, { bigint: true }); } catch {}
                if (opts?.afterMkdir) {
                    await opts.afterMkdir(seg);
                }
                const postDirCase = verifyWindowsSandboxDirFdCase(dirFd, seg, currentDirLabel);
                if (!postDirCase.ok) {
                    // Remove only the empty directory WE created (verified by dev/ino) before failing.
                    if (createdDirStat) {
                        try {
                            const curDirStat = fs.lstatSync(segPath, { bigint: true });
                            if (curDirStat.isDirectory() && sameFileIdentity(curDirStat, createdDirStat)) {
                                fs.rmdirSync(segPath);
                            }
                        } catch {}
                    }
                    closeQuiet(nextFd);
                    return { code: "PATH_OUTSIDE_WORKDIR", error: postDirCase.error };
                }
            }
            const nextReal = fdRealPath(nextFd);
            if (!nextReal || !isInsideRoot(nextReal, realRoot)) {
                closeQuiet(nextFd);
                return { code: "PATH_OUTSIDE_WORKDIR", error: `Parent directory resolves outside authorized root: ${match.logicalPath}` };
            }
            closeQuiet(dirFd);
            dirFd = nextFd;
            currentDirLabel = path.join(currentDirLabel, seg);
        }

        const finalSeg = match.parts[match.parts.length - 1];
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla FirstCaseCheck
        let existedAtStart = false;
        if (checkCase) {
            const leafCase = verifyWindowsSandboxDirFdCase(dirFd, finalSeg, currentDirLabel);
            if (!leafCase.ok) {
                return { code: "PATH_OUTSIDE_WORKDIR", error: leafCase.error };
            }
            existedAtStart = leafCase.exists;
        }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla FirstLstat
        const destPath = `${PROC_SELF_FD_DIR}/${dirFd}/${finalSeg}`;
        try {
            const existing = fs.lstatSync(destPath);
            if (existing.isSymbolicLink()) {
                return { code: "PATH_OUTSIDE_WORKDIR", error: `Refusing to write through symlink "${finalSeg}": ${match.logicalPath}` };
            }
            if (existing.isDirectory()) {
                return { code: "ARTIFACT_READ_FAILED", error: `Destination is a directory: ${match.logicalPath}` };
            }
            existedAtStart = true;
        } catch (err: any) {
            if (err?.code !== "ENOENT") {
                return { code: "ARTIFACT_READ_FAILED", error: `Cannot inspect destination "${finalSeg}": ${err?.message ?? err}` };
            }
        }

        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla TmpOpen
        const tmpName = `.${finalSeg}.ps-${crypto.randomUUID().slice(0, 12)}.tmp`;
        const tmpPath = `${PROC_SELF_FD_DIR}/${dirFd}/${tmpName}`;
        let tmpFd: number;
        try {
            tmpFd = fs.openSync(
                tmpPath,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                0o644,
            );
        } catch (err: any) {
            return { code: "ARTIFACT_READ_FAILED", error: `Failed to create temporary file in pinned directory: ${err?.message ?? err}` };
        }
        // Identity of the temp file, for the Windows EEXIST and rollback checks only. Linux makes the
        // calls of cc094c7 and no others.
        let tmpStat: fs.BigIntStats | undefined;
        try {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla TmpWrite
            fs.writeFileSync(tmpFd, body);
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla TmpSync
            fs.fsyncSync(tmpFd);
            if (checkCase) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla TmpStat
                tmpStat = fs.fstatSync(tmpFd, { bigint: true });
            }
        } finally {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla TmpClose
            fs.closeSync(tmpFd);
        }
        const isOwnEntry = (id: FileIdentity | null | "other"): boolean =>
            !!tmpStat && id !== null && id !== "other" && sameFileIdentity(id, tmpStat);

        try {
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla SymlinkCheckBeforeFence
            // Re-verify destination is not a symlink immediately before rename inside pinned dirFd.
            try {
                const post = fs.lstatSync(destPath);
                if (post.isSymbolicLink()) {
                    try { fs.unlinkSync(tmpPath); } catch {}
                    return { code: "PATH_OUTSIDE_WORKDIR", error: `Destination became a symlink before commit: ${match.logicalPath}` };
                }
            } catch (statErr: any) {
                if (statErr?.code !== "ENOENT") throw statErr;
            }
            if (checkCase) {
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla CaseCheckBeforeFence
                const preRenameCase = verifyWindowsSandboxDirFdCase(dirFd, finalSeg, currentDirLabel);
                if (!preRenameCase.ok) {
                    try { fs.unlinkSync(tmpPath); } catch {}
                    return { code: "PATH_OUTSIDE_WORKDIR", error: preRenameCase.error };
                }
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla SymlinkCheckBeforeCommit
            // Gate Windows pre-commit lstat strictly to checkCase so Linux writes
            // behave identically to cc094c7. It runs before the fence, so that only the look at
            // the version and the commit call follow the final lease read.
            if (checkCase) {
                try {
                    const preRenameStat = fs.lstatSync(destPath);
                    if (preRenameStat.isSymbolicLink()) {
                        try { fs.unlinkSync(tmpPath); } catch {}
                        return { code: "PATH_OUTSIDE_WORKDIR", error: `Destination became a symlink before commit: ${match.logicalPath}` };
                    }
                } catch (statErr: any) {
                    if (statErr?.code !== "ENOENT") throw statErr;
                }
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla FenceLook, FenceDecide
            // Note: code fence strictly requires the own lease,
            // whereas the 4c9af5cc PreRenameCheckLeaseFence model action ignores lease state.
            // Commit fence — ask for this writer's own lease row after temp file
            // is written and immediately before renameSync. If lost, unlink temp file and fail WORKSPACE_BUSY.
            if (beforeCommit) {
                await beforeCommit();
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla Rename (same-file)
            // After the answer about the lock, because a command can change the file while this write waits for it.
            if (opts?.expected !== undefined && fileVersion(destPath) !== opts.expected) {
                try { fs.unlinkSync(tmpPath); } catch {}
                return {
                    code: WORKSPACE_FILE_ERROR_CODES.CONFLICT,
                    error: `The file was changed while this request ran, so it was not written: ${match.logicalPath}. Read it, and ask again if you still want to replace it.`,
                };
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla Rename
            // On Windows (checkCase), when the first check found no file, commit
            // with linkSync(tmp, dest) + unlink(tmp) so a file created concurrently before commit
            // fails with EEXIST and is NEVER overwritten. Linux always uses renameSync as at cc094c7.
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla CommitLink, UnlinkTmp, CommitRename
            if (checkCase && !existedAtStart) {
                try {
                    fs.linkSync(tmpPath, destPath);
                    try { fs.unlinkSync(tmpPath); } catch {}
                } catch (linkErr: any) {
                    if (linkErr?.code === "EEXIST") {
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla EexistIdentityCheck
                        // On NFS retries, our own hard link may have succeeded before the
                        // client observed EEXIST. Compare dest (dev, ino) with tmpStat.
                        // ENOENT means the destination is gone (not ours -> refuse). Any other
                        // lstat error (EIO, ESTALE, ETIMEDOUT) leaves commit state unknown, so
                        // rethrow for the outer catch to unlink tmp and return ARTIFACT_READ_FAILED
                        // without writeCommitted: false (the lease is released then).
                        let ownLinkCommitted = false;
                        try {
                            const destStat = fs.lstatSync(destPath, { bigint: true });
                            ownLinkCommitted = isOwnEntry({ dev: destStat.dev, ino: destStat.ino });
                        } catch (lstatErr: any) {
                            if (lstatErr?.code !== "ENOENT") {
                                throw lstatErr;
                            }
                        }
                        if (!ownLinkCommitted) {
                            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla EexistFreshOpen, EexistFreshStat, EexistFreshClose
                            // A cached lstat can miss our own replayed link. Confirm a negative with a
                            // fresh read before refusing; an error other than ENOENT/ELOOP is rethrown (unknown).
                            ownLinkCommitted = isOwnEntry(freshEntryIdentity(destPath));
                        }
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla EexistUnlinkTmp
                        try { fs.unlinkSync(tmpPath); } catch {}
                        if (!ownLinkCommitted) {
                            return {
                                code: "PATH_OUTSIDE_WORKDIR",
                                error: `Destination "${finalSeg}" appeared concurrently before commit; refusing to overwrite another writer's file: ${match.logicalPath}`,
                                writeCommitted: false,
                            };
                        }
                    } else if (linkErr?.code === "EOPNOTSUPP" || linkErr?.code === "ENOTSUP" || linkErr?.code === "ENOSYS") {
                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla CommitLink
                        // Never fall back to overwrite-capable renameSync when the file did
                        // not exist at the first check; fail closed and clean up the temp file.
                        try { fs.unlinkSync(tmpPath); } catch {}
                        return {
                            code: "ARTIFACT_READ_FAILED",
                            error: `Hard-link commit is unsupported (${linkErr.code}) for new Windows sandbox file "${finalSeg}"; refusing to fall back to renameSync: ${match.logicalPath}`,
                            writeCommitted: false,
                        };
                    } else {
                        throw linkErr;
                    }
                }
            } else {
                fs.renameSync(tmpPath, destPath);
            }
            if (opts?.afterRename) {
                await opts.afterRename();
            }
            // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla PostCommitCaseCheck
            // Re-check the pinned parent directory after create/rename so a
            // concurrent case-variant file created on SMB is caught immediately.
            // Never roll back a created file by name. POSIX has no unlink-by-inode, so another
            // writer can replace the name between any identity read and the unlink, and the unlink
            // would delete its only copy. The file stays; report it written and case-ambiguous.
            if (checkCase) {
                const postCreateCase = verifyWindowsSandboxDirFdCase(dirFd, finalSeg, currentDirLabel);
                if (!postCreateCase.ok) {
                    return {
                        code: "PATH_OUTSIDE_WORKDIR",
                        error: `File was written, but the name is case-ambiguous: ${postCreateCase.error}`,
                        writeCommitted: true,
                    };
                }
            }
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxWriterCommitWindows.tla UnlinkTmpThenReturn, EexistUnlinkTmp
        } catch (err: any) {
            let tempUnlinkFailed = false;
            let tempUnlinkError: string | undefined;
            try {
                fs.unlinkSync(tmpPath);
            } catch (unlinkErr: any) {
                if (unlinkErr?.code !== "ENOENT") {
                    tempUnlinkFailed = true;
                    tempUnlinkError = String(unlinkErr?.message ?? unlinkErr);
                }
            }
            if (err?.commitFenceRejected === true || err?.code === "WORKSPACE_BUSY") {
                const unlinkNote = tempUnlinkFailed
                    ? ` (warning: failed to unlink temporary file "${tmpName}": ${tempUnlinkError})`
                    : "";
                return {
                    code: "WORKSPACE_BUSY",
                    error: (err?.message || `Writer lease lost before commit of "${finalSeg}"; temp file deleted without renaming.`) + unlinkNote,
                    commitFenceRejected: true,
                    ...(tempUnlinkFailed ? { tempUnlinkFailed: true, tempUnlinkError } : {}),
                };
            }
            return { code: "ARTIFACT_READ_FAILED", error: `Failed to commit file "${finalSeg}": ${err?.message ?? err}` };
        }
        return {};
    } finally {
        fs.closeSync(dirFd);
    }
}

type ManagedFileWriteResult = Awaited<ReturnType<typeof writeManagedFileAtomicNoFollow>>;

const SCRIPT = `import(${JSON.stringify(import.meta.url)}).then((m) => m.managedFileWriteProcess());`;

/** The version of the file at the start of a request, for `expected`. */
export async function managedFileVersion(match: ManagedRootMatch): Promise<string | null> {
    return (await runWorkspaceFileCall({ op: "stat", match }, { roots: [], ...SANDBOX_FILE_CALL_LIMITS }, { script: SCRIPT })).version;
}

/** Runs `writeManagedFileAtomicNoFollow` in a process of its own, with the time limits and the errors of a file save. */
export async function writeManagedFile(match: ManagedRootMatch, body: Buffer, opts: { beforeCommit?: () => Promise<void>; windowsCaseCheck: boolean; expected: string | null }): Promise<ManagedFileWriteResult> {
    return await runWorkspaceFileCall(
        { op: "write", match, contentBase64: body.toString("base64"), windowsCaseCheck: opts.windowsCaseCheck, expected: opts.expected },
        { roots: [], ...SANDBOX_FILE_CALL_LIMITS },
        { script: SCRIPT, beforeCommit: opts.beforeCommit },
    );
}

/** @internal The process itself. It speaks as the script of a file save does (workspace-files.ts). */
export async function managedFileWriteProcess(): Promise<void> {
    const input = createInterface({ input: process.stdin });
    const lines = input[Symbol.asyncIterator]();
    const say = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
    let op: string | undefined;
    try {
        const request = JSON.parse((await lines.next()).value ?? "{}");
        op = request.op;
        const { match, contentBase64, windowsCaseCheck, expected, commitFence } = request;
        if (op === "stat") {
            say({ ok: true, version: fileVersion(path.join(match.rootPath, ...match.parts)) });
            return;
        }
        const look = async () => {
            const asked = performance.now();
            say({ __psCommitFence: true });
            const answer = JSON.parse((await lines.next()).value ?? "{}");
            // This process or its machine stood still: the lock can be over by now.
            const late = performance.now() - asked > SANDBOX_FILE_CALL_LIMITS.timeoutMs;
            if (answer.allow !== true || late) throw Object.assign(new Error(answer.message ?? "The file was not written: the save took too long. Try again."), { commitFenceRejected: true });
        };
        say({ ok: true, ...await writeManagedFileAtomicNoFollow(match, Buffer.from(contentBase64, "base64"), commitFence ? look : undefined, { windowsCaseCheck, expected }) });
    } catch (error: any) {
        // Without its version, nobody can say later if the file changed. So the request ends here.
        if (op === "stat") say({ ok: false, code: WORKSPACE_FILE_ERROR_CODES.IO, message: `The file could not be read, so nothing was written: ${error?.message ?? error}` });
        else say({ ok: true, code: "ARTIFACT_READ_FAILED", error: `Failed to write the file: ${error?.message ?? error}` });
    } finally {
        input.close();
        process.stdin.destroy();
    }
}
