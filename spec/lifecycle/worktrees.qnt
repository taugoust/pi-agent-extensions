// Worktrees, their branches and the PRs opened from them.
//
//   NoTree ─launch─▶ Preparing ─done─▶ Ready ─remove─▶ Removing ─done─▶ Removed ─forget─▶ Forgotten
//              ▲         │ rollback (after a crash)
//              └─────────┘
//
// Preparing and Removing hold the record lock. A lock names the parent epoch that took it,
// so after a crash the next epoch can prove it stale and take it over.
//
// Safety rules:
//   remove        only a clean tree with nothing attached and no live attempt working in it
//   delete branch only after the tree is removed and marked complete, and only if every
//                 commit on the branch is in a merged PR
//   forget        only once nothing is left to clean up, so the registry stays bounded
module worktrees {
  import state.* from "./state"
  import queries.* from "./queries"

  pure def setTree(s: S, w: str, x: Tree): S = s.with("trees", s.trees.set(w, x))

  // The task whose attempts create this tree.
  pure def creatorTask(w: str): str = if (w == "w2") "t3" else "t1"

  // ---------------------------------------------------------------- Locks and crash recovery
  pure def canTakeOver(s: S, w: str): bool = s.up and lockStale(s, w)

  pure def doTakeOver(s: S, w: str): S = setTree(s, w, tree(s, w).with("lock", HeldBy(s.epoch)))

  // Preparation finishes only for an attempt that still waits for it. If that attempt was
  // abandoned meanwhile, the preparation rolls back instead, so no tree is attached to an
  // attempt that nothing will ever release.
  pure def canPrepareDone(s: S, w: str): bool = and {
    s.up,
    tree(s, w).phase == Preparing,
    lockMine(s, w),
    phaseOf(s, (creatorTask(w), tree(s, w).creator)) == Pending,
  }

  // The checkout and its branch exist now, and the creating attempt is attached.
  pure def doPrepareDone(s: S, w: str): S = {
    val x = tree(s, w)
    val creator = (creatorTask(w), x.creator)
    setTree(s, w, x.with("phase", Ready).with("branch", true).with("lock", Free)
      .with("attached", x.attached.union(Set(creator))))
  }

  // A preparation cut short by a crash is rolled back once its lock is taken over and the
  // pending attempt that wanted it is abandoned. It has no commits, so nothing is lost.
  pure def canRollback(s: S, w: str): bool = and {
    s.up,
    tree(s, w).phase == Preparing,
    lockMine(s, w),
    phaseOf(s, (creatorTask(w), tree(s, w).creator)) != Pending,
  }

  pure def doRollback(s: S, w: str): S = setTree(s, w, emptyTree)

  // ---------------------------------------------------------------- Work in the tree
  pure def workingIn(s: S, a: AttemptId, w: str): bool = and {
    known(s, a),
    phaseOf(s, a) == Running,
    att(s, a).proc,
    tree(s, w).phase == Ready,
    tree(s, w).attached.contains(a),
  }

  pure def canEdit(s: S, a: AttemptId): bool = workingIn(s, a, treeOf(a._1))

  pure def doEdit(s: S, a: AttemptId): S = {
    val w = treeOf(a._1)
    setTree(s, w, tree(s, w).with("dirty", true))
  }

  pure def canCommitWork(s: S, a: AttemptId): bool = {
    val w = treeOf(a._1)
    workingIn(s, a, w) and tree(s, w).dirty and tree(s, w).tip < MAX_COMMIT
  }

  pure def doCommitWork(s: S, a: AttemptId): S = {
    val w = treeOf(a._1)
    setTree(s, w, tree(s, w).with("dirty", false).with("tip", tree(s, w).tip + 1))
  }

  // ---------------------------------------------------------------- Pull requests
  pure def someoneWorking(s: S, w: str): bool = s.attempts.keys().exists(a => workingIn(s, a, w))

  pure def canOpenPr(s: S, p: str): bool = {
    val w = treeOfPr(p)
    s.prs.get(p).state == PrNone and tree(s, w).tip >= 1 and someoneWorking(s, w)
  }

  pure def doOpenPr(s: S, p: str): S =
    s.with("prs", s.prs.set(p, { state: PrOpen, head: tree(s, treeOfPr(p)).tip, green: false }))

  pure def canPushPr(s: S, p: str): bool = {
    val w = treeOfPr(p)
    s.prs.get(p).state == PrOpen and tree(s, w).tip > s.prs.get(p).head and someoneWorking(s, w)
  }

  pure def doPushPr(s: S, p: str): S =
    s.with("prs", s.prs.set(p, { state: PrOpen, head: tree(s, treeOfPr(p)).tip, green: false }))

  pure def canCiGreen(s: S, p: str): bool =
    s.prs.get(p).state == PrOpen and not(s.prs.get(p).green)

  pure def doCiGreen(s: S, p: str): S =
    s.with("prs", s.prs.set(p, s.prs.get(p).with("green", true)))

  pure def canMergePr(s: S, p: str): bool = s.prs.get(p).state == PrOpen and s.prs.get(p).green

  pure def doMergePr(s: S, p: str): S =
    s.with("prs", s.prs.set(p, s.prs.get(p).with("state", PrMerged)))

  pure def canClosePr(s: S, p: str): bool = s.prs.get(p).state == PrOpen

  pure def doClosePr(s: S, p: str): S =
    s.with("prs", s.prs.set(p, s.prs.get(p).with("state", PrClosed)))

  // ---------------------------------------------------------------- Cleanup
  // Automatic and agent cleanup follows system rule 11. The creator task is reaped and
  // completed work is merged. Explicit user removal does not use this guard.
  pure def canRemoveStart(s: S, w: str): bool = and {
    s.up,
    tree(s, w).phase == Ready,
    phaseOf(s, (creatorTask(w), latest(s, creatorTask(w)))) == Reaped,
    not(tree(s, w).completed) or branchMerged(s, w),
    not(tree(s, w).dirty),
    tree(s, w).attached == Set(),
    not(treeInUse(s, w)),
    tree(s, w).lock == Free,
  }

  pure def doRemoveStart(s: S, w: str): S =
    setTree(s, w, tree(s, w).with("phase", Removing).with("lock", HeldBy(s.epoch)))

  pure def canRemoveDone(s: S, w: str): bool =
    s.up and tree(s, w).phase == Removing and lockMine(s, w)

  pure def doRemoveDone(s: S, w: str): S =
    setTree(s, w, tree(s, w).with("phase", Removed).with("lock", Free))

  // Marked complete by a merged PR while its Goal still allows cleanup, or by the user.
  // A completed tree is never reused or borrowed again.
  pure def canMarkComplete(s: S, w: str): bool = and {
    s.up,
    Set(Ready, Removed).contains(tree(s, w).phase),
    not(tree(s, w).completed),
    mergedHead(s, w) > 0,
  }

  pure def doMarkComplete(s: S, w: str): S = setTree(s, w, tree(s, w).with("completed", true))

  pure def canDeleteBranch(s: S, w: str): bool = and {
    s.up,
    tree(s, w).phase == Removed,
    tree(s, w).branch,
    tree(s, w).completed,
    branchMerged(s, w),
    tree(s, w).lock == Free,
  }

  pure def doDeleteBranch(s: S, w: str): S = setTree(s, w, tree(s, w).with("branch", false))

  // The record goes once the tree is gone and nothing waits on it: no live attempt, and no
  // completed branch left to delete. A branch that isn't merged stays for the user.
  pure def canForget(s: S, w: str): bool = and {
    s.up,
    tree(s, w).phase == Removed,
    tree(s, w).lock == Free,
    not(treeInUse(s, w)),
    not(tree(s, w).completed and tree(s, w).branch and branchMerged(s, w)),
  }

  pure def doForget(s: S, w: str): S = setTree(s, w, tree(s, w).with("phase", Forgotten))
}
