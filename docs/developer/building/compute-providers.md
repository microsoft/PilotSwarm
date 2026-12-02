# Writing a compute provider

A compute provider is worker code that runs a session's Copilot runtime
outside the worker, in a sandbox that the provider manages. PilotSwarm keeps
the session's state in its session store, keeps every model key, and runs
the tool handlers. Your provider opens a sandbox for each turn, restores it
from the stored archive when it must, and packs its state into one archive
after the turn.

This guide is for people who build a deployment. It covers who does what,
the interface, the target settings, the rules, and how to test a provider.
The only state policy so far is `store-owned`: the session store owns the
session's state, and the sandbox is a disposable warm cache. The design,
with every rule and why, is
[docs/proposals/remote-compute-targets.md](../../proposals/remote-compute-targets.md).
The worker and session options are in
[Compute targets](../reference/configuration.md#compute-targets).

## Who does what

| Part | Trust | What it does |
|---|---|---|
| The worker (PilotSwarm) | Trusted | Holds the model keys, the CMS and orchestration connections, and the tool handlers. To run a turn, it probes the session store, calls your provider for a lease, checks the head the sandbox reports, drives the runtime over the Copilot SDK, and commits the archive with a conditional write. It never unpacks the archive. |
| Your provider | Trusted code inside the worker process | Manages sandboxes. Opens one lease per turn, restores a sandbox from the stored archive when it does not hold the stored head, packs the sandbox's state into one archive, and cleans up. |
| The remote runtime | Untrusted | The Copilot runtime and its native tools (the shell, file edits) in the sandbox. It gets placeholders instead of keys; every model request it makes comes back through the worker. |
| The session store | Trusted; only the worker reaches it | Holds the session's archive chain and the worker's turn records. The worker's default stores (`SessionBlobStore` and `FilesystemSessionStore`) do this. |

## The interface

```ts
interface ComputeProvider {
    readonly kind: string;                                      // the targets' kind
    readonly supportedStatePolicies: readonly ComputeStatePolicy[];   // ["store-owned"]
    openStoreOwned?(request: RemoteStoreOwnedOpenRequest): Promise<RemoteStoreOwnedLease>;
    releaseSession?(request: ComputeSessionReleaseRequest): Promise<void> | void;  // best effort
    dispose?(): Promise<void> | void;
}

interface RemoteStoreOwnedOpenRequest {
    readonly sessionId: string;                    // 1 to 128 letters, digits, - or _
    readonly epoch: number;                        // the transcript epoch; 0 first
    readonly target: Readonly<StoreOwnedTarget>;   // target.target.config is yours; maxArchiveBytes; deadlinesMs
    readonly turnKey: string;
    readonly requestHandler: RemoteRuntimeRequestHandler;   // the worker's model broker for this turn
    readonly expectedHead: RemoteStoreOwnedHead | null;     // { version, contentHash } in the store, or null
    readonly readArchive: () => Promise<SnapshotArchiveRead | null>;
    readonly signal?: AbortSignal;
}

interface RemoteStoreOwnedLease {
    readonly client: CopilotClient;                // started, created for this turn
    readonly hostId: string;                       // a name for the sandbox; not empty
    readonly reusedWarm: boolean;                  // the sandbox already held expectedHead
    readonly hydratedHead: RemoteStoreOwnedHead | null;
    dehydrateArchive(request: RemoteStoreOwnedDehydrateRequest): Promise<RemoteStoreOwnedArchive>;
    invalidateWarmCache?(reason: string): Promise<void> | void;
    acknowledgeCommit?(head: RemoteStoreOwnedHead): Promise<void> | void;
    close(): Promise<void>;
}

interface RemoteStoreOwnedDehydrateRequest { readonly sessionId: string; readonly epoch: number; readonly signal?: AbortSignal }
interface RemoteStoreOwnedArchive { archiveBytes: Uint8Array; codec: "gzip" | "brotli"; rawSizeBytes?: number }
```

`pilotswarm-sdk` exports these types, except two: `CopilotClient` comes from
`@github/copilot-sdk`, and `RemoteRuntimeRequestHandler` is only passed on.

| Member | What it means |
|---|---|
| `kind` | The `kind` of the targets this provider serves. One provider per kind. |
| `supportedStatePolicies` | Must list `"store-owned"`. |
| `openStoreOwned` | Opens one turn's lease. Without it, `start()` refuses an enabled `store-owned` target of this kind. |
| `releaseSession` | A session on one of your targets was deleted (`reason: "deleted"`). Never sent for a session that completed, failed or was cancelled. |
| `dispose` | Called once, when the worker stops. The worker waits at most 10 s. |
| `client` | A started `CopilotClient` for this turn of this session. The worker creates or resumes the session's conversation on it. |
| `hostId` | A name for the sandbox. Not empty. |
| `reusedWarm` | `true` when the sandbox already held `expectedHead` and skipped the download. |
| `hydratedHead` | The stored head that the sandbox's state matches now: `expectedHead` after a cache hit or a restore; `null` only for a fresh sandbox when the store has no head. |
| `dehydrateArchive` | Packs the sandbox's state into one archive after the turn. |
| `invalidateWarmCache` | Called when the sandbox's state may differ from the stored head: the next open must restore it. |
| `acknowledgeCommit` | Called when the archive this lease packed was stored as this head: the sandbox may label its state with it. |
| `close` | Ends the worker's connection for this turn. It does not destroy the sandbox. |

Register the provider on the worker before `start()`, with the
`computeProviders` option or in code:

```js
worker.registerComputeProvider(provider);
```

### A skeleton

The sandbox calls (`acquireSandbox`, `restore`, `pack` and the rest) stand
for your platform's API; PilotSwarm does not define them. Use the
`@github/copilot-sdk` version that `pilotswarm-sdk` depends on, so the client
and handler types match.

```ts
import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";
import type {
    ComputeProvider,
    ComputeSessionReleaseRequest,
    RemoteStoreOwnedArchive,
    RemoteStoreOwnedDehydrateRequest,
    RemoteStoreOwnedHead,
    RemoteStoreOwnedLease,
    RemoteStoreOwnedOpenRequest,
    SnapshotCodec,
} from "pilotswarm-sdk";

/** Your platform's sandbox. */
interface Sandbox {
    readonly id: string;
    readonly runtimeUrl: string;        // where the sandbox's Copilot runtime listens
    readonly connectionToken: string;
    head: RemoteStoreOwnedHead | null;  // the stored head its state matches, or null
    reset(signal?: AbortSignal): Promise<void>;                                   // empty state
    restore(bytes: Uint8Array, codec: SnapshotCodec, signal?: AbortSignal): Promise<void>;
    pack(maxBytes: number, signal?: AbortSignal): Promise<RemoteStoreOwnedArchive>;
}
declare function acquireSandbox(sessionId: string, config: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<Sandbox>;
declare function deleteSandboxes(sessionId: string): Promise<void>;
declare function closeAllSandboxes(): Promise<void>;

function sameHead(a: RemoteStoreOwnedHead | null, b: RemoteStoreOwnedHead | null): boolean {
    return a === null || b === null ? a === b : a.version === b.version && a.contentHash === b.contentHash;
}

export const myProvider: ComputeProvider = {
    kind: "my-provider",
    supportedStatePolicies: ["store-owned"],

    async openStoreOwned(request: RemoteStoreOwnedOpenRequest): Promise<RemoteStoreOwnedLease> {
        const sandbox = await acquireSandbox(request.sessionId, request.target.target.config, request.signal);
        const reusedWarm = sandbox.head !== null && sameHead(sandbox.head, request.expectedHead);
        if (!reusedWarm) {
            sandbox.head = null;
            if (request.expectedHead === null) {
                await sandbox.reset(request.signal);
            } else {
                // Errors of readArchive() propagate unchanged. It returns null only when expectedHead is null.
                const archive = await request.readArchive();
                if (archive === null) throw new Error("no stored archive");
                await sandbox.restore(archive.archiveBytes, archive.codec, request.signal);
                sandbox.head = { version: archive.version, contentHash: archive.contentHash };
            }
        }
        // A new client for this turn, created with this turn's handler, unchanged.
        const client = new CopilotClient({
            connection: RuntimeConnection.forUri(sandbox.runtimeUrl, { connectionToken: sandbox.connectionToken }),
            requestHandler: request.requestHandler,
        });
        await client.start();
        return {
            client,
            hostId: sandbox.id,
            reusedWarm,
            hydratedHead: sandbox.head,
            dehydrateArchive: (dehydrate: RemoteStoreOwnedDehydrateRequest) =>
                sandbox.pack(request.target.maxArchiveBytes, dehydrate.signal),
            invalidateWarmCache: () => { sandbox.head = null; },
            acknowledgeCommit: (head: RemoteStoreOwnedHead) => { sandbox.head = head; },
            close: async () => { await client.stop(); },
        };
    },

    async releaseSession(request: ComputeSessionReleaseRequest): Promise<void> {
        await deleteSandboxes(request.sessionId);
    },

    async dispose(): Promise<void> {
        await closeAllSandboxes();
    },
};
```

## The target

A target that a store-owned provider serves:

```js
computeTargets: [{
    id: "sandboxes",
    kind: "my-provider",
    statePolicy: "store-owned",
    enabled: true,
    storeOwned: {                           // optional; the values shown are the defaults
        maxArchiveBytes: 16 * 1024 * 1024,  // integer from 1 to 16 MiB; may only lower the cap
        deadlinesMs: {                      // each an integer from 1 ms to 1 h
            open: 60_000,                   // openStoreOwned, with any archive read it makes
            read: 60_000,                   // the head probe, and the archive read
            dehydrate: 120_000,             // dehydrateArchive
            commit: 60_000,                 // the conditional write to the session store
        },
    },
    config: {},                             // plain JSON for your provider
}],
```

- `storeOwned` holds only `maxArchiveBytes` and `deadlinesMs`, and
  `deadlinesMs` holds only `open`, `read`, `dehydrate` and `commit`. Any
  other key, or a value that is not an integer in its range, stops `start()`.
- The default deadlines are `STORE_OWNED_DEFAULT_DEADLINES_MS`. Two deadlines
  are fixed: the native create or resume on your client (60 s), and the
  disconnect (5 s).
- `start()` also needs a session store that keeps opaque archives. The
  default stores do. A custom `sessionStore` must pass
  `supportsOpaqueArchives(store)`: the versioned snapshot methods, plus
  `probeSnapshotArchive`, `commitSnapshotArchive`, `readSnapshotArchive` and
  `readTrustedTurnCommit`.
- `parseStoreOwnedTarget(target)` checks an enabled target's `storeOwned`
  settings as `start()` does, and returns the resolved bounds. Your open
  request carries them as `request.target`.

## What happens every turn

```
1. The worker probes the store for the session's head: (version, contentHash), or none.
2. If the head already carries this turn's key, the worker returns the stored
   result. Your provider is not called.
3. The worker calls openStoreOwned with expectedHead and readArchive. A sandbox
   that holds expectedHead skips the download; any other calls readArchive()
   and restores the archive.
4. The worker checks hydratedHead against expectedHead, binds lease.client to
   the session, and creates the conversation (no stored head) or resumes it.
5. The turn runs. Model requests and tool calls come back to the worker.
6. The worker disconnects the conversation. A turn that was stopped, cancelled
   or lost its runtime connection commits nothing: invalidateWarmCache, close.
7. Any other result, an error included: dehydrateArchive, then a commit that
   succeeds only if the head is still the one the worker probed.
   Committed: acknowledgeCommit(head), close.
   Conflict: invalidateWarmCache, close. The next turn restores whatever won.
```

Each turn may run on a different worker and land on a different sandbox. The
design shows the whole sequence in
[section 8.3](../../proposals/remote-compute-targets.md#83-one-turn).

## Rules

- **A new client for each lease, with the worker's handler.** The worker makes
  a new model request handler for each turn and passes it as
  `request.requestHandler`. Create the turn's `CopilotClient` with it as the
  `requestHandler` option, unchanged, start the client, and return it as
  `lease.client`. Stop it in `close()`. Never reuse a client from an earlier
  turn: a handler serves only the binding whose model grant it first uses, so
  it refuses a later turn's model requests. Reuse a warm sandbox, never a
  client. A client serves one session at a time; if several sessions share a
  sandbox host, give each lease its own client.
- **Restore exactly `expectedHead`.** Compare `(version, contentHash)` with
  `expectedHead`. Call `readArchive()` only to restore. It reads at most once
  per turn, and it refuses when the stored head is no longer the one the turn
  probed; then fail the open. Report `hydratedHead` and `reusedWarm`
  truthfully. A sandbox that holds state when the store has none must be
  reset, not reported as warm.
- **Never read the worker's files.** The sandbox's state comes from
  `readArchive()` alone, never from the worker's session directory or any
  other worker path. Put no worker file, environment variable or credential
  in the sandbox. Do not unpack the archive on the worker; hand the bytes to
  the sandbox as they are.
- **Decide what the archive holds.** The archive is the only thing that
  carries a session from one turn to the next; the agent's shell and file
  edits work on the sandbox's own disk, and session workspaces are not
  available on a compute target yet. Pack the runtime's session state, which
  the next sandbox needs to resume the conversation, and the session's work
  folder. Leave out caches, dependencies and anything the agent can fetch
  again. Anything you leave out is lost when the sandbox is replaced or the
  next turn runs elsewhere.
- **Give each session a stable work folder.** Start the runtime in the same
  folder path on every turn, and always archive that folder. To the agent it
  then behaves like a private working folder that persists across turns and
  workers. A changed path can miss the model's prompt cache and breaks paths
  the agent remembers.
- **Harden the archive inside the sandbox.** The sandbox unpacks an archive
  that an earlier untrusted sandbox produced. Extract it in the sandbox only,
  as an unprivileged user, into an empty staging directory. Limit the entry
  count, each entry's size, the total unpacked size and the compression
  ratio. Refuse absolute paths, `..` segments, links that leave the staging
  directory, and special files.
- **Keep the sandbox away from the worker's systems.** It must not reach the
  CMS, the orchestration database, the session store, the worker's identity
  endpoints or any worker credential. PilotSwarm adds no handshake or
  encryption of its own, so your client transport must authenticate the
  sandbox and protect the traffic. The design record lists the five
  requirements every transport must meet:
  [Transport between the worker and the sandbox](../../proposals/remote-compute-targets.md#91-transport-between-the-worker-and-the-sandbox).
- **Stay under the cap.** One archive holds at most 16 MiB
  (`REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES`), or the target's lower
  `request.target.maxArchiveBytes`. An empty archive, or one over the cap, is
  not stored and the turn ends as an error, so a session whose archive
  outgrows the cap cannot commit further turns. Declare the `codec` you used
  (`gzip` or `brotli`); the worker never guesses it.
- **Honour each `signal`.** The worker aborts it when the phase's deadline
  passes or the turn is cancelled. A lease that you return after the deadline
  is closed at once.
- **Implement `invalidateWarmCache`.** Without it, a hydrate mismatch ends the
  turn as an error instead of a retry.
- **Release is best effort, so clean up on your own.** `releaseSession` is a
  hint, not proof that anything stopped. The worker waits at most 5 s for
  each call, and may send it more than once. Some deletes send nothing: a
  delete through `PilotSwarmClient.deleteSession`, or of a session with no
  live orchestration. Expire idle sandboxes and orphaned resources yourself.

### Errors

Throw a plain `Error` when something fails. The worker wraps it in an error
with fixed text and keeps yours only as its cause, so text from the sandbox
never chooses a recovery. Rethrow errors of `readArchive()` unchanged: they
carry their own code. Do not throw `StoreOwnedError` or `OpaqueArchiveError`
yourself: the worker can pass them through unchanged, and they end the turn
for good (a `StoreOwnedError` unless its `terminal` is `false`).

"Retried" means the turn fails and a later attempt starts again from the
stored head. "Ends the turn" means the turn settles as an error that is not
retried.

| What happens | Result | Code |
|---|---|---|
| `openStoreOwned` throws | Retried | `STORE_OWNED_OPEN_FAILED` |
| A phase passes its deadline | Retried | `STORE_OWNED_DEADLINE` |
| The stored head moved while the turn opened (`readArchive()` refuses) | Retried | `STORE_OWNED_HYDRATE_MISMATCH` |
| The stored archive does not match its SHA-256, or is over the cap | Ends the turn | `ARCHIVE_CORRUPT`, `ARCHIVE_TOO_LARGE` |
| The lease lacks a member or has a wrong type | Ends the turn | `STORE_OWNED_LEASE_INVALID` |
| `hydratedHead` is not `expectedHead`, or `reusedWarm` is `true` with no stored head | The cache is dropped and the turn does not run. Retried, or ends the turn without `invalidateWarmCache` | `STORE_OWNED_HYDRATE_MISMATCH` |
| The lease's client is still bound to another session | The lease is closed; retried | `REMOTE_RUNTIME_BOUND` |
| The conversation cannot be created or resumed on the client | The cache is dropped; retried | `REMOTE_RUNTIME_UNAVAILABLE` |
| The runtime connection is lost during the turn | Nothing committed; retried | `REMOTE_RUNTIME_UNAVAILABLE`, or unpublished `transport_loss` |
| `dehydrateArchive` throws | The cache is dropped; retried | `STORE_OWNED_DEHYDRATE_FAILED` |
| The archive is empty or over the cap, or the turn's result is too large for its record | Nothing stored; ends the turn | `ARCHIVE_INVALID`, `ARCHIVE_TOO_LARGE` |
| `invalidateWarmCache`, `acknowledgeCommit` or `close` throws | Ignored; a failed `acknowledgeCommit` drops the cache | None |

Two failures come from the session's configuration, not from your provider,
and end the turn: the worker's broker refused a model request
(`STORE_OWNED_BROKER_REFUSED`), or the runtime refused the tool declarations
as duplicates (`STORE_OWNED_SESSION_UNAVAILABLE`). The design lists every
failure in
[section 8.6](../../proposals/remote-compute-targets.md#86-failures-and-recovery).

## Testing your provider

- **Fakes for PilotSwarm's side.**
  `packages/sdk/test/local/remote-store-owned.test.js` drives the store-owned
  turn with a fake provider over in-memory sandboxes (`makeProvider`) and the
  real `FilesystemSessionStore`. Its cases make a checklist: a cold sandbox, a
  warm one, a replaced one, a head that moved, a conflict, a lost connection,
  an oversized archive, a lease that reports the wrong head, and an open past
  its deadline. Run it with
  `npm run test:local:remote-store-owned --workspace=packages/sdk`.
- **The store contract.** `packages/sdk/test/local/snapshot-opaque-archive.test.js`
  checks the filesystem store and the blob store, on an in-memory container
  (`test/helpers/fake-container-client.js`).
- **Unit tests of your lease** against a fake of your platform: compare the
  head, read the archive only to restore, report the head truthfully, honour
  the signal, stay under the cap, and give every lease a new client.
- **Fakes do not prove containment.** They prove control flow only. On your
  real platform, show cold, warm and replaced sandboxes, a hydrate mismatch,
  every deadline, a worker killed mid-turn, crafted archives refused, orphan
  cleanup after a delete that sent no release, and that the sandbox cannot
  reach the CMS, the store or the worker's identity.
- **Break each rule on purpose** and check that a test fails. A test that
  cannot fail hides the bug it was written for.

## Rollout

The release that first lets workers enable a compute target is deployed by
stop, deploy, start, not by a rolling update: during a rolling update, a
worker of an earlier release can take a turn of a session on a target and run
it locally. Enable compute targets only after every worker runs the new
release. The steps, and the rollback with a query that lists the sessions
placed on a target, are in the deployment guide:
[Enabling compute targets](../deploy/aks.md#enabling-compute-targets-stop-deploy-start).
