# Exhaustive finite lifecycle recovery

```sh
nix develop .#quint --command node spec/lifecycle/tlc/check.mjs --out /tmp/lifecycle-tlc
nix-farm --flake .#checks.x86_64-linux.spec-lifecycle-recoverability --no-nom
nix develop .#quint --command node --experimental-transform-types \
  --test spec/lifecycle/tlc/*.test.mjs
```

The dedicated `spec-lifecycle-recoverability` flake check runs the first command on supported tlx
platforms. The original Quint checker stays independent. Simulation, scenarios, differential
adapters and their 22 product plants remain available. The differential baseline is 21 caught and
`completion-redelivered` missed.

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
and watch-obligation transfer: prepare-to-exit and Goal exit with a pending stop must strictly
decrease too. Known-daemon cancellation, supervisor replacement and stop confirmation have ranks
three, two, one and zero. Independent per-role weak fairness checks justify finite response
normalization. There is no fairness assumption on user actions or new hangs.

The abstraction assumes stable responsiveness during the recovery suffix. Worker and watch-daemon
hangs remain possible everywhere in full reachability, including pending RPC states. Responsive
cancel leaves the process alive and Idle. Prepare may deterministically refuse, allowing cleanup and
retry. Only handling an issued exit makes the process gone. Observe-death cannot kill a live
process. Startup cancellation and proposed force-stop explicitly abort pending requests rather than
inventing replies from dead processes. A live hung coordinator cannot be atomically paused.

Root caller authority differs from worker tool authority. Root must stop a Goal before controlling
its started descendants. A manifestless Pending descendant cannot borrow its owner's cancelPending
operation. Human dashboard jobs controls use the directly owned worker's authenticated jobs RPC.
They do not run as root-service calls against foreign jobs or require an LLM turn.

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
input changes fail the run. There is no generated-code cache.

`tlx` is an independent native checker, not Java TLC. Both run the exact generated module and
configuration. Native runs use `-tlc -workers 1`. Complete state counts, full-state node and edge
hash multisets, strategy verdicts and temporal verdicts must agree. The graph VIEW contains every
state variable and cannot merge states. Insignificant value-printer whitespace is normalized.

`product-conformance.mjs` measures actual code paths before accepting main expectations. Exact keys
and values of 44 booleans are checked in `product-facts.json`, including the false content-only
notification fact. Thirteen pending-descendant outcomes and seventeen watch outcomes are checked
separately without matching error prose. Probes use real reducers, public manager paths, actual
notification eligibility and Unix RPC. Scripted worker liveness, tmux effects and allocation seams
are documented in that file. No Pi or worker process is launched. These are not end-to-end proofs of
OS process management.

## Main and reference

Known main failures have exact structural classes, causes, issues and expanded shortest traces. New
classes, stale expectations and changed shortest traces fail. Main is not declared recoverable
merely because its known failures matched.

- #622 covers the same-epoch unallocated Start intent. No epoch is silently rotated to hide it.
- #305 covers an already-started unresponsive worker. Main already has exact PID/token startup
  cancellation for a directly owned unconfirmed launch. That real escape remains available.
- #626 covers manifestless pending-descendant root controls, including after owner exit.
- #628 covers a terminal Goal's orphan Running watch after actual Goal exit and dead reap.
- #618 and #619 are normal-control obligations, not falsely classified as global traps. Stop/reap
  and audited batch force-reap remain alternatives.
- #573 is an independent same-content notification lasso. Active Goal coordinators suppress these
  notices, so the repeating-notice slice uses an ordinary waiting worker.

Reference mode is explicitly a proposal. It adds fenced unallocated-launch cancellation, receipt
inspection, absent-root reconciliation, semantic notice dedupe, exact timed-out worker force-stop,
pending-descendant cancellation and exact-owned orphan-watch release. Orphan cleanup requires the
owner proven dead and no other live attempt of that task. It preserves unread data and reports
release. None of these candidates changes product code.

Nine semantic plants must fail in reference mode. The requested receipt, batch, Start-intent and
notification plants are supplemented by release/report, force-stop, pending-cancel and orphan-watch
plants. They alter guards or effects rather than searching output prose for bug names.

## Finite configurations and limits

| Slice | Coverage                                                                     |
| ----- | ---------------------------------------------------------------------------- |
| 0     | Same-epoch Start without an allocated attempt                                |
| 1     | Retained ordinary worker with an ambiguous dispatch receipt                  |
| 2     | Two attempts, reused checkout, later removal and old batch root              |
| 3     | Ordinary waiting worker with arbitrarily many same-content internal wakes    |
| 4     | Dirty stopped work at the two-commit bound                                   |
| 5     | Worker-owned job at the three-line bound, watch, question and root-owned job |
| 6     | Interrupted preparation, stale lock and restart at epoch three               |
| 7     | Goal coordinator and borrower, pending and running descendants               |
| 8     | Final notice followed by arbitrary stuttering                                |
| 9     | Completed checkout with newer unmerged and dirty work                        |
| 10    | Active Goal coordinator suppresses terminal notices                          |
| 11    | Root-owned job and watch, with no child worker                               |
| 12    | Reachable terminal Goal, live idle coordinator and active watch seed         |

Slices 0–11 enable recovery at every guarded prefix boundary. Slice 12 uses a shared-guard-validated
start, job/watch, pause and clear seed. `seedValid` is a TLC invariant, and a dedicated Quint
witness walks that entire chain from `initialState`. All cleanup, hang, RPC and Goal-exit
interleavings FROM that seed are exhausted. Seed prefixes are expanded in reported counterexamples.

**Watch combined with paused, non-terminal Goal prefixes is not explored.** This is tracked in
[#630](https://github.com/taugoust/pi-agent-extensions/issues/630). No claim is made that ordinary
or nonterminal Goal resume cannot repair inherited session watches. No
fresh-worker/session-inheritance quotient is invented to hide this missing coverage.

All original task, tree, job, PR and attempt domains remain declared. Configurations select active
shapes. Potential RPC and watch targets have exhaustive coverage invariants. Retry covers two
attempts, not arbitrary launches. One current and one outstanding old daemon identity cover handoff
and old-ID cleanup. Controllers reap old metadata before another cancellation. Multiple pending
requests to one worker and larger old-daemon inventories are not explored. Natural watch polling is
reachable but is not assumed to be a user recovery edge.

Internal wakes remain enabled forever. Equality quotients replace private changing run/daemon
identities, not counter caps or disabled wakes. Separate wake and delivery bits keep both events
observable. Multiple Goals, deeper ancestry, arbitrary Cartesian combinations of these slices,
filesystem failures, polling timing and effect-executor ordering are not proved. Existing Quint
simulation, differential tests and the separate #622 work cover different layers.

## Bounded fail-closed runner

The total deadline is 360 seconds. Compilation has 120 seconds. Each native or Java check has 30
seconds. The aggregate unit-test process has 60 seconds because it includes several Quint processes
and product probes. Individual Quint test processes retain 30-second budgets. Nix wraps the runner
with 390 seconds and a final 10-second kill margin; the aggregate-test allowance does not extend the
overall six-minute checker deadline. Native and Java pairs run independently in parallel.

Timeout kills the process group. Native graph memory is limited to 256 MiB with spilling disabled.
Java has a 512 MiB heap. Missing tools, malformed output, absent success markers, a nonempty final
queue, incomplete graphs, missing observations, non-decreasing response rank, oracle disagreement,
unexpected verdicts or stale expectations fail. Evidence and failures are saved under `--out`. The
Nix toolchain supplies offline modules. The runner downloads nothing.
