/**
 * Live: a github provider type with `copilotIntegrationId`.
 *
 * The Copilot API decides which models a caller sees by the integration id
 * the client declares. Some models (early-access ones, when this was written)
 * are offered only to the Copilot CLI's id, so the runtime started by the SDK
 * answers "not available" for them. A type that sets the CLI's id runs its
 * sessions on a runtime process started with that id, and the model answers.
 * A plain github type on the same token keeps the default id and is refused.
 *
 * Opt-in: PILOTSWARM_LIVE_MODEL_TESTS=1 and GITHUB_TOKEN (a GitHub token with
 * Copilot access to the model). PILOTSWARM_COPILOT_EARLY_MODEL overrides the
 * model and PILOTSWARM_COPILOT_INTEGRATION_ID the id.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionManager } from "../../src/session-manager.ts";
import { buildRuntimeRegistry, loadProviderTypes } from "../../src/provider-catalog.ts";

const LIVE = process.env.PILOTSWARM_LIVE_MODEL_TESTS === "1";
const MODEL = process.env.PILOTSWARM_COPILOT_EARLY_MODEL || "mai-code-2.1";
const INTEGRATION_ID = process.env.PILOTSWARM_COPILOT_INTEGRATION_ID || "copilot-developer-cli";
const FACTS = { readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) };
const ENTRY = {
    name: MODEL,
    supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium",
    supportedContextTiers: ["default"], defaultContextTier: "default",
};

/** Two github types holding the caller's own token: one with the id, one without. */
function personalRegistry() {
    const types = loadProviderTypes({ providers: [
        { id: "copilot-with-id", type: "github", copilotIntegrationId: INTEGRATION_ID, models: [ENTRY] },
        { id: "copilot-plain", type: "github", models: [ENTRY] },
    ] });
    const personal = (typeId) => ({
        name: `my-${typeId}`, typeId, class: "personal", ownerUserId: "live-test-user",
        baseUrl: null, secretRef: { kind: "githubToken", value: process.env.GITHUB_TOKEN },
    });
    return buildRuntimeRegistry(types, [personal("copilot-with-id"), personal("copilot-plain")]);
}

describe.skipIf(!LIVE)(`a github type with copilotIntegrationId (live, ${MODEL}, ${INTEGRATION_ID})`, () => {
    let home;
    beforeAll(() => {
        if (!process.env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN required for opt-in live evaluation");
        home = mkdtempSync(join(tmpdir(), "ps-copilot-integration-live-"));
    });
    afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

    function manager(sessionId, tools) {
        const m = new SessionManager(undefined, null, { modelProviders: personalRegistry() }, join(home, "session-state"));
        m.setFactStore(FACTS);
        m.setConfig(sessionId, { tools });
        return m;
    }

    async function turn(m, sessionId, model, sdkVersion, prompt, turnIndex) {
        const events = [];
        const session = await m.getOrCreate(sessionId, { model, reasoningEffort: "high", copilotSdkVersion: sdkVersion }, { turnIndex });
        const result = await session.runTurn(prompt, { turnIndex, onEvent: event => events.push(event) });
        return { result, served: events.filter(e => e.eventType === "assistant.usage").map(e => e.data.model) };
    }

    for (const sdkVersion of ["v1", "v2"]) {
        it(`${sdkVersion}: answers as the requested model with a tool call and a cold resume`, { timeout: 300_000 }, async () => {
            const sessionId = randomUUID();
            const token = `token-${randomUUID().slice(0, 8)}`;
            let calls = 0;
            const tools = [{
                name: "read_validation_token", description: "Return the validation token for this test.",
                parameters: { type: "object", properties: {} },
                handler: async () => { calls++; return token; },
            }];
            const model = `my-copilot-with-id:${MODEL}`;
            let m = manager(sessionId, tools);
            try {
                const first = await turn(m, sessionId, model, sdkVersion,
                    "Call the read_validation_token tool once, then reply with only the token it returned.", 0);
                expect(first.result.content, JSON.stringify(first.result)).toContain(token);
                expect(calls).toBe(1);
                expect(first.served.length).toBeGreaterThan(0);
                expect(new Set(first.served)).toEqual(new Set([MODEL]));
                expect(m.sessionClientKeys.get(sessionId)).toContain(`copilot-integration:${INTEGRATION_ID}`);
                await m.shutdown();

                m = manager(sessionId, tools);
                const second = await turn(m, sessionId, model, sdkVersion,
                    "Without calling any tool, reply with only the validation token from earlier.", 1);
                expect(second.result.content, JSON.stringify(second.result)).toContain(token);
                expect(calls).toBe(1);
                expect(new Set(second.served)).toEqual(new Set([MODEL]));
            } finally { await m.shutdown(); }
        });
    }

    for (const sdkVersion of ["v1", "v2"]) {
        it(`${sdkVersion}: in one manager the type is served while a plain github type on the same token is refused`, { timeout: 300_000 }, async () => {
            const withId = randomUUID();
            const plain = randomUUID();
            const m = manager(withId, []);
            m.setConfig(plain, { tools: [] });
            try {
                // The configured type first: without the feature this turn is refused too.
                const served = await turn(m, withId, `my-copilot-with-id:${MODEL}`, sdkVersion, "Reply with OK.", 0);
                expect(served.served.length).toBeGreaterThan(0);
                expect(new Set(served.served)).toEqual(new Set([MODEL]));
                const withIdKey = m.sessionClientKeys.get(withId);
                expect(withIdKey).toContain(`copilot-integration:${INTEGRATION_ID}`);

                let outcome;
                try {
                    outcome = await turn(m, plain, `my-copilot-plain:${MODEL}`, sdkVersion, "Reply with OK.", 0);
                } catch (error) {
                    outcome = { error: String(error?.message ?? error) };
                }
                // Both sessions recorded a key (a v1 key may be "": the worker token).
                expect(m.sessionClientKeys.has(plain)).toBe(true);
                const plainKey = m.sessionClientKeys.get(plain);
                expect(plainKey).not.toContain("copilot-integration");
                expect(plainKey).not.toBe(withIdKey);
                // The plain session never reused the configured runtime.
                const withIdClient = m._lookupPooledClient(withIdKey);
                const plainClient = m._lookupPooledClient(plainKey);
                expect(withIdClient).toBeTruthy();
                expect(plainClient).toBeTruthy();
                expect(plainClient).not.toBe(withIdClient);
                expect(outcome.served ?? []).toEqual([]);
                expect(JSON.stringify(outcome)).toMatch(/not available/i);
            } finally { await m.shutdown(); }
        });
    }
});
