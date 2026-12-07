import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const DEFAULT_THRESHOLD = 1024;
const DEFAULT_SYNC_COMPRESS_MAX_BYTES = 32 * 1024;
const DEFAULT_MAX_COMPRESS_BYTES = 8 * 1024 * 1024;
const DEFAULT_STATIC_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_STATIC_CACHE_MAX_ENTRIES = 256;

const COMPRESSIBLE_STATIC_MIME = new Map([
    [".js", "text/javascript; charset=utf-8"],
    [".mjs", "text/javascript; charset=utf-8"],
    [".css", "text/css; charset=utf-8"],
    [".html", "text/html; charset=utf-8"],
    [".json", "application/json; charset=utf-8"],
    [".svg", "image/svg+xml"],
    [".txt", "text/plain; charset=utf-8"],
    [".xml", "application/xml; charset=utf-8"],
    [".map", "application/json; charset=utf-8"],
    [".webmanifest", "application/manifest+json; charset=utf-8"],
]);

const SKIP_STATUS_CODES = new Set([204, 205, 206, 304]);

/**
 * Parse RFC 9110 Accept-Encoding header and pick "br", "gzip", or null.
 * Honors `;q=` weights (`q=0` rejects an encoding). Ties prefer `br` over `gzip`.
 */
export function negotiateEncoding(acceptEncodingHeader) {
    if (!acceptEncodingHeader || typeof acceptEncodingHeader !== "string") return null;
    const weights = new Map();
    for (const rawPart of acceptEncodingHeader.split(",")) {
        const part = rawPart.trim();
        if (!part) continue;
        const segments = part.split(";").map((s) => s.trim());
        const token = segments[0].toLowerCase();
        if (!token) continue;
        let q = 1;
        for (let i = 1; i < segments.length; i++) {
            const match = /^q\s*=\s*([0-9]*\.?[0-9]+)$/i.exec(segments[i]);
            if (match) {
                q = Number(match[1]);
                break;
            }
        }
        if (!Number.isFinite(q) || q < 0) continue;
        const existing = weights.get(token);
        if (existing === undefined || q > existing) {
            weights.set(token, q);
        }
    }

    const wildcardQ = weights.has("*") ? weights.get("*") : 0;
    const brQ = weights.has("br") ? weights.get("br") : wildcardQ;
    const gzipQ = weights.has("gzip") ? weights.get("gzip") : (weights.has("x-gzip") ? weights.get("x-gzip") : wildcardQ);

    if (brQ <= 0 && gzipQ <= 0) return null;
    if (brQ >= gzipQ && brQ > 0) return "br";
    if (gzipQ > 0) return "gzip";
    return null;
}

/**
 * Return true when the response Content-Type is text or structured payload
 * suitable for Brotli/Gzip compression. Excludes SSE and already-compressed binaries.
 */
export function isCompressibleContentType(contentTypeHeader) {
    if (!contentTypeHeader) return false;
    const mime = String(contentTypeHeader).split(";")[0].trim().toLowerCase();
    if (!mime) return false;
    if (mime === "text/event-stream") return false;
    if (mime.startsWith("text/")) return true;
    if (mime === "application/javascript" || mime === "application/x-javascript") return true;
    if (mime === "application/json" || mime.endsWith("+json")) return true;
    if (mime === "application/xml" || mime.endsWith("+xml")) return true;
    if (mime === "image/svg+xml") return true;
    if (mime === "application/manifest+json") return true;
    return false;
}

function appendVaryAcceptEncoding(res) {
    const existing = res.getHeader("Vary");
    if (!existing) {
        res.setHeader("Vary", "Accept-Encoding");
        return;
    }
    const text = Array.isArray(existing) ? existing.join(", ") : String(existing);
    if (/(?:^|,)\s*(?:\*|accept-encoding)\s*(?:,|$)/i.test(text)) return;
    res.setHeader("Vary", `${text}, Accept-Encoding`);
}

function weakenEtag(res) {
    const etag = res.getHeader("ETag");
    if (typeof etag !== "string") return;
    const trimmed = etag.trim();
    if (trimmed.startsWith('"') && !trimmed.startsWith("W/")) {
        res.setHeader("ETag", `W/${trimmed}`);
    }
}

function hasNoTransform(cacheControlHeader) {
    if (!cacheControlHeader) return false;
    const text = Array.isArray(cacheControlHeader) ? cacheControlHeader.join(", ") : String(cacheControlHeader);
    return /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(text);
}

function createCompressorStream(encoding, quality) {
    if (encoding === "br") {
        return zlib.createBrotliCompress({
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality },
        });
    }
    return zlib.createGzip({ level: 6 });
}

function compressBufferSync(encoding, buffer, quality) {
    if (encoding === "br") {
        return zlib.brotliCompressSync(buffer, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality },
        });
    }
    return zlib.gzipSync(buffer, { level: 6 });
}

function compressBufferAsync(encoding, buffer, quality, cb) {
    if (encoding === "br") {
        zlib.brotliCompress(buffer, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality },
        }, cb);
        return;
    }
    zlib.gzip(buffer, { level: 6 }, cb);
}

function toBuffer(chunk, encoding) {
    if (chunk == null) return Buffer.alloc(0);
    if (Buffer.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    return Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
}

/**
 * Zero-dependency `node:zlib` Brotli + Gzip Express compression middleware with
 * a bounded in-memory compressed buffer cache for immutable `/assets/*` files.
 */
export function createCompressionMiddleware({
    threshold = DEFAULT_THRESHOLD,
    syncCompressMaxBytes = DEFAULT_SYNC_COMPRESS_MAX_BYTES,
    maxCompressBytes = DEFAULT_MAX_COMPRESS_BYTES,
    dynamicBrotliQuality = 4,
    staticBrotliQuality = 5,
    staticAssetRoot = null,
    staticCacheMaxBytes = DEFAULT_STATIC_CACHE_MAX_BYTES,
    staticCacheMaxEntries = DEFAULT_STATIC_CACHE_MAX_ENTRIES,
} = {}) {
    const resolvedAssetRoot = staticAssetRoot ? path.resolve(staticAssetRoot) : null;
    const cache = new Map(); // key -> Buffer
    let cacheBytes = 0;

    function cacheGet(key) {
        const hit = cache.get(key);
        if (!hit) return null;
        // Refresh LRU order
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }

    function cacheSet(key, buf) {
        if (buf.length > staticCacheMaxBytes || staticCacheMaxEntries <= 0) return;
        const prev = cache.get(key);
        if (prev) {
            cacheBytes -= prev.length;
            cache.delete(key);
        }
        while (cache.size >= staticCacheMaxEntries || (cacheBytes + buf.length) > staticCacheMaxBytes) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = cache.get(oldestKey);
            cache.delete(oldestKey);
            cacheBytes -= oldest ? oldest.length : 0;
        }
        if ((cacheBytes + buf.length) <= staticCacheMaxBytes && cache.size < staticCacheMaxEntries) {
            cache.set(key, buf);
            cacheBytes += buf.length;
        }
    }

    function tryServeCachedStaticAsset(req, res, encoding) {
        if (!resolvedAssetRoot) return false;
        if (req.method !== "GET" && req.method !== "HEAD") return false;
        if (req.headers.range) return false;
        const urlPath = (req.url || "").split("?")[0];
        if (!urlPath.startsWith("/assets/")) return false;

        let decodedRel;
        try {
            decodedRel = decodeURIComponent(urlPath.slice("/assets/".length));
        } catch {
            return false;
        }
        if (!decodedRel || decodedRel.includes("\0")) return false;

        const fullPath = path.resolve(resolvedAssetRoot, decodedRel);
        if (fullPath !== resolvedAssetRoot && !fullPath.startsWith(resolvedAssetRoot + path.sep)) {
            return false;
        }
        const ext = path.extname(fullPath).toLowerCase();
        const mime = COMPRESSIBLE_STATIC_MIME.get(ext);
        if (!mime) return false;

        let stat;
        try {
            stat = fs.statSync(fullPath);
        } catch {
            return false;
        }
        if (!stat.isFile()) return false;
        if (hasNoTransform(res.getHeader("Cache-Control"))) return false;

        appendVaryAcceptEncoding(res);
        if (stat.size < threshold || stat.size > maxCompressBytes) {
            return false;
        }
        if (!encoding || req.method === "HEAD") {
            return false;
        }

        const weakEtag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        res.setHeader("Content-Type", mime);
        if (!res.getHeader("Cache-Control")) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
        res.setHeader("Last-Modified", stat.mtime.toUTCString());
        res.setHeader("ETag", weakEtag);

        const ifNoneMatch = req.headers["if-none-match"];
        if (typeof ifNoneMatch === "string" && ifNoneMatch.includes(weakEtag)) {
            res.statusCode = 304;
            res.end();
            return true;
        }

        const cacheKey = `${decodedRel}:${Math.trunc(stat.mtimeMs)}:${stat.size}:${encoding}`;
        let compressed = cacheGet(cacheKey);
        if (!compressed) {
            let raw;
            try {
                raw = fs.readFileSync(fullPath);
            } catch {
                return false;
            }
            compressed = compressBufferSync(encoding, raw, staticBrotliQuality);
            cacheSet(cacheKey, compressed);
        }

        res.setHeader("Content-Encoding", encoding);
        res.setHeader("Content-Length", String(compressed.length));
        res.statusCode = 200;
        res.end(compressed);
        return true;
    }

    function compressionMiddleware(req, res, next) {
        if (req.headers.upgrade) {
            next();
            return;
        }

        const encoding = negotiateEncoding(req.headers["accept-encoding"]);
        if (tryServeCachedStaticAsset(req, res, encoding)) {
            return;
        }

        const isHead = req.method === "HEAD";
        const hasRange = Boolean(req.headers.range);

        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        const origWriteHead = res.writeHead.bind(res);
        const origFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : null;

        let decided = false;
        let passthrough = false;
        let compressor = null;
        let pendingChunks = [];
        let pendingBytes = 0;
        let pendingHeadArgs = null;

        function shouldCompressBase() {
            const status = res.statusCode || 200;
            if (status < 200 || SKIP_STATUS_CODES.has(status)) return { compressible: false, encode: false };
            const ct = res.getHeader("Content-Type");
            if (!isCompressibleContentType(ct)) return { compressible: false, encode: false };
            if (hasNoTransform(res.getHeader("Cache-Control"))) return { compressible: false, encode: false };
            const existingEncoding = res.getHeader("Content-Encoding");
            if (existingEncoding && String(existingEncoding).trim().toLowerCase() !== "identity") {
                return { compressible: false, encode: false };
            }
            if (isHead || hasRange || !encoding) return { compressible: true, encode: false };
            return { compressible: true, encode: true };
        }

        function applyPendingWriteHead() {
            if (!pendingHeadArgs) return;
            const args = pendingHeadArgs;
            pendingHeadArgs = null;
            origWriteHead(...args);
        }

        function startPassthrough() {
            decided = true;
            passthrough = true;
            applyPendingWriteHead();
            if (pendingChunks.length > 0) {
                for (const buf of pendingChunks) origWrite(buf);
                pendingChunks = [];
                pendingBytes = 0;
            }
        }

        function startStreamingCompression() {
            decided = true;
            passthrough = false;
            appendVaryAcceptEncoding(res);
            weakenEtag(res);
            res.removeHeader("Content-Length");
            res.setHeader("Content-Encoding", encoding);
            applyPendingWriteHead();
            compressor = createCompressorStream(encoding, dynamicBrotliQuality);

            let pausedForSocket = false;
            let emittingCompressorDrain = false;
            const onUnderlyingDrain = () => {
                if (emittingCompressorDrain) return;
                if (pausedForSocket) {
                    pausedForSocket = false;
                    if (compressor && !compressor.destroyed) {
                        compressor.resume();
                    }
                }
            };
            const cleanupDrainListener = () => {
                res.off("drain", onUnderlyingDrain);
            };
            res.on("drain", onUnderlyingDrain);

            compressor.on("data", (compressedChunk) => {
                if (!origWrite(compressedChunk) && !pausedForSocket) {
                    pausedForSocket = true;
                    compressor.pause();
                }
            });
            compressor.on("drain", () => {
                emittingCompressorDrain = true;
                try {
                    res.emit("drain");
                } finally {
                    emittingCompressorDrain = false;
                }
            });
            compressor.on("end", () => {
                cleanupDrainListener();
                if (!res.writableEnded) origEnd();
            });
            compressor.on("error", () => {
                cleanupDrainListener();
                if (!res.writableEnded) origEnd();
            });
            res.once("close", () => {
                cleanupDrainListener();
                if (compressor && !compressor.destroyed) compressor.destroy();
            });

            let writeOk = true;
            if (pendingChunks.length > 0) {
                for (const buf of pendingChunks) {
                    writeOk = compressor.write(buf);
                }
                pendingChunks = [];
                pendingBytes = 0;
            }
            return writeOk;
        }

        res.flushHeaders = function patchedFlushHeaders() {
            if (!decided) {
                const { compressible } = shouldCompressBase();
                if (compressible && !hasRange) {
                    appendVaryAcceptEncoding(res);
                }
                startPassthrough();
            }
            return origFlushHeaders ? origFlushHeaders() : undefined;
        };

        res.writeHead = function patchedWriteHead(statusCode, statusMessage, headersObj) {
            let headers = headersObj;
            let message = statusMessage;
            if (typeof statusMessage === "object" && statusMessage !== null) {
                headers = statusMessage;
                message = undefined;
            }
            if (headers && typeof headers === "object") {
                for (const [k, v] of Object.entries(headers)) {
                    if (v !== undefined) res.setHeader(k, v);
                }
            }
            res.statusCode = statusCode;
            if (message !== undefined) res.statusMessage = message;
            if (decided) {
                return origWriteHead(res.statusCode, res.statusMessage);
            }
            // Defer sending wire headers until we know whether the body exceeds threshold
            pendingHeadArgs = message !== undefined ? [statusCode, message] : [statusCode];
            return res;
        };

        res.write = function patchedWrite(chunk, enc, cb) {
            if (typeof enc === "function") {
                cb = enc;
                enc = undefined;
            }
            if (decided) {
                if (passthrough) return origWrite(chunk, enc, cb);
                return compressor.write(chunk, enc, cb);
            }

            const { compressible, encode } = shouldCompressBase();
            const knownLength = Number(res.getHeader("Content-Length"));
            if (!encode) {
                if (compressible && !hasRange && Number.isFinite(knownLength) && knownLength >= threshold) {
                    appendVaryAcceptEncoding(res);
                }
                startPassthrough();
                return origWrite(chunk, enc, cb);
            }

            if (Number.isFinite(knownLength) && knownLength < threshold) {
                startPassthrough();
                return origWrite(chunk, enc, cb);
            }

            const buf = toBuffer(chunk, enc);
            if (buf.length > 0) {
                pendingChunks.push(buf);
                pendingBytes += buf.length;
            }

            if (pendingBytes >= threshold || (Number.isFinite(knownLength) && knownLength >= threshold)) {
                const writeOk = startStreamingCompression();
                if (cb) cb();
                return writeOk;
            }

            if (cb) cb();
            return true;
        };

        res.end = function patchedEnd(chunk, enc, cb) {
            if (typeof chunk === "function") {
                cb = chunk;
                chunk = undefined;
                enc = undefined;
            } else if (typeof enc === "function") {
                cb = enc;
                enc = undefined;
            }

            if (decided) {
                if (passthrough) return origEnd(chunk, enc, cb);
                if (chunk !== undefined) compressor.write(chunk, enc);
                if (cb) res.once("finish", cb);
                compressor.end();
                return res;
            }

            const { compressible, encode } = shouldCompressBase();
            const finalBuf = chunk !== undefined ? toBuffer(chunk, enc) : Buffer.alloc(0);
            if (finalBuf.length > 0) {
                pendingChunks.push(finalBuf);
                pendingBytes += finalBuf.length;
            }

            const knownLength = Number(res.getHeader("Content-Length"));
            const effectiveSize = pendingBytes > 0 ? pendingBytes : (Number.isFinite(knownLength) ? knownLength : 0);
            if (compressible && !hasRange && effectiveSize >= threshold) {
                appendVaryAcceptEncoding(res);
            }

            if (!encode || pendingBytes < threshold) {
                decided = true;
                passthrough = true;
                applyPendingWriteHead();
                const full = pendingChunks.length === 1
                    ? pendingChunks[0]
                    : (pendingChunks.length > 1 ? Buffer.concat(pendingChunks, pendingBytes) : undefined);
                pendingChunks = [];
                pendingBytes = 0;
                return origEnd(full, cb);
            }

            // Single-shot buffered end (res.json / res.send)
            decided = true;
            const rawBody = pendingChunks.length === 1
                ? pendingChunks[0]
                : Buffer.concat(pendingChunks, pendingBytes);
            pendingChunks = [];
            pendingBytes = 0;

            if (rawBody.length > maxCompressBytes) {
                passthrough = true;
                appendVaryAcceptEncoding(res);
                applyPendingWriteHead();
                return origEnd(rawBody, cb);
            }

            passthrough = false;
            if (rawBody.length <= syncCompressMaxBytes) {
                const compressed = compressBufferSync(encoding, rawBody, dynamicBrotliQuality);
                appendVaryAcceptEncoding(res);
                weakenEtag(res);
                res.setHeader("Content-Encoding", encoding);
                res.setHeader("Content-Length", String(compressed.length));
                applyPendingWriteHead();
                return origEnd(compressed, cb);
            }

            compressBufferAsync(encoding, rawBody, dynamicBrotliQuality, (err, compressed) => {
                if (res.destroyed || res.writableEnded) {
                    if (cb) cb();
                    return;
                }
                if (err || !compressed) {
                    passthrough = true;
                    appendVaryAcceptEncoding(res);
                    applyPendingWriteHead();
                    origEnd(rawBody, cb);
                    return;
                }
                appendVaryAcceptEncoding(res);
                weakenEtag(res);
                res.setHeader("Content-Encoding", encoding);
                res.setHeader("Content-Length", String(compressed.length));
                applyPendingWriteHead();
                origEnd(compressed, cb);
            });
            return res;
        };

        next();
    }

    compressionMiddleware.getCacheStats = () => ({
        entries: cache.size,
        bytes: cacheBytes,
        maxEntries: staticCacheMaxEntries,
        maxBytes: staticCacheMaxBytes,
    });

    return compressionMiddleware;
}
