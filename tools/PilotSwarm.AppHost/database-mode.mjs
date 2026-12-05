// PilotSwarm mode selection for the local Aspire AppHost. Free of Aspire
// imports so it can be unit-tested with `node --test` and shared with the
// AppHost's settings check.
import { spawnSync } from "node:child_process";
import os from "node:os";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);
const POSTGRES_ENTRA_RESOURCE = "https://ossrdbms-aad.database.windows.net";

/**
 * AppHost configuration read while the AppHost builds its resources, because
 * each one changes which resources exist. Save them once as user secrets with
 * the Aspire CLI, for example `aspire secret set PilotSwarm:Mode remote`.
 */
export const SETTING_KEYS = Object.freeze({
    mode: "PilotSwarm:Mode",
    duroxideAuth: "PilotSwarm:DuroxideAuth",
    remoteAuth: "PilotSwarm:RemoteAuth",
    workspaces: "PilotSwarm:Workspaces",
    workspaceRepos: "PilotSwarm:WorkspaceRepos",
});

/**
 * The repos session workspaces mirror by default: the same two as
 * scripts/local-pilotswarm.sh and the release environment. `adopt` lets a
 * session working in a clone load the repo's agents, skills and instructions.
 */
export const DEFAULT_WORKSPACE_REPOS = Object.freeze({
    duroxide: { upstream: "https://github.com/microsoft/duroxide.git", sandbox: true, adopt: { agents: true, skills: true, instructions: true } },
    tfenv: { upstream: "https://github.com/tfutils/tfenv.git", sandbox: true, adopt: { agents: true, skills: true, instructions: true } },
});

/**
 * Session workspaces: off, or the repos to mirror. Each repo needs an
 * `upstream` (a git URL or local path) and `sandbox: true`: clones push only
 * to a local sandbox remote, never to the upstream.
 */
export function resolveWorkspaces(settings) {
    const enabled = (settings.workspaces || "off").trim().toLowerCase();
    if (enabled === "off") return { enabled: false };
    if (enabled !== "on") throw new Error(`${SETTING_KEYS.workspaces} must be on or off.`);
    let repos = DEFAULT_WORKSPACE_REPOS;
    if (settings.workspaceRepos) {
        try {
            repos = JSON.parse(settings.workspaceRepos);
        } catch {
            throw new Error(`${SETTING_KEYS.workspaceRepos} must be JSON: {"<repo>": {"upstream": "<url or path>", "sandbox": true, "adopt": {...}}}.`);
        }
    }
    if (!repos || typeof repos !== "object" || Array.isArray(repos) || Object.keys(repos).length === 0) {
        throw new Error(`${SETTING_KEYS.workspaceRepos} must name at least one repo.`);
    }
    for (const [name, repo] of Object.entries(repos)) {
        if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(name)) throw new Error(`${SETTING_KEYS.workspaceRepos}: "${name}" is not a valid repo name.`);
        if (typeof repo?.upstream !== "string" || !repo.upstream.trim()) throw new Error(`${SETTING_KEYS.workspaceRepos}: "${name}" needs an upstream.`);
        if (repo.sandbox !== true || repo.remote !== undefined) {
            throw new Error(`${SETTING_KEYS.workspaceRepos}: "${name}" must use "sandbox": true; local clones never push to the upstream.`);
        }
    }
    return { enabled: true, repos };
}

/** Aspire parameters: entered in the dashboard on the first run and saved as user secrets. */
export const PARAMETERS = Object.freeze({
    machineName: "machine-name",
    remoteDatabaseUrl: "remote-database-url",
    duroxideDatabaseUrl: "duroxide-database-url",
});

/**
 * Settings the launching shell may carry (for example a sourced deployment
 * or HorizonDB env file). The AppHost sets each one explicitly, or blanks it,
 * so a stray value can never redirect the local workers.
 */
export const INHERITED_STORAGE_SETTINGS = [
    "PILOTSWARM_CMS_FACTS_DATABASE_URL", "PILOTSWARM_RUNTIME_PROVIDER", "PILOTSWARM_RUNTIME_URL",
    "PILOTSWARM_SESSION_CATALOG_URL", "PILOTSWARM_RUNTIME_SESSION_CATALOG_URL", "PILOTSWARM_FACTSTORE_URL",
    "PILOTSWARM_RUNTIME_FACTS_URL", "PILOTSWARM_DUROXIDE_PROVIDER", "PILOTSWARM_DUROXIDE_URL",
    "PILOTSWARM_DUROXIDE_USE_MANAGED_IDENTITY", "PILOTSWARM_GRAPH_URL", "PILOTSWARM_GRAPH_ENABLED",
    "HORIZON_DATABASE_URL", "HORIZON_GRAPH_DATABASE_URL",
    "PILOTSWARM_CMS_SCHEMA", "PILOTSWARM_DUROXIDE_SCHEMA", "PILOTSWARM_FACTS_SCHEMA",
    "PILOTSWARM_USE_MANAGED_IDENTITY", "PILOTSWARM_BLOB_USE_MANAGED_IDENTITY",
    "PILOTSWARM_DB_AAD_USER", "PILOTSWARM_AAD_DB_USER", "AAD_DB_USER",
    "AZURE_STORAGE_ACCOUNT_URL", "AZURE_STORAGE_CONNECTION_STRING", "AZURE_STORAGE_CONTAINER",
];

/**
 * Tokens the Copilot runtime reads before the signed-in user. The AppHost
 * blanks them, so a token left in the launching shell (often one Copilot
 * refuses, such as a classic PAT) never replaces the developer's sign-in.
 */
export const COPILOT_TOKEN_SETTINGS = ["GITHUB_TOKEN", "GH_TOKEN", "COPILOT_GITHUB_TOKEN"];

/** Session-workspace settings: the AppHost sets each one or blanks it, like the storage settings. */
export const WORKSPACE_SETTINGS = [
    "PILOTSWARM_EXTENSION_MODULES", "PS_WORKSPACE_ROOTS", "PS_PLAIN_ROOTS", "PS_HOME_ROOT", "PS_DEFAULT_EXTRAS",
    "REPO_SERVICE_URL", "REPO_SERVICE_URL_A", "ATTACHER_SOCKET", "PORTAL_WORKSPACE_ROOTS", "PORTAL_CANVAS_COMMANDS_RUNNER",
];

/**
 * Azure SDK settings that would let a credential chain sign in as a service
 * principal or workload identity instead of the developer. The App Service
 * managed-identity settings (IDENTITY_ENDPOINT/IDENTITY_HEADER, legacy
 * MSI_ENDPOINT/MSI_SECRET) are deliberately absent: duroxide's credential
 * chain fails to build when they are set but empty, and development machines
 * do not have them.
 */
export const NON_USER_AZURE_CREDENTIAL_SETTINGS = [
    "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID", "AZURE_CLIENT_CERTIFICATE_PATH",
    "AZURE_CLIENT_CERTIFICATE_PASSWORD", "AZURE_FEDERATED_TOKEN_FILE", "AZURE_USERNAME", "AZURE_PASSWORD",
];

/**
 * Resolve the saved mode and the optional settings:
 * - `local` (default): PostgreSQL on this machine, in the Aspire container or,
 *   without Docker, the loopback database in `ConnectionStrings__pilotswarm`.
 * - `remote`: an existing PostgreSQL server, using Entra or a password.
 */
export function resolveMode(settings, env = process.env) {
    const mode = (settings.mode || "local").trim().toLowerCase();
    if (mode === "local") {
        const local = env.ConnectionStrings__pilotswarm;
        if (local === undefined) return { kind: "local", database: "container" };
        assertLoopbackUrl(local);
        return { kind: "local", database: "connection-string" };
    }
    if (mode !== "remote") {
        throw new Error(`${SETTING_KEYS.mode} must be local or remote. Save one with \`aspire secret set ${SETTING_KEYS.mode} <mode>\`.`);
    }
    const auth = (settings.remoteAuth || "entra").trim().toLowerCase();
    if (auth !== "entra" && auth !== "password") throw new Error(`${SETTING_KEYS.remoteAuth} must be entra or password.`);
    const duroxideAuth = (settings.duroxideAuth || auth).trim().toLowerCase();
    if (duroxideAuth !== "entra" && duroxideAuth !== "password") {
        throw new Error(`${SETTING_KEYS.duroxideAuth} must be entra or password.`);
    }
    if (auth === "password" && duroxideAuth !== auth) throw new Error("Password mode uses the same credentials for both stores.");
    return { kind: "remote", auth, duroxideAuth };
}

/**
 * Check the values entered for the Aspire parameters. Runs as the AppHost's
 * `settings` resource, which the workers and portal wait for, because Aspire
 * resolves parameters after it builds the resources.
 */
export function validateParameters(values) {
    const errors = [];
    const check = (name, value, validate) => {
        if (value === undefined) return;
        try {
            validate(value);
        } catch (error) {
            errors.push(`${name}: ${error.message}`);
        }
    };
    check(PARAMETERS.machineName, values.machineName, validateMachineName);
    check("Local database", values.localDatabaseUrl, assertLoopbackUrl);
    check(PARAMETERS.remoteDatabaseUrl, values.remoteDatabaseUrl, value => remoteDatabaseUrl(value, values.auth));
    check(PARAMETERS.duroxideDatabaseUrl, values.duroxideDatabaseUrl, value => remoteDatabaseUrl(value, "password"));
    return errors;
}

function assertLoopbackUrl(value) {
    const url = URL.parse(value);
    if (!url || !["postgresql:", "postgres:"].includes(url.protocol)
        || !LOOPBACK_HOSTS.has(url.hostname) || url.search || url.hash) {
        throw new Error("ConnectionStrings__pilotswarm must be a loopback PostgreSQL URI without query parameters.");
    }
}

/**
 * The remote URL always names a database; only password mode accepts credentials.
 */
export function remoteDatabaseUrl(value, auth = "entra") {
    const url = URL.parse((value ?? "").trim());
    if (!url || !["postgresql:", "postgres:"].includes(url.protocol) || !url.hostname || url.hash || !url.pathname.slice(1)) {
        throw new Error("The remote database must be a PostgreSQL URL such as postgresql://<host>:5432/<database>?sslmode=require.");
    }
    if (auth === "entra" && (url.username || url.password)) {
        throw new Error("The remote database URL must not contain a user or password: Entra sign-in uses your own Azure CLI user.");
    }
    if (auth === "password" && (!url.username || !url.password)) throw new Error("Password sign-in requires a PostgreSQL user and password.");
    if (url.searchParams.size !== 1 || !TLS_MODES.has(url.searchParams.get("sslmode") ?? "")) {
        throw new Error("The remote database URL must set sslmode=require (or verify-ca/verify-full) and no other parameters.");
    }
    return url.href;
}

/** This machine's schema prefix on the shared server. */
export function defaultMachineName(hostname = os.hostname()) {
    const derived = hostname.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 36);
    return /^[a-z]/.test(derived) ? derived : `m_${derived}`.slice(0, 40);
}

export function validateMachineName(value) {
    const name = value ?? "";
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) {
        throw new Error("The machine name must start with a lowercase letter and use only a-z, 0-9 and _ (at most 40 characters).");
    }
    return name;
}

/**
 * The PostgreSQL role for Entra sign-in: the signed-in Azure CLI user's name.
 * PostgreSQL accepts a token only for the principal it names, so a token from
 * any other identity fails to sign in rather than silently being used.
 */
export function resolveEntraUser(run = runAz) {
    const signIn = "Sign in with `az login` (as yourself) before using the remote database mode.";
    const account = parseJson(run(["account", "show", "--query", "{name:user.name,type:user.type}", "-o", "json"], signIn), signIn);
    if (account?.type !== "user" || !account?.name) {
        throw new Error("The Azure CLI is signed in as a service principal or managed identity. Sign in as yourself with `az login`.");
    }
    // Fail now, with a clear message, rather than on the workers' first connection.
    run(["account", "get-access-token", "--resource", POSTGRES_ENTRA_RESOURCE, "--query", "expiresOn", "-o", "tsv"],
        "Your Azure CLI sign-in cannot get a PostgreSQL Entra token. Run `az login` again.");
    return account.name;
}

function parseJson(text, message) {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(message);
    }
}

/**
 * All arguments are fixed literals; Windows installs az as a .cmd script.
 */
function runAz(args, message) {
    const result = spawnSync("az", args, { encoding: "utf8", shell: process.platform === "win32", timeout: 120_000 });
    if (result.status !== 0) throw new Error(message);
    return result.stdout.trim();
}