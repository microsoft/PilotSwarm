# How to build a sandbox provider

A **sandbox provider** is the part of PilotSwarm that knows your platform. PilotSwarm decides when a session needs a sandbox, and your provider starts it, runs commands in it and removes it. You write one if agents should run their commands on a platform that PilotSwarm does not know yet, such as your own cluster.

This guide follows your work from the first lines of code to a provider that you can offer to other people. The [provider reference](./provider-reference.md) has the complete rules and all types. If you want to know why PilotSwarm separates the conversation from the commands, read [Brain and hands](./brain-and-hands.md) first.

## What you build

You build two things. The first is the provider itself, a JavaScript object with a few methods. The second is a small **tool program** that runs inside each sandbox, starts the commands and keeps their results. PilotSwarm never talks to the tool program, so you decide how your provider reaches it, for example over HTTPS.

```mermaid
flowchart LR
    subgraph workers["Worker or portal"]
        ps["PilotSwarm"] -->|"calls"| prov["Your provider"]
    end
    subgraph box["Sandbox"]
        tool["Your tool program"] --> cmd["Shell, builds, tests"]
    end
    prov -->|"creates, deletes"| plat["Your platform"]
    prov -->|"commands, results"| tool
    prov -->|"reads & writes"| db[("Private storage<br/>in PilotSwarm database")]
    cmd -->|"reads and writes"| files[("Folders of the session")]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class ps ps
    class prov,plat,tool,cmd host
    class db,files data
```

The provider runs inside every Worker and inside the portal. These are separate processes, often on separate machines, and any of them can receive the next call for the same sandbox. This explains most of the rules on this page:

- **Never keep the only copy of something in memory.** The next call can arrive in another process, and a Worker can restart at any moment. PilotSwarm gives you a private storage for your records.
- **Never run a timer or a loop.** Every Worker would run its own copy. PilotSwarm calls you when there is something to do.
- **Never run a command in the Worker.** The Worker serves other people too, and it holds secrets that no command should see.
- **Never say that something has ended unless you know it.** PilotSwarm acts on your word and lets other work start in the same folders.

### Three names

PilotSwarm uses three IDs, because a sandbox lives longer than the machine that it runs on.

- **The sandbox** (`sandboxId`) is what a person sees. It can stop and start again many times.
- **The allocation** (`allocationId`) is one start of compute for this sandbox, for example one pod. Every new start gets a new ID.
- **The start** (`startId`) is one start of your tool program. You create this ID, and you change it when the tool program restarts.

A sandbox is either **Dedicated**, which means that it belongs to one session, or **Shared**, which means that several sessions of one owner use it. Begin with Dedicated sandboxes, because they need less code.

## What is in a request

What does PilotSwarm tell you when it needs a sandbox? It calls your method `acquire` with one object. Suppose that Ana's session `s-1` wants to run its first command. Then you get this:

```js
{
  binding: {                              // WHICH SANDBOX
    sandboxId: "box-5", allocationId: "al-7",
    providerId: "first-provider", profileId: "local-shell", profileRevision: "1",
    ownerId: "entra:ana", lifetime: "dedicated",
  },
  member: {                               // WHO ASKS
    sessionId: "s-1", lifetimeId: "life-1", role: "agent", leaseEpoch: 4,
  },
  workspace: {                            // WHICH FOLDERS
    workspaceRef: "ws-1", revision: "r-12",
    folders: [{ name: "repo", sourceRef: "src-demo", readOnly: false, required: true, checkoutRef: null }],
    workingDirectory: { folder: "repo", relativePath: "" },
  },
  catalog: {                              // WHICH TOOLS THE MODEL KNOWS
    ref: "local-shell:1:agent", digest: "9b1f...",
    tools: [{ name: "bash", inputSchema: { /* the fields of the tool */ } }],
  },
  intent: "invoke",                       // MAY YOU START COMPUTE?
  signal,                                 // aborted when nobody waits any more
}
```

- **`binding`** names the sandbox and this start of it. It also names the profile and its revision, so it tells you which image to start.
- **`member`** names the one who asks. The role is `agent` for the agent and `control` for the portal. A session that was deleted and restored gets a new `lifetimeId`, so it counts as somebody else.
- **`leaseEpoch`** says which Worker is the newest one. Suppose that Worker A had this session with the number 4. When Worker B takes over, it comes with 5. From then on, you refuse everything with 4.
- **`workspace`** lists the folders. [Mount the folders](#mount-the-folders) explains it.
- **`catalog`** has the tools as PilotSwarm showed them to the model. You compare them with your own, because the model would otherwise send wrong input.
- **`intent`** is `invoke` if a command shall run. It is `reconcile` if PilotSwarm only asks about an old command. Then you must not start anything.

You answer with an object that has four methods. `invoke` runs a command, and `lookup` finds its result again. `cancel` ends it, and `readOutput` reads the rest of a long output. Every command has an ID, for example `call-8`.

## The smallest provider that works

The following provider runs each command as a process on the Worker's own machine. It isolates nothing, so use it only to learn, on a Linux computer of your own and with a single Worker. It has all the required methods, and it already follows the rules for commands.

```js
// first-provider.mjs: for learning, on your own machine. It isolates nothing.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  ToolsSandboxProviderError, assertCallRefMatchesHandle, validateManagedCallEnvelope,
} from "pilotswarm-sdk";

const profile = {
  profileId: "local-shell",
  revision: "1",
  label: "Local shell (learning)",
  accessSummary: "Runs on the machine of the Worker, without isolation.",
  modes: ["dedicated"],
  available: true,
  programs: ["bash"],
  supportsBackground: false,
};

const shell = {
  name: "bash",
  description: "Run one shell command and wait for its output.",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  executionClass: "write",
};

const refuse = (code, retryable, message) => new ToolsSandboxProviderError({ code, retryable, message });

function groupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

export class FirstProvider {
  id = "first-provider";
  #allocations = new Map();   // allocationId -> { startId, revision, cwd, closed, epochs, calls }

  constructor({ folderPath }) { this.folderPath = folderPath; }   // your own map from sourceRef to a directory

  async listProfiles() { return [profile]; }

  async getExecutorCapabilities() {
    return {
      tools: [shell.name],
      builtInTools: [shell],
      builtInToolsDigest: createHash("sha256").update(JSON.stringify(shell)).digest("hex"),
    };
  }

  async acquire({ binding, member, workspace, catalog, intent = "invoke" }) {
    let allocation = this.#allocations.get(binding.allocationId);
    if (allocation?.closed || (!allocation && intent === "reconcile")) {
      throw refuse("ALLOCATION_LOST", false, "This compute has ended.");
    }
    if (!allocation) {
      const working = workspace?.folders.find((f) => f.name === workspace.workingDirectory?.folder);
      if (!working) throw refuse("WORKSPACE_UNAVAILABLE", true, "This session has no working folder.");
      allocation = {
        startId: randomUUID(), revision: workspace.revision,
        cwd: path.join(this.folderPath(working.sourceRef), workspace.workingDirectory.relativePath),
        closed: false, epochs: new Map(), calls: new Map(),
      };
      this.#allocations.set(binding.allocationId, allocation);
    }
    if (intent === "invoke" && workspace?.revision !== allocation.revision) {
      throw refuse("WORKSPACE_UNAVAILABLE", true, "The folders of this session changed.");
    }
    if (intent === "invoke" && catalog.tools?.some((tool) => tool.name !== shell.name)) {
      throw refuse("CATALOG_MISMATCH", false, `This profile only has the tool "${shell.name}".`);
    }

    const { startId, epochs, calls } = allocation;
    const channel = `${member.sessionId}/${member.lifetimeId}/${member.role}`;
    const checkEpoch = () => {
      if (member.leaseEpoch < (epochs.get(channel) ?? 0)) {
        throw refuse("STALE_EPOCH", false, "A newer Worker has this session.");
      }
    };
    checkEpoch();
    epochs.set(channel, member.leaseEpoch);

    const find = (ref, mode) => {
      checkEpoch();
      assertCallRefMatchesHandle(ref, binding, member, { startId }, { mode });
      return calls.get(`${channel}/${ref.callId}`);
    };

    const sandbox = {
      invoke: async (call, signal) => {
        validateManagedCallEnvelope(call);
        let record = find(call.ref, "invoke");
        if (record && record.inputHash !== call.ref.inputHash) {
          throw refuse("CALL_CONFLICT", false, "This call ID belongs to another call.");
        }
        if (!record) {
          if (allocation.closed) throw refuse("ALLOCATION_LOST", false, "This compute has ended.");
          if (call.name !== shell.name) throw refuse("CATALOG_MISMATCH", false, `No tool "${call.name}" here.`);
          record = startCommand(call, allocation.cwd);
          calls.set(`${channel}/${call.callId}`, record);
        }
        return untilAborted(record.done, signal);        // the wait can end, the command goes on
      },
      lookup: async (ref) => {
        const record = find(ref, "lookup");
        if (!record) {
          calls.set(`${channel}/${ref.callId}`, { inputHash: null });      // from now on it can never run
          return { status: "notStarted" };
        }
        if (record.inputHash === null) return { status: "notStarted" };
        return record.outcome ? { status: "completed", outcome: asOfNow(record) } : { status: "running" };
      },
      cancel: async (ref) => {
        const record = find(ref, "cancel");
        if (record?.pid) await endCommand(record);
      },
      readOutput: async () => { throw refuse("OUTPUT_EXPIRED", false, "Long output is not kept."); },
    };
    return {
      kind: "managed", sandbox, startId,
      workspaceRevision: allocation.revision,
      catalogDigest: intent === "invoke" ? catalog.digest : null,
    };
  }

  async releaseSession() {}      // only for Shared sandboxes

  async stop({ binding }) {
    const allocation = this.#allocations.get(binding.allocationId) ?? { calls: new Map() };
    allocation.closed = true;                                       // first: nothing new starts
    this.#allocations.set(binding.allocationId, allocation);        // also when we never saw it
    for (const record of allocation.calls.values()) if (record.pid) await endCommand(record);
  }

  async release() {}             // this sandbox keeps nothing of its own
}

function startCommand(call, cwd) {
  const child = spawn("bash", ["-c", call.arguments.command], {
    cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],         // detached: a process group of its own
    env: { PATH: process.env.PATH, HOME: cwd },                     // never the environment of the Worker
  });
  const record = { inputHash: call.ref.inputHash, pid: child.pid, outcome: null };
  let text = "";
  const add = (chunk) => { text = (text + chunk).slice(-30_000); };
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  record.done = new Promise((resolve) => {
    const finish = (exitCode) => {
      record.outcome = {
        callId: call.callId, ref: call.ref, exitCode,
        result: { textResultForLlm: text, resultType: exitCode === 0 ? "success" : "failure" },
      };
      resolve(asOfNow(record));
    };
    child.on("error", (error) => { text += error.message; finish(127); });
    child.on("close", (code) => finish(code ?? 137));
  });
  return record;
}

// A command can have a result while a process of it still runs. Say what is true now.
function asOfNow(record) {
  return { ...record.outcome, jobTreeState: record.pid && groupAlive(record.pid) ? "running" : "exited" };
}

async function endCommand(record) {
  if (groupAlive(record.pid)) process.kill(-record.pid, "SIGKILL");
  for (let i = 0; i < 50 && groupAlive(record.pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (groupAlive(record.pid)) throw refuse("RELEASE_UNCONFIRMED", true, "A process of this command still runs.");
}

function untilAborted(promise, signal) {
  const stopWaiting = () => refuse("PROVIDER_UNAVAILABLE", true, "The wait was aborted.");
  if (signal.aborted) return Promise.reject(stopWaiting());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(stopWaiting());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
```

This provider forgets everything when its process ends, although a command may still run. It also knows only the sandboxes of its own process. The rest of this guide removes both weak points, with a tool program in the sandbox and records in the private storage.

### Register it

Every Worker and the portal must register the same provider with the same settings, because each of them can receive a call. Create the provider in one shared file:

```js
// sandboxes.mjs: used by the Worker and by the portal
import { FirstProvider } from "./first-provider.mjs";

const folders = { "src-demo": "/home/me/demo" };      // sourceRef -> directory
export const provider = new FirstProvider({
  folderPath: (sourceRef) => {
    if (!folders[sourceRef]) throw new Error("Unknown folder.");
    return folders[sourceRef];
  },
});

// The Worker loads this file through PILOTSWARM_EXTENSION_MODULES.
export function register(worker) {
  worker.registerToolsSandboxProvider(provider);
}
```

```js
// portal.mjs: start this file in place of the standard portal command
import { startServer } from "pilotswarm/web";
import { provider } from "./sandboxes.mjs";
import { workspaceProvider } from "./folders.mjs";      // your workspace provider

await startServer({ hostExtensions: { toolsSandboxProviders: [provider] }, workspaceProvider });
```

You also need a [workspace provider](../developer/building/workspace-providers.md) that can describe its folders for a sandbox. The Worker registers it in the same way. After that, people still see no change until the feature flag is on. The [operator guide](./operator-guide.md) explains the flag and the other settings.

## The calls that you receive

PilotSwarm calls your provider at fixed moments in the life of a sandbox. The next sections explain these calls one by one.

| Call | When it comes | Your task |
|---|---|---|
| `init` | A process starts | Keep the private storage |
| `listProfiles` | Somebody chooses a sandbox | Say what you offer |
| `getExecutorCapabilities` | A session opens | Say which tools the sandbox has |
| `acquire` | A command needs the sandbox | Start it, or connect to it |
| `releaseSession` | A session leaves a Shared sandbox | End its commands only |
| `stop` | The sandbox is idle, or must restart | End the compute, keep its disk |
| `release` | Nobody can use the sandbox again | Delete everything that is left |
| `sweep` | About once a minute | Look for lost compute |

Commands do not appear in this table, because they go through the object that `acquire` returns.

## Offer profiles

People do not choose a provider. They choose a **profile**, which describes one kind of sandbox: its image, its size and what it can reach. Write its texts for a person who has to choose, and not about your technology.

```js
{
  profileId: "linux",
  revision: "2026-12-01",
  label: "Linux",
  accessSummary: "Own container. Reaches the package sites only.",
  whenToChoose: "For builds, tests and work in a repository.",
  whatToExpect: [
    "The first command takes about 5 seconds. Later ones start at once.",
    "Your folders stay. Everything else is gone after a stop.",
  ],
  modes: ["dedicated"],
  available: true,
  programs: ["git", "node", "python3"],
  supportsBackground: true,
  idleTimeoutSeconds: 1800,
  agentInstructions: "You can install npm and Python packages. Other sites are closed.",
}
```

### What you may change in a profile

Suppose that people use this profile, and some of their sandboxes are stopped. Now you edit it. What happens to these sandboxes? It depends on the field:

| You change | What to do | What happens |
|---|---|---|
| `label`, `whenToChoose`, `whatToExpect` | Nothing more | People see the new text at once |
| `idleTimeoutSeconds` | Nothing more | It also counts for running sandboxes, after about half a minute |
| The image, the tools, `programs`, `supportsBackground`, `agentInstructions` | Give it a new `revision` | A running sandbox stays as it is. The next start takes the new version |
| `accessSummary`, the operating system, or a mode that you remove | Offer a new profile | Stopped sandboxes of the old profile would not start any more |

The last row has a reason. A person chose this sandbox because of what separates it from the rest. PilotSwarm therefore refuses to start it with other walls.

If you change a built-in tool such as `bash` and forget the new revision, PilotSwarm notices it by the hash of these tools. It then refuses to use the saved sandboxes, because it cannot know which tools are right. The hash does not cover your own tools, so there you must think of the revision yourself.

**Where is the operating system?** It is not in the profile. You return it as `sandboxOs: "windows"` together with the tools, as the next section shows. Without this field, it is Linux.

**Can you keep a profile only for its old sandboxes?** No, PilotSwarm has no such setting today. With `available: false`, nobody can choose the profile, but its stopped sandboxes do not start any more either. Only running ones go on. So leave the old profile available, and say it in its texts, for example with the label "Linux (old, only for existing sandboxes)".

**Set an idle time.** There is no default. Without one, a sandbox runs until somebody stops it, and you pay for it.

PilotSwarm asks for the profiles often, so answer from stored data and never start compute for it.

### Tools of its own

Which tools does the model see in a sandbox session? Only those that your image has, because your tool program must run them. PilotSwarm asks you for the list when a session opens. It can remove a tool that the session may not use, but it never adds one. If you return no definitions, the agent has no shell.

The question comes in one of two forms. Suppose that you offered the revision `2026-12-01` with the tool `bash`. Then you published `2026-12-20`, which also has the tool `edit`:

```text
The pod al-7 runs since yesterday, with the old image:
  { profileId: "linux", profileRevision: "2026-12-01", allocationId: "al-7" }
  -> answer for this pod: bash

A sandbox is stopped, or new:
  { profileId: "linux", profileRevision: "2026-12-20" }              no allocationId
  -> answer for this revision: bash and edit
```

The rule is: with an `allocationId`, answer for the pod that runs. Otherwise, answer for the revision in the request. So write the answer into the record of each pod when you start it. Your new code then does not need to know the tools of old images:

```js
async getExecutorCapabilities({ profileId, profileRevision, allocationId }) {
  const pod = allocationId ? await this.storage.get(`pod/${allocationId}`) : null;
  if (pod) return pod.value.capabilities;                 // what its image had when it started
  const offer = offers.get(`${profileId}@${profileRevision}`);
  if (!offer) {
    throw new ToolsSandboxProviderError({
      code: "PROFILE_UNAVAILABLE", retryable: false, message: `There is no profile "${profileId}" of this version.`,
    });
  }
  return offer.capabilities;
}
```

One such answer looks like this. Your image can also bring tools that no Worker has, such as a lookup in your ticket system:

```js
{
  sandboxOs: "linux",
  tools: ["bash", "edit"],
  builtInTools: [bash, edit],             // their definitions: name, description, inputSchema
  builtInToolsDigest,                     // a hash of these definitions
  agentTools: [{
    name: "ticket_lookup",
    description: "Read one ticket.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    executionClass: "read",
  }],
  mcpServers: ["wiki"],                   // MCP servers that a session in this sandbox can use
  mcpTools: { wiki: [wikiSearch] },       // the tools of each one, in the same form as above
}
```

An agent gets a tool from `agentTools`, or an MCP server, only if its own definition lists it. Mark a tool as `read` only if it never changes a file. The reference explains [how to build the hash](./provider-reference.md#1a-getexecutorcapabilitiesrequest--provider-owned-built-in-tool-discovery), and also that some models edit files with other tools. It has the [limits for definitions and MCP servers](./provider-reference.md#1b-image-defined-agent-tools-and-mcp-servers) too.

**MCP servers belong to the sandbox too.** PilotSwarm never starts an MCP server of the Worker for a session in a sandbox, because it would run with the rights of the Worker. So your image must bring the server, or reach it over the network. Suppose that an agent lists the MCP server `wiki`:

```text
1. Your provider answers with mcpServers ["wiki"] and the tools of this server.
2. PilotSwarm shows these tools to the model.
3. The model calls wiki_search. PilotSwarm passes the call to your provider,
   in the same way as a shell command.
4. Your tool program gives the call to the MCP server and returns its answer.
   The server can run in the sandbox. It can also run elsewhere, if the network
   rules let the sandbox reach it.
```

If your answer has no `wiki`, the agent is told that this server is missing.

**Compare the tools again before a command runs.** Each `acquire` for a command brings the list that the model knows, in `catalog.tools`. If it names a tool that your image does not have, or other input fields, throw `CATALOG_MISMATCH` and name the tool.

## Write the tool program

The provider runs in the Worker, and the commands run in the sandbox. So who starts them there, and who still knows the result when the Worker is gone? That is the work of the tool program. It is a small server that you write, put into your image, and start as the first program of the sandbox.

PilotSwarm never talks to it, so its requests can look as you like. Here is one outline with real values. Ana's agent runs its tests as `call-8`, and in the middle, her session moves from Worker A to Worker B:

```text
1. Worker A connects
   POST /connect  { session: "s-1", lifetime: "life-1", role: "agent", epoch: 4 }
   200            { startId: "start-9f", folders: ["/ws/a/shop"] }

2. Worker A runs the command. The answer comes when the command ends.
   POST /invoke   { session: "s-1", lifetime: "life-1", role: "agent", epoch: 4, startId: "start-9f",
                    callId: "call-8", inputHash: "5e1c...", name: "bash", arguments: { command: "npm test" } }

3. Worker A is gone. Worker B connects with epoch 5 and asks for the result.
   POST /lookup   { session: "s-1", lifetime: "life-1", role: "agent", epoch: 5, startId: "start-9f",
                    callId: "call-8" }
   200            { status: "completed", exitCode: 0, text: "42 tests passed", jobTreeState: "exited" }

   A late request of Worker A, still with epoch 4:
   409            { code: "STALE_EPOCH" }
```

Your provider turns these answers into the answers for PilotSwarm, and a code such as `STALE_EPOCH` into an error with this code.

**What it notes.** The tool program keeps one note for each call. A note in memory is enough:

```text
key    s-1 / life-1 / agent / call-8
value  { inputHash: "5e1c...", state: "running" }            the command was started
       { inputHash: "5e1c...", state: "completed", result }  it has a result
       { state: "blocked" }                                  it never ran, and must never run
```

**What it does with a command.** The order of these lines matters. It writes the note before it starts the process, so a second request can never start the command again:

```text
invoke:  a higher epoch came before for this session and role?   refuse, STALE_EPOCH
         the startId is not mine?                                refuse, START_CHANGED
         there is a note with another inputHash, or "blocked"?   refuse, CALL_CONFLICT
         there is a note with this inputHash?                    start nothing, wait for its result
         too many commands run already?                          refuse, SANDBOX_BUSY
         otherwise                                               write the note "running", then start it

lookup:  a higher epoch came before?                             refuse, STALE_EPOCH
         the startId of the call is not mine?                    unknown
         there is no note?                                       write "blocked", answer notStarted
         otherwise                                               answer what the note says

cancel:  end all processes of this call, and answer when they are gone
```

If the tool program itself restarts, its notes are gone. That is why it makes a new `startId` at each start. For a call with an old one, it answers "unknown", and never "not started".

### Both sides prove who they are

Between your provider and the tool program lies a network. Two things can go wrong there. Suppose that Ana's pod is gone, and Ben's new pod gets its address. A Worker that still knows the old address would send Ana's command to Ben. A command in a sandbox can also connect to the tool program beside it and try to give orders. Two proofs stop this:

1. **The pod shows a certificate of its own.** Your provider makes a key and a certificate for each allocation. The pod gets both in its secret. The certificate is public, so it also goes into the record of this pod. Your provider accepts only this certificate.
2. **Your provider shows a client certificate.** The certificate authority of your deployment signs it, and each Worker can have its own. The private key never enters a pod. The pod gets only the public certificate of this authority, and refuses every caller without a certificate that it signed.

This is the code for both, with the modules `node:tls` and `node:crypto`:

```js
// in your provider: connect to the pod of this record
const expected = new X509Certificate(record.certificate).fingerprint256;
const socket = tls.connect({
  host: record.address, port: 8443, minVersion: "TLSv1.3",
  ca: [record.certificate],
  checkServerIdentity: (_name, shown) =>                             // only this pod, whatever its address is
    shown.fingerprint256 === expected ? undefined : new Error("This is another pod"),
  cert: clientCertificate, key: clientKey,                           // from files that no pod gets
});

// in the tool program: accept only your provider
const server = tls.createServer({
  minVersion: "TLSv1.3", cert: podCertificate, key: podKey,          // from the secret of this pod
  ca: [clientAuthority], requestCert: true, rejectUnauthorized: true,
}, serve);
```

The key and the certificate of a pod can come from `openssl`:

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj "/CN=pod-al-7" -keyout pod.key -out pod.crt
```

The client certificate says only that the caller belongs to your deployment. The tool program must still check the session, the role and the epoch of each request.

**Write the certificate into the record before you create the pod.** The private key never goes there. A second Worker that goes on with this start uses the certificate in the record. It never takes another one only because something answers at the address. If the secret is there, it goes on. If the key is lost for good, nobody can finish this start. Then delete the pod, wait until it is gone, close the record, and throw `ALLOCATION_LOST`. The next command starts a new allocation.

**What the proofs do not show.** They say who is connected, and not that an answer is true. Commands usually run as the same user as the tool program. A hostile one can end the tool program, take its place and invent answers. [The overview](./architecture.md#who-can-talk-to-whom) says what follows from this.

**Can a token replace the client certificate?** This is simpler: your provider puts a new random token into the secret of each pod, and the pod compares it. But a command in the sandbox can usually read the token, and then give orders to its own tool program. It reaches no other pod, because each pod has its own token. Every Worker must be able to read the token from the secret, and the [AKS page](./aks-examples.md#the-pod-and-its-secret) does not give this right. Never put the token into the private storage.

### Let the Copilot CLI run the tools

You can write the usual tools yourself, as the small provider above does with `bash`. It is less work to install the Copilot CLI and its SDK in the image. The CLI then runs one tool for each request, and no model is asked:

```js
import { CopilotClient, approveAll } from "@github/copilot-sdk";

const client = new CopilotClient({
  workingDirectory: "/ws/a/shop", baseDirectory: "/tmp/copilot", useLoggedInUser: false,
  env: { PATH: process.env.PATH, HOME: "/tmp/home" },            // no secrets for the commands
});
await client.start();
const session = await client.createSession({
  model: "gpt-4.1",                                              // decides only which editing tools there are
  provider: { type: "openai", wireApi: "completions", baseUrl: "http://127.0.0.1:9/unused" },   // never called
  workingDirectory: "/ws/a/shop", skipCustomInstructions: true, onPermissionRequest: approveAll,
});
await session.rpc.tools.initializeAndValidate();

const { tools } = await client.rpc.tools.list({ model: "gpt-4.1" });      // the definitions for your answer
const answer = await session.rpc.tools.execute({
  name: "bash", arguments: { command: "echo hello; exit 3", description: "Say hello" }, toolCallId: "call-8",
});
```

The answer has the text for the model. For `bash`, it also has the exit code, which you return as `exitCode`:

```text
answer.textResultForLlm    "hello\n<shellId: 0 completed with exit code 3>"
answer.contents            [{ type: "shell_exit", shellId: "0", exitCode: 3, ... }]
```

The option `approveAll` permits every command. This is right only inside a sandbox, because there the walls protect you and not a question to a person.

## Keep your records

Your provider needs a memory that all Workers share. It must know which pod belongs to which allocation, and which Worker is starting it now. PilotSwarm therefore hands you a small storage in its own database before the first call. Keep it when you receive it:

```js
async init({ storage }) { this.storage = storage; }
```

A write is called a **commit**. It can check that nobody changed an entry since you read it, and it writes everything or nothing. An entry can also have an end, so you can build a lock from it:

```js
async function takeLock(storage, key) {                       // for example "lock/al-7"
  const mine = randomUUID();                                  // proves later that the lock is ours
  const order = {
    check: [{ key, version: null }],                          // nobody has it
    put: [{ key, value: { mine }, expiresInMs: 60_000 }],     // it ends by itself after a minute
  };
  let taken;
  try { taken = await storage.commit(order); }
  catch { taken = await storage.commit(order); }              // no answer: send the same order again
  if (taken.ok) return { key, version: taken.version };
  const lock = await storage.get(key);
  return lock?.value.mine === mine ? { key, version: lock.version } : null;     // null: another Worker has it
}
```

**A failed check does not throw.** It returns `ok: false`, so look at the answer before you touch your platform.

**What if the answer is lost?** Then `commit` throws, and you do not know if the lock is yours. Send the same order again. If the first one arrived, the check fails now, because there is a lock. So read it: with your own random number in it, it is yours. If the second order gets no answer either, give up. The lock ends by itself after a minute.

While you hold the lock, add it to the `check` of every other commit. A Worker that lost its lock can then write nothing. If your work takes longer than a minute, move the end of the lock every 20 seconds with `extend`. Stop this when the call ends.

Do not put secrets into this storage, because it is not a safe.

## Start the compute

`acquire` is the call that starts a sandbox. It also comes when a sandbox already runs, and then you only connect to it.

What if two Workers ask at the same time? Suppose that Worker A starts the pod for the allocation `al-7`. It writes the record `pod/al-7`, creates the pod, and then its machine fails. A few seconds later, Worker B asks for `al-7` too. It must neither create a second pod nor give up. So it looks at the record first:

```text
acquire(al-7), intent "invoke":

  read pod/al-7
    closed      throw ALLOCATION_LOST. This start is over for ever
    ready       connect to the pod, and return its startId
    starting    somebody began. Try to take the lock:
                  another Worker holds it   wait a second, and begin again at "read"
                  it is free                look at the platform:
                                              the pod is there       go on with "wait"
                                              the pod is not there   create it, with the same name
    no record   take the lock, write the record "starting", create the pod

  wait          until the tool program answers and every folder is mounted
  finish        write "ready", but only if the record is still "starting"
                  it is "closed" now        delete the pod again, throw ALLOCATION_LOST
```

With the intent `reconcile`, you never create anything. For `ready`, you connect. For `starting`, you throw `PROVIDER_UNAVAILABLE`. Without a record, you throw `ALLOCATION_LOST`.

Four things in this block prevent most faults:

- **The record comes before the pod.** Otherwise, a Worker that fails in between leaves a pod that nobody knows, and you pay for it until somebody finds it.
- **The name of the pod comes from the allocation,** for example `pod-al-7`. If two orders reach your platform after all, it refuses the second one, because the name is taken.
- **"Ready" means that you checked it.** A folder that is not mounted looks like an empty one, and an agent could begin to create its files again.
- **A `stop` can come in the middle.** It writes "closed" into the record. The last step sees it, because its commit checks the version of the record.

The binding also names the profile and its revision. Start exactly this image, and write the revision and the list of tools into the record.

**How long may it take?** For a command, PilotSwarm sets no limit of its own. The `signal` is aborted at the latest when the turn ends, by default after 20 minutes. But a person waits for this command. So stop waiting after a few minutes, and throw `PROVIDER_UNAVAILABLE` with a clear message. Leave the record at "starting". The next command asks for the same allocation, and goes on where you stopped. If nobody asks for an hour, PilotSwarm calls `stop` for it. With `reconcile`, you have 30 seconds.

[Say what went wrong](#say-what-went-wrong) explains the codes.

### Mount the folders

Where do the files of a session come from, and where must they be in the sandbox? Suppose that Ana works in the folder `/ws/a/shop`. It lies in shared storage, and every Worker sees it under this path. The agent must find the same files in the sandbox. This happens in four steps:

```text
1. Your workspace provider knows the folder. It invents a name for it,
   src-4f1c, and gives only this name to PilotSwarm.
2. PilotSwarm puts the name into the request for your sandbox provider.
3. Your sandbox provider asks the workspace provider's service what
   src-4f1c is:   the share "a", folder "shop"
4. It mounts this folder in the sandbox, at the path /ws/a/shop.
```

The request looks like this:

```js
workspace: {
  workspaceRef: "ws-1",
  revision: "r-12",
  folders: [
    { name: "repo", sourceRef: "src-4f1c", readOnly: false, required: true, checkoutRef: null },
    { name: "home", sourceRef: "src-91aa", readOnly: true, writableSubfolder: ".sandbox/first-provider",
      required: true, checkoutRef: null },
  ],
  workingDirectory: { folder: "repo", relativePath: "" },     // commands start in /ws/a/shop
}
```

**Why a name and not a path?** With a path, a wrong request could point at any folder. A name leads only to a folder that your own service handed out for this person. In the example of this repository, the service answers this question at `POST /v1/refs/resolve`.

**Use the same path as on the Worker.** PilotSwarm tells the model the paths that the Worker has, so the agent will type `cd /ws/a/shop`. With another path in the sandbox, it finds nothing. On Windows, the path `/ws/a/shop` becomes `C:\ws\a\shop`.

**Mount only these folders.** The folder above often holds the files of other people.

**Mount a read-only folder read-only.** A rule in your tool program is not enough, because a command can go around it. The folder `home` above also names one part in which the agent may write. It is always `.sandbox/` and the `id` of your provider, and a `:` in the `id` becomes `%3A`. Mount this part on top, writable. The folder exists before your start. If you cannot do this, refuse the start. Never make the whole home writable, and never the part of another provider.

**What if the folders change?** Suppose that Ana adds a folder to her Dedicated session. The request then has the revision `r-13`. PilotSwarm sees the difference by itself. It stops `al-7`, and asks you to start `al-8` with the new folders. So you never change the mounts of a running sandbox. Still, compare the revision in each request for a command. If `al-7` was started with `r-12` and a request brings `r-13`, throw `WORKSPACE_UNAVAILABLE`. This is only a safety net. A Shared sandbox keeps the folders with which it was created.

### One writer per clone

By default, several sessions can write in the same Git clone at the same time, as they can on a Worker. This is the default because parallel sub-agents otherwise wait for each other.

A deployment can turn on the **clone lock** for one writer at a time. Its workspace provider then returns a `checkoutRef` for the folder, and PilotSwarm tells a second writer that the clone is busy. A running shell command always counts as a writer, also when it runs in the background. A test of ten minutes therefore blocks everybody else for ten minutes, and separate worktrees inside the clone do not help.

Your sandbox provider needs no code for this. It only has to report correctly whether processes still run, because PilotSwarm frees the clone on your word.

## Run a command only once

An agent often runs commands that must not run twice, such as a database migration or a `git push`. At the same time, every network connection breaks at some point. The design therefore separates the command from the connection: the command belongs to the sandbox, and the connection only waits for its result.

```mermaid
sequenceDiagram
    participant A as Worker A
    participant T as Tool program in the sandbox
    participant B as Worker B
    A->>T: invoke, call 8
    T->>T: note call 8, start the command
    Note over A: Worker A restarts
    T->>T: the command ends, keep its result
    B->>T: connect with a higher epoch
    B->>T: lookup, call 8
    T-->>B: completed, with the result
    A--xT: a late message of Worker A is refused
```

PilotSwarm sends each command once and never repeats it by itself. When the connection breaks, it asks what became of the command. For this to work, your tool program has four duties:

1. **Note the call before you start it.** Every call has an ID. If the same ID arrives again, return the recorded result and start nothing.
2. **Let the command go on when the connection breaks.** Your provider then rejects its waiting call with `PROVIDER_UNAVAILABLE`, and PilotSwarm asks again later.
3. **Keep the result** for as long as the sandbox runs, because the question may come from another Worker, minutes later.
4. **Refuse the older Worker.** Each connection carries a number, the lease epoch, that grows when a session moves. When a higher number has arrived, refuse all calls with a lower one. Check it in the tool program, because only that place sees both Workers.

A call ID counts only for the one who sent it. In a Shared sandbox, two sessions can both send a `call-8` with different commands. So store each result under four values: the session, its lifetime, the role and the call ID. Otherwise, one session receives the output of another.

### Find the result again

When PilotSwarm calls `lookup`, your answer decides what the agent reads next. A wrong answer is worse than none.

| Your answer | Use it when |
|---|---|
| `completed` | You have the result |
| `running` | It still runs, and you can still cancel it |
| `notStarted` | You know that it never began |
| `unknown` | You cannot say |

Take care with "not started". The agent can give the order again, so the first call must never run after this answer, even if it was only delayed. Block its ID for good, as the small provider does.

If your tool program restarted and lost its notes, answer "unknown". PilotSwarm then tells the agent that the command was cut and that it should check the files. Also say in `jobTreeState` whether processes of it still run: `exited`, `running` or `unknown`.

A result can also arrive while processes of the command go on, for example when an agent starts a web server. Report this in `jobTreeState`. It is `exited` only when the last process has ended.

### Long output, and too many commands

**What if a command prints 5 MB?** The model cannot read so much. Return the first 30,000 characters as the result, and keep the rest in the sandbox. Add a name for it to the result, for example `outputHandle: "out-8"`. If the agent wants more, PilotSwarm calls `readOutput("out-8", 30000, 65536, signal)`. You return at most 65,536 bytes, beginning at byte 30,000. Only the session and role that ran the command may read it. For all others, and when the output is gone, throw `OUTPUT_EXPIRED`.

**What if an agent starts 50 commands at once?** Set a limit for each session and role, for example 8. The ninth command does not start, and you throw `SANDBOX_BUSY`. The agent reads this and tries again later.

### Cancel

An aborted signal and a cancelled command are different things. The signal only means that nobody waits any more, for example because the Worker shuts down. The command must go on, since the next Worker will ask for it.

Only `cancel` ends the command. End all of its processes and not just the shell, because a build starts many children. On Linux, start each command in a process group or a cgroup of its own, so that you can end it as a whole. If something still runs after a few seconds, throw `RELEASE_UNCONFIRMED`. PilotSwarm calls again.

## Stop, release and sweep

A sandbox ends in two steps, because "not needed now" and "never needed again" are different. **Stop** ends the compute, for example after an idle hour, and the sandbox can start again tomorrow. **Release** deletes what is left, for example after the session was deleted.

```js
async stop({ binding }) {
  await this.closeInRecords(binding.allocationId);     // no late call starts it again
  await this.platform.orderDelete(binding.allocationId);
  if (await this.platform.mayStillRun(binding.allocationId)) {
    throw new ToolsSandboxProviderError({
      code: "RELEASE_UNCONFIRMED", retryable: true, message: "The pod has not ended yet.",
    });
  }
}
```

**Stop.** Close the allocation in your records first. Then order the end, look once whether it is gone, and return only if you have proof. PilotSwarm repeats a refused stop with growing pauses, from any Worker, for days if necessary. So do not wait long inside the call, which must end within a minute.

A stop can also arrive for an allocation that you never saw. Note it as closed anyway, because the delayed start may still come, and it must then fail.

**Release.** This call comes only after you confirmed the last stop. Delete the disk and everything else that you kept for the sandbox. If it is already gone, that is a success. Keep only a short note for each closed allocation.

**Leave a Shared sandbox.** Suppose that Ana's sessions `s-1` and `s-2` work in the same Shared sandbox. Both use the allocation `al-7`, and each has its own commands. When `s-1` is deleted, you get `releaseSession` for it. End the commands of `s-1`, and refuse later requests of it with `STALE_EPOCH`. The pod and the commands of `s-2` go on. A provider that offers only Dedicated sandboxes never gets this call.

**Sweep.** Things get lost in spite of all care, for example when a Worker dies at the wrong moment. About once a minute, one Worker calls `sweep`, so that you can compare your platform with your records. Delete compute whose allocation is closed. Do not delete a disk just because no pod uses it: it probably belongs to a sandbox that is only stopped.

All of these calls can come twice, and two of them can overlap. Write them so that the second one does no harm.

## Files that stay between two starts

The simplest sandbox keeps only the folders of the session, and many deployments need no more. Add a disk when people install large tools and want to find them again after an idle hour.

### Who connects a disk with a sandbox

Your provider alone decides which disk belongs to which sandbox. Never take the name of a disk from an agent or a person, because a wrong name would open somebody else's files.

How does the sandbox `box-5` get its own disk, and find it again next week? Name the disk after the sandbox and not after the allocation, because each start has another allocation. Then write down what you do, before and after:

```text
1. Write the record disk/box-5:
     { format: 1, name: "disk-box-5", mark: "m-83c1", id: null }
   The mark is a random text. It proves later that this disk is yours.
2. Create the disk "disk-box-5", and put the mark on it, for example as a tag.
3. Read the mark back from the disk.
     another mark: the disk belongs to somebody else. Refuse the start.
4. Write its unique ID into the record:
     { format: 1, name: "disk-box-5", mark: "m-83c1", id: "vol-5521" }
5. Mount the disk.
```

If a Worker fails in between, the next one reads the record and goes on with the same mark. At each later start, and before you delete the disk, compare the unique ID. A name can be used again for another disk, but an ID cannot.

**If the disk is gone, refuse the start and say so.** Never replace it with an empty one. The agent would find nothing, and nobody would know why.

Two machines must not write to one disk at the same time, or its file system breaks. This is one more reason to confirm a stop only with proof.

Some platforms can take a snapshot and resume quickly, and then you need no separate disk. Take the snapshot at `stop`, resume from it at the next `acquire`, and delete it at `release`. Bring only the files back, not the old processes, because PilotSwarm has already recorded that they ended.

### What the agent must know about `/work`

PilotSwarm does not know your disk, so only you can tell the agent about it. Put three facts into `agentInstructions`, here for a disk at `/work`:

```text
Files in /work stay when the sandbox stops. They are deleted with the sandbox.
After a restart you read that files outside your folders were cleared. This does not include /work.
People cannot see /work in the portal. To give them a file, copy it into a session folder.
```

### Let people see `/work`

The last line of that text is no longer true when your provider can show the disk. Then the Workspace tab has one more folder, and its owner can open files there while the sandbox runs. For a clone, the owner also sees its changes and its history. You need two things: the folder in the profile, and `files` on the provider.

```js
// In the profile. A sandbox that exists shows it too, without a new revision.
ownFolders: [{ name: "work", path: "/work" }],

// On the provider.
files: {
  async stat({ binding, folder, path, signal }) {
    const machine = await runningMachine(binding);        // never starts one
    if (!machine) return { problem: "not_running" };
    return await machine.look(folder.path, path, signal); // { kind: "file", size: 4, modifiedAt: 1798624800000 }
  },
  async list(place) { /* { entries: [{ name, kind, size, modifiedAt }] } */ },
  async read(place) { /* { bytes, modifiedAt }, at most place.maxBytes */ },
  async git(place) { /* { exitCode, stdout, stderr, truncated } */ },
},
```

If the clone of the session itself is on your disk, at its usual path, add `workspaceRoots: ["git"]` to `files`, with the name of the root of the clones. Then the tab shows the session's own folder from the sandbox, and no second one beside it.

PilotSwarm checks who asks, the path, the size and the time. Three rules are yours, because only you can keep them:

- **A look never starts a sandbox.** If it does not run, say `not_running`. The tab then has a button that starts it.
- **Never follow a link.** The agent can make one to any file. This matters most when your platform reads files as root, because then a link could show a secret that the agent itself cannot read. Look at each part of the path, and answer `link`.
- **Run Git as the user of the agent, and without its settings.** The settings of a repository can start programs.

The [reference](./provider-reference.md#7a-files-the-own-folders-of-a-sandbox) has all answers.

## Say what went wrong

An error of your provider reaches the agent or a person, and both need to know what to do next. So throw an error with a code for PilotSwarm and a message for the reader.

```js
throw new ToolsSandboxProviderError({
  code: "PROVIDER_UNAVAILABLE",
  retryable: true,
  message: "The cluster did not answer. Try again in a minute.",
});
```

These are the codes that you need most. The reference has [the complete list](./provider-reference.md#provider-error-codes-and-retryable-flags) with the fixed value of `retryable` for each one.

| Code | Use it when |
|---|---|
| `PROVIDER_UNAVAILABLE` | The platform or the connection does not answer |
| `SANDBOX_BUSY` | There is no free place now |
| `WORKSPACE_UNAVAILABLE` | A folder cannot be mounted now |
| `PROFILE_UNAVAILABLE` | This sandbox cannot start any more |
| `ALLOCATION_LOST` | The compute is gone, and you have proof |
| `STALE_EPOCH` | An older Worker still calls |
| `RELEASE_UNCONFIRMED` | You cannot prove yet that it ended |

**Once a command has begun, report a broken connection only with the first code.** Codes such as "busy" tell the agent that nothing ran, and it would run the command again.

A command that fails is not an error of your provider. Return a normal result with its exit code. Keep secrets and internal addresses out of every message, because people copy them into tickets.

## Change your provider later

Your first version will not be the last one. PilotSwarm updates its own tables, but it does not know your images, your records and your pods. So you look after their versions yourself. This section is about a new version of your provider only. A new version of PilotSwarm needs [other steps](./operator-guide.md#upgrade).

Suppose that you offer the profile `linux`, and each sandbox has a disk. Now you want to change two things. The image gets a second tool, `edit`, beside `bash`. And new disks go into a faster storage class.

### A new image needs a new revision

What happens to a sandbox that runs while you publish the new image? Nothing. Here is one day of the sandbox `box-5`:

```text
09:00  The pod al-7 starts, with the revision 2026-12-01. It has the tool bash.
10:00  You publish the revision 2026-12-20. It has the tools bash and edit.
10:05  The agent runs a command. The pod al-7 still has only bash.
11:00  The sandbox was idle, so PilotSwarm stops al-7.
14:00  The next command starts al-9, with the revision 2026-12-20.
```

So give the profile a new `revision` together with the new image, and list only this one. PilotSwarm refuses a list that has the same profile ID twice.

Between 10:00 and 11:00, your new code meets an old pod. It must still talk to its tool program, find results there and stop it. It must also give the right list of tools for it. This works if the record of each pod has its revision and its tools, as [Tools of its own](#tools-of-its-own) shows. Keep the code for the old tool program until its last pod has stopped.

Some changes need more than a new revision. The table in [What you may change in a profile](#what-you-may-change-in-a-profile) names them.

### A new record: read the old form, write the new one

A sandbox can sleep for weeks. When it wakes up, your new code finds a record that your old code wrote. The new record of a disk also has its storage class:

```text
format 1:  { "format": 1, "name": "disk-box-5", "mark": "m-83c1", "id": "vol-5521" }
format 2:  { "format": 2, "name": "disk-box-5", "mark": "m-83c1", "id": "vol-5521",
             "storageClass": "standard" }
```

The new code must understand both. All disks from before the change are in the class `standard`, so it can fill in the missing field:

```js
function readDisk(value) {
  if (value.format === 2) return value;
  if (value.format === 1) return { ...value, format: 2, storageClass: "standard" };
  throw new ToolsSandboxProviderError({
    code: "PROVIDER_UNAVAILABLE", retryable: true,
    message: "This version of the provider does not know the form of this record.",
  });
}
```

- **Put a format number into every record from the first day.** If your first version has none, a record without a number is format 1.
- **An unknown format is not an empty record.** If you treat it as missing, you start a second pod or lose a disk. So stop with an error, as above.

### Old and new Workers at the same time

May the new code write format 2 at once? That depends on how you install it.

**You stop everything first.** This means all Workers, all portals and your own scripts. Then only the new code runs, and it may write format 2 from the first moment. One release is enough. There is no way back, because the old code does not know format 2.

**You replace the Workers one after another.** Then this can happen:

```text
10:00  Worker A has the new code. It writes the record of disk-box-5 in format 2.
10:01  Worker B still has the old code. It reads this record, does not know
       the format, and cannot start the sandbox.
```

So you need two releases. After the first one, everybody can read the new form. Only the second one writes it.

```text
Release A:  reads formats 1 and 2, and talks to old and new pods.
            Writes a record in the format in which it found it. New records: format 1.
            Still lists the old revision.

Release B:  writes only format 2, and lists the new revision.
            Install it when release A runs everywhere.

Release C:  no longer knows format 1 and old pods. You can also leave it out.
            Install it when release B runs everywhere, and no old record or pod is left.
```

You can go back from release B to release A at any time, because A reads format 2 as well.

**In release A,** put a changed record back into the form in which you found it:

```js
// Release A only. `found` is the entry as you read it, `disk` is its changed content.
function sameForm(found, disk) {
  if (found.format === 2) return disk;
  const { storageClass, ...rest } = disk;             // format 1 does not have this field
  return { ...rest, format: 1 };
}
```

**In release B, or in the single release after a full stop,** every record that you change is written in format 2. The records of sleeping sandboxes stay old until then. If you want to get rid of them, convert them in `sweep`:

```js
// Release B, or the single release after a full stop. Never in release A.
async sweep({ signal }) {
  let after;
  do {
    const page = await this.storage.list("disk/", { after, limit: 100 });     // all disks, 100 at a time
    for (const entry of page) {
      if (entry.value.format === 2) continue;
      await this.storage.commit({
        check: [{ key: entry.key, version: entry.version }],                  // nobody changed it since
        put: [{ key: entry.key, value: readDisk(entry.value) }],
      });                                                                     // a failed check: next time
    }
    after = page.length === 100 ? page.at(-1).key : undefined;
  } while (after && !signal.aborted);
}
```

Do not do this in `init`. It has only 30 seconds, and every Worker runs it at the same time. When this loop finds no old record any more, you may install release C.

## What goes wrong most often

These problems come from work on a real provider for Kubernetes. They appear when Workers restart, machines fail and deletes take minutes, so small tests rarely show them. Each paragraph begins with the wrong assumption.

**"The pod is gone, so the command never ran."** The command may have finished its work a second before the pod disappeared. An agent that hears "not started" runs it again. So report `ALLOCATION_LOST`, and say "not started" only when your tool program noted it.

**"The delete was accepted, so the pod is gone."** A platform accepts the order at once, but the processes can run on for minutes. A forced delete is worse: it removes the entry in the cluster while the machine may still run the container. If the machine does not answer, take away its access to the storage, or keep the stop unconfirmed.

**"A time-out means that the compute is lost."** It only means that you got no answer. If you report a loss, PilotSwarm stops the sandbox and with it all commands that still run.

**"The lock protects the platform."** It protects your records only. A Worker can hang for two minutes, lose its lock, and then send the order that it had prepared. So give each pod a name that belongs to one allocation. When you delete a pod, send its unique ID too, if your platform can check it. Kubernetes can:

```js
// Kubernetes refuses this request if another pod has the name now.
await cluster.delete(`/api/v1/namespaces/${namespace}/pods/${record.name}`, {
  apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: record.uid },
});
```

**"All clocks agree."** The clock of a Worker and the clock of your platform can differ by seconds or more. The private storage ends a lock by the clock of the database, so use it. Before you delete something because it is old, check its record as well.

**"Every ID is a valid name."** An owner's ID can contain characters such as `@` or a backslash. Many platforms allow only short, plain names. Use a hash as the name, and keep the full ID in your record. Also give each deployment its own namespace, or one removes the sandboxes of the other.

**"The sandbox hears the end signal."** Some runtimes do not pass it on to your tool program. Test this with each kind of sandbox. If the last seconds of work matter, let your provider ask the tool program to finish before it orders the delete.

## What each side promises

The previous sections come down to a contract between PilotSwarm and you. Check your code against it.

**PilotSwarm promises:**

- It asks for new compute only after you confirmed the stop of the last one.
- It sends each command once, and asks when it does not know the result.
- It repeats every stop and every release until you confirm it.
- It calls release only after the last confirmed stop, and orders no new start after it.

**You promise:**

- No call runs twice within its session and role.
- A command reaches only the pod of its allocation, and this pod takes orders only from you.
- Nothing has ended until you have proof.
- A closed allocation never starts again.
- Every call that ends something is harmless the second time.
- When a signal is aborted, you return soon. For a running command, this ends only the wait.

## How to prove it

Test in two steps, because a suite can check the rules, but only a real cluster shows how your platform fails.

**The conformance suite.** PilotSwarm has a test suite for this contract. It makes the calls from this page in good and bad orders, for example the same call twice, or a stop before the start. You give it your provider and a few helpers, such as one that restarts the tool program.

```js
// my-provider.test.mjs
import { runToolsSandboxProviderContractSuite } from "pilotswarm-sdk/testing";
import { createContext } from "./my-test-helpers.mjs";

runToolsSandboxProviderContractSuite("my-provider", { mode: "managed", createContext });
```

```bash
node --test my-provider.test.mjs
```

The repository has [a complete example](../../packages/sdk/test/unit/tools-sandbox-conformance.test.mjs) with all helpers. For tests without a database, the same package has a storage in memory, `InMemoryExtensionStorages`.

**What the suite needs from your provider.** The small provider from this page does not pass, because four things are missing:

| The suite checks | Explained in |
|---|---|
| Two sessions in one allocation, and one of them leaves | [Stop, release and sweep](#stop-release-and-sweep) |
| A long output in parts, and a limit for commands | [Long output](#long-output-and-too-many-commands) |
| The tools in the request are the same as yours | [Tools of its own](#tools-of-its-own) |
| A tool program that restarts | [Write the tool program](#write-the-tool-program) |

**Can you pass with Dedicated sandboxes only?** Not if your provider refuses a second session. The suite always uses two sessions in one sandbox, with `lifetime: "shared"`, whatever your profile says. No check can be left out. So write your provider for several sessions in one pod. You can still offer only `modes: ["dedicated"]` to people.

**A real cluster.** Then try these cases on your platform, with two Workers:

1. Run a command of two minutes, and stop its Worker. The other Worker brings the result, and the command ran once.
2. Delete the pod during a command. The agent reads that the command was cut, and the next command works.
3. End the tool program inside the sandbox. The next command works, and no old process is left.
4. Start a server in the background and end the turn. The server still answers in the next turn.
5. Cut the network to the sandbox for one minute. No command runs twice, and none is reported as lost.
6. Block your platform's API during a stop. The sandbox shows "stopping", and the stop completes when the API is back.
7. Fill the platform. The next start gives a clear message, and works again when there is room.
8. Let the idle time pass. The pod goes, the next command starts a new one, and a disk still has its files.
9. Delete the session. After some minutes, no pod, disk or secret of it is left.
10. Install the next version of your provider while one command runs and another sandbox sleeps. The command ends normally, and the other sandbox starts with its files.
11. Test three walls one by one. The network blocks another pod that connects to a tool program. The tool program refuses a command beside it that has no client certificate. Your provider sends no command to the address of a wrong pod.
12. Write a file in `.sandbox/<your id>` of the home. This works. Then try it in the home itself, in `.sandbox`, and in the folder of another provider. Each time it fails. It must also fail to make a hard link from `AGENTS.md` into your folder, because the command could write through it.

When all twelve work, offer the profile to a few people first. Watch for sandboxes that stay in "stopping", because there your proof of an end is missing.

## Where to go next

- [Provider reference](./provider-reference.md): all types, codes and limits, and Workflow scripts.
- [Examples for Kubernetes on Azure](./aks-examples.md): settings for a cluster.
- [Workspace providers](../developer/building/workspace-providers.md): the folders of a session.
- [Operating tool sandboxes](./operator-guide.md): flags, limits and daily work.
