# Tool sandboxes: user guide

A **tool sandbox** is a separate container or virtual machine in which your agent runs its commands. Your conversation stays on a PilotSwarm Worker, which serves many people at once, while package installs, builds and tests run in the sandbox. Both work on the same live folders, so your files stay where you expect them.

Use a sandbox when your agent runs code that you did not write, or when a build needs a lot of time or memory. You also need one for a different kind of machine, such as Windows. If your agent runs no commands, or if you work alone on your own computer, you do not need one.

[Brain and hands](./brain-and-hands.md) explains the idea behind sandboxes. This page explains how to use them.

```mermaid
flowchart LR
    s1["Session 1: Worker"] --> wk["Worker, shared by everybody"]
    s2["Session 2: Dedicated"] --> d2["Sandbox of session 2"]
    s2a["Sub-agent of session 2"] --> d2a["Sandbox of the sub-agent"]
    s3["Session 3: Shared"] --> sh["Shared sandbox: web"]
    s4["Session 4: Shared"] --> sh
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    class s1,s2,s2a,s3,s4 person
    class wk ps
    class d2,d2a,sh host
```

## Turn tool sandboxes on

Sandboxes are off until you turn them on for yourself, or until an administrator turns them on for everybody.

1. Open **Settings → Feature flags**.
2. Set **Tool sandboxes** to **On for me**, and select **Save changes**.

You do not need to reload the page. If the flag is not in the list, your deployment has no sandbox provider yet, and only the operator can add one. On a phone, only administrators can change feature flags, so use a wider window.

If you turn the flag off again, your existing sessions keep their sandboxes. Only new sessions start without one.

## Start a session in a sandbox

Select **New session**. The last step has two tabs, **Agent** and **Sandbox**. A line above the list of agents always shows where this session will run its commands. Select that line if you want to change it.

<img src="./images/create-session.jpg" alt="Sandbox tab of the create-session dialog showing details for the selected profile">

| Choice | What you get | Good for |
|---|---|---|
| **Worker** | No sandbox. Commands run on the shared Worker | Short work that you trust |
| **Dedicated** | A sandbox for this session alone | Most work with code |
| **Shared** | A named sandbox for several of your sessions | Several agents on one checkout |

For a Dedicated sandbox, you also choose a **profile**. A profile describes one kind of sandbox that your operator offers, for example Linux with two processors, a virtual machine for untrusted code, or Windows. The portal shows for each profile when to choose it and what to expect.

The choice is final. A session cannot change its sandbox later, and it never falls back to the Worker by itself. If the sandbox is not available, the turn or the command ends with a clear message, so you never lose the separation without noticing.

**Your default.** Under **Settings → Sandboxes**, you decide what is preselected for new sessions.

**Sub-agents** follow your session. A sub-agent of a Dedicated session gets its own Dedicated sandbox with the same profile. A sub-agent in a Shared sandbox joins that sandbox.

**Shared sandboxes** must exist before you can choose them. Create one under **Settings → Sandboxes → New sandbox** with a name, a profile and, if you like, a folder. All sessions that join it see the same files, the same running programs and the same uncommitted changes.

**Tools and MCP servers.** Your agent gets only the shell, tools and MCP servers that the sandbox profile offers. MCP servers configured only for the Worker are not available in a sandbox, and the agent is told which ones are missing.

## Work with files

The sandbox works directly in the folders of your session. A file that the agent writes appears at once in the **Workspace** pane. A file that you save there is ready for the next command. Nothing is copied back and forth.

```mermaid
flowchart LR
    you["You, in the portal"] -->|"messages"| worker["Worker:<br/>conversation, timers, sub-agents"]
    worker -->|"commands"| box["Sandbox:<br/>shell, edits, builds, tests"]
    box -->|"reads and writes"| files[("Folders of the session")]
    you -->|"Workspace pane"| files
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef person fill:#fed7aa,stroke:#c2410c,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class you person
    class worker ps
    class box host
    class files data
```

**Your home folder.** The agent can read all of it. In your home, it can write only in [one folder](#your-home-folder-and-the-folder-sandbox). A clone of the session stays writable.

**Clones.** A session and its sub-agents, or the sessions of a Shared sandbox, can work in the same clone at the same time. They can then overwrite each other's changes, just as on a Worker, so give each agent its own clone or Git worktree. Tools that lock files, such as SQLite or Cargo, need this too, because two sandboxes on virtual machines do not see each other's locks.

**Missing folders.** If an optional folder is not available, the session works without it, and both the agent and the portal say so. If a required folder is missing, the session waits and tries again. A session without any folder starts in an empty one, and files there are lost when the sandbox stops.

**Windows.** A Windows sandbox needs a Windows folder that your operator sets up for you. It does not see your Linux home folder.

### Your home folder and the folder `.sandbox`

Each **provider** of sandboxes has its own folder in your home. A deployment can have one provider for AKS and one for Docker, and you then have `.sandbox/aks` and `.sandbox/docker`. In your home, an agent in an AKS sandbox can write only in `.sandbox/aks`. Without a clone, its commands also start there. The Workspace tab marks this folder.

All your sandboxes of one provider share the folder, also if one is an ordinary container and another one runs under Kata.

```
home/
  AGENTS.md                            your instructions
  .github/skills/, .github/agents/     your skills and agents
  .sandbox/
    aks/                               your AKS sandboxes write here
      .github/skills/, .github/agents/   more skills and agents, only for them
    docker/                            your Docker sandboxes write here
```

**For example,** Ana asks an agent in an AKS sandbox to write a skill for her release checks. The agent saves it as `.sandbox/aks/.github/skills/release-checks/SKILL.md`. From the next turn, all her AKS sandboxes have this skill. Her sessions on the Worker and in other sandboxes can open the file, but they do not load it as a skill.

Ana opens the skill in the Workspace tab and reads it. She drags the folder `release-checks` to `.github/skills` in her home. Now all her sessions have it.

| Where a skill or an agent is | Which sessions load it |
|---|---|
| In your home | All of them |
| In `.sandbox/aks` | Only those in a sandbox of `aks` |
| In a clone | Those that work in the clone |

- **You can always change your home.** In the Workspace tab, you can create, upload and edit files everywhere in it, also from a session with a sandbox. The agent cannot. Only `.sandbox` and the folder of this session's sandbox keep their name and place.
- **Your home wins.** If both places have a skill or an agent with the same name, the session takes the one in your home.
- **Instructions never come from `.sandbox`.** No session loads an `AGENTS.md` there.
- **Read a skill before you use it everywhere.** A bad program in a sandbox can write one too. Below `.sandbox` it affects only later sandboxes of the same provider. In your home it affects every session, also those on the Worker. If you do not trust what ran in the sandbox, first move the skill to another folder of your home, for example `check`. Read it there, and then move it to `.github/skills`.
- **Move files in the Workspace tab, or copy them.** The tab makes a new copy, which the sandbox cannot change any more. After `mv` in a terminal, a program that still runs in the sandbox could change the file. The tab moves up to 20 MB at once, if your operator has not changed this limit. It refuses a folder with a link in it. You can delete the link in the tab, and then try again.
- **A sandbox can show its own disk.** Some kinds of sandbox have a folder such as `work` that is only in the sandbox. You then find it in the Workspace tab, with the words "in the sandbox, read-only". You can open files there and see the changes and the history of a clone. Only the owner of the sandbox sees it. While the sandbox sleeps, the tab says so and has a button to wake it. Looking alone never wakes it, and does not keep it awake.
- **A clone can be on that disk too.** The Workspace tab then shows the session's folder with the words "the agent works here, read-only". You see the agent's files, changes and history while the sandbox runs. While it sleeps, the tab has a button to wake it. When the session is over, its files do not show any more. Look for its commits in the shared clone. Files without a commit are only in the sandbox, and they are deleted with it. Ask your operator where your commits are kept.
- **Run nothing below `.sandbox` on the Worker.** Treat it like a download from the internet. This also holds for Git, because the settings of a repository can start programs. The Workspace tab therefore shows no Git history for such a repository in a session on the Worker.

This is how it works with the folder service from our examples. If your operator uses another one, ask where a sandbox can write.

### Changing the folders of a session with its own sandbox

Ask the agent to use another folder. The sandbox then starts again with the new folder, and your conversation and files stay. If a background command is still running, PilotSwarm refuses the change, because it would end that command. You cannot choose a sub-folder of your home; use the home folder itself. A Shared sandbox keeps the folders that it was created with.

## What stays and what goes

The first command that needs the sandbox starts it. This takes between a few seconds and about half a minute, depending on the profile, and some minutes if it needs a new machine.

The sandbox stops when it was idle for as long as its profile allows. A sandbox is idle when no command runs in it, not even one in the background. While the agent works on an answer, the sandbox also stays, for at most one hour after the last command. A long build therefore keeps it awake, also when the tool call returned early. The idle time starts when PilotSwarm sees that the build has ended, usually some seconds later. A command that you stopped does not keep the sandbox awake. The next command starts the sandbox again, and the agent is told that programs and temporary files are gone. A Dedicated sandbox stops for good when its session ends.

| | After a stop or restart | After a Dedicated session ends | After you delete a Shared sandbox |
|---|---|---|---|
| **Files in your folders** | Stay | Stay, but see below for clones | Stay, except a checkout without unsaved work |
| **Running programs** | End | End | End |
| **Other files, such as installed packages** | Gone. If the profile has a disk, the files on it stay | Gone, also those on the disk | Gone, also those on the disk |

"Unsaved work in Git" means changes that are not committed, files that Git does not know, and commits that are not pushed. If a Shared sandbox has none of these, its checkout is deleted with it. Push before you delete the sandbox, because afterwards only your operator can reach a checkout that was kept.

**End the sessions that you have finished.** A session does not end when you stop writing. Its sandbox stops after the idle time, if the profile has one, but a disk stays and costs money until the session ends. When the work is done, choose **Done**, **Cancel** or **Delete** for the session.

**Push before a session ends.** An ended session takes no more messages. With the example folder service, no new session can open its clone. A clone that nobody uses for seven days is deleted there, also with unpushed work.

## Stop, restart and delete

**Stop** in the chat ends the current turn and its commands. Programs that the agent started in the background in an earlier turn go on.

**Restart sandbox** gives you a fresh sandbox whenever a command hangs or an installation went wrong. You find it under **Manage session → General → Sandbox**. The portal first shows what is still running, because a restart ends everything in the sandbox, including the commands of other sessions that share it. Files in its folders and your conversation stay; other files can be lost.

**Delete** a Shared sandbox under **Settings → Sandboxes**. Detach or delete its sessions first. To detach is final: you can still read the session, but it runs no more commands. A Dedicated sandbox needs no clean-up, because it goes with its session.

An agent can neither stop nor restart a sandbox. Only you can, and administrators with full rights.

## Long commands and Workflows

Let the agent run a long build in the background. A turn has a time limit, 20 minutes if your operator did not change it. When the time is over, the commands of this turn end too. A background command goes on after a turn that ended normally.

If you write a message while the agent waits for a command, the command moves to the background, and the agent answers you. If the sandbox does not support this, your message waits. If a Worker fails or is replaced, the command keeps running too, and the next Worker collects its result.

```mermaid
sequenceDiagram
    participant A as Worker 1
    participant S as Sandbox
    participant B as Worker 2
    A->>S: run the tests
    Note over A: Worker 1 is replaced
    Note over S: the tests go on
    B->>S: how did the tests end?
    S-->>B: the result
```

On a Worker, the agent normally gets a message when a background command ends. In a sandbox it gets none, so ask it to check. Long output should go into a file in one of your folders, because output that nobody has read is lost when the sandbox stops.

**Workflows** run their scripts in the sandbox as well. The profile must support scripts, otherwise the Workflow does not start and tells you why. If a Worker or the connection is lost during a script, PilotSwarm can start the script again, up to three times in all. Write scripts so that a second run does no harm.

## When a command is cut

Sometimes PilotSwarm cannot know how a command ended, for example when the machine was lost or the sandbox was restarted. The agent then gets this message:

> This command was cut before it gave a result. It may have run completely, in part or not at all. Check what it did before you run it again.

PilotSwarm never repeats such a command on its own, because a push or a deployment could then happen twice. The agent checks what is there, for example with `git status`, and decides what is left to do.

A second message says that the command "may still run and change files". If you want to be sure that it has ended, restart the sandbox.

## Who can see and change what

**Your folders are yours alone.** People who can read your session see its messages, the output of its commands and the kind of sandbox, but they cannot open your files. This is true for administrators too. Whoever can write in your session can make its agent read and change your files.

**A Shared sandbox belongs to one person,** and only your own sessions can join it. When ownership checks are on, you can let others read such a session, but not write in it.

**Ask your operator whether ownership checks are on.** If they are off, every signed-in person can send messages to every session, and so to its agent and its sandbox.

**Keep secrets out of commands and skill files.** PilotSwarm stores the commands and their results in its database, even after you delete the session. Every agent in the sandbox can read the files of a skill.

## Command line, API and MCP

```bash
pilotswarm sandboxes profiles
pilotswarm sandboxes defaults set --scope user --selection dedicated:linux-dev
pilotswarm sandboxes create --name web --profileId linux-dev --idempotencyKey web-1
pilotswarm sandboxes list
pilotswarm sandboxes restart --sessionId <sessionId>
pilotswarm sandboxes delete --sandboxId <id> --version <n>
```

The key for `create` is a word that you choose. If you repeat the command with the same key, you get the same sandbox and not a second one. The version number comes from `list`. It prevents you from changing a sandbox that was changed by somebody else a moment ago.

In the API and in MCP, a new session takes the field `toolsSandbox`:

| You want | Value |
|---|---|
| A Dedicated sandbox | `{ "kind": "dedicated", "profileId": "<id>" }` |
| A Shared sandbox | `{ "kind": "shared", "sandboxId": "<id>" }` |
| No sandbox | `{ "kind": "null" }` |

Without this field, PilotSwarm uses your default, then the default of the deployment, then the Worker. Set the field whenever a session must have a sandbox. The [Web API reference](../api/reference.md) lists all calls.

## If something goes wrong

| Message | What it means | What to do |
|---|---|---|
| `FEATURE_DISABLED` | Sandboxes are off for you | Turn **Tool sandboxes** on |
| `PROFILE_UNAVAILABLE` | The profile was removed, switched off or changed | Start a new session with another profile, or ask your operator |
| `WORKSPACE_BUSY` | A running command blocks this action | Wait, end the command, or restart the sandbox |
| `ALLOCATION_LOST` | The machine of the sandbox was lost | Nothing. The next command starts a new one |
| `SANDBOX_DETACHED` | The session has lost its sandbox for good | Start a new session |
| `SANDBOX_IN_USE` | Sessions still use this Shared sandbox | Detach or delete them first |
| `VERSION_CONFLICT` | The sandbox was changed in the meantime | Refresh, then try again |

If Git complains about `index.lock`, a stop interrupted a Git command. Make sure that no Git command is running, and delete the file.

## Version 1 limits

- A session on an identity that acts as you (an owner-bound identity) cannot have a sandbox. A sandbox runs with the identity of its provider, not as you. Your default sandbox does not apply to such a session, and an explicit choice is refused with `IDENTITY_SANDBOX_NOT_SUPPORTED`.
- A sandbox whose machine was lost can still show **running** until the next command.
- A canvas page that keeps asking the sandbox for data also keeps it awake, so the idle time never runs out.
- A message that you send in the last moment of a session can get lost. The session then shows **running** for about ten minutes. Send the message to a new session.
- With the example folder service, a clone that a sandbox has used cannot go back to a session on the Worker. Push your work, delete the clone and create a new one.
- If the checkout of a deleted Shared sandbox was kept, only the operator can reach it or remove it.
