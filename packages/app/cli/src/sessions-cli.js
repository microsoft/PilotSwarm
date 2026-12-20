/**
 * `pilotswarm sessions create [--identity <name>]` (START-ID item 6, ruling R1 = A).
 *
 * The argv is checked locally, in the same order as every other surface (readCreateSelector): a repeated identity flag,
 * a retired --identity-mode, two different selector spellings, a missing or malformed name and any other identity-like
 * flag each exit 2 with the spec's fixed envelope on stderr, before any request. Omission sends no selector; one name
 * is passed unchanged. There is no fallback: the flag is never dropped, the account or credential never switched and a
 * create never retried. The create itself goes through the signed-in web client (`deps.createSession`).
 */
import { fixedIdentityRefusal, readCreateSelector } from "pilotswarm-sdk";

export const SESSIONS_USAGE = `
USAGE
  pilotswarm sessions create [--identity <name>] [--agent <name>] [--model <model>] [--title <title>] [--json]

  Creates a new independent session through the Web API you signed in to (pilotswarm auth login --api-url <url>).

OPTIONS
  --identity <name>   The logical identity to bind the new session to, exactly as registered (for example as-me).
                      Omit it for the deployment's default. Children always inherit; this applies to new sessions only.
  --agent <name>      Bind the session to a named agent.
  --model <model>     The model to use.
  --title <title>     The session title.
  --json              Print the result, or the refusal, as JSON.

EXIT CODES
  0  created
  1  the Web API refused, or identity selection could not be confirmed (nothing is retried)
  2  the arguments were refused locally; no request was made
`.trim();

const IDENTITY_LIKE_FLAG = /^--(?:identity|logical[-_]?identity)/i;
/** Flag spellings and the selector key each stands for (the deprecated id spellings let a mix be told apart). */
const SELECTOR_FLAGS = new Map([
    ["--identity", "identity"],
    ["--identity-id", "identity_id"], ["--identity_id", "identity_id"], ["--identityId", "identity_id"],
    ["--identity-mode", "identity_mode"], ["--identity_mode", "identity_mode"], ["--identityMode", "identity_mode"],
]);
const VALUE_FLAGS = new Set(["--agent", "--model", "--title"]);

function refusal(error) {
    const fixed = fixedIdentityRefusal(error);
    if (!fixed) throw error;
    return { ok: false, exitCode: 2, envelope: { ok: false, code: fixed.code, error: fixed.message, ...(fixed.fix ? { fix: fixed.fix } : {}) } };
}

/** Parses `sessions create` arguments: { ok: true, options } or { ok: false, exitCode, envelope|message }. */
export function parseSessionsCreateArgs(argv) {
    const raw = {};
    const rawKeys = [];
    const options = {};
    for (let i = 0; i < argv.length; i++) {
        const token = String(argv[i]);
        const eq = token.indexOf("=");
        const flag = token.startsWith("--") && eq > 0 ? token.slice(0, eq) : token;
        const inline = token.startsWith("--") && eq > 0 ? token.slice(eq + 1) : undefined;
        if (IDENTITY_LIKE_FLAG.test(flag)) {
            const key = SELECTOR_FLAGS.get(flag) ?? flag.slice(2);
            let value = inline;
            if (value === undefined) {
                const next = argv[i + 1];
                if (next !== undefined && !String(next).startsWith("--")) { value = String(next); i++; }
            }
            rawKeys.push(key);
            raw[key] = value;
            continue;
        }
        if (flag === "--json") { options.json = true; continue; }
        if (VALUE_FLAGS.has(flag)) {
            const value = inline ?? argv[++i];
            if (value === undefined || String(value).startsWith("--")) return { ok: false, exitCode: 2, message: `${flag} needs a value.` };
            options[flag.slice(2)] = String(value);
            continue;
        }
        return { ok: false, exitCode: 2, message: `Unknown option: ${token}` };
    }
    try {
        const selection = readCreateSelector(raw, { accepted: ["identity", "identity_id"], rawKeys });
        // The CLI takes --identity only: a deprecated id spelling on its own is an unsupported spelling, not a selector.
        if (selection.identityId !== undefined && !Object.hasOwn(raw, "identity")) {
            readCreateSelector({ identity_id: raw.identity_id });
        }
        if (selection.identityId !== undefined) options.identity = selection.identityId;
    } catch (error) {
        return refusal(error);
    }
    return { ok: true, options };
}

function printRefusal(envelope, json, stderr) {
    if (json) stderr(JSON.stringify(envelope));
    else {
        stderr(`${envelope.code}: ${envelope.error}`);
        if (envelope.fix) stderr(envelope.fix);
    }
}

/**
 * Runs `pilotswarm sessions <args>`. deps: { stdout, stderr, createSession(options) } — createSession creates through the
 * signed-in web client (explicit selection only on its named create operation) and returns the session view.
 */
export async function runSessionsCommand(argv, deps) {
    const stdout = deps?.stdout ?? ((line) => console.log(line));
    const stderr = deps?.stderr ?? ((line) => console.error(line));
    const [command, ...rest] = argv;
    if (!command || command === "--help" || command === "-h" || (command === "create" && (rest.includes("--help") || rest.includes("-h")))) {
        stdout(SESSIONS_USAGE);
        return 0;
    }
    if (command !== "create") {
        stderr(`Unknown sessions command: ${command}`);
        return 2;
    }
    const parsed = parseSessionsCreateArgs(rest);
    if (!parsed.ok) {
        if (parsed.envelope) printRefusal(parsed.envelope, rest.includes("--json"), stderr);
        else stderr(parsed.message);
        return parsed.exitCode;
    }
    const { json, ...options } = parsed.options;
    try {
        const view = await deps.createSession(options);
        stdout(json ? JSON.stringify(view) : String(view?.sessionId ?? ""));
        return 0;
    } catch (error) {
        const fixed = fixedIdentityRefusal(error);
        const envelope = fixed
            ? { ok: false, code: fixed.code, error: fixed.message, ...(fixed.fix ? { fix: fixed.fix } : {}) }
            : { ok: false, code: String(error?.code ?? "ERROR"), error: String(error?.message ?? error) };
        printRefusal(envelope, json, stderr);
        return 1;
    }
}
