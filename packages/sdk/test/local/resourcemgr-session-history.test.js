/**
 * The event history of a session is its chat. No Resource Manager tool may
 * delete it, and the agent is not told to clean up on its own.
 */
import "../helpers/prepared-stores.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createResourceManagerTools } from "../../src/index.ts";
import { DATABASE_URL } from "../helpers/local-env.js";

const schema = `ps_test_rm_history_${randomUUID().replaceAll("-", "")}`;
const plugin = file => readFileSync(new URL(`../../plugins/mgmt/${file}`, import.meta.url), "utf8");
let catalog;

beforeAll(async () => {
    catalog = await PgSessionCatalog.create(DATABASE_URL, schema);
    await catalog.initialize();
});

afterAll(async () => {
    if (!catalog) return;
    await catalog.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await catalog.close();
});

describe("Resource Manager and the history of sessions", () => {
    it("keeps the old events of a live session, whatever clean-up tool runs", async () => {
        await catalog.createSession("live-session", {});
        await catalog.updateSession("live-session", { state: "running" });
        await catalog.recordEvents("live-session", [
            { eventType: "user.message", data: { content: "first question" } },
            { eventType: "assistant.message", data: { content: "first answer" } },
        ]);
        await catalog.pool.query(`UPDATE "${schema}".session_events SET created_at = now() - interval '40 days'`);
        const before = await catalog.getSessionEvents("live-session");
        expect(before.map(event => event.data.content)).toEqual(["first question", "first answer"]);

        // Both schemas are the test's own, so that compact_database touches no other table.
        const tools = createResourceManagerTools({ catalog, duroxideClient: null, blobStore: null, cmsSchema: schema, duroxideSchema: schema });
        // Not here: the two tools that call kubectl, and the one that deletes the session it is given.
        const outside = ["get_infrastructure_stats", "scale_workers", "force_terminate_session"];
        const names = tools.map(tool => tool.name);
        expect(names).toEqual(expect.arrayContaining([...outside, "compact_database", "purge_orphaned_blobs"]));
        for (const tool of tools.filter(tool => !outside.includes(tool.name))) await tool.handler({ confirm: true, olderThanMinutes: 60 }, {});

        expect(await catalog.getSessionEvents("live-session")).toEqual(before);
        expect(names).not.toContain("purge_old_events");
    });

    it("offers no event purge, orders no automatic clean-up and asks before it deletes", () => {
        const agent = plugin("agents/resourcemgr.agent.md");
        const skill = plugin("skills/resourcemgr/SKILL.md");
        for (const text of [agent, skill, plugin("skills/resourcemgr/tools.json")]) expect(text).not.toContain("purge_old_events");
        expect(agent).toContain("There is no automatic cleanup.");
        expect(agent).toContain("Pass `confirm: true` only after the user has seen that result and agreed to it.");
        expect(agent).toContain("does not apply to `purge_orphaned_blobs` and `force_terminate_session`");
        // The confirmed form is named once, in that sentence: no other section orders it.
        expect(agent.match(/confirm: true/g)).toHaveLength(1);
        expect(skill).toContain("`confirm: true` only after the user agreed to its result");
        expect(skill).toContain("Only run cleanup operations when explicitly asked.");
    });
});
