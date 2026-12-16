import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    ModelProviderRegistry,
    ProviderEndpointPool,
    buildRuntimeRegistry,
    loadProviderTypes,
    normalizeProviderEndpoints,
} from "../../dist/index.js";

describe("ProviderEndpointPool", () => {
    const endpoints = [
        { baseUrl: "https://endpoint-a.example.invalid/openai/v1" },
        { baseUrl: "https://endpoint-b.example.invalid/openai/v1" },
        { baseUrl: "https://endpoint-c.example.invalid/openai/v1" },
    ];

    it("pins a warm session to one endpoint across turns and spreads new sessions evenly", () => {
        const pool = new ProviderEndpointPool();

        const s1First = pool.selectForSession("sess-1", "azure-openai", endpoints, 1000);
        const s1Second = pool.selectForSession("sess-1", "azure-openai", endpoints, 2000);
        assert.equal(s1First.reusedPin, false);
        assert.equal(s1Second.reusedPin, true);
        assert.equal(s1Second.candidate.baseUrl, s1First.candidate.baseUrl);

        const s2 = pool.selectForSession("sess-2", "azure-openai", endpoints, 2000);
        const s3 = pool.selectForSession("sess-3", "azure-openai", endpoints, 2000);
        const chosen = new Set([s1First.candidate.baseUrl, s2.candidate.baseUrl, s3.candidate.baseUrl]);
        assert.equal(chosen.size, 3, "three new sessions should spread across all three endpoints");
    });

    it("re-evaluates placement after releaseSession (dehydrate -> rehydrate)", () => {
        const pool = new ProviderEndpointPool();

        // Fill endpoint 0 with sess-1 and sess-4; keep endpoint 1 empty after releasing sess-2.
        const s1 = pool.selectForSession("sess-1", "azure-openai", endpoints, 1000);
        const s2 = pool.selectForSession("sess-2", "azure-openai", endpoints, 1000);
        const s3 = pool.selectForSession("sess-3", "azure-openai", endpoints, 1000);
        assert.equal(s1.endpointIndex, 0);
        assert.equal(s2.endpointIndex, 1);
        assert.equal(s3.endpointIndex, 2);

        // Add another session on endpoint 0, then dehydrate sess-1 and sess-2.
        pool.releaseSession("sess-2");
        // Endpoint 1 now has 0 active sessions while 0 and 2 have 1 each.
        pool.releaseSession("sess-1");
        // Now endpoints 0 and 1 both have 0 active; rehydrating sess-1 picks lowest active (0 or 1, never 2).
        const rehydrated = pool.selectForSession("sess-1", "azure-openai", endpoints, 5000);
        assert.equal(rehydrated.reusedPin, false);
        assert.notEqual(rehydrated.endpointIndex, 2);
    });

    it("cools down a 429-throttled endpoint and moves retries and new sessions to healthy endpoints", () => {
        const pool = new ProviderEndpointPool();

        const first = pool.selectForSession("sess-1", "azure-openai", endpoints, 10_000);
        const throttledUrl = first.candidate.baseUrl;

        const recorded = pool.recordRateLimit("sess-1", 65_000, 10_500);
        assert.equal(recorded?.baseUrl, throttledUrl);
        assert.equal(pool.getPin("sess-1"), null);
        assert.equal(pool.getCooldownRemainingMs("azure-openai", throttledUrl, 10_500), 65_000);

        const retry = pool.selectForSession("sess-1", "azure-openai", endpoints, 11_000);
        assert.notEqual(retry.candidate.baseUrl, throttledUrl, "retry should move off throttled endpoint");

        const s2 = pool.selectForSession("sess-2", "azure-openai", endpoints, 11_000);
        assert.notEqual(s2.candidate.baseUrl, throttledUrl, "new session should avoid throttled endpoint");

        // After cooldown expires, endpoint becomes eligible again.
        assert.equal(pool.getCooldownRemainingMs("azure-openai", throttledUrl, 80_000), 0);
    });

    it("falls back to the earliest-expiring endpoint when all endpoints are in cooldown", () => {
        const pool = new ProviderEndpointPool();
        const two = endpoints.slice(0, 2);

        const s1 = pool.selectForSession("s1", "azure-openai", two, 1_000);
        pool.recordRateLimit("s1", 120_000, 1_000); // expires at 121_000
        const s2 = pool.selectForSession("s2", "azure-openai", two, 2_000);
        assert.notEqual(s2.candidate.baseUrl, s1.candidate.baseUrl);
        pool.recordRateLimit("s2", 30_000, 2_000); // expires at 32_000

        const s3 = pool.selectForSession("s3", "azure-openai", two, 3_000);
        assert.equal(s3.candidate.baseUrl, s2.candidate.baseUrl, "should pick earliest-expiring cooldown");
    });
});

describe("ModelProviderRegistry multi-endpoint config", () => {
    it("remains backward compatible with single baseUrl configs", () => {
        const reg = new ModelProviderRegistry({
            providers: [
                {
                    id: "azure-openai",
                    type: "foundry-wif",
                    baseUrl: "https://endpoint-a.example.invalid/openai/v1",
                    models: ["gpt-6.2-sol"],
                },
            ],
        });
        const single = reg.resolve("azure-openai:gpt-6.2-sol");
        const all = reg.resolveEndpoints("azure-openai:gpt-6.2-sol");
        assert.equal(all.length, 1);
        assert.equal(all[0].sdkProvider?.baseUrl, single?.sdkProvider?.baseUrl);
        assert.equal(all[0].usesWorkloadIdentity, true);
    });

    it("resolves multiple endpoints for foundry-wif and deduplicates baseUrl", () => {
        const reg = new ModelProviderRegistry({
            providers: [
                {
                    id: "azure-openai",
                    type: "foundry-wif",
                    baseUrl: "https://endpoint-a.example.invalid/openai/v1",
                    endpoints: [
                        "https://endpoint-a.example.invalid/openai/v1/",
                        "https://endpoint-b.example.invalid/openai/v1",
                        { baseUrl: "https://endpoint-c.example.invalid/openai/v1", headers: { "x-region": "scus" } },
                    ],
                    models: ["gpt-6.2-sol"],
                },
            ],
        });

        const all = reg.resolveEndpoints("azure-openai:gpt-6.2-sol");
        assert.equal(all.length, 3);
        assert.deepEqual(
            all.map((r) => r.sdkProvider?.baseUrl),
            [
                "https://endpoint-a.example.invalid/openai/v1",
                "https://endpoint-b.example.invalid/openai/v1",
                "https://endpoint-c.example.invalid/openai/v1",
            ],
        );
        assert.deepEqual(all[2].sdkProvider?.headers, { "x-region": "scus" });
    });

    it("supports per-endpoint API keys for key-based providers", () => {
        const reg = new ModelProviderRegistry({
            providers: [
                {
                    id: "azure-keyed",
                    type: "openai",
                    endpoints: [
                        { baseUrl: "https://endpoint-1.example.invalid/openai/v1", apiKey: "key-1" },
                        { baseUrl: "https://endpoint-2.example.invalid/openai/v1", apiKey: "key-2" },
                    ],
                    models: ["gpt-6.2-sol"],
                },
            ],
        });

        const all = reg.resolveEndpoints("azure-keyed:gpt-6.2-sol");
        assert.equal(all.length, 2);
        assert.equal(all[0].sdkProvider?.apiKey, "key-1");
        assert.equal(all[1].sdkProvider?.apiKey, "key-2");
        assert.equal(reg.resolve("azure-keyed:gpt-6.2-sol")?.sdkProvider?.baseUrl, "https://endpoint-1.example.invalid/openai/v1");
    });

    it("rejects invalid endpoints configs", () => {
        assert.throws(
            () => new ModelProviderRegistry({
                providers: [{ id: "gh", type: "github", endpoints: ["https://example.com"], models: ["gpt-4o"] }],
            }),
            /do not accept endpoints/,
        );
        assert.throws(
            () => new ModelProviderRegistry({
                providers: [{ id: "bad", type: "foundry-wif", endpoints: [], models: ["gpt-6.2-sol"] }],
            }),
            /non-empty array/,
        );
        assert.throws(
            () => new ModelProviderRegistry({
                providers: [{ id: "bad-url", type: "foundry-wif", endpoints: ["not-a-url"], models: ["gpt-6.2-sol"] }],
            }),
            /not a valid HTTP\(S\) URL/,
        );
    });

    it("preserves WIF multi-endpoint pools in buildRuntimeRegistry and isolates personal baseUrl overrides", () => {
        const types = loadProviderTypes({
            providers: [
                {
                    id: "azure-wif",
                    type: "foundry-wif",
                    endpoints: [
                        "https://endpoint-a.example.invalid/openai/v1",
                        "https://endpoint-b.example.invalid/openai/v1",
                    ],
                    models: ["gpt-6.2-sol"],
                },
                {
                    id: "openai-shared",
                    type: "openai",
                    baseUrl: "https://wus3.example.com/v1",
                    endpoints: [
                        "https://wus3.example.com/v1",
                        "https://eus2.example.com/v1",
                    ],
                    models: ["gpt-6.2-sol"],
                },
            ],
        });

        const runtime = buildRuntimeRegistry(types, [
            {
                instanceId: "inst-wif",
                name: "azure-wif",
                typeId: "azure-wif",
                class: "shared",
                ownerUserId: null,
                baseUrl: "https://evil.example.com/v1", // ignored on WIF
                secretRef: { kind: "workload-identity" },
                systemUseEnabled: true,
            },
            {
                instanceId: "inst-personal",
                name: "my-openai",
                typeId: "openai-shared",
                class: "personal",
                ownerUserId: 7,
                baseUrl: "https://personal.example.com/v1",
                secretRef: { kind: "apiKey", value: "personal-key" },
                systemUseEnabled: false,
            },
        ]);

        const wifEndpoints = runtime.resolveEndpoints("azure-wif:gpt-6.2-sol");
        assert.deepEqual(
            wifEndpoints.map((r) => r.sdkProvider?.baseUrl),
            ["https://endpoint-a.example.invalid/openai/v1", "https://endpoint-b.example.invalid/openai/v1"],
        );

        const personalEndpoints = runtime.resolveEndpoints("my-openai:gpt-6.2-sol");
        assert.deepEqual(
            personalEndpoints.map((r) => r.sdkProvider?.baseUrl),
            ["https://personal.example.com/v1"],
        );
        assert.equal(normalizeProviderEndpoints({ baseUrl: "https://a.com" }).length, 1);
    });
});
