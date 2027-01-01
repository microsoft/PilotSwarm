/**
 * A deployment's own system agent may name a parent that this deployment does not run, for example `parent: pilotswarm`
 * with disableManagementAgents. A session under a parent that is not there is refused, so such an agent is a system root.
 */
import { afterAll, describe, expect, it } from "vitest";
import { PgSessionCatalog } from "../../src/cms.ts";
import { systemAgentUUID } from "../../src/agent-loader.ts";
import { resolveSystemAgentSessionPlans, startSystemAgents } from "../../src/system-agents.ts";
import { sealIdentityRegistry } from "../../src/identity-registry.ts";
import { useSuiteEnv } from "../helpers/local-env.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const agent = (id, extra = {}) => ({ id, name: id, system: true, prompt: "Report.", ...extra });
const sessionOf = (agents, id) => resolveSystemAgentSessionPlans(agents).find((plan) => plan.agent.id === id).sessionId;

describe("system agents whose parent is not configured", () => {
    const open = [];
    afterAll(async () => { while (open.length) await open.pop().close(); });

    async function setup() {
        const env = getEnv();
        sealIdentityRegistry();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        open.push(catalog);
        const started = [];
        const start = (agents) => startSystemAgents({ catalog, agents, defaultModel: "test:model", dehydrateThreshold: 30,
            duroxideClient: { startOrchestrationVersioned: async (id, _name, input) => { started.push({ id, input }); } } });
        return { catalog, start, started, table: `"${env.cmsSchema}".sessions` };
    }

    it("starts as a system root, and the agents after it start too", { timeout: TIMEOUT }, async () => {
        const { catalog, start, started } = await setup();
        const agents = [agent("absent-a", { parent: "never-configured-a" }), agent("absent-b"), agent("absent-c", { parent: "absent-b" })];
        expect((await start(agents)).map((r) => [r.agentId, r.status])).toEqual([["absent-a", "started"], ["absent-b", "started"], ["absent-c", "started"]]);
        expect(await catalog.getSession(sessionOf(agents, "absent-a"))).toMatchObject({ parentSessionId: null, isSystem: true });
        expect((await catalog.getSession(sessionOf(agents, "absent-c"))).parentSessionId).toBe(sessionOf(agents, "absent-b"));
        expect(started[0].input.parentSessionId).toBeUndefined();
        expect(await catalog.getSessionIdentity(sessionOf(agents, "absent-a"))).toMatchObject({ identity: "default", binding: "ambient" });
    });

    it("detaches an existing agent that an earlier version created under a parent that never existed", { timeout: TIMEOUT }, async () => {
        const { catalog, start, started, table } = await setup();
        const agents = [agent("orphan", { parent: "never-configured-o" })];
        const id = sessionOf(agents, "orphan");
        await start(agents);
        await catalog.pool.query(`UPDATE ${table} SET parent_session_id = $2, root_session_id = $2 WHERE session_id = $1`, [id, systemAgentUUID("never-configured-o")]);
        started.length = 0;
        expect((await start(agents)).map((r) => [r.status, r.parentSessionId])).toEqual([["existing", undefined]]);
        expect(started).toEqual([]);
        const { rows } = await catalog.pool.query(`SELECT parent_session_id, COALESCE(root_session_id, session_id) AS root FROM ${table} WHERE session_id = $1`, [id]);
        expect(rows).toEqual([{ parent_session_id: null, root: id }]);
    });

    it("still refuses a parent that was deleted", { timeout: TIMEOUT }, async () => {
        const { catalog, start, started, table } = await setup();
        const parent = systemAgentUUID("deleted-parent");
        await catalog.createSession(parent, { model: "test:model", isSystem: true, agentId: "deleted-parent", ...rootBinding() });
        await catalog.pool.query(`UPDATE ${table} SET deleted_at = now() WHERE session_id = $1`, [parent]);
        const agents = [agent("under-deleted", { parent: "deleted-parent" })];
        await expect(start(agents)).rejects.toThrow();
        expect(await catalog.getSession(sessionOf(agents, "under-deleted"))).toBeNull();
        expect(started).toEqual([]);
    });
});
