/**
 * START-ID (item 6), T13 (ruling R1 = A): `pilotswarm sessions create [--identity <name>]` — its local argv checks.
 * A repeated --identity, a missing value, a malformed name, a retired --identity-mode and any other identity spelling
 * exit 2 with the spec's envelope on stderr, before any request; omission sends no selector; one name is passed
 * unchanged. (The create itself goes through the signed-in web client; that part waits for the transport.)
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
