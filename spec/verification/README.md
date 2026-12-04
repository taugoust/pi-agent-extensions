# Verification reference model

This is a Quint model of how runtime verification of a subagent worker should behave. It covers the
configured gates, the record that tracks them, the supervised gate jobs, the receipt that makes a
pass current, accepted delivery and reap. It describes the target, not how the code works today.
When the code and the model disagree, the model is the reference, unless the disagreement shows that
the model is wrong.

The code is `subagent/acceptance.ts` (`runVerification`, `recoverVerification`,
`currentVerification`), the worker side in `subagent/tui-worker-server.ts` and the parent side in
`subagent/tui-native.ts`. `docs/subagent-verification.md` describes the contract.

The model is small. One worker, two gates, three workspace versions, four verification runs and two
restarts cover every shape that matters. Gate output, typed JSON, schemas and timers are left out.

## Files

| File               | What it holds                                                              |
| ------------------ | -------------------------------------------------------------------------- |
| `state.qnt`        | Types, the whole state in one record, and the derived questions            |
| `moves.qnt`        | Every move as a pure guard and effect pair, and the recovery procedure     |
| `verification.qnt` | The state variable, the moves, the safety rules, the checks, the witnesses |
| `scenarios.qnt`    | Step-by-step stories, one for each bug found                               |
| `mutations.json`   | Broken guards the checks must catch                                        |
| `check.mjs`        | Runs all model checks                                                      |
| `diff/`            | The differential test against the real worker server                       |

## The shape

The worker process can crash at any time and restart on the same worker directory. A restart loses
everything in memory: the running flight, a pending idle decision and the receipt. Gate jobs are
durable supervised jobs, so they outlive a crashed worker. The persisted record is what a restarted
worker sees.

## The record

| Status           | Meaning                                                         |
| ---------------- | --------------------------------------------------------------- |
| `not-configured` | The task has no gates. Delivery is a claim without checks       |
| `interrupted`    | No current result. The initial state, and what a restart leaves |
| `checking`       | A flight runs in this process                                   |
| `passed`         | Every gate passed on the same bytes, and the receipt is live    |
| `failed`         | A gate exited non-zero or its typed output was rejected         |
| `unavailable`    | The supervisor refused or failed, or cleanup did not finish     |
| `cancelled`      | The flight was stopped by a new turn, a cancel or shutdown      |
| `timed-out`      | A gate passed its deadline                                      |
| `stale`          | A gate changed the tree, or the tree changed after the pass     |

Reads downgrade the stored status. Without a flight, `checking` reads as `interrupted`. A `passed`
record without a live receipt from this process reads as `interrupted`. A pass for other bytes reads
as `stale`.

Each gate run has a dispatch state.

| Dispatch          | Meaning                                                         |
| ----------------- | --------------------------------------------------------------- |
| `not-dispatched`  | No job was started, or the supervisor proved none exists        |
| `intent`          | Saved before `jobs.start`. A job may exist                      |
| `observed`        | The job ID is known and the worker polls it                     |
| `cleanup-pending` | The job ended, its evidence is saved, and it waits to be reaped |
| `cleaned`         | The job is reaped                                               |

`intent`, `observed` and `cleanup-pending` are open. An open dispatch may own a job the record still
has to clean up.

## Moves

| Move                     | Guard                                                                                | Effect                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `verify`                 | configured, no flight, not sealed, not recovering                                    | New record, gate 1 intent. Refused while a dispatch is open               |
| `outcome`                | a turn runs                                                                          | Sets the claim. A delivered claim starts `verify`                         |
| `jobStarted`             | gate start open                                                                      | Job runs, dispatch observed. A stopped run cancels it at once             |
| `startFail`              | gate start open                                                                      | Unavailable. A job launched anyway is stopped and kept                    |
| `jobExit`                | the worker polls a running job                                                       | Passed, failed or stale. Evidence saved                                   |
| `gateStop`               | the worker polls a running job                                                       | Timed out, or cancelled after a stop. Job cancelled                       |
| `gateReap`               | evidence saved                                                                       | Job reaped. Next gate, or the run finishes                                |
| `gateReapFail`           | evidence saved                                                                       | Unavailable. The dispatch stays open                                      |
| `prompt`                 | settled, no idle decision                                                            | New turn. Stops the flight. Invalidates the record, keeps open dispatches |
| `edit`, `settle`         | a turn runs. Settle needs no flight                                                  |                                                                           |
| `ask`, `answer`          | a settled worker raises an idle decision. The parent answers it                      |                                                                           |
| `prepareReap`            | settled, no idle decision, no flight, no open dispatch, a current pass unless forced | Sealed                                                                    |
| `crash`                  | up                                                                                   | Flight, idle decision and receipt are gone                                |
| `restart`                | down                                                                                 | Reads the record. Then `recover` or `recoverDeferred`                     |
| `recover`                | restarted                                                                            | Resolves every open dispatch. Never replays a command                     |
| `recoverDeferred`        | restarted, no job backend                                                            | Keeps open dispatches for the next restart                                |
| `jobFinish`, `gateDirty` | environment                                                                          | A job nobody polls ends. A gate writes into the tree                      |

A run finishes when a gate does not pass or the last gate is reaped. Its status is `passed` only if
every gate passed on the same bytes. A run that was stopped never passes. Only a clean pass, with
every job reaped and its evidence saved, mints the receipt.

Three crash moves land inside a move. `crashEarly` dies after the run is recorded but before the
intent is saved. `crashMidStart` dies while the supervisor launches the job. `crashAfterReap` dies
after the job is reaped but before the cleanup is saved.

Recovery resolves each open dispatch. A job that never launched leaves nothing to clean. A running
or finished job is stopped, its evidence saved and the job reaped. A job that is already gone counts
as cleaned, since its evidence was saved before the reap. A run left `checking` becomes
`interrupted`.

## The derived questions

| Question       | Answer                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------- |
| `readStatus`   | What status reads report, after the downgrades above                                              |
| `accepted`     | Settled or sealed, no idle decision, no flight, delivered claim, and a current pass if configured |
| `unresolved`   | The record has an open dispatch                                                                   |
| `receiptValid` | The receipt was minted in this process for this record                                            |

## What is checked

`node spec/verification/check.mjs` (inside `nix develop .#quint`) runs everything below.
`nix run .#spec -- verification` runs it with the differential test.

**Safety.** These hold in every state that random runs reach.

| Rule                       | Meaning                                                                    |
| -------------------------- | -------------------------------------------------------------------------- |
| `acceptedNeedsCurrentPass` | Accepted delivery needs a pass of this run, for this tree, in this process |
| `acceptedNotWhileAsking`   | Accepted delivery waits for a pending idle decision                        |
| `passBelongsToTurn`        | A pass never survives a new turn                                           |
| `passMatchesWorkspace`     | A pass never survives a workspace change                                   |
| `receiptNeedsCleanPass`    | The receipt exists only for a clean pass                                   |
| `receiptIsProcessLocal`    | The receipt lives only in the process that minted it                       |
| `noUntrackedJob`           | Every unreaped gate job belongs to an open dispatch of the record          |
| `checkingOnlyInFlight`     | Nothing says checking unless a flight runs                                 |
| `flightNeedsProcess`       | A flight runs only in a live worker                                        |
| `sealNeedsPass`            | Reap without force needs a current pass                                    |
| `sealLeavesNoDispatch`     | Reap never drops an open dispatch                                          |

**Recovery.** `recoverable` crashes, restarts and recovers from every reached state and expects no
open dispatch, no unreaped gate job and nothing checking. So a worker restart never leaves a
dangling gate job, and no state needs force or a hand edit to get out of.

**Progress.** `flightEnds` lets the gate jobs pass from every reached state and expects the flight
to end. So nothing stays checking forever.

**Witnesses.** Each `w_` invariant must be violated by some run, which proves its state is
reachable. The ones that need a pass use the focused `passStep` or `sealStep` walks.

**Scenarios.** `quint test scenarios.qnt` walks each story move by move. A refused guard fails it.

**Mutations.** Each entry in `mutations.json` breaks one guard in a copy of the model. The named
invariant or scenario must then fail.

## Differential test

`node spec/verification/diff/run.mjs` replays model traces against the real worker server. It needs
no tmux and no Pi, so it also runs in the nix sandbox.

The `worker` adapter (`diff/worker.mjs`) runs a real `TuiWorkerServer` with a temp worker directory
and a temp checked tree. The server drives the real `runVerification`, `recoverVerification` and
`currentVerification`. Gate jobs run in a scripted supervisor that keeps each `start`, status poll
and `reap` call open until the model decides it. Its `resolve` follows the real background-job
controller, which knows a refused start only in the process that started it. A crash abandons the
server object, closes its socket and drops its lock. A restart builds a new server on the same
directory, and `recover` runs its `start()`. After every step the adapter compares the persisted
record, the status read, `accepted_delivery` from a real `status` request, the jobs and the seal.

It replays 120 random traces of `step` (every move, with crashes) and one trace per scenario. The
`pass` adapter replays 100 traces of `passStep`, which reach accepted delivery and normal reap more
often. Together they cover every move.

| Rule                               | Example                                                                                     | Explanation |
| ---------------------------------- | ------------------------------------------------------------------------------------------- | ----------- |
| `pass-after-stop`                  | `stopDuringLastCleanupTest`. Model `cancelled`, real `passed`                               | Bug 1       |
| `new-turn-drops-open-dispatch`     | `newTurnKeepsOpenDispatchTest`. Model keeps `unavailable/cleanup-pending`, real has no runs | Bug 2       |
| `new-run-drops-open-dispatch`      | `verifyKeepsOpenDispatchTest`. Model refuses, real starts a new record                      | Bug 2       |
| `unlaunched-intent-never-resolves` | `unlaunchedIntentRecoversTest`. Model `not-dispatched`, real `unavailable/intent`           | Bug 3       |
| `reaped-job-never-resolves`        | `crashAfterReapRecoversTest`. Model `cleaned`, real `unavailable/cleanup-pending`           | Bug 4       |
| `accepted-ignores-idle-decision`   | `idleDecisionBlocksAcceptanceTest`. Model false, real `accepted_delivery: true`             | Bug 5       |
| `recovery-leaves-run-checking`     | `crashEarlyTest`. Model `interrupted`, real run still `checking`                            | Bug 6       |

`diff/expected.json` lists every rule. An unlisted rule fails the run, and so does a listed rule
that no trace hits any more.

## Bugs this model exposed

None is filed yet. Each was confirmed in the code and replayed by the differential test.

1. **A stop during the last gate's cleanup still ends in a pass.** `runVerification` checks the stop
   signal last right after the job's result (`acceptance.ts:592`). The cleanup of the last gate
   awaits five supervisor calls (`acceptance.ts:453-500`), and then the run is marked passed and the
   receipt minted (`acceptance.ts:642-654`). `running()` aborts the flight but keeps its record
   (`tui-worker-server.ts:273-279`). Interleaving: the parent runs `verify` on a settled worker. The
   last gate exits 0 and the worker starts its cleanup. A human types in the worker pane, so a new
   turn starts. The cleanup finishes and the record says `passed` with a live receipt in the new
   turn. The parent's `cancel` has the same effect. The run should end `cancelled`.
2. **A new turn or a new verification run drops open gate dispatches.** `running()` replaces the
   record when no flight runs (`tui-worker-server.ts:275-279`), and `startVerification` always
   replaces it (`tui-worker-server.ts:672-675`). Neither looks at open dispatches. Interleaving: the
   gate job's reap is refused, so its run stays `unavailable` with `cleanup-pending` and the job is
   kept for recovery. The worker calls `verify` again, or the parent prompts it. The record is
   replaced, the job ID and its saved evidence are gone, and the reap guard at
   `tui-worker-server.ts:1262-1274` no longer blocks. The same happens after a restart whose
   recovery had no job backend (`acceptance.ts:670`). The record should keep open dispatches, and a
   new run should wait until they are resolved.
3. **An intent whose job never launched blocks reap forever.** The intent is saved before
   `jobs.start` (`acceptance.ts:547-549`). The real `start` waits on the permission prompt before it
   launches (`background-job/index.ts:1256`). After a restart, `resolveVerification` knows no
   dispatch in memory, finds no job and returns `undefined`, not `null`
   (`background-job/index.ts:1196-1215`). Cleanup then throws "Dispatch outcome unconfirmed"
   (`acceptance.ts:470-471`) and the run stays `intent`. Interleaving: a delivered outcome starts a
   gate. The worker crashes while the permission prompt is open. Every restart repeats the failed
   recovery, and `prepare_reap` refuses with `verification_cleanup_incomplete`, even with force. The
   supervisor should be able to prove that no job exists for a dispatch.
4. **A crash after the gate job's reap blocks reap forever.** Cleanup saves the evidence, reaps the
   job, and only then saves `cleaned` (`acceptance.ts:495-499`). Interleaving: the worker dies
   between the reap and the last save. On restart `resolve` with the saved job ID fails, or `output`
   finds no logs, since the job is gone (`background-job/manager.ts:1008-1031`). The run stays
   `cleanup-pending`, and `prepare_reap` refuses even with force. Since the evidence was saved
   before the reap, a gone job should count as cleaned.
5. **`accepted_delivery` ignores a pending idle decision** (interactions survey 8.7). The status
   snapshot uses `state.active` (`tui-worker-server.ts:857-866`), while `active` in the same
   snapshot also counts idle decisions (`tui-worker-server.ts:807-812`). Interleaving: a verified
   delivered worker settles, a human types after the idle threshold, and status reports
   `active: true` and `accepted_delivery: true` together. `tui-native.ts:2504` re-checks `active`,
   so the native parent is not misled. Other readers of the worker status are.
6. **Recovery leaves an undispatched run `checking`.** `recoverVerification` returns early when no
   dispatch is open (`acceptance.ts:661-667`), and returns before the run loop without a job backend
   (`acceptance.ts:670`). A run saved before its intent keeps `status: "checking"` although the
   record says `interrupted`. This is cosmetic. Reads use the record status.

Found by reading, outside the differential test:

- **Headless verification results disagree** (headless survey B6). A headless worker has no job
  backend (`tui-worker-extension.ts:470-476`), so every run ends `unavailable`. The live observe
  marks every settled gated turn failed, even a `partial` one (`headless-foreground.ts:1115-1124`).
  The native parent marks such a turn `waiting` (`tui-native.ts:512-513`), and the docs say an
  interim turn is not failed. The pass branch of that observe is unreachable.

## Limits

- Random simulation is not a proof. It checks what it reaches.
- No time. Deadlines are the `gateStop` move.
- Crashes land between moves, plus the three windows above. A crash during recovery is a crash after
  `restart`, since recovery is one move.
- Typed output, schemas, verdicts, truncation and attestation failure are not modelled. They only
  turn a pass into `failed` or `unavailable`.
- An identity or contract change on restart quarantines the record (`tui-worker-server.ts:153-161`).
  It isn't modelled.
- The parent side is not modelled as a state machine. `tui-native.ts` takes `accepted` only from a
  fresh observation of a settled, inactive worker (`tui-native.ts:2455-2512`) and re-checks the
  workspace on every read (`tui-native.ts:2514-2557`). That is a point-in-time view by design.
- The headless parent is not replayed.

## Running it by hand

```sh
nix develop .#quint
cd spec/verification
quint test scenarios.qnt
quint run verification.qnt --invariant safety --max-steps 40 --max-samples 3000 --backend rust
quint run verification.qnt --invariant recoverable --max-steps 40 --max-samples 3000 --backend rust
node diff/run.mjs
```
