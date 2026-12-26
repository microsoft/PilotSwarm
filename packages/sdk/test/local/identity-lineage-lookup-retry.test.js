/**
 * A transient failure to read a session's own row at turn start, through the real session orchestration, the real
 * runTurn activity and a scripted model. Only the worker catalog's getSession is wrapped (the database edge).
 *
 * - Persistent: every read of the sub-agent's row fails. Each attempt is refused before any model request, the
 *   orchestration retries it up to its limit, and the turn ends refused: the session shows the refusal, no model
 *   request carried the prompt, and no event or status carries the catalog's error text.
 * - Recovery: the first reads fail, a later fresh read succeeds, and the turn then runs, with the session's identity,
 *   parent and owner unchanged.
 *
 * Run: npx vitest run test/local/identity-lineage-lookup-retry.test.js
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000;
const OWNER = { provider: "test", subject: "lineage-lookup-retry", email: null, displayName: null };
const RAW = "raw catalog text 91c2";

async function until(check, label, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) return last;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

/** The worker's own catalog: reads of `sessionId` fail (a reset connection) while `failures.left` > 0. */
function failReads(worker, sessionId, failures) {
    const catalog = worker._catalog;
    const real = catalog.getSession.bind(catalog);
    catalog.getSession = async (id, ...rest) => {
        if (id === sessionId && failures.left > 0) {
            failures.left--;
            failures.stacks.push(String(new Error().stack));
            throw Object.assign(new Error(`${RAW}: connection reset`), { code: "ECONNRESET" });
        }
        return real(id, ...rest);
    };
}

async function subAgent(client, qualifiedModel) {
    const root = await client.createSession({ model: qualifiedModel, owner: OWNER });
    const child = await client.createSession({ sessionId: randomUUID(), parentSessionId: root.sessionId, nestingLevel: 1,
        owner: OWNER, model: qualifiedModel });
    return { root, child };
}

describe("a transient lineage read failure at turn start", () => {
    it("persistent: refused on every attempt up to the retry limit, then the turn ends refused; no model request, no raw text", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        try {
            await withScriptedModel(env, { worker: { logLevel: "warning" } }, async ({ client, worker, model, qualifiedModel }) => {
                const { child } = await subAgent(client, qualifiedModel);
                const identityBefore = await catalog.getSessionIdentity(child.sessionId);
                const failures = { left: Number.POSITIVE_INFINITY, stacks: [] };
                failReads(worker, child.sessionId, failures);
                const marker = `lookup-persistent-${randomUUID()}`;
                await child.send(`Say ${marker}.`);
                const row = await until(async () => {
                    const read = await catalog.getSession(child.sessionId);
                    return read?.state === "error" ? read : null;
                }, "the refused turn to end in error", 200_000);
                expect(String(row.lastError)).toMatch(/identity cannot be established/);
                expect(String(row.lastError)).toMatch(/Failed after 3 attempts/);
                expect(failures.stacks.filter(stack => stack.includes("runTurn")).length).toBeGreaterThanOrEqual(3);
                expect(model.requests.filter(request => JSON.stringify(request.body).includes(marker))).toEqual([]);
                const events = await catalog.getSessionEvents(child.sessionId, 0, 500);
                expect(events.filter(event => JSON.stringify(event.data ?? null).includes(RAW))).toEqual([]);
                expect(String(row.lastError)).not.toContain(RAW);
                expect(events.map(event => event.eventType)).not.toContain("assistant.message");
                expect(await catalog.getSessionIdentity(child.sessionId)).toEqual(identityBefore);
            });
        } finally {
            await catalog.close();
        }
    });

    it("recovery: a later fresh read succeeds and the turn runs with the same identity, parent and owner", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        try {
            await withScriptedModel(env, { worker: { logLevel: "warning" } }, async ({ client, worker, model, qualifiedModel }) => {
                const { root, child } = await subAgent(client, qualifiedModel);
                const identityBefore = await catalog.getSessionIdentity(child.sessionId);
                const rowBefore = await catalog.getSession(child.sessionId);
                // The first attempt's read and its in-activity retry both fail; the orchestration's next attempt reads afresh.
                const failures = { left: 2, stacks: [] };
                failReads(worker, child.sessionId, failures);
                const marker = `lookup-recovery-${randomUUID()}`;
                await child.sendAndWait(`Say ${marker}.`, 180_000);
                expect(failures.left).toBe(0);
                expect(failures.stacks.filter(stack => stack.includes("runTurn")).length).toBeGreaterThanOrEqual(1);
                expect(model.requests.filter(request => JSON.stringify(request.body).includes(marker)).length).toBeGreaterThanOrEqual(1);
                const rowAfter = await catalog.getSession(child.sessionId);
                expect(await catalog.getSessionIdentity(child.sessionId)).toEqual(identityBefore);
                expect(rowAfter.parentSessionId).toBe(root.sessionId);
                expect(rowAfter.owner).toEqual(rowBefore.owner);
                const events = await catalog.getSessionEvents(child.sessionId, 0, 500);
                expect(events.filter(event => JSON.stringify(event.data ?? null).includes(RAW))).toEqual([]);
            });
        } finally {
            await catalog.close();
        }
    });
});
