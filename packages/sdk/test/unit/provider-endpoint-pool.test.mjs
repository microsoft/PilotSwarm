import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    ModelProviderRegistry,
    ProviderEndpointPool,
    buildRuntimeRegistry,
    loadProviderTypes,
    normalizeProviderEndpoints,
} from "../../dist/index.js";
import {
    CONFIG_ORIGIN,
    bootstrapSeedFromConfig,
} from "../../dist/provider-catalog.js";
import {
    isRateLimitError,
    parseRateLimitRetryAfterSeconds,
} from "../../dist/provider-endpoint-pool.js";
import { SessionManager } from "../../dist/session-manager.js";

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

    it("prevents personal and non-config shared instances from inheriting type endpoints[].apiKey", () => {
        const prevKey1 = process.env.TEST_CLUSTER_EP_KEY_1;
        const prevKey2 = process.env.TEST_CLUSTER_EP_KEY_2;
        process.env.TEST_CLUSTER_EP_KEY_1 = "cluster-secret-1";
        process.env.TEST_CLUSTER_EP_KEY_2 = "cluster-secret-2";
        try {
            const config = {
                providers: [
                    {
                        id: "openai-pool",
                        type: "openai",
                        baseUrl: "https://endpoint-a.example.invalid/v1/",
                        endpoints: [
                            { baseUrl: "https://endpoint-a.example.invalid/v1", apiKey: "env:TEST_CLUSTER_EP_KEY_1" },
                            { baseUrl: "https://endpoint-b.example.invalid/v1", apiKey: "env:TEST_CLUSTER_EP_KEY_2" },
                        ],
                        models: ["gpt-6.2-sol"],
                    },
                ],
            };
            const types = loadProviderTypes(config);
            const seed = bootstrapSeedFromConfig(config);
            assert.equal(seed.instances.length, 1, "per-endpoint apiKey provider should bootstrap");
            assert.equal(seed.instances[0].secretRef.source, CONFIG_ORIGIN);

            const runtime = buildRuntimeRegistry(types, [
                // Personal instance with baseUrl === null must NOT inherit cluster endpoints or env keys.
                {
                    instanceId: "inst-personal-null",
                    name: "alice-openai",
                    typeId: "openai-pool",
                    class: "personal",
                    ownerUserId: 11,
                    baseUrl: null,
                    secretRef: { kind: "apiKey", value: "alice-own-key" },
                    systemUseEnabled: false,
                },
                // Personal instance with baseUrl matching type.baseUrl (different trailing slash) must NOT inherit.
                {
                    instanceId: "inst-personal-same",
                    name: "bob-openai",
                    typeId: "openai-pool",
                    class: "personal",
                    ownerUserId: 12,
                    baseUrl: "https://endpoint-a.example.invalid/v1",
                    secretRef: { kind: "apiKey", value: "bob-own-key" },
                    systemUseEnabled: false,
                },
                // Non-config shared instance with its own DB key must NOT spend cluster env keys.
                {
                    instanceId: "inst-shared-custom",
                    name: "team-openai",
                    typeId: "openai-pool",
                    class: "shared",
                    ownerUserId: null,
                    baseUrl: "https://endpoint-a.example.invalid/v1",
                    secretRef: { kind: "apiKey", value: "team-db-key" },
                    systemUseEnabled: false,
                },
                // Config-origin shared instance DOES keep per-endpoint env keys.
                {
                    instanceId: "inst-shared-config",
                    name: "openai-pool",
                    typeId: "openai-pool",
                    class: "shared",
                    ownerUserId: null,
                    baseUrl: "https://endpoint-a.example.invalid/v1/",
                    secretRef: seed.instances[0].secretRef,
                    systemUseEnabled: true,
                },
            ]);

            const aliceEps = runtime.resolveEndpoints("alice-openai:gpt-6.2-sol");
            assert.equal(aliceEps.length, 1);
            assert.equal(aliceEps[0].sdkProvider?.apiKey, "alice-own-key");

            const bobEps = runtime.resolveEndpoints("bob-openai:gpt-6.2-sol");
            assert.equal(bobEps.length, 1);
            assert.equal(bobEps[0].sdkProvider?.apiKey, "bob-own-key");

            const teamEps = runtime.resolveEndpoints("team-openai:gpt-6.2-sol");
            assert.equal(teamEps.length, 1, "non-config shared instance must not inherit multi-account endpoint URLs");
            assert.deepEqual(teamEps.map((e) => e.sdkProvider?.apiKey), ["team-db-key"]);

            const clusterEps = runtime.resolveEndpoints("openai-pool:gpt-6.2-sol");
            assert.deepEqual(clusterEps.map((e) => e.sdkProvider?.apiKey), ["cluster-secret-1", "cluster-secret-2"]);
        } finally {
            if (prevKey1 === undefined) delete process.env.TEST_CLUSTER_EP_KEY_1;
            else process.env.TEST_CLUSTER_EP_KEY_1 = prevKey1;
            if (prevKey2 === undefined) delete process.env.TEST_CLUSTER_EP_KEY_2;
            else process.env.TEST_CLUSTER_EP_KEY_2 = prevKey2;
        }
    });

    it("preserves single-entry endpoint object fields and deduplicates headers case-insensitively", () => {
        const reg = new ModelProviderRegistry({
            providers: [
                {
                    id: "single-ep-obj",
                    type: "openai",
                    headers: { "X-Region": "default", "X-Keep": "1" },
                    endpoints: [
                        {
                            baseUrl: "https://endpoint-1.example.invalid/v1",
                            apiKey: "ep-only-key",
                            headers: { "x-region": "us-west" },
                        },
                    ],
                    models: ["gpt-6.2-sol"],
                },
            ],
        });
        const all = reg.resolveEndpoints("single-ep-obj:gpt-6.2-sol");
        assert.equal(all.length, 1);
        assert.equal(all[0].sdkProvider?.apiKey, "ep-only-key");
        assert.deepEqual(all[0].sdkProvider?.headers, { "X-Keep": "1", "x-region": "us-west" });
    });

    it("validates typesafe provider endpoints against HTTPS /v1 rule", () => {
        assert.throws(
            () => new ModelProviderRegistry({
                providers: [
                    {
                        id: "ts-bad",
                        type: "typesafe",
                        apiKey: "k",
                        endpoints: ["http://insecure.example.invalid/v1"],
                        decisionModels: [{ name: "decision-1" }],
                    },
                ],
            }),
            /typesafe provider needs an HTTPS base URL ending in \/v1/,
        );
    });
});

describe("rate-limit detection and Retry-After / Go-duration parsing", () => {
    it("avoids false positives on bare 429 numbers and matches HTTP/status 429s", () => {
        assert.equal(isRateLimitError("Request completed in 429 ms"), false);
        assert.equal(isRateLimitError("SyntaxError at line 429"), false);
        assert.equal(isRateLimitError("session message rate_limited: burst"), false);
        assert.equal(isRateLimitError("INBOX_RATE_LIMITED"), false);

        assert.equal(isRateLimitError("HTTP 429 Too Many Requests"), true);
        assert.equal(isRateLimitError("status=429 rate_limit_exceeded"), true);
        assert.equal(isRateLimitError("Your requests have exceeded token rate limit."), true);
    });

    it("parses plain seconds, retry-after-ms, Go-style durations, and space-separated units", () => {
        assert.equal(parseRateLimitRetryAfterSeconds("x-ratelimit-reset-tokens: 500ms"), 1);
        assert.equal(parseRateLimitRetryAfterSeconds("x-ratelimit-reset-tokens: 1m30s"), 90);
        assert.equal(parseRateLimitRetryAfterSeconds("x-ratelimit-reset-tokens: 6m0s"), 300);
        assert.equal(parseRateLimitRetryAfterSeconds("x-ratelimit-reset-tokens: 67"), 67);
        assert.equal(parseRateLimitRetryAfterSeconds("retry-after-ms: 7013"), 8);
        assert.equal(parseRateLimitRetryAfterSeconds("retry after 500 ms"), 1);
        assert.equal(parseRateLimitRetryAfterSeconds("retry after 2 minutes"), 120);
        assert.equal(parseRateLimitRetryAfterSeconds("retry after 1m 30s"), 90);
        assert.equal(parseRateLimitRetryAfterSeconds("no headers here"), null);
    });
});

describe("ProviderEndpointPool pick/commit separation and SessionManager lock safety", () => {
    const endpoints = [
        { baseUrl: "https://endpoint-a.example.invalid/openai/v1" },
        { baseUrl: "https://endpoint-b.example.invalid/openai/v1" },
    ];

    it("spreads concurrent in-flight reserveForSession calls across endpoints before commit and releases on failure", () => {
        const three = [
            { baseUrl: "https://endpoint-a.example.invalid/openai/v1" },
            { baseUrl: "https://endpoint-b.example.invalid/openai/v1" },
            { baseUrl: "https://endpoint-c.example.invalid/openai/v1" },
        ];
        const pool = new ProviderEndpointPool();

        // Three sessions start concurrently before any commits: must spread across all 3 endpoints.
        const r1 = pool.reserveForSession("burst-1", "azure-openai", three, 1000);
        const r2 = pool.reserveForSession("burst-2", "azure-openai", three, 1000);
        const r3 = pool.reserveForSession("burst-3", "azure-openai", three, 1000);
        const urls = new Set([r1.candidate.baseUrl, r2.candidate.baseUrl, r3.candidate.baseUrl]);
        assert.equal(urls.size, 3, "concurrent in-flight reservations must spread across all endpoints");

        // Intermediate releaseSession (e.g. _forgetWarmSession during rebind) does not drop the in-flight reservation.
        pool.releaseSession("burst-1");
        pool.commitReservation(r1.reservation);
        assert.equal(pool.getPin("burst-1")?.baseUrl, r1.candidate.baseUrl);

        // Failed open releases reservation without leaking a pin.
        pool.releaseReservation(r2.reservation);
        assert.equal(pool.getPin("burst-2"), null);

        // Next session sees endpoint-b now has 0 active (burst-1 committed on a, burst-3 reserved on c) and picks b.
        const r4 = pool.reserveForSession("burst-4", "azure-openai", three, 1000);
        assert.equal(r4.candidate.baseUrl, r2.candidate.baseUrl);
        pool.commitReservation(r3.reservation);
        pool.commitReservation(r4.reservation);
    });

    it("does not mutate pool state on pickForSession until commitPin is called", () => {
        const pool = new ProviderEndpointPool();
        const picked = pool.pickForSession("sess-fail", "azure-openai", endpoints, 1000);
        assert.equal(pool.getPin("sess-fail"), null, "uncommitted pick must not leak a pin on open failure");

        pool.commitPin("sess-fail", picked.pin, endpoints.length);
        assert.equal(pool.getPin("sess-fail")?.baseUrl, picked.candidate.baseUrl);
    });

    it("SessionManager.noteSessionRateLimit acquires per-session lock when lockHeld is false and fails over on next pick", async () => {
        const registry = new ModelProviderRegistry({
            providers: [
                {
                    id: "azure-openai",
                    type: "foundry-wif",
                    endpoints: [
                        "https://endpoint-a.example.invalid/openai/v1",
                        "https://endpoint-b.example.invalid/openai/v1",
                    ],
                    models: ["gpt-6.2-sol"],
                },
            ],
        });
        const manager = new SessionManager(undefined, undefined, { modelProviders: registry });
        const sessionId = "sess-lock-test";

        // Simulate picking and committing a warm pin (as getOrCreate -> _setWarmSession does).
        const first = manager._resolveProviderConfig("azure-openai:gpt-6.2-sol", sessionId);
        assert.ok(first.endpointPin);
        assert.equal(manager.getSessionEndpointPin(sessionId), null, "resolve alone must not commit pin");
        manager.endpointPool.commitPin(sessionId, first.endpointPin, first.endpointPoolSize);
        assert.equal(manager.getSessionEndpointPin(sessionId)?.baseUrl, first.provider.baseUrl);

        // Verify noteSessionRateLimit acquires the per-session lock by holding it first.
        let lockReleased = false;
        const holdLock = manager._withSessionLock(sessionId, "test-holder", async () => {
            await new Promise((r) => setTimeout(r, 30));
            lockReleased = true;
        });
        const rlPromise = manager.noteSessionRateLimit(sessionId, 60_000);
        const pin = await rlPromise;
        await holdLock;
        assert.equal(lockReleased, true, "noteSessionRateLimit must wait for per-session lock");
        assert.equal(pin?.baseUrl, first.provider.baseUrl);
        assert.equal(manager.getSessionEndpointPin(sessionId), null);

        // Next pick moves to the other healthy endpoint.
        const second = manager._resolveProviderConfig("azure-openai:gpt-6.2-sol", sessionId);
        assert.notEqual(second.provider.baseUrl, first.provider.baseUrl);
    });
});
