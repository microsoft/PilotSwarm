import { join, resolve, sep } from "node:path";
import { createBuilder, InputType, OtlpProtocol, refExpr } from "./.aspire/modules/aspire.mjs";
import {
    COPILOT_TOKEN_SETTINGS, INHERITED_STORAGE_SETTINGS, NON_USER_AZURE_CREDENTIAL_SETTINGS, PARAMETERS, SETTING_KEYS, WORKSPACE_SETTINGS,
    defaultMachineName, resolveEntraUser, resolveMode, resolveWorkspaces,
} from "./database-mode.mjs";

const builder = await createBuilder();
const root = resolve(await builder.appHostDirectory(), "../..");

// The saved mode (`aspire secret set PilotSwarm:Mode remote`, default
// local) decides which resources exist, so the AppHost reads it while it
// builds. Everything else is an Aspire parameter, entered in the dashboard on
// the first run and saved as a user secret. Never use an ambient
// DATABASE_URL: workers migrate their database.
const configuration = builder.getConfiguration();
const saved = async (key: string) => (await configuration.getConfigValue(key)) || undefined;
const mode = resolveMode({
    mode: await saved(SETTING_KEYS.mode),
    remoteAuth: await saved(SETTING_KEYS.remoteAuth),
    duroxideAuth: await saved(SETTING_KEYS.duroxideAuth),
});
const entraUser = mode.kind === "remote" && mode.auth === "entra" ? resolveEntraUser() : undefined;
// Optional session workspaces: repo clones whose agents, skills and
// instructions sessions adopt, each person's home folder and a shared folder.
const workspaces = resolveWorkspaces({
    workspaces: await saved(SETTING_KEYS.workspaces),
    workspaceRepos: await saved(SETTING_KEYS.workspaceRepos),
});

type Value = Parameters<Awaited<ReturnType<typeof builder.addExecutable>>["withEnvironment"]>[1];
type Process = Awaited<ReturnType<typeof builder.addExecutable>>;
// A reference expression of literal text around one value; refExpr accepts only template literals.
const around = (prefix: string, value: Value, suffix = "") =>
    refExpr(Object.assign([prefix, suffix], { raw: [prefix, suffix] }) as TemplateStringsArray, value);

async function parameter(name: string, label: string, description: string, options: { secret?: boolean; value?: string } = {}) {
    return await builder.addParameter(name, { secret: options.secret })
        .withDescription(description, { enableMarkdown: true })
        .withCustomInput({
            inputType: options.secret ? InputType.SecretText : InputType.Text,
            label, description, enableDescriptionMarkdown: true, value: options.value,
        });
}

// Builds the repository when a package source changed since its last build.
const build = await builder.addExecutable("build", "node", root, ["tools/PilotSwarm.AppHost/build.mjs"]);

const containerDb = mode.kind === "local" && mode.database === "container"
    // pgweb: a browser SQL client that Aspire connects to this database.
    ? await builder.addPostgres("postgres").withDataVolume().withPgWeb().addDatabase("pilotswarm")
    : undefined;
const localDb = mode.kind === "local" && mode.database === "connection-string"
    ? await builder.addConnectionString("pilotswarm")
    : undefined;

// This machine's own schemas on a shared server: its sessions stay with the
// workers that hold their local session files.
const machine = mode.kind === "remote"
    ? await parameter(PARAMETERS.machineName, "This machine's name",
        "Names this machine's schemas on the shared server (`ps_<name>_cms`, `_duroxide`, `_facts`) and its workers. "
        + "Lowercase letters, digits and `_`, starting with a letter.", { value: defaultMachineName() })
    : undefined;

const remoteUrl = mode.kind === "remote" ? await parameter(
    PARAMETERS.remoteDatabaseUrl, "Existing PostgreSQL database",
    mode.auth === "entra" ? "TLS PostgreSQL URL without credentials. Sign in with `az login` on this machine."
        : "TLS PostgreSQL URL including a database user and password.", { secret: true }) : undefined;
const databaseUrl: Value = containerDb ? await containerDb.uriExpression() : localDb ?? remoteUrl!;
const duroxidePasswordUrl = mode.kind === "remote" && mode.auth === "entra" && mode.duroxideAuth === "password"
    ? await parameter(PARAMETERS.duroxideDatabaseUrl, "Orchestration store URL",
        "TLS PostgreSQL URL with credentials for the orchestration store only.", { secret: true }) : undefined;

// Check the resolved connection string (including dashboard overrides) before migration.
const settings = !containerDb
    ? await builder.addExecutable("settings", "node", root, ["tools/PilotSwarm.AppHost/check-settings.mjs", mode.kind])
    : undefined;
if (settings && localDb) {
    await settings.withEnvironment("PS_LOCAL_DATABASE_URL", localDb);
} else if (settings && mode.kind === "remote") {
    await settings.withEnvironment("PS_MACHINE_NAME", machine!);
    await settings.withEnvironment("PS_REMOTE_AUTH", mode.auth);
    await settings.withEnvironment("PS_REMOTE_DATABASE_URL", remoteUrl!);
    if (duroxidePasswordUrl) await settings.withEnvironment("PS_DUROXIDE_DATABASE_URL", duroxidePasswordUrl);
}

// Each mode keeps its own local session files: system agents use the same
// session IDs in every database, so the modes must not share snapshots.
const state = (folder: string): Value => machine
    ? around(join(root, ".tmp/aspire", "remote-"), machine, `${sep}${folder}`)
    : join(root, ".tmp/aspire", folder);

// The workers call GitHub Copilot as the user signed in on this machine
// (`gh auth login`); they wait for this check to find it. It uses the same
// Copilot runtime home as the workers, so it sees what they will see.
const signIn = await builder.addExecutable("sign-in", "node", root, ["tools/PilotSwarm.AppHost/check-sign-in.mjs"]);
for (const name of COPILOT_TOKEN_SETTINGS) await signIn.withEnvironment(name, "");
await signIn.withEnvironment("SESSION_STATE_DIR", state("session-state"));

// The workspace folders, laid out like scripts/local-pilotswarm.sh lays them
// out: repo root `a` (mirrors and session clones), `shared` and `home`.
const ws = join(root, ".tmp/aspire/ws");
const workspacePlugin = join(root, "packages/sdk/examples/repo-workspaces/plugin");
const repoService = workspaces.enabled
    ? await builder.addExecutable("repo-service", "node", root, ["tools/PilotSwarm.AppHost/repo-service.mjs"])
    : undefined;
let repoServiceUrl: Value | undefined;
if (repoService && workspaces.enabled) {
    await repoService.withHttpEndpoint({ env: "REPO_SERVICE_PORT", isProxied: false })
        // Answers only after every repo is mirrored, so the workers start with ready mirrors.
        .withHttpHealthCheck({ path: "/v1/clones?rootSessionId=aspire-health" });
    repoServiceUrl = await repoService.getEndpoint("http");
    for (const name of WORKSPACE_SETTINGS) await repoService.withEnvironment(name, "");
    await repoService
        .withEnvironment("PS_WORKSPACES_DIR", ws)
        .withEnvironment("REPO_SERVICE_REPOS", JSON.stringify(workspaces.repos))
        // Sandbox remotes are served at this URL.
        .withEnvironment("REPO_SERVICE_PUBLIC_URL", repoServiceUrl);
}

// The portal and the workers share one database, model catalog, plugins and
// local state folders, as the embedded workers do in scripts/local-pilotswarm.sh.
async function shared(resource: Process): Promise<void> {
    // Blank inherited storage and credential settings first; the explicit
    // values below then win.
    for (const name of [
        ...INHERITED_STORAGE_SETTINGS, ...NON_USER_AZURE_CREDENTIAL_SETTINGS, ...WORKSPACE_SETTINGS, ...COPILOT_TOKEN_SETTINGS,
    ]) {
        await resource.withEnvironment(name, "");
    }
    await resource
        .withOtlpExporter({ protocol: OtlpProtocol.HttpJson })
        .withEnvironment("DATABASE_URL", databaseUrl)
        // GitHub Copilot as the signed-in user, not a token: workers call the
        // model with it, and the portal offers its models.
        .withEnvironment("PILOTSWARM_COPILOT_SIGNED_IN_USER", "true")
        .withEnvironment("PS_MODEL_PROVIDERS_PATH", join(root, "deploy/config/model_providers.local-docker.json"))
        // The workspaces' repo-coder agent too: the portal lists only agents it loads itself.
        .withEnvironment("PLUGIN_DIRS", [join(root, "packages/app/host/plugins"), ...(repoService ? [workspacePlugin] : [])].join(","))
        // A separate runtime home, so local workers never share the developer's own ~/.copilot.
        // Workers keep artifacts beside it.
        .withEnvironment("SESSION_STATE_DIR", state("session-state"))
        .withEnvironment("ARTIFACT_DIR", state("artifacts"))
        .withEnvironment("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "false")
        .withEnvironment("OTEL_LOGS_EXPORTER", "none")
        .withEnvironment("OTEL_TRACES_EXPORTER", "otlp")
        .withEnvironment("OTEL_METRICS_EXPORTER", "otlp")
        // Aspire exports every second in development; the SDK's 5 s default timeout would be clamped with a warning.
        .withEnvironment("OTEL_METRIC_EXPORT_TIMEOUT", "1000")
        .withEnvironment("PILOTSWARM_OTEL_HISTOGRAMS", "true")
        .waitForCompletion(build);
    if (containerDb) await resource.waitFor(containerDb);
    if (settings) await resource.waitForCompletion(settings);
    if (repoService) {
        await resource
            .waitFor(repoService)
            // Commits by agents in session clones.
            .withEnvironment("GIT_AUTHOR_NAME", "PilotSwarm agent")
            .withEnvironment("GIT_AUTHOR_EMAIL", "agent@pilotswarm.invalid")
            .withEnvironment("GIT_COMMITTER_NAME", "PilotSwarm agent")
            .withEnvironment("GIT_COMMITTER_EMAIL", "agent@pilotswarm.invalid");
    }
    if (mode.kind !== "remote") return;
    await resource
        .withEnvironment("PILOTSWARM_CMS_SCHEMA", around("ps_", machine!, "_cms"))
        .withEnvironment("PILOTSWARM_DUROXIDE_SCHEMA", around("ps_", machine!, "_duroxide"))
        .withEnvironment("PILOTSWARM_FACTS_SCHEMA", around("ps_", machine!, "_facts"));
    if (!entraUser) return;
    await resource
        // Entra tokens instead of a password, for the database only: the
        // session files stay on this machine, not in Azure Blob storage.
        .withEnvironment("PILOTSWARM_USE_MANAGED_IDENTITY", "true")
        .withEnvironment("PILOTSWARM_BLOB_USE_MANAGED_IDENTITY", "false")
        .withEnvironment("PILOTSWARM_DB_AAD_USER", entraUser)
        .withEnvironment("PILOTSWARM_AAD_DB_USER", entraUser)
        // Developer sign-in (Azure CLI) only: no service principal or machine identity.
        .withEnvironment("AZURE_TOKEN_CREDENTIALS", "dev");
    if (duroxidePasswordUrl) {
        await resource
            .withEnvironment("PILOTSWARM_DUROXIDE_URL", duroxidePasswordUrl)
            .withEnvironment("PILOTSWARM_DUROXIDE_USE_MANAGED_IDENTITY", "false");
    }
}

const workerCount = 2;
for (let index = 1; index <= workerCount; index++) {
    const worker = await builder.addExecutable(`worker-${index}`, "node", root, [
        "--import", "pilotswarm-sdk/telemetry", "packages/sdk/examples/worker.js",
    ]);
    await shared(worker);
    await worker.waitForCompletion(signIn);
    // On a shared server, worker IDs name the machine.
    await worker.withEnvironment("POD_NAME", machine ? around("", machine, `-worker-${index}`) : `worker-${index}`);
    if (repoService) {
        // The workspace providers and the clone tools (packages/sdk/examples/repo-workspaces).
        await worker
            .withEnvironment("PILOTSWARM_EXTENSION_MODULES", join(root, "packages/sdk/examples/repo-workspaces/index.mjs"))
            .withEnvironment("PS_WORKSPACE_ROOTS", `a=${join(ws, "a")}`)
            .withEnvironment("PS_PLAIN_ROOTS", `shared=${join(ws, "shared")}`)
            .withEnvironment("PS_HOME_ROOT", `home=${join(ws, "home")}`)
            .withEnvironment("PS_DEFAULT_EXTRAS", "shared")
            .withEnvironment("REPO_SERVICE_URL", repoServiceUrl!);
    }
}

// The portal serves the UI and Web API only; the worker resources above run the turns.
const portal = await builder.addExecutable("portal", "node", root, [
    "--import", "pilotswarm-sdk/telemetry", "tools/PilotSwarm.AppHost/portal.mjs",
]);
await shared(portal);
await portal.withHttpEndpoint({ env: "PORT", isProxied: false })
    .withHttpHealthCheck({ path: "/" })
    .withEnvironment("PORTAL_HOST", "127.0.0.1")
    .withEnvironment("PORTAL_TUI_MODE", "local")
    .withEnvironment("PORTAL_AUTH_PROVIDER", "dev")
    .withEnvironment("PORTAL_AUTH_DEV_ALLOW", "true")
    .withEnvironment("AUTHZ_ENFORCE_OWNERSHIP", "true")
    .withEnvironment("WORKERS", "0");
if (repoService) {
    await portal
        // The Workspace tab reads and writes the same folders.
        .withEnvironment("PORTAL_WORKSPACE_ROOTS", `a=${join(ws, "a")},shared=${join(ws, "shared")},home=${join(ws, "home")}`)
        // Canvas apps may run the git commands their agent declared, here and as you.
        .withEnvironment("PORTAL_CANVAS_COMMANDS_RUNNER", "local");
}

await (await builder.build()).run();
