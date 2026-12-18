/**
 * Row 10 on the real PostgreSQL store: messages between session trees follow the deployment's cross-tree rule
 * (canMessage; without one only default -> default crosses), at entry (enqueue and wake) and again at release after a
 * resume. Canvas ancestor access is decided by verified ancestry, root and identity, never by messaging permission.
 *
 * Only the duroxide client is a stand-in (the queue edge): it counts enqueues, which are the wakes. Identities, rows,
 * roots, the interaction decision and the release activity are the real code against the real store.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import {
    registerIdentity, registerInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
    ownerTokenBrokerProvider, admitIdentityRoot,
} from "../../src/identity-registry.ts";
import {
    sendInternalSessionMessage, replyInternalSessionMessage, resetSessionMessageRateLimitsForTests,
} from "../../src/session-messages.ts";
import { checkSessionInteraction } from "../../src/identity-sessions.ts";
import { registerActivities } from "../../src/session-proxy.ts";
import { createCanvasOperations } from "../../src/canvas-operations.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const OWNED = "personal";
/** The predicate reads this each call (its source, and so the fingerprint, never changes). */
const policy = { cross: "default-only" };

function configure() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: OWNED, label: "Personal", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "req-messaging-1", canMessage: ({ senderIdentityId, targetIdentityId }) => {
        if (policy.cross === "all") return true;
        if (policy.cross === "none") return false;
        return senderIdentityId === "default" && targetIdentityId === "default";
    } });
    sealIdentityRegistry({ env: {} });
}
beforeEach(() => { policy.cross = "default-only"; configure(); });
afterAll(() => resetIdentityRegistryForTests());

async function fixture(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const alice = { provider: "test", subject: `alice-${randomUUID()}` };
    const ids = {};
    const root = async (name, identityId) => {
        const id = randomUUID();
        ids[name] = id;
        await catalog.createSession(id, identityId === OWNED
            ? { owner: alice, identityMode: "user", identityId: OWNED, identityAdmission: admitIdentityRoot(id, OWNED) }
            : { owner: alice });
        return id;
    };
    const child = async (name, parent) => { const id = randomUUID(); ids[name] = id; await catalog.createSession(id, { parentSessionId: parent, owner: alice }); return id; };
    await root("me1", OWNED);
    await root("me2", OWNED);
    await child("me1child", ids.me1);
    await root("d1", "default");
    await root("d2", "default");
    const wf = randomUUID();
    ids.me1wf = wf;
    expect(await catalog.createWorkflowSession(wf, { parentSessionId: ids.me1, owner: alice, creationConfig: { workflow: { requestSha256: "x" } } })).toEqual({ created: true });
    const enqueued = [];
    const duroxideClient = {
        getStatus: async () => ({ status: "Running" }),
        getInstanceInfo: async () => ({ orchestrationVersion: "1.0.89" }),
        enqueueEvent: async (instance, queue, payload) => { enqueued.push({ instance, queue, ...JSON.parse(payload) }); },
    };
    const handlers = {};
    registerActivities({ registerActivity: (name, fn) => { handlers[name] = fn; } }, {}, null, undefined, catalog);
    const ctx = { traceInfo() {}, traceWarn() {} };
    const release = async (recipientSessionId, item) => (await handlers.releaseSessionMessages(ctx,
        { recipientSessionId, items: [{ clientMessageIds: item.clientMessageIds, sender: item.sender, prompt: item.prompt, provenOlder: false }] })).decisions[0];
    const runtime = { catalog, duroxideClient };
    const send = async (from, to, extra = {}) => {
        resetSessionMessageRateLimitsForTests();
        const before = enqueued.length;
        try {
            await sendInternalSessionMessage(runtime, { fromSessionId: ids[from], toSessionId: ids[to], subject: "s", body: "same payload", ...extra });
        } catch (error) {
            return { refused: error, wakes: enqueued.length - before };
        }
        return { item: enqueued.at(-1), wakes: enqueued.length - before };
    };
    const reply = async (from, to) => {
        resetSessionMessageRateLimitsForTests();
        const before = enqueued.length;
        try {
            await replyInternalSessionMessage(runtime, { requestId: "r1", fromSessionId: ids[from], toSessionId: ids[to], body: "answer" });
        } catch (error) {
            return { refused: error, wakes: enqueued.length - before };
        }
        return { item: enqueued.at(-1), wakes: enqueued.length - before };
    };
    return { catalog, ids, enqueued, send, reply, release, close: () => catalog.close() };
}

describe("identity-req-messaging (row 10, real store)", () => {
    it("Recheck every delivery", async () => {
        const env = getEnv();
        const fx = await fixture(env);
        try {
            // Same tree: the As Me root reaches its child once, and the release delivers it.
            const inTree = await fx.send("me1", "me1child");
            expect(inTree.wakes).toBe(1);
            expect(await fx.release(fx.ids.me1child, inTree.item)).toEqual({ allow: true });
            // The same payload to the owner's other As Me root: refused before enqueue; no wake, nothing to deliver.
            const other = await fx.send("me1", "me2");
            expect(other.refused).toBeTruthy();
            expect(other.wakes).toBe(0);
            // Replies take the reversed endpoints: inside the tree yes, from the other root no.
            expect((await fx.reply("me1child", "me1")).wakes).toBe(1);
            const otherReply = await fx.reply("me2", "me1");
            expect(otherReply.refused).toBeTruthy();
            expect(otherReply.wakes).toBe(0);
            // Workflow input at the worker boundary: from its own tree yes, from the other root no.
            await checkSessionInteraction(fx.catalog, fx.ids.me1child, fx.ids.me1wf, { action: "Workflow access", workflow: true, kind: "input" });
            await expect(checkSessionInteraction(fx.catalog, fx.ids.me2, fx.ids.me1wf, { action: "Workflow access", workflow: true, kind: "input" }))
                .rejects.toThrow(/another session tree/);
            // Default to default across trees: queued; released while the rule allows it.
            const dd = await fx.send("d1", "d2");
            expect(dd.wakes).toBe(1);
            expect(await fx.release(fx.ids.d2, dd.item)).toEqual({ allow: true });
            // After a resume under a rule that no longer allows it: the queued message is not delivered, and the sender
            // (only) is told.
            const queued = await fx.send("d1", "d2");
            policy.cross = "none";
            const decision = await fx.release(fx.ids.d2, queued.item);
            expect(decision.allow).toBe(false);
            const senderEvents = await fx.catalog.getSessionEvents(fx.ids.d1);
            expect(senderEvents.some((e) => e.eventType === "session.message_undelivered")).toBe(true);
            const recipientEvents = await fx.catalog.getSessionEvents(fx.ids.d2);
            expect(recipientEvents.some((e) => e.eventType === "session.message_undelivered")).toBe(false);
            // And a fresh send is refused at entry with no wake.
            const blocked = await fx.send("d1", "d2");
            expect(blocked.refused).toBeTruthy();
            expect(blocked.wakes).toBe(0);
        } finally {
            await fx.close();
        }
    }, TIMEOUT);

    it("Ancestry is independent of messaging", async () => {
        const env = getEnv();
        const fx = await fixture(env);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-req-canvas-"));
        try {
            policy.cross = "all";
            // Messaging across trees is now allowed for every pair ...
            expect((await fx.send("me1", "me2")).wakes).toBe(1);
            expect((await fx.send("d1", "d2")).wakes).toBe(1);
            // ... but a canvas reaches only a verified ancestor of the same tree and identity.
            const ops = (writer) => createCanvasOperations({ catalog: fx.catalog, artifactStore: null, factStore: null, writerSessionId: fx.ids[writer],
                workerNodeId: undefined, agentIdentity: null, mode: "agent" });
            const parent = await ops("me1child").showCanvas({ session_id: "parent" });
            expect(parent.error).toMatch(/nothing has been drawn in slot 1/);
            for (const [writer, target] of [["me1child", "me2"], ["d1", "d2"], ["me1", "d1"], ["d2", "me1"]]) {
                const out = await ops(writer).showCanvas({ session_id: fx.ids[target] });
                expect(out.error, `${writer} -> ${target}`).toMatch(/is not an ancestor of this session/);
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            await fx.close();
        }
    }, TIMEOUT);
});
