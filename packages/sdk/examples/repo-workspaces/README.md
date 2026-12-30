# Repo workspaces (reference)

A working example of session workspaces on a repo pod: sessions work in real
git clones that live on the repo pod and are reached over NFS. The design is
in [docs/proposals/session-workspaces.md](../../../../docs/proposals/session-workspaces.md),
sections 5 and 12.1.

The release environment runs this example when its settings have
`WORKSPACES_ENABLED=true` (see [Deploying it](#deploying-it)). There the repo
pod mirrors two public repos, and every session can also use a shared folder
that all sessions read and write:

| Repo | What it shows |
|---|---|
| github.com/microsoft/duroxide | repo instructions and a repo skill |
| github.com/tfutils/tfenv | repo instructions and 11 repo agents (`.github/agents`): architect, bug-finder, documenter, reviewer and more |

Every session also gets two default folders (proposal section 4.11):

| Folder | Where | What it is |
|---|---|---|
| The person's own folder | `/ws/home/users/<person>` | Their files, notes, agents, skills and instructions. The working folder when the session has none; otherwise extra folder `home`. Made on first use, with starter files. |
| `shared` | `/ws/shared` | A folder every session reads and writes. Starter agents and skills anyone can load. |

## Files

| File | Runs on | What it does |
|---|---|---|
| `repo-service.mjs` | the repo pod | Owns the mirrors (`repos/<repo>.git`) and the session clones (`sessions/<rootSessionId>/<repo>`). Mirrors each repo at start and fetches every few minutes. Keeps the leases, removes stale git lock files, removes clones no session has used for a while (idle cleanup, below), runs named mirror maintenance only, and mints tokens for the remotes of the repos it serves. Mirror fetch and maintenance need the admin token (`REPO_SERVICE_ADMIN_TOKEN`), which workers never get. `node repo-service.mjs` starts it; see `main()` for the environment. |
| `sandbox-remote.mjs` | the repo pod | A sandbox remote per repo (`remotes/<repo>.git`), served over git smart HTTP by the repo service. Session clones push there, never to the real upstream. Its `pre-receive` hook refuses deletions, pushes to `main`, `master` and `release/*`, and non-fast-forward updates. |
| `nfs-server.sh` | the repo pod | Starts the node kernel's NFS server for the repo pod's exports (NFS 4.1 and 4.2 only). Needs a privileged container. |
| `attacher.mjs` | each worker node | The node attacher: mounts each root's NFS export at `/mnt/ps/<root>` on the node, at start and when asked over a unix socket. A root it cannot mount at start (the repo pod may come up later) is retried every 30 s. Worker pods see `/mnt/ps` at `/ws`. It never unmounts. |
| `provider.mjs` | each worker | The `WorkspaceProvider`s. The repo provider checks the root's `.pilotswarm-export` marker in a child process, then takes a lease on the session clone that holds the folder; it serves session clones and folders inside them only. For a turn, it asks the service to restore a clone that idle cleanup removed, and passes the service's note to PilotSwarm once. The plain-root provider checks the marker and nothing else: no leases. Both ask the attacher to mount a root that is not mounted, and to remount one that answers `ESTALE`. For a sandbox, the repo provider only reads files of the checkout, and never starts git in it: the service checks the commit with a git directory of its own. |
| `tools.mjs` | each worker | Agent tools: `create_session_clone`, `list_session_clones`, `remove_session_clone`. |
| `credential-helper.mjs` | each worker | The git credential helper each clone sets after an empty one. It sends the repo service the protocol, host and path git asks about. The service answers only for the remote of a repo it serves; it does not check that the remote is the calling clone's own. |
| `home-provider.mjs` | each worker | The home root's provider: each person's own folder (below). `defaultFolders` names the person's folder and the default extra folders; `ensureAttached` allows only the session owner's folder, makes it on first use and copies the starter files into it. A tool sandbox gets the folder read-only, except `.sandbox/<provider>`, which `describeForSandbox` makes for each sandbox provider. A session on the Worker follows no file below `.sandbox`. |
| `seed/home/`, `seed/shared/` | each worker, the repo pod | Starter files: a new person's folder gets `seed/home` (an `AGENTS.md`, a `notes` skill, a `summarizer` agent); the repo pod copies `seed/shared` into the shared folder at every start (a `README.md`, a `reviewer` agent, a `share-a-file` skill). |
| `index.mjs` | each worker | `register(worker)`: the providers (repo roots, plain roots from `PS_PLAIN_ROOTS`, the home root from `PS_HOME_ROOT`) and the tools, loaded through `PILOTSWARM_EXTENSION_MODULES`. |
| `plugin/` | each worker, the portal | The `repo-coder` agent, loaded through `PLUGIN_DIRS`. The portal lists and starts only agents it loads itself, so it loads this folder too. |

## The repo pod's disk

```text
/ws/a                     root 0755   the repo root, exported over NFS
  .pilotswarm-export      root 0644   the marker the providers check
  repos/<repo>.git        root        mirrors; sessions only read them
  remotes/<repo>.git      root        sandbox remotes; reached over HTTP, never through the mount
  sessions/               1000 0755   session clones, made as uid 1000 (the worker's uid)
/ws/shared                root 1777   a plain root, exported over NFS: every session may
  .pilotswarm-export      root 0644   read and write; the sticky bit keeps the marker
  README.md, .github/     root        starter files, copied from seed/shared at every start
/ws/home                  root 0755   the home root, exported over NFS
  .pilotswarm-export      root 0644
  users/                  1000 0755   users/<person>, made by workers on first use
    <person>/.sandbox/<provider>/     made for the first sandbox of a provider
/ws/.repo-service/        root        clone records, leases and removal records (not exported)
/ws/.nfsdcld/             root        the NFS server's client list (not exported)
```

Each root has the same path on the repo pod and in worker pods (`/ws/a`,
`/ws/shared`, `/ws/home`). The NFS server squashes root, so nothing that belongs to root
can be changed over NFS.

## Environment

Worker:

```text
PILOTSWARM_EXTENSION_MODULES=/app/packages/sdk/examples/repo-workspaces/index.mjs
PS_WORKSPACE_ROOTS=a=/ws/a                  repo roots: root name = its path in this pod
REPO_SERVICE_URL=http://repo-cache:8080     the tools and the credential helper use this one;
                                            the provider also reads REPO_SERVICE_URL_<NAME> per root
PS_PLAIN_ROOTS=shared=/ws/shared            optional plain roots: folders with no repo service,
                                            such as a shared folder or a log share; each needs
                                            the .pilotswarm-export marker
PS_PLAIN_ROOT_OWNERS='{"wintrial":{"dev:carol":"carol/trial1","dev:alice":"alice/trial1"}}'
                                            optional JSON map binding plain roots to exact per-owner
                                            folders (<provider>:<subject> -> relative folder)
PS_WINDOWS_ROOT=wintrial                    optional: the owner-bound plain root where a session with a
                                            Windows sandbox starts, in its owner's PS_PLAIN_ROOT_OWNERS
                                            folder and with no other folder. Set it on every Worker and
                                            portal. Without it, such a session needs an explicit workspace.
                                            A person without a folder in this root sees every Windows
                                            profile as unavailable, with the reason
PS_ONE_WRITER_PER_CLONE=1                   optional: only one command or save of a sandbox at a time writes in
                                            a clone, and the next one gets WORKSPACE_BUSY. Off by default
PS_HOME_ROOT=home=/ws/home                  optional: the root that holds each person's folder
                                            (users/<person>); needs the .pilotswarm-export marker
PS_DEFAULT_EXTRAS=shared                    optional, needs PS_HOME_ROOT: plain roots every session
                                            gets as extra folders of the same name
ATTACHER_SOCKET=/run/pilotswarm-attacher/sock   optional: the node attacher; a root that is not
                                            mounted in this pod is mounted through it on first use
PLUGIN_DIRS=/app/packages/sdk/examples/repo-workspaces/plugin   the repo-coder agent
```

### Owner-bound plain roots (`PS_PLAIN_ROOT_OWNERS` and `.pilotswarm-owner-bound`)

An owner-bound plain root restricts attach, sandbox/portal description, ref minting, and ref resolution to each owner's exact mapped folder:

- **Format:** `PS_PLAIN_ROOT_OWNERS` is a JSON object `{ "<rootName>": { "<provider>:<subject>": "<exact-relative-folder>" } }` (for example `{"wintrial":{"dev:carol":"carol/trial1","dev:alice":"alice/trial1"}}`). Duplicate JSON keys, `system`/`anonymous` providers, overlapping/nested folders, traversal segments, and roots not listed in `PS_PLAIN_ROOTS` (or `TSBX_REPO_EXTRA_ROOTS` on the repo service) are refused. An owner-bound root cannot be listed in `PS_DEFAULT_EXTRAS`.
- **Root marker (fail-closed across layers):** Place an empty regular file `<root>/.pilotswarm-owner-bound` (`root:root 0644`, never a symlink or group/other-writable) on the actual export next to `.pilotswarm-export`. The Worker (`ensureAttached` / `describeForSandbox`), portal pre-turn-1 projection (`describeForSandbox`), and repo service (`/v1/refs/mint`, and `/v1/refs/resolve` for bound roots or `ownerBound` refs) check it with `lstat` (honored only when owned by `uid 0` and not group- or other-writable; non-conforming markers are ignored with a deduplicated warning on unbound roots and refused on bound roots). On the repo service, at most one async fs operation (marker check or owner-bound folder walk) runs in flight per root with a 5 s marker classification cache so a hung mount never blocks the event loop or starves other roots; entering and leaving the hung state each log once with the start time. Transient lstat errors return `503 WORKSPACE_UNAVAILABLE` for the whole `/v1/refs/mint` or `/v1/refs/resolve` call (so a resolve batch mixing a bound `wintrial` ref with a `shared` ref retries as a whole and the AKS consumer treats it as retryable rather than dropping or hard-failing the folder). If a conforming marker is present without a map for that root (or a map is configured without a conforming marker), **all access on that root is refused** with an error log while other roots (such as `shared`) keep working. The portal file pane itself relies on the Worker's check rather than reading the marker directly, so every Worker, portal, and repo-service pod must run the updated image before exposing an owner-bound root.
- **Startup outage warning:** A malformed `PS_PLAIN_ROOT_OWNERS` value (such as invalid JSON or duplicate keys) throws during `register()` / `extraRootsFromEnv()` and stops Worker, portal, and repo-service startup. Always validate the JSON before rolling ConfigMaps.
- **Security boundary (Worker vs sandbox/portal):** On the Worker and portal, `PS_PLAIN_ROOT_OWNERS` is a level-1 path rule (like `home-provider.mjs`), not OS/UID isolation — the Worker mounts the whole root as uid 1000, so unsandboxed Worker `{ kind: "null" }` shells can still read/write sibling folders directly. Strong mutual isolation holds for Windows sandbox pods (separate per-owner SMB shares/mounts) and the portal file pane. Keep trial data disposable; Worker `{ kind: "null" }` attaches remain allowed for mapped owners.
- **Lexical aliases:** PilotSwarm's `validateWorkspaceText` / `prepareWorkspace` normalizes lexical aliases (`carol/trial1/`, `carol/./trial1`, `alice/../carol/trial1`) before calling `ensureAttached`, so aliases that resolve to the owner's own mapped folder are accepted while any path resolving elsewhere is refused.
- **Revocation & held-session pane limit:** Removing an owner from `PS_PLAIN_ROOT_OWNERS` immediately invalidates `/v1/refs/resolve` for their old refs and refuses future attaches and describes. Note that a Worker session already holding a previously opened path in the portal file pane keeps that pane view until the turn finishes or its workspace is cleared.

Repo service (`main()` in `repo-service.mjs` has the full list):

```text
REPO_SERVICE_ROOT=/ws/a                     the export root
REPO_SERVICE_ROOT_NAME=a                    its name in workspace records
REPO_SERVICE_REPOS={"duroxide": {"upstream": "https://github.com/microsoft/duroxide.git",
                                 "sandbox": true,
                                 "adopt": {"agents": true, "skills": true, "instructions": true}},
                    "tfenv": {"upstream": "https://github.com/tfutils/tfenv.git", "sandbox": true,
                              "adopt": {"agents": true, "skills": true, "instructions": true}}}
REPO_SERVICE_PUBLIC_URL=http://repo-cache:8080   how workers reach this service; a sandbox
                                            repo's remote is <this URL>/git/<repo>.git
REPO_SERVICE_CREDENTIAL_HELPER=!node /app/packages/sdk/examples/repo-workspaces/credential-helper.mjs
REPO_SERVICE_IDLE_CLONE_HOURS=168           remove a clone no session has used for this long
                                            (default 168 = 7 days; 0 = never; the test stamp uses 6)
TSBX_REPO_EXTRA_ROOTS=home=/ws/home,shared=/ws/shared
                                            optional comma list of extra non-repo roots (name=/path)
PS_PLAIN_ROOT_OWNERS='{"wintrial":{"dev:carol":"carol/trial1","dev:alice":"alice/trial1"}}'
                                            optional JSON map binding extra plain roots to exact per-owner
                                            folders (requires the root in TSBX_REPO_EXTRA_ROOTS)
```

The named sandbox routes need a service credential. On this service, set
`REPO_SERVICE_REF_MINT_TOKEN` (for Workers) and `REPO_SERVICE_HOST_TOKEN` (for the
portal host). `main()` passes them to `createRepoService()` as `refMintToken` and
`hostToken`. Without either, these routes are off. On each Worker, set
`REPO_SERVICE_MINT_TOKEN` to the value of `REPO_SERVICE_REF_MINT_TOKEN`; never give
a Worker the host credential. Add `_FILE` to a name to read a mounted secret. A
repo with `remote` instead of `sandbox` uses its real remote, and the
deployment then passes its own token minter (`mintToken`) to
`createRepoService()`.

Attacher (`attacher.mjs`):

```text
ATTACHER_ROOTS=a=repo-cache.pilotswarm.svc.cluster.local:/ws/a,shared=repo-cache.pilotswarm.svc.cluster.local:/ws/shared,home=repo-cache.pilotswarm.svc.cluster.local:/ws/home
ATTACHER_MOUNT_BASE=/mnt/ps
ATTACHER_SOCKET=/run/pilotswarm-attacher/sock
```

## What `adopt` does

`adopt` is set per repo, in `REPO_SERVICE_REPOS`, by the deployment. A file in
the repo cannot turn it on. The service returns it with every lease, the
provider hands it to PilotSwarm, and PilotSwarm then adopts the repo's
`.github/agents`, `.github/skills` and instruction files (`AGENTS.md` and the
like) for sessions whose working folder is in that repo's clone. Only an exact
`true` counts; a repo with no `adopt` adopts nothing. Repo MCP servers and
hooks never run, whatever it says. Proposal section 4.6 has the rules.
duroxide has `.github/copilot-instructions.md` and a skill, so a session in a
duroxide clone gets both. tfenv adds agents. An adopted agent runs as a native
task on the session's model (its own `model` line is dropped). Native tasks
are always on: workers run with `PILOTSWARM_NATIVE_SUBAGENTS=sync` (an `off`
is ignored) and the `copilot.native_tasks` feature flag is always on. Agents that work through GitHub
issues or `gh` cannot do their job against the sandbox remote.

## Each person's own folder

With `PS_HOME_ROOT`, every session gets its person's folder, and the plain
roots in `PS_DEFAULT_EXTRAS` as extra folders. Where the working folder is:

```text
The session has no workspace      ->  cwd = /ws/home/users/<person>
                                      extra folders: shared
The session works in a repo clone ->  cwd = the clone
                                      extra folders: home (= /ws/home/users/<person>), shared
```

Folder names: a signed-in person's email, lowercased, with other characters
as `_` (`Ada@Example.com` -> `ada_example.com`); `_anon` for a portal without
sign-in (everyone shares it). System sessions and their sub-agents get no
default folders: they run as before.

What the person's folder gives the session, also while it works in a clone:

| File | What happens |
|---|---|
| `AGENTS.md` | Instructions for every session. The CLI reads it when the folder is the working folder; in a clone, PilotSwarm adds it to the system message, before the repo's |
| `.github/agents/*.agent.md` | Agents, run as native tasks. The repo's agent wins a name clash |
| `.github/skills/<name>/SKILL.md` | Skills. The repo's skill wins a name clash |

The owner rule: a session may attach only its own person's folder. This is a
path rule against mistakes, not a wall: every session runs as uid 1000.

### The home folder in a tool sandbox

A sandbox reads the whole home folder of its person, and writes only in the
folder of its own provider. It also starts there, when the home is its working
folder:

```text
/ws/home/users/<person>/                 read-only in every sandbox
  AGENTS.md, .github/                    the person's own instructions, agents and skills
  .sandbox/                              read-only
    aks/                                 a sandbox of the provider "aks" reads and writes here
    docker/                              a sandbox of the provider "docker" reads and writes here
```

- **Why read-only:** sessions on the worker follow the files of the home folder
  with the rights of the worker. A sandbox must not be able to change them.
- **One folder for each provider.** All sandboxes of one provider share it, and
  the sandboxes of another provider only read it.
- `describeForSandbox` makes both folders when they are missing. When one of
  them is a link or a file, it refuses the home folder, names the path, and says
  that the person must rename it. A sandbox could write where a link points.
- **On the worker, nothing below `.sandbox` is followed.** `ensureAttached`
  answers `sandboxWritable: true` for it, by the real path. The session can
  still read and write there.
- Sessions in a sandbox also load the skills and agents in the folder of their
  provider (`.github/skills`, `.github/agents`). The person can move one that is
  good to the same place in the home folder. Then all sessions have it.

## Loading an agent or a skill by path

Any agent or skill file in the session's folders can be loaded without
moving there (proposal section 4.12):

```text
load_agent({ path: "notes/tools/finder.agent.md" })     the turn ends; the next turn
                                                         runs it through the task tool
load_skill({ path: "/ws/shared/.github/skills/share-a-file" })   the body at once
load_agent({ unload: "finder" }), load_skill({ unload: "share-a-file" })
```

A relative path starts at the working folder. A load is saved with the
session and read again every turn, so edits take effect. It wins over the
repo's and the person's own agent or skill of the same name. The starter
agent and skill in `/ws/shared` are there to be loaded this way.

## How an agent works

Start working in a repo:

```text
1. create_session_clone({ repo: "duroxide" })   -> { workspace: { root: "a", folder: "sessions/<tree>/duroxide" } }
2. set_session_workspace(workspace)             -> this turn ends; the next one runs in the clone
   or spawn_agent({ task, workspace })          -> a sub-agent works there
3. git switch -c agent/<topic>; edit; commit
4. git push -u origin agent/<topic>             -> the sandbox remote; the helper supplies a token
```

Add the shared folder next to the clone, as an extra folder (section 4.10).
With `PS_DEFAULT_EXTRAS=shared` (the release stamp) every session has it
already; the record's own entry then takes its place:

```text
set_session_workspace({ extra: { shared: { root: "shared" } } })
                                              -> ready in this turn at /ws/shared;
                                                 the working folder stays the clone
set_session_workspace({ extra: { shared: null } })  -> removes it again
```

`createWorkspaceProvider()` in `index.mjs` combines the plain-root provider
with the repo provider (`combineWorkspaceProviders`). A plain root that has a
repo root's name, or whose path overlaps a repo root's path, stops the worker
at start.

## Idle cleanup

A clone that no session has used for `REPO_SERVICE_IDLE_CLONE_HOURS` is
removed. "Used" means a session took or released a lease on it: every turn
takes one, and a session releases it when it leaves the worker. A clone with
a live lease entry is never removed. Set it longer than the longest command that
somebody runs in a clone: a running command alone does not keep the clone. Pushed branches live in the remote, so
they outlast the clone; uncommitted and unpushed work does not. A clone that a
tool sandbox mounted stays until PilotSwarm gives it back at the end of that
sandbox. The option `sandboxHasPod` can free it earlier, when the sandbox has no
pod.

```text
Every 1 to 15 minutes (a twelfth of the idle time):
1. For each clone idle longer than the limit, with no live lease entry:
   a. look inside it, as the session uid: branch, commit, uncommitted
      changes, commits no remote has
   b. delete it (and its tree folder, when it was the last clone there)
   c. keep a removal record, and log one JSON line: event "clone.removed"

When a session of that tree next runs a turn in the clone:
2. The provider finds the folder missing -> POST /v1/clones/restore
3. The service makes a fresh clone at the same path (only after an idle
   removal; a clone removed on request stays removed) -> "clone.restored"
4. The turn runs. Each session that used the old clone gets one note in
   its prompt: when and why it was removed, what was lost, the last branch
   and commit, and how to get a pushed branch back. The note is also in
   the session's history.
```

Checks never restore: the check behind `set_session_workspace` or
`spawn_agent` attaches with `purpose: "check"` and gets `WORKSPACE_FOLDER_MISSING`.
The agent can then call `create_session_clone`, whose answer shows the old
removal.

Where to look afterwards:

```text
list_session_clones()          this tree's clones (last use, when each goes) and removed clones
GET /v1/clones?rootSessionId=  the same, from the repo service
the repo pod's log             one JSON line per clone.created, clone.removed, clone.restored,
                               clone.remove_failed; kept by the cluster's log collector
```

On the Azure stamp, the log lines are in Log Analytics, table `ContainerLogV2`
(kept 30 days by default). Each line is stored as parsed JSON, so its fields
can be queried directly:

```kusto
ContainerLogV2
| where ContainerName == "repo-service" and tostring(LogMessage.event) startswith "clone."
| project TimeGenerated, Event = tostring(LogMessage.event), Checkout = tostring(LogMessage.checkout),
          Reason = tostring(LogMessage.reason), Branch = tostring(LogMessage.branch),
          Unpushed = toint(LogMessage.unpushedCommits), Dirty = tobool(LogMessage.dirty)
```

The removal records stay in the service's state file for a year.

## Run it on your laptop

`scripts/local-pilotswarm.sh` runs the whole platform on one machine, this
example included, with no NFS and no Kubernetes:

| Piece | Where |
|---|---|
| PostgreSQL | the `pilotswarm-pg` container (`DATABASE_URL` in `.env`), started if it is stopped |
| Portal | `http://localhost:3001`, with dev sign-in (pick Ada, Alice, Bob, Carol or Dave) and 2 workers inside the portal process |
| Repo service | `http://127.0.0.1:8080`, with the same two repos as the release environment |
| Folders | `~/pilotswarm-local/ws/a`, `shared` and `home`: plain folders with the marker, in place of the NFS exports |

```text
scripts/local-pilotswarm.sh up        start everything
scripts/local-pilotswarm.sh restart   after a code change
scripts/local-pilotswarm.sh down      stop; `reset` also deletes the folders; `logs` follows the logs
```

It needs `.env` with `DATABASE_URL` (local PostgreSQL) and `GITHUB_TOKEN` (a
GitHub Copilot token). Everything runs as you, so nothing is root-owned: the
shared folder's starter files are read-only only by their mode. NFS itself
(mounts, stale mounts, root squash) is not covered.

## Deploying it

The Azure deployment ships this example when `WORKSPACES_ENABLED=true` is in
the environment settings (default `false`). Set `USER_POOL_MIN_COUNT=2` too,
so cross-node tests have two worker nodes:

```text
deploy/Dockerfile.repo-cache                        the repo pod image: git, the NFS server, this folder
deploy/Dockerfile.worker                            + git, nfs-common, this folder
deploy/Dockerfile.portal                            + plugin/, git (canvas commands)
deploy/providers/azure/services/repo-cache/         the repo-cache service (bicep: manifest container + Flux)
deploy/providers/azure/services/base-infra/bicep/aks.bicep   the `repocache` node pool: one node, no
                                                    autoscaling, tainted so only the repo pod runs there
deploy/providers/azure/gitops/repo-cache/           the repo pod: Deployment (init layout, repo-service,
                                                    privileged nfs), disk, Service (2049, 8080),
                                                    NetworkPolicy (8080 from worker pods only)
deploy/providers/azure/gitops/worker/components/workspaces/   the attacher DaemonSet and the worker patch
deploy/providers/azure/gitops/portal/components/workspaces/   the portal's PLUGIN_DIRS, the Workspace tab
                                                    (the roots at /ws), and canvas commands on
deploy/scripts/lib/workspaces.mjs                   the switch: deploy repo-cache, and add the two
                                                    components to the staged worker and portal overlays
```

The nodes need the kernel NFS server module (`nfsd`); Azure Linux has it. The
NFSv4 root of the repo pod's server is a small in-memory folder with the disk
mounted under it: the kernel cannot export a container's own root (overlayfs).

Turning the switch off later stops deploying these parts but does not remove
what is running: Flux keeps the repo pod from its last upload, and the node
pool stays. To remove them, delete the `repo-cache` Flux configuration
(`az k8s-configuration flux delete`; Flux then deletes the pod and its disk)
and the node pool (`az aks nodepool delete --name repocache`).

What a copy with real repos changes: its repo list and `adopt` per repo, real
remotes with a token minter that uses the deployment identity, server-side
branch rules in its git servers instead of the sandbox hook, and the worker
registry the lease rules read (`isWorkerAlive`). Without `isWorkerAlive`, only
an entry's age decides. Proposal section 12.2 has the list.

## Tests

- `test/unit/repo-workspaces-example.test.mjs`: the service rules.
- `test/unit/repo-workspaces-phase3.test.mjs`: the sandbox remote, clones made
  as another uid than the mirror's owner, the attacher, the plain-root provider.
- `test/unit/repo-workspaces-idle-cleanup.test.mjs`: idle cleanup, removal
  records, restore and the one-time note (I1 to I8).
- `test/unit/repo-workspaces-home.test.mjs`: the home provider: folder names,
  first use and starter files, the owner rule, the settings (H1 to H5).
- `test/unit/tools-sandbox-home-readonly.test.mjs` and
  `test/local/tools-sandbox-home-readonly.test.js`: the home folder in a tool
  sandbox, and what a session on the Worker follows there.
- `test/unit/repo-workspaces-sandbox-git.test.mjs`: no git setting that a sandbox
  can write starts a program on the Worker or in the service, and no session on
  the Worker gets a clone that a sandbox used.
- `test/local/repo-workspaces.test.js`: a real worker, including a git clone
  and a log share mounted at once, and a clone removed while idle and made
  again on the next turn (I9).
- `deploy/scripts/test/workspaces.test.mjs`: the switch and the rendered
  Kubernetes objects.
