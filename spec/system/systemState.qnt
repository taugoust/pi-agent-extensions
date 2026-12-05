// The system model's state and moves, as pure functions.
//
// This is the top-level model of the whole harness, written in the user's terms. It says what
// should happen, not how the code does it. The other models in spec/ describe single parts in
// much more detail. Where they disagree with this one, one of them is wrong.
//
// Actors:
//   the user         may do anything after confirming
//   a session        the root chat or a running worker. It launches workers, starts jobs, reads
//                    their output, cancels, resumes and reaps its own children
//   the harness      background moves nobody asks for: start, deliver, clean up
//   Paseo            shows agents in its pill and archives them through the harness
//   the environment  a process crashes, a job exits, a pull request merges
module systemState {
  // ---------------------------------------------------------------- Types
  type Phase =
    | Unborn     // not launched yet
    | Launching  // started, the process isn't running its first turn yet
    | Running    // in a turn
    | Waiting    // turn over, but it waits for its own jobs or children to finish
    | Finished   // ended on its own, with an outcome
    | Cancelled  // stopped by its parent or the user
    | Lost       // its process died
    | Reaped     // cleaned up. Its pane, jobs and Paseo agent are gone

  type Outcome = NoOutcome | Completed | Failed
  type JobPhase = NoJob | JobRunning | JobEnded | JobReaped
  type Agent = NoAgent | Shown | Archived
  type Pill = NotListed | Working | Done
  // Recovering: the coordinator crashed and the harness will resume it on its own.
  type GoalPhase = NoGoal | Active | Recovering | Paused | Complete

  // Creator-keyed tree entities survive their worker's reap. Users are retained assignments.
  type Tree = { present: bool, dirty: bool, merged: bool, owner: str, users: Set[str] }

  type Worker = {
    phase: Phase,
    parent: str,       // the session that launched it
    outcome: Outcome,
    delivered: bool,   // its parent has its final result
    keep: bool,        // its parent asked to keep it after the result
    pane: bool,        // its tmux pane exists
    agent: Agent,      // its Paseo agent
    pill: Pill,        // what Paseo's pill shows for it
    goal: GoalPhase,   // the Goal it coordinates, if any
    goalForced: bool,  // the Goal's completion explicitly bypassed its merge gate
    crashes: int,      // crash restarts since someone last resumed it
  }

  type Job = { phase: JobPhase, owner: str, read: bool, pane: bool }

  type S = { workers: str -> Worker, jobs: str -> Job, trees: str -> Tree }

  // ---------------------------------------------------------------- Sizes
  pure val ROOT = "root"
  pure val USER = "user"
  pure val WORKERS = Set("w1", "w2", "w3")
  // Separate namespace, with one creator slot per worker.
  pure val TREES = WORKERS
  pure val JOBS = Set("j1", "j2")
  pure val SESSIONS = WORKERS.union(Set(ROOT))
  // How often the harness restarts a crashed Goal coordinator before it gives up.
  pure val GOAL_RESTARTS = 2

  pure val NO_TREE: Tree = {
    present: false, dirty: false, merged: false, owner: ROOT, users: Set(),
  }
  pure val UNBORN = {
    phase: Unborn, parent: ROOT, outcome: NoOutcome, delivered: false, keep: false,
    pane: false, agent: NoAgent, pill: NotListed, goal: NoGoal, goalForced: false, crashes: 0,
  }
  pure val NO_JOB = { phase: NoJob, owner: ROOT, read: false, pane: false }

  pure val initialState: S = {
    workers: WORKERS.mapBy(_ => UNBORN),
    jobs: JOBS.mapBy(_ => NO_JOB),
    trees: TREES.mapBy(c => NO_TREE.with("owner", c)),
  }

  // ---------------------------------------------------------------- Queries
  pure def wk(s: S, id: str): Worker = s.workers.get(id)
  pure def job(s: S, id: str): Job = s.jobs.get(id)
  pure def tr(s: S, id: str): Tree = if (TREES.contains(id)) s.trees.get(id) else NO_TREE
  pure def treesOf(s: S, c: str): Set[str] =
    TREES.filter(id => tr(s, id).present and tr(s, id).users.contains(c))
  pure def treeBusy(s: S, id: str): bool =
    tr(s, id).users.exists(c => isAlive(wk(s, c).phase))

  pure def isAlive(p: Phase): bool = Set(Launching, Running, Waiting).contains(p)
  pure def isEnded(p: Phase): bool = Set(Finished, Cancelled, Lost).contains(p)
  pure def isPresent(p: Phase): bool = p != Unborn and p != Reaped

  // The root chat can always act. A worker acts only during a turn.
  pure def canAct(s: S, id: str): bool = id == ROOT or wk(s, id).phase == Running
  pure def sessionAlive(s: S, id: str): bool = id == ROOT or isAlive(wk(s, id).phase)
  pure def parentGone(s: S, id: str): bool = not(sessionAlive(s, wk(s, id).parent))

  pure def below(s: S, ids: Set[str]): Set[str] =
    WORKERS.filter(c => wk(s, c).phase != Unborn and ids.contains(wk(s, c).parent))

  // A worker and everything it launched. Three workers make the tree at most three deep.
  pure def subtree(s: S, id: str): Set[str] = {
    val d1 = below(s, Set(id))
    val d2 = below(s, d1)
    val d3 = below(s, d2)
    Set(id).union(d1).union(d2).union(d3)
  }

  pure def childrenOf(s: S, id: str): Set[str] = below(s, Set(id))
  pure def liveChildren(s: S, id: str): Set[str] =
    childrenOf(s, id).filter(c => isAlive(wk(s, c).phase))
  pure def unreapedChildren(s: S, id: str): Set[str] =
    childrenOf(s, id).filter(c => wk(s, c).phase != Reaped)
  pure def runningJobsOf(s: S, id: str): Set[str] =
    JOBS.filter(j => job(s, j).phase == JobRunning and job(s, j).owner == id)

  // What the pill should show. Reaped and unlaunched workers are not listed.
  pure def pillTruth(p: Phase): Pill =
    if (p == Unborn or p == Reaped) NotListed else if (isAlive(p)) Working else Done

  // ---------------------------------------------------------------- Building blocks
  // A Goal is only active while its coordinator runs. Stopping the coordinator pauses it. A
  // crash makes the harness restart it instead.
  pure def withPhase(x: Worker, p: Phase): Worker = {
    val goal =
      if (x.goal == Active and p == Lost) Recovering
      else if (x.goal == Active and not(isAlive(p))) Paused
      else if (x.goal == Recovering and p == Cancelled) Paused
      else x.goal
    x.with("phase", p).with("goal", goal)
  }

  pure def setWorker(s: S, id: str, x: Worker): S = s.with("workers", s.workers.set(id, x))
  pure def setJob(s: S, id: str, x: Job): S = s.with("jobs", s.jobs.set(id, x))
  pure def setTree(s: S, id: str, x: Tree): S = s.with("trees", s.trees.set(id, x))
  pure def addTreeUser(s: S, id: str, c: str): S =
    if (TREES.contains(id))
      setTree(s, id, tr(s, id).with("users", tr(s, id).users.union(Set(c))))
    else s

  // Resume reattaches an existing creator tree, or the direct parent's owned tree.
  pure def reattachTree(s: S, c: str): S = {
    val p = wk(s, c).parent
    if (treesOf(s, c).size() > 0) s
    else if (tr(s, c).present) addTreeUser(s, c, c)
    else if (p != ROOT and tr(s, p).present and tr(s, p).users.contains(p))
      addTreeUser(s, p, c)
    else s
  }

  // A waiting session starts a new turn when something it waits for arrives.
  pure def wake(s: S, id: str): S =
    if (id != ROOT and wk(s, id).phase == Waiting) setWorker(s, id, withPhase(wk(s, id), Running))
    else s

  // Cancel a worker and everything under it. Their running jobs stop. A cancelled worker
  // never wakes up again, so the job exits don't start a turn.
  pure def cancelTree(s: S, id: str): S = {
    val sub = subtree(s, id)
    val workers = s.workers.keys().mapBy(x =>
      if (sub.contains(x) and (isAlive(wk(s, x).phase)
        or (wk(s, x).phase == Lost and wk(s, x).goal == Recovering)))
        withPhase(wk(s, x), Cancelled)
      else wk(s, x))
    val jobs = s.jobs.keys().mapBy(j =>
      if (sub.contains(job(s, j).owner) and job(s, j).phase == JobRunning)
        job(s, j).with("phase", JobEnded)
      else job(s, j))
    s.with("workers", workers).with("jobs", jobs)
  }

  // Reap a set of ended workers: their panes close, their Paseo agents are archived and their
  // jobs are reaped with them.
  pure def reapAll(s: S, ids: Set[str]): S = {
    val workers = s.workers.keys().mapBy(x =>
      if (ids.contains(x) and isPresent(wk(s, x).phase))
        withPhase(wk(s, x), Reaped).with("pane", false).with("agent", Archived)
      else wk(s, x))
    val jobs = s.jobs.keys().mapBy(j =>
      if (ids.contains(job(s, j).owner) and job(s, j).phase != NoJob)
        job(s, j).with("phase", JobReaped).with("pane", false)
      else job(s, j))
    val trees = TREES.mapBy(id =>
      tr(s, id).with("users", tr(s, id).users.exclude(ids)))
    s.with("workers", workers).with("jobs", jobs).with("trees", trees)
  }

  // ---------------------------------------------------------------- Sessions
  // Only the root chat starts Goals.
  pure def canLaunch(s: S, p: str, c: str, goal: bool): bool =
    canAct(s, p) and p != c and wk(s, c).phase == Unborn and (not(goal) or p == ROOT)
  pure def doLaunch(s: S, p: str, c: str, tree: bool, goal: bool): S = {
    val launched = setWorker(s, c, UNBORN.with("phase", Launching).with("parent", p)
      .with("pane", true).with("agent", Shown).with("goal", if (goal) Active else NoGoal))
    if (tree) doPrepareTree(launched, c) else launched
  }

  // Only a creator can lend its tree, and only to a child it launches directly.
  pure def canBorrowLaunch(s: S, p: str, c: str): bool =
    canLaunch(s, p, c, false) and p != ROOT and tr(s, p).present
      and tr(s, p).users.contains(p)
  pure def doBorrowLaunch(s: S, p: str, c: str): S =
    addTreeUser(doLaunch(s, p, c, false, false), p, c)

  // Launch records the worker before checkout preparation and process startup finish.
  pure def canPrepareTree(s: S, c: str): bool =
    wk(s, c).phase == Launching and treesOf(s, c).size() == 0 and not(tr(s, c).present)
  pure def doPrepareTree(s: S, c: str): S =
    setTree(s, c, NO_TREE.with("owner", c).with("present", true).with("users", Set(c)))
  pure def canLaunchFail(s: S, c: str): bool = wk(s, c).phase == Launching
  pure def doLaunchFail(s: S, c: str): S =
    setWorker(s, c, withPhase(wk(s, c), Finished).with("outcome", Failed))

  pure def canStartJob(s: S, o: str, j: str): bool = canAct(s, o) and job(s, j).phase == NoJob
  pure def doStartJob(s: S, o: str, j: str): S =
    setJob(s, j, { phase: JobRunning, owner: o, read: false, pane: true })

  pure def canReadJob(s: S, j: str): bool =
    job(s, j).phase == JobEnded and not(job(s, j).read) and canAct(s, job(s, j).owner)
  pure def doReadJob(s: S, j: str): S = setJob(s, j, job(s, j).with("read", true))

  pure def canWork(s: S, c: str): bool = wk(s, c).phase == Running and treesOf(s, c).size() > 0
  pure def doWork(s: S, c: str): S = s.with("trees", TREES.mapBy(id =>
    if (treesOf(s, c).contains(id)) tr(s, id).with("dirty", true) else tr(s, id)))

  pure def canCommit(s: S, c: str): bool =
    wk(s, c).phase == Running and treesOf(s, c).exists(id => tr(s, id).dirty)
  pure def doCommit(s: S, c: str): S = s.with("trees", TREES.mapBy(id =>
    if (treesOf(s, c).contains(id)) tr(s, id).with("dirty", false).with("merged", false)
    else tr(s, id)))

  // A turn that ends with jobs or children still running waits for them.
  pure def canEndTurn(s: S, c: str): bool = wk(s, c).phase == Running
  pure def doEndTurn(s: S, c: str, o: Outcome): S =
    if (wk(s, c).goal == Active
      or runningJobsOf(s, c).size() > 0 or liveChildren(s, c).size() > 0)
      setWorker(s, c, withPhase(wk(s, c), Waiting))
    else setWorker(s, c, withPhase(wk(s, c), Finished).with("outcome", o).with("delivered", false))

  pure def goalWorkMerged(s: S, c: str): bool =
    TREES.forall(id => (tr(s, id).present and tr(s, id).owner == c)
      implies (tr(s, id).merged and not(tr(s, id).dirty)))

  // Normal completion requires merged, clean work. Coordinator and user can explicitly force it.
  pure def canGoalComplete(s: S, actor: str, c: str, force: bool): bool = {
    val x = wk(s, c)
    val mayComplete = (actor == c and x.goal == Active and x.phase == Running)
      or (actor == USER and Set(Active, Paused, Recovering).contains(x.goal))
    mayComplete and (force or goalWorkMerged(s, c))
  }
  pure def doGoalComplete(s: S, c: str, force: bool): S = {
    val completed = setWorker(s, c, wk(s, c).with("goal", Complete).with("goalForced", force))
    if (wk(s, c).goal == Active and wk(s, c).phase == Running)
      doEndTurn(completed, c, Completed)
    else completed
  }

  // The parent keeps a finished child around, or lets it go again.
  pure def canKeep(s: S, p: str, c: str): bool =
    canAct(s, p) and wk(s, c).parent == p and isEnded(wk(s, c).phase) and wk(s, c).delivered
    and not(wk(s, c).keep)
  pure def doKeep(s: S, c: str): S = setWorker(s, c, wk(s, c).with("keep", true))
  pure def canRelease(s: S, p: str, c: str): bool =
    canAct(s, p) and wk(s, c).parent == p and wk(s, c).keep
  pure def doRelease(s: S, c: str): S = setWorker(s, c, wk(s, c).with("keep", false))

  // ---------------------------------------------------------------- Parent or user
  pure def mayControl(s: S, actor: str, c: str): bool =
    actor == USER or (canAct(s, actor) and wk(s, c).parent == actor)

  pure def canCancel(s: S, actor: str, c: str): bool =
    (isAlive(wk(s, c).phase) or (wk(s, c).phase == Lost and wk(s, c).goal == Recovering))
    and mayControl(s, actor, c)

  // A resumed worker starts a new attempt from its saved conversation, even after a reap.
  // Its parent must still be there to receive the result.
  pure def canResume(s: S, actor: str, c: str): bool = {
    val p = wk(s, c).phase
    val stopped = isEnded(p) or p == Reaped
    stopped and sessionAlive(s, wk(s, c).parent) and mayControl(s, actor, c)
  }
  pure def doResume(s: S, c: str): S = {
    val x = wk(s, c)
    reattachTree(setWorker(s, c, x.with("phase", Launching).with("outcome", NoOutcome)
      .with("delivered", false).with("keep", false).with("pane", true).with("agent", Shown)
      .with("crashes", 0)
      .with("goal", if (x.goal == Paused or x.goal == Recovering) Active else x.goal)), c)
  }

  // A deliberate prompt starts a new turn in a retained process. It is not an automatic wake.
  pure def canPrompt(s: S, actor: str, c: str): bool =
    (isEnded(wk(s, c).phase) or wk(s, c).phase == Waiting)
    and sessionAlive(s, wk(s, c).parent) and mayControl(s, actor, c)
  pure def doPrompt(s: S, c: str): S = {
    val x = wk(s, c)
    setWorker(s, c, x.with("phase", Running).with("outcome", NoOutcome)
      .with("delivered", false).with("crashes", 0)
      .with("goal", if (x.goal == Paused or x.goal == Recovering) Active else x.goal))
  }

  // A worker can be reaped once it ended, its children are reaped and its jobs stopped.
  pure def reapable(s: S, c: str): bool =
    isEnded(wk(s, c).phase) and unreapedChildren(s, c).size() == 0
    and runningJobsOf(s, c).size() == 0

  pure def canParentReap(s: S, p: str, c: str): bool =
    p != USER and canAct(s, p) and wk(s, c).parent == p and reapable(s, c)

  // The user may end any worker at any time, from Pi or from Paseo's pill. It cancels the
  // worker and everything under it, then reaps them all. Nothing is left behind.
  pure def canUserEnd(s: S, c: str): bool = isPresent(wk(s, c).phase)
  pure def doUserEnd(s: S, c: str): S = {
    val stopped = cancelTree(s, c)
    reapAll(stopped, subtree(stopped, c))
  }

  pure def canUserReapJob(s: S, j: str): bool =
    Set(JobRunning, JobEnded).contains(job(s, j).phase)
  pure def doUserReapJob(s: S, j: str): S =
    setJob(s, j, job(s, j).with("phase", JobReaped).with("pane", false))

  // The user may remove any worktree after confirming, even with uncommitted work.
  pure def canUserRemoveTree(s: S, id: str): bool = tr(s, id).present
  pure def doRemoveTree(s: S, id: str): S =
    setTree(s, id, NO_TREE.with("owner", tr(s, id).owner))

  pure def canUserPauseGoal(s: S, c: str): bool = Set(Active, Recovering).contains(wk(s, c).goal)
  pure def doPauseGoal(s: S, c: str): S = {
    val stopped = cancelTree(s, c)
    setWorker(stopped, c, wk(stopped, c).with("goal", Paused))
  }
  pure def canUserResumeGoal(s: S, c: str): bool =
    wk(s, c).goal == Paused and canResume(s, USER, c)

  // The user can remove a paused saved Goal. Completion uses the same explicit force flag.
  pure def canUserClearGoal(s: S, c: str): bool = wk(s, c).goal == Paused
  pure def doUserClearGoal(s: S, c: str): S =
    setWorker(s, c, wk(s, c).with("goal", NoGoal))

  // ---------------------------------------------------------------- Harness
  pure def canStart(s: S, c: str): bool = wk(s, c).phase == Launching
  pure def doStart(s: S, c: str): S = setWorker(s, c, withPhase(wk(s, c), Running))

  // The final result goes to the parent, which wakes up if it waits.
  pure def canDeliver(s: S, c: str): bool =
    isEnded(wk(s, c).phase) and not(wk(s, c).delivered) and sessionAlive(s, wk(s, c).parent)
  pure def doDeliver(s: S, c: str): S =
    wake(setWorker(s, c, wk(s, c).with("delivered", true)), wk(s, c).parent)

  // A waiting worker with nothing left to wait for gets a new turn. This happens when the user
  // ends its last child or job, which never delivers a result.
  pure def waitsForNothing(s: S, c: str): bool =
    wk(s, c).phase == Waiting and wk(s, c).goal != Active and runningJobsOf(s, c).size() == 0
    and liveChildren(s, c).size() == 0
  pure def canWakeIdle(s: S, c: str): bool = waitsForNothing(s, c)
  pure def doWakeIdle(s: S, c: str): S = wake(s, c)

  // The harness restarts a crashed Goal coordinator a few times, then pauses the Goal and tells
  // the user.
  pure def canGoalRecover(s: S, c: str): bool = {
    val p = wk(s, c).phase
    val stopped = isEnded(p) or p == Reaped
    wk(s, c).goal == Recovering and wk(s, c).crashes < GOAL_RESTARTS and stopped
    and sessionAlive(s, wk(s, c).parent)
  }
  pure def doGoalRecover(s: S, c: str): S = {
    val resumed = doResume(s, c)
    setWorker(resumed, c, wk(resumed, c).with("crashes", wk(s, c).crashes + 1))
  }
  pure def canGoalGiveUp(s: S, c: str): bool =
    wk(s, c).goal == Recovering and wk(s, c).crashes >= GOAL_RESTARTS
  pure def doGoalGiveUp(s: S, c: str): S = setWorker(s, c, wk(s, c).with("goal", Paused))

  // A worker whose parent is gone stops itself and everything under it.
  pure def canOrphanStop(s: S, c: str): bool = isAlive(wk(s, c).phase) and parentGone(s, c)
  pure def doOrphanStop(s: S, c: str): S = cancelTree(s, c)

  // Once the parent has the result, or the parent is gone, a finished child is reaped on its
  // own, whatever its outcome. A kept child waits until its parent is gone.
  pure def canAutoReap(s: S, c: str): bool =
    reapable(s, c) and (parentGone(s, c) or (wk(s, c).delivered and not(wk(s, c).keep)))
  pure def doReap(s: S, c: str): S = reapAll(s, Set(c))

  // A job whose owner's process is gone is stopped.
  pure def canStopJob(s: S, j: str): bool = {
    val o = job(s, j).owner
    job(s, j).phase == JobRunning and o != ROOT and not(isAlive(wk(s, o).phase))
  }
  pure def doStopJob(s: S, j: str): S = setJob(s, j, job(s, j).with("phase", JobEnded))

  // An ended job is reaped once its output was read, or once its owner can't read it anymore.
  pure def canJobAutoReap(s: S, j: str): bool = {
    val o = job(s, j).owner
    job(s, j).phase == JobEnded
    and (job(s, j).read or (o != ROOT and not(isAlive(wk(s, o).phase))))
  }

  // A clean, merged worktree of a reaped worker is removed. Unmerged or dirty work stays.
  pure def canTreeAutoRemove(s: S, id: str): bool = {
    val t = tr(s, id)
    t.present and wk(s, t.owner).phase == Reaped and t.merged and not(t.dirty)
      and not(treeBusy(s, id))
  }

  // ---------------------------------------------------------------- Paseo
  // Paseo's pill catches up with what the worker is doing.
  pure def canPaseoSync(s: S, c: str): bool = wk(s, c).pill != pillTruth(wk(s, c).phase)
  pure def doPaseoSync(s: S, c: str): S =
    setWorker(s, c, wk(s, c).with("pill", pillTruth(wk(s, c).phase)))

  // ---------------------------------------------------------------- Environment
  pure def canCrash(s: S, c: str): bool = isAlive(wk(s, c).phase)
  pure def doCrash(s: S, c: str): S = setWorker(s, c, withPhase(wk(s, c), Lost))

  // A PR event or deadline can wake a Goal that waits for work outside this bounded model.
  pure def canGoalWake(s: S, c: str): bool =
    wk(s, c).phase == Waiting and wk(s, c).goal == Active
  pure def doGoalWake(s: S, c: str): S = wake(s, c)

  pure def canJobExit(s: S, j: str): bool = job(s, j).phase == JobRunning
  pure def doJobExit(s: S, j: str): S =
    wake(setJob(s, j, job(s, j).with("phase", JobEnded)), job(s, j).owner)

  pure def canMerge(s: S, id: str): bool = tr(s, id).present and not(tr(s, id).merged)
  pure def doMerge(s: S, id: str): S = setTree(s, id, tr(s, id).with("merged", true))

  // The lifecycle view cannot observe Paseo, retention choices or restart counters.
  // Normalizing here also means moves that touch only these fields are stutters.
  // An outcome means something only for Finished. Waiting may retain a partial report.
  // Never hide the outcome of Finished, where success and failure are observable.
  pure def view(s: S): S = s.with("workers", WORKERS.mapBy(c =>
    wk(s, c).with("pill", NotListed).with("agent", NoAgent).with("keep", false)
      .with("crashes", 0)
      .with("outcome", if (wk(s, c).phase == Finished) wk(s, c).outcome else NoOutcome)))

  // One system move, with existential parameters, or a stutter. Keep every move here.
  // Guards and effects use the original state. Only equality uses the observable view.
  pure def stepAllowed(a: S, b: S): bool = {
    val target = view(b)
    or {
      view(a) == target,
      WORKERS.exists(c => or {
        SESSIONS.exists(p => or {
          Set(false, true).exists(tree => Set(false, true).exists(goal =>
            canLaunch(a, p, c, goal) and view(doLaunch(a, p, c, tree, goal)) == target)),
          canBorrowLaunch(a, p, c) and view(doBorrowLaunch(a, p, c)) == target,
          canKeep(a, p, c) and view(doKeep(a, c)) == target,
          canRelease(a, p, c) and view(doRelease(a, c)) == target,
          canParentReap(a, p, c) and view(doReap(a, c)) == target,
        }),
        SESSIONS.union(Set(USER)).exists(actor => or {
          canCancel(a, actor, c) and view(cancelTree(a, c)) == target,
          canResume(a, actor, c) and view(doResume(a, c)) == target,
          canPrompt(a, actor, c) and view(doPrompt(a, c)) == target,
        }),
        canPrepareTree(a, c) and view(doPrepareTree(a, c)) == target,
        canLaunchFail(a, c) and view(doLaunchFail(a, c)) == target,
        canWork(a, c) and view(doWork(a, c)) == target,
        canCommit(a, c) and view(doCommit(a, c)) == target,
        Set(Completed, Failed).exists(o =>
          canEndTurn(a, c) and view(doEndTurn(a, c, o)) == target),
        Set(c, USER).exists(actor => Set(false, true).exists(force =>
          canGoalComplete(a, actor, c, force) and view(doGoalComplete(a, c, force)) == target)),
        canUserEnd(a, c) and view(doUserEnd(a, c)) == target,
        canUserRemoveTree(a, c) and view(doRemoveTree(a, c)) == target,
        canUserPauseGoal(a, c) and view(doPauseGoal(a, c)) == target,
        canUserResumeGoal(a, c) and view(doResume(a, c)) == target,
        canUserClearGoal(a, c) and view(doUserClearGoal(a, c)) == target,
        canStart(a, c) and view(doStart(a, c)) == target,
        canDeliver(a, c) and view(doDeliver(a, c)) == target,
        canWakeIdle(a, c) and view(doWakeIdle(a, c)) == target,
        canGoalRecover(a, c) and view(doGoalRecover(a, c)) == target,
        canGoalGiveUp(a, c) and view(doGoalGiveUp(a, c)) == target,
        canOrphanStop(a, c) and view(doOrphanStop(a, c)) == target,
        canAutoReap(a, c) and view(doReap(a, c)) == target,
        canTreeAutoRemove(a, c) and view(doRemoveTree(a, c)) == target,
        canPaseoSync(a, c) and view(doPaseoSync(a, c)) == target,
        canGoalWake(a, c) and view(doGoalWake(a, c)) == target,
        canCrash(a, c) and view(doCrash(a, c)) == target,
        canMerge(a, c) and view(doMerge(a, c)) == target,
      }),
      JOBS.exists(j => or {
        SESSIONS.exists(o => canStartJob(a, o, j) and view(doStartJob(a, o, j)) == target),
        canReadJob(a, j) and view(doReadJob(a, j)) == target,
        canUserReapJob(a, j) and view(doUserReapJob(a, j)) == target,
        canStopJob(a, j) and view(doStopJob(a, j)) == target,
        canJobAutoReap(a, j) and view(doUserReapJob(a, j)) == target,
        canJobExit(a, j) and view(doJobExit(a, j)) == target,
      }),
    }
  }

  // ---------------------------------------------------------------- Rest
  // The harness and Paseo have nothing left to do.
  pure def atRest(s: S): bool =
    WORKERS.forall(c => not(
      canStart(s, c) or canDeliver(s, c) or canWakeIdle(s, c) or canOrphanStop(s, c)
      or canGoalRecover(s, c) or canGoalGiveUp(s, c)
      or canAutoReap(s, c)
      or canTreeAutoRemove(s, c) or canPaseoSync(s, c)))
    and JOBS.forall(j => not(canStopJob(s, j) or canJobAutoReap(s, j)))

  // What may legitimately remain once the harness is at rest.
  pure def workerSettled(s: S, c: str): bool = {
    val x = wk(s, c)
    or {
      not(isPresent(x.phase)),
      isAlive(x.phase) and not(parentGone(s, c)) and not(waitsForNothing(s, c)),
      isEnded(x.phase) and x.keep and not(parentGone(s, c)),
    }
  }
  pure def jobSettled(s: S, j: str): bool = {
    val x = job(s, j)
    or {
      x.phase == NoJob or x.phase == JobReaped,
      x.phase == JobRunning and sessionAlive(s, x.owner),
      x.phase == JobEnded and not(x.read) and sessionAlive(s, x.owner),
    }
  }
  pure def treeSettled(s: S, id: str): bool = {
    val t = tr(s, id)
    t.present implies (wk(s, t.owner).phase != Reaped or treeBusy(s, id)
      or t.dirty or not(t.merged))
  }
  pure def clean(s: S): bool =
    WORKERS.forall(c => workerSettled(s, c) and wk(s, c).pill == pillTruth(wk(s, c).phase))
    and TREES.forall(id => treeSettled(s, id))
    and JOBS.forall(j => jobSettled(s, j))
}
