// The saved Goal g1 and its coordinator attempts of task t1.
//
// The Goal and the subagent layer talk through two fields only: the attempt number the Goal
// records, and the launch intent it writes before launching. Every other question goes
// through queries.qnt (goalHolds, goalLeft).
//
//   (none) ─create─▶ Paused ─start/resume─▶ intent ─launch, first prompt, commit─▶ Active
//   Active ─pause─▶ Paused     Active ─block─▶ Blocked     Active ─budget─▶ Limited
//   Active ─complete (gates)─▶ Complete     stopped ─user complete─▶ Complete
//   stopped ─clear─▶ Cleared
//
// A session's own Goal is the same machine without an attempt, so it isn't modelled apart.
module goals {
  import state.* from "./state"
  import queries.* from "./queries"
  import attempts.* from "./attempts"

  pure def setGoal(s: S, g: Goal): S = s.with("goal", g)

  pure val STOPPED_STATUSES = Set(GoalPaused, GoalBlocked, GoalLimited)

  // The recorded coordinator is running a turn.
  pure def coordinatorRunning(s: S): bool = {
    val a = recordedAttempt(s)
    s.goal.recorded > 0 and phaseOf(s, a) == Running and att(s, a).proc
  }

  pure def canCreate(s: S): bool = s.up and s.goal.status == GoalNone

  pure def doCreate(s: S): S = setGoal(s, s.goal.with("status", GoalPaused))

  // Start and resume write the intent first. The launch then runs in attempts.qnt and must
  // match the intent's number.
  pure def canStart(s: S): bool = and {
    s.up,
    s.goal.status == GoalPaused,
    s.goal.recorded == 0,
    s.goal.intent == NoIntent,
    not(hasLiveAttempt(s, "t1")),
    latest(s, "t1") < MAX_ATTEMPT,
  }

  // Resume needs the recorded attempt proven stopped. A live idle one resumes in place.
  pure def canResume(s: S): bool = and {
    s.up,
    STOPPED_STATUSES.contains(s.goal.status),
    s.goal.recorded > 0,
    s.goal.intent == NoIntent,
    isStopped(s, recordedAttempt(s)),
    not(hasLiveAttempt(s, "t1")),
    latest(s, "t1") < MAX_ATTEMPT,
  }

  pure def doWriteIntent(s: S): S =
    setGoal(s, s.goal.with("intent", LaunchIntent(latest(s, "t1") + 1))
      .with("preflightNoEffect", false).with("intentEpoch", s.epoch))

  // A deliberately failing launch preflight uses the same durable intent as Start. The harness
  // must clear it only after the preflight certifies that no attempt could have been created.
  pure def canPreflightStart(s: S): bool = canStart(s)

  pure def doPreflightStart(s: S): S = {
    val started = doWriteIntent(s)
    setGoal(started, started.goal.with("preflightNoEffect", true))
  }

  // The launched coordinator took its first prompt and is still alive. A coordinator that
  // died before commit must be observed and its intent reconciled, not made active.
  pure def canCommitLaunch(s: S): bool = match s.goal.intent {
    | NoIntent => false
    | LaunchIntent(n) =>
      s.up and s.goal.intentEpoch == s.epoch and phaseOf(s, ("t1", n)) == Running
        and att(s, ("t1", n)).proc
  }

  pure def doCommitLaunch(s: S): S = match s.goal.intent {
    | NoIntent => s
    | LaunchIntent(n) => setGoal(s, s.goal.with("status", GoalActive).with("recorded", n)
        .with("activation", s.goal.activation + 1).with("intent", NoIntent).with("waiting", false))
  }

  // An intent whose attempt is proven stopped is cleared. A created attempt stays recorded, so
  // Resume follows, not Start. An intent whose attempt was never created is cleared once the
  // epoch that wrote it is gone and so can't still be launching it. The Goal then stays where it
  // was, so Start or Resume can be tried again.
  pure def canReconcile(s: S): bool = match s.goal.intent {
    | NoIntent => false
    | LaunchIntent(n) =>
      s.up and (isStopped(s, ("t1", n))
        or (not(known(s, ("t1", n))) and s.goal.intentEpoch < s.epoch))
  }

  pure def doReconcile(s: S): S = match s.goal.intent {
    | NoIntent => s
    | LaunchIntent(n) => setGoal(s, s.goal.with("intent", NoIntent)
        .with("recorded", if (known(s, ("t1", n))) n else s.goal.recorded)
        .with("preflightNoEffect", false))
  }

  // A launch preflight can positively prove that no coordinator attempt was created. Clear the
  // intent in the same writer epoch so a corrected role/model can be retried immediately.
  pure def canNoEffect(s: S): bool = match s.goal.intent {
    | NoIntent => false
    | LaunchIntent(n) => s.up and s.goal.preflightNoEffect and not(known(s, ("t1", n)))
  }

  pure def doNoEffect(s: S): S =
    setGoal(s, s.goal.with("intent", NoIntent).with("preflightNoEffect", false))

  pure def canResumeLive(s: S): bool = and {
    s.up,
    STOPPED_STATUSES.contains(s.goal.status),
    s.goal.recorded > 0,
    s.goal.intent == NoIntent,
    phaseOf(s, recordedAttempt(s)) == Idle,
    att(s, recordedAttempt(s)).proc,
    isCurrent(s, recordedAttempt(s)),
    requestsOf(s, recordedAttempt(s)) == Set(),
  }

  pure def doResumeLive(s: S): S = {
    val s2 = setGoal(s, s.goal.with("status", GoalActive).with("waiting", false)
      .with("activation", s.goal.activation + 1))
    setAttempt(s2, recordedAttempt(s2), startRun(att(s2, recordedAttempt(s2))))
  }

  // Pause stops the run in the same step, so a paused Goal never has a running coordinator
  // that could still act for it.
  pure def canPause(s: S): bool = s.up and s.goal.status == GoalActive

  pure def endRun(s: S, o: Outcome): S =
    if (coordinatorRunning(s)) {
      val a = recordedAttempt(s)
      cancelJobsOf(dropRequestsOf(doSettle(s, a, o), a), ByAttempt(a))
    } else s

  pure def doPause(s: S): S =
    endRun(setGoal(s, s.goal.with("status", GoalPaused).with("waiting", false)),
      Cancelled)

  // Budget runs out. The run ends with a partial outcome.
  pure def canLimit(s: S): bool = s.goal.status == GoalActive

  pure def doLimit(s: S): S =
    endRun(setGoal(s, s.goal.with("status", GoalLimited).with("waiting", false)), Partial)

  // ---------------------------------------------------------------- Coordinator tools
  // Each tool call is one step that checks and changes the Goal together. Nothing is awaited
  // between the check and the change.

  pure def canProgress(s: S): bool =
    s.goal.status == GoalActive and coordinatorRunning(s) and not(s.goal.tasksDone)

  pure def doProgress(s: S): S = setGoal(s, s.goal.with("tasksDone", true))

  // goal_wait ends the turn. The coordinator stays alive and idle.
  pure def canWait(s: S): bool =
    s.goal.status == GoalActive and not(s.goal.waiting) and coordinatorRunning(s)
      and requestsOf(s, recordedAttempt(s)) == Set()

  pure def doWait(s: S): S = {
    val s2 = setGoal(s, s.goal.with("waiting", true))
    doSettle(s2, recordedAttempt(s2), Partial)
  }

  // A deadline or PR event wakes the coordinator in its own process.
  pure def canWake(s: S): bool = and {
    s.goal.status == GoalActive,
    s.goal.waiting,
    s.goal.recorded > 0,
    phaseOf(s, recordedAttempt(s)) == Idle,
    att(s, recordedAttempt(s)).proc,
    requestsOf(s, recordedAttempt(s)) == Set(),
  }

  pure def doWake(s: S): S = {
    val s2 = setGoal(s, s.goal.with("waiting", false))
    setAttempt(s2, recordedAttempt(s2), startRun(att(s2, recordedAttempt(s2))))
  }

  // A parent interrupt replaces only this coordinator turn. Goal ownership and status remain
  // intact, and startRun represents delivery of the replacement prompt.
  pure def canParentInterrupt(s: S): bool =
    s.goal.status == GoalActive and coordinatorRunning(s)

  pure def doParentInterrupt(s: S): S = {
    val a = recordedAttempt(s)
    setAttempt(s, a, startRun(att(s, a)))
  }

  pure def canBlock(s: S): bool = s.goal.status == GoalActive and coordinatorRunning(s)

  // goal_blocked and goal_complete end the turn, like pause, so the Goal never stops while
  // its coordinator still runs a turn for it.
  pure def doBlock(s: S): S =
    endRun(setGoal(s, s.goal.with("status", GoalBlocked).with("waiting", false)), Blocked)

  // The merge gate: every recorded PR merged with green CI.
  pure def prsMerged(s: S): bool =
    s.goal.prs.forall(p => s.prs.get(p).state == PrMerged and s.prs.get(p).green)

  // The worker gate: the coordinator left nothing running behind.
  pure def workersDone(s: S): bool = {
    val a = recordedAttempt(s)
    children(s, a).forall(c => phaseOf(s, c) == Reaped) and runningJobsOf(s, ByAttempt(a)) == Set()
  }

  pure def canComplete(s: S): bool = and {
    s.goal.status == GoalActive,
    not(s.goal.waiting),
    coordinatorRunning(s),
    s.goal.tasksDone,
    prsMerged(s),
    workersDone(s),
  }

  pure def doComplete(s: S): S = endRun(setGoal(s, s.goal.with("status", GoalComplete)), Delivered)

  // A PR the coordinator opened from its tree.
  pure def canRecordPr(s: S, p: str): bool = and {
    s.goal.status == GoalActive,
    coordinatorRunning(s),
    s.prs.get(p).state == PrOpen,
    not(s.goal.prs.contains(p)),
  }

  pure def doRecordPr(s: S, p: str): S = setGoal(s, s.goal.with("prs", s.goal.prs.union(Set(p))))

  // The coordinator may drop a PR only once it is closed. The user may drop any PR of a
  // stopped Goal. Dropping an open PR to pass the gate is not possible.
  pure def canDropPr(s: S, p: str): bool = and {
    s.goal.prs.contains(p),
    (s.prs.get(p).state == PrClosed and coordinatorRunning(s) and s.goal.status == GoalActive)
      or (s.up and STOPPED_STATUSES.contains(s.goal.status)),
  }

  pure def doDropPr(s: S, p: str): S = setGoal(s, s.goal.with("prs", s.goal.prs.exclude(Set(p))))

  // ---------------------------------------------------------------- User controls
  // The user completes a stopped Goal from the Work tab. It skips the gates on purpose.
  pure def canUserComplete(s: S): bool = and {
    s.up,
    STOPPED_STATUSES.contains(s.goal.status),
    s.goal.intent == NoIntent,
    not(coordinatorRunning(s)),
  }

  pure def doUserComplete(s: S): S =
    setGoal(s, s.goal.with("status", GoalComplete).with("override", true))

  pure def canClear(s: S): bool = canUserComplete(s)

  pure def doClear(s: S): S = setGoal(s, s.goal.with("status", GoalCleared))
}
