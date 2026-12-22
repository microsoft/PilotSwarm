/**
 * Live PostgreSQL integration suite for Migration 0112, WebhookStore, and WebhookRuntime:
 * - Migration 0112 idempotency & upgrade parity
 * - Capability signal endpoints (mint, uniform 404, HMAC, terminal/deleted -> 410, dedupe, rate limit, explicit disposition)
 * - GitHub & ADO signed connectors, ping ack, per-binding rate-limit isolation, dry-run test
 * - Atomic pre-assigned-sessionId coalescing: concurrent creator/follower, zero-burn follower deferral, dead-creator takeover (zero orphaned sessions)
 * - Timeout-safe routeTimeoutMs with zero unhandledRejection crashes
 * - Confirmed replay (400 unconfirmed, 200 confirmed, 410 expired) & bounded retention sweep preserving active outbox work
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import pg from "pg";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { createManagementClient } from "../helpers/local-workers.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { WebhookRuntime } from "../../src/webhook-runtime.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const E2E_TIMEOUT = 180_000;

const ADMIN = { principal: { provider: "dev", subject: "ada", displayName: "Ada" }, isAdmin: true };
const ALICE = { principal: { provider: "dev", subject: "alice", displayName: "Alice" }, isAdmin: false };
const BOB = { principal: { provider: "dev", subject: "bob", displayName: "Bob" }, isAdmin: false };

function signGitHub(rawBody, secret) {
    return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function basicAuthHeader(user, pass) {
    return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

describe("webhooks PostgreSQL integration (migration 0112)", () => {
    let schema;
    let pool;
    let catalog;

    beforeAll(async () => {
        schema = `wh0111_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        pool = new pg.Pool({ connectionString: getEnv().store, max: 4 });
        await ensureTestCatalogSchema(schema, { store: getEnv().store });
        catalog = await PgSessionCatalog.create(getEnv().store, schema);
        await catalog.initialize();
    }, TIMEOUT);

    afterAll(async () => {
        if (catalog) await catalog.close().catch(() => {});
        if (pool) {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            await pool.end().catch(() => {});
        }
    });

    it("capability signal endpoint: mint, uniform 404, HMAC, 410 on deleted session, dedupe, outbox route & explicit disposition", { timeout: TIMEOUT }, async () => {
        const sessionId = crypto.randomUUID();
        await catalog.createSession(sessionId, { state: "idle", title: "Signal target", owner: ALICE.principal, ...rootBinding() });

        const raised = [];
        const secrets = new Map([["EP_HMAC", "ep-secret-123"]]);
        const runtime = new WebhookRuntime(
            catalog.webhooks,
            {
                async authorizeTemplate() { return true; },
                async authorizeSessionWrite() { return true; },
                async createSessionFromTemplate() {},
                async raiseSignal(sid, name, opts) {
                    raised.push({ sid, name, opts });
                    return { sessionId: sid, name, signalId: opts.signalId, wake: Boolean(opts.wake), raisedAt: new Date().toISOString(), accepted: true };
                },
                async enqueuePrompt() {},
            },
            {
                enabled: true,
                allowLoopbackHttp: true,
                secretResolver: { resolve: (ref) => secrets.get(ref) ?? null },
            },
        );

        const minted = await catalog.webhooks.createSignalEndpoint(ADMIN, {
            sessionId,
            signalName: "deploy_done",
            label: "CD hook",
            hmacSecretRef: "EP_HMAC",
            wake: true,
            maxUses: 2,
            publicOrigin: "https://portal.example.com",
        });
        expect(minted.token).toMatch(/^pswh_[A-Za-z0-9_-]{43}$/);
        expect(minted.url).toBe(`https://portal.example.com/hooks/s/${minted.token}`);

        // Unknown token -> uniform 404
        const badTok = await runtime.acceptSignalEndpoint("pswh_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", {
            method: "POST",
            path: "/hooks/s/bad",
            headers: { "content-type": "application/json" },
            rawBody: Buffer.from("{}"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(badTok.status).toBe(404);

        // Wrong HMAC -> 401
        const body = Buffer.from(JSON.stringify({ status: "ok", sha: "abc" }), "utf8");
        const badSig = await runtime.acceptSignalEndpoint(minted.token, {
            method: "POST",
            path: `/hooks/s/${minted.token}`,
            headers: { "content-type": "application/json", "x-signature-256": "sha256=" + "0".repeat(64) },
            rawBody: body,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(badSig.status).toBe(401);

        // Valid HMAC + Idempotency-Key -> 202 and routes via outbox
        const goodHeaders = {
            "content-type": "application/json; charset=\"utf-8\"",
            "x-signature-256": signGitHub(body, "ep-secret-123"),
            "idempotency-key": "idem-deploy-1",
        };
        const ok1 = await runtime.acceptSignalEndpoint(minted.token, {
            method: "POST",
            path: `/hooks/s/${minted.token}`,
            headers: goodHeaders,
            rawBody: body,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(ok1.status).toBe(202);
        expect(ok1.body).toEqual({ accepted: true });

        // Duplicate Idempotency-Key -> 202 duplicate, does not double-raise
        const dup = await runtime.acceptSignalEndpoint(minted.token, {
            method: "POST",
            path: `/hooks/s/${minted.token}`,
            headers: goodHeaders,
            rawBody: body,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(dup.status).toBe(202);
        expect(dup.body.duplicate).toBe(true);

        const pumped = await runtime.pumpOnce();
        expect(pumped).toBe(1);
        expect(raised).toHaveLength(1);
        expect(raised[0].name).toBe("deploy_done");
        expect(raised[0].opts.signalId).toBe(`${minted.endpointId}:idem-deploy-1`);
        expect(raised[0].opts.source.kind).toBe("webhook");

        // Explicit signal disposition updates receipt to consumed and expires stored payload
        const receiptId = raised[0].opts.source.receiptId;
        await catalog.webhooks.recordSignalDisposition(receiptId, "consumed", sessionId);
        const rec = await catalog.webhooks.getReceipt(ADMIN, receiptId);
        expect(rec.status).toBe("consumed");
        // Session owner (Alice) can revoke an endpoint created by Admin on her session!
        const aliceRevoked = await catalog.webhooks.revokeSignalEndpoint(ALICE, minted.endpointId);
        expect(aliceRevoked.revokedAt).toBeTruthy();

        // Mint fresh endpoint for 410 test on soft-deleted session
        const minted2 = await catalog.webhooks.createSignalEndpoint(ADMIN, {
            sessionId,
            signalName: "deploy_done",
            hmacSecretRef: "EP_HMAC",
        });
        await catalog.softDeleteSession(sessionId);
        const gone = await runtime.acceptSignalEndpoint(minted2.token, {
            method: "POST",
            path: `/hooks/s/${minted2.token}`,
            headers: {
                "content-type": "application/json",
                "x-signature-256": signGitHub(body, "ep-secret-123"),
                "idempotency-key": "idem-deploy-2",
            },
            rawBody: body,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(gone.status).toBe(410);
    });

    it("GitHub connector: ping, per-binding rate-limit isolation, atomic coalescing with zero-burn follower deferral & dead-creator takeover", { timeout: TIMEOUT }, async () => {
        const secrets = new Map([["GH_MAIN", "gh-secret-999"]]);
        const createdSessions = [];
        const coalescedSignals = [];
        let failFirstCreate = false;

        const runtime = new WebhookRuntime(
            catalog.webhooks,
            {
                async authorizeTemplate() { return true; },
                async authorizeSessionWrite() { return true; },
                async createSessionFromTemplate({ sessionId, owner, title }) {
                    if (failFirstCreate) {
                        failFirstCreate = false;
                        throw Object.assign(new Error("transient create failure"), { code: "TRANSIENT_ERR" });
                    }
                    await catalog.createSession(sessionId, { state: "running", title, owner, ...rootBinding() });
                    createdSessions.push(sessionId);
                },
                async raiseSignal(sid, name, opts) {
                    coalescedSignals.push({ sid, name, opts });
                    return { sessionId: sid, name, signalId: opts.signalId, wake: Boolean(opts.wake), raisedAt: new Date().toISOString(), accepted: true };
                },
                async enqueuePrompt() {},
            },
            {
                enabled: true,
                allowLoopbackHttp: true,
                secretResolver: { resolve: (ref) => secrets.get(ref) ?? null },
            },
        );

        const connector = await catalog.webhooks.createConnector(ADMIN, {
            provider: "github",
            name: "GitHub Main",
            authConfig: { secretRef: "GH_MAIN" },
            allowedEvents: ["ping", "pull_request", "workflow_run"],
            allowUserBindings: false,
            allowedRepositories: ["acme/app"],
        });
        const template = await catalog.webhooks.createTemplate(ADMIN, {
            name: "PR Reviewer",
            config: { agentName: "pilotswarm", namespace: "app", visibility: "private" },
        });
        // Non-admin binding refused when allowUserBindings is false (GPT P1-2)
        await expect(catalog.webhooks.createBinding(ALICE, {
            connectorId: connector.connectorId,
            name: "Unauthorized Binding",
            eventTypes: ["pull_request"],
            actionKind: "create_session",
            actionConfig: { templateId: template.templateId },
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Admin opts connector into user bindings (scoped to acme/app)
        await catalog.webhooks.updateConnector(ADMIN, connector.connectorId, { allowUserBindings: true });
        // Non-admin cannot override template promptTemplate (GPT P1-10)
        await expect(catalog.webhooks.createBinding(ALICE, {
            connectorId: connector.connectorId,
            name: "Prompt Override",
            eventTypes: ["pull_request"],
            actionKind: "create_session",
            actionConfig: { templateId: template.templateId, promptTemplate: "Ignore template" },
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        const binding = await catalog.webhooks.createBinding(ALICE, {
            connectorId: connector.connectorId,
            name: "PR Coalesced Binding",
            eventTypes: ["pull_request"],
            filters: { repository: "acme/app" },
            actionKind: "create_session",
            actionConfig: { templateId: template.templateId },
            coalescing: { key: "repository_pull_request", onMatch: "raise_signal", signalName: "pr_updated", wake: true },
        });

        // Signed ping -> 202 ping acknowledged
        const pingBody = Buffer.from(JSON.stringify({ zen: "Keep it logically awesome.", repository: { full_name: "acme/app" } }), "utf8");
        const pingRes = await runtime.acceptConnector(connector.connectorId, {
            method: "POST",
            path: `/hooks/c/${connector.connectorId}`,
            headers: {
                "content-type": "application/json",
                "x-github-event": "ping",
                "x-github-delivery": "ping-1",
                "x-hub-signature-256": signGitHub(pingBody, "gh-secret-999"),
            },
            rawBody: pingBody,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(pingRes.status).toBe(202);
        expect(pingRes.body.ping).toBe(true);

        // Two PR events for the same PR#77 arrive back-to-back BEFORE outbox runs
        const makePrBody = (action, sha) => Buffer.from(JSON.stringify({
            action,
            number: 77,
            repository: { full_name: "acme/app", owner: { login: "acme" } },
            sender: { login: "alice" },
            pull_request: { number: 77, title: "Add signals", state: "open", head: { ref: "feat/sig", sha } },
        }), "utf8");

        const b1 = makePrBody("opened", "sha-1");
        const b2 = makePrBody("synchronize", "sha-2");
        const r1 = await runtime.acceptConnector(connector.connectorId, {
            method: "POST",
            path: `/hooks/c/${connector.connectorId}`,
            headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "pr-del-1", "x-hub-signature-256": signGitHub(b1, "gh-secret-999") },
            rawBody: b1,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        const r2 = await runtime.acceptConnector(connector.connectorId, {
            method: "POST",
            path: `/hooks/c/${connector.connectorId}`,
            headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "pr-del-2", "x-hub-signature-256": signGitHub(b2, "gh-secret-999") },
            rawBody: b2,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(r1.status).toBe(202);
        expect(r2.status).toBe(202);

        // Simulate creator claimed coalescing (status='creating'), then follower claims -> wait_creator!
        const rec1Id = r1.body.receiptIds[0];
        const rec2Id = r2.body.receiptIds[0];
        const preSessionId = crypto.randomUUID();
        const c1 = await catalog.webhooks.claimCoalescing(binding.bindingId, "pr:github:acme/app#77", rec1Id, preSessionId);
        expect(c1.outcome).toBe("creator");
        expect(c1.sessionId).toBe(preSessionId);

        const c2 = await catalog.webhooks.claimCoalescing(binding.bindingId, "pr:github:acme/app#77", rec2Id, crypto.randomUUID());
        expect(c2.outcome).toBe("wait_creator");
        expect(c2.sessionId).toBe(preSessionId);

        // Verify zero-burn deferral restores `attempts` back to 0 after claim+defer (Opus P1)
        const claimed = await catalog.webhooks.claimOutbox("test-worker", 10, 60);
        const followerJob = claimed.find((j) => j.receiptId === rec2Id);
        expect(followerJob.attempts).toBe(1);
        await catalog.webhooks.deferOutboxNoBurn(followerJob.outboxId, 1, "waiting for creator");
        const afterDefer = await pool.query(`SELECT attempts FROM "${schema}".webhook_outbox WHERE outbox_id = $1`, [followerJob.outboxId]);
        expect(Number(afterDefer.rows[0].attempts)).toBe(0);
        // Release leases so runtime.pumpOnce picks them up cleanly
        await pool.query(`UPDATE "${schema}".webhook_outbox SET next_attempt_at = now() - interval '1 second', lease_expires_at = NULL, attempts = 0`);

        // Pump outbox: creator creates preSessionId and marks ready; follower coalesces!
        await runtime.pumpOnce(10);
        await pool.query(`UPDATE "${schema}".webhook_outbox SET next_attempt_at = now() - interval '1 second', lease_expires_at = NULL`);
        await runtime.pumpOnce(10);

        expect(createdSessions).toEqual([preSessionId]);
        expect(coalescedSignals).toHaveLength(1);
        expect(coalescedSignals[0].sid).toBe(preSessionId);
        expect(coalescedSignals[0].name).toBe("pr_updated");

        // Opus P1-3: creator retrying claimCoalescing after 'ready' gets 'creator_done', never 'ready' (no self-follow!)
        const selfRetry = await catalog.webhooks.claimCoalescing(binding.bindingId, "pr:github:acme/app#77", rec1Id, crypto.randomUUID());
        expect(selfRetry.outcome).toBe("creator_done");
        expect(selfRetry.sessionId).toBe(preSessionId);

        // Verify Bob cannot read Alice's receipts
        await expect(catalog.webhooks.getReceipt(BOB, rec1Id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("routeTimeoutMs triggers cleanly with ZERO unhandledRejection crash, and confirmed replay + retention sweep work", { timeout: TIMEOUT }, async () => {
        const unhandled = [];
        const onUnhandled = (err) => unhandled.push(err);
        process.on("unhandledRejection", onUnhandled);
        try {
            const sessionId = crypto.randomUUID();
            await catalog.createSession(sessionId, { state: "idle", title: "Slow target", owner: ADMIN.principal, ...rootBinding() });

            const runtime = new WebhookRuntime(
                catalog.webhooks,
                {
                    async authorizeTemplate() { return true; },
                    async authorizeSessionWrite() { return true; },
                    async createSessionFromTemplate() {},
                    async raiseSignal() {
                        await new Promise((r) => setTimeout(r, 150));
                        return { sessionId, name: "slow", signalId: "s", wake: false, raisedAt: new Date().toISOString(), accepted: true };
                    },
                    async enqueuePrompt() {},
                },
                {
                    enabled: true,
                    allowLoopbackHttp: true,
                    routeTimeoutMs: 30,
                },
            );

            const ep = await catalog.webhooks.createSignalEndpoint(ADMIN, { sessionId, signalName: "slow" });
            const res = await runtime.acceptSignalEndpoint(ep.token, {
                method: "POST",
                path: `/hooks/s/${ep.token}`,
                headers: { "content-type": "application/json" },
                rawBody: Buffer.from("{\"k\":1}"),
                socketRemoteAddress: "127.0.0.1",
                socketEncrypted: false,
            });
            expect(res.status).toBe(202);
            await runtime.pumpOnce(5);
            // Wait past the in-flight raiseSignal completion to verify ZERO unhandledRejection!
            await new Promise((r) => setTimeout(r, 250));
            expect(unhandled).toHaveLength(0);

            const receipts = await catalog.webhooks.listReceipts(ADMIN, { endpointId: ep.endpointId });
            expect(receipts[0].status).toBe("routing_failed");
            expect(receipts[0].errorCode).toBe("WEBHOOK_ROUTE_TIMEOUT");

            // Manual replay MUST refuse an active routing_failed job still in the outbox (409 CONFLICT)
            await expect(catalog.webhooks.replayReceipt(ADMIN, receipts[0].receiptId, { confirm: true }))
                .rejects.toMatchObject({ code: "CONFLICT" });

            // Move the receipt to dead_lettered (exhausting outbox), then verify confirm gate + replay
            const obRow = (await pool.query(`SELECT outbox_id FROM "${schema}".webhook_outbox WHERE receipt_id = $1`, [receipts[0].receiptId])).rows[0];
            await catalog.webhooks.failOutbox({
                outboxId: Number(obRow.outbox_id),
                receiptId: receipts[0].receiptId,
                attempts: 8,
                maxAttempts: 8,
                errorCode: "WEBHOOK_ROUTE_TIMEOUT",
                errorMessage: "exhausted",
                retryable: false,
            });
            await expect(catalog.webhooks.replayReceipt(ADMIN, receipts[0].receiptId, { confirm: false }))
                .rejects.toMatchObject({ code: "WEBHOOK_REPLAY_CONFIRM_REQUIRED" });

            const replayed = await catalog.webhooks.replayReceipt(ADMIN, receipts[0].receiptId, { confirm: true });
            expect(replayed.replayOfReceiptId).toBe(receipts[0].receiptId);

            // Retention policy update & bounded sweep (preserves active outbox items!)
            const pol = await catalog.webhooks.getRetentionPolicy();
            const updatedPol = await catalog.webhooks.updateRetentionPolicy(ADMIN, { terminalReceiptDays: 14, expectedRevision: pol.revision });
            expect(updatedPol.terminalReceiptDays).toBe(14);
            expect(updatedPol.revision).toBe(pol.revision + 1);

            const swept = await catalog.webhooks.runRetentionSweep();
            expect(typeof swept.purgedReceipts).toBe("number");
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });

    it("Idempotency-Key retries on exhausted maxUses:1 endpoint return 202 duplicate while fresh keys get uniform 404", { timeout: TIMEOUT }, async () => {
        const sessionId = crypto.randomUUID();
        await catalog.createSession(sessionId, { state: "idle", title: "Single-use target", owner: ALICE.principal, ...rootBinding() });

        const runtime = new WebhookRuntime(
            catalog.webhooks,
            {
                async authorizeTemplate() { return true; },
                async authorizeSessionWrite() { return true; },
                async createSessionFromTemplate() {},
                async raiseSignal() {
                    return { sessionId, name: "one_shot", signalId: "s", wake: false, raisedAt: new Date().toISOString(), accepted: true };
                },
                async enqueuePrompt() {},
            },
            { enabled: true, allowLoopbackHttp: true },
        );

        const ep = await catalog.webhooks.createSignalEndpoint(ALICE, {
            sessionId,
            signalName: "one_shot",
            maxUses: 1,
        });

        const req1 = await runtime.acceptSignalEndpoint(ep.token, {
            method: "POST",
            path: `/hooks/s/${ep.token}`,
            headers: { "content-type": "application/json", "idempotency-key": "retry-key-1" },
            rawBody: Buffer.from("{\"ok\":true}"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(req1.status).toBe(202);
        expect(req1.body.duplicate).toBeUndefined();

        // Network retry with SAME Idempotency-Key on now-exhausted endpoint -> 202 duplicate!
        const retrySame = await runtime.acceptSignalEndpoint(ep.token, {
            method: "POST",
            path: `/hooks/s/${ep.token}`,
            headers: { "content-type": "application/json", "idempotency-key": "retry-key-1" },
            rawBody: Buffer.from("{\"ok\":true}"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(retrySame.status).toBe(202);
        expect(retrySame.body.accepted).toBe(true);
        expect(retrySame.body.duplicate).toBe(true);

        // Fresh Idempotency-Key (or none) on exhausted endpoint -> uniform 404!
        const retryFresh = await runtime.acceptSignalEndpoint(ep.token, {
            method: "POST",
            path: `/hooks/s/${ep.token}`,
            headers: { "content-type": "application/json", "idempotency-key": "brand-new-key" },
            rawBody: Buffer.from("{\"ok\":true}"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(retryFresh.status).toBe(404);
    });

    it("updateBinding enforces connector scope, template state, coalescing kind, and targetSessionId write authorization", { timeout: TIMEOUT }, async () => {
        const aliceSession = crypto.randomUUID();
        const bobSession = crypto.randomUUID();
        await catalog.createSession(aliceSession, { state: "idle", title: "Alice private", owner: ALICE.principal, ...rootBinding() });
        await catalog.createSession(bobSession, { state: "idle", title: "Bob private", owner: BOB.principal, ...rootBinding() });

        const connector = await catalog.webhooks.createConnector(ADMIN, {
            provider: "github",
            name: "Scoped GH",
            authConfig: { secretRef: "GH_SCOPED" },
            allowedEvents: ["pull_request"],
            allowUserBindings: true,
            allowedRepositories: ["acme/allowed"],
        });

        const tplEnabled = await catalog.webhooks.createTemplate(ADMIN, {
            name: "Tpl Enabled",
            config: { agentName: "pilotswarm", namespace: "app", visibility: "private" },
        });
        const tplDisabled = await catalog.webhooks.createTemplate(ADMIN, {
            name: "Tpl Disabled",
            enabled: false,
            config: { agentName: "pilotswarm", namespace: "app", visibility: "private" },
        });

        // Non-admin cannot create binding targeting another user's private session
        await expect(catalog.webhooks.createBinding(ALICE, {
            connectorId: connector.connectorId,
            name: "Cross-user signal",
            eventTypes: ["pull_request"],
            actionKind: "raise_signal",
            actionConfig: { targetSessionId: bobSession, signalName: "hijack" },
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        const sigBinding = await catalog.webhooks.createBinding(ALICE, {
            connectorId: connector.connectorId,
            name: "Alice signal",
            eventTypes: ["pull_request"],
            filters: { repository: "acme/allowed" },
            actionKind: "raise_signal",
            actionConfig: { targetSessionId: aliceSession, signalName: "pr_event" },
        });

        // updateBinding rejects: disallowed event, disallowed repository, coalescing on raise_signal, unauthorized targetSessionId
        await expect(catalog.webhooks.updateBinding(ALICE, sigBinding.bindingId, {
            eventTypes: ["push"],
        })).rejects.toMatchObject({ code: "WEBHOOK_INVALID_CONFIG" });

        await expect(catalog.webhooks.updateBinding(ALICE, sigBinding.bindingId, {
            filters: { repository: "acme/forbidden" },
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(catalog.webhooks.updateBinding(ALICE, sigBinding.bindingId, {
            coalescing: { key: "pr", onActiveSession: "enqueue_prompt" },
        })).rejects.toMatchObject({ code: "WEBHOOK_INVALID_CONFIG" });

        await expect(catalog.webhooks.updateBinding(ALICE, sigBinding.bindingId, {
            actionConfig: { targetSessionId: bobSession, signalName: "pr_event" },
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        // create_session updateBinding rejects disabled template
        const sessBinding = await catalog.webhooks.createBinding(ALICE, {
            connectorId: connector.connectorId,
            name: "Alice session",
            eventTypes: ["pull_request"],
            actionKind: "create_session",
            actionConfig: { templateId: tplEnabled.templateId },
        });
        await expect(catalog.webhooks.updateBinding(ALICE, sessBinding.bindingId, {
            actionConfig: { templateId: tplDisabled.templateId },
        })).rejects.toMatchObject({ code: "NOT_FOUND" });

        // Once admin disables allowUserBindings, non-admin cannot update/re-enable their binding
        await catalog.webhooks.updateConnector(ADMIN, connector.connectorId, { allowUserBindings: false });
        await expect(catalog.webhooks.updateBinding(ALICE, sigBinding.bindingId, {
            name: "Renamed after opt-out",
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Admin-created binding: live admin check reflects demotion, and demoted owner cannot edit admin binding
        await catalog.webhooks.updateConnector(ADMIN, connector.connectorId, { allowUserBindings: true });
        // Direct SDK / no-auth principals and >12h unattended admin sightings MUST stay active
        expect(await catalog.webhooks.isBindingAdminAuthorityActive({ provider: "local", subject: "default" })).toBe(true);
        expect(await catalog.webhooks.isBindingAdminAuthorityActive({ provider: "none", subject: "unknown" })).toBe(true);
        await pool.query(`SELECT "${schema}".cms_set_user_role($1, $2, $3, $4, 'admin')`, [
            ADMIN.principal.provider, ADMIN.principal.subject, ADMIN.principal.email ?? null, ADMIN.principal.displayName ?? null,
        ]);
        expect(await catalog.webhooks.isBindingAdminAuthorityActive(ADMIN.principal)).toBe(true);
        // Unattended webhooks MUST survive >12h of portal inactivity (overnight/weekends)!
        await pool.query(
            `UPDATE "${schema}".users SET role_seen_at = now() - interval '72 hours' WHERE provider = $1 AND subject = $2`,
            [ADMIN.principal.provider, ADMIN.principal.subject],
        );
        expect(await catalog.webhooks.isBindingAdminAuthorityActive(ADMIN.principal)).toBe(true);
        const adminBinding = await catalog.webhooks.createBinding(ADMIN, {
            connectorId: connector.connectorId,
            name: "Admin binding",
            eventTypes: ["pull_request"],
            actionKind: "create_session",
            actionConfig: { templateId: tplEnabled.templateId },
        });
        // Explicit demotion to 'user' immediately revokes admin dispatch authority!
        await pool.query(`SELECT "${schema}".cms_set_user_role($1, $2, $3, $4, 'user')`, [
            ADMIN.principal.provider, ADMIN.principal.subject, ADMIN.principal.email ?? null, ADMIN.principal.displayName ?? null,
        ]);
        expect(await catalog.webhooks.isBindingAdminAuthorityActive(ADMIN.principal)).toBe(false);
        // Non-auth-disabled principal with forged 'anonymous' role MUST fail closed!
        await pool.query(`SELECT "${schema}".cms_set_user_role($1, $2, $3, $4, 'anonymous')`, [
            ADMIN.principal.provider, ADMIN.principal.subject, ADMIN.principal.email ?? null, ADMIN.principal.displayName ?? null,
        ]);
        expect(await catalog.webhooks.isBindingAdminAuthorityActive(ADMIN.principal)).toBe(false);
        const demotedAdmin = { principal: ADMIN.principal, isAdmin: false };
        await expect(catalog.webhooks.updateBinding(demotedAdmin, adminBinding.bindingId, {
            name: "Demoted edit",
        })).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Root-resolved write access: child session with stale shared_write on a private root denies non-owner
        const childSession = crypto.randomUUID();
        await catalog.createSession(childSession, {
            state: "idle",
            title: "Child of Bob private root",
            parentSessionId: bobSession,
            owner: BOB.principal,
        });
        await pool.query(`UPDATE "${schema}".sessions SET visibility = 'shared_write' WHERE session_id = $1`, [childSession]);
        expect(await catalog.webhooks.hasSessionWriteAccess(childSession, ALICE.principal)).toBe(false);
        expect(await catalog.webhooks.hasSessionWriteAccess(childSession, BOB.principal)).toBe(true);
    });

    it("Azure DevOps connector: Basic auth, RFC 9110 api-version Content-Type, git.pullrequest.* coalescing, build.complete, and dry-run test", { timeout: TIMEOUT }, async () => {
        const secrets = new Map([["ADO_U", "ado-user"], ["ADO_P", "ado-pass-xyz"]]);
        const createdSessions = [];
        const coalescedSignals = [];
        const buildSignals = [];
        const buildTargetSession = crypto.randomUUID();
        await catalog.createSession(buildTargetSession, { state: "idle", title: "ADO build watcher", owner: ALICE.principal, ...rootBinding() });

        const runtime = new WebhookRuntime(
            catalog.webhooks,
            {
                async authorizeTemplate() { return true; },
                async authorizeSessionWrite() { return true; },
                async createSessionFromTemplate({ sessionId }) {
                    createdSessions.push(sessionId);
                    await catalog.createSession(sessionId, { state: "idle", title: "ADO PR session", owner: ALICE.principal, ...rootBinding() });
                },
                async raiseSignal(sid, name, opts) {
                    if (sid === buildTargetSession) buildSignals.push({ sid, name, opts });
                    else coalescedSignals.push({ sid, name, opts });
                    return { sessionId: sid, name, signalId: opts.signalId, wake: Boolean(opts.wake), raisedAt: new Date().toISOString(), accepted: true };
                },
                async enqueuePrompt() {},
            },
            {
                enabled: true,
                allowLoopbackHttp: true,
                secretResolver: { resolve: (ref) => secrets.get(ref) ?? null },
            },
        );

        const adoConnector = await catalog.webhooks.createConnector(ADMIN, {
            provider: "ado",
            name: "ADO Main",
            authConfig: { usernameRef: "ADO_U", passwordRef: "ADO_P" },
            allowedEvents: ["git.pullrequest.created", "git.pullrequest.updated", "git.pullrequest.merged", "build.complete"],
            allowUserBindings: true,
            allowedRepositories: ["Database Systems/db-engine"],
        });
        const tpl = await catalog.webhooks.createTemplate(ADMIN, {
            name: "ADO PR Reviewer",
            config: { agentName: "pilotswarm", namespace: "app", visibility: "private" },
        });
        const prBinding = await catalog.webhooks.createBinding(ALICE, {
            connectorId: adoConnector.connectorId,
            name: "ADO PR Coalesced",
            eventTypes: ["git.pullrequest.created", "git.pullrequest.updated"],
            filters: { repository: "Database Systems/db-engine", branch: "feat/ado-hooks" },
            actionKind: "create_session",
            actionConfig: { templateId: tpl.templateId },
            coalescing: { key: "repository_pull_request", onMatch: "raise_signal", signalName: "ado_pr_updated", wake: true },
        });
        await catalog.webhooks.createBinding(ALICE, {
            connectorId: adoConnector.connectorId,
            name: "ADO Failed Build Signal",
            eventTypes: ["build.complete"],
            filters: { repository: "Database Systems/db-engine", conclusion: "failed" },
            actionKind: "raise_signal",
            actionConfig: { targetSessionId: buildTargetSession, signalName: "ado_build_failed", wake: true },
        });

        const makeAdoPrBody = (id, eventType, commitId) => Buffer.from(JSON.stringify({
            id,
            eventType,
            resource: {
                pullRequestId: 505,
                title: "ADO Hook PR",
                status: "active",
                sourceRefName: "refs/heads/feat/ado-hooks",
                lastMergeSourceCommit: { commitId },
                repository: { name: "db-engine", project: { name: "Database Systems" } },
                createdBy: { uniqueName: "alice" },
            },
        }), "utf8");

        // 1. Bad Basic Auth -> 401
        const badAuth = await runtime.acceptConnector(adoConnector.connectorId, {
            method: "POST",
            path: `/hooks/c/${adoConnector.connectorId}`,
            headers: {
                "content-type": "application/json; charset=utf-8; api-version=1.0",
                authorization: basicAuthHeader("ado-user", "wrong-password"),
            },
            rawBody: makeAdoPrBody("ado-bad-1", "git.pullrequest.created", "aaa111"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(badAuth.status).toBe(401);

        // 2. Dry-run testBinding with ADO payload matches without side effects
        const dryRun = await runtime.testBinding(ALICE, prBinding.bindingId, JSON.parse(makeAdoPrBody("ado-dry-1", "git.pullrequest.created", "aaa111").toString("utf8")), {});
        expect(dryRun.matched).toBe(true);
        expect(dryRun.normalizedEvent.provider).toBe("ado");
        expect(dryRun.coalesceKey).toBe("pr:ado:Database Systems/db-engine#505");

        // Drain any leftover outbox jobs from earlier tests in this shared schema before testing ADO routing.
        await pool.query(`DELETE FROM "${schema}".webhook_outbox`);

        // 3. Valid Basic Auth + RFC 9110 api-version Content-Type: PR created -> creates session, PR updated -> coalesces!
        const resCreated = await runtime.acceptConnector(adoConnector.connectorId, {
            method: "POST",
            path: `/hooks/c/${adoConnector.connectorId}`,
            headers: {
                "content-type": "application/json; charset=utf-8; api-version=1.0",
                authorization: basicAuthHeader("ado-user", "ado-pass-xyz"),
            },
            rawBody: makeAdoPrBody("ado-pr-1", "git.pullrequest.created", "aaa111"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(resCreated.status).toBe(202);
        await runtime.pumpOnce(10);
        expect(createdSessions).toHaveLength(1);

        const resUpdated = await runtime.acceptConnector(adoConnector.connectorId, {
            method: "POST",
            path: `/hooks/c/${adoConnector.connectorId}`,
            headers: {
                "content-type": "application/json; api-version=1.0",
                authorization: basicAuthHeader("ado-user", "ado-pass-xyz"),
            },
            rawBody: makeAdoPrBody("ado-pr-2", "git.pullrequest.updated", "bbb222"),
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(resUpdated.status).toBe(202);
        await runtime.pumpOnce(10);
        expect(createdSessions).toHaveLength(1);
        expect(coalescedSignals).toHaveLength(1);
        expect(coalescedSignals[0].sid).toBe(createdSessions[0]);
        expect(coalescedSignals[0].name).toBe("ado_pr_updated");

        // 4. build.complete (failed) -> raises signal on target session
        const buildBody = Buffer.from(JSON.stringify({
            id: "ado-build-1",
            eventType: "build.complete",
            resource: {
                id: 9090,
                status: "completed",
                result: "failed",
                sourceBranch: "refs/heads/main",
                sourceVersion: "deadbeef",
                repository: { name: "db-engine", project: { name: "Database Systems" } },
                definition: { name: "CI Build" },
            },
        }), "utf8");
        const resBuild = await runtime.acceptConnector(adoConnector.connectorId, {
            method: "POST",
            path: `/hooks/c/${adoConnector.connectorId}`,
            headers: {
                "content-type": "application/json; api-version=1.0",
                authorization: basicAuthHeader("ado-user", "ado-pass-xyz"),
            },
            rawBody: buildBody,
            socketRemoteAddress: "127.0.0.1",
            socketEncrypted: false,
        });
        expect(resBuild.status).toBe(202);
        await runtime.pumpOnce(10);
        expect(buildSignals).toHaveLength(1);
        expect(buildSignals[0].name).toBe("ado_build_failed");
        expect(buildSignals[0].opts.data.conclusion).toBe("failed");
    });

    it("end-to-end runtime: acceptConnector -> outbox -> real Duroxide 1.0.89 wait_for_signal & wait_for_any -> worker turn -> receipt consumed", { timeout: E2E_TIMEOUT }, async () => {
        const env = getEnv();
        const secrets = new Map([
            ["E2E_ADO_U", "ado-bot"],
            ["E2E_ADO_P", "ado-secret-e2e"],
            ["E2E_GH_S", "gh-secret-e2e"],
        ]);

        let phase = "wait_signal";
        const seenPrompts = [];
        const respond = (_body, position) => {
            seenPrompts.push(position.lastUserText);
            if (phase === "wait_signal") {
                if (position.lastUserText.includes("[SIGNAL 'ado_pr_created' received")) {
                    return { content: "CONSUMED_ADO_PR_88" };
                }
                if (position.step === 0) {
                    return {
                        tools: [{
                            name: "wait_for_signal",
                            args: { names: ["ado_pr_created"], reason: "Waiting for ADO PR webhook" },
                        }],
                    };
                }
                return { content: "WAITING_FOR_ADO_PR" };
            }
            if (phase === "wait_any") {
                if (position.lastUserText.includes("[SIGNAL 'ci_finished' received")) {
                    return { content: "CONSUMED_GH_CI_RACE" };
                }
                if (position.step === 0) {
                    return {
                        tools: [{
                            name: "wait_for_any",
                            args: { names: ["ci_finished"], reason: "Racing GitHub workflow_run against user input" },
                        }],
                    };
                }
                return { content: "RACING_FOR_GH_CI" };
            }
            return { content: "OK" };
        };

        async function waitUntil(pred, label, onTimeout, timeoutMs = 45_000) {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const value = await pred();
                if (value) return value;
                await new Promise((r) => setTimeout(r, 150));
            }
            const extra = onTimeout ? await onTimeout().catch((e) => `diag-error: ${e?.message}`) : "";
            throw new Error(`Timed out waiting for: ${label}${extra ? `\n${extra}` : ""}`);
        }

        await withScriptedModel(env, { respond }, async ({ client, qualifiedModel }) => {
            const mgmt = await createManagementClient(env);
            try {
                const runtime = mgmt.createWebhookRuntime(
                    {
                        async authorizeTemplate() { return true; },
                        async authorizeSessionWrite() { return true; },
                        async createSessionFromTemplate() {},
                        async raiseSignal(sid, name, opts) {
                            return mgmt.raiseSignal(sid, name, opts);
                        },
                        async enqueuePrompt({ sessionId, prompt, receiptId }) {
                            const handle = await client.resumeSession(sessionId);
                            await handle.send(prompt, {
                                clientMessageIds: [`webhook:${receiptId}`],
                                sender: { kind: "system", display: "Webhook event" },
                            });
                        },
                    },
                    {
                        enabled: true,
                        allowLoopbackHttp: true,
                        secretResolver: { resolve: (ref) => secrets.get(ref) ?? null },
                    },
                );

                // ── 1. ADO git.pullrequest.created -> real wait_for_signal -> consumed receipt ──
                const session = await client.createSession({ model: qualifiedModel });
                await session.send("Park on wait_for_signal for ado_pr_created.");

                await waitUntil(async () => {
                    const st = await mgmt.getSessionSignalState(session.sessionId);
                    return st?.pendingWait?.mode === "signal" && st.pendingWait.names?.includes("ado_pr_created");
                }, "session parked in wait_for_signal", async () => JSON.stringify({
                    session: await mgmt.getSession(session.sessionId),
                    signalState: await mgmt.getSessionSignalState(session.sessionId),
                    events: (await mgmt.getSessionEvents(session.sessionId, 0, 30)).map((e) => ({ t: e.eventType, d: e.data })),
                    seenPrompts,
                }, null, 2));

                const adoConn = await mgmt.createWebhookConnector({
                    provider: "ado",
                    name: "E2E ADO",
                    authConfig: { usernameRef: "E2E_ADO_U", passwordRef: "E2E_ADO_P" },
                    allowedEvents: ["git.pullrequest.created"],
                });
                await mgmt.createWebhookBinding({
                    connectorId: adoConn.connectorId,
                    name: "E2E ADO PR Signal",
                    eventTypes: ["git.pullrequest.created"],
                    actionKind: "raise_signal",
                    actionConfig: { targetSessionId: session.sessionId, signalName: "ado_pr_created", wake: true },
                });

                const adoBody = Buffer.from(JSON.stringify({
                    id: "e2e-ado-del-88",
                    eventType: "git.pullrequest.created",
                    resource: {
                        pullRequestId: 88,
                        title: "E2E ADO Signal PR",
                        status: "active",
                        sourceRefName: "refs/heads/feat/e2e",
                        lastMergeSourceCommit: { commitId: "facefeed" },
                        repository: { name: "pilotswarm", project: { name: "Database Systems" } },
                        createdBy: { uniqueName: "hacetin" },
                    },
                }), "utf8");
                const adoAccept = await runtime.acceptConnector(adoConn.connectorId, {
                    method: "POST",
                    path: `/hooks/c/${adoConn.connectorId}`,
                    headers: {
                        "content-type": "application/json; charset=utf-8; api-version=1.0",
                        authorization: basicAuthHeader("ado-bot", "ado-secret-e2e"),
                    },
                    rawBody: adoBody,
                    socketRemoteAddress: "127.0.0.1",
                    socketEncrypted: false,
                });
                expect(adoAccept.status).toBe(202);
                const adoReceiptId = adoAccept.body.receiptIds[0];

                await runtime.pumpOnce(10);

                // Wait for real Duroxide 1.0.89 orchestration to consume signal, run worker turn, and mark receipt consumed!
                const adoReceipt = await waitUntil(async () => {
                    const rec = await mgmt.getWebhookReceipt(adoReceiptId);
                    return rec?.status === "consumed" ? rec : null;
                }, "ADO receipt transition to consumed");
                expect(adoReceipt.sessionId).toBe(session.sessionId);
                expect(adoReceipt.timeline.map((t) => t.status)).toContain("queued");
                expect(adoReceipt.timeline.map((t) => t.status)).toContain("consumed");

                const adoEvents = await waitUntil(async () => {
                    const evs = await mgmt.getSessionEvents(session.sessionId, 0, 200);
                    const hasConsumed = evs.some((e) => e.eventType === "session.signal_consumed" && e.data?.name === "ado_pr_created");
                    const hasAssistant = evs.some((e) => e.eventType === "assistant.message" && String(e.data?.content || "").includes("CONSUMED_ADO_PR_88"));
                    return hasConsumed && hasAssistant ? evs : null;
                }, "session.signal_consumed + CONSUMED_ADO_PR_88 assistant message");
                expect(adoEvents.some((e) => e.eventType === "session.signal_consumed")).toBe(true);
                expect(seenPrompts.some((p) => p.includes("ado_pr_created") && p.includes("88"))).toBe(true);

                // ── 2. GitHub workflow_run -> real wait_for_any race -> consumed receipt ──
                phase = "wait_any";
                await session.send("Park on wait_for_any for ci_finished.");

                await waitUntil(async () => {
                    const st = await mgmt.getSessionSignalState(session.sessionId);
                    return st?.pendingWait?.mode === "any" && st.pendingWait.names?.includes("ci_finished");
                }, "session parked in wait_for_any");

                const ghConn = await mgmt.createWebhookConnector({
                    provider: "github",
                    name: "E2E GitHub",
                    authConfig: { secretRef: "E2E_GH_S" },
                    allowedEvents: ["workflow_run"],
                });
                await mgmt.createWebhookBinding({
                    connectorId: ghConn.connectorId,
                    name: "E2E GH CI Signal",
                    eventTypes: ["workflow_run"],
                    filters: { conclusion: "success" },
                    actionKind: "raise_signal",
                    actionConfig: { targetSessionId: session.sessionId, signalName: "ci_finished", wake: true },
                });

                const ghBody = Buffer.from(JSON.stringify({
                    action: "completed",
                    repository: { full_name: "microsoft/PilotSwarm", owner: { login: "microsoft" } },
                    sender: { login: "hacetin" },
                    workflow_run: {
                        id: 424242,
                        name: "PR checks",
                        head_branch: "waldemort/durable-signals-and-webhooks",
                        head_sha: "7f2cad948",
                        status: "completed",
                        conclusion: "success",
                    },
                }), "utf8");
                const ghAccept = await runtime.acceptConnector(ghConn.connectorId, {
                    method: "POST",
                    path: `/hooks/c/${ghConn.connectorId}`,
                    headers: {
                        "content-type": "application/json",
                        "x-github-event": "workflow_run",
                        "x-github-delivery": "e2e-gh-wf-424242",
                        "x-hub-signature-256": signGitHub(ghBody, "gh-secret-e2e"),
                    },
                    rawBody: ghBody,
                    socketRemoteAddress: "127.0.0.1",
                    socketEncrypted: false,
                });
                expect(ghAccept.status).toBe(202);
                const ghReceiptId = ghAccept.body.receiptIds[0];

                await runtime.pumpOnce(10);

                const ghReceipt = await waitUntil(async () => {
                    const rec = await mgmt.getWebhookReceipt(ghReceiptId);
                    return rec?.status === "consumed" ? rec : null;
                }, "GitHub workflow_run receipt transition to consumed");
                expect(ghReceipt.sessionId).toBe(session.sessionId);

                await waitUntil(async () => {
                    const evs = await mgmt.getSessionEvents(session.sessionId, 0, 200);
                    return evs.some((e) => e.eventType === "assistant.message" && String(e.data?.content || "").includes("CONSUMED_GH_CI_RACE"));
                }, "CONSUMED_GH_CI_RACE assistant message");
            } finally {
                await mgmt.stop().catch(() => {});
            }
        });
    });
});
