# Tool sandboxes: operator guide

A tool sandbox is a separate container or virtual machine in which an agent runs its commands. As the operator, you decide which kinds of sandboxes your deployment offers, who may use them, and what they may cost. This page takes you from the first setup to an upgrade.

Three other pages help you with the rest:

- [Brain and hands](./brain-and-hands.md) explains why the conversation and the commands are separate.
- The [user guide](./user-guide.md) shows what people see and do.
- The [provider guide](./provider-guide.md) is for the developer who connects PilotSwarm to your platform.

## Before you start

**Do you already run PilotSwarm?** Then do the [upgrade](#upgrade) first. Your deployment needs the first release with tool sandboxes, or a newer one. Release 0.8.28 and older ones have no sandboxes. The upgrade needs a full stop, also if you never use a sandbox.

PilotSwarm does not create containers itself. A small program, the **provider**, does this on your platform, and you add it to your deployment. You need these five things:

- **A sandbox provider.** It starts, stops and deletes the sandboxes. It should also label each container with its sandbox ID and its owner, because PilotSwarm has no list of all sandboxes. PilotSwarm ships the interface but no finished provider, so write one with the provider guide. The [examples for AKS](./aks-examples.md) show pods, virtual machines and Windows.
- **A folder service that supports sandboxes.** A sandbox works on the same live folders as the Worker. Your [workspace provider](../developer/building/workspace-providers.md) must therefore tell the sandbox which folders to mount. If it cannot, PilotSwarm refuses the sandbox. In the home of a person, a sandbox writes only in `.sandbox/<provider>`.
- **A model for the system agents.** The clean-up of old sandboxes belongs to a system agent. This agent starts only if a model is set up for it. If the agent has never started, there is no clean-up, and you pay for every idle sandbox. Use a shared model provider, or one that is allowed for system use.
- **Sign-in and ownership checks.** By default, every signed-in person can write in every session, and so give commands to its sandbox. Turn the ownership checks on before you offer sandboxes to more than one person.
- **Linux hosts.** The Workers and the portal must run on Linux. The sandboxes themselves can run Windows.

This environment variable of the portal turns the ownership checks on:

```bash
AUTHZ_ENFORCE_OWNERSHIP=true
```

Give each PilotSwarm deployment its own place on the platform, for example its own Kubernetes namespace. Two deployments in one place could delete each other's sandboxes.

## The two kinds of sandboxes

A person who starts a session chooses where its commands run. Here is one person, Ana, with three sessions:

```text
Session            Ana chooses       Its commands run
"Plan the trip"    Worker             on the Worker, without a sandbox
"Fix the login"    Dedicated          in a new sandbox, for this session alone
"Test the login"   Shared, "web"      in the sandbox "web"
```

- **A Dedicated sandbox** belongs to one session. It goes away when that session ends.
- **A Shared sandbox** has a name. Ana creates it first, and then several of her sessions can use it. It stays until she deletes it, even if none of her sessions uses it any more.

A **profile** says what a sandbox looks like, for example "Linux with Node.js". You decide which profiles exist. Ana chooses one for each Dedicated sandbox, and one when she creates "web".

## Switch sandboxes on

This takes two steps. First, you connect the provider. Then you decide who gets sandboxes.

### Connect the provider

Any Worker can continue any session, so every Worker needs the same provider with the same settings. The portal needs it too, because it lists the profiles and restarts sandboxes.

The standard Worker loads your provider from a module. Put the path of the module into `PILOTSWARM_EXTENSION_MODULES`. If your own program starts the Workers, call the same two methods there before the start.

```js
// sandbox-module.mjs, loaded by every Worker
import { sandboxProvider, workspaceProvider } from "./my-providers.mjs";

export async function register(worker) {
  worker.setWorkspaceProvider(workspaceProvider);
  worker.registerToolsSandboxProvider(sandboxProvider);
}
```

The portal does not read this variable for its own process. The standard command `pilotswarm-web` therefore knows no sandbox provider, and you start the portal with a small file of your own:

```js
// portal.mjs, starts the portal
import { startServer } from "pilotswarm/web";
import { sandboxProvider, workspaceProvider } from "./my-providers.mjs";

await startServer({
  port: 3001,
  workers: 0, // the Workers run in their own processes
  workspaceProvider,
  hostExtensions: { toolsSandboxProviders: [sandboxProvider] },
});
```

Restart all Workers and the portal, because a provider can only be added at the start. Then check the portal on the command line, as an administrator:

```bash
export PILOTSWARM_API_URL=https://<your portal>
pilotswarm auth login
pilotswarm sandboxes profiles
```

If the last command lists your profiles, the portal knows the provider. Every `pilotswarm` command on this page needs this address. To test the Workers too, turn the flag on for yourself and run one command in a new sandbox session.

### Turn the flag on

The switch for people is a feature flag, **Tool sandboxes**. It appears in the settings as soon as the portal knows your provider. It is off for everybody, but each person can turn it on for themselves from that moment.

**Example: a trial with two people.** Ana and Ben should try sandboxes first. Open **Settings → Feature flags** and set:

```text
Cluster settings     Cluster setting      Off
                     Personal settings    Allowed
User settings        Ana                 On for this user
                     Ben                  On for this user
```

Everybody else starts with the flag off. But anybody who finds the flag can turn it on, because Ana and Ben need **Personal settings: Allowed**, and this setting applies to all people. PilotSwarm has no list of permitted people. So tell the others that this is a trial. If nobody else may start a sandbox, your provider must refuse them. PilotSwarm tells it the owner with each start.

The other settings are:

- **Everybody:** set the cluster setting to **On** and leave personal settings on **Allowed**. Each person can still turn it off.
- **Nobody:** set the cluster setting to **Off** and personal settings to **Not allowed**. The flag is then off for Ana and Ben too.

The flag decides only about new sandboxes. If you turn it off later, existing sessions keep their sandboxes, and these continue to cost money.

### Set a default

A new session uses the Worker unless its creator chooses something else. If most of your people should work in a sandbox, change this default. You can do it under **Settings → Sandboxes**, or on the command line.

This example makes a Dedicated sandbox the default. `linux-dev` is the ID of a profile, and the [next section](#profiles) shows how you define one:

```bash
pilotswarm sandboxes defaults set --scope deployment --selection dedicated:linux-dev
```

The default can be the Worker or a Dedicated sandbox. It applies only to people whose flag is on, and their own default comes first. A default is a suggestion, not a rule: everybody can still choose the Worker. So you cannot use it to force untrusted code into a sandbox.

## Profiles

People do not choose a provider or an image. They choose a **profile**, which describes one kind of sandbox in words that they understand. Your provider returns the list of profiles. Two or three profiles are enough for most deployments, for example a normal one and one with a stronger wall.

This is a complete example:

```js
{
  profileId: "linux-dev",
  revision: "2026-12-01",
  label: "Linux for development",
  whenToChoose: "For builds and tests of your own code.",
  whatToExpect: [
    "The first command takes about 5 seconds.",
    "Files outside your folders are gone after a stop.",
  ],
  accessSummary: "Own container. Reaches the package sites only.",
  modes: ["dedicated", "shared"],
  available: true,
  programs: ["git", "node", "python3"],
  supportsBackground: true,
  idleTimeoutSeconds: 1800,
  agentInstructions: "Install packages again after a restart.",
}
```

| Setting | What it does |
|---|---|
| `profileId` | The fixed name, unique in the deployment |
| `revision` | The version. Change it with the image, tools or instructions |
| `label`, `whenToChoose`, `whatToExpect` | What people read when they choose |
| `accessSummary` | Describes the walls: isolation and network |
| `modes` | One session alone, several sessions of one person, or both |
| `available` | `false` stops new sandboxes and new starts |
| `programs` | Shows people which programs the image has |
| `supportsBackground` | Whether commands can run in the background |
| `idleTimeoutSeconds` | Stops an unused sandbox. At least 60, no default |
| `agentInstructions` | Tells the agent how to work in this sandbox |

PilotSwarm shows the texts and passes them on, but it does not enforce them. If `accessSummary` says "package sites only", your provider and your network rules must make that true. Never write a secret into a profile, because people and models read it.

**MCP servers of the Worker are not available in a sandbox.** They run on the Worker and have its rights. If people need an MCP server in a sandbox, your provider must [offer it](./provider-guide.md#tools-of-its-own), and your network rules must let the sandbox reach it.

**Always set an idle time.** Without one, a sandbox runs until somebody stops it or its session ends, and an unused Shared sandbox runs on. A sandbox is idle when no command runs in it, not even one in the background. A long build therefore keeps it awake, also when the tool call returned early. The idle time starts when PilotSwarm sees that the build has ended, usually some seconds later. A program that a command leaves running counts too, as long as the provider still reports it as running. A turn of the agent also keeps the sandbox awake, even while the model thinks and no command runs, but for at most one hour after the last command.

### Change a profile

A running sandbox keeps the version with which it started, so a new image interrupts nobody. The next start takes the new version. This works only if you give the profile a new `revision`. Otherwise, PilotSwarm refuses changed tools, because it cannot tell an intended change from a mistake.

Some changes reach further:

- **Changed walls.** If you change `accessSummary`, a stopped sandbox cannot start again. Its owner chose certain walls, and PilotSwarm does not replace them silently. People then need a new session, or a new Shared sandbox. Always change this text when the walls change, because PilotSwarm cannot see the walls themselves.
- **A new idle time.** This is the one setting that also applies to sandboxes that already run.

### Switch a profile off

How do you stop people from using a profile, without losing work? Set `available: false` in the profile. The profile is in the code or the settings of your provider, so you change it there and not in the portal.

```text
Monday    linux-dev has available: true.
          Sandbox A runs. Sandbox B is stopped.
Tuesday   You set available: false.
          A continues to run. B cannot start. Nobody can create sandbox C.
Friday    You set available: true again.
          B starts with its next command.
```

So a stopped sandbox is not lost. It keeps its folders and its disk, and it waits. The same is true if you remove the profile from the list. Its sandboxes can start again when you put the profile back with the same `accessSummary`. The message in the session tells people to start a new session, because it does not know your plans.

PilotSwarm asks the provider for its profiles again and again. If your provider reads its settings each time, you need no restart. If the profiles are fixed in its code, restart all Workers and the portal.

Do not restart a sandbox while its profile is off. The restart stops it, and then it cannot start.

### Change how folders are mounted

If a new version of your workspace provider mounts folders in a different way, stop the running sandboxes first. They keep their old folders until then, and PilotSwarm can refuse their commands.

## Who may do what

A sandbox belongs to the person who started its session, and nobody else can use it for their own sessions. An administrator can end a sandbox to save money or to stop damage, without getting access to the files through it.

| Action | Owner | Administrator | Agent |
|---|---|---|---|
| Start a session in a sandbox | Yes | For themselves | For its owner |
| Stop or restart | Yes | Yes | No |
| Delete a Shared sandbox | Yes | Retire it instead | Owner's management agent |
| Read the files | Yes | No | In its session |
| Set the deployment default | No | Yes | Admin's management agent |
| Stop the clean-up | No | Yes, in the portal | No |

You can take away the power over the sandboxes of other people. With `AUTHZ_ADMIN_SCOPE=cluster`, an administrator still manages flags and defaults, but another person's sandbox looks as if it did not exist. This setting needs the ownership checks.

An agent cannot stop or restart a sandbox, not even its own. Otherwise, one agent could end the work of every session in a Shared sandbox.

## Watch the sandboxes

In normal operation, you have nothing to do. PilotSwarm stops idle sandboxes and tells your provider when it can delete what it kept. You only need to know where trouble shows up.

### Sandbox Manager and the Cleanup run

Who stops a sandbox that nobody uses any more? Two parts share this job:

- **The Cleanup run** does the work. It is a small Workflow that looks every few seconds for sandboxes that are idle, whose session has ended, or whose machine was lost. It never calls a model.
- **The Sandbox Manager** is a system agent. It owns the Cleanup run and reports problems to you. It needs a model.

The Workers start the Cleanup run, not you. Each Worker looks every 30 seconds whether it is there. This is a day with three problems:

```text
09:00  You start the Workers with a provider and a model.
       The Sandbox Manager starts. A Worker then starts the Cleanup run.
10:00  The Cleanup run fails.
       Within 30 seconds, a Worker starts a new one. You do nothing.
11:00  The model does not answer.
       The Sandbox Manager shows an error. The Cleanup run continues.
12:00  An administrator stops the Cleanup run.
       No Worker starts a new one, not even after a restart.
13:00  The administrator restarts the Sandbox Manager.
       Within 30 seconds, a Worker starts a new Cleanup run.
```

So there is no clean-up in only three cases:

1. **An administrator has paused or stopped it.** If it is paused, resume it. If it was stopped, restart the Sandbox Manager: select its session in the portal, and use the button **Restart this system session**.
2. **The Sandbox Manager has ended.** Restart it in the same way.
3. **The Sandbox Manager never started.** Either no model is set up for system agents, or your Workers start with `disableManagementAgents`. The Worker log names the reason.

After the first setup, look for the Sandbox Manager in the list of system sessions. While there is no clean-up, idle sandboxes continue to run, and the cost grows. The arguments and results of old sandbox commands also stay in the database until the next clean-up.

### Where to look

- **The Sandbox Manager** reports how many clean-up tasks are open and how old they are. An error state means that its last turn failed, for example because the model was not available. The Cleanup run continues meanwhile.
- **The Worker log** has a line that begins with `[ToolsSandboxCleanup]` when a clean-up task is open for more than five minutes. Set an alert on this text, because the sandbox or disk behind it may still cost money.
- **Your platform** shows what runs. Count the containers and disks there, and compare the numbers with what you expect.
- **Manage session** in the portal shows the sandbox of one session, and you can restart it there.

PilotSwarm has no page that lists the sandboxes of all people. **Settings → Sandboxes** shows only your own, also when you are an administrator. For the whole picture, use your platform and the labels that your provider gives to its containers. Your developer can also add an administration page.

## Limits and cost

**PilotSwarm does not limit the number of sandboxes.** Each Dedicated session gets its own, and so does each of its sub-agents. One person can therefore start many sandboxes in a short time. Set a limit per person in your provider, and a quota for processors, memory and disks on your platform. When a limit is reached, the provider should answer `SANDBOX_BUSY`, and the person then sees a clear refusal.

A sandbox can cost money in three ways:

| What | When it costs | How it ends |
|---|---|---|
| Running sandbox | From its start until its stop, also when nobody uses it | Idle time, end of a Dedicated session, or a manual stop |
| Disk of the sandbox, if the profile has one | Also while the sandbox is stopped | Dedicated session ends, or the Shared sandbox is deleted |
| Machine that stays empty | As long as your platform keeps it | Automatic scaling on your platform |

Two things keep a sandbox awake longer than you may expect. A command that still runs in the background holds the stop back, which protects long builds. A canvas page that regularly asks the sandbox for data also resets the idle time.

A person can delete a session and forget a Shared sandbox. This sandbox stops after its idle time, but its disk stays until the owner deletes the sandbox or you retire it.

### What stays stored

PilotSwarm writes every command and its result to its database. They can contain source code, file contents and secrets that somebody typed. They are in two places:

| Place | How long |
|---|---|
| The records of the sandbox commands | The Cleanup run removes the arguments and the result one day after the result is in the saved conversation. A small record without them stays until the session is deleted. Then it goes as soon as its command has ended |
| The events of the session, which the portal shows | As before, also after the session is deleted |

A record keeps its content longer while somebody needs it. For example, a message waits a week for its folder. The next model must then still learn what already ran. If a session is never used again, the records of its last failed turn keep their content as long as the session.

A record without its content has about 0.8 KB. With 300 commands a day, one person makes about 90 MB in a year, if no session is deleted. The records of Git status and other reads of the Workspace tab go 7 days after their content. An open tab makes about 3,000 of them in a day.

To keep the content for another time, set `PILOTSWARM_TOOLS_SANDBOX_CALL_RETENTION_HOURS` on the Workers. The smallest value is 2.

During an update, an older Worker or portal can meet a record without its content, when a request comes again after more than a day. It runs nothing a second time, but its error message is empty. So you need no special order for the update.

Plan the size of the database for this, limit who can read it, and tell your people.

## Stop, retire and take away

These three actions sound similar but have different results. A **stop** is temporary. **Retire** and **delete** are final.

### Stop one sandbox

How do you stop a sandbox that costs too much, if it belongs to somebody else? You need its ID and its version.

**Example.** Your platform shows a busy container. If your provider labels its containers with the sandbox ID, you already have the ID, for example `sbx-42`. If you only know the session, ask for it as an administrator:

```bash
pilotswarm sessions get <session ID> --json
```

The answer has a part `toolsSandbox`, and `sandboxId` in it is the ID. Now send the stop with version 1:

```bash
pilotswarm sandboxes stop --sandboxId sbx-42 --version 1
```

One of two things happens:

```text
The version is 1       The sandbox stops at once.
The version is not 1   Nothing stops. The message is:
                       Expected sandbox version 1, current version is 7.
                       Send the command again with --version 7.
```

A wrong version changes nothing. It only protects you from acting on a sandbox that has just changed. But check the ID first, because the first command can already work.

A stop ends everything that runs in the sandbox, for all of its sessions. The folders stay, and so does the disk, if there is one. The next command starts the sandbox again. If you want to end a Dedicated sandbox for good, end or delete its session.

If you only want a fresh start, you need no ID. Open **Manage session** and restart the sandbox there. With `AUTHZ_ADMIN_SCOPE=cluster`, you can do none of this for other people.

### Retire a Shared sandbox

Retire a Shared sandbox if its owner has left or does not react. You find the ID and the version as in the section above. The first command only shows the sessions that will lose the sandbox, and changes nothing:

```bash
pilotswarm sandboxes retire --sandboxId <id> --version <n> --dryRun
pilotswarm sandboxes retire --sandboxId <id> --version <n> --reason "Owner has left"
```

The sessions stay readable, but they accept no new messages. The folders stay. The sandbox's own disk does not: the provider deletes it, so save anything that is only there.

### Take a provider away

The Cleanup run can only clean up through the provider. If you remove the provider first, its sandboxes and disks stay on your platform, and you pay for them. Therefore, remove it last:

1. Set **Tool sandboxes** to **Off** in the cluster settings, and do not allow personal settings.
2. Set all profiles of the provider to `available: false`.
3. Find the sandboxes that are left. Your platform shows them, with the labels of your provider.
4. Ask their owners to save their work, to end their sessions, and to delete their Shared sandboxes. Retire the ones that nobody deletes.
5. Wait until the Sandbox Manager reports no open clean-up tasks. Check on your platform that no sandbox and no disk is left.
6. Remove the provider from all Workers and from the portal, and restart them.

The folder `.sandbox/<provider>` stays in the home of each person, with the results of their sandboxes. No session loads anything from it any more. People can move what they need, and delete the rest.

## Upgrade

This section is for a deployment that runs release 0.8.28 or an older one, and moves to the first release with tool sandboxes. Later upgrades need a full stop too if the [changelog](../../CHANGELOG.md) asks for it.

**Can you replace the Workers one after the other? No, also if you never use a sandbox.** This example shows why:

```text
10:00  You replace Worker 1. Worker 2 still has the old release.
10:03  Worker 1 runs Ana's session, and the session moves to the new version.
10:04  Ana writes again. Worker 2 takes the message.
       It does not know the new version and cannot run the session.
10:09  After ten attempts, the session can be marked as failed, for good.
```

So the rule is: stop every old process before the first new one starts. PilotSwarm cannot keep an old Worker away from a session that has moved.

### Prepare the upgrade

Do these three jobs while the old release still runs. In the commands, `<schema>` is the database schema of your sessions, `copilot_sessions` if you did not change it.

**1. Make room on the disk of the database.** The upgrade writes every row of the `sessions` table again. In our test with 500,000 sessions, this table grew from 166 MB to 316 MB, and a new table needed 155 MB. Look at the size of your table, and keep at least twice this size free:

```sql
SELECT pg_size_pretty(pg_total_relation_size('<schema>.sessions'));
```

**2. Give the first Worker enough time.** It changes the database before it is ready. If your platform restarts a Worker that is not ready in time, set this limit to 30 minutes for the upgrade. In our test, 100,000 sessions took 5 seconds and 500,000 sessions took 1 minute. Your rows can be larger and your disk slower. If the Worker is stopped too early, nothing is lost: the next start goes on with the work.

**3. Rename your own tools if their names are now reserved.** An agent package with such a tool no longer loads. Search the source code of your packages:

```bash
grep -rnE 'tools_sandbox|(read|write)_artifact|list_artifacts|list_admin_contributions|invoke_admin_operation|workflow_script' <folder of your packages>
```

If one of your tools has such a name, rename it and publish the package again. If the command finds nothing, you have nothing to do.

### Do the upgrade

```mermaid
flowchart LR
    a["Stop all<br/>processes"] --> b["Back up<br/>the database"] --> c["Install the<br/>new release"] --> d["Start one<br/>Worker"] --> e["Wait until the<br/>database is ready"] --> f["Start<br/>the rest"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef warn fill:#fee2e2,stroke:#dc2626,color:#1e293b
    class b,c,d,e,f ps
    class a warn
```

1. **Stop all processes:** every Worker, the portal, every management server and every MCP server. Check that none is left.
2. **Back up the database.** Do it after the stop. A backup from before the stop misses everything that happened in between.
3. **Install the new release everywhere.**
4. **Start one Worker.** It changes the database.
5. **Check that the database is ready.** Ask for the newest change:

   ```sql
   SELECT version, name, applied_at
     FROM <schema>.schema_migrations ORDER BY version DESC LIMIT 1;
   ```

   For 0.8.29, the first release with tool sandboxes, the answer is `0125`. For the release after it, the answer is `0128`. If the work seems to hang, look for an old open transaction in the database. Some steps wait until it ends.
6. **Clean up the tables.** The database can then use the extra space again:

   ```sql
   VACUUM (ANALYZE) <schema>.sessions, <schema>.session_sandbox_bindings;
   ```

7. **Start the other processes.** Sessions and Workflows that were in the middle of their work continue.

The upgrade is now done. It has not turned sandboxes on. If you want to offer them, go on with [Before you start](#before-you-start).

### Go back to the older release

Can you go back if the new release makes trouble? Yes, but some sessions will not survive it. If you can, repair the problem with a newer release instead.

**What goes wrong.** Soon after the upgrade, sessions and Workflows move to the new version, even if they never used a sandbox. The older release cannot run them any more. This is what happens after you go back:

```text
10:00  You start the older release.
       New sessions work. Sessions that have not moved continue.
10:02  Ana writes to a session that has moved. She gets no answer.
       The old Worker tries to run the session, and tries again.
10:07  After ten attempts, the session is marked as failed.
       This is final. The new release cannot repair it.
```

The five minutes begin for each session on its own, when something wakes it. A message, a timer or a webhook can do this. A Workflow that has moved wakes itself within seconds, so it fails at about 10:05. A session that nothing wakes stays as it is, and continues when you return to the new release.

**What to do.** Make the list first, because you need it before you delete anything:

1. **List what will not survive,** with the owners. In the first release with tool sandboxes, the new versions are `1.0.90` for sessions and `1.5.0` for Workflows. `<duroxide_schema>` is the second schema of PilotSwarm, `ps_duroxide` if you did not change it:

   ```sql
   SELECT s.session_id, s.title, u.display_name AS owner, u.email,
          b.kind AS sandbox, i.orchestration_version AS version
     FROM <duroxide_schema>.instances i
     JOIN <duroxide_schema>.executions e
       ON e.instance_id = i.instance_id
      AND e.execution_id = i.current_execution_id
     JOIN <schema>.sessions s
       ON i.instance_id = 'session-' || s.session_id
     LEFT JOIN <schema>.session_sandbox_bindings b
       ON b.session_id = s.session_id AND b.lifetime_id = s.lifetime_id
     LEFT JOIN <schema>.session_owners o
       ON o.session_id = COALESCE(s.root_session_id, s.session_id)
     LEFT JOIN <schema>.users u ON u.user_id = o.user_id
    WHERE e.status = 'Running'
      AND i.orchestration_version IN ('1.0.90', '1.5.0')
    ORDER BY owner, title;
   ```

   In the column `sandbox`, the word `null` means that the session runs on the Worker. System agents and the Cleanup run are in the list too, without an owner.
2. **Tell the owners.** They should save what they need, and let their Workflows end or cancel them.
3. **Remove the sandboxes,** because the older release has no clean-up. Set all profiles to `available: false`. Delete the sessions with `dedicated` or `shared` in the list, and stop every Shared sandbox. Wait until your platform shows that none runs.
4. **Close the webhook addresses** of the sessions in the list. Otherwise, the older release accepts events that nobody reads. In **Settings → Webhooks → Signal endpoints**, enter the session ID, select **Load**, and then **Revoke**. This is final, so the sender needs a new address later.
5. **Stop all processes, and start the older release.** Leave the database as it is.

Do not stop the Cleanup run yourself. It would then stay stopped after your return to the new release.

**Or restore the backup?** The database is then as it was before the upgrade, and the older release can run all of its sessions. But you lose everything since the backup: new sessions, new messages and changed settings. The files in the folders do not go back, and neither does a push or a deployment. A Workflow can do steps again that it has already done. So restore the backup only soon after the upgrade. Remove all sandboxes first, because the old database does not know them.

## Problems

Most messages go to the person who works in the session. This table shows the ones that need you.

| Message | What it means | What to do |
|---|---|---|
| `PROFILE_UNAVAILABLE` | The profile is off, was removed, has other walls, or changed without a new `revision` | Read the text of the message, then correct the profile |
| `PROVIDER_UNAVAILABLE` | A Worker cannot reach the provider, or does not have it | Check your platform. Compare the providers of all Workers |
| `WORKSPACE_UNSUPPORTED` | The folder service does not support sandboxes, or a host is not Linux | Correct the workspace provider or the host |
| `WORKSPACE_UNAVAILABLE` | A folder cannot be reached now | Check the storage and the folder service |
| `CATALOG_MISMATCH` | The tools in the image differ from what the provider declares | Release the image and the provider together |
| `SANDBOX_BUSY` | A limit is reached, or a stop is still in progress | Wait. If it happens often, raise the limit |
| `RELEASE_UNCONFIRMED` | The provider cannot prove that a sandbox has ended | Look for the container on your platform. PilotSwarm tries again |
| `INCOMPATIBLE_WORKER` | An old Worker still runs | Stop it, and finish the upgrade |

**Sandboxes do not stop.** Look at the Sandbox Manager first. [Three cases](#sandbox-manager-and-the-cleanup-run) end the clean-up, and that section says what to do. If it reports Workers without a provider, some Workers were started with other settings than the rest.

**People do not see the flag.** The portal has no provider. Check that you start it with your own file and not with the standard command.

## Limits of version 1

- **You see only your own sandboxes.** Use your platform to see those of all people.
- **You cannot force people into a sandbox.** Everybody whose flag is on can still choose the Worker.
- **A lost sandbox can look alive.** If a machine disappears while nothing runs on it, the portal shows `running` until the next command or the idle time.
- **The stop at the idle time is not exact.** It usually comes some seconds later. With a long queue, it can take minutes.
- **Kept work needs you.** If a deleted Shared sandbox had unsaved work, its folder stays, and people cannot remove it themselves. In the [example folder service](../../packages/sdk/examples/repo-workspaces/README.md), `POST /v1/sandboxes/preserved` lists the folders of one `owner`. To delete one for good, add `/discard`, and send `owner`, `sandboxId` and `confirmDiscard: true`.
- **A disk is not a backup.** PilotSwarm cannot show or copy the disk of a sandbox. Ask people to push their work.
