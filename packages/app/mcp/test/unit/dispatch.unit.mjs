#!/usr/bin/env node
// Unit test — action/include dispatch + error mapping for the parity tools.
//
// Covers, against recording mocks (no DB, no network):
//   1. manage_session_group: action dispatch → exact mgmt calls; input
//      validation (create without title, unknown action).
//   2. get_session_metrics: include[] → exactly the right mgmt methods,
//      tree variants, per-axis error isolation.
//   3. get_session_events: before_seq/after_seq mutual exclusion; before_seq
//      routes to getSessionEventsBefore.
//   4. 403 error mapping → the server's reason, never a guessed admin-role claim.
//
// Usage:  node packages/app/mcp/test/unit/dispatch.unit.mjs

import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../dist/src/server.js";

const results = [];
function record(name, ok, detail = "") {
    results.push({ name, ok });
    console.log(`${ok ? "✅" : "❌"} ${name.padEnd(64)} ${ok ? "PASS" : "FAIL"}${detail ? ` (${detail})` : ""}`);
}

function recordingMgmt(calls) {
    const track = (name, ret) => async (...args) => { calls.push([name, ...args]); return ret; };
    return {
        listSessions: track("listSessions", []),
        getSession: track("getSession", { sessionId: "s", identityMode: "default" }),
        getDefaultModel: track("getDefaultModel", "m"),
        listRuntimeModels: track("listRuntimeModels", [
            { providerId: "team", providerType: "github", modelName: "sonnet5", qualifiedName: "team:sonnet5",
                supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium",
                supportedContextTiers: ["default"], defaultContextTier: "default",
                contextWindowSizes: { default: 1000000 } },
            { providerId: "mine", providerType: "github", modelName: "sonnet5", qualifiedName: "mine:sonnet5" },
        ]),
        getModelDefaults: track("getModelDefaults", {
            userSession: { effective: { model: "mine:sonnet5" } },
            clusterSession: { effective: { model: "team:sonnet5" } },
        }),
        createSessionGroup: track("createSessionGroup", { groupId: "g1", title: "t" }),
        listSessionGroups: track("listSessionGroups", []),
        updateSessionGroup: track("updateSessionGroup", { groupId: "g1" }),
        assignSessionsToGroup: track("assignSessionsToGroup", undefined),
        moveSessionsToGroup: track("moveSessionsToGroup", undefined),
        placeSessionsInGroup: track("placeSessionsInGroup", [{ rootSessionId: "a", placed: true, reason: null }]),
        cancelSessionGroup: track("cancelSessionGroup", undefined),
        completeSessionGroup: track("completeSessionGroup", undefined),
        deleteSessionGroup: track("deleteSessionGroup", undefined),
        getSessionMetricSummary: track("getSessionMetricSummary", { turns: 1 }),
        getSessionTreeStats: track("getSessionTreeStats", { tree: {} }),
        getSessionTokensByModel: track("getSessionTokensByModel", []),
        getSessionSkillUsage: track("getSessionSkillUsage", []),
        getSessionTreeSkillUsage: track("getSessionTreeSkillUsage", {}),
        getSessionFactsStats: track("getSessionFactsStats", {}),
        getSessionTreeFactsStats: track("getSessionTreeFactsStats", {}),
        getOrchestrationStats: track("getOrchestrationStats", {}),
        getSessionEvents: track("getSessionEvents", []),
        getSessionEventsBefore: track("getSessionEventsBefore", [{ seq: 5 }]),
        getSessionStatus: track("getSessionStatus", {}),
        getLatestResponse: track("getLatestResponse", { text: "hi" }),
        getSessionRetrievalUsage: track("getSessionRetrievalUsage", []),
        getSessionTreeRetrievalUsage: track("getSessionTreeRetrievalUsage", {}),
        getSessionGraphNodeUsage: track("getSessionGraphNodeUsage", []),
        getSessionGraphEdgeSearchUsage: track("getSessionGraphEdgeSearchUsage", []),
        getSessionGraphSearches: track("getSessionGraphSearches", []),
        getFleetGraphNodeUsage: track("getFleetGraphNodeUsage", {}),
        getExecutionHistory: track("getExecutionHistory", []),
        listChildOutcomes: track("listChildOutcomes", []),
        stopSessionTurn: track("stopSessionTurn", { stopped: true }),
        steerSessionTurn: track("steerSessionTurn", { outcome: "accepted", steerId: 1, turn: 0 }),
        setSessionModel: track("setSessionModel", undefined),
        completeSession: track("completeSession", undefined),
        cancelPendingMessage: track("cancelPendingMessage", undefined),
        restartSystemSession: track("restartSystemSession", {}),
        pruneDeletedSummaries: track("pruneDeletedSummaries", 3),
    };
}

function makeCtx(calls, overrides = {}) {
    return {
        client: {},
        mgmt: recordingMgmt(calls),
        facts: { async readFacts() { return { count: 0, facts: [] }; }, async forcePurgeFacts() { return 2; } },
        enhancedFacts: null,
        graph: null,
        api: null,
        admin: true,
        webMode: false,
        models: null,
        skills: [],
        registeredAgents: [],
        systemAgentIds: new Set(),
        async refreshSystemAgentIds() {},
        ...overrides,
    };
}

async function connect(ctx) {
    const server = createMcpServer(ctx);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "dispatch-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);
    return client;
}

const parse = (res) => { try { return JSON.parse(res.content[0].text); } catch { return res.content?.[0]?.text; } };

async function main() {
    const UUID = randomUUID();

    // ── 1. manage_session_group dispatch ────────────────────────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));

        let res = await client.callTool({ name: "manage_session_group", arguments: { action: "create", title: "Batch A", description: "d" } });
        record("group create → createSessionGroup(title,description)",
            !res.isError && calls.some(([n, input]) => n === "createSessionGroup" && input.title === "Batch A" && input.description === "d"));

        res = await client.callTool({ name: "manage_session_group", arguments: { action: "create" } });
        record("group create without title → isError", res.isError === true);

        res = await client.callTool({ name: "manage_session_group", arguments: { action: "assign", group_id: "g1", session_ids: ["a", "b"] } });
        record("group assign (direct) → owner-adopting alias moveSessionsToGroup(g1,[a,b])",
            !res.isError && calls.some(([n, g, ids]) => n === "moveSessionsToGroup" && g === "g1" && ids?.length === 2));

        res = await client.callTool({ name: "manage_session_group", arguments: { action: "move", session_ids: ["a"] } });
        record("group move without group_id → moveSessionsToGroup(null)",
            !res.isError && calls.some(([n, g]) => n === "moveSessionsToGroup" && g === null));

        calls.length = 0;
        res = await client.callTool({ name: "manage_session_group", arguments: { action: "place", group_id: "g1", session_ids: ["a"] } });
        record("group place (direct) → owner-adopting alias moveSessionsToGroup(g1,[a])",
            !res.isError && calls.some(([n, g, ids]) => n === "moveSessionsToGroup" && g === "g1" && ids?.length === 1));

        res = await client.callTool({ name: "manage_session_group", arguments: { action: "place" } });
        record("group place without session_ids → isError", res.isError === true);

        res = await client.callTool({ name: "manage_session_group", arguments: { action: "explode", group_id: "g1" } });
        record("group unknown action → rejected by schema", res.isError === true);

        await client.close();
    }

    // ── 1b. manage_session_group place — web mode (viewer-private) ──────
    {
        const calls = [];
        const client = await connect(makeCtx(calls, { webMode: true }));

        let res = await client.callTool({ name: "manage_session_group", arguments: { action: "place", group_id: "g1", session_ids: ["a", "b"] } });
        let body = parse(res);
        record("group place (web) → placeSessionsInGroup([a,b],g1)",
            !res.isError && calls.some(([n, ids, g]) => n === "placeSessionsInGroup" && ids?.length === 2 && g === "g1"));
        record("group place (web) → per-root results surfaced",
            !res.isError && body.placed === true && body.results?.[0]?.rootSessionId === "a" && body.results[0].placed === true);

        calls.length = 0;
        res = await client.callTool({ name: "manage_session_group", arguments: { action: "place", session_ids: ["a"] } });
        record("group place (web) without group_id → placeSessionsInGroup([a],null)",
            !res.isError && calls.some(([n, ids, g]) => n === "placeSessionsInGroup" && ids?.length === 1 && g === null));

        calls.length = 0;
        res = await client.callTool({ name: "manage_session_group", arguments: { action: "move", group_id: "g1", session_ids: ["a"] } });
        record("group move (web) → delegates to placeSessionsInGroup",
            !res.isError && calls.some(([n]) => n === "placeSessionsInGroup") && !calls.some(([n]) => n === "moveSessionsToGroup"));

        calls.length = 0;
        res = await client.callTool({ name: "manage_session_group", arguments: { action: "assign", group_id: "g1", session_ids: ["a"] } });
        record("group assign (web) → delegates to placeSessionsInGroup",
            !res.isError && calls.some(([n]) => n === "placeSessionsInGroup") && !calls.some(([n]) => n === "assignSessionsToGroup"));

        await client.close();
    }

    // ── 1c. list_sessions projection — viewer_group_id, no legacy field ─
    {
        const calls = [];
        const ctx = makeCtx(calls);
        ctx.mgmt.listSessions = async () => [
            { sessionId: "s1", identityMode: "default", status: "running", viewerGroupId: "g9" },
            { sessionId: "s2", identityMode: "default", status: "idle" },
        ];
        const client = await connect(ctx);
        const res = await client.callTool({ name: "list_sessions", arguments: {} });
        const body = parse(res);
        const s1 = body.sessions?.find((s) => s.session_id === "s1");
        const s2 = body.sessions?.find((s) => s.session_id === "s2");
        record("list_sessions → viewer_group_id from viewerGroupId",
            !res.isError && s1?.viewer_group_id === "g9" && s2?.viewer_group_id === null);
        record("list_sessions → no legacy group_id/groupId keys",
            !res.isError && s1 && !("group_id" in s1) && !("groupId" in s1));
        await client.close();
    }

    // ── 1d. list_session_groups membership derives from viewerGroupId ───
    {
        const calls = [];
        const ctx = makeCtx(calls);
        ctx.mgmt.listSessionGroups = async () => [{ groupId: "g9", title: "mine" }];
        ctx.mgmt.listSessions = async () => [
            { sessionId: "s1", identityMode: "default", status: "running", viewerGroupId: "g9" },
            { sessionId: "s2", identityMode: "default", status: "idle", groupId: "g9" }, // legacy field must be ignored
        ];
        const client = await connect(ctx);
        const res = await client.callTool({ name: "list_session_groups", arguments: { include_sessions: true } });
        const body = parse(res);
        const members = body.groups?.[0]?.sessions ?? [];
        record("group membership → viewerGroupId placements only",
            !res.isError && members.length === 1 && members[0].session_id === "s1");
        await client.close();
    }

    // ── 2. get_session_metrics include mapping ──────────────────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));

        await client.callTool({ name: "get_session_metrics", arguments: { session_id: UUID, include: ["summary", "tokens_by_model"] } });
        const names = calls.map(([n]) => n);
        record("metrics include → summary+tokens fetched",
            names.includes("getSessionMetricSummary") && names.includes("getSessionTokensByModel"));
        record("metrics include → unrequested axes NOT fetched",
            !names.includes("getSessionSkillUsage") && !names.includes("getOrchestrationStats") && !names.includes("getSessionFactsStats"));

        calls.length = 0;
        await client.callTool({ name: "get_session_metrics", arguments: { session_id: UUID, include: ["summary", "skill_usage"], tree: true } });
        const treeNames = calls.map(([n]) => n);
        record("metrics tree=true → tree variants",
            treeNames.includes("getSessionTreeStats") && treeNames.includes("getSessionTreeSkillUsage") && !treeNames.includes("getSessionMetricSummary"));

        const badRes = await client.callTool({ name: "get_session_metrics", arguments: { session_id: UUID, include: ["bogus_axis"] } });
        record("metrics unknown include → rejected by schema", badRes.isError === true);

        await client.close();
    }

    // ── 3. per-axis error isolation ──────────────────────────────────────
    {
        const calls = [];
        const ctx = makeCtx(calls);
        ctx.mgmt.getSessionTokensByModel = async () => { throw new Error("boom"); };
        const client = await connect(ctx);
        const res = await client.callTool({ name: "get_session_metrics", arguments: { session_id: UUID, include: ["summary", "tokens_by_model"] } });
        const body = parse(res);
        record("metrics axis error → isolated in errors{}, summary intact",
            !res.isError && body.summary && body.errors?.tokens_by_model === "boom");
        await client.close();
    }

    // ── 4. get_session_events paging modes ──────────────────────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));

        const res = await client.callTool({ name: "get_session_events", arguments: { session_id: UUID, before_seq: 100, after_seq: 5 } });
        record("events before_seq+after_seq → isError", res.isError === true);

        calls.length = 0;
        const res2 = await client.callTool({ name: "get_session_events", arguments: { session_id: UUID, before_seq: 100, limit: 10, event_types: ["chat"] } });
        const call = calls.find(([n]) => n === "getSessionEventsBefore");
        record("events before_seq → getSessionEventsBefore(seq,limit,types)",
            !res2.isError && call && call[2] === 100 && call[3] === 10 && Array.isArray(call[4]));

        await client.close();
    }

    // ── 4b. debug_session axis mapping ───────────────────────────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));

        await client.callTool({ name: "debug_session", arguments: { session_id: UUID, include: ["status", "retrieval_usage", "graph_searches"] } });
        const names = calls.map(([n]) => n);
        record("debug include → status+retrieval+graph_searches fetched",
            names.includes("getSessionStatus") && names.includes("getSessionRetrievalUsage") && names.includes("getSessionGraphSearches"));
        record("debug include → unrequested axes NOT fetched",
            !names.includes("getExecutionHistory") && !names.includes("getLatestResponse") && !names.includes("getSessionGraphNodeUsage"));

        calls.length = 0;
        await client.callTool({ name: "debug_session", arguments: { session_id: UUID, include: ["retrieval_usage"], tree: true } });
        record("debug tree=true → tree retrieval variant",
            calls.some(([n]) => n === "getSessionTreeRetrievalUsage") && !calls.some(([n]) => n === "getSessionRetrievalUsage"));

        const res = await client.callTool({ name: "debug_session", arguments: { session_id: UUID } });
        const body = parse(res);
        record("debug default axes → info/status/events/summary present",
            !res.isError && body.info && "status" in body && Array.isArray(body.events) && "summary" in body);

        await client.close();
    }

    // ── 5. 403 error mapping ─────────────────────────────────────────────
    // A 403 keeps the server's reason. It never claims a missing admin role.
    {
        const stopTurnWith = async (error) => {
            const ctx = makeCtx([]);
            ctx.mgmt.stopSessionTurn = async () => { throw error; };
            const client = await connect(ctx);
            const res = await client.callTool({ name: "stop_turn", arguments: { session_id: UUID } });
            await client.close();
            return res;
        };

        const reason = "Only the session owner (alice) can do this.";
        const res = await stopTurnWith(Object.assign(new Error(reason), { status: 403, code: "FORBIDDEN" }));
        const text = res.content[0].text;
        record("403 with a reason → server reason kept, no admin-role claim",
            res.isError === true && text.includes(reason) && !/admin role/i.test(text),
            text);

        const res2 = await stopTurnWith(Object.assign(new Error("Forbidden"), { status: 403 }));
        const text2 = res2.content[0].text;
        record("bare 403 → server gave no reason, no admin-role claim",
            res2.isError === true && /gave no reason/i.test(text2) && !/admin role/i.test(text2),
            text2);

        const named = "AGENT_PACKAGE_FORBIDDEN: only the package creator, an editor, or an admin can do this.";
        const res3 = await stopTurnWith(Object.assign(new Error(named), { status: 403, code: "FORBIDDEN" }));
        record("403 with a named rule → message unchanged",
            res3.isError === true
                && res3.content[0].text === JSON.stringify({ error: named, status: 403, code: "FORBIDDEN" }),
            res3.content[0].text);

        const notA403 = "worker crashed while reading forbidden-words.txt";
        const res4 = await stopTurnWith(Object.assign(new Error(notA403), { status: 500 }));
        record("500 whose text says forbidden → not treated as a 403",
            res4.isError === true && res4.content[0].text === `Error: ${notA403}`,
            res4.content[0].text);
    }

    // ── 6. facts_admin dispatch ──────────────────────────────────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));
        const res = await client.callTool({ name: "facts_admin", arguments: { action: "purge", cutoff: "2026-01-01T00:00:00Z" } });
        record("facts_admin purge → forcePurgeFacts, count returned", !res.isError && parse(res).purged === 2);

        const res2 = await client.callTool({ name: "facts_admin", arguments: { action: "prune_summaries", cutoff: "2026-01-01T00:00:00Z" } });
        record("facts_admin prune → pruneDeletedSummaries, count returned",
            !res2.isError && parse(res2).pruned === 3 && calls.some(([n, d]) => n === "pruneDeletedSummaries" && d instanceof Date));

        const res3 = await client.callTool({ name: "facts_admin", arguments: { action: "purge", cutoff: "not-a-date" } });
        record("facts_admin invalid cutoff → isError", res3.isError === true);
        await client.close();
    }

    // ── 6b. restart_system_session passes start_replacement through ─────
    {
        const calls = [];
        const ctx = makeCtx(calls);
        ctx.mgmt.restartSystemSession = async (...args) => {
            calls.push(["restartSystemSession", ...args]);
            return args[1]?.startReplacement === false ? { sessionId: "s", retired: true } : { sessionId: "s" };
        };
        const client = await connect(ctx);
        const removed = await client.callTool({
            name: "restart_system_session",
            arguments: { agent_or_session_id: "gone-agent", disposition: "hard_delete", start_replacement: false },
        });
        const removeCall = calls.find(([n]) => n === "restartSystemSession");
        record("restart_system_session start_replacement:false → startReplacement:false",
            !removed.isError && removeCall?.[1] === "gone-agent" && removeCall?.[2]?.startReplacement === false
            && removeCall?.[2]?.disposition === "hard_delete");
        record("restart_system_session removal → restarted:false, retired:true",
            parse(removed).restarted === false && parse(removed).retired === true);

        calls.length = 0;
        const restarted = await client.callTool({
            name: "restart_system_session",
            arguments: { agent_or_session_id: "sweeper", disposition: "complete" },
        });
        const restartCall = calls.find(([n]) => n === "restartSystemSession");
        record("restart_system_session without start_replacement → option omitted, restarted:true",
            !restarted.isError && restartCall && !("startReplacement" in restartCall[2]) && parse(restarted).restarted === true);
        await client.close();
    }

    // ── 5. create_session preserves structured model ambiguity ─────────
    {
        const calls = [];
        const ctx = makeCtx(calls);
        ctx.client = {
            async createSession() {
                throw Object.assign(new Error(
                    'Model "sonnet5" is ambiguous. Use one of: team:sonnet5, mine:sonnet5.',
                ), {
                    code: "MODEL_AMBIGUOUS",
                    candidates: ["team:sonnet5", "mine:sonnet5"],
                });
            },
        };
        const client = await connect(ctx);
        const res = await client.callTool({ name: "create_session", arguments: { model: "sonnet5" } });
        const body = parse(res);
        record("create_session ambiguity → structured candidates",
            res.isError === true
            && body.code === "MODEL_AMBIGUOUS"
            && body.candidates?.join(",") === "team:sonnet5,mine:sonnet5");
        await client.close();
    }

    // ── 6. list_models uses runtime provider identities ───────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));
        const grouped = parse(await client.callTool({
            name: "list_models",
            arguments: { group_by_provider: true },
        }));
        record("list_models → viewer-scoped runtime providers",
            grouped.providers?.map((provider) => provider.provider_id).join(",") === "team,mine"
            && grouped.providers?.flatMap((provider) => provider.models)
                .every((model) => model.qualified_name.includes(":"))
            && calls.some(([name]) => name === "listRuntimeModels"));

        calls.length = 0;
        const flat = parse(await client.callTool({ name: "list_models", arguments: {} }));
        record("list_models → effective user default",
            flat.default_model === "mine:sonnet5"
            && flat.count === 2
            && calls.some(([name]) => name === "getModelDefaults"));
        const resource = await client.readResource({ uri: "pilotswarm://models" });
        const resourceModels = JSON.parse(resource.contents[0].text)[0].models;
        for (const [label, model] of [["flat", flat.models[0]], ["grouped", grouped.providers[0].models[0]], ["resource", resourceModels[0]]]) {
            record(`model metadata → ${label}`, model.supported_context_tiers?.join() === "default"
                && model.default_context_tier === "default" && model.context_window_sizes?.default === 1000000
                && model.supported_reasoning_efforts?.join() === "low,medium,high" && model.default_reasoning_effort === "medium");
        }
        record("unknown capacities remain absent", !Object.hasOwn(flat.models[1], "context_window_sizes"));
        await client.close();
    }

    // ── 7. switch_model preserves structured ambiguity ────────────────
    {
        const calls = [];
        const ctx = makeCtx(calls, { webMode: true });
        ctx.mgmt.setSessionModel = async () => {
            throw Object.assign(new Error('Model "sonnet5" is ambiguous.'), {
                code: "MODEL_AMBIGUOUS",
                candidates: ["team:sonnet5", "mine:sonnet5"],
            });
        };
        const client = await connect(ctx);
        const res = await client.callTool({
            name: "switch_model",
            arguments: { session_id: "s", model: "sonnet5" },
        });
        const body = parse(res);
        record("switch_model ambiguity → structured candidates",
            res.isError === true
            && body.code === "MODEL_AMBIGUOUS"
            && body.candidates?.join(",") === "team:sonnet5,mine:sonnet5");
        await client.close();
    }

    // ── 8. direct switch_model uses management validation ─────────────
    {
        const calls = [];
        const client = await connect(makeCtx(calls));
        const switched = await client.callTool({
            name: "switch_model",
            arguments: { session_id: "s", model: "team:sonnet5" },
        });
        record("direct switch_model → setSessionModel",
            !switched.isError
            && calls.some(([name, sessionId, model]) => name === "setSessionModel"
                && sessionId === "s" && model === "team:sonnet5"));

        const raw = await client.callTool({
            name: "send_command",
            arguments: { session_id: "s", command: "set_model", args: { model: "other:sonnet5" } },
        });
        record("direct send_command set_model → refused", raw.isError === true
            && String(parse(raw).error).includes("Use switch_model"));
        await client.close();
    }

    // ── 9. Task 4: list_sessions projects session_kind (unpaged + paged) & initialize instructions ─
    {
        const calls = [];
        const ctx = makeCtx(calls);
        ctx.mgmt.listSessions = async () => [
            { sessionId: "s-agent", identityMode: "default", title: "Agent", status: "idle", isSystem: false, createdAt: 1 },
            { sessionId: "s-wf", identityMode: "default", sessionKind: "workflow", title: "Workflow: ping", status: "completed", isSystem: false, parentSessionId: "s-agent", createdAt: 2 },
        ];
        ctx.mgmt.listSessionsPage = async () => ({
            sessions: [
                { sessionId: "s-wf", identityMode: "default", sessionKind: "workflow", title: "Workflow: ping", status: "completed", isSystem: false, createdAt: 2 },
                { sessionId: "s-agent", identityMode: "default", sessionKind: "agent", title: "Agent", status: "idle", isSystem: false, createdAt: 1 },
            ],
            hasMore: false,
            nextCursor: null,
        });
        const client = await connect(ctx);
        const unpaged = parse(await client.callTool({ name: "list_sessions", arguments: {} }));
        record("list_sessions (unpaged) → session_kind projected",
            unpaged.sessions?.[0]?.session_kind === "agent" && unpaged.sessions?.[1]?.session_kind === "workflow");

        const paged = parse(await client.callTool({ name: "list_sessions", arguments: { limit: 10 } }));
        record("list_sessions (paged) → session_kind projected",
            paged.sessions?.[0]?.session_kind === "workflow" && paged.sessions?.[1]?.session_kind === "agent");

        const instructions = client.getInstructions() ?? "";
        record("server instructions mention read_workflow_skill and workflow_definition",
            instructions.includes("read_workflow_skill")
            && instructions.includes("workflow_definition")
            && instructions.includes("list_creatable_workflows")
            && instructions.includes("create_session_for_workflow")
            && instructions.includes("workflow_definition start creates a Workflow session as a child of owner_session_id")
            && instructions.includes("send_workflow_input")
            && instructions.includes("send_and_wait"));

        // get_agent_tree accepts session_id and keeps root_session_id as an alias
        const treeBySessionId = await client.callTool({ name: "get_agent_tree", arguments: { session_id: "s-agent" } });
        const treeBySessionBody = parse(treeBySessionId);
        record("get_agent_tree accepts session_id",
            !treeBySessionId.isError && treeBySessionBody?.root_session_id === "s-agent" && treeBySessionBody?.total_nodes === 2);

        const treeByRootAlias = await client.callTool({ name: "get_agent_tree", arguments: { root_session_id: "s-agent" } });
        const treeByRootBody = parse(treeByRootAlias);
        record("get_agent_tree keeps root_session_id alias",
            !treeByRootAlias.isError && treeByRootBody?.root_session_id === "s-agent" && treeByRootBody?.total_nodes === 2);

        const treeMismatch = await client.callTool({ name: "get_agent_tree", arguments: { session_id: "s-agent", root_session_id: "s-wf" } });
        record("get_agent_tree rejects mismatched session_id and root_session_id", treeMismatch.isError === true);

        const treeMissing = await client.callTool({ name: "get_agent_tree", arguments: {} });
        record("get_agent_tree rejects missing session_id and root_session_id", treeMissing.isError === true);

        await client.close();
    }

    // ── 10. update_workflow typed discriminated union schema ────────────
    {
        const calls = [];
        const ctx = makeCtx(calls, { workflowCommands: true });
        ctx.mgmt.updateWorkflow = async (...args) => { calls.push(["updateWorkflow", ...args]); return { ok: true, status: "running" }; };
        const client = await connect(ctx);
        const { tools } = await client.listTools();
        const updTool = tools.find((t) => t.name === "update_workflow");
        const variants = updTool?.inputSchema?.properties?.command?.oneOf;
        const ops = Array.isArray(variants) ? variants.map((v) => v?.properties?.operation?.const) : [];
        record("update_workflow command schema is typed oneOf per operation",
            JSON.stringify(ops) === JSON.stringify(["pause", "resume", "cancel", "stop", "set_vars", "approval_respond", "readmit"]),
            JSON.stringify(ops));

        const svOk = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "set_vars", operation_id: "sv-1", expected_kv_revision: 2, set: { flag: "go" } } },
        });
        record("update_workflow accepts typed set_vars",
            !svOk.isError && calls.some(([n, sid, cmd]) => n === "updateWorkflow" && sid === UUID && cmd.operation === "set_vars" && cmd.expected_kv_revision === 2));

        const stopOk = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "stop", operation_id: "st-1", grace_seconds: 30 } },
        });
        record("update_workflow accepts typed stop with grace_seconds",
            !stopOk.isError && calls.some(([n, sid, cmd]) => n === "updateWorkflow" && sid === UUID && cmd.operation === "stop" && cmd.grace_seconds === 30));

        const appOk = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "approval_respond", operation_id: "ans-1", run_id: "run-1", approval_id: "a1",
                context_sha256: "a".repeat(64), decision: "approved" } },
        });
        record("update_workflow forwards approval_respond as a person's command",
            !appOk.isError && calls.some(([n, sid, cmd]) => n === "updateWorkflow" && sid === UUID && cmd.operation === "approval_respond"
                && cmd.approval_id === "a1" && cmd.decision === "approved"));

        // M4: reason null, as the shared parser takes it, and a malformed answer reaches the shared parser's domain code.
        const appNullReason = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "approval_respond", operation_id: "ans-2", run_id: "run-1", approval_id: "a1",
                context_sha256: "a".repeat(64), decision: "approved", reason: null } },
        });
        record("update_workflow forwards approval_respond with reason null",
            !appNullReason.isError && calls.some(([n, , cmd]) => n === "updateWorkflow" && cmd.operation_id === "ans-2" && cmd.reason === null));
        const updateWorkflow = ctx.mgmt.updateWorkflow;
        ctx.mgmt.updateWorkflow = async (...args) => {
            calls.push(["updateWorkflow", ...args]);
            throw Object.assign(new Error("An approval answer needs its exact approval_id, context_sha256, decision and operation_id; rejection needs a reason."),
                { code: "WORKFLOW_COMMAND_INVALID", status: 400 });
        };
        const appBad = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "approval_respond", approval_id: "a1", decision: "approve" } },
        });
        record("update_workflow answers a malformed approval_respond with WORKFLOW_COMMAND_INVALID",
            appBad.isError === true && JSON.parse(appBad.content[0].text).code === "WORKFLOW_COMMAND_INVALID"
                && calls.some(([n, , cmd]) => n === "updateWorkflow" && cmd.operation === "approval_respond" && cmd.decision === "approve"),
            appBad.content?.[0]?.text);
        ctx.mgmt.updateWorkflow = updateWorkflow;

        const recRejected = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "recover", operation_id: "r-1" } },
        });
        record("update_workflow rejects recover at schema level", recRejected.isError === true);

        const svMissingRev = await client.callTool({
            name: "update_workflow",
            arguments: { session_id: UUID, command: { operation: "set_vars", operation_id: "sv-bad", set: { a: 1 } } },
        });
        record("update_workflow rejects set_vars without expected_kv_revision", svMissingRev.isError === true);

        await client.close();
    }

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
});
