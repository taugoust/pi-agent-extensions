# Delivery reference model

This is a Quint model of how messages between processes should be delivered. It covers two pieces as
one machine.

- The quiet-state hub of a coordinator session (`shared/quiet-state.ts`). Producers hand it wakes.
  It keeps a receipt per wake in the session log and sends wake messages through Pi.
- The guidance brokers (`subagent/guidance.ts`, `subagent/guidance-extension.ts`). A worker asks its
  coordinator C over a socket and waits. C answers, or escalates to its own parent R.

It describes the target behaviour, not the code as it is. When the code and the model disagree, the
model is the reference, unless the disagreement shows that the model is wrong. The differential test
in `diff/` replays model traces against the real code and lists every place where they disagree.

The three properties the model is built around:

- Every wake is delivered at least once and settled at most once, across reloads, restarts and
  branch moves.
- An answered guidance request reaches its waiter exactly once, or the waiter is told it is
  unavailable.
- Nothing waits forever without a way out.

## Files

| File                           | What it holds                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| `state.qnt`                    | Types, the whole state in one record, reading the session log, and `norm`             |
| `hub.qnt`                      | The hub: offer, notice, consume, dispatch, persist, turns, branch moves, holds        |
| `broker.qnt`                   | The brokers: request, reply, cancel, drop, escalation, replacement, rebinding         |
| `process.qnt`                  | Crash, restart and reload of the coordinator's Pi process                             |
| `recovery.qnt`                 | The progress procedure, as a pure function                                            |
| `delivery.qnt`                 | The state variable, every move, the focused steps, the safety rules and the witnesses |
| `scenarios.qnt`                | Step-by-step stories, including one for each bug found                                |
| `mutations.json`               | Broken guards the checks must catch                                                   |
| `check.mjs`                    | Runs all model checks                                                                 |
| `headless-owner.qnt`           | Focused manager, process identity and lock ownership machine                          |
| `headless-owner-scenarios.qnt` | Non-atomic reload and owner recovery stories                                          |
| `headless-owner-conformance/`  | Real manager and lock-file trace replay with isolated processes                       |
| `diff/`                        | The differential test against the real hub and brokers                                |

Every move is a pair of pure functions, `canX` (the guard) and `doX` (the effect).

## The shapes

| Name | What it is                                                                                 |
| ---- | ------------------------------------------------------------------------------------------ |
| `c1` | A subagent completion. It waits until the agent is idle                                    |
| `n1` | A notice from an RPC child that asks for a decision (`notify_parent requires_guidance`)    |
| `g1` | The guidance wake for broker request `r1`                                                  |
| `r1` | A guidance request from the worker to C                                                    |
| `r2` | A human question from the worker. C forwards it to R on its own                            |
| `u1` | R's record for an escalation of `r1`                                                       |
| `u2` | R's record for the forwarded `r2`                                                          |
| X, Y | Two branches of the session tree. They fork at the start. Appends go to the current branch |

The coordinator's Pi process can crash and restart, or reload its extensions in place. Each restart
and reload starts a new owner epoch. R and the worker don't crash, but the worker's connection can
die and the worker can give up.

## Headless foreground owner

`headless-owner.qnt` is a focused machine for the headless foreground manager's lock ownership. Its
scenarios separate activation of a new extension instance from completion of the old instance's
shutdown. The explicit manager instances, process `(pid, token)` identities and lock records make
same-process stale-lock recovery distinct from takeover of a live manager or a foreign process. The
stale-self scenario reclaims and publishes the replacement in one guarded edge. Reload starts the
new manager while the old shutdown is still closing, then models shutdown's lock release separately
from the pending activation retry. A foreign process can claim that real gap. The replacement then
refuses without displacing the foreign lock. The deterministic recovery-distance invariant bounds
own-service recovery at two steps when no live foreign owner blocks it. `serviceReady` means a
usable manager owns the session. A foreign owner can defer the own-reload obligation, but never
satisfies recovery of the new owner.

`headless-owner-conformance/` replays every edge from scenario traces, seeded random walks and a
stale-self witness against real `HeadlessForegroundManager.activate()` and `shutdown()` calls and
the lock file. The driver compares manager, process, lock, session and service-ready projections
after each edge. It also starts a competing manager in a second OS process over the same isolated
lock path. The default conformance run is mutation-free. Run
`node spec/delivery/headless-owner-conformance/sensitivity.mjs` separately to apply its local
manifest and report caught mutations.

The main delivery machine still models hub and broker reload atomically. It does not expose their
ordering interaction with split extension shutdown and activation. Follow-up work is tracked in
[issue #499](https://github.com/taugoust/pi-agent-extensions/issues/499).

## Wakes

| Receipt     | Meaning                                                                    |
| ----------- | -------------------------------------------------------------------------- |
| none        | The hub never accepted the wake                                            |
| Queued      | The hub owns the wake and will send it                                     |
| Dispatching | The hub handed the message to Pi. Pi has not persisted it                  |
| Delivered   | A persisted message carries the wake                                       |
| Consumed    | The wake is no longer needed. A tool read the result, or the request ended |

| Move                | Guard                                             | Effect                                                          |
| ------------------- | ------------------------------------------------- | --------------------------------------------------------------- |
| offer               | up                                                | Queued if the hub never saw `c1`, else a duplicate              |
| offerFails          | up, the hub never saw `c1`                        | the receipt write fails. Refused, the producer offers again     |
| notice              | up, not sent yet                                  | the notice entry and Queued in one step                         |
| consume             | up                                                | Consumed                                                        |
| dispatchCompletions | up, idle, Pi holds nothing, not held, `c1` Queued | Dispatching, the message goes to Pi                             |
| dispatchGuidance    | the same, some guidance wake Queued               | every queued guidance wake goes out in one message              |
| persist             | Pi holds a message                                | the message is in the current branch. Dispatching wakes deliver |
| prompt, settle      | idle, busy                                        | a turn starts or ends. The hub restores, which changes nothing  |
| navigate            | up, idle, Pi holds nothing                        | the other branch is current                                     |
| hold, release       | up                                                | a wake hold starts or ends                                      |
| crash               | up                                                | Pi's queue is lost                                              |
| restart             | down                                              | a Dispatching wake with no persisted message is Queued again    |
| reload              | up                                                | Pi's queue survives                                             |

Rules worth knowing:

- The hub reads receipts from the whole session, every branch. A wake settled on one branch stays
  settled on the others, and a wake queued on one branch is still queued on the others.
- A wake counts as delivered only once Pi persisted the message that carries it. The return of
  `sendMessage` proves nothing.
- After a restart Pi's queue is gone, so a dispatching wake without a persisted message was never
  seen and is sent again. After a reload the queue survives and the hub keeps waiting for it.
- The hub follows the broker (`norm`). A live request has a wake. The wake of a request that ended
  is consumed if it was not delivered yet.

## Guidance requests

| Status      | Meaning                                                          |
| ----------- | ---------------------------------------------------------------- |
| Pending     | The worker waits on its socket                                   |
| Answered    | The answer went to the worker in the same step. Holds a reply ID |
| Cancelled   | The worker gave up, or a new attempt replaced it                 |
| Unavailable | The connection died, or the owner restarted or reloaded          |

| Move          | Guard                                 | Effect                                                             |
| ------------- | ------------------------------------- | ------------------------------------------------------------------ |
| request       | attempt 1, request ID unused          | Pending if the binding is valid, else the worker gets an error now |
| reply         | up, the record exists                 | answers a live record once. The same reply again is a no-op        |
| cancel, drop  | the worker waits                      | Cancelled or Unavailable. R's copy is cancelled too                |
| escalate      | `r1` live, not escalated yet          | the link is written, then R's record is Pending                    |
| escalateAbort | the escalation is in flight           | R's record is Cancelled and the link is cleared                    |
| upReply       | R's record is Pending                 | R answers and the answer settles C's record                        |
| replace       | up, attempt 1                         | attempt 2 is bound. Attempt 1's records are Cancelled              |
| rebind        | up, the worker names an earlier epoch | a binding for this epoch. A second rebind reuses the same token    |
| applyRebind   | a rebind call is on its way           | the worker takes that binding                                      |
| crash         | up                                    | waiting workers get an error. R's copies become Unavailable        |
| restart       | down                                  | old Pending records become Unavailable                             |
| reload        | up                                    | Pending records become Unavailable. R's copies are Cancelled       |

## What is checked

`node spec/delivery/check.mjs` (inside `nix develop .#quint`) runs everything below.
`nix run .#spec -- delivery` runs it together with the differential test, and the flake has the
checks `spec-delivery` and `spec-delivery-diff`.

**Safety.** These hold in every state that random runs reach.

| Rule                    | Meaning                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- |
| `atMostOnce`            | The agent is woken at most once per wake, across reloads, restarts and branches  |
| `deliveredHasMessage`   | A wake counts as delivered only when a persisted message carries it              |
| `settledStaysSettled`   | A settled wake is never queued or dispatched again                               |
| `dispatchingInFlight`   | While up, a dispatching wake is in Pi's queue or already persisted               |
| `piHoldsDispatched`     | Pi only holds wakes the hub dispatched                                           |
| `liveRequestWoken`      | A live guidance request always has a wake that is queued, in flight or delivered |
| `queuedRequestIsLive`   | A queued guidance wake belongs to a request C can still answer                   |
| `answeredReachesWaiter` | An answered record reached its worker, with the answer of its receipt            |
| `answerHasReceipt`      | A worker holds an answer only from an answered record                            |
| `waitingIsLive`         | A waiting worker always has a live record that C can answer                      |
| `pendingIsCurrent`      | A running owner never lists a pending record from an earlier epoch               |
| `pendingHasWaiter`      | A pending record of the current epoch has its worker on the socket               |
| `forwardConsistent`     | A record that links an escalation has it pending at R, and the other way round   |
| `workerCanReach`        | A worker with a current binding and no rebind on the way can reach its owner     |
| `terminalHasRevision`   | A terminal record has moved past revision 1                                      |

**Progress.** `recoverable` runs the progress procedure from every reached state. It restarts if
down, releases the hold, lets Pi persist and the turn end, sends what is queued, and lets the
parents answer. C answers `r1` only once its wake was delivered, because the wake is how C learns of
it. The procedure never moves back to the other branch and never offers a wake again. It must end
with every accepted wake settled, no worker waiting and no record pending.

**Witnesses.** Each `w_` invariant must be violated by some run, with the focused step for its area.
That proves the state is reachable.

**Scenarios.** `quint test scenarios.qnt` walks 22 stories move by move. A refused guard fails the
run.

**Mutations.** Each entry in `mutations.json` breaks one guard in a copy of the model. The named
invariant or scenario must then fail.

**Results** with the fixed seed `0x5eed`, 2000 samples of 40 steps: 7 modules typecheck, 22
scenarios pass, safety holds, `recoverable` holds on 500 samples, 26 of 26 witnesses are reached and
14 of 14 mutations are caught.

Apalache is off by default (`--apalache 0`). The session log is a list, and a depth 3 run of
`quint verify` ran out of Java heap. A depth 2 run had not finished after three minutes.

## Differential test

`node --no-warnings spec/delivery/diff/run.mjs` generates traces with `quint run --mbt`, replays
them against the real code, and compares the real state with the model after every step. Each
mismatch has a rule name. `diff/expected.json` explains every rule. An unexplained rule fails the
run, and so does a listed rule that no trace hits any more.

Real code driven:

- `shared/quiet-state.ts` through `installQuietState`, `notifyParent`, `holdWakes`,
  `releaseHeldWakes` and the `/harness-state` command, on a fake Pi. The fake has `appendEntry`, a
  volatile `sendMessage` queue, a session tree with two branches (`getBranch`, `getEntries`), and
  the events `session_start`, `agent_settled`, `message_end`, `session_shutdown`, the UI prompt
  events and the compaction events.
- `subagent/guidance.ts`: two `GuidanceBroker`s over real Unix sockets, C with R as its upstream.
  The worker uses the real `requestGuidance` client, `guidanceRebinding` and `handleTarget`.
- `subagent/guidance-binding.ts`: the worker's binding in `process.env` and `rebindGuidance`.

What is faked:

- Timers and `Date.now`. The hub's guidance and completion timers fire when the model dispatches.
  The clock jumps past pacing and settle windows.
- A failed receipt write. `appendEntry` throws for the receipt of one offer (`offerFails`).
- A crash of C. The broker stops without writing its journal, its sockets die without a cancel
  frame, and its hub disappears from `globalThis` like a new process. A reload runs the real
  `session_shutdown` and `close()`.
- The broker notification wiring of `subagent/index.ts` (`guidanceUpdate`) is copied, because it is
  a closure inside the extension.

Compared after every step:

- The hub's pending wakes, the last receipt of each wake over the whole session, how many messages
  carry each wake, and what Pi holds. One normalisation applies. The real hub writes `delivered` for
  a completion as soon as Pi accepts it (#373). While the message is still in Pi's queue the
  projection reads that as `Dispatching`, so the trace goes on.
- C's journal records (status, revision, reply ID, link), R's records (status, revision), what the
  worker saw, and the tokens C accepts for the worker.
- Each broker's records in memory match its journal on disk.
- No receipt or wake message names anything the model doesn't know.
- Every wake message starts a turn (`triggerTurn`).
- The probe. While the model forbids a send (busy, held, Pi holds a message, nothing queued), the
  driver fires every hub timer anyway. Nothing may go out.

The model's hold stands for every gate that only delays a wake. Each trace uses one of three: a Goal
wake hold, an open UI prompt, or a compaction. A UI prompt or compaction open across a restart or
reload is opened again after it.

A known bug has its own rule name, `<move>:<bug>`, and it is recognised only in the situation it
explains. Any other difference is named `<move>:<field>`, so a new bug in the same field still fails
the run. A trace goes on after a known mismatch. The wake or field it broke is masked for the rest
of the trace, and everything else is still compared. The uncertain dispatch after a restart is
resolved the way an operator would, with `/harness-state retry-guidance`, and then compared in full.
The report says per rule how many traces hit it and how many steps were replayed after it.

Besides random traces, each adapter replays witness traces. Quint writes a trace that violates a
witness, so it ends in the rare state the witness names. `--long` replays 10 times the traces, each
half as long again, and 5 witness traces per witness, from a random seed it prints. `--seed` replays
that run. With `--long` or another seed a known rule that no trace hit is only a warning.

| Adapter         | Step               | What its traces cover                                                |
| --------------- | ------------------ | -------------------------------------------------------------------- |
| `hub`           | `hubStep`          | wakes with branch moves, crashes and reloads, plus every scenario    |
| `hub-trunk`     | `hubTrunkStep`     | wakes on one branch, so traces get past the branch mismatch          |
| `broker`        | `brokerStep`       | every broker move with crashes and reloads                           |
| `broker-steady` | `brokerSteadyStep` | the broker and guidance wakes without rebinds, aborts or reloads     |
| `guidance`      | `guidanceStep`     | guidance wakes end to end: request, dispatch, persist, branch, reply |

Every move of the model is covered by at least one adapter.

| Rule                         | Adapters              | Explanation                                             |
| ---------------------------- | --------------------- | ------------------------------------------------------- |
| `settle:branch-restore`      | hub                   | #398. Restore after a turn reads one branch             |
| `restart:branch-restore`     | hub                   | #398. Restore after a restart reads one branch          |
| `reload:branch-restore`      | hub                   | #398. Restore after a reload reads one branch           |
| `release:branch-restore`     | hub                   | #398. Restore after a compaction reads one branch       |
| `offer:branch-restore`       | hub                   | #373. A settled completion is queued again on Y         |
| `crash:delivered-unsent`     | hub, hub-trunk        | #373. Delivered before Pi persisted it, then lost       |
| `restart:uncertain-dispatch` | hub, hub-trunk        | design. A lost guidance dispatch waits for the operator |
| `rebind:token-reissued`      | hub, broker, guidance | #399. A second rebind drops the first token             |
| `reply:retry-refused`        | hub, broker, guidance | #399. An exact reply retry is refused after a reload    |
| `escalateAbort:link-kept`    | hub, broker           | #399. An aborted escalation keeps its link              |

**Sensitivity.** `diff/planted.json` lists realistic bugs.
`nix run .#spec -- delivery --sensitivity` plants each in a copy of the repository and counts the
ones the differential test catches. A bug it can't catch says why in `missed`. With the fixed seed
the differential test catches 19 of the 19 planted bugs. Before the probe, the turn check, the extra
wake and journal checks, the failed receipt write, the witness traces and the known-bug rule names
it caught 12.

## Bugs this model exposed

Each was confirmed in the code with a concrete interleaving, and each shows in the differential
test. Bug 1 is #398, bugs 2 to 4 are #399.

1. **Branch moves drop open wakes and repeat guidance wakes.** `restore` reads receipts, messages
   and retained notices from `getBranch()` alone (`shared/quiet-state.ts:668-669`, `:687-713`,
   `:787-805`), and runs on every `agent_settled` (`:1850-1855`) and every restart. A subagent
   completion is queued on X. Before it goes out (the 3 to 15 s settle window, or while wakes are
   held), the user moves to Y with `/tree` and sends a prompt. After that turn the completion is
   gone. Its producer already counted it accepted (`subagent/tui-native.ts:3637-3640`) and never
   resends it. It comes back only if the user returns to X. A notice from an RPC child is lost the
   same way, and its window is wider, since guidance wakes are paced 30 s apart. A broker guidance
   wake delivered on X is queued and sent again on Y, because reconcile finds no receipt for a
   request that still waits (`:1087-1103`). Every restore has the same problem: after a turn, a
   restart, a reload (`:1835`, `:1878-1884`) and the end of a compaction (`:1828`, `:1863`). A
   request that ends while its wake is queued on the other branch leaves that wake queued in the
   log, since only a pending wake is retired (`:1057-1062`). The model reads the whole session, so a
   wake is open or settled on every branch at once. Related to #373, which covers job completions.
2. **Overlapping rebinds strand the worker's token.** Every rebind calls `bind()`, which drops every
   binding of the task and cancels its pending requests (`subagent/guidance.ts:206-211`,
   `:404-413`). The worker takes any binding for itself in any order
   (`subagent/guidance-binding.ts:30-39`). The rebind call has a 1 s timeout and its failure is
   ignored (`subagent/tui-native.ts:2714-2729`). After an owner restart, observation A binds T1 and
   times out while the worker is busy. Observation B still reads the old epoch and binds T2. If the
   worker applies T2 and then the late T1, its scope names the current epoch, so `guidanceRebinding`
   returns nothing (`guidance.ts:208`), and every request fails with "Stale or foreign guidance
   owner/worker scope" until the worker restarts. B's `bind()` also cancels any request the worker
   sent with T1 as "Worker attempt replaced". The model reuses the token within one owner epoch, so
   the order doesn't matter. Low likelihood.
3. **An exact reply retry is refused after the owner reloaded.** `handleTarget` keeps the record's
   old owner epoch (`subagent/guidance.ts:173-178`) and `locate` refuses it (`:543`), so the
   idempotent path for a repeated reply (`:569-581`) is never reached. C replies, the worker gets
   the answer, Pi reloads, and the same reply with the same reply ID fails with "Stale or foreign
   guidance identity" although the record holds exactly that receipt. A restart after a crash does
   the same. Low.
4. **An aborted escalation leaves its link.** `forward` persists `forwarded` before the upstream
   call (`subagent/guidance.ts:631-635`) and never clears it (`:653`). When the escalate call is
   aborted, R's record is cancelled but C's record still names it, so `guidance list` shows an
   escalation that will never answer. Minor.

Confirmed and already filed: #373. A completion is marked delivered when Pi accepts it
(`shared/quiet-state.ts:1465-1490`). A crash before Pi persists the message loses it for good
(`crash:delivered-unsent`). A completion settled on one branch is accepted and queued again on
another (`offer:branch-restore`).

A design difference, not counted as a bug: the hub never resends a guidance dispatch it can't
confirm (`shared/quiet-state.ts:1122`, `:1285-1302`). After a restart Pi's queue is provably gone,
so a resend can't duplicate, but the hub reports "Uncertain guidance dispatch" and waits for
`/harness-state retry-guidance`. Broker guidance doesn't care, since the restart ends its request.
Notices and idle-decision controls wait for the operator.

Checked and not counted:

- An idle-decision resolution whose `notify` result is ignored (`subagent/tui-native.ts:2950-2970`)
  only matters when a receipt write fails. The model has no write failures.
- A retried `notify_parent` that finds its entry but no queued receipt (`quiet-state.ts:2047-2058`)
  needs a failed receipt write and the same tool call ID twice. `subagent/notify-proxy.ts` forwards
  each tool call once.

## Running it by hand

```sh
nix develop .#quint
cd spec/delivery
quint test scenarios.qnt --backend rust
quint run delivery.qnt --invariant safety --max-steps 40 --max-samples 2000 --backend rust
node check.mjs
node --no-warnings diff/run.mjs --adapters hub-trunk --traces 20
```

## Limits

- Random simulation is not a proof. It checks what it reaches.
- The model has no time. Pacing, settle windows, the ack timeout and backoff are left out.
- Only the receipt write of a new completion fails in the model (`offerFails`). The code's other
  fallbacks for failed writes are not checked.
- Wake admission, the disable switch, watch alerts, progress notices and idle-decision controls are
  left out. A hold stands for every gate that only delays a wake. The differential test drives three
  of them: a Goal wake hold, a UI prompt and a compaction.
- One wake of each kind, two requests, one escalation per request, one worker attempt that can ask.
  R and the worker never crash. A second Pi on the same session is not modelled.
- An escalation answer settles C's record in the same step as R's reply. A crash in between is not
  modelled.
- The differential test drives the hub's timers by hand, so a race between the real guidance and
  completion timers is not explored.
