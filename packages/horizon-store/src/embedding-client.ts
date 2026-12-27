// pilotswarm-horizon-store — Node-side embedding client.
//
// Two roles:
//   1. QUERY-TIME embedding for semantic/hybrid search (the adapter embeds the
//      query string here, then passes the vector to SQL as `$1::vector`).
//   2. A reference implementation of the request/response contract that the
//   2. A reference implementation of the request/response contract that any
//      provider's embedding path must speak. The HorizonDB provider mirrors it
//      in-database (sql/006 df.http); the integration test stub server speaks
//      this exact shape.
//
// It calls an OpenAI/Azure-OpenAI-compatible embeddings endpoint over HTTP using
// the global fetch (Node ≥ 18).

import type { EmbeddingEndpointConfig } from "./config.js";

const MIN_RESPONSE_BYTES = 1024 * 1024;
const BYTES_PER_FLOAT_ALLOWANCE = 64;
const RESPONSE_OVERHEAD_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 2048;
const MAX_ERROR_DETAIL_CHARS = 200;

function maxResponseBytes(inputCount: number, dim: number): number {
    return Math.max(MIN_RESPONSE_BYTES, inputCount * dim * BYTES_PER_FLOAT_ALLOWANCE + RESPONSE_OVERHEAD_BYTES);
}

function parseContentLength(header: string | null): number | null {
    if (!header) return null;
    const trimmed = header.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return value >= 0 ? value : null;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

async function readBodyCapped(res: Response, maxBytes: number, truncate: boolean): Promise<string> {
    if (!res.body) {
        const text = await res.text();
        if (truncate) return text.slice(0, MAX_ERROR_DETAIL_CHARS);
        if (new TextEncoder().encode(text).byteLength > maxBytes) {
            throw new Error(`embedding endpoint response too large: exceeds ${maxBytes} byte limit`);
        }
        return text;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const remaining = maxBytes - total;
            if (value.byteLength > remaining) {
                if (truncate) {
                    if (remaining > 0) chunks.push(value.subarray(0, remaining));
                    total = maxBytes;
                    await reader.cancel().catch(() => {});
                    break;
                }
                await reader.cancel().catch(() => {});
                throw new Error(`embedding endpoint response too large: exceeds ${maxBytes} byte limit`);
            }
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }

    return new TextDecoder().decode(concatChunks(chunks, total));
}

export class EmbeddingClient {
    constructor(private readonly cfg: EmbeddingEndpointConfig) {
        if (!cfg?.url) throw new Error("EmbeddingClient requires an endpoint url.");
        if (!cfg.dim || cfg.dim < 1) throw new Error("EmbeddingClient requires a positive dim.");
    }

    get dim(): number {
        return this.cfg.dim;
    }

    /** Embed a single string. Returns a vector of length `cfg.dim`. */
    async embed(text: string): Promise<number[]> {
        const [v] = await this.embedBatch([text]);
        return v;
    }

    /** Embed a batch. Returns one vector per input, in order. */
    async embedBatch(texts: string[]): Promise<number[][]> {
        if (texts.length === 0) return [];
        const inputField = this.cfg.inputField ?? "input";
        const headers: Record<string, string> = {
            "content-type": "application/json",
            ...(this.cfg.headers ?? {}),
        };
        if (this.cfg.apiKey) {
            const headerName = this.cfg.apiKeyHeader ?? "api-key";
            headers[headerName] = this.cfg.bearer ? `Bearer ${this.cfg.apiKey}` : this.cfg.apiKey;
        }

        const body = JSON.stringify({ [inputField]: texts, model: this.cfg.model });

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? 30_000);
        let res: Response;
        try {
            res = await fetch(this.cfg.url, { method: "POST", headers, body, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
        if (!res.ok) {
            const detail = await readBodyCapped(res, MAX_ERROR_BODY_BYTES, true).catch(() => "");
            throw new Error(`embedding endpoint ${res.status}: ${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}`);
        }
        const maxBytes = maxResponseBytes(texts.length, this.cfg.dim);
        const contentLength = parseContentLength(res.headers.get("content-length"));
        if (contentLength !== null && contentLength > maxBytes) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`embedding endpoint response too large: ${contentLength} bytes exceeds ${maxBytes} byte limit`);
        }
        const rawBody = await readBodyCapped(res, maxBytes, false);
        const json = JSON.parse(rawBody) as { data?: Array<{ embedding?: unknown }> } | null;
        const data = json?.data;
        if (!Array.isArray(data) || data.length === 0) {
            throw new Error("embedding endpoint returned no data[]");
        }
        return data.map((d) => {
            const emb = d?.embedding;
            if (!Array.isArray(emb)) throw new Error("embedding endpoint item missing embedding[]");
            if (emb.length !== this.cfg.dim) {
                throw new Error(`embedding dim mismatch: got ${emb.length}, expected ${this.cfg.dim}`);
            }
            return emb as number[];
        });
    }
}

/** Format a JS number[] as a pgvector literal: "[0.1,0.2,...]". */
export function toVectorLiteral(vec: number[]): string {
    return `[${vec.join(",")}]`;
}
