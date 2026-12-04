// Derived questions. Every rule that asks "is this current, can it run, can it be reaped,
// did its Goal leave it" asks here and nowhere else. The refactor should keep exactly one
// implementation of each of these.
module queries {
  import state.* from "./state"

  // ---------------------------------------------------------------- Attempts
  pure def phaseOf(s: S, a: AttemptId): Phase =
    att(s, a).phase

  pure def known(s: S, a: AttemptId): bool = s.attempts.keys().contains(a)

  pure def att(s: S, a: AttemptId): Attempt = if (known(s, a)) s.attempts.get(a) else noAttempt

  pure def attemptsOf(s: S, t: str): Set[AttemptId] = s.attempts.keys().filter(a => a._1 == t)

  // The highest attempt number of a task, or 0. Numbers are never reused, not even after a
  // launch that had no effect, so "the latest attempt" needs no special cases.
  pure def latest(s: S, t: str): int = attemptsOf(s, t).fold(0, (m, a) => max(m, a._2))

  pure def isCurrent(s: S, a: AttemptId): bool = a._2 == latest(s, a._1)

  // The record is not finished. A process may exist or may still be started.
  pure def isLivePhase(p: Phase): bool =
    Set(Pending, Starting, Running, Idle, Stopping).contains(p)

  pure def isLive(s: S, a: AttemptId): bool = known(s, a) and isLivePhase(phaseOf(s, a))

  // The process is proven gone.
  pure def isStopped(s: S, a: AttemptId): bool =
    known(s, a) and Set(Stopped, Reaped).contains(phaseOf(s, a))

  pure def hasLiveAttempt(s: S, t: str): bool = attemptsOf(s, t).exists(a => isLive(s, a))

  // An owner that can act right now: launch work, prompt, cancel or reap.
  pure def canAct(s: S, o: Owner): bool = match o {
    | Root => s.up
    | ByAttempt(a) => known(s, a) and phaseOf(s, a) == Running and att(s, a).proc
  }

  // An owner that can still receive a notification or answer a request. Idle workers queue it.
  pure def reachable(s: S, o: Owner): bool = match o {
    | Root => s.up
    | ByAttempt(a) =>
      known(s, a) and Set(Running, Idle).contains(phaseOf(s, a)) and att(s, a).proc
  }

  // An owner that can control the children it already has. A worker does that while it runs
  // a turn, and while it shuts down: its exit routine stops and reaps its own children.
  pure def canControl(s: S, o: Owner): bool = match o {
    | Root => s.up
    | ByAttempt(a) =>
      known(s, a) and Set(Running, Stopping).contains(phaseOf(s, a)) and att(s, a).proc
  }

  // The owner can no longer act for its children, so the nearest live ancestor acts instead.
  // Here that is always the root session.
  pure def ownerGone(s: S, o: Owner): bool = match o {
    | Root => false
    | ByAttempt(a) => not(isLive(s, a)) or not(att(s, a).proc)
  }

  // Who may control an attempt: its owner, or the root session once the owner is gone.
  pure def controllable(s: S, a: AttemptId): bool = {
    val o = att(s, a).owner
    canControl(s, o) or (ownerGone(s, o) and s.up)
  }

  pure def children(s: S, a: AttemptId): Set[AttemptId] =
    s.attempts.keys().filter(c => att(s, c).owner == ByAttempt(a))

  pure def requestsOf(s: S, a: AttemptId): Set[(AttemptId, str)] =
    s.requests.filter(r => r._1 == a)

  // ---------------------------------------------------------------- Goal and attempts
  pure def goalFinal(s: S): bool = Set(GoalComplete, GoalCleared).contains(s.goal.status)

  pure def intentFor(s: S, n: int): bool = s.goal.intent == LaunchIntent(n)

  // The Goal still needs this coordinator attempt: it is recorded or being launched, and the
  // Goal is not final. Only an attempt its Goal left may be reaped or replaced.
  pure def goalHolds(s: S, a: AttemptId): bool =
    isCoordinator(a._1) and not(goalFinal(s)) and (s.goal.recorded == a._2 or intentFor(s, a._2))

  pure def goalLeft(s: S, a: AttemptId): bool = not(goalHolds(s, a))

  pure def recordedAttempt(s: S): AttemptId = ("t1", s.goal.recorded)

  // ---------------------------------------------------------------- Reaping
  // Reap needs the process gone, every child already reaped, and no Goal holding the attempt.
  // Leftover jobs and requests are not a reason to refuse: reap ends them.
  pure def canReap(s: S, a: AttemptId): bool = and {
    phaseOf(s, a) == Stopped,
    children(s, a).forall(c => phaseOf(s, c) == Reaped),
    goalLeft(s, a),
  }

  // ---------------------------------------------------------------- Worktrees
  pure def tree(s: S, w: str): Tree = s.trees.get(w)

  // Any live attempt whose task works in this tree, attached or not.
  pure def treeInUse(s: S, w: str): bool =
    s.attempts.keys().exists(a => treeOf(a._1) == w and isLive(s, a))

  // The newest commit any merged PR of this tree contains, or 0.
  pure def mergedHead(s: S, w: str): int =
    PRS.filter(p => treeOfPr(p) == w and s.prs.get(p).state == PrMerged)
      .fold(0, (m, p) => max(m, s.prs.get(p).head))

  // Deleting the branch loses nothing only if every commit on it is merged.
  pure def branchMerged(s: S, w: str): bool = tree(s, w).tip <= mergedHead(s, w)

  pure def lockStale(s: S, w: str): bool = match tree(s, w).lock {
    | Free => false
    | HeldBy(e) => e < s.epoch
  }

  pure def lockMine(s: S, w: str): bool = tree(s, w).lock == HeldBy(s.epoch)

  // A creator may reuse its tree on resume only while nothing else holds it. Its own earlier
  // attempts may still be attached if they are proven stopped: the tree is handed over.
  pure def reusable(s: S, w: str, t: str): bool = and {
    tree(s, w).phase == Ready,
    tree(s, w).attached.forall(a => a._1 == t and isStopped(s, a)),
    not(tree(s, w).completed),
    tree(s, w).lock == Free,
    createsTree(t),
  }

  // ---------------------------------------------------------------- Jobs
  pure def job(s: S, j: str): Job = s.jobs.get(j)

  pure def jobTerminal(p: JobPhase): bool = Set(JobFinished, JobCancelled, JobReaped).contains(p)

  pure def runningJobsOf(s: S, o: Owner): Set[str] =
    JOBS.filter(j => job(s, j).phase == JobRunning and job(s, j).owner == o)
}
