// Stories, step by step. Each step is a guarded move, so a run fails if any guard refuses.
// They show the model reaches its deep states, and they pin down the target behaviour in the
// situations behind the bugs found while writing the model.
//
//   quint test scenarios.qnt
module scenarios {
  import state.* from "./state"
  import launch.* from "./launch"
  import recovery.* from "./recovery"
  import machine.* from "./machine"

  // A refused move has no effect and must be refused.
  action refused(guard: bool): bool = all { not(guard), s' = s, last' = "refused", arg' = 0 }

  // One named move on attempt n.
  action begin = move("begin", latest(s) + 1, canBegin(s), doBegin(s))
  action lock(n: int): bool = move("lock", n, canLock(s, n), doLock(s, n))
  action session(n: int): bool = move("session", n, canSession(s, n), doSession(s, n))
  action intent(n: int): bool = move("intent", n, canIntent(s, n), doIntent(s, n))
  action pane(n: int): bool = move("pane", n, canPane(s, n), doPane(s, n))
  action manifest(n: int): bool = move("manifest", n, canManifest(s, n), doManifest(s, n))
  action claim(n: int): bool = move("claim", n, canClaim(s, n), doClaim(s, n))
  action release(n: int): bool = move("release", n, canRelease(s, n), doRelease(s, n))
  action gateExec(n: int): bool = move("gateExec", n, canGateExec(s, n), doGateExec(s, n))
  action gateTimeout(n: int): bool =
    move("gateTimeout", n, canGateTimeout(s, n), doGateTimeout(s, n))
  action boot(n: int): bool = move("boot", n, canBoot(s, n), doBoot(s, n))
  action prompt(n: int): bool = move("prompt", n, canPrompt(s, n), doPrompt(s, n))
  action dispatch(n: int): bool = move("dispatch", n, canDispatch(s, n), doDispatch(s, n))
  action confirm(n: int): bool = move("confirm", n, canConfirm(s, n), doConfirm(s, n))
  action failLaunch(n: int): bool = move("fail", n, canFail(s, n), doFail(s, n))
  action stopFailed(n: int): bool =
    move("stopFailed", n, canStopFailed(s, n), doStopFailed(s, n))
  action adopt(n: int): bool = move("adopt", n, canAdopt(s, n), doAdopt(s, n))
  action workerDie(n: int): bool = move("workerDie", n, canWorkerDie(s, n), doWorkerDie(s, n))
  action crash = move("parentCrash", 0, s.up, doParentCrash(s))
  action restart =
    move("parentRestart", 0, not(s.up), s.with("up", true).with("epoch", s.epoch + 1))

  action recoverInitialCase(facts: RecoveryFacts): bool = move(
    "recoverInitial",
    0,
    true,
    s.with("recoveryFacts", facts)
      .with("recoveryDecision", initialRecoveryDecision(facts)),
  )

  run initialRecoveryPolicyTest = init
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceDispatched,
      processDead: false,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceNotDispatched,
      processDead: true,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceNotDispatched,
      processDead: false,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceQueued,
      processDead: true,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceNone,
      processDead: true,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceUndecided,
      processDead: true,
    }))
    .then(recoverInitialCase({
      currentAttempt: false,
      exactWorkerEpoch: true,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceDispatched,
      processDead: true,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: false,
      undecidedLaunch: true,
      dispatchEvidence: EvidenceDispatched,
      processDead: true,
    }))
    .then(recoverInitialCase({
      currentAttempt: true,
      exactWorkerEpoch: true,
      undecidedLaunch: false,
      dispatchEvidence: EvidenceDispatched,
      processDead: true,
    }))

  // ---------------------------------------------------------------- Building blocks
  // Every file up to the manifest.
  run manifestTest =
    init.then(begin).then(lock(1)).then(session(1)).then(intent(1)).then(pane(1))
      .then(manifest(1))
      .expect(att(s, 1).manifest and att(s, 1).pane == PaneGate and not(att(s, 1).ready))

  // The commit point and a booted worker.
  run bootedTest =
    manifestTest.then(claim(1)).then(release(1)).then(gateExec(1)).then(boot(1))
      .expect(att(s, 1).pane == PaneWorker and att(s, 1).booted and safety)

  // A later parent's unsaved failure intent is lost when that parent crashes too.
  run laterFailureCrashTest =
    bootedTest.then(crash).then(restart).then(failLaunch(1))
      .expect(att(s, 1).failing)
      .then(crash).expect(not(att(s, 1).failing))
      .then(restart).then(failLaunch(1)).then(stopFailed(1))
      .expect(att(s, 1).noEffect and safety)

  // ---------------------------------------------------------------- Happy path
  run happyLaunchTest =
    bootedTest.then(prompt(1)).then(dispatch(1)).then(confirm(1))
      .expect(att(s, 1).rec == RecStarted and att(s, 1).started and hasTask(att(s, 1)) and safety)

  // A started worker dies. The resume copies its session and asks it to continue.
  run resumeStartedTest =
    happyLaunchTest.then(workerDie(1)).then(begin)
      .expect(att(s, 2).source == 1 and att(s, 2).prompt == PromptContinue)
      .then(lock(2)).then(session(2)).then(intent(2)).then(pane(2)).then(manifest(2))
      .then(claim(2)).then(release(2)).then(gateExec(2)).then(boot(2)).then(prompt(2))
      .then(dispatch(2)).then(confirm(2))
      .expect(att(s, 2).sessionTask and s.name == 2 and safety)

  // The worker resends nothing: a second prompt with the same request id is one receipt.
  run resendIsOneDeliveryTest =
    bootedTest.then(prompt(1)).then(prompt(1)).then(dispatch(1)).then(prompt(1))
      .then(refused(canDispatch(s, 1))).then(confirm(1))
      .expect(att(s, 1).deliveries == 1)

  // ---------------------------------------------------------------- B1
  // The name claim throws after the manifest. The launch never released its gate, so it did
  // nothing, although its manifest exists. The resume starts over with the task.
  run claimFailsAfterManifestTest =
    manifestTest.then(failLaunch(1))
      .expect(att(s, 1).abort and att(s, 1).pane == PaneDead)
      .then(stopFailed(1))
      .expect(att(s, 1).noEffect and att(s, 1).manifest)
      .then(begin)
      .expect(att(s, 2).prompt == PromptTask and att(s, 2).source == 0 and safety)

  // The parent dies between the manifest and launch-ready. Its gate exits. The next parent
  // can't finish the launch and decides it did nothing.
  run crashAfterManifestTest =
    manifestTest.then(crash)
      .expect(att(s, 1).pane == PaneDead)
      .then(restart)
      .then(refused(canClaim(s, 1) or canRelease(s, 1)))
      .then(adopt(1))
      .expect(att(s, 1).noEffect)
      .then(begin)
      .expect(att(s, 2).prompt == PromptTask)

  // The worker dies before it gets ready. The launch released its gate but no turn ran, so
  // the resume still sends the task.
  run workerDiesBeforeReadyTest =
    bootedTest.then(workerDie(1)).then(refused(canPrompt(s, 1))).then(failLaunch(1))
      .then(stopFailed(1))
      .expect(att(s, 1).noEffect and att(s, 1).ready)
      .then(begin)
      .expect(att(s, 2).prompt == PromptTask)

  // ---------------------------------------------------------------- B3
  // The parent dies after the worker dispatched the first prompt, before it saved `started`.
  // The next parent reads the dispatch receipt and records the attempt as started.
  run crashAfterDispatchTest =
    bootedTest.then(prompt(1)).then(dispatch(1)).then(crash).then(restart)
      .then(refused(canAdopt(s, 1)))
      .then(confirm(1))
      .expect(att(s, 1).started and att(s, 1).rec == RecStarted and safety)

  // The same, and the worker died too. Its receipt on disk still proves the task reached a
  // turn, so the launch is started, not a launch that did nothing.
  run crashAfterDispatchWorkerDeadTest =
    bootedTest.then(prompt(1)).then(dispatch(1)).then(workerDie(1)).then(crash).then(restart)
      .then(refused(canAdopt(s, 1)))
      .then(confirm(1))
      .expect(att(s, 1).started and att(s, 1).pane == PaneDead and clean(s))

  // A restarted parent sends the prompt, the worker dispatches it, and that parent dies too.
  // The next one gives up on the launch. The dispatch receipt still makes it started.
  run giveUpAfterDispatchTest =
    bootedTest.then(crash).then(restart).then(prompt(1)).then(dispatch(1)).then(crash)
      .then(restart).then(failLaunch(1)).then(stopFailed(1))
      .expect(att(s, 1).started and not(att(s, 1).noEffect) and safety)

  // The parent dies after it sent the first prompt, before the worker dispatched it. The
  // worker dispatches it anyway. The next parent's resend is the same receipt, and the
  // dispatch receipt makes the attempt started.
  run resendAfterDispatchTest =
    bootedTest.then(prompt(1)).then(crash).then(dispatch(1)).then(restart).then(prompt(1))
      .then(confirm(1))
      .expect(att(s, 1).started and att(s, 1).deliveries == 1 and safety)

  // The parent dies after the commit point. The gate still execs Pi. The next parent sends
  // the first prompt with the same request id.
  run crashAfterReleaseTest =
    manifestTest.then(claim(1)).then(release(1)).then(crash)
      .expect(att(s, 1).pane == PaneGate)
      .then(restart).then(gateExec(1)).then(boot(1)).then(prompt(1)).then(dispatch(1))
      .then(confirm(1))
      .expect(att(s, 1).started and att(s, 1).deliveries == 1)

  // ---------------------------------------------------------------- Queued is not started
  // The worker queues the prompt and dies before it dispatches it. Nothing reached the
  // session, so the launch did nothing and the resume sends the task again.
  run queuedPromptLostTest =
    bootedTest.then(prompt(1)).then(workerDie(1))
      .then(refused(canConfirm(s, 1)))
      .then(failLaunch(1)).then(stopFailed(1))
      .expect(att(s, 1).noEffect and not(att(s, 1).started))
      .then(begin)
      .expect(att(s, 2).prompt == PromptTask)

  // A restarted parent sends the first prompt, and the worker dies before it dispatches it.
  // The next look at the launch finds nothing dispatched and no process, so it did nothing.
  run queuedThenAdoptedTest =
    bootedTest.then(crash).then(restart).then(prompt(1)).then(workerDie(1))
      .then(refused(canConfirm(s, 1)))
      .then(adopt(1))
      .expect(att(s, 1).noEffect and not(att(s, 1).started) and clean(s))

  // ---------------------------------------------------------------- A launch that never gets ready
  // After a restart the worker execs but never answers. The parent gives up on it, stops it
  // and decides it did nothing.
  run hungAfterRestartTest =
    manifestTest.then(claim(1)).then(release(1)).then(crash).then(restart).then(gateExec(1))
      .then(refused(canAdopt(s, 1)))
      .then(failLaunch(1)).then(stopFailed(1))
      .expect(att(s, 1).noEffect and att(s, 1).pane == PaneDead and clean(s))

  // The launch fails right after the commit point, before the gate exec'd Pi. The stop ends
  // the gate shell, which has no socket to ask, and nothing ran.
  run failBeforeExecTest =
    manifestTest.then(claim(1)).then(release(1)).then(failLaunch(1))
      .expect(att(s, 1).pane == PaneGate)
      .then(stopFailed(1))
      .expect(att(s, 1).noEffect and att(s, 1).pane == PaneDead and clean(s))

  // The gate gives up before the commit point. The released launch never runs Pi.
  run gateTimeoutTest =
    manifestTest.then(gateTimeout(1)).then(claim(1)).then(release(1))
      .then(refused(canGateExec(s, 1)))
      .then(failLaunch(1)).then(stopFailed(1))
      .expect(att(s, 1).noEffect)

  // ---------------------------------------------------------------- A failed resume
  // A resume of a started resume fails before its worker takes the prompt. It did nothing,
  // and it keeps the source and the prompt a further resume would start over with.
  run failedResumeTest =
    resumeStartedTest.then(workerDie(2)).then(begin)
      .then(lock(3)).then(session(3)).then(intent(3)).then(pane(3)).then(manifest(3))
      .then(failLaunch(3)).then(stopFailed(3))
      .expect(att(s, 3).noEffect and att(s, 3).source == 2 and att(s, 3).prompt == PromptContinue)

  // A failed first resume falls back to the same source as the resume itself.
  run failedFirstResumeTest =
    happyLaunchTest.then(workerDie(1)).then(begin)
      .then(lock(2)).then(session(2)).then(failLaunch(2)).then(stopFailed(2)).then(begin)
      .expect(att(s, 3).source == 1 and att(s, 3).prompt == PromptContinue)

  // ---------------------------------------------------------------- Recovery
  // Recovery from a parent that died mid-launch leaves every attempt decided.
  run recoveryAfterCrashTest =
    bootedTest.then(prompt(1)).then(crash)
      .expect(clean(recover(s)) and att(recover(s), 1).noEffect)
}
