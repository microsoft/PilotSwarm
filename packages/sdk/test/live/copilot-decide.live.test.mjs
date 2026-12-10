/**
 * Live qualification of GitHub Copilot decision models (provider type `github`) through the agent `decide` tool's own
 * handler, the real adapter and a real Copilot runtime started with the DECISIONS_API feature flag, as the worker
 * starts its pooled runtimes. Not part of any default suite: it calls Copilot as the configured account.
 *
 * Configure (required; nothing here is skipped):
 *   GITHUB_TOKEN                    a GitHub token whose account has Copilot (decision models are offered per account)
 *   PS_DECISION_LIVE_COPILOT_MODEL  optional; the Copilot decision model (default microsoft-decision-1-1)
 *
 * Run after the SDK build: npm run test:live:decide:copilot --workspace=packages/sdk
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createCopilotClient, stopCopilotClient, withDecisionsFeatureFlag } from "../../dist/copilot-client.js";
import { createDecisionProvider } from "../../dist/decision-provider.js";
import { createDecisionCatalogReader, runDecide } from "../../dist/decision-tools.js";
import { loadProviderTypes, resolveRuntimeDecisionProvider } from "../../dist/provider-catalog.js";

function liveConfig() {
    const token = process.env.GITHUB_TOKEN?.trim();
    assert.ok(token, "Live Copilot Decision qualification is not configured: set GITHUB_TOKEN to a token whose account has Copilot.");
    return { token, model: process.env.PS_DECISION_LIVE_COPILOT_MODEL?.trim() || "microsoft-decision-1-1" };
}

/** A one-provider host over a real Copilot runtime; the ledger is in memory (its PostgreSQL path is test/local/decide-tool.test.js). */
function liveHost(config, client) {
    const types = loadProviderTypes({ providers: [{ id: "github-copilot", type: "github", models: [],
        decisionModels: [{ name: config.model }] }] });
    const instanceId = "00000000-0000-4000-8000-0000000000cd";
    const updatedAt = "2026-12-10T00:00:00.000Z";
    const row = { name: "copilot", instanceId, updatedAt, typeId: "github-copilot", class: "shared", ownerUserId: null, baseUrl: null,
        secretRef: { kind: "githubToken", value: config.token } };
    const calls = [];
    const ask = async (gitHubToken, request, signal) => {
        calls.push(request);
        return client.decisions.ask({ ...request, gitHubToken }, { signal });
    };
    const claims = new Map();
    const settlements = [];
    const providerStore = {
        allCredentials: async () => [row],
        getClusterDecisionDefault: async () => ({ provider: "copilot", model: `copilot:${config.model}`, reasoning: null, context: null }),
        checkDecision: async (_sessionId, model, providerInstanceId) => ({
            verdict: "clear", providerName: "copilot", providerInstanceId, providerTypeId: "github-copilot", providerClass: "shared",
            providerOwnerUserId: null, providerUpdatedAt: updatedAt, ownerUserId: 1, modelQualified: model, exempt: false, pause: null, rules: [],
        }),
        claimInferenceOperation: async claim => {
            const key = `${claim.operationId}/${claim.attempt}`;
            if (claims.has(key)) return false;
            claims.set(key, claim);
            return true;
        },
        settleInferenceOperation: async usage => { settlements.push(usage); return true; },
    };
    const host = {
        providerStore,
        providerTypes: () => types,
        providerFor: async (qualified, id, at) => {
            const resolved = resolveRuntimeDecisionProvider(types, row, qualified, id, at);
            return resolved ? createDecisionProvider(resolved, { copilotDecisions: ask }) : null;
        },
    };
    return { host, calls, claims, settlements };
}

const ISSUE = {
    title: "conductor run crashes on Windows when the workflow path has spaces",
    body: "Running `conductor run C:\\Program Files\\flows\\review.yaml` fails with a YAML parse error. Same file works on macOS.",
};

const CASES = [
    {
        name: "choice",
        arguments: {
            question: { type: "choice", instructions: "What type of GitHub issue is this?",
                criteria: { bug: "Something that worked or should work is broken", enhancement: "A request for a new feature",
                    question: "A usage question, not a defect" } },
            context: ISSUE,
            minimum_probability: 0.85,
        },
        check: decision => {
            assert.equal(decision.questionType, "choice");
            assert.equal(decision.selection, "bug", "a crash is a bug report");
        },
    },
    {
        name: "noul",
        arguments: {
            question: { type: "noul", instructions: "Is this issue specific to Windows?" },
            context: ISSUE,
        },
        check: decision => {
            assert.equal(decision.questionType, "noul");
            assert.ok(Math.abs(decision.probabilities.yes + decision.probabilities.no - 1) < 1e-9);
            assert.equal(decision.selection, "yes", "the report names a Windows-only path");
        },
    },
    {
        name: "score",
        arguments: {
            question: { type: "score", instructions: "How complete are this bug report's reproduction details?",
                criteria: ["missing", "partial", "complete"] },
            context: ISSUE,
        },
        check: decision => {
            assert.equal(decision.questionType, "score");
            assert.equal(decision.outcome, "scored");
            assert.ok(decision.score >= 0 && decision.score <= 2, `score ${decision.score}`);
            assert.deepEqual(decision.levels.map(level => level.label), ["missing", "partial", "complete"]);
        },
    },
];

test("decide answers choice, noul and score from a Copilot decision model, through the tool's own handler", async (t) => {
    const config = liveConfig();
    const client = createCopilotClient({ gitHubToken: config.token, logLevel: "error", env: withDecisionsFeatureFlag({ ...process.env }) });
    await client.start();
    try {
        const live = liveHost(config, client);
        const options = { sessionId: "live-copilot-decide", agentId: "live-qualification", host: live.host,
            readCatalog: createDecisionCatalogReader(live.host) };
        for (const item of CASES) {
            await t.test(item.name, async () => {
                const before = live.calls.length;
                const result = await runDecide(options, item.arguments, { toolCallId: `live-copilot-${item.name}-${Date.now()}` });
                assert.equal(live.calls.length, before + 1, "exactly one decisions.ask call");
                assert.equal(result.ok, true, `${item.name}: ${JSON.stringify(result)}`);
                assert.equal(result.model_source, "cluster_decision_default");
                item.check(result.decision);
                console.info(`LIVE_COPILOT_DECIDE ${item.name} ${JSON.stringify({ latencyMs: result.latency_ms, usage: result.usage,
                    outcome: result.decision.outcome, confidence: result.decision.confidence ?? null, score: result.decision.score ?? null })}`);
            });
        }
        assert.equal(live.claims.size, CASES.length);
        assert.equal(live.settlements.length, CASES.length);
    } finally {
        await stopCopilotClient(client);
    }
});
