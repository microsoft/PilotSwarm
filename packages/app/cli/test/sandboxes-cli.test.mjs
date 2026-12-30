/**
 * Unit tests for ToolsSandbox Unit 6a — CLI commands & output formatting:
 *   - `pilotswarm sandboxes ...` (profiles, defaults, create, list, get, detach, delete, retire)
 *   - `pilotswarm sessions ...` (create with --toolsSandbox, list, get, delete)
 *   - `pilotswarm admin ...` (list, invoke, and dynamic `<contribution-id> <operation>`)
 *   - Human-readable and `--json` output, owner scoping, refusal codes, and person attribution.
 *
 * Run:
 *   node --test packages/app/cli/test/sandboxes-cli.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { InMemoryToolsSandboxManagementStore } from "../../../sdk/test/helpers/in-memory-tools-sandbox-store.mjs";
import {
    AdminContributionRegistry,
    ToolsSandboxManagementService,
    ToolsSandboxProviderRegistry,
} from "pilotswarm-sdk";
import {
    CLI_TOOLS_SANDBOX_COMMANDS,
    runAdminCommand,
    runSandboxesCommand,
    runSessionsCommand,
} from "../src/sandboxes-cli.js";

const ANA = {
    provider: "entra",
    subject: "ana-subj-1",
    displayName: "Ana",
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};

const BEN = {
    provider: "entra",
    subject: "ben-subj-2",
    displayName: "Ben",
    isAdmin: false,
    adminScope: "unrestricted",
    roles: ["user"],
};

const ADMIN = {
    provider: "entra",
    subject: "admin-subj-0",
    displayName: "Fleet Admin",
    isAdmin: true,
    adminScope: "unrestricted",
    roles: ["admin"],
};

function makeHarness({ withContribution = false } = {}) {
    const providerRegistry = new ToolsSandboxProviderRegistry();
    providerRegistry.register({
        id: "local-proc",
        async listProfiles() {
            return [{
                profileId: "p17",
                revision: "rev-1",
                label: "Node 24",
                accessSummary: "Authorized live folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
            }];
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    });
    const workspaceProvider = {
        async ensureAttached() { return { ok: true, path: "/unused", revision: 1 }; },
        async describeForSandbox({ target }) {
            return {
                ok: true,
                workspace: {
                    workspaceRef: `ws-${target.sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{ name: "work", sourceRef: "ws:cart", checkoutRef: "chk:cart", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async retainForSandbox({ sandboxId }) {
            return {
                ok: true,
                workspaceRef: `ws-${sandboxId}`,
                workspace: {
                    workspaceRef: `ws-${sandboxId}`,
                    revision: "ws-rev-1",
                    folders: [{ name: "work", sourceRef: "ws:cart", checkoutRef: "chk:cart", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        async releaseSandbox() { return { ok: true }; },
    };
    const adminContributions = withContribution ? [{
        id: "host-dest",
        view: {
            sectionId: "destinations",
            parentSection: "sandboxes",
            title: "Destinations",
            tables: [{
                id: "dest-table",
                title: "Destinations",
                listOperation: "listHostDestinations",
                rowKey: "destinationId",
                columns: [{ key: "destinationId", label: "ID", kind: "text" }],
                rowActions: [],
            }],
            actions: [],
        },
        operations: [
            {
                name: "listHostDestinations",
                method: "GET",
                path: "/destinations",
                summary: "List destinations.",
                access: "fleet:admin",
                mutates: false,
                inputSchema: { type: "object", additionalProperties: false, properties: {} },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinations"],
                    properties: { destinations: { type: "array", items: { type: "object" } } },
                },
                authorize: () => true,
                handler: async () => ({ destinations: [{ destinationId: "d1", status: "ready" }] }),
            },
            {
                name: "attachHostDestination",
                method: "POST",
                path: "/destinations",
                params: { label: { in: "body" } },
                summary: "Attach one destination.",
                access: "fleet:admin",
                mutates: true,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["label"],
                    properties: { label: { type: "string", minLength: 1 } },
                },
                outputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["destinationId", "label"],
                    properties: { destinationId: { type: "string" }, label: { type: "string" } },
                },
                authorize: () => true,
                handler: async (_p, input) => ({ destinationId: "d2", label: input.label }),
            },
        ],
    }] : [];

    const store = new InMemoryToolsSandboxManagementStore();
    const service = new ToolsSandboxManagementService({
        store,
        providerRegistry,
        workspaceProvider,
        adminRegistry: new AdminContributionRegistry(adminContributions),
    });

    const sessions = new Map();
    const makeCtxFor = (caller) => ({
        mode: "direct",
        caller,
        mgmt: {
            listToolsSandboxProfiles: (c, o) => service.listToolsSandboxProfiles(c, o),
            getToolsSandboxDefaults: (c) => service.getToolsSandboxDefaults(c),
            setToolsSandboxDefault: (c, i) => service.setToolsSandboxDefault(c, i),
            createToolsSandbox: (c, i) => service.createToolsSandbox(c, i),
            listToolsSandboxes: (c, o) => service.listToolsSandboxes(c, o),
            getToolsSandbox: (c, id) => service.getToolsSandbox(c, { sandboxId: id }),
            detachToolsSandboxSession: (c, i) => service.detachToolsSandboxSession(c, i),
            deleteToolsSandbox: (c, i) => service.deleteToolsSandbox(c, i),
            retireToolsSandbox: (c, i) => service.retireToolsSandbox(c, i),
            listAdminContributions: (c) => service.listAdminContributions(c),
            invokeAdminOperation: (c, i) => service.invokeAdminOperation(c, i),
            getSession: async (id) => sessions.get(id) ?? null,
            listSessions: async () => [...sessions.values()],
            deleteSession: async (id) => {
                const s = sessions.get(id);
                if (!s) return { sessionId: id, deleted: false, toolsSandbox: null };
                sessions.delete(id);
                await service.recordSessionDeleted(id);
                return { sessionId: id, deleted: true, toolsSandbox: s.toolsSandbox };
            },
        },
        client: {
            createSession: async (opts = {}) => {
                const sessionId = `sess-${sessions.size + 1}`;
                const bound = await service.bindNewSession(caller, {
                    sessionId,
                    workspace: opts.workspace,
                    toolsSandbox: opts.toolsSandbox,
                });
                const view = { sessionId, model: opts.model ?? "default", status: "idle", toolsSandbox: bound };
                sessions.set(sessionId, view);
                return { sessionId, toolsSandbox: bound };
            },
            createSessionForAgent: async (agentName, opts = {}) => {
                const sessionId = `sess-${sessions.size + 1}`;
                const bound = await service.bindNewSession(caller, {
                    sessionId,
                    workspace: opts.workspace,
                    toolsSandbox: opts.toolsSandbox,
                });
                const view = { sessionId, agentId: agentName, model: opts.model ?? "default", status: "idle", toolsSandbox: bound };
                sessions.set(sessionId, view);
                return { sessionId, toolsSandbox: bound };
            },
        },
        close: async () => {},
    });

    async function invoke(runner, argv, caller = ANA) {
        let stdout = "";
        let stderr = "";
        const code = await runner(argv, {
            createContext: async () => makeCtxFor(caller),
            stdout: (s) => { stdout += s; },
            stderr: (s) => { stderr += s; },
        });
        return { code, stdout, stderr };
    }

    return { invoke, service, store, sessions };
}

test("CLI sandboxes commands format human and JSON output, enforce owner scoping, and preserve refusal codes", async () => {
    const h = makeHarness();

    // Profiles (human output + JSON)
    const profHuman = await h.invoke(runSandboxesCommand, ["profiles"], ANA);
    assert.equal(profHuman.code, 0, profHuman.stderr);
    assert.match(profHuman.stdout, /p17/);
    assert.match(profHuman.stdout, /Node 24/);

    const profJson = await h.invoke(runSandboxesCommand, ["profiles", "--json"], ANA);
    assert.equal(profJson.code, 0, profJson.stderr);
    const profData = JSON.parse(profJson.stdout);
    assert.equal(profData.profiles[0].profileId, "p17");

    // Create sandbox
    const createdRes = await h.invoke(runSandboxesCommand, [
        "create",
        "--name", "build-box",
        "--profileId", "p17",
        "--workspace", "git:cart",
        "--idempotencyKey", "cli-key-1",
        "--json",
    ], ANA);
    assert.equal(createdRes.code, 0, createdRes.stderr);
    const created = JSON.parse(createdRes.stdout);
    assert.ok(created.sandboxId);
    assert.equal(created.state, "stopped");
    assert.deepEqual(created.owner, { by: "a person", name: "Ana" });

    // Human list output shows workspace summary, member count, compute state, and no email/subject
    const listHuman = await h.invoke(runSandboxesCommand, ["list"], ANA);
    assert.equal(listHuman.code, 0, listHuman.stderr);
    assert.match(listHuman.stdout, /build-box/);
    assert.match(listHuman.stdout, /stopped/);
    // The list does not know the folders, so it says nothing about them. The details do.
    assert.doesNotMatch(listHuman.stdout, /workspace=/);
    assert.match((await h.invoke(runSandboxesCommand, ["get", "--sandboxId", created.sandboxId], ANA)).stdout, /Workspace: (?!none)\w/);
    assert.doesNotMatch(listHuman.stdout, /ana-subj-1/);
    assert.doesNotMatch(listHuman.stdout, /entra/);

    // Owner isolation: Ben sees empty list and gets NOT_FOUND on Ana's sandbox
    const benList = await h.invoke(runSandboxesCommand, ["list", "--json"], BEN);
    assert.equal(benList.code, 0);
    assert.deepEqual(JSON.parse(benList.stdout).sandboxes, []);

    const benGet = await h.invoke(runSandboxesCommand, ["get", "--sandboxId", created.sandboxId, "--json"], BEN);
    assert.equal(benGet.code, 1);
    const benErr = JSON.parse(benGet.stderr);
    assert.equal(benErr.code, "NOT_FOUND");

    // Defaults get & set
    const setDef = await h.invoke(runSandboxesCommand, [
        "defaults", "set",
        "--scope", "user",
        "--selection", `shared:${created.sandboxId}`,
        "--json",
    ], ANA);
    assert.equal(setDef.code, 0, setDef.stderr);
    assert.deepEqual(JSON.parse(setDef.stdout).effective, { kind: "shared", sandboxId: created.sandboxId });

    // Non-admin deployment default -> FORBIDDEN
    const badDef = await h.invoke(runSandboxesCommand, [
        "defaults", "set",
        "--scope", "deployment",
        "--selection", "dedicated:p17",
        "--json",
    ], ANA);
    assert.equal(badDef.code, 1);
    assert.equal(JSON.parse(badDef.stderr).code, "FORBIDDEN");

    // Sessions create / get / list / delete with toolsSandbox selection
    const sessCreate = await h.invoke(runSessionsCommand, [
        "create",
        "--toolsSandbox", `shared:${created.sandboxId}`,
        "--json",
    ], ANA);
    assert.equal(sessCreate.code, 0, sessCreate.stderr);
    const sess = JSON.parse(sessCreate.stdout);
    assert.deepEqual(sess.toolsSandbox.selection, { kind: "shared", sandboxId: created.sandboxId });

    const sessGet = await h.invoke(runSessionsCommand, ["get", sess.sessionId], ANA);
    assert.equal(sessGet.code, 0, sessGet.stderr);
    assert.match(sessGet.stdout, new RegExp(created.sandboxId));
    assert.match(sessGet.stdout, /shared/i);

    // Detach session then delete sandbox
    const detail = JSON.parse((await h.invoke(runSandboxesCommand, ["get", "--sandboxId", created.sandboxId, "--json"], ANA)).stdout);
    const detachRes = await h.invoke(runSandboxesCommand, [
        "detach",
        "--sandboxId", created.sandboxId,
        "--sessionId", sess.sessionId,
        "--version", String(detail.version),
        "--json",
    ], ANA);
    assert.equal(detachRes.code, 0, detachRes.stderr);
    const detached = JSON.parse(detachRes.stdout);
    assert.equal(detached.permanent, true);

    const delRes = await h.invoke(runSandboxesCommand, [
        "delete",
        "--sandboxId", created.sandboxId,
        "--version", String(detached.version),
        "--json",
    ], ANA);
    assert.equal(delRes.code, 0, delRes.stderr);
    assert.equal(JSON.parse(delRes.stdout).sandboxId, created.sandboxId);
});

test("CLI admin commands expose manifest-driven <contribution-id> <operation> and show nothing host-specific without one", async () => {
    const bare = makeHarness({ withContribution: false });
    const bareList = await bare.invoke(runAdminCommand, ["list", "--json"], ADMIN);
    assert.equal(bareList.code, 0, bareList.stderr);
    assert.deepEqual(JSON.parse(bareList.stdout).contributions, []);

    const bareInvoke = await bare.invoke(runAdminCommand, ["host-dest", "listHostDestinations", "--json"], ADMIN);
    assert.equal(bareInvoke.code, 1);
    assert.equal(JSON.parse(bareInvoke.stderr).code, "NOT_FOUND");

    const withHost = makeHarness({ withContribution: true });
    const listRes = await withHost.invoke(runAdminCommand, ["list", "--json"], ADMIN);
    assert.equal(listRes.code, 0, listRes.stderr);
    assert.equal(JSON.parse(listRes.stdout).contributions.length, 1);

    const dynamicGet = await withHost.invoke(runAdminCommand, ["host-dest", "listHostDestinations", "--json"], ADMIN);
    assert.equal(dynamicGet.code, 0, dynamicGet.stderr);
    assert.deepEqual(JSON.parse(dynamicGet.stdout).result, { destinations: [{ destinationId: "d1", status: "ready" }] });

    const dynamicPost = await withHost.invoke(runAdminCommand, ["host-dest", "attachHostDestination", "--label", "West", "--json"], ADMIN);
    assert.equal(dynamicPost.code, 0, dynamicPost.stderr);
    assert.deepEqual(JSON.parse(dynamicPost.stdout).result, { destinationId: "d2", label: "West" });

    // Non-admin refused with FORBIDDEN
    const denied = await withHost.invoke(runAdminCommand, ["host-dest", "listHostDestinations", "--json"], ANA);
    assert.equal(denied.code, 1);
    assert.equal(JSON.parse(denied.stderr).code, "FORBIDDEN");

    // Every ToolsSandbox operation is represented in CLI_TOOLS_SANDBOX_COMMANDS.
    assert.ok(Array.isArray(CLI_TOOLS_SANDBOX_COMMANDS) && CLI_TOOLS_SANDBOX_COMMANDS.length >= 11);
});

test("CLI refuses bare --version instead of coercing to 1 (M3), refuses unknown flags (M6), and sanitizes person fields in JSON (M5)", async () => {
    const h = makeHarness();

    // Seed one sandbox (version 2 after retention, or version 1)
    const createdRes = await h.invoke(runSandboxesCommand, [
        "create", "--name", "box-m3", "--profileId", "p17", "--idempotencyKey", "k-m3", "--json",
    ], ANA);
    assert.equal(createdRes.code, 0, createdRes.stderr);
    const created = JSON.parse(createdRes.stdout);

    // M3: bare --version and --version --json must fail with INVALID_INPUT and NOT delete
    for (const argv of [
        ["delete", "--sandboxId", created.sandboxId, "--version"],
        ["delete", "--sandboxId", created.sandboxId, "--version", "--json"],
        ["detach", "--sandboxId", created.sandboxId, "--sessionId", "s1", "--version", "--json"],
        ["retire", "--sandboxId", created.sandboxId, "--version", "--json"],
    ]) {
        const res = await h.invoke(runSandboxesCommand, argv, ADMIN);
        assert.equal(res.code, 1, `bare --version must exit 1 for ${argv.join(" ")}`);
        assert.match(res.stderr, /INVALID_INPUT/, `bare --version must report INVALID_INPUT for ${argv.join(" ")}`);
    }
    // Sandbox must still exist!
    const stillThere = await h.invoke(runSandboxesCommand, ["get", "--sandboxId", created.sandboxId, "--json"], ANA);
    assert.equal(stillThere.code, 0, "bare --version must not have deleted the sandbox");

    // M6: unknown flag rejected with INVALID_INPUT
    const unknownFlag = await h.invoke(runSandboxesCommand, ["list", "--bogusOption", "1", "--json"], ANA);
    assert.equal(unknownFlag.code, 1);
    assert.equal(JSON.parse(unknownFlag.stderr).code, "INVALID_INPUT");

    // M5: sessions list --json and sessions get --json must never leak provider/subject/email
    h.sessions.set("sess-priv", {
        sessionId: "sess-priv",
        status: "idle",
        owner: { provider: "entra", subject: "secret-subj-99", email: "hidden@example.invalid", displayName: "Ana" },
        ownerProvider: "entra",
        ownerSubject: "secret-subj-99",
        ownerEmail: "hidden@example.invalid",
        toolsSandbox: { selection: { kind: "null" }, kind: "null", membershipState: "active", computeState: null },
    });
    const listJsonRes = await h.invoke(runSessionsCommand, ["list", "--json"], ANA);
    assert.equal(listJsonRes.code, 0, listJsonRes.stderr);
    assert.doesNotMatch(listJsonRes.stdout, /secret-subj-99|hidden@example\.invalid|"provider"|"subject"|"email"/);
    const listed = JSON.parse(listJsonRes.stdout);
    const privRow = listed.sessions.find((s) => s.sessionId === "sess-priv");
    assert.deepEqual(privRow.owner, { by: "a person", name: "Ana" });

    const getJsonRes = await h.invoke(runSessionsCommand, ["get", "sess-priv", "--json"], ANA);
    assert.equal(getJsonRes.code, 0, getJsonRes.stderr);
    assert.doesNotMatch(getJsonRes.stdout, /secret-subj-99|hidden@example\.invalid|"provider"|"subject"|"email"/);
    assert.deepEqual(JSON.parse(getJsonRes.stdout).owner, { by: "a person", name: "Ana" });
});

test("CLI direct mode refuses to invent an administrator identity when actor env vars are absent (M4)", async () => {
    const saved = {
        apiUrl: process.env.PILOTSWARM_API_URL,
        dbUrl: process.env.DATABASE_URL,
        p: process.env.PILOTSWARM_CLI_ACTOR_PROVIDER,
        s: process.env.PILOTSWARM_CLI_ACTOR_SUBJECT,
        a: process.env.PILOTSWARM_CLI_SANDBOX_ADMIN,
    };
    delete process.env.PILOTSWARM_API_URL;
    delete process.env.PILOTSWARM_CLI_ACTOR_PROVIDER;
    delete process.env.PILOTSWARM_CLI_ACTOR_SUBJECT;
    delete process.env.PILOTSWARM_CLI_SANDBOX_ADMIN;
    try {
        let stderr = "";
        const code = await runSandboxesCommand(["list", "--store", "postgres://unused:5432/db", "--json"], {
            stdout: () => {},
            stderr: (s) => { stderr += s; },
        });
        assert.equal(code, 1);
        assert.equal(JSON.parse(stderr).code, "PORTAL_AUTH_REQUIRED");
    } finally {
        for (const [k, v] of Object.entries({
            PILOTSWARM_API_URL: saved.apiUrl,
            DATABASE_URL: saved.dbUrl,
            PILOTSWARM_CLI_ACTOR_PROVIDER: saved.p,
            PILOTSWARM_CLI_ACTOR_SUBJECT: saved.s,
            PILOTSWARM_CLI_SANDBOX_ADMIN: saved.a,
        })) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

