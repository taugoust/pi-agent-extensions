// Stories, step by step. Each step is a guarded move, so a run fails if any guard refuses.
// They reach the deep states, and they pin down the target behaviour in the interleavings
// behind each bug found while writing the model.
//
//   quint test scenarios.qnt
module scenarios {
  import state.* from "./state"
  import ops.* from "./ops"
  import recovery.* from "./recovery"
  import jobstore.* from "./jobstore"

  // A refused move has no effect and must be refused.
  action refused(guard: bool): bool = all { not(guard), s' = s, last' = "refused" }

  // ---------------------------------------------------------------- Building blocks
  action startBegin(p: str, j: str, sess: str): bool =
    move("startBegin", canStartBegin(s, p, j, sess), doStartBegin(s, p, j, sess))
  action startLockState(p: str): bool =
    move("startLockState", canStartLockState(s, p), doStartLockState(s, p))
  action startCreate(p: str): bool = move("startCreate", canStartCreate(s, p), doStartCreate(s, p))
  action startSpawn(p: str): bool = move("startSpawn", canStartSpawn(s, p), doStartSpawn(s, p))
  action startWriteLaunch(p: str): bool =
    move("startWriteLaunch", canStartWriteLaunch(s, p), doStartWriteLaunch(s, p))
  action startReady(p: str): bool = move("startReady", canStartReady(s, p), doStartReady(s, p))
  action cmdExit(j: str, code: int): bool =
    move("cmdExit", canCmdExit(s, j, code), doCmdExit(s, j, code))
  action runnerPublish(j: str): bool =
    move("runnerPublish", canRunnerPublish(s, j), doRunnerPublish(s, j))
  action runnerCrash(j: str): bool = move("runnerCrash", canRunnerCrash(s, j), doRunnerCrash(s, j))
  action crash(p: str): bool = move("crash", canCrash(s, p), doCrash(s, p))
  action restart(p: str): bool = move("restart", canRestart(s, p), doRestart(s, p))
  action readBegin(p: str, j: str): bool =
    move("readBegin", canReadBegin(s, p, j), doReadBegin(s, p, j))
  action readProbe(p: str): bool = move("readProbe", canReadProbe(s, p), doReadProbe(s, p))
  action readEnd(p: str): bool = move("readEnd", canReadEnd(s, p), doReadEnd(s, p))
  action outputBegin(p: str, j: str): bool =
    move("outputBegin", canOutputBegin(s, p, j), doOutputBegin(s, p, j))
  action outputRead(p: str): bool = move("outputRead", canOutputRead(s, p), doOutputRead(s, p))
  action cancelBegin(p: str, j: str): bool =
    move("cancelBegin", canCancelBegin(s, p, j), doCancelBegin(s, p, j))
  action cancelKill(p: str): bool = move("cancelKill", canCancelKill(s, p), doCancelKill(s, p))
  action reapBegin(p: str, j: str, mode: str): bool =
    move("reapBegin", canReapBegin(s, p, j, mode), doReapBegin(s, p, j, mode))
  action reapLockJob(p: str): bool = move("reapLockJob", canReapLockJob(s, p), doReapLockJob(s, p))
  action reapCheck(p: str): bool = move("reapCheck", canReapCheck(s, p), doReapCheck(s, p))
  action reapRemove(p: str): bool = move("reapRemove", canReapRemove(s, p), doReapRemove(s, p))
  action reapRename(p: str): bool = move("reapRename", canReapRename(s, p), doReapRename(s, p))
  action reapDelete(p: str): bool = move("reapDelete", canReapDelete(s, p), doReapDelete(s, p))
  action reapFinish(p: str): bool = move("reapFinish", canReapFinish(s, p), doReapFinish(s, p))
  action cleanup(p: str): bool = move("cleanup", canCleanup(s, p), doCleanup(s, p))
  action graceElapse(j: str): bool = move("graceElapse", canGraceElapse(s, j), doGraceElapse(s, j))
  action receiptExpire(j: str): bool =
    move("receiptExpire", canReceiptExpire(s, j), doReceiptExpire(s, j))

  // p1 starts j1 in session s1 and its command runs.
  run startedTest =
    init
      .then(startBegin("p1", "j1", "s1"))
      .then(startLockState("p1"))
      .then(startCreate("p1"))
      .then(startSpawn("p1"))
      .then(startWriteLaunch("p1"))
      .then(startReady("p1"))
      .expect(job(s, "j1").runner == RRun and job(s, "j1").pane and isIdle(s, "p1"))

  // The command completes and p1 reads its output.
  run completedTest =
    startedTest
      .then(cmdExit("j1", 0))
      .then(runnerPublish("j1"))
      .then(outputBegin("p1", "j1"))
      .then(outputRead("p1"))
      .expect(job(s, "j1").result == Done("completed") and job(s, "j1").retrieved)

  // ---------------------------------------------------------------- Happy path
  // Another process auto-reaps the retrieved job: Session, Job, check, Retention, intent,
  // rename, delete, drop the intent.
  run autoReapTest =
    completedTest
      .then(reapBegin("p2", "j1", "expired"))
      .then(reapLockJob("p2"))
      .then(reapCheck("p2"))
      .then(reapRemove("p2"))
      .then(reapRename("p2"))
      .then(reapDelete("p2"))
      .then(reapFinish("p2"))
      .expect(job(s, "j1").dir == DirGone and job(s, "j1").intent == NoIntent and
        not(job(s, "j1").pane) and ALL_LOCKS.forall(l => s.locks.get(l) == LkFree))

  // A job that nobody read is never auto-reaped.
  run unreadIsKeptTest =
    startedTest
      .then(cmdExit("j1", 1))
      .then(runnerPublish("j1"))
      .then(reapBegin("p2", "j1", "expired"))
      .expect(job(s, "j1").dir == DirLive and isIdle(s, "p2"))

  // The limit refuses a second unfinished job, then admits it once the first finished.
  run limitTest =
    startedTest
      .then(startBegin("p2", "j2", "s2"))
      .then(startLockState("p2"))
      .then(startCreate("p2"))
      .then(all { assert(job(s, "j2").dir == DirNone and s.refused == 1), cmdExit("j1", 0) })
      .then(runnerPublish("j1"))
      .then(startBegin("p2", "j2", "s2"))
      .then(startLockState("p2"))
      .then(startCreate("p2"))
      .expect(live(s, "j2"))

  // Two starts in one session queue on the Session lock.
  run sessionLockTest =
    init
      .then(startBegin("p1", "j1", "s1"))
      .then(refused(canStartBegin(s, "p2", "j2", "s1")))
      .then(startLockState("p1"))
      .then(startCreate("p1"))
      .then(startBegin("p2", "j2", "s1"))
      .expect(at(s, "p2", "start", "session"))

  // ---------------------------------------------------------------- Locks
  // A process dies holding Job. A live holder is never robbed, a dead one is.
  run deadHolderTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(refused(canOutputBegin(s, "p2", "j1")))
      .then(crash("p1"))
      .then(outputBegin("p2", "j1"))
      .then(outputRead("p2"))
      .expect(s.steals == 1 and s.locks.get(LkJob("j1")) == LkFree)

  // A restarted process is a new incarnation. It can't keep its old self's locks either.
  run restartedHolderTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(crash("p1"))
      .then(restart("p1"))
      .then(reapBegin("p1", "j1", "tool"))
      .expect(s.steals == 1 and s.locks.get(LkJob("j1")) == LkHeld(("p1", 1)))

  // ---------------------------------------------------------------- Crashes during removal
  // A crash after the intent, before the rename: the job stays readable, and the next reap
  // only finishes the verified removal.
  run crashBeforeRenameTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(reapCheck("p1"))
      .then(reapRemove("p1"))
      .then(crash("p1"))
      .then(cleanup("p2"))
      .then(all { assert(live(s, "j1") and job(s, "j1").intent == Pending), readBegin("p2", "j1") })
      .then(readProbe("p2"))
      .then(all {
        assert(proc(s, "p2").view == VStatus("completed")),
        reapBegin("p2", "j1", "tool"),
      })
      .then(reapCheck("p2"))
      .then(all { assert(opOf(s, "p2").fast), reapRemove("p2") })
      .then(reapDelete("p2"))
      .then(reapFinish("p2"))
      .expect(job(s, "j1").dir == DirGone and job(s, "j1").intent == NoIntent)

  // A crash after the rename: readers get the result from the intent, and cleanup finishes the
  // removal and keeps a receipt for a day.
  run crashAfterRenameTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(reapCheck("p1"))
      .then(reapRemove("p1"))
      .then(reapRename("p1"))
      .then(crash("p1"))
      .then(readBegin("p2", "j1"))
      .then(all { assert(proc(s, "p2").view == VStatus("completed")), cleanup("p2") })
      .then(all {
        assert(job(s, "j1").dir == DirGone and job(s, "j1").intent == Receipt),
        receiptExpire("j1"),
      })
      .then(cleanup("p2"))
      .then(readBegin("p2", "j1"))
      .expect(job(s, "j1").intent == NoIntent and proc(s, "p2").view == VGone)

  // Cleanup races a live reaper between rename and delete. Both delete, nothing is left.
  run cleanupRacesReaperTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(reapCheck("p1"))
      .then(reapRemove("p1"))
      .then(reapRename("p1"))
      .then(cleanup("p2"))
      .then(reapDelete("p1"))
      .expect(job(s, "j1").dir == DirGone and job(s, "j1").intent == NoIntent and isIdle(s, "p1"))

  // Cleanup leaves a removal alone while its directory exists: its reaper may still run.
  run cleanupSparesLiveTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(reapCheck("p1"))
      .then(reapRemove("p1"))
      .then(cleanup("p2"))
      .then(reapRename("p1"))
      .then(reapDelete("p1"))
      .then(reapFinish("p1"))
      .expect(job(s, "j1").dir == DirGone and job(s, "j1").intent == NoIntent)

  // ---------------------------------------------------------------- Results
  // The runner dies, and a reconciling read publishes lost. A later cancel can't change it.
  run lostTest =
    startedTest
      .then(runnerCrash("j1"))
      .then(readBegin("p2", "j1"))
      .then(readProbe("p2"))
      .then(readEnd("p2"))
      .then(cancelBegin("p1", "j1"))
      .expect(job(s, "j1").result == Done("lost") and proc(s, "p2").view == VStatus("lost"))

  // A reader probes a dead runner, then a cancel publishes first. The reader reports the
  // durable cancelled, not its own lost (the pane-adoption path reports its guess, B-pane).
  run readerReportsDurableTest =
    startedTest
      .then(cancelBegin("p1", "j1"))
      .then(runnerCrash("j1"))
      .then(readBegin("p2", "j1"))
      .then(readProbe("p2"))
      .then(cancelKill("p1"))
      .then(readEnd("p2"))
      .expect(job(s, "j1").result == Done("cancelled") and
        proc(s, "p2").view == VStatus("cancelled"))

  // A running command is cancelled.
  run cancelTest =
    startedTest
      .then(cancelBegin("p2", "j1"))
      .then(cancelKill("p2"))
      .expect(job(s, "j1").result == Done("cancelled"))

  // B6: the command exits 0, then the cancel request arrives before the runner publishes.
  // The runner must publish completed. The code publishes cancelled.
  run cancelAfterExitTest =
    startedTest
      .then(cmdExit("j1", 0))
      .then(cancelBegin("p2", "j1"))
      .then(runnerPublish("j1"))
      .then(cancelKill("p2"))
      .expect(job(s, "j1").result == Done("completed"))

  // The starter dies before launch. The runner gives up, and the job is failed.
  run starterCrashTest =
    init
      .then(startBegin("p1", "j1", "s1"))
      .then(startLockState("p1"))
      .then(startCreate("p1"))
      .then(startSpawn("p1"))
      .then(crash("p1"))
      .expect(job(s, "j1").result == Done("failed") and not(runnerAlive(job(s, "j1").runner)))

  // The starter dies before spawning. After the grace a read publishes lost.
  run neverLaunchedTest =
    init
      .then(startBegin("p1", "j1", "s1"))
      .then(startLockState("p1"))
      .then(startCreate("p1"))
      .then(crash("p1"))
      .then(readBegin("p2", "j1"))
      .then(readProbe("p2"))
      .then(all { assert(proc(s, "p2").view == VStatus("starting")), graceElapse("j1") })
      .then(readBegin("p2", "j1"))
      .then(readProbe("p2"))
      .expect(job(s, "j1").result == Done("lost"))

  // ---------------------------------------------------------------- Bugs
  // Torn read: a reader has read metadata.json, then the job is reaped up to the rename.
  // The reader must report the job gone or finished. The code reports "starting".
  run tornReadTest =
    completedTest
      .then(readBegin("p2", "j1"))
      .then(reapBegin("p1", "j1", "tool"))
      .then(reapCheck("p1"))
      .then(reapRemove("p1"))
      .then(reapRename("p1"))
      .then(readProbe("p2"))
      .expect(proc(s, "p2").view == VGone and proc(s, "p2").viewSeen == Done("completed"))

  // Pane leak: the starter dies after the pane was split, before launch.json. The runner
  // fails. A reap must still close the dead pane. The code knows the pane only from launch.json.
  run starterCrashPaneTest =
    starterCrashTest
      .then(restart("p1"))
      .then(reapBegin("p2", "j1", "tool"))
      .then(reapCheck("p2"))
      .then(reapRemove("p2"))
      .then(reapRename("p2"))
      .then(reapDelete("p2"))
      .then(reapFinish("p2"))
      .expect(job(s, "j1").dir == DirGone and not(job(s, "j1").pane))

  // Pane leak: another process cancels and reaps the job between the split and launch.json.
  // The reaper closes the dead pane, then the starter's launch.json write fails.
  run reapDuringLaunchTest =
    init
      .then(startBegin("p1", "j1", "s1"))
      .then(startLockState("p1"))
      .then(startCreate("p1"))
      .then(startSpawn("p1"))
      .then(cancelBegin("p2", "j1"))
      .then(reapBegin("p2", "j1", "tool"))
      .then(reapCheck("p2"))
      .then(reapRemove("p2"))
      .then(reapRename("p2"))
      .then(reapDelete("p2"))
      .then(reapFinish("p2"))
      .then(startWriteLaunch("p1"))
      .expect(job(s, "j1").dir == DirGone and not(job(s, "j1").pane) and
        not(runnerAlive(job(s, "j1").runner)) and isIdle(s, "p1"))

  // ---------------------------------------------------------------- Recovery
  // Everything dies in the middle of a removal and a start. Recovery ends clean.
  run recoveryTest =
    completedTest
      .then(reapBegin("p1", "j1", "tool"))
      .then(reapCheck("p1"))
      .then(reapRemove("p1"))
      .then(startBegin("p2", "j2", "s2"))
      .then(startLockState("p2"))
      .then(startCreate("p2"))
      .expect(clean(recover(s)))
}
