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

const WINDOW_MS = 60_000;
/** A request that finds no room in this time fails with that reason, before the time limit of its test. */
export const MAX_WAIT_MS = 150_000;
/** An upper estimate. In 525 requests of the Copilot CLI, a token had 4.6 to 5.8 bytes. */
const BYTES_PER_TOKEN = 4;
/** The part of that estimate that a request used at least. */
const USED_AT_LEAST = 2 / 3;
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
 * What one event of a stream, or a whole JSON answer, says about its request: { error, refusal, used }.
 *   - `error`: it has an error object. Text that a model wrote is a string in an event, so a quoted error is none.
 *   - `refusal`: the error is a refusal, with its message.
 *   - `used`: the input tokens that the provider names, so it ran the model.
 */
function readEvent(event) {
    const lines = event.split(/\r\n|\r|\n/);
    const field = name => lines.filter(line => line.startsWith(`${name}:`)).map(line => line.slice(name.length + 1).trim()).join("\n");
    let payload;
    try { payload = JSON.parse(field("data") || event); } catch { return {}; }
    const { input_tokens: input, prompt_tokens: prompt, total_tokens: total } = payload?.usage ?? payload?.response?.usage ?? payload?.message?.usage ?? {};
    const used = Number(input ?? prompt ?? total) || 0;
    const isError = field("event") === "error" || payload?.type === "error";
    const error = payload?.error ?? payload?.response?.error ?? (isError ? payload : null);
    if (!error) return { error: false, used };
    const names = typeof error === "string" ? [error] : [error.code, error.type, error.status];
    if (!names.some(name => REFUSED_STATUS.has(Number(name)) || REFUSAL_NAME.test(String(name ?? "")))) return { error: true, used };
    return { error: true, used, refusal: { message: typeof error === "string" ? error : error.message ?? "the provider gave no reason" } };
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

/**
 * The line of requests for one model, first come, first served.
 *
 * The provider counts a request for a minute and reports in its headers what is
 * left. It counts all its callers, so this sees other users of the same
 * provider too. A report is trusted as far as it goes:
 *   - Answers of requests that overlapped can arrive in any order, so the lowest
 *     of their reports counts. A request sent after an answer replaces it.
 *   - An own request is taken off until a report surely contains it, or until its
 *     minute is over. So one without an answer or without headers stays off.
 * The provider counts a request at some time between its send and its answer, so
 * its minute starts at the answer. Then its tokens are free again, but only if
 * the provider surely counted them: its whole answer arrived, without an error,
 * and named the tokens that it used. No more than that number comes back.
 * While the first request waits, no later one is sent, so it waits a minute
 * after the last answer at most.
 */
export function createTokenQueue({ now = Date.now, maxWaitMs = MAX_WAIT_MS } = {}) {
    let limit = null;
    /** Counts sends and answers, to tell which came first. */
    let step = 0;
    /** Own requests until two minutes after their answer: { at, tokens, sentStep, answeredAt, answeredStep, left, used }. */
    let own = [];
    const waiting = [];

    const room = () => {
        const minuteAgo = now() - WINDOW_MS;
        const isOver = request => request.answeredAt !== null && request.answeredAt <= minuteAgo;
        const reports = own.filter(request => request.left !== null && !isOver(request));
        // Any of these can be the one that the provider counted last. That one contains all the others.
        const current = reports.filter(report => !reports.some(later => later.sentStep > report.answeredStep));
        const lastSent = Math.max(0, ...current.map(({ sentStep }) => sentStep));
        const lastAnswerAt = Math.max(...current.map(({ answeredAt }) => answeredAt));
        const contained = request => request.answeredStep !== null && request.answeredStep < lastSent;
        let left = Math.min(limit, ...current.map(report => report.left));
        for (const request of own) {
            if (!isOver(request)) {
                if (request.left === null && !contained(request)) left -= request.tokens;
            } else if (contained(request) && request.at > lastAnswerAt - WINDOW_MS) {
                // Its minute ended after the last report, so no report has these tokens yet.
                left += Math.min(request.used, request.tokens * USED_AT_LEAST);
            }
        }
        return Math.min(left, limit);
    };
    /** A request larger than the limit goes alone. */
    const fits = tokens => limit === null || room() >= Math.min(tokens, limit);
    const leave = (entry, outcome) => {
        const at = waiting.indexOf(entry);
        if (at < 0) return;
        waiting.splice(at, 1);
        if (outcome === "sent") {
            entry.request = { at: now(), tokens: entry.tokens, sentStep: ++step, answeredAt: null, answeredStep: null, left: null, used: 0 };
            own = [...own.filter(({ answeredAt }) => answeredAt === null || answeredAt > now() - 2 * WINDOW_MS), entry.request];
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
         * headers, or without any when the request ended without an answer. Only the first call counts. Call `spent` with
         * the input tokens that the provider named, when the answer proves that it ran the model.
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
                    const max = Number(headers["x-ratelimit-limit-tokens"] ?? headers["anthropic-ratelimit-tokens-limit"]);
                    const left = Number(headers["x-ratelimit-remaining-tokens"] ?? headers["anthropic-ratelimit-tokens-remaining"]);
                    const reported = max > 0 && Number.isFinite(left);
                    if (reported) limit = max;
                    Object.assign(entry.request, { answeredAt: now(), answeredStep: ++step, left: reported ? left : null });
                    advance();
                },
                spent(used) {
                    entry.request.used = used;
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
 */
function watchForRefusal(status, { record, forget, isExpected }) {
    const refused = REFUSED_STATUS.has(status);
    const decoder = new StringDecoder("utf8");
    let text = "";
    let refusal = null;
    let failed = !(status >= 200 && status < 300);
    let used = 0;
    const found = (message) => {
        if (!refusal) {
            refusal = { status, message: "the provider gave no reason" };
            record(refusal);
        }
        refusal.message = message ?? refusal.message;
    };
    const look = (event) => {
        const said = readEvent(event);
        if (said.refusal) found(said.refusal.message);
        if (said.error) failed = true;
        used = Math.max(used, said.used ?? 0);
    };
    if (refused) found();
    return {
        data(chunk) {
            text += decoder.write(chunk);
            if (refused) {
                text = text.slice(0, 64_000);
                found(REASON.exec(text)?.[1]);
                if (isExpected(text)) forget(refusal);
                return;
            }
            const events = text.split(/\r?\n\r?\n/);
            text = events.pop();
            for (const event of events) look(event);
        },
        /** The answer ended. Its last event may have no blank line after it. Returns the input tokens that it used, or 0 when the answer does not prove that the provider ran the model. */
        close() {
            if (!refused) look(text);
            return failed ? 0 : used;
        },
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

        const place = usesModel ? queueOf(route, body).enter(Math.ceil(body.length / BYTES_PER_TOKEN)) : null;
        if (place) {
            res.on("close", place.cancel);
            const wait = { at: Date.now() };
            waitsOf(file).since.add(wait);
            const outcome = await place.outcome;
            waitsOf(file).since.delete(wait);
            waitsOf(file).longest = Math.max(waitsOf(file).longest, Date.now() - wait.at);
            if (outcome === "expired") {
                const message = `the provider's token limit had no room for this request in ${MAX_WAIT_MS / 1000} seconds; it was not sent`;
                record(file, { status: null, message });
                reject(res, message);
            }
            if (outcome !== "sent") return;
        }

        // Without accept-encoding the answer is plain text, so a refusal in it can be read.
        const { "accept-encoding": _encoding, connection: _connection, upgrade: _upgrade, ...headers } = req.headers;
        const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
            method: req.method, headers: { ...headers, host: target.host },
        }, response => {
            place?.answered(response.headers);
            const watch = usesModel ? watchForRefusal(response.statusCode, {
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
            response.on("end", () => res.end());
            response.on("error", () => res.destroy());
            response.on("close", () => {
                const used = watch?.close();
                if (response.complete && used > 0) place?.spent(used);
            });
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
