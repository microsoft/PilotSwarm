/**
 * The gateway between the test files and a real model provider, for one
 * Vitest project of the suite (vitest.suite.config.js).
 *
 * In the real-model step it forwards each request and
 *   - paces: requests wait in line until the provider's token budget has room
 *     for the first of them. The gateway reads the budget from the provider's
 *     own rate headers and never sends a request a second time.
 *   - reports: a request that the provider refused (rate limit, credential,
 *     capacity) is recorded for the test file that sent it, also when a later
 *     one succeeds. model-access.setup.mjs then fails the test and names the
 *     refusal. For a test that failed, it also says how long a request waited.
 * In the other step it answers every model request with an error: a file that
 * is not in test/real-model-files.json must not use the real provider.
 *
 * A provider with a base URL and the native GitHub Copilot path both pass here.
 */
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { StringDecoder } from "node:string_decoder";

export const UNLISTED_FILE = "this test file is not in packages/sdk/test/real-model-files.json, so it may not call a real model. "
    + "Use the scripted model (test/helpers/scripted-suite.mjs), or see docs/developer/contributing/local-ci-and-tests.md";

/**
 * GitHub Copilot's own API, by the environment variable that names it: COPILOT_API_URL for the requests of the Copilot
 * runtime, the other one for copilot-chat-completions-live.test.js. The other routes are the providers of the catalog.
 */
export const NATIVE_ROUTES = { COPILOT_API_URL: "copilot", PILOTSWARM_COPILOT_API_URL: "copilot-chat" };
export const NATIVE_UPSTREAM = "https://api.githubcopilot.com";

/**
 * A typesafe provider must keep an HTTPS base URL that ends in /v1, so it cannot name the gateway. Outside the
 * real-model step it gets this address, which never resolves and says why.
 */
export const UNLISTED_DECISION_URL = "https://not-in-real-model-files.invalid/v1";

/**
 * A client that sends this header gets status 102 (Processing) twice when its request waits in the line: at the begin of
 * the wait, and when the request goes to the provider.
 */
export const TELL_WHEN_SENT = "x-tell-when-sent";

const WINDOW_MS = 60_000;
/** A request that finds no room in this time fails with that reason, before the time limit of its test. */
export const MAX_WAIT_MS = 150_000;
/** An upper estimate. In 525 requests of the Copilot CLI, a token had 4.6 to 5.8 bytes. */
const BYTES_PER_TOKEN = 4;
/** Requests that use tokens. The others (a model list, for example) pass in both steps. */
const MODEL_PATH = /\/(?:completions|responses|messages|embeddings)(?:[/?]|$)/;
const REFUSED_STATUS = new Set([401, 403, 429, 503, 529]);
/** How providers name a refusal: a rate, a quota, no capacity, or a credential that is not accepted. */
const REFUSAL_NAME = /rate_?limit|too_?many_?requests|overloaded|capacity|slow_down|unavailable|quota|exhausted|billing|authentication|unauthorized|permission|forbidden|invalid_api_key/i;
const REASON = /"message":\s*"((?:[^"\\]|\\.)*)"/;
/**
 * Two opt-in live files ask GitHub Copilot for a model without the integration id that the model needs, and check that
 * Copilot says no. Only that request, with only that answer, is no refusal. The other requests of these files carry the id.
 */
const ASKS_WITHOUT_ID = {
    "copilot-chat-completions-live": { route: NATIVE_ROUTES.PILOTSWARM_COPILOT_API_URL, usualId: () => "copilot-developer-cli" },
    // Only this file reads the variable.
    "copilot-integration-id-live": { route: NATIVE_ROUTES.COPILOT_API_URL, usualId: () => process.env.PILOTSWARM_COPILOT_INTEGRATION_ID || "copilot-developer-cli" },
};
const NOT_OFFERED = /not available for integrator/i;
function isExpectedNo({ file, route, integrationId, status, text }) {
    const asks = Object.hasOwn(ASKS_WITHOUT_ID, file) ? ASKS_WITHOUT_ID[file] : null;
    return asks?.route === route && integrationId !== asks.usualId() && status === 403 && NOT_OFFERED.test(text);
}

/**
 * The refusal in one event of a stream that began with status 200, or in a whole JSON answer. A provider names it in the
 * event's error object. Text that a model wrote is a string there, so an answer that quotes an error is none.
 */
function refusalIn(event) {
    const lines = event.split("\n");
    const field = name => lines.filter(line => line.startsWith(`${name}:`)).map(line => line.slice(name.length + 1).trim()).join("\n");
    let payload;
    try { payload = JSON.parse(field("data") || event); } catch { return null; }
    const isError = field("event") === "error" || payload?.type === "error";
    const error = payload?.error ?? payload?.response?.error ?? (isError ? payload : null);
    if (!error) return null;
    const names = typeof error === "string" ? [error] : [error.code, error.type, error.status];
    if (!names.some(name => REFUSED_STATUS.has(Number(name)) || REFUSAL_NAME.test(String(name ?? "")))) return null;
    return { message: typeof error === "string" ? error : error.message ?? "the provider gave no reason" };
}

/** The address of `upstream` behind the gateway. It keeps the path and the query, because the registry reads them. */
export function behindGateway(gatewayUrl, file, route, upstream) {
    const { pathname, search } = new URL(upstream);
    return `${gatewayUrl}/m/${file}/${route}${pathname === "/" ? "" : pathname}${search}`;
}

/** The catalog of one test file: each provider with a base URL gets its address behind the gateway. */
export function catalogBehindGateway(catalog, { url, file, forward }) {
    return {
        ...catalog,
        providers: catalog.providers.map((provider, index) => {
            if (!provider.baseUrl) return provider;
            if (provider.type === "typesafe") return forward ? provider : { ...provider, baseUrl: UNLISTED_DECISION_URL };
            return { ...provider, baseUrl: behindGateway(url, file, index, provider.baseUrl) };
        }),
    };
}

/** Seconds until the whole limit is free: "48", "6m0s", "120ms" or a date. Null when the provider does not say. */
function secondsUntilFull(reset, now) {
    if (reset === undefined || reset === "") return null;
    if (Number.isFinite(Number(reset))) return Number(reset);
    const parts = [...String(reset).matchAll(/([\d.]+)(ms|h|m|s)/g)];
    if (parts.length > 0 && parts.map(([part]) => part).join("") === reset) {
        return parts.reduce((sum, [, amount, unit]) => sum + Number(amount) * { h: 3600, m: 60, s: 1, ms: 0.001 }[unit], 0);
    }
    const date = Date.parse(reset);
    return Number.isNaN(date) ? null : Math.max(0, (date - now) / 1000);
}

/**
 * What the headers of an answer say, or null without a balance: { limit, left, refill, fullAfterMs, periodMs }.
 *   - `refill`: the tokens that come back in a second.
 *   - `fullAfterMs`: until then the report counts, unless a later one replaces it.
 *   - `periodMs`: the time in which a whole limit comes back.
 */
function reportIn(headers, now) {
    const of = (openai, anthropic) => headers[`x-ratelimit-${openai}`] ?? headers[`anthropic-ratelimit-${anthropic}`];
    const limit = Number(of("limit-tokens", "tokens-limit"));
    const left = Number(of("remaining-tokens", "tokens-remaining"));
    if (!(limit > 0) || !Number.isFinite(left)) return null;
    const seconds = secondsUntilFull(of("reset-tokens", "tokens-reset"), now);
    const missing = limit - left;
    if (seconds === null || missing <= 0) return { limit, left, refill: 0, fullAfterMs: WINDOW_MS, periodMs: WINDOW_MS };
    // A provider may drop the part of a second, so one is added. No more than the limit comes back in a minute.
    const refill = Math.min(missing / (seconds + 1), limit * 1_000 / WINDOW_MS);
    return { limit, left, refill, fullAfterMs: Math.max(WINDOW_MS, missing / refill * 1_000), periodMs: Math.max(WINDOW_MS, seconds * 1_000 * limit / missing) };
}

/**
 * The line of requests for one model, first come, first served.
 *
 * The provider reports in its headers how many tokens are left, and in how many
 * seconds all of them are free. They come back evenly: 50,000 of 300,000 left
 * and 50 seconds mean 5,000 more in each second. The report counts all callers,
 * so this sees other users of the same provider too. It is trusted as far as it
 * goes:
 *   - Answers of requests that overlapped can arrive in any order, so the lowest
 *     of their reports counts. A request sent after an answer replaces it.
 *   - An own request is taken off until a report surely contains it, or until the
 *     provider had the time to give a whole limit back: a minute, or more when its
 *     reports say so. So one without an answer or without headers stays off.
 *   - Without the number of seconds, nothing comes back before a minute has
 *     passed since the report.
 * No later request overtakes the first one. While it waits, a late answer to an
 * earlier request can move the estimate of the room up or down.
 */
export function createTokenQueue({ now = Date.now, maxWaitMs = MAX_WAIT_MS } = {}) {
    let limit = null;
    let periodMs = WINDOW_MS;
    /** Counts sends and answers, to tell which came first. */
    let step = 0;
    /** Own requests until they are over: { tokens, sentStep, answeredAt, answeredStep, report }. */
    let own = [];
    const waiting = [];

    const isOver = ({ answeredAt, report }) => answeredAt !== null && now() - answeredAt >= (report?.fullAfterMs ?? periodMs);
    const room = () => {
        const recent = own.filter(request => !isOver(request));
        const reports = recent.filter(({ report }) => report !== null);
        // Any of these can be the one that the provider counted last. That one contains all the others.
        const current = reports.filter(({ answeredStep }) => !reports.some(({ sentStep }) => sentStep > answeredStep));
        const lastSent = Math.max(0, ...current.map(({ sentStep }) => sentStep));
        const isContained = ({ answeredStep }) => answeredStep !== null && answeredStep < lastSent;
        const left = Math.min(limit, ...current.map(({ report, answeredAt }) => report.left + report.refill * (now() - answeredAt) / 1_000));
        return recent.filter(request => request.report === null && !isContained(request)).reduce((sum, { tokens }) => sum - tokens, left);
    };
    /** A request larger than the limit goes alone. */
    const fits = tokens => limit === null || room() >= Math.min(tokens, limit);
    const leave = (entry, outcome) => {
        const at = waiting.indexOf(entry);
        if (at < 0) return;
        waiting.splice(at, 1);
        if (outcome === "sent") {
            entry.request = { tokens: entry.tokens, sentStep: ++step, answeredAt: null, answeredStep: null, report: null };
            own = [...own.filter(request => !isOver(request)), entry.request];
        }
        entry.resolve(outcome);
    };
    const advance = () => {
        for (const entry of [...waiting]) if (now() - entry.since >= maxWaitMs) leave(entry, "expired");
        while (waiting.length > 0 && fits(waiting[0].tokens)) leave(waiting[0], "sent");
    };
    return {
        /**
         * `outcome` resolves to "sent", "expired" or, after `cancel`, "cancelled". After "sent", call `answered` with the
         * headers, or without any when the request ended without an answer. Only the first call counts.
         */
        enter(tokens) {
            const entry = { tokens, since: now(), request: null };
            const outcome = new Promise(resolve => { entry.resolve = resolve; });
            waiting.push(entry);
            advance();
            return {
                outcome,
                cancel() {
                    leave(entry, "cancelled");
                    advance();
                },
                answered(headers = {}) {
                    if (entry.request.answeredAt !== null) return;
                    const report = reportIn(headers, now());
                    if (report) ({ limit, periodMs } = report);
                    Object.assign(entry.request, { answeredAt: now(), answeredStep: ++step, report });
                    advance();
                },
            };
        },
        /** Look at the clock: the window ends, and a wait expires, without another request. */
        tick: advance,
    };
}

/**
 * Reads one answer as it arrives. A refusal counts when its status or its error
 * event arrives: a client may never read the rest. The reason is added later.
 * An answer that is no event stream is read as a whole, at its end.
 */
function watchForRefusal(status, isStream, { record, forget, isExpected }) {
    const refused = REFUSED_STATUS.has(status);
    const decoder = new StringDecoder("utf8");
    let text = "";
    let atStart = true;
    let endedInCr = false;
    let refusal = null;
    const found = (message) => {
        if (!refusal) {
            refusal = { status, message: "the provider gave no reason" };
            record(refusal);
        }
        refusal.message = message ?? refusal.message;
    };
    const look = (event) => {
        const inEvent = refusalIn(event);
        if (inEvent) found(inEvent.message);
    };
    if (refused) found();
    return {
        data(chunk) {
            let part = decoder.write(chunk);
            if (part === "") return;
            // A byte order mark is no part of the first line.
            if (atStart) part = part.replace(/^\uFEFF/, "");
            atStart = false;
            if (refused) {
                text += part;
                text = text.slice(0, 64_000);
                found(REASON.exec(text)?.[1]);
                if (isExpected(text)) forget(refusal);
                return;
            }
            // A line of a stream ends in LF, CR LF or CR. The CR and the LF of one end can come in two chunks.
            text += (endedInCr && part[0] === "\n" ? part.slice(1) : part).replace(/\r\n?/g, "\n");
            endedInCr = part.endsWith("\r");
            if (!isStream) return;
            const events = text.split("\n\n");
            text = events.pop();
            for (const event of events) look(event);
        },
        /** The end of the answer: the last event may have no blank line after it. */
        close() { if (!refused) look(text); },
    };
}

/**
 * Start the gateway.
 *
 * @param {object} opts
 * @param {Record<string, string|null>} opts.upstreams  the base URL of each route
 * @param {boolean} opts.forward  false: refuse every model request (the step without a real model)
 * @param {typeof createTokenQueue} [opts.createQueue]  for a test with its own clock
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 *   A file uses `behindGateway(url, file, route, upstream)` as a base URL.
 *   `GET <url>/report/<file>` returns `{ refusals, longestWaitMs }` of the file since the last report.
 */
export async function startModelGateway({ upstreams, forward, createQueue = createTokenQueue }) {
    const refusals = new Map();
    const record = (file, refusal) => refusals.set(file, [...(refusals.get(file) ?? []), refusal]);
    /** By file: how long its requests waited in line, and since when others still wait. */
    const waits = new Map();
    const waitsOf = (file) => {
        if (!waits.has(file)) waits.set(file, { longest: 0, since: new Set() });
        return waits.get(file);
    };
    const reportOf = (file) => {
        const { longest, since } = waitsOf(file);
        const report = { refusals: refusals.get(file) ?? [], longestWaitMs: Math.max(longest, ...[...since].map(({ at }) => Date.now() - at)) };
        refusals.delete(file);
        waitsOf(file).longest = 0;
        return report;
    };
    const forget = (file, refusal) => refusals.set(file, (refusals.get(file) ?? []).filter(entry => entry !== refusal));
    /** A provider limits each model on its own. */
    const queues = new Map();
    const queueOf = (route, body) => {
        let model = "";
        try { model = JSON.parse(body.toString("utf8")).model ?? ""; } catch { /* the provider will say so */ }
        const key = `${route}/${model}`;
        if (!queues.has(key)) queues.set(key, createQueue());
        return queues.get(key);
    };
    const clock = setInterval(() => { for (const queue of queues.values()) queue.tick(); }, 250);
    const reject = (res, message) => {
        // 400: the Copilot CLI does not send such a request again.
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
    };

    const answer = async (req, res) => {
        const [, kind, file, route] = req.url.split("/");
        if (kind === "report") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(reportOf(file)));
            return;
        }
        const chunks = [];
        try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
        const body = Buffer.concat(chunks);
        // The Copilot runtime calls the GitHub tool server at the root of COPILOT_API_URL, without the path of its file.
        const named = kind === "m";
        const target = named
            ? new URL(new URL(upstreams[route]).origin + req.url.slice(`/m/${file}/${route}`.length))
            : new URL(new URL(upstreams[NATIVE_ROUTES.COPILOT_API_URL]).origin + req.url);
        const usesModel = req.method === "POST" && MODEL_PATH.test(target.pathname);
        if (usesModel && !named) {
            reject(res, `a model request without the name of its test file: ${req.url}`);
            return;
        }
        if (usesModel && !forward) {
            record(file, { status: null, message: UNLISTED_FILE });
            reject(res, UNLISTED_FILE);
            return;
        }

        const tells = Boolean(req.headers[TELL_WHEN_SENT]);
        const place = usesModel ? queueOf(route, body).enter(Math.ceil(body.length / BYTES_PER_TOKEN)) : null;
        if (place) {
            res.on("close", place.cancel);
            const wait = { at: Date.now() };
            waitsOf(file).since.add(wait);
            // Status 102 tells the recorder when a wait in the line begins, and below when it ends. Without a wait there is none.
            let inLine = true;
            place.outcome.then(() => { inLine = false; });
            await null; // Runs after the line above when the request was sent at once.
            const waited = inLine;
            if (waited && tells) res.writeProcessing();
            const outcome = await place.outcome;
            waitsOf(file).since.delete(wait);
            waitsOf(file).longest = Math.max(waitsOf(file).longest, Date.now() - wait.at);
            if (outcome === "expired") {
                const message = `the provider's token limit had no room for this request in ${MAX_WAIT_MS / 1000} seconds; it was not sent`;
                record(file, { status: null, message });
                reject(res, message);
            }
            if (outcome !== "sent") return;
            if (waited && tells) res.writeProcessing();
        }

        // Without accept-encoding the answer is plain text, so a refusal in it can be read.
        const { [TELL_WHEN_SENT]: _tell, "accept-encoding": _encoding, connection: _connection, upgrade: _upgrade, ...headers } = req.headers;
        const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
            method: req.method, headers: { ...headers, host: target.host },
        }, response => {
            place?.answered(response.headers);
            const watch = usesModel ? watchForRefusal(response.statusCode, /event-stream/i.test(response.headers["content-type"] ?? ""), {
                record: refusal => record(file, refusal),
                forget: refusal => forget(file, refusal),
                isExpected: text => isExpectedNo({
                    file, route, integrationId: req.headers["copilot-integration-id"], status: response.statusCode, text,
                }),
            }) : null;
            res.writeHead(response.statusCode, response.headers);
            response.on("data", chunk => {
                watch?.data(chunk);
                res.write(chunk);
            });
            response.on("end", () => {
                // Before the client has its whole answer, and can ask for the report.
                watch?.close();
                res.end();
            });
            response.on("error", () => res.destroy());
            response.on("close", () => watch?.close());
        });
        upstream.on("close", () => place?.answered());
        upstream.on("error", error => {
            if (res.destroyed || res.headersSent) return;
            if (usesModel) record(file, { status: null, message: `the provider did not answer: ${error.code ?? error.message}` });
            res.destroy();
        });
        res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
        if (res.destroyed) upstream.destroy();
        upstream.end(body);
    };
    const server = createServer((req, res) => {
        answer(req, res).catch(error => {
            if (res.headersSent) res.destroy();
            else reject(res, `the model gateway cannot send ${req.method} ${req.url}: ${error.message}`);
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        async close() {
            clearInterval(clock);
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        },
    };
}
