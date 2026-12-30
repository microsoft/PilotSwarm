# Internals: tool sandboxes

This page is for you if you change the code of tool sandboxes for the first time. Each part explains a problem, how the code solves it, and the **promise** that your change must not break.

Read [Brain and hands](./brain-and-hands.md) first for the idea, and [Tool sandboxes](./architecture.md) for the overview. The exact columns are in the [CMS schema](../architecture/internals/cms-schema.md#tool-sandboxes-migrations-0115-to-0128). The contract of a provider is in the [provider reference](./provider-reference.md).

## The main idea

A PilotSwarm Worker talks to the model. The commands of the agent run in another place, a **pod**: an isolated container or virtual machine. Each one can fail while the other goes on. A Worker can die during a one-hour build, and a pod can disappear before it reports a result.

The code therefore follows one principle: **write it down in PostgreSQL first, then do it.** Any Worker can read what was planned, ask the pod what happened, and continue from there.

No transaction stays open while the code calls a provider. If the answer does not come, the code repeats a start or a stop with the same ID. It never sends a recorded call a second time, but asks how it ended. The overview explains [this rule](./architecture.md#2-the-rule-for-every-step-outside-the-database) with its limits.

```mermaid
flowchart LR
    worker["Worker:<br/>talks to the model"] -->|"1. writes the plan"| db[("PostgreSQL")]
    worker -->|"2. sends the command"| pod["Pod:<br/>runs the command"]
    worker -->|"3. writes the result"| db
    next["Next Worker,<br/>if the first one dies"] -->|"reads the plan"| db
    next -->|"asks what happened"| pod
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    class worker,next ps
    class db data
    class pod host
```

**When the code reads the plan.** The orchestration of the session does not read it. Its code is replayed, so it must not look at rows that can have changed since. It only gives each turn a name, keeps this name when the turn is repeated, and hands it to the activity `runTurn`. The plan is read in activities, at three moments:

```text
1. A turn begins. Before the model starts, runTurn
      looks for calls of this session without a known end,
      asks the pod how each one ended,
      and tells the model what already ran.

2. A tool call runs. Inside runTurn, ToolsSandboxDispatcher
      writes the call, sends it, and writes the result.
      If the answer does not come, it asks the pod about this call.

3. The Cleanup run makes a pass. This is a system Workflow of its own. It
      reads the planned stops and releases, and carries them out.
      A turn that has stopped its own pod does this at once for its sandbox.
```

**What stops a Worker that was replaced.** Each connection to a pod has a number, the **epoch**, and the database knows the newest one. For example, Worker 1 has epoch 1 and hangs. Worker 2 takes over with epoch 2. Then Worker 1 wakes up and wants to run `git push`. The database refuses to write this call, because it already knows epoch 2. The pod also refuses every request with epoch 1. The functions in `cms.ts` make this check in the same short transaction that writes the row.

**A session on the Worker uses none of this.** Its tools run directly in the process of the Worker, without a row for each call and without a clean-up. A plan would not help there, because a command normally ends together with its Worker, and nobody could ask later how it ended. If the Worker dies, Duroxide repeats the turn as always, and the model can order the command again. Such a session has only its binding of the kind `null`, which says that it runs on the Worker.

You need nine words for the rest of this page:

- A **provider** is the code of the host that creates and ends the machines. PilotSwarm itself knows no cloud and no cluster.
- A **pod** is one such machine, whatever the provider uses for it. The code also calls it `allocation` or `compute`.
- A **sandbox** is a row in the database and not a machine. It stays while its pods come and go. Only in code such as `sandbox.lookup`, the word means the connection to its pod.
- A **Dedicated** sandbox belongs to one session. A **Shared** sandbox has a name, and several sessions of one person can join it.
- A **member** is one session in a sandbox. A session that was deleted and restored counts as a new member, because it has a new `lifetime_id`.
- A **channel** is the connection from a member to the pod. Each member has two: `agent` for its turns, and `control` for the portal.
- The **epoch** is the number of a channel. It rises when somebody else takes the channel, and everybody with an old number is refused.
- A **call** is one tool call that runs in a pod.
- A **clone lock** says which member may change files in a clone. It is off by default. In the database and in the code, it is called a writer lease.

## What Duroxide does here, and what it does not

Duroxide makes sure that the work of a session goes on when a Worker dies. It does not know that pods exist. If you know Duroxide, these questions come first.

**Is each tool call a step of Duroxide?** No. The whole turn is one activity, `runTurn`. In a replay, Duroxide takes the recorded result of this activity, and no model and no tool runs again. Only PilotSwarm knows the calls inside the turn, in the table `managed_tool_calls`.

**What if the activity runs a second time?** This happens when a Worker dies before Duroxide has its result:

```text
The second run looks for a saved result of this turn.

   There is one:
      Return it. No model starts.

   There is none:
      Ask the pod about the open calls.
      Start the model again, with a list of the calls that already ran.
```

**Does the lock of Duroxide stop the old Worker?** Not in the pod. When a Worker loses this lock, it stops its turn as soon as it notices. Its command goes on, and a Worker that hangs could still send one more. Only the channel prevents this. When the next Worker has taken it, the database refuses new calls of the old one, and the pod refuses its requests.

**Can a call arrive late, after the pod has said "not started"?** It can arrive, but it does not run. With this answer, the provider also promises to refuse the call from then on.

**Which version of the orchestration does this need?** Version 1.0.90, because it gives each turn its lasting name. Older versions stay registered, so a session in the middle of its work still replays with its own version. It moves to the new one at its next continue-as-new.

**Is it the same for sub-agents and Workflows?** Each one uses a channel, but not always one of its own:

- **A small task inside a turn** (the tool `task`) uses the turn and the channel of its parent.
- **A sub-agent** is a session of its own, with its own turns and its own channel. If its parent has a Dedicated sandbox, it gets a new one. If its parent is in a Shared sandbox, it joins this one, with the same owner and the same folders.
- **A script of a Workflow** has no turn. It uses the channel of the Workflow's session. If it must wait for the sandbox, a durable timer waits, so it blocks no Worker.

## 1. The way through the source files

A tool call passes four layers, and each one has a single job.

```mermaid
flowchart LR
    subgraph worker["Worker"]
        wm["session-manager.ts<br/>managed-session.ts"] --> wd["tools-sandbox-journal.ts<br/>ToolsSandboxDispatcher"]
    end
    subgraph portal["Portal"]
        pm["tools-sandbox-management.ts<br/>tools-sandbox-control.ts"] --> pd["tools-sandbox-journal.ts<br/>its own dispatcher"]
    end
    wd --> cat[("cms.ts<br/>rows and locks")]
    pd --> cat
    wd --> reg["null-tools-sandbox.ts<br/>provider registry"]
    pd --> reg
    reg --> prov["Provider of the host"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    class wm,wd,pm,pd,reg ps
    class cat data
    class prov host
```

All paths begin at `packages/sdk/src/`, unless a longer path is given.

- **The session.** `session-manager.ts` opens a session and replaces the handler of each sandbox tool. `managed-session.ts` runs a turn.
- **The dispatcher.** `ToolsSandboxDispatcher` in `tools-sandbox-journal.ts` is the centre of the code. It opens channels, records calls, sends them, and asks how they ended.
- **The catalog.** `cms.ts` changes the rows. Transactions on these tables belong here, so that you can check the lock order in one place.
- **The registry.** `null-tools-sandbox.ts` wraps each provider. It runs `init` first, limits the time for `init`, `listProfiles` and `getExecutorCapabilities`, and checks the answers. The dispatcher and the clean-up limit the time of all other calls. A fault in a provider therefore becomes a clear error.

`tools-sandbox.ts` holds the interface `ToolsSandboxProvider`, the error codes and the limits. It contains no code for the database or for sessions, because providers use this file.

The portal has a dispatcher of its own in `tools-sandbox-control.ts`, for Git and for canvas commands. `ToolsSandboxManagementService` in `tools-sandbox-management.ts` has the actions of a person, such as restart or delete.

## 2. What the database remembers

Any Worker must be able to continue the work of another one, so everything that the next one needs is in the database.

```mermaid
flowchart LR
    sessions["sessions"] -->|"one per lifetime"| bindings["session_sandbox_bindings"]
    sandboxes["tools_sandboxes"] -.->|"members"| bindings
    sandboxes -->|"one to many"| calls["managed_tool_calls"]
    sandboxes -->|"one to many"| leases["checkout_writer_leases"]
    sandboxes -->|"one to many"| cleanup["tools_sandbox_cleanup"]
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class sessions,bindings,sandboxes,calls,leases,cleanup data
```

| Table | What one row says |
|---|---|
| `tools_sandboxes` | This sandbox exists, has this owner, and has at most this one pod |
| `session_sandbox_bindings` | This session runs its commands here |
| `managed_tool_calls` | This call was ordered, and this is known about its end |
| `checkout_writer_leases` | This member may write in this clone (the **clone lock**) |
| `tools_sandbox_cleanup` | The provider must still end or release this |

The table `managed_tool_calls` is called the **journal** on this page.

Three details matter:

- **Every session has a binding.** If a new session comes without one, the trigger `trg_tools_sandbox_require_binding` writes one of the kind `null`: the session runs on the Worker.
- **The clean-up queue has no foreign key.** This is the table `tools_sandbox_cleanup`. A session can be deleted while its pod still runs, and the row that ends the pod must survive this.
- **A pod remembers its folders.** Its start writes them into `workspace_spec._pod`. Read them with `foldersOfPod`, because the folders of the session can have changed since.

**Promise:** a session never moves from a sandbox to the Worker by itself. Suppose that a session had a sandbox, and somebody restores it without its binding. The trigger then writes no `null`, but refuses the session. The same happens with a sub-agent whose parent has a sandbox. If a binding is missing later, the code refuses the session when it reads the binding.

## 3. One command from start to end

The agent calls `bash`, and its Dedicated sandbox is stopped. PilotSwarm must start a pod, run the command once, and lose neither of them if a process dies in between.

```mermaid
sequenceDiagram
    participant M as Model
    participant S as SessionManager
    participant D as Dispatcher
    participant C as Catalog
    participant P as Provider
    M->>S: bash
    S->>D: invoke()
    D->>C: beginToolsSandboxAcquire
    C-->>D: new allocation_id and epoch
    D->>P: acquire()
    P-->>D: handle with startId
    D->>C: completeToolsSandboxAcquire
    D->>C: recordManagedToolCallAndReserveWriters
    D->>P: sandbox.invoke()
    P-->>D: result
    D->>C: completeManagedToolCall
    D-->>S: result
    S-->>M: result
```

1. **The tool.** `wrapManagedTool` put its own handler in place of `bash` when the session opened. It gives the call an ID and passes it to the dispatcher.
2. **The channel.** `_acquireChannel` looks for an open channel with the same pod, epoch and tools, and with folders that still fit. If there is one, step 3 is not needed. In this example the sandbox is stopped, so there is none.
3. **The start.** `beginToolsSandboxAcquire` writes a new `allocation_id`, the name of the new pod, and a new epoch. It commits, and only then does the dispatcher call `acquire` on the provider. The answer is the open channel to the pod. `completeToolsSandboxAcquire` then writes that the pod runs.
4. **The record.** `recordManagedToolCallAndReserveWriters` checks once more that this Worker may still act. It then writes the call into the journal and takes the clone lock, if there is one.
5. **The send.** `_executeAttempt` calls `sandbox.invoke` once.
6. **The end.** `completeManagedToolCall` writes the result. Then the model gets it.

Step 3 writes into the database before the pod exists. If the Worker dies in between, the clean-up knows the name of the pod and can end it. If two Workers start the same sandbox at once, both get the same `allocation_id`, and the provider makes one pod from it.

**Promises:** PilotSwarm never asks for a pod that the database does not know. No recorded call is ever sent a second time, because a push or a deployment could then happen twice.

### When the answer does not come

A lost connection says nothing about the command: it may have run, or never arrived. The dispatcher therefore asks and does not send again: `_follow` calls `sandbox.lookup` until one answer decides.

The **`startId`** makes these answers safe. It names one start of the program that runs the tools in the pod. If that program starts again, it gets a new `startId` and has forgotten the older calls.

```text
Ask the pod about the call, with sandbox.lookup. It says:

   "finished"
      Write the result. Done.

   "still running", or no answer comes
      Wait a moment, then ask again.

   "not started", with the startId of the send
      This proves that nothing ran. Done.

   "not started", with another startId
      The program has started again and forgot the call, so this proves nothing.
      Write that the call was cut and that its end is unknown. Done.
```

Two errors also end the questions. `ALLOCATION_LOST` means that the pod is lost. The dispatcher reports this, and waits a limited time for the confirmed end of the pod. `STALE_EPOCH` means that another Worker has the channel, or that the pod was stopped. This Worker then leaves the row alone.

`readAnswer` turns an answer of the provider into facts, and `rowAfter` turns these facts into a change of the row. Both are in `tools-sandbox-journal.ts`. Put new cases there, so that every caller decides in the same way.

**Promise:** a missing answer proves nothing. Only an answer from the pod, or the confirmed end of the pod, proves that a command has ended.

## 4. The states of a sandbox and of a call

### A sandbox

The state is in `tools_sandboxes.compute_state`. Every change locks the row first, so one sandbox never has two different `allocation_id`s at the same time.

```mermaid
stateDiagram-v2
    [*] --> preparing: new Shared
    [*] --> stopped: new Dedicated
    preparing --> stopped: folders ready
    stopped --> starting: first command
    starting --> running: pod ready
    starting --> stopping: start refused or too old
    running --> stopping: stop, idle or lost
    stopping --> stopped: end confirmed
    preparing --> deleting: given up
    stopped --> deleting: delete
    starting --> deleting: delete
    running --> deleting: delete
    stopping --> deleting: delete
    deleting --> deleted: pod, members and folders done
```

`stopping` lasts until the provider confirms the end of the pod. A new pod cannot start before that, because the old one could still write into the same folders.

A Dedicated sandbox whose session has ended stays `stopped`, but gets a time in the column `over_at`. People read "released", and the code and the models say "over". It can never start again. The provider then gets `release`, and must delete its disk.

**Promise:** a sandbox has at most one pod. Never write `stopped` yourself, because only the confirmed end of the pod allows it.

### A call

A **call** is one use of a tool, for example one `bash` command. PilotSwarm writes one row for it into `managed_tool_calls`. The row must answer two questions, because a command can give its answer and still go on.

For example, the agent starts a build of ten minutes in the background. `bash` answers after one second, and the agent goes on with its work. The build, however, still runs in the pod and writes files:

```text
09:00:00  The call is written down and sent.
             Is there an answer?   No.
             Does something run?   Perhaps.

09:00:01  bash answers: "started".
             Is there an answer?   Yes.
             Does something run?   Yes, the build.

09:10:00  The build ends.
             Is there an answer?   Yes.
             Does something run?   No.
```

Each question has a column of its own.

**`status`: is there an answer for the agent?**

```text
pending     Not yet. Every call begins like this.
completed   Yes. An error of the command, such as exit code 1, is an answer too.
failed      No, and none will come. For example, the pod was lost.
cancelled   No, and none will come, because somebody ended the command.
```

**`job_tree_state`: does something of this call still run in the pod?** The "job tree" is the command together with all processes that it started.

```text
running     Yes, or perhaps. Every call begins like this, because nobody
            can rule it out after the call was sent.
exited      No. The pod has proved it, or the pod itself has ended.
unknown     Nobody can say. For example, the tool program in the pod
            started again and has forgotten the call.
```

The second column decides two things. While something runs, the pod is not idle, so PilotSwarm does not stop it. While something can still change files, the call keeps its clone lock.

#### When a call loses its content

One day after nobody needs it any more, the Cleanup run removes the arguments, the result and the pinned context of a call (`emptyToolsSandboxCalls`). They can hold source code and secrets, and they are most of the size. The row stays, with its key, its state, its times and its checksums. It has about 0.8 KB with its indexes.

The row must stay, because the same request can come again, for example after a lost answer. It then finds the row and starts nothing. It gets the old state and "Its result is no longer kept", with the code `OUTPUT_EXPIRED`. So does each other place that tells how a call ended (`wordsWithoutContent`). Nobody ever gets an empty result as a success. A call that never had a result keeps its words, because `outcome.end` stays.

A row is emptied when all four answers are yes:

| Question | Who needs the content before |
|---|---|
| Is the call over, with all its processes? | A late result |
| Is its result in a saved conversation for one day? | A turn that starts again, or a message that waits for its folder. The next model gets the list of what already ran |
| Does no clone lock name it? | The end of the lock reads the folders from the context |
| Is there no long output that the agent can still read? | The agent reads the rest from the pod |

The column `told_at` answers the second question. The Worker sets it after it saved the conversation of a turn that ended well. A turn that failed or was stopped does not set it. It names the lifetime of the session too, because a session that was deleted and restored has the same ID and starts its turns again. If nothing proves that the conversation is saved, for example with a session store that has no versions, nobody sets it, and the content stays with the session. A call of a Workflow step or of the portal has no turn and counts from its end. If its machine is gone and only the release proves the end, that moment is the end, and `told_at` gets it. `updated_at` stays then, because the idle stop reads it.

Only two kinds of rows are **deleted**, after they are emptied:

- **The calls of a deleted session.** Its day is over at once, and each row goes as soon as its command has ended. Nobody can use the keys again, because a session that is restored has a new lifetime.
- **Reads of the portal, such as Git status, 7 days after their content went.** An open Workspace tab makes about 3,000 of them in a day. This is safe only for them. Each look has a random ID of its own. A client repeats it within seconds, and each request has a time limit. So the Workspace tab brings no key back. **Another client must always use a fresh ID for a fresh look.** Once the row is deleted, PilotSwarm no longer guarantees the old answer for its ID. A change that a person makes in the portal, such as "Put them back", and a command of an agent stay until their session is deleted.

An older Worker or portal does not know the mark. During an update it can meet an emptied row only when a request comes again after more than a day. It starts nothing either. Its error then has no words: `CALL_OUTCOME_UNKNOWN` for a command that was cut, else `PROVIDER_UNAVAILABLE`.

Three rules hold for every change of these two columns:

- **The first end counts.** Two Workers can hear that the same call has ended. The first one writes it, and the second one changes nothing (`completeManagedToolCall`). There is one exception: PilotSwarm can close a call without knowing how it ended. If the pod reports a result later, this result is still written, once.
- **`exited` stays `exited`.** When it is proved that no process is left, nothing changes this value again (`updateManagedToolCallJobTreeState`).
- **Asking for the end is not the end.** A Stop writes its time into `cancel_requested_at`, but the processes can go on for some seconds. The value becomes `exited` only when the pod confirms their end, or when the pod itself has ended.

**Promise:** a command that can change files keeps its clone lock until `status` is no longer `pending` and `job_tree_state` is `exited`. Otherwise a second writer could start while the first one still changes files.

The model and the portal read the same words about the end of a call, because these words are only in `tools-sandbox-call-end.ts`.

## 5. When a Worker dies

### The next Worker takes over

A Worker can look dead and still live, for example behind a slow network. Two Workers could then control one pod. The **epoch** prevents this. It is a number for each channel, and it rises when another Worker takes the channel.

```mermaid
sequenceDiagram
    participant W1 as Worker 1
    participant C as Catalog
    participant P as Provider and pod
    participant W2 as Worker 2
    W1->>C: record the call (epoch 1)
    W1->>P: sandbox.invoke (epoch 1)
    Note over W1,P: Worker 1 stalls or dies, the command goes on
    W2->>C: beginToolsSandboxAcquire (reconcile, epoch 2)
    W2->>P: acquire (reconcile, epoch 2)
    P-->>W2: handle with startId
    W2->>C: completeToolsSandboxAcquire (reconcile, epoch 2)
    W1--xP: late request (epoch 1), refused with STALE_EPOCH
    W2->>P: sandbox.lookup
    P-->>W2: completed, with the result
    W2->>C: completeManagedToolCall
```

`reconcile` in this drawing means "connect, but start nothing". A Worker uses it to ask about old calls, because a question must not start a new pod.

The epoch is one of three marks, because three things can be replaced:

| Mark | It names | It changes when | It protects against |
|---|---|---|---|
| `allocation_id` | One pod | A new pod starts | Old news about an earlier pod |
| Epoch | One channel | Another process takes it, its tools or folders change, or the pod stops | An old Worker or portal |
| `startId` | The tool program in the pod | That program starts again | A false "not started" |

The epoch is checked in three places. The provider refuses old requests, and the database refuses new calls with an old epoch. A Worker also checks it before it writes a result (`_verifyCurrentChannelAuthority`).

An old Worker can lose the channel between this check and the write. This does no harm, because the call was sent once, and only the first end is written.

**Promise:** a Worker that lost its channel starts nothing. If you add a way to the pod, it must carry the epoch.

### The turn starts again

Suppose that a person writes "push my fix and run the tests". The agent pushes and starts the tests, and then its Worker dies. The conversation of this attempt is lost with the Worker. The next Worker starts the turn again with the same message, so the model would push a second time.

PilotSwarm therefore puts a list before the message, with everything that already ran (shortened here):

```text
[RECOVERED_MANAGED_TOOL_OUTCOMES] Work in this session was interrupted.
These tool calls already ran in the sandbox for it ... do not run them again,
and use their results ...
- bash, completed, exit code 0
  arguments: {"command":"git push"}
  result: "main -> main"
- bash, completed, exit code 1
  arguments: {"command":"npm test"}
  result: "3 tests failed"
[/RECOVERED_MANAGED_TOOL_OUTCOMES]
```

The model goes on from there and looks at the three failed tests. The code needs three steps for this list:

1. **Find the calls of this turn.** Each turn gets a name at its first attempt, in `orchestration/turn.ts`, and every retry has the same name. The journal keeps it in `managed_tool_calls.turn_id`. The number of the turn cannot do this, because it rises with a retry.
2. **Learn how they ended.** `reconcileOutstandingCalls` asks the pod about the open calls. If a shell command of this turn still runs, such as the tests in the example, it waits. The wait ends with the command, or when the time of the turn is over. Every shell command counts as a **write**, because nobody knows what it changes. For a read, such as `view`, it waits only some seconds.
3. **Write the list.** `describeEarlierCalls` in `tools-sandbox-earlier-calls.ts` shows the newest 20 calls (`EARLIER_CALLS_LISTED`), so that the prompt stays short. It also says how many older ones there are.

If a turn fails for good, its name stays in `state.earlierTurnNames`. The next turn can then still list its commands.

A restart of the sandbox has a similar note: programs and temporary files are gone. The column `stopped_notice_pending` keeps it until a saved conversation contains it. A crash can therefore repeat the note, but it cannot lose it.

**Promise:** before the model orders anything new, it learns that work already ran. It sees the newest 20 calls and the number of the older ones.

### Workflow scripts

What happens if a Worker dies while a script of a Workflow runs? Suppose that the step `deploy` has started `./migrate.sh` in the pod, and this still runs. A second `./migrate.sh` beside it would do harm. So the next attempt first makes sure that it is alone:

```text
1. Take the channel. From now on, the old Worker can start nothing more.

2. End everything that is left of the first attempt, also what it started
   at the last moment. Wait for the proof that it has ended.

3. Start the script again from its beginning.

If the proof does not come, the script does not start again, and the step fails.
If three attempts are lost, the step fails too.
```

A script has no turn, so its calls have no turn name. Their IDs name the step and the attempt instead. One attempt is `runScriptInSandbox` in `workflow/sandbox-runner.ts`. The orchestration `workflowSandboxScript` in `workflow/runtime.ts` starts the next one.

**Promise:** two attempts of a script never run at the same time. A script can run a second time from its beginning, however, so it must tolerate this.

## 6. Who may end a command

A long build must survive a lost connection and a replaced Worker. So there are two ways to leave a command. A **cut** ends only the waiting. An **order** tells the pod to end the command.

These are orders:

- a Stop by the user, or the time limit of the turn;
- the end of the turn, for commands that still wait for a result;
- the end of the session;
- the report of a Workflow agent step;
- the tool `tools_sandbox_cancel_call`, or a tool that the session may no longer use.

A background command of a successful turn is not in this list. It goes on, so that an agent can start a server in one turn and use it in the next. A Stop, the time limit and the report of a Workflow agent step, however, also end what the turn left in the background.

```mermaid
flowchart LR
    crash["Worker dies, connection lost,<br/>Worker shuts down"] --> cut["Cut: stop waiting"] --> on["The command goes on"]
    stop["Stop, time limit,<br/>end of the session"] --> order["Order: EndCommands"] --> ends["The pod ends the command"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class crash,cut,order ps
    class stop person
    class on,ends host
```

In the code, both arrive as an aborted signal. The class `EndCommands` in `tools-sandbox-call-end.ts` marks an order, and `ordersEnd` checks for this mark. This is only for the calls of a turn. A command of the portal has no turn, and neither has a script of a Workflow. Nobody can use their result later, because a script starts again from its beginning. So every abort ends such a command.

`orderEndOfCommands` in `cms.ts` writes the order in the same SQL statement that ends the turn. If the Worker dies right after it, the order is not lost, and the clean-up carries it out.

**Promise:** only an order or the end of the pod ends a command early. If a Worker shuts down in the middle of a turn, its abort must not use `EndCommands`.

## 7. Stopping a pod

A pod costs money, so it must stop when nobody needs it, but not under a command that somebody waits for. Who asks for the stop decides which of the two counts more.

| Who asks | Method | Does a running command hold it back? |
|---|---|---|
| A person who stops or restarts the sandbox, not only the turn | `requestToolsSandboxComputeStop` | No |
| The pod is lost, or its start failed for good | `reportToolsSandboxAllocationLost` | No |
| A Dedicated session has ended | `endToolsSandbox` | Yes, for 10 minutes at most |
| Idle time, or a start older than one hour | `sweepStoppableToolsSandboxes` | Yes |
| New folders in a Dedicated session | `_stopForNewFolders` | Yes |

The 10 minutes are for a pod that does not answer. For example, a session ends at 14:00 while `npm test` runs. This orders the end of the command, and the pod usually confirms it within seconds. If the pod never confirms it, PilotSwarm stops the pod at 14:10 anyway.

The last two ask `_evaluateToolsSandboxStopGuards`. It holds the stop back for:

- a call that has no result yet;
- a write whose tool call has returned, but whose processes still run, for example a server in the background;
- a save from outside the pod whose clone lock was taken or renewed in the last 45 seconds;
- a release of the pod or of its folders that is not confirmed yet.

A save from outside comes from a person in the portal, or from a Worker that loads an artifact into a file.

**A turn holds back only the idle stop.** `sweepStoppableToolsSandboxes` leaves a sandbox alone while one of its active sessions has an `active_turn_index`. So a model that thinks for longer than the idle time finds its pod and its programs again. A turn whose Worker died for good keeps this mark, so it counts for one hour after the last activity. This is the same time from which the idle time counts: the later of `last_activity_at` and the end of the last call. A read, for example, writes its end only into its own row. New folders come inside a turn and do not ask for it.

Three things do **not** hold the stop back, because the pod could otherwise run forever:

- a call whose end was ordered;
- a call that has its answer, but whose `job_tree_state` is `unknown`, because the pod has forgotten it and no better answer will come;
- a member that leaves.

The end of the pod also ends their processes, and this is the proof that was missing. A forgotten server is different. It still runs, so the pod stays until the session ends or somebody stops the sandbox.

**When the idle time starts.** Nobody tells PilotSwarm that a program in the background has ended, so the clean-up asks. Before it looks for idle pods, `observeRunningJobs` calls `sandbox.lookup` for each of these calls, at most every 10 seconds. If the answer is `exited`, it writes this state and sets `last_activity_at` to the present time. The idle time therefore starts when PilotSwarm sees the end, some seconds after the program has ended.

A start of the pod and each call of the agent set `last_activity_at` too. What the portal only reads does not count.

All five methods end in `_beginComputeStop`. In one transaction, it does four things:

1. It writes the state `stopping`.
2. It raises the epochs of all members, so that no old channel works.
3. If the pod was running, it notes that the agents must hear about the restart.
4. It puts one row for this pod into the clean-up queue.

It closes no call and frees no clone lock, because the pod can still write at this moment.

A **delete** takes another way. `deleteToolsSandbox`, `retireToolsSandbox` and the trigger on a deleted Dedicated session write `deleting`. If there is a pod, they put the same row into the queue themselves. Look at these three too if you change a stop.

**Promise:** a new reason to stop calls `_beginComputeStop` while it holds the lock of the sandbox. Decide first whether a running command may hold it back.

## 8. The clean-up

A pod must end even if the provider is slow or a Worker dies during the stop. Each stop and each release is therefore a row in the queue `tools_sandbox_cleanup`, and it stays there until the provider confirms it.

```mermaid
sequenceDiagram
    participant A as Any Worker
    participant C as Catalog
    participant R as Cleanup run
    participant P as Provider
    A->>C: _beginComputeStop: stopping, and a row in the queue
    R->>C: claim the row for a short time
    R->>P: stop() for this pod
    alt confirmed
        P-->>R: the pod is gone
        R->>C: close its calls, free its locks, write stopped
    else failed or no answer
        R->>C: put the row back, try again later
    end
```

The queue has four kinds of rows:

- **`session`**: a member left a sandbox. The provider gets `releaseSession`.
- **`resource`**: a pod must end. The provider gets `stop`.
- **`workspace`**: a Shared sandbox was deleted, so its folders are released. This waits until its members and its pod are gone.
- **`sandbox`**: the sandbox will never run again. The provider gets `release` and can delete its disk.

The provider can get each of these calls more than once. If a Worker dies after the stop but before it wrote the confirmation, another one sends the stop again. By its contract, the provider must accept this.

**Not every Worker can do every row.** The folder service keeps the clones of a Dedicated sandbox as long as the sandbox exists. Right after `release`, the clean-up gives them back. A Worker can do this only if it has the storage on which the clones are. This storage is called a **root**, for example `git`. So `claimToolsSandboxCleanupBatch` gives a row of the kind `sandbox` only to a Worker that has all roots of this sandbox. Otherwise, the clones would never be free again.

`completeToolsSandboxCleanupItem` handles the confirmation in one transaction. Only then may the next pod start.

**Promises:** the clean-up never gives up on a row. The clone lock of a command ends only with a proof that the command has ended.

### The Cleanup run

One Workflow does this for the whole deployment: `packages/sdk/plugins/mgmt/workflows/tools-sandbox-cleanup/workflow.yaml`. It needs no model. It makes one pass, waits 2 seconds after work or 10 seconds without work, and starts again.

```text
One pass:

1. Find the Dedicated sandboxes whose session has ended.

2. Ask the pods about the open commands. Send each order to end a command
   that has not arrived yet.

3. Plan the stop of each pod that is idle, or whose session has ended:
   write "stopping", and a row into the queue.

4. Work on the queue: claim a row, call the provider, write the confirmation.
```

It asks before it stops, because a stopped pod gives no result any more. The method is `processOnce` in `tools-sandbox-cleanup.ts`.

- **Why is it a Workflow?** Duroxide keeps its waits and steps, as for every Workflow. In addition, administrators see it in the portal, and can pause or stop it. The pass itself is code of the SDK. It runs in a Worker, not in a pod and not in a model.
- **Why are there never two?** The unique index `workflow_runs_one_active_system` permits only one active run. Every Worker with a sandbox provider looks every 30 seconds whether it is there, and starts or repairs it. The system agent `sandbox-manager` looks every 15 minutes and reports trouble. This agent needs a model, but the Workers do not.
- **What if an administrator stops it?** Then no Worker starts it again. It stays stopped until somebody restarts the `sandbox-manager`. A paused run goes on when somebody resumes it.
- **What if a Worker dies during a pass?** The next pass does the rest. A pass claims each row for a short time, and only the one that holds the claim may confirm the row.
- **What if a new version changes the Workflow?** A run never changes its definition. A newer Worker ends the old run, and a run with the new definition follows. A Worker that is older than the definition does no clean-up.

A session has ended when its orchestration has ended, which is the durable program behind the session. The state in its row is not enough, because a session with a schedule can say `completed` and still work. `_sandboxesOfEndedSessions` holds this rule.

Sometimes a turn stops its own pod, because of new folders or because the pod was lost. It does not wait for the next pass then: its Worker works on this sandbox at once (`releaseStoppedSandbox`).

## 9. Transactions and locks

### Four locks with different jobs

Duroxide keeps only the first of these locks. PilotSwarm keeps the other three itself, because each one protects something that Duroxide does not know.

| Lock | Who holds it | What it protects | When it ends |
|---|---|---|---|
| **The activity `runTurn`**, kept by Duroxide | The Worker that runs it | One turn: no second Worker gets the same activity | The activity ends, or the Worker stops renewing the lock |
| **The channel**, with its epoch | One Worker or portal, for one member | The pod: only the newest holder gives orders | Another one takes it with a higher epoch, or the pod stops |
| **The gate**, the row in `tools_sandboxes` | One transaction | The state of one sandbox | The transaction ends, usually after milliseconds |
| **The clone lock**, in `checkout_writer_leases` | One member, so one session | The files of one clone | Nothing of this member can write there any more |

A Worker that hangs can lose the first lock and still send a command. The channel stops it. The clone lock has nothing to do with Workers. It stands between two sessions, or between a session and a save in the portal. [Part 10](#one-writer-per-clone) explains it.

### One order for all transactions

Workers, portals and the Cleanup run change the same rows. Two transactions that lock them in a different order block each other, so all use one order:

```mermaid
flowchart LR
    s["1. sessions"] --> t["2. tools_sandboxes<br/>(the gate)"] --> b["3. session_sandbox_<br/>bindings"] --> c["4. managed_<br/>tool_calls"] --> l["5. checkout_<br/>writer_leases"] --> q["6. tools_sandbox_<br/>cleanup"] --> e["7. session_events"]
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class s,t,b,c,l,q,e data
```

Lock several bindings by session ID, and several clone locks by name. For a command of a Workflow step, `workflow_node_executions` comes between 2 and 3.

The row in `tools_sandboxes` is the **gate**. A start, a stop, a new call and a delete all wait for it, so each of them sees a finished state.

Two places differ from this order:

- **The confirmation of a clean-up row** locks this row right after the gate. This is safe, because nobody waits for the gate while holding such a row.
- **The order to end commands** takes no gate. When a turn ends, `orderEndOfCommands` marks all its open calls in one statement ([part 6](#6-who-may-end-a-command)). If one of these calls closes at the same moment, the two transactions can wait for each other. PostgreSQL ends one of them as a deadlock, and the code runs it again.

For a new transaction, use `_withGuardedTransaction` in `cms.ts`. It repeats after a deadlock, so its function may change only the database.

**Promise:** never call a provider inside a transaction. A provider can hang for minutes, and every other process would wait for the locked rows.

## 10. Protecting files

### A save must not replace newer text

A person saves a file in the portal while an agent changes it. The save knows which version the person read, so it can refuse. This check has a trap: between the check and the change, the save waits for the database, and the file can change in this time.

```mermaid
sequenceDiagram
    participant U as Portal
    participant F as File
    participant C as Catalog
    U->>F: write the new text to a temporary file
    U->>C: record the change, check the clone lock
    Note over F: the agent can change the file here
    C-->>U: go on
    U->>F: compare the version once more
    U->>F: rename the temporary file at once
```

`refuseNewerFile` in `workspace-files.ts` makes the last comparison. `managed-file-write.ts` does the same when an agent loads an artifact into a file.

**Promise:** no `await` stands between the last comparison and the rename. Without a clone lock, which is the default, this comparison is the only protection of the newer text.

### One writer per clone

Several sessions can write in one clone. A host can ask for one writer at a time, and [the overview](./architecture.md#a-host-can-ask-for-one-writer-per-clone) says when this makes sense. The folder provider then gives the clone a name, the `checkoutRef`, and each writer needs its row in `checkout_writer_leases`. Whoever does not get it receives `WORKSPACE_BUSY`.

**This is a lock of a session, not of a Worker.** Duroxide makes sure that one Worker runs the turn of a session. That cannot protect a clone, for two reasons:

- **Another session has a turn of its own.** A second session, a sub-agent or a save in the portal can write in the same clone, and Duroxide sees no conflict.
- **A command can outlive its turn and its Worker.** A build in the pod goes on writing when the turn has ended. It also goes on when the Worker is gone and Duroxide has given the session to another one.

The lock therefore belongs to the member: `sandbox_id`, `session_id`, `lifetime_id` and `role`. The row also notes the process and the call that took it first, but the next Worker of the same session goes on with it. Several commands of one agent share the lock. It ends when none of them can write any more. The proof is a report of the pod that their processes have ended, or the confirmed end of the pod.

Every shell command needs the lock, even `ls`, because PilotSwarm cannot know what a command changes. Tools that only read need none. A sub-agent is a member of its own. Two sub-agents therefore block each other if their folders have the same `checkoutRef`, for example in two worktrees inside one clone. There is no queue: the second one gets `WORKSPACE_BUSY` and must try again.

The call and the lock are written in one transaction, so no command runs without its lock.

A file that the portal saves itself has no call in the journal, so no sandbox can prove its end. This save takes the lock for itself alone, and the lock is good for 45 seconds. `keepLockYoung` renews it every 10 seconds while the save runs, and `assertOwnLock` checks right before the change that it is still there.

### The example folder service

`packages/sdk/examples/repo-workspaces/repo-service.mjs` is a small service that creates clones and hands them to Workers and pods. It deletes folders, so a mistake can cost somebody a day of work. Four rules protect the checkouts that it makes for Shared sandboxes:

- **Know the folder before you touch it.** The service opens each part of the path without following links, and compares the folder with the one that it recorded. A command in a sandbox could otherwise put a link there and send a delete to another place.
- **Write down each move.** A new clone grows in a private folder and is then renamed into its place. The service records every step before it does it, so it can finish or undo the step after a crash. If it cannot prove where a folder is, it leaves it alone.
- **Delete only what exists elsewhere.** A checkout is deleted only if all commits of its branches and tags are in the service's mirror, and no other work is left. Changed files, files that Git does not know, stashes, extra worktrees and half-finished merges all keep it. Files that the clone's own `info/exclude` hides count too, and so does any error during the check.
- **Number each attach.** Before a session uses the checkout, its Worker attaches it, with a number that is higher than the last one. For example, Worker 1 attaches with 3, gets the lease `L3`, and hangs. Worker 2 attaches with 4 and gets `L4`. A late request with 3 is refused, and Worker 1 can give back only `L3`. The code calls this number an epoch too, but it is not the epoch of a channel.

Two hooks connect the service to the host, and a missing hook has a different effect for each:

- **`hasActiveWriterLease`** asks whether somebody still writes in a clone. The service cannot see this itself. Without the hook, it assumes that nobody writes, and it could delete a clone under a running build. The host must then end every writer before it releases a sandbox.
- **`sandboxHasPod`** asks whether a pod can still have a session's clone mounted. Without this hook, the clone stays until the sandbox gives it back.

**Promise:** if a check fails, or finds work that exists nowhere else, the service keeps the files. A clone that stays too long costs only space. About running writers, it knows only what the hook says.

## 11. Which tools run where

A session in a sandbox must not run a command on the shared Worker by accident. The code therefore decides for each tool when the session opens. During a call, this decision can only get stricter.

`buildToolsSandboxRoutingTable` in `tools-sandbox-routing.ts` gives each tool one of four routes:

| Route | Which tools |
|---|---|
| `system_worker` | They control PilotSwarm itself, such as timers and sub-agents |
| `managed_read` | Sandbox tools that are known to change nothing. They take no clone lock |
| `managed_write` | All other sandbox tools |
| `refuse` | Not allowed in this session, or not in this sandbox |

`managed_write` is the default, because a wrong "read" would skip the clone lock. A refused call fails without touching the pod.

The PilotSwarm tools of an agent stay on the Worker, because their own code checks what the session may do. They take the session from the running turn, and never from what the model writes. A host can add a trusted tool of its own with `sandboxTrustedControl: true`, and this tool must then make its own checks.

**MCP servers** follow the same rule. The code gives no MCP server of the Worker to the Copilot CLI when the session is in a sandbox. The provider names the servers of its image in `mcpServers`, and their tools in `mcpTools`. The dispatcher sends a call to such a tool to the pod, like a shell command.

The provider says in `executorCapabilities` which tools its image has. If a tool of the agent is missing there, a note in the instructions names it, so that the agent does not try it.

**Skills and agents from folders.** The Worker reads them before each turn, also for a session in a sandbox. The model gets their names and texts, but a script of a skill runs in the pod. `resolveWorkspaceAdoption` in `workspace-repo-agents.ts` puts the sources in this order, and the first one with a name wins:

1. Files that the session loaded by path.
2. The clone.
3. The home of the person.
4. The folder of the sandbox's provider, for example `home/.sandbox/aks`. Only skills and agents come from there, and no instructions. If the folder service lets nobody load skills from the home, none load from here either.

A skill from a folder never replaces one that the operator installed. A command in the pod can write in 2 and 4. So the Worker opens each part of a path there without following links, and reads only normal files up to a fixed size. For 4, the search starts in the folder itself. It never goes up to a Git repository around it, because the home can be one.

**A slow folder hurts only its owner.** On each Worker, the checks of one storage run one after another. A sandbox could fill its folders with a million files, and everybody else would wait. So the scan of such a folder has its own queue for each person, and it stops after a fixed number of names. If it fails, the turn goes on without these skills.

**Promise:** no route leads from a missing sandbox tool to the Worker. The agent reads about a missing tool in a note or in an error.

## 12. How a Worker and a pod know each other

A Worker sends `npm test` to an address in the network. How does it know that Ana's pod is there, and not another one? And how does the pod know that a Worker sends the command? This part follows the connection that carries the commands, the **data plane**. The overview shows [all connections](./architecture.md#who-can-talk-to-whom).

Two pieces of code share the work. The **provider** proves who is at the other end of the connection. **PilotSwarm** makes sure that only the current Worker sends new commands, and that an answer belongs to the call that it asked for. PilotSwarm itself opens no connection to a pod.

**Which protocol do they speak?** PilotSwarm calls the provider as a module in the same process, so no protocol and [no wall](./architecture.md#9-how-a-provider-is-connected) lies between them. The provider and the tool program speak a small RPC protocol with requests such as connect, invoke, lookup and cancel. The author of the provider chooses it, and PilotSwarm never sees it. The guide has [an outline](./provider-guide.md#write-the-tool-program).

Here Worker 1 starts pod `a1` and sends `call-8`. Then it hangs, and Worker 2 takes over:

```mermaid
sequenceDiagram
    participant W1 as Worker 1,<br/>with the provider
    participant DB as PostgreSQL
    participant API as Cluster API
    participant P as Pod a1
    participant W2 as Worker 2,<br/>with the provider
    W1->>W1: make a key and a certificate, only for a1
    W1->>DB: record of a1: its certificate
    W1->>API: start pod a1 with its secret
    W1->>DB: record of a1: its address
    W1->>P: connect with TLS
    P-->>W1: certificate of a1: the one in the record
    W1->>P: client certificate of this deployment
    W1->>P: invoke call-8 (epoch 1, start-9f)
    Note over W1: hangs
    W2->>DB: read the record of a1, take epoch 2
    W2->>P: connect as epoch 2, with both proofs
    W2->>P: lookup call-8, sent by epoch 1
    P-->>W2: 42 tests passed
    W1--xP: late request (epoch 1), refused with STALE_EPOCH
```

The secret of the pod holds three things: its own key, its own certificate, and the public certificate authority of this deployment. A client certificate says only that the caller belongs to the deployment. The request names the session, the role and the epoch, and the tool program checks them.

Worker 2 needs nothing from Worker 1. The record is in PostgreSQL, and its own client certificate comes from the operator, like the other secrets of a Worker. It does not send the command again. It asks as epoch 2 for the call that epoch 1 sent.

| What goes wrong | What stops it | In whose code |
|---|---|---|
| Pod `a1` is gone, and Ben's pod has its address | The certificate is not the one in the record. The provider sends no command | Provider |
| A program in another pod calls the tool program of `a1` | The network rules let in only Workers and the portal | Host |
| A command in `a1` calls the tool program beside it | It has no client certificate | Tool program |
| Worker 1 wakes up and wants to send a new command | Its epoch is too old. The database does not record the call, so nothing is sent | PilotSwarm |
| A request of Worker 1 was already on its way | The pod has accepted epoch 2, so it refuses epoch 1 | Tool program |
| The tool program started again and lost its notes | Its `startId` is new, so "not started" proves nothing | PilotSwarm, tool program |
| An answer belongs to another call | `assertManagedResultMatchesRef` compares the answer with the original call: its input, pod, start, session and epoch. It does not matter which Worker brings the answer | PilotSwarm |
| A hostile command ends the tool program and answers in its place | Nothing. It can [invent answers](./architecture.md#who-can-talk-to-whom) for its own sandbox | – |

**Where the secrets are.** The keys of the client certificates are only in the processes that run the provider. These are the Workers, the portal and a management server, and each can have its own. The private key of a pod is only in the secret of this pod. The record in PostgreSQL has the address and the certificate, which is public. [A secret never goes into this storage](./provider-reference.md#0-init-storage-signal--a-small-private-storage). A random token in the secret of the pod can replace the client certificate, but [a command in the pod can read it](./provider-guide.md#both-sides-prove-who-they-are).

**Promise:** a Worker that was replaced cannot record a call, and PilotSwarm takes no answer that belongs to another call, pod or start. The two proofs of the connection are the duty of the provider. No test in this repository checks them, so a provider needs tests of its own.

## 13. Making a change

Start at the place in this table. Paths that begin with `web/` or `ui/` are in `packages/app/`.

| You want | Start here | Also change |
|---|---|---|
| A new error code | The lists in `tools-sandbox.ts` | HTTP status in `web/api/router.js` and `web/server.js`, name in `ui/core/src/tools-sandbox.js` |
| A new provider method | `ToolsSandboxProvider` | The checks in `null-tools-sandbox.ts`, the contract suite |
| A new sandbox state | `TOOLS_SANDBOX_COMPUTE_STATES` | A migration, each use of `compute_state`, the models |
| A new profile field | `validateToolsSandboxProfile` | `ALLOWED_PROFILE_KEYS`, and the snapshot if a new revision is needed |
| More work in the clean-up | `ToolsSandboxCleanupProcessor` | A time limit of its own, so that others need not wait |
| A change of the Cleanup file | `workflow.yaml` | Version and checksum in `workflow/system-workflows.ts` |

Add an error code to `PRE_START_REFUSAL_CODES` only if it proves that nothing ran. The dispatcher then tells this to the model, and the model can run the command again.

Run the tests that the [test page](./tests.md) names for your part. If you change the protocol, change its formal model first. A comment `// TLA+: ...` in the code names the action of the model that the next lines implement. [`promises.md`](../formal/tools-sandbox/promises.md) lists what the models check.

### A new operation for people

An operation such as "restart" can be reached from the portal, the API, the command line and MCP. So it needs several steps:

1. Describe the operation in `packages/sdk/api/src/protocol.js`, with `access` for who may use it. Set `humanOnly` if no agent may.
2. Add it to `OPERATION_BINDINGS` in `tools-sandbox-tools.ts`. Without this entry, the SDK does not load.
3. Write the method in `ToolsSandboxManagementService`, and one with the same name in `management-client.ts`.
4. Add a `case` in `runToolsSandboxOperation` and one in `web/runtime.js`.
5. Update the clients: run the command below, then add the method to `packages/sdk/src/web/web-management-client.ts` and `web/src/browser-transport.js`.
6. Add a branch in `packages/app/cli/src/sandboxes-cli.js`, and describe the operation in `docs/api/reference.md`.

```bash
npm run generate:web-ops -w packages/sdk
```

If only a person may use the operation, two parts are needed, because `humanOnly` alone does not do them. The command line and MCP must pass on `originatingSessionId`, which names the session of an agent that calls. The service must then refuse such a call. `stopToolsSandboxCompute` shows how. Without the refusal, an agent can do what only a person may do.
