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

/**
 * A flat artifact name: one non-empty basename with no separators, no NUL, and not "." or "..". A canvas slot's
 * document and a Workflow agent's base instructions are FORBIDDEN.
 */
export function validateCanvasArtifactFilename(value) {
    if (typeof value !== "string") return { ok: false, code: "INVALID_REQUEST", error: "filename is required" };
    const filename = value.trim();
    if (!filename) return { ok: false, code: "INVALID_REQUEST", error: "filename is required" };
    if (/[\\/\0]/.test(filename) || filename === "." || filename === "..") {
        return { ok: false, code: "INVALID_REQUEST", error: "filename must be a single artifact name, with no path" };
    }
    if (isReservedCanvasArtifact(filename) || isOwnerOnlyArtifact(filename)) {
        return { ok: false, code: "FORBIDDEN", error: `'${filename}' cannot be read through the canvas` };
    }
    return { ok: true, filename };
}

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of `bytes` as lowercase hex, in plain JavaScript: for pages served where Web Crypto is missing (plain HTTP). */
export function sha256HexFallback(bytes) {
    const length = bytes.length;
    const padded = new Uint8Array(Math.ceil((length + 9) / 64) * 64);
    padded.set(bytes);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
    view.setUint32(padded.length - 4, (length << 3) >>> 0);
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let offset = 0; offset < padded.length; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, k] = h;
        for (let i = 0; i < 64; i++) {
            const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
            const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
            k = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k;
    }
    return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

/** SHA-256 of a string's UTF-8 bytes as lowercase hex: Web Crypto when present, else the plain JavaScript one. */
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
    return sha256HexFallback(bytes);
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
            fail(error?.message || error, mapCanvasArtifactError(error));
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
            onWatch?.();
        } catch (error) {
            fail(error?.message || error, "ERROR");
            return;
        }
        post({ type: "canvas-artifact-result", id, ok: true, result: { watching: true } });
        return;
    }
    fail(`unknown canvas-artifact op ${op}`, "INVALID_REQUEST");
}
