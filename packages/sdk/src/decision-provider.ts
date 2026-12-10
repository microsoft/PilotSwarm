/**
 * The Workflow Decision provider boundary (design v11, docs/proposals/workflow-decision-node.md): the provider-neutral
 * DecisionProvider contract, the confidence policy that turns a normalized answer into the semantic node output, and
 * the adapters for the System One protocol: Microsoft Foundry (Microsoft-Decision-1.1) and TypeSafe (Jev, provider type
 * `typesafe`), plus GitHub Copilot decision models (provider type `github`), asked through the worker's Copilot runtime.
 *
 * Workflow core never sees a provider type, endpoint or credential mode. The adapter owns the endpoint derivation, the
 * credential (the instance's key, foundry-wif workload identity, a TypeSafe bearer key, or the GitHub provider's token;
 * never a fallback from one to another), the provider's question limits, exactly
 * one HTTP call with no retry, the mapping onto existing Workflow runtime error codes, and strict normalization of the
 * answer. Usage is returned beside the answer, never inside it, and no transport evidence enters the result.
 */
import { foundryBearerTokenProvider } from "./foundry-credentials.js";
import type { ResolvedProvider } from "./model-providers.js";
import type { RuntimeErrorCode, WorkflowIRDecision, WorkflowIRDecisionQuestion } from "./workflow/compiler.js";
import type { JsonValue } from "./workflow/json.js";

// ─── Contract ────────────────────────────────────────────────────

export type DecisionQuestion = WorkflowIRDecisionQuestion;

export type DecisionRequest = {
    /** The provider's deployment name for the Decision model. */
    model: string;
    state: JsonValue;
    question: DecisionQuestion;
    timeoutMs: number;
    signal: AbortSignal;
};

export type DecisionChoiceAnswer = { questionType: "choice"; selection: string; probabilities: Record<string, number> };
export type DecisionNoulAnswer = { questionType: "noul"; probability: number; probabilities: { yes: number; no: number } };
export type DecisionScoreLevel = { label: string; probability: number };
export type DecisionScoreAnswer = { questionType: "score"; score: number; levels: DecisionScoreLevel[] };
export type DecisionAnswer = DecisionChoiceAnswer | DecisionNoulAnswer | DecisionScoreAnswer;

/** Reported token counts; null when usage is missing or is not two whole, non-negative counts (unknown). */
export type DecisionUsage = { inputTokens: number; outputTokens: number };
export type DecisionHttpStatusClass = "1xx" | "2xx" | "3xx" | "4xx" | "5xx";

/** Optional transport evidence for runtime telemetry only; it never enters the semantic node output. */
export type DecisionProviderTelemetry = { httpStatusClass?: DecisionHttpStatusClass };

export type DecisionResponse = {
    answer: DecisionAnswer;
    usage: DecisionUsage | null;
    telemetry?: DecisionProviderTelemetry;
};

export interface DecisionProvider {
    /** Refuse a question this provider cannot take (invalid_input), before any claim or call. Absent: every question. */
    validate?(question: DecisionQuestion): void;
    decide(input: DecisionRequest): Promise<DecisionResponse>;
}

export type DecisionFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * One `decisions.ask` call on a Copilot runtime started with the `DECISIONS_API` feature flag, asked as `gitHubToken`.
 * The worker supplies it from its pooled Copilot clients. It resolves with the runtime's raw result, which the adapter
 * normalizes strictly, and rejects with the SDK's error (`decisionErrorKind` reads its kind).
 */
export type CopilotDecisionsAsk = (gitHubToken: string, request: CopilotDecisionsRequest, signal: AbortSignal) => Promise<unknown>;

/** The Copilot runtime's `decisions.ask` request (@github/copilot-sdk `DecisionsAskRequest`) as this adapter sends it. */
export type CopilotDecisionsRequest = {
    model: string;
    context: { kind: "json"; value: JsonValue } | { kind: "text"; text: string };
    questions: [CopilotDecisionQuestion];
    timeoutMs: number;
    purpose: string;
};

export type CopilotDecisionQuestion =
    | { kind: "boolean"; name: string; instructions: string; whenTrue?: string; whenFalse?: string }
    | { kind: "choice"; name: string; instructions: string; options: Array<{ value: string; description: string }> }
    | { kind: "score"; name: string; instructions: string; levels: Array<{ label: string; description: string }> };

export type DecisionProviderDeps = {
    fetch?: DecisionFetch;
    /** The workload-identity bearer token source. Defaults to the Foundry credential helper. */
    getAccessToken?: () => Promise<string>;
    /** The Copilot runtime for a `github` provider. Without it a `github` provider is `unavailable` at creation. */
    copilotDecisions?: CopilotDecisionsAsk;
};

export type DecisionAuth = "api-key" | "workload-identity" | "bearer-key" | "github-token";
export type DecisionQualificationFailure = "unsupported_base_url" | "unsupported_auth";
export type DecisionQualification =
    | { qualified: true; endpoint: string; auth: DecisionAuth }
    | { qualified: false; reason: DecisionQualificationFailure };

/** The existing Workflow runtime error codes a Decision provider call can end with. */
export type DecisionProviderErrorCode = Extract<RuntimeErrorCode,
    "invalid_input" | "invalid_output" | "timed_out" | "cancelled" | "forbidden" | "unavailable" | "execution_failed">;

/** A Decision provider failure. Its message never carries a key, token, request ID, HTTP status or provider body. */
export class DecisionProviderError extends Error {
    readonly code: DecisionProviderErrorCode;
    /** Why the provider is not qualified, on the `unavailable` error that createDecisionProvider throws. */
    readonly reason?: DecisionQualificationFailure;
    /** Optional transport evidence for runtime telemetry only; never a raw provider error. */
    readonly telemetry?: DecisionProviderTelemetry;
    /** Independently normalized usage, even when the semantic answer is invalid. */
    readonly usage?: DecisionUsage | null;

    constructor(code: DecisionProviderErrorCode, message: string,
        options: { reason?: DecisionQualificationFailure; cause?: unknown; telemetry?: DecisionProviderTelemetry;
            usage?: DecisionUsage | null } = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = "DecisionProviderError";
        this.code = code;
        if (options.reason !== undefined) this.reason = options.reason;
        if (options.telemetry !== undefined) this.telemetry = options.telemetry;
        if (options.usage !== undefined) this.usage = options.usage;
    }
}

// ─── Confidence policy and semantic node output ──────────────────

export type DecisionPolicy = { minimumProbability: number | null; uncertain: boolean };
export type DecisionModelIdentity = { qualified: string };

export type DecisionChoiceOutput = {
    questionType: "choice";
    outcome: string;
    selection: string;
    confidence: number;
    probabilities: Record<string, number>;
    policy: DecisionPolicy;
    model: DecisionModelIdentity;
};

export type DecisionNoulOutput = {
    questionType: "noul";
    outcome: "yes" | "no" | "uncertain";
    selection: "yes" | "no";
    confidence: number;
    probability: number;
    probabilities: { yes: number; no: number };
    policy: DecisionPolicy;
    model: DecisionModelIdentity;
};

export type DecisionScoreOutput = {
    questionType: "score";
    outcome: "scored";
    score: number;
    levels: DecisionScoreLevel[];
    model: DecisionModelIdentity;
};

export type DecisionNodeOutput = DecisionChoiceOutput | DecisionNoulOutput | DecisionScoreOutput;

export type DecisionPolicyInput = {
    question: DecisionQuestion;
    confidence?: WorkflowIRDecision["confidence"];
    answer: DecisionAnswer;
    /** The qualified Decision model (`provider:model`) the node ran with. */
    model: string;
};

/**
 * The semantic node output for a normalized answer. The provider's selection is authoritative: choice confidence is
 * the selected option's probability; noul selects yes at p >= 0.5 with confidence max(p, 1 - p); either routes
 * `uncertain` only when confidence is strictly below minimumProbability. Score always routes `scored`. Nothing is
 * re-sorted or re-derived, and the input is not changed.
 */
export function applyDecisionPolicy(input: DecisionPolicyInput): DecisionNodeOutput {
    const { question, confidence, answer, model } = input;
    if (answer.questionType !== question.type) {
        throw new DecisionProviderError("invalid_output", "The Decision answer does not match the question type.");
    }
    const identity = { qualified: model };
    if (answer.questionType === "score") {
        return {
            questionType: "score",
            outcome: "scored",
            score: answer.score,
            levels: answer.levels.map(level => ({ label: level.label, probability: level.probability })),
            model: identity,
        };
    }
    const minimumProbability = confidence?.minimumProbability ?? null;
    const policyFor = (value: number): DecisionPolicy => ({
        minimumProbability,
        uncertain: minimumProbability !== null && value < minimumProbability,
    });
    if (answer.questionType === "choice") {
        const value = Object.hasOwn(answer.probabilities, answer.selection) ? answer.probabilities[answer.selection] : undefined;
        if (!isProbability(value)) {
            throw new DecisionProviderError("invalid_output", "The choice answer has no probability for its selection.");
        }
        const policy = policyFor(value);
        return {
            questionType: "choice",
            outcome: policy.uncertain ? "uncertain" : answer.selection,
            selection: answer.selection,
            confidence: value,
            probabilities: { ...answer.probabilities },
            policy,
            model: identity,
        };
    }
    const probability = answer.probability;
    if (!isProbability(probability)) {
        throw new DecisionProviderError("invalid_output", "The noul answer has no probability from 0 to 1.");
    }
    const selection = probability >= 0.5 ? "yes" : "no";
    const value = Math.max(probability, 1 - probability);
    const policy = policyFor(value);
    return {
        questionType: "noul",
        outcome: policy.uncertain ? "uncertain" : selection,
        selection,
        confidence: value,
        probability,
        probabilities: { yes: answer.probabilities.yes, no: answer.probabilities.no },
        policy,
        model: identity,
    };
}

// ─── Foundry systemone adapter (v1) ──────────────────────────────

const FOUNDRY_OPENAI_V1 = "/openai/v1";
const FOUNDRY_DECISION_PATH = "/providers/microsoft/v1/systemone";
/** A longer setTimeout delay fires at once. A Workflow decision allows at most one day. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Raw provider bodies are bounded at the existing 1 MiB Workflow RPC body limit. */
export const DECISION_RESPONSE_MAX_BYTES = 1024 * 1024;

/** The System One protocol's adapters: Microsoft Foundry and TypeSafe. They differ in endpoint, credential, limits and errors. */
type SystemOneAdapter = "foundry" | "typesafe";

type SystemOneTarget = { adapter: SystemOneAdapter; endpoint: string } & (
    | { auth: "api-key"; apiKey: string }
    | { auth: "bearer-key"; apiKey: string }
    | { auth: "workload-identity" });

type SystemOneCredential =
    | { auth: "api-key"; apiKey: string }
    | { auth: "bearer-key"; apiKey: string }
    | { auth: "workload-identity"; getAccessToken: () => Promise<string> };

type SystemOneCall = {
    adapter: SystemOneAdapter;
    endpoint: string;
    credential: SystemOneCredential;
    send: DecisionFetch;
    /** The provider type's fixed, non-credential headers (ModelProviderConfig.headers). */
    typeHeaders: Record<string, string> | undefined;
};

/**
 * TypeSafe's published limits (System One API, retrieved 2026-11-20): at most 255 choice options and 10 score levels. A
 * Foundry deployment publishes none; the compiler's own minimum of two applies to both.
 */
export const TYPESAFE_MAX_CHOICE_OPTIONS = 255;
export const TYPESAFE_MAX_SCORE_LEVELS = 10;
const TYPESAFE_SYSTEMONE_PATH = "/systemone";

/** An HTTPS URL with no credentials, query or fragment, after at most one trailing slash is removed; else null. */
function httpsBase(baseUrl: string): string | null {
    const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
    if (/[?#\s]/.test(base)) return null;
    let url: URL;
    try {
        url = new URL(base);
    } catch {
        return null;
    }
    return url.protocol === "https:" && !url.username && !url.password ? base : null;
}

/** TypeSafe's endpoint: an HTTPS base ending in exactly `/v1` (one trailing slash allowed), then `/systemone`. */
function typesafeEndpoint(baseUrl: string): string | null {
    const base = httpsBase(baseUrl);
    return base !== null && base.endsWith("/v1") ? `${base}${TYPESAFE_SYSTEMONE_PATH}` : null;
}

/** The HTTPS resource root: the base without exactly `/openai/v1`, after at most one trailing slash is removed. */
function foundryRoot(baseUrl: string): string | null {
    const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
    if (!base.endsWith(FOUNDRY_OPENAI_V1)) return null;
    const root = base.slice(0, -FOUNDRY_OPENAI_V1.length);
    if (/[?#\s]/.test(root)) return null;
    let url: URL;
    try {
        url = new URL(root);
    } catch {
        return null;
    }
    return url.protocol === "https:" && !url.username && !url.password ? root : null;
}

function qualify(resolved: ResolvedProvider): SystemOneTarget | CopilotTarget | DecisionQualificationFailure {
    if (resolved.type === "github") {
        // A GitHub provider asks Copilot decision models as its own token, through the worker's Copilot runtime.
        const token = resolved.githubToken;
        return typeof token === "string" && token.trim() !== ""
            ? { adapter: "copilot", endpoint: COPILOT_DECISIONS_ENDPOINT, auth: "github-token", gitHubToken: token }
            : "unsupported_auth";
    }
    if (resolved.type === "typesafe") {
        // TypeSafe takes only its own key, as a bearer token; never workload identity.
        if (resolved.usesWorkloadIdentity === true) return "unsupported_auth";
        const sdk = resolved.sdkProvider;
        if (!sdk || typeof sdk.baseUrl !== "string") return "unsupported_base_url";
        const endpoint = typesafeEndpoint(sdk.baseUrl);
        if (endpoint === null) return "unsupported_base_url";
        const apiKey = sdk.apiKey;
        return typeof apiKey === "string" && apiKey.trim() !== "" ? { adapter: "typesafe", endpoint, auth: "bearer-key", apiKey } : "unsupported_auth";
    }
    if ((resolved.usesWorkloadIdentity === true) !== (resolved.type === "foundry-wif")) return "unsupported_auth";
    const sdk = resolved.sdkProvider;
    if (!sdk || sdk.type !== "openai" || typeof sdk.baseUrl !== "string") return "unsupported_base_url";
    const root = foundryRoot(sdk.baseUrl);
    if (root === null) return "unsupported_base_url";
    const endpoint = `${root}${FOUNDRY_DECISION_PATH}`;
    if (resolved.usesWorkloadIdentity === true) return { adapter: "foundry", endpoint, auth: "workload-identity" };
    const apiKey = sdk.apiKey;
    return typeof apiKey === "string" && apiKey.trim() !== "" ? { adapter: "foundry", endpoint, auth: "api-key", apiKey } : "unsupported_auth";
}

/**
 * Whether this resolved provider can serve Workflow decisions, and how. Foundry: an HTTPS base ending in `/openai/v1`
 * (one trailing slash allowed), with an instance key or foundry-wif workload identity. TypeSafe (`typesafe`): an HTTPS
 * base ending in `/v1`, with an instance key sent as a bearer token. GitHub (`github`): a non-empty token; the worker's
 * Copilot runtime answers. The credential itself is never reported.
 */
export function qualifyDecisionProvider(resolved: ResolvedProvider): DecisionQualification {
    const target = qualify(resolved);
    return typeof target === "string"
        ? { qualified: false, reason: target }
        : { qualified: true, endpoint: target.endpoint, auth: target.auth };
}

/** A DecisionProvider for a qualified provider. An unqualified one throws `unavailable` before any call or token. */
export function createDecisionProvider(resolved: ResolvedProvider, deps: DecisionProviderDeps = {}): DecisionProvider {
    const target = qualify(resolved);
    if (typeof target === "string") {
        throw new DecisionProviderError("unavailable",
            `Provider ${JSON.stringify(resolved.providerId)} cannot serve Workflow decisions: ${target}.`, { reason: target });
    }
    if (target.adapter === "copilot") {
        const ask = deps.copilotDecisions;
        if (!ask) {
            throw new DecisionProviderError("unavailable",
                `Provider ${JSON.stringify(resolved.providerId)} cannot serve Workflow decisions: no Copilot runtime is available.`);
        }
        return {
            validate: validateForCopilot,
            decide: request => copilotDecide(ask, target.gitHubToken, request),
        };
    }
    const credential: SystemOneCredential = target.auth === "workload-identity"
        ? { auth: "workload-identity", getAccessToken: deps.getAccessToken ?? foundryBearerTokenProvider() }
        : { auth: target.auth, apiKey: target.apiKey };
    const call: SystemOneCall = {
        adapter: target.adapter,
        endpoint: target.endpoint,
        credential,
        send: deps.fetch ?? ((input, init) => fetch(input, init)),
        typeHeaders: resolved.sdkProvider?.headers,
    };
    return {
        validate: question => validateForAdapter(target.adapter, question),
        decide: request => systemOneDecide(call, request),
    };
}

/** The provider's own question limits. Over a limit is invalid_input, refused before any claim or HTTP call. */
function validateForAdapter(adapter: SystemOneAdapter, question: DecisionQuestion): void {
    if (adapter !== "typesafe") return;
    if (question.type === "choice" && Object.keys(question.criteria).length > TYPESAFE_MAX_CHOICE_OPTIONS) {
        throw new DecisionProviderError("invalid_input",
            `TypeSafe takes at most ${TYPESAFE_MAX_CHOICE_OPTIONS} choice options; this question has ${Object.keys(question.criteria).length}.`);
    }
    if (question.type === "score" && question.criteria.length > TYPESAFE_MAX_SCORE_LEVELS) {
        throw new DecisionProviderError("invalid_input",
            `TypeSafe takes at most ${TYPESAFE_MAX_SCORE_LEVELS} score levels; this question has ${question.criteria.length}.`);
    }
}

async function systemOneDecide(call: SystemOneCall, request: DecisionRequest): Promise<DecisionResponse> {
    const { model, state, question, timeoutMs, signal } = request;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new DecisionProviderError("execution_failed", "The Decision provider call needs a positive timeout.");
    }
    validateForAdapter(call.adapter, question);
    let body: string;
    try {
        body = JSON.stringify({ model, state, questions: { decision: question } });
    } catch {
        throw new DecisionProviderError("execution_failed", "The Decision request could not be encoded as JSON.");
    }
    if (signal.aborted) throw stopped(false, signal.reason);

    const controller = new AbortController();
    let timedOut = false;
    let statusClass: DecisionHttpStatusClass | null = null;
    const timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        timedOut = true;
        controller.abort(new DOMException("The Decision provider call timed out.", "TimeoutError"));
    }, timeoutMs);
    const forward = () => controller.abort(signal.reason);
    signal.addEventListener("abort", forward, { once: true });
    try {
        const headers = await requestHeaders(call, controller.signal);
        const response = await call.send(call.endpoint, {
            method: "POST",
            headers,
            body,
            signal: controller.signal,
            // Never follow a redirect: the credential goes to the qualified endpoint only.
            redirect: "manual",
        });
        statusClass = httpStatusClass(response.status);
        if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            throw statusError(response.status, call.adapter);
        }
        const normalized = parseDecisionResponse(question, await readDecisionResponse(response, controller.signal));
        return { ...normalized, ...(statusClass ? { telemetry: { httpStatusClass: statusClass } } : {}) };
    } catch (error) {
        if (error instanceof DecisionProviderError) throw withTelemetry(error, statusClass);
        if (controller.signal.aborted) throw stopped(timedOut, signal.reason, statusClass);
        // The Fetch standard's network error. Request construction cannot raise one here: the endpoint is qualified
        // and the headers are already built.
        if (error instanceof TypeError) {
            throw new DecisionProviderError("unavailable", "The Decision provider could not be reached.", {
                cause: error, telemetry: statusClass ? { httpStatusClass: statusClass } : undefined,
            });
        }
        throw new DecisionProviderError("execution_failed", "The Decision provider call failed unexpectedly.", {
            telemetry: statusClass ? { httpStatusClass: statusClass } : undefined,
        });
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", forward);
    }
}

async function requestHeaders(call: SystemOneCall, signal: AbortSignal): Promise<Headers> {
    let name: string;
    let value: string;
    if (call.credential.auth === "api-key") {
        name = "api-key";
        value = call.credential.apiKey;
    } else if (call.credential.auth === "bearer-key") {
        name = "authorization";
        value = `Bearer ${call.credential.apiKey}`;
    } else {
        const { getAccessToken } = call.credential;
        let token: unknown;
        try {
            token = await untilAborted(Promise.resolve().then(() => getAccessToken()), signal);
        } catch (error) {
            if (signal.aborted) throw error;
            throw new DecisionProviderError("execution_failed",
                "The workload-identity token for the Decision provider could not be acquired.", { cause: error });
        }
        if (typeof token !== "string" || token === "") {
            throw new DecisionProviderError("execution_failed", "The workload-identity token for the Decision provider is empty.");
        }
        name = "authorization";
        value = `Bearer ${token}`;
    }
    try {
        const headers = new Headers(call.typeHeaders);
        headers.set("content-type", "application/json");
        headers.set(name, value);
        return headers;
    } catch {
        // No cause: a header error can quote the credential.
        throw new DecisionProviderError("execution_failed", "The Decision provider request headers are invalid.");
    }
}

/** `work`, unless `signal` aborts first. A token source takes no signal, but the call's deadline still covers it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        work.then(
            value => { signal.removeEventListener("abort", abort); resolve(value); },
            error => { signal.removeEventListener("abort", abort); reject(error); },
        );
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
    });
}

function httpStatusClass(status: number): DecisionHttpStatusClass | null {
    const hundred = Number.isInteger(status) ? Math.trunc(status / 100) : 0;
    return hundred >= 1 && hundred <= 5 ? `${hundred}xx` as DecisionHttpStatusClass : null;
}

function withTelemetry(error: DecisionProviderError, statusClass: DecisionHttpStatusClass | null): DecisionProviderError {
    if (!statusClass || error.telemetry?.httpStatusClass === statusClass) return error;
    return new DecisionProviderError(error.code, error.message, {
        ...(error.reason ? { reason: error.reason } : {}),
        ...(error.cause !== undefined ? { cause: error.cause } : {}),
        ...(error.usage !== undefined ? { usage: error.usage } : {}),
        telemetry: { httpStatusClass: statusClass },
    });
}

/** The adapter's own timeout, or the caller's signal: a deadline (TimeoutError) is timed_out, anything else cancelled. */
function stopped(timedOut: boolean, reason: unknown, statusClass: DecisionHttpStatusClass | null = null): DecisionProviderError {
    const telemetry = statusClass ? { httpStatusClass: statusClass } : undefined;
    if (timedOut) return new DecisionProviderError("timed_out", "The Decision provider did not answer within the timeout.", { telemetry });
    const name = typeof reason === "object" && reason !== null ? (reason as { name?: unknown }).name : undefined;
    return name === "TimeoutError"
        ? new DecisionProviderError("timed_out", "The Decision deadline passed before the provider answered.", { telemetry })
        : new DecisionProviderError("cancelled", "The Decision provider call was cancelled.", { telemetry });
}

function statusError(status: number, adapter: SystemOneAdapter = "foundry"): DecisionProviderError {
    const statusClass = httpStatusClass(status);
    const telemetry = statusClass ? { httpStatusClass: statusClass } : undefined;
    if (status === 401 || status === 403) {
        return new DecisionProviderError("forbidden", "The Decision provider refused the credential.", { telemetry });
    }
    // TypeSafe answers 400 and 422 for a request it refuses (its validation errors), not for a missing model or route.
    if (adapter === "typesafe" && (status === 400 || status === 422)) {
        return new DecisionProviderError("invalid_input", "The Decision provider refused the request as invalid.", { telemetry });
    }
    if (status === 404 || status === 422) {
        return new DecisionProviderError("unavailable", "The Decision provider does not serve this model or route.", { telemetry });
    }
    if (status === 429) return new DecisionProviderError("unavailable", "The Decision provider is throttling requests.", { telemetry });
    if (status >= 500 && status <= 599) {
        return new DecisionProviderError("unavailable", "The Decision provider failed to answer.", { telemetry });
    }
    return new DecisionProviderError("execution_failed", "The Decision provider rejected the request.", { telemetry });
}

// ─── GitHub Copilot decisions adapter ───────────────────────────

/** Names the adapter in a qualification; there is no URL: the worker's own Copilot runtime answers. */
const COPILOT_DECISIONS_ENDPOINT = "copilot-runtime:decisions.ask";

type CopilotTarget = { adapter: "copilot"; endpoint: string; auth: "github-token"; gitHubToken: string };

/**
 * The limits every Copilot decision model reported in `models.list` (runtime 1.0.112, 2026-12-10): at most 10 choice
 * options and 10 score levels. An option value is 1 to 64 letters, digits or `._:/@-`. The runtime's own deadline is
 * 250 to 30,000 ms; the adapter still enforces the node's full timeout around it.
 */
export const COPILOT_MAX_CHOICE_OPTIONS = 10;
export const COPILOT_MAX_SCORE_LEVELS = 10;
const COPILOT_OPTION_VALUE = /^[A-Za-z0-9._:/@-]{1,64}$/;
const COPILOT_MIN_TIMEOUT_MS = 250;
const COPILOT_MAX_TIMEOUT_MS = 30_000;
const COPILOT_QUESTION_NAME = "decision";

function validateForCopilot(question: DecisionQuestion): void {
    if (question.type === "choice") {
        const labels = Object.keys(question.criteria);
        if (labels.length > COPILOT_MAX_CHOICE_OPTIONS) {
            throw new DecisionProviderError("invalid_input",
                `Copilot decision models take at most ${COPILOT_MAX_CHOICE_OPTIONS} choice options; this question has ${labels.length}.`);
        }
        const bad = labels.find(label => !COPILOT_OPTION_VALUE.test(label));
        if (bad !== undefined) {
            throw new DecisionProviderError("invalid_input",
                `Copilot decision models take choice labels of 1 to 64 letters, digits or ._:/@- only; ${JSON.stringify(bad)} is not one.`);
        }
    }
    if (question.type === "score" && question.criteria.length > COPILOT_MAX_SCORE_LEVELS) {
        throw new DecisionProviderError("invalid_input",
            `Copilot decision models take at most ${COPILOT_MAX_SCORE_LEVELS} score levels; this question has ${question.criteria.length}.`);
    }
}

/** The `decisions.ask` request for one Workflow decision question. */
export function copilotDecisionsRequest(model: string, state: JsonValue, question: DecisionQuestion, timeoutMs: number): CopilotDecisionsRequest {
    const name = COPILOT_QUESTION_NAME;
    const { instructions } = question;
    let asked: CopilotDecisionQuestion;
    if (question.type === "choice") {
        asked = { kind: "choice", name, instructions,
            options: Object.entries(question.criteria).map(([value, description]) => ({ value, description })) };
    } else if (question.type === "noul") {
        asked = { kind: "boolean", name, instructions,
            ...(question.criteria ? { whenTrue: question.criteria.true, whenFalse: question.criteria.false } : {}) };
    } else {
        // A Workflow score level is only its label; the label is also its description.
        asked = { kind: "score", name, instructions, levels: question.criteria.map(label => ({ label, description: label })) };
    }
    return {
        model,
        context: copilotContext(state),
        questions: [asked],
        timeoutMs: Math.min(COPILOT_MAX_TIMEOUT_MS, Math.max(COPILOT_MIN_TIMEOUT_MS, Math.floor(timeoutMs))),
        purpose: "pilotswarm.workflow.decision",
    };
}

/** The runtime takes a JSON object or an array of objects as JSON context; any other value is sent as text. */
function copilotContext(state: JsonValue): CopilotDecisionsRequest["context"] {
    if (isRecord(state) || (Array.isArray(state) && state.length > 0 && state.every(isRecord))) {
        return { kind: "json", value: state };
    }
    return { kind: "text", text: typeof state === "string" ? state : JSON.stringify(state) };
}

async function copilotDecide(ask: CopilotDecisionsAsk, gitHubToken: string, request: DecisionRequest): Promise<DecisionResponse> {
    const { model, state, question, timeoutMs, signal } = request;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new DecisionProviderError("execution_failed", "The Decision provider call needs a positive timeout.");
    }
    validateForCopilot(question);
    const body = copilotDecisionsRequest(model, state, question, timeoutMs);
    if (signal.aborted) throw stopped(false, signal.reason);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        timedOut = true;
        controller.abort(new DOMException("The Decision provider call timed out.", "TimeoutError"));
    }, timeoutMs);
    const forward = () => controller.abort(signal.reason);
    signal.addEventListener("abort", forward, { once: true });
    try {
        const result = await untilAborted(Promise.resolve().then(() => ask(gitHubToken, body, controller.signal)), controller.signal);
        return normalizeCopilotDecisionResult(question, result);
    } catch (error) {
        if (error instanceof DecisionProviderError) throw error;
        if (controller.signal.aborted) throw stopped(timedOut, signal.reason);
        throw copilotError(error);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", forward);
    }
}

/** A failed `decisions.ask`, by the runtime's error kind. Neither the message nor the cause carries the token. */
function copilotError(error: unknown): DecisionProviderError {
    const data = isRecord(error) ? error.data : undefined;
    const kind = isRecord(data) && typeof data.kind === "string" ? data.kind : undefined;
    switch (kind) {
        case "notEnabled":
            return new DecisionProviderError("unavailable", "The Copilot runtime has decisions turned off (the DECISIONS_API feature flag).");
        case "noModel":
            return new DecisionProviderError("unavailable", "Copilot does not offer this decision model to the account.");
        case "unauthenticated":
            return new DecisionProviderError("forbidden", "Copilot refused the provider's GitHub token for decisions.");
        case "invalidRequest":
        case "tooLarge":
            return new DecisionProviderError("invalid_input", `Copilot refused the decision request (${kind}).`);
        case "upstreamProtocol":
            return invalid("the Copilot decision service sent a malformed answer.");
        case "timeout":
            return new DecisionProviderError("timed_out", "The Copilot decision model did not answer within the timeout.");
        case "rateLimited":
        case "unavailable":
        case "overloaded":
            return new DecisionProviderError("unavailable", `The Copilot decision service is unavailable (${kind}).`);
        default:
            return new DecisionProviderError("unavailable", "The Copilot runtime could not answer the decision request.");
    }
}

/** Normalize one raw `decisions.ask` result strictly; usage travels beside the answer, never inside it. */
export function normalizeCopilotDecisionResult(question: DecisionQuestion, result: unknown): DecisionResponse {
    const usage = isRecord(result) ? normalizeCopilotUsage(result.usage) : null;
    try {
        if (!isRecord(result) || !Array.isArray(result.answers) || result.answers.length !== 1) {
            throw invalid("the result must hold exactly one answer.");
        }
        const answer: unknown = result.answers[0];
        if (!isRecord(answer) || answer.name !== COPILOT_QUESTION_NAME) throw invalid("the answer is not the decision question's.");
        if (answer.kind === "refused") throw invalid("the Copilot decision model refused to answer.");
        return { answer: normalizeCopilotAnswer(question, answer), usage };
    } catch (error) {
        if (error instanceof DecisionProviderError && error.code === "invalid_output") {
            throw new DecisionProviderError(error.code, error.message, { usage });
        }
        throw error;
    }
}

function normalizeCopilotAnswer(question: DecisionQuestion, answer: Record<string, unknown>): DecisionAnswer {
    const expected = question.type === "noul" ? "boolean" : question.type;
    if (answer.kind !== expected) throw invalid(`the decision answer must be of kind ${expected}.`);
    if (question.type === "noul") {
        const probability = answer.probability;
        if (!isProbability(probability)) throw invalid("a boolean answer needs a probability from 0 to 1.");
        return { questionType: "noul", probability, probabilities: { yes: probability, no: 1 - probability } };
    }
    if (question.type === "choice") {
        const labels = Object.keys(question.criteria);
        const selection = answer.value;
        if (typeof selection !== "string" || !Object.hasOwn(question.criteria, selection)) {
            throw invalid("choice must name a declared option.");
        }
        const values = keyedProbabilities(answer.probabilities, "value", labels);
        if (!values) throw invalid("choice probabilities must give each declared option, and no other, a probability from 0 to 1.");
        return {
            questionType: "choice",
            selection,
            probabilities: Object.fromEntries(labels.map((label, index): [string, number] => [label, values[index]])),
        };
    }
    const levels = question.criteria;
    const last = levels.length - 1;
    const score = answer.score;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > last) {
        throw invalid(`score must be a number from 0 to ${last}.`);
    }
    const values = keyedProbabilities(answer.probabilities, "label", levels);
    if (!values) throw invalid("score probabilities must give each declared level, and no other, a probability from 0 to 1.");
    return { questionType: "score", score, levels: levels.map((label, index) => ({ label, probability: values[index] })) };
}

/** An array of `{ [key]: name, probability }` naming exactly `names` once each, as probabilities in `names` order; else null. */
function keyedProbabilities(value: unknown, key: "value" | "label", names: readonly string[]): number[] | null {
    if (!Array.isArray(value) || value.length !== names.length) return null;
    const byName = new Map<string, number>();
    for (const entry of value) {
        if (!isRecord(entry) || typeof entry[key] !== "string" || !isProbability(entry.probability)) return null;
        const name = entry[key] as string;
        if (byName.has(name) || !names.includes(name)) return null;
        byName.set(name, entry.probability);
    }
    return names.map(name => byName.get(name) as number);
}

function normalizeCopilotUsage(usage: unknown): DecisionUsage | null {
    if (!isRecord(usage)) return null;
    const { inputTokens, outputTokens } = usage;
    return isTokenCount(inputTokens) && isTokenCount(outputTokens) ? { inputTokens, outputTokens } : null;
}

// ─── Response normalization ──────────────────────────────────────

async function readDecisionResponse(response: Response, signal: AbortSignal): Promise<string> {
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > DECISION_RESPONSE_MAX_BYTES) {
        void response.body?.cancel().catch(() => undefined);
        throw invalid(`the body exceeds the ${DECISION_RESPONSE_MAX_BYTES}-byte limit.`);
    }
    const body = response.body;
    if (!body) return "";

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > DECISION_RESPONSE_MAX_BYTES) {
                void reader.cancel().catch(() => undefined);
                throw invalid(`the body exceeds the ${DECISION_RESPONSE_MAX_BYTES}-byte limit.`);
            }
            chunks.push(value);
        }
    } catch (error) {
        if (error instanceof DecisionProviderError || signal.aborted) throw error;
        if (error instanceof TypeError) {
            throw new DecisionProviderError("unavailable", "The Decision provider response could not be read.");
        }
        throw new DecisionProviderError("execution_failed", "The Decision provider response could not be processed.");
    } finally {
        reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
}

function invalid(detail: string): DecisionProviderError {
    return new DecisionProviderError("invalid_output", `The Decision provider returned an invalid answer: ${detail}`);
}

function parseDecisionResponse(question: DecisionQuestion, text: string): DecisionResponse {
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        throw invalid("the body is not JSON.");
    }
    return normalizeDecisionResponse(question, body);
}

/** Normalize one raw systemone body; live HTTP responses and test fixtures use this exact parser. */
export function normalizeDecisionResponse(question: DecisionQuestion, body: unknown): DecisionResponse {
    const usage = isRecord(body) ? normalizeUsage(body.usage) : null;
    try {
        if (!isRecord(body)) throw invalid("the body is not a JSON object.");
        const answers = body.answers;
        if (!isRecord(answers) || !hasExactKeys(answers, ["decision"])) throw invalid("answers must hold exactly the decision answer.");
        const answer = answers.decision;
        if (!isRecord(answer) || answer.type !== question.type) {
            throw invalid(`the decision answer must be an object of type ${question.type}.`);
        }
        return { answer: normalizeAnswer(question, answer), usage };
    } catch (error) {
        if (error instanceof DecisionProviderError && error.code === "invalid_output") {
            throw new DecisionProviderError(error.code, error.message, {
                ...(error.cause !== undefined ? { cause: error.cause } : {}),
                usage,
            });
        }
        throw error;
    }
}

function normalizeAnswer(question: DecisionQuestion, answer: Record<string, unknown>): DecisionAnswer {
    if (question.type === "choice") {
        const labels = Object.keys(question.criteria);
        const selection = answer.choice;
        if (typeof selection !== "string" || !Object.hasOwn(question.criteria, selection)) {
            throw invalid("choice must name a declared option.");
        }
        const values = exactProbabilities(answer.probabilities, labels);
        if (!values) throw invalid("choice probabilities must give each declared option, and no other, a probability from 0 to 1.");
        return {
            questionType: "choice",
            selection,
            probabilities: Object.fromEntries(labels.map((label, index): [string, number] => [label, values[index]])),
        };
    }
    if (question.type === "noul") {
        const probability = answer.noul;
        if (!isProbability(probability)) throw invalid("noul must be a probability from 0 to 1.");
        // The live service (probe 2026-11-20) answers noul with only `noul`, the probability of true; derive the pair.
        if (answer.probabilities === undefined) {
            return { questionType: "noul", probability, probabilities: { yes: probability, no: 1 - probability } };
        }
        const values = exactProbabilities(answer.probabilities, ["true", "false"]);
        if (!values) throw invalid("noul probabilities, when given, must have exactly true and false, each from 0 to 1.");
        return { questionType: "noul", probability, probabilities: { yes: values[0], no: values[1] } };
    }
    const levels = question.criteria;
    const indexes = levels.map((_, index) => String(index));
    const last = levels.length - 1;
    const score = answer.score;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > last) {
        throw invalid(`score must be a number from 0 to ${last}.`);
    }
    const values = exactProbabilities(answer.probabilities, indexes);
    if (!values) throw invalid(`score probabilities must have exactly the level indexes 0 to ${last}, each from 0 to 1.`);
    if (!legendMatches(answer.legend, levels, indexes)) throw invalid("the score legend must name the declared levels in order.");
    return { questionType: "score", score, levels: levels.map((label, index) => ({ label, probability: values[index] })) };
}

/** The probabilities of exactly `keys`, in that order, each finite and from 0 to 1; null for any other shape. */
function exactProbabilities(value: unknown, keys: readonly string[]): number[] | null {
    if (!isRecord(value) || !hasExactKeys(value, keys)) return null;
    const result: number[] = [];
    for (const key of keys) {
        const probability = value[key];
        if (!isProbability(probability)) return null;
        result.push(probability);
    }
    return result;
}

/** An optional legend: an array of the level labels, or an object of level index to label, matching the criteria. */
function legendMatches(legend: unknown, levels: readonly string[], indexes: readonly string[]): boolean {
    if (legend === undefined || legend === null) return true;
    if (Array.isArray(legend)) {
        const labels: unknown[] = legend;
        return labels.length === levels.length && levels.every((label, index) => labels[index] === label);
    }
    if (!isRecord(legend) || !hasExactKeys(legend, indexes)) return false;
    const named = legend;
    return levels.every((label, index) => named[indexes[index]] === label);
}

function normalizeUsage(usage: unknown): DecisionUsage | null {
    if (!isRecord(usage)) return null;
    const inputTokens = usage.input_tokens;
    const outputTokens = usage.output_tokens;
    return isTokenCount(inputTokens) && isTokenCount(outputTokens) ? { inputTokens, outputTokens } : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

function isProbability(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isTokenCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
