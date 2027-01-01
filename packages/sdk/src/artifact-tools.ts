/**
 * Artifact Tools — agent-facing surface over the artifact store.
 *
 * Three tools, consolidated along the source/destination axis so the model's
 * mental picture stays "read and write":
 *
 *   - `write_artifact` — store bytes from exactly one of three sources:
 *       content       (inline, model-authored — the only path where bytes
 *                      transit the context window)
 *       fromFile      (worker-local path → streamed; zero payload tokens)
 *       fromArtifact  (server-side copy from another session, with optional
 *                      SHA-256 precondition)
 *   - `read_artifact` — fetch metadata (`metaOnly`), stream to a worker-local
 *       file (`toFile`), or return content inline (utf-8 or base64, bounded).
 *   - `list_artifacts` — discovery, with full provenance metadata.
 *
 * Every result carries { sha256, sizeBytes, contentType, isBinary,
 * artifactLink, … } so provenance verification never requires a transfer.
 *
 * DESIGN RULE (born from the 2026-07-12 Diagon Alley incident): the model is
 * a control plane, not a wire. Payloads that already exist as bytes must move
 * via `fromFile` / `fromArtifact` / `toFile`, never by being reproduced as
 * model tokens. Inline reads are size-guarded for the same reason.
 *
 * @module
 * @internal
 */

import { declareBuiltinToolIdentities } from "./identity-registry.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractCanvasAppManifest, normalizeCanvasResponseContract } from "./canvas-app-manifest.js";
import { defineTool } from "@github/copilot-sdk";
import type { Tool } from "@github/copilot-sdk";
import type { ArtifactStore } from "./session-store.js";
import type { SessionCatalog } from "./cms.js";
import { isOwnerOnlyArtifact } from "../api/src/session-authz.js";
import { isReservedCanvasArtifact } from "../api/src/canvas-slots.js";
import { artifactUri } from "../api/src/artifact-uri.js";
import {
    SANDBOXED_SESSION_HOST_MESSAGE,
    canonicalizeJsonRfc8785,
    computeToolsSandboxInputHash,
    type ToolsSandboxWorkspace,
} from "./tools-sandbox.js";
import { assertOwnLock, keepLockYoung, resolveCheckoutWriterPlan } from "./tools-sandbox-workspace.js";
import {
    O_CLOEXEC,
    O_DIRECTORY,
    O_NOFOLLOW,
    O_NONBLOCK,
    O_PATH,
    PROC_SELF_FD_DIR,
    closeQuiet,
    fdRealPath,
    isInsideRoot,
    managedFileVersion,
    openManagedRootNoFollow,
    writeManagedFile,
    type ManagedRootMatch,
} from "./managed-file-write.js";
import { readArtifactInSandbox, type SandboxSessionFiles } from "./tools-sandbox-session-files.js";
import { MAX_FILE_INTO_SANDBOX_BYTES, writeFileToSandbox } from "./tools-sandbox-skill-files.js";
import { WORKSPACE_FILE_ERROR_CODES } from "./workspace-files.js";
import {
    translateWindowsSandboxPathForWorker,
    verifyWindowsSandboxDirFdCase,
    verifyWindowsSandboxWorkerPathCase,
} from "./tools-sandbox-windows-path.js";

export { writeManagedFileAtomicNoFollow } from "./managed-file-write.js";
import { checkSessionInteraction, IDENTITY_SESSION_DENIED, type SessionIdentityCatalog } from "./identity-sessions.js";

const INLINE_READ_DEFAULT_BYTES = 65_536;
const INLINE_READ_MAX_BYTES = 262_144;

/**
 * Explicit trusted-control tool names for artifact transfer.
 * On managed sessions, these run on the worker as trusted control operations
 * (never loading untrusted user code) with open-time per-component O_NOFOLLOW
 * confinement and checkout writer reservations on file writes.
 */
export const ARTIFACT_TRUSTED_CONTROL_TOOL_NAMES = Object.freeze([
    "write_artifact",
    "read_artifact",
    "list_artifacts",
] as const);

interface NormalizedAuthorizedRoot {
    readonly rootPath: string;
    readonly folderName: string | null;
    readonly mountRoot: string | null;
}

function lookupMountRoot(sandboxArtifacts: any, rawPath: string, absPath: string, folderName: string | null): string | null {
    const folderMountRoots = sandboxArtifacts?.folderMountRoots;
    if (folderName) {
        const fromMap = folderMountRoots instanceof Map
            ? folderMountRoots.get(folderName)
            : (folderMountRoots && typeof folderMountRoots === "object" ? folderMountRoots[folderName] : undefined);
        if (typeof fromMap === "string" && fromMap.length > 0) return path.resolve(fromMap);
    }
    const mountRoots = sandboxArtifacts?.mountRoots;
    if (mountRoots instanceof Map) {
        const v = mountRoots.get(rawPath) ?? mountRoots.get(absPath);
        if (typeof v === "string" && v.length > 0) return path.resolve(v);
    } else if (mountRoots && typeof mountRoots === "object") {
        const v = mountRoots[rawPath] ?? mountRoots[absPath];
        if (typeof v === "string" && v.length > 0) return path.resolve(v);
    }
    return null;
}

function normalizeAuthorizedRoots(
    sandboxArtifacts: any,
): NormalizedAuthorizedRoot[] {
    const out: NormalizedAuthorizedRoot[] = [];
    const seen = new Set<string>();
    const pushRoot = (rawPath: string, folderName: string | null) => {
        // Keep the root lexical — never resolve symlinks here with realpathSync,
        // or a user-controlled symlink at a sub-folder root would authorize its target.
        const abs = path.resolve(rawPath);
        const key = `${abs}\0${folderName ?? ""}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({
            rootPath: abs,
            folderName,
            mountRoot: lookupMountRoot(sandboxArtifacts, rawPath, abs, folderName),
        });
    };
    const folderRoots = sandboxArtifacts?.folderRoots;
    if (folderRoots instanceof Map) {
        for (const [name, p] of folderRoots.entries()) {
            if (typeof p === "string" && p.length > 0) pushRoot(p, String(name));
        }
    } else if (folderRoots && typeof folderRoots === "object") {
        for (const [name, p] of Object.entries(folderRoots)) {
            if (typeof p === "string" && p.length > 0) pushRoot(p, name);
        }
    }
    if (Array.isArray(sandboxArtifacts?.authorizedRoots)) {
        for (const p of sandboxArtifacts.authorizedRoots) {
            if (typeof p === "string" && p.length > 0) {
                const abs = path.resolve(p);
                if (!out.some((entry) => entry.rootPath === abs)) {
                    pushRoot(p, null);
                }
            }
        }
    }
    // Longest prefix first so nested roots match the most specific folder.
    out.sort((a, b) => b.rootPath.length - a.rootPath.length);
    return out;
}

const NO_FOLDER_FOR_FILES = "This session has no folder, so this tool cannot read or write a file by its path. The files of its commands are only in "
    + "the sandbox. Use write_artifact with content, or read_artifact without toFile.";

function matchManagedCandidatePath(
    candidate: string,
    roots: readonly NormalizedAuthorizedRoot[],
): { match?: ManagedRootMatch; error?: string } {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) {
        return { error: `Invalid file path: ${String(candidate)}` };
    }
    if (roots.length === 0) {
        return { error: NO_FOLDER_FOR_FILES };
    }
    const resolved = path.resolve(candidate);
    let matched: NormalizedAuthorizedRoot | null = null;
    for (const root of roots) {
        if (resolved === root.rootPath || resolved.startsWith(root.rootPath + path.sep)) {
            matched = root;
            break;
        }
    }
    if (!matched) {
        return { error: `Path is outside the allowed roots (${roots.map((r) => r.rootPath).join(", ")}): ${candidate}` };
    }
    const rel = path.relative(matched.rootPath, resolved);
    if (!rel || rel === ".") {
        return { error: `Path must name a file inside an authorized root, not the root directory itself: ${candidate}` };
    }
    const parts = rel.split(path.sep);
    if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) {
        return { error: `Path contains invalid traversal segment: ${candidate}` };
    }
    return {
        match: {
            rootPath: matched.rootPath,
            mountRoot: matched.mountRoot,
            folderName: matched.folderName,
            logicalPath: resolved,
            parts,
        },
    };
}

/**
 * Open a regular file inside an authorized root for reading by walking from
 * the root's fixed mount root and then EVERY path component through
 * `/proc/self/fd/<dirFd>/<component>` with `O_NOFOLLOW`.
 * Eliminates check-then-open TOCTOU symlink races on sandbox-writable folders.
 */
function openManagedFileReadOnlyNoFollow(
    match: ManagedRootMatch,
    opts?: { readonly windowsCaseCheck?: boolean },
): { fd?: number; error?: string; code?: string } {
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
            let nextFd: number;
            try {
                nextFd = fs.openSync(
                    `${PROC_SELF_FD_DIR}/${dirFd}/${seg}`,
                    O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                );
            } catch (err: any) {
                if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
                    return { code: "PATH_OUTSIDE_WORKDIR", error: `Path traverses a symlink or non-directory component "${seg}": ${match.logicalPath}` };
                }
                if (err?.code === "ENOENT") {
                    return { code: "PATH_OUTSIDE_WORKDIR", error: `File not found: ${match.logicalPath}` };
                }
                return { code: "PATH_OUTSIDE_WORKDIR", error: `Failed to traverse component "${seg}": ${err?.message ?? err}` };
            }
            const nextReal = fdRealPath(nextFd);
            if (!nextReal || !isInsideRoot(nextReal, realRoot)) {
                closeQuiet(nextFd);
                return { code: "PATH_OUTSIDE_WORKDIR", error: `Path resolves outside authorized root: ${match.logicalPath}` };
            }
            closeQuiet(dirFd);
            dirFd = nextFd;
            currentDirLabel = path.join(currentDirLabel, seg);
        }
        const finalSeg = match.parts[match.parts.length - 1];
        if (checkCase) {
            const caseRes = verifyWindowsSandboxDirFdCase(dirFd, finalSeg, currentDirLabel);
            if (!caseRes.ok) {
                return { code: "PATH_OUTSIDE_WORKDIR", error: caseRes.error };
            }
        }
        let fileFd: number;
        try {
            fileFd = fs.openSync(
                `${PROC_SELF_FD_DIR}/${dirFd}/${finalSeg}`,
                fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
            );
        } catch (err: any) {
            if (err?.code === "ELOOP") {
                return { code: "PATH_OUTSIDE_WORKDIR", error: `Refusing to follow symlink at "${finalSeg}": ${match.logicalPath}` };
            }
            if (err?.code === "ENOENT") {
                return { code: "PATH_OUTSIDE_WORKDIR", error: `File not found: ${match.logicalPath}` };
            }
            return { code: "PATH_OUTSIDE_WORKDIR", error: `Failed to open "${finalSeg}": ${err?.message ?? err}` };
        }
        try {
            if (checkCase) {
                const postCase = verifyWindowsSandboxDirFdCase(dirFd, finalSeg, currentDirLabel);
                if (!postCase.ok) {
                    closeQuiet(fileFd);
                    return { code: "PATH_OUTSIDE_WORKDIR", error: postCase.error };
                }
            }
            const fileReal = fdRealPath(fileFd);
            if (!fileReal || !isInsideRoot(fileReal, realRoot)) {
                closeQuiet(fileFd);
                return { code: "PATH_OUTSIDE_WORKDIR", error: `File resolves outside authorized root: ${match.logicalPath}` };
            }
            const st = fs.fstatSync(fileFd);
            if (!st.isFile()) {
                closeQuiet(fileFd);
                return { code: "PATH_OUTSIDE_WORKDIR", error: `Not a regular file: ${match.logicalPath}` };
            }
        } catch (err: any) {
            closeQuiet(fileFd);
            return { code: "PATH_OUTSIDE_WORKDIR", error: `Cannot stat file: ${err?.message ?? err}` };
        }
        return { fd: fileFd };
    } finally {
        closeQuiet(dirFd);
    }
}

function deriveManagedArtifactCallId(sessionId: string, rawCallId: string): string {
    const digest = crypto
        .createHash("sha256")
        .update(canonicalizeJsonRfc8785(["artifact", sessionId, rawCallId]), "utf8")
        .digest("hex")
        .slice(0, 40);
    return `art:${digest}`;
}

function toolError(code: string, message: string, hint?: string): string {
    return JSON.stringify({ error: code, message, ...(hint ? { hint } : {}) });
}

const SHA_MISMATCH_HINT = "The source artifact is not the bytes you believed. Re-verify the source with read_artifact({metaOnly: true}).";

/**
 * A Workflow agent's whole base instructions (isOwnerOnlyArtifact) are its Workflow owner's to read, in the portal
 * (review SF-3). These tools act for any session and check no owner, so they neither read, copy nor write such a file:
 * only the runtime keeps it (session-proxy, keepWorkflowBaseInstructions). Every other model-facing reader of an
 * artifact a model names (draw_canvas fromArtifact, bulk_store_facts from, a message-of-the-day picture) refuses it in
 * the same words (review PRS-001).
 */
export const ARTIFACT_OWNER_ONLY = "ARTIFACT_OWNER_ONLY";

/** The words of an owner-only artifact's refusal (see ARTIFACT_OWNER_ONLY). */
export function ownerOnlyArtifactMessage(filename: unknown): string {
    const name = String(filename ?? "").trim().split(/[\\/]/).pop()?.trim() ?? "";
    return `'${name}' holds a Workflow agent's base instructions. `
        + "Only the Workflow's owner can read them, in the portal; agent tools cannot read, copy or write this file.";
}

function ownerOnlyRefusal(filename: string): string {
    return toolError(ARTIFACT_OWNER_ONLY, ownerOnlyArtifactMessage(filename));
}

/**
 * Identity sessions: the tool error refusing a target outside the caller's identity tree, or null when allowed.
 * A failed identity lookup refuses (fail closed).
 */
async function identityRefusal(
    catalog: SessionIdentityCatalog | null | undefined,
    callerSessionId: string | null | undefined,
    targetSessionId: string | null | undefined,
    action: string,
): Promise<string | null> {
    if (!targetSessionId || targetSessionId === callerSessionId) return null;
    try {
        await checkSessionInteraction(catalog, callerSessionId, String(targetSessionId), { action, kind: /^(read|list)/.test(action) ? "see" : "send" });
        return null;
    } catch (err: any) {
        const message = err?.code === IDENTITY_SESSION_DENIED
            ? String(err.message)
            : `${action} refused: the identity check for session ${targetSessionId} failed (${err?.message || String(err)}).`;
        return toolError(IDENTITY_SESSION_DENIED, message);
    }
}

/**
 * Worker-local paths handed to fromFile/toFile are jailed to a set of allowed
 * roots (default: the process working directory and the OS temp dir, where
 * session `bash` work lands), plus the calling session's own folders (its
 * working directory and attached workspace folders). Symlink escapes are
 * rejected: a path is resolved through its links one component at a time.
 */
function allowedFileRoots(sessionRoots: readonly unknown[] = []): string[] {
    const configured = (process.env.PILOTSWARM_ARTIFACT_FILE_ROOTS || "")
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter(Boolean);
    const roots = configured.length > 0 ? configured : [process.cwd(), os.tmpdir()];
    // A session folder is an absolute path and never a filesystem root: a root of "/" would end the jail.
    const own = sessionRoots
        .filter((root): root is string => typeof root === "string" && path.isAbsolute(root))
        .map((root) => path.resolve(root))
        .filter((root) => root !== path.parse(root).root);
    const resolvedRoots = [...roots, ...own].map((root) => {
        const resolved = path.resolve(root);
        try {
            return fs.realpathSync(resolved);
        } catch {
            return resolved;
        }
    });
    return [...new Set(resolvedRoots)];
}

/** The calling session's own folders, as the session runtime puts them on the tool invocation (non-sandbox sessions only). */
function sessionFileRoots(context: any): unknown[] {
    if (context?.isManagedToolsSandbox === true) return [];
    if (context?.toolsSandboxArtifacts && context.toolsSandboxArtifacts.bindingKind !== "null") return [];
    const roots = Array.isArray(context?.workspaceFileRoots) ? [...context.workspaceFileRoots] : [];
    if (context?.workingDirectory) roots.push(context.workingDirectory);
    return roots;
}

/**
 * Tell live viewers that an artifact's bytes changed: the "artifacts" live topic holds `{ [filename]: sha256 }`.
 * Best effort: the write already succeeded, so a live plane that is missing or failing changes nothing. A refusal at
 * the live row's size cap is logged once per write. A canvas slot's document and an owner-only artifact are never
 * announced.
 */
async function announceArtifactChange(
    catalog: Partial<Pick<SessionCatalog, "publishLive">> | null | undefined,
    sessionId: string,
    filename: unknown,
    sha256: unknown,
): Promise<void> {
    if (typeof catalog?.publishLive !== "function") return;
    if (typeof filename !== "string" || !filename || typeof sha256 !== "string" || !sha256) return;
    if (isOwnerOnlyArtifact(filename) || isReservedCanvasArtifact(filename)) return;
    try {
        const res = await catalog.publishLive(sessionId, "artifacts", { patch: { [filename]: sha256 } }, "artifact-store");
        if (res && "refused" in res && res.refused === true) {
            console.warn(`[artifact-live] live_state cap reached for session ${sessionId} (${res.currentSizeBytes ?? "unknown"} bytes); skipped '${filename}'`);
        }
    } catch {
        // The live plane is a hint; the artifact is stored.
    }
}

/**
 * Review DS2-001: the one name a write_artifact destination gets, decided once and passed to the store unchanged: the
 * given filename's last part, trimmed, or, when that is empty, `fallback`'s (the source file's resolved path, or the
 * source artifact's name). Empty when neither gives one. The stores apply their own basename and trim to it and get the
 * same value back, so the name the owner-only check sees is the name that is written.
 */
function artifactDestinationName(filename: unknown, fallback: string | null): string {
    const explicit = typeof filename === "string" ? path.basename(filename.trim()).trim() : "";
    if (explicit) return explicit;
    return fallback ? path.basename(String(fallback).trim()).trim() : "";
}

/** A path's components as the platform separates them: on POSIX a backslash is part of a name, not a separator. */
function splitPathSegments(p: string): string[] {
    return (process.platform === "win32" ? p.split(/[\\/]+/) : p.split(/\/+/)).filter(Boolean);
}

function endsWithSeparator(p: string): boolean {
    return process.platform === "win32" ? /[\\/]$/.test(p) : p.endsWith("/");
}

/**
 * Walk `segments` from `base` one component at a time, left to right, matching the host OS. On POSIX, a link is
 * replaced by its target before a later `..` applies; on Windows, NT reparse ([MS-FSA] 2.1.5.1.2.1) substitutes the
 * link target before the remaining path and collapses `.` and `..` lexically before re-walking from the root. Every
 * component before the last must be a folder (`Not a directory` otherwise). The last component is followed through
 * links only when `followLeaf` is set (where a write lands); otherwise it is named as given.
 */
function walkPath(
    base: string,
    segments: readonly string[],
    followLeaf: boolean,
    trailingDir: boolean,
): { path?: string; missing?: boolean; mustBeDir?: boolean; error?: string } {
    let resolved = base;
    const queue = [...segments];
    let hops = 0;
    let missing = false;
    let mustBeDir = trailingDir;
    while (queue.length > 0) {
        const seg = queue.shift()!;
        const isLast = queue.length === 0 && !mustBeDir;
        if (seg === "." || seg === "..") {
            if (missing) return { error: "Path does not exist" };
            if (seg === "..") resolved = path.dirname(resolved);
            continue;
        }
        const next = path.join(resolved, seg);
        if (missing) {
            resolved = next;
            continue;
        }
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(next);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return { error: "Path is not accessible" };
            missing = true;
            resolved = next;
            continue;
        }
        if (stat.isSymbolicLink() && (followLeaf || !isLast)) {
            if (++hops > 40) return { error: "Too many levels of links" };
            let target: string;
            try {
                target = fs.readlinkSync(next);
            } catch {
                return { error: "Path is not accessible" };
            }
            if (process.platform === "win32") {
                const cleanTarget = target.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
                if (queue.length === 0 && endsWithSeparator(cleanTarget) && cleanTarget !== path.parse(cleanTarget).root) {
                    mustBeDir = true;
                }
                const rest = queue.join(path.sep);
                const substituted = path.resolve(resolved, rest ? `${cleanTarget}${path.sep}${rest}` : cleanTarget);
                const nextRoot = path.parse(substituted).root;
                resolved = nextRoot;
                const nextSegments = splitPathSegments(substituted.slice(nextRoot.length));
                queue.length = 0;
                queue.push(...nextSegments);
                continue;
            }
            const targetRoot = path.isAbsolute(target) ? path.parse(target).root : "";
            // An absolute target starts again at its root; a relative one at the folder holding the link (`resolved`).
            if (targetRoot) resolved = targetRoot;
            const targetSegments = splitPathSegments(target.slice(targetRoot.length));
            // A target ending in a separator must resolve to a folder across all remaining link hops.
            if (queue.length === 0 && endsWithSeparator(target)) mustBeDir = true;
            queue.unshift(...targetSegments);
            continue;
        }
        if (!isLast && !stat.isDirectory()) return { error: "Not a directory" };
        resolved = next;
    }
    if (mustBeDir && missing) return { error: "Path does not exist" };
    return { path: resolved, missing, mustBeDir };
}

/**
 * Resolve a worker-local path against the allowed roots, matching the host OS: POSIX walks components without
 * lexical collapse first, while Win32 GetFullPathNameW normalizes `.` and `..` lexically before opening the path.
 * `path`: what an answer names, with every component but a link at the leaf resolved (for `mustExist`, the file
 * itself, fully resolved). `writePath`: where a write lands through any links, checked against the roots.
 */
function resolveJailedPath(
    candidate: string,
    mustExist: boolean,
    sessionRoots: readonly unknown[] = [],
): { path?: string; writePath?: string; error?: string } {
    const raw = String(candidate || "");
    const rawRoot = path.isAbsolute(raw) ? path.parse(raw).root : "";
    const rawTail = rawRoot ? raw.slice(rawRoot.length) : raw;
    const trailingDir = splitPathSegments(rawTail).length > 0 && endsWithSeparator(raw);
    // A write lands in a file: a path that ends in a separator names a folder, whether or not it exists yet.
    if (!mustExist && trailingDir) return { error: `Destination is a directory path: ${candidate}` };
    let base: string;
    let segments: string[];
    try {
        if (process.platform === "win32") {
            const full = path.resolve(raw);
            base = path.parse(full).root;
            segments = splitPathSegments(full.slice(base.length));
        } else {
            const absolute = path.isAbsolute(raw);
            base = absolute ? path.parse(raw).root : fs.realpathSync(process.cwd());
            segments = splitPathSegments(absolute ? raw.slice(base.length) : raw);
        }
    } catch {
        return { error: `Path is not accessible: ${candidate}` };
    }
    const lands = walkPath(base, segments, true, trailingDir);
    if (lands.error) return { error: `${lands.error}: ${candidate}` };
    if (!mustExist && lands.mustBeDir) return { error: `Destination is a directory path: ${candidate}` };
    const named = mustExist ? lands : walkPath(base, segments, false, trailingDir);
    if (named.error) return { error: `${named.error}: ${candidate}` };
    const roots = allowedFileRoots(sessionRoots);
    const inJail = roots.some((root) => lands.path === root || lands.path!.startsWith(root + path.sep));
    if (!inJail) {
        return { error: `Path is outside the allowed roots (${roots.join(", ")}): ${candidate}` };
    }
    if (mustExist && lands.missing) {
        return { error: `File not found: ${candidate}` };
    }
    return { path: named.path, writePath: lands.path };
}

/**
 * Write `body` to a jailed destination, checked again at write time: a link or folder swapped in while the bytes were
 * downloading cannot move the write outside the roots. The parent is resolved once more after it is made, and the
 * final open refuses a link at the leaf (O_NOFOLLOW). Answers the path as given, like resolveJailedPath.
 */
function writeJailedFile(candidate: string, body: Buffer, sessionRoots: readonly unknown[] = []): { path?: string; error?: string } {
    const checked = resolveJailedPath(candidate, false, sessionRoots);
    if (checked.error) return { error: checked.error };
    const target = checked.writePath!;
    const roots = allowedFileRoots(sessionRoots);
    const inRoots = (candidatePath: string) => roots.some((root) => candidatePath === root || candidatePath.startsWith(root + path.sep));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const realParent = fs.realpathSync(path.dirname(target));
    if (!inRoots(realParent)) {
        return { error: `Path is outside the allowed roots (${roots.join(", ")}): ${candidate}` };
    }
    const finalTarget = path.join(realParent, path.basename(target));
    let fd: number;
    try {
        fd = fs.openSync(
            finalTarget,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0),
            0o666,
        );
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ELOOP" || code === "EMLINK") {
            return { error: `Path became a link while the artifact was read: ${candidate}` };
        }
        throw error;
    }
    try {
        fs.writeFileSync(fd, body);
    } finally {
        fs.closeSync(fd);
    }
    return { path: checked.path };
}

/**
 * Create the artifact tools bound to the given store. The store can be Azure
 * Blob (SessionBlobStore) or local filesystem (FilesystemArtifactStore); the
 * `sessionId` for writes is injected via the session context.
 */
function createArtifactToolsUnscoped(opts: {
    blobStore: ArtifactStore;
    /**
     * The worker's session catalog, in two roles. Identity sessions: it resolves session identities for the tree check
     * on foreign session ids (a catalog without the lookup refuses those). When it has publishLive, each write announces
     * `{ [filename]: sha256 }` on the session's "artifacts" live topic.
     */
    catalog?: (SessionIdentityCatalog & Partial<Pick<SessionCatalog, "publishLive">>) | null;
}): Tool<any>[] {
    const { blobStore, catalog } = opts;

    // ── write_artifact ─────────────────────────────────────────

    const writeTool = defineTool("write_artifact", {
        description:
            "Write an artifact from EXACTLY ONE of three sources: inline `content` (text you are authoring), " +
            "`fromFile` (a worker-local file path — streamed server-side, use this for anything that already " +
            "exists as a file, especially binaries and archives), or `fromArtifact` (server-side copy from " +
            "another session's artifact, optionally verified against an expected SHA-256). " +
            "Returns full metadata including sha256 and an artifact:// link — include the link in your " +
            "response when the user should see it. Never read a file just to re-send its bytes as `content`; " +
            "pass the path via `fromFile` instead.",
        parameters: {
            type: "object" as const,
            properties: {
                filename: {
                    type: "string",
                    description:
                        "Destination filename, e.g. 'report.md'. No path separators. " +
                        "Optional for fromFile/fromArtifact (defaults to the source basename).",
                },
                content: {
                    type: "string",
                    description: "Inline content to write (source 1 of 3). Max 1MB.",
                },
                encoding: {
                    type: "string",
                    enum: ["utf-8", "base64"],
                    description: "Encoding of `content`. Default 'utf-8'; 'base64' for small binary payloads.",
                },
                fromFile: {
                    type: "string",
                    description:
                        "Worker-local file path to upload (source 2 of 3). Streamed — bytes never enter " +
                        "the conversation. Preferred for files created with bash/tar/build steps.",
                },
                fromArtifact: {
                    type: "object",
                    description:
                        "Copy another session's artifact server-side (source 3 of 3). " +
                        "Bytes move store-to-store.",
                    properties: {
                        sessionId: { type: "string", description: "Session that owns the source artifact. Defaults to this session — the save-the-canvas recipe needs only a filename." },
                        filename: { type: "string", description: "Source artifact filename." },
                        expectedSha256: {
                            type: "string",
                            description: "Optional precondition: fail with SHA_MISMATCH, writing nothing, if the source bytes hash differently (sha256 of the stored bytes, as reported by list_artifacts/read_artifact metaOnly).",
                        },
                    },
                    required: ["filename"],
                },
                contentType: {
                    type: "string",
                    description: "MIME type. Default: 'text/markdown' for inline text; sniffed for fromFile.",
                },
                content_type: {
                    type: "string",
                    description: "Alias for contentType. Supported for compatibility; contentType is preferred.",
                },
                pin: {
                    type: "boolean",
                    description: "Pin the artifact so it survives session cleanup (deliverables).",
                },
            },
            required: [],
        },
        handler: async (params: {
            filename?: string;
            content?: string;
            encoding?: "utf-8" | "base64";
            fromFile?: string;
            fromArtifact?: { sessionId: string; filename: string; expectedSha256?: string };
            contentType?: string;
            content_type?: string;
            pin?: boolean;
        }, context: any) => {
            const sessionId = context?.durableSessionId;
            if (!sessionId) {
                return toolError("NO_SESSION_CONTEXT", "No session context — cannot determine artifact path.");
            }

            const sources = [params.content !== undefined, !!params.fromFile, !!params.fromArtifact]
                .filter(Boolean).length;
            if (sources !== 1) {
                return toolError(
                    "EXCLUSIVE_SOURCE",
                    `write_artifact needs exactly one byte source; you provided ${sources}.`,
                    "Pass exactly one of: content (inline text), fromFile (worker-local path), fromArtifact ({sessionId, filename}).",
                );
            }

            const contentType = params.contentType ?? params.content_type;
            const pinned = params.pin === true;
            const targetName = artifactDestinationName(params.filename,
                params.fromFile ? String(params.fromFile) : params.fromArtifact ? String(params.fromArtifact.filename) : null);
            if (isOwnerOnlyArtifact(targetName)) return ownerOnlyRefusal(targetName);
            if (params.fromArtifact && isOwnerOnlyArtifact(params.fromArtifact.filename)) return ownerOnlyRefusal(params.fromArtifact.filename);

            try {
                if (params.fromFile) {
                    const sandboxArtifacts = context?.toolsSandboxArtifacts;
                    if (sandboxArtifacts && sandboxArtifacts.bindingKind !== "null") {
                        if (process.platform !== "linux") return toolError("WORKSPACE_UNSUPPORTED", SANDBOXED_SESSION_HOST_MESSAGE);
                        // Managed session: open-time per-component O_NOFOLLOW confinement
                        // (or control-channel readFile when files live only in the sandbox).
                        const sandboxFiles = sandboxArtifacts.sandboxFiles as SandboxSessionFiles | undefined;
                        const inSandbox = await sandboxFiles?.place(params.fromFile);
                        if (sandboxFiles && inSandbox) {
                            const filename = artifactDestinationName(params.filename, inSandbox.file);
                            if (isOwnerOnlyArtifact(filename)) return ownerOnlyRefusal(filename);
                            const body = await readArtifactInSandbox(sandboxFiles, inSandbox, { signal: context?.turnSignal, workflowStep: context?.workflowStep });
                            // Through a file, so that its type and its size are handled as for each other file.
                            const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ps-artifact-"));
                            let metadata;
                            try {
                                fs.writeFileSync(path.join(folder, "file"), body, { flag: "wx", mode: 0o600 });
                                context?.turnSignal?.throwIfAborted();
                                metadata = await blobStore.uploadArtifactFromFile(sessionId, filename, path.join(folder, "file"), contentType, { pinned, sourceDetail: filename });
                            } finally {
                                fs.rmSync(folder, { recursive: true, force: true });
                            }
                            await announceArtifactChange(catalog, sessionId, metadata.filename, metadata.sha256);
                            return JSON.stringify({ success: true, sessionId, ...metadata, artifactLink: artifactUri(sessionId, metadata.filename) });
                        }
                        if (typeof sandboxArtifacts.readFile === "function") {
                            const filename = artifactDestinationName(params.filename, String(params.fromFile));
                            if (isOwnerOnlyArtifact(filename)) return ownerOnlyRefusal(filename);
                            const body: Buffer = await sandboxArtifacts.readFile(params.fromFile);
                            const metadata = await blobStore.uploadArtifact(
                                sessionId, filename, body, contentType,
                                { pinned, source: "file", sourceDetail: filename },
                            );
                            await announceArtifactChange(catalog, sessionId, metadata.filename, metadata.sha256);
                            return JSON.stringify({
                                success: true,
                                sessionId,
                                ...metadata,
                                artifactLink: artifactUri(sessionId, metadata.filename),
                            });
                        }
                        const roots = normalizeAuthorizedRoots(sandboxArtifacts);
                        if (roots.length === 0) return toolError("PATH_OUTSIDE_WORKDIR", NO_FOLDER_FOR_FILES);
                        let candidateFromFile = params.fromFile;
                        if (sandboxArtifacts.sandboxOs === "windows") {
                            const translated = translateWindowsSandboxPathForWorker(
                                candidateFromFile,
                                roots.map((r) => r.rootPath),
                            );
                            if (!translated.ok) {
                                return toolError("PATH_OUTSIDE_WORKDIR", translated.error);
                            }
                            candidateFromFile = translated.workerPath;
                        }
                        const matched = matchManagedCandidatePath(candidateFromFile, roots);
                        if (matched.error || !matched.match) {
                            return toolError("PATH_OUTSIDE_WORKDIR", matched.error || `Path is outside authorized roots: ${params.fromFile}`);
                        }
                        const opened = openManagedFileReadOnlyNoFollow(matched.match, {
                            windowsCaseCheck: sandboxArtifacts.sandboxOs === "windows",
                        });
                        if (opened.error || opened.fd === undefined) {
                            return toolError(opened.code || "PATH_OUTSIDE_WORKDIR", opened.error || `Cannot open file: ${params.fromFile}`);
                        }
                        let metadata;
                        try {
                            const filename = artifactDestinationName(params.filename, matched.match.logicalPath);
                            if (isOwnerOnlyArtifact(filename)) return ownerOnlyRefusal(filename);
                            const fdPath = `${PROC_SELF_FD_DIR}/${opened.fd}`;
                            metadata = typeof blobStore.uploadArtifactFromFile === "function"
                                ? await blobStore.uploadArtifactFromFile(
                                    sessionId, filename, fdPath, contentType,
                                    { pinned, sourceDetail: filename },
                                )
                                : await blobStore.uploadArtifact(
                                    sessionId, filename, fs.readFileSync(opened.fd), contentType,
                                    { pinned, source: "file", sourceDetail: filename },
                                );
                        } finally {
                            fs.closeSync(opened.fd);
                        }
                        await announceArtifactChange(catalog, sessionId, metadata.filename, metadata.sha256);
                        return JSON.stringify({
                            success: true,
                            sessionId,
                            ...metadata,
                            artifactLink: artifactUri(sessionId, metadata.filename),
                        });
                    }

                    if (context?.isManagedToolsSandbox === true) {
                        return toolError(
                            "WORKSPACE_UNAVAILABLE",
                            "Managed ToolsSandbox session is missing its ToolsSandbox artifact confinement context; refusing unguarded file read.",
                        );
                    }

                    const jailed = resolveJailedPath(params.fromFile, true, sessionFileRoots(context));
                    if (jailed.error) return toolError("PATH_OUTSIDE_WORKDIR", jailed.error);
                    // Review DSS-001, DS2-001: the name the store writes, after the path is resolved (a link's target names it,
                    // and a blank filename falls back to it).
                    const filename = artifactDestinationName(params.filename, jailed.path!);
                    if (isOwnerOnlyArtifact(filename)) return ownerOnlyRefusal(filename);
                    const metadata = await blobStore.uploadArtifactFromFile(
                        sessionId, filename, jailed.path!, contentType, { pinned },
                    );
                    await announceArtifactChange(catalog, sessionId, metadata.filename, metadata.sha256);
                    return JSON.stringify({
                        success: true,
                        sessionId,
                        ...metadata,
                        artifactLink: artifactUri(sessionId, metadata.filename),
                    });
                }

                if (params.fromArtifact) {
                    const from = params.fromArtifact;
                    const filename = artifactDestinationName(params.filename, String(from.filename));
                    if (isOwnerOnlyArtifact(filename)) return ownerOnlyRefusal(filename);
                    const refused = await identityRefusal(catalog, sessionId, from.sessionId, "write_artifact");
                    if (refused) return refused;
                    // Source session defaults to self: the canonical save-as
                    // ("copy my canvas.html to app-<name>.html") should not
                    // require the model to know its own session id.
                    // The store hashes the source bytes it read and compares them before it writes: a mismatch throws
                    // SHA_MISMATCH and leaves an existing destination as it was.
                    let metadata;
                    try {
                        metadata = await blobStore.copyArtifact(
                            from.sessionId || sessionId, from.filename, sessionId, filename,
                            { pinned, ...(from.expectedSha256 !== undefined ? { expectedSha256: from.expectedSha256 } : {}) },
                        );
                    } catch (err: any) {
                        if (err?.code === "SHA_MISMATCH") return toolError("SHA_MISMATCH", err.message, SHA_MISMATCH_HINT);
                        throw err;
                    }
                    if (from.expectedSha256 !== undefined && metadata.sha256 !== from.expectedSha256) {
                        // A store that ignores the option wrote the copy. It is not deleted (it may have replaced a
                        // file) and not announced.
                        return toolError(
                            "SHA_MISMATCH",
                            `Copied bytes hash ${metadata.sha256}, expected ${from.expectedSha256}. `
                                + "This store did not check the digest before it wrote; the copy was kept and not announced.",
                            SHA_MISMATCH_HINT,
                        );
                    }
                    await announceArtifactChange(catalog, sessionId, metadata.filename, metadata.sha256);
                    return JSON.stringify({
                        success: true,
                        sessionId,
                        ...metadata,
                        artifactLink: artifactUri(sessionId, metadata.filename),
                    });
                }

                const filename = artifactDestinationName(params.filename, null);
                if (!filename) {
                    return toolError(
                        "FILENAME_REQUIRED",
                        "filename is required when writing inline content.",
                    );
                }
                if (isOwnerOnlyArtifact(filename)) return ownerOnlyRefusal(filename);
                const metadata = await blobStore.uploadArtifact(
                    sessionId, filename, params.content!, contentType,
                    { encoding: params.encoding, pinned },
                );
                await announceArtifactChange(catalog, sessionId, metadata.filename, metadata.sha256);
                return JSON.stringify({
                    success: true,
                    sessionId,
                    ...metadata,
                    artifactLink: artifactUri(sessionId, metadata.filename),
                });
            } catch (err: any) {
                return toolError(err?.code || "ARTIFACT_WRITE_FAILED", err.message);
            }
        },
    });

    // ── read_artifact ──────────────────────────────────────────

    const readTool = defineTool("read_artifact", {
        description:
            "Read a session artifact (yours or another session's). Three modes: default returns text content " +
            "inline (bounded by maxBytes, use offset to page); `toFile` streams the artifact to a worker-local " +
            "path without the bytes entering the conversation (REQUIRED for large or binary artifacts you want " +
            "to process with bash); `metaOnly` returns just metadata (size, sha256, contentType) — use it to " +
            "verify provenance cheaply. Small binary artifacts can be read inline with encoding='base64'. " +
            "Inline pages return eof and nextOffset: read again with offset = nextOffset until eof is true " +
            "(truncated may stay true on the last page).",
        parameters: {
            type: "object" as const,
            properties: {
                sessionId: {
                    type: "string",
                    description: "The session that owns the artifact (your own session ID for your files).",
                },
                filename: { type: "string", description: "The artifact filename, e.g. 'report.md'." },
                metaOnly: {
                    type: "boolean",
                    description: "Return metadata only — no content transfer.",
                },
                manifestOnly: {
                    type: "boolean",
                    description:
                        "Return only the artifact's embedded CANVAS-APP-MANIFEST (name, description, "
                        + "responseContract, data/usage notes) — the cheap way to learn a stored canvas app's "
                        + "interface before draw_canvas({fromArtifact}). Never returns the document bytes.",
                },
                toFile: {
                    type: "string",
                    description:
                        "Write the artifact to this worker-local path instead of returning content. " +
                        "Zero context cost; works for any size and any content type.",
                },
                encoding: {
                    type: "string",
                    enum: ["utf-8", "base64"],
                    description: "Inline content encoding. 'base64' permits reading small binary artifacts inline.",
                },
                maxBytes: {
                    type: "number",
                    description: `Max bytes returned inline (default ${INLINE_READ_DEFAULT_BYTES}, hard cap ${INLINE_READ_MAX_BYTES}). Result sets truncated=true when the artifact is larger.`,
                },
                offset: {
                    type: "number",
                    description: "Byte offset for inline reads — page through large text artifacts.",
                },
            },
            required: ["sessionId", "filename"],
        },
        handler: async (params: {
            sessionId: string;
            filename: string;
            metaOnly?: boolean;
            manifestOnly?: boolean;
            toFile?: string;
            encoding?: "utf-8" | "base64";
            maxBytes?: number;
            offset?: number;
        }, context?: any) => {
            if (isOwnerOnlyArtifact(params.filename)) return ownerOnlyRefusal(params.filename);
            const refused = await identityRefusal(catalog, context?.durableSessionId, params.sessionId, "read_artifact");
            if (refused) return refused;
            if ([params.metaOnly, params.manifestOnly, params.toFile].filter(Boolean).length > 1) {
                return toolError(
                    "EXCLUSIVE_MODE",
                    "metaOnly, manifestOnly, and toFile are mutually exclusive.",
                    "Use metaOnly for metadata, manifestOnly for a canvas app's interface card, toFile to materialize bytes, or none for inline content.",
                );
            }

            try {
                if (params.manifestOnly) {
                    const text = await blobStore.downloadArtifactText(params.sessionId, params.filename);
                    const extraction = extractCanvasAppManifest(text);
                    // Same discipline as every other card surface: the contract
                    // is returned POST-normalizer (4 KB cap) or not at all — a
                    // 40 KB "contract" must not ride the cheap read into context.
                    let manifest = extraction.manifest;
                    let contractError;
                    if (manifest?.responseContract !== undefined) {
                        const normalized = normalizeCanvasResponseContract(manifest.responseContract);
                        const { responseContract: _raw, ...rest } = manifest;
                        manifest = normalized.contract ? { ...rest, responseContract: normalized.contract } : rest;
                        if (normalized.error) contractError = normalized.error;
                    }
                    return JSON.stringify({
                        success: true,
                        sessionId: params.sessionId,
                        filename: params.filename,
                        sizeBytes: Buffer.byteLength(text, "utf8"),
                        manifest,
                        ...(extraction.error ? { manifestError: extraction.error } : {}),
                        ...(contractError ? { manifestContractError: contractError } : {}),
                    });
                }

                if (params.metaOnly) {
                    const metadata = await blobStore.statArtifact(params.sessionId, params.filename);
                    if (!metadata) {
                        return toolError("ARTIFACT_NOT_FOUND", `Artifact not found: ${params.filename} in session ${params.sessionId}`);
                    }
                    return JSON.stringify({
                        success: true,
                        sessionId: params.sessionId,
                        ...metadata,
                        artifactLink: artifactUri(params.sessionId, metadata.filename),
                    });
                }

                if (params.toFile) {
                    const sandboxArtifacts = context?.toolsSandboxArtifacts;
                    if (sandboxArtifacts && sandboxArtifacts.bindingKind !== "null") {
                        if (process.platform !== "linux") return toolError("WORKSPACE_UNSUPPORTED", SANDBOXED_SESSION_HOST_MESSAGE);
                        // EVERY managed-session file write (including non-checkout
                        // folders like home/shared where checkoutRefs is empty) MUST check
                        // active membership and matching lifetime first.
                        const durableSessionIdForGate = context?.durableSessionId || sandboxArtifacts.holder?.sessionId || params.sessionId;
                        const refuseDetached = async () => {
                            if (typeof sandboxArtifacts.authority?.requireSessionSandboxBinding !== "function" || !durableSessionIdForGate) return null;
                            const liveBinding = await sandboxArtifacts.authority.requireSessionSandboxBinding(durableSessionIdForGate);
                            return liveBinding.membershipState !== "active"
                                || (sandboxArtifacts.holder?.lifetimeId && liveBinding.lifetimeId !== sandboxArtifacts.holder.lifetimeId)
                                ? toolError("SANDBOX_DETACHED", `Session "${durableSessionIdForGate}" sandbox membership is not active; refusing artifact write.`)
                                : null;
                        };
                        const detached = await refuseDetached();
                        if (detached) return detached;

                        // Managed session:
                        // 1. Validate path against authorized roots (open-time per-component O_NOFOLLOW).
                        // 2. Plan checkout writer reservations through resolveCheckoutWriterPlan
                        //    (refusing missing workspace, read-only folders, and unknown folders).
                        // 3. Download the artifact, then reserve the checkout leases.
                        // 4. Write atomically through /proc/self/fd O_NOFOLLOW (or control-channel writeFile).
                        // 5. Release leases on confirmed completion WITHOUT swallowing release errors;
                        //    a write that may still run keeps its lease until it is older than a write can take.
                        const inSandbox = await (sandboxArtifacts.sandboxFiles as SandboxSessionFiles | undefined)?.place(params.toFile);
                        if (inSandbox) {
                            // The agent's own shell writes it, with the rights and the locks of each other command. It wakes the sandbox.
                            const isLinux = sandboxArtifacts.sandboxOs === "linux";
                            const run = isLinux && inSandbox.path ? sandboxArtifacts.shellForFile?.(context) : null;
                            if (!run) {
                                return toolError(WORKSPACE_FILE_ERROR_CODES.READ_ONLY, "This folder is only in the sandbox, and "
                                    + (!isLinux ? "this tool cannot write there" : inSandbox.path ? "you have no shell tool here that writes there" : "the path must name a file in it")
                                    + ". Nothing was written. Use a folder that is not only in the sandbox.");
                            }
                            const refuseLarge = (bytes: number) => (bytes > MAX_FILE_INTO_SANDBOX_BYTES
                                ? toolError(WORKSPACE_FILE_ERROR_CODES.TOO_LARGE, `This folder is only in the sandbox, and there toFile writes at most ${MAX_FILE_INTO_SANDBOX_BYTES / (1024 * 1024)} MB. `
                                    + `The artifact has ${bytes} bytes. Nothing was written. Use a folder that is not only in the sandbox.`)
                                : null);
                            const tooLarge = refuseLarge((await blobStore.statArtifact(params.sessionId, params.filename))?.sizeBytes ?? 0);
                            if (tooLarge) return tooLarge;
                            const { body, ...metadata } = await blobStore.downloadArtifact(params.sessionId, params.filename);
                            // The download can take long.
                            context?.turnSignal?.throwIfAborted();
                            const refused = refuseLarge(body.length) ?? await refuseDetached();
                            if (refused) return refused;
                            try {
                                await writeFileToSandbox({
                                    path: inSandbox.file, content: body, os: "linux", run,
                                    callKey: JSON.stringify([durableSessionIdForGate, context?.turnIndex ?? null, context?.toolCallId ?? null, "artifact"]),
                                });
                            } catch (error: any) {
                                if (context?.turnSignal?.aborted) throw error;
                                return toolError(WORKSPACE_FILE_ERROR_CODES.IO, `toFile into the sandbox: ${String(error?.message ?? error).replace(/\.$/, "")}.`);
                            }
                            return JSON.stringify({
                                success: true, sessionId: params.sessionId, path: inSandbox.file, ...metadata,
                                sha256: metadata.sha256 || crypto.createHash("sha256").update(body).digest("hex"),
                                artifactLink: artifactUri(params.sessionId, metadata.filename),
                            });
                        }
                        const roots = normalizeAuthorizedRoots(sandboxArtifacts);
                        if (roots.length === 0) return toolError("PATH_OUTSIDE_WORKDIR", NO_FOLDER_FOR_FILES);
                        let candidateToFile = params.toFile;
                        if (sandboxArtifacts.sandboxOs === "windows") {
                            const translated = translateWindowsSandboxPathForWorker(
                                candidateToFile,
                                roots.map((r) => r.rootPath),
                            );
                            if (!translated.ok) {
                                return toolError("PATH_OUTSIDE_WORKDIR", translated.error);
                            }
                            candidateToFile = translated.workerPath;
                        }
                        const matched = matchManagedCandidatePath(candidateToFile, roots);
                        if (matched.error || !matched.match) {
                            return toolError("PATH_OUTSIDE_WORKDIR", matched.error || `Path is outside authorized roots: ${params.toFile}`);
                        }
                        const match = matched.match;
                        if (sandboxArtifacts.sandboxOs === "windows" && typeof sandboxArtifacts.writeFile === "function") {
                            const caseCheck = verifyWindowsSandboxWorkerPathCase(match.rootPath, match.parts);
                            if (!caseCheck.ok) {
                                return toolError("PATH_OUTSIDE_WORKDIR", caseCheck.error);
                            }
                        }

                        let checkoutRefs: string[] = [];
                        const workspace = sandboxArtifacts.workspace as ToolsSandboxWorkspace | undefined;
                        if (workspace) {
                            const folderName = match.folderName
                                ?? workspace.workingDirectory?.folder
                                ?? "";
                            const plan = resolveCheckoutWriterPlan(workspace, {
                                kind: "portal_file_write",
                                folder: folderName,
                                path: match.parts.join("/"),
                            });
                            if (!plan.ok) {
                                return toolError(plan.code, plan.message);
                            }
                            checkoutRefs = plan.checkoutRefs;
                        } else if (typeof sandboxArtifacts.resolveCheckoutForPath === "function") {
                            const single = sandboxArtifacts.resolveCheckoutForPath(match.logicalPath);
                            if (typeof single === "string" && single.length > 0) checkoutRefs = [single];
                        } else {
                            return toolError(
                                "WORKSPACE_UNAVAILABLE",
                                "Managed session has no workspace descriptor; refusing unguarded artifact file write.",
                            );
                        }

                        const needsLease = checkoutRefs.length > 0;
                        if (needsLease && !sandboxArtifacts.writerLeases) {
                            return toolError(
                                "WORKSPACE_UNAVAILABLE",
                                "Managed checkout write requires a writerLeases store; refusing unguarded artifact write.",
                            );
                        }

                        // The download can take long, and nobody waits for it: a file that a person saves meanwhile is newer than this request.
                        const expected = typeof sandboxArtifacts.writeFile === "function" ? null : await managedFileVersion(match);

                        // Download the artifact BEFORE reserving any writer lease so a
                        // missing artifact (plain Error / BlobNotFound) or blob-read error NEVER
                        // reserves a lease, and changes no lease.
                        const downloadResult = await blobStore.downloadArtifact(params.sessionId, params.filename);

                        // Worker-local atomic O_NOFOLLOW file writes are NOT remote
                        // sandbox `invoke` calls, so we guard them directly with a checkout writer
                        // lease (no fabricated `startId: "artifact-control"` row in `managed_tool_calls`).
                        let leaseHolder: any = null;
                        const durableSessionId = context?.durableSessionId || params.sessionId;
                        if (needsLease) {
                            const rawCallId = sandboxArtifacts.callId ?? context?.toolCallId;
                            const callId = typeof rawCallId === "string" && rawCallId.trim().length > 0
                                ? deriveManagedArtifactCallId(durableSessionId, rawCallId.trim())
                                : deriveManagedArtifactCallId(
                                    durableSessionId,
                                    `legacy:${params.sessionId}:${params.filename}:${match.logicalPath}`,
                                );
                            const ownerPrefix = typeof sandboxArtifacts.holder?.ownerId === "string" && sandboxArtifacts.holder.ownerId.trim().length > 0
                                ? `${sandboxArtifacts.holder.ownerId.trim()}|`
                                : "";
                            const holderId = `${ownerPrefix}${callId}:1:${crypto.randomUUID().slice(0, 12)}`;
                            // Control-side worker file writes ALWAYS reserve as
                            // role='control' so they never share a checkout row with journaled agent calls.
                            leaseHolder = {
                                ...sandboxArtifacts.holder,
                                role: "control",
                                holderId,
                                callId,
                            };
                            const leaseRes = await sandboxArtifacts.writerLeases.reserve({ checkoutRefs, holder: leaseHolder });
                            if (!leaseRes.ok) {
                                return toolError(
                                    "WORKSPACE_BUSY",
                                    leaseRes.message || `Checkout ${checkoutRefs.join(", ")} is currently reserved by another writer.`,
                                );
                            }
                        }

                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla LookAtLock
                        const renewArtifactLease = () => sandboxArtifacts.writerLeases.transition({ checkoutRefs, holder: leaseHolder, state: "active" });
                        const assertArtifactLeaseStillHeld = async (): Promise<void> => {
                            if (needsLease) await assertOwnLock(renewArtifactLease, checkoutRefs);
                        };

                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla EndSave
                        // Releases the lease of a write that has ended, however it ended. After three tries it ends by its time.
                        const releaseArtifactLease = async (committed = false): Promise<void> => {
                            if (!needsLease || !leaseHolder || checkoutRefs.length === 0) return;
                            const attempt = async (): Promise<boolean> => {
                                await sandboxArtifacts.writerLeases.release({ checkoutRefs, holder: leaseHolder, proof: "call_exited" });
                                return true;
                            };
                            let lastErr: unknown = null;
                            for (const delay of [0, 100, 250]) {
                                if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                                try {
                                    if (await attempt()) return;
                                } catch (err) {
                                    lastErr = err;
                                }
                            }
                            // The file is there, but the caller must not read a success while the folder stays locked.
                            if (committed) throw lastErr;
                        };

                        let running: Promise<void> | undefined;
                        const stopRenewal = needsLease ? keepLockYoung(renewArtifactLease) : () => {};
                        try {
                            if (typeof sandboxArtifacts.writeFile === "function") {
                                await assertArtifactLeaseStillHeld();
                                await sandboxArtifacts.writeFile(params.toFile, downloadResult.body);
                            } else {
                                const written = await writeManagedFile(match, downloadResult.body, {
                                    beforeCommit: needsLease ? assertArtifactLeaseStillHeld : undefined,
                                    windowsCaseCheck: sandboxArtifacts.sandboxOs === "windows",
                                    expected,
                                });
                                if (written.error) {
                                    if (written.commitFenceRejected || written.code === WORKSPACE_FILE_ERROR_CODES.CONFLICT) {
                                        await releaseArtifactLease();
                                        return toolError(written.commitFenceRejected ? "WORKSPACE_BUSY" : WORKSPACE_FILE_ERROR_CODES.CONFLICT, written.error);
                                    }
                                    if (written.code === "PATH_OUTSIDE_WORKDIR") {
                                        await releaseArtifactLease(written.writeCommitted === true);
                                        return toolError("PATH_OUTSIDE_WORKDIR", written.error);
                                    }
                                    const writeErr: any = new Error(written.error);
                                    writeErr.code = written.code || "PATH_OUTSIDE_WORKDIR";
                                    throw writeErr;
                                }
                            }
                        } catch (writeErr: any) {
                            if (writeErr?.commitFenceRejected === true) {
                                await releaseArtifactLease();
                                return toolError("WORKSPACE_BUSY", writeErr.message || "Writer lease lost before commit.");
                            }
                            // A process that does not end when it is killed can still write. It keeps its lock until its end.
                            if (writeErr?.waitForChildExit) {
                                running = writeErr.waitForChildExit;
                                void running!.finally(stopRenewal).then(() => releaseArtifactLease()).catch(() => {});
                            } else if (writeErr?.writerEndedConfirmed !== false) await releaseArtifactLease();
                            if (writeErr?.code === WORKSPACE_FILE_ERROR_CODES.TIMEOUT) writeErr.message += ". The file may still be written. Look at it before you try again";
                            throw writeErr;
                        } finally {
                            if (!running) stopRenewal();
                        }

                        // TLA+: docs/formal/tools-sandbox/ToolsSandboxSaveLock.tla EndSave
                        await releaseArtifactLease(true);

                        const { body: _body, ...metadata } = downloadResult;
                        return JSON.stringify({
                            success: true,
                            sessionId: params.sessionId,
                            path: match.logicalPath,
                            ...metadata,
                            sha256: metadata.sha256 || crypto.createHash("sha256").update(downloadResult.body).digest("hex"),
                            artifactLink: artifactUri(params.sessionId, metadata.filename),
                        });
                    }

                    if (context?.isManagedToolsSandbox === true) {
                        return toolError(
                            "WORKSPACE_UNAVAILABLE",
                            "Managed ToolsSandbox session is missing its ToolsSandbox artifact confinement context; refusing unguarded file write.",
                        );
                    }

                    // Worker ({ kind: "null" }) path: non-sandbox sessions only.
                    // Checked before the download (fail fast) and again when the bytes are written (writeJailedFile).
                    const jailed = resolveJailedPath(params.toFile, false, sessionFileRoots(context));
                    if (jailed.error) return toolError("PATH_OUTSIDE_WORKDIR", jailed.error);
                    const result = await blobStore.downloadArtifact(params.sessionId, params.filename);
                    const written = writeJailedFile(params.toFile, result.body, sessionFileRoots(context));
                    if (written.error) return toolError("PATH_OUTSIDE_WORKDIR", written.error);
                    const { body: _body, ...metadata } = result;
                    return JSON.stringify({
                        success: true,
                        sessionId: params.sessionId,
                        path: written.path,
                        ...metadata,
                        sha256: metadata.sha256 || crypto.createHash("sha256").update(result.body).digest("hex"),
                        artifactLink: artifactUri(params.sessionId, metadata.filename),
                    });
                }

                const result = await blobStore.downloadArtifact(params.sessionId, params.filename);
                const encoding = params.encoding || "utf-8";
                if (result.isBinary && encoding !== "base64") {
                    return JSON.stringify({
                        error: "ARTIFACT_IS_BINARY",
                        message: `Artifact '${params.filename}' is binary (${result.contentType}, ${result.sizeBytes} bytes) and cannot be returned as text.`,
                        hint: "Use toFile to materialize it on the worker filesystem, or encoding='base64' if it is small enough to inspect inline.",
                        contentType: result.contentType,
                        sizeBytes: result.sizeBytes,
                    });
                }

                const maxBytes = Math.min(
                    Math.max(1, Math.floor(params.maxBytes ?? INLINE_READ_DEFAULT_BYTES)),
                    INLINE_READ_MAX_BYTES,
                );
                const offset = Math.max(0, Math.floor(params.offset ?? 0));
                const slice = result.body.subarray(offset, offset + maxBytes);
                const truncated = offset > 0 || offset + slice.length < result.body.length;
                const endOffset = offset + slice.length;
                const eof = endOffset >= result.body.length;
                const { body: _body, ...metadata } = result;
                return JSON.stringify({
                    success: true,
                    sessionId: params.sessionId,
                    ...metadata,
                    sha256: metadata.sha256 || crypto.createHash("sha256").update(result.body).digest("hex"),
                    content: slice.toString(encoding === "base64" ? "base64" : "utf8"),
                    truncated,
                    eof,
                    nextOffset: eof ? null : endOffset,
                    ...(truncated ? { range: { offset, length: slice.length } } : {}),
                    artifactLink: artifactUri(params.sessionId, metadata.filename),
                });
            } catch (err: any) {
                return toolError(err?.code || "ARTIFACT_READ_FAILED", err.message);
            }
        },
    });

    // ── list_artifacts ─────────────────────────────────────────

    const listTool = defineTool("list_artifacts", {
        description:
            "List all artifact files in a session's storage folder, with full metadata " +
            "(sizeBytes, contentType, sha256, pinned). Returns filenames that can be read " +
            "with `read_artifact`.",
        parameters: {
            type: "object" as const,
            properties: {
                sessionId: {
                    type: "string",
                    description:
                        "The session ID to list artifacts for. " +
                        "Omit or leave empty to list your own session's artifacts.",
                },
            },
            required: [],
        },
        handler: async (params: { sessionId?: string }, context: any) => {
            const targetId = params.sessionId || context?.durableSessionId;
            if (!targetId) {
                return toolError("NO_SESSION_CONTEXT", "No session ID provided or available from context.");
            }
            const refused = await identityRefusal(catalog, context?.durableSessionId, targetId, "list_artifacts");
            if (refused) return refused;

            try {
                const files = await blobStore.listArtifacts(targetId);
                return JSON.stringify({
                    success: true,
                    sessionId: targetId,
                    files,
                    filenames: files.map((file) => file.filename),
                    count: files.length,
                });
            } catch (err: any) {
                return toolError(err?.code || "ARTIFACT_LIST_FAILED", err.message);
            }
        },
    });

    // Mark all three artifact tools as explicit trusted-control operations so
    // managed sessions admit them on the worker (subject to grants) rather than
    // refusing them as unclassified registered tools.
    Object.assign(writeTool, { sandboxTrustedControl: true });
    Object.assign(readTool, { sandboxTrustedControl: true });
    Object.assign(listTool, { sandboxTrustedControl: true });

    return [writeTool, readTool, listTool];
}

/** PilotSwarm built-ins: they run as the default identity, callable from it unless toolScopeOverrides says otherwise (identity-registry.ts). */
export function createArtifactTools(...args: Parameters<typeof createArtifactToolsUnscoped>): ReturnType<typeof createArtifactToolsUnscoped> {
    return declareBuiltinToolIdentities(createArtifactToolsUnscoped(...args));
}
