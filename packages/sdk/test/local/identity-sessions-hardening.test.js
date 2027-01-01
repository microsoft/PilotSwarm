/**
 * The effectful contact entry points refuse an
 * identity session outside its own tree: the manager bridge
 * (message_agent_session, manage_agent_session), message_agent, and the
 * sendToSession / spawnChildSession activities. Cross-tree callers (including
 * the same owner's other tree and an admin) and unknown callers cause no queue
 * or create effect; the identity tree itself still works.
 *
 * Run: npx vitest run test/local/identity-sessions-hardening.test.js
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActivities } from "../../src/session-proxy.ts";
import { PilotSwarmClient } from "../../src/client.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { resetSessionMessageRateLimitsForTests } from "../../src/session-messages.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";

// The deployment registers user (Run-as-me). This suite runs the SDK from src, so it sets src's registry (the shared
// helper in ../helpers/identity-registry.mjs drives dist's): { default, user } when on, { default } otherwise.
// These cases cover an interaction rule that isolates trees (the helper's rule with interaction "isolated"; its default is open).
function useRunAsMeRegistry(on = true) { resetIdentityRegistryForTests(); if (on) registerRunAsMeIdentities({ interaction: "isolated" }); }
useRunAsMeRegistry();

const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };
const CAROL = { provider: "test", subject: "carol" };

// alice: two identity trees (ida-root > ida-child, ida2-root) and a managed session; bob: an identity root;
// carol (admin): a managed session.
const ROWS = {
    "ida-root": { parent: null, root: "ida-root", mode: "user", owner: ALICE },
    "ida-child": { parent: "ida-root", root: "ida-root", mode: "user", owner: ALICE },
    "ida2-root": { parent: null, root: "ida2-root", mode: "user", owner: ALICE },
    "idb-root": { parent: null, root: "idb-root", mode: "user", owner: BOB },
    "m-alice": { parent: null, root: "m-alice", mode: "default", owner: ALICE },
    "m-carol": { parent: null, root: "m-carol", mode: "default", owner: CAROL },
};

// Each tree is stored by its registered name and that identity's built-in pin: user on the owner-token broker, default ambient.
const PIN = { user: "owner-token-broker", default: "ambient" };
const identityOf = (id) => {
    const r = ROWS[id];
    return r ? { mode: r.mode, provider: r.mode === "user" ? r.owner.provider : null, subject: r.mode === "user" ? r.owner.subject : null, rootSessionId: r.root,
        identity: r.mode, binding: PIN[r.mode] } : null;
};
const rowOf = (id) => {
    const r = ROWS[id];
    return r ? { sessionId: id, parentSessionId: r.parent, rootSessionId: r.root, owner: r.owner, state: "running", sessionKind: "agent", isSystem: false, identityMode: r.mode,
        identityId: r.mode, identityBinding: PIN[r.mode] } : null;
};
const catalogFake = () => ({
    getSession: vi.fn(async (id) => rowOf(id)),
    getSessionIdentity: vi.fn(async (id) => identityOf(id)),
    getSessionIdentities: vi.fn(async (ids) => new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)]))),
    getUserRole: vi.fn(async (who) => ({ role: who?.subject === "carol" ? "admin" : "user", seenAt: new Date() })),
    getChildOutcome: vi.fn(async () => null),
    upsertChildOutcome: vi.fn(async () => {}),
});

const text = (result) => (typeof result === "string" ? result : JSON.stringify(result));
const IDENTITY_REFUSAL = /identity session/i;

function spyClients(effects, children = []) {
    vi.spyOn(PilotSwarmManagementClient.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmManagementClient.prototype, "stop").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmClient.prototype, "start").mockImplementation(async function () {
        this.duroxideClient = { enqueueEvent: effects.enqueueEvent, getStatus: async () => ({ status: "Running" }), cancelInstance: effects.cancelInstance };
        this._catalog = effects.catalog;
    });
    vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmClient.prototype, "listSessions").mockImplementation(async () => children);
    vi.spyOn(PilotSwarmClient.prototype, "_getSessionInfo").mockImplementation(async (id) => ({ sessionId: id, status: "running", iterations: 1 }));
    effects.deleteSession = vi.spyOn(PilotSwarmClient.prototype, "deleteSession").mockResolvedValue(undefined);
    effects.createSession = vi.spyOn(PilotSwarmClient.prototype, "createSession").mockResolvedValue({ sessionId: "new-child" });
}

/** Runs one turn of `callerId` and calls `call(bridge)` inside it. */
async function callInTurn(callerId, call, { children = [] } = {}) {
    const catalog = catalogFake();
    // The catalog agrees with the listed parent link, so only the identity check can refuse.
    catalog.getSession.mockImplementation(async (id) => {
        const row = rowOf(id);
        const listed = children.find((child) => child.sessionId === id);
        return row && listed ? { ...row, parentSessionId: listed.parentSessionId ?? row.parentSessionId } : row;
    });
    const effects = { enqueueEvent: vi.fn(async () => {}), cancelInstance: vi.fn(async () => {}), catalog };
    spyClients(effects, children);
    let result;
    const h = makeRunTurnHarness({
        turn: async (opts) => {
            result = await call(opts.controlToolBridge);
            return { type: "completed", content: "ok", events: [] };
        },
        catalogExtras: catalog,
    });
    registerActivities({ registerActivity: (name, fn) => { h.handlers[name] = fn; } },
        h.sessionManager, null, undefined, h.catalog, undefined, "fixture://identity-hardening",
        undefined, undefined, undefined, undefined, undefined, undefined, { storeFact: vi.fn(async () => {}) }, "worker-1");
    await h.runTurn(callerId);
    return { result, effects };
}

afterEach(() => {
    vi.restoreAllMocks();
    resetSessionMessageRateLimitsForTests();
});

describe("S01 manager bridge: message_agent_session", () => {
    it.each([
        ["the same owner's other identity tree", "ida2-root"],
        ["the same owner's managed session", "m-alice"],
        ["an admin's managed session", "m-carol"],
        ["another user's identity session", "idb-root"],
        ["an unknown session", "ghost"],
    ])("from %s it is refused and nothing is queued", async (_label, caller) => {
        const { result, effects } = await callInTurn(caller, (b) => b.messageAgentSession({ session_id: "ida-root", message: "hello" }));
        expect(text(result)).toMatch(IDENTITY_REFUSAL);
        expect(effects.enqueueEvent).not.toHaveBeenCalled();
    });

    it("from the identity session's own tree it is queued", async () => {
        const { result, effects } = await callInTurn("ida-child", (b) => b.messageAgentSession({ session_id: "ida-root", message: "hello" }));
        expect(text(result)).not.toMatch(IDENTITY_REFUSAL);
        expect(effects.enqueueEvent).toHaveBeenCalledTimes(1);
    });
});

describe("S02 manager bridge: manage_agent_session", () => {
    it.each(["cancel", "complete", "delete"])("%s from the same owner's other tree is refused with no effect", async (action) => {
        const { result, effects } = await callInTurn("ida2-root", (b) => b.manageAgentSession({ session_id: "ida-root", action }));
        expect(text(result)).toMatch(IDENTITY_REFUSAL);
        expect(effects.enqueueEvent).not.toHaveBeenCalled();
        expect(effects.deleteSession).not.toHaveBeenCalled();
    });
});

describe("S03 message_agent", () => {
    it("a listed child in another identity tree is refused and nothing is queued", async () => {
        const children = [{ sessionId: "idb-root", parentSessionId: "m-alice", title: "foreign" }];
        const { result, effects } = await callInTurn("m-alice", (b) => b.messageAgent({ agent_id: "idb-root", message: "do it" }), { children });
        expect(text(result)).toMatch(IDENTITY_REFUSAL);
        expect(effects.enqueueEvent).not.toHaveBeenCalled();
    });

    it("an identity session's own child is queued", async () => {
        const children = [{ sessionId: "ida-child", parentSessionId: "ida-root", title: "mine" }];
        const { result, effects } = await callInTurn("ida-root", (b) => b.messageAgent({ agent_id: "ida-child", message: "do it" }), { children });
        expect(text(result)).not.toMatch(IDENTITY_REFUSAL);
        expect(effects.enqueueEvent).toHaveBeenCalledTimes(1);
    });
});

describe("S04 activities: sendToSession and spawnChildSession", () => {
    function activities() {
        const catalog = catalogFake();
        const effects = { enqueueEvent: vi.fn(async () => {}), cancelInstance: vi.fn(async () => {}), catalog };
        spyClients(effects);
        const h = makeRunTurnHarness({ catalogExtras: catalog });
        const handlers = h.handlers;
        registerActivities({ registerActivity: (name, fn) => { handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://identity-hardening",
            undefined, undefined, undefined, undefined, undefined, undefined, { storeFact: vi.fn(async () => {}) }, "worker-1");
        const ctx = (caller) => ({ instanceId: `session-${caller}`, traceInfo: () => {}, traceWarn: () => {}, isCancelled: () => false });
        return { handlers, effects, ctx };
    }

    it.each(["ida2-root", "m-carol", "ghost"])("sendToSession from %s to an identity session is refused and nothing is queued", async (caller) => {
        const { handlers, effects, ctx } = activities();
        await expect(handlers.sendToSession(ctx(caller), { sessionId: "ida-root", message: "hi" })).rejects.toThrow(IDENTITY_REFUSAL);
        expect(effects.enqueueEvent).not.toHaveBeenCalled();
    });

    it("sendToSession inside the identity tree is queued", async () => {
        const { handlers, effects, ctx } = activities();
        await handlers.sendToSession(ctx("ida-child"), { sessionId: "ida-root", message: "hi" });
        expect(effects.enqueueEvent).toHaveBeenCalledTimes(1);
    });

    it("cancelSession from another tree is refused and nothing is cancelled", async () => {
        const { handlers, effects, ctx } = activities();
        await expect(handlers.cancelSession(ctx("m-carol"), { sessionId: "ida-root", reason: "x" })).rejects.toThrow(IDENTITY_REFUSAL);
        expect(effects.cancelInstance).not.toHaveBeenCalled();
    });

    it.each(["ida2-root", "m-carol", "ghost"])("spawnChildSession under an identity session from %s is refused and nothing is created", async (caller) => {
        const { handlers, effects, ctx } = activities();
        await expect(handlers.spawnChildSession(ctx(caller), { parentSessionId: "ida-root", config: {}, task: "work", nestingLevel: 1 }))
            .rejects.toThrow(IDENTITY_REFUSAL);
        expect(effects.createSession).not.toHaveBeenCalled();
    });
});

describe("S05 list adapters: a caller whose identity cannot be established lists nothing (never as the default)", () => {
    // m-carol is a managed row the default (managed) identity would see; a missing or deleted caller (the real catalog's
    // getSessionIdentity returns null for both) must not get it, nor any title or count.
    const LISTED = [{ ...rowOf("m-carol"), title: "CAROL-PRIVATE-TITLE", status: "running" }];
    const activities = () => {
        const catalog = catalogFake();
        const effects = { enqueueEvent: vi.fn(async () => {}), cancelInstance: vi.fn(async () => {}), catalog };
        spyClients(effects, LISTED);
        const h = makeRunTurnHarness({ catalogExtras: catalog });
        registerActivities({ registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://identity-hardening",
            undefined, undefined, undefined, undefined, undefined, undefined, { storeFact: vi.fn(async () => {}) }, "worker-1");
        const ctx = (caller) => ({ instanceId: `session-${caller}`, traceInfo: () => {}, traceWarn: () => {}, isCancelled: () => false });
        return { handlers: h.handlers, ctx };
    };

    it("inline list_sessions: a missing caller is refused before any row is read", async () => {
        const { result } = await callInTurn("ghost", (b) => b.listSessions({ include_children: true }), { children: LISTED });
        expect(text(result)).toMatch(/list_sessions failed: list_sessions refused/);
        expect(text(result)).not.toMatch(/CAROL-PRIVATE-TITLE|m-carol/);
        expect(PilotSwarmClient.prototype.listSessions).not.toHaveBeenCalled();
    });

    it("inline list_sessions: an established managed caller still sees the managed row", async () => {
        const { result } = await callInTurn("m-alice", (b) => b.listSessions({ include_children: true }), { children: LISTED });
        expect(text(result)).toMatch(/m-carol/);
    });

    it("durable listSessions activity: a missing caller is refused before any row is read; an established one lists", async () => {
        const { handlers, ctx } = activities();
        await expect(handlers.listSessions(ctx("ghost"), {})).rejects.toThrow(/list_sessions refused/);
        expect(PilotSwarmClient.prototype.listSessions).not.toHaveBeenCalled();
        expect(text(await handlers.listSessions(ctx("m-alice"), {}))).toMatch(/m-carol/);
    });
});
