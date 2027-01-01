# Testing tool sandboxes

This page is for contributors who change tool sandboxes. It shows which tests to run after a change, what each kind of test proves, and how to write a new one.

You need no cluster for these tests. On your computer, a **stand-in sandbox** runs the commands. It is a normal process with a folder. The commands are real, but nothing separates them from your machine.

[Local tests and CI setup](../developer/contributing/local-ci-and-tests.md) explains how to install Node.js and start a test database. [Tool sandboxes](./user-guide.md) explains the feature itself.

## Is all of this tested?

**Most of it, with a sandbox that is only a stand-in.** Tests on a real database break one thing after the other and check what is left. Formal models then try every order of the same steps. Four things are not covered:

- **No test in this repository starts a pod.** The stand-in is a normal process with a folder. So nothing here shows that a sandbox isolates anything, or how a real cluster fails.
- **Nobody has tried a change to another database machine.** A [restart of PostgreSQL](#when-postgresql-restarts) has a test, but it runs only on request.
- **No automatic test runs the last release itself.** The upgrade of a session is tested with a copy of its old program, which our source keeps.
- **GitHub runs none of the formal models.** You run them yourself.

People tried a part of this [by hand for this release](#tried-by-hand-for-this-release).

## Which failure is tested where

Take one example. An agent runs `echo moves >> runs.txt; sleep 8; echo moves-end`. While it sleeps, the test kills the Worker with `SIGKILL`. Afterwards the agent must have read `moves-end`, and `runs.txt` must have one line and not two. The first row below is this test.

The same rule stands behind every row. **No command of an agent runs twice by itself. The agent reads the truth about it. The session goes on.**

Three words help to read the tables. The **provider** is the part of the code that starts and stops the pods of one platform. A **pass of the clean-up** is one round in which a Worker stops and deletes what nobody needs. The **portal** is the web server that shows the sessions.

The test files are in `packages/sdk/test/local` and begin with `tools-sandbox-`, unless the name begins with `workflow-` or `orchestration-`. The file `conformance` is in `test/unit`. The models are in `docs/formal/tools-sandbox`.

**A Worker or the portal fails**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| A Worker process is **killed during a command** | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | The command ran once. Another Worker takes its result, and the turn goes on. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| A Worker **shuts down during a command** | [`turn-goes-on`](../../packages/sdk/test/local/tools-sandbox-turn-goes-on.test.js) | The same. The agent also reads a list of what already ran. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| A Worker **disappears during a start**. The test never answers its request; it kills no process | [`failed-start-pg`](../../packages/sdk/test/local/tools-sandbox-failed-start-pg.test.js) | Another Worker can take the start over. If nobody asks for an hour, the pod is removed. | [`Start`](../formal/tools-sandbox/ToolsSandboxStart.tla) |
| A Worker **shuts down during a stop**, before the provider has confirmed the end | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | The next Worker finishes the stop. | [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla) |
| A Worker **disappears during a pass of the clean-up**. The test never answers it | [`over-pg`](../../packages/sdk/test/local/tools-sandbox-over-pg.test.js) | The next pass finishes the work. The provider can hear the same order twice. | [`CleanupPass`](../formal/tools-sandbox/ToolsSandboxCleanupPass.tla) |
| A Worker **shuts down during a script** of a Workflow. A killed Worker: **not tested** | [`workflow-script-in-sandbox`](../../packages/sdk/test/local/workflow-script-in-sandbox.test.js) | Another Worker starts the script again, and only after the old one has ended. | [`Script`](../formal/tools-sandbox/ToolsSandboxScript.tla) |
| A Worker **hangs, loses its turn and wakes up late** | [`ended-sessions-pg`](../../packages/sdk/test/local/tools-sandbox-ended-sessions-pg.test.js), [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js), [`cleanup-owner-token`](../../packages/sdk/test/local/tools-sandbox-cleanup-owner-token.test.js) | What it writes or sends late changes nothing for the newer Worker. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla), [`Members`](../formal/tools-sandbox/ToolsSandboxMembers.tla), [`CleanupPass`](../formal/tools-sandbox/ToolsSandboxCleanupPass.tla) |
| The **portal disappears or hangs during a save** | [`composition`](../../packages/sdk/test/local/tools-sandbox-composition.test.js) | The lock ends by itself after 45 seconds. The late save writes nothing. | [`SaveLock`](../formal/tools-sandbox/ToolsSandboxSaveLock.tla) |

**The sandbox fails**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| The **pod is lost while nothing runs** | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | One command reads that it was cut. The next message works in a new pod, with the files of the session. | [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla) |
| The **pod is lost during a command** | [`scenarios-lifecycle`](../../packages/sdk/test/local/tools-sandbox-scenarios-lifecycle.test.js), [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | The agent reads that the command was cut. Nobody runs it again by itself. The turn goes on in a new pod. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla), [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla) |
| The **pod is lost during a script** | [`workflow-script-in-sandbox`](../../packages/sdk/test/local/workflow-script-in-sandbox.test.js) | The step goes on only after the end of the old pod is confirmed. | not modelled |
| The pod is **replaced while a turn begins** | [`pod-replaced-pg`](../../packages/sdk/test/local/tools-sandbox-pod-replaced-pg.test.js) | The turn begins. The old commands count as ended, and the new pod is not asked about them. | [`PodChange`](../formal/tools-sandbox/ToolsSandboxPodChange.tla) |
| The **tool program in the pod starts again**. Only single calls are tested, not a whole session | [`conformance`](../../packages/sdk/test/unit/tools-sandbox-conformance.test.mjs), [`job9f-pg`](../../packages/sdk/test/local/tools-sandbox-job9f-pg.test.js) | A call for the old program is refused before it runs. The next call works. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| A **folder cannot be mounted** | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | No command runs. When the folder is back, the next message works. | not modelled |

**A message is lost**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| The **request is lost**, and the Worker gets an error | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | The command did not run, and the agent reads this. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| The **request is lost in silence**, and the Worker shuts down | [`turn-goes-on`](../../packages/sdk/test/local/tools-sandbox-turn-goes-on.test.js) | The next Worker asks the sandbox. The command never runs by itself. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| **Nothing ever comes back**, and the Worker lives | [`long-call-real-cli`](../../packages/sdk/test/local/tools-sandbox-long-call-real-cli.test.js) | The time limit of the turn ends the wait. | not modelled (no clock) |
| The **answer is lost**, and the Worker gets an error | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | The agent gets the real result. The command ran once. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| The **connection breaks during a command**. New connections are refused, or get no answer | [`stop-and-lost-connection`](../../packages/sdk/test/local/tools-sandbox-stop-and-lost-connection.test.js) | The call asks again until the sandbox answers. The agent gets the real result in the same turn. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla) |
| The same request **comes twice, or much later** | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | The command runs once. A late request is refused. | [`CallEnd`](../formal/tools-sandbox/ToolsSandboxCallEnd.tla), [`Members`](../formal/tools-sandbox/ToolsSandboxMembers.tla) |

**The provider fails**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| It **refuses a start**, for a moment or for good | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js), [`failed-start-pg`](../../packages/sdk/test/local/tools-sandbox-failed-start-pg.test.js) | The agent reads the reason. The next start works once the cause is gone. No pod is left over. | [`Start`](../formal/tools-sandbox/ToolsSandboxStart.tla) |
| It **never answers a start** | [`turn-goes-on`](../../packages/sdk/test/local/tools-sandbox-turn-goes-on.test.js) | The time limit of the turn ends the wait. The command is not sent later. | not modelled (no clock) |
| It **never says what it offers**, or the folders get no answer | [`turn-deadlines-pg`](../../packages/sdk/test/local/tools-sandbox-turn-deadlines-pg.test.js) | The turn ends with an error, and the next one works. | not modelled (no clock) |
| It **never answers a stop**, or cannot confirm the end | [`cleanup-bound`](../../packages/sdk/test/local/tools-sandbox-cleanup-bound.test.js), [`ended-sessions-pg`](../../packages/sdk/test/local/tools-sandbox-ended-sessions-pg.test.js) | Other sandboxes do not wait. The stop is repeated, and no second pod starts before it is confirmed. | [`CleanupPass`](../formal/tools-sandbox/ToolsSandboxCleanupPass.tla), [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla) |

**The database fails**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| PostgreSQL **ends one connection** in the middle of a transaction. Three transactions are tested | [`job12a-pg`](../../packages/sdk/test/local/tools-sandbox-job12a-pg.test.js) | The Worker does not crash. The next try works. | [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla) |
| The **answer to a commit is lost** | [`unanswered-requests-pg`](../../packages/sdk/test/local/tools-sandbox-unanswered-requests-pg.test.js) | The second try finds what the first one wrote. Nothing exists twice. | [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla), [`SaveLock`](../formal/tools-sandbox/ToolsSandboxSaveLock.tla) |
| PostgreSQL ends a transaction because of a **deadlock** | [`unanswered-requests-pg`](../../packages/sdk/test/local/tools-sandbox-unanswered-requests-pg.test.js) | The delete of a session runs again and succeeds. | not modelled |
| PostgreSQL **restarts** during a command, a start or a stop | [`database-restart-pg`](../../packages/sdk/test/local/tools-sandbox-database-restart-pg.test.js), [only on request](#when-postgresql-restarts) | No command runs twice. The next message works. The clean-up goes on. One fault is known: after a restart during a start, the answer is missing in the chat. | not modelled |
| PostgreSQL **changes over to another machine** | **not tested** | The same. | not modelled |

**Two things happen at the same time**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| **Two Workers start** the same Shared sandbox | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | One pod starts, and all sessions use it. | [`Start`](../formal/tools-sandbox/ToolsSandboxStart.tla) |
| **Two sessions write** in one clone | [`parallel-writers`](../../packages/sdk/test/local/tools-sandbox-parallel-writers.test.js) | By default, both work. If the host asks for one writer, the second reads that the clone is busy. | [`Members`](../formal/tools-sandbox/ToolsSandboxMembers.tla) |
| **Two sessions use the same number** for a command | [`conformance`](../../packages/sdk/test/unit/tools-sandbox-conformance.test.mjs) | Neither gets the result of the other, and neither can end its command. | [`Members`](../formal/tools-sandbox/ToolsSandboxMembers.tla) |
| A **message comes during a stop** | [`failure-list`](../../packages/sdk/test/local/tools-sandbox-failure-list.test.js) | It waits for the end of the stop and then runs in a new pod. | [`Lifecycle`](../formal/tools-sandbox/ToolsSandboxLifecycle.tla) |
| **Two Workers start the clean-up** | [`cleanup-durable`](../../packages/sdk/test/local/tools-sandbox-cleanup-durable.test.js) | One run exists. | [`CleanupDriver`](../formal/tools-sandbox/ToolsSandboxCleanupDriver.tla) |

**An upgrade**

| What we break | Test file | What must be true afterwards | Formal model |
|---|---|---|---|
| The **database of an older release** gets the new tables | [`migrations-ops`](../../packages/sdk/test/local/tools-sandbox-migrations-ops.test.js), [`lf1-and-migrations-pg`](../../packages/sdk/test/local/tools-sandbox-lf1-and-migrations-pg.test.js) | Every old session still has its place. An interrupted migration can run again. | not modelled |
| A **session of an older release** goes on. Its old program runs from the copy in our source | [`older-sessions`](../../packages/sdk/test/local/tools-sandbox-older-sessions.test.js) for 0.8.28 (version 1.0.89), [`orchestration-older-versions-compat`](../../packages/sdk/test/local/orchestration-older-versions-compat.test.js) for older ones | It works on with its old program, then moves to the new one. It keeps its conversation, its facts and its place. | not modelled |
| An **older clean-up** still runs | [`cleanup-upgrade`](../../packages/sdk/test/local/tools-sandbox-cleanup-upgrade.test.js) | It ends, and the new one starts and finishes its work. | [`CleanupDriver`](../formal/tools-sandbox/ToolsSandboxCleanupDriver.tla) |
| A **Worker of the older release** works, and the new one replaces it | **not tested**, only [by hand](#tried-by-hand-for-this-release) | Sessions and commands go on. | not modelled |

## Tried by hand for this release

Does a real pod behave like the stand-in? For this release, people tried the most important failures on a test cluster on AKS.

Take one example. An agent ran a command in a Kata sandbox, which is a small virtual machine. In the middle of it, the test killed the Worker. A second Worker started, asked the pod, and gave the agent the result. The command had run once.

**Most of these trials show one good run on one day. Only the restart of PostgreSQL has an automatic test.** Most of them used a development version from the days before the last one.

| What was tried | Where | What happened |
|---|---|---|
| The Worker was killed, or shut down, during a command | Kata | The command ran once. The next Worker took its result |
| The Worker was replaced during a command, as in a rollout | Linux container, Kata | The same |
| The pod was deleted during a command | Linux container, Kata | The agent read that the command was cut. The next one worked in a new pod, with the files. The first version said "it may still run", which was wrong. It was corrected and tried again |
| The network between Worker and pod was blocked for about a minute | Linux container, Kata | The command went on, also when it ended during the break. The agent got its result, and nothing ran twice |
| A sandbox with a disk stopped because nobody used it | Kata | It came back in a new pod, with the files of its disk |
| PostgreSQL ended as in a crash, or was shut down. It came back after 5, 20 or 90 seconds | PostgreSQL and the stand-in on one computer, no cluster | In 14 runs no command ran twice, and the next message always worked. The chat can differ, see [below](#when-postgresql-restarts) |
| A session was deleted | Linux container | Its pod and its locks were gone |
| An upgrade from 0.8.28, from 0.8.27 and from 0.8.24. The old release was built from its source | PostgreSQL on one computer, no cluster | Sessions that rested, waited or worked went on, and so did sub-agents and Workflow steps. All kept their conversations |
| The way back to 0.8.28 | The same | What still had the old version went on. A session or a Workflow that had moved to the new version failed about 5 minutes after something woke it |

Not tried on a cluster: a restart of PostgreSQL during a command, the failure of a whole machine, this upgrade, and gVisor. Windows sandboxes ran only with an earlier version.

### When PostgreSQL restarts

What does Ana see when the database crashes while her agent works? Suppose that it comes back after 20 seconds. Then the moment of the crash decides:

| PostgreSQL crashed while | With a sandbox | On the Worker, as before this feature |
|---|---|---|
| a command ran, and it still runs when PostgreSQL is back | The command ran once. Ana gets one answer | The command ran **twice**. Ana gets one answer |
| a command ran, and it ended before PostgreSQL was back | The command ran once. Ana gets her answer, and in 3 of 4 runs a second one | The command ran once. **Ana gets no answer** |
| the sandbox started | The command did not run. **Ana gets no answer** | There is no sandbox to start |

In all these cases her next message worked. After a quick restart of 5 seconds, no command ran twice, with or without a sandbox. Each answer in the table comes from two to six runs, with one Worker and a scripted model.

**Why does a command in a sandbox not run twice?** PilotSwarm notes each call in PostgreSQL before it sends the call. After the crash the turn starts again, finds the note, and asks the pod for the result. A command on the Worker has no such note.

**Why can an answer be missing?** PilotSwarm tries to write each entry of the chat twice, 3 seconds apart, and then gives up. The answer stays in the saved conversation, so the agent knows it. Only the chat does not show it.

**Why can a second answer come?** The first try of the turn answers just after PostgreSQL is back. By then a second try has begun, and it answers too. It reads the result of the command and does not run it again.

A test repeats the column "With a sandbox" and a restart during a stop. It stops the database server itself. So it needs a PostgreSQL on the same machine that nothing else uses, and not one in a container. The empty file is your permission:

```bash
cd packages/sdk
touch /path/to/data/pilotswarm-tests-may-stop-this-server
export DATABASE_URL=postgresql://postgres@localhost:5432/postgres     # the server of this data folder
PS_TEST_PG_DATA=/path/to/data npx vitest run test/local/tools-sandbox-database-restart-pg.test.js
```

Run it as the owner of the data folder, or as root. It needs about 4 minutes. Without `PS_TEST_PG_DATA`, its five cases are skipped.

## What a green pull request proves

**Not enough to approve it.** The checks that run by themselves use no PostgreSQL.

Take one example. Somebody removes a lock from the SQL that starts a sandbox. The unit tests keep their data in memory, so every check stays green. In production, two Workers now start two pods for one sandbox. Only the PostgreSQL tests can find this.

So start the missing tests before you approve:

| If the pull request changes | Start | What it adds |
|---|---|---|
| Anything in this feature | The comment `/test all` on the pull request. You need write access | All PostgreSQL tests, the HorizonDB tests and the tests with a real model. It covers the failures above, except a restart of PostgreSQL |
| What PilotSwarm writes to PostgreSQL during a command, a start or a stop | [The restart test](#when-postgresql-restarts), by hand | PostgreSQL goes away in the middle and comes back |
| The order of steps in a start, a stop, a command or the clean-up | [The formal models](#formal-models), by hand | Every order of the steps, in a small model |
| What a person sees in the portal | [The browser tests](#portal-web-api-cli-and-browser-tests), by hand | Desktop and phone |
| Code that every session uses | [The whole suite in the stand-in](#the-whole-suite-in-the-stand-in-sandbox), by hand | The old tests, once more in a sandbox |
| The contract of a provider | [Your provider on a real cluster](#test-on-a-real-cluster), by hand | Everything that the stand-in cannot show |

`/test all` tests one commit. After a new commit, write the comment again.

## Before you start

1. Build the SDK in the root folder of the repository. Many tests load the built files, so build again after each change in `src/`.

   ```bash
   npm run build --workspace=pilotswarm-sdk
   ```

2. Start the test database as described in [Local tests and CI setup](../developer/contributing/local-ci-and-tests.md#3-run-the-complete-stock-postgresql-suite).
3. Tell the tests where the database is. A direct `npx vitest` command does not read your `.env` file.

   ```bash
   export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/durable_copilot
   ```

Without this setting, the tests look for a database named `pilotswarm` on `localhost`. For safety, they ignore a `DATABASE_URL` that points to another machine. If your test database is on another machine, set `PS_TEST_DATABASE_URL`.

Run the commands on this page in `packages/sdk`, unless the text names another folder.

## Which tests to run after a change

You changed one part. Which files can find your mistake? Suppose that you changed how a lost connection is handled. Then run `stop-and-lost-connection`: it cuts the connection during a command and checks what the agent reads.

Always run the [unit tests](#unit-tests) first. Then take the row of your part. These words appear in it:

- The **journal** is the table in the database with one row for each command. It says if the command waits, runs or has ended, so another Worker can take over.
- The **provider** starts and stops the pods of one platform. The provider contract is the list of rules that every provider must follow.
- The **Cleanup Workflow** is a Workflow of PilotSwarm itself. It starts one pass of the clean-up after the other. One such series is a **Cleanup run**.

| You changed | Run | What these files test |
|---|---|---|
| The provider contract | `node --test test/unit/tools-sandbox-conformance.test.mjs` | Good and bad orders of calls to one provider |
| Your own provider | Call `runToolsSandboxProviderContractSuite` in your own test ([guide](./provider-reference.md#running-the-contract-conformance-suite)) | The same, with your provider |
| How a command goes on after a restart | `npx vitest run test/local/tools-sandbox-turn-goes-on` | Whole sessions whose Worker shuts down, and what the next one tells the agent |
| What happens when something fails | `npx vitest run test/local/tools-sandbox-failure-list test/local/tools-sandbox-stop-and-lost-connection` | Refused starts, lost pods, lost messages, a killed Worker, a cut connection |
| Commands in the background, and **Stop** | `npx vitest run test/local/tools-sandbox-parts-together` | A background command together with a restart, a **Stop**, a new message or the end of the session |
| Folders, the home folder, or clones | `npx vitest run test/local/tools-sandbox-new-folders test/local/tools-sandbox-home test/local/tools-sandbox-portal-workspace` | New folders for a running sandbox, the read-only home, and the files that the portal shows |
| The Cleanup Workflow | `npx vitest run test/local/tools-sandbox-cleanup` | Its start, pause, repair and upgrade, and two passes at the same time |
| Migrations or stored procedures | `npx vitest run test/local/tools-sandbox-migrations-ops test/local/tools-sandbox-*-pg.test.js` | Old tables that get the new columns, and the rules that the database itself keeps |
| The tools or MCP servers that a model sees, or GPT edit tools | `npx vitest run test/local/tools-sandbox-visible-tools test/local/tools-sandbox-isolation test/local/tools-sandbox-image-tools test/local/tools-sandbox-gpt-edit-tools` | The list of tools that the real Copilot CLI offers, and where each tool runs |
| Workflow scripts | `npx vitest run test/local/workflow-sandbox-script test/local/workflow-script-in-sandbox` | Script steps in a sandbox: their tools, time limit, retry and end |
| The portal, the Web API, the CLI or MCP | The commands in [Portal, Web API, CLI and browser tests](#portal-web-api-cli-and-browser-tests) | Lists, buttons and answers |
| Code that every session uses | [The whole suite in the stand-in sandbox](#the-whole-suite-in-the-stand-in-sandbox) | All other tests, in a sandbox |

`npx vitest run` takes the start of a file name, so one command can run several files.

## The kinds of tests

Start with the fastest test that can find your mistake. The tests further down in this picture use more real parts, but they need more time. The last box is **not in this repository**: you do it yourself, on your cluster.

```mermaid
flowchart TD
    unit["Unit tests<br/>No database"] --> conf["Provider conformance suite<br/>The contract of one provider"]
    conf --> pg["PostgreSQL tests<br/>Real Worker, portal and Copilot CLI,<br/>stand-in sandbox, scripted model"]
    pg --> wf["Workflow script tests<br/>Script steps in a sandbox"]
    pg --> e2e["Portal, Web API, CLI and browser tests<br/>Desktop and phone"]
    pg --> hdb["HorizonDB tests<br/>The same tests on HorizonDB"]
    pg --> llm["Real-model tests<br/>A real model uses the tools"]
    wf -.-> aks["Not in this repository:<br/>your provider on a real cluster"]
    e2e -.-> aks
    hdb -.-> aks
    llm -.-> aks
    tla["Formal models<br/>Every order of steps, in a small model"] -.-> pg
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef spec fill:#ddd6fe,stroke:#5b21b6,color:#1e293b
    classDef cluster fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class unit,conf,pg,wf ps
    class e2e host
    class hdb,llm data
    class tla spec
    class aks cluster
```

This table shows what each kind of test needs and which GitHub workflow runs it. The times are rough values for a computer with 8 processors and a local PostgreSQL.

| Tests | Run on GitHub by | You need | Time |
|---|---|---|---|
| **Unit** | PR checks | The built SDK | About 20 seconds |
| **Conformance** | PR checks | The built SDK (and Linux for the stand-in) | Less than 30 seconds |
| **PostgreSQL** | Tests | PostgreSQL | About 1 minute for most files; 25 minutes or more for all |
| **Workflow scripts** | PR checks (unit), Tests (the others) | PostgreSQL for the files in `test/local` | A few minutes |
| **Portal, Web API, CLI** | PR checks | The built packages | Seconds |
| **Browser** | Nobody | Chromium | About 1 minute |
| **Real model** | Tests | PostgreSQL and access to a model | A few minutes |
| **HorizonDB** | Tests, if the run asks for it | A HorizonDB test database | Much longer than PostgreSQL |
| **Formal models** | Nobody | Linux/WSL, `java` 17+ on `PATH`, Python 3, TLA+ 1.7.4 | Seconds for most cases, more than an hour for the two largest |
| **Real cluster** (not in this repository) | Nobody | A cluster with your provider | Depends on the cluster |

The PR checks run by themselves. **Tests** runs only after the comment `/test all`, or when a maintainer starts it by hand. Where the table says "Nobody", run the tests yourself when you change that part.

### Unit tests

```bash
node --test test/unit/tools-sandbox-*.test.mjs
```

These tests check single parts: the rules for folders, the choice of tools, the journal, the error codes and the types. They keep their data in memory. They cannot show that the SQL is right or that the parts work together.

### Provider conformance suite

```bash
node --test test/unit/tools-sandbox-conformance.test.mjs
```

The suite checks that a provider keeps its contract. For example, a command runs once even if its request comes twice. A Worker that another Worker has replaced is refused. Here it runs against the Worker's own provider and the stand-in. You can run the same suite, `src/testing/tools-sandbox-contract-suite.ts`, against your provider.

It does not call `getExecutorCapabilities` (including image tools and MCP servers), `moveToBackground` or `exchangeScript`, and it does not check isolation, network rules or disks. [Writing a ToolsSandbox provider](./provider-reference.md) explains how to test these.

### PostgreSQL tests

```bash
npx vitest run test/local/tools-sandbox-scenarios-dedicated.test.js   # one file
npx vitest run test/local/tools-sandbox-                              # all files
```

These are the main tests of the feature. The Worker, the portal, the Copilot CLI and the database are real. Only two parts are replaced: the sandbox is the stand-in, and the answers of the model come from a script. The tests follow whole sessions, also through a restart of the Worker, a **Stop** and the loss of a sandbox.

Files with `-pg` in their name check mainly the rules in the database. Files with `-real-cli` check mainly the tools that the Copilot CLI offers. `tools-sandbox-turn-goes-on.test.js` is the longest file and needs 20 to 40 minutes.

Because the model follows a script, these tests do not show whether a real model understands the tools.

### Workflow script tests

```bash
node --test test/unit/workflow-sandbox-script*.test.mjs test/unit/workflow-script-in-sandbox.test.mjs
npx vitest run test/local/workflow-sandbox-script test/local/workflow-script-in-sandbox
npx vitest run test/local/tools-sandbox-shared-workflow-script test/local/tools-sandbox-script-leftover-pg
```

These tests check that a script step runs in the sandbox of its session and can call its tools. They also check its time limit, and what happens when its Worker shuts down. If you write your own provider, `test/fixtures/script-messages.examples.json` shows the messages that its `exchangeScript` must handle.

### Portal, Web API, CLI and browser tests

Run these commands in `packages/app`. The browser tests need Chromium, which you install once with `npx playwright install chromium`.

```bash
node --test ui/core/test/tools-sandbox-*.test.mjs        # state of the user interface
node --test web/test/tools-sandbox-*.test.mjs            # Web API
node --test mcp/test/unit/tools-sandbox-parity.test.mjs  # MCP
node --test cli/test/sandboxes-cli.test.mjs              # CLI
npm run test:e2e -- tools-sandbox                        # browser, on desktop and phone sizes
```

The browser tests keep the list of sandboxes in memory. They check what a person sees and can select, not a complete turn on a Worker.

### Real-model tests

Set the access to your model first (or point `PS_MODEL_PROVIDERS_PATH` at a model catalog with a key), because this command does not read `.env` either:

```bash
export GITHUB_TOKEN=<token with Copilot access>
npx vitest run --config vitest.suite.config.js --project real-model test/local/everyday-work-real-model.test.js
```

A real model gets everyday tasks, for example to repair a bug. The test then checks the files on the disk, not the words of the model. Each task runs once, so one good result is a sample and not a proof.

By default, the tools run on the Worker. Put `PS_TEST_PLACE=proc-runtime24` before the command to run them in the stand-in sandbox. [When a test may call a real model](../developer/contributing/local-ci-and-tests.md#when-a-test-may-call-a-real-model) explains when such a test is right.

`tools-sandbox-sdk-v2-real-model.test.js` always uses the stand-in sandbox. A real model runs a command, writes and reads a file, and waits for a background command, once with Copilot SDK 1.0 and once with 2.0. The test stays until 2.0 is the default.

### HorizonDB tests

First create `.env.horizondb` as described in [Add your own HorizonDB test database](../developer/contributing/local-ci-and-tests.md#4-add-your-own-horizondb-test-database). Then run this command in the root folder of the repository:

```bash
./scripts/run-tests.sh --with-horizondb tools-sandbox-over-pg
```

It runs the files whose name matches on HorizonDB. The result shows that the migrations, procedures and locks work there too. HorizonDB answers more slowly, so the scaled time limits in the tests are ten times longer.

`./scripts/run-tests.sh --all-providers` runs the whole suite on PostgreSQL and then most of it on HorizonDB, including all sandbox files. If `.env.horizondb` is missing, the command leaves HorizonDB out and says so. Such a run proves nothing about HorizonDB.

### Formal models

Can the pod get lost at a bad moment that no test meets? A test loses it at one moment. A **formal model** describes the same steps in a small language, TLA+. The tool TLC then tries every moment and every order of the steps.

Take the case `tsbx.end.safe`. It has one session with two turns, two commands and two pods. At any step the Worker can die, the pod can die, the connection can break, or a person can press **Stop**. TLC followed every order, and found no way in which a command runs twice or the agent reads a false end.

A model checks the design and not the code. In the code, comments with `TLA+:` name the matching step, and a person must keep both equal. Each model covers one part. Nothing checks all parts together.

| Model | What may happen, at any step | What must stay true | Limits of one case |
|---|---|---|---|
| `CallEnd`: how a command ends | A Worker dies, shuts down or wakes up late. The pod dies, its program starts again, the connection breaks. Somebody presses **Stop** | A command runs at most once. The agent reads no false end. A locked folder is free only when nothing writes any more | 2 commands, 3 turns, 2 pods, 1 or 2 failures |
| `Start`: a start that ends badly | The provider refuses, has no room or gets no more questions. Two processes start the same sandbox | At most one pod runs, and none is forgotten | 2 processes, 3 pods |
| `PodChange`: a turn begins | The pod stops and the next one starts. Another Worker takes over | The new pod is not asked about old commands | 2 commands, 3 pods |
| `Lifecycle`: from the first start to the delete | A Worker dies between any two steps. Answers are lost. The session is deleted, restored or stopped | No second pod starts before the end of the first one is confirmed. A deleted session never runs again | 2 sessions, 3 pods |
| `Over`: the end of a sandbox | The same, and a session that has ended | Its disk goes only after the last pod | 1 session, 2 pods |
| `Members`: a Shared sandbox | A session moves to another Worker, leaves, or gets new tools | Nobody ends or reads the command of another session | 2 sessions |
| `SaveLock`: a save in the portal | The portal dies or stands still. Answers are lost or late | An old save never replaces newer work | 1 save, 1 other writer |
| `Script`: script steps of a Workflow | A Worker dies or loses its step. The program in the pod starts again. The run is cancelled | A script never runs twice at the same time. The next step waits until nothing of the last one runs any more | 2 steps, 2 Workers, 2 failures |
| `CleanupDriver`: the Cleanup run | Workers start again, two start it at once, an administrator stops it, a new version comes | At most one run is active. A stop by a person stays | 2 starters |
| `CleanupPass`: one pass | A pass dies, hangs, or overlaps with the next one | Each piece of work ends once, and never before the provider confirmed it | 1 piece of work, 2 passes |
| `FolderChange`: new folders | A Worker dies during the start. The new pod does not start | A command runs only in its own folders | 3 changes, 2 failures |
| `CancelDrain`: **Stop** during a shutdown | The note about the **Stop** is written late | The next Worker sees the note | 1 command |
| `DefinitionDrift`, `CatalogDiscovery`: tools of an image | The image and its tools change during a turn | No tool runs with input for another version | 3 images |
| `NamedCheckout`, `WriterCommitWindows`: folders and files | The service of the example dies. Another program changes the same file | No work of somebody else is deleted | 1 folder or file |

Four things are in no model. These are the time that something takes, a failure of the database itself, the rules of a cluster, and a lost pod during a script.

**In the last complete run, all 536 cases ended as expected.** It ran on 29 December 2026 with TLC 2.19. In 104 cases, no rule may break, and none did. In the other 432, TLC must find something, and it did. The largest case had 80 million different states. Most cases needed a few seconds, ten needed more than 5 minutes, and the longest needed 76 minutes.

**GitHub runs none of these models.** If you change the order of steps in the journal, a start, a stop or the clean-up, change the model first and run it yourself. You need Linux or WSL, Java 17 or newer, Python 3 and the file `tla2tools.jar` in version 1.7.4. `TLA_TOOLS` names the folder with that file. Run the commands in `docs/formal/tools-sandbox`:

```bash
./check-packet.sh                                              # must print OK
export TLA_TOOLS=/path/to/tla TLC_CASE_SECONDS=7200            # without a limit of its own, a case stops after 5 minutes
./run-tlc.sh results ToolsSandboxStart                         # one model; without its name, all models
python3 ../tlc_cases.py clean .                                # removes the generated settings
```

Is a red case a problem? Not always. Most cases contain a mistake on purpose, and TLC **must** find it. This shows that the model can see such a mistake at all. Others ask for a certain moment, such as a restarted turn that gets the result of its old command. TLC must reach it. So compare two values for each case: `expected` in `cases.json`, and the exit code in `results/executions.tsv`.

```text
case                       expected                               exit code   verdict
tsbx.end.live              PASS                                   0           good: no mistake exists
tsbx.end.fault.sent-once   VIOLATION:Inv_NeverStartedNeverRuns    12          good: TLC found the mistake on purpose
tsbx.end.live              PASS                                   12 or 13    BAD: the design has a mistake
tsbx.end.fault.sent-once   VIOLATION:Inv_NeverStartedNeverRuns    0           BAD: the model is blind for it
any case                   any                                    124         no result: the time was over
```

With 12 and 13, also look into `tlc.log` of the case: it must name the same rule as `expected`. If `java` is missing, the script stops at once with "SANY failed" and exit code 4. In all other cases its own exit code says nothing.

After a change, update `SHA256SUMS`, or the scripts refuse to run. [How to change a model](../formal/README.md#3-adding-or-updating-models) lists the steps, and the [list of models](../formal/tools-sandbox/README.md) says what each one leaves out.

### Test on a real cluster

Does your provider separate a command from everything else? **No test in this repository can answer this, because none starts a pod.** You check it yourself, on your cluster.

Begin with the failures, because small tests rarely show them. Start a command such as `echo start >> runs.txt; sleep 120; echo end`. While it sleeps, do one of these things:

| What you do while the command runs | What must be true afterwards |
|---|---|
| End its Worker | Another Worker brings `end`. `runs.txt` has one line |
| End its pod | The agent reads that the command was cut. The next command runs in a new pod |
| Cut the network between Worker and pod for a minute | The agent gets `end`. Nobody reports the pod as lost |
| Restart PostgreSQL, or change over to another machine | The session goes on. `runs.txt` has one line |

Then check what the stand-in cannot show:

- **Isolation:** a command cannot reach a Worker, another sandbox, a database or the secrets of the machine.
- **Network:** blocked addresses stay blocked, and allowed ones, such as package registries, answer.
- **Disks:** the rights of each folder are right, and a folder that somebody deleted is noticed.
- **Images:** the programs that a profile names are in the image.
- **Start time:** a new sandbox, and also a new machine, is ready within the time limits.

At the end, run the conformance suite in a test file of your own, and the whole suite with `PS_TEST_SANDBOX_MODULE`. The [provider guide](./provider-guide.md#how-to-prove-it) has a longer list.

## The whole suite in the stand-in sandbox

Most tests in this repository were written for sessions on the Worker. With `PS_TEST_PLACE`, the same tests run once more, but each session that names no place gets a sandbox of its own. This finds code that works only on the Worker.

```bash
# One file, with a report
PS_TEST_PLACE=proc-runtime24 PS_TEST_PLACE_REPORT=/tmp/place.jsonl \
  npx vitest run --config vitest.suite.config.js --project local test/local/turn-control.test.js

# All files
PS_TEST_PLACE=proc-runtime24 npx vitest run --config vitest.suite.config.js --project local
```

The complete run takes longer than the normal suite, because each session starts its own processes. It leaves out the tests of tool sandboxes, because they choose their places themselves.

| Setting or file | What it does |
|---|---|
| `PS_TEST_PLACE` | The profile for all sessions. The stand-in has `proc-runtime24` |
| `PS_TEST_PLACE_REPORT` | A file that gets one line for each test file, with its sandboxes and tool calls. A test file without a tool call in a sandbox proves nothing about sandboxes |
| `PS_TEST_PLACE_START_MS` | Makes the first start of each sandbox slower, as on a real cluster |
| `PS_TEST_SANDBOX_MODULE` | A file that exports `createToolsSandboxProvider({ profileId, folderOf })`. With it, the suite uses your provider instead of the stand-in |
| `test/place-pass-files.json` | The tests that are left out, each with the reason. Add a test only if it must run on the Worker |

The comment at the top of `test/helpers/place/plugin.mjs` lists more methods that your provider module can have.

## Write a new test

Use the fastest kind of test that can fail because of your bug. For a whole session, use `startScenarioStack()`. It starts a Worker, a portal, the stand-in sandbox and a scripted model:

```mermaid
flowchart TB
    test["Your test"] -->|"call, waitForTurn"| portal["Portal and Web API"]
    test -.->|"restartWorker"| worker["Worker"]
    portal --> db[("PostgreSQL")]
    worker --> db
    worker --> cli["Copilot CLI"]
    worker --> prov["Stand-in sandbox provider"]
    test -.->|"faults"| prov
    cli --> model["Scripted model<br/>respond(request, position)"]
    prov --> proc["Processes and folders<br/>on your computer"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class test person
    class portal,worker,cli ps
    class prov,proc host
    class db,model data
```

This is a complete test. Save it as a file in `test/local`:

```js
import "../helpers/tools-sandbox-on.js";
import { expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL, startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);

it("runs a command of the agent in the sandbox of the session", { timeout: 120_000 }, async () => {
    const stack = await startScenarioStack(getEnv(), { respond: (_request, { step }) => (step === 0
        ? { tools: [{ name: "bash", args: { command: "echo hello", description: "say hello" } }] } : { content: "Done." }) });
    try {
        const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } });
        await stack.call("sendMessage", { sessionId, prompt: "Say hello." });
        expect((await stack.waitForTurn(sessionId)).content).toBe("Done.");
        expect([...stack.provider.invokeCountByCallId.values()]).toEqual([1]);
    } finally {
        await stack.stop();
    }
});
```

The last check is the important one: it shows that one command ran, once, in the sandbox. The scripted model says "Done." even if no command ran.

`respond(request, position)` plays the model. It returns either `{ tools: [...] }` or `{ content: "..." }`. `position.step` counts the answers in this turn from 0, and `position.lastUserText` is the message of the user. Decide only from these two values, because the same request can come again after a restart and must get the same answer.

### Break something on purpose

Many bugs appear only when something fails. So how do you end the pod of a command that runs? This is a complete test. It does this and then checks two things: what the agent read, and how often the command ran.

```js
import fs from "node:fs";
import path from "node:path";
import "../helpers/tools-sandbox-on.js";
import { expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { FIXTURE_QUALIFIED_MODEL, startScenarioStack } from "../helpers/tools-sandbox-scenario-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const bash = (command) => ({ tools: [{ name: "bash", args: { command, description: "work" } }] });

it("the pod is lost during a command: the agent reads it, and the command ran once", { timeout: 120_000 }, async () => {
    const answers = [];
    const stack = await startScenarioStack(getEnv(), { respond: (_request, { step, toolResults }) => {
        if (step === 0) return bash("echo run >> runs.txt; sleep 60");
        if (step === 1) { answers.push(toolResults.at(-1)); return bash("cat runs.txt"); }
        return { content: `The file says: ${toolResults.at(-1)}` };
    } });
    try {
        const { sessionId } = await stack.call("createSession", { model: FIXTURE_QUALIFIED_MODEL, toolsSandbox: { kind: "dedicated", profileId: "proc-runtime24" } });
        await stack.call("sendMessage", { sessionId, prompt: "Do the work." });

        // 1. Wait until the command runs. It works in the folder of the provider, in the home of the test person.
        const runs = path.join(stack.aliceSandboxDir, "runs.txt");
        await expect.poll(() => fs.existsSync(runs), { timeout: 60_000 }).toBe(true);

        // 2. Break it: the pod is gone, with everything that runs in it.
        const lost = stack.provider.observedAcquires.at(-1).allocationId;
        await stack.provider.simulateAllocationLost(lost);

        // 3. Check the end.
        const turn = await stack.waitForTurn(sessionId);
        expect(answers.at(-1)).toContain("This command was cut");                      // the agent knows it
        expect(fs.readFileSync(runs, "utf8")).toBe("run\n");                           // nobody ran it again
        expect(turn.content).toContain("run");                                         // the next command worked
        expect(stack.provider.observedAcquires.at(-1).allocationId).not.toBe(lost);    // in a new pod
    } finally {
        await stack.stop();
    }
});
```

Four names in this test need an explanation:

- **`toolResults`** has the answers of the tools that the model has just got. So the first answer that the test keeps is that of the lost command.
- **`stack.provider`** is the stand-in provider of this test. It has the methods of a real provider, and more: it can break things, and it remembers its calls.
- **`allocationId`** names one start of a sandbox, so in real life one pod. PilotSwarm makes it and hands it to the provider. The stand-in keeps each request in `observedAcquires`, and the last one has the ID of the pod that runs now.
- **`simulateAllocationLost(allocationId)`** ends all processes of this start. Every later question about it gets the answer "lost".

The rule for every such test: wait until the command runs, break one thing, and then count. A test that only checks the last answer also passes when the command ran twice.

You can break these things too. A lost message has two forms, because an error and silence lead to different code:

| What fails | How to do it |
|---|---|
| The provider **refuses** a start | Option `beforeAcquire`: throw a `ToolsSandboxProviderError` |
| The provider **never answers** a start | Option `beforeAcquire`: return a promise that stays open. Set a short `turnTimeoutMs` |
| A request is lost, and the Worker **gets an error** | Option `losesRequest`: throw a `ToolsSandboxProviderError` with the code `PROVIDER_UNAVAILABLE` |
| A request is lost, and the Worker **hears nothing** | Option `losesRequest`: return `true` |
| The question about an earlier command is slow, or fails | Option `beforeLookup`: wait, or throw |
| A command does not end after **Stop** | Option `keepRunningOnCancel: true` |
| The Worker shuts down, and another one goes on | `await stack.restartWorker({ whileDown })` |
| The Worker is killed | `forkScenarioWorker(stack, name)` from `tools-sandbox-worker-process.mjs`, then `kill()` |
| The pod is lost | `await stack.provider.simulateAllocationLost(allocationId)` |
| The answer of a command is lost, or a request comes twice | Replace `invoke` in the object that `stack.provider.acquire` returns. `tools-sandbox-failure-list.test.js` does this |
| The tool program in the pod starts again | `simulateChannelRestart(allocationId)` of `SupervisedProcessToolsSandboxProvider` |
| Nobody can confirm that a sandbox has ended | `setBlockTermination(allocationId, true)` of the same class |

`tools-sandbox-failure-list.test.js` collects such changes in an object with the name `faults`. The test sets `faults.invoke`, `faults.lookup`, `faults.cancel`, `faults.acquire` or `faults.stop` to a function, and this function then runs in place of the real call. The object belongs to that file, so copy its `withStack` if you need it.

### Other helpers

The helpers are in `test/helpers`, unless the table says something else.

| Helper | What it gives you |
|---|---|
| `createInMemoryToolsSandboxStores()` in `src/testing` | The journal, the rights and the locks in memory, for unit tests |
| `in-memory-tools-sandbox-store.mjs` | The list of sandboxes in memory, for tests of the portal, the Web API and the CLI |
| `supervised-process-tools-sandbox.mjs` | The stand-in provider |
| `tools-sandbox-scripted-session.mjs` | The real Copilot CLI without a database, to check visible tools and answers of commands |
| `tools-sandbox-scenario-harness.mjs` | The complete stack of the example above |
| `script-sandbox.mjs` | A sandbox that can run Workflow scripts |

### Common mistakes

- **You tested old code.** Build the SDK after each change in `src/`.
- **The feature is off.** Tool sandboxes are off in a new database. Import `../helpers/tools-sandbox-on.js`, as the example does.
- **The test can never fail.** Take your correction out once. The test must then fail, and with the message that you expect.
- **The test fails for another reason.** Read the message. A missing folder, for example, also stops a session at its start.
- **The test waits a fixed time.** Wait for the event itself with `expect.poll`. Its default limit is only one second, which is too short for the start of a program, so set `timeout`.
- **The test reads the output of a background command only once.** The program may not have written yet. Read until the text is there.
- **The time limits fit only a fast database.** Multiply them with `testTime` from `local-env.js`.
- **The test looks at the data of other tests.** All files share one database server. Look only at your own schema, and use `lock-waits.mjs` to find locks that your own connections hold.
- **The test leaves programs running.** Call `await stack.stop()` in `finally`.
