// Stories, step by step. Each step is a guarded move, so a run fails if any guard refuses.
// They show the model reaches its deep states, and they pin down how the target behaves in
// the situations behind the bugs found while writing the model.
//
//   quint test scenarios.qnt
module scenarios {
  import state.* from "./state"
  import hub.* from "./hub"
  import broker.* from "./broker"
  import process.* from "./process"
  import recovery.* from "./recovery"
  import delivery.* from "./delivery"

  // A refused move has no effect and must be refused.
  action refused(guard: bool): bool = all { not(guard), s' = s, last' = "refused", arg' = noArg }

  // ---------------------------------------------------------------- Building blocks
  action offer = move("offer", canOffer(s), doOffer(s))
  action notice = move("notice", canNotice(s), doNotice(s))
  action consume = move("consume", canConsume(s), doConsume(s))
  action sendCompletions =
    move("dispatchCompletions", canDispatchCompletions(s), doDispatchCompletions(s))
  action sendGuidance = move("dispatchGuidance", canDispatchGuidance(s), doDispatchGuidance(s))
  action persist = move("persist", canPersist(s), doPersist(s))
  action settle = move("settle", canSettle(s), doSettle(s))
  action prompt = move("prompt", canPrompt(s), doPrompt(s))
  action navigate = move("navigate", canNavigate(s), doNavigate(s))
  action hold = move("hold", canHold(s), doHold(s))
  action release = move("release", canRelease(s), doRelease(s))
  action request(r: str): bool =
    moveArg("request", noArg.with("r", r), canRequest(s, r), doRequest(s, r))
  action reply(r: str, id: str): bool =
    moveArg("reply", noArg.with("r", r).with("id", id), canReply(s, r), doReply(s, r, id))
  action cancel(r: str): bool =
    moveArg("cancel", noArg.with("r", r), canCancel(s, r), doCancel(s, r))
  action drop(r: str): bool = moveArg("drop", noArg.with("r", r), canDrop(s, r), doDrop(s, r))
  action escalate = move("escalate", canEscalate(s), doEscalate(s))
  action escalateAbort = move("escalateAbort", canEscalateAbort(s), doEscalateAbort(s))
  action upReply(u: str): bool =
    moveArg("upReply", noArg.with("u", u), canUpReply(s, u), doUpReply(s, u))
  action replace = move("replace", canReplace(s), doReplace(s))
  action rebind = move("rebind", canRebind(s), doRebind(s))
  action applyRebind(t: int): bool =
    moveArg("applyRebind", noArg.with("t", t), canApplyRebind(s, t), doApplyRebind(s, t))

  // ---------------------------------------------------------------- Completions
  // A completion is delivered once Pi persisted its message, and a second offer is a duplicate.
  run completionDeliveredOnceTest =
    init
      .then(offer)
      .then(sendCompletions)
      .expect(lastReceipt(s, "c1") == RDispatching and s.inPi == Set("c1"))
      .then(persist)
      .expect(lastReceipt(s, "c1") == RDelivered and wakes(s, "c1") == 1)
      .then(settle)
      .then(offer)
      .then(refused(canDispatchCompletions(s)))
      .expect(wakes(s, "c1") == 1 and safety and recoverable)

  // A receipt write fails. The hub refuses the completion, so its producer keeps it and offers
  // it again later. It is delivered once.
  run offerFailsThenRetriedTest =
    init
      .then(move("offerFails", canOfferFails(s), doOfferFails(s)))
      .expect(s.out == "refused" and lastReceipt(s, "c1") == RNone and s.offered == Set())
      .then(offer)
      .then(sendCompletions)
      .then(persist)
      .expect(lastReceipt(s, "c1") == RDelivered and wakes(s, "c1") == 1 and safety)

  // #373. Pi dies after it accepted the completion but before it persisted it. The receipt
  // still says dispatching, so the restarted hub sends it again, and the agent sees it once.
  run completionLostInCrashIsResentTest =
    init
      .then(offer)
      .then(sendCompletions)
      .then(move("crash", canCrash(s), doCrash(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .expect(lastReceipt(s, "c1") == RQueued)
      .then(sendCompletions)
      .then(persist)
      .expect(lastReceipt(s, "c1") == RDelivered and wakes(s, "c1") == 1 and safety)

  // A notice in flight is lost with Pi's queue. The restarted hub knows Pi's queue died, so it
  // sends the notice again instead of waiting for an operator.
  run noticeLostInCrashIsResentTest =
    init
      .then(notice)
      .then(sendGuidance)
      .then(move("crash", canCrash(s), doCrash(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .expect(lastReceipt(s, "n1") == RQueued)
      .then(sendGuidance)
      .then(persist)
      .expect(lastReceipt(s, "n1") == RDelivered and wakes(s, "n1") == 1 and safety)

  // A tool read the result first. The completion never wakes the agent.
  run consumedCompletionStaysQuietTest =
    init
      .then(offer)
      .then(consume)
      .then(refused(canDispatchCompletions(s)))
      .then(offer)
      .expect(lastReceipt(s, "c1") == RConsumed and wakes(s, "c1") == 0 and recoverable)

  // A hold keeps the wake queued. The release lets it go.
  run heldWakeWaitsTest =
    init
      .then(hold)
      .then(offer)
      .then(refused(canDispatchCompletions(s)))
      .then(release)
      .then(sendCompletions)
      .then(persist)
      .expect(lastReceipt(s, "c1") == RDelivered)

  // ---------------------------------------------------------------- Branches
  // A completion queued on branch X is still delivered after the user moved to Y and ran a
  // turn there. The real hub restores from Y alone and drops it.
  run queuedWakeSurvivesBranchMoveTest =
    init
      .then(offer)
      .then(navigate)
      .then(prompt)
      .then(settle)
      .expect(lastReceipt(s, "c1") == RQueued)
      .then(sendCompletions)
      .then(persist)
      .expect(lastReceipt(s, "c1") == RDelivered and wakes(s, "c1") == 1 and s.cur == "Y")

  // The same for a notice from an RPC child. Its retained entry lives on X.
  run noticeSurvivesBranchMoveTest =
    init
      .then(notice)
      .then(navigate)
      .then(prompt)
      .then(settle)
      .then(sendGuidance)
      .then(persist)
      .expect(lastReceipt(s, "n1") == RDelivered and wakes(s, "n1") == 1)

  // #373. A completion delivered on X stays delivered on Y. Offering it again is a duplicate.
  run deliveredWakeStaysSettledOnOtherBranchTest =
    init
      .then(offer)
      .then(sendCompletions)
      .then(persist)
      .then(settle)
      .then(navigate)
      .then(prompt)
      .then(settle)
      .then(offer)
      .then(refused(canDispatchCompletions(s)))
      .expect(wakes(s, "c1") == 1 and lastReceipt(s, "c1") == RDelivered)

  // A guidance wake delivered on X is not sent again on Y while the request still waits.
  run guidanceWakeNotRepeatedOnOtherBranchTest =
    init
      .then(request("r1"))
      .expect(lastReceipt(s, "g1") == RQueued)
      .then(sendGuidance)
      .then(persist)
      .then(settle)
      .then(navigate)
      .then(prompt)
      .then(settle)
      .then(refused(canDispatchGuidance(s)))
      .expect(wakes(s, "g1") == 1 and live(s, "r1"))
      .then(reply("r1", "a"))
      .expect(s.waits.get("r1") == GotAnswer("a"))

  // ---------------------------------------------------------------- Guidance
  // A reply reaches the waiter once. The same reply again is accepted with no effect. Another
  // reply is refused. The wake of the answered request is consumed if it was not sent yet.
  run replyIsIdempotentTest =
    init
      .then(request("r1"))
      .then(reply("r1", "a"))
      .expect(s.waits.get("r1") == GotAnswer("a") and rec(s, "r1").rev == 2)
      .expect(lastReceipt(s, "g1") == RConsumed)
      .then(reply("r1", "a"))
      .expect(s.out == "ok" and rec(s, "r1").rev == 2)
      .then(reply("r1", "b"))
      .expect(s.out == "refused" and s.waits.get("r1") == GotAnswer("a"))

  // An exact retry of a reply stays accepted after the owner reloaded.
  run replyRetryAfterReloadTest =
    init
      .then(request("r1"))
      .then(reply("r1", "a"))
      .then(move("reload", canReload(s), doReload(s)))
      .then(reply("r1", "a"))
      .expect(s.out == "ok" and rec(s, "r1").status == Answered)
      .then(reply("r1", "b"))
      .expect(s.out == "refused")

  // A human question goes up to R on its own. A model reply is refused. R's answer comes down.
  run humanQuestionGoesUpTest =
    init
      .then(request("r2"))
      .expect(upRec(s, "u2").status == Pending and rec(s, "r2").fwd)
      .expect(lastReceipt(s, "g1") == RNone)
      .then(reply("r2", "a"))
      .expect(s.out == "refused")
      .then(upReply("u2"))
      .expect(s.waits.get("r2") == GotAnswer("fwd") and safety)

  // C escalates r1. R's answer settles r1 and reaches the worker.
  run escalationAnsweredTest =
    init
      .then(request("r1"))
      .then(escalate)
      .expect(rec(s, "r1").fwd and upRec(s, "u1").status == Pending)
      .then(upReply("u1"))
      .expect(rec(s, "r1").reply == "fwd" and s.waits.get("r1") == GotAnswer("fwd"))

  // An aborted escalation clears the link. r1 still waits and C can answer it itself.
  run abortedEscalationClearsLinkTest =
    init
      .then(request("r1"))
      .then(escalate)
      .then(escalateAbort)
      .expect(upRec(s, "u1").status == Cancelled and not(rec(s, "r1").fwd))
      .expect(rec(s, "r1").status == Pending and forwardConsistent)
      .then(reply("r1", "a"))
      .expect(s.waits.get("r1") == GotAnswer("a"))

  // A direct reply while an escalation is in flight cancels R's record.
  run replyDuringEscalationCancelsUpstreamTest =
    init
      .then(request("r1"))
      .then(escalate)
      .then(reply("r1", "b"))
      .expect(upRec(s, "u1").status == Cancelled and s.waits.get("r1") == GotAnswer("b"))

  // The worker gives up, or its connection dies. Both end the record and R's copy.
  run workerCancelAndDropTest =
    init
      .then(request("r1"))
      .then(cancel("r1"))
      .expect(rec(s, "r1").status == Cancelled and s.waits.get("r1") == GotError)
      .then(request("r2"))
      .then(drop("r2"))
      .expect(rec(s, "r2").status == Unavailable and upRec(s, "u2").status == Cancelled)

  // The owner crashes. The worker gets an error at once. The restarted owner reports the
  // record unavailable, retires its wake, and refuses a late reply.
  run ownerRestartReportsUnavailableTest =
    init
      .then(request("r1"))
      .then(request("r2"))
      .then(move("crash", canCrash(s), doCrash(s)))
      .expect(s.waits.get("r1") == GotError and upRec(s, "u2").status == Unavailable)
      .then(move("restart", canRestart(s), doRestart(s)))
      .expect(rec(s, "r1").status == Unavailable and lastReceipt(s, "g1") == RConsumed)
      .then(reply("r1", "a"))
      .expect(s.out == "refused" and recoverable)

  // A reload keeps Pi's queue. A notice in flight is acknowledged after the reload. A guidance
  // wake whose request the reload ended is consumed, and its late message changes nothing.
  run reloadKeepsPiQueueTest =
    init
      .then(request("r1"))
      .then(notice)
      .then(sendGuidance)
      .expect(s.inPi == Set("g1", "n1"))
      .then(move("reload", canReload(s), doReload(s)))
      .expect(s.inPi == Set("g1", "n1") and lastReceipt(s, "g1") == RConsumed)
      .then(persist)
      .expect(lastReceipt(s, "n1") == RDelivered and lastReceipt(s, "g1") == RConsumed)
      .expect(wakes(s, "g1") == 1 and safety)

  // A new attempt cancels the old attempt's requests. The old worker can't ask again.
  run replacementCancelsRequestsTest =
    init
      .then(request("r1"))
      .then(replace)
      .expect(rec(s, "r1").status == Cancelled and s.waits.get("r1") == GotError)
      .then(refused(canRequest(s, "r2")))

  // After a restart the worker names a stale owner epoch and its request is refused. Two
  // overlapping rebinds carry the same token, so whichever arrives last, the worker can ask.
  run overlappingRebindsKeepWorkerReachableTest =
    init
      .then(move("crash", canCrash(s), doCrash(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(rebind)
      .then(rebind)
      .expect(s.rebinds == Set(2) and s.tokens == Set(2))
      .then(applyRebind(2))
      .expect(workerCanReach)
      .then(request("r1"))
      .expect(s.out == "ok" and live(s, "r1"))

  // A request with a stale binding fails at once instead of waiting.
  run staleBindingFailsFastTest =
    init
      .then(move("reload", canReload(s), doReload(s)))
      .then(request("r1"))
      .expect(s.out == "refused" and s.waits.get("r1") == GotError)
      .expect(rec(s, "r1").status == RecNone)
}
