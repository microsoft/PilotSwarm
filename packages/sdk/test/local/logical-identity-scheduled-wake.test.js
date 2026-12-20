/**
 * REQ16 visibility rule on a real scheduled wake: a real worker and orchestration, a scripted model. The first turn
 * starts a durable wait; the worker dispatches the wake turn with no user in it, and in that turn the model calls
 * list_logical_identities. The answer is the tree owner's picker for the caller kind that created the root (the
 * stored { surface, personSignedIn } record): As Me for a portal person, never for a direct-store SDK root, even one
 * bound to an owner whose caller claimed a person.
 *
 * Run: npx vitest run test/local/logical-identity-scheduled-wake.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { waitFor } from "../helpers/stop-turn-readiness.mjs";
import {
    ambientProvider, declareNoInteractionPolicy, discoveryContext, identityRegistry, ownerTokenBrokerProvider, registerIdentity,
    resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../src/identity-registry.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const ALICE = Object.freeze({ provider: "test", subject: `alice-wake-${randomUUID()}` });
const WAKE = /^The \d+ second wait is now complete\./;

function sealRegistry() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", description: "The deployment's shared environment.", provider: ambientProvider(), default: true });
    registerIdentity({ id: "me", label: "Me", description: "Your own sign-in.", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: principal => principal?.subject === ALICE.subject } });
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}
afterAll(() => resetIdentityRegistryForTests());

/** Turn 1: a durable wait. The wake turn: list_logical_identities, then its result as the answer. */
function respond(body, position) {
    if (position.turn === 1 && position.step === 0 && !WAKE.test(position.lastUserText)) {
        return { tools: [{ name: "wait", args: { seconds: 2, reason: "scheduled identity check" } }] };
    }
    if (WAKE.test(position.lastUserText) && position.toolResults.length === 0) return { tools: [{ name: "list_logical_identities", args: {} }] };
    return { content: position.toolResults.length ? `catalog:${position.toolResults.join("")}` : "ok" };
}

const picker = (live) => identityRegistry().listBindable({ provider: ALICE.provider, subject: ALICE.subject }, discoveryContext(...live))
    .identities.filter(row => row.available !== false).map(row => [row.id, row.description ?? row.label]);

describe("list_logical_identities on a scheduled wake dispatched by the worker", () => {
    for (const { kind, create, live } of [
        { kind: "portal person", create: { surface: "portal", route: "generic", personSignedIn: true }, live: ["portal", true] },
        { kind: "direct-store SDK, owner bound, claiming a person", create: { surface: "sdk", route: "generic", personSignedIn: true }, live: ["sdk", false] },
    ]) {
        it(`a root created by a ${kind} answers that caller kind's picker on the wake turn`, { timeout: TIMEOUT }, async () => {
            const env = getEnv();
            sealRegistry();
            await withScriptedModel(env, { respond, client: { waitThreshold: 0 } }, async ({ client, model, qualifiedModel }) => {
                const sessionId = randomUUID();
                const session = await client.createSession({ sessionId, model: qualifiedModel, owner: ALICE, identityId: "default",
                    identityBindContext: create, waitThreshold: 0 });
                await session.send("start the scheduled check");
                let answer = null;
                await waitFor(() => {
                    const done = model.sessionRequests().find(r => WAKE.test(r.position?.lastUserText ?? "") && r.position?.toolResults?.length);
                    if (done) answer = done.position.toolResults.join("");
                    return answer !== null;
                }, 120_000);
                const parsed = JSON.parse(answer);
                expect(parsed).toEqual({ selectable: picker(live), current: ["default", "The deployment's shared environment."] });
                expect(parsed.selectable.some(([id]) => id === "me")).toBe(live[1]);
            });
        });
    }
});
