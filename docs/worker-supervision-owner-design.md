# Worker supervision owner design

Phase 1 only for #742 step 5 and #668 step 4. No implementation is authorized. Phase 2 needs
explicit human approval. Keep Quint, differential suites and their exception files unchanged.

## Decision and source baseline

Prefer **pae as the single worker lifecycle owner**, with Paseo and its bridge reading projections
and forwarding authenticated human controls. Extract a small process backend within pae, not a
second scheduler. A systemd user manager owns process containment, not task policy or permissions.
Local Pi use must not require Paseo. Single ownership means one serialized mutation authority, not
three observers independently deciding a worker is stopped. Read-only projections may still forward
authenticated controls to that authority.

Route every managed-worker close/archive path through the owner, including P's
`packages/server/src/server/tmux-topology.ts:1625,1664,1694,1708,1780` agent, workspace, project and
terminal paths. A window/session close containing managed workers must preflight all affected
workers and refuse while owner cleanup is unavailable. Keep generic unrelated tmux operations. Do
not treat UI archival or user confirmation alone as a verified child cleanup receipt.

References below use these immutable commits, not the reference checkouts' current branches. `pae`
means this repository. `P` means Paseo and `B` means paseo-bridge-pi.

| Repository | Reference               | Commit                                     |
| ---------- | ----------------------- | ------------------------------------------ |
| pae        | worker design base      | `1e25bf3d43f1180aca8dcc4e020364e652bf594f` |
| P          | `origin/pi-integration` | `4426f36a93b32f63b3c0a0ec74ffb4990cf8d83f` |
| B          | `origin/main`           | `7e7cdce7fa751ccafc475c791233e10ddd637827` |

## Ownership today

| Area           | Authority and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch         | pae `subagent/headless-foreground.ts:932` starts foreground RPC workers, with actual spawn at 1106. `subagent/tui-worker-tmux.ts:767,1009` allocates and commits TUI launches. `subagent/launch-record.ts:1` and `launch-commit-machine.ts:1` retain launch decisions. P `packages/server/src/server/agent/providers/pi/cli-runtime.ts:54` starts provider sessions, not a replacement harness child. P `harness-worker.ts:13,54` in that directory guards worker sessions against independent resurrection. B `shim/runtime-registry.js:10,69,275` fences allocation, reap tombstones and live owners. |
| Liveness       | pae `subagent/process-identity.ts:1`, `tui-native.ts:3757,3783` and `tui-worker-tmux.ts:666` combine process identity and retained worker/pane facts. P `harness-worker.ts:31` probes a socket for attachment eligibility, not permission to reap. P `packages/server/src/server/tmux-topology.ts:155,235,530` fences process and managed-pane observations. B `shim/runtime-registry.js:233,248` checks runtime identity. None of a socket timeout, observer failure or missing pane proves safe cleanup.                                                                                              |
| Cancel         | pae `subagent/tui-native.ts:7415` owns group abort and `subagent/tui-worker-server.ts:1` owns authenticated child commands. Cancel ends the turn without closing the pane. B `extension/foreground-task-operator.js:195` validates exact control envelopes and `extension/index.ts:1483,1519` accesses the parent service. P `cli-runtime.ts:188` is provider abort, not a worker reap API.                                                                                                                                                                                                             |
| Reap           | pae `subagent/tui-worker-tmux.ts:1884` checks idle reservation, cleanup receipt, process death and destructive pane identity. `subagent/TUI-WORKER-CONTRACT.md:328` specifies recursive children/jobs and worktree policy. B `extension/index.ts:420` accepts the trusted sealed runtime event and `shim/runtime-registry.js:50,69` prevents reconnect resurrection. P `packages/server/src/server/tmux-topology.ts:1143,1466` guards archive with the runtime launch claim. Archive/explicit workspace close is not the worker's authenticated reap.                                                   |
| Pane placement | pae `subagent/tui-worker-tmux.ts:563,767,1685` resolves caller placement, launches and promotes a whole group. P `packages/server/src/server/tmux-topology.ts:285,638,1792` observes topology and provides explicit workspace placement. Its `:86` optionally scopes the tmux server outside Paseo's cgroup. B `extension/import-placement.ts:5,18` derives workspace import identity and `shim/tmux-target.js:42` validates it. P topology may close explicit user-selected windows at `:1694`, a separate destructive human operation.                                                                |
| Task mirroring | pae `subagent/tui-native.ts:3189,5362` observes descendants and refreshes retained groups, and `task-name-store.ts:1` owns canonical task metadata. B `extension/subagent-task-projection.ts:364` maps tool events, `extension/index.ts:2936` publishes projections and `extension/harness-parent.ts:26` links the direct parent. P `packages/server/src/server/agent/providers/pi/extensions/pi-subagents/index.ts:72,225` maps tasks and `native-subagent-links.ts:170` maps native identities. These are views, not launch receipts or permission capabilities.                                      |

Foreground headless workers are flat, have a private O_RDWR stdin FIFO and no pane. They are
owner-bound and intentionally exit when the parent dies. Background TUI workers survive observer
loss and parent crashes. Reattachment resumes pending chain/parallel scheduling, not dead attempts.
Only one fenced parent scheduler writes a session. Promotion does not restart Pi and persists
ownership before moving a window. Sources are `subagent/TUI-WORKER-CONTRACT.md:30–90`.

## Alternatives

| Owner                 | Disappearing or shared code                                                                                                                                                                                                                                                                                           | New code and restart consequences                                                                                                                                                                                                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pae, recommended      | Replace process spawn/death/signalling adapters where systemd is supported. Keep child protocol, scheduling, launch gate, receipts, verification, cleanup, naming and worktrees. P/B share a versioned observational identity schema rather than duplicating task policy. Existing history projection remains needed. | Add a fenced systemd backend and reconciliation journal. A pae reload reattaches to the same invocation, never restarts it. P/B crashes only interrupt observation. Background work continues. Headless owner death still ends owned work. Pending scheduling still waits for the parent.                                                                 |
| Paseo                 | Move rather than delete pae's scheduler, retained attempts and process orchestration into P. Keep child-local controls/cleanup in pae and presentation in B. Local Pi needs a daemon dependency or a second local backend.                                                                                            | Add authenticated cross-process lifecycle RPC, migrations, owner leases and disconnected local admission. A P crash must leave existing units alive and fence any second scheduler on restart. A stopped P must not break explicit local cancel/reap or silently launch pending work. This is a larger transfer, not simplification by deleting guards.   |
| Standalone supervisor | Move shared orchestration out of pae and P into a new service. Both become clients. Child-local authority remains in pae.                                                                                                                                                                                             | Add daemon packaging, protocol versioning, durable journal, leases, local recovery and upgrades. A supervisor crash leaves units alive but freezes scheduling. Restart reconciles exact invocations without replay. Loss of its socket is uncertainty, not death. This is only worthwhile if multiple independent clients truly need lifecycle ownership. |

For every candidate, worker crash yields a lost attempt and retained artifacts. Only explicit
successor resume or existing bounded Goal recovery may launch a new attempt. No systemd automatic
restart is permitted. Host reboot loses processes, not the journal. Reconciliation must identify old
boot/invocation evidence, invalidate process-local verification and preserve unfinished cleanup.
User-manager shutdown/logout can stop units. Lingering may be an explicit deployment prerequisite,
never something silently enabled. No promise of persistence across reboot or user-manager death.

## Systemd proposal

Use one transient **user service per attempt**, not a scope around a short-lived launcher client.
Use `Restart=no`, `RemainAfterExit=yes`, `ExitType=cgroup` where supported (systemd 250 or later),
`KillMode=control-group` and a bounded stop deadline. Services must not be `PartOf=` or `BindsTo=`
the observing Paseo/pae service. Do not copy secrets into unit properties or argv. The immutable
trusted launcher reads the private environment and retains all child-local authorization. The
current job backend is precedent only, `background-job/systemd.ts:158–215`. Its liveness
classification is not a suitable worker oracle. Fixing #780 is a prerequisite for sharing it.

1. Under the existing task/scheduler lock, fsync a private start intent before asking systemd to
   start anything. Include owner session/epoch, task/group/child, attempt, worker/runtime epoch,
   boot identity, unique unit name and unguessable launch nonce. Never reuse that name for a new
   invocation. Resolve authority and trusted launcher afresh for each actual launch.
2. Start behind the existing launch gate. Capture and durably bind systemd's `InvocationID`,
   user-manager/boot identity and `ControlGroup` to the immutable attempt. A crash between unit
   creation and binding is an unresolved intent. Reconcile only an exactly matching gated nonce and
   invocation, otherwise block. Do not allocate a second unit or replay the first prompt.
3. Keep manifest/name claim/commit ordering, release the gate only after durable commit, then use
   the existing durable dispatch receipt. `systemd-run` success is neither readiness nor delivery.
   Failed admission stops only the exact fenced launch, preserving its original failure report.
4. Return `alive | dead | unknown`, not a boolean. Query errors, access errors, missing units,
   unsupported cgroup reads, mismatched identities and a collected unit without retained exit
   evidence mean unknown. `MainPID=0`, inactive state alone and disappearance of the main process
   are insufficient. Activating, active or deactivating with a populated attempt cgroup is live. An
   empty matching cgroup plus terminal invocation evidence can prove stopped. Recheck under the
   existing operation reservation immediately before destructive action.
5. Retain invocation-bound terminal result and cgroup-empty evidence durably before allowing
   collect/reset/GC. Prefer the retained-service protocol below, not a permanent observer reference
   or early `--collect`. A reused unit name, stale invocation or unavailable manager blocks deletion
   and successor launch until reconciled.
6. Normal cancel is authenticated turn abort. **Never translate cancel to `systemctl stop`.** Reap
   first reserves idle activity, recursively cleans descendants/jobs, preserves output, runs
   policy/worktree/verification checks and seals. Only then request graceful Pi exit and prove the
   unit empty. A normal reap never kills a live Pi to meet a deadline. Exceptional
   failed-start/explicit forced-stop policy may signal only its exact invocation and retain proof.
7. Worker-owned jobs remain separate units. An empty worker unit does not establish an empty job
   inventory. Retain the local controller's reservations, authenticated ancestry, locked per-job
   owner rechecks, watch draining, saved job-output artifacts and cleanup receipt. No cgroup
   shortcut replaces those checks, including under force.

### Preferred PTY architecture

Package a small trusted PTY broker in pae. The attempt service starts the broker, which allocates an
`openpty` pair and spawns the immutable permission-gated Pi launcher on the slave. Broker and Pi are
therefore inside the attempt cgroup, not children launched by the tmux server. The broker owns the
master, persists a bounded output spool and accepts an authenticated, attempt-fenced local
attachment. The owned tmux pane runs only a byte/resize relay. Disconnecting or killing that relay
does not close the master or send Pi a hangup. Reattachment redraws from retained output. Broker
failure is a lost runtime, never an automatic broker/Pi restart or task replay.

Resolve and tag the actual owned tmux placement before gate release. Pass Pi the real server's
`TMUX` and the relay pane's `TMUX_PANE`, not synthetic PTY identifiers. Existing child-local job
placement resolves that live pane on the original server and remains independent of the broker's
PTY. Whole-window promotion moves relay and child-job panes together without restarting Pi or
changing its cgroup. Retain server epoch, pane nonce and placement revalidation at every destructive
boundary. After Pi exits the relay remains as a retained terminal viewer until verified reap.
Headless workers retain their FIFO/socket and have no relay, pane or promotion. Resize, terminal
modes, foreground process groups, signal handling, broker crashes and actual local job placement
need targeted proof. A mere `systemd-run` client in a pane does not implement this architecture.

### Preferred terminal evidence and recovery protocol

Choose `RemainAfterExit=yes` to retain successful terminal services as active-exited. Failed
services remain failed under `CollectMode=inactive`, with no reset until durable reconciliation.
`active` no longer means alive. Inspect the fenced cgroup and service substate. The broker writes an
fsynced birth record before releasing any payload gate, including boot ID, invocation, nonce, actual
cgroup path and physical cgroup identity. On stop/failure a trusted `ExecStopPost` publisher records
invocation-bound exit status when it can. Successful active-exited services need no stop hook to
retain their manager result. A publisher record alone does not prove emptiness because the publisher
itself executes in the unit. The manager's retained terminal execution state plus a fresh
empty-cgroup check allows the owner to fsync final stopped evidence. Only that durable record
authorizes releasing the terminal unit. Persist failures as lost, not successful delivery. This uses
retained manager state, not an observer's continuously held D-Bus reference.

Every launch also takes a private attempt gate lock. Reconciliation can durably revoke an unreleased
intent under that same lock. All broker starts, including a delayed original manager request, must
acquire the lock and check revocation before writing birth or executing Pi. Intent revocation is
permanent for that attempt. It fences delayed starts without repeating a prompt. The proposed
crash-cut recovery is as follows, assuming an intact private journal and responsive user manager and
cgroup filesystem.

| Crash cut                                                   | Recovery action and evidence                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before submission or before binding, with no birth          | Serialize against the launch gate, revoke the unreleased intent, drain/reconcile the named manager start job and stop only the matching gated service. A delayed request can start no payload after revocation. Record no-effect only after those fences and empty-cgroup proof. Unit absence alone is not the proof. |
| After birth, before parent binding or gate commit           | Recover invocation and physical cgroup identity from the broker's birth record. Bind exactly that invocation, then preserve existing launch-commit/no-effect rules. Never allocate a replacement invocation.                                                                                                          |
| After commit or uncertain prompt dispatch                   | Reattach to the same broker/child and durable request receipt. An ambiguous dispatch remains ambiguous and is not replayed. Process reconciliation must still finish independently of delivery ambiguity.                                                                                                             |
| After process exit, before exit publication                 | Query the retained active-exited or failed service and confirm its fenced cgroup empty. Persist a lost/terminal execution record even if the publisher crashed. Do not infer the missing task outcome or invent cleanup evidence.                                                                                     |
| After stopped evidence, before unit release or pane cleanup | Replay only idempotent release and existing receipt-bound cleanup. The stopped record survives unit collection and cannot authorize deletion of a replaced pane.                                                                                                                                                      |
| User-manager restart on the same boot                       | Reconcile the recorded physical cgroup directly, not just the missing unit object. A surviving populated cgroup stays live. A fenced empty cgroup permits a lost record. Missing birth follows gate revocation above. Lost manager objects never restart Pi.                                                          |
| Host reboot                                                 | A different kernel boot ID proves old-boot processes cannot survive. Revoke stale unreleased intents, record loss, invalidate process-local verification and reconcile separate jobs/cleanup from their retained inventories. No unit absence inference or automatic restart.                                         |

A missing/replaced physical cgroup after same-boot manager restart remains a protocol proof gap, not
license to declare death. Phase 2 must establish a journalled manager-generation teardown receipt or
equivalent cgroup lifetime fence that closes this cut before enabling the backend. Likewise it must
prove delayed start-job draining and revocation work through manager replacement. With those fences,
ordinary observer crashes do not require a permanent observer reference or an unbounded unknown
state. Without them, the existing route remains the default. **Acceptance of the new backend is
conditional on successful refinement of `recoverable`, `AG EF_user strictClean` and all safety
obligations across every listed crash cut.** Fail-closed unknown preserves safety but is not proof
of recovery. This design does not claim that proof has already been completed.

Use cgroups for new worker process evidence only. Existing parent watchdog, scheduler locks, tmux
server incarnation, runtime claims and retained-directory leases still need their own identities. A
root Pi not launched in a dedicated unit cannot be treated as an exclusively owned cgroup. Keep its
PID/start-token parent fence until an equally strong parent-lifetime contract is available.

On Linux without a working user manager, required systemd features or readable cgroup v2 evidence,
retain the current native PID/start-token worker route, including foreground headless and TUI
background behaviour. Feature admission happens before launch, never by retrying an ambiguous
systemd launch through another backend. Existing AgentSH routing remains unchanged. Background jobs
are currently systemd-only and must fail visibly when unavailable, not acquire a new shell fallback.
macOS gains neither native worker support nor background jobs in this proposal. Preserve its
existing supported backend routes and explicit unsupported errors. No pretend cgroup oracle.

Systemd semantics reference `systemd.service(5)` for `ExitType`, `Restart` and `RemainAfterExit`,
`systemd.kill(5)` for cgroup killing and `systemd.resource-control(5)` for containment. See
<https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html> and
<https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html>. Exact deployed version,
PTY containment, exit-evidence persistence and logout policy need validation before Phase 2 ships.

## Guarantee ledger

No existing guarantee is relaxed. Implementation admission requires the full ledger and unchanged
model/differential baselines. These are preservation obligations, not claims that this unproven
design already satisfies recovery or strengthens the models. Retain the source guards and adapters.
Change only the process-evidence input after proving the backend refinement. In the tables, process
means the fenced backend above, policy means existing pae manager/reducers, and child means the
authenticated child server/store and local controllers.

### All lifecycle obligations

Sources are `spec/lifecycle/lifecycle.qnt:307–421` and `check.mjs:40–63`.

| Formal name              | Required retained mechanism                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `noFalseDeath`           | Process unknown is never stopped. Empty cgroup and exact terminal evidence are required.   |
| `processHasPhase`        | Policy tracks gated/starting/running/idle/stopping processes.                              |
| `oneLiveAttemptPerTask`  | Existing task reservation plus immutable invocation fence.                                 |
| `liveIsLatest`           | Existing monotonic attempt identity and successor admission.                               |
| `noOrphans`              | Bottom-up child cleanup before parent reap.                                                |
| `childrenHaveOwners`     | Authenticated ancestry and retained parent records.                                        |
| `requestsNeedRun`        | Child cancels/ends guidance, question and idle requests at their phase boundary.           |
| `perRunMarks`            | Existing run-scoped notification and verification cursors.                                 |
| `noEffectMeansNoGate`    | Durable launch gate and zero-turn no-effect classification.                                |
| `noUntrackedCoordinator` | Existing Goal launch intent and recorded attempt.                                          |
| `runningMeansActive`     | Goal manager controls turn admission, not systemd.                                         |
| `activeHasAttempt`       | Goal activation records its coordinator.                                                   |
| `completeHasGates`       | Task evidence and merged/green PR gates, with explicit user override only.                 |
| `finalHasNoIntent`       | Goal finalization clears intent durably.                                                   |
| `removedClean`           | Guarded worktree removal with no attachments.                                              |
| `workersHaveTrees`       | Ready checkout required before process launch.                                             |
| `attachedAreUnreaped`    | Ownership registry detaches only through verified reap.                                    |
| `noLostCommits`          | Branch deletion retains merged-history checks.                                             |
| `locksFromPast`          | Existing epoch-fenced registry locks.                                                      |
| `jobsHaveOwners`         | Local job lifecycle reconciles worker cancel/death independently of worker cgroup.         |
| `watchesDrained`         | Existing watch runner drains final log before done.                                        |
| `autoReapProgress`       | Existing bounded bottom-up closure and completion availability, not timer-only deletion.   |
| `recoverable`            | Existing recovery reaches `clean(recover(s))` without guessing ambiguous process evidence. |

Also retain all seven conjunctions in `spec/lifecycle/retained-control.qnt:416–424`, in order.
Current delivery needs current scope revision. Root reconciliation needs its exact guard. Accepted
cleanup needs requested generation. Concurrent cleanup needs generation 2. Applied offline amendment
needs revision 2 and no pending amendment. Aborted offline amendment needs revision 1 and no pending
amendment. Reused stop request must remain pending. Keep acceptance amendments, cleanup-generation
receipts and stop request IDs in pae, not a mirror or unit property.

### Attempts and jobs differential contracts

`spec/lifecycle/diff/attempts.mjs:1–38,228–448,476–594` compares actual process existence, attempt
number, phase/status/outcome, reaped flag and pending requests after each mapped move. Preserve
launch/resume success and bounded readiness, prompt/cancel/seal/reap acceptance, death observation,
completion per run including prompted runs and parent restart, and request creation/reply. Running
cannot look settled, idle/stopping cannot look active, crash must become lost, cancellation cannot
stick across a new turn, and outcome must match. No early reap or missing attempt record. Requests
cannot outlive a run or disappear while its process remains live. The adapter allows fewer requests
after death and a brief refresh delay after a prompt. It does not exercise launch failure/abandon,
pane idle decisions, verification gates or tree edits. Those exclusions are not permission to delete
their contracts.

`spec/lifecycle/diff/expected.json` has exactly one accepted mismatch,
`headless-worker-exits-when-parent-dies`. It is intentional foreground owner-bound lifetime, not a
bug to fix by keeping all units alive. Keep its entry unchanged. All other differences still fail.

`spec/lifecycle/diff/jobs.mjs:671–769,890–1026,1057–1072,1126–1165` requires all of the following.

| Comparison family             | Preservation                                                                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Job existence, phase and reap | No unknown job, early reap or unreaped terminal directory. Worker death/cancel/seal/reap cannot leave model-owned jobs running. Preserve start-running, finish-publication and operation-refusal checks. |
| Output                        | Exact modeled line count and output, including retained output before deletion.                                                                                                                          |
| Notification                  | At most one delivery including cancel's direct result. Persist notified state, never notify while running, and do not lose delivery/marker across observation.                                           |
| Watch existence and phase     | No absent/misclassified watch, early completion or watch left running after job/worker reap. Terminal logs must drain before completion.                                                                 |
| Watch scan                    | May read ahead only up to the log length. Early completion is allowed only for a terminal job with the entire log scanned. Done has exactly the modeled scan count.                                      |
| Owner settlement              | `owner-stopped` produces stopped watch ownership. Seal refuses running jobs and active watches, rather than cancelling them to make reap pass.                                                           |
| Dead cleanup proof            | Both initial inventory and locked per-record checks accept only dead owners. Live, absent and unknown owner proofs all refuse, even for terminal jobs.                                                   |

Keep the suite's move mappings, terminal-job cleanup normalization, focused/witness traces and
masking rules unchanged. The jobs adapter doubles process/pane observations and installs a systemd
test boundary (`jobs.mjs:208`), but runs production cleanup (`jobs.mjs:773`). It is not proof of
real systemd/PTY containment. All lifecycle witnesses, scenarios, mutations, retained-control
scenarios and TLC/refinement contracts remain reachability and regression obligations, not extra
exceptions to tune for a new backend.

The full lifecycle witness inventory at `lifecycle.qnt:426–472` is `w_goalCompleted`,
`w_secondCoordinator`, `w_borrowerRunning`, `w_resumedWorker`, `w_laterRunLost`, `w_crashReaped`,
`w_sealedReaped`, `w_noEffect`, `w_acceptedDelivery`, `w_notified`, `w_branchDeleted`,
`w_unmergedBranchKept`, `w_forgotten`, `w_rolledBack`, `w_takeOver`, `w_reconciled`,
`w_noEffectResumeReconciled`, `w_launchAcrossRestart`, `w_watchDrained`, `w_jobNotified`,
`w_workerJobReaped`, `w_workerCancelEndsJob`, `w_cancelledWatchDone`, `w_requestAnswered`,
`w_goalWoke`, `w_resumedLive`, `w_userComplete` and `w_cleared`. These are reachable-state
obligations, not safety claims. Preserve the existing chosen focused steps and budgets.

TLC's `seedValid`, `rpcTargets` and `watchTargets` remain invariant checks
(`spec/lifecycle/tlc/check.mjs:172`). Preserve `AG EF_user strictClean`, coverage acceptance and
decreasing `responseRank` for responsive command bursts. Preserve weak-fair `RpcProgress` and
`WatchProgress`, including explicit hung/owner-loss alternatives, and `SettledQuiescence` under its
existing notification fairness (`check.mjs:135–160`). These are bounded recoverability,
responsiveness and no-endless-renotification obligations, not unconditional progress when an
endpoint hangs. No scheduler strategy or finite abstraction is replaced by systemd.

### Adjacent formal contracts

| Source                                       | Complete relevant obligation names and retained owner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec/launch/machine.qnt:62–117`             | `noOrphanProcess`, `execNeedsCommit`, `readyNeedsCommit`, `commitOrder`, `deliveredOnce`, `taskOnce`, `continueHasTask`, `startedMeansDelivered`, `noEffectMeansNothing`, `failedIsDecided`, `oneLive`, `liveIsLatest`, `recoverable`. Keep pae's launch journal, gate, name claim and no-replay receipts. Unit creation is only the process allocation edge.                                                                                                                                                                             |
| `spec/delivery/delivery.qnt:137–208`         | `atMostOnce`, `deliveredHasMessage`, `settledStaysSettled`, `dispatchingInFlight`, `piHoldsDispatched`, `liveRequestWoken`, `queuedRequestIsLive`, `answeredReachesWaiter`, `answerHasReceipt`, `waitingIsLive`, `pendingIsCurrent`, `pendingHasWaiter`, `forwardConsistent`, `workerCanReach`, `terminalHasRevision`, `recoverable`. Keep quiet-state delivery and guidance broker receipts/rebinds, not unit exit notifications as delivery.                                                                                            |
| `spec/verification/verification.qnt:138–219` | `acceptedNeedsCurrentPass`, `acceptedNotWhileAsking`, `passBelongsToTurn`, `passMatchesWorkspace`, `receiptNeedsCleanPass`, `receiptIsProcessLocal`, `noUntrackedJob`, `checkingOnlyInFlight`, `flightNeedsProcess`, `sealNeedsPass`, `sealLeavesNoDispatch`, `recoverable`, `flightEnds`. Keep current-turn/workspace/process-local passes, evidence and gate-job cleanup. No pass survives worker restart. Force records bypass, never acceptance.                                                                                      |
| `spec/system/system.qnt:178–279`             | `goalNeedsCoordinator`, `goalCompletesMerged`, `goalForceRecorded`, `cancelledStaysStopped`, `reapedLeavesNothing`, `panesMatch`, `parentExists`, `onlyTurnsStartWork`, `crashedGoalRecovers`, `goalRestartsBounded`, `treeKeepsWork`, `treeCreatorExists`, `treeUsers`, `treeRemovalSafe`, `headlessOwnersExclusive`, `headlessReloadHasService`, `headlessReloadFlagsConsistent`, `atRestClean`. Keep pae's Goal/tree/admission policies and P/B's archived-agent projection. At-rest state must not hide jobs, panes or unread output. |

`spec/system/refines/DISAGREEMENTS.md` and bounded models distinguish product abstractions from
runtime proof. In particular panesMatch is not a demand to invent headless panes. Preserve the
headless owner conformance and bounded recovery contracts in
`spec/delivery/headless-owner.qnt:177–215` and system headless-owner refinement, including
`atMostOneOwner`, `lockMatchesActiveOwner`, `liveForeignNotDisplaced`, `sessionHasSingleOwner`,
`reloadStateConsistent` and `boundedRecovery`. A surviving endpoint must have one owner service,
with reload flags and locks reconciled, not competing new owners. The system README is aspirational
where refinement records differences. This proposal does not change background lifetime or introduce
Goal restart policy merely to match that abstraction.

Shared job storage stays unchanged. Preserve `spec/job-store/README.md:34–45,95–123` lock
ownership/rank order, first-writer immutable results, natural-exit precedence over cancel,
result-bound notification/retrieval, limits, honest durable reads and no orphan runners/panes.
Removal still requires authorized intent, tombstone/receipt recovery and no in-place live deletion.
Neither a worker cgroup nor an exit publisher bypasses those locks or removal transactions.

The attach-versus-resume disagreement in #84, fixed by #85, remains relevant. Attaching a view to an
existing worker must not be interpreted as permission to resume its session in a second Pi. Keep the
worker guard and bridge's runtime claims/tombstones, even with a shared unit descriptor.

### Runtime behavioural contract beyond the formal models

Every section of `subagent/TUI-WORKER-CONTRACT.md` remains authoritative.

| Section and lines                | Components retained and obligation                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Implemented boundary, 3–28       | Separate headless/native/AgentSH routing, shared wait and private store/protocol. No backend widening.                                                                                                                                                                                                                                                                             |
| Headless foreground, 30–62       | Headless manager/FIFO/socket. Flat helpers, exact typed interactions, no pane/promotion, no replay, owner shutdown and explicit new attempt after proven death.                                                                                                                                                                                                                    |
| Placement/lifetime, 64–90        | Native manager scheduler and tmux adapter. Limits 16 groups, eight specs and four launches. Same-server placement, durable whole-group promotion, background independence and pending scheduling only on reattachment.                                                                                                                                                             |
| Names, 92–137                    | Task-name store, alias projection and bridge canonical sync. Stable task identity, revision/claim fencing, async lock refusal, stale-event fencing and latest-observed rename policy. Names never grant control.                                                                                                                                                                   |
| Authority/input, 139–161         | Trusted immutable launcher, child-local permission gate, separate operator capability and live parent status check. No credential inheritance or retained JSON authority. Parent guidance stays custom input, never slash dispatch.                                                                                                                                                |
| Startup/trust, 163–184           | Worker trust hook, bounded readiness and private failure artifacts. Unresolved ask declines without saving policy. Failed launches stop exact started processes, retain settled siblings and never replay.                                                                                                                                                                         |
| Control/results/waits, 186–236   | Child server/store, guidance and quiet-state queues. Authenticated bounded frames, durable deduplication, ambiguous dispatch refusal, allowlisted public discovery, immediate yield, per-turn results and deduplicated settlement wakes. Keep explicit resume/compaction semantics and human-activity fences.                                                                      |
| Acceptance/continuation, 238–261 | Acceptance and continuation reducers. Explicit unique criteria and evidence, configured gates, one durably consumed routine-continuation budget with all inhibition conditions. Crash never replays reservation.                                                                                                                                                                   |
| Worktrees, 263–326               | Guarded ownership registry and trusted profile cleanup. Borrowing is not ownership. Dirty/unmerged/history/activity checks, mandatory coordinator cleanup, durable retries and force leftover audits survive pane/unit deletion. Force never removes protected trees or grants acceptance.                                                                                         |
| Cancel/reap, 328–395             | Child idle reservations, recursive subagent/local job cleanup, immutable output snapshots, final activity check and seal. Verified dead pane identity, tombstones and stopped-owner leases. Direct-parent-only prompt/cancel/resume. Ancestor reap stays deepest-first. Seven-day retention keeps all pins and quarantine identity checks. Corrupt/missing inventory fails closed. |
| Jobs dashboard, 397–417          | Session-bound local controller and exact child capability. Restricted operations, separate human confirmations, no start/adopt/signal/shell or sibling fallback.                                                                                                                                                                                                                   |
| Validation/packaging, 419 onward | Existing packaged launcher, readiness/control/reap tests and supported-platform boundaries remain gates. Design does not replace them with a systemd smoke test.                                                                                                                                                                                                                   |

Account/provider routing retains fresh committed request snapshots and captured in-flight stream
identity. Retain permission one-shot answers and timeout/cancel nonapproval. Scheduling, retention,
authentication, cleanup and runtime verification are not candidates for deletion merely because a
service manager can signal processes.

## Measured surface and planning estimates

Measurements count physical source lines at the SHAs above, not generated bundles or tests. They are
candidate review surfaces, **not lines guaranteed removable**. Avoid counting whole managers as
savings. The following disjoint pae regions total 701 lines of mixed process/placement policy.

| pae region                                 | Lines | Disposition                                                                          |
| ------------------------------------------ | ----: | ------------------------------------------------------------------------------------ |
| `subagent/process-identity.ts:1–37`        |    37 | Retain for parent, tmux and fallback identities.                                     |
| `subagent/tui-worker-tmux.ts:139–247`      |   109 | Process signalling/wait helpers. Potential backend replacement.                      |
| `subagent/tui-worker-tmux.ts:666–766`      |   101 | Mixed pane/process inspection. Share evidence interface, keep pane fencing.          |
| `subagent/headless-foreground.ts:932–1255` |   324 | Launch orchestration. Replace only process allocation, keep gate/authority/receipts. |
| `subagent/tui-native.ts:3757–3786`         |    30 | Process evidence adapter, replace input not policy.                                  |
| `background-job/systemd.ts:158–257`        |   100 | Shared precedent to audit, not removable or a safe oracle today.                     |

Whole-file context measured with `wc -l` is 2,161 lines for tui-worker-tmux, 5,062 for
headless-foreground, 10,176 for tui-native, 2,377 for tui-worker-server and 759 for
tui-worker-store. The last two remain child authority and durable state, not supervision savings.

P's `harness-worker.ts` is 61 lines, `cli-runtime.ts` 308, `tmux-topology.ts` 1,832 and native
subagent mapper 180. These total 2,381 context lines, mostly retained. B's `runtime-registry.js` is
287 lines, `subagent-task-projection.ts` 556 and `foreground-task-operator.js` 239. These total
1,082 lines. Registry identity checks can consume a shared descriptor but projections/operator
validation cannot disappear.

The following ranges are **unmeasured engineering budgets**, not measured future additions or net
savings. Removed means actual deleted source after migration, excluding code merely moved. Fallback
support limits possible removal. Service code is budgeted here without authorizing a new repository.

| Candidate  | pae removed / added | P removed / added  | B removed / added | New supervisor added |
| ---------- | ------------------- | ------------------ | ----------------- | -------------------- |
| pae owner  | 30–180 / 400–900    | 0–30 / 40–120      | 0–60 / 40–150     | 0                    |
| P owner    | 30–250 / 300–800    | 0–60 / 1,000–2,500 | 0–80 / 100–300    | 0                    |
| Standalone | 30–250 / 300–800    | 0–60 / 100–350     | 0–80 / 100–300    | 1,200–3,000          |

A standalone service should initially live in pae. A fourth repository requires separate scope
approval. Additional orchestration moves under the latter two choices are not claimed as removal.
The 14,000-plus manager lines are not transport-only and need a separate decomposition before any
larger savings claim. No estimate includes deletion of tests or Quint.

Reproduce without running tmux or loading shell/session configuration. Supply the immutable SHAs
from the baseline table. `rg` locates boundaries, `wc` measures entire files and Python counts
inclusive regions without inventing future code.

```sh
env -i HOME="$HOME" PATH="$PATH" bash --noprofile --norc <<'SH'
base=1e25bf3d43f1180aca8dcc4e020364e652bf594f
p=4426f36a93b32f63b3c0a0ec74ffb4990cf8d83f
b=7e7cdce7fa751ccafc475c791233e10ddd637827
git show "$base:subagent/tui-worker-tmux.ts" | rg -n 'async (inspect|launch|reap|promote)'
git show "$base:subagent/headless-foreground.ts" | rg -n 'launchWorker|startPrompt'
for f in tui-worker-tmux headless-foreground tui-native tui-worker-server tui-worker-store; do
  git show "$base:subagent/$f.ts" | wc -l
done
pp=packages/server/src/server/agent/providers/pi
for f in "$pp/harness-worker.ts" "$pp/cli-runtime.ts" \
  packages/server/src/server/tmux-topology.ts \
  "$pp/extensions/pi-subagents/native-subagent-links.ts"; do
  git -C /home/theo/Workspace/paseo show "$p:$f" | wc -l
done
for f in shim/runtime-registry.js extension/subagent-task-projection.ts \
  extension/foreground-task-operator.js; do
  git -C /home/theo/Workspace/paseo-bridge-pi show "$b:$f" | wc -l
done
python3 - <<'PY'
import subprocess
regions = [('subagent/process-identity.ts', 1, 37),
           ('subagent/tui-worker-tmux.ts', 139, 247),
           ('subagent/tui-worker-tmux.ts', 666, 766),
           ('subagent/headless-foreground.ts', 932, 1255),
           ('subagent/tui-native.ts', 3757, 3786),
           ('background-job/systemd.ts', 158, 257)]
for path, lo, hi in regions:
    text = subprocess.check_output(['git', 'show',
        '1e25bf3d43f1180aca8dcc4e020364e652bf594f:' + path], text=True)
    print(path, lo, hi, len(text.splitlines()[lo-1:hi]))
PY
SH
```

## Phase 1 validation and Phase 2 gates

Phase 1 reviewed the pinned source, counted the regions above and mapped guarantees. No model, full
test suite, live unit or tmux session was run. Formatting and local diff review are the only
requested execution checks. The proposal is not verified runtime delivery.

Before approval to ship Phase 2, resolve PTY containment and durable post-exit evidence, close the
#780 liveness prerequisite, demonstrate crash cuts before/after unit allocation/commit/dispatch,
prove no duplicate attempts or prompts, retain all existing exception baselines and separately
validate unknown/deactivating/cgroup-empty, parent-death, reload, permission, jobs, cleanup and
platform behaviour. After approval, include targeted isolated real-user-systemd behavioural cases
with explicit private tmux sockets where needed. A green sandbox differential run alone cannot prove
real cgroup containment. Tests and models are unchanged by this design. Do not publish
implementation changes, migrate owners, change nix-config or launch a new implementation phase
without explicit human approval.
