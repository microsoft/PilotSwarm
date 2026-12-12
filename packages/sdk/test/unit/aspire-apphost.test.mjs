import test from "node:test";
import assert from "node:assert/strict";
import { sourceStamp } from "../../../../tools/PilotSwarm.AppHost/build.mjs";
import {
    DEFAULT_WORKSPACE_REPOS, NON_USER_AZURE_CREDENTIAL_SETTINGS, defaultMachineName, resolveEntraUser, resolveMode, resolveWorkspaces, validateParameters,
} from "../../../../tools/PilotSwarm.AppHost/database-mode.mjs";

test("the mode defaults to local and never provisions a cloud database", () => {
    assert.deepEqual(resolveMode({}, {}), { kind: "local", database: "container" });
    assert.throws(() => resolveMode({ mode: "cloud" }), /aspire secret set PilotSwarm:Mode/);
    assert.throws(() => resolveMode({ mode: "horizondb" }), /local or remote/);
});
test("local mode uses the Aspire container, or a loopback database without Docker", () => {
    assert.deepEqual(resolveMode({ mode: "local" }, {}), { kind: "local", database: "container" });
    assert.deepEqual(resolveMode({ mode: "local" }, { ConnectionStrings__pilotswarm: "postgresql://u:p@127.0.0.1:5432/db" }),
        { kind: "local", database: "connection-string" });
    assert.throws(() => resolveMode({ mode: "local" }, { ConnectionStrings__pilotswarm: "postgresql://u:p@db.example.com/db" }), /loopback/);
    assert.match(validateParameters({localDatabaseUrl: "postgresql://localhost/db?host=example.org"})[0], /loopback/);
});

test("remote can use developer sign-in, a separate orchestration password, or password auth without Azure", () => {
    assert.deepEqual(resolveMode({ mode: "remote" }, {}), { kind: "remote", auth: "entra", duroxideAuth: "entra" });
    assert.equal(resolveMode({ mode: "remote", duroxideAuth: "password" }, {}).duroxideAuth, "password");
    assert.deepEqual(resolveMode({ mode: "remote", remoteAuth: "password" }, {}), { kind: "remote", auth: "password", duroxideAuth: "password" });
    assert.throws(() => resolveMode({ mode: "remote", duroxideAuth: "token" }, {}), /entra or password/);
    assert.throws(() => resolveMode({ mode: "remote", remoteAuth: "password", duroxideAuth: "entra" }), /same credentials/);
});

test("the settings check names each invalid parameter and defaults come from this machine and sign-in", () => {
    assert.deepEqual(validateParameters({ machineName: "laptop" }), []);
    const errors = validateParameters({ machineName: "My-Laptop" });
    assert.match(errors[0], /^machine-name: .*lowercase/);
    assert.match(validateParameters({ machineName: " laptop " })[0], /machine-name/);
    assert.equal(defaultMachineName("DEV-Box.01"), "dev_box_01");
    assert.equal(defaultMachineName("7lab"), "m_7lab");
});

test("the remote URL requires TLS and carries no user, password or other parameters", () => {
    const url = (value) => validateParameters({ remoteDatabaseUrl: value });
    assert.deepEqual(url("postgresql://server.example.com:5432/pilotswarm?sslmode=require"), []);
    assert.match(url("postgresql://server.example.com/pilotswarm")[0], /sslmode/);
    assert.match(url("postgresql://server.example.com/?sslmode=require")[0], /database/);
    assert.match(url("postgresql://server.example.com/pilotswarm?sslmode=disable")[0], /sslmode/);
    assert.match(url("postgresql://me:pw@server.example.com/pilotswarm?sslmode=require")[0], /user or password/);
    assert.match(url("postgresql://server.example.com/db?sslmode=require&options=x")[0], /no other parameters/);
    assert.match(url("postgresql://server.example.com/db?sslmode=require&sslmode=disable")[0], /no other parameters/);
    const secret = "postgresql://user:example@db.example.invalid/dev?sslmode=require";
    assert.deepEqual(validateParameters({ remoteDatabaseUrl: secret, auth: "password" }), []);
    assert.deepEqual(validateParameters({ duroxideDatabaseUrl: secret }), []);
    assert.match(validateParameters({ duroxideDatabaseUrl: "postgresql://db.example.invalid/dev?sslmode=require" })[0], /user and password/);
    assert.doesNotMatch(validateParameters({ duroxideDatabaseUrl: secret.replace("require", "disable") })[0], /example/);
});
test("Entra sign-in uses only a signed-in Azure CLI user and checks it can get a database token", () => {
    const calls = [];
    const user = resolveEntraUser((args) => {
        calls.push(args.slice(0, 2).join(" "));
        return args[1] === "show" ? JSON.stringify({ name: "dev@contoso.com", type: "user" }) : "2026-11-29";
    });
    assert.equal(user, "dev@contoso.com");
    assert.deepEqual(calls, ["account show", "account get-access-token"]);
    assert.throws(() => resolveEntraUser(() => JSON.stringify({ name: "systemAssignedIdentity", type: "servicePrincipal" })), /service principal or managed identity/);
    assert.throws(() => resolveEntraUser(() => "not json"), /az login/);
});

test("never blanks App Service identity settings, which break duroxide's Entra credential chain when set but empty", () => {
    for (const name of ["MSI_ENDPOINT", "MSI_SECRET", "IDENTITY_ENDPOINT", "IDENTITY_HEADER"]) {
        assert.ok(!NON_USER_AZURE_CREDENTIAL_SETTINGS.includes(name), name);
    }
    assert.ok(NON_USER_AZURE_CREDENTIAL_SETTINGS.includes("AZURE_CLIENT_SECRET"));
});

test("the build cache notices added, deleted and edited inputs, not Git listing order", () => {
    const files = { a: { size: 4, mtimeMs: 15 }, b: { size: 3, mtimeMs: 5 } };
    const stamp = (...names) => sourceStamp(names, name => files[name]);
    const before = stamp("a", "b");
    assert.equal(stamp("b", "a"), before);
    assert.notEqual(stamp("a"), before);
    files.b.mtimeMs++;
    assert.notEqual(stamp("a", "b"), before);
    delete files.b;
    assert.equal(stamp("a", "b"), stamp("a"));
});
test("workspaces require opt-in and accept only sandboxed repos", () => {
    assert.deepEqual(resolveWorkspaces({}), { enabled: false });
    assert.deepEqual(resolveWorkspaces({workspaces: "on"}), { enabled: true, repos: DEFAULT_WORKSPACE_REPOS });
    assert.deepEqual(resolveWorkspaces({ workspaces: "OFF" }), { enabled: false });
    const mine = { mine: { upstream: "Q:/src/mine", sandbox: true, adopt: { skills: true } } };
    const configured = workspaceRepos => resolveWorkspaces({workspaces: "on", workspaceRepos});
    assert.deepEqual(configured(JSON.stringify(mine)).repos, mine);
    assert.throws(() => resolveWorkspaces({ workspaces: "maybe" }), /on or off/);
    assert.throws(() => configured("{not json"), /must be JSON/);
    assert.throws(() => configured("{}"), /at least one repo/);
    assert.throws(() => configured(JSON.stringify({ x: { upstream: "u" } })), /sandbox/);
    assert.throws(() => configured(JSON.stringify({ x: { upstream: "u", sandbox: true, remote: "r" } })), /sandbox/);
    assert.throws(() => configured(JSON.stringify({ "../x": { upstream: "u", sandbox: true } })), /valid repo name/);
});