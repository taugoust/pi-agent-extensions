# Exhaustive finite lifecycle recovery

```sh
nix develop .#quint --command node spec/lifecycle/tlc/check.mjs --out /tmp/lifecycle-tlc
nix-farm --flake .#checks.x86_64-linux.spec-lifecycle-recoverability --no-nom
# Explicit pre-merge/nightly coverage; deliberately outside the default checks set:
nix-farm --flake .#packages.x86_64-linux.lifecycle-recovery-deep --no-nom
nix develop .#quint --command node --experimental-transform-types \
  --test spec/lifecycle/tlc/*.test.mjs
```

The regular `spec-lifecycle-recoverability` flake check covers configurations 0–4 and 6–12 on
supported tlx platforms. The opt-in `lifecycle-recovery-deep` package covers configuration 5,
including main/reference graphs and their watch/RPC temporal properties. Both tiers are required
before merging lifecycle changes. The regular result alone is not the complete finite proof. Deep is
a package, not a flake check, so default check builders cannot select it accidentally. Nightly and
pre-merge scheduling belongs to the parent; this change installs no schedule. The original Quint
checker stays independent. Simulation, scenarios, differential adapters and their 22 product plants
remain available. The differential baseline is 21 caught and `completion-redelivered` missed.

## Recovery semantics

The complete finite graph checks a sufficient **response-normalized user recovery strategy** from
**every reachable state**, not universal eventual recovery or bounded random traces.

- Environment edges never provide recovery. Crashes, new hangs, ordinary polling, CI, merges and
  worker results cannot be borrowed as escapes.
- At a state with enabled authenticated protocol responses, **every** response successor must be
  winning. User choices wait until this response burst normalizes.
- Only response-quiescent states use an existential user predecessor.
- The least fixed point starts at strict clean and has no path-length limit.

This is stronger than treating replies as existential user edges. A user cleanup racing a reply
which always returns to the request state does not establish a strategy. Synthetic tests exercise
that counterexample, nondeterministic reply outcomes, optional user stuttering and long paths. Every
response edge must strictly decrease an explicit nonnegative rank. The rank includes both RPC work
and watch-obligation transfer. Prepare-to-exit, cancel-to-exit and Goal exit with a pending stop
must strictly decrease too. Worker cancel has ranks three, two and zero before watch obligations are
added. Known-daemon cancellation, supervisor replacement and stop confirmation have ranks three,
two, one and zero. Independent per-role weak fairness checks justify finite response normalization.
There is no fairness assumption on user actions or new hangs.

The abstraction assumes stable responsiveness during the recovery suffix. Worker and watch-daemon
hangs remain possible everywhere in full reachability, including pending RPC states. Public cancel
first stops the run, then issues an exit to the same worker. The exit response includes owner
shutdown, watch settlement and process death. Assigned Goal cancellation pauses the Goal before
exit. A later prompt allocates a new attempt and reuses the saved session. It cannot restart the
cancelled process. Prepare may deterministically refuse, allowing cleanup and retry. Observe-death
cannot kill a live process. Startup cancellation and authenticated direct-owner stop abort pending
requests rather than inventing replies from dead processes. A live hung coordinator cannot be
atomically paused.

Root caller authority differs from worker tool authority. Root may cancel an exact started
descendant without stopping its Goal or owner first. A bounded authenticated cancel timeout permits
exact-identity force-stop. Under #1157, Root refuses manifestless Pending cancellation while the
owner's Pi holds its flock, even when its Goal is paused. After owner exit frees that flock, Root
can cancel the exact unallocated child. A live responsive coordinator can issue authenticated Stop
and reap for its own child. Root never borrows a live owner's authority. Human dashboard jobs
controls use the directly owned worker's authenticated jobs RPC. They do not run as root-service
calls against foreign jobs or require an LLM turn.

## Strict clean

Clean requires no worker process, unreaped attempt, held lock, launch intent, attached attempt, open
request, active Goal, unreaped job, live or unreaped watch daemon, owned watch obligation, pending
RPC, or outstanding receipt/batch obligation. Stopped Goal-held coordinators and owned Ready trees
are not exempt.

Audited retention releases dirty or unmerged work to the user and reports it. It does not delete
files, discard commits or pretend a branch merged. Physical absence is tracked independently of
ownership release. A stopped watch preserves its unread cursor and produced-log count. It is not
natural completion and never becomes `scanned = log` just to pass cleanup.

The frozen shared watch type lacks Stopped. `watchStopped`, `watchReleased` and daemon ownership are
explicit envelope facts. The clean ownership projection excludes only a confirmed stopped, released
record whose daemon is gone. Raw state and unread cursor remain in the graph and report. Ordinary
dead-worker reap succeeds without falsely completing an active watch.

## Watch supervision

Unwatch only writes `.stop` and returns stopping. A responsive runner processes it before reading
more bytes. This is a separate `watch-response`, not a user scan step. A hung daemon can be
cancelled through existing known-ID jobs controls. Cancellation does not close the watch record. A
responsive live owner then runs the real periodic `recover` and `ensureRunner` continuation,
allocating a NEW authenticated daemon to consume the existing stop marker. Only that new identity
clears old Hung. The supervisor never settles an LLM turn or creates unrelated work.

Original cancelled metadata remains separately owned when a replacement is allocated. Reaping the
old ID cannot kill the replacement. Existing worker prepare-reap stops and reaps all owned daemons
once records are terminal. Root-owned watches use their own host controls, not child prepare RPC. A
hung daemon after its last record stopped is not automatically an obstruction.

Temporal watch properties are conditional on the current identity. They permit explicit
cancellation, replacement, owner loss or a new hang to end that identity's response obligation. They
do not assert absolute eventual stop while a user repeatedly cancels responsive replacements. The
response-normalized recovery strategy does not sabotage responsive actors this way.

## Shared source and actual-code correspondence

`finite.qnt` imports the same lifecycle guards and effects as simulation. Every run generates TLA+
with `quint compile --target tlaplus`. The appended TLA+ defines observations and temporal
harnesses, not a second lifecycle reducer. Source and checker-input hashes are recorded. Concurrent
input changes fail the run. There is no generated-code cache. The terminal seed uses top-level
aliases for all thirteen shared effects and guards to preserve compiler sharing. A mandatory Rust
Quint witness replays the guarded chain and checks full-state equality. TLC checks `seedValid`. This
is not a hand-maintained snapshot or a reduced seed.

`tlx` is an independent native checker, not Java TLC. Both run the exact generated module and
configuration. Native runs use `-tlc -workers 4`. Complete state counts, full-state node and edge
hash multisets, strategy verdicts and temporal verdicts must agree. The graph VIEW retains the
entire `m` record, not its repeatedly rendered `ToString`. It cannot merge states. Quote-aware
record parsing preserves strings and every ownership, cursor, intent and lock distinction.
Insignificant value-printer whitespace is normalized. The DOT reader streams lines, hashes each
complete normalized raw state with SHA-256, and preserves every semantic observation. Full DOT
artifacts retain the raw records. Interned IDs and seed traces avoid retaining whole input lines.
Regular configurations cross-check the streaming reader against an independent original string
parser before accepting graph signatures, recovery verdicts or traces. No graph-5 file is loaded
into one V8 string. A JIT layout miss falls back to dynamic values rather than repeatedly restarting
the search.

`product-conformance.mjs` measures actual code paths before accepting main expectations. Exact keys
and values of 48 booleans are checked in `product-facts.json`, including the true semantic-content
notification fact. Seven pending-descendant outcomes and nineteen watch outcomes are checked
separately. Pending cancellation checks the exact ownership refusal and unchanged record bytes.
Idle-worker daemon controls and public cancellation are independent forks. Each fork has a fresh
controller and writer directory. Cancellation runs the real shutdown hooks, preserves unread watch
output and closes child-local jobs authority. The saved cancelled state then verifies a new child
identity at attempt two on a later prompt. The #305 probe times out an authenticated local RPC and
uses the production process-group verifier against one disposable detached helper. It checks the
persisted PID, token, boot and namespace proof before reap. It does not launch a Pi worker. The #628
watch shutdown probe checks the cancellation result, stopped event, preserved unread cursor and
bytes, and daemon cleanup. Other probes use real reducers, public manager paths, actual notification
eligibility and Unix RPC. Scripted worker liveness, tmux effects and allocation seams are documented
in that file. These are not end-to-end proofs of every OS process path.

## Main and reference

Known main failures have exact structural classes, causes, issues and expanded shortest traces. New
classes, stale expectations and changed shortest traces fail. Main is not declared recoverable
merely because its known failures matched.

- #622 covers the same-epoch unallocated Start intent. No epoch is silently rotated to hide it.
- #305's directly owned timed-out cancellation is measured against a disposable process group. It
  requires the exact recorded pane PID, process token, boot ID and PID namespace. Tokenless legacy
  launches are excluded. An empty inventory does not prove no historical effects. Human-confirmed
  record abandonment must preserve work and use guarded cleanup, as recorded on #623. A composed
  case where both coordinator and descendant hang is recovered by the same exact stop (#640).
- #640 and #723 permit an ancestor to cancel an exact started descendant even when its owner remains
  live or hangs. A bounded authenticated cancel timeout permits exact-identity force-stop. The
  worker-local stop proof lets its owner observe cancellation. Root never takes a live owner's
  scheduler lease or writes its group.
- #626 permits root cancellation only for an exact unallocated Pending descendant after owner proof.
  #1157 requires that proof to be a free owner flock, not a paused Goal. The probe holds the actual
  flock while testing refusal, then releases it on owner exit and checks successful cancellation.
  Allocated children, manifests and ambiguous launch states remain fenced.
- #628 owner shutdown consumes daemon cancellation evidence, settles the watch, preserves unread
  cursor and bytes, and cleans the runner before Goal exit completes. Dead-owner cleanup also
  requires exact session/process evidence and no other live attempt of that task.
- #618 remains an ambiguous-receipt control. #619 reconciles only an exact stale root proven absent
  from both the checkout and Git registration. Stop/reap and audited force-reap remain alternatives.
- #573 uses semantic waiting identity. Sequence-only wakes and artifact-path changes do not
  renotify, while changed semantic content does.

Reference mode remains a proposal for unallocated-launch cancellation and receipt inspection.
Stopping an unresponsive descendant (#640, #723) is implemented. Root may use exact-identity
force-stop after an authenticated cancel RPC times out, without waiting for the owner to exit. A
live owner keeps its scheduler and group authority. Exact direct-owner force-stop, stale-root
reconciliation, semantic waiting identity, pending-descendant cancellation and guarded orphan-watch
settlement are current-main behavior. Dead-owner cleanup requires exact proof and preserves unread
data.

Exhaustive reference slice 7 also caught a model omission. Its trace was
`init → create → startIntent → launch → prepare → commit → releaseGate → firstPrompt → commitGoal`
`→ borrow → commitBorrower → requestCancel → cancelResponse → requestPrepareReap`
`→ prepareReapRefused → hang`. The idle coordinator still owned a starting background borrower. A
cached refusal wrongly disabled a later prepare retry, so no timeout could authorize the proposed
exact stop. Real reap always sends a fresh authenticated status RPC before `prepare_reap`
(`subagent/tui-worker-tmux.ts`), even after a previous refusal. The model now preserves that retry;
it does not grant new stop authority or pretend that a hung actor replies. A Quint regression checks
refusal → hang → retry → timeout → exact stop. Root simulation/differential files are unchanged by
this correction.

Nine semantic plants must fail in reference mode. The receipt, batch, Start-intent and notification
plants are supplemented by release/report, force-stop, pending-cancel and orphan-watch plants. The
batch, notification and pending-cancel plants remain negative controls for exact root absence,
semantic-notice quiescence and the unallocated-child fence. They no longer classify fixed issues as
current-main recovery failures.

Required issue classes and plants are partitioned by `tiers.mjs`. Its tests require all thirteen
configurations and all nine plants with no gap. Every plant is in regular. Deep adds state coverage,
not plant coverage. Each tier rejects unexpected or stale issue classes independently.

| Issue/class or plant                            | Regular | Deep |
| ----------------------------------------------- | ------- | ---- |
| #622 unallocated-intent / start-intent          | yes     | no   |
| #618 receipt-resume / receipt                   | yes     | no   |
| batch stale-root guard                          | yes     | no   |
| notifications same-content guard                | yes     | no   |
| force-stop                                      | yes     | no   |
| #626 pending-cancel allocation/owner guard      | yes     | no   |
| #628 owner-exit settlement / orphan-watch plant | yes     | no   |
| retention-release, retention-report             | yes     | no   |

## Finite configurations and limits

| Slice | Coverage                                                                        |
| ----- | ------------------------------------------------------------------------------- |
| 0     | Same-epoch Start without an allocated attempt                                   |
| 1     | Retained ordinary worker with an ambiguous dispatch receipt                     |
| 2     | Cancel, prompt in a new attempt, reused checkout, later removal and absent root |
| 3     | Waiting worker, sequence-only wakes and semantic-content changes                |
| 4     | Dirty stopped work at the two-commit bound                                      |
| 5     | Worker-owned job at the three-line bound, watch, question and root-owned job    |
| 6     | Interrupted preparation, stale lock and restart at epoch three                  |
| 7     | Paused Goal coordinator and unallocated Pending/running descendants             |
| 8     | Final notice followed by arbitrary stuttering                                   |
| 9     | Completed checkout with newer unmerged and dirty work                           |
| 10    | Active Goal coordinator suppresses terminal notices                             |
| 11    | Root-owned job and watch, with no child worker                                  |
| 12    | Reachable terminal Goal, live idle coordinator and active watch seed            |

Slices 0–11 enable recovery at every guarded prefix boundary. Slice 12 uses a shared-guard-validated
start, job/watch, pause and clear seed. `seedValid` is a TLC invariant, and a dedicated Quint
witness walks that entire chain from `initialState`. All cleanup, hang, RPC and Goal-exit
interleavings FROM that seed are exhausted. Seed prefixes are expanded in reported counterexamples.

**Watch combined with paused, non-terminal Goal prefixes is not explored.** This is tracked in
[#630](https://github.com/taugoust/pi-agent-extensions/issues/630). No claim is made that ordinary
or nonterminal Goal resume cannot repair inherited session watches. No
fresh-worker/session-inheritance quotient is invented to hide this missing coverage.

All original task, tree, job, PR and attempt domains remain declared. Configurations select active
shapes. Slice 7's borrowed group is background, as in the #626 probe. Foreground shutdown
cancellation is not generalized to that group. Potential RPC and watch targets have exhaustive
coverage invariants. Retry covers two attempts, not arbitrary launches. One current and one
outstanding old daemon identity cover handoff and old-ID cleanup. Controllers reap old metadata
before another cancellation. Multiple pending requests to one worker and larger old-daemon
inventories are not explored. Natural watch polling is reachable but is not assumed to be a user
recovery edge.

Internal wakes remain enabled forever. Equality quotients replace private changing run/daemon
identities, not counter caps or disabled wakes. Separate wake and delivery bits keep both events
observable. Notification-lasso presentation collapses only consecutive non-delivering wakes and
actual state stuttering. Every delivery and all non-private model fields remain checked. Raw
counterexample JSON is retained. The complete graph and temporal property are unchanged. Multiple
Goals, deeper ancestry, arbitrary Cartesian combinations of these slices, filesystem failures,
polling timing and effect-executor ordering are not proved. Existing Quint simulation, differential
tests and the separate #622 work cover different layers.

## Bounded fail-closed runner

No step has a wall-clock limit, so builder load cannot decide the result. Each step is bounded by
the work it does instead. Every process of a step runs under a kernel CPU-time limit from
`tiers.mjs`. It gets SIGXCPU at its budget and SIGKILL one second later. Either way the step fails.
The checker process has its own soft CPU limit in Nix. A hang watchdog samples each step's process
group and descendants with `ps` every 10 seconds. A step whose processes together use less than 2
CPU seconds in 120 seconds is blocked and is killed as hung. A deadlocked four-thread JVM used 0.05
CPU seconds in 120 seconds. The watchdog does not judge a window in which the checker itself could
not sample on time. The report records wall and CPU time for every step.

Budgets are about four times the largest step measured on a shared 12-core x86_64-linux builder.
Four runs, two of them beside other builds of this repository, saw load averages of 11 to 73. Wall
time for the same step changed by up to 4.1 times. CPU time for the whole run changed by 2.4%.

| Step                 | Largest wall time | Largest CPU time | CPU budget per process |
| -------------------- | ----------------- | ---------------- | ---------------------- |
| Checker tests        | 18 s              | 61 s             | 240 s                  |
| Product conformance  | 16 s              | 7 s              | 60 s                   |
| Quint compile        | 45 s              | 32 s             | 150 s                  |
| Slice-12 watch pairs | 61 s              | 72 s             | 300 s                  |
| Other engine runs    | 22 s              | 32 s             | 120 s                  |
| Checker process      | 486 s in total    | 76 s             | 300 s soft limit       |

The paired engines, full states, five temporal branches, memory limits and default coverage are
unchanged. Two sequential pipelines overlap only the seven small plants in slices 0–4 with base
checks. The large plants in slices 7 and 12 remain serial afterward. A runtime guard limits active
engine pairs to two. Each pair has at most one native checker and one Java checker, with their
unchanged 1 GiB per-engine limits. Small-plant graphs cannot overlap another large-plant graph. Each
native pipeline has its own mutable JIT cache. Quint test processes inherit the checker-test budget.

Configuration 5 exceeded 30 seconds in both engines, including a full-state PrintT prototype. No
incomplete graph was accepted. Deep therefore runs its six main/reference graph/watch/RPC pairs with
a larger engine CPU budget. A single over-budget run fails, rather than silently raising its budget.
Native and Java pairs run independently in parallel. `--tier regular` is the CLI default.
`--tier deep` selects exactly configuration 5.

The watchdog kills the whole process group. Native uses a 1 GiB memory target with spilling
disabled. Java and Node each have a 1 GiB heap budget. These settings are not strict RSS caps.
Runtimes, native code and buffers add memory outside those heaps. Missing tools, malformed output,
absent success markers, a nonempty final queue, incomplete graphs, missing observations,
non-decreasing response rank, oracle disagreement, unexpected verdicts or stale expectations fail.
Evidence and failures are saved under `--out`. The Nix toolchain supplies offline modules. The
runner downloads nothing.
