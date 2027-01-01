/**
 * Hard rule: redaction for user tokens and data keys.
 *
 * No access token, ID token, auth code, Authorization header, data key (DEK)
 * or key material may reach a log, trace, event, error or result. This module
 * gives the layers that enforce that:
 * - redactIdentitySecrets: scrubs JWTs, Bearer values, Authorization header
 *   values and every data key registered while it is live.
 * - IdentitySecret: a token holder whose string, JSON and inspect forms are
 *   "[REDACTED]"; only reveal() returns the value.
 * - installIdentityRedaction: scrubs process stdout/stderr and Error stacks.
 * - createRedactingSpanProcessor: scrubs spans as they end, before batching.
 * - createRedactingSpanExporter: scrubs spans again before they are exported.
 */
import crypto from "node:crypto";
import util from "node:util";
import { runAsMeConfigured } from "./identity-registry.js";

export const REDACTED = "[REDACTED]";

const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\bBearer\s+[^\s"',;]+/gi;
const AUTHORIZATION_RE = /(authorization["']?\s*[:=]\s*["']?)(?:(Basic|Bearer)\s+)?[^\s"',;]+/gi;

/** Patterns registered by delegated credential providers, applied after the generic ones. */
const providerPatterns: RegExp[] = [];

/** Add a provider's credential patterns to every redaction. Global flags are forced; a pattern is added once. */
export function registerIdentityRedactionPatterns(patterns: readonly RegExp[]): void {
    for (const pattern of patterns ?? []) {
        if (!(pattern instanceof RegExp)) continue;
        const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
        if (providerPatterns.some((p) => p.source === pattern.source && p.flags === flags)) continue;
        providerPatterns.push(new RegExp(pattern.source, flags));
    }
}

/** Data keys that are live right now, by reference (their encodings are never kept). */
const liveKeys = new Set<{ key: Buffer }>();

/**
 * A span or a batched log line can be rendered after its data key was zeroed. A retired key is kept
 * only as SHA-256 digests of its encodings, for RETIRED_KEY_MS (longer than the span batch delay plus export
 * timeout), so deferred exports are still scrubbed without keeping key material.
 */
export const RETIRED_KEY_MS = 10 * 60_000;
const retiredKeys = new Map<string, number>();
const ENCODED_LENGTHS = [43, 44, 64];
const KEY_RUN_RE = /[A-Za-z0-9+/_=-]{43,}/g;

function digest(form: string): string {
    return crypto.createHash("sha256").update(form, "utf8").digest("hex");
}

function keyForms(key: Buffer): string[] {
    const hex = key.toString("hex");
    return [key.toString("base64"), key.toString("base64url"), hex, hex.toUpperCase()];
}

function replaceAll(text: string, needle: string): string {
    return needle && text.includes(needle) ? text.split(needle).join(REDACTED) : text;
}

function pruneRetired(now: number): void {
    for (const [hash, until] of retiredKeys) if (until <= now) retiredKeys.delete(hash);
}

function redactRetired(text: string): string {
    pruneRetired(Date.now());
    if (retiredKeys.size === 0) return text;
    return text.replace(KEY_RUN_RE, (run) => {
        for (const len of ENCODED_LENGTHS) {
            for (let i = 0; i + len <= run.length; i += 1) {
                if (retiredKeys.has(digest(run.slice(i, i + len)))) return REDACTED;
            }
        }
        return run;
    });
}

export function redactIdentitySecrets(text: unknown): string {
    let out = typeof text === "string" ? text : String(text);
    if (!out) return out;
    for (const entry of liveKeys) {
        const key = entry.key;
        if (!Buffer.isBuffer(key) || key.length === 0) continue;
        for (const form of keyForms(key)) out = replaceAll(out, form);
    }
    out = redactRetired(out);
    out = out.replace(JWT_RE, REDACTED);
    out = out.replace(AUTHORIZATION_RE, (_m, prefix: string, scheme: string | undefined) => `${prefix}${scheme ? `${scheme} ` : ""}${REDACTED}`);
    out = out.replace(BEARER_RE, `Bearer ${REDACTED}`);
    for (const pattern of providerPatterns) out = out.replace(pattern, REDACTED);
    return out;
}

/**
 * Register a data key while it is live; call the returned function before the key is zeroed. The key's
 * encodings stay redactable (as digests only) for RETIRED_KEY_MS after that, for deferred exports.
 */
export function registerSensitiveKey(key: Buffer): () => void {
    if (!Buffer.isBuffer(key) || key.length === 0) return () => {};
    const entry = { key };
    liveKeys.add(entry);
    let done = false;
    return () => {
        if (done) return;
        done = true;
        try {
            const until = Date.now() + RETIRED_KEY_MS;
            for (const form of keyForms(key)) if (ENCODED_LENGTHS.includes(form.length)) retiredKeys.set(digest(form), until);
        } finally {
            liveKeys.delete(entry);
        }
    };
}

/** A user token. Every rendering is "[REDACTED]"; reveal() is the only way to the value. */
export class IdentitySecret {
    #value: string;
    constructor(value: string) { this.#value = String(value); }
    reveal(): string { return this.#value; }
    toString(): string { return REDACTED; }
    toJSON(): string { return REDACTED; }
    [Symbol.toPrimitive](): string { return REDACTED; }
    [util.inspect.custom](): string { return REDACTED; }
}

export function identitySecret(value: string): IdentitySecret {
    return new IdentitySecret(value);
}

// ── process-level redaction ─────────────────────────────────────────────

type WriteFn = typeof process.stdout.write;
interface Installed {
    stdout: { stream: NodeJS.WriteStream; original: WriteFn; wrapper: WriteFn; flush: () => void };
    stderr: { stream: NodeJS.WriteStream; original: WriteFn; wrapper: WriteFn; flush: () => void };
    prepare: { original: any; wrapper: any };
}
let installed: Installed | null = null;
let installCount = 0;

/**
 * A token can be split across two writes. A write that does not end a line holds back its trailing
 * run (and a preceding "Bearer"/"authorization" label) and joins it to the next write before redaction. A held
 * tail that is not continued within HOLD_FLUSH_MS is flushed; a held tail that starts a token is flushed as
 * "[REDACTED]". Byte chunks are matched as latin1 (one char per byte) and written back as the same bytes, so
 * binary output is never re-encoded; the held tail is ASCII only, so it joins string and byte chunks safely.
 */
const HOLD_FLUSH_MS = 25;
const HOLD_MAX = 16_384;
const TAIL_RE = /(?:\b(?:authorization["']?[ \t]*[:=]?[ \t]*["']?)?(?:bearer[ \t]*)?)?[A-Za-z0-9._~+/=-]*$/i;
const TOKEN_START_RE = /^(?:eyJ|authorization|bearer)/i;

function splitTail(text: string): [string, string] {
    if (!text || text.endsWith("\n")) return [text, ""];
    const match = TAIL_RE.exec(text);
    const tail = match ? match[0] : "";
    if (!tail || tail.length > HOLD_MAX) return [text, ""];
    return [text.slice(0, text.length - tail.length), tail];
}

function wrapWrite(stream: NodeJS.WriteStream) {
    const original = stream.write;
    let held = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const emit = (text: string, rest: any[]) => (original as any).call(stream, text, ...rest);
    const flushHeld = () => {
        timer = null;
        if (!held) return;
        const tail = held;
        held = "";
        emit(TOKEN_START_RE.test(tail) ? REDACTED : redactIdentitySecrets(tail), []);
    };
    const wrapper = function (this: unknown, chunk: any, ...rest: any[]) {
        let text: string | null = null;
        if (typeof chunk === "string") text = chunk;
        else if (chunk instanceof Uint8Array) text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
        if (text == null) return (original as any).call(stream, chunk, ...rest);
        if (timer) { clearTimeout(timer); timer = null; }
        const [body, tail] = splitTail(held + text);
        held = tail;
        if (held) {
            timer = setTimeout(flushHeld, HOLD_FLUSH_MS);
            (timer as any).unref?.();
        }
        const clean = redactIdentitySecrets(body);
        if (typeof chunk === "string") return emit(clean, rest);
        return emit(Buffer.from(clean, "latin1") as any, rest.length && typeof rest[0] === "string" ? rest.slice(1) : rest);
    } as WriteFn;
    stream.write = wrapper;
    return { stream, original, wrapper, flush: flushHeld };
}

function defaultStack(error: any, frames: any[]): string {
    let header: string;
    try { header = Error.prototype.toString.call(error); } catch { header = "Error"; }
    return [header, ...frames.map((frame) => `    at ${frame}`)].join("\n");
}

/** Scrub stdout, stderr and Error stacks. Refcounted; each returned function undoes one install. */
export function installIdentityRedaction(): () => void {
    if (!installed) {
        const originalPrepare = (Error as any).prepareStackTrace;
        const prepareWrapper = (error: any, frames: any[]) => {
            const raw = typeof originalPrepare === "function" ? originalPrepare(error, frames) : defaultStack(error, frames);
            return typeof raw === "string" ? redactIdentitySecrets(raw) : raw;
        };
        (Error as any).prepareStackTrace = prepareWrapper;
        installed = {
            stdout: wrapWrite(process.stdout),
            stderr: wrapWrite(process.stderr),
            prepare: { original: originalPrepare, wrapper: prepareWrapper },
        };
    }
    installCount += 1;
    let done = false;
    return () => {
        if (done) return;
        done = true;
        installCount -= 1;
        if (installCount > 0 || !installed) return;
        for (const side of [installed.stdout, installed.stderr]) {
            side.flush();
            if (side.stream.write === side.wrapper) side.stream.write = side.original;
        }
        if ((Error as any).prepareStackTrace === installed.prepare.wrapper) {
            (Error as any).prepareStackTrace = installed.prepare.original;
        }
        installed = null;
    };
}

/**
 * Install process-level redaction only when this process's identity registry lists an owner-bound identity (registered by the
 * deployment before startup). `env` is no longer read: no setting turns an owner-bound identity on or off.
 */
export function maybeInstallIdentityRedaction(_env: Record<string, string | undefined> = process.env): (() => void) | null {
    return runAsMeConfigured() ? installIdentityRedaction() : null;
}

// ── traces ──────────────────────────────────────────────────────────────

function redactValue(value: unknown): unknown {
    if (typeof value === "string") return redactIdentitySecrets(value);
    if (Array.isArray(value)) return value.map((v) => (typeof v === "string" ? redactIdentitySecrets(v) : v));
    return value;
}

function redactAttributes(attributes: any): any {
    if (!attributes || typeof attributes !== "object") return attributes;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(attributes)) out[key] = redactValue(value);
    return out;
}

function copyTime(value: unknown): unknown {
    return Array.isArray(value) ? [...value] : value;
}

function copyContext(ctx: any): any {
    if (!ctx || typeof ctx !== "object") return undefined;
    return Object.freeze({
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        traceFlags: ctx.traceFlags,
        ...(ctx.isRemote !== undefined ? { isRemote: ctx.isRemote } : {}),
    });
}

// TraceState never leaves the process (it is vendor-supplied and can carry anything). The resource and
// instrumentation scope reach the batch queue and the exporter only as static, allowlisted copies.
const RESOURCE_ATTRIBUTE_ALLOWLIST = new Set([
    "service.name", "service.instance.id", "service.namespace", "service.version",
    "deployment.environment", "deployment.environment.name",
    "host.name", "k8s.pod.name", "k8s.namespace.name", "k8s.node.name", "cloud.region",
]);
const SAFE_RESOURCE_VALUE = /^[A-Za-z0-9._:\-\/]{1,128}$/;
const SCOPE_NAME_ALLOWLIST = new Set(["pilotswarm-inference", "pilotswarm-turns", "pilotswarm-lifecycle", "pilotswarm-runtime"]);
const OTHER_SCOPE_NAME = "pilotswarm-other";
const SAFE_SCOPE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

const sanitizedResources = new WeakMap<object, any>();
const EMPTY_RESOURCE = buildResource({});

function buildResource(attributes: Record<string, string | number | boolean>): any {
    const frozen = Object.freeze({ ...attributes });
    const resource: any = Object.freeze({
        attributes: frozen,
        asyncAttributesPending: false,
        schemaUrl: undefined,
        waitForAsyncAttributes: async () => {},
        getRawAttributes: () => Object.entries(frozen),
        merge: () => resource,
    });
    return resource;
}

function readResourceAttributes(resource: any): Record<string, unknown> {
    try {
        const attributes = resource?.attributes;
        if (attributes && typeof attributes === "object") return attributes;
    } catch {
        // An unreadable resource contributes nothing.
    }
    return {};
}

function sanitizeResource(resource: any): any {
    if (!resource || typeof resource !== "object") return EMPTY_RESOURCE;
    const cached = sanitizedResources.get(resource);
    if (cached) return cached;
    const source = readResourceAttributes(resource);
    const kept: Record<string, string | number | boolean> = {};
    for (const key of RESOURCE_ATTRIBUTE_ALLOWLIST) {
        if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
        const value = source[key];
        if (typeof value === "number" && Number.isFinite(value)) kept[key] = value;
        else if (typeof value === "boolean") kept[key] = value;
        else if (typeof value === "string") {
            const redacted = redactIdentitySecrets(value);
            if (redacted === value && SAFE_RESOURCE_VALUE.test(value)) kept[key] = value;
        }
    }
    const sanitized = buildResource(kept);
    sanitizedResources.set(resource, sanitized);
    return sanitized;
}

const sanitizedScopes = new Map<string, any>();

function sanitizeScope(scope: any): any {
    const rawName = scope && typeof scope === "object" ? scope.name : undefined;
    const rawVersion = scope && typeof scope === "object" ? scope.version : undefined;
    const name = typeof rawName === "string" && SCOPE_NAME_ALLOWLIST.has(rawName) ? rawName : OTHER_SCOPE_NAME;
    const version = typeof rawVersion === "string" && SAFE_SCOPE_VERSION.test(rawVersion) ? rawVersion : undefined;
    const key = `${name}@${version ?? ""}`;
    let sanitized = sanitizedScopes.get(key);
    if (!sanitized) {
        sanitized = Object.freeze({ name, ...(version ? { version } : {}) });
        sanitizedScopes.set(key, sanitized);
    }
    return sanitized;
}

/**
 * A sanitized projection of a finished span. It is a new frozen plain object that copies only the known
 * ReadableSpan fields, redacted; nothing on it reaches the original span (no prototype link, no unknown fields).
 * Span contexts carry no traceState; the resource and instrumentation scope are allowlisted copies.
 * Throws when a field cannot be read; the caller then drops the span.
 */
function projectSpan(span: any): any {
    if (!span || typeof span !== "object") throw new TypeError("span");
    const context = typeof span.spanContext === "function" ? copyContext(span.spanContext()) : undefined;
    const status = span.status && typeof span.status === "object"
        ? Object.freeze({
            code: span.status.code,
            ...(typeof span.status.message === "string" ? { message: redactIdentitySecrets(span.status.message) } : {}),
        })
        : span.status;
    const events = Array.isArray(span.events)
        ? Object.freeze(span.events.map((ev: any) => Object.freeze({
            name: typeof ev?.name === "string" ? redactIdentitySecrets(ev.name) : ev?.name,
            attributes: redactAttributes(ev?.attributes),
            time: copyTime(ev?.time),
            ...(ev?.droppedAttributesCount !== undefined ? { droppedAttributesCount: ev.droppedAttributesCount } : {}),
        })))
        : [];
    const links = Array.isArray(span.links)
        ? Object.freeze(span.links.map((link: any) => Object.freeze({
            context: copyContext(link?.context),
            attributes: redactAttributes(link?.attributes),
            ...(link?.droppedAttributesCount !== undefined ? { droppedAttributesCount: link.droppedAttributesCount } : {}),
        })))
        : [];
    const scope = sanitizeScope(span.instrumentationScope ?? span.instrumentationLibrary);
    return Object.freeze({
        name: typeof span.name === "string" ? redactIdentitySecrets(span.name) : span.name,
        kind: span.kind,
        spanContext: () => context,
        parentSpanContext: copyContext(span.parentSpanContext),
        ...(typeof span.parentSpanId === "string" ? { parentSpanId: span.parentSpanId } : {}),
        startTime: copyTime(span.startTime),
        endTime: copyTime(span.endTime),
        duration: copyTime(span.duration),
        ended: span.ended,
        status,
        attributes: Object.freeze(redactAttributes(span.attributes) ?? {}),
        events,
        links,
        resource: sanitizeResource(span.resource),
        instrumentationScope: scope,
        ...(span.instrumentationLibrary !== undefined ? { instrumentationLibrary: scope } : {}),
        droppedAttributesCount: span.droppedAttributesCount ?? 0,
        droppedEventsCount: span.droppedEventsCount ?? 0,
        droppedLinksCount: span.droppedLinksCount ?? 0,
    });
}

/** Scrub a finished span in place: name, attributes, events, links and status message. */
function scrubSpanInPlace(span: any): void {
    if (!span || typeof span !== "object") return;
    const set = (target: any, key: string, value: unknown) => {
        try { target[key] = value; } catch { /* a frozen field is replaced on the wrapper below */ }
    };
    if (typeof span.name === "string") set(span, "name", redactIdentitySecrets(span.name));
    const scrubBag = (bag: any) => {
        if (!bag || typeof bag !== "object") return;
        for (const key of Object.keys(bag)) {
            const next = redactValue(bag[key]);
            if (next !== bag[key]) set(bag, key, next);
        }
    };
    scrubBag(span.attributes);
    if (Array.isArray(span.events)) {
        for (const ev of span.events) {
            if (ev && typeof ev.name === "string") set(ev, "name", redactIdentitySecrets(ev.name));
            scrubBag(ev?.attributes);
        }
    }
    if (Array.isArray(span.links)) for (const link of span.links) scrubBag(link?.attributes);
    if (span.status && typeof span.status.message === "string") set(span.status, "message", redactIdentitySecrets(span.status.message));
}

/**
 * A span processor that scrubs each span when it ends, BEFORE the inner processor (a batch processor)
 * queues it, so no token or key waits in the batch queue. The exporter wrapper stays as a second layer.
 */
export function createRedactingSpanProcessor<T extends { onStart(span: any, ctx: any): void; onEnd(span: any): void; shutdown(): Promise<void>; forceFlush(): Promise<void> }>(inner: T): T {
    const wrapper = {
        onStart(span: any, parentContext: any) { inner.onStart(span, parentContext); },
        onEnd(span: any) {
            // Best effort on the live span; what goes on is only the projection. A span that cannot be projected
            // is dropped, never forwarded.
            try { scrubSpanInPlace(span); } catch { /* the projection below is what is forwarded */ }
            let projected: any;
            try { projected = projectSpan(span); } catch { return; }
            inner.onEnd(projected);
        },
        shutdown() { return inner.shutdown(); },
        forceFlush() { return inner.forceFlush(); },
    };
    return wrapper as unknown as T;
}

/** Wrap a span exporter so names, attributes, events, links and status are scrubbed before export. */
export function createRedactingSpanExporter<T extends { export(spans: any[], cb: (r: any) => void): void; shutdown?(): Promise<void>; forceFlush?(): Promise<void> }>(inner: T): T {
    const wrapper = {
        export(spans: any[], resultCallback: (r: any) => void) {
            const out: any[] = [];
            for (const span of spans ?? []) {
                try { out.push(projectSpan(span)); } catch { /* an unprojectable span is not exported */ }
            }
            inner.export(out, resultCallback);
        },
        shutdown() { return inner.shutdown ? inner.shutdown() : Promise.resolve(); },
        forceFlush() { return inner.forceFlush ? inner.forceFlush() : Promise.resolve(); },
    };
    return wrapper as unknown as T;
}

export function redactErrorMessage(error: unknown): string {
    return redactIdentitySecrets(String((error as any)?.message ?? error));
}
