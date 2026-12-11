// Reference-only user controls stay out of the product differential scenario corpus.
module recovery_scenarios {
  import state.* from "../state"
  import queries.* from "../queries"
  import attempts.* from "../attempts"
  import goals.* from "../goals"
  import worktrees.* from "../worktrees"
  import jobs.* from "../jobs"
  import recovery.* from "../recovery"
  import userControls.* from "../userControls"
  import lifecycle.* from "../lifecycle"
  import scenarios.* from "../scenarios"

  run unallocatedIntentIsNotSilentlyRecoveredTest =
    init
      .then(move("goalCreate", canCreate(s), doCreate(s)))
      .then(move("goalStart", canStart(s), doWriteIntent(s)))
      .expect(not(clean(recover(s))) and recover(s).epoch == s.epoch)

  run staleLockUserRecoveryTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("parentCrash", s.up, s.with("up", false)))
      .then(move("parentRestart", not(s.up), restart(s)))
      .expect(not(clean(s)) and clean(recover(s)))

  run retainedDirtyWorkIsNotDeletedTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("releaseGate", canReleaseGate(s, p1), doReleaseGate(s, p1)))
      .then(move("firstPrompt", canFirstPrompt(s, p1), doFirstPrompt(s, p1)))
      .then(move("edit", canEdit(s, p1), doEdit(s, p1)))
      .then(move("candidateForceStop", canUserStop(s, p1), doUserStop(s, p1)))
      .expect(not(clean(s)))
      .then(move("reap", canReapBy(s, p1), doReap(s, p1)))
      .expect(not(clean(s)))
      .then(move("retain", canUserReleaseTree(s, "w2"), doUserReleaseTree(s, "w2")))
      .expect(clean(s) and tree(s, "w2").dirty and tree(s, "w2").branch)

  run stoppedGoalHeldCoordinatorIsNotCleanTest =
    goalRunningTest
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("candidateForceStop", canUserStop(s, c1), doUserStop(s, c1)))
      .expect(not(clean(s)) and clean(recover(s)))
}
