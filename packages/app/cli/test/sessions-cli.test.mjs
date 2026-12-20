/**
 * START-ID (item 6), T13 (ruling R1 = A): `pilotswarm sessions create [--identity <name>]` — its local argv checks.
 * A repeated --identity, a missing value, a malformed name, a retired --identity-mode and any other identity spelling
 * exit 2 with the spec's envelope on stderr, before any request; omission sends no selector; one name is passed
 * unchanged. The create goes through the signed-in web client: an explicit name only on the named create operation.
 *
 * Run: node --test cli/test/sessions-cli.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

const cli = await import("../src/sessions-cli.js").catch(() => ({}));
const fn = (name) => {
    assert.equal(typeof cli[name], "function", `${name} is exported from cli/src/sessions-cli.js`);
    return cli[name];
};

const MIXED = { ok: false, code: "IDENTITY_SELECTOR_CONFLICT", error: "Multiple identity selectors were supplied.", fix: "Send identity alone." };
const MALFORMED = { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "Invalid identity selector.", fix: "Supply a nonempty logical name in identity." };
const RETIRED = { ok: false, code: "IDENTITY_SELECTOR_INVALID", error: "identityMode is not supported.", fix: "Send identity instead." };

test("T13 parse: omission is no selector; one --identity is passed unchanged, in either flag form", () => {
    const parse = fn("parseSessionsCreateArgs");
    assert.deepEqual(parse([]), { ok: true, options: {} });
    assert.deepEqual(parse(["--model", "m", "--title", "t", "--json"]), { ok: true, options: { model: "m", title: "t", json: true } });
    assert.deepEqual(parse(["--identity", "as-me"]), { ok: true, options: { identity: "as-me" } });
    assert.deepEqual(parse(["--identity=as-me"]), { ok: true, options: { identity: "as-me" } });
    assert.deepEqual(parse(["--identity", "user", "--agent", "reader"]), { ok: true, options: { identity: "user", agent: "reader" } }, "a registered name 'user' is an ordinary name");
});

test("T13 parse: duplicate, missing value, malformed, retired and other spellings are refused locally with exit 2 and the spec's envelope", () => {
    const parse = fn("parseSessionsCreateArgs");
    for (const [argv, envelope] of [
        [["--identity", "a", "--identity", "a"], MIXED],
        [["--identity=a", "--identity", "b"], MIXED],
        [["--identity", "a", "--identity-id", "a"], MIXED],
        [["--identity"], MALFORMED],
        [["--identity", "--model", "m"], MALFORMED],
        [["--identity="], MALFORMED],
        [["--identity", "As-Me"], MALFORMED],
        [["--identity", " as-me"], MALFORMED],
        [["--identity", "x".repeat(41)], MALFORMED],
        [["--identity-mode", "user"], RETIRED],
        [["--identity_mode", "user"], RETIRED],
        [["--identity-mode", "user", "--identity", "as-me"], RETIRED],
        [["--identity-name", "as-me"], MALFORMED],
        [["--logical-identity", "as-me"], MALFORMED],
    ]) {
        assert.deepEqual(parse(argv), { ok: false, exitCode: 2, envelope }, argv.join(" "));
    }
});

test("T13 run: a local refusal exits 2, prints the envelope on stderr (JSON with --json), and makes no request", async () => {
    const run = fn("runSessionsCommand");
    for (const json of [false, true]) {
        const out = [];
        const err = [];
        const requests = [];
        const code = await run(["create", "--identity", "a", "--identity", "a", ...(json ? ["--json"] : [])], {
            stdout: (line) => out.push(line), stderr: (line) => err.push(line),
            createSession: async (...a) => { requests.push(a); return { sessionId: "s" }; },
        });
        assert.equal(code, 2);
        assert.deepEqual(requests, [], "no request");
        assert.deepEqual(out, []);
        if (json) assert.deepEqual(JSON.parse(err.join("\n")), MIXED);
        else assert.deepEqual(err, [`${MIXED.code}: ${MIXED.error}`, MIXED.fix]);
    }
});

test("T13 help lists the command and its --identity flag", async () => {
    const run = fn("runSessionsCommand");
    const out = [];
    assert.equal(await run(["--help"], { stdout: (l) => out.push(l), stderr: () => {}, createSession: async () => assert.fail("no request") }), 0);
    const help = out.join("\n");
    assert.match(help, /pilotswarm sessions create/);
    assert.match(help, /--identity <name>/);
});

// ─── T13 against a receiver: the signed-in web client sends --identity only on the named create (T7 for the CLI) ──

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NAMED_ROUTES, ORDINARY_ROUTES, startStubReceiver } from "../../../sdk/test/helpers/stub-receiver.mjs";

const CLI = fileURLToPath(new URL("../bin/cli.js", import.meta.url));

async function runAgainst(stub, argv) {
    const deps = fn("webSessionsDeps")({ apiUrl: stub.url, getAccessToken: async () => null });
    const out = [];
    const err = [];
    const code = await fn("runSessionsCommand")(["create", ...argv], { ...deps, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    return { code, out, err };
}

test("T13/T7 CLI: an old build, 405, 5xx or a wrong echo is exit 1 with 503 IDENTITY_BIND_CHECK_UNAVAILABLE, one request, no reference", async (t) => {
    for (const behavior of ["old-build", "405", "5xx", "echo-absent", "echo-wrong"]) {
        for (const extra of [[], ["--agent", "reader", "--title", "t"]]) {
            const stub = await startStubReceiver({ behavior, echo: "default" });
            t.after(stub.close);
            const got = await runAgainst(stub, ["--identity", "as-me", "--json", ...extra]);
            assert.equal(got.code, 1, `${behavior} ${extra.join(" ")}`);
            assert.equal(JSON.parse(got.err.join("\n")).code, "IDENTITY_BIND_CHECK_UNAVAILABLE", behavior);
            assert.deepEqual(got.out, [], `${behavior}: no reference printed`);
            assert.equal(stub.requests.length, 1, `${behavior}: one request, no fallback or retry`);
            assert.equal(stub.requests[0].path, extra.length ? NAMED_ROUTES.createSessionForAgentWithIdentity : NAMED_ROUTES.createSessionWithIdentity);
        }
    }
});

test("T13/T7 CLI: a compatible route binds exactly --identity and prints the session; omission uses the ordinary route", async (t) => {
    const named = await startStubReceiver({ behavior: "compatible" });
    t.after(named.close);
    const got = await runAgainst(named, ["--identity", "as-me", "--json"]);
    assert.equal(got.code, 0, got.err.join("\n"));
    const printed = JSON.parse(got.out.join("\n"));
    assert.equal(printed.identityId, "as-me");
    assert.match(printed.sessionId, /^stub-/);
    assert.deepEqual(named.requests.map((r) => r.path), [NAMED_ROUTES.createSessionWithIdentity]);
    assert.equal(JSON.parse(named.requests[0].body).identity, "as-me");

    const omitted = await startStubReceiver({ behavior: "old-build", defaultIdentity: "work" });
    t.after(omitted.close);
    const plain = await runAgainst(omitted, []);
    assert.equal(plain.code, 0, plain.err.join("\n"));
    assert.deepEqual(omitted.requests.map((r) => r.path), [ORDINARY_ROUTES.createSession]);
});

test("T13/T7 CLI: a documented identity refusal passes through: exit 1 with its own envelope", async (t) => {
    const stub = await startStubReceiver({ behavior: "identity-refusal" });
    t.after(stub.close);
    const got = await runAgainst(stub, ["--identity", "as-me", "--json"]);
    assert.equal(got.code, 1);
    assert.equal(JSON.parse(got.err.join("\n")).code, "IDENTITY_NOT_BINDABLE");
    assert.equal(stub.requests.length, 1);
});

test("T13 pilotswarm sessions is a registered command: help exits 0, a local refusal exits 2 with no API URL needed", () => {
    const env = { ...process.env, PILOTSWARM_API_URL: "" };
    const help = spawnSync(process.execPath, [CLI, "sessions", "--help"], { encoding: "utf8", env });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /pilotswarm sessions create/);
    const top = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", env });
    assert.match(top.stdout, /pilotswarm sessions create/);
    const refused = spawnSync(process.execPath, [CLI, "sessions", "create", "--identity-mode", "user", "--json"], { encoding: "utf8", env });
    assert.equal(refused.status, 2);
    assert.deepEqual(JSON.parse(refused.stderr.trim()), RETIRED);
    const noUrl = spawnSync(process.execPath, [CLI, "sessions", "create", "--identity", "as-me"], { encoding: "utf8", env });
    assert.equal(noUrl.status, 2, "no API URL: refused locally");
    assert.match(noUrl.stderr, /--api-url/);
});
