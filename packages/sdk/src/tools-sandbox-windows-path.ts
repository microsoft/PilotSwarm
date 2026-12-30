/**
 * Strict, single reversible path mapping between Worker POSIX paths and Windows
 * ToolsSandbox `C:\...` paths for Worker-side file tools (`write_artifact`,
 * `read_artifact`, `load_skill`, `load_agent`) when `sandboxOs === "windows"`.
 *
 * Reversible mapping rule:
 *   Worker POSIX `/a/b/c`  <--->  Windows sandbox `C:\a\b\c`
 *
 * Security & cross-OS invariants:
 * - Rejects overlapping or case-colliding declared Worker roots (each path maps to at most one root).
 * - Rejects UNC (`\\server\share`, `//server/share`) and Win32 device forms (`\\?\`, `\\.\`).
 * - Accepts drive `C:\` / `c:\` (and `C:/` / `c:/`), matching declared mount-point prefixes
 *   segment-by-segment with ASCII-only case folding and rebuilding them with Worker casing;
 *   rejects non-ASCII case differences in the mount-point prefix, other drives (`D:\...`),
 *   drive-relative paths (`C:foo`), and backslash paths outside `C:\`.
 * - Rejects `.` / `..` segments, empty segments (`\\` / `//`), reserved Win32 device
 *   names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0`–`COM9`, `LPT0`–`LPT9`,
 *   superscript `COM¹²³` / `LPT¹²³`, with or without extensions or spaces before the dot),
 *   trailing dots or spaces, control characters, and illegal Windows filename characters
 *   (`< > : " | ? *`) for BOTH `C:\`/`C:/` and POSIX inputs on Windows sandboxes.
 * - `verifyWindowsSandboxDirFdCase` and `verifyWindowsSandboxWorkerPathCase` verify every
 *   directory/file component case-exactly through pinned directory file descriptors
 *   (`O_NOFOLLOW`), and refuse ambiguous case whenever two entries differ only by case.
 * - Never widens declared Worker roots; retains root, read-only, O_NOFOLLOW, and
 *   writable-checkout lease checks (checkout writer leases cover writable checkouts
 *   only, never home or non-checkout folders).
 */
import fs from "node:fs";
import path from "node:path";

export type TranslateWindowsSandboxPathResult =
    | { readonly ok: true; readonly workerPath: string; readonly translated: boolean }
    | { readonly ok: false; readonly error: string };

export interface TranslateWindowsSandboxPathOptions {
    /** Allow a single trailing `\` or `/` (for directory inputs such as `load_skill`). */
    readonly allowTrailingSeparator?: boolean;
}

// Covers CON, PRN, AUX, NUL, CONIN$, CONOUT$, COM0-COM9, LPT0-LPT9, superscript
// COM¹/COM²/COM³/LPT¹/LPT²/LPT³, and legacy Win32 forms with spaces before the dot (e.g. "NUL .txt").
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?: *\.|$)/i;
const WINDOWS_ILLEGAL_SEGMENT_CHARS_RE = /[\x00-\x1f<>:"|?*]/;
const WINDOWS_SHORT_NAME_RE = /~\d/;

const PROC_SELF_FD_DIR = "/proc/self/fd";
const O_CLOEXEC = (fs.constants as Record<string, number>).O_CLOEXEC ?? 0;
const O_DIRECTORY = (fs.constants as Record<string, number>).O_DIRECTORY ?? 0;
const O_NOFOLLOW = (fs.constants as Record<string, number>).O_NOFOLLOW ?? 0;

/** ASCII-only case folding (`A-Z` -> `a-z`) so string length never changes. */
function asciiLower(s: string): string {
    return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function segmentsUnicodeCaseEqual(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();
}

function splitNormalizedWorkerRoot(normalizedRoot: string): string[] {
    if (normalizedRoot === "/") return [];
    return normalizedRoot.slice(1).split("/");
}

function normalizeDeclaredWorkerRoots(allowedWorkerRoots: readonly string[]): string[] {
    const out: string[] = [];
    for (const raw of allowedWorkerRoots) {
        if (typeof raw !== "string" || raw.length === 0) continue;
        const norm = path.posix.normalize(raw);
        if (!norm.startsWith("/")) continue;
        const trimmed = norm.length > 1 && norm.endsWith("/") ? norm.slice(0, -1) : norm;
        if (!out.includes(trimmed)) out.push(trimmed);
    }
    return out;
}

function isSegmentPrefixCaseInsensitive(
    pathSegments: readonly string[],
    rootSegments: readonly string[],
): boolean {
    if (pathSegments.length < rootSegments.length) return false;
    for (let i = 0; i < rootSegments.length; i += 1) {
        if (asciiLower(pathSegments[i]) === asciiLower(rootSegments[i])) continue;
        if (segmentsUnicodeCaseEqual(pathSegments[i], rootSegments[i])) continue;
        return false;
    }
    return true;
}

type MatchWorkerRootResult =
    | { readonly status: "matched"; readonly workerPath: string }
    | { readonly status: "non_ascii_case_diff"; readonly root: string; readonly segment: string; readonly expected: string }
    | { readonly status: "outside" };

/**
 * Match a candidate's path segments against declared Worker roots segment
 * by segment using ASCII-only case folding, refusing non-ASCII case differences
 * in the mount-point prefix, and rebuilding from segment counts (never character offsets).
 */
function matchAndRebuildWorkerRootSegments(
    rawSegments: readonly string[],
    roots: readonly string[],
): MatchWorkerRootResult {
    let nonAsciiMismatch: { root: string; segment: string; expected: string } | null = null;
    for (const root of roots) {
        const rootSegs = splitNormalizedWorkerRoot(root);
        if (rawSegments.length < rootSegs.length) continue;
        let allAsciiMatch = true;
        let allUnicodeMatch = true;
        let firstNonAsciiIdx = -1;
        for (let i = 0; i < rootSegs.length; i += 1) {
            if (asciiLower(rawSegments[i]) === asciiLower(rootSegs[i])) continue;
            allAsciiMatch = false;
            if (segmentsUnicodeCaseEqual(rawSegments[i], rootSegs[i])) {
                if (firstNonAsciiIdx < 0) firstNonAsciiIdx = i;
            } else {
                allUnicodeMatch = false;
                break;
            }
        }
        if (allAsciiMatch) {
            const tailSegments = rawSegments.slice(rootSegs.length);
            const rebuiltSegments = [...rootSegs, ...tailSegments];
            const workerPath = rebuiltSegments.length === 0 ? "/" : `/${rebuiltSegments.join("/")}`;
            return { status: "matched", workerPath };
        }
        if (allUnicodeMatch && firstNonAsciiIdx >= 0 && !nonAsciiMismatch) {
            nonAsciiMismatch = {
                root,
                segment: rawSegments[firstNonAsciiIdx],
                expected: rootSegs[firstNonAsciiIdx],
            };
        }
    }
    if (nonAsciiMismatch) {
        return { status: "non_ascii_case_diff", ...nonAsciiMismatch };
    }
    return { status: "outside" };
}

/**
 * Reject overlapping or case-colliding declared Worker roots (e.g. `/ws/git`
 * and `/ws/git/repo`, or `/ws/git/Box` and `/ws/git/box`) so every path
 * resolves to one unambiguous mount root.
 */
export function findOverlappingWorkerRoots(allowedWorkerRoots: readonly string[]): [string, string] | null {
    const roots = normalizeDeclaredWorkerRoots(allowedWorkerRoots);
    const segLists = roots.map(splitNormalizedWorkerRoot);
    for (let i = 0; i < roots.length; i += 1) {
        for (let j = i + 1; j < roots.length; j += 1) {
            if (
                isSegmentPrefixCaseInsensitive(segLists[j], segLists[i])
                || isSegmentPrefixCaseInsensitive(segLists[i], segLists[j])
            ) {
                return [roots[i], roots[j]];
            }
        }
    }
    return null;
}

function validateWindowsPathSegments(
    candidate: string,
    segments: readonly string[],
): string | null {
    for (const seg of segments) {
        if (seg === "") {
            return `Windows sandbox path "${candidate}" must be normalized with no empty segments or unexpected trailing separator.`;
        }
        if (seg === "." || seg === "..") {
            return `Windows sandbox path "${candidate}" must be normalized with no "." or ".." segments.`;
        }
        if (seg.endsWith(".") || seg.endsWith(" ")) {
            return `Windows sandbox path "${candidate}" contains a segment "${seg}" ending with a trailing dot or space, which is forbidden on Windows.`;
        }
        if (WINDOWS_ILLEGAL_SEGMENT_CHARS_RE.test(seg)) {
            return `Windows sandbox path "${candidate}" contains illegal Windows filename characters in segment "${seg}".`;
        }
        if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
            return `Windows sandbox path "${candidate}" contains reserved Windows device name "${seg}".`;
        }
        if (WINDOWS_SHORT_NAME_RE.test(seg)) {
            return `Windows sandbox path "${candidate}" contains 8.3 short-name segment "${seg}", which is refused.`;
        }
    }
    return null;
}

/**
 * Forward half of the reversible path mapping: map a normalized Worker POSIX
 * path (`/ws/git/x`) to its Windows sandbox path (`C:\ws\git\x`).
 */
export function workerPathToWindowsSandboxPath(workerPath: string): string {
    if (typeof workerPath !== "string" || !workerPath.startsWith("/") || workerPath.includes("\0") || workerPath.includes("\\")) {
        throw new Error(`Invalid Worker POSIX path for Windows sandbox mapping: ${String(workerPath)}`);
    }
    const norm = path.posix.normalize(workerPath);
    if (!norm.startsWith("/")) {
        throw new Error(`Worker path must remain absolute after normalization: ${workerPath}`);
    }
    return `C:${norm.replace(/\//g, "\\")}`;
}

/**
 * Reverse half of the reversible path mapping: translate a candidate path from
 * a Windows ToolsSandbox into a Worker POSIX path (for `C:\` / `C:/`), and
 * validate Windows-safe segment rules and disjoint Worker roots for all paths
 * passed to Worker file tools on a Windows sandbox.
 */
export function translateWindowsSandboxPathForWorker(
    candidate: string,
    allowedWorkerRoots: readonly string[],
    opts?: TranslateWindowsSandboxPathOptions,
): TranslateWindowsSandboxPathResult {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) {
        return { ok: false, error: `Invalid Windows sandbox file path: ${String(candidate)}` };
    }

    const roots = normalizeDeclaredWorkerRoots(allowedWorkerRoots);
    const overlap = findOverlappingWorkerRoots(roots);
    if (overlap) {
        return {
            ok: false,
            error: `Windows sandbox declared Worker roots overlap ("${overlap[0]}" and "${overlap[1]}"); refusing ambiguous mount translation.`,
        };
    }

    // Refuse UNC and Win32 device paths (`\\server\share`, `\\?\...`, `\\.\...`, `//server/share`).
    if (candidate.startsWith("\\\\") || candidate.startsWith("//")) {
        return {
            ok: false,
            error: `Windows sandbox UNC or device paths are not allowed by Worker file tools: ${candidate}`,
        };
    }

    // Check for any Windows drive prefix (`[A-Za-z]:`).
    // Windows containers lowercase mount target paths (e.g. `c:\ws\git\sandboxes\box-42\cart`),
    // so accept drive `C` or `c` and match the declared mount-point prefix case-insensitively,
    // then rebuild the prefix with the Worker's exact casing while keeping the remainder verbatim.
    if (/^[A-Za-z]:/.test(candidate)) {
        const drive = candidate[0];
        const sep = candidate[2];
        if (drive !== "C" && drive !== "c") {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" uses an unsupported drive; only C:\\ or C:/ paths inside the declared Worker roots are allowed.`,
            };
        }
        if (sep !== "\\" && sep !== "/") {
            return {
                ok: false,
                error: `Windows sandbox drive-relative path "${candidate}" is not allowed; use a full C:\\ or C:/ path inside the declared Worker roots.`,
            };
        }

        const rest = candidate.slice(3);
        if (rest.length === 0) {
            return {
                ok: false,
                error: `Windows sandbox drive root "${candidate}" is outside the allowed Worker roots.`,
            };
        }

        const rawSegments = rest.split(/[\\/]/);
        if (opts?.allowTrailingSeparator === true && rawSegments.length > 1 && rawSegments[rawSegments.length - 1] === "") {
            rawSegments.pop();
        }
        if (rawSegments.length === 0) {
            return {
                ok: false,
                error: `Windows sandbox drive root "${candidate}" is outside the allowed Worker roots.`,
            };
        }
        const segErr = validateWindowsPathSegments(candidate, rawSegments);
        if (segErr) return { ok: false, error: segErr };

        const rawWorkerPath = `/${rawSegments.join("/")}`;
        if (roots.length === 0) {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" cannot be translated because no declared Worker roots are available.`,
            };
        }
        const matched = matchAndRebuildWorkerRootSegments(rawSegments, roots);
        if (matched.status === "non_ascii_case_diff") {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" has a non-ASCII case difference in mount-point segment "${matched.segment}" (expected "${matched.expected}" for root "${matched.root}").`,
            };
        }
        if (matched.status !== "matched") {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" maps to "${rawWorkerPath}", which is outside the declared Worker roots (${roots.join(", ")}).`,
            };
        }
        return { ok: true, workerPath: matched.workerPath, translated: true };
    }

    // Refuse any other backslash-containing Windows-form path (e.g. `\ws\git\x` or `foo\bar`).
    if (candidate.includes("\\")) {
        return {
            ok: false,
            error: `Windows sandbox path "${candidate}" uses backslashes without a C:\\ prefix; pass either a full C:\\ path inside the declared Worker roots or a POSIX Worker path.`,
        };
    }

    // For POSIX-form inputs on a Windows sandbox, still validate segments so
    // Windows-illegal names, reserved device names, trailing dots/spaces, and
    // traversal segments cannot slip through to SMB mounts.
    const posixIsAbs = candidate.startsWith("/");
    const posixRaw = (posixIsAbs ? candidate.slice(1) : candidate).split("/");
    if (opts?.allowTrailingSeparator === true && posixRaw.length > 1 && posixRaw[posixRaw.length - 1] === "") {
        posixRaw.pop();
    }
    const posixErr = validateWindowsPathSegments(candidate, posixRaw);
    if (posixErr) return { ok: false, error: posixErr };

    if (posixIsAbs) {
        if (roots.length === 0) {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" cannot be validated because no declared Worker roots are available.`,
            };
        }
        const rawWorkerPath = `/${posixRaw.join("/")}`;
        const matched = matchAndRebuildWorkerRootSegments(posixRaw, roots);
        if (matched.status === "non_ascii_case_diff") {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" has a non-ASCII case difference in mount-point segment "${matched.segment}" (expected "${matched.expected}" for root "${matched.root}").`,
            };
        }
        if (matched.status !== "matched") {
            return {
                ok: false,
                error: `Windows sandbox path "${candidate}" is outside the declared Worker roots (${roots.join(", ")}).`,
            };
        }
        return { ok: true, workerPath: matched.workerPath, translated: matched.workerPath !== rawWorkerPath };
    }

    return { ok: true, workerPath: candidate, translated: false };
}

/**
 * Verify Windows-safe case rules for a single path component `segment`
 * directly inside an ALREADY-OPENED directory file descriptor `dirFd` (via
 * `/proc/self/fd/<dirFd>`). Used inline during per-component `O_NOFOLLOW`
 * walks so no separate pre-pass path traversal or symlink following occurs,
 * and after file/directory creation to detect concurrent case collisions.
 */
export function verifyWindowsSandboxDirFdCase(
    dirFd: number,
    segment: string,
    dirLabel?: string,
): { readonly ok: true; readonly exists: boolean } | { readonly ok: false; readonly error: string } {
    const label = dirLabel || `fd:${dirFd}`;
    let entries: string[];
    try {
        entries = fs.readdirSync(`${PROC_SELF_FD_DIR}/${dirFd}`);
    } catch (err: any) {
        return {
            ok: false,
            error: `Windows sandbox case verification failed reading directory "${label}": ${err?.message ?? String(err)}`,
        };
    }

    const segLower = segment.toLowerCase();
    const ciMatches = entries.filter((entry) => entry.toLowerCase() === segLower);
    if (ciMatches.length > 1) {
        ciMatches.sort();
        return {
            ok: false,
            error: `Windows sandbox path is ambiguous in "${label}": multiple entries differ only by case (${ciMatches.join(", ")}).`,
        };
    }
    if (ciMatches.length === 1 && ciMatches[0] !== segment) {
        return {
            ok: false,
            error: `Windows sandbox path component "${segment}" does not match existing entry "${ciMatches[0]}" case-exactly in "${label}".`,
        };
    }
    return { ok: true, exists: ciMatches.length === 1 };
}

/**
 * Walk every existing path component from `rootPath` along `relativeParts` on
 * the Linux Worker filesystem directory-fd by directory-fd with `O_NOFOLLOW`
 * and enforce Windows-safe case rules:
 *  - Refuses ambiguous case when two or more entries in a directory differ only by case.
 *  - Refuses case mismatches when an existing entry matches case-insensitively with
 *    different casing (e.g. `out.txt` exists when caller asks for `Out.txt`).
 *  - Refuses symlinks on any traversed directory component (`O_NOFOLLOW`).
 *  - Stops cleanly once a non-existent suffix is reached (allowing creation of new
 *    files/subdirectories whose names already passed segment validation).
 */
export function verifyWindowsSandboxWorkerPathCase(
    rootPath: string,
    relativeParts: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
    if (!rootPath || relativeParts.length === 0) return { ok: true };
    const resolvedRoot = path.resolve(rootPath);
    const hasProcFdWalk = Boolean(O_DIRECTORY && O_NOFOLLOW && fs.existsSync(PROC_SELF_FD_DIR));
    if (!hasProcFdWalk) {
        return {
            ok: false,
            error: "Windows sandbox case verification requires /proc/self/fd, O_DIRECTORY, and O_NOFOLLOW.",
        };
    }
    let dirFd: number;
    try {
        dirFd = fs.openSync(resolvedRoot, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    } catch (err: any) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
            return { ok: true };
        }
        return {
            ok: false,
            error: `Windows sandbox case verification failed opening root directory "${resolvedRoot}": ${err?.message ?? String(err)}`,
        };
    }
    let currentDir = resolvedRoot;
    try {
        for (let i = 0; i < relativeParts.length; i += 1) {
            const seg = relativeParts[i];
            const check = verifyWindowsSandboxDirFdCase(dirFd, seg, currentDir);
            if (!check.ok) return check;
            if (!check.exists) {
                // Tail does not exist yet; ancestor components matched case-exactly.
                return { ok: true };
            }
            if (i < relativeParts.length - 1) {
                let nextFd: number;
                try {
                    nextFd = fs.openSync(
                        `${PROC_SELF_FD_DIR}/${dirFd}/${seg}`,
                        fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                    );
                } catch (err: any) {
                    if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
                        return {
                            ok: false,
                            error: `Windows sandbox path traverses a symlink or non-directory component "${seg}" in "${currentDir}".`,
                        };
                    }
                    if (err?.code === "ENOENT") {
                        return { ok: true };
                    }
                    return {
                        ok: false,
                        error: `Windows sandbox case verification failed opening directory "${path.join(currentDir, seg)}": ${err?.message ?? String(err)}`,
                    };
                }
                try { fs.closeSync(dirFd); } catch {}
                dirFd = nextFd;
                currentDir = path.join(currentDir, seg);
            }
        }
        return { ok: true };
    } finally {
        try { fs.closeSync(dirFd); } catch {}
    }
}
