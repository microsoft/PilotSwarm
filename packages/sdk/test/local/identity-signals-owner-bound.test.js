/**
 * Durable signals and webhooks (main 770919024) never reach an owner-bound (Run-as-me) session, its owner included:
 * raiseSignal, createSignalEndpoint and webhook bindings (raise_signal, enqueue_prompt) that target one are refused with
 * IDENTITY_SESSION_DENIED (403), and nothing is created, queued or woken. A delivery through an endpoint or binding that
 * names such a session (one that existed before this rule) is rejected at routing, before the routed receipt, without a
 * signal or prompt. Default sessions answer as before, in the same store and the same deployment.
 *
 * Paths: the portal (PortalRuntime.call, ownership enforced), the SDK management client, the SDK client, the webhook
 * store, and the webhook runtime's routing. Real catalog and webhook store on a disposable PostgreSQL; no worker runs.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import { join } from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import { PortalRuntime } from "../../../app/web/runtime.js";
import { PilotSwarmClient } from "../../dist/index.js";
import { WebhookRuntime } from "../../dist/webhook-runtime.js";
import * as registry from "../../dist/identity-registry.js";
import { rootBinding } from "../helpers/identity-root.mjs";

const TIMEOUT = 180_000;
const persona = (id) => ({ provider: "dev", subject: id, email: `${id}@dev.local`, displayName: id });
const ALICE = persona("alice"), ADMIN_P = persona("admin");
const auth = (principal, role) => ({ principal, authorization: { role, allowed: true } });
const ALICE_VIEWER = { principal: { provider: "dev", subject: "alice" }, isAdmin: false };
const ADMIN_VIEWER = { principal: { provider: "dev", subject: "admin" }, isAdmin: true };
const DENIED = { code: "IDENTITY_SESSION_DENIED", status: 403 };
const sign = (raw, secret) => `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`;

describe("signals and webhooks never target an owner-bound session", () => {
    let env, runtime, mgmt, catalog, webhooks, pool, client;
    const saved = {};
    const setEnv = (key, value) => { saved[key] = process.env[key]; if (value == null) delete process.env[key]; else process.env[key] = value; };

    /** What a refused call must leave unchanged on the owner-bound target. */
    async function footprint(sessionId) {
        const q = async (sql) => Number((await pool.query(sql, [sessionId])).rows[0].n);
        const s = `"${env.cmsSchema}"`;
        let status = null;
        try { status = (await mgmt._duroxideClient.getStatus(`session-${sessionId}`))?.status ?? null; } catch { status = "error"; }
        return {
            endpoints: await q(`SELECT count(*)::int AS n FROM ${s}.signal_endpoints WHERE session_id = $1`),
            bindings: await q(`SELECT count(*)::int AS n FROM ${s}.webhook_bindings WHERE action_config->>'targetSessionId' = $1`),
            routed: await q(`SELECT count(*)::int AS n FROM ${s}.webhook_receipts WHERE session_id = $1`),
            events: (await catalog.getSessionEvents(sessionId, 0, 500)).length,
            orchestration: status,
        };
    }

    beforeAll(async () => {
        env = createTestEnv("sig_owner_bound");
        await env.ready();
        for (const [key, value] of Object.entries({
            PILOTSWARM_CMS_SCHEMA: env.cmsSchema, PILOTSWARM_DUROXIDE_SCHEMA: env.duroxideSchema,
            PILOTSWARM_FACTS_SCHEMA: env.factsSchema, HORIZON_FACTS_SCHEMA: env.factsSchema,
            ARTIFACT_DIR: join(env.baseDir, "artifacts"), AZURE_STORAGE_CONNECTION_STRING: null, AZURE_STORAGE_ACCOUNT_URL: null,
            PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true", PORTAL_AUTH_DEV_USERS: "admin:admin,alice:user",
            AUTHZ_ADMIN_SCOPE: "cluster", AUTHZ_ENFORCE_OWNERSHIP: "true", PORTAL_AUTH_ALLOW_UNAUTHENTICATED: "false",
        })) setEnv(key, value);
        for (const key of Object.keys(process.env).filter((k) => k.startsWith("PORTAL_AUTH_ENTRA_"))) setEnv(key, null);

        registry.resetIdentityRegistryForTests();
        registry.registerIdentity({ id: "default", label: "Default", provider: registry.ambientProvider(), default: true, policy: { sharing: "allowed" } });
        registry.registerIdentity({ id: "sig-me", label: "Signals owner", provider: registry.ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
        registry.declareNoInteractionPolicy();
        registry.sealIdentityRegistry({ env: {} });

        runtime = new PortalRuntime({ store: env.store, mode: "remote" });
        runtime.authz = { adminScope: "cluster", enforce: true, defaultVisibility: "private", systemVisibility: "admin" };
        await runtime.transport.mgmt.start();
        runtime.started = true;
        mgmt = runtime.transport.mgmt;
        catalog = mgmt._catalog;
        webhooks = catalog.webhooks;
        pool = catalog.pool;

        await catalog.createSession("i-root", { model: "test:model", owner: ALICE, identityMode: "user", ...rootBinding("sig-me"),
            identityAdmission: registry.admitIdentityRoot("i-root", "sig-me") });
        await catalog.createSession("i-child", { model: "test:model", owner: ALICE, parentSessionId: "i-root" });
        await catalog.createSession("d-root", { model: "test:model", owner: ALICE, ...rootBinding() });

        client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema });
        await client.start();
    }, TIMEOUT);

    afterAll(async () => {
        await client?.stop?.().catch(() => {});
        await mgmt?.stop?.().catch(() => {});
        registry.resetIdentityRegistryForTests();
        for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        await env?.cleanup?.();
    });

    it("the rule: owner-bound and unknown identities are refused, the default identity is not", async () => {
        const { signalTargetRefusal } = await import("../../dist/identity-sessions.js");
        expect(typeof signalTargetRefusal).toBe("function");
        expect(signalTargetRefusal({ mode: "user", provider: "dev", subject: "alice", rootSessionId: "x", incarnation: null, identity: "sig-me", binding: "owner-token-broker" }, "x", "Raise signal"))
            .toMatchObject(DENIED);
        expect(signalTargetRefusal(null, "x", "Raise signal")).toMatchObject(DENIED);
        expect(signalTargetRefusal({ mode: "managed", provider: null, subject: null, rootSessionId: "x", incarnation: null, identity: "default", binding: "ambient" }, "x", "Raise signal")).toBeNull();
    });

    it("portal: the owner and an admin are refused on the owner-bound root and its child; nothing is created, queued or woken", { timeout: TIMEOUT }, async () => {
        const connector = await mgmt.createWebhookConnector({ provider: "github", name: "Portal GH", authConfig: { secretRef: "GH_P" },
            allowedEvents: ["workflow_run"], allowUserBindings: true });
        for (const target of ["i-root", "i-child"]) {
            const before = await footprint(target);
            // The owner reaches the session and meets this rule. An admin is refused too: by this rule, or earlier, because an
            // identity session is not visible to anyone but its owner, or because a webhook binding needs write access to its target
            // (those existing answers are kept).
            for (const [who, codes] of [[auth(ALICE, "user"), [DENIED.code]], [auth(ADMIN_P, "admin"), [DENIED.code, "SESSION_NOT_FOUND", "NOT_FOUND", "FORBIDDEN"]]]) {
                const refused = async (op, params) => {
                    const error = await runtime.call(op, params, who).then(() => null, (e) => e);
                    expect(error, `${op} on ${target} as ${who.principal.subject}`).not.toBeNull();
                    expect(codes, `${op} on ${target} as ${who.principal.subject}: ${error.code} ${error.message}`).toContain(error.code);
                };
                await refused("raiseSignal", { sessionId: target, name: "go", wake: true });
                await refused("createSignalEndpoint", { sessionId: target, signalName: "go", wake: true });
                for (const actionKind of ["raise_signal", "enqueue_prompt"]) {
                    await refused("createWebhookBinding", { connectorId: connector.connectorId, name: `to ${target}`, eventTypes: ["workflow_run"],
                        actionKind, actionConfig: { targetSessionId: target, signalName: "go", promptTemplate: "x" } });
                }
            }
            expect(await footprint(target)).toEqual(before);
        }
    });

    it("portal: a default session of the same owner keeps every signal and webhook operation", { timeout: TIMEOUT }, async () => {
        const who = auth(ALICE, "user");
        const minted = await runtime.call("createSignalEndpoint", { sessionId: "d-root", signalName: "go" }, who);
        expect(minted.token).toMatch(/^pswh_/);
        const raised = await runtime.call("raiseSignal", { sessionId: "d-root", name: "go" }, who);
        expect(raised.sessionId).toBe("d-root");
        const connector = await mgmt.createWebhookConnector({ provider: "github", name: "Portal GH default", authConfig: { secretRef: "GH_D" },
            allowedEvents: ["workflow_run"], allowUserBindings: true });
        const binding = await runtime.call("createWebhookBinding", { connectorId: connector.connectorId, name: "to d-root", eventTypes: ["workflow_run"],
            actionKind: "raise_signal", actionConfig: { targetSessionId: "d-root", signalName: "go" } }, who);
        expect(binding.actionConfig.targetSessionId).toBe("d-root");
    });

    it("SDK: the management client, the client and the webhook store refuse the owner-bound session with 403", { timeout: TIMEOUT }, async () => {
        const before = await footprint("i-root");
        await expect(mgmt.raiseSignal("i-root", "go", { wake: true })).rejects.toMatchObject(DENIED);
        await expect(client._raiseSignal("i-root", "go", { wake: true })).rejects.toMatchObject(DENIED);
        await expect(mgmt.createSignalEndpoint("i-root", "go")).rejects.toMatchObject(DENIED);
        await expect(webhooks.createSignalEndpoint(ALICE_VIEWER, { sessionId: "i-root", signalName: "go" })).rejects.toMatchObject(DENIED);
        const connector = await webhooks.createConnector(ADMIN_VIEWER, { provider: "github", name: "SDK GH", authConfig: { secretRef: "GH_S" },
            allowedEvents: ["workflow_run"], allowUserBindings: true });
        for (const viewer of [ALICE_VIEWER, ADMIN_VIEWER]) {
            for (const actionKind of ["raise_signal", "enqueue_prompt"]) {
                await expect(webhooks.createBinding(viewer, { connectorId: connector.connectorId, name: "to i-root", eventTypes: ["workflow_run"],
                    actionKind, actionConfig: { targetSessionId: "i-root", signalName: "go", promptTemplate: "x" } })).rejects.toMatchObject(DENIED);
            }
        }
        // Retargeting a default session's binding to the owner-bound session is refused and leaves it as it was.
        const ok = await webhooks.createBinding(ALICE_VIEWER, { connectorId: connector.connectorId, name: "to d-root", eventTypes: ["workflow_run"],
            actionKind: "raise_signal", actionConfig: { targetSessionId: "d-root", signalName: "go" } });
        await expect(webhooks.updateBinding(ALICE_VIEWER, ok.bindingId, { actionConfig: { targetSessionId: "i-root", signalName: "go" } }))
            .rejects.toMatchObject(DENIED);
        expect((await webhooks.getBindingById(ok.bindingId)).actionConfig.targetSessionId).toBe("d-root");
        expect(await footprint("i-root")).toEqual(before);
        // The default session is unchanged on the same paths.
        await expect(client._raiseSignal("d-root", "go")).resolves.toMatchObject({ sessionId: "d-root" });
        await expect(mgmt.createSignalEndpoint("d-root", "go")).resolves.toMatchObject({ sessionId: "d-root" });
    });

    it("routing: an endpoint or binding that names the owner-bound session is rejected before any signal or prompt", { timeout: TIMEOUT }, async () => {
        const raised = [], enqueued = [];
        const secrets = new Map([["GH_R", "gh-secret-r"]]);
        const wr = new WebhookRuntime(webhooks, {
            async authorizeTemplate() { return true; },
            async authorizeSessionWrite() { return true; },
            async createSessionFromTemplate() {},
            async raiseSignal(sid, name, opts) {
                raised.push(sid);
                return { sessionId: sid, name, signalId: opts.signalId, wake: Boolean(opts.wake), raisedAt: new Date().toISOString(), accepted: true };
            },
            async enqueuePrompt({ sessionId }) { enqueued.push(sessionId); },
        }, { enabled: true, allowLoopbackHttp: true, secretResolver: { resolve: (ref) => secrets.get(ref) ?? null } });
        const s = `"${env.cmsSchema}"`;

        // Endpoints and bindings as they could exist from before this rule: made for d-root, then pointed at i-root.
        const stale = await webhooks.createSignalEndpoint(ADMIN_VIEWER, { sessionId: "d-root", signalName: "go" });
        const fresh = await webhooks.createSignalEndpoint(ADMIN_VIEWER, { sessionId: "d-root", signalName: "go" });
        await pool.query(`UPDATE ${s}.signal_endpoints SET session_id = 'i-root' WHERE endpoint_id = $1`, [stale.endpointId]);
        const connector = await webhooks.createConnector(ADMIN_VIEWER, { provider: "github", name: "Route GH", authConfig: { secretRef: "GH_R" },
            allowedEvents: ["workflow_run"], allowUserBindings: true });
        const mk = (name, actionKind, extra = {}) => webhooks.createBinding(ALICE_VIEWER, { connectorId: connector.connectorId, name, eventTypes: ["workflow_run"],
            actionKind, actionConfig: { targetSessionId: "d-root", signalName: "go", promptTemplate: "x", ...extra } });
        const toDefault = await mk("default signal", "raise_signal");
        const staleSignal = await mk("stale signal", "raise_signal");
        const stalePrompt = await mk("stale prompt", "enqueue_prompt");
        for (const b of [staleSignal, stalePrompt]) {
            await pool.query(`UPDATE ${s}.webhook_bindings SET action_config = jsonb_set(action_config, '{targetSessionId}', '"i-root"') WHERE binding_id = $1`, [b.bindingId]);
        }
        const before = await footprint("i-root");

        const req = (path, headers, rawBody) => ({ method: "POST", path, headers, rawBody, socketRemoteAddress: "127.0.0.1", socketEncrypted: false });
        const body = Buffer.from("{}");
        const receipts = [];
        for (const ep of [stale, fresh]) {
            const accepted = await wr.acceptSignalEndpoint(ep.token, req(`/hooks/s/${ep.token}`, { "content-type": "application/json", "idempotency-key": ep.endpointId }, body));
            expect(accepted.status).toBe(202);
        }
        const gh = Buffer.from(JSON.stringify({ action: "completed", repository: { full_name: "acme/app", owner: { login: "acme" } },
            workflow_run: { id: 1, name: "ci", status: "completed", conclusion: "success" } }));
        const viaConnector = await wr.acceptConnector(connector.connectorId, req(`/hooks/c/${connector.connectorId}`, {
            "content-type": "application/json", "x-github-event": "workflow_run", "x-github-delivery": "d-1", "x-hub-signature-256": sign(gh, "gh-secret-r") }, gh));
        expect(viaConnector.status).toBe(202);
        receipts.push(...viaConnector.body.receiptIds);
        await wr.pumpOnce(20);

        expect(raised.sort()).toEqual(["d-root", "d-root"]);
        expect(enqueued).toEqual([]);
        const all = (await pool.query(`SELECT receipt_id, status, session_id, error_code FROM ${s}.webhook_receipts`)).rows;
        const rejected = all.filter((r) => r.error_code === "IDENTITY_SESSION_DENIED");
        expect(rejected).toHaveLength(3);
        for (const r of rejected) expect(r.status).toBe("rejected");
        const after = await footprint("i-root");
        expect({ ...after, routed: 0 }).toEqual({ ...before, routed: 0 });
        expect([toDefault.bindingId, staleSignal.bindingId, stalePrompt.bindingId]).toHaveLength(3);
    });
});
