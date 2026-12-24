/**
 * The gateway between the test files and a real model provider, for one
 * Vitest project of the suite (vitest.suite.config.js).
 *
 * In the real-model step it forwards each request and
 *   - paces: a request waits until the provider's token budget has room for
 *     it. The gateway reads the budget from the provider's own rate headers
 *     and never sends a request a second time.
 *   - reports: a request that the provider refused (rate limit, credential,
 *     capacity) is recorded for the test file that sent it. model-access.setup.mjs
 *     then fails the test and names the refusal.
 * In the other step it answers every request with an error: a file that is not
 * in test/real-model-files.json must not use the real provider.
 *
 * It sees providers with a base URL. A native GitHub Copilot provider has none,
 * so its requests do not pass here.
 */
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export const UNLISTED_FILE = "this test file is not in packages/sdk/test/real-model-files.json, so it may not call a real model. "
    + "Use the scripted model (test/helpers/scripted-suite.mjs), or see docs/developer/contributing/local-ci-and-tests.md";

const WINDOW_MS = 60_000;
/** An upper estimate: a request of the Copilot CLI has more than five bytes for each token. */
const BYTES_PER_TOKEN = 4;
const REFUSED_STATUS = new Set([401, 403, 429, 503, 529]);
/** A provider can refuse a request inside a stream that began with status 200. */
const STREAM_REFUSAL = /"(?:code|type)":\s*"(rate_limit_exceeded|too_many_requests|overloaded_error|insufficient_quota)"/;

/**
 * The token budget of one model: what the headers of its last answer left,
 * less the requests on their way. The provider counts all its callers, so this
 * sees other users of the same provider too. A minute after the last answer
 * the provider's window is over, and the whole limit is free again.
 */
export function createTokenBudget({ now = Date.now } = {}) {
    let limit = null;
    let remaining = 0;
    let seenAt = 0;
    let underway = 0;
    return {
        /** Whether a request of `tokens` fits now. A request larger than the limit goes alone. */
        fits(tokens) {
            if (limit === null) return true;
            const left = now() - seenAt >= WINDOW_MS ? limit : remaining;
            return left - underway >= Math.min(tokens, limit);
        },
        start(tokens) { underway += tokens; },
        end(tokens) { underway -= tokens; },
        observe(headers) {
            const max = Number(headers["x-ratelimit-limit-tokens"] ?? headers["anthropic-ratelimit-tokens-limit"]);
            const left = Number(headers["x-ratelimit-remaining-tokens"] ?? headers["anthropic-ratelimit-tokens-remaining"]);
            if (!(max > 0) || !Number.isFinite(left)) return;
            limit = max;
            remaining = left;
            seenAt = now();
        },
    };
}

/**
 * Start the gateway.
 *
 * @param {object} opts
 * @param {string[]} opts.upstreams  the base URL of each provider, by index
 * @param {boolean} opts.forward     false: refuse every request (the step without a real model)
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 *   A file uses `<url>/m/<file>/<provider index>` as the provider's base URL.
 *   `GET <url>/refusals/<file>` returns the file's refusals and forgets them.
 */
export async function startModelGateway({ upstreams, forward }) {
    const refusals = new Map();
    const refuse = (file, refusal) => refusals.set(file, [...(refusals.get(file) ?? []), refusal]);
    /** A provider limits each model on its own. */
    const budgets = new Map();
    const budgetOf = (index, body) => {
        let model = "";
        try { model = JSON.parse(body.toString("utf8")).model ?? ""; } catch { /* not a model request */ }
        const key = `${index}/${model}`;
        if (!budgets.has(key)) budgets.set(key, createTokenBudget());
        return budgets.get(key);
    };

    const server = createServer(async (req, res) => {
        const [, kind, file, index, ...rest] = req.url.split("/");
        if (kind === "refusals") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(refusals.get(file) ?? []));
            refusals.delete(file);
            return;
        }
        const chunks = [];
        try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
        const body = Buffer.concat(chunks);
        if (!forward) {
            refuse(file, { status: null, message: UNLISTED_FILE });
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: UNLISTED_FILE, type: "invalid_request_error" } }));
            return;
        }

        const budget = budgetOf(index, body);
        const tokens = Math.ceil(body.length / BYTES_PER_TOKEN);
        while (!budget.fits(tokens) && !res.destroyed) await new Promise(resolve => setTimeout(resolve, 250));
        if (res.destroyed) return;
        budget.start(tokens);
        let underway = true;
        const settled = () => {
            if (underway) budget.end(tokens);
            underway = false;
        };

        const base = new URL(upstreams[Number(index)]);
        const target = new URL(`${base.origin}${base.pathname.replace(/\/$/, "")}/${rest.join("/")}`);
        const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
            method: req.method, headers: { ...req.headers, host: target.host },
        }, response => {
            // The headers already count this request.
            budget.observe(response.headers);
            settled();
            res.writeHead(response.statusCode, response.headers);
            let tail = "";
            response.on("data", chunk => {
                tail = (tail + chunk.toString("utf8")).slice(-8_000);
                res.write(chunk);
            });
            response.on("end", () => {
                res.end();
                const inStream = STREAM_REFUSAL.exec(tail)?.[1] ?? null;
                if (REFUSED_STATUS.has(response.statusCode) || inStream) {
                    refuse(file, { status: response.statusCode, message: /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(tail)?.[1] ?? inStream ?? "no message" });
                }
            });
            response.on("error", () => res.destroy());
        });
        upstream.on("close", settled);
        upstream.on("error", error => {
            if (res.destroyed) return;
            refuse(file, { status: null, message: `the provider did not answer: ${error.code ?? error.message}` });
            res.destroy();
        });
        res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
        upstream.end(body);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        async close() {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        },
    };
}
