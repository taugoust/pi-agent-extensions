# Native TUI subagent integration contract

## Implemented boundary

**The Linux native route is wired into the actual `subagent/index.ts` tool execution and dashboard
adapters.** Default `background=false` native launches now use a genuinely headless Pi RPC process;
`background=true` retains the existing native-TUI/tmux path. `HeadlessForegroundManager` handles
foreground worker launch/control/status/results/recovery; `TuiNativeManager` remains responsible for
TUI placement, promotion, and verified pane reap. Full AgentSH execution retains its previous
backend; this work adds no Darwin route.

Runtime files:

- `subagent/headless-foreground.ts`: default foreground RPC launches, owner-bound lifetime,
  authenticated task API, bounded session history, interactions and explicit headless reap.
- `subagent/tui-native.ts`: background TUI groups/attempts, serialized scheduler, task projections
  and parent lifecycle integration.
- `subagent/group-wait.ts`: one snapshot/deadline across native and legacy groups; previously
  finished children and newly started groups do not join a wait.
- `shared/tui-worker-protocol.ts`: bounded authenticated control and public discovery allowlist.
- `subagent/tui-worker-store.ts`: private manifests, atomic/fsynced state and retained artifacts.
- `subagent/tui-worker-server.ts`: child-hosted socket, durable dispatch receipts, live activity,
  current-turn outcome and idle reap seal.
- `subagent/tui-worker-extension.ts`: real TUI input/session/report hooks and mandatory local
  notification/outcome tools.
- `subagent/tui-worker-client.ts`: control and distinct operator-capability clients.
- `subagent/tui-worker-tmux.ts`: immutable launcher contract, owned placement, promotion and
  verified dead-pane reap.

## Headless foreground first release

Default native foreground tasks use `pi --mode rpc` through the same immutable trusted launcher and
authority disposition checks as native TUI workers. Each worker has a private, child-owned FIFO
opened O_RDWR by a gate-waiting launcher before `exec`; the Pi retains that FIFO as stdin so RPC
mode never sees accidental EOF. The parent never owns a stdin pipe or writes FIFO frames: prompts,
abort, status, pending typed interactions and resolution travel through the authenticated
child-hosted Unix socket. RPC stdout/stderr are not lifetime-critical pipes. The worker manifest
carries `execution: "rpc-headless"` and process PID/start token, and omits `placement` entirely.

The trusted launcher still removes inherited AgentSH capabilities and starts child-local
authorization when guard-only mode is selected. RPC `ctx.hasUI` is not a usable custom UI
(`ctx.ui.custom()` is unsupported); questionnaire/permission adapters use
`__paeWorkerInteractionsV1` and typed pending DTOs instead. Parent-owned idle-context decisions are
currently registered only for native TUI-pane workers: RPC-headless workers deliberately do not
publish `__piIdleContextParentV1`, so their idle warning fails closed rather than waiting for an
unresolvable parent UI action. Pending requests are committed before display, remain durable while
Paseo is closed, and accept only authenticated, schema-valid, one-shot answers. Cancellation/timeout
can never approve a permission. `__paeForegroundTasksV1` exposes exact
session/epoch/task/child/worker targets for parent UI prompt/respond/stop/view; the Paseo bridge
must additionally validate its own parent capability. History is read from the Pi session file with
a bounded tail and bounded cursor pages; live assistant text comes from worker message-update hooks.
User interactions are never added as model tool parameters.

Headless helpers are flat: the worker blocks the `subagent` tool, and tmux-only operations fail
visibly with “no pane exists”; there is no fallback to a pane. Their cleanup receipt records an
explicit flat-headless empty subagent inventory based on that enforced prohibition, without
requiring the delegation extension to be loaded; the local job controller is still mandatory. A
background TUI child may create its own direct headless foreground helpers. Promotion of headless
work is unsupported; no process restart or original-task replay is allowed. Explicit resume of a
still-live worker uses its endpoint; a dead worker requires verified PID/start-token death and an
explicit new attempt from its retained session. Uncertain initial dispatch is not replayed. Parent
shutdown cancels and seals/reaps owned headless workers; background TUI lifetime is unchanged.

## Placement, scheduling and lifetime

A background single creates a new window in the calling parent's tmux session. Parallel/chain
children share their group's window. Limits remain 16 background groups (`MAX_BACKGROUND_SUBAGENTS`
supplied by the existing entry point), eight parallel specifications, four simultaneously launched
children per group. Role model/thinking defaults remain independent (managed default
`gpt-6-luna:low`), but physical provider and account follow the owning session. Trusted launch
environments carry only the private routing descriptor path and owner identity; no credential or
model-supplied routing authority is forwarded. Resumes retain the role model rather than pinning the
old provider/account. Each subsequent request resolves a fresh committed routing snapshot; an
already dispatched stream keeps its captured identity.

Unpromoted foreground groups stage on the same server in a group-specific infrastructure
session/window tagged `@pi_infrastructure=1`. They remain parent-bound: normal shutdown cancels
foreground work; a child watchdog verifies the parent PID/start token and exits on parent death.
Reload does not silently create a new foreground owner. Background children do not depend on a
parent pipe/socket/PID lifetime.

Promotion moves the whole group window into the current caller session without restarting Pi,
changing PIDs, or leaving child-local job panes behind. Child jobs use their actual local
`TMUX`/`TMUX_PANE`, not an RPC parent job proxy. Promotion persists durable ownership before
movement and requires the original server epoch.

Session-owned group records rehydrate after parent crash. Already launched background children
continue independently. **Pending parallel/chain children are scheduled upon parent reattachment; no
scheduler runs while the parent is absent.** There is no automatic reopening of dead/reaped
attempts. One PID/start-token-fenced parent scheduler may write a session's groups at a time.

## Canonical task names

New native/headless launches accept `displayName` (one to four words, at most 80 characters). Legacy
kebab-case `name` remains compatible; absent names use a deterministic bounded task-word fallback,
never another model request. Presentation does not authorize task control or navigation.

`task-name-store.ts` owns private `task-names/<hash(ownerSessionId, taskId)>.json` metadata. The
stable task name survives attempts; the current writer claim includes group, child, attempt, runtime
and worker epoch. Claims and compare-and-swap renames serialize under a private root lock and
increment a persisted revision. Older/competing attempts cannot reclaim or rename. Claims and
renames return promises. Contending processes subscribe to directory changes before acquisition and
wait asynchronously (up to five seconds), with event-driven wakeups and a 100ms asynchronous retry
fallback for coalesced filesystem events (no blocking sleep or spin). A crash-held writer lock fails
closed at the deadline, retaining the lock instead of guessing liveness or taking over. Names are
not reconstructed from historical prompt titles, and legacy workers are not retrofitted.

The worker's `session_info_changed` handler persists accepted Pi renames, visibly rejects
invalid/stale writes, and mirrors metadata into the Pi session and owned tmux pane. Read-only
manager projections resolve the same stable task metadata, including retained attempts. A
worker-local `__paeCanonicalTaskNameV1` adapter exposes session-bound `get()` and revision-bound
asynchronous `rename(name, revision, source)` for a bridge (callers must await its result); stale
attempts may observe names but cannot write them. `subagent-name-changed` carries identity/revision
for accepted renames, not routing authority. Echoes are no-op writes. Passive workers observe new
canonical names without claiming write authority.

Tmux aliases are independent one/two-word ASCII slugs, with numeric suffixes only for collisions. No
opaque task or pane IDs are appended. Alias applications are serialized per worker identity across
backend instances and extension reloads. Each queued application rechecks placement identity after
older work settles; a worker-local desired/applied projection coalesces edits, retries failed
unchanged aliases on observation, and discards old pending desires at shutdown. Only successful tmux
writes count as applied, so metadata/session-name acknowledgement cannot hide a stale alias. Only
the first child may rename its owned group window; an explicitly parent-named group keeps its own
readable alias, and other parallel children never rename that window or a promoted caller session.
Naming never promotes or changes background visibility. The bridge subscribes to existing native
agent title updates (including background titles only), binds callbacks to the exact
agent/session/operator, and updates the existing agent/workspace rather than creating another chat.
Existing valid Paseo names win initial/reconnect observation. The user-selected conflict policy is
**latest observed rename wins**, with serialized writes and no revision change for native write
acknowledgements/echoes. Sequence/generation fences discard stale subscription events; unchanged
status snapshots are not renames, delayed reconnect baselines cannot overwrite newer local
revisions, and older asynchronous completions cannot replace a newer observation. Invalid external
names are visibly rejected in Pi/Paseo and the last canonical name is restored without creating a
revision. Canonical workers bypass competing LLM title generation. This is eventual reconciliation,
not strict lossless CAS: simultaneous edits may overwrite one another, and an identical user title
versus a pending native echo is indistinguishable through the existing native API (echo tracking is
bounded to 32 writes/30 seconds).

## Authority and input

`PI_TUI_WORKER_LAUNCHER` must resolve to an executable immutable `/nix/store/` path.
`PI_TUI_WORKER_LAUNCH_MODE=guard-only|none` must match the actual parent disposition. Missing,
mismatched or unavailable dispositions fail closed. Pending launches re-resolve the current launcher
environment rather than trusting a retained executable path.

Under full AgentSH a plain native worker uses launch mode `agentsh-child`. The contract accepts it
only for a launch that carries a freshly minted child capability. The env carries the supervisor
socket, session, generation, incarnation and `AGENTSH_CHILD_CAPABILITY`. It never carries the
parent's control token or approval credentials, which the launcher removes. A worker that starts in
this mode without its complete supervisor identity refuses to load. Reap or cancel revokes the
capability.

The guarded launcher starts a fresh `agentsh permission-gate run -- rawPi` for each child. Parent
relay credentials are removed. Children use their own gate/local extensions; prompts/tools remain
blocked until child-local authority is active. Initial requested tools restrict extension tools too,
with mandatory `notify_parent` and `task_outcome` retained.

Operator mode has a separate capability/hash and request namespace. The generic control token cannot
change permission mode. Every new initial application, pending launch and resumed attempt queries
the current live parent `__PAE_PERMISSION_GATE_OPERATOR_V1__.status(owner)` and validates its exact
session identity. Retained `operatorEnabled` JSON is observational, never authority to restore
prompts-off. Existing children may retain previously authorized mode. Explicit live operator events
propagate through a separate serialized queue, not behind slow model launches.

Parent/model instructions use custom `harness-control` messages prefixed **“Parent instructions:”**.
They do not enter slash-command dispatch. Child guidance gives direct human TUI/Paseo instructions
precedence and requests parent notification on material scope changes. Human keyboard/Paseo remains
actual user input. Owned session switching/forking is blocked to preserve session identity.

## Unattended startup and project trust

Workers participate in Pi's pre-session `project_trust` event. Existing saved decisions (including
parent-directory decisions), explicit CLI overrides and global `always`/`never` policy retain their
ordinary meaning. Only an unresolved `ask` is declined for that process, without saving a decision;
untrusted project settings cannot grant their own trust. This prevents an unseen interactive trust
dialog from blocking `session_start` and control-socket creation. No credentials, permissions or
global defaults change.

Startup asks the worker for status before it checks the pane, with per-call timeouts that grow from
1 to 10 seconds, because a loaded worker answers slowly. A worker whose own state shows a `ready`
event from a live process gets extra time to answer. Startup timeouts retain a private, epoch-bound
`startup-failure.json` with a bounded reason that names the unmet condition (`no-ready-report`,
`status-unanswered`, `not-ready-for-prompts` or `project-trust-prompt`), never raw terminal text. A
launch that fails after its worker started stops that worker: it is asked to exit, then its pane's
process group is signalled, then its dead pane is removed. A failed launch is never started later by
observation, so its status and notice stay failed. Observer/RPC failures are separate from the
original task/launch error. A parallel sibling's launch/readiness failure still cancels the group,
but cleanup must retain another child's authenticated settled report/outcome and terminal execution
result rather than replacing it with that sibling's timeout. This does not retry readiness by
replaying any task. Missing sockets or panes remain insufficient proof of child-local cleanup; the
existing reap safeguards still apply.

## Control, results and waits

The child owns the control socket and durable request receipts. Observer disconnection, bounded-wait
cancellation and parent SIGKILL do not control background worker lifetime. Retry an uncertain
mutation only with the same request ID; persisted intent without confirmed dispatch returns
`ambiguous`, never automatic replay. Receipt capacity fails closed.

Private manifests are 0600 under validated 0700 directories. Public discovery uses an explicit
allowlist and omits control/operator credentials. Launcher-set
`PI_HARNESS_{PARENT_SESSION_ID,TASK_ID,GROUP_ID,CHILD_ID,ATTEMPT,RUNTIME_ID,CONTROL_SOCKET}` are
identity/discovery, not authorization.

Root list/tasks merge native and retained legacy inventory. Public `yield` returns one immediate
snapshot across both backends (or an optional owned `job_id`) and requests the end of the current
run when it is the sole tool. It does not suspend workers or the conversation; mixed tool batches or
queued messages may continue. Existing guidance and completion producers remain responsible for
wakes; yielding never acknowledges delivery. Group-specific controls remain backend-owned.
Structured routine updates go through `quietState.enqueue`, with persisted per-child replay cursors;
there are no routine parent transcript injections. Background terminal execution snapshots
(including failed/lost launches) enqueue deduplicated completion wake-ups with job/child
result-routing IDs. They wake idle parents or steer at the next tool-safe boundary, without sharing
the guidance quota/throttle. Foreground results and replayed historical settlements do not wake
again; task outcomes alone remain quiet until settlement. Explicit guidance is separately bounded.
Findings are rate-limited and remain retained alongside model-reported task outcomes.

`agent_settled` writes retained reports while leaving Pi idle/messageable. An idle `toolUse` report
without a valid current-turn `task_outcome` is projected as `waiting`, not completed or executing:
it does not advance chains, emit completion wakes, or become terminal in group waits. This includes
sole-tool yields while descendants remain active; it does not imply an automatic model continuation.
Explicit errors/authority loss and aborts remain terminal. A settled tool-only outcome remains
supported; reports fall back to its useful summary when assistant text is absent. Delivered outcomes
still require acceptance evidence, and configured runtime verification separately gates accepted
delivery. New direct turns clear the old current-turn report/outcome without deleting artifacts. An
assistant `stopReason: aborted` is **cancelled**, not completed, and a chain does not advance from
it. Current-turn snapshots prevent old replayed outcome events from resurrecting stale delivery
claims.

Live idle resume continues in the same Pi process. Dead/reaped resume is explicit, verifies old
endpoint/process death and retained reap identity, copies the retained session into a new owned
attempt, and preserves task ID while incrementing attempt. Measured high-context continuations (at
least 80% of the window) require compaction; `compact:false` is rejected only for that measured
requirement. A model-reported checkpoint alone never forces compaction. `compact:true` explicitly
requests it; compaction has a five-minute control deadline. Pi's exact
`Nothing to compact (session too small)` and `Already compacted` errors are acknowledged no-ops
(`data.compaction = "not-needed"`, with reasons `nothing-to-compact` and `already-compacted`
respectively), retaining the context or existing compaction and allowing continuation. Other
compaction errors return a durable `compact_failed` / `receipt: "failed"` response and reconcile the
reservation with real activity; repeated request IDs never retry the mutation. Intervening human
activity remains protected even before Pi starts streaming. New parent-controlled prompts invalidate
previous-turn reports/outcomes after authority checks, because custom-message turns bypass the
ordinary `before_agent_start` hook.

## Acceptance and bounded continuation

Fresh model-facing single/parallel/chain launches require 1–16 explicit unique criteria per task
before routing or launching. The router enforces this; stored legacy specs and internal recovery
readers still accept missing/empty historical criteria. Requirements are not synthesized from task
text. `delivered` retains evidence/coverage validation; evidence and routine eligibility remain
model-reported, not independently proven.

The native worker's `agent_before_settle` hook accepts only an explicitly
`partial`/`continuation:"routine"` outcome with remaining work, next action and no failed criteria.
A synchronous `claimAutoContinuation()` durably consumes `WorkerState.autoContinuation.used` before
returning a custom-message boundary draft plus `continue:true`. Pi re-evaluates runnable context
after appending that draft (its incoming `context.canContinue` may correctly be false after the
final assistant). There is no parent prompt, relaunch or intermediate `settled` event. Repeated
final settlement is idempotent until new activity. A crash after reservation never replays the
continuation automatically.

This is one budget per worker assignment, not per reported outcome or model turn. Reload preserves
it; live steering/resume never resets it. Only a new launch or explicit successor attempt starts a
fresh budget. Cancellation persists inhibition before awaiting queue clear/abort. Direct user
input/control, noninitial parent prompts, guidance requests, dialogs, failed tools and aborted/error
boundaries inhibit it. Pending messages, closing/reap reservations, missing authority and all
non-routine outcomes suppress it. No new permission, model, reasoning, cwd or tool configuration is
introduced. Legacy/AgentSH backends retain explicit parent control.

## Worktree cleanup policy

The spawning coordinator's trusted `automaticWorktrees: true` defaults its ordinary child launches
to `worktree: true`, independently of Goals or the selected child's profile. Per-launch/item `false`
opts out; an object preserves explicit new-tree snapshot semantics. Automatic requests either reuse
an exact supervisor-owned cwd worktree through durable exclusive borrower attachments or provision
isolation, never fall back to the primary checkout. See
[automatic worktrees](../docs/automatic-subagent-worktrees.md) for dirty-source choices, retained
partial work, nested ownership and supported boundaries. No automatic Goal/coordinator-root
isolation is added.

The trusted built-in `coordinator` profile opts into `cleanupWorktreesOnReap`; ordinary workers and
scouts do not. The flag is trusted profile metadata, is retained in the worker manifest, and cannot
be supplied as an untrusted task parameter. On opted-in coordinator reap, guarded cleanup runs after
descendant/job cleanup and before the worker is sealed. A missing cleanup callback or cleanup
failure refuses reap and leaves the worker controller available for repair and same-request retry.
Workers without the policy retain worktrees by default. A parent may explicitly request
`cleanup_worktree: true` on reap; parent-side cleanup then runs after verified child/job sealing and
before final closure. This intent is durable across blocked retries and cannot opt a coordinator out
of its mandatory policy.

The attributable set includes the coordinator's exact parent-provisioned **owned** root and all
registered worktrees owned by authenticated descendant sessions, across repositories. Borrowing is
not ownership transfer: a nested coordinator borrowing an ancestor-owned root reconciles its owned
descendants before releasing its own attachment and reports the root as retained parent-owned. An
explicit request to physically clean that shared root still blocks while its creator/supervisor or
other users remain attached. Existing manifest/session ancestry and the ownership registry determine
this set, never display names or prompts. Missing lifecycle evidence is a blocker, not an empty
inventory. The reserved coordinator temporarily moves its own process cwd to its private runtime
directory; other harness-managed active workers/jobs still block removal (arbitrary untracked host
processes are outside the accepted coordinator-reap boundary). Descendants are removed before the
root. The existing guarded service checks retention, dirty/ignored/untracked artifacts,
physical/admin identity and branch history, uses non-force Git removal, and preserves branch refs
and commits, including unmerged commits. It never creates completion markers or commits to
manufacture cleanup eligibility.

A parent-side reconciliation runs after verified worker death but before pane removal, protecting
dead/restarted coordinators too. Blocked cleanup retains the controller or retained pane with exact
identities/paths and an immutable failure-report artifact when available. Registry `reap`
intent/removal phases make partial cleanup retryable after reload. A removed worktree is not
automatically reprovisioned on Resume; explicit owner recovery or a new task is required.

Force reap forwards the explicit force reason to the guarded cleanup callback and bypasses
configured verification. It permits destruction/reaping of the coordinator even when its worktree
cleanup cannot complete; it does not remove dirty or otherwise protected worktrees. Durable leftover
registry audits identify worktrees left behind. Force does not create verification acceptance or
fabricate success. Worktree cleanup does not delete branches, mark work complete, merge changes, or
automatically alter task completion. Only worktrees registered to the managed task are covered;
external or unregistered worktrees are outside this cleanup boundary.

Legacy RPC coordinators without the current authenticated ancestry inventory fail closed on normal
opted-in reap; no missing ancestry is treated as an empty worktree set. An explicit force reason
allows the coordinator itself to be reaped after auditing discoverable registered leftovers and
recording inventory uncertainty, but never removes worktrees. Such an audit does not establish that
unregistered or external worktrees do not exist.

Native forced-bypass history remains discoverable in the existing
`<agent-dir>/state/subagent-worktrees-v1/*.json` ownership records as `reapAudits`, including
actor/root identities, recorded and observed path identities, reason and provenance uncertainty.
Retry is idempotent; capacity or persistence errors refuse reap rather than dropping audit history.
Legacy audits survive report-storage deletion in
`<agent-dir>/state/background-subagents-v1/worktree-reap-audit-*.json`; the reap result returns
`auditPath`. These are audit records, not permissions or verification acceptance. Force skips
removal entirely and preserves all activity, job/descendant, ownership and permission checks.

## Cancel versus reap

Cancel aborts work but never closes a pane. Idle-only `prepare_reap` synchronously reserves input
before asynchronously requesting cleanup through the authenticated child's session-bound local
subagent controller and `LocalJobController.prepareReap`. The subagent controller reserves native
TUI and headless delegation, refuses active/in-flight descendants, preserves terminal reports, and
recursively invokes authenticated idle-only child reap before job cleanup. Reservations remain held
through sealing and release on refusal. Native pane reap requires an advertised `recursiveCleanup`
capability before requesting shutdown, then verifies subagent cleanup in the retained receipt; older
live workers require reload rather than being stopped with an incomplete inventory. The local
controller reserves ordinary job operations and watch recovery, inventories all session jobs, and
refuses running/starting jobs, adopted/observation records, active watches and in-flight operations.
Refusals expose blocking IDs (bounded with omitted/total counts), never automatically cancel work,
and leave the child controller available for repair/retry.

Before deleting owned terminal jobs, the worker retains their status and bounded UTF-8-safe output
tails in private immutable `job-cleanup-*.json` artifacts (16 KiB per job, 256 KiB aggregate
output). The controller rechecks ownership, invokes ordinary terminal pane/process safety checks and
verifies no jobs remain. Its 20-second deadline is checked between awaited operations; individual
operations retain their existing timeouts. Preservation failure prevents deletion; partial cleanup
failure retains already-written snapshots and allows retry of remaining jobs. Only verified cleanup
followed by another idle/activity check durably seals input, records the epoch-bound cleanup
artifact and requests graceful Pi shutdown. For trusted coordinator profiles opted into worktree
cleanup, that guarded registry cleanup runs after the descendant/job reservation and before sealing;
force options are forwarded, and failures retain an unsealed repairable worker. On this sealed path
only, the worker emits:

```ts
pi.events.emit("harness-runtime-reaping", { runtimeId, taskId, childId, attempt, workerEpoch });
```

Ordinary exit/failure/cancellation is not reap. Bridge/server owners handle the public tombstone and
managed-agent archival. The launcher waits for real process exit; it will not kill a live Pi to
satisfy reap. It verifies server epoch, pane identity/nonce, process identity and dead state at the
destructive tmux boundary. Retried deletion uses a retained intent/tombstone. Before deleting a dead
worker pane, the launcher also verifies its durable seal and epoch-bound cleanup artifact. Parent
and unrelated sibling worker/job panes and retained reports remain intact; the child's owned
terminal job panes were explicitly cleaned before its exit.

Missing or old controllers never prove an empty job inventory. Reload a live worker or use a new
launch to acquire support. A worker already dead without verified cleanup refuses reap rather than
silently orphaning unknown jobs. Recovery requires the child's controller or explicit
user-authorized inspection/adoption of surviving jobs. There is no arbitrary cross-session fallback.
Native ancestor discovery follows only exact manifest identities and retained worker session
headers, including already-reaped intermediates. Periodic root refresh and list observe reachable
descendants without dispatching work, inheriting operator mode, consuming notification cursors, or
broadcasting routine findings. Stopped-parent group snapshots reconcile under the same
PID/start-token scheduler lock. Live-parent snapshots are observed without being overwritten. Root
list exposes descendant groups separately from direct groups. Ancestors may read descendant results
and explicitly reap terminal orphan groups under a stopped-owner lease. Prompt, cancel and resume
authority remains direct-parent-only. Ancestor reap preflights active descendants and recovers
stopped-parent terminal branches deepest-first. Reports and session headers remain retained after
pane removal. Reaped group payloads leave each manager's hot memory after their reports are
confirmed on disk. Sparse owner and task identities support lazy result, status, reap, resume,
task-history and ancestry lookup. Refresh does not reload those retained payloads. A low-frequency
cleanup pass retains fully reaped groups and worker directories for seven days after the last
retained result or reap access. A legacy group without a recorded start needs validated reap
tombstones for all started workers. The last recorded reap time starts its clock. A tombstone
without a recorded time may supply its own file timestamp only after its identity validates. No
other file age supplies a retention clock. Missing or invalid tombstones keep the group. Cleanup
only runs under the robust retention lock and an exact inactive-owner generation lease. Live owners,
pending notifications, unresolved verification, worktree cleanup evidence, referenced records and
malformed state pin the complete group. Reservations are local to the worker process, not
coordination authority for arbitrary separate processes deliberately reusing its session ID.
Unreadable/corrupt inventory fails closed rather than guessing ownership.

A missing worktree cleanup receipt can be satisfied by a read-only audit of its recorded checkout
and branch. The checkout must be absent without ambiguous symlink ancestors. The exact branch must
be absent from the owning Git repository. The repository must match an unambiguous validated
worktree registry record. An earlier successful audit may preserve that repository identity after
ordinary registry pruning, but both absence checks run again before deletion. Existing unresolved
cleanup receipts still pin the group. The private `.group-retention-worktree-audit.json` journal
records worker identity, paths, branch, repository identity, time and result. It keeps at most 512
entries and a durable write is required for success. Missing, replaced or unavailable repositories
fail closed. These audits never remove or modify repositories, checkouts or branches.

Retained Goal ownership, details and stop proofs hydrate the target and its attempt history before
checking identity. Completed read views release those payloads again. Worker deletion first renames
an eligible directory into a private quarantine inside `workers`. Its signed group receipt and
physical directory identity authorize cleanup after a crash, even when the manifest or report was
already removed. Unknown or replaced quarantine directories never authorize deletion.

## Trusted child-local Jobs dashboard

With parent authorization, `background-job/index.ts` now publishes a distinct in-process
`__paeLocalJobControllerV1` (`shared/background-job.ts`). It is bound to the actual current Pi
session, checks session lifetime on every call, and invokes the ordinary local job tool with its
existing `assertOwned` checks. The original delegated parent broker is unchanged. There is no
foreign-session argument, delegated child override, model-supplied scope or new shell authority.

The dashboard resolves an owned task/attempt, authenticates to its child-hosted TUI endpoint with
the complete parent/worker epoch identity, then requests `jobs` operations. The worker verifies that
its local controller belongs to the worker's actual current Pi session. This supports
list/status/output/yield/cancel/reap and watches/events/ack/unwatch only. Start, adopt, signal,
commands, arbitrary log paths and session/cwd overrides are rejected. Mutations retain durable
request deduplication. No model turn is started or tool allowlist changed.

The human dashboard shows build output/status and offers separately confirmed cancellation
(retaining pane/output) and reap (explicit cleanup). Root-local or sibling job IDs fail the existing
ownership checks. An unavailable or reaped child is reported clearly; jobs are never implicitly
cancelled and there is no parent-wide fallback. Explicit native child reap now includes the verified
terminal-only cleanup described above, not cancellation or implicit adoption. Re-adopting surviving
job panes in a live Pi remains an explicit recovery path.

## Validation and packaging

No billed provider requests: `tui-worker-test-provider.ts` is an explicit local deterministic
fixture. Tests include:

- `group-wait.test.ts`: mixed backend snapshots, legacy-first completion, stale finished siblings,
  deadline, empty snapshot and abort.
- `tui-descendants.test.ts`: multilevel orphan discovery, active-descendant ancestor-reap blockers,
  stale stopped-owner reconciliation, retained results, unrelated-session isolation, live-owner
  takeover refusal, local native/headless reservations, and old-worker capability refusal.
- `tui-native-observe.test.ts`: real control-server observation, new-turn outcome clearing, aborted
  settlement, skipped chain successor, cancelled aggregate and owned/foreign/reaped dashboard job
  routing.
- `tui-worker-jobs.test.ts`: bounded existing-job actions and rejection of
  shell/start/adopt/signal/foreign-scope overrides.
- `dashboard.test.ts`: output, separately confirmed cancel/reap and watch controls without model
  turns.
- `tui-worker-{protocol,server,extension,seal,reap}.test.ts`: validation/auth/dedup, guard failure,
  source/tool restrictions, temporary cleanup/input races, bounded refusal messages, failed-cleanup
  retry and preservation, coordinator worktree cleanup ordering/retry/force-policy coverage,
  sealed-only reap event and retained resources. `worktree-reap-manager.test.ts` verifies policy
  attribution to the exact worker manifest.
- `tui-worker-tmux.test.ts`: real Pi TUI/keyboard, group placement, observer crash, PID-preserving
  promotion, live input/reap races, retained reports and sibling safety.
  `tui-worker-tmux-reap-policy.test.ts` verifies guarded worktree cleanup runs before pane removal,
  failure preserves the pane, and force cannot bypass callback or activity rechecks.
- `tests/background-yield-runtime.mjs`: deterministic offline stock Pi 1.4.0 SDK sessions (verified
  with Node 24.21.0). Exercises both actual production yield results, sole-run termination,
  successful mixed batches, in-flight queued user input, post-yield user input, production
  quiet-state guidance while a child tool remains active, stock `Session.steer` replies, job/child
  completion wakes, busy-parent queues and duplicate completion events. Pass the stock Pi SDK
  directory and optional expected Node version; set `PI_YIELD_EVIDENCE_PATH` to retain JSON
  evidence. The child conversation transport here is stock SDK steering; authenticated native/RPC
  transport is covered by the native suites below. No paid provider or existing session is used.
- `shared/automatic-worktrees.integration.test.mjs`: non-Goal parent policy/overrides, repository
  provisioning, dirty-source gates, dirty partial-work replacement/resume, exact nested borrowing,
  multi-repository cleanup, borrowed-coordinator detach/reload retry,
  activity/foreign/physical-identity blockers, partial preparation and force audits.
- `tui-root.test.ts` / `tui-root-test-extension.ts`: real offline non-Goal coordinator spawning an
  ordinary worker with automatic provisioning or authenticated root reuse, nested normal reap,
  mandatory original-owner cleanup, explicit ordinary cleanup, source/branch preservation; actual
  registered root tool in real Pi, parent SIGKILL/rehydration, same-PID live resume, explicit reaped
  new attempt, readonly tools, outcomes/quiet receipts, guarded bash and operator propagation, real
  keyboard Esc and no chain advance. Legacy-manager fixtures exercise the actual mixed root yield
  snapshot and reject removed wait aliases. Real background-job fixtures exercise child-local
  creation through the normal guarded model tool, parent-local cross-session denial, authenticated
  list/output/cancel/yield, active-job reap refusal with retained controller, terminal-job cleanup
  on parent reap with preserved output, removed child job pane, and unchanged child PID/activity
  sequence before reap.

Guarded root command:

```sh
PI_TUI_ROOT_LAUNCHER=/nix/store/55ar22w07dsrl0v75vgp0nf8vnsg8p0q-pi-tui-worker/bin/pi-tui-worker \
PI_TUI_ROOT_MODE=guard-only \
node --experimental-strip-types --test subagent/tui-root.test.ts
```

For native real-Pi tests set `PI_TUI_TEST_PI` and `PI_TUI_ROOT_LAUNCHER` to the immutable raw Pi.
Without those binaries live tests explicitly skip; mocks alone are not durability evidence.
`nix/subagent-check.nix` includes the tests and accepts optional `piPackage`/`tuiWorkerLauncher`
supplied by parent composition. Parent owns overall README/declarative packaging/release; **include
new `subagent/group-wait.ts` in runtime module links**. This workstream does not commit or publish.
