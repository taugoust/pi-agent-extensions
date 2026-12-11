// Explicit authenticated user controls. Unlike automatic cleanup, force reap may release
// dirty/unmerged work to the user. It does not delete it or pretend that it merged (#600).
module userControls {
  import state.* from "./state"
  import queries.* from "./queries"
  import attempts.* from "./attempts"
  import goals.* from "./goals"
  import worktrees.* from "./worktrees"

  // Authenticated exact-identity direct-owner stop after RPC timeout. The finite envelope gates
  // the effect with the timed-out request and exact owning-controller authority.
  pure def canUserStop(x: S, a: AttemptId): bool =
    x.up and known(x, a) and not(Set(Stopped, Reaped).contains(phaseOf(x, a)))

  pure def doUserStop(x: S, a: AttemptId): S = {
    val stopped = setAttempt(x, a, att(x, a).with("proc", false).with("phase", Stopped)
      .with("outcome", if (att(x, a).gate) Cancelled else NoEffect))
    val cleaned = cancelJobsOf(dropRequestsOf(stopped, a), ByAttempt(a))
    if (isCoordinator(a._1) and x.goal.recorded == a._2 and x.goal.status == GoalActive)
      setGoal(cleaned, cleaned.goal.with("status", GoalPaused).with("waiting", false))
    else cleaned
  }

  // The retained artifact remains on disk with its dirty bit, branch and commit provenance.
  // Retained means the harness owns no cleanup duty, not that files were deleted.
  pure def canUserReleaseTree(x: S, w: str): bool = and {
    x.up,
    tree(x, w).phase == Ready or tree(x, w).phase == Removed,
    tree(x, w).attached == Set(),
    not(treeInUse(x, w)),
    tree(x, w).lock == Free,
  }

  pure def doUserReleaseTree(x: S, w: str): S =
    setTree(x, w, tree(x, w).with("phase", Retained))
}
