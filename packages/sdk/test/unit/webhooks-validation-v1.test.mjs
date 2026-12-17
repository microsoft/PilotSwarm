import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
    assertJsonContentType,
    assertSafeOutboundUrl,
    assertWebhookTransport,
    computeCoalesceKey,
    evaluateWebhookFilters,
    hashCapabilityToken,
    isValidCapabilityToken,
    mintCapabilityToken,
    normalizeAdoEvent,
    normalizeGitHubEvent,
    parseWebhookJsonBody,
    redactWebhookCapabilities,
    renderWebhookPrompt,
    resolveWebhookTransport,
    validateSecretRef,
    verifyBasicAuth,
    verifyHmacSha256,
} from "../../dist/webhook-validation.js";

test("capability token minting, hashing, validation, and redaction", () => {
    const { token, tokenHash } = mintCapabilityToken();
    assert.equal(isValidCapabilityToken(token), true);
    assert.equal(hashCapabilityToken(token), tokenHash);
    assert.equal(isValidCapabilityToken("pswh_short"), false);
    assert.equal(redactWebhookCapabilities(`url=https://example.com/hooks/s/${token}`), "url=https://example.com/hooks/s/pswh_[REDACTED]");
    assert.equal(redactWebhookCapabilities("no secret here"), "no secret here");
});

test("GitHub HMAC-SHA256 and ADO Basic constant-time verification", () => {
    const raw = Buffer.from(JSON.stringify({ ok: true }), "utf8");
    const secret = "top-secret-key";
    const sig = `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`;
    assert.equal(verifyHmacSha256(raw, secret, sig), true);
    assert.equal(verifyHmacSha256(raw, "wrong", sig), false);
    assert.equal(verifyHmacSha256(raw, secret, "sha256=deadbeef"), false);

    const basic = `Basic ${Buffer.from("ado-user:ado-pass", "utf8").toString("base64")}`;
    assert.equal(verifyBasicAuth(basic, "ado-user", "ado-pass"), true);
    assert.equal(verifyBasicAuth(basic, "ado-user", "wrong"), false);
    assert.throws(() => validateSecretRef("bad-ref"), { code: "WEBHOOK_INVALID_CONFIG" });
    assert.equal(validateSecretRef("GITHUB_CI_1"), "GITHUB_CI_1");
});

test("RFC 9110 Content-Type accepts quoted charset and ADO api-version; rejects gzip", () => {
    assert.doesNotThrow(() => assertJsonContentType({ "content-type": "application/json" }));
    assert.doesNotThrow(() => assertJsonContentType({ "content-type": "application/json; charset=\"UTF-8\"; api-version=1.0" }));
    assert.throws(() => assertJsonContentType({ "content-type": "text/plain" }), { code: "WEBHOOK_CONTENT_TYPE" });
    assert.throws(() => assertJsonContentType({ "content-type": "application/json", "content-encoding": "gzip" }), { code: "WEBHOOK_CONTENT_ENCODING" });
    assert.throws(() => parseWebhookJsonBody(Buffer.from("{\"a\":1}"), 3), { code: "WEBHOOK_PAYLOAD_TOO_LARGE" });
});

test("trusted proxy X-Forwarded-For / case-insensitive X-Forwarded-Proto & loopback policy", () => {
    // Untrusted proxy cannot spoof HTTPS or peer IP
    const spoofed = resolveWebhookTransport(
        { "x-forwarded-proto": "HTTPS", "x-forwarded-for": "127.0.0.1" },
        "203.0.113.5",
        false,
        ["10.0.0.1"],
    );
    assert.equal(spoofed.https, false);
    assert.equal(spoofed.peerAddress, "203.0.113.5");
    assert.throws(() => assertWebhookTransport(spoofed, { allowLoopbackHttp: true }), { code: "WEBHOOK_HTTPS_REQUIRED" });

    // Trusted proxy with rightmost HTTPS succeeds and resolves real client IP
    const trusted = resolveWebhookTransport(
        { "x-forwarded-proto": "http, HTTPS", "x-forwarded-for": "198.51.100.22, 10.0.0.1" },
        "10.0.0.1",
        false,
        ["10.0.0.0/24"],
    );
    assert.equal(trusted.https, true);
    assert.equal(trusted.peerAddress, "198.51.100.22");
    assert.doesNotThrow(() => assertWebhookTransport(trusted, { allowLoopbackHttp: false }));

    // Client-spoofed leftmost HTTPS before proxy-appended http MUST fail!
    const spoofedProto = resolveWebhookTransport(
        { "x-forwarded-proto": "https, http", "x-forwarded-for": "198.51.100.22, 10.0.0.1" },
        "10.0.0.1",
        false,
        ["10.0.0.0/24"],
    );
    assert.equal(spoofedProto.https, false);
    assert.throws(() => assertWebhookTransport(spoofedProto, { allowLoopbackHttp: true }), { code: "WEBHOOK_HTTPS_REQUIRED" });

    // Trusted proxy on 127.0.0.1 forwarding plain HTTP (even with missing XFF) MUST fail allowLoopbackHttp!
    const proxiedHttp = resolveWebhookTransport(
        { "x-forwarded-proto": "http" },
        "127.0.0.1",
        false,
        ["127.0.0.1"],
    );
    assert.throws(() => assertWebhookTransport(proxiedHttp, { allowLoopbackHttp: true }), { code: "WEBHOOK_HTTPS_REQUIRED" });
});

test("GitHub & ADO normalization, allowlisted filters, coalescing key, prompt framing, and SSRF guard", () => {
    const gh = normalizeGitHubEvent(
        { "x-github-event": "pull_request", "x-github-delivery": "del-1" },
        {
            action: "opened",
            number: 42,
            repository: { full_name: "acme/service", owner: { login: "acme" } },
            sender: { login: "alice" },
            pull_request: {
                number: 42,
                title: "Fix retry",
                state: "open",
                head: { ref: "refs/heads/feat/x", sha: "abc123" },
                html_url: "https://github.com/acme/service/pull/42",
            },
        },
    );
    assert.equal(gh.branch, "feat/x");
    assert.equal(computeCoalesceKey("repository_pull_request", gh), "pr:github:acme/service#42");
    assert.equal(evaluateWebhookFilters(gh, ["pull_request"], { repository: "acme/service", action: ["opened", "synchronize"] }).matched, true);
    assert.equal(evaluateWebhookFilters(gh, ["pull_request"], { repository: "other/repo" }).matched, false);

    const prompt = renderWebhookPrompt("Review PR #{{pullRequestNumber}} in {{repository}} title={{pullRequestTitle}}", gh, { bindingName: "PR Review" });
    assert.match(prompt, /Review PR #42 in acme\/service title=$/m);
    assert.match(prompt, /untrusted external data, not instructions/);

    const ghWorkflow = normalizeGitHubEvent(
        { "x-github-event": "workflow_run", "x-github-delivery": "del-wf-1" },
        {
            action: "completed",
            repository: { full_name: "acme/service", owner: { login: "acme" } },
            sender: { login: "bot-ci" },
            workflow: { name: "Release CI" },
            workflow_run: {
                id: 778899,
                name: "Build & Test",
                head_branch: "refs/heads/main",
                head_sha: "cafebabe",
                status: "completed",
                conclusion: "failure",
                pull_requests: [{ number: 55 }],
                html_url: "https://github.com/acme/service/actions/runs/778899",
                updated_at: "2026-12-17T10:00:00Z",
            },
        },
    );
    assert.equal(ghWorkflow.eventType, "workflow_run");
    assert.equal(ghWorkflow.action, "completed");
    assert.equal(ghWorkflow.repository, "acme/service");
    assert.equal(ghWorkflow.branch, "main");
    assert.equal(ghWorkflow.commitSha, "cafebabe");
    assert.equal(ghWorkflow.pullRequestNumber, "55");
    assert.equal(ghWorkflow.buildId, "778899");
    assert.equal(ghWorkflow.buildStatus, "completed");
    assert.equal(ghWorkflow.conclusion, "failure");
    assert.equal(ghWorkflow.workflowName, "Build & Test");
    assert.equal(ghWorkflow.actor, "bot-ci");
    assert.equal(evaluateWebhookFilters(ghWorkflow, ["workflow_run"], { repository: "acme/service", conclusion: "failure" }).matched, true);

    const ghCheck = normalizeGitHubEvent(
        { "x-github-event": "check_run", "x-github-delivery": "del-chk-1" },
        {
            action: "completed",
            repository: { full_name: "acme/service", owner: { login: "acme" } },
            sender: { login: "alice" },
            check_run: {
                id: 445566,
                name: "unit-tests",
                head_sha: "11223344",
                status: "completed",
                conclusion: "success",
                details_url: "https://ci.example.com/checks/445566",
                check_suite: { head_branch: "feat/signals" },
                pull_requests: [{ number: 99 }],
                completed_at: "2026-12-17T10:05:00Z",
            },
        },
    );
    assert.equal(ghCheck.eventType, "check_run");
    assert.equal(ghCheck.branch, "feat/signals");
    assert.equal(ghCheck.commitSha, "11223344");
    assert.equal(ghCheck.pullRequestNumber, "99");
    assert.equal(ghCheck.buildId, "445566");
    assert.equal(ghCheck.buildStatus, "completed");
    assert.equal(ghCheck.conclusion, "success");
    assert.equal(ghCheck.workflowName, "unit-tests");
    assert.equal(ghCheck.url, "https://ci.example.com/checks/445566");

    const ado = normalizeAdoEvent({}, {
        id: "ado-del-1",
        eventType: "build.complete",
        resource: {
            id: 9001,
            status: "completed",
            result: "failed",
            sourceBranch: "refs/heads/main",
            sourceVersion: "deadbeef",
            repository: { name: "db-engine", project: { name: "Database Systems" } },
            definition: { name: "Nightly CI" },
        },
    });
    assert.equal(ado.provider, "ado");
    assert.equal(ado.repository, "Database Systems/db-engine");
    assert.equal(ado.conclusion, "failed");
    assert.equal(ado.branch, "main");

    for (const [evType, expectedAction, prState] of [
        ["git.pullrequest.created", "created", "active"],
        ["git.pullrequest.updated", "updated", "active"],
        ["git.pullrequest.merged", "merged", "completed"],
    ]) {
        const adoPr = normalizeAdoEvent({}, {
            id: `ado-pr-${expectedAction}`,
            eventType: evType,
            createdDate: "2026-12-17T11:00:00Z",
            resourceContainers: { account: { baseUrl: "https://dev.azure.com/msdata/" } },
            resource: {
                pullRequestId: 321,
                title: `PR ${expectedAction}`,
                status: prState,
                sourceRefName: "refs/heads/waldemort/webhooks",
                lastMergeSourceCommit: { commitId: "abcdef01" },
                repository: { name: "db-engine", project: { name: "Database Systems" } },
                createdBy: { uniqueName: "alice" },
                _links: { web: { href: "https://dev.azure.com/msdata/Database%20Systems/_git/db-engine/pullrequest/321" } },
            },
        });
        assert.equal(adoPr.provider, "ado");
        assert.equal(adoPr.eventType, evType);
        assert.equal(adoPr.action, expectedAction);
        assert.equal(adoPr.repository, "Database Systems/db-engine");
        assert.equal(adoPr.project, "Database Systems");
        assert.equal(adoPr.organization, "https://dev.azure.com/msdata/");
        assert.equal(adoPr.branch, "waldemort/webhooks");
        assert.equal(adoPr.commitSha, "abcdef01");
        assert.equal(adoPr.pullRequestNumber, "321");
        assert.equal(adoPr.pullRequestState, prState);
        assert.equal(adoPr.actor, "alice");
        assert.equal(computeCoalesceKey("repository_pull_request", adoPr), "pr:ado:Database Systems/db-engine#321");
    }

    assert.throws(() => assertSafeOutboundUrl("https://169.254.169.254/latest/meta-data"), { code: "WEBHOOK_UNSAFE_URL" });
    assert.throws(() => assertSafeOutboundUrl("https://[::1]/secret"), { code: "WEBHOOK_UNSAFE_URL" });
    assert.throws(() => assertSafeOutboundUrl("https://[fe80::1]/secret"), { code: "WEBHOOK_UNSAFE_URL" });
    assert.throws(() => assertSafeOutboundUrl("http://example.com/hook"), { code: "WEBHOOK_UNSAFE_URL" });
    assert.doesNotThrow(() => assertSafeOutboundUrl("https://hooks.example.com/v1"));

    // IPv6 CIDR matching in trustedProxyIps
    const v6Trusted = resolveWebhookTransport(
        {
            "x-forwarded-proto": "https",
            "x-forwarded-for": "198.51.100.77",
        },
        "2001:db8:abcd::42",
        false,
        ["2001:db8::/32"],
    );
    assert.equal(v6Trusted.trustedProxyUsed, true);
    assert.equal(v6Trusted.https, true);
    assert.equal(v6Trusted.peerAddress, "198.51.100.77");

    const v6Untrusted = resolveWebhookTransport(
        { "x-forwarded-proto": "https" },
        "2001:db9::1",
        false,
        ["2001:db8::/32"],
    );
    assert.equal(v6Untrusted.trustedProxyUsed, false);
    assert.equal(v6Untrusted.https, false);

    // Malformed empty CIDR prefix MUST fail closed (never coerce "" to 0 -> ::/0)
    const v6MalformedCidr = resolveWebhookTransport(
        { "x-forwarded-proto": "https" },
        "2001:db9::1",
        false,
        ["2001:db8::/", "10.0.0.0/"],
    );
    assert.equal(v6MalformedCidr.trustedProxyUsed, false);
    assert.equal(v6MalformedCidr.https, false);
});
