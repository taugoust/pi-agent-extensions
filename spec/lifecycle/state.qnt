// The state of the whole harness that the lifecycle model tracks.
//
// Everything here is durable unless a comment says otherwise. A crash of the parent Pi
// loses only what is not in this record, so every multi-step operation that can be cut
// short leaves a visible intermediate state here, and the model must recover from it.
module state {
  // ---------------------------------------------------------------- Bounds
  // Small on purpose: the shapes matter, not the counts.

  // Three tasks cover every ownership shape the harness has.
  //   t1  the coordinator of saved Goal g1, launched by the root session
  //   t2  a worker that t1 launches, borrowing t1's worktree
  //   t3  a plain worker of the root session with its own worktree
  pure val TASKS = Set("t1", "t2", "t3")
  pure val MAX_ATTEMPT = 3
  pure val TREES = Set("w1", "w2")
  pure val JOBS = Set("j1", "j2")
  pure val PRS = Set("p1")
  // guidance and question come from a running turn. idle comes from an idle worker whose
  // pane got input after the idle threshold, and waits for its owner to decide.
  pure val REQUEST_KINDS = Set("guidance", "question", "idle")
  pure val MAX_LOG = 3
  pure val MAX_COMMIT = 2
  pure val MAX_EPOCH = 3

  // Static shape of the three tasks.
  pure def parentTask(t: str): str = if (t == "t2") "t1" else ""
  pure def isCoordinator(t: str): bool = t == "t1"
  pure def treeOf(t: str): str = if (t == "t3") "w2" else "w1"
  pure def createsTree(t: str): bool = t != "t2"
  pure def treeOfPr(p: str): str = "w1"

  // ---------------------------------------------------------------- Attempts
  type AttemptId = (str, int)

  // Who launched an attempt, and who may control it and receive its notifications.
  type Owner = Root | ByAttempt(AttemptId)

  // One explicit phase per attempt. The allowed moves are in attempts.qnt.
  //   Pending   recorded, nothing launched yet
  //   Starting  launcher committed. A process may exist. The gate may not be released yet
  //   Running   a turn is in progress
  //   Idle      the worker is alive and settled, with an outcome
  //   Stopping  the worker was asked to exit and accepts no more prompts
  //   Stopped   the process is proven gone. Records are kept
  //   Reaped    cleanup finished. Final
  type Phase = Pending | Starting | Running | Idle | Stopping | Stopped | Reaped

  type Outcome =
    | NoOutcome
    | Delivered
    | Partial
    | Blocked
    | Failed
    | Cancelled
    | Lost
    // The launch never released its gate, so the attempt did nothing.
    | NoEffect

  type Attempt = {
    phase: Phase,
    // Ground truth, not the manager's belief: a worker process for this attempt exists.
    proc: bool,
    // The launch gate was released, so the worker may have done work.
    gate: bool,
    outcome: Outcome,
    // Each prompt starts a new run. Verification and notification are per run.
    runNo: int,
    // The run whose verification passed, or 0.
    verified: int,
    // The last run whose completion reached the owner, or 0.
    notified: int,
    // The worker cleaned up its own jobs and children before it exited.
    sealed: bool,
    owner: Owner,
  }

  // ---------------------------------------------------------------- Worktrees
  //   NoTree     nothing exists
  //   Preparing  git worktree add is in progress under the record lock
  //   Ready      the checkout exists
  //   Removing   git worktree remove is in progress under the record lock
  //   Removed    the checkout is gone. The branch may still exist
  //   Forgotten  the registry record is deleted. Final
  type TreePhase = NoTree | Preparing | Ready | Removing | Removed | Forgotten | Retained

  // A record lock names the parent epoch that holds it, so a later epoch can prove it stale.
  type Lock = Free | HeldBy(int)

  type Tree = {
    phase: TreePhase,
    // The attempt that created it, and every attempt currently attached (creator or borrower).
    creator: int,
    attached: Set[AttemptId],
    dirty: bool,
    // Commits on the branch. History is linear, so commits 1..tip.
    tip: int,
    branch: bool,
    // Marked complete by its owner or by a merged PR. A completed tree is never reused.
    completed: bool,
    lock: Lock,
  }

  // ---------------------------------------------------------------- Pull requests
  type PrState = PrNone | PrOpen | PrMerged | PrClosed

  // head: the commit the PR points at. It is frozen when the PR merges.
  type Pr = { state: PrState, head: int, green: bool }

  // ---------------------------------------------------------------- Goals
  // Waiting is not a status. It is an active Goal whose run ended until a wake.
  type GoalStatus =
    | GoalNone
    | GoalActive
    | GoalPaused
    | GoalBlocked
    | GoalLimited
    | GoalComplete
    | GoalCleared

  // A write-ahead record of a launch, naming the exact attempt number it will create.
  type Intent = NoIntent | LaunchIntent(int)

  type Goal = {
    status: GoalStatus,
    waiting: bool,
    // Rotates on every start and resume. Stale tool calls carry an old activation.
    activation: int,
    tasksDone: bool,
    prs: Set[str],
    // The coordinator attempt this Goal runs in, or 0.
    recorded: int,
    intent: Intent,
    // Scenario witness for a positively observed launch-preflight rejection. Not production state.
    preflightNoEffect: bool,
    // The parent epoch that wrote the intent. Only that epoch can still be launching it.
    intentEpoch: int,
    // Completed by the user from the Work tab, skipping the gates.
    override: bool,
  }

  // ---------------------------------------------------------------- Jobs
  type JobPhase = NoJob | JobRunning | JobFinished | JobCancelled | JobReaped

  type Job = {
    phase: JobPhase,
    owner: Owner,
    // Lines of output written so far.
    log: int,
    // Two bounded quiet observations stand for the wall-clock stall interval.
    quiet: int,
    progressKnown: bool,
    stallNotified: bool,
    // The completion reached the owner. Durable, so a reload or another branch can't repeat it.
    notified: bool,
  }

  type WatchPhase = NoWatch | Watching | WatchDone

  // One watch per job, keyed by the job.
  type Watch = { phase: WatchPhase, scanned: int }

  // ---------------------------------------------------------------- Whole state
  type S = {
    // The parent Pi process. A crash sets up to false. A restart raises the epoch.
    up: bool,
    epoch: int,
    attempts: AttemptId -> Attempt,
    trees: str -> Tree,
    prs: str -> Pr,
    goal: Goal,
    jobs: str -> Job,
    watches: str -> Watch,
    // Open requests from a worker to its owner or to the user.
    requests: Set[(AttemptId, str)],
  }

  pure val emptyTree: Tree = {
    phase: NoTree, creator: 0, attached: Set(), dirty: false, tip: 0, branch: false,
    completed: false, lock: Free,
  }

  // What a missing attempt reads as. Moves always check that an attempt exists, but the
  // simulator evaluates a move's effect even when its guard is false, so reads must be total.
  pure val noAttempt: Attempt = {
    phase: Reaped, proc: false, gate: false, outcome: NoOutcome, runNo: 0, verified: 0,
    notified: 0, sealed: false, owner: Root,
  }

  pure val emptyJob: Job = { phase: NoJob, owner: Root, log: 0, notified: false,
    quiet: 0, progressKnown: true, stallNotified: false }

  pure val initialState: S = {
    up: true,
    epoch: 1,
    attempts: Map(),
    trees: TREES.mapBy(_ => emptyTree),
    prs: PRS.mapBy(_ => { state: PrNone, head: 0, green: false }),
    goal: {
      status: GoalNone, waiting: false, activation: 0, tasksDone: false, prs: Set(),
      recorded: 0, intent: NoIntent, preflightNoEffect: false, intentEpoch: 0, override: false,
    },
    jobs: JOBS.mapBy(_ => emptyJob),
    watches: JOBS.mapBy(_ => { phase: NoWatch, scanned: 0 }),
    requests: Set(),
  }

  // ---------------------------------------------------------------- Small helpers
  pure def max(a: int, b: int): int = if (a > b) a else b
  pure def min(a: int, b: int): int = if (a < b) a else b
}
