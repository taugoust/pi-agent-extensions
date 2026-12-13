// The reference model of message delivery between processes: the quiet-state hub of a
// coordinator session and the guidance brokers of a worker, its coordinator C and C's parent R.
//
// One state variable holds everything (state.qnt). Each step is one guarded move from hub.qnt,
// broker.qnt or process.qnt. After every move the hub catches up with the broker (`norm`).
//
// Checks:
//   invariants   safety rules that must hold in every reachable state (`safety`)
//   recoverable  the progress procedure settles every wake and ends every wait (`recoverable`)
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module delivery {
  import state.* from "./state"
  import hub.* from "./hub"
  import broker.* from "./broker"
  import process.* from "./process"
  import recovery.* from "./recovery"

  var s: S
  // The last move, for witnesses and for reading traces.
  var last: str
  // What the last move acted on.
  var arg: Arg

  action init = all { s' = initialState, last' = "init", arg' = noArg }

  action move(name: str, guard: bool, after: S): bool =
    all { guard, s' = norm(after), last' = name, arg' = noArg }

  action moveArg(name: str, a: Arg, guard: bool, after: S): bool =
    all { guard, s' = norm(after), last' = name, arg' = a }

  // ---------------------------------------------------------------- Process
  action crash = move("crash", canCrash(s), doCrash(s))
  action restart = move("restart", canRestart(s), doRestart(s))
  action reload = move("reload", canReload(s), doReload(s))
  action processMove = any { crash, restart, reload }

  // ---------------------------------------------------------------- Hub
  action hubMove = any {
    move("offer", canOffer(s), doOffer(s)),
    move("offerFails", canOfferFails(s), doOfferFails(s)),
    move("notice", canNotice(s), doNotice(s)),
    move("consume", canConsume(s), doConsume(s)),
    move("dispatchCompletions", canDispatchCompletions(s), doDispatchCompletions(s)),
    move("dispatchGuidance", canDispatchGuidance(s), doDispatchGuidance(s)),
    move("persist", canPersist(s), doPersist(s)),
    move("redeliver", canRedeliver(s), doRedeliver(s)),
    move("settle", canSettle(s), doSettle(s)),
    move("prompt", canPrompt(s), doPrompt(s)),
    move("navigate", canNavigate(s), doNavigate(s)),
    move("hold", canHold(s), doHold(s)),
    move("release", canRelease(s), doRelease(s)),
  }

  // Delivery of guidance wakes without the completion producer.
  action wakeMove = any {
    move("dispatchGuidance", canDispatchGuidance(s), doDispatchGuidance(s)),
    move("persist", canPersist(s), doPersist(s)),
    move("redeliver", canRedeliver(s), doRedeliver(s)),
    move("settle", canSettle(s), doSettle(s)),
    move("prompt", canPrompt(s), doPrompt(s)),
    move("navigate", canNavigate(s), doNavigate(s)),
  }

  // ---------------------------------------------------------------- Broker
  action brokerMove = {
    nondet r = REQUESTS.oneOf()
    nondet id = REPLY_IDS.oneOf()
    nondet u = UPSTREAM.oneOf()
    nondet t = 1.to(MAX_TOKEN).oneOf()
    any {
      moveArg("request", noArg.with("r", r), canRequest(s, r), doRequest(s, r)),
      moveArg("reply", noArg.with("r", r).with("id", id), canReply(s, r), doReply(s, r, id)),
      moveArg("cancel", noArg.with("r", r), canCancel(s, r), doCancel(s, r)),
      moveArg("drop", noArg.with("r", r), canDrop(s, r), doDrop(s, r)),
      move("escalate", canEscalate(s), doEscalate(s)),
      move("escalateAbort", canEscalateAbort(s), doEscalateAbort(s)),
      moveArg("upReply", noArg.with("u", u), canUpReply(s, u), doUpReply(s, u)),
      move("replace", canReplace(s), doReplace(s)),
      move("rebind", canRebind(s), doRebind(s)),
      moveArg("applyRebind", noArg.with("t", t), canApplyRebind(s, t), doApplyRebind(s, t)),
    }
  }

  action step = any { processMove, hubMove, brokerMove }

  // The hub without branch moves, and the broker without rebinds. Each leaves out the move
  // behind a known mismatch, so its traces reach past it.
  action trunkMove = any {
    move("offer", canOffer(s), doOffer(s)),
    move("offerFails", canOfferFails(s), doOfferFails(s)),
    move("notice", canNotice(s), doNotice(s)),
    move("consume", canConsume(s), doConsume(s)),
    move("dispatchCompletions", canDispatchCompletions(s), doDispatchCompletions(s)),
    move("dispatchGuidance", canDispatchGuidance(s), doDispatchGuidance(s)),
    move("persist", canPersist(s), doPersist(s)),
    move("redeliver", canRedeliver(s), doRedeliver(s)),
    move("settle", canSettle(s), doSettle(s)),
    move("prompt", canPrompt(s), doPrompt(s)),
    move("hold", canHold(s), doHold(s)),
    move("release", canRelease(s), doRelease(s)),
  }

  action steadyMove = {
    nondet r = REQUESTS.oneOf()
    nondet id = REPLY_IDS.oneOf()
    nondet u = UPSTREAM.oneOf()
    any {
      moveArg("request", noArg.with("r", r), canRequest(s, r), doRequest(s, r)),
      moveArg("reply", noArg.with("r", r).with("id", id), canReply(s, r), doReply(s, r, id)),
      moveArg("cancel", noArg.with("r", r), canCancel(s, r), doCancel(s, r)),
      moveArg("drop", noArg.with("r", r), canDrop(s, r), doDrop(s, r)),
      move("escalate", canEscalate(s), doEscalate(s)),
      moveArg("upReply", noArg.with("u", u), canUpReply(s, u), doUpReply(s, u)),
      move("replace", canReplace(s), doReplace(s)),
    }
  }

  // Focused steps for differential testing (diff/). Each spends its trace length on one part.
  action hubStep = any { processMove, hubMove }
  action brokerStep = any { processMove, brokerMove }
  action guidanceStep = any { processMove, wakeMove, brokerMove }
  action hubTrunkStep = any { processMove, trunkMove }
  // Guidance wakes on one branch, without reloads.
  action steadyWakeMove = any {
    move("dispatchGuidance", canDispatchGuidance(s), doDispatchGuidance(s)),
    move("persist", canPersist(s), doPersist(s)),
    move("redeliver", canRedeliver(s), doRedeliver(s)),
    move("settle", canSettle(s), doSettle(s)),
    move("prompt", canPrompt(s), doPrompt(s)),
  }
  action brokerSteadyStep = any { crash, restart, steadyMove, steadyWakeMove }

  // ================================================================ Safety
  // Wakes ------------------------------------------------------------------
  // The agent is woken at most once per wake, across reloads, restarts and branches.
  val atMostOnce = WAKES.forall(k => wakes(s, k) <= 1)

  // A wake counts as delivered only when a persisted message carries it.
  val deliveredHasMessage =
    WAKES.forall(k => lastReceipt(s, k) == RDelivered implies messageCount(s, k) >= 1)

  // A settled wake is never queued or dispatched again.
  val settledStaysSettled = WAKES.forall(k => not(reopened(s, k)))

  // While the process runs, a dispatching wake is in Pi's queue or already persisted.
  val dispatchingInFlight = s.up implies WAKES.forall(k =>
    lastReceipt(s, k) == RDispatching implies s.inPi.contains(k) or messageCount(s, k) >= 1)

  // Pi only holds wakes the hub is dispatching or that ended while in flight.
  val piHoldsDispatched = s.inPi.forall(k => lastReceipt(s, k) != RQueued)

  // A live guidance request always has a wake that is queued, in flight or delivered.
  val liveRequestWoken = live(s, "r1") implies
    Set(RQueued, RDispatching, RDelivered).contains(lastReceipt(s, "g1"))

  // A queued guidance wake belongs to a request C can still answer. An ended request's wake is
  // consumed, so it never wakes the agent for nothing.
  val queuedRequestIsLive = s.up implies (lastReceipt(s, "g1") == RQueued implies live(s, "r1"))

  // Guidance --------------------------------------------------------------------
  // An answered record reached its worker, with the answer of its receipt.
  val answeredReachesWaiter =
    REQUESTS.forall(r =>
      rec(s, r).status == Answered implies s.waits.get(r) == GotAnswer(rec(s, r).reply))

  // A worker holds an answer only from an answered record.
  val answerHasReceipt = REQUESTS.forall(r => match s.waits.get(r) {
    | GotAnswer(id) => rec(s, r).status == Answered and rec(s, r).reply == id
    | _ => true
  })

  // A waiting worker always has a live record that C can answer, so it never waits on nothing.
  val waitingIsLive = REQUESTS.forall(r => waiting(s, r) implies live(s, r))

  // A running owner never lists a pending record from an earlier epoch. Nobody could answer it.
  val pendingIsCurrent = s.up implies REQUESTS.forall(r =>
    rec(s, r).status == Pending implies rec(s, r).epoch == s.epoch)

  // A pending record of the current epoch has its worker on the socket.
  val pendingHasWaiter = s.up implies REQUESTS.forall(r =>
    rec(s, r).status == Pending and rec(s, r).epoch == s.epoch implies waiting(s, r))

  // A record that links an escalation has it pending at R, and R's record has a live origin.
  val forwardConsistent = and {
    REQUESTS.forall(r => live(s, r) and rec(s, r).fwd
      implies upRec(s, upOf(r)).status == Pending),
    UPSTREAM.forall(u => upRec(s, u).status == Pending implies live(s, requestOf(u))),
  }

  // A worker with a current binding and no rebind on the way can reach its owner.
  val workerCanReach = and { s.up, s.attempt == 1, s.rebinds == Set(), s.wepoch == s.epoch }
    implies s.tokens.contains(s.wtok)

  // Revisions only grow, and a terminal record has moved past revision 1.
  val terminalHasRevision = REQUESTS.forall(r =>
    Set(Answered, Cancelled, Unavailable).contains(rec(s, r).status) implies rec(s, r).rev >= 2)

  val safety = and {
    atMostOnce, deliveredHasMessage, settledStaysSettled, dispatchingInFlight,
    piHoldsDispatched, liveRequestWoken, queuedRequestIsLive, answeredReachesWaiter,
    answerHasReceipt, waitingIsLive, pendingIsCurrent, pendingHasWaiter, forwardConsistent,
    workerCanReach, terminalHasRevision,
  }

  // ================================================================ Progress
  val recoverable = done(drain(s))

  // ================================================================ Witnesses
  val w_completionDelivered = not(lastReceipt(s, "c1") == RDelivered)
  val w_guidanceDelivered = not(lastReceipt(s, "g1") == RDelivered)
  val w_noticeDelivered = not(lastReceipt(s, "n1") == RDelivered)
  val w_completionConsumed = not(lastReceipt(s, "c1") == RConsumed and wakes(s, "c1") == 0)
  val w_guidanceRetired = not(lastReceipt(s, "g1") == RConsumed)
  val w_redispatched = not(receiptCount(s, "c1", RDispatching) >= 2
    or receiptCount(s, "n1", RDispatching) >= 2)
  val w_queuedOnOtherBranch = not(s.cur == "Y" and lastReceipt(s, "c1") == RQueued
    and s.log.select(e => e.branch == "Y").length() == 0)
  val w_heldWhileQueued = not(s.held and lastReceipt(s, "c1") == RQueued and s.idle)
  val w_reloadInFlight = not(last == "reload" and s.inPi != Set())
  val w_answered = not(s.waits.get("r1") == GotAnswer("a"))
  val w_forwardAnswered = not(s.waits.get("r1") == GotAnswer("fwd"))
  val w_humanAnswered = not(s.waits.get("r2") == GotAnswer("fwd"))
  val w_cancelled = not(rec(s, "r1").status == Cancelled)
  val w_dropped = not(last == "drop")
  val w_unavailable = not(rec(s, "r1").status == Unavailable and last == "restart")
  val w_refused = not(last == "request" and s.out == "refused")
  val w_replaced = not(s.attempt == 2)
  val w_rebound = not(s.wtok > 1 and tokenValid(s))
  val w_escalationAborted =
    not(upRec(s, "u1").status == Cancelled and rec(s, "r1").status == Pending)

  // Rare states the differential test replays on purpose (diff/).
  // Pi lost a completion in a crash before it persisted it.
  val w_completionLost = not(not(s.up) and lastReceipt(s, "c1") == RDispatching
    and messageCount(s, "c1") == 0)
  // A notice that was on its way when Pi crashed is queued again by the restart.
  val w_noticeRequeued = not(last == "restart" and lastReceipt(s, "n1") == RQueued
    and receiptCount(s, "n1", RDispatching) >= 1)
  // The producer offers a completion whose result was already read.
  val w_offerAfterConsume = not(last == "offer" and lastReceipt(s, "c1") == RConsumed)
  // The worker gives up on a request C escalated, and R's copy is cancelled with it.
  val w_escalationEndedByWorker = not(Set("cancel", "drop").contains(last)
    and upRec(s, "u1").status == Cancelled and rec(s, "r1").fwd)
  // A reload ends a request the worker waits on.
  val w_reloadEndsRequest = not(last == "reload" and rec(s, "r1").status == Unavailable
    and rec(s, "r1").epoch == s.epoch - 1)
  // C repeats a reply after a reload.
  val w_replyRetryAfterReload = not(last == "reply" and s.out == "ok"
    and rec(s, "r1").status == Answered and rec(s, "r1").epoch < s.epoch)
  // Pi lost a guidance wake and the hub queued it again.
  val w_redelivered = not(last == "redeliver")
  // A human question waits at R while the guidance wake of r1 is on its way.
  val w_humanWithGuidanceWake = not(waiting(s, "r2") and lastReceipt(s, "g1") == RDispatching)
}
