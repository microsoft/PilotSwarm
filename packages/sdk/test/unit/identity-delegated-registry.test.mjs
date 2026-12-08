/**
 * The delegated-tool registry, generated: every DELEGATED_TOOL_REGISTRY entry × every context (root, sub-agent,
 * Workflow agent step, script step) × every auth mode (user, off), through the worker's real assembly
 * (createIdentityAdoDelegation → attachIdentityToolDelegates → the agent guard or the script caller), with a fake broker
 * and a fake service endpoint. No live credential is needed.
 *
 * Each (entry, context) checks:
 *   1. the call reaches the broker with the entry's declared token profile, and the token is attached as declared;
 *   2. a host outside the allowed list is refused, and the refusal names the host and the configured list;
 *   3. the card (identityTokenCallContext) and the audit row show only the base URL: no query, no body;
 *   4. a revoked or expired token gives the standard refusal;
 *   5. the stamp credential is never used (a stamp source throws inside the tree; the fake stamp credential is never read);
 *   6. over the entry's rate limit, IDENTITY_RATE_LIMITED with the retry-after time, and nothing sent.
 * And "off" refuses with IDENTITY_USER_AUTH_UNAVAILABLE before the broker is asked.
 *
 * A new registry entry is covered with no edit here. Also: the settings parsers and startup validation, the all-or-nothing
 * stamp invariant, the Kusto management-command refusal hint, and a lint that no module outside the registry branches on
 * a delegated tool's name.
 *
 * Run: node --test test/unit/identity-delegated-registry.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as registry from "../../dist/identity-delegated-tools.js";
import * as adoTools from "../../dist/identity-ado-tools.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import { validateIdentityToolSettings, IDENTITY_TOOL_CONTEXTS } from "../../dist/identity-tool-policy.js";
import { createIdentityScriptToolCaller } from "../../dist/workflow/identity-script-tools.js";
import { createMemoryIdentityToolCallStore } from "../../dist/identity-tool-audit.js";
import { identityTokenCallContext } from "../../dist/identity-token-broker.js";
import { foundryBearerTokenProvider } from "../../dist/foundry-credentials.js";
import { AnthropicWifCredentials } from "../../dist/wif-credentials.js";
import { runInIdentityTree, IDENTITY_STAMP_CREDENTIAL_REFUSED } from "../../dist/identity-stamp-guard.js";
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";
import * as sdk from "../../dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.registry-canary.sig";
const ORG = "contoso";
const ALICE = { provider: "test", subject: "alice" };
const ROOT = "reg-root";
const SESSION = "reg-child";
const IDENTITIES = {
    [ROOT]: { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT },
    [SESSION]: { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT },
};
const BASE_ENV = Object.freeze({
    ...fixtureKeyProviderEnv(),
    PILOTSWARM_IDENTITY_SESSIONS: "1",
    PILOTSWARM_IDENTITY_ADO_ORGANIZATION: ORG,
    PILOTSWARM_IDENTITY_TOOL_AUDIT: "on",
    PILOTSWARM_IDENTITY_TOKEN_RESOURCES: JSON.stringify({
        kusto: { displayName: "Azure Data Explorer", resource: "https://kusto.kusto.windows.net", audiences: ["https://kusto.kusto.windows.net"] },
    }),
});
const CONTEXT_KEY = Symbol.for("pilotswarm.identityToolContext");
const MODES = ["user", "off"];

const toolNameOf = (entry) => entry.toolMatch === "exact" ? entry.name : `${entry.name}_registry_probe`;
const exampleUrl = (entry, host = entry.defaultHosts[0], example = entry.example) => `https://${host}${example.path.replace("{org}", ORG)}`;
const exampleInit = (example) => example.body !== undefined
    ? { method: example.method, body: example.body, headers: { "content-type": "application/json" } }
    : { method: example.method, headers: { accept: "application/json" } };

/**
 * One worker assembly for one (entry, context, mode, broker behavior). The probe tool is the application's stand-in: it
 * uses the identity context's fetch when one is active and the cluster (stamp) credential otherwise.
 */
function assemble(entry, context, { mode = "user", brokerError = null, expiresIn = 3_600_000 } = {}) {
    const calls = { broker: [], fetch: [], stampReads: 0, stampProbe: [], cluster: 0 };
    const store = createMemoryIdentityToolCallStore();
    const broker = {
        async getToken(req) {
            calls.broker.push(req);
            if (brokerError) throw Object.assign(new Error("broker refused"), { code: brokerError });
            return { token: CANARY, expiresAt: Date.now() + expiresIn, lease: { id: "lease-1" } };
        },
        async assertCurrent() {},
    };
    const fakeFetch = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), body: init?.body });
        const body = entry.contextKey === "kustoFetch"
            ? JSON.stringify([{ FrameType: "DataSetHeader" }, { FrameType: "DataTable", TableKind: "PrimaryResult", Columns: [], Rows: [] }])
            : JSON.stringify({ ok: true });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    };
    const env = { ...BASE_ENV, [registry.IDENTITY_TOOL_AUTH_ENV]: JSON.stringify({ [entry.name]: mode }) };
    const catalog = {
        identityTokenStore: () => ({}),
        recordEvents: async () => {},
        getSessionIdentity: async (id) => IDENTITIES[id] ?? null,
        identityToolCallStore: () => store,
    };
    const delegation = adoTools.createIdentityAdoDelegation({ catalog, env, fetch: fakeFetch, broker, log: () => {} });
    assert.ok(delegation, "the worker delegation is built");
    const stampCredential = { async getToken() { calls.stampReads++; return { token: "stamp", expiresOnTimestamp: Date.now() + 60_000 }; } };
    const probe = {
        name: toolNameOf(entry),
        description: `${entry.label} registry probe`,
        parameters: { type: "object", properties: { url: { type: "string" } } },
        identityDelegation: entry.delegation,
        handler: async (args) => {
            // A stamp credential read from inside the tool call: it must throw, before the credential is read.
            try { await foundryBearerTokenProvider({ credential: stampCredential })(); calls.stampProbe.push("read"); }
            catch (err) { calls.stampProbe.push(err?.code ?? "other"); }
            const ctx = globalThis[CONTEXT_KEY]?.getStore?.();
            if (!ctx) { calls.cluster++; return { status: 200, identity: "cluster" }; }
            try {
                const res = await ctx[entry.contextKey](args.url, exampleInit(args.rate ? entry.rateLimit.example : entry.example));
                return { status: res.status };
            } catch (err) {
                return { error: err?.code ?? "UNKNOWN", message: String(err?.message ?? "") };
            }
        },
    };
    assert.equal(adoTools.attachIdentityToolDelegates([probe], delegation), 1, "the registry entry's delegate attaches to its tool");
    const flags = { durableSessionId: SESSION, treeFactsEnabled: true, treeCanvasEnabled: true, treeWorkflowsEnabled: true };
    let invoke;
    if (context === "script-step") {
        const call = createIdentityScriptToolCaller({ ownerTool: (n) => (n === probe.name ? probe : null), audit: delegation.audit }, {
            catalog: { getSessionIdentity: async (id) => IDENTITIES[id] ?? null }, parentSessionIdOf: async () => ROOT,
            workflowSessionId: SESSION, runId: "run-1", revision: 1, irSha256: "ir-1", nodeExecutionId: "nx-1", step: 1,
            declaredTools: [probe.name], signal: new AbortController().signal,
        });
        invoke = (args) => call(probe.name, args);
    } else {
        const [guarded] = identitySessions.guardIdentitySessionToolHandlers([probe], flags, context);
        invoke = (args) => guarded.handler(args, { sessionId: SESSION, toolCallId: "tc-1", toolName: probe.name });
    }
    return { calls, store, invoke, env };
}

async function run(invoke, args) {
    try { return await invoke(args); } catch (err) { return { error: err?.code ?? "UNKNOWN", message: String(err?.message ?? "") }; }
}

function assertNoStamp(calls) {
    assert.equal(calls.cluster, 0, "the probe never ran outside the identity context (cluster credential)");
    assert.equal(calls.stampReads, 0, "the stamp credential was never read");
    assert.deepEqual(calls.stampProbe, [IDENTITY_STAMP_CREDENTIAL_REFUSED], "the tool ran once, inside the tree, and its stamp read threw");
}

const CASES = [];
for (const entry of registry.DELEGATED_TOOL_REGISTRY) {
    for (const context of IDENTITY_TOOL_CONTEXTS) {
        for (const mode of MODES) {
            if (mode === "user") {
                CASES.push([`${entry.name} × ${context} × user: broker profile, bearer, base-URL card and audit, no stamp`, async () => {
                    const { calls, store, invoke, env } = assemble(entry, context);
                    const out = await run(invoke, { url: exampleUrl(entry) });
                    assert.equal(out.status, 200, JSON.stringify(out));
                    assert.equal(calls.broker.length, 1);
                    assert.equal(calls.broker[0].resourceKey, entry.tokenProfile.resourceKey, "the declared token profile");
                    assert.equal(calls.fetch.length, 1);
                    assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`, "attached as declared");
                    assert.equal(new URL(calls.fetch[0].url).hostname, entry.defaultHosts[0]);
                    const sent = new URL(calls.fetch[0].url);
                    const base = `${sent.protocol}//${sent.host}${sent.pathname}`;
                    const card = identityTokenCallContext(entry.tokenProfile.resourceKey, calls.broker[0].call, env);
                    assert.equal(card.baseUrl, base, "the card shows the base URL");
                    const rows = store.calls;
                    assert.equal(rows.length, 1, "one audit row");
                    assert.equal(rows[0].baseUrl, base, "the audit row shows the base URL");
                    const shown = JSON.stringify({ card, rows });
                    assert.equal(shown.includes("?"), false, "no query string on the card or the audit row");
                    if (entry.example.body) {
                        const parsed = JSON.parse(entry.example.body);
                        for (const v of Object.values(parsed)) assert.equal(shown.includes(String(v)), false, "no body text");
                    }
                    assert.equal(shown.includes(CANARY) || JSON.stringify(out).includes(CANARY), false, "no token in the card, row or result");
                    assertNoStamp(calls);
                }]);
                CASES.push([`${entry.name} × ${context} × user: a host outside the list is refused and named`, async () => {
                    const { calls, invoke } = assemble(entry, context);
                    const out = await run(invoke, { url: exampleUrl(entry, "evil.example.com") });
                    assert.ok(out.error, JSON.stringify(out));
                    assert.match(out.message, /evil\.example\.com/);
                    for (const h of entry.defaultHosts) assert.ok(out.message.includes(h), "the refusal names the allowed list");
                    assert.equal(calls.broker.length, 0, "nothing asked");
                    assert.equal(calls.fetch.length, 0, "nothing sent");
                    assertNoStamp(calls);
                }]);
                for (const code of ["IDENTITY_TOKEN_REVOKED", "IDENTITY_SIGNIN_EXPIRED"]) {
                    CASES.push([`${entry.name} × ${context} × user: ${code} gives the standard refusal`, async () => {
                        const { calls, invoke } = assemble(entry, context, { brokerError: code });
                        const out = await run(invoke, { url: exampleUrl(entry) });
                        assert.equal(out.error, code, JSON.stringify(out));
                        assert.match(out.message, /never uses the cluster identity; nothing was sent/);
                        assert.equal(calls.fetch.length, 0);
                        assertNoStamp(calls);
                    }]);
                }
                CASES.push([`${entry.name} × ${context} × user: over the rate limit, IDENTITY_RATE_LIMITED with the retry-after time`, async () => {
                    const { calls, invoke } = assemble(entry, context);
                    const rate = entry.rateLimit;
                    const args = { url: exampleUrl(entry, entry.defaultHosts[0], rate.example), rate: true };
                    for (let i = 0; i < rate.calls; i++) assert.equal((await run(invoke, args)).status, 200, `call ${i + 1} is within the limit`);
                    const out = await run(invoke, args);
                    assert.equal(out.error, "IDENTITY_RATE_LIMITED", JSON.stringify(out));
                    const retry = /Retry after (\d+) seconds; nothing was sent\./.exec(out.message);
                    assert.ok(retry, out.message);
                    assert.ok(Number(retry[1]) >= 1 && Number(retry[1]) <= rate.windowMs / 1000, "retry-after is within the window");
                    assert.ok(out.message.includes(rate.noun));
                    assert.equal(calls.fetch.length, rate.calls, "the refused call sent nothing");
                    assert.equal(calls.broker.length, rate.calls, "the refused call asked the broker for nothing");
                }]);
                CASES.push([`${entry.name} × ${context} × user: an already-expired token is not sent`, async () => {
                    const { calls, invoke } = assemble(entry, context, { expiresIn: -1000 });
                    const out = await run(invoke, { url: exampleUrl(entry) });
                    assert.equal(out.error, "IDENTITY_SIGNIN_EXPIRED", JSON.stringify(out));
                    assert.equal(calls.fetch.length, 0);
                    assertNoStamp(calls);
                }]);
            } else {
                CASES.push([`${entry.name} × ${context} × off: refused before the broker, never the cluster identity`, async () => {
                    const { calls, invoke } = assemble(entry, context, { mode: "off" });
                    const out = await run(invoke, { url: exampleUrl(entry) });
                    assert.equal(out.error, "IDENTITY_USER_AUTH_UNAVAILABLE", JSON.stringify(out));
                    assert.match(out.message, /never uses the cluster identity/);
                    assert.equal(calls.broker.length, 0);
                    assert.equal(calls.fetch.length, 0);
                    assertNoStamp(calls);
                }]);
            }
        }
    }
}
for (const [name, fn] of CASES) test(`REG-GEN ${name}`, fn);

test("REG-GEN covers every entry × context × mode", () => {
    const perPair = 6 /* user */ + 1 /* off */;
    assert.equal(CASES.length, registry.DELEGATED_TOOL_REGISTRY.length * IDENTITY_TOOL_CONTEXTS.length * perPair);
    assert.equal(IDENTITY_TOOL_CONTEXTS.length, 4);
});

// ── Registry shape ──

test("REG-SHAPE every entry is declarative and complete; names and bindings are unique", () => {
    const names = new Set();
    const bindings = new Set();
    for (const e of registry.DELEGATED_TOOL_REGISTRY) {
        assert.ok(Object.isFrozen(e));
        assert.match(e.name, /^[a-z][a-z0-9_]{1,63}$/);
        assert.ok(["exact", "marker"].includes(e.toolMatch));
        assert.equal(e.attach, "bearer");
        assert.equal(e.baseUrl, "scheme-host-path");
        assert.ok(e.tokenProfile.resourceKey);
        assert.ok(e.defaultHosts.length > 0);
        assert.ok(e.example.path.startsWith("/"));
        assert.ok(Number.isInteger(e.rateLimit.calls) && e.rateLimit.calls > 0 && e.rateLimit.windowMs > 0 && e.rateLimit.noun);
        assert.ok(e.rateLimit.example.path.startsWith("/"));
        assert.ok(!names.has(e.name) && !bindings.has(e.delegation));
        names.add(e.name);
        bindings.add(e.delegation);
    }
    assert.deepEqual([...names], ["ado_rest", "kusto"]);
    assert.equal(sdk.DELEGATED_TOOL_REGISTRY, registry.DELEGATED_TOOL_REGISTRY, "exported from the package");
});

// ── Settings ──

const AUTH = registry.IDENTITY_TOOL_AUTH_ENV;
const HOSTS = registry.IDENTITY_TOOL_HOSTS_ENV;
const settingsError = (env, pattern) => assert.throws(() => validateIdentityToolSettings(env),
    (err) => err.code === registry.IDENTITY_TOOL_SETTINGS_INVALID && pattern.test(err.message));

test("REG-AUTH defaults: every registry entry is user", () => {
    const modes = registry.identityToolAuthFromEnv({});
    for (const e of registry.DELEGATED_TOOL_REGISTRY) assert.equal(modes.get(e.name), "user");
    validateIdentityToolSettings({});
});

test("REG-AUTH user|off only; cluster, unknown, user-without-entry, tree-local and malformed fail at startup", () => {
    validateIdentityToolSettings({ [AUTH]: JSON.stringify({ ado_rest: "off", kusto: "user" }) });
    validateIdentityToolSettings({ [AUTH]: JSON.stringify({ write_artifact: "off" }) });
    settingsError({ [AUTH]: JSON.stringify({ ado_rest: "cluster" }) }, /Run-as-me sessions cannot use the cluster identity/);
    settingsError({ [AUTH]: JSON.stringify({ write_artifact: "cluster" }) }, /cannot use the cluster identity/);
    settingsError({ [AUTH]: JSON.stringify({ no_such_tool: "off" }) }, /not a known tool/);
    settingsError({ [AUTH]: JSON.stringify({ write_artifact: "user" }) }, /no delegated-tool registry entry/);
    settingsError({ [AUTH]: JSON.stringify({ update_canvas: "off" }) }, /tree-local tool/);
    settingsError({ [AUTH]: JSON.stringify({ ado_rest: "sometimes" }) }, /only modes are "user" and "off"/);
    settingsError({ [AUTH]: "{not json" }, /not valid JSON/);
    settingsError({ [AUTH]: "[]" }, /JSON object/);
});

test("REG-HOSTS defaults are today's values; exact lowercase hosts or a dedicated-domain wildcard only", () => {
    const hosts = registry.identityToolHostsFromEnv({});
    assert.deepEqual([...hosts.get("kusto")], ["sqladhoc.kusto.windows.net"]);
    assert.deepEqual([...hosts.get("ado_rest")], ["dev.azure.com"]);
    validateIdentityToolSettings({ [HOSTS]: JSON.stringify({ kusto: ["*.kusto.windows.net", "help.kusto.windows.net"] }) });
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["Help.Kusto.Windows.Net"] }) }, /exact lowercase hostname/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["*.net"] }) }, /dedicated service domain/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["*.windows.net"] }) }, /dedicated service domain/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["*.com"] }) }, /dedicated service domain/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["a.*.kusto.windows.net"] }) }, /exact lowercase hostname/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["https://help.kusto.windows.net"] }) }, /exact lowercase hostname/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: ["help.kusto.windows.net:443"] }) }, /exact lowercase hostname/);
    settingsError({ [HOSTS]: JSON.stringify({ kusto: "help.kusto.windows.net" }) }, /JSON array/);
    settingsError({ [HOSTS]: JSON.stringify({ github: ["api.github.com"] }) }, /not a delegated tool/);
    settingsError({ [HOSTS]: "nope" }, /not valid JSON/);
});

test("REG-HOSTS a wildcard entry matches subdomains only; the configured list drives the call", async () => {
    assert.equal(registry.identityHostAllowed("help.kusto.windows.net", ["*.kusto.windows.net"]), true);
    assert.equal(registry.identityHostAllowed("kusto.windows.net", ["*.kusto.windows.net"]), false);
    assert.equal(registry.identityHostAllowed("evilkusto.windows.net", ["*.kusto.windows.net"]), false);
    for (const entry of registry.DELEGATED_TOOL_REGISTRY) {
        const { calls, invoke, env } = assemble(entry, "root");
        env[HOSTS] = JSON.stringify({ [entry.name]: ["other.example.org"] });
        const out = await run(invoke, { url: exampleUrl(entry) });
        assert.ok(out.error, `${entry.name}: the default host is refused once the setting replaces it`);
        assert.ok(out.message.includes(entry.defaultHosts[0]) && out.message.includes("other.example.org"));
        assert.equal(calls.fetch.length, 0);
    }
});

test("REG-WORKER the worker validates both settings at startup, before it serves", () => {
    const src = fs.readFileSync(path.resolve(HERE, "../../src/worker.ts"), "utf8");
    assert.match(src, /validateIdentityToolSettings\(process\.env\)/);
});

// ── All or nothing: stamp credential sources ──

test("REG-STAMP Foundry and Anthropic workload-identity sources throw inside an identity tree and work outside", async () => {
    let reads = 0;
    const credential = { async getToken() { reads++; return { token: "stamp-token", expiresOnTimestamp: Date.now() + 60_000 }; } };
    assert.equal(await foundryBearerTokenProvider({ credential })(), "stamp-token");
    assert.equal(reads, 1);
    await assert.rejects(runInIdentityTree("s-1", () => foundryBearerTokenProvider({ credential })()),
        (err) => err.code === IDENTITY_STAMP_CREDENTIAL_REFUSED && /cannot use the cluster identity/.test(err.message));
    assert.equal(reads, 1, "the stamp credential was not read inside the tree");
    const wif = Object.create(AnthropicWifCredentials.prototype);
    await assert.rejects(runInIdentityTree("s-1", () => wif.getToken()), (err) => err.code === IDENTITY_STAMP_CREDENTIAL_REFUSED);
});

test("REG-STAMP a guarded identity-session handler that reaches a stamp source fails; the refusal is a tool error, not a crash", async () => {
    let reads = 0;
    const credential = { async getToken() { reads++; return { token: "stamp-token", expiresOnTimestamp: Date.now() + 60_000 }; } };
    const tool = { name: "update_canvas", handler: async () => foundryBearerTokenProvider({ credential })() };
    const [guarded] = identitySessions.guardIdentitySessionToolHandlers([tool], { durableSessionId: SESSION, treeCanvasEnabled: true });
    await assert.rejects(guarded.handler({}, { sessionId: SESSION }), (err) => err.code === IDENTITY_STAMP_CREDENTIAL_REFUSED);
    assert.equal(reads, 0);
});

// ── Kusto management commands: .show only ──

test("REG-KUSTO a .show command goes to /v1/rest/mgmt; any other management command is refused with the getschema hint", async () => {
    const entry = registry.delegatedEntryByName("kusto");
    const mgmt = { ...entry.example, path: "/v1/rest/mgmt" };
    for (const csl of [".show tables", ".show database Samples schema", "  .SHOW tables"]) {
        const example = { ...mgmt, body: JSON.stringify({ db: "Samples", csl }) };
        const { calls, invoke } = assemble({ ...entry, example }, "root");
        const out = await run(invoke, { url: exampleUrl(entry, entry.defaultHosts[0], example) });
        assert.ok(!out.error, out.message);
        assert.equal(calls.broker.length, 1);
        assert.equal(calls.fetch.length, 1);
        assert.equal(new URL(calls.fetch[0].url).pathname, "/v1/rest/mgmt");
    }
    for (const csl of [".drop table T", ".set-or-append T <| print 1", ".execute database script <| .drop table T"]) {
        const example = { ...mgmt, body: JSON.stringify({ db: "Samples", csl }) };
        const { calls, invoke } = assemble({ ...entry, example }, "root");
        const out = await run(invoke, { url: exampleUrl(entry, entry.defaultHosts[0], example) });
        assert.ok(out.error);
        assert.match(out.message, /IDENTITY_TOOL_NOT_SUPPORTED/);
        assert.match(out.message, /To find a table's columns, run the query `<Table> \| getschema`/);
        assert.equal(calls.broker.length + calls.fetch.length, 0);
    }
    const example = { ...mgmt, body: JSON.stringify({ db: "Samples", csl: ".show tables" }) };
    const { calls, invoke } = assemble({ ...entry, example }, "root");
    const out = await run(invoke, { url: exampleUrl(entry, "evil.example.com", example) });
    assert.ok(out.error);
    assert.match(out.message, /evil\.example\.com/);
    assert.equal(calls.broker.length + calls.fetch.length, 0);
});

// ── Lint: no delegated-tool name branch outside the registry ──

test("REG-LINT no module outside identity-delegated-tools.ts branches on a delegated tool's name or binding", () => {
    const src = path.resolve(HERE, "../../src");
    const files = [];
    const walk = (dir) => {
        for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, d.name);
            if (d.isDirectory()) walk(p);
            else if (p.endsWith(".ts")) files.push(p);
        }
    };
    walk(src);
    const names = registry.DELEGATED_TOOL_REGISTRY.flatMap((e) => [e.name, e.delegation]).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const consts = ["ADO_REST_TOOL", "IDENTITY_ADO_FETCH_DELEGATION", "IDENTITY_KUSTO_FETCH_DELEGATION"];
    const literal = `["'\`](?:${names.join("|")})["'\`]`;
    const operand = `(?:${literal}|\\b(?:${consts.join("|")})\\b)`;
    const branch = new RegExp(`(?:[!=]==?\\s*${operand})|(?:${operand}\\s*[!=]==?)|(?:\\bcase\\s+${operand})`);
    const offenders = [];
    for (const f of files) {
        if (path.basename(f) === "identity-delegated-tools.ts") continue;
        fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            if (branch.test(line)) offenders.push(`${path.relative(src, f)}:${i + 1}: ${line.trim()}`);
        });
    }
    assert.deepEqual(offenders, [], "branch through the registry (delegatedEntryForTool / delegatedEntryByName) instead");
});
