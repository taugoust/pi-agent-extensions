// The progress procedure, as a pure function.
//
// From any reachable state: restart if down, release the hold, let Pi persist what it holds,
// let the turn end, send what is queued, and let the parents answer. C answers r1 only once its
// wake was delivered, because that wake is how C learns of it. R answers what reached it.
// The procedure never moves back to the other branch and never offers a wake again.
//
// The check expects every accepted wake settled, no worker waiting and no record pending. That
// is "every wake is delivered at least once" and "nothing waits forever without a way out".
module recovery {
  import state.* from "./state"
  import hub.* from "./hub"
  import broker.* from "./broker"
  import process.* from "./process"

  pure def when(x: S, guard: bool, after: S): S = if (guard) norm(after) else x

  pure def answerStep(x: S): S = {
    val x1 = when(x, canUpReply(x, "u1"), doUpReply(x, "u1"))
    val x2 = when(x1, canUpReply(x1, "u2"), doUpReply(x1, "u2"))
    val woken = lastReceipt(x2, "g1") == RDelivered
    when(x2, woken and canReply(x2, "r1") and replyAccepted(x2, "r1"), doReply(x2, "r1", "a"))
  }

  pure def drainStep(x0: S): S = {
    // The epoch bound limits random runs, not recovery.
    val x1 = if (not(x0.up)) norm(doRestart(x0)) else x0
    val x2 = when(x1, canRelease(x1), doRelease(x1))
    val x3 = when(x2, canPersist(x2), doPersist(x2))
    val x4 = when(x3, canSettle(x3), doSettle(x3))
    val x5 = answerStep(x4)
    val x6 = when(x5, canDispatchGuidance(x5), doDispatchGuidance(x5))
    val x7 = when(x6, canPersist(x6), doPersist(x6))
    val x8 = when(x7, canSettle(x7), doSettle(x7))
    when(x8, canDispatchCompletions(x8), doDispatchCompletions(x8))
  }

  pure val DRAIN_ROUNDS = 5

  pure def drain(x: S): S = 1.to(DRAIN_ROUNDS).fold(x, (acc, _) => drainStep(acc))

  pure def done(x: S): bool = and {
    x.up,
    x.inPi == Set(),
    x.offered.forall(k => settled(lastReceipt(x, k))),
    REQUESTS.forall(r => x.waits.get(r) != Waiting),
    REQUESTS.forall(r => not(live(x, r))),
    UPSTREAM.forall(u => upRec(x, u).status != Pending),
  }
}
