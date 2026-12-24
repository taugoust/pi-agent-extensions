// Guard-only snapshots. These are deliberately not claims about reachable lifecycle states.
module worktreeGuards {
  import state.* from "./state"
  import queries.* from "./queries"
  import worktrees.* from "./worktrees"
  import attempts.* from "./attempts"

  var s: S

  pure val creator: AttemptId = ("t1", 1)
  pure val borrower: AttemptId = ("t2", 1)
  pure val checkout: Tree = emptyTree.with("phase", Ready).with("creator", 1)
    .with("attached", Set(borrower)).with("tip", 1).with("branch", true).with("completed", true)

  // A stale attachment can be presented to the cleanup guard even though guarded lifecycle
  // moves cannot reap a creator before its borrower. Keep the guard defensive on its own.
  action init = s' = initialState
    .with("attempts", initialState.attempts.put(creator, noAttempt)
      .put(borrower, noAttempt.with("phase", Stopped).with("owner", ByAttempt(creator))))
    .with("trees", initialState.trees.set("w1", checkout))
    .with("prs", initialState.prs.set("p1", { state: PrMerged, head: 1, green: true }))

  // #869. Independent stopped co-tenants may reap in either order. The first reap
  // retains the shared checkout. Its ordinary removal guard opens only after the last reap.
  action initIdlePeers = s' = initialState
    .with("attempts", initialState.attempts
      .put(creator, noAttempt.with("phase", Stopped).with("owner", Root))
      .put(borrower, noAttempt.with("phase", Stopped).with("owner", Root)))
    .with("trees", initialState.trees.set("w1", checkout.with("attached", Set(creator, borrower))))
    .with("prs", initialState.prs.set("p1", { state: PrMerged, head: 1, green: true }))

  action reapCreator = all { canReap(s, creator), s' = doReap(s, creator) }
  action reapPeer = all { canReap(s, borrower), s' = doReap(s, borrower) }

  run idleCoTenantsReapWithoutRemovingSharedTreeTest =
    initIdlePeers.expect(canReap(s, creator) and canReap(s, borrower))
      .then(reapCreator)
      .expect(phaseOf(s, creator) == Reaped and not(canRemoveStart(s, "w1")))
      .then(reapPeer)
      .expect(phaseOf(s, borrower) == Reaped and canRemoveStart(s, "w1"))

  run reapedCreatorStillChecksBorrowerTest =
    init.expect(
      phaseOf(s, creator) == Reaped and branchMerged(s, "w1") and
      not(canRemoveStart(s, "w1")) and
      canRemoveStart(setTree(s, "w1", checkout.with("attached", Set())), "w1"))
}
