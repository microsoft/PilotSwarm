/**
 * Issue #343 regression tests:
 * - Migration 0107 shape (concurrent composite indexes, explicit RETURNS TABLE, cms_provider_shared_credentials).
 * - ProviderStore.sharedCredentials() calls cms_provider_shared_credentials() with no inline SQL.
 * - Decision Start reads shared provider credentials once per request across capability checks and binding pins.
 * - getWorkflowCapabilities() reads shared provider credentials instead of allCredentials().
 *
 * Run after SDK build: node --test test/unit/workflow-decision-credential-reads.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";
import * as catalog from "../../dist/provider-catalog.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";
import { PilotSwarmClient } from "../../dist/client.js";
import { ProviderStore } from "../../dist/provider-store.js";

const DEFAULT = { provider: "team", model: "team:decision-model", reasoning: null, context: null };
const types = catalog.loadProviderTypes({
    providers: [
        {
            id: "mixed-type",
            type: "openai",
            baseUrl: "https://type.example.invalid/openai/v1",
            apiKey: "type-test-key",
            models: ["chat-model"],
            decisionModels: [{ name: "decision-model" }],
        },
    ],
    defaultModel: "mixed-type:chat-model",
});

const SHARED_ROWS = [
    {
        name: "team",
        instanceId: "11111111-1111-4111-8111-111111111111",
        updatedAt: "2026-12-11T00:00:00.000Z",
        typeId: "mixed-type",
        class: "shared",
        ownerUserId: null,
        baseUrl: null,
        secretRef: { kind: "apiKey", value: "shared-team-key" },
        systemUseEnabled: false,
    },
    {
        name: "spare",
        instanceId: "22222222-2222-4222-8222-222222222222",
        updatedAt: "2026-12-11T00:00:00.000Z",
        typeId: "mixed-type",
        class: "shared",
        ownerUserId: null,
        baseUrl: null,
        secretRef: { kind: "apiKey", value: "shared-spare-key" },
        systemUseEnabled: false,
    },
];

const ALL_ROWS = [
    ...SHARED_ROWS,
    {
        name: "alice-personal",
        instanceId: "33333333-3333-4333-8333-333333333333",
        updatedAt: "2026-12-11T00:00:00.000Z",
        typeId: "mixed-type",
        class: "personal",
        ownerUserId: 7,
        baseUrl: null,
        secretRef: { kind: "apiKey", value: "personal-secret-must-not-be-read" },
        systemUseEnabled: true,
    },
];

test("migration 0107 is registered after 0106 with concurrent indexes, explicit RETURNS TABLE, and shared credentials proc", () => {
    const migrations = CMS_MIGRATIONS('pilot"swarm');
    const m0107 = migrations.find((m) => m.version === "0107");
    assert.ok(m0107, "migration 0107 must be registered");
    assert.equal(m0107.name, "decision_performance");
    const versions = migrations.map((m) => m.version);
    assert.equal(versions.indexOf("0107"), versions.indexOf("0106") + 1, "0107 must follow 0106");
    assert.ok(Array.isArray(m0107.steps) && m0107.steps.length === 5,
        "0107 must use 5 steps: functions tx + (drop-invalid + CONCURRENTLY) x2");

    const allText = m0107.steps.join("\n");
    assert.ok(allText.includes('"pilot""swarm".'), "0107 must escape double quotes in schema names");
    assert.ok(!allText.includes('"pilot"swarm"'), "0107 must not leave schema names unescaped");

    const nonCommentStep0 = m0107.steps[0].split("\n").filter((ln) => !ln.trimStart().startsWith("--")).join("\n");
    assert.doesNotMatch(nonCommentStep0, /RETURNS SETOF/, "summary row helpers must not use RETURNS SETOF");
    assert.doesNotMatch(nonCommentStep0, /SELECT\s+l\.\*/, "summary row helper must not use SELECT l.*");
    assert.doesNotMatch(nonCommentStep0, /IS NOT DISTINCT FROM/, "owner predicate must be B-tree indexable");
    assert.match(nonCommentStep0, /CREATE (?:OR REPLACE )?FUNCTION "pilot""swarm"\.cms_provider_usage_summary_rows\([\s\S]*?RETURNS TABLE\(/);
    assert.match(nonCommentStep0, /CREATE (?:OR REPLACE )?FUNCTION "pilot""swarm"\.cms_provider_usage_summary_rows_cluster\([\s\S]*?RETURNS TABLE\(/);
    assert.match(nonCommentStep0, /CREATE OR REPLACE FUNCTION "pilot""swarm"\.cms_provider_shared_credentials\(\)/);
    assert.match(nonCommentStep0, /WHERE pi\.class = 'shared'/);

    assert.match(m0107.steps[1], /NOT i\.indisvalid[\s\S]*provider_inference_operations_owner_settled/);
    assert.match(m0107.steps[2], /CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_inference_operations_owner_settled[\s\S]*\(owner_user_id,\s*settled_at DESC\)[\s\S]*WHERE settled_at IS NOT NULL/);
    assert.match(m0107.steps[3], /NOT i\.indisvalid[\s\S]*provider_inference_operations_provider_settled/);
    assert.match(m0107.steps[4], /CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_inference_operations_provider_settled[\s\S]*\(provider_name,\s*settled_at DESC\)[\s\S]*WHERE settled_at IS NOT NULL/);
});

test("ProviderStore.sharedCredentials calls cms_provider_shared_credentials with no inline SQL", async () => {
    const queries = [];
    const store = new ProviderStore({
        query: async (sql, params) => {
            queries.push({ sql, params });
            return {
                rows: [{
                    provider_instance_id: SHARED_ROWS[0].instanceId,
                    updated_at: SHARED_ROWS[0].updatedAt,
                    name: SHARED_ROWS[0].name,
                    type_id: SHARED_ROWS[0].typeId,
                    class: SHARED_ROWS[0].class,
                    owner_user_id: null,
                    base_url: null,
                    secret_ref: SHARED_ROWS[0].secretRef,
                    system_use_enabled: false,
                }],
            };
        },
    }, "cms_shared_test");

    assert.equal(typeof store.sharedCredentials, "function", "ProviderStore must expose sharedCredentials()");
    const rows = await store.sharedCredentials();
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /cms_provider_shared_credentials\(\)/);
    assert.doesNotMatch(queries[0].sql, /FROM\s+"[^"]+"\.provider_instances/);
    assert.deepEqual(rows, [SHARED_ROWS[0]]);
});

test("ManagementClient Decision Start admission reads sharedCredentials once across capability and provider binding checks", async () => {
    let sharedCalls = 0;
    let allCalls = 0;
    let defaultCalls = 0;
    const fake = Object.create(PilotSwarmManagementClient.prototype);
    fake._started = true;
    fake._modelProviders = types;
    fake._duroxideClient = {};
    fake._factStore = null;
    fake._artifactStore = null;
    fake.config = { workflowCommands: {}, workflowScripts: false };
    fake._catalog = {
        getSession: async () => ({ sessionId: "owner-1", sessionKind: "session", deletedAt: null }),
        workflowStore: () => ({}),
        providers: {
            sharedCredentials: async () => { sharedCalls++; return SHARED_ROWS; },
            allCredentials: async () => { allCalls++; return ALL_ROWS; },
            getClusterDecisionDefault: async () => { defaultCalls++; return DEFAULT; },
        },
    };

    const host = await fake._sessionForDefinitions("owner-1");
    // Simulate publish_and_start: two decisionCapability() checks + one resolveDecisionProviderBindings() call.
    const cap1 = await host.decisionCapability();
    const cap2 = await host.decisionCapability();
    const bindings = await host.resolveDecisionProviderBindings(["team:decision-model", "spare:decision-model"]);

    assert.equal(sharedCalls, 1, "one Decision Start request must read shared credentials once");
    assert.equal(allCalls, 0, "Decision Start must never call allCredentials()");
    assert.equal(defaultCalls, 1, "one Decision Start request must read Cluster Decision Default once");
    assert.deepEqual(cap1, { available: true, defaultModel: "team:decision-model", models: ["team:decision-model", "spare:decision-model"], reason: null });
    assert.deepEqual(cap2, cap1);
    assert.deepEqual(bindings["team:decision-model"], {
        providerInstanceId: SHARED_ROWS[0].instanceId,
        providerName: "team",
        providerTypeId: "mixed-type",
        modelQualified: "team:decision-model",
    });
    assert.deepEqual(bindings["spare:decision-model"], {
        providerInstanceId: SHARED_ROWS[1].instanceId,
        providerName: "spare",
        providerTypeId: "mixed-type",
        modelQualified: "spare:decision-model",
    });

    // A second request gets a fresh host and reads fresh credentials.
    const host2 = await fake._sessionForDefinitions("owner-1");
    await host2.decisionCapability();
    await host2.resolveDecisionProviderBindings(["team:decision-model"]);
    assert.equal(sharedCalls, 2, "a new request must read fresh shared credentials once");
    assert.equal(allCalls, 0);
});

test("ManagementClient.getWorkflowCapabilities reads sharedCredentials instead of allCredentials", async () => {
    let sharedCalls = 0;
    let allCalls = 0;
    const fake = {
        _catalog: {
            workflowStore: () => ({}),
            providers: {
                sharedCredentials: async () => { sharedCalls++; return [...SHARED_ROWS].reverse(); },
                allCredentials: async () => { allCalls++; return ALL_ROWS; },
                getClusterDecisionDefault: async () => DEFAULT,
            },
        },
        _modelProviders: types,
        config: { workflowCommands: {} },
    };

    const result = await PilotSwarmManagementClient.prototype.getWorkflowCapabilities.call(fake);
    assert.equal(sharedCalls, 1, "getWorkflowCapabilities must read sharedCredentials once");
    assert.equal(allCalls, 0, "getWorkflowCapabilities must not call allCredentials");
    assert.deepEqual(result.decision, {
        available: true,
        defaultModel: "team:decision-model",
        models: ["team:decision-model", "spare:decision-model"],
        reason: null,
    });
});

test("PilotSwarmClient._workflowDecisionAdmission shares one sharedCredentials read per host and resets after failure", async () => {
    let sharedCalls = 0;
    let allCalls = 0;
    let failFirst = true;
    const fake = Object.create(PilotSwarmClient.prototype);
    fake._modelProviderTypes = types;
    fake._catalog = {
        providers: {
            sharedCredentials: async () => {
                sharedCalls++;
                if (failFirst) {
                    failFirst = false;
                    throw new Error("transient db blip");
                }
                return SHARED_ROWS;
            },
            allCredentials: async () => { allCalls++; return ALL_ROWS; },
            getClusterDecisionDefault: async () => DEFAULT,
        },
    };

    assert.equal(typeof fake._workflowDecisionAdmission, "function",
        "PilotSwarmClient must expose _workflowDecisionAdmission()");
    const admission = fake._workflowDecisionAdmission();
    await assert.rejects(() => admission.decisionCapability(), /transient db blip/);
    const cap = await admission.decisionCapability();
    const bindings = await admission.resolveDecisionProviderBindings(["team:decision-model"]);

    assert.equal(sharedCalls, 2, "failed read must reset cache; subsequent capability + binding reuse one read");
    assert.equal(allCalls, 0, "client Decision admission must never call allCredentials");
    assert.equal(cap.available, true);
    assert.equal(bindings["team:decision-model"]?.providerInstanceId, SHARED_ROWS[0].instanceId);
});

test("legacy store double with only allCredentials still works and memoizes to one call per Start request", async () => {
    let allCalls = 0;
    const fake = Object.create(PilotSwarmManagementClient.prototype);
    fake._started = true;
    fake._modelProviders = types;
    fake._duroxideClient = {};
    fake._factStore = null;
    fake._artifactStore = null;
    fake.config = { workflowCommands: {}, workflowScripts: false };
    fake._catalog = {
        getSession: async () => ({ sessionId: "owner-1", sessionKind: "session", deletedAt: null }),
        workflowStore: () => ({}),
        providers: {
            allCredentials: async () => { allCalls++; return ALL_ROWS; },
            getClusterDecisionDefault: async () => DEFAULT,
        },
    };

    const host = await fake._sessionForDefinitions("owner-1");
    await host.decisionCapability();
    const bindings = await host.resolveDecisionProviderBindings(["team:decision-model"]);
    assert.equal(allCalls, 1, "legacy fallback must still memoize to one read per request");
    assert.equal(bindings["team:decision-model"]?.providerInstanceId, SHARED_ROWS[0].instanceId);
});
