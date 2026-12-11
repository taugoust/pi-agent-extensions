# Worker launch reference model

This is a Quint model of how a subagent worker launch should commit, so that a crash at any point
leaves something the harness can decide. It covers the launch in `subagent/tui-worker-tmux.ts`
(`launch` and `commitLaunch`), the parts of `subagent/tui-native.ts` around it (the scheduling loop,
`startPrompt`, `failLaunch`, `observe`, the receipt decisions in `launch-record.ts`,
`relaunchUnstarted`, `launchSuccessor`), `subagent/task-name-store.ts`, and the same pipeline in
`subagent/headless-foreground.ts` `launchWorker`. It describes the target, not the code. When they
disagree, the model is the reference, unless the disagreement shows the model is wrong.

The model is small. One task, three attempts of it, one parent that crashes and restarts up to four
epochs. Time, tmux details and the worker's turn after its first prompt are left out. The lifecycle
model (`spec/lifecycle`) takes over once an attempt has started.

## Files

| File             | What it holds                                                     |
| ---------------- | ----------------------------------------------------------------- |
| `state.qnt`      | Types and the whole state in one record                           |
| `launch.qnt`     | Every move as a guard `canX` and an effect `doX`                  |
| `recovery.qnt`   | The recovery procedure, as a pure function, and what clean means  |
| `machine.qnt`    | The state variable, the step, the safety rules and the witnesses  |
| `scenarios.qnt`  | Step-by-step stories, including one for each bug found            |
| `mutations.json` | Broken guards the checks must catch                               |
| `check.mjs`      | Runs all model checks                                             |
| `diff/`          | Differential tests that replay model traces against the real code |

## State

Each attempt has three parts. The manager's durable record, the files in its worker directory, and
the process in its pane with the worker's durable receipts.

| Record    | Meaning                                                              |
| --------- | -------------------------------------------------------------------- |
| Launching | The launcher committed to the attempt. Its files may be half written |
| Started   | The worker took its first prompt. The manager tracks it from now on  |
| Failed    | The launch ended. `started` or `noEffect` says what it left behind   |

| File / flag          | Written by | Meaning                                                   |
| -------------------- | ---------- | --------------------------------------------------------- |
| `launch.lock`        | launcher   | O_EXCL. A worker directory is launched once, never again  |
| `session.jsonl`      | launcher   | Empty, or a copy of the session the attempt resumes       |
| `launch-intent.json` | launcher   | What the gate shell will run                              |
| `launch-pane.json`   | launcher   | The pane exists and runs the gate shell                   |
| `manifest.json`      | launcher   | How to reach the worker                                   |
| task name record     | launcher   | The canonical name names this attempt                     |
| `launch-ready`       | launcher   | The commit point. The gate execs Pi                       |
| `launch-abort`       | launcher   | The launch failed before the commit point. The gate exits |
| `queued`             | worker     | Receipt for `initial:<childId>`. The prompt is queued     |
| `dispatched`         | worker     | The prompt reached the session and a turn started         |

| Pane   | Meaning                                 |
| ------ | --------------------------------------- |
| None   | No pane yet                             |
| Gate   | The gate shell waits for `launch-ready` |
| Worker | The gate exec'd Pi                      |
| Dead   | The process ended                       |

An attempt's first prompt is the task text, or for a resume "continue the retained session". Its
source is the attempt whose session it copies, or none.

## Moves

| Move                      | Guard                                                     | Effect                                                       |
| ------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| begin                     | no attempt may run, the latest is decided                 | a new Launching attempt. Its session and prompt, below       |
| lock .. claim             | the launcher of this epoch, in order, not failing         | writes the next file                                         |
| release                   | manifest written, name claimed                            | writes `launch-ready`                                        |
| prompt                    | worker booted, record Launching. Any epoch                | queues `initial:<childId>`. A resend is the same receipt     |
| confirm                   | the worker's receipt says dispatched. Any epoch           | Started                                                      |
| fail                      | Launching. A later epoch only while the worker still runs | failing. Before the commit point also `launch-abort`         |
| stopFailed                | failing, and the pane's process is known or already gone  | process gone. Failed, started if dispatched, else noEffect   |
| adopt                     | launcher's epoch gone, nothing dispatched, process gone   | Failed, noEffect. Whether a manifest exists doesn't matter   |
| parentCrash               | parent up                                                 | gates of unreleased launches exit. Unsaved failures are lost |
| gateExec                  | `launch-ready` exists                                     | Pi runs                                                      |
| gateTimeout               | gate waiting after the manifest                           | the gate exits                                               |
| boot, dispatch, workerDie | the worker runs                                           | ready, takes its queued prompt, dies                         |

What a new attempt gets:

| Latest attempt | Session of the new attempt        | First prompt            |
| -------------- | --------------------------------- | ----------------------- |
| none           | empty                             | the task                |
| started        | a copy of the latest's session    | continue                |
| noEffect       | the latest's own source           | the latest's own prompt |
| neither        | refused. Nobody knows what it did |                         |

## Derived questions

- **Did the launch do anything?** Only a dispatched first prompt counts. The answer comes from the
  worker's durable receipt, never from which launch files exist.
- **Is it tracked?** It is Started, or Launching with a parent that will finish or fail it.
- **Can it be resumed, and how?** See the table above. A noEffect attempt is replaced as if it never
  existed.
- **When is `started` true?** When the first prompt was dispatched, not merely queued. A restarted
  parent reads the receipt from disk, so it can record it after the worker died.

## Launch commit reducer, stage 1

`subagent/launch-commit-machine.ts` authorizes each launch I/O stage before it runs and accepts
completion only for the pending stage. Failed stages fence further launch I/O. Both launchers use
`LaunchCommitProtocol` to interpret these decisions. Both transports save the existing intent record
before requesting process creation. Headless recovery distinguishes an intent with no
`rpc.stderr.log` reservation from a reservation whose launcher identity was not saved. The latter
stays ambiguous and cannot be replayed as no effect.

`subagent/task-name-machine.ts` decides canonical claim and rename authority, revisions, identity
replacement and alias allocation. The store retains its root lock and private atomic writes. The
differential drivers still call the real store and real tmux launcher.

This is not a thin shell yet. The remaining manager policy includes the following.

- Native recovery and successor selection in `subagent/tui-native.ts`. Functions `launchSuccessor`,
  `relaunchUnstarted`, `failLaunch` and `observe`.
- Native ready and prompt orchestration in `subagent/tui-native.ts`. Functions `startPrompt`,
  `sendPromptsAfterStartOnce` and the launch scheduling path. Ready polling and startup timeout
  policy lives in `TuiWorkerTmux.waitReady` in `subagent/tui-worker-tmux.ts`.
- Headless recovery in `subagent/headless-foreground.ts`. Functions `launchWorker`, `failLaunch`,
  `observe`, `fenceUnspawnedLaunch` and `stopUnreleasedLauncher`.
- Headless ready and prompt orchestration in `subagent/headless-foreground.ts`. Functions
  `waitReady` and `startPrompt`, plus their decisions in `launchWorker`.

The native manager launch regions around `launchSuccessor` and `relaunchUnstarted` (original lines
3209 to 3280), and startup through `failLaunch` (original lines 3303 to 3763), were left unchanged
to avoid the concurrent native owner lease extraction. Stage 2 can move recovery, ready and prompt
policy into `step` after the native lease PR merges. The existing launch record reducer still owns
durable confirm, fail, stop and adopt decisions.

## Launch record implementation

`subagent/launch-record.ts` defines the record and pure confirm, fail, stop and adopt transitions.
Both managers save the record alongside the old `started` field. The initial prompt returns at queue
time without setting `started`. Observe confirms from the saved dispatch receipt, even after the
worker ended. Old started attempts stay started. Old stopped attempts without a start stay undecided
during migration. Read-only confirmation changes only its in-memory view. A leased observer may save
that view. Only the owner reports activity.

Chain steps save their resolved task before dispatch, so a no-effect retry keeps the original
predecessor report even if the report later changes. The raw task specification stays unchanged.
Resumes carry the resolved text separately and keep the existing launch limits.

Pending parent instructions stay in `heldPrompts` and are part of the initial task. Instructions
that arrive during launch stay in `promptsAfterStart`. After confirmation they are queued in order
with stable request IDs. A no-effect retry embeds them in its new initial task. A successful cancel
of a started worker discards unsent startup instructions and reports their count.

`failing` is not saved. A failed record requires proof that the process has stopped and a fresh
receipt read after that stop. If stopping fails, the attempt stays launching and does not send its
prompt again.

Both managers enforce the saved deadline even if reading the receipt fails. A later parent never
stops a launch while its original parent still runs. If stopping is proven but the receipt is
unreadable, the result is failed and undecided. Resume refuses and reap can proceed. If stopping
itself is uncertain, it stays launching.

Both managers select a resume source from the launch record. A no-effect failure keeps its own
source and task. An undecided effect refuses resume. Accepted receipts can also recover old running
records whose `started` field was lost. Old started records are never downgraded.

New `launch-pane.json` files also hold the gate PID and its process start token. The same stop
helper handles an unreleased gate and a worker with a manifest. Old pane files without a process
identity do not prove that the process stopped. A live launch can separately report that it failed
before it asked tmux to create any process.

The intent is an atomic write-ahead fence before all pane requests. Headless reserves
`rpc.stderr.log` with O_EXCL immediately before spawn. If that reservation is absent, recovery can
prove spawn was not requested. If it exists but launcher PID/token were not persisted, recovery
stays undecided. A saved process identity follows normal process recovery. Creation tags the new
pane in the same tmux command list. Recovery without a saved PID fences the gate, then asks the
recorded server for the tag. A missing tag on that server proves no process was created. A changed
or unavailable server stays undecided. A readable attempt directory without an intent also proves no
pane request was made. New attempt directories exist before the group is saved. Adopt writes the
abort marker when an intent exists, including the create/save gap.

The offline reader uses `TuiWorkerStore.readState(false)`. State publication writes and fsyncs a
private temporary file, renames it atomically, then fsyncs the directory. Readers see a complete old
or new snapshot. The protocol request ID is `initial:<childId>`, but the server stores it under
`model:initial:<childId>`. There is no receipt eviction. The server refuses new mutations when its
4096 receipts are full. Missing evidence is distinct from corrupt or ambiguous evidence, which
refuses a decision.

## What is checked

`node spec/launch/check.mjs` (inside `nix develop .#quint`) runs everything below. It is also the
flake check `spec-launch`.

**Safety.** These hold in every state that random runs reach.

| Rule                    | Meaning                                                      |
| ----------------------- | ------------------------------------------------------------ |
| `noOrphanProcess`       | No process outlives a failed launch                          |
| `execNeedsCommit`       | Pi runs only after the commit point                          |
| `readyNeedsCommit`      | The commit point comes after the manifest and the name claim |
| `commitOrder`           | The launcher writes its files in order                       |
| `deliveredOnce`         | The first prompt is dispatched at most once in an attempt    |
| `taskOnce`              | The task text reaches at most one attempt                    |
| `continueHasTask`       | A continue prompt only reaches a session that holds the task |
| `startedMeansDelivered` | Started means the prompt reached a turn                      |
| `noEffectMeansNothing`  | A no-effect attempt never ran a turn and runs nothing        |
| `failedIsDecided`       | A failed launch either took the task or provably did nothing |
| `oneLive`               | A task never has two attempts that may run                   |
| `liveIsLatest`          | Only the latest attempt may run                              |

**Recovery.** `recoverable` runs the recovery procedure from every reached state. It must end with
every attempt decided, no gate waiting, and the task able to go on: a started worker runs it, or
`begin` is allowed.

**Witnesses.** Each `w_` invariant must be violated by some run, which proves the state is
reachable: a started attempt, a no-effect attempt with a manifest or past the commit point, a
continue prompt that reached a turn, a relaunch with the task, an adopted launch, a start confirmed
by a later epoch, a failed but started attempt, a gate timeout, a queued prompt lost with its
worker. Three more name states the differential test needs for its probes: a restart right after a
launcher took the lock, a restarted parent that finds a worker running but not ready, and a launch
that fails after its commit point because its process died before the prompt.

**Scenarios.** `quint test scenarios.qnt` walks the launch stories move by move. A refused guard
fails the run.

**Mutations.** Each entry in `mutations.json` breaks one guard. The named invariant or scenario must
then fail.

Random runs pick the latest attempt most of the time and let the moves that end a launch early
happen in one step out of four. That changes nothing about which states are reachable. It lets the
runs get past the commit point often enough.

## Differential test

`node spec/launch/diff/run.mjs` replays model traces against the real code and compares after every
step. The traces come from three sources: random runs, one trace per scenario, and for each witness
a trace that ends in the rare state the witness names (`quint run --invariant w_...`). Every
mismatch rule must be listed in `diff/expected.json` with its explanation.

There are no expected mismatches. Any difference stops its trace and fails the run. The report names
the field and the action, so one kind of bug cannot explain a different kind of mismatch.

The model has no clock. Its fail move expires the saved deadline, then the real observer starts
`failLaunch`. The driver pauses before stopping, so fail and stopFailed are checked separately. A
failure after dispatch uses the failure helper directly because observe would confirm instead.

`--long` replays ten times the random traces, twice as long, and ten traces per witness, under a
fresh random seed that is printed first. Replay a failure with `--seed`. Under `--long` or any seed
but the default, a known rule that no trace hit is only a warning.

| Adapter | Real code it drives                                                                                                                                                                                                                                    | Sandbox |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `files` | `TaskNameStore.claim` and the name record, `TuiWorkerStore.writeManifest`, the launch record transitions, `relaunchUnstarted` and the resume path's choice of session, on the files the model says exist                                               | yes     |
| `tui`   | the real `TuiWorkerTmux.launch` on a private tmux server, the real gate shell waiting on a real parent process, `waitReady`, `startPrompt`, `failLaunch`, `observe`, `workerGone`, `stopFailedStartup`, `relaunchUnstarted` and the decision functions | no      |

The `tui` adapter runs each parent epoch as its own process (`diff/launcher.mjs`). It stops the real
launch after each write by hooking `fs` and blocking, so a crash is a real SIGKILL at that point,
and a failure is a real exception there. The test fake (`diff/fake-worker.mjs`) is what the real
gate execs through a launcher in the Nix store. It answers the real control socket protocol and
keeps one receipt per request id. It also writes `state.json` with the server's `model:` keys, so
recovery tests read the same receipt shape as a real worker. A fixture test checks queue, dispatch,
replay and offline reads after worker death. The pipeline around the real calls mirrors the
scheduling loop of `TuiNativeManager.refresh`. Guidance and verification are stubbed out. Under
`--sandbox` the `tui` adapter is skipped, because it needs tmux and `nix store add`.

Processes the environment changes get up to three seconds to settle. What a parent move did must be
done when the real call returns, so a stop that isn't awaited shows. The `tui` adapter also probes
the real code where the model decides without a move:

| Probe         | When                                                           | Must hold                                    |
| ------------- | -------------------------------------------------------------- | -------------------------------------------- |
| startup wait  | `boot`, while the worker runs but isn't ready                  | `waitReady` doesn't let the prompt out       |
| relaunch      | `parentRestart`, for each launch the dead parent left          | the real launch stops at `launch.lock`       |
| refresh tick  | before the deadline, for an older epoch with an unready worker | `observe` changes nothing                    |
| startup death | `fail` after the commit point, with the process already dead   | the real startup wait fails on its own, soon |

All 20 moves are covered by both adapters. `diff/expected.json` is empty.

## Planted bugs

`diff/planted.json` plants 17 realistic bugs in the code the adapters drive: the gate shell, the
launch, the startup wait, the stop of a failed launch, the no-effect decision, the restarted
parent's `observe`, the first prompt and the task name store. `node spec/lib/sensitivity.mjs launch`
plants them one at a time and reruns the differential test.

Before this deeper testing the tests caught 11 of the 17. The six they missed:

- `lock-reusable`, `startup-ignores-death`, `startup-ready-on-answer` and `observe-resends-unready`
  break code that no trace asked about. The probes above ask now.
- `never-started-missing-dir` and `gate-check-wrong-file` hid behind B1's known rule
  `noEffect-after-stopFailed`. Rules now name the shape of the divergence.

Now the tests catch all 17. `failBeforeExecTest` makes sure a trace stops a gate shell that was
released but not exec'd yet. Random traces reach that state too rarely for
`stop-skips-silent-worker`.

## Bugs this model exposed

Each was confirmed in the code. B1 and B3 are the candidates from the TUI survey. L1 to L3 are new.

**B1. A launch that wrote its manifest but never ran a turn is resumed as if it had.**
`launchGateNotReleased` returns false whenever a manifest exists (`subagent/tui-native.ts:1302`).
The manifest is written before the name claim and `launch-ready`
(`subagent/tui-worker-tmux.ts:1064`, `:1070`, `:1071`). So a claim that throws, a parent that dies
in that window, a gate that times out, a worker that dies before it is ready, or a startup timeout,
all leave an attempt that `neverStarted` can't prove did nothing. Resume then takes the manifest
branch (`tui-native.ts:5801`) and copies the empty session. The new worker is told "Continue the
retained session, not a new assignment" (`tui-native.ts:3223`) and never sees the task. Target:
decide by the dispatch receipt. Without one, relaunch from the attempt's own source with its own
prompt.

**B3. A parent that dies after the first prompt loses `started`.** `startPrompt` saves `started`
only after the prompt call returns (`tui-native.ts:3243`). The restarted parent's `observe` sees an
active worker and sets `running` (`tui-native.ts:2885`). The recovery branch at `tui-native.ts:3038`
needs `launching`, so `started` stays false for good. Retention then keeps the group forever
(`tui-native.ts:1912`), and ownership checks skip the child (`tui-native.ts:1430`, `:1570`). Target:
a restarted parent records `started` from the receipt.

**L1. A launch adopted by a restarted parent can stay launching forever.** Only the original
launcher's `waitReady` has a startup deadline (`tui-worker-tmux.ts:1177`). After a restart,
`observe` keeps a worker that never answers, for example one held at the project trust prompt, as
`launching` with an observation error (`tui-native.ts:3044-3053`). Cancel fails because the worker
doesn't answer (`tui-native.ts:4239`). Reap refuses a launching child. The live Pi is never stopped
and keeps one of the four launch slots. Target: a restarted parent may give up on such a launch and
stop its worker.

**L2. `started` is saved when the prompt is queued, not when it is dispatched.** The initial prompt
uses `enqueueAck` (`tui-native.ts:3238`), so the reply means queued. `started` is set right after
(`tui-native.ts:3243`). A worker that dies before it dispatches the prompt leaves a started attempt
whose session never got the task, and resume sends it the continue prompt. The window is short,
because an idle worker dispatches at once. Target: wait for the dispatch receipt
(`awaitTuiWorkerPromptDispatch` exists) before saving `started`.

**L3. Headless: a parent that dies during the first prompt makes the task unresumable.**
`launchWorker` saves `initialPromptDispatching` (`subagent/headless-foreground.ts:867`), sends the
prompt, and saves `started` after (`:895`). Nothing recovers the flag after a restart, and resume
refuses every attempt that isn't started (`headless-foreground.ts:3340-3343`), even though its
worker took the task. A headless launch that failed before its prompt is refused the same way, so it
can't be relaunched with its task either.

The model also found a gap of its own. At first a failed launch was decided in one step, and a crash
between the decision and the stop looked like a stopped worker. The fix is the visible `failing`
state, which a crash forgets, so the next parent decides again from the files.

## Limits

- Random simulation and bounded runs are not proofs. They check what they reach.
- No time. Timeouts are moves that may or may not happen.
- Receipts are valid in the model. Unit tests cover the failed, undecided error path after a proven
  stop with unreadable receipt data.
- One task. Name contention between tasks and attempt number reuse (`launchNoEffect` frees a number
  for reuse, `tui-native.ts:2218`) are not modelled. The model never reuses a number.
- The Goal path, where `startPrompt` records `started` without a prompt, is left out.
- The TUI differential adapter drives the real launch and decisions, but the pipeline around them is
  a mirror of `refresh`, and Pi is a stand-in. A separate headless adapter calls the real
  `launchWorker` through a spawn seam and checks write-ahead intent and ambiguous recovery.
- The stand-in worker always exits when asked, so the signal steps of `stopFailedStartup` only run
  for a gate shell, which has no socket.

## Running it by hand

```sh
nix develop .#quint
node spec/launch/check.mjs
node spec/launch/diff/run.mjs                 # files, headless and TUI adapters
node spec/launch/diff/run.mjs --sandbox       # files only
node spec/launch/diff/run.mjs --long          # ten times the traces, random seed
node spec/lib/sensitivity.mjs launch          # the planted bugs, one at a time
cd spec/launch && quint test scenarios.qnt
```
