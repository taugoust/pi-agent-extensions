// A lifecycle task is a system worker. Choices here are intentionally visible, not repairs
// to the lifecycle model. See DISAGREEMENTS.md for the edges that the system does not allow.
module lifecycleRefinement {
  import lifecycle as lc from "../../lifecycle/lifecycle"
  import state.Root from "../../lifecycle/state"
  import state.ByAttempt from "../../lifecycle/state"
  import state as ls from "../../lifecycle/state"
  import queries as q from "../../lifecycle/queries"
  import attempts as a from "../../lifecycle/attempts"
  import goals as g from "../../lifecycle/goals"
  import worktrees as tr from "../../lifecycle/worktrees"
  import systemState as sys from "../systemState"
  import refinementStep as rs from "./step"

  pure def worker(t: str): str = if (t == "t1") "w1" else if (t == "t2") "w2" else "w3"
  pure def task(w: str): str = if (w == "w1") "t1" else if (w == "w2") "t2" else "t3"
  pure def owner(o: ls::Owner): str = match o {
    | Root => sys::ROOT
    | ByAttempt(a) => worker(a._1)
  }

  pure def ended(x: ls::Attempt): sys::Phase =
    if (x.outcome == ls::Cancelled) sys::Cancelled
    else if (x.outcome == ls::Lost) sys::Lost
    else sys::Finished

  // Manager phase, not process ground truth. A crash becomes visible at observeDeath.
  // Idle and shutting-down workers with live dependents are Waiting, not Finished.
  // A Running turn remains Running even when it owns jobs or children.
  pure def phase(s: ls::S, a: ls::AttemptId): sys::Phase = {
    val x = q::att(s, a)
    if (x.phase == ls::Pending or x.phase == ls::Starting) sys::Launching
    else if (x.phase == ls::Running) sys::Running
    // Active coordinators may wait for a PR or deadline, even with no bounded dependents.
    else if (x.phase == ls::Idle and a._1 == "t1" and s.goal.status == ls::GoalActive)
      sys::Waiting
    else if (x.phase == ls::Reaped) sys::Reaped
    else if (q::runningJobsOf(s, ls::ByAttempt(a)).size() > 0
      or q::children(s, a).exists(c => q::isLive(s, c))) sys::Waiting
    else ended(x)
  }

  // Delivered is successful. Partial, Blocked, Failed and NoEffect are unsuccessful endings.
  // Cancelled and Lost are phases, so their system outcome remains NoOutcome.
  pure def outcome(x: ls::Attempt): sys::Outcome =
    if (x.outcome == ls::Delivered) sys::Completed
    else if (Set(ls::Partial, ls::Blocked, ls::Failed, ls::NoEffect).contains(x.outcome))
      sys::Failed
    else sys::NoOutcome

  // One entity per creator, not one copy per worker. Lifecycle w1 maps to creator slot w1,
  // and lifecycle w2 to creator slot w3. t2 uses w1 without ever becoming its owner.
  // Users are retained task assignments until reap, not low-level attachment handles.
  // Abandon can detach its handle early, but the ended task still retains its checkout.
  // Removing still has a checkout. Only a merged PR covering the tip means merged.
  pure def tree(s: ls::S, t: str): sys::Tree = {
    val checkout = q::tree(s, ls::treeOf(t))
    if (not(ls::createsTree(t)) or not(Set(ls::Ready, ls::Removing).contains(checkout.phase)))
      sys::NO_TREE
    else {
      present: true, dirty: checkout.dirty,
      users: ls::TASKS.filter(u => ls::treeOf(u) == ls::treeOf(t)
        and q::latest(s, u) > 0 and q::phaseOf(s, (u, q::latest(s, u))) != ls::Reaped)
        .map(u => worker(u)),
      merged: ls::PRS.exists(p => ls::treeOfPr(p) == ls::treeOf(t)
        and s.prs.get(p).state == ls::PrMerged and s.prs.get(p).head >= checkout.tip),
    }
  }

  // A saved Goal has no system coordinator until t1 exists. Thereafter map its status
  // literally. Blocked and Limited are paused. Cleared means no Goal, not completed work.
  // An intent holding a Pending, Starting or first Running coordinator means Active.
  // System Active includes should-run while launch is in flight, before registry commit.
  pure def goal(s: ls::S): sys::GoalPhase =
    if (s.goal.status == ls::GoalActive or (s.goal.intent != ls::NoIntent
      and q::intentFor(s, q::latest(s, "t1"))
      and Set(ls::Pending, ls::Starting, ls::Running).contains(
        q::phaseOf(s, ("t1", q::latest(s, "t1")))))) sys::Active
    else if (s.goal.status == ls::GoalComplete) sys::Complete
    else if (Set(ls::GoalPaused, ls::GoalBlocked, ls::GoalLimited).contains(s.goal.status))
      sys::Paused
    else sys::NoGoal

  pure def abstractWorker(s: ls::S, t: str): sys::Worker = {
    val n = q::latest(s, t)
    val a = (t, n)
    val x = q::att(s, a)
    // Missing tasks remain Unborn. The latest attempt is the task's current system worker.
    if (n == 0) sys::UNBORN
    else sys::UNBORN.with("phase", phase(s, a))
      .with("parent", if (ls::parentTask(t) == "") sys::ROOT else worker(ls::parentTask(t)))
      .with("outcome", outcome(x))
      .with("delivered", x.runNo > 0 and x.notified == x.runNo)
      // Pane tracks the retained attempt, not proc. Pending has a logical launching pane.
      .with("pane", x.phase != ls::Reaped)
      .with("goal", if (t == "t1") goal(s) else sys::NoGoal)
      // Legacy user override is an explicit force. Never invent force for normal completion.
      .with("goalForced", t == "t1" and s.goal.status == ls::GoalComplete and s.goal.override)
  }

  pure def abstractJob(x: ls::Job): sys::Job = {
    val p = if (x.phase == ls::NoJob) sys::NoJob
      else if (x.phase == ls::JobRunning) sys::JobRunning
      else if (x.phase == ls::JobReaped) sys::JobReaped else sys::JobEnded
    // Completion notification is the closest lifecycle observation to reading the result.
    { phase: p, owner: owner(x.owner), read: x.notified,
      pane: Set(sys::JobRunning, sys::JobEnded).contains(p) }
  }

  pure def abs(s: ls::S): sys::S = rs::view({
    workers: sys::WORKERS.mapBy(w => abstractWorker(s, task(w))),
    jobs: ls::JOBS.mapBy(j => abstractJob(s.jobs.get(j))),
    trees: sys::TREES.mapBy(id => tree(s, task(id))),
    headless: sys::NO_HEADLESS_SERVICE,
  })

  var before: ls::S
  // Observation variables let the runner inspect EVERY edge, including known disagreements,
  // rather than stopping at the first one and hiding everything after it.
  var allowed: bool
  var observed: bool
  var abstractBefore: sys::S
  var abstractAfter: sys::S

  action init = all {
    lc::init, before' = ls::initialState, allowed' = true, observed' = true,
    abstractBefore' = abs(ls::initialState), abstractAfter' = abs(ls::initialState),
  }

  // Sequential composition takes exactly one lifecycle step, then records its observation.
  // The second action stutters lifecycle state and preserves the ghost before value.
  action capture = all {
    before' = lc::s, allowed' = true, observed' = false,
    abstractBefore' = abs(lc::s), abstractAfter' = abs(lc::s),
  }
  action snapshot = all {
    lc::s' = lc::s, lc::last' = lc::last, before' = before,
    allowed' = rs::lifecycleStepAllowed(abs(before), abs(lc::s)), observed' = true,
    abstractBefore' = abs(before), abstractAfter' = abs(lc::s),
  }

  // Reachable, guarded prefixes focus walks on deep behavior without fabricating states.
  action recordMove(name: str, guard: bool, after: ls::S): bool =
    all { lc::move(name, guard, after), capture }

  action coordinatorInit = init
    .then(recordMove("goalCreate", g::canCreate(lc::s), g::doCreate(lc::s))).then(snapshot)
    .then(recordMove("goalStart", g::canStart(lc::s), g::doWriteIntent(lc::s))).then(snapshot)
    .then(recordMove("launch", a::canLaunch(lc::s, "t1", ls::Root),
      a::doLaunch(lc::s, "t1", ls::Root))).then(snapshot)
    .then(recordMove("prepareDone", tr::canPrepareDone(lc::s, "w1"),
      tr::doPrepareDone(lc::s, "w1"))).then(snapshot)
    .then(recordMove("commit", a::canCommit(lc::s, ("t1", 1)),
      a::doCommit(lc::s, ("t1", 1)))).then(snapshot)
    .then(recordMove("releaseGate", a::canReleaseGate(lc::s, ("t1", 1)),
      a::doReleaseGate(lc::s, ("t1", 1)))).then(snapshot)
    .then(recordMove("firstPrompt", a::canFirstPrompt(lc::s, ("t1", 1)),
      a::doFirstPrompt(lc::s, ("t1", 1)))).then(snapshot)
    .then(recordMove("goalCommitLaunch", g::canCommitLaunch(lc::s),
      g::doCommitLaunch(lc::s))).then(snapshot)

  action workerInit = init
    .then(recordMove("launch", a::canLaunch(lc::s, "t3", ls::Root),
      a::doLaunch(lc::s, "t3", ls::Root))).then(snapshot)
    .then(recordMove("prepareDone", tr::canPrepareDone(lc::s, "w2"),
      tr::doPrepareDone(lc::s, "w2"))).then(snapshot)
    .then(recordMove("commit", a::canCommit(lc::s, ("t3", 1)),
      a::doCommit(lc::s, ("t3", 1)))).then(snapshot)
    .then(recordMove("releaseGate", a::canReleaseGate(lc::s, ("t3", 1)),
      a::doReleaseGate(lc::s, ("t3", 1)))).then(snapshot)
    .then(recordMove("firstPrompt", a::canFirstPrompt(lc::s, ("t3", 1)),
      a::doFirstPrompt(lc::s, ("t3", 1)))).then(snapshot)

  // Quint's then rejects a deadlocked first action. An explicit stutter keeps finite
  // lifecycle deadlocks observable without inventing a lifecycle move.
  action idle = all { lc::s' = lc::s, lc::last' = "stutter" }
  action step = all { any { lc::step, idle }, capture }.then(snapshot)
  action goalFocus = all { any { lc::goalFocus, idle }, capture }.then(snapshot)
  action treeCalm = all { any { lc::treeStepCalm, idle }, capture }.then(snapshot)
  action jobCalm = all { any { lc::jobStepCalm, idle }, capture }.then(snapshot)
  action attemptFocus = all { any { lc::attemptStepFocus, idle }, capture }.then(snapshot)

  // This is the unqualified refinement invariant. The runner classifies every false edge.
  val refinement = rs::lifecycleStepAllowed(abs(before), abs(lc::s))
  val observationAccurate = observed implies (allowed == refinement)
}
