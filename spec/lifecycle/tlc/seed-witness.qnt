module seed_witness {
  import state.* from "../state"
  import queries.* from "../queries"
  import attempts.* from "../attempts"
  import goals.* from "../goals"
  import worktrees.* from "../worktrees"
  import jobs.* from "../jobs"
  import finite(SLICE = 12, REFERENCE = false, PLANT = "").* from "./finite"

  var x: S
  pure val coordinatorId = ("t1", 1)
  action initial = all { init, x' = initialState }
  action stage(guard: bool, after: S): bool = all { guard, x' = after, m' = m }

  run terminalWatchSeedIsReachableTest = initial
    .then(stage(canCreate(x), doCreate(x)))
    .then(stage(canStart(x), doWriteIntent(x)))
    .then(stage(canLaunch(x, "t1", Root), doLaunch(x, "t1", Root)))
    .then(stage(canPrepareDone(x, "w1"), doPrepareDone(x, "w1")))
    .then(stage(canCommit(x, coordinatorId), doCommit(x, coordinatorId)))
    .then(stage(canReleaseGate(x, coordinatorId), doReleaseGate(x, coordinatorId)))
    .then(stage(canFirstPrompt(x, coordinatorId), doFirstPrompt(x, coordinatorId)))
    .then(stage(canCommitLaunch(x), doCommitLaunch(x)))
    .then(stage(canJobStart(x, "j1", ByAttempt(coordinatorId)),
      doJobStart(x, "j1", ByAttempt(coordinatorId))))
    .then(stage(canJobOutput(x, "j1"), doJobOutput(x, "j1")))
    .then(stage(canWatch(x, "j1"), doWatch(x, "j1")))
    .then(stage(canPause(x), doPause(x)))
    .then(stage(canClear(x), doClear(x)))
    .expect(terminalWatchSeed.valid and x == terminalWatchSeed.s and goalFinal(x)
      and phaseOf(x, coordinatorId) == Idle and att(x, coordinatorId).proc
      and job(x, "j1").owner == ByAttempt(coordinatorId)
      and x.watches.get("j1").phase == Watching and x.watches.get("j1").scanned == 0)
}
