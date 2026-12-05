// The reference model of the worker launch commit protocol.
//
// One state variable holds everything (state.qnt). Each step is one guarded move from
// launch.qnt, or something the environment does: the parent crashes or restarts, a gate
// shell execs or times out, a worker boots, dispatches its prompt or dies.
//
// Checks:
//   invariants   safety rules that must hold in every reachable state (`safety`)
//   recoverable  the recovery procedure gets out of every reachable state (`recoverable`)
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module machine {
  import state.* from "./state"
  import launch.* from "./launch"
  import recovery.* from "./recovery"

  var s: S
  // The last move and the attempt it acted on, for witnesses and for reading traces.
  var last: str
  var arg: int

  action init = all { s' = initialState, last' = "init", arg' = 0 }

  action move(name: str, n: int, guard: bool, after: S): bool =
    all { guard, s' = after, last' = name, arg' = n }

  // Random runs pick the latest attempt most of the time, since only it can still run, and
  // let the moves that end a launch early happen in one step out of four. Neither changes
  // which states are reachable. It only lets runs reach deep states more often.
  action step = {
    nondet k = 1.to(2 * MAX_ATTEMPT).oneOf()
    nondet coin = 1.to(4).oneOf()
    val n = if (k <= MAX_ATTEMPT) k else latest(s)
    val rare = coin == 1
    any {
      // ---------------------------------------------------------- Environment
      // The last epoch never crashes, so every run ends with a parent that can clean up.
      move("parentCrash", 0, rare and s.up and s.epoch < MAX_EPOCH, doParentCrash(s)),
      move("parentRestart", 0, not(s.up) and s.epoch < MAX_EPOCH,
        s.with("up", true).with("epoch", s.epoch + 1)),
      move("gateExec", n, canGateExec(s, n), doGateExec(s, n)),
      move("gateTimeout", n, rare and canGateTimeout(s, n), doGateTimeout(s, n)),
      move("boot", n, canBoot(s, n), doBoot(s, n)),
      move("dispatch", n, canDispatch(s, n), doDispatch(s, n)),
      move("workerDie", n, rare and canWorkerDie(s, n), doWorkerDie(s, n)),
      // ---------------------------------------------------------- Parent
      move("begin", latest(s) + 1, canBegin(s), doBegin(s)),
      move("lock", n, canLock(s, n), doLock(s, n)),
      move("session", n, canSession(s, n), doSession(s, n)),
      move("intent", n, canIntent(s, n), doIntent(s, n)),
      move("pane", n, canPane(s, n), doPane(s, n)),
      move("manifest", n, canManifest(s, n), doManifest(s, n)),
      move("claim", n, canClaim(s, n), doClaim(s, n)),
      move("release", n, canRelease(s, n), doRelease(s, n)),
      move("prompt", n, canPrompt(s, n), doPrompt(s, n)),
      move("confirm", n, canConfirm(s, n), doConfirm(s, n)),
      move("fail", n, rare and canFail(s, n), doFail(s, n)),
      move("stopFailed", n, canStopFailed(s, n), doStopFailed(s, n)),
      move("adopt", n, canAdopt(s, n), doAdopt(s, n)),
    }
  }

  // ================================================================ Safety
  pure def attsOf(x: S): Set[Att] = x.atts.keys().map(n => x.atts.get(n))

  // No process outlives a failed launch. A gate or Pi runs only for a tracked attempt.
  val noOrphanProcess = attsOf(s).forall(a => procAlive(a) implies a.rec != RecFailed)

  // Pi runs only after the commit point.
  val execNeedsCommit = attsOf(s).forall(a => a.pane == PaneWorker implies a.ready)

  // The commit point comes after the manifest and the name claim.
  val readyNeedsCommit = s.atts.keys().forall(n =>
    att(s, n).ready implies att(s, n).manifest and s.name >= n)

  // The launcher writes its files in order.
  val commitOrder = attsOf(s).forall(a => and {
    a.session implies a.lock,
    a.intent implies a.session,
    a.paneMade implies a.intent,
    a.manifest implies a.paneMade,
  })

  // The first prompt is dispatched at most once in an attempt.
  val deliveredOnce = attsOf(s).forall(a => a.deliveries <= 1)

  // The task text reaches at most one attempt. Later attempts continue its session.
  val taskOnce = attsOf(s).filter(a => a.dispatched and a.prompt == PromptTask).size() <= 1

  // A continue prompt only reaches a session that holds the task.
  val continueHasTask =
    attsOf(s).forall(a => a.dispatched and a.prompt == PromptContinue implies a.sessionTask)

  // Started means the prompt reached a turn.
  val startedMeansDelivered = attsOf(s).forall(a => a.started implies a.dispatched)

  // A no-effect attempt never ran a turn and runs nothing.
  val noEffectMeansNothing = attsOf(s).forall(a =>
    a.noEffect implies not(a.dispatched) and not(procAlive(a)) and a.rec == RecFailed)

  // A failed launch is decided: it either took the task or provably did nothing.
  val failedIsDecided =
    attsOf(s).forall(a => a.rec == RecFailed implies (a.started != a.noEffect))

  // A task never has two attempts that may run, and only its latest attempt may run.
  val oneLive = ATTEMPTS.filter(n => live(s, n)).size() <= 1

  val liveIsLatest = ATTEMPTS.forall(n => live(s, n) implies n == latest(s))

  val safety = and {
    noOrphanProcess, execNeedsCommit, readyNeedsCommit, commitOrder, deliveredOnce, taskOnce,
    continueHasTask, startedMeansDelivered, noEffectMeansNothing, failedIsDecided, oneLive,
    liveIsLatest,
  }

  // ================================================================ Recoverability
  val recoverable = clean(recover(s))

  // ================================================================ Witnesses
  val w_started = not(attsOf(s).exists(a => a.rec == RecStarted))
  val w_noEffectAfterManifest = not(attsOf(s).exists(a => a.noEffect and a.manifest))
  val w_noEffectAfterRelease = not(attsOf(s).exists(a => a.noEffect and a.ready))
  val w_continued = not(attsOf(s).exists(a => a.dispatched and a.prompt == PromptContinue))
  val w_relaunchedTask = not(s.atts.keys().exists(n =>
    n > 1 and att(s, n).dispatched and att(s, n).prompt == PromptTask))
  val w_adopted = not(last == "adopt")
  val w_confirmedLater = not(s.atts.keys().exists(n =>
    last == "confirm" and att(s, n).rec == RecStarted and att(s, n).epoch < s.epoch))
  val w_startedFailed = not(attsOf(s).exists(a => a.rec == RecFailed and a.started))
  val w_gateTimeout = not(last == "gateTimeout")
  val w_queuedLost = not(attsOf(s).exists(a => a.queued and not(a.dispatched) and a.noEffect))
  // States the differential test needs for its probes. A parent restarts after a launcher
  // took the lock and wrote nothing else.
  val w_restartAfterLock = not(last == "parentRestart" and attsOf(s).exists(a =>
    a.rec == RecLaunching and a.lock and not(a.session)))
  // A restarted parent finds a launch whose worker runs but isn't ready yet.
  val w_restartUnbooted = not(s.up and attsOf(s).exists(a => and {
    a.rec == RecLaunching, a.epoch < s.epoch, a.pane == PaneWorker, not(a.booted),
  }))
  // A launch fails after its commit point because its process died before the prompt.
  val w_failDeadStartup = not(last == "fail" and attsOf(s).exists(a => and {
    a.failing, a.ready, not(a.queued), a.epoch == s.epoch, not(procAlive(a)),
  }))
}
