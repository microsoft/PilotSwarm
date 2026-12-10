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
| `reusedWarm` | `true` when the sandbox already held `expectedHead` and skipped the download. A lease that reports it must implement `invalidateWarmCache`. |
| `hydratedHead` | The stored head that the sandbox's state matches now: `expectedHead` after a cache hit or a restore; `null` only for a fresh sandbox when the store has no head. |
| `dehydrateArchive` | Packs the sandbox's state into one archive after the turn. Throws an error with code `ARCHIVE_TOO_LARGE` when it will not pack more than `maxArchiveBytes`. |
| `invalidateWarmCache` | Called when the sandbox's state may differ from the stored head: the next open must restore it. It also fences this lease's own later `acknowledgeCommit`. |
| `acknowledgeCommit` | Called when the archive this lease packed was stored as this head: the sandbox may label its state with it, unless this lease has invalidated its cache. It is the only call that sets the label. |
| `close` | Ends the worker's connection and the lease for this turn; once it has settled, the sandbox may be leased again. It does not destroy the sandbox. |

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
    generation: number;                 // changed on every lease; a call of an older lease changes nothing
    reset(signal?: AbortSignal): Promise<void>;                                   // empty state
    restore(bytes: Uint8Array, codec: SnapshotCodec, signal?: AbortSignal): Promise<void>;
    // Throws an error with code "ARCHIVE_TOO_LARGE" (an OpaqueArchiveError, say) when the state will not fit in maxBytes.
    pack(maxBytes: number, signal?: AbortSignal): Promise<RemoteStoreOwnedArchive>;
    release(): void;                    // ends the lease: the sandbox may be leased again
}
// A sandbox of the session that no open lease holds: its warm one when that is free, else a new one.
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
        // This lease's generation: a call the worker stopped waiting for may settle after a later lease opened, and must not touch it.
        const generation = ++sandbox.generation;
        const current = () => sandbox.generation === generation;
        // Set by this lease's invalidateWarmCache: an acknowledgeCommit of this lease that settles after it must not label the sandbox.
        let invalidated = false;
        const reusedWarm = sandbox.head !== null && sameHead(sandbox.head, request.expectedHead);
        let hydratedHead = reusedWarm ? sandbox.head : null;
        // The label is cleared for the whole lease; only acknowledgeCommit sets it again.
        sandbox.head = null;
        let client: CopilotClient;
        try {
            if (!reusedWarm) {
                if (request.expectedHead === null) {
                    await sandbox.reset(request.signal);
                } else {
                    // Errors of readArchive() propagate unchanged. It returns null only when expectedHead is null.
                    const archive = await request.readArchive();
                    if (archive === null) throw new Error("no stored archive");
                    await sandbox.restore(archive.archiveBytes, archive.codec, request.signal);
                    hydratedHead = { version: archive.version, contentHash: archive.contentHash };
                }
            }
            // A new client for this turn, created with this turn's handler, unchanged.
            client = new CopilotClient({
                connection: RuntimeConnection.forUri(sandbox.runtimeUrl, { connectionToken: sandbox.connectionToken }),
                requestHandler: request.requestHandler,
            });
            await client.start();
        } catch (error) {
            sandbox.release();
            throw error;
        }
        return {
            client,
            hostId: sandbox.id,
            reusedWarm,
            hydratedHead,
            dehydrateArchive: (dehydrate: RemoteStoreOwnedDehydrateRequest) =>
                sandbox.pack(request.target.maxArchiveBytes, dehydrate.signal),
            invalidateWarmCache: () => { invalidated = true; if (current()) sandbox.head = null; },
            acknowledgeCommit: (head: RemoteStoreOwnedHead) => { if (current() && !invalidated) sandbox.head = head; },
            // The sandbox is free again only once close has settled.
            close: async () => {
                try { await client.stop(); } finally { if (current()) sandbox.release(); }
            },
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
            read: 60_000,                   // the store reads at the turn's start, and the archive read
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
- The default deadlines are `STORE_OWNED_DEFAULT_DEADLINES_MS`. Three bounds
  are fixed: the native create or resume on your client (60 s), the
  disconnect (5 s), and each of the lease's own calls (`invalidateWarmCache`,
  `acknowledgeCommit`, `close`): 5 s, or the `open` deadline when that is
  lower (`STORE_OWNED_LEASE_CALL_MAX_MS`).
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
   that holds expectedHead and no open lease skips the download; any other
   calls readArchive() and restores the archive. The sandbox's head label is
   cleared for the lease.
4. The worker checks hydratedHead against expectedHead, binds lease.client to
   the session, and creates the conversation (no stored head) or resumes it.
5. The turn runs. Model requests and tool calls come back to the worker.
6. The worker disconnects the conversation. A turn that was stopped, cancelled
   or lost its runtime connection commits nothing: invalidateWarmCache, close.
7. Any other result, an error included: dehydrateArchive, then a commit that
   succeeds only if the head is still the one the worker probed. A turn
   cancelled by then commits nothing: invalidateWarmCache, close. An archive
   over the cap, or ARCHIVE_TOO_LARGE thrown, stores nothing and ends the
   turn: invalidateWarmCache, close.
   Committed: acknowledgeCommit(head), which labels the sandbox again; close.
   One that does not answer in time: invalidateWarmCache, close, on the same
   lease; the acknowledgement may still land later and must label nothing.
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
  turn: the worker pins each handler to the binding its own turn makes, so it
  refuses a later turn's model requests. The handler also refuses every
  request before that bind and after the turn ends, so the client of an open
  that failed or was abandoned serves nothing. Reuse a warm sandbox, never a
  client. Never share one client between leases of different sessions: a
  client serves one session at a time. If several sessions share a sandbox
  host, give each lease its own client.
- **One open lease per sandbox.** A sandbox serves at most one open lease. An
  open for a session whose sandbox is still leased (for example a retry while
  a cancelled attempt still runs there) gets a fresh sandbox, or fails so that
  the worker retries. The lease ends when its `close()` has settled, not
  when the worker calls it.
- **Label the sandbox only on a commit.** Clear the sandbox's head label (the
  `(version, contentHash)` its state matches) when a lease opens, and set it
  again only in `acknowledgeCommit`. Then a sandbox that a stopped, failed or
  still-running attempt changed is never reported warm. The worker pins its
  commit to the stored head, not to the bytes: a sandbox reported warm by
  mistake has its changes committed.
- **Fence the calls of an earlier lease.** A lease call the worker stopped
  waiting for (`acknowledgeCommit`, `invalidateWarmCache`, `close`) may
  still settle later, and must never affect a later lease. Fence each call's
  effect by lease generation: a number you change on every open of the
  sandbox and check where the call takes effect, as the skeleton does. Or
  keep the sandbox out of reuse until every call of the old lease has
  settled. Otherwise a late `acknowledgeCommit` can label bytes that a later,
  stopped lease left, and the next turn commits them.
- **An invalidation fences the lease's own acknowledgement.** When
  `acknowledgeCommit` does not answer within its bound, the worker calls
  `invalidateWarmCache("acknowledge-failed")` and then `close` on the same
  lease. The abandoned acknowledgement may still settle afterwards, in the
  same lease generation, so the generation fence does not stop it. Once a
  lease has invalidated its cache, a later `acknowledgeCommit` of that lease
  must not label the sandbox: record the invalidation on the lease and check
  it where the acknowledgement takes effect, as the skeleton's `invalidated`
  flag does. Then the next lease restores from the store.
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
  outgrows the cap cannot commit further turns. A lease that will not pack
  more than `maxArchiveBytes` throws an error with code `ARCHIVE_TOO_LARGE`
  from `dehydrateArchive`: an `OpaqueArchiveError("ARCHIVE_TOO_LARGE", …)`,
  which `pilotswarm-sdk` exports, or any error whose `code` is
  `"ARCHIVE_TOO_LARGE"`. The turn then ends without a retry, as for a
  returned archive over the cap: nothing is stored, the cache is dropped and
  the lease closed. Any other error is retried, so a plain error for an
  archive that cannot fit only repeats the turn until its retries run out. A
  cancel or a deadline is still reported as one, whatever the dehydrate
  throws once its signal is aborted. Declare the `codec` you used (`gzip` or
  `brotli`); the worker never guesses it.
- **Honour each `signal`.** The worker aborts the open's and the dehydrate's
  signal when the phase's deadline passes or the turn is cancelled (a lost
  activity lock, a cancel, a delete or a worker drain). A lease that you
  return after the deadline is closed in the background, under the lease
  calls' bound. Call `readArchive()` only
  while the open runs: it is bounded by the `read` deadline, aborted with the
  open, and refused once the open has settled.
- **Implement `invalidateWarmCache`.** A lease that reports `reusedWarm: true`
  without it is refused (`STORE_OWNED_LEASE_INVALID`) and closed. Without it,
  a hydrate mismatch also ends the turn as an error instead of a retry.
- **Answer the lease's calls quickly.** The worker waits at most 5 s, or the
  `open` deadline when that is lower, for each `invalidateWarmCache`,
  `acknowledgeCommit` and `close`. A call past that bound is abandoned and
  traced; the turn keeps its outcome, and a late `close` counts as failed.
  Do slow cleanup in the background, and fence it (above).
- **Release is best effort, so clean up on your own.** `releaseSession` is a
  hint, not proof that anything stopped. The worker waits at most 5 s for
  each call, and may send it more than once. Some deletes send nothing: a
  delete through `PilotSwarmClient.deleteSession`, or of a session with no
  live orchestration. Expire idle sandboxes and orphaned resources yourself.

### Errors

Throw a plain `Error` when something fails. The worker wraps it in an error
with fixed text and keeps yours only as its cause. Rethrow errors of
`readArchive()` unchanged: they carry their own code. Do not throw
`StoreOwnedError` or `OpaqueArchiveError` yourself: the worker can pass them
through unchanged, and they end the turn for good (a `StoreOwnedError` unless
its `terminal` is `false`). The one exception is `ARCHIVE_TOO_LARGE` from
`dehydrateArchive`, for an archive the lease will not pack within the cap
(see "Stay under the cap").

"Retried" means the turn fails and a later attempt starts again from the
stored head. "Ends the turn" means the turn settles as an error that is not
retried.

| What happens | Result | Code |
|---|---|---|
| `openStoreOwned` throws | Retried | `STORE_OWNED_OPEN_FAILED` |
| A phase passes its deadline | Retried | `STORE_OWNED_DEADLINE` |
| The stored head moved while the turn opened (`readArchive()` refuses) | Retried | `STORE_OWNED_HYDRATE_MISMATCH` |
| The stored archive does not match its SHA-256, or is over the cap | Ends the turn | `ARCHIVE_CORRUPT`, `ARCHIVE_TOO_LARGE` |
| The lease lacks a member or has a wrong type, or reports `reusedWarm` without `invalidateWarmCache` | The lease is closed; ends the turn | `STORE_OWNED_LEASE_INVALID` |
| `hydratedHead` is not `expectedHead`, or `reusedWarm` is `true` with no stored head | The cache is dropped and the turn does not run. Retried, or ends the turn without `invalidateWarmCache` | `STORE_OWNED_HYDRATE_MISMATCH` |
| The lease's client is still bound to another session | The lease is closed; retried | `REMOTE_RUNTIME_BOUND` |
| The conversation cannot be created or resumed on the client | The cache is dropped; retried | `REMOTE_RUNTIME_UNAVAILABLE` |
| The runtime connection is lost during the turn | Nothing committed; the cache is dropped; retried | `REMOTE_RUNTIME_UNAVAILABLE` |
| `dehydrateArchive` throws an error with code `ARCHIVE_TOO_LARGE` (it will not pack more than `maxArchiveBytes`) | Nothing stored; the cache is dropped and the lease closed; ends the turn | `ARCHIVE_TOO_LARGE` |
| `dehydrateArchive` throws any other error | The cache is dropped; retried | `STORE_OWNED_DEHYDRATE_FAILED` |
| The archive is empty or over the cap, or the turn's result is too large for its record | Nothing stored; ends the turn | `ARCHIVE_INVALID`, `ARCHIVE_TOO_LARGE` |
| `invalidateWarmCache`, `acknowledgeCommit` or `close` throws, or does not answer within its bound | Traced; the turn keeps its outcome. A failed `acknowledgeCommit` drops the cache, and its late settlement must label nothing | None |

Two failures come from the session's configuration, not from your provider,
and end the turn: the worker's broker refused a model request
(`STORE_OWNED_BROKER_REFUSED`), or the runtime refused the tool declarations
as duplicates (`STORE_OWNED_SESSION_UNAVAILABLE`). A broker refusal because
the turn's binding or model grant ended is retried instead. The worker tells
these apart by the error's text, which comes back through the runtime: a
remote runtime can echo it, and then only ends or retries its own turn.

Two failures come from the worker and are retried: the session catalog cannot
read or write the record that lets the next turn start a chain with no stored
head yet (`STORE_OWNED_CATALOG_UNAVAILABLE`), or the session lock is not
acquired in time (`STORE_OWNED_LOCK_TIMEOUT`). The design lists every failure in
[section 8.6](../../proposals/remote-compute-targets.md#86-failures-and-recovery).

## Testing your provider

- **Fakes for PilotSwarm's side.**
  `packages/sdk/test/local/remote-store-owned.test.js` drives the store-owned
  turn with a fake provider over in-memory sandboxes (`makeProvider`) and the
  real `FilesystemSessionStore`. Its cases make a checklist: a cold sandbox, a
  warm one, a replaced one, a head that moved, a conflict, a lost connection,
  an oversized archive, a dehydrate that throws `ARCHIVE_TOO_LARGE`, a lease
  that reports the wrong head, an open past its deadline, a racing attempt
  that opens while another holds the sandbox, a warm lease without
  `invalidateWarmCache`, lease calls that never answer, an `acknowledgeCommit`
  that lands after a later lease ended or after its own lease invalidated, a lease
  returned after its open was abandoned, and a cancel during the open, the
  dehydrate or just before the write. Run it with
  `npm run test:local:remote-store-owned --workspace=packages/sdk`.
- **The store contract.** `packages/sdk/test/local/snapshot-opaque-archive.test.js`
  checks the filesystem store and the blob store, on an in-memory container
  (`test/helpers/fake-container-client.js`).
- **Unit tests of your lease** against a fake of your platform: compare the
  head, read the archive only to restore, report the head truthfully, honour
  the signal, stay under the cap, give every lease a new client, never lease
  a leased sandbox, label a sandbox only in `acknowledgeCommit`, let a late
  call of an earlier lease change nothing, and let a late `acknowledgeCommit`
  of a lease that invalidated label nothing.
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
