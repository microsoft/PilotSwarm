/**
 * The canvas-artifact bridge: a canvas page reads its own session's text artifacts, and hears when one changes.
 *
 * A page posts `{ type: "canvas-artifact", id, op, ... }` to the portal:
 *   - `op: "read", filename`: answers `{ filename, text, sha256, sizeBytes }`. Allowed from the staging frame too.
 *   - `op: "watch"`: answers `{ watching: true }`; afterwards the page gets `{ type: "canvas-artifact-change",
 *     filename, sha256 }` for each file already known and for each later change. Live frame only (NOT_READY before).
 * Answers are `{ type: "canvas-artifact-result", id, ok, result }` or `{ ..., ok: false, error, code }`.
 *
 * The session is always the frame's own: a `sessionId` in the message is ignored. The server checks session:read on
 * every read, so whoever may see the session may read its artifacts, never more. Browser-safe: no Node APIs.
 */

import { isOwnerOnlyArtifact, isReservedCanvasArtifact } from "pilotswarm-sdk/api";
import { sha256Hex } from "../../core/src/sha256.js";

/**
 * A flat artifact name: one non-empty basename with no separators, no NUL, not "." and no ".." anywhere. A canvas
 * slot's document and a Workflow agent's base instructions are FORBIDDEN.
 */
export function validateCanvasArtifactFilename(value) {
    if (typeof value !== "string") return { ok: false, code: "INVALID_REQUEST", error: "filename is required" };
    const filename = value.trim();
    if (!filename) return { ok: false, code: "INVALID_REQUEST", error: "filename is required" };
    if (/[\\/\0]/.test(filename) || filename === "." || filename.includes("..")) {
        return { ok: false, code: "INVALID_REQUEST", error: "filename must be a single artifact name, with no path" };
    }
    if (isReservedCanvasArtifact(filename) || isOwnerOnlyArtifact(filename)) {
        return { ok: false, code: "FORBIDDEN", error: `'${filename}' cannot be read through the canvas` };
    }
    return { ok: true, filename };
}

/** SHA-256 of a string's UTF-8 bytes as lowercase hex: Web Crypto when present, else the portal's plain JavaScript one. */
export async function sha256HexUtf8(text) {
    const bytes = new TextEncoder().encode(String(text ?? ""));
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof subtle.digest === "function") {
        try {
            const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
            return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
        } catch {
            // Fall through to the plain JavaScript digest.
        }
    }
    return sha256Hex(String(text ?? ""));
}

/** The code a page sees for a failed read. */
export function mapCanvasArtifactError(error) {
    const code = String(error?.code || "");
    const status = Number(error?.status) || 0;
    if (code === "ARTIFACT_IS_BINARY") return "ARTIFACT_IS_BINARY";
    if (code === "FORBIDDEN" || code === "UNAUTHORIZED" || code === "ARTIFACT_OWNER_ONLY" || status === 401 || status === 403) return "FORBIDDEN";
    if (code === "NOT_FOUND" || code === "ARTIFACT_NOT_FOUND" || code === "ENOENT" || status === 404) return "NOT_FOUND";
    return "ERROR";
}

/**
 * Whether a failed read failed because the file is not there. The stores do not type that error (the filesystem store
 * throws a plain "Artifact not found", which the text route answers as 400), so ask the metadata route, which answers
 * null for a missing file.
 */
async function artifactMissing(transport, sessionId, filename, error) {
    if (mapCanvasArtifactError(error) === "NOT_FOUND") return true;
    if (typeof transport?.getArtifactMetadata !== "function") return false;
    try {
        return (await transport.getArtifactMetadata(sessionId, filename)) == null;
    } catch {
        return false;
    }
}

/** The text of a downloadArtifact answer: a string, or an envelope that carries one. */
function artifactText(read) {
    if (typeof read === "string") return read;
    if (read && typeof read === "object") {
        if (typeof read.text === "string") return read.text;
        if (typeof read.content === "string") return read.content;
    }
    return null;
}

/**
 * Answer one canvas-artifact message. `post` sends to the window that asked; `onWatch()` registers that window for
 * change messages (the caller owns the subscription). `sessionId` is the frame's own session.
 */
export async function handleCanvasArtifactMessage({ payload, sessionId, fromLive, controller, post, onWatch }) {
    const id = payload?.id;
    const fail = (error, code) => post({ type: "canvas-artifact-result", id, ok: false, error: String(error || "failed"), code });
    const op = String(payload?.op || "");
    const transport = controller?.transport;
    if (op === "read") {
        if (typeof transport?.downloadArtifact !== "function") { fail("artifacts are not available on this deployment", "UNAVAILABLE"); return; }
        const checked = validateCanvasArtifactFilename(payload?.filename);
        if (!checked.ok) { fail(checked.error, checked.code); return; }
        try {
            const text = artifactText(await transport.downloadArtifact(sessionId, checked.filename));
            if (text === null) { fail(`'${checked.filename}' is not a text artifact`, "ARTIFACT_IS_BINARY"); return; }
            const sha256 = await sha256HexUtf8(text);
            post({
                type: "canvas-artifact-result",
                id,
                ok: true,
                result: { filename: checked.filename, text, sha256, sizeBytes: new TextEncoder().encode(text).length },
            });
        } catch (error) {
            const code = mapCanvasArtifactError(error);
            if (code === "ERROR" && await artifactMissing(transport, sessionId, checked.filename, error)) {
                fail(`Artifact not found: ${checked.filename}`, "NOT_FOUND");
                return;
            }
            fail(error?.message || error, code);
        }
        return;
    }
    if (op === "watch") {
        if (!fromLive) { fail("the canvas is still loading; retry in a moment", "NOT_READY"); return; }
        if (typeof controller?.subscribeCanvasArtifacts !== "function" || typeof transport?.subscribeArtifactUpdates !== "function") {
            fail("artifact changes are not available on this deployment", "UNAVAILABLE");
            return;
        }
        try {
            // Registers the asking window before the answer: a failure here is the page's answer.
            onWatch?.();
        } catch (error) {
            fail(error?.message || error, error?.code === "UNAVAILABLE" ? "UNAVAILABLE" : "ERROR");
            return;
        }
        post({ type: "canvas-artifact-result", id, ok: true, result: { watching: true } });
        return;
    }
    fail(`unknown canvas-artifact op ${op}`, "INVALID_REQUEST");
}

/**
 * The page windows that watch this frame's session's artifacts, one controller subscription each. A window's
 * subscription lasts while it is the live canvas document: release it when the canvas is replaced or navigates away,
 * and release all when the frame unmounts or changes session. `isCurrent(window)` says whether a window is still the
 * live canvas document; `post(window, message)` answers it.
 *
 * When the live plane reports it is unavailable, the window gets `{ type: "canvas-artifact-error", code:
 * "UNAVAILABLE" }` and its watch ends, so the page may watch again later.
 */
export function createCanvasArtifactWatches({ controller, sessionId, post, isCurrent }) {
    const watches = new Map();
    const release = (frameWindow) => {
        const entry = watches.get(frameWindow);
        if (!entry) return;
        watches.delete(frameWindow);
        try { entry.off?.(); } catch { /* already gone */ }
    };
    return {
        get size() { return watches.size; },
        has: (frameWindow) => watches.has(frameWindow),
        watch(frameWindow) {
            if (watches.has(frameWindow)) return;
            if (typeof controller?.subscribeCanvasArtifacts !== "function") {
                throw Object.assign(new Error("artifact changes are not available on this deployment"), { code: "UNAVAILABLE" });
            }
            const entry = { off: null };
            watches.set(frameWindow, entry);
            let off;
            try {
                off = controller.subscribeCanvasArtifacts(sessionId, (change) => {
                    if (watches.get(frameWindow) !== entry) return;
                    if (change?.unavailable) {
                        release(frameWindow);
                        post(frameWindow, { type: "canvas-artifact-error", code: "UNAVAILABLE", error: "artifact changes are not available right now; watch again later" });
                        return;
                    }
                    if (!isCurrent(frameWindow)) return;
                    post(frameWindow, { type: "canvas-artifact-change", filename: change.filename, sha256: change.sha256 });
                });
            } catch (error) {
                if (watches.get(frameWindow) === entry) watches.delete(frameWindow);
                throw error;
            }
            if (watches.get(frameWindow) === entry) entry.off = off;
            else try { off?.(); } catch { /* already gone */ }
        },
        release,
        releaseExcept(keep) {
            for (const frameWindow of [...watches.keys()]) if (frameWindow !== keep) release(frameWindow);
        },
        releaseAll() {
            for (const frameWindow of [...watches.keys()]) release(frameWindow);
        },
    };
}
