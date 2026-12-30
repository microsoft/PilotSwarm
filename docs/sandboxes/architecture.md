# Tool sandboxes: architecture

This page explains how PilotSwarm runs the commands of a session in a sandbox. It shows the parts, the rule that keeps them consistent, and what happens when one of them fails. It is for developers who want to understand the design before they read the code.

[Brain and hands](./brain-and-hands.md) explains the idea behind it. The [implementation design](./internals.md) goes through the source files, and the [provider guide](./provider-guide.md) shows how to connect a platform.

## 1. The parts

A **Worker** talks to the model and serves many sessions at once. Without sandboxes, it also runs their commands. A script inside `npm install` can then read what the Worker can read, and one heavy build slows down every other session.

With a sandbox, the Worker keeps the conversation, and the commands run elsewhere. Five parts work together:

- **The Worker** sends each command of the agent to the sandbox and gives the result to the model.
- **PostgreSQL** remembers which sandboxes exist, which commands were ordered, and what is known about their end.
- **The provider** is code of the host that runs inside the Worker. It creates, stops and removes the machines of one platform.
- **The pod** is one such machine, together with the program that runs the tools. This page says "pod" for every platform, also for one that uses virtual machines or processes.
- **Cleanup** is one Workflow for the whole deployment. It stops and removes what nobody needs any more.

A **sandbox** is the part that lasts. It is an entry in PostgreSQL with an owner, a profile and its folders, while its pods come and go.

```mermaid
flowchart TB
    owner["User: portal, API,<br/>command line, MCP"]
    subgraph ps["Every Worker"]
        direction TB
        turn["Turn of a session"] --> calls["Dispatcher: records,<br/>sends and finds commands"]
        clean["Cleanup Workflow"] --> pass["Cleanup pass: stops<br/>and removes pods"]
        calls --> contract["Interface<br/>ToolsSandboxProvider"]
        pass --> contract
        contract --> prov["Provider:<br/>code of the host"]
    end
    db[("PostgreSQL: sandboxes,<br/>commands, clean-up queue")]
    subgraph host["Platform of the host"]
        direction TB
        pod["Pod with the<br/>tool program"] -.-> files[("Folders of<br/>the session")]
    end
    owner --> turn
    calls -->|"plans, results"| db
    pass -->|"queue, ends"| db
    prov -->|"creates, stops"| pod
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class owner person
    class turn,calls,clean,pass,contract ps
    class prov,pod host
    class db,files data
```

Three decisions shape this picture:

- **A Worker keeps nothing important in its memory.** Another Worker with the same version and settings can continue what it began.
- **PilotSwarm knows no cluster.** It calls the interface `ToolsSandboxProvider`. Only the provider knows whether the pods run on Kubernetes or somewhere else.
- **Connections go one way.** Workers and the portal connect to the pod. PilotSwarm gives the pod no login for the database, for the model or for PilotSwarm itself. [Who can talk to whom](#who-can-talk-to-whom) shows every connection.

### Which sandbox a session gets

A session gets its place when it is created and keeps it until it ends. There are three places: the Worker, a **Dedicated** sandbox for this session alone, and a **Shared** sandbox for several sessions of one person.

```mermaid
flowchart LR
    s1["Session 1"] --> wk["Worker,<br/>no sandbox"]
    s2["Session 2"] --> d2["Dedicated sandbox<br/>of session 2"]
    s2t["Native task<br/>of session 2"] --> d2
    s2a["Sub-agent<br/>of session 2"] --> d2a["Dedicated sandbox<br/>of the sub-agent"]
    s3["Session 3"] --> sh["Shared sandbox: web"]
    s3a["Sub-agent<br/>of session 3"] --> sh
    s4["Session 4"] --> sh
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class s1,s2,s2t,s2a,s3,s3a,s4 person
    class wk ps
    class d2,d2a,sh host
```

A sub-agent is a session of its own, and its parent decides its place. It stays on the Worker, gets its own Dedicated sandbox, or joins the Shared sandbox of its parent. A native task is part of a session, so it uses the sandbox of that session.

**A session in a sandbox never falls back to the Worker.** If its sandbox cannot start, the command fails and says why. Otherwise, unknown code could run beside the sessions of other people, and nobody would notice.

The [product spec](./product-spec.md#3-how-a-session-uses-a-sandbox) describes the choice, the defaults and the switch that turns sandboxes on.

## 2. The rule for every step outside the database

One action often changes two systems. To start a pod, for example, PilotSwarm changes PostgreSQL and the platform of the provider. No transaction covers both. A Worker can die between the two changes, and an answer can get lost on the way.

PilotSwarm therefore writes every such action into PostgreSQL before it does it:

```text
1. Write the plan into PostgreSQL, with a new ID.

2. Call the provider with this ID.

3. If an answer comes:
      Write it into PostgreSQL. Done.

4. If no answer comes:
      To start, stop or remove a pod:
         Go back to step 2, with the same ID.
      To run a command:
         Never send the command again.
         Ask the pod how the command with this ID ended.
         Write that into PostgreSQL. Done.
```

Steps 1 and 3 are short transactions of their own. During step 2, no transaction and no database lock is open, because a provider can hang for minutes. If the Worker dies, another Worker finds the plan in PostgreSQL and goes on with step 4.

Step 4 has two cases, because some actions do harm if they happen twice, and others do not:

**Starting a pod is safe to repeat.** The provider gets `acquire` with the ID of the new pod. It must return the same pod for the same ID and never create a second one. If the provider says that it is busy, PilotSwarm tries twice more and waits five seconds at most for this. After another temporary error, the agent gets this error, and its next command tries the same start again. If the provider refuses for good, PilotSwarm gives this start up. The next command begins a new one, as soon as the end of the old one is confirmed.

**Stopping and removing are safe to repeat.** The plan is an entry in the clean-up queue. Cleanup calls `stop`, `releaseSession` or `release` again until the provider confirms the end. The number of tries has no limit. The pause between them grows from one second to one minute, unless the provider asks for another time.

**Running a command is not safe to repeat.** Suppose the connection breaks while `git push` runs. PilotSwarm cannot know whether the push happened, and a second push or a second deployment could do harm. It therefore gives each call of a tool an ID and sends it only once, with `invoke`. After that, it only asks the pod how this call ended, with `lookup`. The turn goes on asking until the pod answers, the pod is gone, or the turn ends. After the turn, Cleanup goes on asking.

If nobody can know how a command ended, PilotSwarm does not guess. The agent is told so. It can look at the result itself, for example with `git status`, and then order the command again. That is a new call with a new ID.

So there is no common number of retries, because the kind of action decides. Two more rules make this safe:

- **Silence proves nothing.** PilotSwarm never concludes from a missing answer that a command did not run, or that it has ended. The pod must say so. If the pod is gone, its confirmed end proves that nothing runs any more, but not how far the command came.
- **Only one Worker may act for a session.** A Worker can look dead and come back a minute later. The connection of a session to its pod therefore has a number, the **epoch**, which rises when another Worker takes over. PostgreSQL refuses an older number, and so does the provider when it has seen the newer one. The portal has a connection and a number of its own.

Formal models check these rules. The [list of promises](../formal/tools-sandbox/promises.md) says which model checks what.

## 3. One command from start to end

Carol's agent wants to run `npm test`, and her sandbox has no pod at the moment:

```mermaid
sequenceDiagram
    participant A as Agent
    participant W as Worker
    participant D as PostgreSQL
    participant P as Provider
    participant S as Pod
    A->>W: bash: npm test
    W->>D: plan: start pod 1
    W->>P: acquire (pod 1)
    P->>S: create the pod
    P-->>W: ready
    W->>D: pod 1 runs
    W->>D: plan: run command 7
    W->>S: invoke (command 7)
    S-->>W: result
    W->>D: result of command 7
    W-->>A: result
```

The rule of section 2 appears twice here, once for the pod and once for the command. If the Worker is already connected to a running pod, only the second half happens.

**Tools that only read.** `view` and `grep` change nothing. If their answer gets lost, they fail at once, because the agent can use them again without harm. A shell command always counts as a change, because PilotSwarm cannot know what it does.

**Commands in the background.** A tool call can return while a program that it started goes on, for example a server. PilotSwarm therefore records two things about each call: its result, and whether one of its processes still runs.

**Messages during a command.** Carol can write to her agent during a long build. If the profile supports it, the build moves into the background, and the agent answers her.

## 4. The life of a sandbox

A new session gets an entry in PostgreSQL, but no pod. The first command that needs the sandbox starts one, and the pod stays for the next commands.

```mermaid
stateDiagram-v2
    [*] --> preparing: new Shared sandbox
    [*] --> stopped: new Dedicated sandbox
    preparing --> stopped: folders ready
    stopped --> starting: first command
    starting --> running: pod ready
    starting --> stopping: start refused or given up
    running --> stopping: idle, restart, lost or Dedicated session ended
    stopping --> stopped: end confirmed
    stopped --> released: session ended or sandbox deleted
    released --> [*]
```

Stopping and releasing are two different things:

- **Stop** ends the pod, and the sandbox stays. The next command starts a new pod with the same folders. Programs, temporary files and installed packages are gone, and the agent is told so.
- **Release** ends the sandbox itself. It never starts again, and the provider must delete what it kept for it, such as a disk.

A Dedicated sandbox is released when its session has ended for good. A session that waits for its next scheduled run has not ended, even if the portal shows it as completed. A Shared sandbox is released when its owner deletes it or an administrator retires it. If one of its sessions ends, only the commands of this session end.

**When a sandbox is idle.** A sandbox is idle when no command runs in it, not even one in the background. A long build therefore keeps it awake, also when the tool call returned early. The idle time starts when PilotSwarm sees that the build has ended, usually some seconds later. A command that somebody stopped no longer counts, because a program that ignores the stop could otherwise keep the pod for ever.

A turn of the agent also keeps the sandbox awake, even while the model thinks and no command runs, but for at most one hour after the last command. The hour is for a turn whose Worker died and that nobody could take over.

The profile sets the idle time. Without one, a pod runs until somebody stops it. The pod of a Dedicated sandbox also stops when its session ends.

**One pod at a time.** A new pod starts only after the provider has confirmed the end of the old one. Otherwise, both could write into the same folders. A command waits up to 45 seconds for this, and then fails with the message that the sandbox is busy.

**Other folders.** A pod keeps the folders that it started with. When a Dedicated session gets another folder, its next command ends this pod and starts a new one. If another command still runs in the background, the new one does not run. The agent is told to wait for the old command or to end it. A Shared sandbox keeps the folders that it was created with.

## 5. The clean-up

A pod costs money and can change files, so each planned stop must reach the provider. A single Worker cannot promise this, because it can die in between. One Workflow therefore does this work for the whole deployment:

```mermaid
sequenceDiagram
    participant W as Every Worker
    participant R as Cleanup Workflow
    participant D as PostgreSQL
    participant P as Provider
    W->>R: every 30 seconds: does it run?
    loop pass, then a wait of 2 or 10 seconds
        R->>D: which sessions ended, which commands are open?
        R->>P: how did these commands end?
        R->>D: record their end
        R->>D: plan the stop of pods that nobody needs
        R->>P: stop or release
        P-->>R: confirmed
        R->>D: done, or try again later
    end
```

One pass does four things:

1. **Ended sessions.** It looks for sessions that have ended for good, and orders the end of their commands.
2. **Commands in the background.** It asks the pods which of them have ended. This comes before any stop, because a stopped pod gives no result any more.
3. **Pods that nobody needs.** It plans the stop of idle pods, of starts that hang, and of Dedicated sandboxes whose session has ended.
4. **The queue.** It calls the provider for each planned stop or release, and records what the provider confirmed. The rest stays in the queue for a later pass.

About once a minute, it also asks each provider to look for pods that nobody knows (`sweep`).

**Why a Workflow.** A loop in every Worker would do the same work many times and end with its Worker. A Workflow runs once, survives restarts, and an administrator can see, pause and stop it.

**Who keeps it running.** Every Worker checks it every 30 seconds, and starts or repairs it. The system agent **Sandbox Manager** owns it, checks it every 15 minutes and reports trouble. This agent needs a model when it is created and for its checks. The passes need no model. Without the Sandbox Manager, however, the Workflow does not start.

**If all Workers are down,** nobody stops pods. They stay until a Worker is back, which then continues with the queue.

**A turn does not wait for the next pass.** If a turn itself must stop the old pod, for example because of a new folder, its Worker calls the provider at once.

## 6. When something fails

### A Worker dies during a command

A dead Worker cannot order the end of a command, so the command goes on in the pod:

```mermaid
sequenceDiagram
    participant W1 as Worker 1
    participant D as PostgreSQL
    participant S as Pod
    participant W2 as Worker 2
    W1->>D: plan: run command 7
    W1->>S: invoke (command 7)
    Note over W1: Worker 1 dies
    Note over S: npm test goes on
    W2->>D: take over with a higher epoch
    W2->>S: lookup (command 7)
    S-->>W2: still running, or the result
    W2->>D: result of command 7
    Note over W2: the turn starts again
```

Worker 2 takes the session and connects to the same pod. It asks how the command ended, and waits for it if it still runs. If Worker 1 comes back, its requests carry the old epoch and are refused.

The conversation of the interrupted attempt is lost, so the turn starts again. The model would then order the same commands a second time. PilotSwarm therefore first gives it a list of the newest calls and what is known about their end.

### The pod is gone

A machine can fail, and a platform can remove a pod. When the provider reports this, PilotSwarm gives the pod up and waits for the confirmation of its end. Commands that were still open are then recorded as cut, because nobody can know how far they came, and the agent is told so. The next command starts a new pod with the same folders.

A turn that waits for such a command waits up to 45 seconds for this confirmation. After that, it goes on, and the agent is told that the command may still run.

### A command hangs

A person has three ways to end it:

- **Stop** in the chat ends the turn and orders the end of its commands. The pod stays. A program can ignore this order and go on. The agent is then told that it may still run.
- **Stop compute** ends the pod.
- **Restart sandbox** ends the pod and starts a new one as soon as this end is confirmed.

In a Shared sandbox, the last two also end the commands of all other sessions.

### A folder is missing

If a required folder is not there, the turn waits and names it. PilotSwarm tries again until the folder is there or is refused for good. If an optional folder is missing, the sandbox starts without it. The agent is told, and a later start can bring the folder back.

## 7. Files

Workers, the portal and pods work on the same live folders, and nothing is copied back and forth. A person can therefore read and save files in the portal while no pod runs.

The folder provider says for each folder whether a pod may write into it. This is the choice in the example `packages/sdk/examples/repo-workspaces`:

```mermaid
flowchart LR
    subgraph storage["Folders of the host"]
        ah["Alice: home"]
        ady["Alice: .sandbox/docker"]
        shx["Shared folder,<br/>here read-only"]
        asx["Alice: .sandbox/aks"]
        cl["Clone of the session"]
        bh["Bob: home"]
    end
    subgraph box["AKS sandbox of Alice"]
        ro["Can read"]
        rw["Can read and write"]
        ep["Temporary files:<br/>gone after a stop"]
    end
    nm["Not mounted"]
    ah --> ro
    ady --> ro
    shx --> ro
    asx --> rw
    cl --> rw
    bh -.-> nm
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef warn fill:#fee2e2,stroke:#dc2626,color:#1e293b
    class ro,rw,ep host
    class ah,ady,asx,cl,shx data
    class bh,nm warn
```

**Each provider has one folder in the home of a person.** Suppose that Alice uses two providers, `aks` and `docker`. In her home are then the folders `.sandbox/aks` and `.sandbox/docker`. A sandbox of `aks` reads the whole home, but in the home it writes only in `.sandbox/aks`. If the session has no clone, its commands also start there. All her sandboxes of this provider share the folder.

**What does a session load from there by itself?** It can open the other files too, but it does not follow them without a reason.

| | A sandbox of `aks` | A session on the Worker |
|---|---|---|
| Home: `AGENTS.md` and other instructions | Yes | Yes |
| Home: skills and agents | Yes | Yes |
| `.sandbox/aks`: skills and agents | Yes | No |
| `.sandbox/docker`: anything | No | No |

So the agent in a sandbox can write a skill for all later work with this provider. It is there from the next turn. If the home has a skill with the same name, the one in the home counts.

**Why is the rest of the home read-only?** A session on the Worker follows the files in the home with all rights of the Worker. If a command in a sandbox could write there, it could give orders to the Worker. For the same reason, a Worker follows nothing below `.sandbox`.

Alice herself can change the files everywhere in her home, also in the Workspace tab of a session with a sandbox. Only `.sandbox` and the folder of this sandbox keep their name and place. She can read a skill that a sandbox wrote, and move it to `.github/skills` in her home. Then all her sessions use it. The portal makes a new copy for this and deletes the old file. With a simple rename, a program in the sandbox could keep the file open and change it later.

**The Worker and the portal treat `.sandbox` as foreign.** They follow no link in it, load nothing from it for a session on the Worker, and start no program there. So the portal shows no Git history for a repository below `.sandbox`, except in a session whose sandbox can run Git.

**This protects the Worker, but not her later sandboxes.** A hostile command can leave a skill in `.sandbox/aks`. Her next sandbox of this provider follows it. After work with code that she does not trust, she should look into this folder.

**Disks of the provider.** A provider can give a sandbox a disk of its own, for example for large builds. It keeps the disk when the pod stops, and deletes it when the sandbox is released. If one session leaves a Shared sandbox, the disk stays for the others. PilotSwarm does not know about this disk and does not show it.

```mermaid
sequenceDiagram
    participant S as PilotSwarm
    participant P as Provider
    participant K as Disk
    S->>P: acquire: first start
    P->>K: create the disk and connect it
    S->>P: stop: the sandbox was idle
    Note over K: the disk stays
    S->>P: acquire: next command
    P->>K: connect the same disk
    S->>P: stop: the session has ended
    S->>P: release: the sandbox is over
    P->>K: delete the disk
```

**Snapshots instead of a disk.** If the platform can take a snapshot and resume from it quickly, the provider needs no separate disk. It takes the snapshot at `stop`, resumes from it at the next `acquire`, and deletes it at `release`. Only the files may come back, not the old processes, because PilotSwarm has already recorded that they ended. The [provider guide](./provider-guide.md#files-that-stay-between-two-starts) describes both ways.

**Several sessions in one clone.** They can work there at the same time, for example an agent and its sub-agents. As on a Worker, they can then overwrite each other's changes, and PilotSwarm does not prevent this. Give each agent that works in parallel a clone or a Git worktree of its own.

A save in the portal is safer. It first checks that nobody changed the file after the person opened it.

### A host can ask for one writer per clone

Not every host can accept this freedom. Its repository service may allow only one writer in a clone, for example. Such a host can turn on the **clone lock**. Only one session can then change files in this clone, until all processes of its commands have ended. Everybody else, also a save in the portal, gets an error and can try again later.

The lock is off by default, because it also makes sub-agents wait for each other. The [implementation design](./internals.md#one-writer-per-clone) explains its rules, and the [provider guide](./provider-guide.md#one-writer-per-clone) shows how to turn it on.

## 8. Tools, identity and network

The Worker decides where each tool runs when the session opens, and not during the call:

```mermaid
flowchart TB
    model["Model"] --> worker["Worker"]
    worker -->|"shell, files, MCP calls,<br/>agent tools, scripts"| sandbox["Pod"]
    worker --> platform["PilotSwarm tools:<br/>facts, timers, sub-agents"]
    sandbox -->|"identity from<br/>the provider"| svc["Services that<br/>the host allows"]
    sandbox -->|"network rules<br/>of the provider"| net["Addresses that<br/>the host allows"]
    classDef model fill:#ddd6fe,stroke:#6d28d9,color:#1e293b
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class model model
    class worker,platform ps
    class sandbox host
    class svc,net data
```

**Tools in the pod.** The image of the pod contains the program that runs the tools, and the provider says which tools it has. A session gets a tool only if its settings allow it and the image has it. If a tool is missing, the agent is told, and the tool never runs on the Worker instead.

**Tools on the Worker.** Facts, artifacts, canvas, timers, sub-agents and Workflows belong to PilotSwarm itself. They need the database, so they stay on the Worker. To publish a file from the sandbox, the agent gives its path to `write_artifact`. In a mounted folder, the Worker reads the file itself. If the folder is only in the sandbox, the Worker asks the provider for the file, and wakes a sandbox that sleeps. This needs a provider with [`files`](./provider-reference.md#7a-files-the-own-folders-of-a-sandbox). `read_artifact` writes a file of up to 2 MB into such a folder with the shell tool of the agent.

**Why these tools need no sandbox.** PilotSwarm does not trust the model more here. A shell command can do anything, so the wall must stand around it. A PilotSwarm tool can do only a few fixed things, and its own code checks what the session may do. The tool takes the session from the running turn, and never from what the model writes. Suppose that Bob's agent was misled and tries to reach Alice:

- **Facts.** It cannot write or delete a fact of Alice's session, and it cannot read one that Alice's agent keeps for its own session.
- **Artifacts.** It can store a file only in its own session.
- **Timers.** It can set and cancel only the timer of its own session.
- **Sub-agents.** It can stop or redirect only sub-agents that it started itself.
- **Folders.** It can attach only folders that the folder provider allows for Bob.

Some things are common to the whole deployment on purpose, for example facts that an agent marks as shared. [Brain and hands](./brain-and-hands.md#7-version-1-boundaries-and-host-responsibilities) lists them. If a host adds a tool of its own to the Worker, this tool must make its own checks.

**MCP servers.** An MCP server of the Worker never runs for a session in a sandbox, because it would have the rights of the Worker. Instead, the provider says which MCP servers its image offers. A call to such a server goes through the program in the pod, like every other command. The server itself can run in the pod or somewhere else.

**Workflow scripts.** A script of a Workflow step runs in the pod. If its Worker is lost, the script starts again from the beginning, with at most three attempts in all. A new attempt starts only when all commands of the older one have ended.

**Identity and network.** PilotSwarm builds no walls. The provider decides which identity a pod has and what it can reach, and describes both in the text `accessSummary`. PilotSwarm shows this text to people and compares it at each start. If it has changed, the existing sandbox does not start again, and the person needs a new session or a new Shared sandbox. The comparison looks only at the text. It cannot prove that a wall is there.

### Who can talk to whom

A command of an agent can be hostile, so everything in a pod counts as not trusted. This picture shows each connection around a pod, and each arrow starts at the side that opens the connection. This is how we recommend to build it:

<picture><source media="(prefers-color-scheme: dark)" srcset="./images/connections-dark.svg"><source media="(prefers-color-scheme: light)" srcset="./images/connections-light.svg"><img src="./images/connections-light.svg" alt="Who can talk to whom. The Worker or portal with the provider is trusted. It writes records to PostgreSQL (1), starts and stops pods through the cluster API (2), and sends commands to the tool program in a pod (3). The trust boundary runs around the pod. The pod reaches only the folders of its sandbox (4) and allowed addresses (5)." width="520"></picture>

| Connection | What keeps it safe |
|---|---|
| 1. Worker or portal to PostgreSQL | The pod has no login for it and no way to it |
| 2. Provider to the cluster API, the **control plane** | The provider checks the certificate of the cluster. The cluster checks the identity of the Worker, which needs rights only in the namespace of the sandboxes |
| 3. Provider to the pod, the **data plane** | Both sides show a certificate. The provider accepts only the one of this pod. The pod accepts only callers of this deployment |
| 4. Pod to its folders | The provider mounts only the approved folders of this sandbox, for reading or for writing |
| 5. Pod to the network | Network rules close everything except name lookups and a proxy. The proxy lets only allowed addresses through |

**The data plane needs a proof from both sides, because it carries the commands.** Each side shows a **certificate**. It says who somebody is, and only its owner has the secret key that belongs to it. The certificate of the side that opens the connection is called a **client certificate**.

- **The pod proves who it is.** Suppose that Ana's pod is gone, and Ben's new pod gets its address. A Worker that still knows the old address connects. It sees the certificate of Ben's pod, and not the one in the record of Ana's pod. So it ends the connection before it sends a command.
- **The Worker proves who it is.** Suppose that a program in another pod, or a command in Ana's own pod, connects to the tool program and wants to give orders. It has no client certificate of this deployment, so the tool program refuses it.

**These proofs show who is connected, and not that an answer is true.** Commands usually run as the same user as the tool program. A hostile command can end the tool program, take its place and invent answers. It can reach the sessions of this sandbox and everybody who uses its folders. It can also leave [a skill for later sandboxes](#7-files), and do what the identity of the pod may do. Two rules follow:

- **Put no key into a pod that opens more than this pod.** It needs none for PostgreSQL, a Worker, the cluster or another pod.
- **Put no work into one Shared sandbox that must be kept apart.**

**No pod needs a way to a Worker.** Its answers come back on the connection that the Worker opened. A Workflow script sends its requests for PilotSwarm tools the same way, and the Worker checks each one.

**Who builds this?** PilotSwarm's own code opens only connection 1. It calls the provider as a module in the same process. This can be a Worker, the portal or a management server. So the provider [is trusted code](#9-how-a-provider-is-connected). The provider opens 2 and 3. Connection 2 speaks the API of the cluster, and connection 3 a small RPC protocol that the provider brings. The host builds the walls around 4 and 5. PilotSwarm cannot check them. So test from inside a pod that no closed address answers.

The [implementation design](./internals.md#12-how-a-worker-and-a-pod-know-each-other) follows one command over the data plane. The [provider guide](./provider-guide.md#both-sides-prove-who-they-are) has the code for both proofs.

## 9. How a provider is connected

A provider runs inside every Worker and the portal, so its code must be as trusted as PilotSwarm itself. Only the pods run elsewhere. A Worker loads it from its own start file or through `PILOTSWARM_EXTENSION_MODULES`, and the portal gets it through `startServer`. It must be registered before the start, because later registrations are refused.

```mermaid
sequenceDiagram
    participant H as Start file
    participant V as Provider
    participant S as PilotSwarm
    participant D as PostgreSQL
    H->>V: create it with the settings of the host
    H->>S: register the provider
    H->>S: start
    S->>D: bring the tables up to date
    S->>V: init, with a store for its records
    V-->>S: ready
    S->>D: take work
```

**There is no wall between PilotSwarm and a provider.** Both run in one process, so a provider can read every secret of the Worker and of the portal. Review its code like the code of PilotSwarm, and ship it in the same image. PilotSwarm protects you from the mistakes of a provider, but not from a hostile one:

- **Only the operator can add a provider.** No user, agent or package can add or replace one.
- **A call brings only what the provider needs.** These are the IDs of the sandbox, the session and the owner, the names of the folders, and the command. PilotSwarm passes no login for the database or the model.
- **PilotSwarm checks the answers.** They must have the right form and come in time. A result must belong to the right call, pod and epoch.
- **Some answers it must believe.** It cannot check that a pod has stopped, or that the walls exist which `accessSummary` describes.

**If the provider cannot start.** An error while its module loads stops the Worker, and the message names the module. If `init` fails or takes longer than 30 seconds, the Worker still serves all sessions that do not need this provider. Commands that need it fail with `PROVIDER_UNAVAILABLE`. A later command makes PilotSwarm try `init` again.

**A store for the provider.** A provider must remember things, for example which disk belongs to which sandbox. PilotSwarm gives each provider a small key-value store of its own in PostgreSQL. All Workers and portals see the same records. It has locks that expire. A write can also require that nobody changed the record since it was read.

**New versions of a provider.** PilotSwarm does not know what a provider stores or starts, so each provider looks after its own versions. Two things change most often:

- **The image or the tools.** The profile then needs a new `revision`. A pod that runs keeps the old one. The next start takes the one that the provider lists then, if it is compatible.
- **The records in the store.** A sandbox can sleep for weeks, so the new code must still read the old records. It writes them back in the new form.

If Workers are replaced one after another, old and new code run at the same time. So every Worker must first be able to read the new form, and only then may one of them write it. The [provider guide](./provider-guide.md#change-your-provider-later) walks through both with an example.

**Removing a provider.** Release all its sandboxes first. Without the provider, nobody can stop their pods or delete their disks, and their sessions can run no more commands.

## 10. Limits of version 1

| Topic | Limit |
|---|---|
| **Isolation** | It is only as strong as the platform. Containers share the kernel of their machine, virtual machines do not |
| **Background commands** | On a Worker, the turn normally waits for such a command, and the agent gets a message when it ends. In a sandbox, the agent must ask for the result itself. In return, the command can go on when the Worker is lost |
| **After a failure** | The agent sees the newest 20 calls at most, some without a known end. It can still order a command again |
| **Records** | PostgreSQL keeps the record of each call, mostly with its input and result, also after the session was deleted |
| **Number of sandboxes** | PilotSwarm sets no limit. The provider must do this |
| **Upgrades** | If a version changes sandboxes or their clean-up, stop all old Workers, portals, management servers and MCP processes before the first new Worker starts |

The [user guide](./user-guide.md#version-1-limits) lists what this means for the people who use a sandbox.

## 11. Where to find it in the code

All paths are in `packages/sdk`:

| Part | File |
|---|---|
| Interface for providers, error codes, limits | `src/tools-sandbox.ts` |
| Recording, sending and finding commands | `src/tools-sandbox-journal.ts` (`ToolsSandboxDispatcher`) |
| Tables, states and locks | `src/cms.ts` (`PgSessionCatalog`) |
| Clean-up pass and its queue | `src/tools-sandbox-cleanup-pass.ts`, `src/tools-sandbox-cleanup.ts` |
| Cleanup Workflow and Sandbox Manager | `plugins/mgmt/workflows/tools-sandbox-cleanup`, `plugins/mgmt/agents/sandbox-manager.agent.md` |
| Actions of people, such as Restart | `src/tools-sandbox-management.ts` |
| Loading a provider and calling `init` | `src/null-tools-sandbox.ts`, `src/extension-modules.ts` |
| Store for the provider | `src/extension-storage.ts` |
