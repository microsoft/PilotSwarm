# Tool sandboxes: product spec

PilotSwarm can run the commands of an agent in a **tool sandbox**. This is a container or a virtual machine of its own, apart from the Worker that serves everybody. This page explains when a deployment needs sandboxes, what the different people get, where sandboxes can run, and what PilotSwarm guarantees.

**PilotSwarm does not ship a provider for a cluster.** A provider is the code that creates, stops and removes sandboxes on one platform. PilotSwarm brings the interface, a test suite, the user interface, the bookkeeping and the clean-up, and the host brings the provider. The [AKS examples](./aks-examples.md) show everything that a provider has to create on Azure Kubernetes Service.

See also: [Brain and hands](./brain-and-hands.md) for the idea, the [user guide](./user-guide.md), and the [operator guide](./operator-guide.md).

## 1. Why a deployment needs sandboxes

Without a sandbox, an agent runs its commands on the Worker. That can be fine for one person running trusted code, but it becomes a problem when several people share a deployment.

Suppose Ana asks her agent to test a project while Ben works in another session on the same Worker. The work starts with `npm install`. A script in one of the packages can now read whatever the Worker can read, including its database login and its model keys. Then the tests use every processor, so Ben's session becomes slow. And if the operator replaces the Worker in the meantime, the tests die with it.

```mermaid
flowchart TB
    subgraph after["With a Tool Sandbox"]
        direction TB
        a2["Ana"] --> w2["Shared Worker:<br/>turns and platform tools"]
        b2["Ben"] --> w2
        w2 -->|"commands"| s2["Ana Sandbox:<br/>npm install, tests"]
        s2 --> f2["Ana folders;<br/>no Worker keys"]
    end
    subgraph before["Without a sandbox"]
        direction TB
        a1["Ana"] --> w1["Shared Worker:<br/>turns and shell commands"]
        b1["Ben"] --> w1
        w1 --> k1["Commands share CPU<br/>and read Worker keys"]
    end
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    classDef closed fill:#fee2e2,stroke:#dc2626,color:#1e293b
    class a1,b1,a2,b2 person
    class w1,w2 ps
    class s2,f2 host
    class k1 closed
```

In this example, the operator keeps Worker keys out of the sandbox and runs the tests on separate machines. If the Worker is replaced on the same version, the tests can continue. The next Worker asks how they ended instead of starting them again.

You need sandboxes if at least one of these is true:

- Several people share one deployment.
- Agents run code that nobody has checked, such as new packages or pull requests from outside.
- Builds or tests run so long that a Worker can be replaced in the meantime.
- People need another operating system, such as Windows.

If your agents run no commands, you do not need a tool sandbox. If you work alone with trusted code, the Worker may be enough.

## 2. Who does what

```mermaid
flowchart TB
    author["Provider author"] -->|"writes"| provider["ToolsSandboxProvider"]
    operator["Cluster operator"] -->|"configures"| profiles["Profiles"]
    provider -->|"publishes"| profiles
    profiles -->|"shown to"| owner["Session owner"]
    owner -->|"selects"| session["Managed session"]
    session -->|"dispatches to"| box["Tool Sandbox"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    classDef provider fill:#ddd6fe,stroke:#6d28d9,color:#1e293b
    class author,operator,owner person
    class session ps
    class provider provider
    class profiles,box host
```

**The author of a provider** writes the code that creates, stops and removes sandboxes on one platform. In a small team, the operator often does this too. PilotSwarm includes a [conformance test suite](./provider-reference.md#running-the-contract-conformance-suite) (`pilotswarm-sdk/testing`) to check that a provider keeps its contract.

**The operator** decides which **profiles** exist. A profile is one kind of sandbox, with its image, its size, its network and its identity. The operator also decides who may use sandboxes and what the default is.

**The session owner** can accept the default, choose a Dedicated profile, or join an existing Shared sandbox. Restarting a Shared sandbox ends running commands for all its sessions.

**The agent** runs its commands in the sandbox, but it cannot choose or change the place. PilotSwarm tells it what it needs to know, for example that the sandbox has restarted.

## 3. How a session uses a sandbox

### Worker, Dedicated or Shared

A session gets its place when it is created and keeps it until its end.

```mermaid
flowchart LR
    s1["Session 1"] -->|"Worker"| wk["Shared Worker"]
    s2["Session 2"] -->|"Dedicated"| d2["Dedicated sandbox"]
    s3["Session 3"] -->|"Shared"| sh["Shared sandbox: web"]
    s4["Session 4"] -->|"Shared"| sh
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class s1,s2,s3,s4 person
    class wk ps
    class d2,sh host
```

- **Worker** means no sandbox. Commands run on the Worker as before.
- **Dedicated** gives one session a sandbox of its own, which ends with the session.
- **Shared** is a named sandbox that several sessions of one person use together, for example when three agents work on one checkout.

A session with a sandbox never falls back to the Worker. If its sandbox cannot start, the command fails and says why. Otherwise, a person could believe that unknown code runs in a sandbox while it runs beside everybody else's session.

In the portal, the place is a tab in the dialog for a new session. For each profile, it shows when to choose it and what to expect.

<img src="./images/create-session.jpg" alt="The tab Sandbox of the dialog for a new session, with the details of one profile">

Sandboxes stay off until an administrator or the user turns them on. While they are off, a request for a sandbox fails and a request without a choice gets the Worker. With sandboxes on, a client that names no place gets the person's default, then the deployment default, then the Worker if neither is set. If the selected sandbox is unavailable, the request fails. A client that needs a sandbox should always ask for one.

### The life of a sandbox

A new session starts no sandbox compute just for chatting. The first command that needs a stopped sandbox starts it. After that, the sandbox stays on for the next commands.

```mermaid
stateDiagram-v2
    [*] --> Stopped: created
    Stopped --> Running: command
    Running --> Stopped: idle, stop, restart, loss
    Stopped --> Released: ended or deleted
    Released --> [*]
```

If the profile has an idle time, PilotSwarm stops unused compute after that interval. A sandbox is idle when no command runs in it, not even one in the background. A long build therefore keeps it awake, also when the tool call returned early. The idle time starts when PilotSwarm sees that the build has ended, usually some seconds later. A program that a command leaves running counts too, as long as the provider still reports it as running.

The next command that needs the sandbox starts it again. Stopping compute ends all its programs and removes its temporary files. Session folders stay. When a Dedicated session ends, its sandbox is removed for good.

This Dedicated session stops its sandbox after 30 idle minutes. Editing session files in the portal does not start it again.

```mermaid
flowchart TB
    t1["09:00 Ana creates Dedicated session; Stopped"]
    t2["09:01 First command starts pod in seconds"]
    t3["09:20 Same-version Worker restart; tests continue"]
    t4["09:25 New Worker collects the result"]
    t5["10:30 30m after last activity, pod stops"]
    t6["11:30 Portal file edits leave the sandbox stopped"]
    t7["13:00 Next command starts fresh pod"]
    t8["17:00 Session ends; the sandbox is released"]
    t1 --> t2 --> t3 --> t4 --> t5 --> t6 --> t7 --> t8
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef off fill:#e2e8f0,stroke:#475569,color:#1e293b
    class t2,t3,t4,t7 host
    class t1,t5,t6,t8 off
```

**An idle session can be expensive.** A session does not end when people stop writing. It stays until somebody marks it as done, cancels it or deletes it. The profile decides what its sandbox costs until then:

- **Without an idle time,** the whole sandbox runs on, with all its processors and its memory.
- **With an idle time and a disk,** the compute stops, but the disk stays.

For example, a profile stops its sandboxes after 30 idle minutes, and gives each one a disk of 100 GB for build caches. Ana starts ten Dedicated sessions in a week and ends none of them. At the weekend, no sandbox runs, but the deployment still pays for ten disks, 1,000 GB in all. They go when she ends or deletes the sessions. The disk of a Shared sandbox goes only when she deletes the sandbox itself.

### Files

The sandbox, the Worker and the portal use the same live folders. The owner can read and save files in those folders even while the sandbox is stopped. The session reports missing folders and works without those it does not need.

In a person's home, a sandbox can write only in the folder of its provider, for example `.sandbox/aks`. It can keep skills and agents there. Ana's agent writes a skill for her release checks once, and all her later AKS sandboxes have it. Her sessions on the Worker do not load it until she moves it to her home herself ([User guide](./user-guide.md#your-home-folder-and-the-folder-sandbox)).

Several sessions can work in one clone at the same time. As on a Worker, they can then overwrite each other's changes, so give each agent its own clone or Git worktree. A host can also switch on the **clone lock**, which lets only one session write in a clone at a time.

## 4. What the agent notices

The agent can use the shell, editing tools, MCP servers and Workflow scripts that its sandbox supports and its session permits. It cannot use the MCP servers of the Worker, and a tool that is missing in the sandbox never runs on the Worker instead. PilotSwarm tools for facts, artifacts and timers stay on the Worker. This is safe, because their own code checks what the session may do.

```mermaid
flowchart LR
    agent["Agent"] -->|"shell, edits, search"| box["Tool Sandbox"]
    agent -->|"approved host tools and MCP tools"| box
    agent -->|"facts, artifacts, timers, spawn"| worker["Shared Worker"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class agent person
    class worker ps
    class box host
```

Three things are different, and PilotSwarm tells the agent about each of them:

- **The sandbox was restarted.** Programs and temporary files are gone.
- **The Worker was replaced during a turn.** When the turn resumes, the agent sees a summary of recent calls and their known results.
- **The machine of the sandbox was lost.** A command may have changed files even if no result came back. Check what it did before running it again.

PilotSwarm does not resend a recorded sandbox call. An agent can ask again, and an interrupted Workflow script can start from the top, with at most three attempts in all. Write scripts so they can repeat a step without making the same change twice.

## 5. Profiles

A profile tells people what they get, while the technical details stay inside the provider.

```mermaid
flowchart LR
    own["Provider-private:<br/>image, CPU/RAM, VNet,<br/>identity, node pool"] -->|"provisions"| box["Tool Sandbox"]
    told["PilotSwarm-visible:<br/>label, disclosures, idle time,<br/>modes, programs"] -->|"shown to"| people["Owner and agent"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class own,box host
    class told ps
    class people person
```

```js
{
  profileId: "linux",
  revision: "2026-12-01",
  label: "Linux",
  whenToChoose: "For Linux builds and tests.",
  whatToExpect: [
    "The first command takes about 5 seconds. Files in /tmp are gone after a stop.",
    "Stops after 30 idle minutes. Reaches only the package registries.",
  ],
  accessSummary: "Linux container on a machine for sandboxes. Reaches only package registries.",
  agentInstructions: "Build in /tmp. Copy results you need to a session folder before the sandbox stops.",
  programs: ["git", "node", "python3"],
  modes: ["dedicated", "shared"],
  supportsBackground: true,
  idleTimeoutSeconds: 1800,
  available: true,
}
```

The profile tells the person what a sandbox can reach before they choose where the session runs.

If an operator changes the image or programs, the profile needs a new `revision`. A stopped sandbox can take a compatible revision at its next start. If the network, the identity or the isolation changes, the access summary must change too. An old sandbox then does not start again, and people need a new session or a new Shared sandbox. The provider must enforce the limits it describes.

## 6. Topologies: where sandboxes run

This section shows what PilotSwarm supports, with some examples. It does not show what you will find in your deployment. There, the operator decides which kinds of sandboxes exist, and people see only the profiles that the operator has set up.

The provider decides where sandboxes run, and so it also decides how well they are separated from each other and from PilotSwarm.

### How to read the drawings

```mermaid
flowchart TB
    subgraph process["Worker, portal, or management"]
        core["PilotSwarm core"] -->|"invokes"| p["ToolsSandboxProvider"]
    end
    p -->|"1: pod lifecycle"| api["Cluster API"]
    p -->|"2: tool calls"| s["Tool Sandbox"]
    core -->|"3: state"| db[("PostgreSQL")]
    s -.->|"4: mounts"| f[("Folders allowed for this sandbox")]
    core -.->|"4: mounts"| f
    s -->|"5: egress"| web["Registries, Git"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef provider fill:#ddd6fe,stroke:#6d28d9,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef closeddb fill:#93c5fd,stroke:#dc2626,color:#1e293b,stroke-width:4px
    classDef closedapi fill:#e2e8f0,stroke:#dc2626,color:#1e293b,stroke-width:4px
    class core ps
    class p provider
    class s host
    class f,web data
    class db closeddb
    class api closedapi
```

Blue marks PilotSwarm and its database. Purple marks the provider, green marks sandbox infrastructure, and yellow marks folders or allowed network destinations. A red border marks what a sandbox must never reach. The provider runs inside each Worker, the portal and any separate management server that handles sandbox requests.

On a cluster, the host must close four ways out of a sandbox:

1. The way to the database and to the keys of the Workers.
2. The way to the API of the cluster. A sandbox gets no token for it.
3. The way to other sandboxes.
4. The way to the [metadata service of the machine](https://learn.microsoft.com/en-us/azure/aks/imds-restriction), which can hand out the identity of the machine.

Network policies restrict traffic only if the cluster has an [engine that enforces them](https://kubernetes.io/docs/concepts/services-networking/network-policies/). Keep Worker keys out of the sandbox and mount only the folders approved for that sandbox. [Rules for host names](https://learn.microsoft.com/en-us/azure/aks/container-network-security-fqdn-filtering-concepts) allow the addresses those names resolve to. To allow only specific websites, send web traffic through a proxy that checks each request.

### One machine

```mermaid
flowchart TB
    subgraph machine["Single host and OS user"]
        w["Worker + test provider"] -->|"commands"| p1["Child process 1"]
        w -->|"commands"| p2["Child process 2"]
        f[("Local folders")]
        p1 -.-> f
        p2 -.-> f
    end
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class w ps
    class p1,p2 host
    class f data
```

The repository contains a small test provider that starts each sandbox as a process on the same machine. It separates nothing, because these processes run as the same user as the Worker. Use it only for trusted local tests, even when no person starts the job. People see it only if an operator turns it on.

### Stock AKS in the same cluster

```mermaid
flowchart TB
    subgraph cluster["Single AKS cluster"]
        w["Workers, portal, provider"] -->|"pods"| api["Kubernetes API"]
        w -->|"commands"| ana["Ana pod (linux pool)"]
        w -->|"commands"| ben["Ben pod (linux pool)"]
    end
    db[("PostgreSQL")]
    fa[("Ana folders")]
    fb[("Ben folders")]
    w -->|"state"| db
    ana -.-> fa
    ben -.-> fb
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef closeddb fill:#93c5fd,stroke:#dc2626,color:#1e293b,stroke-width:4px
    classDef closedapi fill:#e2e8f0,stroke:#dc2626,color:#1e293b,stroke-width:4px
    class w ps
    class ana,ben host
    class fa,fb data
    class db closeddb
    class api closedapi
```

In this setup, sandbox pods run on [machines reserved for them](https://learn.microsoft.com/en-us/azure/aks/use-node-taints), away from the Workers. They do not compete for the Workers' processors. Pods on the same sandbox machine still share one Linux kernel. Code that breaks out of its container is then on a machine in the same cluster as the Workers. Choose this for a team that trusts the code it runs.

### Stock AKS in a cluster of its own

```mermaid
flowchart TB
    subgraph one["Cluster 1: PilotSwarm"]
        w["Workers, portal, provider"]
    end
    db[("PostgreSQL")]
    subgraph two["Cluster 2: Sandboxes"]
        api["Cluster 2 API"]
        gw["Internal LB + gateway"] --> ana["Ana pod"]
        gw --> ben["Ben pod"]
    end
    fa[("Ana folders")]
    fb[("Ben folders")]
    w -->|"state"| db
    w -->|"pods"| api
    w -->|"commands"| gw
    ana -.-> fa
    ben -.-> fb
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef closeddb fill:#93c5fd,stroke:#dc2626,color:#1e293b,stroke-width:4px
    classDef closedapi fill:#e2e8f0,stroke:#dc2626,color:#1e293b,stroke-width:4px
    class w ps
    class gw,ana,ben host
    class fa,fb data
    class db closeddb
    class api closedapi
```

Keep the Workers and their keys in the first cluster, and block database access from the second. Sandbox pods on the same machine still share a kernel. Choose this when several teams trust their code but want it outside the Worker cluster. You pay for a second cluster and need a private connection for commands. For example, put a gateway behind an [internal load balancer](https://learn.microsoft.com/en-us/azure/aks/internal-lb) and have it check who sends each command.

### AKS with Kata

```mermaid
flowchart TB
    w["Workers, portal, provider"]
    subgraph machine["Azure Linux kata host"]
        subgraph vm1["Kata microVM 1"]
            ana["Ana pod"] --> k1["Guest kernel 1"]
        end
        subgraph vm2["Kata microVM 2"]
            ben["Ben pod"] --> k2["Guest kernel 2"]
        end
        host["Host kernel"]
    end
    fa[("Ana folders")]
    fb[("Ben folders")]
    w -->|"commands"| ana
    w -->|"commands"| ben
    k1 -.-> fa
    k2 -.-> fb
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef closedapi fill:#e2e8f0,stroke:#dc2626,color:#1e293b,stroke-width:4px
    class w ps
    class ana,ben,k1,k2 host
    class fa,fb data
    class host closedapi
```

With [Pod Sandboxing](https://learn.microsoft.com/en-us/azure/aks/concepts-pod-sandboxing), AKS starts each sandbox pod in a small virtual machine with its own kernel. Choose this for untrusted code. The virtual machine protects the host kernel, not your network, files or credentials. Close the four ways out and keep release credentials and release checkouts away from untrusted builds. In the AKS example, each pod reserves [600 MiB on the host](https://learn.microsoft.com/en-us/azure/aks/considerations-pod-sandboxing) beyond its guest memory. File locks did not work across sandboxes in our tests, so give each agent its own worktree.

### AKS with Windows

```mermaid
flowchart TB
    subgraph cluster["Single AKS cluster"]
        w["Linux Workers + provider"] -->|"commands"| ana["Ana Linux pod"]
        w -->|"commands"| wei["Wei Windows pod"]
    end
    nfs[("Ana NFS")]
    smb[("Wei SMB")]
    ana -.-> nfs
    wei -.-> smb
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class w ps
    class ana,wei host
    class nfs,smb data
```

Windows pods run on Windows machines beside the Linux Workers, for example for .NET Framework or MSBuild, and use folders over SMB. AKS does not offer Kata for Windows, and [Windows containers](https://kubernetes.io/docs/concepts/windows/intro/) on one machine share its kernel. **No Windows topology on this page is safe for hostile code.** Before accepting commands, verify that the Windows pods cannot reach the machine's metadata service or the other blocked destinations. The Git pane of the portal does not work with a Windows sandbox.

### Several profiles in one deployment

```mermaid
flowchart LR
    ana["Ana: Linux builds"] -->|"linux"| p["ToolsSandboxProvider"]
    ben["Ben: external PRs"] -->|"kata"| p
    wei["Wei: .NET Framework"] -->|"windows"| p
    p --> l["linux pool"]
    p --> k["kata pool"]
    p --> n["win pool"]
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    classDef provider fill:#ddd6fe,stroke:#6d28d9,color:#1e293b
    class ana,ben,wei person
    class p provider
    class l,k,n host
```

One deployment can offer several of these kinds side by side, so that each session gets the separation it needs. An idle sandbox pool can [scale down to zero](https://learn.microsoft.com/en-us/azure/aks/scale-cluster) if the operator enables it. The first command may then wait several minutes for a new machine. Tell people about this wait in the profile.

### Storage

```mermaid
flowchart TB
    subgraph c["Loopback file"]
        direction TB
        s3["Sandbox"] --> img[("Disk image")]
        s3 -.-> f3[("Folders")]
    end
    subgraph b["Sandbox PVC"]
        direction TB
        s2["Sandbox"] --> d2[("PVC")]
        s2 -.-> f2[("Folders")]
    end
    subgraph a["Folders only"]
        direction TB
        s1["Sandbox"] -.-> f1[("Folders")]
    end
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class s1,s2,s3 host
    class f1,f2,f3,d2,img data
```

The folders of a session usually are network storage, which is slow when a build writes many small files. The agent can build in `/tmp` instead, or the profile can offer a disk for each sandbox.

| Storage | After a stop | When the sandbox is removed | Good for |
|---|---|---|---|
| Folders of the session | Stay | Follow the host's retention rules | Source code and results |
| `/tmp` | Gone | Gone | Short builds |
| A disk for each sandbox | Stays | Deleted | Build caches for several days |
| An image file as a disk | Stays | Deleted | The same, without a disk for each sandbox |

A disk costs money until its sandbox is removed, even while the sandbox is stopped. Before mounting a disk or image in another pod, confirm the old pod can no longer write to it.

If a platform can take a snapshot and resume quickly, the provider can keep files in snapshots instead of a separate disk. Only the files may come back, not the old processes.

### Other platforms

These platforms are candidates. We have not tested them with PilotSwarm:

- [Azure Container Apps sandboxes](https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-overview)
- [Serverless sandboxes in Azure Container Instances](https://learn.microsoft.com/en-us/azure/container-instances/container-instances-ai-sandboxes) (preview)
- [gVisor](https://gvisor.dev/docs/) on Kubernetes
- [Kata Containers](https://katacontainers.io/) on your own Kubernetes

A platform must support at least these four things:

- Start a sandbox, and prove that it has ended.
- Keep a command running after a Worker disconnects, and keep its result for the next Worker.
- Mount the live folders of a session.
- Accept calls from every Worker.

For either serverless platform, first check that its provider can mount the same live folders the Worker and portal use.

### Choosing a topology

Answer these questions from top to bottom, and stop at the first yes:

1. **Do you only test a provider with code that you trust?** Use one machine.
2. **Do people need Windows?** Use AKS with Windows, but only for trusted code. These profiles are not safe for hostile code.
3. **Does somebody run code that nobody has checked?** Use AKS with Kata, best in a cluster of its own.
4. **Should trusted code run outside the cluster of the Workers?** Use stock AKS in a cluster of its own.
5. **None of these?** Use stock AKS in the same cluster.

One deployment can offer several of them [side by side](#several-profiles-in-one-deployment).

| Topology | What separates two sandboxes | First command | Good for |
|---|---|---|---|
| One machine | Nothing | At once | Trusted local provider tests |
| Stock AKS, same cluster | A Linux container | About 5 s | One team that trusts its code |
| Stock AKS, own cluster | A Linux container | About 5 s | Trusted code outside the Worker cluster |
| AKS with Kata | A virtual machine | About 10 s | Code that nobody has checked |
| AKS with Windows | A Windows container | About 25 s | Trusted code for .NET Framework |

We measured the AKS times in December 2026 with images that were already on the machine. A new machine or an image download can add minutes.

## 7. What PilotSwarm guarantees

The [formal model](../formal/tools-sandbox/promises.md) checks these rules. They depend on the provider following its contract.

1. A sandbox command never falls back to the Worker.
2. PilotSwarm records each sandbox call before sending it, and never resends that call.
3. Replacing a Worker on the same version does not itself stop a turn's commands.
4. Your next message does not wait for a command from an earlier turn.
5. A Stop request survives a temporary loss of contact with the sandbox.
6. If a command may still write, PilotSwarm does not tell the agent it has ended.
7. For active sessions, unanswered calls and known running writes prevent idle stop unless cancellation was requested.
8. A sandbox's private disk survives a compute stop, but not permanent removal.
9. PilotSwarm retries clean-up until the provider confirms release.

## 8. What a host must do, and the limits of version 1

A host needs these five things before people can use sandboxes safely:

| What | Why |
|---|---|
| The same provider in every Worker, portal and management server that handles sandbox requests | It creates and removes sandboxes; a program inside each sandbox runs commands and keeps their results |
| A folder service that supports sandboxes ([example](../../packages/sdk/examples/repo-workspaces/README.md)) | It identifies the folders the provider may mount for this sandbox |
| The four closed ways out of a sandbox | They protect keys, data and other people |
| Management agents enabled and a model they may use | Both are needed to start the Sandbox Manager for the first time. Check that clean-up runs. |
| Sign-in and ownership checks (`AUTHZ_ENFORCE_OWNERSHIP=true`) | With ownership checks off, another signed-in person can direct the agent in your private session |

Version 1 has these limits:

- PilotSwarm sets no sandbox limit per person. Enforce the limits you need in the provider or on the platform.
- An administrator can set a default, but people can still choose the Worker. If sandboxes are mandatory, the host must refuse other sessions itself.
- A session cannot move to another sandbox, and a Shared sandbox belongs to one person.
- Unlike on a Worker, the agent gets no message when a background command ends, and the turn does not wait for it.
- Stop all PilotSwarm Workers and host processes before an upgrade that changes sandboxes or their clean-up. The [operator guide](./operator-guide.md) describes the steps.
