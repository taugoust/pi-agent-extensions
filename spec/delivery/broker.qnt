// The guidance brokers: C owns the worker's requests, R is C's own parent.
//
//   RecNone ─request─▶ Pending ─reply / relay─▶ Answered
//                         ├──cancel, replace──▶ Cancelled
//                         └──drop, owner restart──▶ Unavailable
//
// The worker waits on its socket until it gets the answer or an error. An answered record
// reached its worker. A worker that waits always has a live record that C can answer.
module broker {
  import state.* from "./state"

  // Cancel R's record for an escalation that is in flight. C's waiter abort reaches R as a
  // cancel frame.
  pure def abortForward(s: S, r: str): S =
    if (rec(s, r).fwd and upRec(s, upOf(r)).status == Pending)
      setUp(s, upOf(r), endRec(upRec(s, upOf(r)), Cancelled))
    else s

  // ---------------------------------------------------------------- Worker request
  // The worker of attempt 1 asks. Each request ID is used once. A stale binding or a parent
  // that is down refuses the request at once, so the worker never waits on nothing.
  pure def canRequest(s: S, r: str): bool = and {
    s.attempt == 1,
    s.waits.get(r) == WNone,
    rec(s, r).status == RecNone,
  }

  pure def doRequest(s: S, r: str): S =
    if (s.up and tokenValid(s)) {
      val s2 = setWait(setRec(s, r, { status: Pending, rev: 1, reply: "", epoch: s.epoch,
        fwd: isHuman(r) }), r, Waiting)
      // A human question goes up on its own. No model on the way can answer it.
      val s3 = if (isHuman(r)) setUp(s2, upOf(r), noRec.with("status", Pending).with("rev", 1))
        else s2
      s3.with("out", "ok")
    } else setWait(s, r, GotError).with("out", "refused")

  // ---------------------------------------------------------------- Reply
  // C answers with a reply ID. The first reply settles the record and the answer goes to the
  // worker in the same step. The same reply again is accepted and changes nothing. Any other
  // reply is refused. Human questions can't be answered by a model.
  pure def canReply(s: S, r: str): bool = s.up and rec(s, r).status != RecNone

  pure def replyAccepted(s: S, r: str): bool = and { not(isHuman(r)), live(s, r) }

  pure def doReply(s: S, r: str, id: str): S =
    if (replyAccepted(s, r)) {
      val x = rec(s, r)
      val s2 = abortForward(s, r)
      setWait(setRec(s2, r, x.with("status", Answered).with("rev", x.rev + 1).with("reply", id)),
        r, GotAnswer(id)).with("out", "ok")
    } else if (rec(s, r).status == Answered and rec(s, r).reply == id) s.with("out", "ok")
    else s.with("out", "refused")

  // ---------------------------------------------------------------- The worker gives up
  // The worker aborts its call. Its cancel frame ends the record.
  pure def canCancel(s: S, r: str): bool = waiting(s, r)

  pure def doCancel(s: S, r: str): S =
    setWait(setRec(abortForward(s, r), r, endRec(rec(s, r), Cancelled)), r, GotError)
      .with("out", "ok")

  // The worker's connection dies without a cancel frame.
  pure def canDrop(s: S, r: str): bool = waiting(s, r)

  pure def doDrop(s: S, r: str): S =
    setWait(setRec(abortForward(s, r), r, endRec(rec(s, r), Unavailable)), r, GotError)
      .with("out", "ok")

  // ---------------------------------------------------------------- Escalation
  // C forwards r1 to R. The link is written before R's record exists, so the intermediate
  // state is visible. The model allows one escalation per request.
  pure def canEscalate(s: S): bool = and {
    live(s, "r1"),
    upRec(s, "u1").status == RecNone,
  }

  pure def doEscalate(s: S): S =
    setUp(setRec(s, "r1", rec(s, "r1").with("fwd", true)), "u1",
      noRec.with("status", Pending).with("rev", 1)).with("out", "ok")

  // The escalate call is aborted. R's record is cancelled and the link is cleared, so the
  // record no longer claims an escalation in flight.
  pure def canEscalateAbort(s: S): bool = and {
    s.up,
    upRec(s, "u1").status == Pending,
    rec(s, "r1").status == Pending,
  }

  pure def doEscalateAbort(s: S): S =
    setRec(setUp(s, "u1", endRec(upRec(s, "u1"), Cancelled)), "r1",
      rec(s, "r1").with("fwd", false)).with("out", "ok")

  // R answers. The answer comes down and settles C's record, which answers the worker.
  pure def canUpReply(s: S, u: str): bool = upRec(s, u).status == Pending

  pure def doUpReply(s: S, u: str): S = {
    val r = requestOf(u)
    val x = upRec(s, u)
    val s2 = setUp(s, u, x.with("status", Answered).with("rev", x.rev + 1).with("reply", "up"))
    if (live(s2, r)) {
      val y = rec(s2, r)
      setWait(setRec(s2, r, y.with("status", Answered).with("rev", y.rev + 1).with("reply", "fwd")),
        r, GotAnswer("fwd")).with("out", "ok")
    } else s2.with("out", "ok")
  }

  // ---------------------------------------------------------------- Attempts and bindings
  // A new attempt of the task is bound. The old attempt's pending requests are cancelled and
  // its token stops working.
  pure def canReplace(s: S): bool = s.up and s.attempt == 1

  pure def doReplace(s: S): S = {
    val s2 = REQUESTS.fold(s, (x, r) =>
      if (rec(x, r).status == Pending)
        setWait(setRec(abortForward(x, r), r, endRec(rec(x, r), Cancelled)), r,
          if (waiting(x, r)) GotError else x.waits.get(r))
      else x)
    s2.with("attempt", 2).with("tokens", Set()).with("out", "ok")
  }

  // The worker still names an earlier owner epoch, so C hands it a fresh binding. A rebind in
  // the same epoch hands out the same token again, so two rebinds that arrive out of order
  // still leave the worker with a token C accepts.
  pure def canRebind(s: S): bool = and {
    s.up,
    s.attempt == 1,
    s.wepoch < s.epoch,
    s.issued < MAX_TOKEN,
  }

  pure def doRebind(s: S): S =
    if (s.tokEpoch.get(s.lastTok) == s.epoch)
      s.with("rebinds", s.rebinds.union(Set(s.lastTok))).with("out", "ok")
    else {
      val t = s.issued + 1
      s.with("issued", t)
        .with("lastTok", t)
        .with("tokEpoch", s.tokEpoch.set(t, s.epoch))
        .with("tokens", Set(t))
        .with("rebinds", s.rebinds.union(Set(t)))
        .with("out", "ok")
    }

  // A rebind call reaches the worker, which takes the binding it carries.
  pure def canApplyRebind(s: S, t: int): bool = s.rebinds.contains(t)

  pure def doApplyRebind(s: S, t: int): S =
    s.with("wtok", t).with("wepoch", s.tokEpoch.get(t)).with("rebinds", s.rebinds.exclude(Set(t)))
      .with("out", "ok")
}
