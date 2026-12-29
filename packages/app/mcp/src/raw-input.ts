/**
 * START-ID SEC-3: MCP's input boundaries read a create_session call's arguments as raw text, before the JSON-RPC message
 * is parsed. JSON.parse keeps only the last copy of a repeated key, so a repeated selector, retired or override key
 * (`{"identity":"a","identity":"b"}`) can only be seen here. Such a call gets the fixed conflict refusal as its tool
 * result and never reaches the tool, the client or the writer. Every other message passes through unchanged.
 *
 * - stdio: guardStdin wraps the process's stdin for the SDK's StdioServerTransport (one JSON-RPC message per line).
 * - HTTP: rawHttpRefusal answers a POST before the streamable HTTP transport parses its body.
 *
 * A JSON-RPC batch that carries a refused call is refused whole: each request in it gets an answer (the refused call
 * its tool refusal, the others a JSON-RPC error asking for separate calls); nothing in it is run.
 *
 * Order (r3): on a personal login whose pinned account is not confirmed now, the refused call's answer is the fixed
 * sign-in refusal (401 IDENTITY_USER_AUTHENTICATION_REQUIRED), never the conflict, as create_session answers first.
 */
import { StringDecoder } from "node:string_decoder";
import { Transform, type Readable, type Writable } from "node:stream";
import { fixedIdentityRefusal, identityBindError, IDENTITY_SELECTOR_CONFLICT, IDENTITY_USER_AUTHENTICATION_REQUIRED, isIdentitySelectorKey, rawJsonKeysAt } from "pilotswarm-sdk";
import { currentPersonalCaller } from "./personal.js";

/**
 * r3: a refused call's answer depends on the connection first. When `signInRequired()` holds (a personal login whose
 * pinned account is not confirmed now), the answer is the fixed sign-in refusal, as create_session itself answers first;
 * only otherwise the conflict.
 */
export interface RawGuardOptions {
    signInRequired?: () => boolean | Promise<boolean>;
}

/** The MCP binary's sign-in condition: a personal login (personalConnection) without a confirmed caller now. */
export async function personalSignInRequired(ctx: Parameters<typeof currentPersonalCaller>[0] & { personalConnection?: boolean }): Promise<boolean> {
    return ctx?.personalConnection === true && !(await currentPersonalCaller(ctx));
}

type JsonRpcResponse = Record<string, unknown>;

/** The tool result of a refused create_session call: the fixed code, message and fix, as the tool itself answers. */
function conflictResult(id: unknown, code: typeof IDENTITY_SELECTOR_CONFLICT | typeof IDENTITY_USER_AUTHENTICATION_REQUIRED = IDENTITY_SELECTOR_CONFLICT): JsonRpcResponse {
    const fixed = fixedIdentityRefusal(identityBindError(code))!;
    const text = JSON.stringify({ error: fixed.message, code: fixed.code, ...(fixed.fix ? { fix: fixed.fix } : {}) });
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
}

const IDENTITY_CREATE_TOOLS: ReadonlySet<unknown> = new Set(["create_session", "create_session_for_workflow"]);

/** Whether one raw message text is a session create call whose raw arguments repeat a selector-like key. */
function repeatsSelector(text: string, message: any): boolean {
    if (!message || typeof message !== "object" || message.method !== "tools/call" || !IDENTITY_CREATE_TOOLS.has(message.params?.name)) return false;
    const keys = rawJsonKeysAt(text, ["params", "arguments"]);
    if (!keys) return false;
    const seen = new Set<string>();
    for (const key of keys) {
        if (!isIdentitySelectorKey(key, { publicInput: true })) continue;
        if (seen.has(key)) return true;
        seen.add(key);
    }
    return false;
}

/** The raw text of each element of a top-level JSON array, or null when the text is not one. */
function arrayElements(text: string): string[] | null {
    const t = text.trim();
    if (!t.startsWith("[")) return null;
    const out: string[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (inString) {
            if (c === "\\") i++;
            else if (c === "\"") inString = false;
            continue;
        }
        if (c === "\"") { inString = true; if (depth === 1 && start < 0) start = i; continue; }
        if (c === "[" || c === "{") {
            if (depth === 1 && start < 0) start = i;
            depth++;
            continue;
        }
        if (c === "]" || c === "}") {
            depth--;
            if (depth === 0) { if (start >= 0) out.push(t.slice(start, i).trim()); return out; }
            continue;
        }
        if (depth === 1 && c === ",") { if (start >= 0) out.push(t.slice(start, i).trim()); start = -1; continue; }
        if (depth === 1 && start < 0 && !/\s/.test(c)) start = i;
    }
    return null;
}

/**
 * The answer to a raw JSON-RPC text that must not run (one response, or an array for a batch), or null to let it through.
 * Text that does not parse is left to the transport, which answers its own parse error.
 */
export function rawCreateSessionRefusal(text: string, signInRequired = false): JsonRpcResponse | JsonRpcResponse[] | null {
    const refusalCode = signInRequired ? IDENTITY_USER_AUTHENTICATION_REQUIRED : IDENTITY_SELECTOR_CONFLICT;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return null; }
    if (Array.isArray(parsed)) {
        const elements = arrayElements(text);
        if (!elements || elements.length !== parsed.length) return null;
        const refused = elements.map((element, i) => repeatsSelector(element, parsed[i]));
        if (!refused.some(Boolean)) return null;
        return parsed.flatMap((message: any, i) => {
            if (!message || typeof message !== "object" || message.id === undefined || message.method === undefined) return [];
            return refused[i] ? [conflictResult(message.id, refusalCode)] : [{
                jsonrpc: "2.0", id: message.id,
                error: { code: -32600, message: "This batch carries a refused create_session call; nothing in it was run. Send the calls separately." },
            }];
        });
    }
    return repeatsSelector(text, parsed) ? conflictResult((parsed as any).id ?? null, refusalCode) : null;
}

/** The answer for one raw text, asking for the sign-in condition only when the text would be refused. */
async function answerFor(text: string, options?: RawGuardOptions): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (!rawCreateSessionRefusal(text)) return null;
    let signIn = false;
    try { signIn = Boolean(await options?.signInRequired?.()); } catch { signIn = true; }
    return rawCreateSessionRefusal(text, signIn);
}

/**
 * stdin for the SDK's StdioServerTransport: complete lines pass through unchanged, in order, except a line that must not
 * run, whose answer is written to `stdout` instead. Bytes are decoded with one UTF-8 decoder for the whole stream, so a
 * character split across chunks is decoded once, whole.
 */
export function guardStdin(stdin: Readable, stdout: Writable, options?: RawGuardOptions): Readable {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const handle = async (guard: Transform, line: string, newline: string) => {
        const answer = line.trim() ? await answerFor(line.replace(/\r$/, ""), options) : null;
        if (answer) stdout.write(`${JSON.stringify(answer)}\n`);
        else guard.push(`${line}${newline}`);
    };
    const guard = new Transform({
        transform(chunk, _encoding, callback) {
            buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
            const lines: string[] = [];
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
                lines.push(buffer.slice(0, nl));
                buffer = buffer.slice(nl + 1);
            }
            (async () => { for (const line of lines) await handle(this, line, "\n"); })().then(() => callback(), callback);
        },
        flush(callback) {
            buffer += decoder.end();
            const rest = buffer;
            buffer = "";
            (rest ? handle(this, rest, "") : Promise.resolve()).then(() => callback(), callback);
        },
    });
    stdin.pipe(guard);
    return guard;
}

/** The answer to an HTTP POST that must not run, read from a copy of its body before the transport parses it; else null. */
export async function rawHttpRefusal(request: Request, options?: RawGuardOptions): Promise<Response | null> {
    if (request.method !== "POST") return null;
    let text: string;
    try { text = await request.clone().text(); } catch { return null; }
    const answer = await answerFor(text, options);
    return answer ? new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }) : null;
}
