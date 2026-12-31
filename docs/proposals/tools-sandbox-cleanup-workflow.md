# ToolsSandbox Cleanup Workflow and the Sandbox Manager

| | |
|---|---|
| Status | PROPOSED |
| Scope | ToolsSandbox cleanup moves from a timer in every Worker into one locked system Workflow run, owned by a new Sandbox Manager system agent |
| Related | [Unlimited Workflow Runs and Bounded Engine History](workflow-unlimited-runs.md) |

Today every Worker with a ToolsSandbox provider runs a hidden timer loop that stops idle sandboxes and deletes finished ones. Admins cannot see this loop, pause it or stop it. This change moves cleanup into one locked system Workflow run. A new permanent system agent, the **Sandbox Manager**, owns that run, and no Workflow script runs in the fleet.

Database triggers still queue cleanup work when sessions end. Workers still run the same provider release code and retries. A deployment without a ToolsSandbox provider gets no Sandbox Manager, no cleanup Workflow and no extra database query.

## Glossary

Each term below keeps one meaning in this document.

| Term | Meaning |
|---|---|
| **Sandbox** | An isolated pod or workspace where a session runs its tools. |
| **Sandbox provider** | The plug-in that creates and deletes sandboxes, for example the Kubernetes provider. |
| **Cleanup queue** | The `tools_sandbox_cleanup` table. A database trigger adds a row when a session ends or a sandbox stops. |
| **Cleanup Workflow** | The locked system Workflow `pilotswarm/tools-sandbox-cleanup`, shipped in the SDK. |
| **Cleanup run** | The one active run of the Cleanup Workflow. |
| **Cleanup pass** | One cleanup sweep. Built-in SDK code runs it inside one Worker. |
| **Sandbox Manager** | The permanent system agent that starts and repairs the cleanup run. |
| **System marker** | An immutable mark that the database writes on the cleanup run when it admits the run. |
| **Owner token** | A new random token for each pass. Only that pass may complete the rows it claimed. |
| **Control record** | One durable row with the version floor, the admin hold, the run generation and the latest pass counts. |
| **Admin hold** | A record that an admin stopped or cancelled the run. No new run starts while it lasts. |
| **Run generation** | A counter in the control record. It rises by one only when admission admits a cleanup run. |
| **Version floor** | The highest cleanup version that any Worker installed. Older Workers do not start a run below it. |

## Today

A session ends, and its sandbox must go. Here is what happens today when Ana deletes her session at 10:00:00 a.m. PST.

| Step | Time (PST) | What happens |
|---|---|---|
| 1 | 10:00:00 a.m. | Ana deletes her session. A database trigger adds one row to the cleanup queue in the same transaction. |
| 2 | 10:00:00 a.m. | Every Worker with a provider runs a private timer. The queue was quiet, so Worker 1 backed off its delay to 16 seconds. |
| 3 | 10:00:16 a.m. | Worker 1 wakes, checks running jobs, sweeps idle sandboxes and claims Ana's row under its own Worker ID. |
| 4 | 10:00:18 a.m. | Worker 1 asks the provider to delete Ana's pod and workspace, then marks the row complete. |

Every Worker runs this loop for its whole life. No portal view shows the loop, and no admin control pauses or stops it.

## The same delete with the cleanup run

With this change, no Worker runs a private timer. One cleanup run executes a pass, waits, and repeats. Here is the same scenario.

| Step | Time (PST) | What happens |
|---|---|---|
| 1 | 10:00:00 a.m. | Ana deletes her session. The trigger queues the same cleanup row in the same transaction. |
| 2 | 10:00:00 a.m. | **No Worker timer runs.** The cleanup run sits inside its 10-second idle wait. |
| 3 | 10:00:10 a.m. | **The wait ends, and the run enters its pass step.** Worker 2 picks up that step. |
| 4 | 10:00:10 a.m. | Worker 2 checks the system marker. It confirms that the run is live and not paused. |
| 5 | 10:00:10 a.m. | Worker 2 starts the built-in pass with a new owner token and a 5-minute deadline. |
| 6 | 10:00:13 a.m. | The pass claims Ana's row, deletes the pod and updates the control record. |
| 7 | 10:00:13 a.m. | The pass found work, so the run waits 2 seconds. The next pass starts at 10:00:15 a.m. |

The idle delete delay drops from 16 seconds to 10 seconds. A busy queue still drains every 2 seconds.

<svg viewBox="0 0 400 450" width="100%" style="max-width:480px;height:auto;display:block;margin:12px 0;" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Vertical timeline of deleting a session">
  <rect width="400" height="450" rx="12" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <line x1="30" y1="54" x2="30" y2="394" stroke="#30363d" stroke-width="3"/>
  <circle cx="30" cy="54" r="8" fill="#ffa657"/>
  <rect x="50" y="22" width="334" height="64" rx="8" fill="#0d1117" stroke="#30363d" stroke-width="1.5"/>
  <text x="66" y="48" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">10:00:00 PST · Session Deleted</text>
  <text x="66" y="72" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Trigger queues cleanup row</text>
  <circle cx="30" cy="138" r="8" fill="#79c0ff"/>
  <rect x="50" y="106" width="334" height="64" rx="8" fill="#0d1117" stroke="#30363d" stroke-width="1.5"/>
  <text x="66" y="132" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#79c0ff">10:00:00 PST · Idle Wait</text>
  <text x="66" y="156" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Run finishes 10s wait</text>
  <circle cx="30" cy="222" r="8" fill="#79c0ff"/>
  <rect x="50" y="190" width="334" height="64" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="2"/>
  <text x="66" y="216" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#79c0ff">10:00:10 PST · Pass Starts</text>
  <text x="66" y="240" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Worker checks system marker</text>
  <circle cx="30" cy="306" r="8" fill="#56d364"/>
  <rect x="50" y="274" width="334" height="64" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="2"/>
  <text x="66" y="300" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#56d364">10:00:13 PST · Pod Deleted</text>
  <text x="66" y="324" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Fresh token completes row</text>
  <circle cx="30" cy="390" r="8" fill="#56d364"/>
  <rect x="50" y="358" width="334" height="66" rx="8" fill="#0d1117" stroke="#30363d" stroke-width="1.5"/>
  <text x="66" y="384" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#56d364">10:00:13 PST · Busy Wait</text>
  <text x="66" y="409" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Waits 2s for next batch</text>
</svg>

Figure 1: Timeline from Ana's delete at 10:00:00 a.m. PST to the pod delete and the next 2-second busy wait.

## The new pieces

Three pieces replace the Worker timer: an agent that keeps the run alive, a Workflow that loops, and an SDK function that does the work.

**The Sandbox Manager.** This permanent system agent lives under the root system session. A Worker creates it only when the deployment configures a sandbox provider. It wakes at startup, every 15 minutes, and when the cleanup run ends. Each Worker makes the same check every 30 seconds, so the run needs no turn of the manager. The manager holds two tools only: `tools_sandbox_cleanup_ensure` starts or repairs the run, and `tools_sandbox_cleanup_status` reads queue counts. It holds no general Workflow tool. It cannot pause, stop, edit or delete a Workflow.

**The Cleanup Workflow.** The SDK ships this Workflow, version 1.0.1, as a locked system Workflow. It has no step limit. It runs one pass, waits 2 seconds when busy or 10 seconds when idle, and repeats. It makes no AI model call.

```yaml
# packages/sdk/plugins/mgmt/workflows/tools-sandbox-cleanup/workflow.yaml (abridged)
metadata: { name: tools-sandbox-cleanup, version: "1.0.1" }
initial: pass
limits: { maxNodeExecutions: unlimited }
states:
  pass:
    type: script
    timeoutSeconds: 300
    outcomes: [busy, idle, retire]
    transition:
      next: { busy: busy_wait, idle: idle_wait, retire: retired, failure: idle_wait }
  busy_wait:
    type: wait
    seconds: 2
    transition:
      next: { elapsed: pass, failure: idle_wait }
  idle_wait:
    type: wait
    seconds: 10
    transition:
      next: { elapsed: pass, failure: pass }
  retired: { type: terminal, outcome: succeeded }
```

Version 1.0.1 adds a failure route to both waits. If the busy wait fails, the run takes its idle wait. If the idle wait fails, the run starts the next pass. A version 1.0.0 run retires through its system marker and the version floor.

**The cleanup pass.** The engine schedules the `pass` state through the existing script path. The Worker sees the system marker and runs the SDK pass in memory. No script process starts, so Workflow scripts stay turned off in the fleet. If a Worker cannot run the pass, the state fails, and the run takes its idle wait.

One pass does these steps:

1. It finds jobs that finished.
2. It marks idle sandboxes to stop.
3. It claims up to 16 queue rows with a new owner token.
4. It releases those sandboxes through the provider.
5. It saves the summary counts to the control record.

<svg viewBox="0 0 400 508" width="100%" style="max-width:480px;height:auto;display:block;margin:12px 0;" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="The pieces and who talks to whom">
  <rect width="400" height="508" rx="12" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <rect x="16" y="22" width="178" height="66" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="2"/>
  <text x="105" y="49" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18" font-weight="700" fill="#79c0ff">Sandbox Manager</text>
  <text x="105" y="73" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Starts and repairs</text>
  <rect x="206" y="22" width="178" height="66" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="2"/>
  <text x="295" y="49" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18" font-weight="700" fill="#ffa657">Portal Admins</text>
  <text x="295" y="73" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Pause or stop</text>
  <path d="M105 88 L105 106 L160 106 L160 118" fill="none" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="160,124 154,114 166,114" fill="#79c0ff"/>
  <path d="M295 88 L295 106 L240 106 L240 118" fill="none" stroke="#ffa657" stroke-width="2"/>
  <polygon points="240,124 234,114 246,114" fill="#ffa657"/>
  <rect x="28" y="124" width="344" height="64" rx="8" fill="#0d1117" stroke="#30363d" stroke-width="2"/>
  <text x="200" y="151" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#e6edf3">Shared Policy Guard</text>
  <text x="200" y="175" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#ffa657">Blocks everyone else</text>
  <line x1="200" y1="188" x2="200" y2="214" stroke="#56d364" stroke-width="2"/>
  <polygon points="200,222 194,212 206,212" fill="#56d364"/>
  <rect x="28" y="222" width="344" height="64" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="2"/>
  <text x="200" y="249" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#56d364">One Cleanup Run</text>
  <text x="200" y="273" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Locked system Workflow</text>
  <line x1="200" y1="286" x2="200" y2="312" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,320 194,310 206,310" fill="#79c0ff"/>
  <rect x="28" y="320" width="344" height="64" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="2"/>
  <text x="200" y="347" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#79c0ff">Built-In Cleanup Pass</text>
  <text x="200" y="371" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Runs inside one Worker</text>
  <line x1="200" y1="384" x2="200" y2="410" stroke="#56d364" stroke-width="2"/>
  <polygon points="200,418 194,408 206,408" fill="#56d364"/>
  <rect x="28" y="418" width="344" height="66" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="2"/>
  <text x="200" y="445" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#e6edf3">Queue and Sandbox Pods</text>
  <text x="200" y="470" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#56d364">Claims rows, deletes pods</text>
</svg>

Figure 2: The Sandbox Manager and portal admins reach the one cleanup run through one policy guard. Built-in Worker code drains the queue.

## The cleanup loop

After it starts, the cleanup run stays in a two-speed loop. It leaves the loop only on an admin pause, an admin stop or cancel, or a retire during an upgrade.

| Step result | Next state | Then |
|---|---|---|
| `busy`: the pass claimed or stopped work | `busy_wait`, 2 seconds | The next pass |
| `idle`: the pass found no work | `idle_wait`, 10 seconds | The next pass |
| The pass step failed | `idle_wait`, 10 seconds | The next pass. A failure does not end the run. |
| The busy wait failed | `idle_wait`, 10 seconds | The next pass. A failure does not end the run. |
| The idle wait failed | `pass` | The next pass at once. A failure does not end the run. |
| `retire`: a newer Worker raised the version floor | `retired` | The run ends. The Sandbox Manager starts the new version. |

<svg viewBox="0 0 400 512" width="100%" style="max-width:480px;height:auto;display:block;margin:12px 0;" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Cleanup run loop and its ways out">
  <rect width="400" height="512" rx="12" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <rect x="64" y="22" width="316" height="64" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="2"/>
  <text x="222" y="48" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#79c0ff">Run Cleanup Pass</text>
  <text x="222" y="72" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Built-in Worker step</text>
  <path d="M148 86 L148 114" fill="none" stroke="#56d364" stroke-width="2"/>
  <polygon points="148,122 142,112 154,112" fill="#56d364"/>
  <path d="M298 86 L298 114" fill="none" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="298,122 292,112 304,112" fill="#79c0ff"/>
  <rect x="40" y="122" width="164" height="66" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="2"/>
  <text x="122" y="149" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#56d364">Found Work</text>
  <text x="122" y="173" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Wait 2 seconds</text>
  <rect x="218" y="122" width="164" height="66" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="2"/>
  <text x="300" y="149" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#79c0ff">Idle or Error</text>
  <text x="300" y="173" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Wait 10 seconds</text>
  <path d="M122 188 L122 214 L18 214 L18 54 L56 54" fill="none" stroke="#56d364" stroke-width="2"/>
  <path d="M300 188 L300 214 L122 214" fill="none" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="64,54 54,48 54,60" fill="#56d364"/>
  <text x="212" y="238" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" font-weight="600" fill="#56d364">Loops back without limit</text>
  <line x1="24" y1="256" x2="376" y2="256" stroke="#30363d" stroke-width="1.5" stroke-dasharray="5,5"/>
  <text x="200" y="280" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" font-weight="700" fill="#ffa657">Ways Out of Loop</text>
  <rect x="28" y="294" width="344" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="319" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">Admin Pause</text>
  <text x="200" y="341" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Holds until admin resumes</text>
  <rect x="28" y="364" width="344" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="389" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">Admin Stop or Cancel</text>
  <text x="200" y="411" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Ends run and sets hold</text>
  <rect x="28" y="434" width="344" height="58" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="1.8"/>
  <text x="200" y="459" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#56d364">Retire on Upgrade</text>
  <text x="200" y="481" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Newer Worker ends old run</text>
</svg>

Figure 3: The cleanup run repeats 2-second or 10-second cycles. It leaves the loop only on an admin pause, an admin stop, or a retire during an upgrade.

## How the Sandbox Manager keeps one cleanup run alive

Each Worker runs the check "ensure" every 30 seconds, as soon as the session of the Sandbox Manager exists. The manager calls the same check, `tools_sandbox_cleanup_ensure`, at startup, every 15 minutes, and when a run ends. So a turn of the manager that fails, or that somebody stops, does not stop the clean-up. Ensure walks these checks in order.

1. **Wait if the status cannot be read.** If a database or engine read fails, ensure reports `unreadable`. The next check tries again.
2. **Never resume a paused run.** If an admin paused the run, ensure never resumes, repairs or replaces it. If the paused run lost its start before dispatch, ensure sends that start again, and the run stays paused.
3. **Leave a healthy run alone.** If an active run that is not paused has a live engine controller, ensure does nothing.
4. **Repair a stuck run that is not paused.** If the start was lost before dispatch, ensure sends it again. If the controller died, ensure closes that run and starts a new one.
5. **Respect an admin hold and the version floor.** An admin stop or cancel writes an admin hold for the manager's current lifetime. If a hold exists, ensure reports `held` and starts nothing. If this Worker's version is below the version floor, ensure reports `deferred`.
6. **Start a run if none exists, and never two.** Admission locks the control record, the manager session and the run in a fixed order. A partial unique index also allows only one active cleanup run.

A new run's start key is `tools-sandbox-cleanup:<manager lifetime>:<run generation>`. The key never uses a run's creation time. Admission raises the run generation by one, under the control-record lock, only when it admits a run. So a clock change on the database can never make ensure reuse the key of an ended run. If another ensure admitted a run first, the generation no longer matches, and admission refuses the second start.

<svg viewBox="0 0 400 516" width="100%" style="max-width:480px;height:auto;display:block;margin:12px 0;" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Sandbox Manager vertical decision flow">
  <rect width="400" height="516" rx="12" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <rect x="24" y="20" width="352" height="58" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="1.8"/>
  <text x="200" y="45" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#79c0ff">1. Status Unreadable?</text>
  <text x="200" y="67" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Yes: wait for next check</text>
  <line x1="200" y1="78" x2="200" y2="96" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,104 194,94 206,94" fill="#79c0ff"/>
  <rect x="24" y="104" width="352" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="129" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">2. Paused by Admin?</text>
  <text x="200" y="151" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Yes: never repair or resume</text>
  <line x1="200" y1="162" x2="200" y2="180" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,188 194,178 206,178" fill="#79c0ff"/>
  <rect x="24" y="188" width="352" height="58" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="1.8"/>
  <text x="200" y="213" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#56d364">3. Active Run Healthy?</text>
  <text x="200" y="235" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Yes: keep current run</text>
  <line x1="200" y1="246" x2="200" y2="264" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,272 194,262 206,262" fill="#79c0ff"/>
  <rect x="24" y="272" width="352" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="297" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">4. Unpaused Run Stuck?</text>
  <text x="200" y="319" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Re-send start or close dead</text>
  <line x1="200" y1="330" x2="200" y2="348" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,356 194,346 206,346" fill="#79c0ff"/>
  <rect x="24" y="356" width="352" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="381" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">5. Held or Below Floor?</text>
  <text x="200" y="403" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Yes: defer and report</text>
  <line x1="200" y1="414" x2="200" y2="432" stroke="#56d364" stroke-width="2"/>
  <polygon points="200,440 194,430 206,430" fill="#56d364"/>
  <rect x="24" y="440" width="352" height="58" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="2.2"/>
  <text x="200" y="465" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#56d364">6. Start One New Run</text>
  <text x="200" y="487" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Locked save and unique index</text>
</svg>

Figure 4: On each wake, the Sandbox Manager walks the checks from top to bottom before it starts a new cleanup run.

The ensure result carries only counts, ages and safe codes:

```ts
type EnsureResult = {
  action: "none" | "started" | "redriven" | "recovered";
  reason?: "active" | "paused" | "held" | "deferred" | "unreadable";
  run?: { state: "admitted" | "running" | "paused" | "ended"; version: string; startedAt: string };
  hold?: { kind: "stop" | "cancel"; at: string };
  floor: string;
  fleetNonUniform: boolean;
  lastPass?: PassSummary;
  passCount: number;
  providerlessPassCount: number;
};
```

## What admins and lifecycles do to the run

Each event below has one effect on the run, and one answer from ensure.

| Event | What happens to the run | What ensure does |
|---|---|---|
| Admin pause | The run stays paused. No new pass starts. | Reports `paused`. It never resumes or repairs the run. |
| Admin pause before the start was dispatched | The run is paused and has not begun. | Sends the lost start again. The run stays paused. |
| Admin resume | The run continues with its next pass. | Leaves the healthy run alone. |
| Admin stop or cancel | The run ends. The same transaction writes the admin hold. | Reports `held` until the next manager lifetime. |
| Admin restarts the Sandbox Manager | Archiving the old manager session cancels the run. | A Worker starts a new run in the new manager lifetime. |
| Worker crash | Another Worker continues the run. Claimed rows expire after their 30-second lease. | Nothing. A later pass reclaims the rows. |
| Late write from an old pass | The database refuses a completion with an old owner token. | Nothing. |
| Controller died, run not paused | The run is active with no controller. | Closes the run under a fence, then starts a new one. |
| A newer SDK ships | A pass on a newer Worker raises the version floor and returns `retire`. | A Worker at the floor starts the new version. An older Worker defers. |
| AI model outage | The run keeps working, because the loop makes no model call. | The Workers go on with their checks. Those of the manager wait for the model, and its session shows the error meanwhile. |
| Worker without a sandbox provider | The pass claims nothing, counts a providerless pass and returns `idle`. | Reports `fleetNonUniform` when live Workers report different providers. |

Workers log a warning when a cleanup row stays open for more than 5 minutes.

## Upgrades

An upgrade stops every Worker and every portal, management and MCP process, deploys the new build, then starts them. An old management or MCP process does not enforce the new rules. The old cleanup run then retires itself through the version floor.

| Step | What happens |
|---|---|
| 1 | Operators stop every Worker and every portal, management and MCP process, deploy version 2, then start them. |
| 2 | The old run enters its pass step. A version 2 Worker checks the system marker. |
| 3 | The Worker raises the version floor. The pass returns `retire`, and the old run ends. |
| 4 | The run-end notice wakes the Sandbox Manager. |
| 5 | Ensure starts one version 2 run, which drains the queued rows. |

<svg viewBox="0 0 400 434" width="100%" style="max-width:480px;height:auto;display:block;margin:12px 0;" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Upgrade handoff from version 1 to version 2">
  <rect width="400" height="434" rx="12" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <rect x="24" y="20" width="352" height="58" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="1.8"/>
  <text x="200" y="45" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#79c0ff">1. Deploy Version 2</text>
  <text x="200" y="67" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Stop all processes, deploy, start</text>
  <line x1="200" y1="78" x2="200" y2="96" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,104 194,94 206,94" fill="#79c0ff"/>
  <rect x="24" y="104" width="352" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="129" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">2. Old Run Enters Pass</text>
  <text x="200" y="151" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">New Worker checks marker</text>
  <line x1="200" y1="162" x2="200" y2="180" stroke="#ffa657" stroke-width="2"/>
  <polygon points="200,188 194,178 206,178" fill="#ffa657"/>
  <rect x="24" y="188" width="352" height="58" rx="8" fill="#0d1117" stroke="#ffa657" stroke-width="1.8"/>
  <text x="200" y="213" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#ffa657">3. Raise Version Floor</text>
  <text x="200" y="235" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Old run retires cleanly</text>
  <line x1="200" y1="246" x2="200" y2="264" stroke="#79c0ff" stroke-width="2"/>
  <polygon points="200,272 194,262 206,262" fill="#79c0ff"/>
  <rect x="24" y="272" width="352" height="58" rx="8" fill="#0d1117" stroke="#79c0ff" stroke-width="1.8"/>
  <text x="200" y="297" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17.5" font-weight="700" fill="#79c0ff">4. Run-End Notice Sent</text>
  <text x="200" y="319" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Sandbox Manager wakes up</text>
  <line x1="200" y1="330" x2="200" y2="348" stroke="#56d364" stroke-width="2"/>
  <polygon points="200,356 194,346 206,346" fill="#56d364"/>
  <rect x="24" y="356" width="352" height="58" rx="8" fill="#0d1117" stroke="#56d364" stroke-width="2.2"/>
  <text x="200" y="381" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18.5" font-weight="700" fill="#56d364">5. Version 2 Starts</text>
  <text x="200" y="403" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16.5" fill="#e6edf3">Drains queued cleanup rows</text>
</svg>

Figure 5: During an upgrade, the new Worker raises the version floor and retires the old run. The Sandbox Manager then starts version 2.

## Who can do what

One policy function guards every Workflow write path, the raw command queue and the session triggers. Only the portal web host can attest, through its internal transport, that a caller is an authenticated portal admin. A command argument cannot claim admin status.

| Actor | Allowed actions | Blocked actions |
|---|---|---|
| **Sandbox Manager** | Start a missing run, repair a stuck run that is not paused, and read counts. | Pause, resume, stop, cancel, edit, copy or delete. It has no general Workflow tool. |
| **Portal admins** | Pause, resume, stop or cancel the run, restart the manager, and view the run in the portal. | Start the run directly, edit or copy its YAML, send inputs, or rerun steps. |
| **Everyone else** | Read the manager and the run with the same visibility as other system sessions. | Any start, control, input, edit, test, copy or delete action. |

Database triggers block a delete of the Workflow session while its run is active.

Every summary, notice and error text carries only counts, ages and safe error codes. None carries a user name, a session ID or a sandbox ID. An error code outside a fixed list becomes `OTHER`.

## How a Workflow runs without a step limit

Today a Workflow stops after at most 10,000 steps. A 10-second loop would reach that limit within a day. This change lets a definition set `maxNodeExecutions: unlimited`, with no new Workflow controller version.

| Rule | Value |
|---|---|
| Default step limit | 1,000 |
| Highest finite step limit | 10,000 |
| Step records kept for an unlimited run | The newest 500 steps, plus the latest output of each state |
| Accepted inputs kept | 24 hours, so duplicate checks and rate limits still work |
| Late copies of pruned steps | Refused. The run records the highest deleted step number of each state, and a late copy at or below it writes nothing. |
| Step types an unlimited run allows | Script, wait, decision, send, receive and terminal |
| Step types an unlimited run refuses | Parallel, agent, spawn, approval and request |

[Unlimited Workflow Runs and Bounded Engine History](workflow-unlimited-runs.md) describes the engine change: the compiler rules, the bounded history inside `workflow.plan`, migration `0118`, and the stale-delivery fence.

## Not covered

These limits apply in this release.

| Limit | What it means |
|---|---|
| No per-Worker routing | Workers already use all five routing tags. So a pass cannot target one Worker until a later release frees a tag. |
| One provider set for the whole fleet | Every Worker that runs Workflow steps must configure the same sandbox providers. Ensure reports a fleet that does not match. |
| Stop-all upgrades | An upgrade must stop every Worker and every portal, management and MCP process, deploy, then start. An old management or MCP process does not enforce the new rules. |
| No admin-only read gate | The manager and the run use standard system-session visibility. Every custom output carries only counts, ages and safe codes. |
| Sandbox cancel marks at Worker stop or drain | If the database cannot take a pending cancel mark within 5 seconds, a cancelled call that had not started may run once after a move. |
| Unlimited-run bounds | A step rerun is refused after its records are pruned. Completed cleanup queue rows stay in the table, as today. |

## Design choices

Each choice below has a short reason. Rejected alternatives follow.

| Choice | Reason |
|---|---|
| Run built-in SDK code, not a Workflow script | Arbitrary Workflow scripts stay turned off in the fleet. |
| Give cleanup its own system agent | The agent's only job is this run, and its two tools allow nothing else. |
| Keep the released Workflow controller unchanged | The pass runs inside the script step, and pruning runs in the plan step. No controller version changes. |
| Wait 2 seconds when busy and 10 seconds when idle | The idle delete delay drops from 16 seconds to 10 seconds. |
| Never repair or resume a paused run | An admin pause is deliberate. Only an admin ends it. |
| Keep an admin stop until a manager restart | Without the hold, the next 15-minute check would undo the stop. |
| Retire older runs by marker and version floor | An upgrade moves forward and never back. |
| Key each start by manager lifetime and run generation | A database clock change cannot make ensure reuse an ended run's key. |
| Mint a new owner token for each pass | A late Worker must never complete a row that another pass reclaimed. |
| Create the manager only with a provider | Deployments without a provider get no new session, turn or query. |

| Alternative | Why it was rejected |
|---|---|
| Keep the timer in every Worker | Admins cannot see, pause or stop it. |
| Run cleanup as a Workflow script | The fleet would have to turn on arbitrary Workflow scripts. |
| Add cleanup to an existing system agent | That agent would gain Workflow powers that its other work does not need. |

## Source References

| Area | Files |
|---|---|
| Sandbox Manager agent | `packages/sdk/plugins/mgmt/agents/sandbox-manager.agent.md` |
| Cleanup Workflow definition and card | `packages/sdk/plugins/mgmt/workflows/tools-sandbox-cleanup/workflow.yaml`, `card.md` |
| System Workflow descriptor, policy and script gate | `packages/sdk/src/workflow/system-workflows.ts`, `system-workflow-policy.ts`, `scripts-gate.ts` |
| Cleanup pass, manager tools and release code | `packages/sdk/src/tools-sandbox-cleanup-pass.ts`, `tools-sandbox-cleanup-manager-tools.ts`, `tools-sandbox-cleanup.ts` |
| Worker wiring and portal admin transport | `packages/sdk/src/worker.ts`, `packages/sdk/src/management-client.ts`, `packages/app/web/runtime.js`, `packages/app/host/src/node-sdk-transport.js` |
| Unlimited runs: compiler, plan prune and store | `packages/sdk/src/workflow/compiler.ts`, `runtime.ts`, `store.ts`, `rerun.ts` |
| Engine migrations | `packages/sdk/src/migrations/workflow-unlimited-runs-0118.ts` (unlimited runs), `workflow-admission-seq-0120.ts` (admission order) |
| Cleanup migrations | `packages/sdk/src/migrations/tools-sandbox-cleanup-workflow-0119.ts` (system marker, control record, unique index, delete guard), `tools-sandbox-cleanup-guard-text-0121.ts` (static delete-guard message), `tools-sandbox-cleanup-run-generation-0122.ts` (monotonic run generation in the control record) |
| Formal models | `docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla`, `ToolsSandboxCleanupPass.tla`, `docs/formal/workflow/unlimited/WorkflowUnlimitedRetention.tla`, `WorkflowRetentionReads.tla` |
