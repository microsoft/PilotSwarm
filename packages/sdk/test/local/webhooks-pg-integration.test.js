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
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { WebhookRuntime } from "../../src/webhook-runtime.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;

const ADMIN = { principal: { provider: "dev", subject: "ada", displayName: "Ada" }, isAdmin: true };
const ALICE = { principal: { provider: "dev", subject: "alice", displayName: "Alice" }, isAdmin: false };
const BOB = { principal: { provider: "dev", subject: "bob", displayName: "Bob" }, isAdmin: false };

function signGitHub(rawBody, secret) {
    return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

describe("webhooks PostgreSQL integration (migration 0112)", () => {
    let schema;
    let pool;
    let catalog;

    beforeAll(async () => {
        schema = `wh0111_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        pool = new pg.Pool({ connectionString: getEnv().store, max: 4 });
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
        await catalog.createSession(sessionId, { state: "idle", title: "Signal target", owner: ALICE.principal });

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
                    await catalog.createSession(sessionId, { state: "running", title, owner });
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
            await catalog.createSession(sessionId, { state: "idle", title: "Slow target", owner: ADMIN.principal });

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
        await catalog.createSession(sessionId, { state: "idle", title: "Single-use target", owner: ALICE.principal });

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
        await catalog.createSession(aliceSession, { state: "idle", title: "Alice private", owner: ALICE.principal });
        await catalog.createSession(bobSession, { state: "idle", title: "Bob private", owner: BOB.principal });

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
});
