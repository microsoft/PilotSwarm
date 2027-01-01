# Local tests and CI setup

This is the setup guide for contributors running the repository's checks on
their own machine, and maintainers installing the GitHub workflows in their
own repository. Use a checkout of the repository, not an installed release
tarball: the test harness and deployment templates are development sources.

## 1. Prerequisites

- Node.js **24.22.1 LTS** (or newer patched 24.x / **26.12.1+**), npm, Git
  and Bash. Run Windows commands in WSL.
- Docker for a disposable stock PostgreSQL database, or your own test-only
  PostgreSQL server. The GitHub runner uses PostgreSQL 16.
- For live SDK integration tests, a GitHub token with Copilot access and access
  to the models used by `packages/sdk/test/fixtures/model-providers.test.json`.
  GitHub Actions' automatic `GITHUB_TOKEN` is not a Copilot credential.
- HorizonDB and an embedding endpoint are optional for local baseline tests.
  You cannot emulate the HDB integration gate with stock PostgreSQL in Docker.

Use databases dedicated to tests. The harness creates and removes schemas and
cleans stale test state. Never point it at a portal or production database.

CI pins Node 24.22.1 exactly rather than `24`, which can select an older cached
runtime. One PR-checks job also pins Node 26.13.0 to run the workflow script
tests under Node 26's permission model, which limits the network. Package
engine requirements and the deployment tests enforce the
[October 2026 security baseline](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases).
Protected PR integration tests take runner setup from trusted **main**, not the
candidate workflow. A Node pin change must reach main before those runs can
qualify the patched runtime; ordinary PR checks use the candidate's exact pin.

## 2. Run the credential-free PR checks locally

```bash
npm ci
[ -e .model_providers.json ] || cp .model_providers.example.json .model_providers.json
npm run build
npm run test:deploy-scripts
node --test .github/scripts/test/*.test.mjs .github/scripts/integration/*.test.mjs
npm run test:api --workspace=pilotswarm-sdk
npm run test:unit --workspace=pilotswarm-sdk
npm test --workspace=pilotswarm
```

The Actions check installs the public example catalog in its disposable checkout.
For a fresh local checkout, copy `.model_providers.example.json` to
`.model_providers.json` if that file does not already exist. Preserve any
existing private catalog. These checks do not need Azure credentials.

After staging changes, run `npm run check:privacy`. It scans the **Git index**,
so its input matches what will be committed; ignored local files and historical
commits are excluded. See [repository privacy](../../../.github/REPOSITORY-PRIVACY.md).

## 3. Run the complete stock PostgreSQL suite

Start a fresh, disposable database (choose another host port if 5432 is busy):

```bash
docker run --rm -d --name pilotswarm-test-postgres \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=durable_copilot -p 127.0.0.1:5432:5432 \
  postgres:16 -c max_connections=1500
docker exec pilotswarm-test-postgres pg_isready -U postgres
```

Wait for `accepting connections`. Copy `.env.example` to `.env` only if you
have no existing local config, then edit it privately:

```dotenv
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/durable_copilot
GITHUB_TOKEN=<copilot-enabled-token>
```

The local PostgreSQL password above is a disposable development default.
Leave HorizonDB settings out of this file. Then run:

```bash
./scripts/run-tests.sh smoke       # quick live smoke check
./scripts/run-tests.sh             # complete PostgreSQL suite: eight files at once, then the real-model files
```

The full wrapper builds and runs its unit and integration stages. `npm test`
alone does not reproduce this complete gate. Files run concurrently, so do not
run two full harnesses against the same database simultaneously. Stop the
disposable database with `docker stop pilotswarm-test-postgres` when finished.

### When a test may call a real model

Let a test call a real model only when the model's own behavior is part of what
it proves: that a model follows a prompt, a skill or a tool description, or which
model served a turn. A scripted answer there would let a broken prompt pass.

Write every other test with the scripted model. (Some older files still call a
real model without need.) Crash recovery, timers, turn control, event order,
stored state and the content of a model request do not depend on what a model
answers. The worker, PostgreSQL, Duroxide and the Copilot CLI stay
real; only the answers come from the test:

```javascript
import { answersFor, useScriptedModel } from "../helpers/scripted-suite.mjs";

useScriptedModel(import.meta.url, {
    respond: answersFor({
        "What is 2+2?": [{ content: "4" }],
        "Wait 2 seconds": [{ tools: [{ name: "wait", args: { seconds: 2 } }] }, { content: "Done." }],
    }),
});
```

A prompt or step without an entry fails the turn. The endpoint records each
request, so a test can check what the runtime sent (`sessionRequests()`).

The files that call a real model are listed in
`packages/sdk/test/real-model-files.json`. `run-tests.sh` runs them in a second
step, two at a time, after all other files:

| Rule | Why |
|---|---|
| A file that is not in the list cannot reach a real model, through a provider with a base URL or through GitHub Copilot itself. Its request fails and names this rule. | One more test that calls a model by accident uses the token limit of all others. |
| Two files run at a time, and requests wait in line until the provider's rate headers show room for the first one. One that finds no room in 150 seconds fails its test and says so. A test that fails after a long wait says `MODEL REQUEST WAITED`. | With eight files at a time, a full run asked for more than the provider's limit in most minutes. |
| A request that the provider refuses fails its test with `MODEL REQUEST REFUSED` and the provider's reason, also when a later try succeeds. It is never a pass or a skip. | Nobody takes the failure for a regression. |

GitHub Copilot sends no token headers, so its requests do not wait; the other
rules hold for it too. A `typesafe` decision provider must keep its own HTTPS
address: outside the real-model step it gets one that does not resolve.

To add a test for a real model, put its file in the list, take one sample of
each behavior, and check stored events and rows, not the model's exact words.
Name the file `*-real-model.test.js`.

Do not hide a failure with `retry`, a skip or a longer time limit. Wait for the
event that the test needs, and keep the time limit as a safety stop. The files
share one database server: look only at your own schema and at locks that your
own connections hold (`test/helpers/lock-waits.mjs`).

A direct `npx vitest run <file>` uses `vitest.config.js` without the two steps.

### Tests of the tools sandbox

The files `packages/sdk/test/local/tools-sandbox-*.test.js` are part of the
complete suite. They use a stand-in sandbox: real processes on your machine,
without isolation. They need no model credential.

```bash
cd packages/sdk
npx vitest run test/local/tools-sandbox-scenarios-dedicated.test.js
```

The same suite can also run with every session in the stand-in sandbox:

```bash
PS_TEST_PLACE=proc-runtime24 npx vitest run --config vitest.suite.config.js \
  --project local test/local/turn-control.test.js
```

No GitHub workflow runs this variant, the browser tests or the formal models.
See [Tests of the tools sandbox](../../sandboxes/tests.md) for each layer, what it
proves, and what to run after a change.

For a long-running, flaky, externally dependent, or risky-change campaign that
checkpoints completed files and supports controlled continuation after triage,
see [Resumable local test validation](resumable-test-validation.md). The
campaign utility complements this complete gate; it does not replace phases
outside its SDK-local Vitest profile.

The SDK uses the tracked test model catalog by default; your private root catalog
is not automatically a live model matrix. `PS_MODEL_PROVIDERS_PATH` can override
the SDK catalog, but individual tests may require specific models/providers.
Changing the catalog alone does not port every test to another LLM backend.

The live Copilot fixture uses `github-copilot:gpt-5.6-sol` by default,
`gpt-6-sol` as its distinct same-provider switch target, and `claude-sonnet-5`.
Before live tests, `scripts/test-model-summary.mjs` checks every configured
Copilot model against the pinned native SDK's advertised models and explicit
policy state. It fails on missing or disabled/unconfigured models, separately
from authentication/discovery errors; it never substitutes another model.
The effective SDK override is `PS_MODEL_PROVIDERS_PATH` (prefer an absolute
path; relative paths are resolved from `packages/sdk`). SDK Vitest's default
overrides `MODEL_PROVIDERS_PATH` alone. Non-Copilot catalogs are not checked
against Copilot's model list.
Explicit `PS_TEST_FORCE_MODEL` / `TEST_FORCE_MODEL`, `PS_INTERRUPT_TEST_MODEL`
and `PS_TEST_SECOND_MODEL` selections must resolve in that effective catalog too;
forced single-model runs still do not qualify multi-model coverage.

Three tests need a second model, by default `claude-sonnet-5`: two in
`model-selection` and one in `model-catalog-truth`. Where no provider serves a
Claude model, set `PS_TEST_SECOND_MODEL` to another model of your catalog, for
example `azure-openai:gpt-6.1-sol`. It must differ from the first model. Such a
run does not show that a session can go from a GPT model to a Claude model; the
GitHub Tests workflow, which leaves the setting out, does.

For credential-free checks only, `node scripts/test-model-summary.mjs --unit-only`
reports an explicit skip; that is not live qualification. Direct filtered
Vitest invocations should run the normal preflight first. Offered availability
and successful `create/getCurrent` do not prove which model served inference.
`Model Recorded in CMS After Turn` also requires native root `assistant.usage`
model identity to match the requested descriptor, excluding child, sampling,
compaction and other attributed auxiliary calls.

The Stop and Steer cases use real native HTTP requests held open by a
loopback test service, not shell sleep loops: the default framework prompt
prohibits shell timers. Request readiness proves the native command is running before controls
are sent during native work. Steer cases explicitly complete the request after
accepting the control (after confirmation for the lost-notification case);
the pre-send hold case completes it once the initial request arrives.
Stop must still terminate that process, meet the two-second bound
where specified, preserve an earlier turn's detached command, and leave the
warm session usable. Fixture teardown completes only its own pending requests;
it does not weaken the production prompt. The model of these cases is scripted;
`runtime-paths-real-model.test.js` proves that a real model reads a steer.

## 4. Add your own HorizonDB test database

Provision a dedicated HorizonDB cluster with the extensions configured by
`deploy/providers/azure/services/horizondb/bicep/main.bicep`, including the
vector, text-search, durable embedding and AGE graph surfaces. The existing
cluster-provisioning workflow can do this; see the next section. Stock
PostgreSQL with a few extensions is not a substitute for this live gate.

Copy `.env.horizondb.example` to `.env.horizondb` and fill in your own values.
This file is standalone: include your Copilot token and any model credentials;
the HDB mode does not borrow them from `.env`.

- `DATABASE_URL`: your disposable plain PostgreSQL database, used for
  missing-extension negative controls.
- `HORIZON_DATABASE_URL`: the dedicated HDB test database, with TLS enabled.
  Full-HDB tests also route CMS, orchestration and graphs here.
- `HORIZON_EMBED_URL`, `HORIZON_EMBED_API_KEY`, `HORIZON_EMBED_MODEL`,
  `HORIZON_EMBED_DIM`, `HORIZON_EMBED_API_KEY_HEADER`: a reachable embedding
  deployment. Complete embedding coverage needs `text-embedding-3-small`,
  1536 dimensions and a second `text-embedding-3-small-v2` deployment alias.
  The horizon-store integration suites always call this http endpoint. The
  keyless managed mode (`HORIZON_EMBED_PROVIDER=managed`) has its own live
  suite, `npm run test:managed-live --workspace=packages/horizon-store`,
  which needs a cluster with AI model management enabled and the
  `default-embedding` alias. `scripts/run-tests.sh` runs it in the HorizonDB
  phase only when `.env.horizondb` sets `HORIZON_EMBED_PROVIDER=managed`.

Your machine needs database firewall access; the database's in-DB embedder also
needs to reach the embedding endpoint. Coordinate access through your own
environment's deployment process. Microsoft's hosted test environment is
managed through Actions; local contributors should use their own infrastructure.

At eight workers the HDB preflight requires at least 320 connections; our CI
provisioner configures 1500. Parameter groups are immutable: apply a new group
for changed settings. The test harness does not reconfigure managed servers.

```bash
./scripts/run-tests.sh --all-providers
./scripts/run-tests.sh --with horizondb
```

The first runs the full PostgreSQL baseline once plus additive HDB coverage.
The second runs the entire suite on HDB. Both default to eight concurrent files.
For your own smaller machine, explicitly set `PS_TEST_MAX_WORKERS` as needed.
Keep repository defaults unchanged when diagnosing failures.

Local `--all-providers` permits an unconfigured HDB provider and reports the
omission. That is not evidence of HDB coverage. The release/CI wrapper separately
requires successful real HDB initialize/store/read coverage and rejects skips
and filters. After complete initial coverage, protected CI may qualify 1-5 failed
Vitest cases total through one sequential verification of exactly those cases.
Six or more failures, missing coverage or another failure blocks the run.
Original and verification results remain separate; local runs are strict by
default. See [release qualification](../../../.github/CI.md#release-qualification).
Other providers can use the external-suite options in
`scripts/run-tests.sh --help`; local users need not adopt HDB to use the runner.

## 5. Install the GitHub CI system in your own repository

PR checks work without secrets. For live tests and Azure deployment:

Maintainers can run pre-merge integration tests through the main **Tests**
workflow with `pr_number=<number>`, `providers=all`, `mode=parallel`, and a blank
`suite`. The source-selection summary pins the PR head before environment
approval; approving it trusts that candidate's scripts/tests with CI credentials.
Forks are supported only through this explicit reviewed path.
See [the full PR test procedure](../../../.github/CI.md#maintainer-triggered-tests-before-merging-a-pr)
for stale-head handling and commit-specific result contexts. Do not run that
workflow merely to install or validate its configuration.
For the same full-coverage path directly from a PR, post a new standalone
`/test all` comment as a repository writer/maintainer, follow the acknowledgement
link and approve the pinned candidate. This uses the built-in Actions token;
no additional GitHub App or personal token is required.

1. Enable Actions and make **PR checks / Basic checks** required on `main`.
2. Select your own subscription and region. Bootstrap a resource group. This
   is a one-time administrative step.
3. Create the protected GitHub environment `azure-deploy`, restrict deployment
   branches to `main`, and configure an authorized reviewer. Set up the
   [Azure runner](../../../deploy/providers/azure/ci/runner/README.md): a
   machine in Azure that runs the jobs that need Azure. They sign in as its
   managed identity. Give that identity Contributor and role-assignment
   permissions on the resource group. [CI topology](../../../.github/CI-TOPOLOGY.md)
   draws the result.
4. Follow the [Azure provider setup](../../../deploy/providers/azure/README.md)
   and [deployment operations](../../../.github/DEPLOYMENT.md) to supply its
   environment secrets and deploy your base infrastructure, Key Vault and Foundry
   account through **Deploy Azure stamp**. Reuse or create your own Entra app;
   configure the redirect URI and intended admission policy separately.
5. Add `CI_TEST_ENV_JSON`, `MODEL_PROVIDERS_JSON` and
   `AZURE_CI_DATABASE_JSON` using the schema in [CI configuration](../../../.github/CI.md).
   Use different cluster names for CI and the portal. Both may use your stamp's
   Key Vault and Foundry account. Give the runner's identity access to those
   resources; never copy another environment's credentials.
6. Run **Provision CI HorizonDB** from `main`, approve its environment gate,
   then run **Tests** with `providers=all` or `providers=horizondb`. The workflow
   temporarily allows its runner IP and removes that rule during cleanup.
7. For release publication, use **Create release** with a version prepared and
   merged on `main`. It runs `all` coverage, publishes package tarballs and then
   deploys the tested source. Ordinary merges do not deploy. Publishing a release
   is an explicit operator action.

Azure, Foundry and Copilot access are prerequisites supplied by the operator.
Running GitHub Actions locally with an emulator does not reproduce environment
approval or the Azure runner; run the test commands above locally instead.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Connection-capacity preflight fails | PostgreSQL `max_connections`; on HDB use a new parameter group and wait for it to apply |
| Copilot authentication/model failures | Token has Copilot entitlement and access to the fixture's models |
| HDB tests omitted locally | Standalone `.env.horizondb` exists and contains real HDB configuration |
| Embedding tests fail | Endpoint reachable from HDB, API key/header, 1536 dimensions and both deployment aliases |
| Actions waits | Protected environment approval or another run holding the shared CI database |

Never solve CI failures by using the portal database, disabling the live-HDB
gate, or silently skipping tests. Keep raw configuration and credentials out of
issues, commits and logs.

## Consumer and plugin test directories

Plugin and consumer repositories can add an explicit Vitest directory to
the complete PilotSwarm gate without changing its built-in suite:

```bash
./scripts/run-tests.sh --external-test-dir=../plugin-repo/tests/pilotswarm
```

During plugin-only iteration, skip PilotSwarm's built-in phases and provider
setup explicitly:

```bash
./scripts/run-tests.sh --external-only \
  --external-test-dir=../plugin-repo/tests/pilotswarm \
  --external-test-filter=audience-map
```

External directories are optional and are never discovered automatically.
Their tests should use public PilotSwarm package surfaces while keeping
repository-specific fixtures, endpoints, and credentials in the repository
that owns them.

Each supplied directory is an independent Vitest root and must follow this
contract:

- Name test files `*.test.js`, `*.test.mjs`, `*.test.ts`, or `*.test.mts`.
- Write tests for the Node environment. Vitest globals such as `describe`,
  `it`, and `expect` are enabled; tests do not need to import `vitest`.
- Resolve fixtures relative to the test module, for example with
  `import.meta.url`. The supplied directory is Vitest's discovery root, but
  `process.cwd()` remains the PilotSwarm checkout that invokes the runner.
- Install consumer dependencies and prepare generated artifacts before
  invoking the runner. `--external-only` does not build either repository.
  The consumer must install the public `pilotswarm-sdk` version it intends
  to validate; the runner does not substitute the platform checkout's
  private source tree for that package.
- Provide required environment variables and credentials explicitly.
  PilotSwarm's `.env` and provider setup are not loaded by `--external-only`.
- Import supported public package exports rather than private source files.
- Keep shared setup inside the test directory or import it from the consumer
  package. The runner uses `scripts/external-vitest.config.mjs` and does not
  discover a consumer `vitest.config.*` automatically.
- Treat `--external-test-filter` values as test-file path substrings, not
  individual test-name filters.

A minimal external test can be created as
`tests/pilotswarm/platform-contract.test.mjs`:

```js
import { normalizeVisibility } from "pilotswarm-sdk/api";

describe("platform integration", () => {
  it("uses a public platform contract", () => {
    expect(normalizeVisibility("SHARED_READ")).toBe("shared_read");
  });
});
```

Run it from the PilotSwarm checkout:

```bash
./scripts/run-tests.sh --external-only \
  --external-test-dir=../plugin-repo/tests/pilotswarm \
  --external-test-filter=platform-contract
```
