// The attempt state machine. One phase per attempt and nothing else decides where it is.
//
//   Pending ──commit──▶ Starting ──first prompt──▶ Running ◀──prompt── Idle
//      │                  │  │                       │  │              │
//      │ abandon          │  └─launch fails──┐       │  └──settle─────▶│
//      ▼                  ▼                  ▼       ▼                 │ exit
//   Stopped ◀─────────────── observe death ◀── crash (any live phase)  ▼
//      │                                                            Stopping ──seal──▶ (gone)
//      └──reap──▶ Reaped
//
// Every move has a guard (can...) and an effect (do...). Moves that touch other parts of the
// state (jobs, trees, requests) say so in their effect.
module attempts {
  import state.* from "./state"
  import queries.* from "./queries"

  pure def setAttempt(s: S, a: AttemptId, x: Attempt): S =
    s.with("attempts", s.attempts.put(a, x))

  // Cancel every running job of an owner. Used when its worker stops or is reaped.
  pure def cancelJobsOf(s: S, o: Owner): S =
    s.with("jobs", s.jobs.keys().mapBy(j => {
      val x = s.jobs.get(j)
      if (x.phase == JobRunning and x.owner == o)
        x.with("phase", JobCancelled).with("quiet", 0).with("progressKnown", true)
          .with("stallNotified", false)
      else x
    }))

  // An owner with a running job or a watch still going. The worker's prepare_reap refuses
  // then (background-job/manager.ts reapSessionLocked, background-job/index.ts prepareReap).
  pure def jobsBusy(s: S, o: Owner): bool =
    s.jobs.keys().exists(j => and {
      s.jobs.get(j).owner == o,
      s.jobs.get(j).phase == JobRunning or s.watches.get(j).phase == Watching,
    })

  // Status attention only. Stalled jobs do not stop the attempt or become delivered work.
  pure def waitingOnStalledJobs(s: S, a: AttemptId): bool = {
    val owned = runningJobsOf(s, ByAttempt(a))
    and {
      phaseOf(s, a) == Idle, att(s, a).proc, requestsOf(s, a) == Set(),
      owned != Set(), owned.forall(j => job(s, j).quiet == 2 and job(s, j).progressKnown),
    }
  }

  pure def dropRequestsOf(s: S, a: AttemptId): S =
    s.with("requests", s.requests.filter(r => r._1 != a))

  // ---------------------------------------------------------------- Launch
  // Who launches a task: the root session, or the current attempt of its parent task.
  pure def validOwner(s: S, t: str, o: Owner): bool = match o {
    | Root => parentTask(t) == ""
    | ByAttempt(p) => parentTask(t) == p._1 and isCurrent(s, p)
  }

  // The tree a new attempt can work in: a fresh one, its own released tree, or the tree its
  // owner is attached to (a borrow).
  pure def treeAvailable(s: S, t: str, o: Owner): bool = {
    val w = treeOf(t)
    if (createsTree(t))
      tree(s, w).phase == NoTree or reusable(s, w, t)
    else match o {
      | Root => false
      | ByAttempt(p) => and {
        tree(s, w).phase == Ready,
        tree(s, w).attached.contains(p),
        not(tree(s, w).completed),
        tree(s, w).lock == Free,
      }
    }
  }

  // A new attempt needs: a valid owner that can act, no other live attempt of the task (the
  // previous one is proven stopped), a free attempt number, a tree, and for a coordinator a
  // Goal launch intent naming exactly this number.
  pure def canLaunch(s: S, t: str, o: Owner): bool = {
    val n = latest(s, t) + 1
    and {
      canAct(s, o),
      validOwner(s, t, o),
      not(hasLiveAttempt(s, t)),
      n <= MAX_ATTEMPT,
      treeAvailable(s, t, o),
      if (isCoordinator(t)) intentFor(s, n) and not(s.goal.preflightNoEffect) else true,
    }
  }

  pure def doLaunch(s: S, t: str, o: Owner): S = {
    val n = latest(s, t) + 1
    val a = (t, n)
    val w = treeOf(t)
    val x: Attempt = {
      phase: Pending, proc: false, gate: false, outcome: NoOutcome, runNo: 0, verified: 0,
      notified: 0, sealed: false, owner: o,
    }
    val tr = tree(s, w)
    // A fresh tree is prepared under its record lock. Reuse and borrow attach directly.
    val tr2 =
      if (tr.phase == NoTree)
        tr.with("phase", Preparing).with("creator", n).with("lock", HeldBy(s.epoch))
      else if (createsTree(t))
        tr.with("creator", n).with("attached", Set(a))
      else tr.with("attached", tr.attached.union(Set(a)))
    setAttempt(s, a, x).with("trees", s.trees.set(w, tr2))
  }

  // The launcher starts the worker process behind its gate. The tree must be ready and
  // attached first, so a crash in between can't leave a worker without its checkout.
  pure def canCommit(s: S, a: AttemptId): bool = and {
    s.up,
    phaseOf(s, a) == Pending,
    tree(s, treeOf(a._1)).phase == Ready,
    tree(s, treeOf(a._1)).attached.contains(a),
  }

  pure def doCommit(s: S, a: AttemptId): S =
    setAttempt(s, a, att(s, a).with("phase", Starting).with("proc", true))

  // The gate is released by the launcher, so only while the parent runs.
  pure def canReleaseGate(s: S, a: AttemptId): bool =
    s.up and phaseOf(s, a) == Starting and att(s, a).proc and not(att(s, a).gate)

  pure def doReleaseGate(s: S, a: AttemptId): S = setAttempt(s, a, att(s, a).with("gate", true))

  // The first prompt carries the task. A coordinator's first prompt also bootstraps its Goal,
  // so the Goal must hold this exact attempt.
  pure def canFirstPrompt(s: S, a: AttemptId): bool = and {
    s.up,
    phaseOf(s, a) == Starting,
    att(s, a).proc,
    att(s, a).gate,
    if (isCoordinator(a._1)) goalHolds(s, a) else true,
  }

  pure def startRun(x: Attempt): Attempt =
    x.with("phase", Running).with("runNo", x.runNo + 1).with("outcome", NoOutcome)

  pure def doFirstPrompt(s: S, a: AttemptId): S = setAttempt(s, a, startRun(att(s, a)))

  // Startup failed or timed out. The launcher kills what it started. If the gate never
  // opened, the attempt provably did nothing.
  pure def canLaunchFail(s: S, a: AttemptId): bool = s.up and phaseOf(s, a) == Starting

  pure def doLaunchFail(s: S, a: AttemptId): S = {
    val x = att(s, a)
    setAttempt(s, a, x.with("phase", Stopped).with("proc", false)
      .with("outcome", if (x.gate) Failed else NoEffect))
  }

  // A recorded launch whose launcher never ran, for example after a parent crash.
  pure def canAbandon(s: S, a: AttemptId): bool = phaseOf(s, a) == Pending and controllable(s, a)

  pure def doAbandon(s: S, a: AttemptId): S = {
    val w = treeOf(a._1)
    val s2 = setAttempt(s, a, att(s, a).with("phase", Stopped).with("outcome", NoEffect))
    val detached = tree(s2, w).attached.exclude(Set(a))
    s2.with("trees", s2.trees.set(w, tree(s2, w).with("attached", detached)))
  }

  // ---------------------------------------------------------------- Runs
  pure val SETTLED_OUTCOMES = Set(Delivered, Partial, Blocked, Failed)

  pure def canSettle(s: S, a: AttemptId): bool = phaseOf(s, a) == Running and att(s, a).proc

  // A run can't settle while it waits for an answer. The worker blocks on its request.
  pure def canSettleWith(s: S, a: AttemptId): bool = canSettle(s, a) and requestsOf(s, a) == Set()

  pure def doSettle(s: S, a: AttemptId, o: Outcome): S =
    setAttempt(s, a, att(s, a).with("phase", Idle).with("outcome", o))

  // The native plain-worker boundary includes parent publication and process exit. Goal,
  // job-waiting and verification-waiting reports still use doSettle, not this completion.
  pure def doPlainComplete(s: S, a: AttemptId, o: Outcome): S =
    setAttempt(s, a, att(s, a).with("phase", Stopped).with("proc", false)
      .with("outcome", o).with("notified", att(s, a).runNo))

  // A live waiter can receive another run. A finished plain worker resumes its saved session
  // in the next attempt. Coordinators are prompted only through their Goal (goals.qnt).
  pure def canPrompt(s: S, a: AttemptId): bool = and {
    not(isCoordinator(a._1)),
    requestsOf(s, a) == Set(),
    isCurrent(s, a),
    if (att(s, a).proc)
      phaseOf(s, a) == Idle and canAct(s, att(s, a).owner)
    else and {
      isStopped(s, a),
      canLaunch(s, a._1, att(s, a).owner),
      tree(s, treeOf(a._1)).phase == Ready,
    },
  }

  pure def doPrompt(s: S, a: AttemptId): S =
    if (att(s, a).proc) setAttempt(s, a, startRun(att(s, a)))
    else {
      val successor = (a._1, latest(s, a._1) + 1)
      val launched = doLaunch(s, a._1, att(s, a).owner)
      doFirstPrompt(doReleaseGate(doCommit(launched, successor), successor), successor)
    }

  // The worker cancel RPC ends the run, its open requests and its running jobs. Pi is still
  // alive at this boundary. The finite public-manager envelope follows it with an exit RPC.
  // On an idle worker it ends a pending idle decision, so the worker isn't left waiting for
  // an answer that will never come.
  pure def canCancel(s: S, a: AttemptId): bool = and {
    phaseOf(s, a) == Running or (phaseOf(s, a) == Idle and requestsOf(s, a) != Set()),
    att(s, a).proc,
    controllable(s, a),
  }

  pure def doCancel(s: S, a: AttemptId): S = {
    val x = att(s, a)
    val s2 = setAttempt(s, a, x.with("phase", Idle)
      .with("outcome", if (x.phase == Running) Cancelled else x.outcome))
    cancelJobsOf(dropRequestsOf(s2, a), ByAttempt(a))
  }

  // Verification belongs to one run. A new prompt makes it stale on its own.
  pure def canVerify(s: S, a: AttemptId): bool = and {
    phaseOf(s, a) == Idle,
    att(s, a).proc,
    att(s, a).outcome == Delivered,
    att(s, a).verified < att(s, a).runNo,
  }

  pure def doVerify(s: S, a: AttemptId): S =
    setAttempt(s, a, att(s, a).with("verified", att(s, a).runNo))

  // Accepted means settled, delivered, verified for this run, and not waiting on anything.
  pure def acceptedDelivery(s: S, a: AttemptId): bool = and {
    known(s, a),
    phaseOf(s, a) == Idle,
    att(s, a).outcome == Delivered,
    att(s, a).verified == att(s, a).runNo,
    requestsOf(s, a) == Set(),
  }

  // ---------------------------------------------------------------- Exit
  // A live checkpoint worker can be asked to exit on reap or owner loss. From here it accepts
  // no prompts, so a prompt can't race the exit. Plain completion uses doPlainComplete instead.
  pure def canRequestExit(s: S, a: AttemptId): bool = and {
    phaseOf(s, a) == Idle,
    att(s, a).proc,
    requestsOf(s, a) == Set(),
    controllable(s, a) or ownerGone(s, att(s, a).owner),
  }

  pure def doRequestExit(s: S, a: AttemptId): S =
    setAttempt(s, a, att(s, a).with("phase", Stopping))

  // The worker cleans up before it exits. Its children must already be stopped, and its jobs
  // and watches must be over. A worker whose job still runs refuses to seal. Then the process
  // is gone. The manager still has to observe that.
  pure def canSeal(s: S, a: AttemptId): bool = and {
    phaseOf(s, a) == Stopping,
    att(s, a).proc,
    children(s, a).forall(c => isStopped(s, c)),
    not(jobsBusy(s, ByAttempt(a))),
  }

  pure def doSeal(s: S, a: AttemptId): S =
    setAttempt(s, a, att(s, a).with("proc", false).with("sealed", true))

  // ---------------------------------------------------------------- Failure
  // Any worker process can die at any time.
  pure def canCrash(s: S, a: AttemptId): bool = known(s, a) and att(s, a).proc

  pure def doCrash(s: S, a: AttemptId): S = setAttempt(s, a, att(s, a).with("proc", false))

  // The manager moves an attempt to Stopped only on proof that its process is gone. A run
  // that was cut short is lost. Open requests die with it, and so do its running jobs: no
  // job outlives the worker that owns it.
  pure def canObserveDeath(s: S, a: AttemptId): bool = and {
    controllable(s, a),
    Set(Starting, Running, Idle, Stopping).contains(phaseOf(s, a)),
    not(att(s, a).proc),
  }

  pure def deathOutcome(x: Attempt): Outcome =
    if (x.phase == Starting) (if (x.gate) Lost else NoEffect)
    else if (x.phase == Running) Lost
    else x.outcome

  pure def doObserveDeath(s: S, a: AttemptId): S = {
    val x = att(s, a)
    val s2 = setAttempt(s, a, x.with("phase", Stopped).with("outcome", deathOutcome(x)))
    cancelJobsOf(dropRequestsOf(s2, a), ByAttempt(a))
  }

  // ---------------------------------------------------------------- Reap
  // Reap is one step: leftover jobs are killed, their watches drained, and the attempt is
  // detached from every tree. A dead unsealed worker can be reaped, its leftovers are killed.
  pure def canReapBy(s: S, a: AttemptId): bool = canReap(s, a) and controllable(s, a)

  // An attempt reaps itself automatically only after its completion reached its owner and
  // descendants are reaped. Once an owner is stopped, it may reap any settled child regardless
  // of whether the child's completion reached that owner.
  pure def canAutoReap(s: S, a: AttemptId): bool = and {
    canReap(s, a),
    att(s, a).notified == att(s, a).runNo,
  }

  pure def canAutoReapDescendant(s: S, a: AttemptId): bool = match att(s, a).owner {
    | Root => false
    | ByAttempt(p) => and {
      phaseOf(s, a) == Stopped,
      goalLeft(s, a),
      phaseOf(s, p) == Stopped,
      att(s, p).notified == att(s, p).runNo,
      children(s, a).forall(c => phaseOf(s, c) == Reaped),
    }
  }

  // A bounded bottom-up closure predicate. The task graph has one worker-child level, so a
  // stopped owner can settle after each direct child is already reaped or auto-reap eligible.
  pure def autoReapClosureCanReap(s: S, a: AttemptId): bool =
    phaseOf(s, a) == Reaped or canAutoReap(s, a) or canAutoReapDescendant(s, a) or and {
      phaseOf(s, a) == Stopped,
      goalLeft(s, a),
      att(s, a).notified == att(s, a).runNo,
      children(s, a).forall(c =>
        phaseOf(s, c) == Reaped or canAutoReap(s, c) or canAutoReapDescendant(s, c)),
    }

  pure def doAutoReap(s: S, a: AttemptId): S = doReap(s, a)

  pure def doReap(s: S, a: AttemptId): S = {
    val stopped = setAttempt(s, a, att(s, a).with("phase", Reaped))
    val s2 = stopped.with("jobs", stopped.jobs.keys().mapBy(j => {
      val x = stopped.jobs.get(j)
      if (x.owner == ByAttempt(a) and x.phase != NoJob) x.with("phase", JobReaped) else x
    }))
    val s3 = s2.with("watches", s2.watches.keys().mapBy(j => {
      val wt = s2.watches.get(j)
      if (s2.jobs.get(j).owner == ByAttempt(a) and wt.phase == Watching)
        { phase: WatchDone, scanned: s2.jobs.get(j).log }
      else wt
    }))
    s3.with("trees", s3.trees.keys().mapBy(w =>
      s3.trees.get(w).with("attached", s3.trees.get(w).attached.exclude(Set(a)))))
  }

  // ---------------------------------------------------------------- Notification
  // Each finished run reaches its owner exactly once. The run number is the dedupe key and it
  // is durable, so a reload can't deliver it again.
  pure def canNotify(s: S, a: AttemptId): bool = and {
    known(s, a),
    Set(Idle, Stopping, Stopped).contains(phaseOf(s, a)),
    att(s, a).outcome != NoOutcome,
    att(s, a).runNo > att(s, a).notified,
    reachable(s, att(s, a).owner),
  }

  pure def doNotify(s: S, a: AttemptId): S =
    setAttempt(s, a, att(s, a).with("notified", att(s, a).runNo))

  // ---------------------------------------------------------------- Requests
  // A running worker asks its owner for guidance or the user a question, and waits. An idle
  // worker asks its owner for an idle decision.
  pure def requestPhase(k: str): Phase = if (k == "idle") Idle else Running

  pure def canRequest(s: S, a: AttemptId, k: str): bool = and {
    phaseOf(s, a) == requestPhase(k),
    att(s, a).proc,
    not(s.requests.contains((a, k))),
    if (k == "idle") requestsOf(s, a) == Set() else true,
  }

  pure def doRequest(s: S, a: AttemptId, k: str): S =
    s.with("requests", s.requests.union(Set((a, k))))

  // Guidance and idle decisions come from the owner. A question comes from the user, through
  // the root session.
  pure def canReply(s: S, a: AttemptId, k: str): bool = and {
    s.requests.contains((a, k)),
    if (k == "question") s.up else controllable(s, a),
  }

  pure def doReply(s: S, a: AttemptId, k: str): S =
    s.with("requests", s.requests.exclude(Set((a, k))))
}
