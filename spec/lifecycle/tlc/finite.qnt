// Finite exhaustive slices of the lifecycle machine. All core steps call the simulation's
// guards/effects. Only the envelope models receipts, batch manifests and semantic notices.
// CASE selects a reachable prefix. Recovery is enabled at EVERY prefix boundary, not just
// at its end. No environment edge is a recovery edge. See README.md for the finite quotient.
module finite {
  import state.* from "../state"
  import queries.* from "../queries"
  import attempts.* from "../attempts"
  import goals.* from "../goals"
  import worktrees.* from "../worktrees"
  import jobs.* from "../jobs"
  import recovery.* from "../recovery"
  import userControls.* from "../userControls"

  const SLICE: int
  const REFERENCE: bool
  const PLANT: str

  var s: S
  var pc: int
  var last: str
  var actor: str
  var fence: bool
  var batch: int
  var notice: bool
  var deliveryBit: bool
  var recovering: bool
  var reported: Set[str]

  action init = all {
    s' = initialState, pc' = 0, last' = "init", actor' = "setup",
    fence' = false, batch' = 0, notice' = false, deliveryBit' = false,
    recovering' = false, reported' = Set(),
  }

  action setupMove(i: int, name: str, guard: bool, after: S): bool = all {
    not(recovering), pc == i, guard, s' = after, pc' = i + 1,
    last' = name, actor' = "setup", fence' = fence, batch' = batch,
    notice' = notice, deliveryBit' = deliveryBit,
    recovering' = false, reported' = reported,
  }

  // 0 is an interrupted Start with no allocated attempt. No epoch is silently changed.
  action intentPrefix = all {
    SLICE == 0,
    any {
      setupMove(0, "create", canCreate(s), doCreate(s)),
      setupMove(1, "startIntent", canStart(s), doWriteIntent(s)),
    },
  }

  // 1 is an undecided retained receipt. 2 resumes a stopped task into another batch.
  // 4 is stopped dirty/unmerged work. 5 owns jobs and an open question. 6 crashes under a lock.
  action workerPrefix = {
    val a = ("t3", 1)
    val a2 = ("t3", 2)
    all {
    Set(1, 2, 4, 5, 6, 8).contains(SLICE),
    any {
      setupMove(0, "launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
      setupMove(1, "prepare", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")),
      setupMove(2, "commit", canCommit(s, a), doCommit(s, a)),
      setupMove(3, "releaseGate", canReleaseGate(s, a), doReleaseGate(s, a)),
      setupMove(4, "firstPrompt", canFirstPrompt(s, a), doFirstPrompt(s, a)),
      all { Set(1, 8).contains(SLICE),
        setupMove(5, "settle", canSettleWith(s, a), doSettle(s, a, Partial)) },
      all { SLICE == 2, any {
        setupMove(5, "stopFirst", canUserStop(s, a), doUserStop(s, a)),
        setupMove(6, "reapFirst", canReapBy(s, a), doReap(s, a)),
        setupMove(7, "resumeNewAttempt", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)),
        setupMove(8, "stopSecond", canUserStop(s, a2), doUserStop(s, a2)),
        setupMove(9, "reapSecond", canReapBy(s, a2), doReap(s, a2)),
        setupMove(10, "removeStart", canRemoveStart(s, "w2"), doRemoveStart(s, "w2")),
        setupMove(11, "removeDone", canRemoveDone(s, "w2"), doRemoveDone(s, "w2")),
      } },
      all { SLICE == 4, any {
        setupMove(5, "edit", canEdit(s, a), doEdit(s, a)),
        setupMove(6, "commitWork", canCommitWork(s, a), doCommitWork(s, a)),
        setupMove(7, "editAgain", canEdit(s, a), doEdit(s, a)),
        setupMove(8, "secondCommit", canCommitWork(s, a), doCommitWork(s, a)),
        setupMove(9, "dirtyAtCommitBound", canEdit(s, a), doEdit(s, a)),
        setupMove(10, "stopDirty", canUserStop(s, a), doUserStop(s, a)),
      } },
      all { SLICE == 5, any {
        setupMove(5, "startOwnedJob", canJobStart(s, "j1", ByAttempt(a)),
          doJobStart(s, "j1", ByAttempt(a))),
        setupMove(6, "output", canJobOutput(s, "j1"), doJobOutput(s, "j1")),
        setupMove(7, "outputSecond", canJobOutput(s, "j1"), doJobOutput(s, "j1")),
        setupMove(8, "outputAtBound", canJobOutput(s, "j1"), doJobOutput(s, "j1")),
        setupMove(9, "watch", canWatch(s, "j1"), doWatch(s, "j1")),
        setupMove(10, "question", canRequest(s, a, "question"), doRequest(s, a, "question")),
        setupMove(11, "rootJob", canJobStart(s, "j2", Root), doJobStart(s, "j2", Root)),
      } },
    },
  }

  }

  action lockCrash = all { SLICE == 6, any {
    setupMove(1, "parentCrashUnderLock", s.up, s.with("up", false)),
    setupMove(2, "restart", not(s.up), restart(s)),
    setupMove(3, "secondParentCrash", s.up, s.with("up", false)),
    setupMove(4, "restartAtEpochBound", not(s.up), restart(s)),
  } }

  // Coordinator, borrower and an internal-wake loop with unchanged semantic content.
  action goalPrefix = {
    val c = ("t1", 1)
    val b = ("t2", 1)
    all { Set(3, 7, 9).contains(SLICE), any {
    setupMove(0, "create", canCreate(s), doCreate(s)),
    setupMove(1, "startIntent", canStart(s), doWriteIntent(s)),
    setupMove(2, "launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)),
    setupMove(3, "prepare", canPrepareDone(s, "w1"), doPrepareDone(s, "w1")),
    setupMove(4, "commit", canCommit(s, c), doCommit(s, c)),
    setupMove(5, "releaseGate", canReleaseGate(s, c), doReleaseGate(s, c)),
    setupMove(6, "firstPrompt", canFirstPrompt(s, c), doFirstPrompt(s, c)),
    setupMove(7, "commitGoal", canCommitLaunch(s), doCommitLaunch(s)),
    all { SLICE == 3, setupMove(8, "wait", canWait(s), doWait(s)) },
    all { SLICE == 9, any {
      setupMove(8, "edit", canEdit(s, c), doEdit(s, c)),
      setupMove(9, "commitWork", canCommitWork(s, c), doCommitWork(s, c)),
      setupMove(10, "openPr", canOpenPr(s, "p1"), doOpenPr(s, "p1")),
      setupMove(11, "green", canCiGreen(s, "p1"), doCiGreen(s, "p1")),
      setupMove(12, "merge", canMergePr(s, "p1"), doMergePr(s, "p1")),
      setupMove(13, "markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")),
      setupMove(14, "editNewWork", canEdit(s, c), doEdit(s, c)),
      setupMove(15, "unmergedAtCommitBound", canCommitWork(s, c), doCommitWork(s, c)),
      setupMove(16, "dirtyCompletedUnmerged", canEdit(s, c), doEdit(s, c)),
      setupMove(17, "stopCompletedUnmerged", canUserStop(s, c), doUserStop(s, c)),
    } },
    all { SLICE == 7, any {
      setupMove(8, "borrow", canLaunch(s, "t2", ByAttempt(c)), doLaunch(s, "t2", ByAttempt(c))),
      setupMove(9, "commitBorrower", canCommit(s, b), doCommit(s, b)),
      setupMove(10, "releaseBorrower", canReleaseGate(s, b), doReleaseGate(s, b)),
      setupMove(11, "promptBorrower", canFirstPrompt(s, b), doFirstPrompt(s, b)),
    } },
  } }

  }

  action undecidedReceipt = all {
    SLICE == 1, pc == 6, not(recovering), not(fence),
    s' = s, pc' = 7, last' = "receiptUndecided", actor' = "setup",
    fence' = true, batch' = batch, notice' = notice, deliveryBit' = deliveryBit,
    recovering' = false, reported' = reported,
  }

  action oldBatch = all {
    SLICE == 2, pc == 12, not(recovering), batch == 0,
    s' = s, pc' = 13, last' = "oldBatchRoot", actor' = "setup",
    fence' = fence, batch' = 1, notice' = notice, deliveryBit' = deliveryBit,
    recovering' = false, reported' = reported,
  }

  action setup = any {
    intentPrefix, workerPrefix, lockCrash, goalPrefix, undecidedReceipt, oldBatch,
  }

  // User recovery closes the environment. Every edge below is an explicit user command or
  // synchronous consequence of that command. No crash, PR event or worker turn is included.
  action userMove(name: str, guard: bool, after: S): bool = all {
    guard, s' = after, pc' = pc, last' = name, actor' = "user", fence' = fence,
    batch' = batch, notice' = notice, deliveryBit' = deliveryBit,
    recovering' = true, reported' = reported,
  }

  action userAttempt = {
    nondet id = ATTEMPT_IDS.oneOf()
    any {
      userMove("stop", canUserStop(s, id), doUserStop(s, id)),
      userMove("reap", canReapBy(s, id), doReap(s, id)),
    }
  }

  action userTree = {
    nondet w = TREES.oneOf()
    any {
      userMove("takeOver", canTakeOver(s, w), doTakeOver(s, w)),
      userMove("rollback", canRollback(s, w), doRollback(s, w)),
      userMove("removeDone", canRemoveDone(s, w), doRemoveDone(s, w)),
    }
  }

  action userJob = {
    nondet j = JOBS.oneOf()
    any {
      userMove("cancelJob", canJobCancel(s, j), doJobCancel(s, j)),
      userMove("deliverJob", canJobNotify(s, j), doJobNotify(s, j)),
      userMove("reapJob", canJobReap(s, j), doJobReap(s, j)),
    }
  }

  action userCore = any {
    userAttempt, userTree, userJob,
    userMove("pause", canPause(s), doPause(s)),
    userMove("clear", canClear(s), doClear(s)),
    userMove("reconcile", canReconcile(s), doReconcile(s)),
    userMove("restart", not(s.up) and s.epoch < MAX_EPOCH, restart(s)),
  }

  // Candidate launch executor can fence and cancel an exact unallocated operation before
  // releasing its intent. This is NOT a capability claimed for current main (#622).
  action abortUnallocated = userMove("candidateAbortUnallocated",
    REFERENCE and PLANT != "start-intent" and s.goal.intent != NoIntent
      and not(known(s, ("t1", 1))), doReconcile(s))

  action forceBatch = all {
    batch > 0, s.up, not(hasLiveAttempt(s, "t3")),
    s' = s, pc' = pc, last' = "forceReapBatch", actor' = "user",
    fence' = fence, batch' = 0, notice' = notice, deliveryBit' = deliveryBit,
    recovering' = true, reported' = reported,
  }

  action stopFence = all {
    fence, isStopped(s, ("t3", 1)), s' = s, pc' = pc, last' = "releaseStoppedReceipt",
    actor' = "user", fence' = false, batch' = batch, notice' = notice, recovering' = true,
    reported' = reported, deliveryBit' = deliveryBit,
  }

  action retain = {
    nondet w = TREES.oneOf()
    all {
      canUserReleaseTree(s, w),
      s' = if (PLANT == "retention-release") s else doUserReleaseTree(s, w),
      reported' = if (PLANT == "retention-report") reported else reported.union(Set(w)),
      pc' = pc, last' = "retainForUser", actor' = "user", fence' = fence,
      batch' = batch, notice' = notice, deliveryBit' = deliveryBit, recovering' = true,
    }
  }

  action user = any { userCore, abortUnallocated, forceBatch, stopFence, retain }

  // Desired normal controls, checked separately from existential force recovery.
  val resumeAvailable = not(fence and att(s, ("t3", 1)).proc) or (REFERENCE and PLANT != "receipt")
  val reapAvailable = batch == 0 or tree(s, "w2").creator == batch
    or (REFERENCE and PLANT != "batch" and tree(s, "w2").phase == Removed)
  val controls = resumeAvailable and reapAvailable

  // Internal wake IDs form a two-state equality quotient, not an increasing counter.
  // Main keys notices by the changing run token. Reference keys unchanged outcome/summary.
  action internalWake = {
    val c = ("t1", 1)
    all {
    SLICE == 3, not(recovering), canWake(s),
    s' = doWait(doWake(s)).with("attempts", s.attempts.put(c, att(s, c))),
    pc' = pc, last' = "internalWakeSameContent", actor' = "internal",
    fence' = fence, batch' = batch,
    notice' = if (not(REFERENCE) or PLANT == "notifications") false else notice,
    recovering' = false, reported' = reported, deliveryBit' = deliveryBit,
  }

  }

  action sendNotice = all {
    (SLICE == 3 and s.goal.waiting) or (SLICE == 8 and phaseOf(s, ("t3", 1)) == Idle),
    not(notice), not(recovering),
    s' = s, pc' = pc, last' = "notify", actor' = "internal", fence' = fence,
    batch' = batch, notice' = true, deliveryBit' = not(deliveryBit),
    recovering' = false, reported' = reported,
  }

  action step = any { setup, user, internalWake, sendNotice }
  val strictClean = clean(s) and not(fence) and batch == 0
    and TREES.forall(w => tree(s, w).phase == Retained implies reported.contains(w))
  val summary = { clean: strictClean, actor: actor, last: last, pc: pc,
    intent: s.goal.intent != NoIntent, fence: fence, batch: batch,
    controls: controls, recovering: recovering }
}
