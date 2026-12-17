# Background-job store reference model

Background jobs now use systemd only. The `store-tmux` adapter and its launch tests were removed.
References below to `TmuxBackend`, its source line numbers and `store-tmux` results document
historical findings from the removed backend. They are not instructions for running it.

This is a Quint model of how the background-job store should behave when several Pi processes and
job runners share it. The store is `<agent>/state/background-jobs-v1`, implemented by
`background-job/store.ts`, `background-job/manager.ts` and `background-job/runner.mjs`. The model
describes the target, not the code as it is. When the code and the model disagree, the model is the
reference, unless the disagreement shows that the model is wrong. Then fix the model first.

The model is small on purpose. Two Pi processes, two jobs and two sessions are enough for every race
between a pair of actors. Each process can crash and restart twice. Every multi-step operation is
split at its file operations, so a crash or another process can come between any two of them.

## Files

| File             | What it holds                                                        |
| ---------------- | -------------------------------------------------------------------- |
| `state.qnt`      | Types and the whole state in one record                              |
| `ops.qnt`        | Every move as a guard `canX` and an effect `doX`                     |
| `recovery.qnt`   | The recovery procedure, as a pure function                           |
| `jobstore.qnt`   | The state variable, the step actions, the safety rules and witnesses |
| `scenarios.qnt`  | Step-by-step stories, including one for each bug found               |
| `mutations.json` | Broken guards the checks must catch                                  |
| `check.mjs`      | Runs all model checks                                                |
| `diff/`          | The differential test: replays model traces against the real code    |

## State

### Locks

Directory locks with an owner file (`store.ts` `withOwnedLockAt`). The holder is a process
incarnation, its pid and start token. A restart is a new incarnation.

| Lock           | Taken by                           | Rank |
| -------------- | ---------------------------------- | ---- |
| `LkSession(s)` | start, auto-reap, worker reap      | 1    |
| `LkState`      | start (reservations and the limit) | 2    |
| `LkJob(j)`     | output, every reap                 | 3    |
| `LkRetention`  | around the removal itself          | 4    |

A lock is taken only when it is free or its holder is provably dead. It is taken in rank order. The
watch `lock-state` lock comes before Session, and the Pane lock between Session and Job. They are
not modelled because no modelled operation takes them, but the order with them is also acyclic.

### Jobs

| Field       | File                      | Values                                                                      |
| ----------- | ------------------------- | --------------------------------------------------------------------------- |
| `dir`       | `jobs/<id>/`              | none, live, tombstone (`<id>.removing-*`), gone                             |
| `result`    | `result.json`             | none, or completed, failed, cancelled, lost                                 |
| `launch`    | `launch.json`             | written by the starter after the pane exists                                |
| `cancel`    | `cancel-requested`        | a cancel was asked for                                                      |
| `notified`  | `notified`                | a reader saw the result                                                     |
| `retrieved` | `retrieved-at`            | output of the finished job was read. Each read restarts the auto-reap clock |
| `intent`    | `jobs/.<id>.removal.json` | none, pending, receipt (cleanup finished it), old                           |
| `grace`     | `metadata.createdAt`      | the 30 second start grace has passed                                        |
| `runner`    | the runner process        | none, gate, running, exited(code), done, dead                               |
| `pane`      | the tmux pane             | exists, alive or dead. A kill keeps the dead pane. A reap closes it         |

### Operations

One operation per process at a time. Its `stage` names the file operation it last finished.

| Operation | Stages (each ends right after one file operation)                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------------------- |
| start     | Session lock, State lock, create (limit check, then both locks given back), pane split, `launch.json`, `launch-ready` |
| read      | `metadata.json`, pane probe, publish and report                                                                       |
| output    | Job lock, read (marks notified and retrieved)                                                                         |
| cancel    | `cancel-requested`, signal and kill                                                                                   |
| reap      | (Session lock for auto-reap), Job lock, check, Retention lock, intent, rename, delete, drop intent                    |
| cleanup   | `initialize()`: finish removals whose directory is gone, delete old receipts                                          |

The environment can crash or restart a process, kill a runner, end a command with an exit code, let
a runner publish, let the start grace pass, and age a removal receipt past 24 hours.

## The derived questions

| Question                       | Answer in the model (`ops.qnt`)                                     |
| ------------------------------ | ------------------------------------------------------------------- |
| Can this lock be taken?        | `canAcquire`: free or held by a dead incarnation, and in rank order |
| Is the job visible?            | `visible`: its directory exists, or its removal intent serves it    |
| What does a read report?       | `liveView` for a live job, `intentView` for a removed one           |
| What does a reconcile publish? | `reconcile`: lost for a dead pane, or a dead starter after grace    |
| What does the runner publish?  | `runnerStatus`: cancelled only if the request came before the exit  |
| What does cleanup finish?      | `cleanupJob`: only removals whose directory is already renamed      |

## What is checked

`node spec/job-store/check.mjs` (inside `nix develop .#quint`) runs everything below.
`nix run .#spec -- job-store` runs it and the differential test.

**Safety.** These hold in every state that random runs reach.

| Rule                 | Meaning                                                                |
| -------------------- | ---------------------------------------------------------------------- |
| `resultNeverChanges` | The first published result is the result, forever                      |
| `cancelledWasAsked`  | Only a cancel request makes a job cancelled                            |
| `naturalExitKept`    | A command that exited before the cancel request keeps its own result   |
| `marksFollowResult`  | Notified and retrieved only follow a result                            |
| `limitHolds`         | At most `LIMIT` unfinished jobs at once                                |
| `noOrphanRunner`     | A runner never outlives its job's directory                            |
| `noOrphanPane`       | A pane never outlives its job's directory                              |
| `readsHonest`        | A read reports a job unfinished only if it had no result when it began |
| `readsDurable`       | A read that reports a result reports the published one                 |
| `removalAuthorized`  | A directory is renamed or deleted only after a reaper checked the job  |
| `noLiveDelete`       | A live directory is never deleted in place                             |
| `tombHasIntent`      | A tombstone always has its intent, so the next process can finish it   |
| `intentDecided`      | An intent exists only for a removal that was decided                   |
| `locksOwned`         | No lock is taken over from a live holder                               |
| `noLeakedLocks`      | A live process holds a lock only inside an operation                   |
| `lockOrder`          | Locks are taken in rank order                                          |

**Recovery.** `recoverable` crashes every process, starts fresh ones, lets runners finish, cancels
what still runs, lets time pass, runs cleanup and reconciling reads, and reaps every removal that a
crash left with its directory in place. It must end clean: no live runner, no tombstone, no pending
intent, every job finished or gone, and every lock left behind held by a dead incarnation. This is
"a crash during removal is finished or rolled back by the next process" and "a dead holder's lock
can always be recovered".

**Witnesses.** Each `w_` invariant must be violated by some random run. That proves the state is
reachable: a stolen lock, a receipt, a lost, cancelled or completed job, a removed job, a refused
start, a retrieved job, a removal stranded by a crash, a reader in the torn-read window and an
auto-reap, an auto-reap that gave up because the output was read meanwhile, a read that reports
"starting" after the grace because the starter is alive, a start that found a cancel request after
launch.json, and a lock steal while a command runs. A reap that only finishes a verified intent is
reached by `crashBeforeRenameTest`.

**Scenarios.** `quint test scenarios.qnt` walks 22 stories move by move. A refused guard fails the
run.

**Mutations.** Each entry in `mutations.json` breaks one guard in a copy of the model. The named
invariant or scenario must then fail.

## Differential test

`node spec/job-store/diff/run.mjs` generates traces with `quint run --mbt` and replays them against
the real code. Nothing is mocked in the store, the manager or the runner.

- Each model process is a real Node process (`diff/actor.mjs`) that imports `store.ts` and
  `manager.ts` and runs `BackgroundJobManager` on one shared state directory. A crash is SIGKILL, a
  restart is a new process, so lock ownership and dead-holder recovery are the real ones.
- The actor wraps `rename`, `rm` and `open` of `node:fs/promises`. An operation runs until the file
  operation that ends its model stage, for example "the Job lock directory was published" or "the
  job was renamed to its tombstone", and stops there. Another process can then move.
- Each job runs the real `runner.mjs`. Its command blocks on a FIFO, so the test decides when it
  exits and with which code. A preload (`diff/runner-hook.mjs`) can hold the runner after its
  command exited, right before it writes its result.
- tmux is replaced by a pane registry in `store` and `store-calm`: launch spawns the runner and
  records a pane, reap removes it, a pane stays after its runner exits, like `remain-on-exit`, and
  kill keeps the dead pane, like `TmuxBackend.kill`. A launch whose runner exits during startup
  removes its pane and fails. The real backend may also win that race. The fake always fails.
- `store-tmux` runs the real `TmuxBackend` instead, on a private tmux server. Each job splits the
  server's one pane, the way a Pi inside tmux splits its window. The pane command is a wrapper that
  records the runner pid and preloads the hook. Panes are read with `tmux list-panes`.
- The code allows 32 unfinished jobs per cwd. 31 filler jobs that stay "starting" make the real
  limit match the model's `LIMIT = 1`.
- Time is moved by rewriting `createdAt` and a receipt's `cleanedAt`, and auto-reap is called with a
  retention of 0.

After every move the test compares the job directory, tombstone, result, launch, cancel marker,
notified and retrieved markers, removal intent and the result it holds, runner liveness, pane, every
lock holder, and what each finished read and cancel returned. The model never moves into a refused
lock, so after every move an idle process also checks each lock a live process holds for a dead
holder, as every lock waiter does. The lock must stay where it is.

A mismatch has the rule `<field>@<move>`. A known bug gets its own field name when the real and the
model state show its signature (`view-torn`, `gate-race`), so a new bug in the same field still
shows up. Every rule must be listed in `diff/expected.json`. A mismatch of a listed rule does not
end the trace. The fields it broke are masked for that job, the result together with what reads
report about it, and everything else is still compared. Any other mismatch ends the trace. The
report says per rule how many traces hit it and how many steps were replayed after it. One thing the
test can't reproduce: time passes by rewriting `createdAt`, so a reader that already read
`metadata.json` can't see the grace pass. When that reader's next move differs, its trace ends
without a mismatch, and the report counts it as cut short.

Adapters: `store` (random traces with crashes and the scenario traces), `store-calm` (random traces
without crashes, so they get deeper) and `store-tmux` (calm traces and the scenario traces on real
tmux). Each also replays one trace per witness from its list: Quint runs until the witness is
violated and writes that trace, so it ends in the rare state. `store` and `store-calm` run in the
nix sandbox. `store-tmux` needs tmux and is skipped there.

`--long` replays 10 times the random traces, each half as long again, and five traces per witness,
from a random seed it prints first. `--seed` replays one. A known rule that a random seed misses is
only a warning then. Rules marked `optional` are races the test can't steer, so they are never
stale.

`diff/planted.json` lists 19 realistic bugs. `node spec/lib/sensitivity.mjs job-store` plants each
in a copy and counts it caught when the differential test reports a new rule.

Not covered: pane adoption, pid observation, worker reap (`reapSession`), watches and the private
tmux runtime of infrastructure jobs. Adoption and watches need moves the model does not have, and
worker reap is a multi-job operation.

## Results

`check.mjs` with seed `0x5eed`, 2000 samples of 40 steps: 38 of 38 checks pass. That is 5
typechecks, 22 scenarios, safety, recovery (500 samples), 15 witnesses and 15 mutations, each
caught. Apalache is off by default (`--apalache 0`). A depth-3 check did not finish within ten
minutes on this model.

The default differential run replays 24 random traces with crashes, 6 witness traces and the 22
scenario traces (`store`, all 28 moves covered), 24 calm traces and 8 witness traces (`store-calm`,
all 24 of its moves), and 12 calm traces, 3 witness traces and the scenario traces on real tmux
(`store-tmux`, all 28 moves). Every mismatch is one of the bugs below or a design difference, and
listed in `diff/expected.json`:

| Rule                   | Adapters   | Example                                                  |
| ---------------------- | ---------- | -------------------------------------------------------- |
| `view-torn@readProbe`  | all        | `tornReadTest`: real read returns "starting", model gone |
| `gate-race@startSpawn` | store-tmux | design: the launch won the race, see below               |

The last one is a race the test can't steer. It and the known bugs that the default seed doesn't
reach in some adapter are `optional`. `--long` (seed printed, 240 random traces per calm or crash
adapter, 120 on tmux, and five traces per witness) is the place to look for them.

Planted bugs (`node spec/lib/sensitivity.mjs job-store`): 19 of 19 caught. Before this deeper
testing 15 of the same 19 were caught. `live-lock-stolen` needed the lock probe, `runner-or-for-and`
was hidden by the #395 rule in the same field, `auto-reap-ignores-new-read` needed the
`w_clockRestarted` witness, and `pane-kept-only-on-failure` needs real tmux.

`--long` with seed `0x16a6d8d9` found no new bug. It showed the known bugs in more adapters, now
listed as `optional`, and the clock limit above, which now cuts its traces short.

## Bugs found

Each was confirmed in the code and, except the last, by the differential test.

| Rule                       | Bug                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `view-torn`                | Torn read. `get` returns the half-read record ("starting") of a job reaped meanwhile |
| `pane-unlaunched`          | A pane without `launch.json` is never closed. Fixed (#394)                           |
| `result-cancel-after-exit` | B6. A cancel request after the command exited relabels its result. Fixed (#395)      |
| `pane-failed-launch`       | A launch that fails after its runner died keeps the dead pane. Fixed (#404)          |
| (by reading)               | A pane-adoption read reports its own guess when another publisher won the race       |

**Torn read.** `manager.get` (manager.ts:1008-1031) runs `inspect` and then rechecks
`metadata.json`. If the job is gone but its removal intent still holds a result, it returns the
record that `inspect` built. That record is half read. Interleaving: process A reads `metadata.json`
of a finished job. Process B reaps it up to the rename. A reads `result.json` and `launch.json`,
both missing, so `inspect` takes the not-launched branch and reports "starting" because the owner is
alive (manager.ts:1146-1157). `get` finds the intent and returns "starting" without a result. The
model requires the read to report the job gone, or the intent's record. The same half-read record
makes a worker reap fail with "active/starting" (manager.ts:1871-1891).

**Pane leak.** `reapLocked` closes the pane only through `launch.json` (manager.ts:2069). A pane
that exists without it is never closed. It stays dead in the user's window because of
`remain-on-exit` (tmux.ts:529). Two interleavings. The starter dies between `backend.launch` and
`writeLaunch` (manager.ts:533-543): the runner fails at its gate and the job gets a result, but no
reap closes its pane. Or another process cancels the job, which publishes cancelled at once because
there is no launch yet (manager.ts:1748-1752), and reaps it before the starter writes `launch.json`.
Then `writeLaunch` fails and start's error path (manager.ts:577-593) does not kill the pane it
launched either. The model requires every reap to close the job's pane, known from the launch intent
the backend writes before the split. Fixed (#394). A reap without `launch.json` closes the dead pane
tagged with the job's id on the server named in the launch intent. A reap whose job got its
`launch.json` after the check checks it again. Start closes the pane of a job reaped during launch.

**B6.** The runner reports cancelled whenever `cancel-requested` exists when it handles `close`
(runner.mjs:420-433). Interleaving: the command exits 0. Before the runner's close handler reads the
marker, `cancel` writes it (manager.ts:1743). The result is cancelled with exit code 0. The model
requires the runner to publish the natural exit when the request came after it. Fixed (#395). The
runner notes the request when it learns the command exited, before its output finishes draining.

**Failed launch keeps its pane.** When `finishLaunch` fails, `cleanupFailedLaunch` closes the new
pane only if `#{pane_pid}` still equals the runner's pid (tmux.ts:472-484). tmux leaves `pane_pid`
empty for a dead pane, and `remain-on-exit` is already on at that point (tmux.ts:529), so the guard
never matches once the runner has exited. Interleaving: process B cancels a job whose start has
created it but not launched it yet. Cancel publishes cancelled at once (manager.ts:1748-1752). The
starter's launch splits the pane, the runner sees the request at its gate and exits, and the
identity check fails (tmux.ts:578-592). The dead pane stays, without `launch.json`, so no reap
closes it either. Seen by `store-tmux` and confirmed with `if-shell` on a dead pane of tmux 3.8.
#394 covers panes without `launch.json` at reap, but not this cause. Fixed (#404). A dead pane
matches by its job id, token and window.

**Pane-adoption result.** `inspect` publishes a result for an adopted pane and then returns the
result it computed, not the published one (manager.ts:1115-1129). Interleaving: process A cancels an
adopted pane and publishes cancelled (manager.ts:1716-1729). Process B started a reconciling read
before that, found no result, and probed the pane, which is now dead with exit status 143. B's
publish of failed loses, but B returns failed, and its poll delivers a "failed" completion. The
native path rereads the result after publishing (manager.ts:1172-1174). The model requires the same
everywhere (`readsDurable`, `readerReportsDurableTest`).

Checked and not a bug:

- The launch race at the gate (`gate-race`). When the job already has a result or a cancel request,
  the runner gives up right after it reports ready. `finishLaunch` may still see it alive and
  succeed. The starter then writes `launch.json`, finds the result, kills the runner and keeps the
  dead pane (manager.ts:543-557), which a reap closes through `launch.json`. The model takes the
  failed launch.
- Kill keeps the pane. `TmuxBackend.kill` deliberately leaves the dead pane for inspection
  (tmux.ts:816). The model and the pane registry used to close it. Both now keep it until a reap.

- Lock order. Watch `lock-state` before Session before State, Session before Pane before Job, Job
  before Retention. No path takes a lower lock while it holds a higher one.
- B10, pane transfer between sessions of one process (manager.ts:792-797). After `/new` the old
  session is no longer hosted, the same as a dead owner, which transfer already allows. The prior
  owners' Session locks exclude a concurrent worker reap.
- A start whose job was reaped during launch cannot orphan its runner. The runner sees the result or
  the cancel request at its gate and exits (runner.mjs:69-96).
- Cleanup racing a live removal. It leaves a removal alone while the directory exists, and both
  delete the tombstone harmlessly. A receipt it writes after the reaper dropped the intent only
  serves the result for a day.

## Limits

- Random simulation is not a proof. It checks what it reaches.
- The model has no time. Grace, lock timeouts and receipt expiry are moves.
- One operation per process. Several concurrent operations in one Pi are not modelled, and the
  in-process reader gate (`withReader`) is not needed by anything modelled.
- Cleanup is one atomic move. The window between its intent read and its receipt write is not split.
- The differential test drives the manager directly, not the `background_job` tool. Only
  `store-tmux` uses real tmux.
- Lock contention is tested by a probe for a dead holder, not by a second operation that waits. A
  waiter's timeout is not tested.
