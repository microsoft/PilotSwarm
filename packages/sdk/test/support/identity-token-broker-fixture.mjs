/**
 * The worker token broker's test fixture: an in-memory store with the PG store's contract and a broker set up over it
 * with a fake clock. Shared by the broker tests and the Workflow script-tool tests, which drive the
 * same Allow prompt through it.
 */
import { createFixtureKeyProvider, fixtureKeyProviderEnv, resetFixtureVault, FIXTURE_RESOURCES_JSON, FIXTURE_RESOURCE_KEY } from "./identity-token-fixture.mjs";

const loadBroker = () => import("../../dist/identity-token-broker.js");
const loadCrypto = () => import("../../dist/identity-token-crypto.js");
const loadResources = () => import("../../dist/identity-token-resources.js");

export const BROKER_OWNER = Object.freeze({ provider: "entra", subject: "oid-alice" });
export const BROKER_TREE = "root-1";
/** Credential metadata the portal writes with every handoff of an Entra bearer value. */
export const BEARER_METADATA = Object.freeze({ version: 1, provider: "entra", kind: "bearer" });

/** In-memory store with the same contract as the PG store (request-bound handoffs, tree generations). */
export function memoryStore() {
    const tokens = new Map();
    const requests = new Map();
    const handoffs = new Map();
    const generations = new Map();
    const served = [];
    let ownerGeneration = 0;
    const k = (root, resource, p, s) => JSON.stringify([root, resource, p, s]);
    const gen = (root) => generations.get(root) ?? 0;
    return {
        tokens, requests, handoffs, generations, served,
        async getStoredToken(root, resource, owner) {
            const row = tokens.get(k(root, resource, owner.provider, owner.subject));
            if (!row || row.generation !== gen(root) || row.ownerGeneration !== ownerGeneration) return null;
            return { ...row };
        },
        async isCurrent({ rootSessionId, generation, ownerGeneration: og }) {
            return generation === gen(rootSessionId) && og === ownerGeneration;
        },
        /** The operator's stop, running (the broker refuses a store without it). A test sets or deletes it. */
        async getStop() { return { stopped: false, generation: 0 }; },
        async markStoredTokenServed(root, resource, owner) {
            served.push(k(root, resource, owner.provider, owner.subject));
        },
        async putStoredToken(row) {
            if (row.generation !== undefined && row.generation !== gen(row.rootSessionId)) return false;
            if (row.ownerGeneration !== undefined && row.ownerGeneration !== ownerGeneration) return false;
            tokens.set(k(row.rootSessionId, row.resource, row.owner.provider, row.owner.subject),
                { envelope: row.envelope, expiresAt: row.expiresAt, generation: gen(row.rootSessionId), ownerGeneration });
            return true;
        },
        async revokeStoredToken(root, resource, owner, { expiresAtMost } = {}) {
            if (expiresAtMost !== undefined && tokens.get(k(root, resource, owner.provider, owner.subject))?.expiresAt > expiresAtMost) return false;
            return tokens.delete(k(root, resource, owner.provider, owner.subject));
        },
        evictions: [],
        /** As the PG store: only the rejected row version is evicted, and the tree generation moves on with it. */
        async evictStoredToken({ rootSessionId, resource, owner, generation, envelope }) {
            this.evictions.push({ rootSessionId, resource, generation });
            const row = tokens.get(k(rootSessionId, resource, owner.provider, owner.subject));
            if (!row || row.generation !== generation || gen(rootSessionId) !== generation
                || JSON.stringify(row.envelope) !== JSON.stringify(envelope)) return false;
            generations.set(rootSessionId, generation + 1);
            for (const [id, r] of requests) if (r.rootSessionId === rootSessionId) { requests.delete(id); handoffs.delete(id); }
            for (const key of [...tokens.keys()]) if (JSON.parse(key)[0] === rootSessionId) tokens.delete(key);
            for (const [id, w] of this.waiting) if (w.rootSessionId === rootSessionId) this.waiting.delete(id);
            return true;
        },
        async createRequest(row) {
            const generation = gen(row.rootSessionId);
            requests.set(row.requestId, { ...row, status: "pending", generation, ownerGeneration });
            return { generation, ownerGeneration };
        },
        /** As the PG store: the newest unexpired approval request of (tree, resource, owner) under the current generations. */
        async findOpenRequest(root, resource, owner, nowMs) {
            let best = null;
            for (const r of requests.values()) {
                if (r.rootSessionId !== root || r.resource !== resource || r.kind !== "approval") continue;
                if (r.owner.provider !== owner.provider || r.owner.subject !== owner.subject) continue;
                if (r.generation !== gen(root) || r.ownerGeneration !== ownerGeneration || r.expiresAt <= nowMs) continue;
                if (!["pending", "answered"].includes(r.status)) continue;
                if (!best || r.expiresAt > best.expiresAt) best = r;
            }
            return best ? { ...best, owner: { ...best.owner } } : null;
        },
        async takeHandoff(requestId, nowMs) {
            const h = handoffs.get(requestId);
            if (!h) return null;
            handoffs.delete(requestId);
            if (h.expiresAt <= nowMs) return null;
            return { ...h, currentGeneration: gen(requests.get(requestId)?.rootSessionId), currentOwnerGeneration: ownerGeneration };
        },
        /** What the portal does at step 10 (test helper): the handoff for one request. */
        putHandoff(requestId, h) {
            handoffs.set(requestId, h);
            const request = requests.get(requestId);
            if (request) request.status = "answered";
        },
        bump(root) { generations.set(root, gen(root) + 1); },
        /** The owner's revoke marker (no rows are deleted until the sweep). */
        markOwnerRevoked() { ownerGeneration += 1; },
        waiting: new Map(),
        async markWaiting(row) {
            // As the store: the write is skipped when the request's generations are no longer current.
            if (row.generation !== gen(row.rootSessionId) || row.ownerGeneration !== ownerGeneration) return false;
            this.waiting.set(row.sessionId, { ...row });
            return true;
        },
    };
}

export async function setup(overrides = {}) {
    const { createIdentityTokenBroker } = await loadBroker();
    const { sealIdentityToken, identityTokenHandoffBinding } = await loadCrypto();
    const { resolveIdentityTokenResources, identityTokenTargetBinding } = await loadResources();
    resetFixtureVault();
    const keyProvider = createFixtureKeyProvider();
    const store = memoryStore();
    const events = [];
    let clock = Date.parse("2026-12-03T17:00:00Z");
    const broker = createIdentityTokenBroker({
        store,
        keyProvider,
        resources: resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON }),
        recordEvent: async (sessionId, event) => { events.push({ sessionId, ...event }); },
        now: () => clock,
        sleep: async (ms) => { clock += ms; await overrides.onSleep?.(ctx, clock); },
        pollMs: 1_000,
        env: fixtureKeyProviderEnv(),
        ...overrides.options,
    });
    // Rows written by this release carry credential metadata; `legacy` writes a metadata-free row from before providers.
    // A stored ("cache") row also names the target it was approved for: by default the resource as configured when it is
    // sealed; `target` names another, and `untargeted` writes a row from before targets were stored.
    const defaultResources = resolveIdentityTokenResources({ PILOTSWARM_IDENTITY_TOKEN_RESOURCES: FIXTURE_RESOURCES_JSON });
    const currentTarget = () => identityTokenTargetBinding((overrides.options?.resources ?? defaultResources)[FIXTURE_RESOURCE_KEY]);
    const seal = (purpose, token, { legacy = false, target, untargeted = false } = {}) => sealIdentityToken(keyProvider, {
        purpose, rootSessionId: overrides.tree ?? BROKER_TREE, resource: FIXTURE_RESOURCE_KEY, ownerProvider: (overrides.owner ?? BROKER_OWNER).provider, ownerSubject: (overrides.owner ?? BROKER_OWNER).subject,
    }, token, legacy ? undefined
        : purpose === "cache" && !untargeted ? { ...BEARER_METADATA, target: target ?? currentTarget() } : BEARER_METADATA);
    /** Seal and post the portal's handoff for the newest request, bound to it exactly. */
    const handOff = async (token, tokenExpiresAt, extra = {}, { legacy = false } = {}) => {
        const request = [...store.requests.values()].at(-1);
        const envelope = await sealIdentityToken(keyProvider, identityTokenHandoffBinding(request, tokenExpiresAt), token, legacy ? undefined : BEARER_METADATA);
        store.putHandoff(request.requestId, {
            status: "approved", envelope, tokenExpiresAt, expiresAt: request.expiresAt, generation: request.generation, ownerGeneration: request.ownerGeneration, ...extra,
        });
        return request;
    };
    const ctx = {
        broker, store, allEvents: events, seal, handOff, keyProvider, currentTarget, now: () => clock, advance: (ms) => { clock += ms; },
        /** Events in the asking session; a sub-agent's request is also copied to the tree root. */
        get events() { return events.filter((e) => e.sessionId === e.data.askingSessionId); },
    };
    return ctx;
}
