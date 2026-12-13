// The quiet-state hub of the coordinator session.
//
//   none ─offer─▶ Queued ─dispatch─▶ Dispatching ─persist─▶ Delivered
//                   │                     │
//                   └──────consume────────┴──▶ Consumed
//
// A wake is Delivered only once Pi persisted the message that carries it. The return of
// sendMessage proves nothing. Receipts are read from the whole session, so a branch move
// neither drops an open wake nor reopens a settled one.
module hub {
  import state.* from "./state"

  // ---------------------------------------------------------------- Producers
  // A completion producer hands over c1. It may offer again. A wake the hub already owns or
  // settled is a duplicate, which the producer counts as accepted.
  pure def canOffer(s: S): bool = s.up

  pure def doOffer(s: S): S = {
    val s2 = s.with("out", "ok")
    if (lastReceipt(s, "c1") == RNone)
      addReceipt(s2, "c1", RQueued).with("offered", s.offered.union(Set("c1")))
    else s2
  }

  // The receipt write for a new completion fails. The hub refuses the wake and the producer
  // keeps it to offer again. Nothing is queued, so nothing can wake the agent for it yet.
  pure def canOfferFails(s: S): bool = s.up and lastReceipt(s, "c1") == RNone

  pure def doOfferFails(s: S): S = s.with("out", "refused")

  // An RPC child asks for a decision. The notice entry and the queued receipt are written in
  // one step. The child sends each notice once.
  pure def canNotice(s: S): bool = s.up and not(s.noticeSent)

  pure def doNotice(s: S): S =
    addReceipt(addEntry(s, ENotice("n1")), "n1", RQueued)
      .with("offered", s.offered.union(Set("n1")))
      .with("noticeSent", true)
      .with("out", "ok")

  // A tool read the completion's result, so the wake is no longer needed.
  pure def canConsume(s: S): bool = s.up

  pure def doConsume(s: S): S = addReceipt(s, "c1", RConsumed).with("out", "ok")

  // ---------------------------------------------------------------- Dispatch
  // Completions go out only to an idle agent with nothing queued in Pi, and not while held.
  pure def canSend(s: S): bool = and { s.up, s.idle, s.inPi == Set(), not(s.held) }

  pure def canDispatchCompletions(s: S): bool = canSend(s) and lastReceipt(s, "c1") == RQueued

  pure def doDispatchCompletions(s: S): S =
    addReceipt(s, "c1", RDispatching).with("inPi", Set("c1")).with("out", "ok")

  // Every queued guidance wake goes out in one message.
  pure def guidanceReady(s: S): Set[str] =
    GUIDANCE_WAKES.filter(k => lastReceipt(s, k) == RQueued)

  // Guidance does not wait for an idle agent (#644). Pi takes it as steering for the next turn
  // boundary, next to whatever it already holds. Only a hold stops it.
  pure def canDispatchGuidance(s: S): bool = and { s.up, not(s.held), guidanceReady(s) != Set() }

  pure def doDispatchGuidance(s: S): S = {
    val ready = guidanceReady(s)
    ready.fold(s, (x, k) => addReceipt(x, k, RDispatching))
      .with("inPi", s.inPi.union(ready))
      .with("out", "ok")
  }

  // Pi persists the message and starts a turn. Its message_end acknowledges every wake that
  // is still dispatching.
  pure def canPersist(s: S): bool = s.inPi != Set()

  pure def doPersist(s: S): S = {
    val s2 = addEntry(s, EMessage(s.inPi))
    s.inPi.fold(s2, (x, k) =>
      if (lastReceipt(x, k) == RDispatching) addReceipt(x, k, RDelivered) else x)
      .with("inPi", Set())
      .with("idle", false)
      .with("out", "ok")
  }

  // Pi lost the message: the agent is idle and the message was never persisted. Once the
  // acknowledgement window passes, the hub queues its guidance wakes again (#660), unless wakes
  // are held. A completion is marked delivered when Pi takes it (#373), so it is never resent.
  // The resend is bounded.
  pure def canRedeliver(s: S): bool = and {
    s.up,
    s.idle,
    not(s.held),
    s.inPi != Set(),
    s.inPi.forall(k => GUIDANCE_WAKES.contains(k) and lastReceipt(s, k) == RDispatching),
    s.inPi.forall(k => s.redelivered.get(k) < MAX_REDELIVERIES),
  }

  pure def doRedeliver(s: S): S =
    s.inPi.fold(s, (x, k) => addReceipt(x, k, RQueued)
      .with("redelivered", x.redelivered.set(k, x.redelivered.get(k) + 1)))
      .with("inPi", Set())
      .with("out", "ok")

  // ---------------------------------------------------------------- The session around it
  // The turn ends. The hub restores from the log, which changes nothing it already knew.
  pure def canSettle(s: S): bool = s.up and not(s.idle)

  pure def doSettle(s: S): S = s.with("idle", true).with("out", "ok")

  // The user starts a turn.
  pure def canPrompt(s: S): bool = and { s.up, s.idle, s.inPi == Set() }

  pure def doPrompt(s: S): S = s.with("idle", false).with("out", "ok")

  // The user moves to the other branch. Pi allows that only while idle.
  pure def canNavigate(s: S): bool = and { s.up, s.idle, s.inPi == Set() }

  pure def doNavigate(s: S): S = s.with("cur", otherBranch(s.cur)).with("out", "ok")

  pure def canHold(s: S): bool = s.up and not(s.held)

  pure def doHold(s: S): S = s.with("held", true).with("out", "ok")

  pure def canRelease(s: S): bool = s.up and s.held

  pure def doRelease(s: S): S = s.with("held", false).with("out", "ok")

  // ---------------------------------------------------------------- Restore after a restart
  // Pi's queue died with the process. A dispatching wake without a persisted message was never
  // seen, so it is queued again. After a reload the queue survives and nothing is requeued.
  pure def requeueLost(s: S): S =
    WAKES.fold(s, (x, k) =>
      if (lastReceipt(x, k) == RDispatching and messageCount(x, k) == 0)
        addReceipt(x, k, RQueued)
      else x)
}
